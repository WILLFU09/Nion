use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use base64::Engine as _;
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC,
    HGDIOBJ, SRCCOPY,
};
use windows_sys::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, CreateMutexW, GetCurrentThreadId, GetProcessIdOfThread, OpenEventW, OpenThread,
    ResumeThread, SetEvent, WaitForSingleObject, CREATE_SUSPENDED, EVENT_MODIFY_STATE, INFINITE,
    THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, VK_SPACE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetMessageW, GetSystemMetrics, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, SM_CXSCREEN,
    SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    WM_APP, WM_HOTKEY, WM_QUIT,
};

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const HOTKEY_TOGGLE_ID: i32 = 1;
const HOTKEY_FAILSAFE_ID: i32 = 2;
const MSG_REG_FAILSAFE: u32 = WM_APP + 1;
const MSG_UNREG_FAILSAFE: u32 = WM_APP + 2;
const MAX_HTTP_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

fn wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Keeps a Win32 Named Mutex + Show Event alive for the single-instance lifetime.
pub struct SingleInstanceGuard {
    mutex: isize,
    show_event: isize,
}

unsafe impl Send for SingleInstanceGuard {}
unsafe impl Sync for SingleInstanceGuard {}

impl SingleInstanceGuard {
    /// Returns `Some(guard)` for the first instance, or signals the existing instance and returns `None`.
    pub fn acquire() -> Option<Self> {
        let mutex_name = wide_null("Local\\BAIJING_SINGLE_INSTANCE_V1");
        let event_name = wide_null("Local\\BAIJING_SHOW_EVENT_V1");
        unsafe {
            let mutex = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
            if mutex.is_null() {
                return Some(Self { mutex: 0, show_event: 0 });
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                let ev = OpenEventW(EVENT_MODIFY_STATE, 0, event_name.as_ptr());
                if !ev.is_null() {
                    SetEvent(ev);
                    CloseHandle(ev);
                }
                CloseHandle(mutex);
                return None;
            }
            let show_event = CreateEventW(std::ptr::null(), 0, 0, event_name.as_ptr());
            Some(Self { mutex: mutex as isize, show_event: show_event as isize })
        }
    }

    pub fn spawn_focus_listener(&self, on_focus: impl Fn() + Send + 'static) {
        let ev = self.show_event;
        if ev == 0 {
            return;
        }
        std::thread::spawn(move || loop {
            if unsafe { WaitForSingleObject(ev as HANDLE, INFINITE) } != 0 {
                break;
            }
            on_focus();
        });
    }
}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        unsafe {
            if self.show_event != 0 {
                CloseHandle(self.show_event as HANDLE);
            }
            if self.mutex != 0 {
                CloseHandle(self.mutex as HANDLE);
            }
        }
    }
}

/// Child process bound to a dedicated Win32 Job Object (`KILL_ON_JOB_CLOSE`).
/// The primary thread stays suspended until Windows has assigned the process to the job.
pub struct JobChild {
    pub child: Child,
    job: Option<OwnedHandle>,
}

fn job_error(operation: &str) -> io::Error {
    let cause = io::Error::last_os_error();
    io::Error::new(cause.kind(), format!("{operation}: {cause}"))
}

fn resume_job_child(pid: u32) -> io::Result<()> {
    // std::process::Child exposes the process handle; Toolhelp locates its suspended thread.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(job_error("CreateToolhelp32Snapshot"));
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        let mut next = Thread32First(snapshot.as_raw_handle(), &mut entry);
        let mut thread_id = None;
        while next != 0 {
            if entry.th32OwnerProcessID == pid && thread_id.replace(entry.th32ThreadID).is_some() {
                return Err(io::Error::other("Multiple threads found in suspended child"));
            }
            entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
            next = Thread32Next(snapshot.as_raw_handle(), &mut entry);
        }
        let thread_id = thread_id.ok_or_else(|| io::Error::other("Suspended child thread not found"))?;
        let thread = OpenThread(THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION, 0, thread_id);
        if thread.is_null() {
            return Err(job_error("OpenThread"));
        }
        let thread = OwnedHandle::from_raw_handle(thread);
        if GetProcessIdOfThread(thread.as_raw_handle()) != pid {
            return Err(io::Error::other("Suspended thread no longer belongs to the child"));
        }
        match ResumeThread(thread.as_raw_handle()) {
            1 => Ok(()),
            u32::MAX => Err(job_error("ResumeThread")),
            _ => Err(io::Error::other("Unexpected suspension count for child thread")),
        }
    }
}

impl JobChild {
    pub fn spawn(cmd: &mut Command) -> io::Result<Self> {
        let job = unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(job_error("CreateJobObjectW"));
            }
            let job = OwnedHandle::from_raw_handle(handle);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of_val(&info) as u32,
            ) == 0 {
                return Err(job_error("SetInformationJobObject(KILL_ON_JOB_CLOSE)"));
            }
            job
        };

        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let handle = job.as_raw_handle();
        let child = cmd.spawn()?;
        let managed = Self { child, job: Some(job) };
        if unsafe { AssignProcessToJobObject(handle, managed.child.as_raw_handle()) } == 0 {
            return Err(job_error("AssignProcessToJobObject"));
        }
        resume_job_child(managed.child.id())?;
        Ok(managed)
    }

    /// Explicitly terminates the entire process tree (safe to call before Drop).
    pub fn terminate_tree(&mut self) {
        if let Some(job) = self.job.take() {
            unsafe {
                TerminateJobObject(job.as_raw_handle(), 1);
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for JobChild {
    fn drop(&mut self) {
        self.terminate_tree();
    }
}

pub const ALT_SPACE_CONFLICT_MSG: &str =
    "全局召唤快捷键 Alt+Space 已被本机其他软件占用，可点击系统托盘图标呼出 Nion";

pub fn hotkey_conflict_for(registered: bool) -> Option<String> {
    if registered {
        None
    } else {
        Some(ALT_SPACE_CONFLICT_MSG.into())
    }
}

/// Native Win32 hotkey thread: global Alt+Space, plus window-active Ctrl+Shift+K.
pub struct HotkeyController {
    tid: u32,
    alt_space_ok: Arc<AtomicBool>,
    #[cfg(test)]
    failsafe_active: Arc<AtomicBool>,
    #[cfg(test)]
    failsafe_registered: Arc<AtomicBool>,
    join_handle: Option<std::thread::JoinHandle<()>>,
}

impl HotkeyController {
    pub fn start(
        on_toggle: impl Fn() + Send + 'static,
        on_failsafe: impl Fn() + Send + 'static,
    ) -> Self {
        let (tx, rx) = mpsc::channel();
        let alt_space_ok = Arc::new(AtomicBool::new(false));
        let failsafe_active = Arc::new(AtomicBool::new(false));
        let failsafe_registered = Arc::new(AtomicBool::new(false));

        let alt_ok_t = alt_space_ok.clone();
        let fs_active_t = failsafe_active.clone();
        let fs_reg_t = failsafe_registered.clone();

        let join_handle = std::thread::spawn(move || unsafe {
            let mut msg: MSG = std::mem::zeroed();
            PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);

            // Register global Alt+Space BEFORE releasing start() so conflict status is immediately deterministic.
            let ok = RegisterHotKey(
                std::ptr::null_mut(),
                HOTKEY_TOGGLE_ID,
                MOD_ALT | MOD_NOREPEAT,
                VK_SPACE as u32,
            ) != 0;
            alt_ok_t.store(ok, Ordering::Release);
            let _ = tx.send(GetCurrentThreadId());

            // Ctrl+Shift+K is window-active only; registered via MSG_REG_FAILSAFE when main window receives focus.
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                match msg.message {
                    WM_HOTKEY => match msg.wParam as i32 {
                        HOTKEY_TOGGLE_ID => on_toggle(),
                        HOTKEY_FAILSAFE_ID => on_failsafe(),
                        _ => {}
                    },
                    MSG_REG_FAILSAFE => {
                        let reg_ok = RegisterHotKey(
                            std::ptr::null_mut(),
                            HOTKEY_FAILSAFE_ID,
                            MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT,
                            0x4B,
                        ) != 0;
                        fs_reg_t.store(reg_ok, Ordering::Release);
                        fs_active_t.store(true, Ordering::Release);
                    }
                    MSG_UNREG_FAILSAFE => {
                        if fs_reg_t.swap(false, Ordering::AcqRel) {
                            let _ = UnregisterHotKey(std::ptr::null_mut(), HOTKEY_FAILSAFE_ID);
                        }
                        fs_active_t.store(false, Ordering::Release);
                    }
                    _ => {}
                }
            }
            if alt_ok_t.load(Ordering::Acquire) {
                let _ = UnregisterHotKey(std::ptr::null_mut(), HOTKEY_TOGGLE_ID);
            }
            if fs_reg_t.swap(false, Ordering::AcqRel) {
                let _ = UnregisterHotKey(std::ptr::null_mut(), HOTKEY_FAILSAFE_ID);
            }
            fs_active_t.store(false, Ordering::Release);
        });

        Self {
            tid: rx.recv().unwrap_or(0),
            alt_space_ok,
            #[cfg(test)]
            failsafe_active,
            #[cfg(test)]
            failsafe_registered,
            join_handle: Some(join_handle),
        }
    }

    pub fn alt_space_registered(&self) -> bool {
        self.alt_space_ok.load(Ordering::Acquire)
    }

    pub fn hotkey_conflict_message(&self) -> Option<String> {
        hotkey_conflict_for(self.alt_space_registered())
    }

    #[cfg(test)]
    pub fn ctrl_shift_k_active(&self) -> bool {
        self.failsafe_active.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub fn ctrl_shift_k_registered(&self) -> bool {
        self.failsafe_registered.load(Ordering::Acquire)
    }

    pub fn set_failsafe_active(&self, active: bool) {
        if self.tid == 0 {
            return;
        }
        let msg = if active { MSG_REG_FAILSAFE } else { MSG_UNREG_FAILSAFE };
        unsafe { PostThreadMessageW(self.tid, msg, 0, 0); }
    }
}

impl Drop for HotkeyController {
    fn drop(&mut self) {
        if self.tid != 0 {
            unsafe { PostThreadMessageW(self.tid, WM_QUIT, 0, 0); }
        }
        if let Some(handle) = self.join_handle.take() {
            if unsafe { GetCurrentThreadId() } != self.tid {
                let _ = handle.join();
            }
        }
    }
}

pub fn random_hex_token(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        let seed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
            ^ (std::process::id() as u128);
        for (i, b) in buf.iter_mut().enumerate() {
            *b = ((seed >> ((i % 16) * 8)) as u8).wrapping_add((i as u8).wrapping_mul(31));
        }
    }
    let mut hex = String::with_capacity(num_bytes * 2);
    for b in buf {
        hex.push(HEX_DIGITS[(b >> 4) as usize] as char);
        hex.push(HEX_DIGITS[(b & 0x0f) as usize] as char);
    }
    hex
}

pub fn free_loopback_port() -> io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

pub fn open_in_explorer(path: &Path) -> io::Result<()> {
    let raw = path.to_string_lossy();
    let cleaned = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    Command::new("explorer.exe").arg(cleaned).spawn()?;
    Ok(())
}

pub struct ScreenCapture {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
}

struct ScreenDc(HDC);
impl Drop for ScreenDc {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { ReleaseDC(std::ptr::null_mut(), self.0) };
        }
    }
}

struct MemDc(HDC);
impl Drop for MemDc {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { DeleteDC(self.0) };
        }
    }
}

struct SelectedDib {
    mem_dc: HDC,
    bitmap: HBITMAP,
    old_obj: HGDIOBJ,
}

impl Drop for SelectedDib {
    fn drop(&mut self) {
        unsafe {
            if !self.old_obj.is_null() {
                SelectObject(self.mem_dc, self.old_obj);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
        }
    }
}

/// Converts Windows 32-bit BGRA pixels to opaque 24-bit RGB (dropping GDI's unused alpha byte).
pub(crate) fn bgra_to_rgb(bgra: &[u8]) -> Vec<u8> {
    let pixel_count = bgra.len() / 4;
    let mut rgb = Vec::with_capacity(pixel_count * 3);
    for px in bgra.chunks_exact(4) {
        rgb.push(px[2]); // R
        rgb.push(px[1]); // G
        rgb.push(px[0]); // B
    }
    rgb
}

pub(crate) fn encode_rgb_png(width: u32, height: u32, rgb: &[u8]) -> Result<Vec<u8>, String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(3))
        .ok_or_else(|| "截屏尺寸溢出".to_string())?;
    if width == 0 || height == 0 || rgb.len() != expected {
        return Err("无效的截屏像素数据".into());
    }
    let mut out = Vec::with_capacity(expected / 4 + 128);
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|e| format!("PNG 编码头写入失败: {e}"))?;
        writer.write_image_data(rgb).map_err(|e| format!("PNG 像素编码失败: {e}"))?;
    }
    Ok(out)
}

/// Captures the desktop via Win32 GDI and encodes it as a `data:image/png;base64,...` data URL.
pub fn capture_screen_png() -> Result<ScreenCapture, String> {
    let (mut vx, mut vy, mut vw, mut vh) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    if vw <= 0 || vh <= 0 {
        vx = 0;
        vy = 0;
        vw = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        vh = unsafe { GetSystemMetrics(SM_CYSCREEN) };
    }
    if vw <= 0 || vh <= 0 || vw > 16_384 || vh > 16_384 {
        return Err(format!("无法获取有效的桌面屏幕尺寸（{vw}x{vh}）"));
    }

    let rgb = unsafe {
        let screen_dc_raw = GetDC(std::ptr::null_mut());
        if screen_dc_raw.is_null() {
            return Err("无法获取屏幕设备上下文 GetDC".into());
        }
        let screen_dc = ScreenDc(screen_dc_raw);

        let mem_dc_raw = CreateCompatibleDC(screen_dc.0);
        if mem_dc_raw.is_null() {
            return Err("无法创建内存兼容 DC".into());
        }
        let mem_dc = MemDc(mem_dc_raw);

        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = vw;
        bmi.bmiHeader.biHeight = -vh; // Top-down DIB so scanline 0 is top of screen.
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut bits_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
        let bitmap = CreateDIBSection(
            screen_dc.0,
            &bmi,
            DIB_RGB_COLORS,
            &mut bits_ptr,
            std::ptr::null_mut(),
            0,
        );
        if bitmap.is_null() || bits_ptr.is_null() {
            if !bitmap.is_null() {
                DeleteObject(bitmap);
            }
            return Err("无法分配截屏 DIB 位图缓冲区".into());
        }
        let old_obj = SelectObject(mem_dc.0, bitmap);
        let _selected = SelectedDib { mem_dc: mem_dc.0, bitmap, old_obj };

        if BitBlt(mem_dc.0, 0, 0, vw, vh, screen_dc.0, vx, vy, SRCCOPY) == 0 {
            let err = GetLastError();
            return Err(format!(
                "BitBlt 屏幕抓取失败（错误码 {err}，当前桌面可能处于锁屏或非交互会话）"
            ));
        }
        GdiFlush();

        let byte_len = (vw as usize) * (vh as usize) * 4;
        let bgra = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len);
        bgra_to_rgb(bgra)
    };

    let width = vw as u32;
    let height = vh as u32;
    let png_bytes = encode_rgb_png(width, height, &rgb)?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
    Ok(ScreenCapture {
        data_url: format!("data:image/png;base64,{b64}"),
        width,
        height,
    })
}

fn has_header_ctl(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

enum ChunkedState {
    Complete(Vec<u8>),
    Incomplete,
    Malformed(&'static str),
}

fn parse_chunked_state(mut data: &[u8]) -> ChunkedState {
    let mut out = Vec::new();
    loop {
        let Some(pos) = data.windows(2).position(|w| w == b"\r\n") else {
            return ChunkedState::Incomplete;
        };
        let len_str = String::from_utf8_lossy(&data[..pos]);
        let hex_part = len_str.split(';').next().unwrap_or("").trim();
        if hex_part.is_empty() {
            return ChunkedState::Malformed("无效的分块长度");
        }
        let Ok(len) = usize::from_str_radix(hex_part, 16) else {
            return ChunkedState::Malformed("分块长度不是合法十六进制");
        };
        data = &data[pos + 2..];
        if len == 0 {
            // Terminal chunk must end with CRLF (empty trailer) or trailer headers ending with CRLFCRLF.
            if data.starts_with(b"\r\n") {
                return ChunkedState::Complete(out);
            }
            if data.windows(4).any(|w| w == b"\r\n\r\n") {
                return ChunkedState::Complete(out);
            }
            return ChunkedState::Incomplete;
        }
        let Some(need) = len.checked_add(2) else {
            return ChunkedState::Malformed("分块长度溢出");
        };
        if out.len().saturating_add(len) as u64 > MAX_HTTP_RESPONSE_BYTES {
            return ChunkedState::Malformed("分块响应体积超出安全限制");
        }
        if data.len() < need {
            return ChunkedState::Incomplete;
        }
        if &data[len..need] != b"\r\n" {
            return ChunkedState::Malformed("分块数据缺少结尾 CRLF");
        }
        out.extend_from_slice(&data[..len]);
        data = &data[need..];
    }
}

pub(crate) fn decode_chunked(data: &[u8]) -> Result<Vec<u8>, String> {
    match parse_chunked_state(data) {
        ChunkedState::Complete(out) => Ok(out),
        ChunkedState::Incomplete => Err("分块 HTTP 响应被截断".into()),
        ChunkedState::Malformed(msg) => Err(msg.into()),
    }
}

fn parse_status_line(line: &str) -> Result<u16, String> {
    let mut parts = line.split_whitespace();
    let proto = parts.next().unwrap_or("");
    let code_str = parts.next().unwrap_or("");
    if !proto.starts_with("HTTP/1.") || code_str.len() != 3 || !code_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err("内核返回了无效的 HTTP 状态行".into());
    }
    let code = code_str.parse::<u16>().map_err(|_| "内核返回了无效的 HTTP 状态码".to_string())?;
    if !(100..=599).contains(&code) {
        return Err("内核返回了超出范围的 HTTP 状态码".into());
    }
    Ok(code)
}

/// Zero-dependency direct loopback HTTP/1.1 client (strict total deadline, HTTP/1.1 framing, CRLF/CTL safe).
pub fn local_http(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&[u8]>,
    timeout_ms: u64,
) -> Result<(u16, String), String> {
    if port == 0 {
        return Err("内核端口尚未分配".into());
    }
    if method.is_empty() || !method.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err("无效的 HTTP 方法".into());
    }
    if !path.starts_with('/') || has_header_ctl(path) || path.contains(' ') {
        return Err("无效的 HTTP 请求路径".into());
    }
    if let Some(tok) = token {
        if has_header_ctl(tok) {
            return Err("无效的鉴权令牌".into());
        }
    }

    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(timeout_ms.max(50));
    let deadline = Instant::now() + timeout;
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("无法连接本地内核 127.0.0.1:{port}: {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let payload = body.unwrap_or(&[]);
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    if let Some(tok) = token.filter(|t| !t.is_empty()) {
        req.push_str("X-Dabaike-Token: ");
        req.push_str(tok);
        req.push_str("\r\n");
    }
    if !payload.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    } else if matches!(method, "POST" | "PUT" | "PATCH") {
        req.push_str("Content-Length: 0\r\n");
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .and_then(|_| stream.write_all(payload))
        .map_err(|e| format!("发送请求失败: {e}"))?;

    let mut raw = Vec::new();
    let mut chunk_buf = [0u8; 4096];
    let mut header_start = 0usize;
    let mut parsed_header: Option<(u16, usize, bool, Option<usize>)> = None;

    loop {
        if parsed_header.is_none() {
            while let Some(rel_split) = raw[header_start..].windows(4).position(|w| w == b"\r\n\r\n") {
                let split = header_start + rel_split;
                let header_str = String::from_utf8_lossy(&raw[header_start..split]);
                let first_line = header_str.lines().next().unwrap_or("");
                let status = parse_status_line(first_line)?;
                let body_start = split + 4;
                // Skip 1xx interim responses (e.g. 100 Continue) and parse the next response header block.
                if (100..200).contains(&status) {
                    header_start = body_start;
                    continue;
                }
                let mut is_chunked = false;
                let mut content_length: Option<usize> = None;
                for line in header_str.lines().skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        let k_low = k.trim().to_ascii_lowercase();
                        let v_trim = v.trim();
                        if k_low == "transfer-encoding" && v_trim.to_ascii_lowercase().contains("chunked") {
                            is_chunked = true;
                        } else if k_low == "content-length" {
                            let cl = v_trim.parse::<usize>().map_err(|_| "无效的 Content-Length 响应头".to_string())?;
                            if cl as u64 > MAX_HTTP_RESPONSE_BYTES {
                                return Err("本地内核响应体积超出安全限制".into());
                            }
                            content_length = Some(cl);
                        }
                    }
                }
                parsed_header = Some((status, body_start, is_chunked, content_length));
                break;
            }
        }

        if let Some((status, body_start, is_chunked, content_length)) = parsed_header {
            let body_bytes = &raw[body_start..];
            if is_chunked {
                match parse_chunked_state(body_bytes) {
                    ChunkedState::Complete(decoded) => {
                        return Ok((status, String::from_utf8_lossy(&decoded).into_owned()));
                    }
                    ChunkedState::Malformed(msg) => return Err(msg.into()),
                    ChunkedState::Incomplete => {}
                }
            } else if let Some(cl) = content_length {
                if body_bytes.len() >= cl {
                    return Ok((status, String::from_utf8_lossy(&body_bytes[..cl]).into_owned()));
                }
            } else if matches!(status, 204 | 304) || method == "HEAD" {
                return Ok((status, String::new()));
            }
        }

        let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
            return Err("读取本地内核响应超时".into());
        };
        let _ = stream.set_read_timeout(Some(rem.max(Duration::from_millis(10))));
        let n = stream.read(&mut chunk_buf).map_err(|e| format!("读取响应失败: {e}"))?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk_buf[..n]);
        if raw.len() as u64 > MAX_HTTP_RESPONSE_BYTES + 65_536 {
            return Err("本地内核响应体积超出安全限制".into());
        }
    }

    let Some((status, body_start, is_chunked, content_length)) = parsed_header else {
        return Err("内核返回了无效的 HTTP 响应".into());
    };
    let body_bytes = &raw[body_start..];
    if is_chunked {
        let decoded = decode_chunked(body_bytes)?;
        return Ok((status, String::from_utf8_lossy(&decoded).into_owned()));
    }
    if let Some(cl) = content_length {
        if body_bytes.len() < cl {
            return Err(format!("本地内核响应被截断（期望 {cl} 字节，实际 {} 字节）", body_bytes.len()));
        }
        return Ok((status, String::from_utf8_lossy(&body_bytes[..cl]).into_owned()));
    }
    Ok((status, String::from_utf8_lossy(body_bytes).into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE};

    #[test]
    fn random_token_is_64_hex_and_unique() {
        let a = random_hex_token(32);
        let b = random_hex_token(32);
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn loopback_port_is_valid() {
        let p = free_loopback_port().expect("should bind ephemeral port");
        assert!(p > 0);
    }

    #[test]
    fn chunked_decoder_joins_chunks_and_rejects_malformed_inputs() {
        assert_eq!(decode_chunked(b"5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\n\r\n").unwrap(), b"hello world");
        // Overflow, truncation & missing CRLF must return explicit Err instead of silent partial OK
        assert!(decode_chunked(b"ffffffffffffffff\r\nabc").is_err());
        assert!(decode_chunked(b"5\r\nhi").is_err());
        assert!(decode_chunked(b"zzzz\r\nhello").is_err());
        assert!(decode_chunked(b"4\r\nabcdXX2\r\nef\r\n0\r\n\r\n").is_err());
    }

    #[test]
    fn local_http_rejects_crlf_and_invalid_inputs() {
        assert!(local_http(0, "GET", "/api/health", None, None, 500).is_err());
        assert!(local_http(17890, "GET\r\nEvil: 1", "/api/health", None, None, 500).is_err());
        assert!(local_http(17890, "GET", "/api/health\r\nX-Inject: 1", None, None, 500).is_err());
        assert!(local_http(17890, "GET", "relative/path", None, None, 500).is_err());
        assert!(local_http(17890, "GET", "/api/health", Some("tok\r\nEvil: 1"), None, 500).is_err());
    }

    #[test]
    fn local_http_roundtrip_handles_plain_and_chunked() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            for i in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                if i == 0 {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}");
                } else {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n");
                }
            }
        });

        let (c1, b1) = local_http(port, "GET", "/api/health", Some("abc"), None, 2000).unwrap();
        assert_eq!((c1, b1.as_str()), (200, "{\"ok\":true}"));
        let (c2, b2) = local_http(port, "GET", "/api/watchdog", Some("abc"), None, 2000).unwrap();
        assert_eq!((c2, b2.as_str()), (200, "{\"a\":1}"));
        handle.join().unwrap();
    }

    fn process_tree_fixture_command(stage: &str, addr: &str) -> Command {
        let mut cmd = Command::new(std::env::current_exe().expect("test executable"));
        cmd.args(["--ignored", "--exact", "sys::tests::process_tree_fixture"])
            .env("BAIJING_TEST_JOB_STAGE", stage)
            .env("BAIJING_TEST_JOB_ADDR", addr)
            .creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    #[test]
    #[ignore = "launched by the process tree regression"]
    fn process_tree_fixture() {
        let Ok(stage) = std::env::var("BAIJING_TEST_JOB_STAGE") else {
            return;
        };
        let addr = std::env::var("BAIJING_TEST_JOB_ADDR").unwrap();
        if stage == "child" {
            let mut grandchild = process_tree_fixture_command("grandchild", &addr).spawn().unwrap();
            grandchild.wait().unwrap();
        } else {
            let mut stream = TcpStream::connect(addr).unwrap();
            stream.write_all(&std::process::id().to_le_bytes()).unwrap();
            // Independent upper bound in case a broken job leaves this fixture alive.
            std::thread::sleep(Duration::from_secs(15));
        }
    }

    fn process_wait_handle(pid: u32) -> OwnedHandle {
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        assert!(!handle.is_null(), "OpenProcess({pid}): {}", io::Error::last_os_error());
        unsafe { OwnedHandle::from_raw_handle(handle) }
    }

    #[test]
    fn job_child_drop_and_explicit_terminate_kill_child_and_grandchild() {
        for explicit in [false, true] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            listener.set_nonblocking(true).unwrap();
            let addr = listener.local_addr().unwrap().to_string();
            let mut managed = JobChild::spawn(&mut process_tree_fixture_command("child", &addr))
                .expect("spawn child in job");
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(err) => panic!("grandchild did not report its PID: {err}"),
                }
            };
            let mut pid = [0; 4];
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            stream.read_exact(&mut pid).unwrap();
            let parent = process_wait_handle(managed.child.id());
            let grandchild = process_wait_handle(u32::from_le_bytes(pid));
            for handle in [&parent, &grandchild] {
                assert_eq!(unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) }, WAIT_TIMEOUT);
            }
            if explicit {
                managed.terminate_tree();
            } else {
                drop(managed);
            }
            for handle in [&parent, &grandchild] {
                assert_eq!(unsafe { WaitForSingleObject(handle.as_raw_handle(), 2_000) }, WAIT_OBJECT_0);
            }
        }
    }

    #[test]
    fn regression_local_http_enforces_framing_100_continue_keepalive_ctl_and_total_deadline() {
        use std::net::Shutdown;

        fn serve(resp: &'static [u8], hold_ms: u64) -> (u16, std::thread::JoinHandle<()>) {
            let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let p = l.local_addr().unwrap().port();
            let h = std::thread::spawn(move || {
                let (mut s, _) = l.accept().unwrap();
                let mut b = [0u8; 512];
                let _ = s.read(&mut b);
                let _ = s.write_all(resp);
                let _ = s.flush();
                if hold_ms > 0 { std::thread::sleep(Duration::from_millis(hold_ms)); }
                else { let _ = s.shutdown(Shutdown::Write); }
            });
            (p, h)
        }

        // Rejects \t control char in path/token
        assert!(local_http(17890, "GET", "/api/a\tb", None, None, 300).is_err());
        assert!(local_http(17890, "GET", "/api/health", Some("tok\tval"), None, 300).is_err());

        // Rejects truncated Content-Length
        let (p1, h1) = serve(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{\"ok\":true}", 0);
        assert!(local_http(p1, "GET", "/api/health", None, None, 500).is_err());
        h1.join().unwrap();

        // Rejects truncated chunked body
        let (p2, h2) = serve(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n5\r\nhi", 0);
        assert!(local_http(p2, "GET", "/api/snapshots", None, None, 500).is_err());
        h2.join().unwrap();

        // Handles 100 Continue followed by 200 OK
        let (p3, h3) = serve(b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}", 0);
        let (c3, b3) = local_http(p3, "POST", "/api/snapshots/s1/rollback", Some("t"), Some(b"{}"), 500).unwrap();
        assert_eq!((c3, b3.as_str()), (200, "{\"ok\":true}"));
        h3.join().unwrap();

        // Finishes immediately on Keep-Alive server once Content-Length bytes arrive
        let (p4, h4) = serve(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}", 600);
        let t_start = Instant::now();
        let (c4, b4) = local_http(p4, "GET", "/api/health", None, None, 400).unwrap();
        assert_eq!((c4, b4.as_str()), (200, "{\"ok\":true}"));
        assert!(t_start.elapsed() < Duration::from_millis(300));
        h4.join().unwrap();

        // Rejects non-HTTP/1. garbage status line
        let (p5, h5) = serve(b"GARBAGE 200 OK\r\n\r\n{}", 0);
        assert!(local_http(p5, "GET", "/api/health", None, None, 500).is_err());
        h5.join().unwrap();

        // HotkeyController::start must NOT register Ctrl+Shift+K until focused (host-independent state check).
        let hk = HotkeyController::start(|| {}, || {});
        assert!(!hk.ctrl_shift_k_active(), "Ctrl+Shift+K must stay inactive on unfocused start");
        assert!(!hk.ctrl_shift_k_registered(), "Ctrl+Shift+K must not be registered on unfocused start");
        assert_eq!(hk.hotkey_conflict_message(), hotkey_conflict_for(hk.alt_space_registered()));
        assert_eq!(hotkey_conflict_for(true), None);
        assert_eq!(hotkey_conflict_for(false).as_deref(), Some(ALT_SPACE_CONFLICT_MSG));

        // Focusing switches internal failsafe hotkey state to active; unfocusing clears it cleanly.
        hk.set_failsafe_active(true);
        let focus_deadline = Instant::now() + Duration::from_millis(500);
        while !hk.ctrl_shift_k_active() && Instant::now() < focus_deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(hk.ctrl_shift_k_active(), "Ctrl+Shift+K should activate after focus event");

        hk.set_failsafe_active(false);
        let blur_deadline = Instant::now() + Duration::from_millis(500);
        while hk.ctrl_shift_k_active() && Instant::now() < blur_deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!hk.ctrl_shift_k_active(), "Ctrl+Shift+K should deactivate after blur event");
        assert!(!hk.ctrl_shift_k_registered(), "Ctrl+Shift+K should unregister after blur event");
        drop(hk);
    }

    fn verify_png_structure_and_crc(bytes: &[u8], expected_w: u32, expected_h: u32) {
        const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
        assert!(bytes.len() > 33 && &bytes[..8] == PNG_SIG, "missing PNG signature");

        fn crc32_ieee(data: &[u8]) -> u32 {
            let mut crc = 0xffff_ffffu32;
            for &b in data {
                crc ^= b as u32;
                for _ in 0..8 {
                    crc = if (crc & 1) != 0 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
                }
            }
            !crc
        }

        let mut pos = 8usize;
        let mut saw_ihdr = false;
        let mut saw_idat = false;
        let mut saw_iend = false;

        while pos + 12 <= bytes.len() {
            let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
            let chunk_type = &bytes[pos + 4..pos + 8];
            let data_start = pos + 8;
            let data_end = data_start + len;
            assert!(data_end + 4 <= bytes.len(), "truncated PNG chunk");
            let stored_crc = u32::from_be_bytes(bytes[data_end..data_end + 4].try_into().unwrap());
            let calc_crc = crc32_ieee(&bytes[pos + 4..data_end]);
            assert_eq!(stored_crc, calc_crc, "CRC32 mismatch on chunk {:?}", chunk_type);

            match chunk_type {
                b"IHDR" => {
                    assert_eq!(len, 13);
                    let w = u32::from_be_bytes(bytes[data_start..data_start + 4].try_into().unwrap());
                    let h = u32::from_be_bytes(bytes[data_start + 4..data_start + 8].try_into().unwrap());
                    assert_eq!((w, h), (expected_w, expected_h));
                    saw_ihdr = true;
                }
                b"IDAT" => saw_idat = true,
                b"IEND" => {
                    assert_eq!(len, 0);
                    saw_iend = true;
                }
                _ => {}
            }
            pos = data_end + 4;
        }
        assert_eq!(pos, bytes.len(), "trailing bytes after IEND");
        assert!(saw_ihdr && saw_idat && saw_iend, "PNG missing required IHDR/IDAT/IEND chunks");
    }

    #[test]
    fn capture_screen_and_png_encoder_produce_valid_png_with_crc() {
        // 1. Real Win32 GDI CreateDIBSection (top-down 32-bit BGRA, A=0) + BitBlt(SRCCOPY) + GdiFlush
        //    + bgra_to_rgb + PNG encode + full chunk/CRC32 + pixel-exact decode verification.
        let (w, h) = (4u32, 3u32);
        let mut src_bgra = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                src_bgra.extend_from_slice(&[(x * 40) as u8, (y * 60) as u8, ((x + y) * 30) as u8, 0]);
            }
        }

        let captured_rgb = unsafe {
            let sdc = ScreenDc(GetDC(std::ptr::null_mut()));
            assert!(!sdc.0.is_null());
            let dc_src = MemDc(CreateCompatibleDC(sdc.0));
            let dc_dst = MemDc(CreateCompatibleDC(sdc.0));
            assert!(!dc_src.0.is_null() && !dc_dst.0.is_null());

            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = w as i32;
            bmi.bmiHeader.biHeight = -(h as i32);
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;

            let mut p_src: *mut std::ffi::c_void = std::ptr::null_mut();
            let mut p_dst: *mut std::ffi::c_void = std::ptr::null_mut();
            let bmp_src = CreateDIBSection(sdc.0, &bmi, DIB_RGB_COLORS, &mut p_src, std::ptr::null_mut(), 0);
            let bmp_dst = CreateDIBSection(sdc.0, &bmi, DIB_RGB_COLORS, &mut p_dst, std::ptr::null_mut(), 0);
            assert!(!bmp_src.is_null() && !p_src.is_null() && !bmp_dst.is_null() && !p_dst.is_null());

            let _sel_src = SelectedDib { mem_dc: dc_src.0, bitmap: bmp_src, old_obj: SelectObject(dc_src.0, bmp_src) };
            let _sel_dst = SelectedDib { mem_dc: dc_dst.0, bitmap: bmp_dst, old_obj: SelectObject(dc_dst.0, bmp_dst) };

            std::ptr::copy_nonoverlapping(src_bgra.as_ptr(), p_src as *mut u8, src_bgra.len());
            assert_ne!(BitBlt(dc_dst.0, 0, 0, w as i32, h as i32, dc_src.0, 0, 0, SRCCOPY), 0);
            GdiFlush();
            let out_bgra = std::slice::from_raw_parts(p_dst as *const u8, src_bgra.len());
            bgra_to_rgb(out_bgra)
        };

        let expected_rgb = bgra_to_rgb(&src_bgra);
        assert_eq!(captured_rgb, expected_rgb);

        let png_bytes = encode_rgb_png(w, h, &captured_rgb).expect("encode GDI DIB PNG");
        verify_png_structure_and_crc(&png_bytes, w, h);

        let decoder = png::Decoder::new(std::io::Cursor::new(&png_bytes));
        let mut reader = decoder.read_info().expect("decode GDI DIB PNG");
        let mut decoded = vec![0u8; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut decoded).expect("read decoded PNG frame");
        assert_eq!((info.width, info.height), (w, h));
        assert_eq!(&decoded[..info.buffer_size()], expected_rgb.as_slice());

        // 2. Live desktop capture_screen_png(): verifies full PNG on active desktop, or explicit
        //    ERROR_INVALID_HANDLE (6) / ERROR_ACCESS_DENIED (5) when running in an isolated/locked desktop.
        match capture_screen_png() {
            Ok(cap) => {
                assert!(cap.width > 0 && cap.height > 0);
                let b64 = cap
                    .data_url
                    .strip_prefix("data:image/png;base64,")
                    .expect("dataUrl must have image/png base64 prefix");
                let raw_png = base64::engine::general_purpose::STANDARD
                    .decode(b64)
                    .expect("valid base64 PNG payload");
                verify_png_structure_and_crc(&raw_png, cap.width, cap.height);
            }
            Err(e) => {
                assert!(
                    e.contains("错误码 6") || e.contains("错误码 5"),
                    "unexpected capture_screen_png error: {e}"
                );
            }
        }
    }
}

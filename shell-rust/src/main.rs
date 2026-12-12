#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod sys;

use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::http::{Response, StatusCode};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Listener, Manager, RunEvent, State, WindowEvent};

use sys::{HotkeyController, JobChild, SingleInstanceGuard};

const FAILSAFE_HTML: &str = include_str!("../failsafe.html");
const BOOTSTRAP_HTML: &str = include_str!("../bootstrap.html");
const MAX_LOG_LINES: usize = 120;
const WATCHDOG_TICK: Duration = Duration::from_millis(1500);
const SLEEP_JUMP_THRESHOLD: Duration = Duration::from_secs(5);
const INITIAL_HEARTBEAT_GRACE: Duration = Duration::from_secs(12);
const POST_EDIT_GRACE: Duration = Duration::from_secs(6);
const STALE_HEARTBEAT_MS: u64 = 4500;

/// Sliding-window circuit breaker that prevents core restart storms.
struct RestartLimiter {
    window: Duration,
    max_attempts: usize,
    cooldown: Duration,
    attempts: VecDeque<Instant>,
    cooldown_until: Option<Instant>,
}

impl RestartLimiter {
    fn new(window: Duration, max_attempts: usize, cooldown: Duration) -> Self {
        Self {
            window,
            max_attempts: max_attempts.max(1),
            cooldown,
            attempts: VecDeque::new(),
            cooldown_until: None,
        }
    }

    fn try_acquire(&mut self, now: Instant) -> Result<(), Duration> {
        if let Some(until) = self.cooldown_until {
            if now < until {
                return Err(until.saturating_duration_since(now));
            }
            self.cooldown_until = None;
            self.attempts.clear();
        }
        while let Some(&front) = self.attempts.front() {
            if now.saturating_duration_since(front) >= self.window {
                self.attempts.pop_front();
            } else {
                break;
            }
        }
        if self.attempts.len() >= self.max_attempts {
            self.cooldown_until = Some(now + self.cooldown);
            return Err(self.cooldown);
        }
        self.attempts.push_back(now);
        Ok(())
    }

    fn reset(&mut self) {
        self.attempts.clear();
        self.cooldown_until = None;
    }
}

/// Pure, deterministic watchdog decision engine (isolated from Tauri/IO for thorough testing).
#[derive(Debug, Default)]
struct WatchdogEngine {
    fail_streak: u8,
    stale_streak: u8,
    last_tick_at: Option<Instant>,
    canvas_loaded_at: Option<Instant>,
    canvas_loaded_wall_ms: u64,
    last_editing_ended: Option<Instant>,
    baseline_hb_ms: Option<u64>,
    seen_fresh_heartbeat: bool,
}

#[derive(Debug)]
struct WatchdogProbe {
    is_editing: bool,
    is_bootstrapping: bool,
    is_building: bool,
    last_heartbeat_ms: u64,
    last_build_error: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum WatchdogDecision {
    Healthy,
    Grace,
    TriggerFailsafe(String),
}

impl WatchdogEngine {
    fn on_canvas_loaded(&mut self, now: Instant, now_wall_ms: u64, previous_hb_ms: Option<u64>) {
        self.fail_streak = 0;
        self.stale_streak = 0;
        self.canvas_loaded_at = Some(now);
        self.canvas_loaded_wall_ms = now_wall_ms;
        self.last_editing_ended = None;
        self.baseline_hb_ms = previous_hb_ms;
        self.seen_fresh_heartbeat = false;
    }

    fn reset_streaks(&mut self, now: Instant) {
        self.fail_streak = 0;
        self.stale_streak = 0;
        self.last_tick_at = Some(now);
    }

    /// Detects OS sleep/hibernate wakeup via monotonic tick jump and grants fresh recovery grace.
    fn detect_sleep_jump(&mut self, now: Instant) -> bool {
        let jumped = self
            .last_tick_at
            .map(|prev| now.saturating_duration_since(prev) > SLEEP_JUMP_THRESHOLD)
            .unwrap_or(false);
        self.last_tick_at = Some(now);
        if jumped {
            self.fail_streak = 0;
            self.stale_streak = 0;
            self.last_editing_ended = Some(now);
        }
        jumped
    }

    fn on_process_exited(&mut self) -> WatchdogDecision {
        self.fail_streak = 0;
        self.stale_streak = 0;
        WatchdogDecision::TriggerFailsafe("本地内核进程已意外退出，请点击「重启内核」或回退稳定快照。".into())
    }

    fn on_http_failure(&mut self, now: Instant) -> WatchdogDecision {
        if self.detect_sleep_jump(now) {
            return WatchdogDecision::Grace;
        }
        self.fail_streak = self.fail_streak.saturating_add(1);
        if self.fail_streak >= 2 {
            self.fail_streak = 0;
            self.stale_streak = 0;
            WatchdogDecision::TriggerFailsafe("本地内核连续两次未响应健康检查，已切入急救还原页。".into())
        } else {
            WatchdogDecision::Grace
        }
    }

    fn evaluate_probe(&mut self, now: Instant, now_wall_ms: u64, probe: &WatchdogProbe) -> WatchdogDecision {
        self.fail_streak = 0;
        if self.detect_sleep_jump(now) {
            return WatchdogDecision::Grace;
        }
        if probe.is_editing || probe.is_bootstrapping || probe.is_building {
            self.stale_streak = 0;
            self.last_editing_ended = Some(now);
            return WatchdogDecision::Grace;
        }

        let load_age = self.canvas_loaded_at.map(|t| now.saturating_duration_since(t)).unwrap_or(Duration::ZERO);
        let edit_grace = self.last_editing_ended.map(|t| now.saturating_duration_since(t)).unwrap_or(Duration::from_secs(99));

        // Ignore any heartbeat recorded at or before canvas load/previous baseline until the newly loaded page reports.
        let hb = probe.last_heartbeat_ms;
        let is_pre_reload_hb = !self.seen_fresh_heartbeat
            && (self.baseline_hb_ms.map(|b| hb <= b).unwrap_or(false)
                || (self.canvas_loaded_wall_ms > 0 && hb <= self.canvas_loaded_wall_ms));
        if hb == 0 || is_pre_reload_hb {
            self.stale_streak = 0;
            if load_age > INITIAL_HEARTBEAT_GRACE && edit_grace > POST_EDIT_GRACE {
                return WatchdogDecision::TriggerFailsafe("白板加载后超过 12 秒未收到心跳信号，可能存在白屏或脚本异常。".into());
            }
            return WatchdogDecision::Grace;
        }

        self.seen_fresh_heartbeat = true;
        self.baseline_hb_ms = Some(hb);
        let stale_ms = if hb > 1_000_000_000_000 { now_wall_ms.saturating_sub(hb) } else { hb };

        if stale_ms > STALE_HEARTBEAT_MS && load_age > POST_EDIT_GRACE && edit_grace > Duration::from_secs(5) {
            self.stale_streak = self.stale_streak.saturating_add(1);
            // Always require 2 consecutive stale ticks to absorb single transient GC or NTP wall-clock step jitters.
            if self.stale_streak >= 2 {
                self.stale_streak = 0;
                let reason = match probe.last_build_error.as_deref().filter(|s| !s.is_empty()) {
                    Some(err) => format!("页面心跳中断超过 4.5 秒（最近编译异常：{err}）"),
                    None => format!("页面心跳已中断 {:.1} 秒，Nion 已自动熔断保护。", stale_ms as f64 / 1000.0),
                };
                return WatchdogDecision::TriggerFailsafe(reason);
            }
            return WatchdogDecision::Grace;
        }

        self.stale_streak = 0;
        WatchdogDecision::Healthy
    }
}

struct ShellState {
    workspace_dir: PathBuf,
    bun_path: Option<PathBuf>,
    port: u16,
    token: String,
    core: Option<JobChild>,
    bootstrap: Option<JobChild>,
    core_ready: bool,
    restarting: bool,
    shutting_down: bool,
    is_bootstrapping: bool,
    bootstrap_running: bool,
    in_failsafe: bool,
    failsafe_reason: String,
    hotkey_registered: bool,
    hotkey_conflict: Option<String>,
    watchdog: WatchdogEngine,
    restart_limiter: RestartLimiter,
    logs: VecDeque<String>,
}

type SharedState = Arc<Mutex<ShellState>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellInfo {
    port: u16,
    token: String,
    workspace_dir: String,
    reason: String,
    bun_found: bool,
    is_bootstrapping: bool,
    hotkey_registered: bool,
    hotkey_conflict: Option<String>,
}

/// Poison-tolerant lock so exit cleanup & failsafe transitions never silently skip on prior panic.
fn lock_state(shared: &SharedState) -> MutexGuard<'_, ShellState> {
    shared.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_epoch_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn spawn_pipe_reader<R: std::io::Read + Send + 'static>(
    pipe: Option<R>,
    mut on_line: impl FnMut(String) + Send + 'static,
) -> Option<std::thread::JoinHandle<()>> {
    pipe.map(|r| {
        std::thread::spawn(move || {
            for line in BufReader::new(r).lines().map_while(Result::ok) {
                on_line(line);
            }
        })
    })
}

async fn local_api_json(
    shared: &SharedState,
    method: &'static str,
    path: String,
    body: Option<Vec<u8>>,
    timeout_ms: u64,
    label: &'static str,
) -> Result<Value, String> {
    let (port, token) = {
        let st = lock_state(shared);
        (port_or_err(st.port)?, st.token.clone())
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (code, text) = sys::local_http(port, method, &path, Some(&token), body.as_deref(), timeout_ms)?;
        if code >= 400 {
            return Err(format!("{label}接口返回 HTTP {code}: {text}"));
        }
        serde_json::from_str(&text).map_err(|e| format!("解析{label}结果失败: {e}"))
    })
    .await
    .map_err(|e| format!("{label}任务异常: {e}"))?
}

fn push_log(shared: &SharedState, line: String) {
    let mut st = lock_state(shared);
    if st.logs.len() >= MAX_LOG_LINES {
        st.logs.pop_front();
    }
    st.logs.push_back(line);
}

fn is_valid_workspace(dir: &Path) -> bool {
    dir.join("core").join("index.ts").is_file() && dir.join("grow").is_dir()
}

fn is_dir_non_empty(dir: &Path) -> bool {
    dir.is_dir() && fs::read_dir(dir).map(|mut it| it.next().is_some()).unwrap_or(false)
}

fn is_valid_snapshot_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn copy_template_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if matches!(name_str.as_ref(), "node_modules" | "data" | ".git") {
            continue;
        }
        let from = entry.path();
        if fs::symlink_metadata(&from).map(|m| m.file_type().is_symlink()).unwrap_or(true) {
            continue;
        }
        let to = dst.join(&name);
        if ft.is_dir() {
            copy_template_dir(&from, &to)?;
        } else if ft.is_file() && !(name_str == "ECHO.md" && to.exists()) && !to.exists() {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn resolve_workspace(app: &AppHandle) -> PathBuf {
    if let Ok(env_ws) = std::env::var("BAIJING_WORKSPACE").or_else(|_| std::env::var("DABAIKE_WORKSPACE")) {
        let trimmed = env_ws.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(Path::to_path_buf);
        for _ in 0..5 {
            if let Some(dir) = cur {
                candidates.push(dir.clone());
                cur = dir.parent().map(Path::to_path_buf);
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.clone());
        if let Some(p) = cwd.parent() {
            candidates.push(p.to_path_buf());
        }
    }
    if let Some(found) = candidates.into_iter().find(|d| is_valid_workspace(d)) {
        return found;
    }

    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into());
    let ws = PathBuf::from(home).join("BaiJing");
    let _ = fs::create_dir_all(&ws);
    if !is_valid_workspace(&ws) {
        let mut tpls = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                tpls.push(dir.join("template"));
                tpls.push(dir.join("resources").join("template"));
            }
        }
        if let Ok(res_dir) = app.path().resource_dir() {
            tpls.push(res_dir.join("template"));
            tpls.push(res_dir);
        }
        if let Some(tpl) = tpls.into_iter().find(|d| is_valid_workspace(d)) {
            let _ = copy_template_dir(&tpl, &ws);
        }
    }
    ws
}

fn locate_bun(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("bun.exe"));
            candidates.push(dir.join("binaries").join("bun.exe"));
        }
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("bun.exe"));
    }
    if let Ok(home) = std::env::var("USERPROFILE") {
        candidates.push(PathBuf::from(home).join(".bun").join("bin").join("bun.exe"));
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join("bun.exe"));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn inject_shell_meta(html: &str, payload: &Value) -> String {
    let safe_json = payload.to_string().replace("</", "<\\/").replace("<!--", "<\\!--");
    let script = format!("<script>window.__DABAIKE_SHELL__={safe_json};</script>");
    if html.contains("</head>") {
        html.replacen("</head>", &format!("{script}</head>"), 1)
    } else {
        format!("{script}{html}")
    }
}

fn show_and_focus(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn toggle_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false) {
            let _ = win.hide();
        } else {
            show_and_focus(app);
        }
    }
}

fn open_grow_or_workspace(ws: &Path) -> std::io::Result<()> {
    let grow = ws.join("grow");
    sys::open_in_explorer(if grow.is_dir() { &grow } else { ws })
}

// WebView2 can clear the old surface before the new document's first paint.
// Keep only this window's client frame in memory until that paint, never the desktop.
#[cfg(windows)]
mod opening_frame {
    use std::{cell::RefCell, ptr::null_mut};
    use windows_sys::Win32::{
        Foundation::{HWND, RECT},
        Graphics::Gdi::{CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject,
            GetDC, HBITMAP, HDC, RedrawWindow, ReleaseDC, SelectObject, RDW_INVALIDATE, RDW_UPDATENOW},
        UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, FindWindowExW, GetClientRect, GetParent, HWND_TOP,
            IMAGE_BITMAP, IsIconic, IsWindowVisible, PW_RENDERFULLCONTENT, SendMessageW,
            SetWindowPos, ShowWindow, STM_GETIMAGE, STM_SETIMAGE, SWP_HIDEWINDOW, SWP_NOACTIVATE,
            SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_SHOWNA, WS_CHILD, WS_DISABLED},
    };

    #[link(name = "user32")]
    extern "system" { fn PrintWindow(hwnd: HWND, dc: HDC, flags: u32) -> i32; }

    const VISIBILITY_ONLY: u32 = SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER;
    struct Frame { child: HWND, bitmap: HBITMAP, hidden_webview: HWND }
    thread_local! { static FRAME: RefCell<Option<Frame>> = const { RefCell::new(None) }; }

    impl Drop for Frame {
        fn drop(&mut self) {
            unsafe {
                if !self.child.is_null() {
                    let parent = GetParent(self.child);
                    if !self.hidden_webview.is_null() && !parent.is_null() && GetParent(self.hidden_webview) == parent {
                        if SetWindowPos(self.hidden_webview, null_mut(), 0, 0, 0, 0, VISIBILITY_ONLY | SWP_SHOWWINDOW) == 0 {
                            ShowWindow(self.hidden_webview, SW_SHOWNA);
                        }
                    }
                    let image = SendMessageW(self.child, STM_GETIMAGE, IMAGE_BITMAP as _, 0) as HBITMAP;
                    DestroyWindow(self.child);
                    if !image.is_null() && image != self.bitmap { DeleteObject(image); }
                }
                DeleteObject(self.bitmap);
            }
        }
    }

    pub fn clear() { FRAME.set(None); }

    pub fn show(win: &tauri::WebviewWindow) {
        const SS_BITMAP: u32 = 14;
        const PW_CLIENTONLY: u32 = 1;
        let Ok(hwnd) = win.hwnd() else { return };
        let parent = hwnd.0 as HWND;
        // All window and GDI handles stay on the main window's thread.
        unsafe {
            let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            if IsWindowVisible(parent) == 0 || IsIconic(parent) != 0 || GetClientRect(parent, &mut rect) == 0 { return; }
            let (w, h) = (rect.right, rect.bottom);
            if w <= 0 || h <= 0 { return; }
            let dc = GetDC(parent);
            if dc.is_null() { return; }
            let bitmap = CreateCompatibleBitmap(dc, w, h);
            ReleaseDC(parent, dc);
            if bitmap.is_null() { return; }
            let mut frame = Frame { child: null_mut(), bitmap, hidden_webview: null_mut() };
            let copy = CreateCompatibleDC(null_mut());
            if copy.is_null() { return; }
            let old = SelectObject(copy, bitmap);
            let copied = !old.is_null() && PrintWindow(parent, copy, PW_CLIENTONLY | PW_RENDERFULLCONTENT) != 0;
            if !old.is_null() { SelectObject(copy, old); }
            DeleteDC(copy);
            if !copied { return; }
            frame.child = CreateWindowExW(0, windows_sys::w!("STATIC"), null_mut(),
                WS_CHILD | WS_DISABLED | SS_BITMAP, 0, 0, w, h, parent, null_mut(), null_mut(), null_mut());
            if frame.child.is_null() { return; }
            SendMessageW(frame.child, STM_SETIMAGE, IMAGE_BITMAP as _, bitmap as _);
            if SendMessageW(frame.child, STM_GETIMAGE, IMAGE_BITMAP as _, 0) == 0 { return; }
            if SetWindowPos(frame.child, HWND_TOP, 0, 0, w, h, SWP_SHOWWINDOW | SWP_NOACTIVATE) == 0 { return; }
            // WebView2 can paint over a visible sibling even when it is below it in Z order.
            let view = FindWindowExW(parent, null_mut(), windows_sys::w!("WRY_WEBVIEW"), std::ptr::null());
            if !view.is_null() && IsWindowVisible(view) != 0 &&
                SetWindowPos(view, null_mut(), 0, 0, 0, 0, VISIBILITY_ONLY | SWP_HIDEWINDOW) != 0 {
                frame.hidden_webview = view;
            }
            if RedrawWindow(frame.child, std::ptr::null(), null_mut(), RDW_INVALIDATE | RDW_UPDATENOW) == 0 { return; }
            FRAME.set(Some(frame));
        }
    }
}

fn navigate_opening(app: &AppHandle, url: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let win = app.get_webview_window("main").ok_or("主窗口不可用")?;
        let (tx, rx) = std::sync::mpsc::channel();
        let painted = app.once("nion:handoff-painted", move |_| { let _ = tx.send(()); });
        if let Err(error) = app.run_on_main_thread(move || opening_frame::show(&win)) {
            app.unlisten(painted);
            return Err(error.to_string());
        }
        let result = navigate_main(app, url);
        if result.is_ok() { let _ = rx.recv_timeout(Duration::from_secs(1)); }
        app.unlisten(painted);
        app.run_on_main_thread(opening_frame::clear).map_err(|e| e.to_string())?;
        result
    }
    #[cfg(not(windows))]
    navigate_main(app, url)
}

fn splash_handoff_script() -> String {
    use base64::Engine as _;
    let still = base64::engine::general_purpose::STANDARD.encode(include_bytes!("../dist/ink-end.webp"));
    let css = include_str!("../dist/ink.css").replace("ink-end.webp", &format!("data:image/webp;base64,{still}"));
    r#"(() => {
      if (window !== top || location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
          location.pathname !== '/' || location.hash !== '#nion-start') return;
      history.replaceState(history.state, '', location.pathname + location.search);
      const style = document.createElement('style');
      style.textContent = __INK_STYLE__;
      const hold = document.createElement('div');
      hold.id = 'nion-hold';
      hold.setAttribute('aria-hidden', 'true');
      function sync() {
        if (document.getElementById('root')?.firstChild) return clear();
        if (document.documentElement && !hold.isConnected) {
          document.documentElement.append(style, hold);
        }
      }
      const observer = new MutationObserver(sync);
      function clear() {
        observer.disconnect();
        hold.remove();
        style.remove();
        clearTimeout(timeout);
      }
      const timeout = setTimeout(clear, 12000);
      observer.observe(document, { childList: true, subtree: true });
      sync();
      const paint = new PerformanceObserver(entries => {
        if (!entries.getEntriesByName('first-contentful-paint').length) return;
        paint.disconnect();
        requestAnimationFrame(() => window.__TAURI__?.event.emit('nion:handoff-painted').catch(console.warn));
      });
      paint.observe({ type: 'paint', buffered: true });
    })();"#.replace("__INK_STYLE__", &json!(css).to_string())
}

fn navigate_main(app: &AppHandle, url_str: &str) -> Result<(), String> {
    let url = url_str.parse::<tauri::Url>().map_err(|e| format!("无效跳转地址 {url_str}: {e}"))?;
    let win = app.get_webview_window("main").ok_or_else(|| "主窗口不可用".to_string())?;
    win.navigate(url).map_err(|e| format!("页面跳转失败: {e}"))
}

fn switch_to_failsafe(app: &AppHandle, shared: &SharedState, reason: impl Into<String>) {
    let reason_str = reason.into();
    {
        let mut st = lock_state(shared);
        if st.shutting_down {
            return;
        }
        st.in_failsafe = true;
        st.failsafe_reason = reason_str;
    }
    let _ = navigate_main(app, &format!("http://dabaike.localhost/failsafe?t={}", now_epoch_ms()));
}

fn stop_all_children(shared: &SharedState) {
    let (core, bootstrap) = {
        let mut st = lock_state(shared);
        st.shutting_down = true;
        st.core_ready = false;
        st.bootstrap_running = false;
        (st.core.take(), st.bootstrap.take())
    };
    drop(core);
    drop(bootstrap);
}

struct RestartGuard {
    shared: SharedState,
}

impl Drop for RestartGuard {
    fn drop(&mut self) {
        lock_state(&self.shared).restarting = false;
    }
}

fn launch_core_and_navigate(
    app: &AppHandle,
    shared: &SharedState,
    splash: Option<std::sync::mpsc::Receiver<()>>,
) -> Result<(), String> {
    // The initial WebView plays in parallel with startup. Never gate a restart on it.
    let splash_deadline = Instant::now() + Duration::from_secs(3);
    let (workspace, bun_path, old_core) = {
        let mut st = lock_state(shared);
        if st.shutting_down {
            return Err("应用正在退出".into());
        }
        if st.restarting {
            return Err("内核正在重启中，请稍候…".into());
        }
        if let Err(wait) = st.restart_limiter.try_acquire(Instant::now()) {
            return Err(format!(
                "内核短时间内重启过于频繁，已触发防重启风暴保护，请等待 {} 秒后再试。",
                wait.as_secs().max(1)
            ));
        }
        st.restarting = true;
        st.core_ready = false;
        st.port = 0;
        let old = st.core.take();
        if st.bun_path.is_none() {
            st.bun_path = locate_bun(app);
        }
        (st.workspace_dir.clone(), st.bun_path.clone(), old)
    };
    let _guard = RestartGuard { shared: shared.clone() };
    // Terminate previous process tree outside state lock
    drop(old_core);

    let bun = bun_path.ok_or_else(|| {
        "未找到 bun.exe（请将 bun.exe 放在 baijing.exe 同级目录，或安装至 %USERPROFILE%\\.bun\\bin\\bun.exe）".to_string()
    })?;
    if !workspace.join("core").join("index.ts").is_file() {
        return Err(format!("工作区缺少 core/index.ts：{}", workspace.display()));
    }

    let port = sys::free_loopback_port().map_err(|e| format!("无法分配本地端口: {e}"))?;
    let token = sys::random_hex_token(32);

    let mut cmd = Command::new(&bun);
    cmd.args(["run", "core/index.ts"])
        .current_dir(&workspace)
        .env("BAIJING_PORT", port.to_string())
        .env("BAIJING_TOKEN", &token)
        .env("BAIJING_WORKSPACE", &workspace)
        .env("DABAIKE_PORT", port.to_string())
        .env("DABAIKE_TOKEN", &token)
        .env("DABAIKE_WORKSPACE", &workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut job_child = JobChild::spawn(&mut cmd)
        .map_err(|e| format!("启动本地内核失败 ({}): {e}", bun.display()))?;

    let s_out = shared.clone();
    let _ = spawn_pipe_reader(job_child.child.stdout.take(), move |l| push_log(&s_out, format!("[core] {l}")));
    let s_err = shared.clone();
    let _ = spawn_pipe_reader(job_child.child.stderr.take(), move |l| push_log(&s_err, format!("[stderr] {l}")));

    {
        let mut st = lock_state(shared);
        if st.shutting_down {
            drop(job_child);
            return Err("应用正在退出".into());
        }
        st.port = port;
        st.token = token.clone();
        st.core = Some(job_child);
    }

    let cleanup_failed_core = || {
        let failed = {
            let mut st = lock_state(shared);
            st.core_ready = false;
            st.port = 0;
            st.core.take()
        };
        drop(failed);
    };

    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        {
            let mut st = lock_state(shared);
            if st.shutting_down {
                return Err("应用正在退出".into());
            }
            if let Some(ref mut jc) = st.core {
                if let Ok(Some(status)) = jc.child.try_wait() {
                    drop(st);
                    cleanup_failed_core();
                    return Err(format!("本地内核启动后立即退出（退出码 {status}）"));
                }
            } else {
                return Err("内核启动被中断".into());
            }
        }
        if let Ok((200, body)) = sys::local_http(port, "GET", "/api/health", None, None, 600) {
            let ready = serde_json::from_str::<Value>(&body).is_ok_and(|health| {
                health["ok"] == true && (splash.is_none() || health["status"] == "ready")
            });
            if ready {
                if let Some(done) = &splash {
                    let remaining = splash_deadline.saturating_duration_since(Instant::now());
                    if !remaining.is_zero() && matches!(
                        done.recv_timeout(remaining.min(Duration::from_millis(150))),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    ) {
                        continue;
                    }
                }
                {
                    let mut st = lock_state(shared);
                    if st.shutting_down {
                        return Err("应用正在退出".into());
                    }
                    st.core_ready = true;
                    st.is_bootstrapping = false;
                    if splash.is_some() && st.in_failsafe {
                        return Ok(()); // Keep a recovery page opened manually during startup.
                    }
                    st.in_failsafe = false;
                    st.watchdog.on_canvas_loaded(Instant::now(), now_epoch_ms(), None);
                }
                let url = format!("http://127.0.0.1:{port}/?token={token}");
                return if splash.is_some() {
                    navigate_opening(app, &format!("{url}#nion-start"))
                } else {
                    navigate_main(app, &url)
                };
            }
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    cleanup_failed_core();
    Err("等待本地内核 /api/health 就绪超时（30 秒）".into())
}

fn spawn_watchdog(app: AppHandle, shared: SharedState) {
    std::thread::spawn(move || loop {
        std::thread::sleep(WATCHDOG_TICK);

        let (shutting_down, active, port, token, exited) = {
            let mut st = lock_state(&shared);
            if st.shutting_down {
                break;
            }
            let exited = st.core.as_mut().map(|jc| matches!(jc.child.try_wait(), Ok(Some(_)))).unwrap_or(false);
            let active = st.core_ready && !st.is_bootstrapping && !st.in_failsafe && !st.restarting;
            if !active {
                st.watchdog.reset_streaks(Instant::now());
            }
            (st.shutting_down, active, st.port, st.token.clone(), exited)
        };

        if shutting_down {
            break;
        }
        if !active {
            continue;
        }
        if exited {
            let decision = lock_state(&shared).watchdog.on_process_exited();
            if let WatchdogDecision::TriggerFailsafe(reason) = decision {
                switch_to_failsafe(&app, &shared, reason);
            }
            continue;
        }

        // Measure OS sleep jump strictly across the tick sleep interval before starting local_http.
        if lock_state(&shared).watchdog.detect_sleep_jump(Instant::now()) {
            continue;
        }

        let http_res = sys::local_http(port, "GET", "/api/watchdog", Some(&token), None, 2000);
        let now = Instant::now();
        let decision = match http_res {
            Ok((200, body)) => match serde_json::from_str::<Value>(&body) {
                Ok(v) => {
                    let probe = WatchdogProbe {
                        is_editing: v.get("isEditing").and_then(Value::as_bool).unwrap_or(false),
                        is_bootstrapping: v.get("isBootstrapping").and_then(Value::as_bool).unwrap_or(false),
                        is_building: v.get("buildStatus").and_then(Value::as_str) == Some("building"),
                        last_heartbeat_ms: v.get("lastHeartbeatMs").and_then(Value::as_u64).unwrap_or(0),
                        last_build_error: v.get("lastBuildError").and_then(Value::as_str).map(ToString::to_string),
                    };
                    let mut st = lock_state(&shared);
                    let dec = st.watchdog.evaluate_probe(now, now_epoch_ms(), &probe);
                    if dec == WatchdogDecision::Healthy {
                        st.restart_limiter.reset();
                    }
                    dec
                }
                Err(_) => lock_state(&shared).watchdog.on_http_failure(now),
            },
            _ => lock_state(&shared).watchdog.on_http_failure(now),
        };

        if let WatchdogDecision::TriggerFailsafe(reason) = decision {
            switch_to_failsafe(&app, &shared, reason);
        }
    });
}

fn port_or_err(port: u16) -> Result<u16, String> {
    if port == 0 { Err("内核端口未就绪".into()) } else { Ok(port) }
}

#[tauri::command]
fn open_workspace_dir(state: State<'_, SharedState>) -> Result<(), String> {
    let ws = lock_state(state.inner()).workspace_dir.clone();
    open_grow_or_workspace(&ws).map_err(|e| format!("打开目录失败: {e}"))
}

#[tauri::command]
fn enter_failsafe(app: AppHandle, state: State<'_, SharedState>, reason: Option<String>) -> Result<(), String> {
    switch_to_failsafe(&app, state.inner(), reason.unwrap_or_else(|| "已手动进入只读急救还原页".into()));
    Ok(())
}

#[tauri::command]
fn reload_canvas(app: AppHandle, state: State<'_, SharedState>) -> Result<(), String> {
    let (port, token) = {
        let mut st = lock_state(state.inner());
        if !st.core_ready || st.port == 0 || st.core.is_none() {
            return Err("内核尚未就绪，请先点击「重启内核」".into());
        }
        st.in_failsafe = false;
        let prev_hb = st.watchdog.baseline_hb_ms;
        st.watchdog.on_canvas_loaded(Instant::now(), now_epoch_ms(), prev_hb);
        (st.port, st.token.clone())
    };
    navigate_main(&app, &format!("http://127.0.0.1:{port}/?token={token}"))
}

#[tauri::command]
async fn restart_core(app: AppHandle, state: State<'_, SharedState>) -> Result<(), String> {
    let shared = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || launch_core_and_navigate(&app, &shared, None))
        .await
        .map_err(|e| format!("重启任务异常: {e}"))?
}

#[tauri::command]
fn get_shell_info(state: State<'_, SharedState>) -> Result<ShellInfo, String> {
    let st = lock_state(state.inner());
    Ok(ShellInfo {
        port: st.port,
        token: st.token.clone(),
        workspace_dir: st.workspace_dir.to_string_lossy().into_owned(),
        reason: st.failsafe_reason.clone(),
        bun_found: st.bun_path.is_some(),
        is_bootstrapping: st.is_bootstrapping,
        hotkey_registered: st.hotkey_registered,
        hotkey_conflict: st.hotkey_conflict.clone(),
    })
}

#[tauri::command]
fn get_core_logs(state: State<'_, SharedState>) -> Result<Vec<String>, String> {
    Ok(lock_state(state.inner()).logs.iter().cloned().collect())
}

#[tauri::command]
async fn failsafe_list_snapshots(state: State<'_, SharedState>) -> Result<Value, String> {
    local_api_json(state.inner(), "GET", "/api/snapshots".into(), None, 3000, "快照").await
}

#[tauri::command]
async fn failsafe_rollback(state: State<'_, SharedState>, id: String) -> Result<Value, String> {
    if !is_valid_snapshot_id(&id) {
        return Err("无效的快照 ID".into());
    }
    local_api_json(
        state.inner(),
        "POST",
        format!("/api/snapshots/{id}/rollback"),
        Some(b"{}".to_vec()),
        15000,
        "回退",
    )
    .await
}

#[tauri::command]
async fn capture_screen(app: AppHandle) -> Result<Value, String> {
    let was_visible = app
        .get_webview_window("main")
        .map(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
        .unwrap_or(false);

    if was_visible {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.hide();
        }
    }

    let join_res = tauri::async_runtime::spawn_blocking(move || {
        if was_visible {
            std::thread::sleep(Duration::from_millis(120));
        }
        sys::capture_screen_png()
    })
    .await;

    if was_visible {
        show_and_focus(&app);
    }

    let cap = join_res.map_err(|e| format!("截屏任务异常: {e}"))??;
    Ok(json!({
        "ok": true,
        "dataUrl": cap.data_url,
        "width": cap.width,
        "height": cap.height,
    }))
}

#[tauri::command]
fn window_minimize(window: tauri::WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: tauri::WebviewWindow) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn window_is_maximized(window: tauri::WebviewWindow) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_close(window: tauri::WebviewWindow) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_start_dragging(window: tauri::WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[cfg(target_os = "windows")]
fn apply_win11_rounded_corners(win: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE};
    if let Ok(hwnd) = win.hwnd() {
        // DWMWCP_ROUND = 2，在 Windows 11 上为无边框窗口启用系统原生圆角
        let pref: u32 = 2;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd.0 as _,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                &pref as *const u32 as *const _,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_win11_rounded_corners(_win: &tauri::WebviewWindow) {}

#[tauri::command]
fn start_bootstrap(app: AppHandle, state: State<'_, SharedState>, use_mirror: bool) -> Result<(), String> {
    let (workspace, bun_path) = {
        let mut st = lock_state(state.inner());
        if st.bootstrap_running || st.shutting_down {
            return Ok(());
        }
        st.bootstrap_running = true;
        st.is_bootstrapping = true;
        if st.bun_path.is_none() {
            st.bun_path = locate_bun(&app);
        }
        (st.workspace_dir.clone(), st.bun_path.clone())
    };

    let shared = state.inner().clone();
    std::thread::spawn(move || {
        let emit_err = |msg: String| {
            lock_state(&shared).bootstrap_running = false;
            let _ = app.emit("bootstrap:log", format!("✗ {msg}"));
            let _ = app.emit("bootstrap:status", json!({ "state": "error", "message": msg }));
        };

        let Some(bun) = bun_path else {
            emit_err("未找到 bun.exe，请先安装 Bun 或将 bun.exe 放在 baijing.exe 同级目录。".into());
            return;
        };

        let mut cmd = Command::new(&bun);
        cmd.arg("install").current_dir(&workspace);
        if use_mirror {
            cmd.args(["--registry", "https://registry.npmmirror.com"]);
        }
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());

        let mut jc = match JobChild::spawn(&mut cmd) {
            Ok(c) => c,
            Err(e) => {
                emit_err(format!("启动 bun install 失败: {e}"));
                return;
            }
        };

        let app_o = app.clone();
        let out_handle = spawn_pipe_reader(jc.child.stdout.take(), move |l| { let _ = app_o.emit("bootstrap:log", l); });
        let app_e = app.clone();
        let err_handle = spawn_pipe_reader(jc.child.stderr.take(), move |l| { let _ = app_e.emit("bootstrap:log", l); });

        {
            let mut st = lock_state(&shared);
            if st.shutting_down {
                drop(jc);
                return;
            }
            st.bootstrap = Some(jc);
        }

        // Poll child completion while allowing stop_all_children() to drop and kill it cleanly.
        let status = loop {
            let poll = {
                let mut st = lock_state(&shared);
                if st.shutting_down {
                    break None;
                }
                match st.bootstrap.as_mut() {
                    Some(b) => match b.child.try_wait() {
                        Ok(Some(s)) => Some(Ok(s)),
                        Ok(None) => None,
                        Err(e) => Some(Err(e)),
                    },
                    None => break None,
                }
            };
            if let Some(res) = poll {
                break Some(res);
            }
            std::thread::sleep(Duration::from_millis(120));
        };

        let finished = lock_state(&shared).bootstrap.take();
        drop(finished);
        if let Some(h) = out_handle { let _ = h.join(); }
        if let Some(h) = err_handle { let _ = h.join(); }

        let Some(status) = status else { return };
        match status {
            Ok(s) if s.success() => {
                let _ = app.emit("bootstrap:log", "✓ 依赖安装完成，正在启动本地内核…");
                let _ = app.emit("bootstrap:status", json!({ "state": "done" }));
                let launch_res = launch_core_and_navigate(&app, &shared, None);
                {
                    let mut st = lock_state(&shared);
                    st.bootstrap_running = false;
                    st.is_bootstrapping = false;
                }
                if let Err(e) = launch_res {
                    switch_to_failsafe(&app, &shared, e);
                }
            }
            Ok(s) => emit_err(format!("bun install 退出失败（退出码 {s}），可切换国内镜像后重试。")),
            Err(e) => emit_err(format!("等待依赖安装结束失败: {e}")),
        }
    });

    Ok(())
}

fn http_response(status: StatusCode, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn is_allowed_failsafe_proxy_endpoint(method: &str, path: &str) -> bool {
    if method == "GET" && path == "/api/snapshots" {
        return true;
    }
    if method == "POST" {
        if let Some(rest) = path.strip_prefix("/api/snapshots/") {
            if let Some(id) = rest.strip_suffix("/rollback") {
                return is_valid_snapshot_id(id);
            }
        }
    }
    false
}

fn is_allowed_protocol_origin(req: &tauri::http::Request<Vec<u8>>) -> bool {
    let Some(origin) = req.headers().get("origin").and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let low = origin.trim().to_ascii_lowercase();
    matches!(
        low.as_str(),
        "http://dabaike.localhost" | "https://dabaike.localhost" | "dabaike://localhost"
    )
}

fn handle_dabaike_protocol(shared: &SharedState, req: tauri::http::Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = req.uri().path();
    if path.starts_with("/api/") {
        if !is_allowed_protocol_origin(&req) {
            return http_response(
                StatusCode::FORBIDDEN,
                "application/json; charset=utf-8",
                json!({ "ok": false, "error": "Forbidden origin" }).to_string().into_bytes(),
            );
        }
        let method = req.method().as_str();
        if !is_allowed_failsafe_proxy_endpoint(method, path) {
            return http_response(
                StatusCode::FORBIDDEN,
                "application/json; charset=utf-8",
                json!({ "ok": false, "error": "Endpoint not allowed on failsafe protocol" }).to_string().into_bytes(),
            );
        }
        let (port, expected_token) = {
            let st = lock_state(shared);
            (st.port, st.token.clone())
        };
        let provided_token = req
            .headers()
            .get("x-dabaike-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if expected_token.is_empty() || provided_token != expected_token {
            return http_response(
                StatusCode::UNAUTHORIZED,
                "application/json; charset=utf-8",
                json!({ "ok": false, "error": "Unauthorized" }).to_string().into_bytes(),
            );
        }
        let pq = req.uri().path_and_query().map(|v| v.as_str()).unwrap_or(path);
        let body = if req.body().is_empty() { None } else { Some(req.body().as_slice()) };
        return match sys::local_http(port, method, pq, Some(&expected_token), body, 10000) {
            Ok((code, text)) => {
                let status = if (100..=599).contains(&code) {
                    StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY)
                } else {
                    StatusCode::BAD_GATEWAY
                };
                http_response(status, "application/json; charset=utf-8", text.into_bytes())
            }
            Err(e) => http_response(StatusCode::BAD_GATEWAY, "application/json; charset=utf-8", json!({ "ok": false, "error": e }).to_string().into_bytes()),
        };
    }

    let meta = {
        let st = lock_state(shared);
        json!({
            "port": st.port,
            "token": st.token,
            "reason": st.failsafe_reason,
            "workspaceDir": st.workspace_dir.to_string_lossy(),
            "bunFound": st.bun_path.is_some(),
            "hotkeyRegistered": st.hotkey_registered,
            "hotkeyConflict": st.hotkey_conflict,
        })
    };
    let tpl = if path.starts_with("/bootstrap") { BOOTSTRAP_HTML } else { FAILSAFE_HTML };
    http_response(StatusCode::OK, "text/html; charset=utf-8", inject_shell_meta(tpl, &meta).into_bytes())
}

fn main() {
    let Some(single_instance) = SingleInstanceGuard::acquire() else {
        return;
    };

    let shared: SharedState = Arc::new(Mutex::new(ShellState {
        workspace_dir: PathBuf::new(),
        bun_path: None,
        port: 0,
        token: String::new(),
        core: None,
        bootstrap: None,
        core_ready: false,
        restarting: false,
        shutting_down: false,
        is_bootstrapping: false,
        bootstrap_running: false,
        in_failsafe: false,
        failsafe_reason: String::new(),
        hotkey_registered: true,
        hotkey_conflict: None,
        watchdog: WatchdogEngine::default(),
        restart_limiter: RestartLimiter::new(Duration::from_secs(60), 5, Duration::from_secs(15)),
        logs: VecDeque::with_capacity(MAX_LOG_LINES),
    }));

    let proto_state = shared.clone();
    let setup_state = shared.clone();
    let exit_state = shared.clone();

    let app = tauri::Builder::default()
        .plugin(tauri::plugin::Builder::<_>::new("nion-opening")
            .js_init_script(splash_handoff_script())
            .build())
        .manage(shared)
        .manage(single_instance)
        .register_asynchronous_uri_scheme_protocol("dabaike", move |_ctx, req, responder| {
            let st = proto_state.clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(handle_dabaike_protocol(&st, req));
            });
        })
        .invoke_handler(tauri::generate_handler![
            open_workspace_dir,
            enter_failsafe,
            reload_canvas,
            restart_core,
            get_shell_info,
            get_core_logs,
            start_bootstrap,
            failsafe_list_snapshots,
            failsafe_rollback,
            capture_screen,
            window_minimize,
            window_toggle_maximize,
            window_is_maximized,
            window_close,
            window_start_dragging,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let (finished, splash) = std::sync::mpsc::channel();
            let listener = handle.once("nion:splash-finished", move |_| {
                let _ = finished.send(());
            });
            let ws = resolve_workspace(&handle);
            let bun = locate_bun(&handle);
            {
                let mut st = lock_state(&setup_state);
                st.workspace_dir = ws.clone();
                st.bun_path = bun;
            }

            let i_toggle = MenuItem::with_id(app, "toggle", "显示/隐藏 Nion", true, None::<&str>)?;
            let i_open = MenuItem::with_id(app, "open_dir", "打开本地目录", true, None::<&str>)?;
            let i_rescue = MenuItem::with_id(app, "failsafe", "急救还原页", true, None::<&str>)?;
            let i_quit = MenuItem::with_id(app, "quit", "彻底退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&i_toggle, &i_open, &i_rescue, &i_quit])?;

            let tray_state = setup_state.clone();
            let mut tray_builder = TrayIconBuilder::with_id("baijing-tray")
                .tooltip("Nion (Alt+Space)")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                        toggle_window(tray.app_handle());
                    }
                })
                .on_menu_event(move |app, ev| match ev.id.as_ref() {
                    "toggle" => toggle_window(app),
                    "open_dir" => {
                        let ws_dir = lock_state(&tray_state).workspace_dir.clone();
                        let _ = open_grow_or_workspace(&ws_dir);
                    }
                    "failsafe" => {
                        show_and_focus(app);
                        switch_to_failsafe(app, &tray_state, "从系统托盘手动打开只读急救还原页");
                    }
                    "quit" => {
                        stop_all_children(&tray_state);
                        app.exit(0);
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            let hk_toggle_app = handle.clone();
            let hk_fail_app = handle.clone();
            let hk_fail_state = setup_state.clone();
            let hotkeys = Arc::new(HotkeyController::start(
                move || toggle_window(&hk_toggle_app),
                move || {
                    show_and_focus(&hk_fail_app);
                    switch_to_failsafe(&hk_fail_app, &hk_fail_state, "已通过快捷键 Ctrl+Shift+K 触发急救保护模式");
                },
            ));
            let hotkey_ok = hotkeys.alt_space_registered();
            let hotkey_conflict = hotkeys.hotkey_conflict_message();
            {
                let mut st = lock_state(&setup_state);
                st.hotkey_registered = hotkey_ok;
                st.hotkey_conflict = hotkey_conflict.clone();
            }
            if let Some(ref conflict) = hotkey_conflict {
                push_log(&setup_state, format!("[shell] {conflict}"));
            }
            app.manage(hotkeys.clone());

            let focus_app = handle.clone();
            app.state::<SingleInstanceGuard>().spawn_focus_listener(move || show_and_focus(&focus_app));

            if let Some(win) = app.get_webview_window("main") {
                apply_win11_rounded_corners(&win);
                if win.is_focused().unwrap_or(false) {
                    hotkeys.set_failsafe_active(true);
                }
                let win_c = win.clone();
                let hk_c = hotkeys;
                win.on_window_event(move |ev| match ev {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let _ = win_c.hide();
                        hk_c.set_failsafe_active(false);
                    }
                    WindowEvent::Focused(focused) => hk_c.set_failsafe_active(*focused),
                    #[cfg(windows)]
                    WindowEvent::Resized(_) | WindowEvent::Destroyed => opening_frame::clear(),
                    _ => {}
                });
            }

            let boot_app = handle.clone();
            let boot_state = setup_state.clone();
            std::thread::spawn(move || {
                if !is_valid_workspace(&ws) {
                    switch_to_failsafe(&boot_app, &boot_state, format!("未在工作区找到核心代码（{}），请检查模板或安装目录。", ws.display()));
                } else if !is_dir_non_empty(&ws.join("node_modules")) {
                    lock_state(&boot_state).is_bootstrapping = true;
                    let _ = navigate_main(&boot_app, &format!("http://dabaike.localhost/bootstrap?t={}", now_epoch_ms()));
                } else if let Err(err) = launch_core_and_navigate(&boot_app, &boot_state, Some(splash)) {
                    switch_to_failsafe(&boot_app, &boot_state, err);
                }
                boot_app.unlisten(listener);
            });

            spawn_watchdog(handle, setup_state);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error building Baijing Tauri application");

    app.run(move |_app, event| {
        if let RunEvent::Exit = event {
            stop_all_children(&exit_state);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok_probe(hb: u64) -> WatchdogProbe {
        WatchdogProbe {
            is_editing: false,
            is_bootstrapping: false,
            is_building: false,
            last_heartbeat_ms: hb,
            last_build_error: None,
        }
    }

    #[test]
    fn watchdog_triggers_on_two_consecutive_http_failures_and_resets_on_recovery() {
        let mut wd = WatchdogEngine::default();
        let t0 = Instant::now();
        wd.on_canvas_loaded(t0, 1_700_000_000_000, None);
        wd.reset_streaks(t0);

        assert_eq!(wd.on_http_failure(t0 + Duration::from_millis(1500)), WatchdogDecision::Grace);
        // Recovery clears streak
        assert_eq!(
            wd.evaluate_probe(t0 + Duration::from_secs(3), 1_700_000_003_000, &ok_probe(1_700_000_002_500)),
            WatchdogDecision::Healthy
        );
        assert_eq!(wd.on_http_failure(t0 + Duration::from_millis(4500)), WatchdogDecision::Grace);
        assert!(matches!(
            wd.on_http_failure(t0 + Duration::from_secs(6)),
            WatchdogDecision::TriggerFailsafe(_)
        ));
    }

    #[test]
    fn watchdog_grants_full_12s_grace_after_reload_even_when_old_heartbeat_remains() {
        let mut wd = WatchdogEngine::default();
        let t0 = Instant::now();
        let old_hb = 1_700_000_000_000u64;
        wd.on_canvas_loaded(t0, old_hb + 1_000, Some(old_hb));
        wd.reset_streaks(t0);

        // Even if core observed a slightly newer pre-reload heartbeat (old_hb + 800 <= canvas_loaded_wall_ms),
        // it must stay in Grace for the full 12s rather than flipping Healthy or firing early at 6.5s.
        let pre_reload_hb = old_hb + 800;
        assert_eq!(
            wd.evaluate_probe(t0 + Duration::from_secs(2), old_hb + 3_000, &ok_probe(pre_reload_hb)),
            WatchdogDecision::Grace
        );
        assert_eq!(
            wd.evaluate_probe(t0 + Duration::from_secs(5), old_hb + 6_000, &ok_probe(pre_reload_hb)),
            WatchdogDecision::Grace
        );
        assert_eq!(
            wd.evaluate_probe(t0 + Duration::from_secs(8), old_hb + 9_000, &ok_probe(pre_reload_hb)),
            WatchdogDecision::Grace
        );
        // Past 12s with still no fresh heartbeat -> triggers failsafe
        assert!(matches!(
            wd.evaluate_probe(t0 + Duration::from_secs(11), old_hb + 12_000, &ok_probe(pre_reload_hb)),
            WatchdogDecision::Grace
        ));
        assert!(matches!(
            wd.evaluate_probe(t0 + Duration::from_secs(13), old_hb + 14_000, &ok_probe(pre_reload_hb)),
            WatchdogDecision::TriggerFailsafe(_)
        ));
    }

    #[test]
    fn watchdog_absorbs_os_sleep_wakeup_jump_without_false_failsafe() {
        let mut wd = WatchdogEngine::default();
        let t0 = Instant::now();
        let wall0 = 1_700_000_000_000u64;
        wd.on_canvas_loaded(t0, wall0, None);
        wd.reset_streaks(t0);
        assert_eq!(wd.evaluate_probe(t0 + Duration::from_secs(2), wall0 + 2_000, &ok_probe(wall0 + 1_900)), WatchdogDecision::Healthy);

        // Simulate 30s OS hibernate/sleep jump: monotonic gap > 5s grants recovery grace
        let after_sleep = t0 + Duration::from_secs(32);
        assert_eq!(
            wd.evaluate_probe(after_sleep, wall0 + 32_000, &ok_probe(wall0 + 1_900)),
            WatchdogDecision::Grace
        );
        // Next tick receives fresh heartbeat after wakeup -> back to Healthy
        assert_eq!(
            wd.evaluate_probe(after_sleep + Duration::from_millis(1500), wall0 + 33_500, &ok_probe(wall0 + 33_400)),
            WatchdogDecision::Healthy
        );
    }

    #[test]
    fn watchdog_triggers_on_sustained_stale_heartbeat_and_includes_build_error() {
        let mut wd = WatchdogEngine::default();
        let t0 = Instant::now();
        let wall0 = 1_700_000_000_000u64;
        wd.on_canvas_loaded(t0, wall0, None);
        wd.reset_streaks(t0);

        for sec in [2, 4, 6, 8] {
            assert_eq!(
                wd.evaluate_probe(t0 + Duration::from_secs(sec), wall0 + sec * 1000, &ok_probe(wall0 + sec * 1000 - 200)),
                WatchdogDecision::Healthy
            );
        }
        // Heartbeat freezes at wall0 + 7_800; at +13s stale_ms = 5200ms (1st tick -> Grace), +14.5s stale_ms = 6700ms (2nd tick -> TriggerFailsafe)
        let mut stale_probe = ok_probe(wall0 + 7_800);
        stale_probe.last_build_error = Some("TS2322 type error".into());
        assert_eq!(wd.evaluate_probe(t0 + Duration::from_secs(10), wall0 + 10_000, &stale_probe), WatchdogDecision::Healthy);
        assert_eq!(wd.evaluate_probe(t0 + Duration::from_secs(13), wall0 + 13_000, &stale_probe), WatchdogDecision::Grace);
        match wd.evaluate_probe(t0 + Duration::from_millis(14_500), wall0 + 14_500, &stale_probe) {
            WatchdogDecision::TriggerFailsafe(msg) => assert!(msg.contains("TS2322")),
            other => panic!("expected TriggerFailsafe, got {other:?}"),
        }
    }

    #[test]
    fn watchdog_never_triggers_while_editing_or_building() {
        let mut wd = WatchdogEngine::default();
        let t0 = Instant::now();
        let wall0 = 1_700_000_000_000u64;
        wd.on_canvas_loaded(t0, wall0, None);
        wd.reset_streaks(t0);

        for i in 1..=20 {
            let mut p = ok_probe(0);
            p.is_editing = i % 2 == 0;
            p.is_building = i % 2 == 1;
            assert_eq!(wd.evaluate_probe(t0 + Duration::from_secs(i * 2), wall0 + i * 2000, &p), WatchdogDecision::Grace);
        }
    }

    #[test]
    fn restart_limiter_blocks_storms_and_recovers_after_cooldown_or_reset() {
        let mut lim = RestartLimiter::new(Duration::from_secs(60), 3, Duration::from_secs(15));
        let t0 = Instant::now();

        assert!(lim.try_acquire(t0).is_ok());
        assert!(lim.try_acquire(t0 + Duration::from_secs(2)).is_ok());
        assert!(lim.try_acquire(t0 + Duration::from_secs(4)).is_ok());
        // 4th attempt within window trips circuit breaker
        assert_eq!(lim.try_acquire(t0 + Duration::from_secs(5)), Err(Duration::from_secs(15)));
        // Still blocked during cooldown
        assert!(lim.try_acquire(t0 + Duration::from_secs(10)).is_err());
        // Allowed once cooldown expires
        assert!(lim.try_acquire(t0 + Duration::from_secs(21)).is_ok());
        // Reset clears window immediately
        lim.reset();
        assert!(lim.try_acquire(t0 + Duration::from_secs(22)).is_ok());
    }

    #[test]
    fn property_randomized_watchdog_and_limiter_invariants() {
        let mut state: u32 = 20261207;
        let mut next_u32 = || {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            state
        };

        let mut wd = WatchdogEngine::default();
        let mut lim = RestartLimiter::new(Duration::from_secs(60), 5, Duration::from_secs(15));
        let mut now = Instant::now();
        let mut wall = 1_700_000_000_000u64;
        wd.on_canvas_loaded(now, wall, None);
        wd.reset_streaks(now);

        for _ in 0..500 {
            let step_ms = ((next_u32() % 3000) + 500) as u64;
            now += Duration::from_millis(step_ms);
            wall += step_ms;
            match next_u32() % 5 {
                0 => {
                    let p = ok_probe(wall.saturating_sub((next_u32() % 2000) as u64));
                    let dec = wd.evaluate_probe(now, wall, &p);
                    assert_ne!(dec, WatchdogDecision::TriggerFailsafe(String::new()));
                }
                1 => {
                    let mut p = ok_probe(0);
                    p.is_editing = true;
                    assert_eq!(wd.evaluate_probe(now, wall, &p), WatchdogDecision::Grace);
                }
                2 => {
                    let _ = wd.on_http_failure(now);
                }
                3 => {
                    let _ = lim.try_acquire(now);
                }
                _ => {
                    let p = ok_probe(wall.saturating_sub((next_u32() % 12000) as u64));
                    let _ = wd.evaluate_probe(now, wall, &p);
                }
            }
        }
    }

    #[test]
    fn inject_shell_meta_escapes_closing_tags_and_validates_snapshot_id() {
        let html = "<html><head></head><body></body></html>";
        let out = inject_shell_meta(html, &json!({ "reason": "</script><script>alert(1)</script><!--" }));
        assert!(!out.contains("</script><script>alert"));
        assert!(out.contains("<\\/script>"));

        assert!(is_valid_snapshot_id("snap_abc123_x-y"));
        assert!(!is_valid_snapshot_id(""));
        assert!(!is_valid_snapshot_id("../etc/passwd"));
        assert!(!is_valid_snapshot_id("snap/123"));
        assert!(!is_valid_snapshot_id(&"a".repeat(65)));
    }

    #[test]
    fn regression_protocol_enforces_origin_whitelist_token_and_status_bounds() {
        use std::io::{Read, Write};
        use std::net::{Shutdown, TcpListener};

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = std::thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = s1.read(&mut buf);
            let _ = s1.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\n\r\n{\"snapshots\":[]}");
            let _ = s1.shutdown(Shutdown::Write);
            drop(s1);

            let (mut s2, _) = listener.accept().unwrap();
            let _ = s2.read(&mut buf);
            let _ = s2.write_all(b"HTTP/1.1 9999 Weird\r\nContent-Length: 2\r\n\r\n{}");
            let _ = s2.shutdown(Shutdown::Write);
        });

        let sh: SharedState = Arc::new(Mutex::new(ShellState {
            workspace_dir: PathBuf::from("."), bun_path: None, port, token: "real_tok_123".into(),
            core: None, bootstrap: None, core_ready: true, restarting: false, shutting_down: false,
            is_bootstrapping: false, bootstrap_running: false, in_failsafe: false, failsafe_reason: String::new(),
            hotkey_registered: false, hotkey_conflict: sys::hotkey_conflict_for(false),
            watchdog: WatchdogEngine::default(), restart_limiter: RestartLimiter::new(Duration::from_secs(60), 5, Duration::from_secs(15)), logs: VecDeque::new(),
        }));

        // Embedded failsafe page injects hotkeyRegistered & hotkeyConflict into __DABAIKE_SHELL__
        let r_page = handle_dabaike_protocol(&sh, tauri::http::Request::builder().method("GET").uri("dabaike://localhost/failsafe").body(Vec::new()).unwrap());
        assert_eq!(r_page.status(), StatusCode::OK);
        let page_html = String::from_utf8_lossy(r_page.body());
        assert!(page_html.contains("\"hotkeyRegistered\":false"));
        assert!(page_html.contains(sys::ALT_SPACE_CONFLICT_MSG));

        // ShellInfo serializes camelCase hotkeyRegistered / hotkeyConflict
        let info_json = serde_json::to_value(&ShellInfo {
            port,
            token: "real_tok_123".into(),
            workspace_dir: ".".into(),
            reason: String::new(),
            bun_found: true,
            is_bootstrapping: false,
            hotkey_registered: false,
            hotkey_conflict: sys::hotkey_conflict_for(false),
        }).unwrap();
        assert_eq!(info_json["hotkeyRegistered"], json!(false));
        assert_eq!(info_json["hotkeyConflict"], json!(sys::ALT_SPACE_CONFLICT_MSG));

        // Foreign origin blocked
        let r_origin = handle_dabaike_protocol(&sh, tauri::http::Request::builder().method("GET").uri("dabaike://localhost/api/snapshots").header("Origin", "https://evil.invalid").header("X-Dabaike-Token", "real_tok_123").body(Vec::new()).unwrap());
        assert_eq!(r_origin.status(), StatusCode::FORBIDDEN);

        // Non-whitelisted endpoint blocked
        let r_chat = handle_dabaike_protocol(&sh, tauri::http::Request::builder().method("POST").uri("dabaike://localhost/api/chat").header("X-Dabaike-Token", "real_tok_123").body(b"{}".to_vec()).unwrap());
        assert_eq!(r_chat.status(), StatusCode::FORBIDDEN);

        // Missing or wrong token blocked
        let r_no_tok = handle_dabaike_protocol(&sh, tauri::http::Request::builder().method("GET").uri("dabaike://localhost/api/snapshots").body(Vec::new()).unwrap());
        assert_eq!(r_no_tok.status(), StatusCode::UNAUTHORIZED);

        // Valid failsafe snapshot list succeeds
        let r_ok = handle_dabaike_protocol(&sh, tauri::http::Request::builder().method("GET").uri("dabaike://localhost/api/snapshots").header("Origin", "http://dabaike.localhost").header("X-Dabaike-Token", "real_tok_123").body(Vec::new()).unwrap());
        assert_eq!(r_ok.status(), StatusCode::OK);

        // Invalid upstream status 9999 rejected as 502 BAD_GATEWAY (never 200 OK)
        let r_bad = handle_dabaike_protocol(&sh, tauri::http::Request::builder().method("GET").uri("dabaike://localhost/api/snapshots").header("X-Dabaike-Token", "real_tok_123").body(Vec::new()).unwrap());
        assert_eq!(r_bad.status(), StatusCode::BAD_GATEWAY);

        srv.join().unwrap();
    }

    #[test]
    fn regression_watchdog_absorbs_ntp_wall_clock_step_and_copy_skips_junction() {
        // L2: Single NTP forward jump >= 7.5s must not trigger 1-tick false failsafe
        let mut wd = WatchdogEngine::default();
        let t0 = Instant::now();
        let w0 = 1_700_000_000_000u64;
        wd.on_canvas_loaded(t0, w0, None);
        wd.reset_streaks(t0);
        for s in [2u64, 4, 6, 8] {
            assert_eq!(wd.evaluate_probe(t0 + Duration::from_secs(s), w0 + s * 1000, &ok_probe(w0 + s * 1000 - 200)), WatchdogDecision::Healthy);
        }
        assert_eq!(
            wd.evaluate_probe(t0 + Duration::from_millis(9500), w0 + 16_500, &ok_probe(w0 + 7_800)),
            WatchdogDecision::Grace
        );
        // Next tick with updated wall-clock heartbeat recovers immediately
        assert_eq!(
            wd.evaluate_probe(t0 + Duration::from_secs(11), w0 + 18_000, &ok_probe(w0 + 17_800)),
            WatchdogDecision::Healthy
        );

        // L2: copy_template_dir skips directory junctions
        let base = std::env::temp_dir().join(format!("dabaike-junc-reg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (outside, tpl, dst) = (base.join("out"), base.join("tpl"), base.join("dst"));
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("outside.txt"), "nope").unwrap();
        fs::create_dir_all(&tpl).unwrap();
        fs::write(tpl.join("ok.txt"), "ok").unwrap();
        if Command::new("cmd").args(["/C", "mklink", "/J", tpl.join("link").to_str().unwrap(), outside.to_str().unwrap()]).status().map(|s| s.success()).unwrap_or(false) {
            copy_template_dir(&tpl, &dst).unwrap();
            assert!(dst.join("ok.txt").exists());
            assert!(!dst.join("link").join("outside.txt").exists());
        }
        let _ = fs::remove_dir_all(&base);
    }
}

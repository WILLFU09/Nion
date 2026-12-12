import Cocoa
import WebKit

let files = FileManager.default
let resources = Bundle.main.resourceURL!
let smoke = CommandLine.arguments.contains("--smoke")
let support = files.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
let workspace = smoke ? files.temporaryDirectory.appendingPathComponent(UUID().uuidString) : support.appendingPathComponent("Nion Preview")

final class Desktop: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 780),
                          styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
    let splash: WKWebView = {
        let config = WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = []
        return WKWebView(frame: .zero, configuration: config)
    }()
    let canvas = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    let guardProcess = Process()
    let owner = Pipe()
    let output = Pipe()
    let token = (UUID().uuidString + UUID().uuidString).replacingOccurrences(of: "-", with: "")
    var lockFD: Int32 = -1
    var base: URL?
    var openingDone = false
    var rendered = false
    var closing = false
    var result: Int32 = 0
    var replaying = false
    var replay: NSMenuItem!

    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            try files.createDirectory(at: workspace, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            lockFD = open(workspace.appendingPathComponent(".lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
            guard lockFD >= 0, flock(lockFD, LOCK_EX | LOCK_NB) == 0 else { return fail("工作区已打开或不可写") }
            setupWindow()
            let runtime = resources.appendingPathComponent("runtime")
            let grow = workspace.appendingPathComponent("grow")
            if !files.fileExists(atPath: grow.path) {
                let tmp = workspace.appendingPathComponent(UUID().uuidString)
                try files.copyItem(at: runtime.appendingPathComponent("grow"), to: tmp)
                try files.moveItem(at: tmp, to: grow)
            }
            let bin = Bundle.main.executableURL!.deletingLastPathComponent()
            guardProcess.executableURL = bin.appendingPathComponent("nion-guard")
            guardProcess.arguments = [bin.appendingPathComponent("bun").path, runtime.appendingPathComponent("start.mjs").path]
            guardProcess.currentDirectoryURL = workspace
            var env = ProcessInfo.processInfo.environment
            env["BAIJING_WORKSPACE"] = workspace.path
            env["BAIJING_TOKEN"] = token
            env["PATH"] = bin.path + ":/opt/homebrew/bin:/usr/local/bin:" + (env["PATH"] ?? "/usr/bin:/bin")
            guardProcess.environment = env
            guardProcess.standardInput = owner
            guardProcess.standardOutput = output
            guardProcess.standardError = FileHandle.nullDevice
            guardProcess.terminationHandler = { _ in DispatchQueue.main.async { self.fail("本地内核已退出，请重新打开 Nion。") } }
            try guardProcess.run()
            DispatchQueue.global().async {
                var buffer = Data()
                while true {
                    let chunk = self.output.fileHandleForReading.availableData
                    if chunk.isEmpty { break }
                    buffer.append(chunk)
                    while let end = buffer.firstIndex(of: 10) {
                        let line = String(decoding: buffer[..<end], as: UTF8.self)
                        buffer.removeSubrange(...end)
                        if line.hasPrefix("NION_PORT="), let port = UInt16(line.dropFirst(10)), port > 0 {
                            DispatchQueue.main.async { self.connect(port) }
                        }
                    }
                    if buffer.count > 65536 { buffer.removeAll() }
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 90) {
                if !self.rendered { self.fail("画布启动超时，请检查工作区文件和磁盘空间。") }
            }
        } catch { fail(error.localizedDescription) }
    }

    func setupWindow() {
        let bar = NSMenu()
        let appMenu = NSMenu()
        bar.addItem(withTitle: "Nion", action: nil, keyEquivalent: "").submenu = appMenu
        replay = appMenu.addItem(withTitle: "播放开场动画", action: #selector(playOpening), keyEquivalent: "")
        replay.target = self
        appMenu.addItem(withTitle: "打开工作区", action: #selector(openWorkspace), keyEquivalent: "").target = self
        appMenu.addItem(withTitle: "退出 Nion", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = NSMenu(title: "编辑")
        bar.addItem(withTitle: "编辑", action: nil, keyEquivalent: "").submenu = edit
        for (name, key, action) in [("撤销", "z", "undo:"), ("剪切", "x", "cut:"), ("复制", "c", "copy:"), ("粘贴", "v", "paste:"), ("全选", "a", "selectAll:")] {
            edit.addItem(withTitle: name, action: NSSelectorFromString(action), keyEquivalent: key)
        }
        NSApp.mainMenu = bar
        window.title = "Nion"
        window.isReleasedWhenClosed = false
        window.contentMinSize = NSSize(width: 760, height: 540)
        window.center()
        for view in [canvas, splash] {
            view.frame = window.contentView!.bounds
            view.autoresizingMask = [.width, .height]
            window.contentView!.addSubview(view)
        }
        canvas.navigationDelegate = self
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        let dir = resources.appendingPathComponent("opening")
        splash.loadFileURL(dir.appendingPathComponent("index.html"), allowingReadAccessTo: dir)
        window.makeFirstResponder(splash)
        checkOpening()
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
            if !self.openingDone && !smoke { self.openingDone = true; self.reveal() }
        }
    }

    @objc func openWorkspace() { NSWorkspace.shared.open(workspace) }

    @objc func playOpening() {
        guard openingDone && !replaying && !closing else { return }
        replaying = true
        openingDone = false
        splash.frame = window.contentView!.bounds
        window.contentView!.addSubview(splash)
        window.makeFirstResponder(splash)
        let dir = resources.appendingPathComponent("opening")
        splash.loadFileURL(dir.appendingPathComponent("replay.html"), allowingReadAccessTo: dir)
        checkOpening()
    }

    func checkOpening() {
        guard !openingDone && !closing else { return }
        let mode = replaying ? "replay.html" : "index.html"
        splash.evaluateJavaScript("location.pathname.endsWith('/\(mode)') && typeof finished !== 'undefined' && finished ? (ink.ended ? 'ended:' + ink.currentTime : reduced.matches ? 'reduced-motion' : 'skipped:' + ink.currentTime + ':' + ink.error?.code) : ''") { value, _ in
            guard let outcome = value as? String, !outcome.isEmpty else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { self.checkOpening() }; return
            }
            if smoke {
                print("opening=\(outcome)")
                if outcome == "reduced-motion" && !self.replaying {
                    self.snapshot(self.splash, "reduced")
                    return
                }
                if !outcome.hasPrefix("ended:") || (Double(outcome.split(separator: ":").last!) ?? 0) < 1.9 { self.result = 1 }
                self.snapshot(self.splash, "opening")
            } else { self.openingDone = true; self.reveal() }
        }
    }

    func connect(_ port: UInt16) {
        guard base == nil && !closing else { return }
        base = URL(string: "http://127.0.0.1:\(port)/")!
        canvas.load(URLRequest(url: URL(string: "?token=\(token)", relativeTo: base)!.absoluteURL))
        checkCanvas()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let root = base, url.scheme == root.scheme, url.host == root.host, url.port == root.port else {
            decisionHandler(.cancel); return
        }
        decisionHandler(.allow)
    }

    func checkCanvas() {
        guard !closing else { return }
        canvas.evaluateJavaScript("!!document.querySelector('.canvas-stage')?.getBoundingClientRect().width && !!document.querySelector('button')") { value, _ in
            if value as? Bool == true { self.rendered = true; self.reveal() }
            else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { self.checkCanvas() } }
        }
    }

    func reveal() {
        guard openingDone && rendered && !closing && splash.superview != nil else { return }
        splash.removeFromSuperview()
        replaying = false
        splash.loadHTMLString("", baseURL: nil)
        window.makeFirstResponder(canvas)
        if smoke {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.snapshot(self.canvas, "canvas") }
        }
    }

    func snapshot(_ view: WKWebView, _ name: String) {
        view.takeSnapshot(with: nil) { image, _ in
            guard let data = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: data),
                  let png = bitmap.representation(using: .png, properties: [:]) else { return self.fail("截图失败") }
            do { try png.write(to: workspace.appendingPathComponent(name + ".png")) }
            catch { return self.fail(error.localizedDescription) }
            print("snapshot=\(workspace.appendingPathComponent(name + ".png").path)")
            if name == "reduced" {
                self.openingDone = true
                self.splash.removeFromSuperview()
                NSApp.sendAction(self.replay.action!, to: self.replay.target, from: self.replay)
            } else if name == "opening" { self.openingDone = true; self.reveal() }
            else { self.checkAPI("watchdog") }
        }
    }

    func checkAPI(_ route: String) {
        var request = URLRequest(url: base!.appendingPathComponent("api/" + route))
        request.setValue(token, forHTTPHeaderField: "x-baijing-token")
        if route == "codeg/start" { request.httpMethod = "POST" }
        URLSession.shared.dataTask(with: request) { data, response, _ in
            DispatchQueue.main.async {
                if smoke { print("\(route) HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)") }
                guard (response as? HTTPURLResponse)?.statusCode == 200, let data = data,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any], json["ok"] as? Bool == true else { return self.fail(route) }
                if route == "watchdog" {
                    guard let time = json["lastHeartbeatMs"] as? Double, time > 0 else { return self.fail("无画布心跳") }
                    print("heartbeat=\(time)")
                    self.checkAPI("codeg/start")
                } else {
                    guard let status = json["status"] as? [String: Any], status["state"] as? String == "ready" else { return self.fail("引擎未就绪") }
                    print("codeg=ready")
                    print("evidence=\(workspace.path)")
                    fflush(stdout)
                    NSApp.terminate(nil)
                }
            }
        }.resume()
    }

    func fail(_ message: String) {
        guard !closing else { return }
        result = 1
        if smoke { fputs(message + "\n", stderr) }
        else { let alert = NSAlert(); alert.messageText = message; alert.runModal() }
        NSApp.terminate(nil)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) {
        closing = true
        owner.fileHandleForWriting.closeFile()
        if guardProcess.isRunning { guardProcess.waitUntilExit() }
        if smoke && guardProcess.processIdentifier > 0 {
            print("guard_exit=\(guardProcess.terminationStatus)")
            if guardProcess.terminationStatus != 0 { result = 1 }
        }
        if lockFD >= 0 { close(lockFD) }
        if result != 0 { exit(result) }
    }
}

let app = NSApplication.shared
let desktop = Desktop()
app.setActivationPolicy(.regular)
app.delegate = desktop
app.run()

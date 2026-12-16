import AppKit
import NativePanel

/// spike 壳：菜单栏应用 + 实时状态窗口 + 复用 v1 浮窗。
/// 验证目标：Vision 检测质量、浮窗组件零改动复用、原生体验底线。
final class AppDelegate: NSObject, NSApplicationDelegate {
    let pipeline = CameraPipeline()
    var statusItem: NSStatusItem!
    var statsWindow: NSWindow?

    var earLabel: NSTextField!
    var baselineLabel: NSTextField!
    var faceLabel: NSTextField!
    var countLabel: NSTextField!
    var stateLabel: NSTextField!

    var blinkCount = 0
    var faceFound = false
    var lastEar: Double?

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupStatusItem()
        setupStatsWindow()
        setupFloatingPanel()
        wirePipeline()
        pipeline.start()
        kme_float_show()
        refreshStatusTitle()
    }

    func applicationWillTerminate(_ notification: Notification) {
        pipeline.stop()
        kme_float_hide()
    }

    // MARK: - 菜单栏

    func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "👁 —"
        let menu = NSMenu()
        let mainItem = NSMenuItem(title: "打开主界面", action: #selector(showStats), keyEquivalent: "1")
        menu.addItem(mainItem)
        menu.addItem(.separator())
        let stopItem = NSMenuItem(title: "暂停检测", action: #selector(toggleDetection), keyEquivalent: "")
        stopItem.state = .on
        menu.addItem(stopItem)
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.items.forEach { $0.target = self }
        statusItem.menu = menu
    }

    func setupStatsWindow() {
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 320, height: 190),
            styleMask: [.titled, .closable],
            backing: .buffered, defer: false
        )
        win.title = "护眼之伴 · 原生 spike"
        win.isReleasedWhenClosed = false

        let stack = NSStackView(frame: NSRect(x: 20, y: 20, width: 280, height: 150))
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10

        func row(_ title: String) -> NSTextField {
            let f = NSTextField(labelWithString: "\(title)：—")
            f.font = NSFont.monospacedDigitSystemFont(ofSize: 14, weight: .regular)
            return f
        }
        earLabel = row("EAR")
        baselineLabel = row("基线")
        faceLabel = row("人脸")
        countLabel = row("今日眨眼")
        stateLabel = row("状态")
        [earLabel, baselineLabel, faceLabel, countLabel, stateLabel].forEach(stack.addArrangedSubview)
        win.contentView = stack
        win.center()
        statsWindow = win
    }

    func setupFloatingPanel() {
        kme_float_init(
            { /* 立即休息：spike 阶段仅日志 */ NSLog("[spike] rest clicked") },
            { kme_float_hide() },
            { /* 打开主界面：spike 中即状态窗口，由 delegate 转发 */ AppDelegate.shared?.showStatsWindow() },
            { NSLog("[spike] skip clicked") }
        )
        kme_float_set_state(0)
    }

    func wirePipeline() {
        pipeline.onFrame = { [weak self] stats in
            guard let self else { return }
            self.faceFound = stats.faceFound
            self.lastEar = stats.ear
            self.earLabel.stringValue = String(format: "EAR：%.3f", stats.ear ?? 0)
            self.baselineLabel.stringValue = String(format: "基线：%.3f", stats.baseline)
            self.faceLabel.stringValue = stats.faceFound ? "人脸：✓ 已锁定" : "人脸：未检测到"
            let eyeText = stats.faceFound ? (stats.eyeState == "closed" ? "闭眼" : "睁眼") : "—"
            self.stateLabel.stringValue = "状态：\(self.pipelineStateText())（\(eyeText)）"
            kme_float_set_state(stats.faceFound ? 1 : 0)
            self.refreshStatusTitle()
        }
        pipeline.onBlink = { [weak self] _ in
            guard let self else { return }
            self.blinkCount += 1
            self.countLabel.stringValue = "今日眨眼：\(self.blinkCount)"
            kme_float_set_count(Int32(self.blinkCount))
            self.refreshStatusTitle()
        }
        pipeline.onError = { [weak self] msg in
            guard let self else { return }
            self.stateLabel.stringValue = "状态：⚠️ \(msg)"
            NSLog("[spike] error: \(msg)")
        }
    }

    func pipelineStateText() -> String {
        if !faceFound { return "等待人脸" }
        return detectorStateText
    }

    var detectorStateText: String {
        // 通过 pipeline 暴露的状态文本（spike 简化：由 frame 回调驱动）
        "检测中"
    }

    func refreshStatusTitle() {
        statusItem.button?.title = "👁 \(blinkCount)"
    }

    // MARK: - 动作

    @objc func showStats() { showStatsWindow() }
    func showStatsWindow() {
        guard let win = statsWindow else { return }
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc func toggleDetection(_ sender: NSMenuItem) {
        if sender.state == .on {
            sender.state = .off
            pipeline.stop()
            kme_float_set_state(0)
            stateLabel.stringValue = "状态：已暂停"
        } else {
            sender.state = .on
            pipeline.start()
        }
    }

    /// C 函数指针不能捕获 self，经共享单例转发
    static var shared: AppDelegate?
}

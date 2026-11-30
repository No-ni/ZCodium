import AppKit
import CryptoKit
import Darwin

private let fm = FileManager.default
private let chinese = Locale.preferredLanguages.first?.hasPrefix("zh") ?? false
private func text(_ zh: String, _ en: String) -> String { chinese ? zh : en }

private enum InstallError: Error {
    case target, permission, payload, running, replace, incomplete, recovery(URL), cancelled

    var message: String {
        switch self {
        case .target: return text("发现不明确的安装位置或多份 ZCodium，没有替换任何应用。", "ZCodium has multiple or unrecognized installation locations. No app was replaced.")
        case .permission: return text("无法写入目标应用目录，或系统拒绝了应用管理权限。ZCodium 未安装。", "The destination is not writable or macOS denied permission to manage applications. ZCodium was not installed.")
        case .payload: return text("无法验证安装文件。请重新下载正式 DMG。", "The installation files could not be verified. Download the official DMG again.")
        case .running: return text("无法确认目标 ZCodium 已退出，未替换应用。", "Setup could not confirm that the target ZCodium quit. The app was not replaced.")
        case .replace: return text("无法完成替换或验证，未安装新版本。", "Replacement or verification failed. The new version was not installed.")
        case .incomplete: return text("无法移走未通过验证的应用。请勿启动它，请重新安装。", "Setup could not remove the unverified app. Do not launch it; reinstall ZCodium.")
        case .recovery: return text("无法自动恢复旧版。旧版副本已保留，可在访达中查看。请勿启动当前应用。", "Setup could not restore the previous version. The previous copy was kept. Reveal it in Finder, and do not launch the current app.")
        case .cancelled: return ""
        }
    }
}

@MainActor
private func show(_ title: String, _ details: String, _ buttons: [String], warning: Bool = false) -> Bool {
    let alert = NSAlert()
    alert.alertStyle = warning ? .warning : .informational
    alert.messageText = title
    alert.informativeText = details
    for label in buttons { alert.addButton(withTitle: label) }
    if warning && buttons.count > 1 {
        // 误按回车不能执行强退；Escape/关闭均视作取消。
        alert.buttons[0].keyEquivalent = ""
        alert.buttons[1].keyEquivalent = "\u{1b}"
    }
    return alert.runModal() == .alertFirstButtonReturn
}

private func run(_ command: String, _ args: [String]) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: command)
    process.arguments = args
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { throw InstallError.payload }
}

private func digest(_ url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hash = SHA256()
    while let chunk = try handle.read(upToCount: 1024 * 1024), !chunk.isEmpty { hash.update(data: chunk) }
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
}

private func objectExists(_ url: URL) throws -> Bool {
    var info = stat()
    if lstat(url.path, &info) == 0 { return true }
    if errno == ENOENT { return false }
    throw InstallError.permission
}

private func path(_ url: URL) -> String { url.resolvingSymlinksInPath().standardizedFileURL.path }

private struct Installer {
    let appID: String
    let version: String
    let archive: URL
    let hash: String

    init() throws {
        let main = Bundle.main
        guard let appID = main.object(forInfoDictionaryKey: "ZCodiumPayloadIdentifier") as? String,
              let version = main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              let hash = main.object(forInfoDictionaryKey: "ZCodiumPayloadSHA256") as? String,
              let archive = main.url(forResource: "ZCodium-payload", withExtension: "zip") else { throw InstallError.payload }
        self.appID = appID
        self.version = version
        self.hash = hash
        self.archive = archive
    }

    func validate(_ url: URL) throws {
        // 直接读 plist，避免 Bundle 对替换前同一路径的缓存。
        let plist = url.appendingPathComponent("Contents/Info.plist")
        let properties = try PropertyListSerialization.propertyList(from: Data(contentsOf: plist), format: nil) as? [String: Any]
        guard properties?["CFBundleIdentifier"] as? String == appID,
              properties?["CFBundleShortVersionString"] as? String == version,
              properties?["CFBundleExecutable"] as? String == "ZCodium",
              fm.isExecutableFile(atPath: url.appendingPathComponent("Contents/MacOS/ZCodium").path),
              fm.isReadableFile(atPath: url.appendingPathComponent("Contents/Resources/app.asar").path) else { throw InstallError.payload }
        try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", url.path])
    }

    func target() throws -> (url: URL, existing: Bool) {
        let system = URL(fileURLWithPath: "/Applications/ZCodium.app")
        let user = fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications/ZCodium.app")
        var found: [URL] = []
        for url in [system, user] where try objectExists(url) {
            guard try url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true,
                  Bundle(url: url)?.bundleIdentifier == appID else { throw InstallError.target }
            found.append(url)
        }
        let known = Set(found.map(path))
        let registered = DispatchQueue.main.sync {
            NSWorkspace.shared.urlsForApplications(withBundleIdentifier: appID)
        }.filter { fm.fileExists(atPath: $0.path) }
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: appID)
        guard found.count <= 1, registered.allSatisfy({ known.contains(path($0)) }),
              running.allSatisfy({ $0.bundleURL.map { known.contains(path($0)) } ?? false }) else { throw InstallError.target }
        return (found.first ?? system, !found.isEmpty)
    }

    func matchingApplications(_ target: URL) -> [NSRunningApplication] {
        let expected = path(target)
        let applications = DispatchQueue.main.sync { NSWorkspace.shared.runningApplications }
        return applications.filter { app in
            if app.bundleIdentifier == appID { return true }
            return app.bundleURL.map { path($0).hasPrefix(expected + "/Contents/") } ?? false
        }
    }

    func ensureExited(_ target: URL) throws {
        let running = matchingApplications(target)
        let expected = path(target)
        guard running.allSatisfy({ $0.bundleURL.map { path($0) == expected || path($0).hasPrefix(expected + "/Contents/") } ?? false }) else { throw InstallError.running }
        if running.isEmpty { return }
        let consent = DispatchQueue.main.sync {
            show(text("安装需要退出 ZCodium", "Setup needs to close ZCodium"),
                 text("强制退出可能丢失未保存的工作。", "Force quitting may discard unsaved work."),
                 [text("强制退出并继续", "Force Quit and Continue"), text("取消安装", "Cancel Installation")], warning: true)
        }
        guard consent else { throw InstallError.cancelled }
        // NSRunningApplication 对象跟踪原进程，不按名字或可复用 PID 猜测目标。
        for app in running where !app.isTerminated {
            guard app.bundleURL.map({ path($0) == expected || path($0).hasPrefix(expected + "/Contents/") }) == true,
                  app.forceTerminate() || app.isTerminated else { throw InstallError.running }
        }
        for _ in 0..<100 {
            if running.allSatisfy(\.isTerminated) && matchingApplications(target).isEmpty { return }
            Thread.sleep(forTimeInterval: 0.1)
        }
        throw InstallError.running
    }

    func markQuarantine(_ target: URL) throws {
        // Finder 没有执行复制，不能假设它已经把下载隔离标记传给安装后的 .app。
        let key = "com.apple.quarantine"
        // 不继承对安装器的用户放行；新应用保留独立的下载隔离。
        let marker = Data("0081;\(String(Int(Date().timeIntervalSince1970), radix: 16));ZCodium Installer;".utf8)
        let status = marker.withUnsafeBytes { setxattr(target.path, key, $0.baseAddress, marker.count, 0, XATTR_NOFOLLOW) }
        guard status == 0 else { throw InstallError.permission }
    }

    func install() throws -> URL {
        let destination = try target()
        let parent = destination.url.deletingLastPathComponent()
        guard fm.isWritableFile(atPath: parent.path) else { throw InstallError.permission }
        // 锁文件不删除，避免新实例锁到不同 inode；不跟随符号链接。
        let lock = open(parent.appendingPathComponent(".zcodium-install.lock").path, O_CREAT | O_RDONLY | O_NOFOLLOW, 0o644)
        guard lock >= 0 else { throw InstallError.permission }
        defer { close(lock) }
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { throw InstallError.target }
        var stage = parent.appendingPathComponent(".zcodium-install-XXXXXX").path.utf8CString
        guard stage.withUnsafeMutableBufferPointer({ mkdtemp($0.baseAddress!) }) != nil else { throw InstallError.permission }
        let staging = URL(fileURLWithPath: stage.withUnsafeBufferPointer { String(cString: $0.baseAddress!) }, isDirectory: true)
        var keepStage = false
        defer { if !keepStage { try? fm.removeItem(at: staging) } }
        let prepared = staging.appendingPathComponent("ZCodium.app")
        guard try digest(archive) == hash else { throw InstallError.payload }
        try run("/usr/bin/ditto", ["-x", "-k", archive.path, staging.path])
        try validate(prepared)
        try markQuarantine(prepared)
        try ensureExited(destination.url)
        let current = try target()
        guard current.url == destination.url && current.existing == destination.existing else { throw InstallError.target }
        guard matchingApplications(destination.url).isEmpty else { throw InstallError.running }
        // 同卷交换目录，不逐文件覆盖；旧包在验证通过前保留在暂存位置。
        let flag = destination.existing ? UInt32(RENAME_SWAP) : UInt32(RENAME_EXCL)
        guard renameatx_np(AT_FDCWD, prepared.path, AT_FDCWD, destination.url.path, flag) == 0 else {
            let denied = errno == EACCES || errno == EPERM
            throw denied ? InstallError.permission : InstallError.replace
        }
        do {
            try validate(destination.url)
        } catch {
            let removed = destination.existing
                ? renameatx_np(AT_FDCWD, prepared.path, AT_FDCWD, destination.url.path, UInt32(RENAME_SWAP))
                : renameatx_np(AT_FDCWD, destination.url.path, AT_FDCWD, prepared.path, UInt32(RENAME_EXCL))
            if removed != 0 {
                if destination.existing {
                    keepStage = true
                    throw InstallError.recovery(prepared)
                }
                throw InstallError.incomplete
            }
            throw InstallError.replace
        }
        return destination.url
    }
}

@MainActor
private func start() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.activate(ignoringOtherApps: true)
    let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 410, height: 112),
                        styleMask: [.titled], backing: .buffered, defer: false)
    panel.title = text("安装 ZCodium", "Install ZCodium")
    let label = NSTextField(labelWithString: text("正在准备并验证安装文件…", "Preparing and verifying installation files…"))
    label.frame = NSRect(x: 24, y: 64, width: 362, height: 24)
    let progress = NSProgressIndicator(frame: NSRect(x: 24, y: 33, width: 362, height: 16))
    progress.isIndeterminate = true
    panel.contentView?.addSubview(label)
    panel.contentView?.addSubview(progress)
    panel.center()
    panel.makeKeyAndOrderFront(nil)
    progress.startAnimation(nil)
    DispatchQueue.global(qos: .userInitiated).async {
        let result = Result { try Installer().install() }
        DispatchQueue.main.async {
            panel.orderOut(nil)
            switch result {
            case .success(let url):
                if show(text("安装完成", "Installation Complete"), text("ZCodium 已安装并通过验证。", "ZCodium was installed and verified."),
                        [text("打开 ZCodium", "Open ZCodium"), text("完成", "Done")]) {
                    NSWorkspace.shared.openApplication(at: url, configuration: .init()) { _, error in
                        DispatchQueue.main.async {
                            if error != nil {
                                NSWorkspace.shared.activateFileViewerSelecting([url])
                            }
                            app.terminate(nil)
                        }
                    }
                    return
                }
            case .failure(let error):
                let failure = error as? InstallError ?? .payload
                switch failure {
                case .cancelled: break
                case .recovery(let backup):
                    if show(text("安装失败", "Installation Failed"), failure.message,
                            [text("在访达中查看", "Reveal in Finder"), text("关闭", "Close")], warning: true) {
                        NSWorkspace.shared.activateFileViewerSelecting([backup])
                    }
                default:
                    _ = show(text("安装失败", "Installation Failed"), failure.message, [text("关闭", "Close")], warning: true)
                }
            }
            app.terminate(nil)
        }
    }
    app.run()
}

// 明确由 AppKit 主执行器启动，不依赖编译器对脚本顶层代码的隔离推断。
@main
private enum InstallerMain {
    @MainActor static func main() { start() }
}

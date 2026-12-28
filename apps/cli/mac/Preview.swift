import AppKit

// The Dock owns one copy of the existing local server. No address, token or
// notebook path needs to go into a preference, a URL handler or an argument.
@MainActor
final class Preview: NSObject, NSApplicationDelegate {
    var openInBrowser: (URL) -> Bool = NSWorkspace.shared.open
    private let server = Process()
    private let lifetime = Pipe()
    private var address: URL?
    private var quitting = false
    private var showingError = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let items = NSMenu()
        menu.addItem(withTitle: "Try Weft", action: nil, keyEquivalent: "").submenu = items
        items.addItem(withTitle: "Open Library", action: #selector(openLibrary), keyEquivalent: "o").target = self
        items.addItem(.separator())
        items.addItem(withTitle: "Quit Try Weft", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        NSApp.mainMenu = menu

        let output = Pipe()
        guard let node = Bundle.main.url(forAuxiliaryExecutable: "node"),
              let resources = Bundle.main.resourceURL else { return failed() }
        server.executableURL = node
        server.currentDirectoryURL = resources
        server.arguments = ["session.mjs"]
        server.environment = ["HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin"]
        server.standardInput = lifetime
        server.standardOutput = output
        server.standardError = FileHandle.nullDevice
        server.terminationHandler = { _ in
            // AppKit runs a modal loop while waiting for a deferred Quit.
            // A task queued on the main actor can be blocked by that loop.
            RunLoop.main.perform(inModes: [.default, .modalPanel]) {
                MainActor.assumeIsolated {
                    if self.quitting { NSApp.reply(toApplicationShouldTerminate: true) }
                    else { self.failed() }
                }
            }
        }
        do {
            try server.run()
        } catch {
            failed()
            return
        }
        Task {
            try await Task.sleep(for: .seconds(15))
            if address == nil && !quitting { failed() }
        }
        Task {
            var lines = output.fileHandleForReading.bytes.lines.makeAsyncIterator()
            guard let line = try? await lines.next(),
                  let url = URL(string: line), url.scheme == "http", url.host == "127.0.0.1",
                  url.port != nil, url.fragment?.count == 64 else { return failed() }
            guard !showingError, !quitting else { return }
            address = url
            openLibrary()
        }
    }

    @objc func openLibrary() {
        if let address, !quitting, !openInBrowser(address) { failed() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        openLibrary()
        return false
    }

    private func stopServer() {
        // Before the first address there can be no saves, and a stalled server
        // may not yet be listening for EOF. After launch, drain active saves.
        try? lifetime.fileHandleForWriting.close()
        if address == nil && server.isRunning { server.terminate() }
    }

    private func failed() {
        guard !showingError, !quitting else { return }
        showingError = true
        stopServer()
        let alert = NSAlert()
        alert.messageText = "Couldn’t open the Mac preview"
        alert.informativeText = "Open Try Weft again. If the problem continues, rebuild the preview on this Mac."
        alert.runModal()
        NSApp.terminate(nil)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitting = true
        guard server.isRunning else { return .terminateNow }
        stopServer()
        return .terminateLater
    }
}

// Run with sh apps/cli/mac/try.sh --test. Exercise the actual AppKit Quit
// loop without opening a browser or requesting anything from the library.
import AppKit

@main
struct LaunchTest {
    @MainActor static func main() {
        let app = NSApplication.shared
        let preview = Preview()
        app.delegate = preview
        var first: URL?
        preview.openInBrowser = { url in
            if let first {
                precondition(url == first, "Reopening started another local session")
                print("Reopened the same session")
                app.terminate(nil)
            } else {
                first = url
                _ = preview.applicationShouldHandleReopen(app, hasVisibleWindows: false)
            }
            return true
        }
        withExtendedLifetime(preview) { app.run() }
    }
}

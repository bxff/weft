import AppKit

let app = NSApplication.shared
let preview = Preview()
app.delegate = preview
withExtendedLifetime(preview) { app.run() }

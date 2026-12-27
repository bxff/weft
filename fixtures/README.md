# Test fixtures

`Weft Test Checklist.template` and `Weft Test Grid.template` are original examples of the template DSL.

The input files in this directory are selected regression fixtures. Do not add personal notebooks or credentials.

The `tldraw-*.html` files contain clipboard HTML from disposable diagrams in tldraw.com and tldraw Office 1.28.0 on macOS. All have two labeled rectangles, a bound arrow, a grouped label and line, and a pen stroke. Office also copied a PNG. The browser images fixture places that PNG twice, once inside a nested group and once as an arrow target. The test replaces `{{test-photo.png}}` with the original file’s base64 bytes.

`diagram-before.rm` and `diagram-overlay.json` are the native page and editable sources from pasting the browser example and a Mermaid flowchart into a disposable Weft notebook. `diagram-after.rm` records four edits in the reMarkable reader. The eraser cut through the Source box and the right arrow. The lasso moved the Draft lettering and the whole Idea box. Author IDs were replaced with test IDs, version stamps normalized and opaque scene metadata removed. Stroke samples and links are unchanged.

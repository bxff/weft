# Installed tldraw 5.7.0 and Weft editor inventory

This is an offline SDK and source inventory. It does not show that an action is enabled for any particular selection or that the tablet renders it correctly.

## Record properties

All records have id, typeName, type, props and meta. A new shape has x and y of 0, rotation 0, opacity 1 and isLocked false. Editors supply parentId and index. Bindings also require fromId and toId.
A question mark indicates an optional property. An empty document is one paragraph. The line default below omits generated point indices. Binding terminal is caller-supplied.

| Kind | Type | Utility | Property defaults |
| --- | --- | --- | --- |
| shape | `arrow` | `ArrowShapeUtil` | `kind=arc`, `labelColor=black`, `color=black`, `fill=none`, `dash=draw`, `size=m`, `arrowheadStart=none`, `arrowheadEnd=arrow`, `font=draw`, `start={"x":0,"y":0}`, `end={"x":2,"y":0}`, `bend=0`, `richText=empty document`, `labelPosition=0.5`, `scale=1`, `elbowMidPoint=0.5` |
| shape | `bookmark` | `BookmarkShapeUtil` | `w=300`, `h=320`, `assetId=null`, `url=""` |
| shape | `draw` | `RmDrawShapeUtil` | `color=black`, `fill=none`, `dash=draw`, `size=m`, `segments=[]`, `isComplete=false`, `isClosed=false`, `isPen=false`, `scale=1`, `scaleX=1`, `scaleY=1` |
| shape | `embed` | `EmbedShapeUtil` | `w=300`, `h=300`, `url=""` |
| shape | `frame` | `FrameShapeUtil` | `w=320`, `h=180`, `name=""`, `color=black` |
| shape | `geo` | `GeoShapeUtil` | `geo=rectangle`, `dash=draw`, `url=""`, `w=100`, `h=100`, `growY=0`, `scale=1`, `flipX=false`, `flipY=false`, `labelColor=black`, `color=black`, `fill=none`, `size=m`, `font=draw`, `align=middle`, `verticalAlign=middle`, `richText=empty document` |
| shape | `group` | `GroupShapeUtil` | — |
| shape | `highlight` | `HighlightShapeUtil` | `color=black`, `size=m`, `segments=[]`, `isComplete=false`, `isPen=false`, `scale=1`, `scaleX=1`, `scaleY=1` |
| shape | `image` | `NativeImageUtil` | `w=100`, `h=100`, `playing=true`, `url=""`, `assetId=null`, `crop=null`, `flipX=false`, `flipY=false`, `altText=""` |
| shape | `line` | `LineShapeUtil` | `color=black`, `dash=draw`, `size=m`, `spline=line`, `points=[[0,0],[0.1,0.1]]`, `scale=1` |
| shape | `note` | `NoteShapeUtil` | `color=black`, `labelColor=black`, `size=m`, `font=draw`, `fontSizeAdjustment=1`, `align=middle`, `verticalAlign=middle`, `growY=0`, `url=""`, `richText=empty document`, `scale=1`, `textLastEditedBy=null` |
| shape | `text` | `TextShapeUtil` | `color=black`, `size=m`, `font=draw`, `textAlign=start`, `w=8`, `richText=empty document`, `scale=1`, `autoSize=true` |
| shape | `video` | `VideoShapeUtil` | `w=100`, `h=100`, `time=0`, `playing=true`, `autoplay=true`, `url=""`, `assetId=null`, `altText=""` |
| shape | `device-text` | `DeviceTextShapeUtil` | `w=596.3893805309734`, `h=140`, `richText=empty document`, `lines=[]` |
| shape | `pdf-highlight` | `PdfHighlightShapeUtil` | `w=1`, `h=1`, `fill=transparent`, `rectangles=[]` |
| asset | `image` | `ImageAssetUtil` | `w=0`, `h=0`, `name=""`, `isAnimated=false`, `mimeType=null`, `src=null`, `fileSize?`, `pixelRatio?` |
| asset | `video` | `VideoAssetUtil` | `w=0`, `h=0`, `name=""`, `isAnimated=true`, `mimeType=null`, `src=null`, `fileSize?` |
| asset | `bookmark` | `BookmarkAssetUtil` | `title=""`, `description=""`, `image=""`, `favicon=""`, `src=null` |
| binding | `arrow` | `ArrowBindingUtil` | `terminal`, `normalizedAnchor={"x":0.5,"y":0.5}`, `isExact=false`, `isPrecise=false`, `snap=none` |

- `deviceLine` fields include `x`, `y`, `w`, `h`
- `pdfRect` fields include `x`, `y`, `w`, `h`
- `segment` fields include `type`, `path`, `dim`
- `vector` fields include `x`, `y`, `z`
- `crop` fields include `topLeft`, `bottomRight`, `isCircle`
- `point` fields include `id`, `index`, `x`, `y`
- `terminal` accepts `start`, `end`
- `snap` accepts `center`, `edge-point`, `edge`, `none`
- `segment` accepts `free`, `straight`
- `dimensions` accepts `2`, `3`
- `frameColor` accepts `black`, `grey`, `light-violet`, `violet`, `blue`, `light-blue`, `yellow`, `orange`, `green`, `light-green`, `light-red`, `red`, `white`

The binding validator accepted all 32 terminal × snap × isExact × isPrecise combinations. Each free or straight segment also accepted a missing dimension. Dimension 4 failed for both draw and highlight.

## Style values and ordinary pickers

Values come from SDK validators. The final column lists values missing from the corresponding standard picker. Some have shortcuts. A shape’s actual default can differ from the style default.

| Style ID | Default | Applies to | Schema values | Absent from picker |
| --- | --- | --- | --- | --- |
| `tldraw:arrowKind` | `arc` | arrow.kind | arc, elbow | — |
| `tldraw:labelColor` | `black` | arrow.labelColor, geo.labelColor, note.labelColor | black, grey, light-violet, violet, blue, light-blue, yellow, orange, green, light-green, light-red, red, white | black, grey, light-violet, violet, blue, light-blue, yellow, orange, green, light-green, light-red, red, white |
| `tldraw:color` | `black` | arrow.color, draw.color, geo.color, highlight.color, line.color, note.color, text.color | black, grey, light-violet, violet, blue, light-blue, yellow, orange, green, light-green, light-red, red, white | white |
| `tldraw:fill` | `none` | arrow.fill, draw.fill, geo.fill | none, semi, solid, pattern, fill, lined-fill | — |
| `tldraw:dash` | `draw` | arrow.dash, draw.dash, geo.dash, line.dash | draw, solid, dashed, dotted, none | none |
| `tldraw:size` | `m` | arrow.size, draw.size, geo.size, highlight.size, line.size, note.size, text.size | s, m, l, xl | — |
| `tldraw:arrowheadStart` | `none` | arrow.arrowheadStart | arrow, triangle, square, dot, pipe, diamond, inverted, bar, none | pipe |
| `tldraw:arrowheadEnd` | `arrow` | arrow.arrowheadEnd | arrow, triangle, square, dot, pipe, diamond, inverted, bar, none | pipe |
| `tldraw:font` | `draw` | arrow.font, geo.font, note.font, text.font | draw, sans, serif, mono | — |
| `tldraw:geo` | `rectangle` | geo.geo | cloud, rectangle, ellipse, triangle, diamond, pentagon, hexagon, octagon, star, rhombus, rhombus-2, oval, trapezoid, arrow-right, arrow-left, arrow-up, arrow-down, x-box, check-box, heart | — |
| `tldraw:horizontalAlign` | `middle` | geo.align, note.align | start, middle, end, start-legacy, end-legacy, middle-legacy | start-legacy, end-legacy, middle-legacy |
| `tldraw:verticalAlign` | `middle` | geo.verticalAlign, note.verticalAlign | start, middle, end | — |
| `tldraw:spline` | `line` | line.spline | cubic, line | — |
| `tldraw:textAlign` | `start` | text.textAlign | start, middle, end | — |

The opacity presets are `0.1`, `0.25`, `0.5`, `0.75`, `1`. Weft hides the slider and labels the command palette setting as browser only.

## Numeric validator probes

Test inputs were `-1`, `0`, `0.5`, `1`, `2`. Only tested values are reported.

| Accepted samples | Fields |
| --- | --- |
| 0, 0.5, 1 | opacity |
| -1, 0, 0.5, 1, 2 | arrow.bend, arrow.labelPosition, arrow.elbowMidPoint, video.time, device-text.w, device-text.h, pdf-highlight.w, pdf-highlight.h, asset.image.w, asset.image.h, asset.video.w, asset.video.h |
| 0.5, 1, 2 | arrow.scale, bookmark.w, bookmark.h, draw.scale, embed.w, embed.h, frame.w, frame.h, geo.w, geo.h, geo.scale, highlight.scale, image.w, image.h, line.scale, note.scale, text.w, text.scale, video.w, video.h |
| -1, 0.5, 1, 2 | draw.scaleX, draw.scaleY, highlight.scaleX, highlight.scaleY |
| 0, 0.5, 1, 2 | geo.growY, note.fontSizeAdjustment, note.growY |

## Light theme

These are browser tokens. Highlight uses separate overlay and underlay passes. The Pro display and RM2 have distinct palettes.

| ID | solid | semi | fill | linedFill | pattern | noteFill | noteText | highlightSrgb |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| black | #1d1d1d | #e8e8e8 | #1d1d1d | #363636 | #494949 | #FCE19C | #000000 | #fddd00 |
| grey | #9fa8b2 | #eceef0 | #9fa8b2 | #bbc1c9 | #bcc3c9 | #C0CAD3 | #000000 | #cbe7f1 |
| light-violet | #e085f4 | #f5eafa | #e085f4 | #e9abf7 | #e9acf8 | #DFB0F9 | #000000 | #ff88ff |
| violet | #ae3ec9 | #ecdcf2 | #ae3ec9 | #be68d4 | #bd63d3 | #DB91FD | #000000 | #c77cff |
| blue | #4465e9 | #dce1f8 | #4465e9 | #6580ec | #6681ee | #8AA3FF | #000000 | #10acff |
| light-blue | #4ba1f1 | #ddedfa | #4ba1f1 | #7abaf5 | #6fbbf8 | #9BC4FD | #000000 | #00f4ff |
| yellow | #f1ac4b | #f9f0e6 | #f1ac4b | #f5c27a | #fecb92 | #FED49A | #000000 | #fddd00 |
| orange | #e16919 | #f8e2d4 | #e16919 | #ea8643 | #f78438 | #FAA475 | #000000 | #ffa500 |
| green | #099268 | #d3e9e3 | #099268 | #0bad7c | #39a785 | #6FC896 | #000000 | #00ffc8 |
| light-green | #4cb05e | #dbf0e0 | #4cb05e | #7ec88c | #65cb78 | #98D08A | #000000 | #65f641 |
| light-red | #f87777 | #f4dadb | #f87777 | #f99a9a | #fe9e9e | #F7A5A1 | #000000 | #ff7fa3 |
| red | #e03131 | #f4dadb | #e03131 | #e75f5f | #e55959 | #FC8282 | #000000 | #ff636e |
| white | #FFFFFF | #f5f5f5 | #FFFFFF | #ffffff | #f9f9f9 | #FFFFFF | #000000 | #ffffff |

### Actual fill colors

The fill name and token name can differ. Semi uses the paper color. Solid uses the semi token. Pattern below is the tile ink before compositing.

| ID | none | semi | solid | pattern | fill | lined-fill |
| --- | --- | --- | --- | --- | --- | --- |
| black | transparent | #fcfffe | #e8e8e8 | #494949 | #1d1d1d | #363636 |
| grey | transparent | #fcfffe | #eceef0 | #bcc3c9 | #9fa8b2 | #bbc1c9 |
| light-violet | transparent | #fcfffe | #f5eafa | #e9acf8 | #e085f4 | #e9abf7 |
| violet | transparent | #fcfffe | #ecdcf2 | #bd63d3 | #ae3ec9 | #be68d4 |
| blue | transparent | #fcfffe | #dce1f8 | #6681ee | #4465e9 | #6580ec |
| light-blue | transparent | #fcfffe | #ddedfa | #6fbbf8 | #4ba1f1 | #7abaf5 |
| yellow | transparent | #fcfffe | #f9f0e6 | #fecb92 | #f1ac4b | #f5c27a |
| orange | transparent | #fcfffe | #f8e2d4 | #f78438 | #e16919 | #ea8643 |
| green | transparent | #fcfffe | #d3e9e3 | #39a785 | #099268 | #0bad7c |
| light-green | transparent | #fcfffe | #dbf0e0 | #65cb78 | #4cb05e | #7ec88c |
| light-red | transparent | #fcfffe | #f4dadb | #fe9e9e | #f87777 | #f99a9a |
| red | transparent | #fcfffe | #f4dadb | #e55959 | #e03131 | #e75f5f |
| white | transparent | #fcfffe | #f5f5f5 | #f9f9f9 | #FFFFFF | #ffffff |

## SDK display values at unit scale

Measurements use getDefaultDisplayValues with default props for each size. Renderer geometry, pen pressure and zoom can change the resulting painted area.

| Shape | Metric | s | m | l | xl |
| --- | --- | --- | --- | --- | --- |
| arrow | strokeWidth | 2 | 3.5 | 5 | 10 |
| arrow | labelFontSize | 18 | 20 | 24 | 28 |
| arrow | labelLineHeight | 1.35 | 1.35 | 1.35 | 1.35 |
| arrow | labelPadding | 4.25 | 4.25 | 4.25 | 4.25 |
| arrow | labelBorderRadius | 3.5 | 3.5 | 3.5 | 3.5 |
| draw | strokeWidth | 2 | 3.5 | 5 | 10 |
| geo | strokeRoundness | 4 | 7 | 10 | 20 |
| geo | strokeWidth | 2 | 3.5 | 5 | 10 |
| geo | labelFontSize | 18 | 22 | 26 | 32 |
| geo | labelMinWidth | 12 | 14 | 16 | 20 |
| geo | labelExtraPadding | 2 | 3.5 | 5 | 10 |
| geo | labelLineHeight | 1.35 | 1.35 | 1.35 | 1.35 |
| geo | labelPadding | 16 | 16 | 16 | 16 |
| geo | labelEdgeMargin | 8 | 8 | 8 | 8 |
| geo | minSizeWithLabel | 51 | 51 | 51 | 51 |
| highlight | strokeWidth | 20.16 | 26.88 | 40.32 | 49.28 |
| highlight | underlayOpacity | 0.82 | 0.82 | 0.82 | 0.82 |
| highlight | overlayOpacity | 0.35 | 0.35 | 0.35 | 0.35 |
| line | strokeWidth | 2 | 3.5 | 5 | 10 |
| note | noteWidth | 200 | 200 | 200 | 200 |
| note | noteHeight | 200 | 200 | 200 | 200 |
| note | borderWidth | 2 | 2 | 2 | 2 |
| note | labelFontSize | 18 | 22 | 26 | 32 |
| note | labelLineHeight | 1.35 | 1.35 | 1.35 | 1.35 |
| note | labelPadding | 16 | 16 | 16 | 16 |
| text | fontSize | 18 | 24 | 36 | 44 |
| text | lineHeight | 1.35 | 1.35 | 1.35 | 1.35 |

- `draw` uses `'tldraw_draw', sans-serif`
- `sans` uses `'tldraw_sans', sans-serif`
- `serif` uses `'tldraw_serif', serif`
- `mono` uses `'tldraw_mono', monospace`

## Utility methods

Each row lists shape utilities returning true on an unlocked default record. The bind row also requires an arrow source. Child checks use a geo child. These are raw utility results. The controller applies additional restrictions such as disabling crop for a native image.

| Method or predicate | True on |
| --- | --- |
| `canEdit` | arrow, embed, frame, geo, note, text, video, device-text |
| `canResize` | arrow, draw, embed, frame, geo, group, highlight, image, line, note, text, video |
| `canResizeChildren` | arrow, bookmark, draw, embed, geo, group, highlight, image, line, note, text, video, device-text, pdf-highlight |
| `canFlip` | arrow, draw, geo, group, highlight, image, line |
| `hideResizeHandles` | arrow, line, note, device-text |
| `hideRotateHandle` | arrow, line, device-text |
| `canBeLaidOut` | arrow, bookmark, draw, embed, frame, geo, group, highlight, image, line, note, text, video, device-text |
| `canTabTo` | arrow, bookmark, draw, embed, frame, geo, group, highlight, image, line, note, text, video, device-text |
| `canCull` | arrow, bookmark, draw, embed, frame, geo, group, highlight, image, line, note, text, video, device-text, pdf-highlight |
| `hideSelectionBoundsBg` | arrow, line, device-text |
| `hideSelectionBoundsFg` | arrow, bookmark, group, line, device-text |
| `canRemoveChildrenOfType` | arrow, bookmark, draw, embed, frame, geo, group, highlight, image, line, note, text, video, device-text, pdf-highlight |
| `bind` | bookmark, draw, embed, frame, geo, highlight, image, line, note, text, video, device-text |
| `canSnap` | bookmark, draw, embed, frame, geo, group, highlight, image, line, note, text, video, device-text |
| `canEditInReadonly` | embed |
| `canEditWhileLocked` | embed |
| `isFrameLike` | frame |
| `isExportBoundsContainer` | frame, image |
| `canReceiveNewChildrenOfType` | frame |
| `canCrop` | image |
| `isAspectRatioLocked` | image, text, video |

## Utility configuration

Scalar and per-size options come from each effective ShapeUtil. The note utility hides resize handles and its default resizeMode makes onResize return undefined.

| Shape | Settings |
| --- | --- |
| text | `extraArrowHorizontalPadding=10` |
| draw | `maxPointsPerShape=600` |
| note | `resizeMode=none` |
| frame | `showColors=false`, `resizeChildren=false` |
| arrow | `expandElbowLegLength={"s":28,"m":36,"l":44,"xl":66}`, `minElbowLegLength={"s":6,"m":10.5,"l":15,"xl":30}`, `minElbowHandleDistance=16`, `arcArrowCenterSnapDistance=16`, `elbowArrowCenterSnapDistance=24`, `elbowArrowEdgeSnapDistance=20`, `elbowArrowPointSnapDistance=24`, `elbowArrowAxisSnapDistance=16`, `labelCenterSnapDistance=10`, `elbowMidpointSnapDistance=10`, `elbowMinSegmentLengthToShowMidpointHandle=20`, `hoverPreciseTimeout=600`, `pointingPreciseTimeout=320` |
| highlight | `maxPointsPerShape=600` |
| video | `autoplay=true` |


| Alt | Ctrl | Exact endpoint | Ignore targets |
| --- | --- | --- | --- |
| false | false | false | false |
| false | true | false | true |
| true | false | true | false |
| true | true | true | true |

## Text extensions and controls

| Surface | Names |
| --- | --- |
| Nodes | `paragraph`, `bulletList`, `doc`, `hardBreak`, `heading`, `listItem`, `orderedList`, `text`, `taskList`, `taskItem` |
| Marks | `highlight`, `link`, `bold`, `code`, `italic`, `strike`, `underline` |
| Shape toolbar | `bold`, `italic`, `code`, `link`, `bulletList`, `taskList`, `highlight` |
| Device toolbar | `heading1`, `heading2`, `heading3`, `bulletList`, `orderedList`, `taskList`, `bold`, `italic` |
| Device input and paste rules | `bold`, `italic`, `bulletList`, `orderedList`, `taskItem`, `heading` |
| Device headings | `1`, `2`, `3` |

## Entry points

SDK shortcut declarations use SDK notation. The lists include context-dependent actions. Weft overrides and tool removals have been applied. The JSON retains each original declaration and selection predicate.

- The overlay dispatcher accepts `draw`, `geo`, `arrow`, `line`, `text`, `highlight`, `note`, `group`.
- The media picker accepts `image/png`, `image/jpeg`. The video allowlist is empty.
- The editor allows 1 SDK page and 32768 shapes per page.
- Toolbar order is `select`, `hand`, `draw`, `highlight`, `eraser`, `arrow`, `text`, `device-text`, `asset`, `note`, `line`, `rectangle`, `ellipse`, `triangle`, `diamond`, `star`, `hexagon`, `rhombus`, `trapezoid`, `oval`, `cloud`, `heart`, `x-box`, `check-box`, `arrow-right`, `arrow-left`, `arrow-up`, `arrow-down`, `laser`.
- Registered tools are `select (v)`, `hand (h)`, `eraser (e)`, `draw (d,b,x)`, `cloud`, `rectangle (r)`, `ellipse (o)`, `triangle`, `diamond`, `pentagon`, `hexagon`, `octagon`, `star`, `rhombus`, `rhombus-2`, `oval`, `trapezoid`, `arrow-right`, `arrow-left`, `arrow-up`, `arrow-down`, `x-box`, `check-box`, `heart`, `arrow (a)`, `line (l)`, `text (t)`, `asset (cmd+u,ctrl+u)`, `note (n)`, `laser (k)`, `embed`, `highlight (shift+d)`, `device-text (shift+t)`.
- The SDK command palette skips `asset`, `embed` in the tools group.
- The general SDK shortcut hook skips `copy`, `cut`, `paste`, `asset`. Other handlers can service those keys.
- Weft removes tools `frame` and actions `insert-embed`, `image-replace`, `crop-image`, `change-page-next`, `change-page-prev`, `toggle-dark-mode`. Guests also lose `edit-link`.

The excluded group contains actions with commandPalette false. Some still have shortcuts.

| Palette group | Action and shortcut |
| --- | --- |
| selection | `edit-link`, `toggle-auto-size`, `convert-to-bookmark`, `convert-to-embed`, `duplicate (cmd+d,ctrl+d)`, `ungroup (cmd+shift+g,ctrl+shift+g)`, `group`, `frame-selection`, `remove-frame (cmd+alt+shift+g,ctrl+alt+shift+g)`, `fit-frame-to-content`, `cut (cmd+x,ctrl+x)`, `copy (cmd+c,ctrl+c)`, `select-none`, `delete (⌫,del)`, `zoom-to-selection (shift+2)`, `toggle-lock (shift+l)`, `flatten-to-image (shift+f)`, `download-original` |
| excluded | `open-kbd-shortcuts (cmd+alt+/,ctrl+alt+/)`, `export-all-as-svg`, `export-all-as-png`, `open-embed-link`, `select-zoom-tool (z, !z)`, `toggle-group (cmd+g,ctrl+g)`, `toggle-frame (cmd+alt+g,ctrl+alt+g)`, `paste-at-cursor ($?v)`, `paste-plain-text-at-cursor ($!?v)`, `zoom-in-on-cursor (shift+cmd+=,shift+ctrl+=,shift+=)`, `zoom-out-on-cursor (shift+cmd+-,shift+ctrl+-,shift+-)`, `toggle-keyboard-shortcuts`, `move-to-new-page`, `select-white-color (alt+t)`, `select-fill-fill (alt+f)`, `select-fill-lined-fill (alt+shift+f)`, `select-geo-tool (g)`, `adjust-shape-styles (cmd+Enter,ctrl+Enter)`, `a11y-open-context-menu (cmd+shift+Enter,ctrl+shift+Enter)`, `enlarge-shapes (cmd+alt+shift+=,ctrl+alt+shift+=)`, `shrink-shapes (cmd+alt+shift+-,ctrl+alt+shift+-)`, `a11y-repeat-shape-announce (alt+r)`, `video-replace`, `copy-hovered-styles (shift+q)`, `open-command-palette (cmd+k,ctrl+k)` if components.CommandPalette |
| edit | `insert-media (cmd+u,ctrl+u)`, `undo (cmd+z,ctrl+z)`, `redo (cmd+shift+z,ctrl+shift+z)`, `paste (cmd+v,ctrl+v)`, `select-all (cmd+a,ctrl+a)`, `unlock-all` |
| export | `export-as-svg`, `export-as-png`, `copy-as-svg`, `copy-as-png (cmd+shift+c,ctrl+shift+c)`, `copy-as-json`, `toggle-transparent`, `print (cmd+p,ctrl+p)` |
| arrange | `align-left (alt+A)`, `align-center-horizontal (alt+H)`, `align-right (alt+D)`, `align-center-vertical (alt+V)`, `align-top (alt+W)`, `align-bottom (alt+S)`, `distribute-horizontal (alt+shift+h)`, `distribute-vertical (alt+shift+V)`, `stretch-horizontal`, `stretch-vertical`, `flip-horizontal (shift+h)`, `flip-vertical (shift+v)`, `pack`, `stack-vertical`, `stack-horizontal`, `bring-to-front (])`, `bring-forward (alt+])`, `send-backward (alt+[)`, `send-to-back ([)`, `rotate-cw (shift+.,shift+alt+.)`, `rotate-ccw (shift+,,shift+alt+,)` |
| view | `zoom-in (cmd+=,ctrl+=,=)`, `zoom-out (cmd+-,ctrl+-,-)`, `zoom-to-100 (shift+0)`, `zoom-to-fit (shift+1)`, `toggle-focus-mode (cmd+.,ctrl+.)`, `toggle-minimap`, `toggle-grid (cmd+',ctrl+')`, `back-to-content` |
| preferences | `toggle-snap-mode`, `toggle-wrap-mode`, `toggle-dynamic-size-mode`, `toggle-paste-at-cursor`, `toggle-tooltips`, `toggle-edge-scrolling`, `toggle-invert-zoom`, `toggle-tool-lock (q)`, `toggle-debug-mode` |
| accessibility | `toggle-reduce-motion`, `enhanced-a11y-mode` |
| help | `exit-pen-mode`, `stop-following`, `open-cursor-chat (/)` if showCollaborationUi |
| custom | `insert-device-text` if Weft |

## Shortcut help

The shortcut dialog also prints these labels outside the action and tool registries. These strings document key hints. They do not prove native support or successful key handling.

| Dialog entry | SDK shortcut text |
| --- | --- |
| `pointer-down` | `,` |
| `zoom-quick` | `shift+z` |
| `text-bold` | `cmd+b` |
| `text-italic` | `cmd+i` |
| `text-code` | `cmd+e` |
| `text-highlight` | `cmd+shift+h` |
| `text-strikethrough` | `cmd+shift+s` |
| `text-link` | `cmd+shift+k` |
| `text-header` | `cmd+alt+[[1-6]]` |
| `text-orderedList` | `cmd+shift+7` |
| `text-bulletedlist` | `cmd+shift+8` |
| `text-tasklist` | `cmd+shift+9` |
| `text-taskitem-toggle` | `cmd+enter` |
| `a11y-select-next-shape` | `[[Tab]]` |
| `a11y-select-next-shape-direction` | `cmd+[[↑→↓←]]` |
| `a11y-select-next-shape-container` | `cmd+shift+[[↑↓]]` |
| `a11y-pan-camera` | `[[Space]]+[[↑→↓←]]` |
| `adjust-shape-styles` | `cmd+[[Enter]]` |
| `open-context-menu` | `cmd+shift+[[Enter]]` |
| `a11y-move-shape` | `[[↑→↓←]]` |
| `a11y-move-shape-faster` | `shift+[[↑→↓←]]` |
| `a11y-rotate-shape-cw` | `shift+﹥` |
| `a11y-rotate-shape-cw-fine` | `shift+alt+﹥` |
| `a11y-rotate-shape-ccw` | `shift+﹤` |
| `a11y-rotate-shape-ccw-fine` | `shift+alt+﹤` |
| `a11y-open-keyboard-shortcuts` | `cmd+alt+/` |

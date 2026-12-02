/** Typography and list geometry for the live device-text editor. */
import { RM_SCALE } from '@weft/rm-ink'
import { CHECKBOX_SIZE_INK, CHECKBOX_TOP_INK, checkboxPath } from './device-list-markers'
import { DEVICE_TEXT_LEFT_MARGIN_INK, DEVICE_TEXT_RIGHT_MARGIN_INK, MARKER_BASELINE_DROP_INK, metricsFor, nativeBulletGlyph, nativeTextWeight } from './text-metrics'

const S = RM_SCALE
const px = (ink: number) => `${ink * S}px`


function checkboxMask(checked: boolean) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill-rule="evenodd" d="${checkboxPath(checked)}"/></svg>`
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

const body = metricsFor(1)
const bold = metricsFor(3)
const h1 = metricsFor(2) // legacy heading = size 1 (XL serif)
const h2 = metricsFor(1, 3) // size 3: large serif
const h3 = metricsFor(1, 2) // size 2: medium bold sans
const bullet = metricsFor(4)
const bullet2 = metricsFor(5)
const bulletStep = bullet2.indentInk - bullet.indentInk
const bulletContent = (depth: number) => JSON.stringify(nativeBulletGlyph(depth))
const oldNumberedItem = ":has(> p:is([data-device-style='10'], [data-device-style='11']))"
const bulletOffset = (offset?: number) =>
    `[data-device-list-depth-offset${offset === undefined ? '' : `='${offset}'`}]:not(${oldNumberedItem})`
const checkbox = metricsFor(6)
const checkbox2 = metricsFor(8)
const numbered = metricsFor(10)
const numbered2 = metricsFor(11)

const SCOPE = `.tl-shape[data-shape-type='device-text']`

/* first-child margins are zeroed below: the device puts the first
   paragraph's line box at the column top for every size */
const headingRule = (sel: string, m: ReturnType<typeof metricsFor>) => `
${SCOPE} .tl-rich-text ${sel} {
    --weft-native-baseline: ${px(m.baselineInk)};
    --weft-after-baseline: ${px(m.lineStrideInk - m.baselineInk)};
    font-family: ${m.css.fontFamily};
    font-size: ${m.css.fontSizePx}px;
    font-weight: ${m.css.fontWeight ?? 400};
    line-height: ${px(m.lineStrideInk)};
    min-height: 1lh;
    margin: ${px(m.marginTopInk)} 0 0 0;
    padding-left: ${px(DEVICE_TEXT_LEFT_MARGIN_INK)};
}
`

export const DEVICE_TEXT_CSS = `
/* --- un-center tldraw's label plumbing: the column is a top-left page
       object, not a centered sticky-note label --- */
${SCOPE} .tl-text-label {
    justify-content: flex-start;
    align-items: flex-start;
}
${SCOPE} .tl-text-content__wrapper {
    justify-content: flex-start;
    align-items: flex-start;
    width: 100%;
}
${SCOPE} .tl-text-label__inner > .tl-text-content {
    width: 100%;
}
${SCOPE} .tl-rich-text {
    width: 100%;
    /* Use fractional glyph advances in the editor, as in the saved SVG. */
    text-rendering: geometricPrecision;
    /* RichTextLabel rounds its inherited line height to whole CSS pixels. */
    line-height: ${px(body.lineStrideInk)};
    caret-color: #1a1a18;
}

/* The SDK input inherits its wrapper padding. Apply the document margin
   at the text root so nested editor containers cannot duplicate it. */
${SCOPE} .ProseMirror,
${SCOPE} .tl-text-content > .tl-rich-text {
    box-sizing: border-box;
    padding-right: ${px(DEVICE_TEXT_RIGHT_MARGIN_INK)};
}

/* --- device typography: strides and margins from text-metrics.ts --- */
/* plain paragraphs get the device's left text pad (first glyph at posX + 6.5
   = PAD 6.2 + LSB). List/checkbox indents are absolute from posX (numbered
   text at posX+53.5 / posX+102, no pad); their own padding-left overrides this. */
${SCOPE} .tl-rich-text p {
    --weft-native-baseline: ${px(body.baselineInk)};
    --weft-after-baseline: ${px(body.lineStrideInk - body.baselineInk)};
    margin: ${px(body.marginTopInk)} 0 0 0;
    min-height: 1lh;
    padding-left: ${px(DEVICE_TEXT_LEFT_MARGIN_INK)};
}
${SCOPE} .tl-rich-text li > p {
    padding-left: 0;
}
${headingRule('h1', h1)}
${headingRule('h2', h2)}
${headingRule('h3', h3)}
${SCOPE} .tl-rich-text :is(h3, p[data-device-style='3']) em {
    font-weight: ${nativeTextWeight(h3.emInk, { italic: true })};
}
${SCOPE} .tl-rich-text :is(h3, p[data-device-style='3']) strong,
${SCOPE} .tl-rich-text :is(h3, p[data-device-style='3']) strong em {
    font-weight: ${nativeTextWeight(h3.emInk, { bold: true })};
}
${SCOPE} .tl-rich-text > :first-child,
${SCOPE} .tl-rich-text .ProseMirror > :first-child {
    margin-top: 0;
}

/* --- lists: hanging indents + markers at the device x offsets --- */
${SCOPE} .tl-rich-text ul,
${SCOPE} .tl-rich-text ol {
    list-style: none;
    margin: ${px(body.marginTopInk)} 0 0 0;
    padding: 0;
    text-align: inherit;
    --weft-parent-depth-offset: 0;
}
${SCOPE} .tl-rich-text li {
    position: relative;
    padding-left: ${px(bullet.indentInk)};
}
${SCOPE} .tl-rich-text li + li {
    margin-top: ${px(body.marginTopInk)};
}
${SCOPE} .tl-rich-text li > p {
    margin-top: 0;
}
${SCOPE} .tl-rich-text li > ul,
${SCOPE} .tl-rich-text li > ol {
    margin-top: ${px(body.marginTopInk)};
}
/* An imported paragraph can skip a nesting level or start without a parent.
   The saved offset fills that gap, but a child already inherits its parent's
   offset through indentation. Add only the difference at each <li>. */
${SCOPE} .tl-rich-text ul > li {
    --weft-recorded-depth-offset: 0;
    --weft-list-depth-offset: var(--weft-recorded-depth-offset);
    --weft-list-indent-delta: calc((var(--weft-list-depth-offset) - var(--weft-parent-depth-offset, 0)) * ${px(bulletStep)});
    padding-left: calc(${px(bullet.indentInk)} + var(--weft-list-indent-delta));
}
/* A converted ordered item can still carry its old attribute until save. */
${SCOPE} .tl-rich-text ul > li${oldNumberedItem} {
    --weft-list-depth-offset: 0;
}
${SCOPE} .tl-rich-text ul > li > ul {
    --weft-parent-depth-offset: var(--weft-list-depth-offset);
}
${SCOPE} .tl-rich-text ul > li::before {
    content: ${bulletContent(0)};
    position: absolute;
    left: calc(${px(bullet.marker!.xInk)} + var(--weft-list-indent-delta));
    top: 0;
}
${SCOPE} .tl-rich-text ul ul > li {
    padding-left: calc(${px(bulletStep)} + var(--weft-list-indent-delta));
}
${SCOPE} .tl-rich-text ul ul > li::before {
    content: ${bulletContent(1)};
    left: calc(${px(bullet2.marker!.xInk - bullet.indentInk)} + var(--weft-list-indent-delta));
}
${SCOPE} .tl-rich-text ul ul ul > li::before {
    content: ${bulletContent(2)};
}
${SCOPE} .tl-rich-text ul ul ul ul > li::before,
${SCOPE} .tl-rich-text ul > li${bulletOffset()}::before {
    content: ${bulletContent(3)};
}
${SCOPE} .tl-rich-text ul > li${bulletOffset(1)}:not(li li)::before {
    content: ${bulletContent(1)};
}
${SCOPE} .tl-rich-text ul > li${bulletOffset(2)}:not(li li)::before,
${SCOPE} .tl-rich-text ul ul > li${bulletOffset(1)}:not(ul ul ul > li)::before {
    content: ${bulletContent(2)};
}

/* Ordered labels use the native sequence and integer ink bounds. A nested
   item inherits its ancestor's column indent from the surrounding list. */
${SCOPE} .tl-rich-text ol > li {
    --weft-ordered-inset: ${px(numbered.indentInk)};
    padding-left: var(--weft-ordered-inset);
}
${SCOPE} .tl-rich-text ol ol > li {
    --weft-ordered-inset: ${px(numbered2.indentInk - numbered.indentInk)};
}
${SCOPE} .tl-rich-text ol > li[data-device-list-depth-offset='1']:has(> p[data-device-style='11']):not(li li) {
    --weft-ordered-inset: ${px(numbered2.indentInk)};
}
${SCOPE} .tl-rich-text ol > li::before {
    content: var(--weft-ordered-label);
    position: absolute;
    left: calc(var(--weft-ordered-inset) - var(--weft-ordered-gap));
    top: ${px(body.baselineInk + MARKER_BASELINE_DROP_INK)};
    transform: translateY(-100%);
    line-height: 1;
    text-box: trim-both text alphabetic;
}

/* --- paragraph styles the editor has no node for (carried on the
       data-device-style attr): 3 BOLD, 6/8 CHECKBOX, 7/9 CHECKED --- */
${SCOPE} .tl-rich-text p[data-device-style='3'] {
    /* a full-BOLD paragraph takes the medium-bold-sans metrics
       (stride 43.4, margin 36.2), not body 50/19.6 */
    --weft-native-baseline: ${px(bold.baselineInk)};
    --weft-after-baseline: ${px(bold.lineStrideInk - bold.baselineInk)};
    font-family: ${bold.css.fontFamily};
    font-size: ${bold.css.fontSizePx}px;
    font-weight: ${bold.css.fontWeight};
    line-height: ${px(bold.lineStrideInk)};
    min-height: 1lh;
    margin: ${px(bold.marginTopInk)} 0 0 0;
}
${SCOPE} .tl-rich-text p[data-device-style='6'],
${SCOPE} .tl-rich-text p[data-device-style='7'] {
    position: relative;
    padding-left: ${px(checkbox.indentInk)};
}
${SCOPE} .tl-rich-text p[data-device-style='8'],
${SCOPE} .tl-rich-text p[data-device-style='9'] {
    position: relative;
    padding-left: ${px(checkbox2.indentInk)};
}
${SCOPE} .tl-rich-text p[data-device-style='6']::before,
${SCOPE} .tl-rich-text p[data-device-style='7']::before,
${SCOPE} .tl-rich-text p[data-device-style='8']::before,
${SCOPE} .tl-rich-text p[data-device-style='9']::before {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    width: 32px;
    height: 32px;
    /* Transform the icon grid like the static SVG to avoid layout-unit rounding. */
    transform-origin: top left;
    transform: translate(var(--weft-checkbox-left), ${px(CHECKBOX_TOP_INK)}) scale(${S * CHECKBOX_SIZE_INK / 32});
    background-color: #1a1a18;
    mask: ${checkboxMask(false)} center / contain no-repeat;
}
${SCOPE} .tl-rich-text p[data-device-style='7']::before,
${SCOPE} .tl-rich-text p[data-device-style='9']::before {
    mask-image: ${checkboxMask(true)};
}
${SCOPE} .tl-rich-text p[data-device-style='6']::before,
${SCOPE} .tl-rich-text p[data-device-style='7']::before {
    --weft-checkbox-left: ${px(checkbox.checkbox!.xInk)};
}
${SCOPE} .tl-rich-text p[data-device-style='8']::before,
${SCOPE} .tl-rich-text p[data-device-style='9']::before {
    --weft-checkbox-left: ${px(checkbox2.checkbox!.xInk)};
}
${SCOPE} .tl-rich-text p[data-device-style='7'],
${SCOPE} .tl-rich-text p[data-device-style='9'] {
    text-decoration: line-through;
}
/* The editor uses the shared paragraph height up to its last baseline.
   Native descent is the remaining bottom padding. */
@supports (text-box: trim-end text alphabetic) {
    ${SCOPE} .tl-rich-text .ProseMirror :is(p, h1, h2, h3) {
        box-sizing: content-box;
        text-box: trim-end text alphabetic;
        block-size: var(--weft-content-height, auto);
        min-block-size: var(--weft-native-baseline);
        padding-bottom: var(--weft-after-baseline);
        align-content: unsafe end;
    }
}

/* A paragraph with taller script items takes its individual line boxes
   from the same layout as native ink anchors. The inline struts set both
   ascent and descent, independently of the browser's fallback fonts. */
${SCOPE} .tl-rich-text .ProseMirror [data-weft-native-wrap] {
    white-space: pre;
}
${SCOPE} .tl-rich-text .ProseMirror [data-weft-line-boxes] {
    white-space: pre;
    line-height: 0;
    min-block-size: 0;
    block-size: auto;
    padding-bottom: 0;
    text-box: normal;
    align-content: normal;
}
${SCOPE} [data-weft-hyphen]::before { content: '-'; }
${SCOPE} [data-weft-bidi-boundary]::before {
    content: attr(data-weft-bidi-boundary);
    font-size: 0;
}

`

let injected = false

/** Inject the stylesheet once per document. */
export function ensureDeviceTextStyles(): void {
    if (injected) return
    injected = true
    const el = document.createElement('style')
    el.id = 'weft-device-text-style'
    el.textContent = DEVICE_TEXT_CSS
    document.head.appendChild(el)
}

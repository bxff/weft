/**
 * Use the saved column's metrics for the TipTap editing layer.
 * Browser font substitution can still change wrapping and caret positions.
 *
 * tldraw's label CSS centers content (built for note/geo labels); the
 * scoped overrides below pin the column to the top-left instead.
 */

import { RM_SCALE } from '@weft/rm-ink'
import { DEVICE_TEXT_LEFT_MARGIN_INK, metricsFor } from './text-metrics'

const S = RM_SCALE
const px = (ink: number) => `${(ink * S).toFixed(3)}px`
export const DEVICE_TEXT_INK = '#000000'


const body = metricsFor(1)
const h1 = metricsFor(2) // legacy heading = size 1 (XL serif)
const h2 = metricsFor(1, 3) // size 3: large serif
const h3 = metricsFor(1, 2) // size 2: medium bold sans
const bullet = metricsFor(4)
const checkbox = metricsFor(6)
const SCOPE = `.tl-shape[data-shape-type='device-text']`

/* first-child margins are zeroed below: the device puts the first
   paragraph's line box at the column top for every size */
const headingRule = (sel: string, m: ReturnType<typeof metricsFor>) => `
${SCOPE} .tl-rich-text ${sel} {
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
    caret-color: ${DEVICE_TEXT_INK};
}

/* --- device typography: strides and margins from text-metrics.ts --- */
/* plain paragraphs get the device's left text pad (first glyph at posX + 6.5
   = PAD 6.2 + LSB). List/checkbox indents are absolute from posX (numbered
   text at posX+53.5 / posX+102, no pad); their own padding-left overrides this. */
${SCOPE} .tl-rich-text p {
    margin: ${px(body.marginTopInk)} 0 0 0;
    min-height: 1lh;
    padding-left: ${px(DEVICE_TEXT_LEFT_MARGIN_INK)};
}
${SCOPE} .tl-rich-text li > p,
${SCOPE} .tl-rich-text li > div > p {
    padding-left: 0;
}
${headingRule('h1', h1)}
${headingRule('h2', h2)}
${headingRule('h3', h3)}
${SCOPE} .tl-rich-text > :first-child,
${SCOPE} .tl-rich-text .ProseMirror > :first-child {
    margin-top: 0;
}

[data-weft-exact-notes] ${SCOPE} g[text-rendering="geometricPrecision"] {
    opacity: 0;
}

/* Keep the actual paint layer shared while the proven geometry is active.
   The input layer still owns the caret, selection and editing semantics. */
${SCOPE} .weft-ink-during-edit {
    visibility: hidden;
}
${SCOPE}:has(.ProseMirror[data-weft-ink-layout]:not([data-weft-native-composition]), .ProseMirror[data-weft-ime-paint]) .weft-ink-during-edit {
    visibility: visible;
}
${SCOPE} .ProseMirror[data-weft-ime-paint] {
    /* Keep the composing DOM attached and measurable for the browser's IME. */
    opacity: 0;
}
${SCOPE} .ProseMirror[data-weft-ink-layout]:not([data-weft-native-composition]) {
    -webkit-text-fill-color: transparent;
    caret-color: ${DEVICE_TEXT_INK};
}
${SCOPE} .ProseMirror[data-weft-ink-layout]:not([data-weft-native-composition]) ::selection {
    background-color: rgba(51, 133, 232, 0.28);
}
${SCOPE} .ProseMirror[data-weft-ascii-paint]:not([data-weft-native-composition]) {
    caret-color: transparent;
}
${SCOPE} .ProseMirror[data-weft-ascii-paint]:not([data-weft-native-composition]) ::selection {
    background: transparent;
}
${SCOPE} .ProseMirror [data-weft-ascii-overlay] {
    pointer-events: none;
    visibility: hidden;
}
${SCOPE} .ProseMirror.ProseMirror-focused:not([data-weft-native-composition]) [data-weft-ascii-overlay] {
    visibility: visible;
}
${SCOPE} .ProseMirror [data-weft-ascii-overlay] > span {
    position: fixed;
    display: block;
    background: ${DEVICE_TEXT_INK};
}
${SCOPE} .ProseMirror [data-weft-ascii-overlay="selection"] > span {
    background: rgba(51, 133, 232, 0.28);
}
/* --- lists: hanging indents + markers at the device x offsets --- */
${SCOPE} .tl-rich-text ul,
${SCOPE} .tl-rich-text ol {
    list-style: none;
    margin: ${px(body.marginTopInk)} 0 0 0;
    padding: 0;
    text-align: inherit;
}
${SCOPE} .tl-rich-text li[data-weft-marker] {
    display: block;
    position: relative;
    padding-left: var(--weft-item-indent);
}
${SCOPE} .tl-rich-text li + li {
    margin-top: ${px(body.marginTopInk)};
}
${SCOPE} .tl-rich-text li > p:first-child,
${SCOPE} .tl-rich-text li > div > p:first-child {
    margin-top: 0;
}
${SCOPE} .tl-rich-text li[data-weft-marker]:not([data-weft-marker=''])::before {
    content: attr(data-weft-marker);
    position: absolute;
    top: 0;
    left: calc(var(--weft-item-indent) - ${px(bullet.indentInk - bullet.marker!.xInk)});
    direction: ltr;
}
${SCOPE} .tl-rich-text ol > li[data-weft-marker]:not([data-weft-marker=''])::before {
    left: 0;
    width: calc(var(--weft-item-indent) - ${px(16.8125)});
    text-align: right;
    font-variant-numeric: proportional-nums;
}

/* TipTap owns the real checkbox and its input events. Align its hit area
   with the saved square and omit the SDK's hand-drawn label masks here. */
${SCOPE} .tl-rich-text ul[data-type='taskList'] > li > label {
    position: absolute;
    top: ${px(8.677)};
    left: calc(var(--weft-item-indent) - ${px(checkbox.indentInk - checkbox.checkbox!.xInk)});
    width: ${px(26.667)};
    height: ${px(26.667)};
}
${SCOPE} .tl-rich-text ul[data-type='taskList'] > li > label > span {
    translate: none;
    width: 100%;
    height: 100%;
    border: ${px(1.594)} solid ${DEVICE_TEXT_INK};
    box-sizing: border-box;
}
${SCOPE} .tl-rich-text ul[data-type='taskList'] > li > label > span::before,
${SCOPE} .tl-rich-text ul[data-type='taskList'] > li > label > input:checked + span::after {
    content: none;
}
${SCOPE} .tl-rich-text ul[data-type='taskList'] > li > label > input:checked + span {
    background: ${DEVICE_TEXT_INK} url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 27 27'%3E%3Cpath d='M7.5 14l4 4 8-9' fill='none' stroke='white' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center/contain no-repeat;
}
${SCOPE} .tl-rich-text li[data-checked='true'] > div > p {
    text-decoration: line-through;
}
${SCOPE} .ProseMirror[data-weft-ascii-paint]:not([data-weft-native-composition]) li::before,
${SCOPE} .ProseMirror[data-weft-ascii-paint]:not([data-weft-native-composition]) li > label > span {
    visibility: hidden;
}
${SCOPE} .ProseMirror[data-weft-ascii-paint]:not([data-weft-native-composition])
    li[data-checked='true'] > div > p {
    text-decoration-color: transparent;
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

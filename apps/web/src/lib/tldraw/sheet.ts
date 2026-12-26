// Native page units shared by the editor camera and library previews.
export const PAPER_PRO_SCREEN_WIDTH = 1620
export const PAPER_PRO_SCREEN_HEIGHT = 2160
export const LEGACY_NOTEBOOK_WIDTH = 1404
export const LEGACY_NOTEBOOK_HEIGHT = 1872

/** EVIDENCE E17: ink units per PDF point (exact on Quran customZoom axes). */
export const PDF_INK_PER_PT = 227 / 72

// The editor exposes the full writable width. A portrait cover shows
// the middle of the sheet, exactly as it appears on a portrait tablet.
export function notebookWidth(pro: boolean, landscape = true) {
    if (landscape) return pro ? PAPER_PRO_SCREEN_HEIGHT : LEGACY_NOTEBOOK_HEIGHT
    return pro ? PAPER_PRO_SCREEN_WIDTH : LEGACY_NOTEBOOK_WIDTH
}

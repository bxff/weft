// Native page units shared by the editor camera and library previews.
export const PAPER_PRO_SCREEN_WIDTH = 1620
export const PAPER_PRO_SCREEN_HEIGHT = 2160
export const LEGACY_NOTEBOOK_WIDTH = 1404
export const LEGACY_NOTEBOOK_HEIGHT = 1872

/** EVIDENCE E17: ink units per PDF point (exact on Quran customZoom axes). */
export const PDF_INK_PER_PT = 227 / 72

export function notebookWidth(pro: boolean, centered: boolean) {
    return centered ? (pro ? PAPER_PRO_SCREEN_HEIGHT : LEGACY_NOTEBOOK_HEIGHT) : LEGACY_NOTEBOOK_WIDTH
}

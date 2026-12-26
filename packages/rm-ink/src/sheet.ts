import type { RmBlock, SceneInfoBlock } from '@weft/rm-format'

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

// Older files can repeat SceneInfo. Fit the larger sheet if any record
// identifies a Paper Pro, regardless of orientation or record order.
export function notebookPaper(blocks: readonly RmBlock[]) {
    let paperSize: SceneInfoBlock['paperSize'] = null
    for (const block of blocks) {
        if (block.type !== 'sceneInfo' || !block.paperSize) continue
        const size = block.paperSize
        if (size.includes(PAPER_PRO_SCREEN_WIDTH) && size.includes(PAPER_PRO_SCREEN_HEIGHT))
            return { pro: true, paperSize: size }
        paperSize ??= size
    }
    return { pro: false, paperSize }
}

import { assertNoOpaqueRootText, crdtIdKey, linearizeRootText, RmDocument, type Group } from '@weft/rm-format'
import { lineToSvg } from '@weft/rm-ink/pure'
import { decodeSnapshot } from '@weft/sync-engine'
import { computeAnchorOffsets } from './text-anchor-layout'

const MAX_POINTS = 20_000
const MAX_TEXT_POSITIONS = 131_072
export const MAX_RECOVERY_PREVIEW_BYTES = 8 * 1024 * 1024
export type RecoveryVersionPreview = { image: string; text: string; layers: number; images: number }

export function recoveryInkPreview(
    current: Uint8Array,
    draft: Uint8Array,
    pageId: string,
    notebook: boolean,
): { current: RecoveryVersionPreview; saved: RecoveryVersionPreview } | null {
    if (current.length > MAX_RECOVERY_PREVIEW_BYTES || draft.length > MAX_RECOVERY_PREVIEW_BYTES) return null
    let saved: Uint8Array
    if (notebook) {
        const bundle = JSON.parse(new TextDecoder().decode(draft)) as {
            pages?: { id: string; nativeBase64: string }[]
        }
        const page = bundle.pages?.find(page => page.id === pageId)
        if (typeof page?.nativeBase64 !== 'string') return null
        saved = Uint8Array.from(atob(page.nativeBase64), char => char.charCodeAt(0))
    } else {
        saved = decodeSnapshot(draft).rm
    }

    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    let points = 0
    const paths = [current, saved].map(bytes => {
        const document = RmDocument.parse(bytes)
        assertNoOpaqueRootText(document)
        const roots = document.blocks.filter(block => block.type === 'rootText')
        const positions = roots[0]?.textItems.reduce((count, item) =>
            count + Math.max(item.deletedLength, typeof item.value === 'string' ? item.value.length : 1), 0) ?? 0
        if (roots.length > 1 || positions > MAX_TEXT_POSITIONS) throw new Error('Text preview unavailable')
        const tree = document.tree()
        const offsets = computeAnchorOffsets(document)
        const text = tree.rootText ? linearizeRootText(tree.rootText)
            .map(paragraph => paragraph.spans.map(span => span.text).join('')).join('\n').trim() : ''
        const seen = new Set<Group>()
        const strokes: string[] = []
        let images = 0
        function add(group: Group, dx = 0, dy = 0) {
            if (group.visible?.value === false) return
            if (seen.has(group)) throw new Error('Ink placement unavailable')
            seen.add(group)
            const offset = offsets.get(crdtIdKey(group.nodeId))
            if (group.anchorId && !offset) throw new Error('Ink placement unavailable')
            dx = offset?.dx ?? dx
            dy = offset?.dy ?? dy
            for (const [, item] of group.children.entries()) {
                if (item.kind === 'group') add(item, dx, dy)
                if (item.kind === 'image') images++
                if (item.kind !== 'line' || !item.points.length) continue
                points += item.points.length
                if (points > MAX_POINTS) throw new Error('Ink preview is too large')
                for (const { x, y, width } of item.points) {
                    const padding = Math.max(2, width / 2)
                    left = Math.min(left, x + dx - padding)
                    top = Math.min(top, y + dy - padding)
                    right = Math.max(right, x + dx + padding)
                    bottom = Math.max(bottom, y + dy + padding)
                }
                const stroke = lineToSvg(item, { scale: 1 })
                if (!stroke) throw new Error('Pen preview unavailable')
                strokes.push(dx || dy ? `<g transform="translate(${dx} ${dy})">${stroke}</g>` : stroke)
            }
        }
        add(tree.root)
        return { path: strokes.join(''), text: text.length > 160 ? text.slice(0, 160) + '…' : text, layers: document.layers().length, images }
    })
    const viewBox = points ? `${left} ${top} ${right - left} ${bottom - top}` : '0 0 1 1'
    const image = (path: string) => 'data:image/svg+xml,' + encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${path}</svg>`,
    )
    const [live, draftPage] = paths.map(({ path, ...details }) => ({ ...details, image: image(path) }))
    return { current: live!, saved: draftPage! }
}

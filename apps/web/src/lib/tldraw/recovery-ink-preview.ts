import { RmDocument, type Group } from '@weft/rm-format'
import { lineToSvg } from '@weft/rm-ink/pure'
import { decodeSnapshot } from '@weft/sync-engine'

const MAX_POINTS = 20_000
const MAX_BYTES = 8 * 1024 * 1024

export function recoveryInkPreview(
    current: Uint8Array,
    draft: Uint8Array,
    pageId: string,
    notebook: boolean,
): { current: string; saved: string } | null {
    if (current.length > MAX_BYTES || draft.length > MAX_BYTES) return null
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
        const seen = new Set<Group>()
        const strokes: string[] = []
        function add(group: Group) {
            if (group.visible?.value === false) return
            if (seen.has(group) || group.anchorId !== null) throw new Error('Ink placement unavailable')
            seen.add(group)
            for (const [, item] of group.children.entries()) {
                if (item.kind === 'group') add(item)
                if (item.kind !== 'line' || !item.points.length) continue
                points += item.points.length
                if (points > MAX_POINTS) throw new Error('Ink preview is too large')
                for (const { x, y, width } of item.points) {
                    const padding = Math.max(2, width / 2)
                    left = Math.min(left, x - padding)
                    top = Math.min(top, y - padding)
                    right = Math.max(right, x + padding)
                    bottom = Math.max(bottom, y + padding)
                }
                const stroke = lineToSvg(item, { scale: 1 })
                if (!stroke) throw new Error('Pen preview unavailable')
                strokes.push(stroke)
            }
        }
        add(document.tree().root)
        return strokes.join('')
    })
    const viewBox = points ? `${left} ${top} ${right - left} ${bottom - top}` : '0 0 1 1'
    const image = (path: string) => 'data:image/svg+xml,' + encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${path}</svg>`,
    )
    return { current: image(paths[0]!), saved: image(paths[1]!) }
}

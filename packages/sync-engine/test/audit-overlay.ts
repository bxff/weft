import type { RmDocument } from '@weft/rm-format'
import { RefResolver } from '../src/refs'
import { itemRefKey, type OverlayDocument } from '../src/types'

/** Check that every live projection points to existing strokes after a merge. */
export function auditOverlay(doc: RmDocument, overlay: OverlayDocument) {
    const resolver = new RefResolver(doc)
    const live = new Set<string>()
    for (const block of doc.blocks) {
        if (block.type !== 'sceneLineItem' || block.deletedLength) continue
        const ref = resolver.toRef(block.itemId)
        if (ref) live.add(itemRefKey(ref))
    }
    return overlay.shapes.filter(shape => shape.state === 'live' &&
        shape.rendered.some(part => part.items.some(ref => !live.has(itemRefKey(ref)))))
}

/** Diffs by item identity, not timing (ARCHITECTURE §3). Pure function. */

import type { RmDocument } from '@weft/rm-format'
import { collectItemRefs } from './refs'
import { itemRefKey, type OverlayDocument, type PageDiff, type ItemRef } from './types'

export function diffPage(known: ReturnType<typeof collectItemRefs>, doc: RmDocument, overlay: OverlayDocument): PageDiff {
    const { live, dead } = collectItemRefs(doc)
    const owned = new Set<string>()
    for (const shape of overlay.shapes) {
        if (shape.state === 'detached') continue
        for (const part of shape.rendered) {
            for (const item of part.items) owned.add(itemRefKey(item))
        }
    }

    const foreignAdds: ItemRef[] = []
    for (const [key, ref] of live) {
        if (!known.live.has(key) && !known.dead.has(key) && !owned.has(key)) foreignAdds.push(ref)
    }
    const foreignDeletes: ItemRef[] = []
    for (const [key, ref] of dead) {
        if (known.live.has(key) && !known.dead.has(key) && !owned.has(key)) foreignDeletes.push(ref)
    }
    return { foreignAdds, foreignDeletes }
}

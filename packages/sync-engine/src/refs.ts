/**
 * Portable item and layer reference resolution against a specific document's author table.
 */

import {
    type CrdtId, type RmDocument, type SceneImageItemBlock, crdtId, imageMoveOrigin, withImageMoveOrigin,
} from '../../rm-format/src/index'
import { type ItemRef, type LayerRef } from './types'

/** Native legacy conversions place their initial marks in slot zero,
 * which has no author-table entry. */
export const SYSTEM_AUTHOR = '00000000-0000-0000-0000-000000000000'

/** Native overlay readers accept either spelling of the system author. */
export function layerKey(ref: LayerRef) {
    const author = ref.authorUuid === null || ref.authorUuid === SYSTEM_AUTHOR ? '@' : ref.authorUuid.toLowerCase()
    return author + ':' + ref.clock
}

export class RefResolver {
    private byIndex: Map<number, string>
    private byUuid: Map<string, number>

    constructor(doc: Pick<RmDocument, 'authorTable'>) {
        this.byIndex = new Map(doc.authorTable())
        this.byIndex.set(0, SYSTEM_AUTHOR)
        this.byUuid = new Map()
        for (const [index, uuid] of this.byIndex) {
            const author = uuid.toLowerCase()
            // The same portable identity must not resolve to two slots.
            this.byUuid.set(author, this.byUuid.has(author) ? -1 : index)
        }
    }

    get ambiguousAuthors() { return this.byIndex.size !== this.byUuid.size }

    // A moved photo can retain an inner field 5 even after the first
    // placement is gone. Only the native codec can consume that link.
    knownImageLink(extraValueData: Uint8Array): boolean {
        if (!extraValueData.length) return true
        const origin = imageMoveOrigin(extraValueData)
        return (!origin || !origin.part1 || !!this.toRef(origin)) && !withImageMoveOrigin(extraValueData, null).length
    }

    knownImageFields(block: SceneImageItemBlock): boolean {
        const { image, extraValueData } = block
        if (!image || block.headerExtension?.length || block.extraData.length || block.version.current > 2) return false
        return this.knownImageLink(extraValueData) && [image.uuid.timestamp, image.timestamp].every(id =>
            id.part1 === 0 || this.toRef(id) !== null)
    }

    // LayerRef uses null for the real system slot. An unbound slot
    // has no portable identity, even if a system layer has the same clock.
    toLayerRef(id: CrdtId): LayerRef | null {
        const ref = this.toRef(id)
        return ref && { authorUuid: id.part1 === 0 ? null : ref.authorUuid, clock: ref.clock }
    }

    toLayerId(ref: LayerRef): CrdtId | null {
        return this.toId({ authorUuid: ref.authorUuid === null ? SYSTEM_AUTHOR : ref.authorUuid, clock: ref.clock })
    }

    toRef(id: CrdtId): ItemRef | null {
        const uuid = this.byIndex.get(id.part1)
        if (!uuid || this.byUuid.get(uuid.toLowerCase()) !== id.part1 || id.part1 === 0 && id.part2 === 0) return null
        return { authorUuid: uuid.toLowerCase(), clock: id.part2 }
    }

    toId(ref: ItemRef): CrdtId | null {
        const index = this.byUuid.get(ref.authorUuid.toLowerCase())
        if (index === undefined || index < 0 || index === 0 && ref.clock === 0 ||
            !Number.isSafeInteger(ref.clock) || ref.clock < 0 || ref.clock >= 2 ** 48) return null
        return crdtId(index, ref.clock)
    }
}

/**
 * ItemRef <-> CrdtId resolution against a specific document's author table.
 */

import { type CrdtId, type RmDocument, crdtId } from '@weft/rm-format'
import { type ItemRef } from './types'

/** Native legacy conversions place their initial marks in slot zero,
 * which has no author-table entry. */
export const SYSTEM_AUTHOR = '00000000-0000-0000-0000-000000000000'

export class RefResolver {
    private byIndex: Map<number, string>
    private byUuid: Map<string, number>

    constructor(doc: RmDocument) {
        this.byIndex = new Map(doc.authorTable())
        this.byIndex.set(0, SYSTEM_AUTHOR)
        this.byUuid = new Map()
        for (const [index, uuid] of this.byIndex) {
            const author = uuid.toLowerCase()
            // The same portable identity must not resolve to two slots.
            this.byUuid.set(author, this.byUuid.has(author) ? -1 : index)
        }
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

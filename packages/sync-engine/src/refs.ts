/**
 * ItemRef <-> CrdtId resolution against a specific document's author table.
 */

import { type CrdtId, type RmDocument, crdtId } from '@weft/rm-format'
import { type ItemRef } from './types'

export class RefResolver {
    private byIndex: Map<number, string>
    private byUuid: Map<string, number>

    constructor(doc: RmDocument) {
        this.byIndex = new Map(doc.authorTable())
        this.byUuid = new Map(
            [...this.byIndex].map(([index, uuid]) => [uuid.toLowerCase(), index]),
        )
    }

    toRef(id: CrdtId): ItemRef | null {
        const uuid = this.byIndex.get(id.part1)
        if (!uuid) return null
        return { authorUuid: uuid.toLowerCase(), clock: id.part2 }
    }

    toId(ref: ItemRef): CrdtId | null {
        const index = this.byUuid.get(ref.authorUuid.toLowerCase())
        if (index === undefined) return null
        return crdtId(index, ref.clock)
    }
}

import { T, getIndicesBetween, isShapeId, type IndexKey, type TLParentId, type TLShape, type TLShapeId } from 'tldraw'
import { itemRefKey, type OverlayShape } from '@weft/sync-engine'

export function validIndex(value: unknown): value is IndexKey {
    return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9]+$/.test(value) && T.indexKey.isValid(value)
}

/** Resolve group membership before creating SDK records. A partially received
 * group, competing owners of loose ink or cyclic ancestry must not swallow a
 * surviving child. Every shape also has an independent page-space pose. */
export function canvasGroups(shapes: OverlayShape[], loose: ReadonlySet<string>) {
    const groups = new Map(shapes.filter(s => s.kind === 'group' && s.state === 'live').map(s => [s.shapeId, s]))
    const reserved = new Set(shapes.map(s => s.shapeId))
    const conflicts = new Set<string>()
    const byId = new Map<string, string>()
    const ink = new Map<string, { id: TLShapeId; parentId: TLShapeId; index: string }>()
    for (const group of groups.values()) {
        for (const child of group.inkChildren ?? []) {
            const key = itemRefKey(child.item)
            if (!loose.has(key) || !isShapeId(child.shapeId) || child.shapeId === 'shape:device-text' ||
                reserved.has(child.shapeId)) continue
            const other = byId.get(child.shapeId)
            if (other || ink.has(key)) {
                conflicts.add(key)
                if (other) conflicts.add(other)
            }
            byId.set(child.shapeId, key)
            ink.set(key, { id: child.shapeId, parentId: group.shapeId as TLShapeId, index: child.index })
        }
    }
    for (const key of conflicts) ink.delete(key)

    const counts = new Map<string, number>()
    const count = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1)
    const invalid = new Set<string>()
    const checked = new Set<string>()
    for (const group of groups.values()) {
        const path = new Set<string>()
        let node: OverlayShape | undefined = group
        while (node && !checked.has(node.shapeId)) {
            if (path.has(node.shapeId)) {
                for (const id of path) invalid.add(id)
                break
            }
            path.add(node.shapeId)
            node = node.parentId ? groups.get(node.parentId) : undefined
        }
        for (const id of path) checked.add(id)
    }
    for (const { parentId } of ink.values()) count(parentId)
    for (const shape of shapes) if (shape.parentId) count(shape.parentId)
    const remove = [...groups.keys()].filter(id => invalid.has(id) || (counts.get(id) ?? 0) < 2)
    while (remove.length) {
        const id = remove.pop()!
        const group = groups.get(id)
        if (!group) continue
        groups.delete(id)
        if (group.parentId) {
            const remaining = (counts.get(group.parentId) ?? 0) - 1
            counts.set(group.parentId, remaining)
            if (remaining < 2) remove.push(group.parentId)
        }
    }
    for (const [key, child] of ink) if (!groups.has(child.parentId)) ink.delete(key)
    return { groups, ink }
}

// SDK insertions intentionally jitter their fractional keys for independent
// writers. Replaying a received sequence should not consume randomness. A
// fractional suffix on the lower key is always in the gap unless the upper
// key extends it. In that case, lead with one more zero than the upper tail.
function intervalKeys(lower: IndexKey | null, upper: IndexKey | null, count: number): IndexKey[] {
    if (!count) return []
    let prefix: string = lower ?? (!upper || upper > 'a0' ? 'a0' : upper > 'Z0' ? 'Z0' : 'A' + '0'.repeat(26))
    if (upper?.startsWith(prefix)) {
        const zeros = upper.slice(prefix.length).match(/^0*/)?.[0] ?? ''
        prefix += zeros + '0'
    }
    const width = (count - 1).toString(36).length
    return Array.from({ length: count }, (_, i) => (prefix + i.toString(36).padStart(width, '0') + 'V') as IndexKey)
}

/** Keep a maximum strictly increasing subset of the accepted sibling keys.
 * Equal keys and competing inserts into one gap are resolved by native order.
 * Generated keys are display state only, never journaled on replay. */
export function siblingIndices(keys: (IndexKey | undefined)[], live?: IndexKey[]): IndexKey[] {
    const tails: number[] = []
    const previous: number[] = []
    for (const [i, key] of keys.entries()) {
        if (!key) continue
        let lo = 0, hi = tails.length
        while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (keys[tails[mid]!]! < key) lo = mid + 1
            else hi = mid
        }
        if (lo < tails.length && keys[tails[lo]!] === key) continue
        previous[i] = tails[lo - 1] ?? -1
        tails[lo] = i
    }
    const result: IndexKey[] = []
    let end = keys.length
    for (let i = tails.at(-1) ?? -1; ; i = previous[i]!) {
        if (i >= 0) result[i] = keys[i]!
        const low = keys[i] ?? null, high = keys[end] ?? null
        let gap: IndexKey[]
        if (live && end > i + 1) {
            // Keep any live keys that fit between accepted anchors. The SDK
            // remembers them in Undo records for unrelated native strokes.
            const current = live.slice(i + 1, end)
                .map(index => (!low || low < index) && (!high || index < high) ? index : undefined)
            const middle = siblingIndices([...(low ? [low] : []), ...current, ...(high ? [high] : [])])
            gap = middle.slice(low ? 1 : 0, high ? -1 : undefined)
        } else {
            gap = intervalKeys(low, high, end - i - 1)
        }
        for (let j = 0; j < gap.length; j++) result[i + 1 + j] = gap[j]!
        if (i < 0) break
        end = i
    }
    return result
}

type Entry = Pick<TLShape, 'id' | 'type' | 'parentId' | 'index'>

/** A group's first visible descendant determines its slot in its parent.
 * Empty and browser-only siblings retain their relative positions. */
export function displayStack(
    shapes: Entry[], ordered: Iterable<TLShapeId>, preferred: ReadonlyMap<TLShapeId, IndexKey>,
) {
    const byId = new Map(shapes.map(shape => [shape.id, shape]))
    const rank = new Map<TLShapeId, number>()
    for (const id of ordered) {
        let shape = byId.get(id)
        while (shape && !rank.has(shape.id)) {
            rank.set(shape.id, rank.size)
            shape = byId.get(shape.parentId as TLShapeId)
        }
    }
    const children = new Map<TLParentId, Entry[]>()
    for (const shape of shapes) {
        const rows = children.get(shape.parentId)
        if (rows) rows.push(shape)
        else children.set(shape.parentId, [shape])
    }
    const updates: Pick<Entry, 'id' | 'type' | 'index'>[] = []
    for (const rows of children.values()) {
        const painted = rows.filter(row => rank.has(row.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
        let sorted = painted
        let indices = siblingIndices(painted.map(row => preferred.get(row.id)), painted.map(row => row.index))
        if (painted.length !== rows.length) {
            // Resolve the native stack first. Using a loose stroke's old SDK
            // index can move an unpainted shape again on the next replay.
            const native = new Map(painted.map((row, i) => [row.id, indices[i]!]))
            const occupied = new Set(indices)
            const key = (row: Entry) => native.get(row.id) ?? preferred.get(row.id)
            sorted = rows.sort((a, b) => {
                if (a.type === 'device-text' || b.type === 'device-text') return a.type === b.type ? 0 : a.type === 'device-text' ? -1 : 1
                const aKey = key(a), bKey = key(b)
                const left = aKey ?? a.index, right = bKey ?? b.index
                if (left !== right) return left < right ? -1 : 1
                // An unbound row must stay after a tie once it gets a fresh index.
                if (aKey && !bKey) return -1
                if (bKey && !aKey) return 1
                return a.id < b.id ? -1 : 1
            })
            // A stored browser-only index can collide with a native one.
            // Preserve the native key and fill the gap on the chosen side.
            const anchors = sorted.map(row => {
                const index = preferred.get(row.id)
                return native.get(row.id) ?? (index && !occupied.has(index) ? index : undefined)
            })
            indices = siblingIndices(anchors, sorted.map(row => row.index))
        }
        for (const [i, row] of sorted.entries()) {
            const index = indices[i]!
            if (index !== row.index) updates.push({ id: row.id, type: row.type, index })
        }
    }
    return updates
}

/**
 * A native layer is one paint interval. An SDK group is another. Their
 * intervals must be nested, disjoint, or meet on a common boundary layer.
 * At that boundary lower-only siblings precede the mixed group, upper-only
 * siblings follow it. Preserve the SDK order everywhere there is a choice.
 *
 * Input is the SDK's preorder. On a conflicting layer span the caller must
 * not silently split the group or transfer any children between layers.
 */
export function layerOrder(
    shapes: Entry[], layers: ReadonlyMap<TLShapeId, number>, changed: ReadonlySet<TLShapeId>, checkOnly = false,
) {
    type Span = { row: Entry; low: number; high: number; moving: boolean }
    const spans = new Map<TLShapeId, Span>()
    const children = new Map<TLParentId, Span[]>()
    for (const row of shapes) {
        const n = row.type === 'device-text' ? -1 : row.type === 'group' ? undefined : layers.get(row.id)
        const item = { row, low: n ?? Infinity, high: n ?? -Infinity, moving: changed.has(row.id) }
        spans.set(row.id, item)
        const rows = children.get(row.parentId)
        if (rows) rows.push(item)
        else children.set(row.parentId, [item])
    }
    for (let i = shapes.length - 1; i >= 0; i--) {
        const row = shapes[i]!
        const parent = spans.get(row.parentId as TLShapeId)
        if (!parent || parent.row.type !== 'group') continue
        const child = spans.get(row.id)!
        parent.low = Math.min(parent.low, child.low)
        parent.high = Math.max(parent.high, child.high)
        parent.moving ||= child.moving
    }
    const updates: Pick<Entry, 'id' | 'type' | 'index'>[] = []
    const conflicts = new Set<TLParentId>()
    for (const [parentId, rows] of children) {
        if (rows.length < 2 || !rows.some(span => span.moving)) continue
        if (rows.some(span => !Number.isFinite(span.low))) continue
        if (rows.every((span, i) => !i || rows[i - 1]!.high <= span.low)) continue
        rows.sort((a, b) => a.low - b.low || a.high - b.high)
        // A previously accepted split must not prevent an unrelated edit.
        let high = -Infinity, movingHigh = -Infinity, split = false
        for (const row of rows) {
            if (row.low < high) split = true
            if (row.low < (row.moving ? high : movingHigh)) conflicts.add(parentId)
            high = Math.max(high, row.high)
            if (row.moving) movingHigh = Math.max(movingHigh, row.high)
        }
        if (split) continue
        if (checkOnly) continue
        // Only the changed rows may cross an existing sibling. If even the
        // untouched rows would have to move, leave this received stack alone.
        const fixed = rows.filter(span => !span.moving)
        if (fixed.some((s, i) => i > 0 && fixed[i - 1]!.row.index >= s.row.index)) continue
        for (let start = 0; start < rows.length;) {
            if (!rows[start]!.moving) {
                start++
                continue
            }
            let end = start + 1
            while (rows[end]?.moving) end++
            const below = rows[start - 1]?.row.index
            const above = rows[end]?.row.index
            const keys = getIndicesBetween(below, above, end - start)
            for (let i = start; i < end; i++) {
                const { id, type } = rows[i]!.row
                updates.push({ id, type, index: keys[i - start]! })
            }
            start = end
        }
    }
    return { updates, conflicts }
}

import { describe, expect, test } from 'bun:test'
import { compareVersion, currentObjectVersion } from '../src/ops'
import type { OverlayShape } from '../src/types'
import { RmDocument } from '@weft/rm-format'
import { applyOps } from '../src/apply-ops'
import type { OpVersion, OverlayDocument } from '../src/types'

const AUTHOR = 'c8050a7c-0000-4000-a000-000000000001'

function upsert(shapeId: string, version: OpVersion, tag = version.ts): OverlayShape {
    return { shapeId, version, kind: 'draw-native', props: { tag }, x: 0, y: 0, rotation: 0,
        rendered: [], state: 'live', renderRevision: 'rev-' + shapeId + '-' + tag }
}

test('batch indexing rejects a corrupt duplicate ID instead of dropping one shape', () => {
    const a = upsert('shape:a', { ts: 1, actor: 'a' })
    const other = upsert('shape:a', { ts: 2, actor: 'b' })
    const overlay = { shapes: [a, other] }
    const before = structuredClone(overlay)
    expect(() => applyOps(RmDocument.empty(AUTHOR), overlay, [
        { type: 'set-opacity', shapeId: 'shape:a', opacity: 0.5, version: { ts: 3, actor: 'b' } },
        { type: 'remove-shape', shapeId: 'shape:missing', version: { ts: 4, actor: 'b' } },
    ], { authorUuid: AUTHOR })).toThrow('Duplicate canvas shape')
    expect(overlay).toEqual(before)
})

test('one missing delete cannot splice out the last live shape', () => {
    const doc = RmDocument.empty(AUTHOR)
    const live = upsert('shape:a', { ts: 1, actor: 'a' })
    const overlay: OverlayDocument = { shapes: [live] }
    const version = { ts: 3, actor: 'a' }
    applyOps(doc, overlay, [{ type: 'remove-shape', shapeId: 'shape:b', version }], { authorUuid: AUTHOR })
    expect(overlay.shapes).toEqual([live])
    expect(overlay.tombstones?.['shape:b']).toEqual(version)
})

function del(id: string, version: OpVersion) {
    return { id, version }
}

function replay(edits: (OverlayShape | ReturnType<typeof del>)[]): OverlayDocument {
    const overlay: OverlayDocument = { shapes: [] }
    const doc = RmDocument.empty(AUTHOR)
    for (const edit of edits) {
        applyOps(doc, overlay, ['id' in edit
            ? { type: 'remove-shape', shapeId: edit.id, version: edit.version }
            : { type: 'upsert-shape', shape: edit, parts: [] }], { authorUuid: AUTHOR })
    }
    return overlay
}

/** Every permutation of a small array (for the order-independence proofs). */
function permutations<T>(items: T[]): T[][] {
    if (items.length <= 1) return [items]
    const out: T[][] = []
    for (let i = 0; i < items.length; i++) {
        const rest = [...items.slice(0, i), ...items.slice(i + 1)]
        for (const p of permutations(rest)) out.push([items[i]!, ...p])
    }
    return out
}

describe('compareVersion (D7 total order)', () => {
    test('higher ts wins; equal ts -> higher actor; equal -> 0', () => {
        expect(compareVersion({ ts: 2, actor: 'a' }, { ts: 1, actor: 'z' })).toBeGreaterThan(0)
        expect(compareVersion({ ts: 1, actor: 'z' }, { ts: 2, actor: 'a' })).toBeLessThan(0)
        expect(compareVersion({ ts: 5, actor: 'b' }, { ts: 5, actor: 'a' })).toBeGreaterThan(0)
        expect(compareVersion({ ts: 5, actor: 'a' }, { ts: 5, actor: 'b' })).toBeLessThan(0)
        expect(compareVersion({ ts: 5, actor: 'a' }, { ts: 5, actor: 'a' })).toBe(0)
    })
})

describe('deterministic convergence of concurrent same-id upserts', () => {
    test('higher ts wins regardless of apply order', () => {
        const lo = upsert('shape:x', { ts: 100, actor: 'client-A' })
        const hi = upsert('shape:x', { ts: 200, actor: 'client-B' })
        for (const perm of permutations([lo, hi])) {
            const overlay = replay(perm)
            expect(overlay.shapes).toHaveLength(1)
            expect(overlay.shapes[0]!.version).toEqual({ ts: 200, actor: 'client-B' })
            expect((overlay.shapes[0]!.props as { tag: number }).tag).toBe(200)
        }
    })

    test('equal ts -> higher actor string wins regardless of apply order', () => {
        const a = upsert('shape:x', { ts: 500, actor: 'client-A' }, 1)
        const b = upsert('shape:x', { ts: 500, actor: 'client-B' }, 2)
        for (const perm of permutations([a, b])) {
            const overlay = replay(perm)
            expect(overlay.shapes).toHaveLength(1)
            expect(overlay.shapes[0]!.version).toEqual({ ts: 500, actor: 'client-B' })
            expect((overlay.shapes[0]!.props as { tag: number }).tag).toBe(2)
        }
    })

    test('a shuffled batch of many same-id edits converges to the single max', () => {
        const edits = [
            upsert('shape:x', { ts: 10, actor: 'a' }),
            upsert('shape:x', { ts: 30, actor: 'a' }),
            upsert('shape:x', { ts: 20, actor: 'b' }),
            upsert('shape:x', { ts: 30, actor: 'b' }), // ties ts=30, actor b wins
            upsert('shape:x', { ts: 5, actor: 'z' }),
        ]
        const canonical = replay(edits)
        for (const perm of permutations(edits)) {
            expect(replay(perm)).toEqual(canonical)
        }
        expect(canonical.shapes).toHaveLength(1)
        expect(canonical.shapes[0]!.version).toEqual({ ts: 30, actor: 'b' })
    })

    test('an identical legacy projection from a different writer owns both fields', () => {
        const first = upsert('shape:x', { ts: 1, actor: 'a' }, 1)
        const second = upsert('shape:x', { ts: 2, actor: 'b' }, 1)
        for (const order of permutations([first, second])) {
            expect(replay(order).shapes).toEqual([second])
        }
    })

    test('a fork returning to the same projection keeps the writers declared by its editor', () => {
        const first = upsert('shape:x', { ts: 1, actor: 'a' }, 1)
        const changed = upsert('shape:x', { ts: 2, actor: 'a' }, 2)
        const concurrent = upsert('shape:x', { ts: 3, actor: 'b' }, 1)
        const restored = upsert('shape:x', { ts: 4, actor: 'a' }, 1)
        restored.propsVersion = restored.version
        restored.poseVersion = first.version
        for (const order of permutations([first, changed, concurrent, restored])) {
            expect(replay(order).shapes).toEqual([restored])
        }
    })

    test('different ids never conflict (union-by-id)', () => {
        const ops = [
            upsert('shape:a', { ts: 1, actor: 'a' }),
            upsert('shape:b', { ts: 1, actor: 'b' }),
            upsert('shape:c', { ts: 999, actor: 'a' }),
        ]
        for (const perm of permutations(ops)) {
            const overlay = replay(perm)
            expect(overlay.shapes.map((s) => s.shapeId).sort()).toEqual([
                'shape:a',
                'shape:b',
                'shape:c',
            ])
        }
    })
})

describe('delete vs upsert LWW (versioned tombstone)', () => {
    test('recreating the same projection survives a late delete of the original', () => {
        const first = upsert('shape:x', { ts: 1, actor: 'a' }, 1)
        const remove = del('shape:x', { ts: 2, actor: 'a' })
        const recreated = upsert('shape:x', { ts: 3, actor: 'a' }, 1)
        recreated.propsVersion = recreated.poseVersion = recreated.version
        for (const order of permutations([first, remove, recreated])) {
            expect(replay(order).shapes).toEqual([recreated])
        }
    })

    test('a stale upsert after a delete does NOT resurrect', () => {
        const create = upsert('shape:x', { ts: 100, actor: 'a' })
        const remove = del('shape:x', { ts: 200, actor: 'a' })
        const stale = upsert('shape:x', { ts: 150, actor: 'a' }) // < delete's ts

        expect(replay([create, remove, stale]).shapes).toEqual([])
        // any order: the delete's version dominates the stale upsert
        for (const perm of permutations([create, remove, stale])) {
            const overlay = replay(perm)
            expect(overlay.shapes).toEqual([])
            expect(currentObjectVersion(overlay, 'shape:x')).toEqual({ ts: 200, actor: 'a' })
        }
    })

    test('a newer upsert after a delete re-creates the object', () => {
        const create = upsert('shape:x', { ts: 100, actor: 'a' })
        const remove = del('shape:x', { ts: 200, actor: 'a' })
        const recreate = upsert('shape:x', { ts: 300, actor: 'a' }) // > delete's ts

        for (const perm of permutations([create, remove, recreate])) {
            const overlay = replay(perm)
            expect(overlay.shapes).toHaveLength(1)
            expect(overlay.shapes[0]!.version).toEqual({ ts: 300, actor: 'a' })
            // Keep the delete boundary for late opacity writes.
            expect(overlay.tombstones?.['shape:x']).toEqual(remove.version)
        }
    })

    test('a stale delete cannot remove a newer live shape', () => {
        const staleDelete = del('shape:x', { ts: 100, actor: 'a' })
        const newer = upsert('shape:x', { ts: 200, actor: 'a' })
        for (const perm of permutations([staleDelete, newer])) {
            const overlay = replay(perm)
            expect(overlay.shapes).toHaveLength(1)
            expect(overlay.shapes[0]!.version).toEqual({ ts: 200, actor: 'a' })
        }
    })
})

test('legacy upserts preserve a known opacity only for a continuing shape', () => {
    const id = 'shape:x'
    const faint = { ...upsert(id, { ts: 1, actor: 'new' }), opacity: 0.25 }
    const legacy = upsert(id, { ts: 2, actor: 'old' })
    const overlay = replay([faint, legacy, upsert('shape:other', { ts: 3, actor: 'old' })])
    expect(overlay.shapes.map(shape => shape.opacity)).toEqual([0.25, undefined])
    expect(replay([legacy, faint]).shapes[0]?.opacity).toBe(0.25)
    const opaque = { ...upsert(id, { ts: 4, actor: 'new' }), opacity: 1 }
    expect(replay([faint, legacy, opaque]).shapes[0]?.opacity).toBe(1)
    const deleted = del(id, { ts: 2, actor: 'old' })
    const recreated = upsert(id, { ts: 3, actor: 'old' })
    expect(replay([faint, deleted, recreated]).shapes[0]?.opacity).toBeUndefined()
    expect(replay([faint, { ...legacy, opacity: 2 }]).shapes[0]?.opacity).toBe(0.25)
    expect(replay([faint, { ...legacy, opacity: 0 }]).shapes[0]?.opacity).toBe(0)
})

test('legacy updates leave the newest explicit opacity writer in control in every order', () => {
    const id = 'shape:x'
    const faint = { ...upsert(id, { ts: 1, actor: 'a' }), opacity: 0.25 }
    const reset = { ...upsert(id, { ts: 2, actor: 'b' }), opacity: 1 }
    const legacy = upsert(id, { ts: 3, actor: 'old' })
    expect(replay([legacy, faint]).shapes[0]?.opacity).toBe(0.25)
    for (const order of permutations([faint, reset, legacy])) {
        const shape = replay(order).shapes[0]!
        expect(shape.version).toEqual(legacy.version)
        expect(shape.opacity).toBe(1)
    }
})

test('a recreated shape inherits neither opacity nor order from before deletion', () => {
    const id = 'shape:x'
    const faint = { ...upsert(id, { ts: 1, actor: 'a' }), opacity: 0.25 }
    const remove = del(id, { ts: 2, actor: 'a' })
    const recreated = upsert(id, { ts: 3, actor: 'old' })
    for (const order of permutations([faint, remove, recreated])) {
        const result = replay(order)
        expect(result.shapes[0]?.opacity).toBeUndefined()
        applyOps(RmDocument.empty(AUTHOR), result, [{
            type: 'set-browser-index', shapeId: id, index: 'a4', version: faint.version,
        }], { authorUuid: AUTHOR })
        expect(result.shapes[0]?.browserIndex).toBeUndefined()
    }
})

test('a rebased local opacity edit ships its original clock without minting native ink', () => {
    const id = 'shape:x'
    const initial = { ...upsert(id, { ts: 1, actor: 'a' }), opacity: 0.25 }
    const legacy = upsert(id, { ts: 3, actor: 'old' })
    const overlay = replay([initial, legacy])
    const version = { ts: 2, actor: 'a' }
    const shape = overlay.shapes[0]!
    const { opacityVersion: _carried, ...withoutClock } = shape
    const native = RmDocument.empty(AUTHOR)
    const before = native.serialize()
    applyOps(native, overlay, [{
        type: 'upsert-shape', shape: { ...withoutClock, opacity: 1, version }, parts: [],
    }], { authorUuid: AUTHOR })
    expect(overlay.shapes[0]).toMatchObject({ version: legacy.version, opacity: 1, opacityVersion: version })
    expect(native.serialize()).toEqual(before)
})

test('a same-value explicit reset fences late opacity while an identical projection remains a no-op', () => {
    const id = 'shape:x'
    const initial = { ...upsert(id, { ts: 1, actor: 'a' }), opacity: 1 }
    const late = { ...upsert(id, { ts: 2, actor: 'b' }), opacity: 0.25 }
    const overlay = replay([initial])
    const { opacity: _opacity, ...shape } = overlay.shapes[0]!
    const version = { ts: 3, actor: 'a' }
    const doc = RmDocument.empty(AUTHOR)
    const before = doc.serialize()
    const project = (opacity?: number) => applyOps(doc, overlay, [{
        type: 'upsert-shape', shape: { ...shape, version, ...(opacity !== undefined && { opacity }) }, parts: [],
    }], { authorUuid: AUTHOR })

    project()
    expect(overlay.shapes[0]?.version).toEqual(initial.version)
    project(1)
    expect(overlay.shapes[0]?.version).toEqual(version)
    applyOps(doc, overlay, [{ type: 'upsert-shape', shape: late, parts: [] }], { authorUuid: AUTHOR })
    expect(overlay.shapes[0]?.opacity).toBe(1)
    expect(doc.serialize()).toEqual(before)
    const after = structuredClone(overlay)
    project(1)
    expect(overlay).toEqual(after)
})

test('a many-path paste does not rescan the old overlay for each new path', () => {
    let reads = 0
    const version = { ts: 1, actor: 'a' }
    const ids = Array.from({ length: 96 }, (_, i) => 'shape:' + i)
    const overlay: OverlayDocument = { shapes: ids.map(id => ({
        ...upsert(id, version), get shapeId() { reads++; return id },
    })) }
    const pasted = ids.map(id => id + '-copy')
    applyOps(RmDocument.empty(AUTHOR), overlay, pasted.map(id => ({
        type: 'upsert-shape', shape: upsert(id, version), parts: [],
    })), { authorUuid: AUTHOR })
    expect(reads).toBeLessThan(ids.length * 5)
    expect(overlay.shapes.map(s => s.shapeId)).toEqual([...ids, ...pasted])
})

test('one edit sees earlier replacements, removals and recreations in order', () => {
    const put = (id: string, ts: number) => ({
        type: 'upsert-shape' as const, shape: upsert(id, { ts, actor: 'a' }), parts: [],
    })
    const ops = [
        put('shape:a', 1), put('shape:b', 1), put('shape:a', 2),
        { type: 'set-opacity' as const, shapeId: 'shape:b', opacity: 0.5, version: { ts: 2, actor: 'a' } },
        { type: 'remove-shape' as const, shapeId: 'shape:a', version: { ts: 4, actor: 'b' } },
        put('shape:a', 3), put('shape:c', 1), put('shape:a', 5), put('shape:b', 3),
    ]
    const doc = RmDocument.empty(AUTHOR)
    const sequential: OverlayDocument = { shapes: [] }, together: OverlayDocument = { shapes: [] }
    const samePage = RmDocument.parse(doc.serialize())
    for (const op of ops) applyOps(doc, sequential, [op], { authorUuid: AUTHOR })
    applyOps(samePage, together, ops, { authorUuid: AUTHOR })
    expect(together.shapes.map(s => s.shapeId)).toEqual(['shape:b', 'shape:c', 'shape:a'])
    expect(together).toEqual(sequential)
    expect(samePage.serialize()).toEqual(doc.serialize())
})

test('changing opacity does not copy every other shape on the page', () => {
    const version = { ts: 1, actor: 'a' }
    const overlay: OverlayDocument = { shapes: [upsert('shape:a', version), upsert('shape:b', version)] }
    let reads = 0
    const other = overlay.shapes[1]
    Object.defineProperty(overlay.shapes, 1, { get() { reads++; return other } })
    applyOps(RmDocument.empty(AUTHOR), overlay, [{
        type: 'set-opacity', shapeId: 'shape:a', opacity: 0.5, version: { ts: 2, actor: 'a' },
    }], { authorUuid: AUTHOR })
    expect(reads).toBe(0)
    expect(overlay.shapes[0]!.opacity).toBe(0.5)
    expect(overlay.shapes[1]).toBe(other)
})

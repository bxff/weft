import { expect, test } from 'bun:test'
import type { IndexKey, TLParentId, TLShape, TLShapeId } from 'tldraw'
import { type OverlayShape, itemRefKey } from '@weft/sync-engine'
import { canvasGroups, displayStack, siblingIndices, validIndex } from './canvas-order'

const key = (s: string) => s as IndexKey
const id = (name: string) => ('shape:' + name) as TLShapeId
const page = 'page:example' as TLParentId

test('display keys remain valid in extreme fractional intervals, regardless of random SDK insertions', () => {
    for (const [a, b] of [['a1', 'a10V'], ['a1V', 'a1V000001'], ['Zz', 'a0'],
        ['A' + '0'.repeat(25) + '1', 'B' + '0'.repeat(25)]]) {
        const input = [undefined, key(a!), ...Array<undefined>(105).fill(undefined), key(b!), undefined]
        const keys = siblingIndices(input)
        expect(keys).toEqual(siblingIndices(input))
        expect(keys.every(validIndex)).toBe(true)
        expect(keys.every((v, i) => !i || v > keys[i - 1]!)).toBe(true)
        expect(keys[1]).toBe(key(a!))
        expect(keys.at(-2)).toBe(key(b!))
    }
})

test('a loose native sibling keeps its existing undo key when the order admits it', () => {
    const keys = ['a1', 'a1V', 'a2', 'a2V', 'a3'].map(key)
    expect(siblingIndices([keys[0], undefined, keys[2], undefined, keys[4]], keys)).toEqual(keys)
    const fixed = siblingIndices([keys[0], keys[0], keys[2], undefined, keys[4]], keys)
    expect(fixed).toEqual(keys)
})

test('native order breaks same-gap ties inside a group and dictates its outer slot in either delivery order', () => {
    const row = (name: string, index: string, type: TLShape['type'] = 'geo', parentId = page) =>
        ({ id: id(name), type, parentId, index: key(index) })
    const group = id('g')
    const records = [row('red', 'a6'), row('g', 'a1', 'group'),
        row('a', 'a1', 'geo', group), row('z', 'a1', 'geo', group), row('blue', 'a4'),
        row('loose', 'a0', 'draw'), row('column', 'a8', 'device-text')]
    const accepted = new Map(records.filter(s => s.type !== 'draw' && s.type !== 'device-text').map(s => [s.id, s.index]))
    const sequence = ['blue', 'z', 'a', 'loose', 'red'].map(id)
    const read = (input: typeof records) => {
        const updates = displayStack(input, sequence, accepted)
        const visible = input.map(s => ({ ...s, ...updates.find(u => u.id === s.id) }))
        const children = (parent: TLParentId) => visible.filter(r => r.parentId === parent)
            .sort((a, b) => a.index < b.index ? -1 : 1).map(v => v.id)
        expect(children(page)).toEqual(['column', 'blue', 'g', 'loose', 'red'].map(id))
        expect(children(group)).toEqual(['z', 'a'].map(id))
        expect(displayStack(visible, sequence, accepted)).toEqual([])
        return visible.sort((a, b) => a.id < b.id ? -1 : 1)
    }
    expect(read(records)).toEqual(read(records.slice().reverse()))
})

test('a missing or conflicting group cannot claim loose ink, and a cycle cannot hide any child', () => {
    const ref = { authorUuid: '11111111-1111-4111-8111-111111111111', clock: 13 }
    const child = { shapeId: id('native'), item: ref, index: 'a2' }
    const record = (name: string, parent?: string, group = false): OverlayShape => ({
        shapeId: id(name), x: 0, y: 0, rotation: 0, kind: group ? 'group' : 'geo',
        props: {}, version: { ts: 1, actor: 'web' }, renderRevision: '', state: 'live', rendered: [],
        ...(parent && { parentId: id(parent) }), ...(group && { inkChildren: [child] }),
    })
    const live = new Set([itemRefKey(ref)])
    const parent = record('g', undefined, true)
    const member = record('a', 'g')
    expect(canvasGroups([parent, member], live).ink.size).toBe(1)
    expect(canvasGroups([parent, member], new Set()).groups.size).toBe(0)
    const conflict = canvasGroups([parent, member, record('q', undefined, true), record('b', 'q')], live)
    expect(conflict.groups.size).toBe(0)
    expect(conflict.ink.size).toBe(0)
    const cycle = canvasGroups([record('g', 'q', true), record('q', 'g', true), member, record('b', 'q')], live)
    expect(cycle.groups.size).toBe(0)
})

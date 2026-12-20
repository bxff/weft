import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RmDocument } from '@weft/rm-format'
import { hasLayer, layerIdToRef, layerRefToId } from '../src/apply-ops'
import { layerKey, RefResolver, SYSTEM_AUTHOR } from '../src/refs'

const page = (name: string) =>
    RmDocument.parse(readFileSync(join(import.meta.dir, '../../../fixtures', name + '.rm')))

test('layer references distinguish the system slot, retired membership and unresolved owners', () => {
    const bridge = page('ferrari-bridge-real-page')
    const system = bridge.layers()[0]!.nodeId
    const ref = layerIdToRef(bridge, system)
    expect(ref.authorUuid).toBeNull()
    const alias = { ...ref, authorUuid: SYSTEM_AUTHOR }
    expect(layerKey(alias)).toBe(layerKey(ref))
    expect(layerRefToId(bridge, alias)).toEqual(system)

    // A group owner on mako has a different slot on ferrari and no slot on bridge.
    const mako = page('mako-p1')
    const ferrari = page('ferrari-poc-append-history')
    const group = mako.blocks.find(b => b.type === 'sceneGroupItem' && b.nodeId?.part1)
    if (group?.type !== 'sceneGroupItem' || !group.nodeId) throw Error('Missing authored group')
    const owner = layerIdToRef(mako, group.nodeId)
    const moved = new RefResolver(ferrari).toLayerId(owner)!
    expect(moved.part1).not.toBe(group.nodeId.part1)
    expect(layerIdToRef(ferrari, moved)).toEqual(owner)
    expect(layerRefToId(ferrari, owner)).toBeNull()
    expect(hasLayer(bridge, owner)).toBe(false)
    expect(() => layerRefToId(bridge, owner)).toThrow('author')
    expect(() => layerIdToRef(bridge, moved)).toThrow('author')

    // Looking up both source registrations together must never choose the first.
    const both = new RefResolver({ authorTable: () => new Map([
        [group.nodeId!.part1, mako.authorTable().get(group.nodeId!.part1)!],
        [moved.part1, ferrari.authorTable().get(moved.part1)!],
    ]) })
    expect(both.toLayerId(owner)).toBeNull()
    expect(both.toLayerRef(group.nodeId)).toBeNull()
    expect(both.toLayerRef(moved)).toBeNull()
})

test('a photo move link needs a known author and no unrecognized trailing fields', () => {
    const mako = new RefResolver(page('mako-p1'))
    const bridge = new RefResolver(page('ferrari-bridge-real-page'))
    // The inner field 5 from the native moved-photo control. Slot 2 is
    // registered on mako, but the original placement need no longer exist.
    const moved = Uint8Array.of(0x5f, 2, 15)
    expect(mako.knownImageLink(moved)).toBe(true)
    expect(bridge.knownImageLink(moved)).toBe(false)
    expect(bridge.knownImageLink(Uint8Array.of(0x5f, 0, 0))).toBe(true)
    expect(mako.knownImageLink(Uint8Array.of(...moved, 0x6c, 1))).toBe(false)
    expect(() => mako.knownImageLink(Uint8Array.of(0x5f, 1))).toThrow()
})

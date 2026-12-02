import { expect, test } from 'bun:test'
import type { TLShape } from 'tldraw'
import { MemoryStorage } from '@weft/sync-engine'
import { LabelDrafts, type LabelDraftState } from './label-drafts'

const shape = (id: string, text: string) => ({ id, props: { text } }) as unknown as TLShape
const decode = (bytes: Uint8Array | null) => JSON.parse(new TextDecoder().decode(bytes!))

test('failed persistence leaves both earlier and latest labels available to their owner', async () => {
    const storage = new MemoryStorage()
    let current = true
    const states: LabelDraftState[] = []
    const drafts = new LabelDrafts(storage, 'page/', 'writer', () => current, state => states.push(state))
    drafts.capture(shape('first', 'durable'), 'one')
    await drafts.download()
    const firstVersion = shape('second', 'before')
    drafts.capture(firstVersion, 'two')
    await drafts.download()
    const previous = drafts.active('second')
    storage.set = async () => { throw new Error('No space') }
    const latest = shape('second', 'latest')
    drafts.capture(latest, 'later baseline')
    drafts.confirmed('second', previous)
    expect(decode(await drafts.download()).drafts).toEqual([
        { shape: shape('first', 'durable'), baseline: 'one' }, { shape: latest, baseline: 'two' },
    ])
    expect(states.at(-1)).toBe('failed')
    current = false
    expect(await drafts.download()).toBeNull()
})

test('a draft update stays pending until the last write commits', async () => {
    const storage = new MemoryStorage()
    const write = storage.set.bind(storage)
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let writes = 0
    storage.set = async (key, bytes) => {
        const index = writes++
        started[index]!.resolve()
        await gates[index]!.promise
        await write(key, bytes)
    }
    const states: LabelDraftState[] = []
    const drafts = new LabelDrafts(storage, 'page/', 'writer', () => true, state => states.push(state))
    drafts.capture(shape('x', 'first'), 'original')
    await started[0]!.promise
    const last = shape('x', 'last')
    drafts.capture(last, 'other')
    gates[0]!.resolve()
    await started[1]!.promise
    expect(states).not.toContain('saved')
    gates[1]!.resolve()
    expect(decode(await drafts.download()).drafts).toEqual([{ shape: last, baseline: 'original' }])
    expect(states.at(-1)).toBe('saved')
    drafts.confirmed('x', drafts.active('x'))
    expect(await drafts.download()).toBeNull()
    expect(states.at(-1)).toBe('none')
})

test('the exact confirmed predecessor advances a newer draft without losing its bytes', async () => {
    const storage = new MemoryStorage()
    const drafts = new LabelDrafts(storage, 'page/', 'writer', () => true, () => {})
    drafts.capture(shape('x', 'initial'), 'unprojected')
    const predecessor = drafts.active('x')!
    const latest = shape('x', 'newer')
    drafts.capture(shape('x', 'intermediate'), 'unprojected')
    drafts.capture(latest, 'own projection')
    expect(drafts.rebaseAfterConfirmed('x', predecessor, 'own projection')).toBe(true)
    drafts.confirmed('x', predecessor)
    expect(decode(await drafts.download()).drafts).toEqual([{ shape: latest, baseline: 'own projection' }])
    drafts.confirmed('x', drafts.active('x'))
    expect(await drafts.download()).toBeNull()
})

test('an intervening peer baseline keeps the newer draft on its original guard', async () => {
    const drafts = new LabelDrafts(new MemoryStorage(), 'page/', 'writer', () => true, () => {})
    drafts.capture(shape('x', 'initial'), 'unprojected')
    const predecessor = drafts.active('x')!
    drafts.capture(shape('x', 'while applying'), 'peer projection')
    const latest = shape('x', 'newer')
    drafts.capture(latest, 'own projection')
    expect(drafts.rebaseAfterConfirmed('x', predecessor, 'own projection')).toBe(false)
    expect(decode(await drafts.download()).drafts).toEqual([{ shape: latest, baseline: 'unprojected' }])
})

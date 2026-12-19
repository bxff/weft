/**
 * Public, synthetic compatibility corpus. The SHA-256 input is one line of
 * visible labels per case, followed by LF, in generator order. Goldens were
 * measured with the native scene and text insertion routines under ARM64
 * emulation. Replay by clock then raw mapped UUID resolves divergent native
 * deliveries deterministically. There are no device pages or binaries here.
 */
import { expect, test } from 'bun:test'
import { bytesToUuidLE, crdtId, END_MARKER, toposortItems, type CrdtSequenceItem } from '../src/index'

type Edit = [label: string, actor: string, position: number]
type Case = [base: string, ...branches: Edit[][]]

function* twoCopies(): Generator<Case> {
    for (const base of ['', 'l', 'lr']) {
        const n = base.length
        for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
            const a: Edit = ['a', 'A', i]
            const b: Edit = ['b', 'B', j]
            yield [base, [a], [b]]
            for (let k = 0; k <= n + 1; k++) {
                yield [base, [a, ['c', 'A', k]], [b]]
                yield [base, [a, ['c', 'C', k]], [b]]
                for (let h = 0; h <= n + 1; h++) {
                    yield [base, [a, ['c', 'A', k]], [b, ['d', 'B', h]]]
                    yield [base, [a, ['c', 'D', k]], [b, ['d', 'C', h]]]
                }
            }
        }
    }
}

function* threeCopies(): Generator<Case> {
    for (const base of ['', 'l', 'lr']) {
        const n = base.length
        for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) for (let k = 0; k <= n; k++) {
            const a: Edit = ['a', 'A', i]
            const b: Edit = ['b', 'B', j]
            const c: Edit = ['c', 'C', k]
            yield [base, [a], [b], [c]]
            for (const source of [a, b]) for (const actor of [source[1], 'D']) {
                for (let p = 0; p <= n + 1; p++) {
                    const d: Edit = ['d', actor, p]
                    yield source === a ? [base, [a, d], [b], [c]] : [base, [a], [b, d], [c]]
                }
            }
        }
    }
}

function digest(cases: Generator<Case>, reverse: boolean) {
    const slots = [1, 127, 128, 1024, 65535]
    if (reverse) slots.reverse()
    const actors = new Map([...'ABCDZ'].map((actor, i) => [actor, slots[i]!]))
    const authors = new Map([...actors].map(([actor, slot]) =>
        [slot, bytesToUuidLE(new Uint8Array(16).fill(actor.charCodeAt(0)))],
    ))
    const hash = new Bun.CryptoHasher('sha256')
    let count = 0
    for (const [base, ...branches] of cases) {
        const events: CrdtSequenceItem<string>[] = []
        const labels = new Map()
        const edit = (view: typeof events, [value, actor, position]: Edit) => {
            const itemId = crdtId(actors.get(actor)!, view.length + 1)
            const leftId = view[position - 1]?.itemId ?? END_MARKER
            const rightId = view[position]?.itemId ?? END_MARKER
            const event = { itemId, leftId, rightId, value, deletedLength: 0 }
            events.push(event)
            labels.set(itemId, value)
            view.splice(position, 0, event)
        }
        const prefix: typeof events = []
        for (const label of base) edit(prefix, [label, 'Z', prefix.length])
        for (const branch of branches) {
            const view = [...prefix]
            for (const operation of branch) edit(view, operation)
        }
        if (reverse) events.reverse()
        const order = toposortItems(events, authors, { rejectCycles: true })
        hash.update(order.map(id => labels.get(id)).join('') + '\n')
        count++
    }
    return [count, hash.digest('hex')]
}

for (const reversed of [false, true]) {
    test(`two-copy native 3.26 and 3.29 controls, reversed slots and rows = ${reversed}`, () => {
        expect(digest(twoCopies(), reversed)).toEqual([
            482, '25075293a45153079df1c725e2f19f67f888ddc64f66a6057ecb391d90d0f3ac',
        ])
    })

    test(`three-copy native 3.29 controls, reversed slots and rows = ${reversed}`, () => {
        expect(digest(threeCopies(), reversed)).toEqual([
            572, '163918a571622eaa98dac1f40fe9c4355c3e1b086fa3471fc8f93c423b25e317',
        ])
    })
}

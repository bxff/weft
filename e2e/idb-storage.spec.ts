import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import ts from 'typescript'

test.beforeEach(async ({ page }) => {
    await page.goto('/api/health')
    const source = readFileSync(new URL('../packages/sync-engine/src/storage.ts', import.meta.url), 'utf8')
    const bundle = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText
    await page.addScriptTag({ type: 'module', content: bundle + '\nObject.assign(window, { IdbStorage })' })
    await page.waitForFunction(() => 'IdbStorage' in window)
})

test('large backing buffers do not inflate persisted IndexedDB views', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { IdbStorage } = window as unknown as { IdbStorage: typeof import('../packages/sync-engine/src/storage').IdbStorage }
        const buffer = new Uint8Array(64 * 1024 * 1024)
        buffer.set([97, 10, 20, 30, 98], 73)
        const bytes = buffer.subarray(74, 77)
        const storage = new IdbStorage('weft-encrypted/test')
        await storage.commitSave({
            expected: [null, null], checkpoint: [['test/base', bytes], ['test/state', Uint8Array.of(43)]],
            writes: [['test/output', bytes]], mayWrite: () => true,
        })

        const reader = new IdbStorage('weft-encrypted/test')
        const [base, state] = await reader.getPair('test/base', 'test/state')
        const [output, input] = await reader.getPair('test/output', 'test/input')
        return {
            base: [...base!],
            output: [...output!],
            baseBacking: base!.buffer.byteLength,
            outputBacking: output!.buffer.byteLength,
            input,
            state: [...state!],
        }
    })
    expect(result).toEqual({
        base: [10, 20, 30], output: [10, 20, 30],
        baseBacking: 3, outputBacking: 3, input: null, state: [43],
    })
})

test('a sole pending save and its body come from the same bounded IndexedDB snapshot', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { IdbStorage } = window as unknown as { IdbStorage: typeof import('../packages/sync-engine/src/storage').IdbStorage }
        const storage = new IdbStorage('weft-encrypted/sole')
        const peer = new IdbStorage('weft-encrypted/sole')
        await storage.set('send/1', Uint8Array.of(1))
        await storage.set('send-elsewhere/1', Uint8Array.of(7))
        const read = async (only: string) => {
            const rows: unknown[] = []
            await storage.visit('send/', 'body/', (id, marker, body) => {
                rows.push([id, marker[0], body?.[0] ?? null])
            }, { only })
            return rows
        }
        const missing = await read('1')
        await storage.set('body/1', Uint8Array.of(2))
        const wrong = await read('2')
        const one = await read('1')
        const limits: (number | undefined)[] = [], keys: IDBValidKey[] = []
        const proto = IDBObjectStore.prototype
        const list = proto.getAllKeys, get = proto.get
        let replacing: Promise<unknown> | undefined
        let original: unknown[]
        await peer.get('send/1')
        try {
            proto.getAllKeys = function (range, count) {
                const request = list.call(this, range, count)
                replacing ??= peer.update([], () => ({
                    result: undefined,
                    writes: [['send/1', Uint8Array.of(4)], ['body/1', Uint8Array.of(5)]],
                }))
                return request
            }
            original = await read('1')
        } finally { proto.getAllKeys = list }
        await replacing
        const replaced = await read('1')
        await peer.update([], () => ({
            result: undefined,
            writes: Array.from({ length: 300 }, (_, i) => ['send/' + (i + 2), Uint8Array.of(3)] as const),
        }))
        try {
            proto.getAllKeys = function (range, count) {
                limits.push(count)
                return list.call(this, range, count)
            }
            proto.get = function (key) {
                if (!(key instanceof IDBKeyRange)) keys.push(key)
                return get.call(this, key)
            }
            const many = await read('1')
            return { missing, wrong, one, original, replaced, many, limits, keys }
        } finally {
            proto.getAllKeys = list
            proto.get = get
        }
    })
    expect(result).toEqual({
        missing: [['1', 1, null]], wrong: [], one: [['1', 1, 2]], many: [],
        original: [['1', 1, 2]], replaced: [['1', 4, 5]],
        limits: [2], keys: ['send/1', 'body/1'],
    })
})

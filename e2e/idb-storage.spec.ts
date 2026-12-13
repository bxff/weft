import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import ts from 'typescript'

test('large backing buffers do not inflate persisted IndexedDB views', async ({ page }) => {
    await page.goto('/api/health')
    const source = readFileSync(new URL('../packages/sync-engine/src/storage.ts', import.meta.url), 'utf8')
    const bundle = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText
    await page.addScriptTag({ type: 'module', content: bundle + '\nObject.assign(window, { IdbStorage })' })
    await page.waitForFunction(() => 'IdbStorage' in window)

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

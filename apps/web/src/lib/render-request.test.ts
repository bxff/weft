import { expect, test } from 'bun:test'
import { renderRequest } from './render-request'
import { paintPage } from './pdf-render'

test('a replaced preview stops after an already-started uncancellable read', async () => {
    let finish!: () => void
    const read = new Promise<void>(resolve => { finish = resolve })
    let painted = 0
    const access = new AbortController()
    const old = renderRequest(access.signal, async signal => {
        await read
        signal.throwIfAborted()
        painted++
        return 'old'
    })
    await Promise.resolve()
    old.cancel()
    const newer = renderRequest(access.signal, async () => 'new')
    finish()
    await expect(old.promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(painted).toBe(0)
    expect(await newer.promise).toBe('new')
    expect(access.signal.aborted).toBe(false)
})

test('an uncancellable render completion cannot publish after access closes', async () => {
    const access = new AbortController()
    let finish!: () => void
    const old = renderRequest(access.signal, async () => {
        await new Promise<void>(resolve => { finish = resolve })
        return 'old'
    })
    await Promise.resolve()
    access.abort()
    finish()
    await expect(old.promise).rejects.toMatchObject({ name: 'AbortError' })
})

test('an already cancelled PDF preview never touches its page or canvas', async () => {
    const neverPage = { getViewport() { throw Error('obsolete viewport') } }
    await expect(paintPage(neverPage as any, AbortSignal.abort(), true)).rejects.toMatchObject({ name: 'AbortError' })
})

import { NotebookPdf } from './pdf-render'

test('failure from a closed PDF does not destroy the replacement reader', async () => {
    const destroyed: string[] = []
    let rejectA!: (error: Error) => void
    let pageAStarted!: () => void
    const started = new Promise<void>(resolve => { pageAStarted = resolve })
    const a = { promise: Promise.resolve({ getPage: () => {
        pageAStarted()
        return new Promise((_resolve, reject) => { rejectA = reject })
    } }), destroy: async () => { destroyed.push('A') } }
    let resolveB!: () => void
    let pageBStarted!: () => void
    const startedB = new Promise<void>(resolve => { pageBStarted = resolve })
    const b = { promise: Promise.resolve({ getPage: () => {
        pageBStarted()
        return new Promise(resolve => { resolveB = () => resolve({}) })
    } }), destroy: async () => { destroyed.push('B') } }
    const tasks = [a, b]
    const paper = { data: 'page', w: 1, h: 1 }
    const pdf = new NotebookPdf(async () => tasks.shift()! as any, async () => paper)
    const access = new AbortController()
    const read = async () => new Uint8Array()
    const old = pdf.render('A', 0, read, access.signal, true)
    await started
    const next = pdf.render('B', 0, read, access.signal, true)
    await startedB
    rejectA(Error('closed'))
    await expect(old).rejects.toThrow()
    expect(destroyed).toEqual(['A'])
    resolveB()
    expect(await next).toEqual(paper)
    pdf.close()
    expect(destroyed).toEqual(['A', 'B'])
})

test('closing while a PDF opens also destroys the eventually returned task', async () => {
    let finish!: () => void
    let destroyed = false
    const pdf = new NotebookPdf(() => new Promise(resolve => {
        finish = () => resolve({ promise: Promise.resolve({}), destroy: async () => { destroyed = true } } as any)
    }), async () => { throw Error('obsolete paint') })
    const pending = pdf.render('A', 0, async () => new Uint8Array(), new AbortController().signal, true)
    pdf.close()
    finish()
    await expect(pending).rejects.toThrow()
    expect(destroyed).toBe(true)
})

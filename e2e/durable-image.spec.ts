import { expect, test } from '@playwright/test'
import { RmDocument } from '../packages/rm-format/src'
import { inkRm } from './device-blob'

const fixture = '/api/documents/88888888-8888-4888-a888-888888888888/pages/99999999-9999-4999-a999-999999999999/assets/ab1e0001-0000-4000-a000-0000000000ab.png'
const auth = { authorization: 'Bearer dev:e2e' }
test.use({ serviceWorkers: 'block' })

for (const fault of ['leave before first send', 'relay committed but reply lost'] as const) {
    test(`the browser syncs exactly one durable image: ${fault}`, async ({ page, context, request }) => {
        const doc = crypto.randomUUID(), sheet = crypto.randomUUID(), next = crypto.randomUUID()
        const here = `/app/${doc}/${sheet}`
        const api = `/api/documents/${doc}/pages/${sheet}`
        const paired = await request.post('/api/pair', { headers: auth, data: { label: 'durable image test' } })
        expect(paired.ok()).toBe(true)
        const headers = { 'x-device-token': (await paired.json()).token }
        expect((await request.put('/api/documents', { headers, data: { documents: [{
            id: doc, name: 'Durable image', type: 'notebook', parent: '',
            pages: [{ id: sheet }, { id: next }], createdTime: 1, lastModified: 1,
        }] } })).ok()).toBe(true)
        expect((await request.put(`${api}/rm`, { headers, data: Buffer.from(await inkRm(1)) })).ok()).toBe(true)
        const read = async () => {
            const res = await request.get(`${api}/rm`, { headers: auth })
            expect(res.ok()).toBe(true)
            const bytes = new Uint8Array(await res.body())
            const placements = RmDocument.parse(bytes).blocks.filter(
                block => block.type === 'sceneImageItem' && block.deletedLength === 0 && block.image,
            )
            return { count: placements.length, revision: res.headers()['x-rm-revision'] }
        }
        await context.addInitScript(() => {
            localStorage.setItem('weft-server-url', location.origin)
            localStorage.setItem('weft-dev-user', 'e2e')
            localStorage.setItem('weft-clerk-pk', '')
        })
        const attempts: { id?: string; bytes: string }[] = []
        let firstCommitted = false
        await page.route(`**${api}/snapshot*`, async route => {
            if (route.request().method() !== 'PUT') return route.continue()
            attempts.push({ id: route.request().headers()['x-weft-publication-id'], bytes: route.request().postDataBuffer()!.toString('base64') })
            if (fault !== 'relay committed but reply lost' || attempts.length !== 1) return route.continue()
            const response = await route.fetch()
            expect(response.ok()).toBe(true)
            firstCommitted = true
            return route.abort('connectionreset')
        })
        await page.goto(here)
        await expect(page.getByTestId('sync-status')).toHaveText('synced', { timeout: 15_000 })
        const old = await page.evaluateHandle(() => (window as any).__weftController)
        if (fault === 'leave before first send') {
            await old.evaluate(controller => {
                const session = controller.session
                const disk = session.storage
                const stage = disk.setStrict ? 'setStrict' : 'setPair'
                const original = disk[stage]
                let blocked = false
                disk[stage] = async function (...entries: unknown[]) {
                    // Baseline retires the queue first then writes a local base;
                    // the candidate atomically stages the exact write instead.
                    const isImage = stage === 'setStrict' ? (entries[1] as Uint8Array)[0] === 3 : (session.pendingCount === 0 &&
                        session.document.blocks.some((b: any) => b.type === 'sceneImageItem'))
                    await original.apply(this, entries)
                    if (!blocked && isImage) {
                        blocked = true
                        await new Promise<void>(resolve => {
                            ;(window as any).__releaseImageCommit = () => { disk[stage] = original; resolve() }
                        })
                    }
                }
            })
        }
        const dataTransfer = await page.evaluateHandle(async ({ fixture, auth }) => {
            const response = await fetch(fixture, { headers: auth })
            if (!response.ok) throw new Error('Image fixture unavailable')
            const dt = new DataTransfer()
            dt.items.add(new File([await response.blob()], 'drop.png', { type: 'image/png' }))
            return dt
        }, { fixture, auth })
        const canvas = await page.locator('.tl-canvas').boundingBox()
        expect(canvas).not.toBeNull()
        await page.dispatchEvent('.tl-canvas', 'drop', {
            dataTransfer, clientX: canvas!.x + canvas!.width / 2, clientY: canvas!.y + canvas!.height / 2,
        })
        let acceptedRevision: string | undefined
        if (fault === 'leave before first send') {
            await expect.poll(() => page.evaluate(() => !!(window as any).__releaseImageCommit)).toBe(true)
            expect((await read()).count).toBe(0)
            expect(attempts).toHaveLength(0)
            await page.getByRole('link', { name: '›' }).click()
            await expect(page).toHaveURL(new RegExp(`/app/${doc}/${next}$`))
            await expect.poll(() => old.evaluate(controller => controller.disposed)).toBe(true)
            await page.evaluate(() => (window as any).__releaseImageCommit())
            await page.getByRole('link', { name: '‹' }).click()
            await expect(page).toHaveURL(new RegExp(`${here}$`))
        } else {
            await expect.poll(() => firstCommitted).toBe(true)
            const remote = await read()
            expect(remote.count).toBe(1)
            acceptedRevision = remote.revision
            await page.reload()
        }
        await expect.poll(async () => (await read()).count).toBe(1)
        await expect(page.getByTestId('sync-status')).toHaveText('synced')
        await expect.poll(() => page.evaluate(() => (window as any).__weftEditor.getCurrentPageShapes()
            .filter((shape: { type: string }) => shape.type === 'image').length)).toBe(1)
        if (fault === 'relay committed but reply lost') {
            expect(attempts.length).toBeGreaterThanOrEqual(2)
            expect((await read()).revision).toBe(acceptedRevision)
        }
        expect(attempts[0]?.id).toBeTruthy()
        for (const attempt of attempts) expect(attempt).toEqual(attempts[0])
    })
}

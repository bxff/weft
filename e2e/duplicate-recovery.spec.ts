import { expect, test } from '@playwright/test'
import { RmDocument } from '../packages/rm-format/src/index'
import { decodeSnapshot, encodeSnapshot } from '../packages/sync-engine/src/snapshot'
import type { OverlayDocument } from '../packages/sync-engine/src/types'

test('library checks tablet duplicates and copies only a confirmed current source', async ({ page, request, baseURL }) => {
    const user = crypto.randomUUID()
    const headers = { authorization: 'Bearer dev:' + user }
    await page.addInitScript(user => {
        localStorage.setItem('weft-clerk-pk', '')
        localStorage.setItem('weft-dev-user', user)
        localStorage.setItem('weft-server-url', location.origin)
    }, user)

    const docs = ['Original A', 'Original B', 'Tablet copy', 'Different native ink'].map(name => ({
        name, type: 'notebook', parent: '', id: crypto.randomUUID(), pages: [{ id: crypto.randomUUID() }],
    }))
    const api = docs.map(doc => `/api/documents/${doc.id}/pages/${doc.pages[0]!.id}`)
    expect((await request.put('/api/documents', { headers, data: { documents: docs } })).ok()).toBe(true)
    const raw = Buffer.from(RmDocument.empty(crypto.randomUUID()).serialize())
    function overlay(width: number): OverlayDocument {
        return { shapes: [{ kind: 'geo', shapeId: 'shape:figure', props: { w: width, h: 10 },
            x: 0, y: 0, rotation: 0, state: 'live', rendered: [], renderRevision: String(width),
            version: { ts: width, actor: 'fixture' } }] }
    }
    for (const [index, source] of api.slice(0, 2).entries()) {
        expect((await request.put(source + '/snapshot', {
            headers, data: Buffer.from(encodeSnapshot(raw, overlay(index + 10))),
        })).ok()).toBe(true)
    }
    const unrelated = RmDocument.empty(crypto.randomUUID()).serialize()
    expect((await request.put(api[3] + '/snapshot', {
        headers, data: Buffer.from(encodeSnapshot(unrelated, overlay(12))),
    })).ok()).toBe(true)
    const pair = await request.post('/api/pair', { headers, data: { label: 'synthetic duplicate' } })
    expect(pair.ok()).toBe(true)
    const device = { 'x-device-token': (await pair.json()).token }
    async function writeTarget(bytes: Buffer, base = '') {
        const r = await request.put(api[2] + '/rm', { headers: { ...device, 'x-base-revision': base }, data: bytes })
        expect(r.ok()).toBe(true)
        return (await r.json()).revision as string
    }
    let revision = await writeTarget(raw)
    const forbidden = await request.post('/api/recovery/duplicate', { headers: device, data: { source: docs[0]!.id, target: docs[2]!.id } })
    expect(forbidden.status()).toBe(403)

    await page.goto(baseURL + '/library')
    await page.getByRole('button', { name: 'Actions for Tablet copy', exact: true }).click()
    const recover = page.getByRole('menuitem', { name: 'Recover shapes for Tablet copy' })
    await recover.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('radio')).toHaveCount(2)
    await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: 'Copy editable shapes' })).toHaveCount(0)
    await dialog.getByRole('radio', { name: /Original B/ }).check()

    revision = await writeTarget(Buffer.from(RmDocument.empty(crypto.randomUUID()).serialize()), revision)
    await dialog.getByRole('button', { name: 'Copy editable shapes' }).click()
    await expect(dialog.getByRole('alert')).toContainText('must match')
    await expect(dialog.getByRole('button', { name: 'Copy editable shapes' })).toHaveCount(0)
    await writeTarget(raw, revision)
    await dialog.getByRole('button', { name: 'Check again' }).click()
    await dialog.getByRole('radio', { name: /Original B/ }).check()
    await dialog.getByRole('button', { name: 'Copy editable shapes' }).click()
    await expect(dialog.getByRole('status')).toHaveText('Editable shapes copied. You can open the duplicate.')
    const result = await request.get(api[2] + '/snapshot', { headers })
    expect(result.ok()).toBe(true)
    const copied = decodeSnapshot(await result.body())
    expect(Buffer.from(copied.rm)).toEqual(raw)
    expect(copied.overlay).toEqual(overlay(11))
})

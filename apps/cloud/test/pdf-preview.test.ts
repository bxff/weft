import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { decode } from 'jpeg-js'
import { onePagePdf } from '../../../e2e/pdf-fixture'
import { startCloud } from '../src/server'

test('renders only an authenticated owner’s current PDF page', async () => {
    const previousDev = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0, pdfPreview: true })
    try {
        const root = `http://localhost:${relay.port}/api/documents`
        const doc = crypto.randomUUID()
        const page = crypto.randomUUID()
        const otherPage = crypto.randomUUID()
        const headers = { authorization: 'Bearer dev:pdf-preview-owner' }
        relay.store.putDocuments('pdf-preview-owner', JSON.stringify({ documents: [{
            id: doc, type: 'pdf', pages: [{ id: page, fileIndex: 0 }, { id: otherPage, fileIndex: 1 }],
        }] }))
        const bytes = onePagePdf(320, 240)
        expect(relay.store.putFile('pdf-preview-owner', doc, bytes, 'application/pdf', 0)).toBe(true)
        const path = `${root}/${doc}/pages/${page}/pdf-preview`
        expect((await fetch(path)).status).toBe(401)
        expect((await fetch(path, { headers: { authorization: 'Bearer dev:pdf-preview-other' } })).status).toBe(204)
        expect((await fetch(`${root}/${doc}/pages/${otherPage}/pdf-preview`, { headers })).status).toBe(204)
        const response = await fetch(path, { headers })
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('private, no-store')
        expect(response.headers.get('etag')).toBe(`"${createHash('sha256').update(bytes).digest('hex')}"`)
        expect(response.headers.get('x-weft-pdf-index')).toBe('0')
        expect(response.headers.get('x-weft-pdf-width')).toBe('320')
        expect(response.headers.get('x-weft-pdf-height')).toBe('240')
        const image = decode(await response.bytes())
        expect(image.data[0]).toBeGreaterThan(245)
        expect(image.data[1]).toBeLessThan(10)
        expect(image.data[2]).toBeLessThan(10)
    } finally {
        relay.stop()
        if (previousDev === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previousDev
    }
})

import { execFileSync } from 'node:child_process'
import { rm, writeFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { createLibrary, openNotebook, test } from './notebook'
import { download } from './projection'
import { directoryId, notebookAppend } from './v3'

// The fixture creates a temporary API key. Keep it out of browser artifacts.
test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

test('move encrypted CLI shapes in the web editor and read them back', async ({ page, baseURL }, info) => {
    test.setTimeout(180_000)
    await createLibrary(page)
    await page.goto('/settings#devices')
    await page.getByTestId('key-label').fill('Editor test')
    await page.getByTestId('key-create').click()
    const key = info.outputPath('cli-key')
    const tool = (name: string, args: object) => JSON.parse(execFileSync('bun',
        ['--no-env-file', 'apps/cli/src/cli.ts', 'tool', '--write', name], {
            env: { PATH: process.env.PATH, WEFT_RELAY: baseURL, WEFT_API_KEY_FILE: key },
            input: JSON.stringify(args), encoding: 'utf8',
        }))
    try {
        await writeFile(key, await page.getByTestId('key-secret').innerText(), { mode: 0o600 })
        const { document } = tool('create_notebook', { name: 'Diagram' })
        const { items } = tool('list_pages', { document })
        const target = { document, page: items[0].page }
        const { layers, revision } = tool('read_page', target)
        const points = [[0, 0], [150, 70]]
        const ops = [
            { kind: 'geo', w: 180, h: 100 }, { kind: 'text', text: 'Title' }, { kind: 'note', text: 'Plan' },
            { kind: 'arrow', points, color: 'light-violet' }, { kind: 'draw', points }, { kind: 'highlight', points }, { kind: 'line', points },
        ].map((shape, i) => ({ type: 'create_shape', layer: layers[0].id, x: -250, y: 140 + 180 * i, ...shape }))
        const { shapes } = tool('apply_ops', { ...target, revision, ops: [
            { op: 'add', kind: 'box', layer: layers[0].id, at: { x: -250, y: 140 }, w: 180, h: 100, fill: 'pattern', color: 'orange' },
            ...ops.slice(1),
        ] })

        await page.goto('/library')
        await openNotebook(page, 'Diagram')
        for (const { kind } of ops) {
            await expect(page.locator(`.tl-shape[data-shape-type=${kind}]:not(.tl-shape-background)`)).toBeVisible()
        }
        await page.locator('.tl-shape[data-shape-type=text]').filter({ hasText: 'Title' }).click()
        // A selected label alone is insufficient. Keyboard nudges are
        // handled by the editor container, even on the first click.
        await expect(page.locator('.tl-container:focus-within')).toBeVisible()
        await page.keyboard.press('ControlOrMeta+a')
        const directory = directoryId(page)
        await Promise.all([
            page.waitForResponse(r => notebookAppend(r.request(), directory) && r.ok()),
            page.keyboard.press('Shift+ArrowRight'),
        ])
        await expect(page.getByText('Synced with Weft.', { exact: true })).toBeVisible()
        const native = await download(page)
        expect(native.some(s => s.argb === 0xffe16919)).toBe(true)
        expect(native.some(s => s.argb === 0xffe085f4)).toBe(true)
        const after = tool('read_page', target)
        const saved: { shapeId: string; x: number; kind: string; editable: boolean }[] = after.shapes.items
        expect(saved.map(shape => shape.shapeId)).toEqual(shapes)
        for (const { x } of saved) expect(x).toBeGreaterThan(-250)
        for (const shape of saved) {
            if (shape.kind !== 'text' && shape.kind !== 'note') expect(shape.editable, shape.kind).toBe(true)
        }
        const moved = tool('apply_ops', { ...target, revision: after.revision,
            ops: [{ type: 'update_shape', shapeId: shapes[0], x: -200 }] })
        const reread = tool('read_page', { ...target, revision: moved.revision })
        expect(reread.shapes.items.map((s: { shapeId: string }) => s.shapeId)).toEqual(shapes)
        expect(reread.shapes.items[0].x).toBeCloseTo(-200)
        expect(reread.shapes.items.slice(1)).toEqual(saved.slice(1))
    } finally { await rm(key, { force: true }) }
})

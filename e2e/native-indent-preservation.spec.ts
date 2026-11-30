import { expect, test } from '@playwright/test'
import { CLOUD_ORIGIN, E2E_USER, useCloudMode } from './cloud-mode'
import { devicePut, deviceToken } from './device-blob'
import {
    crdtIdKey,
    createRootText,
    deleteText,
    encodeStyleExtra,
    insertText,
    linearizeRootText,
    RmDocument,
} from '../packages/rm-format/src/index'
useCloudMode()
for (const c of [
    { style: 1, indent: 1, marker: '◦' },
    { style: 1, indent: 2, marker: '-' },
    { style: 5, indent: undefined, marker: '◦' },
    { style: 1, indent: 2, marker: '1.', listAction: 'ordered' },
    { style: 1, indent: 2, marker: 'Indented native paragraph edit', listAction: 'remove' },
])
    test(JSON.stringify(c), async ({ page, browser }) => {
        const notebook = '22222222-2222-4222-a222-222222222222'
        const pid = `4321c2d3-0000-4000-a000-00000000000${c.listAction === 'remove' ? 6 : c.listAction === 'ordered' ? 4 : (c.indent ?? 3)}`
        const author = 'aaaaaaaa-0000-4000-a000-000000000001'
        const source = RmDocument.empty(author)
        createRootText(source)
        const opener = insertText(source, null, 'Indented native paragraph', {
            authorUuid: author,
        })
        source.rootTextBlock!.text.styles.set('0:0', {
            value: c.style,
            timestamp: opener,
            extra: encodeStyleExtra({ indent: c.indent }),
        })
        await devicePut(await deviceToken(), notebook, pid, source.serialize())
        const url = '/app/' + notebook + '/' + pid,
            rm = '/api/documents/' + notebook + '/pages/' + pid + '/rm'
        const read = async () => {
            const res = await page.request.get(rm)
            expect(res.ok()).toBe(true)
            const d = RmDocument.parse(await res.body()),
                root = d.tree().rootText!
            const para = linearizeRootText(root)[0]!
            const reg = root.styles.get('0:0')
            return {
                text: para.spans.map((s) => s.text).join(''),
                style: para.style,
                indent: para.indentLevel,
                extra: Array.from(reg?.extra ?? []),
            }
        }
        const before = await read()
        expect(before).toMatchObject({
            text: 'Indented native paragraph',
            style: c.style,
            indent: c.indent,
        })
        await page.goto(url)
        const column = page.locator('.tl-shape[data-shape-type="device-text"]')
        await expect(column.locator('svg')).toContainText('Indented native paragraph')
        await page.evaluate(() => {
            const editor = (
                window as unknown as {
                    __weftEditor: { setEditingShape(id: string): void }
                }
            ).__weftEditor
            editor.setEditingShape('shape:device-text')
        })
        await expect(column.locator('.ProseMirror')).toBeVisible()
        await page.keyboard.press('End')
        await page.keyboard.type(' edit')
        if (c.listAction) {
            await page.keyboard.press('Home')
            await page.keyboard.press('Shift+End')
            await page.getByTestId(c.listAction === 'remove' ? 'rich-text.bulletList' : 'rich-text.orderedList').click()
        }
        await page.keyboard.press('Escape')
        await expect
            .poll(async () => await read())
            .toMatchObject({
                text: 'Indented native paragraph edit',
                style: c.listAction === 'ordered' ? 10 : c.style,
            })
        const after = await read()
        const context = await browser.newContext({
            extraHTTPHeaders: { authorization: 'Bearer dev:' + E2E_USER },
        })
        try {
            const fresh = await context.newPage()
            await fresh.addInitScript(
                ([origin, user]) => {
                    localStorage.setItem('weft-server-url', origin!)
                    localStorage.setItem('weft-dev-user', user!)
                    localStorage.setItem('weft-clerk-pk', '')
                },
                [CLOUD_ORIGIN, E2E_USER],
            )
            await fresh.goto(CLOUD_ORIGIN + url)
            const svg = fresh.locator('.tl-shape[data-shape-type="device-text"] svg')
            await expect(svg).toContainText('Indented native paragraph edit')
            await expect(svg.locator('text').first()).toHaveText(c.marker)
        } finally {
            await context.close()
        }
        expect(after).toEqual({
            ...before,
            text: 'Indented native paragraph edit',
            style: c.listAction === 'ordered' ? 10 : c.style,
            ...(c.listAction === 'remove' ? { indent: undefined, extra: [] } : {}),
        })
    })

test('typing into a flat native bullet preserves the tombstoned style register', async ({ page }) => {
    const notebook = '22222222-2222-4222-a222-222222222222'
    const pid = '4321c2d3-0000-4000-a000-000000000005'
    const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
    const source = RmDocument.empty(authorUuid)
    createRootText(source)
    const opener = insertText(source, null, 'XFlat native bullet', { authorUuid })
    deleteText(source, [opener], { authorUuid })
    const shadow = crdtIdKey(opener)
    const style = { value: 1, timestamp: opener, extra: encodeStyleExtra({ indent: 0 }) }
    source.rootTextBlock!.text.styles.set('0:0', style)
    source.rootTextBlock!.text.styles.set(shadow, style)
    await devicePut(await deviceToken(), notebook, pid, source.serialize())

    await page.goto(`/app/${notebook}/${pid}`)
    const column = page.locator('.tl-shape[data-shape-type="device-text"]')
    await expect(column.locator('svg')).toContainText('Flat native bullet')
    await page.evaluate(() => {
        const editor = (window as unknown as { __weftEditor: { setEditingShape(id: string): void } }).__weftEditor
        editor.setEditingShape('shape:device-text')
    })
    await expect(column.locator('.ProseMirror ul')).toHaveText('Flat native bullet')
    await page.keyboard.press('End')
    await page.keyboard.type(' edit')
    await page.keyboard.press('Escape')
    await expect(column.locator('svg')).toContainText('Flat native bullet edit')
    await expect(page.getByTestId('sync-status')).toHaveText('synced')

    const response = await page.request.get(`/api/documents/${notebook}/pages/${pid}/rm`)
    expect(response.ok()).toBe(true)
    const saved = RmDocument.parse(await response.body()).tree().rootText!
    expect(linearizeRootText(saved)[0]).toMatchObject({ style: 1, indentLevel: 0 })
    expect(saved.styles.get(shadow)).toEqual(style)
})

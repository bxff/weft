import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { nativePage } from '../packages/rm-format/test/column-fixtures'
import { zip } from '../fixtures/archive'
import { RmDocument, DataStream } from '../packages/rm-format/src/index'
import { createLibrary, createItem, login, unlock, addText, openNotebook, button, test } from './notebook'
import { colorPagesPdf, pdfObjects } from './pdf-fixture'
import { commit } from './v3'

test.use({ serviceWorkers: 'block' })

const id = crypto.randomUUID()
const first = crypto.randomUUID(), second = crypto.randomUUID()
const metadata = JSON.stringify({ type: 'DocumentType', visibleName: 'Original', parent: crypto.randomUUID() })
const input = (name: string, buffer: Buffer) => ({ name, buffer, mimeType: 'application/octet-stream' })
const empty = () => RmDocument.empty(crypto.randomUUID()).serialize()

async function savedPage(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
    const downloaded = page.waitForEvent('download')
    await page.getByText('Download .rm (reMarkable)').click()
    return readFile(await (await downloaded).path())
}

test('a lost .rmdoc reply keeps one editable copy with the original tablet ink and page order', async ({ page, browser }) => {
    const code = await createLibrary(page)
    await createItem(page, 'Inbox', 'folder')
    await button(page, 'Inbox').click()
    const ink = await readFile('fixtures/ferrari-bridge-real-page.rm')
    const book = zip([
        [id + '.metadata', metadata],
        [id + '.content', JSON.stringify({ formatVersion: 1, fileType: 'notebook', pages: [second, first] })],
        [id + '.pagedata', 'Blank\nBlank\n'],
        [id + '/' + first + '.rm', empty()],
        // A USB backup may carry old versions alongside the live page.
        [id + '/' + second + '.rm.clean', empty()],
        [id + '/' + second + '.rm', ink],
        [id + '/' + second + '.rm.bak-crosshatch', empty()],
    ])
    let commits = 0
    await page.route(commit, async route => {
        const response = await route.fetch()
        if (response.ok()) commits++
        return route.abort()
    })
    await page.setViewportSize({ width: 340, height: 760 })
    const title = 'Workshop'.repeat(14)
    await page.getByLabel('Import files').setInputFiles([
        input('Broken.rmdoc', Buffer.from('broken')), input(title + '.RMDOC', book),
    ])
    await expect(button(page, 'Retry import')).toBeVisible()
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    await expect(page.getByText(/Broken\.rmdoc/)).toBeVisible()
    expect(await fits()).toBe(true)
    expect(commits).toBe(1)
    await page.unroute(commit)
    await button(page, 'Retry import').click()
    await expect(page.getByRole('alert')).toContainText('Broken.rmdoc')
    await expect(button(page, title)).toBeEnabled()
    expect(await fits()).toBe(true)
    await expect(page.locator('.wf-library-card')).toHaveCount(1)
    const peer = await browser.newPage()
    await login(peer)
    await unlock(peer, code)
    await button(peer, 'Inbox').click()
    await openNotebook(peer, title)
    expect(await savedPage(peer)).toEqual(ink)
    await button(peer, 'Next page').click()
    await expect(button(peer, 'Page 2')).toBeVisible()
    await addText(peer, 'Second page')
    await peer.close()
})

test('bad members and missing files do not block later imports or leave partial copies', async ({ page }) => {
    await createLibrary(page)
    const members: [string, string | Uint8Array][] = [
        [id + '.metadata', metadata],
        [id + '.content', JSON.stringify({ formatVersion: 1, fileType: 'notebook', pages: [first] })],
        [id + '/' + first + '.rm', empty()],
    ]
    const png = await readFile('fixtures/test-photo.png')
    await page.getByLabel('Import files').setInputFiles([
        input('Duplicate.rmdoc', zip([...members, members[2]!])),
        input('Checksum.rmdoc', zip(members, true)),
        input('Incomplete.rmdoc', zip(members.slice(0, 2))),
        input('Orphan.rmdoc', zip([...members.slice(0, 2), [id + '/' + first + '.rm.clean', empty()]])),
        input('Other.rmdoc', zip([...members, [id + '/' + second + '.rm.clean', empty()]])),
        input('Unrecognized.rmdoc', zip([...members, [id + '/' + first + '.rm.remote', empty()]])),
        input('Unsupported.rmdoc', zip([...members, [id + '.unknown', 'important']])),
        input('Unreadable.rmdoc', zip([...members.slice(0, 2), [members[2]![0], 'incomplete']])),
        input('Long.rmdoc', zip([...members.slice(0, 2), [members[2]![0], nativePage('漢字'.repeat(1800))]])),
        input('Long.rm', Buffer.from(nativePage('漢字'.repeat(1800)))),
        input('Empty.JPG', Buffer.alloc(0)),
        input('Photo.png', png),
    ])
    await expect(button(page, 'Photo')).toBeEnabled()
    const message = page.getByRole('alert')
    for (const name of ['Duplicate', 'Checksum', 'Incomplete', 'Unsupported', 'Unreadable'])
        await expect(message).toContainText(name + '.rmdoc')
    await expect(message).toContainText('“Incomplete.rmdoc” Page 1 is missing')
    for (const name of ['Orphan', 'Other', 'Unrecognized'])
        await expect(message).toContainText(name + '.rmdoc')
    await expect(message).toContainText('“Long.rmdoc” The tablet can’t safely reopen')
    await expect(message).toContainText('“Long.rm” The tablet can’t safely reopen')
    await expect(message).toContainText('“Empty.JPG” Choose a JPEG or PNG')
    await expect(page.locator('.wf-library-card')).toHaveCount(1)
    await openNotebook(page, 'Photo')
    await expect(page.locator('[data-shape-type=image]')).toHaveCount(1)
    await page.reload()
    await expect(page.locator('[data-shape-type=image]')).toHaveCount(1)
})

test('an annotated .rmdoc keeps the original PDF, including a reversed sheet map', async ({ page }) => {
    await createLibrary(page)
    const pdf = colorPagesPdf(['1 0 0', '0 0 1'])
    const book = zip([
        [id + '.metadata', metadata],
        [id + '.content', JSON.stringify({ formatVersion: 1, fileType: 'pdf', pages: [first, second],
            redirectionPageMap: [1, 0], originalPageCount: 2 })],
        [id + '.pdf', pdf],
        [id + '/' + first + '.rm', await readFile('fixtures/ferrari-bridge-real-page.rm')],
    ])
    await page.getByLabel('Import files').setInputFiles(input('Notes.rmdoc', book))
    await openNotebook(page, 'Notes')
    const underlay = page.getByTestId('pdf-underlay')
    await expect(underlay).toBeVisible()
    const blue = () => underlay.evaluate(async el => {
        const img = new Image()
        img.src = el.getAttribute('src')!
        await img.decode()
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0, 1, 1)
        const pixel = ctx.getImageData(0, 0, 1, 1).data
        return pixel[2]! > pixel[0]!
    })
    await expect.poll(blue).toBe(true)
    await button(page, 'Next page').click()
    await expect.poll(blue).toBe(false)
    await button(page, 'Close').click()
    await button(page, 'Actions for Notes').click()
    const saved = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'Download original PDF' }).click()
    expect(await readFile(await (await saved).path())).toEqual(pdf)
})

function legacyStroke(version: 3 | 4 | 5) {
    const data = new DataStream()
    data.writeBytes(new TextEncoder().encode('reMarkable .lines file, version=' + version + '          '))
    for (const value of [1, 1, 2, 0]) data.writeUint32(value)
    data.writeFloat64(1.5)
    if (version === 5) data.writeFloat32(0)
    data.writeUint32(3)
    for (const x of [20, 21, 22]) {
        for (const value of [x, 30, 10, Math.PI, 2.5, 0.5]) data.writeFloat32(value)
    }
    return data.getBytes()
}

test('old pen coordinates use the mapped PDF crop and rotation, including a loose note sheet', async ({ page }) => {
    await createLibrary(page)
    const last = crypto.randomUUID()
    const paper = pdfObjects([
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /CropBox [10 15 310 515] /Rotate 90 >>',
    ])
    const book = zip([
        [id + '.metadata', metadata],
        [id + '.content', JSON.stringify({ formatVersion: 1, fileType: 'pdf', pages: [first, second, last],
            redirectionPageMap: [1, 0, -1], originalPageCount: 2 })],
        [id + '.pdf', paper],
        [id + '/' + first + '.rm', legacyStroke(5)],
        [id + '/' + second + '.rm', legacyStroke(4)],
        [id + '/' + last + '.rm', legacyStroke(3)],
    ])
    await page.getByLabel('Import files').setInputFiles(input('Old.rmdoc', book))
    await openNotebook(page, 'Old')
    const unit = 227 / 72
    const geometry = [[500 * unit, 500 * unit / 1872], [612 * unit, 612 * unit / 1404], [1404, 1]] as const
    for (const [i, [width, scale]] of geometry.entries()) {
        if (i) {
            await button(page, 'Next page').click()
            await expect(button(page, 'Page ' + (i + 1))).toBeVisible()
        }
        const doc = RmDocument.parse(await savedPage(page))
        const mark = doc.blocks.find(block => block.type === 'sceneLineItem')?.line!.points[0]!
        expect(mark.x).toBeCloseTo(20 * scale - width / 2)
        expect(mark.y).toBeCloseTo(30 * scale)
        expect(mark.width).toBe(Math.round(10 * scale))
    }
})

test('another browser can show large handwritten notebooks without loading their history', async ({ page, browser, baseURL }) => {
    await page.addInitScript(() => {
        const network = Object.assign(new EventTarget(), { saveData: true, effectiveType: '4g' })
        Object.defineProperty(navigator, 'connection', { value: network, configurable: true })
        window.addEventListener('resume-preview', () => {
            network.saveData = false
            network.dispatchEvent(new Event('change'))
        })
    })
    const code = await createLibrary(page)
    const ink = await readFile('fixtures/mako-p1.rm')
    // Seven sheets of native ink put the encrypted notebook above the
    // background download limit without a PDF or a custom attachment.
    const pages = Array.from({ length: 7 }, () => crypto.randomUUID())
    const book = zip([
        [id + '.metadata', metadata],
        [id + '.content', JSON.stringify({ formatVersion: 1, fileType: 'notebook', pages })],
        [id + '.pagedata', 'Blank\n'.repeat(pages.length)],
        ...pages.map((p): [string, Buffer] => [id + '/' + p + '.rm', ink]),
    ])
    const uploads: number[] = []
    let stream = ''
    page.on('response', r => {
        if (!r.url().endsWith('/browser-cover')) return
        uploads.push(r.status())
        stream = r.url().slice(0, -'browser-cover'.length)
    })
    const checked = page.waitForResponse(r => r.url().endsWith('/changes') && r.request().headers().accept?.includes('weft.covers') === true)
    await page.getByLabel('Import files').setInputFiles(input('Handwriting.rmdoc', book))
    const selector = '.wf-library-cover img'
    const source = page.locator(selector)
    await expect(source).toBeVisible({ timeout: 30_000 })
    // The encrypted preview carries an extra PNG chunk. Compare pixels.
    const image = (p: Page) => p.locator(selector).evaluate(async (node: HTMLImageElement) => {
        await node.decode()
        const canvas = document.createElement('canvas')
        canvas.width = node.naturalWidth
        canvas.height = node.naturalHeight
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(node, 0, 0)
        const bytes = ctx.getImageData(0, 0, canvas.width, canvas.height).data
        return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    })
    const original = await image(page)
    await checked
    expect(uploads).toEqual([])
    await page.evaluate(() => window.dispatchEvent(new Event('resume-preview')))
    await expect.poll(() => uploads, { timeout: 15_000 }).toEqual([204])
    const cold = await browser.newPage({ baseURL: baseURL!, serviceWorkers: 'block' })
    try {
        const reads: string[] = []
        cold.on('request', r => {
            if (r.url().startsWith(stream)) reads.push(r.url().slice(stream.length).split('/')[0]!)
        })
        await login(cold)
        await unlock(cold, code)
        await expect(cold.locator(selector)).toBeVisible()
        expect(await image(cold)).toEqual(original)
        await cold.reload()
        await expect(cold.locator(selector)).toBeVisible()
        expect(await image(cold)).toEqual(original)
        expect(reads.filter(op => op === 'cover')).toHaveLength(1)
        expect(reads).not.toContain('read')
        expect(reads).not.toContain('objects')
        expect(reads).not.toContain('browser-cover')
        expect(uploads).toEqual([204])
    } finally { await cold.close() }
})

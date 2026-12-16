import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import { button, canvas, createLibrary, test } from './notebook'

test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' })

test('search native tags and typed text without sending the query or opening a notebook', async ({ page, baseURL }) => {
    await createLibrary(page)
    await page.getByRole('link', { name: 'Settings' }).click()
    await button(page, 'Add tablet').click()
    const save = page.waitForEvent('download')
    await button(page, 'Save tablet profile').click()
    const profile = await (await save).path()

    const tablet = (action: string) => promisify(execFile)(homedir() + '/.bun/bin/bun', ['--no-env-file', '-e', `
        import { init, Library, MemoryStorage, Changes } from './device/revisions/client'
        import { revise_pages } from './device/target/revisions/weft_revisions.js'
        await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
        const [origin, file] = process.argv.slice(-2)
        const { sync, directory } = await Bun.file(file).json()
        const { token } = await (await fetch(origin + '/api/login', { method: 'POST',
            body: JSON.stringify({ password: 'browser-fixture' }) })).json()
        const key = JSON.stringify({ version: 2, relay: origin, library: directory.library,
            key: directory.key, revision: directory.from })
        const owner = await Library.recover(key, origin, async () => token, new MemoryStorage())
        ${action}
        owner.close()
    `, baseURL!, profile])
    const { stdout } = await tablet(`
        const folder = await owner.createItem('folder', 'Course notes')
        const id = await owner.createItem('notebook', 'Trip plans', folder)
        const { library, book, tip } = await owner.open(id)
        const [first] = await book.pages(tip)
        const second = crypto.randomUUID()
        const before = await book.read(tip, 'content')
        const content = JSON.parse(new TextDecoder().decode(revise_pages(before, [first, second], crypto.randomUUID(), second)))
        content.tags = [{ name: 'Travel', timestamp: 123 }]
        content.pageTags = [{ pageId: second, name: 'Exam review' }, { pageId: crypto.randomUUID(), name: 'Retired' }]
        const changes = new Changes()
        changes.put('content', before, new TextEncoder().encode(JSON.stringify(content)))
        changes.put(second + '/ink', undefined, await book.read(tip, first + '/ink'))
        const next = await book.stage(library, tip, changes)
        await book.publish(next)
        await book.updateText(next, second, 'Caribbean sailing')
        console.log(id + '/' + second)
        book.close()
    `)
    await page.setViewportSize({ width: 360, height: 800 })
    await page.goto('/library')
    await button(page, 'Search library').click()
    const box = page.getByRole('searchbox')
    const results = page.getByRole('list', { name: 'Search results' })
    const sent: string[] = []
    page.on('request', request => sent.push(request.url(), request.postData() ?? ''))
    await box.fill('PLANS trip')
    await expect(results.getByRole('link', { name: 'Trip plans' })).toBeVisible()
    await expect(results.getByText('Course notes')).toBeVisible()
    await button(page, 'Search synced files').click()
    await expect(page.getByText('1 of 1 synced files checked', { exact: false })).toBeVisible()
    // A second search should only check tips. Replaying the entire journal
    // would issue another inline feed request even for an unchanged notebook.
    expect(sent.join(' ')).not.toMatch(/plans trip/i)
    sent.length = 0
    await button(page, 'Search synced files').click()
    await expect(button(page, 'Search synced files')).toBeVisible()
    expect(sent.some(value => value.includes('?inline=1'))).toBe(false)
    await box.fill('tRaVeL plans')
    await expect(results.getByRole('link', { name: 'Trip plans' })).toBeVisible()
    await box.fill('caribbean')
    const link = results.getByRole('link', { name: 'Trip plans, page 2' })
    await expect(link).toHaveAttribute('href', new RegExp('/app/' + stdout.trim() + '$'))
    await expect(page.getByRole('option', { name: 'Retired' })).toHaveCount(0)
    await box.clear()
    await page.getByLabel('Filter by tag').selectOption({ label: 'Exam review' })
    await expect(link).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
    expect(sent.join(' ')).not.toMatch(/caribbean|travel plans|exam review/i)
    await link.click()
    await expect(canvas(page)).toBeVisible()
    await expect(page).toHaveURL(new RegExp('/app/' + stdout.trim() + '$'))
    await page.goBack()
    await expect(link).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible()
    await expect(page.getByLabel('Filter by tag')).toHaveValue('exam review')
    await box.focus()
    await page.keyboard.press('Escape')
    await expect(box).toHaveCount(0)
    await page.context().setOffline(true)
    await button(page, 'Search library').click()
    await box.fill('sailing')
    await expect(link).toBeVisible()
    await expect(button(page, 'Search synced files')).toHaveCount(0)

    // A tablet can remove a tag without renaming the notebook or changing
    // its listing revision. Refresh must check the book's own history.
    await tablet(`
        const { book, tip, library } = await owner.open(owner.list().find(i => i.kind === 'notebook').document)
        const before = await book.read(tip, 'content')
        const content = JSON.parse(new TextDecoder().decode(before))
        content.pageTags = []
        const changes = new Changes()
        changes.put('content', before, new TextEncoder().encode(JSON.stringify(content)))
        await book.publish(await book.stage(library, tip, changes))
        book.close()
    `)
    await box.fill('Exam review')
    await expect(link).toBeVisible()
    await page.context().setOffline(false)
    await button(page, 'Search synced files').click()
    await expect(link).toHaveCount(0)
    await expect(page.getByText('No matches.', { exact: true })).toBeVisible()
    await box.fill('sailing')
    await expect(link).toBeVisible()
})

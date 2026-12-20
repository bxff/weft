import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { expect, test } from '@playwright/test'

test('shared template images contain visible pixels and omit clipped text', async ({ page, context }) => {
    await context.setOffline(true)
    const source = execFileSync(homedir() + '/.bun/bin/bun', ['--no-env-file', 'build', '--target=browser',
        '--format=esm', 'apps/web/src/lib/branches/template-image.ts'], { encoding: 'utf8' })
    const result = await page.evaluate(async code => {
        const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
        const { templateImage, validTemplateImage } = await import(url) as typeof import('../apps/web/src/lib/branches/template-image')
        URL.revokeObjectURL(url)
        const render = (items: object[]) => templateImage(['private', 'template', btoa(JSON.stringify({ items }))])
        const caption = { type: 'text', text: 'Visible', position: { x: 20, y: 40 } }
        const hidden = { type: 'text', text: 'Off the page', position: { x: 900000, y: -900000 } }
        const empty = await render([])
        const first = await render([caption])
        const second = await render([caption, hidden])
        if (!first || !second || !empty) return
        return {
            publisher: first[0], format: first[1],
            readable: await validTemplateImage(first[1], first[2]),
            painted: first[2] !== empty[2], clipped: first[2] === second[2],
        }
    }, source)
    expect(result).toEqual({ publisher: '', format: 'png', readable: true, painted: true, clipped: true })
})

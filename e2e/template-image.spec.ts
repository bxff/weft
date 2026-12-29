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

test('shared notebook templates retain ink coordinates and repeat only verified rows', async ({ page, context }) => {
    await context.setOffline(true)
    const build = (name: string) => execFileSync(homedir() + '/.bun/bin/bun', ['--no-env-file', 'build',
        '--target=browser', '--format=esm', 'apps/web/src/lib/branches/' + name + '.ts'], { encoding: 'utf8' })
    const results = await page.evaluate(async ([publisher, reader]) => {
        const load = async (code: string) => {
            const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
            try { return await import(url) } finally { URL.revokeObjectURL(url) }
        }
        const { templateImage } = await load(publisher) as typeof import('../apps/web/src/lib/branches/template-image')
        const { templateFrame } = await load(reader) as typeof import('../apps/web/src/lib/branches/template-frame')
        const render = (items: object[], pro = true) =>
            templateImage(['private', 'template', btoa(JSON.stringify({ items }))], pro)
        const line = { type: 'path', data: ['M', 'templateWidth/2+168', 950, 'L', 'templateWidth/2+232', 950],
            strokeWidth: 8, strokeColor: '#000000' }
        const grid = { type: 'group', repeat: { rows: 'down' },
            boundingBox: { x: 0, y: 0, width: 'templateWidth', height: 100 },
            children: [{ ...line, data: ['M', 30, 40, 'L', 'parentWidth-30', 40] }] }
        const hidden = { type: 'text', text: 'Clipped', position: { x: 40, y: 2310 } }
        const inspect = async (sheet: Awaited<ReturnType<typeof render>>) => {
            if (!sheet) throw Error('Missing template')
            const image = new Image()
            image.src = 'data:image/png;base64,' + sheet[2]
            await image.decode()
            return [image.width, image.height, templateFrame(image.src) ?? 'legacy']
        }
        const paper = await render([line])
        const rows = await render([grid])
        return [
            await inspect(paper), await inspect(await render([line], false)), await inspect(rows),
            await inspect(await render([grid, line])),
            // A custom PNG with identical dimensions and even the same metadata is re-encoded.
            await inspect(await templateImage(paper)), rows?.[2] === (await render([grid, hidden]))?.[2],
        ]
    }, [build('template-image'), build('template-frame')] as const)
    expect(results).toEqual([
        [1620, 2160, 'no-repeat'], [1404, 1872, 'no-repeat'], [1620, 2100, 'repeat-y'],
        [1620, 2160, 'no-repeat'], [1620, 2160, 'legacy'], true,
    ])
})

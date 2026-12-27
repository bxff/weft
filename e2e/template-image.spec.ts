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
        // Print a tall legacy page. The first mark on a portrait template
        // starts (1872 - 1404) / 2 pixels from the writable left edge.
        const rule = { type: 'group', boundingBox: { x: 0, y: 0, width: 120, height: 100 }, repeat: { rows: 'down' },
            children: [{ type: 'path', data: ['M', 0, 10, 'L', 100, 10], strokeWidth: 4 }] }
        const tall = await templateImage(['private', 'template', btoa(JSON.stringify({ items: [rule] }))],
            { pro: false, w: 1872, h: 3960 })
        if (!first || !second || !empty || !tall) return
        const image = new Image()
        image.src = 'data:image/png;base64,' + tall[2]
        await image.decode()
        const ctx = document.createElement('canvas').getContext('2d')!
        function painted(x: number, y: number) {
            ctx.clearRect(0, 0, 1, 1)
            ctx.drawImage(image, -x, -y)
            return !!ctx.getImageData(0, 0, 1, 1).data[3]
        }
        return {
            publisher: first[0], format: first[1],
            readable: await validTemplateImage(first[1], first[2]),
            painted: first[2] !== empty[2], clipped: first[2] === second[2],
            centered: !painted(50, 10) && painted(284, 10),
            repeats: painted(284, 3810) && !painted(284, 3850),
        }
    }, source)
    expect(result).toEqual({ publisher: '', format: 'png', readable: true, painted: true, clipped: true,
        centered: true, repeats: true })
})

import { evalTemplateExpr, renderTemplateSvg, type RmTemplate } from '@weft/rm-ink/pure'
import { notebookWidth } from '@weft/rm-ink/sheet'
import { markTemplateFrame } from './template-frame'

type Sheet = [string, 'png', string]

async function bitmap(kind: unknown, data: unknown) {
    if (kind !== 'png' && kind !== 'svg' || typeof data !== 'string' || data.length > 700_000) return
    if (kind === 'svg' && /<!DOCTYPE|<\s*(?:script|foreignObject|image|use)\b|\bon\w+\s*=|href\s*=|@import|url\s*\(/i.test(atob(data))) return
    const img = new Image()
    img.src = 'data:image/' + (kind === 'svg' ? 'svg+xml' : 'png') + ';base64,' + data
    await img.decode()
    if (img.width && img.height && img.width * img.height <= 16_000_000) return img
}

// Readers check the actual bytes instead of re-encoding them. Different
// browsers produce different PNG sizes for the same visible image.
export async function validTemplateImage(kind: unknown, data: unknown) {
    try { return !!await bitmap(kind, data) }
    catch { return false }
}

// A repeated sheet must declare one common period from the top.
// A mixed layout, a standalone footer or an unknown expression stays fixed.
function rowStep(template: RmTemplate, width: number, height: number, paperOriginX: number) {
    const vars = new Map(Object.entries({ templateWidth: width, templateHeight: height, paperOriginX, paperOriginY: 0 }))
    try {
        for (const constants of template.constants ?? []) {
            for (const [name, value] of Object.entries(constants)) vars.set(name, evalTemplateExpr(value, vars))
        }
        let step: number | undefined
        for (const item of template.items ?? []) {
            if (!item.boundingBox) return
            if (evalTemplateExpr(item.boundingBox.y, vars) !== 0) return
            const size = evalTemplateExpr(item.boundingBox.height, vars)
            if (!Number.isInteger(size) || size < 1 || size * 2 > height || step && size !== step) return
            step = size
        }
        return step
    } catch { return }
}

function encoded(svg: string) {
    if (svg.length > 512 << 10) throw Error('Template too large')
    let binary = ''
    for (const byte of new TextEncoder().encode(svg)) binary += String.fromCharCode(byte)
    return btoa(binary)
}

// Only repeat already visible pixels. A fixed header or single rule can
// also appear periodic, so verify the declared rows alone paint the image.
async function repeats(ctx: CanvasRenderingContext2D, width: number, height: number, step: number, rows?: string) {
    const pixels = new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer)
    const offset = step * width
    for (let i = offset; i < pixels.length; i++) if (pixels[i] !== pixels[i - offset]) return false
    if (!rows) return true
    const img = await bitmap('svg', rows)
    if (!img) return false
    const control = document.createElement('canvas')
    control.width = width
    control.height = height
    const check = control.getContext('2d')!
    check.drawImage(img, (width - img.width) / 2, 0)
    const actual = new Uint32Array(check.getImageData(0, 0, width, height).data.buffer)
    control.width = 0
    return pixels.every((value, i) => value === actual[i])
}

// Send what the page renderer draws. A source file may carry a device ID,
// custom name, unused DSL constants, SVG metadata or image comments.
export async function templateImage(file: unknown, pro = true): Promise<Sheet | undefined> {
    if (!Array.isArray(file) || typeof file[2] !== 'string' || file[2].length > 700_000) return
    let [, kind, data] = file
    let frame: { width: number; step: number | undefined; rows: string | undefined } | undefined
    try {
        if (kind === 'template') {
            const template: RmTemplate = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
                Uint8Array.from(atob(data), c => c.charCodeAt(0))))
            if (!Array.isArray(template.items)) return
            const landscape = template.orientation === 'landscape'
            const width = notebookWidth(pro, landscape)
            const height = notebookWidth(pro, !landscape)
            const viewportWidth = notebookWidth(pro)
            const viewportX = (width - viewportWidth) / 2
            const options = { width, height, viewportWidth, viewportX }
            const items = template.items.filter(item => item.type === 'group' &&
                (item.repeat?.rows === 'down' || item.repeat?.rows === 'infinite'))
            const repeating = { ...template, items }
            const step = rowStep(repeating, width, height, viewportX)
            const rows = step && items.length !== template.items.length
                ? encoded(renderTemplateSvg(repeating, options)) : undefined
            frame = { width, step, rows }
            const svg = renderTemplateSvg(template, options)
            kind = 'svg'
            data = encoded(svg)
        }
        const img = await bitmap(kind, data)
        if (!img) return
        const canvas = document.createElement('canvas')
        // Evaluate the same paper origin as the editor, then clip to the
        // design rectangle. Never export hidden rows to fill a longer sheet.
        canvas.width = frame?.width ?? img.width
        canvas.height = img.height
        const ctx = canvas.getContext('2d')!
        const left = (canvas.width - img.width) / 2
        ctx.drawImage(img, left, 0)
        const step = frame?.step
        const tile = !!step && await repeats(ctx, canvas.width, canvas.height, step, frame?.rows)
        if (tile && canvas.height % step) {
            canvas.height -= canvas.height % step
            ctx.drawImage(img, left, 0)
        }
        const png = canvas.toDataURL().split(',')[1]
        canvas.width = 0
        const pixels = png && frame ? markTemplateFrame(png, tile) : png
        if (pixels && pixels.length < 690_000) return ['', 'png', pixels]
    } catch { /* Unavailable templates render as blank paper. */ }
}

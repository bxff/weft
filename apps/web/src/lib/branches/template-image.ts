import { renderTemplateSvg } from '@weft/rm-ink/pure'
import { notebookWidth } from '@weft/rm-ink/sheet'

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

// Send what the page renderer draws. A source file may carry a device ID,
// custom name, unused DSL constants, SVG metadata or image comments.
export async function templateImage(file: unknown, page?: { pro: boolean; w: number; h: number }): Promise<Sheet | undefined> {
    if (!Array.isArray(file) || typeof file[2] !== 'string' || file[2].length > 700_000) return
    let [, kind, data] = file
    try {
        if (kind === 'template') {
            const template = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
                Uint8Array.from(atob(data), c => c.charCodeAt(0))))
            if (!Array.isArray(template.items)) return
            const landscape = template.orientation === 'landscape'
            // Match TemplatePanel's centered writing area and repeat pitch.
            // An ordinary share still uses a single Paper Pro screen.
            const pro = page?.pro ?? true
            const width = notebookWidth(pro, landscape)
            const svg = renderTemplateSvg(template, {
                width, height: notebookWidth(pro, !landscape),
                ...(page && { viewportWidth: page.w, viewportX: (width - page.w) / 2, fillHeight: page.h }),
            })
            if (svg.length > 512 << 10) return
            let binary = ''
            for (const byte of new TextEncoder().encode(svg)) binary += String.fromCharCode(byte)
            // SVG text outside the page is still readable in the file.
            // Publish the clipped pixels only, just like a custom SVG.
            kind = 'svg'
            data = btoa(binary)
        }
        const img = await bitmap(kind, data)
        if (!img) return
        const canvas = document.createElement('canvas')
        canvas.width = img.width
        canvas.height = img.height
        canvas.getContext('2d')!.drawImage(img, 0, 0)
        const png = canvas.toDataURL().split(',')[1]
        canvas.width = 0
        if (png && png.length < 690_000) return ['', 'png', png]
    } catch { /* Unavailable templates render as blank paper. */ }
}

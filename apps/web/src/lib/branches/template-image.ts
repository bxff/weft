import { renderTemplateSvg } from '@weft/rm-ink'

type Sheet = [string, 'svg' | 'png', string]

// Send what the page renderer draws. A source file may carry a device ID,
// custom name, unused DSL constants, SVG metadata or image comments.
export async function templateImage(file: unknown): Promise<Sheet | undefined> {
    if (!Array.isArray(file) || typeof file[2] !== 'string' || file[2].length > 700_000) return
    const [, kind, data] = file
    try {
        if (kind === 'template') {
            const template = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
                Uint8Array.from(atob(data), c => c.charCodeAt(0))))
            if (!Array.isArray(template.items)) return
            const landscape = template.orientation === 'landscape'
            const svg = renderTemplateSvg(template, landscape ? { width: 2160, height: 1620 } : { width: 1620, height: 2160 })
            if (svg.length > 512 << 10) return
            let binary = ''
            for (const byte of new TextEncoder().encode(svg)) binary += String.fromCharCode(byte)
            return ['', 'svg', btoa(binary)]
        }
        if (kind !== 'png' && kind !== 'svg') return
        if (kind === 'svg' && /<!DOCTYPE|<\s*(?:script|foreignObject|image|use)\b|\bon\w+\s*=|href\s*=|@import|url\s*\(/i.test(atob(data))) return
        const img = new Image()
        img.src = 'data:image/' + (kind === 'svg' ? 'svg+xml' : 'png') + ';base64,' + data
        await img.decode()
        if (img.width * img.height > 16_000_000) return
        const canvas = document.createElement('canvas')
        canvas.width = img.width
        canvas.height = img.height
        canvas.getContext('2d')!.drawImage(img, 0, 0)
        const png = canvas.toDataURL().split(',')[1]
        canvas.width = 0
        if (png && png.length < 690_000) return ['', 'png', png]
    } catch { /* Unavailable templates render as blank paper. */ }
}

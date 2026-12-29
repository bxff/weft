// A PNG signature and IHDR occupy 33 bytes. Each fixed PNG tEXt chunk
// below is 30 bytes including the CRC, so both boundaries align in Base64.
// They encode only "weft-frame" and "ink-v01" or "row-v01". Older readers
// still receive a normal PNG, including the full visible design.
const header = 44
const fixed = 'AAAAEnRFWHR3ZWZ0LWZyYW1lAGluay12MDEHEngW'
const rows = 'AAAAEnRFWHR3ZWZ0LWZyYW1lAHJvdy12MDEMhxkE'
const png = 'iVBORw0KGgoAAAANSUhEU'
const prefix = 'data:image/png;base64,'

export function markTemplateFrame(data: string, repeat: boolean) {
    if (!data.startsWith(png)) return
    return data.slice(0, header) + (repeat ? rows : fixed) + data.slice(header)
}

export function templateFrame(image?: string) {
    if (!image?.startsWith(prefix + png)) return
    const start = prefix.length + header
    if (!image.startsWith(fixed, start) && !image.startsWith(rows, start)) return
    if (/[^A-Za-z0-9+/=]/.test(image.slice(prefix.length))) return
    return image.startsWith(rows, start) ? 'repeat-y' as const : 'no-repeat' as const
}

// A fresh PDF of browser-painted sheets. No object from an input document
// (other pages, a font, an annotation or metadata) enters this file.
export type PrintedSheet = {
    width: number
    height: number
    pixelsWide: number
    pixelsHigh: number
    jpeg: Uint8Array
}

export async function printSheet(canvas: HTMLCanvasElement, width: number, height: number): Promise<PrintedSheet> {
    const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.93))
    if (!image || image.type !== 'image/jpeg') throw Error('Could not print this sheet')
    return {
        width, height, pixelsWide: canvas.width, pixelsHigh: canvas.height,
        jpeg: new Uint8Array(await image.arrayBuffer()),
    }
}

export function printedPdf(sheets: PrintedSheet[]) {
    if (!sheets.length || sheets.length > 650) throw Error('Invalid page count')
    const encode = new TextEncoder()
    const parts: Uint8Array[] = []
    const offsets: number[] = []
    let length = 0
    function write(value: string | Uint8Array) {
        const bytes = typeof value === 'string' ? encode.encode(value) : value
        parts.push(bytes)
        length += bytes.length
        if (length > (128 << 20)) throw Error('The printed document is too large')
    }
    function object(header: string, data?: Uint8Array) {
        offsets.push(length)
        write(offsets.length + ' 0 obj\n<< ' + header)
        if (data) {
            write(' /Length ' + data.byteLength + ' >>\nstream\n')
            write(data)
            write('\nendstream')
        } else write(' >>')
        write('\nendobj\n')
    }

    write('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n')
    object('/Type /Catalog /Pages 2 0 R')
    const kids = sheets.map((_, i) => 3 + i * 3 + ' 0 R').join(' ')
    object('/Type /Pages /Count ' + sheets.length + ' /Kids [' + kids + ']')
    for (const { width, height, pixelsWide, pixelsHigh, jpeg } of sheets) {
        if (![width, height].every(n => n >= 0.01 && n <= 14400) ||
            ![pixelsWide, pixelsHigh].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 8192) ||
            jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw Error('Invalid printed page')
        const id = offsets.length + 1
        const size = width.toFixed(5) + ' ' + height.toFixed(5)
        object('/Type /Page /Parent 2 0 R /MediaBox [0 0 ' + size + '] /Contents ' + (id + 1) +
            ' 0 R /Resources << /XObject << /Paper ' + (id + 2) + ' 0 R >> >>')
        object('', encode.encode('q ' + width.toFixed(5) + ' 0 0 ' + height.toFixed(5) + ' 0 0 cm /Paper Do Q'))
        object('/Type /XObject /Subtype /Image /Width ' + pixelsWide + ' /Height ' + pixelsHigh +
            ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', jpeg)
    }
    const start = length
    write('xref\n0 ' + (offsets.length + 1) + '\n0000000000 65535 f \n')
    for (const offset of offsets) write(String(offset).padStart(10, '0') + ' 00000 n \n')
    write('trailer\n<< /Root 1 0 R /Size ' + (offsets.length + 1) + ' >>\nstartxref\n' + start + '\n%%EOF\n')
    const pdf = new Uint8Array(length)
    let pos = 0
    for (const part of parts) {
        pdf.set(part, pos)
        pos += part.length
    }
    return pdf
}

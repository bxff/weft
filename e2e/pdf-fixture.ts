export function onePagePdf(width = 120, height = 120, payloadBytes = 0, unusedBytes = 0): Buffer {
    const comment = '%' + ' '.repeat(78) + '\n'
    const paint = comment.repeat(Math.ceil(payloadBytes / comment.length)) + `1 0 0 rg 0 0 ${width} ${height} re f`
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents 4 0 R >>`,
        `<< /Length ${paint.length} >>\nstream\n${paint}\nendstream`,
    ]
    if (unusedBytes) objects.push(`<< /Length ${unusedBytes} >>\nstream\n${' '.repeat(unusedBytes)}\nendstream`)
    return pdfObjects(objects)
}

export function pdfObjects(objects: string[]) {
    let pdf = '%PDF-1.4\n'
    const offsets = objects.map((object, i) => {
        const offset = pdf.length
        pdf += `${i + 1} 0 obj\n${object}\nendobj\n`
        return offset
    })
    const xref = pdf.length
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
    return Buffer.from(pdf + `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`)
}

export function colorPagesPdf(colors: string[]) {
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Count ${colors.length} /Kids [${colors.map((_, i) => (3 + i * 2) + ' 0 R').join(' ')}] >>`,
    ]
    for (const color of colors) {
        const paint = `${color} rg 10 10 80 80 re f`
        objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents ${objects.length + 2} 0 R >>`,
            `<< /Length ${paint.length} >>\nstream\n${paint}\nendstream`)
    }
    return pdfObjects(objects)
}

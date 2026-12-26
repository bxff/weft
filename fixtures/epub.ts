import { zip } from './archive'

// Manifest, physical archive and reading order intentionally disagree.
export function ebook(options: {
    picture?: Uint8Array
    encrypted?: boolean
    fixed?: boolean
    missing?: boolean
    svgCover?: boolean
    appleFixed?: boolean
    extra?: string
    text?: string
} = {}) {
    const body = (content: string) => '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Book</title></head><body>' + content + '</body></html>'
    const members: [string, string | Uint8Array][] = [
        ['mimetype', 'application/epub+zip'],
        ['META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="Book/main.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
        ['Book/main.opf', '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">' +
            '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">fixture</dc:identifier>' +
            '<dc:title>Field notes</dc:title><dc:language>en</dc:language>' +
            (options.fixed ? '<meta property="rendition:layout">pre-paginated</meta>' : '') +
            '</metadata><manifest><item id="two" href="sheets/part%202.xhtml" media-type="application/xhtml+xml"/>' +
            '<item id="one" href="sheets/start.xhtml" media-type="application/xhtml+xml"/>' +
            (options.picture ? '<item id="photo" href="pics/small.png" media-type="image/png"/>' : '') +
            (options.svgCover ? '<item id="cover" href="cover.svg" media-type="image/svg+xml" properties="cover-image"/>' : '') +
            '</manifest><spine>' + (options.svgCover ? '<itemref idref="cover"/>' : '') + '<itemref idref="one"/><itemref idref="two"/></spine></package>'],
        ['Book/sheets/part 2.xhtml', body('<h2>Crossing the bridge</h2><p>There are two ways across.</p>' + (options.extra ?? ''))],
        ['Book/sheets/start.xhtml', body('<h1>At the river</h1><p>Field&nbsp;notes &amp; sketches.</p>' +
            (options.picture ? '<img src="../pics/small.png" alt="Map"/>' : '') +
            '<p dir="rtl">مرحبا بالعالم</p><p>' + (options.text ?? 'あいうえお') + '</p>')],
    ]
    if (options.encrypted) members.push(['META-INF/encryption.xml', '<encryption/>'])
    if (options.picture) members.push(['Book/pics/small.png', options.picture])
    if (options.svgCover) members.push(['Book/cover.svg',
        '<svg xmlns="http://www.w3.org/2000/svg"><title>Front</title><image href="pics/small.png"/></svg>'])
    if (options.appleFixed) members.push(['META-INF/com.apple.ibooks.display-options.xml',
        '<display_options><platform name="*"><option name="fixed-layout">true</option></platform></display_options>'])
    if (options.missing) members.splice(3, 1)
    return zip(members)
}

import { inArchive, type BookArchive } from './book-archive'
import { inspectPdf } from './pdf-render'

type Paragraph = { text: string; heading: number; rtl: boolean; literal: boolean }
type Picture = { image: string }
export type Reading = { sections: (Paragraph | Picture)[][]; pictures: Map<string, Blob> }
export type PrintedBook = { pdf: Uint8Array; count: number }

function issue(message: string): never {
    throw Object.assign(Error(message), { name: 'BookImportError' })
}

const local = 'https://ebook.invalid/'
function relative(path: string, reference: string | null) {
    if (!reference?.trim()) issue('A chapter or illustration is missing from the EPUB.')
    const url = new URL(reference, local + path.split('/').map(encodeURIComponent).join('/'))
    if (url.origin !== local.slice(0, -1)) issue('This EPUB needs a file from outside the book.')
    return decodeURIComponent(url.pathname.slice(1))
}

const elements = (parent: Document | Element, name: string) => Array.from(parent.getElementsByTagNameNS('*', name))

function xml(bytes: Uint8Array) {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
    const raw = new TextDecoder(encoding, { fatal: true }).decode(bytes)
    if (/<!ENTITY\b/i.test(raw)) issue('This EPUB uses an unsupported XML dictionary.')
    // Some EPUB 2 books use HTML entity names in XHTML. Resolve individual
    // names as characters. Never put the book's markup in an HTML page.
    const parser = new DOMParser()
    const chars = new Map<string, string>()
    const text = raw.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|&[a-zA-Z][a-zA-Z0-9]{1,30};/g, entity => {
        if (entity.startsWith('<')) return entity
        if (!chars.has(entity)) {
            const value = parser.parseFromString(entity, 'text/html').body.textContent
            chars.set(entity, Array.from(value, c => '&#' + c.codePointAt(0) + ';').join(''))
        }
        return chars.get(entity)!
    })
    const doc = parser.parseFromString(text, 'application/xml')
    if (elements(doc, 'parsererror').length) issue('Weft couldn’t read the markup in this EPUB.')
    return doc
}

const blocks = new Set('address article aside blockquote br div dl dt dd figcaption figure footer header hr li main nav ol p pre section table tr ul'.split(' '))
function chapter(body: Element, path: string) {
    const parts: (Paragraph | Picture)[] = []
    const listNumbers = new Map<Element, number>()
    let buffer = '', heading = 0, rtl = body.closest('[dir]')?.getAttribute('dir') === 'rtl'
    let literal = false, prefix = ''
    function flush() {
        const lines = literal ? buffer.replace(/\t/g, '    ').split(/\r?\n/) : [buffer.replace(/\s+/gu, ' ').trim()]
        for (const text of lines) {
            if (!text.trim()) continue
            parts.push({ text: prefix + text, heading, rtl, literal })
            prefix = ''
        }
        buffer = ''
    }
    function visit(node: Node, depth: number) {
        if (depth > 128) issue('The chapter has too many nested elements.')
        if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
            buffer += node.nodeValue
            return
        }
        if (!(node instanceof Element)) return
        const tag = node.localName.toLowerCase()
        if (['script', 'style', 'link', 'head', 'template', 'noscript'].includes(tag) || node.hasAttribute('hidden')) return
        if (['math', 'video', 'audio', 'object', 'canvas', 'iframe'].includes(tag)) issue('This book contains media Weft can’t lay out. Try a PDF export.')
        if (tag === 'svg') {
            // Many covers are a single photo inside an SVG wrapper. Only
            // unwrap one when doing so won't drop other marks on the cover.
            const images = elements(node, 'image')
            if (images.length !== 1 || Array.from(node.querySelectorAll('*')).some(el =>
                !['image', 'title', 'desc', 'g'].includes(el.localName) || el.hasAttribute('transform')))
                issue('This book contains a vector illustration. Try a PDF export.')
            visit(images[0]!, depth + 1)
            return
        }
        if (tag === 'img' || tag === 'image') {
            flush()
            const href = node.getAttribute('src') ?? node.getAttribute('href') ?? node.getAttribute('xlink:href')
            parts.push({ image: relative(path, href) })
            return
        }
        const title = /^h[1-6]$/.test(tag)
        const split = title || blocks.has(tag)
        const prev = { heading, rtl, literal }
        if (split) {
            flush()
            if (title) heading = Number(tag[1])
            if (tag === 'pre') literal = true
            rtl = node.closest('[dir]')?.getAttribute('dir') === 'rtl'
            if (tag === 'li') {
                const list = node.parentElement
                if (list?.localName === 'ol') {
                    const number = Number(node.getAttribute('value') ?? listNumbers.get(list) ?? list.getAttribute('start') ?? 1)
                    const index = Number.isSafeInteger(number) ? number : 1
                    listNumbers.set(list, index + 1)
                    prefix = index + '. '
                } else prefix = '• '
            }
        } else if (tag === 'td' || tag === 'th') buffer += ' '
        for (const child of node.childNodes) visit(child, depth + 1)
        if (split) {
            flush()
            if (tag === 'li') prefix = ''
            heading = prev.heading
            rtl = prev.rtl
            literal = prev.literal
        }
    }
    visit(body, 0)
    flush()
    return parts
}

async function reading(zip: BookArchive, signal: AbortSignal): Promise<Reading> {
    if (zip.names.has('META-INF/encryption.xml')) issue('This EPUB has encrypted resources. Choose an unprotected book.')
    if (new TextDecoder().decode(await zip.read('mimetype', 128)).trim() !== 'application/epub+zip')
        issue('Choose a valid EPUB file.')
    const fixed = 'For a fixed-layout EPUB, import a PDF or the tablet export.'
    for (const file of ['META-INF/com.apple.ibooks.display-options.xml', 'META-INF/com.kobobooks.display-options.xml']) {
        if (!zip.names.has(file)) continue
        const options = xml(await zip.read(file, 1 << 20))
        if (elements(options, 'option').some(o => o.getAttribute('name') === 'fixed-layout' && o.textContent.trim() === 'true'))
            issue(fixed)
    }
    const container = xml(await zip.read('META-INF/container.xml', 1 << 20))
    const paths = elements(container, 'rootfile')
    if (paths.length !== 1) issue('Choose an EPUB with one reading layout.')
    const root = relative('', paths[0]!.getAttribute('full-path'))
    const book = xml(await zip.read(root, 4 << 20))
    const metadata = elements(book, 'meta')
    if (metadata.some(m => m.getAttribute('property') === 'rendition:layout' && m.textContent.trim() === 'pre-paginated'))
        issue(fixed)
    const manifest = new Map<string, { path: string; type: string }>()
    const wrappers = new Set<string>()
    const coverId = metadata.find(m => m.getAttribute('name') === 'cover')?.getAttribute('content')
    let cover: string | undefined
    for (const item of elements(book, 'item')) {
        const id = item.getAttribute('id')
        const type = item.getAttribute('media-type') || ''
        if (!id || manifest.has(id)) issue('This EPUB has an incomplete manifest.')
        const path = relative(root, item.getAttribute('href'))
        manifest.set(id, { path, type })
        if (type === 'image/svg+xml') wrappers.add(path)
        if (id === coverId || item.getAttribute('properties')?.split(/\s+/).includes('cover-image')) cover = path
    }
    const sections: Reading['sections'] = []
    const pictures = new Map<string, Blob>()
    let remaining = 32 << 20
    const chapterParts = async (path: string, svg: boolean) => {
        const data = await zip.read(path, Math.min(8 << 20, remaining))
        remaining -= data.length
        const doc = xml(data)
        const body = svg ? doc.documentElement : elements(doc, 'body')[0]
        if (!body || svg && body.localName !== 'svg') issue('A chapter has no readable content.')
        return chapter(body, path)
    }
    const spine = elements(book, 'spine')
    if (spine.length !== 1) issue('This EPUB has no reading order.')
    const references = elements(spine[0]!, 'itemref')
    if (references.length > 2048) issue('This EPUB has too many chapters.')
    for (const ref of references) {
        signal.throwIfAborted()
        if (ref.getAttribute('properties')?.includes('rendition:layout-pre-paginated'))
            issue(fixed)
        const item = manifest.get(ref.getAttribute('idref') || '')
        if (!item || !zip.names.has(item.path)) issue('A chapter is missing from this EPUB.')
        const { path, type } = item
        if (path === cover) cover = undefined
        if (/^image\/(png|jpeg|gif|webp)$/.test(type)) {
            sections.push([{ image: path }])
            continue
        }
        if (!['application/xhtml+xml', 'text/html', 'image/svg+xml'].includes(type))
            issue('Weft can’t lay out this chapter. Try a PDF export.')
        const parts = await chapterParts(path, type === 'image/svg+xml')
        if (parts.length) sections.push(parts)
    }
    if (!sections.length) issue('This EPUB has no readable pages.')
    const unwrapped = new Map<string, string>()
    const imagePath = async (path: string) => {
        if (!wrappers.has(path)) return path
        if (!unwrapped.has(path)) {
            const [part] = await chapterParts(path, true)
            if (!part || !('image' in part)) issue('A cover image is missing.')
            unwrapped.set(path, part.image)
        }
        return unwrapped.get(path)!
    }
    for (const section of sections) {
        for (const part of section) if ('image' in part) part.image = await imagePath(part.image)
    }
    if (cover) {
        const image = await imagePath(cover)
        if (!sections.some(section => section.some(p => 'image' in p && p.image === image))) sections.unshift([{ image }])
    }
    let images = 96 << 20
    for (const part of sections.flat()) {
        if (!('image' in part) || pictures.has(part.image)) continue
        if (!zip.names.has(part.image)) issue('An illustration is missing from this EPUB.')
        const data = await zip.read(part.image, Math.min(20 << 20, images))
        images -= data.length
        if (!(data[0] === 0xff && data[1] === 0xd8 || data[0] === 0x89 && data[1] === 0x50 ||
            data[0] === 0x47 && data[1] === 0x49 || data[0] === 0x52 && data[1] === 0x49))
            issue('This EPUB uses an unsupported image format. Try a PDF export.')
        pictures.set(part.image, new Blob([data.slice()]))
    }
    return { sections, pictures }
}

async function layout(input: Reading, signal: AbortSignal) {
    const worker = new Worker(new URL('./epub.worker.ts', import.meta.url), { type: 'module' })
    const { promise, resolve, reject } = Promise.withResolvers<PrintedBook>()
    const cancel = () => reject(signal.reason)
    const stalled = () => reject(Error('Layout stalled'))
    let timer = setTimeout(stalled, 60_000)
    signal.addEventListener('abort', cancel, { once: true })
    try {
        signal.throwIfAborted()
        worker.onmessage = ({ data }) => {
            clearTimeout(timer)
            if (data.progress) timer = setTimeout(stalled, 60_000)
            else if (data.error) reject(Error(data.error))
            else resolve(data)
        }
        worker.onmessageerror = worker.onerror = () => reject(Error('Layout failed'))
        worker.postMessage(input)
        return await promise
    } finally {
        clearTimeout(timer)
        worker.terminate()
        signal.removeEventListener('abort', cancel)
    }
}

export async function paginateEpub(file: File, signal: AbortSignal) {
    try {
        const input = await inArchive(file, signal, archive => reading(archive, signal))
        const result = await layout(input, signal)
        const check = await inspectPdf(async () => result.pdf.slice(), signal)
        if (!check || check.count !== result.count) issue('Weft couldn’t verify the pages in this book.')
        return result
    } catch (cause) {
        signal.throwIfAborted()
        if (cause instanceof Error && cause.name === 'BookImportError') throw cause
        if (cause instanceof Error && cause.message === 'Too large')
            issue('The EPUB needs to fit in 650 pages and 128 MiB after layout.')
        issue('Weft couldn’t lay out this EPUB. Try an unprotected book or a PDF export.')
    }
}

import type { Editor, TLContent, TLExternalContent, TLExternalContentSource } from 'tldraw'
import { diagramContent, mermaidSource } from './paste-diagram'

export type CanvasPaste = Exclude<TLExternalContent<unknown>, { type: 'file-replace' | 'tldraw' }>
type PreparedPaste = { notice?: string } & (
    | { type: 'text'; text: string; html?: string }
    | { type: 'diagram'; content: TLContent }
    | { type: 'photos'; files: Blob[] }
    | { type: 'native-page'; file: File }
)

export class CanvasPasteError extends Error {}

export function hasNativePage(files: File[]) {
    return files.some(file => /\.(rm|rmdoc)$/i.test(file.name))
}

// If the SDK leaves a drawing wrapper in the text sources, its decoder
// did not recognize the selection. A PNG alongside it may be a preview.
const drawingTag = /<div(?:\s[^<>]*?)?\sdata-tldraw(?=[\s=/>]|$)/i
const plainDrawing = (text: string) => /^<div\s/i.test(text.trimStart()) && drawingTag.test(text)

export function unreadableDrawing(source: TLExternalContentSource) {
    if (source.type === 'error') return /^(found tldraw |failed to decompress version \d+ clipboard data)/.test(source.reason)
    if (source.type !== 'text') return false
    return source.subtype === 'html' ? drawingTag.test(source.data)
        : source.subtype === 'text' && plainDrawing(source.data)
}

const svgSource = /^\s*(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i
const svgNotice = 'Pasted as a PNG image. SVG paths aren’t editable in Weft.'

/** The SDK skips JSON values (even "42"), splits URL lists into
 * overlapping bookmarks, and the async browser API can lose file URLs.
 * Read these during the native event, after the SDK's focus checks. */
export function nativePaste(data: DataTransfer): CanvasPaste | undefined {
    const files = Array.from(data.files)
    if (hasNativePage(files)) return { type: 'files', files }
    const html = data.getData('text/html')
    const text = data.getData('text/plain')
    if (drawingTag.test(html) || plainDrawing(text)) return
    if (text.trim()) {
        try {
            if (JSON.parse(text)?.type === 'excalidraw/clipboard') return
            if (!html && !data.files.length) return { type: 'text', text }
        } catch { /* Let the SDK handle ordinary text. */ }
    }
    if (files.length) return { type: 'files', files }
    if (!html && /^\s*(?:https?:\/\/\S+\s+)+https?:\/\/\S+\s*$/i.test(text)) return { type: 'text', text }
    if (html && !text.trim() && /<(?:img|svg)\b/i.test(html)) {
        const template = document.createElement('template')
        template.innerHTML = html
        const svg = template.content.querySelector('svg')
        if (svg && !template.content.querySelector('img')) return { type: 'svg-text', text: svg.outerHTML }
        if (!template.content.textContent?.trim()) return { type: 'files', files: [] }
    }
}

export async function prepareCanvasPaste(editor: Editor, input: CanvasPaste, guest: boolean): Promise<PreparedPaste> {
    switch (input.type) {
        case 'url':
        case 'embed':
            // Never request a bookmark preview or modify an existing shape.
            return { type: 'text', text: input.url }
        case 'excalidraw':
            return { type: 'diagram', content: await diagramContent(editor, { excalidraw: input.content }) }
        case 'files': {
            const [file] = input.files
            if (file && hasNativePage(input.files)) {
                if (input.files.length !== 1) throw new CanvasPasteError('Paste one .rm page or .rmdoc notebook at a time.')
                if (guest) throw new CanvasPasteError('Paste reMarkable pages into a notebook in your own library.')
                return { type: 'native-page', file }
            }
            if (!file || input.files.length > editor.options.maxFilesAtOnce) throw Error('Unsupported files')
            if (input.files.length === 1 && (/^text\/(plain|markdown)$/.test(file.type) || /\.(txt|md|mmd|mermaid|json)$/i.test(file.name))) {
                if (file.size > 256 * 1024) throw Error('Large text file')
                const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
                if (!text.trim() || text.includes('\0')) throw Error('Not a text file')
                return prepareCanvasPaste(editor, { type: 'text', text }, guest)
            }
            const files: Blob[] = []
            let converted = false
            for (const photo of input.files) {
                if (photo.type === 'image/svg+xml' || /\.svg$/i.test(photo.name)) {
                    if (photo.size > 1024 * 1024) throw Error('Large SVG')
                    files.push(await svgToPng(await photo.text()))
                    converted = true
                } else files.push(photo)
            }
            return { type: 'photos', files, ...converted && { notice: svgNotice } }
        }
        case 'text':
        case 'svg-text': {
            // Rich clipboard HTML often collapses the newlines of source code.
            const plain = input.sources?.find(s => s.type === 'text' && s.subtype === 'text')
            const text = plain?.type === 'text' && plain.data.trim() ? plain.data : input.text
            const diagram = mermaidSource(text)
            if (diagram) {
                if (diagram.supported) {
                    try { return { type: 'diagram', content: await diagramContent(editor, { mermaid: diagram.source }) } }
                    catch { /* Keep the original source, including fences and comments. */ }
                }
                return { type: 'text', text, notice: 'Couldn’t convert this Mermaid diagram. Pasted the source as text.' }
            }
            if (svgSource.test(text)) {
                try { return { type: 'photos', files: [await svgToPng(text)], notice: svgNotice } }
                catch { return { type: 'text', text, notice: 'Couldn’t convert this SVG. Pasted the source as text.' } }
            }
            const html = input.type === 'text' && input.html
            return { type: 'text', text, ...!guest && html && { html } }
        }
    }
}

// SVG isn't a notebook asset. Decode a bounded, self-contained picture in
// image mode only. Never insert supplied markup into the live document.
async function svgToPng(source: string) {
    if (source.length > 1024 * 1024 || /<!DOCTYPE|<\?xml-stylesheet/i.test(source)) throw Error('Unsupported SVG')
    const doc = new DOMParser().parseFromString(source, 'image/svg+xml')
    const svg = doc.documentElement
    if (svg.localName !== 'svg' || doc.querySelector('parsererror,script,foreignObject,animate,animateMotion,animateTransform,set')) {
        throw Error('Invalid or active SVG')
    }
    for (const el of doc.querySelectorAll('*')) {
        for (const attr of el.attributes) {
            if (/^on/i.test(attr.localName) || (attr.localName === 'href' && !attr.value.startsWith('#'))) {
                throw Error('External content')
            }
        }
    }
    if (/@import|url\(\s*['"]?\s*[^#'"\s]/i.test(source)) throw Error('External style')
    if (!svg.hasAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    const blob = new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' })
    const url = URL.createObjectURL(blob)
    try {
        const image = new Image()
        image.src = url
        await image.decode()
        const { naturalWidth: w, naturalHeight: h } = image
        if (!w || !h || w > 8192 || h > 8192 || w * h > 16_777_216) throw Error('Invalid SVG size')
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        canvas.getContext('2d')!.drawImage(image, 0, 0, w, h)
        return await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject()))
    } finally {
        URL.revokeObjectURL(url)
    }
}

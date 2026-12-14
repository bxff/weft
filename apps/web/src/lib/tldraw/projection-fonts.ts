import { parse, type Font } from 'opentype.js'
import type { editorAssets } from './editor-assets'

const families = ['draw', 'sans', 'serif', 'mono'] as const
const styles = ['bold', 'italic', 'bold-italic'] as const
export type ProjectionFamily = (typeof families)[number]
export type ProjectionFontKey = ProjectionFamily | `${ProjectionFamily}:${(typeof styles)[number]}`

export function projectionFontKey(family: ProjectionFamily, bold = false, italic = false): ProjectionFontKey {
    return bold ? `${family}:${italic ? 'bold-italic' : 'bold'}` : italic ? `${family}:italic` : family
}

function faceOf(key: ProjectionFontKey) {
    const [family, variant] = key.split(':') as [ProjectionFamily, (typeof styles)[number]?]
    const suffix = variant === 'bold-italic' ? '_italic_bold' : variant === 'bold' ? '_bold' : variant === 'italic' ? '_italic' : ''
    return {
        asset: `tldraw_${family}${suffix}` as const,
        family: `tldraw_${family}`,
        style: variant?.includes('italic') ? 'italic' : 'normal',
        weight: variant?.includes('bold') ? 'bold' : 'normal',
    }
}

type Face = ReturnType<typeof faceOf>

function matchingLoadedFace(doc: Document, face: Face): boolean {
    // FontFaceSet.check() alone reports true even if a font never registered.
    // Require a successfully loaded face of the right weight and style, not
    // merely a layout that the browser can paint using a fallback.
    return Array.from(doc.fonts).some((font) =>
        font.family === face.family && font.style === face.style &&
        (font.weight === face.weight || font.weight === (face.weight === 'bold' ? '700' : '400')) &&
        font.status === 'loaded',
    )
}

async function ensureBrowserFace(doc: Document, face: Face, bytes: ArrayBuffer): Promise<void> {
    if (matchingLoadedFace(doc, face)) return
    // The SDK can report a failed FontFace as ready.
    const instance = new FontFace(face.family, bytes, { style: face.style, weight: face.weight })
    await instance.load()
    if (instance.status !== 'loaded') throw new Error('Projection browser face is not loaded')
    if (!matchingLoadedFace(doc, face)) doc.fonts.add(instance)
}

// Decode outlines on first use. Do not measure browser text in a fallback face.
export class ProjectionFontLoader {
    private readonly loaded = new Map<ProjectionFontKey, Font>()
    private readonly pending = new Map<ProjectionFontKey, Promise<Font | null>>()

    constructor(private readonly sources: typeof editorAssets.fonts) {}

    get(key: ProjectionFontKey): Font | undefined {
        return this.loaded.get(key)
    }

    ensure(key: ProjectionFontKey, doc: Document): Promise<Font | null> {
        const loaded = this.loaded.get(key)
        if (loaded) return Promise.resolve(loaded)
        const pending = this.pending.get(key)
        if (pending) return pending

        const face = faceOf(key)
        const work = this.load(key, face, doc).finally(() => this.pending.delete(key))
        this.pending.set(key, work)
        return work
    }

    private async load(key: ProjectionFontKey, face: Face, doc: Document): Promise<Font | null> {
        try {
            const url = this.sources[face.asset]
            const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), c => c.charCodeAt(0)).buffer
            const font = parse(bytes)
            await ensureBrowserFace(doc, face, bytes)
            this.loaded.set(key, font)
            return font
        } catch {
            return null
        }
    }
}

/** Docs renderer (build-time). Markdown -> HTML with Shiki syntax highlighting
 *  in the weft terminal palette, plus a heading TOC. */
import { Marked } from 'marked'
import matter from 'gray-matter'
import { createHighlighter, type Highlighter } from 'shiki'

const ORDER = ['index', 'library', 'editing', 'paired-sync', 'sync', 'self-hosting', 'self-hosting-operations', 'api', 'tools']
const figures = import.meta.glob<string>('./content/figures/*.svg', { query: '?raw', import: 'default', eager: true })
const raw = import.meta.glob('./content/*.md', { query: '?raw', import: 'default', eager: true }) as Record<
    string,
    string
>
const bySlug: Record<string, string> = {}
for (const [path, text] of Object.entries(raw)) {
    const slug = path.split('/').pop()!.replace(/\.md$/, '')
    bySlug[slug] = text
}

export const docSlugs = ORDER.filter((s) => s in bySlug)

/** Sidebar nav: slug + title (from frontmatter) + url, in order. */
export const docNav = docSlugs.map((slug) => {
    const { data } = matter(bySlug[slug]!)
    return {
        slug,
        title: (data.title as string) ?? slug,
        url: slug === 'index' ? '/docs' : `/docs/${slug}`,
    }
})

// Terminal syntax colors with contrast against the light documentation surface.
const weftTerminal = {
    name: 'weft-terminal',
    type: 'light' as const,
    colors: { 'editor.background': '#edf0f4', 'editor.foreground': '#344054' },
    settings: [
        { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: '#526073' } },
        {
            scope: ['keyword', 'storage', 'storage.type', 'storage.modifier', 'keyword.control', 'keyword.operator.new', 'keyword.operator.expression'],
            settings: { foreground: '#783e9a' },
        },
        {
            scope: ['string', 'string.quoted', 'string.template', 'constant.numeric', 'constant.language', 'constant.language.boolean', 'support.constant'],
            settings: { foreground: '#a32822' },
        },
        {
            scope: ['entity.name.type', 'entity.name.class', 'entity.name.namespace', 'support.type', 'support.class', 'entity.other.inherited-class'],
            settings: { foreground: '#234cac' },
        },
        {
            scope: ['variable.other.property', 'meta.object-literal.key', 'support.type.property-name', 'entity.name.tag'],
            settings: { foreground: '#0c6580' },
        },
        { scope: ['keyword.operator', 'punctuation', 'variable', 'variable.other', 'meta.brace'], settings: { foreground: '#344054' } },
        { scope: ['markup.inserted'], settings: { foreground: '#216b45' } },
        { scope: ['markup.deleted'], settings: { foreground: '#a32822' } },
    ],
}

let hlPromise: Promise<Highlighter> | null = null
function highlighter() {
    hlPromise ??= createHighlighter({
        themes: [weftTerminal],
        langs: ['typescript', 'javascript', 'json', 'bash', 'http', 'python'],
    })
    return hlPromise
}

const LANG_ALIAS: Record<string, string> = {
    ts: 'typescript',
    js: 'javascript',
    sh: 'bash',
    shell: 'bash',
    curl: 'bash',
    '': 'text',
}
const slugify = (s: string) =>
    s
        .toLowerCase()
        .replace(/<[^>]*>/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
const stripTags = (s: string) => s.replace(/<[^>]*>/g, '')
// decode entities parseInline emits (e.g. &#39;) to avoid double-escaping in TOC titles
const decodeEntities = (s: string) =>
    s
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')

export interface RenderedDoc {
    slug: string
    title: string
    description: string
    html: string
    toc: { title: string; url: string; depth: number }[]
}

export async function renderDoc(slug: string): Promise<RenderedDoc | null> {
    const src = bySlug[slug]
    return src ? renderMarkdownDoc(slug, src) : null
}

export async function renderMarkdownDoc(slug: string, src: string): Promise<RenderedDoc> {
    const { data, content } = matter(src)
    const hl = await highlighter()
    const toc: RenderedDoc['toc'] = []

    const md = new Marked({ gfm: true })
    md.use({
        renderer: {
            image({ href }) {
                // Only authored figures bundled at build time can become inline SVG.
                const drawing = figures['./content/' + href.replace(/^\.\//, '')]
                return drawing ? '<span class="wf-figure">' + drawing + '</span>' : false
            },
            code({ text, lang }: { text: string; lang?: string }) {
                const language = LANG_ALIAS[(lang ?? '').toLowerCase()] ?? (lang ?? 'text').toLowerCase()
                try {
                    return hl.codeToHtml(text, { lang: language, theme: 'weft-terminal' })
                } catch {
                    return hl.codeToHtml(text, { lang: 'text', theme: 'weft-terminal' })
                }
            },
            heading(token) {
                const inner = this.parser.parseInline(token.tokens)
                const id = slugify(stripTags(inner))
                if (token.depth === 2 || token.depth === 3) {
                    toc.push({ title: decodeEntities(stripTags(inner)), url: `#${id}`, depth: token.depth })
                }
                return `<h${token.depth} id="${id}">${inner}</h${token.depth}>`
            },
        },
    })

    const html = await md.parse(content, { async: true })
    return {
        slug,
        title: (data.title as string) ?? slug,
        description: (data.description as string) ?? '',
        html,
        toc,
    }
}

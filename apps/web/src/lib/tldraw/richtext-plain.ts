/**
 * TipTap text flattening for contour projection.
 * Blocks join by '\n' as a separator, not a terminator (a terminator adds a
 * phantom trailing newline and drops empty paragraphs, collapsing blank lines
 * on-device).
 */

const isTextBlock = (type: string | undefined) => type === 'paragraph' || type === 'heading'

export function textBlocksFromNode(node: unknown): string[] {
    const lines: string[] = []
    const inline = (n: unknown): string => {
        if (!n || typeof n !== 'object') return ''
        const t = n as { type?: string; text?: string; content?: unknown[] }
        if (t.type === 'text' && typeof t.text === 'string') return t.text
        if (t.type === 'hardBreak') return '\n'
        return Array.isArray(t.content) ? t.content.map(inline).join('') : ''
    }
    const walk = (n: unknown): void => {
        if (!n || typeof n !== 'object') return
        const b = n as { type?: string; content?: unknown[] }
        if (isTextBlock(b.type)) {
            lines.push(Array.isArray(b.content) ? b.content.map(inline).join('') : '')
            return
        }
        for (const c of b.content ?? []) walk(c)
    }
    walk(node)
    return lines
}

export function textFromNode(node: unknown): string {
    return textBlocksFromNode(node).join('\n')
}

/**
 * Canonicalize a TipTap doc for hashing/equality only (never for storage or
 * rendering). Two encodings that render identically must hash identically,
 * else the projection can re-mint glyphs when TipTap normalizes bare nodes.
 * Mirror the defaults of getSchema(richTextConfig.extensions). Keep direction,
 * explicit indentation (even zero), list numbering and non-default marks.
 */
export function canonicalRichText(rt: unknown): unknown {
    const canon = (n: unknown): unknown => {
        if (Array.isArray(n)) return n.map(canon)
        if (!n || typeof n !== 'object') return n
        const { type, attrs, ...rest } = n as { type?: string; attrs?: Record<string, unknown> }
        const out: Record<string, unknown> = { type }
        for (const [key, value] of Object.entries(rest).sort(byKey)) {
            if ((key === 'content' || key === 'marks') && Array.isArray(value) && !value.length && type !== 'doc') continue
            // ProseMirror restores unique marks in schema rank order.
            // Keep unknown/duplicate marks and all node sequences in order.
            if (key === 'marks' && Array.isArray(value) && value.length > 1) {
                const ranks = value.map(mark => markOrder.indexOf(mark?.type))
                if (!ranks.includes(-1) && new Set(ranks).size === value.length) {
                    out[key] = canon([...value].sort((a, b) => markOrder.indexOf(a.type) - markOrder.indexOf(b.type)))
                    continue
                }
            }
            out[key] = canon(value)
        }
        if (attrs) {
            const defaults = attributeDefaults.get(type ?? '')
            const filtered = Object.entries(attrs).filter(([key, value]) => {
                if (key === 'dir' && (value == null || value === 'auto')) return false
                return !defaults || !Object.hasOwn(defaults, key) || defaults[key] !== value
            }).sort(byKey)
            if (filtered.length) out.attrs = Object.fromEntries(filtered)
        }
        return out
    }
    return canon(rt)
}

const markOrder = ['highlight', 'link', 'bold', 'code', 'italic', 'strike', 'underline']
const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => a < b ? -1 : a > b ? 1 : 0
const attributeDefaults = new Map<string, Record<string, unknown>>([
    ['paragraph', { deviceIndent: null, deviceStyle: null }],
    ['heading', { deviceIndent: null, deviceStyle: null, level: 1 }],
    ['listItem', { deviceListDepthOffset: null }],
    ['taskItem', { checked: false, deviceListDepthOffset: null }],
    ['orderedList', { start: 1, type: null }],
    ['link', { href: null, target: '_blank', rel: 'noopener noreferrer nofollow', class: null, title: null }],
])

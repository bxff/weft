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
 * else the projection can re-mint glyphs when TipTap normalizes bare nodes
 * to carry default attrs. Drop only volatile defaults: `dir` everywhere, and
 * `deviceStyle` when null/absent (a non-null deviceStyle is a real
 * heading/checkbox/list style and must still affect the hash). Recurses
 * structurally; leaves text/marks untouched.
 */
export function canonicalRichText(rt: unknown): unknown {
    const canon = (n: unknown): unknown => {
        if (Array.isArray(n)) return n.map(canon)
        if (!n || typeof n !== 'object') return n
        const node = n as { attrs?: Record<string, unknown>; content?: unknown[]; [k: string]: unknown }
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(node)) {
            if (k === 'attrs') continue
            if (k === 'content') {
                out.content = canon(v)
                continue
            }
            out[k] = v
        }
        if (node.attrs) {
            const a: Record<string, unknown> = {}
            for (const [k, v] of Object.entries(node.attrs)) {
                if (k === 'dir') continue // 'auto' default, never meaningful for content
                if (k === 'deviceStyle' && (v === null || v === undefined)) continue // null == absent
                a[k] = v
            }
            if (Object.keys(a).length > 0) out.attrs = a
        }
        return out
    }
    return canon(rt)
}

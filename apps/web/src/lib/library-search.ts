import type { DocumentInfo } from '@weft/sync-engine'

export function tagKey(name: string): string {
    return name.normalize('NFKC').trim().toLowerCase()
}

function tagNames(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    const names = new Map<string, string>()
    for (const label of value) {
        if (typeof label !== 'string') continue
        const key = tagKey(label)
        if (key && !names.has(key)) names.set(key, label.trim())
    }
    return [...names.values()]
}

function deleted(doc: DocumentInfo): boolean {
    return 'deleted' in doc && doc.deleted === true
}

export function notebookHref(doc: DocumentInfo): string | undefined {
    const page = doc.pages.find(p => p.id === doc.lastOpenedPage) ?? doc.pages[0]
    if (page) return `/app/${encodeURIComponent(doc.id)}/${encodeURIComponent(page.id)}`
}

export function indexLibrary(documents: DocumentInfo[]) {
    const byId = new Map(documents.map(doc => [doc.id, doc]))
    const tags = new Map<string, string>()
    const remember = (names: string[]) => names.map(label => {
        const key = tagKey(label)
        if (!tags.has(key)) tags.set(key, label)
        return key
    })
    const entries = []
    for (const doc of documents) {
        if (deleted(doc)) continue
        const parents: string[] = []
        const seen = new Set([doc.id])
        let parentId = doc.parent
        while (parentId && parentId !== 'trash' && !seen.has(parentId)) {
            const parent = byId.get(parentId)
            if (parent?.type !== 'folder' || deleted(parent)) break
            seen.add(parentId)
            parents.unshift(parent.name)
            parentId = parent.parent
        }
        // A trashed folder may still have live-looking descendants in an old catalogue.
        if (parentId) continue
        const documentTags = tagNames(doc.nativeTags?.document)
        const pageTags = doc.nativeTags?.pages
        const pages = pageTags && Object.keys(pageTags).length ? doc.pages.flatMap((p, index) => {
            const labels = tagNames(Object.hasOwn(pageTags, p.id) ? pageTags[p.id] : undefined)
            if (!labels.length) return []
            return [{
                id: p.id,
                number: index + 1,
                href: `/app/${encodeURIComponent(doc.id)}/${encodeURIComponent(p.id)}`,
                labels,
                keys: remember(labels),
            }]
        }) : []
        entries.push({ doc, parents, title: tagKey(doc.name), documentTags, keys: remember(documentTags), pages })
    }
    return {
        entries,
        tags: [...tags].sort(([, left], [, right]) => left.localeCompare(right)),
    }
}

export function searchLibrary(index: ReturnType<typeof indexLibrary>, query: string, selectedTag: string) {
    const terms = tagKey(query).split(/\s+/u).filter(Boolean)
    const results = []
    for (const entry of index.entries) {
        const matches = (keys: string[]) =>
            (!selectedTag || keys.includes(selectedTag)) &&
            terms.every(term => entry.title.includes(term) || keys.some(key => key.includes(term)))
        const documentMatch = matches(entry.keys)
        const pages = entry.pages.filter(p => matches(p.keys) &&
            (selectedTag || terms.some(term => p.keys.some(key => key.includes(term)))))
        if (documentMatch || pages.length) results.push({ ...entry, documentMatch, pages })
    }
    return results.sort((a, b) => a.doc.name.localeCompare(b.doc.name) || a.doc.id.localeCompare(b.doc.id))
}

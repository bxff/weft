import type { Library } from '../../../../device/revisions/client'

export type Item = ReturnType<Library['list']>[number]
type Catalogue = NonNullable<Awaited<ReturnType<Library['searchPages']>>>
export const key = (s: string) => s.normalize('NFKC').trim().toLowerCase()

function tags(rows: unknown) {
    const labels = new Map<string, string>()
    if (Array.isArray(rows)) for (const row of rows) {
        const name = typeof row === 'string' ? row : row?.name
        if (typeof name === 'string' && key(name) && !labels.has(key(name))) labels.set(key(name), name.trim())
    }
    return labels
}

export function indexPages(revision: string, source: Catalogue, local?: string) {
    const byPage = new Map<string, unknown[]>()
    if (Array.isArray(source.pageTags)) for (const tag of source.pageTags) {
        if (typeof tag?.pageId !== 'string') continue
        if (!byPage.has(tag.pageId)) byPage.set(tag.pageId, [])
        byPage.get(tag.pageId)!.push(tag)
    }
    const pages = source.pages.flatMap(({ id, name, text }, i) => {
        const labels = tags(byPage.get(id))
        return labels.size || name || text ? [{ id, number: i + 1, name, labels, text: key(name + ' ' + text) }] : []
    })
    return { revision, local, tips: source.tips, labels: tags(source.tags), pages, partial: source.partial }
}

export type Index = Map<string, ReturnType<typeof indexPages>>

export function catalogue(entries: Map<string, Item>, index: Index) {
    const filters = new Map<string, string>()
    const files = []
    for (const item of entries.values()) {
        if (item.excluded || item.trashed) continue
        const row = index.get(item.document)
        const data = !item.availability && row?.revision === item.listingRevision ? row : undefined
        const labels = data?.labels ?? tags(item.metadata.tags)
        const pages = data?.pages ?? []
        for (const [id, tag] of labels) filters.set(id, tag)
        for (const page of pages) for (const [id, tag] of page.labels) filters.set(id, tag)
        files.push({ item, title: key(item.metadata.visibleName), labels, pages })
    }
    return { files, filters: [...filters].sort((a, b) => a[1].localeCompare(b[1])) }
}

export function searchLibrary(index: ReturnType<typeof catalogue>, query: string, tag: string, kind: string) {
    const terms = key(query).split(/\s+/u).filter(Boolean)
    const matches = []
    for (const file of index.files) {
        const { item, title, labels } = file
        if (kind === 'pinned' ? !item.metadata.pinned : kind && item.kind !== kind) continue
        const fields = [title, ...labels.keys()]
        const rest = terms.filter(term => !fields.some(value => value.includes(term)))
        const tagged = !tag || labels.has(tag)
        // Terms on separate pages must never combine into a match.
        const pages = file.pages.filter(p => {
            if (!tagged && !p.labels.has(tag)) return false
            const has = (term: string) => p.text.includes(term) || [...p.labels.keys()].some(t => t.includes(term))
            return rest.every(has) && (p.labels.has(tag) || terms.some(has))
        })
        if (pages.length || tagged && !rest.length) matches.push({ ...file, pages })
    }
    return matches.sort((a, b) => a.title.localeCompare(b.title) || a.item.document.localeCompare(b.item.document))
}

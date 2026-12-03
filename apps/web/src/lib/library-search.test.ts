import { expect, test } from 'bun:test'
import type { DocumentInfo } from '@weft/sync-engine'
import { indexLibrary, notebookHref, searchLibrary } from './library-search'

const docs: DocumentInfo[] = [
    { id: 'folder', name: 'Coursework', type: 'folder', parent: '', pages: [] },
    {
        id: 'a', name: 'Café Notes', parent: 'folder', type: 'notebook',
        pages: [{ id: 'p1' }, { id: 'p2' }], lastOpenedPage: 'p1',
        nativeTags: { document: ['Travel'], pages: { p2: ['Exam review'], removed: ['Retired'] } },
    },
    { id: 'hidden', name: 'Hidden', parent: 'trash', type: 'folder', pages: [] },
    {
        id: 'b', name: 'Hidden notes', parent: 'hidden', type: 'notebook',
        pages: [{ id: 'p1' }], nativeTags: { document: ['Secret'] },
    },
]

test('notebook names match across folders with case and Unicode normalization', () => {
    const [result] = searchLibrary(indexLibrary(docs), 'NOTES Cafe\u0301', '')
    expect(result.doc.id).toBe('a')
    expect(result.parents).toEqual(['Coursework'])
    expect(result.pages).toEqual([])
    expect(notebookHref(result.doc)).toBe('/app/a/p1')
})

test('tag searches return the exact page and leave trashed or retired content out', () => {
    const index = indexLibrary(docs)
    expect(index.tags.map(([key]) => key)).toEqual(['exam review', 'travel'])
    const [pageMatch] = searchLibrary(index, 'café exam', '')
    expect(pageMatch.documentMatch).toBe(false)
    expect(pageMatch.pages.map(page => [page.href, page.number])).toEqual([['/app/a/p2', 2]])
    expect(searchLibrary(index, '', 'exam review')[0].pages[0].href).toBe('/app/a/p2')
    expect(searchLibrary(index, '', 'travel')[0].documentMatch).toBe(true)
    expect(searchLibrary(index, 'hidden notes', '')).toEqual([])
    expect(searchLibrary(index, 'retired', '')).toEqual([])
})

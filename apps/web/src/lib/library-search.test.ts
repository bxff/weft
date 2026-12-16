import { expect, test } from 'bun:test'
import { catalogue, indexPages, searchLibrary, type Item } from './library-search'

const file: Item = { document: 'n', metadata: { visibleName: 'Trip plans', pinned: true }, kind: 'notebook', listingRevision: 'v1' }
const pages = [{ id: 'first', name: '', text: 'Train times' }, { id: 'second', name: 'Café', text: 'Packing list' }]
const data = { tips: [], tags: [{ name: ' Travel ' }, { name: 'TRAVEL' }, null], partial: false, pages,
    pageTags: [{ name: 'Exam review', pageId: 'second' }, { name: 'Old', pageId: 'gone' }] }
const index = new Map([['n', indexPages('v1', data)]])
const forFile = (item: Item) => catalogue(new Map([['n', item]]), index)

test('title, document tag and one live page may satisfy a search together', () => {
    const db = forFile(file)
    expect(db.filters).toEqual([['exam review', 'Exam review'], ['travel', 'Travel']])
    const hits = searchLibrary(db, 'TRIP travel packing cafe\u0301', 'exam review', 'pinned')
    expect(hits[0]?.pages.map(p => p.number)).toEqual([2])
    expect(searchLibrary(db, 'train packing', '', '')).toEqual([])
    expect(searchLibrary(db, 'trip', 'exam', '')).toEqual([])
    expect(searchLibrary(db, 'trip', '', 'pdf')).toEqual([])
    expect(searchLibrary(db, 'plans trip', '', '')[0]?.pages).toEqual([])
})

test('changed, paused, held and trashed books never expose a stale match', () => {
    expect(forFile({ ...file, listingRevision: 'v2' }).filters).toEqual([])
    expect(forFile({ ...file, availability: 'tablet' }).filters).toEqual([])
    expect(forFile({ ...file, excluded: 'folder' }).files).toEqual([])
    expect(forFile({ ...file, trashed: true }).files).toEqual([])
    const cleared = indexPages('v1', { ...data, tags: [], pageTags: [] })
    expect(catalogue(new Map([['n', file]]), new Map([['n', cleared]])).filters).toEqual([])
})

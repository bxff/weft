// Recheck three disposable Paper Pro notebooks, with no network, device,
// fixture writes, alignment search or generated reference images.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { linearizeRootText, RmDocument } from '@weft/rm-format'
import { inArchive } from '../src/lib/book-archive'
import { checkPaths, paintStreams, tool } from './tablet-paths'
import { camera, checkModel, compareRegions, digest, fixture, readInk, sampleScreen, type Crop } from './tablet-pixels'
import { books, crops } from '../../../fixtures/tldraw-compact/manifest.json'
import words from '../../../fixtures/tldraw-compact/words.json'

const dir = resolve(import.meta.dir, '../../../fixtures/tldraw-compact')
const read = fixture(dir)
const references = { ...crops, ...words.crops }
type Page = typeof books[number]['pages'][number]
const verified = new Map<string, Page>()

function raster(file: string, page: number, { width, height, x, y, scale }: Crop) {
    const png = tool('pdftoppm', [
        '-f', String(page), '-singlefile', '-r', String(227 * scale),
        '-x', String(Math.round(702 * scale - x)), '-y', String(Math.round(-y)),
        '-W', String(width), '-H', String(height), '-png', file,
    ])
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height])
    const rgb = tool('magick', ['png:-', '-depth', '8', 'rgb:-'], png)
    assert.equal(rgb.length, 3 * width * height)
    return rgb
}

// Camera and SDK PNG are shared only for byte-identical input pairs.
function checkCrop(file: string, page: number, key: string) {
    const crop = references[key as keyof typeof references]
    const { width, height } = crop
    const sdk = read.rgb(key + '.sdk.png', crop.sha256, crop)
    const pdf = raster(file, page, crop)
    const matched = compareRegions(sdk, pdf, crop, { minimum: true })
    const stats = matched.region(0, 0, width, height)
    let union = 0, intersection = 0
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const a = matched.dark(sdk, x, y), b = matched.dark(pdf, x - 24, y - 18)
        if (a || b) union++
        if (a && b) intersection++
    }
    const shifted = intersection / union
    assert(stats.iou > shifted + 0.35)
    return { crop, sdk, stats: { ...stats, shifted } }
}

function checkScreen(group: string, bytes: Uint8Array, screen: Buffer, crop: Crop, sdk: Buffer) {
    const local = checkModel(readInk(bytes), screen)
    const grid = group === 'edges'
    assert(local.changed <= (grid ? 6 : 88) && local.peak <= (grid ? 36 : 2))
    assert.equal(local.maskDelta, 0)
    assert(local.shifted > 12000 && local.over8 <= (grid ? 2 : 0))
    const actual = sampleScreen(screen, crop)
    // Keep the red-channel threshold used for all earlier physical screens.
    const raw = compareRegions(sdk, actual, crop).region(0, 0, crop.width, crop.height)
    assert(raw.iou >= (grid ? 0.728 : 0.806) && raw.extra === 0)
    assert.equal(raw.miss, grid ? 286 : 0)
    assert(raw.shifted > 15000)
    console.log(group, { local, sdkToScreen: raw })
}

function checkTyped(doc: RmDocument, file: string, page: number) {
    const paragraphs = linearizeRootText(doc.rootTextBlock!.text)
    const lines = Array.from({ length: 7 }, (_, index) => 'Row ' + (index + 1))
    assert.deepEqual(paragraphs.map(p => p.spans.map(s => s.text).join('')), lines)
    const text = tool('pdftotext', ['-f', String(page), '-l', String(page), file, '-']).toString()
    lines[5] = '◦ Row 6'
    assert.deepEqual(text.trim().split(/\n+/), lines)
    // The stock media box ends just inside the nominal 1,404-unit page.
    return raster(file, page, { width: Math.ceil(445 * 227 / 72), height: 950, x: 702, y: 0, scale: 1 })
}

assert.deepEqual(books.map(b => [b.name, b.pages.length]), [['compact', 24], ['edges', 4]])
assert.equal(words.book.name, 'words')
assert.deepEqual(words.book.pages.map(p => p.name), ['firefox', 'chromium', 'webkit']
    .flatMap(engine => [engine, engine + 'Before', engine + 'Moved']))
for (const book of [...books, { ...words.book, screen: null }]) {
    const { name, pages } = book
    assert(name === 'compact' || name === 'edges' || name === 'words')
    const archive = read.checked(name + '.rmdoc', book.archive)
    read.checked(name + '.pdf', book.pdf)
    const screen = book.screen !== null ? read.rgb(name + '.screen.png', book.screen, camera) : undefined
    assert.equal(!!screen, name !== 'words')
    const file = resolve(dir, name + '.pdf')
    const output = paintStreams(file, name)
    assert.equal(output.length, pages.length)
    assert.deepEqual(book.devicePageSha256, pages.map(p => p.sha256))

    let strokes = 0, samples = 0, variable = 0, highlights = 0, peak = 0
    const columns: Buffer[] = []
    const scores = new Map<string, ReturnType<typeof checkCrop>['stats']>()
    const paths = new Map<string, string[]>()
    await inArchive(new Blob([Uint8Array.from(archive)]), new AbortController().signal, async zip => {
        const index = [...zip.names].find(path => path.endsWith('.content'))!
        const doc = index.slice(0, -8)
        const ids = JSON.parse(new TextDecoder().decode(await zip.read(index, 65536))).cPages.pages
        assert.equal(ids.length, pages.length)
        assert.deepEqual(zip.names, new Set([index, doc + '.metadata',
            ...ids.map(({ id }: { id: string }) => doc + '/' + id + '.rm')]))
        for (const [i, p] of pages.entries()) {
            const bytes = await zip.read(doc + '/' + ids[i].id + '.rm', 2 << 20)
            assert.equal(digest(bytes), p.sha256)
            assert.equal(bytes.length, p.bytes)
            const page = RmDocument.parse(bytes, { strictFraming: true })
            assert.equal(page.blocks.filter(b => b.type === 'sceneLineItem').length, p.records)
            const result = output[i]!
            if (!p.lines) {
                assert.deepEqual([name, i, p.name], ['compact', 22 + columns.length, columns.length ? 'columnRaw' : 'column'])
                assert.deepEqual([p.records, p.points, result.length, readInk(bytes).length], [0, 0, 0, 0])
                columns.push(checkTyped(page, file, i + 1))
                continue
            }
            const checked = checkPaths(page, result, name)
            assert.deepEqual([checked.painted, checked.samples], [p.lines, p.points])
            strokes += checked.painted
            samples += checked.samples
            variable += checked.variable
            highlights += checked.highlights
            peak = Math.max(peak, checked.maximumError)
            paths.set(p.name, result)
            verified.set(name + '/' + p.name, p)
            if (p.sdk) {
                const { sdk, crop, stats } = checkCrop(file, i + 1, p.sdk)
                scores.set(p.name, stats)
                // Only the old Firefox script board has ink more than
                // two pixels beyond the original browser foreground.
                assert.equal(stats.extra, name === 'words' && p.name === 'firefoxBefore' ? 54 : 0)
                if (!i && screen) checkScreen(name, bytes, screen, crop, sdk)
                console.log(name, p.name, p.lines, p.records, p.points, bytes.length, JSON.stringify(stats))
            }
            if (!i) {
                // Damage only in-memory copies. The same verifier must reject
                // dropping a path, changing its RGB or moving one sample.
                assert.throws(() => checkPaths(page, result.slice(0, -1), name))
                const first = result[0]!
                const recolored = first.replace(/rg [\d.]+ [\d.]+ [\d.]+ RG/, 'rg 1 0 1 RG')
                const shifted = first.replace(/0 0 m [-\d.]+ /, '0 0 m 0 ')
                for (const bad of [recolored, shifted]) {
                    assert.notEqual(bad, first)
                    assert.throws(() => checkPaths(page, [bad, ...result.slice(1)], name))
                }
            }
        }
    })
    console.log(name, { strokes, samples, variable, highlights, peak })
    if (name === 'words') {
        assert.deepEqual([strokes, samples, variable, highlights], [1106, 70053, 0, 0])
        assert.equal(scores.size, 6)
        for (const engine of ['firefox', 'chromium', 'webkit']) {
            const before = scores.get(engine + 'Before')!, after = scores.get(engine)!
            const ref = 'words-' + engine
            const original = verified.get('words/' + engine + 'Before')!, revised = verified.get('words/' + engine)!
            assert.equal(original.sdk, ref)
            assert.equal(revised.sdk, ref)
            assert(revised.lines < original.lines && revised.points < original.points && revised.bytes < original.bytes)
            assert(after.iou > before.iou && after.mae < before.mae && after.miss === 0)
            assert.notDeepEqual(paths.get(engine), paths.get(engine + 'Moved'))
        }
        continue
    }
    assert.deepEqual([strokes, samples, variable, highlights],
        name === 'compact' ? [9856, 116462, 312, 32] : [1554, 17992, 0, 0])
    if (name === 'compact') {
        assert.equal(columns.length, 2)
        assert(columns[0]!.equals(columns[1]!))
        assert.deepEqual(paths.get('cancel'), paths.get('cancelBefore'))
        assert.deepEqual(paths.get('move'), paths.get('moveBefore'))
        assert.deepEqual(paths.get('move'), paths.get('lostFocusBefore'))
        assert.notDeepEqual(paths.get('cancel'), paths.get('move'))
        assert.equal(scores.size, 10)
        // The list loses a little exact overlap even though it closes gaps.
        assert(scores.get('list')!.iou < scores.get('listBefore')!.iou)
        assert.equal(scores.get('list')!.miss, 0)
        assert(scores.get('letters')!.iou > 0.884 && scores.get('solid')!.iou > 0.989)
        assert(scores.get('hatch')!.iou > 0.856)
    } else {
        assert.equal(scores.size, 4)
        for (const key of ['grid', 'resize']) {
            const a = scores.get(key + 'Before')!, b = scores.get(key)!
            assert(b.iou > a.iou && b.mae < a.mae && b.miss * 5 < a.miss)
            assert(b.iou > 0.849 && b.miss <= (key === 'grid' ? 168 : 130))
        }
    }
}

// Only the two endpoints of the resize belong in the five-pair total.
assert.equal(verified.get('compact/resize')!.sha256, verified.get('edges/resizeBefore')!.sha256)
const keys = ['letters', 'list', 'solid', 'hatch', 'resize']
function totals(before: boolean) {
    const pages = keys.map(key => {
        const p = verified.get((!before && key === 'resize' ? 'edges/' : 'compact/') + key + (before ? 'Before' : ''))!
        assert.equal(p.sdk, key)
        return p
    })
    return { live: pages.reduce((n, p) => n + p.lines, 0), bytes: pages.reduce((n, p) => n + p.bytes, 0) }
}
const before = totals(true), after = totals(false)
assert.deepEqual(before, { live: 3025, bytes: 781113 })
assert.deepEqual(after, { live: 509, bytes: 535905 })
console.log({ before, after })

// Only the desktop owner runs this code. Packages can supply one record.
import { inspectInk } from '../../device/revisions/import-book'
import { crdtIdEquals, isEndMarker, lww, RmDocument, ROOT_ID } from '../../packages/rm-format/src/index'

export type Action = Readonly<{ tag: string; title: string; layout: 'pages' | 'layers' }>
export type Offer = { bytes: Uint8Array; approved: string }

const builtin: Action = Object.freeze({ tag: 'Collect', title: 'Collected pages', layout: 'pages' })
const label = (s: unknown) => typeof s === 'string' && s.length <= 32 && /^[A-Za-z][A-Za-z0-9]*( [A-Za-z0-9]+)*$/.test(s)

// The digest is an owner decision supplied independently of the package.
// One canonical representation rules out duplicate keys and ignored fields.
export function approvedAction(offer?: Offer): Action | undefined {
    if (offer === undefined) return builtin
    if (!(offer?.bytes instanceof Uint8Array) || !offer.bytes.length || offer.bytes.length > 256) return
    const raw = Buffer.from(offer.bytes)
    if (new Bun.CryptoHasher('sha256').update(raw).digest('hex') !== offer.approved) return
    try {
        const { format, tag, title, layout } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
        if (format !== 'weft.page-action/1' || !label(tag) || !label(title) || tag.toLowerCase() === 'collect' ||
            layout !== 'pages' && layout !== 'layers') return
        if (!raw.equals(Buffer.from(JSON.stringify({ format, tag, title, layout }) + '\n'))) return
        return Object.freeze({ tag, title, layout })
    } catch { return }
}

function requireFlat(valid: unknown): asserts valid {
    if (!valid) throw Error('This selection cannot be compared as layers.')
}

// Both inputs have already passed the page checks for Collect. Rebuilding a
// layer has a stricter requirement. Every line must be live and directly
// attached to the one visible layer. Never copy CRDT links between pages.
function lines(doc: RmDocument) {
    const id = doc.layers()[0]!.nodeId
    const nodes = doc.blocks.filter(b => b.type === 'treeNode')
    const groups = doc.blocks.filter(b => b.type === 'sceneGroupItem')
    const trees = doc.blocks.filter(b => b.type === 'sceneTree')
    requireFlat(nodes.length === 2 && nodes.every(b => b.visible.value) && !crdtIdEquals(id, ROOT_ID) &&
        nodes.some(b => crdtIdEquals(b.nodeId, ROOT_ID)) && nodes.some(b => crdtIdEquals(b.nodeId, id)))
    requireFlat(trees.length === 1 && crdtIdEquals(trees[0]!.treeId, id) && crdtIdEquals(trees[0]!.parentId, ROOT_ID))
    requireFlat(groups.length === 1 && groups[0]!.deletedLength === 0 && crdtIdEquals(groups[0]!.parentId, ROOT_ID))
    for (const b of doc.blocks) {
        if (b.type === 'sceneInfo') requireFlat(b.rootDocumentVisible?.value && b.backgroundVisible?.value &&
            isEndMarker(b.currentLayer.value))
        requireFlat(b.type !== 'sceneTombstoneItem')
    }
    // appendLines emits v2 points. Copying v1 lines into those records
    // would silently round fractional width, pressure, direction and speed.
    const items = doc.blocks.filter(b => b.type === 'sceneLineItem')
    requireFlat(items.length > 0 && items.length <= 1024 && items.every(b => crdtIdEquals(b.parentId, id) &&
        b.version.current === 2 && !b.deletedLength && b.line && !b.line.moveId))
    const entries = doc.tree().get(id)?.children.entries()
    requireFlat(entries && entries.length === items.length)
    return entries.map(([, line]) => {
        requireFlat(line.kind === 'line')
        return line
    })
}

export function compareDrafts(pages: RmDocument[], positions: readonly number[]) {
    requireFlat(pages.length === 2 && positions.length === 2)
    const left = lines(pages[0]!), right = lines(pages[1]!)
    requireFlat([...left, ...right].reduce((count, line) => count + line.points.length, 0) <= 65_536)
    const authorUuid = crypto.randomUUID()
    const comparison = RmDocument.empty(authorUuid)
    const parentId = comparison.defaultLayerId()!
    const first = comparison.blocks.find(b => b.type === 'treeNode' && crdtIdEquals(b.nodeId, parentId))
    requireFlat(first?.type === 'treeNode')
    first.label = lww(comparison.nextId(authorUuid), 'Page ' + positions[0])
    comparison.appendLines(left, { authorUuid, parentId })
    const second = comparison.createLayer('Page ' + positions[1], { authorUuid })
    comparison.appendLines(right, { authorUuid, parentId: second })
    requireFlat(comparison.setLayerVisible(second, false, { authorUuid }))
    comparison.createLayer('Notes', { authorUuid })
    const ink = comparison.serialize()
    requireFlat(ink.length <= 2 << 20 && inspectInk(ink, 'note') === ink)
    requireFlat(Buffer.from(ink).equals(RmDocument.parse(ink, { strictFraming: true }).serialize()))
    return ink
}

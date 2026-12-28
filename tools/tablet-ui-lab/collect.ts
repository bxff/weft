// A desktop-only experiment. Tags select pages. Only a separate, fresh
// owner action can authorize creating a new notebook. No tablet API here.
import { RmDocument, Pen, PenColor, isEndMarker, type RmBlock } from '../../packages/rm-format/src/index'
import { document_pages } from '../../device/target/revisions/weft_revisions.js'
import { inspectInk } from '../../device/revisions/import-book'
import { approvedAction, compareDrafts, type Action, type Offer } from './actions'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const decoder = new TextDecoder('utf-8', { fatal: true })
const maxContent = 256 << 10
const maxPage = 2 << 20

function check(condition: unknown): asserts condition {
    if (!condition) throw Error('Unavailable or changed. Review the source again.')
}

// No case folding, fuzzy matching or interpreting tag text as a command.
// Native metadata is a data format, not a guaranteed firmware API.
export function selectedPages(bytes: Uint8Array, name = 'Collect') {
    check(bytes.byteLength > 0 && bytes.byteLength <= maxContent)
    const doc = JSON.parse(decoder.decode(bytes))
    check(doc?.fileType === 'notebook' && doc.formatVersion === 2 && doc.orientation === 'portrait')
    check(Array.isArray(doc.cPages?.pages) && doc.cPages.pages.length <= 512)
    const ids = document_pages(bytes)
    check(ids.length > 0 && ids.length <= 512 && ids.length === doc.pageCount &&
        ids.every(id => uuid.test(id)) && new Set(ids).size === ids.length)
    const tags: unknown = doc.pageTags === undefined ? [] : doc.pageTags
    check(Array.isArray(tags) && tags.length <= 1024)
    const chosen = new Set<string>()
    for (const tag of tags) {
        check(tag && typeof tag.name === 'string' && typeof tag.pageId === 'string' &&
            Object.keys(tag).every(key => ['name', 'pageId', 'timestamp'].includes(key)) &&
            (tag.timestamp === undefined || Number.isSafeInteger(tag.timestamp) && tag.timestamp >= 0))
        if (tag.name !== name) continue
        check(ids.includes(tag.pageId) && !chosen.has(tag.pageId))
        chosen.add(tag.pageId)
    }
    check(chosen.size <= 16)
    return ids.flatMap((id, i) => {
        if (!chosen.has(id)) return []
        const matches = doc.cPages.pages.filter((p: {id: string}) => p.id === id)
        check(matches.length === 1 && matches[0].template?.value === 'Blank' && matches[0].redir === undefined)
        return [{ id, position: i + 1 }]
    })
}

const versions: Partial<Record<RmBlock['type'], number>> = {
    authorIds: 1, migrationInfo: 1, pageInfo: 1, sceneTree: 1, treeNode: 2,
    sceneInfo: 1, sceneGroupItem: 1, sceneLineItem: 2, sceneTombstoneItem: 1,
}

// The stock test pages pair a 1/1 author table with this *exact* scene
// metadata. See scene_metadata in device/revisions/src/codec/page.rs.
// Keep all clocks and the orientation. Round-trip alone would let arbitrary
// trailing records through. Even another valid viewport needs a new review.
const portrait = Buffer.from(
    '6c280000001f00002c20000000' + '00'.repeat(32) +  // empty camera
    '7c100000000000000000f095400000000000409d40' +     // 1404 x 1872
    '8c01180000001f00002c100000000000000000f095400000000000409d40' +
    '9c01090000001f000e2c0100000001', 'hex')

function standalone(bytes: Uint8Array) {
    check(bytes.length > 0 && bytes.length <= maxPage)
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    check(doc.blocks.length <= 8192)
    const tables = doc.blocks.filter(b => b.type === 'authorIds')
    const scenes = doc.blocks.filter(b => b.type === 'sceneInfo')
    check(tables.length === 1 && scenes.length <= 1)
    const table = tables[0]!, scene = scenes[0]
    const stock = table.version.current === 1
    check(table.version.min === table.version.current)
    if (stock) {
        check(scene && scene.version.min === 0 && scene.version.current === 1 &&
            scene.paperSize && scene.backgroundVisible?.value && scene.rootDocumentVisible?.value &&
            isEndMarker(scene.currentLayer.timestamp) && isEndMarker(scene.currentLayer.value) &&
            isEndMarker(scene.backgroundVisible.timestamp) && isEndMarker(scene.rootDocumentVisible.timestamp) &&
            portrait.equals(scene.extraData))
    }
    check(doc.blocks.every(b => {
        const limit = versions[b.type]
        if (b.type === 'sceneLineItem' && b.line) {
            const { tool, color, points, thicknessScale, startingLength } = b.line
            check(thicknessScale >= 0.01 && thicknessScale <= 10 && startingLength === 0)
            check((tool === Pen.FINELINER_2 || tool === Pen.BALLPOINT_2) &&
                (color === PenColor.BLACK || color === PenColor.BLUE) && points.length > 0 &&
                points.every(p => Math.abs(p.x) <= 702 && p.y >= 0 && p.y <= 1872 && p.width <= 4096))
        }
        if (b.type === 'sceneTombstoneItem' && b.__wireType !== undefined) return false
        return limit !== undefined && b.version.current <= limit && b.version.min <= b.version.current &&
            !b.headerExtension?.length && (!b.extraData.length || stock && b === scene) &&
            !('extraValueData' in b && b.extraValueData.length)
    }))
    const [width, height] = scene?.paperSize ?? [1404, 1872]
    check(width === 1404 && height === 1872)
    check(!doc.anchoredGroups().length && doc.layers().length === 1 && doc.layers()[0]?.visible)
    check(inspectInk(bytes, 'loose') === bytes)
    const verified = doc.serialize()
    check(verified.length === bytes.length && verified.every((b, i) => b === bytes[i]))
    return doc
}

export interface Snapshot {
    library: string
    document: string
    // Source content, ink and directory identity at one observed point.
    revision: string
    content: Uint8Array
}

export interface Host {
    snapshot(): Promise<Snapshot>
    read(revision: string, id: string): Promise<{ ink: Uint8Array; overlay?: Uint8Array }>
    // Prepare and open the archive first. Hand off a synchronous dispatch
    // into the SDK while the archive is still open. No earlier writes.
    prepare(pages: Uint8Array[], ready: (issue: () => Promise<string>) => Promise<string>): Promise<string>
}

type Session = { library: string; document: string; action: Action; expires: number; reviewing: boolean }

// One owner observation can produce at most one review and one send attempt.
// In-memory only. Restart begins disarmed. Re-arm requires an explicit operator.
export class Collection {
    private session?: Session
    constructor(private now = () => performance.now()) {}

    observe(profile: string, unlocked: boolean, library: string, document: string, offer?: Offer) {
        this.revoke()
        if ((profile === 'lab-a/tags-v2' || profile === 'lab-b/tags-v2') && unlocked === true &&
            /^[0-9a-f]{32}$/.test(library) && uuid.test(document)) {
            const action = approvedAction(offer)
            if (action) this.session = { library, document, action, expires: this.now() + 60_000, reviewing: false }
        }
    }

    revoke() { delete this.session }

    async review(host: Host) {
        const ticket = this.session
        if (!ticket || ticket.reviewing || this.now() >= ticket.expires) return
        ticket.reviewing = true
        const active = () => check(this.session === ticket && this.now() < ticket.expires)
        const read = async () => {
            active()
            const snapshot = await host.snapshot()
            active()
            check(snapshot.library === ticket.library && snapshot.document === ticket.document &&
                typeof snapshot.revision === 'string' && snapshot.revision.length > 0)
            const bytes = snapshot.content
            check(bytes instanceof Uint8Array && bytes.byteLength <= maxContent)
            const content = new Uint8Array(bytes)
            return { revision: snapshot.revision, pages: selectedPages(content, ticket.action.tag), content }
        }
        const initial = await read()
        active()
        const compare = ticket.action.layout === 'layers'
        if (!initial.pages.length || compare && initial.pages.length !== 2) return
        const positions = Object.freeze(initial.pages.map(page => page.position))
        let spent = false
        return Object.freeze({
            action: ticket.action, positions,
            confirm: async () => {
                check(!spent)
                spent = true
                const copies: Uint8Array[] = []
                const drafts: RmDocument[] = []
                let size = 0
                for (const { id } of initial.pages) {
                    active()
                    const { ink, overlay } = await host.read(initial.revision, id)
                    active()
                    check(overlay === undefined && ink.length <= maxPage && (size += ink.length) <= 8 << 20)
                    const copy = new Uint8Array(ink)
                    const page = standalone(copy)
                    if (compare) drafts.push(page)
                    else copies.push(copy)
                }
                if (compare) copies.push(compareDrafts(drafts, positions))
                active()
                return host.prepare(copies, async issue => {
                    const fresh = await read()
                    active()
                    check(fresh.revision === initial.revision && fresh.content.length === initial.content.length &&
                        fresh.content.every((value, i) => value === initial.content[i]))
                    this.revoke()
                    return issue()
                })
            },
        })
    }
}

// A desktop-only experiment. Tags select pages. Only a separate, fresh
// owner action can authorize creating a new notebook. No tablet API here.
import { RmDocument, Pen, PenColor, type RmBlock } from '../../packages/rm-format/src/index'
import { document_pages } from '../../device/target/revisions/weft_revisions.js'
import { inspectInk } from '../../device/revisions/import-book'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const decoder = new TextDecoder('utf-8', { fatal: true })
const maxPage = 2 << 20

function check(condition: unknown): asserts condition {
    if (!condition) throw Error('Unavailable or changed. Review the source again.')
}

// No case folding, fuzzy matching or interpreting tag text as a command.
// Native metadata is a data format, not a guaranteed firmware API.
export function selectedPages(bytes: Uint8Array) {
    check(bytes.byteLength > 0 && bytes.byteLength <= 256 << 10)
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
        if (tag.name !== 'Collect') continue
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
    authorIds: 0, migrationInfo: 1, pageInfo: 1, sceneTree: 1, treeNode: 2,
    sceneInfo: 1, sceneGroupItem: 1, sceneLineItem: 2, sceneTombstoneItem: 1,
}

function standalone(bytes: Uint8Array) {
    check(bytes.length > 0 && bytes.length <= maxPage)
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    check(doc.blocks.length <= 8192 && doc.blocks.every(b => {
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
            !b.headerExtension?.length && !b.extraData.length && !('extraValueData' in b && b.extraValueData.length)
    }))
    const scenes = doc.blocks.filter(b => b.type === 'sceneInfo')
    const [width, height] = scenes[0]?.paperSize ?? [1404, 1872]
    check(scenes.length <= 1 && width === 1404 && height === 1872)
    check(!doc.anchoredGroups().length && doc.layers().length === 1 && doc.layers()[0]?.visible)
    check(inspectInk(bytes, 'loose') === bytes)
    const verified = doc.serialize()
    check(verified.length === bytes.length && verified.every((b, i) => b === bytes[i]))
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

type Session = { library: string; document: string; expires: number; reviewing: boolean }

// One owner observation can produce at most one review and one send attempt.
// In-memory only. Restart begins disarmed. Re-arm requires an explicit operator.
export class Collection {
    private session?: Session
    constructor(private now = () => performance.now()) {}

    observe(profile: string, unlocked: boolean, library: string, document: string) {
        this.revoke()
        if ((profile === 'lab-a/tags-v2' || profile === 'lab-b/tags-v2') && unlocked === true &&
            /^[0-9a-f]{32}$/.test(library) && uuid.test(document)) {
            this.session = { library, document, expires: this.now() + 60_000, reviewing: false }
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
            const pages = selectedPages(snapshot.content)
            return { revision: snapshot.revision, pages, content: new Uint8Array(snapshot.content) }
        }
        const initial = await read()
        active()
        if (!initial.pages.length) return
        let spent = false
        return {
            positions: Object.freeze(initial.pages.map(page => page.position)),
            confirm: async () => {
                check(!spent)
                spent = true
                const copies: Uint8Array[] = []
                let size = 0
                for (const { id } of initial.pages) {
                    active()
                    const { ink, overlay } = await host.read(initial.revision, id)
                    active()
                    check(overlay === undefined && (size += ink.length) <= 8 << 20)
                    standalone(ink)
                    copies.push(new Uint8Array(ink))
                }
                return host.prepare(copies, async issue => {
                    const fresh = await read()
                    active()
                    check(fresh.revision === initial.revision && fresh.content.length === initial.content.length &&
                        fresh.content.every((value, i) => value === initial.content[i]))
                    this.revoke()
                    return issue()
                })
            },
        }
    }
}

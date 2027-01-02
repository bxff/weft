/**
 * TypeScript model and Rust bindings for the .rm v6 format.
 *
 * Round-trip guarantee: every block either parses fully (writer reproduces it
 * byte-exact) or is preserved as a RawBlock (verbatim bytes), so
 * `writeBlocks(readBlocks(f))` never corrupts a file, including unknown
 * fields from newer firmware.
 *
 * Parsed blocks retain their wire `version` and any `extraData` trailing
 * bytes; scene item blocks additionally retain `extraValueData` (trailing
 * bytes inside the value subblock).
 */

import { type CrdtId, type LwwValue, crdtId, crdtIdKey, END_MARKER, isEndMarker } from './crdt-id.js'
import { HEADER_V6, uuidOrder } from './wasm.generated.js'
import { EMPTY, effectiveRootTextWidth, imageMoveOrigin, sceneStamps, transfer } from './codec.js'
import type { TaggedBlockWriter } from './tagged-block.js'
import { type CrdtSequenceItem, CrdtSequence, runLength, sequenceAuthors } from './crdt-sequence.js'
import {
    type Line,
    type Text,
    type GlyphRange,
    type Image,
    type Point,
    type Rectangle,
} from './scene-items.js'

export const BlockType = {
    MigrationInfo: 0x00,
    SceneTree: 0x01,
    TreeNode: 0x02,
    SceneGlyphItem: 0x03,
    SceneGroupItem: 0x04,
    SceneLineItem: 0x05,
    SceneTextItem: 0x06,
    RootText: 0x07,
    SceneTombstoneItem: 0x08,
    AuthorIds: 0x09,
    PageInfo: 0x0a,
    SceneInfo: 0x0d,
    SceneImageInfo: 0x0e,
    SceneImageItem: 0x0f,
} as const

export interface BlockVersion {
    min: number
    current: number
}

interface BlockBase {
    version: BlockVersion
    /** Opaque extension after the fixed record header, if present. */
    headerExtension?: Uint8Array
    /** Unparsed trailing bytes at block level (round-tripped verbatim). */
    extraData: Uint8Array
}


export interface AuthorIdsBlock extends BlockBase {
    type: 'authorIds'
    /** author index (file-local) -> uuid string */
    authors: Map<number, string>
}

export interface MigrationInfoBlock extends BlockBase {
    type: 'migrationInfo'
    migrationId: CrdtId
    isDevice: boolean
    /** Legacy conversion flag. Older pages omit it entirely. */
    unknown: boolean | null
}

export interface PageInfoBlock extends BlockBase {
    type: 'pageInfo'
    loadsCount: number
    mergesCount: number
    textCharsCount: number
    textLinesCount: number
    /** null = absent on the wire. */
    typeFolioUseCount: number | null
}

export interface SceneTreeBlock extends BlockBase {
    type: 'sceneTree'
    treeId: CrdtId
    nodeId: CrdtId
    isUpdate: boolean
    parentId: CrdtId
}

export interface TreeNodeBlock extends BlockBase {
    type: 'treeNode'
    nodeId: CrdtId
    label: LwwValue<string>
    visible: LwwValue<boolean>
    anchorId: LwwValue<CrdtId> | null
    anchorType: LwwValue<number> | null
    anchorThreshold: LwwValue<number> | null
    anchorOriginX: LwwValue<number> | null
}

export interface SceneInfoBlock extends BlockBase {
    type: 'sceneInfo'
    currentLayer: LwwValue<CrdtId>
    backgroundVisible: LwwValue<boolean> | null
    rootDocumentVisible: LwwValue<boolean> | null
    paperSize: [number, number] | null
}

export interface SceneItemBlockBase extends BlockBase {
    parentId: CrdtId
    itemId: CrdtId
    leftId: CrdtId
    rightId: CrdtId
    deletedLength: number
    /** Unparsed trailing bytes inside the value subblock. */
    extraValueData: Uint8Array
}

export interface SceneLineItemBlock extends SceneItemBlockBase {
    type: 'sceneLineItem'
    /** null = tombstoned item with no value subblock. */
    line: Line | null
    /** Explicit end marker on an unlinked line, retained on byte-exact saves. */
    emptyMoveId?: true
}

export interface SceneGroupItemBlock extends SceneItemBlockBase {
    type: 'sceneGroupItem'
    nodeId: CrdtId | null
}

export interface SceneGlyphItemBlock extends SceneItemBlockBase {
    type: 'sceneGlyphItem'
    glyph: GlyphRange | null
    /** Explicit zero or missing length when the displayed run uses its text length. */
    wireLength?: number | null
}

export interface SceneTombstoneItemBlock extends SceneItemBlockBase {
    type: 'sceneTombstoneItem'
    __wireType?: typeof BlockType.SceneTextItem
}

/** One asset registered in a SceneImageInfo block (firmware 3.27+). */
export interface ImageInfoEntry {
    /** Canonical uuid string; pixel bytes live in `<filename>` in the doc dir. */
    uuid: string
    filename: LwwValue<string>
    /** Native optional crop rectangle, preserved as its exact value bytes. */
    flags: LwwValue<Uint8Array>
}

/** Top-level image asset registry (block 0x0E): uuid -> filename. */
export interface SceneImageInfoBlock extends BlockBase {
    type: 'sceneImageInfo'
    /** Order preserved for byte-exact round-trips. */
    images: ImageInfoEntry[]
}

/** Image placement in the scene tree (block 0x0F, item type 7). */
export interface SceneImageItemBlock extends SceneItemBlockBase {
    type: 'sceneImageItem'
    /** null = tombstoned item with no value subblock. */
    image: Image | null
}

export interface RootTextBlock extends BlockBase {
    type: 'rootText'
    blockId: CrdtId
    text: Text
    textItems: TextItem[]
    /** A stored root list already in display order. Raw origins remain available for serialization. */
    storedTextOrder?: true
    /** The original width fallback and optional timestamped width extension. */
    widthData?: {
        legacy: number
        register?: LwwValue<number> & {
            extraData: Uint8Array
            timestampMissing?: true
            valueMissing?: true
        }
        extraData: Uint8Array
    }
}

export interface TextItem {
    itemId: CrdtId
    leftId: CrdtId
    rightId: CrdtId
    deletedLength: number
    /** string fragment | format code | null (no value subblock on wire). */
    value: string | number | null
    /** Original value body when the canonical writer would discard bytes. */
    valueWire?: { decoded: string | number; bytes: Uint8Array }
}

/** Any block we could not fully parse: preserved verbatim. */
export interface RawBlock extends BlockBase {
    type: 'raw'
    blockType: number
    data: Uint8Array
    parseError: string | null
}

export type RmBlock =
    | AuthorIdsBlock
    | MigrationInfoBlock
    | PageInfoBlock
    | SceneTreeBlock
    | TreeNodeBlock
    | SceneInfoBlock
    | SceneLineItemBlock
    | SceneGroupItemBlock
    | SceneGlyphItemBlock
    | SceneTombstoneItemBlock
    | SceneImageInfoBlock
    | SceneImageItemBlock
    | RootTextBlock
    | RawBlock

// ============================================================
// Reading
// ============================================================

const SYSTEM_UUID = '00000000-0000-0000-0000-000000000000'

/** The device compares the UUIDs on disk. Missing author slots display
 * as the system UUID, without changing the slots in the saved records. */
export function compareAuthors(authors: ReadonlyMap<number, string>, a: number, b: number): number {
    if (a === b) return 0
    const wire = (slot: number) => uuidToBytesLE(slot === 0 ? SYSTEM_UUID : authors.get(slot) ?? SYSTEM_UUID)
    const left = wire(a), right = wire(b)
    const i = left.findIndex((byte, index) => byte !== right[index])
    return i < 0 ? 0 : left[i]! - right[i]!
}

/** Author zero is reserved for the native system. All spelling variants
 * of a UUID must reuse the same registration. */
export function canonicalAuthor(uuid: string): string {
    if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(uuid)) {
        throw new Error('Invalid author UUID')
    }
    const value = uuid.length === 36 ? uuid.toLowerCase() : formatUuid(uuid.toLowerCase())
    if (value === SYSTEM_UUID) throw new Error('Invalid author UUID')
    return value
}

/** Encode only referenced authors. Many small physical roots may share
 * a single large, sparse author table. Dense index zero is the system UUID. */
export function textActors(authors: ReadonlyMap<number, string>, limit = authors.size) {
    const table = new Uint8Array((Math.min(limit, authors.size) + 1) * 16)
    const actors = new Map([[0, 0]])
    const actor = (slot: number) => {
        const cached = actors.get(slot)
        if (cached !== undefined) return cached
        const uuid = authors.get(slot)
        if (uuid === undefined) return undefined
        const index = actors.size
        table.set(uuidToBytesLE(uuid), index * 16)
        actors.set(slot, index)
        return index
    }
    return { table, actor }
}

export function usesStoredTextOrder(items: readonly TextItem[], authors: ReadonlyMap<number, string>): boolean {
    if (items.length < 2) return false
    const { table, actor } = textActors(authors, items.length)
    const ids = new Float64Array(items.length * 2)
    let cursor = 0
    for (const { itemId } of items) {
        ids[cursor++] = actor(itemId.part1) ?? 0
        ids[cursor++] = itemId.part2
    }
    return !!transfer(table, ids, api => api.stored_text_order()).numbers[0]
}

/** Construct the display sequence without rewriting saved origins or payloads. */
export function storedTextSequence(items: readonly TextItem[], authors?: ReadonlyMap<number, string>): CrdtSequence<string | number> {
    let tail = END_MARKER
    const sequence = new CrdtSequence<string | number>(undefined, authors)
    for (const item of items) {
        const count = runLength(item)
        if (!count) continue
        // Physical order tells us where a marker appears, not whether the
        // two clocks it references are present in this text.
        const view: CrdtSequenceItem<string | number> = { ...item, leftId: tail, rightId: END_MARKER, value: item.value ?? '' }
        if (typeof item.value === 'number') view.formatOrigins = { leftId: item.leftId, rightId: item.rightId }
        sequence.merge(view)
        tail = crdtId(item.itemId.part1, item.itemId.part2 + count - 1)
    }
    return sequence
}

function formatUuid(hex: string): string {
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

export function bytesToUuidLE(bytes: Uint8Array): string {
    return formatUuid(uuidOrder.map(i => bytes[i]!.toString(16).padStart(2, '0')).join(''))
}

export function uuidToBytesLE(uuid: string): Uint8Array {
    const hex = uuid.replace(/-/g, '')
    if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error(`bad uuid: ${uuid}`)
    return Uint8Array.from(uuidOrder, i => parseInt(hex.slice(i * 2, i * 2 + 2), 16))
}

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true })
const textUtf8 = new TextDecoder()
const encoder = new TextEncoder()
type Model = { data: Uint8Array; numbers: Float64Array }

function unpackPoints(v: Float64Array, p: number, count: number) {
    const points = new Array<Point>(count)
    for (let i = 0; i < count; i++) {
        const x = v[p++]!, y = v[p++]!, speed = v[p++]!
        const width = v[p++]!, direction = v[p++]!, pressure = v[p++]!
        points[i] = { x, y, speed, direction, width, pressure }
    }
    return points
}

// Require both the original line and property getter. A line can be
// copied or have 'points' replaced or deleted. Once the array is exposed
// even a nested point may be changed through an alias, so never reuse it.
const samples = new WeakMap<Line, { get: () => Point[]; bytes: Uint8Array; bottom: number }>()

function unexposed(line: Line) {
    const data = samples.get(line)
    return data && Object.getOwnPropertyDescriptor(line, 'points')?.get === data.get ? data : undefined
}

/** Compare actual display coordinates and channels, including fractional
 * v1 values. Re-encoding a mutable line as v2 would truncate those values. */
export function sameLineSamples(a: Line, b: Line): boolean {
    const left = unexposed(a), right = unexposed(b)
    if (left && right) {
        const x = left.bytes, y = right.bytes
        if (x.length !== y.length || left.bottom !== right.bottom) return false
        let i = 0
        while (i < x.length && x[i] === y[i]) i++
        if (i === x.length) return true
        // Signed zero can have two different encodings.
    } else if (left || right) {
        const raw = (left ?? right)!
        const points = (left ? b : a).points
        // A caller-supplied property can recursively run the codec. Do
        // not hold a view into its scratch memory while reading the array.
        const v = transfer(raw.bytes, [], api => api.unpack_samples()).numbers.slice()
        if (points.length !== v[0]) return false
        let j = 1
        for (let i = 0; i < v[0]!; i++) {
            const p = points[i]
            if (!p || Math.fround(p.x) !== v[j++] || Math.fround(p.y) !== v[j++] ||
                p.speed !== v[j++] || p.width !== v[j++] || p.direction !== v[j++] || p.pressure !== v[j++]) return false
        }
        if (unexposed(left ? a : b) === raw) return j === v.length && points.length === v[0]
    }
    const x = a.points, y = b.points
    const count = x.length
    if (count !== y.length) return false
    for (let i = 0; i < count; i++) {
        const p = x[i], q = y[i]
        if (!p || !q || Math.fround(p.x) !== Math.fround(q.x) || Math.fround(p.y) !== Math.fround(q.y) ||
            p.speed !== q.speed || p.width !== q.width || p.direction !== q.direction || p.pressure !== q.pressure) return false
    }
    return x.length === count && y.length === count
}

/** Maximum sample Y, before applying a text anchor. Empty lines cannot
 * extend a page. An exposed point can be mutated without any notification. */
export function lineBottom(line: Line) {
    const data = unexposed(line)
    if (data) return data.bytes.length ? data.bottom : -Infinity
    let bottom = -Infinity
    for (const point of line.points) if (point.y > bottom) bottom = point.y
    return bottom
}

function deferSamples(line: Line, bytes: Uint8Array, bottom: number) {
    let points: Point[]
    function expose(value: Point[]) {
        points = value
        samples.delete(line)
        const descriptor = Object.getOwnPropertyDescriptor(line, 'points')
        if (descriptor?.configurable && descriptor.get === get && descriptor.set === set) {
            Object.defineProperty(line, 'points', { value, writable: true })
        }
    }
    function get() {
        const raw = samples.get(line)?.bytes
        if (raw) {
            const { numbers } = transfer(raw, [], api => api.unpack_samples())
            expose(unpackPoints(numbers, 1, numbers[0]!))
        }
        return points
    }
    function set(this: Line, value: Point[]) {
        if (this !== line) {
            Object.defineProperty(this, 'points', { value, enumerable: true, configurable: true, writable: true })
            return
        }
        if (Object.isFrozen(this)) throw new TypeError('Cannot assign to frozen line')
        expose(value)
    }
    samples.set(line, { get, bytes, bottom })
    Object.defineProperty(line, 'points', { enumerable: true, configurable: true, get, set })
}

/** Bind native fields to the mutable SDK model. Only Rust sees the page bytes. */
class View {
    private scalar = 0
    private offset = 0
    constructor(private readonly model: Model) {}

    done() {
        if (this.scalar < this.model.numbers.length) return false
        if (this.scalar !== this.model.numbers.length || this.offset !== this.model.data.length) {
            throw new Error('Incompatible native codec binding')
        }
        return true
    }
    n() { return this.model.numbers[this.scalar++]! }
    id() { return crdtId(this.n(), this.n()) }
    bytes(length = this.n()) {
        if (!length) return EMPTY
        const start = this.offset
        this.offset += length
        return this.model.data.slice(start, this.offset)
    }
    string() { return utf8.decode(this.bytes()) }
    stamp<T>(value: () => T): LwwValue<T> { return { timestamp: this.id(), value: value() } }

    block(): RmBlock {
        const kind = this.n()
        const version = { min: this.n(), current: this.n() }
        const extension = this.bytes()
        const raw = this.n()
        const base: BlockBase = { version, extraData: EMPTY }
        if (extension.length) base.headerExtension = extension
        let block: RmBlock
        if (raw) {
            block = {
                ...base, type: 'raw', blockType: kind, data: this.bytes(),
                parseError: raw === 2 ? 'Native subblock leftover' : 'Unknown or invalid native block ' + kind,
            }
        } else {
            block = this.body(kind, base)
        }
        block.extraData = this.bytes()
        return block
    }

    private body(kind: number, base: BlockBase): RmBlock {
        switch (kind) {
            case BlockType.AuthorIds: {
                const authors = new Map<number, string>()
                for (let i = this.n(); i > 0; i--) authors.set(this.n(), bytesToUuidLE(this.bytes(16)))
                return { ...base, type: 'authorIds', authors }
            }
            case BlockType.MigrationInfo:
                return { ...base, type: 'migrationInfo', migrationId: this.id(), isDevice: !!this.n(),
                    unknown: this.n() ? !!this.n() : null }
            case BlockType.PageInfo:
                return { ...base, type: 'pageInfo', loadsCount: this.n(), mergesCount: this.n(),
                    textCharsCount: this.n(), textLinesCount: this.n(), typeFolioUseCount: this.n() ? this.n() : null }
            case BlockType.SceneTree:
                return { ...base, type: 'sceneTree', treeId: this.id(), nodeId: this.id(), isUpdate: !!this.n(), parentId: this.id() }
            case BlockType.TreeNode: {
                const nodeId = this.id()
                const label = this.stamp(() => this.string())
                const visible = this.stamp(() => !!this.n())
                const anchor = this.n()
                return { ...base, type: 'treeNode', nodeId, label, visible,
                    anchorId: anchor ? this.stamp(() => this.id()) : null,
                    anchorType: anchor ? this.stamp(() => this.n()) : null,
                    anchorThreshold: anchor ? this.stamp(() => this.n()) : null,
                    anchorOriginX: anchor ? this.stamp(() => this.n()) : null }
            }
            case BlockType.SceneInfo:
                return { ...base, type: 'sceneInfo', currentLayer: this.stamp(() => this.id()),
                    backgroundVisible: this.n() ? this.stamp(() => !!this.n()) : null,
                    rootDocumentVisible: this.n() ? this.stamp(() => !!this.n()) : null,
                    paperSize: this.n() ? [this.n(), this.n()] : null }
            case BlockType.SceneImageInfo: {
                const images: ImageInfoEntry[] = []
                for (let i = this.n(); i > 0; i--) images.push({
                    uuid: bytesToUuidLE(this.bytes(16)),
                    filename: this.stamp(() => this.string()),
                    flags: this.stamp(() => this.bytes()),
                })
                return { ...base, type: 'sceneImageInfo', images }
            }
            case BlockType.RootText:
                return this.text(base)
            default:
                return this.item(kind, base)
        }
    }

    private item(kind: number, base: BlockBase): RmBlock {
        const parentId = this.id(), itemId = this.id(), leftId = this.id(), rightId = this.id()
        const deletedLength = this.n(), present = this.n()
        const fields = { ...base, parentId, itemId, leftId, rightId, deletedLength }
        switch (kind) {
            case BlockType.SceneLineItem: {
                let line: Line | null = null
                if (present) {
                    const tool = this.n(), color = this.n(), thicknessScale = this.n(), startingLength = this.n()
                    const count = this.n()
                    const raw = count === -1 ? this.bytes() : undefined
                    const bottom = raw ? this.n() : 0
                    const points = raw ? [] : unpackPoints(this.model.numbers, this.scalar, count)
                    if (!raw) this.scalar += count * 6
                    line = { kind: 'line', tool, color, thicknessScale, startingLength, points,
                        timestamp: this.id(), moveId: this.n() ? this.id() : null }
                    if (raw) deferSamples(line, raw, bottom)
                }
                const block: SceneLineItemBlock = { ...fields, type: 'sceneLineItem', line,
                    extraValueData: present ? this.bytes() : EMPTY }
                if (line?.moveId && isEndMarker(line.moveId)) {
                    line.moveId = null
                    block.emptyMoveId = true
                }
                return block
            }
            case BlockType.SceneGroupItem:
                return { ...fields, type: 'sceneGroupItem', nodeId: present ? this.id() : null,
                    extraValueData: present ? this.bytes() : EMPTY }
            case BlockType.SceneGlyphItem: {
                if (!present) return { ...fields, type: 'sceneGlyphItem', glyph: null, extraValueData: EMPTY }
                const start = this.n() ? this.n() : null
                const length = this.n() ? this.n() : null
                const color = this.n(), text = this.string()
                const rectangles: Rectangle[] = []
                for (let i = this.n(); i > 0; i--) rectangles.push({ x: this.n(), y: this.n(), w: this.n(), h: this.n() })
                const glyph: GlyphRange = { kind: 'glyphRange', start, length: length || text.length, text, color, rectangles }
                const block: SceneGlyphItemBlock = { ...fields, type: 'sceneGlyphItem', glyph, extraValueData: this.bytes() }
                if (length !== (start === null ? null : glyph.length)) block.wireLength = length
                return block
            }
            case BlockType.SceneImageItem: {
                let image: Image | null = null
                if (present) {
                    const uuid = this.stamp(() => this.bytes()), timestamp = this.id()
                    const vertices: number[] = [], indices: number[] = []
                    for (let i = this.n(); i > 0; i--) vertices.push(this.n())
                    for (let i = this.n(); i > 0; i--) indices.push(this.n())
                    image = { kind: 'image', uuid, timestamp, vertices, indices, filename: null }
                }
                return { ...fields, type: 'sceneImageItem', image, extraValueData: present ? this.bytes() : EMPTY }
            }
            default: {
                const item: SceneTombstoneItemBlock = { ...fields, type: 'sceneTombstoneItem',
                    extraValueData: present ? this.bytes() : EMPTY }
                if (kind === BlockType.SceneTextItem) item.__wireType = kind
                return item
            }
        }
    }

    private text(base: BlockBase): RootTextBlock {
        const blockId = this.id(), textItems: TextItem[] = []
        for (let i = this.n(); i > 0; i--) {
            const item: TextItem = { itemId: this.id(), leftId: this.id(), rightId: this.id(), deletedLength: this.n(), value: null }
            if (this.n()) {
                const value = textUtf8.decode(this.bytes())
                item.value = this.n() ? this.n() : value
                const bytes = this.bytes()
                if (bytes.length) item.valueWire = { decoded: item.value, bytes }
            }
            textItems.push(item)
        }
        const styles: Text['styles'] = new Map()
        for (let i = this.n(); i > 0; i--) {
            const key = crdtIdKey(this.id()), timestamp = this.id(), value = this.n(), extra = this.bytes()
            styles.set(key, extra.length ? { timestamp, value, extra } : { timestamp, value })
        }
        const posX = this.n(), posY = this.n(), legacy = this.n()
        let widthData: RootTextBlock['widthData']
        if (this.n()) {
            widthData = { legacy, extraData: EMPTY }
            if (this.n()) {
                const timestamp = this.n() ? this.id() : null
                const value = this.n() ? this.n() : null
                widthData.register = {
                    timestamp: timestamp ?? END_MARKER, value: value ?? 0,
                    ...(timestamp === null ? { timestampMissing: true } : {}),
                    ...(value === null ? { valueMissing: true } : {}),
                    extraData: this.bytes(),
                }
            }
            widthData.extraData = this.bytes()
        }
        const width = widthData ? effectiveRootTextWidth(legacy, widthData.register?.value) : legacy
        const items = new CrdtSequence<string | number>(textItems.map(t => ({
            itemId: t.itemId, leftId: t.leftId, rightId: t.rightId,
            deletedLength: t.deletedLength, value: t.value ?? '',
        })))
        return { ...base, type: 'rootText', blockId, textItems, text: { kind: 'text', posX, posY, width, styles, items },
            ...(widthData ? { widthData } : {}) }
    }
}

export interface LegacyPageOptions {
    /** Stable author of this conversion. Save and reuse the converted page. */
    authorUuid: string
    /** Mapped source page dimensions, e.g. for PDF annotations. */
    width?: number
    height?: number
    landscape?: boolean
}

/** Convert an untagged v3–5 page. The original data is never modified. */
export function convertLegacyPage(data: ArrayBuffer | Uint8Array, options: LegacyPageOptions): Uint8Array {
    const { authorUuid, landscape = false, width = landscape ? 1872 : 1404, height = landscape ? 1404 : 1872 } = options
    const input = data instanceof Uint8Array ? data : new Uint8Array(data)
    const uuid = canonicalAuthor(authorUuid).replace(/-/g, '')
    const bytes = uuid.match(/../g)!.map(value => Number.parseInt(value, 16))
    return transfer(input, bytes, api => api.convert(width, height, landscape)).data.slice()
}

export interface ReadOptions {
    /** For editing drafts. An unread line has an accessor until its first
     * points read or assignment. The default returns plain data properties. */
    deferPoints?: boolean
    /** Allow a display projection only when the document cannot be edited. */
    readOnly?: boolean
    /** Required only when opening v3–5. An existing v6 migration is retained. */
    legacy?: LegacyPageOptions
    /** Reject an incomplete final frame, including a short header. */
    strictFraming?: boolean | undefined
    reader?: '3.26' | '3.29'
}

function unpack(model: Model): RmBlock[] {
    const view = new View(model)
    const blocks: RmBlock[] = []
    // Copy before yielding to user code, which can recursively parse another page.
    while (!view.done()) blocks.push(view.block())
    return blocks
}

export function blankPage(author: string): RmBlock[] {
    return unpack(transfer(uuidToBytesLE(canonicalAuthor(author)), [], api => api.blank()))
}

export function layerBlocks(node: CrdtId, left: CrdtId): RmBlock[] {
    return unpack(transfer(EMPTY, [node.part1, node.part2, left.part1, left.part2], api => api.layer()))
}

export function* readBlocks(data: ArrayBuffer | Uint8Array, { strictFraming = false, reader = '3.29', legacy, deferPoints = false }: ReadOptions = {}): Generator<RmBlock> {
    let input = data instanceof Uint8Array ? data : new Uint8Array(data)
    if (legacy) {
        const version = transfer(input.subarray(0, HEADER_V6.length), [], api => api.version()).numbers[0]!
        if (version >= 3 && version <= 5) input = convertLegacyPage(input, legacy)
    }
    const blocks = unpack(transfer(input, [], api => api.decode(strictFraming, reader === '3.26', deferPoints)))
    yield* resolveText(blocks, sequenceAuthors(blocks))
}

/** Decode a run of complete body records. Only the parent knows all the
 * writer slots, including those declared after a text record. */
export function readBodyFrames(bytes: Uint8Array, parent: readonly RmBlock[]): RmBlock[] {
    if (!bytes.length) return []
    const input = new Uint8Array(HEADER_V6.length + bytes.length)
    input.set(HEADER_V6)
    input.set(bytes, HEADER_V6.length)
    const blocks = unpack(transfer(input, [], api => api.decode(true, false, true)))
    return blocks.some(b => b.type === 'rootText') ? [...resolveText(blocks, sequenceAuthors(parent))] : blocks
}

function* resolveText(blocks: RmBlock[], authors: Map<number, string>) {
    for (const block of blocks) {
        if (block.type === 'rootText') {
            if (usesStoredTextOrder(block.textItems, authors)) {
                block.storedTextOrder = true
                block.text.items = storedTextSequence(block.textItems, authors)
            } else {
                block.text.items.authors = authors
            }
        }
        yield block
    }
}

const tags = {
    migrationInfo: 0, sceneTree: 1, treeNode: 2, sceneGlyphItem: 3, sceneGroupItem: 4,
    sceneLineItem: 5, rootText: 7, sceneTombstoneItem: 8, authorIds: 9, pageInfo: 10,
    sceneInfo: 13, sceneImageInfo: 14, sceneImageItem: 15,
} as const

/** Use the same field walk for allocation and encoding, even for mutable
 * blocks. An ID scan never copies point arrays or serializes the page. */
export function visitBlockIds(blocks: Iterable<RmBlock>, visit: (id: CrdtId, span?: number) => void) {
    const projection = new Projection(visit)
    for (const block of blocks) projection.body(block)
}

class Projection {
    constructor(private readonly visit?: (id: CrdtId, span?: number) => void) {
        if (visit) {
            this.id = visit
            this.n = this.bytes = () => {}
        }
    }

    private values = new Float64Array(0)
    private parts?: Float64Array[]
    private data = EMPTY
    private offset = 0
    private count = 0

    private reserve(n: number) {
        if (this.count + n <= this.values.length) return
        // Each stroke stays contiguous. Copy completed spans only once,
        // directly into the codec, instead of recopying the page on growth.
        if (this.count) (this.parts ??= []).push(this.values.subarray(0, this.count))
        // A single long stroke can exceed the usual growth step. Leave
        // room for its trailing fields in the same segment.
        const previous = this.values.length
        this.values = new Float64Array(Math.max(256, previous + Math.max(previous, n)))
        this.count = 0
    }
    n(value: number | boolean) {
        this.reserve(1)
        this.values[this.count++] = +value
    }
    id({ part1, part2 }: CrdtId, _span?: number) { this.n(part1); this.n(part2) }
    present(value: unknown) {
        const yes = value != null
        this.n(yes)
        return yes
    }
    bytes(bytes: Uint8Array, fixed = false) {
        if (!fixed) this.n(bytes.length)
        if (!bytes.length) return
        if (this.offset + bytes.length > this.data.length) {
            const next = new Uint8Array(Math.max(256, this.data.length * 2, this.offset + bytes.length))
            next.set(this.data)
            this.data = next
        }
        this.data.set(bytes, this.offset)
        this.offset += bytes.length
    }
    stamp<T>(field: LwwValue<T>, value: (v: T) => void) { this.id(field.timestamp); value(field.value) }
    scalar(field: LwwValue<number | boolean>) { this.id(field.timestamp); this.n(field.value) }

    block(block: RmBlock) {
        const tag = block.type === 'raw' ? block.blockType
            : block.type === 'sceneTombstoneItem' && block.__wireType != null ? block.__wireType : tags[block.type]
        this.n(tag)
        this.n(block.version.min)
        const current = block.version.current
        this.n(current)
        this.bytes(block.headerExtension ?? EMPTY)
        this.n(block.type === 'raw')
        this.body(block, current)
        this.bytes(block.extraData)
    }

    body(block: RmBlock, current = 0) {
        if ('itemId' in block) {
            this.id(block.parentId)
            this.id(block.itemId, block.deletedLength)
            if (block.leftId || !this.visit) this.id(block.leftId)
            if (block.rightId || !this.visit) this.id(block.rightId)
            this.n(block.deletedLength)
        }
        switch (block.type) {
            case 'raw':
                this.bytes(block.data)
                return
            case 'authorIds':
                if (this.visit) return
                this.n(block.authors.size)
                for (const [slot, name] of block.authors) {
                    this.bytes(uuidToBytesLE(name), true)
                    this.n(slot)
                }
                return
            case 'migrationInfo':
                this.id(block.migrationId)
                this.n(block.isDevice)
                if (this.present(block.unknown)) this.n(block.unknown!)
                return
            case 'pageInfo':
                this.n(block.loadsCount)
                this.n(block.mergesCount)
                this.n(block.textCharsCount)
                this.n(block.textLinesCount)
                if (this.present(block.typeFolioUseCount)) this.n(block.typeFolioUseCount!)
                return
            case 'sceneTree':
                this.id(block.treeId)
                this.id(block.nodeId)
                this.n(block.isUpdate)
                this.id(block.parentId)
                return
            case 'treeNode':
                this.id(block.nodeId)
                this.stamp(block.label, name => !this.visit && this.bytes(encoder.encode(name)))
                this.scalar(block.visible)
                if (this.present(block.anchorId)) this.stamp(block.anchorId!, value => this.id(value))
                for (const field of [block.anchorType, block.anchorThreshold, block.anchorOriginX]) {
                    if (this.visit ? field : block.anchorId) this.scalar(field!)
                }
                return
            case 'sceneInfo':
                this.stamp(block.currentLayer, value => this.id(value))
                if (this.present(block.backgroundVisible)) this.scalar(block.backgroundVisible!)
                if (this.present(block.rootDocumentVisible)) this.scalar(block.rootDocumentVisible!)
                if (this.visit) for (const id of sceneStamps(block.extraData)) this.id(id)
                if (this.present(block.paperSize)) {
                    this.n(block.paperSize![0])
                    this.n(block.paperSize![1])
                }
                return
            case 'sceneImageInfo':
                this.n(block.images.length)
                for (const entry of block.images) {
                    if (!this.visit) this.bytes(uuidToBytesLE(entry.uuid), true)
                    this.stamp(entry.filename, name => !this.visit && this.bytes(encoder.encode(name)))
                    this.stamp(entry.flags, flags => this.bytes(flags))
                }
                return
            case 'sceneLineItem': {
                const { line } = block
                if (!this.visit) {
                    this.n(line !== null)
                    if (line) this.line(line, current)
                }
                if (!line) return
                this.id(line.timestamp)
                const moveId = line.moveId ?? (block.emptyMoveId ? END_MARKER : null)
                if (this.visit ? line.moveId : this.present(moveId)) this.id(moveId!)
                break
            }
            case 'sceneGroupItem':
                if (!this.present(block.nodeId)) return
                this.id(block.nodeId!)
                break
            case 'sceneGlyphItem': {
                if (this.visit) return
                const { glyph } = block
                this.n(glyph !== null)
                if (!glyph) return
                if (this.present(glyph.start)) this.n(glyph.start!)
                const length = block.wireLength === undefined ? (glyph.start === null ? null : glyph.length) : block.wireLength
                if (this.present(length)) this.n(length!)
                this.n(glyph.color)
                this.bytes(encoder.encode(glyph.text))
                this.n(glyph.rectangles.length)
                for (const r of glyph.rectangles) {
                    this.n(r.x)
                    this.n(r.y)
                    this.n(r.w)
                    this.n(r.h)
                }
                break
            }
            case 'sceneTombstoneItem':
                if (this.visit) return
                this.n(block.extraValueData.length > 0)
                if (!block.extraValueData.length) return
                break
            case 'sceneImageItem': {
                const { image } = block
                this.n(image !== null)
                if (!image) return
                this.stamp(image.uuid, uuid => this.bytes(uuid))
                this.id(image.timestamp)
                if (this.visit) {
                    const origin = imageMoveOrigin(block.extraValueData)
                    if (origin) this.id(origin)
                    return
                }
                this.n(image.vertices.length)
                for (const value of image.vertices) this.n(value)
                this.n(image.indices.length)
                for (const value of image.indices) this.n(value)
                break
            }
            case 'rootText':
                this.text(block)
                return
        }
        this.bytes(block.extraValueData)
    }

    private line(line: Line, version: number) {
        this.n(line.tool)
        this.n(line.color)
        this.n(line.thicknessScale)
        this.n(line.startingLength)
        const packed = version >= 2 && unexposed(line)
        if (packed) {
            this.n(-1)
            this.bytes(packed.bytes)
            this.n(packed.bottom)
            return
        }
        const points = line.points
        const count = points.length
        this.n(count)
        this.reserve(count * 6)
        const v = this.values
        let i = this.count
        for (const p of points) {
            v[i++] = p.x
            v[i++] = p.y
            v[i++] = p.speed
            v[i++] = p.width
            v[i++] = p.direction
            v[i++] = p.pressure
        }
        // A point getter can change the array while we read it. A typed
        // array silently drops any samples that exceed the reservation.
        if (points.length !== count || i !== this.count + count * 6) throw Error('Stroke changed during encoding')
        this.count = i
    }

    private text(block: RootTextBlock) {
        this.id(block.blockId)
        this.n(block.textItems.length)
        for (const item of block.textItems) {
            this.id(item.itemId, runLength(item, 1))
            this.id(item.leftId)
            this.id(item.rightId)
            if (this.visit) continue
            this.n(item.deletedLength)
            const { value, valueWire } = item
            this.n(value !== null)
            if (value === null) continue
            this.bytes(typeof value === 'string' ? encoder.encode(value) : EMPTY)
            this.n(typeof value === 'number')
            if (typeof value === 'number') this.n(value)
            this.bytes(valueWire?.decoded === value ? valueWire.bytes : EMPTY)
        }
        this.n(block.text.styles.size)
        for (const [key, style] of block.text.styles) {
            const [slot, clock] = key.split(':').map(Number)
            this.id(crdtId(slot!, clock!))
            this.scalar(style)
            this.bytes(style.extra ?? EMPTY)
        }
        this.n(block.text.posX)
        this.n(block.text.posY)
        const data = block.widthData, register = data?.register
        if (this.visit) return register && this.id(register.timestamp)
        const width = data ? effectiveRootTextWidth(data.legacy, register?.value) : block.text.width
        const edited = !Object.is(width, block.text.width)
        this.n(edited || !data ? block.text.width : data.legacy)
        this.n(!!data)
        if (!data) return
        this.n(!!register)
        if (register) {
            this.n(!register.timestampMissing)
            if (!register.timestampMissing) this.id(register.timestamp)
            this.n(!register.valueMissing)
            if (!register.valueMissing) this.n(edited && register.value > 0 ? block.text.width : register.value)
            this.bytes(register.extraData)
        }
        this.bytes(data.extraData)
    }

    finish() {
        const values = this.values.subarray(0, this.count)
        return transfer(this.data.subarray(0, this.offset), values, api => api.encode(), this.parts).data.slice()
    }
}

/** Compare a text draft across page rewrites. Use the actual encoder so
 * origins, tombstones, width registers and unrecognized fields still count.
 * Only file-local author numbers and paragraph map iteration order can vary. */
export function rootTextIdentity(root: RootTextBlock | null, authors: ReadonlyMap<number, string>) {
    if (!root) return { bytes: EMPTY, authors: '' }
    const name = (slot: number) => slot === 0 ? '' : authors.get(slot)?.toLowerCase() ?? '?' + slot
    const slots = new Map([['', 0]])
    const projection = new Projection()
    projection.id = ({ part1, part2 }) => {
        const writer = name(part1)
        if (!slots.has(writer)) slots.set(writer, slots.size)
        projection.n(slots.get(writer)!)
        projection.n(part2)
    }
    // Sort by the resolved paragraph anchor before assigning local numbers
    // in first-use order. Text items themselves stay in native order.
    const entries = [...root.text.styles].map(entry => {
        const [slot, clock] = entry[0].split(':')
        return { key: name(Number(slot)) + ':' + clock, entry }
    })
    entries.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    const styles = new Map(entries.map(row => row.entry))
    projection.block({ ...root, text: { ...root.text, styles } })
    return { bytes: projection.finish(), authors: [...slots.keys()].join(',') }
}

export function writeBlocks(blocks: Iterable<RmBlock>): Uint8Array {
    const projection = new Projection()
    for (const block of blocks) projection.block(block)
    return projection.finish()
}

export function writeBlock(writer: TaggedBlockWriter, block: RmBlock): void {
    writer.data.writeBytes(writeBlocks([block]).subarray(HEADER_V6.length))
}

// Convenience constructors / item adapters
// ============================================================

/** View a scene item block as a CRDT sequence item (for tree building). */
export function toSequenceItem<T>(
    block: SceneItemBlockBase,
    value: T,
): CrdtSequenceItem<T> {
    return {
        itemId: block.itemId,
        leftId: block.leftId,
        rightId: block.rightId,
        deletedLength: block.deletedLength,
        value,
    }
}

import binary from './wasm.generated.js'
import { type CrdtId, crdtId } from './crdt-id.js'

interface Native {
    memory: WebAssembly.Memory
    prepare(values: number, bytes: number): void
    values(index: number): number
    data(index: number): number
    value_count(): number
    byte_count(): number
    decode(strict: boolean, previous: boolean, deferPoints: boolean): number
    unpack_samples(): number
    version(): number
    split_lines(): number
    convert(width: number, height: number, landscape: boolean): number
    encode(): number
    clock_last(slot: number, clock: number, span: number): number
    reserve_clock(previous: number, count: number): number
    free_slot(): number
    blank(): number
    layer(): number
    roots(): number
    text_width(legacy: number, registered: number): number
    stored_text_order(): number
    scalar_view(): number
    check_text_ids(splits: boolean): number
    image_corners(): number
    image_origin(): number
    scene_stamps(): number
    varuint(): number
    frame(): number
    check_text_piece(): number
    text_spans(preceding: number): number
    text_value(read: boolean): number
    style(requireKnown?: boolean): number
    membership_wins(next: number, current: number, authorOrder: number): number
    stamp_wins(next: number, current: number, authorOrder: number): number
    sequence_order(rejectCycles: boolean, ranked: boolean, scene: boolean): number
}

let instance: Native | undefined

function native(): Native {
    if (!instance) {
        const bytes = atob(binary)
        const code = new Uint8Array(bytes.length)
        for (let i = 0; i < code.length; i++) code[i] = bytes.charCodeAt(i)
        instance = new WebAssembly.Instance(new WebAssembly.Module(code)).exports as unknown as Native
    }
    return instance
}

export const EMPTY = new Uint8Array(0)
const decoder = new TextDecoder()

// Returned views expire on the next call. Copy bytes used in mutable JS objects.
export function transfer(
    bytes: Uint8Array, values: ArrayLike<number>, invoke: (api: Native) => number,
    prefix?: Float64Array[],
) {
    const api = native()
    let count = values.length
    if (prefix) for (const part of prefix) count += part.length
    api.prepare(count, bytes.length)
    const memory = api.memory
    if (bytes.length) new Uint8Array(memory.buffer, api.data(0), bytes.length).set(bytes)
    if (count) {
        const target = new Float64Array(memory.buffer, api.values(0), count)
        let offset = 0
        if (prefix) for (const part of prefix) {
            target.set(part, offset)
            offset += part.length
        }
        target.set(values, offset)
    }
    const ok = invoke(api)
    const data = new Uint8Array(memory.buffer, api.data(1), api.byte_count())
    if (!ok) throw new Error(decoder.decode(data))
    return { data, numbers: new Float64Array(memory.buffer, api.values(1), api.value_count()) }
}

export function nextClock(previous: number, count = 1): number {
    const first = Number.isSafeInteger(count) && native().reserve_clock(previous, count)
    if (!first) throw new Error('Page clock exhausted')
    return first
}

export function clockReader() { return native().clock_last }
export function freeSlot(used: Uint8Array) { return transfer(used, [], api => api.free_slot()).numbers[0]! }

export function effectiveRootTextWidth(legacy: number, registered = 0): number {
    return native().text_width(legacy, registered)
}

/** Vertex indices for the tablet's TL, TR, BR, BL texture corners.
 * Null means the placement should be preserved without editing. */
export function imageCorners(vertices: readonly number[], indices: readonly number[]): [number, number, number, number] | null {
    if (vertices.length !== 16 || indices.length !== 6) return null
    const { numbers } = transfer(EMPTY, [...vertices, ...indices], api => api.image_corners())
    return numbers.length ? [numbers[0]!, numbers[1]!, numbers[2]!, numbers[3]!] : null
}

/** Native image value field 5, preserved inside extraValueData. */
export function imageMoveOrigin(extraValueData: Uint8Array): CrdtId | null {
    if (!extraValueData.length) return null
    const { numbers } = transfer(extraValueData, [], api => api.image_origin())
    return numbers.length ? crdtId(numbers[0]!, numbers[1]!) : null
}

/** Replace the first-placement link or remove it for a copy. Keep all later fields. */
export function withImageMoveOrigin(extraValueData: Uint8Array, firstPlacement: CrdtId | null): Uint8Array {
    if (firstPlacement === null) return transfer(extraValueData, [], api => api.image_origin()).data.slice()
    const { part1, part2 } = firstPlacement
    return transfer(extraValueData, [part1, part2], api => api.image_origin()).data.slice()
}

export function membershipWins(next: number, current: number, authorOrder: number): boolean {
    return !!native().membership_wins(next, current, authorOrder)
}

export function stampWins(next: number, current: number, authorOrder: number): boolean {
    return !!native().stamp_wins(next, current, authorOrder)
}

export function sequence_order(rows: Uint32Array, authors: Uint8Array, rejectCycles: boolean, ranked: boolean, scene: boolean): Uint32Array {
    return new Uint32Array(transfer(authors, rows, api => api.sequence_order(rejectCycles, ranked, scene)).numbers)
}

/** Extract v5 pages in original page order from a combined .lines document. */
export function splitLines(data: ArrayBuffer | Uint8Array): Uint8Array[] {
    const input = data instanceof Uint8Array ? data : new Uint8Array(data)
    const pages = transfer(input, [], api => api.split_lines())
    let at = 0
    return Array.from(pages.numbers, size => {
        const page = pages.data.slice(at, at + size)
        at += size
        return page
    })
}

export function sceneStamps(extraData: Uint8Array): CrdtId[] {
    if (!extraData.length) return []
    const { numbers } = transfer(extraData, [], api => api.scene_stamps())
    const stamps: CrdtId[] = []
    for (let i = 0; i < numbers.length; i += 2) stamps.push(crdtId(numbers[i]!, numbers[i + 1]!))
    return stamps
}

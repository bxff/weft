import { document_pages, type EditSet } from '../target/revisions/weft_revisions.js'
import { reviewShapes, type ShapeChoice } from '../../packages/sync-engine/src/review'
import { isPageOverlay, type OverlayDocument, type OverlayShape } from '../../packages/sync-engine/src/types'
import type { BranchPlan, Frozen, Resolution } from './branches'

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const decode = (value: Uint8Array) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value))
const read = (source: Frozen, key: string) => source.stream.read(source.version, key)
const invalid = () => Error('This selection cannot be applied')

function grouped(items: Resolution[], field: (item: Resolution) => string) {
    const groups = new Map<string, Resolution[]>()
    for (const item of items) {
        const key = field(item)
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key)!.push(item)
    }
    return groups
}

type Sheet = { id: string; [field: string]: unknown }
type Register = { timestamp?: string; value: unknown }
type Author = { first: string; second: number }
type Catalogue = { pageCount: number; cPages: { pages: Sheet[]; uuids: Author[]; lastOpened?: Register } }

async function catalogue(source: Frozen) {
    const bytes = await read(source, 'content')
    if (!bytes) throw invalid()
    const data: Catalogue = decode(bytes)
    const byId = new Map(data.cPages.pages.map(row => [row.id, row]))
    return { bytes, data, byId }
}

async function resolvePages(plan: BranchPlan, current: Frozen, batch: EditSet, choices: Resolution[], author: string) {
    const [target, main, branch] = await Promise.all([current, plan.main, plan.branch].map(catalogue))
    const cp = target!.data.cPages
    const used = new Set(cp.uuids.map(entry => entry.second))
    let slot = 1, clock = 0
    while (used.has(slot)) slot++
    if (slot > 65535) throw invalid()
    cp.uuids.push({ first: author, second: slot })
    // The source slot number is local to that file. A decision assigns its
    // value under a new UUID and a clock above all observed page registers.
    for (const row of [cp, ...cp.pages]) for (const register of Object.values(row)) {
        const stamp = (register as Register | undefined)?.timestamp
        if (stamp) clock = Math.max(clock, Number(stamp.split(':')[1]))
    }
    function write(value: unknown) {
        if (!Number.isSafeInteger(++clock) || value === undefined) throw invalid()
        return { timestamp: slot + ':' + clock, value }
    }
    for (const item of choices) {
        const [, , id, field] = item.path
        const targetRow = target!.byId.get(id!)
        const picked = (item.choice === 'main' ? main : branch)!.byId.get(id!)
        if (!targetRow || !field || !['idx', 'template', 'deleted', 'redir'].includes(field)) throw invalid()
        const value = (picked?.[field] as Register | undefined)?.value
        targetRow[field] = write(value ?? (field === 'deleted' ? (picked ? 0 : 1)
            : field === 'template' ? 'Blank' : field === 'redir' ? -1 : undefined))
    }
    const ids = document_pages(encode(target!.data))
    target!.data.pageCount = ids.length
    if (cp.lastOpened && !ids.includes(String(cp.lastOpened.value))) cp.lastOpened = write(ids[0])
    batch.put('content', target!.bytes, encode(target!.data))
}

async function drawing(source: Frozen, key: string) {
    const raw = await read(source, key)
    const overlay: OverlayDocument = raw ? decode(raw) : { shapes: [] }
    if (!isPageOverlay(overlay)) throw invalid()
    return { raw, overlay, source, shapes: new Map(overlay.shapes.map(shape => [shape.shapeId, shape])) }
}

const attributes: Record<string, (keyof OverlayShape)[]> = {
    pose: ['x', 'y', 'rotation', 'coordinateSpace', 'parentId', 'layer'],
    props: ['props', 'inkTargets', 'inkChildren'],
    opacity: ['opacity'], browserIndex: ['browserIndex'],
}

async function resolveShapes(plan: BranchPlan, current: Frozen, batch: EditSet,
    key: string, choices: Resolution[], authorUuid: string) {
    const [target, main, branch] = await Promise.all([
        drawing(current, key), drawing(plan.main, key), drawing(plan.branch, key),
    ])
    const inkKey = key.slice(0, -'overlay'.length) + 'ink'
    const ink = await read(current, inkKey)
    if (!ink) throw invalid()
    const pages = new Map<Frozen, Uint8Array>([[current, ink]])
    const selected: ShapeChoice[] = []
    for (const [shapeId, fields] of grouped(choices, item => item.path[1]!)) {
        let donor = target
        let shape = structuredClone(target.shapes.get(shapeId))
        for (const field of fields) {
            const from = field.choice === 'main' ? main : branch
            const value = from.shapes.get(shapeId)
            const attr = field.path[2]
            if (!attr) {
                donor = from
                shape = value
                break
            }
            if (!shape || !value || !attributes[attr]) throw invalid()
            if (attr === 'props') donor = from
            for (const prop of attributes[attr]) {
                if (value[prop] === undefined) Reflect.deleteProperty(shape, prop)
                else Reflect.set(shape, prop, value[prop])
            }
        }
        if (!shape) {
            selected.push({ shapeId, shape: null })
            continue
        }
        const sourceShape = donor.shapes.get(shapeId)
        if (!sourceShape) throw invalid()
        const sourceInk = pages.get(donor.source) ?? await read(donor.source, inkKey)
        if (!sourceInk) throw invalid()
        pages.set(donor.source, sourceInk)
        selected.push({ shapeId, shape, sourceShape, sourceInk })
    }
    const merged = reviewShapes(ink, target.overlay, selected, { authorUuid })
    batch.put(inkKey, ink, merged.ink)
    batch.put(key, target.raw, encode(merged.overlay))
}

/** Apply only the fields the reviewer actually selected. Whole-file
 * decisions are reserved for opaque resources and names. */
export async function resolve(plan: BranchPlan, current: Frozen, batch: EditSet, choices: Resolution[], author: string) {
    for (const [key, rows] of grouped(choices, item => item.key)) {
        if (key === 'content') await resolvePages(plan, current, batch, rows, author)
        else if (key.endsWith('/overlay')) await resolveShapes(plan, current, batch, key, rows, author)
        else {
            if (rows.length !== 1 || rows[0]!.path.length || key.endsWith('/ink')) throw invalid()
            batch.resolve(key, await read(current, key), await read(plan[rows[0]!.choice], key))
        }
    }
}

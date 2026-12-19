import {
    T, arrowShapeProps, drawShapeProps, geoShapeProps, groupShapeProps, highlightShapeProps,
    lineShapeProps, noteShapeProps, textShapeProps,
} from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { itemRefKey, type ItemRef, type OpVersion, type OverlayDocument, type OverlayShape } from '@weft/sync-engine'
import { unpackArrowProps } from '../tldraw/arrow-persistence'

const schemas = {
    text: T.object(textShapeProps), geo: T.object(geoShapeProps), group: T.object(groupShapeProps),
    line: T.object(lineShapeProps), note: T.object(noteShapeProps), arrow: T.object(arrowShapeProps),
    'draw-native': T.object(drawShapeProps), highlight: T.object(highlightShapeProps),
}

const nodes = new Set(['doc', 'paragraph', 'text', 'hardBreak', 'heading', 'orderedList', 'bulletList',
    'listItem', 'blockquote', 'codeBlock', 'horizontalRule', 'taskList', 'taskItem'])
const marks = new Set(['bold', 'italic', 'underline', 'strike', 'code', 'highlight'])
const attrs = new Set(['dir', 'deviceStyle', 'deviceIndent', 'level', 'start', 'checked', 'color', 'textAlign', 'language'])

function richText(value: unknown, mark = false): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const node = value as Record<string, unknown>
    if (typeof node.type !== 'string' || !(mark ? marks : nodes).has(node.type)) return false
    return Object.entries(node).every(([key, value]) => {
        if (key === 'type') return true
        if (key === 'text') return node.type === 'text' && typeof value === 'string'
        if (key === 'content' || key === 'marks')
            return !mark && Array.isArray(value) && value.every(item => richText(item, key === 'marks'))
        return key === 'attrs' && value && typeof value === 'object' && Object.entries(value).every(([k, v]) =>
            attrs.has(k) && (v === null || typeof v === 'number' || typeof v === 'boolean' ||
                typeof v === 'string' && /^[#\w -]{0,64}$/.test(v)))
    })
}

export function safeGuestContent(props: object) {
    return (!('url' in props) || !props.url) && (!('richText' in props) || richText(props.richText))
}

// The SDK intentionally treats rich-text children as unknown. Restrict
// public editing to native text/formatting nodes and local arrow targets.
function safeProps(shape: OverlayShape, targets: ReadonlySet<string>): boolean {
    if (!shape.props || typeof shape.props !== 'object' || Array.isArray(shape.props)) return false
    let props = shape.props
    if (shape.browserIndex !== undefined && !T.indexKey.isValid(shape.browserIndex)) return false
    for (const child of shape.inkChildren ?? []) if (!T.indexKey.isValid(child.index)) return false
    if (!safeGuestContent(props)) return false
    if ('weftArrowLinks' in props) {
        const parsed = unpackArrowProps(props)
        if (shape.kind !== 'arrow' || !parsed.links ||
            parsed.links.some(link => link.toId === shape.shapeId || !targets.has(link.toId))) return false
        props = parsed.props
    }
    return schemas[shape.kind].isValid(props) || shape.kind === 'draw-native' && schemas.highlight.isValid(props)
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const id = (s: string) => /^shape:[A-Za-z0-9_-]{1,128}$/.test(s) && s !== 'shape:device-text'
const fields = new Set(['shapeId', 'kind', 'props', 'propsVersion', 'poseVersion', 'x', 'y', 'rotation',
    'coordinateSpace', 'opacity', 'opacityVersion', 'parentId', 'inkChildren', 'inkTargets', 'layer',
    'browserIndex', 'browserIndexVersion', 'rendered', 'renderRevision', 'state', 'version'])

function scalars(value: unknown, depth = 0): boolean {
    if (depth > 32) return false
    if (typeof value === 'string') return value.length <= 4 << 20
    if (typeof value === 'number') return Number.isFinite(value)
    if (Array.isArray(value)) return value.every(child => scalars(child, depth + 1))
    return !value || typeof value !== 'object' || Object.keys(value).every(key =>
        key !== '__proto__' && key !== 'constructor' && key !== 'prototype' && scalars(Reflect.get(value, key), depth + 1))
}

const version = (value: OpVersion) => Object.keys(value).length === 2 && uuid.test(value.actor) &&
    Number.isSafeInteger(value.ts) && value.ts >= 0 && value.ts < 8_640_000_000_000_000
const ref = (item: ItemRef) => Object.keys(item).length === 2 && uuid.test(item.authorUuid) && Number.isSafeInteger(item.clock)

export function safeOverlay(value: OverlayDocument, ink: Uint8Array) {
    if (value.shapes.length > 50_000 || !scalars(value) ||
        Object.entries(value.tombstones ?? {}).some(([key, stamp]) => !id(key) || !version(stamp))) return false
    const doc = RmDocument.parse(ink)
    const authors = doc.authorTable()
    const key = (item: { part1: number; part2: number }) => (authors.get(item.part1) ?? '').toLowerCase() + ':' + item.part2
    const lines = new Set<string>(), native = new Set<string>(), layers = new Set<string>()
    for (const block of doc.blocks) {
        if (block.type === 'treeNode') layers.add(key(block.nodeId))
        if (block.type === 'sceneLineItem' && block.line && !block.deletedLength) lines.add(key(block.itemId))
        if (block.type === 'sceneImageItem' && block.image && !block.deletedLength) native.add(key(block.itemId))
    }
    const shapes = new Map(value.shapes.map(shape => [shape.shapeId, shape]))
    const targets = new Set(shapes.keys())
    const grouped = new Set<string>()
    for (const shape of value.shapes) {
        for (const child of shape.inkChildren ?? []) {
            if (!id(child.shapeId) || targets.has(child.shapeId) || Object.keys(child).length !== 3) return false
            targets.add(child.shapeId)
        }
        for (const link of shape.inkTargets ?? []) {
            if (!id(link.shapeId) || shapes.has(link.shapeId) || Object.keys(link).length !== 2) return false
            targets.add(link.shapeId)
        }
        for (const part of shape.rendered) {
            if (Object.keys(part).length !== (part.sourceLength === undefined ? 3 : 4) ||
                !/^[a-z0-9:-]{1,64}$/i.test(part.partKey) || !/^(?:2:[0-9a-f]{1,8}|[0-9a-f]{0,16})$/.test(part.contentHash)) return false
            for (const item of part.items) if (!ref(item) || !lines.delete(itemRefKey(item))) return false
        }
    }
    return value.shapes.every(shape => {
        if (!id(shape.shapeId) || !Object.keys(shape).every(k => fields.has(k)) ||
            !/^[0-9a-f]{0,16}$/.test(shape.renderRevision) || !version(shape.version) ||
            ![shape.propsVersion, shape.poseVersion, shape.opacityVersion, shape.browserIndexVersion]
                .every(v => v === undefined || version(v)) ||
            shape.opacity !== undefined && !(typeof shape.opacity === 'number' && shape.opacity >= 0 && shape.opacity <= 1) ||
            shape.coordinateSpace !== undefined && shape.coordinateSpace !== 'page') return false
        if (shape.layer && (Object.keys(shape.layer).length !== 2 ||
            !layers.has((shape.layer.authorUuid ?? '').toLowerCase() + ':' + shape.layer.clock))) return false
        for (const { item } of [...shape.inkChildren ?? [], ...shape.inkTargets ?? []]) {
            if (!ref(item) || !native.has(itemRefKey(item)) && !lines.has(itemRefKey(item))) return false
        }
        for (const { item } of shape.inkChildren ?? []) {
            if (grouped.has(itemRefKey(item))) return false
            grouped.add(itemRefKey(item))
        }
        let depth = 0
        for (let parent = shape.parentId; parent !== undefined; parent = shapes.get(parent)?.parentId) {
            if (++depth > 32 || shapes.get(parent)?.kind !== 'group') return false
        }
        return safeProps(shape, targets)
    })
}

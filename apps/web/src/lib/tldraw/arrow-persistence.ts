import { arrowBindingProps, getArrowInfo, shapeIdValidator, T, type Editor, type TLArrowBinding, type TLArrowShape, type TLShapeId } from 'tldraw'
import type { OverlayShape } from '@weft/sync-engine'

type Link = Pick<TLArrowBinding, 'toId' | 'props'>
const storedLinks = 'weftArrowLinks'
const validLink = T.object({ toId: shapeIdValidator, props: T.object(arrowBindingProps) })

export function arrowRecordProps(editor: Editor, shape: TLArrowShape, prior?: OverlayShape) {
    const previous = prior?.props && typeof prior.props === 'object' ? prior.props : undefined
    const links = editor.getBindingsFromShape<TLArrowBinding>(shape, 'arrow')
    if (!links.length && !(previous && storedLinks in previous)) return shape.props
    const info = links.length ? getArrowInfo(editor, shape) : undefined
    const point = (key: 'start' | 'end') => {
        const p = info?.isValid && info.bindings[key] ? info[key].point : shape.props[key]
        return { x: p.x, y: p.y }
    }
    const saved = links.map(({ toId, props }) => ({ toId, props }))
    // A detached target is temporarily absent from the SDK bindings.
    // Editing the other end must not forget it. A deliberate move or
    // replacement of this terminal, however, supersedes the old link.
    if (prior && previous && saved.length < 2) {
        const pose = editor.getShapePageTransform(shape)
        const samePose = Math.abs(pose.e - prior.x) < 1e-6 && Math.abs(pose.f - prior.y) < 1e-6 &&
            Math.abs(pose.a - Math.cos(prior.rotation)) < 1e-6 && Math.abs(pose.b - Math.sin(prior.rotation)) < 1e-6
        if (samePose) for (const link of unpackArrowProps(previous).links ?? []) {
            const key = link.props.terminal
            const old = (previous as Partial<TLArrowShape['props']>)[key]
            if (old?.x === shape.props[key].x && old.y === shape.props[key].y &&
                !saved.some(b => b.props.terminal === key) && editor.getShape(link.toId)?.meta.detached) saved.push(link)
        }
    }
    return { ...shape.props, start: point('start'), end: point('end'),
        [storedLinks]: saved.sort((a, b) => a.props.terminal.localeCompare(b.props.terminal)) }
}

const parsed = new WeakMap<object, { props: object; links?: Link[] }>()

export function unpackArrowProps(raw: object): { props: object; links?: Link[] } {
    if (!(storedLinks in raw)) return { props: raw }
    const cached = parsed.get(raw)
    if (cached) return cached
    const { [storedLinks]: value, ...props } = raw
    const links = Array.isArray(value) && value.length <= 2 && value.every((v) => validLink.isValid(v))
        ? value as Link[] : undefined
    const result = links ? { props, links } : { props }
    parsed.set(raw, result)
    return result
}

export function restoreArrowLinks(
    editor: Editor, id: TLShapeId, raw: object, native?: ReadonlyMap<string, TLShapeId | undefined>,
): void {
    const { links } = unpackArrowProps(raw)
    if (!links || editor.getShape(id)?.type !== 'arrow') return
    const current = editor.getBindingsFromShape<TLArrowBinding>(id, 'arrow')
    const pageShapes = editor.getCurrentPageShapeIds()
    const fromShape = editor.getShape(id)!
    const desired = new Map(links.flatMap(link => {
        const toId = native?.has(link.toId) ? native.get(link.toId) : link.toId
        if (!toId || toId === id || !pageShapes.has(toId)) return []
        const toShape = editor.getShape(toId)
        if (!toShape || toShape.meta.detached || !editor.canBindShapes({ fromShape, toShape, binding: 'arrow' })) return []
        return [[link.props.terminal, { ...link, toId }] as const]
    }))
    for (const record of current) {
        const link = desired.get(record.props.terminal)
        if (link && link.toId === record.toId) {
            if (JSON.stringify(link.props) !== JSON.stringify(record.props)) editor.updateBinding({ id: record.id, type: 'arrow', props: link.props })
            desired.delete(record.props.terminal)
        } else {
            // Avoid winding up with two links for one endpoint.
            editor.deleteBinding(record.id, { isolateShapes: false })
        }
    }
    for (const link of desired.values()) editor.createBinding({ type: 'arrow', fromId: id, ...link })
}

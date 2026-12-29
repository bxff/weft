import { crdtIdKey, Pen, type CrdtId, type Group, type Line, type SceneItem } from '@weft/rm-format'
import { paperProTileBounds } from './stroke-bounds'
import type { NativeRasterRegion, NativeStroke } from './rasterize'

type Snapshot = { layer: string; layerBounds: NativeRasterRegion }

export function sameSnapshot(a: NativeStroke, b: NativeStroke) {
    const x = a.layerBounds, y = b.layerBounds
    return a.layer === b.layer && x?.left === y?.left && x?.top === y?.top &&
        x?.right === y?.right && x?.bottom === y?.bottom
}

function include(box: NativeRasterRegion, part: NativeRasterRegion, dx = 0, dy = 0) {
    box.left = Math.min(box.left, part.left + dx)
    box.top = Math.min(box.top, part.top + dy)
    box.right = Math.max(box.right, part.right + dx)
    box.bottom = Math.max(box.bottom, part.bottom + dy)
}

// A saved eraser restores the surface from entry to its group. Nested groups
// with their own eraser replace that snapshot without popping it on return.
// A tile enters a group based on the union of its marks, before culling any
// individual stroke. Record that union after applying live and text offsets.
export function walkPagePaint(root: Group, paint: (
    group: Group, id: CrdtId, item: Exclude<SceneItem, Group>, snapshot?: Snapshot,
) => Line | NativeRasterRegion | undefined, enter?: (child: Group) => boolean,
    savedOffset?: (group: Group, id: CrdtId) => { dx: number; dy: number } | undefined,
) {
    const seen = new Set<Group>()
    let snapshot: Snapshot | undefined
    let pending = false
    function visit(group: Group, depth: number, parent?: NativeRasterRegion, boundsOnly = false) {
        // Group bounds are computed before checking a descendant's visibility.
        // Hidden ink can admit an ancestor to a tile but never paints or takes a snapshot.
        boundsOnly ||= group.visible?.value === false
        if (boundsOnly ? !parent : depth && enter && !enter(group)) return
        if (depth > 128 || seen.has(group)) throw Error('Invalid preview group')
        seen.add(group)
        const children = group.children.entries()
        let bounds = parent
        // If a child starts before its parent's first mark, both snapshots
        // have identical contents. Keep the outermost group's wider bounds.
        if (!boundsOnly && !pending && children.some(([, item]) => item.kind === 'line' && item.tool === Pen.ERASER)) {
            bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity }
            snapshot = { layer: crdtIdKey(group.nodeId), layerBounds: bounds }
            pending = true
        }
        for (const [id, item] of children) {
            if (item.kind === 'group') {
                visit(item, depth + 1, bounds, boundsOnly)
                continue
            }
            const mark = boundsOnly ? undefined : paint(group, id, item, snapshot)
            if (!mark) {
                // The line-only view omits highlight paint. The saved rectangles
                // can still admit an ancestor even when their own tile is culled.
                if (!bounds || (!boundsOnly && item.kind !== 'glyphRange')) continue
                const offset = savedOffset?.(group, id)
                if (item.kind === 'line' && item.points.length) {
                    include(bounds, paperProTileBounds(item), offset?.dx, offset?.dy)
                } else if (item.kind === 'glyphRange') {
                    for (const { x, y, w, h } of item.rectangles) {
                        include(bounds, { left: x, top: y, right: x + w, bottom: y + h }, offset?.dx, offset?.dy)
                    }
                }
                continue
            }
            pending = false
            if (bounds && (!('kind' in mark) || mark.points.length))
                include(bounds, 'kind' in mark ? paperProTileBounds(mark) : mark)
        }
        if (parent && bounds && parent !== bounds) include(parent, bounds)
    }
    visit(root, 0)
}

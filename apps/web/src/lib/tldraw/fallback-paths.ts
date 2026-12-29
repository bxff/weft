type Cell = { x: number; y: number }
type Vertex = Cell & { edges: Vertex[]; parent?: Vertex | null }
type Span = { left: number; right: number; y: number; group: number; nodes: Map<number, Vertex> }

function link(a: Vertex, b: Vertex) {
    a.edges.push(b)
    b.edges.push(a)
}

// The graph is a tree. The most distant node on a breadth-first walk
// from one end gives the other end of a longest path.
function farthest(start: Vertex) {
    const queue = [start]
    start.parent = null
    for (const v of queue) for (const next of v.edges) {
        if (next === v.parent) continue
        next.parent = v
        queue.push(next)
    }
    return queue.at(-1)!
}

function trace(start: Vertex) {
    const end = farthest(farthest(start))
    // Traverse the spine once. Every branch can be followed back along
    // itself. Remove one direction on the spine before the Euler walk.
    for (let v = end; v.parent; v = v.parent) {
        const edges = v.parent.edges
        edges.splice(edges.indexOf(v), 1)
    }
    const stack = [end], path: Cell[] = []
    while (stack.length) {
        const v = stack.at(-1)!
        const next = v.edges.pop()
        if (next) stack.push(next)
        else {
            stack.pop()
            const a = path.at(-2), b = path.at(-1)
            if (a && b && ((a.x === b.x && b.x === v.x && (b.y - a.y) * (v.y - b.y) > 0) ||
                (a.y === b.y && b.y === v.y && (b.x - a.x) * (v.x - b.x) > 0))) path.pop()
            path.push({ x: v.x, y: v.y })
        }
    }
    return path
}

/** Exact horizontal mask spans, in increasing pixel order. Only touch
 * adjoining rows in a column occupied by both. No diagonal shortcuts,
 * cross-counter bridges or joins between grapheme cells. */
export function traceMask(rows: [number, number][][]) {
    const spans: Span[] = [], groups: number[] = []
    const root = (i: number) => {
        while (groups[i] !== i) {
            groups[i] = groups[groups[i]!]!
            i = groups[i]!
        }
        return i
    }
    const at = (span: Span, x: number) => {
        const v = span.nodes.get(x) ?? { x, y: span.y, edges: [] }
        span.nodes.set(x, v)
        return v
    }
    let previous: Span[] = []
    for (const [y, runs] of rows.entries()) {
        let first = 0
        const current: Span[] = []
        for (const [left, right] of runs) {
            const group = groups.length
            const span: Span = { left, right, y, group, nodes: new Map() }
            groups.push(group)
            at(span, left)
            at(span, right)
            while (first < previous.length && previous[first]!.right < left) first++
            for (let i = first; i < previous.length && previous[i]!.left <= right; i++) {
                const prev = previous[i]!
                const a = root(group), b = root(prev.group)
                if (a === b) continue
                groups[a] = b
                const x = y % 2 ? Math.min(right, prev.right) : Math.max(left, prev.left)
                link(at(prev, x), at(span, x))
            }
            current.push(span)
            spans.push(span)
        }
        previous = current
    }
    for (const span of spans) {
        const points = [...span.nodes.values()].sort((a, b) => a.x - b.x)
        for (let i = 1; i < points.length; i++) link(points[i - 1]!, points[i]!)
    }
    return spans.filter(span => root(span.group) === span.group).map(span => trace(at(span, span.left)))
}

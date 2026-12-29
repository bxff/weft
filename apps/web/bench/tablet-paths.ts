import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { crdtIdKey, Pen, PenColor, type RmDocument } from '@weft/rm-format'
import { readViewerInkArgb } from '@weft/rm-ink/paper-pro'

export const units = 227 / 72 // tablet export matrix, native units per PDF point

export function tool(bin: string, args: string[], input?: Buffer) {
    return execFileSync(bin, args, { input, maxBuffer: 32 << 20 })
}

// Letter highlights are opaque. The paint atlas uses translucent markers.
export type Capture = 'original' | 'paint' | 'compact' | 'edges' | 'words'

// This only parses the captured PDFium output, after the hashes above
// match. Resolve states in each page's resources and follow the page tree
// instead of assuming stream order or the mere presence of a blend mode.
export function paintStreams(pdf: string, capture: Capture) {
    const qdf = tool('qpdf', ['--qdf', '--stream-data=uncompress', '--object-streams=disable', pdf, '-']).toString('latin1')
    const objects = new Map([...qdf.matchAll(/^(\d+) 0 obj\n(.*?)\nendobj$/gms)].map(m => [m[1]!, m[2]!]))
    function ref(body: string, name: string) {
        const id = new RegExp('/' + name + ' (\\d+) 0 R').exec(body)?.[1]
        assert(id && objects.has(id), name)
        return objects.get(id)!
    }
    const refs = (body: string) => [...body.matchAll(/(\d+) 0 R/g)].map(m => objects.get(m[1]!)!)
    return refs(ref(objects.get('1')!, 'Pages')).map((page, index) => {
        assert.match(page, /\/MediaBox\s*\[\s*0\s+0\s+445\s+594\s*\]/)
        const contents = ref(page, 'Contents')
        if (capture === 'compact' && index >= 22) {
            // These two typed controls have just a single text stream.
            const text = contents.split('stream\n')[1]!.split('\nendstream')[0]!
            assert.match(text, /\bBT\s+\/F\d+ [\d.]+ Tf/)
            assert.match(text, /<\w+> Tj\s+ET/)
            assert.doesNotMatch(text, /\b(?:S|s|f|F|B|b|Do|l|m|re)\b/)
            return []
        }
        const resources = ref(page, 'Resources')
        assert.match(ref(resources, 'FXE1'), /\/BM \/Normal\s+\/CA 1\s/)
        const streams = refs(contents).map(body => body.split('stream\n')[1]!.split('\nendstream')[0]!)
        assert.equal(streams.length, 2)
        // Retain the unknown GSa in the otherwise blank template. Poppler
        // warns on it. The ink stream selects a defined normal state.
        assert.match(streams[0]!, /^\/GSa gs \/CSp cs \/CSp CS\n0\.317180616 0 0 -0\.317180616 0 594 cm/)
        const lines = streams[1]!.split('\n')
        assert.deepEqual(lines.slice(0, 3), ['q', '3.1527779 0 0 -3.1527779 0 1872.75 cm', '0 0 0 RG 0 0 0 rg 1 w 0 J 0 j'])
        assert.equal(lines.pop(), 'Q')
        assert(lines[3]!.startsWith('/FXE1 gs '))
        lines[3] = lines[3]!.slice(9)
        if (lines.some(line => line.includes('/FXE2 gs'))) {
            assert(capture !== 'edges' && capture !== 'words')
            if (capture === 'compact') assert.equal(ref(resources, 'FXE2'), '<<\n  /BM /Darken\n>>')
            else assert.match(ref(resources, 'FXE2'), /\/BM \/Darken\s+\/CA \.88235295\s/)
        }
        return lines.slice(3)
    })
}

// Test the native stroke order, PDF operators,
// colors and coordinates. PDFium emits a constant initial width, even
// for a pen stroke with multiple widths on the physical screen.
export function checkPaths(doc: RmDocument, output: string[], capture: Capture) {
    let samples = 0, highlights = 0, maximumError = 0, variable = 0
    const colors = new Map(doc.blocks.flatMap(b => b.type === 'sceneLineItem'
        ? [[crdtIdKey(b.itemId), b.extraValueData] as const] : []))
    let painted = 0
    for (const [id, line] of doc.tree().walk()) {
        if (line.kind !== 'line') continue
        const path = output[painted++]!
        const [, r, g, b, width, state, commands] = /^q 0 0 0 rg ([\d.]+) ([\d.]+) ([\d.]+) RG ([\d.]+) w (1 J 1 j|2 j \/FXE2 gs) 0 0 m (.+) S Q$/.exec(path)!
        assert.equal(line.color, PenColor.HIGHLIGHT)
        assert.equal(line.tool, state === '1 J 1 j' ? Pen.FINELINER_2 : Pen.HIGHLIGHTER_2)
        const extra = colors.get(crdtIdKey(id))!
        assert.equal(extra.length, 6)
        const argb = readViewerInkArgb(extra)
        assert(argb !== undefined)
        assert.equal(argb >>> 24, line.tool === Pen.HIGHLIGHTER_2 && capture !== 'compact' ? 225 : 255)
        assert.deepEqual([r, g, b].map(v => Math.round(Number(v) * 255)), [16, 8, 0].map(s => (argb >>> s) & 255))
        const points = [...commands!.matchAll(/([-\d.]+) ([-\d.]+) ([ml])\b/g)]
        assert.equal(points.map(p => p[0]).join(' '), commands)
        assert.equal(points.length, line.points.length)
        for (const [k, p] of line.points.entries()) {
            const [, x, y, verb] = points[k]!
            assert.equal(verb, k === 0 ? 'm' : 'l')
            maximumError = Math.max(maximumError,
                Math.abs(Number(x) * units - 702 - p.x), Math.abs((594 - Number(y)) * units - p.y))
        }
        const wire = Math.round(Number(width) * units * 4)
        assert.equal(wire, line.points[0]!.width)
        if (line.tool === Pen.HIGHLIGHTER_2) {
            highlights++
            if (capture === 'original') assert.equal(wire, 1)
            else assert.equal(wire, Math.max(...line.points.map(p => p.width)))
        }
        if (line.points.some(p => p.width !== wire)) variable++
        samples += points.length
    }
    assert(painted > 0 && painted === output.length)
    assert(maximumError < 0.0002)
    return { painted, samples, highlights, maximumError, variable }
}

/**
 * RM lines -> tldraw draw shapes (tablet ink rendering in the studio).
 *
 * Per-point RM data is kept in shape.meta so RmDrawShapeUtil can render
 * pen-faithfully. Shape ids are not minted here: the caller controls identity.
 */

import { compressLegacySegments, type TLDrawShape, type TLShapeId, type TLShapePartial } from 'tldraw'
import type { Line } from '@weft/rm-format'
import { RM_SCALE } from './pen'
import { penToBrush, penColorName } from './palette'

export interface RmPointMeta {
    speed: number
    direction: number
    width: number
    pressure: number
}

// TypeScript's ES2022 library omits the newer built-ins. Keep the fallback for
// browsers and runtimes without them.
const byteArray = Uint8Array as typeof Uint8Array & {
    fromBase64?: (value: string) => Uint8Array<ArrayBuffer>
}

export function encodeRmPointData(data: readonly RmPointMeta[]): string {
    const buf = new Float32Array(data.length * 4)
    for (let i = 0; i < data.length; i++) {
        buf[i * 4 + 0] = data[i]!.speed
        buf[i * 4 + 1] = data[i]!.direction
        buf[i * 4 + 2] = data[i]!.width
        buf[i * 4 + 3] = data[i]!.pressure
    }
    const bytes = new Uint8Array(buf.buffer) as Uint8Array<ArrayBuffer> & {
        toBase64?: () => string
    }
    if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
    let binary = ''
    // Chunk the fallback to stay below engine argument limits on long strokes.
    for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
    }
    return btoa(binary)
}

/** Read packed metadata without allocating one object per point. */
export function readRmPointData(encoded: string): Float32Array | undefined {
    if (!encoded) return
    let bytes: Uint8Array<ArrayBuffer>
    try {
        if (typeof byteArray.fromBase64 === 'function') {
            bytes = byteArray.fromBase64(encoded)
        } else {
            const binary = atob(encoded)
            bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        }
    } catch {
        return
    }
    if (!bytes.length || bytes.length % 16 !== 0) return
    const buf = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
    if (buf.every(Number.isFinite)) return buf
}

export function decodeRmPointData(encoded: string): RmPointMeta[] {
    const buf = readRmPointData(encoded)
    if (!buf) return []
    const out: RmPointMeta[] = []
    for (let i = 0; i < buf.length; i += 4) {
        out.push({
            speed: buf[i]!,
            direction: buf[i + 1]!,
            width: buf[i + 2]!,
            pressure: buf[i + 3]!,
        })
    }
    return out
}

/** Partial tldraw shape record for one RM line. Returns null for erasers. */
export function lineToDrawShape(
    shapeId: TLShapeId,
    line: Line,
): (TLShapePartial<TLDrawShape> & { x: number; y: number }) | null {
    const brush = penToBrush(line.tool)
    if (!brush || line.points.length === 0) return null

    let minX = Infinity
    let minY = Infinity
    for (const p of line.points) {
        const x = p.x * RM_SCALE,
            y = p.y * RM_SCALE
        if (x < minX) minX = x
        if (y < minY) minY = y
    }
    const rel = line.points.map((p) => ({
        x: p.x * RM_SCALE - minX,
        y: p.y * RM_SCALE - minY,
        z: 0.5,
    }))
    const segments = compressLegacySegments([{ type: 'free' as const, points: rel }])

    return {
        id: shapeId,
        type: 'draw',
        opacity: 1,
        x: minX,
        y: minY,
        props: {
            segments,
            color: 'black',
            fill: 'none',
            dash: 'draw',
            size: 'm',
            isComplete: true,
            isClosed: false,
            isPen: true,
            scale: 1,
        },
        meta: {
            rmBrush: brush,
            rmTool: line.tool,
            rmPenColor: line.color,
            rmColor: penColorName(line.color),
            rmThicknessScale: line.thicknessScale,
            rmPointData: encodeRmPointData(line.points),
        },
    }
}

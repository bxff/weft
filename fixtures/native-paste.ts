import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRootText, END_MARKER, insertText, lww, Pen, PenColor, RmDocument, setParagraphStyle, uuidToBytesLE } from '../packages/rm-format/src/index'
import { zip } from './archive'

export const sample = {
    kind: 'line' as const, tool: Pen.HIGHLIGHTER_2, color: PenColor.HIGHLIGHT, thicknessScale: 1.625,
    startingLength: 17.75, moveId: null, timestamp: END_MARKER,
    points: [
        { x: -120.25, y: 222.875, speed: 75, direction: 160, width: 0, pressure: 12 },
        { x: 12.6559, y: 260.314, speed: 37, direction: 29, width: 61, pressure: 72 },
        { x: 154.989, y: 215.111, speed: 119, direction: 21, width: 83, pressure: 249 },
    ],
}
export const argb = 0x9033aadd
export const png = readFileSync(join(__dirname, 'test-photo.png'))
export const filename = '31fce02e-0bd0-47db-b853-aea3d1860b40.png'

export function fixturePage(options: { text?: string; task?: boolean; hidden?: boolean; photos?: boolean; blank?: boolean } = {}) {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    if (options.blank) return doc.serialize()
    if (options.text) {
        createRootText(doc, { posX: -150, posY: 40, width: 600 })
        insertText(doc, null, options.text, { authorUuid })
        if (options.task) setParagraphStyle(doc, END_MARKER, 7, { authorUuid })
    }
    const stroke = doc.appendLine(sample, { authorUuid })
    stroke.extraValueData = Uint8Array.of(0x84, 1, 0xdd, 0xaa, 0x33, 0x90)
    if (options.hidden) {
        const parentId = doc.createLayer('Private draft', { authorUuid })
        doc.appendLine({ ...sample, color: PenColor.RED, points: sample.points.map(p => ({ ...p, y: p.y + 100 })) },
            { authorUuid, parentId })
        doc.setLayerVisible(parentId, false, { authorUuid })
    }
    if (options.photos) {
        const uuid = filename.slice(0, -4), stamp = doc.nextId(authorUuid)
        doc.blocks.push({
            type: 'sceneImageInfo', version: { min: 3, current: 3 }, extraData: new Uint8Array(),
            images: [{ uuid, filename: lww(stamp, filename), flags: lww(stamp, Uint8Array.of(17, 0)) }],
        })
        // One reflected, rotated asset, placed twice.
        for (const x of [-110, 110]) doc.appendImage({
            kind: 'image', uuid: lww(stamp, uuidToBytesLE(uuid)), filename,
            timestamp: END_MARKER, indices: [0, 1, 2, 2, 3, 0],
            vertices: [x, 300, 1, 0, x, 422, 0, 0, x - 80, 422, 0, 1, x - 80, 300, 1, 1],
        }, { authorUuid })
    }
    return doc.serialize()
}

export function fixtureBook(pages: Uint8Array[], options: {
    photoPage?: number; template?: string; pdf?: boolean; badCrc?: boolean; omit?: number
} = {}) {
    const root = crypto.randomUUID()
    const ids = pages.map(() => crypto.randomUUID())
    const members: [string, string | Uint8Array][] = [
        [root + '.metadata', JSON.stringify({ type: 'DocumentType', visibleName: 'Fixture', parent: '' })],
        [root + '.content', JSON.stringify({ formatVersion: 1, fileType: options.pdf ? 'pdf' : 'notebook', pages: ids })],
        [root + '.pagedata', pages.map(() => (options.template ?? 'Blank') + '\n').join('')],
    ]
    if (options.pdf) members.push([root + '.pdf', '%PDF-'])
    // Reverse the ZIP order to make it different from the reading order.
    for (let i = ids.length - 1; i >= 0; i--) {
        if (i === options.omit) continue
        const path = root + '/' + ids[i]
        members.push([path + '.rm', pages[i]!])
        if (i === options.photoPage) members.push([path + '/' + filename, png])
    }
    return zip(members, options.badCrc)
}

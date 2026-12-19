import { BlockType, RmDocument, TaggedBlockWriter, crdtId, createRootText, insertText } from '../src/index'
import { writeBlock } from '../src/blocks'

export const AUTHOR = '3db60462-7158-4c31-a2dd-0f47d0064342'
const END = crdtId(0, 0)
const ITEM = crdtId(1, 20)

export function nativePage(text: string, format?: number, extension?: number): Uint8Array {
    const output = new TaggedBlockWriter()
    output.writeHeader()
    writeBlock(output, RmDocument.empty(AUTHOR).blocks[0]!)
    output.block(BlockType.RootText, 1, 1, () => {
        output.writeId(1, END)
        output.subblock(2, () => {
            output.subblock(1, () => output.subblock(1, () => {
                output.data.writeVaruint(1)
                output.subblock(0, () => {
                    output.writeId(2, ITEM)
                    output.writeId(3, END)
                    output.writeId(4, END)
                    output.writeInt(5, 0)
                    output.subblock(6, () => {
                        const payload = new TextEncoder().encode(text)
                        output.data.writeVaruint(payload.length)
                        output.data.writeBool(true)
                        output.data.writeBytes(payload)
                        if (format !== undefined) output.writeInt(2, format)
                        if (extension !== undefined) output.writeInt(3, extension)
                    })
                })
            }))
            output.subblock(2, () => output.subblock(1, () => output.data.writeVaruint(0)))
        })
        output.subblock(3, () => {
            output.data.writeFloat64(0)
            output.data.writeFloat64(0)
        })
        output.writeFloat(4, 710)
    })
    return output.getBytes()
}

export function widthPage(author: string, width: number, clock: number, slot = 1, text = '', legacyWidth = 936): Uint8Array {
    const doc = RmDocument.empty(author)
    createRootText(doc, { posX: -410, posY: 250, width: legacyWidth })
    if (text) insertText(doc, null, text, { authorUuid: author })
    const root = doc.blocks.find(block => block.type === 'rootText')!
    const writer = new TaggedBlockWriter()
    writer.subblock(5, () => {
        writer.subblock(1, () => {
            writer.writeId(1, crdtId(slot, clock))
            writer.writeFloat(2, width)
            writer.writeByte(3, 34)
        })
        writer.writeByte(2, 56)
    })
    writer.writeByte(6, 78)
    root.extraData = writer.getBytes()
    return doc.serialize()
}

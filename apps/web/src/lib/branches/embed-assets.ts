import { RmDocument } from '@weft/rm-format'
import { imageFrame, imageTexture } from '../tldraw/image-texture'

export function fullPhoto(vertices: number[]) {
    return imageTexture(vertices)?.crop === null
}

// Keep the public CRDT identities that let branch review apply an edit to
// the right stroke. Private layer names and camera metadata are unnecessary.
export function editorInk(ink: Uint8Array) {
    const doc = RmDocument.parse(ink)
    let layer = 0
    for (const block of doc.blocks) {
        if (block.type === 'treeNode' && block.label.value) block.label = { ...block.label, value: 'Layer ' + ++layer }
        if (block.type !== 'sceneImageItem' || !block.image || block.deletedLength) continue
        const frame = imageFrame(block.image)
        if (!frame || frame.mesh || frame.texture.crop)
            throw Object.assign(Error('Use a view-only embed for a cropped photo'), { sharing: 'crop' })
    }
    return doc.serialize()
}

// Never send the original file to editors. Only opaque Weft image names
// are safe to retain because a placement needs its existing registration.
export async function editorPhoto(name: string, bytes: Uint8Array) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(png|jpe?g)$/i.test(name)) return
    const image = await createImageBitmap(new Blob([bytes.slice()]))
    const canvas = document.createElement('canvas')
    try {
        if (image.width * image.height > 16_000_000) return
        canvas.width = image.width
        canvas.height = image.height
        canvas.getContext('2d')!.drawImage(image, 0, 0)
        const type = name.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg'
        const encoded = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, 0.95))
        if (encoded?.type === type) return new Uint8Array(await encoded.arrayBuffer())
    } finally {
        image.close()
        canvas.width = canvas.height = 0
    }
}

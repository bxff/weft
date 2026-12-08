import { RmDocument, crdtId, lww, uuidToBytesLE } from '../../../packages/rm-format/src'

const owner = 'aaaaaaaa-0000-4000-a000-000000000001'
const image = 'bbbbbbbb-0000-4000-a000-000000000002'
export const filename = image + '.png'
export function nativeImage(width: number, name: string | null = filename) {
    const scene = RmDocument.empty(owner)
    if (name !== null) scene.blocks.push({
        type: 'sceneImageInfo', extraData: new Uint8Array(), version: { min: 1, current: 1 },
        images: [{ uuid: image, filename: lww(crdtId(1, 11), name),
            flags: lww(crdtId(1, 12), Uint8Array.of(17, 0)) }],
    })
    const placed = scene.appendImage({
        kind: 'image', uuid: lww(crdtId(1, 12), uuidToBytesLE(image)), timestamp: crdtId(0, 0),
        vertices: [0, 0, 0, 0, width, 0, 1, 0, width, 10, 1, 1],
        indices: [0, 1, 2], filename: null,
    }, { authorUuid: owner })
    return { scene, placed }
}

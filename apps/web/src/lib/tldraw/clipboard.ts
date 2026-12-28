import { RM_SCALE } from '@weft/rm-ink'
import { CanvasPasteError } from './canvas-paste'
import {
    AssetRecordType, createShapeId, FileHelpers, getIndices, isPageId,
    type Editor, type TLAssetId, type TLContent, type TLImageAsset, type TLImageShape, type TLShape,
} from 'tldraw'

/** The SDK pastes inside editor.run, where a bad record can crash the
 * editor. Migrate with the editor's own schema, then check the records and
 * their links before touching the live store. Older clips can create
 * binding records during migration. */
export function clipboardDrawing(store: Editor['store'], input: TLContent): TLContent {
    const records = [...input.shapes, ...input.assets, ...(input.bindings ?? []), ...(input.users ?? [])]
    const snapshot = Object.fromEntries(records.map(record => [record.id, record]))
    if (Object.keys(snapshot).length !== records.length) throw Error('Duplicate clipboard IDs')
    const result = store.schema.migrateStoreSnapshot({ schema: input.schema, store: snapshot })
    if (result.type !== 'success') throw Error('Unsupported clipboard schema')

    const shapes: TLContent['shapes'] = []
    const assets: TLContent['assets'] = []
    const bindings: NonNullable<TLContent['bindings']> = []
    const users: NonNullable<TLContent['users']> = []
    for (const record of Object.values(result.value)) {
        store.schema.validateRecord(store, record, 'createRecord', null)
        switch (record.typeName) {
            // The SDK unlocks roots in place.
            case 'shape': shapes.push({ ...record }); break
            case 'asset': assets.push(record); break
            case 'binding': bindings.push(record); break
            case 'user': users.push(record); break
            default: throw Error('Unsupported clipboard record')
        }
    }

    const byId = new Map(shapes.map(shape => [shape.id, shape]))
    const roots = new Set(input.rootShapeIds)
    if (!roots.size || roots.size !== input.rootShapeIds.length) throw Error('Invalid clipboard roots')
    // Parent checks must include already visited groups. A shared asset
    // can have just one placement under a translucent ancestor.
    const opaque = new Map<string, boolean>()
    for (const shape of shapes) {
        if (isPageId(shape.parentId) && !roots.delete(shape.id)) throw Error('Missing clipboard root')
        let node = shape
        const path = new Set<TLShape>()
        while (!isPageId(node.parentId) && !opaque.has(node.id)) {
            const parent = byId.get(node.parentId)
            if (parent?.type !== 'group' || path.has(node)) throw Error('Invalid clipboard group')
            path.add(node)
            node = parent
        }
        let fullOpacity = opaque.get(node.id) ?? (node.opacity === 1)
        for (const child of [...path].reverse()) {
            fullOpacity &&= child.opacity === 1
            opaque.set(child.id, fullOpacity)
        }
        if (shape.type === 'image' && !fullOpacity) {
            throw new CanvasPasteError('Couldn’t paste this tldraw selection. Set the photo and its groups to 100% opacity first. Otherwise the tablet would show the full photo.')
        }
    }
    if (roots.size) throw Error('Unknown clipboard root')
    for (const link of bindings) {
        if (link.type !== 'arrow' || byId.get(link.fromId)?.type !== 'arrow' ||
            !byId.has(link.toId) || link.fromId === link.toId) throw Error('Invalid arrow binding')
    }
    return { shapes, assets, bindings, users, rootShapeIds: input.rootShapeIds, schema: store.schema.serialize() }
}

export type ClipboardImage = {
    asset: TLImageAsset
    assetUuid: string
    file: Uint8Array
}

const maxBytes = 20 * 1024 * 1024

async function readImage({ src, mimeType, isAnimated }: Pick<TLImageAsset['props'], 'src' | 'mimeType' | 'isAnimated'>): Promise<ClipboardImage> {
    if (!src || (mimeType !== 'image/jpeg' && mimeType !== 'image/png') || isAnimated) {
        throw Error('Unsupported image')
    }
    const prefix = `data:${mimeType};base64,`
    if (!src.startsWith(prefix) || src.length - prefix.length > 4 * Math.ceil(maxBytes / 3)) {
        throw Error('Expected an embedded image')
    }
    const binary = atob(src.slice(prefix.length))
    const file = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) file[i] = binary.charCodeAt(i)

    const { valid_image } = await import('../../../../../device/target/revisions/weft_revisions.js')
    const assetUuid = crypto.randomUUID()
    if (!valid_image(assetUuid + (mimeType === 'image/jpeg' ? '.jpg' : '.png'), file)) throw Error('Invalid image')
    const bitmap = await createImageBitmap(new Blob([file], { type: mimeType }))
    const { width: w, height: h } = bitmap
    bitmap.close()
    return clipboardImage(file, mimeType, src, w, h, assetUuid)
}

/** Only for bytes and dimensions already checked by the image reader. */
export function clipboardImage(file: Uint8Array, mimeType: string, src: string, w: number, h: number, assetUuid = crypto.randomUUID()): ClipboardImage {
    const name = assetUuid + (mimeType === 'image/jpeg' ? '.jpg' : '.png')
    return {
        assetUuid, file,
        asset: {
            type: 'image', typeName: 'asset', id: AssetRecordType.createId(assetUuid), meta: {},
            props: { name, mimeType, src, w, h, isAnimated: false },
        },
    }
}

/** Resolve everything before touching the editor. Never reuse a foreign
 * filename, native placement, asset ID, or network URL in this notebook. */
export async function prepareClipboardImages(content: TLContent, missingPhoto: string) {
    const ids = new Set(content.shapes.flatMap(shape =>
        shape.type === 'image' && shape.props.assetId ? [shape.props.assetId] : []))
    if (ids.size !== content.assets.length) throw Error('Missing or unused assets')
    const images = new Map<TLAssetId, ClipboardImage>()
    for (const asset of content.assets) {
        if (asset.typeName !== 'asset' || asset.type !== 'image' || !ids.delete(asset.id)) throw Error('Unsupported asset')
        images.set(asset.id, await readImage(asset.props))
    }
    const shapes = content.shapes.map(shape => {
        if (shape.type !== 'image') return shape
        const image = shape.props.assetId && images.get(shape.props.assetId)
        if (!image || shape.props.crop || shape.opacity !== 1 || shape.props.url ||
            shape.meta.detached || shape.meta.weftReadOnlyNative || shape.meta.weftImageMesh ||
            (shape.meta.rmBrush && image.asset.props.src === missingPhoto)) {
            throw Error('Unsupported image placement')
        }
        return imagePlacement(shape, image)
    })
    // The default asset uploader would strip the data URL. These assets
    // already have local bytes and will be saved with the canvas edits.
    return { content: { ...content, shapes, assets: [] }, images: [...images.values()] }
}

export function imagePlacement(shape: TLImageShape, image: ClipboardImage): TLImageShape {
    return {
        ...shape, props: { ...shape.props, assetId: image.asset.id },
        meta: { rmBrush: 'rm-image', weftNativeImageUuid: image.assetUuid, weftCopyOf: true },
    }
}

/** Use the same natural size as the photo picker. Wrap a batch onto
 * additional rows so every photo is visible and can be selected. */
export async function prepareClipboardFiles(editor: Editor, files: Blob[], paperWidth: number) {
    if (!files.length || files.length > editor.options.maxFilesAtOnce ||
        files.some(f => f.size > maxBytes || !['image/png', 'image/jpeg'].includes(f.type))) {
        throw Error('Unsupported clipboard files')
    }
    const images: ClipboardImage[] = []
    const shapes: TLImageShape[] = []
    const index = getIndices(files.length)
    const parentId = editor.getCurrentPageId()
    let x = 0, y = 0, row = 0
    for (const file of files) {
        const src = await FileHelpers.blobToDataUrl(file)
        const image = await readImage({ src, mimeType: file.type, isAnimated: false })
        const { w, h } = image.asset.props
        const scale = Math.min(1, 900 / Math.max(w, h)) * RM_SCALE
        if (x && x + w * scale > paperWidth) { y += row + 16; x = 0; row = 0 }
        const props = editor.getShapeUtil<TLImageShape>('image').getDefaultProps()
        shapes.push(imagePlacement({
            typeName: 'shape', type: 'image', parentId, id: createShapeId(), index: index[shapes.length]!,
            x, y, rotation: 0, isLocked: false, opacity: 1, meta: {}, props: { ...props, w: w * scale, h: h * scale },
        }, image))
        images.push(image)
        row = Math.max(row, h * scale)
        x += w * scale + 16
    }
    const content: TLContent = {
        shapes, rootShapeIds: shapes.map(shape => shape.id), assets: [], bindings: [], schema: editor.store.schema.serialize(),
    }
    return { content, images }
}

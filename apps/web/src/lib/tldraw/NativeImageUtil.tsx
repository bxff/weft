import { HTMLContainer, ImageShapeUtil, useEditor, useUniqueSafeId, useValue,
    type SvgExportContext, type TLImageShape } from 'tldraw'
import { imageFaces, type ImageMesh } from './image-texture'

/** A read-only preview of the stored triangles. Each triangle maps UV space
 * to the shape's unit box. Clip after transforming the texture. */
export function ImageMeshPreview({ mesh, src, w, h }: { mesh: ImageMesh; src: string; w: number; h: number }) {
    const id = useUniqueSafeId()
    const faces = imageFaces(mesh)
    return <svg width={w} height={h} viewBox="0 0 1 1" preserveAspectRatio="none">
        <defs><image id={id} href={src} width="1" height="1" preserveAspectRatio="none" /></defs>
        {faces.map(({ matrix, paths }, i) => {
            const clip = id + '-' + i
            return <g key={i}>
                <clipPath id={clip}><path d={paths.join('')} /></clipPath>
                <g clipPath={'url(#' + clip + ')'}>
                    <use href={'#' + id} transform={'matrix(' + matrix.join(' ') + ')'} />
                </g>
            </g>
        })}
    </svg>
}

function NativePreview({ shape, mesh }: { shape: TLImageShape; mesh: ImageMesh }) {
    const editor = useEditor()
    const { assetId, w, h } = shape.props
    const src = useValue('native photo', () => {
        const asset = assetId && editor.getAsset(assetId)
        return asset?.type === 'image' ? asset.props.src : null
    }, [editor, assetId])
    return <HTMLContainer style={{ width: w, height: h }}>
        {src && <ImageMeshPreview mesh={mesh} src={src} w={w} h={h} />}
    </HTMLContainer>
}

export class NativeImageUtil extends ImageShapeUtil {
    override canCrop(shape: TLImageShape) {
        return shape.meta.rmBrush !== 'rm-image' && super.canCrop(shape)
    }

    override component(shape: TLImageShape) {
        const mesh = shape.meta.weftImageMesh as ImageMesh | null
        if (mesh) return <NativePreview shape={shape} mesh={mesh} />
        // Keep the placement, but mount the SDK image only when its bytes
        // arrive. Resolving a placeholder first debounces the real photo.
        if (shape.isLocked && shape.meta.rmBrush === 'rm-image' && shape.props.assetId) {
            const asset = this.editor.getAsset(shape.props.assetId)
            if (asset?.type === 'image' && !asset.props.src) return <></>
        }
        return super.component(shape)
    }

    override async toSvg(shape: TLImageShape, ctx: SvgExportContext) {
        const mesh = shape.meta.weftImageMesh as ImageMesh | null
        if (!mesh) return super.toSvg(shape, ctx)
        const { w, h, assetId } = shape.props
        const asset = assetId && this.editor.getAsset(assetId)
        if (asset?.type !== 'image' || !asset.props.src) return null
        return <ImageMeshPreview mesh={mesh} src={asset.props.src} w={w} h={h} />
    }

    override onBeforeDuplicate(source: TLImageShape, copy: TLImageShape) {
        // A paste starts a new local identity. Duplicates made before its
        // first save must follow that identity, never the foreign shape ID.
        const origin = source.meta.weftCopyOf === true ? copy.id : source.meta.weftCopyOf ?? source.id
        return { ...copy, meta: { ...copy.meta, weftCopyOf: origin } }
    }
}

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
        if (shape.meta.weftReadOnlyNative && !shape.props.assetId) {
            const { w, h } = shape.props
            return <HTMLContainer style={{ width: w, height: h }}>
                <svg width={w} height={h} viewBox="0 0 180 40" role="img" aria-label="Unsupported native photo">
                    <rect width="180" height="40" fill="#eee" />
                    <text x="90" y="24" textAnchor="middle" fill="#333" fontSize="12">Unsupported native photo</text>
                </svg>
            </HTMLContainer>
        }
        const mesh = shape.meta.weftImageMesh as ImageMesh | null
        return mesh ? <NativePreview shape={shape} mesh={mesh} /> : super.component(shape)
    }

    override async toSvg(shape: TLImageShape, ctx: SvgExportContext) {
        if (shape.meta.weftReadOnlyNative && !shape.props.assetId)
            throw Error('Cannot export a photo with unsupported native settings.')
        const mesh = shape.meta.weftImageMesh as ImageMesh | null
        if (!mesh) return super.toSvg(shape, ctx)
        const { w, h, assetId } = shape.props
        const asset = assetId && this.editor.getAsset(assetId)
        if (asset?.type !== 'image' || !asset.props.src) return null
        return <ImageMeshPreview mesh={mesh} src={asset.props.src} w={w} h={h} />
    }

    override onBeforeDuplicate(source: TLImageShape, copy: TLImageShape) {
        return { ...copy, meta: { ...copy.meta, weftCopyOf: source.meta.weftCopyOf ?? source.id } }
    }
}

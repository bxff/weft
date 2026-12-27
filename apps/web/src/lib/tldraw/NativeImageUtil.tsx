import { Fragment } from 'react'
import { FileHelpers, HTMLContainer, ImageShapeUtil, useImageOrVideoAsset, useUniqueSafeId,
    type SvgExportContext, type TLImageShape } from 'tldraw'
import { PENDING_PHOTO, nativeSource } from './image-load'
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
    const { assetId, w, h } = shape.props
    const { url } = useImageOrVideoAsset({ shapeId: shape.id, assetId, width: w })
    return <HTMLContainer style={{ width: w, height: h }}>
        {url && <ImageMeshPreview mesh={mesh} src={url} w={w} h={h} />}
    </HTMLContainer>
}

export class NativeImageUtil extends ImageShapeUtil {
    override canCrop(shape: TLImageShape) {
        return shape.meta.rmBrush !== 'rm-image' && super.canCrop(shape)
    }

    override component(shape: TLImageShape) {
        // Don't let a placeholder consume the first immediate resolution.
        // The SDK debounces subsequent resolutions of the same asset ID.
        const id = shape.props.assetId
        const asset = id && this.editor.getAsset(id)
        const src = asset?.type === 'image' ? asset.props.src : null
        if (src === PENDING_PHOTO) return <HTMLContainer />
        const mesh = shape.meta.weftImageMesh as ImageMesh | null
        const image = mesh ? <NativePreview shape={shape} mesh={mesh} /> : super.component(shape)
        return nativeSource(src) ? <Fragment key={src}>{image}</Fragment> : image
    }

    override async toSvg(shape: TLImageShape, ctx: SvgExportContext) {
        const mesh = shape.meta.weftImageMesh as ImageMesh | null
        if (!mesh) return super.toSvg(shape, ctx)
        const { w, h, assetId } = shape.props
        if (!assetId || this.editor.getAsset(assetId)?.type !== 'image') return null
        const url = await ctx.resolveAssetUrl(assetId, w)
        if (!url) return null
        const src = url.startsWith('blob:') ? await FileHelpers.urlToDataUrl(url) : url
        return <ImageMeshPreview mesh={mesh} src={src} w={w} h={h} />
    }

    override onBeforeDuplicate(source: TLImageShape, copy: TLImageShape) {
        // A paste starts a new local identity. Duplicates made before its
        // first save must follow that identity, never the foreign shape ID.
        const origin = source.meta.weftCopyOf === true ? copy.id : source.meta.weftCopyOf ?? source.id
        return { ...copy, meta: { ...copy.meta, weftCopyOf: origin } }
    }
}

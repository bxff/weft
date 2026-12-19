import { HTMLContainer, ImageShapeUtil, useEditor, useUniqueSafeId, useValue,
    type SvgExportContext, type TLImageShape } from 'tldraw'
import type { ImageMesh } from './image-texture'

/** A read-only preview of the stored triangles. Each triangle maps UV space
 * to the shape's unit box. Clip after transforming the texture. */
export function ImageMeshPreview({ mesh, src, w, h }: { mesh: ImageMesh; src: string; w: number; h: number }) {
    const id = useUniqueSafeId()
    const { vertices: v, indices } = mesh
    const faces: { matrix: string; paths: string[] }[] = []
    for (let i = 0; i < indices.length; i += 3) {
        const a = 4 * indices[i]!, b = 4 * indices[i + 1]!, c = 4 * indices[i + 2]!
        const u = v[a + 2]!, t = v[a + 3]!
        const ux = v[b + 2]! - u, uy = v[b + 3]! - t
        const vx = v[c + 2]! - u, vy = v[c + 3]! - t
        const det = ux * vy - uy * vx
        if (!det) continue
        const row = (k: number) => {
            const start = v[a + k]!, du = v[b + k]! - start, dv = v[c + k]! - start
            const x = (du * vy - dv * uy) / det
            const y = (dv * ux - du * vx) / det
            return [x, y, start - x * u - y * t] as const
        }
        const [xx, xy, x] = row(0), [yx, yy, y] = row(1)
        const matrix = [xx, yx, xy, yy, x, y]
        if (!matrix.every(Number.isFinite)) continue
        const area = (v[b]! - v[a]!) * (v[c + 1]! - v[a + 1]!) - (v[c]! - v[a]!) * (v[b + 1]! - v[a + 1]!)
        const order = area < 0 ? [a, c, b] : [a, b, c]
        const path = 'M' + order.map(j => [v[j], v[j + 1]].join(',')).join('L') + 'Z'
        // Clip adjacent triangles with a shared affine transform together.
        // Separate antialiased edges would leave a seam across an older crop.
        const transform = matrix.map(n => Number(n.toPrecision(14))).join(' ')
        const previous = faces.at(-1)
        if (previous?.matrix === transform) previous.paths.push(path)
        else faces.push({ matrix: transform, paths: [path] })
    }
    return <svg width={w} height={h} viewBox="0 0 1 1" preserveAspectRatio="none">
        <defs><image id={id} href={src} width="1" height="1" preserveAspectRatio="none" /></defs>
        {faces.map(({ matrix, paths }, i) => {
            const clip = id + '-' + i
            return <g key={i}>
                <clipPath id={clip}><path d={paths.join('')} /></clipPath>
                <g clipPath={'url(#' + clip + ')'}>
                    <use href={'#' + id} transform={'matrix(' + matrix + ')'} />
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
        return mesh ? <NativePreview shape={shape} mesh={mesh} /> : super.component(shape)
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
        return { ...copy, meta: { ...copy.meta, weftCopyOf: source.meta.weftCopyOf ?? source.id } }
    }
}

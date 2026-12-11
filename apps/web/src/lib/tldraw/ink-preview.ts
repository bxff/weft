import type { NativeCamera, NativeRasterRegion } from '@weft/rm-ink/paper-pro'

const missing = 0xffffffff
const nearest = (v: number) => v < 0 ? -Math.round(-v) : Math.round(v)

// Recover the product and addition residuals before the final rounding.
// Rounding the product first can move a tile edge by a pixel at a half tie.
function fusedTileOrigin(a: number, b: number, c: number) {
    const product = a * b
    const sum = product + c
    const splitA = 134217729 * a, splitB = 134217729 * b
    const highA = splitA - (splitA - a), highB = splitB - (splitB - b)
    const lowA = a - highA, lowB = b - highB
    const productError = ((highA * highB - product + highA * lowB) + lowA * highB) + lowA * lowB
    const added = sum - product
    const sumError = (product - (sum - added)) + (c - added)
    return sum + (productError + sumError)
}

/** Screen pixels sample the previous raster in reverse native paint order.
 * The horizontal span advances a truncated 16.16 step, restarting every
 * 2048 pixels. Vertical samples are set independently for each scanline. */
export function retainedInkAxis(sourceSize: number, sourceOrigin: number, sourceScale: number,
    size: number, origin: number, scale: number, tile: number, horizontal: boolean, result = new Uint32Array(size)) {
    result.fill(missing)
    const worldSize = tile / sourceScale
    const first = Math.floor(-sourceOrigin / tile)
    const last = Math.floor((sourceSize - 1 - sourceOrigin) / tile)
    for (let index = first; index <= last; index++) {
        const target = fusedTileOrigin(index * worldSize, scale, origin)
        const left = nearest(target)
        const length = nearest(worldSize * scale + (target - left) / 2)
        if (length <= 0) continue
        const right = left + length
        const start = Math.max(left, 0), stop = Math.min(right, size)
        const inv = -tile / length
        const step = Math.trunc(inv * 65536)
        for (let x = start; x < stop; x++) {
            const backwards = stop - 1 - x
            const advance = horizontal ? backwards % 2048 : 0
            const relative = right - 1 - x - advance
            const base = Math.trunc(((relative + 0.5) * inv + tile) * 65536 - 1)
            const sample = Math.min(tile - 1, Math.max(0, Math.floor((base + advance * step) / 65536)))
            const pixel = sourceOrigin + index * tile + sample
            if (pixel >= 0 && pixel < sourceSize) result[x] = pixel
        }
    }
    return result
}

export type InkSample = {
    image: HTMLCanvasElement | ImageBitmap
    view: NativeCamera
    bounds?: NativeRasterRegion
    hasGrain: boolean
}

export function inkPreview(canvas: HTMLCanvasElement) {
    const context = canvas.getContext('webgl2', { antialias: false, alpha: true, depth: false, stencil: false })
    if (!context) return
    const gl = context
    const program = gl.createProgram()!
    const shaders = [
        [gl.VERTEX_SHADER, `#version 300 es
        void main() {
            vec2 xy = gl_VertexID == 0 ? vec2(-1,-1) : gl_VertexID == 1 ? vec2(3,-1) : vec2(-1,3);
            gl_Position = vec4(xy,0,1);
        }`],
        [gl.FRAGMENT_SHADER, `#version 300 es
        precision highp float;
        precision highp int;
        uniform sampler2D ink;
        uniform highp usampler2D xs;
        uniform highp usampler2D ys;
        uniform int height;
        out vec4 color;
        void main() {
            uint x = texelFetch(xs,ivec2(int(gl_FragCoord.x),0),0).r;
            uint y = texelFetch(ys,ivec2(height-1-int(gl_FragCoord.y),0),0).r;
            if (x == 0xffffffffu || y == 0xffffffffu) discard;
            color = texelFetch(ink,ivec2(x,y),0);
        }`],
    ] as const
    for (const [kind, source] of shaders) {
        const shader = gl.createShader(kind)!
        gl.shaderSource(shader, source)
        gl.compileShader(shader)
        gl.attachShader(program, shader)
        gl.deleteShader(shader)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { gl.deleteProgram(program); return }
    gl.useProgram(program)
    function texture(unit: number) {
        const tex = gl.createTexture()
        gl.activeTexture(gl.TEXTURE0 + unit)
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
        return tex
    }
    for (const [unit, name] of ['ink', 'xs', 'ys'].entries()) {
        gl.uniform1i(gl.getUniformLocation(program, name), unit)
    }
    const detail = texture(0), xs = texture(1), ys = texture(2)
    const overview = texture(0)
    const uploaded = new Map<WebGLTexture | null, NativeCamera>()
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.disable(gl.DITHER)
    const height = gl.getUniformLocation(program, 'height')
    const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    const viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array
    const maps = [new Uint32Array(0), new Uint32Array(0)]
    function drawLayer(layer: InkSample, to: NativeCamera, region?: NativeRasterRegion) {
        const from = layer.view
        const tex = layer.image instanceof HTMLCanvasElement ? detail : overview
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, tex)
        if (uploaded.get(tex) !== layer.view) {
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, layer.image)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            if (gl.getError() !== gl.NO_ERROR) return false
            uploaded.set(tex, layer.view)
        }
        for (let i = 0; i < 2; i++) {
            const horizontal = i === 0
            const size = horizontal ? to.width : to.height
            gl.activeTexture(gl.TEXTURE1 + i)
            if (maps[i]!.length !== size) {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, size, 1, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, null)
                if (gl.getError() !== gl.NO_ERROR) return false
                maps[i] = new Uint32Array(size)
            }
            const map = retainedInkAxis(horizontal ? from.width : from.height, horizontal ? from.x : from.y,
                from.scale, size, horizontal ? to.x : to.y, to.scale, horizontal ? 810 : 1080, horizontal, maps[i])
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size, 1, gl.RED_INTEGER, gl.UNSIGNED_INT, map)
        }
        if (region) {
            const ratio = to.scale / from.scale
            const left = Math.max(0, Math.floor(to.x + (region.left - from.x) * ratio) - 2)
            const right = Math.min(to.width, Math.ceil(to.x + (region.right - from.x) * ratio) + 2)
            const top = Math.max(0, Math.floor(to.y + (region.top - from.y) * ratio) - 2)
            const bottom = Math.min(to.height, Math.ceil(to.y + (region.bottom - from.y) * ratio) + 2)
            gl.enable(gl.SCISSOR_TEST)
            gl.scissor(left, to.height - bottom, Math.max(0, right - left), Math.max(0, bottom - top))
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        if (region) gl.disable(gl.SCISSOR_TEST)
        return true
    }
    return {
        draw(layers: InkSample[], to: NativeCamera) {
            if (gl.isContextLost() || !to.width || !to.height || to.width * to.height > 16777216 ||
                to.width > viewport[0]! || to.height > viewport[1]! ||
                Math.max(to.width, to.height) > maxTexture ||
                layers.some(layer => Math.max(layer.image.width, layer.image.height) > maxTexture)) return false
            if (canvas.width !== to.width) canvas.width = to.width
            if (canvas.height !== to.height) canvas.height = to.height
            if (gl.drawingBufferWidth !== to.width || gl.drawingBufferHeight !== to.height) return false
            gl.viewport(0, 0, to.width, to.height)
            gl.uniform1i(height, to.height)
            gl.clear(gl.COLOR_BUFFER_BIT)
            // The detail replaces the overview throughout its original viewport,
            // including transparent texels. A foreground mask is one layer.
            return layers.every((layer, index) => drawLayer(layer, to, index === 0 ? layer.bounds : undefined))
        },
        dispose() {
            for (const tex of [detail, xs, ys, overview]) gl.deleteTexture(tex)
            gl.deleteProgram(program)
            gl.getExtension('WEBGL_lose_context')?.loseContext()
        },
    }
}

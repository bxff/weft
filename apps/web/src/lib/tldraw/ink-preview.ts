import type { NativeCamera } from '@weft/rm-ink/paper-pro'

const missing = 0xffffffff
const nearest = (v: number) => v < 0 ? -Math.round(-v) : Math.round(v)

/** Screen pixels sample the previous raster in reverse native paint order.
 * The horizontal span advances a truncated 16.16 step, restarting every
 * 2048 pixels. Vertical samples are set independently for each scanline. */
export function retainedInkAxis(sourceSize: number, sourceOrigin: number, sourceScale: number,
    size: number, origin: number, scale: number, tile: number, horizontal: boolean) {
    const result = new Uint32Array(size).fill(missing)
    const worldSize = tile / sourceScale
    const first = Math.floor(-sourceOrigin / tile)
    const last = Math.floor((sourceSize - 1 - sourceOrigin) / tile)
    for (let index = first; index <= last; index++) {
        const target = index * worldSize * scale + origin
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

export function inkPreview(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: true, depth: false, stencil: false })
    if (!gl) return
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
            color = (x == 0xffffffffu || y == 0xffffffffu) ? vec4(0) : texelFetch(ink,ivec2(x,y),0);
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
    const textures = ['ink', 'xs', 'ys'].map((name, i) => {
        gl.uniform1i(gl.getUniformLocation(program, name), i)
        const tex = gl.createTexture()
        gl.activeTexture(gl.TEXTURE0 + i)
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
        return tex
    })
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    gl.disable(gl.DITHER)
    const height = gl.getUniformLocation(program, 'height')
    return {
        upload(source: HTMLCanvasElement) {
            gl.activeTexture(gl.TEXTURE0)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
        },
        draw(from: NativeCamera, to: NativeCamera) {
            if (gl.isContextLost()) return false
            if (canvas.width !== to.width) canvas.width = to.width
            if (canvas.height !== to.height) canvas.height = to.height
            const axes = [
                retainedInkAxis(from.width, from.x, from.scale, to.width, to.x, to.scale, 810, true),
                retainedInkAxis(from.height, from.y, from.scale, to.height, to.y, to.scale, 1080, false),
            ]
            axes.forEach((pixels, i) => {
                gl.activeTexture(gl.TEXTURE1 + i)
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, pixels.length, 1, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, pixels)
            })
            gl.viewport(0, 0, to.width, to.height)
            gl.uniform1i(height, to.height)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            return true
        },
        dispose() {
            textures.forEach(t => gl.deleteTexture(t))
            gl.deleteProgram(program)
            gl.getExtension('WEBGL_lose_context')?.loseContext()
        },
    }
}

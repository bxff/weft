import { PaperProPen, Pen, PenColor } from '@weft/rm-format'
import {
    PAPER_PRO_PERMUTATION,
    strokeCos,
    strokeSin,
    type NativeCamera,
    type NativeStroke,
    viewerInkColor,
} from '@weft/rm-ink/paper-pro'
import binary from './retained-ops.wasm?url&inline'
type Core = {
    memory: WebAssembly.Memory
    heap(): number
    event_frame: (...args: number[]) => number
}
function core() {
    const bytes = Uint8Array.from(atob(binary.slice(binary.indexOf(',') + 1)), (c) => c.charCodeAt(0))
    return new WebAssembly.Instance(new WebAssembly.Module(bytes), {
        env: { sin: strokeSin, cos: strokeCos, atan2: Math.atan2 },
    }).exports as Core
}
// Keep the point buffer and color texture on the same retained shader.
function retainedBrush(tool: Pen) {
    switch (tool) {
        case PaperProPen.MECHANICAL_PENCIL_2:
        case PaperProPen.PENCIL_2: return 0
        case Pen.MARKER_2: return 1
        case Pen.PAINTBRUSH_2: return 3
        case PaperProPen.BALLPOINT_2: return 4
        case Pen.HIGHLIGHTER_2: return 5
        case Pen.SHADER: return 6
        default: return 2
    }
}

export function gpuGrain(s: NativeStroke) {
    const { line } = s
    if (![PaperProPen.MECHANICAL_PENCIL_2, Pen.MARKER_2, PaperProPen.PENCIL_2].includes(line.tool)) return false
    // The mesh path clips at the viewport instead of interpolating the
    // two triangles created when a stroke straddles the tile origin.
    const side = Math.sign(line.points[0]?.x ?? 0)
    if (line.points.some(p => side * p.x <= p.width / 8 + 1)) return false
    const pts = line.points
    if (pts.length < 2 || (pts[0]!.x === pts.at(-1)!.x && pts[0]!.y === pts.at(-1)!.y)) return false
    let lastX = 0,
        lastY = 0,
        lastLen = 0
    for (let i = 1; i < pts.length; i++) {
        const dx = pts[i]!.x - pts[i - 1]!.x,
            dy = pts[i]!.y - pts[i - 1]!.y,
            len = Math.hypot(dx, dy)
        if (len < 0.01 || (lastLen && dx * lastX + dy * lastY < 0.965 * len * lastLen)) return false
        lastX = dx
        lastY = dy
        lastLen = len
    }
    return true
}
export const exactDivision = `// Correct a hardware float quotient using the exact low word of its mantissa remainder.
float exactDiv(float a,float b){
    float q=a/b;
    if(q==0.||isinf(q)||isnan(q))return q;
    uint A=floatBitsToUint(a),B=floatBitsToUint(b),Q=floatBitsToUint(q);
    uint x=(A&0x7fffffu)|0x800000u,y=(B&0x7fffffu)|0x800000u,m=(Q&0x7fffffu)|0x800000u;
    int adj=int(x<y),e=int((A>>23)&255u)-int((B>>23)&255u)+127-adj;
    if(e<1||e>254)return q;
    int shift=int((Q>>23)&255u)-e;
    if(shift>0)m<<=1;else if(shift<0)m>>=1;
    int rem=int((x<<uint(23+adj))-m*y),den=int(y);
    int delta=rem/den;m=uint(int(m)+delta);rem-=delta*den;
    if(rem<0){m--;rem+=den;}
    if(2*rem>den||(2*rem==den&&(m&1u)!=0u))m++;
    if(m>=0x1000000u){m>>=1;e++;}
    return uintBitsToFloat(((A^B)&0x80000000u)|(uint(e)<<23)|(m&0x7fffffu));
}
`

export function orderedOps(gl: WebGL2RenderingContext) {
    const maxSize: number = gl.getParameter(gl.MAX_TEXTURE_SIZE)
    const w = core(),
        header = Math.ceil(w.heap() / 8) * 8
    let count = 0,
        first = 0,
        cap = 65536
    function reserve(end: number) {
        if (!Number.isSafeInteger(end) || end > 512 * 1024 * 1024)
            throw RangeError('Ink command memory limit exceeded')
        if (end > w.memory.buffer.byteLength)
            w.memory.grow(Math.ceil((end - w.memory.buffer.byteLength) / 65536))
    }
    function program(v: string, f: string) {
        const p = gl.createProgram()!
        for (const [kind, src] of [
            [gl.VERTEX_SHADER, v],
            [gl.FRAGMENT_SHADER, f],
        ] as const) {
            const shader = gl.createShader(kind)!
            gl.shaderSource(shader, src)
            gl.compileShader(shader)
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader)!)
            gl.attachShader(p, shader)
            gl.deleteShader(shader)
        }
        gl.linkProgram(p)
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(p)!)
        return p
    }
    const resolve = program(
        `#version 300 es
    void main(){vec2 xy=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(xy*2.-1.,0.,1.);}`,
        `#version 300 es
    precision highp float;precision highp int;precision highp usampler2D;
    ${exactDivision}
    uniform sampler2D grainIds; uniform usampler2D grain;uniform usampler2D palette;uniform usampler2D firstOp;uniform usampler2D commands;
    uniform int height;uniform ivec2 camera;uniform float invScale;out vec4 outputColor;
    uvec4 entry(uint offset){return texelFetch(palette,ivec2(offset&255u,offset>>8),0);}
    uvec4 getWord(uint offset){return texelFetch(commands,ivec2(offset&1023u,offset>>10),0);}
    uvec3 div255(uvec3 a){return (a+((a+257u)>>8))>>8;}
    int perm(int x,int y){return int(texelFetch(grain,ivec2(x&255,y&255),0).g);}
    int noise(vec2 p){
        ivec2 ij=ivec2(p)-ivec2(lessThan(p,vec2(0)));ivec2 w=ivec2((p-vec2(ij))*255.);
        int u=perm(ij.x,ij.y)*(255-w.x)+perm(ij.x+1,ij.y)*w.x;
        int l=perm(ij.x,ij.y+1)*(255-w.x)+perm(ij.x+1,ij.y+1)*w.x;
        return (u*(255-w.y)+l*w.y)>>16;
    }
    void mixInk(inout uvec4 dst,uint ref,uint coverage,ivec2 tile){
        uvec4 rgba=entry(ref*2u);uint kind=entry(ref*2u+1u).r;
        if(kind==2u){dst=rgba;return;}
        if(kind>=3u){
            coverage&=uint(perm(tile.x,tile.y))|240u;
            if(kind==4u){dst=min(uvec4(255),dst+rgba*coverage/255u);return;}
            uint lum=76u*dst.r+150u*dst.g+29u*dst.b;
            uint mask=dst.a==0u?coverage:div255(uvec3((lum/dst.a)*coverage)).x;
            uint op=rgba.a*mask/255u,keep=(255u-op);
            // Match the native packed ARGB write, including carries from RGB beyond alpha.
            uvec3 values=div255((rgba.rgb*mask/255u)*(255u-dst.a+dst.rgb)+dst.rgb*keep);
            uint alpha=dst.a+op-div255(uvec3(dst.a*op)).x;
            uint word=(alpha<<24)|(values.r<<16)|(values.g<<8)|values.b;
            dst=uvec4((word>>16)&255u,(word>>8)&255u,word&255u,word>>24);return;
        }
        uint opacity=rgba.a*coverage/255u,keep=255u-opacity;
        uvec3 src=rgba.rgb*coverage/255u,sum=src*255u;
        if(kind==1u)sum=src*(255u-dst.a)+min(src*dst.a,dst.rgb*opacity);
        dst.rgb=div255(sum+dst.rgb*keep);dst.a=kind==1u?opacity+dst.a-dst.a*opacity/255u:opacity+dst.a*keep/255u;
    }
    void main(){
        ivec2 px=ivec2(gl_FragCoord.x,float(height)-gl_FragCoord.y),pos=px-camera;
        ivec2 tile=((pos%ivec2(810,1080))+ivec2(810,1080))%ivec2(810,1080);
        uint node=texelFetch(firstOp,ivec2(px.x/32,px.y),0).r,pending=0u,best=0u;
        uvec3 bits=uvec3(round(texelFetch(grainIds,ivec2(gl_FragCoord.xy),0).rgb*255.));
        uint lastId=(bits.r<<16)|(bits.g<<8)|bits.b;
        uvec4 dst=entry(lastId*2u);
        while(node!=0u){
            uint base=node;uvec4 hdr=getWord(base);node=hdr.x;uint id=hdr.w&0x7fffffffu;
            int lo=int(hdr.y),hi=int(hdr.z);if(id<=lastId || px.x<lo||px.x>hi)continue;
            if(pending!=0u&&id!=pending){mixInk(dst,pending,best,tile);pending=0u;best=0u;}
            uint brush=entry(id*2u+1u).g;
            if(brush==6u){pending=id;best=max(best,getWord(base+1u).r);continue;}
            if((hdr.w&0x80000000u)!=0u){
                if(brush==5u){pending=id;best=255u;}else mixInk(dst,id,255u,tile);
                continue;
            }
            if(brush==5u||brush==2u){
                uint x=uint(px.x-lo);uvec4 bytes=getWord(base+1u+(x>>4));
                uint alpha=(bytes[int((x>>2)&3u)]>>(8u*(x&3u)))&255u;
                if(brush==5u){pending=id;best=max(best,alpha);}else if(alpha!=0u)mixInk(dst,id,alpha,tile);
                continue;
            }
            vec4 v=uintBitsToFloat(getWord(base+1u)),d=uintBitsToFloat(getWord(base+2u));
            for(int x=lo;x<px.x;x++)v+=d;
            if(brush==0u||brush==1u||brush==3u){
                float t=v.z;
                if(brush!=0u||v.w>2.){
                    float ratio=abs(v.y/v.w),u=(ratio-.5)*2.;
                    if(ratio>1.)t=0.;else if(ratio>=.5)t*=1.-u*u*(3.-2.*u);
                }
                int sheet=brush==0u?int(texelFetch(grain,pos&ivec2(255),0).r):perm(tile.x,tile.y);
                int threshold=brush==0u?sheet+(noise(v.xy)>>3):(sheet+3*noise(v.xy))>>2;
                if(float(threshold)<=t)dst=entry(id*2u);
            }else{
                vec3 f=brush==4u?uintBitsToFloat(getWord(base+3u).xyz):vec3(0.);float r=brush==4u?f.x:v.x,dist=abs(v.y),clear=r-.75;
                if(dist>r)continue;
                float ink=1.;
                if(brush==4u){float n=exactDiv(float(noise(vec2(v.x,v.y*invScale))),255.);if(n>f.z)continue;if(n>=f.y)ink=1.-exactDiv(n-f.y,f.z-f.y);}
                uint coverage=uint((dist<clear?ink:ink*(1.-exactDiv(dist-clear,r-clear)))*255.);
                if(brush==5u){pending=id;best=max(best,coverage);}else if(coverage!=0u)mixInk(dst,id,coverage,tile);
            }
        }
        if(pending!=0u)mixInk(dst,pending,best,tile);
        outputColor=all(equal(dst.rgb,uvec3(255u)))?vec4(0):vec4(vec3(dst.rgb)/255.,1.);
    }`,
    )
    gl.useProgram(resolve)
    const framebuffer = gl.createFramebuffer()!,
        grainIds = gl.createTexture()!,
        base = gl.createTexture()!,
        colors = gl.createTexture()!,
        heads = gl.createTexture()!,
        cmds = gl.createTexture()!
    function tex(slot: number, t: WebGLTexture) {
        gl.activeTexture(gl.TEXTURE0 + slot)
        gl.bindTexture(gl.TEXTURE_2D, t)
    }
    for (const [slot, t, name] of [
        [7, grainIds, 'grainIds'],
        [3, base, 'grain'],
        [4, colors, 'palette'],
        [5, heads, 'firstOp'],
        [6, cmds, 'commands'],
    ] as const) {
        tex(slot, t)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
        gl.uniform1i(gl.getUniformLocation(resolve, name), slot)
    }
    const height = gl.getUniformLocation(resolve, 'height'),
        camera = gl.getUniformLocation(resolve, 'camera'),
        invScale = gl.getUniformLocation(resolve, 'invScale')
    const texels = new Uint8Array(256 * 256 * 2),
        p = PAPER_PRO_PERMUTATION
    const lookup = (x: number, y: number) => p[p[y & 255]! + (x & 255)]!
    const lattice = (x: number, y: number) => (lookup(x, y) * 65025) >> 16
    for (let y = 0; y < 256; y++)
        for (let x = 0; x < 256; x++) {
            const k = 2 * (256 * y + x)
            texels[k] =
                (7 *
                    (Math.trunc((2 * lattice(x, y)) / 6) +
                        Math.trunc((3 * lattice(3 * x, 3 * y)) / 6) +
                        Math.trunc(lattice(7 * x, 7 * y) / 6))) >>
                3
            texels[k + 1] = lookup(x, y)
        }
    tex(3, base)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8UI, 256, 256, 0, gl.RG_INTEGER, gl.UNSIGNED_BYTE, texels)
    let width = 0,
        h = 0,
        poolRows = 0
    // A vertical pan can address the same native row commands at a different
    // screen row. Reuse the list, never a raster or an earlier camera.
    let reusable = false
    let previous: NativeCamera | undefined
    let firstY = 0,
        lastY = 0,
        pad = 0
    function sameRowBounds(v: NativeCamera, origin: number) {
        if (origin === v.y) return true
        // event_frame rounds the translated bounds before selecting native
        // tiles. Even an integer shift can cross a rounding boundary. Compare
        // the exact stored top and bottom at both origins, including cache hits.
        const strokes = new Float64Array(w.memory.buffer, header, count * 8)
        for (let i = 0; i < strokes.length; i += 8) {
            const top = strokes[i + 1]! * v.scale
            const bottom = strokes[i + 3]! * v.scale
            if (Math.floor(top + origin) - origin !== Math.floor(top + v.y) - v.y ||
                Math.ceil(bottom + origin) - origin !== Math.ceil(bottom + v.y) - v.y)
                return false
        }
        return true
    }

    function prepareRows(v: NativeCamera, bins: number, extra: number) {
        const frameHeight = v.height + extra * 2,
            total = bins * frameHeight,
            tail = first + 4 * total,
            pool = Math.ceil((tail + 4 * total) / 16) * 16
        function capture(limit: number) {
            reserve(pool + (limit + 1024) * 16)
            return w.event_frame(
                header,
                count,
                v.width,
                frameHeight,
                v.x,
                v.y + extra,
                v.scale,
                first,
                tail,
                pool,
                limit,
            )
        }
        // Extra rows must fit the existing WASM buffer and GPU texture.
        // Leave room for the unused first word and final upload row.
        const limit = extra
            ? Math.min(cap, poolRows * 1024 - 1, Math.floor((w.memory.buffer.byteLength - pool) / 16) - 1024)
            : cap
        if (limit <= 0) return false
        let used = capture(limit)
        if (extra && used > limit) return false
        while (used > cap) {
            if (used >= maxSize * 1024) throw RangeError('Ink command texture exceeds GPU capacity')
            cap = 2 ** Math.ceil(Math.log2(used))
            used = capture(cap)
        }
        const rows = Math.ceil((used + 1) / 1024)
        tex(6, cmds)
        if (rows > poolRows) {
            poolRows = 2 ** Math.ceil(Math.log2(rows))
            gl.texImage2D(
                gl.TEXTURE_2D,
                0,
                gl.RGBA32UI,
                1024,
                poolRows,
                0,
                gl.RGBA_INTEGER,
                gl.UNSIGNED_INT,
                null,
            )
            if (gl.getError() !== gl.NO_ERROR) throw Error('Ink command allocation failed')
        }
        gl.texSubImage2D(
            gl.TEXTURE_2D,
            0,
            0,
            0,
            1024,
            rows,
            gl.RGBA_INTEGER,
            gl.UNSIGNED_INT,
            new Uint32Array(w.memory.buffer, pool, rows * 4096),
        )
        // Budget a pair of rows at twice the observed command density. Their
        // four bin indices (two heads and two tails) take one 16-byte word per bin.
        const free = Math.min(cap, poolRows * 1024 - 1) - used
        const budget = extra + Math.floor(free / (bins + 4 * used / frameHeight))
        pad = Math.min(384, Math.floor(v.height / 4), budget)
        firstY = v.y + extra
        lastY = v.y - v.height - extra
        return true
    }

    return {
        load(strokes: NativeStroke[]) {
            previous = undefined
            reusable = true
            if ((strokes.length + 1) * 2 > 256 * maxSize || strokes.length >= 0x1000000)
                throw RangeError('Ink palette exceeds GPU capacity')
            const indices = strokes.flatMap((s, i) => {
                const endsOnly = gpuGrain(s)
                if (
                    endsOnly &&
                    (s.line.tool !== Pen.MARKER_2 ||
                        !s.line.points.some((p, k) => {
                            if (!k) return false
                            const q = s.line.points[k - 1]!,
                                dr = (q.width - p.width) / 8,
                                dx = q.x - p.x,
                                dy = q.y - p.y
                            return dr * dr > dx * dx + dy * dy
                        }))
                )
                    return []
                return [{ line: s.line, id: i + 1, endsOnly }]
            })
            count = indices.length
            let cursor = header + count * 64
            first = cursor + indices.reduce((n, { line }) => n + line.points.length * 48, 0)
            reserve(first)
            const f = new Float64Array(w.memory.buffer),
                u = new Uint32Array(w.memory.buffer)
            indices.forEach(({ line, id, endsOnly }, i) => {
                let l = Infinity,
                    r = -Infinity,
                    t = Infinity,
                    b = -Infinity,
                    max = 0
                const brush = retainedBrush(line.tool)
                // These brushes translate before subtracting the native tile
                // origin. Keep their exact camera-dependent rounding order.
                if (brush === 1 || brush === 3 || brush === 5) reusable = false
                const hl = brush === 5 || brush === 1
                const ptr = cursor
                for (const p of line.points) {
                    const pad = hl ? Math.abs(p.width) / 8 : 0
                    l = Math.min(l, p.x - pad)
                    r = Math.max(r, p.x + pad)
                    t = Math.min(t, p.y - pad)
                    b = Math.max(b, p.y + pad)
                    max = Math.max(max, Math.abs(p.width))
                    const o = cursor / 8
                    f[o] = p.x
                    f[o + 1] = p.y
                    f[o + 2] = p.speed
                    f[o + 3] = p.direction
                    f[o + 4] = p.width
                    f[o + 5] = p.pressure
                    cursor += 48
                }
                if (!hl) {
                    const m =
                        Math.fround(
                            Math.fround(line.thicknessScale) *
                                (line.tool === Pen.CALLIGRAPHY
                                    ? 6
                                    : line.tool === PaperProPen.MECHANICAL_PENCIL_2
                                      ? 4
                                      : line.tool === PaperProPen.PENCIL_2
                                        ? 18
                                        : brush === 3
                                          ? 15
                                          : brush === 4
                                            ? 2
                                            : brush === 6
                                              ? 10
                                              : 3) +
                                2,
                        ) / 2
                    r = l + Math.fround(r - l) + m
                    b = t + Math.fround(b - t) + m
                    l -= m
                    t -= m
                }
                const pos = header + 64 * i
                f.set([l, t, r, b, line.startingLength, max], pos / 8)
                u.set([ptr, line.points.length, brush + (endsOnly ? 16 : 0), id], pos / 4 + 12)
            })
            const bytes = new Uint8Array(Math.ceil(((strokes.length + 1) * 2) / 256) * 1024)
            bytes.set([255, 255, 255, 255])
            strokes.forEach(({ line, argb }, i) => {
                const [r, g, b, a] = viewerInkColor(line.tool, line.color, argb),
                    raw = [Pen.MARKER_2, Pen.PAINTBRUSH_2].includes(line.tool)
                const start = (i + 1) * 8
                bytes.set(raw ? [r, g, b, a] : [(r * a) / 255, (g * a) / 255, (b * a) / 255, a], start)
                bytes[start + 5] = retainedBrush(line.tool)
                bytes[start + 4] =
                    line.tool === Pen.SHADER
                        ? bytes[start] === a && bytes[start + 1] === a && bytes[start + 2] === a
                            ? 4
                            : 3
                        : [PaperProPen.MECHANICAL_PENCIL_2, PaperProPen.PENCIL_2, Pen.PAINTBRUSH_2, Pen.MARKER_2].includes(line.tool)
                          ? 2
                          : Number(line.tool === Pen.HIGHLIGHTER_2 && line.color !== PenColor.GRAY_OVERLAP)
            })
            tex(4, colors)
            gl.texImage2D(
                gl.TEXTURE_2D,
                0,
                gl.RGBA8UI,
                256,
                bytes.length / 1024,
                0,
                gl.RGBA_INTEGER,
                gl.UNSIGNED_BYTE,
                bytes,
            )
            return count > 0
        },
        begin(v: NativeCamera) {
            if (width !== v.width || h !== v.height) {
                width = v.width
                h = v.height
                tex(7, grainIds)
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
                gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, grainIds, 0)
                if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
                    throw Error('Ink framebuffer unavailable')
                tex(5, heads)
                gl.texImage2D(
                    gl.TEXTURE_2D,
                    0,
                    gl.R32UI,
                    Math.ceil(width / 32),
                    h,
                    0,
                    gl.RED_INTEGER,
                    gl.UNSIGNED_INT,
                    null,
                )
                if (gl.getError() !== gl.NO_ERROR) throw Error('Ink frame allocation failed')
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
        },
        finish(v: NativeCamera) {
            const bins = Math.ceil(v.width / 32)
            const vertical = reusable && Number.isInteger(v.y) && previous?.scale === v.scale &&
                previous.x === v.x && previous.width === v.width && previous.height === v.height &&
                Math.abs(previous.y - v.y) <= pad
            const covered = vertical && v.y <= firstY && v.y - v.height >= lastY
            const sameBounds = vertical && sameRowBounds(v, covered ? firstY : v.y + pad)
            if (!covered || !sameBounds) {
                // An interrupted capture may already have reused the command memory.
                previous = undefined
                if (!prepareRows(v, bins, sameBounds ? pad : 0)) {
                    // Don't keep retrying a speculative range that does not fit.
                    reusable = false
                    prepareRows(v, bins, 0)
                }
            }
            previous = Number.isInteger(v.y) ? { ...v } : undefined
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.bindVertexArray(null)
            gl.viewport(0, 0, v.width, v.height)
            gl.useProgram(resolve)
            tex(5, heads)
            gl.texSubImage2D(
                gl.TEXTURE_2D,
                0,
                0,
                0,
                bins,
                h,
                gl.RED_INTEGER,
                gl.UNSIGNED_INT,
                new Uint32Array(w.memory.buffer, first + (firstY - v.y) * bins * 4, bins * h),
            )
            gl.uniform1i(height, h)
            gl.uniform2i(camera, v.x, v.y)
            gl.uniform1f(invScale, 1 / Math.fround(v.scale))
            gl.drawArrays(gl.TRIANGLES, 0, 3)
        },
        dispose() {
            for (const t of [base, colors, heads, cmds, grainIds]) gl.deleteTexture(t)
            gl.deleteFramebuffer(framebuffer)
            gl.deleteProgram(resolve)
        },
    }
}

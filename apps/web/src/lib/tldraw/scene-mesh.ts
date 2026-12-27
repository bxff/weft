import { strokeCos, strokeSin } from '@weft/rm-ink/paper-pro'
import { orderedOps, gpuGrain, exactDivision } from './ordered-ops'
import { PaperProPen, Pen } from '@weft/rm-format'
import { type NativeStroke, type NativeCamera } from '@weft/rm-ink/paper-pro'

const vert = `#version 300 es
precision highp float;
layout(location=0) in uvec3 ids;
uniform highp sampler2D dataTex;
uniform highp sampler2D points;
uniform highp usampler2D palette;
uniform bool directGrain;
uniform vec2 tile;
uniform vec2 viewport;
uniform vec2 origin;
flat out int brush;
flat out vec4 color;
flat out vec2 p0,p1,p2;
flat out vec4 v0,v1,v2;
vec4 getAttr(int i){return texelFetch(dataTex,ivec2(i&1023,i>>10),0);}
bool project(uint id,out vec2 p,out vec4 v){
    int j=int(id>>10),bits=int(id&1023u);
    vec4 style=getAttr(j);
    brush=int(style.z);
    int slot=j*3,section=slot+((bits&1)!=0?2:1);
    vec4 center=texelFetch(points,ivec2(slot&255,slot>>8),0);
    if(center.w==0.)return false;
    vec4 tips=texelFetch(points,ivec2(section&255,section>>8),0);
    p=(bits&2)!=0?tips.xy:tips.zw;
    int step=(bits>>3)&15;
    if(step!=0){
        // The cache packs the two cap strips immediately after the point data.
        // Their absolute addresses travel with the two endpoint samples.
        int k=int(center.w)-2+step-1;
        vec4 tip=texelFetch(points,ivec2(k&255,k>>8),0);
        if(tip.x==-1e20)return false;
        p=(bits&4)!=0?tip.xy:tip.zw;
    }
    float h=center.x;
    v=vec4(center.z,(bits&4)!=0?h:-h,style.y,h);
    uint c=uint(style.w);
    color=vec4(float((c>>16)&255u),float((c>>8)&255u),float(c&255u),255.)/255.;
    return true;
}
void main(){
    bool valid=project(ids.x,p0,v0);valid=project(ids.y,p1,v1)&&valid;valid=project(ids.z,p2,v2)&&valid;
    if(!valid){gl_Position=vec4(-2.,-2.,0.,1.);return;}
    if(directGrain){
        uint index=uint(getAttr(int(ids.x>>10)).w)*2u;
        uvec3 rgb=texelFetch(palette,ivec2(index&255u,index>>8),0).rgb;
        color=all(equal(rgb,uvec3(255u)))?vec4(0.):vec4(vec3(rgb)/255.,1.);
    }
    vec2 lo=floor(min(min(p0,p1),p2)) + tile + origin;
    vec2 hi=ceil(max(max(p0,p1),p2)) + tile + origin;
    vec2 xy=vec2((gl_VertexID&1)==1?hi.x:lo.x,gl_VertexID>=2?hi.y:lo.y);
    gl_Position=vec4(2.*xy.x/viewport.x-1.,1.-2.*xy.y/viewport.y,0.,1.);
}`
const frag = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D grainGrid;
uniform vec2 tile;
uniform vec2 origin;
uniform vec2 viewport;
flat in vec2 p0,p1,p2;
flat in vec4 v0,v1,v2;
flat in int brush;
flat in vec4 color;
out vec4 pixel;
int noise(vec2 p){
    ivec2 ij=ivec2(p)-ivec2(lessThan(p,vec2(0)));
    ivec2 w=ivec2((p-vec2(ij))*255.);
    int upper=int(texelFetch(grainGrid,ij&ivec2(255),0).g)*(255-w.x)+int(texelFetch(grainGrid,(ij+ivec2(1,0))&ivec2(255),0).g)*w.x;
    int lower=int(texelFetch(grainGrid,(ij+ivec2(0,1))&ivec2(255),0).g)*(255-w.x)+int(texelFetch(grainGrid,(ij+ivec2(1,1))&ivec2(255),0).g)*w.x;
    return (upper*(255-w.y)+lower*w.y)>>16;
}
${exactDivision}
// Recover the product's low bits from its integer significands. The rounded
// product differs by at most half an ulp, so the low 32 bits determine the error.
float exactMad(float a,float b,float c){
    float product=a*b;
    if(product==0.||c==0.)return product+c;
    uint A=floatBitsToUint(a),B=floatBitsToUint(b),P=floatBitsToUint(product);
    int ea=int((A>>23)&255u)-127,eb=int((B>>23)&255u)-127,ep=int((P>>23)&255u)-127;
    uint am=(A&0x7fffffu)|0x800000u,bm=(B&0x7fffffu)|0x800000u,pm=(P&0x7fffffu)|0x800000u;
    int power=ea+eb-46,shift=ep-23-power;
    if(power< -126||shift<0||shift>31)return a*b+c;
    int residual=int(am*bm-(pm<<uint(shift)));
    if((P&0x80000000u)!=0u)residual=-residual;
    float low=float(residual)*uintBitsToFloat(uint(power+127)<<23);
    float sum=product+c;
    if(sum==0.)return low;
    uint C=floatBitsToUint(c),S=floatBitsToUint(sum);
    int ec=int((C>>23)&255u)-127,es=int((S>>23)&255u)-127;
    int emin=min(ep,min(ec,es));
    if(emin< -103)return a*b+c;
    uint cm=(C&0x7fffffu)|0x800000u,sm=(S&0x7fffffu)|0x800000u;
    uint pv=ep-emin>=32?0u:pm<<uint(ep-emin);
    uint cv=ec-emin>=32?0u:cm<<uint(ec-emin);
    uint sv=es-emin>=32?0u:sm<<uint(es-emin);
    if((P&0x80000000u)!=0u)pv=0u-pv;
    if((C&0x80000000u)!=0u)cv=0u-cv;
    if((S&0x80000000u)!=0u)sv=0u-sv;
    float addLow=float(int(pv+cv-sv))*uintBitsToFloat(uint(emin+104)<<23);
    return sum+(low+addLow);
}
vec4 m4(vec4 a,float b,vec4 c){return vec4(exactMad(a.x,b,c.x),exactMad(a.y,b,c.y),exactMad(a.z,b,c.z),exactMad(a.w,b,c.w));}
vec2 m2(vec2 a,float b,vec2 c){return vec2(exactMad(a.x,b,c.x),exactMad(a.y,b,c.y));}
vec4 d4(vec4 a,float b){return vec4(exactDiv(a.x,b),exactDiv(a.y,b),exactDiv(a.z,b),exactDiv(a.w,b));}
void main(){
    ivec2 p=ivec2(gl_FragCoord.x,viewport.y-gl_FragCoord.y)-ivec2(origin);
    ivec2 off=ivec2(tile);
    vec2 xy=vec2(p-off);
    vec2 a=p0,b=p1,c=p2;
    vec4 va=v0,vb=v1,vc=v2;
    if(b.y<a.y){vec2 t=a;a=b;b=t;vec4 w=va;va=vb;vb=w;}
    if(c.y<b.y){vec2 t=c;c=b;b=t;vec4 w=vc;vc=vb;vb=w;}
    if(b.y<a.y){vec2 t=a;a=b;b=t;vec4 w=va;va=vb;vb=w;}
    if(a.y==c.y)discard;
    bool upper=xy.y<=floor(b.y-.5);
    vec2 start=upper?a:b, end=upper?b:c, anchor=upper?a:c;
    vec4 initial=upper?va:vc;
    int first=int(floor(start.y+.5)),last=int(floor(end.y-.5));
    if(brush==0){first=max(first,0);last=min(last,1079);}
    if(xy.y<float(first)||xy.y>float(last)||start.y==end.y)discard;
    for(int pass=0;pass<2;pass++){
    vec4 vary;
    if(pass==0){
    float longX=(c.x-a.x)/(c.y-a.y),shortX=(end.x-start.x)/(end.y-start.y);
    vec4 longV=(vc-va)/(c.y-a.y), shortV=(upper?vb-va:vc-vb)/(end.y-start.y);
    bool longLeft=upper?longX<shortX:longX>=shortX;
    float lx=longLeft?longX:shortX,rx=longLeft?shortX:longX;
    vec4 lv=longLeft?longV:shortV,rv=longLeft?shortV:longV;
    float dy=float(upper?last:first)+.5-anchor.y;
    vec2 bounds=anchor.xx+vec2(lx,rx)*dy;
    vec4 left=initial+lv*dy,right=initial+rv*dy;
    vec4 across=bounds.y==bounds.x?vec4(0):(right-left)/(bounds.y-bounds.x);
    dy=float(first)+.5-anchor.y;
    bounds=anchor.xx+vec2(lx,rx)*dy;left=initial+lv*dy;
    for(int y=first;y<int(xy.y);y++){bounds+=vec2(lx,rx);left+=lv;}
    int x0=max(0,int(bounds.x+.5));
    if(xy.x<float(x0)||xy.x>floor(bounds.y-.5))discard;
    vary=left+across*(float(x0)+.5-bounds.x);
    for(int x=x0;x<int(xy.x);x++)vary+=across;
    }else{
    float longX=exactDiv(c.x-a.x,c.y-a.y),shortX=exactDiv(end.x-start.x,end.y-start.y);
    vec4 longV=d4(vc-va,c.y-a.y), shortV=d4(upper?vb-va:vc-vb,end.y-start.y);
    bool longLeft=upper?longX<shortX:longX>=shortX;
    float lx=longLeft?longX:shortX,rx=longLeft?shortX:longX;
    vec4 lv=longLeft?longV:shortV,rv=longLeft?shortV:longV;
    float dy=float(upper?last:first)+.5-anchor.y;
    vec2 bounds=m2(vec2(lx,rx),dy,anchor.xx);
    vec4 left=m4(lv,dy,initial),right=m4(rv,dy,initial);
    vec4 across=bounds.y==bounds.x?vec4(0):d4(right-left,bounds.y-bounds.x);
    dy=float(first)+.5-anchor.y;
    bounds=m2(vec2(lx,rx),dy,anchor.xx);left=m4(lv,dy,initial);
    for(int y=first;y<int(xy.y);y++){bounds+=vec2(lx,rx);left+=lv;}
    int x0=max(0,int(bounds.x+.5));
    if(xy.x<float(x0)||xy.x>floor(bounds.y-.5))discard;
    vary=m4(across,float(x0)+.5-bounds.x,left);
    for(int x=x0;x<int(xy.x);x++)vary+=across;
    }
    float t=vary.z;
    if(brush==0||brush==1){
        float d=abs(vary.y)/vary.w;
        if(brush==1||vary.w>2.){
            float s=(d-.5)*2.;
            if(d>1.)t=0.;else if(d>=.5)t*=1.-s*s*(3.-2.*s);
        }
        if(brush==0){
            int paper=int(texelFetch(grainGrid,p&ivec2(255),0).r);
            float decision=float(paper+(noise(vary.xy)>>3));
            if(pass==0 && abs(t-decision)<=2.)continue;
            if(!(decision<=t))discard;
        }else{
            ivec2 tilePixel=p-off;
            float decision=float((int(texelFetch(grainGrid,tilePixel&ivec2(255),0).g)+3*noise(vary.xy))>>2);
            if(pass==0 && abs(t-decision)<=2.)continue;
            if(!(decision<=t))discard;
        }
        pixel=vec4(color.rgb*color.a,color.a);
    }else{
        float dist=abs(vary.y),r=vary.x;
        float a=floor(clamp((r-dist)/.75,0.,1.)*255.)/255.*color.a;
        pixel=vec4(color.rgb*a,a);
    }
    return;
    }
    discard;
}`

// The native scanner clips and retriangulates at every 810 x 1080 tile
// before interpolation. Scissoring a mesh after interpolation can change
// a grain decision by a full pixel. Tile origins move with the page, so
// the same stroke IDs stay on the mesh throughout a pan.
export function grainPlan(scene: NativeStroke[]) {
    const mesh = new Uint8Array(scene.length + 1)
    const strokes: NativeStroke[] = []
    const bounds: { id: number; l: number; t: number; r: number; b: number }[] = []
    for (const [i, stroke] of scene.entries()) {
        if (!gpuGrain(stroke)) continue
        let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity
        for (const p of stroke.line.points) {
            const radius = Math.abs(p.width) / 8
            l = Math.min(l, p.x - radius)
            t = Math.min(t, p.y - radius)
            r = Math.max(r, p.x + radius)
            b = Math.max(b, p.y + radius)
        }
        // The axes are tile edges at every scale. Avoid allocating these meshes.
        if ((l <= 0 && r >= 0) || (t <= 0 && b >= 0)) continue
        strokes.push(stroke)
        bounds.push({ id: i + 1, l, t, r, b })
    }
    let scale: number | undefined
    return {
        scene, strokes, mesh,
        update(next: number) {
            if (next === scale) return false
            let changed = scale === undefined
            scale = next
            for (const { id, l, t, r, b } of bounds) {
                // Allow for the pencil's extra 0.375 px radius and float32 rounding.
                const inside = Number(
                    Math.floor((l * scale - 1) / 810) === Math.floor((r * scale + 1) / 810) &&
                    Math.floor((t * scale - 1) / 1080) === Math.floor((b * scale + 1) / 1080),
                )
                if (mesh[id] !== inside) {
                    mesh[id] = inside
                    changed = true
                }
            }
            return changed
        },
    }
}

export function meshSurface(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
        alpha: true,
        preserveDrawingBuffer: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
    })
    if (!gl) throw Error('WebGL2 unavailable')
    const program = gl.createProgram()!
    for (const [kind, src] of [
        [gl.VERTEX_SHADER, vert],
        [gl.FRAGMENT_SHADER, frag],
    ] as const) {
        const shader = gl.createShader(kind)!
        gl.shaderSource(shader, src)
        gl.compileShader(shader)
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader)!)
        gl.attachShader(program, shader)
        gl.deleteShader(shader)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program)!)
    gl.useProgram(program)
    gl.disable(gl.DITHER)
    const viewport = gl.getUniformLocation(program, 'viewport'),
        origin = gl.getUniformLocation(program, 'origin')
    gl.uniform1i(gl.getUniformLocation(program, 'dataTex'), 1)
    gl.uniform1i(gl.getUniformLocation(program, 'points'), 2)
    gl.uniform1i(gl.getUniformLocation(program, 'grainGrid'), 3)
    gl.uniform1i(gl.getUniformLocation(program, 'palette'), 4)
    const directGrain = gl.getUniformLocation(program, 'directGrain')
    const tile = gl.getUniformLocation(program, 'tile')
    type Bounds = { l: number; r: number; t: number; b: number; pad: number }
    type Projection = { texture: WebGLTexture; key: string; used: number }
    type Chunk = {
        firstId: number
        ids: number[]
        capBase: number
        bounds: Bounds[]
        lines: NativeStroke[]
        projections: Projection[]
        coords: Float32Array
        data: WebGLTexture
        vao: WebGLVertexArrayObject
        vb: WebGLBuffer
        count: number
        left: number
        right: number
        top: number
        bottom: number
    }
    let chunks: Chunk[] = []
    // The native single-precision scan starts losing individual sample positions
    // beyond these bounds. Leave unusually large geometry to the reference worker.
    let magnitude = 0
    let length = 0
    let maxShaderSegment = 0
    const limits = new WeakMap<NativeStroke['line'], { extent: number; length: number; segment: number }>()
    function measure(strokes: NativeStroke[]) {
        magnitude = length = maxShaderSegment = 0
        for (const { line } of strokes) {
            if (line.points.length < 2) continue
            let limit = limits.get(line)
            if (!limit) {
                let extent = Math.abs(line.thicknessScale),
                    distance = Math.abs(line.startingLength),
                    segment = 0
                let prev = line.points[0]!
                for (const p of line.points) {
                    if (!Number.isFinite(p.speed) || !Number.isFinite(p.pressure))
                        throw RangeError('Invalid ink sample')
                    const delta = Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y)
                    distance += delta
                    segment = Math.max(segment, delta + Math.abs(p.width) / 4)
                    extent = Math.max(extent, Math.abs(p.x), Math.abs(p.y), Math.abs(p.width))
                    prev = p
                }
                if (!Number.isFinite(extent) || !Number.isFinite(distance))
                    throw RangeError('Invalid ink extent')
                limit = { extent, length: distance, segment }
                limits.set(line, limit)
            }
            magnitude = Math.max(magnitude, limit.extent)
            length = Math.max(length, limit.length)
            if (line.tool === Pen.SHADER) maxShaderSegment = Math.max(maxShaderSegment, limit.segment)
        }
    }
    const ops = orderedOps(gl)
    const maxSize: number = gl.getParameter(gl.MAX_TEXTURE_SIZE)
    // Keep recently drawn tile projections when a chunk straddles a native tile boundary.
    // Extra textures are allocated only for tiles the camera has actually exposed.
    let extraProjectionBytes = 0
    let frame = 0
    let allocated = false
    let needsCompositing = true
    let plan = grainPlan([])
    function prepareRows(scale: number) {
        if (plan.update(scale)) needsCompositing = ops.loadRows(plan.scene, plan.mesh)
    }
    function newProjection(rows: number): Projection {
        const texture = gl!.createTexture()
        if (!texture || rows > maxSize) throw RangeError('Ink projection exceeds GPU capacity')
        gl!.bindTexture(gl!.TEXTURE_2D, texture)
        gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MIN_FILTER, gl!.NEAREST)
        gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MAG_FILTER, gl!.NEAREST)
        gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA32F, 256, rows, 0, gl!.RGBA, gl!.FLOAT, null)
        allocated = true
        return { texture, key: '', used: -1 }
    }
    function release(c: Chunk) {
        for (const slot of c.projections) gl!.deleteTexture(slot.texture)
        extraProjectionBytes -= (c.projections.length - 1) * c.coords.byteLength
        gl!.deleteTexture(c.data)
        gl!.deleteVertexArray(c.vao)
        gl!.deleteBuffer(c.vb)
    }
    function clear() {
        chunks.forEach(release)
        chunks = []
        plan = grainPlan([])
    }
    return {
        clear,
        dispose() {
            clear()
            ops.dispose()
            gl.deleteProgram(program)
            gl.getExtension('WEBGL_lose_context')?.loseContext()
        },
        load(scene: NativeStroke[], scale?: number) {
            measure(scene)
            const old = new Map(chunks.map((c) => [c.firstId, c]))
            chunks = []
            const ids = new Map(scene.map((s, i) => [s, i + 1]))
            ops.loadPalette(scene)
            plan = grainPlan(scene)
            if (scale !== undefined) prepareRows(scale)
            const { strokes } = plan
            for (let base = 0; base < strokes.length; base += 48) {
                const vertices: number[] = [],
                    indices: number[] = []
                let left = Infinity,
                    right = -Infinity,
                    top = Infinity,
                    bottom = -Infinity
                const lines = strokes.slice(base, base + 48)
                const capBase = lines.reduce((n, s) => n + s.line.points.length * 3, 0)
                if (capBase + lines.length * 30 > maxSize * 256)
                    throw RangeError('Ink projection exceeds GPU capacity')
                const firstId = ids.get(lines[0]!)!,
                    cached = old.get(firstId)
                if (
                    cached &&
                    cached.lines.length === lines.length &&
                    lines.every((s, i) => s.line === cached.lines[i]!.line && ids.get(s) === cached.ids[i])
                ) {
                    chunks.push(cached)
                    old.delete(firstId)
                    continue
                }
                let cursor = 0,
                    capSlot = 0
                for (const stroke of lines) {
                    const { line } = stroke
                    let segment = 0,
                        normalX = 0,
                        normalY = 0
                    const brush = line.tool === Pen.MARKER_2 ? 1 : 0
                    const points = line.points
                    let prevPair: number[] | undefined
                    let prevNx = 0,
                        prevNy = 0,
                        firstPair: number[] | undefined
                    for (const p of points) {
                        const f = Math.fround,
                            t = f(Math.max(0, Math.min(1, (p.speed * 0.25 - 3) / 97)))
                        const threshold =
                            brush === 0
                                ? f(35 + f(p.pressure / 255) * 165)
                                : f(255 * f(1 - f(f(0.4) * f(f(t * t) * f(3 - f(2 * t))))))
                        const w = p.width / 8
                        vertices.push(w, threshold, brush, ids.get(stroke)!)
                        left = Math.min(left, p.x - w)
                        right = Math.max(right, p.x + w)
                        top = Math.min(top, p.y - w)
                        bottom = Math.max(bottom, p.y + w)
                    }
                    function vertex(i: number, dx: number, dy: number, side: number, step = 0) {
                        return (
                            (cursor + i) * 1024 +
                            Math.abs(step) * 8 +
                            (side > 0 ? 4 : 0) +
                            (dx * normalX + dy * normalY < 0 ? 2 : 0) +
                            (i === segment ? 1 : 0)
                        )
                    }
                    function quad(l: number[], r: number[]) {
                        indices.push(l[0]!, r[0]!, l[1]!, l[1]!, r[0]!, r[1]!)
                    }
                    function pair(i: number, nx: number, ny: number) {
                        return [vertex(i, -nx, -ny, 1), vertex(i, nx, ny, -1)]
                    }
                    function cap(i: number, nx: number, ny: number, start: boolean) {
                        const d = start ? 1 : -1
                        let old = [vertex(i, nx * d, ny * d, 1), vertex(i, -nx * d, -ny * d, -1)]
                        // Additional pairs collapse onto the last cap section at smaller camera scales.
                        const count = 15
                        for (let k = 1; k <= count; k++) {
                            const next = [
                                vertex(i, nx * d, ny * d, 1, k),
                                vertex(i, -nx * d, -ny * d, -1, -k),
                            ]
                            quad(old, next)
                            old = next
                        }
                        capSlot++
                    }
                    for (let i = 1; i < points.length; i++) {
                        const p = points[i - 1]!,
                            q = points[i]!
                        const dx = q.x - p.x,
                            dy = q.y - p.y,
                            dist = Math.hypot(dx, dy)
                        if (!dist) continue
                        const nx = -dy / dist,
                            ny = dx / dist
                        segment = i - 1
                        normalX = nx
                        normalY = ny
                        const from = pair(i - 1, nx, ny)
                        if (!prevPair) {
                            firstPair = from
                            cap(i - 1, nx, ny, true)
                        } else
                            indices.push(
                                from[0]!,
                                prevPair[0]!,
                                prevPair[1]!,
                                prevPair[1]!,
                                prevPair[0]!,
                                from[1]!,
                            )
                        const to = pair(i, nx, ny)
                        // When the side expands or contracts faster than the centre advances,
                        // scan the steep taper with the native float32 edge stepping.
                        const dr = (q.width - p.width) / 8
                        if (brush !== 1 || dr * dr <= dx * dx + dy * dy) quad(from, to)
                        prevPair = to
                        prevNx = nx
                        prevNy = ny
                    }
                    if (prevPair && firstPair) {
                        cap(points.length - 1, prevNx, prevNy, false)
                        if (points[0]!.x === points.at(-1)!.x && points[0]!.y === points.at(-1)!.y)
                            quad(prevPair, firstPair)
                    }
                    cursor += points.length
                }
                if (!indices.length) continue
                const h = Math.ceil(vertices.length / 4096)
                const projectionRows = Math.ceil((capBase + capSlot * 15) / 256)
                if (h > maxSize || projectionRows > maxSize)
                    throw RangeError('Ink stroke data exceeds GPU capacity')
                const vao = gl.createVertexArray()!,
                    vb = gl.createBuffer()!
                const data = gl.createTexture()!
                gl.activeTexture(gl.TEXTURE1)
                gl.bindTexture(gl.TEXTURE_2D, data)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
                const v = new Float32Array(h * 4096)
                v.set(vertices)
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1024, h, 0, gl.RGBA, gl.FLOAT, v)
                gl.bindVertexArray(vao)
                gl.bindBuffer(gl.ARRAY_BUFFER, vb)
                gl.bufferData(gl.ARRAY_BUFFER, new Uint32Array(indices), gl.STATIC_DRAW)
                gl.enableVertexAttribArray(0)
                gl.vertexAttribIPointer(0, 3, gl.UNSIGNED_INT, 12, 0)
                gl.vertexAttribDivisor(0, 1)
                gl.activeTexture(gl.TEXTURE2)
                const coords = new Float32Array(projectionRows * 1024)
                const projection = newProjection(coords.length / 1024)
                const bounds = lines.map(({ line }) => {
                    let l = Infinity,
                        r = -Infinity,
                        t = Infinity,
                        b = -Infinity
                    const marker = line.tool === Pen.MARKER_2
                    for (const p of line.points) {
                        const w = marker ? p.width / 8 : 0
                        l = Math.min(l, p.x - w)
                        r = Math.max(r, p.x + w)
                        t = Math.min(t, p.y - w)
                        b = Math.max(b, p.y + w)
                    }
                    if (!marker) {
                        const m =
                            (Math.fround(line.thicknessScale) * (line.tool === PaperProPen.PENCIL_2 ? 18 : 4) +
                                2) /
                            2
                        r = l + Math.fround(r - l) + m
                        b = t + Math.fround(b - t) + m
                        l -= m
                        t -= m
                    }
                    return { l, r, t, b, pad: marker ? 2 : 0 }
                })
                chunks.push({
                    firstId,
                    ids: lines.map((s) => ids.get(s)!),
                    capBase,
                    bounds,
                    lines,
                    projections: [projection],
                    coords,
                    data,
                    vao,
                    vb,
                    count: indices.length / 3,
                    left,
                    right,
                    top,
                    bottom,
                })
            }
            old.forEach(release)
            allocated = true
        },
        paint(v: NativeCamera) {
            if (
                v.width > maxSize || v.height > maxSize ||
                !Number.isFinite(v.scale) ||
                v.scale <= 0 ||
                Math.max(Math.abs(v.x) + v.width, Math.abs(v.y) + v.height) * 7 >= 2 ** 24 ||
                magnitude * v.scale >= 2 ** 22 ||
                length * Math.max(1, v.scale) >= 2 ** 28 ||
                maxShaderSegment * v.scale > 32768
            )
                throw RangeError('Ink exceeds retained scan range')
            frame++
            prepareRows(v.scale)
            // With grain meshes alone, each surviving fragment replaces the last one.
            // Resolve its palette entry on the mesh and skip the viewport-wide pass.
            if (needsCompositing) ops.begin(v)
            else gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.useProgram(program)
            gl.uniform1i(directGrain, Number(!needsCompositing))
            gl.disable(gl.BLEND)
            gl.viewport(0, 0, v.width, v.height)
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)
            gl.uniform2f(viewport, v.width, v.height)
            gl.uniform2f(origin, v.x, v.y)
            gl.enable(gl.SCISSOR_TEST)
            for (let ty = Math.floor(-v.y / 1080) * 1080; ty < v.height - v.y; ty += 1080)
                for (let tx = Math.floor(-v.x / 810) * 810; tx < v.width - v.x; tx += 810) {
                    gl.scissor(tx + v.x, v.height - (ty + v.y + 1080), 810, 1080)
                    gl.uniform2f(tile, tx, ty)
                    for (const c of chunks) {
                        const l = Math.max(tx, -v.x),
                            r = Math.min(tx + 810, v.width - v.x),
                            t = Math.max(ty, -v.y),
                            b = Math.min(ty + 1080, v.height - v.y)
                        if (
                            c.right * v.scale < l - 2 ||
                            c.left * v.scale > r + 2 ||
                            c.bottom * v.scale < t - 2 ||
                            c.top * v.scale > b + 2 ||
                            !c.ids.some((id) => plan.mesh[id])
                        )
                            continue
                        gl.activeTexture(gl.TEXTURE2)
                        const key = v.scale + ',' + tx + ',' + ty
                        let slot = c.projections.find((p) => p.key === key)
                        if (!slot) {
                            slot = c.projections.reduce((a, b) => (a.used <= b.used ? a : b))
                            if (
                                slot.used === frame &&
                                c.projections.length < 4 &&
                                extraProjectionBytes + c.coords.byteLength <= 32 * 1024 * 1024
                            ) {
                                slot = newProjection(c.coords.length / 1024)
                                c.projections.push(slot)
                                extraProjectionBytes += c.coords.byteLength
                            }
                        }
                        slot.used = frame
                        gl.bindTexture(gl.TEXTURE_2D, slot.texture)
                        if (slot.key !== key) {
                            slot.key = key
                            let i = 0
                            const f = Math.fround
                            for (let si = 0; si < c.lines.length; si++) {
                                const { line } = c.lines[si]!,
                                    e = c.bounds[si]!
                                const startX =
                                    Math.floor(
                                        (Math.max(0, Math.floor(e.l * v.scale + v.x) - e.pad) - v.x) / 810,
                                    ) * 810
                                const startY =
                                    Math.floor(
                                        (Math.max(0, Math.floor(e.t * v.scale + v.y) - e.pad) - v.y) / 1080,
                                    ) * 1080
                                const include =
                                    plan.mesh[c.ids[si]!] === 1 &&
                                    tx >= startX &&
                                    ty >= startY &&
                                    tx + v.x < Math.ceil(e.r * v.scale + v.x) + e.pad &&
                                    ty + v.y < Math.ceil(e.b * v.scale + v.y) + e.pad

                                if (!include) {
                                    for (let end = i + line.points.length * 12; i < end; i += 12)
                                        c.coords[i + 3] = 0
                                    continue
                                }
                                let previousX = 0,
                                    previousY = 0,
                                    len = f(f(line.startingLength) * f(v.scale)),
                                    first = true,
                                    prevR = 0
                                const marker = line.tool === Pen.MARKER_2
                                const lineStart = i,
                                    lineEnd = i + (line.points.length - 1) * 12
                                const lengthFreq = marker ? f(f(0.02) / f(v.scale)) : f(0.02),
                                    halfFreq = marker ? f(1.5 / f(v.scale)) : f(1.5)
                                for (const p of line.points) {
                                    const x = f(p.x * v.scale - tx),
                                        y = f(p.y * v.scale - ty)
                                    const r = f(
                                        (marker
                                            ? f(f(p.width * 0.25) * f(v.scale))
                                            : f(f(p.width * 0.25) * f(v.scale) + 0.75)) * 0.5,
                                    )
                                    if (!first) {
                                        const dx = f(x - previousX),
                                            dy = f(y - previousY),
                                            dist = f(Math.sqrt(f(dx * dx + f(dy * dy))))
                                        len = f(len + dist)
                                        const nx = f(-dy / dist),
                                            ny = f(dx / dist)
                                        c.coords[i - 4] = previousX - nx * prevR
                                        c.coords[i - 3] = previousY - ny * prevR
                                        c.coords[i - 2] = previousX + nx * prevR
                                        c.coords[i - 1] = previousY + ny * prevR
                                        c.coords[i + 4] = x - nx * r
                                        c.coords[i + 5] = y - ny * r
                                        c.coords[i + 6] = x + nx * r
                                        c.coords[i + 7] = y + ny * r
                                    }
                                    first = false
                                    previousX = x
                                    previousY = y
                                    prevR = r
                                    c.coords[i] = i === lineStart || i === lineEnd ? x : f(r * halfFreq)
                                    c.coords[i + 1] = y
                                    c.coords[i + 2] = f(len * lengthFreq)
                                    c.coords[i + 3] = Number(include)
                                    i += 12
                                }
                                c.coords[lineStart + 3] = 2 + c.capBase + si * 30
                                c.coords[i - 9] = 2 + c.capBase + si * 30 + 15
                                for (const end of [0, 1]) {
                                    const index = end ? i - 12 : lineStart,
                                        pt = line.points[end ? line.points.length - 1 : 0]!
                                    const radius = f(
                                        (marker
                                            ? f(f(pt.width * 0.25) * f(v.scale))
                                            : f(f(pt.width * 0.25) * f(v.scale) + 0.75)) * 0.5,
                                    )
                                    const x = c.coords[index]!,
                                        y = c.coords[index + 1]!
                                    c.coords[index] = f(radius * halfFreq)
                                    const heading = end ? index + 4 : index + 10
                                    const a = f(
                                        Math.atan2(f(c.coords[heading + 1]! - y), f(c.coords[heading]! - x)),
                                    )
                                    const count = Math.min(
                                        30,
                                        Math.max(1, Math.ceil(f(radius * Math.PI) / Math.PI)),
                                    )
                                    const pairs = count <= 3 ? 1 : count >> 1,
                                        step = f(Math.PI / count)
                                    let near = f(a + step),
                                        far = f(f(a + f(Math.PI)) - step)
                                    let dst = (c.capBase + (si * 2 + end) * 15) * 4
                                    for (let k = 0; k < 15; k++) {
                                        if (k < pairs) {
                                            c.coords[dst] = radius * strokeCos(near) + x
                                            c.coords[dst + 1] = radius * strokeSin(near) + y
                                            c.coords[dst + 2] = radius * strokeCos(far) + x
                                            c.coords[dst + 3] = radius * strokeSin(far) + y
                                            near = f(near + step)
                                            far = f(far - step)
                                        } else {
                                            c.coords[dst] = -1e20
                                        }
                                        dst += 4
                                    }
                                }
                            }
                            gl.texSubImage2D(
                                gl.TEXTURE_2D,
                                0,
                                0,
                                0,
                                256,
                                c.coords.length / 1024,
                                gl.RGBA,
                                gl.FLOAT,
                                c.coords,
                            )
                        }
                        gl.activeTexture(gl.TEXTURE1)
                        gl.bindTexture(gl.TEXTURE_2D, c.data)
                        gl.bindVertexArray(c.vao)
                        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, c.count)
                    }
                }
            gl.disable(gl.SCISSOR_TEST)
            if (needsCompositing) ops.finish(v)
            if (allocated) {
                allocated = false
                if (gl.getError() !== gl.NO_ERROR) throw Error('Ink geometry allocation failed')
            }
        },
    }
}

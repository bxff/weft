import { commandBands, type Band } from './command-bands'
import { PaperProPen, Pen, PenColor } from '@weft/rm-format'
import {
    PAPER_PRO_PERMUTATION,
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
        env: { sin: Math.sin, cos: Math.cos, atan2: Math.atan2 },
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
    uniform sampler2D grainIds; uniform usampler2D grain;uniform usampler2D palette;uniform usampler2D firstOp;uniform usampler2D commands;uniform highp usampler2DArray liveCommands;uniform ivec4 bandEnds;uniform int bandFive;uniform bool live;int activeBand;
    uniform int height;uniform ivec2 camera;uniform ivec2 tileOffset;uniform float invScale;out vec4 outputColor;
    uvec4 entry(uint offset){return texelFetch(palette,ivec2(offset&255u,offset>>8),0);}
    uvec4 getWord(uint offset){ivec2 p=ivec2(offset&1023u,offset>>10);return live?texelFetch(liveCommands,ivec3(p,activeBand),0):texelFetch(commands,p,0);}
    uvec4 tightRaw(uint offset){return texelFetch(liveCommands,ivec3((offset>>2)&1023u,offset>>12,activeBand),0);}
    uint tightScalar(uint offset){return tightRaw(offset)[int(offset&3u)];}
    uvec4 tight4(uint offset){
        uvec4 a=tightRaw(offset);uint shift=offset&3u;
        if(shift==0u)return a;
        uvec4 b=tightRaw(offset+4u);
        if(shift==1u)return uvec4(a.yzw,b.x);
        if(shift==2u)return uvec4(a.zw,b.xy);
        return uvec4(a.w,b.xyz);
    }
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
        px-=tileOffset;
        activeBand=int(px.y>=bandEnds.x)+int(px.y>=bandEnds.y)+int(px.y>=bandEnds.z)+int(px.y>=bandEnds.w)+int(px.y>=bandFive);
        uint node=texelFetch(firstOp,ivec2(px.x/16,px.y),0).r,pending=0u,best=0u;
        uvec3 bits=uvec3(round(texelFetch(grainIds,ivec2(gl_FragCoord.xy),0).rgb*255.));
        uint lastId=(bits.r<<16)|(bits.g<<8)|bits.b;
        uvec4 dst=entry(lastId*2u);
        while(node!=0u){
            uint base=node,id,payload;int lo,hi;bool opaque;
            if(live){
                uvec2 words=tight4(base).xy;uint a=words.x,b=words.y;
                node=b&0x3fffffu;id=a&32767u;opaque=(a&32768u)!=0u;
                int bin=(px.x/16)*16;
                lo=bin+(int(((a>>16)&2047u)<<21)>>21);
                hi=bin+int((a>>27)|((b>>22)<<5));payload=base+2u;
            }else{
                uvec4 hdr=getWord(base);node=hdr.x;id=hdr.w&0x7fffffffu;
                lo=int(hdr.y);hi=int(hdr.z);opaque=(hdr.w&0x80000000u)!=0u;payload=base+1u;
            }
            if(id<=lastId || px.x<lo||px.x>hi)continue;
            if(pending!=0u&&id!=pending){mixInk(dst,pending,best,tile);pending=0u;best=0u;}
            uint brush=entry(id*2u+1u).g;
            if(brush==6u){pending=id;best=max(best,live?tightScalar(payload):getWord(payload).r);continue;}
            if(opaque){
                if(brush==5u){pending=id;best=255u;}else mixInk(dst,id,255u,tile);
                continue;
            }
            if(brush==5u||brush==2u){
                uint x=uint(px.x-lo);
                uint bytes=live?tightScalar(payload+(x>>2)):getWord(payload+(x>>4))[int((x>>2)&3u)];
                uint alpha=(bytes>>(8u*(x&3u)))&255u;
                if(brush==5u){pending=id;best=max(best,alpha);}else if(alpha!=0u)mixInk(dst,id,alpha,tile);
                continue;
            }
            vec4 v=uintBitsToFloat(live?tight4(payload):getWord(payload)),d=uintBitsToFloat(live?tight4(payload+4u):getWord(payload+1u));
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
                vec3 f=brush==4u?uintBitsToFloat(live?tight4(payload+8u).xyz:getWord(payload+2u).xyz):vec3(0.);float r=brush==4u?f.x:v.x,dist=abs(v.y),clear=r-.75;
                if(dist>r)continue;
                float ink=1.;
                if(brush==4u){float n=float(noise(vec2(v.x,v.y*invScale)))/255.;if(n>f.z)continue;if(n>=f.y)ink=1.-(n-f.y)/(f.z-f.y);}
                uint coverage=uint((dist<clear?ink:ink*(1.-(dist-clear)/(r-clear)))*255.);
                if(brush==5u){pending=id;best=max(best,coverage);}else if(coverage!=0u)mixInk(dst,id,coverage,tile);
            }
        }
        if(pending!=0u)mixInk(dst,pending,best,tile);
        outputColor=all(equal(dst.rgb,uvec3(255u)))?vec4(0):vec4(vec3(dst.rgb)/255.,1.);
    }`,
    )
    gl.useProgram(resolve)
    const live=gl.getUniformLocation(resolve,'live')
    const bandEnds=gl.getUniformLocation(resolve,'bandEnds'),bandFive=gl.getUniformLocation(resolve,'bandFive')
    gl.uniform1i(gl.getUniformLocation(resolve,'liveCommands'),8)
    // All active sampler uniforms must refer to complete textures, including the fallback.
    const bandTexture=gl.createTexture()
    if(!bandTexture)throw Error('Unable to reserve command atlas')
    gl.activeTexture(gl.TEXTURE8);gl.bindTexture(gl.TEXTURE_2D_ARRAY,bandTexture)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY,gl.TEXTURE_MIN_FILTER,gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY,gl.TEXTURE_MAG_FILTER,gl.NEAREST)
    gl.texImage3D(gl.TEXTURE_2D_ARRAY,0,gl.RGBA32UI,1,1,6,0,gl.RGBA_INTEGER,gl.UNSIGNED_INT,null)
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
    let residentPalette:Uint32Array|undefined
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
    // Retained vector scan commands, never a bitmap. Repaint the complete
    // viewport at the live pose. No scaled tile is ever reused for zoom.
    const offset = gl.getUniformLocation(resolve, 'tileOffset')
    type Tile = { heads: WebGLTexture; commands: WebGLTexture; bytes: number }
    const tiles = new Map<string, Tile>()
    let tileBytes = 0, previousScale = -1, cacheSafe = true, refusedView = ""
    const byteLimit = 48 * 1024 * 1024
    function drop(tile: Tile) {
        gl.deleteTexture(tile.heads); gl.deleteTexture(tile.commands); tileBytes -= tile.bytes
    }
    function clearTiles() {
        for (const tile of tiles.values()) drop(tile)
        tiles.clear(); previousScale = -1; refusedView = ""
    }
    function texture(slot: number) {
        const t = gl.createTexture()
        if(!t) throw Error("Unable to create retained commands texture")
        tex(slot, t)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
        return t
    }
    function buildTile(v: NativeCamera, x:number, y:number, pinned:Set<string>): Tile | undefined {
        const width=810, height=1080, total=Math.ceil(width/16)*height
        const tail=first+4*total, pool=Math.ceil((tail+4*total)/16)*16
        // A tile can contain much more ink than the visible part of that tile.
        // Do not let its count enlarge or poison the full-viewport fallback.
        const maxRows=Math.min(maxSize, Math.floor((byteLimit-total*4)/16384))
        if(maxRows<1) return
        const maxWords=maxRows*1024-1
        let tileCap=Math.min(cap, maxWords), used:number
        function capture(){
            reserve(pool+(tileCap+1024)*16)
            return w.event_frame(header,count,width,height,-x,-y,v.scale,first,tail,pool,tileCap)
        }
        try {
            used=capture()
            if(used>maxWords) return
            if(used>tileCap){
                tileCap=used; used=capture()
                if(used>tileCap) return
            }
        }catch(error){
            if(error instanceof RangeError && !gl.isContextLost()) return
            throw error
        }
        const rows=Math.ceil((used+1)/1024), bytes=total*4+rows*16384
        for(const [old,tile] of tiles){
            if(tileBytes+bytes<=byteLimit) break
            if(!pinned.has(old)){ tiles.delete(old); drop(tile) }
        }
        if(tileBytes+bytes>byteLimit) return
        let a:WebGLTexture|undefined, b:WebGLTexture|undefined
        // Do not hide a prior error from a different renderer stage.
        if(gl.getError()!==gl.NO_ERROR) throw Error('Ink graphics error before command allocation')
        try {
            a=texture(5); b=texture(6)
            tex(5,a); gl.texImage2D(gl.TEXTURE_2D,0,gl.R32UI,Math.ceil(width/16),height,0,gl.RED_INTEGER,gl.UNSIGNED_INT,new Uint32Array(w.memory.buffer,first,total))
            tex(6,b); gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA32UI,1024,rows,0,gl.RGBA_INTEGER,gl.UNSIGNED_INT,new Uint32Array(w.memory.buffer,pool,rows*4096))
            const error=gl.getError()
            if(error!==gl.NO_ERROR || gl.isContextLost()) throw Error('Unavailable retained commands texture')
        }catch(err){
            if(a)gl.deleteTexture(a);if(b)gl.deleteTexture(b)
            if(gl.isContextLost()) throw err
            // Any live-context allocation failure gets an exact full-viewport paint.
            return
        }
        tileBytes+=bytes
        return {heads:a,commands:b,bytes}
    }
    function paintTiles(v: NativeCamera) {
        const grid:Array<{key:string,x:number,y:number}>=[]
        for(let y=Math.floor(-v.y/1080)*1080; y<v.height-v.y;y+=1080)
            for(let x=Math.floor(-v.x/810)*810;x<v.width-v.x;x+=810)
                grid.push({key:v.scale+','+x+','+y,x,y})
        const shape=grid[0]!.key+'/'+grid.at(-1)!.key
        if(refusedView===shape)return false
        const pinned=new Set(grid.map(t=>t.key))
        for(const {key,x,y} of grid) {
            const cached=tiles.get(key)
            if(cached){tiles.delete(key);tiles.set(key,cached);continue}
            const tile=buildTile(v,x,y,pinned)
            if(!tile){clearTiles();refusedView=shape;return false}
            tiles.set(key,tile)
        }
        refusedView=''
        gl.bindFramebuffer(gl.FRAMEBUFFER,null); gl.bindVertexArray(null)
        gl.viewport(0,0,v.width,v.height); gl.useProgram(resolve)
        gl.uniform1i(height,v.height);gl.uniform2i(camera,v.x,v.y);gl.uniform1f(invScale,1/Math.fround(v.scale))
        gl.enable(gl.SCISSOR_TEST)
        try {
            for(const {key,x,y} of grid){
                    const tile=tiles.get(key)!
                    const l=Math.max(0,x+v.x), t=Math.max(0,y+v.y)
                    const r=Math.min(v.width,x+v.x+810),b=Math.min(v.height,y+v.y+1080)
                    gl.scissor(l,v.height-b,r-l,b-t)
                    tex(5,tile.heads);tex(6,tile.commands)
                    gl.uniform2i(offset,x+v.x,y+v.y);gl.drawArrays(gl.TRIANGLES,0,3)
                }
        } finally {gl.disable(gl.SCISSOR_TEST);gl.uniform2i(offset,0,0)}
        return true
    }
    const workers=commandBands()
    let submittedScale=-1
    let liveRows=0, roomId=0
    const staged=new Map<string,{id:number;view:string;good:boolean;uploaded:number;rows:number}>()
    const report={prepared:0,pack:0,complete:0,bypassed:0,overlap:0}
    if(import.meta.env.MODE==="benchmark")(globalThis as any).__atlas=report
    const viewKey=(v:NativeCamera)=>[v.width,v.height,v.x,v.y,v.scale].join(',')
    function releaseBands(){
        workers.clear();submittedScale=-1;liveRows=0;roomId++;staged.clear()
        gl.activeTexture(gl.TEXTURE8);gl.bindTexture(gl.TEXTURE_2D_ARRAY,bandTexture)
        gl.texImage3D(gl.TEXTURE_2D_ARRAY,0,gl.RGBA32UI,1,1,6,0,gl.RGBA_INTEGER,gl.UNSIGNED_INT,null)
    }
    function upload(band:Band,i:number,v:NativeCamera){
        const bh=band.hi-band.lo;if(!bh)return
        tex(5,heads)
        gl.texSubImage2D(gl.TEXTURE_2D,0,0,band.lo,Math.ceil(v.width/16),bh,gl.RED_INTEGER,gl.UNSIGNED_INT,band.heads)
        gl.activeTexture(gl.TEXTURE8);gl.bindTexture(gl.TEXTURE_2D_ARRAY,bandTexture)
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY,0,0,0,i,1024,band.rows,1,gl.RGBA_INTEGER,gl.UNSIGNED_INT,band.commands)
    }
    function openStage(v:NativeCamera){
        const id=++roomId
        const current={id,view:viewKey(v),good:width===v.width&&h===v.height,uploaded:0,rows:0}
        if(staged.size>2){const old=staged.keys().next().value;if(old)staged.delete(old)}
        staged.set(current.view,current);report.prepared++
        return (band:Band,i:number,n:number)=>{
            if(!current.good||roomId!==id||gl.isContextLost())return
            try{
                if(liveRows===0){
                    const rows=512
                    gl.activeTexture(gl.TEXTURE8);gl.bindTexture(gl.TEXTURE_2D_ARRAY,bandTexture)
                    gl.texImage3D(gl.TEXTURE_2D_ARRAY,0,gl.RGBA32UI,1024,rows,6,0,gl.RGBA_INTEGER,gl.UNSIGNED_INT,null)
                    if(gl.getError()!==gl.NO_ERROR){current.good=false;return}
                    liveRows=rows
                }
                if(band.rows>liveRows){current.good=false;return}
                upload(band,i,v)
                current.uploaded++;report.pack++
            }catch{current.good=false}
        }
    }
    const accepted={painted:0,glErrors:[] as number[]}
    if(import.meta.env.MODE==='benchmark')(globalThis as any).__packedDrawAcceptance=accepted
    function paintBands(v:NativeCamera,bands:Band[]){
        if(bands.length<2||bands.length>6)return false
        gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.bindVertexArray(null);gl.viewport(0,0,v.width,v.height);gl.useProgram(resolve)
        gl.uniform1i(height,v.height);gl.uniform2i(camera,v.x,v.y);gl.uniform1f(invScale,1/Math.fround(v.scale))
        gl.activeTexture(gl.TEXTURE8);gl.bindTexture(gl.TEXTURE_2D_ARRAY,bandTexture)
        const targetRows=Math.max(...bands.map(p=>p.rows))
        if(liveRows<targetRows){
            const rows=2**Math.ceil(Math.log2(targetRows))
            if(6*rows*16384>48*1024*1024||rows>maxSize)return false
            gl.texImage3D(gl.TEXTURE_2D_ARRAY,0,gl.RGBA32UI,1024,rows,6,0,gl.RGBA_INTEGER,gl.UNSIGNED_INT,null)
            if(gl.getError()!==gl.NO_ERROR)return false
            liveRows=rows
        }
        const key=viewKey(v), state=staged.get(key)
        const stagedOk=state?.good && state.uploaded===bands.length
        staged.delete(key)
        if(stagedOk)report.complete++
        else{
            report.bypassed++
            for (const [i,band] of bands.entries())upload(band,i,v)
        }
        gl.uniform4i(bandEnds,bands[0]?.hi??v.height,bands[1]?.hi??v.height,bands[2]?.hi??v.height,bands[3]?.hi??v.height)
        gl.uniform1i(bandFive,bands[4]?.hi??v.height)
        gl.uniform1i(live,1);gl.drawArrays(gl.TRIANGLES,0,3);gl.uniform1i(live,0)
        if(import.meta.env.MODE==='benchmark'&&(globalThis as any).__weftProofStrictGL){
            const error=gl.getError()
            if(error!==gl.NO_ERROR){accepted.glErrors.push(error);return false}
        }
        accepted.painted++;
        return true
    }
    let warmed=false
    return {
        canOverlap(v:NativeCamera,count:number){
            const s=staged.get(viewKey(v))
            if(!s?.good||s.uploaded!==count)return false
            report.overlap++;return true
        },
        warm(v:NativeCamera){
            if(warmed||count<1800)return false
            const started=performance.now()
            const pending=workers.prepare(v)
            if(!pending)return false
            warmed=true;
            void pending.then(bands=>{
                // Not published or retained. Only warm the exact kernel and reserve scratch capacity.
                if(import.meta.env.MODE==='benchmark'){
                    (globalThis as any).__weftWarmReport={elapsed:performance.now()-started,lanes:bands.length,
                        x:v.x,y:v.y,scale:v.scale,width:v.width,height:v.height}
                }
            },()=>{})
            return true
        },
        nativeResidentGeometry(){
            if(!residentPalette||count<500)return undefined
            const data=new Uint32Array(w.memory.buffer,header,count*16)
            for(let i=0;i<count;i++){
                const brush=data[16*i+14]
                if((brush!==0&&brush!==2)||data[16*i+15]!==i+1)return undefined
            }
            const paper=new Uint32Array(65536)
            for(let i=0;i<paper.length;i++)paper[i]=texels[2*i]!|(texels[2*i+1]!<<8)
            return {header,count,geometry:new Uint8Array(w.memory.buffer,header,first-header).slice(),palette:residentPalette.slice(),paper}
        },
        clear(){clearTiles();releaseBands()},
        prepare(v:NativeCamera){
            const same=submittedScale===v.scale;const initial=submittedScale<0;submittedScale=v.scale
            if(initial||same) return
            return workers.prepare(v,openStage(v))
        },
        load(strokes: NativeStroke[]) {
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
            roomId++;staged.clear();warmed=false;clearTiles()
            // These ordered brushes add the moving camera before removing the
            // native tile origin. Preserve their exact rounding in the reference path.
            cacheSafe = !indices.some(({ line }) => [1,3,5].includes(retainedBrush(line.tool)))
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
            if(import.meta.env.MODE==='benchmark'?(globalThis as any).__weftResidentGPUEnabled:!!(navigator as Navigator & {gpu?:unknown}).gpu){
                residentPalette=new Uint32Array(bytes.buffer.slice(0))
            }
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
            if (strokes.length < 32768) workers.load(()=>new Uint8Array(w.memory.buffer,header,first-header),header,count)
            else workers.clear()
            submittedScale=-1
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
                    Math.ceil(width /16),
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
        finish(v: NativeCamera, bands?:Band[]) {
            if(bands&&paintBands(v,bands)){previousScale=v.scale;return}
            const sameScale=previousScale===v.scale; previousScale=v.scale
            if(cacheSafe && sameScale && paintTiles(v)) return
            gl.useProgram(resolve)
            gl.uniform2i(offset,0,0)
            const bins = Math.ceil(v.width /16),
                total = bins * v.height,
                tail = first + 4 * total,
                pool = Math.ceil((tail + 4 * total) / 16) * 16
            function capture() {
                reserve(pool + (cap + 1024) * 16)
                return w.event_frame(
                    header,
                    count,
                    v.width,
                    v.height,
                    v.x,
                    v.y,
                    v.scale,
                    first,
                    tail,
                    pool,
                    cap,
                )
            }
            let used = capture()
            while (used > cap) {
                if (used >= maxSize * 1024) throw RangeError('Ink command texture exceeds GPU capacity')
                cap = 2 ** Math.ceil(Math.log2(used))
                used = capture()
            }
            const rows = Math.ceil((used + 1) / 1024)
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.bindVertexArray(null)
            gl.viewport(0, 0, v.width, v.height)
            gl.useProgram(resolve)
            tex(5, heads)
            if (width !== v.width || h !== v.height) {
                width = v.width
                h = v.height
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, bins, h, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, null)
            }
            gl.texSubImage2D(
                gl.TEXTURE_2D,
                0,
                0,
                0,
                bins,
                h,
                gl.RED_INTEGER,
                gl.UNSIGNED_INT,
                new Uint32Array(w.memory.buffer, first, total),
            )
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
            gl.uniform1i(height, h)
            gl.uniform2i(camera, v.x, v.y)
            gl.uniform1f(invScale, 1 / Math.fround(v.scale))
            gl.drawArrays(gl.TRIANGLES, 0, 3)
        },
        dispose() {
            releaseBands();clearTiles();gl.deleteTexture(bandTexture)
            for (const t of [base, colors, heads, cmds, grainIds]) gl.deleteTexture(t)
            gl.deleteFramebuffer(framebuffer)
            gl.deleteProgram(resolve)
        },
    }
}

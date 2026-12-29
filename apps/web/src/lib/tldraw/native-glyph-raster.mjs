// The stock glyph and checkbox raster shared by the reference and Notes workers.
export function createGlyphRaster({wasmUrl, fontUrl, weights}) {
  let runtime
  const slots = new Map()
  const masks = new Map()
  const maskBudget = 12 * 1024 * 1024
  let maskBytes = 0
  let viewportKey
  let previous

  async function initializeRuntime() {
    let api
    const wasi=new Proxy({}, {get(_,k){
      if(k==='environ_sizes_get')return (n,bytes)=>{const v=new DataView(api.memory.buffer);v.setUint32(n,0,true);v.setUint32(bytes,0,true);return 0}
      if(k==='environ_get')return ()=>0
      if(k==='fd_prestat_get')return ()=>8
      return ()=>{throw Error('Unexpected system call '+k)}
    }})
    const {instance}=await WebAssembly.instantiateStreaming(fetch(wasmUrl),{env:{
      __wasm_setjmp:()=>{},__wasm_setjmp_test:()=>{throw Error('Unexpected exception test')},__wasm_longjmp:()=>{throw Error('Glyph required FreeType recovery')}
    },wasi_snapshot_preview1:wasi})
    api=instance.exports;api._initialize()
    return api
  }
  function prime() {
    if (!runtime) {
      const pending = initializeRuntime()
      runtime = pending
      // A failed background warm-up must let the next draw try again.
      void pending.catch(() => { if (runtime === pending) runtime = undefined })
    }
    return runtime
  }

  async function warmFaces(rows) {
    const requested = [...new Set(rows.map(row => row.font))].filter(name => !slots.has(name))
    const sources = Promise.all(requested.map(async name => {
      const response = await fetch(fontUrl(name))
      if (!response.ok) throw Error('Missing face ' + name)
      return new Uint8Array(await response.arrayBuffer())
    }))
    const [api, data] = await Promise.all([prime(), sources])
    for (const [i, bytes] of data.entries()) {
      const name = requested[i]
      if (slots.has(name)) continue
      const offset = api.alloc(bytes.length)
      new Uint8Array(api.memory.buffer, offset, bytes.length).set(bytes)
      const slot = api.add_font(offset, bytes.length)
      if (slot < 0) throw Error('Invalid font ' + name)
      const weight = weights?.[name]
      if (weight !== undefined && (!Number.isSafeInteger(weight) || weight < 1 || weight > 1000 ||
          typeof api.set_weight !== 'function' || api.set_weight(slot, weight))) {
        throw Error('Unsupported font weight for ' + name)
      }
      slots.set(name, slot)
    }
    return api
  }
  async function drawNativeText(data) {
    const start=performance.now(), {rows,w,h,scale}=data
    const stock = data.missingGlyphs === 'stock-sdk-diagnostic-v1'
    // Keep the ordinary indexed and cmap paths independent of glyph zero.
    for (const { glyphId, stockNotdef, em, ch } of rows) {
      if (stockNotdef !== undefined) {
        if (!stock || glyphId !== 0 || scale !== 1 || ![32,36,46,64].includes(em) ||
            (stockNotdef !== 'no-cmap' && stockNotdef !== 'upright-only' && stockNotdef !== 'unloaded-face') || [...ch].length !== 1)
          throw Error('Invalid .notdef request')
      } else if (glyphId !== undefined && (!Number.isSafeInteger(glyphId) || glyphId <= 0 || glyphId > 65535)) {
        throw Error('Invalid glyph index')
      }
    }
    for (const box of data.boxes) {
      if (box.scriptBox !== undefined && (!stock || box.scriptBox !== true || scale !== 1 ||
          ![32,36,46,64].includes(box.size) || box.height !== undefined || box.checked !== undefined ||
          !Number.isFinite(box.x) || !Number.isFinite(box.y))) throw Error('Invalid script box request')
    }
    const api=await warmFaces(rows)
    const loaded=performance.now()
    // Qt keeps the transform delta on the shared FreeType face after a bitmap
    // cache miss. At fit the matrix is identity, so selecting the outline
    // pass does not clear that delta. The sorted fit rows model an empty cache.
    const cacheMisses = new Set(), faceDelta = new Map()
    for (const {ch,font,em,x,y,glyphId,stockNotdef} of data.fitRows) {
      if (x < -em || x >= w || y < 0 || y >= h + em || (!stockNotdef && !ch.trim())) continue
      const xFixed = Math.trunc(x*64)
      const phase = 16*Math.floor((((xFixed % 64) + 64) % 64 + 1)/16)
      const key = [font,em,glyphId === undefined ? ch : -glyphId,phase].join('/')
      if (cacheMisses.has(key)) continue
      cacheMisses.add(key)
      faceDelta.set(font, phase%64)
    }
    // A warm capture can supply the face state measured on the tablet.
    for (const [font, state] of Object.entries(data.measuredGlyphPhases)) {
      const [x,y]=state.delta
      if (!slots.has(font) || !Number.isInteger(x) || x<0 || x>=64 || y!==0 ||
          state.transform.join(',')!=='65536,0,0,65536') throw Error('Unsupported measured glyph phase')
      faceDelta.set(font,x)
    }
    const {x:panX,y:panY}=data.camera
    const {x:textX,y:textY}=data.textOrigin
    // The masks include the absolute tile transform. Edit frames at the
    // same camera can reuse them as long as the face's phase still agrees.
    const currentViewport = [panX,panY,scale,w,h,textX,textY].join('/')
    if (currentViewport !== viewportKey) {
      viewportKey = currentViewport
      masks.clear()
      maskBytes = 0
    }
    let renderedMasks = 0
    const tileOriginX=Math.trunc(panX),tileOriginY=Math.trunc(panY)
    const paints = []
    function addPaint(mask, left, baseline, l=0, t=0, r=w, b=h) {
      const x = left + mask.dx
      const y = baseline - mask.dy
      const bounds = {
        left: Math.max(l, x), top: Math.max(t, y),
        right: Math.min(r, x + mask.width), bottom: Math.min(b, y + mask.height),
      }
      if (bounds.left < bounds.right && bounds.top < bounds.bottom) {
        paints.push({ mask, x, y, ...bounds })
      }
    }
    for(const {ch,font,x,y,em,glyphX,glyphY,glyphId,stockNotdef} of rows){
      // Qt converts the projected origin to 26.6 by truncation. Rounding
      // here can advance a mask by a quarter pixel on a fractional column.
      const x64=Math.trunc(x*64),outline=em*scale>64
      const left=outline?Math.floor(x):Math.floor(x64/64)
      const phase=16*Math.floor(((x64-left*64)+1)/16)
      const baseline=outline?Math.floor(y):Math.round(Math.round(y*64)/64)
      const idx=slots.get(font)
      // Each missing scalar must pass the native face's cmap check before
      // reuse, even when two absences draw the same .notdef bitmap.
      const code=stockNotdef ? 'absent-' + ch.codePointAt(0) : glyphId===undefined ? ch.codePointAt(0) : -glyphId
      function mask(tileX,tileY){
        const shift = faceDelta.get(font) ?? 0
        const key = outline ? [idx,em,code,glyphX,glyphY,left,baseline,tileX,tileY,shift].join('/') :
          [idx,em,code,phase].join('/')
        const cached = masks.get(key)
        if (cached) return cached
        renderedMasks++
        const ptr=stockNotdef
          ? api.bitmap_notdef(idx,ch.codePointAt(0),Math.round(em*64),65536,phase)
          : outline
          ? api.outline_glyph(idx,code,Math.round(em*64),scale,glyphX,glyphY,shift,0,
              panX,panY,left,baseline,tileX,tileY,w,h,textX,textY)
          : api.bitmap(idx,code,Math.round(em*64),Math.round(scale*65536),phase)
        if(!ptr)throw Error('Invalid bitmap')
        const [dx,dy,width,height,addr]=new Int32Array(api.memory.buffer,ptr,5)
        const pixels=new Uint8Array(api.memory.buffer,addr,width*height).slice()
        const entry = {key,dx,dy,width,height,pixels}
        const bytes = pixels.byteLength + 128
        if (maskBytes + bytes <= maskBudget) {
          masks.set(key, entry)
          maskBytes += bytes
        }
        return entry
      }
      const anchorTileX=Math.floor((textX+glyphX)*scale/810),anchorTileY=Math.floor((textY+glyphY)*scale/1080)
      const first=mask(anchorTileX,anchorTileY)
      if(!first.width||!first.height)continue
      if(!outline){addPaint(first,left,baseline);continue}
      const x0=left+first.dx,y0=baseline-first.dy
      const tileX1=Math.floor((x0-tileOriginX)/810),tileY1=Math.floor((y0-tileOriginY)/1080)
      const tileX2=Math.floor((x0+first.width-1-tileOriginX)/810),tileY2=Math.floor((y0+first.height-1-tileOriginY)/1080)
      for(let tileY=tileY1;tileY<=tileY2;tileY++){
        for(let tileX=tileX1;tileX<=tileX2;tileX++){
          const l=tileOriginX+tileX*810,t=tileOriginY+tileY*1080
          addPaint(mask(tileX,tileY),left,baseline,Math.max(l,0),Math.max(t,0),Math.min(l+810,w),Math.min(t+1080,h))
        }
      }
    }
    const { retain } = data
    const full = {left:0,top:0,right:w,bottom:h}
    let bounds = full
    let baseId
    const boxesKey = retain && data.boxes.map(box =>
      [box.x,box.y,box.size,box.height,box.checked,box.scriptBox].join('/')).join(';')
    if (retain && previous && previous.id === retain.baseId &&
        previous.viewport === currentViewport && previous.boxesKey === boxesKey) {
      bounds = findDamage(previous.paints, paints)
      baseId = previous.id
    }
    previous = retain ? {
      id:retain.id, viewport:currentViewport, boxesKey,
      paints:paints.map(({mask,...paint}) => ({key:mask.key,...paint})),
    } : undefined
    const metrics = {faceDelta:Object.fromEntries(faceDelta), glyphs:rows.length,
      masks:renderedMasks, init:loaded-start}
    if (!bounds) return {frame:null, region:null, baseId, ...metrics}
    const width = bounds.right - bounds.left
    const frame = data.backing ?? new ImageData(width, bounds.bottom - bounds.top)
    if (!data.backing) frame.data.fill(255)
    else if (retain || frame.width !== w || frame.height !== h) throw Error('Expected full-page glyph backing')
    function ink(pos, coverage) {
      const inverse = 255 - coverage
      if (data.backing) {
        for (let c = pos; c < pos + 3; c++)
          frame.data[c] = Math.round(frame.data[c] * inverse / 255)
      } else {
        const gray = Math.round(frame.data[pos] * inverse / 255)
        frame.data[pos] = frame.data[pos + 1] = frame.data[pos + 2] = gray
      }
    }
    for (const paint of paints) {
      const {mask,x,y} = paint
      const left = Math.max(paint.left, bounds.left)
      const right = Math.min(paint.right, bounds.right)
      const top = Math.max(paint.top, bounds.top)
      const bottom = Math.min(paint.bottom, bounds.bottom)
      for (let dy = top; dy < bottom; dy++) {
        let offset = ((dy - bounds.top) * width + left - bounds.left) * 4
        let source = (dy - y) * mask.width + left - x
        for (let dx = left; dx < right; dx++, offset += 4, source++) {
          ink(offset, mask.pixels[source])
        }
      }
    }
    for (const box of data.boxes) {
      if (box.height !== undefined) {
        // The tablet snaps both strike edges to pixels after projection.
        // Rounding the thickness alone produces an extra row on some lines.
        const left = Math.max(bounds.left, Math.round(box.x))
        const right = Math.min(bounds.right, Math.round(box.x + box.size))
        const top = Math.max(bounds.top, Math.round(box.y))
        const bottom = Math.min(bounds.bottom, Math.round(box.y + box.height))
        for (let y = top; y < bottom; y++) {
          for (let x = left; x < right; x++) {
            const pos = ((y - bounds.top) * width + x - bounds.left) * 4
            frame.data[pos] = frame.data[pos + 1] = frame.data[pos + 2] = 0
          }
        }
        continue
      }
      if (box.scriptBox) {
        // Qt 6.10.3's 1x raster draws a one-pixel outline inset by two.
        // The PDF exporter uses a different, filled vector path.
        const left = Math.floor(box.x) + 2
        const top = Math.round(box.y) + 2
        const right = left + box.size - 5
        const bottom = top + box.size - 5
        for (let y = Math.max(0,top); y <= Math.min(h-1,bottom); y++) {
          for (let x = Math.max(0,left); x <= Math.min(w-1,right); x++) {
            if (x !== left && x !== right && y !== top && y !== bottom) continue
            const i = 4 * (y*w + x)
            frame.data[i] = frame.data[i+1] = frame.data[i+2] = 0
          }
        }
        continue
      }
      const x0 = Math.floor(box.x)
      const y0 = Math.floor(box.y)
      const bw = Math.ceil(box.x - x0 + box.size)
      const bh = Math.ceil(box.y - y0 + box.size)
      const left = Math.max(bounds.left, x0)
      const top = Math.max(bounds.top, y0)
      const right = Math.min(bounds.right, x0 + bw)
      const bottom = Math.min(bounds.bottom, y0 + bh)
      if (left >= right || top >= bottom) continue
      const ptr = api.alloc(bw * bh)
      try {
        const error = (box.checked ? api.checked_box : api.checkbox)(box.x-x0,box.y-y0,box.size,ptr,bw*bh)
        if (error) throw Error('Text decoration raster failed')
        const buf = new Uint8Array(api.memory.buffer,ptr,bw*bh)
        for (let y = top; y < bottom; y++) {
          for (let x = left; x < right; x++) {
            const pos = ((y - bounds.top) * width + x - bounds.left) * 4
            ink(pos, buf[(y-y0)*bw+x-x0])
          }
        }
      } finally {
        api.release(ptr)
      }
    }
    return {frame, region:baseId === undefined ? null : bounds, baseId, ...metrics}
  }
  return Object.assign(drawNativeText, { prime })
}

function samePaint(a, b) {
  return a.key === b.mask.key && a.x === b.x && a.y === b.y &&
    a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom
}

// An unchanged paint command outside this region cannot affect its pixels.
// Replay the full ordered list inside the region, including older masks that overlap it.
function findDamage(before, after) {
  let start = 0
  let beforeEnd = before.length
  let afterEnd = after.length
  while (start < beforeEnd && start < afterEnd && samePaint(before[start], after[start])) start++
  while (beforeEnd > start && afterEnd > start && samePaint(before[beforeEnd - 1], after[afterEnd - 1])) {
    beforeEnd--
    afterEnd--
  }
  if (beforeEnd === start && afterEnd === start) return null
  const region = {left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity}
  for (const list of [before.slice(start, beforeEnd), after.slice(start, afterEnd)]) {
    for (const rect of list) {
      region.left = Math.min(region.left, rect.left)
      region.top = Math.min(region.top, rect.top)
      region.right = Math.max(region.right, rect.right)
      region.bottom = Math.max(region.bottom, rect.bottom)
    }
  }
  return region
}

export function clearOutsideViewport(frame, clip) {
  if (!clip) return
  const { width, height, data } = frame
  const { left, top, right, bottom } = clip
  if (![left, top, right, bottom].every(Number.isInteger) ||
      left < 0 || left >= right || right > width ||
      top < 0 || top >= bottom || bottom > height) {
    throw Error('Invalid native viewport clip')
  }
  const stride = width * 4
  data.fill(255, 0, top * stride)
  data.fill(255, bottom * stride)
  if (left || right < width) {
    for (let y = top; y < bottom; y++) {
      const row = y * stride
      data.fill(255, row, row + left * 4)
      data.fill(255, row + right * 4, row + stride)
    }
  }
}

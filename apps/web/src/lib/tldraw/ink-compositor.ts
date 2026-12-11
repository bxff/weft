// Keep large native surfaces on a compositor layer during camera movement.
// Upload once per worker paint. tldraw moves the surface between paints.
export function inkCompositor(canvas: HTMLCanvasElement, onFailure: () => void) {
    const gl = canvas.getContext('webgl2', {alpha:true, antialias:false, depth:false, stencil:false})
    if (!gl) return
    const maxEdge = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    const texture = gl.createTexture()
    const frame = gl.createFramebuffer()
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, frame)
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
    let width = 0, height = 0
    let errorCheck: ReturnType<typeof setTimeout> | undefined
    return {
        upload(image: ImageBitmap) {
            if (image.width > maxEdge || image.height > maxEdge || gl.isContextLost()) {
                image.close()
                return false
            }
            if (width !== image.width || height !== image.height) {
                width = image.width
                height = image.height
                if (canvas.width !== width) canvas.width = width
                if (canvas.height !== height) canvas.height = height
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
            } else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image)
            gl.blitFramebuffer(0, 0, width, height, 0, height, width, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST)
            image.close()
            // Error polling is a synchronous GPU round trip. Keep it off
            // the input frame. Context loss is also handled by its DOM event.
            if (errorCheck === undefined) errorCheck = setTimeout(() => {
                errorCheck = undefined
                if (gl.getError() !== gl.NO_ERROR) onFailure()
            }, 250)
            return gl.drawingBufferWidth === width && gl.drawingBufferHeight === height
        },
        dispose() {
            clearTimeout(errorCheck)
            gl.deleteTexture(texture)
            gl.deleteFramebuffer(frame)
        },
    }
}

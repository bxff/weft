// Keep large native surfaces on a compositor layer during camera movement.
// Upload once per worker paint. tldraw moves the surface between paints.
export function inkViewport(canvas: HTMLCanvasElement) {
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
    return {
        upload(image: ImageBitmap) {
            const {width, height} = image
            if (width > maxEdge || height > maxEdge) {
                image.close()
                return false
            }
            if (canvas.width !== width) canvas.width = width
            if (canvas.height !== height) canvas.height = height
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
            gl.blitFramebuffer(0, 0, width, height, 0, height, width, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST)
            image.close()
            return !gl.isContextLost() && gl.drawingBufferWidth === width &&
                gl.drawingBufferHeight === height && gl.getError() === gl.NO_ERROR
        },
        dispose() {
            gl.deleteTexture(texture)
            gl.deleteFramebuffer(frame)
        },
    }
}

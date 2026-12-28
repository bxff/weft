export async function imageSize(bytes: Uint8Array, signal: AbortSignal) {
    signal.throwIfAborted()
    const bitmap = await createImageBitmap(new Blob([bytes.slice()]))
    const { width, height } = bitmap
    bitmap.close()
    signal.throwIfAborted()
    if (!width || !height) throw Error('Empty image')
    return { width, height }
}

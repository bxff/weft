/** Trigger a browser download of `bytes` as `filename`. */
export function downloadBytes(bytes: Uint8Array | Blob, filename: string, mime = 'application/octet-stream'): void {
    const url = URL.createObjectURL(bytes instanceof Blob ? bytes : new Blob([bytes as BlobPart], { type: mime }))
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    // revoke after the click has had a tick to start the download
    setTimeout(() => URL.revokeObjectURL(url), 1000)
}

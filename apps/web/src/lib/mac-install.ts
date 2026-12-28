// The only executable URL shown to readers is weft.page, or an explicitly
// staged loopback preview. Never interpolate the browsing host into a shell.
export function macInstall(value = '') {
    const origin = 'https://weft.page'
    if (!value) return { origin, base: '', arm64: '', x86_64: '' }
    const local = /^(http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{0,4})\/(arm64|x86_64)\/([a-f0-9]{64})$/.exec(value)
    if (local && Number(local[1]!.split(':')[2]) <= 65535) {
        const [, server, arch, digest] = local
        return { origin: server!, base: server!, arm64: arch === 'arm64' ? digest! : '', x86_64: arch === 'x86_64' ? digest! : '' }
    }
    const release = /^(mac-v\d+\.\d+\.\d+):([a-f0-9]{64}):([a-f0-9]{64})$/.exec(value)
    if (!release) throw Error('Invalid Try Weft release. Expected mac-vX.Y.Z:arm64-sha256:x86_64-sha256.')
    return { origin, base: 'https://github.com/bxff/weft/releases/download/' + release[1], arm64: release[2]!, x86_64: release[3]! }
}

export function macInstaller(template: string, release?: string) {
    const { base, arm64, x86_64 } = macInstall(release)
    return template
        .replace("base=''", `base='${base}'`)
        .replace("arm64) sha256=''", `arm64) sha256='${arm64}'`)
        .replace("x86_64) sha256=''", `x86_64) sha256='${x86_64}'`)
}

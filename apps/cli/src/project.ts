import { readFileSync } from 'node:fs'
import { createHeadlessProjector } from '../../web/src/lib/tldraw/headless-projection'

const faces = {
    draw: 'ShantellSans.ttf',
    sans: 'WeftOverlaySans.woff',
    serif: 'WeftOverlaySerif.woff',
    mono: 'WeftOverlayMono.woff',
}

export const projectObject = createHeadlessProjector(family => {
    const directory = import.meta.url.endsWith('.ts')
        ? '../../web/static/fonts/' + (family === 'draw' ? '' : 'projection/')
        : './fonts/'
    return Uint8Array.from(readFileSync(new URL(directory + faces[family], import.meta.url))).buffer
})

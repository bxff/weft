// Generate with Bun so the Node browser test can reuse the native TypeScript fixtures.
import { png, redrawnLabel, scene } from './mac-scene'
const mode = process.argv[2]
const { name, base, next, overlay, remote } = mode === 'capacity' ? scene(32768, 2, false)
    : mode === 'photo' ? scene(8, 2, true) : mode === 'pdf' ? scene(8, 2, false) : scene(2461, 37, true)
const revised = !mode ? redrawnLabel(base) : undefined
process.stdout.write(JSON.stringify({
    ...(revised ? { revised: { next: revised.next.toString('base64'), overlay: revised.overlay } } : {}),
    name, base: base.toString('base64'), next: next.toString('base64'), png: png.toString('base64'), overlay,
    remote: Buffer.from(remote.serialize()).toString('base64'),
}))

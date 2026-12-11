// Stage a hash-pinned data bundle. It never evaluates source or extracts paths.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const [archive, expected, overrideRoot, mode, rasterPath, rasterSha, ...extra] = process.argv.slice(2)
if (!archive || !/^[a-f0-9]{64}$/.test(expected ?? '')) {
    throw new Error('Supply a profile bundle and its expected SHA-256')
}
if (extra.length || (mode === '--notes-raster'
    ? !rasterPath || !/^[a-f0-9]{64}$/.test(rasterSha ?? '')
    : rasterPath !== undefined || (mode !== undefined && mode !== '--geometry-only'))) {
    throw new Error('Unexpected font profile staging mode')
}
let raster
if (mode === '--notes-raster') {
    if (statSync(rasterPath).size > 1_000_000) throw new Error('Notes raster is too large')
    raster = readFileSync(rasterPath)
    if (raster.length < 8 || raster.readUInt32BE(0) !== 0x0061736d ||
        createHash('sha256').update(raster).digest('hex') !== rasterSha) {
        throw new Error('Invalid or unpinned Notes raster')
    }
}
if (statSync(archive).size > 2_000_000) throw new Error('Font profile bundle too large')
const bytes = readFileSync(archive)
if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('Native font profile checksum mismatch')
}
const profile = JSON.parse(gunzipSync(bytes, { maxOutputLength: 3_000_000 }).toString('utf8'))
const faces = [
    ['Sans','regular','normal',400], ['Sans','medium','normal',500],
    ['Sans','bold','normal',700], ['Sans','italic','italic',400],
    ['Sans','bold-italic','italic',700], ['Serif','serif','normal',400],
    ['Serif','serif-bold','normal',700],
]
const serifItalics = Object.hasOwn(profile?.fonts ?? {}, 'serif-italic')
if (serifItalics) faces.push(['Serif','serif-italic','italic',400], ['Serif','serif-bold-italic','italic',700])
const names = faces.map(([,slot]) => slot)
const staticKeys = ['sansRegular','sansMedium','sansBold','sansItalic','sansBoldItalic','serifSmall','serifSmallBold']
const italicKeys = ['serifSmallItalic', 'serifSmallBoldItalic']
if (serifItalics) staticKeys.push(...italicKeys)
const hintedKeys = ['sans32','med36','bold32','ital32','serif46','serif64']
const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const exact = (x,k) => record(x) && Object.keys(x).length === k.length && k.every(y=>Object.hasOwn(x,y))

function table(x, allowed, bound) {
    if (!record(x) || Object.keys(x).length === 0 ||
        Object.entries(x).some(([name, values]) => !allowed.includes(name) || !record(values) ||
            Object.keys(values).length > 20000 || Object.entries(values).some(([c, n]) =>
                !c || [...c].length > 2 || typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > bound))) {
        throw new Error('Invalid native font spacing table')
    }
}
if (!exact(profile, ['version', 'fonts', 'advances', 'staticAdvances', 'kerning']) ||
    profile.version !== 1 || !exact(profile.fonts, names)) throw new Error('Invalid native font profile schema')
table(profile.advances, hintedKeys, 10)
table(profile.staticAdvances, staticKeys, 10)
table(profile.kerning, staticKeys, 2000)
if (serifItalics && italicKeys.some(key => !Object.keys(profile.staticAdvances[key] ?? {}).length)) {
    throw new Error('Missing serif italic spacing table')
}
const fonts = names.map((slot) => {
    const b64 = profile.fonts[slot]
    if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('Invalid font encoding')
    const data = Buffer.from(b64, 'base64')
    if (data.length < 1024 || data.length > 350_000 || data.readUInt32BE(0) !== 0x00010000) {
        throw new Error('Expected a bounded TrueType file')
    }
    return [slot, data]
})

function markerBounds(data) {
    const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
    const { parse } = require('opentype.js')
    const font = parse(Uint8Array.from(data).buffer)
    const units = font.unitsPerEm
    const scale = Math.floor((32 * 64 * 65536 + Math.floor(units / 2)) / units)
    const inFixedInk = (units) => Math.floor((Math.trunc(units) * scale + 32768) / 65536)
    return Object.fromEntries(Array.from('0123456789abcdefghijklmnopqrstuvwxyz.', (char) => {
        const glyph = font.charToGlyph(char)
        if (!glyph.index) throw new Error('Missing numbered list glyph')
        const { x1, x2 } = glyph.getBoundingBox()
        return [char, { left: Math.floor(inFixedInk(x1) / 64), right: Math.ceil(inFixedInk(x2) / 64) }]
    }))
}

const numberedMarkerBounds = markerBounds(fonts[0][1])
const root = overrideRoot ? resolve(overrideRoot) : dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = join(root, 'apps/web/src/lib/tldraw/native-font-profile.generated.json')
const stylesheet = join(root, 'apps/web/src/native-font-profile.generated.css')
const { advances, staticAdvances, kerning } = profile
if (mode === '--geometry-only') {
    if (existsSync(join(root, 'apps/web/static/fonts/native-profile'))) {
        throw new Error('The geometry-only build checkout already contains staged native font assets')
    }
    writeFileSync(stylesheet, '/* Geometry-only native profile. The editor paints using Noto. */\n')
    writeFileSync(manifest, JSON.stringify({ geometryOnly: true, advances, staticAdvances, kerning, numberedMarkerBounds }) + '\n')
    process.exit(0)
}
const fontsDir = join(root, 'apps/web/static/fonts/native-profile', expected)
const fontBase = `/fonts/native-profile/${expected}/`
mkdirSync(fontsDir, { recursive: true })
for (const [slot, data] of fonts) writeFileSync(join(fontsDir, slot + '.ttf'), data)
const wasmFile = `notes-${rasterSha}.wasm`
if (raster) writeFileSync(join(fontsDir, wasmFile), raster)
writeFileSync(stylesheet, faces.map(
    ([family,slot,style,weight]) =>
        `@font-face { font-family: 'RM Profile ${family}'; font-style: ${style}; font-weight: ${weight}; font-display: swap; src: url('/fonts/native-profile/${expected}/${slot}.ttf') format('truetype'); }`,
).join('\n') + '\n')
// Write the enabling manifest last. The default checked-in value is null.
writeFileSync(manifest,
    JSON.stringify({
        advances, staticAdvances, kerning, numberedMarkerBounds,
        ...(raster && { notesRaster: { fontBase, wasmUrl: fontBase + wasmFile, faces: names } }),
    }) + '\n')

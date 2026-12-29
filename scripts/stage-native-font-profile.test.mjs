import {test, expect} from 'bun:test'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {gzipSync} from 'node:zlib'

test('only stages complete, hash-pinned font data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-profile-test.'))
    try {
        mkdirSync(join(dir,'apps/web/src/lib/tldraw'),{recursive:true})
        const manifest = join(dir, 'apps/web/src/lib/tldraw/native-font-profile.generated.json')
        writeFileSync(manifest, 'null\n')
        const require = createRequire(new URL('../apps/web/package.json', import.meta.url))
        const font = readFileSync(require.resolve('pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'))
        const fonts = Object.fromEntries(
            ['regular','medium','bold','italic','bold-italic','serif','serif-bold'].map(k=>[k,font.toString('base64')]),
        )
        const data = {version:1,fonts,advances:{sans32:{W:.8}},staticAdvances:{sansRegular:{W:.8}},kerning:{sansRegular:{WA:-50}}}
        const archive = join(dir,'profile.gz')
        const stage = (bytes, hash = createHash('sha256').update(bytes).digest('hex'), ...options) => {
            writeFileSync(archive,bytes)
            return Bun.spawnSync(['node','scripts/stage-native-font-profile.mjs',archive,hash,dir,...options])
        }
        const encode=(x)=>gzipSync(JSON.stringify(x))
        expect(stage(encode(data), '0'.repeat(64)).exitCode).not.toBe(0)
        expect(stage(encode({...data,kerning:{outside:{WA:-50}}})).exitCode).not.toBe(0)
        expect(stage(encode({...data,fonts:{...fonts,regular:'bm90IGEgZm9udA=='}})).exitCode).not.toBe(0)
        expect(readFileSync(manifest,'utf8')).toBe('null\n')
        expect(stage(encode(data), undefined, '--geometry-only').exitCode).toBe(0)
        const notoLayout = JSON.parse(readFileSync(manifest,'utf8'))
        expect(notoLayout).toMatchObject({
            geometryOnly: true, advances: data.advances, staticAdvances: data.staticAdvances, kerning: data.kerning,
        })
        expect(Object.keys(notoLayout).sort()).toEqual([
            'advances', 'geometryOnly', 'kerning', 'latinKerning', 'numberedMarkerBounds', 'staticAdvances',
        ])
        expect(JSON.stringify(notoLayout)).not.toContain(font.toString('base64').slice(0, 48))
        // These measurements come from the supplied open test face.
        const { parse } = require('opentype.js')
        const face = parse(Uint8Array.from(font).buffer)
        const pairs = notoLayout.latinKerning.sansRegular
        expect(pairs.unitsPerEm).toBe(2048)
        // The rounded advance and right ink edge coincide at one size only.
        expect(pairs.overhang[32].A).toBe(1)
        expect(pairs.overhang[36].A).toBeUndefined()
        expect(pairs.overhang[32].f).toBeUndefined()
        expect(pairs.overhang[36].f).toBe(1)
        for (const a of ['A','W','Á','é','ø']) {
            const glyph = face.charToGlyph(a)
            if (a !== 'W') expect(notoLayout.staticAdvances.sansRegular[a]).toBe(glyph.advanceWidth / face.unitsPerEm)
            for (const b of ['A','Y','î','ø','V']) {
                expect(pairs.values[pairs.left[a]][pairs.right[b]])
                    .toBe(face.getKerningValue(glyph, face.charToGlyph(b)) * 1000 / face.unitsPerEm)
            }
        }
        expect(existsSync(join(dir,'apps/web/static/fonts/native-profile'))).toBe(false)
        expect(readFileSync(join(dir,'apps/web/src/native-font-profile.generated.css'),'utf8')).not.toContain('@font-face')
        const italicFonts = { ...fonts, 'serif-italic': fonts.italic, 'serif-bold-italic': fonts['bold-italic'] }
        const italicProfile = { ...data, fonts: italicFonts, staticAdvances: {
            ...data.staticAdvances, serifSmallItalic: { W: .9 }, serifSmallBoldItalic: { W: 1 },
        } }
        expect(stage(encode({ ...data, fonts: italicFonts })).exitCode).not.toBe(0)
        expect(stage(encode({ ...italicProfile, fonts: { ...fonts, 'serif-italic': fonts.italic } })).exitCode).not.toBe(0)
        expect(stage(encode(italicProfile), undefined, '--geometry-only').exitCode).toBe(0)
        expect(JSON.parse(readFileSync(manifest, 'utf8')).staticAdvances.serifSmallBoldItalic.W).toBe(1)
        expect(existsSync(join(dir, 'apps/web/static/fonts/native-profile'))).toBe(false)
        expect(stage(encode(italicProfile)).exitCode).toBe(0)
        const stylesheet = readFileSync(join(dir, 'apps/web/src/native-font-profile.generated.css'), 'utf8')
        expect(stylesheet).toMatch(/font-style: italic; font-weight: 700;[^}]*serif-bold-italic\.ttf/)
        expect(stylesheet).toMatch(/font-style: italic; font-weight: 400;[^}]*serif-italic\.ttf/)
        expect(stage(encode(data)).exitCode).toBe(0)
        expect(JSON.parse(readFileSync(manifest,'utf8')).kerning.sansRegular.WA).toBe(-50)
        const sha = createHash('sha256').update(encode(data)).digest('hex')
        expect(readFileSync(join(dir,'apps/web/static/fonts/native-profile',sha,'regular.ttf'))).toEqual(font)
        expect(readFileSync(join(dir,'apps/web/src/native-font-profile.generated.css'),'utf8'))
            .toContain(`/fonts/native-profile/${sha}/regular.ttf`)
        const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])
        const rasterPath = join(dir, 'raster.wasm')
        writeFileSync(rasterPath, wasm)
        const rasterSha = createHash('sha256').update(wasm).digest('hex')
        const outlineArchive = encode(data)
        const current = readFileSync(manifest, 'utf8')
        expect(stage(outlineArchive, undefined, '--notes-raster', rasterPath, '0'.repeat(64)).exitCode).not.toBe(0)
        expect(readFileSync(manifest, 'utf8')).toBe(current)
        expect(stage(outlineArchive, undefined, '--notes-raster', rasterPath, rasterSha).exitCode).toBe(0)
        const staged = JSON.parse(readFileSync(manifest, 'utf8'))
        expect(staged.notesRaster).toEqual({
            fontBase: `/fonts/native-profile/${sha}/`,
            wasmUrl: `/fonts/native-profile/${sha}/notes-${rasterSha}.wasm`,
            faces: Object.keys(fonts),
        })
        expect(staged.numberedMarkerBounds['1']).toEqual({ left: 2, right: 17 })
        expect(notoLayout.numberedMarkerBounds).toEqual(staged.numberedMarkerBounds)
        expect(readFileSync(join(dir,'apps/web/static/fonts/native-profile',sha,`notes-${rasterSha}.wasm`))).toEqual(wasm)
        expect(stage(encode(data)).exitCode).toBe(0)
        expect(JSON.parse(readFileSync(manifest, 'utf8')).notesRaster).toBeUndefined()
        expect(stage(encode(data), undefined, '--geometry-only').exitCode).not.toBe(0)
    } finally { rmSync(dir,{recursive:true,force:true}) }
})

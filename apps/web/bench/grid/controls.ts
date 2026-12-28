import { strict as assert } from 'node:assert'
import { boards, layout, measure, styles } from '../../../../e2e/paint-grid'

const plans = [['smoke', 4, 64], ['geo', 30, 600], ['geo-size', 120, 2400], ['geo-all', 480, 9600],
    ['arrow', 9, 81], ['arrow-all', 270, 2430]] as const
for (const [mode, count, cells] of plans) {
    const pages = boards(mode)
    const before = new Set<string>(), after = new Set<string>(), signs = new Set<string>()
    const fills = new Set<string>(), dashes = new Set<string>(), sizes = new Set<string>()
    const start = new Set<string>(), end = new Set<string>()
    assert.equal(pages.length, count)
    assert.equal(new Set(pages.map(b => b.name)).size, count)
    for (const page of pages) {
        const plan = layout(page)
        assert.equal(plan.cells.length, plan.cols * plan.rows)
        for (const [i, c] of plan.cells.entries()) {
            signs.add([Math.sign(c.resize.x), Math.sign(c.resize.y)].join())
            const { fill, dash, size } = c.props
            fills.add(fill); dashes.add(dash); sizes.add(size)
            if (c.type === 'geo') {
                const { flipX, flipY } = c.props
                const key = [mode === 'smoke' ? page.name : '', i, fill, dash, size]
                before.add([...key, flipX, flipY].join())
                after.add([...key, flipX !== (c.resize.x < 0), flipY !== (c.resize.y < 0)].join())
                assert.ok(c.dx * Math.abs(c.resize.x) >= 1 && c.dy * Math.abs(c.resize.y) >= 1)
            } else {
                start.add(c.props.arrowheadStart); end.add(c.props.arrowheadEnd)
                const key = [c.props.arrowheadStart, c.props.arrowheadEnd,
                    ...(mode === 'arrow' ? [] : mode === 'smoke' ? [page.name, i] : [fill, dash])].join()
                before.add(key); after.add(key)
            }
        }
    }
    assert.equal(signs.size, 4)
    if (mode !== 'arrow') assert.equal(fills.size, styles.fill.length)
    assert.equal(dashes.size, styles.dash.length)
    assert.equal(sizes.size, styles.size.length)
    if (!mode.startsWith('geo')) { assert.equal(start.size, 9); assert.equal(end.size, 9) }
    assert.equal(before.size, cells); assert.equal(after.size, cells)
    console.log(mode, 'boards', pages.length, 'cases per stage', before.size, 'signed vectors', signs.size)
}
assert.throws(() => boards('typo'))
const palette = { back: '#e03131', stroke: '#4465e9', fill: '#4465e9', semi: '#fcfffe',
    solid: '#dce1f8', pattern: '#6681ee', 'lined-fill': '#6580ec' }
const width = 84, height = 76
const image = { sdk: new Uint8Array(width * height * 4), native: new Uint8ClampedArray(width * height * 4), width, height }
type Raster = typeof image.sdk | typeof image.native
function paint(dst: Raster, c: string, x0 = 0, x1 = width, y0 = 0, y1 = height) {
    const rgb = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16))
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) dst.set([...rgb, 255], 4 * (x + width * y))
}
function square(dst: Raster, dx = 0) {
    paint(dst, palette.back)
    paint(dst, palette.stroke, 10 + dx, 50 + dx, 20, 60)
    paint(dst, palette.semi, 14 + dx, 46 + dx, 24, 56)
    paint(dst, palette.pattern, 20 + dx, 24 + dx, 30, 33)
}
const read = (fill: (typeof styles.fill)[number] = 'pattern') =>
    measure(image, { x0: 0, y0: 0, x1: width, y1: height }, palette, fill)
square(image.sdk); square(image.native)
const exact = read()
assert.equal(exact.rgb.changed, 0)
assert.equal(exact.foreground.iou, 1)
assert.equal(exact.foreground.sdk, 1600)
assert.equal(exact.stroke?.sdk, 576)
assert.equal(exact.fill?.sdk, 1024)
assert.equal(exact.hatch?.sdk, 12)
assert.equal(exact.sdkFillCore?.pixels, 784)
assert.ok(exact.foreground.shiftedMissing2 > 0)
assert.equal(read('fill').stroke, null)
assert.equal(read('fill').fill, null)
assert.equal(read('fill').merged, true)
square(image.native, 2)
assert.equal(read().foreground.missing2, 0)
assert.equal(read().foreground.extra2, 0)
assert.ok(read().rgb.changed > 0)
square(image.native, 3)
assert.equal(read().foreground.missing2, 40)
assert.equal(read().foreground.extra2, 40)
square(image.native)
paint(image.native, palette.semi, 20, 24, 30, 33)
assert.equal(read().hatch?.missing2, 12)
assert.equal(read().foreground.iou, 1)
assert.equal(read().sdkFillCore?.changed, 12)
paint(image.native, palette.semi, 10, 50, 20, 60)
assert.equal(read().stroke?.missing2, 576)
assert.equal(read().foreground.iou, 1)
paint(image.native, palette.back)
assert.equal(read().foreground.missing2, 1600)
assert.equal(read().foreground.nativeBox, null)
paint(image.sdk, palette.back)
assert.equal(read().foreground.iou, null)
assert.equal(read().sdkFillCore, null)
paint(image.native, palette.stroke, 0, 3, 0, 3)
assert.equal(read().foreground.extra2, 9)
assert.equal(read().foreground.nativeOnRim, 5)
paint(image.native, palette.back); paint(image.native, palette.stroke, 42, 45, 30, 36)
paint(image.sdk, palette.stroke, 40, 42, 30, 36)
const left = measure(image, { x0: 0, x1: 42, y0: 0, y1: height }, palette, 'none')
assert.equal(left.foreground.missing2, 12)
assert.throws(() => measure(image, { x0: -1, x1: 42, y0: 0, y1: height }, palette, 'none'))
console.log('Toy RGBA controls passed. No editor, relay or native renderer was run.')

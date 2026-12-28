// Run node apps/web/artwork/render-posts.mjs with librsvg and STIX Two Text installed.
// Raster previews keep the lettering identical in crawlers and browsers.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const output = new URL('../static/posts/', import.meta.url)
mkdirSync(output, { recursive: true })
const pearl = readFileSync(new URL('../static/weft.svg', import.meta.url), 'utf8').trim()
const repeat = (n, draw) => Array.from({ length: n }, (_, i) => draw(i)).join('\n')

// Parallel traces cross a bus. Squares mark the turns.
function signal() {
    return repeat(29, i => {
        const x = 650 + i * 14
        const y = 115 + i * 8
        const turn = x + 198
        return `<path d="M${x} -160V${y - 78}L${turn} ${y + 120}V605"/>
            <rect x="${x - 4}" y="${y - 82}" width="8" height="8" stroke="none" fill="currentColor"/>`
    })
}

// Three marks, rearranged six ways. Shapes are repeated across rows by design.
function permutations() {
    // 0 = A, 1 = B, 2 = erase A. Highlight the rows in which B arrives last.
    const rows = ['012', '021', '102', '120', '201', '210']
    return repeat(6, i => {
        const y = 40 + 68 * i
        return repeat(3, j => {
            const shape = Number(rows[i][j])
            const x = 710 + j * 166
            const fill = i === 1 || i === 4 ? '#f9ac86' : 'currentColor'
            const motif = [
                repeat(7, k => `<circle r="${k * 4 + 2}" />`),
                repeat(7, k => `<path d="M${-26 + k * 8} -26l24 52"/>`),
                repeat(7, k => `<rect x="${-26 + k * 3.6}" y="${-26 + k * 3.6}" width="${52 - k * 7.2}" height="${52 - k * 7.2}"/>`),
            ][shape]
            return `<g transform="translate(${x} ${y})" stroke="${fill}">${motif}<path d="M44 0h80" opacity=".62"/></g>`
        })
    })
}

const articles = [
    { slug: 'how-weft-talks-to-xochitl', title: ['D-Bus on the', 'reMarkable'], lines: signal(),
        inset: [32, 80], type: { cover: [105, 126, 230], card: [111, 178, 295] },
        ink: '#1a36c8', paper: '#f7f4eb' },
    { slug: 'fuzzing-weft-against-xochitl', title: ['Fuzzing', 'xochitl'], lines: permutations(),
        type: { cover: [121, 136, 249], card: [158, 208, 354] },
        ink: '#f8f6ec', paper: '#1936b0' },
]
for (const { slug, title, lines, type, inset = [0, 0], ink, paper } of articles) {
    for (const height of [420, 630]) {
        const social = height === 630
        const top = (height - 420) / 2
        // Use the same top and left ink margins on both covers. The
        // shorter title can use a larger face without touching the art.
        const [size, first, second] = social ? type.card : type.cover
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" color="${ink}">
            <defs><pattern id="graph" width="32" height="32" patternUnits="userSpaceOnUse">
                <path d="M32 0H0V32" fill="none" stroke="${ink}" stroke-width="1.5" opacity=".09"/>
            </pattern></defs>
            <rect width="1200" height="${height}" fill="${paper}"/>
            <rect width="1200" height="${height}" fill="url(#graph)"/>
            <g transform="translate(${inset[social ? 1 : 0]} ${top})">
                <g fill="none" stroke="${ink}" stroke-width="1.6">${lines}</g>
            </g>
            <g fill="${ink}" font-family="STIX Two Text, serif" font-size="${size}">
                <text x="52" y="${first}">${title[0]}</text>
                <text x="52" y="${second}">${title[1]}</text>
            </g>
            <g transform="translate(52 ${height - 120}) scale(0.265625)">${pearl}</g>
        </svg>`
        const dest = fileURLToPath(new URL(slug + (social ? '-card' : '') + '.png', output))
        execFileSync('rsvg-convert', ['-o', dest], { input: svg })
    }
}

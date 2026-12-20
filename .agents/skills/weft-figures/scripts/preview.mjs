// Render trusted, source-controlled SVGs in the same inline wrapper as Article.svelte.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium, firefox, webkit } from 'playwright'

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        out: { type: 'string', short: 'o' },
        widths: { type: 'string', default: '288,512' },
        browser: { type: 'string', default: 'chromium' },
        help: { type: 'boolean', short: 'h' },
    },
})
if (values.help) {
    console.log('node preview.mjs [--out DIR] [--widths 288,512] [--browser chromium|firefox|webkit] [relay /path/to/draft.svg ...]')
    process.exit(0)
}
const engine = new Map(Object.entries({ chromium, firefox, webkit })).get(values.browser)
const widths = values.widths.split(',').map(Number)
if (!engine || widths.some(w => !Number.isInteger(w) || w < 1)) throw Error('Check --browser and --widths. See --help.')

const check = fileURLToPath(new URL('check.py', import.meta.url))
const result = spawnSync('python3', [check, '--json', ...positionals], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
})
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
const figures = JSON.parse(result.stdout)
const web = new URL('../../../../apps/web/', import.meta.url)
const font = readFileSync(new URL('static/fonts/JetBrainsMono.woff2', web)).toString('base64')
const css = readFileSync(new URL('src/app.css', web), 'utf8')
    .replace(/^@import.*$/gm, '')
    .replace('/fonts/JetBrainsMono.woff2', 'data:font/woff2;base64,' + font)
const article = figures.map(({ svg }) => '<p><span class="wf-figure in-view">' + svg + '</span></p>').join('\n')
const html = `<!doctype html><meta charset="utf-8">
    <style>${css}\nbody { margin: 0; background: var(--gray-0); }</style>
    <main class="wf-docs-article"><div class="wf-article-body">${article}</div></main>`

function inspect() {
    // Text in <defs> has no layout box. Measure each visible <use> in a temporary
    // copy, including its inherited presentation attributes and nested transforms.
    function expandLabels(svg) {
        if (!svg.querySelector('defs text')) return svg
        const copy = svg.cloneNode(true)
        copy.querySelectorAll('defs').forEach(node => node.remove())
        copy.style.visibility = 'hidden'
        svg.after(copy)
        function expand(use, ancestors = []) {
            const id = use.getAttribute('href').slice(1)
            if (ancestors.includes(id)) throw Error('Recursive use of ' + id)
            const group = document.createElementNS(svg.namespaceURI, 'g')
            for (const { name, value } of use.attributes) {
                if (!['id', 'href', 'x', 'y', 'transform'].includes(name)) group.setAttribute(name, value)
            }
            const offset = 'translate(' + use.x.baseVal.value + ' ' + use.y.baseVal.value + ')'
            group.setAttribute('transform', (use.getAttribute('transform') ?? '') + ' ' + offset)
            group.append(svg.getElementById(id).cloneNode(true))
            use.replaceWith(group)
            for (const next of group.querySelectorAll('use')) expand(next, [...ancestors, id])
        }
        for (const use of copy.querySelectorAll('use')) expand(use)
        return copy
    }

    const problems = []
    if (document.documentElement.scrollWidth > innerWidth) problems.push('horizontal overflow')
    for (const svg of document.querySelectorAll('.wf-figure svg')) {
        const name = svg.getAttribute('aria-labelledby')
        const measured = expandLabels(svg)
        const bounds = measured.getBoundingClientRect()
        if (!bounds.width || bounds.width > innerWidth || !bounds.height) problems.push(name + ' has invalid bounds')
        if (svg.getAnimations({ subtree: true }).length) problems.push(name + ' moves under reduced motion')
        const labels = [...measured.querySelectorAll('text')].map(node => ({
            text: node.textContent, rect: node.getBoundingClientRect(),
        }))
        if (measured !== svg) measured.remove()
        for (const [i, { text, rect: a }] of labels.entries()) {
            if (a.width < 1 || a.height < 10 || a.left < bounds.left - 1 || a.right > bounds.right + 1 ||
                a.top < bounds.top - 1 || a.bottom > bounds.bottom + 1) problems.push(name + ' clips or shrinks ' + text)
            for (const { text: other, rect: b } of labels.slice(i + 1)) {
                if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
                    problems.push(name + ' overlaps ' + text + ' and ' + other)
            }
        }
    }
    return problems
}

async function checkMotion(page) {
    await page.locator('.wf-figure').evaluateAll(nodes => nodes.forEach(node => node.classList.remove('in-view')))
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    return page.locator('.wf-figure').evaluateAll(nodes => {
        const animated = []
        for (const node of nodes) {
            const name = node.querySelector('title').id
            if (node.getAnimations({ subtree: true }).length) throw Error(name + ' moves before entering view')
            node.classList.add('in-view')
            const animations = node.getAnimations({ subtree: true })
            if (animations.length) animated.push(name)
            for (const animation of animations) {
                const { endTime } = animation.effect.getComputedTiming()
                if (endTime > 5000) throw Error(name + ' exceeds five seconds of motion')
                animation.finish()
            }
        }
        return animated
    })
}

if (values.out) mkdirSync(values.out, { recursive: true })
const browser = await engine.launch()
try {
    const page = await browser.newPage({ javaScriptEnabled: false, reducedMotion: 'reduce', serviceWorkers: 'block' })
    await page.route('**/*', route => route.abort())
    await page.setContent(html)
    // Poll the local font explicitly. Waiting on document.fonts.ready can stall with scripts disabled.
    await page.evaluate(() => { void document.fonts.load('15px "JetBrains Mono"') })
    for (let tries = 0; ; tries++) {
        if (await page.evaluate(() => [...document.fonts].some(f =>
            f.family.includes('JetBrains Mono') && f.status === 'loaded'))) break
        if (tries === 100) throw Error('The repository JetBrains Mono font did not load')
        await page.waitForTimeout(50)
    }
    const wrappers = page.locator('.wf-figure')
    if (await wrappers.count() !== figures.length) throw Error('Unexpected inline figure count')
    for (const width of widths) {
        await page.setViewportSize({ width, height: 850 })
        for (const theme of ['light', 'dark']) {
            await page.evaluate(light => document.body.classList.toggle('wf-light-site', light), theme === 'light')
            const issues = await page.evaluate(inspect)
            console.log(values.browser, width, theme, figures.length, issues.length ? issues.join('\n') : 'OK')
            if (issues.length) process.exitCode = 1
            if (values.out) {
                for (const [index, { name }] of figures.entries()) {
                    const file = [name, values.browser, width, theme].join('-') + '.png'
                    await wrappers.nth(index).screenshot({ path: join(values.out, file), animations: 'disabled' })
                }
            }
        }
    }
    console.log('Motion on entry', (await checkMotion(page)).join(', ') || 'none')
} finally {
    await browser.close()
}

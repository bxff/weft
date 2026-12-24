// Real production entry point, on a disposable loopback library; no benchmark
// globals or camera-control interface. This is correctness smoke, not timing.
import { chromium } from '@playwright/test'
import { button, canvas, createLibrary, login, unlock } from '../../../e2e/notebook'
import { startTestRelay } from '../../../e2e/test-relay'
import { seedBenchmarkNotebook } from './notebook-fixture'

const name = 'Synthetic resident renderer smoke'
const relay = await startTestRelay({ WEFT_PASSWORD: 'browser-fixture' }, {
    staticDir: process.env.WEFT_BENCH_BUILD_DIR ?? 'apps/web/build',
})
try {
    const browser = await chromium.launch({ channel: 'chrome', headless: true })
    try {
        const ctx = await browser.newContext({
            baseURL: relay.origin, viewport: { width: 896, height: 1030 },
            deviceScaleFactor: 2, serviceWorkers: 'block',
        })
        await ctx.route('**/*', async route => new URL(route.request().url()).origin === relay.origin ? route.continue() : route.abort())
        const seed = await ctx.newPage()
        const recovery = await createLibrary(seed)
        await seed.getByRole('link', { name: 'Settings' }).click()
        await button(seed, 'Add tablet').click()
        const download = seed.waitForEvent('download')
        await button(seed, 'Save tablet profile').click()
        const profile = await Bun.file(await (await download).path()).json()
        if (profile.sync.relay !== relay.origin) throw Error('Not an isolated relay')
        const directory = profile.directory
        await seed.close()
        const fixtureKey = JSON.stringify({
            version: 2, relay: relay.origin, library: directory.library,
            key: directory.key, revision: directory.from,
        })
        const sizes = Array.from({length:96},(_,i)=>[0,1,95].includes(i)?10000:120)
        const { pages } = await seedBenchmarkNotebook(relay.origin, fixtureKey, name, sizes, 24, 'notes', 'mixed')
        const page = await ctx.newPage()
        page.setDefaultTimeout(90000)
        await login(page)
        if (await button(page, 'Use a recovery code').isVisible()) await unlock(page,recovery)
        await page.getByRole('link',{name,exact:true}).and(page.locator('.wf-library-card-link')).click()
        await canvas(page).waitFor()
        await page.waitForFunction(id =>
            location.hash.endsWith('/'+id) && !!document.querySelector('[data-retained-page-ink][data-camera]') &&
            !Array.from(document.querySelectorAll('.wf-editor-opening')).some(node=>node.getClientRects().length),pages[0])
        if (await page.evaluate(()=>!!(window as any).__weftNotebookCamera||!!(window as any).__residentGPU))
            throw Error('Expected an ordinary production build without benchmark globals')
        const cdp = await ctx.newCDPSession(page)
        const bounds = (await canvas(page).boundingBox())!
        const wheel = (dy:number,ctrl=true)=>cdp.send('Input.dispatchMouseEvent',{
            type:'mouseWheel',x:Math.round(bounds.x+bounds.width/2),y:Math.round(bounds.y+bounds.height/2),
            deltaX:0,deltaY:dy,modifiers:ctrl?2:0,
        })
        const gpu = '[data-retained-page-ink] canvas[data-resident-gpu-ink][data-camera]'
        // Give actual initialization and guarded arithmetic startup witnesses
        // a chance to finish. Do not use this as a timed result.
        for(let i=0;i<30;i++){
            await wheel(i%2?1.06:-1.06)
            if(await page.locator(gpu).count())break
            await page.waitForTimeout(100)
        }
        await page.locator(gpu).first().waitFor({state:'visible',timeout:15000})
        const first=await page.locator(gpu).first().getAttribute('data-camera')
        if(!first||JSON.parse(first).width!==1792||JSON.parse(first).height!==2060)throw Error('Production render was not native DPR')
        for(let i=0;i<12;i++)await wheel(-1.06)
        await wheel(35,false) // pan must not let an obsolete zoom pose overwrite it
        await page.waitForFunction(previous => {
            const host=document.querySelector('[data-retained-page-ink][data-camera]') as HTMLElement|null
            return host?.dataset.camera!==previous&&!!host?.dataset.camera
        },first)
        await button(page,'Page 1').click()
        await page.getByRole('navigation',{name:'Pages',exact:true}).getByRole('link',{name:'Page 2',exact:true}).click()
        await page.waitForFunction(id=>location.hash.endsWith('/'+id)&&
            !!document.querySelector('[data-retained-page-ink][data-camera]')&&
            !Array.from(document.querySelectorAll('.wf-editor-opening')).some(node=>node.getClientRects().length),pages[1])
        await page.waitForTimeout(250)
        if(!new URL(page.url()).hash.endsWith('/'+pages[1]))throw Error('Obsolete gesture changed the destination')
        await cdp.detach()
        console.log(JSON.stringify({scope:'production default, synthetic two-page navigation, not presentation timing',
            gpuVisible:true,fullDpr:true,panThenPageSwitch:true,benchmarkGlobalsAbsent:true}))
        await ctx.close()
    } finally { await browser.close() }
} finally { await relay.stopAndWait() }

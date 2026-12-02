import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { chromium } from 'playwright'

// Re-run the released worker source with the build constants injected by
// SvelteKit, using distinct, tiny public modules to isolate cache lifecycle.
const legacy = '8f959c659a58b2999a5477e5527f5b43a6ca3907'
const staged = '7cbd015ac1bf5ffab3de893c329542aab9da1971'
async function source(sha) {
    const r = await fetch('https://raw.githubusercontent.com/bxff/weft/' + sha + '/apps/web/src/service-worker.ts')
    assert.ok(r.ok)
    const ts = await r.text()
    assert.ok(ts.includes("import { base, build, files, version } from '$service-worker'"))
    return ts
}
const rawA = await source(legacy)
const rawB = await source(staged)
function release(version,source,routeFile) {
    const entry = '/_app/immutable/entry/'
    const start = entry+'start.'+version+'.js', app = entry+'app.'+version+'.js'
    const node = '/_app/immutable/nodes/'+routeFile
    const build = [start, app, node]
    const inject = 'const base="",files=[],version='+JSON.stringify(version)+',build='+JSON.stringify(build)
    const worker = stripTypeScriptTypes(source.replace("import { base, build, files, version } from '$service-worker'",inject), {mode:'transform'})
    const env = 'export const env={};'
    const head = '<meta name=release content="' + version + '">'
    const html = head + '<script type="module" src="'+start+'"></script><script type="module" src="'+app+'"></script>'
    const manifest = {version, assets:build, stableHashes:{'/_app/env.js': createHash('sha256').update(env).digest('hex')}}
    return {version,node,routes:new Map([
        ['/service-worker.js',['text/javascript',worker]], ['/app/shell/shell.html',['text/html',html]],
        ['/_app/offline-notebook.json',['application/json',JSON.stringify(manifest)]],
        ['/_app/env.js',['text/javascript',env]],[start,['text/javascript','export {}']],
        [app,['text/javascript',`import('${node}').then(()=>document.title="ready",()=>document.title="missing module")`]],
        [node,['text/javascript','export default '+JSON.stringify(version)]]
    ])}
}
async function until(check,message) {
    const deadline=Date.now()+15000
    while(!await check()) {
        assert.ok(Date.now()<deadline,message)
        await new Promise(resolve=>setTimeout(resolve,50))
    }
}
const browser = await chromium.launch({channel:'chromium'})
try {
    for (const oldMode of ['pre154','staged']) {
        const first=release('A',oldMode==='pre154'?rawA:rawB,'4.DK2fiM_l.js')
        const second=release('B',rawB,'4.v52LjxFx.js')
        let active=first
        const server = createServer((req,res)=>{
            if (req.url==='/') return res.writeHead(200,{'content-type':'text/html','cache-control':'no-cache'}).end('<title>entry</title>')
            const file=active.routes.get(req.url)
            if (!file) return res.writeHead(404).end()
            res.writeHead(200,{'content-type':file[0],'cache-control':'public, max-age=0'}).end(file[1])
        })
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
        const origin='http://127.0.0.1:'+server.address().port
        const context=await browser.newContext()
        try {
            const tab=await context.newPage()
            await tab.goto(origin)
            await tab.evaluate(()=>navigator.serviceWorker.register('/service-worker.js'))
            await tab.waitForFunction(()=>!!navigator.serviceWorker.controller)
            // The old application only reported some already-visited modules.
            // Model the resource timing buffer dropping the route node.
            if(oldMode==='pre154') {
                await tab.evaluate(()=>navigator.serviceWorker.controller.postMessage({type:'cache-notebook-assets',paths:['/_app/immutable/entry/start.A.js','/_app/immutable/entry/app.A.js']}))
                await until(()=>tab.evaluate(async()=>!!await caches.match('/_app/immutable/entry/app.A.js')),'Old worker failed to warm reported entry')
            }
            const cacheName=tag=>'weft-shell:'+origin+'/:'+tag
            const inventory=(p,tag,path)=>p.evaluate(async ([name,path])=>!!await caches.match(path,{cacheName:name}),[cacheName(tag),path])
            assert.equal(await inventory(tab,'A',first.node),oldMode==='staged')
            active=second
            await tab.evaluate(async()=>{await (await navigator.serviceWorker.getRegistration()).update()})
            const snapshot=()=>tab.evaluate(async()=>{
                const reg=await navigator.serviceWorker.getRegistration()
                const result={}
                for(const name of await caches.keys()) result[name]=(await (await caches.open(name)).keys()).map(req=>new URL(req.url).pathname)
                return {active:reg?.active?.state,installing:reg?.installing?.state,waiting:reg?.waiting?.state,cache:result}
            })
            const immediate=await snapshot()
            console.log('Update returned',oldMode,JSON.stringify(immediate))
            await until(async()=>(await snapshot()).waiting==='installed','New worker did not finish installing')
            console.log('Worker installed',oldMode,JSON.stringify(await snapshot()))
            assert.equal(await inventory(tab,'B',second.node),true)
            const protocol=await context.newCDPSession(tab)
            await protocol.send('Network.clearBrowserCache')
            await protocol.detach()
            await context.setOffline(true)
            const notebook=origin+'/app/example/synthetic'
            const response=await tab.goto(notebook)
            assert.equal(response.status(),200)
            assert.ok(response.fromServiceWorker())
            assert.equal(await tab.locator('meta[name=release]').getAttribute('content'),'A')
            const expected=oldMode==='staged'?'ready':'missing module'
            await tab.waitForFunction(v=>document.title===v,expected)
            console.log('Waiting worker:',oldMode,'shell=A, HTTP=200 from worker, route='+expected)
            const contenders=await Promise.all(context.serviceWorkers().map(async worker=>({
                worker, version:await worker.evaluate(()=>version)
            })))
            const waiting=contenders.find(candidate=>candidate.version==='B')?.worker
            assert.ok(waiting)
            await tab.close()
            await until(()=>waiting.evaluate(()=>!self.registration.waiting && self.registration.active?.state==='activated'),'Waiting worker did not activate')
            const blank=await context.newPage()
            const after=await blank.goto(notebook)
            assert.ok(after.fromServiceWorker())
            assert.equal(after.status(),200)
            assert.equal(await blank.locator('meta[name=release]').getAttribute('content'),'B')
            await blank.waitForFunction(()=>document.title==='ready')
            console.log('Natural activation:',oldMode,'shell=B, HTTP=200 from worker, route=ready')
        } finally {
            await context.close()
            await new Promise(resolve=>server.close(resolve))
        }
    }
} finally {await browser.close()}

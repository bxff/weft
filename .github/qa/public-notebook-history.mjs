import { execFileSync } from 'node:child_process'
const repo = 'bxff/weft'
const api = path => JSON.parse(execFileSync('gh',['api','repos/' + repo + path],{encoding:'utf8', maxBuffer:8*1024*1024}))
const recent = api('/actions/workflows/deploy-pages.yml/runs?per_page=100&status=completed')
const successful = recent.workflow_runs.filter(run=>run.conclusion === 'success')
let built = 0
for (const run of successful) {
    const jobs = api('/actions/runs/' + run.id + '/jobs').jobs
    const deploy = jobs.find(job=>job.name === 'deploy' && job.steps.some(step=>step.name.startsWith('Direct upload') && step.conclusion === 'success'))
    if (!deploy) continue
    const log = execFileSync('gh',['run','view',String(run.id),'--repo',repo,'--job',String(deploy.id),'--log'],{encoding:'utf8',maxBuffer:12*1024*1024})
    const nodes = [...new Set(log.match(/(?<=immutable\/nodes\/)4\.[a-zA-Z0-9_-]+\.js/g))]
    const host = log.match(/https:\/\/([a-f0-9]{8}\.[a-z0-9-]+\.pages\.dev)(?:\/|\s|$)/)?.[1]
    // Only inspect the public deploy's own immutable notebook manifest. Do not log any raw job lines.
    let asset = null, stamp = null
    if (host) {
        try {
            const opts = { redirect:'error', signal:AbortSignal.timeout(8000) }
            const manifest = await (await fetch('https://' + host + '/_app/offline-notebook.json',opts)).json()
            asset = manifest.assets.find(path => /^\/_app\/immutable\/nodes\/4\.[a-zA-Z0-9_-]+\.js$/.test(path))
            const page = await (await fetch('https://' + host + '/library', opts)).text()
            stamp = page.match(/<meta name="weft-build" content="([a-f0-9]{40}):\/library"/)?.[1]
        } catch {}
    }
    console.log('Release',JSON.stringify({run:run.id,job:deploy.id,date:run.created_at,stamp:stamp??null,asset:asset??null,buildNodes:nodes,publicBuild:host??null}))
    if (++built >= 14) break
}
if (!built) throw new Error('No successful Pages builds available')

import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const channel = 'https://raw.githubusercontent.com/bxff/weft/main/selfhost-updates.json'
const sha = /^[0-9a-f]{40}$/
const tag = /^selfhost-v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/
const maxBytes = 32 * 1024

export function eligibleUpdate(data, installed) {
  if (data?.schema !== 1 || !Array.isArray(data.updates) || !sha.test(installed)) {
    throw new Error('Invalid self-host update channel or installed commit.')
  }
  const edges = new Map()
  for (const entry of data.updates) {
    if (!entry || typeof entry.from !== 'string' || !sha.test(entry.from) ||
        typeof entry.commit !== 'string' || !sha.test(entry.commit) ||
        typeof entry.tag !== 'string' || !tag.test(entry.tag) ||
        entry.from === entry.commit || edges.has(entry.from)) {
      throw new Error('Invalid or ambiguous self-host update entry.')
    }
    edges.set(entry.from, entry)
  }
  // Never let entries in one published channel loop repeatedly through cron.
  const done = new Set()
  for (const start of edges.keys()) {
    const seen = new Set()
    for (let at = start; edges.has(at) && !done.has(at); at = edges.get(at).commit) {
      if (seen.has(at)) throw new Error('Cycle in self-host update channel.')
      seen.add(at)
    }
    for (const at of seen) done.add(at)
  }
  return edges.get(installed) ?? null
}

async function readChannel() {
  const response = await fetch(channel, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: { Accept: 'application/json' },
  })
  if (!response.ok || !response.body) throw new Error(`Update channel unavailable (HTTP ${response.status}).`)
  const reader = response.body.getReader()
  const bytes = new Uint8Array(maxBytes)
  let used = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (used + value.length > bytes.length) throw new Error('Update channel exceeds size limit.')
      bytes.set(value, used)
      used += value.length
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)))
  } finally {
    await reader.cancel()
  }
}

async function main(args) {
  if (args.length !== 1 || !['--check', '--apply'].includes(args[0])) {
    throw new Error('Usage (from the Weft checkout): bun scripts/selfhost-update-channel.mjs --check|--apply')
  }
  const installed = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' })
  if (installed.status !== 0) throw new Error('Cannot identify installed Weft commit.')
  const current = installed.stdout.trim()
  const next = eligibleUpdate(await readChannel(), current)
  if (!next) return
  if (args[0] === '--check') {
    console.log(`${next.tag} ${next.commit}`)
    return
  }
  // The operator command rechecks the FROM commit under the deployment lock.
  // A raced manual upgrade must not make this stale recommendation apply.
  const result = spawnSync('bash', ['scripts/selfhost-upgrade.sh', next.tag, next.commit], {
    stdio: 'inherit',
    env: { ...process.env, WEFT_UPGRADE_EXPECT_FROM: current },
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

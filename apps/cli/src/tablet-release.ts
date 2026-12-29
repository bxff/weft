import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = 'bxff/weft'
const WORKFLOW = REPO + '/.github/workflows/release-tablet.yml'
const TAG = /^tablet-v(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/
const NO_LEGACY_UPDATER = '7aa37e65361bb219f579ea4926f73e7fa364fc59'
const SHA = /^[0-9a-f]{40}$/

export type TabletArch = 'aarch64' | 'armv7'
type Asset = { path: string; remove(): void; tag: string; commit: string; sha256: string }

function githubEnv() {
    const env: NodeJS.ProcessEnv = { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
    // Never forward a token from the calling process. Only gh may consult its own account.
    delete env.GH_TOKEN
    delete env.GITHUB_TOKEN
    delete env.GH_ENTERPRISE_TOKEN
    delete env.GITHUB_ENTERPRISE_TOKEN
    return env
}

function verifyAttestation(args: string[]): void {
    const run = spawnSync('gh', args, {
        encoding: 'utf8', timeout: 120_000, maxBuffer: 2 * 1024 * 1024, env: githubEnv(),
    })
    if (run.error || run.status !== 0) {
        const exit = run.error?.name ?? run.status ?? 'timeout'
        throw Error(`GitHub CLI ${args.slice(0, 2).join(' ')} failed (${exit}). Use a trusted recent gh and check your connection. GitHub sign-in is not required.`)
    }
}

async function publicBytes(url: string, limit: number): Promise<Buffer> {
    const metadata = url.startsWith(`https://api.github.com/repos/${REPO}/`)
    const response = await fetch(url, {
        credentials: 'omit',
        headers: metadata
            ? { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
            : { Accept: 'application/octet-stream' },
        signal: AbortSignal.timeout(120_000),
    })
    if (!response.ok || !response.body) {
        if (response.body) await response.body.cancel()
        const limited = response.status === 403 || response.status === 429
        // Only an exhausted public REST quota merits using an existing gh account.
        // Replay the original fixed repository path, never an asset or a redirect.
        if (limited && metadata && !response.redirected && response.headers.get('x-ratelimit-remaining') === '0') {
            const endpoint = url.slice('https://api.github.com'.length)
            const run = spawnSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint], {
                env: githubEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000, maxBuffer: limit,
            })
            if (!run.error && run.status === 0 && run.stdout?.length && run.stdout.length <= limit) return run.stdout
            const reset = new Date(Number(response.headers.get('x-ratelimit-reset')) * 1000)
            const when = reset.getTime() > 0 ? ' after ' + reset.toISOString() : ' later'
            throw Error(`Public GitHub API quota exhausted (HTTP ${response.status}). Retry${when}.`)
        }
        const retry = limited ? ' GitHub may be rate limiting public requests; retry later.' : ''
        throw Error(`Public GitHub release request failed (HTTP ${response.status}).${retry}`)
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
        while (true) {
            const { value, done } = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > limit) {
                await reader.cancel()
                throw Error('Public GitHub release response exceeds the size limit.')
            }
            chunks.push(value)
        }
    } finally {
        reader.releaseLock()
    }
    return Buffer.concat(chunks, size)
}

async function api<T>(path: string): Promise<T> {
    const data = await publicBytes(`https://api.github.com/repos/${REPO}/${path}`, 8 * 1024 * 1024)
    try { return JSON.parse(data.toString('utf8')) }
    catch { throw Error('Invalid GitHub release metadata.') }
}

type Release = { tag_name: string; draft: boolean; prerelease: boolean }

export function checkTabletReleaseTag(tag: string): void {
    if (!TAG.test(tag)) throw Error('Use a release tag of the form tablet-vMAJOR.MINOR.PATCH.')
}

async function requireStableRelease(tag: string): Promise<void> {
    checkTabletReleaseTag(tag)
    const release = await api<Release>(`releases/tags/${tag}`)
    if (release?.draft !== false || release?.prerelease !== false || release.tag_name !== tag) {
        throw Error('The requested tablet release is not published as stable.')
    }
}

async function sourceCommit(tag: string): Promise<string> {
    type GitObject = { type?: string; sha?: string }
    const read = async (path: string) => (await api<{ object: GitObject }>(`git/${path}`))?.object
    let obj = await read(`ref/tags/${tag}`)
    // Handle both lightweight and annotated tags with a bounded peel.
    for (let i = 0; i < 8 && obj?.type === 'tag' && SHA.test(obj.sha ?? ''); i++) obj = await read(`tags/${obj.sha}`)
    if (obj?.type !== 'commit' || !SHA.test(obj.sha ?? '')) throw Error('Could not resolve the release tag to its exact source commit.')
    const commit = obj.sha!
    const ancestry = await api<{ status: string; merge_base_commit?: { sha: string } }>(
        `compare/${NO_LEGACY_UPDATER}...${commit}?per_page=1`)
    if (!['ahead', 'identical'].includes(ancestry?.status) || ancestry.merge_base_commit?.sha !== NO_LEGACY_UPDATER) {
        throw Error('The release predates the verified distribution build guard.')
    }
    return commit
}

function verifyElf(path: string, arch: TabletArch): void {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size < 64 || stat.size > 64 * 1024 * 1024) throw Error('Unexpected tablet executable size or file type.')
    const elf = readFileSync(path)
    if (elf.includes(Buffer.from('/api/daemon/release?arch='))) throw Error('Tablet executable contains the legacy relay updater.')
    const arm32 = arch === 'armv7'
    if (elf.readUInt32BE(0) !== 0x7f454c46 || elf[4] !== (arm32 ? 1 : 2) || elf[5] !== 1 ||
        elf[6] !== 1 || elf.readUInt16LE(18) !== (arm32 ? 40 : 183) ||
        (arm32 && !(elf.readUInt32LE(36) & 0x400))) {
        throw Error(`Tablet executable has the wrong architecture (expected ${arch}).`)
    }
}

export async function stageTabletDaemon(arch: TabletArch, tag: string): Promise<Asset> {
    await requireStableRelease(tag)
    const commit = await sourceCommit(tag)
    const dir = mkdtempSync(join(tmpdir(), 'weft-daemon-'))
    const path = join(dir, `rmsyncd-${arch}`)
    function remove() { rmSync(dir, { recursive: true, force: true }) }
    try {
        const name = `rmsyncd-${arch}`
        writeFileSync(path, await publicBytes(`https://github.com/${REPO}/releases/download/${tag}/${name}`, 64 * 1024 * 1024))
        verifyElf(path, arch)
        const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex')
        const result = await api<{ attestations?: { bundle?: object }[] }>(`attestations/sha256:${sha256}?per_page=100`)
        const bundles = Array.isArray(result?.attestations)
            ? result.attestations.flatMap(entry => entry?.bundle && typeof entry.bundle === 'object' ? [entry.bundle] : [])
            : []
        if (!bundles.length) throw Error('GitHub has no public attestations for this tablet binary.')
        const bundlePath = join(dir, 'attestations.jsonl')
        writeFileSync(bundlePath, bundles.map(bundle => JSON.stringify(bundle)).join('\n') + '\n')
        // Verify the local bundle using gh's normal trusted roots, not roots from the release.
        verifyAttestation([
            'attestation', 'verify', path, '--hostname', 'github.com', '--repo', REPO,
            '--signer-workflow', WORKFLOW, '--source-ref', `refs/tags/${tag}`,
            '--source-digest', commit, '--deny-self-hosted-runners',
            '--bundle', bundlePath,
        ])
        return { path, tag, commit, sha256, remove }
    } catch (error) {
        remove()
        throw error
    }
}

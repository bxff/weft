import { randomUUID } from 'node:crypto'
import {
    closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readFileSync,
    readSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { verifyNativeCapture } from '../../apps/cli/src/native-capture'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const digest = /^[a-f0-9]{64}$/
const asset = /^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,255}$/
const defaultLibrary = '/home/root/.local/share/remarkable/xochitl'
const stateNames = ['before', 'local', 'incoming', 'inbox', 'spool', 'journal'] as const
const journalLimit = 4 * 1024 * 1024
const openFile = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const owner = BigInt(process.getuid?.() ?? -1)
const inode = (st: BigIntStats) => `${st.dev}:${st.ino}`
const stamp = (st: BigIntStats) => `${inode(st)}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`
const inside = (parent: string, child: string) => parent === '/' || child === parent || child.startsWith(parent + '/')
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a)

type File = { directory: boolean; stamp: string; hash: string | null }
type Page = { doc: string; page: string; absent: 'local' | 'incoming' | null }
type Plan = { generation: string; seal: string; pages: Array<Page & { capture: string }>; unhandled: string[] }

function directory(path: string, requirePrivate = false) {
    if (!isAbsolute(path) || realpathSync(path) !== path) throw Error(`Use a canonical absolute path: ${path}`)
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isDirectory() || (requirePrivate && (stat.uid !== owner || (stat.mode & 0o777n) !== 0o700n))) {
        throw Error(`Expected ${requirePrivate ? 'an owned 0700' : 'a'} directory: ${path}`)
    }
    return stat
}

function checkMounts(workspace: string, libraries: string[]) {
    if (process.platform !== 'linux') return
    const decode = (path: string) => path.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
    const mounts = readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line => {
        const [fields, filesystem] = line.split(' - ')
        const [, , dev, root, target] = fields!.split(' ')
        if (!dev || !root || !target || !filesystem) throw Error('Invalid mount table')
        return { dev, root: decode(root), target: decode(target), type: filesystem.split(' ')[0] }
    })
    const covering = (path: string) => {
        const [mount, shadow] = mounts.filter(item => inside(item.target, path))
            .sort((a, b) => b.target.length - a.target.length)
        if (!mount || mount.target === shadow?.target) throw Error(`Cannot verify mount: ${path}`)
        return mount
    }
    if (mounts.some(item => item.target !== workspace && inside(workspace, item.target))) {
        throw Error('The workspace must have no descendant mounts')
    }
    const storage = covering(workspace)
    const backing = (mount: typeof storage, path: string) => join(mount.root, path.slice(mount.target.length))
    for (const library of libraries) {
        const live = covering(library)
        const origin = backing(storage, workspace)
        if ((storage !== live && (storage.type === 'overlay' || live.type === 'overlay')) ||
            (storage.dev === live.dev && overlaps(origin, backing(live, library))) ||
            mounts.some(item => item.target !== library && inside(library, item.target) &&
                (item.type === 'overlay' || (item.dev === storage.dev && overlaps(origin, item.root))))) {
            throw Error('The workspace must be mounted separately from the live store')
        }
    }
}

function inventory(root: string, device: bigint) {
    const files = new Map<string, File>()
    const buffer = Buffer.alloc(64 * 1024)
    function scan(path: string, name: string) {
        const initial = lstatSync(path, { bigint: true })
        const identity = stamp(initial)
        if (initial.dev !== device || initial.uid !== owner || (initial.mode & 0o022n) !== 0n) {
            throw Error(`Untrusted sealed input: ${name || root}`)
        }
        let hash = null
        if (initial.isDirectory()) {
            for (const child of readdirSync(path).sort()) scan(join(path, child), name ? `${name}/${child}` : child)
        } else {
            if (!initial.isFile() || initial.nlink !== 1n) throw Error(`Invalid sealed file: ${name}`)
            const file = openSync(path, openFile)
            try {
                if (stamp(fstatSync(file, { bigint: true })) !== identity) throw Error(`Changed sealed file: ${name}`)
                const hasher = new Bun.CryptoHasher('sha256')
                for (let read; (read = readSync(file, buffer, 0, buffer.length, null)) !== 0;) {
                    hasher.update(buffer.subarray(0, read))
                }
                if (stamp(fstatSync(file, { bigint: true })) !== identity) throw Error(`Changed sealed file: ${name}`)
                hash = hasher.digest('hex')
            } finally { closeSync(file) }
        }
        if (stamp(lstatSync(path, { bigint: true })) !== identity) throw Error(`Changed sealed path: ${name || root}`)
        files.set(name, { directory: initial.isDirectory(), stamp: identity, hash })
    }
    scan(root, '')
    return files
}

function worklist(before: Map<string, File>, incoming: Map<string, File>, local: Map<string, File>) {
    const changes = new Set<string>()
    const unhandled = new Set<string>()
    for (const name of new Set([...before.keys(), ...incoming.keys()])) {
        const previous = before.get(name)
        const current = incoming.get(name)
        if (previous?.directory === current?.directory && previous?.hash === current?.hash) continue
        const parts = name.split('/')
        const [doc, item = '', resource = ''] = parts
        if (uuid.test(doc!) && !previous?.directory && !current?.directory) {
            if (parts.length === 2 && item.endsWith('.rm') && uuid.test(item.slice(0, -3))) {
                changes.add(`${doc}/${item.slice(0, -3)}`)
                continue
            }
            if (parts.length === 3 && uuid.test(item) && asset.test(resource)) {
                changes.add(`${doc}/${item}`)
                continue
            }
        }
        // Page and document directories are represented by their files.
        if ((previous ?? current)?.directory && (!previous || !current) && parts.length <= 2 &&
            parts.every(part => uuid.test(part))) continue
        unhandled.add(name)
    }
    const pages: Page[] = []
    for (const path of [...changes].sort()) {
        const a = local.get(`${path}.rm`)
        const b = incoming.get(`${path}.rm`)
        if ((!a && !b) || a?.directory || b?.directory) {
            unhandled.add(path)
            continue
        }
        const [doc, page] = path.split('/') as [string, string]
        pages.push({ doc, page, absent: !a ? 'local' : !b ? 'incoming' : null })
    }
    return { pages, unhandled: [...unhandled].sort() }
}

function readJournal(path: string) {
    const file = openSync(path, openFile)
    try {
        const stat = fstatSync(file, { bigint: true })
        if (!stat.isFile() || stat.uid !== owner || (stat.mode & 0o777n) !== 0o600n || stat.size > journalLimit) {
            throw Error('Invalid generation journal')
        }
        const bytes = readFileSync(file, 'utf8')
        if (stamp(fstatSync(file, { bigint: true })) !== stamp(stat)) throw Error('Generation journal changed')
        return bytes
    } finally { closeSync(file) }
}

function record(journal: string, name: string, value: string) {
    if (Buffer.byteLength(value) > journalLimit) throw Error('Generation journal exceeds its size limit')
    const final = join(journal, name)
    const pending = join(journal, `.writing-${randomUUID()}`)
    const file = openSync(pending, 'wx', 0o600)
    try { writeFileSync(file, value); fsyncSync(file) } finally { closeSync(file) }
    try { linkSync(pending, final) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    finally { unlinkSync(pending) }
    const dir = openSync(journal, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(dir) } finally { closeSync(dir) }
    return readJournal(final)
}

const usage = 'bun --no-env-file tools/weft-tablet/retain-native-generation.ts --workspace DIR --generation UUID --live-store DIR --rmsyncd FILE'
const { values } = parseArgs({ options: {
    workspace: { type: 'string' }, generation: { type: 'string' }, 'live-store': { type: 'string' },
    rmsyncd: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} })
if (values.help) { console.log(usage); process.exit(0) }
const { workspace, generation, 'live-store': liveStore, rmsyncd } = values
if (!workspace || !generation || !uuid.test(generation) || !liveStore || !rmsyncd || !isAbsolute(rmsyncd)) {
    console.error(usage)
    process.exit(2)
}

let verified = 0
try {
    const tool = realpathSync(rmsyncd)
    const executable = lstatSync(tool)
    if (!executable.isFile() || (executable.mode & 0o111) === 0) throw Error('Expected an executable rmsyncd file')
    const root = directory(workspace, true)
    const paths = Object.fromEntries(stateNames.map(name => [name, join(workspace, name)])) as Record<typeof stateNames[number], string>
    const defaultPath = lstatSync(defaultLibrary, { throwIfNoEntry: false }) ? realpathSync(defaultLibrary) : null
    const libraries = [...new Set(defaultPath ? [liveStore, defaultPath] : [liveStore])]
    for (let ancestor = dirname(workspace); ; ancestor = dirname(ancestor)) {
        const stat = directory(ancestor)
        if ((stat.uid !== owner && stat.uid !== 0n) || ((stat.mode & 0o022n) !== 0n && (stat.mode & 0o1000n) === 0n)) {
            throw Error(`Untrusted workspace parent: ${ancestor}`)
        }
        if (ancestor === '/') break
    }
    function checkRoots() {
        if (libraries.some(library => overlaps(library, workspace!))) throw Error('The workspace and live store must be separate')
        const live = libraries.map(path => inode(directory(path)))
        checkMounts(workspace!, libraries)
        const states = stateNames.map(name => {
            const stat = directory(paths[name], true)
            if (stat.dev !== root.dev || live.includes(inode(stat))) throw Error(`Aliased workspace directory: ${name}`)
            return inode(stat)
        })
        if (new Set(states).size !== states.length) throw Error('Workspace directories must be separate')
        return JSON.stringify([inode(directory(workspace!, true)), live, states])
    }
    const identity = checkRoots()
    const recheck = () => { if (checkRoots() !== identity) throw Error('Workspace or live store changed') }
    const scan = () => [paths.before, paths.incoming, paths.local].map(path => inventory(path, root.dev))
    const fingerprint = (views: ReturnType<typeof scan>) => new Bun.CryptoHasher('sha256')
        .update(JSON.stringify([identity, ...views.map(files => [...files])])).digest('hex')
    const views = scan()
    recheck()
    const previous = fingerprint(views)
    const { pages, unhandled } = worklist(views[0]!, views[1]!, views[2]!)
    const proof = JSON.stringify([generation, previous, pages, unhandled])
    const proposed: Plan = { generation, seal: previous, pages: pages.map(page => ({ ...page, capture: randomUUID() })), unhandled }
    const plan = JSON.parse(record(paths.journal, 'plan.json', JSON.stringify(proposed))) as Plan
    if (JSON.stringify([plan.generation, plan.seal, plan.pages.map(({ capture, ...page }) => page), plan.unhandled]) !== proof ||
        plan.pages.some(({ capture }) => !uuid.test(capture)) || new Set(plan.pages.map(page => page.capture)).size !== plan.pages.length) {
        throw Error('The sealed generation or its plan changed')
    }
    function verify(page: Plan['pages'][number], expected: string) {
        const archive = verifyNativeCapture(join(paths.spool, `capture-${page.capture}`), expected)
        if (archive.captureId !== page.capture || archive.doc !== page.doc || archive.page !== page.page) {
            throw Error('Retained capture does not match the planned page')
        }
    }
    const receipts: string[] = []
    for (const page of plan.pages) {
        recheck()
        const stage = Bun.spawnSync([tool, '--stage-native-capture', paths.inbox, '--capture-local', paths.local,
            '--capture-incoming', paths.incoming, '--capture-id', page.capture, '--capture-doc', page.doc,
            '--capture-page', page.page, '--xochitl-dir', liveStore,
            ...(page.absent ? ['--capture-absent-side', page.absent] : [])], { cwd: '/', env: {} })
        if (stage.exitCode !== 0) throw Error(stage.stderr.toString().trim() || 'Could not stage capture')
        const receipt: unknown = JSON.parse(stage.stdout.toString()).manifestSha256
        if (typeof receipt !== 'string' || !digest.test(receipt)) throw Error('Invalid staging receipt')
        recheck()
        if (record(paths.journal, `${page.capture}.receipt`, receipt) !== receipt) throw Error('Staging receipt changed')
        const acknowledged = join(paths.inbox, `retained-${page.capture}`)
        const deadline = performance.now() + 5_000
        while (!lstatSync(acknowledged, { throwIfNoEntry: false }) && performance.now() < deadline) await Bun.sleep(20)
        recheck()
        if (!lstatSync(acknowledged, { throwIfNoEntry: false })?.isDirectory()) {
            throw Error('Capture watcher has not acknowledged the job')
        }
        verify(page, receipt)
        receipts.push(receipt)
        verified++
    }
    recheck()
    if (fingerprint(scan()) !== plan.seal) throw Error('The sealed generation changed')
    recheck()
    for (const [index, page] of plan.pages.entries()) {
        const receipt = receipts[index]!
        if (readJournal(join(paths.journal, `${page.capture}.receipt`)) !== receipt ||
            !lstatSync(join(paths.inbox, `retained-${page.capture}`), { throwIfNoEntry: false })?.isDirectory()) {
            throw Error('The receipt or acknowledgment changed')
        }
        verify(page, receipt)
    }
    if (plan.unhandled.length) {
        console.log(JSON.stringify({ status: 'held', reason: 'Unhandled changes', paths: plan.unhandled, verified }))
        process.exitCode = 1
    } else console.log(JSON.stringify({ status: 'verified', verified }))
} catch (error) {
    console.log(JSON.stringify({ status: 'held', reason: error instanceof Error ? error.message : String(error), verified }))
    process.exitCode = 1
}

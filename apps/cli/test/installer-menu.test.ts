import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'weft-menu-'))
const source = join(import.meta.dir, '../src/installer-menu.ts')
const packed = join(scratch, 'installer-menu.mjs')

beforeAll(async () => {
    const build = await Bun.build({ entrypoints: [source], target: 'node' })
    if (!build.success) throw new AggregateError(build.logs)
    await Bun.write(packed, build.outputs[0]!)
})
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

// Exercise real keypresses in the source menu and its Node bundle. Stop at
// argument selection so no test can contact a tablet or start a sign-in.
async function select(menu: string, ...steps: [string, string][]) {
    const runner = menu === source ? [process.execPath, '--no-env-file'] : ['node', '--input-type=module']
    const script = `import { installerMenu } from ${JSON.stringify(menu)}
        const result = await installerMenu()
        if (process.stdin.isRaw) throw Error('Terminal left in raw mode')
        console.log('Selection: ' + JSON.stringify(result))`
    let screen = ''
    let output = ''
    const child = Bun.spawn([...runner, '-e', script], {
        env: { ...process.env, TERM: 'xterm', NO_COLOR: '1' },
        terminal: {
            cols: 80, rows: 24,
            data(terminal, bytes) {
                const text = Buffer.from(bytes).toString()
                output += text
                screen += text
                if (steps[0] && screen.includes(steps[0][0])) {
                    screen = ''
                    terminal.write(steps.shift()![1])
                }
            },
        },
    })
    const timeout = setTimeout(() => child.kill(), 3000)
    try {
        const status = await child.exited
        expect(steps, output).toHaveLength(0)
        expect(status, output).toBe(0)
        return output
    } finally {
        clearTimeout(timeout)
        child.terminal?.close()
    }
}

const ptyTest = test.skipIf(process.platform === 'win32')
const menu = 'Esc back'
const path = 'Path to rmsyncd'
const quit = process.platform === 'darwin' ? '5' : '4'

test.skipIf(process.platform !== 'darwin')('Mac library opens without a tablet prompt', async () => {
    expect(await select(packed, [menu, '4'])).toContain('Selection: ["mac"]')
})

ptyTest('source setup uses its own companion, and only a new tablet needs sign-in', async () => {
    const first = await select(source, [menu, '1'], [menu, '2'])
    expect(first).toContain('Selection: ["setup","--connect","https://weft.page"]')
    expect(first).not.toContain(path)
    expect(await select(source, [menu, '1'], [menu, '3'])).toContain('Selection: ["setup"]')
})

ptyTest('npm setup asks for the built companion and keeps its path as one argument', async () => {
    const first = await select(packed, [menu, '1'], [menu, '2'], [path, '~/Weft build/rmsyncd\r'])
    expect(first).toContain('https://weft.page/docs/self-hosting#build-the-tablet-companion')
    expect(first).toContain(JSON.stringify(['setup', '--connect', 'https://weft.page', '--companion',
        join(homedir(), 'Weft build/rmsyncd')]))
    const again = await select(packed, [menu, '1'], [menu, '3'], [path, 'local/rmsyncd\r'])
    expect(again).toContain(JSON.stringify(['setup', '--companion', resolve('local/rmsyncd')]))
})

ptyTest('an empty companion path returns to the menu without installing', async () => {
    const result = await select(packed, [menu, '1'], [menu, '3'], [path, '\r'], [menu, quit])
    expect(result).toContain('Selection: null')
})

ptyTest('USB backup works without a companion', async () => {
    const result = await select(packed, [menu, '2'], [menu, '2'], ['New folder', 'My backup\r'])
    expect(result).toContain('Selection: ["backup","--output=My backup"]')
    expect(result).not.toContain(path)
})

ptyTest('a multiline paste cannot accept a companion path or select another action', async () => {
    const pasted = '\x1b[200~/tmp/rmsyncd\r3\x1b[201~\r'
    const result = await select(packed, [menu, '1'], [menu, '2'], [path, pasted], [menu, quit])
    expect(result).toContain('Selection: null')
})

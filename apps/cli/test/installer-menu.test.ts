import { expect, test } from 'bun:test'
import { setupCommand } from '../src/installer-menu'

const token = `chd_${'a'.repeat(32)}`
const sample = `bunx @bxff/weft setup --host root@10.11.99.1 --cloud https://api.weft.page --token ${token}`

test('reads the website command and puts only the selected options in the installer', () => {
    const result = setupCommand(sample + ' --store-timeout 750 --no-auto-reinstall')!
    expect(result).toMatchObject({ host: 'root@10.11.99.1', relay: 'https://api.weft.page', flush: 750, reinstall: false })
    expect(result.args).toEqual(['setup', '--host', 'root@10.11.99.1', '--cloud', 'https://api.weft.page', '--token', token,
        '--store-timeout', '750', '--no-auto-reinstall'])
    expect(setupCommand(sample.replace('bunx', 'npx'))?.reinstall).toBe(true)
    expect(setupCommand(sample.replace('bunx', 'bunx --bun'))?.args).toEqual(setupCommand(sample)?.args)
})

test.each([
    sample.replace('10.11.99.1', '-proxy'),
    sample.replace('10.11.99.1', 'tablet.local;cmd'),
    sample.replace('https://api.weft.page', 'https://name:password@api.weft.page'),
    sample.replace('https://api.weft.page', 'https://api.weft.page/?private=token'),
    sample.replace(token, '<TOKEN>'),
    sample + ' --host root@other.local',
    sample + ' --store-timeout 100',
    sample + ' --password secret',
    sample + ' --no-auto-reinstall --no-auto-reinstall',
    sample + '\n1',
])('refuses malformed commands and unrelated private arguments', source => {
    expect(setupCommand(source)).toBeNull()
})

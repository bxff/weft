import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pairedGenerator } from '../src/paired-service'

test('the installed generator gates the vendor switch and a reboot into an unverified slot', () => {
    const folder = mkdtempSync(join(tmpdir(), 'weft-firmware-guard-'))
    const active = '/dev/mmcblk0p2', alternate = '/dev/mmcblk0p3'
    const generator = join(folder, 'weft-paired')
    const next = join(folder, 'next')
    const rootdev = join(folder, 'rootdev')
    const early = join(folder, 'early')
    try {
        mkdirSync(early)
        writeFileSync(next, active)
        writeFileSync(join(folder, 'status'), '0')
        writeFileSync(rootdev, `#!/bin/sh
case "$1" in
    --active) printf '%s\\n' '${active}' ;;
    --inactive) printf '%s\\n' '${alternate}' ;;
    --next-boot) cat '${next}' ;;
    *) exit 1 ;;
esac
`, { mode: 0o700 })
        const paired = { deployment: '/home/root/weft/paired/version', config: '/home/root/weft/cloud.json' }
        writeFileSync(generator, pairedGenerator(generator, 'unlock_setup() { :; }', 500, paired)
            .replaceAll('/usr/sbin/rootdev', `"${rootdev}"`)
            .replace('ready=/run/weft-next-slot', `ready="${join(folder, 'ready')}"`)
            .replace('status_file=/sys/devices/platform/lpgpr/swu_status', `status_file="${join(folder, 'status')}"`))
        const run = (...args: string[]) => Bun.spawnSync(['/bin/sh', generator, ...args])
        expect(run(folder, early).exitCode).toBe(0)
        expect(readlinkSync(join(early, 'rm-sync.service'))).toBe('/dev/null')
        const service = readFileSync(join(early, 'weft.service'), 'utf8')
        expect(service).toContain('CPUWeight=25\nIOWeight=25')
        expect(service).toContain('After=xochitl.service dbus.service home.mount')
        expect(service).toContain(`--paired-profile ${paired.deployment}/profile.json --cloud-config ${paired.config}`)
        expect(service).not.toContain('--ota-survival')
        expect(readFileSync(join(early, 'systemd-reboot.service.d/weft.conf'), 'utf8'))
            .toContain('Requires=weft-ota-reboot.service\nAfter=weft-ota-reboot.service\n')
        expect(readFileSync(join(early, 'rm-apply-ota.service.d/weft.conf'), 'utf8'))
            .toContain(`ExecCondition=${generator} --permit-ota-switch`)
        expect(run('--prepare-next-slot').exitCode).toBe(0)
        expect(run('--permit-ota-switch').exitCode).toBe(1)
        expect(run('--verify-next-boot').exitCode).toBe(0)
        writeFileSync(next, alternate)
        expect(run('--verify-next-boot').exitCode).toBe(1)
    } finally {
        rmSync(folder, { recursive: true, force: true })
    }
})

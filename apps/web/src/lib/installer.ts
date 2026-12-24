// Keep the installer and the tablet journal reader on the same release.
export const weftCli = 'bunx @bxff/weft@0.1.13'
export const tabletRelease = 'tablet-v0.3.11'

export function setupCommand(origin: string, options: {
    legacyTablet: boolean
    autoUpdate: boolean
    storeTimeout?: number
}) {
    const { legacyTablet, autoUpdate, storeTimeout = 500 } = options
    // Keep ordinary site addresses readable and quote shell metacharacters.
    const site = /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin)
        ? origin : "'" + origin.replaceAll("'", "'\\''") + "'"
    const args = [autoUpdate ? 'bun apps/cli/src/cli.ts' : weftCli, 'setup']
    if (legacyTablet) args.push('--experimental-rm2')
    args.push('--connect', site)
    if (!autoUpdate) args.push('--release', tabletRelease)
    if (Number.isFinite(storeTimeout) && storeTimeout > 500) args.push('--store-timeout', String(Math.round(storeTimeout)))
    if (!autoUpdate) args.push('--no-auto-reinstall')
    return args.join(' ')
}

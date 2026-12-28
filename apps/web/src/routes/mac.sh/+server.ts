import { macInstaller } from '$lib/mac-install'
import installer from './installer.sh?raw'

export const prerender = true

export function GET() {
    const script = macInstaller(installer, import.meta.env.PUBLIC_WEFT_MAC_RELEASE)
    return new Response(script, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}

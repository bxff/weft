import { macOrigin } from '$lib/mac-install'
import installer from './installer.sh?raw'

export const prerender = true

export function GET() {
    const origin = macOrigin(import.meta.env.PUBLIC_WEFT_MAC_PREVIEW)
    const script = installer.replace("website='https://weft.page'", `website='${origin}'`)
    return new Response(script, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}

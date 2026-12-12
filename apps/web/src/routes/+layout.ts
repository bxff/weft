import { browser } from '$app/environment'
import { redirect } from '@sveltejs/kit'
import { encryptedSite } from '$lib/settings'
import type { LayoutLoad } from './$types'

// SPA: the daemon serves static files; everything renders client-side.
export const ssr = false
export const prerender = false

export const load: LayoutLoad = ({ route }) => {
    if (!browser || !encryptedSite()) return
    if (route.id === '/settings') redirect(307, '/settings/keys')
    if (route.id === '/install' || route.id === '/join' || route.id?.startsWith('/app/')) redirect(307, '/library')
}

import { redirect } from '@sveltejs/kit'
import { legacyPlace } from '$lib/library-link'

export function load({ url }: { url: URL }) {
    redirect(307, '/library' + (legacyPlace(url) ?? ''))
}

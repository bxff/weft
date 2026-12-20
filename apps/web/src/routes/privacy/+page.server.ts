import { renderMarkdownDoc } from '$lib/docs/render'
import source from './privacy.md?raw'
import type { PageServerLoad } from './$types'

export const ssr = true
export const prerender = true

export const load: PageServerLoad = async ({ locals }) => {
    const doc = await renderMarkdownDoc('privacy', source)
    locals.preview = { path: '/privacy', title: doc.title, description: doc.description }
    return doc
}

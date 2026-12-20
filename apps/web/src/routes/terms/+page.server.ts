import { renderMarkdownDoc } from '$lib/docs/render'
import source from './terms.md?raw'
import type { PageServerLoad } from './$types'

export const ssr = true
export const prerender = true

export const load: PageServerLoad = async ({ locals }) => {
    const doc = await renderMarkdownDoc('terms', source)
    locals.preview = { path: '/terms', title: doc.title, description: doc.description }
    return doc
}

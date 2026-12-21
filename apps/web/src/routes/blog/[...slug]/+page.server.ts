import { error } from '@sveltejs/kit'
import matter from 'gray-matter'
import { renderMarkdownDoc } from '$lib/docs/render'
import type { EntryGenerator, PageServerLoad } from './$types'

export const ssr = true
const hidden = import.meta.env.PUBLIC_WEFT_HIDE_BLOG === '1'
export const prerender = !hidden

const articles = import.meta.glob<string>('$lib/docs/content/posts/*.md', {
    query: '?raw', import: 'default', eager: true,
})
const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' })
const posts = Object.entries(articles).map(([path, source]) => {
    const slug = path.split('/').pop()!.slice(0, -3)
    const { title, description, date, coverAlt } = matter(source).data
    const published = new Date(date)
    return {
        source,
        summary: {
            title: String(title), description: String(description), slug,
            cover: { src: '/posts/' + slug + '.png', alt: String(coverAlt) },
            date: published.toISOString().slice(0, 10),
            dateLabel: dateFormat.format(published),
        },
    }
}).sort((a, b) => b.summary.date.localeCompare(a.summary.date))

export const entries: EntryGenerator = () => hidden ? [] : [{ slug: '' }, ...posts.map(({ summary }) => ({ slug: summary.slug }))]

export const load: PageServerLoad = async ({ params, locals }) => {
    if (hidden) error(404, 'Not found')
    if (!params.slug) {
        const title = 'Blog'
        const description = 'Notes on building Weft, a browser editor for reMarkable notebooks.'
        locals.preview = { path: '/blog', title, description }
        return { title, description, posts: posts.map(({ summary }) => summary) }
    }

    const post = posts.find(({ summary }) => summary.slug === params.slug)
    if (!post) error(404, 'Post not found')
    const article = await renderMarkdownDoc(params.slug, post.source)
    const path = '/blog/' + encodeURIComponent(post.summary.slug)
    locals.preview = {
        path, title: article.title, description: article.description,
        cover: { src: '/posts/' + post.summary.slug + '-card.png', alt: post.summary.cover.alt },
    }
    return { title: article.title, article, published: post.summary }
}

import { error } from '@sveltejs/kit'
import matter from 'gray-matter'
import { renderMarkdownDoc } from '$lib/docs/render'
import type { EntryGenerator, PageServerLoad } from './$types'

export const ssr = true
export const prerender = true

const articles = import.meta.glob<string>('$lib/docs/content/posts/*.md', {
    query: '?raw', import: 'default', eager: true,
})
const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' })
const posts = Object.entries(articles).map(([path, source]) => {
    const slug = path.split('/').pop()!.slice(0, -3)
    const { title, description, date } = matter(source).data
    const published = new Date(date)
    return {
        source,
        summary: {
            title: String(title), description: String(description), slug,
            date: published.toISOString().slice(0, 10),
            dateLabel: dateFormat.format(published),
        },
    }
}).sort((a, b) => b.summary.date.localeCompare(a.summary.date))

export const entries: EntryGenerator = () => [{ slug: '' }, ...posts.map(({ summary }) => ({ slug: summary.slug }))]

export const load: PageServerLoad = async ({ params }) => {
    if (!params.slug) return { title: 'Blog', posts: posts.map(({ summary }) => summary) }

    const post = posts.find(({ summary }) => summary.slug === params.slug)
    if (!post) error(404, 'Post not found')
    const article = await renderMarkdownDoc(params.slug, post.source)
    return { title: article.title, article, published: post.summary }
}

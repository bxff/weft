import type { Handle } from '@sveltejs/kit'
import { render } from 'svelte/server'
import LinkPreview from '$lib/components/LinkPreview.svelte'

// The SPA fallback, library and guest shells skip layouts during prerendering.
// Add the same static preview to them without rendering any notebook UI.
export const handle: Handle = ({ event, resolve }) => resolve(event, {
    transformPageChunk: ({ html }) => html.replace('</head>', () =>
        render(LinkPreview, { props: { preview: event.locals.preview } }).head + '</head>'),
})

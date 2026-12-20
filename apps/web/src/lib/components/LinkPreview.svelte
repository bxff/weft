<script lang="ts">
    let { preview }: App.Locals = $props()

    const site = 'https://weft.page'
    const image = $derived(site + (preview?.cover?.src ?? '/weft-ink-pearl.png'))
    const alt = $derived(preview?.cover?.alt ?? 'Handwritten “weft” inside a blue selection rectangle with square handles, with the Weft Pearl icon at lower left.')
    const url = $derived(site + (preview?.path ?? '/'))
    const title = $derived(preview ? preview.title + ' · Weft' : 'Weft — Edit reMarkable notebooks in your browser')
    const description = $derived(preview?.description ||
        'Edit notebooks and annotate PDFs in your browser. Sync changes both ways with your reMarkable and restore earlier versions of a page.')
</script>

<svelte:head>
    <link rel="canonical" href={url} />
    <meta property="og:url" content={url} />
    <meta property="og:type" content={preview?.path.startsWith('/blog/') ? 'article' : 'website'} />
    <meta property="og:site_name" content="Weft" />
    <meta property="og:title" content={title} />
    <meta property="og:description" content={description} />
    <meta property="og:image" content={image} />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content={alt} />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content={title} />
    <meta name="twitter:description" content={description} />
    <meta name="twitter:image" content={image} />
    <meta name="twitter:image:alt" content={alt} />
</svelte:head>

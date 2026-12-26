<script lang="ts">
    import InkComparison from '$lib/docs/InkComparison.svelte'
    import Article from '$lib/docs/Article.svelte'
    import type { PageData } from './$types'

    let { data }: { data: PageData } = $props()
</script>

<Article {data}>
    <InkComparison />
</Article>

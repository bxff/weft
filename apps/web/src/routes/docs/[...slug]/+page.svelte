<script lang="ts">
    import Article from '$lib/docs/Article.svelte'
    import type { PageData } from './$types'

    let { data }: { data: PageData } = $props()
</script>

<Article {data} />

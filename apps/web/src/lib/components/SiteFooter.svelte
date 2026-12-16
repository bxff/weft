<script lang="ts">
    const source = 'https://github.com/bxff/weft'
    const social = 'https://x.com/weftpage'
    const author = 'https://musaab.io'
</script>

<footer class="wf-bottombar">
    <a class="wf-foot-brand" href={source} aria-label="@bxff/weft on GitHub">@bxff/weft</a>
    <span class="wf-foot-meta text-right">
        <a href={social} aria-label="Weft on X">X</a> ·
        <a href="/privacy">Privacy</a> · <a href="/terms">Hosted Terms</a> ·
        made by <a href={author}>musaab.io</a>
    </span>
</footer>

<style>
    a:hover,
    a:focus-visible {
        text-decoration: underline;
    }
</style>

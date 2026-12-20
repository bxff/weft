<script lang="ts">
    const source = 'https://github.com/bxff/weft'
    const social = 'https://x.com/weftpage'
    const author = 'https://musaab.io'
</script>

<footer class="wf-bottombar">
    <a class="wf-foot-brand" href={source} aria-label="@bxff/weft on GitHub">@bxff/weft</a>
    <span class="wf-foot-meta text-right">
        <a href={social} aria-label="Weft on X">
            <svg aria-hidden="true" width="0.85em" height="0.87em" viewBox="0 0 1200 1227" fill="currentColor">
                <path d="M714.163 519.284L1160.89 0H1055.03L667.137 450.887L357.328 0H0L468.492 681.821L0 1226.37H105.866L515.491 750.218L842.672 1226.37H1200L714.137 519.284H714.163ZM569.165 687.828L521.697 619.934L144.011 79.6944H306.615L611.412 515.685L658.88 583.579L1055.08 1150.3H892.476L569.165 687.854V687.828Z" />
            </svg>
        </a> ·
        <a href="/privacy">Privacy</a> · <a href="/terms">Hosted Terms</a> ·
        made by <a href={author}>musaab.io</a>
    </span>
</footer>

<style>
    svg {
        display: inline-block;
        vertical-align: -0.05em;
    }
    a:hover svg,
    a:focus-visible svg {
        color: var(--gray-f);
    }

    a:hover,
    a:focus-visible {
        text-decoration: underline;
    }
</style>

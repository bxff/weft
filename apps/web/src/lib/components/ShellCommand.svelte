<script lang="ts">
    let { command, class: className = '' }: { command: string; class?: string } = $props()
    const lines = $derived(command.split('\n').map((line) => {
        const end = line.search(/\S\s/)
        return end < 0 ? { name: line, args: '' } : { name: line.slice(0, end + 1), args: line.slice(end + 1) }
    }))
</script>

<pre class="wf-code {className}"><code>{#each lines as line, i}{i ? '\n' : ''}{line.name}<span>{line.args}</span>{/each}</code></pre>

<style>
    span { color: var(--red); }
</style>

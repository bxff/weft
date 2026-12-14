<script lang="ts">
    let { command, class: className = '' }: { command: string; class?: string } = $props()
    const lines = $derived(command.split('\n').map(line => line.split(' ')))
</script>

<pre class="wf-code {className}"><code>{#each lines as [name, ...args], i}{i ? '\n' : ''}{name}{#each args as arg}{' '}<span class:flag={arg.startsWith('--')}>{arg}</span>{/each}{/each}</code></pre>

<style>
    pre { font-size: 0.875rem; }
    span { color: var(--red); }
    .flag { white-space: nowrap; }
</style>

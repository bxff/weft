<script lang="ts">
    let { identity, label, create = false, disabled = false, submit }: {
        identity: string | null
        label: string
        create?: boolean
        disabled?: boolean
        submit: (password: string) => void
    } = $props()

    let password: HTMLInputElement
    let confirm = $state<HTMLInputElement>()
    function match() {
        confirm?.setCustomValidity(confirm.value === password.value ? '' : 'Passwords don’t match.')
    }
</script>

<form class="grid max-w-md gap-4" onsubmit={event => {
    event.preventDefault()
    if (disabled) return
    match()
    if (!event.currentTarget.reportValidity()) return
    submit(password.value)
    event.currentTarget.reset()
}}>
    <input hidden type="text" value={identity || 'Weft library'} autocomplete="username" />
    <label>Weft password
        <input bind:this={password} class="wf-dialog-input" type="password" required maxlength="1024"
            minlength={create ? 15 : undefined} autocomplete={create ? 'new-password' : 'current-password'} oninput={match} />
    </label>
    {#if create}
        <p class="-mt-2 text-sm text-gray-6">Use at least 15 characters. Save this password somewhere safe. Weft can’t reset it.</p>
        <label>Confirm password
            <input bind:this={confirm} class="wf-dialog-input" type="password" required maxlength="1024"
                autocomplete="new-password" oninput={match} />
        </label>
    {/if}
    <button class="wf-library-action wf-library-action--primary justify-self-start" {disabled}>{label}</button>
</form>

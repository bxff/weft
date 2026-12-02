<script lang="ts">
    let { step }: { step: 'prepare' | 'usb' | 'developer' | 'restore' | 'ssh' | 'connect' | 'install' | 'sync' } = $props()

    const captions = {
        prepare: 'Illustration of the Terminal checks beside a Paper Pro.',
        usb: 'Illustration of USB web interface settings and the computer’s file view.',
        developer: 'Illustration of Developer mode in Paper Pro settings.',
        restore: 'Illustration of importing an editable notebook over USB and opening it on Paper Pro.',
        ssh: 'Illustration of where Paper Pro shows the SSH credentials.',
        connect: 'Illustration of a Paper Pro connected to a computer over USB-C.',
        install: 'Illustration of the Weft installer running in Terminal.',
        sync: 'Illustration of the same notebook on a Paper Pro and in Weft.',
    }
    const hasComputer = $derived(step !== 'developer' && step !== 'ssh')
</script>

<figure class="preview" data-setup-preview={step}>
    <div class="scene" aria-hidden="true">
        <div class:has-computer={hasComputer} class="stage">
            <div class:plugged={step === 'usb' || step === 'restore' || step === 'connect' || step === 'install'} class="tablet">
                <div class="paper">
                    {#if step === 'developer'}
                        <div class="paper-title">Settings</div>
                        <div class="paper-path">General › Software</div>
                        <div class="paper-row">Current version <span>›</span></div>
                        <div class="paper-row">Advanced <span>›</span></div>
                        <div class="paper-row selected">Developer mode <span>›</span></div>
                        <div class="reset-label">Factory reset</div>
                    {:else if step === 'restore'}
                        <div class="paper-title">My files</div>
                        <div class="paper-path">Restored notebook</div>
                        <div class="paper-row selected">Field notes <span>›</span></div>
                        <div class="ruled-note"><i></i><i></i><i></i></div>
                    {:else if step === 'ssh'}
                        <div class="paper-title">About</div>
                        <div class="paper-path">Copyrights and licenses</div>
                        <div class="credentials">
                            <strong>GPLv3 Compliance</strong>
                            <span>SSH username <code>root</code></span>
                            <span>SSH password <code>••••••••</code></span>
                        </div>
                    {:else if step === 'usb'}
                        <div class="paper-title">Settings</div>
                        <div class="paper-path">General settings › Storage</div>
                        <div class="paper-row selected usb-row">USB web interface <span class="toggle"></span></div>
                        <div class="mini-shelf"><i></i><i></i><i></i></div>
                    {:else if step === 'connect'}
                        <div class="paper-title">USB-C</div>
                        <div class="connection-screen">
                            <span class="connector-icon"></span>
                            <code>10.11.99.1</code>
                        </div>
                    {:else if step === 'install'}
                        <div class="paper-title">Paper Pro</div>
                        <div class="connection-screen">
                            <span class="connection-check">✓</span>
                            <span>USB connected</span>
                        </div>
                    {:else}
                        <div class="paper-title">{step === 'sync' ? 'Field notes' : 'My files'}</div>
                        {#if step === 'sync'}
                            <div class="ruled-note"><i></i><i></i><i></i></div>
                        {:else}
                            <div class="mini-shelf mini-library"><i></i><i></i><i></i><i></i></div>
                        {/if}
                    {/if}
                </div>
            </div>

            {#if hasComputer}
                <div class:terminal={step === 'prepare' || step === 'connect' || step === 'install'} class="computer">
                    <div class="window-bar"><span class="window-dots"></span>
                        {step === 'sync' ? 'Weft' : step === 'usb' || step === 'restore' ? 'USB web interface' : 'Terminal'}
                    </div>
                    {#if step === 'prepare'}
                        <div class="terminal-body">
                            <div><code><span>$</span> bunx --version</code><b>✓</b></div>
                            <div><code><span>$</span> ssh -V</code><b>✓</b></div>
                        </div>
                    {:else if step === 'usb'}
                        <div class="browser-body">
                            <code>10.11.99.1</code>
                            <div class="file-row"><i></i> <span>Notebooks</span> <b>↓</b></div>
                        </div>
                    {:else if step === 'restore'}
                        <div class="browser-body">
                            <code>10.11.99.1</code>
                            <div class="file-row"><i></i> <span>Field notes.rmdoc</span> <b>↑</b></div>
                        </div>
                    {:else if step === 'connect'}
                        <div class="terminal-body">
                            <div><code><span>$</span> ssh root@10.11.99.1</code></div>
                            <div><code>Password: <span>••••••••</span></code></div>
                        </div>
                    {:else if step === 'install'}
                        <div class="terminal-body">
                            <div><code><span>$</span> bunx @bxff/weft setup …</code></div>
                            <div><code class="terminal-status">Installing Weft</code></div>
                            <div class="progress-line"></div>
                        </div>
                    {:else}
                        <div class="browser-body sync-body">
                            <div class="file-row"><i></i> <span>Field notes</span> <b>✓</b></div>
                            <div class="ruled-note"><i></i><i></i><i></i></div>
                        </div>
                    {/if}
                </div>
            {/if}
        </div>
    </div>
    <figcaption>{captions[step]}</figcaption>
</figure>

<style>
    .preview {
        margin: 0;
        min-inline-size: 0;
    }

    .scene {
        container-type: inline-size;
        display: grid;
        place-items: center;
        min-block-size: 15rem;
        padding: 1.25rem .8rem;
        border: 1px solid #383b3f;
        border-radius: .75rem;
        background: radial-gradient(ellipse at 43% 28%, #353a3b 0%, #222529 51%, #181a1e 100%);
        font: 500 .7rem/1.35 system-ui, sans-serif;
        color: #262923;
    }

    .stage {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: clamp(.4rem, 3cqi, 1.1rem);
        inline-size: 100%;
    }

    .tablet {
        position: relative;
        flex: 0 0 auto;
        inline-size: 10.5rem;
        max-inline-size: 86%;
        min-block-size: 12.2rem;
        padding: .49rem .47rem .72rem;
        border: 1px solid #bfc2bc;
        border-radius: .65rem;
        background: linear-gradient(147deg, #d4d5cd, #a9aba6 59%, #c5c7bd);
        box-shadow: inset 0 0 0 1px #d1d1c4, 0 3px 0 #6e716d, 0 15px 25px #08090ba0;
    }

    .tablet::before {
        position: absolute;
        inset: -.18rem auto auto 1.12rem;
        inline-size: 1.5rem;
        block-size: .14rem;
        border-radius: 3px 3px 0 0;
        background: #bcbeb9;
        content: '';
    }

    .paper {
        min-block-size: 11.2rem;
        padding: .6rem .52rem .5rem;
        border: 1px solid #555b51;
        border-radius: .22rem;
        background: #eeede2;
        box-shadow: inset 0 0 12px #33352215;
    }

    .has-computer .tablet {
        inline-size: clamp(6.7rem, 39cqi, 9.5rem);
        min-block-size: 10.4rem;
    }

    .has-computer .paper {
        min-block-size: 9.35rem;
        padding-inline: .43rem;
    }

    .paper-title {
        margin-block-end: .36rem;
        color: #232a25;
        font: 650 clamp(.85rem, 4cqi, 1.12rem)/1.2 Georgia, serif;
    }

    .paper-path {
        margin-block-end: .45rem;
        color: #50564f;
        font-size: .61rem;
    }

    .paper-row, .credentials > span {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: .2rem;
        min-block-size: 1.48rem;
        border-block-start: 1px solid #c9cbc0;
    }

    .paper-row.selected {
        padding-inline: .27rem;
        border: 1px solid #758a7b;
        border-radius: .17rem;
        background: #dbe4d7;
        font-weight: 700;
    }

    .usb-row { font-size: .63rem; }

    .toggle {
        position: relative;
        flex: 0 0 auto;
        inline-size: 1.13rem;
        block-size: .63rem;
        border-radius: 1rem;
        background: #455e4e;
    }

    .toggle::after {
        position: absolute;
        inset: .12rem .13rem auto auto;
        inline-size: .38rem;
        block-size: .38rem;
        border-radius: 50%;
        background: #f7f5ec;
        content: '';
    }

    .reset-label {
        margin-block-start: .45rem;
        color: #844927;
        font-size: .62rem;
        font-weight: 750;
    }

    .connection-screen {
        display: grid;
        justify-items: center;
        gap: .48rem;
        margin-block-start: .9rem;
        text-align: center;
    }

    .credentials {
        display: grid;
        gap: .22rem;
        margin-block-start: .72rem;
        padding: .38rem;
        border: 1px solid #a3a99c;
        border-radius: .21rem;
        background: #e3e5da;
        font-size: .62rem;
    }

    .credentials code { color: #1f3a2d; }

    .mini-shelf {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: .23rem;
        margin-block-start: .69rem;
    }

    .mini-shelf i, .file-row i {
        block-size: 1.36rem;
        border: 1px solid #a7aea0;
        border-radius: 2px;
        background: repeating-linear-gradient(#eeede2 0 .18rem, #ced1c5 .19rem .22rem);
    }

    .mini-library { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .mini-library i { block-size: 1.85rem; }

    .computer {
        position: relative;
        flex: 0 1 13.6rem;
        min-inline-size: 0;
        margin-block-start: 2.5rem;
        overflow: hidden;
        border: 1px solid #777e78;
        border-radius: .48rem;
        background: #e2e7e1;
        box-shadow: 0 10px 18px #0a0c0dc9;
    }

    .window-bar {
        display: flex;
        align-items: center;
        gap: .38rem;
        min-block-size: 1.29rem;
        padding: .18rem .36rem;
        border-block-end: 1px solid #bdc5bc;
        background: #ced7cf;
        color: #2b382f;
        font-size: .59rem;
    }

    .window-dots {
        flex: 0 0 auto;
        inline-size: .68rem;
        block-size: .15rem;
        background: radial-gradient(circle, currentColor 45%, transparent 52%) left center / 33.333% 100% repeat-x;
    }

    .terminal { background: #181f23; color: #edf2eb; }
    .terminal .window-bar { border-color: #434b4c; background: #343c3e; color: #d9e4dc; }

    .terminal-body, .browser-body {
        display: grid;
        gap: .39rem;
        min-block-size: 3.4rem;
        padding: .43rem .37rem .48rem;
        font-size: clamp(.56rem, 2.55cqi, .69rem);
        overflow-wrap: anywhere;
    }

    .terminal-body > div, .file-row {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: .2rem;
    }

    .terminal-body span, .terminal-body b, .terminal-status { color: #a6d8bd; }
    .file-row b { color: #305f47; }
    .file-row > span { flex: 1; }
    .file-row i { flex: 0 0 .62rem; block-size: .77rem; align-self: center; }

    .progress-line {
        block-size: .18rem;
        border-radius: 1rem;
        background: linear-gradient(90deg, #a5d3be 57%, #394748 57%);
    }

    .plugged::after {
        position: absolute;
        inset: 100% auto auto 52%;
        inline-size: 52%;
        block-size: 1.22rem;
        border: solid #aeb3ac;
        border-width: 0 0 2px 2px;
        border-end-start-radius: .65rem;
        content: '';
    }

    .connector-icon {
        position: relative;
        inline-size: 1.4rem;
        block-size: .65rem;
        border: 2px solid #546d60;
        border-radius: .21rem;
    }

    .connector-icon::after {
        position: absolute;
        inset: 50% .18rem auto;
        border-block-start: 1px solid #546d60;
        content: '';
    }

    .connection-check {
        display: grid;
        place-items: center;
        inline-size: 1.26rem;
        block-size: 1.26rem;
        border: 1px solid #73917e;
        border-radius: 50%;
        color: #38664d;
    }

    .ruled-note {
        display: grid;
        align-content: start;
        justify-items: start;
        gap: .63rem;
        min-block-size: 5.8rem;
        padding: .66rem .29rem;
        background: repeating-linear-gradient(transparent 0 .69rem, #abb5a97a .71rem .74rem);
    }

    .ruled-note i {
        inline-size: 78%;
        block-size: .12rem;
        border-radius: 40%;
        background: #647e6d;
        transform: rotate(-2deg);
    }

    .ruled-note i:nth-child(2) { inline-size: 57%; transform: rotate(1deg); }
    .ruled-note i:nth-child(3) { inline-size: 68%; }
    .sync-body .ruled-note { min-block-size: 2.6rem; }

    figcaption {
        margin-block-start: .47rem;
        color: var(--gray-9, #aaa);
        font-size: .71rem;
        line-height: 1.4;
        text-align: center;
    }

    @container (max-width: 12rem) {
        .has-computer { flex-direction: column; gap: .75rem; }
        .computer { flex: auto; inline-size: 100%; margin-block-start: 0; }
        .plugged::after { block-size: .68rem; }
    }
</style>

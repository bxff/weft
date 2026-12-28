<script lang="ts">
    import { ClipboardPaste } from '@lucide/svelte'
    import { onMount } from 'svelte'
    import { cubicInOut } from 'svelte/easing'
    import { prefersReducedMotion, Tween } from 'svelte/motion'

    const start = { x: 300, y: 82 }
    const draft = new Tween(start, { easing: cubicInOut })
    const point = $derived(draft.current)
    let paper: HTMLDivElement
    let diagram: SVGSVGElement
    let code: HTMLElement
    let hint = $state(true)
    let played = false
    let drag: { pointer: number; dx: number; dy: number; scale: number } | undefined
    let moved = false

    function pasteExample() {
        hint = true
        played = true
        if (prefersReducedMotion.current) {
            void draft.set(start, { duration: 0 })
            return
        }
        code.animate({ backgroundColor: ['#dbeafe', '#dbeafe', 'transparent'] }, 850)
        diagram.animate([
            { opacity: 0.15, transform: 'translateY(12px)' },
            { opacity: 1, transform: 'translateY(0)' },
        ], { delay: 260, duration: 360, easing: 'ease-out', fill: 'backwards' })
        void draft.set({ x: 300, y: 174 }, { duration: 0 })
        void draft.set(start, { delay: 740, duration: 790 })
    }

    onMount(() => {
        const observer = new IntersectionObserver(([entry]) => {
            if (entry.intersectionRatio < 0.5) return
            observer.disconnect()
            if (hint && !played && !prefersReducedMotion.current) pasteExample()
        }, { threshold: 0.5 })
        observer.observe(paper)
        return () => observer.disconnect()
    })

    // Keep both connectors outside the boxes, even at the ends of a drag.
    function move(x: number, y: number, duration = 0) {
        hint = false
        void draft.set({
            x: Math.max(259, Math.min(341, x)),
            y: Math.max(51, Math.min(225, y)),
        }, { duration: prefersReducedMotion.current ? 0 : duration })
    }

    function grab(event: PointerEvent & { currentTarget: HTMLButtonElement }) {
        if (event.button !== 0 || !event.isPrimary) return
        event.currentTarget.setPointerCapture(event.pointerId)
        const scale = paper.clientWidth / 600
        drag = { pointer: event.pointerId, scale, dx: event.clientX - point.x * scale, dy: event.clientY - point.y * scale }
        moved = false
        void draft.set(point, { duration: 0 })
    }

    function slide(event: PointerEvent) {
        if (event.pointerId !== drag?.pointer) return
        const x = (event.clientX - drag.dx) / drag.scale
        const y = (event.clientY - drag.dy) / drag.scale
        if (!moved && Math.hypot(x - point.x, y - point.y) < 4) return
        moved = true
        move(x, y)
    }

    function nudge(event: KeyboardEvent) {
        const step = { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] }[event.key]
        if (!step) return
        event.preventDefault()
        move(point.x + step[0], point.y + step[1])
    }
</script>

<section id="paste" aria-labelledby="paste-heading">
    <div class="stage">
        <div class="paper" bind:this={paper}>
            <svg bind:this={diagram} viewBox="0 0 600 300" role="img" aria-labelledby="paste-title" aria-describedby="paste-desc">
                <title id="paste-title">From idea to publication</title>
                <desc id="paste-desc">Two arrows connect Idea to Draft and Draft to Publish. Both stay attached when Draft moves.</desc>
                <defs>
                    <marker id="paste-tip" orient="auto" markerUnits="userSpaceOnUse" markerWidth="19" markerHeight="22" refX="17" refY="11">
                        <path d="M2 2Q8 7 17 11L2 20" />
                    </marker>
                    <pattern id="paste-hatch" width="8" height="8" patternUnits="userSpaceOnUse">
                        <path d="M-1 1L1 -1M-1 9L9 -1M7 9L9 7" stroke="var(--blue)" stroke-width="1.4" opacity=".29" />
                    </pattern>
                    <path id="paste-box" d="M-64 -31Q-8 -34 64 -32L63 31Q-6 34 -63 32L-64 -33L-63 -22" />
                </defs>
                <g class="ink">
                    <g marker-end="url(#paste-tip)">
                        <path d={`M160 174 C${point.x / 2 + 40} 174 ${point.x / 2 + 40} ${point.y} ${point.x - 80} ${point.y}`} />
                        <path d={`M${point.x + 78} ${point.y} C${point.x / 2 + 258} ${point.y} ${point.x / 2 + 258} 174 438 174`} />
                    </g>
                    <g transform="translate(85 174)" fill="#fff2c9">
                        <use href="#paste-box" />
                        <text y="9">Idea</text>
                    </g>
                    <g transform="translate(515 174)" fill="#d8f1e4">
                        <use href="#paste-box" />
                        <text y="9">Publish</text>
                    </g>
                    <g transform={`translate(${point.x} ${point.y})`} fill="#e6f0ff">
                        <use href="#paste-box" />
                        <use href="#paste-box" fill="url(#paste-hatch)" />
                        <text y="9">Draft</text>
                        <g fill="none" stroke="#3482ed" stroke-width="1.5" stroke-linejoin="miter">
                            <rect x="-70" y="-38" width="140" height="76" />
                            <path fill="#fff" d="M-74 -42h8v8h-8zM66 -42h8v8h-8zM66 34h8v8h-8zM-74 34h8v8h-8z" />
                        </g>
                    </g>
                    {#if hint && point.y < 130}
                        <g transform={`translate(${point.x} ${point.y})`} class="hint">
                            <path d="M-3 96Q-36 84 -7 54M-20 60L-7 53L-6 67" />
                            <text transform="translate(8 123) rotate(-6)">Drag “Draft”</text>
                        </g>
                    {/if}
                </g>
            </svg>
            <button class="draft" type="button" aria-label="Move Draft" aria-describedby="paste-instructions"
                style:left={point.x / 6 + '%'} style:top={point.y / 3 + '%'}
                onpointerdown={grab} onpointermove={slide}
                onlostpointercapture={() => (drag = undefined)}
                onkeydown={nudge}
                onclick={event => {
                    if (!event.detail || !moved) move(300, point.y < 150 ? 217 : 82, 400)
                }}
            ></button>
            <span id="paste-instructions" class="sr-only">Drag the blue Draft box, press the arrow keys or tap it to move it up or down.</span>
        </div>
        <div class="example">
            <code bind:this={code}><b>flowchart</b> LR<br />Idea <b>--&gt;</b> Draft <b>--&gt;</b> Publish</code>
            <button type="button" onclick={pasteExample} aria-describedby="paste-desc">
                <ClipboardPaste size={16} />Paste example
            </button>
        </div>
    </div>
    <div class="copy">
        <h2 id="paste-heading">Paste and edit diagrams</h2>
        <p>
            Paste a drawing from tldraw or a few lines of Mermaid code into Weft.
            Here, the code turns into three connected boxes. Drag the blue “Draft” box and both arrows follow.
        </p>
        <p>
            On your reMarkable, the diagram becomes pen strokes.
            Circle a step, erase a line or sketch a different path.
        </p>
        <a class="wf-link" href="/docs/editing#paste-on-the-canvas">What you can paste &rarr;</a>
    </div>
</section>

<style>
    @font-face {
        font-family: 'Weft Sketch';
        src: url('/fonts/ShantellSans.ttf') format('truetype');
        font-display: swap;
    }
    section {
        display: grid;
        align-items: center;
        gap: 1rem;
        margin-block: clamp(2.5rem, 5vw, 4.5rem);
        scroll-margin-top: 12vh;
    }
    .stage {
        container-type: inline-size;
        position: relative;
        aspect-ratio: 1.6;
        background: linear-gradient(to left, #b5c5d9, #dbe5f1 49%, #f4f8fc 84%, var(--gray-0));
    }
    .paper {
        position: absolute;
        top: 10%;
        left: 7%;
        width: 86%;
        aspect-ratio: 2;
        background: radial-gradient(#b9c4d2 clamp(.45px, .12cqw, .9px), transparent clamp(.7px, .15cqw, 1.1px)) 50% 50% / 3cqw 3cqw, #fdfdfb;
        border-radius: 1.5cqw;
        box-shadow: 0 1px 3px #1923330d, 2px 9px 24px #19233314;
    }
    svg { display: block; width: 100%; height: auto; }
    .ink, marker {
        fill: none;
        stroke: var(--gray-f);
        stroke-width: 2.6;
        stroke-linecap: round;
        stroke-linejoin: round;
    }
    text {
        font-family: 'Weft Sketch', system-ui, sans-serif;
        font-size: 28px;
        text-anchor: middle;
        fill: var(--gray-f);
        stroke: none;
        user-select: none;
    }
    .hint { stroke: var(--blue); stroke-width: 2; }
    .hint text { fill: var(--blue); font-size: 23px; }
    .draft {
        position: absolute;
        width: 23.33%;
        height: 25.33%;
        min-height: 44px;
        transform: translate(-50%, -50%);
        cursor: grab;
        touch-action: none;
    }
    .draft:active { cursor: grabbing; }
    button:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
    .example {
        position: absolute;
        bottom: 10%;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 4cqw;
        white-space: nowrap;
        text-align: left;
        padding: 1.6cqw 1.7cqw 1.6cqw 2.6cqw;
        border-radius: 1.6cqw;
        background: white;
        color: var(--gray-e);
        box-shadow: 0 2px 5px #1b24301a, 0 6px 20px #1b24301a, 0 0 0 1px #141d2c0c;
    }
    code {
        display: block;
        font: 450 clamp(10px, 2.4cqw, 16px)/1.5 var(--font-mono);
        font-feature-settings: 'liga' 0, 'calt' 0;
        user-select: all;
    }
    b { font-weight: 550; color: var(--blue); }
    .example button {
        display: flex;
        gap: .45em;
        align-items: center;
        padding: .75em 1em;
        font: 500 clamp(11px, 2cqw, 14px)/1 system-ui, sans-serif;
        border-radius: 2em;
        color: white;
        background: #171717;
        cursor: pointer;
    }
    .example button:hover { background: #353535; }
    h2 {
        color: var(--gray-f);
        font-size: clamp(1.25rem, 2vw, 1.625rem);
        line-height: 1.25;
        margin-bottom: 0.5rem;
    }
    p { margin-bottom: 1rem; }
    @media (min-width: 800px) {
        section { grid-template-columns: 39% 61%; gap: 0; }
        .copy { order: -1; padding-left: 5%; }
    }
    @container (max-width: 440px) {
        .paper { left: 2%; width: 96%; top: 3%; }
        .example { bottom: 2%; gap: 2.5cqw; border-radius: 9px; }
        code { font-size: 3.45cqw; }
        .example button { padding: .85em; }
        .example button :global(svg) { display: none; }
    }
</style>

---
name: weft-figures
description: Create, adapt, render and check the inline SVG diagrams in Weft documentation. Use for tasks involving documentation figures, their Markdown placement or their responsive and reduced-motion behavior.
---

# Weft figures

The SVGs in `apps/web/src/lib/docs/content/figures/` are the editable masters. For a change to an existing drawing, edit that file and render it directly. Keep its IDs stable. For a new figure, verify the example against the implementation and the surrounding explanation before drawing arrows or deciding which side wins.

## Render a source

Run from the repository root. Python 3 handles drawing and static checks. Browser previews use Node, the repository’s installed Playwright and its browser binary. They run offline with local `app.css` and JetBrains Mono. No server or WASM build is needed.

```sh
tools=.agents/skills/weft-figures/scripts
scratch=$(mktemp -d)
node "$tools/preview.mjs" --out "$scratch" folders relay
```

Pass source names without extensions or paths to draft SVGs. Omit the sources to check the whole set. Add `--browser firefox` or `--browser webkit` for another engine. The widths in `--widths 288,358,512` are **article widths** in pixels. The default covers 288 and 512 in both palettes. Inspect the PNGs for arrow endpoints and labels crossing shapes. Automated checks cover clipped and overlapping text, dimensions, and motion before and after entry.

## Make an editable draft

Use `--from` for an existing composition. Supply a new name to update IDs and local references, or repeat the original name to reproduce the checked-in SVG. The five drawing examples and their reusable primitives live in [draw.py](scripts/draw.py). Each prints SVG to standard output. Write to a fresh file matching the new name.

```sh
python3 "$tools/draw.py" --from folders rename > "$scratch/rename.svg"
python3 "$tools/draw.py" box parts Notebook Ink Text PDF > "$scratch/parts.svg"
python3 "$tools/draw.py" flow save "Read R1" "Queue R2" "Send R2" > "$scratch/save.svg"
python3 "$tools/draw.py" relay fanout Relay Tablet Browser Laptop T8 B6 > "$scratch/fanout.svg"
python3 "$tools/draw.py" tree move B A > "$scratch/move.svg"
python3 "$tools/draw.py" checkpoints spacing 24 > "$scratch/spacing.svg"
node "$tools/preview.mjs" --out "$scratch" "$scratch"/*.svg
```

The tree takes the parent first. The relay distributes the same two saves to three clients. Start from `--from relay` for selective uploads and downloads. Checkpoint spacing follows `olderCheckpoint` in `apps/cloud/src/pack-store.ts`. Replace sample copy and descriptions to explain the actual operation.

## Integrate and verify

- Match the width and height to the viewBox. Most figures are 480 units wide. Use short labels, square corners, thin lines and the existing palette. Pair blue with a label, position or line style. The CSS raises the font size on narrow screens.
- Prefix every ID with the filename stem. Use `role="img"`, a linked `title` and a linked `desc` explaining the outcome. Keep external resources, scripts and inline styles out of these trusted SVGs.
- The static drawing must show the result. For meaningful motion, follow `relay.svg` or `snapshots.svg`. `Article.svelte` adds `.in-view` once at 25% visibility. Scope any animation in `apps/web/src/app.css` to that class and `prefers-reduced-motion: no-preference`.
- Put the reviewed SVG in the figures directory. In the guide, use a standalone paragraph such as `![A moves inside B.](./figures/move.svg)`. The renderer in `apps/web/src/lib/docs/render.ts` inlines the raw SVG inside `.wf-figure`. Avoid using the same IDs twice on a page. Check the rendered guide and adjacent copy after integration.

```sh
python3 "$tools/check.py"
node "$tools/preview.mjs"
```

For changes to the guide layout or motion, also run the relevant Playwright cases in `e2e/site-reading-width.spec.ts` against a fresh web build.

When editing the skill itself, validate its frontmatter with the Codex skill creator if available.

```sh
python3 "${CODEX_HOME:-$HOME/.codex}/skills/.system/skill-creator/scripts/quick_validate.py" .agents/skills/weft-figures
```

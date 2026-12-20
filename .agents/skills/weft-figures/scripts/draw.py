"""Print editable inline SVG. Inputs are labels, never raw markup."""

import argparse
import re
from html import escape
from pathlib import Path

FIGURES = Path(__file__).resolve().parents[4] / "apps/web/src/lib/docs/content/figures"
RULE = "var(--gray-6, #657285)"
BLUE = "var(--blue, #275dcc)"
INK = "currentColor"


def svg(name, height, title, description, parts):
    body = "\n  ".join(parts)
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="480" height="{height}" viewBox="0 0 480 {height}"
     role="img" aria-labelledby="{name}-title" aria-describedby="{name}-desc"
     font-family="JetBrains Mono, ui-monospace, monospace" font-size="15" text-anchor="middle"
     fill="currentColor" stroke-width="1.2">
  <title id="{name}-title">{escape(title)}</title>
  <desc id="{name}-desc">{escape(description)}</desc>
  {body}
</svg>'''


def text(x, y, label, ink=INK):
    return f'<text x="{x:g}" y="{y:g}" fill="{ink}">{escape(label)}</text>'


def line(path, ink=RULE):
    return f'<path d="{path}" stroke="{ink}" fill="none"/>'


def box(x, y, width, label, cells=()):
    """A header with an optional, attached row. Return primitives for the enclosing SVG."""
    height = 88 if cells else 44
    parts = [
        f'<rect x="{x:g}" y="{y}" width="{width:g}" height="{height}" fill="none" stroke="{RULE}"/>',
        text(x + width / 2, y + 28, label),
    ]
    if cells:
        parts.append(line(f"M{x:g} {y+44}h{width:g}"))
        step = width / len(cells)
        for i, value in enumerate(cells):
            if i:
                parts.append(line(f"M{x+i*step:g} {y+44}v44"))
            parts.append(text(x + (i + .5) * step, y + 72, value, BLUE))
    return parts


def block(label, *cells):
    return 112, label, f"{label} contains {', '.join(cells)}.", box(60, 12, 360, label, cells)


def flow(*steps):
    width = (464 - 44 * (len(steps) - 1)) / len(steps)
    parts = []
    for i, step in enumerate(steps):
        x = 8 + i * (width + 44)
        if i:
            parts.append(line(f"M{x-37:g} 42H{x-7:g}m-6 -5 6 5-6 5", BLUE))
        parts.extend(box(x, 20, width, step))
    return 84, f"{steps[0]} to {steps[-1]}", " → ".join(steps) + ".", parts


def relay(hub, left, middle, right, first, second):
    cells = first, second
    parts = box(148, 5, 184, hub, cells)
    for x, client in zip((76, 240, 404), (left, middle, right)):
        # Leave a six-unit gap at the source and at the arrowhead.
        route = "M142 49H76" if x < 240 else "M338 49H404" if x > 240 else "M240 99"
        parts.append(line(route + "V151l-5 -6 5 6 5-6", BLUE))
        parts.extend(box(x - 72, 157, 144, client, cells))
    desc = f"{hub} sends {first} and {second} to {left}, {middle} and {right}."
    return 250, f"Delivery from {hub}", desc, parts


def tree(parent, child):
    parts = [line("M214 76H266m-6 -5 6 5-6 5", BLUE)]
    for x, offset, heading in [(6, 0, "Before"), (276, 30, "After")]:
        parts.extend(box(x, 5, 198, heading))
        parts.append(line(f"M{x} 49v92h198V49"))
        if offset:
            parts.append(line(f"M{x+29} 87v27h14"))
        for dx, y, label in [(0, 62, parent), (offset, 105, child)]:
            ink = BLUE if dx else INK
            parts.append(line(f"M{x+18+dx} {y}h8l3 3h11v13h-22Zm0 5h22", ink))
            parts.append(text(x + 103 + dx, y + 14, label, ink))
    desc = f"{parent} and {child} begin as siblings. Moving {child} places it inside {parent}."
    return 146, f"Move {child} into {parent}", desc, parts


def checkpoints(publications):
    # Keep in sync with olderCheckpoint in apps/cloud/src/pack-store.ts.
    count = int(publications)
    if not 1 <= count <= 32:
        raise ValueError("Choose 1 to 32 publications to keep the dots distinct.")
    kept = set()
    for n in range(1, count + 1):
        kept.add(n)
        kept.discard(n - 4 * ((n + 1) & ~n))
    parts = [text(240, 24, "Edit history"), text(240, 100, f"Checkpoints kept ({len(kept)} of {count})")]
    retired = []
    for n in range(1, count + 1):
        x = 240 if count == 1 else 14 + (n - 1) * 452 / (count - 1)
        parts.append(f'<circle cx="{x:g}" cy="48" r="4"/>')
        row = parts if n in kept else retired
        row.append(f'<circle cx="{x:g}" cy="124" r="4" fill="{BLUE}"/>')
    if retired:
        parts.extend(['<g class="wf-retire" opacity="0">', *("  " + c for c in retired), "</g>"])
    positions = ", ".join(map(str, sorted(kept)))
    noun = "checkpoint" if count == 1 else "checkpoints"
    desc = f"All edits remain. After publication {count} the relay retains {noun} {positions}."
    return 140, "Checkpoint spacing", desc, parts


# Function, minimum and maximum arguments, editable example labels.
EXAMPLES = {
    "box": (block, 2, 5, ["Notebook", "Ink", "Text", "PDF"]),
    "flow": (flow, 2, 4, ["Read R1", "Queue R2", "Send R2"]),
    "relay": (relay, 6, 6, ["Relay", "Tablet 1", "Browser", "Tablet 2", "T8", "B6"]),
    "tree": (tree, 2, 2, ["B", "A"]),
    "checkpoints": (checkpoints, 1, 1, ["24"]),
}


def slug(value):
    if not re.fullmatch(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*", value):
        raise argparse.ArgumentTypeError("Use a lowercase, hyphenated figure name without .svg")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="original", action="store_true", help="Use an existing SVG as the template")
    parser.add_argument("template", type=slug, help=", ".join(EXAMPLES) + " or a source name with --from")
    parser.add_argument("name", type=slug, help="New figure name and ID prefix")
    parser.add_argument("labels", nargs="*", help="Override all example labels in order")
    args = parser.parse_args()
    if args.original:
        path = FIGURES / f"{args.template}.svg"
        if not path.is_file() or args.labels:
            parser.error("--from expects an existing source name and a new name only")
        # Preserve authored paths, spacing, comments and text. Change only inline IDs and references.
        source = path.read_text(encoding="utf-8")
        pattern = r'''((?:id|aria-labelledby|aria-describedby|href)\s*=\s*["']#?)''' + args.template + '-'
        print(re.sub(pattern, lambda m: m[1] + args.name + "-", source), end="")
        return
    if args.template not in EXAMPLES:
        parser.error(f"Unknown template {args.template}. See --help")
    draw, minimum, maximum, defaults = EXAMPLES[args.template]
    labels = args.labels or defaults
    if not minimum <= len(labels) <= maximum or any(not s.strip() for s in labels):
        parser.error(f"Use {minimum} to {maximum} nonempty arguments, for example {defaults}")
    try:
        print(svg(args.name, *draw(*labels)))
    except ValueError as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()

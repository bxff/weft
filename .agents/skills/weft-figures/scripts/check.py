"""Validate named Weft diagrams or SVG files. With no arguments, check all sources and Markdown links."""

import argparse
import json
import math
import re
from pathlib import Path
from xml.etree import ElementTree as ET

CONTENT = Path(__file__).resolve().parents[4] / "apps/web/src/lib/docs/content"
FIGURES = CONTENT / "figures"
NS = "{http://www.w3.org/2000/svg}"
TAGS = {NS + tag for tag in "svg title desc defs g use path rect circle text".split()}


def inspect(path, seen):
    source = path.read_text(encoding="utf-8")
    if not source.lstrip().startswith("<svg") or "<!" in re.sub(r"<!--.*?-->", "", source, flags=re.S):
        raise ValueError("Expected an inline SVG without declarations")
    root = ET.fromstring(source)
    if root.tag != NS + "svg" or root.get("role") != "img":
        raise ValueError('Expected an SVG with role="img"')
    x, y, width, height = map(float, root.get("viewBox", "").split())
    if (not all(map(math.isfinite, (x, y, width, height))) or min(width, height) <= 0
            or width != float(root.get("width", "0")) or height != float(root.get("height", "0"))):
        raise ValueError("Use a positive viewBox with matching width and height")
    for tag, attr in (("title", "aria-labelledby"), ("desc", "aria-describedby")):
        elements = root.findall(NS + tag)
        if (len(elements) != 1 or not (elements[0].text or "").strip()
                or not elements[0].get("id") or elements[0].get("id") != root.get(attr)):
            raise ValueError(f"Provide one nonempty {tag} linked by {attr}")

    ids = set()
    uses = set()
    for element in root.iter():
        if element.tag not in TAGS:
            raise ValueError(f"Unsupported element {element.tag} in inline figure")
        for attr, value in element.items():
            if attr.lower().startswith("on") or attr == "style" or re.search(r"url\s*\(", value, re.I):
                raise ValueError(f"Unexpected inline attribute {attr}")
            if attr.endswith("href") and (element.tag != NS + "use" or attr != "href" or not value.startswith("#")):
                raise ValueError("Only local use references are supported")
        if "id" in element.attrib:
            key = element.get("id")
            if not key.startswith(path.stem + "-") or key in ids or key in seen:
                raise ValueError(f"Duplicate ID or missing {path.stem}- prefix on {key}")
            ids.add(key)
        if element.tag == NS + "use":
            uses.add(element.get("href", "")[1:])
        if element.tag == NS + "rect" and any(float(element.get(side, "0")) for side in ("rx", "ry")):
            raise ValueError("Weft boxes have square corners")
    if uses - ids:
        raise ValueError(f"Unresolved local references {sorted(uses - ids)}")
    seen.update(ids)
    return {"name": path.stem, "svg": source}


def check_links(names):
    total = 0
    for doc in CONTENT.rglob("*.md"):
        text = doc.read_text(encoding="utf-8")
        references = re.findall(r"!\[[^\]]*\]\((?:\.{1,2}/)?figures/([^)]*)\.svg\)", text)
        for name in references:
            if name not in names:
                raise ValueError(f"{doc.name} refers to missing figure {name}")
            if references.count(name) > 1:
                raise ValueError(f"{doc.name} inlines {name} twice, duplicating IDs")
        total += len(references)
    return total


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", nargs="*", help="Source names such as relay, or paths ending in .svg")
    parser.add_argument("--json", action="store_true", help="Emit validated sources for preview.mjs")
    args = parser.parse_args()
    paths = [Path(s) if s.endswith(".svg") else FIGURES / f"{s}.svg" for s in args.sources]
    seen = set()
    figures = []
    for path in paths or sorted(FIGURES.glob("*.svg")):
        try:
            figures.append(inspect(path, seen))
        except (ValueError, OSError, ET.ParseError) as error:
            parser.error(f"{path.name} — {error}")
    if not figures:
        parser.error("No diagrams found")
    try:
        links = "" if paths else f", {check_links({f['name'] for f in figures})} Markdown references"
    except ValueError as error:
        parser.error(str(error))
    if args.json:
        print(json.dumps(figures))
    else:
        print(f"Validated {len(figures)} diagrams, {len(seen)} IDs{links}")


if __name__ == "__main__":
    main()

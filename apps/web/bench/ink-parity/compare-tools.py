"""Optional independent rebuild of the rmc and librm_lines examples."""
import argparse
import ctypes as c
import io
import json
import os
from pathlib import Path
from xml.etree import ElementTree

from PIL import Image, ImageChops

ROOT = Path(__file__).resolve().parent
SIZE = (1632, 2154)
ORIGIN = (822, -6)


def svg_render(source):
    from cairosvg import svg2png
    from rmc.exporters.svg import SCALE, tree_to_svg
    from rmscene import read_tree

    svg = io.StringIO()
    with source.open("rb") as stream:
        tree_to_svg(read_tree(stream), svg)
    elem = ElementTree.fromstring(svg.getvalue())
    elem.set("width", str(SIZE[0]))
    elem.set("height", str(SIZE[1]))
    viewport = (-ORIGIN[0], -ORIGIN[1], *SIZE)
    elem.set("viewBox", " ".join(str(v * SCALE) for v in viewport))
    data = svg2png(bytestring=ElementTree.tostring(elem), background_color="white")
    return Image.open(io.BytesIO(data)).convert("RGB")


def native_render(source, lib, viewport=SIZE, origin=ORIGIN):
    def bind(name, args, result):
        call = getattr(lib, name)
        call.argtypes = args
        call.restype = result
        return call

    handle = c.c_char_p
    tree = bind("buildTree", [handle], handle)(os.fsencode(source))
    if not tree:
        raise ValueError(f"Could not read {source}")
    renderer = None
    try:
        info = bind("getSceneInfo", [handle], handle)(tree)
        size = json.loads(info or "{}").get("paperSize") or (1404, 1872)
        if size[0] % 2:
            raise ValueError("The native viewport needs integer coordinates")
        x, y = int(size[0] / 2) - origin[0], -origin[1]
        renderer = bind("makeRenderer", [handle, c.c_int, c.c_bool], handle)(tree, 0, False)
        if not renderer:
            raise ValueError(f"Could not open {source}")
        frame = bind("getFrame", [handle, c.POINTER(c.c_uint32), c.c_size_t] +
                     [c.c_int] * 6 + [c.c_bool], None)
        pixels = (c.c_uint32 * (viewport[0] * viewport[1]))()
        # Match get_frame(..., antialias=False) in the upstream interactive viewer.
        frame(renderer, pixels, c.sizeof(pixels), x, y, *viewport, *viewport, False)
        layer = Image.frombytes("RGBA", viewport, bytes(pixels))
        return Image.alpha_composite(Image.new("RGBA", viewport, "white"), layer).convert("RGB")
    finally:
        if renderer:
            bind("destroyRenderer", [handle], c.c_int)(renderer)
        bind("destroyTree", [handle], c.c_int)(tree)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library", type=Path, help="Use a native librm_lines build instead of rmc")
    parser.add_argument("--examples", type=Path, help="Directory of upstream drawing samples")
    parser.add_argument("--suite", type=Path, help="Render the complete stand-alone ink subset")
    parser.add_argument("--write", action="store_true", help="Regenerate only the unscored examples")
    args = parser.parse_args()
    if args.write and not args.examples:
        parser.error("--write only applies to --examples")
    if args.examples and not args.library:
        parser.error("--examples requires --library")
    lib = c.CDLL(str(args.library.resolve())) if args.library else None
    name = "librm_lines" if lib else "rmc"
    if args.examples:
        for case in json.loads((ROOT / "examples.json").read_text()):
            source = args.examples / case["file"]
            viewport = SIZE if case.get("tablet") else tuple(case["bounds"][2:])
            image = native_render(source, lib, viewport, case["origin"]).crop(case["bounds"])
            target = ROOT / "../../static/ink/pages" / (case["sample"] + "-librm_lines.png")
            if args.write:
                image.save(target)
            with Image.open(target) as expected:
                if image.size != expected.size or ImageChops.difference(image, expected).getbbox():
                    raise ValueError(f"{source}: librm_lines render differs")
            print(f"{source.name}: librm_lines verified")
        if args.suite:
            pages = json.loads((args.suite / "pages.json").read_text())
            for case in pages:
                source = args.examples / case["file"]
                image = native_render(source, lib, tuple(case["bounds"][2:]), case["origin"])
                image.save(args.suite / (case["sample"] + "-librm_lines.png"))
            print(f"Rendered {len(pages)} ink-only pairs in {args.suite}")
        raise SystemExit(0)
    failures = 0
    for case in json.loads((ROOT / "cases.json").read_text()):
        source = ROOT / "inputs" / (case["input"] + ".rm")
        output = native_render(source, lib) if lib else svg_render(source)
        sample = case["sample"]
        expected = Image.open(ROOT / "../../static/ink/pages" / f"{sample}-{name}.png")
        delta = ImageChops.difference(output.crop(case["bounds"]), expected)
        changed = sum(rgb != (0, 0, 0) for rgb in delta.get_flattened_data())
        print(f"{sample}: {changed} pixels differ from the published {name} render")
        failures += changed
    raise SystemExit(int(failures != 0))

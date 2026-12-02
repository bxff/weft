#!/usr/bin/env python3
"""Build the open missing-glyph fonts and the device's scalar coverage index."""
import argparse
import hashlib
from copy import deepcopy
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
import regex
from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.ttLib.scaleUpem import scale_upem

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "apps/web"
DRAWING = WEB / "static/fonts/rm/NotoSans-Regular.ttf"
DRAWING_SHA256 = "a52fdd375fb885e6ac21471b34e26e5cb6e58f1fa944519bff08d4400605bfed"
OUT = WEB / "static/fonts/weft-missing"
UPM = 8192
SIZES = {
    32: {400: 583, 700: 554},
    36: {400: 583, 500: 567, 800: 539},
    46: {400: 538},
    64: {400: 538},
}


# Use the pinned Unicode 17 character properties (regex 2026.1.15); the
# platform Python Unicode database can predate marks recognized by the editor.
IS_MARK = regex.compile(r"\p{M}").fullmatch
MARK_SCALARS = {cp: "missing" for cp in range(0x110000)
                if IS_MARK(chr(cp))}


def save_face(name, glyph, width, ascent, descent, size=None):
    glyph = deepcopy(glyph)
    builder = FontBuilder(UPM, isTTF=True)
    builder.setupGlyphOrder([".notdef", "missing"])
    cmap = {0xFFFD: "missing"}
    if name.startswith("Weft Missing"):
        # Keep the authored combining scalar and its bidi class while painting a
        # missing glyph with a positive advance. The renderer chooses this face
        # only after querying the complete native scalar coverage.
        cmap.update(MARK_SCALARS)
    builder.setupCharacterMap(cmap)
    builder.setupGlyf({".notdef": TTGlyphPen(None).glyph(), "missing": glyph})
    builder.setupHorizontalMetrics({".notdef": (0, 0), "missing": (width, glyph.xMin)})
    builder.setupHorizontalHeader(ascent=ascent, descent=-descent)
    builder.setupNameTable({
        "familyName": name,
        "styleName": "Regular",
        "uniqueFontIdentifier": name + " 1.0",
        "fullName": name,
        "psName": name.replace(" ", ""),
    })
    builder.setupOS2(sTypoAscender=ascent, sTypoDescender=-descent,
                      usWinAscent=ascent, usWinDescent=descent)
    builder.setupPost()
    if name.startswith("Weft Missing"):
        addOpenTypeFeaturesFromString(builder.font, "table GDEF { GlyphClassDef [missing], , , ; } GDEF;")
    if size is not None:
        # This face is used only at its native pixel size. Encode the pen in
        # exact 1/64 units to avoid a second rounding in the browser.
        scale_upem(builder.font, size * 64)
        _, bearing = builder.font["hmtx"]["missing"]
        builder.font["hmtx"]["missing"] = width, bearing
    builder.font["head"].created = 3786912000
    builder.font["head"].modified = 3786912000
    builder.font.recalcTimestamp = False
    builder.font.flavor = "woff2"
    fname = name.replace(" ", "") + ".woff2"
    builder.save(OUT / fname)
    return f"""@font-face {{
    font-family: '{name}';
    src: url('/fonts/weft-missing/{fname}') format('woff2');
    font-display: block;
}}
"""


def compact_ranges(points):
    ranges = []
    for point in sorted(points):
        if ranges and point == ranges[-1] + 1:
            ranges[-1] = point
        else:
            ranges.extend((point, point))
    return ranges


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--stock-noto", required=True, type=Path)
    parser.add_argument("--stock-primary", required=True, type=Path)
    args = parser.parse_args()
    noto = sorted(args.stock_noto.glob("*.ttf"))
    primary = sorted(args.stock_primary.glob("reMarkable*.ttf"))
    if len(noto) != 10 or len(primary) != 14:
        parser.error("Select the ten stock Noto files and fourteen stock primary font inputs.")
    if hashlib.sha256(DRAWING.read_bytes()).hexdigest() != DRAWING_SHA256:
        raise ValueError("Unexpected open Noto Sans replacement outline.")
    OUT.mkdir(parents=True, exist_ok=True)
    rules = []
    with TTFont(DRAWING) as source:
        pen = TTGlyphPen(None)
        glyph_set = source.getGlyphSet()
        scale = UPM / source["head"].unitsPerEm
        glyph_set[".notdef"].draw(TransformPen(pen, (scale, 0, 0, scale, 0, 0)))
        missing = pen.glyph()
    for size, faces in SIZES.items():
        for weight, per_em in faces.items():
            advance = per_em * size * 64 // 1000
            rules.append(save_face(f"Weft Missing {size} {weight}", missing, advance,
                                  round(UPM * .925), round(UPM * .255), size))
    # An original square outline for the em-sized Qt box engine.
    pen = TTGlyphPen(None)
    outside = ((256, 512), (256, 7936), (7424, 7936), (7424, 512))
    inside = ((512, 768), (7168, 768), (7168, 7680), (512, 7680))
    for contour in (outside, inside):
        pen.moveTo(contour[0])
        for point in contour[1:]:
            pen.lineTo(point)
        pen.closePath()
    rules.append(save_face("Weft Script Box", pen.glyph(), UPM, UPM, 0))
    code = WEB / "src/lib/tldraw"
    (code / "device-missing-faces.css").write_text("/* Generated by scripts/generate-device-missing-glyphs.py. */\n" +
                                                 "".join(rules))
    coverage = set()
    # The pinned open emoji face and the native Qt resource have identical cmaps.
    for path in (*noto, *primary, WEB / "static/fonts/rm/NotoEmoji.woff2"):
        with TTFont(path, lazy=True) as font:
            coverage.update(font.getBestCmap())
    ranges = compact_ranges(coverage)
    lines = ["    " + ", ".join(f"0x{cp:x}" for cp in ranges[i:i + 16]) + ","
             for i in range(0, len(ranges), 16)]
    widths = "{\n" + "".join(f"    {size}: {faces},\n" for size, faces in SIZES.items()) + "}"
    (code / "native-font-coverage.ts").write_text(
        "// Generated by scripts/generate-device-missing-glyphs.py. Interval endpoints are inclusive.\n"
        f"export const MISSING_ADVANCE_PER_THOUSAND: Record<number, Record<number, number>> = {widths}\n"
        "export const NATIVE_CMAP_RANGES = [\n" + "\n".join(lines) + "\n]\n")

if __name__ == "__main__":
    main()

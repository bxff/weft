#!/usr/bin/env python3
"""Build native-size fallback faces from the pinned OFL Noto Sans source."""
import argparse
import ast
from collections import defaultdict
from copy import deepcopy
from hashlib import sha1
import json
from pathlib import Path

import regex

from fontTools import subset, unicodedata
from fontTools.otlLib import builder
from fontTools.ttLib import TTCollection, TTFont
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = Path(__file__).resolve().parents[1]
FONT_DIR = ROOT / "apps/web/static/fonts/weft-fallback"
LIB_DIR = ROOT / "apps/web/src/lib/tldraw"
WEIGHTS = (300, 400, 500, 700, 800)
SIZES = {32: (400, 700), 36: (500, 800), 46: (400, 700), 64: (300, 400, 700)}
BLOBS = {
    "Fallback": "9530d84d564033577d4e985b703e5df42e1884ca",
    "Inherited": "1a1271465bac9443215a7900d49dcbd6c943ab47",
    "Devanagari": "1a1271465bac9443215a7900d49dcbd6c943ab47",
    "Arabic": "85dd0aeadeeff171157f55de898ab4c70f56b656",
    "Hebrew": "5f5ba19a866909218ad1fadad41e0595a9d765df",
    "Mono": "07ecc66508b893f34f09d20951039ac9c136f3b5",
    "ThaiLooped": "c19035bafa8d8124e38c78614cc35b69d03e24ff",
    "LaoLooped": "966e967abf600d53e26f3aafbe98ebfd6f98907e",
}


def native_ticks(design_units, em, units_per_em):
    scale = (em * 64 * 65536 + units_per_em // 2) // units_per_em
    return ((design_units * scale + 32) // 64) // 1024


def missing_indic_marks():
    # This is the same generated native cmap index used by hasNativeGlyph().
    coverage = (LIB_DIR / "native-font-coverage.ts").read_text().split("export const NATIVE_CMAP_RANGES = ", 1)[1]
    endpoints = ast.literal_eval(coverage)
    supported = {cp for lo, hi in zip(endpoints[::2], endpoints[1::2], strict=True) for cp in range(lo, hi + 1)}
    # Match DEVANAGARI_ITEM in text-metrics.ts, preserving ignorable selectors.
    mark = regex.compile(r"(?!\p{Default_Ignorable_Code_Point})(?=\p{M})"
                         r"[\p{Script_Extensions=Devanagari}\p{Script=Common}\p{Script=Inherited}]").fullmatch
    return [cp for cp in range(0x110000) if cp not in supported and mark(chr(cp))]


def add_missing_glyph(font, marks):
    # Qt keeps its selected Noto face for a missing mark in an Indic item.
    # Give Chromium real cmap coverage so its platform fallback cannot replace
    # the whole grapheme. Both paint and measurement use the open .notdef.
    glyph = "weftMissingMeasure"
    font.setGlyphOrder([*font.getGlyphOrder(), glyph])
    font["glyf"][glyph] = deepcopy(font["glyf"][".notdef"])
    font["hmtx"][glyph] = font["hmtx"][".notdef"]
    font["GDEF"].table.GlyphClassDef.classDefs[glyph] = 1  # keep its positive advance
    for table in font["cmap"].tables:
        if table.isUnicode() and table.format in (4, 12):
            for cp in (*marks, 0x10FFFD):
                if table.format == 12 or cp <= 0xFFFF:
                    assert cp not in table.cmap
                    table.cmap[cp] = glyph


def preserve_wide_outlines(font):
    # XL's 4096-unit grid puts U+FDFD beyond TrueType's signed xMax.
    # Re-base that outline and put its original origin back with GPOS.
    shifts = {}
    for name in font.getGlyphOrder():
        glyph = font["glyf"][name]
        if getattr(glyph, "xMax", 0) <= 32767:
            continue
        assert not glyph.isComposite()
        shift = (glyph.xMax + glyph.xMin) // 2
        assert 0 < shift < 32768 and glyph.xMin - shift >= -32768
        glyph.coordinates.translate((-shift, 0))
        glyph.recalcBounds(font["glyf"])
        width, bearing = font["hmtx"][name]
        # Some shapers sign-extend nominal advance widths above 32767.
        # Keep the advance's residual in the same positioning adjustment.
        assert 0 < width - shift < 32768
        font["hmtx"][name] = width - shift, bearing - shift
        shifts[name] = builder.buildValue({"XPlacement": shift, "XAdvance": shift})
    if shifts:
        gpos = font["GPOS"].table
        index = len(gpos.LookupList.Lookup)
        lookup = builder.buildLookup(builder.buildSinglePos(shifts, font.getReverseGlyphMap()))
        gpos.LookupList.Lookup.append(lookup)
        gpos.LookupList.LookupCount += 1
        for record in gpos.FeatureList.FeatureRecord:
            if record.FeatureTag == "kern":
                record.Feature.LookupListIndex.append(index)
                record.Feature.LookupCount += 1


def css_face(family, em, weight, name, style):
    return f"""@font-face {{
    font-family: 'Weft {family} {em}';
    font-style: {style};
    font-weight: {weight};
    font-display: block;
    src: url('/fonts/weft-fallback/{name}.woff2') format('woff2');
}}"""


# These slots follow the public font order in the bundled shaping collection.
SCRIPT_FACES = {"Arabic": ("Arab", 2), "Hebrew": ("Hebr", 3), "ThaiLooped": ("Thai", 7), "LaoLooped": ("Laoo", 8)}


def script_repertoire(family, source):
    script, slot = SCRIPT_FACES[family]
    with TTCollection(FONT_DIR.parent / "weft-shaping/WeftShaping.ttc") as collection:
        other_coverage = set().union(*(f.getBestCmap() for i, f in enumerate(collection.fonts) if i != slot))
    # Script and Script_Extensions both mark some visible native characters
    # as Common. Retain those for which this source is the only drawing face.
    return {c for c in source if script in unicodedata.script_extension(chr(c)) or c not in other_coverage}


def build(source, family, base_source=None):
    data = source.read_bytes()
    if sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != BLOBS[family]:
        raise ValueError("Unexpected source: use the Noto Sans revision specified in the provenance notice.")
    excluded = set()
    if family in ("Devanagari", "Inherited", "Mono"):
        if base_source is None:
            raise ValueError("Specify the pinned generic Noto Sans with --base-source.")
        base_data = base_source.read_bytes()
        if sha1(f"blob {len(base_data)}\0".encode() + base_data).hexdigest() != BLOBS["Fallback"]:
            raise ValueError("Unexpected generic Noto Sans source.")
        with TTFont(base_source) as primary:
            excluded = set(primary.getBestCmap())
    FONT_DIR.mkdir(parents=True, exist_ok=True)
    design_widths = defaultdict(dict)
    css = []
    repertoire = None
    if family in SCRIPT_FACES:
        with TTFont(source) as original:
            repertoire = script_repertoire(family, original.getBestCmap())
    missing = missing_indic_marks() if family == "Fallback" else []
    for weight in WEIGHTS:
        print(f"Instancing weight {weight}", flush=True)
        variable = TTFont(source, recalcTimestamp=False)
        script_positioning = family != "Mono"
        font = variable if script_positioning else instantiateVariableFont(variable, {"wght": weight, "wdth": 100})
        options = subset.Options()
        options.hinting = False
        # Qt uses the open variable .notdef for missing marks in Indic items.
        # Keeping the outline also keeps its variable phantom-point advance.
        options.notdef_outline = family == "Fallback"
        options.layout_features = ["*"]
        options.name_IDs = ["*"]
        glyphs = subset.Subsetter(options=options)
        cmap = font.getBestCmap().keys()
        if family in ("Devanagari", "Inherited", "Mono"):
            cmap = set(cmap) - excluded
            if family == "Devanagari":
                # HarfBuzz uses this during broken Indic syllable shaping.
                cmap.add(0x25CC)
            elif family == "Inherited":
                cmap = {c for c in cmap if unicodedata.category(chr(c)).startswith("M")}
        elif repertoire is not None:
            cmap = list(repertoire)
            if family in ("Arabic", "Hebrew"):
                # HarfBuzz uses the space glyph for default-ignorable characters.
                cmap.append(0x20)
        glyphs.populate(unicodes=cmap)
        glyphs.subset(font)
        positioning = None
        if script_positioning:
            from open_fallback_positions import OpenFallbackPositioning

            positioning = OpenFallbackPositioning(variable, weight)
            font = instantiateVariableFont(variable, {"wght": weight, "wdth": 100})
        variable.close()
        upm = font["head"].unitsPerEm
        assert upm == 1000
        widths = {g: w for g, (w, _) in font["hmtx"].metrics.items()}
        if positioning:
            widths = positioning.outline_widths(weight)
        for codepoint, glyph in font.getBestCmap().items():
            if family == "Inherited" and font["GDEF"].table.GlyphClassDef.classDefs.get(glyph) == 3:
                widths[glyph] = 0
            if codepoint not in excluded:
                design_widths[chr(codepoint)][weight] = widths[glyph]
        for em, weights in SIZES.items():
            if weight not in weights:
                continue
            sized = deepcopy(font)
            scale_upem(sized, em * 64)
            for glyph, width in widths.items():
                _, bearing = sized["hmtx"][glyph]
                sized["hmtx"][glyph] = native_ticks(width, em, upm), bearing
            if positioning:
                positioning.compile(sized, compact_marks=family not in ("ThaiLooped", "LaoLooped"))
            preserve_wide_outlines(sized)
            name = f"Weft{family}-{em}-{weight}"
            for record in sized["name"].names:
                if record.nameID in (1, 3, 4, 6, 16):
                    record.string = name.encode(record.getEncoding())
            if family == "Fallback":
                add_missing_glyph(sized, missing)
            sized.flavor = "woff2"
            sized.save(FONT_DIR / (name + ".woff2"))
            css.append(css_face(family, em, weight, name, "normal"))
            if em == 64 and weight == 300 and family in ("Fallback", "Devanagari"):
                alias = "Indic" if family == "Fallback" else "Indic secondary"
                css.append(css_face(alias, em, 400, name, "normal"))
            # The fallback is upright. Register the primary's requested
            # italic weight against the actual matching upright instance.
            if em != 64 or weight != 400:
                italic_weight = 400 if weight in (300, 500) else weight
                css.append(css_face(family, em, italic_weight, name, "italic"))
            print(name, flush=True)

    css_file = "open-" + family.lower() + "-faces.css"
    (LIB_DIR / css_file).write_text(
        "/* Generated by scripts/generate-open-fallback.py. */\n" + "\n\n".join(css) + "\n"
    )
    if family in ("Arabic", "Hebrew"):
        return
    widths_by_value = defaultdict(list)
    for c, values in sorted(design_widths.items()):
        widths_by_value[tuple(values[w] for w in WEIGHTS)].append(c)
    rows = [[*widths, "".join(chars)] for widths, chars in sorted(widths_by_value.items())]
    header = "// Generated by scripts/generate-open-fallback.py.\n"
    constant = family.upper() + "_GROUPS"
    table = "export const " + constant + ": [number, number, number, number, number, string][] = "
    (LIB_DIR / ("open-" + family.lower() + "-widths.ts")).write_text(
        header + table + json.dumps(rows, ensure_ascii=True, separators=(",", ":")) + "\n"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Google Fonts ofl/notosans/NotoSans[wdth,wght].ttf")
    parser.add_argument("--family", choices=BLOBS, default="Fallback")
    parser.add_argument("--base-source", type=Path, help="Pinned generic Noto Sans for secondary Devanagari coverage")
    args = parser.parse_args()
    build(args.source, args.family, args.base_source)

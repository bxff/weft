#!/usr/bin/env python3
"""Regenerate the layout advances from Weft's bundled, OFL-licensed Noto faces."""
from collections import defaultdict
from pathlib import Path
import json
from fontTools.ttLib import TTCollection, TTFont
from open_shaping_sources import SHAPING_FACE_ORDER

root = Path(__file__).resolve().parents[1]
fonts = root / "apps/web/static/fonts/rm"
target = root / "apps/web/src/lib/tldraw/noto-font-advances.ts"
faces = {
    "sansRegular": "NotoSans-Regular",
    "sansBold": "NotoSans-Bold",
    "sansItalic": "NotoSans-Italic",
    "serifSmall": "NotoSerif-Regular",
    "serifSmallBold": "NotoSerif-Bold",
}
def pair_kerning(font, cmap, sequence_glyphs):
    glyphs = defaultdict(list)
    for code, glyph in cmap.items():
        glyphs[glyph].append(chr(code))
    for sequence, glyph in sequence_glyphs.items():
        glyphs[glyph].append(sequence)
    gpos = font["GPOS"].table
    indices = sorted({
        i for feature in gpos.FeatureList.FeatureRecord if feature.FeatureTag == "kern"
        for i in feature.Feature.LookupListIndex
    })
    pairs = {}
    for index in indices:
        matched = set()
        for entry in gpos.LookupList.Lookup[index].SubTable:
            pair_table = getattr(entry, "ExtSubTable", entry)
            # The pinned Noto faces use explicit first-glyph x advances.
            assert (pair_table.Format, pair_table.ValueFormat1, pair_table.ValueFormat2) == (1, 4, 0)
            for left, group in zip(pair_table.Coverage.glyphs, pair_table.PairSet, strict=True):
                for pair in group.PairValueRecord:
                    for a in glyphs[left]:
                        for b in glyphs[pair.SecondGlyph]:
                            key = (a, b)
                            if key in matched:
                                continue
                            matched.add(key)
                            if pair.Value1.XAdvance:
                                pairs[key] = pairs.get(key, 0) + pair.Value1.XAdvance
    # Accented glyphs often have identical pair adjustments. Share their
    # rows and columns without changing any value from the source font.
    left_rows = defaultdict(dict)
    for (a, b), value in sorted(pairs.items()):
        if value:
            left_rows[a][b] = value
    left_classes = {}
    rows = {}
    for char, right in left_rows.items():
        signature = tuple(right.items())
        left_classes[char] = rows.setdefault(signature, len(rows))
    right_columns = defaultdict(dict)
    for signature, row in rows.items():
        for char, value in signature:
            right_columns[char][row] = value
    right_classes = {}
    columns = {}
    for char, left in sorted(right_columns.items()):
        signature = tuple(left.items())
        right_classes[char] = columns.setdefault(signature, len(columns))
    adjustments = [{} for _ in rows]
    for signature, column in columns.items():
        for row, value in signature:
            adjustments[row][column] = value
    return dict(unitsPerEm=font["head"].unitsPerEm, left=left_classes,
                right=right_classes, adjustments=adjustments)



def standard_ligatures(font, cmap):
    gsub = font["GSUB"].table
    chars = {glyph: chr(code) for code, glyph in cmap.items()}
    indices = sorted({
        i for feature in gsub.FeatureList.FeatureRecord if feature.FeatureTag == "liga"
        for i in feature.Feature.LookupListIndex
    })
    ligatures = {}
    for index in indices:
        for entry in gsub.LookupList.Lookup[index].SubTable:
            table = getattr(entry, "ExtSubTable", entry)
            for head, values in getattr(table, "ligatures", {}).items():
                for value in values:
                    sequence = [head, *value.Component]
                    if all(glyph in chars for glyph in sequence):
                        ligatures["".join(chars[glyph] for glyph in sequence)] = value.LigGlyph
    return ligatures


def fraction_forms(font, cmap):
    """Expose the retained open digit forms as internal layout keys."""
    gsub = font["GSUB"].table
    forms = {}
    for tag in ("numr", "dnom"):
        indices = {
            i for feature in gsub.FeatureList.FeatureRecord if feature.FeatureTag == tag
            for i in feature.Feature.LookupListIndex
        }
        if not indices:
            continue
        forms.update({f"{c}.{tag}": cmap[ord(c)] for c in "0123456789"})
        for index in sorted(indices):
            for entry in gsub.LookupList.Lookup[index].SubTable:
                table = getattr(entry, "ExtSubTable", entry)
                for key, name in forms.items():
                    if key.endswith(tag):
                        forms[key] = table.mapping.get(name, name)
    return forms


data = {}
kerning = {}
ligatures = {}
face_files = {key: fonts / f"{stem}.ttf" for key, stem in faces.items()}
sized_fonts = fonts.parent / "weft-text"
for key, face in json.loads((sized_fonts / "faces.json").read_text()).items():
    face_files[key] = sized_fonts / (face["name"] + ".woff2")
for key, file in face_files.items():
    with TTFont(file) as font:
        upm = font["head"].unitsPerEm
        hmtx = font["hmtx"].metrics
        cmap = font.getBestCmap()
        sequences = standard_ligatures(font, cmap)
        fractions = fraction_forms(font, cmap) if file.suffix == ".woff2" else {}
        kerning[key] = pair_kerning(font, cmap, sequences | fractions)
        ligatures[key] = {seq: seq for seq in sequences}
        data[key] = {
            chr(code): hmtx[glyph][0] / upm
            for code, glyph in sorted(cmap.items())
        }
        data[key].update({seq: hmtx[glyph][0] / upm for seq, glyph in (sequences | fractions).items()})
data["sansMedium"] = data["sansRegular"]


def extents(font):
    upm = font["head"].unitsPerEm
    return {"ascent": font["hhea"].ascent / upm, "descent": -font["hhea"].descent / upm}


with TTCollection(fonts.parent / "weft-shaping/WeftShaping.ttc") as collection:
    vertical = {role: extents(collection.fonts[SHAPING_FACE_ORDER.index(role)]) for role in ("Arabic", "Hebrew")}
japanese_face = fonts / "NotoSansJP.woff2"
for role, filename in (("Japanese", japanese_face), ("IPA", fonts / "NotoSans-Regular.ttf")):
    with TTFont(filename) as font:
        vertical[role] = extents(font)

# Store script fallback widths by value. Characters present in the primary
# faces resolve there before fallback. The remaining widths are invariant
# across the weight axis in the pinned Japanese subset.
japanese = defaultdict(str)
with TTFont(japanese_face) as font:
    cmap = font.getBestCmap()
    weights = [font.getGlyphSet(location={"wght": weight}) for weight in (400, 500, 700)]
    for code, glyph in sorted(cmap.items()):
        char = chr(code)
        if all(char in data[key] for key in face_files if face_files[key].suffix == ".woff2"):
            continue
        widths = {face[glyph].width for face in weights}
        assert len(widths) == 1
        japanese[widths.pop()] += char
    japanese_upm = font["head"].unitsPerEm


def japanese_advances(width):
    # FreeType scales design advances with a 16.16 size multiplier. Qt uses
    # the high 26.6 bits of linearHoriAdvance for layout in design metrics.
    advances = {}
    for em in (32, 36, 46, 64):
        scale = (em * 64 * 65536 + japanese_upm // 2) // japanese_upm
        linear = (width * scale + 32) // 64
        advances[em] = (linear // 1024) / 64
    return advances


target.write_text(
    "// Generated by scripts/generate-noto-advances.py from the bundled display fonts (see their provenance notices).\n"
    "export const OPEN_FONT_ADVANCES: Record<string, Record<string, number>> = "
    + json.dumps(data, ensure_ascii=True, separators=(",", ":"))
    + "\nexport const OPEN_FONT_KERNING: Record<string, { unitsPerEm: number; left: Record<string, number>; "
      "right: Record<string, number>; adjustments: Record<number, number>[] }> = "
    + json.dumps(kerning, ensure_ascii=True, separators=(",", ":"))
    + "\nexport const OPEN_FONT_LIGATURES: Record<string, Record<string, string>> = "
    + json.dumps(ligatures, ensure_ascii=True, separators=(",", ":"))
    + "\nexport const JAPANESE_ADVANCE_GROUPS: [number, Record<number, number>, string][] = "
    + json.dumps([(width / japanese_upm, japanese_advances(width), chars) for width, chars in sorted(japanese.items())], ensure_ascii=False, separators=(",", ":"))
    + "\nexport const OPEN_SCRIPT_EXTENTS = "
    + json.dumps(vertical, separators=(",", ":"))
    + " as const\n",
    encoding="utf-8",
)

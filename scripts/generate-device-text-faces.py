"""Generate display faces from open outlines and a separately supplied spacing reference."""

import copy
import unicodedata
from tempfile import TemporaryDirectory
from pathlib import Path
import argparse, hashlib, json, math
from fontTools import subset
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.ttLib import TTFont
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.ttLib.tables._g_l_y_f import USE_MY_METRICS
import uharfbuzz as hb

# The four native sizes in ink units. Medium headings have a distinct medium face.
styles = [
    (32, "sansRegular", "NotoSans-Regular", "Sans-Regular", 400, "normal"),
    (32, "sansBold", "NotoSans-Bold", "Sans-Bold", 700, "normal"),
    (32, "sansItalic", "NotoSans-Italic", "Sans-RegularItalic", 400, "italic"),
    (32, "sansBoldItalic", "NotoSans-BoldItalic", "Sans-BoldItalic", 700, "italic"),
    (36, "sansMedium", "NotoSans-Regular", "Sans-Medium", 500, "normal"),
    (36, "sansExtraBold", "NotoSans-Bold", "Sans-ExtraBold", 800, "normal"),
    (36, "sansItalic", "NotoSans-Italic", "Sans-RegularItalic", 400, "italic"),
    (36, "sansExtraBoldItalic", "NotoSans-BoldItalic", "Sans-ExtraBoldItalic", 800, "italic"),
    *[
        (em, key, draw, ref, weight, slant)
        for em in (46, 64)
        for key, draw, ref, weight, slant in [
            ("serifSmall", "NotoSerif-Regular", "SerifSmall-Regular", 400, "normal"),
            ("serifSmallBold", "NotoSerif-Bold", "SerifSmall-Bold", 700, "normal"),
            ("serifSmallItalic", "NotoSerif-Regular", "SerifSmall-RegularItalic", 400, "italic"),
            ("serifSmallBoldItalic", "NotoSerif-Bold", "SerifSmall-BoldItalic", 700, "italic"),
        ]
    ],
]


# Immutable drawing inputs from the OFL directories in google/fonts.
GOOGLE_FONTS_REVISION = "5026800714d07231937d92eb4cceabf06e05d74e"
DRAWING_HASHES = {
    "ofl/notosans/NotoSans[wdth,wght].ttf": "bfb7bb691513f12e734dc346c03a03f784912432d7e3fa8e56efcf906fe86b3d",
    "ofl/notosans/NotoSans-Italic[wdth,wght].ttf": "58e6e0ebd1931b29a365aa2d3e2ee9a9e831a3af7cf3ad1462d4e72154f0b291",
    "ofl/notoserifdisplay/NotoSerifDisplay[wdth,wght].ttf": "4b661adcf6a5d38bf5befdc4d976e8a7238a4aeb57e62c1c1a67775380a09df9",
    "ofl/notoserifdisplay/NotoSerifDisplay-Italic[wdth,wght].ttf": "daad4d314708839a5c343f26e75467edf6c05a3a726502c98974dd3e240e6516",
}


ROBOTO_SERIF = "ofl/robotoserif/RobotoSerif[GRAD,opsz,wdth,wght].ttf"
ROBOTO_SERIF_ITALIC = "ofl/robotoserif/RobotoSerif-Italic[GRAD,opsz,wdth,wght].ttf"
FRAUNCES_ITALIC = "ofl/fraunces/Fraunces-Italic[SOFT,WONK,opsz,wght].ttf"
PLEX_SERIF_ITALIC = "ofl/ibmplexserif/IBMPlexSerif-Italic.ttf"
PLEX_SERIF_SEMIBOLD_ITALIC = "ofl/ibmplexserif/IBMPlexSerif-SemiBoldItalic.ttf"
ANDADA_PRO_ITALIC = "ofl/andadapro/AndadaPro-Italic[wght].ttf"
BITTER_ITALIC = "ofl/bitter/Bitter-Italic[wght].ttf"
OLD_STANDARD_BOLD = "ofl/oldstandardtt/OldStandard-Bold.ttf"
PLAYFAIR_ITALIC = "ofl/playfair/Playfair-Italic[opsz,wdth,wght].ttf"
ZILLA_SLAB_BOLD_ITALIC = "ofl/zillaslab/ZillaSlab-BoldItalic.ttf"
NOTO_SANS = "ofl/notosans/NotoSans[wdth,wght].ttf"
ALTERNATE_DRAWING_HASHES = {
    NOTO_SANS: DRAWING_HASHES[NOTO_SANS],
    PLAYFAIR_ITALIC: "ae0d7a72a93804925040c277b4cd7e0607f48bb68dbbce70e3da6b5949f911ca",
    ZILLA_SLAB_BOLD_ITALIC: "7951036c92de71e3c88ea01abe031d5bdaddf4639022a3e1cb92322f2e88d2cf",
    PLEX_SERIF_SEMIBOLD_ITALIC: "15f4e3974b83b2459a6a1b252caa356a9a11316deeba45adbc89b46fb4aab820",
    ANDADA_PRO_ITALIC: "8544abeadeeda80d70201f444621678ede1aeb140a96d26cd7113bda771ef831",
    BITTER_ITALIC: "5e6e0af503171c9d7b4be7a22c16f474d7a638cf83a80051d825bcc58d664bc3",
    OLD_STANDARD_BOLD: "7d831e9d799ad23ee98e889381a9db2a283b2dac7f228dd5c06071decb9c54db",
    ROBOTO_SERIF: "351ced75f3851806aa6d846b669361521eb1925cfc530396df9c1a1b77061ddb",
    ROBOTO_SERIF_ITALIC: "695ffbe6bfd0893a8de90b1ea13632e7e838bc7427b818584e1daf82b36b99de",
    FRAUNCES_ITALIC: "b24448c43702fac4ee856781d461a0dfba8d8e594b6e8e190234b75fed2c0e01",
    PLEX_SERIF_ITALIC: "4b75b38be4673527231f49c48818d090c913d5042dd5c747b525bf6185d29ecb",
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def symbol_semantics(reference):
    """Read explicit missing-glyph aliases and the superior register mark's vertical metrics."""
    missing = set()
    accents = {}
    cmap = reference.getBestCmap()
    scalar = {glyph: code for code, glyph in cmap.items()}
    upm = reference["head"].unitsPerEm
    glyf = reference["glyf"]
    for code, name in cmap.items():
        glyph = glyf[name]
        if glyph.isComposite() and len(glyph.components) == 1:
            source, transform = glyph.components[0].getComponentInfo()
            if source == ".notdef" and transform == (1, 0, 0, 1, 0, 0):
                missing.add(code)
            mark = scalar.get(source)
            if (mark is not None and unicodedata.combining(chr(mark))
                    and not unicodedata.combining(chr(code))
                    and transform[:4] == (1, 0, 0, 1)):
                # Preserve which accent drawing is used and the optical
                # center's offset inside the native spacing character.
                width = reference["hmtx"][name][0]
                center = (glyph.xMin + glyph.xMax - width) / (2 * upm)
                accents[code] = (mark, center, transform[5] / upm)
    registered = glyf[cmap[0xAE]]
    return missing, (registered.yMin / upm, registered.yMax / upm), accents


def map_drawing(font, code, name):
    for table in font["cmap"].tables:
        if table.isUnicode() and table.format in (4, 12):
            table.cmap[code] = name


def superior_registered(font, bounds):
    # A registered mark may sit on the baseline or in the superior position.
    # Match the explicit vertical bounds while preserving the open mark's
    # proportions. The independent spacing profile supplies its advance.
    upm = font["head"].unitsPerEm
    source = font.getBestCmap()[0xAE]
    original = font["glyf"][source]
    low, high = bounds
    scale = (high - low) * upm / (original.yMax - original.yMin)
    y = round(low * upm - original.yMin * scale)
    glyphs = font.getGlyphSet()
    drawing = DecomposingRecordingPen(glyphs)
    glyphs[source].draw(drawing)
    pen = TTGlyphPen(None)
    drawing.replay(TransformPen(pen, (scale, 0, 0, scale, 0, y)))
    name = "weftSuperiorRegistered"
    font["glyf"][name] = pen.glyph()
    font["hmtx"][name] = tuple(round(x * scale) for x in font["hmtx"][source])
    map_drawing(font, 0xAE, name)
    return {"unicode": "U+00AE", "uniform_scale": scale, "vertical_shift_em": y / upm}


def spacing_accent(font, code, mark, center, vertical):
    # The calibrated advance centers this zero-advance open drawing in its
    # cell. It remains a spacing character, with no combining GPOS behavior.
    original = font.getBestCmap()[mark]
    glyph = font["glyf"][original]
    upm = font["head"].unitsPerEm
    x = round(center * upm - (glyph.xMin + glyph.xMax) / 2)
    pen = TTGlyphPen(font.getGlyphSet())
    pen.addComponent(original, (1, 0, 0, 1, x, round(vertical * upm)))
    name = f"weftSpacingAccent{code:04X}"
    result = pen.glyph()
    font["glyf"][name] = result
    result.recalcBounds(font["glyf"])
    font["hmtx"][name] = (0, result.xMin)
    map_drawing(font, code, name)


def resolved_drawing(source_dir, supplement_path, weight, style, required_codes, target, semantics):
    missing, registered_bounds, accents = semantics
    serif = supplement_path.stem.startswith("NotoSerif")
    family = "NotoSerifDisplay" if serif else "NotoSans"
    slant = "-Italic" if style == "italic" else ""
    folder = "ofl/" + family.lower()
    source = f"{folder}/{family}{slant}[wdth,wght].ttf"
    source_path = source_dir / source
    if digest(source_path) != DRAWING_HASHES[source]:
        raise ValueError(f"Drawing source checksum mismatch: {source}")
    axes = {"wdth": 75, "wght": weight}
    with TTFont(source_path, recalcTimestamp=False) as font, TTFont(supplement_path) as supplement:
        # Subset before instancing. Retain open layout for resolving natural
        # ligatures; compile_font will select the features the device uses.
        options = subset.Options()
        options.layout_features = ["*"]
        options.name_IDs = ["*"]
        options.hinting = False
        options.notdef_outline = True
        subs = subset.Subsetter(options=options)
        subs.populate(unicodes=required_codes | {0xFFFD})
        subs.subset(font)
        instantiateVariableFont(font, axes, inplace=True)
        cmap = font.getBestCmap()
        extra = supplement.getBestCmap()
        symbols = sorted((required_codes - missing - cmap.keys()) & extra.keys())
        # The legacy Noto files include a handful of math signs and bullets
        # absent from the newer variable files. Preserve their whole drawings.
        glyphs = supplement.getGlyphSet()
        ratio = font["head"].unitsPerEm / supplement["head"].unitsPerEm
        for code in symbols:
            name = f"weftSymbol{code:04X}"
            original = extra[code]
            recording = DecomposingRecordingPen(glyphs)
            glyphs[original].draw(recording)
            pen = TTGlyphPen(None)
            recording.replay(TransformPen(pen, (ratio, 0, 0, ratio, 0, 0)))
            font["glyf"][name] = pen.glyph()
            font["hmtx"][name] = tuple(round(x * ratio) for x in supplement["hmtx"][original])
            map_drawing(font, code, name)
        # The device uses these private-use characters for its brand marks.
        # Give each its own open replacement drawing and measured advance.
        private_marks = sorted(required_codes & {0xE001, 0xE002})
        for code in sorted(missing | set(private_marks)):
            name = f"weftMissing{code:04X}"
            replacement = ".notdef" if code in missing else cmap[0xFFFD]
            font["glyf"][name] = copy.deepcopy(font["glyf"][replacement])
            font["hmtx"][name] = font["hmtx"][replacement]
            map_drawing(font, code, name)
        for code, (mark, center, vertical) in accents.items():
            spacing_accent(font, code, mark, center, vertical)
        superior = superior_registered(font, registered_bounds)
        font.save(target)
    return {
        "family": family, "repository": "https://github.com/google/fonts",
        "revision": GOOGLE_FONTS_REVISION, "path": source, "sha256": DRAWING_HASHES[source],
        "axes": axes, "width_name": "Condensed", "license": folder + "/OFL.txt",
        "spacing_accents": {f"U+{code:04X}": f"U+{mark:04X}" for code, (mark, _, _) in accents.items()},
        "native_missing_symbols": [f"U+{c:04X}" for c in sorted(missing)],
        "superior": superior,
        "private_use_replacements": {f"U+{c:04X}": "U+FFFD" for c in private_marks},
        "supplement": {"name": supplement_path.stem, "sha256": digest(supplement_path),
                       "unicode": [f"U+{c:04X}" for c in symbols]},
    }


def shape(font, text, features):
    buf = hb.Buffer()
    buf.add_str(text)
    buf.guess_segment_properties()
    hb.shape(font, buf, features)
    return [
        (g.codepoint, p.x_advance)
        for g, p in zip(buf.glyph_infos, buf.glyph_positions, strict=True)
    ]


def fraction_digits(h):
    """Return per-digit numerator and denominator glyphs from OpenType shaping."""
    forms = {}
    for tag in ("numr", "dnom"):
        for digit in "0123456789":
            normal, alternate = shape(h, digit, {})[0], shape(h, digit, {tag: True})[0]
            if not alternate[0] or alternate[0] == normal[0]:
                raise ValueError(f"Missing {tag} drawing for {digit}")
            forms[f"{digit}.{tag}"] = alternate[0]
    return forms


def profile(file, points):
    source = TTFont(file, lazy=True)
    upm = source["head"].unitsPerEm
    h = hb.Font(hb.Face(file.read_bytes()))
    h.scale = (upm, upm)
    chars = sorted(set(chr(c) for c in source.getBestCmap()) & points)
    widths = {}
    for c in chars:
        g = shape(h, c, {})
        if len(g) == 1 and g[0][0]:
            widths[c] = h.get_glyph_h_advance(g[0][0])
    # A font can shape a ligature without giving it a Unicode cmap entry.
    # Preserve the source sequence as its metric key. Never copy a reference
    # glyph or OpenType program into a drawing font.
    substitutions = source["GSUB"].table
    scalar = {
        glyph: chr(code)
        for code, glyph in source.getBestCmap().items()
        if chr(code) in widths
    }
    ligatures = {}
    for feature in substitutions.FeatureList.FeatureRecord:
        if feature.FeatureTag != "liga":
            continue
        for i in feature.Feature.LookupListIndex:
            for subtable in substitutions.LookupList.Lookup[i].SubTable:
                for first, choices in getattr(subtable, "ligatures", {}).items():
                    for choice in choices:
                        glyphs = [first, *choice.Component]
                        if not all(glyph in scalar for glyph in glyphs):
                            continue
                        seq = "".join(scalar[glyph] for glyph in glyphs)
                        result = shape(h, seq, {})
                        if len(result) == 1:
                            ligatures[seq] = h.get_glyph_h_advance(result[0][0])

    kern = {}
    tokens = widths | ligatures
    ids = {text: shape(h, text, {})[0][0] for text in tokens}
    for left, left_width in tokens.items():
        for right, right_width in tokens.items():
            seq = left + right
            positioned = shape(h, seq, {})
            if (
                len(positioned) != 2
                or positioned[0][0] != ids[left]
                or positioned[1][0] != ids[right]
            ):
                continue
            if positioned[0][1] == left_width and positioned[1][1] == right_width:
                continue
            plain = shape(h, seq, {"kern": False})
            if (
                len(plain) == 2
                and plain[0][0] == ids[left]
                and plain[1][0] == ids[right]
            ):
                delta = positioned[0][1] - plain[0][1]
                if delta:
                    kern[left, right] = delta
    fraction_ids = fraction_digits(h)
    fraction_widths = {key: h.get_glyph_h_advance(glyph) for key, glyph in fraction_ids.items()}
    all_ids = ids | fraction_ids
    all_widths = tokens | fraction_widths
    for pair in [*((left, right) for left in fraction_ids for right in all_ids),
                 *((left, right) for left in ids for right in fraction_ids)]:
        feature_ranges = {}
        scalars = []
        at = 0
        for key in pair:
            if key in fraction_ids:
                digit, tag = key.split(".")
                feature_ranges.setdefault(tag, []).append((at, at + 1, 1))
                scalars.append(digit)
                at += 1
            else:
                scalars.append(key)
                at += len(key)
        seq = "".join(scalars)
        expected = [all_ids[key] for key in pair]
        positioned = shape(h, seq, feature_ranges)
        if [g for g, _ in positioned] != expected or all(
            value == all_widths[key] for (_, value), key in zip(positioned, pair, strict=True)
        ):
            continue
        plain = shape(h, seq, feature_ranges | {"kern": False})
        if [g for g, _ in plain] == expected:
            delta = positioned[0][1] - plain[0][1]
            if delta:
                kern[pair] = delta
    return upm, widths, kern, ligatures, fraction_widths


def center_mark_anchors(font, shifts):
    """Move each open attachment anchor with its glyph's whole ink drawing."""
    if "GPOS" not in font:
        return

    def shifted(anchor, glyph):
        if anchor is None or not shifts.get(glyph):
            return anchor
        moved = copy.copy(anchor)
        moved.XCoordinate += shifts[glyph]
        return moved

    def move_marks(coverage, array):
        for glyph, record in zip(coverage.glyphs, array.MarkRecord, strict=True):
            record.MarkAnchor = shifted(record.MarkAnchor, glyph)

    for lookup in font["GPOS"].table.LookupList.Lookup:
        for sub in lookup.SubTable:
            kind = lookup.LookupType
            if kind == 9:
                kind, sub = sub.ExtensionLookupType, sub.ExtSubTable
            if kind == 4:  # mark to base
                move_marks(sub.MarkCoverage, sub.MarkArray)
                for glyph, rec in zip(sub.BaseCoverage.glyphs, sub.BaseArray.BaseRecord, strict=True):
                    rec.BaseAnchor = [shifted(a, glyph) for a in rec.BaseAnchor]
            elif kind == 5:  # mark to ligature
                move_marks(sub.MarkCoverage, sub.MarkArray)
                for glyph, rec in zip(sub.LigatureCoverage.glyphs, sub.LigatureArray.LigatureAttach, strict=True):
                    for component in rec.ComponentRecord:
                        component.LigatureAnchor = [shifted(a, glyph) for a in component.LigatureAnchor]
            elif kind == 6:  # mark to mark
                move_marks(sub.Mark1Coverage, sub.Mark1Array)
                for glyph, rec in zip(sub.Mark2Coverage.glyphs, sub.Mark2Array.Mark2Record, strict=True):
                    rec.Mark2Anchor = [shifted(a, glyph) for a in rec.Mark2Anchor]


def add_wordmark_fallback(numbers, references, weight, style):
    """Sans pages select a SerifSmall face for their private-use wordmark."""
    suffix = "Bold" if weight >= 700 else "Regular"
    if style == "italic":
        suffix += "Italic"
    ref = "SerifSmall-" + suffix
    with TTFont(references / ("reMarkable" + ref + ".ttf"), lazy=True) as font:
        upm, widths, _, _, _ = numbers
        if font["head"].unitsPerEm != upm:
            raise ValueError("Wordmark and primary spacing grids differ")
        name = font.getBestCmap()[0xE001]
        widths[chr(0xE001)] = font["hmtx"][name][0]
    return ref


def compile_font(path, em, key, target, numbers):
    upm, widths, kerns, ligatures, fraction_widths = numbers
    font = TTFont(path, recalcTimestamp=False)
    name = f"WeftText-{key}-{em}"
    opt = subset.Options()
    opt.layout_features = ["ccmp", "locl", "mark", "mkmk", "frac", "numr", "dnom"]
    opt.name_IDs = ["*"]
    # No hint instructions are imported from the spacing reference.
    # Keep the drawing face unhinted when its coordinate grid is changed.
    # The grid is an integer multiple of native pen ticks. Keep even the
    # widest centered serif glyph extent inside the signed hhea range.
    unit = em * 64 * {36: 2, 46: 2}.get(em, 1)
    opt.hinting = unit == font["head"].unitsPerEm
    # Retain the open drawing for each substitution, including unencoded
    # glyphs. When the drawing face has no matching ligature, compose its
    # ordinary shaped outlines with their own natural offsets.
    draw_font = hb.Font(hb.Face(path.read_bytes()))
    draw_upm = font["head"].unitsPerEm
    draw_font.scale = (draw_upm, draw_upm)
    fraction_drawing = {key: font.getGlyphName(glyph) for key, glyph in fraction_digits(draw_font).items()}
    drawings = {}
    design_widths = {}
    for sequence in ligatures:
        buf = hb.Buffer()
        buf.add_str(sequence)
        buf.guess_segment_properties()
        hb.shape(draw_font, buf)
        pen_x = 0
        components = []
        for info, pos in zip(buf.glyph_infos, buf.glyph_positions, strict=True):
            components.append(
                (font.getGlyphName(info.codepoint), pen_x + pos.x_offset, pos.y_offset)
            )
            pen_x += pos.x_advance
        drawings[sequence] = components
        design_widths[sequence] = pen_x
    sub = subset.Subsetter(options=opt)
    sub.populate(
        unicodes=[ord(c) for c in widths],
        glyphs={g for run in drawings.values() for g, x, y in run} | set(fraction_drawing.values()),
    )
    sub.subset(font)
    if unit != font["head"].unitsPerEm:
        scale_upem(font, unit)
    for table in font["cmap"].tables:
        if table.isUnicode() and hasattr(table, "cmap"):
            table.cmap = {
                code: g for code, g in table.cmap.items() if chr(code) in widths
            }
    cmap = font.getBestCmap()
    glyph_for = {chr(code): g for code, g in cmap.items()} | fraction_drawing
    rules, ligs = [], []
    scale = (em * 64 * 65536 + upm // 2) // upm
    factor = unit // (em * 64)
    applied = {}
    shifts = {}
    for seq, components in drawings.items():
        g = "weftLiga" + "".join(f"{ord(c):04X}" for c in seq)
        pen = TTGlyphPen(font.getGlyphSet())
        for component, x, y in components:
            pen.addComponent(
                component,
                (1, 0, 0, 1, round(x * unit / draw_upm), round(y * unit / draw_upm)),
            )
        glyph = pen.glyph()
        font["glyf"][g] = glyph
        glyph.recalcBounds(font["glyf"])
        font["hmtx"][g] = (round(design_widths[seq] * unit / draw_upm), glyph.xMin)
        glyph_for[seq] = g
        ligs.append(
            "sub "
            + " ".join(chr(92) + glyph_for[c] for c in seq)
            + " by "
            + chr(92)
            + g
            + ";"
        )
    for text, v in (widths | ligatures | fraction_widths).items():
        g = glyph_for.get(text)
        if g is None:
            continue
        w = (((v * scale + 32) // 64) // 1024) * factor
        if w > 32767:
            raise ValueError(f"{name} {text!r}: advance exceeds HarfBuzz signed width range")
        if g in applied:
            if applied[g] != w:
                raise ValueError((g, text, w, applied[g]))
            continue
        applied[g] = w
        glyph = font["glyf"][g]
        if glyph.isComposite():
            # Every encoded glyph has measured metrics, including accents.
            # FreeType otherwise borrows the component's phantom points.
            for component in glyph.components:
                component.flags &= ~USE_MY_METRICS
        natural_width, left = font["hmtx"][g]
        shifts[g] = round((w - natural_width) / 2)
        font["hmtx"][g] = (w, left + shifts[g])
    # The ink is centered in its measured advance; xMin and LSB can differ.
    font["head"].flags &= ~2
    center_mark_anchors(font, shifts)
    for (left, right), v in sorted(kerns.items()):
        a, b = glyph_for[left], glyph_for[right]
        w = math.floor(v * em * 64 / upm + 0.5) * factor
        if w:
            rules.append(f"pos {chr(92)}{a} {chr(92)}{b} {w};")
    feature = (
        "languagesystem DFLT dflt; languagesystem latn dflt; feature kern {"
        + "\n".join(rules)
        + "} kern;"
    )
    if ligs:
        feature += "feature liga {" + "\n".join(ligs) + "} liga;"
    # feaLib compiles only new positioning data. Merge the independently
    # generated features into Noto's existing mark and composition features.
    tmp = copy.deepcopy(font)
    addOpenTypeFeaturesFromString(tmp, feature)
    for tag, feat in [("GPOS", "kern"), ("GSUB", "liga")]:
        if tag not in tmp:
            continue
        t = tmp[tag].table
        records = [rec for rec in t.FeatureList.FeatureRecord if rec.FeatureTag == feat]
        if not records:
            continue
        if tag not in font:
            font[tag] = tmp[tag]
            continue
        base = font[tag].table
        offset = len(base.LookupList.Lookup)
        base.LookupList.Lookup.extend(t.LookupList.Lookup)
        base.LookupList.LookupCount = len(base.LookupList.Lookup)
        rec = records[0]
        rec.Feature.LookupListIndex = [offset + i for i in rec.Feature.LookupListIndex]
        idx = len(base.FeatureList.FeatureRecord)
        base.FeatureList.FeatureRecord.append(rec)
        base.FeatureList.FeatureCount = idx + 1
        for sr in base.ScriptList.ScriptRecord:
            ls = sr.Script.DefaultLangSys
            langs = [lr.LangSys for lr in sr.Script.LangSysRecord]
            if ls:
                langs.append(ls)
            for lang in langs:
                lang.FeatureIndex.append(idx)
                lang.FeatureCount = len(lang.FeatureIndex)
        # Compilers require sorted feature records. Update language references.
        order = sorted(
            range(idx + 1), key=lambda i: base.FeatureList.FeatureRecord[i].FeatureTag
        )
        remap = {j: i for i, j in enumerate(order)}
        base.FeatureList.FeatureRecord = [
            base.FeatureList.FeatureRecord[j] for j in order
        ]
        for sr in base.ScriptList.ScriptRecord:
            langs = [lr.LangSys for lr in sr.Script.LangSysRecord]
            if sr.Script.DefaultLangSys:
                langs.append(sr.Script.DefaultLangSys)
            for lang in langs:
                lang.FeatureIndex = sorted(remap[j] for j in lang.FeatureIndex)
                if lang.ReqFeatureIndex != 65535:
                    lang.ReqFeatureIndex = remap[lang.ReqFeatureIndex]
    for rec in font["name"].names:
        if rec.nameID in (1, 3, 4, 6, 16):
            rec.string = name.encode(rec.getEncoding())
    font.flavor = "woff2"
    font.save(target / (name + ".woff2"))
    return name


def alternate_drawings(em, key, weight):
    """Choose designed forms whose ink fits the measured advances."""
    if key == "sansBold" and em == 32:
        return {
            "Ľ": (NOTO_SANS, {"wdth": 62.5, "wght": weight}),
            "ť": (NOTO_SANS, {"wdth": 68.75, "wght": weight}),
            "∑": (ROBOTO_SERIF, {"wdth": 100, "opsz": 8, "wght": weight}),
        }
    if key == "sansExtraBold" and em == 36:
        return {
            "ľ": (NOTO_SANS, {"wdth": 68.75, "wght": weight}),
            "Ľ": (NOTO_SANS, {"wdth": 68.75, "wght": weight}),
            "ť": (NOTO_SANS, {"wdth": 62.5, "wght": weight}),
            "∑": (ROBOTO_SERIF, {"wdth": 75, "opsz": 8, "wght": weight}),
        }
    # Only native Sans has a summation drawing. SerifSmall uses .notdef.
    if key == "sansBoldItalic" and em == 32:
        return {"∑": (ZILLA_SLAB_BOLD_ITALIC, {})}
    if key == "sansExtraBoldItalic" and em == 36:
        return {"∑": (ROBOTO_SERIF_ITALIC, {"wdth": 50, "opsz": 8, "wght": weight})}
    if not key.startswith("serifSmall"):
        return {}
    if not key.endswith("Italic"):
        forms = {"—": (ROBOTO_SERIF, {"wdth": 100, "opsz": 144, "wght": weight})}
        if key == "serifSmallBold":
            forms["ľ"] = (OLD_STANDARD_BOLD, {})
            if em == 64:
                forms["ť"] = (ROBOTO_SERIF, {"wdth": 50, "opsz": 144, "wght": weight})
        elif em == 64:
            forms["ľ"] = (ROBOTO_SERIF, {"wdth": 50, "opsz": 144, "wght": weight})
        return forms
    if weight == 700:
        optical_size = 40.78 if em == 64 else 29.31
        upper_caron = (ROBOTO_SERIF_ITALIC, {"wdth": 75, "opsz": 144, "wght": weight})
        if em == 46:
            upper_caron = (PLEX_SERIF_SEMIBOLD_ITALIC, {})
        return {
            "f": (ANDADA_PRO_ITALIC, {"wght": weight}),
            "|": (FRAUNCES_ITALIC, {"opsz": optical_size, "wght": weight}),
            "¶": (ROBOTO_SERIF_ITALIC, {"wdth": 50, "opsz": optical_size, "wght": weight}),
            "—": (ROBOTO_SERIF_ITALIC, {"wdth": 100, "opsz": 144, "wght": weight}),
            "ľ": (BITTER_ITALIC, {"wght": weight}),
            "Ľ": upper_caron,
            "ť": (ROBOTO_SERIF_ITALIC, {"wdth": 50, "opsz": 144, "wght": weight}),
            "≈": (PLAYFAIR_ITALIC, {"wdth": 87.5, "opsz": 5, "wght": weight}),
        }
    dash = (PLEX_SERIF_ITALIC, {}) if em == 64 else (
        ROBOTO_SERIF_ITALIC, {"wdth": 100, "opsz": 144, "wght": weight}
    )
    return {
        "f": (BITTER_ITALIC, {"wght": weight}),
        "¶": (FRAUNCES_ITALIC, {"opsz": 144, "wght": weight}),
        "—": dash,
        "ľ": (BITTER_ITALIC if em == 64 else ANDADA_PRO_ITALIC, {"wght": weight}),
        "Ľ": (PLEX_SERIF_ITALIC, {}),
        "ť": (ROBOTO_SERIF_ITALIC, {"wdth": 75, "opsz": 144, "wght": weight}),
    }


def replace_drawing(font, char, path, axes):
    name = font.getBestCmap()[ord(char)]
    with TTFont(path, recalcTimestamp=False) as source:
        options = subset.Options()
        options.layout_features = []
        options.hinting = False
        sub = subset.Subsetter(options=options)
        sub.populate(unicodes=[ord(char)])
        sub.subset(source)
        if axes:
            instantiateVariableFont(source, axes, inplace=True)
        donor = source.getBestCmap()[ord(char)]
        glyphs = source.getGlyphSet()
        ratio = font["head"].unitsPerEm / source["head"].unitsPerEm
        recording = DecomposingRecordingPen(glyphs)
        glyphs[donor].draw(recording)
        pen = TTGlyphPen(None)
        recording.replay(TransformPen(pen, (ratio, 0, 0, ratio, 0, 0)))
        natural, left = source["hmtx"][donor]

    glyf = font["glyf"]
    dependents = [
        glyph for glyph in font.getGlyphOrder()
        if glyf[glyph].isComposite()
        and any(component.glyphName == name for component in glyf[glyph].components)
    ]
    if dependents:
        # Native ligatures retain the already compiled Noto drawing.
        preserved = "weftOriginal" + name
        glyf[preserved] = copy.deepcopy(glyf[name])
        font["hmtx"][preserved] = font["hmtx"][name]
        for glyph in dependents:
            for component in glyf[glyph].components:
                if component.glyphName == name:
                    component.glyphName = preserved
    advance = font["hmtx"][name][0]
    glyf[name] = pen.glyph()
    glyf[name].recalcBounds(glyf)
    centered = round((advance - round(natural * ratio)) / 2)
    font["hmtx"][name] = (advance, round(left * ratio) + centered)


def apply_alternate_drawings(face, sources, recipes):
    if not recipes:
        return {}
    # Apply after compiling spacing and anchors. The original cmap, advances
    # and substitution/positioning tables keep their original glyph IDs.
    with TTFont(face, recalcTimestamp=False) as font:
        metadata = {}
        for char, (path, axes) in recipes.items():
            source = sources / path
            checksum = ALTERNATE_DRAWING_HASHES[path]
            if digest(source) != checksum:
                raise ValueError(f"Drawing source checksum mismatch: {path}")
            replace_drawing(font, char, source, axes)
            metadata[f"U+{ord(char):04X}"] = {
                "path": path,
                "sha256": checksum,
                "axes": axes,
                "license": str(Path(path).with_name("OFL.txt")),
            }
        font.save(face)
    return metadata


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "open_fonts",
        type=Path,
        help="Directory containing the bundled OFL-licensed Noto drawing faces",
    )
    parser.add_argument(
        "references",
        type=Path,
        help="Private build-time input for numeric measurements only",
    )
    parser.add_argument(
        "output",
        type=Path,
        help="Output directory for standalone WOFF2 display faces and manifest",
    )
    parser.add_argument(
        "--drawing-sources", type=Path, required=True,
        help=f"Local google/fonts source tree at {GOOGLE_FONTS_REVISION}",
    )
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    out = {}
    cache = {}
    with TemporaryDirectory(prefix="weft-drawings-") as tmp:
        for em, key, draw, ref, weight, style in styles:
            supplement = args.open_fonts / (draw + ".ttf")
            reference = args.references / ("reMarkable" + ref + ".ttf")
            slot = (ref, draw, weight, style)
            if slot not in cache:
                with TTFont(reference, lazy=True) as native:
                    codes = set(native.getBestCmap())
                    semantics = symbol_semantics(native)
                # On hardware only the wordmark falls from native Sans into
                # native SerifSmall. Crossing that face boundary has no kern.
                wordmark_fallback = 0xE001 not in codes
                if wordmark_fallback:
                    codes.add(0xE001)
                path = Path(tmp) / f"{key}-{weight}-{style}.ttf"
                donor = resolved_drawing(args.drawing_sources, supplement, weight, style, codes, path, semantics)
                with TTFont(path) as drawing:
                    points = {chr(c) for c in drawing.getBestCmap()}
                numbers = profile(reference, points)
                if wordmark_fallback:
                    source = add_wordmark_fallback(numbers, args.references, weight, style)
                    donor["spacing_reference_overrides"] = {"U+E001": source}
                cache[slot] = path, donor, numbers
            path, donor, numbers = cache[slot]
            name = compile_font(path, em, key, args.output, numbers)
            face = args.output / (name + ".woff2")
            alternates = apply_alternate_drawings(
                face, args.drawing_sources, alternate_drawings(em, key, weight)
            )
            out[key + str(em)] = dict(
                name=name, size=em, weight=weight, style=style,
                draw=donor["family"], draw_sha256=digest(path), drawing_source=donor,
                ref=ref, sha256=digest(face),
            )
            if alternates:
                out[key + str(em)]["alternate_drawings"] = alternates
            print(name, flush=True)
    (args.output / "faces.json").write_text(json.dumps(out, indent=2) + "\n")

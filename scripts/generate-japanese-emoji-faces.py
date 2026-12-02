"""Build the browser's Japanese and emoji subsets from public Noto releases.
Pass the local directory of matching Noto sources and an output font directory.
"""
from argparse import ArgumentParser
from pathlib import Path
import hashlib
import json

import freetype
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.varLib.instancer import instantiateVariableFont

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.ttLib.tables._c_m_a_p import CmapSubtable
import regex


def with_selectors(font, selectors):
    existing = next((t for t in font['cmap'].tables if t.format == 14), None)
    if existing is None:
        existing = CmapSubtable.newSubtable(14)
        existing.platformID, existing.platEncID, existing.language = 0, 5, 0
        existing.cmap, existing.uvsDict = {}, {}
        font['cmap'].tables.append(existing)
    cmap = font.getBestCmap()
    for selector, codes in selectors.items():
        entries = dict(existing.uvsDict.get(selector, ()))
        for cp in codes:
            entries.setdefault(cp, cmap[cp])
        existing.uvsDict[selector] = sorted(entries.items())


def write_face(source, target, repertoire=None, selectors=None, *, upem=None):
    with TTFont(source, recalcTimestamp=False) as font:
        if repertoire is not None:
            options = subset.Options()
            options.layout_features = ['*']
            sub = subset.Subsetter(options=options)
            sub.populate(unicodes=[c for c in font.getBestCmap() if repertoire(c)])
            sub.subset(font)
        if selectors:
            with_selectors(font, selectors)
        if upem is not None:
            # FreeType scales the 1000-unit design grid through 16.16. A
            # nominal full em can land just above an integer, and accumulate an
            # extra 1/64 at HTML run edges. Use a binary grid for these faces.
            scale_upem(font, upem)
        font.flavor = 'woff2'
        font.save(target)
    print(target.name, hashlib.sha256(target.read_bytes()).hexdigest(), flush=True)


def localized_faces(japanese, drawing, output):
    # Default-language locl in the retained JP repertoire has one shared
    # substitution map for Latin, Greek and Cyrillic script items.
    lib = Path(__file__).resolve().parents[1] / 'apps/web/src/lib/tldraw'
    with TTFont(drawing) as painted:
        gsub = painted['GSUB'].table
        scripts = {}
        for record in gsub.ScriptList.ScriptRecord:
            lang = record.Script.DefaultLangSys
            if lang is None:
                continue
            mapping = {}
            for index in lang.FeatureIndex:
                feature = gsub.FeatureList.FeatureRecord[index]
                if feature.FeatureTag != 'locl':
                    continue
                for lookup in feature.Feature.LookupListIndex:
                    for sub in gsub.LookupList.Lookup[lookup].SubTable:
                        mapping.update(sub.mapping)
            if mapping:
                scripts[record.ScriptTag] = mapping
        assert set(scripts) == {'cyrl', 'grek', 'latn'}
        assert scripts['cyrl'] == scripts['grek'] == scripts['latn']
        covered = {cp for cp, name in painted.getBestCmap().items() if name in scripts['latn']}
    with TTFont(japanese, recalcTimestamp=False) as font:
        gsub = font['GSUB'].table
        latn = next(r.Script for r in gsub.ScriptList.ScriptRecord if r.ScriptTag == 'latn')
        subs = {}
        for i in latn.DefaultLangSys.FeatureIndex:
            feature = gsub.FeatureList.FeatureRecord[i]
            if feature.FeatureTag == 'locl':
                for index in feature.Feature.LookupListIndex:
                    for sub in gsub.LookupList.Lookup[index].SubTable:
                        subs.update(sub.mapping)
        shapes = {cp: subs[font.getBestCmap()[cp]] for cp in covered}
        gids = {cp: font.getGlyphID(g) for cp, g in shapes.items()}
        named = {i.coordinates['wght']: (idx + 1) << 16 for idx, i in enumerate(font['fvar'].instances)}
        for table in font['cmap'].tables:
            if table.isUnicode() and table.format != 14:
                table.cmap = {cp: g for cp, g in shapes.items() if cp in table.cmap}
        opts = subset.Options()
        opts.layout_features = []
        opts.hinting = False
        sub = subset.Subsetter(options=opts)
        sub.populate(unicodes=covered)
        sub.subset(font)
        css, advances = [], {}
        for em in (32, 36, 46, 64):
            advances[em] = {}
            for weight in ((500, 800) if em == 36 else (400, 700)):
                native = freetype.Face(str(japanese), index=named[weight])
                native.set_pixel_sizes(0, em)
                sized = instantiateVariableFont(font, {'wght': weight})
                scale_upem(sized, em * 64)
                ticks = {}
                for cp, original_gid in gids.items():
                    native.load_glyph(original_gid, freetype.FT_LOAD_NO_HINTING)
                    width = native.glyph.linearHoriAdvance >> 10
                    glyph = sized.getBestCmap()[cp]
                    sized['hmtx'][glyph] = width, sized['hmtx'][glyph][1]
                    ticks[chr(cp)] = width
                advances[em][weight] = ticks
                name = f'NotoSansJP-Localized-{em}-{weight}.woff2'
                sized.flavor = 'woff2'
                sized.save(output/name)
                css.append(f"@font-face {{ font-family: 'Weft Japanese Localized {em}'; "
                           f"font-weight: {weight}; font-display: block; src: url('/fonts/rm/{name}') format('woff2'); }}")
        (lib/'japanese-localized-advances.json').write_text(json.dumps(advances, ensure_ascii=False, separators=(',', ':')) + '\n')
        (lib/'japanese-localized-faces.css').write_text('/* Generated by scripts/generate-japanese-emoji-faces.py. */\n' + '\n'.join(css) + '\n')


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--japanese', required=True, type=Path)
    parser.add_argument('--emoji', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    jp, emoji, out = args.japanese, args.emoji, args.output
    assert hashlib.sha256(jp.read_bytes()).hexdigest() == '04b2ac921347b12c63bc35adda5722dd2b1860d900f668dc5050a44202464fa5'
    assert hashlib.sha256(emoji.read_bytes()).hexdigest() == '65fc21f6ad86acbe43c29f89ffc0dd77621709a517a50edd1370aa80230cc8fb'
    intersect = regex.compile(r'[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]').fullmatch
    # Italic Garamond precedes the upright symbol faces. When returning to
    # upright, use Mono first and then the Japanese face for shared symbols.
    fallback = Path(__file__).resolve().parents[1] / 'apps/web/static/fonts/weft-fallback'
    with TTFont(fallback/'WeftGaramondItalic-32-400.woff2') as italic, TTFont(fallback/'WeftMono-32-400.woff2') as mono:
        upright_symbols = italic.getBestCmap().keys() - mono.getBestCmap().keys()
    with TTFont(emoji) as emoji_font, TTFont(jp) as jp_font:
        em = emoji_font['head'].unitsPerEm
        # Text and emoji presentation select a face before shaping. Explicit
        # UVS mappings keep Chromium on that selected face for both selectors.
        emoji_codes = {cp for cp, glyph in emoji_font.getBestCmap().items()
                       if emoji_font['hmtx'][glyph][0] == 2600 and em == 2048}
        symbols = emoji_codes.intersection(jp_font.getBestCmap())
        upright_symbols.difference_update(emoji_font.getBestCmap())
    write_face(jp, out/'NotoSansJP.woff2', lambda c: intersect(chr(c)) or c in upright_symbols, upem=8192)
    localized_faces(jp, out/'NotoSansJP.woff2', out)
    write_face(jp, out/'NotoSansJP-Symbols.woff2', symbols.__contains__, {0xfe0e: symbols}, upem=8192)
    write_face(emoji, out/'NotoEmoji.woff2', selectors={0xfe0e: emoji_codes, 0xfe0f: emoji_codes})


if __name__ == '__main__':
    main()

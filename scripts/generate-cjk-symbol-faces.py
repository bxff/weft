#!/usr/bin/env python3
"""Build neutral and Bopomofo fallbacks from the public Noto CJK named instances."""
from argparse import ArgumentParser
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path

import freetype
from fontTools import subset, unicodedata
from fontTools.ttLib import TTFont, TTCollection
from fontTools.ttLib.tables._c_m_a_p import CmapSubtable
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.varLib.instancer import instantiateVariableFont

WEB = Path(__file__).resolve().parents[1] / 'apps/web'
FONTS = WEB / 'static/fonts'
LIB = WEB / 'src/lib/tldraw'
SOURCES = {
    'Japanese': ('JP', '04b2ac921347b12c63bc35adda5722dd2b1860d900f668dc5050a44202464fa5'),
    'Korean': ('KR', '84f383e0a0fda713f329013e397fec854f53bea59a448451d7d72f2f707309a2'),
    'Chinese': ('SC', 'e80613a35583f59b46dbf6cc2eb640f3db0bb0f53fa7f6fbaa7b09faf20e5172'),
}
SIZES = {32: (400, 700), 36: (500, 800), 46: (400, 700), 64: (300, 400, 700)}


def repertoire():
    with TTCollection(FONTS / 'weft-shaping/WeftShaping.ttc') as collection:
        cmaps = [set(f.getBestCmap()) for f in collection.fonts]
    earlier = set.union(*(cmaps[i] for i in (0, 1, 2, 3, 7, 8, 9, 10)))
    primary = []
    for path in (FONTS / 'weft-text').glob('*.woff2'):
        with TTFont(path) as face:
            primary.append(set(face.getBestCmap()))
    earlier.update(set.union(*primary))
    # Han, kana and Hangul have their own general display subsets. A Common
    # symbol in a Korean or Bopomofo script item selects that regional face.
    def extra(c):
        ch = chr(c)
        return (unicodedata.script(ch) == 'Bopo' or not
                unicodedata.script_extension(ch).intersection({'Hani', 'Hira', 'Kana', 'Hang'}))
    default = {c for c in cmaps[4] - earlier if extra(c)}
    # The language-specific face takes precedence over generic symbol fonts
    # in Korean, Bopomofo and kana items. Leave primary-eligible characters
    # to the runtime style-specific primary check.
    regional = {cp for cp in cmaps[4] - set.intersection(*primary)
                if unicodedata.script(chr(cp)) in {'Zyyy', 'Zinh'}}
    return default, regional, cmaps[10]


def generate(directory):
    default, regional, emoji = repertoire()
    scalars = default | regional
    widths, css = {}, []
    for role, (tag, digest) in SOURCES.items():
        path = next(directory.glob(f'NotoSans{tag}-*.ttf'))
        if sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f'Unexpected {role} source')
        with TTFont(path, recalcTimestamp=False) as variable:
            names = variable.getBestCmap()
            selected = scalars.intersection(names)
            # Explicitly strong characters choose their own script. Neutral
            # and inherited symbols can occur in all three CJK script items.
            if role != 'Japanese':
                selected = {cp for cp in selected if unicodedata.script(chr(cp)) in
                            ({'Zyyy', 'Zinh', 'Bopo'} if role == 'Chinese' else {'Zyyy', 'Zinh'})}
            named = {i.coordinates['wght']: (idx + 1) << 16 for idx, i in enumerate(variable['fvar'].instances)}
            indices = {name: i for i, name in enumerate(variable.getGlyphOrder())}
            opts = subset.Options()
            opts.layout_features = ['*']
            opts.hinting = False
            sub = subset.Subsetter(options=opts)
            sub.populate(unicodes=selected)
            sub.subset(variable)
            for em, weights in SIZES.items():
                for weight in weights:
                    native = freetype.Face(str(path), index=named[weight])
                    native.set_pixel_sizes(0, em)
                    face = instantiateVariableFont(variable, {'wght': weight})
                    scale_upem(face, em * 64)
                    for glyph in face.getGlyphOrder():
                        native.load_glyph(indices[glyph], freetype.FT_LOAD_NO_HINTING)
                        value = native.glyph.linearHoriAdvance >> 10
                        face['hmtx'][glyph] = value, face['hmtx'][glyph][1]
                    for cp, glyph in variable.getBestCmap().items():
                        values = widths.setdefault(chr(cp), {})
                        key = f'{em}/{weight}'
                        value = face['hmtx'][glyph][0]
                        if key in values and value != values[key]:
                            raise ValueError(f'{role} has a region-specific advance for U+{cp:04X}')
                        values[key] = value
                    text_selectors = sorted(set(face.getBestCmap()) & emoji)
                    if text_selectors:
                        variation = next((table for table in face['cmap'].tables if table.format == 14), None)
                        if variation is None:
                            variation = CmapSubtable.newSubtable(14)
                            variation.platformID, variation.platEncID, variation.language = 0, 5, 0
                            variation.cmap, variation.uvsDict = {}, {}
                            face['cmap'].tables.append(variation)
                        variation.uvsDict[0xfe0e] = [(cp, face.getBestCmap()[cp]) for cp in text_selectors]
                    name = f'Weft{role}Symbols-{em}-{weight}'
                    for record in face['name'].names:
                        if record.nameID in (1, 3, 4, 6, 16):
                            record.string = name.encode(record.getEncoding())
                    face.flavor = 'woff2'
                    face.save(FONTS/'weft-fallback'/(name+'.woff2'))
                    light = ' Light' if weight == 300 else ''
                    css.append(f"@font-face {{ font-family: 'Weft {role} Symbols{light} {em}'; "
                               f"font-weight: {400 if weight == 300 else weight}; font-display: block; "
                               f"src: url('/fonts/weft-fallback/{name}.woff2') format('woff2'); }}")
    keys = [f'{em}/{weight}' for em, weights in SIZES.items() for weight in weights]
    groups = defaultdict(str)
    for ch, row in sorted(widths.items()):
        groups[tuple(row[key] for key in keys)] += ch
    data = {'default': ''.join(map(chr, sorted(default))), 'emoji': ''.join(map(chr, sorted(scalars & emoji))), 'keys': keys, 'groups': [[values, chars] for values, chars in sorted(groups.items())]}
    (LIB/'open-cjk-symbol-widths.json').write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':'))+'\n')
    (LIB/'open-cjk-symbol-faces.css').write_text('/* Generated by scripts/generate-cjk-symbol-faces.py. */\n'+'\n'.join(css)+'\n')
    print(len(scalars), 'symbols,', len(groups), 'advance groups', flush=True)


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('source_dir', type=Path)
    generate(parser.parse_args().source_dir)

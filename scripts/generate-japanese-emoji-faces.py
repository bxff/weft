"""Build the browser's Japanese and emoji subsets from public Noto releases.
Pass the local directory of matching Noto sources and an output font directory.
"""
from argparse import ArgumentParser
from pathlib import Path
import hashlib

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


def write_face(source, target, repertoire=None, selectors=None):
    with TTFont(source, recalcTimestamp=False) as font:
        if repertoire is not None:
            options = subset.Options()
            options.layout_features = ['*']
            sub = subset.Subsetter(options=options)
            sub.populate(unicodes=[c for c in font.getBestCmap() if repertoire(c)])
            sub.subset(font)
        if selectors:
            with_selectors(font, selectors)
        font.flavor = 'woff2'
        font.save(target)
    print(target.name, hashlib.sha256(target.read_bytes()).hexdigest(), flush=True)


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
    write_face(jp, out/'NotoSansJP.woff2', lambda c: intersect(chr(c)))
    with TTFont(emoji) as emoji_font, TTFont(jp) as jp_font:
        em = emoji_font['head'].unitsPerEm
        # Text and emoji presentation select a face before shaping. Explicit
        # UVS mappings keep Chromium on that selected face for both selectors.
        emoji_codes = {cp for cp, glyph in emoji_font.getBestCmap().items()
                       if emoji_font['hmtx'][glyph][0] == 2600 and em == 2048}
        symbols = emoji_codes.intersection(jp_font.getBestCmap())
    write_face(jp, out/'NotoSansJP-Symbols.woff2', symbols.__contains__, {0xfe0e: symbols})
    write_face(emoji, out/'NotoEmoji.woff2', selectors={0xfe0e: emoji_codes, 0xfe0f: emoji_codes})


if __name__ == '__main__':
    main()

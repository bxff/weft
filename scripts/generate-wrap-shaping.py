#!/usr/bin/env python3
"""Collect glyph identity and OpenType layout tables from pinned, open Noto sources."""
import argparse
from hashlib import sha256
from pathlib import Path
from urllib.request import urlopen
from fontTools.ttLib import TTCollection, TTFont

from open_shaping_sources import SHAPING_SOURCES

# Drawing uses the standalone fonts in their existing faces. The wrap
# shaper needs the native OpenType glyph numbers and cluster associations.
KEEP = {'head', 'maxp', 'cmap', 'GSUB', 'GDEF', 'GPOS', 'avar', 'fvar', 'hhea', 'hmtx'}
OUTPUT = Path(__file__).resolve().parents[1] / 'apps/web/static/fonts/weft-shaping/WeftShaping.ttc'


def generate(sources, download=False):
    collection = TTCollection()
    paths = {sha256(p.read_bytes()).hexdigest(): p for p in sources.glob('*.ttf')}
    for name, digest, url in SHAPING_SOURCES.values():
        path = paths.get(digest)
        if path is None and download:
            source = urlopen(url).read()
            if sha256(source).hexdigest() != digest:
                raise ValueError(f'Unexpected public source for {name}')
            sources.mkdir(parents=True, exist_ok=True)
            path = sources / (name.replace(' ', '') + '.ttf')
            path.write_bytes(source)
        if path is None:
            raise ValueError(f'Provide the pinned {name} source or use --download')
        font = TTFont(path, lazy=True, recalcTimestamp=False)
        for table in set(font.reader.keys()) - KEEP:
            del font[table]
        collection.fonts.append(font)
    OUTPUT.parent.mkdir(exist_ok=True)
    collection.save(OUTPUT)
    collection.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sources', type=Path, help='Directory holding the pinned open TTFs')
    parser.add_argument('--download', action='store_true', help='Retrieve missing sources from their pinned public URLs')
    args = parser.parse_args()
    generate(args.sources, args.download)

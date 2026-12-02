#!/usr/bin/env python3
"""Collect glyph identity and OpenType layout tables from pinned, open Noto sources."""
import argparse
from hashlib import sha256
from pathlib import Path
from urllib.request import urlopen
from fontTools.ttLib import TTCollection, TTFont

# Order is the face index used by device-wrap-shaping.ts. Each source license
# and its pinned upstream revision are documented in static/licenses.
SOURCES = [
    ('Noto Sans', '7b8cac46a1c86d2533a616b1fcf4e1926b8e39bda69034508b0df96791f56d97',
     'https://fonts.gstatic.com/s/notosans/v42/o-0IIpQlx3QUlC5A4PNb4j5Ba_2c7A.ttf'),
    ('Noto Sans Devanagari', '85a4a9f334aeaf3b9ff7ebf260b82848d8788c283fec07578a19d3fd567e0866',
     'https://fonts.gstatic.com/s/notosansdevanagari/v30/TuGOUUFzXI5FBtUq5a8bjKYTZjtRU6Sgv2lRdRhtCC4d.ttf'),
    ('Noto Sans Arabic', 'd3877dbb0b285118ccd2ec701e595a99343f84e90d8b40e8707dca11b4ab2ca9',
     'https://fonts.gstatic.com/s/notosansarabic/v33/nwpPtLGrOAZMl5nJ_wfgRg3DrWFZQML36H986K0.ttf'),
    ('Noto Sans Hebrew', 'd5f42a54e852b44d62f26ea93703dac022f07a6a5036d27f0a6b470689b7a246',
     'https://fonts.gstatic.com/s/notosanshebrew/v50/or35Q7v33eiDljA1IufXTtVf7V6Rpko_aen0c78.ttf'),
    ('Noto Sans JP', '04b2ac921347b12c63bc35adda5722dd2b1860d900f668dc5050a44202464fa5',
     'https://fonts.gstatic.com/s/notosansjp/v56/-F62fjtqLzI2JPCgQBnw7HFoxgIO2lZ9hg.ttf'),
    ('Noto Sans KR', '84f383e0a0fda713f329013e397fec854f53bea59a448451d7d72f2f707309a2',
     'https://fonts.gstatic.com/s/notosanskr/v39/PbykFmXiEBPT4ITbgNA5Cgm21nTs4JMMuA.ttf'),
    ('Noto Sans SC', 'e80613a35583f59b46dbf6cc2eb640f3db0bb0f53fa7f6fbaa7b09faf20e5172',
     'https://fonts.gstatic.com/s/notosanssc/v40/k3kXo84MPvpLmixcA63oeALhKYiJ-Q7m8w.ttf'),
    ('Noto Sans Thai Looped', 'f38761249d740e93ca8e146d9df0e949a1ef7db3c47a499c1c085acd88cd42c5',
     'https://fonts.gstatic.com/s/notosansthailooped/v16/B50RF6pOpWTRcGrhOVJJ3-oPfY7WQuFu5R3gO6ocWiHvWQ.ttf'),
    ('Noto Sans Lao Looped', '59caed6f1a510da61665415109e9e211a8c91346c6cc825263823818a76f86d7',
     'https://fonts.gstatic.com/s/notosanslaolooped/v10/a8IGNpbwKmHXpgXbMIsbSMP7-3U72qUOX4IKoU4xzO9n.ttf'),
    ('Noto Sans Mono', '47d856141683450ee297592b27be447eb5141c68516e5e0e748c66b6e0a54afe',
     'https://fonts.gstatic.com/s/notosansmono/v37/BngRUXNETWXI6LwhGYvaxZikqYCByxyKeuDp.ttf'),
    ('Noto Emoji', '65fc21f6ad86acbe43c29f89ffc0dd77621709a517a50edd1370aa80230cc8fb',
     'https://fonts.gstatic.com/s/notoemoji/v39/bMrnmSyK7YY-MEu6aWjPDs-ar6uWaGWuob-r0jwvS-FGJCMY.ttf'),
]
# Drawing uses the standalone fonts in their existing faces. The wrap
# shaper needs the native OpenType glyph numbers and cluster associations.
KEEP = {'head', 'maxp', 'cmap', 'GSUB', 'GDEF', 'GPOS', 'avar', 'fvar', 'hhea', 'hmtx'}
OUTPUT = Path(__file__).resolve().parents[1] / 'apps/web/static/fonts/weft-shaping/WeftShaping.ttc'


def generate(sources, download=False):
    collection = TTCollection()
    paths = {sha256(p.read_bytes()).hexdigest(): p for p in sources.glob('*.ttf')}
    for name, digest, url in SOURCES:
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

#!/usr/bin/env python3
"""Compile Qt line-fit spacing from local build-time references. Outputs contain only numbers and source character keys.

Requires freetype-py, fonttools with brotli, and uharfbuzz. Pass the sixteen open
drawing-face manifest with --manifest. Supply the matching primary references
or the pinned open fallback files to regenerate the corresponding profile.
"""
import argparse
import base64
import itertools
from hashlib import sha256
import json
from pathlib import Path

import freetype
from fontTools.ttLib import TTFont
import uharfbuzz as hb

from open_shaping_sources import SHAPING_SOURCES


class NativeFace:
    """The integer right edge and rounded advance used by Qt 6.10 QFontEngineFT."""

    def __init__(self, path, size, weight, italic, axis=None, face_index=0):
        with TTFont(path, lazy=True) as font:
            design_weight = font['OS/2'].usWeightClass
            if axis is not None and 'fvar' in font:
                defaults = {a.axisTag: a.defaultValue for a in font['fvar'].axes}
                desired = {**defaults, 'wght': axis}
                if desired != defaults:
                    matches = [i for i, style in enumerate(font['fvar'].instances) if style.coordinates == desired]
                    if len(matches) != 1:
                        raise ValueError(f'Expected one named instance for {desired} in {path.name}')
                    face_index = (matches[0] + 1) << 16
        self.face = freetype.Face(str(path), index=face_index)
        self.face.set_pixel_sizes(0, size)
        self.oblique = italic and not self.face.style_flags & freetype.FT_STYLE_FLAG_ITALIC
        self.embolden = (weight >= 700 and design_weight < 700 and size < 64
                         and not self.face.is_fixed_width and not self.face.style_flags & freetype.FT_STYLE_FLAG_BOLD)

    def reserve(self, gid):
        self.face.load_glyph(gid, freetype.FT_LOAD_NO_HINTING | freetype.FT_LOAD_IGNORE_GLOBAL_ADVANCE_WIDTH)
        slot = self.face.glyph
        if self.embolden:
            freetype.FT_GlyphSlot_Embolden(slot._FT_GlyphSlot)
        metrics = slot.metrics
        left, top = metrics.horiBearingX, metrics.horiBearingY
        raw_right, bottom = left + metrics.width, top - metrics.height
        right = raw_right
        if self.oblique and slot.format != freetype.FT_GLYPH_FORMAT_BITMAP:
            right += freetype.FT_MulFix(top, 0x6000)
            left += freetype.FT_MulFix(bottom, 0x6000)
        edge = (right + 63) // 64
        # Qt's glyph cache stores byte-sized bounds and a signed 16-bit
        # advance. Its fallback path uses the original FreeType rectangle.
        if edge - left // 64 > 255 or (top + 63) // 64 - bottom // 64 > 255 or slot.linearHoriAdvance >> 10 > 32767:
            edge = (raw_right + 63) // 64
        return max(0, edge - (slot.advance.x + 32) // 64)


def source_units(drawing, reference):
    cmap = drawing.getBestCmap()
    units = {chr(c) for c in cmap if c in reference.getBestCmap()}
    chars = {name: chr(c) for c, name in cmap.items()}
    gsub = drawing['GSUB'].table
    for feature in gsub.FeatureList.FeatureRecord:
        if feature.FeatureTag == 'liga':
            for index in feature.Feature.LookupListIndex:
                for subtable in gsub.LookupList.Lookup[index].SubTable:
                    for first, ligatures in getattr(subtable, 'ligatures', {}).items():
                        for lig in ligatures:
                            units.add(''.join(chars[g] for g in (first, *lig.Component)))
    tags = {record.FeatureTag for record in gsub.FeatureList.FeatureRecord}
    units.update(f'{digit}.{tag}' for tag in ('numr', 'dnom') if tag in tags for digit in '0123456789')
    return sorted(units)


def primary_profiles(manifest, directory):
    result = {}
    for key, spec in json.loads(manifest.read_text()).items():
        path = directory / ('reMarkable' + spec['ref'] + '.ttf')
        size, weight, italic = spec['size'], spec['weight'], spec['style'] == 'italic'
        face = NativeFace(path, size, weight, italic)
        font = hb.Font(hb.Face(path.read_bytes()))
        table = {'': face.reserve(0)}
        with TTFont(path) as reference, TTFont(manifest.parent / (spec['name'] + '.woff2')) as drawing:
            minimum = max(0, -reference['hhea'].minRightSideBearing) * size / reference['head'].unitsPerEm
            missing = face.reserve(0)
            if missing:
                table['.notdef'] = missing
            for unit in source_units(drawing, reference):
                buf = hb.Buffer()
                source, tag = unit.split('.') if unit.endswith(('.numr', '.dnom')) else (unit, None)
                buf.add_str(source)
                buf.guess_segment_properties()
                hb.shape(font, buf, {tag: True} if tag else {})
                if len(buf.glyph_infos) == 1:
                    bearing = face.reserve(buf.glyph_infos[0].codepoint)
                    if bearing:
                        table[unit] = bearing
        if key.startswith('sans'):
            role = ('Bold' if weight >= 700 else 'Regular') + ('Italic' if italic else '')
            wordmark = directory / ('reMarkableSerifSmall-' + role + '.ttf')
            with TTFont(wordmark) as ref:
                gid = ref.getGlyphID(ref.getBestCmap()[0xe001])
            bearing = NativeFace(wordmark, size, weight, italic).reserve(gid)
            if bearing:
                table['\ue001'] = bearing
        result[key] = [minimum, table]
    return result


def garamond_profiles(manifest, directory):
    profiles = {}
    for key, spec in json.loads(manifest.read_text()).items():
        em, italic = spec['size'], spec['style'] == 'italic'
        weight = 500 if em == 36 and spec['weight'] < 700 else spec['weight']
        style = 'Italic' if italic else 'Regular'
        source = directory / ('EBGaramond-' + ('Italic-' if italic else '') + 'VariableFont_wght.ttf')
        draw = manifest.parent.parent / 'weft-fallback' / f'WeftGaramond{style}-{em}-{weight}.woff2'
        with TTFont(source) as reference, TTFont(draw) as drawing:
            # Fontconfig supplies this family through a named face index.
            # Opening that instance differs from applying wght after creation.
            index = 0 if weight == 400 else next(
                (i + 1) << 16 for i, instance in enumerate(reference['fvar'].instances)
                if instance.coordinates['wght'] == weight
            )
            face = NativeFace(source, em, weight, italic, face_index=index)
            cmap = reference.getBestCmap()
            reserves = {}
            for cp in sorted(drawing.getBestCmap()):
                value = face.reserve(reference.getGlyphID(cmap[cp]))
                if value:
                    reserves[chr(cp)] = value
            profiles[key] = reserves
    return profiles


def pack(values):
    runs = bytearray()
    for value, group in itertools.groupby(values):
        count = sum(1 for _ in group)
        while count >= 128:
            runs.append((count & 127) | 128)
            count >>= 7
        runs.extend((count, value))
    prefix, data = ('r', runs) if len(runs) < len(values) else ('b', values)
    return prefix + base64.b64encode(data).decode('ascii')


def checked_fallback_sources(mapping):
    paths = {}
    for family, (name, digest, _) in SHAPING_SOURCES.items():
        if family not in mapping:
            raise ValueError(f'Missing pinned source for {name}')
        path = Path(mapping[family])
        if sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f'Unexpected source for {name}; the bearing table must use the shaping collection glyph order')
        paths[family] = path
    return paths


def fallback_profiles(paths):
    profiles, payloads, indices = {}, [], {}
    # Keep the established packed payload order stable between rebuilds.
    for family in ('Fallback', 'Hebrew', 'Arabic', 'Devanagari', 'LaoLooped', 'ThaiLooped',
                   'Mono', 'Japanese', 'Korean', 'Chinese', 'Emoji'):
        path = paths[family]
        profiles[family] = {}
        for size in (32, 36, 46, 64):
            for bold, italic in itertools.product((False, True), repeat=2):
                if bold:
                    weight = 800 if size == 36 else 700
                else:
                    weight = 500 if size == 36 else 300 if size == 64 and italic else 400
                axes = [weight]
                if size == 64 and not bold and not italic and family in ('Fallback', 'Devanagari'):
                    axes.append(300)
                for axis in axes:
                    face = NativeFace(path, size, weight, italic, axis)
                    packed = pack(bytes(face.reserve(i) for i in range(face.face.num_glyphs)))
                    if packed not in indices:
                        indices[packed] = len(payloads)
                        payloads.append(packed)
                    profiles[family][f'{size}/{axis}/{int(italic)}'] = indices[packed]
    return {'profiles': profiles, 'data': payloads}


def save(path, data):
    path.write_text(json.dumps(data, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--primary-dir', type=Path)
    parser.add_argument('--garamond-dir', type=Path)
    parser.add_argument('--manifest', type=Path, default=Path('apps/web/static/fonts/weft-text/faces.json'))
    parser.add_argument('--fallback-sources', type=Path, help='JSON mapping family names to pinned local source paths')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if freetype.version() != (2, 14, 3):
        parser.error('regeneration requires the reference FreeType 2.14.3 build')
    if not any((args.primary_dir, args.fallback_sources, args.garamond_dir)):
        parser.error('provide at least one reference source directory or --fallback-sources')
    paths = checked_fallback_sources(json.loads(args.fallback_sources.read_text())) if args.fallback_sources else None
    if args.primary_dir:
        save(args.output / 'primary-terminal-bearings.json', primary_profiles(args.manifest, args.primary_dir))
    if args.garamond_dir:
        save(args.output / 'garamond-terminal-bearings.json', garamond_profiles(args.manifest, args.garamond_dir))
    if paths:
        save(args.output / 'fallback-terminal-bearings.json', fallback_profiles(paths))

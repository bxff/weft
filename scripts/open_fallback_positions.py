"""Freeze a variable OpenType layout at its native 26.6 shaping scale."""

from copy import deepcopy
from io import BytesIO
from math import floor

import uharfbuzz as hb
from fontTools.ttLib import TTFont
from fontTools.ttLib.tables import otTables
from fontTools.varLib.varStore import VarStoreInstancer


class OpenFallbackPositioning:
    def __init__(self, source, weight):
        binary = BytesIO()
        source.save(binary)
        self.source = source
        self.source_data = binary.getvalue()
        self.design = hb.Font(hb.Face(self.source_data))
        self.design.set_variations({"wght": weight})
        axes = source["fvar"].axes
        location = dict(zip((axis.axisTag for axis in axes), self.design.get_var_coords_normalized()))
        store = getattr(source["GDEF"].table, "VarStore", None)
        self.variations = VarStoreInstancer(store, axes, location) if store else None

    def outline_widths(self, weight):
        # Qt's nominal advance follows FreeType's outline phantom points.
        # HVAR can round a different intermediate quantity at non-default weights.
        import freetype

        source = TTFont(BytesIO(self.source_data))
        if "HVAR" in source:
            del source["HVAR"]
        binary = BytesIO()
        source.save(binary)
        face = freetype.Face(BytesIO(binary.getvalue()))
        face.set_var_design_coords([
            weight if axis.axisTag == "wght" else axis.defaultValue for axis in source["fvar"].axes
        ])
        face.set_pixel_sizes(0, 32)
        widths = {}
        for index, name in enumerate(self.source.getGlyphOrder()):
            face.load_glyph(index, freetype.FT_LOAD_NO_HINTING | freetype.FT_LOAD_LINEAR_DESIGN)
            widths[name] = face.glyph.linearHoriAdvance
        return widths

    def compile(self, target, compact_marks=False):
        scale = target["head"].unitsPerEm / self.source["head"].unitsPerEm

        def ticks(value):
            return floor(value * scale + 0.5)

        def device_ticks(device):
            if device is None:
                return 0
            if device.DeltaFormat != 0x8000:
                raise ValueError("Expected a variable-font Device table")
            return ticks(self.variations[(device.StartSize << 16) | device.EndSize])

        def relative_anchor(base, mark):
            if base is None:
                return None
            anchor = otTables.Anchor()
            anchor.Format = 1
            for axis in ("X", "Y"):
                coordinate = axis + "Coordinate"
                device = axis + "DeviceTable"
                # The shaper rounds the design-coordinate difference once.
                # Device adjustments for each anchor have already been rounded.
                position = ticks(getattr(base, coordinate) - getattr(mark, coordinate))
                position += device_ticks(getattr(base, device, None))
                position -= device_ticks(getattr(mark, device, None))
                setattr(anchor, coordinate, position)
            return anchor

        def compact_mark_columns(subtable, marks, bases, field):
            # Most marks in a source class have the same rounding error across
            # all bases, up to a constant that fits in the mark's own anchor.
            # Share exactly those columns. This keeps large GPOS tables small.
            rows = [getattr(base, field) for base in bases]
            coordinates = lambda a: (a.XCoordinate, a.YCoordinate)
            samples = [sorted({coordinates(row[c]) for row in rows if row[c]})
                       for c in range(subtable.ClassCount)]

            def native_anchor(source, adjustment):
                anchor = otTables.Anchor()
                anchor.Format = 1
                for axis, correction in zip(("X", "Y"), adjustment):
                    field = axis + "Coordinate"
                    delta = device_ticks(getattr(source, axis + "DeviceTable", None))
                    setattr(anchor, field, ticks(getattr(source, field)) + delta + correction)
                return anchor

            columns = {}
            corrections = []
            for mark in marks.MarkRecord:
                old_class = mark.Class
                mx, my = coordinates(mark.MarkAnchor)
                phase = [(ticks(x - mx) - ticks(x) + ticks(mx),
                          ticks(y - my) - ticks(y) + ticks(my))
                         for x, y in samples[old_class]]
                dx, dy = phase[0] if phase else (0, 0)
                relative = tuple((x - dx, y - dy) for x, y in phase)
                key = old_class, relative
                if key not in columns:
                    columns[key] = len(columns)
                    corrections.append((old_class, dict(zip(samples[old_class], relative))))
                mark.Class = columns[key]
                mark.MarkAnchor = native_anchor(mark.MarkAnchor, (-dx, -dy))
            for base, row in zip(bases, rows):
                anchors = []
                for source_class, adjustment in corrections:
                    a = row[source_class]
                    anchors.append(native_anchor(a, adjustment[coordinates(a)]) if a else None)
                setattr(base, field, anchors)
            subtable.ClassCount = len(columns)

        def compile_marks(subtable, marks, bases, field):
            if compact_marks:
                compact_mark_columns(subtable, marks, list(bases), field)
                return
            # Different marks in the same source class can quantize differently.
            # Give each its own column containing the rounded relative position.
            records = marks.MarkRecord
            for base in bases:
                anchors = getattr(base, field)
                setattr(base, field, [relative_anchor(anchors[r.Class], r.MarkAnchor) for r in records])
            for index, record in enumerate(records):
                record.Class = index
                record.MarkAnchor = relative_anchor(record.MarkAnchor, record.MarkAnchor)
            subtable.ClassCount = len(records)

        def compile_value(record):
            if record is None:
                return
            for axis in ("X", "Y"):
                for attr, suffix in (("Placement", "PlaDevice"), ("Advance", "AdvDevice")):
                    field = axis + attr
                    device = axis + suffix
                    if hasattr(record, field) or hasattr(record, device):
                        position = ticks(getattr(record, field, 0))
                        setattr(record, field, position + device_ticks(getattr(record, device, None)))
                    if hasattr(record, device):
                        delattr(record, device)

        def static_format(value_format):
            # Static fields replace the corresponding variable Device fields.
            return (value_format & 0xF) | (value_format >> 4)

        gpos = deepcopy(self.source["GPOS"])
        for lookup in gpos.table.LookupList.Lookup:
            for subtable in lookup.SubTable:
                kind = lookup.LookupType
                if kind == 9:
                    kind = subtable.ExtensionLookupType
                    subtable = subtable.ExtSubTable
                if kind == 1:
                    values = subtable.Value if subtable.Format == 2 else [subtable.Value]
                    for value in values:
                        compile_value(value)
                    subtable.ValueFormat = static_format(subtable.ValueFormat)
                elif kind == 2:
                    if subtable.Format == 1:
                        rows = (pair_set.PairValueRecord for pair_set in subtable.PairSet)
                    else:
                        rows = (record.Class2Record for record in subtable.Class1Record)
                    for row in rows:
                        for pair in row:
                            compile_value(pair.Value1)
                            compile_value(pair.Value2)
                    subtable.ValueFormat1 = static_format(subtable.ValueFormat1)
                    subtable.ValueFormat2 = static_format(subtable.ValueFormat2)
                elif kind == 4:
                    compile_marks(subtable, subtable.MarkArray, subtable.BaseArray.BaseRecord, "BaseAnchor")
                elif kind == 5:
                    components = (component for ligature in subtable.LigatureArray.LigatureAttach
                                  for component in ligature.ComponentRecord)
                    compile_marks(subtable, subtable.MarkArray, components, "LigatureAnchor")
                elif kind == 6:
                    compile_marks(subtable, subtable.Mark1Array, subtable.Mark2Array.Mark2Record, "Mark2Anchor")
                elif kind not in (7, 8):
                    raise ValueError(f"Unhandled GPOS lookup {kind}")
        target["GPOS"] = gpos

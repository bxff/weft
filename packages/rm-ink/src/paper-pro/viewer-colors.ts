import { DataStream, Pen, PenColor, TagType } from "@weft/rm-format";

export type Rgb = readonly [number, number, number];
export type Rgba = readonly [...Rgb, number];

const paperProPalette: Partial<Record<PenColor, Rgba>> = {
  [PenColor.BLACK]: [0, 0, 0, 255],
  [PenColor.GRAY]: [144, 144, 144, 255],
  [PenColor.WHITE]: [255, 255, 255, 255],
  [PenColor.YELLOW]: [255, 237, 117, 255],
  [PenColor.GREEN]: [172, 255, 133, 255],
  [PenColor.PINK]: [242, 158, 255, 255],
  [PenColor.BLUE]: [0, 0, 255, 255],
  [PenColor.RED]: [255, 0, 0, 255],
  [PenColor.GRAY_OVERLAP]: [0, 0, 0, 64],
  [PenColor.GREEN_2]: [0, 255, 0, 255],
  [PenColor.CYAN]: [0, 255, 255, 255],
  [PenColor.MAGENTA]: [255, 0, 255, 255],
  [PenColor.YELLOW_2]: [255, 255, 0, 255],
  [PenColor.HIGHLIGHTER_BLUE]: [190, 234, 254, 255],
  [PenColor.HIGHLIGHTER_ORANGE]: [255, 195, 140, 255],
  [PenColor.HIGHLIGHTER_GRAY]: [199, 199, 198, 255],
};

/** v6 preserves custom ARGB as tag 8 on pen strokes and tag 10 on glyphs. */
export function readViewerInkArgb(
  extraValueData: Uint8Array,
  tag: 8 | 10 = 8,
): number | undefined {
  const data = new DataStream(extraValueData);
  if (!data.checkTag(tag, TagType.Byte4)) return undefined;
  data.readTag(tag, TagType.Byte4);
  return data.remaining() >= 4 ? data.readUint32() : undefined;
}

export function lookupViewerColor(
  tool: Pen,
  color: PenColor,
  customArgb?: number,
): Rgba | undefined {
  if (color === PenColor.HIGHLIGHT) {
    // The v6 line reader initializes a missing tag 8 to transparent black.
    // Glyph ranges use a separate field and a different default below.
    if (customArgb === undefined) return [0, 0, 0, 0];
    return [
      (customArgb >>> 16) & 255,
      (customArgb >>> 8) & 255,
      customArgb & 255,
      customArgb >>> 24,
    ];
  }
  return paperProPalette[
    (tool === Pen.HIGHLIGHTER_1 || tool === Pen.HIGHLIGHTER_2) && color === PenColor.BLACK
      ? PenColor.YELLOW
      : color
  ];
}

/** Native glyphs use the highlighter palette, with tag 10 only for
 * custom color. An absent custom color and unknown indices paint black. */
export function viewerGlyphColor(color: PenColor, argb?: number): Rgba {
  if (color === PenColor.HIGHLIGHT && argb === undefined) return [0, 0, 0, 255];
  return lookupViewerColor(Pen.HIGHLIGHTER_2, color, argb) ?? [0, 0, 0, 255];
}

export function viewerInkColor(tool: Pen, color: PenColor, customArgb?: number): Rgba {
  const entry = lookupViewerColor(tool, color, customArgb);
  if (!entry)
    throw new Error(
      `Viewer color ${color} for tool ${tool} has no verified palette entry`,
    );
  return entry;
}

// For a fully opaque color with binary RGB channels, each colored channel of a source-over span
// is either its coverage or zero. Its monochrome mask can composite over text.
export function paperProMaskColor(tool: Pen, color: PenColor, argb?: number): number | undefined {
  if (tool !== Pen.FINELINER_1 && tool !== Pen.FINELINER_2 &&
      tool !== Pen.SOLID_PEN && tool !== Pen.RESERVED_PEN && tool !== Pen.CALLIGRAPHY) return;
  const rgba = lookupViewerColor(tool, color, argb);
  if (!rgba) return;
  const [r, g, b, a] = rgba;
  if (a !== 255 || [r, g, b].some(c => c !== 0 && c !== 255)) return;
  return (r << 16) | (g << 8) | b;
}

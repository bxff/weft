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
};

/** The v6 line parser preserves optional tag 8 in its trailing bytes. */
export function readViewerInkArgb(
  extraValueData: Uint8Array,
): number | undefined {
  const data = new DataStream(extraValueData);
  if (!data.checkTag(8, TagType.Byte4)) return undefined;
  data.readTag(8, TagType.Byte4);
  return data.remaining() >= 4 ? data.readUint32() : undefined;
}

export function lookupViewerColor(
  tool: Pen,
  color: PenColor,
  customArgb?: number,
): Rgba | undefined {
  if (color === PenColor.HIGHLIGHT && customArgb !== undefined) {
    return [
      (customArgb >>> 16) & 255,
      (customArgb >>> 8) & 255,
      customArgb & 255,
      customArgb >>> 24,
    ];
  }
  return paperProPalette[
    tool === Pen.HIGHLIGHTER_2 && color === PenColor.BLACK
      ? PenColor.YELLOW
      : color
  ];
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
  if (tool !== Pen.FINELINER_1 && tool !== Pen.FINELINER_2 && tool !== Pen.CALLIGRAPHY) return;
  const rgba = lookupViewerColor(tool, color, argb);
  if (!rgba) return;
  const [r, g, b, a] = rgba;
  if (a !== 255 || [r, g, b].some(c => c !== 0 && c !== 255)) return;
  return (r << 16) | (g << 8) | b;
}

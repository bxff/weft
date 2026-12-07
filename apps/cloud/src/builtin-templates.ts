/**
 * Fallback DSL for the built-in patterns Xochitl generates without template
 * files. Measurements are in Paper Pro ink coordinates from native exports.
 */

type Orientation = "portrait" | "landscape";
const ruleStroke = { strokeColor: "#bfbfbf", strokeWidth: 0.5 };

function hexagon(
  name: string,
  orientation: Orientation,
  side: number,
  column: number,
  vertexX: number,
  top: number,
) {
  const half = column / 2;
  return {
    name,
    author: "weft-builtin",
    templateVersion: "1.0.0",
    formatVersion: 1,
    categories: ["Grids"],
    orientation,
    items: [{
      type: "group",
      boundingBox: { x: `paperOriginX + ${vertexX}`, y: top, width: column, height: side * 3 },
      repeat: { rows: "infinite", columns: "infinite" },
      children: [{
        type: "path",
        ...ruleStroke,
        // Each edge belongs to just one repeat cell.
        data: [
          "M", -half, 0, "L", 0, side / 2, "L", half, 0,
          "M", 0, side / 2, "L", 0, side * 1.5,
          "M", 0, side * 1.5, "L", half, side * 2, "L", column, side * 1.5,
          "M", half, side * 2, "L", half, side * 3,
        ],
      }],
    }],
  };
}

interface CalligraphyGeometry {
  firstRule: number;
  row: number;
  ruleGap: number;
  dashInset: number;
  firstSlant: number;
  slantRun: number;
  slantSteps: number[];
}

function calligraphy(name: string, orientation: Orientation, geometry: CalligraphyGeometry) {
  const { firstRule, row, ruleGap, dashInset, firstSlant, slantRun, slantSteps } = geometry;
  const height = ruleGap * 3;
  let slantX = 0;
  const slants = slantSteps.map(step => {
    const x = slantX;
    slantX += step;
    return ["M", x, height, "L", x + slantRun, 0];
  }).flat();
  return {
    name,
    author: "weft-builtin",
    templateVersion: "1.0.0",
    formatVersion: 1,
    categories: ["Lines"],
    orientation,
    items: [{
      type: "group",
      boundingBox: {
        x: "paperOriginX", y: firstRule, height: row,
        width: orientation === "landscape" ? "templateWidth" : "templateHeight",
      },
      repeat: { rows: "down" },
      children: [
        {
          type: "path",
          ...ruleStroke,
          strokeDashArray: [6.5, 8.5],
          data: [
            "M", dashInset, 0, "L", "parentWidth", 0,
            "M", dashInset, ruleGap, "L", "parentWidth", ruleGap,
            "M", dashInset, height, "L", "parentWidth", height,
          ],
        },
        {
          type: "path",
          ...ruleStroke,
          data: ["M", 0, ruleGap * 2, "L", "parentWidth", ruleGap * 2],
        },
        {
          type: "group",
          boundingBox: { x: firstSlant, y: 0, width: slantX, height },
          repeat: { columns: "right" },
          children: [{ type: "path", ...ruleStroke, data: slants }],
        },
      ],
    }],
  };
}

const BUILTINS: Record<string, object> = {
  "P Hexagon large": hexagon("Hexagon large", "portrait", 64.8, 112.1, -46.05, -147.4),
  "P Hexagon medium": hexagon("Hexagon medium", "portrait", 50.6, 87.8, 13.9, -138),
  "P Hexagon small": hexagon("Hexagon small", "portrait", 25.3, 43.9, 13.95, -55.2),
  "LS Hexagon large": hexagon("Hexagon large", "landscape", 64.8, 112.1, -46.05, -147.4),
  "LS Hexagon medium": hexagon("Hexagon medium", "landscape", 50.6, 87.8, 13.9, -138),
  "LS Hexagon small": hexagon("Hexagon small", "landscape", 25.3, 43.9, 13.95, -55.2),
  "P Calligraphy large": calligraphy("Calligraphy large", "portrait", {
    firstRule: 65, row: 195, ruleGap: 48, dashInset: 5, firstSlant: 21.5, slantRun: 72, slantSteps: [72],
  }),
  "P Calligraphy medium": calligraphy("Calligraphy medium", "portrait", {
    firstRule: 99, row: 157.5, ruleGap: 40.2, dashInset: 0, firstSlant: -35, slantRun: 57, slantSteps: [45, 44],
  }),
  "LS Calligraphy large": calligraphy("Calligraphy large", "landscape", {
    firstRule: 61, row: 195, ruleGap: 48, dashInset: 5, firstSlant: 39, slantRun: 72, slantSteps: [72],
  }),
  "LS Calligraphy medium": calligraphy("Calligraphy medium", "landscape", {
    firstRule: 64, row: 159, ruleGap: 40.6, dashInset: 12, firstSlant: 0, slantRun: 57, slantSteps: [45, 44],
  }),
};

/** The fallback DSL for a fileless built-in, or null. */
export function builtinTemplate(name: string): object | null {
  return BUILTINS[name] ?? null;
}

/** Picker entries for the built-ins, shaped like store.listTemplates rows. */
export function builtinTemplateList(): {
  name: string;
  kind: "json";
  displayName: string;
  orientation: string | null;
  categories: string[];
}[] {
  return Object.entries(BUILTINS).map(([name, t]) => {
    const v = t as { name?: string; orientation?: string; categories?: string[] };
    return {
      name,
      kind: "json" as const,
      displayName: v.name ?? name,
      orientation: v.orientation ?? null,
      categories: v.categories ?? [],
    };
  });
}

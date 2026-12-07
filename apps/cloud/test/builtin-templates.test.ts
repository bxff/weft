/**
 * The weft-authored fallbacks for xochitl's PROCEDURAL templates must render
 * through the same DSL interpreter the web underlay uses, at the geometry
 * measured from native Paper Pro exports.
 */
import { describe, expect, test } from "bun:test";
import { renderTemplateSvg, type RmTemplate } from "@weft/rm-ink";
import { builtinTemplate, builtinTemplateList } from "../src/builtin-templates";

describe("builtin templates", () => {
  test("every builtin renders to a non-trivial SVG", () => {
    for (const entry of builtinTemplateList()) {
      const tpl = builtinTemplate(entry.name) as RmTemplate;
      const svg = renderTemplateSvg(tpl, { width: 1404, height: 1872 });
      const paths = (svg.match(/<path /g) ?? []).length;
      expect(paths).toBeGreaterThan(20);
    }
  });

  test("P Hexagon large matches the device-measured column pitch", () => {
    const tpl = builtinTemplate("P Hexagon large") as RmTemplate;
    const svg = renderTemplateSvg(tpl, { width: 1620, height: 2160, viewportX: -270, viewportWidth: 2160 });
    const xs = [...svg.matchAll(/translate\((-?[\d.]+) /g)]
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
    const uniq = [...new Set(xs)];
    expect(uniq.length).toBeGreaterThan(8);
    for (let i = 1; i < uniq.length; i++) {
      const gap = uniq[i]! - uniq[i - 1]!;
      if (gap < 1) continue; // same column
      // SVG translations are rounded to a tenth of an ink unit.
      expect(Math.abs(gap - 112.1)).toBeLessThan(0.101);
    }
    expect(svg).toContain("translate(-316.1 -147.4)");
  });

  test("P Calligraphy large repeats the measured dashed rules and slants down the page", () => {
    const tpl = builtinTemplate("P Calligraphy large") as RmTemplate;
    const svg = renderTemplateSvg(tpl, {
      width: 1620, height: 2160, viewportX: -270, viewportWidth: 2160, fillHeight: 3300,
    });
    expect(svg).toContain('stroke-dasharray="6.5 8.5" transform="translate(-270.0 65.0)"');
    expect(svg).toContain('stroke-dasharray="6.5 8.5" transform="translate(-270.0 3185.0)"');
    expect(svg).toContain('d="M 0.0 144.0 L 72.0 0.0"');
    expect(svg).toContain('transform="translate(-248.5 65.0)"');
  });
});

import { expect, test } from "bun:test";
import { inspectPdf, MAX_PDF_BYTES, MAX_PDF_PAGES, uniquePdfMatches } from "../src/pdf-pages";
import { pdfObjects } from "../../../e2e/pdf-fixture";

function pdf(
  contents: string[],
  { page = "", parent = "", catalog = "", resource = "", inherited = false } = {},
) {
  const props = "/MediaBox [0 0 300 400] /Resources 3 0 R";
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
    `<< /Type /Pages /Kids [${contents.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${contents.length} ${inherited ? props : ""} ${parent} >>`,
    `<< ${resource} >>`,
  ];
  contents.forEach((paint, i) => {
    objects.push(`<< /Type /Page /Parent 2 0 R /Contents ${5 + i * 2} 0 R ${inherited ? "" : props} ${page} >>`);
    objects.push(`<< /Length ${paint.length} >>\nstream\n${paint}\nendstream`);
  });
  return pdfObjects(objects);
}
const paint = ["1 0 0 rg 0 0 10 10 re f", "0 1 0 rg 0 0 10 10 re f", "0 0 1 rg 0 0 10 10 re f"];

test("reordered pages keep their identity across inserted pages, renumbered objects and inherited geometry", async () => {
  const old = await inspectPdf(pdf(paint));
  const next = await inspectPdf(pdf([paint[2], "", paint[0], paint[1]], { inherited: true }));
  expect(old.every(hash => typeof hash === "string" && hash.length === 64)).toBe(true);
  expect(uniquePdfMatches(old, next)).toEqual([2, 3, 0]);
});

test("a duplicate in either PDF, or a page with no identity, never gets an automatic destination", async () => {
  const old = await inspectPdf(pdf([paint[0], paint[1], paint[1], paint[2]]));
  const next = await inspectPdf(pdf([paint[0], paint[0], paint[1], paint[2]]));
  expect(uniquePdfMatches([...old, null], [null, ...next])).toEqual([null, null, null, 4, null]);
});

test("page identity covers raw content, geometry, inherited resources, inline annotations and document output intents", async () => {
  const [base] = await inspectPdf(pdf([paint[0]]));
  for (const bytes of [
    pdf([paint[1]]), pdf([paint[0]], { parent: "/Rotate 90" }),
    pdf([paint[0]], { page: "/CropBox [0 0 300 399]" }), pdf([paint[0]], { page: "/UserUnit 2" }),
    pdf([paint[0]], { resource: "/ExtGState << /GS0 << /ca 0.5 >> >>" }),
    pdf([paint[0]], { page: "/Annots [<< /Type /Annot /Subtype /Square /Rect [0 0 10 10] >>]" }),
    pdf([paint[0]], { catalog: "/OutputIntents [<< /Type /OutputIntent /S /GTS_PDFA1 >>]" }),
  ]) {
    const [changed] = await inspectPdf(bytes);
    expect(changed).not.toBeNull();
    expect(changed).not.toBe(base);
  }
  const [rgb] = await inspectPdf(pdf([paint[0]], { resource: "/ColorSpace << /C [/Indexed /DeviceRGB 0 <414243>] >>" }));
  const [other] = await inspectPdf(pdf([paint[0]], { resource: "/ColorSpace << /C [/Indexed /DeviceRGB 0 <feff004100420043>] >>" }));
  expect(rgb).not.toBe(other);
});

test("forms, optional layer state, unknown catalog extensions and page-external references require review", async () => {
  for (const catalog of ["/AcroForm << /Fields [] >>", "/OCProperties << >>", "/Extensions << >>"]) {
    expect(await inspectPdf(pdf(paint, { catalog }))).toEqual([null, null, null]);
  }
  expect(await inspectPdf(pdf([paint[0]], { page: "/Annots [<< /Dest [4 0 R /Fit] >>]" }))).toEqual([null]);
});

test("typeset papers with bookmarks can match pages independently of named destinations", async () => {
  const catalog = "/Names << /Dests << /Names [(section) [4 0 R /Fit]] >> >> /OpenAction << /S /GoTo /D [4 0 R /Fit] >>";
  const old = await inspectPdf(pdf(paint, { catalog }));
  const next = await inspectPdf(pdf([paint[2], paint[0], paint[1]], { catalog }));
  expect(uniquePdfMatches(old, next)).toEqual([1, 2, 0]);
  expect(await inspectPdf(pdf([paint[0]], {
    catalog, page: "/Annots [<< /Subtype /Link /Rect [0 0 10 10] /Dest (section) >>]",
  }))).toEqual([null]);
});

test("rejects damaged, encrypted, empty, oversized and structurally inconsistent imports", async () => {
  const cyclic = pdfObjects(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 1 /Kids [2 0 R] >>"]);
  // A valid PDF with an empty user password still has an encryption dictionary.
  const badStream = pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>",
    "<< /Length 11 /Filter /FlateDecode >>\nstream\ninvalid pdf\nendstream",
  ]);
  const encrypted = await Bun.file(new URL("../../../fixtures/encrypted-blank-page.pdf", import.meta.url)).bytes();
  for (const bytes of [Buffer.alloc(0), Buffer.from("hello"), pdf([]), cyclic, encrypted, badStream,
    pdf([""], { parent: "/Rotate 5" }), pdf([""], { page: "/CropBox [0 0 0 400]" }),
    Buffer.alloc(MAX_PDF_BYTES + 1), pdf(new Array(MAX_PDF_PAGES + 1).fill(""))]) {
    await expect(inspectPdf(bytes)).rejects.toThrow();
  }
});

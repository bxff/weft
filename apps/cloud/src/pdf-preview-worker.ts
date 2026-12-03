import { PDFiumLibrary } from "@hyzyla/pdfium";
import { encode } from "jpeg-js";

const [, , path, index] = Bun.argv;
if (!path || index === undefined) process.exit(1);

try {
  const library = await PDFiumLibrary.init();
  const pdf = await library.loadDocument(await Bun.file(path).bytes());
  const page = pdf.getPage(Number(index));
  const { originalWidth: width, originalHeight: height } = page.getOriginalSize();
  if (!(width > 0 && height > 0 && width <= 100_000 && height <= 100_000)) process.exit(1);
  const limit = 1024;
  const scale = Math.min(2, limit / Math.max(width, height));
  const image = await page.render({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    render: async ({ width, height, data }) => encode({ width, height, data }, 70).data,
  });
  if (image.data.byteLength > 512 * 1024) process.exit(1);
  const header = new DataView(new ArrayBuffer(16));
  header.setFloat64(0, width);
  header.setFloat64(8, height);
  await Bun.write(Bun.stdout, new Blob([header.buffer, new Uint8Array(image.data)]));
} catch {
  process.exit(1);
}

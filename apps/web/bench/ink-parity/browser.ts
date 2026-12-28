import { join } from "node:path";
import { chromium, type Page } from "playwright";

async function bundle(file: string, worker = "") {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, file)],
    // Resolve module worker URLs on about:blank without starting a server.
    ...(worker && {
      define: { "import.meta.url": '"file:///"', INK_WORKER_URL: JSON.stringify(worker) },
      external: ["pdfjs-dist", "pdfjs-dist/*"],
    }),
    target: "browser",
    plugins: [
      {
        name: "retained-ink",
        setup(build) {
          build.onResolve({ filter: /retained-ops\.wasm\?url&inline$/ }, ({ resolveDir }) => ({
            path: join(resolveDir, "retained-ops.wasm"),
          }));
          build.onResolve({ filter: /@weft\/rm-ink\/native\/ink\.wasm\?url&inline$/ }, () => ({
            path: Bun.resolveSync("@weft/rm-ink/native/ink.wasm", import.meta.dir),
          }));
          build.onLoad({ filter: /(?:retained-ops|ink)\.wasm$/ }, async ({ path }) => ({
            contents:
              'export default "data:application/wasm;base64,' +
              Buffer.from(await Bun.file(path).bytes()).toString("base64") +
              '"',
            loader: "js",
          }));
        },
      },
    ],
  });
  if (!built.success) throw new AggregateError(built.logs);
  return built.outputs[0]!.text();
}

export async function openInkBrowser() {
  const script = await bundle("gpu-render.ts");
  const browser = await chromium.launch({
    channel: process.env.INK_CHROMIUM || "chromium",
    args: ["--enable-unsafe-swiftshader"],
  });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: script });
    return { browser, page };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export async function checkInkSurfaces(page: Page) {
  const url = (code: string) => "data:text/javascript;base64," + Buffer.from(code).toString("base64");
  const band = await bundle("../../src/lib/tldraw/ink-band.worker.ts");
  const worker = await bundle("worker-entry.ts", url(band));
  await page.context().setOffline(true);
  let replies = 0;
  page.on("console", (message) => {
    if (message.text() === "Ink band ready") replies++;
  });
  await page.addScriptTag({ type: "module", content: await bundle("worker-render.tsx", url(worker)) });
  // Inline modules can still be evaluating when addScriptTag returns.
  await page.waitForFunction(() =>
    typeof window.checkInkWorker === "function" && typeof window.checkInkCover === "function");
  await page.evaluate(() => window.checkInkWorker());
  // The dense scene, its colour change and its turn must all finish both bands.
  if (replies !== 6) throw Error("Expected six completed ink bands, got " + replies);
  await page.evaluate(() => window.checkInkCover());
}

import { join } from "node:path";
import { chromium } from "playwright";

export async function openInkBrowser() {
  const root = import.meta.dir;
  const built = await Bun.build({
    entrypoints: [join(root, "gpu-render.ts")],
    target: "browser",
    plugins: [
      {
        name: "retained-ink",
        setup(build) {
          build.onResolve({ filter: /retained-ops\.wasm\?url&inline$/ }, ({ resolveDir }) => ({
            path: join(resolveDir, "retained-ops.wasm"),
          }));
          build.onLoad({ filter: /retained-ops\.wasm$/ }, async ({ path }) => ({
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
  const browser = await chromium.launch({
    channel: process.env.INK_CHROMIUM || "chromium",
    args: ["--enable-unsafe-swiftshader"],
  });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: await built.outputs[0].text() });
    return { browser, page };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

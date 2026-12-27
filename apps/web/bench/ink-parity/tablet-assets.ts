// Inspect the same in-memory bytes that tablet.py will put in the ZIP.
import init, {
  guest_assets,
  valid_asset_filename,
  valid_image,
} from "../../../../device/target/revisions/weft_revisions.js";

const wasm = new URL(
  "../../../../device/target/revisions/weft_revisions_bg.wasm",
  import.meta.url,
);
await init({ module_or_path: await Bun.file(wasm).arrayBuffer() });

const entries: [string, string][] = await Bun.stdin.json();
const assets = entries.map(([name, encoded]) => {
  const bytes = Buffer.from(encoded, "base64");
  if (!name.endsWith(".rm")) {
    if (!valid_image(name, bytes)) throw Error(`${name}: invalid image`);
    return [];
  }
  try {
    const names = [...new Set(guest_assets(bytes))];
    if (!names.every(valid_asset_filename))
      throw Error("invalid image filename");
    return names;
  } catch (error) {
    throw Error(`${name}: ${error}`);
  }
});
console.log(JSON.stringify(assets));

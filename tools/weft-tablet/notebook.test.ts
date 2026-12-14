import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCloud } from "../../apps/cloud/src/server";
import { RmDocument } from "../../packages/rm-format/src/index";
import {
  Changes,
  init,
  Library,
  MemoryStorage,
} from "../../device/revisions/client";
import { strokeLines } from "./notebook";

test("normalized drawing coordinates map to native page space", () => {
  const [line] = strokeLines([
    {
      points: [
        [0, 0],
        [0.5, 0.5],
        [1, 1],
      ],
    },
  ]);
  expect(line!.points.map(({ x, y }) => [x, y])).toEqual([
    [-702, 0],
    [0, 936],
    [702, 1872],
  ]);
  expect(() => strokeLines([{ points: [[-1, 0]] }])).toThrow();
  expect(() =>
    strokeLines([{ points: [[0, 0]], color: "constructor" }]),
  ).toThrow();
});

test("make-rm generates a native page for an encrypted notebook", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "weft-notebook-test-"));
  const author = crypto.randomUUID();
  const input = [
    {
      points: [
        [0.1, 0.2],
        [0.8, 0.6],
      ],
    },
  ];
  const entry = join(import.meta.dir, "notebook.ts");
  const strokes = join(tmp, "stroke.json");
  const page = join(tmp, "page.rm");
  const make = (output: string) =>
    Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      entry,
      "make-rm",
      strokes,
      output,
      "--id",
      author,
    ]);
  let ink: Uint8Array<ArrayBuffer>;
  try {
    await Bun.write(strokes, JSON.stringify(input));
    const generated = make(page);
    expect(generated.exitCode).toBe(0);
    ink = await Bun.file(page).bytes();
    expect(JSON.parse(generated.stdout.toString())).toEqual({
      file: page,
      bytes: ink.length,
      strokes: 1,
    });
    expect(make("-").stdout).toEqual(Buffer.from(ink));
    await Bun.write(strokes, "[]");
    expect(make(page).exitCode).toBe(1);
    expect(await Bun.file(page).bytes()).toEqual(ink);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  await init({
    module_or_path: await Bun.file(
      join(
        import.meta.dir,
        "../../device/target/revisions/weft_revisions_bg.wasm",
      ),
    ).arrayBuffer(),
  });
  const relay = startCloud({ port: 0, testLocal: true });
  const origin = "http://127.0.0.1:" + relay.port;
  const { key } = relay.store.mintApiKey("owner", "fixtures");
  const token = async () => key;
  try {
    const library = await Library.create(origin, token, new MemoryStorage());
    const id = await library.createItem("notebook", "Scratch");
    expect(await library.createItem("notebook", "Scratch", "", id)).toBe(id);
    await expect(
      library.createItem("notebook", "Different", "", id),
    ).rejects.toThrow("already in use");
    const { book, tip } = await library.open(id);
    const name = (await book.pages(tip))[0]!;
    const path = name + "/ink";
    const put = (base: string, previous: Uint8Array, next: Uint8Array) => {
      const change = new Changes();
      change.put(path, previous, next);
      return book.saveEdit(base, change);
    };
    const first = await put(tip, (await book.read(tip, path))!, ink);
    const scene = RmDocument.parse(ink);
    scene.appendLines(strokeLines(input), { authorUuid: author });
    const second = await put(first, ink, scene.serialize());
    await expect(put(first, ink, scene.serialize())).rejects.toThrow(
      "Page changed",
    );
    await book.saveText(second, name, "Developer fixture");
    expect(await book.syncEditor()).toEqual([]);
    const backup = library.keyFile;
    book.close();
    library.close();

    const copy = await Library.recover(
      backup,
      origin,
      token,
      new MemoryStorage(),
    );
    const { book: reader, tip: current } = await copy.open(id);
    expect(await reader.read(first, path)).toEqual(ink);
    expect(await reader.text(current, name)).toBe("Developer fixture");
    const result = RmDocument.parse((await reader.read(current, path))!);
    expect(
      [...result.tree().walk()].filter(([, item]) => item.kind === "line"),
    ).toHaveLength(2);
    expect([...result.authorTable().values()]).toContain(author);
    reader.close();
    copy.close();
  } finally {
    relay.stop();
    relay.store.close();
  }
});

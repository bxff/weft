import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCloud } from "../../apps/cloud/src/server";
import { RmDocument } from "../../packages/rm-format/src/index";
import { encodeSnapshot } from "../../packages/sync-engine/src/index";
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

test("creates and imports into a relay notebook, then appends revision-aware ink and text", async () => {
  const previous = process.env.CLOUD_DEV_USER;
  const previousHost = process.env.HOST;
  process.env.CLOUD_DEV_USER = "1";
  process.env.HOST = "127.0.0.1";
  const relay = startCloud({ port: 0, db: ":memory:" });
  const tmp = await mkdtemp(join(tmpdir(), "weft-notebook-test-"));
  try {
    const origin = `http://127.0.0.1:${relay.port}`;
    const session = "dev:private-cli-test";
    const response = await fetch(origin + "/api/keys", {
      method: "POST",
      headers: {
        authorization: "Bearer " + session,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(response.ok).toBe(true);
    const { key } = (await response.json()) as { key: string };
    const entry = join(import.meta.dir, "notebook.ts");
    const exec = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, entry, ...args], {
        env: {
          ...process.env,
          WEFT_URL: origin,
          WEFT_API_KEY: key,
          WEFT_SESSION_TOKEN: session,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [output, error, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { status, output, error };
    };
    const invoke = async (...args: string[]) => {
      const { status, output, error } = await exec(...args);
      if (status !== 0) throw Error(error);
      return JSON.parse(output);
    };
    const strokes = join(tmp, "stroke.json");
    const original = join(tmp, "import.rm");
    const downloaded = join(tmp, "download.rm");
    const text = join(tmp, "text.txt");
    await Bun.write(
      strokes,
      JSON.stringify([
        {
          points: [
            [0.1, 0.2],
            [0.8, 0.6],
          ],
        },
      ]),
    );
    await Bun.write(text, "Developer fixture");
    await invoke("make-rm", strokes, original);
    const requestId = crypto.randomUUID();
    const broken = join(tmp, "broken.rm");
    const valid = new Uint8Array(await Bun.file(original).arrayBuffer());
    for (let length = 1; length <= 7; length++) {
      await Bun.write(broken, Buffer.concat([valid, Buffer.alloc(length)]));
      const refusal = await exec(
        "import-rm",
        broken,
        "Bad fixture",
        "--request-id",
        crypto.randomUUID(),
      );
      expect(refusal.status).toBe(1);
    }
    expect((await invoke("list")).documents).toHaveLength(0);
    const first = await invoke(
      "import-rm",
      original,
      "Synthetic dev test",
      "--request-id",
      requestId,
    );
    expect(
      await invoke(
        "import-rm",
        original,
        "Synthetic dev test",
        "--request-id",
        requestId,
      ),
    ).toEqual(first);
    expect(
      (
        await exec(
          "import-rm",
          original,
          "Different input",
          "--request-id",
          requestId,
        )
      ).status,
    ).toBe(1);
    const catalog = await invoke("list");
    const id = first.id as string;
    const pageID = catalog.documents.find(
      (doc: { id: string }) => doc.id === id,
    ).pages[0].id as string;
    const { revision: base } = await invoke("rm-get", id, pageID, downloaded);
    const revision = (
      await invoke("append-strokes", id, pageID, strokes, "--revision", base)
    ).revision;
    expect(revision).not.toBe(base);
    expect(
      (await exec("append-strokes", id, pageID, strokes, "--revision", base))
        .status,
    ).toBe(1);
    await invoke("rm-get", id, pageID, downloaded);
    const withTwoLines = RmDocument.parse(
      await Bun.file(downloaded).arrayBuffer(),
    );
    const authors = [...withTwoLines.authorTable().values()];
    const publish = await fetch(
      origin + `/api/documents/${id}/pages/${pageID}/snapshot`,
      {
        method: "PUT",
        headers: { "x-api-key": key, "x-base-revision": revision },
        body: Buffer.from(
          encodeSnapshot(withTwoLines.serialize(), { shapes: [] }),
        ),
      },
    );
    expect(publish.ok).toBe(true);
    const opHead = (await invoke("rm-get", id, pageID, downloaded)).revision;
    expect(opHead).toMatch(/^ops:/);
    expect(
      (
        await invoke(
          "append-strokes",
          id,
          pageID,
          strokes,
          "--revision",
          opHead,
        )
      ).revision,
    ).not.toBe(opHead);
    await invoke("rm-get", id, pageID, downloaded);
    const appended = RmDocument.parse(await Bun.file(downloaded).arrayBuffer());
    expect([...appended.authorTable().values()]).toEqual(authors);
    const baseText = await invoke("text-get", id, pageID);
    expect(
      (
        await invoke(
          "text-put",
          id,
          pageID,
          text,
          "--revision",
          baseText.revision,
        )
      ).text,
    ).toBe("Developer fixture");
    await invoke("rm-get", id, pageID, downloaded);
    const page = RmDocument.parse(await Bun.file(downloaded).arrayBuffer());
    expect(
      [...page.tree().walk()].filter(([, value]) => value.kind === "line"),
    ).toHaveLength(3);
    expect(page.rootTextBlock).toBeTruthy();
  } finally {
    relay.stop();
    await rm(tmp, { recursive: true, force: true });
    if (previous === undefined) delete process.env.CLOUD_DEV_USER;
    else process.env.CLOUD_DEV_USER = previous;
    if (previousHost === undefined) delete process.env.HOST;
    else process.env.HOST = previousHost;
  }
});

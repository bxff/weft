import { expect, test } from "bun:test";
import { startCloud } from "../src/server";

function fixture() {
  const oldDev = process.env.CLOUD_DEV_USER;
  process.env.CLOUD_DEV_USER = "1";
  const server = startCloud({ port: 0 });
  const account = "move-owner", other = "other-owner";
  const ids = {
    source: crypto.randomUUID(), destination: crypto.randomUUID(),
    file: crypto.randomUUID(), nested: crypto.randomUUID(), child: crypto.randomUUID(),
    originalPage: crypto.randomUUID(), newPage: crypto.randomUUID(),
  };
  const folder = (id: string, parent = "") => ({ id, parent, type: "folder", name: id, lastModified: 100, pages: [] });
  const file = {
    id: ids.file, parent: ids.source, type: "notebook", name: "Original",
    pages: [{ id: ids.originalPage, template: "Blank" }], lastModified: 150,
    fieldStamps: { name: 141, parent: 142, [`t:${ids.originalPage}`]: 143 },
  };
  const documents = [folder(ids.source), folder(ids.destination), folder(ids.nested, ids.source),
    folder(ids.child, ids.nested), file];
  const seed = (docs = documents, user = account) => server.store.putDocuments(user, JSON.stringify({ documents: docs }));
  const read = (user = account) => JSON.parse(server.store.getDocuments(user)).documents as (typeof documents[number] & { deleted?: boolean })[];
  const base = `http://localhost:${server.port}`;
  const move = (body: unknown, auth: Record<string, string> = { authorization: `Bearer dev:${account}` }) => fetch(base + "/api/library/move", {
    method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(body),
  });
  const close = () => {
    server.stop();
    if (oldDev === undefined) delete process.env.CLOUD_DEV_USER;
    else process.env.CLOUD_DEV_USER = oldDev;
  };
  return { server, account, other, ids, file, documents, seed, read, move, close, base };
}

test("moves just the parent register on the live catalogue, without overwriting concurrent renames, pages or templates", async () => {
  const f = fixture();
  try {
    const { source, destination, file, nested, child, originalPage, newPage } = f.ids;
    f.seed();
    const request = { ids: [file, nested], source, destination };
    // After the client chose the items, the relay learned about a rename,
    // template change, removed page and new page before it receives the move.
    const edited = { ...f.file, name: "Updated on tablet", pages: [{ id: newPage, template: "Grid" }],
      coverPage: newPage, lastModified: 200, fieldStamps: { name: 200, parent: 201, [`t:${newPage}`]: 205 } };
    f.seed(f.documents.map(doc => doc.id === file ? edited : doc));
    const response = await f.move(request);
    expect(response.status).toBe(200);
    const docs = f.read();
    const current = docs.find(doc => doc.id === file) as typeof edited;
    expect(current).toEqual({ ...edited, parent: destination, fieldStamps: {
      ...edited.fieldStamps, parent: expect.any(Number),
    } });
    expect(current.fieldStamps.parent).toBeGreaterThan(201);
    expect(current.fieldStamps[`t:${originalPage}`]).toBeUndefined();
    expect(docs.find(doc => doc.id === nested)?.parent).toBe(destination);
    expect(docs.find(doc => doc.id === child)?.parent).toBe(nested);
    // Retrying the same move does not stamp or otherwise alter anything.
    expect((await f.move(request)).status).toBe(200);
    expect(f.read()).toEqual(docs);
  } finally { f.close(); }
});

test("rejects a stale or tombstoned item, excluded/trash paths and cycles, without changing any item", async () => {
  const f = fixture();
  try {
    const { source, destination, file, nested, child } = f.ids;
    const request = { ids: [file, nested], source, destination };
    const mutations: ((doc: typeof f.documents[number]) => typeof f.documents[number])[] = [
      doc => doc.id === file ? { ...doc, deleted: true } : doc,
      doc => doc.id === file ? { ...doc, parent: "trash" } : doc,
      doc => doc.id === file ? { ...doc, parent: "" } : doc,
      doc => doc.id === source ? { ...doc, deleted: true } : doc,
      doc => doc.id === destination ? { ...doc, deleted: true } : doc,
      doc => doc.id === destination ? { ...doc, parent: "trash" } : doc,
    ];
    for (const mutate of mutations) {
      f.seed(f.documents.map(mutate));
      const before = f.read();
      expect((await f.move(request)).status).toBe(409);
      expect(f.read()).toEqual(before);
    }
    f.seed();
    const before = f.read();
    expect((await f.move({ ...request, destination: child })).status).toBe(409);
    expect((await f.move({ ...request, destination: nested })).status).toBe(409);
    expect((await f.move({ ...request, source: destination })).status).toBe(409);
    for (const id of [source, destination, file]) {
      f.server.store.setSyncExclusions(f.account, [id]);
      expect((await f.move(request)).status).toBe(409);
      expect(f.read()).toEqual(before);
    }
  } finally { f.close(); }
});

test("requires an account session and uses only that account; rejects extra metadata and duplicate IDs", async () => {
  const f = fixture();
  try {
    const { source, destination, file } = f.ids;
    f.seed();
    const request = { ids: [file], source, destination };
    const before = f.read();
    const apiKey = f.server.store.mintApiKey(f.account, "library move");
    const device = f.server.store.mintDeviceToken(f.account, "tablet");
    expect((await f.move(request, {})).status).toBe(401);
    expect((await f.move(request, { "x-device-token": device })).status).toBe(403);
    expect((await f.move(request, { authorization: `Bearer ${apiKey.key}` })).status).toBe(403);
    expect((await f.move(request, { authorization: `Bearer dev:${f.other}` })).status).toBe(409);
    expect((await f.move({ ...request, name: "Do not overwrite" })).status).toBe(400);
    expect((await f.move({ ...request, ids: [file, file] })).status).toBe(400);
    expect(f.read()).toEqual(before);
    expect(f.read(f.other)).toEqual([]);
  } finally { f.close(); }
});

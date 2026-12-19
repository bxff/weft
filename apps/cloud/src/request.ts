/** Bound both declared and streamed bodies. Never buffer a rejected upload. */
export async function readBytes(req: Request, cap: number): Promise<Uint8Array> {
  const tooLarge = () => Response.json({ error: "too large" }, { status: 413 });
  if (Number(req.headers.get("content-length")) > cap) throw tooLarge();
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value.length) continue;
      if ((total += value.length) > cap) {
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  req.signal.throwIfAborted();
  if (chunks.length === 1) return chunks[0]!;
  return Buffer.concat(chunks, total);
}

export async function readJson(req: Request, cap: number): Promise<unknown> {
  const bytes = await readBytes(req, cap);
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw Response.json({ error: "invalid json" }, { status: 400 }); }
}

import type { SQL } from "bun";
import { createHash } from "node:crypto";
import {
  block, checkpoint, CHUNK, decode, type Entry, fail, intact, isId, length, objectsOf, order, PACK, proposed, ranges,
  type requested, sha, SLOTS, windows,
} from "./pack-codec";

export async function initializePacks(sql: SQL) {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS pack_streams (
      user_id text REFERENCES accounts(user_id) ON DELETE CASCADE,
      stream text COLLATE "C" CHECK(stream ~ '^[a-f0-9]{32}$'),
      shared boolean NOT NULL DEFAULT false,
      shared_closed boolean NOT NULL DEFAULT false,
      share_generation bigint,
      revision bigint NOT NULL DEFAULT 0 CHECK(revision >= 0),
      bytes bigint NOT NULL DEFAULT 0 CHECK(bytes >= 0),
      tag bytea CHECK(octet_length(tag) = 32),
      shared_snapshot boolean NOT NULL DEFAULT false,
      CONSTRAINT pack_streams_snapshot CHECK (NOT shared_snapshot OR (shared AND revision <= 1)),
      PRIMARY KEY(user_id,stream),
      CHECK((shared AND share_generation IS NOT NULL AND share_generation > 0)
         OR (NOT shared AND NOT shared_closed AND share_generation IS NULL))
    );
    -- Four small encrypted diagnostics per stream, outside edit history.
    CREATE TABLE IF NOT EXISTS pack_agreements (
      user_id text, stream text COLLATE "C",
      writer text COLLATE "C" CHECK(writer ~ '^[a-f0-9]{64}$'),
      generation bigint NOT NULL CHECK(generation >= 0),
      tag text COLLATE "C" NOT NULL CHECK(tag ~ '^[a-f0-9]{64}$'),
      sealed bytea NOT NULL CHECK(octet_length(sealed) BETWEEN 41 AND 512),
      seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY(user_id,stream,writer),
      FOREIGN KEY(user_id,stream) REFERENCES pack_streams ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS pack_writers (
      user_id text, stream text COLLATE "C",
      writer text COLLATE "C" CHECK(writer ~ '^[a-f0-9]{64}$'),
      coverage int8multirange NOT NULL DEFAULT '{}',
      PRIMARY KEY(user_id,stream,writer),
      FOREIGN KEY(user_id,stream) REFERENCES pack_streams ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS pack_runs (
      user_id text, stream text COLLATE "C", writer text COLLATE "C",
      prior bigint CHECK(prior >= 0),
      first_seq bigint CHECK(first_seq BETWEEN 1 AND 9007199254740991),
      n integer NOT NULL CHECK(n BETWEEN 1 AND 500),
      generation bigint NOT NULL CHECK(generation BETWEEN 0 AND 9007199254740991),
      evidence bytea STORAGE EXTERNAL NOT NULL,
      metadata bytea STORAGE EXTERNAL NOT NULL,
      bodies bytea STORAGE EXTERNAL NOT NULL,
      head_offsets integer[] NOT NULL,
      body_offsets integer[] NOT NULL,
      PRIMARY KEY(user_id,stream,prior,writer,first_seq),
      FOREIGN KEY(user_id,stream,writer) REFERENCES pack_writers ON DELETE CASCADE,
      CHECK((first_seq-1)/500 = (first_seq+n-2)/500 AND first_seq+n-1 <= 9007199254740991),
      CHECK(octet_length(evidence) = n*104),
      CHECK(n=1 OR octet_length(metadata)+octet_length(bodies)+n*112<=262144),
      CHECK(cardinality(head_offsets) = n+1 AND head_offsets[1] = 0 AND head_offsets[n+1] = octet_length(metadata)),
      CHECK(cardinality(body_offsets) = n+1 AND body_offsets[1] = 0 AND body_offsets[n+1] = octet_length(bodies))
    );
    CREATE TABLE IF NOT EXISTS pack_blocks (
      user_id text, stream text COLLATE "C", writer text COLLATE "C", bucket bigint,
      digest bytea NOT NULL CHECK(octet_length(digest) = 32),
      PRIMARY KEY(user_id,stream,writer,bucket),
      FOREIGN KEY(user_id,stream,writer) REFERENCES pack_writers ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS pack_objects (
      user_id text, stream text COLLATE "C", id text COLLATE "C" CHECK(id ~ '^[a-f0-9]{64}$'),
      generation bigint NOT NULL CHECK(generation >= 0),
      bytes bytea STORAGE EXTERNAL NOT NULL CHECK(octet_length(bytes) BETWEEN 1 AND 4194304),
      expires_at timestamptz,
      in_history boolean NOT NULL DEFAULT false,
      checkpoint_refs integer NOT NULL DEFAULT 0 CHECK(checkpoint_refs >= 0),
      active_refs bigint NOT NULL DEFAULT 0 CHECK(active_refs >= 0 AND (active_refs = 0 OR expires_at IS NULL)),
      PRIMARY KEY(user_id,stream,id),
      FOREIGN KEY(user_id,stream) REFERENCES pack_streams ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS pack_expiry ON pack_objects(expires_at) WHERE expires_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pack_staging ON pack_objects(user_id) WHERE expires_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS pack_checkpoints (
      user_id text, stream text COLLATE "C", id text COLLATE "C",
      revision bigint NOT NULL CHECK(revision > 0),
      publication jsonb NOT NULL,
      ordinal bigint NOT NULL CHECK(ordinal>0),
      UNIQUE(user_id,stream,ordinal),
      PRIMARY KEY(user_id,stream,id),
      UNIQUE(user_id,stream,revision),
      FOREIGN KEY(user_id,stream,id) REFERENCES pack_objects ON DELETE CASCADE
    );
  `).simple();
}

type Run = {
  writer: string; first_seq: string; n: number; generation: string;
  evidence: Buffer; metadata: Buffer; bodies: Buffer;
  head_offsets: Int32Array; body_offsets: Int32Array;
};

// Offsets are zero based. A cut need not start at the first slot of the
// original pack, so normalize relative to the start of each selected slice.
function* entries(run: Run, headers = false): Generator<Entry> {
  const { head_offsets: h, body_offsets: b, evidence, metadata, bodies } = run;
  const first = Number(run.first_seq);
  intact(run.n > 0 && run.n <= SLOTS && evidence.length === run.n * 104 &&
    h.length === run.n + 1 && h[run.n]! - h[0]! === metadata.length &&
    (headers || b.length === run.n + 1 && b[run.n]! - b[0]! === bodies.length));
  for (let i = 0; i < run.n; i++) {
    intact(evidence.readBigUInt64BE(i * 104) === BigInt(first + i) &&
      h[i]! < h[i + 1]! && (headers || b[i]! < b[i + 1]!));
    yield {
      writer: run.writer, seq: first + i, generation: Number(run.generation),
      evidence: evidence.subarray(i * 104 + 8, (i + 1) * 104),
      metadata: metadata.subarray(h[i]! - h[0]!, h[i + 1]! - h[0]!),
      body: headers ? Buffer.alloc(0) : bodies.subarray(b[i]! - b[0]!, b[i + 1]! - b[0]!),
    };
  }
}

// Pay for the ordered digest once on a logical append. A batched idle
// check then needs only one lookup per stream, independent of history size.
function blockTag(tx: SQL, user: string, stream: string) {
  return tx`(SELECT sha256(convert_to('weft/index/3' || chr(10) || ${stream} || chr(10),'UTF8') ||
    coalesce(string_agg(digest,''::bytea ORDER BY writer,bucket),''::bytea)) FROM pack_blocks
    WHERE user_id=${user} AND stream=${stream})`;
}

export async function inventoryTags(tx: SQL, user: string, streams: string[]): Promise<string[]> {
  const rows = await tx`SELECT encode(coalesce(p.tag,
      sha256(convert_to('weft/index/3' || chr(10) || s.stream || chr(10),'UTF8'))),'hex') AS tag
    FROM jsonb_array_elements_text(${streams}::jsonb) WITH ORDINALITY s(stream,ord)
    LEFT JOIN pack_streams p ON p.user_id=${user} AND p.stream=s.stream ORDER BY ord`;
  return rows.map((row: {tag: string}) => row.tag);
}

export async function inventoryTag(tx: SQL, user: string, stream: string) {
  return (await inventoryTags(tx, user, [stream]))[0]!;
}

export async function inventory(tx: SQL, user: string, stream: string, tag?: string | null) {
  const writers = await tx`SELECT writer,coverage::text FROM pack_writers
    WHERE user_id=${user} AND stream=${stream} ORDER BY writer`;
  const manifests = await tx`SELECT id FROM pack_checkpoints
    WHERE user_id=${user} AND stream=${stream} ORDER BY revision DESC LIMIT 1024`;
  return {
    version: 3 as const,
    have: writers.map((w: {writer: string; coverage: string}) => ({ writer: w.writer, ranges: ranges(w.coverage) })),
    checkpoints: manifests.map((m: {id: string}) => m.id),
    tag: tag ?? await inventoryTag(tx, user, stream),
  };
}

// A fixed block can span several differently sized packs. Its digest binds
// sorted immutable evidence exclusively, so rotation and compaction leave
// the logical review token alone.
async function refreshBlocks(tx: SQL, user: string, stream: string, fresh: Entry[]) {
  const touched = fresh.map(({ writer, seq }) => ({ writer, bucket: block(seq) }));
  await tx`WITH touched AS (
    SELECT DISTINCT writer,bucket FROM jsonb_to_recordset(${touched}::jsonb) AS q(writer text,bucket bigint)
  )
  INSERT INTO pack_blocks (user_id,stream,writer,bucket,digest)
    SELECT ${user},${stream},t.writer,t.bucket,
      sha256(convert_to('weft/block/3' || chr(10) || ${stream} || chr(10) || t.writer || chr(10),'UTF8') ||
        string_agg(p.evidence,''::bytea ORDER BY p.first_seq))
    FROM touched t JOIN pack_runs p ON p.user_id=${user} AND p.stream=${stream} AND p.writer=t.writer AND p.prior=0
      AND p.first_seq BETWEEN t.bucket*500+1 AND t.bucket*500+500
    GROUP BY t.writer,t.bucket
  ON CONFLICT(user_id,stream,writer,bucket) DO UPDATE SET digest=excluded.digest`;
}

export async function containsSave(tx: SQL, user: string, stream: string, generation: number | null, id: string) {
  if (!isId(id)) return false;
  const [found] = await tx`SELECT p.writer,p.first_seq+i AS seq
    FROM pack_runs p CROSS JOIN LATERAL generate_series(0,p.n-1) i
    WHERE p.user_id=${user} AND p.stream=${stream} AND (${generation}::bigint IS NULL OR p.generation=${generation}) AND p.prior=0
      AND position(decode(${id},'hex') in p.evidence)>0
      AND substring(p.evidence FROM 104*i+9 FOR 32)=decode(${id},'hex') LIMIT 1`;
  if (!found) return false;
  const seq = Number(found.seq);
  const { saves } = await read(tx, user, stream, [{ writer: found.writer, wanted: `{[${seq},${seq}]}` }], true);
  return saves[0]?.commitment === id;
}

// Narrow the request to 501 available slots before touching encrypted bytes.
// Only offsets are read for the lookahead, even if the 501 bodies are 4 MiB
// each. A gap in stored coverage must not mask an earlier missing entry.
export async function read(tx: SQL, user: string, stream: string, want: ReturnType<typeof requested>, headers: boolean) {
  const spans = await tx`WITH covered AS MATERIALIZED (
    SELECT w.writer,lower(r) lo,upper(r) hi
    FROM jsonb_to_recordset(${want}::jsonb) AS q(writer text,wanted text)
    JOIN pack_writers w ON w.user_id=${user} AND w.stream=${stream} AND w.writer=q.writer
    CROSS JOIN LATERAL unnest(w.coverage * q.wanted::int8multirange) r
    ORDER BY w.writer,lower(r) LIMIT 501
  ), numbered AS (
    SELECT *,coalesce(sum(least(hi-lo,501)) OVER
      (ORDER BY writer,lo ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)::int AS skip FROM covered
  ), demand AS (
    SELECT writer,lo,least(hi,lo+501-skip) hi FROM numbered WHERE skip < 501
  )
  SELECT d.*,p.first_seq,a,b,p.head_offsets[a+1:b+1] AS h,p.body_offsets[a+1:b+1] AS b_offsets
  FROM demand d LEFT JOIN pack_runs p ON p.user_id=${user} AND p.stream=${stream} AND p.writer=d.writer
    AND p.prior=0 AND p.first_seq BETWEEN d.lo-499 AND d.hi-1 AND p.first_seq+p.n>d.lo
  CROSS JOIN LATERAL (SELECT greatest(d.lo-p.first_seq,0)::int a,least(d.hi-p.first_seq,p.n)::int b) slots
  ORDER BY d.writer,d.lo,p.first_seq`;

  const cuts: { writer: string; first_seq: number; a: number; b: number }[] = [];
  let count = 0, bytes = 0, next = 0, end = 0, more = false, writer = "";
  for (const s of spans) {
    if (writer !== s.writer || end !== Number(s.hi)) {
      intact(next === end);
      writer = s.writer;
      next = Number(s.lo);
      end = Number(s.hi);
    }
    intact(s.first_seq !== null && Number(s.first_seq) + s.a === next && s.b > s.a);
    const n = s.b - s.a;
    let i = 0;
    for (; i < n; i++) {
      const size = 104 + s.h[i+1] - s.h[i] + (headers ? 0 : s.b_offsets[i+1] - s.b_offsets[i]);
      intact(size > 104 && size <= CHUNK + PACK);
      if (count >= SLOTS || (count && bytes + size > CHUNK)) { more = true; break; }
      bytes += size;
      count++;
    }
    if (i) cuts.push({ writer: s.writer, first_seq: Number(s.first_seq), a: s.a, b: s.a + i });
    next += i;
    if (more) break;
  }
  intact(more || next === end);
  const saves: ReturnType<typeof decode>[] = [];
  if (!count) return { saves, more: false };

  const selected = await tx`SELECT p.writer,p.first_seq+a first_seq,b-a n,p.generation,
    substring(p.evidence FROM 104*a+1 FOR 104*(b-a)) evidence,
    substring(p.metadata FROM head_offsets[a+1]+1 FOR head_offsets[b+1]-head_offsets[a+1]) metadata,
    CASE WHEN ${headers} THEN ''::bytea ELSE
      substring(p.bodies FROM body_offsets[a+1]+1 FOR body_offsets[b+1]-body_offsets[a+1]) END bodies,
    p.head_offsets[a+1:b+1] head_offsets,p.body_offsets[a+1:b+1] body_offsets
    FROM jsonb_to_recordset(${cuts}::jsonb) AS s(writer text,first_seq bigint,a integer,b integer)
    JOIN pack_runs p ON p.user_id=${user} AND p.stream=${stream} AND p.writer=s.writer
      AND p.prior=0 AND p.first_seq=s.first_seq
    ORDER BY p.writer,p.first_seq,a`;
  let wire = 26;
  for (const row of selected) {
    for (const entry of entries(row, headers)) {
      const save = decode(stream, entry, headers);
      wire += JSON.stringify(save).length + 1;
      if (saves.length && wire > CHUNK) return { saves, more: true };
      saves.push(save);
    }
  }
  intact(saves.length === count);
  return { saves, more };
}

type Promotion = { bytes: number; expires: number };
export type Charge = (delta: number, scope: string | string[], staging?: boolean, smallEdits?: boolean, promoted?: Promotion) => Promise<void>;
export type PackContext = {
  user: string;
  via: "clerk" | "selfhost" | "device" | "apikey" | "share";
  owner: boolean;
  device?: string;
  allowedStream?: string;
  transaction<T>(write: boolean, fn: (tx: SQL, admit: Charge, generation: number) => Promise<T>, stream?: string, beforeCommit?: () => void): Promise<T>;
};

// The caller acquires the owner's account lock and revalidates its credential
// inside ctx.transaction. Grant reservations own separate generations.
export async function authority(tx: SQL, ctx: PackContext, stream: string, generation: number, write = false) {
  if (ctx.via === "share" && ctx.allowedStream !== stream) fail(403, "Access denied");
  if (write && ctx.via !== "share") {
    await tx`INSERT INTO pack_streams(user_id,stream) VALUES(${ctx.user},${stream}) ON CONFLICT DO NOTHING`;
  }
  const [row] = await tx`SELECT shared,shared_closed,shared_snapshot,share_generation,revision,encode(tag,'hex') AS tag FROM pack_streams
    WHERE user_id=${ctx.user} AND stream=${stream}`;
  if (ctx.via === "share" && (!row?.shared || row.shared_closed || Number(row.share_generation) !== generation) ||
      write && (row?.shared_closed || row?.shared_snapshot && Number(row.revision) > 0)) fail(403, "Access denied");
  return { generation: row?.shared ? Number(row.share_generation) : generation, revision: Number(row?.revision ?? 0),
    tag: row?.tag as string | undefined | null };
}

async function publish(tx: SQL, user: string, stream: string, charge: Charge, growth: number,
                       promoted: Promotion, smallEdits = false, logical = false) {
  const bytes = growth + promoted.bytes;
  await charge(bytes, stream, false, smallEdits, promoted);
  const [result] = await tx`UPDATE pack_streams SET bytes=bytes+${bytes},revision=revision+1,
    tag=${logical ? blockTag(tx, user, stream) : tx`tag`}
    WHERE user_id=${user} AND stream=${stream} RETURNING revision`;
  intact(result);
  return Number(result.revision);
}

async function additions(tx: SQL, user: string, stream: string, batch: Entry[], replace: boolean) {
  const requests = proposed(batch);
  if (!replace) {
    await tx`INSERT INTO pack_writers(user_id,stream,writer)
      SELECT ${user},${stream},writer FROM jsonb_to_recordset(${requests}::jsonb) AS r(writer text)
      ORDER BY writer ON CONFLICT DO NOTHING`;
  }
  const locked = await tx`SELECT w.writer,(r.wanted::int8multirange - w.coverage)::text AS fresh
    FROM jsonb_to_recordset(${requests}::jsonb) AS r(writer text,wanted text)
    JOIN pack_writers w ON w.user_id=${user} AND w.stream=${stream} AND w.writer=r.writer
    ORDER BY w.writer FOR UPDATE OF w`;
  if (locked.length !== requests.length) fail(409, "Unknown writer");
  const missing = new Map<string, ReturnType<typeof ranges>>();
  for (const row of locked) missing.set(row.writer, ranges(row.fresh));
  const fresh = batch.filter(e => missing.get(e.writer)!.some(([lo, hi]) => lo <= e.seq && e.seq <= hi));
  if (replace) {
    if (fresh.length) fail(409, "Replacement cannot add saves");
    return batch;
  }
  if (fresh.length !== batch.length) {
    // A retry is a durability receipt. Verify the retained representation
    // before acknowledging it, even if it has since been re-encrypted.
    const added = new Set(fresh);
    let retry = batch.filter(e => !added.has(e));
    for (let page = 0; retry.length; page++) {
      if (page >= 4) fail(413, "Retry fewer saves at once");
      const { saves } = await read(tx, user, stream, proposed(retry), false);
      intact(saves.length);
      for (const [i, saved] of saves.entries()) {
        const original = retry[i]!;
        intact(original.writer === saved.writer && original.seq === saved.seq);
        if (original.evidence.toString("hex") !== saved.commitment + saved.signature)
          fail(409, "Save identifier already used");
      }
      for (const [generation, rows] of Map.groupBy(saves, e => e.generation)) {
        await verifyPins(tx, user, stream, generation, rows.flatMap(e => e.objects), "active");
      }
      retry = retry.slice(saves.length);
    }
  }
  if (!fresh.length) return fresh;
  await tx`UPDATE pack_writers w SET coverage=w.coverage + r.wanted::int8multirange
    FROM jsonb_to_recordset(${requests}::jsonb) AS r(writer text,wanted text)
    WHERE w.user_id=${user} AND w.stream=${stream} AND w.writer=r.writer`;
  const [usage] = await tx`SELECT count(*)::int AS writers,max(n)::int AS largest,sum(n)::int AS total
    FROM pack_writers w CROSS JOIN LATERAL (SELECT count(*) AS n FROM unnest(w.coverage)) counted
    WHERE w.user_id=${user} AND w.stream=${stream}`;
  if (usage.writers > 4096 || usage.largest > 4096 || usage.total > 32768) fail(413, "Inventory too fragmented");
  return fresh;
}

function runs(user_id: string, stream: string, prior: number, saves: Entry[]) {
  const rows = [];
  saves.sort(order);
  for (let i = 0; i < saves.length;) {
    const { writer, seq: first_seq, generation } = saves[i]!;
    const head = [0], body = [0];
    const start = i;
    let bytes = 0;
    while (i < saves.length) {
      const e = saves[i]!;
      if (e.writer !== writer || e.generation !== generation || e.seq !== first_seq + (i - start) ||
          block(e.seq) !== block(first_seq) || bytes && bytes + length(e) > PACK) break;
      head.push(head.at(-1)! + e.metadata.length);
      body.push(body.at(-1)! + e.body.length);
      bytes += length(e);
      i++;
    }
    const part = saves.slice(start, i);
    // Store the exact tag input contiguously. PostgreSQL can re-hash a
    // changed block without a separate TOAST seek for every signature.
    const evidence = Buffer.alloc(part.length * 104);
    part.forEach((e, slot) => {
      evidence.writeBigUInt64BE(BigInt(e.seq), slot * 104);
      e.evidence.copy(evidence, slot * 104 + 8);
    });
    rows.push({
      user_id, stream, writer, prior, first_seq, n: part.length, generation,
      evidence,
      metadata: Buffer.concat(part.map(e => e.metadata)),
      bodies: Buffer.concat(part.map(e => e.body)),
      head_offsets: "{" + head.join(",") + "}", body_offsets: "{" + body.join(",") + "}",
    });
  }
  return rows;
}

// Merge a short tail on each pen lift, doubling its span only at aligned
// boundaries. Rewriting a 256 KiB pack for every single save floods the WAL.
// Filling the last gap in a 500-slot block compacts the whole block once.
async function unpackNeighbors(tx: SQL, user: string, stream: string, updates: Entry[], replace: boolean) {
  const rows = await tx`WITH targets AS MATERIALIZED (
    SELECT t.writer,t.base,t.edits::int8multirange AS edits,
      CASE WHEN ${replace} THEN '{}'::int8multirange
           WHEN w.coverage @> int8range(t.base+1,t.base+501)
             THEN int8multirange(int8range(t.base+1,t.base+501))
           ELSE t.adjacent::int8multirange END AS neighbors
    FROM jsonb_to_recordset(${windows(updates)}::jsonb) AS t(writer text,base bigint,edits text,adjacent text)
    JOIN pack_writers w ON w.user_id=${user} AND w.stream=${stream} AND w.writer=t.writer
  )
  SELECT t.writer,p.first_seq,p.n,p.bytes,p.first_bytes,t.edits && p.span AS overlap
    FROM targets t CROSS JOIN LATERAL (
      SELECT first_seq,n,generation,int8range(first_seq,first_seq+n) AS span,
        head_offsets[2]+body_offsets[2]+112 AS first_bytes,
        octet_length(metadata)+octet_length(bodies)+n*112 AS bytes
      FROM pack_runs WHERE user_id=${user} AND stream=${stream} AND writer=t.writer AND prior=0
        AND first_seq BETWEEN t.base+1 AND t.base+500 ORDER BY first_seq LIMIT 500
    ) p WHERE t.edits && p.span OR p.generation=${updates[0]!.generation} AND t.neighbors @> p.span
    ORDER BY overlap DESC,t.writer,p.first_seq LIMIT 2048`;
  if (!rows.length) return [];
  // runs() packs greedily. A run that starts on a fresh boundary and
  // cannot fit the next record will be reinserted byte for byte. Leave
  // it in place, but count it against the same compaction budget.
  const slot = (writer: string, seq: number) => writer + ":" + seq;
  const starts = new Map<string, number>(), follows = new Set<string>();
  for (const e of updates) {
    starts.set(slot(e.writer, e.seq), length(e));
    follows.add(slot(e.writer, e.seq + 1));
  }
  for (const row of rows) starts.set(slot(row.writer, Number(row.first_seq)), row.first_bytes);
  const chosen = [];
  let budget = 16 << 20, kept = 0;
  for (const row of rows) {
    if (row.overlap) {
      intact(replace);
      if (row.bytes > budget) fail(413, "Replace fewer saves at once");
    } else if (row.bytes >= PACK || row.bytes > budget) continue;
    budget -= row.bytes;
    const first = Number(row.first_seq), end = slot(row.writer, first + row.n);
    const keep = !row.overlap && !follows.has(slot(row.writer, first)) && row.bytes + (starts.get(end) ?? PACK) > PACK;
    if (keep) kept++;
    else follows.add(end);
    chosen.push({ writer: row.writer, first_seq: row.first_seq, keep });
  }
  if (!chosen.length) return [];
  // For retained rows, check the same sequence and offsets as entries().
  // Materialize exactly slots 1..n+1 once. Slicing the entire array would
  // silently rebase a malformed index, and per-slot TOAST reads are costly.
  // Returning any malformed row fails the count and rolls back the append.
  const old = await tx`DELETE FROM pack_runs p
    USING jsonb_to_recordset(${chosen}::jsonb) AS t(writer text,first_seq bigint,keep boolean)
    WHERE p.user_id=${user} AND p.stream=${stream} AND p.writer=t.writer AND p.prior=0 AND p.first_seq=t.first_seq
      AND (NOT t.keep OR EXISTS (
        WITH checked AS MATERIALIZED (
          SELECT substring(p.evidence FROM 1) AS e,p.head_offsets[1:p.n+1] AS h,p.body_offsets[1:p.n+1] AS b
        )
        SELECT 1 FROM checked,generate_series(1,p.n) i
        WHERE substring(e FROM 104*(i-1)+1 FOR 8) <> int8send(p.first_seq+i-1)
          OR (h[i]<h[i+1] AND b[i]<b[i+1]) IS NOT TRUE
      ))
    RETURNING p.*`;
  intact(old.length === chosen.length - kept);
  const result: Entry[] = [];
  for (const row of old) result.push(...entries(row));
  return result;
}

type Reference = { id: string; delta: number; required: boolean };

async function pin(tx: SQL, user: string, stream: string, generation: number, refs: Reference[], kind: "save" | "checkpoint"): Promise<Promotion> {
  if (!refs.length) return { bytes: 0, expires: Infinity };
  const [result] = await tx`WITH available AS MATERIALIZED (
    SELECT o.id,r.delta,o.expires_at,CASE WHEN o.expires_at IS NULL THEN 0 ELSE octet_length(o.bytes)+64 END charge
    FROM jsonb_to_recordset(${refs}::jsonb) AS r(id text,delta int,required boolean)
    JOIN pack_objects o ON o.user_id=${user} AND o.stream=${stream} AND o.id=r.id
    WHERE (NOT r.required OR o.generation=${generation})
      AND (o.expires_at IS NULL OR (o.expires_at>statement_timestamp() AND sha256(o.bytes)=decode(o.id,'hex')))
    FOR UPDATE OF o
  ), pinned AS (
    UPDATE pack_objects o SET expires_at=NULL,active_refs=o.active_refs+a.delta,
      in_history=o.in_history OR ${kind === "save"},
      checkpoint_refs=o.checkpoint_refs+${kind === "save" ? 0 : 1}
      FROM available a WHERE o.user_id=${user} AND o.stream=${stream} AND o.id=a.id RETURNING a.charge,a.expires_at
  ) SELECT count(*)::int AS n,coalesce(sum(charge),0) AS charge,
    (extract(epoch FROM min(expires_at))*1000)::float8 AS expires FROM pinned`;
  if (result.n !== refs.length) fail(409, "Unavailable encrypted object");
  // A refused save rolls these pins back. Its retry still needs the original
  // staged objects, even when an unrelated upload has the same size.
  return { bytes: Number(result.charge), expires: result.expires ?? Infinity };
}

export async function commit(tx: SQL, ctx: PackContext, admit: Charge, stream: string,
  state: {generation: number; revision: number}, batch: Entry[], replace: boolean) {
  const { user } = ctx;
  const { generation, revision } = state;
  if (batch.some(e => e.generation !== generation)) fail(409, "Refresh key generation");
  const updates = await additions(tx, user, stream, batch, replace);
  if (!updates.length) return { revision, inserted: 0 };

  const previous = await unpackNeighbors(tx, user, stream, updates, replace);
  const key = (e: Entry) => e.writer + ":" + e.seq;
  const active = new Map(previous.map(e => [key(e), e]));
  const prior: Entry[] = [];
  const refs = new Map<string, Reference>();
  function reference(e: Entry, delta: number) {
    for (const id of objectsOf(e.metadata)) {
      const r = refs.get(id) ?? { id, delta: 0, required: false };
      r.delta += delta;
      r.required ||= delta > 0;
      refs.set(id, r);
    }
  }
  let bytes = 0;
  for (const e of updates) {
    const old = active.get(key(e));
    if (replace) {
      intact(old);
      if (!old.evidence.equals(e.evidence)) fail(409, "Original signature changed");
      decode(stream, old);
      if (e.generation === old.generation && old.metadata.equals(e.metadata) && old.body.equals(e.body)) continue;
      prior.push(old);
      reference(old, -1);
    } else intact(!old);
    active.set(key(e), e);
    reference(e, 1);
    bytes += length(e);
  }
  const rows = [...runs(user, stream, 0, Array.from(active.values())), ...runs(user, stream, revision+1, prior)];
  // A sparse replacement can split existing packs. Keep the number of SQL
  // bind parameters bounded as well as the bytes rewritten per request.
  for (let i = 0; i < rows.length; i += SLOTS) {
    await tx`INSERT INTO pack_runs ${tx(rows.slice(i, i + SLOTS))}`;
  }
  if (!bytes) return { revision, inserted: 0 };
  if (!replace) await refreshBlocks(tx, user, stream, updates);
  const objects = await pin(tx, user, stream, generation, Array.from(refs.values()), "save");
  const small = !replace && !objects.bytes && updates.every(e => length(e) <= 4096);
  return { revision: await publish(tx, user, stream, admit, bytes, objects, small, !replace), inserted: replace ? 0 : updates.length };
}

// A move or first publication must update the directory and every affected
// notebook together. The owner lock covers all preconditions and appends.
export async function commitStreams(tx: SQL, ctx: PackContext, admit: Charge, generation: number,
                                    writes: { stream: string; tag: string | null; entry: Entry }[]) {
  const streams = writes.map(w => w.stream);
  await admit(0, streams);
  const rows = await tx<{stream: string; shared: boolean; revision: string}[]>`
    SELECT stream,shared,revision FROM pack_streams WHERE user_id=${ctx.user}
      AND stream IN (SELECT jsonb_array_elements_text(${streams}::jsonb))`;
  if (rows.some(row => row.shared)) fail(403, "Access denied");
  const published = new Set(rows.filter(row => Number(row.revision) > 0).map(row => row.stream));
  const tags = await inventoryTags(tx, ctx.user, streams);
  if (writes.some(({ stream, tag }, i) => tag === null ? published.has(stream) : tags[i] !== tag)) {
    // A lost response may be retried after later edits. Never use a partial
    // match to admit a new save under a stale guard.
    for (const { stream, entry } of writes) {
      const [saved] = (await read(tx, ctx.user, stream, proposed([entry]), false)).saves;
      if (!saved || entry.generation !== generation || JSON.stringify(saved) !== JSON.stringify(decode(stream, entry))) {
        fail(412, "History changed");
      }
      await verifyPins(tx, ctx.user, stream, generation, saved.objects, "active");
    }
    return;
  }
  for (const { stream, entry } of writes) {
    const state = await authority(tx, ctx, stream, generation, true);
    const result = await commit(tx, ctx, admit, stream, state, [entry], false);
    if (!result.inserted) fail(409, "Save identifier already used");
  }
}

export async function pruneStaged(tx: SQL, user: string) {
  const expired = await tx`DELETE FROM pack_objects WHERE user_id=${user} AND expires_at<=statement_timestamp()
    RETURNING stream`;
  if (expired.length) {
    const scopes = [...new Set(expired.map((o: {stream: string}) => o.stream))];
    await tx`DELETE FROM pack_streams s WHERE s.user_id=${user}
      AND NOT s.shared AND s.revision=0 AND s.stream IN (SELECT jsonb_array_elements_text(${scopes}::jsonb))
      AND NOT EXISTS (SELECT 1 FROM pack_objects o WHERE o.user_id=s.user_id AND o.stream=s.stream)`;
  }
}

export async function stage(tx: SQL, user: string, stream: string, generation: number, admit: Charge, id: string, data: Uint8Array) {
  // A grant to one stream cannot clean up resources in another stream.
  await tx`DELETE FROM pack_objects WHERE user_id=${user} AND stream=${stream}
    AND expires_at<=statement_timestamp()`;
  const [prior] = await tx`SELECT generation,expires_at,sha256(bytes)=decode(id,'hex') AS ok FROM pack_objects
    WHERE user_id=${user} AND stream=${stream} AND id=${id}`;
  if (prior) {
    intact(prior.ok);
    if (Number(prior.generation) !== generation) fail(409, "Refresh object generation");
    if (prior.expires_at) await tx`UPDATE pack_objects SET expires_at=statement_timestamp()+interval '24 hours'
      WHERE user_id=${user} AND stream=${stream} AND id=${id}`;
    return;
  }
  const [usage] = await tx`SELECT count(*) AS n,coalesce(sum(octet_length(bytes)+64),0) AS staged
    FROM pack_objects WHERE user_id=${user} AND expires_at IS NOT NULL`;
  const charge = data.length + 64;
  if (Number(usage.n) >= 16384 || Number(usage.staged) + charge > (1 << 30)) fail(429, "Too many staged objects");
  await admit(charge, stream, true);
  await tx`INSERT INTO pack_objects(user_id,stream,id,generation,bytes,expires_at)
    VALUES(${user},${stream},${id},${generation},${Buffer.from(data)},statement_timestamp()+interval '24 hours')`;
}

export async function getObject(tx: SQL, user: string, stream: string, id: string): Promise<Buffer> {
  const [object] = await tx`SELECT bytes FROM pack_objects WHERE user_id=${user} AND stream=${stream} AND id=${id}
    AND (expires_at IS NULL OR expires_at>statement_timestamp())`;
  if (!object) fail(404, "Object not found");
  intact(sha(object.bytes) === id);
  return object.bytes;
}

// Evan Wallace's logarithmic spacing schedule, with d = 2.
// https://madebyevan.com/algos/log-spaced-snapshots/
// Count published checkpoints only. A repack or a late edit cannot move one.
// BigInt avoids truncating the publication number to a signed 32-bit int.
function olderCheckpoint(n: bigint) {
  return n - 4n * ((n + 1n) & ~n);
}

async function retireCheckpoint(tx: SQL, user: string, stream: string, ordinal: bigint) {
  if (ordinal <= 0n) return 0;
  const [old] = await tx`DELETE FROM pack_checkpoints WHERE user_id=${user} AND stream=${stream}
    AND ordinal=${String(ordinal)}::bigint RETURNING publication,id`;
  intact(old);
  const entry = checkpoint(stream, old.publication);
  intact(old.id === entry.id);
  const ids = [entry.id, ...entry.objects];
  // Pins held by original saves and by rollback representations outlive
  // all checkpoints. Acquire the new checkpoint's pins before dropping these.
  const removed = await tx`UPDATE pack_objects SET checkpoint_refs=checkpoint_refs-1
    WHERE user_id=${user} AND stream=${stream} AND id IN (SELECT jsonb_array_elements_text(${ids}::jsonb))
      AND checkpoint_refs>0 AND expires_at IS NULL RETURNING id`;
  intact(removed.length === ids.length);
  const [freed] = await tx`WITH unused AS (
    DELETE FROM pack_objects WHERE user_id=${user} AND stream=${stream}
      AND id IN (SELECT jsonb_array_elements_text(${ids}::jsonb))
      AND checkpoint_refs=0 AND NOT in_history AND active_refs=0
    RETURNING octet_length(bytes)+64 AS charge
  ) SELECT coalesce(sum(charge),0) AS bytes FROM unused`;
  return Number(freed.bytes) + JSON.stringify(entry).length;
}

export async function publishCheckpoint(tx: SQL, user: string, stream: string, generation: number, admit: Charge,
  publication: ReturnType<typeof checkpoint>, guard: string | null = null) {
  if (publication.generation !== generation) fail(409, "Refresh key generation");
  const [existing] = await tx`SELECT publication=${publication}::jsonb AS same FROM pack_checkpoints
    WHERE user_id=${user} AND stream=${stream} AND id=${publication.id}`;
  if (existing) {
    if (!existing.same) fail(409, "Conflicting checkpoint");
    return;
  }
  const refs = [publication.id, ...publication.objects].map(id => ({ id, delta: 0, required: true }));
  // The account write lock serializes publishers. The latest checkpoint
  // is always retained, so the unique index supplies the next ordinal.
  const [last] = await tx`SELECT id,ordinal::text AS n FROM pack_checkpoints
    WHERE user_id=${user} AND stream=${stream} ORDER BY ordinal DESC LIMIT 1`;
  // An initial import names the history alone. A repair also names the
  // exact latest manifest it inspected. Compare both under the same lock,
  // before pinning any objects or charging the account.
  if (guard !== null) {
    const tag = await inventoryTag(tx, user, stream);
    if (guard !== (last ? tag + ":" + last.id : tag)) fail(412, "History changed");
  }
  const ordinal = BigInt(last?.n ?? "0") + 1n;
  const objects = await pin(tx, user, stream, generation, refs, "checkpoint");
  const freed = await retireCheckpoint(tx, user, stream, olderCheckpoint(ordinal));
  await publish(tx, user, stream, admit, JSON.stringify(publication).length - freed, objects);
  await tx`INSERT INTO pack_checkpoints(user_id,stream,id,revision,publication,ordinal)
    SELECT user_id,stream,${publication.id},revision,${publication}::jsonb,${String(ordinal)}::bigint
    FROM pack_streams WHERE user_id=${user} AND stream=${stream}`;
}

type Inventory = Awaited<ReturnType<typeof inventory>>;

function* expectedSlots(have: Inventory["have"]) {
  for (const { writer, ranges } of have)
    for (const [lo, hi] of ranges)
      for (let seq = lo; seq <= hi; seq++) yield { writer, seq };
}

async function verifyPins(tx: SQL, user: string, stream: string, generation: number, refs: string[],
  kind: "active" | "rollback" | "checkpoint") {
  if (!refs.length) return;
  const ids = [...new Set(refs)];
  const [row] = await tx`SELECT count(*)::int AS n FROM pack_objects WHERE user_id=${user} AND stream=${stream}
    AND generation=${generation} AND expires_at IS NULL
    AND (${kind === "checkpoint"} OR in_history) AND (${kind !== "active"} OR active_refs>0)
    AND id IN (SELECT jsonb_array_elements_text(${ids}::jsonb))`;
  intact(ids.length === row.n);
}

// A missing pin can leave a perfectly readable backup that loses a resource
// the next time it removes a checkpoint. Verify the *next* cleanup is safe too.
async function verifyCheckpoints(tx: SQL, user: string, stream: string, revision: bigint) {
  const kept = await tx`SELECT ordinal::text AS n,revision FROM pack_checkpoints
    WHERE user_id=${user} AND stream=${stream} ORDER BY ordinal DESC LIMIT 129`;
  // Publication j retires at j + 4 * lowbit(j+1). For each possible low
  // bit p, at most two survivors have j+1 congruent to p modulo 2p.
  const expected = new Set<bigint>();
  const last = BigInt(kept[0]?.n ?? 0);
  for (let p = 1n; p <= last + 1n; p *= 2n) {
    const latest = last - (last + 1n - p) % (2n * p);
    for (let j = latest; j > 0n && j > last - 4n * p; j -= 2n * p) expected.add(j);
  }
  intact(expected.size === kept.length);
  for (const row of kept) {
    intact(expected.delete(BigInt(row.n)) && BigInt(row.revision) <= revision);
    revision = BigInt(row.revision) - 1n;
  }
  const bad = await tx`WITH refs AS (
    SELECT jsonb_array_elements_text(jsonb_build_array(id) || (publication->'objects')) AS id
    FROM pack_checkpoints WHERE user_id=${user} AND stream=${stream}
  ), expected AS (SELECT id,count(*) AS n FROM refs GROUP BY id)
  SELECT 1 FROM pack_objects o LEFT JOIN expected e USING(id)
    WHERE o.user_id=${user} AND o.stream=${stream}
    AND (o.checkpoint_refs <> coalesce(e.n,0) OR
      (o.expires_at IS NULL) <> (o.in_history OR o.checkpoint_refs>0)) LIMIT 1`;
  intact(!bad.length);
}

// Verify the physical sequence against the advertised coverage and tag
// before certifying a backup. A valid signature on every remaining save
// alone would miss deletion of an entire pack or referenced object.
async function* storedRuns(tx: SQL, user: string, stream: string, state: Inventory, includePrior: boolean) {
  const expected = expectedSlots(state.have);
  const root = createHash("sha256").update("weft/index/3\n" + stream + "\n");
  let digest: ReturnType<typeof createHash> | undefined, bucket = -1;
  let prior = "0", writer = "", first = "0";
  for (;;) {
    const rows = await tx`SELECT * FROM pack_runs WHERE user_id=${user} AND stream=${stream}
      AND (${includePrior} OR prior=0) AND (prior,writer,first_seq)>(${prior},${writer},${first})
      ORDER BY prior,writer,first_seq LIMIT 4`;
    if (!rows.length) break;
    for (const row of rows) {
      const active = Number(row.prior) === 0;
      const records = Array.from(entries(row));
      if (active) {
        const next = block(Number(row.first_seq));
        if (!digest || writer !== row.writer || next !== bucket) {
          if (digest) root.update(digest.digest());
          bucket = next;
          digest = createHash("sha256").update("weft/block/3\n" + stream + "\n" + row.writer + "\n");
        }
        digest.update(row.evidence);
        for (const e of records) {
          const slot = expected.next().value;
          intact(slot && slot.writer === e.writer && slot.seq === e.seq);
        }
      }
      await verifyPins(tx, user, stream, Number(row.generation), records.flatMap(e => objectsOf(e.metadata)),
        active ? "active" : "rollback");
      prior = row.prior;
      writer = row.writer;
      first = row.first_seq;
      yield { prior: Number(prior), records };
    }
  }
  if (digest) root.update(digest.digest());
  const [blocks] = await tx`SELECT encode(${blockTag(tx, user, stream)},'hex') AS tag`;
  intact(expected.next().done && root.digest("hex") === state.tag && blocks.tag === state.tag);
}

async function* pinnedObjects(tx: SQL, user: string, stream: string, activeOnly: boolean) {
  let last = "";
  for (;;) {
    const rows = await tx`SELECT id,bytes FROM pack_objects WHERE user_id=${user} AND stream=${stream}
      AND id>${last} AND expires_at IS NULL AND (NOT ${activeOnly} OR active_refs>0) ORDER BY id LIMIT 4`;
    if (!rows.length) return;
    for (const object of rows) {
      intact(sha(object.bytes) === object.id);
      last = object.id;
      yield { id: last, bytes: object.bytes as Buffer };
    }
  }
}

// The tablet challenges the current encrypted history, never a physical
// layout, checkpoint cache, incomplete upload or rollback representation.
export async function streamProof(tx: SQL, user: string, stream: string, nonce: string) {
  const hash = createHash("sha256").update(nonce);
  const size = Buffer.alloc(4);
  function frame(bytes: Buffer) {
    size.writeUInt32BE(bytes.length);
    hash.update(size).update(bytes);
  }
  for await (const { records } of storedRuns(tx, user, stream, await inventory(tx, user, stream), false)) {
    for (const e of records) {
      hash.update(e.evidence.subarray(0, 32));
      frame(e.metadata.subarray(130 + e.metadata.readUInt16BE(128) * 32));
      frame(e.body);
    }
  }
  for await (const { id, bytes } of pinnedObjects(tx, user, stream, true)) {
    hash.update(Buffer.from(id, "hex"));
    frame(bytes);
  }
  return hash.digest("hex");
}

const filename = (id: string) => Buffer.from(id, "hex").toString("base64url");

export async function* exportPacks(tx: SQL, user: string): AsyncGenerator<{path: string; bytes: Uint8Array}> {
  let stream = "";
  for (;;) {
    const scopes = await tx`SELECT stream,shared,bytes,revision FROM pack_streams WHERE user_id=${user}
      AND stream>${stream} AND (revision>0 OR shared) ORDER BY stream LIMIT 64`;
    if (!scopes.length) return;
    for (const scope of scopes) {
      stream = scope.stream;
      const root = `packs/${stream}/`;
      const json = (path: string, value: unknown) => ({ path: root + path, bytes: Buffer.from(JSON.stringify(value)) });
      const state = await inventory(tx, user, stream);
      await verifyCheckpoints(tx, user, stream, BigInt(scope.revision));
      yield json("inventory.json", { ...state, shared: scope.shared });
      let active = 0, old = 0, charge = 0;
      for await (const { prior, records } of storedRuns(tx, user, stream, state, true)) {
        for (const e of records) charge += length(e);
        yield json((prior ? `prior/${old++}` : `saves/${active++}`) + ".json", Array.from(records, e => decode(stream, e)));
      }
      for await (const { id, bytes } of pinnedObjects(tx, user, stream, false)) {
        charge += bytes.length + 64;
        yield { path: root + "objects/" + filename(id), bytes };
      }
      let last = "";
      for (;;) {
        const rows = await tx`SELECT id,publication FROM pack_checkpoints WHERE user_id=${user}
          AND stream=${stream} AND id>${last} ORDER BY id LIMIT 16`;
        if (!rows.length) break;
        for (const row of rows) {
          last = row.id;
          const data = checkpoint(stream, row.publication);
          intact(last === data.id);
          await verifyPins(tx, user, stream, data.generation, [data.id, ...data.objects], "checkpoint");
          const file = json(`checkpoint/${filename(last)}.json`, data);
          charge += file.bytes.length;
          yield file;
        }
      }
      intact(charge === Number(scope.bytes));
    }
  }
}

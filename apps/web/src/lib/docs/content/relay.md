---
title: Relay protocol
description: Trace a missing save from an HTTP request to the bytes PostgreSQL reads and the checks a client makes.
---

A device has saves 1 and 3 from one writer. Save 2 arrives late. Here’s how a client finds and verifies just that save. The IDs and byte counts come from the [Rust client’s signed example](https://github.com/bxff/weft/blob/main/apps/cloud/test/pack-v3.json).

For readable pages, use the [local HTTP API](/docs/api).

## Ask for save 2

Use the stream ID from the unlocked library. The examples omit credentials. Browsers use `Authorization: Bearer <session>`, tablets use `x-device-token` and API clients can use `x-api-key`. Keep the decryption key on the client.

```http
GET /api/encrypted/v3/0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d/inventory HTTP/1.1
```

The reply includes `version` (3), the key `generation`, each writer’s ranges in `have`, a history `tag` and the available `checkpoints`, newest first. Each writer uses an Ed25519 public key in lowercase hex and numbers its saves from 1.

For the writer starting with `ca93`, the relay now has `[[1,3]]`. Subtract the local `[[1,1],[3,3]]`. Both endpoints count, so `[2,2]` asks for one save.

```http
POST /api/encrypted/v3/0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d/read HTTP/1.1
Content-Type: application/json

{
  "want": [{
    "writer": "ca93ac1705187071d67b83c7ff0efe8108e8ec4530575d7726879333dbdabe7c",
    "ranges": [[2, 2]]
  }]
}
```

Expect `more: false` and one entry in `saves`, identical to `saves[3]` in the example. Its `header` and `body` are base64. To list history without fetching ink, add `"headers": true` beside `want`. The relay sends an empty `body` and its `bodyHash`.

For larger gaps, the [reader](https://github.com/bxff/weft/blob/main/device/revisions/stream.ts) verifies and stores each page, subtracts those saves and asks again. A page contains at most 500 saves. An empty page with an outstanding gap is an error. At the end the client checks the signed receipts for the requested inventory against its tag.

## Find the bytes in PostgreSQL

The [relay schema and read query](https://github.com/bxff/weft/blob/main/apps/cloud/src/pack-store.ts) use `user_id` and `stream` throughout. The [range codec](https://github.com/bxff/weft/blob/main/apps/cloud/src/pack-codec.ts) converts between inclusive JSON ranges and PostgreSQL’s exclusive upper bounds.

| Table | What to look for |
| --- | --- |
| `pack_streams` | `revision` advances on publication. `tag` identifies the logical history. `bytes` tracks usage. |
| `pack_writers` | For `writer` starting with `ca93`, `coverage` changes from `{[1,2),[3,4)}` to `{[1,4)}` as save 2 arrives. |
| `pack_runs` | `prior = 0` selects the current copy. `first_seq` and `n` locate consecutive saves by the same writer and `generation`. |
| `pack_blocks` | Each `digest` covers one writer’s `bucket` of up to 500 sequence numbers. The tag uses the stream ID and these digests ordered by writer and bucket. |
| `pack_objects` | `id` is the SHA-256 digest of the encrypted `bytes`. `expires_at` marks a staged upload. `in_history`, `active_refs` and `checkpoint_refs` track which copies still need it. |
| `pack_checkpoints` | `id` points to the manifest. `publication` holds the signed reference list. `ordinal` counts published checkpoints for retention. |

All three saves from `ca93` fit in one run. Each body takes 296 bytes. The `body_offsets` array is `{0,296,592,888}`. PostgreSQL counts from 1, so the second body starts at `body_offsets[2] + 1` and occupies `592 - 296` bytes.

```text
substring(bodies FROM 297 FOR 296)
```

The `head_offsets` array locates the encrypted header, sealer, signature, body hash and object references in `metadata`. Each slot in `evidence` takes exactly 104 bytes, split between the sequence number (8), commitment (32) and writer’s signature (64). Repacking leaves that evidence unchanged.

## Publish a save

See [Inside a drawing save](/docs/drawing-moves) for the meaning of each field in an append request and an experimental encoding of a paste and drag.

Use the same [stream prefix](https://github.com/bxff/weft/blob/main/apps/cloud/src/packs.ts) as for `/read`.

1. For each attachment chunk, `PUT /objects/{id}` with up to 4 MiB of encrypted bytes. Uncommitted chunks expire 24 hours after their last upload. Readers fetch them with `GET /objects/{id}`.
2. `POST /append` with up to 500 signed entries and 8 MiB per request. Send a JSON object containing `saves` or use a [binary append](#binary-append) if the inventory advertises it. If the edit depends on an exact history, send its tag in `If-Match`. The transaction pins the chunks and updates the ranges and tag.
3. If the reply is lost, retry the same signed save. A different commitment for the same writer and number returns `409`. A stale `If-Match` returns `412`. Fetch the inventory and check the new history before retrying.

For a directory update spanning several streams, `POST /api/encrypted/v3/commit` checks each stream’s tag and writes all changes together.

## Binary append

When the stream's inventory response has `X-Weft-Append: 1`, the browser and tablet can send `Content-Type: application/vnd.weft.append.v1`. The content type identifies the layout. There are no field names in the bytes. The [encoder](https://github.com/bxff/weft/blob/main/device/revisions/src/log/wire/append.rs) and [relay reader](https://github.com/bxff/weft/blob/main/apps/cloud/src/pack-codec.ts) agree on this order.

```text
generation
repeat until the request ends
    writer[32]   first_sequence   count
    repeat count times
        commitment[32]   signature[64]   seal[64]
        header_length    encrypted_header[header_length]
        body_length      encrypted_body[body_length]
        object_count     object_id[32] for each object
```

Brackets give raw byte lengths. Other values use unsigned base-128 integers, lowest seven bits first. A high bit of 1 means another byte follows. Use the shortest encoding. For example, a header length of 125 takes one byte, `7d`. A body length of 383 takes two, `ff 02`, because 127 + 2 × 128 = 383. Hex here is a way to print the bytes.

The generation fits 32 bits. Every group has at least one save. Sequence numbers range from 1 to 2⁵³ − 1. A gap or change of writer starts a new group. Encrypted headers are 41 bytes to 64 KiB, encrypted bodies are 41 bytes to 4 MiB and a save can reference up to 4,096 unique objects in ascending ID order.

Only the original writer can append. The relay takes the signer of the encrypted copy from that writer. Both encodings go through the same checks and produce the same stored records. The owner-only `/replace` can name a different signer and still requires JSON. Reads and multi-stream commits keep their existing formats. An importer can send converted saves through the same negotiated append as any other writer.

The client checks the capability again on each inventory response. If a relay goes back to an earlier version, the next sync can retry unconfirmed saves using JSON. Readers of existing v3 histories need no new decoder for this transport change. A change to the **encrypted drawing itself** has a separate compatibility requirement.

## Separate accounts and keys

The [route](https://github.com/bxff/weft/blob/main/apps/cloud/src/server.ts) derives the owner from [authentication](https://github.com/bxff/weft/blob/main/apps/cloud/src/auth.ts). On hosted Weft that’s the Clerk user ID. A password relay has one shared account, `self`. Registered tokens resolve to their owner. A stream ID alone grants no access.

The example test appends the same signed saves to two accounts in opposite orders. Their tags match. Each inventory query still selects only the authenticated owner’s rows. Signatures bind a save to a stream, writer, number and commitment. They don’t identify the account.

### Unlock a library

A signed-in browser posts JSON `null` to `/api/account/library`. For a configured library, [`library_access.envelope`](https://github.com/bxff/weft/blob/main/apps/cloud/src/library-access.ts) holds the encrypted profile and slots that unlock its master key. A [password slot](https://github.com/bxff/weft/blob/main/apps/web/src/lib/password.worker.ts) uses Argon2id with a salt, 64 MiB, three iterations and parallelism four.

The [browser](https://github.com/bxff/weft/blob/main/apps/web/src/lib/library-access.ts) uses AES-GCM with the relay address, account selection and root ID in the authenticated data. Each slot also binds its name. Moving an envelope to another account changes this input and the unlock fails. The profile opens the encrypted directory containing the notebook keys.

For each stream the [Rust vault](https://github.com/bxff/weft/blob/main/device/revisions/src/lib.rs) uses XChaCha20-Poly1305 with a 32-byte key and fresh 24-byte nonces. A [second signature](https://github.com/bxff/weft/blob/main/device/revisions/src/log/wire.rs) binds the encrypted header and body hashes, generation, sealer and object IDs to the original save. Every `/append` requires the original writer to sign its encrypted copy.

The browser keeps key history when the owner changes the library key. Already published saves remain readable. For a pending upload the original writer can renew the encryption and keep its signed receipt. A separate owner-only `POST /replace` endpoint also supports a different signer for an existing save. The relay retains the previous copy with `prior > 0`. The original signature and history tag survive.

### Switch accounts or open a link

The [browser cache](https://github.com/bxff/weft/blob/main/device/revisions/client.ts) uses `weft-encrypted/` followed by an [account scope](https://github.com/bxff/weft/blob/main/apps/web/src/lib/auth.ts) derived from the relay, sign-in provider, owner and selected account. A [local transaction](https://github.com/bxff/weft/blob/main/device/revisions/browser.ts) records an ordinary edit, its receipt and a queue entry under `v3/send/{stream}/` together.

Signing out clears the cached unlock envelope. The [browser key](https://github.com/bxff/weft/blob/main/apps/web/src/lib/trusted-browser.ts) and encrypted notebook data can remain in IndexedDB.

A [sharing link](https://github.com/bxff/weft/blob/main/apps/web/src/lib/branches/link.ts) carries a token and a separate key in its URL fragment. The browser sends only the token to `/api/shares/access` and checks the stream, role and generation. Viewers use memory. Editors can keep local changes under `weft-guest/{stream}`.

The [relay](https://github.com/bxff/weft/blob/main/apps/cloud/src/shares.ts) looks up `share_grants.token_hash` and rechecks the grant inside each transaction. It limits the guest to one stream. Writes require the edit role. A new view snapshot accepts only its initial publication.

The relay sees identifiers, sizes, ranges and request times. [Free sync](/docs/library#free-sync) also tracks opens and tablet confirmations. For earlier accounts awaiting transfer and older readable backups, see [Privacy](/privacy#information-we-use).

## How the tablet learns about an edit

Suppose the browser saves a stroke just after the tablet checks for changes. With a ten-second poll the stroke could spend almost ten seconds at the relay before the tablet asked again.

A tablet can now send up to 512 pairs of stream IDs and inventory tags to `POST /api/encrypted/v3/changes` with `Prefer: wait=9`. If a tag is already out of date the relay replies immediately. Otherwise it releases the database connection and waits up to nine seconds. A local commit prompts a fresh check of the device, its sync window and the tags. The response lists only the requested streams that need another look. The tablet still verifies the signed saves before changing a page.

A lost notification, a commit on another server or a relay restart can delay delivery until the next check. The relay acknowledges the wait with `Preference-Applied: wait=9`. If the relay is busy or older, or the list needs several batches, the tablet keeps polling on its usual schedule.

## Fetch a cover without opening a book

A second browser can show the cover of an 80 MiB PDF without downloading the PDF. The first browser renders the page locally, encrypts the image and sends it to `PUT /api/encrypted/v3/{stream}/browser-cover`. The next browser reads `GET /api/encrypted/v3/{stream}/cover`. Neither request adds a save.

The [relay](https://github.com/bxff/weft/blob/main/apps/cloud/src/library-routes.ts) keeps one row per `(user_id, library)` in `encrypted_covers`. Here `library` identifies the private notebook stream.

| Column | What it tells the reader |
| --- | --- |
| `tip` | Which history tag the preview belongs to. An upload for an older tag gets a 409. |
| `bytes`, `id` | The encrypted image packet and its SHA-256 digest. The relay checks the digest on read and uses it as the ETag. |
| `renderer`, `renderer_id` | A compatibility version shared by tablet and browser previews. It applies only while `renderer_id` matches `id`, in case an older server replaced the image. |

The owner’s browser sends `Accept: application/vnd.weft.covers+json; version=4` with `POST /api/encrypted/v3/changes`, the directory’s `POST /sizes` and `PUT /browser-cover`. Without that header a browser upload gets version 0.

For example, a tablet uploads a four-page notebook. The first browser has never opened it. While the library is visible, the browser asks `/sizes` which books already have usable previews. For a small notebook with none, it reads the signed saves into memory and draws the selected page. It keeps a fingerprint of that sheet, including its background, ink, overlay and photos, in the encrypted local cache.

The browser sends the notebook’s inventory tag to `/changes`. A match in `needed` means the owner can supply a preview. A match in `available` means the relay already has one. If the tag has changed, the browser checks the new page before sending anything. Moving a notebook or writing on a different page can change its tag without changing those pixels.

The next browser verifies the encrypted preview against the current tag. If the packet is damaged, it can still draw a small sheet. When an upload loses its reply, the sender asks `/changes` again before retrying. The relay might already have stored those pixels.

A notebook can have 20 MiB of history and a 40 KiB cover page. Above 4 MiB the grid can start from a [checkpoint](#resume-from-a-checkpoint). It accepts recent saves without attachments and fetches only the pictures needed for the cover. A missing checkpoint or a newer save that requires downloading other files stops that attempt. The same approach helps small books with at least 15 live objects. An automatic read gets at most 16 requests and 6 MiB, including the inventory and checkpoint. A PDF above the threshold waits for a preview or a local copy.

The encrypted browser cache distinguishes a verified blank page, a missing preview, a page with too many attachments and a superseded image. A missing preview can become available later. A superseded image must stay hidden even when the next lookup fails and you reload offline.

Older browsers wrote the same empty entry in two cases. The cover could be missing, or a newer page could have replaced it. To tell them apart on upgrade, Weft checks the tag with `/changes`. The relay has to confirm the tag by offering the preview or requesting one. An empty response leaves the old entry hidden. A ready upload can go ahead even if another book’s size lookup fails. Reading an old tablet preview and then falling back to a checkpoint shares the same 16 requests and 6 MiB.

A browser can upload up to 256 KiB of image data per cover. Each account gets at most 64 MiB for covers, counting the encrypted bytes plus 512 bytes per row. The account’s storage limit still applies. If the cache fills up, the relay can refuse a larger preview with 507. Existing edits stay intact.

## Resume from a checkpoint

Once a private stream matches the relay tag and has no pending writes or missing dependencies, an idle browser can [publish a checkpoint](https://github.com/bxff/weft/blob/main/device/revisions/stream.ts) after 256 more saves or 1 MiB of sealed headers and bodies. It stages the encrypted parts and manifest, then posts `id`, `writer`, `generation`, `signature` and `objects` to `/checkpoints`.

A client with an empty log tries the newest checkpoint first. [Rust](https://github.com/bxff/weft/blob/main/device/revisions/src/log/checkpoint.rs) checks the manifest digest, opens the snapshot, verifies its signature and each original receipt, and reconstructs the ranges and tag. If the snapshot fails these checks, the client can try an older one or replay original saves.

A checkpoint built from 1 and 3 still needs 2. The reader subtracts its verified ranges just as it did above. The relay can retire a checkpoint and release its unneeded objects while preserving every original save. A separate [database backup](/docs/self-hosting-operations#back-up-and-restore-the-relay) protects against losing the relay itself.

## Check another implementation

From a checkout with Bun dependencies installed, point `WEFT_TEST_PG_BIN` at PostgreSQL 18’s binary directory. The [transport test](https://github.com/bxff/weft/blob/main/apps/cloud/test/packs.test.ts) runs the signed example against a disposable local cluster.

```sh
bun test apps/cloud/test/packs.test.ts -t 'Rust v3 signed transport vector'
```

Compare your implementation’s inventory tag after each append with `tags[0]` through `tags[3]` in the fixture. Then send the read above. The fourth save must fill the gap while leaving the other writer’s range unchanged.

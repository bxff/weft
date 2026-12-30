# When an exception makes every save more expensive

We asked “Can this field ever be useful?” and took a yes to mean “Every save should include it.” That let an unusual recovery operation determine the cost of a routine pen stroke. A round-trip test passed either way. It never asked how much work the app did.

For each proposed field, request or fallback, start with a user action. Trace the actual caller, the reader that uses the information and the condition that makes it necessary. If the ordinary action already supplies that information, derive it there. Test the exception on its own.

## The same key twice

Move a drawing in the browser. One device created the edit and signed its encrypted copy. The v3 JSON request names that device twice, as `writer` and `sealer`. The [relay](../apps/cloud/src/pack-codec.ts) rejects the append if they differ. A second key on this request provides no new information.

The same record type also serves an owner-only [replacement operation](../apps/cloud/src/packs.ts). A second device can re-encrypt an existing edit. In that case the two keys can differ. The [relay test](../apps/cloud/test/packs.test.ts) exercises that capability. It does not demonstrate that an ordinary Weft client ever calls it.

In the [browser's key change](../device/revisions/client.ts), the owner keeps the keys needed to read old history and adds a key for future writes. The browser does not replace every earlier edit. For an unsent save created under an earlier key, the [browser](../device/revisions/browser.ts) and [tablet journal](../device/revisions/src/journal.rs) find the original writer before renewing the encryption. They can keep the original signed edit and update its encrypted copy.

This distinction matters in three places.

- **On the network** the JSON append repeats 64 hex characters per save. The recipient already knows the second value. With consecutive saves, it can also learn the writer once for the group.
- **On disk** the relay groups saves by writer. Its packed metadata still starts each entry with the 32-byte key of the device that signed the encrypted copy. That is a separate storage cost. Changing HTTP alone cannot remove it. Neither figure measures the size of a PostgreSQL row on disk.
- **During verification** the same key checks two different statements. One binds a writer and number to an edit. The other binds that edit to particular encrypted bytes and file references. Removing a repeated key must leave both checks intact. Old replacements can still have different keys.

The [binary append](../apps/web/src/lib/docs/content/relay.md#binary-append) now sends that key once per sequence of consecutive saves from one writer. The relay advertises support in the inventory it already returns. This avoids a permanent table of writer numbers or a request to agree on its contents. Old relays still get JSON. The change applies to ordinary appends. It leaves the database, reads and directory commits alone.

To reproduce the comparison, build the bindings with `sh device/revisions/build.sh` and run `bun test device/revisions/append.test.ts`. The test compares a real v3 fixture, 30 consecutive saves and 500 mixed entries through both encodings. It counts each writer and checks every stored entry. The [tablet test](../device/revisions/companion.test.ts) loses an upload response, restarts with a relay that no longer advertises the binary format and checks that only the new edit is sent in JSON. The test removes the capability header on the current server to exercise this transition. The [browser test](../e2e/library-transfer.spec.ts) rolls back between negotiation and the first write.

This accounts for a small, repeated cost. It cannot explain a minute of waiting. Diagnose the wait by timing the whole action through delivery.

## Decide what a check proves

1. **Which saves are missing?** Compare the writer ranges. A reader with 1 and 3 requests 2.
2. **Do the histories agree?** Compare the history tag built from signed receipts. Two writers can each use number 2. If the *same* writer supplies different edits at number 2, the ranges alone miss it. The [checkpoint regression](../device/revisions/obsolete-checkpoint.test.ts) constructs this case.
3. **Did the tablet receive the page?** Check the native `.rm` page, its index and the reload signal. Check the actual display separately. An unchanged final page cannot distinguish a move followed by an undo from no move at all. Reopen in the browser and edit the original shape to check that the binding survived.

## Test the ordinary action and its exception separately

Use a disposable account. Pin both client builds and the relay. Keep the same starting data, record the first action separately, then repeat on an already open notebook. Count each request, its bytes in both directions, new durable data and time spent waiting. Include cancelled attempts. Time from input to the other device. A server acknowledgement ends only one part of the measurement.

- **Open a notebook.** Separate pairing and template transfers from a warm open. Repeat with one unrelated book waiting for a missing photo. The healthy book must open before the photo is restored. Then restore the photo and check both books after restart.
- **Draw one line.** Count the signed saves and native installations. Replay a lost acknowledgement. It can cause a retry but must leave exactly one edit. Separately make a real pen edit during installation and check both edits survive.
- **Move a drawing.** Measure the original paste, a resize and a drag separately. For a writer that supports reusing the drawing, assert that a confirmed file is reused. Then remove it in the fixture and prove recovery. Verify every point and pen attribute, undo and reopen. A tiny request that fails to reconstruct the drawing is a failure.
- **Move 30 documents.** Compare one selection through `move_items` with 30 individual commands. Count directory transactions and check the destination from a fresh reader. Try a stale directory revision and check for partial moves. Confirm separately when the stock desktop application shows the change.
- **Change keys.** Count replacement calls with no pending edits. A pending edit in the owner's browser must block activation until it syncs. In a separate run, leave an edit on a second offline device with its own local store. Change keys from the fully synced owner. Reconnect the offline writer with the new key and compare its original signed receipt after upload. Test the owner replacement route separately, including older records with different signing keys.

Start with the [delivery and restart checks](sync-verification.md), [relay integration tests](../apps/cloud/test/packs.test.ts) and [MCP integration tests](../apps/cli/test/mcp.test.ts). The cases above are review criteria. A green test count alone does not establish the byte totals or visible latency.

For a regression, record the first point where ordinary work grew, the smallest input that triggers it and the test that failed before the fix. If the new design requires another lookup or another trip across the network, measure that too. A shorter message can make sync slower.

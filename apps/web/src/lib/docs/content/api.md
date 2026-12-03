---
title: API
description: Create notebooks, edit native page text, and follow changes over HTTP.
---

## Connect

Create an API key in [Settings → Devices & API keys](/settings/keys). It can read
and change your notes. Keep it on your own machine or server. Revoke it from
Settings when you’re done.

Set `WEFT_API_KEY` in your shell. Use your own relay URL if you self-host.

```sh
WEFT_URL=https://api.weft.page
curl -fsS -H "x-api-key: $WEFT_API_KEY" "$WEFT_URL/api/documents"
```

The response contains a `documents` array. For an existing notebook, take its
`id` and a `pages[].id` from that list.

## Create a notebook

```sh
curl -fsS -H "x-api-key: $WEFT_API_KEY" -H 'Content-Type: application/json' \
  -d '{"name":"Field notes","kind":"notebook"}' "$WEFT_URL/api/documents/new"
```

Use the returned `id` and `doc.pages[0].id` for the first page. Set `parent` to
a folder ID to file the notebook there. To create a folder, use `"kind":"folder"`.

If your script retries requests, generate a lowercase UUID once and send it as
`id` on every attempt. An existing ID returns `409`. Look up that ID in the
notebook list to confirm creation. Omitting `id` creates a new notebook on each call.

## Edit page text

Set `PAGE` to `$WEFT_URL/api/documents/$DOC_ID/pages/$PAGE_ID`.
`GET $PAGE/text` returns two strings, `text` and `revision`. To edit the native
typed column, send the revision you read and the text you want with `PUT`.
This Python example uses the standard library.

```python
import json
import os
from urllib.request import Request, urlopen

page = os.environ["PAGE"] + "/text"
headers = {"x-api-key": os.environ["WEFT_API_KEY"]}

def read():
    with urlopen(Request(page, headers=headers)) as response:
        return json.load(response)

def save(base, text):
    body = json.dumps({"revision": base["revision"], "text": text}).encode()
    request = Request(page, data=body, method="PUT",
                      headers={**headers, "Content-Type": "application/json"})
    with urlopen(request) as response:
        return json.load(response)

base = read()
saved = save(base, base["text"] + "\nCheck the south plot.")
print(saved["text"])
```

Export `PAGE` before running the example. A successful save returns the merged
text and its revision. The relay compares your draft with the version you read
and applies the differences to the current page. Another writer’s insertions
survive, including when both writers insert at the same place.

Keep the revision with the draft. While someone is typing, you can ignore poll
responses and save against the original revision. Allow one save at a time.
If its response is lost, resend the same revision and text. Use the returned
state as the base for the next edit. If the page was restored, its base was
pruned, or a text anchor can no longer be identified, the relay returns `409`.
Keep the draft and read the page again before starting a new edit.

The JSON route accepts up to 32,768 UTF-16 code units per draft. A page with
more than 131,072 native text positions, including deleted characters, returns
`413`. A `422` means the relay could not safely edit the native text. For a
large replacement that spans unchanged text, send smaller edits.

## Work with native pages and assets

Use the same API key for these page requests. Paths beginning with `/` in the table are relative to `$PAGE`.

| Request | Result |
| --- | --- |
| `GET /rm` | Current native v6 page bytes. Save them as a `.rm` file. The `x-rm-revision` header identifies the version. |
| `PUT /rm` | Send native bytes with `x-base-revision` from your read and an `x-client-id`. A stale blob write returns `409`. On an operation-backed page the relay reconciles native changes. |
| `GET /overlay` | Browser shapes associated with the page. |
| `GET /assets` | Filenames in the `files` array. Fetch each with `GET /assets/{file}`. |
| `PATCH $PAGE` | Set a page template with `{"template":"Blank"}`. |

Download a notebook’s original PDF or EPUB with
`GET /api/documents/{doc}/file`. A `204` means the relay has no copy.
For local JavaScript tools, the [page codec](https://github.com/bxff/weft/tree/main/packages/rm-format)
reads and writes native v6 pages.

## Follow changes and replay history

Poll `GET /api/changes?since=0` for page activity. It returns up to 500
`changes` in sequence order. Pass the last entry’s `seq` on the next request.
Refresh `/api/documents` for catalogue changes such as folder creation.

- `GET /history` returns edit and checkpoint `points`, the operation `head`, and the retention `floor`. The default limit is 1,000 operations, plus retained checkpoints.
- `GET /at?seq={seq}` returns the native page and overlay at an operation sequence in a binary snapshot. A sequence below the floor returns `410`.
- `POST /revert` restores a history point and records a new checkpoint. Send `{"toSeq":123}` for an operation or `{"toSnapshot":456}` with a checkpoint’s `snapSeq`.

## Build a sync client

The browser also uses a lower-level protocol for clients that track operations.
Read `GET /snapshot` for the binary checkpoint and its `x-snapshot-op-seq`
cursor. A `204` means there is no checkpoint. Read `GET /ops?since={cursor}`
for the tail, starting at zero if there was no checkpoint. Advance through the
returned operation sequences until you reach the reported `head`. Compare each
response’s `snapshotSeq` with the checkpoint’s `x-snapshot-seq` (zero for an
empty checkpoint). If they differ or the relay returns `410`, fetch a fresh
checkpoint and start from its cursor.

`POST /ops` accepts `{"author":"client-name","ops":[...]}`. Each array entry
is one base64-encoded UTF-8 JSON operation. A successful append returns
`firstSeq` and `lastSeq`. The ordinary append endpoint records a new history
entry on retry. Clients that need retry receipts should follow the editor’s
guarded batch and snapshot protocol, including capability checks.

The wire definitions and the editor’s implementation live in
[ops.ts](https://github.com/bxff/weft/blob/main/packages/sync-engine/src/ops.ts),
[snapshot.ts](https://github.com/bxff/weft/blob/main/packages/sync-engine/src/snapshot.ts),
and [http-transport.ts](https://github.com/bxff/weft/blob/main/packages/sync-engine/src/http-transport.ts).

## Carry handwriting into a revised PDF

With a user API key, POST the revised PDF bytes to
`/api/documents/{doc}/revision/preview`. Both PDFs must be within 32 MiB and
650 pages. The original needs a verified page map from the tablet companion.
The response lists original notebook page IDs in order. Each entry in
`matches` is a zero-based revised PDF page index or `null`. An automatic match
must occur exactly once in both PDFs. Use `oldIndices` to display original PDF
pages and `oldSourceSha256` to verify the source file ETag before comparing.

After review, POST multipart form fields `pdf` (the same bytes) and `choices`
(a JSON array in original page order) to
`/api/documents/{doc}/revision?token={previewToken}&name={encodedName}`.
Use a match, a manually reviewed destination for an unmatched page, or
`null` to skip. Leave unavailable pages out. Each destination can be used once.
The receipt contains the new document ID. Repeat the same saved request after
a lost response. If the original changes before saving, compare it again.

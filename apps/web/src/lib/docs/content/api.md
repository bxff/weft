---
title: API
description: Create notebooks, edit page text, and read native pages over HTTP.
---

## Connect

Open [Access](/settings/keys). If you see a choice, select **Unencrypted notebooks** for this API.
Create a key and save it as `WEFT_API_KEY` before you leave the page.
Anyone with the key can read and edit your notebooks. Revoke it in Access if you lose it.

List your notebooks (use your relay’s URL if you self-host).

```sh
WEFT_URL=https://api.weft.page
curl -fsS -H "x-api-key: $WEFT_API_KEY" "$WEFT_URL/api/documents"
```

Use `documents[].id` for the notebook and `pages[].id` from that notebook for a page.

If a page request returns `409` with `availability: "on-tablet"`, send `POST /api/documents/{doc}/fetch`. A `202` means the tablet still needs to sync. Check `GET /api/sync-window` and retry the page when the notebook ID disappears from the `documents` map. [How the Free sync window works](/docs/library#the-50-day-free-window)

## Create a notebook

```sh
curl -fsS -H "x-api-key: $WEFT_API_KEY" -H 'Content-Type: application/json' \
  -d '{"name":"Field notes","kind":"notebook"}' "$WEFT_URL/api/documents/new"
```

The response includes the notebook ID (`id`) and its first page ID (`doc.pages[0].id`).
To put the notebook in a folder, include the folder ID as `parent`. To create a folder, send `"kind":"folder"`.

Without an `id`, each request creates a new notebook. For a script that retries, generate a lowercase UUID and reuse it as `id`. If a retry returns `409`, check the notebook list for that ID.

## Edit page text

Set `DOC_ID` and `PAGE_ID` to the notebook and page you want to edit.

```sh
export PAGE="$WEFT_URL/api/documents/$DOC_ID/pages/$PAGE_ID"
```

Read the page’s typed text and its revision with `GET $PAGE/text`. To save an edit, send the full draft and that revision to the same URL with `PUT`.

```python
import json
import os
from urllib.request import Request, urlopen

url = os.environ["PAGE"] + "/text"
headers = {"x-api-key": os.environ["WEFT_API_KEY"]}
with urlopen(Request(url, headers=headers)) as response:
    page = json.load(response)

draft = {"revision": page["revision"], "text": page["text"] + "\nCheck the south plot."}
headers["Content-Type"] = "application/json"
request = Request(url, method="PUT", headers=headers, data=json.dumps(draft).encode())
with urlopen(request) as response:
    print(json.load(response)["text"])
```

The response contains the merged text and its revision. If two people add text in the same place, the relay keeps both additions.

Keep the revision you started typing against. You can ignore incoming updates while editing. Send one save at a time. If the response is lost, retry with the same draft and revision. Use the returned revision for your next edit.

| Status | Meaning |
| --- | --- |
| `409` | The page was restored, the base revision expired, or the relay lost track of where an edit belongs. Keep the draft and read the page again. |
| `413` | A draft can contain up to 32,768 UTF-16 code units. The page can have up to 131,072 native text positions, including deleted characters. |
| `422` | The relay could not apply the edit safely. If a large replacement spans unchanged text, split it into smaller edits. |

## Work with native pages and assets

Page requests use `$PAGE` as their base URL.

| Request | Result |
| --- | --- |
| `GET /rm` | Current native v6 page bytes. Save them as a `.rm` file. The `x-rm-revision` header identifies the version. |
| `PUT /rm` | Send native bytes with `x-base-revision` from your read and an `x-client-id`. A stale blob write returns `409`. On an operation-backed page the relay reconciles native changes. |
| `GET /overlay` | Browser shapes associated with the page. |
| `GET /assets` | Filenames in the `files` array. Fetch each with `GET /assets/{file}`. |
| `PATCH` (page URL) | Set the template, for example `{"template":"Blank"}`. |

`GET /api/documents/{doc}/file` returns the PDF behind the handwriting. For an EPUB, the tablet syncs its PDF conversion. A `204` means the relay has no copy.
To read or write the bytes from `GET /rm` in JavaScript, use [the `@bxff/rm-format` codec](/docs/tools#npm-packages).

## Follow changes and replay history

Poll `GET /api/changes?since=0` for page activity. It returns up to 500
`changes` in sequence order. Pass the last entry’s `seq` on the next request.
Fetch `GET /api/documents` again to see new folders and other changes to the notebook list.

The following routes are relative to `$PAGE`.

- `GET /history` returns edit and checkpoint `points`, the operation `head`, and the retention `floor`. Pages with history also include a `restoreToken`. The default limit is 1,000 operations, plus retained checkpoints.
- `GET /at?seq={seq}` returns the native page and overlay at an operation sequence in a binary snapshot. A sequence below the floor returns `410`.
- `GET /at?snapshot={snapSeq}` reads the exact checkpoint listed in `/history`. Several tablet saves can share one operation sequence. Use `snapSeq` to tell them apart. A missing checkpoint returns `404`.
- `POST /revert` restores a history point and records a new checkpoint. Include the `restoreToken` from `GET /history` with either `toSeq` (operation) or `toSnapshot` (checkpoint). Retrying the same request returns the original result. On `409`, fetch history and review the newer page before restoring. Older clients that omit the token can overwrite newer edits.

## Build a sync client

The browser reads a checkpoint, then fetches the operations recorded after it. These requests are relative to `$PAGE`.

1. Fetch `GET /snapshot`. Save the binary checkpoint, its `x-snapshot-seq`, and the operation cursor in `x-snapshot-op-seq`. If the response is `204`, start with an empty checkpoint and zero for both numbers.
2. Fetch `GET /ops?since={cursor}`. Keep the first batch’s `head` as the endpoint for this read. If any batch’s `snapshotSeq` differs from the checkpoint’s `x-snapshot-seq`, or the request returns `410`, discard this read and start from a fresh checkpoint.
3. Read successive batches from the last sequence you received. Apply the operations in order up to the fixed `head`. Leave newer operations for the next read.

`POST /ops` accepts `{"author":"client-name","ops":[...]}`. Each array entry
is one base64-encoded UTF-8 JSON operation. A successful append returns
`firstSeq` and `lastSeq`. Retrying an ordinary append records another history entry. For retry receipts, follow the editor’s guarded batch and snapshot protocol, including its capability checks.

In the Weft repository, `@weft/rm-ink` [converts strokes and tldraw shapes](https://github.com/bxff/weft/tree/main/packages/rm-ink). The `@weft/sync-engine` workspace package implements the editor’s sync protocol. Its wire formats and transport are in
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

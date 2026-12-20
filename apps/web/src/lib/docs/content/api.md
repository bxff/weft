---
title: API
description: Read notebooks, edit text and restore pages from a local script.
---

Your script can list notebooks, edit text and restore a page over HTTP. Run the adapter on the same computer as the script. It opens notes locally and sends the relay an authorization token and encrypted changes.

![A script contacts the adapter on 127.0.0.1:8990. The API key stays on the computer.](./figures/api.svg)

The adapter and browser run the tablet’s [Rust SDK](/docs/rust) as WebAssembly. You can close the browser while the adapter runs.

For the encrypted requests the adapter sends upstream, see the [relay protocol](/docs/relay).

## Connect

In [Settings → Devices and API keys](/settings#devices), name your app. Choose **Create API key**, then **Save as file**. Anyone with the file can read and edit your library. Revoking it stops future requests. The app keeps any copies it saved. Replace the API key if you change your library key.

Install Bun and Rust. From the root of a [Weft checkout](https://github.com/bxff/weft), set your relay address and key path, then start the adapter. The example uses hosted Weft. For [self-hosting](/docs/self-hosting), replace the address with your own relay’s HTTPS origin. The SDK checks that the key belongs to that address.

```sh
export WEFT_RELAY=https://api.weft.page
export WEFT_API_KEY_FILE="$HOME/Downloads/weft-api-key"
chmod 600 "$WEFT_API_KEY_FILE"
bun install --frozen-lockfile
sh device/revisions/build.sh
bun device/revisions/examples/http.ts
```

## List notebooks and pages

Keep the adapter on `127.0.0.1`. In a second terminal, open the same checkout and repeat both `export` commands. The helper pipes the local authorization header directly to curl.

```sh
DOCS=http://127.0.0.1:8990/api/documents
weft_header() {
    bun device/revisions/examples/http.ts --header
}
weft_header | curl -fsS -H @- "$DOCS"
```

Replace `NOTEBOOK_UUID` with a notebook’s `documents[].id` to list its pages.

```sh
DOC_ID=NOTEBOOK_UUID
weft_header | curl -fsS -H @- "$DOCS/$DOC_ID"
```

If a document has an `availability` field, reads return `423`. Request the file with `POST /api/documents/{id}/sync`. A `202` means queued or syncing. Poll the list until `availability` disappears, then read the same ID.

## Create or move an item

Send JSON with `Content-Type: application/json` and the same `x-api-key` header. The adapter accepts request bodies up to 256 KiB.

- `POST /api/documents/new` accepts `{"kind":"notebook","name":"Field notes"}`. Use `"folder"` for a folder. Supply the same lowercase UUID as `id` on every attempt if your script retries.
- `PATCH /api/documents/{id}` takes the item’s `listingRevision` and any of `name`, `pinned` or `parent`. Use a folder ID for `parent` or `""` for **My files**. On `409`, read the listing again before deciding whether to retry.

## Name a page

To set the optional page `name`, send `PATCH /api/documents/{id}/pages/{page}/name` with the notebook’s `revision` and a `name` of 1 to 256 characters. On `409`, fetch the notebook again before retrying.

## Edit page text

Choose a test page. Replace `PAGE_UUID` with its `doc.pages[].id` from the notebook response and export the page URL for Python.

```sh
PAGE_ID=PAGE_UUID
export PAGE="$DOCS/$DOC_ID/pages/$PAGE_ID"
```

This script appends a line to the native text column. It reads the text and its revision, then sends both back with the edit. Handwriting and the text printed in a PDF are separate.

```python
import json
import os
from pathlib import Path
from hashlib import sha256
from urllib.request import Request, urlopen

url = os.environ["PAGE"] + "/text"
key = Path(os.environ["WEFT_API_KEY_FILE"]).read_bytes().rstrip(b"\r\n")
headers = {"x-api-key": "weft_http_1_" + sha256(key).hexdigest()}
with urlopen(Request(url, headers=headers)) as response:
    draft = json.load(response)

draft["text"] += "\nCheck the south plot."
headers["Content-Type"] = "application/json"
request = Request(url, method="PUT", headers=headers, data=json.dumps(draft).encode())
with urlopen(request) as response:
    print(json.load(response)["text"])
```

The result can include another writer’s edits. If the reply goes missing, retry the same draft and revision. On `409`, keep your draft and read the page again.

## Read or restore a page

These paths follow `$PAGE`.

| Request | Result |
| --- | --- |
| `GET /rm` | Native page bytes, or `204` if the ink file is absent |
| `GET /overlay` | Browser shapes, or `204` if absent |
| `GET /assets` | Filenames in `files`. Fetch one with `GET /assets/{filename}` |
| `GET /history` | Current `revision` and earlier saves in `versions`, including their IDs |
| `POST /revert` | The restore revision, or the current revision if the page already matches |

Append `?revision={id}` to a read such as `GET /text` to preview a save. To restore it, send the current `revision` and the earlier ID as `source` to `/revert`. A retry with the same request returns the original result, even after later edits. On `409`, read the history again.

Download the source PDF with `GET /api/documents/{id}/file`.

## SDK

The [Rust SDK guide](/docs/rust) shows how to read changed files by revision, queue an edit and retry a sync. The [Bun example](https://github.com/bxff/weft/blob/main/device/revisions/README.md#bun) opens a notebook with the WebAssembly client. [Named drafts](https://github.com/bxff/weft/blob/main/device/revisions/README.md#named-drafts) let a script save work without changing the live notebook until you merge.

For standalone native page bytes, use [`@bxff/rm-format`](/docs/tools#npm-packages).

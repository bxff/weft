---
title: API
description: Read notebooks, edit text and restore pages from a local script.
---

The tablet uses the Rust SDK, `weft-revisions`. The browser and local HTTP adapter run the same code through WebAssembly. They decrypt notes and merge edits on your device. The relay stores encrypted revisions.

## Connect

In [Devices and API keys](/settings/keys), name your app, choose **Create API key**, then **Save as file**. Anyone with the key can read and edit your library. Keep it private. Revoke it in Settings to stop future requests. The app can still read copies it saved. If you change your library key, replace the API key too.

The HTTP adapter runs on your computer. It decrypts notes locally. Only the authorization token and encrypted changes go to the relay.

From the repository root, install Bun and Rust dependencies and start the adapter. Use the address of your relay and the path to your saved key.

```sh
export WEFT_RELAY=https://your-relay.example
export WEFT_API_KEY_FILE=/path/to/weft-api-key
chmod 600 "$WEFT_API_KEY_FILE"
bun install --frozen-lockfile
sh device/revisions/build.sh
bun device/revisions/examples/http.ts
```

In another terminal, set the same two variables. The helper sends a short header to the local adapter. Keep it on `127.0.0.1`.

```sh
DOCS=http://127.0.0.1:8990/api/documents
weft_header() {
    bun device/revisions/examples/http.ts --header
}
weft_header | curl -fsS -H @- "$DOCS"
```

Set `DOC_ID` to a notebook’s `documents[].id` and list its pages.

```sh
weft_header | curl -fsS -H @- "$DOCS/$DOC_ID"
```

If a document needs a tablet, the list includes `availability` and reads return `423`. Send `POST /api/documents/{id}/sync` to request it. A `202` means it’s queued or syncing. Check the list again. Once `availability` disappears, use the same document ID.

## Create or move an item

Send JSON with `Content-Type: application/json` and the same `x-api-key` header.

- `POST /api/documents/new` accepts `{"kind":"notebook","name":"Field notes"}`. Use `"folder"` for a folder. Supply the same lowercase UUID as `id` on every attempt if your script retries.
- `PATCH /api/documents/{id}` takes the item’s `listingRevision` and any of `name`, `pinned` or `parent`. Use a folder ID for `parent` or `""` for **My files**. On `409`, read the listing again before deciding whether to retry.

## Name a page

The notebook response includes an optional `name` on each page. Send `PATCH /api/documents/{id}/pages/{page}/name` with the notebook’s `revision` and the new `name`. Use 1 to 256 characters. If you get a `409`, fetch the notebook again before retrying.

## Edit page text

Set `PAGE_ID` to a `doc.pages[].id` from the notebook response. Export the page URL for Python.

```sh
export PAGE="$DOCS/$DOC_ID/pages/$PAGE_ID"
```

Read the text and its revision. Send back both with your edits.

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

To preview an earlier save, append `?revision={id}` to a read such as `GET /text`. To restore it, send the current `revision` and the chosen version’s ID as `source` to `/revert`. Retry the same request if the reply is lost. It returns the original result even if someone has edited the page since. If you get a `409`, read the history again.

Download the source PDF with `GET /api/documents/{id}/file`.

## SDK

The [Rust example](https://github.com/bxff/weft/blob/main/device/revisions/README.md#rust) reads changed files by revision. The [Bun example](https://github.com/bxff/weft/blob/main/device/revisions/README.md#bun) opens a notebook with the WebAssembly client. [Named drafts](https://github.com/bxff/weft/blob/main/device/revisions/README.md#named-drafts) let a script save work without changing the live notebook until you merge.

For standalone native page bytes, use [`@bxff/rm-format`](/docs/tools#npm-packages).

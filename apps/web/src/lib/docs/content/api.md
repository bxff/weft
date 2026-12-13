---
title: API
description: Read notebooks, edit text and restore pages from a local script.
---

The tablet uses the Rust SDK, `weft-revisions`. The browser and local HTTP adapter run the same code through WebAssembly. They decrypt notes and merge edits on your device. The relay stores encrypted revisions.

## Connect

In [Access](/settings/keys), choose **Create API key**. Save it privately as `WEFT_API_KEY` in your script’s environment. This key authorizes reads and writes across your account. Revoke it in Access if you lose it.

On a trusted computer, install Bun and Rust. From the repository root, start the adapter with your relay’s origin and your **library** recovery key. Replace both example values.

```sh
export WEFT_RELAY=https://your-relay.example
export WEFT_KEY_FILE=/path/to/library.weft-key
bun install --frozen-lockfile
sh device/revisions/build.sh
bun device/revisions/examples/http.ts
```

The adapter reads your key locally. It sends your API credential and encrypted changes to the relay. Keep the adapter on loopback. Local scripts with the API key can read and change your notes through it.

In a second terminal with `WEFT_API_KEY` set, list documents. Set `DOC_ID` to a notebook’s `documents[].id` before running the second request.

```sh
DOCS=http://127.0.0.1:8990/api/documents
curl -fsS -H "x-api-key: $WEFT_API_KEY" "$DOCS"
curl -fsS -H "x-api-key: $WEFT_API_KEY" "$DOCS/$DOC_ID"
```

If a document needs a tablet, the list includes `availability` and reads return `423`. Send `POST /api/documents/{id}/sync` to request it. A `202` means it’s queued or syncing. Check the list again. Once `availability` disappears, use the same document ID.

## Create or move an item

Send JSON with `Content-Type: application/json` and the same `x-api-key` header.

- `POST /api/documents/new` accepts `{"kind":"notebook","name":"Field notes"}`. Use `"folder"` for a folder. Supply the same lowercase UUID as `id` on every attempt if your script retries.
- `PATCH /api/documents/{id}` takes the item’s `listingRevision` and any of `name`, `pinned` or `parent`. Use a folder ID for `parent` or `""` for **My files**. On `409`, read the listing again before deciding whether to retry.

## Edit page text

Set `PAGE_ID` to a `doc.pages[].id` from the notebook response. Export the page URL for Python.

```sh
export PAGE="$DOCS/$DOC_ID/pages/$PAGE_ID"
```

Read the text and its revision. Send back both with your edits.

```python
import json
import os
from urllib.request import Request, urlopen

url = os.environ["PAGE"] + "/text"
headers = {"x-api-key": os.environ["WEFT_API_KEY"]}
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

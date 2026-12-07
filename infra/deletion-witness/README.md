# Private deletion witness

The relay uses this Worker to record and replay account deletion intents independently of its VPS and backups. D1 stores only an opaque encrypted Clerk account identifier, a keyed fingerprint for idempotency, the provider binding, and an increasing sequence. The encryption key stays with the relay and its operator recovery material. Neither Cloudflare nor the Worker needs that key. This service never receives notebooks, email addresses, or names.

## Deploy only on Workers Free

Use a Cloudflare account whose Workers plan is already **Free**. Confirm the plan before creating resources and leave paid upgrades disabled. The configuration uses a Worker and D1 only, without analytics logs, queues, object storage, or paid features. D1 rejects additional writes and reads at its Free limits. The relay must pause new deletion acknowledgements and fail closed for restores if the witness cannot answer. [D1 Free limits and enforcement](https://developers.cloudflare.com/d1/reference/faq/)

From this directory, copy `wrangler.example.jsonc` to a private local config and fill in the D1 database identifier created on Workers Free. Use a distinct, immutable `WITNESS_DEPLOYMENT` for each relay. Keep Wrangler authenticated to the correct account. Apply the migration and seed the exact deployment identifier, replacing `replace-with-relay-id` with the configured value.

```sh
wrangler d1 migrations apply WITNESS_DB --config wrangler.local.jsonc --remote
wrangler d1 execute WITNESS_DB --config wrangler.local.jsonc --remote \
  --command "INSERT INTO witness_deployment(singleton,deployment) VALUES (1,'replace-with-relay-id')"
wrangler secret put WITNESS_TOKEN --config wrangler.local.jsonc
wrangler deploy --config wrangler.local.jsonc
```

Set `WITNESS_TOKEN` to a high-entropy, URL-safe secret, such as the 64 lowercase hex digits produced by `openssl rand -hex 32`. Configure the same token in the relay through its secret configuration. Keep the token and the relay's separate encryption key out of source, logs, and the Worker configuration file. Keep operator-controlled copies so a clean relay host can read and decrypt recovery records. The Worker hostname is reachable on HTTPS, and both API operations require the token and an exact deployment match. The service exposes no public list or storage object.

## Verify before enabling account deletion

- Run `bun test infra/deletion-witness/worker.test.ts` from the repository root. It exercises the schema and protocol against SQLite.
- On a disposable test deployment, verify that an unauthenticated list is denied. Confirm that an authenticated empty list reports the configured deployment and generation zero. Submit only synthetic encrypted test intents and check that a retry returns the existing sequence. Use a fresh empty witness for production.
- Verify a restore after a synthetic deletion. The restore must apply the witness's recorded deletion before serving the old account's namespace. Confirm the result with both browser and tablet credentials and confirm an unaffected account still works.
- Keep D1 outside relay restore operations. If D1 itself loses state, stop deletion and restore operations until you can positively establish that all acknowledged intents are present.

## Relay protocol

Send `Authorization: Bearer <token>` and `X-Weft-Deployment: <deployment>` on every request. Only `GET /v1/intents` and `POST /v1/intents` are supported. Responses are marked `Cache-Control: no-store`.

- `POST` accepts `{subject,user_id,provider_tag}` as JSON. `subject` and `provider_tag` are lowercase 64-digit hex. `user_id` is the relay's opaque base64url encryption envelope. Both new appends and matching retries return `{deployment,seq,subject,user_id,provider_tag}` with status 200. Reusing a subject with a different provider binding is rejected. For a retry, the response includes the original envelope.
- `GET` accepts `after` (exclusive, default zero) and returns `{deployment,high_water,items,next}`. Items are ordered and limited to 100. When `next` is non-null, pass it as `after` and send the first page's `high_water` as `through` for every subsequent page. This reads the same prefix even with concurrent appends. Reads use the direct D1 binding, which queries the primary. A requested bound above the current primary high-water mark returns a conflict. [D1 primary read semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/)

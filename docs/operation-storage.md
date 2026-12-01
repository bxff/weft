# Lossless notebook operation storage

This changes only how the relay stores operation payloads in SQLite. The
browser and tablet still receive the original bytes. Sequences, authors, edit
history, snapshots, retention and restore targets are unchanged.

A normal install or upgrade still writes the original format. The compatible
relay can read either layout. Small or incompressible operations stay raw in
the packed layout too. Storage limits and usage meters still count the original
payload bytes, so compression does not increase the amount of history a relay
or browser may have to decode.

## Activating on an existing database

1. Install and verify a relay that supports both layouts. Keep its source or
   image as the rollback target. An older relay cannot safely read a packed
   database and will refuse to start on it.
2. Stop **every** relay using the database, and take a verified backup of the
   DB and its associated blob directory. Ensure there is spare disk space and
   pass the stopped relay's actual DB path to the compatible maintenance code:
   `bun apps/cloud/src/op-storage.ts pack /data/weft.db`. This is an explicit
   maintenance operation, not part of deploy, service restart, or startup.
3. The command switches storage layouts and packs old payloads in committed
   batches of at most 128 rows and 32 MiB of original payloads. If interrupted, rerun it with the relay still stopped. Each batch
   preserves operation IDs and bytes; a compatible relay can read already
   committed mixed rows. New operations are packed after activation. Restart
   the compatible relay and verify an existing notebook and its history.
4. The command reports payload bytes saved, not immediate filesystem
   shrinkage. SQLite may keep freed pages for reuse. If returning space to
   the filesystem is necessary, use SQLite `VACUUM` during maintenance
   only after verifying the backup and checking its temporary space needs.

### Run the maintenance command from the Compose image

Use the same Compose files and project name as the existing deployment. For
the basic self-host configuration:

```sh
compose() { docker compose -f docker-compose.yml -f docker-compose.selfhost.yml "$@"; }
compose stop cloud
# Take and verify the backup before the next command.
compose run --rm --no-deps --entrypoint bun cloud src/op-storage.ts pack /data/weft.db
compose up -d --no-build cloud
```

If the relay uses a different database path, pass that path instead. For
rollback, replace `pack` with `unpack` and keep the compatible image until it
succeeds. The standard image already includes the maintenance script.

## Rolling back

A compatible relay can be restarted on packed data without a migration. Before
using an older relay, stop all processes, verify a fresh backup, then run
`bun apps/cloud/src/op-storage.ts unpack /data/weft.db` with the compatible
maintenance code. This restores each original payload and only then restores the
old layout. It may need more disk space because the raw data is larger. Rerun
an interrupted unpack before attempting an older binary. Do not discard writes
by restoring the pre-pack backup as a code rollback. Backups made while packed
also require the compatible reader or a successful unpack before use with an
older relay.

# Opt in to compatible self-host updates

Weft does not install self-host updates or contact the update channel by
default. Use the manual upgrade in [the self-host guide](SELFHOST.md) for
full control, custom deployments, and changes that need operator review.

The optional channel is an allowlist of **specific upgrade paths**. It is read
from the public Weft GitHub repository, not from weft.page. A patch version is
not automatically safe. The channel names the exact commit you must already
have, and the release tag and exact commit you may move to. If there is no
matching entry, nothing changes. A check does not send notebooks, device IDs,
or credentials.

From your existing managed Compose checkout:

```sh
bun scripts/selfhost-update-channel.mjs --check
```

This prints an eligible tag and commit, if any, without installing it. To
opt in, run the same command with `--apply`, or run that command from your
own timer during a maintenance window. Use the same account, checkout,
Compose settings and build environment as for a manual upgrade, including
any applicable TLS/release profiles or public editor keys. Set up and test
a manual upgrade first. For example, add this to the Compose operator's
crontab, adjusting the paths and local maintenance time:

```cron
17 3 * * * cd /srv/weft && /usr/local/bin/bun scripts/selfhost-update-channel.mjs --apply
```

The timer is outside of the container; neither the web app nor the relay
gets access to the Docker socket. To opt out, remove the timer. Expect a
brief connection interruption during the update.

If staging, backup, or readiness fails, check the command's output before
retrying. Do not restore an old database over newer writes. An ineligible
security fix may still warrant a prompt **manual** upgrade; keep watching
release notes rather than assuming this optional channel covers every fix.

## Publishing an eligible path

1. Create a protected `selfhost-vMAJOR.MINOR.PATCH` tag and a GitHub release
   describing the build and changes. Leave the repository-wide “latest”
   release selection alone; tablet releases are separate.
2. Exercise the actual old-to-new Compose upgrade for **each** source commit
   you plan to allow. The CI smoke can be run against another supported
   predecessor with `WEFT_UPGRADE_FROM=<old SHA> bash scripts/test-selfhost-upgrade.sh`
   from the checked-out candidate. Check that the data directory, paired
   device, and queued browser edits survive. Do not list any path that requires a data
   migration or new settings, or changes the device/browser sync protocol.
3. Review a PR to add `{"from":"<old SHA>","tag":"<tag>","commit":"<new SHA>"}`
   to [selfhost-updates.json](selfhost-updates.json). Use full commit SHAs;
   list at most one next step per source commit. The updater checks the
   tag against the selected SHA before it builds. This channel starts empty.

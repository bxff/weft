---
title: Paired sync
description: Use Weft and reMarkable Cloud together on Paper Pro.
---

On Paper Pro, paired sync lets you edit a notebook in both Weft and reMarkable’s apps. It’s experimental. The standard install pauses reMarkable Cloud.

## Why there are two copies on the tablet

Weft syncs the notebook you write in. reMarkable Cloud syncs a second copy in a private folder. Separate files keep the two services from writing over each other. Weft records changes from both copies in one encrypted history for each paired notebook. Backups, incomplete downloads and files Weft can’t safely merge can take extra space.

![The Paper Pro exchanges edits between the notebook you use and the private copy for reMarkable Cloud.](./figures/paired.svg)

Underline a sentence in the reMarkable app. The change reaches the private copy first. Weft records it and merges it into the notebook you open on the tablet.

In the other direction, Weft waits until reMarkable’s sync service is idle. That’s why Library can show a pending reMarkable copy after Weft has finished syncing. Keep your tablet online and check the page in the reMarkable app.

**reMarkable Cloud can receive your whole tablet library**, including files you exclude from Weft. Weft’s end-to-end encryption covers only the Weft copy. reMarkable [uses Google-managed keys for its cloud storage](https://business.remarkable.com/security-guide).

## Existing tablets

[Install Weft](/install) and check that your library opens. Back up both tablet libraries and leave room for the second copy. To pause paired sync, [switch back to Weft alone](/docs/paired-sync#return-to-weft-alone). Both libraries remain on the tablet. To protect them, `weft uninstall` stays blocked even after this switch.

When taking new snapshots, you can put them directly in the private rollback archive. This avoids copying both snapshots again during setup. Leave the archive untouched, keep a separate backup and allow space for the working library and encrypted history.

Follow the [Paper Pro pairing instructions](https://github.com/bxff/weft/blob/main/device/revisions/README.md#try-paired-sync-on-paper-pro). Keep `paired.json` for updates. Open a notebook in the official app to check that it reached reMarkable Cloud.

## When edits conflict

Weft can keep a browser underline and a circle from the reMarkable app if it can distinguish the marks. If one person removes a layer while another adds ink to it, Weft keeps the layer.

A missing underline could mean someone erased it, or that the other device never saw it. Weft checks earlier saves before removing ink. When it can’t tell, look for the other version in [History](/docs/editing#when-edits-overlap).

When you first pair a notebook, Weft checks that the pages, ink and photos match before resolving layout differences. It saves the original reMarkable copy privately on the tablet. If the Weft copy is at least as recent, its orientation wins. Weft checks template changes page by page, so choosing a grid on one page won’t undo a change on another.

A new notebook appears once its pages and the photos they use arrive. Other notebooks can sync while you wait. A file Weft can’t identify stays on the tablet and may pause paired sync.

## Return to Weft alone

Before [changing your recovery key](/docs/self-hosting#change-your-recovery-key), run this in your checkout.

```sh
bun apps/cli/src/cli.ts setup --weft-only
```

Both tablet copies and any files in reMarkable Cloud stay where they are. To resume, run `bun apps/cli/src/cli.ts setup --paired-profile paired.json` with the original profile.

A firmware update can pause paired sync or restart reMarkable’s service. [Check your sync settings](/install#firmware-updates) after an update.

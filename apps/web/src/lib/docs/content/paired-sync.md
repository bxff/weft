---
title: Paired sync
description: Use Weft and reMarkable Cloud together on Paper Pro.
---

Paired sync lets you edit the same notebook in Weft and reMarkable’s apps. It’s experimental and available on Paper Pro. The standard installation pauses reMarkable Cloud.

## Why there are two copies on the tablet

The notebook you open on the tablet is the one Weft syncs with your browser. reMarkable’s sync service works on a second copy in a private folder. The two services can finish writing without overwriting a file the other is still saving.

If you add a note in the reMarkable app, its sync service downloads it to the second copy. The Weft companion records the change, combines it with your other edits and updates the page you open on the tablet. In the other direction, it waits until reMarkable’s sync service is idle before updating that second copy.

**reMarkable Cloud gets a readable copy.** Its sync service can upload your whole tablet library, including notebooks you exclude from Weft. Weft’s encryption covers the copy on the Weft relay. reMarkable [uses Google-managed keys for its cloud storage](https://business.remarkable.com/security-guide).

## Existing tablets

Start with [Weft installed](/install) and a working encrypted library. Back up both tablet libraries and leave room for the second copy. After pairing, you can [switch back to Weft alone](/docs/paired-sync#return-to-weft-alone), but the standard uninstall command will stop while the separate library is configured.

Follow the [Paper Pro setup instructions](https://github.com/bxff/weft/blob/main/device/revisions/README.md#try-paired-sync-on-paper-pro) to prepare both copies. Keep `paired.json` for future updates. Check a notebook in the official app to confirm it reached reMarkable Cloud.

## When edits conflict

Say you underline a sentence in the browser while someone circles a word in the reMarkable app. If each mark has a distinct identity, Weft can keep both. If a layer was removed while someone added ink to it, Weft keeps the layer so you can see the new ink.

An older copy can arrive without the underline. That alone doesn’t tell Weft whether someone erased it or never saw it. Weft checks earlier saves before removing ink. When the evidence is missing, it keeps the competing version in [history](/docs/editing#when-edits-overlap).

A new notebook appears in Weft once its pages and linked photos arrive. Other notebooks can sync while a photo downloads. If Weft can’t identify a conflicting file, it keeps the file on the tablet and pauses paired sync.

## Return to Weft alone

From your checkout, run the following command before [changing your recovery key](/docs/self-hosting#change-your-recovery-key).

```sh
bun apps/cli/src/cli.ts setup --weft-only
```

Both copies stay on the tablet. Files already in reMarkable Cloud stay there. To resume paired sync, run `bun apps/cli/src/cli.ts setup --paired-profile paired.json` with the original profile.

A firmware update can pause paired sync or restart reMarkable’s service. [Check your sync settings](/install#firmware-updates) after an update.

# Back up a stock reMarkable over USB

Make this backup **before enabling Developer Mode** on a Paper Pro. Enabling it
factory-resets the tablet. This command needs no Weft account, Connect,
Developer Mode, SSH or relay. It doesn't change files on the tablet or start
the Weft installer.

## Local setup wizard

From a source checkout with Bun installed, run `bun install` and then
`bun apps/cli/src/desktop.ts`. The wizard opens in your normal browser and
talks only to a local helper. Scan the tablet, review the inventory and free
space, and save the archives to a new backup folder. Use **Verify saved backup**
to recheck its manifest and archive checksums, including after restarting the
wizard. This checks only the saved copy and can guide a manual import after
the tablet has already reset. Make a fresh USB backup to get pre-reset
guidance. Use **Quit** in the wizard to stop the helper.

The guided setup pauses on missing, unverifiable, or unsupported archives.
It can guide manual stock USB import for native notebooks, PDFs, and EPUBs
whose archives fit the USB import limit. Review unlisted data separately
before manually enabling Developer Mode. After the tablet resets, import
and open each archive on the tablet before continuing to the existing Weft
installer. The local helper does not change tablet settings, perform the
reset or import, or receive your pairing token or SSH password.

To build an unsigned local executable for your current OS and architecture,
run `bun build apps/cli/src/desktop.ts --compile --outfile /path/to/weft-backup`.
This is a source preview. Signed distribution and physical tablet and Windows
compatibility still need validation.

## Terminal backup

1. Connect a USB data cable, unlock the tablet, and enable **USB web interface**
   under **Settings → General settings → Storage**. Make sure any cloud-only
   files you want to protect are downloaded onto the tablet first. A file can
   appear in My files without the USB server being able to export it.
2. From a current Weft source checkout with Bun installed, run `bun install`.
   Choose a **new** folder outside the Weft checkout so your private
   notebooks cannot be accidentally committed, and run:

   ```sh
   bun apps/cli/src/cli.ts backup --output "$HOME/reMarkable backup"
   ```

   Before it starts, the command shows any sizes the tablet reports and how
   much space is available on the destination drive, if it can check. Tablet
   sizes are not compressed archive sizes, and some may be unknown. Add
   `--dry-run` to list each size without writing anything. In an interactive
   terminal, press Enter for the recommended backup or type `n` to skip
   without saving files. With noninteractive input
   or output, `--output` starts the backup without asking. A scan or an
   intentional skip exits normally but is **not** a backup.

   Leave the tablet unlocked and awake, and don't edit or move files during the
   transfer. The backup reports actual transferred bytes by document and in
   total. The destination contains editable native `.rmdoc` archives under
   `library/`, and `manifest.json` records their original names, paths, IDs and
   any failures. `downloadComplete` covers export and archive checks only;
   it does not mean every file can be restored over stock USB. If a page is
   missing a linked image, Weft keeps the archive and names the missing file
   in the report.
3. If the command reports failures, finds no files, or detects a change to the
   library listing, **do not reset based on this run**. If the destination fills
   up, already-finished archives stay in place, but the backup is incomplete.
   Existing backup folders aren't overwritten; run again into a new folder after
   addressing the problem. The USB interface may need to be toggled off and on
   after a stuck transfer.
4. Review the manifest and confirm that you have a restore path for everything
   you need. The [stock USB importer](https://support.remarkable.com/s/article/Importing-and-exporting-files)
   documents a **100 MB per file** limit. Verify a separate restore path
   for any larger or unsupported archive before changing the tablet. If you
   have a separate disposable test tablet, you can try an archive there.
   After the intended tablet has reset, import the supported archives and open
   them to verify editable ink and text, pages, and PDF annotations before
   installing Weft. The relay `restore-notebook` command uses a different format.

Without Connect, [reMarkable's 50-day window](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription)
applies to files you've opened or used **and** successfully synced online.
The USB file list doesn't tell you whether the cloud has a recoverable copy
with your latest changes. If you see a **Not syncing** badge on the tablet,
check that file first, but don't skip other files based on the badge or their
age. Back up every document in My files that the USB interface can export.

This backs up documents the stock USB interface can expose, not the device,
the cloud account, or deleted items outside My files. Folder paths are saved
on the computer but are not reconstructed by manually importing an archive.
Archive checks and an unchanged listing cannot prove an atomic tablet
snapshot or that every device setting, tag or template will restore. Keep
the originals until you have verified the backup.

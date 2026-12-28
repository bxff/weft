# Tablet UI extensions that can disappear safely

**Decision, 28 December 2026.** Use an ordinary notebook to put named choices in Xochitl’s existing page tag picker. A user can select pages, apply a label and immediately filter the notebook offline. A separate, approved Weft operation can make a new editable notebook from the saved set. See the [stock Xochitl experiment, pictures and release results](../tools/tablet-ui-lab/stock/README.md). This worked on emulated reMarkable 2 hardware. No tablet build is qualified for production.

This gives developers a small surface for document workflows. Adding an independent button, taking over a pen gesture or hosting another application would require additional interfaces. We found no documented way for Xochitl to host and independently revoke those controls.

An update can preserve the extension, remove just the extension, or take down the editor with it. Only the first two outcomes are acceptable. We cannot promise the first on every future release. Keep [automatic updates](https://support.remarkable.com/s/article/Here-s-how-reMarkable-rolls-out-software-updates) on, even if no compatible extension is available. Never put an extension on the path to boot, unlock, input, saving, sync or the next update.

## The safety test for a new Page overview action

**A new button needs a willing owner.** The application must already offer a place for a command and control when it appears, runs and disappears. The [developer documentation](https://developer.remarkable.com/documentation/software-stack) puts unlock in Xochitl on encrypted tablets. The [stock sync protocol implemented by Weft](../device/rmsyncd/src/dbus.rs) has no such command request. Our limited read-only check on one Paper Pro found no advertised selection action on the synchronizer. This is evidence about one interface and one observation. It cannot rule out private mechanisms. Installing an in-process bridge would make that bridge part of the editor's failure path.

Four distinct questions matter. Protecting the executable answers only the first.

| If the integration fails… | Required property | What can establish it |
| --- | --- | --- |
| Can it change the installed system? | No installer, startup hook, binary, setting, updater, boot slot or system service writable by a package. | Authority review and OS enforcement. A digest comparison alone covers only the observed files at two instants. |
| Does the editor still start and unlock? | No dependency on extension readiness, storage, a helper, a response or recovery logic. | Startup graph and cold boot with all optional files absent. A watchdog that runs later cannot fix the first blocked unlock. |
| Can a user keep writing? | The editor owns controls, pen input, dismissal and saving. No guest code, synchronous RPC or unbounded work on its event loop. | Exercise actual input and saves while a peer stops responding or is killed. Test changes between press and release. |
| What happens to existing notes? | The package receives no files, ink, identifiers, credentials or write primitives. The effect is read-only and limited to the current selection. | Compare page order, content and selection, then reopen. Any feature that writes needs a different decision. |

### A smaller interface than a plug-in loader

The [Qt Quick fixture](../tools/tablet-ui-lab/Selection.qml) models what an application vendor could supply. Its **Compare drafts** button pairs the first half of a selection with the second half. Select pages 1, 3, 4 and 6 and the result is 1 beside 4, then 3 beside 6. The application renders only its own thumbnails. The whole [developer contribution](../tools/tablet-ui-lab/drafts.pairs) is 24 bytes. Each of four lines lists the order for two, four, six or eight selected pages. For example, `1324` refers to positions within the selection. A user can review every case in advance.

The [owner](../tools/tablet-ui-lab/selection.py) holds the approved digest, label and privileges. The proposal includes no package code, fonts, rendering language, coordinates, tap handler, launch path or general-purpose data channel. The owner accepts one complete, approved permutation table. It never consults a helper during a tap. Changing the ordering requires a new review. A new kind of effect requires a new owner capability. A browser, pen remapper or KOReader needs a different interface.

1. Start with the action absent. Only an unlocked owner with an exact qualified offer and local approval can begin. The two test offers are fictional. Real tablets have no adapter.
2. Keep the ordered selection private. Accept one matching reply within two seconds without blocking the UI. Never retry automatically. Unknown formats, corrupt bytes, wrong approval, incomplete replies, failed senders and timeouts leave the command unavailable.
3. A fresh control has a 30-second lease. Its identity must match on press and release. Dismissal, any document or selection change, lock, loss of approval, update or rollback discards the previous grant and preview. A known version can use the same reviewed bytes again with a fresh grant. Recheck the deadline on use even if a timer was delayed.
4. A real owner would need authoritative lifecycle events, revocation on suspend, trusted compatibility and policy state, a bounded input queue and resource isolation. The lab uses a fixed local receipt and a monotonic clock. Both tests and the offscreen UI can advance the clock to exercise expiry. It does not implement authenticated firmware detection, secure storage, a distribution protocol or an OS sandbox for native code.

### What failed and what kept working

The [offscreen driver](../tools/tablet-ui-lab/qt_selection.py) runs real Qt Quick with synthetic pages, synthetic lock state and a temporary ink file. On cold start, the owner opens, unlocks and saves before any provider runs. It saves again even when the package is missing, is a pipe with no writer or is 128 MiB long. Lock cancels a pending pen stroke and a pending selection. An expired preview closes and an expired press cannot activate. A negative control waits synchronously for 200 ms on a separate stalled child. No Qt timer callbacks run during that wait. With the same stalled child and a nonblocking handoff, the timer advances, a stroke renders and saves, and the test unlocks and reselects pages. A dead sender, short or excess output, unapproved layout, blocked writer and timeout each leave the command absent. Closing and rebuilding the window recovers seven marks and accepts another. The harness uses fixed child programs for faults. It executes no downloaded extension. The driver hashes only the trusted owner sources at the start and end. Only the child opens the package, with a 25-byte read limit. The source hashes check for changes to those three files. They cannot prove isolation.

The [contract tests](../tools/tablet-ui-lab/test_selection.py) cover 41,066 valid **individual row** permutations and all 6,120 one-byte substitutions of the approved package, plus stale responses, interrupted presses, expiry, permission changes and drift. These are finite tests of a deliberately small language. They do not cover arbitrary native code, real boot, physical unlock, e-ink timing, the proprietary editor or future updates.

To reproduce, install the ordinary lab requirements described [below](#reproduce-without-a-tablet). Only the Qt test needs the extra dependency. Use a new output directory for the optional screenshots. To exercise only startup and ordinary editing with the package absent or damaged, use `--startup-only` in place of the directory.

```sh
"$out/env/bin/python" -m pip install PySide6-Essentials==6.10.2
"$out/env/bin/python" -B "$lab/qt_selection.py" "$out/qt"
```

### Testing the same executable on public Paper Pro runtimes

I inspected three [public ferrari SDKs](https://developer.remarkable.com/links#remarkable-software-development-kits) and tested native Qt code inside a disposable ARM64 Debian guest. These are SDK versions for the product. They do not identify the software release on the observed tablet.

| Software release | SDK | Target Qt | Public text files searched | D-Bus interface files |
| --- | --- | --- | ---: | --- |
| 3.27.0.97 | 5.7.119 | 6.8.2 | 25,084 | 0 |
| 3.28.0.172 | 5.8.203 | 6.10.3 | 25,946 | 52 for NetworkManager |
| 3.29.1.0 | 6.0.112 | 6.10.3 | 26,559 | 52 for NetworkManager |

I checked the target sysroot’s include tree, published D-Bus XML, QML type metadata and pkg-config files for Xochitl, reMarkable namespaces, Page overview and registration of page or selection actions. No matching declaration surfaced. The only target paths named for Xochitl were two license metadata records in the last kit. This is a limited name search with many repeated files. It cannot exclude differently named or private interfaces. Both newer SDKs include a [Wayland client plugin](https://doc.qt.io/qt-6/wayland-and-qt.html). That tells us neither whether a compatible compositor runs on the tablet nor whether it can mediate an editor selection.

For the native test I built a small C++ driver once against the oldest kit’s public Qt APIs. I loaded the same [QML](../tools/tablet-ui-lab/Selection.qml) with `QQuickView` and used Qt Test to select thumbnails, press the action and draw. Each stage used its SDK’s ARM64 loader, Qt libraries, QML imports and offscreen plugin. Each process checked its own loaded Qt paths. The executable digest, owner code, QML and developer table stayed fixed across **3.27 → 3.28 → 3.29 → 3.27**.

In a run of 36 fresh processes, each of the four stages started with the optional feature absent. A separate guest controller launched constrained senders only after the editor had opened, saved and selected pages. Twice per stage the approved table produced 1 beside 4 and 3 beside 6. The other seven cases per stage left the button absent. They covered a missing sender, unsolicited valid bytes without permission, oversize data, an unapproved order, valid output followed by exit 71, a delayed reply and a cgroup memory kill. Locking mid-stroke emitted neither a stroke nor a selection. The app saved a mark before and after each attempt, plus one during each delay. The append-only test file retained all 76 records across restarts. The final success in each stage used a fresh application launch and grant. A separate Python test exercises reactivation in the same window.

**A real dependency failed when returning to the older runtime.** I compiled the same small data sender against both 3.29 and 3.27. Each delivered the 24-byte table on its own runtime. On the older Qt runtime the newer sender exited 1 before delivery because the loader could not find `Qt_6.10`. The already-open test editor saved both before and after that failure and showed no action. Fresh launches with the older sender on either side of the failed trial both worked. The three runs retained six records. This is the useful containment boundary. [Qt’s binary compatibility goals](https://doc.qt.io/qt-6/qt-releases.html#binary-compatibility) are directional and have toolchain and configuration conditions. They give no compatibility guarantee for Xochitl’s private UI.

The guest had no network adapter. Its stress senders ran under systemd with dynamic users, private devices and networking, no new privileges, restricted mounts, explicit inaccessible paths and resource limits. They checked that read and write opens of the test executable, QML and marks file were all denied before sending. The external driver used fixed faults and dropped output after a nonzero exit. The app took at most 25 bytes from a nonblocking pipe and closed the opportunity after 1.75 seconds. In the delay case, editing also disabled activation, and the driver discarded the reply after the app exited. That case demonstrates ongoing edits and a timeout. It cannot isolate rejection of late bytes by the native app. The Python contract tests independently check late delivery against their two-second deadline. The native run checked only the approved four-page arrangement. The portable Python contract tests cover the other sizes. The C++ probe and guest launcher are separate local experiments. The checked-in Qt driver above exercises the same QML on desktop.

This is a test of portability and failure handling in an application we control. The test harness supplies the command, synthetic eligibility and fault schedule. Its test file stores stroke coordinates. A real application must provide the selection, lifecycle and permission checks. No firmware was updated or rolled back. This did not exercise Xochitl, native note files, the tablet kernel, display, unlock or hardware input.

## A command reached through the stock UI

Vellum's [Create document from pages](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/create-document-from-pages/VELBUILD) adds an item to Page overview → More. That recipe requires the resource rebuilder, Librarian, Qt Command Executor, rm-pdfium and software in `[3.27, 3.30)`. We tested another way to obtain an editable notebook from a selection.

1. **In Xochitl**, open Page overview, hold one page, select others and choose [Tag](https://support.remarkable.com/articles/Knowledge/Tags) under More. A separate guide notebook with a **file tag** named **Collect** made this choice available in an untouched source notebook. It can also be typed by hand. Apply it, close the menu and tap the resulting filter to see the group even offline.
2. **In a separate Weft client**, choose one source notebook and review the matching page numbers in live page order. Confirm once to make a new notebook. The source keeps its pages and tags. A repeat selection could be intentional. Never treat a persistent tag as an event or silently repeat an uncertain operation.
3. **Back in Xochitl**, open the new notebook and write on it. On 3.28.0.172 we used [USB web import and export](https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files) on the same running guest. It accepted the result, assigned new identities and preserved an offline edit across close, reopen and reconnect. This is an explicit file transfer. It gives no tap callback, knowledge of the open page, in-app prompt or automatic delivery.

The [desktop test](../tools/tablet-ui-lab/collect.e2e.ts) replays four inputs. One is synthetic, one is a saved 3.29.1.0 selection and two are 3.28.0.172 USB exports with different page groups. It runs the desktop build of `rmsyncd` with no D-Bus on a new temporary directory, a private PostgreSQL cluster, a random loopback relay and encrypted clients. Approval is programmatic. A file tag alone selected nothing. Tagging 3 and 1 out of three pages produced only 1 and 3, byte-identical and in order, under fresh document and page IDs. Dropping the reply **after** SDK commit yielded one attempt. A simulated subsequent pen edit synced to the copy alone. A clean client checked every source and destination page. For that multi-author edit only, the test resolves file-local author slots by UUID and compares the entire re-encoded page, including clocks. The other ink checks require exact bytes.

A tag can be synced, renamed, copied or applied accidentally. It conveys no permission. Revocation at the Weft client must work even if the guide, labels and every previously created document remain on the tablet. Never infer that a user just tapped a control from a label appearing in a snapshot. A USB import can assign other IDs again, so do not silently retry or reconcile by the proposed ID or title alone. Ask the owner to inspect the result after an ambiguous transfer.

### What a developer can ask for

The [prototype](../tools/tablet-ui-lab/collect.ts) uses four primitives. An owner supplies a **selected document**, an exact **page-tag filter** yields positions, a **single-use review** pins the snapshot and the owner can **create a detached notebook**. The desktop owner builds a guide with the approved labels as file tags and owns both [output layouts](../tools/tablet-ui-lab/actions.ts). The entire [Compare drafts package](../tools/tablet-ui-lab/compare.json) is this record.

```json
{"format":"weft.page-action/1","tag":"Compare drafts","title":"Draft comparison","layout":"layers"}
```

- **pages** copies whole pages in notebook order. The built-in Collect choice uses this layout. Copies can include author identifiers and retained deletions. Keep them private.
- **layers** requires two pages. Their visible strokes become two independently switchable layers on a new page. A third empty layer accepts notes. The first drawing and Notes start visible. This version handles only flat, nonempty ink made of version 2 line records without moves, retained tombstones or nested groups. The writer would round fractional pen samples from version 1, so the comparison refuses those even when a whole-page copy is possible. It accepts up to 1,024 lines per page and 65,536 points in total. The new page must fit in 2 MiB. See the [native layer test](../tools/tablet-ui-lab/stock/README.md#compare-two-drawings).
- The operator approves the exact SHA-256 separately. Use compact UTF-8 JSON in the field order above with one final LF, at most 256 bytes. Labels and titles use 1–32 ASCII letters, digits and single internal spaces and start with a letter. Collect is reserved in any letter case. Duplicate keys, unknown fields or an unapproved replacement disarm the current review. The digest identifies bytes. It does not establish who wrote them.
- No package receives code execution, files, credentials, device access or an SDK client. The adapter is trusted test code with full access to a disposable account. The lab supplies the confirmation programmatically. There is no shipping manager, real firmware approval or production permission system here.

- Only two fictional builds are allowed. Every new observation, lock, expiry, disconnect reported by the owner or restart invalidates pending work. A new known build or rollback needs a fresh grant. The client checks the source library, document, listing and book revision and exact catalogue again after preparing the copy. Any failure consumes that review. There is no background polling of user notebooks.
- Limit the input to a v2 portrait notebook with up to 512 pages and 16 selected blank-template, single-visible-layer v6 ink pages. Only simple black or blue ballpoint and fineliner records on standard paper are eligible. Reject overlays, attachments, text, unknown records, ambiguous tags and incomplete pages.
- The SDK cannot atomically couple a read of A to creation of B. The source could change after the last observation, including while offline. The result represents the approved snapshot. A late lock cannot recall a sent import. After a lost reply, reconcile the fresh destination ID before another manual attempt. A production broker would need a durable intent and receipt, authenticated session expiry, bounded decoding in a separate worker and enforced read and create scopes. A valid-looking, malformed or oversized document can still exercise a stock parser or consume storage. Keeping code away from Xochitl does not prove zero data risk.
- The documented action is **tagging**. The on-disk `pageTags` representation is an implementation detail. An unknown producer or schema must leave the feature off. The lab reads no live tablet store. reMarkable [warns against changing stored documents while Xochitl runs](https://developer.remarkable.com/documentation/xochitl). Avoid watchers that edit its directory. Do not add an installer or boot service.

Reproduce on a development computer as an ordinary user with Bun, Rust, PostgreSQL 18, the WebAssembly target and `zip`. Use the [SDK local setup](../device/revisions/README.md#try-it-locally) through the companion build. Set `WEFT_TEST_PG_BIN` to the directory with `pg_ctl`, `initdb` and `postgres`. From the repository root, with no credentials or personal profile in the test environment, run

```sh
bun --no-env-file test tools/tablet-ui-lab/collect.test.ts
env -i PATH="$PATH" HOME="$HOME" WEFT_TEST_PG_BIN="$WEFT_TEST_PG_BIN" \
  WEFT_RMSYNCD="$PWD/device/target/release/rmsyncd" \
  bun --no-env-file tools/tablet-ui-lab/collect.e2e.ts
```

Append `--samples` to the last command to retain Action guide, Collected pages and Draft comparison as separate `.rmdoc` archives in a new private temporary directory. The default run discards them. The [field report](../tools/tablet-ui-lab/stock/README.md) distinguishes the repeatable replay from the separate emulator runs.

For a separate, authorized validation, use a spare, backed-up tablet, a throwaway library and synthetic pages. First use stock controls with no companion changes. Add and remove a page tag, a same-named file tag and a duplicate notebook, then reorder pages and inspect an export made through normal product controls. Verify the model, software version, identities, tag representation, ordering and absence of cross-selection. If normal export omits the metadata, record the limitation. Do not patch the device to recover it. Separately, in a pre-existing qualified test sync environment, verify first delivery, reopen, subsequent ink and stock operation with the optional client absent. For Compare drafts, check the native layer list, switch between both sources, annotate Notes offline and verify the original ink and the one new mark after reconnect. Interrupt **only** that client before and after confirmation. Check for duplicates and unchanged originals. Repeat across a normal automatic update with the feature initially off. A successful run qualifies only that tested combination. Exercise rollback in the simulator.

### Would one generic bridge solve the toolbar problem?

[SuperMod](https://github.com/pragmatically-dev/supermod) renders native planner and link controls by applying QML changes from an XOVI extension. [Inkling's bridge](https://github.com/nathanmarlor/inkling/blob/main/xovi-ext/README.md) moves much of the product to a separate daemon and avoids function hooks by traversing the Qt object tree. Its in-process code still supplies the button. Its maintainers describe freezes and crashes while developing that boundary. Avoiding fixed addresses helps with maintenance. It does not isolate a faulty lookup, event handler or renderer. Even a read-only filesystem and a clean restart leave the current session exposed.

A candidate for a **vendor** interface would be a single stock-rendered action list. Xochitl offers opaque selection handles, an unlock epoch, a bounded protocol version and well-known action IDs. The vendor keeps local labels, validation, confirmation, dispatch, drawing and failure handling. A peer can answer only with IDs for eligible actions. Xochitl ignores late or absent replies, revokes on any selection or lock change and continues to work if the peer never starts. The existing [sync interface](../device/rmsyncd/src/dbus.rs) does not offer this. No application-side package format can supply the missing stock call site.

## A developer API for controls in a separate reader

The user installs **Pin and return** and **Review by fives**. The first developer supplies [a bookmark function](../tools/tablet-ui-lab/bookmark.wat), the second [a navigation function](../tools/tablet-ui-lab/review.wat). The [reader window](../tools/tablet-ui-lab/window.py) owns the toolbar, page model, pen and input. Turn pages or write even when every add-on is absent. This window runs on a computer. No stock tablet code runs in the lab.

The [owner](../tools/tablet-ui-lab/controls.py) holds an approval for the exact module SHA-256, book revision and ordered pairs of label and allowed effect. The two built-in examples have fixed receipts. The local manager can supply independently reviewed choices instead. The guest cannot change them. On each fresh owner offer the host checks the fictional device profile, unlock state, 60-second lease, protocol and capabilities. Each module needs `position` and every effect on its buttons. Decline an unsupported module before mounting it. Only a tap on a current button can launch a guest.

`sim-buttons/1` has one export. All arguments and the result are signed 32-bit integers.

```text
press(buttonIndex, currentPage, pageCount, privatePin) -> number
```

- The button index starts at zero. Pages start at one. The private pin starts at zero and belongs to one module for one reader session. No title, page bytes, notebook ID, system clock or input stream crosses the boundary.
- A **pin** button can return only the current page. A **jump** button can return zero to do nothing or a valid page in this book. The owner checks the reply and performs the action. It can reject a number outside the book. It cannot establish that a valid page best matches the user's intent.
- The [disposable worker](../tools/tablet-ui-lab/guest.py) compiles at most 4 KiB of WebAssembly per press with [Wasmtime](https://docs.wasmtime.dev/security.html). No imports or WASI. One instance, zero guest memories or tables, 10,000 units of fuel including initialization. The parent additionally bounds time and output. Compilation is outside fuel accounting. A runtime or compiler defect and host resource exhaustion remain risks. A production worker would still need OS isolation and resource control.
- Dispatch one request at a time **per module**. Ink, page turns, new permissions, lock, expiration and version changes invalidate pending navigation. A failed module loses its controls and stays quarantined for that digest and build. The second module can still run. The [tests](../tools/tablet-ui-lab/test_controls.py) exercise real traps, infinite loops, wrong signatures, imports, invalid replies, worker loss, interruption and rollback. During a deliberate stall the owner took 36 strokes and turns and the other module navigated successfully.

### Local developer workflow

The [manager](../tools/tablet-ui-lab/manager.py) also accepts developer packages without edits to the reader. Run the environment setup under [Reproduce without a tablet](#reproduce-without-a-tablet) first. The following commands prepare a package and show the permissions and fingerprint to review.

```sh
py="$out/env/bin/python"
shelf=$(mktemp -d)
"$py" -B "$lab/manager.py" pack "$lab/bookmark.wat" "Pin here=pin" "Return=jump" > "$out/pin.json"
"$py" -B "$lab/manager.py" inspect "$out/pin.json"
```

Review the source and exact two controls. For this unmodified example, the expected digest is pinned below. Use a different digest only after reviewing the new release. For a second package, use slot 2 with `review.wat`, `Back five=jump` and `Forward five=jump`.

```sh
approved=af044b6c409f52ed621510bcb730f02792cefa95817498fdbca3dab461e09ad7
"$py" -B "$lab/manager.py" enable "$shelf" 1 "$out/pin.json" "$approved"
"$py" -B "$lab/window.py" --shelf "$shelf"
# After closing the window
"$py" -B "$lab/manager.py" disable "$shelf" 1
```

`Off` revokes the current session immediately. Change packages with the window closed. Each new owner offer reads the current approved packages. There is no background watcher. Expiry or a new offer ends an existing grant. A changed module needs fresh approval, even when it requests the same permissions. A firmware update alone never requires repacking.

The lab accepts a maximum of two 8 KiB JSON packages, with a fixed schema, no dependencies, hooks or paths. It stages a complete receipt in the same private directory, syncs it, renames it, then syncs the directory. A failure before rename leaves the previous selection intact. After rename, check the actual state if persistence is uncertain. An invalid or newer receipt stays off. Quarantine is separate and survives disable and re-enable. Use one manager at a time. The experiment trusts its local files and the operator who approves releases. A digest confirms byte identity only. The manager does not authenticate publishers or prevent a local writer from forging a receipt. Use only the lab fixtures in a disposable environment.

### The missing tablet interface

The boundary Weft can reuse is the one between a service and its client. Xochitl already knows how to talk to a sync service. We found no equivalent documented request for a third-party control, focus or window. Even [Quill](https://github.com/MaximeRivest/quill/blob/main/README.md), an independent display host, stops Xochitl and owns raw input. A loader or single shared QML shim inside the stock process would put its startup, parsing and rendering back in the failure path. One shim would concentrate maintenance and risk.

For a real tablet, require an existing host-owned slot that disappears on peer loss and cannot obscure unlock or intercept the pen. Without it, ship the runtime only inside a UI we own. A package manager can list compatible modules and disable them independently, but cannot supply that slot. Keep automatic updates on and leave the tablet unchanged when this prerequisite is missing.

## Start with what the tablet already does

- reMarkable documents [PDF import](https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files), [internal navigation links](https://support.remarkable.com/articles/Knowledge/Software-release-2-6-March-2021) and [writing on PDFs](https://support.remarkable.com/s/getting-started/step-5). A linked workbook can have its own index, tabs, checklists and writing areas. It stays a [separate document](https://support.remarkable.com/articles/Knowledge/Templates). It cannot add a global tool, edit another notebook or observe a tap. If links stop working, the pages can still be read in order provided the viewer renders them.
- [Methods](https://support.remarkable.com/articles/Knowledge/About-reMarkable-Methods) supplies vendor-distributed templates and workbooks. [Storage integrations](https://support.remarkable.com/articles/Knowledge/Integrations) exchange copies. The [web app](https://support.remarkable.com/articles/Knowledge/Web-app) offers document upload and Screen Share for viewing tablet content. None of those interfaces or the [developer portal](https://developer.remarkable.com/documentation) documents a third-party slot for a toolbar, gesture or overlay. A companion should use a document the user explicitly chooses, without screen capture.
- The [SDK](https://developer.remarkable.com/documentation/sdk) targets a product and OS image. The OS version and the software version shown to the user differ. The [Qt Quick example](https://developer.remarkable.com/documentation/qt_epaper#running-the-application) stops Xochitl to run another app. Even a perfectly portable app fails our coexistence requirement if it needs that handoff. [Xochitl](https://developer.remarkable.com/documentation/xochitl) has no cross-version compatibility guarantee, and [handles unlock](https://developer.remarkable.com/documentation/software-stack) on encrypted devices. [Developer mode](https://support.remarkable.com/s/article/Developer-mode) can erase data and reduce protections. Neither the workbook nor the lab requires it.

## What the community packages actually change

This comparison comes from inspecting the linked source revisions. No community installer was run.

| Layer | Mechanism and maintenance cost |
| --- | --- |
| [reManager](https://github.com/rmitchellscott/reManager/blob/4236b4830992857c5b095d1da69458b069f12aad/internal/vellum/metadata.go#L979-L1048) and [Vellum](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/README.md#how-it-works) | reManager filters releases by device, architecture and firmware and [checks an OS mismatch before upgrading mods](https://github.com/rmitchellscott/reManager/blob/4236b4830992857c5b095d1da69458b069f12aad/packagesservice.go#L834-L886). Vellum wraps Alpine apk with virtual model and OS packages. Its [upgrade path](https://github.com/vellum-dev/vellum-cli/blob/4d9079de0f23f36399f3ec4b81b2f6cb1b4546f4/src/commands/upgrade.rs#L41-L94) accounts for downgrades too. A [compatible release in an index](https://github.com/vellum-dev/vellum-cli/blob/4d9079de0f23f36399f3ec4b81b2f6cb1b4546f4/src/apk/compat.rs#L11-L45) says little about what a running UI will do. Reuse dependency, conflict and withdrawal information for discovery only. |
| [ddvk remarkable-hacks](https://github.com/ddvk/remarkable-hacks/blob/37e5197619c1437bf31e8b1c8ddb4b6d7394f46f/README.md) and [mb1986 rm-hacks](https://github.com/mb1986/rm-hacks/blob/08df12eca6803ca9b4d39bc8b34eae065a47579d/install.sh#L130-L199) | Different mechanisms. ddvk distributed binary patches for specific releases. The mb1986 installer selects a payload by Xochitl hash, installs QML cache data, changes service configuration and restarts the UI. Both depend on exact builds. A successful restart is a weak test of editing and unlock. |
| [XOVI](https://github.com/asivery/xovi/blob/2b99649f5e4fd6288be7792a8570bd16418adb70/README.MD) and [qt-resource-rebuilder](https://github.com/asivery/rm-xovi-extensions/blob/cb685038c0af2881bee6f24ed2ea83b43a0843a4/qt-resource-rebuilder/src/main.c#L300-L368) | The [starter](https://github.com/asivery/rm-xovi-extensions/blob/cb685038c0af2881bee6f24ed2ea83b43a0843a4/xovi-setup/start) uses temporary service overrides, preloads a native extension loader and restarts services. The rebuilder intercepts Qt resource registration. [QMLDiff](https://github.com/asivery/qmldiff/blob/fceacdd79e5cda2333a8a408bbde49901786aea5/src/lib.rs#L280-L323) transforms resource trees. This avoids hard-coding every address but still depends on native symbols, Qt, names, tree structure, patch order and behavior. [Rebuilding the lookup table](https://github.com/asivery/rm-xovi-extensions/blob/cb685038c0af2881bee6f24ed2ea83b43a0843a4/xovi-setup/rebuild_hashtable) itself interrupts the UI. It cannot establish semantic compatibility. |
| [AppLoad](https://github.com/asivery/rm-appload/blob/df974a6d641f37492df04013c53df2e5d6403488/xovi/template/src/main.cpp#L20-L36), [XOVI message broker](https://github.com/asivery/rm-xovi-extensions/blob/cb685038c0af2881bee6f24ed2ea83b43a0843a4/xovi-message-broker/README.MD) and [remagic Store](https://github.com/MaximeRivest/remagic/blob/30525a164f7127d831421b2c40280520468d7597/README.md) | AppLoad can run [a backend over a socket](https://github.com/asivery/rm-appload/blob/df974a6d641f37492df04013c53df2e5d6403488/src/library.cpp#L28-L60) or an external app. Its UI integration still registers QML types and a diff in Xochitl. The broker likewise needs an in-process endpoint. A catalog checksum and remagic's optional [reboot-loop guard](https://github.com/MaximeRivest/remagic/blob/30525a164f7127d831421b2c40280520468d7597/scripts/99-advanced-autostart.sh#L5-L21) cannot contain the first UI failure. |
| [Toltec](https://toltec-dev.org/) and [alternative launchers](https://remarkable.guide/guide/software/launcher.html) | Package distribution and application switching solve different problems. An alternative environment can offer its own APIs, but e.g. [Oxide's display server](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/oxide/VELBUILD#L176-L238) brings its own services and OS constraints. Competing for screen refresh or input, even from another process, cannot meet the stock-first requirement. |

### A concrete mismatch

The [Vellum rmhacks recipe](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/rmhacks/VELBUILD#L1-L29) accepts `3.24 ≤ software < 3.25`. Its pinned [pre4 entry point](https://github.com/asivery/rm-hacks-qmd/blob/69f905c2747da6bfc6fa79f7c505d43d559acbf2/0.0.11-pre4/zz_rmhacks.qmd#L1-L7) declares only `3.24.0.149`. QMLDiff [propagates that restriction to loaded files](https://github.com/asivery/qmldiff/blob/fceacdd79e5cda2333a8a408bbde49901786aea5/src/parser/diff/parser.rs#L1114-L1120). Its [version filter](https://github.com/asivery/qmldiff/blob/fceacdd79e5cda2333a8a408bbde49901786aea5/src/util/common_util.rs#L36-L64) can omit changes on a mismatch and permits changes with no version list or no environment version. Catalog eligibility, a matching name and safe activation are three separate checks.

In [Vellum at e84555b](https://github.com/vellum-dev/vellum/tree/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages) 120 of 190 recipes include the `ui` category. All 120 specify a software ceiling, 92 specify `<3.30`, and 119 depend directly on `qt-resource-rebuilder`. The [exception](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/ebook-fit-to-height/VELBUILD#L1-L13) uses `xovi-extensions`. This is a count of recipes, including older ones. It cannot measure adoption or breakage rates. To reproduce in a checkout of that revision, read the top-level assignments without executing the recipes.

```py
from pathlib import Path
import re

recipes = list(Path("packages").glob("*/VELBUILD"))
deps = []
for path in recipes:
    recipe = path.read_text()
    if re.search(r'^category="[^"]*\bui\b', recipe, re.M):
        deps.append(next(line for line in recipe.splitlines() if line.startswith("depends=")))
print(len(recipes), len(deps))  # 190 120
for term in ("remarkable-os<", "remarkable-os<3.30", "qt-resource-rebuilder"):
    print(sum(term in row for row in deps))  # 120, 92, 119
```

The cost varies. An [AppLoad packaging change](https://github.com/vellum-dev/vellum/commit/1ee6adeb1742923cdaca1cc1a5b8f02377e6ea0d) kept version 0.6.0 and extended its ceiling from 3.29 to 3.30. A [separate update for 3.29](https://github.com/vellum-dev/vellum/commit/bdc58606116af86887aa2fa18ac274312ff90b3e) touched 41 recipes, including a new BetterTOC release with a new lower and upper bound. [Puzzles](https://github.com/vellum-dev/vellum/commit/be2d2ffbbaef43045d5f5af16e368d0c619a24f6) acquired a ceiling at the **patch build** 3.28.0.172 despite using a launcher. A shared adapter can reduce the number of extension updates, but its own failure must be contained.

### How much of the catalog could be ported?

I classified all 120 UI recipes once by the main behavior in each description. This is a design estimate. It applies to that snapshot and counts related variants, shared dependencies and older releases separately. It measures neither popularity nor compatibility. **Zero unmodified Vellum UI packages are supported by this runtime.** The first four groups contain 94 ideas a separate Weft workspace could draw from if it owned the relevant features. Reproducing their behavior in that workspace would still leave the stock editor unchanged.

| Main behavior | Recipes | What the owner would have to provide |
| --- | ---: | --- |
| Reading and navigation | 21 | Page turns, viewport, selection, semantic links and reflow. Dictionaries need separate data rights. The lab implements only page position, a temporary pin and bounded jumps. |
| Editing and tools | 27 | Weft's own tool and layer state, focused input and undo transactions. Expose a small set of owner-defined actions. Never forward the raw stylus stream to guests. |
| Library and metadata | 21 | An explicitly chosen library, opaque item handles, read scopes and revision checks for any write. A shortcut must not confer access to other notebooks. |
| Presentation | 25 | A host-owned layout, menus, timers and status slots. Some changes would be irrelevant in a different UI. |
| Device, services or launcher | 18 | Keep out of the portable API. Includes frontlight, screen refresh, sleep, Bluetooth and sync controls. |
| Mixed or excluded | 8 | Four bundled Hacks releases, three shared foundations and one entitlement-related modification. No automatic port or entitlement changes. |

The separate 16 `apps` recipes have different needs. Nine declare `launcher`, five directly require AppLoad, one depends on the resource rebuilder and one is a terminal editor. A [QTFB compatibility server](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/qtfblight/VELBUILD#L1-L16) still depends on Oxide's display. Treat an app like KOReader as an independently supervised client of a virtual display, with an entirely separate policy for code, files, focus and resource limits. A full application must never fit through the button API.

<details>
<summary>Recipe assignment for the pinned Vellum snapshot</summary>

- **Reading** — `change-vertical-jump`, `dictionary-wiki-translator`, `disable-infinite-scroll`, `ebook-font-size-picker`, `enable-shortcuts`, `enable-shortcuts-scroll-page`, `four-finger-change-filter`, `gesture-contrast-toggle`, `gesture-reset-view`, `gesture-tap-to-page`, `link-touch-targets`, `nav-history`, `navigate-using-arrow-keys`, `prevent-notebook-zoomout`, `scroll-screen-up-or-down`, `tap-to-change-view-or-page`, `three-finger-swipe-to-reset-view`, `white-ebook-margins`, `ebook-fit-to-height`, `fix-custom-fit`, `highlight-reflow`.
- **Editing** — `button-press-for-pen-change`, `change-green-color`, `disable-selection-autoscroll`, `enable-all-colors`, `enable-extra-pen-on-move`, `enable-typing-on-documents`, `floating-toolbar`, `force-wide-column`, `gestik`, `gesture-colour-settings`, `gestures-2-finger-edge-eraser`, `gestures-2-finger-edge-selection`, `gestures-diagonal-eraser`, `gestures-diagonal-selection`, `gestures-floating-toolbar`, `gestures-fouzr`, `gestures-ingatellent`, `gestures-thickness`, `link-from-selection`, `pen-layer-memory`, `selection-erase`, `selection-stuff`, `shortcuts-to-choose-eraser`, `stylus-button-eraser`, `stylus-button-undo-redo`, `toolbar-icon`, `touch-lock`.
- **Library** — `add-finished-button`, `add-tags-to-context-menu`, `bettertoc`, `bettertoc-collapse`, `create-document-from-pages`, `createpages-paperpro`, `createpages-rm2`, `default-template`, `dock-buttons`, `duplicate-annotated-pages`, `fav-tag-button`, `favorite-button`, `filter-annotated-pages`, `four-finger-swipe-for-last-doc`, `gestures-document-drawer`, `quicksheet-use-template`, `recents-tagged`, `sort-templates-recent`, `tag-button`, `toc-from-selection`, `uncompress-dock`.
- **Presentation** — `collapse-toolbar-on-open`, `convert-to-text-remover`, `extend-list-title-width`, `faster-page-labels`, `faster-scroll-bar`, `gesture-toolbar-hide`, `gesture-toolbar-show`, `gestures-hide-show-toolbar`, `hide-back-to-page-bar`, `hide-document-close`, `hide-hyperlink-back-button`, `hide-page-labels-fullscreen`, `hide-show-toolbar`, `hide-title-quick-browse`, `hide-zoom-indicator`, `nav-sidebar-scroller`, `quicksettings-clock-serif`, `quicksettings-timer`, `settings-sidebar-scroller`, `share-button-to-menu`, `sidebar-clock`, `swipe-to-hide-or-show-toolbar`, `tags-button-to-menu`, `fix-page-number-on-slider`, `fix-sidebar-filters`.
- **System** — `battery-percentage`, `bluetooth-settings`, `delay-stroke-screen-refresh`, `fewer-light-steps`, `force-koreader-landscape`, `force-sync`, `ghostbuster`, `hide-dev-mode-icon`, `mini-light-sleep`, `more-light-settings`, `quicksettings-bluetooth`, `quicksettings-screenshot`, `random-sleep-screen`, `rubber-eraser-rm1`, `settings-rmsync-restart`, `fix-battery-indicator`, `fix-light-indicator-gap`, `fix-quick-settings-temp-separator`.
- **Other** — `gestures-fouzr-base`, `gestures-fouzr-eraser-base`, `ingatellent-settings`, `rmhacks`, `rmhacks-pre1`, `rmhacks-pre2`, `rmhacks-pre3`, `unlock-methods-content`.

</details>

## A separate data-only option for document navigation

**Unverified in Xochitl.** The workbook displayed and swiped in the stock 3.27.1.0 guest. The tab taps we tried did not navigate. A separate four-link control in 3.29.2.1 also displayed and swiped without navigating on tap. In 3.28.0.172 we repeated both tests after normal USB import. Finger taps operated the toolbar and a swipe turned a page. The direct destinations and GoTo actions with Fit and XYZ coordinates still failed to navigate. We cannot distinguish an input or file issue in this environment from a reader limitation. The KOReader results below apply only to that reader.

The [example package](../tools/tablet-ui-lab/meeting.json) requests **Agenda, Notes, Decisions, Actions**. `weft.tabs/1` accepts up to 4 KiB of UTF-8 JSON, one title, two to four unique labels, one prompt per tab and paper chosen from `lines`, `dots` and `tasks`. [The decoder](../tools/tablet-ui-lab/tabs.py) rejects unknown fields, duplicate keys, missing versions and text outside a short ASCII subset. There are no plugins to execute, arbitrary drawing commands, file references, network requests or action URLs.

1. **Workbook, usable off-device now.** [The compiler](../tools/tablet-ui-lab/workbook.py) creates a new PDF with a fixed layout. A tab is a link rectangle pointing directly at a page in that file. A checklist is a printed writing guide. Only the reader handles input and saves handwriting. No daemon, cloud account, tablet version check or companion connection is needed to read the result. Installing a revised design means creating a new copy. Never silently replace existing ink. Removing a package cannot revoke copies already exported.
2. **Live tabs, simulation only.** [The synthetic reader](../tools/tablet-ui-lab/simulator.py) owns a single optional panel. A separate, fixed Python child turns the manifest into a list of labels and exits. It never receives the notebook, stroke stream, current page or page order. The owner resolves each label to one section within the open book, highlights the current one if permitted and accepts a jump only from its current panel. No arbitrary path, global shortcut or background callback is possible in this language. A real owner should issue opaque section handles bound to a document revision. The lab accepts exact labels only within a single immutable revision.

A companion could show a bounded status value such as an outstanding review count from its own local data. The owner would format a number and timestamp, expire stale data and offer a single user-initiated action to open a review list **on the companion**. That would require a different capability and consent. A stock battery icon, global floating toolbar, pen remap or split view needs a corresponding vendor surface. A PDF or an off-device button cannot provide it.

## KOReader as a compatibility test

[reManager](https://remanager.io/) features KOReader. It makes a useful test of a **whole application**. The [Vellum recipe](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/koreader/VELBUILD) requires a launcher. On this snapshot, [AppLoad](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/appload/VELBUILD#L5-L16) requires the rebuilder and software in `[3.28, 3.30)`. KOReader's [AppLoad manifest](https://github.com/koreader/koreader/blob/9192014d8bd82a91dc1012473be0f238dedfdb54/platform/remarkable/external.manifest.json) requests QTFB. The [Oxide entry](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/koreader/KOReader.oxide) selects Blight. Both need a display owner. The separate upstream [service example](https://github.com/koreader/koreader/blob/9192014d8bd82a91dc1012473be0f238dedfdb54/platform/remarkable/koreader.service) conflicts with Xochitl. None provides the independent lifecycle needed here.

Qualify the complete chain. For instance, the optional [KOReader landscape add-on](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/force-koreader-landscape/VELBUILD#L5-L16) in the same snapshot requires software in `[3.27, 3.28)`. That has no overlap with the AppLoad recipe above. This observation applies to these two recipes. Older releases may still be available. Switching display protocols also carries a cost. The [qtfblight converter](https://github.com/NoaHimesaka1873/qtfblight/blob/0.1.3/README.md#oxide) specifically skips KOReader, which has its own Oxide entry.

### A launcher can also change sync ownership

When [Oxide supplies `launcher`](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/oxide/VELBUILD#L28-L37), it pulls in `standalone-rm-sync`. Its [install, upgrade and OS recovery hooks](https://github.com/vellum-dev/vellum/blob/e84555b26a4721d2e3b3d9e3ffc44c31cdbc463a/packages/standalone-rm-sync/VELBUILD#L11-L57) can replace the stock service unit and request a restart and enablement, unless systemd handling is skipped. Removal also changes that unit. This dependency belongs to the launcher route. KOReader alone does not require it.

Weft's [startup check](../device/rmsyncd/src/main.rs#L32-L57) requires a masked, inactive stock service with no main or control process. [Paired setup](../apps/cli/src/paired-service.ts#L27-L32) supplies a mask. The competing requests could fail or [hold Weft sync](../device/rmsyncd/src/main.rs#L374-L384). We did not observe two simultaneous writers. Even when version bounds overlap, exclude any route that needs to change sync ownership, including on recovery or removal. Show the dependency and the reason in discovery. Never try to repair either service from an extension.

### What ran locally

Verified the Linux ARM64 tarball and reMarkable AArch64 zip against [KOReader v2026.07.1](https://github.com/koreader/koreader/releases/tag/v2026.07.1) release digests, and the zip against Vellum's SHA-512. Used disposable non-root Linux containers with private IPC, read-only roots, a memory limit, no network or host mounts. Used synthetic documents only. No tablet launcher, service, Xochitl, physical display or input device ran in the experiment.

| Trial | Observation | Implication |
| --- | --- | --- |
| Full Linux ARM64 application, 2026.07.1, two private virtual displays | An unmodified KOReader opened the synthetic EPUB. A focused click turned page 1 to page 2. In three runs the test owner restored its writing surface after forced process exit, a suspended process with an expired lease, and owner dismissal. It rejected the old frame and accepted another stroke each time. | The synthetic owner retained the underlying page and the right to revoke presentation without waiting for the app. The stall test used a deliberately shortened lease. This demonstrates revocation, without establishing real hardware focus, automatic hang detection, OS isolation between same-user programs, or general app compatibility. |
| Linux ReaderUI, SDL dummy display, 702 × 936 | A four-chapter EPUB with one heading and four paragraphs per chapter took 4, 8 and 12 pages at font settings 22, 34 and 42. Chapter four moved from page 4 to 7 to 10. All 15 jumps per release using the current table of contents succeeded. The page and destination logs matched across the three releases below. | Resolve logical destinations again on reflow. A cached page number would open the wrong chapter. |
| Same desktop reader process, eight-page layout | A test driver sent only approved chapter names and independent next/previous commands to the reader. An unknown build removed the shortcut. While the optional child stalled, normal page turns went 3 → 4 → 3. After a six-second test timeout, restarting the bridge kept B quarantined. Rolling the fictional offer back to A restored the jump to chapter three on page 5. Back on B, a normal turn reached page 6. | A cooperating reader can stay usable while the optional process fails. Here the driver called ReaderUI methods directly in a test fixture. No system input, tablet application or native UI hook was involved. |
| reMarkable bundle, rendering only | Its bundled LuaJIT and crengine rendered the same EPUB into memory at 1404 × 1872. We passed the pages to its unmodified [QTFB client](https://github.com/koreader/koreader-base/blob/6e4bc81af4e04f78d81677a323a780a71b29702a/ffi/framebuffer_qtfb.lua) with a disposable mock display in that container. Five draws yielded four different frame digests and the same first and last frame. An absent peer failed initialization. A peer that accepted and stayed silent left the client waiting until our supervisor killed and reaped it at one second. | Rendering is portable in this test. The result says nothing about physical refresh, input, power, OS ABI or safe focus transfer. A timeout in a helper cannot rescue a blocked stock caller. |
| Linux ReaderUI and MuPDF, example workbook | The [viewer expands hit areas](https://github.com/koreader/koreader/blob/9192014d8bd82a91dc1012473be0f238dedfdb54/frontend/document/koptinterface.lua#L1321-L1341). On 2026.07.1 with touching rectangles, 48 of 128 edge probes hit a neighbor. With 24 points of space, the same PDF passed on [2026.03](https://github.com/koreader/koreader/releases/tag/v2026.03), [2026.07](https://github.com/koreader/koreader/releases/tag/v2026.07) and 2026.07.1 at four viewport sizes each. All 384 edge probes matched, including the inert current tab. All 144 center taps navigated correctly. | Visible layout and viewer behavior both matter. These are reader releases. Test the stock reader separately. |

The EPUB trials were exploratory. For the desktop run we opened the same book in a fresh emulator per size, resolved each `getToc()` entry's XPointer with `getPageFromXPointer`, then called [`onGotoXPointer`](https://github.com/koreader/koreader/blob/9192014d8bd82a91dc1012473be0f238dedfdb54/frontend/apps/reader/modules/readerrolling.lua#L772-L791) for chapters 1 → 4 → 2 → 3 → 1 and checked the resulting page each time. These are internal KOReader APIs. Never persist these pointers across book revisions or assume the API survives a reader update. The repeatable workbook test below uses only the desktop release.

For users who want KOReader, the low-coupling option is to run it on a computer and keep the tablet's ordinary [EPUB or PDF import](https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files). We also wrapped the four rendered chapter images in a **new** PDF with the same tabs and a writing area. It passed the viewer check at all four sizes on 2026.07.1. This fixes pagination and loses live reflow, plugins, dictionaries, text selection and search in the rasterized pages. Keep the original EPUB. This one-off test used only our own story. A general importer would need separate isolation for untrusted books and fonts.

A full reader needs more than a toolbar slot. A vendor compositor would have to grant one app a time-limited view, route focused events and retain a reserved exit gesture. It would have to discard stale frames and restore the stock surface itself on disconnect, timeout, lock or update, even if the host also died. A reader would receive an explicitly selected copy of a book and private reading state. It would have no ambient access to other documents, global input or power management. No such stock contract was found.

## Where failure stops

Weft [recognizes a complete sync protocol](../device/rmsyncd/src/dbus.rs) and [refuses unknown interfaces before claiming the bus](../device/rmsyncd/tests/bus_disconnect.rs). [Paired mode](../device/rmsyncd/src/paired.rs) checks a pinned binary and working library. Its [stock worker](../device/rmsyncd/src/stock_worker.rs) uses a private bus, mount namespace, writer lease, identity checks and bounded startup. Copy the verification and isolation principles. The [normal install](../device/rmsyncd/README.md) replaces stock sync and [paired OTA handling](../apps/cli/src/paired-firmware.ts) can condition a slot switch. Both would give UI extensions excessive authority. Never link a plugin into `rmsyncd`, reuse its bus name, service hooks, credentials or mounts, or make its health contingent on the UI.

In Weft's existing [private-bus tests](../device/rmsyncd/tests/bus_disconnect.rs), all four cases passed locally, including disconnect, restart and refusal of an unknown interface. They establish the behavior of the sync worker on test buses. They offer no evidence that a tablet UI can be isolated the same way.

### A separate process can still affect startup

The [ordinary Weft unit](../apps/cli/src/cli.ts#L413-L432) and its [editor configuration](../apps/cli/src/cli.ts#L733-L741) distinguish a broken binary from a blocked start. Xochitl has `Wants=weft.service` and `After=weft.service`. The [paired generator](../apps/cli/src/paired-service.ts) puts the paired service after Xochitl and binds the service to the editor in that direction. With [systemd ordering](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit), a weak requirement permits a failed peer. An ordered start can still wait for conditions and pre-start tasks. [Type=simple](https://www.freedesktop.org/software/systemd/man/259/systemd.service.html) also means startup can complete before the launched program is ready.

In a disposable ARM64 Debian 13 guest with systemd 257 and no network adapter, I reproduced those dependency edges with synthetic services. The editor fixture accepts a mark and flushes it to a file. These were service start transactions after guest boot. The experiment did not execute Weft's installer, firmware handling, a real unlock or Xochitl.

| Fault | Observation |
| --- | --- |
| Missing executable, crash with restart or unresponsive main process | For both graphs the same editor process saved a mark before and after the optional service stopped. This cannot test an editor waiting for a real D-Bus reply. |
| Held `ExecCondition` or `ExecStartPre` in the ordinary graph | The editor had not started while the gate was held. Releasing it allowed the editor to run. With no ordering or requirement edge between the two fixtures, the editor saved while the same pre-start operation was held. |
| Same-privilege process beside four writable dummy files | It could open all four for reading and writing. A separate dynamic user with a restricted mount namespace, explicit inaccessible paths, no new privileges, private devices and resource limits was denied all eight opens. Neither probe wrote to the files. |
| Worker exceeded a verified 64 MiB cgroup limit with swap disabled | A 96 MiB allocation ended the helper with `oom-kill`. The same editor PID saved before launch, while the helper was active and after it exited. |

These results rule out two shortcuts. A process boundary alone grants no filesystem protection. An optional service can still delay the editor through the ordering graph. Any vendor-owned delivery service would need its own credentials and limits, no writable system or document paths, no raw display or input and no dependency from boot, unlock, saving, sync or the updater. [Mount restrictions](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec) and [cgroup limits](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control) require verification on the actual platform. The guest results provide no evidence of their availability or configuration on a tablet.

**Start from the running owner every time.** An immediate reboot can fall between samples of a [staged-update poller](../device/rmsyncd/src/ab_survival.rs#L23-L46), and a rollback can skip staging altogether. [Vellum re-enablement](https://github.com/vellum-dev/vellum-cli/blob/4d9079de0f23f36399f3ec4b81b2f6cb1b4546f4/src/commands/reenable.rs#L54-L101) can leave a completion marker even when a hook reports failure. A saved compatibility result can inform a preview. It cannot make a panel appear. Require a new owner observation at startup, reconnect and after any change to the installed integration. If the owner cannot establish the current state, leave the panel absent.

The prerequisite for any **live stock** feature is a contract owned by the vendor. The reader must retain drawing, hit testing, focus and emergency dismissal. It must ignore an absent or slow peer without even waiting for a timeout. If implementing either end requires an injected shim, stopping the reader, writing a framebuffer, capturing global input, synthesizing taps, modifying a boot unit or guessing a private object by name, stop at the companion. A watchdog cannot undo a failed unlock.

| Event | Optional path in the lab |
| --- | --- |
| Start, lock, permission change, disconnect or new offer | The reader immediately revokes the panel and its tap targets. It gives the bridge a single-use ticket bound to this reader, snapshot and expiry. A missing or locked offer cannot launch. Queued tasks cannot mint tickets. Replays and delayed deliveries leave a newer panel alone, even after A → B → A. |
| Unknown firmware, changed UI build at the same version, missing evidence or wrong protocol | Compare product, software, OS image and UI build together against two fictional profiles, then require `sim-reader/1`. No guessing a nearest version. Refuse before any launch. |
| Permission negotiation | Require an approval for the current document revision, exact package digest and ordered labels. Intersect offer, grant and host capabilities. Require `section-tabs/1` and `jump-in-book/1`. Losing `highlight-current/1` only removes the indicator. Unknown additions grant nothing. |
| Start the host | Only the optional task waits. Serialize attempts and recheck the session. Create and sync an exclusive marker keyed by build and package digest in private state before spawning. Any existing marker, even empty, means quarantine. Check session and expiry again after state and scratch I/O, just before authorizing launch. Release an unused reservation. A launch already authorized can still finish after revocation. Its result cannot publish. |
| Host reply | Read one bounded response on a private pipe, at most 256 bytes plus one overflow byte. Require EOF, exit success within the default three-second child budget and exactly the approved list. After launch, clear the marker only on success. Reject ambiguous or missing sections as a unit. Check session and the 60-second lease, timed from the offer, at publication. Check panel identity and expiry again on tap. |
| Crash, hang, invalid frame or storage error | No panel. Kill and reap a stuck child. An interrupted or failed host leaves the marker, so the same tuple cannot crash-loop, even after rollback. Storage errors fail closed. A failed attempt to create a marker cannot launch a child. |
| Recovery | Re-evaluate on a fresh offer. A known healthy tuple can return automatically. A different reviewed package or qualified build can run independently. Quarantine of the old tuple survives. No automatic firmware rollback, cache rebuild, reinstall, hot-patching or retry timer. |

### What it would take to ship

- Keep the public extension schema independent of firmware. For an officially versioned surface qualify one adapter per supported contract. Until compatibility is documented, require an exact, authenticated product/image/UI/adapter tuple plus a behavior probe from the **owner**, even if the version string matches. A version range is a catalog hint. Unknown, expired or revoked evidence keeps that path off. Never discover compatibility by trying candidate patches on a user's tablet.
- Keep opt-in separate from distribution. Preview the exact content, capability change and target document. Pin publisher, digest and schema in a signed, expiring release index with monotonic revocation state. Verify before staging, activate atomically, reject downgrades of trust data and re-check the **current** policy after a firmware rollback. Deny conflicting claims on one slot. If offline past expiry, lose only live integration. Keep a local disable control independent of the host.
- Require authenticated, nonblocking, bounded messages, a fresh session per unlock, document or permission change, and owner-enforced expiry even after supervisor death. Use a dedicated unprivileged worker with OS-enforced CPU, memory, disk and process quotas, no device nodes, live files, bus, credentials or network, and cleanup on parent death. Keep a bounded failure log without document data. Persist only extension-private state. An unreadable or future state format must never silently grant access. Recovery of a quarantined release needs a separately reviewed replacement or explicit requalification.
- The lab models the owner and bridge together in Python. The tab decoder and the WebAssembly worker run in separate child processes. Temporary directories, isolated interpreter flags and a clean environment **do not sandbox arbitrary code**. The demonstration assumes trusted local program files, a private scratch directory, cooperative OS scheduling and delivery of lifecycle events. There is no signing service, OS sandbox, compositor, durable installation or hardware protocol.

## Reproduce without a tablet

From the repository root on macOS or Linux, use Python 3.12. The simulator alone uses the standard library. The extension runtime and PDF checks use an isolated environment. The optional window needs Python with Tk support.

```sh
lab=tools/tablet-ui-lab
out=$(mktemp -d)
python3 -B "$lab/simulator.py"
python3 -m venv "$out/env"
"$out/env/bin/python" -m pip install -r "$lab/requirements.txt"
"$out/env/bin/python" -B -m unittest discover -v -s "$lab"
"$out/env/bin/python" -B "$lab/controls.py"
"$out/env/bin/python" -B "$lab/workbook.py" "$lab/meeting.json" "$out/meeting.pdf"
echo "$out/meeting.pdf"
```

For a clickable example run `"$out/env/bin/python" -B "$lab/window.py"` in the same shell. Draw a mark, choose **Pin here**, **Forward five** and **Return**. Choose **Unknown** and keep writing. Choose **Build B** to requalify the controls. The pin resets on a new session. Select a known build again after the 60-second lease expires. In the default demo, closing the window discards temporary quarantine and ink. With an explicit shelf, quarantine persists and ink still stays in memory.

The separate tab demo selects Actions on A, drops all tabs on an unknown build, then selects Actions on B and A again. The book's page order differs from the tab order. Stock page turns and all four simulated strokes continue. In a PDF viewer tap **Actions**, then **Notes**, then **Agenda**. The current tab stays dark and the other three link to their own pages.

[Process tests](../tools/tablet-ui-lab/test_simulator.py) drive drift, stale offers, cancellation, permission loss, malformed output, crashes, rollback and interrupted reservation. A child signals readiness and stalls while the reader accepts 40 strokes and turns. [Workbook tests](../tools/tablet-ui-lab/test_workbook.py) independently parse every link and rectangle across two-, three- and four-tab books, check for unwanted actions and protect an existing output. These results cover only the simulator and generated files.

<details>
<summary>Optional KOReader test in Docker on Linux ARM64 or an ARM64 Linux VM</summary>

The [viewer check](../tools/tablet-ui-lab/check_koreader.lua) exercises the center and both horizontal edges of all four visible tabs on every page, in fit-page mode. The edges are 1.5 PDF points inside the visible border. The example uses only the fresh `meeting.pdf` above. In the same shell, put the unmodified `koreader-linux-arm64-v2026.07.1.tar.xz` from the [release](https://github.com/koreader/koreader/releases/tag/v2026.07.1) in `$out`. The image build needs the pinned Debian base. Run the commands in a disposable Docker environment. No KOReader package is included.

```sh
(
set -eu
mkdir "$out/linux"
archive=koreader-linux-arm64-v2026.07.1.tar.xz
(
 cd "$out"
 printf '%s  %s\n' 68b399a99a88bf3f036f5e8b67d043215a28e11d375cf0823900aef7b1523a0b "$archive" | shasum -a 256 -c -
 tar -xf "$archive" -C linux lib/koreader
)
cp "$lab/check_koreader.lua" "$out/meeting.pdf" "$out/linux/"
cat > "$out/linux/Dockerfile" <<'EOF'
FROM debian@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
COPY lib/koreader /opt/lib/koreader
COPY check_koreader.lua meeting.pdf /opt/
WORKDIR /opt/lib/koreader
USER 11001:11001
ENV HOME=/tmp/home KO_HOME=/tmp/home XDG_CONFIG_HOME=/tmp/config XDG_RUNTIME_DIR=/tmp/runtime
ENV SDL_VIDEODRIVER=dummy SDL_VIDEO_DRIVER=dummy SDL_AUDIO_DRIVER=dummy SDL_RENDER_DRIVER=software
CMD mkdir /tmp/home /tmp/config /tmp/runtime && cp /opt/meeting.pdf /tmp/ && timeout -k 2 30 ./luajit /opt/check_koreader.lua
EOF
image=$(docker build --network=none --quiet "$out/linux")
for size in 702x936 1404x1872 954x1696 1620x2160; do
  docker run --rm --pull=never --network none --ipc=private --read-only --cap-drop=ALL \
    --security-opt=no-new-privileges --pids-limit=40 --memory=512m --cpus=1 \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777 \
    -e EMULATE_READER_W="${size%x*}" -e EMULATE_READER_H="${size#*x}" "$image"
done
)
```

For each older release, start in a fresh temporary directory with the same PDF, change the filename in both places and verify the corresponding SHA-256 before extracting.

| Linux ARM64 archive | SHA-256 |
| --- | --- |
| `koreader-linux-arm64-v2026.07.tar.xz` | `d73cf5578487e3efd615f5e606bf53b5f8c6284825da4a931e544c4bd2cac2bd` |
| `koreader-linux-arm64-v2026.03.tar.xz` | `f50304e54ca295860bbddb836873e8a43d677f65832586f707bacd9533152ad6` |

</details>

## Separate validation, only with authorization

1. **Workbook.** Use a dedicated, backed-up test device with the standard reader, stock sync and automatic updates unchanged. Record model and displayed version. Through normal document import, use a fresh synthetic copy. Check every link in both orientations, at fit and zoom, left- and right-handed toolbar positions, cancellation near the toolbar, pen marks beside a tab, page turns, close/reopen, sleep/unlock and export. Compare section destinations and strokes to the original after an ordinary vendor update. Check narrow and large displays separately. Keep an unmodified document as control. Stop on a wrong jump, lost mark, crash or unexpected action. No custom software is needed for this test.
2. **Live UI.** Blocked pending a supported, independently revocable surface. First use a vendor simulator. Only then, in a separately authorized vendor test environment, compare stock-only and opt-in runs on each model/build. Interrupt the optional peer before and after every handshake, while drawing and during lock, suspend, account change and upgrade. Measure input latency, lost strokes, focus, redraw/ghosting, memory, battery, boot/unlock, sync and update completion against control. Require no lost data or extra stock restarts, no blocked lifecycle transition, and no accepted stale input. Rehearse rollback only on synthetic snapshots or a vendor-provided test facility. Any failure revokes the profile. Do not alter production tablets to obtain this evidence.

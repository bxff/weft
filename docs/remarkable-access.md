# Can Weft sync without installing a tablet companion?

Reviewed 27 December 2026. This is an engineering decision based on the public documentation and terms linked below. Obtain a legal review and the vendor’s permission for the specific deployment before adding an automated connector.

**Use an explicit file transfer today. Keep direct cloud access disabled.** I found no public reMarkable interface documenting delegated third-party access to list, read and write native notebooks with conflict handling. That finding covers the public materials reviewed here. A private partner program could exist. The [developer portal](https://developer.remarkable.com/documentation) describes applications that run on the tablet and [SDKs for building them](https://developer.remarkable.com/documentation/sdk). It also explains the support risk of modifying the device. Neither page grants cloud access.

## What a user can do now

1. Keep the original and export an authorized file using the vendor’s own interface. The [transfer guide](https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files) describes USB and app transfers. It lists PDF, EPUB and `.rmdoc` for **USB import**, with a 100 MB limit. The web app converts uploaded JPG and PNG files to PDF. Availability of native export varies by interface. A PDF rendition cannot restore the original editable ink.
2. In an online Weft library, choose **Import files**. Select a complete `.rmdoc` if available, or a supported standalone document. A complete archive can carry native pages, references and images. Weft validates and recreates the live catalogue under fresh IDs. See [import limits](../apps/web/src/lib/docs/content/library.md#import-a-file) and the [reader](../device/revisions/import-book.ts). This creates a separate editable copy. Keep the original archive for exact exported bytes and any data the reader cannot represent. Preserve the source and its history separately. An export does not establish revision history or synchronization ancestry.
3. Keep the same import open and choose **Retry import** after an interruption. Starting a second import can intentionally create another notebook. Check page order, editable ink, photos and paper before relying on the copy. Subsequent changes to either side stay independent. Use the supported original or export route for any manual return. Never replace an edited native document with a rendered PDF.

This needs no tablet installation, cloud credential sharing or unattended access to storage. It also avoids mirroring the entire account just to work with one notebook. The user still has two copies and manages conflicts. A separate Weft-only library is appropriate when a copy must stay out of other paired services.

## What the documented permissions cover

| Route | Evidence and decision |
| --- | --- |
| Personal cloud account | The [account terms](https://support.remarkable.com/s/article/Terms-and-Conditions-for-reMarkable-Accounts), effective 16 June 2025, §§1, 3, 7, 10–12, 15 and 16, require confidential credentials and limit the personal, non-commercial licence. They restrict unauthorized access, interference and reverse engineering, and allow suspension or termination. Under §11, even trying to use an unapproved client to access the cloud can lead to immediate termination of the account or subscription. User consent alone cannot expand the vendor’s grant. No passwords, reusable sessions, pairing codes or impersonation in Weft. |
| Subscription or managed account | [Connect terms](https://support.remarkable.com/s/article/Terms-and-Conditions-for-Connect) supplement the account agreement. [Connect for Business](https://support.remarkable.com/s/article/Terms-Conditions-for-reMarkable-Connect-for-Business), effective 24 June 2025, has its own licence, prohibited uses, data obligations and termination provisions, particularly §§3–5, 10 and 14. Section 14 also allows immediate termination for attempts to access the services through an unapproved client. Check the customer contract and administrator authorization. A subscription alone supplies no documented third-party client permission. |
| Provider integrations | The [integration guide](https://support.remarkable.com/articles/Knowledge/Integrations) documents Google Drive, Dropbox and OneDrive transfers. Document exports through these integrations are PDFs. The [integration addendum](https://support.remarkable.com/s/article/Terms-Conditions-Integrations) addresses reMarkable’s integrations, third-party processing and loss of access. A user could separately authorize a permitted picker for files in another provider. That grant reaches only that provider. It gives Weft no native reMarkable history, delete feed or account permission. |
| Local bridge | User-selected files avoid access to the stock service. Any future automation needs documented permission for the exact interface and intended distribution. The [software licence](https://support.remarkable.com/s/article/reMarkable-End-User-License-Agreement), effective 5 November 2025, §§2.1–2.3, limits software use and restricts modification, reverse engineering and interference, subject to applicable open-source licences and mandatory law. A documented UI action is insufficient evidence of permission for unattended API calls. Review existing experimental paired installations separately. |

## Privacy and recovery

The [vendor security guide](https://business.remarkable.com/security-guide) describes transport encryption and encrypted storage in European Google Cloud infrastructure with Google-managed keys. Those controls do not establish user-exclusive end-to-end key custody. See also the [privacy policy](https://support.remarkable.com/s/article/reMarkable-s-privacy-policy) and the applicable business data-processing terms. Documents may be available to each selected provider under its own terms.

Weft encrypts the imported notebook client-side for its relay. That protection stops at the Weft boundary. The source service, a user’s export, a browser holding decrypted pages and any other provider have their own exposure. Do not store credentials, plaintext content, titles, export hashes or stable source identifiers in telemetry. Protect local retry records and backups. Unlinking stops future access and cannot retract copies already delivered. Plan for revoked access, account suspension and loss of connectivity without treating missing remote data as a deletion.

## What the offline experiment proves

The [mock permission and importer](../device/revisions/examples/selected-export.ts) and [test](../device/revisions/selected-export.test.ts) run outside the shipped app. The permission fields are hypothetical. A local fake provides a selected, immutable notebook export and can revoke the read. There is no vendor client, account access or device traffic. The disposable Weft test relay uses loopback and the test database uses a private Unix socket.

Approval pins a source account, item, version, byte count and digest to one fresh destination in a chosen Weft library. The source receives no destination details. The experiment checks permission before and during reads, then delegates to the existing bounded ZIP reader and encrypted import. It fails closed on a missing renderer. The fixture covers a synthetic native notebook page. It makes no claim of PDF, image or complete archive round-trip fidelity. Revoking access after the data has been handed to Weft cannot cancel an already committed save.

With the initial successful commit response deliberately dropped, a fresh Weft client can retry the same locally retained request. The test observes **one successful import commit and one notebook**, checks native ink, edits it, restarts and verifies the edit survives another retry. A different version needs a new approval and a new destination. Each authorized retry takes a fresh full-file snapshot, verifies the exact bytes and uses that snapshot for ZIP reads and the Weft request hash. This costs local memory and I/O even when no new save is needed. Each approved new copy has independent Weft storage. A changed grant, version or library is rejected before a read. Changed bytes, corruption or revocation during a read stop import. The test simulates the protected retry record in memory. It adds no persistent source mapping and no background sync.

Reproduce using the existing [development setup](../device/revisions/README.md), a provisioned test PostgreSQL binary and synthetic files only.

```sh
bun install --frozen-lockfile
sh device/revisions/build.sh
bun --no-env-file test --timeout 180000 device/revisions/selected-export.test.ts
```

## Before considering two-way sync

- Obtain written vendor approval for the client, commercial and local use, supported interfaces, scope of account access, rate limits, retention and a sandbox. Confirm native format and firmware support. Use a documented delegated flow with narrowly scoped, revocable grants. Keep any future grant in protected local storage and away from the relay.
- Start with explicitly selected read-only imports. Show the source, destination, data recipients and loss of Weft-only protection before any outbound transfer. Require separate approval for writes. Do not automate the stock application, scrape its data or substitute its credentials.
- Require immutable versions, conditional writes, durable idempotency and an authenticated change feed with unambiguous tombstones before enabling writes. Verify recovery after an interrupted transfer, a lost reply, independent offline edits, missing resources, stale versions and revocation. Keep divergent native heads and offer a separate copy when ancestry is uncertain.
- Verify byte and semantic fidelity for source PDF and EPUB, sheet maps, layers, ink, photos, sidecars, folders and unknown data on authorized fixtures. Keep local signed history, rollback archives and independent writers. No pruning or propagation of deletions based on provider availability. If any requirement remains unavailable, stay with selected-file transfer.

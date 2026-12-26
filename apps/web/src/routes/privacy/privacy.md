---
title: Privacy Notice
description: How hosted Weft handles sign-in, synced notebooks, and privacy requests.
---

Last revised 20 December 2026.

## Who runs Weft and what this notice covers

I’m Musaab Khan. I operate hosted Weft at weft.page. This notice covers the website, accounts and sign-in, browser editor, and hosted sync relay. It does not cover independently self-hosted Weft installations or reMarkable’s own cloud service.

For privacy questions or requests, email me at [musaab.khan@protonmail.com](mailto:musaab.khan@protonmail.com). You do not need a Weft account.

## Who can read your notes

Your tablet and browser encrypt your private library before it leaves the device. Weft stores the encrypted files and edits. Once you’ve set up your own library password, I can’t read your private notes or reset that password for you.

A [sharing link](/docs/editing#branches-and-links) gives anyone who has it access to the shared copy, without a password. The link includes a separate key that opens that copy in the recipient’s browser. It doesn’t unlock your library or your private history.

- A new view link shows one page or the whole notebook as it was when you shared it. Older live links keep updating until you revoke them.
- An edit link lets people work on all pages in a branch and see later changes to that branch. You choose what to merge into Main.

A one-page preview uses a picture of the selected PDF page. Sharing all pages can include the original PDF. Shared photos and original PDFs may contain embedded metadata. Revoking a link stops future access through Weft. It can’t recall copies someone saved.

## Information we use

- **Earlier beta registrations.** Before the beta opened, Clerk collected the email address you provided if you asked to hear about joining. The purpose was to manage invitations and contact people about their requests. If you want to ask about that information or have it removed, email me.

- **Account and sign-in information.** Clerk handles sign-in, including Google sign-in. The relay uses your Clerk account ID to associate your synced notebooks with your account. When you’re signed in, Weft displays your primary email address, or your username or account ID if no primary email address is available.

- **Your synced library.** End-to-end encryption covers notebook names, folders, handwriting, text, images, cover previews, source files and edit history. The relay sees account and device identifiers, transfer times, sizes and ranges of saves from each writer. It uses that information to send missing edits and measure storage.

- **Shared copies.** The relay keeps a hash of the link’s access token, the permissions, the link status and how much data guests have added. Revoking a link disables it. The encrypted copy and the link record stay on the relay.

- **Earlier accounts.** The first version of Weft stored readable notebooks. For a library awaiting its first encrypted sign-in, Weft holds a temporary key and can still read those imported notes. Your browser downloads the key over HTTPS and sets up your own keys. Weft retires the temporary key when setup finishes. Older backups may still contain readable notes.

- **Free sync.** For accounts using the [50-day window](/docs/library#free-sync), the relay records which encrypted items belong to a library, when you last opened them, requests to sync them and which tablet confirmed a copy. It uses these records to decide what to keep available in the browser.

- **Tablet progress.** The relay stores the latest encrypted status report for each tablet and the time it arrived. Your browser decrypts the file counts.

- **Subscriptions.** If you choose Weft+, Weft sends Creem a product ID, a random checkout reference and your account email to fill in a new checkout. For returning customers, Weft sends the Creem customer ID instead of the email. Weft records these references, subscription and payment IDs, plan dates and payment status to manage your storage. Weft saves the checkout link so you can resume payment. It removes the link once it confirms the checkout is complete or expired. Weft sends no notebook data or library keys to Creem.

- **Library access.** Your browser uses your Weft password to open an encrypted copy of your library key. The relay stores that copy, a random salt, browser identifiers and the sign-in methods you’ve set up. If you save a passkey, it stores the public credential ID. The relay never receives your Weft password, recovery code, link code or passkey secret. Anyone with a copy of the encrypted key can try to guess your password. Use a long, unique password.

- **API keys.** The relay stores the names of your tablets and API keys, when you added them and when you last used them. The [SDK](/docs/api) reads your key on your computer. It sends the authorization token to Weft and keeps the decryption key local. Revoking a key blocks future requests. It can’t erase copies an app already downloaded.

- **Tablet files.** The tablet profile contains the library key and a device token. The relay receives the token during sync. If you use the profile for recovery, your browser reads the key locally and leaves the tablet token unused. Your tablet keeps readable notebook files. If you choose [paired sync](/docs/paired-sync), reMarkable’s service gets a separate readable copy and can sync your whole account.

- **Service and support information.** Running the service can involve processing your IP address and request details. If you contact me, I receive your contact details and what you choose to send. Please keep recovery keys, tablet profiles and API keys private.

## How we use it

We use account and device information to sign you in and pair your tablet. We store encrypted revisions to sync your devices and keep backups. We use limited operational information to keep the service working and secure, respond to support and privacy requests, and comply with applicable legal obligations.

Where data protection law requires a lawful basis, I use account and sync information as necessary to provide the service you request under our agreement. Where appropriate, I rely on legitimate interests to manage beta access, keep the service secure and reliable, and respond to requests. I process information to comply with legal obligations when required. Weft does not use notebook contents for advertising or to train AI models.

Once you set up your password, the relay doesn’t have the keys for new edits. When you use the hosted editor, you trust the code Weft sends to your browser to handle your key and notes locally. Keep an independent backup and store its key file separately. Do not use hosted Weft to store clinical records or regulated third-party files.

## Information about other people

Your encrypted notebooks may contain information about someone else. I can’t search end-to-end encrypted notes for names. If you believe a notebook contains information about you, you can make a privacy request even if you don’t use Weft. Please describe the request without attaching a notebook or sensitive files.

## Providers and storage locations

- **Netcup** hosts the notebook relay in Nürnberg, Germany.

- **Cloudflare** delivers the website and proxies traffic to and from the relay. It terminates HTTPS at its network edge and can process connection information, request headers, and the contents of traffic it forwards, including encrypted notebook revisions and, during an account upgrade, the temporary key for your old library. Cloudflare also stores an encrypted account ID and a reference for each deletion request. Weft holds the key for those deletion records.

- **Clerk** handles account authentication. If you sign in with Google, **Google** handles that part of sign-in.

- **Creem** handles checkout, renewals and cancellations for Weft+. You enter payment details on Creem’s site. See [Creem’s Privacy Policy](https://www.creem.io/privacy) for how it handles and retains transaction records.

- **tldraw** provides the editor SDK. Its license check sends the editor URL and license and SDK information to tldraw. The URL can include notebook and page identifiers. The license request does not contain notebook text, handwriting, or files.

Nürnberg is the location of the primary notebook relay. Service administration, traffic delivery, and authentication may involve access or processing outside Germany.

## Browser storage

Weft and its sign-in provider use browser storage to keep you signed in and support offline editing. Your browser keeps recent encrypted files and their last viewing times for offline use. It caches encrypted page previews separately. Signing out removes offline access. Encrypted files, pending edits and a browser key can remain on the device. The key lets this browser reopen your library after sign-in. **Settings → Forget this browser** removes that key. Sync edits before clearing site data. Clearing site data leaves downloaded keys and exports on your computer.

## How long information stays

Disconnecting a tablet leaves the encrypted library on the relay. The beta does not automatically delete inactive accounts. On Free sync, a previously synced item marked **Not syncing** can still have an encrypted copy in the recovery archive. It remains part of your account export.

When you import a large file, the relay holds encrypted pieces until it receives the complete upload. Unused pieces expire after 24 hours.

Weft backs up the database incrementally and encrypts the backup files. The main backup stays with the hosting provider. I also keep an encrypted copy on independently managed storage. Updates to that copy are paused, so it may lack recent changes.

Deleting your account removes the hosted library. Copies may remain in backups until those backups rotate. Backups made before the switch to encrypted sync may contain readable notes. Deleting hosted data leaves files on your tablet and in your browser.

Weft keeps the deletion record after account closure so it can remove your data from a restored backup before that backup goes online. The record contains no notebook contents or email address.

I keep support messages and service records as needed to handle requests, diagnose problems, keep Weft secure, and meet any applicable legal obligations.

## Your choices and rights

Look in [Settings](/settings#devices) for **Export** and **Delete account**. Save the [key file for your export](/docs/editing#download-your-notes) before deleting your account. For other account data, corrections, or help with deletion, email [musaab.khan@protonmail.com](mailto:musaab.khan@protonmail.com). I may need to verify your identity and what the request covers. Depending on the law that applies, you may also have rights to restrict processing, object to processing based on legitimate interests, receive a portable copy, or complain to a data protection authority.

Deleting your Google account or clearing your browser does not delete data on the relay. Deleting hosted data does not erase your original tablet files, local browser copies on other devices, or files you exported.

## Changes to this notice

I may update this notice as Weft changes. The revision date shows when it was last updated. I’ll bring significant changes to affected people’s attention and tell them before using their existing personal data for a new purpose.

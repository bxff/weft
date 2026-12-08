# Weft+ billing with Creem

Clerk still signs users in. The hosted relay owns billing and the browser's signed-in Settings page opens Creem's checkout and customer portal. The pricing draft is independent; never substitute shared product links for authenticated checkout. No GitHub integration is needed. Creem's repository integration is for selling repository access, not for a hosted Weft subscription.

## Configure and test before accepting money

1. Set up two no-trial recurring products in **Creem Test Mode**, one USD 3.99 monthly and one USD 39.99 annually. Keep the Clerk test instance, relay/database, domain and Creem products separate from production. Opt in with `WEFT_CREEM_ENABLED=1`, `WEFT_CREEM_MODE=test` and the documented configuration below. Keep the older Clerk billing preview disabled for this relay and web build.
2. With the test relay reachable over HTTPS, register `POST /api/creem/webhook` in Creem's Developers area, using the test webhook signing secret. Use a disposable Clerk account, enable `WEFT_CREEM_CHECKOUT_ENABLED=1` on the test relay, and open Settings. Test monthly and annual separately, successful and abandoned checkout, signed events, duplicate and delayed events, renewal, cancellation at period end, expiry and current-period refund/dispute. Confirm that a second account has no access to the receipt or customer portal. Use only test payment methods.
3. Before live checkout, verify that the actual hosted subscription benefit is ready: capacity and per-class limits, account-level overrides, retention and restore, cancellation without deleting existing work, payout onboarding, and product/terms copy. Also check checkout return and customer portal from the actual hosted domain. Do not enable the checkout gate merely because the products exist.
4. Provision a matching **live** relay scope on the production database and manually register the distinct live webhook. Keep the checkout gate off through that deployment and the dashboard approval checks, then configure explicit paid limits and enable it for the release. Environment changes and deploys are separate from merging this code.

| Relay variable | Purpose |
| --- | --- |
| `WEFT_CREEM_ENABLED` | Opt in with `1`; off by default. |
| `WEFT_CREEM_MODE` | `test` or `live`; must match the Clerk environment. A bound relay database cannot change environments or product IDs without migration. |
| `WEFT_CREEM_CHECKOUT_ENABLED` | `1` offers new checkout; off still accepts lifecycle events and allows existing subscribers to manage billing. |
| `WEFT_CREEM_MONTHLY_PRODUCT_ID`, `WEFT_CREEM_ANNUAL_PRODUCT_ID` | The two product IDs from the matching Creem environment. Checkout checks the provider catalog against Weft's published price, billing period and no-trial policy. |
| `WEFT_CREEM_API_KEY`, `WEFT_CREEM_WEBHOOK_SECRET` | **Server-only.** Configure in the protected relay service environment, never in Git, a browser build, a GitHub PR/check, a deployment log or `PUBLIC_*`. |
| `WEFT_ACCOUNT_AUTHORIZED_ORIGIN`, `WEFT_ACCOUNT_PROVIDER_ISSUER`, `CLERK_SECRET_KEY` | The exact HTTPS website origin, matching Clerk issuer and existing server credential. |
| `WEFT_CREEM_PLUS_CREATED_BYTES`, `WEFT_CREEM_PLUS_SOURCES_BYTES`, `WEFT_CAPACITY_BYTES` | Positive, provisioned limits required to enable live checkout. These extend the existing per-class quotas for a verified paid period; explicit admin overrides still take precedence. Do not publish a combined storage promise until these values, current retention behavior and recovery have been verified. |

## Free-window rollout gate

Keep the production billing and checkout flags off until billing and the existing Free sync window can coexist. The current relay clears the configured Free cohort whenever `WEFT_CREEM_ENABLED=1`; enabling billing is not a safe way to migrate that cohort or restore an expired notebook. In an isolated checkout test, confirm that a Free notebook expired before purchase reopens with its edits and history from a fresh browser while the tablet remains offline, and that an unrelated Free account stays enrolled. A notebook never uploaded to the relay is a separate case. Do not promise offline-tablet archive access before this test passes.

## Operations

- Creem receives no Clerk ID or user email from the relay. The browser redirects to hosted checkout; the return never grants access. Only the opaque Weft checkout reference is sent for account binding. Raw events, payment details and portal links are not stored in the relay. Secure its existing database backups; they include private account-to-provider bindings.
- The webhook verifies raw bytes and treats signed messages as a signal to read authoritative Creem subscriptions and transactions. Unknown or cross-account payments cannot enroll a user. A provider outage does not change stored entitlements; it does not extend the last verified paid period. Review delivery failures privately and use Creem's replay after restoration. A restore must preserve the billing ledger or reconcile provider records before reopening checkout.
- A scheduled cancellation retains Plus through the verified paid period. A full current-period refund or chargeback, paused subscription, immediate cancellation or period expiry stops paid access. The relay does not delete data on a billing update. After a downgrade, an already-over-limit source library is not automatically evicted by the next source upload. The retained data remains available for reading and deliberate cleanup.
- Before erasing a billing account, resolve any open checkout and cancel renewal in the portal. The self-serve Weft deletion path blocks while billing is unresolved. For operator-driven Clerk deletion, resolve billing **first**; disconnecting Clerk does not cancel a Creem subscription. Follow Creem's transaction retention policies for its own records and keep any support exports private.
- Do not disable the full billing integration as the first incident response for a store that has real subscribers. Disable **new checkout** only, then leave lifecycle processing and the customer portal running.
- Check the first actual payout and supporting remittance paperwork before treating live sales as proven. Never make a real charge solely to test a draft PR.

Provider references: [Creem’s integration skill](https://www.creem.io/SKILL.md), [Checkout API](https://docs.creem.io/api-reference/endpoint/create-checkout), [subscription retrieval](https://docs.creem.io/api-reference/endpoint/get-subscription), [webhook contracts](https://docs.creem.io/code/webhooks), [API and customer portal reference](https://docs.creem.io/skills/creem-api/REFERENCE).

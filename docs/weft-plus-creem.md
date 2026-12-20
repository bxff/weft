# Weft+ on the hosted relay

Clerk identifies the account. Creem handles checkout and recurring payments. The relay checks the subscription and invoice with Creem before it grants the higher storage limit. Returning from checkout by itself leaves the account on Free.

## Configure a test store

Use a separate Clerk test instance, Creem test store, HTTPS site and relay database. Create two recurring products without trials at US$5.99 monthly and US$59.99 annually. The relay checks both amounts. Use a store key that can read products, checkouts, customers, subscriptions and transactions, create checkouts and open the customer portal. Weft does not issue refunds or edit products.

Register a [webhook](https://docs.creem.io/code/webhooks) at `https://YOUR_RELAY/api/creem/webhook` for these events.

- `checkout.completed`, `refund.created`, `dispute.created`
- `subscription.active`, `subscription.paid`, `subscription.update`, `subscription.trialing`
- `subscription.scheduled_cancel`, `subscription.canceled`, `subscription.expired`
- `subscription.past_due`, `subscription.unpaid`, `subscription.paused`

Set these values in the relay environment. Keep the API key and webhook secret out of the web build.

| Setting | Value |
| --- | --- |
| `WEFT_CREEM_ENABLED` | `1` to process subscriptions and give new accounts Free sync |
| `WEFT_CREEM_MODE` | `test` or `live`, matching Clerk and Creem |
| `WEFT_CREEM_API_KEY`, `WEFT_CREEM_WEBHOOK_SECRET` | Credentials for this store and webhook |
| `WEFT_CREEM_MONTHLY_PRODUCT_ID`, `WEFT_CREEM_ANNUAL_PRODUCT_ID` | The two product IDs |
| `WEFT_CREEM_PLUS_CREATED_BYTES` | Paid allowance in bytes, above the Free limit |
| `WEFT_CREEM_CHECKOUT_ENABLED` | `1` to accept new subscriptions |

Use a PostgreSQL 18 relay with `CLERK_SECRET_KEY`, `WEFT_ACCOUNT_PROVIDER_ISSUER` and the exact HTTPS site origin in `WEFT_ACCOUNT_AUTHORIZED_ORIGIN`. Complete [an independent restore verification](relay-recovery.md#backups) before enabling Free or Creem. Give the relay traversal access to `WEFT_BACKUP_DIR` to check verification receipts. Keep the recovery key with the backup worker and PostgreSQL archiver.

Billing applies the Free window to every account without a subscription. The default Free allowance is 1 GiB. Set `WEFT_FREE_SYNC_CAP_BYTES` to change it. An explicit per-account allowance takes precedence on both plans. Weft hides checkout while a library transfer is pending or a subscription would leave the allowance unchanged.

## Test switching before payment

Use [two recurring products](https://docs.creem.io/guides/faq). Start a monthly checkout, go back to Settings and choose **Change billing cycle**. Open the annual checkout without paying. Switch back and verify that Weft reuses the first monthly link. Pay once in test mode and confirm that Settings shows the period you paid for.

Creem can still accept an earlier link. Weft tracks both links until payment or expiry and stops offering checkout while either payment is processing. Settings flags both duplicate payments and a second subscription that could still renew. Check both customer records, even if one renewal is overdue. Match both receipts to the account in Creem and confirm which subscription the buyer wants before canceling the extra renewal and arranging a refund. Two payments never double the storage allowance.

## Check a subscription

1. In **Settings → Plan**, choose a period and complete a test checkout. Refresh the plan. Check that **Storage & sync** shows the paid limit. A second account should still show Free.
2. Replay the signed event, then cancel through [Manage subscription](https://docs.creem.io/features/customer-portal). Check the end date. Test expiry and a refunded payment separately. Confirm that a downgraded account above its allowance can still read its existing notes.
3. For live sales, use the production database, live credentials and live products. Set `WEFT_CAPACITY_BYTES` high enough for the paid allowance to fit below 85% of capacity.
4. Keep `WEFT_CREEM_CHECKOUT_ENABLED=0` until [Creem approves the store](https://docs.creem.io/merchant-of-record/account-reviews/account-reviews). Verify that Creem can deliver a signed test event to the live webhook. Then set it to `1`, restart the relay and check **Settings → Plan** with an eligible Free account.

To pause sales, turn off checkout only. Keep the webhook and customer portal running. After a database restore, [reconcile purchases](account-deletion-recovery.md#reconcile-hosted-billing) before reopening the relay.

## Recover a missing checkout ID

If checkout timed out, retry the same plan. When sales are paused, an operator can check a [Creem checkout](https://docs.creem.io/skills/creem-api/REFERENCE#retrieve-checkout) without starting a new one.

Stop the relay, back up the primary and load its environment. Keep checkout disabled. Find the missing IDs on the primary.

```sql
SELECT id, period FROM creem_checkouts WHERE remote_id IS NULL;
```

Match the row ID to the exact request ID in the same Creem store. If Creem can’t confirm the match, leave the hold in place. From the repository root, run the following with that request ID and Creem’s checkout ID.

```sh
bun --no-env-file apps/cloud/src/recover-checkout.ts --offline "$REQUEST_ID" "$CHECKOUT_ID"
```

The command verifies the product, store mode and request. It settles expired or completed checkouts and links unfinished ones for later checks. Restart the relay and refresh the plan in Settings. A [post-restore hold](account-deletion-recovery.md#reconcile-hosted-billing) stays in place.

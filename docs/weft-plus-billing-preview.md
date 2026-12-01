# Weft+ billing development preview

The relay and web build both default to billing off. This preview only accepts Clerk development keys. A browser must sign in to the same Clerk development instance the relay uses.

1. Enable Billing for a disposable Clerk development instance and choose its test payment gateway. Keep the default Free plan. Create one public recurring user plan for Weft+ with a monthly charge of USD 3.99, an annual charge of USD 39.99, and no trial.
2. Set the relay’s `CLERK_SECRET_KEY`, `WEFT_ACCOUNT_PROVIDER_ISSUER`, and `WEFT_ACCOUNT_AUTHORIZED_ORIGIN` for that development instance and the preview origin. Set `WEFT_BILLING_PREVIEW=1` and `WEFT_BILLING_PLUS_PLAN_ID` to its exact plan ID.
3. Build the web preview with the matching `PUBLIC_CLERK_PUBLISHABLE_KEY`, `PUBLIC_CLOUD_URL` pointing to the isolated relay, and `PUBLIC_WEFT_BILLING_PREVIEW=1`. Open Settings as a new disposable account. Free access needs no card. Use Clerk’s test checkout to try each billing period, verify the resulting server status, cancel renewal, and verify the paid-through date on refresh.

Checkout and cancellation do not change notebook sync or data. The status route fetches the verified account’s subscription directly from Clerk. Billing outages and unconfirmed payment states have unknown entitlement and must not be used to expire a notebook. A scheduled cancellation retains Plus through the paid period.

Keep the paid plan unpublished in any production Clerk instance while validating the archive promise. A plan listed publicly by Clerk can appear in provider UI independently of Weft’s preview flags. Before charging, verify that a fresh browser can edit an older notebook with the tablet offline and sync back when it returns, prove the retention and restore paths, and complete the provider checkout/cancellation checks with a disposable development account.

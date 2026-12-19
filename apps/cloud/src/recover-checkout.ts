/** Bind one missing Creem checkout ID while the relay is stopped. */
import { deletionWitnessConfig } from "./deletion-witness";
import { config } from "./account-purge";
import { createCreemBilling } from "./creem-billing";
import { CloudStore } from "./store";

const [flag, requestId, checkoutId] = process.argv.slice(2);
if (flag !== "--offline" || !requestId || !checkoutId || !process.env.WEFT_DATABASE_URL) {
  throw Error("Set WEFT_DATABASE_URL and run recover-checkout.ts --offline REQUEST_ID CHECKOUT_ID");
}
const store = await CloudStore.open(process.env.WEFT_DATABASE_URL, false);
try {
  if (!await config(store.sql, "creem_billing_scope")) throw Error("Missing billing deployment");
  const witness = deletionWitnessConfig(process.env);
  await store.guardDeletionLedgerStartup(process.env, witness ? {binding:witness.binding,rows:await witness.list()} : undefined);
  const billing = await createCreemBilling(process.env, store.creem, async user => !await store.isAccountFenced(user));
  if (!billing || billing.checkoutEnabled) throw Error("Enable billing and pause sales");
  console.log(await billing.recoverCheckout(requestId, checkoutId));
} finally { await store.close(); }

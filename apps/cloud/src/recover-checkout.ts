/** Bind one missing Creem checkout ID while the relay is stopped. */
import { Database } from "bun:sqlite";
import { isAccountFenced } from "./account-purge";
import { creemLedger, createCreemBilling } from "./creem-billing";

const [flag, requestId, checkoutId] = process.argv.slice(2);
if (flag !== "--offline" || !requestId || !checkoutId || !process.env.CLOUD_DB)
  throw Error("Set CLOUD_DB and run recover-checkout.ts --offline REQUEST_ID CHECKOUT_ID");

const db = new Database(process.env.CLOUD_DB, { readwrite: true, create: false });
try {
  if (!db.query("SELECT 1 FROM config WHERE key=?").get("creem_billing_scope")) throw Error("Missing billing deployment");
  const billing = createCreemBilling(process.env, creemLedger(db), id => !isAccountFenced(db, id), true);
  if (!billing || billing.checkoutEnabled) throw Error("Enable billing and pause sales");
  console.log(await billing.recoverCheckout(requestId, checkoutId));
} finally { db.close(); }

/** Recovery entry point. The old primary must be stopped. This never starts a relay. */
import { parseArgs } from "node:util";
import { enrollDeletionWitness, restoreCapture, restoreWithLedger } from "./offline-restore-ledger";
import { deletionWitnessConfig } from "./deletion-witness";

const usage = "bun apps/cloud/src/restore-backup.ts --offline --archive DIR --destination NEW_DIR --ledger FILE --deployment ID --minimum-generation N [--witness [--adopt-witness]]";
const standalone = "bun apps/cloud/src/restore-backup.ts --offline --archive DIR --destination NEW_DIR --no-ledger";
const enrollUsage = "bun apps/cloud/src/restore-backup.ts --offline --witness --adopt-existing-db FILE";

try {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      offline: { type: "boolean" },
      archive: { type: "string" },
      destination: { type: "string" },
      ledger: { type: "string" },
      "no-ledger": { type: "boolean" },
      deployment: { type: "string" },
      "minimum-generation": { type: "string" },
      witness: { type: "boolean" },
      "adopt-witness": { type: "boolean" },
      "adopt-existing-db": { type: "string" },
    },
  });
  if (values.help) {
    console.log(standalone);
    console.log(usage);
    console.log(enrollUsage);
    console.log("For a rollback, CLOUD_DB must name the stopped primary. Without it, restore clears library sign-in methods.");
    console.log("Stop the previous primary first. Verify untagged storage provenance before adoption. Witness mode contacts the independent witness before replay.");
  } else {
    const { offline, archive, destination, ledger, deployment, "minimum-generation": generation,
      witness: useWitness, "adopt-witness": adoptWitness, "adopt-existing-db": existing } = values;
    const currentPrimary = process.env.CLOUD_DB;
    const witness = deletionWitnessConfig(process.env);
    if (Boolean(witness) !== Boolean(useWitness)) throw new Error("Witnessed recovery requires --witness and its external configuration");
    if (values["no-ledger"]) {
      if (!offline || !archive || !destination || existing || useWitness || adoptWitness ||
          ledger !== undefined || deployment !== undefined || generation !== undefined ||
          process.env.WEFT_DELETION_LEDGER_PATH || process.env.WEFT_DELETION_DEPLOYMENT) {
        throw new Error("Use --no-ledger only for an offline restore of a deployment without a deletion ledger");
      }
      console.log(restoreCapture({ archive, currentPrimary, finalDir: destination }));
    } else if (existing) {
      if (!offline || !witness || archive || destination || ledger || deployment || generation || adoptWitness) {
        throw new Error("Offline, witnessed enrollment must specify only the existing database");
      }
      enrollDeletionWitness(existing, process.env, { binding: witness.binding, rows: await witness.list() });
      console.log(existing);
    } else {
      if (!offline || !archive || !destination || !ledger || !deployment || !generation || !/^(0|[1-9][0-9]*)$/.test(generation)) {
        throw new Error("An explicit offline confirmation and every restore input are required.");
      }
      if ((adoptWitness && !witness) || (witness && witness.deployment !== deployment)) {
        throw new Error("Archive recovery requires the matching deployment witness");
      }
      const snapshot = witness ? { binding: witness.binding, rows: await witness.list() } : undefined;
      console.log(restoreWithLedger({ archive, currentPrimary, finalDir: destination, ledger, deployment,
        minimumGeneration: Number(generation), adoptWitness: Boolean(adoptWitness), ...(snapshot && { witness: snapshot }) }));
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Offline restore failed");
  console.error(standalone);
  console.error(usage);
  process.exitCode = 1;
}

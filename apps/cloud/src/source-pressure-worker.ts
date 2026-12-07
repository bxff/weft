import { CloudStore } from "./store";
import type { SourcePressureInput } from "./source-pressure";

const data = await Bun.stdin.json() as SourcePressureInput;
const archives: CloudStore[] = [];
const live = new CloudStore(data.db, { readOnly: true });
try {
  for (const path of data.archives) {
    try { archives.push(new CloudStore(path, { readOnly: true })); }
    catch { /* An unavailable archive cannot authorize rotation. */ }
  }
  console.log(JSON.stringify(live.proveSourcePressure(data.user, data.doc, data.needed, archives)));
} finally {
  for (const archive of archives) archive.close();
  live.close();
}

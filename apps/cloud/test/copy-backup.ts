import { cpSync } from "node:fs";
import { join } from "node:path";

export function copyBackup(archive: string, database: string) {
  cpSync(join(archive, "weft.db"), database);
  cpSync(join(archive, "files"), database + "-files", { recursive: true });
}

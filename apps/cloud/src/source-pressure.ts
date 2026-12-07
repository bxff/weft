import { lstatSync } from "node:fs";
import { fileURLToPath } from "node:url";

export class SourceProofBusy extends Error {}

export type SourceStamp = { path: string; identity: string };
export type SourcePressureInput = {
  db: string; archives: string[]; user: string; doc: string; needed: number;
};
export type SourcePressureResult = { victims: string[]; files: SourceStamp[] } | null;

export function sourceStamp(path: string, optional = false): SourceStamp {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat && optional) return { path, identity: "absent" };
  if (!stat?.isFile()) throw new Error("Expected regular source proof file");
  return { path, identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/") };
}

export function sourceStampsMatch(files: SourceStamp[]): boolean {
  try { return files.every(file => sourceStamp(file.path, true).identity === file.identity); }
  catch { return false; }
}

export function verifySourcePressure(input: SourcePressureInput, signal: AbortSignal) {
  signal.throwIfAborted();
  // A disposable process also owns its SQLite connections and blob file
  // descriptors. A deadline must not strand them inside the web relay.
  const workerPath = fileURLToPath(new URL("./source-pressure-worker.ts", import.meta.url));
  const verifier = Bun.spawn([process.execPath, "--no-env-file", workerPath], {
    stdin: Buffer.from(JSON.stringify(input)), stdout: "pipe", stderr: "ignore", env: {},
  });
  const completed = Promise.all([new Response(verifier.stdout).text(), verifier.exited]).then(([body, status]) => {
    if (status !== 0) throw new SourceProofBusy("Source proof could not complete; retry the upload");
    try { return JSON.parse(body) as SourcePressureResult; }
    catch { throw new SourceProofBusy("Source proof returned an invalid result; retry the upload"); }
  });
  let deadline: ReturnType<typeof setTimeout>;
  let abort: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(() => {
      verifier.kill("SIGKILL");
      reject(new SourceProofBusy("Source proof timed out; retry the upload"));
    }, 5_000);
    abort = () => { verifier.kill("SIGKILL"); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
  });
  const result = Promise.race([completed, interrupted]).finally(() => {
    clearTimeout(deadline);
    signal.removeEventListener("abort", abort);
  });
  return { result, exited: verifier.exited };
}

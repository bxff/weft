import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MAX_PDF_BYTES = 32 * 1024 * 1024;
export const MAX_PDF_PAGES = 650;
const worker = fileURLToPath(new URL("./pdf-pages.py", import.meta.url));
const venv = fileURLToPath(new URL("../.pdf-venv/bin/python3", import.meta.url));
let inspecting = 0;

export class PdfInspectionError extends Error {
  constructor(message: string, readonly status: 413 | 422 | 503) {
    super(message);
  }
}

/** A null fingerprint is a valid page that requires human review. */
export async function inspectPdf(bytes: Uint8Array): Promise<(string | null)[]> {
  if (!bytes.length) throw new PdfInspectionError("The PDF is empty.", 422);
  if (bytes.length > MAX_PDF_BYTES) throw new PdfInspectionError("The PDF exceeds 32 MiB.", 413);
  if (inspecting >= 2) throw new PdfInspectionError("PDF inspection is busy. Try again shortly.", 503);
  inspecting++;
  try {
    const python = process.env.WEFT_PDF_PYTHON || (existsSync(venv) ? venv : "python3");
    if (!Bun.which(python)) throw new PdfInspectionError("PDF import requires Python on the relay.", 503);
    const proc = Bun.spawn([python, "-I", worker, String(MAX_PDF_PAGES)], {
      stdin: new Blob([bytes as BlobPart]), stdout: "pipe", stderr: "ignore",
      timeout: 15_000, killSignal: "SIGKILL",
    });
    const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    if (code === 69) throw new PdfInspectionError("PDF import requires pikepdf on the relay.", 503);
    if (code !== 0) throw new PdfInspectionError(`The PDF is damaged, encrypted, too complex, or exceeds ${MAX_PDF_PAGES} pages.`, 422);
    return JSON.parse(output) as (string | null)[];
  } finally {
    inspecting--;
  }
}

function uniqueIndexes(pages: readonly (string | null)[]) {
  const indexes = new Map<string, number | null>();
  pages.forEach((hash, index) => {
    if (hash !== null) indexes.set(hash, indexes.has(hash) ? null : index);
  });
  return indexes;
}

/** Only fingerprints occurring exactly once in both documents can carry ink. */
export function uniquePdfMatches(
  oldPages: readonly (string | null)[], newPages: readonly (string | null)[],
): (number | null)[] {
  const old = uniqueIndexes(oldPages);
  const next = uniqueIndexes(newPages);
  return oldPages.map((hash) => hash !== null && old.get(hash) !== null ? next.get(hash) ?? null : null);
}

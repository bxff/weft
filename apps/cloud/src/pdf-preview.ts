import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./pdf-preview-worker.ts", import.meta.url));
const outputLimit = 512 * 1024 + 16;

export function createPdfPreviewRenderer() {
  const running = new Set<string>();
  return async (user: string, path: string, index: number, signal: AbortSignal) => {
    if (signal.aborted || running.size >= 2 || running.has(user)) return null;
    running.add(user);
    try {
      // PDFium runs in WASM in a short-lived process with no inherited secrets.
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(850)]);
      const child = Bun.spawn([process.execPath, "--no-env-file", worker, path, String(index)], {
        env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal: deadline,
        killSignal: "SIGKILL", maxBuffer: outputLimit,
      });
      const [bytes, exit] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
      if (exit !== 0 || deadline.aborted || bytes.byteLength < 18 || bytes.byteLength > outputLimit) {
        return null;
      }
      const header = new DataView(bytes);
      return { width: header.getFloat64(0), height: header.getFloat64(8), jpeg: bytes.slice(16) };
    } catch {
      return null;
    } finally {
      running.delete(user);
    }
  };
}

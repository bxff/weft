import "../../src/lib/tldraw/paper-pro.worker";

declare const INK_WORKER_URL: string;

// Exercise two real bands even on a small CI host.
Object.defineProperty(navigator, "hardwareConcurrency", { value: 4 });
globalThis.Worker = class extends Worker {
  constructor(_url: string | URL, options?: WorkerOptions) {
    super(INK_WORKER_URL, options);
    this.addEventListener("message", ({ data }) => {
      if (data instanceof ImageBitmap) console.debug("Ink band ready");
    });
  }
};

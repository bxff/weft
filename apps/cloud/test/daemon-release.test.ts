import { testDatabase } from "./postgres";
import { expect, test } from "bun:test";
import { startCloud } from "../src/server";

test("a relay with old release settings cannot distribute tablet executables", async () => {
  const settings = {
    WEFT_DAEMON_RELEASE: import.meta.path,
    WEFT_DAEMON_RELEASE_ARMV7: import.meta.path,
  };
  const previous = Object.keys(settings).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, settings);
  try {
    await using db = await testDatabase();
    const server = await startCloud({ db:db.url, port: 0, testLocal: true });
    try {
      const key = (await server.store.mintApiKey("owner", "tablet")).key;
      for (const arch of ["aarch64", "armv7"]) {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/daemon/release?arch=${arch}`, {
          headers: { authorization: "Bearer " + key },
        });
        expect(res.status).toBe(404);
      }
    } finally {
      await server.stop();
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

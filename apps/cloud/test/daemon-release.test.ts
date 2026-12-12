import { expect, test } from "bun:test";
import { startCloud } from "../src/server";

test("a relay with old release settings cannot distribute tablet executables", async () => {
  const settings = {
    CLOUD_DEV_USER: "1",
    WEFT_DAEMON_RELEASE: import.meta.path,
    WEFT_DAEMON_RELEASE_ARMV7: import.meta.path,
  };
  const previous = Object.keys(settings).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, settings);
  try {
    const server = startCloud({ port: 0 });
    try {
      for (const arch of ["aarch64", "armv7"]) {
        const res = await fetch(`http://localhost:${server.port}/api/daemon/release?arch=${arch}`, {
          headers: { authorization: "Bearer dev:updater" },
        });
        expect(res.status).toBe(404);
      }
    } finally {
      server.stop();
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

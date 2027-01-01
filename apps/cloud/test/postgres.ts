import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkPostgres, postgres } from "../src/postgres";

const local = join(homedir(), ".cache/weft/pg18/package/native/bin");
const bin = process.env.WEFT_TEST_PG_BIN || (existsSync(join(local, "postgres")) ? local : "");
let cluster: ReturnType<typeof start> | undefined;

/** Each test process owns one cluster. Each caller gets a fresh, disposable database. */
function start(keepAlive = false) {
  const dir = mkdtempSync("/tmp/weft-pg-");
  const data = join(dir, "data");
  const command = (program: string, ...args: string[]) => {
    const proc = Bun.spawnSync([join(bin, program), ...args], { stdout: "pipe", stderr: "pipe" });
    if (!proc.success) throw Error(`${program} failed. Install PostgreSQL 18 or set WEFT_TEST_PG_BIN. ${proc.stderr}`);
  };
  const pidfile = join(data, "postmaster.pid");
  try {
    command("initdb", "-D", data, "-U", "weft_trial", "-E", "UTF8", "--locale=C", "--no-sync",
      "--auth-local=trust", "--auth-host=reject");
    command("pg_ctl", "-D", data, "-l", join(dir, "postgres.log"), "-w", "start", "-o",
      `-k ${dir} -h '' -c shared_buffers=16MB -c log_statement=none -c log_parameter_max_length_on_error=0`);
  } catch (error) {
    if (!existsSync(pidfile)) rmSync(dir, {recursive:true,force:true});
    throw error;
  }
  // pg_ctl detaches from the test process. If a runner kills the whole
  // Playwright process group without delivering SIGTERM, stop only this
  // helper's own original postmaster. No scanning or shared cleanup.
  const pid = readFileSync(pidfile,"utf8").split("\n")[0]!;
  const guard = spawn("/bin/sh", ["-c", `
    while kill -0 "$1" 2>/dev/null && test -e "$2/data/postmaster.pid"; do sleep 2; done
    if test -e "$2/data/postmaster.pid" && test "$(head -n 1 "$2/data/postmaster.pid")" = "$3"; then
      "$4" -D "$2/data" -m fast -w stop && rm -rf -- "$2"
    fi
  `, "weft-test-cluster", String(process.pid), dir, pid, join(bin,"pg_ctl")], { detached:true, stdio:"ignore" });
  guard.unref();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    command("pg_ctl", "-D", data, "-w", "stop", "-m", "fast");
    guard.kill();
    rmSync(dir, { recursive: true });
  };
  process.once("exit", stop);
  const address = (name: string) => `postgres://weft_trial@localhost/${name}?host=${encodeURIComponent(dir)}`;
  return { address, stop, keepAlive, refs: 0, admin: undefined as ReturnType<typeof postgres> | undefined };
}

export async function testDatabase(options: { isolatedCluster?: boolean } = {}) {
  // Cluster-level tests use a distinct postmaster, even in the fast fixture
  // mode. Each caller still gets a freshly created and independently dropped
  // database; there is never a reused database or production connection.
  const current = options.isolatedCluster ? start()
    : cluster ??= start(process.env.WEFT_TEST_REUSE_PG === "1");
  const { address } = current;
  const admin = current.admin ??= postgres(address("postgres"), 2);
  current.refs++;
  // Bun test doesn't reliably emit process "exit". The existing detached
  // guard owns cleanup of this exact postmaster if the test worker exits.
  // Close idle SQL handles so a retained test-only cluster cannot keep the
  // test process alive. It is never shared across worker processes.
  const release = async () => {
    if (--current.refs) return;
    current.admin = undefined;
    if (current.keepAlive) {
      await admin.close({ timeout: 1 });
      return;
    }
    if (current === cluster) cluster = undefined;
    process.off("exit", current.stop);
    try { await admin.close({ timeout: 1 }); } finally { current.stop(); }
  };
  const name = "test_" + crypto.randomUUID().replaceAll("-", "");
  try { await admin`CREATE DATABASE ${admin(name)}`; }
  catch (error) { await release(); throw error; }
  const url = address(name);
  const sql = postgres(url);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await sql.close({ timeout: 1 });
      await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
    } finally { await release(); }
  };
  try {
    await checkPostgres(sql);
    return { url, sql, close, [Symbol.asyncDispose]: close };
  } catch (error) {
    await close();
    throw error;
  }
}

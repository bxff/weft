import { closeSync, constants, fsyncSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { CloudStore } from "./store";

// Only the offline operator populates this directory, while the relay is
// stopped. Do not store transfer keys in the database or its backups.
export function libraryUpgrades(store: CloudStore, env: NodeJS.ProcessEnv, db: string, web?: string) {
  const { WEFT_LIBRARY_UPGRADE_DIR: dir, WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin } = env;
  if (!dir) return;
  const invalid = () => new Error("Check the private hosted library upgrade directory");
  const privateMode = (stat: ReturnType<typeof fstatSync>, mode: number) =>
    (Number(stat.mode) & 0o7777) === mode && stat.uid === process.getuid?.();
  if (!env.CLERK_SECRET_KEY || !issuer || !origin || !isAbsolute(dir) || db === ":memory:" ||
      !lstatSync(dir).isDirectory() || !privateMode(lstatSync(dir), 0o700)) throw invalid();
  const base = realpathSync(dir);
  for (const path of [web, db + "-files", env.WEFT_BACKUP_DIR]) {
    if (!path) continue;
    const parent = lstatSync(path, { throwIfNoEntry: false }) ? realpathSync(path) : resolve(path);
    if (base === parent || base.startsWith(parent + sep) || parent.startsWith(base + sep)) throw invalid();
  }

  const staged = new Map<string, { digest: string; ticket?: string }>();
  // An old database and an accidentally reinstalled transfer file must
  // not together undo a completed claim. This receipt contains no key.
  // Bind each receipt to its owner without retaining a plaintext account ID.
  // A missing root is safe only when the external ledger fenced that owner.
  const ownerTag = (root: string, user: string) => new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([issuer, root, user])).digest("hex");
  const receipt = (root: string, user: string) => join(base, root + "." + ownerTag(root, user) + ".used");
  const path = (user: string) => join(base, user + ".json");
  function read(user: string) {
    const fd = openSync(path(user), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !privateMode(stat, 0o600) || stat.nlink !== 1 || stat.size > 4096) throw invalid();
      const bytes = readFileSync(fd);
      // JSON parser messages may include input. Never propagate them.
      let input;
      try { input = JSON.parse(bytes.toString("utf8")); } catch { throw invalid(); }
      const { version, relay, library, revision, key } = input?.file ?? {};
      if (input?.user !== user || input.issuer !== issuer || version !== 2 || relay !== (env.WEFT_LIBRARY_UPGRADE_RELAY ?? origin) ||
          typeof library !== "string" || !/^[a-f0-9]{32}$/.test(library) ||
          typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
          typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) throw invalid();
      return { file: { version, relay, library, revision, key },
        digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
    } finally { closeSync(fd); }
  }
  function syncChange(change: () => void) {
    const fd = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      change();
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }
  function remove(user: string) {
    syncChange(() => unlinkSync(path(user)));
    staged.delete(user);
  }
  const receipts = new Map<string, string>();
  for (const name of readdirSync(base)) {
    const used = /^([a-f0-9]{32})\.([a-f0-9]{64})\.used$/.exec(name);
    if (used) {
      if (receipts.has(used[1]!)) throw invalid();
      receipts.set(used[1]!, used[2]!);
      continue;
    }
    const user = /^(user_[A-Za-z0-9_-]+)\.json$/.exec(name)?.[1];
    if (!user) throw invalid();
    if (store.isAccountFenced(user)) { remove(user); continue; }
    const { file, digest } = read(user);
    if (lstatSync(receipt(file.library, user), { throwIfNoEntry: false }) || !store.encrypted.canUpgrade(user, file.library, file.revision)) throw invalid();
    staged.set(user, { digest });
  }
  if (store.encrypted.staleUpgrades(receipts, ownerTag)) throw invalid();
  function checked(user: string) {
    const { file, digest } = read(user);
    if (lstatSync(receipt(file.library, user), { throwIfNoEntry: false }) || store.isAccountFenced(user) || staged.get(user)?.digest !== digest ||
        !store.encrypted.canUpgrade(user, file.library, file.revision)) throw invalid();
    return file;
  }
  return {
    pending: (user: string) => staged.has(user),
    purge(user: string) { if (staged.has(user)) remove(user); },
    transfer(user: string) {
      const file = checked(user);
      // Reopening after a dropped response must not invalidate another tab.
      const ticket = staged.get(user)!.ticket ??= crypto.randomUUID();
      return { file, ticket };
    },
    commit(user: string, access: unknown) {
      const { ticket, root, before } = (access ?? {}) as Record<string, unknown>;
      if (typeof root !== "string" || !ticket || ticket !== staged.get(user)?.ticket || before !== null || root !== checked(user).library)
        throw Response.json({ error: "Library upgrade changed" }, { status: 409 });
      // Burn before SQLite commits. If power fails in between, keep the
      // transfer unavailable until the operator verifies the original tip.
      // Retain the disabled file for offline reconciliation if COMMIT fails.
      return () => {
        syncChange(() => {
          const used = openSync(receipt(root, user), "wx", 0o600);
          try { fsyncSync(used); } finally { closeSync(used); }
        });
        return () => remove(user);
      };
    },
  };
}

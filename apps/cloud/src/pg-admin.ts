// PostgreSQL 18 physical backup commands run beside the primary, as the
// non-root cluster owner. No database URL or password goes in process argv.
import type { SQL } from "bun";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkPostgres, postgres } from "./postgres";
import { Archive } from "./archive";

export type Target = { point: string; lsn: string; timeline: number };

export class PgAdmin {
  readonly archive: Archive;
  readonly address: string;
  private readonly url: URL;
  private readonly user: string;
  private readonly database: string;

  constructor(readonly env: NodeJS.ProcessEnv=process.env) {
    this.archive=new Archive(env);
    this.address=env.WEFT_BACKUP_DATABASE_URL || "";
    const url=URL.parse(this.address);
    if (!url || !["postgres:","postgresql:"].includes(url.protocol) || !url.username || url.pathname.length<2) {
      throw Error("Set WEFT_BACKUP_DATABASE_URL to a dedicated, local PostgreSQL cluster");
    }
    this.url=url;
    this.user=decodeURIComponent(url.username);
    this.database=decodeURIComponent(url.pathname.slice(1));
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(this.user) || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(this.database)) {
      throw Error("Use simple PostgreSQL account and database names for backup");
    }
  }

  async run(tool:string,args:string[],extra:NodeJS.ProcessEnv={}) {
    const bin=tool==="tar" ? "" : (tool==="pg_ctl" || tool==="initdb" ? this.env.WEFT_PG_SERVER_BIN : this.env.WEFT_PG_CLIENT_BIN);
    const command=bin ? join(bin,tool) : tool;
    const child=Bun.spawn([command,...args],{stdin:"ignore",stdout:"ignore",stderr:"pipe",env:{
      PATH:this.env.PATH, LC_ALL:"C", WEFT_BACKUP_DIR:this.archive.dir,
      WEFT_BACKUP_KEY_FILE:this.env.WEFT_BACKUP_KEY_FILE, ...extra,
    }});
    const [code,why]=await Promise.all([child.exited,new Response(child.stderr).text()]);
    if (code!==0) {
      if (this.env.WEFT_PG_TEST_DEBUG==="1") console.error(why);
      throw Error(tool+" failed. Check PostgreSQL version, storage and backup configuration.");
    }
  }

  async capture(dir:string,previous?:string) {
    const url=this.url;
    const host=url.searchParams.get("host") || url.hostname;
    await this.run("pg_basebackup",[
      "--no-password","--format=plain","--wal-method=stream","--checkpoint=fast","--manifest-checksums=SHA256",
      "--pgdata="+dir,...(previous?["--incremental="+join(previous,"backup_manifest")]:[]),
    ],{PGHOST:host,PGPORT:url.port || "5432",PGUSER:this.user,PGDATABASE:this.database,
        ...(url.password && {PGPASSWORD:decodeURIComponent(url.password)}),
        ...(this.env.PGPASSFILE && {PGPASSFILE:this.env.PGPASSFILE})});
  }

  async combine(inputs:string[],dir:string) {
    if (inputs.length===1) return inputs[0]!;
    await this.run("pg_combinebackup",["--manifest-checksums=SHA256","--output="+dir,...inputs]);
    return dir;
  }

  verify(dir:string) { return this.run("pg_verifybackup",[dir]); }

  /** The restored image can contain the original installation's port,
   * outbound archive_command and hot standby settings. Ignore them all. */
  async isolated<T>(data:string,work:(sql:SQL,address:string)=>Promise<T>,target?:Target) {
    const root=mkdtempSync("/tmp/weft-check-");
    const log=join(root,"restore.log");
    const config=join(root,"postgresql.conf");
    const hba=join(root,"pg_hba.conf");
    const auto=join(data,"postgresql.auto.conf");
    const original=existsSync(auto) ? readFileSync(auto) : undefined;
    try {
      if (existsSync(join(data,"standby.signal")) || existsSync(join(data,"recovery.signal"))) {
        throw Error("Unexpected standby or recovery image");
      }
      const quote=(s:string)=>"'"+s.replaceAll("'","''")+"'";
      const archive=join(import.meta.dir,"archive.ts");
      if (target && (!/^weft-[a-f0-9-]+$/.test(target.point) || target.point.length>63 ||
        !/^[0-9A-F]+\/[0-9A-F]+$/.test(target.lsn) || !Number.isSafeInteger(target.timeline) ||
        ![archive,process.execPath].every(p=>/^\/[a-zA-Z0-9_./-]+$/.test(p)))) {
        throw Error("Unsafe recovery target or program location");
      }
      writeFileSync(hba,"local all all trust\nhost all all all reject\n",{mode:0o600});
      const settings=[
        "listen_addresses=''", "port=5432", "unix_socket_directories="+quote(root),
        "unix_socket_permissions=0700", "hba_file="+quote(hba), "archive_mode=off", "hot_standby=off",
        "max_connections=100", "shared_buffers=16MB", "logging_collector=off", "log_statement='none'",
        "log_parameter_max_length_on_error=0", "summarize_wal=off",
      ];
      if (target) {
        const command=process.execPath+" --no-env-file "+archive+" pull '%p' '%f'";
        settings.push("restore_command="+quote(command), "recovery_target_name="+quote(target.point),
          "recovery_target_timeline="+quote(String(target.timeline)), "recovery_target_action='promote'");
        writeFileSync(join(data,"recovery.signal"),"",{flag:"wx",mode:0o600});
      }
      writeFileSync(config,settings.join("\n")+"\n",{mode:0o600});
      writeFileSync(auto,"",{mode:0o600});
      try {
        await this.run("pg_ctl",["-D",data,"-l",log,"-o","-c config_file="+config,"-t","600","-w","start"],{PGDATA:data});
        // pg_ctl can report standby startup before an archive replay
        // completes. Never authenticate or promote an unfinished copy.
        const pid = join(data,"postmaster.pid");
        const deadline = Date.now()+600_000;
        while (!readFileSync(pid,"utf8").trimEnd().endsWith("ready")) {
          if (Date.now()>=deadline) throw Error("PostgreSQL archive recovery did not complete");
          await Bun.sleep(100);
        }
      } catch (error) {
        if (this.env.WEFT_PG_TEST_DEBUG==="1" && existsSync(log)) console.error(readFileSync(log,"utf8").slice(-3000));
        throw Error("PostgreSQL archive recovery did not complete. Check the WAL sequence, target and recovery key.");
      }
      const address="postgres://"+this.user+"@localhost/"+this.database+"?host="+encodeURIComponent(root);
      const sql=postgres(address,2);
      try {
        await checkPostgres(sql);
        const [server]=await sql`SELECT current_setting('listen_addresses') AS listeners,
          current_setting('archive_mode') AS archive,pg_is_in_recovery() AS recovering`;
        if (server.listeners || server.archive!=="off" || server.recovering) throw Error("Unisolated or incomplete recovery");
        if (target && !(await sql`SELECT pg_last_wal_replay_lsn()>=${target.lsn}::pg_lsn AS reached`)[0].reached) {
          throw Error("Required WAL boundary was not reached");
        }
        return await work(sql,address);
      } finally { await sql.close({timeout:5}); }
    } finally {
      if (existsSync(join(data,"postmaster.pid"))) {
        await this.run("pg_ctl",["-D",data,"-m","fast","-w","stop"]);
      }
      if (original) writeFileSync(auto,original,{mode:0o600});
      rmSync(root,{recursive:true,force:true});
    }
  }
}

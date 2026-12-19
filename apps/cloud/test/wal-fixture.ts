import { randomBytes } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PgAdmin } from "../src/pg-admin";

/** PostgreSQL's real archiver in a fresh Unix-only, process-private cluster.
 * Never inherit deployment credentials, archive paths or connection settings. */
export async function walFixture() {
  const root=mkdtempSync("/tmp/weft-drill-");
  const data=join(root,"data");
  const archive=join(root,"independent");
  const key=join(root,"key");
  const log=join(root,"server.log");
  const local=join(homedir(),".cache/weft/pg18/package/native/bin");
  const clients="/opt/homebrew/opt/libpq@18/bin";
  const db="postgres://weft_trial@localhost/postgres?host="+encodeURIComponent(root);
  const env:NodeJS.ProcessEnv={
    PATH:process.env.PATH,WEFT_BACKUP_DATABASE_URL:db,WEFT_BACKUP_DIR:archive,WEFT_BACKUP_KEY_FILE:key,
    WEFT_PG_SERVER_BIN:process.env.WEFT_TEST_PG_BIN || (existsSync(join(local,"postgres"))?local:""),
    WEFT_PG_CLIENT_BIN:process.env.WEFT_TEST_PG_CLIENT_BIN || (existsSync(clients)?clients:""),
    WEFT_PG_DATA:data,WEFT_PG_TEST_DEBUG:process.env.WEFT_PG_TEST_DEBUG,
  };
  mkdirSync(archive,{mode:0o700});
  writeFileSync(key,randomBytes(32),{mode:0o600});
  const pg=new PgAdmin(env);
  let opened=false;
  const close=async ()=>{
    if (opened || existsSync(join(data,"postmaster.pid"))) {
      await pg.run("pg_ctl",["-D",data,"-m","fast","-w","stop"]);
      opened=false;
    }
    rmSync(root,{recursive:true,force:true});
  };
  try {
    const file=resolve(import.meta.dir,"../src/archive.ts");
    const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
    const command=[process.execPath,"--no-env-file",file,"push","%p","%f"].map(quote).join(" ");
    await pg.run("initdb",["-D",data,"-U","weft_trial","-E","UTF8","--locale=C","--no-sync",
      "--auth-local=trust","--auth-host=reject","--wal-segsize=1"]);
    appendFileSync(join(data,"postgresql.conf"),`
listen_addresses=''
unix_socket_directories='${root}'
port=5432
shared_buffers=16MB
log_statement=none
log_parameter_max_length_on_error=0
wal_level=replica
archive_mode=on
archive_timeout=60
archive_command='${command.replaceAll("'","''")}'
summarize_wal=on
`);
    await pg.run("pg_ctl",["-D",data,"-l",log,"-w","start"],{PGDATA:data});
    opened=true;
    return {root,data,archive,key,log,db,env,pg,close,[Symbol.asyncDispose]:close};
  } catch (error) {
    if (env.WEFT_PG_TEST_DEBUG==="1" && existsSync(log)) console.error(readFileSync(log,"utf8"));
    await close();
    throw error;
  }
}

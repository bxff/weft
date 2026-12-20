import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const script = resolve(repo, 'scripts/selfhost-upgrade.sh')
const tag = 'selfhost-v0.1.2'

function run(cmd, args, cwd, env = process.env) {
  const result = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' })
  if (result.error) throw result.error
  return result
}

function fixture(t, stageChange) {
  const scratch = mkdtempSync(join(tmpdir(), 'weft-upgrade-unit-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  // Resolve /var -> /private/var on macOS before comparing Docker mount paths.
  const cwd = run('pwd', ['-P'], scratch).stdout.trim()
  const dir = join(cwd, 'deploy')
  const mock = join(cwd, 'mock')
  const disk = join(cwd, 'disk')
  mkdirSync(join(dir, 'apps/web'), { recursive: true })
  mkdirSync(join(dir, 'apps/cloud/src'), { recursive: true })
  mkdirSync(mock)
  mkdirSync(join(disk, 'data'), { recursive: true })
  cpSync(join(repo, 'docker-compose.yml'), join(dir, 'docker-compose.yml'))
  cpSync(join(repo, 'docker-compose.selfhost.yml'), join(dir, 'docker-compose.selfhost.yml'))
  writeFileSync(join(dir, 'apps/cloud/Dockerfile'), 'FROM scratch\n')
  cpSync(join(repo, 'apps/cloud/src'), join(dir, 'apps/cloud/src'), { recursive: true })
  writeFileSync(join(dir, 'apps/web/package.json'), '{}\n')
  writeFileSync(join(dir, '.gitignore'), '.env\nbuild/\n.weft-upgrade/\n')
  writeFileSync(join(dir, 'app-revision'), 'old\n')
  function git(...args) {
    const result = run('git', args, dir)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git('init')
  git('config', 'user.email', 'weft-upgrade-ci@example.invalid')
  git('config', 'user.name', 'Weft test')
  git('add', '.')
  git('commit', '-m', 'Current source')
  const old = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'app-revision'), 'new\n')
  stageChange?.(dir)
  git('add', '.')
  git('commit', '-m', 'Next source')
  const target = git('rev-parse', 'HEAD')
  git('tag', tag)
  git('switch', '--detach', old)
  mkdirSync(join(dir, 'apps/web/build'))
  writeFileSync(join(dir, 'apps/web/build/index.html'), '<p>old</p>')
  writeFileSync(join(dir, 'apps/web/.env'), 'PUBLIC_TLDRAW_LICENSE_KEY=example\n')
  const docker = run('which', ['docker'], cwd).stdout.trim()
  writeFileSync(join(mock, 'docker'), `#!/usr/bin/env node
const fs=require('node:fs'), p=require('node:path'), cp=require('node:child_process');
const args=process.argv.slice(2), d=process.env.MOCK_DISK, mode=process.env.MOCK_MODE;
const original='a'.repeat(64), changed='b'.repeat(64), db='c'.repeat(64), check='e'.repeat(64);
const mount=(target,name,rw=false)=>({Destination:target, Type:'volume', Name:'weft-upgrade-fixture_cloud-'+name, RW:rw});
const current=fs.existsSync(p.join(d, 'activated'))?changed:original;
const failure=code=>process.exit(code), output=data=>console.log(data);
fs.appendFileSync(p.join(d,'events'), JSON.stringify(args)+'\\n');
if(args[0]==='compose'){
  if(args.includes('config')){
    const r=cp.spawnSync(process.env.REAL_DOCKER,args,{stdio:'inherit'});
    failure(r.status??1);
  }
  if(args.includes('ps')) output(args.at(-1)==='postgres'?db:args.at(-1)==='check-storage'?check:current);
  else if(args.includes('run') && args.at(-1)==='check-storage') {
    if(mode==='unverified') failure(1);
  }else if(args.includes('up')){
    if(mode==='activation-fail') failure(42);
    fs.writeFileSync(p.join(d,'activated'),'on');
  } else failure(2);
}else if(args[0]==='inspect'){
  if(args.includes('--format')){
    output(args.includes('{{.Id}}')?args.at(-1):process.env.MOCK_TARGET);
  }else if(args.at(-1)===check){
    output(JSON.stringify([{State:{Status:'exited',ExitCode:mode==='failed-check'?1:0},Config:{
      Labels:{'com.docker.compose.service':'check-storage','com.docker.compose.oneoff':'False'}
    },Mounts:[mount('/previous',mode==='wrong-previous'?'unexpected':'data',mode==='writable-previous'),
      mount('/var/run/postgresql','socket')]}]));
  }else if(args.at(-1)===db){
    output(JSON.stringify([{State:{Running:true},Config:{
      Labels:{'com.docker.compose.service':'postgres'},Env:['PGDATA=/var/lib/postgresql/18/docker']
    },Mounts:[mount('/var/lib/postgresql','postgres',true),mount('/var/run/postgresql','socket',true),
      mount('/archive',mode==='wrong-archive'?'unexpected':'archive',true),mount('/keys','keys',true)]}]));
  }else{
    const labels={'com.docker.compose.oneoff':'False'};
    labels['org.opencontainers.image.revision']='inherited-bun-image-revision';
    if(current===changed) labels['page.weft.selfhost.revision']=process.env.MOCK_TARGET;
    else if(process.env.MOCK_DEPLOYED) labels['page.weft.selfhost.revision']=process.env.MOCK_DEPLOYED;
    output(JSON.stringify([{Image:'sha256:'+'d'.repeat(64),State:{Running:true},Config:{
      Labels:labels,Env:['WEFT_DATABASE_URL=postgres://bun@localhost/weft?host=/var/run/postgresql',
        'CLOUD_STATIC_DIR=/web']
    },Mounts:[mount('/storage','postgres'),mount('/var/run/postgresql','socket'),
      mount('/archive','archive',mode==='writable-archive'),
      {Destination:'/web',Type:'bind',Source:p.join(process.cwd(),'apps/web/build'),RW:false}]}]));
  }
}else if(args[0]==='exec' && mode==='legacy' && args.some(arg=>arg.includes('encryptedOnly'))) failure(1);
else if(args[0]==='ps') {
  output(current); output(db);
  if(mode==='foreign-writer') output('f'.repeat(64));
}else if(args[0]==='exec' && args.includes('/app/apps/cloud/src/backup.ts')){
  if(args[1]!=='--user'||args[2]!=='postgres'||args[3]!==db||args.at(-1)!=='scheduled') failure(47);
  if(mode==='copy-fail') failure(41);
  output(JSON.stringify({verified:mode!=='bad-verification',action:'incremental',
    series:'6941bebb-9730-44cc-a25e-c93e739d8039',backup:'0098768d-02a2-410e-8741-74b8b99a838e'}));
}else if(args[0]==='build'){
  const context=args.at(-1);
  // A regular non-root container user must read sources copied by Docker.
  for(const dir of ['apps','apps/cloud','apps/cloud/src']){
    if((fs.statSync(p.join(context,dir)).mode&0o005)!==0o005) failure(43);
  }
  if((fs.statSync(p.join(context,'apps/cloud/src/server.ts')).mode&0o004)===0) failure(44);
}else if(!['tag','start','stop','exec'].includes(args[0])) failure(2);
`)
  const realBun = run('which', ['bun'], cwd).stdout.trim()
  writeFileSync(join(mock, 'bun'), `#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == install ]]; then exit 0; fi
if [[ $1 == run ]]; then
  [[ $(cat app-revision) == new && -f apps/web/.env ]] || exit 5
  mkdir -p apps/web/build
  printf '<p>new</p>' > apps/web/build/index.html
  printf 'staged' > apps/web/build/.new
else exec ${JSON.stringify(realBun)} "$@"
fi
`)
  for (const bin of readdirSync(mock)) chmodSync(join(mock, bin), 0o755)
  const state = join(dir, '.weft-upgrade')
  function upgrade({ mode = '', from = '', deployed = '', revision = target } = {}) {
    return run('bash', [script, tag, revision], dir, {
      ...process.env, PATH: mock + ':' + process.env.PATH,
      MOCK_DISK: disk, MOCK_MODE: mode, MOCK_TARGET: target, MOCK_DEPLOYED: deployed,
      COMPOSE_PROJECT_NAME: 'weft-upgrade-fixture', REAL_DOCKER: docker,
      WEFT_COMPOSE_OVERRIDES: '', WEFT_HEALTH_URL: '', WEFT_UPGRADE_EXPECT_FROM: from,
    })
  }
  return {
    dir, old, target, git, upgrade, state,
    backups: () => readdirSync(join(state, 'backups')),
    events: () => existsSync(join(disk, 'events'))
      ? readFileSync(join(disk, 'events'), 'utf8').trim().split('\n').map(JSON.parse)
      : [],
  }
}

test('managed upgrade backs up data, switches exact source and keeps operator settings', (t) => {
  const f = fixture(t)
  const build = join(f.dir, 'apps/web/build')
  const mounted = statSync(build).ino
  writeFileSync(join(build, '.old'), 'prior')
  const first = f.upgrade()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(statSync(build).ino, mounted)
  assert.equal(existsSync(join(build, '.old')), false)
  assert.equal(readFileSync(join(build, '.new'), 'utf8'), 'staged')
  assert.equal(f.git('rev-parse', 'HEAD'), f.target)
  assert.equal(readFileSync(join(f.dir, 'apps/web/build/index.html'), 'utf8'), '<p>new</p>')
  assert.equal(readFileSync(join(f.dir, 'apps/web/.env'), 'utf8'), 'PUBLIC_TLDRAW_LICENSE_KEY=example\n')
  assert.equal(f.backups().length, 1)
  const backup = join(f.state, 'backups', f.backups()[0])
  const capture = JSON.parse(readFileSync(join(backup, 'capture.json'), 'utf8'))
  assert.equal(capture.verified, true)
  assert.equal(capture.action, 'incremental')
  assert.equal(existsSync(join(backup, 'data')), false)
  const events = f.events()
  const stopped = events.findIndex(args => args[0] === 'stop')
  const verified = events.findIndex(args => args.includes('/app/apps/cloud/src/backup.ts'))
  const published = events.findIndex(args => args.includes('up'))
  assert.ok(stopped >= 0 && stopped < verified && verified < published)
  assert.equal(events.some(args => args[0] === 'stop' && args.includes('c'.repeat(64))), false)
  assert.equal(readFileSync(join(backup, 'web-build/.old'), 'utf8'), 'prior')
  assert.equal(readFileSync(join(backup, 'web-build/index.html'), 'utf8'), '<p>old</p>')
  assert.equal(existsSync(join(f.state, 'activation-pending')), false)
  const second = f.upgrade({ from: f.target })
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /no deployment change/)
  assert.equal(f.backups().length, 1)
})

test('tag/SHA and active managed revision mismatch refuse before build or downtime', (t) => {
  const f = fixture(t)
  assert.match(f.upgrade({ revision: '1'.repeat(40) }).stderr, /does not match the approved commit/)
  assert.match(f.upgrade({ from: '1'.repeat(40) }).stderr, /checkout changed/)
  assert.match(f.upgrade({ from: f.old }).stderr, /require a managed release/)
  assert.match(f.upgrade({ from: f.old, deployed: f.target }).stderr, /does not match the running/)
  assert.match(f.upgrade({ mode: 'legacy' }).stderr, /protocol 3 relay/)
  assert.equal(f.events().some((args) => ['build', 'stop'].includes(args[0])), false)
})

for (const [name, search, replacement] of [
  ['retired setting', '      PORT: "8080"', '      PORT: "8080"\n      WEFT_SYNC_WINDOW_RESTORE: obsolete'],
  ['custom image', '  check-storage:', '  check-storage:\n    image: example.invalid/check:other'],
  ['custom platform', '  check-storage:', '  check-storage:\n    platform: linux/amd64'],
  ['optional check', 'condition: service_completed_successfully', 'condition: service_completed_successfully\n        required: false'],
]) test('unsupported target refuses before downtime (' + name + ')', (t) => {
  const f = fixture(t, dir => {
    const path = join(dir, 'docker-compose.yml')
    writeFileSync(path, readFileSync(path, 'utf8').replace(search, replacement))
  })
  assert.match(f.upgrade().stderr, /target no longer supports/)
  assert.equal(f.events().some(args => ['build', 'stop'].includes(args[0])), false)
})

for (const [file, change] of [
  ['apps/cloud/Dockerfile', text => text+'FROM postgres:18.7-bookworm\n'],
  ['docker-compose.yml', text => text.replace('archive_timeout=60', 'archive_timeout=120')],
  ['apps/cloud/src/check-storage.ts', text => text+"\nconsole.log('different storage check')\n"],
  ['apps/cloud/src/backup-proof.ts', text => text+"\nconsole.log('different verification')\n"],
]) test('database or worker changes require manual maintenance before downtime ('+file+')', (t) => {
  const f = fixture(t, dir => {
    const path = join(dir, file)
    writeFileSync(path, change(readFileSync(path, 'utf8')))
  })
  const attempt = f.upgrade()
  assert.notEqual(attempt.status, 0)
  assert.match(attempt.stderr, /manual maintenance/)
  assert.equal(f.events().some(args => ['build', 'stop'].includes(args[0])), false)
  assert.equal(f.git('rev-parse', 'HEAD'), f.old)
})

for (const mode of ['wrong-archive', 'writable-archive', 'foreign-writer', 'unverified',
  'wrong-previous', 'writable-previous', 'failed-check']) test('unsafe deployment refuses before downtime (' + mode + ')', (t) => {
  const f = fixture(t)
  assert.notEqual(f.upgrade({ mode }).status, 0)
  assert.equal(f.events().some(args => args[0] === 'stop'), false)
  assert.equal(f.git('rev-parse', 'HEAD'), f.old)
})

for (const mode of ['copy-fail', 'bad-verification']) test('backup failure restarts exactly the prior stopped container (' + mode + ')', (t) => {
  const f = fixture(t)
  assert.notEqual(f.upgrade({ mode }).status, 0)
  assert.equal(f.git('rev-parse', 'HEAD'), f.old)
  assert.equal(readFileSync(join(f.dir, 'apps/web/build/index.html'), 'utf8'), '<p>old</p>')
  assert.deepEqual(f.events().filter((args) => args[0] === 'start'), [['start', 'a'.repeat(64)]])
  assert.equal(existsSync(join(f.state, 'activation-pending')), false)
})

test('failed activation preserves backup and marker and never rolls back writes', (t) => {
  const f = fixture(t)
  const result = f.upgrade({ mode: 'activation-fail' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /No automatic rollback was attempted/)
  assert.equal(f.git('rev-parse', 'HEAD'), f.target)
  assert.equal(existsSync(join(f.state, 'activation-pending')), true)
  assert.equal(f.events().some((args) => args[0] === 'start'), false)
  assert.match(f.upgrade().stderr, /earlier activation needs operator review/)
})

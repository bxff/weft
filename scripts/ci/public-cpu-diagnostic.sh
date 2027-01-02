#!/usr/bin/env bash
# Owner-reviewed one-shot public hosted diagnostic; no deploy, no full CI claim.
set -Eeuo pipefail
umask 077
source_sha=397bd0004900847f7656fc4d646f463d8eda87a5
source_tree=a8d7d87ddcb7647072efad9627dc30898ddec8f4
patch_sha=ce0f1f7b18376f47239b8f5c8cf0c14470f52c81320586727f0b065f6e2b9035
artifact_id=18196067636
artifact_sha=1fab0cdfe241b7a0d37eb488b0d74e58ee0fcc06e0a15ab0e02314880a17619a
private="$RUNNER_TEMP/weft-public-cpu-diag"
work="$GITHUB_WORKSPACE/work"
patch="$GITHUB_WORKSPACE/controller/scripts/ci/public-cpu-attribution.patch"
test "$GITHUB_REPOSITORY" = bxff/weft
test "$GITHUB_EVENT_NAME" = push
test "$GITHUB_REF" = refs/heads/dot/public-reviewed-cpu-diagnostic-397bd
test "$GITHUB_ACTOR" = bxff
test "$GITHUB_TRIGGERING_ACTOR" = bxff
check_private() {
  test -d "$private" && test ! -L "$private" &&
    test "$(realpath "$private")" = "$private" &&
    test "$(stat -c '%a:%u' "$private")" = "700:$(id -u)"
}
verify_source() {
  test "$(git -C "$GITHUB_WORKSPACE/controller" rev-parse HEAD)" = "$GITHUB_SHA"
  test "$(git -C "$work" rev-parse HEAD)" = "$source_sha"
  test "$(git -C "$work" rev-parse 'HEAD^{tree}')" = "$source_tree"
  test -z "$(git -C "$work" status --porcelain --untracked-files=no)"
  printf '%s  %s\n' "$patch_sha" "$patch" | sha256sum -c --status -
}
case "$1" in
 download)
  verify_source
  # The controller commit must add only the three reviewed diagnostic files
  # to the exact original tree. Sparse checkout is not an admission shortcut.
  python3 - "$GITHUB_WORKSPACE/controller" "$work" <<'PY'
import subprocess,sys
def tree(path):
 data=subprocess.check_output(["git","-C",path,"ls-tree","-rz","HEAD"])
 r={}
 for row in data.split(b"\0"):
  if not row:continue
  meta,name=row.split(b"\t",1);r[name.decode()]=meta
 return r
controller,original=map(tree,sys.argv[1:])
added={".github/workflows/public-reviewed-cpu-diagnostic.yml","scripts/ci/public-cpu-diagnostic.sh","scripts/ci/public-cpu-attribution.patch"}
assert set(controller)-set(original)==added
assert all(controller.get(k)==v for k,v in original.items())
PY
  mkdir -m700 "$private"
  check_private
  test -n "$ARTIFACT_READ_TOKEN"
  # Token exists only in this trusted download step. No token stdout/argv,
  # no location-trusted, no token passed to the later test process.
  download() {
    printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/vnd.github+json"\n' "$ARTIFACT_READ_TOKEN" |
      curl --config - --fail --silent --show-error --location \
        --proto '=https' --proto-redir '=https' --max-time 90 \
        --max-filesize "$2" -o "$3" \
        "https://api.github.com/repos/bxff/weft/actions/artifacts/$artifact_id$1"
  }
  download "" 1000000 "$private/artifact.json"
  python3 - "$private/artifact.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
assert d["id"]==18196067636 and d["name"]=="e2e-inputs" and not d["expired"]
assert d["size_in_bytes"]==44584405
assert d["digest"]=="sha256:1fab0cdfe241b7a0d37eb488b0d74e58ee0fcc06e0a15ab0e02314880a17619a"
run=d["workflow_run"]
assert run["id"]==52643321527 and run["head_sha"]=="397bd0004900847f7656fc4d646f463d8eda87a5"
PY
  download /zip 44584405 "$private/build.zip"
  unset ARTIFACT_READ_TOKEN
  test "$(stat -c %s "$private/build.zip")" -eq 44584405
  printf '%s  %s\n' "$artifact_sha" "$private/build.zip" | sha256sum -c --status -
  python3 - "$private" "$work" <<'PY'
import pathlib,zipfile,tarfile,hashlib,shutil,stat,sys
p,w=map(pathlib.Path,sys.argv[1:])
with zipfile.ZipFile(p/"build.zip") as z:
 m=z.infolist()
 assert len(m)==1 and m[0].filename=="e2e-inputs.tar" and not m[0].is_dir()
 assert 0<m[0].file_size<128*1024*1024 and stat.S_IFMT(m[0].external_attr>>16) in (0,stat.S_IFREG)
 with z.open(m[0]) as r,(p/"e2e-inputs.tar").open("xb") as out:shutil.copyfileobj(r,out)
roots=("apps/web/build","device/target/revisions","compact-test")
seen=set();total=0
with tarfile.open(p/"e2e-inputs.tar") as tar:
 for m in tar.getmembers():
  name=pathlib.PurePosixPath(m.name)
  assert not name.is_absolute() and ".." not in name.parts and str(name) not in seen
  seen.add(str(name));assert any(str(name)==x or str(name).startswith(x+"/") for x in roots)
  assert m.isfile() or m.isdir()
  if m.isfile():total+=m.size
 assert total<128*1024*1024
 assert "apps/web/build/index.html" in seen and "device/target/revisions/weft_revisions_bg.wasm" in seen
 tar.extractall(w,filter="data")
with (p/"e2e-inputs.tar").open("rb") as f:
 h=hashlib.file_digest(f,"sha256").hexdigest()
(p/"input-tar.sha256").write_text(h+"\n")
PY
  rm -- "$private/build.zip" "$private/e2e-inputs.tar"
  echo "Verified exact original public source and source-bound build artifact."
  ;;
 prepare)
  stage=private-directory
  trap 'rc=$?; printf "PREPARE_FAIL %s exit=%s\n" "$stage" "$rc"; exit "$rc"' ERR
  printf 'PREPARE_BEGIN %s\n' "$stage"
  check_private
  printf 'PREPARE_PASS %s\n' "$stage"
  stage=source
  printf 'PREPARE_BEGIN %s\n' "$stage"
  verify_source
  printf 'PREPARE_PASS %s\n' "$stage"
  stage=bun-version
  printf 'PREPARE_BEGIN %s\n' "$stage"
  test "$(bun --version 2>"$private/bun-version.log")" = 1.5.0
  printf 'PREPARE_PASS %s\n' "$stage"
  stage=node-version
  printf 'PREPARE_BEGIN %s\n' "$stage"
  test "$(node --version 2>"$private/node-version.log")" = v22.22.3
  printf 'PREPARE_PASS %s\n' "$stage"
  stage=postgres-tools
  printf 'PREPARE_BEGIN %s\n' "$stage"
  for x in postgres initdb pg_ctl pg_basebackup pg_combinebackup pg_verifybackup pg_waldump pg_dump pg_restore psql; do
    "$WEFT_TEST_PG_BIN/$x" --version 2>>"$private/pg-versions.log" | grep -E ' 18[.]7( |$)' >/dev/null
  done
  printf 'PREPARE_PASS %s\n' "$stage"
  cd "$work"
  stage=frozen-dependencies
  printf 'PREPARE_BEGIN %s\n' "$stage"
  if ! bun install --frozen-lockfile >"$private/deps.log" 2>&1; then printf 'PREPARE_FAIL %s exit=1\n' "$stage"; echo 'Original frozen dependency setup failed.';exit 1;fi
  printf 'PREPARE_PASS %s\n' "$stage"
  stage=playwright-version
  printf 'PREPARE_BEGIN %s\n' "$stage"
  test "$(node -p "require('@playwright/test/package.json').version" 2>"$private/playwright-version.log")" = 1.65.2
  printf 'PREPARE_PASS %s\n' "$stage"
  export PLAYWRIGHT_BROWSERS_PATH="$private/chromium"
  stage=chromium-install
  printf 'PREPARE_BEGIN %s\n' "$stage"
  if ! bash scripts/install-ci-chromium.sh >"$private/chromium.log" 2>&1; then printf 'PREPARE_FAIL %s exit=1\n' "$stage"; echo 'Original Chromium setup failed.';exit 1;fi
  printf 'PREPARE_PASS %s\n' "$stage"
  # Locked full Chromium1255 executable version, not an arbitrary system browser.
  stage=chromium-core-metadata
  printf 'PREPARE_BEGIN %s\n' "$stage"
  node - >"$private/core-metadata.log" 2>&1 <<'JS'
const path=require("node:path"), fs=require("node:fs")
const { createRequire }=require("node:module")
const testPkg=require.resolve("@playwright/test/package.json")
const testRequire=createRequire(testPkg)
const playwrightPkg=testRequire.resolve("playwright/package.json")
const playwrightRequire=createRequire(playwrightPkg)
const corePkg=playwrightRequire.resolve("playwright-core/package.json")
for(const file of [testPkg,playwrightPkg,corePkg])if(JSON.parse(fs.readFileSync(file)).version!=="1.65.2")process.exit(1)
const p=path.join(path.dirname(corePkg),"browsers.json")
const chromium=JSON.parse(fs.readFileSync(p)).browsers.find(x=>x.name==="chromium")
if(chromium.revision!=="1255"||chromium.browserVersion!=="159.0.8154.6")process.exit(1)
JS
  printf 'PREPARE_PASS %s\n' "$stage"
  stage=chromium-executable-path
  printf 'PREPARE_BEGIN %s\n' "$stage"
  chrome="$private/chromium/chromium-1255/chrome-linux64/chrome"
  test -x "$chrome" || chrome="$private/chromium/chromium-1255/chrome-linux/chrome"
  test -x "$chrome"
  printf 'PREPARE_PASS %s\n' "$stage"
  stage=chromium-executable-version
  printf 'PREPARE_BEGIN %s\n' "$stage"
  "$chrome" --version 2>"$private/chromium-version.log" | grep -F '159.0.8154.6' >/dev/null
  printf 'PREPARE_PASS %s\n' "$stage"
  trap - ERR
  echo 'Exact original runtime/toolchain and Chromium setup passed.'
  ;;
 run)
  check_private
  verify_source
  cd "$work"
  export PLAYWRIGHT_BROWSERS_PATH="$private/chromium"
  # One original case per CLI process. Both arms have identical fresh process isolation.
  files=(e2e/branches.spec.ts)
  selector='changing the library key retains active and archived branches, accepts pending edits and closes old links$'
  discover() {
    WEFT_E2E_FULL_CHROMIUM=1 PLAYWRIGHT_JSON_OUTPUT_FILE="$private/$1.json" \
      node node_modules/@playwright/test/cli.js test "${files[@]}" --grep "$selector" --list --reporter=json \
      >"$private/$1.log" 2>&1
  }
  discover original-list || { echo 'Original identity discovery failed.'; exit 1; }
  git apply --check "$patch"
  git apply "$patch"
  discover patched-list || { echo 'Instrumented identity discovery failed.'; exit 1; }
  python3 - "$private" <<'PY'
import json,pathlib,sys
p=pathlib.Path(sys.argv[1])
ids={"43bc7ad693383452645a-d55743bc3d4a5e4c2efa"}
expected_title="changing the library key retains active and archived branches, accepts pending edits and closes old links"
def inventory(path):
 r=json.load(open(path)); out=[]
 def walk(s,desc):
  p=desc+([] if s.get("title")==s.get("file") else [s.get("title","")])
  for x in s.get("specs",[]):
   for t in x["tests"]:
    out.append((x["id"],x["file"]," › ".join(p+[x["title"]]),t["projectName"],t["expectedStatus"]))
  for c in s.get("suites",[]):walk(c,p)
 for s in r["suites"]:walk(s,[])
 assert len(out)==1 and {x[0] for x in out}==ids and all(x[4]=="passed" and pathlib.Path(x[1]).name=="branches.spec.ts" and x[2]==expected_title for x in out)
 return sorted(out)
a=inventory(p/"original-list.json")
assert a==inventory(p/"patched-list.json")
(p/"expected.json").write_text(json.dumps(a))
PY
  run_arm() {
    local arm="$1" port="$2" out="$private/$1" rc=0
    mkdir -m700 "$out" "$out/home" "$out/tmp" "$out/home/.bun" "$out/home/.bun/bin" || return 1
    ln -s "$(command -v bun)" "$out/home/.bun/bin/bun" || return 1
    local settings=(HOME="$out/home" TMPDIR="$out/tmp" USER="$(id -un)" PATH="$PATH" CI=1 LANG=C.UTF-8
      WEFT_TEST_PG_BIN="$WEFT_TEST_PG_BIN" WEFT_TEST_PG_CLIENT_BIN="$WEFT_TEST_PG_CLIENT_BIN"
      PLAYWRIGHT_BROWSERS_PATH="$private/chromium" WEFT_E2E_FULL_CHROMIUM=1 WEFT_E2E_PORT="$port"
      WEFT_CPU_ATTRIBUTION_REPORT="$out/report.json")
    [[ "$arm" != profile ]] || settings+=(WEFT_E2E_CPU_ATTRIBUTION=1)
    /usr/bin/time -o "$out/time.txt" -f '%e %U %S %M' \
      timeout --signal=TERM --kill-after=15s 180s env -i "${settings[@]}" node node_modules/@playwright/test/cli.js test "${files[@]}" \
      --grep "$selector" --workers=1 --retries=0 --trace off \
      --reporter=./e2e/cpu-attribution-reporter.ts --output="$out/results" \
      >"$out/raw.log" 2>&1 || rc=$?
    if [[ -n "$(find "$out/tmp" -maxdepth 1 -name 'weft-pg-*' -print -quit)" ]]; then rc=1; fi
    if [[ "$rc" == 0 ]]; then
      # Independently validate each completed arm before another arm is allowed.
      python3 - "$private/expected.json" "$out/report.json" <<'PY' || rc=1
import json,pathlib,sys
e,r=(json.load(open(p)) for p in sys.argv[1:])
wanted={(pathlib.Path(x[1]).name,x[2]) for x in e}
rows=r["rows"]
actual={(pathlib.Path(x["file"]).name,x["titlePath"][-1]) for x in rows}
assert len(rows)==1 and {x["id"] for x in rows}=={x[0] for x in e}
assert rows[0]["project"]==e[0][3]
assert actual==wanted and r["expected"]==r["actual"]==1 and not r["errors"]
assert r["runStatus"]=="passed" and all(x["actual"]=="passed" and x["expected"]=="passed" for x in rows)
PY
    fi
    printf '%s\n' "$rc" >"$out/exit.txt"
    return "$rc"
  }
  # No raw trace or raw logs go to workflow output/artifacts.
  control_rc=0; profile_rc=125
  run_arm control 19491 || control_rc=$?
  if [[ "$control_rc" == 0 ]]; then profile_rc=0; run_arm profile 19492 || profile_rc=$?; fi
  printf "control_exit=%s profile_exit=%s\n" "$control_rc" "$profile_rc"
  python3 - "$private" >>"$GITHUB_STEP_SUMMARY" <<'PY'
import json,math,pathlib,sys,collections
p=pathlib.Path(sys.argv[1]); expected=json.load(open(p/"expected.json"))
wanted={(pathlib.Path(x[1]).name,x[2]) for x in expected}
valid=True;ids=None
# Fixed diagnostic markers contain only protocol stages/counts, never case labels or values.
def marker(arm,stage,count,total):
 print(f"aggregate arm={arm} stage={stage} count={count} total={total}",file=sys.stderr)
print("## Public Linux isolated single-case CPU attribution (diagnostic only)")
print("Fresh CLI/browser process in both arms. Not comparable to original six-case aggregate throughput.")
print("Not MBA timing, not full CI, not an optimization result.")
print("Source 397bd0004900847f7656fc4d646f463d8eda87a5; build artifact 18196067636.")
for arm in ("control","profile"):
 d=p/arm;print(f"\n### {arm}"); stage="identity"
 try:
  r=json.load(open(d/"report.json")); rows=r["rows"]
  actual={(pathlib.Path(x["file"]).name,x["titlePath"][-1]) for x in rows}
  current_ids={x["id"] for x in rows}
  ok=(len(rows)==1 and current_ids=={x[0] for x in expected} and actual==wanted and rows[0]["project"]==expected[0][3] and r["expected"]==r["actual"]==1 and
      not r["errors"] and r["runStatus"]=="passed" and int((d/"exit.txt").read_text())==0 and
      all(x["actual"]=="passed" and x["expected"]=="passed" for x in rows))
  if ids is None:ids=current_ids
  else:ok=ok and ids==current_ids
  marker(arm,"identity",int(ok),1)
  stage="time"
  wall,user,syscpu,rss=map(float,(d/"time.txt").read_text().split())
  assert all(math.isfinite(x) and x>=0 for x in (wall,user,syscpu,rss))
  marker(arm,"time",1,1)
  print(f"Cases {sum(x.get('actual')=='passed' for x in rows)}/1 passed; exact identity and result valid: {ok}.")
  print(f"Observed process-tree wall {wall:.2f}s; user+system CPU lower bound {user+syscpu:.2f}s; max RSS {rss:.0f} KiB.")
  if arm=="profile":
   stage="trace-flags"
   trace_ok=sum((x.get("attribution") or {}).get("validTrace") is True for x in rows)
   coverage_ok=sum((x.get("attribution") or {}).get("cpuCoverageComplete") is False for x in rows)
   marker(arm,"valid-trace",trace_ok,1)
   marker(arm,"incomplete-coverage-flag",coverage_ok,1)
   marker(arm,"trace-requested",sum((x.get("attribution") or {}).get("traceRequested") is True for x in rows),1)
   marker(arm,"truncated",sum((x.get("attribution") or {}).get("truncated") is True for x in rows),1)
   marker(arm,"local-limit-exceeded",sum((x.get("attribution") or {}).get("localLimitExceeded") is True for x in rows),1)
   marker(arm,"protocol-data-loss",sum((x.get("attribution") or {}).get("protocolDataLoss") is True for x in rows),1)
   for reason in ("unprofiled","duplicate attribution","attribution ID mismatch","invalid attribution","incomplete-trace","trace-transfer-complete-diagnostic-only"):
    marker(arm,"report-"+reason.replace(" ","-"),sum(x.get("diagnostic")==reason for x in rows),1)
   for reason in ("previous-trace-incomplete","trace-session-create-failed","trace-initial-sample-timeout","trace-get-categories-failed","trace-required-categories-missing","trace-start-command-failed","process-final-sample-timeout","trace-end-command-failed","trace-end-transfer-incomplete","trace-start-cleanup-failed","trace-detach-failed","diagnostic-summary-failed"):
    marker(arm,"error-"+reason,sum(reason in ((x.get("attribution") or {}).get("errors") or []) for x in rows),1)
   stage="numeric-counters"
   counts=collections.Counter(); proc=collections.Counter(); phases=collections.Counter()
   for x in rows:
    a=x.get("attribution") or {}
    ok=ok and a.get("validTrace") is True and a.get("cpuCoverageComplete") is False and a.get("traceRequested") is True and a.get("truncated") is False and a.get("localLimitExceeded") is False and a.get("protocolDataLoss") is False
    for k in ("processSamples","processSampleErrors","eventsWithThreadCPU","eventsMissingThreadCPU","unmatchedTraceEvents"):
     n=a.get(k,0);assert isinstance(n,(int,float)) and math.isfinite(n) and n>=0;counts[k]+=n
    for k,v in a.get("processCPULowerBound",{}).items():
     assert isinstance(v,(int,float)) and math.isfinite(v) and v>=0;proc[k]+=v
    for role,buckets in a.get("attributedThreadCPU",{}).items():
     for key,val in buckets.items():
      assert isinstance(val,(int,float)) and math.isfinite(val) and val>=0;phases[key]+=val
   marker(arm,"numeric-counters",1,1)
   stage="positive-thread-clock"
   marker(arm,"positive-thread-clock",int(counts["eventsWithThreadCPU"]>0),1)
   ok=ok and counts["eventsWithThreadCPU"]>0
   print("Thread-clock attribution is incomplete; do not sum with process CPU.")
   for key in ("processSamples","processSampleErrors","eventsWithThreadCPU","eventsMissingThreadCPU","unmatchedTraceEvents"):
    print(f"- {key}: {counts[key]}")
   for key in ("browser","renderer","gpu","utility","worker","other-thread","unknown"):
    if key in proc:print(f"- process {key} CPU lower bound {proc[key]:.3f}s")
   for key in ("gc","compile","raster","layout","evaluate","other"):
    if key in phases:print(f"- traced exclusive {key} CPU {phases[key]:.3f}s")
  valid=valid and ok
 except Exception:
  marker(arm,stage,0,1)
  print("Diagnostic result absent, invalid or incomplete. No raw logs published.")
  valid=False
print("\nNo performance acceptance or complete CPU coverage is asserted.")
if not valid:raise SystemExit(1)
PY
  ;;
 cleanup)
  if test -e "$private"; then check_private; rm -rf -- "$private"; fi
  ;;
 *) exit 2;;
esac

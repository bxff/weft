#!/usr/bin/env python3
"""Owner-operated host controller prototype for public Weft fast feedback.

Only explicitly reviewed exact SHA workspaces are admitted. No automatic
checkout or admission of public PRs. The existing trusted native-controller
boundary is retained: native macOS tests are NOT a hostile-code sandbox.
They must never execute an untrusted fork. A signer is optional and disabled
until the dedicated key is enrolled by the owner; this never creates a key or
dispatches a workflow.
"""
from __future__ import annotations
import argparse
import datetime as dt
import hashlib
import importlib.util
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("verified_air_plan", HERE / "verify-air-fast-status.py")
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)
BASE = Path(os.environ.get("WEFT_AIR_CI_ROOT", str(Path.home()/".local/share/weft-ci-audit"))).expanduser().resolve()
LOCK_ROOT = Path(os.environ.get("WEFT_AIR_CI_LOCK_ROOT", str(BASE.parent/"local-ci"))).expanduser().resolve()
ALLOWLIST = BASE / "trusted-commits.txt"
PROFILE_RUNNER = BASE / "run-native-profile.sh"
RUN_DIR = BASE / "public-air-fast-reports"
SIGNING_KEY = BASE / "air-attestation/air-fast-signing-key"
GIT_ENV = {
    "HOME": str(Path.home()), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
    "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0",
}
PROFILE_ENV = {
    "HOME": str(Path.home()), "PATH": "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8", "CI": "1",
}
MAX_LOG_BYTES = 64 * 1024 * 1024
MAX_STAGE_TIME = 900
EXPECTED_IDENT = "toolchains 1.5.0 v22.22.3 0.15.2 rustc 1.101.0 "
PREVIEW_ONLY_CONTEXT = "not full hosted CI"

def require(condition, message):
    policy.require(bool(condition), message)

def digest_file(path: Path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def utc_now():
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def git(workspace: Path, *args):
    return subprocess.check_output(["git", "-C", str(workspace), *args], env=GIT_ENV, timeout=15)

def validate_local_admission(sha: str):
    require(policy.is_hex(sha, policy.SHA), "exact 40-character SHA required")
    require(ALLOWLIST.is_file() and not ALLOWLIST.is_symlink(), "missing private reviewed SHA allowlist")
    st = ALLOWLIST.stat()
    require(st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == 0o600, "review allowlist must remain owner-only")
    require(sha in ALLOWLIST.read_text().splitlines(), "SHA has not been explicitly reviewed and admitted")
    require(PROFILE_RUNNER.is_file() and not PROFILE_RUNNER.is_symlink() and
            digest_file(PROFILE_RUNNER) == policy.CONTROLLER_SHA256, "trusted controller plan changed")
    workspace = BASE / "workspaces" / sha
    require(workspace.is_dir() and not workspace.is_symlink() and
            workspace.resolve() == workspace, "missing exact isolated checkout")
    require(git(workspace, "rev-parse", "HEAD").decode().strip() == sha, "workspace SHA mismatch")
    require(not git(workspace, "status", "--porcelain", "--untracked-files=no").strip(), "tracked source modified")
    file_hash = hashlib.sha256(git(workspace, "show", sha+":.github/workflows/ci.yml")).hexdigest()
    require(file_hash == policy.CI_WORKFLOW_SHA256, "CI workflow is not the reviewed fast plan")
    return workspace

def remote_binding(sha: str, ref: str, pr: int | None, approved_base: str | None):
    require(policy.valid_branch(ref), "valid internal head ref required")
    base = None
    if pr is not None:
        require(type(pr) is int and 1 <= pr <= 1_000_000_000, "invalid PR number")
        pull = policy.github("/repos/" + policy.REPOSITORY + "/pulls/" + str(pr))
        base = (pull.get("base") or {}).get("sha")
        require(policy.is_hex(approved_base, policy.SHA) and base == approved_base,
                "PR base was not the explicitly reviewed base")
    else:
        require(approved_base is None, "--base-sha only applies to a reviewed PR")
    source = {
        "head_sha": sha, "tested_sha": sha, "head_ref": ref, "pr_number": pr,
        "base_sha": base, "ci_workflow_sha256": policy.CI_WORKFLOW_SHA256,
        "controller_sha256": policy.CONTROLLER_SHA256,
    }
    policy.verify_current_source({"source": source}, policy.github)
    return source

def inspect_profile_log(path: Path, profile: str, sha: str, exit_code: int):
    require(path.stat().st_size <= MAX_LOG_BYTES, "profile log exceeds bounded parser size")
    require(profile in policy.PROFILES and 0 <= exit_code <= 255, "invalid profile or result")
    stages: list[str] = []
    starts: list[str] = []
    toolchains = []
    platforms = []
    footers = []
    job_passes = 0
    health_warning = False
    footer_pattern = re.compile(r"JOB_RESULT profile=([a-z-]+) commit=([0-9a-f]{40}) exit=([0-9]+) elapsed_seconds=[0-9]+ log=.+")
    with path.open("r", encoding="utf-8", errors="replace") as stream:
        for raw in stream:
            line = raw.rstrip("\r\n")
            if line.startswith("STEP_START "): starts.append(line[len("STEP_START "):])
            if line.startswith("STEP_PASS "): stages.append(line[len("STEP_PASS "):])
            if line.startswith("toolchains "): toolchains.append(line)
            if line.startswith("platform "): platforms.append(line)
            if line == "JOB_PASS": job_passes += 1
            if line.startswith("WARNING Aurral health check failed"): health_warning = True
            if line.startswith("JOB_RESULT "):
                match = footer_pattern.fullmatch(line)
                require(bool(match), "malformed controller result footer")
                footers.append((match[1], match[2], int(match[3])))
    planned = policy.PROFILES[profile]
    require(not health_warning, "Air service health guard failed; no report")
    require(len(toolchains) == 1 and toolchains[0].startswith(EXPECTED_IDENT), "unverified toolchain")
    require(platforms == ["platform " + policy.PLATFORM], "unverified platform")
    require(starts == planned[:len(starts)] and stages == planned[:len(stages)], "unexpected stage sequence")
    require(len(starts) == len(stages) or len(starts) == len(stages) + 1, "missing controller stage boundary")
    require(footers == [(profile, sha, exit_code)], "actual process and controller footer disagree")
    if exit_code == 0:
        require(job_passes == 1 and starts == planned and stages == planned, "incomplete successful profile")
    else:
        require(job_passes == 0, "contradictory failing profile")
    return stages

def run_profile(profile: str, sha: str, directory: Path, token: str):
    log = directory / (profile + ".log")
    began = time.monotonic()
    with log.open("xb") as stream:
        process = subprocess.Popen([str(PROFILE_RUNNER), profile, sha], env=dict(PROFILE_ENV, LOCAL_CI_DAG_TOKEN=token),
                                   stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            code = process.wait(timeout=MAX_STAGE_TIME)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            raise RuntimeError("owned profile interrupted; no attestation") from None
    require(0 <= code <= 255, "profile terminated unexpectedly")
    return {
        "profile": profile, "exit_code": code, "duration_ms": round((time.monotonic()-began)*1000),
        "stages": inspect_profile_log(log, profile, sha, code), "log_sha256": digest_file(log),
    }

def sign_if_enrolled(manifest: Path):
    # Fixed dedicated path. User keyrings and GitHub login credentials are
    # never accessed. A real key must be separately approved and enrolled.
    require(SIGNING_KEY.is_file() and not SIGNING_KEY.is_symlink(), "no dedicated signer enrolled")
    st = SIGNING_KEY.stat()
    require(st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == 0o600, "signer permissions unsafe")
    public_key = SIGNING_KEY.with_suffix(".pub")
    require(public_key.is_file() and not public_key.is_symlink(), "missing dedicated public key")
    pub = public_key.read_text().split()
    require(len(pub) >= 2 and pub[0] == "ssh-ed25519", "dedicated Ed25519 key required")
    endorsed = policy.github("/repos/" + policy.REPOSITORY + "/contents/scripts/ci/air-trusted-signers?ref=main")
    require(endorsed.get("encoding") == "base64", "no public signer enrollment")
    import base64
    signers = base64.b64decode("".join(endorsed["content"].split()), validate=True)
    expected = (policy.IDENTITY + " " + " ".join(pub[:2])).encode()
    require(any(line.split(b" ", 3)[:3] == expected.split(b" ") for line in signers.splitlines()),
            "dedicated key is not enrolled in reviewed main")
    subprocess.run(["ssh-keygen", "-Y", "sign", "-f", str(SIGNING_KEY), "-n", policy.NAMESPACE, str(manifest)],
                   check=True, timeout=15, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    signed = manifest.with_suffix(manifest.suffix+".sig")
    with tempfile.TemporaryDirectory(prefix="weft-air-enrollment-") as temp:
        trusted = Path(temp)/"allowed_signers"
        trusted.write_bytes(signers)
        policy.verify_signature(manifest.read_bytes(),signed.read_bytes(),trusted)
    return signed

def main():
    parser = argparse.ArgumentParser(description="Manually reviewed public Weft fast subset; not full CI or deploy")
    parser.add_argument("--sha", required=True)
    parser.add_argument("--ref", required=True, help="current internal branch name, e.g. codex/reviewed")
    parser.add_argument("--pr", type=int)
    parser.add_argument("--base-sha", help="explicitly reviewed current PR base SHA; required with --pr")
    parser.add_argument("--check-only", action="store_true", help="validate local/remote admission, execute no tests")
    parser.add_argument("--sign", action="store_true", help="use separately enrolled dedicated signer; never generates a key")
    args = parser.parse_args()
    os.umask(0o077)
    workspace = validate_local_admission(args.sha)
    source = remote_binding(args.sha, args.ref, args.pr, args.base_sha)
    if args.check_only:
        print("Admission verified. No tests, signing or status publication performed.")
        return
    # Existing global local-CI lock is checked by each profile. Refuse to
    # launch while another controller/guest/browser owns it.
    lock = LOCK_ROOT/"job.lock"
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError as exc:
        raise policy.VerificationError("local CI is busy") from exc
    token = uuid.uuid4().hex
    try:
        (lock/"token").write_text(token)
    except Exception:
        lock.rmdir()
        raise
    try:
        run_locked(args, source, token)
    finally:
        # Remove only this controller's lock, never another job's directory.
        if (lock/"token").is_file() and (lock/"token").read_text() == token:
            (lock/"token").unlink()
            lock.rmdir()

def run_locked(args, source, token):
    RUN_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(RUN_DIR.stat().st_uid == os.getuid() and stat.S_IMODE(RUN_DIR.stat().st_mode) == 0o700 and
            not RUN_DIR.is_symlink(), "private report directory permissions unsafe")
    run_id = str(uuid.uuid4())
    directory = RUN_DIR / run_id
    directory.mkdir(mode=0o700)
    started = utc_now()
    jobs = [run_profile(profile, args.sha, directory, token) for profile in policy.PROFILES]
    finished = utc_now()
    validate_local_admission(args.sha)
    policy.verify_current_source({"source": source}, policy.github)
    value = {
        "version": 1, "repository": policy.REPOSITORY, "plan": policy.PLAN, "scope": policy.SCOPE,
        "admission": {"mode": "manual-reviewed-exact-sha", "owner": policy.OWNER, "approved_sha": args.sha},
        "source": source, "run_id": run_id, "platform": policy.PLATFORM, "toolchains": policy.TOOLCHAINS,
        "started_at": started, "finished_at": finished, "jobs": jobs,
    }
    raw = policy.canonical(value)
    _, state, passed = policy.parse_manifest(raw)
    report = directory / "attestation.json"
    with report.open("xb") as stream:
        stream.write(raw)
    print(f"Private report {report}; {passed}/{len(policy.PROFILES)} fast profiles; {PREVIEW_ONLY_CONTEXT}.")
    if args.sign:
        path = sign_if_enrolled(report)
        print(f"Signature verified against reviewed main enrollment: {path}. No dispatch performed.")
    if state != "success":
        raise SystemExit(1)

if __name__ == "__main__":
    try:
        main()
    except policy.VerificationError as exc:
        raise SystemExit(str(exc)) from None

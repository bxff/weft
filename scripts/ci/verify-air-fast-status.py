#!/usr/bin/env python3
"""Fail-closed verifier for the supplemental public Weft Air fast status.

This is not a release attestation, not the GitHub-hosted ci check, and never
executes candidate code. A dedicated reviewed signer must be enrolled before
use. The public workflow reads only a small signed report, then independently
checks the live public commit/PR identity.
"""
from __future__ import annotations
import base64
import datetime as dt
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import urllib.parse

REPOSITORY = "bxff/weft"
OWNER = "bxff"
CONTEXT = "weft/air-reviewed-fast"
NAMESPACE = "weft-air-reviewed-ci"
IDENTITY = "weft-air-controller"
PLAN = "public-air-fast-v1"
SCOPE = "fast-subset-not-full-ci"
CI_WORKFLOW_SHA256 = "64cec3ababaea73d278b4e70c259afd0e532aa01d55d9d510f6d4efeb9859c81"
CONTROLLER_SHA256 = "75949acd1bed3804899af1c69da8d42026a8bd540b7383285606e150f09b9350"
PLATFORM = "Darwin/arm64"
TOOLCHAINS = {"bun": "1.5.0", "node": "22.22.3", "zig": "0.15.2", "rust": "1.101.0"}
PROFILES = {
    "web-and-cloud": [
        "dependencies", "pages-selfhost", "page-codec", "ink-rebuild",
        "font-guard", "fonts-home", "typecheck", "package-witness",
    ],
    "tablet-tools": ["tablet-tests", "tablet-cross-check"],
}
MAX_MANIFEST_BYTES = 16_384
MAX_SIGNATURE_BYTES = 8_192
MAX_API_BYTES = 2 * 1024 * 1024
MAX_AGE = dt.timedelta(hours=1)
CLOCK_SKEW = dt.timedelta(seconds=120)
SHA = re.compile(r"[0-9a-f]{40}\Z")
DIGEST = re.compile(r"[0-9a-f]{64}\Z")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z")
BRANCH = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,159}\Z")

class VerificationError(ValueError):
    pass

def require(condition: bool, message: str):
    if not condition:
        raise VerificationError(message)

def canonical(value: dict) -> bytes:
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), sort_keys=True, allow_nan=False).encode("ascii")

def strict_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate JSON key")
        result[key] = value
    return result

def bad_constant(_):
    raise VerificationError("non-finite JSON value")

def fields(value, expected: set[str], label: str):
    require(isinstance(value, dict) and set(value) == expected, f"unexpected {label} fields")

def valid_branch(value):
    return isinstance(value, str) and bool(BRANCH.fullmatch(value)) and all(
        part not in ("", ".", "..") and not part.startswith(".") and
        not part.endswith(".lock") and ".." not in part for part in value.split("/")
    ) and not value.endswith(".")

def is_hex(value, regex):
    return isinstance(value, str) and bool(regex.fullmatch(value))

def parse_time(value):
    require(isinstance(value, str), "invalid time")
    try:
        result = dt.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc)
    except (TypeError, ValueError) as exc:
        raise VerificationError("invalid UTC time") from exc
    require(result.strftime("%Y-%m-%dT%H:%M:%SZ") == value, "noncanonical UTC time")
    return result

def parse_manifest(raw: bytes, now: dt.datetime | None = None):
    require(0 < len(raw) <= MAX_MANIFEST_BYTES, "invalid manifest size")
    try:
        value = json.loads(raw.decode("ascii"), object_pairs_hook=strict_object, parse_constant=bad_constant)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise VerificationError("invalid manifest JSON") from exc
    fields(value, {
        "version", "repository", "plan", "scope", "admission", "source",
        "run_id", "platform", "toolchains", "started_at", "finished_at", "jobs",
    }, "manifest")
    require(type(value["version"]) is int and value["version"] == 1, "unsupported schema")
    require(value["repository"] == REPOSITORY and value["plan"] == PLAN and value["scope"] == SCOPE,
            "incorrect repository, plan or scope")
    require(is_hex(value["run_id"], UUID), "invalid run id")
    require(value["platform"] == PLATFORM and value["toolchains"] == TOOLCHAINS, "unreviewed toolchain/platform")
    admission = value["admission"]
    fields(admission, {"mode", "owner", "approved_sha"}, "admission")
    require(admission["mode"] == "manual-reviewed-exact-sha" and admission["owner"] == OWNER, "unreviewed admission")
    source = value["source"]
    fields(source, {"head_sha", "tested_sha", "head_ref", "pr_number", "base_sha",
                    "ci_workflow_sha256", "controller_sha256"}, "source")
    head = source["head_sha"]
    require(is_hex(head, SHA) and head == source["tested_sha"] == admission["approved_sha"], "tested SHA is not the admitted head")
    require(valid_branch(source["head_ref"]), "invalid internal head ref")
    pr = source["pr_number"]
    require(pr is None or (type(pr) is int and 1 <= pr <= 1_000_000_000), "invalid PR number")
    require((pr is None and source["base_sha"] is None) or (pr is not None and is_hex(source["base_sha"], SHA)),
            "invalid PR base binding")
    require(source["ci_workflow_sha256"] == CI_WORKFLOW_SHA256 and source["controller_sha256"] == CONTROLLER_SHA256,
            "unreviewed workflow or controller plan revision")
    started = parse_time(value["started_at"])
    finished = parse_time(value["finished_at"])
    now = now or dt.datetime.now(dt.timezone.utc)
    require(started <= finished <= now + CLOCK_SKEW and finished >= now - MAX_AGE,
            "stale/future attestation")
    require(finished - started <= dt.timedelta(minutes=30), "fast run exceeds maximum report age")
    jobs = value["jobs"]
    require(isinstance(jobs, list) and len(jobs) == len(PROFILES), "missing profile")
    seen = set()
    wall = 0
    passed = 0
    for job in jobs:
        fields(job, {"profile", "exit_code", "duration_ms", "stages", "log_sha256"}, "job")
        profile = job["profile"]
        require(isinstance(profile, str) and profile in PROFILES and profile not in seen, "unknown or duplicate profile")
        seen.add(profile)
        exit_code = job["exit_code"]
        duration = job["duration_ms"]
        require(type(exit_code) is int and 0 <= exit_code <= 255, "invalid exit code")
        require(type(duration) is int and 0 <= duration <= 1_800_000, "invalid duration")
        require(is_hex(job["log_sha256"], DIGEST), "invalid private log digest")
        require(isinstance(job["stages"], list) and job["stages"] == PROFILES[profile][:len(job["stages"])],
                "unexpected or reordered profile stages")
        if exit_code == 0:
            require(job["stages"] == PROFILES[profile], "zero exit with incomplete stages")
            passed += 1
        wall += duration
    require(seen == set(PROFILES), "profile union incomplete")
    # The host controller runs these two profiles sequentially. Timestamps
    # have whole-second precision; allow only the corresponding rounding.
    require(wall <= int((finished-started).total_seconds() * 1000) + 2000, "impossible sequential profile duration")
    require(canonical(value) == raw, "manifest not canonical")
    return value, ("success" if passed == len(PROFILES) else "failure"), passed

def verify_signature(raw: bytes, signature: bytes, allowed_signers: Path):
    require(0 < len(signature) <= MAX_SIGNATURE_BYTES, "invalid signature size")
    require(allowed_signers.is_file() and not allowed_signers.is_symlink(), "no reviewed signer enrolled")
    require(allowed_signers.stat().st_size <= 4096, "invalid signer file")
    require(signature.startswith(b"-----BEGIN SSH SIGNATURE-----"), "unexpected signature format")
    with tempfile.TemporaryDirectory(prefix="weft-air-verify-") as directory:
        sig = Path(directory) / "report.sig"
        sig.write_bytes(signature)
        result = subprocess.run(
            ["ssh-keygen", "-Y", "verify", "-f", str(allowed_signers), "-I", IDENTITY,
             "-n", NAMESPACE, "-s", str(sig)],
            input=raw, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False,
        )
    require(result.returncode == 0, "invalid attestation signature")

def decode_field(text, limit):
    require(isinstance(text, str) and 0 < len(text) <= (limit + 2) // 3 * 4, "oversized/missing input")
    try:
        result = base64.b64decode(text, validate=True)
    except Exception as exc:
        raise VerificationError("invalid base64 input") from exc
    require(0 < len(result) <= limit and base64.b64encode(result).decode("ascii") == text, "noncanonical base64")
    return result

def github(path, token=None, method="GET", payload=None):
    require(path.startswith("/repos/" + REPOSITORY + "/"), "unexpected GitHub path")
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "weft-reviewed-air-status",
               "X-GitHub-Api-Version": "2022-11-28"}
    if token:
        headers["Authorization"] = "Bearer " + token
    body = None
    if payload is not None:
        body = json.dumps(payload, separators=(",", ":"))
        headers["Content-Type"] = "application/json"
    # Fixed hostname; no redirects or token forwarding.
    connection = http.client.HTTPSConnection("api.github.com", timeout=12)
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        require(response.status == (201 if method == "POST" else 200), f"GitHub API returned {response.status}")
        data = response.read(MAX_API_BYTES + 1)
        require(len(data) <= MAX_API_BYTES, "GitHub API response too large")
        return json.loads(data)
    finally:
        connection.close()

def verify_current_source(manifest, api):
    source = manifest["source"]
    head = source["head_sha"]
    pr = source["pr_number"]
    prefix = "/repos/" + REPOSITORY
    commit = api(prefix + "/commits/" + head)
    require(commit.get("sha") == head, "commit no longer resolves exactly")
    if pr is not None:
        pull = api(prefix + "/pulls/" + str(pr))
        require(pull.get("state") == "open", "PR no longer open")
        current_head = pull.get("head") or {}
        base = pull.get("base") or {}
        require((current_head.get("repo") or {}).get("full_name") == REPOSITORY,
                "fork PR must use hosted CI")
        require((base.get("repo") or {}).get("full_name") == REPOSITORY and base.get("ref") == "main",
                "unexpected PR base")
        require(current_head.get("sha") == head and current_head.get("ref") == source["head_ref"] and
                base.get("sha") == source["base_sha"], "PR head or base changed since review")
    else:
        branch = urllib.parse.quote(source["head_ref"], safe="/")
        ref = api(prefix + "/git/ref/heads/" + branch)
        require(ref.get("ref") == "refs/heads/" + source["head_ref"] and
                (ref.get("object") or {}).get("sha") == head, "internal ref moved since review")
    contents = api(prefix + "/contents/.github/workflows/ci.yml?ref=" + head)
    require(contents.get("encoding") == "base64" and isinstance(contents.get("content"), str), "missing CI workflow")
    workflow = base64.b64decode("".join(contents["content"].split()), validate=True)
    require(hashlib.sha256(workflow).hexdigest() == source["ci_workflow_sha256"], "candidate CI workflow differs from reviewed plan")

def reject_replay(manifest, api):
    # Statuses are append-only; serialize the hosted reporter workflow and
    # refuse any signed result older than (or equal to) the latest Authenticated
    # Air context. A replay must never overwrite a newer failure with success.
    sha = manifest["source"]["head_sha"]
    current_time = parse_time(manifest["finished_at"])
    pattern = re.compile(r"[0-9]+/[0-9]+ Air fast profiles; not full CI; finished=([0-9TZ:-]+); run=([0-9a-f-]+)\Z")
    for page in range(1, 4):
        statuses = api("/repos/" + REPOSITORY + "/commits/" + sha + "/statuses?per_page=100&page=" + str(page))
        require(isinstance(statuses, list), "invalid status history")
        for previous in statuses:
            if previous.get("context") != CONTEXT:
                continue
            match = pattern.fullmatch(previous.get("description") or "")
            require(bool(match) and is_hex(match[2], UUID), "unrecognized prior status in reserved Air context")
            require(match[2] != manifest["run_id"], "attestation replay")
            require(parse_time(match[1]) < current_time, "older or duplicate completion time")
            # GitHub orders commit statuses in reverse chronological order.
            return
        if len(statuses) < 100:
            return
    raise VerificationError("bounded status history cannot establish replay safety")

def post_status(manifest, state, passed, api, run_id):
    require(isinstance(run_id, str) and bool(re.fullmatch(r"[0-9]{1,20}", run_id)), "invalid hosted run id")
    target = "https://github.com/" + REPOSITORY + "/actions/runs/" + run_id
    reject_replay(manifest, api)
    description = (f"{passed}/{len(PROFILES)} Air fast profiles; not full CI; "
                   f"finished={manifest['finished_at']}; run={manifest['run_id']}")
    require(len(description) <= 140, "status description too long")
    payload = {"state": state, "context": CONTEXT, "description": description, "target_url": target}
    return api("/repos/" + REPOSITORY + "/statuses/" + manifest["source"]["head_sha"], "POST", payload)

def main():
    require(os.environ.get("GITHUB_REPOSITORY") == REPOSITORY and os.environ.get("GITHUB_REF") == "refs/heads/main" and
            os.environ.get("GITHUB_ACTOR") == OWNER and os.environ.get("GITHUB_TRIGGERING_ACTOR") == OWNER and
            os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "untrusted reporter context")
    raw = decode_field(os.environ.get("AIR_MANIFEST_B64"), MAX_MANIFEST_BYTES)
    signature = decode_field(os.environ.get("AIR_SIGNATURE_B64"), MAX_SIGNATURE_BYTES)
    signers = Path(__file__).with_name("air-trusted-signers")
    verify_signature(raw, signature, signers)
    manifest, state, passed = parse_manifest(raw)
    token = os.environ.get("GH_TOKEN")
    require(bool(token), "missing hosted GitHub status token")
    def api(path, method="GET", payload=None):
        return github(path, token, method, payload)
    verify_current_source(manifest, api)
    post_status(manifest, state, passed, api, os.environ.get("GITHUB_RUN_ID"))
    print(f"Verified {manifest['source']['head_sha']}; {passed}/{len(PROFILES)} Air fast profiles. Supplemental status only.")
    if state != "success":
        raise SystemExit(1)

if __name__ == "__main__":
    try:
        main()
    except VerificationError as exc:
        raise SystemExit(str(exc)) from None

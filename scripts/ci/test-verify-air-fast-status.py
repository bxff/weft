import base64
import copy
import datetime as dt
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("verifier", HERE / "verify-air-fast-status.py")
v = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v)

HEAD = "a" * 40
BASE = "b" * 40
NOW = dt.datetime(2027, 1, 2, 12, 0, tzinfo=dt.timezone.utc)

def fixture():
    return {
        "version": 1, "repository": v.REPOSITORY, "plan": v.PLAN, "scope": v.SCOPE,
        "admission": {"mode": "manual-reviewed-exact-sha", "owner": v.OWNER, "approved_sha": HEAD},
        "source": {"head_sha": HEAD, "tested_sha": HEAD, "head_ref": "codex/reviewed", "pr_number": 671,
                   "base_sha": BASE, "ci_workflow_sha256": v.CI_WORKFLOW_SHA256,
                   "controller_sha256": v.CONTROLLER_SHA256},
        "run_id": "12345678-1234-4123-8123-123456789abc",
        "platform": v.PLATFORM, "toolchains": dict(v.TOOLCHAINS),
        "started_at": "2027-01-02T11:59:30Z", "finished_at": "2027-01-02T11:59:55Z",
        "jobs": [{"profile": p, "exit_code": 0, "duration_ms": 10000,
                  "stages": list(stages), "log_sha256": "c"*64} for p,stages in v.PROFILES.items()],
    }

class ManifestTests(unittest.TestCase):
    def parse(self, value):
        return v.parse_manifest(v.canonical(value), NOW)
    def reject(self, edit):
        value = fixture()
        edit(value)
        with self.assertRaises(v.VerificationError): self.parse(value)
    def test_exact_success(self):
        _, state, passed = self.parse(fixture())
        self.assertEqual((state, passed), ("success", 2))
    def test_nonzero_is_failure(self):
        value = fixture()
        value["jobs"][0].update(exit_code=1, stages=["dependencies"])
        _, state, passed = self.parse(value)
        self.assertEqual((state, passed), ("failure", 1))
    def test_no_skipped_or_missing_stage_success(self):
        self.reject(lambda x: x["jobs"][0]["stages"].pop())
        self.reject(lambda x: x["jobs"][0]["stages"].reverse())
        self.reject(lambda x: x["jobs"].pop())
        self.reject(lambda x: x["jobs"].__setitem__(1, copy.deepcopy(x["jobs"][0])))
    def test_untrusted_repo_sha_scope_or_workflow(self):
        self.reject(lambda x: x.update(repository="someone/weft"))
        self.reject(lambda x: x.update(scope="full-ci"))
        self.reject(lambda x: x["source"].update(tested_sha=BASE))
        self.reject(lambda x: x["source"].update(ci_workflow_sha256="d"*64))
        self.reject(lambda x: x["source"].update(controller_sha256="d"*64))
        self.reject(lambda x: x["admission"].update(approved_sha=BASE))
        self.reject(lambda x: x["source"].update(head_ref="../main"))
        self.reject(lambda x: x["source"].update(pr_number=True))
        self.reject(lambda x: x["source"].update(base_sha=None))
    def test_stale_future_or_impossible_report(self):
        self.reject(lambda x: x.update(finished_at="2027-01-02T13:00:00Z"))
        self.reject(lambda x: x.update(started_at="2027-01-02T10:00:00Z", finished_at="2027-01-02T10:00:25Z"))
        self.reject(lambda x: x["jobs"][0].update(duration_ms=999999))
    def test_canonical_and_no_unknown_or_duplicate_fields(self):
        raw = v.canonical(fixture())
        with self.assertRaises(v.VerificationError): v.parse_manifest(raw+b"\n", NOW)
        with self.assertRaises(v.VerificationError): v.parse_manifest(b'{"version":1,'+raw[1:], NOW)
        self.reject(lambda x: x.update(unknown="injection"))
        self.reject(lambda x: x["jobs"][0].update(log_sha256="\nfalse"))
    def test_base64_strict(self):
        raw = v.canonical(fixture())
        self.assertEqual(v.decode_field(base64.b64encode(raw).decode(), v.MAX_MANIFEST_BYTES), raw)
        for bad in ("", "invalid!", "YQ= ", "YQ", "YQ==\n"):
            with self.assertRaises(v.VerificationError): v.decode_field(bad, 16)

class RemoteTests(unittest.TestCase):
    def setUp(self):
        self.value = fixture()
        self.workflow = b"reviewed workflow bytes"
        self.digest = hashlib.sha256(self.workflow).hexdigest()
        self.value["source"]["ci_workflow_sha256"] = self.digest
        self.pull = {"state": "open", "head": {"sha": HEAD, "ref": "codex/reviewed", "repo": {"full_name": v.REPOSITORY}},
                     "base": {"sha": BASE, "ref": "main", "repo": {"full_name": v.REPOSITORY}}}
        self.seen = []
    def api(self, path):
        self.seen.append(path)
        if path.endswith("/commits/" + HEAD): return {"sha": HEAD}
        if path.endswith("/pulls/671"): return self.pull
        if "/contents/.github/workflows/ci.yml?ref=" in path:
            return {"encoding":"base64", "content":base64.b64encode(self.workflow).decode()}
        if "/git/ref/heads/" in path: return {"ref":"refs/heads/codex/reviewed","object":{"sha":HEAD}}
        raise AssertionError(path)
    def test_same_current_internal_head_base(self):
        v.verify_current_source(self.value, self.api)
        self.assertEqual(len(self.seen), 3)
    def test_fork_stale_head_base_closed_pr_rejected(self):
        for change in (
            lambda p: p["head"]["repo"].update(full_name="fork/weft"),
            lambda p: p["head"].update(sha=BASE),
            lambda p: p["base"].update(sha=HEAD),
            lambda p: p.update(state="closed"),
        ):
            with self.subTest(change=change):
                old = copy.deepcopy(self.pull)
                change(self.pull)
                with self.assertRaises(v.VerificationError): v.verify_current_source(self.value, self.api)
                self.pull = old
    def test_workflow_matches_reviewed_bytes(self):
        self.workflow = b"changed workflow"
        with self.assertRaises(v.VerificationError): v.verify_current_source(self.value, self.api)
    def test_current_internal_commit_ref(self):
        self.value["source"].update(pr_number=None, base_sha=None)
        v.verify_current_source(self.value, self.api)
    def test_status_cannot_change_own_context_or_target(self):
        calls=[]
        def send(*args):
            calls.append(args)
            return [] if len(args)==1 else {}
        v.post_status(self.value, "success", 2, send, "12345")
        path,method,payload=calls[1]
        self.assertEqual(path,"/repos/bxff/weft/statuses/"+HEAD)
        self.assertEqual(method,"POST")
        self.assertEqual(payload["context"],"weft/air-reviewed-fast")
        self.assertIn("not full CI",payload["description"])
        self.assertIn(self.value["run_id"],payload["description"])
        self.assertEqual(payload["target_url"],"https://github.com/bxff/weft/actions/runs/12345")

    def test_replay_and_stale_status_rejected(self):
        def previous():
            return [{"context":v.CONTEXT,"description":"2/2 Air fast profiles; not full CI; finished=2027-01-02T11:59:55Z; run="+self.value["run_id"]}]
        with self.assertRaises(v.VerificationError): v.reject_replay(self.value,lambda path:previous())
        stale=previous()[0]; stale["description"]="2/2 Air fast profiles; not full CI; finished=2027-01-02T11:59:56Z; run=12345678-1234-4123-8123-123456789abd"
        with self.assertRaises(v.VerificationError): v.reject_replay(self.value,lambda path:[stale])
        earlier=previous()[0]; earlier["description"]="2/2 Air fast profiles; not full CI; finished=2027-01-02T11:59:54Z; run=12345678-1234-4123-8123-123456789abd"
        v.reject_replay(self.value,lambda path:[earlier])
        with self.assertRaises(v.VerificationError): v.reject_replay(self.value,lambda path:[{"context":v.CONTEXT,"description":"unrecognized"}])

class SignatureTests(unittest.TestCase):
    def test_ephemeral_synthetic_key_valid_and_tamper_rejected(self):
        # Fixture-only ephemeral key. Never enroll or retain it as a signer.
        with tempfile.TemporaryDirectory(prefix="weft-air-ephemeral-test-") as directory:
            d=Path(directory); key=d/"test-key"; report=d/"manifest"; signers=d/"allowed"
            subprocess.run(["ssh-keygen","-q","-t","ed25519","-N","","-f",str(key)],
                           check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            signers.write_text(v.IDENTITY+" "+key.with_suffix(".pub").read_text())
            raw=v.canonical(fixture()); report.write_bytes(raw)
            subprocess.run(["ssh-keygen","-Y","sign","-f",str(key),"-n",v.NAMESPACE,str(report)],
                           check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            signature=report.with_suffix(".sig").read_bytes()
            v.verify_signature(raw,signature,signers)
            changed=fixture(); changed["jobs"][0]["duration_ms"]=9000
            with self.assertRaises(v.VerificationError): v.verify_signature(v.canonical(changed),signature,signers)
            with self.assertRaises(v.VerificationError): v.verify_signature(raw,signature,d/"missing")
            signers.write_text("wrong-identity "+key.with_suffix(".pub").read_text())
            with self.assertRaises(v.VerificationError): v.verify_signature(raw,signature,signers)

if __name__=="__main__":
    unittest.main()

import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("controller", HERE / "run-reviewed-air-fast.py")
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)

SHA = "a" * 40

class ControllerLogTests(unittest.TestCase):
    def fixture(self, profile, code=0, stages=None):
        stages = list(c.policy.PROFILES[profile]) if stages is None else stages
        rows = [c.EXPECTED_IDENT + "(fixture only)", "platform Darwin/arm64"]
        for stage in stages:
            rows += ["STEP_START "+stage, "STEP_PASS "+stage]
        if code:
            rows += ["STEP_START "+c.policy.PROFILES[profile][len(stages)]]
        else:
            rows += ["JOB_PASS"]
        rows += [f"JOB_RESULT profile={profile} commit={SHA} exit={code} elapsed_seconds=1 log=/private/test-only"]
        return "\n".join(rows)+"\n"

    def parsed(self, text, profile, code):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)/"synthetic.log"
            path.write_text(text)
            return c.inspect_profile_log(path,profile,SHA,code)

    def test_success_preserves_exact_actual_process_footer_contract(self):
        for profile, stages in c.policy.PROFILES.items():
            self.assertEqual(self.parsed(self.fixture(profile),profile,0),stages)

    def test_nonzero_with_completed_stage_prefix(self):
        self.assertEqual(self.parsed(self.fixture("web-and-cloud",1,["dependencies"]),"web-and-cloud",1),["dependencies"])

    def test_zero_exit_cannot_claim_incomplete_or_reordered_stages(self):
        self.assertRaises(c.policy.VerificationError,self.parsed,self.fixture("web-and-cloud",0,["dependencies"]),"web-and-cloud",0)
        self.assertRaises(c.policy.VerificationError,self.parsed,self.fixture("web-and-cloud").replace("STEP_PASS dependencies","STEP_PASS forged"),"web-and-cloud",0)

    def test_footer_sha_or_code_mismatch_rejected(self):
        text=self.fixture("tablet-tools")
        for changed in (text.replace(SHA,"b"*40),text.replace("exit=0","exit=1"),text+"JOB_PASS\n"):
            self.assertRaises(c.policy.VerificationError,self.parsed,changed,"tablet-tools",0)

    def test_resource_or_unverified_toolchain_cannot_claim_success(self):
        text=self.fixture("tablet-tools")
        for changed in (text+"WARNING Aurral health check failed\n",text.replace("rustc 1.101.0","rustc 9.0.0"),text.replace("platform Darwin/arm64","platform Linux/arm64")):
            self.assertRaises(c.policy.VerificationError,self.parsed,changed,"tablet-tools",0)

class AdmissionTests(unittest.TestCase):
    def test_pinned_wrapper_and_lock_roots_cannot_be_overridden_or_redirected(self):
        with tempfile.TemporaryDirectory() as temp:
            outer=Path(temp).resolve()
            base=outer/"controller"
            lock=outer/"lock"
            base.mkdir(mode=0o700)
            lock.mkdir(mode=0o700)
            c.validate_installation_paths(base,lock,base,lock)
            alternate=outer/"different"
            alternate.mkdir(mode=0o700)
            with self.assertRaises(c.policy.VerificationError):
                c.validate_installation_paths(alternate,lock,base,lock)
            with self.assertRaises(c.policy.VerificationError):
                c.validate_installation_paths(base,alternate,base,lock)
            link=outer/"redirect"
            link.symlink_to(base,target_is_directory=True)
            with self.assertRaises(c.policy.VerificationError):
                c.validate_installation_paths(link,lock,link,lock)
            lock.chmod(0o755)
            with self.assertRaises(c.policy.VerificationError):
                c.validate_installation_paths(base,lock,base,lock)

    def test_dotenv_rejected_by_name_without_reading_content(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            (root/".env.example").write_text("public sample")
            with patch.object(c,"git",return_value=b""):
                c.reject_local_configuration(root)
                app=root/"apps"/"web"
                app.mkdir(parents=True)
                (app/".env.local").write_text("not read")
                with self.assertRaises(c.policy.VerificationError):
                    c.reject_local_configuration(root)
                (app/".env.local").unlink()
                generated=root/"node_modules"
                generated.mkdir()
                (generated/".env").write_text("not read")
                with self.assertRaises(c.policy.VerificationError):
                    c.reject_local_configuration(root)

    def test_workspace_scan_error_fails_closed(self):
        def failed_walk(*args, **kwargs):
            kwargs["onerror"](PermissionError())
            return []
        with tempfile.TemporaryDirectory() as temp:
            with patch.object(c.os,"walk",side_effect=failed_walk):
                with self.assertRaises(c.policy.VerificationError):
                    c.reject_local_configuration(Path(temp).resolve())

    def test_unexpected_untracked_source_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            with patch.object(c,"git",return_value=b"unexpected.ts\0"):
                with self.assertRaises(c.policy.VerificationError):
                    c.reject_local_configuration(Path(temp).resolve())

    def test_exact_ignored_roots_and_files_only(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve()
            (root/"node_modules").mkdir()
            generated=root/"apps/cloud"
            generated.mkdir(parents=True)
            (generated/"tsconfig.tsbuildinfo").write_text("fixture output")
            with patch.object(c,"git",side_effect=[b"",b"node_modules/\0apps/cloud/tsconfig.tsbuildinfo\0"]):
                c.reject_local_configuration(root)
            with patch.object(c,"git",side_effect=[b"",b"apps/cloud/weft.db\0"]):
                with self.assertRaises(c.policy.VerificationError): c.reject_local_configuration(root)

    def test_internal_link_allowed_but_broken_or_escape_rejected_even_in_generated_root(self):
        with tempfile.TemporaryDirectory() as temp:
            outer=Path(temp).resolve()
            root=outer/"workspace"
            root.mkdir()
            target=outer/"outside"
            target.write_text("outside fixture")
            generated=root/"node_modules"
            generated.mkdir()
            inside=root/"source"
            inside.write_text("inside fixture")
            link=generated/"link"
            link.symlink_to(inside)
            with patch.object(c,"git",side_effect=[b"",b"node_modules/\0"]):
                c.reject_local_configuration(root)
            for bad in (target,outer/"missing"):
                link.unlink()
                link.symlink_to(bad)
                with patch.object(c,"git",return_value=b""):
                    with self.assertRaises(c.policy.VerificationError): c.reject_local_configuration(root)

    def test_generated_root_cannot_be_redirected_by_symlink(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve()
            inside=root/"inside"
            inside.mkdir()
            (root/"node_modules").symlink_to(inside,target_is_directory=True)
            with patch.object(c,"git",side_effect=[b"",b"node_modules/\0"]):
                with self.assertRaises(c.policy.VerificationError): c.reject_local_configuration(root)

    def test_explicit_current_pr_base_required(self):
        def api(path): return {"base":{"sha":"b"*40}}
        with patch.object(c.policy,"github",api):
            with self.assertRaises(c.policy.VerificationError):
                c.remote_binding(SHA,"codex/reviewed",671,None)
            with self.assertRaises(c.policy.VerificationError):
                c.remote_binding(SHA,"codex/reviewed",671,"c"*40)
        with self.assertRaises(c.policy.VerificationError):
            c.remote_binding(SHA,"main",None,"b"*40)

    def test_unreviewed_sha_rejected_without_execution_or_network(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"trusted-commits.txt"
            path.write_text("b"*40+"\n")
            path.chmod(0o600)
            with patch.object(c,"ALLOWLIST",path), patch.object(c,"validate_installation_paths"):
                with self.assertRaises(c.policy.VerificationError):
                    c.validate_local_admission(SHA)

    def test_owner_allowlist_permission_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"trusted-commits.txt"
            path.write_text(SHA+"\n")
            path.chmod(0o644)
            with patch.object(c,"ALLOWLIST",path):
                with self.assertRaises(c.policy.VerificationError):
                    c.validate_local_admission(SHA)

if __name__=="__main__": unittest.main()

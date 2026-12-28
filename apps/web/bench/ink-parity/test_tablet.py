"""Offline checks for the manual import builder. Run after device/revisions/build.sh."""
import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
TESTS = ROOT / "librm_lines/tests"


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.folder = Path(scratch.name)
        self.target = self.folder / "test.rmdoc"

    def build(self, *args, **kwargs):
        return subprocess.run([sys.executable, ROOT / "tablet.py", *args, self.target],
                              capture_output=True, text=True, **kwargs)

    def reject(self, reason, **options):
        result = self.build("--generated", self.folder, **options)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(reason, result.stderr)
        self.assertFalse(result.stdout)
        self.assertFalse(self.target.exists())

    def check_archive(self, root, order, attachments=None):
        with ZipFile(self.target) as archive:
            doc, = [Path(p).stem for p in archive.namelist() if p.endswith(".content")]
            content = json.loads(archive.read(doc + ".content"))
            pages = content["cPages"]["pages"]
            self.assertEqual(len(pages), content["pageCount"])
            self.assertEqual(len(pages), len(order))
            expected = [doc + ".metadata", doc + ".content"]
            for page, file in zip(pages, order):
                key = doc + "/" + page["id"]
                self.assertEqual(archive.read(key + ".rm"), (root / file).read_bytes())
                expected.append(key + ".rm")
                for name, data in (attachments or {}).get(file, {}).items():
                    self.assertEqual(archive.read(key + "/" + name), data)
                    expected.append(key + "/" + name)
            self.assertCountEqual(archive.namelist(), expected)

    def test_text_pairs(self):
        source = TESTS / json.loads((ROOT / "examples.json").read_text())[0]["file"]
        order = ["2.rm", "2-reopened.rm", "10.rm", "10-reopened.rm"]
        for name in order[:3]:
            (self.folder / name).write_bytes(source.read_bytes())
        missing = self.build("--histories", self.folder)
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn("direct and a reopened", missing.stderr)
        self.assertFalse(self.target.exists())
        (self.folder / order[3]).write_bytes(source.read_bytes())
        result = self.build("--histories", self.folder, check=True)
        self.assertEqual(result.stdout.splitlines(), [f"{i}\t{name}" for i, name in enumerate(order, 1)])
        self.check_archive(self.folder, order)

    def test_upstream(self):
        result = self.build(check=True)
        first = list(dict.fromkeys(row["file"] for row in json.loads((ROOT / "examples.json").read_text())))
        old = first + sorted({str(p.relative_to(TESTS)) for p in TESTS.rglob("*.rm")} - set(first))
        excluded = {"files/" + name + ".rm" for name in ("Capture tool", "Test Images", "Test Images_2", "Test Images_3")}
        order = [name for name in old if name not in excluded]
        self.assertEqual(len(order), 101)
        self.assertEqual(result.stdout.splitlines(), [f"{i}\t{name}" for i, name in enumerate(order, 1)])
        self.assertEqual(result.stderr.count(".png"), 5)
        for name in excluded:
            self.assertIn(name, result.stderr)
        measured = {row["file"] for row in json.loads((ROOT / "paper-pro/captures.json").read_text())}
        self.assertEqual(len(measured), 57)
        self.assertTrue(measured.issubset(order))
        self.check_archive(TESTS, order)

    def test_generated(self):
        # Bind two real test images to fresh names in a disposable scene.
        data = (TESTS / "files/Test Images.rm").read_bytes()
        images = self.folder / "images"
        images.mkdir()
        originals = {}
        for old, stem in [("158e36bb-f9f3-4722-b4d3-b26b7637eb49", "lines_icon"),
                          ("9324241f-7a5d-42ba-8c77-628a66612f76", "rainbow")]:
            name = stem.ljust(36, "_") + ".png"
            data = data.replace((old + ".png").encode(), name.encode())
            originals[name] = (TESTS / "images" / (stem + ".png")).read_bytes()
            (images / name).write_bytes(originals[name])
        (self.folder / "001.rm").write_bytes(data)
        name, body = next(iter(originals.items()))
        native = self.folder / "001"
        native.mkdir()
        (native / name).write_bytes(body)
        self.reject("ambiguous")
        (images / name).unlink()
        (native / name).unlink()
        self.reject("missing " + name)
        (native / name).write_bytes(body[:-5])
        self.reject("invalid image")
        (native / name).write_bytes(body)
        self.build("--generated", self.folder, check=True)
        self.check_archive(self.folder, ["001.rm"], {"001.rm": originals})

    def test_generated_order(self):
        order = ["1.rm", "2.rm", "10.rm"]
        for i, name in enumerate(order, 1):
            (self.folder / name).write_bytes((TESTS / f"files/{i:03d} Test methods.rm").read_bytes())
        result = self.build("--generated", self.folder, check=True)
        self.assertEqual(result.stdout.splitlines(), [f"{i}\t{name}" for i, name in enumerate(order, 1)])
        self.check_archive(self.folder, order)
        before = self.target.read_bytes()
        self.assertNotEqual(self.build("--generated", self.folder).returncode, 0)
        self.assertEqual(self.target.read_bytes(), before)

    def test_bad_input_writes_nothing(self):
        path = self.folder / "001.rm"
        data = (TESTS / "files/Test Images.rm").read_bytes()
        path.write_bytes(data)
        self.reject("missing")
        self.reject("Bun", env={"PATH": ""})
        path.write_bytes(data.replace(b".png", b".txt"))
        self.reject("invalid image filename")
        path.write_bytes(data[:-5])
        self.reject("Invalid image reference")
        (self.folder / "1.rm").write_bytes(data)
        self.reject("Duplicate generated page number")


if __name__ == "__main__":
    unittest.main()

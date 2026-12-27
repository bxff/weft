import json
import subprocess
import sys
import tempfile
import unittest
from io import BytesIO
from pathlib import Path

from pypdf import PdfReader
from tabs import MAX_BYTES, decode
from workbook import render

EXAMPLE = Path(__file__).with_name("meeting.json")


class WorkbookTests(unittest.TestCase):
    def test_only_the_declared_language(self):
        data = EXAMPLE.read_bytes()
        book = json.loads(data)
        first, *rest = book["tabs"]
        invalid = [
            {},
            [],
            {"tabs": rest, "title": "Old format"},
            {**book, "format": "weft.tabs/2"},
            {**book, "onTap": "run"},
            {**book, "tabs": [first]},
            {**book, "tabs": rest * 2},
            {**book, "title": True},
            {**book, "title": "x" * 25},
        ]
        for change in (
            {"label": "notes"},
            {"label": " Notes"},
            {"label": "X" * 13},
            {"label": None},
            {"prompt": ""},
            {"prompt": "A\nB"},
            {"prompt": "a" * 53},
            {"paper": "script"},
            {"open": "other"},
            {"prompt": "https://example.org"},
            {"label": "a\u202eb"},
        ):
            invalid.append({**book, "tabs": [{**first, **change}, *rest]})
        for raw in [
            *(json.dumps(value).encode() for value in invalid),
            data.replace(b'"label": "Agenda"', b'"label": "No", "label": "Agenda"'),
            data + b" " * MAX_BYTES,
            data + b"{}",
            b"\xff",
            data[:-4],
            b"[" * 2000 + b"]" * 2000,
        ]:
            with self.subTest(raw=raw[:80]), self.assertRaises(ValueError):
                decode(raw)

    def test_every_visible_jump_is_internal_and_matches_its_rectangle(self):
        book = json.loads(EXAMPLE.read_bytes())
        for count in (2, 3, 4):
            data = json.dumps({**book, "tabs": book["tabs"][:count]}).encode()
            pdf = PdfReader(BytesIO(render(data)), strict=True)
            self.assertEqual(len(pdf.pages), count)
            self.assertFalse({"/OpenAction", "/AA", "/Names", "/AcroForm"} & pdf.root_object.keys())
            pages = [page.indirect_reference.idnum for page in pdf.pages]
            for i, page in enumerate(pdf.pages):
                self.assertIn(book["tabs"][i]["prompt"], page.extract_text())
                self.assertNotIn("/AA", page)
                self.assertEqual(len(page["/Annots"]), count - 1)
                targets = set()
                for reference in page["/Annots"]:
                    link = reference.get_object()
                    self.assertEqual(link["/Subtype"], "/Link")
                    self.assertFalse({"/A", "/AA"} & link.keys())
                    dest, fit = link["/Dest"]
                    self.assertEqual(fit, "/Fit")
                    target = pages.index(dest.idnum)
                    targets.add(target)
                    width = {2: 234, 3: 148, 4: 105}[count]
                    x = 54 + (width + 24) * target
                    self.assertEqual(list(link["/Rect"]), [x, 680, x + width, 722])
                self.assertEqual(targets, set(range(count)) - {i})

    def test_cli_never_overwrites_a_workbook(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "notes.pdf"
            path.write_bytes(b"existing notes")
            result = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(EXAMPLE.with_name("workbook.py")),
                    str(EXAMPLE),
                    str(path),
                ],
                check=False,
                capture_output=True,
                timeout=20,
            )
            self.assertIn(b"FileExistsError", result.stderr)
            self.assertEqual(path.read_bytes(), b"existing notes")

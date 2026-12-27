import json
import os
import subprocess
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import controls
import manager

LAB = Path(__file__).parent


def pack(name, *buttons):
    return subprocess.check_output(
        [sys.executable, "-B", str(LAB / "manager.py"), "pack", str(LAB / name), *buttons],
        cwd=LAB,
    )


class PackageTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.bookmark = pack("bookmark.wat", "Pin here=pin", "Return=jump")
        cls.review = pack("review.wat", "Back five=jump", "Forward five=jump")

    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.reader = controls.Reader(controls.BOOK, tuple(range(12)))

    def enable(self, slot, data):
        manager.change(self.root, slot, data, manager.digest(data))

    async def mount(self, build=controls.A):
        ui = controls.Controls(self.reader, self.root, lambda: manager.discover(self.root))
        await ui.mount(self.reader.observe(replace(controls.OFFER, build=build)))
        return ui

    async def test_exact_review_update_rollback_and_disable(self):
        self.enable(1, self.bookmark)
        self.enable(2, self.review)
        ui = await self.mount()
        pin, back, _, forward = ui.buttons
        self.assertEqual(await ui.press(pin), "ok")
        self.assertEqual(await ui.press(forward), "ok")
        self.assertEqual(self.reader.page, 5)
        self.assertEqual(await ui.press(back), "ok")
        self.assertEqual(self.reader.page, 0)
        update = (
            self.review.replace(b"Forward five", b"Next three")
            .replace(b"Back five", b"Back three")
            .replace(b"const 5", b"const 3")
        )
        with self.assertRaises(ValueError):
            manager.change(self.root, 2, update, manager.digest(self.review))
        with patch.object(os, "replace", side_effect=OSError), self.assertRaises(OSError):
            self.enable(2, update)
        self.assertEqual(manager.installed(self.root, 2), manager.unpack(self.review))
        self.enable(2, update)
        self.assertFalse((await self.mount(replace(controls.A, os_image="changed"))).buttons)
        self.assertIsNone(ui.press(forward))
        for build in (controls.B, controls.A):
            self.reader.navigate(0)
            ui = await self.mount(build)
            self.assertEqual(ui.buttons[-1].label, "Next three")
            self.assertEqual(await ui.press(ui.buttons[-1]), "ok")
            self.assertEqual(self.reader.page, 3)
        self.reader.revoke()
        manager.change(self.root, 2)
        self.assertFalse(ui.buttons)
        self.assertEqual(len((await self.mount()).buttons), 2)
        with self.assertRaises(ValueError):
            self.enable(2, self.bookmark)

    async def test_distinct_programs_cannot_claim_the_same_label(self):
        self.enable(1, self.bookmark)
        other = self.review.replace(b"Back five", b"PIN here")
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.enable(2, other)
        self.assertEqual(len((await self.mount()).buttons), 2)
        # Even a pair of individually valid receipts may be ambiguous together.
        manager.path_for(self.root, 2).write_bytes(manager.receipt(2, other))
        self.assertFalse((await self.mount()).buttons)
        manager.change(self.root, 2)
        self.assertEqual(len((await self.mount()).buttons), 2)

    async def test_no_new_authority_from_a_receipt_or_program_change(self):
        self.enable(1, self.bookmark)
        path = manager.path_for(self.root, 1)
        receipt = path.read_bytes()
        for invalid in (
            receipt.replace(b"sim-review/1", b"sim-review/2"),
            receipt.replace(b"sim-manual/v1", b"another-book"),
            receipt.replace(b"pin", b"jump"),
            receipt.replace(b"i32", b"i64"),
            b"broken",
            b"x" * 10000,
        ):
            path.write_bytes(invalid)
            self.assertFalse((await self.mount()).buttons)
            with self.assertRaises(ValueError):
                self.enable(1, self.bookmark)
        path.unlink()
        target = self.root / "outside-slot"
        target.write_bytes(receipt)
        path.symlink_to(target)
        self.assertFalse((await self.mount()).buttons)
        with self.assertRaises(OSError):
            manager.change(self.root, 1)
        self.assertEqual(target.read_bytes(), receipt)
        path.unlink()
        path.write_bytes(receipt)
        manager.path_for(self.root, 2).write_bytes(receipt)
        self.assertEqual(manager.discover(self.root), [manager.unpack(self.bookmark)])
        self.root.chmod(0o755)
        self.assertFalse((await self.mount()).buttons)

    async def test_quarantine_survives_reenable_and_sibling_still_works(self):
        bad = json.loads(self.review)
        bad["wat"] = "(module)"
        data = json.dumps(bad).encode()
        self.enable(1, self.bookmark)
        self.enable(2, data)
        ui = await self.mount()
        self.assertEqual(await ui.press(ui.buttons[-1]), "host failure")
        manager.change(self.root, 2)
        self.enable(2, data)
        ui = await self.mount()
        self.assertEqual([b.label for b in ui.buttons], ["Pin here", "Return"])
        self.assertEqual(await ui.press(ui.buttons[0]), "ok")
        self.enable(2, self.review)
        self.assertEqual(len((await self.mount()).buttons), 4)

    def test_deny_unrecognized_metadata_permissions_and_paths(self):
        for data in (
            b"{}",
            b"[",
            b"[" * 2000,
            b"x" * 8193,
            self.review.replace(b'"api":', b'"api":"old","api":'),
            self.review.replace(b'"api":', b'"shell":"unavailable","api":'),
            self.review.replace(b"buttons/1", b"buttons/2"),
            self.review.replace(b"jump", b"write"),
            self.review.replace(b"Back five", b"Forward five"),
            self.review.replace(b"Back five", b"../../file"),
            self.review.replace(b'"wat":', b'"wat": null,"source":'),
        ):
            with self.subTest(data=data[:40]), self.assertRaises(ValueError):
                self.enable(1, data)
        for slot in (-1, 0, 3, "../escape", True):
            with self.assertRaises(ValueError):
                self.enable(slot, self.review)
        self.assertFalse(list(self.root.iterdir()))

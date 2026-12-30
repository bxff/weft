import asyncio
import hashlib
import importlib.util
import io
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import controls as ui
from simulator import A, B, Reader

PACKAGES = ui.examples()


def program(body):
    data = body.encode()
    return replace(ui.BOOKMARK, digest=hashlib.sha256(data).hexdigest()), data


def guest(expr):
    return program(f'(module (func (export "press") (param i32 i32 i32 i32) (result i32) {expr}))')


class ControlTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.assertIsNotNone(importlib.util.find_spec("wasmtime"), "Install the lab requirements")
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.state = Path(root.name)
        self.now = 0
        self.reader = Reader(ui.BOOK, tuple(range(12)), clock=lambda: self.now)
        self.shelf = ui.Controls(self.reader, self.state)

    async def mount(self, packages=PACKAGES, offer=ui.OFFER):
        await self.shelf.mount(self.reader.observe(offer), packages)
        return self.shelf.buttons

    async def test_optional_files_can_be_missing_or_changed_on_start(self):
        folder = self.state / "packages"
        folder.mkdir()
        output = io.StringIO()
        with patch.object(ui, "__file__", str(folder / "controls.py")), redirect_stdout(output):
            await ui.demo(self.state)
            (folder / "review.wat").write_bytes(PACKAGES[1][1])
            await ui.demo(self.state)
            (folder / "bookmark.wat").write_bytes(PACKAGES[0][1] + b" ")
            await ui.demo(self.state)
            buttons = await self.mount(None)
            self.assertEqual([b.label for b in buttons], ["Back five", "Forward five"])
        self.assertEqual(output.getvalue().count("Stock ink"), 3)
        self.assertEqual(output.getvalue().count("Forward five ok"), 6)
        self.assertNotIn("Pin here", output.getvalue())

    async def test_failure_on_first_press_cannot_break_the_demo(self):
        actual, output = ui.run_host, io.StringIO()

        def first_pin_fails(message, *args):
            if message[16:] == PACKAGES[0][1]:
                raise ValueError("worker lost")
            return actual(message, *args)

        with patch.object(ui, "run_host", first_pin_fails), redirect_stdout(output):
            await ui.demo(self.state)
        self.assertIn("host failure", output.getvalue())
        self.assertIn("Stock ink", output.getvalue())
        self.assertNotIn("Return ", output.getvalue())
        self.assertEqual(output.getvalue().count("Forward five ok"), 3)

    async def test_slow_optional_storage_cannot_block_ink_or_reactivate_after_lock(self):
        entered, release = threading.Event(), threading.Event()

        def hold():
            entered.set()
            if not release.wait(5):
                raise TimeoutError
            return PACKAGES

        with patch.object(ui, "examples", hold):
            task = asyncio.create_task(self.mount(None))
            try:
                self.assertTrue(await asyncio.to_thread(entered.wait, 3))
                self.reader.draw("ink")
                self.reader.turn()
                self.reader.revoke()
            finally:
                release.set()
            self.assertEqual(await task, ())
            self.assertEqual(self.reader.ink, [(0, "ink")])

    async def test_same_programs_on_two_builds_and_rollback(self):
        for build in (A, B, A):
            self.reader.navigate(2)
            pin, back, previous, forward = await self.mount(offer=replace(ui.OFFER, build=build))
            self.assertEqual(await self.shelf.press(back), "no pin")
            self.assertEqual(await self.shelf.press(pin), "ok")
            self.assertEqual(await self.shelf.press(forward), "ok")
            self.assertEqual(self.reader.page, 7)
            await self.shelf.press(forward)
            self.assertEqual(self.reader.page, 11)
            await self.shelf.press(back)
            self.assertEqual(self.reader.page, 2)
            await self.shelf.press(previous)
            self.assertEqual(self.reader.page, 0)
            self.reader.draw("ok")
            self.assertEqual(
                await self.mount(offer=replace(ui.OFFER, build=replace(A, ui_build="?"))), ()
            )
            self.assertIsNone(self.shelf.press(pin))
        self.assertEqual(self.reader.ink, [(0, "ok")] * 3)
        self.assertEqual(list(self.state.iterdir()), [])

    async def test_qualified_owner_and_exact_approvals_only(self):
        grant, code = PACKAGES[0]
        with patch.object(ui, "run_host") as launch:
            for item in [
                None,
                (None, code),
                (grant, code + b" "),
                (replace(grant, document="other"), code),
                (replace(grant, buttons=(("One", "pin"), ("Two", "shell"))), code),
                (replace(grant, buttons=(("One", "pin"), ("One", "jump"))), code),
                program("x" * 4097),
            ]:
                self.assertEqual(await self.mount([item]), ())
            self.assertEqual(await self.mount([PACKAGES[0]] * 2), ())
            for offer in [
                None,
                replace(ui.OFFER, protocol="sim-buttons/2"),
                replace(ui.OFFER, unlocked=False),
                replace(ui.OFFER, capabilities=frozenset({"pin", "jump"})),
            ]:
                self.assertEqual(await self.mount(offer=offer), ())
            reduced = replace(ui.OFFER, capabilities=frozenset({"position", "jump"}))
            self.assertEqual(
                [b.label for b in await self.mount(offer=reduced)], ["Back five", "Forward five"]
            )
            self.now = 60
            self.assertEqual(self.shelf.buttons, ())
            launch.assert_not_called()

    async def test_guest_faults_quarantine_only_that_digest_and_build(self):
        for bad in [
            guest("unreachable"),
            guest("(loop br 0) unreachable"),
            guest("i32.const -1"),
            guest("i32.const 13"),
            guest("i32.const 2"),
            program("malformed"),
            program(
                '(module (table 1 funcref) (func (export "press") (param i32 i32 i32 i32) (result i32) i32.const 1))'
            ),
            program(
                '(module (func $loop (loop br 0)) (start $loop) (func (export "press") (param i32 i32 i32 i32) (result i32) i32.const 1))'
            ),
            program(
                '(module (import "env" "log" (func)) (func (export "press") (param i32 i32 i32 i32) (result i32) i32.const 1))'
            ),
            program(
                '(module (memory 1) (func (export "press") (param i32 i32 i32 i32) (result i32) i32.const 1))'
            ),
            program('(module (func (export "press") (result i32) i32.const 1))'),
        ]:
            with self.subTest(code=bad[1][:65]):
                packages = [bad, PACKAGES[1]]
                pin, _, _, forward = await self.mount(packages)
                self.assertEqual(await self.shelf.press(pin), "host failure")
                self.assertEqual(self.reader.page, 0)
                self.assertEqual(len(self.shelf.buttons), 2)
                self.assertIn(forward, self.shelf.buttons)
                self.assertIsNone(self.shelf.press(pin))
                self.assertEqual(len(await self.mount(packages, replace(ui.OFFER, build=B))), 4)
                self.assertEqual(len(await self.mount(packages)), 2)
        self.assertEqual(await self.shelf.press(self.shelf.buttons[-1]), "ok")
        self.assertEqual(self.reader.page, 5)

    async def test_revocation_and_page_changes_before_and_during_press(self):
        for transition in ("turn", "ink", "lock", "expire", "session", "withdraw", "rollback"):
            entered, release = threading.Event(), threading.Event()

            def wait(*_, entered=entered, release=release):
                entered.set()
                if not release.wait(10):
                    raise TimeoutError
                return 11

            *_, forward = await self.mount()
            with patch.object(ui, "run_host", wait):
                task = self.shelf.press(forward)
                try:
                    self.assertTrue(await asyncio.to_thread(entered.wait, 10))
                    if transition == "turn":
                        self.reader.turn()
                        self.reader.navigate(0)
                    elif transition == "ink":
                        self.reader.draw("in progress")
                    elif transition == "lock":
                        self.reader.revoke()
                    elif transition == "withdraw":
                        await self.mount(
                            offer=replace(ui.OFFER, capabilities=frozenset({"position"}))
                        )
                        self.assertEqual(self.shelf.buttons, ())
                    elif transition == "rollback":
                        await self.mount(offer=replace(ui.OFFER, build=B))
                        await self.mount()
                    elif transition == "expire":
                        self.now += 60
                    else:
                        await self.mount()
                finally:
                    release.set()
                self.assertEqual(await task, "stale")
                self.assertEqual(self.reader.page, 0)
        *_, forward = await self.mount()
        task = self.shelf.press(forward)
        self.reader.turn()
        with patch.object(ui, "run_host") as launch:
            self.assertEqual(await task, "stale")
            launch.assert_not_called()

    async def test_crash_bad_frame_and_missing_storage(self):
        for reply in ["import os; os._exit(17)", "print('true')", "print('0 1')"]:
            with tempfile.TemporaryDirectory() as root:
                self.shelf = ui.Controls(self.reader, Path(root))
                with patch.object(ui, "GUEST", (sys.executable, "-I", "-c", reply)):
                    *_, button = await self.mount()
                    self.assertEqual(await self.shelf.press(button), "host failure")
                    self.assertEqual(len(await self.mount()), 2)
        self.shelf = ui.Controls(self.reader, self.state / "absent")
        self.assertEqual(await self.mount(), ())
        self.reader.turn()
        self.reader.draw(1)
        self.assertEqual(self.reader.ink, [(1, 1)])

    async def test_stalled_addon_does_not_own_the_reader_or_other_controls(self):
        pin, _, _, forward = await self.mount()
        ready = self.state / "started"
        host = (
            sys.executable,
            "-I",
            "-c",
            "import sys,time; open(sys.argv[1],'x').close(); time.sleep(30)",
            str(ready),
        )
        with patch.object(ui, "GUEST", host):
            stalled = self.shelf.press(pin, timeout=2)
            self.assertIsNone(self.shelf.press(pin))
            for _ in range(120):
                if ready.exists():
                    break
                await asyncio.sleep(0.01)
            self.assertTrue(ready.exists())
        for i in range(36):
            self.reader.draw(i)
            self.reader.turn()
        self.assertEqual(self.reader.ink, [(i % 12, i) for i in range(36)])
        self.assertFalse(stalled.done())
        self.assertEqual(await self.shelf.press(forward), "ok")
        self.assertEqual(self.reader.page, 5)
        self.assertEqual(await stalled, "host timeout")
        self.assertEqual(len(self.shelf.buttons), 2)
        self.assertEqual(len(await self.mount()), 2)

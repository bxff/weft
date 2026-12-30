import asyncio
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import simulator as sim

DATA = Path(__file__).with_name("meeting.json").read_bytes()
GRANT = sim.MEETING
OFFER = sim.Offer(sim.A, "sim-reader/1", sim.SUPPORTED, True)
BOOK = "sim-meeting/revision-1"
SECTIONS = ("Notes", "Actions", "Agenda", "Decisions")


def observe(bridge, offer=OFFER, data=DATA, grant=GRANT, timeout=3):
    ticket = bridge.reader.observe(offer)
    return bridge.activate(ticket, data, grant, timeout)


def faulty_host(program, *args):
    return patch.object(sim, "HOST", (sys.executable, "-I", "-S", "-c", program, *args))


class SimulationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.state = Path(root.name)
        self.now = 0
        self.reader = sim.Reader(BOOK, SECTIONS, clock=lambda: self.now)
        self.bridge = sim.Bridge(self.reader, self.state)

    async def test_upgrade_rollback_and_input_ownership(self):
        for build in (sim.A, sim.B, sim.A):
            offered = replace(OFFER, build=build, capabilities=sim.SUPPORTED | {"future/2"})
            self.assertEqual(await observe(self.bridge, offered), "active")
            panel = self.reader.panel
            self.assertEqual(panel.labels, ("Agenda", "Notes", "Decisions", "Actions"))
            for label in panel.labels:
                self.assertTrue(self.reader.tap(panel, label))
                self.assertEqual(self.reader.page, SECTIONS.index(label))
                self.assertEqual(self.reader.selected, label)
            self.assertFalse(self.reader.tap(panel, "Another book"))
            self.assertFalse(sim.Reader(BOOK, SECTIONS).tap(panel, "Notes"))
            self.assertEqual(await observe(self.bridge, None), "unavailable")
            self.assertFalse(self.reader.tap(panel, "Notes"))
            self.reader.draw("ink")
            self.reader.turn()
        self.assertEqual(self.reader.ink, [(1, "ink")] * 3)
        self.assertEqual(list(self.state.iterdir()), [])

    async def test_decline_before_start_and_recover_on_a_new_offer(self):
        changes = [
            replace(OFFER, build=replace(sim.A, **{field: "drift"}))
            for field in ("product", "software", "os_image", "ui_build")
        ]
        changes.extend(
            [
                replace(OFFER, protocol="sim-reader/2"),
                replace(OFFER, unlocked=False),
                replace(OFFER, capabilities=None),
                replace(OFFER, capabilities=frozenset({True})),
                *(replace(OFFER, capabilities=sim.SUPPORTED - {cap}) for cap in sim.REQUIRED),
            ]
        )
        for offer, data, grant in [
            *((change, DATA, GRANT) for change in changes),
            (OFFER, DATA, None),
            (OFFER, DATA, replace(GRANT, document_revision="another-book")),
            (OFFER, DATA + b" ", GRANT),
            (OFFER, DATA, replace(GRANT, labels=("Agenda", "agenda"))),
            (OFFER, DATA, replace(GRANT, labels=None)),
            (OFFER, DATA, replace(GRANT, capabilities=frozenset())),
            (OFFER, DATA, replace(GRANT, capabilities=None)),
            (
                OFFER,
                DATA * 20,
                replace(GRANT, package_sha256=hashlib.sha256(DATA * 20).hexdigest()),
            ),
        ]:
            with self.subTest(offer=offer, grant=grant), patch.object(sim, "attempt") as launch:
                await observe(self.bridge, offer, data, grant)
                self.assertIsNone(self.reader.panel)
                launch.assert_not_called()
        self.assertEqual(await observe(self.bridge), "active")

    async def test_real_offer_supersedes_live_taps_even_on_failure(self):
        for change in [replace(OFFER, unlocked=False), replace(OFFER, protocol="sim-reader/2")]:
            self.assertEqual(await observe(self.bridge), "active")
            old = self.reader.panel
            await observe(self.bridge, change)
            self.assertIsNone(self.reader.panel)
            self.assertFalse(self.reader.tap(old, "Actions"))
        self.assertEqual(await observe(self.bridge), "active")
        self.assertEqual(await observe(self.bridge, grant=None), "not approved")
        self.assertIsNone(self.reader.panel)

    async def test_lock_revokes_before_a_queued_activation_gets_cpu(self):
        self.assertEqual(await observe(self.bridge), "active")
        old = self.reader.panel
        with patch.object(sim, "attempt") as launch:
            queued = asyncio.create_task(observe(self.bridge))
            self.assertFalse(self.reader.tap(old, "Actions"))
            locked = self.reader.observe(replace(OFFER, unlocked=False))
            self.assertEqual(await self.bridge.activate(locked, DATA, GRANT), "unavailable")
            self.assertEqual(await queued, "superseded")
            self.assertIsNone(self.reader.panel)
            launch.assert_not_called()

    async def test_missed_update_requires_a_fresh_owner_even_with_the_same_state_directory(self):
        previous = self.reader.observe(OFFER)
        # No staging notification. A new owner starts directly on an unknown build.
        owner = sim.Reader(BOOK, SECTIONS)
        bridge = sim.Bridge(owner, self.state)
        drift = owner.observe(replace(OFFER, build=replace(sim.A, ui_build="unknown")))
        with patch.object(sim, "attempt") as launch:
            for stale in (previous, OFFER, None):
                self.assertEqual(await bridge.activate(stale, DATA, GRANT), "superseded")
            self.assertEqual(await bridge.activate(drift, DATA, GRANT), "unqualified")
            owner.draw("still available")
            owner.turn()
            self.assertEqual(owner.ink, [(0, "still available")])
            self.assertEqual(owner.page, 1)
            self.assertIsNone(owner.panel)
            launch.assert_not_called()
        self.assertEqual(await observe(bridge, replace(OFFER, build=sim.B)), "active")

    async def test_out_of_order_and_duplicate_deliveries_cannot_displace_rollback(self):
        original = self.reader.observe(OFFER)
        upgrade = self.reader.observe(replace(OFFER, build=sim.B))
        rollback = self.reader.observe(OFFER)
        self.assertEqual(await self.bridge.activate(rollback, DATA, GRANT), "active")
        current = self.reader.panel
        with patch.object(sim, "attempt") as launch:
            for stale in (original, upgrade, rollback):
                self.assertEqual(await self.bridge.activate(stale, DATA, GRANT), "superseded")
                self.assertTrue(self.reader.tap(current, "Actions"))
            denied = self.reader.observe(OFFER)
            self.assertEqual(await self.bridge.activate(denied, DATA, None), "not approved")
            self.assertEqual(await self.bridge.activate(denied, DATA, GRANT), "superseded")
            self.assertIsNone(self.reader.panel)
            launch.assert_not_called()

    async def test_queued_time_counts_towards_lease_and_revocation_needs_no_bridge(self):
        with patch.object(sim, "attempt") as launch:
            delayed = self.reader.observe(OFFER)
            self.now += 60
            self.assertEqual(await self.bridge.activate(delayed, DATA, GRANT), "expired")
            abandoned = self.reader.observe(OFFER)
            self.reader.revoke()
            self.assertEqual(await self.bridge.activate(abandoned, DATA, GRANT), "superseded")
            self.assertIsNone(self.reader.panel)
            launch.assert_not_called()
        self.assertEqual(await observe(self.bridge), "active")

    async def test_same_labels_do_not_authorize_a_new_revision(self):
        reader = sim.Reader("sim-meeting/revision-2", SECTIONS)
        bridge = sim.Bridge(reader, self.state)
        with patch.object(sim, "attempt") as launch:
            self.assertEqual(await observe(bridge), "not approved")
            launch.assert_not_called()
        renewed = replace(GRANT, document_revision=reader.document_revision)
        self.assertEqual(await observe(bridge, grant=renewed), "active")

    async def test_lease_begins_at_the_offer(self):
        def slow(*args):
            self.now += 60
            return list(GRANT.labels)

        with patch.object(sim, "run_host", slow):
            self.assertEqual(await observe(self.bridge), "expired")
        self.assertIsNone(self.reader.panel)
        self.assertEqual(list(self.state.iterdir()), [])

    async def test_revocation_during_reservation_prevents_launch_and_releases_marker(self):
        for change in ("lock", "expiry", "cancel"):
            with self.subTest(change=change):
                await self.revoke_during_reservation(change)

    async def revoke_during_reservation(self, change):
        entered, release = threading.Event(), threading.Event()
        sync = os.fsync

        def pause(fd):
            sync(fd)
            entered.set()
            if not release.wait(10):
                raise TimeoutError

        with (
            patch.object(os, "fsync", pause),
            patch.object(subprocess, "Popen") as start,
        ):
            pending = asyncio.create_task(observe(self.bridge))
            try:
                self.assertTrue(await asyncio.to_thread(entered.wait, 10))
                if change == "lock":
                    locked = replace(OFFER, unlocked=False)
                    self.assertEqual(await observe(self.bridge, locked), "unavailable")
                elif change == "expiry":
                    self.now += 60
                else:
                    pending.cancel()
                    await asyncio.sleep(0)
                self.reader.turn()
                self.reader.draw("ink")
            finally:
                release.set()
            if change == "cancel":
                with self.assertRaises(asyncio.CancelledError):
                    await pending
            else:
                self.assertEqual(await pending, "expired" if change == "expiry" else "superseded")
            start.assert_not_called()
            self.assertIsNone(self.reader.panel)
            self.assertEqual(list(self.state.iterdir()), [])
        self.assertEqual(await observe(self.bridge), "active")

    async def test_optional_feature_expires_and_old_taps_stay_invalid(self):
        for offer, grant in [
            (replace(OFFER, capabilities=sim.REQUIRED), GRANT),
            (OFFER, replace(GRANT, capabilities=sim.REQUIRED)),
        ]:
            self.assertEqual(await observe(self.bridge, offer, DATA, grant), "active")
            old = self.reader.panel
            self.assertTrue(self.reader.tap(old, "Actions"))
            self.assertIsNone(self.reader.selected)
            self.now += 60
            self.assertFalse(self.reader.tap(old, "Notes"))
            self.assertEqual(await observe(self.bridge), "active")
            self.assertFalse(self.reader.tap(old, "Notes"))
            self.assertEqual(self.reader.selected, "Actions")

    async def test_missing_or_ambiguous_destination_hides_the_whole_panel(self):
        for sections in [SECTIONS[1:], (*SECTIONS, "Agenda")]:
            reader = sim.Reader(BOOK, sections)
            result = await observe(sim.Bridge(reader, self.state))
            self.assertEqual(result, "unresolved section")
            self.assertIsNone(reader.panel)
            self.assertEqual(list(self.state.iterdir()), [])

    async def test_crash_and_bad_wire_data_stay_quarantined_on_rollback(self):
        for code in [
            "import os, signal; os.kill(os.getpid(), signal.SIGKILL)",
            'print(\'["Agenda", "Actions"]\')',
            'print(\'["Actions", "Notes", "Decisions", "Agenda"]\')',
            f"print({json.dumps(GRANT.labels)!r}); raise SystemExit(1)",
            'print(\'["Agenda", "Notes"][]\')',
            "print('[]')",
            "print('[')",
            'print(\'["Notes", "notes"]\')',
            "print('[\"Notes\", 1]')",
            'print(\'["Notes", {"run":1}]\')',
            "print('x' * 1000000)",
            "import os; os.write(1, b'\\xff')",
        ]:
            with self.subTest(code=code), tempfile.TemporaryDirectory() as directory:
                state = Path(directory)
                with faulty_host(code):
                    status = await observe(sim.Bridge(self.reader, state))
                    self.assertEqual(status, "host failure")
                self.assertIsNone(self.reader.panel)
                restarted = sim.Bridge(self.reader, state)
                upgrade = replace(OFFER, build=sim.B)
                self.assertEqual(await observe(restarted, upgrade), "active")
                with patch.object(sim, "run_host") as host:
                    self.assertEqual(await observe(restarted), "quarantined")
                    host.assert_not_called()
                self.assertIsNone(self.reader.panel)

    async def test_reader_keeps_working_while_real_child_is_stuck_and_then_reaped(self):
        ready = self.state / "ready"
        code = "import pathlib, sys, time; pathlib.Path(sys.argv[1]).touch(); time.sleep(60)"
        children = []
        popen = subprocess.Popen

        def start(*args, **kwargs):
            children.append(popen(*args, **kwargs))
            return children[-1]

        with faulty_host(code, ready), patch.object(subprocess, "Popen", start):
            task = asyncio.create_task(observe(self.bridge, timeout=2))
            while not ready.exists() and not task.done():
                await asyncio.sleep(0.01)
            self.assertTrue(ready.exists())
            for stroke in range(40):
                self.reader.draw(stroke)
                self.reader.turn()
            self.assertIsNone(children[0].poll())
            self.assertEqual(self.reader.ink, [(i % 4, i) for i in range(40)])
            self.assertEqual(await asyncio.wait_for(task, timeout=5), "host timeout")
        self.assertEqual(len(children), 1)
        self.assertIsNotNone(children[0].returncode)
        self.assertEqual(await observe(self.bridge), "quarantined")
        self.assertIsNone(self.reader.panel)

    async def test_aba_during_launch_cannot_publish_a_stale_result(self):
        arrived, release = threading.Event(), threading.Event()
        real = sim.run_host

        def delayed(*args):
            labels = real(*args)
            arrived.set()
            if not release.wait(10):
                raise TimeoutError
            return labels

        with patch.object(sim, "run_host", delayed):
            pending = asyncio.create_task(observe(self.bridge))
            try:
                self.assertTrue(await asyncio.to_thread(arrived.wait, 10))
                drift = replace(OFFER, build=replace(sim.A, ui_build="unknown"))
                self.assertEqual(await observe(self.bridge, drift), "unqualified")
                restored = asyncio.create_task(observe(self.bridge))
                await asyncio.sleep(0)
                self.assertIsNone(self.reader.panel)
            finally:
                release.set()
            self.assertEqual(await pending, "superseded")
            self.assertEqual(await restored, "active")

    async def test_repeated_cancellation_cannot_publish_or_overlap_a_worker(self):
        arrived, release = threading.Event(), threading.Event()
        calls = []

        def hold(*args):
            calls.append(len(calls))
            arrived.set()
            if not release.wait(10):
                raise TimeoutError
            return list(GRANT.labels)

        with patch.object(sim, "run_host", hold):
            task = asyncio.create_task(observe(self.bridge))
            try:
                self.assertTrue(await asyncio.to_thread(arrived.wait, 10))
                for _ in range(2):
                    task.cancel()
                    await asyncio.sleep(0)
                upgrade = replace(OFFER, build=sim.B)
                retry = asyncio.create_task(observe(self.bridge, upgrade))
                await asyncio.sleep(0)
                self.assertFalse(task.done())
                self.assertTrue(self.bridge.single.locked())
                self.assertEqual(len(calls), 1)
                self.reader.revoke()
                self.reader.draw("still writing")
            finally:
                release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertEqual(await retry, "superseded")
            self.assertEqual(len(calls), 1)
            self.assertIsNone(self.reader.panel)
            self.assertEqual(self.reader.ink, [(0, "still writing")])
        self.assertEqual(await observe(self.bridge), "active")

    async def test_interrupted_supervisor_leaves_no_implicit_retry(self):
        # Exit the supervisor after reservation but before it can clear the marker.
        program = """
import os, sys
from pathlib import Path
import simulator as sim
sim.run_host = lambda *args: os._exit(23)
sim.attempt(Path(sys.argv[1]), sim.A, sim.MEETING, b"", 3, lambda: None)
"""
        result = await asyncio.to_thread(
            subprocess.run,
            [sys.executable, "-B", "-c", program, self.state],
            cwd=Path(__file__).parent,
            timeout=15,
            check=False,
        )
        self.assertEqual(result.returncode, 23)
        self.assertEqual(await observe(self.bridge), "quarantined")
        revised = DATA.replace(b"Meeting notes", b"Meeting log")
        fresh = replace(GRANT, package_sha256=hashlib.sha256(revised).hexdigest())
        self.assertEqual(await observe(self.bridge, OFFER, revised, fresh), "active")
        self.assertEqual(await observe(self.bridge), "quarantined")

    async def test_journal_failure_prevents_launch_or_publication(self):
        with patch.object(os, "fsync", side_effect=OSError), patch.object(sim, "run_host") as host:
            self.assertEqual(await observe(self.bridge), "state unavailable")
            host.assert_not_called()
        self.assertEqual(await observe(self.bridge), "quarantined")
        with patch.object(Path, "unlink", side_effect=OSError):
            upgrade = replace(OFFER, build=sim.B)
            self.assertEqual(await observe(self.bridge, upgrade), "state unavailable")
        self.assertIsNone(self.reader.panel)
        self.assertEqual(await observe(self.bridge, upgrade), "quarantined")

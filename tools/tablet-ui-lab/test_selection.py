"""Contract tests run without Qt, systemd, a library, or a tablet."""

import itertools
import unittest
from dataclasses import replace
from pathlib import Path

from selection import CAPS, COUNTS, DRAFTS, QUALIFIED, SIZE, Comparison, schedule

DATA = Path(__file__).with_name("drafts.pairs").read_bytes()
FIRST, SECOND = QUALIFIED
PAGES = (53, 9, 28, 12)  # In document order, not sorted by ID.


class SelectionTests(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.slot = Comparison(lambda: self.now)

    def enable(self, offer=FIRST):
        token = self.slot.observe(offer, PAGES, DRAFTS)
        self.assertTrue(self.slot.deliver(token, DATA))
        return self.slot.button()

    def test_every_possible_one_row_order_is_a_permutation(self):
        offset = checked = 0
        for count in COUNTS:
            end = offset + count
            for row in itertools.permutations(range(count)):
                data = DATA[:offset] + bytes(i + ord("1") for i in row) + DATA[end:]
                self.assertEqual(schedule(data)[count], row)
                checked += 1
            offset = end + 1
        self.assertEqual(checked, 41066)
        self.assertEqual(offset, SIZE)

    def test_every_single_byte_change_unknown_or_incomplete_delivery_is_inert(self):
        def denied(data):
            observation = self.slot.observe(FIRST, PAGES, DRAFTS)
            self.assertFalse(self.slot.deliver(observation, data))
            self.assertFalse(self.slot.deliver(observation, DATA))
            self.assertIsNone(self.slot.button())

        for i in range(SIZE):
            denied(DATA[:i])
            for byte in range(256):
                if byte != DATA[i]:
                    bad = DATA[:i] + bytes([byte]) + DATA[i + 1 :]
                    self.assertIsNone(schedule(bad))
                    denied(bad)
        other = b"21" + DATA[2:]
        self.assertIsNotNone(schedule(other))
        for value in (None, DATA + b"\x00", other, DATA * 10000, bytearray(DATA), DATA.decode()):
            denied(value)

    def test_absent_slot_and_unqualified_builds_fail_closed(self):
        for name in vars(FIRST.build):
            self.assertIsNone(
                self.slot.observe(
                    replace(FIRST, build=replace(FIRST.build, **{name: "drift"})), PAGES, DRAFTS
                )
            )
        for bad in (
            None,
            replace(FIRST, protocol="sim-pairs/2"),
            replace(FIRST, unlocked=False),
            replace(FIRST, unlocked=1),
            replace(FIRST, capabilities=CAPS | {"write"}),
            *(replace(FIRST, capabilities=CAPS - {c}) for c in CAPS),
        ):
            self.assertIsNone(self.slot.observe(bad, PAGES, DRAFTS))
        for pages in (
            (),
            (1,),
            (2, 2),
            (-1, 2),
            (True, 2),
            (1, 2, 3),
            list(PAGES),
            tuple(range(1, 11)),
        ):
            self.assertIsNone(self.slot.observe(FIRST, pages, DRAFTS))
        for approval in ("", None, "0" * 64):
            self.assertIsNone(self.slot.observe(FIRST, PAGES, approval))
        self.assertFalse(self.slot.deliver(None, DATA))
        self.assertEqual(self.slot.compare(None), ())

    def test_only_selected_thumbnails_in_reading_order_at_every_size(self):
        for size in COUNTS:
            selected = tuple(range(40, 40 - size, -1))
            token = self.slot.observe(FIRST, selected, DRAFTS)
            self.assertTrue(self.slot.deliver(token, DATA))
            self.assertEqual(
                self.slot.compare(self.slot.button()),
                tuple(zip(selected[: size // 2], selected[size // 2 :])),
            )
            self.assertFalse(self.slot.deliver(token, DATA))

    def test_rollback_or_identical_reselection_never_replays_a_prior_tap_or_delivery(self):
        slow = self.slot.observe(FIRST, PAGES, DRAFTS)
        pressed = self.enable()
        for version in (FIRST, SECOND, FIRST):
            current = self.enable(version)
            self.assertFalse(self.slot.deliver(slow, DATA))
            self.assertEqual(self.slot.compare(pressed), ())
            self.assertEqual(self.slot.compare(current), ((53, 28), (9, 12)))
            pressed = current
        self.slot.revoke()
        self.assertEqual(self.slot.compare(pressed), ())
        self.assertIsNone(self.slot.button())

    def test_lock_off_unknown_or_selection_change_closes_active_and_pending_actions(self):
        for change in (
            (replace(FIRST, unlocked=False), PAGES, DRAFTS),
            (FIRST, PAGES, None),
            (None, PAGES, DRAFTS),
            (FIRST, tuple(reversed(PAGES)), DRAFTS),
        ):
            pressed = self.enable()
            self.slot.observe(*change)
            self.assertEqual(self.slot.compare(pressed), ())
            late = self.slot.observe(FIRST, PAGES, DRAFTS)
            self.slot.observe(*change)
            self.assertFalse(self.slot.deliver(late, DATA))
            self.assertIsNone(self.slot.button())

    def test_deadlines_checked_on_delivery_and_release_even_when_timers_stall(self):
        late = self.slot.observe(FIRST, PAGES, DRAFTS)
        self.now += 2
        self.assertFalse(self.slot.deliver(late, DATA))
        pressed = self.enable()
        self.now += 30
        self.assertEqual(self.slot.compare(pressed), ())
        self.assertIsNone(self.slot.button())
        self.assertIsNotNone(self.enable())

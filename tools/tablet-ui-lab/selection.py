"""Reference owner for a read-only Page overview action. No Xochitl adapter."""

import hashlib
import time

from simulator import A, B, Offer

CAPS = frozenset({"selection-order/1", "compare-thumbnails/1"})
API = "sim-pairs/1"
QUALIFIED = (Offer(A, API, CAPS, True), Offer(B, API, CAPS, True))
COUNTS = (2, 4, 6, 8)
SIZE = sum(COUNTS) + len(COUNTS)

# Lab-only review fixture, held by the owner. Neither the receipt nor the
# fixed label “Compare drafts” can be supplied in the package.
DRAFTS = "b996a8cfb20b5661df84d9613408064741d717647bc78cc38b935424c526ef2b"


def schedule(data):
    """Every selected page must appear exactly once, for every supported count."""
    if type(data) is not bytes or len(data) != SIZE:
        return None
    orders = {}
    offset = 0
    for count in COUNTS:
        end = offset + count
        row = data[offset:end]
        if data[end] != 10 or bytes(sorted(row)) != b"12345678"[:count]:
            return None
        orders[count] = tuple(value - ord("1") for value in row)
        offset = end + 1
    return orders


class Comparison:
    """All calls run on the owner's event loop. Only the data argument is foreign.

    The owner replaces its observation on every selection, document revision,
    lock, firmware, permission or policy change. No timer delivery is assumed.
    Neither the observation nor the press token crosses the process boundary.
    """

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.revoke()

    def revoke(self):
        self._pending = self._button = None
        self._selected = self._pairs = ()
        self._until = 0

    def observe(self, offer, selected, approval):
        """An owner observation is one shot, even on a rollback to the same build."""
        self.revoke()
        if (
            type(offer) is not Offer
            or offer.unlocked is not True
            or type(offer.capabilities) is not frozenset
            or offer not in QUALIFIED
            or approval != DRAFTS
            or type(selected) is not tuple
            or len(selected) not in COUNTS
            or not all(type(p) is int and p > 0 for p in selected)
            or len(set(selected)) != len(selected)
        ):
            return None
        self._selected = selected
        self._pending = object()
        self._until = self.clock() + 2
        return self._pending

    def deliver(self, pending, data):
        if pending is None or self._pending is not pending:
            return False
        self._pending = None
        if (
            self.clock() >= self._until
            or type(data) is not bytes
            or len(data) != SIZE
            or hashlib.sha256(data).hexdigest() != DRAFTS
        ):
            self.revoke()
            return False
        orders = schedule(data)
        if not orders:
            self.revoke()
            return False
        pages = self._selected
        ordered = tuple(pages[pos] for pos in orders[len(pages)])
        self._pairs = tuple(zip(ordered[::2], ordered[1::2]))
        self._button = object()
        self._until = self.clock() + 30
        return True

    def button(self):
        if self.clock() >= self._until:
            self.revoke()
        return self._button

    def compare(self, pressed):
        """Only the same live control can handle the corresponding release."""
        if pressed is not None and pressed is self.button():
            return self._pairs
        return ()

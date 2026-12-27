"""Interactive extension contract for a synthetic reader. No device interface."""

import asyncio
import hashlib
import os
import stat
import struct
import sys
import tempfile
from dataclasses import dataclass, replace
from pathlib import Path

from simulator import (
    A,
    B,
    Offer,
    Reader,
    guarded,
    marker_path,
    run_host,
    supervise,
    valid_capabilities,
)
from tabs import require, validate_labels

GUEST = (
    sys.executable,
    "-I",
    "-B",
    str(Path(__file__).with_name("guest.py").resolve()),
)
PROTOCOL = "sim-buttons/1"
ACTIONS = frozenset({"pin", "jump"})
OFFER = Offer(A, PROTOCOL, ACTIONS | {"position"}, True)
BOOK = "sim-manual/v1"


@dataclass(frozen=True)
class Approval:
    """Owner's review of the exact code, controls and permissions for one book."""

    document: str
    digest: str
    buttons: tuple[tuple[str, str], ...]  # Text and permitted effect for each button.


# The developer can't send new labels or grant permissions at runtime.
BOOKMARK = Approval(
    BOOK,
    "0fa988a40ad8bfe794226cf482567835adc98584973a804531253ebf8105aa22",
    (("Pin here", "pin"), ("Return", "jump")),
)
REVIEW = Approval(
    BOOK,
    "f8fcd5fbf9094cddab326f975d95da31a88e40f2e61b345c5f1fa8c37eba3653",
    (("Back five", "jump"), ("Forward five", "jump")),
)


def read_regular(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        attrs = os.fstat(fd)
        require(stat.S_ISREG(attrs.st_mode) and attrs.st_size <= limit, "expected bounded file")
        data = os.read(fd, limit + 1)
        require(len(data) == attrs.st_size, "file changed while reading")
        return data
    finally:
        os.close(fd)


def examples():
    """Run on the optional path. Missing or partial installations are ordinary."""
    packages = []
    for grant, name in ((BOOKMARK, "bookmark.wat"), (REVIEW, "review.wat")):
        try:
            path = Path(__file__).with_name(name)
            packages.append((grant, read_regular(path, 4096)))
        except (OSError, ValueError):
            continue
    return packages


def conflicts(left, right):
    labels = {name.casefold() for name, _ in left.buttons}
    return left.digest == right.digest or any(
        name.casefold() in labels for name, _ in right.buttons
    )


def eligible(state, build, caps, document, packages):
    """Treat the review list as local policy. Package payloads are untrusted bytes."""
    enabled = {}
    try:
        if state is None or not state.is_dir():
            return {}
    except OSError:
        return {}
    for pair in packages:
        if not isinstance(pair, tuple) or len(pair) != 2:
            continue
        grant, code = pair
        if (
            not isinstance(grant, Approval)
            or grant.document != document
            or type(code) is not bytes
            or not 0 < len(code) <= 4096
            or hashlib.sha256(code).hexdigest() != grant.digest
            or not isinstance(grant.buttons, tuple)
            or not 2 <= len(grant.buttons) <= 4
            or not all(
                isinstance(b, tuple)
                and len(b) == 2
                and isinstance(b[1], str)
                and b[1] in ACTIONS
                and b[1] in caps
                for b in grant.buttons
            )
        ):
            continue
        try:
            validate_labels(tuple(label for label, _ in grant.buttons))
            if marker_path(state, build, grant.digest).exists():
                continue
        except (OSError, ValueError):
            continue
        if any(conflicts(grant, other) for other, _ in enabled.values()):
            return {}  # No ambiguous actions, even with hand-edited approval state.
        enabled[grant.digest] = (grant, code)
    return enabled


@dataclass(frozen=True, eq=False)
class Button:
    label: str
    effect: str
    index: int
    digest: str


class Controls:
    """Only this owner can render, dispatch a real tap, or change pages."""

    def __init__(self, reader, state, discover=None):
        self.discover = discover
        self.reader, self.state = reader, state
        self.session = None
        self._busy = set()
        self._buttons = ()
        self._pins = {}

    @property
    def buttons(self):
        if (
            self.session is not self.reader.session
            or self.reader.clock() >= self.expires
            or self.document != self.reader.document_revision
        ):
            return ()
        return self._buttons

    async def mount(self, ticket, packages=None):
        snapshot = self.reader.consume(ticket)
        if snapshot is None:
            return
        offer, expires = snapshot
        if (
            not isinstance(offer, Offer)
            or offer.unlocked is not True
            or offer.build not in (A, B)
            or offer.protocol != PROTOCOL
            or not valid_capabilities(offer.capabilities)
            or "position" not in offer.capabilities
            or not 1 <= self.reader.page_count <= 65535
            or not self.reader.document_revision
            or self.reader.inactive(ticket, expires)
        ):
            return
        document = self.reader.document_revision
        if packages is None:
            packages = await asyncio.to_thread(self.discover or examples)
        if not isinstance(packages, (list, tuple)) or not 1 <= len(packages) <= 4:
            return
        allowed = await asyncio.to_thread(
            eligible,
            self.state,
            offer.build,
            offer.capabilities,
            document,
            tuple(packages),
        )
        if self.reader.inactive(ticket, expires) or document != self.reader.document_revision:
            return
        self.session, self.build, self.expires = ticket, offer.build, expires
        self.document = document
        self._packages = allowed
        self._pins = {}
        self._buttons = tuple(
            Button(label, effect, index, digest)
            for digest, (grant, _) in allowed.items()
            for index, (label, effect) in enumerate(grant.buttons)
        )

    def press(self, button, timeout=3):
        """Capture tap identity now, before any asynchronous work can be queued."""
        if button not in self.buttons or button.digest in self._busy:
            return None
        self._busy.add(button.digest)
        task = asyncio.create_task(self._dispatch(button, self.reader.view, timeout))
        task.add_done_callback(lambda _: self._busy.discard(button.digest))
        return task

    async def _dispatch(self, button, view, timeout):
        reader = self.reader

        def inactive():
            if button not in self.buttons or view is not reader.view:
                return "stale"
            return None

        if inactive():
            return "stale"
        page, count = reader.page + 1, reader.page_count
        pin = self._pins.get(button.digest, 0)
        _, code = self._packages[button.digest]
        message = struct.pack("<4i", button.index, page, count, pin) + code

        def invoke():
            result = run_host(message, timeout, inactive, GUEST)
            require(type(result) is int and 0 <= result <= count, "invalid page")
            require(button.effect != "pin" or result == page, "can only pin current page")
            return result

        try:
            status, result = await supervise(
                reader, self.session, guarded, self.state, self.build, button.digest, invoke
            )
        except OSError:
            status = "state unavailable"
        if button not in self.buttons:
            return "stale"
        if status not in ("ready", "stale"):
            self._buttons = tuple(b for b in self._buttons if b.digest != button.digest)
            return status
        if inactive() or status == "stale":
            return "stale"
        if button.effect == "pin":
            self._pins[button.digest] = result
        elif result:
            reader.navigate(result - 1)
        return "ok" if result else "no pin"


async def demo(state):
    reader = Reader(BOOK, tuple(range(12)))
    controls = Controls(reader, state)
    for build in (A, replace(A, ui_build="unknown"), B, A):
        await controls.mount(reader.observe(replace(OFFER, build=build)))
        if not controls.buttons:
            print(build.ui_build, "no extensions")
        for grant, index in ((BOOKMARK, 0), (REVIEW, 1), (BOOKMARK, 1)):
            for button in controls.buttons:
                if button.digest == grant.digest and button.index == index:
                    job = controls.press(button)
                    if job is not None:
                        print(build.ui_build, button.label, await job, "page", reader.page + 1)
                    break
        reader.draw("stroke")
        reader.turn()
    print("Stock ink", reader.ink)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        asyncio.run(demo(Path(root)))

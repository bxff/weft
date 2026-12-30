"""Offline model of a reader-owned slot. There is no tablet adapter."""

import asyncio
import hashlib
import json
import os
import select
import subprocess
import sys
import tempfile
import time
from dataclasses import astuple, dataclass, replace
from pathlib import Path

from tabs import MAX_BYTES, require, validate_labels


@dataclass(frozen=True)
class Build:
    product: str
    software: str
    os_image: str
    ui_build: str


# Fictional fixtures, with no real model or firmware matches.
A = Build("sim-paper", "1.0.0", "image-red", "reader-a")
B = Build("sim-paper", "1.1.0", "image-blue", "reader-b")
REQUIRED = frozenset({"section-tabs/1", "jump-in-book/1"})
SUPPORTED = REQUIRED | {"highlight-current/1"}
HOST = (sys.executable, "-I", "-S", "-B", str(Path(__file__).with_name("tabs.py").resolve()))


@dataclass(frozen=True)
class Offer:
    build: Build
    protocol: str
    capabilities: frozenset[str]
    unlocked: bool


@dataclass(frozen=True)
class Grant:
    document_revision: str
    package_sha256: str
    capabilities: frozenset[str]
    labels: tuple[str, ...]


# The simulated user's review receipt, held outside the package. No self-approval.
MEETING = Grant(
    "sim-meeting/revision-1",
    "8808727457244a3e3396de0c864a10118a15daf7c8f0ef68e207068a167c23f8",
    SUPPORTED,
    ("Agenda", "Notes", "Decisions", "Actions"),
)


@dataclass(frozen=True)
class Panel:
    labels: tuple[str, ...]
    highlight: bool
    expires: float


class Reader:
    """Synthetic stock owner. Only the owner knows page order and handles input."""

    def __init__(self, document_revision, sections, clock=time.monotonic):
        self.document_revision = document_revision
        self._sections = tuple(sections)
        self.clock = clock
        self.navigate(0)
        self.ink = []
        self.revoke()

    def revoke(self):
        # Even lock -> unlock or A -> B -> A with identical values is a new session.
        self.session = object()
        self._pending = None
        self._panel = None

    def observe(self, offer):
        """The owner invalidates old input before any asynchronous delivery."""
        self.revoke()
        self._pending = (offer, self.clock() + 60)
        return self.session

    def consume(self, ticket):
        if ticket is not self.session:
            return None
        snapshot, self._pending = self._pending, None
        return snapshot

    def turn(self):
        self.navigate((self.page + 1) % self.page_count)

    @property
    def page_count(self):
        return len(self._sections)

    def navigate(self, index):
        require(0 <= index < self.page_count, "page outside book")
        self.view = object()  # Even a turn away and back invalidates a queued command.
        self.page = index

    def draw(self, stroke):
        self.view = object()  # An outstanding jump must not interrupt fresh ink.
        self.ink.append((self.page, stroke))

    @property
    def panel(self):
        if self._panel and self.clock() >= self._panel.expires:
            self._panel = None
        return self._panel

    @property
    def selected(self):
        panel = self.panel
        if panel and panel.highlight and self._sections[self.page] in panel.labels:
            return self._sections[self.page]
        return None

    def inactive(self, session, expires):
        if session is not self.session:
            return "superseded"
        if self.clock() >= expires:
            return "expired"
        return None

    def publish(self, session, labels, capabilities, expires):
        if reason := self.inactive(session, expires):
            return reason
        if any(self._sections.count(name) != 1 for name in labels):
            return "unresolved section"
        self._panel = Panel(labels, "highlight-current/1" in capabilities, expires)
        return "active"

    def tap(self, panel, label):
        if panel is None or panel is not self.panel or label not in panel.labels:
            return False
        self.navigate(self._sections.index(label))
        return True


class LaunchCancelled(Exception):
    """Reservation was made but no child has been authorized yet."""


def run_host(data, timeout, inactive, command=None):
    """One private request. Read at most 257 bytes, including any trailing frame."""
    deadline = time.monotonic() + timeout
    with tempfile.TemporaryDirectory() as scratch, tempfile.TemporaryFile(dir=scratch) as source:
        source.write(data)
        source.seek(0)
        # State and scratch I/O may have stalled while the owner revoked us.
        if reason := inactive():
            raise LaunchCancelled(reason)
        if time.monotonic() >= deadline:
            raise TimeoutError
        with subprocess.Popen(
            HOST if command is None else command,
            cwd=scratch,
            env={},
            stdin=source,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ) as child:
            try:
                reply = bytearray()
                while len(reply) <= 256:
                    left = deadline - time.monotonic()
                    if left <= 0 or not select.select([child.stdout], [], [], left)[0]:
                        raise TimeoutError
                    chunk = os.read(child.stdout.fileno(), 257 - len(reply))
                    if not chunk:
                        break
                    reply.extend(chunk)
                require(len(reply) <= 256, "oversized reply")
                require(
                    child.wait(timeout=max(0, deadline - time.monotonic())) == 0,
                    "host exited unsuccessfully",
                )
                if time.monotonic() >= deadline:
                    raise TimeoutError
            finally:
                if child.poll() is None:
                    child.kill()
    return json.loads(reply.decode("utf-8"))


def marker_path(state, build, digest):
    profile = hashlib.sha256(json.dumps(astuple(build)).encode()).hexdigest()
    return state / f"{profile}-{digest}"


def guarded(state, build, digest, invoke):
    # A pre-existing marker, even empty or from an interrupted run, denies launch.
    # The directory belongs to this experiment, never to the stock reader.
    marker = marker_path(state, build, digest)
    try:
        with marker.open("xb") as pending:
            os.fsync(pending.fileno())
    except FileExistsError:
        return "quarantined", None
    directory = os.open(state, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    try:
        result = "ready", invoke()
    except LaunchCancelled as skipped:
        result = str(skipped), None
    except (TimeoutError, subprocess.TimeoutExpired):
        return "host timeout", None
    except (OSError, ValueError, RecursionError):
        return "host failure", None
    marker.unlink()
    return result


def attempt(state, build, grant, data, timeout, inactive):
    def verify():
        require(run_host(data, timeout, inactive) == list(grant.labels), "unapproved reply")

    return guarded(state, build, grant.package_sha256, verify)[0]


def valid_capabilities(names):
    return (
        isinstance(names, frozenset)
        and len(names) <= 16
        and all(isinstance(name, str) and 0 < len(name) <= 64 for name in names)
    )


async def supervise(reader, session, operation, *args):
    job = asyncio.create_task(asyncio.to_thread(operation, *args))
    try:
        return await asyncio.shield(job)
    except asyncio.CancelledError:
        if session is reader.session:
            reader.revoke()
        # Even repeated cancellation must not release the slot before cleanup.
        cleanup = asyncio.gather(job, return_exceptions=True)
        while not cleanup.done():
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                continue
        raise


class Bridge:
    def __init__(self, reader, state):
        self.reader = reader
        self.state = state
        self.single = asyncio.Lock()

    async def activate(self, session, data, grant, timeout=3):
        """A delayed task must never turn an old offer into a fresh session."""
        snapshot = self.reader.consume(session)
        if snapshot is None:
            return "superseded"
        offer, expires = snapshot
        if not isinstance(offer, Offer) or offer.unlocked is not True:
            return "unavailable"
        if offer.build not in (A, B) or offer.protocol != "sim-reader/1":
            return "unqualified"
        if (
            not isinstance(grant, Grant)
            or not isinstance(grant.document_revision, str)
            or not grant.document_revision
            or grant.document_revision != self.reader.document_revision
        ):
            return "not approved"
        if not isinstance(data, bytes) or len(data) > MAX_BYTES:
            return "not approved"
        digest = hashlib.sha256(data).hexdigest()
        if grant.package_sha256 != digest:
            return "not approved"
        try:
            validate_labels(grant.labels)
        except ValueError:
            return "not approved"
        if not valid_capabilities(offer.capabilities) or not valid_capabilities(grant.capabilities):
            return "invalid capabilities"
        capabilities = SUPPORTED & offer.capabilities & grant.capabilities
        if not REQUIRED <= capabilities:
            return "missing capability"

        def inactive():
            return self.reader.inactive(session, expires)

        async with self.single:
            if reason := inactive():
                return reason
            try:
                status = await supervise(
                    self.reader,
                    session,
                    attempt,
                    self.state,
                    offer.build,
                    grant,
                    data,
                    timeout,
                    inactive,
                )
            except OSError:
                return "state unavailable"
            if status != "ready":
                return status
            return self.reader.publish(session, grant.labels, capabilities, expires)


async def demo(state):
    with Path(__file__).with_name("meeting.json").open("rb") as source:
        data = source.read(MAX_BYTES + 1)
    reader = Reader("sim-meeting/revision-1", ("Notes", "Actions", "Agenda", "Decisions"))
    bridge = Bridge(reader, state)
    for build in (A, replace(A, ui_build="unknown"), B, A):
        offer = Offer(build, "sim-reader/1", SUPPORTED, True)
        ticket = reader.observe(offer)
        result = await bridge.activate(ticket, data, MEETING)
        if reader.panel:
            reader.tap(reader.panel, "Actions")
            print(
                build.ui_build,
                result,
                " | ".join(
                    f"[{label}]" if label == reader.selected else label
                    for label in reader.panel.labels
                ),
            )
        else:
            print(build.ui_build, result, "no tabs")
        reader.draw("stroke")
        reader.turn()
    print(f"Stock reader recorded {len(reader.ink)} strokes.")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        asyncio.run(demo(Path(root)))

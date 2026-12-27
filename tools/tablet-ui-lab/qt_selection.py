"""Run a synthetic selection and fault test in offscreen Qt Quick. No tablet API."""

import hashlib
import json
import os
import select
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

# Exercise only the test window, never a desktop session's input or display.
os.environ["QT_QPA_PLATFORM"] = "offscreen"
os.environ["QT_QUICK_BACKEND"] = "software"
from PySide6.QtCore import QPoint, Qt, QTimer, QUrl, qVersion
from PySide6.QtGui import QGuiApplication
from PySide6.QtQuick import QQuickView
from PySide6.QtTest import QTest
from selection import DRAFTS, QUALIFIED, SIZE, Comparison

ROOT = Path(__file__).resolve().parent
LEFT = Qt.MouseButton.LeftButton
PAGES = (1, 3, 4, 6)


class Owner:
    """The app owns every interaction, thumbnail and saved stroke."""

    def __init__(self, file, clock=time.monotonic):
        self.file = file
        self.ink = json.loads(file.read_bytes()) if file.exists() else []
        self.slot = Comparison(clock)
        self.pressed = None
        self.selected = ()
        self.view = QQuickView()
        self.view.setSource(QUrl.fromLocalFile(str(ROOT / "Selection.qml")))
        self.root = self.view.rootObject()
        assert self.root is not None
        self.root.setProperty("ink", self.ink)
        self.root.unlock.connect(lambda: self.root.setProperty("locked", False))
        self.root.pick.connect(self.pick)
        self.root.stroke.connect(self.draw)
        self.root.pressAction.connect(self.press)
        self.root.releaseAction.connect(self.release)
        self.root.dismiss.connect(self.invalidate)
        self.timer = QTimer(self.view)
        self.timer.timeout.connect(self.refresh)
        self.timer.start(25)
        self.view.show()
        QTest.qWait(50)

    def invalidate(self):
        self.slot.revoke()
        self.pressed = None
        self.refresh()

    def refresh(self):
        available = self.slot.button() is not None
        self.root.setProperty("available", available)
        if not available:
            self.pressed = None
            if self.root.property("comparing"):
                self.root.setProperty("preview", [])

    def pick(self, page):
        if self.root.property("locked") or self.root.property("comparing"):
            return
        self.invalidate()
        self.selected = tuple(sorted(set(self.selected) ^ {page}))
        self.root.setProperty("selection", list(self.selected))

    def draw(self, *stroke):
        if self.root.property("locked") or self.root.property("comparing"):
            return
        self.invalidate()
        self.ink.append(list(stroke))
        self.file.write_text(json.dumps(self.ink))
        self.root.setProperty("ink", self.ink)

    def request(self, offer):
        self.invalidate()
        if not self.root.property("locked"):
            return self.slot.observe(offer, self.selected, DRAFTS)

    def lock(self):
        self.invalidate()
        self.root.setProperty("locked", True)

    def press(self):
        self.pressed = self.slot.button()

    def release(self):
        pairs = self.slot.compare(self.pressed)
        self.pressed = None
        if pairs:
            self.root.setProperty("preview", [page for row in pairs for page in row])
        else:
            self.refresh()

    def center(self, name):
        def visit(item):
            if item.objectName() == name and item.isVisible():
                return item.mapToScene(item.boundingRect().center()).toPoint()
            for child in item.childItems():
                if (result := visit(child)) is not None:
                    return result

        point = visit(self.root)
        assert point is not None, name
        return point

    def tap(self, name):
        QTest.mouseClick(self.view, LEFT, pos=self.center(name))
        QTest.qWait(10)

    def pen(self):
        start = self.center("sheet2") + QPoint(-60 + 14 * len(self.ink), -70)
        QTest.mousePress(self.view, LEFT, pos=start)
        QTest.mouseMove(self.view, start + QPoint(18, 12))
        QTest.mouseRelease(self.view, LEFT, pos=start + QPoint(10, -14))
        QTest.qWait(10)

    def capture(self, output, name):
        if output:
            QTest.qWait(65)
            assert self.view.grabWindow().save(str(output / (name + ".png")))

    def close(self):
        self.timer.stop()
        self.invalidate()
        self.view.close()


# These are fixed fault fixtures in the test driver, never commands supplied by
# a package. Launch and child cleanup are intentionally outside the owner.
@contextmanager
def provider(code, package=ROOT / "drafts.pairs"):
    with subprocess.Popen(
        [
            sys.executable,
            "-I",
            "-S",
            "-B",
            "-c",
            "import os, stat, sys, time\n"
            "fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)\n"
            "if not stat.S_ISREG(os.fstat(fd).st_mode): sys.exit(1)\n"
            f"data = os.read(fd, {SIZE + 1})\nos.close(fd)\n" + code,
            str(package),
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env={},
        close_fds=True,
    ) as process:
        try:
            os.set_blocking(process.stdout.fileno(), False)
            yield process
        finally:
            if process.poll() is None:
                process.kill()


class Delivery:
    """Test driver for a single bounded reply. No request data goes to the peer."""

    def __init__(self, owner, ticket, process):
        self.accepted = None
        self.timer = QTimer()
        end = time.monotonic() + 2

        def tick():
            if process.poll() is None and time.monotonic() < end:
                return  # No read, retry, join or child management on the UI path.
            self.timer.stop()
            try:
                data = (
                    os.read(process.stdout.fileno(), SIZE + 1) if process.returncode == 0 else b""
                )
            except OSError:
                data = b""
            self.accepted = owner.slot.deliver(ticket, data)
            owner.refresh()

        self.timer.timeout.connect(tick)
        self.timer.start(10)

    def result(self):
        # The test driver pumps Qt. Neither the UI nor the owner calls this.
        until = time.monotonic() + 5
        while self.accepted is None and time.monotonic() < until:
            QTest.qWait(10)
        assert self.accepted is not None
        return self.accepted


def cold_start(folder, package):
    # Start and edit before even asking for a package. Only the disposable
    # provider touches that path, including when it is a pipe with no writer.
    file = folder / "cold.json"
    owner = Owner(file)
    assert owner.root.property("locked") and not owner.root.property("available")
    owner.tap("lock")
    owner.pen()
    assert len(json.loads(file.read_bytes())) == 1
    owner.tap("sheet1")
    owner.tap("sheet4")
    ticket = owner.request(QUALIFIED[0])
    with provider("os.write(1,data)", package) as p:
        accepted = Delivery(owner, ticket, p).result()
    assert accepted == owner.root.property("available")
    owner.pen()
    assert len(json.loads(file.read_bytes())) == 2 and not owner.root.property("available")
    owner.close()
    file.unlink()
    print(f"{package.name}: unlocked and saved before and after delivery, accepted={accepted}")
    return accepted


def run(folder, output):
    pipe = folder / "pipe"
    os.mkfifo(pipe)
    large = folder / "oversize"
    with large.open("xb") as f:
        f.truncate(128 * 1024 * 1024)
    for package in (folder / "missing", pipe, large):
        assert not cold_start(folder, package)

    first, second = QUALIFIED
    file = folder / "synthetic-ink.json"
    offset = 0
    owner = Owner(file, lambda: time.monotonic() + offset)
    root = owner.root
    assert owner.request(first) is None
    owner.tap("lock")
    assert not root.property("locked")
    for i in reversed(PAGES):
        owner.tap(f"sheet{i}")
    assert owner.selected == PAGES and owner.request(None) is None
    assert not root.property("available")
    print("No advertised slot: ordinary selection worked, no action")

    for motion in (QPoint(0, 0), QPoint(18, 12)):
        start = owner.center("sheet2")
        QTest.mousePress(owner.view, LEFT, pos=start)
        QTest.mouseMove(owner.view, start + motion)
        owner.lock()
        QTest.mouseRelease(owner.view, LEFT, pos=start + motion)
        assert root.property("locked") and not file.exists() and owner.selected == PAGES
        owner.tap("lock")
    print("Lock cancelled a pending selection and a pending stroke")

    def approved(offer=first):
        ticket = owner.request(offer)
        assert ticket is not None
        with provider("os.write(1,data)") as p:
            assert Delivery(owner, ticket, p).result()
        assert root.property("available")  # The provider is already gone.

    with provider("time.sleep(60)") as p:
        # Negative control, for this test only. A separate process can still
        # stall the owner if a GUI callback waits synchronously for it.
        pulses = []
        heartbeat = QTimer()
        heartbeat.timeout.connect(lambda: pulses.append(time.monotonic()))
        heartbeat.start(10)
        QTest.qWait(60)
        blocked = []

        def synchronous_callback():
            before = len(pulses)
            start = time.monotonic()
            select.select([p.stdout], [], [], 0.2)
            blocked.append((time.monotonic() - start, len(pulses) - before))

        QTimer.singleShot(0, synchronous_callback)
        QTest.qWait(50)
        delay, during = blocked[0]
        assert pulses and delay >= 0.19 and during == 0
        print(f"Synchronous control: no Qt timer callbacks in {delay * 1000:.0f} ms")

        before = len(pulses)
        pending = Delivery(owner, owner.request(first), p)

        sample = owner.center("sheet2") + QPoint(-60, -70)

        def pixels():
            QTest.qWait(55)
            frame = owner.view.grabWindow()
            ratio = frame.devicePixelRatio()
            return frame.copy(
                round((sample.x() - 12) * ratio),
                round((sample.y() - 20) * ratio),
                round(34 * ratio),
                round(36 * ratio),
            )

        blank = pixels()
        owner.pen()
        assert pixels() != blank, "Ink must be visible, not only saved"
        owner.lock()
        owner.tap("lock")
        owner.tap("sheet6")
        owner.tap("sheet6")
        assert owner.selected == PAGES and not root.property("locked")
        assert not pending.result()
        assert len(json.loads(file.read_bytes())) == 1
        assert len(pulses) > before + 1 and p.poll() is None and not root.property("available")
        print(
            f"Unresponsive peer: {len(pulses) - before} Qt ticks, saved ink, unlocked and reselected"
        )
        heartbeat.stop()

    approved()
    owner.tap("action")
    assert root.property("comparing")
    offset += 31
    QTest.qWait(85)
    assert not root.property("comparing") and not root.property("available")
    approved()
    key = owner.center("action")
    QTest.mousePress(owner.view, LEFT, pos=key)
    assert owner.pressed is not None
    offset += 31
    QTest.mouseRelease(owner.view, LEFT, pos=key)
    assert not root.property("comparing") and not root.property("available")
    approved()
    owner.tap("action")
    assert root.property("comparing")
    owner.tap("action")
    print("Expiry dismissed the preview, refused a held press and allowed fresh activation")

    for problem, code in (
        ("died after sending", "os.write(1,data);os._exit(71)"),
        ("truncated", "os.write(1,data[:-1])"),
        ("oversize", "os.write(1,data+b'x')"),
        ("different layout", "os.write(1,b'21'+data[2:])"),
        ("blocked writer", "os.write(1, data * 65536)"),
        ("stalled", "time.sleep(60)"),
    ):
        with provider(code) as p:
            failed = Delivery(owner, owner.request(first), p)
            assert not failed.result() and not root.property("available")
        owner.pen()
        print(f"{problem}: action absent, {len(owner.ink)} marks saved")

    for change in (owner.lock, lambda: owner.tap("sheet6")):
        with provider("time.sleep(0.05);os.write(1,data)") as p:
            late = Delivery(owner, owner.request(first), p)
            change()
            assert not late.result() and not root.property("available")
        if root.property("locked"):
            owner.tap("lock")
        else:
            owner.tap("sheet6")
        assert owner.selected == PAGES
    print("Lock and selection changes discarded both late replies")

    # Even an identical re-selection or rollback needs another press.
    approved()
    key = owner.center("action")
    QTest.mousePress(owner.view, LEFT, pos=key)
    assert owner.pressed is not None
    owner.request(None)
    approved(second)
    QTest.mouseRelease(owner.view, LEFT, pos=key)
    assert not root.property("comparing")
    owner.tap("action")
    assert root.property("comparing")
    owner.request(None)
    assert not root.property("comparing") and not root.property("available")
    print("A → unknown → B → unknown: stale tap refused, active view revoked")

    saved = file.read_bytes()
    owner.tap("sheet2")
    owner.tap("sheet5")
    approved(first)
    owner.tap("action")
    assert root.property("comparing") and owner.center("sheet6").y() < root.height()
    owner.tap("action")
    owner.tap("sheet2")
    owner.tap("sheet5")
    approved(first)
    owner.capture(output, "overview")
    owner.tap("action")
    assert root.property("comparing")
    order = root.property("preview")
    assert order == [1, 4, 3, 6], order
    owner.capture(output, "compare")
    owner.tap("action")
    assert not root.property("comparing") and owner.selected == PAGES
    assert file.read_bytes() == saved
    print("Fresh A after rollback: compared 1 with 4, 3 with 6, unchanged selection and ink")

    owner.close()
    fresh = Owner(file)
    assert fresh.root.property("locked") and not fresh.root.property("available")
    fresh.tap("lock")
    assert fresh.ink == json.loads(saved)
    fresh.pen()
    assert len(json.loads(file.read_bytes())) == 8
    fresh.close()
    print("Fresh Qt window with no provider reopened all seven marks and saved an eighth")


def sources():
    return [
        hashlib.sha256((ROOT / name).read_bytes()).digest()
        for name in ("selection.py", "qt_selection.py", "Selection.qml")
    ]


if __name__ == "__main__":
    if not __debug__:
        sys.exit("Assertions required")
    app = QGuiApplication([])
    print("Offscreen synthetic owner, Qt", qVersion())
    before = sources()
    with tempfile.TemporaryDirectory() as tmp:
        accepted = cold_start(Path(tmp), ROOT / "drafts.pairs")
        if sys.argv[1:] != ["--startup-only"]:
            assert accepted, "Full comparison tests need the approved lab fixture"
            output = Path(sys.argv[1]) if len(sys.argv) == 2 else None
            if output:
                output.mkdir()
            run(Path(tmp), output)
    assert sources() == before
    print("No changes to the test host sources")

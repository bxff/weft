"""Local package manager for the simulated reader only. It never executes a package."""

import argparse
import hashlib
import json
import os
import stat
import tempfile
from pathlib import Path

from controls import ACTIONS, BOOK, PROTOCOL, Approval, conflicts, read_regular
from tabs import require, unique_object, validate_labels

SLOTS = (1, 2)
LIMIT = 8192


def digest(data):
    return hashlib.sha256(data).hexdigest()


def unpack(data):
    require(len(data) <= LIMIT, "package exceeds 8 KiB")
    try:
        package = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object)
    except RecursionError as error:
        raise ValueError("excessive nesting") from error
    require(
        type(package) is dict
        and package.keys() == {"api", "buttons", "wat"}
        and package["api"] == PROTOCOL
        and type(package["wat"]) is str,
        "unknown package format",
    )
    code = package["wat"].encode("utf-8")
    require(0 < len(code) <= 4096, "expected 1 to 4096 bytes of Wasm text")
    buttons = package["buttons"]
    require(
        type(buttons) is list
        and len(buttons) == 2
        and all(
            type(b) is list and len(b) == 2 and type(b[1]) is str and b[1] in ACTIONS
            for b in buttons
        ),
        "expected two button labels with pin or jump effects",
    )
    validate_labels(tuple(label for label, _ in buttons))
    return Approval(BOOK, digest(code), tuple(map(tuple, buttons))), code


def private(root):
    attrs = root.lstat()
    require(
        stat.S_ISDIR(attrs.st_mode) and attrs.st_uid == os.getuid() and not attrs.st_mode & 0o077,
        "use a private lab directory",
    )


def path_for(root, slot):
    require(type(slot) is int and slot in SLOTS, "unknown slot")
    return root / f"sim-slot-{slot}"


def receipt(slot, data):
    return f"sim-review/1 {BOOK} {slot} {digest(data)}\n".encode() + data


def installed(root, slot):
    private(root)
    record = read_regular(path_for(root, slot), LIMIT + 128)
    _, _, data = record.partition(b"\n")
    require(record == receipt(slot, data), "unrecognized or damaged receipt")
    return unpack(data)


def discover(root):
    result = []
    for slot in SLOTS:
        try:
            result.append(installed(root, slot))
        except (OSError, ValueError):
            continue
    return result


def change(root, slot, data=None, approved=None):
    """One local manager at a time, separate from any running session."""
    private(root)
    target = path_for(root, slot)
    if data is None:
        installed(root, slot)
        target.unlink()
    else:
        grant, _ = unpack(data)
        require(digest(data) == approved, "review the exact package before enabling")
        try:
            installed(root, slot)  # Do not replace an unknown file.
        except FileNotFoundError:
            pass
        try:
            other, _ = installed(root, 3 - slot)
        except (FileNotFoundError, ValueError):
            pass
        else:
            require(not conflicts(grant, other), "duplicate module or button label")
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            staged = Path(tmp.name)
            try:
                tmp.write(receipt(slot, data))
                tmp.flush()
                os.fsync(tmp.fileno())
                os.replace(staged, target)
            finally:
                staged.unlink(missing_ok=True)
    fd = os.open(root, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    command = parser.add_subparsers(dest="action", required=True)
    pack = command.add_parser("pack")
    pack.add_argument("module", type=Path)
    pack.add_argument("buttons", nargs=2, metavar="LABEL=EFFECT")
    command.add_parser("inspect").add_argument("package", type=Path)
    for name in ("enable", "disable"):
        edit = command.add_parser(name)
        edit.add_argument("root", type=Path)
        edit.add_argument("slot", type=int, choices=SLOTS)
        if name == "enable":
            edit.add_argument("package", type=Path)
            edit.add_argument("approved_sha256")
    args = parser.parse_args()
    try:
        if args.action == "pack":
            program = read_regular(args.module, 4096).decode("utf-8")
            buttons = [item.rsplit("=", 1) for item in args.buttons]
            data = json.dumps({"api": PROTOCOL, "buttons": buttons, "wat": program})
            unpack((data + "\n").encode())
            print(data)
        elif args.action == "disable":
            change(args.root, args.slot)
        else:
            data = read_regular(args.package, LIMIT)
            grant, _ = unpack(data)
            if args.action == "inspect":
                print("Book", BOOK, "· API", PROTOCOL, "· reads position and its own pin")
                for label, effect in grant.buttons:
                    print(label, "→", effect)
                print("SHA-256", digest(data))
            else:
                change(args.root, args.slot, data, args.approved_sha256)
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()

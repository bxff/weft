"""Package the upstream pages for manual import. Never contacts a tablet."""
import hashlib
import json
import shutil
import subprocess
import sys
import time
from base64 import b64encode
from pathlib import Path
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parent
TESTS = ROOT / "librm_lines/tests"


def record(value):
    return {"timestamp": "1:1", "value": value}


def inspect_files(files):
    if not files:
        return []
    bindings = ROOT.parents[3] / "device/target/revisions"
    required = ("weft_revisions.js", "weft_revisions_bg.wasm")
    if not shutil.which("bun") or not all((bindings / name).is_file() for name in required):
        sys.exit("Archive creation requires Bun and the revision bindings. Run sh device/revisions/build.sh first.")
    payload = [[path.name, b64encode(data).decode("ascii")] for path, data in files.items()]
    result = subprocess.run(["bun", "--no-env-file", ROOT / "tablet-assets.ts"],
                            input=json.dumps(payload), text=True, stdout=subprocess.PIPE)
    if result.returncode:
        sys.exit("Archive preflight failed. Check the input files and rebuild the revision bindings.")
    return json.loads(result.stdout)


def attachments(root, path, names, images):
    # Resolve only exact filenames in the page's native directory, alongside
    # its .rm or in the fixture set's images/. Never guess from nearby pictures.
    found = {}
    for directory in {path.parent, path.with_suffix(""), root / "images"}:
        if directory.is_symlink():
            sys.exit(f"{path}: linked image directory {directory}")
        if not directory.is_dir():
            continue
        for image in directory.iterdir():
            if image.name not in names:
                continue
            if image.name in found or image.is_symlink() or not image.is_file():
                sys.exit(f"{path}: ambiguous or invalid image {image.name}")
            if image not in images:
                images[image] = image.read_bytes()
            found[image.name] = images[image]
    return found


def preflight(files, root, generated):
    for path in files:
        if path.is_symlink() or not path.is_file():
            sys.exit(f"{path}: expected a regular .rm file")
    scenes = {path: path.read_bytes() for path in files}
    pages, images = [], {}
    for (path, ink), names in zip(scenes.items(), inspect_files(scenes), strict=True):
        file = path.relative_to(root)
        found = attachments(root, path, names, images) if names else {}
        missing = [name for name in names if name not in found]
        if missing:
            message = f"{file}: missing {', '.join(missing)}"
            if generated:
                sys.exit(message)
            print("Excluded " + message, file=sys.stderr)
        else:
            pages.append((file, ink, found))
    if not pages:
        sys.exit("No complete pages to archive.")
    inspect_files(images)
    return pages


def package(target, generated=None, histories=False):
    if generated is None:
        examples = json.loads((ROOT / "examples.json").read_text())
        first = list(dict.fromkeys(TESTS / row["file"] for row in examples))
        files = first + sorted(set(TESTS.rglob("*.rm")) - set(first))
        if len(set(files)) != 105 or len(files) != 105:
            raise ValueError("Expected 105 distinct files")
    elif histories:
        # Iteration numbers can have gaps. A missing member of a pair
        # would put every subsequent capture against the wrong reference.
        originals = [p for p in generated.glob("*.rm") if p.stem.isdecimal()]
        originals.sort(key=lambda p: int(p.stem))
        if not 1 <= len(originals) <= 325 or len({int(p.stem) for p in originals}) != len(originals):
            sys.exit("Expected 1 to 325 distinct text histories.")
        files = [f for p in originals for f in (p, p.with_name(p.stem + "-reopened.rm"))]
        if set(files) != set(generated.glob("*.rm")):
            sys.exit("Expected a direct and a reopened page for every history.")
    else:
        files = list(generated.glob("*.rm"))
        if not 1 <= len(files) <= 650 or any(not p.stem.isdecimal() for p in files):
            raise ValueError("Expected 1 to 650 generated .rm files")
        if len({int(p.stem) for p in files}) != len(files):
            sys.exit("Duplicate generated page number.")
        files.sort(key=lambda page: int(page.stem))
    inputs = preflight(files, generated or TESTS, generated is not None)
    doc = str(uuid4())
    now = str(int(time.time() * 1000))
    metadata = {"lastOpenedPage": 0, "new": True, "parent": "", "pinned": False, "source": "",
                "type": "DocumentType", "version": 3, "visibleName": target.stem,
                "lastModified": now, "createdTime": now}
    pages = []
    with ZipFile(target, "x", compression=ZIP_DEFLATED) as archive:
        for i, (_, ink, images) in enumerate(inputs):
            page = str(uuid4())
            pages.append({"id": page, "idx": record(chr(98 + i // 26) + chr(97 + i % 26)), "template": record("Blank")})
            archive.writestr(f"{doc}/{page}.rm", ink)
            for name, data in images.items():
                archive.writestr(f"{doc}/{page}/{name}", data)
        content = {
            "fileType": "notebook", "formatVersion": 2, "orientation": "portrait",
            "pageCount": len(pages), "pageTags": [], "tags": [], "sizeInBytes": "0",
            "cPages": {"lastOpened": record(pages[0]["id"]), "pages": pages,
                       "original": {"timestamp": "0:0", "value": -1},
                       "uuids": [{"first": str(uuid4()), "second": 1}]},
        }
        archive.writestr(doc + ".metadata", json.dumps(metadata))
        archive.writestr(doc + ".content", json.dumps(content))
    for i, (file, _, _) in enumerate(inputs, 1):
        print(i, file, sep="\t")


def verify(order, first, second):
    from PIL import Image

    pages = {}
    for line in order.read_text().splitlines():
        number, file = line.split("\t")
        if file in pages:
            raise ValueError(f"Duplicate page mapping for {file}")
        pages[file] = f"{int(number):03d}.png"
    rows = json.loads((ROOT / "paper-pro/captures.json").read_text())
    if len(rows) != 57 or len({pages[row["file"]] for row in rows}) != len(rows):
        raise ValueError("Expected 57 distinct ink pages")
    for row in rows:
        name = pages[row["file"]]
        if (first / name).samefile(second / name):
            raise ValueError(f"{name}: expected independent captures")
        for folder in (first, second):
            with Image.open(folder / name) as frame:
                if frame.size != (1632, 2154) or frame.format != "PNG" or frame.mode not in ("RGB", "RGBA"):
                    raise ValueError(f"{name}: expected a 1632 × 2154 RGB or RGBA PNG")
                if frame.mode == "RGBA" and frame.getextrema()[3] != (255, 255):
                    raise ValueError(f"{name}: non-opaque frame")
                crop = frame.crop((125, row["top"], 1530, 1990)).convert("RGB")
                if hashlib.sha256(crop.tobytes()).hexdigest() != row["sha256"]:
                    raise ValueError(f"{folder / name}: capture differs for {row['file']}")
    print(f"Verified both tablet captures for {len(rows)} ink pages")


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "--verify":
        verify(*map(Path, sys.argv[2:]))
    elif len(sys.argv) == 4 and sys.argv[1] in ("--generated", "--histories"):
        package(Path(sys.argv[3]), Path(sys.argv[2]), histories=sys.argv[1] == "--histories")
    elif len(sys.argv) == 2 and not sys.argv[1].startswith("--"):
        package(Path(sys.argv[1]))
    else:
        sys.exit("Usage: tablet.py OUTPUT.rmdoc | (--generated | --histories) DIR OUTPUT.rmdoc | --verify ORDER.tsv FIRST SECOND")

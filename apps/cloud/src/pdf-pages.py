"""Inspect a PDF in a short-lived process. Only page fingerprints leave it."""
import hashlib
import io
import json
import sys
from decimal import Decimal

# Set limits before loading a PDF, including its compressed object streams.
if sys.platform != "win32":
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (10, 10))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (384 << 20, 384 << 20))

try:
    import pikepdf as pdf
except ImportError:
    sys.exit(69)


class Unmatchable(Exception):
    """The page depends on context outside its own renderable object graph."""


INHERITED = ("/Resources", "/MediaBox", "/CropBox", "/Rotate")
# These catalog entries control navigation, metadata or document structure.
# Forms, optional-content layers, scripts and unknown extensions need review.
NON_RENDERING = {"/Type", "/Pages", "/Metadata", "/Lang", "/PageLabels", "/Outlines",
                 "/PageLayout", "/PageMode", "/StructTreeRoot", "/MarkInfo"}
GLOBAL_RENDERING = {"/Version", "/ViewerPreferences", "/OutputIntents"}


def digest(tag, *parts):
    result = hashlib.sha256(tag)
    for part in parts:
        result.update(len(part).to_bytes(8, "big"))
        result.update(part)
    return result.digest()


def inspect(document, max_pages):
    if document.is_encrypted:
        raise ValueError("encrypted")
    catalog = document.Root
    if catalog.get("/Type") != pdf.Name.Catalog:
        raise ValueError("missing catalog")
    # Hash the resolved object graph rather than document-local object numbers.
    # Memoization keeps a font or image shared across hundreds of pages cheap.
    cache = {}
    active = set()

    def value_hash(value, depth=0):
        if depth > 100:
            raise Unmatchable()
        ref = value.objgen if isinstance(value, pdf.Object) and value.is_indirect else None
        if ref in cache:
            return cache[ref]
        if ref in active:
            raise Unmatchable()
        if ref:
            active.add(ref)
        try:
            if isinstance(value, (pdf.Dictionary, pdf.Stream)):
                if value.get("/Type") in (pdf.Name.Page, pdf.Name.Pages, pdf.Name.Catalog):
                    raise Unmatchable()
                if isinstance(value, pdf.Stream):
                    if "/F" in value or "/Ref" in value:
                        raise Unmatchable()  # external stream / reference XObject
                    result = digest(b"stream", fields_hash(value, depth, {"/Length"}), value.read_raw_bytes())
                else:
                    result = fields_hash(value, depth)
            elif isinstance(value, pdf.Array):
                result = digest(b"array", *(value_hash(item, depth + 1) for item in value))
            elif isinstance(value, pdf.String):
                result = digest(b"string", bytes(value))
            elif isinstance(value, pdf.Name):
                result = digest(b"name", bytes(value))
            elif value is None or isinstance(value, bool):
                result = digest(b"literal", str(value).encode())
            elif isinstance(value, (int, Decimal)):
                result = digest(b"number", str(value).encode())
            else:
                raise Unmatchable()
        finally:
            if ref:
                active.remove(ref)
        if ref:
            cache[ref] = result
        return result

    def fields_hash(fields, depth, exclude=()):
        entries = (digest(b"entry", key.encode(), value_hash(fields[key], depth + 1))
                   for key in sorted(fields.keys()) if key not in exclude)
        return digest(b"dictionary", *entries)

    # Typeset papers commonly carry named destinations and an initial view.
    # Neither paints the page. A page with annotations can consult those
    # destinations, so leave it for review when there is a destination table.
    ignored = set(NON_RENDERING)
    named_destinations = "/Dests" in catalog
    ignored.add("/Dests")
    names = catalog.get("/Names")
    if isinstance(names, pdf.Dictionary) and not set(names.keys()) - {"/Dests"}:
        named_destinations |= "/Dests" in names
        ignored.add("/Names")
    start = catalog.get("/OpenAction")
    if isinstance(start, pdf.Array) or (isinstance(start, pdf.Dictionary)
            and start.get("/S") == pdf.Name.GoTo and not set(start.keys()) - {"/S", "/D", "/Type"}):
        ignored.add("/OpenAction")
    global_hash = None
    if not set(catalog.keys()) - ignored - GLOBAL_RENDERING:
        try:
            global_hash = digest(b"document", document.pdf_version.encode(),
                                 fields_hash(catalog, 0, ignored))
        except Unmatchable:
            pass

    pages = []
    seen = set()

    def visit(node, parent, inherited, depth):
        if (depth > 100 or not isinstance(node, pdf.Dictionary) or not node.is_indirect
                or node.objgen in seen or len(seen) > max_pages * 4):
            raise ValueError("invalid page tree")
        seen.add(node.objgen)
        if parent and ("/Parent" not in node or node.Parent.objgen != parent):
            raise ValueError("incorrect page parent")
        effective = {**inherited, **{key: node[key] for key in INHERITED if key in node}}
        if node.get("/Type") == pdf.Name.Pages:
            if not isinstance(node.get("/Kids"), pdf.Array):
                raise ValueError("invalid page tree children")
            before = len(pages)
            for child in node.Kids:
                visit(child, node.objgen, effective, depth + 1)
            if node.get("/Count") != len(pages) - before:
                raise ValueError("incorrect page count")
            return
        if node.get("/Type") != pdf.Name.Page or len(pages) >= max_pages:
            raise ValueError("invalid page or excessive page count")
        box = effective.get("/MediaBox")
        for bounds in (box, effective.get("/CropBox", box)):
            if (not isinstance(bounds, pdf.Array) or len(bounds) != 4
                    or not all(type(n) in (int, Decimal) for n in bounds)
                    or bounds[0] == bounds[2] or bounds[1] == bounds[3]):
                raise ValueError("invalid page dimensions")
        rotation = effective.get("/Rotate", 0)
        if type(rotation) != int or rotation % 90:
            raise ValueError("invalid page rotation")
        if "/Resources" in effective and not isinstance(effective["/Resources"], pdf.Dictionary):
            raise ValueError("invalid page resources")
        contents = node.get("/Contents")
        if contents is not None and not isinstance(contents, pdf.Stream):
            if not isinstance(contents, pdf.Array) or not all(isinstance(c, pdf.Stream) for c in contents):
                raise ValueError("invalid page contents")
        page_hash = None
        if global_hash and not (named_destinations and "/Annots" in node):
            # A page may inherit its geometry/resources at any tree depth.
            fields = {key: val for key, val in node.items() if key != "/Parent"}
            fields.update(effective)
            fields.setdefault("/CropBox", box)
            fields.setdefault("/Rotate", 0)
            try:
                page_hash = digest(b"page", global_hash, fields_hash(fields, 0)).hex()
            except Unmatchable:
                pass
        pages.append(page_hash)
        # A blank or self-contained page can omit its resource dictionary.
        # Supply the empty default before qpdf checks its content streams.
        if "/Resources" not in effective:
            node.Resources = pdf.Dictionary()

    visit(catalog.Pages, None, {}, 0)
    if not pages or document.get_warnings():
        raise ValueError("empty or damaged PDF")
    # qpdf resolves malformed filters/stream lengths lazily. Validate them
    # before admitting the source. Older distro bindings call this check().
    check = getattr(document, "check_pdf_syntax", None) or document.check
    if check():
        raise ValueError("invalid PDF streams")
    return pages


try:
    with pdf.Pdf.open(io.BytesIO(sys.stdin.buffer.read()), attempt_recovery=False,
                      inherit_page_attributes=False) as document:
        print(json.dumps(inspect(document, int(sys.argv[1]))))
except (pdf.PdfError, ValueError, TypeError, AttributeError, KeyError, RuntimeError,
        OverflowError, MemoryError, RecursionError):
    sys.exit(65)

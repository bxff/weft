"""Compare generated Weft columns with complete saves from a local reference reader."""

from collections import Counter
import base64
import hashlib
import json
import os

HEADER = b"reMarkable .lines file, version=6          "
RECORDS = "ink::native::tests::histories::columns::native_record_histories"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def load_json(data):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), "Duplicate JSON field")
        return obj
    return json.loads(data, object_pairs_hook=unique)


def read_rows(data, count, name):
    lines = data.splitlines()
    require(data.endswith(b"\n") and len(lines) == count, f"Incomplete or extra {name}")
    rows = list(map(load_json, lines))
    require(all(isinstance(row, dict) for row in rows), f"Invalid {name}")
    return rows


def summary(lines, expected, name):
    require([line for line in lines if line.startswith("checked ")] == [expected],
            f"Missing {name} summary: {expected}")


def records(binary, export, first, count, run, rust_cases):
    output = rust_cases(binary, RECORDS, first, count, run, WEFT_RECORD_EXPORT=str(export))
    summary(output, f"checked {count} native record histories, first seed {first}", "record")
    data = export.read_bytes()
    rows = read_rows(data, count, "column export")
    numbers = {"word", "gap", "clock", "origin", "layout"}
    flags = {"bold", "right", "anchor", "heading", "photo", "pen", "erased"}
    for seed, row in enumerate(rows, first):
        require(row.keys() == {"seed", "column", "raw", "checkpoint", "left", "right", "joined"}
                and row["seed"] == str(seed), f"Wrong column at seed {seed}")
        c = row["column"]
        require(isinstance(c, dict) and c.keys() == numbers | flags
                and all(type(c[k]) is int and 0 <= c[k] < 2**64 for k in numbers)
                and all(type(c[k]) is bool for k in flags), f"Invalid column at seed {seed}")
        # Validate the exported bytes even on runs without a reference reader.
        check_column(row, row["checkpoint"], row["joined"], rewritten=False)
    return rows, hashlib.sha256(data).hexdigest()


def page(encoded, label, *, column=True):
    """Preserve every frame in order. Check save and merge counts separately."""
    require(isinstance(encoded, str) and 0 < len(encoded) < 90000, f"{label}: missing page")
    data = base64.b64decode(encoded, validate=True)
    require(data.startswith(HEADER) and len(data) < 65536, f"{label}: expected a generated page")
    cursor = len(HEADER)
    values, kinds = [], []
    counters = None
    while cursor < len(data):
        frame = data[cursor:cursor + 8]
        require(len(frame) == 8, f"{label}: incomplete frame")
        body = cursor + 8 + frame[4]
        end = body + int.from_bytes(frame[:4], "little")
        require(body < end <= len(data), f"{label}: truncated record")
        kinds.append(frame[7])
        if frame[7] == 10:
            # In these fixtures the first two statistics count native saves
            # and merges. Do not mask the rest of this record or its header.
            payload = data[body:end]
            require(counters is None and len(payload) >= 10 and payload[0:10:5] == b"\x14\x24",
                    f"{label}: invalid page statistics")
            counters = tuple(int.from_bytes(payload[n:n + 4], "little") for n in (1, 6))
            values.append((data[cursor:body], payload[10:]))
        else:
            values.append(data[cursor:end])
        cursor = end
    require(counters is not None and kinds.count(7) == int(column)
            and kinds.count(9) == kinds.count(0) == 1 and {1, 2, 4} <= set(kinds),
            f"{label}: incomplete generated page")
    return values, counters, kinds


def column_text(frame, seed):
    """These small columns use writer 1 from clock 14 for text and writer 2
    for formatting. Saves can split the run but cannot delete or renumber it."""
    error = f"Changed or missing literal at seed {seed}"

    def field(data, tag):
        require(len(data) >= 5 and data[0] == tag, error)
        end = 5 + int.from_bytes(data[1:5], "little")
        require(end <= len(data), error)
        return data[5:end], data[end:]

    root = frame[8 + frame[4]:]
    require(root.startswith(b"\x1f\0\0"), error)
    body, _ = field(root[3:], 0x2c)
    text, _ = field(body, 0x1c)
    rows, tail = field(text, 0x1c)
    require(not tail and rows and 0 < rows[0] < 128, error)
    count, rows = rows[0], rows[1:]
    parts, formats, clock = [], [], 14
    for _ in range(count):
        row, rows = field(rows, 0x0c)
        if row.startswith(b"\x2f\x02"):
            formats.append(row)
            continue
        # Literal IDs and links all fit in one byte in this generator.
        prior = (0, 0) if clock == 14 else (1, clock - 1)
        require(row.startswith(bytes([0x2f, 1, clock, 0x3f, *prior, 0x4f, 0, 0, 0x54, 0, 0, 0, 0])), error)
        value, rest = field(row[14:], 0x6c)
        require(not rest and 3 <= len(value) < 128 and value[:2] == bytes([len(value) - 2, 1]), error)
        part = value[2:].decode("utf-8")
        parts.append(part)
        clock += len(part.encode("utf-16-le")) // 2
    require(not rows and parts, error)
    return "".join(parts), formats


def check_column(row, original, merged, *, rewritten=True):
    seed = row["seed"]
    raw, counters, kinds = page(row["raw"], seed)
    word, formats = column_text(raw[kinds.index(7)], seed)
    c = row["column"]
    style = 1 if c["bold"] else 3
    suffix = b"\x54\0\0\0\0\x6c\x07\0\0\0\0\x01\x24"
    require(len(formats) == 2 and all(marker.endswith(suffix + (style + i).to_bytes(4, "little"))
                                     for i, marker in enumerate(formats)), f"Invalid style at seed {seed}")
    expected = formats
    if rewritten and c["origin"] > c["clock"]:
        # The archived writer omits the unavailable closer and replaces the
        # opener with a one-clock deletion, preserving its ID and both links.
        expected = [formats[0][:-(len(suffix) + 4)] + b"\x54\x01\0\0\0"]
    require(0 < c["gap"] < len(word.encode("utf-16-le")) // 2, f"Invalid literal gap at seed {seed}")
    require(kinds.count(14) == kinds.count(15) == int(c["photo"])
            and kinds.count(5) == int(c["pen"] or c["anchor"]), f"Missing source drawing at seed {seed}")

    def drawings(frames, types):
        # Include duplicates, authors, placements, coordinates and photo bindings.
        return Counter(frame for frame, kind in zip(frames, types) if kind in (5, 14, 15))

    def result(encoded):
        frames, _, types = page(encoded, seed)
        text, styles = column_text(frames[types.index(7)], seed)
        require(text == word, f"Changed literal at seed {seed}")
        require(styles == expected, f"Changed style or tombstone at seed {seed}")
        return drawings(frames, types)

    wanted = drawings(raw, kinds)
    require(result(original) == wanted, f"Changed original drawing at seed {seed}")
    for writer, key in enumerate(("left", "right"), 1):
        frames, stats, types = page(row[key], seed)
        # Each branch appends one pen to layer 11 under its own author.
        require(frames[:-1] == raw and stats == counters and types[-1] == 5
                and frames[-1][8:13] == bytes([0x1f, 0, 11, 0x2f, writer]),
                f"Expected one appended pen by writer {writer} at seed {seed}")
        wanted[frames[-1]] += 1
    require(result(merged) == wanted, f"Changed merged drawing at seed {seed}")


def check_observations(rows, data):
    """Match the independent frozen saves with this run's generated inputs."""
    saved = read_rows(data, len(rows), "native observations")
    for row, obs in zip(rows, saved, strict=True):
        seed = row["seed"]
        require(obs.keys() == {"seed", "raw", "first", "again", "merged"}
                and obs["seed"] == seed and obs["raw"] == row["raw"],
                f"Wrong observations at seed {seed}")
        saves, merges = page(obs["raw"], seed)[1]
        first, again, merged = [page(obs[k], seed) for k in ("first", "again", "merged")]
        require([first[1], again[1], merged[1]] ==
                [(saves + 1, merges), (saves + 2, merges), (saves + 1, merges + 1)],
                f"Wrong archived save or merge count at seed {seed}")
        require(first[0] == again[0], f"Changed archived resave at seed {seed}")
        check_column(row, obs["first"], obs["merged"])


def replay_requests(rows, data):
    keys = [row["seed"] + "/" + k for row in rows for k in ("first", "again", "merged")]
    requests = read_rows(data, len(keys), "replays")
    for key, request in zip(keys, requests, strict=True):
        require(request.keys() == {"id", "pages"} and request["id"] == key
                and type(request["pages"]) is list and len(request["pages"]) == 1,
                f"Expected exactly one replay for {key}")
    for i, row in enumerate(rows):
        first, again, merged = (r["pages"][0] for r in requests[3 * i:3 * i + 3])
        check_column(row, first, merged)
        require(page(first, row["seed"])[0] == page(again, row["seed"])[0],
                f"Changed replayed resave at seed {row['seed']}")
    return requests


def exchange(reader, directory, stage, requests, run):
    """Run a trusted local adapter over disposable pages. Require every reply."""
    source = directory / (stage + ".in")
    target = directory / (stage + ".out")
    with source.open("x") as out:
        for row in requests:
            print(json.dumps(row), file=out)
    digest = hashlib.sha256(source.read_bytes()).digest()
    env = {k: v for k, v in os.environ.items() if not k.startswith("WEFT_")}
    run([reader, source, target], env)
    require(hashlib.sha256(source.read_bytes()).digest() == digest, "Reader changed its input")
    replies = {}
    with target.open("rb") as stream:
        for row in requests:
            key = row["id"]
            line = stream.readline(100000)
            require(line.endswith(b"\n"), f"{stage} {key}: missing reply")
            response = load_json(line)
            require(isinstance(response, dict) and response.keys() == {"id", "page"}
                    and response["id"] == key and key not in replies,
                    f"{stage} {key}: wrong reply")
            saved = response["page"]
            _, before, _ = page(row["pages"][0], key)
            _, after, _ = page(saved, key)
            require(after == (before[0] + 1, before[1] + len(row["pages"]) - 1),
                    f"{stage} {key}: wrong save or merge count")
            replies[key] = saved
        require(not stream.read(1), f"{stage}: extra reply")
    return replies


def compare_records(reader, binary, rows, directory, first, run, rust_cases):
    def request(seed, name, *inputs):
        return {"id": f"{seed}/{name}", "pages": inputs}

    def same(seed, name, expected, actual):
        a = page(expected, seed)[0]
        b = page(actual, seed)[0]
        require(a == b, f"Native writer disagreed at seed {seed} ({name})")

    requests = []
    for row in rows:
        seed = row["seed"]
        for name, keys in (("original", ["raw"]), ("checkpoint", ["checkpoint"]),
                           ("forward", ["left", "right"]), ("reverse", ["right", "left"]),
                           ("joined", ["joined"])):
            requests.append(request(seed, name, *(row[k] for k in keys)))
    saved = exchange(reader, directory, "read", requests, run)
    requests = []
    for row in rows:
        seed = row["seed"]
        original = saved[seed + "/original"]
        merged = saved[seed + "/forward"]
        same(seed, "checkpoint", original, saved[seed + "/checkpoint"])
        for name in ("reverse", "joined"):
            same(seed, name, merged, saved[seed + "/" + name])
        # A reader that answers every merge with the same first input
        # cannot prove that both independent pen additions survived.
        check_column(row, original, merged)
        requests.extend([request(seed, "again", original), request(seed, "merged_again", merged)])
    second = exchange(reader, directory, "resave", requests, run)
    inputs = directory / "observations.jsonl"
    outputs = directory / "replayed.jsonl"
    with inputs.open("x") as stream:
        for row in rows:
            seed = row["seed"]
            original = saved[seed + "/original"]
            again = second[seed + "/again"]
            merged = saved[seed + "/forward"]
            same(seed, "resave", original, again)
            same(seed, "merged resave", merged, second[seed + "/merged_again"])
            print(json.dumps(dict(seed=seed, raw=row["raw"], first=original,
                                  again=again, merged=merged)), file=stream)
    count = len(rows)
    output = rust_cases(binary, RECORDS, first, count, run, WEFT_RECORD_OBSERVATIONS=str(inputs),
                        WEFT_AFTER_REWRITE=str(outputs))
    summary(output, f"checked {count} native rewrites, first seed {first}", "rewrite")
    requests = replay_requests(rows, outputs.read_bytes())
    replies = exchange(reader, directory, "return", requests, run)
    for row in rows:
        seed = row["seed"]
        for name, expected in (("first", saved[seed + "/original"]), ("again", second[seed + "/again"]),
                               ("merged", saved[seed + "/forward"])):
            same(seed, "return " + name, expected, replies[seed + "/" + name])

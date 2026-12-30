"""Data-only workbook extension. Run as a child to propose section names."""

import json
import re
import sys
from dataclasses import dataclass

MAX_BYTES = 4096


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate field")
    return result


def text(value, limit):
    require(
        isinstance(value, str)
        and 0 < len(value) <= limit
        and value == value.strip()
        and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ,.'?-]*", value),
        "expected short plain text",
    )
    return value


def validate_labels(names):
    require(isinstance(names, tuple) and 2 <= len(names) <= 4, "expected 2 to 4 tabs")
    require(len({text(name, 12).casefold() for name in names}) == len(names), "ambiguous tab")


@dataclass(frozen=True)
class Tab:
    label: str
    prompt: str
    paper: str


@dataclass(frozen=True)
class Book:
    title: str
    tabs: tuple[Tab, ...]


def decode(data: bytes) -> Book:
    require(len(data) <= MAX_BYTES, "manifest too large")
    try:
        book = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object)
    except RecursionError as error:
        raise ValueError("manifest nested too deeply") from error
    require(
        isinstance(book, dict)
        and book.keys() == {"format", "title", "tabs"}
        and book["format"] == "weft.tabs/1",
        "unknown format",
    )
    tabs = book["tabs"]
    require(isinstance(tabs, list) and 2 <= len(tabs) <= 4, "expected 2 to 4 tabs")
    result = []
    for tab in tabs:
        require(
            isinstance(tab, dict) and tab.keys() == {"label", "prompt", "paper"},
            "unknown tab shape",
        )
        require(tab["paper"] in ("lines", "dots", "tasks"), "unknown paper")
        result.append(Tab(tab["label"], text(tab["prompt"], 52), tab["paper"]))
    validate_labels(tuple(tab.label for tab in result))
    return Book(text(book["title"], 24), tuple(result))


if __name__ == "__main__":
    book = decode(sys.stdin.buffer.read(MAX_BYTES + 1))
    json.dump([tab.label for tab in book.tabs], sys.stdout)

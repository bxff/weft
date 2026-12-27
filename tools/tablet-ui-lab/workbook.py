"""Compile an approved local manifest to a *new* PDF. Never import or sync it."""

import argparse
from io import BytesIO
from pathlib import Path

from reportlab.pdfgen.canvas import Canvas
from tabs import MAX_BYTES, decode

WIDTH, HEIGHT = 600, 800
LEFT, RIGHT = 54, 546
# Readers can enlarge PDF link hit boxes. Leave space between visible targets.
GAP = 24


def fitted(canvas, value, font, size, width):
    canvas.setFont(font, min(size, width / canvas.stringWidth(value, font, 1)))


def paper(canvas, style):
    canvas.setStrokeGray(0.62)
    canvas.setLineWidth(0.65)
    if style == "dots":
        canvas.setFillGray(0.54)
        for y in range(560, 69, -14):
            for x in range(LEFT, RIGHT + 1, 14):
                canvas.circle(x, y, 0.85, fill=1, stroke=0)
        return

    if style == "tasks":
        canvas.setFont("Helvetica-Bold", 10)
        for x, label in ((LEFT, "TASK"), (366, "OWNER"), (474, "DUE")):
            canvas.drawString(x, 559, label)
        for x in (355, 463):
            canvas.line(x, 551, x, 83)
    for y in range(551, 82, -36):
        canvas.line(LEFT, y, RIGHT, y)
        if style == "tasks" and y > 83:
            canvas.setStrokeGray(0.2)
            canvas.rect(LEFT, y - 24, 12, 12)
            canvas.setStrokeGray(0.62)


def render(data: bytes) -> bytes:
    book = decode(data)
    output = BytesIO()
    canvas = Canvas(output, pagesize=(WIDTH, HEIGHT), invariant=True)
    canvas.setTitle(book.title)
    canvas.setAuthor("Weft")
    count = len(book.tabs)
    for page, tab in enumerate(book.tabs):
        canvas.bookmarkPage(str(page), fit="Fit")
        fitted(canvas, book.title, "Helvetica-Bold", 16, 280)
        canvas.drawString(LEFT, 750, book.title)
        canvas.setFont("Helvetica", 12)
        canvas.drawString(360, 750, "Date")
        canvas.line(398, 747, RIGHT, 747)

        width = (RIGHT - LEFT - GAP * (count - 1)) / count
        for index, target in enumerate(book.tabs):
            x = LEFT + index * (width + GAP)
            bounds = (x, 680, x + width, 722)
            canvas.setFillGray(0.1)
            canvas.rect(x, 680, width, 42, fill=int(index == page))
            if index != page:
                canvas.linkRect("", str(index), bounds, thickness=0)
            else:
                canvas.setFillGray(1)
            fitted(canvas, target.label, "Helvetica-Bold", 14, width - 16)
            canvas.drawCentredString(x + width / 2, 696, target.label)

        canvas.setFillGray(0.08)
        canvas.setFont("Times-Bold", 38)
        canvas.drawString(LEFT - 1, 622, tab.label)
        fitted(canvas, tab.prompt, "Helvetica", 15, RIGHT - LEFT)
        canvas.drawString(LEFT, 594, tab.prompt)
        paper(canvas, tab.paper)
        canvas.setFillGray(0.25)
        canvas.setFont("Helvetica", 11)
        canvas.drawString(LEFT, 38, "Tap a tab to change sections.")
        canvas.drawRightString(RIGHT, 38, f"{page + 1:02}  /  {count:02}")
        canvas.showPage()
    canvas.save()
    return output.getvalue()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with args.manifest.open("rb") as source:
        pdf = render(source.read(MAX_BYTES + 1))
    with args.output.open("xb") as destination:
        destination.write(pdf)

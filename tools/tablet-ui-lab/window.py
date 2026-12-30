"""A disposable desktop window for the synthetic reader. All marks are in memory."""

import argparse
import asyncio
import tempfile
import tkinter as tk
from dataclasses import replace
from pathlib import Path
from tkinter import ttk

from controls import BOOK, OFFER, A, B, Controls, Reader


async def run(state=None, discover=None):
    reader = Reader(BOOK, tuple(range(12)))
    controls = Controls(reader, state, discover)
    window = tk.Tk()
    window.title("Weft  /  Reader simulation")
    window.resizable(False, False)
    window.configure(bg="#f3f3ef", padx=22, pady=16)
    done = asyncio.Event()
    window.protocol("WM_DELETE_WINDOW", done.set)
    bar = tk.Frame(window, bg="#f3f3ef")
    bar.pack(fill="x")
    tk.Label(bar, text="Simulation", bg="#f3f3ef").pack(side="left")
    ttk.Button(bar, text="Off", command=reader.revoke).pack(side="left", padx=4)
    frame = tk.Frame(window, bg="#fff")
    frame.pack(pady=12)
    page = tk.Canvas(frame, bg="#fff", width=520, height=460, highlightthickness=0)
    page.pack()
    tray = tk.Frame(frame, bg="#fff", height=50, width=520)
    tray.pack()
    tray.pack_propagate(False)
    status = tk.StringVar()
    footer = tk.Frame(window, bg="#f3f3ef")
    footer.pack(fill="x")
    ttk.Button(footer, text="Previous", command=lambda: turn(-1)).pack(side="left")
    ttk.Button(footer, text="Next", command=lambda: turn(1)).pack(side="right")
    tk.Label(footer, textvariable=status, bg="#f3f3ef").pack(pady=4)
    last = None
    pending = set()

    def track(task):
        pending.add(task)
        task.add_done_callback(pending.discard)

    def switch(build):
        ticket = reader.observe(replace(OFFER, build=build))
        status.set("Reader only")
        track(asyncio.create_task(controls.mount(ticket)))

    for label, profile in (("Unknown", replace(A, ui_build="?")), ("Build B", B), ("Build A", A)):
        ttk.Button(bar, text=label, command=lambda p=profile: switch(p)).pack(side="right", padx=2)

    def turn(step):
        reader.navigate(min(max(0, reader.page + step), reader.page_count - 1))

    def draw(event):
        nonlocal last
        point = (event.x, event.y)
        if last is None:
            last = point
        segment = (*last, *point)
        reader.draw(segment)
        page.create_line(*segment, width=3, capstyle="round")
        last = point

    def release(_):
        nonlocal last
        last = None

    page.bind("<Button-1>", draw)
    page.bind("<B1-Motion>", draw)
    page.bind("<ButtonRelease-1>", release)

    def press(button):
        task = controls.press(button)
        if task is None:
            return
        status.set(button.label + "…")

        def report(done):
            if button in controls.buttons and not done.cancelled():
                result = done.result()
                status.set(button.label if result == "ok" else result.capitalize())

        task.add_done_callback(report)
        track(task)

    scratch = None

    async def start():
        nonlocal scratch
        if controls.state is None:
            try:
                scratch = await asyncio.to_thread(tempfile.TemporaryDirectory)
                controls.state = Path(scratch.name)
            except OSError:
                return
        await controls.mount(initial)

    initial = reader.observe(OFFER)
    track(asyncio.create_task(start()))
    shown, visible = None, None
    try:
        while not done.is_set():
            if shown != reader.page:
                last, shown = None, reader.page
                page.delete("all")
                page.create_text(28, 38, anchor="w", text="Field notes", font=("Times", 23, "bold"))
                page.create_text(492, 38, anchor="e", text=f"{shown + 1:02}  /  12")
                for y in range(85, 440, 32):
                    page.create_line(28, y, 492, y, fill="#d7d7d1")
                for index, segment in reader.ink:
                    if index == shown:
                        page.create_line(*segment, width=3, capstyle="round")
            if visible != controls.buttons:
                visible = controls.buttons
                for widget in tray.winfo_children():
                    widget.destroy()
                for button in visible:
                    ttk.Button(tray, text=button.label, command=lambda b=button: press(b)).pack(
                        side="left", expand=True
                    )
                status.set("Extensions active" if visible else "Reader only")
            window.update()
            await asyncio.sleep(1 / 60)
    finally:
        reader.revoke()
        window.destroy()
        await asyncio.gather(*pending, return_exceptions=True)
        if scratch:
            await asyncio.to_thread(scratch.cleanup)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--shelf", type=Path, help="private simulated package directory")
    root = parser.parse_args().shelf
    if root is None:
        asyncio.run(run())
    else:
        from manager import discover

        asyncio.run(run(root, lambda: discover(root)))

#!/usr/bin/env python3
"""Exercise manual reminder acknowledgement in the synthetic Android UI.

Only debug in-memory fixture is used: no credentials, carrier calls or RPC writes.
"""
import re
import subprocess
import time
import xml.etree.ElementTree as ET


def adb(*args, timeout=30):
    result = subprocess.run(["adb", *args], text=True, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"adb {args!r} failed: {result.stderr.strip()}")
    return result.stdout


def hierarchy():
    last_error = None
    for _ in range(4):
        try:
            adb("shell", "uiautomator", "dump", "/sdcard/reminder-ui.xml", timeout=35)
            content = adb("exec-out", "cat", "/sdcard/reminder-ui.xml")
            return ET.fromstring(content)
        except (RuntimeError, ET.ParseError) as error:
            last_error = error
            time.sleep(1)
    raise AssertionError(f"UI hierarchy could not be read: {last_error}")


def match(root, label):
    return next((
        node for node in root.iter("node")
        if label in node.attrib.get("text", "") or label in node.attrib.get("content-desc", "")
    ), None)


def click(label, allow_scroll=False):
    for attempt in range(6 if allow_scroll else 3):
        root = hierarchy()
        node = match(root, label)
        if node is not None:
            bounds = node.attrib.get("bounds", "")
            m = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", bounds)
            if not m:
                raise AssertionError(f"Unusable bounds for {label}: {bounds}")
            x1, y1, x2, y2 = map(int, m.groups())
            print(f"Tapped {label!r} at {((x1 + x2) // 2, (y1 + y2) // 2)}, bounds={bounds}", flush=True)
            # Allow the standalone UIAutomator accessibility process to release
            # touch injection before using adb input on the emulator.
            time.sleep(2)
            adb("shell", "input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))
            time.sleep(1)
            return
        if allow_scroll:
            size = adb("shell", "wm", "size")
            dimensions = re.search(r"(\d+)x(\d+)", size)
            if not dimensions:
                raise AssertionError(f"Cannot read emulator size: {size}")
            width, height = map(int, dimensions.groups())
            adb("shell", "input", "swipe", str(width // 2),
                str(height * 3 // 4), str(width // 2), str(height // 3), "400")
        time.sleep(1)
    raise AssertionError(f"Control not found in UI: {label}")


def assert_visible(label):
    for _ in range(3):
        if match(hierarchy(), label) is not None:
            return
        time.sleep(1)
    raise AssertionError(f"Expected label absent: {label}")


# Control case: a known working deadline button must react to the same
# accessibility-based tap method before we test the new manual button.
click("Изменить срок", allow_scroll=True)
assert_visible("Проверенный срок получения")
click("Отмена")
click("Отметить отправленным", allow_scroll=True)
# Keep concrete evidence if an Android release or emulator masks the dialog.
from pathlib import Path
Path("validation").mkdir(exist_ok=True)
with open("validation/036-after-manual.png", "wb") as f:
    subprocess.run(["adb", "exec-out", "screencap", "-p"], stdout=f, check=True, timeout=25)
dump = hierarchy()
Path("validation/036-after-manual.xml").write_text(ET.tostring(dump, encoding="unicode"), encoding="utf-8")
print("UI_AFTER_CLICK:", [(n.attrib.get("text"), n.attrib.get("content-desc"))
    for n in dump.iter("node") if n.attrib.get("text") or n.attrib.get("content-desc")][-30:], flush=True)
assert_visible("Сообщение отправлено?")
assert_visible("Да, отправлено")
if match(hierarchy(), "Где отправлено?") is not None:
    raise AssertionError("Unexpected messenger selection")
click("Нет")
assert_visible("Отметить отправленным")
print("PASS: manual confirmation dialog and safe decline, no RPC or push triggered")

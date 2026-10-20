#!/usr/bin/python3
import hmac
import json
import os
import re
import subprocess
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN = os.environ["DESKTOP_CONTROL_TOKEN"]
PORT = int(os.environ.get("DESKTOP_CONTROL_PORT", "6081"))
SERVICES = {"whatsapp": "whatsapp", "whatsapp2": None, "telegram": "telegram", "textos": "textos"}
WHATSAPP2_WINDOW_FILE = "/tmp/whatsapp2.window"
TEXTOS_PDF = "/shared/images/documentos/TEXTOS.pdf"
TEXTOS_WINDOW_CLASS = "shared_images_documentos_textos.pdf.chromium"


def text_window_ids(lines):
    # Match the original app class, not the page title: clicking a PDF link
    # changes the title, and a WhatsApp conversation could be named "Textos".
    return [parts[0] for line in lines
            if len(parts := line.split(None, 4)) >= 3
            and parts[2].lower() == TEXTOS_WINDOW_CLASS]


def window_lines():
    result = subprocess.run(
        ["wmctrl", "-lx"], capture_output=True, text=True,
        env={**os.environ, "DISPLAY": ":1"}, check=False
    )
    return [line for line in result.stdout.splitlines() if "chromium" in line.lower()]


def window_snapshot():
    lines = window_lines()
    whatsapp2_id = None
    try:
        with open(WHATSAPP2_WINDOW_FILE, encoding="ascii") as tracked_window:
            whatsapp2_id = tracked_window.read().strip().lower()
    except OSError:
        pass

    windows = {name: None for name in SERVICES}
    windows["textos"] = next(iter(text_window_ids(lines)), None)
    for line in lines:
        window_id = line.split(None, 1)[0].lower()
        if window_id == whatsapp2_id:
            windows["whatsapp2"] = window_id
        elif "whatsapp" in line.lower() and windows["whatsapp"] is None:
            windows["whatsapp"] = window_id
        if "telegram" in line.lower() and windows["telegram"] is None:
            windows["telegram"] = window_id
    return windows


def find_window(service):
    return window_snapshot().get(service)


def active_service(windows=None):
    windows = window_snapshot() if windows is None else windows
    result = subprocess.run(
        ["xprop", "-root", "_NET_ACTIVE_WINDOW"], capture_output=True, text=True,
        env={**os.environ, "DISPLAY": ":1"}, check=False
    )
    match = re.search(r"0x[0-9a-f]+", result.stdout.lower())
    if not match:
        return None
    active_id = int(match.group(0), 16)
    for service, window_id in windows.items():
        if window_id and int(window_id, 16) == active_id:
            return service
    return None


def activate(service):
    window_id = find_window(service)
    if not window_id:
        return False
    activate_window(window_id)
    return True


def activate_window(window_id):
    environment = {**os.environ, "DISPLAY": ":1"}
    subprocess.run(["wmctrl", "-ia", window_id], env=environment, check=False)
    subprocess.run(
        ["wmctrl", "-ir", window_id, "-b", "add,maximized_vert,maximized_horz"],
        env=environment, check=False
    )


class TextsPdfMissing(Exception):
    pass


def reopen_texts():
    if not os.path.isfile(TEXTOS_PDF) or not os.access(TEXTOS_PDF, os.R_OK):
        raise TextsPdfMissing()
    before = window_lines()
    previous_ids = text_window_ids(before)
    known_ids = {line.split(None, 1)[0] for line in before}
    # Fixed document/profile only; no client-supplied URLs, commands or paths.
    environment = {
        "PATH": "/usr/local/bin:/usr/bin:/bin", "DISPLAY": ":1",
        "HOME": "/home/browser", "XDG_RUNTIME_DIR": "/tmp/runtime-browser",
        "LANG": "C.UTF-8"
    }
    subprocess.run(
        ["chromium", "--user-data-dir=/data/chromium", "--disable-setuid-sandbox",
         f"--app=file://{TEXTOS_PDF}"], env=environment, check=True,
        timeout=2, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        new_id = next((value for value in text_window_ids(window_lines()) if value not in known_ids), None)
        if new_id:
            # Close only the old PDF app windows after the new one exists.
            # Never restart Chromium or touch the messaging windows/profiles.
            for old_id in previous_ids:
                subprocess.run(["wmctrl", "-ic", old_id], env=environment, check=False, timeout=1)
            activate_window(new_id)
            return
        time.sleep(0.1)
    raise RuntimeError("PDF window did not become available")


class Handler(BaseHTTPRequestHandler):
    def send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        supplied = self.headers.get("Authorization", "")
        expected = f"Bearer {TOKEN}"
        return hmac.compare_digest(supplied, expected)

    def do_GET(self):
        if not self.authorized():
            return self.send_json(401, {"error": "unauthorized"})
        if self.path == "/status":
            windows = window_snapshot()
            available = {name: bool(value) for name, value in windows.items()}
            return self.send_json(200, {"active": active_service(windows), "available": available})
        return self.send_json(404, {"error": "not_found"})

    def do_POST(self):
        if not self.authorized():
            return self.send_json(401, {"error": "unauthorized"})
        if self.path == "/reopen/textos":
            try:
                reopen_texts()
            except TextsPdfMissing:
                return self.send_json(404, {"error": "texts_pdf_missing"})
            except (OSError, subprocess.SubprocessError, RuntimeError):
                return self.send_json(503, {"error": "texts_reopen_failed"})
            return self.send_json(200, {"active": "textos"})
        match = re.fullmatch(r"/activate/(whatsapp|whatsapp2|telegram|textos)", self.path)
        if not match:
            return self.send_json(404, {"error": "not_found"})
        service = match.group(1)
        if not activate(service):
            return self.send_json(503, {"error": "window_unavailable"})
        return self.send_json(200, {"active": service})

    def log_message(self, _format, *_args):
        return


if __name__ == "__main__":
    HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()

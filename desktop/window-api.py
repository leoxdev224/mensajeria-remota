#!/usr/bin/python3
import hmac
import json
import os
import re
import subprocess
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN = os.environ["DESKTOP_CONTROL_TOKEN"]
PORT = int(os.environ.get("DESKTOP_CONTROL_PORT", "6081"))
SERVICES = {"whatsapp": "whatsapp", "whatsapp2": None, "telegram": "telegram", "textos": "textos"}
WHATSAPP2_WINDOW_FILE = "/tmp/whatsapp2.window"


def window_lines():
    result = subprocess.run(
        ["wmctrl", "-lx"], capture_output=True, text=True,
        env={**os.environ, "DISPLAY": ":1"}, check=False
    )
    return [line for line in result.stdout.splitlines() if "chromium" in line.lower()]


def find_window(service):
    lines = window_lines()
    whatsapp2_id = None
    try:
        with open(WHATSAPP2_WINDOW_FILE, encoding="ascii") as tracked_window:
            whatsapp2_id = tracked_window.read().strip().lower()
    except OSError:
        pass

    if service == "whatsapp2":
        if whatsapp2_id and any(line.lower().startswith(f"{whatsapp2_id} ") for line in lines):
            return whatsapp2_id
        return None

    needle = SERVICES[service]
    for line in lines:
        window_id = line.split(None, 1)[0].lower()
        if service == "whatsapp" and window_id == whatsapp2_id:
            continue
        if needle in line.lower():
            return window_id
    return None


def active_service():
    result = subprocess.run(
        ["xprop", "-root", "_NET_ACTIVE_WINDOW"], capture_output=True, text=True,
        env={**os.environ, "DISPLAY": ":1"}, check=False
    )
    match = re.search(r"0x[0-9a-f]+", result.stdout.lower())
    if not match:
        return None
    active_id = int(match.group(0), 16)
    for service in SERVICES:
        window_id = find_window(service)
        if window_id and int(window_id, 16) == active_id:
            return service
    return None


def activate(service):
    window_id = find_window(service)
    if not window_id:
        return False
    environment = {**os.environ, "DISPLAY": ":1"}
    subprocess.run(["wmctrl", "-ia", window_id], env=environment, check=False)
    subprocess.run(
        ["wmctrl", "-ir", window_id, "-b", "add,maximized_vert,maximized_horz"],
        env=environment, check=False
    )
    return True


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
            available = {name: bool(find_window(name)) for name in SERVICES}
            return self.send_json(200, {"active": active_service(), "available": available})
        return self.send_json(404, {"error": "not_found"})

    def do_POST(self):
        if not self.authorized():
            return self.send_json(401, {"error": "unauthorized"})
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

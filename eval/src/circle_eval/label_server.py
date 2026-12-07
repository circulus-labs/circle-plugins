"""A small local web page for labelling the mail set by hand (``circle-eval label``).

Labels are the ground truth, so they are written by the user, blind to any system output: the page
shows only the mail itself. Saved to data/private/labels.json after every message.
"""

from __future__ import annotations

import json
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import resources
from pathlib import Path
from time import time

from .paths import private_dir

TRIAGE = {"reply", "action", "ignore"}
KINDS = {"deadline", "bill", "renewal", "appointment"}


def load_prepared(root: Path) -> list[dict]:
    file = root / "prepared.jsonl"
    if not file.exists():
        raise SystemExit(f"{file} is missing: run `circle-eval fetch` and `circle-eval prepare` first")
    return [json.loads(line) for line in file.read_text().splitlines() if line.strip()]


def load_labels(root: Path) -> dict:
    file = root / "labels.json"
    return json.loads(file.read_text()) if file.exists() else {}


def clean_label(body: dict) -> dict:
    triage = body.get("triage")
    if triage not in TRIAGE:
        raise ValueError("triage must be reply, action or ignore")
    items = []
    for raw in body.get("items") or []:
        kind = raw.get("kind")
        date = str(raw.get("date") or "").strip()
        if kind not in KINDS or len(date) != 10:
            raise ValueError("each item needs a kind and a date (YYYY-MM-DD)")
        time_ = str(raw.get("time") or "").strip()
        items.append({"kind": kind, "title": str(raw.get("title") or "").strip()[:200], "date": date, **({"time": time_} if time_ else {})})
    return {"triage": triage, "items": items, "note": str(body.get("note") or "").strip()[:500], "unsure": bool(body.get("unsure")), "labeledAt": int(time())}


def serve(port: int = 8765, open_browser: bool = True) -> None:
    root = private_dir()
    messages = load_prepared(root)
    by_id = {m["id"]: m for m in messages}
    order = sorted(messages, key=lambda m: (m["split"] != "dev", m["stratum"], -(m.get("receivedAt") or 0)))
    lock = threading.Lock()
    page = resources.files("circle_eval").joinpath("label.html").read_text(encoding="utf-8")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # quiet
            pass

        def send_json(self, status: int, data) -> None:
            body = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path in ("/", "/index.html"):
                body = page.encode()
                self.send_response(200)
                self.send_header("content-type", "text/html; charset=utf-8")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            labels = load_labels(root)
            if self.path == "/api/messages":
                self.send_json(200, [
                    {"id": m["id"], "split": m["split"], "stratum": m["stratum"], "subject": m.get("subject") or "", "from": m.get("from") or "", "labeled": m["id"] in labels}
                    for m in order
                ])
                return
            if self.path.startswith("/api/message/"):
                m = by_id.get(self.path.rsplit("/", 1)[1])
                if not m:
                    self.send_json(404, {"error": "not found"})
                    return
                self.send_json(200, {"message": m, "label": labels.get(m["id"])})
                return
            self.send_json(404, {"error": "not found"})

        def do_POST(self):
            if not self.path.startswith("/api/label/"):
                self.send_json(404, {"error": "not found"})
                return
            message_id = self.path.rsplit("/", 1)[1]
            if message_id not in by_id:
                self.send_json(404, {"error": "not found"})
                return
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
                label = clean_label(body)
            except (ValueError, json.JSONDecodeError) as error:
                self.send_json(400, {"error": str(error)})
                return
            with lock:
                labels = load_labels(root)
                labels[message_id] = label
                tmp = root / "labels.json.tmp"
                tmp.write_text(json.dumps(labels, ensure_ascii=False, indent=1))
                tmp.replace(root / "labels.json")
            self.send_json(200, {"ok": True, "labeled": len(labels)})

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    url = f"http://127.0.0.1:{port}/"
    print(f"Labelling page: {url}  ({len(messages)} messages; Ctrl+C to stop)")
    if open_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass

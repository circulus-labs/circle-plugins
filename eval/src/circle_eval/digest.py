"""Module B (the daily top 5): build each day's lists, rate them blind, score them.

- ``digest-day`` runs node/digest-day.mjs: Circle's pipeline, a plain LLM over the same candidates,
  and a generic digest, five stories each, saved to data/private/digest/<day>.json.
- ``rate`` opens a local page with the day's stories from all three, merged by link and shuffled
  (seeded by the day), shown by original headline and source: the rater cannot see who picked
  what. Each story gets 1–5 (5 = must read today); one box takes important stories none showed.
- ``score-digest`` (fixed before rating): per system and day, the mean rating of its five
  (a missing slot counts as 1) and how many it got rated 4 or 5; over days, the mean of the daily
  means, and per-day wins of Circle against each baseline. Paired bootstrap over days for the
  differences (5 days are few: the intervals say so).
"""

from __future__ import annotations

import json
import random
import subprocess
import threading
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import resources
from pathlib import Path

from .paths import NODE_DIR, private_dir, results_dir

SYSTEMS = ("circle", "plain", "generic")
TOP = 5
SEED = 6117


def digest_dir() -> Path:
    return private_dir() / "digest"


def run_day(day: str | None, profile: Path | None, model: str) -> None:
    args = ["node", str(NODE_DIR / "digest-day.mjs"), "--data", str(private_dir()), "--model", model]
    if day:
        args += ["--day", day]
    if profile:
        args += ["--profile", str(profile)]
    if subprocess.run(args).returncode:
        raise SystemExit(1)


def load_days() -> dict[str, dict]:
    folder = digest_dir()
    if not folder.exists():
        return {}
    return {f.stem: json.loads(f.read_text()) for f in sorted(folder.glob("????-??-??.json"))}


def load_ratings() -> dict:
    file = digest_dir() / "ratings.json"
    return json.loads(file.read_text()) if file.exists() else {}


def shuffled_items(day: dict) -> list[dict]:
    """The day's stories from every system, once each, in a fixed random order (no system shown)."""
    keys = sorted({k for s in SYSTEMS for k in day["systems"].get(s, [])})
    random.Random(f"{SEED}-{day['day']}").shuffle(keys)
    return [{"key": k, **{f: day["items"][k].get(f) for f in ("title", "source", "url", "snippet", "publishedAt")}} for k in keys]


def serve(port: int = 8766, open_browser: bool = True) -> None:
    lock = threading.Lock()
    page = resources.files("circle_eval").joinpath("rate.html").read_text(encoding="utf-8")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, status: int, body: bytes, kind: str) -> None:
            self.send_response(status)
            self.send_header("content-type", kind)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def send_json(self, status: int, data) -> None:
            self.send(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8")

        def do_GET(self):
            if self.path in ("/", "/index.html"):
                return self.send(200, page.encode(), "text/html; charset=utf-8")
            days, ratings = load_days(), load_ratings()
            if self.path == "/api/days":
                return self.send_json(200, [{"day": d, "stories": len(shuffled_items(v)), "rated": d in ratings} for d, v in days.items()])
            if self.path.startswith("/api/day/"):
                d = self.path.rsplit("/", 1)[-1]
                if d not in days:
                    return self.send_json(404, {"error": "no such day"})
                return self.send_json(200, {"day": d, "items": shuffled_items(days[d]), "rating": ratings.get(d)})
            self.send_json(404, {"error": "not found"})

        def do_POST(self):
            if not self.path.startswith("/api/rate/"):
                return self.send_json(404, {"error": "not found"})
            d = self.path.rsplit("/", 1)[-1]
            days = load_days()
            if d not in days:
                return self.send_json(404, {"error": "no such day"})
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
                keys = {i["key"] for i in shuffled_items(days[d])}
                scores = {k: int(v) for k, v in (body.get("scores") or {}).items() if k in keys and int(v) in range(1, 6)}
                missed = [line.strip() for line in str(body.get("missed") or "").splitlines() if line.strip()][:20]
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                return self.send_json(400, {"error": str(error)})
            with lock:
                ratings = load_ratings()
                ratings[d] = {"scores": scores, "missed": missed, "ratedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}
                tmp = digest_dir() / "ratings.json.tmp"
                tmp.write_text(json.dumps(ratings, ensure_ascii=False, indent=1))
                tmp.replace(digest_dir() / "ratings.json")
            self.send_json(200, {"ok": True, "complete": len(scores) == len(keys)})

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    url = f"http://127.0.0.1:{port}/"
    print(f"rating page: {url}  (Ctrl+C to stop; ratings are saved as you go)")
    if open_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


def score(model_note: str | None = None) -> dict:
    days, ratings = load_days(), load_ratings()
    rated = [d for d in days if d in ratings and ratings[d]["scores"]]
    if not rated:
        raise SystemExit("no rated days yet: run `circle-eval rate` first")
    per_day: dict[str, dict] = {}
    for d in rated:
        scores = ratings[d]["scores"]
        row = {}
        for s in SYSTEMS:
            keys = days[d]["systems"].get(s, [])[:TOP]
            values = [scores.get(k) for k in keys]
            unrated = sum(1 for v in values if v is None)
            filled = [v if v is not None else 1 for v in values] + [1] * (TOP - len(values))
            row[s] = {"mean": sum(filled) / TOP, "good": sum(1 for v in filled if v >= 4), "picked": len(keys), "unrated": unrated}
        row["missed_by_all"] = len(ratings[d].get("missed") or [])
        row["live"] = days[d].get("live", False)
        per_day[d] = row

    def mean(values):
        values = list(values)
        return sum(values) / len(values) if values else None

    def boot_diff(a: str, b: str):
        rng = random.Random(SEED)
        diffs = []
        for _ in range(4000):
            sample = [rated[rng.randrange(len(rated))] for _ in rated]
            diffs.append(mean(per_day[d][a]["mean"] - per_day[d][b]["mean"] for d in sample))
        diffs.sort()
        return [diffs[int(0.025 * len(diffs))], diffs[int(0.975 * len(diffs)) - 1]]

    report = {
        "scoredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "days": len(rated),
        "live_days": sum(1 for d in rated if per_day[d]["live"]),
        "systems": {
            s: {
                "mean_rating": mean(per_day[d][s]["mean"] for d in rated),
                "good_per_day": mean(per_day[d][s]["good"] for d in rated),
                "good_share": sum(per_day[d][s]["good"] for d in rated) / (TOP * len(rated)),
            }
            for s in SYSTEMS
        },
        "circle_vs": {
            b: {
                "wins": sum(1 for d in rated if per_day[d]["circle"]["mean"] > per_day[d][b]["mean"]),
                "ties": sum(1 for d in rated if per_day[d]["circle"]["mean"] == per_day[d][b]["mean"]),
                "losses": sum(1 for d in rated if per_day[d]["circle"]["mean"] < per_day[d][b]["mean"]),
                "mean_diff_ci95": boot_diff("circle", b),
            }
            for b in ("plain", "generic")
        },
        "missed_by_all_per_day": mean(per_day[d]["missed_by_all"] for d in rated),
        "per_day": per_day,
    }
    out = results_dir()
    out.mkdir(parents=True, exist_ok=True)
    (out / "digest.json").write_text(json.dumps(report, ensure_ascii=False, indent=1))
    lines = [
        f"# Daily top 5 — {report['days']} rated days ({report['live_days']} rated on the day, the rest looked back)",
        "",
        "Ratings 1–5 (5 = must read today), blind: stories merged by link and shuffled. A missing slot counts as 1.",
        "",
        "| system | mean rating | stories rated 4–5 per day | share rated 4–5 |",
        "|---|---|---|---|",
    ]
    for s in SYSTEMS:
        v = report["systems"][s]
        lines.append(f"| {s} | {v['mean_rating']:.2f} | {v['good_per_day']:.1f} / 5 | {100 * v['good_share']:.0f}% |")
    lines.append("")
    for b, v in report["circle_vs"].items():
        lo, hi = v["mean_diff_ci95"]
        lines.append(f"- Circle vs {b}: {v['wins']} days better, {v['ties']} tied, {v['losses']} worse; mean rating difference 95% CI [{lo:+.2f}, {hi:+.2f}] (bootstrap over days).")
    lines += [f"- Important stories none of the three showed: {report['missed_by_all_per_day']:.1f} per day (from the rater's notes).", "", "| day | circle | plain | generic | missed by all |", "|---|---|---|---|---|"]
    for d in rated:
        r = per_day[d]
        lines.append(f"| {d}{'' if r['live'] else ' (looked back)'} | {r['circle']['mean']:.2f} ({r['circle']['good']}) | {r['plain']['mean']:.2f} ({r['plain']['good']}) | {r['generic']['mean']:.2f} ({r['generic']['good']}) | {r['missed_by_all']} |")
    markdown = "\n".join(lines) + "\n"
    (out / "digest.md").write_text(markdown)
    print(markdown)
    return report

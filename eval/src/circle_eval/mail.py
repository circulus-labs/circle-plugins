"""Modules A (inbox triage and deadlines) and E (life admin reminders): run the systems on the
labelled mail and score them.

Scoring rules (fixed before looking at test results):

- Messages labelled "unsure" are left out of every metric (and counted).
- A failed run (model error) counts as a wrong answer: no triage, no items.
- Items are matched per message: first by the same date (same kind preferred); then a gold item
  left over and a predicted item of the same kind are a "wrong date" pair; gold items left after
  that are "missed"; predicted items left are "invented". Precision = matched / predicted,
  recall = matched / gold.
- "Needs attention" is what the mail watch alerts on: triage is not ignore, or the mail has a
  dated item (gold and systems alike; v0 answers it directly).
- A reminder (module E: bills, renewals, appointments) is correct when a matched predicted item
  makes Circle remind at the same moment as the gold item would (the product's own reminder
  rules, packages/gmail/lib/admin.js); a gold one without that is missed; a predicted one of
  those kinds that is not part of a correct pair is false.
- 95% intervals: bootstrap over messages, 2000 resamples, seed 6117; the Circle − baseline
  differences are paired (same messages).
"""

from __future__ import annotations

import json
import random
import subprocess
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from .paths import NODE_DIR, SAMPLE_DIR, private_dir, results_dir

TRIAGE = ("action", "ignore")
KINDS = ("deadline", "bill", "renewal", "appointment")
E_KINDS = ("bill", "renewal", "appointment")
SEED = 6117
RESAMPLES = 2000


def data_dir(which: str) -> Path:
    return SAMPLE_DIR if which == "sample" else private_dir()


def node(script: str, *args: str, stdin: str | None = None) -> str:
    result = subprocess.run(["node", str(NODE_DIR / script), *args], input=stdin, capture_output=stdin is not None, text=True)
    if result.returncode != 0:
        raise SystemExit(result.stderr or result.returncode)
    return result.stdout or ""


# ---------------------------------------------------------------- running


def run(systems: list[str], split: str, model: str, data: str) -> None:
    root = data_dir(data)
    for system in systems:
        node("run-mail.mjs", "--data", str(root), "--system", system.strip(), "--model", model, "--split", split)


# ---------------------------------------------------------------- loading


def load_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def load_runs(root: Path, model: str, system: str) -> dict[str, dict]:
    """The last result per message (a later success replaces an earlier error)."""
    out: dict[str, dict] = {}
    for line in load_jsonl(root / "runs" / model / f"{system}.jsonl"):
        if line["id"] not in out or "error" not in line or "error" in out[line["id"]]:
            out[line["id"]] = line
    return out


def clean_items(items) -> list[dict]:
    out = []
    for item in items or []:
        if not isinstance(item, dict) or not isinstance(item.get("date"), str):
            continue
        out.append({**item, "kind": item.get("kind") if item.get("kind") in KINDS else "deadline", "date": item["date"][:10], "time": (item.get("time") or "")[:5] or None})
    return out


def predictions(runs: dict[str, dict], system: str) -> dict[str, dict]:
    """Per message: triage (or None), attention (bool or None), items; for "circle-raw", the model's answer before Circle's checks."""
    out = {}
    for mid, r in runs.items():
        if "error" in r:
            out[mid] = {"triage": None, "attention": None, "items": [], "error": r["error"]}
            continue
        if system == "v0":
            out[mid] = {"triage": None, "attention": bool(r.get("alert")), "items": clean_items(r.get("items")), "no_triage": True}
            continue
        source = (r.get("raw") or {}) if system == "circle-raw" else r
        # Circle never answers mail on its own, so an old-style "reply" counts as "action".
        said = "action" if source.get("triage") == "reply" else source.get("triage")
        triage = said if said in TRIAGE else None
        items = clean_items(source.get("items"))
        out[mid] = {
            "triage": triage,
            # What the mail watch does: tell the user when the mail needs them or carries a date.
            "attention": None if triage is None else (triage != "ignore" or bool(items)),
            "items": items,
            **({"dropped": r.get("dropped") or [], "raw": r.get("raw") or {}} if system == "circle" else {}),
        }
    return out


# ---------------------------------------------------------------- matching


def match_items(gold: list[dict], pred: list[dict]):
    """(matched pairs, wrong-date pairs, missed gold, invented predictions) for one message."""
    used: set[int] = set()
    matched, left = [], []
    for g in gold:
        same_day = [j for j, p in enumerate(pred) if j not in used and p["date"] == g["date"]]
        if not same_day:
            left.append(g)
            continue
        same_kind = [j for j in same_day if pred[j]["kind"] == g["kind"]]
        j = (same_kind or same_day)[0]
        used.add(j)
        matched.append((g, pred[j]))
    wrong, missed = [], []
    for g in left:
        same_kind = [j for j, p in enumerate(pred) if j not in used and p["kind"] == g["kind"]]
        if same_kind:
            used.add(same_kind[0])
            wrong.append((g, pred[same_kind[0]]))
        else:
            missed.append(g)
    invented = [p for j, p in enumerate(pred) if j not in used]
    return matched, wrong, missed, invented


# ---------------------------------------------------------------- metrics


def prf(tp: int, fp: int, fn: int) -> dict:
    p = tp / (tp + fp) if tp + fp else None
    r = tp / (tp + fn) if tp + fn else None
    f = 2 * tp / (2 * tp + fp + fn) if tp + fp + fn else None
    return {"precision": p, "recall": r, "f1": f}


def per_message(gold_label: dict, gold_items: list[dict], pred: dict, plans: dict) -> Counter:
    """Counts for one message, summed later (so the bootstrap can resample messages). `gold_items`
    and the predicted items must be the objects the reminder plans were made for."""
    matched, wrong, missed, invented = match_items(gold_items, pred["items"])
    c = Counter()
    c["messages"] = 1
    c["gold_items"] = len(gold_items)
    c["pred_items"] = len(pred["items"])
    c["matched"] = len(matched)
    c["wrong_date"] = len(wrong)
    c["wrong_date_off_by_one"] = sum(1 for g, p in wrong if abs((_day(g["date"]) - _day(p["date"])).days) == 1)
    c["missed"] = len(missed)
    c["invented"] = len(invented)
    c["invented_on_dateless_mail"] = len(invented) if not gold_items else 0
    c["kind_correct"] = sum(1 for g, p in matched if g["kind"] == p["kind"])
    timed = [(g, p) for g, p in matched if g.get("time")]
    c["timed_gold"] = len(timed)
    c["time_correct"] = sum(1 for g, p in timed if p.get("time") == g["time"])
    c["time_invented"] = sum(1 for g, p in matched if not g.get("time") and p.get("time"))
    gold_triage = gold_label.get("triage")
    if gold_triage in TRIAGE:
        if not pred.get("no_triage"):  # v0 only says whether to alert
            c["triage_scored"] = 1
            c["triage_correct"] = int(pred["triage"] == gold_triage)
            c[f"confusion:{gold_triage}:{pred['triage'] or 'none'}"] = 1
        attention = gold_triage != "ignore" or bool(gold_items)
        c["attention_tp"] = int(bool(pred["attention"]) and attention)
        c["attention_fp"] = int(bool(pred["attention"]) and not attention)
        c["attention_fn"] = int(not pred["attention"] and attention)
    # Module E: does Circle remind at the right moment?
    correct_pairs = {id(p) for g, p in matched if g["kind"] in E_KINDS and plans.get(_key(g)) is not None and plans.get(_key(g)) == plans.get(_key(p))}
    e_gold = [g for g in gold_items if g["kind"] in E_KINDS]
    e_pred = [p for p in pred["items"] if p["kind"] in E_KINDS]
    c["e_gold"] = len(e_gold)
    c["e_correct"] = len(correct_pairs)
    c["e_missed"] = len(e_gold) - len(correct_pairs)
    c["e_false"] = sum(1 for p in e_pred if id(p) not in correct_pairs)
    c["e_pred"] = len(e_pred)
    if pred.get("error"):
        c["errors"] = 1
    return c


def summarize(c: Counter) -> dict:
    items = prf(c["matched"], c["pred_items"] - c["matched"], c["gold_items"] - c["matched"])
    out = {
        "messages": c["messages"],
        "errors": c["errors"],
        "triage_accuracy": c["triage_correct"] / c["triage_scored"] if c["triage_scored"] else None,
        "attention": prf(c["attention_tp"], c["attention_fp"], c["attention_fn"]),
        "items": {
            **items,
            "gold": c["gold_items"],
            "predicted": c["pred_items"],
            "matched": c["matched"],
            "missed": c["missed"],
            "wrong_date": c["wrong_date"],
            "wrong_date_off_by_one": c["wrong_date_off_by_one"],
            "invented": c["invented"],
            "invented_on_dateless_mail": c["invented_on_dateless_mail"],
            "kind_accuracy": c["kind_correct"] / c["matched"] if c["matched"] else None,
            "time_accuracy": c["time_correct"] / c["timed_gold"] if c["timed_gold"] else None,
            "time_invented": c["time_invented"],
        },
        "reminders": {**prf(c["e_correct"], c["e_false"], c["e_missed"]), "gold": c["e_gold"], "correct": c["e_correct"], "missed": c["e_missed"], "false": c["e_false"]},
    }
    confusion = {g: {p: c[f"confusion:{g}:{p}"] for p in (*TRIAGE, "none")} for g in TRIAGE}
    if c["triage_scored"]:
        out["triage_confusion"] = confusion
        per_class = {}
        for k in TRIAGE:
            tp = confusion[k][k]
            fp = sum(confusion[g][k] for g in TRIAGE if g != k)
            fn = sum(confusion[k][p] for p in (*TRIAGE, "none") if p != k)
            per_class[k] = prf(tp, fp, fn)
        out["triage_per_class"] = per_class
        f1s = [v["f1"] or 0.0 for v in per_class.values()]
        out["triage_macro_f1"] = sum(f1s) / len(f1s)
    return out


def _day(text: str):
    return datetime.strptime(text, "%Y-%m-%d")


def _key(item: dict) -> str:
    return f"{id(item)}"


def total(per: dict[str, Counter], ids) -> Counter:
    out: Counter = Counter()
    for i in ids:
        out.update(per[i])
    return out


def bootstrap(per: dict[str, Counter], metric, other: dict[str, Counter] | None = None):
    """95% interval of metric(summary) — or of the paired difference with `other` — over resampled messages."""
    ids = sorted(per)
    if not ids:
        return None
    rng = random.Random(SEED)
    values = []
    for _ in range(RESAMPLES):
        sample = [ids[rng.randrange(len(ids))] for _ in ids]
        a = metric(summarize(total(per, sample)))
        if other is not None:
            b = metric(summarize(total(other, sample)))
            if a is None or b is None:
                continue
            values.append(a - b)
        elif a is not None:
            values.append(a)
    if not values:
        return None
    values.sort()
    return [values[int(0.025 * len(values))], values[int(0.975 * len(values)) - 1]]


# ---------------------------------------------------------------- scoring


def plan_reminders(entries: list[tuple[dict, int]]) -> dict[str, int | None]:
    """item key → the moment Circle would remind (None when it would not)."""
    requests = [{"key": _key(item), "item": {k: v for k, v in item.items() if k in ("kind", "title", "date", "time", "quote") and v}, "now": now} for item, now in entries]
    if not requests:
        return {}
    answer = json.loads(node("plan-reminders.mjs", stdin=json.dumps(requests)))
    return {a["key"]: a["remindAt"] for a in answer}


def score(split: str, model: str, data: str) -> dict:
    root = data_dir(data)
    prepared = {m["id"]: m for m in load_jsonl(root / "prepared.jsonl")}
    labels_file = root / "labels.json"
    labels = json.loads(labels_file.read_text()) if labels_file.exists() else {}
    ids = [i for i, m in prepared.items() if (split == "all" or m["split"] == split) and i in labels]
    unsure = [i for i in ids if labels[i].get("unsure")]
    ids = [i for i in ids if not labels[i].get("unsure")]
    if not ids:
        raise SystemExit(f"no labelled messages in split {split!r} under {root}")

    systems = {}
    for system, source in (("circle", "circle"), ("circle-raw", "circle"), ("baseline", "baseline"), ("v0", "v0")):
        runs = load_runs(root, model, source)
        if runs:
            systems[system] = predictions(runs, system)

    # Reminder moments for every gold and predicted item, from the moment the mail arrived.
    entries = []
    gold_items = {i: clean_items(labels[i].get("items")) for i in ids}
    for i in ids:
        now = prepared[i].get("receivedAt") or 0
        entries += [(g, now) for g in gold_items[i]]
        for preds in systems.values():
            if i in preds:
                entries += [(p, now) for p in preds[i]["items"]]
    plans = plan_reminders(entries)

    report: dict = {
        "split": split,
        "model": model,
        "data": data,
        "scoredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "messages": len(ids),
        "unsure_left_out": len(unsure),
        "gold": {
            "triage": dict(Counter(labels[i]["triage"] for i in ids)),
            "items": dict(Counter(g["kind"] for i in ids for g in gold_items[i])),
            "messages_with_items": sum(1 for i in ids if gold_items[i]),
        },
        "systems": {},
    }
    per_by_system: dict[str, dict[str, Counter]] = {}
    for system, preds in systems.items():
        missing = [i for i in ids if i not in preds]
        per = {}
        for i in ids:
            pred = preds.get(i) or {"triage": None, "attention": None, "items": [], "error": "not run"}
            per[i] = per_message(labels[i], gold_items[i], pred, plans)
        per_by_system[system] = per
        summary = summarize(total(per, ids))
        summary["not_run"] = len(missing)
        summary["ci95"] = {
            "triage_accuracy": bootstrap(per, lambda s: s["triage_accuracy"]) if system != "v0" else None,
            "attention_f1": bootstrap(per, lambda s: s["attention"]["f1"]),
            "items_f1": bootstrap(per, lambda s: s["items"]["f1"]),
            "reminders_f1": bootstrap(per, lambda s: s["reminders"]["f1"]),
        }
        # Breakdowns: by how the message was sampled, and by whether it had a readable PDF.
        breakdown = {}
        groups = defaultdict(list)
        for i in ids:
            groups[f"stratum:{prepared[i]['stratum']}"].append(i)
            has_pdf = any(a.get("text") for a in prepared[i].get("attachments") or [])
            groups["pdf:with readable PDF" if has_pdf else "pdf:no PDF"].append(i)
        for name, members in sorted(groups.items()):
            s = summarize(total(per, members))
            breakdown[name] = {"messages": len(members), "triage_accuracy": s["triage_accuracy"], "attention_f1": s["attention"]["f1"], "items": {k: s["items"][k] for k in ("gold", "matched", "missed", "invented", "recall", "precision")}}
        summary["breakdown"] = breakdown
        report["systems"][system] = summary

    if "circle" in per_by_system and "baseline" in per_by_system:
        a, b = per_by_system["circle"], per_by_system["baseline"]
        report["circle_minus_baseline_ci95"] = {
            "triage_accuracy": bootstrap(a, lambda s: s["triage_accuracy"], b),
            "items_f1": bootstrap(a, lambda s: s["items"]["f1"], b),
            "invented_items": bootstrap(a, lambda s: s["items"]["invented"], b),
            "reminders_f1": bootstrap(a, lambda s: s["reminders"]["f1"], b),
        }

    out = results_dir()
    out.mkdir(parents=True, exist_ok=True)
    stem = f"mail-{data}-{split}-{model}"
    (out / f"{stem}.json").write_text(json.dumps(report, ensure_ascii=False, indent=1))
    markdown = render(report)
    (out / f"{stem}.md").write_text(markdown)
    print(markdown)
    if "circle" in systems:
        failures = failure_cases(ids, prepared, labels, gold_items, systems["circle"])
        private = (root / "results") if data == "private" else out
        private.mkdir(parents=True, exist_ok=True)
        (private / f"failures-{split}-{model}.md").write_text(failures)
        print(f"\nfailure cases (with mail content, kept private): {private / f'failures-{split}-{model}.md'}")
    print(f"written: {out / (stem + '.json')}, {out / (stem + '.md')}")
    return report


# ---------------------------------------------------------------- reports


def pct(value) -> str:
    return "—" if value is None else f"{100 * value:.1f}%"


def ci(pair) -> str:
    return "" if not pair else f" [{100 * pair[0]:.1f}, {100 * pair[1]:.1f}]"


def render(report: dict) -> str:
    names = list(report["systems"])
    lines = [
        f"# Mail evaluation — {report['split']} split, {report['model']} ({report['data']} data)",
        "",
        f"{report['messages']} labelled messages ({report['unsure_left_out']} marked unsure left out); "
        f"gold triage {report['gold']['triage']}; {sum(report['gold']['items'].values())} dated items {report['gold']['items']} "
        f"in {report['gold']['messages_with_items']} messages.",
        "",
        "Systems: circle = Circle's extractor (checks on); circle-raw = the same model answer before the checks; "
        "baseline = the same model with a plain prompt; v0 = Circle's mail watch before this work (headline-only, alert yes/no).",
        "",
        "## A — triage and dated items",
        "",
        "| system | triage acc. [95% CI] | macro-F1 | needs-attention F1 | item P | item R | item F1 [95% CI] | missed | wrong date | invented | invented on mail with no dates | errors |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for n in names:
        s = report["systems"][n]
        i = s["items"]
        lines.append(
            f"| {n} | {pct(s['triage_accuracy'])}{ci(s['ci95']['triage_accuracy'])} | {pct(s.get('triage_macro_f1'))} | {pct(s['attention']['f1'])} | "
            f"{pct(i['precision'])} | {pct(i['recall'])} | {pct(i['f1'])}{ci(s['ci95']['items_f1'])} | {i['missed']} | {i['wrong_date']} ({i['wrong_date_off_by_one']} off by one) | "
            f"{i['invented']} | {i['invented_on_dateless_mail']} | {s['errors'] + s['not_run']} |"
        )
    lines += ["", "## E — reminders for bills, renewals and appointments", "", "| system | gold | correct | missed | false | precision | recall | F1 [95% CI] |", "|---|---|---|---|---|---|---|---|"]
    for n in names:
        r = report["systems"][n]["reminders"]
        lines.append(f"| {n} | {r['gold']} | {r['correct']} | {r['missed']} | {r['false']} | {pct(r['precision'])} | {pct(r['recall'])} | {pct(r['f1'])}{ci(report['systems'][n]['ci95']['reminders_f1'])} |")
    diff = report.get("circle_minus_baseline_ci95")
    if diff:
        lines += [
            "",
            "Circle − baseline, paired bootstrap 95% CI: "
            f"triage accuracy {ci(diff['triage_accuracy']).strip() or '—'} points, item F1 {ci(diff['items_f1']).strip() or '—'} points, "
            f"reminder F1 {ci(diff['reminders_f1']).strip() or '—'} points, invented items {('[%d, %d]' % tuple(diff['invented_items'])) if diff['invented_items'] else '—'}.",
        ]
    lines += ["", "## Breakdown", "", "| system | group | messages | triage acc. | attention F1 | gold items | matched | missed | invented | item R |", "|---|---|---|---|---|---|---|---|---|---|"]
    for n in names:
        for g, b in report["systems"][n]["breakdown"].items():
            lines.append(f"| {n} | {g} | {b['messages']} | {pct(b['triage_accuracy'])} | {pct(b['attention_f1'])} | {b['items']['gold']} | {b['items']['matched']} | {b['items']['missed']} | {b['items']['invented']} | {pct(b['items']['recall'])} |")
    for n in names:
        conf = report["systems"][n].get("triage_confusion")
        if not conf:
            continue
        lines += ["", f"Triage confusion, {n} (rows gold, columns predicted):", "", "| gold \\ pred | action | ignore | none |", "|---|---|---|---|"]
        for g in TRIAGE:
            lines.append(f"| {g} | " + " | ".join(str(conf[g][p]) for p in (*TRIAGE, "none")) + " |")
    return "\n".join(lines) + "\n"


def failure_cases(ids, prepared, labels, gold_items, circle) -> str:
    """Every Circle failure on the split, with a first guess at the cause, for the error analysis."""
    cases = []
    for i in ids:
        pred = circle.get(i)
        if not pred:
            continue
        m = prepared[i]
        gold = gold_items[i]
        matched, wrong, missed, invented = match_items(gold, pred["items"])
        raw_items = clean_items((pred.get("raw") or {}).get("items"))
        dropped = pred.get("dropped") or []
        head = f"`{i}` · {m['stratum']} · {m.get('subject') or '(no subject)'} · from {m.get('from') or '?'}"
        if pred.get("error"):
            cases.append(("error", head, [f"run failed: {pred['error']}"]))
            continue
        gold_triage = labels[i].get("triage")
        if pred["triage"] != gold_triage:
            raw_triage = (pred.get("raw") or {}).get("triage")
            cause = "checks turned ignore into action (a dated item was kept)" if raw_triage == "ignore" and pred["triage"] == "action" else "model's triage"
            cases.append(("triage", head, [f"gold {gold_triage} → predicted {pred['triage']} ({cause})", f"labeller note: {labels[i].get('note') or '—'}"]))
        for g in missed:
            same = [d for d in dropped if (d.get("date") or "")[:10] == g["date"]]
            in_raw = [r for r in raw_items if r["date"] == g["date"]]
            cause = f"dropped by Circle's check: {same[0].get('reason')}" if same else ("the model had it; the date rule changed it" if in_raw else "the model did not extract it")
            cases.append(("missed", head, [f"gold {g['kind']} {g['date']} {g.get('time') or ''} «{g.get('title', '')}»", cause]))
        for g, p in wrong:
            cases.append(("wrong date", head, [f"gold {g['kind']} {g['date']} → predicted {p['date']} (date from: {p.get('dateFrom', '?')})", f"quote: «{p.get('quote', '')}»"]))
        for p in invented:
            cases.append(("invented", head, [f"predicted {p['kind']} {p['date']} {p.get('time') or ''} «{p.get('title', '')}» (date from: {p.get('dateFrom', '?')})", f"quote: «{p.get('quote', '')}»"]))
    order = {"error": 0, "triage": 1, "missed": 2, "wrong date": 3, "invented": 4}
    cases.sort(key=lambda c: order[c[0]])
    lines = [
        "# Circle failure cases (private: contains mail subjects and quotes)",
        "",
        f"{len(cases)} cases. Causes are a first guess from the run record; check each before using it in the report.",
        "",
    ]
    for n, (kind, head, detail) in enumerate(cases, 1):
        lines += [f"{n}. **{kind}** — {head}", *[f"   - {d}" for d in detail], ""]
    return "\n".join(lines)

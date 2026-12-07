"""Builds the mail evaluation set from the user's own Gmail (read-only).

The sample is drawn by fixed rules, written down here before any system output was seen, so it
cannot be picked to flatter the system:

- ``inbox``: the newest messages in the inbox that Circle's mail watch would look at (Gmail's
  promotions, social and forums categories left out), received before ``--until``. This is the
  natural mix: most of it needs nothing.
- ``deadline``: messages from the last year whose text matches deadline words. Real inboxes have
  few deadlines, so this stratum makes sure the extraction metric rests on enough positives.
- ``admin``: messages from the last two years that look like bills, renewals, expiries,
  subscriptions or appointments (module E's test set).

A message lands in the first stratum that finds it. Each stratum is split into ``dev`` (prompt
development is allowed to look at it) and ``test`` (held out) with a fixed seed.

Raw Gmail payloads (format=full) and PDF attachments are saved under data/private/mail/. The node
step (``prepare``) turns them into the text Circle's Gmail plugin would see.
"""

from __future__ import annotations

import base64
import json
import random
from datetime import date, datetime, timedelta
from pathlib import Path

from .paths import private_dir

SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"]
BULK = "-category:promotions -category:social -category:forums"
DEADLINE_WORDS = (
    'deadline OR due OR "submit by" OR "submission" OR "no later than" OR "closing date" OR "register by" '
    'OR "registration closes" OR exam OR interview OR "respond by" OR "reply by" OR 截止 OR 截至 OR 期限'
)
ADMIN_WORDS = (
    'invoice OR bill OR "payment due" OR "amount due" OR statement OR renewal OR renew OR expire OR expiry '
    'OR expiring OR subscription OR appointment OR booking OR reservation OR 账单 OR 缴费 OR 续费 OR 到期 OR 预约'
)
PDF_LIMIT = 5 * 1024 * 1024
PDFS_PER_MESSAGE = 3
DEV_SHARE = 0.25
SEED = 6117


def gmail_service(client_secret: Path, token_file: Path):
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials
    from google_auth_oauthlib.flow import InstalledAppFlow
    from googleapiclient.discovery import build

    creds = None
    if token_file.exists():
        creds = Credentials.from_authorized_user_file(str(token_file), SCOPES)
    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            creds.refresh(Request())
        else:
            flow = InstalledAppFlow.from_client_secrets_file(str(client_secret), SCOPES)
            print("A browser window opens for Google's consent page (read-only Gmail access).")
            creds = flow.run_local_server(port=0, open_browser=True)
        token_file.parent.mkdir(parents=True, exist_ok=True)
        token_file.write_text(creds.to_json())
        token_file.chmod(0o600)
    return build("gmail", "v1", credentials=creds, cache_discovery=False)


def list_ids(service, query: str, limit: int) -> list[str]:
    ids: list[str] = []
    page = None
    while len(ids) < limit:
        res = service.users().messages().list(userId="me", q=query, maxResults=min(100, limit - len(ids)), pageToken=page).execute()
        ids += [m["id"] for m in res.get("messages", [])]
        page = res.get("nextPageToken")
        if not page:
            break
    return ids[:limit]


def gmail_date(d: date) -> str:
    return d.strftime("%Y/%m/%d")


def walk(part):
    if not part:
        return
    yield part
    for child in part.get("parts", []) or []:
        yield from walk(child)


def save_message(service, message_id: str, out: Path) -> dict:
    msg = service.users().messages().get(userId="me", id=message_id, format="full").execute()
    pdfs = []
    for part in walk(msg.get("payload")):
        name = part.get("filename") or ""
        body = part.get("body") or {}
        is_pdf = (part.get("mimeType") or "").lower() == "application/pdf" or name.lower().endswith(".pdf")
        if not (name and is_pdf and body.get("attachmentId")) or len(pdfs) >= PDFS_PER_MESSAGE:
            continue
        if (body.get("size") or 0) > PDF_LIMIT:
            continue
        att = service.users().messages().attachments().get(userId="me", messageId=message_id, id=body["attachmentId"]).execute()
        file = out / f"{message_id}--{len(pdfs)}.pdf"
        file.write_bytes(base64.urlsafe_b64decode(att["data"]))
        pdfs.append({"name": name, "file": file.name})
    (out / f"{message_id}.json").write_text(json.dumps({"raw": msg, "pdfs": pdfs}, ensure_ascii=False))
    return msg


def fetch(client_secret: Path, until: date, inbox: int, deadline: int, admin: int) -> Path:
    root = private_dir()
    mail_dir = root / "mail"
    mail_dir.mkdir(parents=True, exist_ok=True)
    service = gmail_service(client_secret, root / "gmail-token.json")

    before = f"before:{gmail_date(until)}"
    strata = [
        ("inbox", f"in:inbox {BULK} {before}", inbox),
        ("deadline", f"({DEADLINE_WORDS}) {BULK} after:{gmail_date(until - timedelta(days=365))} {before}", deadline),
        ("admin", f"({ADMIN_WORDS}) -category:promotions -category:social after:{gmail_date(until - timedelta(days=730))} {before}", admin),
    ]
    chosen: dict[str, str] = {}
    for name, query, limit in strata:
        # Ask for extra so a stratum still fills up after messages already taken by an earlier one.
        ids = [i for i in list_ids(service, query, limit * 3) if i not in chosen][:limit]
        for i in ids:
            chosen[i] = name
        print(f"{name}: {len(ids)} messages")

    rng = random.Random(SEED)
    manifest = []
    for name, _, _ in strata:
        ids = sorted(i for i, s in chosen.items() if s == name)
        rng.shuffle(ids)
        n_dev = round(len(ids) * DEV_SHARE)
        for k, i in enumerate(ids):
            manifest.append({"id": i, "stratum": name, "split": "dev" if k < n_dev else "test"})

    for k, entry in enumerate(manifest, 1):
        if not (mail_dir / f"{entry['id']}.json").exists():
            save_message(service, entry["id"], mail_dir)
        print(f"\rsaved {k}/{len(manifest)}", end="", flush=True)
    print()
    meta = {
        "fetchedAt": datetime.now().isoformat(timespec="seconds"),
        "until": until.isoformat(),
        "rules": [{"stratum": n, "query": q, "limit": l} for n, q, l in strata],
        "devShare": DEV_SHARE,
        "seed": SEED,
        "messages": manifest,
    }
    (root / "manifest.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1))
    return root / "manifest.json"

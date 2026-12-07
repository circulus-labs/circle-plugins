"""`circle-eval`: build the evaluation sets, label them, run the systems, score them."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from datetime import date
from pathlib import Path

from .paths import NODE_DIR, load_env_file, private_dir


def node(script: str, *args: str) -> None:
    """Runs one of the harness's node scripts (they import the plugins' own code)."""
    result = subprocess.run(["node", str(NODE_DIR / script), *args], env=os.environ.copy())
    if result.returncode != 0:
        raise SystemExit(result.returncode)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="circle-eval", description=__doc__)
    parser.add_argument("--env-file", type=Path, help="KEY=VALUE file with OPENAI_API_KEY (default: eval/.env)")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("fetch", help="sample real mail from Gmail (read-only) into data/private")
    p.add_argument("--client-secret", type=Path, required=True, help="Google OAuth client file (installed app)")
    p.add_argument("--until", type=date.fromisoformat, default=date.today(), help="only mail received before this day")
    p.add_argument("--inbox", type=int, default=50)
    p.add_argument("--deadline", type=int, default=30)
    p.add_argument("--admin", type=int, default=30)

    sub.add_parser("prepare", help="parse the saved mail the way Circle's Gmail plugin does")

    p = sub.add_parser("label", help="open the labelling page")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--no-browser", action="store_true")

    p = sub.add_parser("run-mail", help="run the systems on the mail set")
    p.add_argument("--systems", default="circle,baseline,v0", help="comma-separated: circle, baseline, v0")
    p.add_argument("--split", default="test", choices=["dev", "test", "all"])
    p.add_argument("--model", default="gpt-6-luna")
    p.add_argument("--data", choices=["private", "sample"], default="private")

    p = sub.add_parser("resettle-mail", help="re-apply Circle's checks to saved circle answers (no model calls)")
    p.add_argument("--model", default="gpt-6-luna")
    p.add_argument("--data", choices=["private", "sample"], default="private")

    p = sub.add_parser("score-mail", help="score the mail runs against the labels")
    p.add_argument("--split", default="test", choices=["dev", "test", "all"])
    p.add_argument("--model", default="gpt-6-luna")
    p.add_argument("--data", choices=["private", "sample"], default="private")

    p = sub.add_parser("digest-day", help="module B: build one day's top 5 from Circle, a plain LLM and a generic digest")
    p.add_argument("--day", help="YYYY-MM-DD (default: today in Singapore; a past day looks back)")
    p.add_argument("--profile", type=Path, help="USER.md (default: ~/.circle/workspace/USER.md)")
    p.add_argument("--model", default="gpt-6-luna")

    p = sub.add_parser("rate", help="module B: open the blind rating page")
    p.add_argument("--port", type=int, default=8766)
    p.add_argument("--no-browser", action="store_true")

    sub.add_parser("score-digest", help="module B: score the rated days")

    args = parser.parse_args(argv)
    load_env_file(args.env_file)

    if args.command == "fetch":
        from .fetch import fetch

        manifest = fetch(args.client_secret, args.until, args.inbox, args.deadline, args.admin)
        print(f"manifest: {manifest}")
        node("prepare-mail.mjs", str(private_dir()))
    elif args.command == "prepare":
        node("prepare-mail.mjs", str(private_dir()))
    elif args.command == "label":
        from .label_server import serve

        serve(args.port, not args.no_browser)
    elif args.command == "run-mail":
        from .mail import run

        run(args.systems.split(","), args.split, args.model, args.data)
    elif args.command == "resettle-mail":
        from .mail import data_dir

        node("resettle-mail.mjs", "--data", str(data_dir(args.data)), "--model", args.model)
    elif args.command == "score-mail":
        from .mail import score

        score(args.split, args.model, args.data)
    elif args.command == "digest-day":
        from .digest import run_day

        run_day(args.day, args.profile, args.model)
    elif args.command == "rate":
        from .digest import serve as serve_ratings

        serve_ratings(args.port, not args.no_browser)
    elif args.command == "score-digest":
        from .digest import score as score_digest

        score_digest()
    else:  # pragma: no cover
        parser.print_help()
        sys.exit(2)


if __name__ == "__main__":
    main()

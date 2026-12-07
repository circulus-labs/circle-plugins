"""Where the harness keeps its files. Everything under data/private stays on this machine."""

from __future__ import annotations

import os
from pathlib import Path

EVAL_DIR = Path(__file__).resolve().parents[2]
REPO_DIR = EVAL_DIR.parent
NODE_DIR = EVAL_DIR / "node"
SAMPLE_DIR = EVAL_DIR / "data" / "sample"


def private_dir() -> Path:
    """The private data directory (real mail, labels, ratings); CIRCLE_EVAL_DATA overrides it."""
    return Path(os.environ.get("CIRCLE_EVAL_DATA", EVAL_DIR / "data" / "private"))


def results_dir() -> Path:
    return EVAL_DIR / "results"


def load_env_file(path: Path | None) -> None:
    """Reads KEY=VALUE lines into os.environ (without overriding what is already set)."""
    candidates = [path] if path else [EVAL_DIR / ".env"]
    for file in candidates:
        if not file or not file.exists():
            continue
        for line in file.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))

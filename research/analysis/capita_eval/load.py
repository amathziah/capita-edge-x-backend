"""Load eval runs (tests/eval/results/run-*.json) into one tidy DataFrame.

One row per (run file, case, repeat). Older runs written before configs
existed are labelled `full`.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable

import pandas as pd

COLUMNS = [
    "run_file", "when", "config", "git_sha", "id", "category", "run", "passed",
    "route", "facts_total", "facts_found", "claims", "supported", "unsupported",
    "hallucinated", "critic_ran", "critic_flagged", "judge_pass", "ms", "tokens", "error",
]


def _row(path: Path, summary: dict, r: dict) -> dict:
    grounding = r.get("grounding") or {}
    facts = r.get("facts") or []
    critic = r.get("critic") or {}
    judge = r.get("judge") or {}
    checks = r.get("checks") or []
    error = next((c.get("detail") for c in checks if c.get("name") == "no_error" and not c.get("pass")), None)
    unsupported = list(grounding.get("unsupported") or [])
    return {
        "run_file": path.name,
        "when": summary.get("when"),
        "config": r.get("config") or summary.get("config") or "full",
        "git_sha": (summary.get("git") or {}).get("sha"),
        "id": r["id"],
        "category": r.get("category"),
        "run": r.get("run", 1),
        "passed": bool(r.get("passed")),
        "route": r.get("route"),
        "facts_total": len(facts),
        "facts_found": sum(1 for f in facts if f.get("found")),
        "claims": int(grounding.get("claims") or 0),
        "supported": int(grounding.get("supported") or 0),
        "unsupported": unsupported,
        "hallucinated": len(unsupported) > 0,
        "critic_ran": bool(critic.get("ran")),
        "critic_flagged": bool(critic.get("flagged")),
        "judge_pass": judge.get("pass") if judge else None,
        "ms": r.get("ms"),
        "tokens": r.get("tokens") or 0,
        "error": error,
    }


def load_runs(paths: Iterable[str | Path]) -> pd.DataFrame:
    rows = []
    for p in paths:
        path = Path(p)
        data = json.loads(path.read_text())
        summary = data.get("summary") or {}
        rows.extend(_row(path, summary, r) for r in data.get("results") or [])
    df = pd.DataFrame(rows, columns=COLUMNS)
    if not df.empty:
        df["passed"] = df["passed"].astype(bool)
    return df


def discover(results_dir: str | Path) -> list[Path]:
    return sorted(Path(results_dir).glob("run-*.json"))

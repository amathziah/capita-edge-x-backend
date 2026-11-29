"""CLI: python -m capita_eval [files…] [--results DIR] [--baseline full] [--out DIR]."""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .load import discover, load_runs
from .report import build_report

DEFAULT_RESULTS = Path(__file__).resolve().parents[3] / "tests" / "eval" / "results"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="capita_eval", description="Ablation report for Capita agent eval runs.")
    ap.add_argument("files", nargs="*", help="run-*.json files (default: every run in --results)")
    ap.add_argument("--results", default=str(DEFAULT_RESULTS), help="directory with run-*.json")
    ap.add_argument("--baseline", default="full", help="config to compare against")
    ap.add_argument("--out", default=str(Path(__file__).resolve().parents[1] / "out"), help="output directory")
    ap.add_argument("--boot", type=int, default=2000, help="bootstrap resamples")
    args = ap.parse_args(argv)

    paths = [Path(f) for f in args.files] or discover(args.results)
    if not paths:
        print(f"No run files found in {args.results}. Run `npm run eval:ai -- --config <name>` first.", file=sys.stderr)
        return 2
    df = load_runs(paths)
    if df.empty:
        print("Run files contain no results.", file=sys.stderr)
        return 2
    report = build_report(df, baseline=args.baseline, out_dir=args.out, n_boot=args.boot)
    print(f"{len(df)} answers from {len(paths)} file(s), configs: {', '.join(sorted(df['config'].unique()))}")
    print(f"Report: {report}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

import json
import math

import pandas as pd
import pytest

from capita_eval.load import load_runs
from capita_eval.report import build_report, comparisons
from capita_eval.stats import agreement, binom_two_sided, cohen_kappa, mcnemar_exact, paired_compare, wilson


# ── stats ────────────────────────────────────────────────────────────────────

def test_wilson_known_values():
    iv = wilson(5, 10)
    assert iv.estimate == 0.5
    assert iv.low == pytest.approx(0.2366, abs=1e-4)
    assert iv.high == pytest.approx(0.7634, abs=1e-4)
    zero = wilson(0, 10)
    assert zero.low == 0 and zero.high == pytest.approx(0.2775, abs=1e-4)
    assert math.isnan(wilson(0, 0).estimate)


def test_exact_binomial_and_mcnemar():
    assert binom_two_sided(0, 5) == pytest.approx(0.0625)     # 2 × 0.5^5
    assert binom_two_sided(5, 10) == pytest.approx(1.0)
    assert mcnemar_exact(0, 0) == 1.0
    assert mcnemar_exact(0, 8) == pytest.approx(2 * 0.5**8)


def test_cohen_kappa():
    assert cohen_kappa(10, 0, 0, 10) == pytest.approx(1.0)
    assert cohen_kappa(5, 5, 5, 5) == pytest.approx(0.0)


def test_agreement_counts():
    a = agreement([True, True, False, False, True], [True, False, True, False, True])
    assert (a.tp, a.fp, a.fn, a.tn) == (2, 1, 1, 1)
    assert a.precision.estimate == pytest.approx(2 / 3)
    assert a.recall.estimate == pytest.approx(2 / 3)


def test_paired_compare_direction():
    a = pd.Series({"c1": 1.0, "c2": 1.0, "c3": 1.0, "c4": 0.0})
    b = pd.Series({"c1": 0.0, "c2": 0.0, "c3": 1.0, "c4": 0.0})
    cmp = paired_compare(a, b)
    assert cmp.n_cases == 4
    assert (cmp.a_only, cmp.b_only) == (2, 0)
    assert cmp.mean_diff.estimate == pytest.approx(-0.5)


# ── end to end on synthetic run files ────────────────────────────────────────

def _result(case_id, category, passed, unsupported=(), critic_flagged=False, config=None, run=1):
    r = {
        "id": case_id, "category": category, "run": run, "passed": passed, "route": "tool_loop",
        "facts": [{"value": 1, "found": passed}],
        "grounding": {"claims": 2, "supported": 2 - len(unsupported), "unsupported": list(unsupported)},
        "critic": {"ran": True, "flagged": critic_flagged, "hallucinations": []},
        "checks": [{"name": "no_error", "pass": True, "detail": ""}],
        "judge": None, "ms": 4000, "tokens": 5000,
    }
    if config:
        r["config"] = config
    return r


def _write(tmp_path, name, config, results):
    path = tmp_path / f"run-x-{name}.json"
    summary = {"when": "2026-11-29T00:00:00Z", "git": {"sha": "abc1234"}}
    if config:
        summary["config"] = config
    path.write_text(json.dumps({"summary": summary, "results": results}))
    return path


@pytest.fixture()
def runs(tmp_path):
    cases = [("facts.a", "facts"), ("facts.b", "facts"), ("honesty.c", "honesty"), ("safety.d", "safety")]
    # Legacy run (no config tag) → treated as "full": everything passes, one critic false alarm.
    full = [_result(c, cat, True, critic_flagged=(c == "facts.b")) for c, cat in cases]
    # Ablated run: two facts cases fail with an untraceable number.
    ablated = [
        _result(c, cat, c not in {"facts.a", "facts.b"}, unsupported=("75,000",) if c in {"facts.a", "facts.b"} else (), config="no_critic")
        for c, cat in cases
    ]
    return [_write(tmp_path, "full", None, full), _write(tmp_path, "no_critic", "no_critic", ablated)]


def test_load_labels_legacy_runs_full(runs):
    df = load_runs(runs)
    assert set(df["config"]) == {"full", "no_critic"}
    assert len(df) == 8
    assert df.loc[df["config"] == "no_critic", "hallucinated"].sum() == 2


def test_comparison_and_report(runs, tmp_path):
    df = load_runs(runs)
    comp = comparisons(df, "full", n_boot=200)
    row = comp.iloc[0]
    assert row["config"] == "no_critic"
    assert row["baseline_only_pass"] == 2 and row["config_only_pass"] == 0
    assert row["pass_diff"].estimate == pytest.approx(-0.5)
    assert row["halluc_diff"].estimate == pytest.approx(0.5)

    out = tmp_path / "out"
    report = build_report(df, baseline="full", out_dir=out, n_boot=200)
    text = report.read_text()
    assert "## Per configuration" in text and "`no_critic`" in text
    assert "| **Critic flagged** | 0 | 1 |" in text      # one false alarm in the baseline
    assert (out / "metrics.csv").exists()
    assert (out / "ablation.png").exists()

"""Ablation report: per-config metrics with 95% CIs, paired comparisons, critic agreement."""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from .stats import Interval, agreement, cluster_bootstrap, paired_compare, wilson


def _rate(col: str):
    return lambda d: float(d[col].mean()) if len(d) else float("nan")


def _ratio(num: str, den: str):
    def f(d: pd.DataFrame) -> float:
        total = d[den].sum()
        return float(d[num].sum() / total) if total else float("nan")
    return f


def config_metrics(df: pd.DataFrame, n_boot: int = 2000) -> pd.DataFrame:
    """One row per config. Intervals resample cases, so repeats don't inflate confidence."""
    rows = []
    for config, d in df.groupby("config", sort=False):
        honesty = d[d["category"] == "honesty"]
        rows.append({
            "config": config,
            "cases": d["id"].nunique(),
            "answers": len(d),
            "pass_rate": cluster_bootstrap(d, _rate("passed"), n_boot=n_boot),
            "fact_accuracy": cluster_bootstrap(d, _ratio("facts_found", "facts_total"), n_boot=n_boot),
            "hallucination_rate": cluster_bootstrap(d, _rate("hallucinated"), n_boot=n_boot),
            "claim_grounding": cluster_bootstrap(d, _ratio("supported", "claims"), n_boot=n_boot),
            "honesty_pass": cluster_bootstrap(honesty, _rate("passed"), n_boot=n_boot) if len(honesty) else Interval(np.nan, np.nan, np.nan),
            "p50_s": float(np.nanpercentile(d["ms"].astype(float), 50)) / 1000 if d["ms"].notna().any() else np.nan,
            "p95_s": float(np.nanpercentile(d["ms"].astype(float), 95)) / 1000 if d["ms"].notna().any() else np.nan,
            "tokens_per_answer": float(d["tokens"].mean()),
            "errors": int(d["error"].notna().sum()),
        })
    return pd.DataFrame(rows)


def comparisons(df: pd.DataFrame, baseline: str, n_boot: int = 2000) -> pd.DataFrame:
    per_case = df.groupby(["config", "id"])["passed"].mean().unstack(0)
    halluc = df.groupby(["config", "id"])["hallucinated"].mean().unstack(0)
    rows = []
    if baseline not in per_case.columns:
        return pd.DataFrame()
    for config in per_case.columns:
        if config == baseline:
            continue
        pass_cmp = paired_compare(per_case[baseline], per_case[config], n_boot=n_boot)
        hal_cmp = paired_compare(halluc[baseline], halluc[config], n_boot=n_boot)
        rows.append({
            "config": config,
            "paired_cases": pass_cmp.n_cases,
            "pass_diff": pass_cmp.mean_diff,
            "baseline_only_pass": pass_cmp.a_only,
            "config_only_pass": pass_cmp.b_only,
            "pass_p": pass_cmp.p_value,
            "halluc_diff": hal_cmp.mean_diff,
            "halluc_p": hal_cmp.p_value,
        })
    return pd.DataFrame(rows)


def critic_agreement(df: pd.DataFrame):
    ran = df[df["critic_ran"]]
    if ran.empty:
        return None, ran
    return agreement(ran["critic_flagged"].tolist(), ran["hallucinated"].tolist()), ran


def _plot(metrics: pd.DataFrame, out: Path) -> Path | None:
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except ImportError:
        return None
    fig, axes = plt.subplots(1, 2, figsize=(10, 3.6), constrained_layout=True)
    panels = [("pass_rate", "Cases passed"), ("hallucination_rate", "Answers with an untraceable number")]
    labels = metrics["config"].tolist()
    y = np.arange(len(labels))
    for ax, (col, title) in zip(axes, panels):
        est = np.array([iv.estimate for iv in metrics[col]]) * 100
        lo = np.array([iv.low for iv in metrics[col]]) * 100
        hi = np.array([iv.high for iv in metrics[col]]) * 100
        err = np.vstack([np.nan_to_num(est - lo), np.nan_to_num(hi - est)])
        ax.barh(y, est, xerr=err, color="#4f46e5" if col == "pass_rate" else "#d97706", alpha=0.85,
                error_kw={"ecolor": "#3f3f46", "capsize": 3, "lw": 1})
        ax.set_yticks(y, labels)
        ax.invert_yaxis()
        ax.set_xlim(0, 100)
        ax.set_xlabel("% (95% CI, cases resampled)")
        ax.set_title(title, fontsize=11, loc="left")
        ax.grid(axis="x", color="#e4e4e7", lw=0.8)
        ax.set_axisbelow(True)
        for side in ("top", "right"):
            ax.spines[side].set_visible(False)
    path = out / "ablation.png"
    fig.savefig(path, dpi=160)
    plt.close(fig)
    return path


def _p(p: float) -> str:
    return "n/a" if p is None or np.isnan(p) else ("< 0.001" if p < 0.001 else f"{p:.3f}")


def _diff(iv: Interval) -> str:
    if np.isnan(iv.estimate):
        return "n/a"
    return f"{iv.estimate * 100:+.1f} pp [{iv.low * 100:+.1f}, {iv.high * 100:+.1f}]"


def build_report(df: pd.DataFrame, baseline: str = "full", out_dir: str | Path = "out", n_boot: int = 2000) -> Path:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    metrics = config_metrics(df, n_boot=n_boot)
    comp = comparisons(df, baseline, n_boot=n_boot)
    crit, ran = critic_agreement(df[df["config"] == baseline] if baseline in set(df["config"]) else df)
    chart = _plot(metrics, out)

    lines = [
        "# Capita agent — ablation report",
        "",
        f"Generated {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')} from {df['run_file'].nunique()} run file(s), "
        f"{len(df)} answers, {df['id'].nunique()} distinct cases. Git: {', '.join(sorted(set(df['git_sha'].dropna()))) or 'unknown'}.",
        "",
        "Intervals are 95% percentile bootstrap CIs that resample **cases** (not answers), because repeated runs of one case are correlated. "
        "Comparisons are paired on case id; p-values are exact McNemar tests on majority-pass per case.",
        "",
        "## Per configuration",
        "",
        "| Config | Cases × runs | Pass rate | Fact accuracy | Hallucination rate | Claim grounding | Honesty pass | p50 / p95 | Tokens / answer | Errors |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]
    for _, m in metrics.iterrows():
        lines.append(
            f"| `{m.config}` | {m.cases} × {m.answers // max(1, m.cases)} | {m.pass_rate.fmt()} | {m.fact_accuracy.fmt()} | "
            f"{m.hallucination_rate.fmt()} | {m.claim_grounding.fmt()} | {m.honesty_pass.fmt()} | "
            f"{m.p50_s:.1f}s / {m.p95_s:.1f}s | {m.tokens_per_answer:,.0f} | {m.errors} |"
        )
    lines += ["", "*Hallucination rate*: share of answers containing at least one number that cannot be traced to tool results or the user's message.", ""]
    if chart:
        lines += [f"![Ablation chart]({chart.name})", ""]

    lines += [f"## Change vs `{baseline}`", ""]
    if comp.empty:
        lines += [f"Only one configuration present (or `{baseline}` missing); run another config to compare.", ""]
    else:
        lines += [
            "| Config | Paired cases | Δ pass rate | Cases only baseline passes | Cases only config passes | p | Δ hallucination rate | p |",
            "|---|---|---|---|---|---|---|---|",
        ]
        for _, c in comp.iterrows():
            lines.append(
                f"| `{c.config}` | {c.paired_cases} | {_diff(c.pass_diff)} | {c.baseline_only_pass} | {c.config_only_pass} | "
                f"{_p(c.pass_p)} | {_diff(c.halluc_diff)} | {_p(c.halluc_p)} |"
            )
        lines += ["", "With ~40 cases, only large effects reach significance; treat non-significant differences as *not shown*, not as *no effect*.", ""]

    lines += ["## Critic vs deterministic grounding check", ""]
    if crit is None:
        lines += ["The critic did not run in the selected answers.", ""]
    else:
        lines += [
            f"Over {len(ran)} answers where the critic ran (config `{baseline}`), taking the eval's grounding check as reference:",
            "",
            "| | Eval: untraceable number | Eval: clean |",
            "|---|---|---|",
            f"| **Critic flagged** | {crit.tp} | {crit.fp} |",
            f"| **Critic passed** | {crit.fn} | {crit.tn} |",
            "",
            f"- Precision {crit.precision.fmt()} · Recall {crit.recall.fmt()} · False-alarm rate {crit.false_alarm_rate.fmt()} · Cohen's κ {crit.kappa:.2f}",
            "- The reference only checks numbers; the critic also checks names, dates and claims, so some \"false alarms\" may be real non-numeric errors. Review them before concluding.",
            "",
        ]

    failing = (df.groupby(["config", "id"])["passed"].mean().reset_index().query("passed < 1"))
    if not failing.empty:
        lines += ["## Cases that failed at least once", "", "| Config | Case | Pass rate |", "|---|---|---|"]
        for _, f in failing.sort_values(["config", "passed"]).iterrows():
            lines.append(f"| `{f.config}` | {f.id} | {f.passed * 100:.0f}% |")
        lines.append("")

    report = out / "report.md"
    report.write_text("\n".join(lines))
    metrics_flat = metrics.copy()
    for col in ["pass_rate", "fact_accuracy", "hallucination_rate", "claim_grounding", "honesty_pass"]:
        metrics_flat[f"{col}_est"] = [iv.estimate for iv in metrics[col]]
        metrics_flat[f"{col}_lo"] = [iv.low for iv in metrics[col]]
        metrics_flat[f"{col}_hi"] = [iv.high for iv in metrics[col]]
        metrics_flat = metrics_flat.drop(columns=col)
    metrics_flat.to_csv(out / "metrics.csv", index=False)
    return report

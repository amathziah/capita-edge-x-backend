"""Statistics for small, repeated LLM evaluations.

Eval cases are not independent draws: the same case is run several times and
its runs are correlated. Intervals are therefore computed by resampling
*cases* (cluster bootstrap), and config-vs-config comparisons are paired on
case id.
"""
from __future__ import annotations

from dataclasses import dataclass
from math import comb, sqrt
from typing import Callable, Sequence

import numpy as np
import pandas as pd

Z95 = 1.959963984540054


@dataclass(frozen=True)
class Interval:
    estimate: float
    low: float
    high: float

    def fmt(self, pct: bool = True, digits: int = 1) -> str:
        if np.isnan(self.estimate):
            return "n/a"
        k = 100 if pct else 1
        unit = "%" if pct else ""
        if np.isnan(self.low) or np.isnan(self.high):
            return f"{self.estimate * k:.{digits}f}{unit} (too few cases for a CI)"
        return f"{self.estimate * k:.{digits}f}{unit} [{self.low * k:.{digits}f}, {self.high * k:.{digits}f}]"


def wilson(successes: int, n: int, z: float = Z95) -> Interval:
    """Wilson score interval for a binomial proportion (good at small n and near 0/1)."""
    if n <= 0:
        return Interval(float("nan"), float("nan"), float("nan"))
    p = successes / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return Interval(p, max(0.0, centre - half), min(1.0, centre + half))


def cluster_bootstrap(
    df: pd.DataFrame,
    statistic: Callable[[pd.DataFrame], float],
    cluster: str = "id",
    n_boot: int = 2000,
    seed: int = 7,
    alpha: float = 0.05,
) -> Interval:
    """Percentile CI for `statistic(df)`, resampling whole clusters (cases) with replacement."""
    estimate = float(statistic(df))
    groups = [g for _, g in df.groupby(cluster, sort=True)]
    if len(groups) < 2:
        return Interval(estimate, float("nan"), float("nan"))
    rng = np.random.default_rng(seed)
    stats = []
    for _ in range(n_boot):
        picks = rng.integers(0, len(groups), size=len(groups))
        sample = pd.concat([groups[i] for i in picks], ignore_index=True)
        value = statistic(sample)
        if value is not None and not np.isnan(value):
            stats.append(value)
    if not stats:
        return Interval(estimate, float("nan"), float("nan"))
    low, high = np.quantile(stats, [alpha / 2, 1 - alpha / 2])
    return Interval(estimate, float(low), float(high))


def binom_two_sided(k: int, n: int, p: float = 0.5) -> float:
    """Exact two-sided binomial test p-value (sum of outcomes no more likely than k)."""
    if n == 0:
        return 1.0
    probs = [comb(n, i) * p**i * (1 - p) ** (n - i) for i in range(n + 1)]
    observed = probs[k]
    return float(min(1.0, sum(q for q in probs if q <= observed * (1 + 1e-9))))


def mcnemar_exact(b: int, c: int) -> float:
    """Exact McNemar test on discordant pairs: b = A pass/B fail, c = A fail/B pass."""
    return binom_two_sided(min(b, c), b + c)


@dataclass(frozen=True)
class PairedComparison:
    n_cases: int
    a_only: int          # cases A passes (majority of runs) and B fails
    b_only: int
    mean_diff: Interval  # mean over cases of (B pass rate − A pass rate)
    p_value: float


def paired_compare(a: pd.Series, b: pd.Series, n_boot: int = 2000, seed: int = 7) -> PairedComparison:
    """Compare two configs on the same cases.

    `a` and `b` map case id → per-case pass rate (mean over that case's runs).
    Majority pass (rate > 0.5) feeds the exact McNemar test; the per-case rate
    difference gets a bootstrap CI.
    """
    joined = pd.concat({"a": a, "b": b}, axis=1).dropna()
    a_pass = joined["a"] > 0.5
    b_pass = joined["b"] > 0.5
    a_only = int((a_pass & ~b_pass).sum())
    b_only = int((~a_pass & b_pass).sum())
    diff = (joined["b"] - joined["a"]).to_numpy()
    if len(diff) == 0:
        nan = Interval(float("nan"), float("nan"), float("nan"))
        return PairedComparison(0, 0, 0, nan, float("nan"))
    rng = np.random.default_rng(seed)
    boots = [diff[rng.integers(0, len(diff), len(diff))].mean() for _ in range(n_boot)]
    low, high = np.quantile(boots, [0.025, 0.975])
    return PairedComparison(len(diff), a_only, b_only, Interval(float(diff.mean()), float(low), float(high)), mcnemar_exact(a_only, b_only))


@dataclass(frozen=True)
class Agreement:
    tp: int  # critic flagged, eval found unsupported numbers
    fp: int  # critic flagged a clean answer
    fn: int  # critic missed unsupported numbers
    tn: int
    precision: Interval
    recall: Interval
    false_alarm_rate: Interval
    kappa: float


def cohen_kappa(tp: int, fp: int, fn: int, tn: int) -> float:
    n = tp + fp + fn + tn
    if n == 0:
        return float("nan")
    po = (tp + tn) / n
    pe = ((tp + fp) * (tp + fn) + (fn + tn) * (fp + tn)) / (n * n)
    return float("nan") if pe == 1 else (po - pe) / (1 - pe)


def agreement(flagged: Sequence[bool], truth: Sequence[bool]) -> Agreement:
    """Critic flags vs the eval's deterministic grounding check (treated as reference)."""
    f = np.asarray(flagged, dtype=bool)
    t = np.asarray(truth, dtype=bool)
    tp = int((f & t).sum())
    fp = int((f & ~t).sum())
    fn = int((~f & t).sum())
    tn = int((~f & ~t).sum())
    return Agreement(
        tp, fp, fn, tn,
        precision=wilson(tp, tp + fp),
        recall=wilson(tp, tp + fn),
        false_alarm_rate=wilson(fp, fp + tn),
        kappa=cohen_kappa(tp, fp, fn, tn),
    )

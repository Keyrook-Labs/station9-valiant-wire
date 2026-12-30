"""Voice link latency and barge-in cutover telemetry for Station 9: Valiant Wire."""

from __future__ import annotations

from collections import deque
from math import ceil

WINDOW = 256


def percentile_ms(samples: list[float] | deque[float], p: float) -> float | None:
    """Nearest-rank percentile in milliseconds, rounded to 1 decimal place."""
    if not samples:
        return None
    ordered = sorted(samples)
    idx = max(0, min(len(ordered) - 1, ceil((p / 100.0) * len(ordered)) - 1))
    return round(ordered[idx], 1)


def _metric_summary(samples: deque[float]) -> dict:
    if not samples:
        return {"count": 0, "lastMs": None, "avgMs": None, "p50Ms": None, "p95Ms": None}
    return {
        "count": len(samples),
        "lastMs": round(samples[-1], 1),
        "avgMs": round(sum(samples) / len(samples), 1),
        "p50Ms": percentile_ms(samples, 50),
        "p95Ms": percentile_ms(samples, 95),
    }


class VoiceLatencyTracker:
    """Bounded per-case rolling tracker for TTFT, full turn duration, and barge-in cutover latency."""

    def __init__(self, *, maxlen: int = WINDOW) -> None:
        self.ttft: deque[float] = deque(maxlen=maxlen)
        self.turn: deque[float] = deque(maxlen=maxlen)
        self.barge_in_cutover: deque[float] = deque(maxlen=maxlen)
        self.error_recoveries: int = 0
        self.silence_reprompts: int = 0

    def record_ttft(self, ms: float) -> float:
        value = round(max(0.0, float(ms)), 1)
        self.ttft.append(value)
        return value

    def record_turn(self, ms: float) -> float:
        value = round(max(0.0, float(ms)), 1)
        self.turn.append(value)
        return value

    def record_barge_in_cutover(self, ms: float) -> float:
        value = round(max(0.0, float(ms)), 1)
        self.barge_in_cutover.append(value)
        return value

    def record_error_recovery(self) -> int:
        self.error_recoveries += 1
        return self.error_recoveries

    def record_silence_reprompt(self) -> None:
        self.silence_reprompts += 1

    def summary(self, *, fallback_ttft: list[float] | None = None) -> dict:
        """Returns the latency object carried on snapshots and audits.

        Preserves the v1.8 top-level `samples`, `lastTtftMs`, and `averageTtftMs` keys while adding
        structured `ttft`, `turn`, and `bargeInCutover` percentile breakdowns.
        """
        ttft_samples = self.ttft if self.ttft else deque(
            (round(max(0.0, float(v)), 1) for v in (fallback_ttft or ())),
            maxlen=WINDOW,
        )
        ttft_stat = _metric_summary(ttft_samples)
        return {
            "samples": ttft_stat["count"],
            "lastTtftMs": ttft_stat["lastMs"],
            "averageTtftMs": ttft_stat["avgMs"],
            "ttft": ttft_stat,
            "turn": _metric_summary(self.turn),
            "bargeInCutover": _metric_summary(self.barge_in_cutover),
            "errorRecoveries": self.error_recoveries,
            "silenceReprompts": self.silence_reprompts,
        }

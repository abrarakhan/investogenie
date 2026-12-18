#!/usr/bin/env python3
"""JSON stdin/stdout boundary for server-authoritative strategy mathematics."""
from __future__ import annotations

import json
import math
import sys

from strategy_math.common import Bar
from strategy_math.capped_entry import assess as assess_capped_entry
from strategy_math.strong_swing import assess as assess_strong_swing
from strategy_math.momentum import assess_both as assess_momentum
from strategy_math.trend_execution import assess as assess_trend_execution
from strategy_math.armed_swing import (STATUS_ORDER as ARMED_STATUS_ORDER, assess as assess_armed_swing,
                                       results_calendar_coverage)
from strategy_math.ledger import (assess as assess_ledger, assess_trades as assess_ledger_trades,
                                   assess_gtt as assess_ledger_gtt, assess_progress as assess_ledger_progress,
                                   strategy_follow_up as assess_ledger_followup, assess_overlay as assess_ledger_overlay)
from strategy_math.ledger import assess_news
from strategy_math.swing_scan import (assess as assess_swing_scan, cross_section as assess_swing_cross_section,
                                      levels_for_screen as assess_swing_levels)
from strategy_math.probability import assess as assess_probability
from strategy_math.long_term import assess as assess_long_term, score_fundamentals
from strategy_math.adaptive_allocation import backtest as adaptive_backtest, select_pair
from strategy_math.tactical_radar import assess as assess_tactical_radar


def _json_safe(value):
    """Match JSON.stringify: non-finite JavaScript numbers become null."""
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_json_safe(item) for item in value]
    return value


def _dispatch(request: dict) -> dict:
    engine = request.get("engine")
    inputs = request.get("inputs")
    shared = request.get("shared")
    if not isinstance(inputs, list):
        raise ValueError("inputs must be a list")
    if isinstance(shared, dict) and shared:
        if isinstance(shared.get("benchmarkBars"), list):
            shared = {**shared, "benchmarkBars": [Bar.from_json(item) for item in shared["benchmarkBars"]]}
        inputs = [{**shared, **item} if isinstance(item, dict) else item for item in inputs]
    if engine == "capped_entry":
        results = [assess_capped_entry(item) for item in inputs]
    elif engine == "strong_swing":
        results = [assess_strong_swing(item) for item in inputs]
        status_order = {"EXECUTION_READY": 0, "WAIT_FOR_ENTRY": 1, "WATCHLIST": 2, "UNVERIFIED": 3, "RISK_OFF": 4, "INVALIDATED": 5}
        order = sorted(range(len(results)), key=lambda index: (
            status_order[results[index]["status"]], -results[index]["strengthScore"],
            -float(inputs[index].get("baseScore") or 0), -float(inputs[index].get("rankScore") or float("-inf")),
            str(inputs[index].get("ticker") or ""),
        ))
        for rank, index in enumerate(order, 1):
            results[index]["pythonRank"] = rank
    elif engine == "momentum":
        results = [assess_momentum(item) for item in inputs]
        legacy_order = {"ENTRY_READY": 0, "BREAKOUT_TRIGGERED": 1, "WAIT_FOR_PULLBACK": 2, "EARLY_WATCH": 3, "NOT_QUALIFIED": 4}
        v2_order = {"MOMENTUM_READY": 0, "EXECUTION_BLOCKED": 1, "FIRST_THRUST": 2, "RETEST_SETUP": 3,
                    "PRE_IGNITION": 4, "LATE_PROFIT_BOOKING": 5, "FAILED_BREAKOUT": 6, "NOT_QUALIFIED": 7}
        for key, statuses, score_key, rank_name in (
            ("legacyPlan", legacy_order, "legacy", "legacyRank"),
            ("v2Plan", v2_order, "v2", "v2Rank"),
        ):
            order = sorted(range(len(results)), key=lambda index: (
                statuses[results[index][key]["status"]], -results[index][score_key]["score"],
                -float(inputs[index].get("baseScore") or 0), str(inputs[index].get("ticker") or ""),
            ))
            for rank, index in enumerate(order, 1):
                results[index][rank_name] = rank
    elif engine == "armed_swing":
        results = [assess_armed_swing(item) for item in inputs]
        # Mirrors rankArmedSwingCandidates: actionable first, then stronger leaders closer to
        # their trigger. Ranking belongs here so TypeScript never re-orders the book.
        order = sorted(range(len(results)), key=lambda index: (
            ARMED_STATUS_ORDER[results[index]["status"]],
            -results[index]["strengthScore"],
            -(results[index]["rsPercentile"] if results[index]["rsPercentile"] is not None else -1),
            abs(results[index]["distanceToTriggerAtr"]),
            str(inputs[index].get("ticker") or ""),
        ))
        for rank, index in enumerate(order, 1):
            results[index]["pythonRank"] = rank
    elif engine == "results_coverage":
        results = [results_calendar_coverage(item) for item in inputs]
    elif engine == "ledger_gtt":
        results = [assess_ledger_gtt(item) for item in inputs]
    elif engine == "ledger_progress":
        results = [assess_ledger_progress(item) for item in inputs]
    elif engine == "ledger_followup":
        results = [assess_ledger_followup(item) for item in inputs]
    elif engine == "ledger_overlay":
        results = [assess_ledger_overlay(item) for item in inputs]
    elif engine == "news_swing":
        results = [assess_news(item) for item in inputs]
        order = sorted(range(len(results)), key=lambda index: (
            1 if results[index]["state"] == "RISK_OFF" else 0,
            -results[index]["combinedScore"], -results[index]["newsAdjustment"],
            -results[index]["technicalScore"], str(inputs[index].get("ticker") or ""),
        ))
        for rank, index in enumerate(order, 1): results[index]["pythonRank"] = rank
    elif engine == "ledger_trades":
        results = [assess_ledger_trades(item) for item in inputs]
    elif engine == "ledger":
        # One summary per request, but the boundary is a batch everywhere else, so keep shape.
        results = [assess_ledger(item) for item in inputs]
    elif engine == "swing_scan":
        results = [assess_swing_scan(item) for item in inputs]
    elif engine == "swing_cross_section":
        results = [assess_swing_cross_section(item) for item in inputs]
    elif engine == "swing_levels":
        results = [assess_swing_levels(item) for item in inputs]
    elif engine == "trend_execution":
        results = [assess_trend_execution(item) for item in inputs]
        statuses = {"TREND_CONTINUATION_READY": 0, "CONTINUATION_WATCH": 1, "IMPULSE_DETECTED": 2, "EXTENDED_RISK": 3}
        midway_variants = {"STAGE2_IMPULSE", "EP_REBOUND", "STAIR_STEP"}
        order = sorted(range(len(results)), key=lambda index: (
            -int(bool(results[index].get("effectiveReady"))),
            -int(
                inputs[index]["candidate"].get("metrics", {}).get("setup_variant") in midway_variants
                and results[index].get("effectiveStatus", inputs[index]["candidate"]["status"]) != "EXTENDED_RISK"
            ),
            -int(inputs[index]["candidate"].get("metrics", {}).get("developing_staircase") is True),
            statuses[results[index].get("effectiveStatus", inputs[index]["candidate"]["status"])],
            -float(inputs[index]["candidate"]["score"]),
            -int(inputs[index]["candidate"].get("metrics", {}).get("catalyst_tag") == "EP"),
            str(inputs[index]["candidate"].get("ticker") or ""),
        ))
        for rank, index in enumerate(order, 1):
            results[index]["pythonRank"] = rank
    elif engine == "probability":
        results = [assess_probability(item) for item in inputs]
    elif engine == "long_term_history":
        results = [assess_long_term(item) for item in inputs]
    elif engine == "long_term_scores":
        results = [score_fundamentals(item) for item in inputs]
    elif engine == "adaptive_pair":
        results = [select_pair(item["candidates"]) for item in inputs]
    elif engine == "adaptive_backtest":
        results = [adaptive_backtest(item) for item in inputs]
    elif engine == "tactical_radar":
        results = [assess_tactical_radar(item) for item in inputs]
    else:
        raise ValueError(f"unsupported strategy engine: {engine}")
    return {"engine": engine, "results": _json_safe(results)}


def main() -> int:
    if "--serve" in sys.argv[1:]:
        for line in sys.stdin:
            text = line.strip()
            if not text:
                continue
            req_id = None
            try:
                request = json.loads(text)
                req_id = request.get("id")
                payload = _dispatch(request)
                response = {"id": req_id, "ok": True, **payload}
            except Exception as exc:
                response = {"id": req_id, "ok": False, "error": str(exc)}
            sys.stdout.write(json.dumps(response, allow_nan=False, separators=(",", ":")) + "\n")
            sys.stdout.flush()
        return 0
    payload = _dispatch(json.load(sys.stdin))
    json.dump(payload, sys.stdout, allow_nan=False, separators=(",", ":"))
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

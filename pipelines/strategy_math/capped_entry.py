"""Entry screening shared by Top Picks, alerts, and historical fill review."""
from decimal import Decimal, ROUND_FLOOR

MIN_REWARD_RISK = Decimal("2")
ROUND_TRIP_COST = Decimal("0.003")


def assess(item):
    bars = item["bars"]
    mode = item["mode"]
    empty = {"state": "Watch only", "trigger": None, "maximumEntry": None, "stop": None, "resistance": None}
    if len(bars) < 12:
        return empty
    latest = bars[-1]
    if mode == "pullback":
        recent = bars[-3:]
        trigger = latest["high"]
        stop = min(bar["low"] for bar in recent)
        prior_high = max(bar["high"] for bar in bars[-12:-3])
        if latest["close"] >= trigger or trigger >= prior_high:
            return empty
    else:
        trigger, stop = item["trigger"], item["stop"]
        if not trigger or not stop:
            return empty
    if not 0 < stop < trigger:
        return empty
    highs = [bar["high"] for bar in bars[:-2]]
    resistance = min((high for i, high in enumerate(highs[1:-1], 1)
                      if high > trigger and high >= highs[i-1] and high >= highs[i+1]), default=None)
    if resistance is None:
        return {**empty, "trigger": trigger, "stop": stop}
    # At the cap, upside less costs must cover twice the downside plus costs.
    cap = (Decimal(str(resistance)) + MIN_REWARD_RISK * Decimal(str(stop))) / (
        (1 + MIN_REWARD_RISK) * (1 + ROUND_TRIP_COST)
    )
    cap = float(cap.quantize(Decimal("0.01"), rounding=ROUND_FLOOR))
    result = {"state": "Waiting for reclaim" if mode == "pullback" else "Waiting for breakout",
              "trigger": trigger, "maximumEntry": cap, "stop": stop, "resistance": resistance}
    if cap < trigger:
        return {**result, "state": "Insufficient room"}
    if not item["verified"]:
        return {**result, "state": "Quote unverified"}
    if item["ask"] > cap:
        return {**result, "state": "Extended · wait for retest"}
    if item["last"] < trigger or item["ask"] < trigger or not item.get("setupReady", True):
        return result
    return {**result, "state": "Entry zone"}

#!/usr/bin/env python3
"""Build the "play-out" win-probability model the app ships.

The model never looks at who won a game. It learns from finished hands how often
a bid is made and how the points fall, then works out the chance of winning from
every score by playing hands out under the app's own rules:

- a side at 500 or more wins by making its bid;
- a side at 500 or more wins when the other side bids and goes set, unless
  "must win by making bid" is on;
- a 1,000 point spread ends the game.

It writes two small tables (one per rule) and the bid numbers to
js/modules/02-win-prob-tables.js. Real games stay in the private generated/
folder; the shipped file holds only totals over all hands.
"""

from __future__ import annotations

import argparse
import base64
import importlib.util
import json
import os
import re
import sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Mapping, Optional, Sequence, Tuple

import numpy as np
from scipy.optimize import minimize

SCRIPT_DIRECTORY = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIRECTORY.parent
DEFAULT_INPUT = SCRIPT_DIRECTORY / "generated" / "games_normalized_v2.json"
DEFAULT_REPORT = SCRIPT_DIRECTORY / "generated" / "play_out_report.json"
RUNTIME_MODULE = REPO_ROOT / "js" / "modules" / "02-win-prob-tables.js"

WIN_SCORE = 500
SPREAD_LIMIT = 1000

# The solver works in 5-point steps; the app gets every fourth value and draws
# straight lines between them (about 0.1 points of error on average).
SOLVE_MIN, SOLVE_MAX, SOLVE_STEP = -900, 1100, 5
TABLE_MIN, TABLE_MAX, TABLE_STEP = -600, 800, 20

# Scores beyond these say nothing new about how a hand is bid or played.
SCORE_FLOOR, SCORE_CEILING = -200, 520
# Almost every recorded bid is between these. Outside them the make rate is held
# at the nearest end instead of being guessed.
BID_FLOOR, BID_CEILING = 100, 160

# Leads of 600+ were shown as 95% but won 87% of the time, so log-odds past 90%
# are compressed. Below that nothing changes.
SOFTEN_FROM, SOFTEN_SLOPE = 2.2, 0.35

# The player-history adjustment is unchanged from the v2 model.
PLAYER_PRIOR = {
    "betaAlpha": 12,
    "playerWinLogOddsCoefficient": 0.5,
    "opponentAdjustedL2": 0.05,
    "opponentAdjustedCoefficient": 0.25,
    "maximumSweeps": 60,
    "convergenceTolerance": 1e-8,
}


def sigmoid(values):
    return 1.0 / (1.0 + np.exp(-np.clip(values, -60.0, 60.0)))


def logit(probabilities):
    clipped = np.clip(probabilities, 1e-6, 1.0 - 1e-6)
    return np.log(clipped / (1.0 - clipped))


def soften(probabilities):
    log_odds = logit(probabilities)
    size = np.abs(log_odds)
    size = np.where(size > SOFTEN_FROM, SOFTEN_FROM + SOFTEN_SLOPE * (size - SOFTEN_FROM), size)
    return sigmoid(np.sign(log_odds) * size)


# --- Hands -----------------------------------------------------------------


@dataclass
class Hands:
    bid: np.ndarray
    bidder_points: np.ndarray
    other_points: np.ndarray
    bidder_total: np.ndarray  # before the hand
    other_total: np.ndarray

    @property
    def made(self) -> np.ndarray:
        return self.bidder_points >= 0


def collect_hands(games: Sequence[Mapping[str, object]]) -> Hands:
    rows: List[Tuple[float, ...]] = []
    for game in games:
        totals = dict(game["startingTotals"])
        for hand in sorted(game["rounds"], key=lambda item: item["roundIndex"]):
            bidder = hand.get("biddingTeam")
            if bidder in {"us", "dem"}:
                other = "dem" if bidder == "us" else "us"
                row = (
                    hand["bidAmount"], hand[f"{bidder}Points"], hand[f"{other}Points"],
                    totals[bidder], totals[other],
                )
                # Leaves out the rare hand where the side that did not bid lost
                # points: a table-talk penalty, not a card result.
                if row[0] > 0 and abs(row[1]) <= 360 and 0 <= row[2] <= 360:
                    rows.append(row)
            totals = dict(hand["runningTotals"])
    if not rows:
        raise ValueError("The normalized dataset contains no usable hands.")
    return Hands(*np.asarray(rows, dtype=np.float64).T)


def held(score):
    return np.clip(score, SCORE_FLOOR, SCORE_CEILING)


def bid_side_features(own, other):
    """How the scores tilt the auction. Swapping the sides flips every sign."""
    late = lambda score: np.maximum(0.0, held(score) - 350.0)
    return np.stack([(held(other) - held(own)) / 200.0, (late(other) - late(own)) / 100.0], axis=-1)


def make_features(own, other):
    return np.stack([
        np.ones_like(own, dtype=np.float64),
        held(other) / 300.0 - 0.5,
        np.maximum(0.0, held(other) - 350.0) / 100.0,
        held(own) / 300.0 - 0.5,
    ], axis=-1)


def fit_logistic(features: np.ndarray, labels: np.ndarray, l2: float, penalize_first: bool) -> np.ndarray:
    penalty = np.full(features.shape[1], l2)
    if not penalize_first:
        penalty[0] = 0.0

    def objective(weights):
        log_odds = features @ weights
        value = np.sum(np.logaddexp(0.0, log_odds) - labels * log_odds) + 0.5 * np.sum(penalty * weights ** 2)
        return value, features.T @ (sigmoid(log_odds) - labels) + penalty * weights

    return minimize(objective, np.zeros(features.shape[1]), jac=True, method="L-BFGS-B").x


@dataclass
class HandModel:
    bid_side_weights: np.ndarray
    make_weights: np.ndarray
    make_per_ten_points: float
    made_counts: Dict[Tuple[int, int], int]  # (bidder points, other points)
    set_counts: Dict[Tuple[int, int], int]
    hands: int


def fit_hand_model(hands: Hands) -> HandModel:
    made = hands.made
    side = bid_side_features(hands.bidder_total, hands.other_total)
    bid = np.clip(hands.bid, BID_FLOOR, BID_CEILING)

    def counts(mask):
        pairs = zip(
            (5 * np.round(hands.bidder_points[mask] / 5)).astype(int).tolist(),
            (5 * np.round(hands.other_points[mask] / 5)).astype(int).tolist(),
        )
        return dict(sorted(Counter(pairs).items()))

    return HandModel(
        bid_side_weights=fit_logistic(
            np.concatenate([side, -side]),
            np.concatenate([np.ones(len(side)), np.zeros(len(side))]), 1.0, True,
        ),
        make_weights=fit_logistic(
            make_features(hands.bidder_total, hands.other_total), made.astype(float), 4.0, False,
        ),
        make_per_ten_points=float(fit_logistic(
            np.stack([np.ones(len(bid)), (bid - 130.0) / 10.0], axis=-1), made.astype(float), 1.0, False,
        )[1]),
        made_counts=counts(made),
        set_counts=counts(~made),
        hands=len(made),
    )


# --- Playing the game out --------------------------------------------------


def solve(model: HandModel, must_win_by_bid: bool, sweeps: int = 150, tolerance: float = 1e-5) -> np.ndarray:
    """Us's chance of winning from every score, before a hand is bid.

    Repeatedly replaces each score's chance with the average over the next hand
    until nothing changes.
    """
    scores = np.arange(SOLVE_MIN, SOLVE_MAX + 1, SOLVE_STEP, dtype=np.float64)
    size = len(scores)
    us, dem = np.meshgrid(scores, scores, indexing="ij")
    us_bids = sigmoid(bid_side_features(us, dem) @ model.bid_side_weights)
    us_makes = sigmoid(make_features(us, dem) @ model.make_weights)
    dem_makes = sigmoid(make_features(dem, us) @ model.make_weights)
    branch_chance = {
        ("us", True): us_bids * us_makes,
        ("us", False): us_bids * (1.0 - us_makes),
        ("dem", True): (1.0 - us_bids) * dem_makes,
        ("dem", False): (1.0 - us_bids) * (1.0 - dem_makes),
    }

    outcomes = []
    for bidder, made in branch_chance:
        counts = model.made_counts if made else model.set_counts
        total = sum(counts.values())
        for (bidder_points, other_points), count in counts.items():
            us_points, dem_points = (
                (bidder_points, other_points) if bidder == "us" else (other_points, bidder_points)
            )
            us_after, dem_after = us + us_points, dem + dem_points
            winner_side = bidder if made else ("dem" if bidder == "us" else "us")
            reached = (us_after if winner_side == "us" else dem_after) >= WIN_SCORE
            if not made and must_win_by_bid:
                reached = np.zeros_like(reached)
            spread = np.abs(us_after - dem_after) >= SPREAD_LIMIT
            finished = reached | spread
            us_won = np.where(spread, us_after > dem_after, winner_side == "us").astype(np.float64)
            rows = np.clip(np.arange(size) + us_points // SOLVE_STEP, 0, size - 1)
            columns = np.clip(np.arange(size) + dem_points // SOLVE_STEP, 0, size - 1)
            outcomes.append(((bidder, made), count / total, np.ix_(rows, columns), finished, us_won))

    chance = sigmoid((us - dem) / 250.0)
    for _ in range(sweeps):
        branches = {key: np.zeros_like(chance) for key in branch_chance}
        for key, weight, after, finished, us_won in outcomes:
            branches[key] += weight * np.where(finished, us_won, chance[after])
        updated = sum(branch_chance[key] * branches[key] for key in branches)
        change = float(np.abs(updated - chance).max())
        chance = updated
        if change < tolerance:
            break
    else:
        raise ValueError("The play-out did not settle.")
    return (chance + 1.0 - chance.T) / 2.0  # exact when the sides swap


def table_scores() -> np.ndarray:
    return np.arange(TABLE_MIN, TABLE_MAX + 1, TABLE_STEP)


def pack_table(chance: np.ndarray) -> str:
    """One byte for every score where Us leads; the rest is its mirror image."""
    index = (table_scores() - SOLVE_MIN) // SOLVE_STEP
    table = soften(chance[np.ix_(index, index)])
    lead = table[np.tril_indices(len(index), -1)]
    # With both sides near 500 the next made bid wins, so a small lead is worth
    # nothing and lands a hair under even (the side behind bids a little more
    # often). Showing the leader as the underdog would only look wrong.
    if lead.min() < 0.49:
        raise ValueError(f"A side that leads came out at {lead.min():.3f}; expected about even or better.")
    lead = np.maximum(lead, 0.5)
    return base64.b64encode(np.round((lead - 0.5) * 510.0).astype(np.uint8).tobytes()).decode("ascii")


def unpack_table(packed: str) -> np.ndarray:
    size = len(table_scores())
    table = np.full((size, size), 0.5)
    lead = 0.5 + np.frombuffer(base64.b64decode(packed), dtype=np.uint8) / 510.0
    rows, columns = np.tril_indices(size, -1)
    table[rows, columns] = lead
    table[columns, rows] = 1.0 - lead
    return table


def table_chance(table: np.ndarray, us, dem) -> np.ndarray:
    """The app's lookup: straight lines between the four nearest table scores."""
    us, dem = np.asarray(us, dtype=np.float64), np.asarray(dem, dtype=np.float64)
    last = table.shape[0] - 1
    row = np.clip((us - TABLE_MIN) / TABLE_STEP, 0, last)
    column = np.clip((dem - TABLE_MIN) / TABLE_STEP, 0, last)
    r, c = np.minimum(row.astype(int), last - 1), np.minimum(column.astype(int), last - 1)
    y, x = row - r, column - c
    value = (
        table[r, c] * (1 - y) * (1 - x) + table[r + 1, c] * y * (1 - x)
        + table[r, c + 1] * (1 - y) * x + table[r + 1, c + 1] * y * x
    )
    return np.where(np.abs(us - dem) >= SPREAD_LIMIT, (us > dem).astype(float), value)


def bid_numbers(model: HandModel) -> Dict[str, object]:
    made: Counter = Counter()
    for (bidder_points, other_points), count in model.made_counts.items():
        if other_points == (0 if bidder_points == 360 else 180 - bidder_points):
            made[bidder_points] += count
    against: Counter = Counter()
    for (_, other_points), count in model.set_counts.items():
        against[other_points] += count
    return {
        "makeWeights": [round(float(weight), 6) for weight in model.make_weights],
        "makePerTenPoints": round(model.make_per_ten_points, 6),
        "lowest": BID_FLOOR,
        "highest": BID_CEILING,
        "madePoints": [[points, count] for points, count in sorted(made.items())],
        "pointsAgainstSet": [[points, count] for points, count in sorted(against.items())],
    }


def bid_chances(table: np.ndarray, bids: Mapping[str, object], us, dem, us_bids, bid, must_win_by_bid: bool):
    """Us's chance once a bid is known: (now, if made, if set). Mirrors the app."""
    us, dem, bid = (np.asarray(value, dtype=np.float64) for value in (us, dem, bid))
    us_bids = np.asarray(us_bids, dtype=bool)
    own, other = np.where(us_bids, us, dem), np.where(us_bids, dem, us)

    def after(bidder_points, other_points, made):
        own_after, other_after = own + bidder_points, other + other_points
        us_after = np.where(us_bids, own_after, other_after)
        dem_after = np.where(us_bids, other_after, own_after)
        chance = table_chance(table, us_after, dem_after)
        if made:
            return np.where(own_after >= WIN_SCORE, us_bids.astype(float), chance)
        if must_win_by_bid:
            return chance
        return np.where(other_after >= WIN_SCORE, (~us_bids).astype(float), chance)

    made_sum, made_weight = np.zeros_like(us), np.zeros_like(us)
    for points, count in bids["madePoints"]:
        weight = np.where(points >= bid, count, 0)
        made_sum += weight * after(points, 0 if points == 360 else 180 - points, True)
        made_weight += weight
    if_made = made_sum / made_weight
    total = sum(count for _, count in bids["pointsAgainstSet"])
    if_set = sum(count * after(-bid, points, False) for points, count in bids["pointsAgainstSet"]) / total
    make = sigmoid(
        make_features(own, other) @ np.asarray(bids["makeWeights"])
        + bids["makePerTenPoints"] * (np.clip(bid, bids["lowest"], bids["highest"]) - 130.0) / 10.0
    )
    return make * if_made + (1.0 - make) * if_set, if_made, if_set


# --- Output ----------------------------------------------------------------


def load_module(name: str, filename: str):
    specification = importlib.util.spec_from_file_location(name, SCRIPT_DIRECTORY / filename)
    module = importlib.util.module_from_spec(specification)
    sys.modules[name] = module
    specification.loader.exec_module(module)
    return module


def build_artifact(games: Sequence[Mapping[str, object]], fingerprint: str) -> Dict[str, object]:
    model = fit_hand_model(collect_hands(games))
    with ThreadPoolExecutor(max_workers=2) as pool:
        standard, must_win = pool.map(lambda rule: pack_table(solve(model, rule)), (False, True))
    return {
        "modelId": f"play-out-{len(games)}g-{model.hands}h-{fingerprint[:8]}",
        "games": len(games),
        "hands": model.hands,
        "grid": {"min": TABLE_MIN, "step": TABLE_STEP, "size": len(table_scores())},
        "bids": bid_numbers(model),
        "players": PLAYER_PRIOR,
        "tables": {"standard": standard, "mustWin": must_win},
    }


def runtime_module_source(artifact: Mapping[str, object]) -> str:
    # Keep each short list on one line.
    source = re.sub(
        r"\[\s+([^\[\]{}]*?)\s+\]",
        lambda match: f"[{re.sub(r'\s+', ' ', match.group(1))}]",
        json.dumps(artifact, indent=2),
    )
    return (
        '"use strict";\n\n'
        "// --- Win-probability tables ---\n"
        '// Generated by "Logistic Regression Model/run_play_out_model.py --write-app". Do not edit by hand.\n'
        "// tables: Us's chance of winning at every score where Us leads, one byte each (see getPlayOutTable).\n"
        f"const WIN_PROB_MODEL = Object.freeze({source});\n"
    )


def evaluate(games: List[Mapping[str, object]], holdout_from: str) -> Dict[str, object]:
    """Fit on games before the date and score every hand of the later ones."""
    candidate = load_module("rook_normalized_candidate_for_play_out", "run_normalized_candidate.py")
    replay = load_module("rook_engine_replay_for_play_out", "run_engine_replay.py")
    fit_games = [game for game in games if game["completedAt"] < holdout_from]
    artifact = build_artifact(fit_games, "holdout0")
    table = unpack_table(artifact["tables"]["standard"])
    signals = replay.build_library_bradley_terry_signals(games, PLAYER_PRIOR["opponentAdjustedL2"])
    corrections: Dict[int, List[float]] = {}
    for context in replay.build_library_contexts(games):
        corrections.setdefault(context.game_index, []).append(
            PLAYER_PRIOR["playerWinLogOddsCoefficient"]
            * replay.player_win_signal(context, PLAYER_PRIOR["betaAlpha"])
            + PLAYER_PRIOR["opponentAdjustedCoefficient"] * signals[(context.game_index, context.library_id)]
        )

    v2 = json.loads((REPO_ROOT / "js" / "model_runtime_v2.json").read_text(encoding="utf-8"))
    v2_weights = np.asarray([v2["coefficients"][name] for name in candidate.SYMMETRIC_FEATURE_NAMES])
    rows = []
    for game_index, game in enumerate(games):
        if game["completedAt"] < holdout_from:
            continue
        hands = sorted(game["rounds"], key=lambda item: item["roundIndex"])
        for index in range(1, len(hands)):
            before, hand = hands[index - 1], hands[index]
            totals = before["runningTotals"]
            earlier = hands[index - 2]["runningTotals"] if index > 1 else None
            difference = totals["us"] - totals["dem"]
            features = candidate.make_symmetric_features(
                index - 1, totals["us"], totals["dem"], difference,
                difference - (earlier["us"] - earlier["dem"]) if earlier else 0.0,
                before["bidAmount"], {"us": 1.0, "dem": -1.0}.get(before["biddingTeam"], 0.0),
                before["usPoints"] - before["demPoints"],
            )
            rows.append((
                game_index, totals["us"], totals["dem"], hand["biddingTeam"] == "us", hand["bidAmount"],
                1.0 if game["winner"] == "us" else 0.0, float(features @ v2_weights),
            ))
    if not rows:
        raise ValueError("No games were played after the holdout date.")
    game_index, us, dem, us_bids, bid, won, v2_log_odds = (np.asarray(column) for column in zip(*rows))
    now, _, _ = bid_chances(table, artifact["bids"], us, dem, us_bids.astype(bool), bid, False)

    def metrics(log_odds, mask):
        losses, briers, right = [], [], []
        for row in np.flatnonzero(mask):
            chance = np.clip(sigmoid(log_odds[row] + np.asarray(corrections[int(game_index[row])])), 1e-6, 1 - 1e-6)
            losses.append(np.mean(-(won[row] * np.log(chance) + (1 - won[row]) * np.log(1 - chance))))
            briers.append(np.mean((chance - won[row]) ** 2))
            right.append(np.mean((chance > 0.5) == (won[row] > 0.5)))
        _, inverse, counts = np.unique(game_index[mask], return_inverse=True, return_counts=True)
        weights = 1.0 / counts[inverse]
        return {
            "hands": len(losses), "games": len(counts),
            "logLossPerHand": float(np.mean(losses)), "logLossPerGame": float(np.average(losses, weights=weights)),
            "brierPerHand": float(np.mean(briers)), "accuracyPerHand": float(np.mean(right)),
        }

    late = np.maximum(us, dem) >= 380
    return {
        "holdoutFrom": holdout_from,
        "fitGames": len(fit_games),
        "note": "v2 was fitted on games up to 2026-08-21, so an earlier date flatters it.",
        **{
            name: {
                "v2": metrics(v2_log_odds, mask),
                "playOut": metrics(logit(table_chance(table, us, dem)), mask),
                "playOutWithBid": metrics(logit(now), mask),
            }
            for name, mask in (("allHands", np.ones(len(us), dtype=bool)), ("someoneAt380", late))
        },
    }


def write_private_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    os.chmod(path, 0o600)


def main(arguments: Optional[Sequence[str]] = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", type=Path, default=DEFAULT_INPUT, help="normalized games (private)")
    parser.add_argument("--report", type=Path, default=DEFAULT_REPORT, help="private evaluation report")
    parser.add_argument("--holdout-from", default="2026-08-21T00:04", help="score games played from this time on")
    parser.add_argument("--skip-evaluation", action="store_true", help="only build the model")
    parser.add_argument("--write-app", action="store_true", help=f"write {RUNTIME_MODULE.relative_to(REPO_ROOT)}")
    options = parser.parse_args(arguments)

    payload = json.loads(options.input.read_text(encoding="utf-8"))
    games = sorted(payload["games"], key=lambda game: (game["completedAt"], game["gameId"]))
    fingerprint = load_module(
        "rook_normalized_candidate_fingerprint", "run_normalized_candidate.py",
    ).training_data_sha256(payload)
    if not options.skip_evaluation:
        report = evaluate(games, options.holdout_from)
        write_private_json(options.report, report)
        print(json.dumps(report, indent=2))
    # Every game goes into the shipped tables; the report above never does.
    artifact = build_artifact(games, fingerprint)
    if options.write_app:
        RUNTIME_MODULE.write_text(runtime_module_source(artifact), encoding="utf-8")
    print(f"{artifact['modelId']}{' written to the app' if options.write_app else ' (not written; add --write-app)'}")


if __name__ == "__main__":
    main()

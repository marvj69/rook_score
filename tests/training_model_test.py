import importlib.util
import json
import sys
import unittest
from pathlib import Path

import numpy as np


MODULE_PATH = Path(__file__).resolve().parent.parent / "Logistic Regression Model" / "run_normalized_candidate.py"
SPEC = importlib.util.spec_from_file_location("rook_normalized_candidate", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MODULE
SPEC.loader.exec_module(MODULE)

REPLAY_MODULE_PATH = (
    Path(__file__).resolve().parent.parent
    / "Logistic Regression Model"
    / "run_engine_replay.py"
)
REPLAY_SPEC = importlib.util.spec_from_file_location(
    "rook_engine_replay_tests", REPLAY_MODULE_PATH
)
REPLAY_MODULE = importlib.util.module_from_spec(REPLAY_SPEC)
sys.modules[REPLAY_SPEC.name] = REPLAY_MODULE
REPLAY_SPEC.loader.exec_module(REPLAY_MODULE)


PLAY_OUT_MODULE_PATH = MODULE_PATH.parent / "run_play_out_model.py"
PLAY_OUT_SPEC = importlib.util.spec_from_file_location("rook_play_out_tests", PLAY_OUT_MODULE_PATH)
PLAY_OUT = importlib.util.module_from_spec(PLAY_OUT_SPEC)
sys.modules[PLAY_OUT_SPEC.name] = PLAY_OUT
PLAY_OUT_SPEC.loader.exec_module(PLAY_OUT)


def play_out_hand(index, bidder, bid, us, dem, before):
    after = {"us": before["us"] + us, "dem": before["dem"] + dem}
    return {
        "roundIndex": index, "biddingTeam": bidder, "bidAmount": bid,
        "usPoints": us, "demPoints": dem, "runningTotals": after,
    }


class PlayOutModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = PLAY_OUT.HandModel(
            bid_side_weights=np.array([0.03, 0.33]), make_weights=np.array([0.3, -0.1, 0.0, 0.1]),
            make_per_ten_points=-0.25,
            made_counts={(130, 50): 3, (150, 30): 3, (360, 0): 1},
            set_counts={(-130, 70): 3, (-150, 90): 2}, hands=12,
        )
        cls.standard = PLAY_OUT.solve(cls.model, False)
        cls.must_win = PLAY_OUT.solve(cls.model, True)

    def at(self, solved, us, dem):
        index = lambda score: (score - PLAY_OUT.SOLVE_MIN) // PLAY_OUT.SOLVE_STEP
        return solved[index(us), index(dem)]

    def test_hands_carry_the_score_before_them_and_skip_penalties(self):
        start = {"us": 100, "dem": 0}
        first = play_out_hand(0, "us", 120, 140, 40, start)
        second = play_out_hand(1, "dem", 130, 60, -130, first["runningTotals"])
        penalty = play_out_hand(2, "us", 120, 130, -180, second["runningTotals"])
        hands = PLAY_OUT.collect_hands([{"startingTotals": start, "rounds": [second, penalty, first]}])
        self.assertEqual(hands.bid.tolist(), [120, 130])
        self.assertEqual(hands.bidder_points.tolist(), [140, -130])
        self.assertEqual(hands.other_points.tolist(), [40, 60])
        self.assertEqual(hands.bidder_total.tolist(), [100, 40])
        self.assertEqual(hands.other_total.tolist(), [0, 240])
        self.assertEqual(hands.made.tolist(), [True, False])

    def test_solver_is_fair_and_rewards_points(self):
        for solved in (self.standard, self.must_win):
            np.testing.assert_allclose(solved + solved.T, 1.0, atol=1e-12)
            self.assertAlmostEqual(self.at(solved, 0, 0), 0.5)
            self.assertGreater(self.at(solved, 300, 0), self.at(solved, 100, 0))
            self.assertGreater(self.at(solved, 100, 0), 0.5)

    def test_a_score_equals_the_average_over_the_next_hand(self):
        """The defining property, worked out by hand for one score near the end."""
        us, dem = 400.0, 450.0
        us_bids = PLAY_OUT.sigmoid(PLAY_OUT.bid_side_features(us, dem) @ self.model.bid_side_weights)
        us_makes = PLAY_OUT.sigmoid(PLAY_OUT.make_features(us, dem) @ self.model.make_weights)
        dem_makes = PLAY_OUT.sigmoid(PLAY_OUT.make_features(dem, us) @ self.model.make_weights)
        # Any made bid reaches 500; when Us is set Dem always passes 500.
        dem_set = (3 * self.at(self.standard, 470, 320) + 2 * self.at(self.standard, 490, 300)) / 5
        expected = us_bids * us_makes + (1 - us_bids) * (1 - dem_makes) * dem_set
        self.assertAlmostEqual(self.at(self.standard, 400, 450), expected, places=4)

    def test_must_win_by_bid_makes_a_late_lead_worth_less(self):
        self.assertLess(self.at(self.must_win, 480, 200), self.at(self.standard, 480, 200) - 0.01)

    def test_tables_survive_packing_and_leaders_stay_favorites(self):
        packed = PLAY_OUT.pack_table(self.standard)
        table = PLAY_OUT.unpack_table(packed)
        index = (PLAY_OUT.table_scores() - PLAY_OUT.SOLVE_MIN) // PLAY_OUT.SOLVE_STEP
        exact = PLAY_OUT.soften(self.standard[np.ix_(index, index)])
        self.assertLess(np.abs(table - exact).max(), 0.011)
        np.testing.assert_allclose(table + table.T, 1.0, atol=1e-12)
        self.assertGreaterEqual(table[np.tril_indices(len(index), -1)].min(), 0.5)
        self.assertEqual(float(PLAY_OUT.table_chance(table, 600, -400)), 1.0)

    def test_softening_only_touches_chances_past_ninety_percent(self):
        chances = np.array([0.1003, 0.5, 0.75, 0.9])
        np.testing.assert_allclose(PLAY_OUT.soften(chances), chances, atol=1e-9)
        self.assertTrue(0.9 < PLAY_OUT.soften(np.array([0.97]))[0] < 0.97)
        self.assertAlmostEqual(PLAY_OUT.soften(np.array([0.97]))[0] + PLAY_OUT.soften(np.array([0.03]))[0], 1.0)

    def test_the_app_holds_a_generated_file_with_no_game_data(self):
        source = PLAY_OUT.RUNTIME_MODULE.read_text(encoding="utf-8")
        artifact = json.loads(source[source.index("Object.freeze(") + 14:source.rindex(");")])
        self.assertEqual(PLAY_OUT.runtime_module_source(artifact), source)
        self.assertEqual(artifact["grid"]["size"], len(PLAY_OUT.table_scores()))
        self.assertEqual(artifact["players"], PLAY_OUT.PLAYER_PRIOR)
        self.assertEqual(set(artifact), {"modelId", "games", "hands", "grid", "bids", "players", "tables"})
        self.assertEqual(sum(count for _, count in artifact["bids"]["madePoints"] + artifact["bids"]["pointsAgainstSet"]) <= artifact["hands"], True)


class TrainingModelTests(unittest.TestCase):
    def test_training_fingerprint_ignores_export_metadata(self):
        game = {"gameId": "game_one", "winner": "us", "rounds": []}
        first = {
            "schemaVersion": 2,
            "generatedAt": "2026-01-01T00:00:00Z",
            "source": {"projectId": "first"},
            "games": [game],
        }
        second = {
            "schemaVersion": 2,
            "generatedAt": "2026-02-01T00:00:00Z",
            "source": {"projectId": "second"},
            "games": [game],
        }
        changed = {**second, "games": [{**game, "winner": "dem"}]}

        self.assertEqual(
            MODULE.training_data_sha256(first), MODULE.training_data_sha256(second)
        )
        self.assertNotEqual(
            MODULE.training_data_sha256(first), MODULE.training_data_sha256(changed)
        )

    def test_symmetric_features_are_exact_negatives_after_side_swap(self):
        original = MODULE.make_symmetric_features(
            round_index=2,
            us_total=310,
            dem_total=190,
            diff=120,
            momentum=35,
            bid_amount=130,
            bidding_team_sign=1,
            point_delta=45,
        )
        swapped = MODULE.make_symmetric_features(
            round_index=2,
            us_total=190,
            dem_total=310,
            diff=-120,
            momentum=-35,
            bid_amount=130,
            bidding_team_sign=-1,
            point_delta=-45,
        )
        np.testing.assert_allclose(swapped, -original)

    def test_combined_scores_below_training_range_use_its_lower_bound(self):
        def interactions(us, dem):
            return MODULE.make_symmetric_features(1, us, dem, us - dem, 0, 0, 0, 0)[11:13]

        np.testing.assert_array_equal(interactions(-900, -1000), [-30000, -300])
        np.testing.assert_array_equal(interactions(-1000, -900), [30000, 300])
        np.testing.assert_array_equal(interactions(-50, -100), [-7500, -150])

    def test_terminal_round_is_excluded(self):
        game = {
            "winner": "us",
            "pregameStrength": {},
            "rounds": [
                {
                    "roundIndex": 0,
                    "biddingTeam": "us",
                    "bidAmount": 120,
                    "usPoints": 125,
                    "demPoints": 55,
                    "runningTotals": {"us": 125, "dem": 55},
                    "terminal": False,
                },
                {
                    "roundIndex": 1,
                    "biddingTeam": "dem",
                    "bidAmount": 130,
                    "usPoints": 180,
                    "demPoints": -130,
                    "runningTotals": {"us": 305, "dem": -75},
                    "terminal": True,
                },
            ],
        }
        dataset = MODULE.extract_round_dataset([game])
        self.assertEqual(len(dataset.y), 1)
        self.assertEqual(dataset.round_index.tolist(), [0])

    def test_representation_weights_ignore_outcomes(self):
        games = [
            {
                "winner": "us" if index % 2 else "dem",
                "teams": {
                    "us": {"teamId": "team_frequent"},
                    "dem": {"teamId": f"team_{index}"},
                },
            }
            for index in range(16)
        ]
        indexes = list(range(len(games)))
        first, _ = MODULE.representation_game_weights(games, indexes, 8, 0.5)
        reversed_games = [
            {**game, "winner": "dem" if game["winner"] == "us" else "us"}
            for game in games
        ]
        second, _ = MODULE.representation_game_weights(reversed_games, indexes, 8, 0.5)
        self.assertEqual(first, second)
        self.assertTrue(all(weight == np.sqrt(0.5) for weight in first.values()))

    def test_library_player_context_uses_only_prior_game_outcomes(self):
        def game(winner):
            return {
                "winner": winner,
                "finalScore": {"us": 510, "dem": 390},
                "teams": {
                    "us": {"teamId": "team_ab", "playerIds": ["a", "b"]},
                    "dem": {"teamId": "team_cd", "playerIds": ["c", "d"]},
                },
                "provenance": {"libraryIds": ["library_one"]},
                "rounds": [],
            }

        original = REPLAY_MODULE.build_library_contexts([game("us"), game("us")])
        target_flipped = REPLAY_MODULE.build_library_contexts([game("us"), game("dem")])

        self.assertEqual(original[0], target_flipped[0])
        self.assertEqual(original[1], target_flipped[1])
        self.assertTrue(all(player.games == 0 for player in original[0].us_players))
        self.assertTrue(all(player.games == 1 for player in original[1].us_players))
        self.assertTrue(all(player.wins == 1 for player in original[1].us_players))

    def test_player_win_prior_is_exactly_antisymmetric(self):
        strong = REPLAY_MODULE.PlayerSnapshot(10, 8, 0, 0, 0, 0, 0, 0, 0)
        weak = REPLAY_MODULE.PlayerSnapshot(10, 2, 0, 0, 0, 0, 0, 0, 0)
        original = REPLAY_MODULE.LibraryGameContext(
            0,
            "library_one",
            (strong, strong),
            (weak, weak),
            REPLAY_MODULE.TeamRecord(),
            REPLAY_MODULE.TeamRecord(),
        )
        swapped = REPLAY_MODULE.LibraryGameContext(
            0,
            "library_one",
            original.dem_players,
            original.us_players,
            original.dem_team,
            original.us_team,
        )
        signal = REPLAY_MODULE.player_win_signal(original, 12.0)
        swapped_signal = REPLAY_MODULE.player_win_signal(swapped, 12.0)
        self.assertAlmostEqual(swapped_signal, -signal, places=12)

    def test_opponent_adjusted_rating_is_prior_only_and_side_symmetric(self):
        def game(us_players, dem_players, winner):
            return {
                "winner": winner,
                "teams": {
                    "us": {"playerIds": list(us_players)},
                    "dem": {"playerIds": list(dem_players)},
                },
                "provenance": {"libraryIds": ["library_one"]},
            }

        history = game(("a", "b"), ("c", "d"), "us")
        target = game(("a", "b"), ("c", "d"), "us")
        flipped_target_outcome = game(("a", "b"), ("c", "d"), "dem")
        swapped_target = game(("c", "d"), ("a", "b"), "dem")

        original = REPLAY_MODULE.build_library_bradley_terry_signals(
            [history, target], 0.05
        )[(1, "library_one")]
        outcome_flipped = REPLAY_MODULE.build_library_bradley_terry_signals(
            [history, flipped_target_outcome], 0.05
        )[(1, "library_one")]
        swapped = REPLAY_MODULE.build_library_bradley_terry_signals(
            [history, swapped_target], 0.05
        )[(1, "library_one")]

        self.assertGreater(original, 0)
        self.assertAlmostEqual(outcome_flipped, original, places=12)
        self.assertAlmostEqual(swapped, -original, places=12)


if __name__ == "__main__":
    unittest.main()

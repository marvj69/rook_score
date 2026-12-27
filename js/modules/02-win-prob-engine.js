"use strict";

// --- Win-probability engine ---
// The chance of winning from the score on the board comes from a table worked
// out ahead of time by playing the rest of the game under the app's own rules
// (WIN_PROB_MODEL, built by "Logistic Regression Model/run_play_out_model.py").
// A bid that is already chosen narrows down what the next hand can do, and the
// players' saved results then move the number.

const WIN_PROB_CACHE = { key: null, value: null };
const PLAYER_STRENGTH_CACHE = { games: null, key: null, profile: null };
const PLAY_OUT_TABLES = {};

function parseFiniteNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function clampProbability(prob) {
  const num = parseFiniteNumber(prob, 0.5);
  if (num <= 1e-6) return 1e-6;
  if (num >= 1 - 1e-6) return 1 - 1e-6;
  return num;
}

function safeSigmoid(z) {
  const x = parseFiniteNumber(z, 0);
  if (x >= 0) {
    const expNeg = Math.exp(-Math.min(x, 60));
    return 1 / (1 + expNeg);
  }
  const expPos = Math.exp(Math.max(x, -60));
  return expPos / (1 + expPos);
}

function probabilityToLogit(prob) {
  const clipped = clampProbability(prob);
  return Math.log(clipped / (1 - clipped));
}

// Whole numbers: the estimate is not good to a tenth of a percent, and a game
// that is still going is never certain.
function toDisplayProbabilityPercents(probUs) {
  const us = Math.min(99, Math.max(1, Math.round(clampProbability(probUs) * 100)));
  return { us, dem: 100 - us };
}

function invalidateProbabilityCachesForGames() {
  WIN_PROB_CACHE.key = null;
  WIN_PROB_CACHE.value = null;
  PLAYER_STRENGTH_CACHE.games = null;
  PLAYER_STRENGTH_CACHE.key = null;
  PLAYER_STRENGTH_CACHE.profile = null;
}

// --- The score ---

function isMustWinByBid() {
  return Boolean(getLocalStorage(MUST_WIN_BY_BID_KEY, false));
}

// Unpacks a table on first use. Only scores where Us leads are stored; the
// others mirror them, so swapping the sides always gives exactly the rest of 1.
function getPlayOutTable(mustWin) {
  const name = mustWin ? "mustWin" : "standard";
  if (!PLAY_OUT_TABLES[name]) {
    const { size } = WIN_PROB_MODEL.grid;
    const packed = atob(WIN_PROB_MODEL.tables[name]);
    const table = new Array(size * size).fill(0.5);
    let position = 0;
    for (let us = 1; us < size; us += 1) {
      for (let dem = 0; dem < us; dem += 1) {
        const chance = 0.5 + packed.charCodeAt(position) / 510;
        table[us * size + dem] = chance;
        table[dem * size + us] = 1 - chance;
        position += 1;
      }
    }
    PLAY_OUT_TABLES[name] = table;
  }
  return PLAY_OUT_TABLES[name];
}

// Us's chance of winning from a score, before the next hand is bid: straight
// lines between the four nearest scores in the table.
function getPlayOutChance(usTotal, demTotal, mustWin = isMustWinByBid()) {
  const us = parseFiniteNumber(usTotal, 0);
  const dem = parseFiniteNumber(demTotal, 0);
  if (Math.abs(us - dem) >= 1000) return us > dem ? 1 : 0;
  const { min, step, size } = WIN_PROB_MODEL.grid;
  const table = getPlayOutTable(mustWin);
  const place = total => {
    const at = Math.min(size - 1, Math.max(0, (total - min) / step));
    const index = Math.min(size - 2, Math.floor(at));
    return [index, at - index];
  };
  const [row, down] = place(us);
  const [column, across] = place(dem);
  const at = row * size + column;
  return (1 - down) * ((1 - across) * table[at] + across * table[at + 1])
    + down * ((1 - across) * table[at + size] + across * table[at + size + 1]);
}

// --- The bid being played ---

// The bid chosen for the hand in progress, or null. A picked bid counts as it is; a typed one
// counts once it is finished, the same test that opens the points box.
function getActiveBid(currentState) {
  const side = currentState?.biddingTeam;
  if (side !== "us" && side !== "dem") return null;
  const { bidAmount, showCustomBid, customBidValue } = currentState;
  const value = bidAmount || (showCustomBid && isUsableBid(customBidValue) ? customBidValue : "");
  const amount = Number(value);
  return amount > 0 && validateBid(String(value)) === "" ? { side, amount } : null;
}

// Us's chance once a side has taken the bid: now, if the bid is made, and if it goes set.
function getPlayOutBidChances(usTotal, demTotal, side, amount, mustWin = isMustWinByBid()) {
  const { makeWeights, makePerTenPoints, lowest, highest, madePoints, pointsAgainstSet } = WIN_PROB_MODEL.bids;
  const usBids = side === "us";
  const own = parseFiniteNumber(usBids ? usTotal : demTotal, 0);
  const other = parseFiniteNumber(usBids ? demTotal : usTotal, 0);
  const usChance = bidderWins => (bidderWins === usBids ? 1 : 0);
  const chanceAfter = (ownTotal, otherTotal) => (
    usBids ? getPlayOutChance(ownTotal, otherTotal, mustWin) : getPlayOutChance(otherTotal, ownTotal, mustWin)
  );
  // The usual spread of points among the hands this bid would have made (or lost).
  const average = (rows, chanceOf) => {
    let sum = 0;
    let weight = 0;
    for (const [points, count] of rows) {
      sum += count * chanceOf(points);
      weight += count;
    }
    return sum / weight;
  };
  const made = average(madePoints.filter(([points]) => points >= amount), points => {
    const total = own + points;
    return total >= 500 ? usChance(true) : chanceAfter(total, other + (points === 360 ? 0 : 180 - points));
  });
  const set = average(pointsAgainstSet, points => {
    const total = other + points;
    return total >= 500 && !mustWin ? usChance(false) : chanceAfter(own - amount, total);
  });

  const held = score => Math.min(520, Math.max(-200, score));
  const inputs = [1, held(other) / 300 - 0.5, Math.max(0, held(other) - 350) / 100, held(own) / 300 - 0.5];
  const makeChance = safeSigmoid(
    inputs.reduce((sum, input, index) => sum + input * makeWeights[index], 0)
    + makePerTenPoints * (Math.min(highest, Math.max(lowest, amount)) - 130) / 10,
  );
  return { side, amount, makeChance, made, set, now: makeChance * made + (1 - makeChance) * set };
}

// --- The players' saved results ---

function inferWinnerSide(game) {
  const winnerRaw = typeof game?.winner === "string" ? game.winner.trim().toLowerCase() : "";
  if (winnerRaw === "us" || winnerRaw === "dem") return winnerRaw;

  const finalTotals = sanitizeTotals(game?.finalScore);
  if (finalTotals.us > finalTotals.dem) return "us";
  if (finalTotals.dem > finalTotals.us) return "dem";
  return null;
}

function normalizeProbabilityPlayerKey(value) {
  if (typeof value !== "string") return "";
  const normalized = value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  if (!normalized || normalized === "us" || normalized === "dem") return "";
  return normalized;
}

function getProbabilityPlayerKeys(source, side) {
  const storedPlayers = Array.isArray(source?.[`${side}Players`])
    ? source[`${side}Players`].map(normalizeProbabilityPlayerKey).filter(Boolean)
    : [];
  let players = storedPlayers;
  if (players.length !== 2) {
    const display = source?.[`${side}TeamName`] || source?.[`${side}Name`] || "";
    players = parseLegacyTeamName(display).map(normalizeProbabilityPlayerKey).filter(Boolean);
  }
  const unique = [...new Set(players)].sort();
  return unique.length === 2 ? unique : [];
}

function betaPlayerLogOdds(record, alpha) {
  const games = Math.max(0, Math.trunc(parseFiniteNumber(record?.games, 0)));
  const wins = Math.min(games, Math.max(0, parseFiniteNumber(record?.wins, 0)));
  const safeAlpha = Math.max(1e-6, parseFiniteNumber(alpha, 12));
  return probabilityToLogit((wins + safeAlpha) / (games + (2 * safeAlpha)));
}

function fitOpponentAdjustedPlayerRatings(validGames, priorConfig) {
  const playerKeys = [...new Set(validGames.flatMap(game => [
    ...game.usPlayers,
    ...game.demPlayers,
  ]))].sort();
  if (!playerKeys.length || !validGames.length) return new Map();

  const playerIndex = new Map(playerKeys.map((key, index) => [key, index]));
  const rowEntries = validGames.map(game => [
    ...game.usPlayers.map(key => ({ playerIndex: playerIndex.get(key), value: 0.5 })),
    ...game.demPlayers.map(key => ({ playerIndex: playerIndex.get(key), value: -0.5 })),
  ]);
  const entriesByPlayer = Array.from({ length: playerKeys.length }, () => []);
  rowEntries.forEach((entries, rowIndex) => {
    entries.forEach(entry => entriesByPlayer[entry.playerIndex].push({
      rowIndex,
      value: entry.value,
    }));
  });

  const labels = validGames.map(game => game.label);
  const ratings = Array(playerKeys.length).fill(0);
  const logits = Array(validGames.length).fill(0);
  const l2 = Math.max(1e-6, parseFiniteNumber(priorConfig?.opponentAdjustedL2, 0.05));
  const maximumSweeps = Math.max(1, Math.trunc(parseFiniteNumber(priorConfig?.maximumSweeps, 60)));
  const tolerance = Math.max(1e-12, parseFiniteNumber(priorConfig?.convergenceTolerance, 1e-8));

  for (let sweep = 0; sweep < maximumSweeps; sweep += 1) {
    let maximumDelta = 0;
    for (let playerIdx = 0; playerIdx < playerKeys.length; playerIdx += 1) {
      let gradient = l2 * ratings[playerIdx];
      let hessian = l2;
      const entries = entriesByPlayer[playerIdx];
      for (const entry of entries) {
        const probability = safeSigmoid(logits[entry.rowIndex]);
        gradient += entry.value * (probability - labels[entry.rowIndex]);
        hessian += entry.value * entry.value * probability * (1 - probability);
      }
      const delta = hessian > 0 ? -gradient / hessian : 0;
      if (!Number.isFinite(delta)) continue;
      ratings[playerIdx] += delta;
      maximumDelta = Math.max(maximumDelta, Math.abs(delta));
      for (const entry of entries) {
        logits[entry.rowIndex] += entry.value * delta;
      }
    }
    if (maximumDelta < tolerance) break;
  }

  return new Map(playerKeys.map((key, index) => [key, ratings[index]]));
}

// Changes whenever a result or a player in the library does.
function getPlayerHistoryKey(games) {
  let hash = 2166136261;
  for (const game of games) {
    const text = [
      inferWinnerSide(game) || "none",
      ...getProbabilityPlayerKeys(game, "us"), "vs", ...getProbabilityPlayerKeys(game, "dem"),
    ].join("|");
    for (let index = 0; index < text.length; index += 1) {
      hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
    }
  }
  return `${games.length}|${(hash >>> 0).toString(16)}`;
}

function buildHierarchicalPlayerStrengthProfile(historicalGames) {
  const games = Array.isArray(historicalGames) ? historicalGames : [];
  if (PLAYER_STRENGTH_CACHE.games === games) return PLAYER_STRENGTH_CACHE.profile;
  const key = getPlayerHistoryKey(games);
  if (PLAYER_STRENGTH_CACHE.key === key) {
    PLAYER_STRENGTH_CACHE.games = games;
    return PLAYER_STRENGTH_CACHE.profile;
  }

  const playerRecords = new Map();
  const validGames = [];
  for (const game of games) {
    const winner = inferWinnerSide(game);
    const usPlayers = getProbabilityPlayerKeys(game, "us");
    const demPlayers = getProbabilityPlayerKeys(game, "dem");
    if (!winner) continue;
    const label = winner === "us" ? 1 : 0;
    if (usPlayers.length === 2 && demPlayers.length === 2) {
      validGames.push({ usPlayers, demPlayers, label });
    }
    for (const [side, players] of [["us", usPlayers], ["dem", demPlayers]]) {
      if (players.length !== 2) continue;
      const won = winner === side ? 1 : 0;
      for (const playerKey of players) {
        const record = playerRecords.get(playerKey) || { games: 0, wins: 0 };
        record.games += 1;
        record.wins += won;
        playerRecords.set(playerKey, record);
      }
    }
  }

  const profile = {
    playerRecords,
    ratings: fitOpponentAdjustedPlayerRatings(validGames, WIN_PROB_MODEL.players),
    validGames: validGames.length,
  };
  PLAYER_STRENGTH_CACHE.games = games;
  PLAYER_STRENGTH_CACHE.key = key;
  PLAYER_STRENGTH_CACHE.profile = profile;
  return profile;
}

function getHierarchicalPlayerPriorForState(currentState, historicalGames) {
  const priorConfig = WIN_PROB_MODEL.players;
  const usPlayers = getProbabilityPlayerKeys(currentState, "us");
  const demPlayers = getProbabilityPlayerKeys(currentState, "dem");
  if (usPlayers.length !== 2 || demPlayers.length !== 2) {
    return {
      active: false,
      correction: 0,
      playerWinLogOddsDiff: 0,
      opponentAdjustedLogOddsDiff: 0,
      historyGames: 0,
      playersWithHistory: 0,
    };
  }

  const profile = buildHierarchicalPlayerStrengthProfile(historicalGames);
  const averagePlayerLogOdds = players => players.reduce((sum, playerKey) => (
    sum + betaPlayerLogOdds(profile.playerRecords.get(playerKey), priorConfig.betaAlpha)
  ), 0) / players.length;
  const averageRating = players => players.reduce((sum, playerKey) => (
    sum + parseFiniteNumber(profile.ratings.get(playerKey), 0)
  ), 0) / players.length;
  const playerWinLogOddsDiff = averagePlayerLogOdds(usPlayers) - averagePlayerLogOdds(demPlayers);
  const opponentAdjustedLogOddsDiff = averageRating(usPlayers) - averageRating(demPlayers);
  const correction = (
    priorConfig.playerWinLogOddsCoefficient * playerWinLogOddsDiff
    + priorConfig.opponentAdjustedCoefficient * opponentAdjustedLogOddsDiff
  );
  const playersWithHistory = [...usPlayers, ...demPlayers].filter(
    playerKey => (profile.playerRecords.get(playerKey)?.games || 0) > 0,
  ).length;

  return {
    active: playersWithHistory > 0 && Number.isFinite(correction) && correction !== 0,
    correction: Number.isFinite(correction) ? correction : 0,
    playerWinLogOddsDiff,
    opponentAdjustedLogOddsDiff,
    historyGames: profile.validGames,
    playersWithHistory,
  };
}

// --- The number on the screen ---

// Every step of the estimate, as Us's chance from 0 to 1. The board and the explanation both read this.
function getWinProbabilitySnapshot(currentState, historicalGames) {
  const rounds = Array.isArray(currentState?.rounds) ? currentState.rounds : [];
  if (!rounds.length) return { mustWin: isMustWinByBid(), score: 0.5, bid: null, players: null, beforePlayers: 0.5, probUs: 0.5 };
  const totals = sanitizeTotals(rounds[rounds.length - 1]?.runningTotals);
  const mustWin = isMustWinByBid();
  const activeBid = getActiveBid(currentState);
  const score = getPlayOutChance(totals.us, totals.dem, mustWin);
  const bid = activeBid && getPlayOutBidChances(totals.us, totals.dem, activeBid.side, activeBid.amount, mustWin);
  const players = getHierarchicalPlayerPriorForState(currentState, historicalGames);
  // Saved results can lean a game that is still open, never one a hand would end.
  const withPlayers = chance => (
    chance <= 0 || chance >= 1 || !players.active
      ? chance
      : safeSigmoid(probabilityToLogit(chance) + players.correction)
  );
  const beforePlayers = bid ? bid.now : score;
  return {
    mustWin,
    score,
    bid: bid && { side: bid.side, amount: bid.amount, makeChance: bid.makeChance, made: withPlayers(bid.made), set: withPlayers(bid.set) },
    players,
    beforePlayers,
    probUs: withPlayers(beforePlayers),
  };
}

function getWinProbability(currentState, historicalGames) {
  const games = Array.isArray(historicalGames) ? historicalGames : [];
  const rounds = Array.isArray(currentState?.rounds) ? currentState.rounds : [];
  const totals = sanitizeTotals(rounds[rounds.length - 1]?.runningTotals);
  const bid = getActiveBid(currentState);
  buildHierarchicalPlayerStrengthProfile(games); // Brings the key below up to date for this list.
  const key = [
    rounds.length > 0, totals.us, totals.dem, bid?.side, bid?.amount, isMustWinByBid(), PLAYER_STRENGTH_CACHE.key,
    ...getProbabilityPlayerKeys(currentState, "us"), "vs", ...getProbabilityPlayerKeys(currentState, "dem"),
  ].join("|");
  if (WIN_PROB_CACHE.key !== key) {
    WIN_PROB_CACHE.value = toDisplayProbabilityPercents(getWinProbabilitySnapshot(currentState, games).probUs);
    WIN_PROB_CACHE.key = key;
  }
  return WIN_PROB_CACHE.value;
}

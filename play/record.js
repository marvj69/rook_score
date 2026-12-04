/* The hand-off to the score keeper. A finished game is written down in the
   keeper's own form and left in a list it collects from the next time it
   opens. The keeper is the only thing that ever writes its saved games, so
   its sync, backups and deletes all work on these games without knowing where
   they came from.

   Field for field the record is the one saveCompletedGameSnapshot writes
   there for a game scored by hand (js/modules/08-game-actions-logic.js). Two
   things mark it as played here: an id of its own, and mode 'bots', which the
   keeper uses to leave these games out of what it learns about real players. */
(function (root) {
  'use strict';

  const MODE = 'bots';
  const OUTBOX_KEY = 'localOnly:botGameOutbox';
  const OUTBOX_MAX = 50; // far more than can pile up between two visits to the keeper

  // Seats 0 to 3 round the table. Seats 0 and 2 are the keeper's "us", 1 and 3 its "dem".
  const NAMES = ['You', 'Milo', 'Juno', 'Remy'];
  const SIDES = ['us', 'dem'];
  // The keeper's own words for how a game ended, keyed by Engine.gameOutcome's.
  const METHODS = { bid: 'Won on Bid', set: 'Set Other Team', spread: '1000 Point Spread' };

  // The keeper names a team by its players in alphabetical order and keys it by the same names in lower case.
  function team(t) {
    const players = [NAMES[t], NAMES[t + 2]].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    return { players, name: players.join(' & '), key: players.map(n => n.toLowerCase()).sort().join('||') };
  }

  function newId(now, rand) {
    return MODE + '-' + (now || Date.now()).toString(36) + '-' + Math.floor((rand == null ? Math.random() : rand) * 0x7fffffff).toString(36);
  }

  /* G is a game the engine has finished (phase 'over'). endedAt is a time in milliseconds. */
  function toSavedGame(G, endedAt) {
    const us = team(0);
    const dem = team(1);
    const rounds = G.log.map((en, i) => ({
      roundIndex: i,
      biddingTeam: SIDES[en.bidder & 1],
      bidAmount: en.bid,
      usPoints: en.delta[0],
      demPoints: en.delta[1],
      runningTotals: { us: en.totals[0], dem: en.totals[1] },
      usTeamNameOnRound: us.name,
      demTeamNameOnRound: dem.name,
    }));
    const finalScore = { us: G.scores[0], dem: G.scores[1] };
    const winner = SIDES[G.winner] || null;
    const when = endedAt == null ? Date.now() : endedAt;
    return {
      id: G.id || newId(when),
      mode: MODE,
      usTeamName: us.name,
      demTeamName: dem.name,
      usPlayers: us.players,
      demPlayers: dem.players,
      usTeamKey: us.key,
      demTeamKey: dem.key,
      rounds,
      finalScore,
      startingTotals: { us: 0, dem: 0 },
      winner,
      victoryMethod: METHODS[G.how] || null,
      timestamp: new Date(when).toISOString(),
      durationMs: Math.max(0, Math.round(G.ms || 0)),
      timerSkippedMs: 0,
      dealers: [],
      misdealCount: 0,
      misdealDealers: [],
      playerStats: {
        [us.name]: { totalPoints: finalScore.us, wins: winner === 'us' ? 1 : 0 },
        [dem.name]: { totalPoints: finalScore.dem, wins: winner === 'dem' ? 1 : 0 },
      },
    };
  }

  /* Leaves a finished game for the keeper. Filing the same game twice keeps
     one copy. Returns false when the device would not store it. */
  function file(storage, record) {
    try {
      let waiting = [];
      try {
        const parsed = JSON.parse(storage.getItem(OUTBOX_KEY) || '[]');
        if (Array.isArray(parsed)) waiting = parsed.filter(g => g && typeof g === 'object');
      } catch (e) { /* a damaged list is replaced */ }
      if (!waiting.some(g => g.id === record.id)) waiting.push(record);
      storage.setItem(OUTBOX_KEY, JSON.stringify(waiting.slice(-OUTBOX_MAX)));
      return true;
    } catch (e) {
      return false;
    }
  }

  const api = { MODE, OUTBOX_KEY, OUTBOX_MAX, NAMES, METHODS, newId, toSavedGame, file };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Record = api;
})(typeof self !== 'undefined' ? self : this);

/* The hand-off to the score keeper. A finished game is written down in the
   keeper's own form and left in a list it collects from the next time it
   opens. The keeper is the only thing that ever writes its saved games, so
   its sync, backups and deletes all work on these games without knowing where
   they came from.

   Field for field the record is the one saveCompletedGameSnapshot writes
   there for a game scored by hand (js/modules/08-game-actions-logic.js). Two
   things mark it as played here: an id of its own, and mode 'bots', which the
   keeper uses to leave these games out of what it learns about real players.
   A game with friends carries source 'friends' as well, and drops the mode
   when four people played it from start to finish: that one is a real game. */
(function (root) {
  'use strict';

  const MODE = 'bots';
  const OUTBOX_KEY = 'localOnly:botGameOutbox';
  const OUTBOX_MAX = 50; // far more than can pile up between two visits to the keeper
  // Games played with friends wait in a list of their own: a keeper tab left
  // open from before it knew about them empties the bots' list of anything else.
  const SOURCE = 'friends';
  const FRIENDS_OUTBOX_KEY = 'localOnly:friendGameOutbox';
  const ID_MAX = 200; // the longest id the keeper's sync can record a delete for

  // Seats 0 to 3 round the table. Seats 0 and 2 are the keeper's "us", 1 and 3 its "dem".
  const NAMES = ['You', 'Milo', 'Juno', 'Remy'];
  const SIDES = ['us', 'dem'];
  // The keeper's own words for how a game ended, keyed by Engine.gameOutcome's.
  const METHODS = { bid: 'Won on Bid', set: 'Set Other Team', spread: '1000 Point Spread' };

  // The keeper names a team by its players in alphabetical order and keys it by the same names in lower case.
  function team(t, names) {
    const players = [names[t], names[t + 2]].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    return { players, name: players.join(' & '), key: players.map(n => n.toLowerCase()).sort().join('||') };
  }

  function newId(now, rand) {
    return MODE + '-' + (now || Date.now()).toString(36) + '-' + Math.floor((rand == null ? Math.random() : rand) * 0x7fffffff).toString(36);
  }

  /* The record itself. names are the four seats' in seat order; log, scores,
     winner and how are the engine's; extra holds what marks where it was played. */
  function build(extra, names, log, scores, winnerTeam, how, when, ms, dealers) {
    const us = team(0, names);
    const dem = team(1, names);
    const rounds = log.map((en, i) => ({
      roundIndex: i,
      biddingTeam: SIDES[en.bidder & 1],
      bidAmount: en.bid,
      usPoints: en.delta[0],
      demPoints: en.delta[1],
      runningTotals: { us: en.totals[0], dem: en.totals[1] },
      usTeamNameOnRound: us.name,
      demTeamNameOnRound: dem.name,
    }));
    const finalScore = { us: scores[0], dem: scores[1] };
    const winner = SIDES[winnerTeam] || null;
    return Object.assign(extra, {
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
      victoryMethod: METHODS[how] || null,
      timestamp: new Date(when).toISOString(),
      durationMs: Math.max(0, Math.round(ms || 0)),
      timerSkippedMs: 0,
      dealers,
      misdealCount: 0,
      misdealDealers: [],
      playerStats: {
        [us.name]: { totalPoints: finalScore.us, wins: winner === 'us' ? 1 : 0 },
        [dem.name]: { totalPoints: finalScore.dem, wins: winner === 'dem' ? 1 : 0 },
      },
    });
  }

  /* G is a game the engine has finished (phase 'over'). endedAt is a time in milliseconds. */
  function toSavedGame(G, endedAt) {
    const when = endedAt == null ? Date.now() : endedAt;
    return build({ id: G.id || newId(when), mode: MODE }, NAMES, G.log, G.scores, G.winner, G.how, when, G.ms, []);
  }

  /* A game finished at a table of friends, from the view any device at that
     table holds (play/table.js). Nothing in it depends on whose device this
     is: the keeper's "us" is always seats 0 and 2, and the id, the end time
     and the play time are the table's own. So every phone writes the very
     same record, and an account signed in on two of them keeps one game.

     A game counts in the keeper's statistics only when all four seats were
     people from the first deal to the last (view.pure). With a bot in any
     seat at any time it carries mode 'bots', exactly like a solo game, and is
     kept out of statistics the same way.

     Returns null for anything but a finished game with four named seats,
     for a device that only knows the table's code and has no place at it,
     and for one that sat down after the last card (view.sat): it was not
     in the game. A device that was in it files it even if its seat has been
     given to someone else since. */
  function toFriendsGame(view) {
    try {
      if (!view || view.phase !== 'over' || (view.winner !== 0 && view.winner !== 1) || view.sat === false || (view.member === false && view.sat !== true)) return null;
      const id = view.gameId;
      if (typeof id !== 'string' || id.indexOf(SOURCE + '-') !== 0 || id.length > ID_MAX) return null;
      if (!Array.isArray(view.log) || !view.log.length) return null;
      if (!Array.isArray(view.scores) || view.scores.length !== 2 || !view.scores.every(Number.isFinite)) return null;
      // A time the table never set would file the game under 1970.
      if (typeof view.endedAt !== 'number' || !(view.endedAt > 0)) return null;
      // Seats can change hands once the last card has fallen. A table that
      // keeps who sat where at that moment (view.final) is believed over the seats now.
      const end = view.final || view;
      if (!Array.isArray(end.seats) || end.seats.length !== 4) return null;
      // Trimmed the way the keeper trims the names typed into it.
      const names = end.seats.map(s => (s && typeof s.name === 'string' ? s.name : '').trim().replace(/\s+/g, ' '));
      if (!names.every(Boolean)) return null;
      // Four people played, yet a bot sits here now: it took the seat after the
      // game. Whose seat it was is no longer known, and a bot's name must never
      // reach statistics as a person's, so this device files nothing.
      if (end.pure === true && end.seats.some(s => s.kind === 'bot')) return null;
      // The keeper's dealing order starts with whoever dealt the first hand.
      const first = view.log[0].dealer & 3;
      const dealers = names.map((_, i) => names[(first + i) % 4]);
      const extra = { id, source: SOURCE };
      if (end.pure !== true) extra.mode = MODE;
      else if (view.substituted === true) extra.mode = 'substitutions';
      return build(extra, names, view.log, view.scores, view.winner, view.how, view.endedAt, view.ms, dealers);
    } catch (e) {
      return null; // not a view this page's table would have made
    }
  }

  /* Leaves a finished game in a waiting list. Filing the same game twice keeps
     one copy. Returns false when the device would not store it. */
  function put(storage, key, record) {
    try {
      let waiting = [];
      try {
        const parsed = JSON.parse(storage.getItem(key) || '[]');
        if (Array.isArray(parsed)) waiting = parsed.filter(g => g && typeof g === 'object');
      } catch (e) { /* a damaged list is replaced */ }
      if (!waiting.some(g => g.id === record.id)) waiting.push(record);
      storage.setItem(key, JSON.stringify(waiting.slice(-OUTBOX_MAX)));
      return true;
    } catch (e) {
      return false;
    }
  }

  // For the keeper: games against the bots in one list, games with friends in another.
  function file(storage, record) { return put(storage, OUTBOX_KEY, record); }
  function fileFriends(storage, record) { return put(storage, FRIENDS_OUTBOX_KEY, record); }

  const api = {
    MODE, SOURCE, OUTBOX_KEY, FRIENDS_OUTBOX_KEY, OUTBOX_MAX, NAMES, METHODS,
    newId, toSavedGame, toFriendsGame, file, fileFriends,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Record = api;
})(typeof self !== 'undefined' ? self : this);

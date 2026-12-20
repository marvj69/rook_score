// Play with friends: how a game finished at a table of friends is written down
// for the score keeper (play/record.js), and how the keeper files, counts and
// backs it up. The owner's rule: a game counts in statistics only when all four
// seats were people for the whole game; with a bot in any seat it is kept the
// way a solo game against the bots is.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { setupDomStubs } = require('./helpers/dom-stubs.cjs');

setupDomStubs();

const app = require('../js/app.js');
const {
  setLocalStorage,
  getLocalStorage,
  updateState,
  isRookAppStorageKey,
  getGameTeamDisplay,
  buildTeamKey,
  buildSavedGameCard,
  renderReadOnlyGameDetails,
  buildStatsModel,
  statsNormalizeGames,
  getStatisticsRoster,
  computeGameOutcomeFromRounds,
  saveCompletedGameSnapshot,
  buildGameDataExport,
  parseGameDataImport,
  replaceAppStorage,
  deleteAllGameData,
  buildHierarchicalPlayerStrengthProfile,
} = app;
// App functions and constants that tests reach without the app exporting them to production.
const inApp = expression => vm.runInThisContext(expression);

const E = require('../play/engine.js');
const AI = require('../play/ai.js');
const R = require('../play/record.js');
const { NOW, DAY, quickWin } = require('./helpers/stats-fixtures.cjs');

const root = path.join(__dirname, '..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));

// Every field the keeper writes for a game scored by hand (saveCompletedGameSnapshot).
const HAND_SCORED_KEYS = [
  'dealers', 'demPlayers', 'demTeamKey', 'demTeamName', 'durationMs', 'finalScore', 'misdealCount', 'misdealDealers',
  'playerStats', 'rounds', 'startingTotals', 'timerSkippedMs', 'timestamp', 'usPlayers', 'usTeamKey', 'usTeamName',
  'victoryMethod', 'winner',
];
const FRIENDS_KEYS = [
  R.FRIENDS_OUTBOX_KEY, 'localOnly:friendsTable', 'localOnly:friendsDevice', 'localOnly:friendsRooms',
  'localOnly:friendsFiled', 'localOnly:friendsName',
];

function playHand(G, rng) {
  E.startHand(G, rng);
  G.phase = 'bid';
  const estimates = {};
  while (G.phase === 'bid') {
    const seat = G.bidTurn;
    if (!estimates[seat]) estimates[seat] = AI.runJob(AI.estimateJob(G.hands[seat], seat, { min: 12, max: 12, rng, z: 0.4 }));
    E.applyBid(G, seat, AI.chooseBid(G, seat, estimates[seat], rng));
  }
  E.takeNest(G);
  const choice = AI.runJob(AI.nestJob(G, G.bidder, { min: 8, max: 8, rng }));
  E.applyNest(G, choice.trump, choice.discards);
  while (G.phase === 'play') {
    if (G.trick.length === 4) E.resolveTrick(G);
    else E.applyPlay(G, G.turn, AI.runJob(AI.playJob(G, G.turn, { min: 0, max: 0, rng })));
  }
}

// A whole game of real hands. Who sits where is decided by the view built from it.
const played = new Map();
function playGame(seed) {
  if (!played.has(seed)) {
    const rng = AI.mulberry32(seed);
    const G = E.newGame({ target: 500 });
    for (let hands = 0; G.phase !== 'over'; hands++) {
      assert.ok(hands < 200, `game ${seed} ends`);
      playHand(G, rng);
      E.scoreHand(G);
    }
    played.set(seed, G);
  }
  return played.get(seed);
}

const PEOPLE = ['Zed', 'Bob', 'Ann', 'Di']; // seats 0 to 3: Zed and Ann are partners, Bob and Di are partners
let tables = 0;

/* What Table.view hands a device once the game is over (see the shared
   contract). `me` lists the seats played from the device the view is for. */
function viewOf(G, options = {}) {
  const {
    names = PEOPLE, bots = [], me = [0], host = 0, code = `T${String(++tables).padStart(5, '2')}`, gameNo = 1,
    endedAt = NOW, ms = G.log.length * 95000,
  } = options;
  const pure = 'pure' in options ? options.pure : bots.length === 0;
  return {
    proto: 1, id: code, version: 300 + G.log.length, member: true, host: me.includes(host),
    seats: names.map((name, seat) => ({
      name, kind: bots.includes(seat) ? 'bot' : 'human', open: false, mine: me.includes(seat), host: seat === host,
    })),
    phase: 'over', rules: { target: 500, mustWinByBid: false },
    gameNo, gameId: `friends-${code}-${gameNo}`,
    pure, startedAt: endedAt - 45 * 60000, endedAt, ms,
    handNo: G.handNo, dealer: G.dealer, scores: G.scores.slice(), log: clone(G.log),
    winner: G.winner, how: G.how, actor: -1, seq: 60 * G.log.length, from: 60 * (G.log.length - 1),
    // A device is sent its own seats' cards and nobody else's.
    events: [{ i: 60 * (G.log.length - 1), e: 'deal', n: G.handNo, dealer: G.dealer, hands: Object.fromEntries(me.map(seat => [seat, [seat]])) }],
  };
}

const friendsRecord = (seed, options) => R.toFriendsGame(viewOf(playGame(seed), options));
const outbox = () => JSON.parse(localStorage.getItem(R.FRIENDS_OUTBOX_KEY));
const resetStorage = () => {
  for (const key of ['savedGames', 'freezerGames', 'teams', 'removedGames', R.OUTBOX_KEY, 'localOnly:botGame', ...FRIENDS_KEYS]) {
    localStorage.removeItem(key);
  }
};
// The odds are refreshed when the app is idle; this lets that happen.
const idle = () => new Promise(resolve => setTimeout(resolve, 5));
const silently = run => {
  const originalError = console.error;
  console.error = () => {};
  try { return run(); } finally { console.error = originalError; }
};
const withFullDevice = run => {
  const realSetItem = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  try { return silently(run); } finally { localStorage.setItem = realSetItem; }
};

// One game each side wins, so "us" and "dem" are both exercised.
const SEEDS = { us: null, dem: null };
for (let seed = 9001; SEEDS.us === null || SEEDS.dem === null; seed++) {
  assert.ok(seed < 9040, 'both sides win a game somewhere in forty');
  const side = ['us', 'dem'][playGame(seed).winner];
  if (SEEDS[side] === null) SEEDS[side] = seed;
}

test('a game four people played is written exactly as the keeper writes one scored by hand', async () => {
  resetStorage();
  // The keeper's own record of a finished game, for its fields.
  updateState({
    rounds: quickWin('us', NOW).rounds, usPlayers: ['Ann', 'Bob'], demPlayers: ['Cy', 'Di'],
    gameOver: true, winner: 'us', victoryMethod: 'Won on Bid', dealers: ['Ann', 'Cy', 'Bob', 'Di'],
  });
  const byHand = await saveCompletedGameSnapshot({ resetAfterSave: false });
  inApp('resetGame')();
  await idle();
  resetStorage();
  assert.deepEqual(Object.keys(byHand).sort(), HAND_SCORED_KEYS, 'the hand-scored fields this file lists are the keeper\'s');

  for (const side of ['us', 'dem']) {
    const game = playGame(SEEDS[side]);
    const view = viewOf(game, { code: 'K7M2QX', gameNo: 3, endedAt: NOW + 1234, ms: 2654321.6 });
    const record = R.toFriendsGame(view);

    assert.deepEqual(Object.keys(record).sort(), [...HAND_SCORED_KEYS, 'id', 'source'].sort());
    assert.equal('mode' in record, false, 'a game of four people carries no mode at all');
    assert.equal(inApp('isBotGame')(record), false);
    assert.equal(record.id, 'friends-K7M2QX-3');
    assert.equal(record.source, 'friends');
    assert.equal(record.source, R.SOURCE);
    assert.equal(record.timestamp, new Date(NOW + 1234).toISOString());
    assert.equal(record.durationMs, 2654322);
    assert.equal(record.timerSkippedMs, 0);
    assert.equal(record.misdealCount, 0);
    assert.deepEqual(record.misdealDealers, []);
    assert.deepEqual(record.startingTotals, { us: 0, dem: 0 });

    // Seats 0 and 2 are "us", 1 and 3 are "dem", each pair in the keeper's alphabetical order.
    assert.deepEqual(record.usPlayers, ['Ann', 'Zed']);
    assert.deepEqual(record.demPlayers, ['Bob', 'Di']);
    assert.deepEqual([record.usTeamName, record.demTeamName], ['Ann & Zed', 'Bob & Di']);
    assert.deepEqual([record.usTeamKey, record.demTeamKey], ['ann||zed', 'bob||di']);
    for (const team of ['us', 'dem']) {
      assert.equal(getGameTeamDisplay(record, team), record[`${team}TeamName`]);
      assert.equal(buildTeamKey(record[`${team}Players`]), record[`${team}TeamKey`]);
    }

    // The dealing order starts with whoever dealt the first hand and goes round the table,
    // so the keeper's own reading of it names the dealer of every hand and the two partnerships.
    assert.deepEqual(record.dealers, [0, 1, 2, 3].map(step => PEOPLE[(game.log[0].dealer + step) % 4]));
    game.log.forEach((entry, index) => {
      assert.equal(inApp('getCurrentDealer')({ dealers: record.dealers, rounds: record.rounds.slice(0, index) }), PEOPLE[entry.dealer]);
    });
    const pairs = ['us', 'dem'].map(team => inApp('getDealerPairPlayers')(record, team).slice().sort().join());
    assert.deepEqual(pairs.sort(), ['Ann,Zed', 'Bob,Di']);

    // Rounds add up the way hands scored at a table do.
    assert.equal(record.rounds.length, game.log.length);
    let totals = { us: 0, dem: 0 };
    record.rounds.forEach((round, index) => {
      assert.deepEqual(Object.keys(round).sort(), [
        'bidAmount', 'biddingTeam', 'demPoints', 'demTeamNameOnRound', 'roundIndex', 'runningTotals', 'usPoints', 'usTeamNameOnRound',
      ]);
      assert.equal(round.roundIndex, index);
      assert.equal(round.biddingTeam, game.log[index].bidder % 2 === 0 ? 'us' : 'dem');
      assert.equal(inApp('validateBid')(String(round.bidAmount)), '', `bid ${round.bidAmount}`);
      const bidder = round.biddingTeam;
      const other = bidder === 'us' ? 'dem' : 'us';
      const took = 180 - round[`${other}Points`];
      assert.equal(inApp('validatePoints')(String(took)), '', `points ${took}`);
      assert.equal(round[`${bidder}Points`], took >= round.bidAmount ? took : -round.bidAmount);
      totals = { us: totals.us + round.usPoints, dem: totals.dem + round.demPoints };
      assert.deepEqual(round.runningTotals, totals);
      assert.deepEqual([round.usTeamNameOnRound, round.demTeamNameOnRound], ['Ann & Zed', 'Bob & Di']);
    });
    assert.deepEqual(record.finalScore, totals);
    assert.equal(record.winner, side);
    assert.deepEqual(record.playerStats, {
      'Ann & Zed': { totalPoints: totals.us, wins: side === 'us' ? 1 : 0 },
      'Bob & Di': { totalPoints: totals.dem, wins: side === 'dem' ? 1 : 0 },
    });

    // The keeper, scoring the same hands itself, ends the game at the same hand with the same result.
    record.rounds.forEach((_, index) => {
      const outcome = computeGameOutcomeFromRounds(record.rounds.slice(0, index + 1));
      const last = index === record.rounds.length - 1;
      assert.equal(outcome.gameOver, last, `hand ${index + 1} of ${record.rounds.length}`);
      if (last) {
        assert.equal(outcome.winner, record.winner);
        assert.equal(outcome.victoryMethod, record.victoryMethod);
      }
    });
    assert.ok(Object.values(R.METHODS).includes(record.victoryMethod));

    // The keeper's own clean-up of saved games has nothing to correct, and the record survives storage whole.
    setLocalStorage('savedGames', [record]);
    inApp('migrateSavedGamesTeamData')();
    assert.deepEqual(getLocalStorage('savedGames'), [clone(record)]);
    assert.deepEqual(clone(record), record, 'nothing in the record is lost to JSON');
    resetStorage();
  }
});

test('a human substitution stays in the library and out of statistics', () => {
  resetStorage();
  const view = { ...viewOf(playGame(SEEDS.us)), substituted: true };
  const record = R.toFriendsGame(view);
  assert.equal(record.mode, 'substitutions');
  assert.equal(R.toFriendsGame({ ...view, pure: false }).mode, 'bots');
  R.fileFriends(localStorage, record);
  inApp('fileFinishedFriendGames')();
  const saved = getLocalStorage('savedGames');
  assert.deepEqual(saved, [record]);
  assert.deepEqual(inApp('getRatedGames')(), []);
  assert.deepEqual(statsNormalizeGames(saved), []);
  assert.match(buildSavedGameCard(record, 0), />substitution</);
  assert.doesNotMatch(renderReadOnlyGameDetails(record, 0), /vs bots/);
  resetStorage();
});

test('a game with a bot in any seat, at any time, is marked the way a solo game is', () => {
  const game = playGame(SEEDS.us);
  const mixed = R.toFriendsGame(viewOf(game, { names: ['Zed', 'Milo', 'Ann', 'Remy'], bots: [1, 3] }));
  assert.deepEqual(Object.keys(mixed).sort(), [...HAND_SCORED_KEYS, 'id', 'mode', 'source'].sort());
  assert.equal(mixed.mode, 'bots');
  assert.equal(mixed.mode, R.MODE);
  assert.equal(mixed.source, 'friends');
  assert.match(mixed.id, /^friends-/);
  assert.equal(inApp('isBotGame')(mixed), true);
  assert.deepEqual([mixed.usTeamName, mixed.demTeamName], ['Ann & Zed', 'Milo & Remy']);

  // One bot is enough, in either partnership.
  for (const seat of [0, 1, 2, 3]) {
    assert.equal(R.toFriendsGame(viewOf(game, { bots: [seat] })).mode, 'bots', `a bot in seat ${seat}`);
  }
  // A bot that sat in for a while and gave the seat back to a person: four people now, but not for the whole game.
  const filledIn = viewOf(game, { pure: false });
  assert.ok(filledIn.seats.every(seat => seat.kind === 'human'));
  assert.equal(R.toFriendsGame(filledIn).mode, 'bots');
  // Only a table that says plainly that it was four people throughout is believed.
  for (const pure of [undefined, null, 'true', 1, 0, {}]) {
    assert.equal(R.toFriendsGame(viewOf(game, { pure })).mode, 'bots', `pure: ${JSON.stringify(pure)}`);
  }
  const unsaid = viewOf(game);
  delete unsaid.pure;
  assert.equal(R.toFriendsGame(unsaid).mode, 'bots');

  // Apart from the mode, the record is the one four people would have got.
  const pure = R.toFriendsGame(viewOf(game, { code: 'SAME22' }));
  const withBot = R.toFriendsGame(viewOf(game, { code: 'SAME22', pure: false }));
  assert.deepEqual({ ...withBot, mode: undefined }, { ...pure, mode: undefined });
});

test('every phone at the table writes the very same record', () => {
  for (const side of ['us', 'dem']) {
    const game = playGame(SEEDS[side]);
    const table = { code: 'P4HNE9', gameNo: 2, endedAt: NOW - 5000, ms: 1801000 };
    const fromHost = R.toFriendsGame(viewOf(game, { ...table, me: [0] }));
    const text = JSON.stringify(fromHost);
    for (const me of [[1], [2], [3], [0, 2], [1, 3], [0, 1, 2, 3]]) {
      const view = viewOf(game, { ...table, me });
      assert.notDeepEqual(view, viewOf(game, { ...table, me: [0] }), 'the views themselves differ');
      assert.equal(JSON.stringify(R.toFriendsGame(view)), text, `seen from ${me.join(' and ')}`);
    }
    // Nor does it matter who hosts, what the device has already been sent, or the order of the view's fields.
    const shuffled = viewOf(game, { ...table, me: [3], host: 3 });
    shuffled.events = [];
    shuffled.version += 9;
    shuffled.member = true;
    assert.equal(JSON.stringify(R.toFriendsGame(Object.fromEntries(Object.entries(shuffled).reverse()))), text);
    // "us" is the table's seats 0 and 2, not the team of whoever is looking.
    assert.equal(fromHost.winner, side);
    assert.deepEqual(fromHost.usPlayers, ['Ann', 'Zed']);
  }

  // The view is left exactly as it was.
  const view = viewOf(playGame(SEEDS.us));
  const before = JSON.stringify(view);
  const record = R.toFriendsGame(view);
  assert.equal(JSON.stringify(view), before);
  record.rounds.length = 0;
  record.dealers.reverse();
  assert.equal(JSON.stringify(view), before, 'and shares nothing with the record');

  // Names are cleaned the way the keeper cleans what is typed into it, so its sort keeps them as written.
  const untidy = R.toFriendsGame(viewOf(playGame(SEEDS.us), { names: ['  mary   ann ', 'Åsa', 'José', 'andy'] }));
  assert.deepEqual(untidy.usPlayers, ['José', 'mary ann']);
  assert.deepEqual(untidy.demPlayers, ['andy', 'Åsa']);
  assert.deepEqual([untidy.usTeamKey, untidy.demTeamKey], ['josé||mary ann', 'andy||åsa']);
  for (const team of ['us', 'dem']) assert.equal(buildTeamKey(untidy[`${team}Players`]), untidy[`${team}TeamKey`]);
  assert.deepEqual(new Set(untidy.dealers), new Set(['mary ann', 'Åsa', 'José', 'andy']));

  // Four people played and then a bot was given a seat for the next game. A phone that only hears of
  // the result now cannot tell whose seat it was, so it files nothing rather than a bot's name as a person's.
  const seatedAfter = viewOf(playGame(SEEDS.us), { code: 'AFTER2', names: ['Zed', 'Bob', 'Ann', 'Remy'], bots: [3], pure: true });
  assert.equal(R.toFriendsGame(seatedAfter), null);
  assert.equal(R.toFriendsGame({ ...seatedAfter, pure: false }).mode, 'bots', 'a game that had a bot anyway is filed as one');

  // A table that keeps who sat where when the last card fell is believed over the seats as they are now.
  const later = viewOf(playGame(SEEDS.us), { code: 'FR0ZEN', names: ['Zed', 'Robin', 'Ann', ''], bots: [1], pure: false });
  later.seats[3].open = true;
  assert.equal(R.toFriendsGame(later), null);
  later.final = { pure: true, seats: PEOPLE.map(name => ({ name })) };
  assert.equal(JSON.stringify(R.toFriendsGame(later)), JSON.stringify(R.toFriendsGame(viewOf(playGame(SEEDS.us), { code: 'FR0ZEN' }))));
});

test('only a finished game with four named seats becomes a record', () => {
  const game = playGame(SEEDS.dem);
  const good = () => viewOf(game, { code: 'N0TYET' });
  assert.ok(R.toFriendsGame(good()));

  for (const phase of ['lobby', 'bid', 'nest', 'play', 'scored', 'idle', '', undefined]) {
    assert.equal(R.toFriendsGame({ ...good(), phase }), null, `phase ${phase}`);
  }
  for (const winner of [-1, 2, null, undefined, '0', 'us', 0.5]) {
    assert.equal(R.toFriendsGame({ ...good(), winner }), null, `winner ${JSON.stringify(winner)}`);
  }
  for (const gameId of [undefined, null, '', 17, 'bots-abc-def', 'friendsABC-1', `friends-${'x'.repeat(193)}`]) {
    assert.equal(R.toFriendsGame({ ...good(), gameId }), null, `game id ${String(gameId).slice(0, 20)}`);
  }
  assert.equal(R.toFriendsGame({ ...good(), gameId: `friends-${'x'.repeat(192)}` }).id.length, 200);
  for (const endedAt of [0, undefined, null, NaN, -5, '2026-10-04', Infinity]) {
    assert.equal(R.toFriendsGame({ ...good(), endedAt }), null, `ended at ${endedAt}`);
  }
  for (const log of [undefined, null, [], {}, [null]]) assert.equal(R.toFriendsGame({ ...good(), log }), null);
  for (const scores of [undefined, null, {}, [], [510], [510, 200, 0], [510, null], ['510', '200'], [NaN, 200]]) {
    assert.equal(R.toFriendsGame({ ...good(), scores }), null, `scores ${JSON.stringify(scores)}`);
  }

  // Someone who only knows the table's code is shown the score and files nothing.
  assert.equal(R.toFriendsGame({ ...good(), member: false }), null);
  assert.ok(R.toFriendsGame({ ...good(), member: true, host: false }));

  // An open seat has no name; neither does one somebody blanked.
  for (const name of ['', '   ', undefined, null, 7]) {
    for (const seat of [0, 3]) {
      const view = good();
      view.seats[seat].name = name;
      assert.equal(R.toFriendsGame(view), null, `seat ${seat} named ${JSON.stringify(name)}`);
    }
  }
  for (const seats of [undefined, null, [], good().seats.slice(0, 3), [...good().seats, { name: 'Eve' }], [null, null, null, null]]) {
    assert.equal(R.toFriendsGame({ ...good(), seats }), null);
  }
  for (const view of [undefined, null, 0, '', 'over', [], {}]) assert.equal(R.toFriendsGame(view), null);

  // The play clock is a whole number of milliseconds and never negative.
  assert.equal(R.toFriendsGame({ ...good(), ms: undefined }).durationMs, 0);
  assert.equal(R.toFriendsGame({ ...good(), ms: -40 }).durationMs, 0);
  assert.equal(R.toFriendsGame({ ...good(), ms: 12.5 }).durationMs, 13);
});

test('the page leaves finished friends games in a list of their own, once each', () => {
  resetStorage();
  assert.equal(R.FRIENDS_OUTBOX_KEY, 'localOnly:friendGameOutbox');
  assert.equal(inApp('FRIEND_GAMES_OUTBOX_KEY'), R.FRIENDS_OUTBOX_KEY);
  assert.notEqual(R.FRIENDS_OUTBOX_KEY, R.OUTBOX_KEY);
  assert.equal(isRookAppStorageKey(R.FRIENDS_OUTBOX_KEY), true);
  assert.equal(inApp('isCloudSyncStorageKey')(R.FRIENDS_OUTBOX_KEY), false, 'the waiting list never leaves the device');

  const first = friendsRecord(SEEDS.us);
  const second = friendsRecord(SEEDS.dem, { endedAt: NOW + 1000 });
  assert.equal(R.fileFriends(localStorage, first), true);
  assert.equal(R.fileFriends(localStorage, first), true, 'filing the same game again is harmless');
  assert.equal(R.fileFriends(localStorage, clone(first)), true, 'as is the same game from another seat on this device');
  assert.equal(R.fileFriends(localStorage, second), true);
  assert.deepEqual(outbox().map(game => game.id), [first.id, second.id]);
  assert.deepEqual(outbox()[0], first);
  assert.equal(localStorage.getItem(R.OUTBOX_KEY), null, 'the list of games against the bots is not touched');

  // And the other way round: a solo game goes to its own list and nowhere else.
  const solo = { id: 'bots-solo-1', mode: 'bots', rounds: [] };
  assert.equal(R.file(localStorage, solo), true);
  assert.deepEqual(JSON.parse(localStorage.getItem(R.OUTBOX_KEY)), [solo]);
  assert.deepEqual(outbox().map(game => game.id), [first.id, second.id]);

  // The list holds the newest fifty.
  for (let n = 0; n < R.OUTBOX_MAX + 5; n++) assert.equal(R.fileFriends(localStorage, { ...first, id: `friends-MANY22-${n}` }), true);
  assert.equal(outbox().length, R.OUTBOX_MAX);
  assert.equal(outbox()[R.OUTBOX_MAX - 1].id, `friends-MANY22-${R.OUTBOX_MAX + 4}`);
  assert.equal(outbox()[0].id, 'friends-MANY22-5');

  // A damaged list is replaced rather than lost to; a device that refuses the write says so.
  for (const damaged of ['{not json', '"text"', '{"id":"x"}', 'null']) {
    localStorage.setItem(R.FRIENDS_OUTBOX_KEY, damaged);
    assert.equal(R.fileFriends(localStorage, first), true);
    assert.deepEqual(outbox().map(game => game.id), [first.id]);
  }
  localStorage.setItem(R.FRIENDS_OUTBOX_KEY, JSON.stringify([null, 3, 'x', second]));
  assert.equal(R.fileFriends(localStorage, first), true);
  assert.deepEqual(outbox().map(game => game.id), [second.id, first.id]);
  assert.equal(R.fileFriends({ getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } }, first), false);
  assert.equal(R.fileFriends({ getItem: () => { throw new Error('SecurityError'); }, setItem: () => {} }, first), true, 'an unreadable list is replaced');
  // A view that made no record is not filed, and says so.
  assert.equal(R.fileFriends(localStorage, R.toFriendsGame({ phase: 'play' })), false);
  assert.deepEqual(outbox().map(game => game.id), [second.id, first.id]);
  resetStorage();
});

test('a game of four people counts everywhere a game scored by hand does', async () => {
  resetStorage();
  const tableGame = quickWin('us', NOW - 3 * DAY);
  setLocalStorage('savedGames', [tableGame]);
  inApp('recalcTeamsStats')();
  const teamsBefore = clone(getLocalStorage('teams'));
  assert.equal(teamsBefore['ann||bob'].gamesPlayed, 1);
  // At launch the odds are asked to refresh from the library before the waiting games are collected.
  await idle();
  inApp('scheduleProbabilityPersonalizationRefresh')();
  assert.equal(inApp('pendingPersonalizationRefresh').savedGames.length, 1);

  const names = ['Pat', 'Quinn', 'Rae', 'Sol'];
  const record = friendsRecord(SEEDS.dem, { names, endedAt: NOW - DAY });
  assert.equal(record.winner, 'dem');
  assert.equal(R.fileFriends(localStorage, record), true);
  inApp('fileFinishedFriendGames')();

  const saved = getLocalStorage('savedGames');
  assert.deepEqual(saved, [tableGame, record]);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null, 'the waiting list is emptied');

  // Statistics.
  const stats = buildStatsModel(saved, { now: NOW });
  assert.equal(stats.totals.games, 2);
  assert.deepEqual(statsNormalizeGames(saved).map(game => game.index), [0, 1]);
  for (const name of names) assert.equal(stats.players.byKey.has(name.toLowerCase()), true, `${name} is a rated player`);
  assert.equal(stats.players.byKey.get('quinn').wins, 1);
  assert.equal(stats.players.byKey.get('pat').wins, 0);
  assert.equal(stats.players.byKey.get('pat').gamesPlayed, 1);

  // Team records, without anything else asking for a recount.
  const teams = getLocalStorage('teams');
  assert.deepEqual({ ...teams['pat||rae'] }, { players: ['Pat', 'Rae'], displayName: 'Pat & Rae', wins: 0, losses: 1, gamesPlayed: 1 });
  assert.deepEqual({ ...teams['quinn||sol'] }, { players: ['Quinn', 'Sol'], displayName: 'Quinn & Sol', wins: 1, losses: 0, gamesPlayed: 1 });
  assert.deepEqual(teams['ann||bob'], teamsBefore['ann||bob'], 'the teams already there keep their records');
  assert.deepEqual(teams['cy||di'], teamsBefore['cy||di']);

  // Name suggestions and the Statistics roster.
  const suggestions = inApp('getOrderedPlayerSuggestions')().map(name => name.toLowerCase());
  for (const name of names) assert.ok(suggestions.includes(name.toLowerCase()), `${name} is suggested`);
  const roster = getStatisticsRoster();
  assert.deepEqual(roster.playersData.map(player => player.name).sort(), ['Ann', 'Bob', 'Cy', 'Di', ...names]);
  assert.ok(roster.teamsData.some(team => team.key === 'pat||rae'));

  // Home's "Last game".
  assert.equal(inApp('getLatestSavedGameEntry')().game.id, record.id);

  // Win odds: the game is in the list they read, and the refresh that was waiting now has that list.
  const rated = inApp('getRatedGames')();
  assert.deepEqual(rated, [tableGame, record]);
  const pending = inApp('pendingPersonalizationRefresh');
  assert.deepEqual(pending.savedGames, [tableGame, record]);
  assert.equal(pending.options.force, true);
  const strength = buildHierarchicalPlayerStrengthProfile(rated);
  assert.equal(strength.validGames, 2);
  for (const name of names) assert.equal(strength.playerRecords.get(name.toLowerCase()).games, 1);
  await idle();
  assert.equal(inApp('pendingPersonalizationRefresh'), null);

  // The library shows it as any other game, with no badge.
  assert.doesNotMatch(buildSavedGameCard(record, 1), /game-chip--bots/);
  assert.match(buildSavedGameCard(record, 1), /Pat &amp; Rae/);
  assert.doesNotMatch(renderReadOnlyGameDetails(record, 1), /game-chip--bots/);
  assert.doesNotMatch(inApp('getLibrarySearchText')(record), /bots/);

  // Deleting it from the library takes its results back, like any other game's.
  assert.equal(inApp('recordRemovedGame')('savedGames', record), true, 'its id fits the list of deleted games that cloud sync keeps');
  setLocalStorage('savedGames', [tableGame]);
  inApp('recalcTeamsStats')();
  assert.equal(getLocalStorage('teams')['pat||rae'].gamesPlayed, 0);
  await idle();
  resetStorage();
});

test('a game with a bot at the table is saved and shown, and counts nowhere', async () => {
  resetStorage();
  const tableGame = quickWin('us', NOW - 3 * DAY);
  setLocalStorage('savedGames', [tableGame]);
  inApp('recalcTeamsStats')();
  const teamsBefore = JSON.stringify(getLocalStorage('teams'));
  await idle();
  assert.equal(inApp('pendingPersonalizationRefresh'), null);

  // Pat and Rae played with two bots; later Pat, Quinn, Rae and Sol sat down and a bot filled in for a few hands.
  const names = ['Pat', 'Milo', 'Rae', 'Remy'];
  const withBots = friendsRecord(SEEDS.us, { names, bots: [1, 3], endedAt: NOW - DAY });
  const filledIn = friendsRecord(SEEDS.dem, { names: ['Pat', 'Quinn', 'Rae', 'Sol'], pure: false, endedAt: NOW });
  assert.equal(R.fileFriends(localStorage, withBots), true);
  assert.equal(R.fileFriends(localStorage, filledIn), true);
  inApp('fileFinishedFriendGames')();

  const saved = getLocalStorage('savedGames');
  assert.deepEqual(saved, [tableGame, withBots, filledIn]);
  assert.deepEqual(saved.map(game => game.mode), [undefined, 'bots', 'bots']);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null);

  // Statistics.
  const stats = buildStatsModel(saved, { now: NOW });
  assert.equal(stats.totals.games, 1);
  assert.deepEqual(stats.totals, buildStatsModel([tableGame], { now: NOW }).totals);
  assert.deepEqual(statsNormalizeGames(saved).map(game => game.index), [0]);
  for (const name of ['pat', 'rae', 'quinn', 'sol', 'milo', 'remy']) assert.equal(stats.players.byKey.has(name), false, `${name} is not a rated player`);

  // Team records: nothing was recounted and nothing added.
  assert.equal(JSON.stringify(getLocalStorage('teams')), teamsBefore);
  inApp('recalcTeamsStats')();
  assert.equal(JSON.stringify(getLocalStorage('teams')), teamsBefore, 'nor does a recount find them');

  // Name suggestions and the Statistics roster.
  const suggestions = inApp('getOrderedPlayerSuggestions')().map(name => name.toLowerCase());
  for (const name of ['pat', 'rae', 'quinn', 'sol', 'milo', 'remy']) assert.equal(suggestions.includes(name), false, `${name} is not suggested`);
  assert.ok(suggestions.includes('ann'));
  const roster = getStatisticsRoster();
  assert.deepEqual(roster.playersData.map(player => player.name).sort(), ['Ann', 'Bob', 'Cy', 'Di']);
  assert.equal(roster.teamsData.some(team => /pat|quinn|milo/.test(team.key)), false);

  // Home's "Last game" stays the last one that counts, though both of these are newer.
  assert.equal(inApp('getLatestSavedGameEntry')().game, tableGame);

  // Win odds.
  assert.deepEqual(inApp('getRatedGames')(), [tableGame]);
  assert.equal(inApp('pendingPersonalizationRefresh'), null, 'the odds are not asked to learn anything');
  const strength = buildHierarchicalPlayerStrengthProfile(inApp('getRatedGames')());
  assert.equal(strength.validGames, 1);
  assert.equal(strength.playerRecords.has('pat'), false);

  // The library shows both with the badge and finds them by it.
  for (const [index, record] of [[1, withBots], [2, filledIn]]) {
    assert.match(buildSavedGameCard(record, index), /<span class="game-chip game-chip--bots">vs bots<\/span>/);
    assert.match(buildSavedGameCard(record, index), new RegExp(`viewSavedGame\\(${index}\\)`));
    assert.match(renderReadOnlyGameDetails(record, index), /game-chip--bots/);
    assert.match(inApp('getLibrarySearchText')(record), /vs bots/);
  }
  assert.match(buildSavedGameCard(withBots, 1), /Pat &amp; Rae/);
  resetStorage();
});

test('a mixed evening files each game on the right side of the line', async () => {
  resetStorage();
  await idle();
  const people = ['Pat', 'Quinn', 'Rae', 'Sol'];
  const first = friendsRecord(SEEDS.us, { names: people, code: 'EVE222', gameNo: 1, endedAt: NOW - 3 * 3600000 });
  // Sol went home, a bot took the seat for the rematch, then Sol's sister sat down for a third game.
  const second = friendsRecord(SEEDS.dem, { names: ['Pat', 'Quinn', 'Rae', 'Remy'], bots: [3], code: 'EVE222', gameNo: 2, endedAt: NOW - 2 * 3600000 });
  const third = friendsRecord(SEEDS.dem, { names: ['Pat', 'Quinn', 'Rae', 'Tess'], code: 'EVE222', gameNo: 3, endedAt: NOW - 3600000 });
  assert.deepEqual([first.id, second.id, third.id], ['friends-EVE222-1', 'friends-EVE222-2', 'friends-EVE222-3']);
  for (const record of [first, second, third]) assert.equal(R.fileFriends(localStorage, record), true);
  inApp('fileFinishedFriendGames')();

  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [first.id, second.id, third.id]);
  assert.deepEqual(inApp('getRatedGames')().map(game => game.id), [first.id, third.id]);
  const stats = buildStatsModel(getLocalStorage('savedGames'), { now: NOW });
  assert.equal(stats.totals.games, 2);
  assert.equal(stats.players.byKey.get('pat').gamesPlayed, 2);
  assert.equal(stats.players.byKey.get('sol').gamesPlayed, 1);
  assert.equal(stats.players.byKey.get('tess').gamesPlayed, 1);
  assert.equal(stats.players.byKey.has('remy'), false);
  const teams = getLocalStorage('teams');
  assert.equal(teams['pat||rae'].gamesPlayed, 2);
  assert.equal(teams['pat||rae'].wins, 1);
  assert.equal(teams['quinn||sol'].gamesPlayed, 1);
  assert.equal(teams['quinn||tess'].wins, 1);
  assert.equal('quinn||remy' in teams, false);
  assert.equal(inApp('getLatestSavedGameEntry')().game.id, third.id);
  await idle();
  resetStorage();
});

test('a game is filed once, however many times and from however many places it arrives', async () => {
  resetStorage();
  await idle();
  const record = friendsRecord(SEEDS.us, { names: ['Pat', 'Quinn', 'Rae', 'Sol'] });
  const other = friendsRecord(SEEDS.dem, { names: ['Pat', 'Quinn', 'Rae', 'Sol'], gameNo: 2, endedAt: NOW + 1000 });

  // Twice in one waiting list (two seats on this device, or a list written by hand).
  localStorage.setItem(R.FRIENDS_OUTBOX_KEY, JSON.stringify([record, clone(record), other, record]));
  inApp('fileFinishedFriendGames')();
  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [record.id, other.id]);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null);
  const teams = JSON.stringify(getLocalStorage('teams'));
  assert.equal(getLocalStorage('teams')['pat||rae'].gamesPlayed, 2);

  // Filed again later (the page was opened again on the finished table).
  await idle();
  assert.equal(R.fileFriends(localStorage, record), true);
  inApp('fileFinishedFriendGames')();
  assert.equal(getLocalStorage('savedGames').length, 2);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null, 'a game already saved does not wait for ever');
  assert.equal(JSON.stringify(getLocalStorage('teams')), teams);
  assert.equal(inApp('pendingPersonalizationRefresh'), null, 'nothing new, so nothing is recounted');

  // Already saved because another phone on the same account filed it and cloud sync brought it here.
  resetStorage();
  const synced = { ...clone(record), restoredAt: new Date(NOW + 5000).toISOString() };
  setLocalStorage('savedGames', [quickWin('us', NOW - DAY), synced]);
  assert.equal(R.fileFriends(localStorage, record), true);
  inApp('fileFinishedFriendGames')();
  assert.deepEqual(getLocalStorage('savedGames')[1], synced, 'the copy already here is kept as it is');
  assert.equal(getLocalStorage('savedGames').length, 2);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null);

  // The keeper's own identity for a game is what decides: the same id is the same game.
  assert.equal(inApp('getStoredGameKey')(record), record.id);
  // The rematch at the same table is another game.
  assert.notEqual(inApp('getStoredGameKey')(other), inApp('getStoredGameKey')(record));

  // Two phones, two accounts, one evening: the training export sees one game (see tests/training-data.test.mjs).
  assert.equal(JSON.stringify(R.toFriendsGame(viewOf(playGame(SEEDS.us), { code: 'TWO222', me: [1] }))),
    JSON.stringify(R.toFriendsGame(viewOf(playGame(SEEDS.us), { code: 'TWO222', me: [2] }))));
  await idle();
  resetStorage();
});

test('a game finished in another tab while the list is being filed waits for the next pass', async () => {
  resetStorage();
  await idle();
  const names = ['Pat', 'Quinn', 'Rae', 'Sol'];
  const first = friendsRecord(SEEDS.us, { names });
  const second = friendsRecord(SEEDS.dem, { names, gameNo: 2, endedAt: NOW + 1000 });
  assert.equal(R.fileFriends(localStorage, first), true);
  // The play page writes the second game just after the keeper saved the first, before it clears the list.
  const setItem = localStorage.setItem;
  let pending = true;
  localStorage.setItem = function (key, value) {
    setItem.call(this, key, value);
    if (key === 'savedGames' && pending) {
      pending = false;
      R.fileFriends(localStorage, second);
    }
  };
  try {
    inApp('fileFinishedFriendGames')();
  } finally {
    localStorage.setItem = setItem;
  }
  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [first.id]);
  assert.deepEqual(outbox().map(game => game.id), [first.id, second.id], 'the list is left as the other tab wrote it');
  inApp('fileFinishedFriendGames')();
  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [first.id, second.id]);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null);
  await idle();
  resetStorage();
});

test('a full device keeps the game waiting instead of dropping it', async () => {
  resetStorage();
  await idle();
  const tableGame = quickWin('us', NOW - DAY);
  setLocalStorage('savedGames', [tableGame]);
  const record = friendsRecord(SEEDS.us, { names: ['Pat', 'Quinn', 'Rae', 'Sol'] });
  assert.equal(R.fileFriends(localStorage, record), true);

  withFullDevice(() => inApp('fileFinishedFriendGames')());
  assert.deepEqual(outbox().map(game => game.id), [record.id]);
  assert.deepEqual(getLocalStorage('savedGames'), [tableGame]);
  assert.equal(getLocalStorage('teams')['pat||rae'], undefined, 'and nothing is counted for a game that was not saved');
  assert.equal(inApp('pendingPersonalizationRefresh'), null);

  // Space is made, and the next look files it.
  inApp('fileFinishedFriendGames')();
  assert.deepEqual(getLocalStorage('savedGames'), [tableGame, record]);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null);
  assert.equal(getLocalStorage('teams')['pat||rae'].gamesPlayed, 1);
  await idle();
  resetStorage();
});

test('only well-formed friends games are taken from the waiting list', async () => {
  resetStorage();
  await idle();
  const good = friendsRecord(SEEDS.us, { names: ['Pat', 'Quinn', 'Rae', 'Sol'] });
  const longest = { ...good, id: `friends-${'y'.repeat(192)}`, timestamp: new Date(NOW + 1000).toISOString() };
  const without = key => { const copy = clone(good); delete copy[key]; return { ...copy, id: `friends-BAD222-no-${key}` }; };
  const bad = [
    null, 0, 'friends', [], [good],
    without('source'),
    { ...good, id: 'friends-BAD222-source', source: 'Friends' },
    { ...good, id: 'friends-BAD222-source2', source: 'bots' },
    without('rounds'),
    { ...good, id: 'friends-BAD222-rounds', rounds: { length: 3 } },
    without('winner'),
    { ...good, id: 'friends-BAD222-winner', winner: null },
    { ...good, id: 'friends-BAD222-winner2', winner: 'US' },
    { ...good, id: 'friends-BAD222-winner3', winner: 0 },
    { ...good, id: undefined },
    { ...good, id: '' },
    { ...good, id: 41 },
    { ...good, id: ['friends-BAD222-array'] },
    { ...good, id: 'bots-lx2k9-3f' },
    { ...good, id: 'Friends-BAD222-1' },
    { ...good, id: `friends-${'z'.repeat(193)}` },
    // A solo game against the bots belongs to the other list.
    { ...good, id: 'bots-lx2k9-4g', mode: 'bots', source: undefined },
    { ...quickWin('dem', NOW), id: 'not-a-friends-game' },
  ];
  localStorage.setItem(R.FRIENDS_OUTBOX_KEY, JSON.stringify([...bad.slice(0, 12), good, ...bad.slice(12), longest]));
  inApp('fileFinishedFriendGames')();
  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [good.id, longest.id]);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null);

  // A list of nothing but rubbish is cleared and changes nothing.
  resetStorage();
  await idle();
  localStorage.setItem(R.FRIENDS_OUTBOX_KEY, JSON.stringify(bad));
  inApp('fileFinishedFriendGames')();
  assert.equal(localStorage.getItem('savedGames'), null);
  assert.equal(localStorage.getItem('teams'), null);
  assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null);
  assert.equal(inApp('pendingPersonalizationRefresh'), null);

  // Something that is not a list at all is left alone (the page replaces it the next time it files).
  for (const damaged of ['{not json', '{"id":"friends-x"}', '"friends"', '[]']) {
    localStorage.setItem(R.FRIENDS_OUTBOX_KEY, damaged);
    assert.doesNotThrow(() => inApp('fileFinishedFriendGames')());
    assert.equal(localStorage.getItem('savedGames'), null);
  }
  localStorage.removeItem(R.FRIENDS_OUTBOX_KEY);
  assert.doesNotThrow(() => inApp('fileFinishedFriendGames')());

  // The two lists do not stand in for each other. A game of four people left in the bots' list is
  // not a bot game and is dropped there, as before; the bots' collector never looks at this list.
  localStorage.setItem(R.OUTBOX_KEY, JSON.stringify([good]));
  localStorage.setItem(R.FRIENDS_OUTBOX_KEY, JSON.stringify([longest]));
  inApp('fileFinishedBotGames')();
  assert.equal(localStorage.getItem('savedGames'), null);
  assert.equal(localStorage.getItem(R.OUTBOX_KEY), null);
  assert.deepEqual(outbox().map(game => game.id), [longest.id]);
  // And the friends' collector never looks at the bots' list.
  const solo = { ...clone(good), id: 'bots-lx2k9-5h', mode: 'bots' };
  delete solo.source;
  localStorage.setItem(R.OUTBOX_KEY, JSON.stringify([solo]));
  inApp('fileFinishedFriendGames')();
  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [longest.id]);
  assert.deepEqual(JSON.parse(localStorage.getItem(R.OUTBOX_KEY)).map(game => game.id), [solo.id]);
  await idle();
  resetStorage();
});

test('the keeper looks for friends games at launch, when its page is restored, and when another tab files one', async () => {
  resetStorage();
  await idle();
  const listeners = new Map();
  const realAdd = window.addEventListener;
  window.addEventListener = (type, listener) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(listener);
  };
  const fire = (type, event) => listeners.get(type).forEach(listener => listener(event));
  const people = ['Pat', 'Quinn', 'Rae', 'Sol'];
  const game = n => friendsRecord(n % 2 ? SEEDS.us : SEEDS.dem, { names: people, code: 'WIRE22', gameNo: n, endedAt: NOW + n * 1000 });
  const ids = () => getLocalStorage('savedGames').map(saved => saved.id);
  const solo = { ...clone(game(9)), id: 'bots-lx2k9-6j', mode: 'bots' };
  delete solo.source;
  try {
    // Launch: both waiting lists are collected, and the odds refresh launch asked for learns of the new game.
    setLocalStorage('savedGames', [quickWin('us', NOW - DAY)]);
    inApp('scheduleProbabilityPersonalizationRefresh')();
    assert.equal(R.fileFriends(localStorage, game(1)), true);
    assert.equal(R.file(localStorage, solo), true);
    inApp('initializeHomeScreen')();
    assert.deepEqual(ids(), [undefined, solo.id, game(1).id]);
    assert.equal(localStorage.getItem(R.FRIENDS_OUTBOX_KEY), null);
    assert.equal(localStorage.getItem(R.OUTBOX_KEY), null);
    assert.equal(inApp('pendingPersonalizationRefresh').savedGames.length, 2, 'the hand-scored game and the friends game; not the solo one');
    assert.equal(inApp('pendingPersonalizationRefresh').options.force, true);
    assert.equal(getLocalStorage('teams')['pat||rae'].gamesPlayed, 1);

    // The back button restores the page as it was left.
    R.fileFriends(localStorage, game(2));
    fire('pageshow', { persisted: false });
    assert.equal(ids().length, 3, 'an ordinary load has already looked');
    fire('pageshow', { persisted: true });
    assert.deepEqual(ids().slice(3), [game(2).id]);

    // The card table in another tab finishes a game while the keeper is open.
    R.fileFriends(localStorage, game(3));
    fire('storage', { key: 'savedGames', newValue: '[]' });
    fire('storage', { key: null, newValue: null });
    fire('storage', { key: R.FRIENDS_OUTBOX_KEY, newValue: null });
    assert.equal(ids().length, 4, 'other keys, and the list being emptied, are not news');
    fire('storage', { key: R.FRIENDS_OUTBOX_KEY, newValue: localStorage.getItem(R.FRIENDS_OUTBOX_KEY) });
    assert.deepEqual(ids().slice(4), [game(3).id]);
    assert.equal(getLocalStorage('teams')['pat||rae'].gamesPlayed, 3);

    // The bots' list still brings its own games in.
    const anotherSolo = { ...solo, id: 'bots-lx2k9-7k' };
    R.file(localStorage, anotherSolo);
    R.fileFriends(localStorage, game(4));
    fire('storage', { key: R.OUTBOX_KEY, newValue: localStorage.getItem(R.OUTBOX_KEY) });
    assert.deepEqual(ids().slice(5), [anotherSolo.id, game(4).id]);
  } finally {
    window.addEventListener = realAdd;
  }
  await idle();
  resetStorage();

  // What ships is built from these sources.
  const bundle = read('js/app.bundle.js');
  assert.ok(bundle.includes(`"${R.FRIENDS_OUTBOX_KEY}"`));
  assert.match(bundle, /function fileFinishedFriendGames\(\)/);
});

test("Home's tile keeps the device owner's record against the bots", () => {
  resetStorage();
  const describe = inApp('describeBotGames');
  const names = ['Pat', 'Milo', 'Rae', 'Remy'];
  const friendsWithBots = n => ({ ...friendsRecord(SEEDS.us, { names, bots: [1, 3], gameNo: n, code: 'TILE22' }), winner: 'us' });
  const friendsOnly = friendsRecord(SEEDS.us, { names: ['Pat', 'Quinn', 'Rae', 'Sol'], code: 'TILE23' });
  const solo = (id, winner) => ({ ...clone(friendsOnly), id, mode: 'bots', source: undefined, winner });

  // Games at a table of friends say nothing here: the owner may have sat on either side.
  setLocalStorage('savedGames', [friendsWithBots(1), friendsWithBots(2), friendsOnly, quickWin('us', NOW - DAY)]);
  assert.equal(describe(), 'Friends or bots');

  setLocalStorage('savedGames', [
    solo('bots-a-1', 'us'), friendsWithBots(1), solo('bots-a-2', 'dem'), friendsWithBots(2), friendsOnly, solo('bots-a-3', 'dem'),
  ]);
  assert.equal(describe(), 'Won 1 of 3');
  resetStorage();
});

test('backups leave out what belongs to this device alone, and restoring one leaves it in place', () => {
  resetStorage();
  const secret = 'c0ffee'.repeat(8);
  const device = {
    'localOnly:friendsDevice': JSON.stringify({ key: secret }),
    'localOnly:friendsRooms': JSON.stringify([{ id: 'K7M2QX', at: NOW }]),
    'localOnly:friendsTable': JSON.stringify({ proto: 1, id: 'H3RE2N', seats: [], game: { hands: [[1, 2, 3]] } }),
  };
  const waiting = friendsRecord(SEEDS.us, { names: ['Pat', 'Quinn', 'Rae', 'Sol'] });
  const carried = {
    savedGames: JSON.stringify([quickWin('us', NOW - DAY)]),
    [R.FRIENDS_OUTBOX_KEY]: JSON.stringify([waiting]),
    [R.OUTBOX_KEY]: JSON.stringify([{ id: 'bots-a-1', mode: 'bots', rounds: [] }]),
    'localOnly:friendsFiled': JSON.stringify(['friends-K7M2QX-1']),
    'localOnly:friendsName': JSON.stringify('Pat'),
  };
  for (const [key, value] of Object.entries({ ...device, ...carried })) localStorage.setItem(key, value);
  for (const key of FRIENDS_KEYS) {
    assert.equal(isRookAppStorageKey(key), true, key);
    assert.equal(inApp('isCloudSyncStorageKey')(key), false, `${key} never syncs`);
  }

  const backup = buildGameDataExport(localStorage, new Date(NOW));
  const exported = new Map(backup.storage.map(entry => [entry.key, entry.value]));
  for (const key of Object.keys(device)) assert.equal(exported.has(key), false, `${key} stays on the device`);
  assert.equal(JSON.stringify(backup).includes(secret), false, 'the secret key for this browser is nowhere in the file');
  // Waiting games and the page's own notes travel as the bots' waiting list always has.
  for (const [key, value] of Object.entries(carried)) assert.equal(exported.get(key), value, key);

  // Restoring a backup: one that names these keys (made by hand, or by someone else) cannot plant them...
  const planted = clone(backup);
  planted.storage.push(
    { key: 'localOnly:friendsDevice', value: JSON.stringify({ key: 'bad'.repeat(16) }) },
    { key: 'localOnly:friendsRooms', value: '[]' },
    { key: 'localOnly:friendsTable', value: '{}' },
  );
  const imported = parseGameDataImport(JSON.stringify(planted));
  assert.equal(imported.storage.some(entry => entry.key in device), false);
  // ...and the device's own stay exactly as they were, so a table in progress is still there afterwards.
  localStorage.setItem('savedGames', '[]');
  replaceAppStorage(imported.storage);
  for (const [key, value] of Object.entries(device)) assert.equal(localStorage.getItem(key), value, key);
  for (const [key, value] of Object.entries(carried)) assert.equal(localStorage.getItem(key), value, key);

  // A backup from before any of this existed empties the waiting lists, as it always has the bots' one.
  replaceAppStorage([{ key: 'savedGames', value: '[]' }]);
  for (const [key, value] of Object.entries(device)) assert.equal(localStorage.getItem(key), value, key);
  for (const key of Object.keys(carried).filter(key => key !== 'savedGames')) assert.equal(localStorage.getItem(key), null, key);
  for (const key of Object.keys(device)) localStorage.removeItem(key);
  resetStorage();
});

test('Delete All Game Data removes filed friends games and leaves the table itself alone', async () => {
  resetStorage();
  await idle();
  const record = friendsRecord(SEEDS.us, { names: ['Pat', 'Quinn', 'Rae', 'Sol'] });
  const mixed = friendsRecord(SEEDS.dem, { names: ['Pat', 'Milo', 'Rae', 'Remy'], bots: [1, 3], gameNo: 2 });
  R.fileFriends(localStorage, record);
  R.fileFriends(localStorage, mixed);
  inApp('fileFinishedFriendGames')();
  assert.equal(getLocalStorage('savedGames').length, 2);
  const kept = {
    'localOnly:friendsDevice': JSON.stringify({ key: 'ab'.repeat(24) }),
    'localOnly:friendsRooms': JSON.stringify([{ id: 'K7M2QX', at: NOW }]),
    'localOnly:friendsTable': JSON.stringify({ proto: 1, id: 'H3RE2N' }),
    'localOnly:friendsFiled': JSON.stringify([record.id, mixed.id]),
    'localOnly:friendsName': JSON.stringify('Pat'),
  };
  for (const [key, value] of Object.entries(kept)) localStorage.setItem(key, value);

  const result = deleteAllGameData({ now: NOW + DAY, keepRecoveryCopy: true });
  assert.equal(result.summary.savedGames, 2);
  assert.equal(localStorage.getItem('savedGames'), null);
  assert.equal(localStorage.getItem('teams'), null);
  for (const [key, value] of Object.entries(kept)) assert.equal(localStorage.getItem(key), value, `${key} is not game data`);
  // The games are in the recovery copy like any others, and come back counted the same way.
  assert.deepEqual(result.recovery.entries.savedGames.map(game => game.id), [record.id, mixed.id]);
  inApp('restoreDeletedGameData')({ now: NOW + DAY + 1000 });
  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [record.id, mixed.id]);
  assert.deepEqual(inApp('getRatedGames')().map(game => game.id), [record.id]);
  assert.equal(getLocalStorage('teams')['pat||rae'].gamesPlayed, 1);
  assert.equal('milo||remy' in getLocalStorage('teams'), false);

  await idle();
  for (const key of [...Object.keys(kept), 'localOnly:gameDataResetAt', 'localOnly:deletedGameDataRecovery', 'activeGameState', 'probabilityPersonalizationV1']) {
    localStorage.removeItem(key);
  }
  resetStorage();
});

/* The same checks from the real table, once play/table.js is in the tree: a
   game played through it move by move, seen from each device, ends up as one
   record that the keeper files on the right side of the line. */
const TABLE_PATH = path.join(root, 'play', 'table.js');
test('games played at the real table come out as the same records', { skip: !existsSync(TABLE_PATH) && 'play/table.js is not here yet' }, async () => {
  const T = require(TABLE_PATH);
  resetStorage();
  await idle();
  let clock = NOW;

  // Plays the people's seats with the bots' brains, one move at a time, until the game ends.
  function playOut(table, rng, eachHand = () => {}) {
    const estimates = {};
    let hand = 0;
    for (let moves = 0; ; moves++) {
      assert.ok(moves < 20000, 'the game ends');
      T.runBots(table, clock, rng);
      const G = table.game;
      if (G.phase === 'over') return;
      if (G.handNo !== hand) {
        hand = G.handNo;
        for (const seat of [0, 1, 2, 3]) delete estimates[seat];
        eachHand(hand);
        if (G.phase !== table.game.phase || T.botTurn(table) >= 0) continue;
      }
      const seat = T.actor(table);
      const device = seat >= 0 ? table.seats[seat].owner : table.host;
      clock += 4000;
      if (G.phase === 'scored') {
        T.act(table, table.host, { kind: 'deal', handNo: G.handNo }, clock, rng);
      } else if (G.phase === 'bid') {
        if (!estimates[seat]) estimates[seat] = AI.runJob(AI.estimateJob(G.hands[seat], seat, { min: 12, max: 12, rng, z: 0.4 }));
        T.act(table, device, { kind: 'bid', seat, amount: AI.chooseBid(G, seat, estimates[seat], rng) }, clock, rng);
      } else if (G.phase === 'nest') {
        const choice = AI.runJob(AI.nestJob(G, seat, { min: 8, max: 8, rng }));
        T.act(table, device, { kind: 'nest', seat, trump: choice.trump, discards: choice.discards }, clock, rng);
      } else {
        assert.equal(G.phase, 'play');
        T.act(table, device, { kind: 'play', seat, card: AI.runJob(AI.playJob(G, seat, { min: 0, max: 0, rng })) }, clock, rng);
      }
    }
  }

  // Four people on three phones.
  const rng = AI.mulberry32(424242);
  const table = T.create({
    id: 'K7M2QX', host: 'phone-a', mustWinByBid: false, now: clock,
    seats: [{ kind: 'here', name: 'Pat' }, { kind: 'open' }, { kind: 'here', name: 'Rae' }, { kind: 'open' }],
  });
  T.join(table, 'phone-b', 1, 'Quinn', clock);
  T.join(table, 'phone-c', 3, 'Sol', clock);
  T.start(table, 'phone-a', clock, rng);
  playOut(table, rng);
  const views = ['phone-a', 'phone-b', 'phone-c'].map(device => T.view(table, device));
  assert.ok(views.every(view => view.phase === 'over' && view.pure === true));
  const records = views.map(R.toFriendsGame);
  assert.ok(records[0]);
  assert.equal(JSON.stringify(records[1]), JSON.stringify(records[0]));
  assert.equal(JSON.stringify(records[2]), JSON.stringify(records[0]));
  assert.equal(records[0].id, 'friends-K7M2QX-1');
  assert.equal('mode' in records[0], false);
  assert.deepEqual([records[0].usTeamName, records[0].demTeamName], ['Pat & Rae', 'Quinn & Sol']);
  assert.equal(records[0].timestamp, new Date(table.endedAt).toISOString());
  assert.equal(records[0].durationMs, Math.round(table.ms));
  assert.equal(records[0].rounds.length, table.game.log.length);
  assert.deepEqual(records[0].finalScore, { us: table.game.scores[0], dem: table.game.scores[1] });
  assert.equal(records[0].winner, ['us', 'dem'][table.game.winner]);
  assert.equal(R.toFriendsGame(T.view(table, 'a-stranger')), null, 'someone who only knows the code files nothing');

  // The rematch, where the host puts a bot in Sol's seat part-way through.
  T.act(table, 'phone-a', { kind: 'again', gameNo: 1 }, clock, rng);
  assert.equal(R.toFriendsGame(T.view(table, 'phone-b')), null, 'a game under way is not a record');
  playOut(table, rng, hand => {
    if (hand === 2 && table.seats[3].kind === 'human') T.setSeat(table, 'phone-a', 3, { kind: 'bot' }, clock);
  });
  const rematch = ['phone-a', 'phone-b'].map(device => R.toFriendsGame(T.view(table, device)));
  assert.equal(JSON.stringify(rematch[1]), JSON.stringify(rematch[0]));
  assert.equal(rematch[0].id, 'friends-K7M2QX-2');
  assert.equal(rematch[0].mode, 'bots');

  // One device passed round the table, with no network at all.
  // The device is 'local'; the table still needs a code of its own. The keeper tells games apart by
  // id alone, so two evenings at tables with one shared id would be kept as one game.
  const local = T.create({
    id: 'H3RE2N', host: 'local', mustWinByBid: false, now: clock,
    seats: ['Pat', 'Quinn', 'Rae', 'Sol'].map(name => ({ kind: 'here', name })),
  });
  T.start(local, 'local', clock, rng);
  playOut(local, rng);
  const passed = R.toFriendsGame(T.view(local, 'local'));
  assert.equal('mode' in passed, false);
  assert.equal(passed.id, 'friends-H3RE2N-1');

  // The host then gives Sol's seat to a bot for the next game. A phone that looks only now must not
  // file a different game from the one already filed: the same record, or none.
  T.setSeat(local, 'local', 3, { kind: 'bot' }, clock);
  const looksLate = R.toFriendsGame(T.view(local, 'local'));
  if (looksLate !== null) assert.equal(JSON.stringify(looksLate), JSON.stringify(passed));
  // The same when a seat is simply left empty.
  T.setSeat(local, 'local', 3, { kind: 'open' }, clock);
  const looksLater = R.toFriendsGame(T.view(local, 'local'));
  if (looksLater !== null) assert.equal(JSON.stringify(looksLater), JSON.stringify(passed));

  // The keeper files all three on the right side of the line.
  for (const record of [records[0], records[1], rematch[0], rematch[1], passed]) assert.equal(R.fileFriends(localStorage, record), true);
  inApp('fileFinishedFriendGames')();
  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [records[0].id, rematch[0].id, passed.id]);
  assert.deepEqual(inApp('getRatedGames')().map(game => game.id), [records[0].id, passed.id]);
  assert.equal(buildStatsModel(getLocalStorage('savedGames'), { now: clock + DAY }).totals.games, 2);
  assert.equal(getLocalStorage('teams')['pat||rae'].gamesPlayed, 2);
  await idle();
  resetStorage();
});

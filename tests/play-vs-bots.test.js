// Play vs. Bots: the card game on play.html, and how the score keeper files,
// shows and counts the games finished there.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { setupDomStubs } = require('./helpers/dom-stubs.cjs');

setupDomStubs();

const {
  setLocalStorage,
  getLocalStorage,
  isRookAppStorageKey,
  getGameTeamDisplay,
  buildTeamKey,
  buildSavedGameCard,
  renderReadOnlyGameDetails,
  buildStatsModel,
  statsNormalizeGames,
  getStatisticsRoster,
  computeGameOutcomeFromRounds,
} = require('../js/app.js');
// App functions and constants that tests reach without the app exporting them to production.
const inApp = expression => vm.runInThisContext(expression);

const E = require('../play/engine.js');
const AI = require('../play/ai.js');
const R = require('../play/record.js');
const { NOW, DAY, quickWin } = require('./helpers/stats-fixtures.cjs');

const root = path.join(__dirname, '..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const BOT_NAMES = ['juno', 'milo', 'remy', 'you'];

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

// A whole game with the computer in all four seats, the way the page plays one.
function playGame(seed, { mustWinByBid = false } = {}) {
  const rng = AI.mulberry32(seed);
  const G = E.newGame({ target: 500 });
  G.id = R.newId(NOW, seed / 1e6);
  G.ms = 0;
  for (let hands = 0; G.phase !== 'over'; hands++) {
    assert.ok(hands < 200, `game ${seed} ends`);
    playHand(G, rng);
    G.ms += 95000;
    G.mustWinByBid = mustWinByBid;
    E.scoreHand(G);
  }
  return G;
}

const botRecord = (seed = 7919, options = {}, endedAt = NOW) => R.toSavedGame(playGame(seed, options), endedAt);
const resetStorage = () => {
  for (const key of ['savedGames', 'freezerGames', 'teams', 'rookMustWinByBid', R.OUTBOX_KEY, 'localOnly:botGame']) localStorage.removeItem(key);
};

test('a game against the bots ends exactly where the score keeper would end the same scores', () => {
  for (const mustWinByBid of [false, true]) {
    setLocalStorage('rookMustWinByBid', mustWinByBid);
    for (let seed = 1; seed <= 6; seed++) {
      const record = botRecord(seed * 104729 + (mustWinByBid ? 1 : 0), { mustWinByBid });
      record.rounds.forEach((_, index) => {
        const outcome = computeGameOutcomeFromRounds(record.rounds.slice(0, index + 1));
        const last = index === record.rounds.length - 1;
        assert.equal(outcome.gameOver, last, `seed ${seed}: hand ${index + 1} of ${record.rounds.length}`);
        if (last) {
          assert.equal(outcome.winner, record.winner);
          assert.equal(outcome.victoryMethod, record.victoryMethod);
        }
      });
    }
  }

  // Every way a single hand can stand, scored by both sets of rules.
  const totals = [-200, 0, 495, 500, 505, 900, 1500];
  for (const mustWinByBid of [false, true]) {
    setLocalStorage('rookMustWinByBid', mustWinByBid);
    for (const bidder of [0, 1, 2, 3]) for (const made of [true, false]) for (const us of totals) for (const dem of totals) {
      const side = bidder % 2 === 0 ? 'us' : 'dem';
      const round = {
        biddingTeam: side, bidAmount: 100,
        usPoints: side === 'us' ? (made ? 120 : -100) : 60,
        demPoints: side === 'dem' ? (made ? 120 : -100) : 60,
        runningTotals: { us, dem },
      };
      const keeper = computeGameOutcomeFromRounds([round]);
      const here = E.gameOutcome({ target: 500, mustWinByBid }, { bidder, made, totals: [us, dem] });
      const label = `${side} bid, ${made ? 'made' : 'set'}, ${us} to ${dem}, must win by bid ${mustWinByBid}`;
      assert.equal(Boolean(here), keeper.gameOver, label);
      if (here) {
        assert.equal(['us', 'dem'][here.winner], keeper.winner, label);
        assert.equal(R.METHODS[here.how], keeper.victoryMethod, label);
      }
    }
  }
  resetStorage();

  // A team at 500 that only defends has not won; the bidder that goes out wins even from behind.
  assert.equal(E.gameOutcome({ target: 500 }, { bidder: 1, made: true, totals: [560, 300] }), null);
  assert.deepEqual(E.gameOutcome({ target: 500 }, { bidder: 0, made: true, totals: [505, 620] }), { winner: 0, how: 'bid' });
  assert.deepEqual(E.gameOutcome({ target: 500 }, { bidder: 0, made: false, totals: [300, 520] }), { winner: 1, how: 'set' });
  assert.equal(E.gameOutcome({ target: 500, mustWinByBid: true }, { bidder: 0, made: false, totals: [300, 520] }), null);
  for (const method of Object.values(R.METHODS)) assert.ok(read('js/modules/11-rendering.js').includes(`"${method}"`), `${method} is the keeper's wording`);
});

test('a finished bot game is written in the form the score keeper saves', () => {
  resetStorage();
  const game = playGame(31337);
  const record = R.toSavedGame(game, NOW);

  assert.deepEqual(Object.keys(record).sort(), [
    'dealers', 'demPlayers', 'demTeamKey', 'demTeamName', 'durationMs', 'finalScore', 'id', 'misdealCount', 'misdealDealers',
    'mode', 'playerStats', 'rounds', 'startingTotals', 'timerSkippedMs', 'timestamp', 'usPlayers', 'usTeamKey', 'usTeamName',
    'victoryMethod', 'winner',
  ]);
  assert.equal(record.mode, 'bots');
  assert.match(record.id, /^bots-[0-9a-z]+-[0-9a-z]+$/);
  assert.equal(record.timestamp, new Date(NOW).toISOString());
  assert.equal(record.durationMs, game.ms);
  assert.deepEqual([record.usTeamName, record.demTeamName], ['Juno & You', 'Milo & Remy']);
  for (const side of ['us', 'dem']) {
    assert.equal(getGameTeamDisplay(record, side), record[`${side}TeamName`]);
    assert.equal(buildTeamKey(record[`${side}Players`]), record[`${side}TeamKey`]);
  }

  // Rounds add up the way hands scored at a table do.
  let totals = { us: 0, dem: 0 };
  record.rounds.forEach((round, index) => {
    assert.equal(round.roundIndex, index);
    assert.equal(inApp('validateBid')(String(round.bidAmount)), '', `bid ${round.bidAmount}`);
    const bidder = round.biddingTeam;
    const other = bidder === 'us' ? 'dem' : 'us';
    const took = 180 - round[`${other}Points`];
    assert.equal(inApp('validatePoints')(String(took)), '', `points ${took}`);
    assert.equal(round[`${bidder}Points`], took >= round.bidAmount ? took : -round.bidAmount);
    totals = { us: totals.us + round.usPoints, dem: totals.dem + round.demPoints };
    assert.deepEqual(round.runningTotals, totals);
  });
  assert.deepEqual(record.finalScore, totals);
  assert.deepEqual(record.playerStats[record.usTeamName], { totalPoints: totals.us, wins: record.winner === 'us' ? 1 : 0 });

  // The keeper's own clean-up of saved games has nothing to correct.
  setLocalStorage('savedGames', [record]);
  inApp('migrateSavedGamesTeamData')();
  assert.deepEqual(getLocalStorage('savedGames'), [JSON.parse(JSON.stringify(record))]);
  resetStorage();
});

test('the page leaves finished games where the score keeper collects them, once each', () => {
  resetStorage();
  const first = botRecord(11);
  const second = botRecord(12, {}, NOW + 1000);
  assert.equal(inApp('BOT_GAMES_OUTBOX_KEY'), R.OUTBOX_KEY);
  assert.equal(isRookAppStorageKey(R.OUTBOX_KEY), true);

  assert.equal(R.file(localStorage, first), true);
  assert.equal(R.file(localStorage, first), true, 'filing the same game again is harmless');
  assert.equal(R.file(localStorage, second), true);
  assert.deepEqual(JSON.parse(localStorage.getItem(R.OUTBOX_KEY)).map(game => game.id), [first.id, second.id]);

  // A damaged list is replaced rather than lost to; a device that refuses the write says so.
  localStorage.setItem(R.OUTBOX_KEY, '{not json');
  assert.equal(R.file(localStorage, first), true);
  assert.deepEqual(JSON.parse(localStorage.getItem(R.OUTBOX_KEY)).map(game => game.id), [first.id]);
  assert.equal(R.file({ getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } }, first), false);
  resetStorage();
});

test('the score keeper files waiting bot games with its saved games and keeps them out of nothing else', () => {
  resetStorage();
  const tableGame = quickWin('us', NOW - 2 * DAY);
  const first = botRecord(21);
  const second = botRecord(22, {}, NOW + 1000);
  setLocalStorage('savedGames', [tableGame]);
  localStorage.setItem(R.OUTBOX_KEY, JSON.stringify([
    first,
    first,
    second,
    { ...quickWin('dem', NOW), id: 'not-a-bot-game' },
    { mode: 'bots', id: 'no-rounds' },
    { mode: 'bots', rounds: [] },
    null,
  ]));

  inApp('fileFinishedBotGames')();
  assert.deepEqual(getLocalStorage('savedGames').map(game => game.id), [undefined, first.id, second.id]);
  assert.equal(localStorage.getItem(R.OUTBOX_KEY), null, 'the waiting list is emptied');

  // A game that is already saved is never filed twice.
  localStorage.setItem(R.OUTBOX_KEY, JSON.stringify([second]));
  inApp('fileFinishedBotGames')();
  assert.equal(getLocalStorage('savedGames').length, 3);
  assert.equal(localStorage.getItem(R.OUTBOX_KEY), null);

  // A full device keeps the game waiting instead of dropping it.
  const third = botRecord(23, {}, NOW + 2000);
  localStorage.setItem(R.OUTBOX_KEY, JSON.stringify([third]));
  const realSetItem = localStorage.setItem;
  const originalError = console.error;
  localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  console.error = () => {};
  try {
    inApp('fileFinishedBotGames')();
  } finally {
    localStorage.setItem = realSetItem;
    console.error = originalError;
  }
  assert.equal(JSON.parse(localStorage.getItem(R.OUTBOX_KEY))[0].id, third.id);
  assert.equal(getLocalStorage('savedGames').length, 3);
  inApp('fileFinishedBotGames')();
  assert.equal(getLocalStorage('savedGames').length, 4);
  resetStorage();
});

test('bot games show in the library with a badge and can be found by it', () => {
  const record = botRecord(41);
  const tableGame = quickWin('us', NOW - DAY);

  const card = buildSavedGameCard(record, 3);
  assert.match(card, /<span class="game-chip game-chip--bots">vs bots<\/span>/);
  assert.match(card, /Juno &amp; You/);
  assert.match(card, /viewSavedGame\(3,/);
  assert.match(card, new RegExp(record.victoryMethod));
  assert.doesNotMatch(buildSavedGameCard(tableGame, 0), /game-chip--bots/);

  const details = renderReadOnlyGameDetails(record, 3);
  assert.match(details, /game-chip--bots/);
  assert.match(details, new RegExp(`R${record.rounds.length}<`));
  assert.doesNotMatch(renderReadOnlyGameDetails(tableGame, 0), /game-chip--bots/);

  assert.match(inApp('getLibrarySearchText')(record), /vs bots/);
  assert.doesNotMatch(inApp('getLibrarySearchText')(tableGame), /bots/);
  assert.match(read('css/app.css'), /\.game-chip--bots \{/);
});

test('statistics, team records, name suggestions and win odds count games at a table only', () => {
  resetStorage();
  const tableGame = quickWin('us', NOW - 3 * DAY);
  const laterTableGame = quickWin('dem', NOW - 2 * DAY);
  const botGame = botRecord(51, {}, NOW - DAY);
  const newestBotGame = botRecord(52, {}, NOW);
  const library = [botGame, tableGame, newestBotGame, laterTableGame];

  // Statistics: the two table games count, and each keeps its place in the saved list.
  const stats = buildStatsModel(library, { now: NOW });
  assert.equal(stats.totals.games, 2);
  assert.deepEqual(statsNormalizeGames(library).map(record => record.index), [1, 3]);
  assert.deepEqual(buildStatsModel([tableGame, laterTableGame], { now: NOW }).totals, stats.totals);
  for (const name of BOT_NAMES) assert.equal(stats.players.byKey.has(name), false, `${name} is not a rated player`);

  setLocalStorage('savedGames', library);
  const rated = inApp('getRatedGames')();
  assert.deepEqual(rated, [tableGame, laterTableGame]);
  assert.equal(inApp('getRatedGames')(), rated, 'one filtered list per saved list, so the odds caches keyed on it hold');

  const roster = getStatisticsRoster();
  assert.deepEqual(roster.playersData.map(player => player.name).sort(), ['Ann', 'Bob', 'Cy', 'Di']);
  assert.equal(roster.teamsData.some(team => team.key === 'juno||you'), false);

  const suggestions = inApp('getOrderedPlayerSuggestions')().map(name => name.toLowerCase());
  for (const name of BOT_NAMES) assert.equal(suggestions.includes(name), false, `${name} is not suggested as a player`);
  assert.ok(suggestions.includes('ann'));

  inApp('recalcTeamsStats')();
  const teams = getLocalStorage('teams');
  assert.equal('juno||you' in teams, false);
  assert.equal('milo||remy' in teams, false);
  assert.equal(teams['ann||bob'].wins + teams['ann||bob'].losses, 2);

  // Home's "Last game" stays the last one scored at a table, even with a newer bot game.
  assert.equal(inApp('getLatestSavedGameEntry')().game, laterTableGame);

  // The list follows the saved games as they change.
  const saved = getLocalStorage('savedGames');
  saved.push(quickWin('us', NOW + DAY));
  setLocalStorage('savedGames', saved);
  assert.equal(inApp('getRatedGames')().length, 3);
  resetStorage();

  // A library with no bot games is handed back untouched.
  const plain = [tableGame, laterTableGame];
  assert.equal(inApp('withoutUnratedGames')(plain), plain);
  assert.equal(inApp('isBotGame')(tableGame), false);
  assert.equal(inApp('isBotGame')(null), false);
});

test("Home's Play vs. Bots tile tells the story so far", () => {
  resetStorage();
  const describe = inApp('describeBotGames');
  assert.equal(describe(), 'Friends or bots');

  const won = { ...botRecord(61), winner: 'us' };
  const lost = { ...botRecord(62, {}, NOW + 1000), winner: 'dem' };
  setLocalStorage('savedGames', [quickWin('us', NOW - DAY), won, lost, { ...won, id: 'bots-again' }]);
  assert.equal(describe(), 'Won 2 of 3');

  // A game the page would offer to keep playing, and only that.
  const waiting = E.newGame({ target: 500 });
  waiting.scores = [120, 85];
  const leave = game => localStorage.setItem(inApp('BOT_GAME_IN_PROGRESS_KEY'), JSON.stringify(game));
  leave(waiting);
  assert.equal(describe(), 'Won 2 of 3', 'a table nobody has dealt at is not a game in progress');
  leave({ ...waiting, phase: 'play' });
  assert.equal(describe(), 'Resume 120 to 85');
  leave({ ...waiting, phase: 'over' });
  assert.equal(describe(), 'Won 2 of 3');
  leave({ scores: [120, 85] });
  assert.equal(describe(), 'Won 2 of 3');
  assert.match(read('play/ui.js'), /saved\.v === 1 && Array\.isArray\(saved\.log\) && Array\.isArray\(saved\.scores\)/);
  resetStorage();

  const home = read('index.html');
  assert.match(home, /<a class="home-tile home-tile--bots" href="play\.html" data-pro-play-rook hidden>[\s\S]*?Play Rook[\s\S]*?id="homeBotsMeta"/);
  assert.match(home, /<li data-pro-play-rook hidden><a href="play\.html"><svg [^>]*aria-hidden="true"><use [^>]+><\/svg>Play Rook<\/a><\/li>/);
  // The tile is styled before the full stylesheet arrives, like the rest of Home.
  assert.match(home.match(/<style id="rook-startup-styles">([\s\S]*?)<\/style>/)[1], /\.home-tile--bots\{/);
});

test('the page shares only its own keys and the three settings it reads with the score keeper', () => {
  const sources = readdirSync(path.join(root, 'play')).filter(file => file.endsWith('.js')).map(file => read(`play/${file}`)).join('\n');
  const keys = new Set([...sources.matchAll(/'((?:localOnly:|custom|rook)[A-Za-z:]+)'/g)].map(match => match[1]));
  assert.deepEqual([...keys].sort(), [
    'customDemColor', 'customUsColor', 'localOnly:botGame', 'localOnly:botGameOutbox', 'localOnly:botGamePrefs',
    // A table of friends: the game handed to the keeper, and what this device keeps about its tables.
    'localOnly:friendGameOutbox', 'localOnly:friendsDevice', 'localOnly:friendsFiled', 'localOnly:friendsName',
    'localOnly:friendsRooms', 'localOnly:friendsSeat', 'localOnly:friendsTable', 'localOnly:playedRookFreezer', 'rookMustWinByBid',
  ]);
  for (const key of keys) assert.equal(isRookAppStorageKey(key), true, key);
  assert.match(sources, new RegExp(`KEY_GAME = '${inApp('BOT_GAME_IN_PROGRESS_KEY')}'`));
  // Only the keeper writes its settings and saved games.
  assert.doesNotMatch(sources, /setItem\(\s*(?:KEYS|'custom|'rook|'savedGames)/);
  assert.doesNotMatch(sources, /savedGames/);
});

test('play.html is built from its sources, stands alone, and ships with the release', async () => {
  const { buildPlayPage } = await import('../scripts/build-play-page.mjs');
  const page = read('play.html');
  assert.equal(page, await buildPlayPage(), 'play.html is stale: run npm run build');

  // One file: no script or stylesheet of the app's is needed, so it cannot mix releases.
  assert.doesNotMatch(page, /<script[^>]+src=/);
  const sheets = [...page.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map(match => match[0]);
  assert.equal(sheets.length, 0, 'all Play styles are in the document');
  assert.doesNotMatch(page, /fonts\.(?:googleapis|gstatic)\.com|faces-wait/, 'a slow font never hides the table');
  const fonts = [...page.matchAll(/url\(["']?(vendor\/fonts\/[\w.-]+\.woff2)["']?\)/g)].map(match => match[1]);
  assert.deepEqual(new Set(fonts), new Set(['vendor/fonts/fraunces-latin.woff2', 'vendor/fonts/big-shoulders-display-latin-900.woff2']));
  for (const font of fonts) {
    assert.ok(existsSync(path.join(root, font)));
    assert.ok(read('service-worker.js').includes(`"./${font}"`), 'offline cache includes ' + font);
    assert.ok(require('../scripts/static-site-files.cjs').includes(font), 'static release includes ' + font);
  }
  assert.match(page, /<a class="home-back" href="\.\/">/);
  assert.match(page, /<link rel="manifest" href="manifest\.json">/);
  // The table for friends lives on this page too: its rules, the line to the server, the invite code and the lobby.
  // Includes the device-local played-game freezer and a clear exit back to the Scorekeeper.
  assert.ok(Buffer.byteLength(page) < 186000, `play.html is ${Buffer.byteLength(page)} bytes`);

  // The table is laid out for an upright phone. Held sideways it steps aside and says so; the opening screen stays.
  assert.match(page, /<\/div>\s*<section id="upright" class="upright"[^>]*>[\s\S]*?<a class="link" href="\.\/">Back to the score keeper<\/a>\s*<\/section>/);
  const style = read('play/style.css');
  assert.match(style, /\n\.upright \{ display: none; \}\n@media \(orientation: landscape\) and \(max-height: 479px\) \{\n  #app:not\(\.at-home\) ~ \.upright \{/);
  assert.match(style, /@media \(orientation: landscape\) and \(max-height: 540px\) \{\n  #home \{/);

  for (const file of ['play.html', ...readdirSync(path.join(root, 'play')).map(name => `play/${name}`)]) {
    assert.doesNotMatch(read(file), /hover/i, `${file} should not contain hover behavior`);
    assert.doesNotMatch(read(file), /\stitle\s*=\s*["']/i, `${file} should not contain title tooltips`);
  }

  const worker = read('service-worker.js');
  assert.match(worker.match(/const urlsToCache = \[([\s\S]*?)\];/)[1], /"\.\/play\.html"/);
  assert.match(worker, /else if \(isPlayPageUrl\(requestUrl\)\) event\.respondWith\(playPageResponse\(event\)\);/);
  assert.match(worker, /const cachedPage = await matchAppCache\(PLAY_URL\);/);
  assert.equal(require('../scripts/static-site-files.cjs').includes('play.html'), true);
  assert.equal(existsSync(path.join(root, 'play.html')), true);
  assert.match(read('.github/workflows/pages.yml'), /git diff --exit-code -- [^\n]*\bplay\.html\b/);
  assert.match(read('package.json'), /"build": "[^"]*build:play && npm run build:sw"/);
});

test('the play page fills an iPhone screen and keeps clear of the blur under its status bar', () => {
  const style = read('play/style.css');

  // Installed on an iPhone, 100% and 100dvh both stop short by the status bar's height, which left a bare
  // strip along the bottom. 100vh is the whole screen there, and has to come after the rules it overrides.
  const base = style.indexOf('html, body { height: 100%; margin: 0; }');
  const safari = style.indexOf('@supports (-webkit-touch-callout: none) and (height: 100lvh) {\n  html, body { height: calc(100lvh + 80px); }\n  #app { height: 100dvh; }\n}');
  const installed = style.indexOf('@media (display-mode: standalone) {\n  html, body, #app { height: 100vh; }\n}');
  const app = style.indexOf('\n#app {\n');
  assert.ok(base >= 0 && app > base && safari > app && installed > safari);
  // Root and body stay the same height (or iOS slides sheets under the clock when the keyboard opens), and
  // the page is taller than the part in view in Safari, so it must never scroll.
  assert.match(style, /\nbody \{[^}]*overflow: hidden;/);

  // The blur is gone about 35px below the status bar: 28px, and the 8px everything keeps under the line.
  assert.match(style, /--top-safe: calc\(env\(safe-area-inset-top, 0px\) \+ min\(env\(safe-area-inset-top, 0px\) \* 1\.5, 28px\)\);/);
  const rule = selector => {
    const start = style.indexOf(`\n${selector} {`);
    assert.ok(start >= 0, selector);
    return style.slice(start, style.indexOf('}', start));
  };
  assert.match(rule('#hud'), /padding: max\(20px, 8px \+ var\(--top-safe\)\) /);
  assert.match(rule('#home'), /padding: calc\(26px \+ var\(--top-safe\)\) /);
  assert.match(rule('.home-back'), /top: calc\(8px \+ var\(--top-safe\)\);/);
  assert.match(rule('.panel'), /max-height: calc\(94% - var\(--top-safe\)\);/);
  assert.match(rule('#app.sheeted .net'), /top: calc\(5px \+ var\(--top-safe\)\);/);
});

test('a sheet rises clear of the phone keyboard and the page behind it stays put', () => {
  const ui = read('play/ui.js');
  const style = read('play/style.css');
  assert.match(style, /\n\.sheet \{[^}]*border-bottom: var\(--keys, 0\) solid transparent;/);

  const start = ui.indexOf('const view = window.visualViewport;');
  const end = ui.indexOf('measure();', start);
  assert.ok(start >= 0 && end > start);
  const run = view => {
    const seen = { keys: null, scrolls: [] };
    const context = vm.createContext({
      window: { visualViewport: view },
      app: { clientHeight: 714, style: { setProperty: (name, value) => { if (name === '--keys') seen.keys = value; } } },
      scrollTo: (x, y) => seen.scrolls.push([x, y]),
      // What Safari reports part way through: no use for telling whether the keyboard is up.
      innerHeight: 412,
    });
    vm.runInContext(`{ ${ui.slice(start, end)} }`, context);
    return seen;
  };

  const view = { height: 412, scale: 1 };
  const seen = run(view);
  view.onresize();
  assert.equal(seen.keys, '302px');
  // iOS slides the page to look for the field: it goes straight back.
  view.onscroll();
  assert.equal(seen.keys, '302px');
  assert.deepEqual(seen.scrolls, [[0, 0], [0, 0]]);
  // A toolbar, or the few points iOS forgets to give back after the keyboard, is not a keyboard.
  view.height = 646;
  view.onresize();
  assert.equal(seen.keys, '0px');
  view.height = 714;
  view.onresize();
  assert.equal(seen.keys, '0px');
  assert.equal(seen.scrolls.length, 4);
  // Zoomed in by hand, the page is left alone.
  Object.assign(view, { height: 300, scale: 2 });
  view.onscroll();
  assert.equal(seen.keys, '0px');
  assert.equal(seen.scrolls.length, 4);
  // A browser without the visual viewport still starts.
  assert.doesNotThrow(() => run(undefined));
});

test('turning a card over hides the other side and withdraws its name and keyboard action', () => {
  const ui = read('play/ui.js');
  const css = read('play/style.css');
  assert.match(css, /\.card\.down \.face, \.card:not\(\.down\) \.back \{ visibility: hidden;/);
  const attrs = new Map();
  const card = {
    setAttribute(name, value) { attrs.set(name, String(value)); },
    removeAttribute(name) { attrs.delete(name); },
    get tabIndex() { return Number(attrs.get('tabindex') ?? -1); },
    set tabIndex(value) { this.setAttribute('tabindex', value); },
    closest() { return this.inert ? this : null; },
  };
  const c = E.cardId(0, 2);
  const cards = [];
  cards[c] = { el: card };
  const actions = [];
  const context = vm.createContext({
    E, cards, G: { hands: [[c]] }, ui: { nestMode: true, bury: [] },
    cardName: () => 'red 2', toggleBury: id => actions.push(['bury', id]),
    tryPlay: (id, force) => actions.push(['play', id, force]),
  });
  vm.runInContext(ui.slice(ui.indexOf('  function activateCard('), ui.indexOf('  function build()')), context);
  const show = state => context.describeCard(card, c, { op: 1, up: true, ...state });
  show({ action: 'Bury ' });
  assert.equal(attrs.get('aria-pressed'), 'false');
  context.activateCard(c);
  context.ui.bury.push(c);
  show({ action: 'Bury ' });
  assert.equal(attrs.get('aria-pressed'), 'true');
  context.ui.nestMode = false;
  show({ action: 'Play ' });
  assert.equal(attrs.has('aria-pressed'), false);
  assert.equal(attrs.get('role'), 'button');
  assert.equal(attrs.get('aria-label'), 'Play red 2');
  context.activateCard(c);
  show({});
  assert.equal(attrs.get('role'), 'img');
  context.activateCard(c);
  for (const state of [{ up: false }, { op: 0 }]) {
    show(state);
    assert.equal(card.inert, true);
    assert.equal(attrs.has('aria-label'), false);
    assert.equal(card.tabIndex, -1);
    context.activateCard(c);
  }
  assert.deepEqual(actions, [['bury', c], ['play', c, true]]);
});

test('an active friend-table entry waits for a handoff before drawing a single-seat hand', () => {
  const ui = read('play/ui.js');
  const context = vm.createContext({ draws: 0, hidden: 0, F: {
    gameNo: 0, mine: [0], me: 0, live: true, hooks: {},
  }, G: null, ui: {}, L: { ok: true }, E: { BIRD: 0 },
  hideCards() { context.hidden++; },
  computeTargets() { return [{}]; },
  apply() { context.draws++; },
  render() {}, setHint() {}, unveil() {},
  S: { build: v => ({ phase: v.phase }) },
  eventAt: () => null,
  v: { phase: 'bid', gameNo: 1, events: [], seq: 1, from: 0 }, });
  const place = ui.slice(ui.indexOf('  function place(animate)'), ui.indexOf('  /* ---------- Scoreboard'));
  const snap = ui.slice(ui.indexOf('  function snap(v)'), ui.indexOf('  function showMissed(last)'));
  vm.runInContext(place + snap + '\nsnap(v); place(false);', context);
  assert.equal(context.F.cover, true);
  assert.equal(context.draws, 0);
  assert.ok(context.hidden > 0);
  vm.runInContext('F.cover = false; place(false);', context);
  assert.equal(context.draws, 1);
});

test('hand results label the player’s side Us and the opponents Dem', () => {
  const ui = read('play/ui.js');
  const context = vm.createContext({
    byName: false, nm: p => ['Robin', 'Milo', 'Juno', 'Remy'][p],
    lower: () => 'green', num: String, signed: String,
    en: { bidder: 1, bid: 130, trump: 2, made: false, raw: [55, 125],
      taken: [55, 125], buriedPts: 0, delta: [55, -130], totals: [90, 15] },
    F: null,
  });
  vm.runInContext(ui.slice(ui.indexOf('  const pair ='), ui.indexOf('  function showSummary(en)')), context);
  const away = vm.runInContext('summaryHtml(en)', context);
  assert.equal(away.title, 'Dem got set');
  assert.equal(away.lede, 'Milo bid 130 with green as trump. Dem took 125, 5 short, and lost the bid.');
  assert.match(away.table, /<th class="we">Us<\/th><th class="they">Dem<\/th>/);
  assert.equal(vm.runInContext('summaryHtml({...en, bidder: 0}).title', context), 'Us got set');
  assert.equal(vm.runInContext('summaryHtml({...en, bidder: 0, bid: 55, made: true}).title', context), 'Us made it');
  assert.equal(vm.runInContext('byName = true; summaryHtml(en).title', context), 'Milo and Remy got set');
});


test('Pro Mode reveals both Play Rook entries and hides them again without changing their links', () => {
  const targets = [{ hidden: true, href: 'play.html' }, { hidden: true, href: 'play.html' }];
  const checkbox = {};
  let winProbability;
  const source = read('js/modules/09-settings-validation-misc.js');
  const context = vm.createContext({
    document: {
      getElementById: id => id === 'proModeToggleModal' ? checkbox : null,
      querySelectorAll(selector) {
        assert.equal(selector, '[data-pro-play-rook]');
        return targets;
      },
    },
    updateState: state => { winProbability = state.showWinProbability; },
  });
  vm.runInContext(source, context);
  for (const enabled of [false, true, false]) {
    vm.runInContext('updateProModeUI(' + enabled + ');', context);
    assert.deepEqual(targets.map(t => t.hidden), [!enabled, !enabled]);
    assert.deepEqual(targets.map(t => t.href), ['play.html', 'play.html']);
    assert.equal(checkbox.checked, enabled);
    assert.equal(winProbability, enabled);
  }
  assert.match(read('index.html').match(/<style id="rook-startup-styles">([\s\S]*?)<\/style>/)[1],
    /\.home-tile\[data-pro-play-rook\]\[hidden\][^{]*\{display:none\s*!important/);
});

test('a table page the browser brings back never saves its old game over a newer one', () => {
  const ui = read('play/ui.js');
  const context = vm.createContext({
    KEY_GAME: 'localOnly:botGame', F: null, G: null, atHome: true, resumed: null, exits: 0, tick() {},
    localStorage: { data: {}, getItem(k) { return k in this.data ? this.data[k] : null; }, setItem(k, v) { if (this.full) throw new Error('full'); this.data[k] = String(v); }, removeItem(k) { delete this.data[k]; } },
    $: () => ({ classList: { contains: () => !vm.runInContext('atHome', context) } }),
    syncHome(saved) { context.resumed = saved; },
  });
  const cut = (from, to) => ui.slice(ui.indexOf(from), ui.indexOf(to, ui.indexOf(from)));
  vm.runInContext(cut('  const store = {', '  // Both stay on this device') + cut('  let seen = null;', '  /* A finished game goes to') +
    cut('  function offerStored() {', '\n\n') + 'function exit() { exits++; G = null; atHome = true; offerStored(); }', context);
  const run = code => vm.runInContext(code, context);
  const stored = () => JSON.parse(context.localStorage.getItem('localOnly:botGame'));
  const game = (handNo, extra) => ({ v: 1, id: 'g1', log: [], scores: [handNo * 10, 0], phase: 'bid', handNo, ...extra });

  context.first = game(1);
  run('G = first; atHome = false');
  assert.equal(run('save()'), true);
  run('G.handNo = 2');
  assert.equal(run('save()'), true, 'its own game goes on being saved');
  assert.equal(stored().handNo, 2);

  // The same game was played on from another page.
  context.localStorage.setItem('localOnly:botGame', JSON.stringify(game(4)));
  assert.equal(run('save()'), false);
  assert.equal(stored().handNo, 4, 'the newer game is untouched');
  assert.equal(run('G'), null);
  assert.equal(context.resumed.handNo, 4, 'and is the one offered');

  // It was finished and filed elsewhere: it is not brought back.
  run('G = first; atHome = false');
  context.localStorage.removeItem('localOnly:botGame');
  assert.equal(run('save()'), false);
  assert.equal(stored(), null);
  assert.equal(context.resumed, null);

  // On the opening screen only the offer changes, so a lobby open over it stays.
  const exits = context.exits;
  context.localStorage.setItem('localOnly:botGame', JSON.stringify(game(3)));
  assert.equal(run('outdated()'), true);
  assert.equal(context.exits, exits);
  assert.equal(context.resumed.handNo, 3);

  // A device too full to store the game does not make this page's own copy look old.
  run('G = first; atHome = false; keep(G)');
  context.localStorage.full = true;
  run('G.handNo = 9');
  assert.equal(run('save()'), true);
  assert.equal(run('G.handNo'), 9);
  assert.match(ui, /addEventListener\('pageshow', e => \{ if \(e\.persisted\) outdated\(\); \}\);/);
});

test('a shared phone that slept through a deal is covered before the new hand shows', () => {
  const ui = read('play/ui.js');
  const snap = ui.slice(ui.indexOf('  function snap(v)'), ui.indexOf('  function showMissed(last)'));
  const look = (view, table = {}, held = {}) => {
    const context = vm.createContext({
      draws: 0, F: { gameNo: 1, mine: [0, 1], me: 0, cover: false, hooks: { owed: () => false }, summed: 5, ...table },
      G: { handNo: 1, phase: 'scored', seen: 5, ...held }, ui: {},
      hideCards() {}, place() { context.draws++; }, render() {}, setHint() {}, unveil() {}, eventAt: () => null,
      S: { build: v => ({ phase: v.phase, handNo: v.handNo, seen: v.seq }) },
      v: { phase: 'bid', gameNo: 1, handNo: 1, events: [], seq: 9, from: 0, ...view },
    });
    vm.runInContext(snap + '\nsnap(v);', context);
    return { cover: context.F.cover, draws: context.draws };
  };
  assert.deepEqual(look({ handNo: 2 }), { cover: true, draws: 0 }, 'the next hand was dealt');
  assert.deepEqual(look({ gameNo: 2 }), { cover: true, draws: 0 }, 'the next game was dealt');
  assert.deepEqual(look({ handNo: 1 }, {}, { phase: 'play' }), { cover: false, draws: 1 }, 'the same hand stays with whoever holds the phone');
  assert.deepEqual(look({ handNo: 1, phase: 'scored' }), { cover: false, draws: 1 }, 'a hand summary is for everyone');
  assert.deepEqual(look({ handNo: 2 }, { mine: [0] }), { cover: false, draws: 1 }, 'a phone with one player needs no cover');
});

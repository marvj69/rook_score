'use strict';
// Play with friends: the table that referees a game for people on one phone,
// on several phones, with bots, or any mix of those (play/table.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../play/engine.js');
const A = require('../play/ai.js');
const T = require('../play/table.js');
const R = require('../play/record.js');

const HOST = 'dev-host-7f3a';
const DEVICES = { H: HOST, A: 'dev-anna-11c9', B: 'dev-ben-52e0', C: 'dev-cleo-90d4' };
const STRANGER = 'dev-nobody-0000';
const NAMES = ['Pat', 'Quinn', 'Rae', 'Sol'];
const T0 = 1800000000000;
// The real bots on two samples a decision: quick, and never dependent on how fast the machine is.
const QUICK = { min: 2, max: 2 };

const clone = x => JSON.parse(JSON.stringify(x));
const sorted = a => a.slice().sort((x, y) => x - y);
const DECK = Array.from({ length: 57 }, (_, i) => i);

/* A table from four letters, one per seat: H is a person on the host's
   phone, A, B and C are people on three other phones, b is a bot and ? is a
   seat left open. */
function make(mix, o = {}) {
  const table = T.create({
    id: o.id || 'K7M2QX',
    host: HOST,
    mustWinByBid: o.mustWinByBid === true,
    seats: [...mix].map((ch, i) => (ch === 'H' ? { kind: 'here', name: NAMES[i] } : ch === 'b' ? { kind: 'bot' } : { kind: 'open' })),
  });
  [...mix].forEach((ch, i) => {
    if (DEVICES[ch] && ch !== 'H') assert.equal(T.join(table, DEVICES[ch], i, NAMES[i], T0), true);
  });
  return table;
}

/* The same, with the first hand dealt. `scores` puts the table part-way
   through a game, so a test that only cares how games end need not play
   five hands to get there. */
function started(mix, seed, o) {
  const table = make(mix, o);
  if (o && o.scores) table.game.scores = o.scores.slice();
  assert.equal(T.start(table, HOST, T0, A.mulberry32(seed)), true);
  return table;
}

/* A refusal has the right code and leaves the table exactly as it was. */
function refused(table, code, attempt, message) {
  const before = JSON.stringify(table);
  assert.throws(attempt, err => {
    assert.ok(err instanceof T.TableError, `a TableError, not ${err && err.stack}`);
    assert.ok(err instanceof Error);
    assert.equal(err.code, code, err.message);
    assert.equal(typeof err.message, 'string');
    assert.ok(err.message.length > 0);
    if (message) assert.match(err.message, message);
    return true;
  });
  assert.equal(JSON.stringify(table), before, `a ${code} refusal changes nothing`);
}

/* A request that is accepted but has nothing to do: false, and nothing changes. */
function nothing(table, attempt) {
  const before = JSON.stringify(table);
  assert.equal(attempt(), false);
  assert.equal(JSON.stringify(table), before);
}

/* An accepted change: true, and the version goes up by exactly one. */
function accepted(table, attempt) {
  const version = table.version;
  assert.equal(attempt(), true);
  assert.equal(table.version, version + 1);
}

/* ---------- What must hold after every change ---------- */

function cardsOf(g) {
  const all = [].concat(g.hands[0], g.hands[1], g.hands[2], g.hands[3], g.nest, g.buried, g.trick.map(t => t.c));
  for (const t of g.tricks) for (const play of t.plays) all.push(play.c);
  return all;
}

function sound(table, thorough) {
  const g = table.game;
  assert.ok(['idle', 'bid', 'nest', 'play', 'scored', 'over'].includes(g.phase), `the table never rests in ${g.phase}`);
  if (g.phase === 'idle') {
    assert.equal(cardsOf(g).length, 0);
    assert.deepEqual(table.events, []);
  } else {
    assert.deepEqual(sorted(cardsOf(g)), DECK, 'all 57 cards, each once');
    assert.ok(g.trick.length < 4, 'a full trick is taken at once');
    if (g.phase === 'nest') assert.equal(g.nestTaken, true, 'the winning bidder has the nest at once');
    assert.equal(g.hands.map(h => h.length).join(), [0, 1, 2, 3].map(p => 13 - g.tricks.length - (g.trick.some(t => t.p === p) ? 1 : 0) + (g.phase === 'nest' && p === g.bidder ? 5 : 0)).join());
  }
  assert.equal(Number.isInteger(table.version) && table.version >= 0, true);
  // Events are numbered without a gap, start at a deal, and cover this hand and the one before.
  table.events.forEach((ev, k) => assert.equal(ev.i, table.events[0].i + k));
  if (table.events.length) {
    assert.equal(table.events[table.events.length - 1].i, table.seq - 1);
    assert.equal(table.events[0].e, 'deal');
    const deals = table.events.filter(ev => ev.e === 'deal');
    assert.ok(deals.length <= 2, 'nothing older than the previous hand is kept');
    assert.equal(deals[deals.length - 1].n, g.handNo);
    if (deals.length === 2) assert.equal(deals[0].n, g.handNo - 1);
  }
  assert.equal(table.pure === true || table.pure === false, true);
  if (g.phase !== 'idle' && table.seats.some(s => s.kind === 'bot')) assert.equal(table.pure, false);
  if (thorough !== false) assert.deepEqual(clone(table), table, 'the table is plain JSON');
}

const VIEW_KEYS = [
  'proto', 'id', 'version', 'member', 'host', 'seats', 'phase', 'rules', 'gameNo', 'gameId', 'pure', 'substituted', 'startedAt', 'endedAt', 'ms',
  'handNo', 'dealer', 'scores', 'log', 'winner', 'how', 'final', 'sat', 'actor', 'seq', 'from', 'events', 'last', 'past',
].sort();
// The game before this one, as the phones that sat through its end are shown it.
const LAST_KEYS = [
  'proto', 'id', 'member', 'sat', 'phase', 'gameNo', 'gameId', 'pure', 'substituted', 'startedAt', 'endedAt', 'ms', 'scores', 'log', 'winner', 'how', 'final',
].sort();
// Every key that may appear anywhere inside a view. Anything else is a leak or a mistake.
const KNOWN_KEYS = new Set([
  ...VIEW_KEYS, 'name', 'kind', 'open', 'mine', 'target', 'mustWinByBid',
  'i', 'e', 'n', 'hands', 'p', 'a', 'cards', 't', 'buried', 'c', 'entry', 'over',
  'bidder', 'bid', 'trump', 'taken', 'buriedPts', 'raw', 'made', 'delta', 'totals',
  '0', '1', '2', '3',
]);

function keysIn(x, out) {
  if (Array.isArray(x)) for (const v of x) keysIn(v, out);
  else if (x && typeof x === 'object') {
    for (const k of Object.keys(x)) {
      out.add(k);
      keysIn(x[k], out);
    }
  }
  return out;
}

// The test's own idea of what a device may be shown of one event.
function shownTo(ev, mine) {
  // Bids, the nest turned up, cards played and the score are for everyone, exactly as the table has them.
  if (ev.e === 'bid' || ev.e === 'nest' || ev.e === 'play' || ev.e === 'score') return ev;
  const out = clone(ev);
  if (ev.e === 'deal') {
    out.hands = {};
    ev.hands.forEach((hand, p) => {
      if (mine[p]) out.hands[p] = hand.slice();
    });
  }
  if (ev.e === 'trump' && !mine[ev.p]) delete out.buried;
  return out;
}

/* The same table with everything this device has no business knowing turned
   into something else: every card it cannot see, the bots' private sums, the
   other phones' ids. If the view of that table is the same text, nothing
   hidden reaches the view by any road. */
function scrambled(table, device) {
  const t = clone(table);
  const g = t.game;
  const mine = t.seats.map(s => s.kind === 'human' && s.owner === device);
  const junk = cards => cards.map(c => 56 - c).reverse();
  g.hands = g.hands.map(junk);
  g.nest = junk(g.nest).concat([7]);
  g.nestOrig = junk(g.nestOrig);
  g.buried = junk(g.buried);
  g.buriedPts = 95;
  g.voids = g.voids.map(v => v.map(x => 1 - x));
  for (const ev of t.events) {
    if (ev.e === 'deal') ev.hands = ev.hands.map((hand, p) => (mine[p] ? hand : junk(hand)));
    if (ev.e === 'trump' && !mine[ev.p]) ev.buried = junk(ev.buried);
  }
  t.est = { 0: { maxBid: 175, suit: 3 }, 1: { maxBid: 5, suit: 0 }, 2: { maxBid: 60, suit: 1 }, 3: { maxBid: 90, suit: 2 } };
  t.moves = { [STRANGER]: 'm-1', [device]: 'm-2' };
  t.lastAt = 12345;
  const alias = id => (id === null || id === device ? id : 'other-' + id.split('').reverse().join(''));
  t.host = alias(t.host);
  for (const s of t.seats) s.owner = alias(s.owner);
  return t;
}

const NOBODIES = ['', null, undefined, 7, {}];
function viewsHold(table) {
  const g = table.game;
  // Every phone, someone who only has the code, and one caller with no id at all.
  const everyone = Object.values(DEVICES).concat([STRANGER, NOBODIES[table.version % NOBODIES.length]]);
  for (const device of everyone) {
    const v = T.view(table, device);
    const text = JSON.stringify(v);
    const mine = table.seats.map(s => s.kind === 'human' && typeof device === 'string' && device !== '' && s.owner === device);
    const isHost = device === table.host;
    const member = isHost || mine.some(Boolean);

    assert.deepEqual(Object.keys(v).sort(), VIEW_KEYS);
    for (const k of keysIn(v, new Set())) assert.ok(KNOWN_KEYS.has(k), `a view has no "${k}"`);
    for (const id of Object.values(DEVICES)) assert.equal(text.includes(id), false, 'no phone learns a phone id');
    if (table.version % 7 === 0) assert.deepEqual(clone(v), v, 'a view is plain JSON');

    assert.equal(v.proto, 1);
    assert.equal(v.id, table.id);
    assert.equal(v.version, table.version);
    assert.equal(v.member, member);
    assert.equal(v.host, isHost);
    assert.deepEqual(v.seats, table.seats.map((s, i) => ({
      name: s.name, kind: s.kind, open: s.kind === 'human' && s.owner === null, mine: mine[i], host: s.kind === 'human' && s.owner === table.host,
    })));
    assert.equal(v.phase, g.phase === 'idle' ? 'lobby' : g.phase);
    assert.deepEqual(v.rules, { target: 500, mustWinByBid: table.rules.mustWinByBid });
    assert.equal(v.gameNo, table.gameNo);
    assert.equal(v.gameId, `friends-${table.id}-${table.gameNo}`);
    assert.equal(v.pure, table.pure);
    assert.deepEqual([v.startedAt, v.endedAt, v.ms], [table.startedAt, table.endedAt, table.ms]);
    assert.deepEqual([v.handNo, v.dealer, v.winner, v.how], [g.handNo, g.dealer, g.winner, g.how]);
    assert.deepEqual(v.scores, g.scores);
    assert.deepEqual(v.log, g.log);
    assert.equal(v.actor, T.actor(table));
    assert.equal(v.seq, table.seq);
    if (g.phase === 'over') {
      assert.equal(v.final.pure, table.pure);
      assert.deepEqual(Object.keys(v.final).sort(), ['pure', 'seats']);
      assert.equal(v.final.seats.length, 4);
    } else {
      assert.equal(v.final, null);
    }
    assert.equal(v.sat, g.phase === 'over' && typeof device === 'string' && device !== '' && table.final.owners.indexOf(device) >= 0);
    const sat = !!table.last && typeof device === 'string' && device !== '' && table.last.owners.indexOf(device) >= 0;
    if (sat) {
      assert.deepEqual(Object.keys(v.last).sort(), LAST_KEYS);
      assert.deepEqual([v.last.phase, v.last.member, v.last.gameNo, v.last.gameId], ['over', true, table.last.gameNo, `friends-${table.id}-${table.last.gameNo}`]);
      assert.deepEqual(v.last.final, { pure: table.last.pure, seats: table.last.seats });
      assert.deepEqual(v.last.log, table.last.log);
    } else {
      assert.equal(v.last, null);
    }
    // The games before that one: only those this device sat through the end of, newest first.
    const held = d => typeof device === 'string' && device !== '' && d.owners.indexOf(device) >= 0;
    const older = table.past.filter(held);
    assert.ok(table.past.length <= 3, 'a table keeps a few finished games, not all of them');
    assert.deepEqual(v.past.map(p => p.gameId), older.map(d => `friends-${table.id}-${d.gameNo}`));
    for (const p of v.past) assert.deepEqual(Object.keys(p).sort(), LAST_KEYS);
    // What a closed table would still owe this device.
    const owed = T.finished(table, device);
    const want = [];
    if (g.phase === 'over' && held(table.final)) want.push(table.gameNo);
    if (table.last && held(table.last)) want.push(table.last.gameNo);
    for (const d of older) want.push(d.gameNo);
    assert.deepEqual(owed.map(o => o.gameNo), want);
    for (const o of owed) assert.deepEqual(Object.keys(o).sort(), LAST_KEYS);
    if (g.phase === 'over' && v.sat) assert.deepEqual(R.toFriendsGame(owed[0]), R.toFriendsGame(v), 'the short form files the very same record');

    // What it is shown of the cards: its own seats' and no others.
    const shown = member ? table.events.map(ev => shownTo(ev, mine)) : [];
    if (JSON.stringify(v.events) !== JSON.stringify(shown)) assert.deepEqual(v.events, shown);
    assert.equal(v.from, v.events.length ? v.events[0].i : table.seq);
    if (!member) assert.deepEqual(v.events, []);
    assert.equal(JSON.stringify(T.view(scrambled(table, device), device)), text, 'the view does not depend on anything hidden');
  }
}

/* ---------- Playing ---------- */

function pick(list, rng) {
  return list[Math.floor(rng() * list.length)];
}

/* The next thing a person at the table could do, chosen at random from what
   the rules allow, and the phone it has to come from. */
function humanMove(table, rng, o = {}) {
  const g = table.game;
  const p = T.actor(table);
  if (g.phase === 'scored') {
    const devices = table.seats.filter(s => s.kind === 'human' && s.owner).map(s => s.owner);
    return { device: pick(devices, rng), action: { kind: 'deal', handNo: g.handNo } };
  }
  const device = table.seats[p].owner;
  if (g.phase === 'bid') {
    const opt = E.bidOptions(g);
    let amount = null;
    if (o.bid) amount = o.bid(g, p, opt);
    else if (!opt.canPass || (opt.canBid && opt.min <= 110 && rng() < 0.3)) amount = Math.min(180, opt.min + 5 * Math.floor(rng() * 4));
    return { device, action: { kind: 'bid', seat: p, amount } };
  }
  if (g.phase === 'nest') {
    const trump = Math.floor(rng() * 4);
    const plan = E.discardPlan(g.hands[p], trump);
    const pool = plan.pool.slice();
    const discards = plan.locked.slice();
    for (let k = 0; k < plan.pick; k++) discards.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
    return { device, action: { kind: 'nest', seat: p, trump, discards } };
  }
  return { device, action: { kind: 'play', seat: p, card: pick(E.legalPlays(g, p), rng) } };
}

/* One accepted change: a bot's move if one is due, otherwise a person's.
   The table goes through JSON first, as it does between requests (with
   sim.lazy set, only that share of the time, to keep the long runs quick). */
function step(sim, o = {}) {
  if (!(sim.lazy > 0) || sim.rng() < sim.lazy) sim.table = clone(sim.table);
  const table = sim.table;
  const version = table.version;
  sim.clock += 1000 + Math.floor(sim.rng() * 9000);
  if (T.botTurn(table) >= 0) {
    const plan = T.botPlan(table, sim.rng, o.bots || QUICK);
    if (plan.job) A.runJob(plan.job);
    assert.equal(T.botCommit(table, plan, sim.clock, sim.rng), true);
  } else {
    const move = humanMove(table, sim.rng, o);
    sim.mid += 1;
    assert.equal(T.act(table, move.device, Object.assign({ mid: 'm' + sim.mid, at: table.seq }, move.action), sim.clock, sim.rng), true);
  }
  assert.equal(table.version, version + 1, 'one accepted change, one version');
  sim.steps += 1;
  return table;
}

function simOf(table, seed) {
  return { table, rng: A.mulberry32(seed), clock: T0, mid: 0, steps: 0 };
}

function playUntil(sim, done, o) {
  while (!done(sim.table)) {
    assert.ok(sim.steps < 20000, 'the game ends');
    step(sim, o);
    if (o && o.each) o.each(sim.table);
  }
  return sim.table;
}

const phaseIs = phase => table => table.game.phase === phase;
const handOver = table => table.game.phase === 'scored' || table.game.phase === 'over';

/* ---------- Codes and names ---------- */

test('room codes are six characters that cannot be misread', () => {
  assert.equal(T.PROTO, 1);
  assert.equal(T.CODE_ALPHABET, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  assert.equal(new Set(T.CODE_ALPHABET).size, 32);
  for (const ch of 'IO01') assert.equal(T.CODE_ALPHABET.includes(ch), false);
  for (const good of ['K7M2QX', 'ABCDEF', '234567', 'ZZZZZZ']) assert.equal(T.isCode(good), true, good);
  for (const bad of ['', 'K7M2Q', 'K7M2QXX', 'k7m2qx', 'K7M2Q0', 'K7M2Q1', 'K7M2QI', 'K7M2QO', 'K7M 2Q', ' K7M2Q', 123456, null, undefined, {}, ['K', '7', 'M', '2', 'Q', 'X']]) {
    assert.equal(T.isCode(bad), false, String(bad));
  }
});

test('names are tidied once, the same way for everyone', () => {
  assert.equal(T.normName('  Mary   Ann  '), 'Mary Ann');
  assert.equal(T.normName('Mary\t\n Ann'), 'Mary Ann');
  assert.equal(T.normName('abcdefghijklmnopqrstuvwxyz'), 'abcdefghijklmnop');
  assert.equal(T.normName('abcdefghijklmno pqrs'), 'abcdefghijklmno', 'the cut does not leave a space at the end');
  assert.equal(T.normName('  ' + 'x'.repeat(40)).length, 16);
  assert.equal(T.normName(42), '42');
  assert.equal(T.normName('Your'), 'Your');
  assert.equal(T.normName('José'), 'José');
  // Fifteen letters and a face: the face is two units long and is not cut in half.
  assert.equal(T.normName('abcdefghijklmno\u{1F600}'), 'abcdefghijklmno');
  // Half of such a character on its own, which no keyboard types, is dropped: not every store will keep one.
  assert.equal(T.normName('Sam\ud83d'), 'Sam');
  assert.equal(T.normName('\ude00Sam \ud83d x\ud83d\ud83d\ude00\ude00'), 'Sam x\u{1F600}');
  assert.equal(T.normName('abcdefghijklmn\ud83d \u{1F600}'), 'abcdefghijklmn');
  for (const name of ['Sam\ud83d', 'a\ude00 b', 'abcdefghijklmno\u{1F600}', '\ud83d\ud83d\ude00']) {
    const tidy = T.normName(name);
    assert.equal(T.normName(tidy), tidy, 'tidying twice changes nothing');
    assert.doesNotThrow(() => encodeURIComponent(tidy));
  }
  for (const bad of ['', '   ', '\n\t', 'you', 'You', ' YOU ', 'yOu', null, undefined, {}, [], true, NaN > 0, '\u0000\u0007', '\ud83d', '\ude00 \ud83d']) {
    assert.throws(() => T.normName(bad), err => err instanceof T.TableError && err.code === 'BAD_NAME', JSON.stringify(bad));
  }
  const error = new T.TableError('SEAT_TAKEN');
  assert.equal(error.code, 'SEAT_TAKEN');
  assert.ok(error instanceof Error && error.message.length > 0);
  assert.equal(new T.TableError('ILLEGAL', 'Not a legal bid: 7').message, 'Not a legal bid: 7');
});

/* ---------- Setting a table up ---------- */

test('a new table seats people, open seats and bots as asked', () => {
  const table = T.create({
    id: 'K7M2QX', host: HOST, mustWinByBid: true, now: T0,
    seats: [{ kind: 'here', name: '  Pat ' }, { kind: 'open' }, { kind: 'bot' }, { kind: 'bot', name: 'Hal' }],
  });
  assert.deepEqual(table, {
    proto: 1, id: 'K7M2QX', host: HOST,
    seats: [
      { name: 'Pat', kind: 'human', owner: HOST },
      { name: '', kind: 'human', owner: null },
      { name: 'Juno', kind: 'bot', owner: null },
      { name: 'Hal', kind: 'bot', owner: null },
    ],
    rules: { target: 500, mustWinByBid: true },
    gameNo: 1, pure: false, startedAt: 0, endedAt: 0, ms: 0, lastAt: 0, version: 0, changedAt: T0,
    game: E.newGame({ target: 500, mustWinByBid: true }),
    seq: 0, events: [], est: {}, moves: {}, final: null, last: null, past: [],
  });
  sound(table);
  viewsHold(table);
  assert.equal(T.actor(table), -1);
  assert.equal(T.botTurn(table), -1);
  assert.equal(T.botPlan(table), null);

  // Only a real `true` turns the keeper's rule on.
  for (const loose of [undefined, null, 0, 1, 'true', 'yes', {}]) {
    const t = T.create({ id: 'K7M2QX', host: HOST, mustWinByBid: loose, seats: [{ kind: 'here', name: 'Pat' }, { kind: 'bot' }, { kind: 'bot' }, { kind: 'bot' }] });
    assert.equal(t.rules.mustWinByBid, false);
    assert.equal(t.game.mustWinByBid, false);
  }

  // Bots take their usual names, and step aside for a person who has one of them.
  const names = seats => T.create({ id: 'K7M2QX', host: HOST, seats }).seats.map(s => s.name);
  assert.deepEqual(names([{ kind: 'here', name: 'Pat' }, { kind: 'bot' }, { kind: 'bot' }, { kind: 'bot' }]), ['Pat', 'Milo', 'Juno', 'Remy']);
  assert.deepEqual(names([{ kind: 'bot' }, { kind: 'bot' }, { kind: 'bot' }, { kind: 'here', name: 'Pat' }]), ['Robin', 'Milo', 'Juno', 'Pat']);
  assert.deepEqual(names([{ kind: 'bot' }, { kind: 'here', name: 'robin' }, { kind: 'bot' }, { kind: 'bot' }]), ['Milo', 'robin', 'Juno', 'Remy']);
  assert.deepEqual(names([{ kind: 'bot' }, { kind: 'bot' }, { kind: 'here', name: 'MILO' }, { kind: 'here', name: 'Robin' }]), ['Juno', 'Remy', 'MILO', 'Robin']);
  assert.deepEqual(names([{ kind: 'bot', name: '' }, { kind: 'bot', name: null }, { kind: 'bot', name: 'Juno' }, { kind: 'here', name: 'Remy' }]), ['Robin', 'Milo', 'Juno', 'Remy']);
  assert.deepEqual(names([{ kind: 'here', name: 'Remy' }, { kind: 'here', name: 'Juno' }, { kind: 'here', name: 'Milo' }, { kind: 'bot' }]), ['Remy', 'Juno', 'Milo', 'Robin']);

  const here = { kind: 'here', name: 'Pat' };
  const bot = { kind: 'bot' };
  const bad = (o, code) => assert.throws(() => T.create(o), err => err instanceof T.TableError && err.code === code, JSON.stringify(o));
  bad(undefined, 'BAD_REQUEST');
  bad({}, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: 'HHHH' }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, bot, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, bot, bot, bot, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, bot, null, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, bot, 'bot', bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, bot, { kind: 'human', name: 'Rae' }, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, bot, { kind: 'remote' }, bot] }, 'BAD_REQUEST');
  bad({ id: '', host: HOST, seats: [here, bot, bot, bot] }, 'BAD_REQUEST');
  bad({ host: HOST, seats: [here, bot, bot, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: '', seats: [here, bot, bot, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', seats: [here, bot, bot, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: 17, seats: [here, bot, bot, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: [bot, bot, bot, bot] }, 'BAD_REQUEST');
  bad({ id: 'K7M2QX', host: HOST, seats: [{ kind: 'open' }, bot, { kind: 'open' }, bot] }, 'BAD_REQUEST');
  for (const name of ['', '  ', 'you', 'YOU', null, undefined, {}]) bad({ id: 'K7M2QX', host: HOST, seats: [{ kind: 'here', name }, bot, bot, bot] }, 'BAD_NAME');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, { kind: 'bot', name: 'You' }, bot, bot] }, 'BAD_NAME');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, { kind: 'here', name: ' pat' }, bot, bot] }, 'NAME_TAKEN');
  bad({ id: 'K7M2QX', host: HOST, seats: [here, { kind: 'bot', name: 'PAT' }, bot, bot] }, 'NAME_TAKEN');
  bad({ id: 'K7M2QX', host: HOST, seats: [{ kind: 'bot', name: 'Hal' }, { kind: 'here', name: 'hal' }, bot, bot] }, 'NAME_TAKEN');
});

test('joining takes an open seat, and asking twice is not an error', () => {
  const table = make('H???');
  const [anna, ben] = [DEVICES.A, DEVICES.B];
  accepted(table, () => T.join(table, anna, 1, '  Quinn  ', T0));
  assert.deepEqual(table.seats[1], { name: 'Quinn', kind: 'human', owner: anna });
  nothing(table, () => T.join(table, anna, 1, 'Quinn', T0));
  // In the lobby the same phone may change the name it gave.
  accepted(table, () => T.join(table, anna, 1, 'Quincy', T0));
  assert.equal(table.seats[1].name, 'Quincy');
  refused(table, 'NAME_TAKEN', () => T.join(table, anna, 1, 'pat', T0));
  refused(table, 'BAD_NAME', () => T.join(table, anna, 1, 'you', T0));
  nothing(table, () => T.join(table, anna, 1, 'QUINCY'.toLowerCase().replace('q', 'Q'), T0));

  refused(table, 'SEAT_TAKEN', () => T.join(table, ben, 1, 'Ben', T0));
  refused(table, 'SEAT_TAKEN', () => T.join(table, ben, 0, 'Ben', T0));
  refused(table, 'NAME_TAKEN', () => T.join(table, ben, 2, 'QUINCY', T0));
  refused(table, 'NAME_TAKEN', () => T.join(table, ben, 2, ' pat ', T0));
  for (const name of ['', ' ', 'You', null, undefined]) refused(table, 'BAD_NAME', () => T.join(table, ben, 2, name, T0));
  for (const seat of [-1, 4, 1.5, '2', null, undefined, NaN]) refused(table, 'BAD_REQUEST', () => T.join(table, ben, seat, 'Ben', T0));
  for (const device of ['', null, undefined, 5, {}]) refused(table, 'BAD_REQUEST', () => T.join(table, device, 2, 'Ben', T0));

  // One phone may hold several seats, and so may the host's.
  accepted(table, () => T.join(table, anna, 3, 'Sol', T0));
  accepted(table, () => T.join(table, HOST, 2, 'Rae', T0));
  assert.deepEqual(table.seats.map(s => s.owner), [HOST, anna, HOST, anna]);
  assert.equal(table.pure, true);

  // A bot's seat is not there to take, but a bot's name is: the bot takes another.
  const withBot = make('H?b?');
  refused(withBot, 'SEAT_TAKEN', () => T.join(withBot, anna, 2, 'Rae', T0));
  assert.equal(withBot.seats[2].name, 'Juno');
  accepted(withBot, () => T.join(withBot, anna, 1, 'juno', T0));
  assert.equal(withBot.seats[1].name, 'juno');
  assert.equal(withBot.seats[2].kind, 'bot');
  assert.notEqual(withBot.seats[2].name.toLowerCase(), 'juno');
  assert.equal(new Set(withBot.seats.map(s => s.name.toLowerCase())).size, 4);
  // A person's name is not given up the same way.
  refused(withBot, 'NAME_TAKEN', () => T.setSeat(withBot, HOST, 3, { kind: 'here', name: 'JUNO' }, T0));

  // Once the cards are out a name stays as it is on the sheet.
  T.start(table, HOST, T0, A.mulberry32(3));
  nothing(table, () => T.join(table, anna, 1, 'Someone Else', T0));
  nothing(table, () => T.join(table, anna, 1, 'you', T0));
  assert.equal(table.seats[1].name, 'Quincy');
  refused(table, 'SEAT_TAKEN', () => T.join(table, ben, 1, 'Ben', T0));
});

test('the host changes who sits where; nobody else can', () => {
  const table = make('HA??');
  const anna = DEVICES.A;
  refused(table, 'NOT_HOST', () => T.setSeat(table, anna, 2, { kind: 'bot' }, T0));
  refused(table, 'NOT_HOST', () => T.setSeat(table, STRANGER, 2, { kind: 'bot' }, T0));
  refused(table, 'NOT_HOST', () => T.setSeat(table, null, 2, { kind: 'bot' }, T0));
  // Being told no for not being the host comes before anything about the request itself.
  refused(table, 'NOT_HOST', () => T.setSeat(table, anna, 9, null, T0));
  for (const seat of [-1, 4, 0.5, '1', null, undefined]) refused(table, 'BAD_REQUEST', () => T.setSeat(table, HOST, seat, { kind: 'bot' }, T0));
  for (const change of [null, undefined, 'bot', 7, {}, { kind: 'human' }, { kind: 'remote' }, { kind: 'BOT' }]) refused(table, 'BAD_REQUEST', () => T.setSeat(table, HOST, 2, change, T0));
  for (const name of ['', ' ', 'you', null, undefined]) refused(table, 'BAD_NAME', () => T.setSeat(table, HOST, 2, { kind: 'here', name }, T0));
  refused(table, 'BAD_NAME', () => T.setSeat(table, HOST, 2, { kind: 'bot', name: 'You' }, T0));
  refused(table, 'NAME_TAKEN', () => T.setSeat(table, HOST, 2, { kind: 'here', name: 'quinn' }, T0));
  refused(table, 'NAME_TAKEN', () => T.setSeat(table, HOST, 2, { kind: 'bot', name: 'PAT' }, T0));

  nothing(table, () => T.setSeat(table, HOST, 2, { kind: 'open' }, T0));
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'bot' }, T0));
  assert.deepEqual(table.seats[2], { name: 'Juno', kind: 'bot', owner: null });
  assert.equal(table.pure, false);
  nothing(table, () => T.setSeat(table, HOST, 2, { kind: 'bot' }, T0));
  nothing(table, () => T.setSeat(table, HOST, 2, { kind: 'bot', name: 'Juno' }, T0));
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'bot', name: 'Hal 9000' }, T0));
  assert.equal(table.seats[2].name, 'Hal 9000');
  nothing(table, () => T.setSeat(table, HOST, 2, { kind: 'bot' }, T0), 'a bot keeps the name it has');
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'here', name: 'Rae' }, T0));
  assert.deepEqual(table.seats[2], { name: 'Rae', kind: 'human', owner: HOST });
  nothing(table, () => T.setSeat(table, HOST, 2, { kind: 'here', name: ' Rae ' }, T0));
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'here', name: 'Rachel' }, T0));
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'open' }, T0));
  assert.deepEqual(table.seats[2], { name: '', kind: 'human', owner: null });
  assert.equal(table.pure, true);

  // The host may take a guest's seat away: for a bot, for nobody, or for someone on the host's phone.
  accepted(table, () => T.setSeat(table, HOST, 1, { kind: 'here', name: 'Quinn' }, T0));
  assert.equal(table.seats[1].owner, HOST);
  assert.equal(T.view(table, anna).member, false);
  accepted(table, () => T.setSeat(table, HOST, 1, { kind: 'open' }, T0));
  accepted(table, () => T.join(table, anna, 1, 'Quinn', T0));

  // A table with nobody but bots is not a table.
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'bot' }, T0));
  accepted(table, () => T.setSeat(table, HOST, 3, { kind: 'bot' }, T0));
  accepted(table, () => T.setSeat(table, HOST, 1, { kind: 'bot' }, T0));
  refused(table, 'BAD_REQUEST', () => T.setSeat(table, HOST, 0, { kind: 'bot' }, T0));
  assert.deepEqual(table.seats.map(s => s.name), ['Pat', 'Milo', 'Juno', 'Remy']);
  sound(table);
  viewsHold(table);
});

test('leaving opens every seat a phone held; the host cannot leave', () => {
  const table = make('HAAB');
  const [anna, ben] = [DEVICES.A, DEVICES.B];
  refused(table, 'BAD_REQUEST', () => T.leave(table, HOST, T0));
  for (const device of ['', null, undefined, 3]) refused(table, 'BAD_REQUEST', () => T.leave(table, device, T0));
  nothing(table, () => T.leave(table, STRANGER, T0));
  accepted(table, () => T.leave(table, anna, T0));
  assert.deepEqual(table.seats.map(s => [s.name, s.kind, s.owner]), [['Pat', 'human', HOST], ['', 'human', null], ['', 'human', null], ['Sol', 'human', ben]]);
  nothing(table, () => T.leave(table, anna, T0));
  assert.equal(T.view(table, anna).member, false);
  // The names are free again, and so are the seats.
  accepted(table, () => T.join(table, ben, 1, 'Quinn', T0));
  sound(table);
  viewsHold(table);
});

test('only the host starts the game, and only with every seat filled', () => {
  const table = make('HA?b');
  const rng = A.mulberry32(11);
  refused(table, 'NOT_HOST', () => T.start(table, DEVICES.A, T0, rng));
  refused(table, 'NOT_HOST', () => T.start(table, STRANGER, T0, rng));
  refused(table, 'NOT_READY', () => T.start(table, HOST, T0, rng), /^Every seat needs a player or a bot\.$/);
  for (const action of [{ kind: 'bid', seat: 0, amount: 50 }, { kind: 'play', seat: 0, card: 3 }, { kind: 'nest', seat: 0, trump: 0, discards: [1, 2, 3, 4, 5] }]) {
    refused(table, 'NOT_YOUR_TURN', () => T.act(table, HOST, action, T0, rng));
  }
  refused(table, 'NOT_READY', () => T.act(table, HOST, { kind: 'deal', handNo: 0 }, T0, rng));
  refused(table, 'NOT_READY', () => T.act(table, HOST, { kind: 'again', gameNo: 1 }, T0, rng));
  T.join(table, DEVICES.B, 2, 'Rae', T0);

  accepted(table, () => T.start(table, HOST, T0 + 5, rng));
  const g = table.game;
  assert.deepEqual([table.startedAt, table.lastAt, table.ms, table.endedAt], [T0 + 5, T0 + 5, 0, 0]);
  assert.equal(table.pure, false);
  assert.equal(g.phase, 'bid');
  assert.equal(g.handNo, 1);
  assert.equal(g.bidTurn, (g.dealer + 1) % 4);
  assert.deepEqual(table.events, [{ i: 0, e: 'deal', n: 1, dealer: g.dealer, hands: g.hands }]);
  assert.notEqual(table.events[0].hands[0], g.hands[0], 'the event keeps its own copy of the cards');
  assert.equal(table.seq, 1);
  sound(table);
  viewsHold(table);
  refused(table, 'NOT_READY', () => T.start(table, HOST, T0, rng));
  refused(table, 'NOT_HOST', () => T.start(table, DEVICES.A, T0, rng));

  // The first dealer is anyone, and the same dice give the same deal.
  const dealers = new Set();
  for (let seed = 1; seed <= 40; seed++) dealers.add(started('HHHH', seed).game.dealer);
  assert.deepEqual([...dealers].sort(), [0, 1, 2, 3]);
  assert.deepEqual(started('HAbB', 77), started('HAbB', 77));
  assert.notDeepEqual(started('HAbB', 77).game.hands, started('HAbB', 78).game.hands);
  // With no dice given it still deals.
  const plain = make('HHHH');
  assert.equal(T.start(plain, HOST), true);
  sound(plain);
});

/* ---------- Moves ---------- */

test('a move is refused unless it is that seat\'s turn, from that seat\'s phone, and within the rules', () => {
  const [anna, ben] = [DEVICES.A, DEVICES.B];
  // Seats 0 and 2 on the host's phone, 1 on Anna's, 3 on Ben's.
  const sim = simOf(started('HAHB', 5), 5);
  let table = sim.table;
  const rng = sim.rng;
  const g = () => table.game;
  const ownerOf = p => table.seats[p].owner;
  const others = p => Object.values(DEVICES).concat([STRANGER]).filter(d => d !== ownerOf(p));

  /* --- the auction --- */
  let p = T.actor(table);
  assert.equal(p, g().bidTurn);
  const bid = (seat, amount, extra) => Object.assign({ kind: 'bid', seat, amount }, extra);
  for (const device of others(p)) refused(table, 'NOT_YOUR_TURN', () => T.act(table, device, bid(p, 50), T0, rng));
  for (const seat of [0, 1, 2, 3].filter(s => s !== p)) {
    // Not that seat's turn, whoever asks: its own phone included.
    for (const device of Object.values(DEVICES)) refused(table, 'NOT_YOUR_TURN', () => T.act(table, device, bid(seat, 50), T0, rng));
  }
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(p), { kind: 'play', seat: p, card: g().hands[p][0] }, T0, rng));
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(p), { kind: 'nest', seat: p, trump: 0, discards: g().hands[p].slice(0, 5) }, T0, rng));
  refused(table, 'NOT_READY', () => T.act(table, ownerOf(p), { kind: 'deal', handNo: 1 }, T0, rng));
  refused(table, 'NOT_READY', () => T.act(table, HOST, { kind: 'again', gameNo: 1 }, T0, rng));

  for (const amount of [undefined, '50', 50.5, NaN, Infinity, true, {}, [50]]) refused(table, 'BAD_REQUEST', () => T.act(table, ownerOf(p), bid(p, amount), T0, rng));
  for (const seat of [undefined, null, '0', -1, 4, 1.5]) refused(table, 'BAD_REQUEST', () => T.act(table, ownerOf(p), bid(seat, 50), T0, rng));
  for (const action of [null, undefined, 'bid', 7, [], {}, { kind: 7 }, { kind: 'pass' }, { kind: 'BID', seat: p, amount: 50 }, { kind: '' }, { kind: 'undo' }, { kind: 'start' }]) {
    refused(table, 'BAD_REQUEST', () => T.act(table, ownerOf(p), action, T0, rng));
  }
  for (const mid of [7, '', 'x'.repeat(41), {}, false]) refused(table, 'BAD_REQUEST', () => T.act(table, ownerOf(p), bid(p, 50, { mid }), T0, rng));
  for (const at of ['1', 1.5, NaN, {}, true]) refused(table, 'BAD_REQUEST', () => T.act(table, ownerOf(p), bid(p, 50, { at }), T0, rng));
  for (const device of ['', null, undefined, 9]) refused(table, 'BAD_REQUEST', () => T.act(table, device, bid(p, 50), T0, rng));
  for (const amount of [0, 3, -5, 52, 185, 1000]) refused(table, 'ILLEGAL', () => T.act(table, ownerOf(p), bid(p, amount), T0, rng), /Not a legal bid/);

  // The table it was looking at is not this one any more.
  for (const at of [table.seq - 1, table.seq + 1, 0, -1]) refused(table, 'STALE', () => T.act(table, ownerOf(p), bid(p, 50, { at }), T0, rng));

  // A move that lands is remembered by its id, so sending it again does nothing and is not an error.
  accepted(table, () => T.act(table, ownerOf(p), bid(p, 50, { mid: 'tap-1', at: table.seq }), T0 + 1000, rng));
  assert.deepEqual(table.events[table.events.length - 1], { i: 1, e: 'bid', p, a: 50 });
  assert.equal(table.moves[ownerOf(p)], 'tap-1');
  nothing(table, () => T.act(table, ownerOf(p), bid(p, 50, { mid: 'tap-1', at: table.seq - 1 }), T0 + 2000, rng));
  nothing(table, () => T.act(table, ownerOf(p), { kind: 'nonsense', mid: 'tap-1' }, T0 + 2000, rng));
  // The same id from another phone is another move.
  const first = p;
  p = T.actor(table);
  assert.equal(p, (first + 1) % 4);
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(first), bid(first, 55, { mid: 'tap-2' }), T0, rng));
  refused(table, 'ILLEGAL', () => T.act(table, ownerOf(p), bid(p, 50, { mid: 'tap-1' }), T0, rng));
  refused(table, 'ILLEGAL', () => T.act(table, ownerOf(p), bid(p, 50, { mid: 'tap-9' }), T0, rng));
  assert.equal(table.moves[ownerOf(p)] === 'tap-9', false, 'a refused move is not remembered');
  accepted(table, () => T.act(table, ownerOf(p), bid(p, null, { mid: 'tap-9' }), T0 + 3000, rng));
  assert.deepEqual(table.events[table.events.length - 1], { i: 2, e: 'bid', p, a: null });
  sound(table);

  // Everyone else passes and the last bid stands: the nest goes to that seat in the same breath.
  for (let k = 0; k < 2; k++) {
    p = T.actor(table);
    accepted(table, () => T.act(table, ownerOf(p), bid(p, null), T0 + 4000, rng));
  }
  assert.equal(g().phase, 'nest');
  assert.equal(g().bidder, first);
  assert.equal(g().bid, 50);
  assert.equal(g().hands[first].length, 18);
  const nestEvent = table.events[table.events.length - 1];
  assert.deepEqual(nestEvent, { i: 5, e: 'nest', p: first, cards: g().nestOrig });
  assert.equal(T.actor(table), first);
  sound(table);
  viewsHold(table);

  /* --- trump and the five cards --- */
  const hand = g().hands[first];
  const trump = 0;
  const plan = E.discardPlan(hand, trump);
  const good = plan.locked.concat(plan.pool.slice(0, plan.pick));
  const nest = (seat, t, discards, extra) => Object.assign({ kind: 'nest', seat, trump: t, discards }, extra);
  for (const device of others(first)) refused(table, 'NOT_YOUR_TURN', () => T.act(table, device, nest(first, trump, good), T0, rng));
  const partner = (first + 2) % 4;
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(partner), nest(partner, trump, good), T0, rng));
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(first), bid(first, 60), T0, rng));
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(first), { kind: 'play', seat: first, card: hand[0] }, T0, rng));
  for (const t of [undefined, null, '0', 0.5, NaN]) refused(table, 'BAD_REQUEST', () => T.act(table, ownerOf(first), nest(first, t, good), T0, rng));
  for (const d of [undefined, null, 'cards', 5, {}, [1, 2, 3, 4, '5'], [1, 2, 3, 4, null], [1, 2, 3, 4, 5.5]]) {
    refused(table, 'BAD_REQUEST', () => T.act(table, ownerOf(first), nest(first, trump, d), T0, rng));
  }
  for (const t of [-1, 4, 99]) refused(table, 'ILLEGAL', () => T.act(table, ownerOf(first), nest(first, t, good), T0, rng), /Trump/);
  const notHeld = DECK.filter(c => !hand.includes(c));
  const pointCard = hand.find(c => E.pointsOf(c) > 0 && !good.includes(c));
  const wrongSets = [[], good.slice(0, 4), good.concat([hand.find(c => !good.includes(c))]), good.slice(0, 4).concat([good[0]]), good.slice(0, 4).concat([notHeld[0]]), hand.slice(), notHeld.slice(0, 5)];
  if (!plan.forced && pointCard != null) wrongSets.push(good.slice(0, 4).concat([pointCard]));
  for (const d of wrongSets) refused(table, 'ILLEGAL', () => T.act(table, ownerOf(first), nest(first, trump, d), T0, rng), /cannot be buried/);
  refused(table, 'STALE', () => T.act(table, ownerOf(first), nest(first, trump, good, { at: table.seq - 1 }), T0, rng));
  accepted(table, () => T.act(table, ownerOf(first), nest(first, trump, good, { at: table.seq, mid: 'bury' }), T0 + 5000, rng));
  assert.deepEqual(table.events[table.events.length - 1], { i: 6, e: 'trump', p: first, t: trump, buried: good });
  assert.equal(g().phase, 'play');
  assert.equal(g().turn, first);
  assert.deepEqual(sorted(g().buried), sorted(good));
  nothing(table, () => T.act(table, ownerOf(first), nest(first, trump, good, { mid: 'bury' }), T0 + 6000, rng));
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(first), nest(first, trump, good), T0, rng));
  sound(table);
  viewsHold(table);

  /* --- tricks --- */
  const play = (seat, card, extra) => Object.assign({ kind: 'play', seat, card }, extra);
  for (let n = 0; n < 9; n++) {
    p = T.actor(table);
    const legal = E.legalPlays(g(), p);
    const mine = g().hands[p];
    for (const device of others(p)) refused(table, 'NOT_YOUR_TURN', () => T.act(table, device, play(p, legal[0]), T0, rng));
    // The host's phone holds two seats: it cannot play one seat's turn with the other seat.
    const other = (p + 2) % 4;
    refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(other), play(other, g().hands[other][0]), T0, rng));
    refused(table, 'NOT_YOUR_TURN', () => T.act(table, ownerOf(p), bid(p, 100), T0, rng));
    for (const card of [undefined, null, '5', 1.5, NaN, [legal[0]]]) refused(table, 'BAD_REQUEST', () => T.act(table, ownerOf(p), play(p, card), T0, rng));
    for (const card of [-1, 57, 400]) refused(table, 'ILLEGAL', () => T.act(table, ownerOf(p), play(p, card), T0, rng));
    const elsewhere = DECK.find(c => !mine.includes(c));
    refused(table, 'ILLEGAL', () => T.act(table, ownerOf(p), play(p, elsewhere), T0, rng), /cannot be played/);
    const revoke = mine.find(c => !legal.includes(c));
    if (revoke != null) refused(table, 'ILLEGAL', () => T.act(table, ownerOf(p), play(p, revoke), T0, rng), /cannot be played/);
    refused(table, 'STALE', () => T.act(table, ownerOf(p), play(p, legal[0], { at: table.seq + 3 }), T0, rng));
    const seq = table.seq;
    accepted(table, () => T.act(table, ownerOf(p), play(p, legal[0], { at: seq, mid: 'card-' + n }), T0 + 7000 + n, rng));
    assert.deepEqual(table.events[table.events.length - 1], { i: seq, e: 'play', p, c: legal[0] });
    nothing(table, () => T.act(table, ownerOf(p), play(p, legal[0], { at: seq, mid: 'card-' + n }), T0 + 7000 + n, rng));
    // Without the id, the second tap is just a move out of turn (or a card no longer held).
    assert.throws(() => T.act(table, ownerOf(p), play(p, legal[0]), T0, rng), err => ['NOT_YOUR_TURN', 'ILLEGAL'].includes(err.code));
    sound(table);
    viewsHold(table);
    table = sim.table = clone(table);
  }
  // Two tricks are down and taken; the third is one card in.
  assert.equal(g().tricks.length, 2);
  assert.equal(g().trick.length, 1);
  assert.equal(T.actor(table), g().turn);
  assert.equal(g().tricks[1].winner, g().leader);
});

test('whole games, every mix of people, phones and bots, with the table saved and loaded between moves', () => {
  const letters = ['H', 'A', 'B', 'b'];
  const mixes = ['HABC', 'CHAB', 'BCHA', 'ABCH'];
  for (const a of letters) for (const b of letters) for (const c of letters) for (const d of letters) if ((a + b + c + d).includes('H')) mixes.push(a + b + c + d);
  assert.equal(mixes.length, 179);
  const how = { bid: 0, set: 0, spread: 0 };
  let hands = 0;
  let moves = 0;
  let whole = 0;
  mixes.forEach((mix, n) => {
    const seed = 9000 + n;
    const mustWinByBid = n % 3 === 0;
    // One game in eight is played from nothing; the others pick a game up part-way to get to its end sooner.
    const scores = n % 8 === 0 ? [0, 0] : [250 + 50 * (n % 4), 440 - 40 * (n % 5)];
    const sim = simOf(started(mix, seed, { mustWinByBid, scores }), seed);
    // One game in four is saved and loaded before every move, the others before one move in five.
    if (n % 4 !== 1) sim.lazy = 0.2;
    // A few games are looked at from every phone after every single move; the rest now and then.
    const closely = n % 20 === 1;
    const bots = [...mix].filter(ch => ch === 'b').length;
    const last = { seq: sim.table.seq, ms: 0, over: false };
    try {
      sound(sim.table);
      viewsHold(sim.table);
      playUntil(sim, phaseIs('over'), {
        each(table) {
          sound(table, closely);
          if (closely || sim.rng() < 0.02) viewsHold(table);
          assert.equal(table.seq > last.seq, true);
          assert.equal(table.gameNo, 1);
          assert.equal(table.pure, bots === 0);
          // A person's move runs the clock, by no more than the cap; a bot's does not.
          assert.ok(table.ms >= last.ms && table.ms - last.ms <= 90000);
          if (handOver(table) && !last.over) {
            hands += 1;
            const entry = table.game.log[table.game.log.length - 1];
            assert.equal(entry.raw[0] + entry.raw[1], 180);
            const score = table.events[table.events.length - 1];
            assert.equal(score.e, 'score');
            assert.deepEqual(score.entry, entry);
            assert.deepEqual(sorted(score.buried), sorted(table.game.buried));
            assert.deepEqual(score.over, table.game.phase === 'over' ? { winner: table.game.winner, how: table.game.how } : null);
            sound(table);
          }
          Object.assign(last, { seq: table.seq, ms: table.ms, over: handOver(table) });
        },
      });
    } catch (err) {
      err.message = `mix ${mix}, seed ${seed}, move ${sim.steps}: ${err.message}`;
      throw err;
    }
    const table = sim.table;
    const g = table.game;
    moves += sim.steps;
    how[g.how] += 1;
    if (n % 8 === 0) whole += 1;
    viewsHold(table);
    assert.ok(g.winner === 0 || g.winner === 1);
    assert.deepEqual(E.gameOutcome(g, g.log[g.log.length - 1]), { winner: g.winner, how: g.how });
    assert.equal(table.rules.mustWinByBid, mustWinByBid);
    if (mustWinByBid) assert.notEqual(g.how, 'set');
    assert.ok(table.endedAt > table.startedAt && table.endedAt <= sim.clock);
    assert.ok(table.ms > 0);
    assert.equal(T.actor(table), -1);
    assert.equal(T.botTurn(table), -1);
    // The game is over for everybody: no seat can move, and nobody can deal.
    for (const device of Object.values(DEVICES)) {
      for (const seat of [0, 1, 2, 3]) refused(table, 'NOT_YOUR_TURN', () => T.act(table, device, { kind: 'play', seat, card: 0 }, sim.clock, sim.rng));
      if (table.seats.some(s => s.owner === device)) refused(table, 'NOT_READY', () => T.act(table, device, { kind: 'deal', handNo: g.handNo }, sim.clock, sim.rng));
    }
    assert.deepEqual(T.view(table, HOST).final, { pure: bots === 0, seats: table.seats.map(s => ({ name: s.name, kind: s.kind })) });
  });
  assert.ok(how.bid > 0 && how.set > 0, JSON.stringify(how));
  assert.ok(whole === 23 && hands > 400 && moves > 20000, `${hands} hands, ${moves} moves`);
});

test('a game ends the three ways the score keeper ends one', () => {
  // Seat 1 is to bid first; the others pass, so seat 1's team plays the hand.
  const setUp = (scores, mustWinByBid, seed) => {
    const table = make('HHHH', { mustWinByBid });
    table.game.dealer = 3;
    table.game.scores = scores.slice();
    T.start(table, HOST, T0, A.mulberry32(seed));
    assert.equal(table.game.dealer, 3);
    return simOf(table, seed);
  };
  const bidding = amount => ({ bid: (g, p, opt) => (p === 1 && g.highBidder < 0 ? amount : opt.canPass ? null : opt.min) });

  // Out by making the bid with the target reached.
  let sim = setUp([120, 495], false, 21);
  let table = playUntil(sim, handOver, bidding(5));
  assert.deepEqual([table.game.phase, table.game.winner, table.game.how], ['over', 1, 'bid']);
  assert.equal(table.endedAt, sim.clock);
  assert.deepEqual(table.events[table.events.length - 1].over, { winner: 1, how: 'bid' });

  // Going set while the other side has the target hands them the game...
  sim = setUp([520, 100], false, 22);
  table = playUntil(sim, handOver, bidding(180));
  assert.equal(table.game.log[0].made, false);
  assert.deepEqual([table.game.phase, table.game.winner, table.game.how], ['over', 0, 'set']);

  // ...unless the keeper's "must win by making bid" is on. Then the game goes on.
  sim = setUp([520, 100], true, 22);
  table = playUntil(sim, handOver, bidding(180));
  assert.equal(table.game.log[0].made, false);
  assert.deepEqual([table.game.phase, table.game.winner, table.game.how, table.endedAt], ['scored', -1, '', 0]);
  assert.equal(table.events[table.events.length - 1].over, null);
  assert.equal(T.view(table, HOST).final, null);

  // A thousand in front ends it whoever bid.
  sim = setUp([1100, 20], false, 23);
  table = playUntil(sim, handOver, bidding(180));
  assert.deepEqual([table.game.phase, table.game.winner, table.game.how], ['over', 0, 'spread']);
});

test('the next hand is dealt once, whoever asks and however often', () => {
  const [anna, ben] = [DEVICES.A, DEVICES.B];
  const sim = simOf(started('HAbB', 31), 31);
  let table = playUntil(sim, phaseIs('scored'));
  const rng = sim.rng;
  const dealer = table.game.dealer;
  const scores = table.game.scores.slice();

  refused(table, 'NOT_SEATED', () => T.act(table, STRANGER, { kind: 'deal', handNo: 1 }, sim.clock, rng));
  refused(table, 'NOT_SEATED', () => T.act(table, DEVICES.C, { kind: 'deal', handNo: 1 }, sim.clock, rng));
  for (const handNo of [undefined, null, '1', 1.5, NaN]) refused(table, 'BAD_REQUEST', () => T.act(table, anna, { kind: 'deal', handNo }, sim.clock, rng));
  refused(table, 'NOT_READY', () => T.act(table, anna, { kind: 'deal', handNo: 2 }, sim.clock, rng));
  refused(table, 'NOT_READY', () => T.act(table, anna, { kind: 'deal', handNo: 7 }, sim.clock, rng));
  refused(table, 'STALE', () => T.act(table, anna, { kind: 'deal', handNo: 1, at: table.seq - 1 }, sim.clock, rng));
  for (const seat of [0, 1, 2, 3]) {
    for (const device of Object.values(DEVICES)) refused(table, 'NOT_YOUR_TURN', () => T.act(table, device, { kind: 'play', seat, card: 0 }, sim.clock, rng));
  }
  nothing(table, () => T.act(table, anna, { kind: 'deal', handNo: 0 }, sim.clock, rng));

  // Anna and Ben tap "next hand" at the same moment, each looking at the scored hand.
  const seq = table.seq;
  const ms = table.ms;
  accepted(table, () => T.act(table, anna, { kind: 'deal', handNo: 1, at: seq, mid: 'next-a' }, sim.clock + 60000, rng));
  const dealt = JSON.stringify(table);
  nothing(table, () => T.act(table, ben, { kind: 'deal', handNo: 1, at: seq, mid: 'next-b' }, sim.clock + 60001, rng));
  nothing(table, () => T.act(table, ben, { kind: 'deal', handNo: 1 }, sim.clock + 60002, rng));
  nothing(table, () => T.act(table, anna, { kind: 'deal', handNo: 1, at: seq, mid: 'next-a' }, sim.clock + 60003, rng));
  nothing(table, () => T.act(table, HOST, { kind: 'deal', handNo: 1, at: 0 }, sim.clock + 60004, rng));
  assert.equal(JSON.stringify(table), dealt);
  // Someone with no seat is still told so, dealt or not.
  refused(table, 'NOT_SEATED', () => T.act(table, STRANGER, { kind: 'deal', handNo: 1 }, sim.clock, rng));

  const g = table.game;
  assert.equal(g.handNo, 2);
  assert.equal(g.phase, 'bid');
  assert.equal(g.dealer, (dealer + 1) % 4);
  assert.deepEqual(g.scores, scores);
  assert.equal(g.log.length, 1);
  assert.deepEqual(table.est, {});
  assert.equal(table.ms, ms, 'time spent looking at the score is not play');
  assert.equal(table.lastAt, sim.clock + 60000);
  assert.deepEqual(table.events[table.events.length - 1], { i: seq, e: 'deal', n: 2, dealer: g.dealer, hands: g.hands });
  refused(table, 'NOT_READY', () => T.act(table, anna, { kind: 'deal', handNo: 2 }, sim.clock, rng));
  sound(table);
  viewsHold(table);

  // Only this hand and the one before are kept, so a phone that was away can catch up on one hand.
  assert.equal(table.events[0].i, 0);
  table = playUntil(sim, phaseIs('scored'));
  assert.equal(table.events[0].i, 0);
  const secondDeal = table.events.findIndex(ev => ev.e === 'deal' && ev.n === 2);
  step(sim);
  table = sim.table;
  assert.equal(table.game.handNo, 3);
  assert.equal(table.events[0].i, seq);
  assert.equal(table.events[0].n, 2);
  assert.equal(table.events.length, table.seq - seq);
  assert.ok(secondDeal > 0);
  assert.equal(T.view(table, anna).from, seq);
  assert.equal(T.view(table, STRANGER).from, table.seq);
  sound(table);
});

test('a rematch is the host\'s to call, once, and starts a clean game at the same table', () => {
  const [anna, ben] = [DEVICES.A, DEVICES.B];
  const table0 = make('HABB');
  table0.game.scores = [480, 470];
  T.start(table0, HOST, T0, A.mulberry32(41));
  const sim = simOf(table0, 41);
  refused(sim.table, 'NOT_READY', () => T.act(sim.table, HOST, { kind: 'again', gameNo: 1 }, T0, sim.rng));
  let table = playUntil(sim, phaseIs('over'));
  const rng = sim.rng;
  const seq = table.seq;
  assert.equal(table.pure, true);
  assert.equal(T.view(table, anna).gameId, 'friends-K7M2QX-1');
  const names = table.seats.map(s => ({ name: s.name, kind: s.kind }));
  assert.deepEqual(T.view(table, ben).final, { pure: true, seats: names });

  refused(table, 'NOT_HOST', () => T.act(table, anna, { kind: 'again', gameNo: 1 }, sim.clock, rng));
  refused(table, 'NOT_HOST', () => T.act(table, STRANGER, { kind: 'again', gameNo: 1 }, sim.clock, rng));
  for (const gameNo of [undefined, null, '1', 1.5]) refused(table, 'BAD_REQUEST', () => T.act(table, HOST, { kind: 'again', gameNo }, sim.clock, rng));
  refused(table, 'NOT_READY', () => T.act(table, HOST, { kind: 'again', gameNo: 2 }, sim.clock, rng));
  refused(table, 'STALE', () => T.act(table, HOST, { kind: 'again', gameNo: 1, at: seq - 1 }, sim.clock, rng));
  nothing(table, () => T.act(table, HOST, { kind: 'again', gameNo: 0 }, sim.clock, rng));
  refused(table, 'NOT_READY', () => T.act(table, anna, { kind: 'deal', handNo: table.game.handNo }, sim.clock, rng));

  /* People come and go once a game is over. None of it touches the game that
     was played: it stays a game of four people, under the names they played as. */
  accepted(table, () => T.leave(table, ben, sim.clock));
  assert.equal(table.pure, true);
  refused(table, 'NOT_READY', () => T.act(table, HOST, { kind: 'again', gameNo: 1 }, sim.clock, rng), /^Every seat needs a player or a bot\.$/);
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'bot' }, sim.clock));
  assert.equal(table.pure, true, 'a bot seated after the last card does not spoil the game that was played');
  assert.deepEqual(T.view(table, anna).final, { pure: true, seats: names });
  assert.equal(T.view(table, anna).pure, true);
  accepted(table, () => T.join(table, DEVICES.C, 3, 'Cleo', sim.clock));
  assert.deepEqual(T.view(table, HOST).final, { pure: true, seats: names });
  viewsHold(table);

  /* What each phone would file now, while the finished game is still on the table. */
  const filedNow = R.toFriendsGame(T.view(table, anna));
  assert.equal(filedNow.id, 'friends-K7M2QX-1');
  assert.equal('mode' in filedNow, false, 'four people played it');
  for (const device of [HOST, anna, ben, DEVICES.C, STRANGER]) assert.equal(T.view(table, device).last, null, 'there is no game before the first');
  // Ben went home after the last card and Cleo sat down after it. He was in the game. She was not, and files nothing.
  assert.deepEqual([HOST, anna, ben, DEVICES.C, STRANGER].map(d => T.view(table, d).sat), [true, true, true, false, false]);
  assert.equal(R.toFriendsGame(T.view(table, DEVICES.C)), null);
  assert.deepEqual(R.toFriendsGame(T.view(table, HOST)), filedNow);

  const before = table.version;
  accepted(table, () => T.act(table, HOST, { kind: 'again', gameNo: 1, at: seq, mid: 'again-1' }, sim.clock + 30000, rng));
  const g = table.game;
  /* A phone that slept through the last card wakes in the rematch. The game
     it missed is still there for it, and files as the very same record. Ben
     went home after the last card and Cleo sat down after it: he played that
     game and she did not. */
  for (const device of [HOST, anna, ben]) assert.deepEqual(R.toFriendsGame(T.view(table, device).last), filedNow);
  for (const device of [DEVICES.C, STRANGER, null, '']) assert.equal(T.view(table, device).last, null);
  assert.equal(JSON.stringify(T.view(table, anna)).includes(ben), false);
  assert.equal(table.gameNo, 2);
  assert.equal(T.view(table, anna).gameId, 'friends-K7M2QX-2');
  assert.equal(table.pure, false, 'the new game has a bot in it from the start');
  assert.deepEqual([table.startedAt, table.lastAt, table.ms, table.endedAt], [sim.clock + 30000, sim.clock + 30000, 0, 0]);
  assert.deepEqual([g.phase, g.handNo, g.winner, g.how], ['bid', 1, -1, '']);
  assert.deepEqual(g.scores, [0, 0]);
  assert.deepEqual(g.log, []);
  assert.equal(g.target, 500);
  assert.equal(g.mustWinByBid, table.rules.mustWinByBid);
  // Event numbers carry on, so nobody takes the new deal for something already seen.
  assert.deepEqual(table.events, [{ i: seq, e: 'deal', n: 1, dealer: g.dealer, hands: g.hands }]);
  assert.equal(table.seq, seq + 1);
  assert.equal(T.view(table, anna).final, null);
  assert.deepEqual(table.final, { pure: false, seats: table.seats.map(s => ({ name: s.name, kind: s.kind })) });
  sound(table);
  viewsHold(table);

  nothing(table, () => T.act(table, HOST, { kind: 'again', gameNo: 1, mid: 'again-1' }, sim.clock, rng));
  nothing(table, () => T.act(table, HOST, { kind: 'again', gameNo: 1, at: seq }, sim.clock, rng));
  nothing(table, () => T.act(table, HOST, { kind: 'again', gameNo: 1 }, sim.clock, rng));
  refused(table, 'NOT_HOST', () => T.act(table, anna, { kind: 'again', gameNo: 1 }, sim.clock, rng));
  refused(table, 'NOT_READY', () => T.act(table, HOST, { kind: 'again', gameNo: 2 }, sim.clock, rng));
  assert.equal(table.version, before + 1);

  // And the new game plays to its own end.
  sim.table = table;
  table.game.scores = [470, 490];
  table = playUntil(sim, phaseIs('over'));
  assert.equal(table.gameNo, 2);
  assert.equal(T.view(table, anna).final.pure, false);
  assert.equal(T.view(table, anna).last.gameId, 'friends-K7M2QX-1', 'the first game is kept until the next one is over and another begins');
  sound(table);
  viewsHold(table);
  accepted(table, () => T.act(table, HOST, { kind: 'again', gameNo: 2 }, sim.clock, rng));
  const second = T.view(table, anna).last;
  assert.equal(second.gameId, 'friends-K7M2QX-2');
  assert.equal(R.toFriendsGame(second).mode, 'bots', 'the second game had a bot in it');
  assert.equal(T.view(table, ben).last, null, 'Ben was not at the table for the second game');
  // The first game is still there for Ben, who sat through its end and has been away since.
  assert.deepEqual(T.view(table, ben).past.map(p => p.gameId), ['friends-K7M2QX-1']);
  assert.deepEqual(R.toFriendsGame(T.view(table, ben).past[0]), filedNow, 'and it files as the same record the others filed');
  assert.deepEqual(T.view(table, anna).past.map(p => p.gameId), ['friends-K7M2QX-1']);
  assert.deepEqual(T.finished(table, anna).map(p => p.gameId), ['friends-K7M2QX-2', 'friends-K7M2QX-1']);
  assert.deepEqual(T.finished(table, STRANGER), []);
  assert.deepEqual(T.finished(table, null), []);
  viewsHold(table);
});

/* ---------- The play clock ---------- */

test('the play clock counts people\'s moves and forgives a phone left on the table', () => {
  const sim = simOf(started('HbAb', 51), 51);
  let table = sim.table;
  const rng = sim.rng;
  T.runBots(table, T0 + 999999, rng, QUICK);
  assert.deepEqual([table.ms, table.lastAt], [0, T0], 'bots do not run the clock');

  const moveAt = now => {
    table = sim.table = clone(table);
    T.runBots(table, now, rng, QUICK);
    const move = humanMove(table, rng);
    assert.equal(move.action.kind === 'deal', false);
    const ms = table.ms;
    assert.equal(T.act(table, move.device, move.action, now, rng), true);
    return table.ms - ms;
  };
  assert.equal(moveAt(T0 + 4000), 4000);
  assert.equal(table.lastAt, T0 + 4000);
  assert.equal(moveAt(T0 + 4000), 0);
  assert.equal(moveAt(T0 + 4000 + 89999), 89999);
  // An hour away is ninety seconds of play.
  let at = table.lastAt + 3600000;
  assert.equal(moveAt(at), 90000);
  assert.equal(table.lastAt, at);
  // A clock that runs backwards takes nothing off.
  assert.equal(moveAt(at - 500000), 0);
  assert.equal(table.lastAt, at - 500000);
  // A move with no time at all counts as no time passing.
  at = table.lastAt;
  for (const now of [undefined, null, NaN, Infinity, '5']) {
    assert.equal(moveAt(now), 0);
    assert.equal(table.lastAt, at);
  }
  // A refused move costs nothing.
  const ms = table.ms;
  T.runBots(table, at, rng, QUICK);
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, STRANGER, { kind: 'play', seat: 0, card: 0 }, at + 50000, rng));
  assert.deepEqual([table.ms, table.lastAt], [ms, at]);
});

/* ---------- Bots ---------- */

test('bots move one at a time or all at once, and it comes to the same table', () => {
  for (const [mix, seed] of [['HbbB', 61], ['bbHb', 62], ['bHbH', 63], ['Abbb', 64]]) {
    const opts = { min: 5, max: 5 };
    const table = started(mix.replace('A', 'H'), seed);
    const whole = simOf(clone(table), seed);
    const stepped = simOf(clone(table), seed);
    let botMoves = 0;
    for (let n = 0; n < 400 && whole.table.game.phase !== 'over'; n++) {
      // All the bot moves that are due, in one go...
      const version = whole.table.version;
      const ran = T.runBots(whole.table, whole.clock, whole.rng, opts);
      assert.equal(whole.table.version, version + ran, 'one version for each bot move');
      assert.equal(T.botTurn(whole.table), -1);
      // ...and the same moves one at a time, with the table saved and loaded in between.
      let count = 0;
      while (T.botTurn(stepped.table) >= 0) {
        const plan = T.botPlan(stepped.table, stepped.rng, opts);
        assert.equal(plan.seat, T.botTurn(stepped.table));
        assert.equal(plan.phase, stepped.table.game.phase);
        assert.equal(stepped.table.seats[plan.seat].kind, 'bot');
        if (plan.job) {
          if (!plan.job.done) refused(stepped.table, 'NOT_READY', () => T.botCommit(stepped.table, plan, stepped.clock, stepped.rng));
          A.runJob(plan.job);
        }
        const stored = clone(stepped.table);
        // The plan was made on the table before it was stored; it still commits to the stored one.
        assert.equal(T.botCommit(stored, plan, stepped.clock, stepped.rng), true);
        assert.equal(stored.version, stepped.table.version + 1);
        // A plan is good for one move. Offered again, it is turned away and nothing changes.
        nothing(stored, () => T.botCommit(stored, plan, stepped.clock, stepped.rng));
        stepped.table = stored;
        sound(stored);
        count += 1;
      }
      assert.equal(count, ran);
      botMoves += ran;
      assert.deepEqual(stepped.table, whole.table);
      if (whole.table.game.phase === 'over') break;
      // Then the person whose turn it is, the same on both.
      const move = humanMove(whole.table, whole.rng);
      humanMove(stepped.table, stepped.rng);
      whole.clock = stepped.clock += 3000;
      T.act(whole.table, move.device, move.action, whole.clock, whole.rng);
      T.act(stepped.table, move.device, move.action, stepped.clock, stepped.rng);
      if (whole.table.game.handNo > 2) break;
    }
    assert.ok(botMoves > 50, `${mix}: ${botMoves} bot moves`);
    assert.deepEqual(stepped.table, whole.table);
  }
});

test('a bot sizes up its hand once and bids from that all auction; nobody is shown the sum', () => {
  const real = A.estimateJob;
  const calls = {};
  let table;
  A.estimateJob = function (hand, seat, opts) {
    const key = `${table.gameNo}/${table.game.handNo}/${seat}`;
    calls[key] = (calls[key] || 0) + 1;
    assert.deepEqual(sorted(hand), sorted(table.game.hands[seat]), 'the estimate is made from that seat\'s own cards');
    return real.call(this, hand, seat, opts);
  };
  try {
    const sim = simOf(started('Hbbb', 71), 71);
    table = sim.table;
    // The person keeps the auction going so the bots have to speak several times.
    const o = {
      bid: (g, p, opt) => (opt.canBid && opt.min <= 150 ? opt.min : opt.canPass ? null : opt.min),
      each(t) {
        table = t;
        for (const seat of Object.keys(t.est)) {
          assert.equal(t.seats[seat].kind, 'bot');
          assert.equal(Number.isInteger(t.est[seat].maxBid), true);
        }
        assert.equal(JSON.stringify(T.view(t, HOST)).includes('maxBid'), false);
      },
    };
    const bidsBySeat = {};
    let most = 0;
    let thoughtless = 0;
    while (sim.table.game.handNo < 4 || sim.table.game.phase === 'bid') {
      table = sim.table;
      if (table.game.phase === 'over') break;
      const before = table.events.length ? table.events[table.events.length - 1].i : -1;
      // While a bot is to bid and has its estimate, there is nothing to think about.
      table = sim.table = clone(table);
      const seat = T.botTurn(table);
      if (seat >= 0 && table.game.phase === 'bid' && table.est[seat]) {
        assert.equal(T.botPlan(table, sim.rng, QUICK).job, null);
        thoughtless += 1;
      }
      step(sim, o);
      o.each(sim.table);
      for (const ev of sim.table.events) {
        if (ev.i > before && ev.e === 'bid' && sim.table.seats[ev.p].kind === 'bot') {
          const key = `${sim.table.game.handNo}/${ev.p}`;
          bidsBySeat[key] = (bidsBySeat[key] || 0) + 1;
          most = Math.max(most, bidsBySeat[key]);
        }
        if (ev.i > before && ev.e === 'deal') assert.deepEqual(sim.table.est, {}, 'a new hand, a new estimate');
      }
    }
    assert.ok(Object.keys(calls).length >= 9, 'three bots over several hands');
    for (const key of Object.keys(calls)) assert.equal(calls[key], 1, `one estimate for ${key}`);
    assert.ok(most >= 2 && thoughtless > 0, 'a bot spoke more than once in one auction');
  } finally {
    A.estimateJob = real;
  }
});

test('the real bots, at full strength, play real hands through the table', () => {
  const sim = simOf(started('bHbb', 81), 81);
  let table = sim.table;
  const t0 = Date.now();
  while (!(table.game.handNo === 2 && handOver(table)) && table.game.phase !== 'over') {
    table = sim.table = clone(table);
    sim.clock += 5000;
    const ran = T.runBots(table, sim.clock, sim.rng);
    sound(table);
    if (handOver(table) && table.game.handNo === 2) break;
    if (table.game.phase === 'over') break;
    const move = humanMove(table, sim.rng);
    assert.equal(T.act(table, move.device, move.action, sim.clock, sim.rng), true);
    sound(table);
    assert.ok(ran >= 0);
  }
  viewsHold(table);
  assert.equal(table.game.log.length, 2);
  for (const entry of table.game.log) assert.equal(entry.raw[0] + entry.raw[1], 180);
  assert.ok(Date.now() - t0 < 20000);
  // Bots never bid past what the rules allow nor leave the table waiting on themselves.
  assert.equal(T.botTurn(table), -1);
});

test('a bot whose thinking fails still makes a legal move, so the table is never stuck', () => {
  const real = { estimateJob: A.estimateJob, nestJob: A.nestJob, playJob: A.playJob, chooseBid: A.chooseBid };
  const broken = () => { throw new Error('the bot fell over'); };
  const nonsense = result => () => ({ done: true, result, step() {}, finish() {} });
  const ways = [
    { estimateJob: broken, nestJob: broken, playJob: broken },
    { estimateJob: nonsense(null), nestJob: nonsense(null), playJob: nonsense(-1) },
    { estimateJob: nonsense({ maxBid: NaN }), nestJob: nonsense({ trump: 9, discards: [1, 2, 3] }), playJob: nonsense(99) },
    { estimateJob: nonsense({ maxBid: 100000, suit: 0 }), nestJob: nonsense({ trump: 0, discards: 'all' }), playJob: nonsense('7') },
  ];
  ways.forEach((way, n) => {
    Object.assign(A, way);
    try {
      const sim = simOf(started('Hbbb', 90 + n), 90 + n);
      playUntil(sim, table => table.game.handNo === 2 && handOver(table), {
        // The person never bids, so a bot has to carry every hand: bid, nest and all.
        bid: (g, p, opt) => (opt.canPass ? null : opt.min),
        each: sound,
      });
      assert.equal(sim.table.game.log.length, 2);
      // The deal moves on each hand, so in one of the two a bot was the last one in and had to take it.
      assert.ok(sim.table.game.log.some(entry => entry.bidder !== 0));
      // And all at once, the way a server runs them.
      const table = started('bbbH', 95 + n);
      const rng = A.mulberry32(n);
      let ran = T.runBots(table, T0, rng);
      while (ran < 3) {
        // The person is to speak, and passes; if all three bots already have, there were three moves.
        assert.deepEqual([table.game.phase, T.actor(table)], ['bid', 3]);
        assert.equal(table.game.mustBid, false);
        T.act(table, HOST, { kind: 'bid', seat: 3, amount: null }, T0, rng);
        ran += T.runBots(table, T0, rng);
      }
      sound(table);
      assert.equal(T.botTurn(table), -1);
    } finally {
      Object.assign(A, real);
    }
  });
});

test('a bot move that goes wrong part-way is undone before the plain one is made', () => {
  /* The engine buries the bot's five cards and then falls over. The plain
     move must start from the table as it was, not from one where trump is
     already named: it once went on to lead a card from there, and the hand's
     events (nest, then a card, with no trump between) fitted no table at all. */
  const real = E.applyNest;
  const sim = simOf(started('Hbbb', 91), 91);
  const table = playUntil(sim, t => t.game.phase === 'nest' && T.botTurn(t) >= 0, { bid: (g, p, opt) => (opt.canPass ? null : opt.min) });
  const seat = T.botTurn(table);
  const plan = T.botPlan(table, sim.rng, QUICK);
  A.runJob(plan.job);
  let calls = 0;
  try {
    // It fails every time: the bot cannot move, and the table is exactly as it was.
    E.applyNest = function (...args) {
      calls += 1;
      real.apply(this, args);
      throw new Error('fell over after burying');
    };
    const stuck = clone(table);
    const before = JSON.stringify(stuck);
    assert.throws(() => T.botCommit(stuck, plan, sim.clock, sim.rng), /fell over/);
    assert.equal(JSON.stringify(stuck), before);
    assert.equal(calls, 2, 'the bot\'s own choice, then the plain one');
    // It fails once: the plain move is made from where the bot stood.
    calls = 0;
    E.applyNest = function (...args) {
      calls += 1;
      real.apply(this, args);
      if (calls === 1) throw new Error('fell over after burying');
    };
    accepted(table, () => T.botCommit(table, plan, sim.clock, sim.rng));
  } finally {
    E.applyNest = real;
  }
  assert.equal(calls, 2);
  assert.deepEqual(table.events.slice(-2).map(ev => [ev.e, ev.p]), [['nest', seat], ['trump', seat]]);
  assert.deepEqual([table.game.phase, table.game.turn, table.game.trick.length, table.game.hands[seat].length], ['play', seat, 0, 13]);
  sound(table);
  viewsHold(table);
  sim.table = table;
  playUntil(sim, handOver, { each: t => sound(t, false) });
  assert.equal(sim.table.events.filter(ev => ev.e === 'trump' && ev.i >= sim.table.events.filter(d => d.e === 'deal').pop().i).length, 1);
});

test('dice that roll outside 0 to 1 deal no cards, and a bot gets by without them', () => {
  const good = A.mulberry32(7);
  for (const roll of [1, 1.5, -0.25, NaN, Infinity, undefined, null, 'six']) {
    const bad = () => roll;
    // Not a refusal of anyone's request: the authority's own dice are broken, and nothing is kept.
    const lobby = make('HABC');
    const before = JSON.stringify(lobby);
    assert.throws(() => T.start(lobby, HOST, T0, bad), err => !(err instanceof T.TableError) && /dice/.test(err.message), String(roll));
    assert.equal(JSON.stringify(lobby), before);
    accepted(lobby, () => T.start(lobby, HOST, T0, good));
  }
  const bad = () => 1;
  const sim = simOf(started('HABb', 61), 61);
  const scored = playUntil(sim, phaseIs('scored'));
  const kept = JSON.stringify(scored);
  assert.throws(() => T.act(scored, HOST, { kind: 'deal', handNo: scored.game.handNo }, T0, bad), /dice/);
  assert.equal(JSON.stringify(scored), kept);
  accepted(scored, () => T.act(scored, HOST, { kind: 'deal', handNo: scored.game.handNo }, T0, good));
  sound(scored);
  // A bot thinks with the dice. Without them it still makes a legal move.
  const bots = started('Hbbb', 62);
  if (T.botTurn(bots) < 0) T.act(bots, HOST, { kind: 'bid', seat: T.actor(bots), amount: null }, T0, good);
  const seq = bots.seq;
  assert.ok(T.runBots(bots, T0, bad, QUICK) >= 1);
  assert.ok(bots.seq > seq);
  sound(bots);
});

test('bot plans are checked before they are used', () => {
  const table = started('Hbbb', 101);
  const rng = A.mulberry32(101);
  if (T.botTurn(table) < 0) {
    const move = humanMove(table, rng, { bid: () => null });
    T.act(table, move.device, move.action, T0, rng);
  }
  const seat = T.botTurn(table);
  assert.ok(seat >= 1);
  for (const plan of [null, undefined, 7, 'plan']) refused(table, 'BAD_REQUEST', () => T.botCommit(table, plan, T0, rng));
  const plan = T.botPlan(table, rng, QUICK);
  assert.deepEqual(Object.keys(plan).sort(), ['at', 'job', 'phase', 'seat']);
  assert.equal(plan.job.done, false);
  refused(table, 'NOT_READY', () => T.botCommit(table, plan, T0, rng));
  A.runJob(plan.job);
  // A plan for another seat, another phase or an older table is not this bot's move.
  nothing(table, () => T.botCommit(table, Object.assign({}, plan, { seat: (seat + 1) % 4 }), T0, rng));
  nothing(table, () => T.botCommit(table, Object.assign({}, plan, { phase: 'play' }), T0, rng));
  nothing(table, () => T.botCommit(table, Object.assign({}, plan, { at: table.seq - 1 }), T0, rng));
  // The host gives the seat to a person while the bot was thinking: the bot's move is dropped.
  const taken = clone(table);
  T.setSeat(taken, HOST, seat, { kind: 'here', name: 'Rae' }, T0);
  nothing(taken, () => T.botCommit(taken, plan, T0, rng));
  assert.equal(T.botTurn(taken), -1);
  assert.equal(T.botPlan(taken, rng), null);
  assert.equal(T.runBots(taken, T0, rng), 0);
  // A plan of just seat, phase and job, as the contract describes one, is enough.
  const bare = { seat: plan.seat, phase: plan.phase, job: plan.job };
  accepted(table, () => T.botCommit(table, bare, T0 + 77777, rng));
  assert.deepEqual([table.ms, table.lastAt], [0, T0], 'a bot does not run the clock');
  assert.equal(table.events[table.events.length - 1].p, seat);
  assert.ok(table.est[seat]);
  assert.equal(JSON.stringify(T.view(table, HOST)).includes('est'), false);
});

/* ---------- Who counts as having played ---------- */

test('a game counts for statistics only if four people played all of it', () => {
  const [anna, ben, cleo] = [DEVICES.A, DEVICES.B, DEVICES.C];
  const rng = A.mulberry32(111);

  // In the lobby the flag follows the seats.
  const lobby = make('HAB?');
  assert.equal(lobby.pure, true);
  T.setSeat(lobby, HOST, 3, { kind: 'bot' }, T0);
  assert.equal(lobby.pure, false);
  T.setSeat(lobby, HOST, 3, { kind: 'here', name: 'Sol' }, T0);
  assert.equal(lobby.pure, true);
  T.start(lobby, HOST, T0, rng);
  assert.equal(lobby.pure, true);
  assert.equal(started('HABb', 1).pure, false);

  // A bot sits in for one move in the middle of a four-person game.
  const sim = simOf(started('HABC', 112), 112);
  let table = playUntil(sim, phaseIs('play'));
  for (let n = 0; n < 6; n++) step(sim);
  table = sim.table;
  assert.equal(table.pure, true);
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'bot' }, sim.clock));
  assert.equal(table.pure, false, 'the moment a bot sits down');
  assert.equal(T.view(table, anna).pure, false);
  assert.equal(T.view(table, ben).member, false, 'Ben has lost his seat');
  refused(table, 'NOT_YOUR_TURN', () => T.act(table, ben, { kind: 'play', seat: 2, card: table.game.hands[2][0] }, sim.clock, sim.rng));
  // The table does not move the bot by itself; whoever keeps the table runs the bots next.
  const version = table.version;
  if (T.actor(table) === 2) {
    assert.equal(T.botTurn(table), 2);
    assert.ok(T.runBots(table, sim.clock, sim.rng, QUICK) >= 1);
    assert.ok(table.version > version);
  }
  // Ben comes back. It is four people again, but it is not a four-person game any more.
  accepted(table, () => T.setSeat(table, HOST, 2, { kind: 'open' }, sim.clock));
  accepted(table, () => T.join(table, ben, 2, 'Rae', sim.clock));
  assert.equal(table.seats.every(s => s.kind === 'human' && s.owner), true);
  assert.equal(table.pure, false);
  sim.table = table;
  table.game.scores = [460, 480];
  table = playUntil(sim, phaseIs('over'), { each: t => assert.equal(t.pure, false) });
  assert.deepEqual(T.view(table, cleo).final, { pure: false, seats: NAMES.map(name => ({ name, kind: 'human' })) });

  // The rematch is four people from the first card, so it counts.
  accepted(table, () => T.act(table, HOST, { kind: 'again', gameNo: 1 }, sim.clock, sim.rng));
  assert.equal(table.pure, true);
  sim.table = table;
  table.game.scores = [460, 480];
  table = playUntil(sim, phaseIs('over'), { each: t => assert.equal(t.pure, true) });
  assert.equal(T.view(table, HOST).final.pure, true);
  viewsHold(table);
});

test('substitutions follow the game through filing and rematches, but an original player can reconnect', () => {
  const sim = simOf(started('HABC', 131, { scores: [495, 490] }), 131);
  const table = sim.table;
  T.leave(table, DEVICES.A);
  T.join(table, DEVICES.A, 1, 'Quinn');
  assert.equal(T.view(table, HOST).substituted, false);
  T.leave(table, DEVICES.A);
  T.join(table, STRANGER, 1, 'Quinn');
  assert.equal(T.view(table, HOST).substituted, true, 'new phone taking the same player name');
  T.leave(table, STRANGER);
  T.join(table, DEVICES.A, 1, 'Quinn');
  const finished = playUntil(sim, phaseIs('over'));
  const record = R.toFriendsGame(T.view(finished, HOST));
  assert.equal(record.mode, 'substitutions');
  assert.deepEqual(R.toFriendsGame(T.finished(finished, DEVICES.A)[0]), record);
  T.act(finished, HOST, { kind: 'again', gameNo: 1 }, sim.clock, sim.rng);
  const rematch = T.view(finished, HOST);
  assert.equal(rematch.substituted, false);
  assert.deepEqual(R.toFriendsGame(rematch.last), record);
  const shared = started('HHHH', 17);
  T.setSeat(shared, HOST, 2, { kind: 'here', name: 'Alex' });
  assert.equal(T.view(shared, HOST).substituted, true, 'different name on the shared phone');
});

test('a seat given up in the middle of a hand can be taken by another phone, which then holds its cards', () => {
  const [anna, ben, cleo] = [DEVICES.A, DEVICES.B, DEVICES.C];
  const sim = simOf(started('HAAB', 121), 121);
  let table = playUntil(sim, phaseIs('play'));
  for (let n = 0; n < 9; n++) step(sim);
  table = sim.table;
  const g = table.game;
  const dealt = table.events.find(ev => ev.e === 'deal').hands;
  const handsIn = view => view.events.filter(ev => ev.e === 'deal').pop().hands;
  assert.deepEqual(handsIn(T.view(table, anna)), { 1: dealt[1], 2: dealt[2] });
  assert.equal(table.moves[anna] != null, true);

  // Anna's phone dies and she leaves: both her seats wait, and the game waits with them.
  const version = table.version;
  accepted(table, () => T.leave(table, anna, sim.clock));
  assert.equal(table.version, version + 1);
  assert.deepEqual(table.seats.map(s => s.owner), [HOST, null, null, ben]);
  assert.equal(table.pure, true, 'an empty chair is not a bot');
  assert.equal(anna in table.moves, false);
  const gone = T.view(table, anna);
  assert.equal(gone.member, false);
  assert.deepEqual(gone.events, []);
  assert.equal(gone.phase, 'play');
  assert.deepEqual(gone.seats.map(s => s.open), [false, true, true, false]);
  sound(table);
  viewsHold(table);
  for (const seat of [1, 2]) {
    refused(table, 'NOT_YOUR_TURN', () => T.act(table, anna, { kind: 'play', seat, card: g.hands[seat][0] }, sim.clock, sim.rng));
    refused(table, 'NOT_YOUR_TURN', () => T.act(table, HOST, { kind: 'play', seat, card: g.hands[seat][0] }, sim.clock, sim.rng));
  }
  assert.equal(T.botTurn(table), -1);
  assert.equal(T.runBots(table, sim.clock, sim.rng, QUICK), 0);

  // Cleo sits down in one of them from her own phone. She is shown that seat's cards and no others.
  const before = T.view(table, cleo);
  assert.equal(before.member, false);
  accepted(table, () => T.join(table, cleo, 1, 'Cleo', sim.clock));
  const after = T.view(table, cleo);
  assert.equal(after.substituted, true);
  assert.equal(after.member, true);
  assert.deepEqual(after.seats.map(s => s.mine), [false, true, false, false]);
  assert.deepEqual(handsIn(after), { 1: dealt[1] });
  assert.equal(after.events.length, table.events.length);
  // What she holds now is what was dealt less what that seat has played.
  const played = after.events.filter(ev => ev.e === 'play' && ev.p === 1).map(ev => ev.c);
  const buried = after.events.filter(ev => ev.e === 'trump' && ev.p === 1).map(ev => ev.buried)[0] || [];
  const picked = after.events.filter(ev => ev.e === 'nest' && ev.p === 1).map(ev => ev.cards)[0] || [];
  assert.deepEqual(sorted(dealt[1].concat(picked).filter(c => !played.includes(c) && !buried.includes(c))), sorted(g.hands[1]));
  assert.equal(g.bidder === 1, picked.length === 5);
  viewsHold(table);

  // The host takes the other seat on the host's phone, and the hand is played out.
  refused(table, 'NAME_TAKEN', () => T.join(table, HOST, 2, 'cleo', sim.clock));
  accepted(table, () => T.join(table, HOST, 2, 'Rae', sim.clock));
  assert.deepEqual(handsIn(T.view(table, HOST)), { 0: dealt[0], 2: dealt[2] });
  assert.deepEqual(handsIn(T.view(table, ben)), { 3: dealt[3] });
  assert.equal(table.pure, true);
  sim.table = table;
  table.game.scores[g.bidder & 1] = 600;
  table = playUntil(sim, handOver, { each: sound });
  assert.equal(table.pure, true);
  viewsHold(table);
  if (table.game.phase === 'over') {
    assert.deepEqual(T.view(table, ben).final, { pure: true, seats: ['Pat', 'Cleo', 'Rae', 'Sol'].map(name => ({ name, kind: 'human' })) });
  }
});

test('a game stuck on one seat for three minutes can be handed to a bot by anyone at the table, even with the host gone', () => {
  const [anna, ben, cleo] = [DEVICES.A, DEVICES.B, DEVICES.C];
  assert.equal(T.STUCK_MS, 3 * 60000);
  const sim = simOf(started('HABC', 77), 77);
  // The host's phone dies with the game waiting on the host.
  let table = playUntil(sim, t => t.game.phase === 'play' && T.actor(t) === 0);
  const at = sim.clock;
  assert.equal(table.changedAt, at, 'the table knows when it last changed');
  const later = at + T.STUCK_MS;

  // Too soon, or with no time at all, or a clock that runs backwards: the seat is left alone.
  for (const now of [at, later - 1, at - 1000, undefined, null, NaN, '9e99']) {
    refused(table, 'NOT_READY', () => T.setSeat(table, anna, 0, { kind: 'bot' }, now), /few more minutes/);
  }
  // Someone with no seat here never may, however long the wait.
  refused(table, 'NOT_HOST', () => T.setSeat(table, STRANGER, 0, { kind: 'bot' }, later + 3600000));
  refused(table, 'NOT_HOST', () => T.setSeat(table, null, 0, { kind: 'bot' }, later));
  // Only a bot, and only for the seat the game is waiting on.
  for (const change of [{ kind: 'open' }, { kind: 'here', name: 'Anna' }, null, 'bot', {}]) {
    refused(table, 'NOT_HOST', () => T.setSeat(table, anna, 0, change, later));
  }
  for (const seat of [2, 3, 1, -1, 4, '0', null]) refused(table, 'NOT_HOST', () => T.setSeat(table, anna, seat, { kind: 'bot' }, later));

  // Any change at the table starts the wait again.
  const stirred = clone(table);
  accepted(stirred, () => T.leave(stirred, cleo, at + 60000));
  refused(stirred, 'NOT_READY', () => T.setSeat(stirred, anna, 0, { kind: 'bot' }, later));
  accepted(stirred, () => T.setSeat(stirred, anna, 0, { kind: 'bot' }, at + 60000 + T.STUCK_MS));

  // Three minutes on, Anna gives the host's seat to a bot. It is a bot like any other.
  accepted(table, () => T.setSeat(table, anna, 0, { kind: 'bot' }, later));
  assert.deepEqual(table.seats[0], { name: 'Robin', kind: 'bot', owner: null });
  assert.equal(table.changedAt, later);
  assert.equal(table.pure, false);
  assert.deepEqual(table.final.seats[0], { name: 'Robin', kind: 'bot' });
  assert.equal(table.host, HOST, 'the host is still the host');
  // Ben asked at the same moment: the seat already has its bot, and that is not an error.
  nothing(table, () => T.setSeat(table, ben, 0, { kind: 'bot' }, later));
  assert.equal(T.botTurn(table), 0);
  assert.ok(T.runBots(table, later, sim.rng, QUICK) >= 1);
  sound(table);
  viewsHold(table);

  // The host comes back and takes the seat back from the bot.
  accepted(table, () => T.setSeat(table, HOST, 0, { kind: 'here', name: 'Pat' }, later + 5000));
  assert.deepEqual(table.seats[0], { name: 'Pat', kind: 'human', owner: HOST });
  sim.clock = later + 5000;

  // Nobody may hand their own seat to a bot this way: when it is their turn, they play.
  table = playUntil(sim, t => T.actor(t) === 1);
  refused(table, 'NOT_HOST', () => T.setSeat(table, anna, 1, { kind: 'bot' }, sim.clock + T.STUCK_MS));

  // A seat given up in the middle of a hand is stuck the same way, and gets a bot the same way.
  accepted(table, () => T.leave(table, cleo, sim.clock));
  table = playUntil(sim, t => T.actor(t) === 3);
  const open = sim.clock;
  assert.equal(table.seats[3].owner, null);
  refused(table, 'NOT_READY', () => T.setSeat(table, ben, 3, { kind: 'bot' }, open + T.STUCK_MS - 1));
  accepted(table, () => T.setSeat(table, ben, 3, { kind: 'bot' }, open + T.STUCK_MS));
  assert.equal(table.seats[3].kind, 'bot');
  T.runBots(table, open + T.STUCK_MS, sim.rng, QUICK);
  sound(table);
  viewsHold(table);

  // Between hands, before the first deal and after the last, the seats are the host's alone.
  table = playUntil(sim, handOver);
  for (const seat of [0, 1, 2]) refused(table, 'NOT_HOST', () => T.setSeat(table, anna, seat, { kind: 'bot' }, sim.clock + 3600000));
  nothing(table, () => T.setSeat(table, anna, 3, { kind: 'bot' }, sim.clock + 3600000));
});

test('the names a game is filed under are those of the people who played it, whoever has left since', () => {
  const [anna, ben, cleo] = [DEVICES.A, DEVICES.B, DEVICES.C];
  // Everybody bids low and passes, so whoever takes it makes it and the game ends on this hand.
  const o = { bid: (g, p, opt) => (g.highBidder < 0 ? 5 : opt.canPass ? null : opt.min) };
  let sim;
  let table;
  let final;
  let left = 0;
  for (let seed = 131; seed < 139; seed++) {
    sim = simOf(started('HABC', seed, { scores: [495, 490] }), seed);
    table = playUntil(sim, t => t.game.tricks.length === 12 && t.game.trick.length === 1, o);
    /* The last trick is on the table. The seat that has just played its last
       card empties: its player walks away, or the host frees the seat. */
    const leaver = table.game.trick[0].p;
    const device = table.seats[leaver].owner;
    const name = table.seats[leaver].name;
    if (device !== HOST && seed % 2) accepted(table, () => T.leave(table, device, sim.clock));
    else accepted(table, () => T.setSeat(table, HOST, leaver, { kind: 'open' }, sim.clock));
    if (device !== HOST) left += 1;
    assert.deepEqual(table.seats[leaver], { name: '', kind: 'human', owner: null });
    table = playUntil(sim, handOver, o);
    assert.equal(table.game.phase, 'over');
    assert.equal(table.seats[leaver].name, '', 'the seat is still empty when the game ends');
    final = T.view(table, table.seats.find(s => s.owner).owner).final;
    assert.equal(final.pure, true);
    assert.deepEqual(final.seats, NAMES.map(n => ({ name: n, kind: 'human' })));
    assert.equal(final.seats[leaver].name, name);
    if (device === HOST) T.join(table, HOST, leaver, name, sim.clock);
  }
  assert.ok(left >= 2);

  // Afterwards the seats change as they like; the record of who played does not.
  for (const d of [anna, ben, cleo]) T.leave(table, d, sim.clock);
  T.setSeat(table, HOST, 1, { kind: 'bot' }, sim.clock);
  T.setSeat(table, HOST, 2, { kind: 'here', name: 'Someone New' }, sim.clock);
  assert.deepEqual(T.view(table, HOST).final, final);
  assert.equal(T.view(table, HOST).pure, true);
  viewsHold(table);

  // A person who takes over a seat part-way is the one on the sheet at the end; a bot likewise.
  const swap = simOf(started('HABC', 132), 132);
  let t2 = playUntil(swap, phaseIs('play'));
  T.leave(t2, cleo, swap.clock);
  T.join(t2, anna, 3, 'Dee', swap.clock);
  T.setSeat(t2, HOST, 2, { kind: 'bot', name: 'Hal' }, swap.clock);
  t2.game.scores = [700, 700];
  t2 = playUntil(swap, phaseIs('over'));
  assert.deepEqual(T.view(t2, anna).final, {
    pure: false,
    seats: [{ name: 'Pat', kind: 'human' }, { name: 'Quinn', kind: 'human' }, { name: 'Hal', kind: 'bot' }, { name: 'Dee', kind: 'human' }],
  });
});

test('a name stays with the seat it last played in until the game is over, so no game is filed with one name twice', () => {
  const o = { bid: (g, p, opt) => (g.highBidder < 0 ? 5 : opt.canPass ? null : opt.min) };
  const sim = simOf(started('HABC', 131, { scores: [495, 490] }), 131);
  // The last trick: one seat has played its last card, the next still holds one.
  const table = playUntil(sim, t => t.game.tricks.length === 12 && t.game.trick.length === 1, o);
  const gone = table.game.trick[0].p;
  const next = T.actor(table);
  const name = table.seats[gone].name;
  // Both seats empty: one player has walked away with nothing left to do, the other dropped out.
  for (const seat of [gone, next]) accepted(table, () => T.setSeat(table, HOST, seat, { kind: 'open' }, sim.clock));
  // The first player's name is free at their own seat, and nowhere else while the game lasts.
  for (const other of [0, 1, 2, 3].filter(seat => seat !== gone)) {
    if (table.seats[other].owner === null) {
      refused(table, 'NAME_TAKEN', () => T.join(table, STRANGER, other, name.toUpperCase(), sim.clock));
      refused(table, 'NAME_TAKEN', () => T.setSeat(table, HOST, other, { kind: 'here', name: ' ' + name }, sim.clock));
    }
    refused(table, 'NAME_TAKEN', () => T.setSeat(table, HOST, other, { kind: 'bot', name }, sim.clock));
  }
  const back = clone(table);
  accepted(back, () => T.join(back, STRANGER, gone, name, sim.clock));
  // Someone new plays the last card. Four different names are filed.
  accepted(table, () => T.join(table, STRANGER, next, 'Newcomer', sim.clock));
  sim.table = table;
  const over = playUntil(sim, handOver, o);
  assert.equal(over.game.phase, 'over');
  assert.equal(over.seats[gone].name, '');
  const final = T.view(over, HOST).final;
  assert.equal(final.seats[gone].name, name);
  assert.equal(final.seats[next].name, 'Newcomer');
  assert.equal(new Set(final.seats.map(s => s.name.toLowerCase())).size, 4);
  // Once the game is over the sheet is closed and the name is anyone's again.
  accepted(over, () => T.join(over, DEVICES.A, gone, 'Tam', sim.clock));
  accepted(over, () => T.setSeat(over, HOST, gone, { kind: 'open' }, sim.clock));
  accepted(over, () => T.setSeat(over, HOST, next, { kind: 'here', name }, sim.clock));
  assert.deepEqual(T.view(over, HOST).final, final);

  // A bot's usual name steps aside for a name on the sheet, as it does for one at the table.
  const lobby = make('HABC');
  accepted(lobby, () => T.join(lobby, DEVICES.A, 1, 'Remy', T0));
  accepted(lobby, () => T.start(lobby, HOST, T0, A.mulberry32(3)));
  accepted(lobby, () => T.leave(lobby, DEVICES.A, T0));
  accepted(lobby, () => T.setSeat(lobby, HOST, 3, { kind: 'bot' }, T0));
  assert.equal(lobby.seats[3].name, 'Robin');
  // In the lobby nobody has played yet, and a name that left is simply free.
  const early = make('HABC');
  accepted(early, () => T.leave(early, DEVICES.A, T0));
  accepted(early, () => T.join(early, STRANGER, 1, NAMES[1], T0));
});

test('a phone id that an object cannot keep as a key is not a phone at all', () => {
  /* table.moves is keyed by phone. A phone called __proto__ once took a seat
     and played, but its last move could not be written down, so a move sent
     twice was refused the second time instead of being recognised. */
  const seats = NAMES.map(name => ({ kind: 'here', name }));
  assert.throws(() => T.create({ id: 'K7M2QX', host: '__proto__', seats }), err => err instanceof T.TableError && err.code === 'BAD_REQUEST');
  const lobby = make('H???');
  refused(lobby, 'BAD_REQUEST', () => T.join(lobby, '__proto__', 1, 'Quinn', T0));
  refused(lobby, 'BAD_REQUEST', () => T.leave(lobby, '__proto__', T0));
  refused(lobby, 'BAD_REQUEST', () => T.act(lobby, '__proto__', { kind: 'deal', handNo: 0 }, T0));
  refused(lobby, 'NOT_HOST', () => T.start(lobby, '__proto__', T0));
  assert.equal(T.view(lobby, '__proto__').member, false);
  // Ids that only look odd are phones like any other, and their retries are remembered.
  for (const odd of ['constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    const t = make('H???');
    T.join(t, odd, 1, 'Quinn', T0);
    T.join(t, DEVICES.B, 2, 'Rae', T0);
    T.join(t, DEVICES.C, 3, 'Sol', T0);
    T.start(t, HOST, T0, A.mulberry32(5));
    const sim = simOf(t, 5);
    playUntil(sim, x => T.actor(x) === 1);
    const action = Object.assign({ mid: 'sent-twice' }, humanMove(sim.table, sim.rng).action);
    accepted(sim.table, () => T.act(sim.table, odd, action, T0, sim.rng));
    nothing(sim.table, () => T.act(sim.table, odd, action, T0, sim.rng));
    assert.equal(clone(sim.table).moves[odd], 'sent-twice');
    sound(sim.table);
  }
  assert.equal({}.polluted, undefined);
});

test('seats may change hands at any point of any game and the table stays whole', () => {
  const pool = [DEVICES.A, DEVICES.B, DEVICES.C];
  for (let seed = 200; seed < 216; seed++) {
    const sim = simOf(started('HABC', seed, { mustWinByBid: seed % 2 === 0, scores: seed % 4 === 0 ? [0, 0] : [250, 300] }), seed);
    const rng = A.mulberry32(seed * 7);
    let everBot = false;
    let renames = 0;
    try {
      while (sim.table.game.phase !== 'over') {
        assert.ok(sim.steps < 20000);
        let table = sim.table = clone(sim.table);
        const roll = rng();
        if (roll < 0.05) {
          // Somebody's seat changes: a guest leaves, the host seats a bot or a person, or frees the seat.
          const seat = Math.floor(rng() * 4);
          const version = table.version;
          const kinds = ['open', 'bot', 'here'];
          let changed;
          if (rng() < 0.4) {
            changed = T.leave(table, pick(pool, rng), sim.clock);
          } else {
            const kind = pick(kinds, rng);
            renames += 1;
            try {
              changed = T.setSeat(table, HOST, seat, kind === 'here' ? { kind, name: 'P' + renames } : { kind }, sim.clock);
            } catch (err) {
              // The only refusal possible here is the one that keeps a person at the table.
              assert.equal(err.code, 'BAD_REQUEST');
              assert.equal(table.seats.filter(s => s.kind === 'human').length, 1);
              changed = false;
            }
          }
          assert.equal(table.version, version + (changed ? 1 : 0));
        }
        // Empty seats are taken again, by whoever comes along.
        table.seats.forEach((s, i) => {
          if (s.kind === 'human' && s.owner === null && rng() < 0.5) {
            renames += 1;
            accepted(table, () => T.join(table, pick(pool.concat([HOST]), rng), i, 'J' + renames, sim.clock));
          }
        });
        if (table.seats.some(s => s.kind === 'bot') && table.game.phase !== 'over') everBot = true;
        assert.equal(table.pure, !everBot);
        sound(table, false);
        if (rng() < 0.03) viewsHold(table);
        const waiting = T.actor(table) >= 0 && table.seats[T.actor(table)].owner === null && table.seats[T.actor(table)].kind === 'human';
        const nobody = table.game.phase === 'scored' && !table.seats.some(s => s.kind === 'human' && s.owner);
        if (waiting || nobody) continue; // the game waits for the empty seat
        step(sim);
        sound(sim.table, sim.steps % 50 === 0);
      }
    } catch (err) {
      err.message = `seed ${seed}, move ${sim.steps}: ${err.message}`;
      throw err;
    }
    const table = sim.table;
    assert.equal(table.pure, !everBot);
    const final = T.view(table, HOST).final;
    assert.equal(final.pure, !everBot);
    assert.ok(final.seats.every(s => s.name.length > 0));
    assert.equal(Object.keys(table.moves).every(d => d === HOST || table.seats.some(s => s.owner === d)), true, 'no moves are kept for phones that have gone');
    viewsHold(table);
  }
});

test('nothing a phone can send leaves the table broken or half-changed', () => {
  const rng = A.mulberry32(777);
  const devices = Object.values(DEVICES).concat([STRANGER, '', null, undefined, 0, '__proto__', 'constructor']);
  const junk = [undefined, null, true, -1, 0, 1, 2, 3, 4, 5, 13, 56, 57, 60, 100, 180, 185, 2.5, NaN, Infinity, -Infinity, 1e21, '', '0', '50', 'pass', [], [0], {}, { length: 5 }, '__proto__'];
  const any = () => pick(junk, rng);
  const kinds = ['bid', 'nest', 'play', 'deal', 'again', 'start', 'leave', '', 'toString', '__proto__', 7, null];
  const cards = g => (rng() < 0.5 ? pick(g.hands, rng).slice(0, 5) : [any(), any(), any(), any(), any()]);
  let refusals = 0;
  let landed = 0;
  const codes = {};
  for (let seed = 0; seed < 4; seed++) {
    const sim = simOf(started(['HABC', 'HAbB', 'bHAA', 'AHCB'][seed], 700 + seed, { scores: [300, 300] }), 700 + seed);
    while (sim.table.game.phase !== 'over' && sim.steps < 400) {
      const table = sim.table;
      const g = table.game;
      for (let n = 0; n < 8; n++) {
        const actor = T.actor(table);
        // Often enough it is the right phone asking, so the attempt gets as far as the rules.
        const device = actor >= 0 && rng() < 0.4 ? table.seats[actor].owner : pick(devices, rng);
        const seat = rng() < 0.6 ? actor : any();
        const action = rng() < 0.03 ? any() : {
          kind: rng() < 0.5 ? g.phase : pick(kinds, rng),
          seat,
          amount: rng() < 0.4 ? pick([null, 5, 50, 100, g.high + 5, g.high, 180], rng) : any(),
          trump: rng() < 0.5 ? Math.floor(rng() * 4) : any(),
          discards: rng() < 0.7 ? cards(g) : any(),
          card: rng() < 0.6 && actor >= 0 ? pick(g.hands[actor].concat([0]), rng) : any(),
          handNo: rng() < 0.5 ? g.handNo : any(),
          gameNo: rng() < 0.5 ? table.gameNo : any(),
        };
        if (action && typeof action === 'object' && rng() < 0.2) action.at = rng() < 0.5 ? table.seq : any();
        if (action && typeof action === 'object' && rng() < 0.2) action.mid = rng() < 0.5 ? 'm' + n : any();
        const before = JSON.stringify(table);
        const version = table.version;
        let changed;
        try {
          const roll = rng();
          if (roll < 0.8) changed = T.act(table, device, action, rng() < 0.9 ? sim.clock : any(), sim.rng);
          else if (roll < 0.86) changed = T.join(table, device, any(), any(), sim.clock);
          else if (roll < 0.92) changed = T.setSeat(table, rng() < 0.5 ? device : HOST, any(), rng() < 0.5 ? { kind: any(), name: any() } : any(), sim.clock);
          else if (roll < 0.96) changed = T.start(table, device, any(), sim.rng);
          else changed = T.botCommit(table, rng() < 0.5 ? { seat: any(), phase: any(), job: any() } : any(), sim.clock, sim.rng);
        } catch (err) {
          assert.ok(err instanceof T.TableError, `only ever a TableError, not ${err && err.stack}`);
          assert.equal(JSON.stringify(table), before, `${err.code} changed the table`);
          codes[err.code] = (codes[err.code] || 0) + 1;
          refusals += 1;
          continue;
        }
        assert.equal(typeof changed, 'boolean');
        if (changed) {
          // Luck or persistence found a legal move. Then it is a move like any other.
          landed += 1;
          assert.equal(table.version, version + 1);
          sound(table);
        } else {
          assert.equal(JSON.stringify(table), before);
        }
      }
      viewsHold(sim.table);
      if (sim.table.game.phase !== 'over') step(sim);
    }
  }
  assert.ok(refusals > 2500 && landed > 50, `${refusals} refusals, ${landed} moves landed`);
  for (const code of ['BAD_REQUEST', 'NOT_YOUR_TURN', 'ILLEGAL', 'STALE', 'NOT_READY', 'NOT_HOST', 'NOT_SEATED', 'SEAT_TAKEN']) assert.ok(codes[code] > 0, `${code} was seen`);
});

/* ---------- Views ---------- */

test('a view is a copy: nothing done to it reaches the table', () => {
  const sim = simOf(started('HAbB', 141), 141);
  let table = playUntil(sim, phaseIs('scored'));
  step(sim);
  table = playUntil(sim, phaseIs('play'));
  for (let n = 0; n < 5; n++) step(sim);
  table = sim.table;
  const before = JSON.stringify(table);
  const wreck = x => {
    if (Array.isArray(x)) {
      x.forEach(wreck);
      x.push('junk');
      x.reverse();
    } else if (x && typeof x === 'object') {
      for (const k of Object.keys(x)) {
        wreck(x[k]);
        if (typeof x[k] !== 'object' || x[k] === null) x[k] = 'junk';
      }
      x.extra = 1;
    }
  };
  for (const device of [HOST, DEVICES.A, DEVICES.B, STRANGER]) {
    const fresh = JSON.stringify(T.view(table, device));
    wreck(T.view(table, device));
    assert.equal(JSON.stringify(table), before);
    assert.equal(JSON.stringify(T.view(table, device)), fresh);
  }
  // Two views share nothing with each other either.
  const a = T.view(table, HOST);
  const b = T.view(table, HOST);
  assert.notEqual(a.seats, b.seats);
  assert.notEqual(a.log, b.log);
  assert.notEqual(a.events[0].hands, b.events[0].hands);
  assert.notEqual(a.scores, table.game.scores);
});

test('someone who only knows the code sees the table but not a single card', () => {
  const sim = simOf(started('HAbB', 151), 151);
  const table = playUntil(sim, t => t.game.phase === 'play' && t.game.tricks.length === 3);
  const v = T.view(table, STRANGER);
  assert.equal(v.member, false);
  assert.equal(v.host, false);
  assert.deepEqual(v.events, []);
  assert.equal(v.from, v.seq);
  assert.equal(v.phase, 'play');
  assert.deepEqual(v.seats.map(s => [s.name, s.kind, s.open, s.mine, s.host]), [
    ['Pat', 'human', false, false, true], ['Quinn', 'human', false, false, false], ['Juno', 'bot', false, false, false], ['Sol', 'human', false, false, false],
  ]);
  assert.equal(JSON.stringify(v).includes('hands'), false);
  // The host with no seat of their own still runs the table, and is shown nobody's hand either: only what
  // lies face up for the whole table, the nest once it is turned up and the cards played.
  const hostless = clone(table);
  T.setSeat(hostless, HOST, 0, { kind: 'open' }, sim.clock);
  const hv = T.view(hostless, HOST);
  assert.deepEqual([hv.member, hv.host], [true, true]);
  assert.equal(hv.events.length, hostless.events.length);
  assert.deepEqual(hv.events[0].hands, {});
  assert.equal(hv.events.some(ev => 'buried' in ev && ev.e === 'trump'), false);
  const nests = hv.events.filter(ev => ev.e === 'nest');
  assert.ok(nests.length > 0);
  for (const ev of nests) assert.deepEqual(ev.cards, hostless.events[ev.i - hostless.events[0].i].cards);
  refused(hostless, 'NOT_SEATED', () => T.act(hostless, HOST, { kind: 'deal', handNo: 1 }, sim.clock, sim.rng));
  viewsHold(hostless);
});

test('the file keeps to the page\'s rules for scripts under play/', () => {
  const source = require('node:fs').readFileSync(require.resolve('../play/table.js'), 'utf8');
  assert.doesNotMatch(source, /hover/i);
  assert.doesNotMatch(source, / title="/);
  assert.doesNotMatch(source, /savedGames/);
  assert.doesNotMatch(source, /'(?:localOnly:|custom|rook)/);
  // Nothing newer than the page's oldest phones understand, and nothing that touches the outside world.
  assert.doesNotMatch(source, /\?\.|\?\?|\.at\(|structuredClone|Date\.now|new Date|localStorage|fetch\(|setTimeout/);
});

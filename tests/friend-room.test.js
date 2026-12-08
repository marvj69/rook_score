'use strict';
// Play with friends: the online referee (lib/friend-rooms.js) and its HTTP door
// (api/friend-room.js), run on the in-memory store. Whole games are played
// through the handler by phones that see only their own views.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');

const E = require('../play/engine.js');
const A = require('../play/ai.js');
const T = require('../play/table.js');
const Shadow = require('../play/shadow.js');
const Rooms = require('../lib/friend-rooms.js');
const defaultHandler = require('../api/friend-room.js');
const { createHandler } = defaultHandler;

const ORIGIN = 'https://rook-score.vercel.app';
const CODE = 'K7M2QX';
const KEYS = ['a', 'b', 'c', 'd', 'e'].map((ch, i) => (ch + String(i)).repeat(24));
const [HOST, ANNA, BEN, CLEO, NOBODY] = KEYS;
const NAMES = ['Pat', 'Quinn', 'Rae', 'Sol'];
const T0 = 1800000000000;
const DAY = 24 * 60 * 60 * 1000;
// The real bots on two samples a decision: quick, and the same on any machine.
const QUICK = { min: 2, max: 2 };
const ROOMY = { general: { windowMs: 60000, max: 1e9 }, create: { windowMs: 60000, max: 1e9 }, miss: { windowMs: 60000, max: 1e9 } };

const deviceOf = key => createHash('sha256').update(key).digest('hex');
const sorted = a => a.slice().sort((x, y) => x - y);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const turn = () => new Promise(resolve => setImmediate(resolve));
// Wait for something that is about to be true, however busy the machine is.
async function until(check, what) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}
const DECK = Array.from({ length: 57 }, (_, i) => i);

/* ---------- a pretend request and response ---------- */

function mockRequest(o = {}) {
  const req = new EventEmitter();
  req.method = o.method || 'POST';
  req.headers = Object.assign({ 'content-type': o.contentType || 'text/plain;charset=UTF-8', 'x-forwarded-for': o.ip || '10.1.2.3' }, o.headers);
  if (o.origin !== null) req.headers.origin = o.origin || ORIGIN;
  if ('body' in o) req.body = o.body;
  return req;
}

function mockResponse() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 200;
  res.body = undefined;
  res.ended = false;
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.status = code => {
    res.statusCode = code;
    return res;
  };
  res.json = payload => {
    res.body = payload;
    res.ended = true;
    return res;
  };
  res.end = () => {
    res.ended = true;
    return res;
  };
  return res;
}

/* One table's worth of server: a handler on a store in memory, with a clock
   the test moves by hand and dice that fall the same way every time. */
function server(o = {}) {
  const store = o.store || Rooms.memoryStore();
  const clock = { at: T0 };
  const errors = [];
  const handler = createHandler(Object.assign({
    store,
    now: () => clock.at,
    rng: A.mulberry32(o.seed || 7),
    aiRng: A.mulberry32((o.seed || 7) + 1),
    aiOptions: QUICK,
    logError: (...args) => errors.push(args.join(' ')),
    limits: ROOMY,
  }, o.handler));
  let mid = 0;
  /* The page posts JSON as text/plain. Returns the response; `open` gives
     the request and response objects before the answer, for hanging up. */
  function send(key, op, extra, reqOptions) {
    const body = Object.assign({ proto: 1, op, id: CODE, key }, extra);
    const req = mockRequest(Object.assign({ body: JSON.stringify(body) }, reqOptions));
    const res = mockResponse();
    const done = Promise.resolve(handler(req, res)).then(() => res);
    done.req = req;
    done.res = res;
    return done;
  }
  const ok = async (key, op, extra) => {
    const res = await send(key, op, extra);
    assert.equal(res.statusCode, 200, `${op}: ${JSON.stringify(res.body)}`);
    return res.body.view;
  };
  const refused = async (status, code, key, op, extra) => {
    const before = JSON.stringify(store.peek((extra && extra.id) || CODE));
    const res = await send(key, op, extra);
    assert.deepEqual([res.statusCode, res.body.error && res.body.error.code], [status, code], JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body), ['error']);
    assert.deepEqual(Object.keys(res.body.error), ['code', 'message']);
    assert.equal(typeof res.body.error.message, 'string');
    assert.ok(res.body.error.message.length > 0);
    assert.equal(JSON.stringify(store.peek((extra && extra.id) || CODE)), before, `a ${code} refusal changes nothing`);
    return res;
  };
  const act = (key, action) => send(key, 'act', { action: Object.assign({ mid: 'm' + ++mid }, action) });
  const table = () => JSON.parse(store.peek(CODE).json);
  return { store, clock, errors, handler, send, ok, refused, act, table };
}

const seatsOf = mix => [...mix].map((ch, i) => (ch === 'H' ? { kind: 'here', name: NAMES[i] } : ch === 'b' ? { kind: 'bot' } : { kind: 'open' }));
const GUESTS = { A: ANNA, B: BEN, C: CLEO };

/* A table from four letters, one per seat: H is a person on the host's phone,
   A, B and C are people on three other phones, b is a bot, ? is left open. */
async function seated(s, mix, o = {}) {
  await s.ok(HOST, 'create', { seats: seatsOf(mix), mustWinByBid: o.mustWinByBid === true });
  for (let i = 0; i < 4; i++) if (GUESTS[mix[i]]) await s.ok(GUESTS[mix[i]], 'join', { seat: i, name: NAMES[i] });
  if (o.start !== false) await s.ok(HOST, 'start');
  return s;
}

/* ---------- what a phone may and may not be told ---------- */

/* Scan a view, as it came over HTTP, against the table the server keeps. */
function assertNoLeak(view, table, key, label) {
  const device = deviceOf(key);
  const text = JSON.stringify(view);
  const mine = table.seats.map(s => s.kind === 'human' && s.owner === device);
  // Nobody's identity, and none of the table's private parts.
  for (const k of KEYS) {
    assert.ok(!text.includes(k), `${label}: a device key`);
    assert.ok(!text.includes(deviceOf(k)), `${label}: a device id`);
  }
  for (const word of ['"est"', '"moves"', '"owner"', '"nestOrig"', '"hands":[', '"voids"']) assert.ok(!text.includes(word), `${label}: ${word}`);
  assert.equal(view.member, mine.some(Boolean) || table.host === device, label);
  if (!view.member) assert.deepEqual(view.events, [], `${label}: a stranger gets no events`);

  let lastDeal = -1;
  view.events.forEach((ev, k) => {
    if (ev.e === 'deal') {
      lastDeal = k;
      for (const p of Object.keys(ev.hands)) assert.ok(mine[p], `${label}: dealt hand of seat ${p}`);
    }
    if (ev.e === 'nest') assert.ok('cards' in ev, `${label}: the nest is shown to the whole table`);
    if (ev.e === 'trump') assert.equal('buried' in ev, mine[ev.p], `${label}: the buried cards`);
  });

  // Every card that is face down to this device right now, wherever the server holds it.
  const g = table.game;
  const hidden = new Set();
  g.hands.forEach((hand, p) => {
    if (!mine[p]) for (const c of hand) hidden.add(c);
  });
  for (const c of g.nest) hidden.add(c);
  if (g.phase === 'play' && !mine[g.bidder]) for (const c of g.buried) hidden.add(c);
  // Except the nest, once it has been turned up for everyone: those five may sit face down in the bidder's hand.
  if (g.nestTaken || g.phase === 'play') for (const c of g.nestOrig) hidden.delete(c);
  // No card this hand's events name may be one of them.
  const named = [];
  view.events.slice(Math.max(lastDeal, 0)).forEach(ev => {
    if (ev.e === 'deal') for (const p of Object.keys(ev.hands)) named.push(...ev.hands[p]);
    if (ev.cards) named.push(...ev.cards);
    if (ev.buried) named.push(...ev.buried);
    if (ev.e === 'play') named.push(ev.c);
  });
  for (const c of named) assert.ok(!hidden.has(c), `${label}: card ${c} is face down to this device`);
  // And no other hand, the nest or the buried five as a run of numbers, anywhere at all.
  if (g.phase !== 'idle' && g.phase !== 'over' && g.phase !== 'scored') {
    g.hands.forEach((hand, p) => {
      if (!mine[p] && hand.length >= 6) assert.ok(!text.includes(JSON.stringify(hand).slice(1, -1)), `${label}: hand ${p}`);
    });
    // Unless the bidder buried the nest just as it was turned up, which says nothing.
    const asTurnedUp = JSON.stringify(g.buried) === JSON.stringify(g.nestOrig);
    if (g.buried.length && !mine[g.bidder] && !asTurnedUp) assert.ok(!text.includes(JSON.stringify(g.buried).slice(1, -1)), `${label}: buried`);
  }
}

/* The table a phone draws from its view must be the server's table as that
   seat sees it. */
function assertShadow(view, table, me, label) {
  const g = table.game;
  const G = Shadow.build(view, me);
  const rot = p => (p < 0 ? -1 : (p - me + 4) % 4);
  const pair = a => (me % 2 ? [a[1], a[0]] : [a[0], a[1]]);
  assert.equal(G.phase, g.phase, `${label}: phase`);
  assert.deepEqual(G.scores, pair(g.scores), `${label}: scores`);
  assert.equal(G.handNo, g.handNo, `${label}: hand number`);
  if (g.phase === 'idle') return G;
  assert.deepEqual(sorted(G.hands[0]), sorted(g.hands[me]), `${label}: own hand`);
  for (let k = 0; k < 4; k++) assert.equal(G.hands[k].length, g.hands[(k + me) % 4].length, `${label}: size of hand ${k}`);
  const all = [].concat(G.hands[0], G.hands[1], G.hands[2], G.hands[3], G.nest, G.buried, G.trick.map(t => t.c));
  for (const t of G.tricks) for (const play of t.plays) all.push(play.c);
  assert.deepEqual(sorted(all), DECK, `${label}: every card once`);
  assert.equal(G.bidTurn, rot(g.bidTurn), `${label}: whose bid`);
  assert.equal(G.turn, rot(g.turn), `${label}: whose play`);
  assert.equal(G.bidder, rot(g.bidder), `${label}: bidder`);
  assert.equal(G.trump, g.trump, `${label}: trump`);
  assert.deepEqual(G.taken, pair(g.taken), `${label}: points taken`);
  assert.equal(G.log.length, g.log.length, `${label}: score sheet`);
  return G;
}

/* ---------- playing a game the way phones do ---------- */

/* Every phone reads its view over HTTP. The phone holding the seat to act
   works out a legal move from that view alone (through the shadow and the
   rules) and sends it. Returns the final views by key. */
async function playOut(s, keys, o = {}) {
  const dice = A.mulberry32(o.seed || 99);
  let sent = 0;
  let checked = 0;
  for (let guard = 0; guard < 4000; guard++) {
    const table = s.table();
    const views = {};
    for (const key of keys) {
      views[key] = await s.ok(key, 'read');
      assertNoLeak(views[key], table, key, `move ${sent}, ${key.slice(0, 2)}`);
      views[key].seats.forEach((seat, me) => {
        if (seat.mine) assertShadow(views[key], table, me, `move ${sent}, seat ${me}`);
      });
      checked += 1;
    }
    if (o.strangers) {
      for (const key of o.strangers) assertNoLeak(await s.ok(key, 'read'), table, key, `move ${sent}, stranger`);
    }
    const any = views[keys[0]];
    if (any.phase === 'over') return { views, sent, checked };
    if (o.until && o.until(any)) return { views, sent, checked };
    if (any.phase === 'scored') {
      const key = keys[sent % keys.length];
      const res = await s.act(key, { kind: 'deal', handNo: any.handNo, at: any.seq });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      sent += 1;
      continue;
    }
    const seat = any.actor;
    assert.ok(seat >= 0, `somebody is to act in ${any.phase}`);
    assert.equal(any.seats[seat].kind, 'human', 'the bots have all moved before the answer');
    const key = keys.find(k => views[k].seats[seat].mine);
    assert.ok(key, `seat ${seat} belongs to one of the phones`);
    const view = views[key];
    const G = Shadow.build(view, seat);
    let action;
    if (view.phase === 'bid') {
      const options = E.bidOptions(G);
      const pass = options.canPass && (G.high > 0 || dice() < 0.6);
      action = { kind: 'bid', seat, amount: pass ? null : options.min };
    } else if (view.phase === 'nest') {
      const count = [0, 0, 0, 0];
      for (const c of G.hands[0]) if (c !== E.BIRD) count[E.suitOf(c)] += 1;
      const trump = count.indexOf(Math.max(...count));
      const plan = E.discardPlan(G.hands[0], trump);
      action = { kind: 'nest', seat, trump, discards: plan.locked.concat(plan.pool.slice(0, plan.pick)) };
    } else {
      const legal = E.legalPlays(G, 0);
      assert.deepEqual(sorted(legal), sorted(E.legalPlays(table.game, seat)), 'the shadow allows exactly the legal cards');
      action = { kind: 'play', seat, card: legal[Math.floor(dice() * legal.length)] };
    }
    action.at = view.seq;
    const res = await s.act(key, action);
    assert.equal(res.statusCode, 200, `${JSON.stringify(action)} -> ${JSON.stringify(res.body)}`);
    assertNoLeak(res.body.view, s.table(), key, `answer to move ${sent}`);
    sent += 1;
  }
  throw new Error('the game did not end');
}

/* ---------- whole games ---------- */

test('four phones, four people: a whole game over HTTP, and it counts for statistics', async () => {
  const s = await seated(server({ seed: 11 }), 'HABC');
  const { views, sent, checked } = await playOut(s, [HOST, ANNA, BEN, CLEO], { seed: 5, strangers: [NOBODY] });
  assert.ok(sent > 100 && checked > 400, `${sent} moves, ${checked} views checked`);
  const table = s.table();
  for (const key of [HOST, ANNA, BEN, CLEO]) {
    const v = views[key];
    assert.equal(v.phase, 'over');
    assert.equal(v.pure, true, 'four people from first card to last');
    assert.deepEqual(v.final, { pure: true, seats: NAMES.map(name => ({ name, kind: 'human' })) });
    assert.equal(v.gameId, `friends-${CODE}-1`);
    assert.ok(v.winner === 0 || v.winner === 1);
    assert.ok(['bid', 'set', 'spread'].includes(v.how));
    assert.equal(v.endedAt, T0);
    assert.deepEqual(v.scores, table.game.scores);
    assert.equal(v.log.length, table.game.log.length);
    assert.equal(v.actor, -1);
  }
  // Everyone was told the same public story.
  const publicOf = v => JSON.stringify([v.phase, v.scores, v.log, v.winner, v.how, v.gameId, v.final, v.seq, v.version]);
  assert.equal(new Set([HOST, ANNA, BEN, CLEO].map(k => publicOf(views[k]))).size, 1);
  assert.deepEqual(s.errors, []);

  // The host asks for another game at the same table: a new game id, and the cards are out again.
  const again = await s.act(HOST, { kind: 'again', gameNo: 1 });
  assert.equal(again.statusCode, 200);
  assert.deepEqual([again.body.view.gameNo, again.body.view.gameId, again.body.view.phase], [2, `friends-${CODE}-2`, 'bid']);
  assert.equal((await s.refused(403, 'NOT_HOST', ANNA, 'act', { action: { kind: 'again', gameNo: 2 } })).statusCode, 403);
});

test('two people and two bots: the bots move inside the same request, and the game stays out of statistics', async () => {
  const s = await seated(server({ seed: 21 }), 'HbAb');
  const first = s.table();
  assert.equal(first.pure, false);
  const { views, sent } = await playOut(s, [HOST, ANNA], { seed: 8 });
  assert.ok(sent > 20);
  for (const key of [HOST, ANNA]) {
    assert.equal(views[key].phase, 'over');
    assert.equal(views[key].pure, false, 'a bot played');
    assert.equal(views[key].final.pure, false);
    assert.deepEqual(views[key].final.seats.map(x => x.kind), ['human', 'bot', 'human', 'bot']);
  }
  assert.deepEqual(s.errors, []);
});

test('a mix: two people passing one phone, one person on their own phone, and a bot', async () => {
  const s = await seated(server({ seed: 31 }), 'HAHb');
  const host = await s.ok(HOST, 'read');
  assert.deepEqual(host.seats.map(x => x.mine), [true, false, true, false]);
  assert.deepEqual(Object.keys(host.events[0].hands), ['0', '2'], 'the shared phone is dealt both of its hands');
  const { views } = await playOut(s, [HOST, ANNA], { seed: 3 });
  assert.equal(views[HOST].phase, 'over');
  assert.equal(views[ANNA].pure, false);
  assert.deepEqual(s.errors, []);
});

test('a bot stands in for someone who left, and the game is no longer one for statistics', async () => {
  const s = await seated(server({ seed: 41 }), 'HABC');
  await playOut(s, [HOST, ANNA, BEN, CLEO], { seed: 2, until: v => v.phase === 'play' && v.seq > 20 });
  assert.equal(s.table().pure, true);
  const left = await s.send(CLEO, 'leave');
  assert.deepEqual([left.statusCode, left.body.ok, left.body.view.member], [200, true, false]);
  assert.deepEqual(left.body.view.events, []);
  assert.equal(s.table().seats[3].owner, null);
  const v = await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'bot' } });
  assert.deepEqual([v.seats[3].kind, v.pure], ['bot', false]);
  assert.notEqual(v.actor, 3, 'if it was the bot\'s turn it has already played');
  const { views } = await playOut(s, [HOST, ANNA, BEN], { seed: 4 });
  assert.equal(views[HOST].phase, 'over');
  assert.deepEqual([views[HOST].pure, views[HOST].final.pure], [false, false]);
  assert.equal(views[HOST].final.seats[3].kind, 'bot');
});

test('the host\'s phone dies on the host\'s turn: three minutes on, anyone at the table gives that seat to a bot', async () => {
  const s = await seated(server({ seed: 51 }), 'HABC');
  await playOut(s, [HOST, ANNA, BEN, CLEO], { seed: 6, until: v => v.phase === 'play' && v.actor === 0 });
  const stuck = s.table();
  assert.equal(stuck.changedAt, T0, 'the server tells the table when it changed');
  const bot = { seat: 0, change: { kind: 'bot' } };

  // Not yet, not by a stranger, not for another seat, and nothing but a bot.
  s.clock.at = T0 + T.STUCK_MS - 1;
  await s.refused(409, 'NOT_READY', ANNA, 'seat', Object.assign({ mid: 'p1.1' }, bot));
  s.clock.at = T0 + T.STUCK_MS;
  await s.refused(403, 'NOT_SEATED', NOBODY, 'seat', bot);
  await s.refused(403, 'NOT_HOST', ANNA, 'seat', { seat: 2, change: { kind: 'bot' } });
  await s.refused(403, 'NOT_HOST', ANNA, 'seat', { seat: 0, change: { kind: 'open' } });
  await s.refused(403, 'NOT_HOST', ANNA, 'seat', { seat: 0, change: { kind: 'here', name: 'Anna' } });
  // A read changes nothing at the table, so it does not start the wait again.
  await s.ok(BEN, 'read');

  // Anna does it. The bot plays the host's card before the answer comes back.
  const v = await s.ok(ANNA, 'seat', Object.assign({ mid: 'p1.2' }, bot));
  assert.deepEqual([v.seats[0].kind, v.seats[0].name, v.pure], ['bot', 'Robin', false]);
  assert.ok(v.seq > stuck.seq, 'the bot has moved');
  assert.ok(v.actor === -1 || v.seats[v.actor].kind === 'human');
  assert.equal(s.table().changedAt, T0 + T.STUCK_MS);
  // Ben asked at the same moment, and Anna's phone asked twice: the seat has its bot, and nothing more happens.
  const doc = s.store.peek(CODE);
  assert.equal((await s.ok(BEN, 'seat', Object.assign({ mid: 'q1.1' }, bot))).version, v.version);
  assert.equal((await s.ok(ANNA, 'seat', Object.assign({ mid: 'p1.2' }, bot))).version, v.version);
  assert.deepEqual(s.store.peek(CODE), doc);

  // The host is still the host, comes back, and takes the seat back for the rest of the game.
  const back = await s.ok(HOST, 'seat', { seat: 0, change: { kind: 'here', name: 'Pat' } });
  assert.deepEqual([back.host, back.seats[0].mine, back.seats[0].name], [true, true, 'Pat']);
  const { views } = await playOut(s, [HOST, ANNA, BEN, CLEO], { seed: 7 });
  assert.equal(views[ANNA].phase, 'over');
  assert.deepEqual([views[ANNA].pure, views[ANNA].final.pure], [false, false], 'a bot played part of it');
  assert.deepEqual(s.errors, []);
});

/* ---------- every request, and every way it is refused ---------- */

test('create: a new table, the same phone asking again, and somebody else wanting the code', async () => {
  const s = server();
  const v = await s.ok(HOST, 'create', { seats: seatsOf('H??b'), mustWinByBid: true });
  assert.deepEqual([v.id, v.version, v.phase, v.member, v.host, v.rules.mustWinByBid], [CODE, 0, 'lobby', true, true, true]);
  assert.deepEqual(v.seats.map(x => [x.name, x.kind, x.open, x.mine]), [['Pat', 'human', false, true], ['', 'human', true, false], ['', 'human', true, false], ['Remy', 'bot', false, false]]);
  const doc = s.store.peek(CODE);
  assert.deepEqual([doc.version, doc.expiresAt], [0, T0 + 7 * DAY]);
  assert.equal(JSON.parse(doc.json).host, deviceOf(HOST), 'the key itself is never stored');
  assert.ok(!doc.json.includes(HOST));

  // The answer was lost and the phone asks again, even with other seats: it gets its table, untouched.
  s.clock.at += 5000;
  const again = await s.ok(HOST, 'create', { seats: seatsOf('Hbbb') });
  assert.deepEqual(again, v);
  assert.deepEqual(s.store.peek(CODE), doc, 'nothing was written');

  await s.refused(409, 'CODE_TAKEN', ANNA, 'create', { seats: seatsOf('H???') });
  await s.refused(400, 'BAD_REQUEST', HOST, 'create', { id: 'ZZZZ22', seats: seatsOf('H??') });
  await s.refused(400, 'BAD_REQUEST', HOST, 'create', { id: 'ZZZZ22', seats: seatsOf('?b?b') });
  await s.refused(400, 'BAD_REQUEST', HOST, 'create', { id: 'ZZZZ22' });
  await s.refused(400, 'BAD_NAME', HOST, 'create', { id: 'ZZZZ22', seats: [{ kind: 'here', name: 'you' }, { kind: 'open' }, { kind: 'open' }, { kind: 'open' }] });
  await s.refused(409, 'NAME_TAKEN', HOST, 'create', { id: 'ZZZZ22', seats: [{ kind: 'here', name: 'Sam' }, { kind: 'here', name: 'sam' }, { kind: 'open' }, { kind: 'open' }] });
  assert.equal(s.store.size(), 1);
  assert.deepEqual(s.errors, []);
});

test('requests that are not requests: 426 for another protocol, 400 for the rest', async () => {
  const s = server();
  await s.ok(HOST, 'create', { seats: seatsOf('H???') });
  await s.refused(426, 'UPDATE', HOST, 'read', { proto: 2 });
  await s.refused(426, 'UPDATE', HOST, 'read', { proto: '1' });
  await s.refused(426, 'UPDATE', HOST, 'read', { proto: undefined });
  // An old page is told to update even when the rest of what it sends means nothing here.
  await s.refused(426, 'UPDATE', 'nonsense', 'move', { proto: 0, id: 'x' });
  await s.refused(400, 'BAD_REQUEST', HOST, 'move');
  await s.refused(400, 'BAD_REQUEST', HOST, undefined);
  await s.refused(400, 'BAD_REQUEST', HOST, 'toString');
  for (const id of ['k7m2qx', 'K7M2Q', 'K7M2QXX', 'K7M2Q0', 'K7M2QI', '', 7, null, ['K7M2QX'], '__proto__']) await s.refused(400, 'BAD_REQUEST', HOST, 'read', { id });
  for (const key of ['', 'A'.repeat(48), 'a'.repeat(47), 'a'.repeat(49), 'g'.repeat(48), 7, null, undefined]) await s.refused(400, 'BAD_REQUEST', key, 'read');
  await s.refused(400, 'BAD_REQUEST', HOST, 'read', { since: '0' });
  await s.refused(400, 'BAD_REQUEST', HOST, 'read', { since: 0.5 });
  await s.refused(400, 'BAD_REQUEST', HOST, 'read', { wait: '20' });
  await s.refused(400, 'BAD_REQUEST', HOST, 'read', { since: 0, wait: [20] });
  assert.deepEqual(s.errors, [], 'none of that is the server\'s fault');
});

test('read: members, strangers, and tables that are not there', async () => {
  const s = await seated(server(), 'HA?b', { start: false });
  await s.refused(404, 'ROOM_GONE', HOST, 'read', { id: 'ZZZZ22' });
  const stranger = await s.ok(NOBODY, 'read');
  assert.deepEqual([stranger.member, stranger.host, stranger.phase], [false, false, 'lobby']);
  assert.deepEqual(stranger.seats.map(x => [x.name, x.open, x.mine]), [['Pat', false, false], ['Quinn', false, false], ['', true, false], ['Remy', false, false]]);
  // Reading is not a change.
  const before = s.store.peek(CODE);
  await s.ok(HOST, 'read', { since: 99, wait: 20 });
  await s.ok(HOST, 'read', { wait: 20 });
  await s.ok(HOST, 'read', { since: before.version, wait: 0 });
  await s.ok(HOST, 'read', { since: before.version, wait: -5 });
  assert.deepEqual(s.store.peek(CODE), before);

  await s.ok(HOST, 'seat', { seat: 2, change: { kind: 'bot' } });
  await s.ok(HOST, 'start');
  const outside = await s.ok(NOBODY, 'read');
  assert.equal(outside.member, false);
  assert.deepEqual(outside.events, []);
  assert.equal(outside.from, outside.seq);
  assert.ok(outside.seq > 0);
  assertNoLeak(outside, s.table(), NOBODY, 'a stranger');
  const anna = await s.ok(ANNA, 'read');
  assert.deepEqual(Object.keys(anna.events[0].hands), ['1']);
  assert.equal(anna.events[0].hands[1].length, 13);
  assertNoLeak(anna, s.table(), ANNA, 'a guest');
});

test('join: open seats, taken seats, names, and asking twice', async () => {
  const s = server();
  await s.ok(HOST, 'create', { seats: seatsOf('H??b') });
  await s.refused(404, 'ROOM_GONE', ANNA, 'join', { id: 'ZZZZ22', seat: 1, name: 'Quinn' });
  await s.refused(409, 'SEAT_TAKEN', ANNA, 'join', { seat: 0, name: 'Quinn' });
  await s.refused(409, 'SEAT_TAKEN', ANNA, 'join', { seat: 3, name: 'Quinn' });
  await s.refused(400, 'BAD_REQUEST', ANNA, 'join', { seat: 4, name: 'Quinn' });
  await s.refused(400, 'BAD_REQUEST', ANNA, 'join', { name: 'Quinn' });
  await s.refused(400, 'BAD_NAME', ANNA, 'join', { seat: 1, name: '   ' });
  await s.refused(400, 'BAD_NAME', ANNA, 'join', { seat: 1, name: 'You' });
  await s.refused(409, 'NAME_TAKEN', ANNA, 'join', { seat: 1, name: 'pat' });

  const v = await s.ok(ANNA, 'join', { seat: 1, name: '  Quinn   the  Bold and Long ' });
  assert.deepEqual([v.member, v.host, v.version, v.seats[1].name, v.seats[1].mine], [true, false, 1, 'Quinn the Bold a', true]);
  const doc = s.store.peek(CODE);
  // The answer was lost: the same request again is the same answer and no second write.
  assert.deepEqual(await s.ok(ANNA, 'join', { seat: 1, name: '  Quinn   the  Bold and Long ' }), v);
  assert.deepEqual(s.store.peek(CODE), doc);
  await s.refused(409, 'SEAT_TAKEN', BEN, 'join', { seat: 1, name: 'Ben' });
  // One phone may hold two seats.
  const two = await s.ok(ANNA, 'join', { seat: 2, name: 'Rae' });
  assert.deepEqual(two.seats.map(x => x.mine), [false, true, true, false]);
});

test('join: a bot gives its name up to a person who wants it', async () => {
  const s = server();
  const made = await s.ok(HOST, 'create', { seats: seatsOf('H??b') });
  assert.equal(made.seats[3].name, 'Remy');
  const v = await s.ok(ANNA, 'join', { seat: 1, name: 'REMY' });
  assert.equal(v.seats[1].name, 'REMY');
  assert.equal(v.seats[3].kind, 'bot');
  assert.notEqual(v.seats[3].name.toLowerCase(), 'remy');
  const named = v.seats.filter(x => x.name).map(x => x.name.toLowerCase());
  assert.equal(new Set(named).size, named.length);
});

test('two phones go for the same seat at the same moment: one gets it, the other is told', async () => {
  const s = server();
  await s.ok(HOST, 'create', { seats: seatsOf('H??b') });
  let runs = 0;
  const update = s.store.update;
  s.store.update = (id, fn) => update(id, current => {
    runs += 1;
    return fn(current);
  });
  const [a, b] = await Promise.all([s.send(ANNA, 'join', { seat: 1, name: 'Quinn' }), s.send(BEN, 'join', { seat: 1, name: 'Ben' })]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
  const loser = a.statusCode === 409 ? a : b;
  assert.equal(loser.body.error.code, 'SEAT_TAKEN');
  assert.equal(runs, 3, 'the one that collided was decided again on the table as it then stood');
  const table = s.table();
  assert.equal(table.version, 1);
  assert.equal(table.seats[1].owner, deviceOf(a.statusCode === 200 ? ANNA : BEN));

  // Different seats at the same moment: both land, neither overwrites the other.
  const [c, d] = await Promise.all([s.send(CLEO, 'join', { seat: 2, name: 'Cleo' }), s.send(NOBODY, 'join', { seat: 2, name: 'Nobody' }), s.send(HOST, 'seat', { seat: 3, change: { kind: 'bot', name: 'Tin' } })]);
  assert.deepEqual([c.statusCode, d.statusCode].sort(), [200, 409]);
  const after = s.table();
  assert.equal(after.version, 3);
  assert.equal(after.seats[3].name, 'Tin');
  assert.ok(after.seats[2].owner);
});

test('seat and start: only the host, only when it makes sense, and the bots move at once', async () => {
  const s = await seated(server({ seed: 3 }), 'HA?b', { start: false });
  await s.refused(403, 'NOT_SEATED', NOBODY, 'seat', { seat: 2, change: { kind: 'bot' } });
  await s.refused(403, 'NOT_SEATED', NOBODY, 'start');
  await s.refused(403, 'NOT_HOST', ANNA, 'seat', { seat: 2, change: { kind: 'bot' } });
  await s.refused(403, 'NOT_HOST', ANNA, 'start');
  await s.refused(404, 'ROOM_GONE', HOST, 'start', { id: 'ZZZZ22' });
  await s.refused(404, 'ROOM_GONE', HOST, 'seat', { id: 'ZZZZ22', seat: 2, change: { kind: 'bot' } });
  await s.refused(400, 'BAD_REQUEST', HOST, 'seat', { seat: 9, change: { kind: 'bot' } });
  await s.refused(400, 'BAD_REQUEST', HOST, 'seat', { seat: 2 });
  await s.refused(400, 'BAD_REQUEST', HOST, 'seat', { seat: 2, change: { kind: 'robot' } });
  await s.refused(400, 'BAD_NAME', HOST, 'seat', { seat: 2, change: { kind: 'here', name: '' } });
  await s.refused(409, 'NAME_TAKEN', HOST, 'seat', { seat: 2, change: { kind: 'here', name: 'quinn' } });
  await s.refused(409, 'NOT_READY', HOST, 'start');

  const v = await s.ok(HOST, 'seat', { seat: 2, change: { kind: 'here', name: 'Rae' } });
  assert.deepEqual(v.seats.map(x => [x.kind, x.open, x.mine, x.host]), [['human', false, true, true], ['human', false, false, false], ['human', false, true, true], ['bot', false, false, false]]);
  // Asking for what is already so changes nothing.
  const doc = s.store.peek(CODE);
  assert.deepEqual(await s.ok(HOST, 'seat', { seat: 2, change: { kind: 'here', name: 'Rae' } }), v);
  assert.deepEqual(s.store.peek(CODE), doc);

  const started = await s.ok(HOST, 'start');
  assert.equal(started.phase, 'bid');
  assert.equal(started.startedAt, T0);
  assert.equal(started.seats[started.actor].kind, 'human', 'any bot that was first to bid has bid');
  await s.refused(409, 'NOT_READY', HOST, 'start');

  // Mid-game the host hands the seat that is to act to a bot: it acts before the answer comes back.
  const turnSeat = started.actor;
  const owner = started.seats[turnSeat].mine ? HOST : ANNA;
  if (owner === ANNA) {
    const swapped = await s.ok(HOST, 'seat', { seat: turnSeat, change: { kind: 'bot' } });
    assert.ok(swapped.seq > started.seq, 'the new bot moved');
    assert.equal(swapped.seats[swapped.actor === -1 ? 0 : swapped.actor].kind, 'human');
    assert.equal((await s.ok(ANNA, 'read')).member, false);
    await s.refused(403, 'NOT_SEATED', ANNA, 'act', { action: { kind: 'bid', seat: turnSeat, amount: null } });
  }
  assert.deepEqual(s.errors, []);
});

test('a request that arrives twice lands once: a seat opened, then taken, is not opened again by the retry', async () => {
  // The defect: "open seat 2" landed, its answer was lost, a guest sat down, and the retry put the guest out.
  const s = await seated(server({ seed: 3 }), 'HAbb', { start: false });
  const open2 = { seat: 2, change: { kind: 'open' }, mid: 'pageA.4' };
  assert.equal((await s.ok(HOST, 'seat', open2)).seats[2].open, true);
  assert.equal((await s.ok(BEN, 'join', { seat: 2, name: 'Rae', mid: 'pageB.1' })).seats[2].mine, true);
  let doc = s.store.peek(CODE);
  const again = await s.ok(HOST, 'seat', open2);
  assert.deepEqual([again.seats[2].name, again.seats[2].open, again.version], ['Rae', false, JSON.parse(doc.json).version], 'the retry is answered with the table as it stands');
  assert.deepEqual(s.store.peek(CODE), doc, 'and changes nothing');
  assert.equal((await s.ok(BEN, 'read')).seats[2].mine, true, 'the guest still has the seat');

  // The same holds for a guest: a join that landed is not made again after the host gave the seat to someone else.
  await s.ok(HOST, 'seat', { seat: 2, change: { kind: 'open' }, mid: 'pageA.5' });
  doc = s.store.peek(CODE);
  const rejoin = await s.ok(BEN, 'join', { seat: 2, name: 'Rae', mid: 'pageB.1' });
  assert.deepEqual([rejoin.member, rejoin.seats[2].open], [false, true], 'the retry does not sit Ben back down');
  assert.deepEqual(s.store.peek(CODE), doc);
  // Asked afresh (a new number), it is a new request.
  assert.equal((await s.ok(BEN, 'join', { seat: 2, name: 'Rae', mid: 'pageB.2' })).seats[2].mine, true);

  // A copy the network held back, turning up after the same page has asked for something else, is refused whatever it asks.
  doc = s.store.peek(CODE);
  for (const late of [open2, { seat: 2, change: { kind: 'bot' }, mid: 'pageA.3' }, { seat: 3, change: { kind: 'open' }, mid: 'pageA.1' }]) {
    const res = await s.refused(409, 'STALE', HOST, 'seat', late);
    assert.doesNotMatch(JSON.stringify(res.body), /[0-9a-f]{40}/);
  }
  await s.refused(409, 'STALE', BEN, 'leave', { mid: 'pageB.1' });
  assert.deepEqual(s.store.peek(CODE), doc);
  assert.equal((await s.ok(BEN, 'read')).seats[2].mine, true);
  // Counted as numbers, not as text: 10 comes after 9 ("a" after "9" in base 36, "10" after "z").
  await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'open' }, mid: 'pageA.z' });
  await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'bot' }, mid: 'pageA.10' });
  await s.refused(409, 'STALE', HOST, 'seat', { seat: 3, change: { kind: 'open' }, mid: 'pageA.z' });
  // Another page of the same device (a reload) has its own count...
  assert.equal((await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'open' }, mid: 'pageC.2' })).seats[3].open, true);
  // ...and the page before it is not forgotten: its held-back copies are still known for what they are.
  doc = s.store.peek(CODE);
  assert.equal((await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'bot' }, mid: 'pageA.10' })).seats[3].open, true, 'landed already: nothing done');
  await s.refused(409, 'STALE', HOST, 'seat', { seat: 3, change: { kind: 'bot' }, mid: 'pageA.z' });
  assert.deepEqual(s.store.peek(CODE), doc);
  // A number not spelt as a count is only ever matched whole, and sits apart from the counted ones.
  assert.equal((await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'bot' }, mid: 'plain' })).seats[3].kind, 'bot');
  assert.equal((await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'open' }, mid: 'older' })).seats[3].open, true, 'nothing says "older" came before "plain"');
  doc = s.store.peek(CODE);
  assert.equal((await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'bot' }, mid: 'older' })).seats[3].open, true, 'but the same one twice is the same one');
  assert.deepEqual(s.store.peek(CODE), doc);
  await s.refused(409, 'STALE', HOST, 'seat', { seat: 3, change: { kind: 'bot' }, mid: 'pageC.1' });
  await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'bot' } });
  // Only the last few pages are kept, the latest last.
  assert.deepEqual(s.table().heard[deviceOf(HOST)], ['pageA.10', 'pageC.2', 'older']);
  await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'open' }, mid: 'pageE.1' });
  await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'bot' }, mid: 'pageC.3' });
  assert.deepEqual(s.table().heard[deviceOf(HOST)], ['older', 'pageE.1', 'pageC.3']);
  // A request that changes nothing is not written down either: the stored table is the same to the last byte.
  doc = s.store.peek(CODE);
  await s.ok(HOST, 'seat', { seat: 3, change: { kind: 'bot' }, mid: 'pageC.4' });
  assert.deepEqual(s.store.peek(CODE), doc);

  // A request that was refused is not remembered as done: it may be asked again, word for word, once it can be.
  await s.ok(BEN, 'leave', { mid: 'pageB.3' });
  await s.refused(409, 'NOT_READY', HOST, 'start', { mid: 'pageC.5' });
  await s.ok(HOST, 'seat', { seat: 2, change: { kind: 'bot' }, mid: 'pageC.6' });
  // ...but by then the page has asked for something later, so the old copy stays refused, and a new one starts the game once.
  await s.refused(409, 'STALE', HOST, 'start', { mid: 'pageC.5' });
  const started = await s.ok(HOST, 'start', { mid: 'pageC.7' });
  assert.equal(started.phase, 'bid');
  doc = s.store.peek(CODE);
  assert.deepEqual(await s.ok(HOST, 'start', { mid: 'pageC.7' }), started, 'a retried start is answered yes, not NOT_READY');
  assert.deepEqual(s.store.peek(CODE), doc);

  // A move that landed stays landed for its sender, even if the host has since taken the seat away.
  let count = 7;
  const hostMid = () => 'pageC.' + (++count).toString(36);
  let now = started;
  if (now.actor === 0) {
    // The host's own seat is first: it bids, and then it is Anna's turn.
    const mine = E.bidOptions(Shadow.build(now, 0));
    now = await s.ok(HOST, 'act', { action: { kind: 'bid', seat: 0, amount: mine.min, mid: hostMid(), at: now.seq } });
  }
  assert.equal(now.actor, 1, "Anna's seat is to bid");
  const hers = E.bidOptions(Shadow.build(await s.ok(ANNA, 'read'), 1));
  const bid = { kind: 'bid', seat: 1, amount: hers.canPass ? null : hers.min, mid: 'pageD.1', at: now.seq };
  assert.equal((await s.send(ANNA, 'act', { action: bid })).statusCode, 200);
  await s.ok(HOST, 'seat', { seat: 1, change: { kind: 'bot' }, mid: hostMid() });
  doc = s.store.peek(CODE);
  const retried = await s.send(ANNA, 'act', { action: bid });
  assert.deepEqual([retried.statusCode, retried.body.view.member], [200, false], 'yes, it landed; and no, you no longer sit here');
  assert.deepEqual(s.store.peek(CODE), doc);
  // Anything new from her is what it always was: a request from someone with no seat.
  await s.refused(403, 'NOT_SEATED', ANNA, 'act', { action: Object.assign({}, bid, { mid: 'pageD.2' }) });

  // The numbers are the table's private business, and a number must look like one.
  const table = s.table();
  assert.ok(Object.keys(table.heard).every(d => [HOST, ANNA, BEN].map(deviceOf).includes(d)), 'kept by device id, never by key');
  assert.deepEqual(table.heard[deviceOf(HOST)], ['older', 'pageE.1', 'pageC.' + count.toString(36)]);
  for (const key of [HOST, ANNA, BEN, NOBODY]) {
    const text = JSON.stringify(await s.ok(key, 'read'));
    assert.equal(text.includes('heard'), false);
    assert.equal(text.includes('page'), false, 'no request number of anyone is in any view');
  }
  for (const mid of [7, '', 'x'.repeat(41), {}, ['a'], true]) await s.refused(400, 'BAD_REQUEST', HOST, 'seat', { seat: 2, change: { kind: 'open' }, mid });
  assert.deepEqual(s.errors, []);
});

test('the memory of request numbers stays small however many people come and go', async () => {
  const s = await seated(server({ seed: 4 }), 'H??b', { start: false });
  const keyOf = n => createHash('sha256').update('guest' + n).digest('hex').slice(0, 48);
  for (let n = 0; n < 40; n++) {
    await s.ok(keyOf(n), 'join', { seat: 1, name: 'Guest ' + n, mid: 'g' + n + '.1' });
    if (n % 7 === 0) await s.ok(ANNA, 'join', { seat: 2, name: 'Quinn', mid: 'anna.' + (n + 1).toString(36) });
    await s.ok(keyOf(n), 'leave', { mid: 'g' + n + '.2' });
    const heard = s.table().heard;
    assert.ok(Object.keys(heard).length <= 12, `at most a dozen devices are remembered (${Object.keys(heard).length})`);
    assert.deepEqual(heard[deviceOf(keyOf(n))], ['g' + n + '.2'], 'the latest to speak is among them');
    assert.equal(Array.isArray(heard[deviceOf(ANNA)]), true, 'and so is everyone still at the table');
  }
  assert.ok(Buffer.byteLength(s.store.peek(CODE).json) < 4000);
  assert.deepEqual(s.errors, []);
});

test('act: turns, rules, stale tables, and a move sent twice', async () => {
  const s = await seated(server({ seed: 17 }), 'HABC');
  const v = await s.ok(HOST, 'read');
  const seat = v.actor;
  const keys = [HOST, ANNA, BEN, CLEO];
  const key = keys[seat];
  const other = keys[(seat + 1) % 4];

  await s.refused(404, 'ROOM_GONE', key, 'act', { id: 'ZZZZ22', action: { kind: 'bid', seat, amount: 50 } });
  await s.refused(403, 'NOT_SEATED', NOBODY, 'act', { action: { kind: 'bid', seat, amount: 50 } });
  await s.refused(400, 'BAD_REQUEST', key, 'act');
  await s.refused(400, 'BAD_REQUEST', key, 'act', { action: 'bid' });
  await s.refused(400, 'BAD_REQUEST', key, 'act', { action: { kind: 'dance' } });
  await s.refused(400, 'BAD_REQUEST', key, 'act', { action: { kind: 'bid', seat, amount: '50' } });
  await s.refused(400, 'BAD_REQUEST', key, 'act', { action: { kind: 'bid', seat, amount: 50, mid: 'x'.repeat(41) } });
  await s.refused(409, 'NOT_YOUR_TURN', other, 'act', { action: { kind: 'bid', seat, amount: 50 } });
  await s.refused(409, 'NOT_YOUR_TURN', other, 'act', { action: { kind: 'bid', seat: (seat + 1) % 4, amount: 50 } });
  await s.refused(409, 'NOT_YOUR_TURN', key, 'act', { action: { kind: 'play', seat, card: 3 } });
  await s.refused(400, 'ILLEGAL', key, 'act', { action: { kind: 'bid', seat, amount: 52 } });
  await s.refused(409, 'STALE', key, 'act', { action: { kind: 'bid', seat, amount: 50, at: v.seq - 1 } });
  await s.refused(409, 'NOT_READY', key, 'act', { action: { kind: 'deal', handNo: 1 } });
  await s.refused(409, 'NOT_READY', HOST, 'act', { action: { kind: 'again', gameNo: 1 } });
  await s.refused(403, 'NOT_HOST', ANNA, 'act', { action: { kind: 'again', gameNo: 1 } });

  const sentAt = s.clock.at += 4000;
  const landed = await s.send(key, 'act', { action: { kind: 'bid', seat, amount: 50, at: v.seq, mid: 'tap-1' } });
  assert.equal(landed.statusCode, 200);
  assert.deepEqual([landed.body.view.seq, landed.body.view.version, landed.body.view.ms], [v.seq + 1, v.version + 1, 4000]);
  assert.deepEqual(landed.body.view.events[landed.body.view.events.length - 1], { i: v.seq, e: 'bid', p: seat, a: 50 });
  const doc = s.store.peek(CODE);
  assert.equal(doc.expiresAt, sentAt + 7 * DAY, 'every change gives the table another week');

  // The answer was lost. The same tap arrives again, now looking at an old table: it has landed, once.
  s.clock.at += 1000;
  const retry = await s.send(key, 'act', { action: { kind: 'bid', seat, amount: 50, at: v.seq, mid: 'tap-1' } });
  assert.equal(retry.statusCode, 200);
  assert.deepEqual(retry.body.view, landed.body.view);
  assert.deepEqual(s.store.peek(CODE), doc, 'and nothing was written the second time');
  // Without the tap's id the same move is simply out of turn.
  await s.refused(409, 'NOT_YOUR_TURN', key, 'act', { action: { kind: 'bid', seat, amount: 55 } });
  assert.deepEqual(s.errors, []);
});

test('two phones tap "next hand" together, and one tap twice: one hand is dealt', async () => {
  const s = await seated(server({ seed: 23 }), 'HABC');
  const { views } = await playOut(s, [HOST, ANNA, BEN, CLEO], { seed: 6, until: v => v.phase === 'scored' });
  const v = views[HOST];
  assert.equal(v.phase, 'scored');
  const deal = { kind: 'deal', handNo: v.handNo, at: v.seq };
  const [a, b] = await Promise.all([s.act(ANNA, deal), s.act(BEN, deal)]);
  assert.deepEqual([a.statusCode, b.statusCode], [200, 200], 'the tap that came second is not an error');
  const table = s.table();
  assert.deepEqual([table.game.handNo, table.version], [v.handNo + 1, v.version + 1]);
  assert.equal(a.body.view.handNo, v.handNo + 1);
  assert.equal(b.body.view.handNo, v.handNo + 1);
  await s.refused(403, 'NOT_SEATED', NOBODY, 'act', { action: deal });

  // The very same move from one phone, twice at once (a double tap): it lands once.
  const now = await s.ok(HOST, 'read');
  const key = [HOST, ANNA, BEN, CLEO][now.actor];
  const bid = { action: { kind: 'bid', seat: now.actor, amount: 60, at: now.seq, mid: 'dbl' } };
  const [c, d] = await Promise.all([s.send(key, 'act', bid), s.send(key, 'act', bid)]);
  assert.deepEqual([c.statusCode, d.statusCode], [200, 200]);
  assert.equal(s.table().seq, now.seq + 1);
  assert.deepEqual(c.body.view, d.body.view);
});

test('leave and close: asking twice is fine, and a closed table is gone for everyone', async () => {
  const s = await seated(server(), 'HAAb', { start: false });
  await s.refused(400, 'BAD_REQUEST', HOST, 'leave');
  await s.refused(403, 'NOT_HOST', ANNA, 'close');
  await s.refused(403, 'NOT_HOST', NOBODY, 'close');

  const left = await s.send(ANNA, 'leave');
  assert.equal(left.statusCode, 200);
  assert.equal(left.body.ok, true);
  assert.deepEqual(left.body.view.seats.map(x => [x.name, x.open, x.mine]), [['Pat', false, false], ['', true, false], ['', true, false], ['Remy', false, false]]);
  assert.equal(left.body.view.member, false);
  const doc = s.store.peek(CODE);
  // Again, because the answer was lost; and from someone who was never here at all.
  for (const key of [ANNA, NOBODY]) {
    const again = await s.send(key, 'leave');
    assert.deepEqual([again.statusCode, again.body.ok, again.body.view.member], [200, true, false]);
  }
  assert.deepEqual(s.store.peek(CODE), doc);

  const closed = await s.send(HOST, 'close');
  assert.deepEqual([closed.statusCode, closed.body], [200, { ok: true, view: null }]);
  assert.equal(s.store.peek(CODE), null);
  assert.equal(s.store.size(), 0);
  for (const op of ['close', 'leave']) {
    for (const key of [HOST, ANNA]) {
      const again = await s.send(key, op);
      assert.deepEqual([again.statusCode, again.body], [200, { ok: true, view: null }], `${op} when it is already gone`);
    }
  }
  await s.refused(404, 'ROOM_GONE', HOST, 'read');
  await s.refused(404, 'ROOM_GONE', ANNA, 'join', { seat: 1, name: 'Quinn' });
  await s.refused(404, 'ROOM_GONE', HOST, 'start');
  await s.refused(404, 'ROOM_GONE', HOST, 'act', { action: { kind: 'deal', handNo: 1 } });
  // The code is free again, for anyone.
  const v = await s.ok(ANNA, 'create', { seats: seatsOf('H???') });
  assert.deepEqual([v.host, v.version], [true, 0]);
  assert.deepEqual(s.errors, []);
});

test('a closed table still hands each phone the finished games it sat through, and nothing else, until it expires', async () => {
  const s = await seated(server({ seed: 13 }), 'HABC');
  await playOut(s, [HOST, ANNA, BEN, CLEO], { seed: 6 });
  // Anna goes home after the first game; somebody new takes her seat for the second, which is under way when the host closes.
  await s.ok(ANNA, 'leave');
  await s.ok(NOBODY, 'join', { seat: 1, name: 'Nia' });
  assert.equal((await s.act(HOST, { kind: 'again', gameNo: 1 })).statusCode, 200);
  const before = s.store.peek(CODE);
  const kept = s.table();
  const game1 = T.finished(kept, deviceOf(CLEO));
  assert.deepEqual(game1.map(g => [g.gameId, g.phase, g.sat]), [[`friends-${CODE}-1`, 'over', true]]);
  assert.deepEqual(T.finished(kept, deviceOf(NOBODY)), [], 'the newcomer was not there when the first game ended');

  // Ben is waiting on the table when it closes: he hears at once, with his game.
  const v = await s.ok(BEN, 'read');
  const waiting = s.send(BEN, 'read', { since: v.version, wait: 20 });
  await sleep(15);
  const closed = await s.send(HOST, 'close');
  assert.deepEqual([closed.statusCode, closed.body.ok, closed.body.view, closed.body.games], [200, true, null, T.finished(kept, deviceOf(HOST))]);
  const woke = await waiting;
  assert.deepEqual([woke.statusCode, woke.body.error.code, woke.body.games], [404, 'ROOM_GONE', T.finished(kept, deviceOf(BEN))]);
  assert.equal(s.store.watching(), 0);

  // Kept, marked closed, as a change, and no longer than it would have lasted anyway.
  const doc = s.store.peek(CODE);
  assert.deepEqual([doc.version, doc.expiresAt], [before.version + 1, before.expiresAt]);
  assert.deepEqual([s.table().closed, s.table().closedAt], [true, T0]);

  /* Every request from a phone the table owes a game is "gone", exactly as for a deleted table,
     and carries the games; nobody else is told anything but "gone". */
  const owedGone = async (key, op, extra) => {
    const res = await s.send(key, op, extra);
    assert.deepEqual([res.statusCode, Object.keys(res.body), res.body.error.code], [404, ['error', 'games'], 'ROOM_GONE'], `${op}: ${JSON.stringify(res.body).slice(0, 200)}`);
    assert.deepEqual(res.body.games, T.finished(kept, deviceOf(key)));
    assert.deepEqual(s.store.peek(CODE), doc, `${op} changes nothing`);
    return res.body.games;
  };
  const games = await owedGone(CLEO, 'read');
  assert.deepEqual(games, game1);
  assert.deepEqual(Object.keys(games[0]).sort(), ['endedAt', 'final', 'gameId', 'gameNo', 'how', 'id', 'log', 'member', 'ms', 'phase', 'proto', 'pure', 'sat', 'scores', 'startedAt', 'substituted', 'winner']);
  assert.equal(games[0].pure, true);
  assert.equal(JSON.stringify(games).includes(deviceOf(CLEO)), false, 'no device ids');
  await owedGone(CLEO, 'read', { since: doc.version, wait: 5 });
  await owedGone(ANNA, 'read');
  await owedGone(ANNA, 'join', { seat: 1, name: 'Quinn' });
  await owedGone(CLEO, 'act', { action: { kind: 'deal', handNo: 1, mid: 'late.1' } });
  await owedGone(HOST, 'start');
  await owedGone(HOST, 'seat', { seat: 2, change: { kind: 'bot' } });
  for (const [key, op] of [[ANNA, 'leave'], [BEN, 'close'], [HOST, 'close']]) {
    const res = await s.send(key, op);
    assert.deepEqual([res.statusCode, res.body.ok, res.body.view, res.body.games], [200, true, null, T.finished(kept, deviceOf(key))], `${op} when it is already closed`);
  }
  await s.refused(404, 'ROOM_GONE', NOBODY, 'read');
  await s.refused(404, 'ROOM_GONE', NOBODY, 'act', { action: { kind: 'deal', handNo: 1 } });
  await s.refused(404, 'ROOM_GONE', '9f'.repeat(24), 'read');
  for (const op of ['leave', 'close']) assert.deepEqual((await s.send(NOBODY, op)).body, { ok: true, view: null });
  // The code is not given out again while the table still owes anything, not even to its own host.
  await s.refused(409, 'CODE_TAKEN', HOST, 'create', { seats: seatsOf('H???') });
  await s.refused(409, 'CODE_TAKEN', NOBODY, 'create', { seats: seatsOf('H???') });

  // Once it would have expired it is gone like any other table, and the code is free.
  s.clock.at = doc.expiresAt;
  await s.refused(404, 'ROOM_GONE', CLEO, 'read');
  assert.deepEqual((await s.send(CLEO, 'close')).body, { ok: true, view: null });
  assert.deepEqual((await s.ok(NOBODY, 'create', { seats: seatsOf('H???') })).version, 0);
  assert.deepEqual(s.errors, []);
});

test('a table closed before any game has finished is deleted outright', async () => {
  const s = await seated(server({ seed: 17 }), 'HAbb');
  await playOut(s, [HOST, ANNA], { seed: 3, until: v => v.handNo >= 2 });
  assert.notEqual(s.table().game.phase, 'over');
  assert.deepEqual((await s.send(HOST, 'close')).body, { ok: true, view: null });
  assert.equal(s.store.peek(CODE), null);
  await s.refused(404, 'ROOM_GONE', ANNA, 'read');
  assert.equal((await s.ok(BEN, 'create', { seats: seatsOf('H???') })).version, 0);
});

test('a table lasts a week from its last change, and then it is not there', async () => {
  const s = await seated(server(), 'HA?b', { start: false });
  const made = s.store.peek(CODE);
  assert.equal(made.expiresAt, T0 + 7 * DAY);
  // Six days on, somebody sits down: a week from then.
  s.clock.at = T0 + 6 * DAY;
  await s.ok(HOST, 'read');
  assert.equal(s.store.peek(CODE).expiresAt, T0 + 7 * DAY, 'looking is not a change');
  await s.ok(BEN, 'join', { seat: 2, name: 'Ben' });
  assert.equal(s.store.peek(CODE).expiresAt, T0 + 13 * DAY);
  s.clock.at = T0 + 13 * DAY - 1;
  assert.equal((await s.ok(HOST, 'read')).seats[2].name, 'Ben');

  s.clock.at = T0 + 13 * DAY;
  assert.ok(s.store.peek(CODE), 'the store still holds it');
  await s.refused(404, 'ROOM_GONE', HOST, 'read');
  await s.refused(404, 'ROOM_GONE', HOST, 'read', { since: s.store.peek(CODE).version, wait: 5 });
  await s.refused(404, 'ROOM_GONE', CLEO, 'join', { seat: 2, name: 'Cleo' });
  await s.refused(404, 'ROOM_GONE', HOST, 'start');
  await s.refused(404, 'ROOM_GONE', HOST, 'seat', { seat: 2, change: { kind: 'bot' } });
  await s.refused(404, 'ROOM_GONE', HOST, 'act', { action: { kind: 'deal', handNo: 1 } });
  for (const [key, op] of [[ANNA, 'leave'], [ANNA, 'close'], [HOST, 'close']]) {
    const res = await s.send(key, op);
    assert.deepEqual([res.statusCode, res.body], [200, { ok: true, view: null }]);
  }
  // Someone else may now use the code. What was there is replaced.
  const v = await s.ok(CLEO, 'create', { seats: seatsOf('H???') });
  assert.deepEqual([v.host, v.version, v.seats[0].name, v.seats[1].open], [true, 0, 'Pat', true]);
  assert.equal(s.store.peek(CODE).expiresAt, T0 + 20 * DAY);
  assert.equal((await s.ok(HOST, 'read')).member, false, 'the old host is a stranger at the new table');
});

/* ---------- anything at all ---------- */

test('thousands of requests, sensible and senseless, alone and colliding: never a fault, never a leak, never a stuck bot', async () => {
  // FRIEND_ROOM_FUZZ_SEED=n tries another run of the dice.
  const seed = Number(process.env.FRIEND_ROOM_FUZZ_SEED) || 4242;
  const s = server({ seed: seed + 61 });
  const dice = A.mulberry32(seed);
  const roll = n => Math.floor(dice() * n);
  const any = list => list[roll(list.length)];
  const keys = [HOST, ANNA, BEN, CLEO, NOBODY];
  const names = ['Pat', 'Quinn', 'Rae', 'Sol', 'pat', 'You', '', '   ', 'A very long name indeed', 7, null, 'Robin'];
  const kinds = ['here', 'open', 'bot', 'bot', 'open', 'robot'];
  const statuses = {};
  let games = 0;
  let midNo = 0;

  /* A move that is legal for this phone right now, when it has one. */
  function sensible(view) {
    if (view.phase === 'scored') return { kind: 'deal', handNo: view.handNo };
    if (view.phase === 'over') return { kind: 'again', gameNo: view.gameNo };
    const seat = view.actor;
    if (seat < 0 || !view.seats[seat].mine) return null;
    const G = Shadow.build(view, seat);
    if (view.phase === 'bid') {
      const o = E.bidOptions(G);
      return { kind: 'bid', seat, amount: o.canPass && dice() < 0.7 ? null : o.min + 5 * roll(3) };
    }
    if (view.phase === 'nest') {
      const trump = roll(4);
      const plan = E.discardPlan(G.hands[0], trump);
      return { kind: 'nest', seat, trump, discards: plan.locked.concat(plan.pool.slice(0, plan.pick)) };
    }
    return { kind: 'play', seat, card: any(E.legalPlays(G, 0)) };
  }
  const sensibleish = () => ({ kind: 'deal', handNo: 1, mid: 'z' + ++midNo });
  const nonsense = () => any([
    { kind: 'bid', seat: roll(5) - 1, amount: any([null, 5, 50, 52, 180, 185, -5, '50', 1e9]) },
    { kind: 'play', seat: roll(4), card: any([roll(57), 57, -1, 2.5, '3', null]) },
    { kind: 'nest', seat: roll(4), trump: any([0, 1, 2, 3, 4, -1, 'red']), discards: any([[0, 1, 2, 3, 4], [1, 1, 1, 1, 1], [], 'all', [roll(57), roll(57), roll(57), roll(57), roll(57)]]) },
    { kind: 'deal', handNo: any([0, 1, 2, 99, '1', null]) },
    { kind: 'again', gameNo: any([0, 1, 2, null]) },
    { kind: any(['', 'undo', 'constructor', '__proto__']) },
    null,
    'play',
    [],
  ]);

  let tombstones = 0;
  async function request() {
    const key = any(keys);
    const pick = roll(100);
    const stored = s.store.peek(CODE);
    if (stored && stored.expiresAt > s.clock.at && JSON.parse(stored.json).closed === true) {
      // Closed with a finished game in it: gone for everyone, and what is owed only to those owed it.
      tombstones += 1;
      const kept = JSON.parse(stored.json);
      const res = await s.send(key, any(['read', 'join', 'start', 'act']), { seat: 1, name: 'Zed', action: sensibleish() });
      assert.deepEqual([res.statusCode, res.body.error.code, res.body.games || []], [404, 'ROOM_GONE', T.finished(kept, deviceOf(key))]);
      assert.deepEqual(s.store.peek(CODE), stored);
      // A week later it has expired, and the code can be used again.
      s.clock.at = stored.expiresAt;
      return res;
    }
    const exists = !!stored;
    if (!exists || pick < 2) {
      if (!exists) games += 1;
      const mix = [any(kinds), any(kinds), any(kinds), any(kinds)];
      if (dice() < 0.8) mix[roll(4)] = 'here';
      const used = ['Pat', 'Quinn', 'Rae', 'Sol'];
      return s.send(exists ? key : HOST, 'create', { seats: mix.map((kind, i) => ({ kind, name: dice() < 0.9 ? used[i] : any(names) })), mustWinByBid: any([true, false, 'yes', undefined]) });
    }
    if (pick < 14) return s.send(key, 'join', { seat: dice() < 0.9 ? roll(4) : any([-1, 4, '1', null, 1.5]), name: any(names) });
    // Only the host may do these two, so mostly it is the host who tries.
    const boss = dice() < 0.7 ? HOST : key;
    if (pick < 24) return s.send(boss, 'seat', { seat: dice() < 0.9 ? roll(4) : any([-1, 4, null]), change: any([{ kind: 'bot' }, { kind: 'open' }, { kind: 'here', name: any(names) }, { kind: 'bot', name: any(names) }, null, 'bot', { kind: 'x' }]) });
    if (pick < 32) return s.send(boss, 'start');
    if (pick < 35) return s.send(key, 'leave');
    if (pick < 36 && dice() < 0.15) return s.send(key, 'close');
    if (pick < 46) return s.send(key, 'read', dice() < 0.3 ? { since: roll(5), wait: 0 } : undefined);
    // Mostly: whoever is to act makes a legal move from what their own phone shows.
    const view = (await s.send(key, 'read')).body.view;
    if (!view) return s.send(key, 'read');
    let actorKey = key;
    let actorView = view;
    if (dice() < 0.9 && view.actor >= 0 && !view.seats[view.actor].mine) {
      for (const k of keys) {
        const v = (await s.send(k, 'read')).body.view;
        if (v && v.seats[view.actor].mine) {
          actorKey = k;
          actorView = v;
        }
      }
    }
    const move = dice() < 0.9 ? sensible(actorView) : nonsense();
    const action = move && typeof move === 'object' && !Array.isArray(move) && dice() < 0.8 ? Object.assign({ mid: 'f' + ++midNo, at: dice() < 0.9 ? actorView.seq : roll(200) }, move) : move;
    const sending = [s.send(actorKey, 'act', { action })];
    // Sometimes the same tap goes out twice at once, or somebody else moves at the same instant.
    if (dice() < 0.1) sending.push(s.send(actorKey, 'act', { action }));
    if (dice() < 0.1) sending.push(s.send(any(keys), 'act', { action: nonsense() }));
    if (dice() < 0.05) sending.push(s.send(HOST, 'seat', { seat: roll(4), change: any([{ kind: 'bot' }, { kind: 'open' }]) }));
    return Promise.all(sending);
  }

  let overs = 0;
  let hands = 0;
  let lastHand = 0;
  for (let n = 0; n < 9000; n++) {
    if (n % 500 === 0) s.clock.at += 60000;
    const results = [].concat(await request());
    for (const res of results) {
      statuses[res.statusCode] = (statuses[res.statusCode] || 0) + 1;
      assert.ok([200, 400, 403, 404, 409].includes(res.statusCode), `request ${n}: ${res.statusCode} ${JSON.stringify(res.body)}`);
      if (res.statusCode !== 200) assert.equal(typeof res.body.error.code, 'string');
    }
    assert.deepEqual(s.errors, [], `request ${n}`);
    const doc = s.store.peek(CODE);
    if (!doc) continue;
    const table = JSON.parse(doc.json);
    if (table.closed === true) continue;
    assert.equal(doc.version, table.version);
    assert.equal(T.botTurn(table), -1, `request ${n}: a bot was left to move`);
    assert.ok(table.seats.some(x => x.kind === 'human'));
    const g = table.game;
    if (g.phase === 'over') overs += 1;
    hands = Math.max(hands, 0) + (g.handNo > lastHand ? 1 : 0);
    lastHand = g.handNo;
    if (g.phase !== 'idle') {
      const cards = [].concat(g.hands[0], g.hands[1], g.hands[2], g.hands[3], g.nest, g.buried, g.trick.map(x => x.c));
      for (const t of g.tricks) for (const play of t.plays) cards.push(play.c);
      assert.deepEqual(sorted(cards), DECK, `request ${n}: the deck`);
    }
    if (n % 7 === 0) {
      for (const key of keys) {
        const view = (await s.send(key, 'read')).body.view;
        assertNoLeak(view, table, key, `request ${n}`);
        view.seats.forEach((seat, me) => {
          if (seat.mine) assertShadow(view, table, me, `request ${n}, seat ${me}`);
        });
      }
    }
  }
  if (process.env.FRIEND_ROOM_FUZZ_STATS) console.log(JSON.stringify({ statuses, games, overs, hands, tombstones, moves: midNo }));
  assert.ok(statuses[200] > 1500 && statuses[400] > 50 && statuses[403] > 50 && statuses[409] > 50, JSON.stringify(statuses));
  assert.ok(overs > 0 && hands > 10, `games were played to the end (${games} tables, ${hands} hands, ${JSON.stringify(statuses)})`);
});

/* ---------- waiting for news ---------- */

test('a waiting read answers the moment another phone changes the table, and lets go of its watcher', async () => {
  const s = await seated(server(), 'HA?b', { start: false });
  const v = await s.ok(ANNA, 'read');
  let answered = false;
  const started = Date.now();
  const waiting = s.send(ANNA, 'read', { since: v.version, wait: 20 });
  waiting.then(() => {
    answered = true;
  });
  await sleep(40);
  assert.equal(answered, false, 'held while nothing changes');
  assert.equal(s.store.watching(CODE), 1);
  await s.ok(BEN, 'join', { seat: 2, name: 'Ben' });
  const res = await waiting;
  assert.ok(Date.now() - started < 2000, 'well before the 20 seconds were up');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.view.version, v.version + 1);
  assert.equal(res.body.view.seats[2].name, 'Ben');
  assert.equal(res.body.view.member, true);
  assert.equal(s.store.watching(), 0);
});

test('four phones wait on one table: one move wakes them all, each with its own view', async () => {
  const s = await seated(server({ seed: 29 }), 'HABC');
  const keys = [HOST, ANNA, BEN, CLEO];
  const v = await s.ok(HOST, 'read');
  const waiting = keys.map(k => s.send(k, 'read', { since: v.version, wait: 20 }));
  await sleep(20);
  assert.equal(s.store.watching(CODE), 4);
  const seat = v.actor;
  const moved = await s.act(keys[seat], { kind: 'bid', seat, amount: 50, at: v.seq });
  assert.equal(moved.statusCode, 200);
  const answers = await Promise.all(waiting);
  const table = s.table();
  answers.forEach((res, i) => {
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.view.version, v.version + 1);
    assert.deepEqual(res.body.view.seats.map(x => x.mine), [0, 1, 2, 3].map(p => p === i));
    assertNoLeak(res.body.view, table, keys[i], `phone ${i}`);
  });
  assert.equal(s.store.watching(), 0);
});

test('a waiting read gives up when the time is up, with the table as it was', async () => {
  const s = await seated(server(), 'HA?b', { start: false });
  const v = await s.ok(HOST, 'read');
  const started = Date.now();
  const res = await s.send(HOST, 'read', { since: v.version, wait: 0.08 });
  const took = Date.now() - started;
  assert.ok(took >= 70 && took < 1500, `${took} ms`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.view, v);
  assert.equal(s.store.watching(), 0);
  // A device that is behind is answered at once, however long it offered to wait.
  const t1 = Date.now();
  const behind = await s.send(HOST, 'read', { since: v.version - 1, wait: 20 });
  assert.ok(Date.now() - t1 < 500);
  assert.deepEqual(behind.body.view, v);
  assert.deepEqual(s.errors, []);
});

test('the wait is capped at 25 seconds whatever is asked for', async t => {
  const s = await seated(server(), 'HA?b', { start: false });
  const v = await s.ok(HOST, 'read');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let answered = false;
  const waiting = s.send(HOST, 'read', { since: v.version, wait: 9999 });
  waiting.then(() => {
    answered = true;
  });
  for (let i = 0; i < 5; i++) await turn();
  assert.equal(s.store.watching(CODE), 1);
  t.mock.timers.tick(24999);
  for (let i = 0; i < 5; i++) await turn();
  assert.equal(answered, false);
  t.mock.timers.tick(1);
  const res = await waiting;
  assert.deepEqual(res.body.view, v);
  assert.equal(s.store.watching(), 0);
  assert.deepEqual(s.errors, [], 'a quiet 25 seconds is not a broken watch');
});

test('a waiting read is dropped when the phone hangs up', async () => {
  const s = await seated(server(), 'HA?b', { start: false });
  const v = await s.ok(HOST, 'read');
  for (const hangUp of [w => w.res.emit('close'), w => w.req.emit('error', new Error('aborted')), w => w.req.emit('aborted')]) {
    const started = Date.now();
    const waiting = s.send(HOST, 'read', { since: v.version, wait: 20 });
    await sleep(15);
    assert.equal(s.store.watching(CODE), 1);
    hangUp(waiting);
    await waiting;
    assert.ok(Date.now() - started < 1500, 'released at once');
    assert.equal(s.store.watching(), 0);
  }
  // Hanging up after the answer is not an event anybody is waiting for.
  const done = await s.send(HOST, 'read');
  done.emit('close');
  assert.deepEqual(s.errors, []);
});

test('the table is closed, or recreated, while somebody waits on it', async () => {
  const s = await seated(server(), 'HA?b', { start: false });
  const v = await s.ok(ANNA, 'read');
  const waiting = s.send(ANNA, 'read', { since: v.version, wait: 20 });
  await sleep(15);
  await s.send(HOST, 'close');
  const res = await waiting;
  assert.deepEqual([res.statusCode, res.body.error.code], [404, 'ROOM_GONE']);
  assert.equal(s.store.watching(), 0);

  // Closed and set up again under the same code, landing on the very version the phone was waiting at.
  await s.ok(HOST, 'create', { seats: seatsOf('H???') });
  const zero = await s.ok(HOST, 'read');
  assert.equal(zero.version, 0);
  const second = s.send(HOST, 'read', { since: 0, wait: 20 });
  await sleep(15);
  await s.send(HOST, 'close');
  await s.ok(BEN, 'create', { seats: seatsOf('?H??') });
  const after = await second;
  assert.equal(after.statusCode, 200);
  assert.deepEqual([after.body.view.version, after.body.view.member, after.body.view.seats[1].name], [0, false, 'Quinn']);
  assert.equal(s.store.watching(), 0);
});

test('a store that cannot watch: the wait falls back to asking, and still hears the change', async () => {
  for (const kind of ['silent', 'fails', 'throws']) {
    const store = Rooms.memoryStore();
    let watches = 0;
    let released = 0;
    store.watch = (id, onChange, onError) => {
      watches += 1;
      if (kind === 'throws') throw new Error('no streams here');
      if (kind === 'fails') setImmediate(() => onError(new Error('stream broke')));
      return () => {
        released += 1;
      };
    };
    const s = await seated(server({ store, handler: { watchGraceMs: 30, pollMs: 15, deafMs: 60000 } }), 'HA?b', { start: false });
    const v = await s.ok(HOST, 'read');
    const started = Date.now();
    const waiting = s.send(HOST, 'read', { since: v.version, wait: 20 });
    await sleep(80);
    await s.ok(BEN, 'join', { seat: 2, name: 'Ben' });
    const res = await waiting;
    assert.ok(Date.now() - started < 2000, kind);
    assert.equal(res.body.view.version, v.version + 1, kind);
    assert.equal(watches, 1, kind);
    assert.equal(released, kind === 'throws' ? 0 : 1, `${kind}: the dead watcher was let go`);
    assert.equal(s.errors.length, 1, `${kind}: said once in the log`);
    assert.match(s.errors[0], /polling instead/);

    // For the next minute nobody tries the watch again; the wait still works, and still ends on time.
    const next = await s.send(HOST, 'read', { since: v.version + 1, wait: 0.05 });
    assert.equal(next.body.view.version, v.version + 1);
    const third = s.send(HOST, 'read', { since: v.version + 1, wait: 20 });
    await sleep(20);
    await s.send(HOST, 'close');
    assert.equal((await third).statusCode, 404);
    assert.equal(watches, 1, kind);
    assert.equal(s.errors.length, 1);
  }
});

/* ---------- the HTTP door ---------- */

test('only the app\'s own pages may call, and a preflight is answered once a day', async () => {
  const s = server();
  const call = async o => {
    const req = mockRequest(Object.assign({ body: JSON.stringify({ proto: 1, op: 'read', id: CODE, key: HOST }) }, o));
    const res = mockResponse();
    await s.handler(req, res);
    return res;
  };
  const env = { VERCEL_ENV: process.env.VERCEL_ENV, FRIEND_ROOM_ALLOWED_ORIGINS: process.env.FRIEND_ROOM_ALLOWED_ORIGINS };
  try {
    delete process.env.FRIEND_ROOM_ALLOWED_ORIGINS;
    process.env.VERCEL_ENV = 'production';
    for (const origin of ['https://marvj69.github.io', 'https://rook-score.vercel.app']) {
      const res = await call({ origin });
      assert.equal(res.statusCode, 404, 'allowed in, and then there is no such table');
      assert.equal(res.headers['access-control-allow-origin'], origin);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers.vary, 'Origin');
    }
    for (const origin of ['https://evil.example', 'http://localhost:3000', null]) {
      const res = await call({ origin });
      assert.deepEqual([res.statusCode, res.body.error.code], [403, 'ORIGIN_NOT_ALLOWED'], String(origin));
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    }
    assert.equal(s.store.size(), 0);

    const preflight = await call({ method: 'OPTIONS', origin: 'https://marvj69.github.io', body: undefined });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.ended, true);
    assert.equal(preflight.body, undefined);
    assert.equal(preflight.headers['access-control-max-age'], '86400');
    assert.equal(preflight.headers['access-control-allow-origin'], 'https://marvj69.github.io');
    assert.match(preflight.headers['access-control-allow-methods'], /POST/);
    assert.match(preflight.headers['access-control-allow-headers'], /Content-Type/);

    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await call({ method });
      assert.deepEqual([res.statusCode, res.body.error.code, res.headers.allow], [405, 'METHOD_NOT_ALLOWED', 'POST, OPTIONS']);
    }

    // Local development, and an origin named in the environment.
    process.env.VERCEL_ENV = 'development';
    assert.equal((await call({ origin: 'http://localhost:3000' })).statusCode, 404);
    assert.equal((await call({ origin: 'http://192.168.1.20:3000' })).statusCode, 403);
    process.env.FRIEND_ROOM_ALLOWED_ORIGINS = 'http://192.168.1.20:3000, https://example.test';
    assert.equal((await call({ origin: 'http://192.168.1.20:3000' })).statusCode, 404);
    assert.equal((await call({ origin: 'https://marvj69.github.io' })).statusCode, 404, 'the app\'s own origins stay allowed');
  } finally {
    for (const k of Object.keys(env)) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
  }
});

test('the body: text, an object, bytes or a stream; never too big, never not JSON', async () => {
  const s = server();
  const body = { proto: 1, op: 'create', id: CODE, key: HOST, seats: seatsOf('H???') };
  const call = async (o, feed) => {
    const req = mockRequest(o);
    const res = mockResponse();
    const done = s.handler(req, res);
    if (feed) feed(req);
    await done;
    return res;
  };
  const text = JSON.stringify(body);
  // As the page sends it, as a platform may have parsed it, as bytes, and straight off the wire.
  assert.equal((await call({ body: text })).statusCode, 200);
  assert.equal((await call({ body, contentType: 'application/json' })).statusCode, 200);
  assert.equal((await call({ body: Buffer.from(text) })).statusCode, 200);
  const streamed = await call({}, req => {
    req.emit('data', Buffer.from(text.slice(0, 20)));
    req.emit('data', text.slice(20));
    req.emit('end');
  });
  assert.equal(streamed.statusCode, 200);
  assert.equal(streamed.body.view.id, CODE);

  const bad = async (o, feed) => {
    const res = await call(o, feed);
    assert.deepEqual([res.statusCode, res.body.error.code], [400, 'BAD_REQUEST'], JSON.stringify(o).slice(0, 80));
    return res;
  };
  for (const junk of ['', '   ', '{', 'null', '[]', '"read"', '42', 'proto=1&op=read', text + '}']) await bad({ body: junk });
  for (const junk of [[], [body], 42, true]) await bad({ body: junk });
  await bad({}, req => req.emit('end'));
  await bad({}, req => req.emit('error', new Error('socket hang up')));
  // A platform that throws when asked for a body it could not parse.
  const req = mockRequest({});
  Object.defineProperty(req, 'body', {
    get() {
      throw new Error('Invalid JSON');
    },
  });
  const res = mockResponse();
  await s.handler(req, res);
  assert.deepEqual([res.statusCode, res.body.error.code], [400, 'BAD_REQUEST']);
  // A body already used up by something upstream is an empty body, not a request that hangs.
  const spent = mockRequest({});
  spent.complete = true;
  const spentRes = mockResponse();
  await s.handler(spent, spentRes);
  assert.equal(spentRes.statusCode, 400);

  // Too big, measured before it is parsed: by its declared length, as text, as bytes, on the stream, as an object.
  const big = JSON.stringify(Object.assign({}, body, { pad: 'x'.repeat(8200) }));
  let parsed = 0;
  const parse = JSON.parse;
  JSON.parse = (...args) => {
    parsed += 1;
    return parse(...args);
  };
  try {
    assert.match((await bad({ body: text, headers: { 'content-length': '8193' } })).body.error.message, /too large/);
    assert.match((await bad({ body: big })).body.error.message, /too large/);
    assert.match((await bad({ body: Buffer.from(big) })).body.error.message, /too large/);
    assert.match((await bad({ body: 'é'.repeat(4097) })).body.error.message, /too large/, 'bytes, not characters');
    let destroyed = false;
    const overflow = await bad({}, r => {
      r.destroy = () => {
        destroyed = true;
      };
      r.emit('data', Buffer.alloc(5000, 32));
      r.emit('data', Buffer.alloc(5000, 32));
      r.emit('end');
    });
    assert.match(overflow.body.error.message, /too large/);
    assert.equal(destroyed, true);
    assert.equal(parsed, 0, 'nothing oversized was parsed');
  } finally {
    JSON.parse = parse;
  }
  assert.match((await bad({ body: JSON.parse(big), contentType: 'application/json' })).body.error.message, /too large/);
  assert.equal((await call({ body: JSON.stringify(Object.assign({}, body, { pad: 'x'.repeat(7000) })) })).statusCode, 200, 'just under the limit is fine');
  assert.deepEqual(s.errors, []);
});

test('rate limits: generous for a table of phones, strict for setting tables up and for guessing codes', async () => {
  // As shipped: four phones behind one address, each asking again after every change, are never refused.
  const real = server({ handler: { limits: undefined } });
  await seated(real, 'HABC');
  for (let i = 0; i < 250; i++) {
    for (const key of [HOST, ANNA, BEN, CLEO]) assert.equal((await real.send(key, 'read')).statusCode, 200);
  }
  assert.deepEqual(defaultHandler.DEFAULT_LIMITS.general, { windowMs: 60000, max: 1200 });
  // ... but not without end.
  let last;
  for (let i = 0; i < 300; i++) last = await real.send(HOST, 'read');
  assert.deepEqual([last.statusCode, last.body.error.code], [429, 'RATE_LIMITED']);
  assert.ok(Number(last.headers['retry-after']) >= 1 && Number(last.headers['retry-after']) <= 60);
  assert.equal(last.headers['access-control-expose-headers'], 'Retry-After');
  assert.equal((await real.send(HOST, 'read', null, { ip: '10.9.9.9' })).statusCode, 200, 'another address is not affected');
  real.handler.resetRateLimits();
  assert.equal((await real.send(HOST, 'read')).statusCode, 200);

  // Setting up tables.
  const s = server({ handler: { limits: { general: ROOMY.general, create: { windowMs: 60000, max: 3 }, miss: { windowMs: 60000, max: 5 } } } });
  const codes = ['AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD'];
  const made = [];
  for (const id of codes) made.push(await s.send(HOST, 'create', { id, seats: seatsOf('H???') }));
  assert.deepEqual(made.map(r => r.statusCode), [200, 200, 200, 429]);
  assert.equal(made[3].body.error.code, 'RATE_LIMITED');
  assert.ok(Number(made[3].headers['retry-after']) >= 1);
  assert.equal(s.store.size(), 3);
  assert.equal((await s.send(HOST, 'read', { id: 'AAAAAA' })).statusCode, 200, 'the tables that exist still work');

  // Guessing codes: after five misses the address is turned away before anything is looked up.
  let gets = 0;
  const get = s.store.get;
  s.store.get = id => {
    gets += 1;
    return get(id);
  };
  const guesses = [];
  for (const id of ['EEEEEE', 'FFFFFF', 'GGGGGG', 'HHHHHH', 'JJJJJJ', 'KKKKKK', 'AAAAAA']) guesses.push(await s.send(NOBODY, 'read', { id }));
  assert.deepEqual(guesses.map(r => r.statusCode), [404, 404, 404, 404, 404, 429, 429], 'even a table that exists is not shown to a guesser');
  assert.equal(gets, 5);
  assert.ok(Number(guesses[6].headers['retry-after']) >= 1);
  assert.equal((await s.send(NOBODY, 'read', { id: 'AAAAAA' }, { ip: '10.7.7.7' })).statusCode, 200);
});

test('when something breaks it is a 503 with the real reason in the log, never a 400', async () => {
  const store = Rooms.memoryStore();
  const s = await seated(server({ store }), 'HA?b', { start: false });
  const fine = { get: store.get, update: store.update };

  store.get = async () => {
    throw Object.assign(new Error('RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 });
  };
  let res = await s.send(HOST, 'read');
  assert.deepEqual([res.statusCode, res.body], [503, { error: { code: 'UNAVAILABLE', message: Rooms.MESSAGES.UNAVAILABLE } }]);
  assert.match(s.errors[0], /read failed/);
  assert.match(s.errors[0], /RESOURCE_EXHAUSTED: Quota exceeded/);
  assert.match(s.errors[0], /code 8/);
  store.get = fine.get;

  store.update = async () => {
    throw new Error('Could not load the default credentials');
  };
  res = await s.send(BEN, 'join', { seat: 2, name: 'Ben' });
  assert.deepEqual([res.statusCode, res.body.error.code], [503, 'UNAVAILABLE']);
  assert.match(s.errors[1], /join failed.*Could not load the default credentials/s);
  store.update = fine.update;

  // A stored table nobody can read is our problem, not a bad request.
  const doc = store.peek(CODE);
  store.put(CODE, { json: '{"seats":', version: doc.version, expiresAt: doc.expiresAt });
  for (const [key, op, extra] of [[HOST, 'read'], [BEN, 'join', { seat: 2, name: 'Ben' }], [HOST, 'start'], [HOST, 'close'], [ANNA, 'create', { seats: seatsOf('H???') }]]) {
    res = await s.send(key, op, extra);
    assert.deepEqual([res.statusCode, res.body.error.code], [503, 'UNAVAILABLE'], op);
  }
  store.put(CODE, { json: '[]', version: doc.version, expiresAt: doc.expiresAt });
  assert.equal((await s.send(HOST, 'read')).statusCode, 503);
  assert.equal(s.errors.length, 8);
  store.put(CODE, doc);

  // A fault inside the rules (here: dice that roll a 1) undoes the request and is not blamed on the player.
  const broken = await seated(server({ handler: { rng: () => 1 } }), 'HA?b', { start: false });
  await broken.ok(HOST, 'seat', { seat: 2, change: { kind: 'bot' } });
  const before = broken.store.peek(CODE);
  res = await broken.send(HOST, 'start');
  assert.deepEqual([res.statusCode, res.body.error.code], [503, 'UNAVAILABLE']);
  assert.match(broken.errors[0], /start failed.*The dice rolled 1/s);
  assert.deepEqual(broken.store.peek(CODE), before);

  // Something that is not even an Error, thrown from deep inside.
  store.update = async () => {
    throw undefined;
  };
  res = await s.send(HOST, 'start');
  assert.equal(res.statusCode, 503);
  store.update = fine.update;
  assert.equal((await s.send(HOST, 'read')).statusCode, 200, 'and it works again once the fault has passed');
});

test('with no credentials the real endpoint says so at once, and says why in the log', async t => {
  const names = ['FRIEND_ROOM_CREDENTIALS', 'GOOGLE_APPLICATION_CREDENTIALS', 'FIRESTORE_EMULATOR_HOST', 'FIREBASE_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT'];
  const saved = {};
  for (const name of names) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const call = async (extra, ip) => {
    const req = mockRequest({ ip: ip || '10.5.5.5', body: JSON.stringify(Object.assign({ proto: 1, op: 'read', id: CODE, key: HOST }, extra)) });
    const res = mockResponse();
    await defaultHandler(req, res);
    return res;
  };
  try {
    defaultHandler.resetRateLimitsForTests();
    const started = Date.now();
    for (let i = 0; i < 3; i++) {
      const res = await call();
      assert.deepEqual([res.statusCode, res.body], [503, { error: { code: 'NOT_CONFIGURED', message: Rooms.MESSAGES.NOT_CONFIGURED } }]);
    }
    assert.ok(Date.now() - started < 500, 'no waiting for Google to look for credentials');
    assert.equal(logged.length, 1, 'said once, not on every poll');
    assert.match(logged[0], /not configured.*FRIEND_ROOM_CREDENTIALS/);
    // A project id alone is not credentials (this is how production stood before the key was added).
    process.env.FIREBASE_PROJECT_ID = 'demo-rook-friends';
    assert.equal((await call()).body.error.code, 'NOT_CONFIGURED');

    // Credentials that are not a key file.
    for (const [value, why] of [['{not json', /not valid JSON/], ['bm90IGpzb24=', /not valid JSON/], ['{"type":"service_account"}', /client_email and private_key/], ['{"client_email":"a@b.c","private_key":7}', /client_email and private_key/], ['[1,2]', /not valid JSON/]]) {
      process.env.FRIEND_ROOM_CREDENTIALS = value;
      logged.length = 0;
      defaultHandler.resetRateLimitsForTests();
      const res = await call();
      assert.deepEqual([res.statusCode, res.body.error.code], [503, 'NOT_CONFIGURED'], value);
      assert.equal(logged.length, 1);
      assert.match(logged[0], why);
      assert.ok(!logged[0].includes(value), 'what was in the variable is not copied to the log');
    }
    // A key, but no project to use it on.
    delete process.env.FIREBASE_PROJECT_ID;
    process.env.FRIEND_ROOM_CREDENTIALS = JSON.stringify({ client_email: 'rooms@example.iam.gserviceaccount.com', private_key: 'k' });
    logged.length = 0;
    defaultHandler.resetRateLimitsForTests();
    assert.equal((await call()).body.error.code, 'NOT_CONFIGURED');
    assert.match(logged[0], /no project id/);

    // Refusals that need no store still come first: the caller, and the shape of the request.
    assert.equal((await call({}, '10.5.5.6')).statusCode, 503);
    const req = mockRequest({ origin: 'https://evil.example', body: '{}' });
    const res = mockResponse();
    await defaultHandler(req, res);
    assert.equal(res.body.error.code, 'ORIGIN_NOT_ALLOWED');

    // With a whole key and a project, a store is built (nothing is contacted until it is used), once.
    const key = { project_id: 'demo-rook-friends', client_email: 'rooms@example.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n' };
    for (const value of [JSON.stringify(key), Buffer.from(JSON.stringify(key)).toString('base64')]) {
      process.env.FRIEND_ROOM_CREDENTIALS = value;
      const store = defaultHandler.configuredStore();
      assert.deepEqual(['get', 'update', 'watch'].map(k => typeof store[k]), ['function', 'function', 'function']);
      assert.equal(defaultHandler.configuredStore(), store);
    }
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    defaultHandler.resetRateLimitsForTests();
  }
});

/* ---------- a real server on a real socket ---------- */

test('on a plain Node server: text/plain in, JSON out, a wait is held, and a dropped connection frees it', async () => {
  const store = Rooms.memoryStore();
  const handler = createHandler({ store, limits: ROOMY, aiOptions: QUICK });
  const srv = http.createServer((req, res) => {
    handler(req, res);
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const origin = `http://localhost:${port}`;
  const env = process.env.VERCEL_ENV;
  delete process.env.VERCEL_ENV;
  const post = (body, o = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/friend-room', method: 'POST', agent: false, headers: { Origin: origin, 'Content-Type': 'text/plain;charset=UTF-8' } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', o.dropped ? () => resolve(null) : reject);
    req.end(JSON.stringify(Object.assign({ proto: 1, id: CODE }, body)));
    if (o.hold) o.hold(req);
  });
  try {
    const made = await post({ op: 'create', key: HOST, seats: seatsOf('H?bb') });
    assert.equal(made.status, 200);
    assert.match(made.headers['content-type'], /application\/json/);
    assert.equal(made.headers['access-control-allow-origin'], origin);
    assert.equal(made.headers['cache-control'], 'no-store');
    const v = made.body.view;

    // Held for as long as was asked: reading the body to its end does not count as hanging up.
    const t1 = Date.now();
    const quiet = await post({ op: 'read', key: HOST, since: v.version, wait: 0.3 });
    assert.ok(Date.now() - t1 >= 280, `${Date.now() - t1} ms`);
    assert.deepEqual(quiet.body.view, v);

    // Woken by another phone.
    const waiting = post({ op: 'read', key: HOST, since: v.version, wait: 20 });
    await until(() => store.watching(CODE) === 1, 'the request to be waiting');
    const joined = await post({ op: 'join', key: ANNA, seat: 1, name: 'Quinn' });
    assert.equal(joined.status, 200);
    const woke = await waiting;
    assert.equal(woke.body.view.seats[1].name, 'Quinn');
    assert.equal(store.watching(), 0);

    // The phone goes away mid-wait: the watcher is freed long before the 20 seconds are up.
    let client;
    const dropped = post({ op: 'read', key: HOST, since: woke.body.view.version, wait: 20 }, { dropped: true, hold: r => (client = r) });
    await until(() => store.watching(CODE) === 1, 'the request to be waiting');
    const droppedAt = Date.now();
    client.destroy();
    await dropped;
    await until(() => store.watching() === 0, 'the watcher to be let go');
    assert.ok(Date.now() - droppedAt < 3000, 'long before the 20 seconds were up');

    // And a whole deal with the crypto dice the server really uses.
    const started = await post({ op: 'start', key: HOST });
    assert.equal(started.status, 200);
    const table = JSON.parse(store.peek(CODE).json);
    const g = table.game;
    assert.deepEqual(sorted([].concat(g.hands[0], g.hands[1], g.hands[2], g.hands[3], g.nest, g.buried, g.trick.map(x => x.c))), DECK);
    assert.equal((await post({ op: 'read', key: NOBODY, id: 'ZZZZ22' })).status, 404);
  } finally {
    if (env === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = env;
    await new Promise(resolve => srv.close(resolve));
  }
});

/* ---------- the pieces underneath ---------- */

test('the dice for the deal come from the operating system and never roll a 1', () => {
  const seen = new Set();
  for (let i = 0; i < 20000; i++) {
    const x = Rooms.cryptoRng();
    assert.ok(x >= 0 && x < 1);
    seen.add(Math.floor(x * 57));
  }
  assert.equal(seen.size, 57);
  // Two tables set up the same way are dealt differently.
  const deal = () => {
    const table = T.create({ id: CODE, host: 'h', seats: seatsOf('Hbbb') });
    T.start(table, 'h', T0, Rooms.cryptoRng);
    return JSON.stringify(table.events[0].hands);
  };
  assert.notEqual(deal(), deal());
  assert.equal(Rooms.deviceOf(HOST), deviceOf(HOST));
  assert.match(Rooms.deviceOf(HOST), /^[a-f0-9]{64}$/);
});

test('the service on its own: needs a store, answers every code with its status', async () => {
  assert.throws(() => Rooms.createService({}), /store/);
  assert.throws(() => Rooms.createService({ store: { get() {} } }), /store/);
  const expected = { BAD_REQUEST: 400, BAD_NAME: 400, ILLEGAL: 400, NOT_SEATED: 403, NOT_HOST: 403, ORIGIN_NOT_ALLOWED: 403, ROOM_GONE: 404, CODE_TAKEN: 409, SEAT_TAKEN: 409, NAME_TAKEN: 409, NOT_YOUR_TURN: 409, STALE: 409, NOT_READY: 409, UPDATE: 426, RATE_LIMITED: 429, NOT_CONFIGURED: 503, UNAVAILABLE: 503 };
  assert.deepEqual(Object.assign({}, Rooms.STATUS), expected);
  assert.equal(Rooms.LIFETIME_MS, 7 * DAY);
  assert.equal(Rooms.MAX_WAIT_SECONDS, 25);
  assert.equal(Rooms.COLLECTION, 'friendRooms');

  const service = Rooms.createService({ store: Rooms.memoryStore(), now: () => T0, logError() {} });
  for (const body of [undefined, null, 'read', 7, [], [{ proto: 1 }]]) {
    assert.deepEqual((await service.handle(body)).status, 400);
  }
  const made = await service.handle({ proto: 1, op: 'create', id: CODE, key: HOST, seats: seatsOf('H???') });
  assert.equal(made.status, 200);
  // No signal, an already-aborted one, and one aborted mid-wait.
  const gone = new AbortController();
  gone.abort();
  const t1 = Date.now();
  assert.equal((await service.handle({ proto: 1, op: 'read', id: CODE, key: HOST, since: 0, wait: 20 }, { signal: gone.signal })).status, 200);
  assert.ok(Date.now() - t1 < 500);
  assert.equal((await service.handle({ proto: 1, op: 'read', id: CODE, key: HOST, since: 0, wait: 0.03 })).status, 200);
  const later = new AbortController();
  setTimeout(() => later.abort(), 20);
  const t2 = Date.now();
  assert.equal((await service.handle({ proto: 1, op: 'read', id: CODE, key: HOST, since: 0, wait: 20 }, { signal: later.signal })).status, 200);
  assert.ok(Date.now() - t2 < 1000);
  // A refusal from the rules with a code nobody has heard of is a fault, not a 400.
  const odd = Rooms.createService({
    store: Object.assign(Rooms.memoryStore(), { get: async () => { throw new T.TableError('WHO_KNOWS'); } }),
    logError() {},
  });
  assert.deepEqual(await odd.handle({ proto: 1, op: 'read', id: CODE, key: HOST }), { status: 503, body: { error: { code: 'UNAVAILABLE', message: Rooms.MESSAGES.UNAVAILABLE } } });
});

test('the store in memory: copies in and out, retries a collision, tells watchers', async () => {
  const store = Rooms.memoryStore();
  assert.equal(await store.get('X'), null);
  const doc = { json: '{}', version: 0, expiresAt: 5 };
  await store.update('X', current => {
    assert.equal(current, null);
    return doc;
  });
  doc.version = 99;
  const read = await store.get('X');
  assert.deepEqual(read, { json: '{}', version: 0, expiresAt: 5 });
  read.version = 42;
  assert.equal((await store.get('X')).version, 0);
  await store.update('X', () => undefined);
  assert.equal((await store.get('X')).version, 0);
  await assert.rejects(store.update('X', () => ({ json: 5 })), /saved as/);
  await assert.rejects(store.update('X', () => {
    throw new Error('from fn');
  }), /from fn/);
  assert.equal((await store.get('X')).version, 0);

  // Ten changes at once, each adding one: none is lost.
  let runs = 0;
  await Promise.all(Array.from({ length: 10 }, () => store.update('X', current => {
    runs += 1;
    return { json: '{}', version: current.version + 1, expiresAt: 5 };
  })));
  assert.equal((await store.get('X')).version, 10);
  assert.ok(runs > 10, 'the ones that collided were decided again');

  const heard = [];
  const stop = store.watch('X', (version, d) => heard.push([version, d && d.version]));
  const other = [];
  const stopOther = store.watch('Y', version => other.push(version));
  await turn();
  assert.deepEqual(heard, [[10, 10]], 'told how things stand on subscribing');
  assert.deepEqual(other, [null]);
  await store.update('X', current => ({ json: '{}', version: current.version + 1, expiresAt: 5 }));
  await turn();
  await store.update('X', () => undefined);
  await turn();
  await store.update('X', () => null);
  await turn();
  await store.update('X', () => null);
  await turn();
  assert.deepEqual(heard, [[10, 10], [11, 11], [null, null]]);
  assert.deepEqual(other, [null]);
  assert.equal(store.watching(), 2);
  stop();
  stop();
  stopOther();
  assert.equal(store.watching(), 0);
  await store.update('X', () => ({ json: '{}', version: 1, expiresAt: 5 }));
  await turn();
  assert.equal(heard.length, 3, 'nothing after unsubscribing');
});

/* A stand-in for the Firestore client, just enough of it to see how the real
   store uses conditional writes and listeners. (The real thing is in
   friend-room.emulator.test.js.) */
function fakeFirestore() {
  const docs = new Map();
  const times = new Map();
  const streams = [];
  let clock = 0;
  const snapshot = id => ({ id, exists: docs.has(id), updateTime: times.get(id), get: field => docs.get(id)[field] });
  const stamp = data => Object.assign({}, data, { expiresAt: data.expiresAt instanceof Date ? { toMillis: () => data.expiresAt.getTime() } : data.expiresAt });
  const push = id => streams.filter(s => s.id === id && !s.stopped).forEach(s => setImmediate(() => s.stopped || s.next(snapshot(id))));
  const refuse = code => Object.assign(new Error(`${code} FAILED: the stored version does not match`), { code });
  const db = {
    docs,
    streams,
    names: [],
    writes: 0,
    // Set to a function to make the next writes fail: it is given the kind of write and returns an error or nothing.
    sabotage: null,
    // The same, but asked AFTER the write has been made: how a lost answer looks from the other end.
    aftermath: null,
    collection: name => {
      db.names.push(name);
      const write = async (id, kind, check, change) => {
        await Promise.resolve();
        db.writes += 1;
        const broken = db.sabotage && db.sabotage(kind);
        if (broken) throw broken;
        check();
        change();
        if (docs.has(id)) times.set(id, { at: ++clock });
        else times.delete(id);
        push(id);
        // The write is made. `aftermath` may still have the caller told otherwise.
        const lost = db.aftermath && db.aftermath(kind);
        if (lost) throw lost;
      };
      return {
        doc: id => ({
          id,
          get: async () => snapshot(id),
          create: data => write(id, 'create', () => {
            if (docs.has(id)) throw refuse(6);
          }, () => docs.set(id, stamp(data))),
          update: (data, condition) => write(id, 'update', () => {
            if (!docs.has(id)) throw refuse(5);
            if (!condition || condition.lastUpdateTime !== times.get(id)) throw refuse(9);
          }, () => docs.set(id, Object.assign({}, docs.get(id), stamp(data)))),
          delete: condition => write(id, 'delete', () => {
            if (!condition || condition.lastUpdateTime !== times.get(id)) throw refuse(9);
          }, () => docs.delete(id)),
          onSnapshot(next, error) {
            const stream = { id, next, error, stopped: 0 };
            streams.push(stream);
            setImmediate(() => stream.stopped || next(snapshot(id)));
            return () => {
              stream.stopped += 1;
            };
          },
        }),
      };
    },
  };
  return db;
}

test('the Firestore store writes only if the table is still the one it read, and decides again if not', async () => {
  const db = fakeFirestore();
  const store = Rooms.firestoreStore(db);
  const bump = () => {
    let runs = 0;
    return store.update('R', current => {
      runs += 1;
      return { json: '{}', version: current ? current.version + 1 : 1, expiresAt: T0 };
    }).then(() => runs);
  };
  // Six writers at the same instant, on a table that does not exist yet and then on one that does.
  const first = await Promise.all(Array.from({ length: 6 }, bump));
  assert.equal((await store.get('R')).version, 6, 'none of the six was lost');
  assert.equal(first.filter(n => n === 1).length, 1, 'one got in first; the rest were decided again');
  assert.ok(Math.max(...first) <= 6);
  await Promise.all(Array.from({ length: 6 }, bump));
  assert.equal((await store.get('R')).version, 12);

  // Deleting is conditional too: a table changed since it was read is read again before it is removed.
  let deletes = 0;
  const [, , gone] = await Promise.all([bump(), bump(), store.update('R', current => {
    deletes += 1;
    return current && current.version >= 14 ? null : undefined;
  }).then(() => 'done')]);
  assert.equal(gone, 'done');
  assert.equal(deletes, 1, 'it read 12, was not asked to delete, and wrote nothing');
  await store.update('R', () => null);
  assert.equal(await store.get('R'), null);
  await store.update('R', () => null);
  await store.update('R', () => undefined);
  assert.equal(db.docs.size, 0);

  // A collision that never clears is reported, not retried for ever. Any other failure is reported at once.
  await bump();
  db.writes = 0;
  db.sabotage = () => Object.assign(new Error('10 ABORTED: too much contention'), { code: 10 });
  await assert.rejects(bump(), /too much contention/);
  assert.equal(db.writes, 12);
  db.writes = 0;
  db.sabotage = () => Object.assign(new Error('14 UNAVAILABLE: the service is down'), { code: 14 });
  await assert.rejects(bump(), /the service is down/);
  assert.equal(db.writes, 1);
  db.sabotage = null;
  assert.equal((await store.get('R')).version, 1);

  // Through the referee, a write that keeps failing is a 503 and the table is as it was.
  const errors = [];
  const service = Rooms.createService({ store, now: () => T0, logError: (...a) => errors.push(a.join(' ')) });
  assert.equal((await service.handle({ proto: 1, op: 'create', id: CODE, key: HOST, seats: seatsOf('H???') })).status, 200);
  db.sabotage = () => Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 });
  const res = await service.handle({ proto: 1, op: 'join', id: CODE, key: ANNA, seat: 1, name: 'Quinn' });
  assert.deepEqual([res.status, res.body.error.code], [503, 'UNAVAILABLE']);
  assert.match(errors[0], /join failed.*RESOURCE_EXHAUSTED.*code 8/s);
  db.sabotage = null;
  assert.equal(JSON.parse(db.docs.get(CODE).room).seats[1].owner, null);
  assert.equal((await service.handle({ proto: 1, op: 'join', id: CODE, key: ANNA, seat: 1, name: 'Quinn' })).status, 200);
});

test('a write Firestore made and then reported as a collision, or as failed, is not made twice', async () => {
  /* The Google client sends a commit again when the answer to it is lost.
     The copy finds the document already changed (by the original) and is
     refused, which the store can only take for a collision: it reads again
     and has the request decided again, on the table that request has
     ALREADY changed. Or the client gives up, and the phone asks again. Either
     way the request's own number is what keeps it from being done twice. */
  const db = fakeFirestore();
  const errors = [];
  const store = Rooms.firestoreStore(db, { logError: (...a) => errors.push(a.join(' ')) });
  const service = Rooms.createService({
    store, now: () => T0, rng: A.mulberry32(11), aiRng: A.mulberry32(12), aiOptions: QUICK, logError: (...a) => errors.push(a.join(' ')),
  });
  const ask = (key, op, extra) => service.handle(Object.assign({ proto: 1, op, id: CODE, key }, extra));
  const stored = () => JSON.parse(db.docs.get(CODE).room);
  // The next write is made, and then reported as having tripped over itself (or with `code`, as having failed).
  const ghost = code => {
    let fired = 0;
    db.aftermath = kind => {
      if (fired) return null;
      fired += 1;
      return Object.assign(new Error('the write was made, and its answer was not'), { code: code || (kind === 'create' ? 6 : 9) });
    };
    return () => fired;
  };
  const once = async (key, op, extra, code) => {
    const fired = ghost(code);
    const writes = db.writes;
    const res = await ask(key, op, extra);
    assert.equal(fired(), 1, `${op}: the write was made and misreported`);
    db.aftermath = null;
    return { res, writes: db.writes - writes };
  };

  // Setting the table up: the copy of "create" finds the table there, and it is this phone's own.
  let { res, writes } = await once(HOST, 'create', { seats: seatsOf('H??b') });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.view.host, res.body.view.version, writes], [true, 0, 1]);

  ({ res, writes } = await once(ANNA, 'join', { seat: 1, name: 'Quinn', mid: 'a.1' }));
  assert.deepEqual([res.status, res.body.view.seats[1].mine, res.body.view.version, writes], [200, true, 1, 1]);
  await ask(BEN, 'join', { seat: 2, name: 'Rae', mid: 'b.1' });

  // The host opens a seat; decided again, that request must not undo whoever... nobody yet: it is simply done once.
  ({ res, writes } = await once(HOST, 'seat', { seat: 2, change: { kind: 'open' }, mid: 'h.1' }));
  assert.deepEqual([res.status, res.body.view.seats[2].open, res.body.view.version, writes], [200, true, 3, 1]);
  assert.equal((await ask(BEN, 'join', { seat: 2, name: 'Rae', mid: 'b.2' })).status, 200);

  // "Start" decided again on a table that has started would be NOT_READY, and the cards would be dealt... once.
  ({ res, writes } = await once(HOST, 'start', { mid: 'h.2' }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  let table = stored();
  assert.deepEqual([res.body.view.phase, res.body.view.version, writes], ['bid', table.version, 1]);
  assert.equal(table.events.filter(ev => ev.e === 'deal').length, 1);
  assert.deepEqual(res.body.view.events[0].hands[0], table.events[0].hands[0], 'the hand in the answer is the hand that was stored');

  // A move: made once, answered yes, although decided twice.
  const keyOf = seat => [HOST, ANNA, BEN][seat];
  const bidOf = async (mid) => {
    const seat = T.actor(stored());
    const view = (await ask(keyOf(seat), 'read')).body.view;
    const options = E.bidOptions(Shadow.build(view, seat));
    return { key: keyOf(seat), seat, action: { kind: 'bid', seat, amount: options.canPass ? null : options.min, mid, at: view.seq } };
  };
  let move = await bidOf('m.1');
  let before = stored();
  ({ res, writes } = await once(move.key, 'act', { action: move.action }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  table = stored();
  assert.equal(writes, 1);
  assert.equal(res.body.view.version, table.version);
  assert.equal(table.events.filter(ev => ev.e === 'bid' && ev.p === move.seat).length, before.events.filter(ev => ev.e === 'bid' && ev.p === move.seat).length + 1, 'one bid, not two');

  // The same with the client giving up instead: the phone is told to try again, and its retry finds the move made.
  if (T.actor(table) >= 0 && table.game.phase === 'bid') {
    move = await bidOf('m.2');
    before = stored();
    ({ res } = await once(move.key, 'act', { action: move.action }, 14));
    assert.deepEqual([res.status, res.body.error.code], [503, 'UNAVAILABLE']);
    table = stored();
    assert.equal(table.version > before.version, true, 'it was made all the same');
    const doc = db.docs.get(CODE).room;
    const again = await ask(move.key, 'act', { action: move.action });
    assert.deepEqual([again.status, again.body.view.version], [200, table.version]);
    assert.equal(db.docs.get(CODE).room, doc, 'the retry changed nothing');
  }

  // Leaving, and closing: both are what was asked for, however often they are decided.
  ({ res } = await once(BEN, 'leave', { mid: 'b.3' }));
  assert.deepEqual([res.status, res.body.ok, res.body.view.member], [200, true, false]);
  assert.equal(stored().seats[2].owner, null);
  ({ res } = await once(HOST, 'close', {}));
  assert.deepEqual([res.status, res.body], [200, { ok: true, view: null }]);
  assert.equal(db.docs.has(CODE), false);
  assert.match(errors.join('\n'), /act failed/);
  assert.equal(errors.length, 1, 'only the write the client gave up on was logged');
});

test('the Firestore store: one listener per room however many wait, always closed, and a dead one is reported', async () => {
  const db = fakeFirestore();
  const errors = [];
  const store = Rooms.firestoreStore(db, { logError: (...a) => errors.push(a.join(' ')) });
  assert.deepEqual(db.names, ['friendRooms']);
  assert.equal(await store.get('R'), null);
  await store.update('R', current => {
    assert.equal(current, null);
    return { json: '{"a":1}', version: 3, expiresAt: T0 };
  });
  assert.deepEqual(Object.keys(db.docs.get('R')).sort(), ['expiresAt', 'room', 'version']);
  assert.deepEqual(await store.get('R'), { json: '{"a":1}', version: 3, expiresAt: T0 });

  const a = [];
  const b = [];
  const stopA = store.watch('R', (v, d) => a.push([v, d && d.json]));
  const stopB = store.watch('R', v => b.push(v));
  assert.equal(db.streams.length, 1, 'two waiters, one listener');
  assert.deepEqual([store.listening(), store.watching('R')], [1, 2]);
  await turn();
  assert.deepEqual([a, b], [[[3, '{"a":1}']], [3]]);
  // Someone who starts waiting later is told what the listener already knows, and only they are.
  const c = [];
  const stopC = store.watch('R', v => c.push(v));
  await turn();
  assert.deepEqual([a.length, b.length, c], [1, 1, [3]]);
  assert.equal(db.streams.length, 1);

  await store.update('R', current => ({ json: current.json, version: 4, expiresAt: T0 }));
  await turn();
  assert.deepEqual([a.length, b, c], [2, [3, 4], [3, 4]]);
  stopA();
  stopA();
  stopB();
  assert.equal(db.streams[0].stopped, 0, 'still needed by the third');
  await store.update('R', () => null);
  await turn();
  assert.deepEqual([a.length, b, c], [2, [3, 4], [3, 4, null]]);
  stopC();
  assert.equal(db.streams[0].stopped, 1, 'the last one out closes the stream');
  assert.deepEqual([store.listening(), store.watching('R')], [0, 0]);
  stopC();
  assert.equal(db.streams[0].stopped, 1);

  // A new wait starts a new listener. When its stream dies everyone is told once and it is closed.
  const failures = [];
  const heard = [];
  const stopD = store.watch('R', v => heard.push(v), err => failures.push('d:' + err.message));
  store.watch('R', v => heard.push(v), err => failures.push('e:' + err.message));
  store.watch('R', v => heard.push(v));
  assert.equal(db.streams.length, 2);
  await turn();
  db.streams[1].error(new Error('stream reset'));
  assert.deepEqual(failures, ['d:stream reset', 'e:stream reset']);
  assert.equal(db.streams[1].stopped, 1);
  assert.equal(store.listening(), 0);
  stopD();
  assert.equal(db.streams[1].stopped, 1);
  db.streams[1].next({ id: 'R', exists: false });
  assert.deepEqual(heard, [null, null, null], 'nothing more is passed on from a dead stream');

  // A document that is not a room: a fault for reads and writes, and for a listener.
  db.docs.set('BAD', { room: 5, version: 1 });
  await assert.rejects(store.get('BAD'), /not in the expected shape/);
  await assert.rejects(store.update('BAD', () => undefined), /not in the expected shape/);
  const broke = [];
  store.watch('BAD', () => broke.push('change'), err => broke.push(err.message));
  await turn();
  assert.equal(broke.length, 1);
  assert.match(broke[0], /not in the expected shape/);
  assert.equal(store.listening(), 0);
  // One with no readable expiry has expired, so its code can be used again.
  db.docs.set('OLD', { room: '{}', version: 1 });
  assert.equal((await store.get('OLD')).expiresAt, 0);
  assert.deepEqual(errors, []);
});

test('a shared listener that is a step behind does not send a waiting phone away with nothing', async () => {
  /* Two phones wait on one listener. One of them moves and asks again before
     the listener's stream has brought the news of that very move: the
     listener's last word is then the table BEFORE the one the request read.
     Taken for news, it answered the wait at once with no change. */
  const db = fakeFirestore();
  const store = Rooms.firestoreStore(db);
  const s = await seated(server({ store: Object.assign(store, { peek: id => (db.docs.has(id) ? { json: db.docs.get(id).room, version: db.docs.get(id).version, expiresAt: db.docs.get(id).expiresAt.toMillis() } : null) }) }), 'HA?b', { start: false });
  const v = await s.ok(HOST, 'read');
  const first = s.send(ANNA, 'read', { since: v.version, wait: 20 });
  await until(() => store.watching(CODE) === 1 && db.streams.length === 1, 'the listener to start');
  await sleep(10);
  // From here the stream is slow: what it has to say is kept back until the test lets it through.
  const stream = db.streams[0];
  const deliver = stream.next;
  const kept = [];
  stream.next = snapshot => kept.push(snapshot);
  s.clock.at += 5000;
  const moved = await s.ok(HOST, 'seat', { seat: 2, change: { kind: 'bot' } });
  assert.equal(moved.version, v.version + 1);
  const second = s.send(HOST, 'read', { since: moved.version, wait: 20 });
  let answered = false;
  second.then(() => {
    answered = true;
  });
  await sleep(40);
  assert.equal(store.watching(CODE), 2, 'both wait on the one listener');
  assert.equal(answered, false, "the listener's old word did not answer the newer request");
  // The stream catches up: news for the phone that was behind, nothing new for the one that made the move.
  await until(() => kept.length === 1, 'the move to reach the stream');
  deliver(kept.shift());
  assert.equal((await first).body.view.version, moved.version);
  await sleep(20);
  assert.equal(answered, false);
  // And real news still wakes it.
  stream.next = deliver;
  await s.send(HOST, 'seat', { seat: 3, change: { kind: 'open' } });
  const res = await second;
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.view.version > moved.version);
  assert.equal(store.listening(), 0);

  // A table closed and set up again is news even though its count starts again from nought.
  const w = await s.ok(HOST, 'read');
  const third = s.send(ANNA, 'read', { since: w.version, wait: 20 });
  await until(() => store.watching(CODE) === 1, 'the wait to begin');
  await sleep(10);
  s.clock.at += 5000;
  db.docs.set(CODE, Object.assign({}, db.docs.get(CODE), { room: JSON.stringify(T.create({ id: CODE, host: deviceOf(BEN), seats: seatsOf('H???') })), version: 0, expiresAt: { toMillis: () => s.clock.at + Rooms.LIFETIME_MS } }));
  db.streams.filter(st => !st.stopped).forEach(st => st.next({ id: CODE, exists: true, updateTime: { at: -1 }, get: field => db.docs.get(CODE)[field] }));
  const fresh = await third;
  assert.deepEqual([fresh.statusCode, fresh.body.view.version, fresh.body.view.member], [200, 0, false]);
  assert.deepEqual(s.errors, []);
});

test('the referee on the Firestore store: a table is set up, joined, watched and closed', async () => {
  const db = fakeFirestore();
  const store = Rooms.firestoreStore(db);
  const s = await seated(server({ store: Object.assign(store, { peek: id => (db.docs.has(id) ? { json: db.docs.get(id).room, version: db.docs.get(id).version, expiresAt: db.docs.get(id).expiresAt.toMillis() } : null) }) }), 'HA?b', { start: false });
  const v = await s.ok(HOST, 'read');
  const waiting = [s.send(HOST, 'read', { since: v.version, wait: 20 }), s.send(ANNA, 'read', { since: v.version, wait: 20 })];
  await sleep(20);
  assert.deepEqual([store.listening(), store.watching(CODE)], [1, 2]);
  await s.ok(BEN, 'join', { seat: 2, name: 'Ben' });
  const answers = await Promise.all(waiting);
  assert.deepEqual(answers.map(r => r.body.view.version), [v.version + 1, v.version + 1]);
  assert.deepEqual(answers.map(r => r.body.view.host), [true, false]);
  assert.equal(store.listening(), 0);
  const last = s.send(ANNA, 'read', { since: v.version + 1, wait: 20 });
  await sleep(20);
  await s.send(HOST, 'close');
  assert.equal((await last).statusCode, 404);
  assert.equal(db.docs.size, 0);
  assert.equal(store.listening(), 0);
  assert.equal(db.streams.every(st => st.stopped === 1), true);
  assert.deepEqual(s.errors, []);
});

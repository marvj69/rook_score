'use strict';
// Play with friends: the online referee on real Firestore, by way of the
// Firestore emulator. Skips itself when no emulator is running. To run it:
//
//   firebase emulators:exec --only firestore --project demo-rook-friends \
//     "node --test tests/friend-room.emulator.test.js"
//
// Two Firestore clients stand in for two server instances, because phones at
// one table are not all answered by the same one.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');

const E = require('../play/engine.js');
const A = require('../play/ai.js');
const Shadow = require('../play/shadow.js');
const Rooms = require('../lib/friend-rooms.js');

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST;
const skip = EMULATOR ? false : 'FIRESTORE_EMULATOR_HOST is not set (run under the Firestore emulator)';
const PROJECT = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || 'demo-rook-friends';

const KEYS = ['a', 'b', 'c', 'd', 'e'].map((ch, i) => (ch + String(i)).repeat(24));
const [HOST, ANNA, BEN, CLEO, NOBODY] = KEYS;
const NAMES = ['Pat', 'Quinn', 'Rae', 'Sol'];
const QUICK = { min: 2, max: 2 };
const DAY = 24 * 60 * 60 * 1000;
const deviceOf = key => createHash('sha256').update(key).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Wait for something that is about to be true, however busy the machine is.
async function until(check, what) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}
const seatsOf = mix => [...mix].map((ch, i) => (ch === 'H' ? { kind: 'here', name: NAMES[i] } : ch === 'b' ? { kind: 'bot' } : { kind: 'open' }));

// A fresh table code for every test and every run, so nothing left behind gets in the way.
let made = 0;
const stamp = Date.now();
function code() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let n = (stamp % 1e9) * 64 + made++;
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[n % 32];
    n = Math.floor(n / 32);
  }
  return out;
}

/* Two "instances": each its own Firestore client, store and referee. */
let world = null;
function instances() {
  if (world) return world;
  const { Firestore, Timestamp } = require('@google-cloud/firestore');
  const errors = [];
  const clock = { skew: 0 };
  const make = seed => {
    const db = new Firestore({ projectId: PROJECT });
    const store = Rooms.firestoreStore(db);
    const service = Rooms.createService({
      store,
      now: () => Date.now() + clock.skew,
      rng: A.mulberry32(seed),
      aiRng: A.mulberry32(seed + 1),
      aiOptions: QUICK,
      logError: (...args) => errors.push(args.join(' ')),
    });
    return { db, store, service };
  };
  world = { one: make(101), two: make(202), errors, clock, Timestamp };
  return world;
}

test.after(async () => {
  if (!world) return;
  // If a listener were still open these would not be zero, and the process would not end.
  assert.deepEqual([world.one.store.listening(), world.two.store.listening()], [0, 0]);
  await world.one.db.terminate();
  await world.two.db.terminate();
});

const ask = (instance, id, key, op, extra, context) => instance.service.handle(Object.assign({ proto: 1, op, id, key }, extra), context);
async function ok(instance, id, key, op, extra) {
  const res = await ask(instance, id, key, op, extra);
  assert.equal(res.status, 200, `${op}: ${JSON.stringify(res.body)}`);
  return res.body.view;
}
async function refused(status, codeName, instance, id, key, op, extra) {
  const res = await ask(instance, id, key, op, extra);
  assert.deepEqual([res.status, res.body.error && res.body.error.code], [status, codeName], JSON.stringify(res.body));
}
const raw = (instance, id) => instance.db.collection('friendRooms').doc(id).get();

test('a table in Firestore: its document, a join from another instance, a whole game, and its end', { skip }, async () => {
  const { one, two, errors, Timestamp } = instances();
  const id = code();
  const before = Date.now();
  const created = await ok(one, id, HOST, 'create', { seats: seatsOf('Hb?b') });
  assert.deepEqual([created.version, created.phase, created.host], [0, 'lobby', true]);

  // The document: the table as text, its version beside it, and a real Timestamp a week away.
  let snap = await raw(two, id);
  assert.equal(snap.exists, true);
  const data = snap.data();
  assert.deepEqual(Object.keys(data).sort(), ['expiresAt', 'room', 'version']);
  assert.equal(typeof data.room, 'string');
  assert.equal(JSON.parse(data.room).host, deviceOf(HOST));
  assert.ok(!data.room.includes(HOST), 'the device key is not stored');
  assert.equal(data.version, 0);
  assert.ok(data.expiresAt instanceof Timestamp, 'expiresAt is a Timestamp, so a TTL policy can use it');
  const expires = data.expiresAt.toMillis();
  assert.ok(expires >= before + 7 * DAY - 1000 && expires <= Date.now() + 7 * DAY + 1000);

  // The same host asking again through the other instance; someone else wanting the code.
  assert.deepEqual(await ok(two, id, HOST, 'create', { seats: seatsOf('Hbbb') }), created);
  await refused(409, 'CODE_TAKEN', two, id, ANNA, 'create', { seats: seatsOf('H???') });
  assert.equal((await ok(two, id, NOBODY, 'read')).member, false);

  const joined = await ok(two, id, ANNA, 'join', { seat: 2, name: 'Rae' });
  assert.deepEqual([joined.version, joined.member, joined.seats[2].mine], [1, true, true]);
  assert.deepEqual(await ok(one, id, ANNA, 'join', { seat: 2, name: 'Rae' }), joined, 'asked again elsewhere: the same answer');
  await refused(403, 'NOT_HOST', two, id, ANNA, 'start');
  const started = await ok(two, id, HOST, 'start');
  assert.equal(started.phase, 'bid');
  assert.equal(started.seats[started.actor].kind, 'human', 'the bots that bid first have bid');
  snap = await raw(one, id);
  assert.equal(snap.get('version'), started.version);
  assert.ok(snap.get('expiresAt').toMillis() >= expires);

  // The game, each request going to whichever instance comes up, each phone using only its own view.
  const dice = A.mulberry32(77);
  const pick = () => (dice() < 0.5 ? one : two);
  const keys = [HOST, ANNA];
  let last = null;
  let moves = 0;
  for (let guard = 0; guard < 3000 && !(last && last.phase === 'over'); guard++) {
    const views = {};
    for (const key of keys) views[key] = await ok(pick(), id, key, 'read');
    last = views[HOST];
    assert.equal(views[ANNA].version, last.version);
    if (last.phase === 'over') break;
    let key = keys[moves % 2];
    let action;
    if (last.phase === 'scored') {
      action = { kind: 'deal', handNo: last.handNo };
    } else {
      const seat = last.actor;
      key = keys.find(k => views[k].seats[seat].mine);
      const G = Shadow.build(views[key], seat);
      if (last.phase === 'bid') {
        const options = E.bidOptions(G);
        action = { kind: 'bid', seat, amount: options.canPass && (G.high > 0 || dice() < 0.5) ? null : options.min };
      } else if (last.phase === 'nest') {
        const count = [0, 0, 0, 0];
        for (const c of G.hands[0]) if (c !== E.BIRD) count[E.suitOf(c)] += 1;
        const trump = count.indexOf(Math.max(...count));
        const plan = E.discardPlan(G.hands[0], trump);
        action = { kind: 'nest', seat, trump, discards: plan.locked.concat(plan.pool.slice(0, plan.pick)) };
      } else {
        const legal = E.legalPlays(G, 0);
        action = { kind: 'play', seat, card: legal[Math.floor(dice() * legal.length)] };
      }
    }
    action.at = views[key].seq;
    action.mid = 'm' + moves;
    const res = await ask(pick(), id, key, 'act', { action });
    assert.equal(res.status, 200, `${JSON.stringify(action)} -> ${JSON.stringify(res.body)}`);
    // The answer goes missing now and then, and the phone sends the move again somewhere else.
    if (moves % 7 === 0) assert.deepEqual((await ask(pick(), id, key, 'act', { action })).body, res.body);
    moves += 1;
  }
  assert.equal(last.phase, 'over');
  assert.ok(moves > 20, `${moves} moves`);
  assert.equal(last.pure, false);
  assert.ok(last.winner === 0 || last.winner === 1);
  snap = await raw(one, id);
  assert.equal(snap.get('version'), last.version);
  assert.ok(Buffer.byteLength(snap.get('room')) < 20000, 'a finished table is a small document');

  /* Closing a table with a finished game in it keeps the document, closed, until it would have
     expired, so a phone that missed the last card can still file the game. To everyone it is gone. */
  await refused(403, 'NOT_HOST', one, id, ANNA, 'close');
  const lastExpiry = snap.get('expiresAt').toMillis();
  const closed = (await ask(one, id, HOST, 'close')).body;
  assert.deepEqual([closed.ok, closed.view, closed.games.map(g => g.gameId)], [true, null, [`friends-${id}-1`]]);
  snap = await raw(two, id);
  assert.equal(snap.exists, true);
  assert.equal(snap.get('version'), last.version + 1, 'a change, so phones waiting on it hear of it');
  assert.equal(snap.get('expiresAt').toMillis(), lastExpiry, 'closing does not keep it any longer than it would have lasted');
  assert.equal(JSON.parse(snap.get('room')).closed, true);
  assert.deepEqual((await ask(two, id, HOST, 'close')).body.games.map(g => g.gameId), [`friends-${id}-1`]);
  const gone = await ask(two, id, ANNA, 'read');
  assert.deepEqual([gone.status, gone.body.error.code, gone.body.games.length, gone.body.games[0].scores], [404, 'ROOM_GONE', 1, last.scores]);
  const stranger = await ask(one, id, NOBODY, 'read');
  assert.deepEqual([stranger.status, Object.keys(stranger.body)], [404, ['error']]);
  assert.deepEqual((await ask(two, id, NOBODY, 'leave')).body, { ok: true, view: null });
  await refused(409, 'CODE_TAKEN', one, id, NOBODY, 'create', { seats: seatsOf('H???') });
  assert.deepEqual(errors, []);
});

test('writes that collide: two phones racing for one seat, three taking three seats, and two creating one code', { skip }, async () => {
  const { one, two, errors } = instances();
  for (let round = 0; round < 6; round++) {
    const id = code();
    await ok(one, id, HOST, 'create', { seats: seatsOf('H???') });
    const [a, b] = await Promise.all([
      ask(one, id, ANNA, 'join', { seat: 1, name: 'Quinn' }),
      ask(two, id, BEN, 'join', { seat: 1, name: 'Ben' }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409], `round ${round}`);
    assert.equal((a.status === 409 ? a : b).body.error.code, 'SEAT_TAKEN');
    const table = JSON.parse((await raw(one, id)).get('room'));
    assert.equal(table.version, 1);
    assert.equal(table.seats[1].owner, deviceOf(a.status === 200 ? ANNA : BEN));
    assert.equal(table.seats[1].name, a.status === 200 ? 'Quinn' : 'Ben');
    await ask(one, id, HOST, 'close');
  }

  // Three phones sit down in three seats at the same instant, through both instances: nobody's seat is lost.
  for (let round = 0; round < 4; round++) {
    const id = code();
    await ok(two, id, HOST, 'create', { seats: seatsOf('H???') });
    const answers = await Promise.all([
      ask(one, id, ANNA, 'join', { seat: 1, name: 'Quinn' }),
      ask(two, id, BEN, 'join', { seat: 2, name: 'Rae' }),
      ask(round % 2 ? one : two, id, CLEO, 'join', { seat: 3, name: 'Sol' }),
    ]);
    assert.deepEqual(answers.map(r => r.status), [200, 200, 200], `round ${round}: ${JSON.stringify(answers.map(r => r.body.error))}`);
    const snap = await raw(one, id);
    const table = JSON.parse(snap.get('room'));
    assert.deepEqual([table.version, snap.get('version')], [3, 3]);
    assert.deepEqual(table.seats.map(s => s.owner), [HOST, ANNA, BEN, CLEO].map(deviceOf));
    // And they all tap "start" and their first bids together; only what is legal lands, once.
    const started = await ok(one, id, HOST, 'start');
    const seat = started.actor;
    const key = [HOST, ANNA, BEN, CLEO][seat];
    const bid = { action: { kind: 'bid', seat, amount: 50, at: started.seq, mid: 'tap' } };
    const taps = await Promise.all([ask(one, id, key, 'act', bid), ask(two, id, key, 'act', bid), ask(one, id, key, 'act', bid)]);
    assert.deepEqual(taps.map(r => r.status), [200, 200, 200]);
    assert.equal(JSON.parse((await raw(two, id)).get('room')).seq, started.seq + 1, 'the bid landed once');
    await ask(two, id, HOST, 'close');
  }

  // Two hosts pick the same code at the same moment: one table, one host.
  const id = code();
  const [a, b] = await Promise.all([
    ask(one, id, HOST, 'create', { seats: seatsOf('H???') }),
    ask(two, id, ANNA, 'create', { seats: seatsOf('?H??') }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal((a.status === 409 ? a : b).body.error.code, 'CODE_TAKEN');
  assert.equal(JSON.parse((await raw(one, id)).get('room')).host, deviceOf(a.status === 200 ? HOST : ANNA));
  await ask(one, id, a.status === 200 ? HOST : ANNA, 'close');
  assert.deepEqual(errors, []);
});

test('a request sent twice, through two instances, lands once: the guest who took the opened seat keeps it', { skip }, async () => {
  const { one, two, errors } = instances();
  // In order: the seat is opened, a guest sits down, and the retry of "open" arrives at the other instance.
  let id = code();
  await ok(one, id, HOST, 'create', { seats: seatsOf('Hbbb') });
  const open = { seat: 2, change: { kind: 'open' }, mid: 'page.7' };
  assert.equal((await ok(one, id, HOST, 'seat', open)).seats[2].open, true);
  assert.equal((await ok(two, id, BEN, 'join', { seat: 2, name: 'Rae', mid: 'guest.1' })).seats[2].mine, true);
  const before = (await raw(one, id)).get('version');
  const again = await ok(two, id, HOST, 'seat', open);
  assert.deepEqual([again.seats[2].name, again.seats[2].open], ['Rae', false]);
  assert.equal((await raw(one, id)).get('version'), before, 'nothing was written');
  // A copy of an earlier request from the same page, turning up after it: refused.
  await refused(409, 'STALE', one, id, HOST, 'seat', { seat: 2, change: { kind: 'bot' }, mid: 'page.6' });
  assert.equal(JSON.parse((await raw(two, id)).get('room')).seats[2].owner, deviceOf(BEN));
  await ask(one, id, HOST, 'close');

  // All at once: both copies of "open" and the guest's join, through both instances. Whoever sat down stays.
  for (let round = 0; round < 6; round++) {
    id = code();
    await ok(two, id, HOST, 'create', { seats: seatsOf('Hb?b') });
    await ok(one, id, HOST, 'seat', { seat: 2, change: { kind: 'bot' }, mid: 'page.1' });
    const [a, b, join] = await Promise.all([
      ask(one, id, HOST, 'seat', { seat: 2, change: { kind: 'open' }, mid: 'page.2' }),
      ask(two, id, HOST, 'seat', { seat: 2, change: { kind: 'open' }, mid: 'page.2' }),
      ask(round % 2 ? one : two, id, BEN, 'join', { seat: 2, name: 'Rae', mid: 'guest.1' }),
    ]);
    assert.deepEqual([a.status, b.status], [200, 200], `round ${round}`);
    const table = JSON.parse((await raw(one, id)).get('room'));
    if (join.status === 200) assert.equal(table.seats[2].owner, deviceOf(BEN), `round ${round}: the guest was put out by the second copy`);
    else assert.deepEqual([join.body.error.code, table.seats[2].owner], ['SEAT_TAKEN', null], `round ${round}`);
    assert.deepEqual(table.heard[deviceOf(HOST)], ['page.2']);
    await ask(two, id, HOST, 'close');
  }
  assert.deepEqual(errors, []);
});

test('waiting: a change made through one instance wakes the phones waiting on the other', { skip }, async () => {
  const { one, two, errors } = instances();
  const id = code();
  await ok(one, id, HOST, 'create', { seats: seatsOf('H??b') });
  const v = await ok(two, id, ANNA, 'join', { seat: 1, name: 'Quinn' });

  // Three requests wait on instance one: one listener between them.
  const started = Date.now();
  const gone = new AbortController();
  const waiting = [
    ask(one, id, HOST, 'read', { since: v.version, wait: 20 }),
    ask(one, id, ANNA, 'read', { since: v.version, wait: 20 }),
    ask(one, id, NOBODY, 'read', { since: v.version, wait: 20 }),
  ];
  const hungUp = ask(one, id, HOST, 'read', { since: v.version, wait: 20 }, { signal: gone.signal });
  await until(() => one.store.watching(id) === 4, 'four requests to be waiting');
  assert.deepEqual([one.store.listening(), one.store.watching(id)], [1, 4]);
  assert.equal(two.store.listening(), 0);
  // One of them hangs up: it is answered at once and the others go on waiting.
  gone.abort();
  assert.equal((await hungUp).status, 200);
  assert.deepEqual([one.store.listening(), one.store.watching(id)], [1, 3]);

  const changedAt = Date.now();
  await ok(two, id, BEN, 'join', { seat: 2, name: 'Rae' });
  const answers = await Promise.all(waiting);
  const woke = Date.now() - changedAt;
  assert.ok(woke < 3000, `woken ${woke} ms after the change (${Date.now() - started} ms in all)`);
  assert.deepEqual(answers.map(r => r.status), [200, 200, 200]);
  assert.deepEqual(answers.map(r => r.body.view.version), [v.version + 1, v.version + 1, v.version + 1]);
  assert.deepEqual(answers.map(r => r.body.view.member), [true, true, false]);
  assert.deepEqual(answers.map(r => r.body.view.seats[2].name), ['Rae', 'Rae', 'Rae']);
  assert.equal(one.store.listening(), 0, 'the listener was closed when the last of them was answered');

  // Nothing happens: the wait ends on time with the same table, and the listener is closed again.
  const t1 = Date.now();
  const quiet = await ask(two, id, HOST, 'read', { since: v.version + 1, wait: 0.4 });
  assert.ok(Date.now() - t1 >= 380 && Date.now() - t1 < 3000, `${Date.now() - t1} ms`);
  assert.deepEqual(quiet.body.view, answers[0].body.view);
  assert.equal(two.store.listening(), 0);

  // A game move wakes a waiting phone with its own cards and nobody else's.
  await ok(one, id, HOST, 'start');
  const now = await ok(one, id, ANNA, 'read');
  const table = JSON.parse((await raw(one, id)).get('room'));
  const seat = now.actor;
  const key = [HOST, ANNA, BEN][seat];
  const others = [HOST, ANNA, BEN].filter(k => k !== key);
  const held = others.map(k => ask(two, id, k, 'read', { since: now.version, wait: 20 }));
  await until(() => two.store.watching(id) === 2, 'two requests to be waiting');
  const mine = await ok(one, id, key, 'read');
  const amount = E.bidOptions(Shadow.build(mine, seat)).min;
  const moved = await ask(one, id, key, 'act', { action: { kind: 'bid', seat, amount, at: now.seq, mid: 'x1' } });
  assert.equal(moved.status, 200);
  const heard = await Promise.all(held);
  heard.forEach((res, i) => {
    const view = res.body.view;
    assert.ok(view.version > now.version);
    const mine = view.seats.map(s => s.mine);
    assert.deepEqual(Object.keys(view.events[0].hands), mine.map((m, p) => (m ? String(p) : null)).filter(Boolean));
    const text = JSON.stringify(view);
    table.game.hands.forEach((hand, p) => {
      if (!mine[p]) assert.ok(!text.includes(JSON.stringify(hand).slice(1, -1)), `${others[i].slice(0, 2)} was sent hand ${p}`);
    });
  });
  assert.equal(two.store.listening(), 0);

  // The host closes the table while two phones wait: both are told it is gone.
  const latest = await ok(one, id, ANNA, 'read');
  const closing = [ask(one, id, ANNA, 'read', { since: latest.version, wait: 20 }), ask(two, id, BEN, 'read', { since: latest.version, wait: 20 })];
  await until(() => one.store.watching(id) === 1 && two.store.watching(id) === 1, 'both instances to be waiting');
  await ask(two, id, HOST, 'close');
  const told = await Promise.all(closing);
  assert.deepEqual(told.map(r => [r.status, r.body.error.code]), [[404, 'ROOM_GONE'], [404, 'ROOM_GONE']]);
  assert.deepEqual([one.store.listening(), two.store.listening()], [0, 0]);
  assert.deepEqual(errors, []);
});

test('a table past its week is gone although its document is still there, and its code can be taken', { skip }, async () => {
  const { one, two, errors, clock, Timestamp } = instances();
  const id = code();
  await ok(one, id, HOST, 'create', { seats: seatsOf('H???') });
  await ok(two, id, ANNA, 'join', { seat: 1, name: 'Quinn' });
  try {
    clock.skew = 7 * DAY + 60000;
    assert.equal((await raw(one, id)).exists, true);
    await refused(404, 'ROOM_GONE', one, id, HOST, 'read');
    await refused(404, 'ROOM_GONE', two, id, HOST, 'read', { since: 1, wait: 5 });
    await refused(404, 'ROOM_GONE', two, id, BEN, 'join', { seat: 2, name: 'Rae' });
    await refused(404, 'ROOM_GONE', one, id, HOST, 'start');
    assert.deepEqual((await ask(one, id, ANNA, 'leave')).body, { ok: true, view: null });
    assert.equal(JSON.parse((await raw(one, id)).get('room')).seats[1].name, 'Quinn', 'nothing touched the old document');
    const v = await ok(two, id, BEN, 'create', { seats: seatsOf('?H??') });
    assert.deepEqual([v.host, v.version, v.seats[0].open, v.seats[1].name], [true, 0, true, 'Quinn']);
    const snap = await raw(one, id);
    assert.equal(JSON.parse(snap.get('room')).host, deviceOf(BEN));
    assert.ok(snap.get('expiresAt') instanceof Timestamp);
    assert.ok(snap.get('expiresAt').toMillis() > Date.now() + 13 * DAY);
    assert.equal((await ok(one, id, HOST, 'read')).member, false);
    await ask(one, id, BEN, 'close');
  } finally {
    clock.skew = 0;
  }
  // A document somebody damaged: no expiry means expired, so the code is not lost for good.
  const broken = code();
  await one.db.collection('friendRooms').doc(broken).set({ room: '{}', version: 4 });
  await refused(404, 'ROOM_GONE', two, broken, HOST, 'read');
  assert.equal((await ok(two, broken, HOST, 'create', { seats: seatsOf('H???') })).version, 0);
  await ask(two, broken, HOST, 'close');
  assert.equal((await raw(one, broken)).exists, false);
  assert.deepEqual(errors, []);
});

test('the endpoint itself, configured from the environment the emulator sets', { skip }, async () => {
  const handler = require('../api/friend-room.js');
  handler.resetRateLimitsForTests();
  const id = code();
  const call = async (key, op, extra) => {
    const req = new EventEmitter();
    req.method = 'POST';
    req.headers = { origin: 'https://rook-score.vercel.app', 'content-type': 'text/plain;charset=UTF-8', 'x-forwarded-for': '10.2.3.4' };
    req.body = JSON.stringify(Object.assign({ proto: 1, op, id, key }, extra));
    const res = new EventEmitter();
    res.headers = {};
    res.statusCode = 200;
    res.setHeader = (k, v) => {
      res.headers[k.toLowerCase()] = v;
    };
    res.status = c => {
      res.statusCode = c;
      return res;
    };
    res.json = payload => {
      res.body = payload;
      return res;
    };
    res.end = () => res;
    await handler(req, res);
    return res;
  };
  const store = handler.configuredStore();
  try {
    const made = await call(HOST, 'create', { seats: seatsOf('H?bb') });
    assert.equal(made.statusCode, 200, JSON.stringify(made.body));
    assert.equal(made.headers['access-control-allow-origin'], 'https://rook-score.vercel.app');
    const { one } = instances();
    assert.equal((await raw(one, id)).exists, true, 'it wrote to the emulator, in the project the emulator named');

    const waiting = call(HOST, 'read', { since: 0, wait: 20 });
    await until(() => store.listening() === 1, 'the endpoint to be waiting');
    const joined = await call(ANNA, 'join', { seat: 1, name: 'Quinn' });
    assert.equal(joined.statusCode, 200);
    const woke = await waiting;
    assert.deepEqual([woke.statusCode, woke.body.view.version, woke.body.view.seats[1].name], [200, 1, 'Quinn']);
    assert.equal(store.listening(), 0);

    // The real dice: a full deck, dealt.
    const started = await call(HOST, 'start');
    assert.equal(started.statusCode, 200);
    const table = JSON.parse((await raw(one, id)).get('room'));
    const cards = [].concat(...table.game.hands, table.game.nest, table.game.buried, table.game.trick.map(x => x.c));
    for (const t of table.game.tricks) for (const play of t.plays) cards.push(play.c);
    assert.deepEqual(cards.sort((x, y) => x - y), Array.from({ length: 57 }, (_, i) => i));

    assert.equal((await call(NOBODY, 'read', { id: code() })).statusCode, 404);
    assert.deepEqual((await call(HOST, 'close')).body, { ok: true, view: null });
    assert.equal((await raw(one, id)).exists, false);
  } finally {
    handler.resetRateLimitsForTests();
    /* The endpoint keeps its Firestore client for the life of the process, as
       it should. A test process has to end, so it is closed by hand here. */
    await store.db.terminate();
  }
});

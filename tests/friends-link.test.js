'use strict';
// Play with friends: the link between the page and whoever keeps the table
// (play/link.js). The local link is the authority itself and is played here
// with a clock the test turns by hand. The net link is run against the real
// referee (api/friend-room.js on a store in memory) through a pretend network
// that can lose requests and answers, and against a scripted server where
// the order of answers has to be exact.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const E = require('../play/engine.js');
const A = require('../play/ai.js');
const T = require('../play/table.js');
const Shadow = require('../play/shadow.js');
const Rooms = require('../lib/friend-rooms.js');
const { createHandler } = require('../api/friend-room.js');
const Link = require('../play/link.js');

const ORIGIN = 'https://rook-score.vercel.app';
const URL_API = 'https://rook-score.vercel.app/api/friend-room';
const CODE = 'K7M2QX';
const KEYS = ['a', 'b', 'c', 'd', 'e'].map((ch, i) => (ch + String(i)).repeat(24));
const KEY = KEYS[0];
const NAMES = ['Pat', 'Quinn', 'Rae', 'Sol'];
const T0 = 1800000000000;
// The real bots on two samples a decision: quick, and the same on any machine.
const QUICK = { min: 2, max: 2 };
const ROOMY = { general: { windowMs: 60000, max: 1e9 }, create: { windowMs: 60000, max: 1e9 }, miss: { windowMs: 60000, max: 1e9 } };
const K_TABLE = 'localOnly:friendsTable';
const K_FREEZER = 'localOnly:playedRookFreezer';
const K_DEVICE = 'localOnly:friendsDevice';
const K_ROOMS = 'localOnly:friendsRooms';

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const turn = () => new Promise(resolve => setImmediate(resolve));
async function turns(n) {
  for (let i = 0; i < n; i++) await turn();
}
// Wait for something that is about to be true. No sleeping: only the event loop turning.
async function until(check, what) {
  for (let i = 0; i < 20000; i++) {
    if (check()) return;
    await turn();
  }
  assert.fail(`timed out waiting for ${what}`);
}
/* Turns the clock until a promise settles: each time something is waiting to
   be retried, time moves on just far enough for it. */
async function drive(clock, promise) {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  promise.then(mark, mark);
  for (let i = 0; i < 200 && !settled; i++) {
    await turns(10);
    if (settled) break;
    const waits = clock.waits();
    if (waits.length) await clock.advance(Math.min(...waits));
  }
  assert.equal(settled, true, 'the request was answered in the end');
  return promise;
}
async function rejected(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  return assert.fail('expected a rejection');
}

/* ---------- pretend surroundings ---------- */

function memStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    writes: 0,
    removes: 0,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem(k, v) {
      this.writes += 1;
      map.set(k, String(v));
    },
    removeItem(k) {
      this.removes += 1;
      map.delete(k);
    },
    dump: () => Object.fromEntries(map),
    keys: () => Array.from(map.keys()).sort(),
  };
}

function brokenStorage() {
  const boom = () => {
    throw new Error('QuotaExceededError');
  };
  return { getItem: boom, setItem: boom, removeItem: boom };
}

/* A clock and timer queue the test turns by hand. Every timer remembers the
   delay it was set with, so a test can tell a retry from a time limit. */
function fakeClock(start) {
  let now = start || T0;
  let ids = 0;
  let timers = [];
  const sorted = () => timers.slice().sort((a, b) => a.at - b.at || a.id - b.id);
  const c = {
    now: () => now,
    setTimeout(fn, ms) {
      const delay = ms > 0 ? ms : 0;
      const t = { id: ++ids, at: now + delay, ms: delay, fn };
      timers.push(t);
      return t.id;
    },
    clearTimeout(id) {
      timers = timers.filter(t => t.id !== id);
    },
    pending: () => sorted().map(t => t.ms),
    // Timers that are not a request's time limit (8 s to set up or peek, 15 s, 35 s held): retries, gaps and bots.
    waits: () => sorted().map(t => t.ms).filter(ms => ms !== 8000 && ms !== 15000 && ms !== 35000),
    // Runs the one timer that is due first, if it is due within `ms`.
    next(ms) {
      const due = sorted()[0];
      if (!due || due.at > now + (ms || 0)) return false;
      timers = timers.filter(t => t !== due);
      now = Math.max(now, due.at);
      due.fn();
      return true;
    },
    // Moves time on, running what falls due, and lets the event loop turn after each.
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = sorted()[0];
        if (!due || due.at > end) break;
        timers = timers.filter(t => t !== due);
        now = Math.max(now, due.at);
        due.fn();
        await turns(3);
      }
      now = end;
      await turns(3);
    },
  };
  return c;
}

// document or window, as far as the link cares.
function target() {
  const fns = [];
  return {
    hidden: false,
    addEventListener: (type, fn) => fns.push({ type, fn }),
    removeEventListener(type, fn) {
      const k = fns.findIndex(l => l.type === type && l.fn === fn);
      if (k >= 0) fns.splice(k, 1);
    },
    emit(type, ev) {
      for (const l of fns.slice()) if (l.type === type) l.fn(Object.assign({ type }, ev));
    },
    count: () => fns.length,
  };
}

function mockRequest(body) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = { 'content-type': 'text/plain;charset=UTF-8', 'x-forwarded-for': '10.1.2.3', origin: ORIGIN };
  req.body = body;
  return req;
}

function mockResponse() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 200;
  res.body = undefined;
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.status = code => {
    res.statusCode = code;
    return res;
  };
  res.json = payload => {
    res.body = payload;
    return res;
  };
  res.end = () => res;
  return res;
}

const abortError = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
const answerOf = (status, data) => ({ status, ok: status >= 200 && status < 300, text: async () => (typeof data === 'string' ? data : JSON.stringify(data)) });

/* A network in front of the real handler. `rule(body, call)` may say what
   happens to a request:
     'lose'         it never reaches the server
     'lose-answer'  the server acts on it, the answer never arrives
     'hang'         it never reaches the server and never fails either
     { status, text }  something else answers instead of the server */
function network(handler) {
  const net = {
    calls: [],
    rule: null,
    fetch(url, init) {
      assert.equal(url, URL_API);
      assert.equal(init.method, 'POST');
      assert.deepEqual(init.headers, { 'Content-Type': 'text/plain' }, 'no preflight: plain text');
      assert.equal(init.cache, 'no-store');
      assert.equal(typeof init.body, 'string');
      const body = JSON.parse(init.body);
      assert.equal(body.proto, 1);
      const call = { body, text: init.body, verdict: undefined };
      net.calls.push(call);
      call.verdict = net.rule ? net.rule(body, call) : undefined;
      const verdict = call.verdict;
      return new Promise((resolve, reject) => {
        const signal = init.signal;
        let over = false;
        const lose = () => reject(new TypeError('Failed to fetch'));
        if (verdict === 'lose') return void setImmediate(lose);
        if (verdict === 'hang') {
          if (signal) signal.addEventListener('abort', () => reject(abortError()));
          return undefined;
        }
        if (verdict && typeof verdict === 'object') return void setImmediate(() => resolve(answerOf(verdict.status, verdict.text)));
        const req = mockRequest(init.body);
        const res = mockResponse();
        if (signal) {
          signal.addEventListener('abort', () => {
            if (over) return;
            over = true;
            // How a platform tells the handler that the caller hung up.
            req.emit('aborted');
            res.emit('close');
            reject(abortError());
          });
        }
        Promise.resolve(handler(req, res)).then(() => {
          if (over) return;
          over = true;
          if (verdict === 'lose-answer') lose();
          else resolve(answerOf(res.statusCode, res.body));
        });
        return undefined;
      });
    },
    of: op => net.calls.filter(c => c.body.op === op),
  };
  return net;
}

/* A server that says only what the test tells it to, one request at a time. */
function scripted() {
  const calls = [];
  return {
    calls,
    fetch(url, init) {
      return new Promise((resolve, reject) => {
        const call = {
          url,
          init,
          text: init.body,
          body: JSON.parse(init.body),
          open: true,
          aborted: false,
          answer(status, data) {
            call.open = false;
            resolve(answerOf(status, data));
          },
          fail() {
            call.open = false;
            reject(new TypeError('Failed to fetch'));
          },
        };
        if (init.signal) {
          init.signal.addEventListener('abort', () => {
            call.aborted = true;
            if (!call.open) return;
            call.open = false;
            reject(abortError());
          });
        }
        calls.push(call);
      });
    },
    open: () => calls.filter(c => c.open),
    last: () => calls[calls.length - 1],
  };
}

const seatView = (name, mine) => ({ name, kind: 'human', open: !name, mine: !!mine, host: false });
// A view as the server would send it, as far as the link looks at one.
function fakeView(version, o) {
  return Object.assign({
    proto: 1, id: CODE, version, member: true, host: false,
    seats: [seatView('Pat', true), seatView('Quinn'), seatView('Rae'), seatView('Sol')],
    phase: 'bid', rules: { target: 500, mustWinByBid: false }, gameNo: 1, gameId: 'friends-' + CODE + '-1',
    actor: 0, seq: version, from: version, events: [],
  }, o);
}
const refusal = (code, message) => ({ error: { code, message: message || 'No: ' + code } });

/* One phone talking to a scripted server. */
function lone(o) {
  const s = scripted();
  const clock = fakeClock();
  const storage = (o && o.storage) || memStorage();
  const doc = target();
  const win = target();
  const logged = [];
  const opts = {
    fetch: s.fetch, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now,
    rng: (o && o.rng) || (() => 0), storage, doc, win, url: URL_API, log: e => logged.push(e),
  };
  return { s, clock, storage, doc, win, opts, logged };
}

/* The real referee, a pretend network, and as many phones as the test wants. */
function rig(o) {
  const store = Rooms.memoryStore();
  const errors = [];
  const seed = (o && o.seed) || 7;
  const handler = createHandler({
    store, now: () => T0, rng: A.mulberry32(seed), aiRng: A.mulberry32(seed + 1), aiOptions: QUICK,
    logError: (...args) => errors.push(args.join(' ')), limits: ROOMY,
  });
  const net = network(handler);
  const clock = fakeClock();
  const phones = [];
  function phone(n) {
    const storage = memStorage();
    const doc = target();
    const win = target();
    const opts = {
      fetch: net.fetch, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now,
      rng: A.mulberry32(100 + n), storage, doc, win, url: URL_API, log: e => errors.push(String(e && e.stack)),
    };
    const p = { storage, doc, win, opts, key: KEYS[n], link: null, heard: 0 };
    phones.push(p);
    return p;
  }
  const table = id => JSON.parse(store.peek(id).json);
  // Hang everything up, and check the server is holding nothing open afterwards.
  async function done() {
    for (const p of phones) if (p.link) p.link.stop();
    await until(() => store.watching() === 0, 'the server to let go of its watchers');
    assert.deepEqual(errors, []);
  }
  return { store, handler, net, clock, errors, phone, phones, table, done };
}

/* A table from four letters, one per seat: H is a person on the host's
   phone, A B C are people on phones 1 2 3, b is a bot. Everyone has joined. */
async function seatedRig(mix, o) {
  const r = rig(o);
  const host = r.phone(0);
  const seats = [...mix].map((ch, i) => (ch === 'H' ? { kind: 'here', name: NAMES[i] } : ch === 'b' ? { kind: 'bot' } : { kind: 'open' }));
  host.link = await Link.createNet({ key: host.key, seats, mustWinByBid: false }, host.opts);
  const id = host.link.id;
  for (let i = 0; i < 4; i++) {
    const n = 'ABC'.indexOf(mix[i]) + 1;
    if (n < 1) continue;
    const p = r.phones[n] || r.phone(n);
    if (!p.link) p.link = Link.net({ id, key: p.key }, p.opts);
    await p.link.join(i, NAMES[i]);
  }
  for (const p of r.phones) p.link.on(() => {
    p.heard += 1;
  });
  return Object.assign(r, { id, host });
}

// A legal move for the seat that is to act, chosen from that seat's own view of the table.
function sensible(view, dice) {
  if (view.phase === 'scored') return { kind: 'deal', handNo: view.handNo };
  const seat = view.actor;
  const G = Shadow.build(view, seat);
  if (view.phase === 'bid') {
    const o = E.bidOptions(G);
    const pass = o.canPass && (G.high > 0 || dice() < 0.6);
    return { kind: 'bid', seat, amount: pass ? null : o.min };
  }
  if (view.phase === 'nest') {
    const count = [0, 0, 0, 0];
    for (const c of G.hands[0]) if (c !== E.BIRD) count[E.suitOf(c)] += 1;
    const trump = count.indexOf(Math.max(...count));
    const plan = E.discardPlan(G.hands[0], trump);
    return { kind: 'nest', seat, trump, discards: plan.locked.concat(plan.pool.slice(0, plan.pick)) };
  }
  const legal = E.legalPlays(G, 0);
  return { kind: 'play', seat, card: legal[Math.floor(dice() * legal.length)] };
}

const sameVersion = phones => phones.every(p => p.link.view && p.link.view.version === phones[0].link.view.version);

/* ---------- the helpers ---------- */

test('the device key is made once with the system dice, kept, and survives storage that fails', () => {
  const storage = memStorage();
  let asked = 0;
  const crypto = {
    getRandomValues(box) {
      asked += 1;
      for (let i = 0; i < box.length; i++) box[i] = (i * 37 + 5) % 256;
      return box;
    },
  };
  const key = Link.deviceKey(storage, crypto);
  assert.match(key, /^[a-f0-9]{48}$/);
  assert.equal(asked, 1);
  assert.equal(key.slice(0, 6), '052a4f');
  assert.deepEqual(JSON.parse(storage.getItem(K_DEVICE)), { key });
  assert.equal(Link.deviceKey(storage, crypto), key);
  assert.equal(asked, 1, 'the stored key is used, not a new one');

  // With the real dice two browsers never share a key.
  const a = Link.deviceKey(memStorage());
  const b = Link.deviceKey(memStorage());
  assert.match(a, /^[a-f0-9]{48}$/);
  assert.notEqual(a, b);

  // What is stored but is not a key is replaced; a key stored as bare text is accepted.
  for (const junk of ['not json', '{"key":"short"}', '[]', 'null', JSON.stringify({ key: 'G'.repeat(48) })]) {
    const s = memStorage({ [K_DEVICE]: junk });
    const made = Link.deviceKey(s);
    assert.match(made, /^[a-f0-9]{48}$/);
    assert.deepEqual(JSON.parse(s.getItem(K_DEVICE)), { key: made });
  }
  assert.equal(Link.deviceKey(memStorage({ [K_DEVICE]: JSON.stringify(KEY) })), KEY);

  // Storage that throws: no exception, and the same key for as long as the page lives.
  const broken = brokenStorage();
  const spare = Link.deviceKey(broken);
  assert.match(spare, /^[a-f0-9]{48}$/);
  assert.equal(Link.deviceKey(broken), spare);
  const none = Link.deviceKey(null);
  assert.match(none, /^[a-f0-9]{48}$/);
  assert.equal(Link.deviceKey(null), none);
  // A key made for a store that failed is not handed to another browser's store.
  assert.notEqual(Link.deviceKey(memStorage()), spare);
  assert.notEqual(Link.deviceKey(brokenStorage()), spare);
  // Storage that reads but will not write (a full disk): the same key until it can be kept.
  const full = memStorage();
  const write = full.setItem;
  full.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  const unkept = Link.deviceKey(full);
  assert.equal(Link.deviceKey(full), unkept);
  full.setItem = write;
  assert.equal(Link.deviceKey(full), unkept);
  assert.deepEqual(JSON.parse(full.getItem(K_DEVICE)), { key: unkept }, 'kept as soon as storage allows');

  // Storage that cannot be read is not written over: the real key may still be in there.
  const kept = JSON.stringify({ key: KEY });
  let wrote = 0;
  const deaf = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      wrote += 1;
    },
    removeItem() {
      wrote += 1;
    },
    kept,
  };
  assert.match(Link.deviceKey(deaf), /^[a-f0-9]{48}$/);
  assert.equal(wrote, 0);
});

test('recent tables: newest first, five at most, and no trouble from damaged data', () => {
  const storage = memStorage();
  assert.deepEqual(Link.rooms(storage), []);
  const codes = ['AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD', 'EEEEEE', 'FFFFFF'];
  codes.forEach((id, i) => Link.remember(storage, id, 100 + i));
  assert.deepEqual(Link.rooms(storage).map(r => r.id), ['FFFFFF', 'EEEEEE', 'DDDDDD', 'CCCCCC', 'BBBBBB']);
  assert.deepEqual(Link.rooms(storage)[0], { id: 'FFFFFF', at: 105 });

  // Remembering one again moves it to the front without a second entry.
  Link.remember(storage, 'CCCCCC', 200);
  assert.deepEqual(Link.rooms(storage).map(r => r.id), ['CCCCCC', 'FFFFFF', 'EEEEEE', 'DDDDDD', 'BBBBBB']);
  assert.deepEqual(Link.forget(storage, 'EEEEEE').map(r => r.id), ['CCCCCC', 'FFFFFF', 'DDDDDD', 'BBBBBB']);
  assert.deepEqual(Link.rooms(storage).map(r => r.id), ['CCCCCC', 'FFFFFF', 'DDDDDD', 'BBBBBB']);
  // Forgetting what is not there writes nothing.
  const writes = storage.writes;
  Link.forget(storage, 'ZZZZZZ');
  assert.equal(storage.writes, writes);
  // Something that is not a code is not remembered.
  Link.remember(storage, 'abc', 300);
  Link.remember(storage, 'AAAAA0', 300);
  assert.equal(Link.rooms(storage).length, 4);
  for (const id of ['CCCCCC', 'FFFFFF', 'DDDDDD', 'BBBBBB']) Link.forget(storage, id);
  assert.equal(storage.getItem(K_ROOMS), null, 'an empty list is not kept');

  // Damaged lists.
  for (const junk of ['{{{', '"text"', '{"id":"AAAAAA"}', 'null', '7']) {
    assert.deepEqual(Link.rooms(memStorage({ [K_ROOMS]: junk })), []);
  }
  const mixed = JSON.stringify([null, 5, { id: 'bad' }, { id: 'AAAAAA', at: 'x' }, { id: 'AAAAAA', at: 9 }, [], { id: 'BBBBBB', at: 3 },
    { id: 'CCCCCC' }, { id: 'DDDDDD', at: 1 }, { id: 'EEEEEE', at: 1 }, { id: 'FFFFFF', at: 1 }, { id: 'GGGGGG', at: 1 }]);
  const s = memStorage({ [K_ROOMS]: mixed });
  assert.deepEqual(Link.rooms(s), [{ id: 'AAAAAA', at: 0 }, { id: 'BBBBBB', at: 3 }, { id: 'CCCCCC', at: 0 }, { id: 'DDDDDD', at: 1 }, { id: 'EEEEEE', at: 1 }]);
  Link.remember(s, 'HHHHHH', 50);
  assert.deepEqual(JSON.parse(s.getItem(K_ROOMS)).map(r => r.id), ['HHHHHH', 'AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD']);

  // A list that cannot be read is not replaced by a shorter one.
  let wrote = 0;
  const deaf = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      wrote += 1;
    },
    removeItem() {
      wrote += 1;
    },
  };
  assert.deepEqual(Link.remember(deaf, 'AAAAAA', 1), [{ id: 'AAAAAA', at: 1 }]);
  assert.deepEqual(Link.forget(deaf, 'AAAAAA'), []);
  assert.equal(wrote, 0);
  // Storage that throws.
  const broken = brokenStorage();
  assert.deepEqual(Link.rooms(broken), []);
  assert.deepEqual(Link.remember(broken, 'AAAAAA', 1), [{ id: 'AAAAAA', at: 1 }]);
  assert.deepEqual(Link.forget(broken, 'AAAAAA'), []);
  assert.deepEqual(Link.rooms(null), []);
});

test('table codes come from the alphabet, and the service address follows the page', () => {
  const dice = A.mulberry32(3);
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const c = Link.code(dice);
    assert.equal(T.isCode(c), true, c);
    seen.add(c);
  }
  assert.ok(seen.size > 195);
  assert.equal(Link.code(A.mulberry32(3)), Link.code(A.mulberry32(3)));
  assert.equal(T.isCode(Link.code()), true);
  assert.notEqual(Link.code(), Link.code());
  // Dice that roll out of range still give a code.
  assert.equal(T.isCode(Link.code(() => 1)), true);
  assert.equal(T.isCode(Link.code(() => NaN)), true);

  assert.equal(Link.api({ hostname: 'marvj69.github.io', href: 'https://marvj69.github.io/rook_score/play.html#t=ABCDEF' }), 'https://rook-score.vercel.app/api/friend-room');
  assert.equal(Link.api({ hostname: 'rook-score.vercel.app', href: 'https://rook-score.vercel.app/play.html' }), 'https://rook-score.vercel.app/api/friend-room');
  assert.equal(Link.api({ hostname: 'x-git-y.vercel.app', href: 'https://x-git-y.vercel.app/play.html?a=1#b' }), 'https://x-git-y.vercel.app/api/friend-room');
  assert.equal(Link.api({ hostname: 'localhost', href: 'http://localhost:3000/sub/play.html' }), 'http://localhost:3000/sub/api/friend-room');
  assert.equal(Link.api(null), 'api/friend-room');
  assert.equal(Link.api(), 'api/friend-room');
});

/* ---------- the local link ---------- */

function localRig(o) {
  const storage = (o && o.storage) || memStorage();
  const clock = fakeClock();
  const rng = A.mulberry32((o && o.seed) || 5);
  const logged = [];
  const win = target();
  /* One sample a thought: with two, a stall of a few milliseconds between the AI's two clock
     readings (a busy machine) splits the thought over two ticks, and the counts below drift. */
  const opts = { storage, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now, rng, ai: { min: 1, max: 1 }, doc: null, win, log: e => logged.push(e) };
  return { storage, clock, rng, logged, win, opts };
}
const localSeats = mix => [...mix].map((ch, i) => (ch === 'H' ? { kind: 'here', name: NAMES[i] } : ch === '?' ? { kind: 'open' } : { kind: 'bot' }));
const botUp = v => v.actor >= 0 && v.seats[v.actor].kind === 'bot';

test('a local table: made, dealt and stored, with every person on this device', async () => {
  const r = localRig();
  const link = Link.newLocal({ seats: localSeats('HbHb'), mustWinByBid: true }, r.opts);
  assert.equal(link.kind, 'local');
  assert.equal(link.status, 'ok');
  assert.equal(link.error, null);
  assert.match(link.id, /^L[A-HJ-NP-Z2-9]{8}$/);
  const v = link.view;
  assert.equal(v.id, link.id);
  assert.deepEqual([v.member, v.host, v.phase, v.handNo, v.rules.mustWinByBid, v.pure], [true, true, 'bid', 1, true, false]);
  assert.deepEqual(v.seats.map(s => [s.name, s.kind, s.mine]), [['Pat', 'human', true], ['Milo', 'bot', false], ['Rae', 'human', true], ['Remy', 'bot', false]]);
  assert.deepEqual(Object.keys(v.events[0].hands), ['0', '2'], 'both people are dealt in on this device');
  const stored = JSON.parse(r.storage.getItem(K_TABLE));
  assert.deepEqual(stored.seats.map(s => s.owner), ['local', null, 'local', null]);
  assert.equal(stored.host, 'local');
  assert.deepEqual(r.storage.keys(), [K_TABLE]);

  // The requests that mean nothing at a table like this.
  assert.equal(await link.join(1, 'Quinn'), link.view);
  assert.equal(await link.start(), link.view);
  const leaving = await rejected(link.leave());
  assert.ok(leaving instanceof Link.LinkError);
  assert.equal(leaving.code, 'BAD_REQUEST');
  assert.equal(link.view.version, v.version);
  link.stop();

  // Seats that will not do: nothing is stored and no link is made.
  const empty = localRig();
  const thrown = (seats, code) => {
    assert.throws(() => Link.newLocal({ seats }, empty.opts), e => e instanceof Link.LinkError && e.code === code && e.message.length > 0, code);
  };
  thrown(localSeats('H?bb'), 'BAD_REQUEST');
  thrown(localSeats('bbbb'), 'BAD_REQUEST');
  thrown([{ kind: 'here', name: 'Pat' }, { kind: 'here', name: 'pat' }, { kind: 'bot' }, { kind: 'bot' }], 'NAME_TAKEN');
  thrown([{ kind: 'here', name: 'You' }, { kind: 'bot' }, { kind: 'bot' }, { kind: 'bot' }], 'BAD_NAME');
  thrown(undefined, 'BAD_REQUEST');
  assert.deepEqual(empty.storage.keys(), []);
  assert.equal(empty.clock.pending().length, 0);
  assert.equal(Link.local(empty.opts), null);
});

test('a local table plays a whole game, one bot move a tick, and survives a reload at every step', async () => {
  const r = localRig({ seed: 21 });
  let link = Link.newLocal({ seats: localSeats('HbHb'), mustWinByBid: false }, r.opts);
  const dice = A.mulberry32(9);
  let botMoves = 0;
  let humanMoves = 0;
  let deals = 0;
  let heard = 0;
  for (let guard = 0; ; guard++) {
    assert.ok(guard < 6000, 'the game ends');
    // The page is closed and opened again: a new link from what is stored.
    const before = link.view;
    link.stop();
    assert.equal(r.clock.pending().length, 0, 'a stopped link leaves no timer');
    link = Link.local(r.opts);
    assert.ok(link, 'the stored table is found');
    assert.deepEqual(link.view, before, 'and is exactly the table that was left');
    const told = [];
    link.on(l => {
      heard += 1;
      told.push(l.view.version);
    });
    const v = link.view;
    if (v.phase === 'over') break;
    if (botUp(v)) {
      assert.deepEqual(r.clock.pending(), [0], 'the bot is due, off the call stack');
      assert.equal(link.view, v, 'nothing has moved yet');
      assert.equal(r.clock.next(), true);
      assert.equal(link.view.version, v.version + 1, 'one tick, one bot move');
      assert.equal(told.length, 0, 'listeners hear of it after the tick, not inside it');
      await turn();
      assert.deepEqual(told, [v.version + 1]);
      botMoves += 1;
    } else {
      assert.equal(r.clock.pending().length, 0, 'no bot is thinking while a person is to act');
      const action = sensible(v, dice);
      const frozen = JSON.stringify(action);
      const promise = link.act(action);
      assert.equal(told.length, 0, 'never told from inside act');
      const got = await promise;
      assert.equal(JSON.stringify(action), frozen, 'the action handed in is not altered');
      assert.equal(got, link.view);
      assert.equal(got.version, v.version + 1);
      assert.deepEqual(told, [v.version + 1]);
      if (action.kind === 'deal') deals += 1;
      else humanMoves += 1;
    }
    assert.equal(JSON.parse(r.storage.getItem(K_TABLE)).version, link.view.version, 'every step is stored');
  }
  const end = link.view;
  assert.equal(end.phase, 'over');
  assert.ok(end.winner === 0 || end.winner === 1);
  assert.equal(end.pure, false, 'bots played: not a game for the statistics');
  assert.ok(end.endedAt > 0 && end.log.length === end.handNo);
  assert.ok(botMoves > 50 && humanMoves > 50 && deals === end.handNo - 1, `${botMoves} bot moves, ${humanMoves} by people, ${deals} deals`);
  assert.ok(heard >= botMoves + humanMoves);
  assert.deepEqual(r.logged, []);

  // Another game at the same table, and then the table is closed.
  const again = await link.act({ kind: 'again', gameNo: end.gameNo });
  assert.deepEqual([again.gameNo, again.phase, again.handNo], [end.gameNo + 1, 'bid', 1]);
  while (botUp(link.view)) assert.equal(r.clock.next(), true);
  assert.equal(r.clock.pending().length, 0);
  let gone = 0;
  link.on(l => {
    gone += l.status === 'gone' ? 1 : 0;
  });
  await link.close();
  assert.equal(link.status, 'gone');
  assert.deepEqual(link.error, { code: 'ROOM_GONE', message: 'This table has been closed.' });
  assert.equal(r.storage.getItem(K_TABLE), null);
  await turn();
  assert.equal(gone, 1);
  assert.equal((await rejected(link.act({ kind: 'deal', handNo: 1 }))).code, 'ROOM_GONE');
  await link.close();
  assert.equal(Link.local(r.opts), null);
  link.stop();
});

test('a local bot thinks in slices, and a plan made for a table that has changed is thrown away', async t => {
  const r = localRig({ seed: 2 });
  const real = T.botPlan;
  let plans = 0;
  let steps = 0;
  t.after(() => {
    T.botPlan = real;
  });
  // The real plan, but its thinking takes three slices.
  T.botPlan = (table, rng, opts) => {
    const plan = real(table, rng, opts);
    plans += 1;
    if (!plan || !plan.job) return plan;
    const job = plan.job;
    let n = 0;
    plan.job = {
      done: false,
      result: null,
      step(ms) {
        assert.equal(ms, 6, 'a few milliseconds at a time');
        steps += 1;
        if (++n < 3) return;
        A.runJob(job);
        this.result = job.result;
        this.done = true;
      },
    };
    return plan;
  };
  // Dealt until a bot is first to speak.
  let link = null;
  for (let i = 0; i < 20 && !link; i++) {
    const l = Link.newLocal({ seats: localSeats('HbHb') }, r.opts);
    if (botUp(l.view)) link = l;
    else l.stop();
  }
  assert.ok(link);
  const v0 = link.view;
  const bot = v0.actor;
  assert.equal(r.clock.next(), true);
  assert.deepEqual([plans, steps], [1, 1]);
  assert.equal(link.view, v0, 'still thinking: nothing shown, nothing half done');
  assert.equal(JSON.parse(r.storage.getItem(K_TABLE)).version, v0.version);
  assert.deepEqual(r.clock.pending(), [0]);

  // A reload in the middle of a thought: the bot starts thinking again and gets there.
  link.stop();
  link = Link.local(r.opts);
  assert.deepEqual(link.view, v0);
  for (let i = 0; i < 3; i++) assert.equal(r.clock.next(), true);
  assert.equal(link.view.version, v0.version + 1);
  assert.equal(link.view.events[v0.events.length].p, bot);
  assert.deepEqual([plans, steps], [2, 4]);

  // The same again, but the host takes the bot's seat while it is thinking.
  let found = null;
  for (let guard = 0; guard < 3000 && !found; guard++) {
    const v = link.view;
    if (botUp(v) && v.phase === 'play') found = v;
    else if (botUp(v)) r.clock.next();
    else await link.act(sensible(v, r.rng));
  }
  assert.ok(found, 'a bot is to play a card');
  const seat = found.actor;
  const before = [plans, steps];
  assert.equal(r.clock.next(), true);
  assert.deepEqual([plans, steps], [before[0] + 1, before[1] + 1]);
  const seated = await link.setSeat(seat, { kind: 'here', name: 'Nico' });
  assert.equal(seated.version, found.version + 1);
  assert.deepEqual([seated.seats[seat].name, seated.seats[seat].mine, seated.seq, seated.actor], ['Nico', true, found.seq, seat]);
  // The thought that was under way is dropped, and nothing more is due: a person is to play.
  while (r.clock.next()) { /* run whatever is left */ }
  assert.deepEqual([plans, steps], [before[0] + 1, before[1] + 1], 'the stale plan was neither stepped nor made again');
  assert.equal(link.view.seq, found.seq, 'the bot did not play the card');
  const played = await link.act(sensible(link.view, r.rng));
  assert.equal(played.seq > found.seq, true);

  // A seat cannot be left open at a table nobody else can reach.
  const open = await rejected(link.setSeat(seat, { kind: 'open' }));
  assert.equal(open.code, 'BAD_REQUEST');
  assert.equal(link.view.seats[seat].name, 'Nico');
  assert.deepEqual(link.error, { code: 'BAD_REQUEST', message: open.message });
  // And back to a bot, which takes up the game where the person left it.
  const v1 = (await link.setSeat(seat, { kind: 'bot' })).version;
  assert.equal(link.error, null, 'the last refusal is forgotten once something works');
  assert.equal(link.view.pure, false);
  while (botUp(link.view)) assert.equal(r.clock.next(), true);
  assert.ok(link.view.version >= v1);
  assert.equal(link.view.seats[seat].kind, 'bot');
  link.stop();
  assert.deepEqual(r.logged, []);
});

test('a local bot that fails is tried again, then plays the plainest move, and never leaves half a move', async t => {
  const realPlan = T.botPlan;
  const realCommit = T.botCommit;
  t.after(() => {
    T.botPlan = realPlan;
    T.botCommit = realCommit;
  });
  const botFirst = r => {
    for (let i = 0; i < 30; i++) {
      const l = Link.newLocal({ seats: localSeats('Hbbb') }, r.opts);
      if (botUp(l.view)) return l;
      l.stop();
    }
    return assert.fail('no deal put a bot first');
  };

  // Fails once: a pause, then the ordinary move.
  let r = localRig({ seed: 31 });
  let link = botFirst(r);
  let v0 = link.view;
  let fail = 1;
  T.botPlan = (...args) => {
    if (fail-- > 0) throw new Error('the bot fell over');
    return realPlan(...args);
  };
  assert.equal(r.clock.next(), true);
  assert.equal(link.view, v0);
  assert.equal(link.status, 'ok');
  assert.deepEqual(r.clock.pending(), [400], 'tried again after a pause');
  assert.equal(r.clock.next(), false, 'not before the pause is over');
  assert.equal(r.clock.next(400), true);
  assert.equal(link.view.version, v0.version + 1);
  assert.equal(r.logged.length, 1);
  while (botUp(link.view)) assert.equal(r.clock.next(), true);
  assert.equal(link.error, null);
  link.stop();

  // Fails every time it thinks: after two tries the plainest legal move is made instead.
  r = localRig({ seed: 32 });
  link = botFirst(r);
  v0 = link.view;
  let asked = 0;
  T.botPlan = () => {
    asked += 1;
    throw new Error('the bot cannot think');
  };
  assert.equal(r.clock.next(), true);
  assert.equal(r.clock.next(400), true);
  assert.equal(asked, 2);
  assert.equal(link.view, v0);
  assert.equal(r.clock.next(400), true);
  assert.equal(asked, 2, 'the third go does not ask the bot to think');
  assert.equal(link.view.version, v0.version + 1);
  const ev = link.view.events[v0.events.length];
  assert.deepEqual([ev.e, ev.p], ['bid', v0.actor]);
  // The table goes on like that, bot after bot, until a person is to act.
  for (let i = 0; i < 400 && botUp(link.view); i++) r.clock.next(400);
  assert.equal(botUp(link.view), false);
  assert.equal(link.status, 'ok');
  link.stop();
  T.botPlan = realPlan;

  // Cannot move at all: the table is exactly as it was, the link says so, and seating a person frees it.
  r = localRig({ seed: 33 });
  link = botFirst(r);
  v0 = link.view;
  const stored = r.storage.getItem(K_TABLE);
  T.botCommit = () => {
    throw new Error('the table would not take it');
  };
  let told = 0;
  link.on(() => {
    told += 1;
  });
  for (let i = 0; i < 10; i++) r.clock.next(400);
  assert.equal(r.clock.pending().length, 0, 'it stops trying');
  assert.equal(r.logged.length, 3);
  assert.equal(link.view, v0);
  assert.equal(r.storage.getItem(K_TABLE), stored);
  assert.equal(link.status, 'ok');
  assert.deepEqual(link.error, { code: 'UNAVAILABLE', message: 'A bot could not make its move.' });
  await turn();
  assert.equal(told, 1);
  T.botCommit = realCommit;
  const seat = v0.actor;
  const v1 = await link.setSeat(seat, { kind: 'here', name: 'Nico' });
  assert.equal(link.error, null);
  assert.deepEqual([v1.actor, v1.seats[seat].mine], [seat, true]);
  await link.act(sensible(link.view, r.rng));
  while (botUp(link.view)) assert.equal(r.clock.next(), true);
  link.stop();
});

test('a local table plays on when storage throws, and a second tap is refused, not played', async () => {
  const r = localRig({ storage: brokenStorage(), seed: 41 });
  assert.equal(Link.local(r.opts), null);
  const link = Link.newLocal({ seats: localSeats('HHHH') }, r.opts);
  assert.equal(link.status, 'ok');
  assert.equal(link.view.pure, true);
  for (let i = 0; i < 30; i++) {
    const v = link.view;
    const got = await link.act(sensible(v, r.rng));
    assert.equal(got.version, v.version + 1);
  }
  // Two taps on one card: the first is the move, the second is told it is not that seat's turn.
  // At the start of a trick, so the seat that plays is not the one to play next.
  const leading = view => view.phase === 'play' && Shadow.build(view, view.actor).trick.length === 0;
  for (let guard = 0; !leading(link.view); guard++) {
    assert.ok(guard < 200);
    await link.act(sensible(link.view, r.rng));
  }
  const v = link.view;
  const action = sensible(v, r.rng);
  const first = link.act(action);
  const second = link.act(action);
  assert.equal((await first).seq, v.seq + 1);
  const err = await rejected(second);
  assert.ok(err instanceof Link.LinkError);
  assert.equal(err.code, 'NOT_YOUR_TURN');
  assert.equal(typeof err.message, 'string');
  assert.equal(link.view.seq, v.seq + 1, 'one card was played');
  assert.deepEqual(link.error, { code: 'NOT_YOUR_TURN', message: err.message });
  // Nonsense is refused with a code, and changes nothing.
  for (const bad of [null, 'play', { kind: 'fly' }, { kind: 'play', seat: 9, card: 1 }]) {
    const e = await rejected(link.act(bad));
    assert.equal(e.code, 'BAD_REQUEST');
  }
  assert.equal(link.view.seq, v.seq + 1);
  await link.close();
  assert.equal(link.status, 'gone');
  link.stop();
  assert.deepEqual(r.logged, []);
});

test('a damaged stored table is removed and reported as none, without throwing', () => {
  const good = localRig();
  const l = Link.newLocal({ seats: localSeats('HbHb') }, good.opts);
  l.stop();
  const text = good.storage.getItem(K_TABLE);
  const table = () => JSON.parse(text);
  const edit = fn => {
    const t = table();
    fn(t);
    return JSON.stringify(t);
  };
  const damaged = {
    'not JSON': '{"proto":1,"id":"LAB',
    'empty text': '',
    'a number': '7',
    'an array': '[]',
    'null': 'null',
    "the first draft's table": JSON.stringify({ game: { phase: 'bid', hands: [[], [], [], []] }, seats: [{ name: 'Player 1', type: 'local' }], version: 3 }),
    'another release': edit(t => { t.proto = 2; }),
    "someone else's table": edit(t => { t.host = 'abc'; }),
    'three seats': edit(t => { t.seats.pop(); }),
    'a seat held elsewhere': edit(t => { t.seats[0].owner = 'abc'; }),
    'an open seat': edit(t => { t.seats[0] = { name: '', kind: 'human', owner: null }; }),
    'no game': edit(t => { delete t.game; }),
    'never dealt': edit(t => { t.game.phase = 'idle'; }),
    'a hand missing': edit(t => { t.game.hands.pop(); }),
    'cards that are not cards': edit(t => { t.game.hands[0][0] = 'ace'; }),
    'nobody to act': edit(t => { t.game.bidTurn = 7; }),
    'no events': edit(t => { delete t.events; }),
    'no version': edit(t => { t.version = 'x'; }),
    'no log': edit(t => { t.game.log = null; }),
  };
  for (const [what, junk] of Object.entries(damaged)) {
    const r = localRig({ storage: memStorage({ [K_TABLE]: junk, [K_DEVICE]: 'keep', [K_ROOMS]: 'keep' }) });
    assert.doesNotThrow(() => assert.equal(Link.local(r.opts), null, what), what);
    assert.deepEqual(r.storage.keys(), [K_DEVICE, K_ROOMS], `${what}: removed, and nothing else touched`);
    assert.equal(r.clock.pending().length, 0);
  }
  // The undamaged one is still good, so the list above is what broke each of them.
  const r = localRig({ storage: memStorage({ [K_TABLE]: text }) });
  const link = Link.local(r.opts);
  assert.ok(link);
  assert.equal(r.storage.getItem(K_TABLE), text, 'opening a table does not rewrite it');
  link.stop();
  // Nothing stored, no storage at all, and storage that will not answer.
  assert.equal(Link.local(localRig().opts), null);
  assert.equal(Link.local(Object.assign(localRig().opts, { storage: null })), null);
  assert.equal(Link.local(localRig({ storage: brokenStorage() }).opts), null);
});

test('one table, one keeper: a second link or another tab takes over and the first steps aside', async () => {
  // A second link on the same storage.
  const r = localRig({ seed: 51 });
  const first = Link.newLocal({ seats: localSeats('HbHb') }, r.opts);
  let news = [];
  first.on(l => news.push(l.status));
  const second = Link.local(r.opts);
  assert.ok(second);
  assert.equal(first.status, 'gone');
  assert.equal(first.error.code, 'ROOM_GONE');
  assert.equal(news.length, 0);
  await turn();
  assert.deepEqual(news, ['gone']);
  assert.equal((await rejected(first.act({ kind: 'deal', handNo: 1 }))).code, 'ROOM_GONE');
  assert.equal(second.status, 'ok');
  assert.equal(r.storage.getItem(K_TABLE) !== null, true, 'the table itself is untouched');
  // Closing the one that stepped aside does not remove the table the other is playing.
  await first.close();
  assert.equal(r.storage.getItem(K_TABLE) !== null, true);
  // A brand new table replaces the old one and its link.
  const third = Link.newLocal({ seats: localSeats('HHbb') }, r.opts);
  assert.equal(second.status, 'gone');
  assert.equal(JSON.parse(r.storage.getItem(K_TABLE)).id, third.id);
  assert.equal(r.win.count(), 1, 'only the live link is listening');
  third.stop();
  assert.equal(r.win.count(), 0);
  assert.equal(r.clock.pending().length, 0);

  // Another tab (which shares the storage but not this page's memory) moves first.
  const tab = localRig({ seed: 52 });
  const mine = Link.newLocal({ seats: localSeats('HHHH') }, tab.opts);
  const theirs = JSON.parse(tab.storage.getItem(K_TABLE));
  T.act(theirs, 'local', sensible(T.view(theirs, 'local'), tab.rng), 5);
  const theirText = JSON.stringify(theirs);
  tab.storage.setItem(K_TABLE, theirText);
  const v = mine.view;
  const err = await rejected(mine.act(sensible(v, tab.rng)));
  assert.equal(err.code, 'ROOM_GONE');
  assert.match(err.message, /somewhere else/);
  assert.equal(mine.status, 'gone');
  assert.equal(mine.view, v);
  assert.equal(tab.storage.getItem(K_TABLE), theirText, "the other tab's table is not written over");
  await mine.close();
  assert.equal(tab.storage.getItem(K_TABLE), theirText);
  // Closing, too, leaves a table this link did not put there.
  const closer = localRig({ seed: 53 });
  const closing = Link.newLocal({ seats: localSeats('HHHH') }, closer.opts);
  closer.storage.setItem(K_TABLE, theirText);
  await closing.close();
  assert.equal(closing.status, 'gone');
  assert.equal(closer.storage.getItem(K_TABLE), theirText);
  // Opened again, this tab carries on from the other one's table.
  const resumed = Link.local(tab.opts);
  assert.equal(resumed.view.version, theirs.version);

  // The same, heard through the browser's storage event before any move here.
  news = [];
  resumed.on(l => news.push(l.status));
  tab.win.emit('storage', { key: K_ROOMS, newValue: '[]' });
  tab.win.emit('storage', { key: K_TABLE, newValue: null });
  tab.win.emit('storage', { key: K_TABLE, newValue: tab.storage.getItem(K_TABLE) });
  assert.equal(resumed.status, 'ok', 'other keys, a removal and its own text are not a takeover');
  tab.win.emit('storage', { key: K_TABLE, newValue: theirText + ' ' });
  assert.equal(resumed.status, 'gone');
  await turn();
  assert.deepEqual(news, ['gone']);
  assert.equal(tab.win.count(), 0);
  resumed.stop();
});

test('a stopped local link is silent: no timers, no listeners, no moves', async () => {
  const r = localRig({ seed: 61 });
  let link = null;
  for (let i = 0; i < 30 && !link; i++) {
    const l = Link.newLocal({ seats: localSeats('Hbbb') }, r.opts);
    if (botUp(l.view)) link = l;
    else l.stop();
  }
  let told = 0;
  const off = link.on(() => {
    told += 1;
  });
  assert.equal(typeof off, 'function');
  const v = link.view;
  // A move is made and the link stopped before the listener could hear of it.
  assert.equal(r.clock.next(), true);
  assert.equal(link.view.version, v.version + 1);
  link.stop();
  link.stop();
  await turns(3);
  assert.equal(told, 0, 'no callbacks after stop');
  assert.equal(r.clock.pending().length, 0);
  assert.equal(r.win.count(), 0);
  for (const p of [link.act({ kind: 'deal', handNo: 1 }), link.setSeat(1, { kind: 'bot' }), link.join(0, 'x'), link.start(), link.close()]) {
    assert.equal((await rejected(p)).code, 'STOPPED');
  }
  assert.equal(link.view.version, v.version + 1);
  assert.ok(r.storage.getItem(K_TABLE), 'stopping is not closing: the table is still stored');
});

/* ---------- listeners ---------- */

test('listeners are called after the call that changed things, each on its own, and not once removed', async () => {
  const r = localRig({ seed: 71 });
  const link = Link.newLocal({ seats: localSeats('HHHH') }, r.opts);
  const heard = [];
  const offA = link.on(l => heard.push('a' + l.view.version));
  link.on(() => {
    throw new Error('a listener with a bug');
  });
  link.on(l => heard.push('c' + l.view.version));
  assert.equal(typeof link.on('not a function'), 'function');
  const v = link.view.version;
  const p = link.act(sensible(link.view, r.rng));
  assert.deepEqual(heard, [], 'not from inside act');
  await p;
  assert.deepEqual(heard, ['a' + (v + 1), 'c' + (v + 1)], 'the broken listener did not stop the others');
  assert.equal(r.logged.length, 1);
  assert.match(String(r.logged[0]), /a listener with a bug/);
  // Two changes in one go are told once, with the latest view.
  heard.length = 0;
  const p1 = link.act(sensible(link.view, r.rng));
  const p2 = link.act(sensible(link.view, r.rng));
  await Promise.all([p1, p2]);
  assert.deepEqual(heard, ['a' + (v + 3), 'c' + (v + 3)]);
  // A listener that was taken off hears no more, even when taken off by another listener mid-round.
  heard.length = 0;
  offA();
  offA();
  let offD = null;
  const offE = link.on(() => {
    heard.push('e');
    offD();
  });
  offD = link.on(() => heard.push('d'));
  await link.act(sensible(link.view, r.rng));
  assert.deepEqual(heard, ['c' + (v + 4), 'e']);
  offE();
  // A listener that stops the link ends the round there.
  heard.length = 0;
  link.on(() => {
    heard.push('stop');
    link.stop();
  });
  link.on(() => heard.push('late'));
  await link.act(sensible(link.view, r.rng));
  await turns(2);
  assert.deepEqual(heard, ['c' + (v + 5), 'stop']);
});

/* ---------- the net link against the real referee ---------- */

test('four phones on four keys: set up, join, start and play a whole game through the real referee', async () => {
  const r = rig({ seed: 11 });
  const [host, anna, ben, cleo] = [0, 1, 2, 3].map(r.phone);
  for (const p of r.phones) p.key = Link.deviceKey(p.storage);
  assert.equal(new Set(r.phones.map(p => p.key)).size, 4);

  host.link = await Link.createNet({ key: host.key, seats: [{ kind: 'here', name: 'Pat' }, { kind: 'open' }, { kind: 'open' }, { kind: 'open' }], mustWinByBid: false }, host.opts);
  const id = host.link.id;
  assert.equal(T.isCode(id), true);
  assert.equal(host.link.kind, 'net');
  assert.equal(host.link.status, 'ok');
  assert.deepEqual([host.link.view.member, host.link.view.host, host.link.view.phase], [true, true, 'lobby']);
  assert.deepEqual(Link.rooms(host.storage).map(x => x.id), [id], 'the host remembers the table it made');
  assert.deepEqual(r.net.calls[0].body, { proto: 1, op: 'create', id, key: host.key, seats: [{ kind: 'here', name: 'Pat' }, { kind: 'open' }, { kind: 'open' }, { kind: 'open' }], mustWinByBid: false });

  // The others know only the code. They look before they sit, typed in whatever case.
  const guests = [anna, ben, cleo];
  for (const p of guests) {
    p.link = Link.net({ id: ' ' + id.toLowerCase() + ' ', key: p.key }, p.opts);
    assert.equal(p.link.id, id);
    assert.equal(p.link.status, 'connecting');
    assert.equal(p.link.view, null);
  }
  for (const p of r.phones) p.link.on(() => {
    p.heard += 1;
  });
  await until(() => guests.every(p => p.link.view), 'the first views');
  for (const p of guests) {
    assert.equal(p.link.status, 'ok');
    assert.deepEqual([p.link.view.member, p.link.view.events.length], [false, 0]);
    assert.deepEqual(Link.rooms(p.storage), [], 'looking is not joining: nothing is remembered yet');
  }
  for (const p of guests) {
    const firstRead = r.net.of('read').find(c => c.body.key === p.key);
    assert.deepEqual(firstRead.body, { proto: 1, op: 'read', id, key: p.key }, 'the first read does not wait');
  }

  // Too early: a refusal with the referee's own code and words, and the link carries on.
  const early = await rejected(host.link.start());
  assert.ok(early instanceof Link.LinkError);
  assert.deepEqual([early.code, early.message], ['NOT_READY', 'Every seat needs a player or a bot.']);
  assert.deepEqual(host.link.error, { code: 'NOT_READY', message: 'Every seat needs a player or a bot.' });
  assert.equal(host.link.status, 'ok');

  for (let i = 0; i < 3; i++) {
    const v = await guests[i].link.join(i + 1, NAMES[i + 1]);
    assert.equal(v.seats[i + 1].mine, true);
    assert.equal(v, guests[i].link.view);
    assert.deepEqual(Link.rooms(guests[i].storage).map(x => x.id), [id], 'seated: remembered');
  }
  const taken = await rejected(cleo.link.join(1, 'Zed'));
  assert.equal(taken.code, 'SEAT_TAKEN');
  const started = await host.link.start();
  assert.equal(started.phase, 'bid');
  assert.equal(host.link.error, null, 'a success clears the last refusal');
  await until(() => sameVersion(r.phones), 'everyone to see the deal');

  // Everyone is now waiting on the server, not asking over and over.
  const dice = A.mulberry32(5);
  let moves = 0;
  const readsAtStart = r.net.of('read').length;
  for (let guard = 0; ; guard++) {
    assert.ok(guard < 4000, 'the game ends');
    const any = host.link.view;
    if (any.phase === 'over') break;
    const mover = any.phase === 'scored' ? r.phones[moves % 4] : r.phones.find(p => p.link.view.seats[any.actor].mine);
    assert.ok(mover, 'the seat to act belongs to a phone');
    const before = mover.link.view;
    const after = await mover.link.act(sensible(before, dice));
    assert.equal(after.version, before.version + 1);
    moves += 1;
    await until(() => sameVersion(r.phones), `everyone to see move ${moves}`);
    // Each phone holds only its own cards.
    for (const p of r.phones) {
      const deal = p.link.view.events.find(ev => ev.e === 'deal');
      if (deal) assert.equal(Object.keys(deal.hands).length, 1);
    }
  }
  assert.ok(moves > 100, `${moves} moves`);
  const table = r.table(id);
  for (const p of r.phones) {
    const v = p.link.view;
    assert.deepEqual([v.phase, v.version, v.pure, v.winner, v.gameId], ['over', table.version, true, table.game.winner, 'friends-' + id + '-1']);
    assert.equal(p.link.status, 'ok');
    assert.ok(p.heard > moves / 2);
  }
  assert.equal(host.link.view.final.pure, true, 'four people, start to finish: a game for the statistics');
  // Long polling: about one read per phone per change, not a stream of them.
  const reads = r.net.of('read').length - readsAtStart;
  assert.ok(reads <= (moves + 2) * 4 + 8, `${reads} reads for ${moves} moves`);
  const acts = r.net.of('act');
  assert.equal(acts.length, moves);
  const mids = acts.map(c => c.body.action.mid);
  assert.equal(new Set(mids).size, moves, 'every move has a number of its own');
  for (const m of mids) assert.ok(typeof m === 'string' && m.length > 8 && m.length <= 40, m);
  assert.equal(r.clock.waits().length, 0, 'nothing was retried and nothing is waiting to be');
  await r.done();
  assert.equal(r.clock.pending().length, 0, 'stopped links leave no timers');
  for (const p of r.phones) assert.deepEqual([p.doc.count(), p.win.count()], [0, 0]);
});

test('a waiting read is woken by the server the moment someone else moves', async () => {
  const r = await seatedRig('HAbb');
  const [host, anna] = r.phones;
  await host.link.start();
  await until(() => sameVersion(r.phones), 'the deal');
  // Both phones now have exactly one read held open at the server, asking about the version they have.
  await until(() => r.store.watching(r.id) === 2, 'two held reads');
  const held = r.net.of('read').slice(-2).map(c => c.body);
  for (const b of held) assert.deepEqual([b.since, b.wait], [host.link.view.version, 25]);
  const reads = r.net.of('read').length;
  await turns(20);
  assert.equal(r.net.of('read').length, reads, 'held, not repeated');
  assert.equal(r.clock.waits().length, 0);

  const dice = A.mulberry32(3);
  for (let i = 0; i < 12; i++) {
    const any = host.link.view;
    const mover = any.phase === 'scored' ? host : r.phones.find(p => p.link.view.seats[any.actor].mine);
    const other = mover === host ? anna : host;
    const was = other.heard;
    const v = await mover.link.act(sensible(mover.link.view, dice));
    // The other phone's clock is never turned: the news comes down the held request.
    await until(() => other.link.view.version === v.version, 'the other phone to be woken');
    assert.ok(other.heard > was);
    assert.equal(r.clock.waits().length, 0);
  }
  await r.done();
});

test('lost answers and lost requests: every request lands exactly once', async () => {
  // create
  const r = rig({ seed: 3 });
  const host = r.phone(0);
  let lost = 0;
  r.net.rule = body => (body.op === 'create' && lost++ < 1 ? 'lose-answer' : undefined);
  const creating = Link.createNet({ key: host.key, seats: [{ kind: 'here', name: 'Pat' }, { kind: 'open' }, { kind: 'bot' }, { kind: 'bot' }] }, host.opts);
  await until(() => r.clock.waits().length === 1, 'create to be retried');
  assert.equal(r.store.size(), 1, 'the table was made although the answer was lost');
  host.link = await drive(r.clock, creating);
  assert.equal(r.store.size(), 1, 'and asking again did not make a second one');
  const creates = r.net.of('create');
  assert.equal(creates.length, 2);
  assert.equal(creates[0].text, creates[1].text, 'the retry is the same request, word for word');
  const id = host.link.id;
  assert.equal(host.link.view.host, true);

  // join: the answer is lost, then the request itself, then it gets through
  const anna = r.phone(1);
  anna.link = Link.net({ id, key: anna.key }, anna.opts);
  await until(() => anna.link.view, 'a first view');
  lost = 0;
  r.net.rule = body => (body.op === 'join' ? ['lose-answer', 'lose'][lost++] : undefined);
  const joining = anna.link.join(1, 'Quinn');
  await until(() => r.table(id).seats[1].name === 'Quinn', 'the join to land');
  assert.equal(anna.link.view.seats[1].mine || r.net.of('join').length >= 1, true);
  const joined = await drive(r.clock, joining);
  assert.deepEqual([joined.seats[1].name, joined.seats[1].mine, joined.member], ['Quinn', true, true]);
  const joins = r.net.of('join');
  assert.equal(joins.length, 3);
  assert.ok(joins.every(c => c.text === joins[0].text));
  assert.equal(anna.link.status, 'ok');
  assert.deepEqual(Link.rooms(anna.storage).map(x => x.id), [id]);
  assert.deepEqual(r.table(id).seats.map(x => x.name), ['Pat', 'Quinn', 'Juno', 'Remy']);

  // start: the one request the server refuses the second time. The link sees that it landed.
  lost = 0;
  r.net.rule = body => (body.op === 'start' && lost++ < 1 ? 'lose-answer' : undefined);
  const started = await drive(r.clock, host.link.start());
  assert.equal(r.net.of('start').length, 2);
  assert.equal(started.phase, 'bid');
  assert.equal(host.link.error, null);
  assert.equal(r.table(id).game.handNo, 1, 'dealt once');
  await until(() => sameVersion(r.phones), 'both phones to see the deal');

  // act: three in a row lost, first the answers and then the requests
  const dice = A.mulberry32(8);
  for (const fault of ['lose-answer', 'lose', 'lose-answer', 'lose']) {
    const any = host.link.view;
    assert.notEqual(any.phase, 'scored');
    const mover = r.phones.find(p => p.link.view.seats[any.actor].mine);
    const before = mover.link.view;
    const seqBefore = r.table(id).seq;
    const actsBefore = r.net.of('act').length;
    lost = 0;
    r.net.rule = body => (body.op === 'act' && lost++ < 3 ? fault : undefined);
    const after = await drive(r.clock, mover.link.act(sensible(before, dice)));
    const acts = r.net.of('act').slice(actsBefore);
    assert.equal(acts.length, 4);
    assert.ok(acts.every(c => c.text === acts[0].text), 'the same move, with the same number, every time');
    const table = r.table(id);
    assert.equal(table.moves[Rooms.deviceOf(mover.key)], acts[0].body.action.mid);
    // One move by a person, then whatever the bots did: the person's own event appears exactly once.
    const mine = table.events.filter(ev => ev.i >= seqBefore && ev.p === before.actor && ev.e !== 'nest');
    assert.equal(mine.length, 1, 'the move was made once');
    assert.equal(after.version, table.version);
    assert.equal(mover.link.status, 'ok');
    await until(() => sameVersion(r.phones), 'both phones to agree');
  }
  r.net.rule = null;
  await r.done();
});

test('the host opens a seat and the answer is lost: the guest who sits down before the retry keeps the seat', async () => {
  // The defect: the retry of "open this seat" opened it a second time, putting out whoever had just taken it.
  const r = await seatedRig('HAbb', { seed: 5 });
  const { host, id } = r;
  const ben = r.phone(2);
  ben.link = Link.net({ id, key: ben.key }, ben.opts);
  await until(() => ben.link.view, 'a first view');
  // The first asking lands and its answer is lost; the host's line then stays down for a while.
  let lost = 0;
  let down = true;
  r.net.rule = body => (body.op !== 'seat' ? undefined : lost++ < 1 ? 'lose-answer' : down ? 'lose' : undefined);
  const opening = host.link.setSeat(2, { kind: 'open' });
  await until(() => ben.link.view.seats[2].open, 'Ben to see the seat open');
  const sat = await ben.link.join(2, 'Rae');
  assert.equal(sat.seats[2].mine, true);
  const version = r.table(id).version;
  assert.equal(r.table(id).seats[2].owner, Rooms.deviceOf(ben.key));
  // Now the host's retry gets through, word for word.
  down = false;
  const view = await drive(r.clock, opening);
  const seats = r.net.of('seat');
  assert.ok(seats.length >= 2);
  assert.ok(seats.every(c => c.text === seats[0].text));
  assert.equal(typeof seats[0].body.mid, 'string', 'the request carries a number, which is how the server knows it again');
  assert.deepEqual([view.seats[2].name, view.seats[2].open], ['Rae', false], 'the host is shown the table as it now is');
  assert.equal(r.table(id).version, version, 'the retry changed nothing');
  assert.equal(r.table(id).seats[2].owner, Rooms.deviceOf(ben.key));
  assert.equal(host.link.error, null);
  await until(() => sameVersion(r.phones), 'everyone to agree');
  assert.equal(ben.link.view.seats[2].mine, true);

  // The same for the guest's side of it: a join that landed is not made again once the host has taken the seat back.
  await ben.link.leave();
  lost = 0;
  down = true;
  r.net.rule = body => (body.op !== 'join' ? undefined : lost++ < 1 ? 'lose-answer' : down ? 'lose' : undefined);
  const joining = ben.link.join(2, 'Rae');
  await until(() => r.table(id).seats[2].owner === Rooms.deviceOf(ben.key), 'the join to land');
  await until(() => host.link.view.seats[2].name === 'Rae', 'the host to see Ben sit down');
  await host.link.setSeat(2, { kind: 'open' });
  const after = r.table(id).version;
  down = false;
  const told = await drive(r.clock, joining);
  assert.ok(r.net.of('join').filter(c => c.body.mid === r.net.of('join').pop().body.mid).length >= 2, 'the join was sent again under its own number');
  assert.deepEqual([told.member, told.seats[2].open], [false, true], 'Ben is shown that he no longer sits there');
  assert.equal(r.table(id).version, after, 'and the retry did not sit him back down');
  r.net.rule = null;
  await r.done();
});

test('a move says which table it was made at: a copy of a pass that turns up in the next hand is refused', async () => {
  const r = await seatedRig('HHHH', { seed: 11 });
  const { host, id } = r;
  const link = host.link;
  const dice = A.mulberry32(21);
  const post = async text => {
    const res = mockResponse();
    await r.handler(mockRequest(text), res);
    return res;
  };
  await link.start();
  // Every pass made, as it went over the wire, by seat and hand.
  const passes = [];
  let found = null;
  for (let guard = 0; guard < 400 && !found; guard++) {
    const v = link.view;
    assert.notEqual(v.phase, 'over');
    if (v.phase === 'bid') {
      const old = passes.find(x => x.seat === v.actor && x.hand < v.handNo);
      if (old && E.bidOptions(Shadow.build(v, v.actor)).canPass) {
        found = old;
        break;
      }
    }
    const before = r.net.of('act').length;
    const action = sensible(v, dice);
    await link.act(action);
    const sent = r.net.of('act')[before];
    assert.equal(sent.body.action.at, v.seq, 'each move is stamped with the table it was made at');
    if (action.kind === 'bid' && action.amount === null) passes.push({ seat: action.seat, hand: v.handNo, text: sent.text });
  }
  assert.ok(found, 'a seat that passed in an earlier hand is to bid again, and could pass');
  const stored = () => r.store.peek(id).json;
  const before = stored();
  // The very request, late: refused.
  let res = await post(found.text);
  assert.deepEqual([res.statusCode, res.body.error.code], [409, 'STALE']);
  // Even if nothing else told the server it was old (as after the page was closed and opened again), `at` does.
  const body = JSON.parse(found.text);
  body.action.mid = 'anotherpage.1';
  res = await post(JSON.stringify(body));
  assert.deepEqual([res.statusCode, res.body.error.code], [409, 'STALE']);
  assert.equal(stored(), before, 'and the table is as it was');
  // What that saves the table from: the same copy without it is a pass nobody made.
  delete body.action.at;
  body.action.mid = 'anotherpage.2';
  res = await post(JSON.stringify(body));
  assert.equal(res.statusCode, 200);
  const last = r.table(id).events.filter(ev => ev.e === 'bid').pop();
  assert.deepEqual([last.p, last.a], [found.seat, null]);
  await r.done();
});

test('a whole game on a network that loses a third of everything: every move lands once and everyone ends on the same table', async () => {
  for (const seed of [1, 2, 3]) {
    const r = await seatedRig('HAbC', { seed: 40 + seed });
    const chaos = A.mulberry32(seed);
    const counts = { lose: 0, 'lose-answer': 0, other: 0, through: 0 };
    r.net.rule = () => {
      const x = chaos();
      if (x < 0.12) return (counts.lose += 1, 'lose');
      if (x < 0.24) return (counts['lose-answer'] += 1, 'lose-answer');
      counts.other += x < 0.34 ? 1 : 0;
      if (x < 0.28) return { status: 503, text: JSON.stringify(refusal('UNAVAILABLE')) };
      if (x < 0.31) return { status: 404, text: '<html><body>Not found</body></html>' };
      if (x < 0.34) return { status: 429, text: JSON.stringify(refusal('RATE_LIMITED')) };
      counts.through += 1;
      return undefined;
    };
    // Everyone has caught up with the server, however many tries that takes.
    const caughtUp = async what => {
      const there = () => r.phones.every(p => p.link.view && p.link.view.version === r.table(r.id).version);
      for (let i = 0; i < 400 && !there(); i++) {
        await turns(10);
        const waits = r.clock.waits();
        if (!there() && waits.length) await r.clock.advance(Math.min(...waits));
      }
      assert.equal(there(), true, `everyone caught up ${what}`);
    };
    await drive(r.clock, r.host.link.start());
    const dice = A.mulberry32(seed + 50);
    let moves = 0;
    for (let guard = 0; ; guard++) {
      assert.ok(guard < 4000, 'the game ends');
      await caughtUp(`after move ${moves}`);
      const any = r.host.link.view;
      if (any.phase === 'over') break;
      const mover = any.phase === 'scored' ? r.phones[moves % 3] : r.phones.find(p => p.link.view.seats[any.actor].mine);
      assert.ok(mover, 'a person is to act: the bot has moved');
      const before = mover.link.view;
      // drive() fails the test if this is ever refused: a move made twice would be.
      const after = await drive(r.clock, mover.link.act(sensible(before, dice)));
      assert.ok(after.version > before.version);
      moves += 1;
    }
    const table = r.table(r.id);
    const mids = new Set(r.net.of('act').map(c => c.body.action.mid));
    assert.equal(mids.size, moves, 'one number per move, however often it was sent');
    assert.ok(r.net.of('act').length > moves * 1.2, 'and many were sent more than once');
    assert.ok(counts.lose > 50 && counts['lose-answer'] > 50 && counts.other > 30, JSON.stringify(counts));
    for (const p of r.phones) {
      assert.deepEqual([p.link.view.phase, p.link.view.version, p.link.view.pure], ['over', table.version, false]);
      assert.equal(p.link.status === 'ok' || p.link.status === 'offline', true);
      assert.deepEqual(Link.rooms(p.storage).map(x => x.id), [r.id], 'no failure made a phone forget its table');
      assert.deepEqual(p.link.view.log, r.host.link.view.log);
    }
    r.net.rule = null;
    await r.done();
  }
});

test('a refusal is final: it rejects with the code and message, and the view is brought up to date', async () => {
  const r = await seatedRig('HAbb');
  const [host, anna] = r.phones;
  assert.equal((await rejected(anna.link.start())).code, 'NOT_HOST');
  assert.equal((await rejected(anna.link.setSeat(2, { kind: 'open' }))).code, 'NOT_HOST');
  assert.equal((await rejected(anna.link.close())).code, 'NOT_HOST');
  assert.equal((await rejected(host.link.leave())).code, 'BAD_REQUEST', 'the host closes instead of leaving');
  assert.equal((await rejected(host.link.join(1, 'Zed'))).code, 'SEAT_TAKEN');
  assert.equal((await rejected(host.link.setSeat(1, { kind: 'here', name: 'pat' }))).code, 'NAME_TAKEN');
  assert.equal((await rejected(host.link.setSeat(2, { kind: 'bot', name: ' ' }))).code, 'BAD_NAME');
  await host.link.start();
  await until(() => sameVersion(r.phones), 'the deal');
  const v = host.link.view;
  const mover = r.phones.find(p => p.link.view.seats[v.actor].mine);
  const idle = mover === host ? anna : host;
  const idleSeat = idle.link.view.seats.findIndex(s => s.mine);
  const reads = r.net.of('read').length;
  const err = await rejected(idle.link.act({ kind: 'bid', seat: idleSeat, amount: 100 }));
  assert.deepEqual([err.code, err.message], ['NOT_YOUR_TURN', 'It is not your turn.']);
  assert.deepEqual(idle.link.error, { code: 'NOT_YOUR_TURN', message: 'It is not your turn.' });
  assert.equal(idle.link.status, 'ok');
  // The fresh look that follows a refusal: a read that does not wait.
  await until(() => r.net.of('read').length > reads, 'a fresh read');
  const fresh = r.net.of('read')[reads].body;
  assert.equal(has(fresh, 'wait'), false);
  const bad = await rejected(mover.link.act({ kind: 'bid', seat: v.actor, amount: 3 }));
  assert.equal(bad.code, 'ILLEGAL');
  assert.equal((await rejected(mover.link.act('bid'))).code, 'BAD_REQUEST');
  // Refusals cost nothing: the table is where it was and the next real move goes through.
  assert.equal(r.table(r.id).version, v.version);
  const ok = await mover.link.act(sensible(mover.link.view, A.mulberry32(1)));
  assert.equal(ok.version > v.version, true);
  assert.equal(mover.link.error, null);
  await r.done();
});

test('leaving gives the seat up and forgets the table; closing ends it for everyone', async () => {
  const r = await seatedRig('HABb');
  const [host, anna, ben] = r.phones;
  await until(() => sameVersion(r.phones), 'everyone seated');
  assert.deepEqual(Link.rooms(anna.storage).map(x => x.id), [r.id]);
  const left = await anna.link.leave();
  assert.deepEqual([left.member, left.seats[1].open], [false, true]);
  assert.deepEqual(Link.rooms(anna.storage), [], 'a table left on purpose is not offered again');
  assert.equal(anna.link.status, 'ok', 'still watching, as anyone with the code may');
  await until(() => host.link.view.seats[1].open, 'the host to see the empty seat');
  // Leaving again is still leaving.
  assert.equal((await anna.link.leave()).member, false);
  // Back in, and remembered again.
  await anna.link.join(1, 'Quinn');
  assert.deepEqual(Link.rooms(anna.storage).map(x => x.id), [r.id]);

  const news = [];
  ben.link.on(l => news.push(l.status));
  await host.link.close();
  assert.equal(host.link.status, 'gone');
  assert.deepEqual(host.link.error, { code: 'ROOM_GONE', message: 'This table has been closed.' });
  assert.deepEqual(Link.rooms(host.storage), []);
  assert.equal(r.store.size(), 0);
  assert.equal((await rejected(host.link.start())).code, 'ROOM_GONE');
  // The others are told by their held reads, and the referee's "gone" is the one thing that forgets a table.
  await until(() => anna.link.status === 'gone' && ben.link.status === 'gone', 'the guests to hear');
  for (const p of [anna, ben]) {
    assert.deepEqual(p.link.error, { code: 'ROOM_GONE', message: 'This table has closed or expired.' });
    assert.deepEqual(Link.rooms(p.storage), []);
    assert.ok(p.link.view, 'the last view stays for the screen to show');
    assert.deepEqual([p.doc.count(), p.win.count()], [0, 0]);
    assert.equal((await rejected(p.link.act({ kind: 'deal', handNo: 1 }))).code, 'ROOM_GONE');
  }
  assert.equal(news[news.length - 1], 'gone');
  const calls = r.net.calls.length;
  await r.clock.advance(60000);
  assert.equal(r.net.calls.length, calls, 'a gone table is not asked about again');
  assert.equal(r.clock.pending().length, 0);
  // Leaving a table that has closed is a success too.
  const late = r.phone(4);
  late.link = Link.net({ id: r.id, key: late.key }, late.opts);
  await late.link.leave();
  assert.equal(late.link.status, 'gone');
  await late.link.leave();
  await late.link.close();
  assert.equal((await rejected(late.link.join(1, 'Quinn'))).code, 'ROOM_GONE');
  await r.done();
});

test('setting up a table: a taken code is swapped for another, and trouble is reported, not retried for ever', async () => {
  // The first code the dice give is in use by someone else.
  const r = rig();
  const other = r.phone(1);
  const host = r.phone(0);
  const dice = A.mulberry32(100);
  const first = Link.code(dice);
  const second = Link.code(dice);
  const seats = [{ kind: 'here', name: 'Pat' }, { kind: 'bot' }, { kind: 'bot' }, { kind: 'open' }];
  const res = mockResponse();
  await r.handler(mockRequest(JSON.stringify({ proto: 1, op: 'create', id: first, key: other.key, seats })), res);
  assert.equal(res.statusCode, 200);
  host.link = await Link.createNet({ key: host.key, seats, mustWinByBid: true }, host.opts);
  assert.equal(host.link.id, second);
  assert.equal(host.link.view.rules.mustWinByBid, true);
  assert.deepEqual(r.net.of('create').map(c => c.body.id), [first, second]);
  assert.equal(r.store.size(), 2);
  await r.done();

  // Five codes in a row taken: that is the answer.
  let l = lone({ rng: A.mulberry32(4) });
  let p = Link.createNet({ key: KEY, seats }, l.opts);
  for (let i = 0; i < 5; i++) {
    await until(() => l.s.calls.length === i + 1, 'the next try');
    l.s.calls[i].answer(409, refusal('CODE_TAKEN', 'That table code is already in use.'));
  }
  let err = await rejected(p);
  assert.deepEqual([err.code, err.message], ['CODE_TAKEN', 'That table code is already in use.']);
  assert.equal(new Set(l.s.calls.map(c => c.body.id)).size, 5);
  assert.equal(l.s.calls.length, 5);
  assert.deepEqual(l.storage.keys(), []);

  // Seats that will not do are refused here, without a request.
  l = lone();
  for (const [bad, code] of [[[{ kind: 'here', name: '' }, { kind: 'bot' }, { kind: 'bot' }, { kind: 'bot' }], 'BAD_NAME'], [[{ kind: 'open' }, { kind: 'bot' }, { kind: 'bot' }, { kind: 'bot' }], 'BAD_REQUEST'], [null, 'BAD_REQUEST']]) {
    assert.equal((await rejected(Link.createNet({ key: KEY, seats: bad }, l.opts))).code, code);
  }
  assert.equal((await rejected(Link.createNet({ key: 'nope', seats }, l.opts))).code, 'BAD_REQUEST');
  assert.equal((await rejected(Link.createNet(null, l.opts))).code, 'BAD_REQUEST');
  assert.equal(l.s.calls.length, 0);

  // No network: two tries on the same code, then the person is told.
  l = lone();
  p = rejected(Link.createNet({ key: KEY, seats }, l.opts));
  for (let i = 0; i < 2; i++) {
    await until(() => l.s.calls.length === i + 1, 'the next try');
    assert.deepEqual(l.clock.pending(), [8000], 'each try has eight seconds');
    l.s.calls[i].fail();
    await turns(3);
    if (i < 1) {
      assert.deepEqual(l.clock.waits(), [1000]);
      await l.clock.advance(1000);
    }
  }
  err = await p;
  assert.equal(err.code, 'OFFLINE');
  assert.ok(err.message.length > 10);
  assert.equal(new Set(l.s.calls.map(c => c.text)).size, 1, 'the same code each time, so a table made unseen is found again');
  assert.equal(l.clock.pending().length, 0);

  // The referee's own answers are passed on as they are.
  for (const [status, code] of [[429, 'RATE_LIMITED'], [503, 'NOT_CONFIGURED'], [426, 'UPDATE'], [403, 'ORIGIN_NOT_ALLOWED'], [400, 'BAD_REQUEST']]) {
    l = lone();
    p = Link.createNet({ key: KEY, seats }, l.opts);
    await until(() => l.s.calls.length === 1, 'the request');
    l.s.calls[0].answer(status, refusal(code, 'Because ' + code));
    err = await rejected(p);
    assert.deepEqual([err.code, err.message], [code, 'Because ' + code]);
    assert.equal(l.s.calls.length, 1);
    assert.equal(l.clock.pending().length, 0);
  }
  // A server having a bad moment is tried again, and its words are used if it never recovers.
  l = lone();
  p = rejected(Link.createNet({ key: KEY, seats }, l.opts));
  for (let i = 0; i < 2; i++) {
    await until(() => l.s.calls.length === i + 1, 'the next try');
    l.s.calls[i].answer(503, refusal('UNAVAILABLE', 'Try again in a moment.'));
    await turns(3);
    await l.clock.advance(2000);
  }
  err = await p;
  assert.equal(l.s.calls.length, 2);
  assert.deepEqual([err.code, err.message], ['UNAVAILABLE', 'Try again in a moment.']);
});

/* ---------- the net link against a scripted server ---------- */

// A link that has had its first view and is now waiting on a held read.
async function settledLink(o) {
  const l = lone(o);
  // `first`: what the first view says beyond fakeView's (a game in progress with seat 0 this phone's).
  const first = (o && o.first) || {};
  const link = Link.net({ id: CODE, key: KEY }, l.opts);
  l.link = link;
  l.heard = [];
  link.on(x => l.heard.push(x.status + ':' + (x.view ? x.view.version : '-')));
  assert.equal(l.s.calls.length, 1, 'reading starts at once');
  assert.deepEqual(l.s.calls[0].body, { proto: 1, op: 'read', id: CODE, key: KEY });
  assert.deepEqual(l.s.calls[0].init.headers, { 'Content-Type': 'text/plain' });
  assert.deepEqual([l.s.calls[0].init.method, l.s.calls[0].init.cache, l.s.calls[0].url], ['POST', 'no-store', URL_API]);
  assert.deepEqual(l.clock.pending(), [15000]);
  l.s.calls[0].answer(200, { view: fakeView(5, first) });
  await turns(3);
  assert.equal(link.view.version, 5);
  assert.equal(link.status, 'ok');
  assert.equal(l.s.calls.length, 2);
  assert.deepEqual(l.s.calls[1].body, { proto: 1, op: 'read', id: CODE, key: KEY, since: 5, wait: 25 });
  assert.deepEqual(l.clock.pending(), [35000], 'a waiting read is given longer than the server will hold it');
  return l;
}

test('the view only moves forward, whatever order answers arrive in', async () => {
  const l = await settledLink();
  const { link, s } = l;
  const held = s.calls[1];
  // A move is sent while the read is held.
  const action = Object.freeze({ kind: 'bid', seat: 0, amount: 100 });
  const acting = link.act(action);
  assert.deepEqual(action, { kind: 'bid', seat: 0, amount: 100 }, 'the action handed in is not altered');
  assert.equal(s.calls.length, 3);
  assert.equal(s.calls[2].body.op, 'act');
  assert.deepEqual(Object.keys(s.calls[2].body.action).sort(), ['amount', 'at', 'kind', 'mid', 'seat']);
  assert.equal(s.calls[2].body.action.at, 5, 'the move says which table it was made at');
  s.calls[2].answer(200, { view: fakeView(7, { mark: 'seven' }) });
  const v7 = await acting;
  assert.equal(v7, link.view);
  assert.deepEqual([v7.version, v7.mark], [7, 'seven']);
  // The held read now answers with what the table was before that move got its answer.
  l.heard.length = 0;
  held.answer(200, { view: fakeView(6) });
  await turns(3);
  assert.equal(link.view, v7, 'an older view does not replace a newer one');
  assert.deepEqual(l.heard, [], 'and nobody is told of it');
  // The next read asks from where the link really is, at once (the server had news).
  assert.equal(s.calls.length, 4);
  assert.deepEqual([s.calls[3].body.since, s.calls[3].body.wait], [7, 25]);
  // The same version again with other contents, and far older ones: all dropped.
  s.calls[3].answer(200, { view: fakeView(7, { mark: 'impostor' }) });
  await turns(3);
  assert.equal(link.view, v7);
  await l.clock.advance(800);
  s.last().answer(200, { view: fakeView(2) });
  await turns(3);
  assert.equal(link.view, v7);
  // The read that is open now, turning the clock until there is one.
  const openRead = async () => {
    for (let i = 0; i < 40 && !s.open().some(c => c.body.op === 'read'); i++) await l.clock.advance(500);
    const open = s.open().filter(c => c.body.op === 'read');
    assert.equal(open.length, 1);
    return open[0];
  };
  for (const odd of [{ view: fakeView('8') }, { view: fakeView(8.5) }, { view: null }, { view: [] }, {}, { view: fakeView(8, { seats: [] }) }, { view: fakeView(8, { events: null }) }]) {
    (await openRead()).answer(200, odd);
    await turns(3);
    assert.equal(link.view, v7, JSON.stringify(odd).slice(0, 30));
    assert.equal(link.status, 'offline', 'an answer that makes no sense is a bad line');
  }
  // A view of some other table is not a view of this one.
  (await openRead()).answer(200, { view: fakeView(9, { id: 'ZZZZZZ' }) });
  await turns(3);
  assert.equal(link.view, v7);
  assert.equal(link.status, 'offline');
  (await openRead()).answer(200, { view: fakeView(7) });
  await turns(3);
  assert.equal(link.status, 'ok');
  assert.equal(link.view, v7);
  // Answers to two moves arriving the wrong way round.
  const a = link.act({ kind: 'play', seat: 0, card: 1 });
  const b = link.act({ kind: 'play', seat: 0, card: 2 });
  const acts = () => s.calls.filter(c => c.body.op === 'act' && c.open);
  assert.equal(acts().length, 1, 'one move in flight at a time');
  acts()[0].answer(200, { view: fakeView(9) });
  const v9 = await a;
  assert.equal(v9.version, 9);
  await turns(2);
  assert.equal(acts().length, 1);
  acts()[0].answer(200, { view: fakeView(8) });
  assert.equal(await b, v9, 'a success resolves with the latest view, never an older one');
  assert.equal(link.view, v9);
  assert.equal(link.status, 'ok');
  assert.deepEqual(l.logged, []);
  link.stop();
});

test('a failed read is retried after 1, 2, 4, then 8 seconds, and the line is back at the first success', async () => {
  const l = lone();
  const link = Link.net({ id: CODE, key: KEY }, l.opts);
  const statuses = [];
  link.on(x => statuses.push(x.status));
  const { s, clock } = l;
  assert.equal(link.status, 'connecting');
  const failures = [
    c => c.answer(503, refusal('UNAVAILABLE')),
    c => c.fail(),
    c => c.answer(429, refusal('RATE_LIMITED')),
    null, // no answer at all: the time limit
    c => c.answer(502, '<html><body>Bad gateway</body></html>'),
    c => c.answer(500, 'A server error has occurred\n\nFUNCTION_INVOCATION_FAILED'),
    c => c.answer(200, '<html>Sign in to the cafe wifi</html>'),
    c => c.answer(200, { ok: true }),
    c => c.answer(503, { error: 'plain text error' }),
  ];
  const expected = [1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000];
  for (let i = 0; i < failures.length; i++) {
    assert.equal(s.calls.length, i + 1, `try ${i + 1}`);
    assert.equal(has(s.calls[i].body, 'wait'), false, 'with no view yet, each try is a plain read');
    if (failures[i]) {
      failures[i](s.calls[i]);
      await turns(3);
    } else {
      assert.deepEqual(clock.pending(), [15000]);
      await clock.advance(14999);
      assert.equal(s.calls[i].aborted, false);
      await clock.advance(1);
      assert.equal(s.calls[i].aborted, true, 'a request past its time is hung up');
    }
    assert.equal(link.status, 'offline');
    assert.equal(link.view, null);
    assert.deepEqual(clock.pending(), [expected[i]], `wait ${i + 1}`);
    await clock.advance(expected[i] - 1);
    assert.equal(s.calls.length, i + 1, 'not a moment early');
    await clock.advance(1);
  }
  s.last().answer(200, { view: fakeView(3) });
  await turns(3);
  assert.equal(link.status, 'ok');
  assert.equal(link.error, null);
  assert.deepEqual(statuses.filter((x, i) => x !== statuses[i - 1]), ['offline', 'ok']);
  // The count starts again after a success. A held read that dies is given its 35 seconds first.
  const held = s.last();
  assert.equal(held.body.wait, 25);
  assert.deepEqual(clock.pending(), [35000]);
  await clock.advance(35000);
  assert.equal(held.aborted, true);
  assert.equal(link.status, 'offline');
  assert.deepEqual(clock.pending(), [1000]);
  await clock.advance(1000);
  // The retry of a waiting read still waits, from the version the link has.
  assert.deepEqual([s.last().body.since, s.last().body.wait], [3, 25]);
  s.last().fail();
  await turns(3);
  assert.deepEqual(clock.pending(), [2000]);
  link.stop();
  assert.equal(clock.pending().length, 0);

  // The spread: up to a quarter longer, never shorter.
  const j = lone({ rng: () => 0.999 });
  const jl = Link.net({ id: CODE, key: KEY }, j.opts);
  const spread = [];
  for (let i = 0; i < 5; i++) {
    j.s.last().fail();
    await turns(3);
    spread.push(j.clock.pending()[0]);
    await j.clock.advance(spread[i]);
  }
  assert.deepEqual(spread, [1249, 2499, 4999, 9998, 9998]);
  jl.stop();
});

test('a server that answers a waiting read at once with no news is not asked in a spin', async () => {
  const l = await settledLink();
  const { link, s, clock } = l;
  for (let i = 0; i < 5; i++) {
    const n = s.calls.length;
    s.last().answer(200, { view: fakeView(5) });
    await turns(3);
    assert.equal(s.calls.length, n, 'no new read straight away');
    assert.deepEqual(clock.pending(), [800]);
    await clock.advance(799);
    assert.equal(s.calls.length, n);
    await clock.advance(1);
    assert.equal(s.calls.length, n + 1);
    assert.deepEqual([s.last().body.since, s.last().body.wait], [5, 25]);
  }
  assert.equal(link.status, 'ok');
  // An honest wait of 25 seconds with no news needs no extra gap.
  const n = s.calls.length;
  await clock.advance(25000);
  s.last().answer(200, { view: fakeView(5) });
  await turns(3);
  await clock.advance(0);
  assert.equal(s.calls.length, n + 1);
  // And news is followed by the next read immediately.
  s.last().answer(200, { view: fakeView(6) });
  await turns(3);
  assert.equal(s.calls.length, n + 2);
  assert.equal(clock.waits().length, 0);
  link.stop();
});

/* Answers the held read with nothing new each time the server's 25 seconds are
   up, until the link stops asking to be held. Returns how many waits that took. */
async function idleOut(l) {
  const { s, clock } = l;
  let waits = 0;
  for (; waits < 200 && s.last().body.wait === 25; waits++) {
    await clock.advance(25000);
    s.last().answer(200, { view: fakeView(l.link.view.version) });
    await turns(3);
    await clock.advance(0);
  }
  return waits;
}

test('a table nothing happens at is not held on the line: it is looked in on now and then, until something stirs', async () => {
  const l = await settledLink();
  const { link, s, clock, doc } = l;
  // A quarter of an hour of waits that come back empty, one straight after the other.
  assert.equal(await idleOut(l), 36);
  assert.deepEqual(s.last().body, { proto: 1, op: 'read', id: CODE, key: KEY }, 'then a plain look, which the server answers at once');
  assert.equal(s.open().length, 1);
  assert.equal(link.status, 'ok');
  // Nothing new: nothing is asked for 15 seconds, and no request is left open meanwhile.
  for (let i = 0; i < 3; i++) {
    const n = s.calls.length;
    s.last().answer(200, { view: fakeView(5) });
    await turns(3);
    assert.equal(s.open().length, 0);
    assert.deepEqual(clock.pending(), [15000]);
    await clock.advance(14999);
    assert.equal(s.calls.length, n);
    await clock.advance(1);
    assert.equal(s.calls.length, n + 1);
    assert.deepEqual(s.last().body, { proto: 1, op: 'read', id: CODE, key: KEY });
  }
  assert.equal(link.status, 'ok', 'an idle table is not a lost one');
  // A look that fails is tried again like any other read.
  s.last().fail();
  await turns(3);
  assert.equal(link.status, 'offline');
  assert.deepEqual(clock.pending(), [1000]);
  await clock.advance(1000);
  assert.equal(has(s.last().body, 'wait'), false);
  // Something has happened at the table: the next request is held again, at once.
  s.last().answer(200, { view: fakeView(6) });
  await turns(3);
  assert.equal(link.view.version, 6);
  assert.equal(link.status, 'ok');
  assert.deepEqual([s.last().body.since, s.last().body.wait], [6, 25]);
  assert.equal(s.open().length, 1);

  // Idle again. This time the person at this screen does something during a pause.
  assert.equal(await idleOut(l), 36);
  s.last().answer(200, { view: fakeView(6) });
  await turns(3);
  assert.deepEqual(clock.pending(), [15000]);
  let n = s.calls.length;
  const acting = link.act({ kind: 'bid', seat: 0, amount: null });
  assert.equal(s.calls.length, n + 2, 'the move goes out, and the table is listened to again without waiting out the pause');
  const read = s.calls.find((c, k) => k >= n && c.body.op === 'read');
  assert.deepEqual([read.body.since, read.body.wait], [6, 25]);
  assert.equal(clock.pending().indexOf(15000), 0, 'only the move\'s own time limit and the held read\'s are left');
  assert.deepEqual(clock.pending(), [15000, 35000]);
  s.calls.find((c, k) => k >= n && c.body.op === 'act').answer(200, { view: fakeView(7) });
  assert.equal((await acting).version, 7);
  // The held read answers with the move everyone has now seen; the next is held too.
  read.answer(200, { view: fakeView(7) });
  await turns(3);
  assert.deepEqual([s.last().body.since, s.last().body.wait], [7, 25]);

  /* Idle a third time, and the page is put away during a pause. This phone has a seat at a game in
     progress, so it is still looked in on in the background, as plainly and as seldom as before;
     taken out again, a fresh look, then held. */
  assert.equal(await idleOut(l), 36);
  s.last().answer(200, { view: fakeView(7) });
  await turns(3);
  doc.hidden = true;
  doc.emit('visibilitychange');
  assert.deepEqual(clock.pending(), [15000]);
  for (let i = 0; i < 3; i++) {
    await clock.advance(15000);
    assert.deepEqual(s.last().body, { proto: 1, op: 'read', id: CODE, key: KEY });
    s.last().answer(200, { view: fakeView(7) });
    await turns(3);
    assert.deepEqual(clock.pending(), [15000]);
  }
  n = s.calls.length;
  doc.hidden = false;
  doc.emit('visibilitychange');
  assert.equal(s.calls.length, n + 1);
  assert.deepEqual(s.last().body, { proto: 1, op: 'read', id: CODE, key: KEY });
  s.last().answer(200, { view: fakeView(7) });
  await turns(3);
  assert.deepEqual([s.last().body.since, s.last().body.wait], [7, 25], 'somebody is looking at it again');

  // A page left open for more than an hour is asked about once a minute.
  assert.equal(await idleOut(l), 36);
  let gaps = [];
  for (let i = 0; i < 200 && gaps[gaps.length - 1] !== 60000; i++) {
    s.last().answer(200, { view: fakeView(7) });
    await turns(3);
    assert.equal(clock.pending().length, 1);
    gaps.push(clock.pending()[0]);
    await clock.advance(gaps[gaps.length - 1]);
    assert.equal(has(s.last().body, 'wait'), false);
  }
  assert.equal(gaps.filter(g => g === 15000).length, 180, 'every 15 seconds for the rest of the first hour');
  assert.deepEqual(gaps.slice(180), [60000]);
  // The table closing is still heard of, a pause late at most.
  s.last().answer(404, refusal('ROOM_GONE'));
  await turns(3);
  assert.equal(link.status, 'gone');
  assert.equal(clock.pending().length, 0);
  assert.equal(s.open().length, 0);
  assert.deepEqual(l.logged, []);

  // Stopping during a pause leaves nothing behind.
  const m = await settledLink();
  await idleOut(m);
  m.s.last().answer(200, { view: fakeView(5) });
  await turns(3);
  assert.deepEqual(m.clock.pending(), [15000]);
  m.link.stop();
  assert.equal(m.clock.pending().length, 0);
  await m.clock.advance(120000);
  assert.equal(m.s.open().length, 0);
});

const OVER = { phase: 'over', actor: -1 };

test('a hidden page at a finished table stops reading; showing the page, coming online and coming back resume at once', async () => {
  const l = await settledLink({ first: OVER });
  const { link, s, clock, doc, win } = l;
  assert.deepEqual([doc.count(), win.count()], [1, 3], 'visibility; online, offline and pageshow');
  const held = s.calls[1];
  doc.hidden = true;
  doc.emit('visibilitychange');
  assert.equal(held.aborted, true, 'the held read is hung up');
  await turns(3);
  assert.equal(clock.pending().length, 0);
  assert.equal(s.calls.length, 2);
  assert.equal(link.status, 'ok', 'being put away is not being offline');
  // Coming online while still in a pocket starts nothing.
  win.emit('online');
  win.emit('pageshow', { persisted: true });
  await clock.advance(60000);
  assert.equal(s.calls.length, 2);
  // A move made just before the screen went dark still goes out and is answered.
  const acting = link.act({ kind: 'again', gameNo: 1 });
  assert.equal(s.calls.length, 3);
  s.calls[2].answer(200, { view: fakeView(6, OVER) });
  assert.equal((await acting).version, 6);
  await turns(3);
  assert.equal(s.calls.length, 3, 'but reading stays stopped');
  // Shown again: a fresh look, straight away.
  doc.hidden = false;
  doc.emit('visibilitychange');
  assert.equal(s.calls.length, 4);
  assert.deepEqual(s.calls[3].body, { proto: 1, op: 'read', id: CODE, key: KEY });
  s.calls[3].answer(200, { view: fakeView(8) });
  await turns(3);
  assert.equal(link.view.version, 8);
  assert.deepEqual([s.calls[4].body.since, s.calls[4].body.wait], [8, 25]);

  // Offline, waiting out a failure: 'online' cuts the wait short.
  s.calls[4].fail();
  await turns(3);
  assert.deepEqual(clock.pending(), [1000]);
  await clock.advance(1000);
  s.last().fail();
  await turns(3);
  assert.equal(link.status, 'offline');
  assert.deepEqual(clock.pending(), [2000]);
  let n = s.calls.length;
  win.emit('online');
  assert.equal(s.calls.length, n + 1, 'asked at once');
  assert.equal(has(s.last().body, 'wait'), false);
  assert.deepEqual(clock.pending(), [15000], 'and the wait it replaced is gone');
  s.last().answer(200, { view: fakeView(8) });
  await turns(3);
  assert.equal(link.status, 'ok');
  // The count of failures started again.
  s.last().fail();
  await turns(3);
  assert.deepEqual(clock.pending(), [1000]);
  // 'pageshow' from the back-forward cache does the same; the first showing of a page does nothing.
  n = s.calls.length;
  win.emit('pageshow', { persisted: false });
  assert.equal(s.calls.length, n);
  win.emit('pageshow', { persisted: true });
  assert.equal(s.calls.length, n + 1);
  s.last().answer(200, { view: fakeView(8) });
  await turns(3);
  // Coming online while a read is held replaces it: the old connection may be dead.
  const old = s.last();
  assert.equal(old.body.wait, 25);
  win.emit('online');
  assert.equal(old.aborted, true);
  assert.equal(has(s.last().body, 'wait'), false);
  assert.equal(s.open().length, 1, 'never two reads at once');

  // A move waiting out a failure is sent again on 'online', and one in flight is replaced.
  s.last().answer(200, { view: fakeView(8) });
  await turns(3);
  const moving = link.act({ kind: 'play', seat: 0, card: 4 });
  const firstTry = s.last();
  assert.equal(firstTry.body.op, 'act');
  firstTry.fail();
  await turns(3);
  assert.equal(link.status, 'offline');
  n = s.calls.filter(c => c.body.op === 'act').length;
  win.emit('online');
  const acts = s.calls.filter(c => c.body.op === 'act');
  assert.equal(acts.length, n + 1);
  assert.equal(acts[acts.length - 1].text, firstTry.text);
  win.emit('online');
  const again = s.calls.filter(c => c.body.op === 'act');
  assert.equal(again.length, n + 2);
  assert.equal(again[n].aborted, true);
  assert.equal(again.filter(c => c.open).length, 1);
  again[n + 1].answer(200, { view: fakeView(9) });
  assert.equal((await moving).version, 9);
  assert.equal(link.status, 'ok');
  link.stop();
  assert.deepEqual([doc.count(), win.count()], [0, 0]);
  assert.equal(clock.pending().length, 0);
});

test('one request getting through wakes the other that was waiting out a failure', async () => {
  // The read failed and is waiting; then a move gets through: the read goes at once.
  let l = await settledLink();
  l.s.calls[1].fail();
  await turns(3);
  await l.clock.advance(1000);
  l.s.last().fail();
  await turns(3);
  assert.equal(l.link.status, 'offline');
  assert.deepEqual(l.clock.pending(), [2000]);
  const moving = l.link.act({ kind: 'bid', seat: 0, amount: 100 });
  const act = l.s.last();
  assert.equal(act.body.op, 'act');
  let n = l.s.calls.length;
  act.answer(200, { view: fakeView(6) });
  assert.equal((await moving).version, 6);
  assert.equal(l.link.status, 'ok');
  assert.equal(l.s.calls.length, n + 1, 'the read did not wait out its two seconds');
  assert.deepEqual([l.s.last().body.op, l.s.last().body.since], ['read', 6]);
  assert.equal(l.clock.waits().length, 0);
  // But a read that is only keeping its polite gap is not hurried.
  l.s.last().answer(200, { view: fakeView(6) });
  await turns(3);
  assert.deepEqual(l.clock.waits(), [800]);
  const reads = () => l.s.calls.filter(c => c.body.op === 'read').length;
  n = reads();
  const again = l.link.act({ kind: 'bid', seat: 0, amount: 105 });
  l.s.last().answer(200, { view: fakeView(7) });
  await again;
  assert.equal(reads(), n, 'no extra read');
  assert.deepEqual(l.clock.waits(), [800]);
  l.link.stop();

  // The move failed and is waiting; then the held read brings news: the move goes at once.
  l = await settledLink();
  const stuck = l.link.join(1, 'Quinn');
  const first = l.s.last();
  first.fail();
  await turns(3);
  first.fail();
  assert.equal(l.link.status, 'offline');
  assert.deepEqual(l.clock.waits(), [1000]);
  l.s.calls[1].answer(200, { view: fakeView(6) });
  await turns(3);
  assert.equal(l.link.status, 'ok');
  const joins = l.s.calls.filter(c => c.body.op === 'join');
  assert.equal(joins.length, 2, 'sent again without waiting');
  assert.equal(joins[1].text, joins[0].text);
  assert.equal(l.clock.waits().length, 0);
  joins[1].answer(200, { view: fakeView(7) });
  assert.equal((await stuck).version, 7);
  l.link.stop();
});

test('a request that is never answered, on a network that cannot be hung up, still ends at its time limit', async () => {
  const l = lone();
  const deaf = scripted();
  l.opts.fetch = (url, init) => deaf.fetch(url, Object.assign({}, init, { signal: undefined }));
  const link = Link.net({ id: CODE, key: KEY }, l.opts);
  await l.clock.advance(14999);
  assert.equal(link.status, 'connecting');
  await l.clock.advance(1);
  assert.equal(link.status, 'offline');
  assert.deepEqual(l.clock.pending(), [1000]);
  await l.clock.advance(1000);
  assert.equal(deaf.calls.length, 2);
  // The first request answers at last, long after it was given up on: it is still a view, and still newer than none.
  deaf.calls[1].answer(200, { view: fakeView(4) });
  await turns(3);
  assert.equal(link.view.version, 4);
  deaf.calls[0].answer(200, { view: fakeView(9) });
  await turns(3);
  assert.equal(link.view.version, 4, 'an answer to a request that was given up on is not used');
  // A move that is never answered is sent again after its own limit, and then lands.
  const moving = link.act({ kind: 'bid', seat: 0, amount: 100 });
  const acts = () => deaf.calls.filter(c => c.body.op === 'act');
  assert.equal(acts().length, 1);
  await l.clock.advance(15000);
  assert.equal(link.status, 'offline');
  await l.clock.advance(1000);
  assert.equal(acts().length, 2);
  assert.equal(acts()[1].text, acts()[0].text);
  acts()[1].answer(200, { view: fakeView(5) });
  assert.equal((await moving).version, 5);
  assert.equal(link.status, 'ok');
  link.stop();
});

test('a link made while the page is hidden waits to be shown', async () => {
  const l = lone();
  l.doc.hidden = true;
  const link = Link.net({ id: CODE, key: KEY }, l.opts);
  await l.clock.advance(60000);
  assert.equal(l.s.calls.length, 0);
  assert.equal(link.status, 'connecting');
  l.doc.hidden = false;
  l.doc.emit('visibilitychange');
  assert.equal(l.s.calls.length, 1);
  link.stop();
});

test('a hidden page with a seat at a game in progress still hears its turn within ten seconds, by plain looks, never a held request', async () => {
  const l = await settledLink();
  const { link, s, clock, doc } = l;
  const held = s.calls[1];
  doc.hidden = true;
  doc.emit('visibilitychange');
  assert.equal(held.aborted, true, 'nothing is held open in a pocket');
  assert.deepEqual(clock.pending(), [7500]);
  assert.equal(s.open().length, 0);
  const plain = { proto: 1, op: 'read', id: CODE, key: KEY };
  // Nothing new, twice; then the other phones move and it is this phone's turn.
  for (let i = 0; i < 2; i++) {
    await clock.advance(7500);
    assert.deepEqual(s.last().body, plain);
    assert.deepEqual(clock.pending(), [15000]);
    s.last().answer(200, { view: fakeView(5) });
    await turns(3);
    assert.deepEqual(clock.pending(), [7500]);
  }
  const movedAt = clock.now();
  const n = s.calls.length;
  await clock.advance(7500);
  assert.equal(s.calls.length, n + 1);
  s.last().answer(200, { view: fakeView(9, { actor: 0 }) });
  await turns(3);
  assert.equal(link.view.version, 9);
  assert.ok(clock.now() - movedAt <= 10000, 'heard within ten seconds');
  assert.equal(l.heard[l.heard.length - 1], 'ok:9');
  assert.deepEqual(clock.pending(), [7500], 'news in the background does not turn into a stream of requests');
  assert.equal(s.calls.every(c => c === held || !has(c.body, 'wait')), true);
  // A look that fails is tried again as any read is, still plainly.
  await clock.advance(7500);
  s.last().fail();
  await turns(3);
  assert.equal(link.status, 'offline');
  assert.deepEqual(clock.pending(), [1000]);
  await clock.advance(1000);
  assert.deepEqual(s.last().body, plain);
  s.last().answer(200, { view: fakeView(9) });
  await turns(3);
  assert.equal(link.status, 'ok');
  assert.deepEqual(clock.pending(), [7500]);
  // Shown again: a fresh look at once, then held as usual.
  doc.hidden = false;
  doc.emit('visibilitychange');
  assert.deepEqual(s.last().body, plain);
  assert.equal(s.open().length, 1);
  s.last().answer(200, { view: fakeView(9) });
  await turns(3);
  assert.deepEqual([s.last().body.since, s.last().body.wait], [9, 25]);

  // The game ends while the page is in the background: no more looks until it is shown.
  doc.hidden = true;
  doc.emit('visibilitychange');
  await clock.advance(7500);
  s.last().answer(200, { view: fakeView(10, OVER) });
  await turns(3);
  assert.deepEqual(clock.pending(), []);
  let calls = s.calls.length;
  await clock.advance(3600000);
  assert.equal(s.calls.length, calls, 'a finished table costs nothing in the background');
  // The host deals again and this page sent the "again" just before it was put away: it keeps an eye on the new game.
  const again = link.act({ kind: 'again', gameNo: 1 });
  s.last().answer(200, { view: fakeView(11) });
  await again;
  await turns(3);
  assert.deepEqual(clock.pending(), [7500]);
  link.stop();

  // Somebody only looking at a table (no seat) reads nothing in the background, in the lobby or later.
  const stranger = { member: false, phase: 'lobby', actor: -1, seats: [seatView('Pat'), seatView(''), seatView(''), seatView('')] };
  const m = await settledLink({ first: stranger });
  m.doc.hidden = true;
  m.doc.emit('visibilitychange');
  assert.deepEqual(m.clock.pending(), []);
  await m.clock.advance(600000);
  assert.equal(m.s.calls.length, 2);
  m.link.stop();

  // Seated in the lobby: looked in on, since the start may make this phone first to bid.
  const lobby = await settledLink({ first: { phase: 'lobby', actor: -1 } });
  lobby.doc.hidden = true;
  lobby.doc.emit('visibilitychange');
  assert.deepEqual(lobby.clock.pending(), [7500]);
  lobby.link.stop();

  // Nothing happening for a quarter of an hour in the background: every 15 seconds, then after an hour every minute.
  const idle = await settledLink();
  idle.doc.hidden = true;
  idle.doc.emit('visibilitychange');
  const gaps = [];
  for (let i = 0; i < 600 && gaps[gaps.length - 1] !== 60000; i++) {
    const gap = idle.clock.pending()[0];
    gaps.push(gap);
    await idle.clock.advance(gap);
    idle.s.last().answer(200, { view: fakeView(5) });
    await turns(3);
    assert.equal(idle.s.open().length, 0);
  }
  const counts = {};
  for (const g of gaps) counts[g] = (counts[g] || 0) + 1;
  assert.deepEqual(Object.keys(counts).map(Number).sort((a, b) => a - b), [7500, 15000, 60000]);
  assert.ok(counts[7500] >= 119 && counts[7500] <= 121, JSON.stringify(counts));
  assert.ok(counts[15000] >= 179 && counts[15000] <= 181, JSON.stringify(counts));
  idle.link.stop();
  assert.equal(idle.clock.pending().length, 0);
});

test("'offline' shows at once, and a held read that died with the old network never keeps the line looking fine", async () => {
  const l = await settledLink();
  const { link, s, clock, win } = l;
  const held = s.calls[1];
  win.emit('offline');
  await turns(1);
  assert.equal(link.status, 'offline', 'at once, not when the held read times out');
  assert.equal(l.heard[l.heard.length - 1], 'offline:5');
  assert.equal(held.aborted, false, 'the browser can be wrong: nothing is hung up');
  // Back online: the old read is dropped, a fresh look goes out, and the line is "ok" only once it is answered.
  win.emit('online');
  assert.equal(held.aborted, true);
  const look = s.last();
  assert.deepEqual(look.body, { proto: 1, op: 'read', id: CODE, key: KEY });
  await turns(3);
  assert.equal(link.status, 'offline');
  look.answer(200, { view: fakeView(5) });
  await turns(3);
  assert.equal(link.status, 'ok');

  // No 'offline' event at all (a network that died quietly), then 'online' for the new one: the dead read
  // is hung up, and if the fresh look fails the line says so then, not 35 seconds later.
  const dead = s.last();
  assert.equal(dead.body.wait, 25);
  win.emit('online');
  assert.equal(dead.aborted, true);
  s.last().fail();
  await turns(3);
  assert.equal(link.status, 'offline');
  assert.deepEqual(clock.pending(), [1000]);
  await clock.advance(1000);
  s.last().answer(200, { view: fakeView(6) });
  await turns(3);
  assert.deepEqual([link.status, link.view.version], ['ok', 6]);
  // A late answer on the dead connection changes nothing.
  dead.answer(200, { view: fakeView(99) });
  await turns(3);
  assert.equal(link.view.version, 6);
  // 'offline' on a gone or stopped link does nothing.
  link.stop();
  win.emit('offline');
  assert.equal(link.status, 'ok');
});

const owed = (n, o) => Object.assign({
  proto: 1, id: CODE, member: true, sat: true, phase: 'over', gameNo: n, gameId: 'friends-' + CODE + '-' + n, pure: true,
  startedAt: T0, endedAt: T0 + 1000, ms: 900, scores: [520, 310], log: [], winner: 0, how: 'bid', final: { pure: true, seats: [] },
}, o);

test('a closed table hands over the finished games it owed this phone: link.games, set before anyone is told', async () => {
  // On a read.
  let l = await settledLink();
  let seen = null;
  l.link.on(x => {
    if (x.status === 'gone') seen = x.games;
  });
  assert.deepEqual(l.link.games, []);
  l.s.last().answer(404, Object.assign(refusal('ROOM_GONE'), { games: [owed(2), owed(1)] }));
  await turns(3);
  assert.equal(l.link.status, 'gone');
  assert.deepEqual(l.link.games, [owed(2), owed(1)]);
  assert.deepEqual(seen, [owed(2), owed(1)], 'already there when the listeners are told');
  assert.deepEqual(Link.rooms(l.storage), [], 'forgotten as before');

  // On a move, and only what is plainly a finished game of this table.
  l = await settledLink();
  const moving = l.link.act({ kind: 'play', seat: 0, card: 3 });
  const junk = [owed(1), null, 'game', owed(2, { id: 'ZZZZZZ' }), owed(3, { phase: 'play' }), owed(4, { gameId: 7 }), owed(5)];
  l.s.last().answer(404, Object.assign(refusal('ROOM_GONE'), { games: junk }));
  assert.equal((await rejected(moving)).code, 'ROOM_GONE');
  assert.deepEqual(l.link.games.map(g => g.gameNo), [1, 5]);

  // Without games, or with something that is not a list: an empty list.
  for (const games of [undefined, null, 'all', { 0: owed(1) }]) {
    l = await settledLink();
    l.s.last().answer(404, Object.assign(refusal('ROOM_GONE'), games === undefined ? {} : { games }));
    await turns(3);
    assert.deepEqual([l.link.status, l.link.games], ['gone', []]);
  }

  // On closing it yourself, and on leaving a table that has closed.
  for (const op of ['close', 'leave']) {
    l = await settledLink();
    const p = l.link[op]();
    l.s.last().answer(200, { ok: true, view: null, games: [owed(1)] });
    await p;
    await turns(3);
    assert.deepEqual([l.link.status, l.link.games], ['gone', [owed(1)]], op);
  }
  // A refusal that is not "gone" brings no games, and a local table never has any.
  l = await settledLink();
  for (const [status, code] of [[426, 'UPDATE']]) {
    l.s.last().answer(status, Object.assign(refusal(code), { games: [owed(1)] }));
    await turns(3);
    assert.deepEqual([l.link.status, l.link.games], ['gone', []]);
  }
  const r = localRig();
  const local = Link.newLocal({ seats: localSeats('Hbbb') }, r.opts);
  assert.deepEqual(local.games, []);
  local.stop();
});

test('Link.peek: one look without sitting down, never a rejection, nothing remembered', async () => {
  const peekWith = (fetch, o) => {
    const l = lone();
    l.opts.fetch = fetch || l.s.fetch;
    const p = Link.peek(Object.assign({ id: CODE, key: KEY }, o), l.opts);
    return Object.assign(l, { p });
  };
  // A table: its view, whatever kind, and nothing else happens.
  let l = peekWith();
  assert.deepEqual(l.s.calls.map(c => c.body), [{ proto: 1, op: 'read', id: CODE, key: KEY }]);
  assert.deepEqual(l.clock.pending(), [8000]);
  l.s.calls[0].answer(200, { view: fakeView(4, { member: false }) });
  assert.deepEqual(await l.p, { view: fakeView(4, { member: false }) });
  assert.deepEqual([l.storage.keys(), l.clock.pending(), l.doc.count(), l.win.count()], [[], [], 0, 0]);
  // Gone, with and without games owed; the list of recent tables is left as it is (the page decides).
  for (const [games, want] of [[[owed(1)], [owed(1)]], [undefined, []], [[owed(1, { id: 'ZZZZZZ' })], []]]) {
    l = peekWith();
    l.storage.setItem(K_ROOMS, JSON.stringify([{ id: CODE, at: 1 }]));
    l.s.calls[0].answer(404, Object.assign(refusal('ROOM_GONE'), games ? { games } : {}));
    assert.deepEqual(await l.p, { gone: true, games: want });
    assert.deepEqual(Link.rooms(l.storage).map(x => x.id), [CODE]);
  }
  // Any other refusal is passed on as it is, at once.
  for (const [status, code] of [[426, 'UPDATE'], [503, 'NOT_CONFIGURED'], [403, 'ORIGIN_NOT_ALLOWED'], [429, 'RATE_LIMITED']]) {
    l = peekWith();
    l.s.calls[0].answer(status, refusal(code, 'Because ' + code));
    assert.deepEqual(await l.p, { error: { code, message: 'Because ' + code } });
    assert.equal(l.s.calls.length, 1);
  }
  // A bad line: one more try after a moment, then OFFLINE (or the server's own words).
  l = peekWith();
  l.s.calls[0].fail();
  await turns(3);
  assert.deepEqual(l.clock.pending(), [1000]);
  await l.clock.advance(1000);
  assert.equal(l.s.calls.length, 2);
  assert.equal(l.s.calls[1].text, l.s.calls[0].text);
  l.s.calls[1].answer(404, '<html>Not here</html>');
  const off = await l.p;
  assert.equal(off.error.code, 'OFFLINE');
  assert.ok(off.error.message.length > 10);
  l = peekWith();
  l.s.calls[0].answer(503, refusal('UNAVAILABLE', 'Busy.'));
  await turns(3);
  await l.clock.advance(1000);
  l.s.calls[1].answer(200, { view: fakeView(2) });
  assert.equal((await l.p).view.version, 2, 'the second try can still find it');
  // A line that hangs: given up on within twenty seconds.
  l = peekWith((url, init) => new Promise(() => {}));
  let out = null;
  l.p.then(x => {
    out = x;
  });
  await l.clock.advance(17250);
  assert.deepEqual(out, { error: { code: 'OFFLINE', message: out && out.error.message } });
  assert.equal(l.clock.pending().length, 0);
  // A fetch that throws, or no fetch at all: still an answer.
  l = peekWith(() => {
    throw new Error('no network stack');
  });
  await turns(3);
  await l.clock.advance(1250);
  assert.equal((await l.p).error.code, 'OFFLINE');
  for (const fetch of [null, 'nope']) {
    l = lone();
    const p = Link.peek({ id: CODE, key: KEY }, Object.assign({}, l.opts, { fetch }));
    await turns(3);
    await l.clock.advance(1250);
    assert.equal((await p).error.code, 'OFFLINE');
  }
  // A code or key that cannot be right is never sent.
  for (const o of [{ id: 'nope' }, { key: 'short' }, { id: null }]) {
    l = peekWith(undefined, o);
    const res = await l.p;
    assert.equal(res.error.code, 'BAD_REQUEST');
    assert.equal(l.s.calls.length, 0);
  }
  assert.equal((await Link.peek(null, lone().opts)).error.code, 'BAD_REQUEST');
  // The code is tidied as Link.net tidies it.
  l = peekWith(undefined, { id: ' k7m2qx ' });
  assert.equal(l.s.calls[0].body.id, CODE);
  l.s.calls[0].answer(200, { view: fakeView(1) });
  assert.equal((await l.p).view.version, 1);
});

test('setting up a table on a line that hangs gives up within twenty seconds, and a lost answer never makes two tables', async () => {
  const l = lone();
  const deaf = scripted();
  l.opts.fetch = (url, init) => deaf.fetch(url, Object.assign({}, init, { signal: undefined }));
  let err = null;
  Link.createNet({ key: KEY, seats: [{ kind: 'here', name: 'Pat' }, { kind: 'bot' }, { kind: 'bot' }, { kind: 'bot' }] }, Object.assign({}, l.opts, { rng: () => 0.999 })).catch(e => {
    err = e;
  });
  await l.clock.advance(17250);
  assert.ok(err, 'told by the worst case of 8 + 1.25 + 8 seconds');
  assert.equal(err.code, 'OFFLINE');
  assert.equal(deaf.calls.length, 2);
  assert.equal(deaf.calls[1].text, deaf.calls[0].text, 'the same code, word for word');

  // The first try reaches the server only after the second has made the table: still one table, and the second's answer is used.
  const r = rig({ seed: 5 });
  const host = r.phone(0);
  let held = null;
  r.net.rule = (body, call) => {
    if (body.op !== 'create' || held) return undefined;
    held = call;
    return 'hang';
  };
  const making = Link.createNet({ key: host.key, seats: [{ kind: 'here', name: 'Pat' }, { kind: 'open' }, { kind: 'bot' }, { kind: 'bot' }] }, host.opts);
  await turns(3);
  await r.clock.advance(8000);
  await r.clock.advance(1250);
  host.link = await drive(r.clock, making);
  assert.equal(r.store.size(), 1);
  // The held-back copy turns up now, at the referee: the same table, unchanged.
  const res = mockResponse();
  const before = r.store.peek(host.link.id);
  await r.handler(mockRequest(held.text), res);
  assert.deepEqual([res.statusCode, res.body.view.version], [200, 0]);
  assert.deepEqual(r.store.peek(host.link.id), before);
  assert.equal(r.store.size(), 1);
  await r.done();
});

test('the whole way: a phone that missed the end of a game gets it from the closed table, by peek or by a link', async () => {
  const r = await seatedRig('HABb');
  const [host, anna, ben] = r.phones;
  await host.link.start();
  await until(() => sameVersion(r.phones), 'the deal');
  const dice = A.mulberry32(9);
  for (let guard = 0; host.link.view.phase !== 'over'; guard++) {
    assert.ok(guard < 4000, 'the game ends');
    const any = host.link.view;
    const mover = any.phase === 'scored' ? host : r.phones.find(p => p.link.view.seats[any.actor].mine);
    await mover.link.act(sensible(mover.link.view, dice));
    await until(() => sameVersion(r.phones), 'everyone to see the move');
  }
  // Anna's phone went dark just before the end; it never saw the last card.
  anna.link.stop();
  const ended = r.table(r.id);
  const game = T.finished(ended, Rooms.deviceOf(anna.key));
  assert.equal(game.length, 1);
  await host.link.close();
  assert.deepEqual([host.link.status, host.link.games], ['gone', T.finished(ended, Rooms.deviceOf(host.key))]);
  assert.ok(r.store.peek(r.id), 'kept, closed, for the phones it still owes');
  // Ben was still watching: his held read is answered "gone", with his game.
  await until(() => ben.link.status === 'gone', 'Ben to hear');
  assert.deepEqual(ben.link.games, T.finished(ended, Rooms.deviceOf(ben.key)));
  assert.deepEqual(Link.rooms(ben.storage), []);
  // Anna's phone comes back and looks at the tables it knows.
  assert.deepEqual(Link.rooms(anna.storage).map(x => x.id), [r.id]);
  assert.deepEqual(await Link.peek({ id: r.id, key: anna.key }, anna.opts), { gone: true, games: game });
  assert.deepEqual(Link.rooms(anna.storage).map(x => x.id), [r.id], 'peeking forgets nothing; the page decides');
  anna.link = Link.net({ id: r.id, key: anna.key }, anna.opts);
  await until(() => anna.link.status === 'gone', 'the table to be gone');
  assert.deepEqual(anna.link.games, game);
  assert.deepEqual(Link.rooms(anna.storage), []);
  // Somebody else with the code learns only that it is gone.
  const nosy = r.phone(4);
  assert.deepEqual(await Link.peek({ id: r.id, key: nosy.key }, nosy.opts), { gone: true, games: [] });
  nosy.link = Link.net({ id: r.id, key: nosy.key }, nosy.opts);
  await until(() => nosy.link.status === 'gone', 'the stranger to be told');
  assert.deepEqual(nosy.link.games, []);
  await r.done();
});

test('only the referee saying so ends a table: gone, out of date, and not set up', async () => {
  const rooms = JSON.stringify([{ id: CODE, at: 5 }, { id: 'AAAAAA', at: 4 }]);
  const device = JSON.stringify({ key: KEY });
  const fresh = () => memStorage({ [K_ROOMS]: rooms, [K_DEVICE]: device, [K_TABLE]: 'a local table' });

  // ROOM_GONE on a read: gone, and forgotten.
  let l = await settledLink({ storage: fresh() });
  l.s.last().answer(404, refusal('ROOM_GONE', 'This table has closed or expired.'));
  await turns(3);
  assert.equal(l.link.status, 'gone');
  assert.deepEqual(l.link.error, { code: 'ROOM_GONE', message: 'This table has closed or expired.' });
  assert.equal(l.link.view.version, 5);
  assert.deepEqual(Link.rooms(l.storage).map(r => r.id), ['AAAAAA']);
  assert.equal(l.storage.getItem(K_DEVICE), device, 'the device key is never touched');
  assert.equal(l.storage.getItem(K_TABLE), 'a local table');
  assert.equal(l.heard[l.heard.length - 1], 'gone:5');
  await l.clock.advance(120000);
  assert.equal(l.s.open().length, 0);
  assert.equal(l.clock.pending().length, 0);
  assert.deepEqual([l.doc.count(), l.win.count()], [0, 0]);
  l.win.emit('online');
  assert.equal(l.s.calls.length, 2, 'reading has stopped for good');

  // ROOM_GONE in answer to a move, with more moves queued behind it.
  l = await settledLink({ storage: fresh() });
  const a = l.link.act({ kind: 'play', seat: 0, card: 1 });
  const b = l.link.act({ kind: 'play', seat: 0, card: 2 });
  const c = l.link.join(1, 'Quinn');
  l.s.last().answer(404, refusal('ROOM_GONE', 'This table has closed or expired.'));
  for (const p of [a, b, c]) assert.equal((await rejected(p)).code, 'ROOM_GONE');
  assert.equal(l.link.status, 'gone');
  assert.deepEqual(Link.rooms(l.storage).map(r => r.id), ['AAAAAA']);
  assert.equal(l.s.calls[1].aborted, true, 'the held read is hung up');
  assert.equal(l.s.calls.filter(x => x.body.op !== 'read').length, 1, 'the queued requests were never sent');

  // Out of date, and not set up: gone with that reason, and the table stays on the list.
  for (const [status, code] of [[426, 'UPDATE'], [503, 'NOT_CONFIGURED'], [403, 'ORIGIN_NOT_ALLOWED'], [400, 'BAD_REQUEST']]) {
    l = await settledLink({ storage: fresh() });
    l.s.last().answer(status, refusal(code, 'Because ' + code));
    await turns(3);
    assert.equal(l.link.status, 'gone', code);
    assert.deepEqual(l.link.error, { code, message: 'Because ' + code });
    assert.deepEqual(Link.rooms(l.storage).map(r => r.id), [CODE, 'AAAAAA'], `${code} forgets nothing`);
    assert.equal(l.storage.getItem(K_DEVICE), device);
    assert.equal(l.clock.pending().length, 0);
    assert.equal((await rejected(l.link.act({ kind: 'deal', handNo: 1 }))).code, code);
  }
  for (const [status, code] of [[426, 'UPDATE'], [503, 'NOT_CONFIGURED']]) {
    l = await settledLink({ storage: fresh() });
    const p = l.link.start();
    l.s.last().answer(status, refusal(code, 'Because ' + code));
    assert.equal((await rejected(p)).code, code);
    assert.equal(l.link.status, 'gone');
    assert.deepEqual(Link.rooms(l.storage).map(r => r.id), [CODE, 'AAAAAA']);
  }
});

test("some other server's 404 or 403 is a bad line, not an answer: nothing is deleted and nothing is given up", async () => {
  const rooms = JSON.stringify([{ id: CODE, at: 5 }]);
  const device = JSON.stringify({ key: KEY });
  const pages = [
    [404, '<!DOCTYPE html><html><head><title>404</title></head><body>File not found</body></html>'],
    [404, 'The page could not be found\n\nNOT_FOUND\n'],
    [403, '<html>Forbidden</html>'],
    [404, { error: 'Not found' }],
    [404, { error: { code: 'NOT_FOUND', message: 'The page could not be found' } }],
    [403, { error: { code: 'room_gone', message: 'lower case is not ours' } }],
    [404, { code: 'ROOM_GONE', message: 'the wrong shape' }],
    [410, ''],
    [404, 'null'],
    [200, { error: { code: 'ROOM_GONE', message: 'with a 200' } }],
    [500, { error: { code: 'ROOM_GONE', message: 'with a 500' } }],
  ];
  for (const [status, text] of pages) {
    const what = `${status} ${JSON.stringify(text).slice(0, 40)}`;
    const storage = memStorage({ [K_ROOMS]: rooms, [K_DEVICE]: device });
    const l = lone({ storage });
    const link = Link.net({ id: CODE, key: KEY }, l.opts);
    const before = JSON.stringify(storage.dump());
    // Reads: again and again, with the usual waits, never "gone".
    for (const wait of [1000, 2000, 4000, 8000]) {
      l.s.last().answer(status, text);
      await turns(3);
      assert.equal(link.status, 'offline', what);
      assert.deepEqual(l.clock.pending(), [wait], what);
      await l.clock.advance(wait);
    }
    // A request to sit down waits too, and is neither refused nor forgotten.
    let settled = false;
    const joining = link.join(1, 'Quinn');
    joining.then(() => { settled = true; }, () => { settled = true; });
    const tries = () => l.s.calls.filter(c => c.body.op === 'join');
    for (const wait of [1000, 2000]) {
      tries()[tries().length - 1].answer(status, text);
      await turns(3);
      assert.equal(settled, false, what);
      await l.clock.advance(wait);
    }
    assert.equal(tries().length, 3);
    assert.equal(link.error, null, what);
    assert.equal(JSON.stringify(storage.dump()), before, `${what}: storage is exactly as it was`);
    assert.equal(storage.removes, 0);
    // The line comes back and everything goes through.
    tries()[2].answer(200, { view: fakeView(2) });
    assert.equal((await joining).version, 2);
    assert.equal(link.status, 'ok');
    link.stop();
  }
});

test('requests that change the table go one at a time, in order, each retried as it was', async () => {
  const l = await settledLink();
  const { link, s, clock } = l;
  const order = [];
  const ps = [
    link.join(2, 'Rae').then(() => order.push('join')),
    link.setSeat(3, { kind: 'bot' }).then(() => order.push('seat')),
    link.start().then(() => order.push('start')),
    link.act({ kind: 'bid', seat: 0, amount: 100, at: 4 }).then(() => order.push('act')),
    link.act({ kind: 'deal', handNo: 1 }).then(() => order.push('deal')),
    link.leave().then(() => order.push('leave')),
  ];
  const writes = () => s.calls.filter(c => c.body.op !== 'read');
  const want = [
    { proto: 1, op: 'join', id: CODE, key: KEY, seat: 2, name: 'Rae' },
    { proto: 1, op: 'seat', id: CODE, key: KEY, seat: 3, change: { kind: 'bot' } },
    { proto: 1, op: 'start', id: CODE, key: KEY },
    null,
    null,
    { proto: 1, op: 'leave', id: CODE, key: KEY },
  ];
  const numbers = [];
  for (let i = 0; i < want.length; i++) {
    const open = writes().filter(c => c.open);
    assert.equal(open.length, 1, 'one in flight');
    assert.equal(order.length, i, 'and the ones before it are done');
    const call = open[0];
    assert.deepEqual(call.init.headers, { 'Content-Type': 'text/plain' });
    // Every request that changes the table carries a number of its own; the rest is as asked.
    const mid = want[i] ? call.body.mid : call.body.action.mid;
    assert.match(mid, /^[0-9a-z]+[A-Z2-9]{6}\.[0-9a-z]+$/);
    numbers.push(mid);
    if (want[i]) assert.deepEqual(call.body, Object.assign({}, want[i], { mid }));
    else assert.equal(call.body.op, 'act');
    if (i === 1) {
      // Lost once on the way: it is sent again before anything behind it.
      call.fail();
      await turns(3);
      assert.deepEqual(clock.waits(), [1000]);
      assert.equal(writes().filter(c => c.open).length, 0, 'nothing overtakes it');
      await clock.advance(1000);
      const retry = writes().filter(c => c.open)[0];
      assert.equal(retry.text, call.text);
      retry.answer(200, { view: fakeView(10 + i) });
    } else if (i === 5) {
      call.answer(200, { ok: true, view: fakeView(10 + i, { member: false }) });
    } else {
      call.answer(200, { view: fakeView(10 + i) });
    }
    await turns(3);
  }
  await Promise.all(ps);
  assert.deepEqual(order, ['join', 'seat', 'start', 'act', 'deal', 'leave']);
  assert.equal(writes().length, 7);
  const acts = writes().filter(c => c.body.op === 'act').map(c => c.body.action);
  // An `at` the caller gave is sent as given. One it left out is filled in when the request is first sent:
  // by then the answers to the three requests ahead of it have brought the table to 12, and the bid's to 13.
  assert.deepEqual(acts.map(a => [a.kind, a.at]), [['bid', 4], ['deal', 13]]);
  assert.deepEqual(Object.keys(acts[0]).sort(), ['amount', 'at', 'kind', 'mid', 'seat']);
  assert.notEqual(acts[0].mid, acts[1].mid);
  // The numbers come from one page and count up in the order the requests were asked, which is how the server orders them.
  assert.equal(new Set(numbers.map(m => m.slice(0, m.lastIndexOf('.')))).size, 1);
  const counts = numbers.map(m => parseInt(m.slice(m.lastIndexOf('.') + 1), 36));
  assert.deepEqual(counts, counts.slice().sort((a, b) => a - b));
  assert.equal(new Set(counts).size, counts.length);
  assert.equal(link.view.version, 15);
  link.stop();
});

test('"start" after a lost answer: the link looks before believing a refusal', async () => {
  // The game had started: the refusal was the echo of our own first try.
  let l = await settledLink();
  let p = l.link.start();
  const writes = () => l.s.calls.filter(c => c.body.op !== 'read' || !has(c.body, 'wait')).slice(1);
  writes()[0].fail();
  await turns(3);
  await l.clock.advance(1000);
  writes()[1].answer(409, refusal('NOT_READY', 'The game has already started.'));
  await turns(3);
  assert.deepEqual(writes()[2].body, { proto: 1, op: 'read', id: CODE, key: KEY }, 'a plain look at the table');
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  // Even that look is retried if the line drops.
  writes()[2].fail();
  await turns(3);
  assert.equal(settled, false);
  await l.clock.advance(1000);
  writes()[3].answer(200, { view: fakeView(9, { phase: 'bid' }) });
  const v = await p;
  assert.equal(v, l.link.view);
  assert.deepEqual([v.version, v.phase], [9, 'bid']);
  assert.equal(l.link.error, null);
  assert.equal(l.link.status, 'ok');
  l.link.stop();

  // The table really is not ready: the refusal stands.
  l = await settledLink();
  p = l.link.start();
  l.s.last().answer(409, refusal('NOT_READY', 'Every seat needs a player or a bot.'));
  await turns(3);
  l.s.last().answer(200, { view: fakeView(6, { phase: 'lobby' }) });
  const err = await rejected(p);
  assert.deepEqual([err.code, err.message], ['NOT_READY', 'Every seat needs a player or a bot.']);
  assert.deepEqual(l.link.error, { code: 'NOT_READY', message: 'Every seat needs a player or a bot.' });
  assert.equal(l.link.view.version, 6);
  l.link.stop();
});

test('stop() silences a net link: requests hung up, promises rejected, and late answers ignored', async () => {
  const l = await settledLink();
  const { link, s, clock, doc, win } = l;
  const a = link.act({ kind: 'bid', seat: 0, amount: 100 });
  const b = link.join(1, 'Quinn');
  const held = s.calls[1];
  const sent = s.calls[2];
  l.heard.length = 0;
  link.stop();
  link.stop();
  assert.equal(held.aborted, true);
  assert.equal(sent.aborted, true);
  for (const p of [a, b]) {
    const e = await rejected(p);
    assert.ok(e instanceof Link.LinkError);
    assert.equal(e.code, 'STOPPED');
  }
  assert.equal(clock.pending().length, 0);
  assert.deepEqual([doc.count(), win.count()], [0, 0]);
  // Nothing wakes it.
  doc.emit('visibilitychange');
  win.emit('online');
  win.emit('pageshow', { persisted: true });
  await clock.advance(120000);
  assert.equal(s.calls.length, 3);
  assert.deepEqual(l.heard, []);
  assert.equal(link.view.version, 5);
  for (const p of [link.act({ kind: 'deal', handNo: 1 }), link.join(0, 'x'), link.setSeat(0, { kind: 'bot' }), link.start(), link.leave(), link.close()]) {
    assert.equal((await rejected(p)).code, 'STOPPED');
  }
  assert.equal(s.calls.length, 3);

  // News that arrived a moment before stop() is not told a moment after it.
  const q = await settledLink();
  q.heard.length = 0;
  q.s.calls[1].answer(200, { view: fakeView(6) });
  for (let i = 0; i < 50 && q.link.view.version === 5; i++) await null;
  assert.equal(q.link.view.version, 6);
  q.link.stop();
  await turns(3);
  assert.deepEqual(q.heard, [], 'no callbacks after stop');

  // An answer that was already on its way when the link stopped changes nothing.
  const m = lone();
  const slow = scripted();
  // A network that ignores being hung up on.
  m.opts.fetch = (url, init) => slow.fetch(url, Object.assign({}, init, { signal: undefined }));
  const link2 = Link.net({ id: CODE, key: KEY }, m.opts);
  let told = 0;
  link2.on(() => {
    told += 1;
  });
  const moving = link2.act({ kind: 'bid', seat: 0, amount: 100 });
  link2.stop();
  assert.equal((await rejected(moving)).code, 'STOPPED');
  for (const c of slow.calls) c.answer(200, { view: fakeView(4) });
  await turns(5);
  assert.equal(link2.view, null);
  assert.equal(link2.status, 'connecting');
  assert.equal(told, 0);
  assert.equal(m.clock.pending().length, 0);
  assert.deepEqual(m.storage.keys(), []);
});

test('a code or key that cannot be right is never sent, stored or retried', async () => {
  for (const [id, key] of [['abc', KEY], ['', KEY], ['K7M2Q0', KEY], [null, KEY], [CODE, 'nope'], [CODE, KEY.toUpperCase()], [CODE, undefined]]) {
    const l = lone();
    const link = Link.net({ id, key }, l.opts);
    assert.equal(link.status, 'gone');
    assert.equal(link.error.code, 'BAD_REQUEST');
    assert.ok(link.error.message.length > 5);
    assert.equal(link.view, null);
    assert.equal((await rejected(link.join(0, 'Pat'))).code, 'BAD_REQUEST');
    await l.clock.advance(60000);
    assert.equal(l.s.calls.length, 0);
    assert.deepEqual(l.storage.keys(), []);
    assert.deepEqual([l.doc.count(), l.win.count(), l.clock.pending().length], [0, 0, 0]);
    link.stop();
  }
  assert.equal(Link.net(null, lone().opts).status, 'gone');
});

test('a net link works with storage that throws and with nothing to listen on', async () => {
  const l = lone({ storage: brokenStorage() });
  const opts = Object.assign({}, l.opts, { doc: null, win: null });
  const link = Link.net({ id: CODE, key: KEY }, opts);
  l.s.last().answer(200, { view: fakeView(1) });
  await turns(3);
  assert.equal(link.status, 'ok');
  assert.equal(link.view.member, true);
  const p = link.leave();
  l.s.calls.filter(c => c.body.op === 'leave')[0].answer(200, { ok: true, view: null });
  await p;
  assert.equal(link.status, 'gone');
  assert.equal(link.error.code, 'ROOM_GONE');
  link.stop();
  assert.deepEqual(l.logged, []);

  // No fetch at all: offline, politely.
  const none = lone();
  none.opts.fetch = null;
  const dead = Link.net({ id: CODE, key: KEY }, none.opts);
  await turns(3);
  assert.equal(dead.status, 'offline');
  assert.deepEqual(none.clock.pending(), [1000]);
  dead.stop();
});

/* ---------- as the page runs it ---------- */

test('with nothing handed in but storage, a local table runs on the real clock and the real dice', async () => {
  const storage = memStorage();
  const link = Link.newLocal({ seats: localSeats('Hbbb') }, { storage, ai: QUICK });
  const person = v => v.phase === 'over' || v.phase === 'scored' || (v.actor >= 0 && v.seats[v.actor].kind === 'human');
  let told = 0;
  link.on(() => {
    told += 1;
  });
  const dice = A.mulberry32(77);
  for (let i = 0; i < 25 && link.view.phase !== 'over'; i++) {
    // The bots move by themselves, on real timers.
    await until(() => person(link.view), 'the bots to finish');
    const v = link.view;
    const got = await link.act(sensible(v, dice));
    assert.ok(got.version > v.version);
  }
  assert.ok(told > 20);
  assert.equal(JSON.parse(storage.getItem(K_TABLE)).version >= link.view.version - 1, true);
  link.stop();
  const again = Link.local({ storage, ai: QUICK });
  assert.ok(again);
  assert.ok(again.view.version >= link.view.version);
  again.stop();
});

test('in a browser the file hangs Link on the page and finds Table there', async () => {
  const vm = require('node:vm');
  const read = name => readFileSync(path.join(__dirname, '..', 'play', name), 'utf8');
  const page = { console, Uint8Array, Uint32Array };
  page.self = page;
  vm.createContext(page);
  // The order the page is built in: each file finds the ones before it on `self`.
  vm.runInContext(['engine.js', 'ai.js', 'table.js', 'link.js'].map(read).join('\n'), page);
  assert.deepEqual(Object.keys(page.Link).sort(), Object.keys(Link).sort());
  assert.equal(typeof page.Table.create, 'function');
  // No timers, no fetch, no storage, no document on this page: making the surroundings must still not throw.
  const clock = fakeClock();
  const storage = memStorage();
  const opts = { storage, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now, rng: A.mulberry32(4), ai: QUICK };
  const link = page.Link.newLocal({ seats: localSeats('HbHb') }, opts);
  assert.equal(link.view.phase, 'bid');
  while (botUp(link.view)) assert.equal(clock.next(), true);
  const v = link.view;
  assert.equal((await link.act(JSON.parse(JSON.stringify(sensible(JSON.parse(JSON.stringify(v)), A.mulberry32(1)))))).version, v.version + 1);
  link.stop();
  assert.match(page.Link.deviceKey(storage, { getRandomValues: box => box.fill(7) }), /^(07){24}$/);
  assert.equal(page.Link.api({ hostname: 'marvj69.github.io', href: 'https://marvj69.github.io/x/play.html' }), 'https://rook-score.vercel.app/api/friend-room');
  const s = scripted();
  const net = page.Link.net({ id: CODE, key: KEY }, Object.assign({}, opts, { fetch: s.fetch, url: URL_API }));
  s.calls[0].answer(200, { view: fakeView(1) });
  await turns(3);
  assert.equal(net.view.version, 1);
  assert.equal(page.Link.rooms(storage).map(r => r.id).join(), CODE);
  net.stop();
  assert.equal(clock.pending().length, 0);
});

/* ---------- the rules for files under play/ ---------- */

test('play/link.js keeps to the rules for the page: its local keys, plain ES2018, and no tooltips', () => {
  const source = readFileSync(path.join(__dirname, '..', 'play', 'link.js'), 'utf8');
  const keys = [...source.matchAll(/'((?:localOnly:|custom|rook)[A-Za-z:]+)'/g)].map(m => m[1]).sort();
  assert.deepEqual(keys, [K_DEVICE, K_ROOMS, K_TABLE, K_FREEZER]);
  assert.doesNotMatch(source, /hover/i);
  assert.doesNotMatch(source, /\stitle\s*=\s*["']/i);
  assert.doesNotMatch(source, /savedGames/);
  assert.doesNotMatch(source, /\?\.|\?\?|AbortSignal\.timeout|structuredClone|\.at\(|globalThis|catch \{/);
  assert.match(source, /^\/\*[\s\S]*?\*\/\n\(function \(root\) \{\n {2}'use strict';/);
  assert.deepEqual(Object.keys(Link).sort(), ['LinkError', 'api', 'code', 'createNet', 'deviceKey', 'forget', 'local', 'net', 'newLocal', 'peek', 'remember', 'rooms']);
});

test('parking preserves the exact shared table and halts it only after the freezer write', async () => {
  const r = localRig();
  const link = Link.newLocal({ seats: localSeats('HbHb') }, r.opts);
  const original = r.storage.getItem(K_TABLE);
  assert.throws(() => link.park(() => { throw Error('Quota exceeded'); }), /Quota exceeded/);
  assert.equal(link.status, 'ok');
  assert.equal(r.storage.getItem(K_TABLE), original);
  assert.equal(link.park(state => {
    assert.equal(r.storage.getItem(K_TABLE), original, 'copy first');
    assert.deepEqual(state, JSON.parse(original));
    r.storage.setItem(K_FREEZER, JSON.stringify([{ kind: 'shared', state }]));
  }), true);
  assert.equal(r.storage.getItem(K_TABLE), null);
  await r.clock.advance(1000);
  assert.equal(r.storage.getItem(K_TABLE), null, 'bot cannot recreate a parked game');
  const [{ state }] = JSON.parse(r.storage.getItem(K_FREEZER));
  r.storage.setItem(K_TABLE, JSON.stringify(state));
  const restored = Link.local(r.opts);
  assert.deepEqual(restored.view, link.view);
  restored.stop();
});

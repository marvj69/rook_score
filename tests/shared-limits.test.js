'use strict';
// lib/shared-limits.js: usage counted across server instances. The last tests
// use the real thing and the security rules on the Firestore emulator, and skip
// themselves without it:
//
//   firebase emulators:exec --only firestore --project demo-rook-limits \
//     "node --test tests/shared-limits.test.js"
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { COLLECTION, UNCHECKED_ALLOWANCE, createSharedLimiter, spend } = require('../lib/shared-limits.js');
const { NOT_CONFIGURED } = require('../lib/server-firestore.js');

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = process.env.GCLOUD_PROJECT || 'demo-rook-limits';
const skip = EMULATOR ? false : 'FIRESTORE_EMULATOR_HOST is not set (run under the Firestore emulator)';
const NOON = Date.parse('2026-12-26T12:00:00.000Z');
const MINUTE = 60 * 1000;
const limits = { windowMs: 10 * MINUTE, max: 3, dailyMaxEach: 5, dailyMax: 8 };

const from = ip => ({ headers: { 'x-forwarded-for': ip } });
const response = () => ({ headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; } });

// One document store shared by every "instance", with Firestore's write conditions.
function sharedStore() {
  const docs = new Map();
  const store = { docs, reads: 0, down: false, hang: false };
  const check = async () => {
    store.reads += 1;
    if (store.hang) await new Promise(() => {});
    if (store.down) throw Object.assign(new Error('quota exceeded'), { code: 8 });
  };
  const write = async (id, data, condition) => {
    const current = docs.get(id);
    if (!condition(current)) throw Object.assign(new Error('changed'), { code: 9 });
    docs.set(id, { data: structuredClone({ ...(current?.data || {}), ...data }), version: (current?.version || 0) + 1 });
  };
  store.db = { collection: name => ({ doc: id => ({
    get: async () => {
      await check();
      const doc = docs.get(`${name}/${id}`);
      return { exists: Boolean(doc), data: () => structuredClone(doc.data), updateTime: doc?.version };
    },
    update: (data, { lastUpdateTime }) => write(`${name}/${id}`, data, doc => doc && doc.version === lastUpdateTime),
    create: data => write(`${name}/${id}`, data, doc => !doc),
  }) }) };
  return store;
}

function setup(options = {}) {
  const store = sharedStore();
  const clock = { now: NOON };
  const logged = [];
  const instance = () => createSharedLimiter({
    name: 'voice', limits, message: 'too many from you', dailyMessage: 'too many today',
    getDatabase: () => store.db, now: () => clock.now, timeoutMs: 1000, logError: (...args) => logged.push(args.join(' ')),
    ...options,
  });
  return { store, clock, logged, instance };
}

async function ask(limiter, ip) {
  const res = response();
  try {
    await limiter.spend(from(ip), res);
    return 'ok';
  } catch (error) {
    return { status: error.statusCode, message: error.message, retry: Number(res.headers['retry-after']) };
  }
}

test('one allowance is shared by every server instance', async () => {
  const { instance, clock } = setup();
  const [one, two, three] = [instance(), instance(), instance()];
  assert.deepEqual([await ask(one, '1.1.1.1'), await ask(two, '1.1.1.1'), await ask(three, '1.1.1.1')], ['ok', 'ok', 'ok']);
  for (const limiter of [one, two, three, instance()]) {
    assert.deepEqual(await ask(limiter, '1.1.1.1'), { status: 429, message: 'too many from you', retry: 600 });
  }
  assert.equal(await ask(one, '2.2.2.2'), 'ok', 'someone else is not affected');
  clock.now += 10 * MINUTE;
  assert.equal(await ask(two, '1.1.1.1'), 'ok', 'a new window');
});

test('a day has a ceiling for each address and for everyone', async () => {
  const { instance, clock } = setup();
  const limiter = instance();
  const answers = [];
  for (let i = 0; i < 6; i += 1) {
    answers.push(await ask(limiter, '1.1.1.1'));
    clock.now += 11 * MINUTE;
  }
  assert.deepEqual(answers.slice(0, 5), ['ok', 'ok', 'ok', 'ok', 'ok']);
  assert.equal(answers[5].message, 'too many from you');
  assert.ok(answers[5].retry > 3600, 'until tomorrow, not until the next window');

  for (const ip of ['2.2.2.2', '3.3.3.3', '4.4.4.4']) assert.equal(await ask(instance(), ip), 'ok');
  const full = await ask(instance(), '5.5.5.5');
  assert.deepEqual([full.status, full.message], [429, 'too many today'], 'new addresses do not get past it');
  clock.now = Date.parse('2026-12-27T00:00:01.000Z');
  assert.equal(await ask(limiter, '1.1.1.1'), 'ok', 'the next day starts over');
});

test('requests arriving together are all counted', async () => {
  const { instance, store } = setup({ limits: { ...limits, max: 100, dailyMaxEach: 100, dailyMax: 100 } });
  const instances = Array.from({ length: 5 }, instance);
  const answers = await Promise.all(instances.map(limiter => ask(limiter, '1.1.1.1')));
  assert.deepEqual(answers, ['ok', 'ok', 'ok', 'ok', 'ok']);
  assert.equal(store.docs.get(`${COLLECTION}/voice`).data.total, 5);
});

test('a server whose clock is a little behind does not start the counts over', async () => {
  const roomy = { ...limits, dailyMaxEach: 100, dailyMax: 100 };
  for (const midnight of [NOON, Date.parse('2026-12-27T00:00:00.000Z')]) {
    let stored = null;
    let served = 0;
    for (let i = 0; i < 10; i += 1) {
      const { next } = spend(stored, 'a', midnight + (i % 2 ? -1 : 1), roomy);
      if (next) [stored, served] = [next, served + 1];
    }
    assert.equal(served, roomy.max);
    assert.equal(stored.total, roomy.max);
  }
  // A start or a day far in the future is damage, and must not lock anyone out.
  const damaged = { day: '2031-01-01', total: 100, daily: {}, windowStart: NOON + 24 * 60 * MINUTE, recent: { a: 100 } };
  assert.equal(spend(damaged, 'a', NOON, roomy).next.total, 1);
});

test('a refused caller costs no further reads', async () => {
  const { instance, store } = setup();
  const limiter = instance();
  for (let i = 0; i < 4; i += 1) await ask(limiter, '1.1.1.1');
  const reads = store.reads;
  for (let i = 0; i < 50; i += 1) assert.equal((await ask(limiter, '1.1.1.1')).status, 429);
  assert.equal(store.reads, reads);
});

test('when the counts cannot be reached, a small allowance is served and no more', async () => {
  for (const fault of ['down', 'hang']) {
    const { instance, store, logged, clock } = setup({ timeoutMs: 5 });
    store[fault] = true;
    const limiter = instance();
    for (let i = 0; i < UNCHECKED_ALLOWANCE; i += 1) assert.equal(await ask(limiter, `1.1.1.${i}`), 'ok', fault);
    assert.equal((await ask(limiter, '9.9.9.9')).status, 503, fault);
    assert.equal(logged.length, UNCHECKED_ALLOWANCE + 1);
    clock.now += 10 * MINUTE;
    assert.equal(await ask(limiter, '9.9.9.9'), 'ok');
  }
});

test('without credentials the per-instance limits are left to do their work', async t => {
  t.mock.method(console, 'warn', () => {});
  const limiter = setup({ getDatabase: () => { throw Object.assign(new Error('set it'), { code: NOT_CONFIGURED }); } }).instance();
  await limiter.warm();
  for (let i = 0; i < 100; i += 1) assert.equal(await ask(limiter, '1.1.1.1'), 'ok');
  assert.equal(console.warn.mock.callCount(), 1, 'said once');
});

test('addresses are not stored, and yesterday’s are dropped', async () => {
  const { instance, store, clock } = setup();
  const limiter = instance();
  await ask(limiter, '203.0.113.77');
  const first = JSON.stringify(store.docs.get(`${COLLECTION}/voice`).data);
  assert.doesNotMatch(first, /203\.0\.113/);
  const plain = require('node:crypto').createHash('sha256').update('203.0.113.77').digest('base64url').slice(0, 16);
  assert.ok(!first.includes(plain), 'a plain hash of an address can be looked up; this one is keyed');
  clock.now += 24 * 60 * MINUTE;
  await ask(limiter, '198.51.100.4');
  const { daily, recent, total } = store.docs.get(`${COLLECTION}/voice`).data;
  assert.deepEqual([Object.keys(daily).length, Object.keys(recent).length, total], [1, 1, 1]);
});

test('a daily ceiling can be changed from the environment, and a damaged document starts over', async () => {
  const { instance } = setup({ dailyMaxEnv: 'TEST_DAILY_LIMIT' });
  process.env.TEST_DAILY_LIMIT = '2';
  try {
    assert.deepEqual([await ask(instance(), '1.1.1.1'), await ask(instance(), '2.2.2.2')], ['ok', 'ok']);
    assert.equal((await ask(instance(), '3.3.3.3')).message, 'too many today');
    process.env.TEST_DAILY_LIMIT = 'lots';
    assert.equal(await ask(instance(), '3.3.3.3'), 'ok', 'nonsense leaves the built-in ceiling');
  } finally {
    delete process.env.TEST_DAILY_LIMIT;
  }
  for (const stored of [null, [], 'x', { day: 5, total: 'many', daily: [], windowStart: 'soon', recent: 7 }]) {
    assert.equal(spend(stored, 'a', NOON, limits).next.total, 1);
  }
});

test('the AI endpoints ask only once the request is a real one, and refuse before paying', () => {
  for (const [file, before, after] of [
    ['api/voice-score-command.js', 'parseRequestPayload(bodyBuffer', 'await requestOpenRouterPlan(payload)'],
    ['api/paper-game-photo.js', 'parseRequestPhoto(bodyBuffer', 'await requestOpenRouterScan(photo)'],
  ]) {
    const source = readFileSync(path.join(__dirname, '..', file), 'utf8');
    const at = source.indexOf('await usage.spend(request, response)');
    assert.ok(source.lastIndexOf(before) < at && at < source.lastIndexOf(after), file);
  }
});

test('a refusal to set up an online table reaches the phone before any table is touched', async () => {
  const { createHandler } = require('../api/friend-room.js');
  let asked = 0;
  const handler = createHandler({
    getStore: () => assert.fail('the table is not touched'),
    tableUsage: { spend: async () => { asked += 1; throw Object.assign(new Error('enough'), { statusCode: 429, code: 'RATE_LIMITED' }); } },
  });
  const res = { ...response(), status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ method: 'POST', headers: { origin: 'https://rook-score.vercel.app' }, body: JSON.stringify({ op: 'create' }) }, res);
  assert.deepEqual([res.statusCode, res.body.error.code, asked], [429, 'RATE_LIMITED', 1]);
});

test('paid requests fail closed when production cannot verify shared usage', async () => {
  const before = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = 'production';
  try {
    for (const getDatabase of [() => { throw Object.assign(new Error('missing'), {code: NOT_CONFIGURED}); },
      () => { throw new Error('offline'); }]) {
      const guard = createSharedLimiter({ name: 'paid', limits, requireSharedInProduction: true, getDatabase, logError() {} });
      await assert.rejects(guard.spend(from('1.2.3.4'), response()), { statusCode: 503 });
    }
  } finally {
    if (before === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = before;
  }
});

/* ---------- on the emulator ---------- */

test('emulator: two Firestore connections share one count', { skip }, async t => {
  const { Firestore } = require('@google-cloud/firestore');
  const connections = [new Firestore({ projectId: PROJECT }), new Firestore({ projectId: PROJECT })];
  t.after(() => Promise.all(connections.map(db => db.terminate())));
  const name = `test-${Date.now()}`;
  const [one, two] = connections.map(db => createSharedLimiter({
    name, limits: { windowMs: 10 * MINUTE, max: 6, dailyMaxEach: 50, dailyMax: 50 }, message: 'm', dailyMessage: 'd', getDatabase: () => db, timeoutMs: 8000,
  }));
  await one.warm();
  const answers = await Promise.all([one, two, one, two, one, two, one, two].map(limiter => ask(limiter, '1.1.1.1')));
  assert.equal(answers.filter(answer => answer === 'ok').length, 6);
  assert.equal(answers.filter(answer => answer.status === 429).length, 2);
  assert.equal((await connections[0].collection(COLLECTION).doc(name).get()).data().total, 6);
});

// The emulator takes unsigned tokens, so the rules can be tried as any person.
function as(uid) {
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const time = Math.floor(Date.now() / 1000);
  const token = `${part({ alg: 'none', typ: 'JWT' })}.${part({ sub: uid, user_id: uid, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, iat: time, exp: time + 3600 })}.`;
  const base = `http://${EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents/`;
  return async (method, target, body) => (await fetch(base + target, {
    method, headers: { Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}),
  })).status;
}

test('emulator: the rules let only the person who shared feedback read and delete it', { skip }, async t => {
  const { Firestore } = require('@google-cloud/firestore');
  const server = new Firestore({ projectId: PROJECT });
  t.after(() => server.terminate());
  await server.doc('voiceImprovement/ann/samples/s1').set({ prompt: 'x' });
  await server.doc('rookData/ann').set({ savedGames: [] });
  await server.doc(`${COLLECTION}/voice`).set({ total: 1 });
  const [ann, bob] = [as('ann'), as('bob')];
  assert.equal(await bob('GET', 'voiceImprovement/ann/samples'), 403);
  assert.equal(await bob('GET', 'voiceImprovement/ann/samples/s1'), 403);
  assert.equal(await bob('DELETE', 'voiceImprovement/ann/samples/s1'), 403);
  assert.equal(await ann('PATCH', 'voiceImprovement/ann/samples/s1', { fields: { prompt: { stringValue: 'y' } } }), 403, 'no edits');
  assert.equal(await ann('PATCH', 'voiceImprovement/ann/samples/new', { fields: {} }), 403);
  assert.equal(await ann('GET', 'voiceImprovement/ann/samples'), 200);
  assert.equal(await ann('DELETE', 'voiceImprovement/ann/samples/s1'), 200);
  assert.equal((await server.doc('voiceImprovement/ann/samples/s1').get()).exists, false);
  // Unchanged: a library is its owner's, and the server's own collections are nobody's.
  assert.equal(await bob('GET', 'rookData/ann'), 403);
  assert.equal(await ann('GET', 'rookData/ann'), 200);
  for (const target of [`${COLLECTION}/voice`, 'friendRooms/ABCDEF']) {
    assert.equal(await ann('GET', target), 403, target);
    assert.equal(await ann('PATCH', target, { fields: { total: { integerValue: '0' } } }), 403, target);
  }
});

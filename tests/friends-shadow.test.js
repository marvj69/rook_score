'use strict';
// Play with friends: the table as one player's phone pictures it, built from
// what that phone is sent and nothing more (play/shadow.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../play/engine.js');
const A = require('../play/ai.js');
const T = require('../play/table.js');
const S = require('../play/shadow.js');

const HOST = 'dev-host-7f3a';
const DEVICES = { H: HOST, A: 'dev-anna-11c9', B: 'dev-ben-52e0', C: 'dev-cleo-90d4' };
const STRANGER = 'dev-nobody-0000';
const NAMES = ['Pat', 'Quinn', 'Rae', 'Sol'];
const T0 = 1800000000000;
const QUICK = { min: 2, max: 2 };

const clone = x => JSON.parse(JSON.stringify(x));
const sorted = a => a.slice().sort((x, y) => x - y);
const DECK = Array.from({ length: 57 }, (_, i) => i);
const pick = (list, rng) => list[Math.floor(rng() * list.length)];

/* A table from four letters, one per seat: H is a person on the host's
   phone, A, B and C are people on three other phones, b is a bot.
   `scores` picks the game up after a first hand that left those totals, so a
   test need not play five hands to see how a game ends. */
function started(mix, seed, o = {}) {
  const table = T.create({
    id: 'K7M2QX',
    host: HOST,
    mustWinByBid: o.mustWinByBid === true,
    seats: [...mix].map((ch, i) => (ch === 'H' ? { kind: 'here', name: NAMES[i] } : ch === 'b' ? { kind: 'bot' } : { kind: 'open' })),
  });
  [...mix].forEach((ch, i) => {
    if (DEVICES[ch] && ch !== 'H') T.join(table, DEVICES[ch], i, NAMES[i], T0);
  });
  if (o.scores) {
    const g = table.game;
    const [us, them] = o.scores;
    g.handNo = 1;
    g.dealer = seed % 4;
    g.scores = [us, them];
    g.log = [{ n: 1, dealer: g.dealer, bidder: 0, bid: 100, trump: 2, taken: [us, 180 - us], buriedPts: 0, raw: [us, 180 - us], made: true, delta: [us, them], totals: [us, them] }];
  }
  T.start(table, HOST, T0, A.mulberry32(seed));
  return table;
}

const peopleAt = table => [0, 1, 2, 3].filter(p => table.seats[p].kind === 'human' && table.seats[p].owner);

/* ---------- The truth, turned to face one seat ---------- */

const PUBLIC = [
  'phase', 'target', 'mustWinByBid', 'scores', 'handNo', 'dealer', 'bidTurn', 'high', 'highBidder', 'passed', 'said', 'mustBid',
  'bidder', 'bid', 'trump', 'nestTaken', 'leader', 'turn', 'trick', 'tricks', 'taken', 'voids', 'log', 'winner', 'how',
];

// Written out again here on purpose, rather than borrowed from the file under test.
function facing(g, me) {
  const seat = p => (p < 0 ? -1 : (p - me + 4) % 4);
  const pair = a => (me % 2 ? [a[1], a[0]] : [a[0], a[1]]);
  const around = a => [0, 1, 2, 3].map(k => a[(k + me) % 4]);
  return {
    phase: g.phase,
    target: g.target,
    mustWinByBid: g.mustWinByBid,
    scores: pair(g.scores),
    handNo: g.handNo,
    dealer: seat(g.dealer),
    bidTurn: seat(g.bidTurn),
    high: g.high,
    highBidder: seat(g.highBidder),
    passed: around(g.passed),
    said: around(g.said),
    mustBid: g.mustBid,
    bidder: seat(g.bidder),
    bid: g.bid,
    trump: g.trump,
    nestTaken: g.nestTaken,
    leader: seat(g.leader),
    turn: seat(g.turn),
    trick: g.trick.map(t => ({ p: seat(t.p), c: t.c })),
    tricks: g.tricks.map(t => ({ leader: seat(t.leader), plays: t.plays.map(x => ({ p: seat(x.p), c: x.c })), winner: seat(t.winner), pts: t.pts })),
    taken: pair(g.taken),
    voids: around(g.voids),
    log: g.log.map(en => Object.assign({}, en, { dealer: seat(en.dealer), bidder: seat(en.bidder), taken: pair(en.taken), raw: pair(en.raw), delta: pair(en.delta), totals: pair(en.totals) })),
    winner: g.winner < 0 ? -1 : me % 2 ? 1 - g.winner : g.winner,
    how: g.how,
  };
}

const publicOf = G => {
  const out = {};
  for (const k of PUBLIC) out[k] = G[k];
  return out;
};

function everyCard(G) {
  const all = [].concat(G.hands[0], G.hands[1], G.hands[2], G.hands[3], G.nest, G.buried, G.trick.map(t => t.c));
  for (const t of G.tricks) for (const play of t.plays) all.push(play.c);
  return all;
}

const planOf = (hand, trump) => {
  const plan = E.discardPlan(hand, trump);
  return { locked: sorted(plan.locked), pool: sorted(plan.pool), pick: plan.pick, forced: plan.forced };
};

/* Is G the game g as the player in seat `me` should see it? `own` is whether
   the phone that built G holds that seat, and so its cards. */
function faithful(G, g, me, own) {
  assert.deepEqual(publicOf(G), facing(g, me));
  assert.equal(G.me, me);
  if (g.phase === 'idle') {
    assert.equal(everyCard(G).length, 0);
    return;
  }
  // Every card is somewhere, once. The piles this player cannot see into are the right size.
  assert.deepEqual(sorted(everyCard(G)), DECK);
  for (let k = 0; k < 4; k++) assert.equal(G.hands[k].length, g.hands[(k + me) % 4].length, `hand ${k}`);
  assert.equal(G.nest.length, g.nest.length);
  assert.equal(G.buried.length, g.buried.length);
  assert.equal(G.nestOrig.length, 5);
  /* The five cards pictured as "the nest" stay the same five cards through
     every swap: they lie in the nest, or went to the bidder and from there
     into the buried pile or onto the table. They never turn up in a hand
     they could not have reached. */
  const b = g.bidder < 0 ? -1 : (g.bidder - me + 4) % 4;
  if (!g.nestTaken) assert.deepEqual(G.nestOrig, G.nest);
  else {
    const reach = G.hands[b].concat(G.buried, G.trick.filter(t => t.p === b).map(t => t.c));
    for (const t of G.tricks) for (const play of t.plays) if (play.p === b) reach.push(play.c);
    for (const c of G.nestOrig) assert.ok(reach.includes(c), `nest card ${c} is where the bidder could have put it`);
  }
  const scored = g.phase === 'scored' || g.phase === 'over';
  if (scored) {
    // The buried cards are turned over at the score.
    assert.deepEqual(sorted(G.buried), sorted(g.buried));
    assert.equal(G.buriedPts, g.buriedPts);
  }
  if (!own) {
    if (!scored) assert.equal(G.buriedPts, 0);
    return;
  }
  assert.deepEqual(sorted(G.hands[0]), sorted(g.hands[me]), 'the player holds exactly their own cards');
  if (g.bidder === me && g.nestTaken) {
    assert.deepEqual(sorted(G.nestOrig), sorted(g.nestOrig), 'the bidder knows what was in the nest');
    assert.deepEqual(sorted(G.buried), sorted(g.buried), 'and what they buried');
    assert.equal(G.buriedPts, g.buriedPts);
  } else if (!scored) {
    assert.equal(G.buriedPts, 0);
  }
  // What the rules allow this player is the same on the phone as at the table.
  if (g.phase === 'bid') assert.deepEqual(E.bidOptions(G), E.bidOptions(g));
  if (g.phase === 'play') assert.deepEqual(sorted(E.legalPlays(G, 0)), sorted(E.legalPlays(g, me)));
  if (g.phase === 'nest' && g.bidder === me) {
    for (let trump = 0; trump < 4; trump++) assert.deepEqual(planOf(G.hands[0], trump), planOf(g.hands[me], trump));
  }
}

/* ---------- Following the table one event at a time ---------- */

const hidden = G => {
  const seen = new Set(G.hands[0].concat(G.trick.map(t => t.c)));
  for (const t of G.tricks) for (const play of t.plays) seen.add(play.c);
  return DECK.filter(c => !seen.has(c));
};

// What the page does with a swap: the two cards change places wherever they lie face down.
function exchange(G, a, b) {
  for (const pile of [G.hands[1], G.hands[2], G.hands[3], G.nest, G.nestOrig, G.buried]) {
    for (let k = 0; k < pile.length; k++) pile[k] = pile[k] === a ? b : pile[k] === b ? a : pile[k];
  }
}

/* Apply one event the way the page does, checking what it is told to swap. */
function follow(G, ev, rng) {
  const before = clone(G);
  const faceDown = new Set(hidden(G));
  const mineBuried = G.bidder === 0 && G.phase === 'play' ? G.buried.slice() : [];
  const out = S.apply(G, ev);
  assert.deepEqual(Object.keys(out), ['swaps']);
  assert.equal(G.seen, ev.i + 1);
  for (const pair of out.swaps) {
    assert.equal(pair.length, 2);
    assert.notEqual(pair[0], pair[1]);
    for (const c of pair) {
      assert.ok(faceDown.has(c), `card ${c} was face down when it was swapped`);
      assert.equal(mineBuried.includes(c), false, 'the cards this player buried are not shuffled about');
    }
    exchange(before, pair[0], pair[1]);
  }
  /* `before` is now the picture with the swaps made and nothing else. From
     there the event must be one plain movement of cards the page can show:
     every face-down pile is as it was, but for the cards the event moves. */
  const p = ev.p == null ? -1 : S.rot(ev.p, G.me);
  const piles = X => [X.hands[1], X.hands[2], X.hands[3], X.nest, X.buried];
  const same = except => piles(G).forEach((pile, k) => {
    if (!except.includes(k)) assert.deepEqual(pile, piles(before)[k], `face-down pile ${k} is untouched by a ${ev.e}`);
  });
  if (ev.e === 'bid') {
    assert.deepEqual(out.swaps, []);
    same([]);
    assert.deepEqual(G.hands[0], before.hands[0]);
  } else if (ev.e === 'play') {
    assert.ok(out.swaps.length <= (p === 0 ? 0 : 1));
    assert.ok(before.hands[p].includes(ev.c), 'the card played lies in that player\'s hand');
    assert.deepEqual(G.hands[p], before.hands[p].filter(c => c !== ev.c));
    same(p === 0 ? [] : [p - 1]);
    if (p !== 0) assert.deepEqual(G.hands[0], before.hands[0]);
    assert.deepEqual(G.trick[G.trick.length - 1], { p, c: ev.c });
  } else if (ev.e === 'nest') {
    if (ev.cards != null) {
      // Everyone is shown the nest before it is picked up.
      assert.deepEqual(before.nest, ev.cards, 'the nest holds the five cards about to be picked up');
      assert.deepEqual(G.nestOrig, ev.cards);
    } else {
      assert.deepEqual(out.swaps, []);
    }
    const taken = ev.cards != null ? ev.cards : before.nest;
    if (p === 0) {
      assert.deepEqual(G.hands[0], before.hands[0].concat(taken));
      same([3]);
    } else {
      assert.deepEqual(G.hands[p], before.hands[p].concat(taken));
      assert.deepEqual(G.hands[0], before.hands[0]);
      same([p - 1, 3]);
    }
    assert.deepEqual(G.nest, []);
  } else if (ev.e === 'trump') {
    assert.deepEqual(out.swaps, []);
    if (p === 0) {
      assert.deepEqual(G.buried, ev.buried);
      assert.deepEqual(G.hands[0], before.hands[0].filter(c => !ev.buried.includes(c)));
      same([4]);
    } else {
      // Five face-down cards leave that hand for the middle. Which five is nobody's business.
      assert.equal(G.buried.length, 5);
      assert.deepEqual(sorted(G.buried.concat(G.hands[p])), sorted(before.hands[p]));
      assert.ok(G.buried.some(c => !before.nestOrig.includes(c)), 'not simply the five that came from the nest');
      assert.deepEqual(G.hands[p], before.hands[p].filter(c => !G.buried.includes(c)), 'the rest of the hand keeps its order');
      assert.deepEqual(G.hands[0], before.hands[0]);
      same([p - 1, 4]);
    }
  } else if (ev.e === 'score') {
    assert.deepEqual(out.swaps, []);
    assert.deepEqual(sorted(G.buried), sorted(before.buried), 'the five cards left over are the five that were buried');
    assert.deepEqual(G.buried, ev.buried);
    same([4]);
    assert.deepEqual(G.hands, [[], [], [], []]);
  } else {
    assert.equal(ev.e, 'deal');
    assert.deepEqual(out.swaps, []);
  }

  if (ev.e === 'deal') {
    assert.equal(G.phase, 'deal', 'the page shows the deal and then opens the auction itself');
    if (rng() < 0.7) G.phase = 'bid';
  }
  if (G.trick.length === 4) {
    assert.equal(G.turn, -1);
    // The page shows the full trick and then takes it. Now and then it is slow and the next event comes first.
    if (rng() < 0.8) {
      const won = S.resolve(G);
      assert.deepEqual(Object.keys(won).sort(), ['pts', 'winner']);
      assert.equal(G.trick.length, 0);
    }
  } else {
    assert.equal(S.resolve(G), null);
  }
  return out;
}

// The state a page has once it has caught up: any trick taken, any deal shown.
function settled(G) {
  const out = clone(G);
  if (out.trick.length === 4) S.resolve(out);
  if (out.phase === 'deal') out.phase = 'bid';
  return out;
}

/* ---------- Playing a game from the phones' side ---------- */

/* The move a person makes, chosen from nothing but their own phone's picture of the table. */
function moveFromShadow(table, rng, o = {}) {
  const g = table.game;
  if (g.phase === 'scored') {
    const devices = table.seats.filter(s => s.kind === 'human' && s.owner).map(s => s.owner);
    return { device: pick(devices, rng), action: { kind: 'deal', handNo: g.handNo } };
  }
  const p = T.actor(table);
  const device = table.seats[p].owner;
  const view = T.view(table, device);
  assert.equal(view.actor, p);
  const G = S.build(view, p);
  if (G.phase === 'bid') {
    assert.equal(G.bidTurn, 0);
    const opt = E.bidOptions(G);
    let amount = null;
    if (o.bid) amount = o.bid(G, opt, p);
    else if (!opt.canPass || (opt.canBid && opt.min <= 110 && rng() < 0.3)) amount = Math.min(180, opt.min + 5 * Math.floor(rng() * 4));
    return { device, action: { kind: 'bid', seat: p, amount } };
  }
  if (G.phase === 'nest') {
    assert.equal(G.bidder, 0);
    assert.equal(G.hands[0].length, 18);
    const trump = Math.floor(rng() * 4);
    const plan = E.discardPlan(G.hands[0], trump);
    const pool = plan.pool.slice();
    const discards = plan.locked.slice();
    for (let k = 0; k < plan.pick; k++) discards.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
    assert.equal(E.discardLegal(G.hands[0], trump, discards), true);
    return { device, action: { kind: 'nest', seat: p, trump, discards } };
  }
  assert.equal(G.phase, 'play');
  assert.equal(G.turn, 0);
  return { device, action: { kind: 'play', seat: p, card: pick(E.legalPlays(G, 0), rng) } };
}

function simOf(table, seed) {
  return { table, rng: A.mulberry32(seed), clock: T0, steps: 0 };
}

function step(sim, o) {
  const table = sim.table = clone(sim.table);
  sim.clock += 4000;
  if (T.botTurn(table) >= 0) {
    const plan = T.botPlan(table, sim.rng, QUICK);
    if (plan.job) A.runJob(plan.job);
    assert.equal(T.botCommit(table, plan, sim.clock, sim.rng), true);
  } else {
    const move = moveFromShadow(table, sim.rng, o);
    // The table takes every move a phone chose from its own picture: the picture was right.
    assert.equal(T.act(table, move.device, Object.assign({ at: table.seq }, move.action), sim.clock, sim.rng), true);
  }
  sim.steps += 1;
  return table;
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

/* ---------- Turning the table ---------- */

test('seats and teams are turned so the player looking is seat 0 on team 0', () => {
  for (let me = 0; me < 4; me++) {
    assert.equal(S.rot(me, me), 0);
    assert.equal(S.rot((me + 1) % 4, me), 1, 'the player to the left is next');
    assert.equal(S.rot((me + 2) % 4, me), 2, 'partner sits opposite');
    assert.equal(S.rot((me + 3) % 4, me), 3);
    for (let p = 0; p < 4; p++) {
      assert.equal(S.unrot(S.rot(p, me), me), p);
      assert.equal(S.rot(S.unrot(p, me), me), p);
      assert.equal(E.teamOf(S.rot(p, me)), E.teamOf(p) ^ E.teamOf(me), 'my team is team 0');
    }
    // "Nobody" stays nobody whichever way the table is turned.
    assert.equal(S.rot(-1, me), -1);
    assert.equal(S.unrot(-1, me), -1);
  }
  const entry = { n: 3, dealer: 1, bidder: 2, bid: 95, trump: 3, taken: [120, 40], buriedPts: 20, raw: [120, 60], made: true, delta: [120, 60], totals: [310, -45] };
  const frozen = JSON.stringify(entry);
  assert.deepEqual(S.rotEntry(entry, 0), entry);
  assert.notEqual(S.rotEntry(entry, 0), entry);
  assert.notEqual(S.rotEntry(entry, 0).totals, entry.totals);
  assert.deepEqual(S.rotEntry(entry, 1), { n: 3, dealer: 0, bidder: 1, bid: 95, trump: 3, taken: [40, 120], buriedPts: 20, raw: [60, 120], made: true, delta: [60, 120], totals: [-45, 310] });
  assert.deepEqual(S.rotEntry(entry, 2), { n: 3, dealer: 3, bidder: 0, bid: 95, trump: 3, taken: [120, 40], buriedPts: 20, raw: [120, 60], made: true, delta: [120, 60], totals: [310, -45] });
  assert.deepEqual(S.rotEntry(entry, 3), { n: 3, dealer: 2, bidder: 3, bid: 95, trump: 3, taken: [40, 120], buriedPts: 20, raw: [60, 120], made: true, delta: [60, 120], totals: [-45, 310] });
  assert.equal(JSON.stringify(entry), frozen);
  assert.deepEqual(Object.keys(S).sort(), ['apply', 'build', 'resolve', 'rot', 'rotEntry', 'turnUp', 'unrot']);
});

/* ---------- Before and around a hand ---------- */

test('with no hand to replay the picture is an idle table carrying the score so far', () => {
  // The lobby.
  const lobby = T.create({ id: 'K7M2QX', host: HOST, mustWinByBid: true, seats: [{ kind: 'here', name: 'Pat' }, { kind: 'open' }, { kind: 'bot' }, { kind: 'bot' }] });
  for (let me = 0; me < 4; me++) {
    const G = S.build(T.view(lobby, HOST), me);
    const idle = E.newGame({ target: 500, mustWinByBid: true });
    assert.deepEqual(publicOf(G), publicOf(idle));
    assert.deepEqual([G.phase, G.me, G.seen, G.handNo, G.dealer], ['idle', me, 0, 0, -1]);
    assert.deepEqual(G.hands, [[], [], [], []]);
    faithful(G, lobby.game, me, false);
  }

  // Someone who has only the code, part-way through a game: the sheet, turned their way, and no cards.
  const sim = simOf(started('HAbB', 301), 301);
  playUntil(sim, phaseIs('scored'));
  step(sim);
  const table = playUntil(sim, t => t.game.phase === 'play' && t.game.tricks.length === 4);
  const g = table.game;
  const outside = T.view(table, STRANGER);
  for (let me = 0; me < 4; me++) {
    const G = S.build(outside, me);
    assert.equal(G.phase, 'idle');
    assert.equal(G.seen, outside.seq);
    assert.deepEqual(G.scores, facing(g, me).scores);
    assert.deepEqual(G.log, facing(g, me).log);
    assert.deepEqual([G.handNo, G.dealer], [g.handNo, facing(g, me).dealer]);
    assert.equal(everyCard(G).length, 0);
  }

  // A point too far back to replay: the state just before the oldest hand still kept.
  const view = T.view(table, DEVICES.A);
  assert.equal(view.from, 0);
  step(sim);
  const later = playUntil(sim, phaseIs('scored'));
  step(sim);
  const v3 = T.view(sim.table, DEVICES.A);
  assert.equal(sim.table.game.handNo, 3);
  assert.ok(v3.from > 0);
  for (const upto of [0, 1, v3.from - 1, v3.from]) {
    const G = S.build(v3, 1, upto);
    assert.equal(G.phase, 'idle');
    assert.equal(G.seen, v3.from, 'the next thing this picture can take is the oldest deal kept');
    assert.equal(G.handNo, 1);
    assert.deepEqual(G.log, facing(later.game, 1).log.slice(0, 1));
    assert.deepEqual(G.scores, G.log[0].totals);
    assert.equal(G.dealer, G.log[0].dealer);
    // And from there it can be walked forward to now.
    const rng = A.mulberry32(upto + 1);
    for (const ev of v3.events) follow(G, ev, rng);
    assert.deepEqual(settled(G), S.build(v3, 1));
  }
});

test('building a picture leaves the view alone and shares nothing with it', () => {
  const sim = simOf(started('HAHB', 311), 311);
  // Straight after the deal, when the hand in the picture is the hand in the event, card for card.
  for (const me of [0, 2]) {
    const view = T.view(sim.table, HOST);
    const before = JSON.stringify(view);
    for (const G of [S.build(view, me), S.build(view, me, view.from)]) {
      if (G.phase === 'idle') S.apply(G, view.events[0]);
      assert.deepEqual(G.hands[0], view.events[0].hands[me]);
      G.hands[0].sort((a, b) => b - a).pop();
      G.hands[1].length = 0;
      G.nest.reverse();
      G.nestOrig.push(5);
      assert.equal(JSON.stringify(view), before);
    }
  }
  const table = playUntil(sim, t => t.game.phase === 'play' && t.game.tricks.length === 2);
  for (const me of [0, 2]) {
    const view = T.view(table, HOST);
    const before = JSON.stringify(view);
    const G = S.build(view, me);
    assert.equal(JSON.stringify(view), before);
    // Scribble over everything in the picture; the view does not notice.
    G.hands.forEach(h => h.reverse().push(99));
    G.log.push({});
    G.scores[0] = 12345;
    G.tricks.forEach(t => t.plays.reverse());
    G.nestOrig.length = 0;
    G.buried.push(1);
    assert.equal(JSON.stringify(view), before);
    faithful(S.build(view, me), table.game, me, true);

    // Following along does not write on the events it is given either.
    const H = S.build(view, me, view.from + 1);
    const rng = A.mulberry32(me);
    for (const ev of view.events.slice(1)) follow(H, ev, rng);
    assert.equal(JSON.stringify(view), before);
    H.hands[0].push(98);
    H.nestOrig.push(97);
    H.buried.push(96);
    assert.equal(JSON.stringify(view), before);
  }
});

/* ---------- Whole games ---------- */

test('every person at every table sees the right game at every step, built afresh or followed event by event', () => {
  const mixes = ['HHHH', 'HABC', 'HAHA', 'HHAA', 'AHHB', 'Hbbb', 'bHbA', 'AbHb', 'HAbb', 'bbHH', 'ABHb', 'CBAH', 'HbAH', 'bAbH'];
  let checks = 0;
  let swaps = 0;
  let behind = 0;
  mixes.forEach((mix, n) => {
    const seed = 400 + n;
    // The first tables are played from nothing; the rest pick a game up near its end.
    const scores = n < 2 ? [0, 0] : [250 + 40 * (n % 4), 380 - 30 * (n % 5)];
    const sim = simOf(started(mix, seed, { mustWinByBid: n % 2 === 1, scores }), seed);
    const rng = A.mulberry32(seed * 3);
    const following = {};
    const history = {};

    const look = table => {
      const g = table.game;
      for (const me of peopleAt(table)) {
        const device = table.seats[me].owner;
        const view = T.view(table, device);
        const fresh = S.build(view, me);
        assert.equal(fresh.seen, view.seq);
        faithful(fresh, g, me, true);
        checks += 1;

        // The same phone, following along one event at a time from wherever it first looked.
        if (!following[me]) {
          const upto = view.from + Math.floor(rng() * (view.seq - view.from + 1));
          following[me] = S.build(view, me, upto);
          assert.equal(following[me].seen, Math.max(upto, view.from));
        }
        const G = following[me];
        // Now and then a phone falls a few moves behind and catches up in one go.
        if (rng() < 0.85 || handOver(table)) {
          if (view.seq - G.seen > 1) behind += 1;
          while (G.seen < view.seq) {
            const ev = view.events[G.seen - view.from];
            assert.equal(ev.i, G.seen);
            swaps += follow(G, ev, rng).swaps.length;
          }
          assert.deepEqual(settled(G), fresh, 'followed and rebuilt come to the same picture, card for card');
        }

        // What this phone would have built at this moment, to compare with a later look back.
        history[me] = history[me] || {};
        history[me][view.seq] = JSON.stringify(fresh);
      }
      // Looking back: from a later view, the picture "as of event k" is the picture that was built at k.
      if (handOver(table) || rng() < 0.03) {
        for (const me of peopleAt(table)) {
          const view = T.view(table, table.seats[me].owner);
          for (const k of Object.keys(history[me]).map(Number)) {
            if (k <= view.from) delete history[me][k];
            else if (rng() < 0.25) assert.equal(JSON.stringify(S.build(view, me, k)), history[me][k], `as of event ${k}`);
          }
        }
      }
      // A phone looking from a seat that is not its own knows no cards, and its picture still adds up.
      if (rng() < 0.05) {
        for (let me = 0; me < 4; me++) {
          for (const device of [HOST, DEVICES.A]) {
            const view = T.view(table, device);
            if (view.member && !view.seats[me].mine) faithful(S.build(view, me), g, me, false);
          }
        }
      }
    };

    try {
      look(sim.table);
      playUntil(sim, phaseIs('over'), { each: look });
    } catch (err) {
      err.message = `mix ${mix}, seed ${seed}, move ${sim.steps}: ${err.message}`;
      throw err;
    }
  });
  assert.ok(checks > 5000 && swaps > 1500 && behind > 100, `${checks} checks, ${swaps} swaps, ${behind} catch-ups`);
});

test('one phone holding two seats builds the right picture for each of them', () => {
  const sim = simOf(started('HAHA', 501), 501);
  const table = playUntil(sim, t => t.game.phase === 'play' && t.game.tricks.length === 5 && t.game.trick.length === 2);
  const g = table.game;
  for (const [device, seats] of [[HOST, [0, 2]], [DEVICES.A, [1, 3]]]) {
    const view = T.view(table, device);
    assert.deepEqual(Object.keys(view.events[0].hands).map(Number), seats);
    const [first, second] = seats.map(me => S.build(view, me));
    faithful(first, g, seats[0], true);
    faithful(second, g, seats[1], true);
    // Partners: each is the other's seat 2, and each one's cards are face down in the other's picture.
    assert.deepEqual(sorted(first.hands[0]), sorted(g.hands[seats[0]]));
    assert.deepEqual(sorted(second.hands[0]), sorted(g.hands[seats[1]]));
    assert.equal(first.hands[2].length, second.hands[0].length);
    assert.deepEqual(first.scores, second.scores);
    assert.equal(first.turn, (second.turn + 2) % 4);
    // The same phone looking from a seat it does not hold is shown no cards for it.
    const other = (seats[0] + 1) % 4;
    faithful(S.build(view, other), g, other, false);
  }
});

/* ---------- Particular moments ---------- */

test('everyone is shown the nest; only the bidder is shown the cards they bury', () => {
  const sim = simOf(started('HABC', 511), 511);
  // Seat order of speaking does not matter here: the first to speak bids and the rest pass.
  const o = { bid: (G, opt) => (G.highBidder < 0 ? 100 : opt.canPass ? null : opt.min) };
  let table = playUntil(sim, phaseIs('nest'), o);
  const g = table.game;
  const b = g.bidder;
  const nestEvent = table.events[table.events.length - 1];
  assert.equal(nestEvent.e, 'nest');

  for (let me = 0; me < 4; me++) {
    const view = T.view(table, table.seats[me].owner);
    const before = S.build(view, me, nestEvent.i);
    // The auction is settled but the nest still lies in the middle.
    assert.deepEqual([before.phase, before.nestTaken, before.nest.length, before.bidder], ['nest', false, 5, S.rot(b, me)]);
    assert.equal(before.hands[S.rot(b, me)].length, 13);
    const known = before.hands[0].slice();
    const out = S.apply(before, view.events[view.events.length - 1]);
    faithful(before, g, me, true);
    assert.deepEqual(before.nestOrig, g.nestOrig);
    // Each of the five either lay in the nest already or was swapped into it from a face-down pile.
    for (const pair of out.swaps) assert.ok(g.nestOrig.includes(pair[0]) && !g.nestOrig.includes(pair[1]));
    assert.ok(out.swaps.length <= 5);
    if (me === b) {
      assert.deepEqual(before.hands[0], known.concat(g.nestOrig), 'the five real cards join the hand');
    } else {
      assert.deepEqual(before.hands[0], known);
      assert.deepEqual(before.hands[S.rot(b, me)].slice(13), g.nestOrig, 'the five real cards join the bidder\'s hand');
      assert.equal(before.nestOrig.some(c => known.includes(c)), false);
    }

    /* The page turns the nest up first and shows it for a while, then lets the
       bidder pick it up: the same swaps, all made before anything is seen. */
    const nestEv = view.events[view.events.length - 1];
    const shown = S.build(view, me, nestEvent.i);
    const up = S.turnUp(shown, nestEv.cards);
    assert.deepEqual(up.swaps, out.swaps);
    assert.deepEqual([shown.phase, shown.nestTaken, shown.nest], ['nest', false, g.nestOrig], 'the real five lie in the middle');
    assert.deepEqual(S.apply(shown, nestEv).swaps, [], 'and nothing more is moved when it is picked up');
    assert.deepEqual(shown, before);
    // Only a nest still lying there can be turned up, and only with cards nobody has seen elsewhere.
    assert.throws(() => S.turnUp(shown, nestEv.cards), /no nest lying/);
    const fresh = S.build(view, me, nestEvent.i);
    assert.throws(() => S.turnUp(fresh, nestEv.cards.slice(0, 4).concat([fresh.hands[0][0]])), /already in view/);
    assert.throws(() => S.turnUp(S.build(view, me, nestEvent.i), nestEv.cards.slice(0, 4)), /not a nest/);
  }

  step(sim);
  table = sim.table;
  const trumpEvent = table.events[table.events.length - 1];
  assert.equal(trumpEvent.e, 'trump');
  for (let me = 0; me < 4; me++) {
    const view = T.view(table, table.seats[me].owner);
    const G = S.build(view, me);
    faithful(G, table.game, me, true);
    assert.deepEqual([G.phase, G.trump, G.leader, G.turn], ['play', trumpEvent.t, S.rot(b, me), S.rot(b, me)]);
    if (me === b) {
      assert.deepEqual(G.buried, trumpEvent.buried);
      assert.equal(G.buriedPts, E.sumPoints(trumpEvent.buried));
    } else {
      assert.equal('buried' in view.events[view.events.length - 1], false);
      assert.equal(G.buried.length, 5);
      assert.equal(G.buried.some(c => G.hands[0].includes(c)), false);
      assert.equal(G.buriedPts, 0, 'what the buried cards are worth is not known until the score');
      assert.equal(G.hands[S.rot(b, me)].length, 13);
    }
  }

  // At the score everyone is shown the five cards and what they were worth.
  table = playUntil(sim, handOver);
  for (let me = 0; me < 4; me++) {
    const G = S.build(T.view(table, table.seats[me].owner), me);
    assert.deepEqual(G.buried, table.game.buried);
    assert.equal(G.buriedPts, table.game.buriedPts);
    faithful(G, table.game, me, true);
  }
});

test('points the bidder had to bury are the bidder\'s secret until the score', () => {
  // Seat 2 is dealt thirteen counters and the nest holds four more, so four of them must be buried.
  const table = started('HABC', 561);
  const g = table.game;
  const counters = DECK.filter(c => E.pointsOf(c) > 0);
  const plain = DECK.filter(c => E.pointsOf(c) === 0);
  assert.equal(counters.length, 17);
  g.hands = [plain.slice(1, 14), plain.slice(14, 27), counters.slice(0, 13), plain.slice(27, 40)];
  g.nest = counters.slice(13).concat([plain[0]]);
  g.nestOrig = g.nest.slice();
  table.events[0].hands = g.hands.map(h => h.slice());
  const sim = simOf(table, 561);
  const o = { bid: (G, opt, p) => (p === 2 ? (G.highBidder < 0 || !opt.canPass ? 100 : null) : opt.canPass ? null : opt.min) };
  const following = {};
  const rng = A.mulberry32(4);
  const catchUp = t => {
    for (let me = 0; me < 4; me++) {
      const view = T.view(t, t.seats[me].owner);
      following[me] = following[me] || S.build(view, me, view.from);
      while (following[me].seen < view.seq) follow(following[me], view.events[following[me].seen - view.from], rng);
      const fresh = S.build(view, me);
      faithful(fresh, t.game, me, true);
      assert.deepEqual(settled(following[me]), fresh);
    }
  };
  catchUp(sim.table);
  let t = playUntil(sim, phaseIs('nest'), Object.assign({ each: catchUp }, o));
  assert.equal(t.game.bidder, 2);
  // The bidder's own phone works out the same forced burial the table will insist on.
  const mine = S.build(T.view(t, DEVICES.B), 2);
  for (let trump = 0; trump < 4; trump++) {
    const plan = E.discardPlan(mine.hands[0], trump);
    assert.equal(plan.forced, true);
    assert.deepEqual(planOf(mine.hands[0], trump), planOf(t.game.hands[2], trump));
  }
  t = playUntil(sim, phaseIs('play'), Object.assign({ each: catchUp }, o));
  const pts = t.game.buriedPts;
  assert.ok(pts >= 20, `${pts} points went into the nest`);
  for (let me = 0; me < 4; me++) {
    const G = S.build(T.view(t, t.seats[me].owner), me);
    assert.equal(G.buriedPts, me === 2 ? pts : 0);
  }
  t = playUntil(sim, handOver, Object.assign({ each: catchUp }, o));
  assert.equal(t.game.log[0].buriedPts, pts);
  for (let me = 0; me < 4; me++) {
    const G = S.build(T.view(t, t.seats[me].owner), me);
    assert.equal(G.buriedPts, pts);
    assert.equal(settled(following[me]).buriedPts, pts);
    assert.deepEqual(sorted(G.buried), sorted(t.game.buried));
    assert.equal(G.log[0].buriedPts, pts);
    // The defenders are given the buried points on the sheet.
    assert.equal(G.log[0].raw[0] + G.log[0].raw[1], 180);
  }
});

test('the next deal carries the score sheet forward, and a rematch starts it clean', () => {
  const sim = simOf(started('HAbB', 521, { scores: [200, 210] }), 521);
  const following = {};
  const people = peopleAt(sim.table);
  const rng = A.mulberry32(9);
  const catchUp = table => {
    for (const me of people) {
      const view = T.view(table, table.seats[me].owner);
      following[me] = following[me] || S.build(view, me, view.from);
      while (following[me].seen < view.seq) follow(following[me], view.events[following[me].seen - view.from], rng);
    }
  };
  let table = playUntil(sim, phaseIs('scored'), { bid: (G, opt) => (opt.canPass ? null : opt.min) });
  catchUp(table);
  const sheet = table.game.log.slice();
  assert.equal(sheet.length, 2);
  for (const me of people) {
    const G = settled(following[me]);
    assert.equal(G.phase, 'scored');
    assert.deepEqual(G.log, sheet.map(entry => S.rotEntry(entry, me)));
    assert.deepEqual(G.scores, S.rotEntry(sheet[1], me).totals);
  }

  // The next hand is dealt. The one event is enough: the sheet and the totals stay as they were.
  step(sim);
  table = sim.table;
  assert.equal(table.game.handNo, 3);
  for (const me of people) {
    const view = T.view(table, table.seats[me].owner);
    const G = following[me];
    const deal = view.events[view.events.length - 1];
    assert.equal(deal.e, 'deal');
    assert.deepEqual(S.apply(G, deal).swaps, []);
    assert.equal(G.phase, 'deal');
    assert.deepEqual([G.handNo, G.dealer, G.bidTurn], [3, S.rot(table.game.dealer, me), S.rot(table.game.bidTurn, me)]);
    assert.deepEqual(G.log, sheet.map(entry => S.rotEntry(entry, me)));
    assert.deepEqual(G.scores, S.rotEntry(sheet[1], me).totals);
    assert.deepEqual(sorted(G.hands[0]), sorted(table.game.hands[me]));
    assert.deepEqual([G.high, G.highBidder, G.bidder, G.bid, G.trump, G.nestTaken, G.tricks.length, G.buried.length], [0, -1, -1, 0, -1, false, 0, 0]);
    assert.deepEqual(G.taken, [0, 0]);
    // Face-down cards are dealt in order: left, across, right, then the nest.
    const rest = DECK.filter(c => !G.hands[0].includes(c));
    assert.deepEqual(G.hands[1].concat(G.hands[2], G.hands[3], G.nest), rest);
    assert.deepEqual(G.nestOrig, G.nest);
    assert.deepEqual(settled(G), S.build(view, me));
    faithful(settled(G), table.game, me, true);
  }

  // On to the end of the game, then again from the top at the same table.
  table = playUntil(sim, phaseIs('over'), { each: catchUp });
  for (const me of people) {
    const G = settled(following[me]);
    assert.equal(G.phase, 'over');
    assert.deepEqual([G.winner, G.how], [me % 2 ? 1 - table.game.winner : table.game.winner, table.game.how]);
    assert.equal(G.log.length, table.game.log.length);
  }
  T.act(table, HOST, { kind: 'again', gameNo: 1 }, sim.clock, sim.rng);
  for (const me of people) {
    const view = T.view(table, table.seats[me].owner);
    assert.equal(view.events.length, 1);
    assert.equal(view.from, following[me].seen, 'the new game\'s first event follows straight on');
    follow(following[me], view.events[0], () => 0);
    const G = following[me];
    assert.deepEqual([G.phase, G.handNo, G.winner, G.how], ['bid', 1, -1, '']);
    assert.deepEqual(G.log, []);
    assert.deepEqual(G.scores, [0, 0]);
    assert.deepEqual(G, S.build(view, me));
    faithful(G, table.game, me, true);
  }
});

test('a phone that takes over a seat in the middle of a hand gets that seat\'s whole picture', () => {
  const [anna, cleo] = [DEVICES.A, DEVICES.C];
  const sim = simOf(started('HAAB', 531), 531);
  const table = playUntil(sim, t => t.game.phase === 'play' && t.game.tricks.length === 6 && t.game.trick.length === 1);
  const g = table.game;
  T.leave(table, anna, sim.clock);
  T.join(table, cleo, 1, 'Cleo', sim.clock);
  T.join(table, HOST, 2, 'Rae', sim.clock);
  faithful(S.build(T.view(table, cleo), 1), g, 1, true);
  faithful(S.build(T.view(table, HOST), 2), g, 2, true);
  faithful(S.build(T.view(table, HOST), 0), g, 0, true);
  // Anna, gone, is sent no events at all; and Cleo is not shown the seat she did not take.
  assert.equal(S.build(T.view(table, anna), 1).phase, 'idle');
  faithful(S.build(T.view(table, cleo), 2), g, 2, false);
  // The hand is then played out from the new phones.
  sim.table = table;
  playUntil(sim, handOver, {
    each(t) {
      for (const me of peopleAt(t)) faithful(S.build(T.view(t, t.seats[me].owner), me), t.game, me, true);
    },
  });
});

test('upto stops the replay exactly where asked', () => {
  const sim = simOf(started('HbAb', 541), 541);
  playUntil(sim, phaseIs('scored'));
  step(sim);
  const table = playUntil(sim, t => t.game.phase === 'play' && t.game.tricks.length === 7);
  for (const me of peopleAt(table)) {
    const view = T.view(table, table.seats[me].owner);
    const whole = S.build(view, me);
    assert.deepEqual(S.build(view, me, view.seq), whole);
    assert.deepEqual(S.build(view, me, view.seq + 50), whole, 'asking for more than there is gives all there is');
    assert.deepEqual(S.build(view, me, null), whole);
    assert.deepEqual(S.build(view, me, undefined), whole);
    const rng = A.mulberry32(me);
    for (let k = view.from + 1; k <= view.seq; k++) {
      const G = S.build(view, me, k);
      assert.equal(G.seen, k);
      const lastEvent = view.events[k - 1 - view.from];
      // A deal just replayed is an open auction, and a full trick is already taken.
      if (lastEvent.e === 'deal') assert.deepEqual([G.phase, G.handNo], ['bid', lastEvent.n]);
      assert.ok(G.trick.length < 4);
      assert.deepEqual(sorted(everyCard(G)), DECK);
      // One more event from there is the same as stopping one later.
      if (k < view.seq) {
        follow(G, view.events[k - view.from], rng);
        assert.deepEqual(settled(G), S.build(view, me, k + 1));
      }
    }
  }
});

/* ---------- When the events cannot be right ---------- */

test('events that do not fit the table are refused out loud, and a rebuild puts things right', () => {
  const sim = simOf(started('HABC', 551), 551);
  const table = playUntil(sim, t => t.game.phase === 'play' && t.game.tricks.length >= 3 && t.game.trick.length === 1 && t.game.turn !== 0);
  const view = T.view(table, HOST);
  const g = table.game;
  const fresh = () => S.build(view, 0);
  const next = view.seq;
  const turn = g.turn;
  assert.notEqual(turn, 0);
  const throws = (ev, G = fresh()) => assert.throws(() => S.apply(G, ev), Error, JSON.stringify(ev));

  // Out of order: an event already seen, or one from further on.
  throws(view.events[view.events.length - 1]);
  throws({ i: next + 1, e: 'play', p: turn, c: g.hands[turn][0] });
  throws(undefined);
  throws(null);
  throws({ i: next, e: 'dance', p: turn });
  // A card that someone else cannot be holding: it is in my hand, on the table, or already taken.
  throws({ i: next, e: 'play', p: turn, c: g.hands[0][0] });
  throws({ i: next, e: 'play', p: turn, c: g.trick[0].c });
  throws({ i: next, e: 'play', p: turn, c: g.tricks[0].plays[2].c });
  // The wrong seat, or the wrong moment.
  throws({ i: next, e: 'play', p: (turn + 1) % 4, c: g.hands[(turn + 1) % 4][0] });
  throws({ i: next, e: 'bid', p: turn, a: 100 });
  throws({ i: next, e: 'nest', p: turn });
  throws({ i: next, e: 'trump', p: turn, t: 1 });
  throws({ i: next, e: 'score', entry: {}, buried: [1, 2, 3, 4, 5], over: null });
  // My own seat playing a card I do not hold, or one the rules do not allow.
  const mine = S.build(T.view(table, table.seats[turn].owner), turn);
  throws({ i: next, e: 'play', p: turn, c: DECK.find(c => !mine.hands[0].includes(c)) }, mine);
  const revoke = mine.hands[0].find(c => !E.legalPlays(mine, 0).includes(c));
  if (revoke != null) throws({ i: next, e: 'play', p: turn, c: revoke }, S.build(T.view(table, table.seats[turn].owner), turn));

  // The real next event still goes on a fresh picture.
  const card = E.legalPlays(g, turn)[0];
  const G = fresh();
  assert.doesNotThrow(() => S.apply(G, { i: next, e: 'play', p: turn, c: card }));
  assert.deepEqual(G.trick[G.trick.length - 1], { p: S.rot(turn, 0), c: card });

  // A nest that holds a card this player is already looking at.
  const auction = simOf(started('HABC', 552), 552);
  const mineToTake = { bid: (G, opt, p) => (p === 0 ? (G.highBidder < 0 || !opt.canPass ? opt.min : null) : opt.canPass ? null : opt.min) };
  const won = playUntil(auction, phaseIs('nest'), mineToTake);
  assert.equal(won.game.bidder, 0);
  const wonView = T.view(won, HOST);
  const nestEvent = wonView.events[wonView.events.length - 1];
  assert.equal(nestEvent.e, 'nest');
  const held = S.build(wonView, 0, nestEvent.i).hands[0];
  throws(Object.assign({}, nestEvent, { cards: nestEvent.cards.slice(0, 4).concat([held[0]]) }), S.build(wonView, 0, nestEvent.i));
  throws(Object.assign({}, nestEvent, { p: 1 }), S.build(wonView, 0, nestEvent.i));
  // Someone else names a trump that is not a color.
  const theirs = T.view(won, DEVICES.A);
  for (const t of [undefined, null, -1, 4, 1.5, '2', NaN]) throws({ i: theirs.seq, e: 'trump', p: 0, t }, S.build(theirs, 1));
  assert.doesNotThrow(() => S.apply(S.build(theirs, 1), { i: theirs.seq, e: 'trump', p: 0, t: 2 }));
  assert.doesNotThrow(() => S.apply(S.build(wonView, 0, nestEvent.i), nestEvent));
  // I buried five cards myself: nobody else can play one of them.
  step(auction, mineToTake);
  const mid = playUntil(auction, t => t.game.phase === 'play' && t.game.turn > 1, mineToTake);
  const midView = T.view(mid, HOST);
  throws({ i: midView.seq, e: 'play', p: mid.game.turn, c: mid.game.buried[0] }, S.build(midView, 0));
  /* To the player in seat 1 those five are face down, so in their picture
     one of them may well stand where a card still in play really is. When
     that card is played it simply changes places with one in the right hand. */
  const other = S.build(T.view(mid, DEVICES.A), 1);
  const cardOut = E.legalPlays(mid.game, mid.game.turn)[0];
  if (!other.buried.includes(cardOut)) exchange(other, cardOut, other.buried[0]);
  assert.ok(other.buried.includes(cardOut));
  const from = other.hands[S.rot(mid.game.turn, 1)].slice();
  const swapped = S.apply(other, { i: midView.seq, e: 'play', p: mid.game.turn, c: cardOut }).swaps;
  assert.equal(swapped.length, 1);
  assert.equal(swapped[0][0], cardOut);
  assert.ok(from.includes(swapped[0][1]));
  assert.deepEqual(sorted(everyCard(other)), DECK);
  assert.equal(other.buried.includes(cardOut), false);

  // At the score, five buried cards that are not the five left over cannot be right.
  const end = playUntil(sim, handOver);
  const endView = T.view(end, HOST);
  const score = endView.events[endView.events.length - 1];
  const atScore = S.build(endView, 0, score.i);
  assert.equal(atScore.tricks.length, 13);
  const wrong = Object.assign({}, score, { buried: score.buried.slice(0, 4).concat([atScore.tricks[0].plays[0].c]) });
  assert.throws(() => S.apply(S.build(endView, 0, score.i), wrong), Error);
  assert.doesNotThrow(() => S.apply(atScore, score));
  faithful(atScore, end.game, 0, true);
});

test('an event that cannot be what it says stops the picture: seats, cards and numbers that are none', () => {
  /* Each of these was once taken without a word. Seat 5 was turned into seat
     1, a bid of '50' left a string in the state, a hand of twelve cards left
     56 cards in the picture, a nest of four left a hand one card out. */
  const sim = simOf(started('HABC', 601), 601);
  const hand = playUntil(sim, handOver);
  assert.equal(hand.game.phase, 'scored');
  const table = clone(hand);
  T.act(table, HOST, { kind: 'deal', handNo: 1 }, T0, A.mulberry32(602));
  const bidder = hand.game.bidder;
  const other = (bidder + 1) % 4;
  const of = kind => table.events.findIndex(ev => ev.e === kind);
  /* Every way of looking: from the bidder's own seat, from another player's,
     and from a seat the phone does not hold. The event is tried on a fresh
     picture of the moment before it; the real one must still go on. */
  const lookers = [[table.seats[bidder].owner, bidder], [table.seats[other].owner, other], [table.seats[other].owner, bidder]];
  let tried = 0;
  const refusedBy = (k, bad, who) => {
    for (const [device, me] of who || lookers) {
      const view = T.view(table, device);
      const ev = view.events[k];
      const wrong = typeof bad === 'function' ? bad(ev, view, me) : Object.assign({}, ev, bad);
      if (wrong === null) continue;
      assert.throws(() => S.apply(S.build(view, me, ev.i), wrong), Error, `${ev.e} with ${JSON.stringify(bad)} seen from seat ${me}`);
      assert.doesNotThrow(() => S.apply(S.build(view, me, ev.i), ev));
      tried += 1;
    }
  };
  const own = [lookers[0]];
  const mine = (ev, view, me) => view.seats[me].mine;
  const notASeat = ev => [ev.p + 4, ev.p - 4, String(ev.p), ev.p + 0.5, null, undefined];
  const notACard = c => [57, -1, String(c), c + 0.5, null, undefined, [c]];

  // The deal: thirteen different cards for a seat that is mine, a dealer, the next hand's number.
  const dealt = (ev, me, cards) => Object.assign({}, ev, { hands: Object.assign({}, ev.hands, { [me]: cards }) });
  const spoiled = [h => h.slice(0, 12), h => h.concat([DECK.find(c => !h.includes(c))]), h => h.slice(0, 12).concat([h[0]]), h => []];
  for (const spoil of spoiled) refusedBy(0, (ev, view, me) => (mine(ev, view, me) ? dealt(ev, me, spoil(ev.hands[me])) : null));
  for (const c of notACard(0)) refusedBy(0, (ev, view, me) => (mine(ev, view, me) ? dealt(ev, me, ev.hands[me].slice(0, 12).concat([c])) : null));
  for (const dealer of [4, -1, '1', 1.5, null, undefined]) refusedBy(0, { dealer });
  for (const n of [0, -1, 1.5, '1', null, undefined]) refusedBy(0, { n });
  // The second deal follows hand 1 and nothing else; and no deal comes in the middle of a hand.
  const second = of('score') + 1;
  assert.equal(table.events[second].e, 'deal');
  for (const n of [1, 3, 7]) refusedBy(second, { n });
  for (const kind of ['bid', 'nest', 'trump', 'play']) {
    const at = kind === 'play' ? of('play') + 5 : of(kind);
    refusedBy(at, ev => ({ i: ev.i, e: 'deal', n: 2, dealer: 0, hands: {} }));
  }
  refusedBy(of('score'), ev => ({ i: ev.i, e: 'deal', n: 2, dealer: 0, hands: {} }));

  // Things one seat does: the seat is one of the four, as a number.
  for (const kind of ['bid', 'nest', 'trump', 'play']) {
    for (const p of notASeat(table.events[of(kind)])) refusedBy(of(kind), { p });
  }
  // A bid is a whole number or a pass.
  const firstBid = table.events.findIndex(ev => ev.e === 'bid' && ev.a !== null);
  for (const a of ['50', 52.5, undefined, NaN, {}, [50], true]) refusedBy(firstBid, { a });
  // The nest and the buried cards, for the one who is shown them: five different cards.
  refusedBy(of('nest'), ev => Object.assign({}, ev, { cards: ev.cards.slice(0, 4) }), own);
  refusedBy(of('nest'), ev => Object.assign({}, ev, { cards: ev.cards.slice(0, 4).concat([ev.cards[0]]) }), own);
  refusedBy(of('nest'), (ev, view) => Object.assign({}, ev, { cards: ev.cards.concat([DECK.find(c => !ev.cards.includes(c) && !view.events[0].hands[bidder].includes(c))]) }), own);
  for (const c of notACard(0)) refusedBy(of('nest'), ev => Object.assign({}, ev, { cards: ev.cards.slice(0, 4).concat([c]) }), own);
  refusedBy(of('trump'), ev => Object.assign({}, ev, { buried: ev.buried.slice(0, 4) }), own);
  refusedBy(of('trump'), ev => Object.assign({}, ev, { buried: ev.buried.slice(0, 4).concat([ev.buried[0]]) }), own);
  refusedBy(of('trump'), ev => Object.assign({}, ev, { buried: 'five' }), own);
  // Trump is one of the four colors, as a number, for the bidder as for everyone else.
  for (const t of [4, -1, 1.5, null, undefined, NaN]) refusedBy(of('trump'), { t });
  refusedBy(of('trump'), ev => Object.assign({}, ev, { t: String(ev.t) }));
  // A card played is a card.
  for (const k of [of('play'), of('play') + 1, of('play') + 6]) {
    for (const c of notACard(table.events[k].c)) refusedBy(k, { c });
  }
  // The score is this hand's, with its five buried cards.
  const line = table.events[of('score')].entry;
  for (const entry of [null, undefined, {}, Object.assign({}, line, { n: 2 }), Object.assign({}, line, { totals: null }), Object.assign({}, line, { delta: [1] })]) refusedBy(of('score'), { entry });
  for (const buried of [null, undefined, 'five', line.n]) refusedBy(of('score'), { buried });
  refusedBy(of('score'), ev => Object.assign({}, ev, { buried: ev.buried.slice(0, 4) }));
  refusedBy(of('score'), ev => Object.assign({}, ev, { buried: ev.buried.slice(0, 4).concat([ev.buried[0]]) }));
  refusedBy(of('score'), ev => Object.assign({}, ev, { buried: ev.buried.map(String) }));
  assert.ok(tried > 250, String(tried));
});

test('the file keeps to the page\'s rules for scripts under play/', () => {
  const source = require('node:fs').readFileSync(require.resolve('../play/shadow.js'), 'utf8');
  assert.doesNotMatch(source, /hover/i);
  assert.doesNotMatch(source, / title="/);
  assert.doesNotMatch(source, /savedGames/);
  assert.doesNotMatch(source, /'(?:localOnly:|custom|rook)/);
  assert.doesNotMatch(source, /\?\.|\?\?|\.at\(|structuredClone|Date\.now|new Date|localStorage|fetch\(|setTimeout|Math\.random/);
});

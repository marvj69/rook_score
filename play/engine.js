/* Rules of the game. Pure functions over one plain-JSON state object, so a
   hand can be saved, restored and replayed from any point.

   Cards are integers. 0..55 are the four colors (suit * 14 + rank - 1, rank
   1..14) and 56 is the Bird, which has no color until trump is named. */
(function (root) {
  'use strict';

  const BIRD = 56;
  const SUITS = ['red', 'yellow', 'green', 'black'];
  const SUIT_LABEL = ['Red', 'Yellow', 'Green', 'Black'];
  const PTS_BY_RANK = [20, 15, 0, 0, 0, 5, 0, 0, 0, 0, 10, 0, 0, 0, 10]; // index 0 is the Bird
  const TOTAL_POINTS = 180;
  const MIN_BID = 5;
  const MAX_BID = 180;
  const HAND_SIZE = 13;
  const NEST_SIZE = 5;

  const suitOf = c => (c === BIRD ? -1 : (c / 14) | 0);
  const rankOf = c => (c === BIRD ? 0 : (c % 14) + 1);
  const pointsOf = c => PTS_BY_RANK[rankOf(c)];
  const effSuit = (c, trump) => (c === BIRD ? trump : (c / 14) | 0);
  const cardId = (suit, rank) => suit * 14 + rank - 1;
  const teamOf = p => p & 1;
  const sumPoints = cards => cards.reduce((n, c) => n + pointsOf(c), 0);

  function newGame(opts) {
    const o = opts || {};
    return {
      v: 1,
      target: o.target || 500,
      scores: [0, 0],
      handNo: 0,
      dealer: o.dealer != null ? o.dealer : -1,
      log: [],
      phase: 'idle', // idle | deal | bid | nest | play | score | scored | over
      winner: -1,
      how: '', // once over: bid | set | spread (see gameOutcome)
      mustWinByBid: !!o.mustWinByBid,
      hands: [[], [], [], []],
      nest: [],
      nestOrig: [],
      bidTurn: -1,
      high: 0,
      highBidder: -1,
      passed: [false, false, false, false],
      said: [null, null, null, null],
      mustBid: false,
      bidder: -1,
      bid: 0,
      trump: -1,
      nestTaken: false,
      buried: [],
      buriedPts: 0,
      leader: -1,
      turn: -1,
      trick: [],
      tricks: [],
      taken: [0, 0],
      voids: [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]],
    };
  }

  function shuffled(rng) {
    const deck = [];
    for (let c = 0; c <= BIRD; c++) deck.push(c);
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = deck[i];
      deck[i] = deck[j];
      deck[j] = t;
    }
    return deck;
  }

  /* Deal a new hand. The deal passes clockwise each hand; the very first
     dealer is drawn at random unless one was given. */
  function startHand(G, rng) {
    rng = rng || Math.random;
    G.dealer = G.handNo === 0 && G.dealer < 0 ? Math.floor(rng() * 4) : G.handNo === 0 ? G.dealer : (G.dealer + 1) % 4;
    G.handNo += 1;
    const deck = shuffled(rng);
    G.hands = [0, 1, 2, 3].map(p => deck.slice(p * HAND_SIZE, (p + 1) * HAND_SIZE));
    G.nest = deck.slice(4 * HAND_SIZE);
    G.nestOrig = G.nest.slice();
    G.bidTurn = (G.dealer + 1) % 4;
    G.high = 0;
    G.highBidder = -1;
    G.passed = [false, false, false, false];
    G.said = [null, null, null, null];
    G.mustBid = false;
    G.bidder = -1;
    G.bid = 0;
    G.trump = -1;
    G.nestTaken = false;
    G.buried = [];
    G.buriedPts = 0;
    G.leader = -1;
    G.turn = -1;
    G.trick = [];
    G.tricks = [];
    G.taken = [0, 0];
    G.voids = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
    G.phase = 'deal';
    return G;
  }

  /* ---------- Phase 1: the auction ---------- */

  function bidOptions(G) {
    const min = Math.max(MIN_BID, G.high + 5);
    return { min, max: MAX_BID, canBid: min <= MAX_BID, canPass: !G.mustBid };
  }

  /* amount == null is a pass. Returns true once the auction is settled. */
  function applyBid(G, p, amount) {
    if (G.phase !== 'bid') throw new Error('The auction is not open');
    if (p !== G.bidTurn) throw new Error('It is not player ' + p + "'s turn to bid");
    const o = bidOptions(G);
    if (amount == null) {
      if (!o.canPass) throw new Error('The last player in must name a bid');
      G.passed[p] = true;
      G.said[p] = 'pass';
    } else {
      if (!o.canBid || amount < o.min || amount > o.max || amount % 5 !== 0) throw new Error('Not a legal bid: ' + amount);
      G.high = amount;
      G.highBidder = p;
      G.said[p] = amount;
    }
    const still = [0, 1, 2, 3].filter(q => !G.passed[q]);
    if (still.length === 1) {
      const last = still[0];
      if (G.highBidder === last) {
        G.bidder = last;
        G.bid = G.high;
        G.bidTurn = -1;
        G.mustBid = false;
        G.phase = 'nest';
        return true;
      }
      // Three passes and nobody has bid: the player left in has to take it.
      G.mustBid = true;
      G.bidTurn = last;
      return false;
    }
    let q = p;
    do {
      q = (q + 1) % 4;
    } while (G.passed[q]);
    G.bidTurn = q;
    return false;
  }

  /* ---------- Phase 2: the nest, trump and the discard ---------- */

  function takeNest(G) {
    if (G.phase !== 'nest' || G.nestTaken) throw new Error('The nest is not there to take');
    G.hands[G.bidder] = G.hands[G.bidder].concat(G.nest);
    G.nest = [];
    G.nestTaken = true;
  }

  /* Which cards may be buried. Cards without points go freely. A point card
     goes only when there is nothing else, and then trump goes before any
     point card of another color.
       locked : cards that must be buried
       pool   : cards the player chooses from
       pick   : how many to choose from the pool
       forced : true when point cards have to go */
  function discardPlan(hand, trump) {
    const plain = [];
    const trumpPts = [];
    const sidePts = [];
    for (const c of hand) {
      if (pointsOf(c) === 0) plain.push(c);
      else if (effSuit(c, trump) === trump) trumpPts.push(c);
      else sidePts.push(c);
    }
    if (plain.length >= NEST_SIZE) return { locked: [], pool: plain, pick: NEST_SIZE, forced: false };
    const need = NEST_SIZE - plain.length;
    if (trumpPts.length >= need) return { locked: plain, pool: trumpPts, pick: need, forced: true };
    return { locked: plain.concat(trumpPts), pool: sidePts, pick: need - trumpPts.length, forced: true };
  }

  function discardLegal(hand, trump, set) {
    if (set.length !== NEST_SIZE || new Set(set).size !== NEST_SIZE) return false;
    if (!set.every(c => hand.includes(c))) return false;
    const plan = discardPlan(hand, trump);
    return plan.locked.every(c => set.includes(c)) && set.every(c => plan.locked.includes(c) || plan.pool.includes(c));
  }

  function applyNest(G, trump, discards) {
    if (G.phase !== 'nest' || !G.nestTaken) throw new Error('Take the nest first');
    if (!(trump >= 0 && trump <= 3)) throw new Error('Trump must be one of the four colors');
    const hand = G.hands[G.bidder];
    if (!discardLegal(hand, trump, discards)) throw new Error('Those five cards cannot be buried');
    G.trump = trump;
    G.hands[G.bidder] = hand.filter(c => !discards.includes(c));
    G.buried = discards.slice();
    G.buriedPts = sumPoints(discards);
    G.leader = G.bidder;
    G.turn = G.bidder;
    G.trick = [];
    G.phase = 'play';
  }

  /* ---------- Phase 3: tricks ---------- */

  function leadSuit(G) {
    return G.trick.length ? effSuit(G.trick[0].c, G.trump) : -1;
  }

  function legalPlays(G, p) {
    const hand = G.hands[p];
    if (G.trick.length === 0) return hand.slice();
    const lead = leadSuit(G);
    const follow = hand.filter(c => effSuit(c, G.trump) === lead);
    return follow.length ? follow : hand.slice();
  }

  /* Does card a beat the card b that is currently winning the trick? */
  function beats(a, b, trump) {
    const sa = effSuit(a, trump);
    const sb = effSuit(b, trump);
    if (sa === sb) return rankOf(a) > rankOf(b);
    return sa === trump;
  }

  function trickWinner(plays, trump) {
    let best = plays[0];
    for (let i = 1; i < plays.length; i++) if (beats(plays[i].c, best.c, trump)) best = plays[i];
    return best.p;
  }

  function applyPlay(G, p, c) {
    if (G.phase !== 'play') throw new Error('No trick is being played');
    if (p !== G.turn) throw new Error('It is not player ' + p + "'s turn");
    if (!legalPlays(G, p).includes(c)) throw new Error('Card ' + c + ' cannot be played here');
    if (G.trick.length) {
      const lead = leadSuit(G);
      if (effSuit(c, G.trump) !== lead) G.voids[p][lead] = 1;
    }
    G.hands[p] = G.hands[p].filter(x => x !== c);
    G.trick.push({ p, c });
    G.turn = G.trick.length === 4 ? -1 : (p + 1) % 4;
  }

  function resolveTrick(G) {
    if (G.trick.length !== 4) throw new Error('The trick is not complete');
    const winner = trickWinner(G.trick, G.trump);
    const pts = G.trick.reduce((n, t) => n + pointsOf(t.c), 0);
    G.taken[teamOf(winner)] += pts;
    G.tricks.push({ leader: G.leader, plays: G.trick, winner, pts });
    G.trick = [];
    G.leader = winner;
    G.turn = winner;
    if (G.tricks.length === HAND_SIZE) {
      G.phase = 'score';
      G.turn = -1;
    }
    return { winner, pts };
  }

  /* ---------- Phase 4: scoring ---------- */

  function scoreHand(G) {
    if (G.phase !== 'score') throw new Error('The hand is not finished');
    const bt = teamOf(G.bidder);
    const dt = 1 - bt;
    const raw = [0, 0];
    raw[bt] = G.taken[bt];
    raw[dt] = G.taken[dt] + G.buriedPts; // points forced into the nest go to the defenders
    const made = raw[bt] >= G.bid;
    const delta = [0, 0];
    delta[bt] = made ? raw[bt] : -G.bid;
    delta[dt] = raw[dt];
    G.scores[0] += delta[0];
    G.scores[1] += delta[1];
    const entry = {
      n: G.handNo,
      dealer: G.dealer,
      bidder: G.bidder,
      bid: G.bid,
      trump: G.trump,
      taken: G.taken.slice(),
      buriedPts: G.buriedPts,
      raw,
      made,
      delta,
      totals: G.scores.slice(),
    };
    G.log.push(entry);
    const out = gameOutcome(G, entry);
    if (out) {
      G.winner = out.winner;
      G.how = out.how;
      G.phase = 'over';
    } else {
      G.phase = 'scored';
    }
    return entry;
  }

  /* Whether the hand just scored ends the game. These are the score keeper's
     rules (computeGameOutcomeFromRounds in js/modules/11-rendering.js), so a
     game played here ends exactly where the same scores would end one kept by
     hand there. A lead of 1,000 ends it. Otherwise only the bidding team's
     hand counts: it goes out by making its bid with the target reached, and
     it hands the game over by going set while the other team has the target.
     That last rule is off when the keeper's "must win by making bid" is on.
     The team that goes out wins even if the other team has more points. */
  const SPREAD_TO_WIN = 1000;
  function gameOutcome(G, entry) {
    const totals = entry.totals;
    if (Math.abs(totals[0] - totals[1]) >= SPREAD_TO_WIN) return { winner: totals[0] > totals[1] ? 0 : 1, how: 'spread' };
    const bt = teamOf(entry.bidder);
    const dt = 1 - bt;
    if (entry.made && totals[bt] >= G.target) return { winner: bt, how: 'bid' };
    if (!entry.made && totals[dt] >= G.target && !G.mustWinByBid) return { winner: dt, how: 'set' };
    return null;
  }

  /* ---------- Display helpers ---------- */

  const SORT_SUITS = [0, 3, 1, 2]; // red, black, yellow, green

  function suitOrder(trump) {
    const order = [];
    if (trump >= 0) order.push(trump);
    for (const s of SORT_SUITS) if (s !== trump) order.push(s);
    return order;
  }

  /* Trump first once it is named, high cards on the left. The Bird sits at
     the bottom of trump, or off on its own before trump exists. */
  function sortHand(hand, trump) {
    const order = suitOrder(trump);
    const key = c => {
      if (c === BIRD) return trump >= 0 ? 99 : -1;
      return order.indexOf(suitOf(c)) * 100 + (14 - rankOf(c));
    };
    return hand.slice().sort((a, b) => key(a) - key(b));
  }

  const api = {
    BIRD, SUITS, SUIT_LABEL, PTS_BY_RANK, TOTAL_POINTS, MIN_BID, MAX_BID, HAND_SIZE, NEST_SIZE,
    suitOf, rankOf, pointsOf, effSuit, cardId, teamOf, sumPoints,
    newGame, startHand, bidOptions, applyBid, takeNest, discardPlan, discardLegal, applyNest,
    leadSuit, legalPlays, beats, trickWinner, applyPlay, resolveTrick, scoreHand, gameOutcome, sortHand, suitOrder,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Engine = api;
})(typeof self !== 'undefined' ? self : this);

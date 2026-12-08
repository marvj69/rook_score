/* The table as one player sees it.

   The animated table draws an engine state in which seat 0 is the person
   looking at the screen and team 0 is their team. With friends, the real
   state stays with the authority and a device is sent a view: a list of
   events, with only its own cards in them. This file turns that view, and
   the seat being looked from, into the state the table draws.

   Cards this player cannot know are placeholders. The other three hands, the
   nest and someone else's buried cards hold the right NUMBER of cards, filled
   with the ids not known to be anywhere else, so all 57 ids are always
   somewhere exactly once. When a card is turned face up it may be sitting in
   the wrong pile; it then changes places with a placeholder in the right one,
   and the caller is told so it can exchange the two face-down cards on screen
   before anything is seen to move. */
(function (root) {
  'use strict';

  const E = typeof module !== 'undefined' && module.exports ? require('./engine.js') : root.Engine;

  const DECK = 57;

  // A seat as counted from the player looking. "Nobody" (-1) stays nobody.
  const rot = (seat, me) => (seat < 0 ? -1 : (seat - me + 4) % 4);
  const unrot = (pos, me) => (pos < 0 ? -1 : (pos + me) % 4);
  // The same for a team, and for a pair of numbers kept per team.
  const side = (team, me) => (team < 0 ? -1 : me & 1 ? 1 - team : team);
  const pair = (a, me) => (me & 1 ? [a[1], a[0]] : [a[0], a[1]]);

  function rotEntry(entry, me) {
    return Object.assign({}, entry, {
      dealer: rot(entry.dealer, me),
      bidder: rot(entry.bidder, me),
      taken: pair(entry.taken, me),
      raw: pair(entry.raw, me),
      delta: pair(entry.delta, me),
      totals: pair(entry.totals, me),
    });
  }

  const corrupt = why => { throw new Error('The events do not fit the table: ' + why); };

  /* The events come from the authority, which has checked every move. What is
     checked again here is only that an event can be what it says it is, so
     that a stream gone wrong stops the picture instead of quietly bending it. */
  const isSeat = p => p === 0 || p === 1 || p === 2 || p === 3;
  const isColor = isSeat; // four of each
  const isCard = c => Number.isInteger(c) && c >= 0 && c < DECK;
  const areCards = (list, n) => Array.isArray(list) && list.length === n && list.every(isCard) && new Set(list).size === n;

  /* Exchange two face-down cards wherever they sit. Cards this player can see
     are never passed in, so their piles are untouched. */
  function swap(G, a, b, swaps) {
    const piles = [G.hands[0], G.hands[1], G.hands[2], G.hands[3], G.nest, G.nestOrig, G.buried];
    for (const pile of piles) {
      for (let k = 0; k < pile.length; k++) {
        if (pile[k] === a) pile[k] = b;
        else if (pile[k] === b) pile[k] = a;
      }
    }
    if (swaps) swaps.push([a, b]);
  }

  /* Is this card one of the face-down ones? The player's own hand is face up
     to them, and so are the cards they buried themselves. */
  function faceDown(G, c) {
    const piles = [G.hands[1], G.hands[2], G.hands[3], G.nest];
    if (!G.own) piles.push(G.hands[0]);
    if (!(G.own && G.bidder === 0)) piles.push(G.buried);
    return piles.some(pile => pile.indexOf(c) >= 0);
  }

  /* The nest turned face up in the middle, before the bidder picks it up. The
     five real cards are put where the nest lies, so they are seen to come
     from it. A nest already turned up is left as it is. */
  function lay(G, cards, swaps) {
    if (G.phase !== 'nest' || G.nestTaken) corrupt('there is no nest lying in the middle');
    if (!areCards(cards, E.NEST_SIZE)) corrupt('that is not a nest of five cards');
    for (const c of cards) if (!faceDown(G, c)) corrupt('nest card ' + c + ' is already in view');
    cards.forEach((c, k) => {
      if (G.nest[k] !== c) swap(G, c, G.nest[k], swaps);
    });
    G.nestOrig = cards.slice();
  }

  function deal(G, ev) {
    const me = G.me;
    // A hand is dealt at an empty table, after the score of the hand before, or to start a rematch.
    if (G.phase !== 'idle' && G.phase !== 'scored' && G.phase !== 'over') corrupt('a deal in the middle of a hand');
    if (!Number.isInteger(ev.n) || ev.n < 1 || (G.phase === 'scored' && ev.n !== G.handNo + 1) || (G.phase === 'over' && ev.n !== 1)) corrupt('hand ' + ev.n + ' is not the next hand');
    if (!isSeat(ev.dealer)) corrupt('the dealer is not a seat');
    const mine = ev.hands ? ev.hands[me] : null;
    if (mine != null && !areCards(mine, E.HAND_SIZE)) corrupt('that is not a hand of thirteen cards');
    /* The sheet so far comes with the state: the hand before this one put its
       line there. Lines from this hand on can only be left over from an
       earlier game at the same table, so a rematch starts clean. */
    G.log = G.log.filter(en => en.n < ev.n);
    G.scores = G.log.length ? G.log[G.log.length - 1].totals.slice() : [0, 0];
    G.winner = -1;
    G.how = '';
    E.startHand(G, () => 0);
    G.handNo = ev.n;
    G.dealer = rot(ev.dealer, me);
    G.bidTurn = (G.dealer + 1) % 4;
    G.own = mine != null;
    const rest = [];
    for (let c = 0; c < DECK; c++) if (!G.own || mine.indexOf(c) < 0) rest.push(c);
    let at = 0;
    const take = n => rest.slice(at, (at += n));
    const first = G.own ? mine.slice() : take(E.HAND_SIZE);
    G.hands = [first, take(E.HAND_SIZE), take(E.HAND_SIZE), take(E.HAND_SIZE)];
    G.nest = take(E.NEST_SIZE);
    G.nestOrig = G.nest.slice();
  }

  function score(G, ev) {
    if (G.phase !== 'score') corrupt('the hand is not finished');
    const en = ev.entry;
    const pairs = en && [en.taken, en.raw, en.delta, en.totals];
    if (!en || en.n !== G.handNo || !pairs.every(a => Array.isArray(a) && a.length === 2)) corrupt('that is not the score of this hand');
    // Every other card has been played, so the five left face down are these five.
    const sorted = list => list.slice().sort((a, b) => a - b).join(',');
    if (!areCards(ev.buried, E.NEST_SIZE) || sorted(ev.buried) !== sorted(G.buried)) corrupt('the buried cards do not add up');
    G.buried = ev.buried.slice();
    G.buriedPts = E.sumPoints(G.buried);
    const entry = rotEntry(en, G.me);
    G.log.push(entry);
    G.scores = entry.totals.slice();
    if (ev.over) {
      G.winner = side(ev.over.winner, G.me);
      G.how = ev.over.how;
      G.phase = 'over';
    } else {
      G.phase = 'scored';
    }
  }

  function step(G, ev, swaps) {
    const me = G.me;
    // A full trick still lying there is taken before anything else happens.
    if (G.trick.length === 4) E.resolveTrick(G);

    if (ev.e === 'deal') return deal(G, ev);
    if (ev.e === 'score') return score(G, ev);
    if (ev.e !== 'bid' && ev.e !== 'nest' && ev.e !== 'trump' && ev.e !== 'play') corrupt('unknown event ' + ev.e);
    // The rest is something one seat did. A number that is no seat must not be turned into one.
    if (!isSeat(ev.p)) corrupt('seat ' + ev.p + ' is not a seat');
    const p = rot(ev.p, me);

    if (ev.e === 'bid') {
      if (!(ev.a === null || Number.isInteger(ev.a))) corrupt('a bid is a number or a pass');
      // The table may still be showing the deal when the first bid arrives.
      if (G.phase === 'deal') G.phase = 'bid';
      E.applyBid(G, p, ev.a);
    } else if (ev.e === 'nest') {
      if (G.phase !== 'nest' || G.nestTaken || p !== G.bidder) corrupt('nobody is due the nest');
      if (ev.cards != null) {
        // Everyone is shown the nest, so the five real cards are where it lies when it is picked up.
        lay(G, ev.cards, swaps);
        E.takeNest(G);
        G.nestOrig = ev.cards.slice();
      } else {
        // A table from before the nest was shown to everyone sends it only to the bidder.
        if (p === 0) G.own = false;
        E.takeNest(G);
      }
    } else if (ev.e === 'trump') {
      if (G.phase !== 'nest' || !G.nestTaken || p !== G.bidder) corrupt('nobody is due to name trump');
      if (!isColor(ev.t)) corrupt('trump is not a color');
      if (p === 0 && G.own && ev.buried != null) {
        if (!areCards(ev.buried, E.NEST_SIZE)) corrupt('those are not five buried cards');
        E.applyNest(G, ev.t, ev.buried);
      } else {
        if (p === 0) G.own = false;
        /* What applyNest does, with five face-down cards. Which five nobody
           can know, so they are taken from here and there in the hand: the
           five that just came from the nest going straight back would look
           like something was known. Their points are learned at the score. */
        const hand = G.hands[p];
        if (hand.length <= E.NEST_SIZE) corrupt('there are not five cards to bury');
        const gone = hand.map(() => false);
        // Strides of seven visit all eighteen places; any other size of hand is walked one by one.
        const stride = hand.length % 7 ? 7 : 1;
        let k = (ev.i * 5 + ev.t * 3) % hand.length;
        G.buried = [];
        while (G.buried.length < E.NEST_SIZE) {
          if (!gone[k]) {
            gone[k] = true;
            G.buried.push(hand[k]);
          }
          k = (k + stride) % hand.length;
        }
        G.trump = ev.t;
        G.hands[p] = hand.filter((c, at) => !gone[at]);
        G.buriedPts = 0;
        G.leader = p;
        G.turn = p;
        G.trick = [];
        G.phase = 'play';
      }
    } else {
      const c = ev.c;
      if (G.phase !== 'play' || p !== G.turn) corrupt('it is not seat ' + ev.p + ' to play');
      if (p === 0 && G.own) {
        E.applyPlay(G, 0, c);
      } else {
        if (G.hands[p].indexOf(c) < 0) {
          if (!faceDown(G, c)) corrupt('card ' + c + ' has been seen somewhere else');
          if (!G.hands[p].length) corrupt('seat ' + ev.p + ' has no cards left');
          // It comes out of the hand at no particular place, as a card does from a hand held up to the chest.
          swap(G, c, G.hands[p][(c + ev.i) % G.hands[p].length], swaps);
        }
        // What applyPlay does, without asking whether the card may be played: the authority already did.
        if (G.trick.length) {
          const lead = E.leadSuit(G);
          if (E.effSuit(c, G.trump) !== lead) G.voids[p][lead] = 1;
        }
        G.hands[p] = G.hands[p].filter(x => x !== c);
        G.trick.push({ p, c });
        G.turn = G.trick.length === 4 ? -1 : (p + 1) % 4;
      }
    }
  }

  /* Apply ONE event in place. A finished trick is left lying so the table can
     show it; call resolve() when it has. The deal leaves phase 'deal' for the
     same reason. Returns the face-down exchanges it made, to be made on
     screen in the same order before the event is shown.

     An event that does not fit throws, and may leave G part-changed: the
     caller then throws G away and builds a new one from the latest view. */
  function apply(G, ev) {
    if (!ev || ev.i !== G.seen) corrupt('event ' + (ev ? ev.i : 'none') + ' does not follow ' + (G.seen - 1));
    const swaps = [];
    step(G, ev, swaps);
    G.seen = ev.i + 1;
    return { swaps };
  }

  function resolve(G) {
    return G.trick.length === 4 ? E.resolveTrick(G) : null;
  }

  /* The state after every event numbered below `upto` (all of them when it is
     left out), replayed from the deal of the hand that event belongs to. */
  function build(view, me, upto) {
    me = me === 1 || me === 2 || me === 3 ? me : 0;
    const events = view.events || [];
    const rules = view.rules || {};
    const end = upto == null ? view.seq : Math.min(upto, view.seq);
    let from = -1;
    for (let k = events.length - 1; k >= 0 && from < 0; k--) if (events[k].e === 'deal' && events[k].i < end) from = k;

    const G = E.newGame({ target: rules.target, mustWinByBid: rules.mustWinByBid });
    G.me = me;
    G.own = false;
    // The sheet as it stood before the first hand that will be replayed from here on.
    const next = from >= 0 ? events[from] : events.filter(ev => ev.e === 'deal')[0];
    G.log = (view.log || []).filter(en => !next || en.n < next.n).map(en => rotEntry(en, me));
    G.scores = G.log.length ? G.log[G.log.length - 1].totals.slice() : [0, 0];

    if (from < 0) {
      // Nothing to replay: the lobby, a table seen from outside, or a point too far back to recover.
      if (next) {
        G.handNo = next.n - 1;
        G.dealer = G.handNo > 0 ? rot((next.dealer + 3) % 4, me) : -1;
      } else {
        G.handNo = view.handNo || 0;
        G.dealer = rot(view.dealer == null ? -1 : view.dealer, me);
      }
      G.seen = events.length ? Math.max(end, events[0].i) : end;
      return G;
    }
    for (let k = from; k < events.length && events[k].i < end; k++) {
      step(G, events[k], null);
      if (events[k].e === 'deal') G.phase = 'bid';
      if (G.trick.length === 4) E.resolveTrick(G);
    }
    G.seen = end;
    return G;
  }

  // The face-down exchanges that put this nest in the middle, to be made on screen before it is turned up.
  function turnUp(G, cards) {
    const swaps = [];
    lay(G, cards, swaps);
    return { swaps };
  }

  const api = { rot, unrot, rotEntry, build, apply, resolve, turnUp };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Shadow = api;
})(typeof self !== 'undefined' ? self : this);

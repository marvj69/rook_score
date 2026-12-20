/* Computer players.

   A player only ever reasons from what a person at the table could know: its
   own cards, the cards already played, who has shown out of a color, and
   (for the bidder) what it buried. Decisions are made by dealing the unseen
   cards at random many times, playing each deal out with a fast rule-based
   policy, and keeping the choice that scores best on average.

   Inside this file a hand is four 15-bit masks, one per color, bit r set
   when rank r is held. The Bird is rank 0 of the trump color. A single card
   is packed as (suit << 4) | rank. */
(function (root) {
  'use strict';

  const E = typeof module !== 'undefined' && module.exports ? require('./engine.js') : root.Engine;

  const BIRD = 56;
  const PTS = new Uint8Array([20, 15, 0, 0, 0, 5, 0, 0, 0, 0, 10, 0, 0, 0, 10]);
  const POINTM = 1 | 2 | (1 << 5) | (1 << 10) | (1 << 14);
  const NONPT = 0x7fff & ~POINTM;
  const CNT = new Uint8Array(32768);
  for (let m = 1; m < 32768; m++) CNT[m] = CNT[m & (m - 1)] + 1;

  const hiBit = m => 31 - Math.clz32(m);
  const loBit = m => 31 - Math.clz32(m & -m);
  const above = (m, r) => m & ~((2 << r) - 1);
  const now = typeof performance !== 'undefined' && performance.now ? () => performance.now() : () => Date.now();

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const simCard = (c, T) => (c === BIRD ? T << 4 : (((c / 14) | 0) << 4) | ((c % 14) + 1));
  const realCard = sc => ((sc & 15) === 0 ? BIRD : (sc >> 4) * 14 + (sc & 15) - 1);

  /* ---------- Simulation state ---------- */

  function newSim() {
    return {
      T: 0, bidder: 0, bid: 0, pen: 0,
      h: new Uint16Array(16),      // h[p * 4 + suit]
      played: new Uint16Array(4),  // cards everyone has seen
      dead: new Uint16Array(4),    // the bidder's buried cards (known to the bidder only)
      voids: new Uint8Array(16),   // voids[p * 4 + suit]: p has shown out
      leader: 0, tc: 0, win: 0, tp: 0,
      ts: new Uint8Array(4), tr: new Uint8Array(4),
      pts: new Int16Array(2),
      left: 13,
    };
  }

  function copySim(a, b) {
    b.T = a.T; b.bidder = a.bidder; b.bid = a.bid; b.pen = a.pen;
    b.h.set(a.h); b.played.set(a.played); b.dead.set(a.dead); b.voids.set(a.voids);
    b.leader = a.leader; b.tc = a.tc; b.win = a.win; b.tp = a.tp;
    b.ts.set(a.ts); b.tr.set(a.tr);
    b.pts[0] = a.pts[0]; b.pts[1] = a.pts[1];
    b.left = a.left;
  }

  function resetSim(S) {
    S.pen = 0;
    S.h.fill(0); S.played.fill(0); S.dead.fill(0); S.voids.fill(0);
    S.tc = 0; S.win = 0; S.tp = 0;
    S.pts[0] = 0; S.pts[1] = 0;
    S.left = 13;
  }

  function simPlay(S, p, s, r) {
    S.h[(p << 2) + s] &= ~(1 << r);
    S.played[s] |= 1 << r;
    const tc = S.tc;
    if (tc === 0) {
      S.win = 0;
    } else {
      const L = S.ts[0];
      if (s !== L) S.voids[(p << 2) + L] = 1;
      const cs = S.ts[S.win];
      if (s === cs ? r > S.tr[S.win] : s === S.T) S.win = tc;
    }
    S.ts[tc] = s;
    S.tr[tc] = r;
    S.tp += PTS[r];
    if (tc === 3) {
      const w = (S.leader + S.win) & 3;
      S.pts[w & 1] += S.tp;
      S.leader = w;
      S.tc = 0;
      S.tp = 0;
      S.left--;
    } else {
      S.tc = tc + 1;
    }
  }

  /* Cards of a color that player p cannot account for: not played, not in
     p's own hand, and not among p's own buried cards. */
  function outMask(S, p, s) {
    let m = (s === S.T ? 0x7fff : 0x7ffe) & ~S.played[s] & ~S.h[(p << 2) + s];
    if (p === S.bidder) m &= ~S.dead[s];
    return m;
  }

  /* ---------- The rule-based policy ---------- */

  // The least costly card to lose from a set.
  function cheapest(m) {
    const np = m & NONPT;
    if (np) return loBit(np);
    if (m & (1 << 5)) return 5;
    if (m & (1 << 10)) return 10;
    if (m & (1 << 14)) return 14;
    if (m & 2) return 1;
    return 0;
  }

  // Partner has the trick safely and I must follow: hand over points.
  function feedRank(m, out) {
    if (m & 1) return 0;
    if (m & 2) return 1;
    if ((m & (1 << 10)) && above(out, 10)) return 10;
    if (m & (1 << 5)) return 5;
    const np = m & NONPT;
    if (np) return loBit(np);
    if (m & (1 << 10)) return 10;
    return hiBit(m);
  }

  // I play last and can win: bank a point card that would otherwise be at risk.
  function cheapWinner(beat, out) {
    if (beat & 2) return 1;
    if ((beat & (1 << 10)) && above(out, 10)) return 10;
    if (beat & (1 << 5)) return 5;
    return loBit(beat);
  }

  // The lowest of my cards that still outranks everything unaccounted for.
  function lowestBoss(m, out, cr) {
    const hiOut = out ? hiBit(out) : -1;
    const thr = hiOut > cr ? hiOut : cr;
    return loBit(thr < 0 ? m : above(m, thr));
  }

  // Could the next player (always an opponent) still beat the winning card?
  function nextCanBeat(S, p, nx, L, cs, cr) {
    const T = S.T;
    const outL = outMask(S, p, L);
    const sureVoid = S.voids[(nx << 2) + L] === 1 || outL === 0;
    if (!sureVoid && cs === L && above(outL, cr) !== 0) return true;
    if (L !== T && !S.voids[(nx << 2) + T]) {
      if (sureVoid || CNT[outL] <= 2) {
        const outT = outMask(S, p, T);
        if (cs === T ? above(outT, cr) !== 0 : outT !== 0) return true;
      }
    }
    return false;
  }

  // Out of the led color with partner winning safely: the best side-color points to add.
  function offFeed(S, p) {
    const T = S.T;
    const b = p << 2;
    let best = -1;
    let bestV = 0;
    for (let s = 0; s < 4; s++) {
      if (s === T) continue;
      const m = S.h[b + s];
      if (!m) continue;
      const n = CNT[m];
      if (m & 2) {
        const v = 150 - n;
        if (v > bestV) { bestV = v; best = (s << 4) | 1; }
      }
      if ((m & (1 << 10)) && above(outMask(S, p, s), 10)) {
        const v = 100 - n;
        if (v > bestV) { bestV = v; best = (s << 4) | 10; }
      }
      if (m & (1 << 5)) {
        const v = 50 - n;
        if (v > bestV) { bestV = v; best = (s << 4) | 5; }
      }
    }
    return best;
  }

  // Out of the led color and not taking the trick: throw away the least useful card.
  function junk(S, p) {
    const T = S.T;
    const b = p << 2;
    const hasTrump = S.h[b + T] !== 0;
    let best = -1;
    let bestC = 1e9;
    for (let s = 0; s < 4; s++) {
      const all = S.h[b + s];
      if (!all) continue;
      const n = CNT[all];
      const out = s === T ? 0 : outMask(S, p, s);
      let m = all;
      while (m) {
        const r = loBit(m);
        m &= m - 1;
        let c;
        if (s === T) {
          c = 60 + r * 2 + PTS[r] * 3;
        } else {
          c = r * 0.5 + PTS[r] * 3;
          if (above(out, r) === 0) c += 14;
          if (hasTrump) c += n * 1.5;
          if (r !== 1 && (all & 2) && n <= 3) c += 5;
        }
        if (c < bestC) { bestC = c; best = (s << 4) | r; }
      }
    }
    return best;
  }

  function hLead(S, p) {
    const T = S.T;
    const b = p << 2;
    const partner = p ^ 2;
    const o1 = (p + 1) & 3;
    const o2 = (p + 3) & 3;
    const myT = S.h[b + T];
    const outT = outMask(S, p, T);
    const oppTrump = outT !== 0 && !(S.voids[(o1 << 2) + T] && S.voids[(o2 << 2) + T]);
    const decl = ((p ^ S.bidder) & 1) === 0;

    // Pull trumps while the other side may still hold some.
    if (myT && oppTrump) {
      const top = hiBit(myT);
      const higher = above(outT, top);
      if (higher === 0) {
        if (decl) return (T << 4) | top;
      } else if (p === S.bidder && CNT[higher] === 1 && CNT[myT] >= 4) {
        const np = myT & NONPT;
        if (np) return (T << 4) | hiBit(np);
      }
    }

    // Cash a side-color boss that is unlikely to be trumped.
    let best = -1;
    let bestV = -1e9;
    for (let s = 0; s < 4; s++) {
      if (s === T) continue;
      const m = S.h[b + s];
      if (!m) continue;
      const out = outMask(S, p, s);
      const top = hiBit(m);
      if (above(out, top) !== 0) continue;
      let risk = 0;
      if (oppTrump) {
        if ((S.voids[(o1 << 2) + s] && !S.voids[(o1 << 2) + T]) || (S.voids[(o2 << 2) + s] && !S.voids[(o2 << 2) + T])) risk = 3;
        else if (out === 0) risk = 3;
        else if (CNT[out] <= 2) risk = 2;
        else if (CNT[out] <= 4) risk = 1;
      }
      if (risk >= 3) continue;
      const v = 20 + PTS[top] - risk * 9 + CNT[out];
      if (v > bestV) { bestV = v; best = (s << 4) | top; }
    }
    if (best >= 0 && bestV > 5) return best;

    // Nobody can trump me any more: my trumps are winners.
    if (myT && !oppTrump) return (T << 4) | hiBit(myT);

    // Lead a color partner has shown out of, hoping for a ruff.
    if (outT !== 0 && !S.voids[(partner << 2) + T]) {
      for (let s = 0; s < 4; s++) {
        if (s === T || !S.voids[(partner << 2) + s]) continue;
        const m = S.h[b + s];
        if (m) return (s << 4) | cheapest(m);
      }
    }

    // A quiet exit: a low card with no points in it.
    best = -1;
    let bestC = 1e9;
    for (let s = 0; s < 4; s++) {
      if (s === T) continue;
      const m = S.h[b + s];
      const np = m & NONPT;
      if (!np) continue;
      const r = loBit(np);
      const n = CNT[m];
      let c = r + (myT ? n * 1.5 : -n * 0.5);
      if (m & 2) c += 2;
      if ((S.voids[(o1 << 2) + s] && !S.voids[(o1 << 2) + T]) || (S.voids[(o2 << 2) + s] && !S.voids[(o2 << 2) + T])) c += 3;
      if (c < bestC) { bestC = c; best = (s << 4) | r; }
    }
    if (best >= 0) return best;

    // Only trumps and point cards are left.
    const npT = myT & NONPT;
    if (npT) return (T << 4) | loBit(npT);
    best = -1;
    bestC = 1e9;
    for (let s = 0; s < 4; s++) {
      let m = S.h[b + s];
      if (!m) continue;
      const out = outMask(S, p, s);
      while (m) {
        const r = loBit(m);
        m &= m - 1;
        let c = PTS[r] * 2 - r * 0.1 + (s === T ? 3 : 0);
        if (above(out, r) === 0 && (s === T || !oppTrump)) c -= 40;
        if (c < bestC) { bestC = c; best = (s << 4) | r; }
      }
    }
    return best;
  }

  function hFollow(S, p) {
    const T = S.T;
    const b = p << 2;
    const L = S.ts[0];
    const tc = S.tc;
    const cs = S.ts[S.win];
    const cr = S.tr[S.win];
    const partnerWin = ((S.leader + S.win) & 3) === (p ^ 2);
    const last = tc === 3;
    const nx = (p + 1) & 3;
    const m = S.h[b + L];

    if (m) {
      if ((m & (m - 1)) === 0) return (L << 4) | hiBit(m);
      const out = outMask(S, p, L);
      const beat = cs === L ? above(m, cr) : 0;
      if (partnerWin) {
        if (last || !nextCanBeat(S, p, nx, L, cs, cr)) return (L << 4) | feedRank(m, out);
        if (beat && above(out, hiBit(m)) === 0) return (L << 4) | lowestBoss(m, out, cr);
        return (L << 4) | cheapest(m);
      }
      if (beat) {
        if (last) return (L << 4) | cheapWinner(beat, out);
        if (above(out, hiBit(m)) === 0) return (L << 4) | lowestBoss(m, out, cr);
        if (tc === 2 || S.tp >= 10) {
          const np = beat & NONPT;
          if (np) return (L << 4) | hiBit(np);
        }
      }
      return (L << 4) | cheapest(m);
    }

    // Out of the led color.
    const myT = L !== T ? S.h[b + T] : 0;
    const outL = outMask(S, p, L);
    if (partnerWin) {
      if (last || !nextCanBeat(S, p, nx, L, cs, cr)) {
        if (myT & 1) return T << 4; // bank the Bird
        const f = offFeed(S, p);
        return f >= 0 ? f : junk(S, p);
      }
      if (myT && cs !== T) {
        const sureVoid = S.voids[(nx << 2) + L] === 1 || outL === 0;
        const outT = outMask(S, p, T);
        const nxTrump = !S.voids[(nx << 2) + T] && outT !== 0;
        if (!sureVoid || !nxTrump) {
          if ((myT & 1) && (!nxTrump || CNT[outL] >= 3)) return T << 4;
          const nb = myT & ~1;
          if (nb) return (T << 4) | loBit(nb);
        } else {
          const top = hiBit(myT);
          if (above(outT, top) === 0 && S.tp >= 10) return (T << 4) | top;
        }
      }
      return junk(S, p);
    }

    if (myT) {
      const win = cs === T ? above(myT, cr) : myT;
      if (win) {
        if (last) return (T << 4) | loBit(win);
        const sureVoid = S.voids[(nx << 2) + L] === 1 || outL === 0;
        const outT = outMask(S, p, T);
        const nxTrump = !S.voids[(nx << 2) + T] && outT !== 0;
        if (!((sureVoid || CNT[outL] <= 1) && nxTrump)) {
          if ((win & 1) && CNT[outL] >= 4 && !S.voids[(nx << 2) + L]) return T << 4;
          const nb = win & ~1;
          if (nb) return (T << 4) | loBit(nb);
          if (CNT[outL] >= 2) return T << 4;
        } else {
          const top = hiBit(win);
          if (above(outT, top) === 0 && (S.tp >= 5 || tc === 2)) return (T << 4) | top;
        }
      }
    }
    return junk(S, p);
  }

  const policy = (S, p) => (S.tc === 0 ? hLead(S, p) : hFollow(S, p));

  function rollout(S) {
    while (S.left > 0) {
      const p = (S.leader + S.tc) & 3;
      const c = S.tc === 0 ? hLead(S, p) : hFollow(S, p);
      simPlay(S, p, c >> 4, c & 15);
    }
  }

  /* What the hand is worth to a team, as a swing against the other side.
     Falling short of the bid costs the whole bid, so this is what makes
     bidders protect a contract and defenders go after it. */
  function utility(S, team) {
    const bt = S.bidder & 1;
    const rb = S.pts[bt];
    const rd = S.pts[1 - bt] + S.pen;
    const d = rb >= S.bid ? rb - rd : -S.bid - rd;
    return team === bt ? d : -d;
  }

  /* ---------- Burying five cards ---------- */

  /* Removes five cards from p's hand inside S and records them as buried.
     Never gives up a point card while a card without points is left, and
     gives up trump point cards before side-color ones, as the rules demand.
     variant 1 skips the hunt for an empty color and simply sheds low cards. */
  function chooseDiscards(S, p, variant) {
    const T = S.T;
    const b = p << 2;
    const out = [];
    let need = 5;
    const drop = (s, r) => {
      S.h[b + s] &= ~(1 << r);
      S.dead[s] |= 1 << r;
      S.pen += PTS[r];
      out.push((s << 4) | r);
      need--;
    };

    if (!variant) {
      for (;;) {
        let bs = -1;
        let bn = 99;
        for (let s = 0; s < 4; s++) {
          if (s === T) continue;
          const m = S.h[b + s];
          if (!m || (m & POINTM)) continue;
          const n = CNT[m];
          if (n <= need && n < bn) { bn = n; bs = s; }
        }
        if (bs < 0 || bn > 3) break;
        let m = S.h[b + bs];
        while (m) {
          const r = loBit(m);
          m &= m - 1;
          drop(bs, r);
        }
      }
    }

    while (need > 0) {
      let bs = -1;
      let br = -1;
      let bv = 1e9;
      for (let s = 0; s < 4; s++) {
        if (s === T) continue;
        const m = S.h[b + s];
        let np = m & NONPT;
        if (!np) continue;
        const n = CNT[m];
        const has14 = m & (1 << 14);
        const has13 = m & (1 << 13);
        const guards = CNT[np];
        while (np) {
          const r = loBit(np);
          np &= np - 1;
          let v = r;
          if (r === 13) v += has14 ? 14 : 5;
          else if (r === 12) v += has14 && has13 ? 9 : has14 || has13 ? 3 : 1;
          if ((m & 2) && guards <= 2) v += 5;
          if ((m & ((1 << 5) | (1 << 10))) && guards <= 1) v += 2;
          if (!variant) {
            if (n === 1) v -= 6;
            else if (n === 2 && !(m & POINTM)) v -= 2;
          }
          if (v < bv) { bv = v; bs = s; br = r; }
        }
      }
      if (bs < 0) break;
      drop(bs, br);
    }

    while (need > 0) {
      const np = S.h[b + T] & NONPT;
      if (!np) break;
      drop(T, loBit(np));
    }

    const order = [5, 10, 14, 1, 0];
    while (need > 0) {
      const m = S.h[b + T] & POINTM;
      if (!m) break;
      for (let i = 0; i < 5; i++) {
        if (m & (1 << order[i])) { drop(T, order[i]); break; }
      }
    }
    while (need > 0) {
      let done = false;
      for (let i = 0; i < 4 && !done; i++) {
        for (let s = 0; s < 4 && !done; s++) {
          if (s !== T && (S.h[b + s] & (1 << order[i]))) { drop(s, order[i]); done = true; }
        }
      }
      if (!done) break;
    }
    return out;
  }

  /* ---------- Jobs: work that can be spread over several frames ---------- */

  /* Run samples for about `ms` milliseconds. A job is finished once it has
     o.max samples, or o.min samples and o.budget milliseconds of work. */
  function runSlices(job, o, ms, once) {
    const t0 = now();
    while (!job.done) {
      once();
      job.n++;
      const t = now() - t0;
      if (job.n >= o.max || (job.n >= o.min && job.spent + t >= o.budget)) {
        job.spent += t;
        job.done = true;
        job.finish();
        return;
      }
      if (t >= ms) break;
    }
    job.spent += now() - t0;
  }

  function shuffleInPlace(a, rng) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = (rng() * (i + 1)) | 0;
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
  }

  function loadHand(S, p, cards, T) {
    for (let i = 0; i < cards.length; i++) {
      const sc = simCard(cards[i], T);
      S.h[(p << 2) + (sc >> 4)] |= 1 << (sc & 15);
    }
  }

  /* How many points would this hand take if its owner won the auction?
     Tries each color as trump against random deals, nest included. */
  function estimateJob(hand, p, opts) {
    const o = Object.assign({ min: 60, max: 200, budget: 30, rng: Math.random, z: 0.1 }, opts);
    const unseen = [];
    for (let c = 0; c <= BIRD; c++) if (hand.indexOf(c) < 0) unseen.push(c);
    const S = newSim();
    const sum = [0, 0, 0, 0];
    const sq = [0, 0, 0, 0];
    const cnt = [0, 0, 0, 0];
    let live = [0, 1, 2, 3];
    const screen = 12;
    const job = { done: false, result: null, n: 0, spent: 0 };

    const once = () => {
      shuffleInPlace(unseen, o.rng);
      if (job.n === screen) {
        // keep the two most promising colors
        live = [0, 1, 2, 3].sort((a, b) => sum[b] / cnt[b] - sum[a] / cnt[a]).slice(0, 2);
      }
      for (let k = 0; k < live.length; k++) {
        const T = live[k];
        resetSim(S);
        S.T = T; S.bidder = p; S.bid = 0; S.leader = p;
        loadHand(S, p, hand, T);
        for (let i = 0; i < 5; i++) {
          const sc = simCard(unseen[i], T);
          S.h[(p << 2) + (sc >> 4)] |= 1 << (sc & 15);
        }
        let at = 5;
        for (let q = 1; q < 4; q++) {
          const pl = (p + q) & 3;
          for (let i = 0; i < 13; i++) {
            const sc = simCard(unseen[at++], T);
            S.h[(pl << 2) + (sc >> 4)] |= 1 << (sc & 15);
          }
        }
        chooseDiscards(S, p, 0);
        rollout(S);
        const v = S.pts[p & 1];
        sum[T] += v;
        sq[T] += v * v;
        cnt[T]++;
      }
    };

    job.finish = () => {
      let best = 0;
      const bySuit = [0, 1, 2, 3].map(s => {
        const mean = sum[s] / cnt[s];
        const sd = Math.sqrt(Math.max(0, sq[s] / cnt[s] - mean * mean));
        return { suit: s, mean, sd, n: cnt[s] };
      });
      for (const s of live) if (bySuit[s].mean > bySuit[best].mean || live.indexOf(best) < 0) best = s;
      const st = bySuit[best];
      const maxBid = Math.max(0, Math.min(180, Math.floor((st.mean - o.z * st.sd) / 5) * 5));
      job.result = { suit: best, mean: st.mean, sd: st.sd, maxBid, bySuit };
    };
    job.step = ms => runSlices(job, o, ms, once);
    return job;
  }

  /* What to say in the auction, given the hand estimate. */
  function chooseBid(G, p, est, rng) {
    rng = rng || Math.random;
    const opt = E.bidOptions(G);
    const limit = est.maxBid;
    if (G.mustBid) return opt.min;
    if (!opt.canBid) return null;
    const floor5 = v => Math.floor(v / 5) * 5;
    if (G.highBidder < 0) {
      // Winning the nest cheaply is worth having with any hand, so open.
      const open = floor5(limit - 20 - 5 * Math.floor(rng() * 3));
      return Math.max(opt.min, Math.min(Math.max(open, 40), Math.max(limit, opt.min)));
    }
    if (G.highBidder === (p ^ 2)) {
      const oppsOut = G.passed[(p + 1) & 3] && G.passed[(p + 3) & 3];
      if (oppsOut) return null;
      // Bidding over a partner who already holds the bid takes it off them; it is done only with a much stronger hand.
      return limit >= G.high + 30 ? opt.min : null;
    }
    if (opt.min > limit) return null;
    const comfy = floor5(limit - 25);
    return Math.max(opt.min, comfy);
  }

  /* The bidder's choice of trump and of five cards to bury, with the nest in hand. */
  function nestJob(G, p, opts) {
    const o = Object.assign({ min: 60, max: 200, budget: 40, rng: Math.random }, opts);
    const hand = G.hands[p];
    const unseen = [];
    for (let c = 0; c <= BIRD; c++) if (hand.indexOf(c) < 0) unseen.push(c);
    const S = newSim();
    const cands = [];
    const seenKey = {};
    for (let T = 0; T < 4; T++) {
      for (let variant = 0; variant < 2; variant++) {
        resetSim(S);
        S.T = T; S.bidder = p;
        loadHand(S, p, hand, T);
        const d = chooseDiscards(S, p, variant);
        const key = T + ':' + d.slice().sort((a, b) => a - b).join(',');
        if (seenKey[key]) continue;
        seenKey[key] = 1;
        cands.push({ T, h: S.h.slice(p << 2, (p << 2) + 4), dead: S.dead.slice(), pen: S.pen, discards: d.map(realCard), sum: 0, made: 0 });
      }
    }
    const job = { done: false, result: null, n: 0, spent: 0 };
    const once = () => {
      shuffleInPlace(unseen, o.rng);
      for (let k = 0; k < cands.length; k++) {
        const cd = cands[k];
        resetSim(S);
        S.T = cd.T; S.bidder = p; S.bid = G.bid; S.leader = p;
        for (let s = 0; s < 4; s++) { S.h[(p << 2) + s] = cd.h[s]; S.dead[s] = cd.dead[s]; }
        S.pen = cd.pen;
        let at = 0;
        for (let q = 1; q < 4; q++) {
          const pl = (p + q) & 3;
          for (let i = 0; i < 13; i++) {
            const sc = simCard(unseen[at++], cd.T);
            S.h[(pl << 2) + (sc >> 4)] |= 1 << (sc & 15);
          }
        }
        rollout(S);
        cd.sum += utility(S, p & 1);
        if (S.pts[p & 1] >= G.bid) cd.made++;
      }
    };
    job.finish = () => {
      let best = cands[0];
      for (const cd of cands) if (cd.sum > best.sum) best = cd;
      job.result = { trump: best.T, discards: best.discards, makes: best.made / job.n };
    };
    job.step = ms => runSlices(job, o, ms, once);
    return job;
  }

  /* ---------- Choosing a card ---------- */

  function legalSim(S, p) {
    const b = p << 2;
    const res = [];
    const push = s => {
      let m = S.h[b + s];
      while (m) {
        res.push((s << 4) | loBit(m));
        m &= m - 1;
      }
    };
    if (S.tc > 0 && S.h[b + S.ts[0]]) push(S.ts[0]);
    else for (let s = 0; s < 4; s++) push(s);
    return res;
  }

  /* Touching cards of equal value are the same play; keep one of each run. */
  function dedupe(S, p, legal, keep) {
    const res = [];
    let rep = -1;
    for (let i = 0; i < legal.length; i++) {
      const c = legal[i];
      const s = c >> 4;
      const r = c & 15;
      if (rep >= 0 && rep >> 4 === s && PTS[rep & 15] === PTS[r]) {
        let block = outMask(S, p, s);
        for (let k = 0; k < S.tc; k++) if (S.ts[k] === s) block |= 1 << S.tr[k];
        const between = above(block, rep & 15) & ((1 << r) - 1);
        if (between === 0) {
          if (c === keep) res[res.length - 1] = c;
          continue;
        }
      }
      rep = c;
      res.push(c);
    }
    return res;
  }

  /* Everything player p knows, as a simulation state with only p's cards in
     it, plus the list of cards p cannot place and how many each other seat
     must be holding. */
  function baseFromGame(G, p) {
    const T = G.trump;
    const S = newSim();
    S.T = T; S.bidder = G.bidder; S.bid = G.bid;
    const seen = new Uint8Array(57);
    for (const c of G.hands[p]) {
      seen[c] = 1;
      const sc = simCard(c, T);
      S.h[(p << 2) + (sc >> 4)] |= 1 << (sc & 15);
    }
    for (const t of G.tricks) {
      for (const pl of t.plays) {
        seen[pl.c] = 1;
        const sc = simCard(pl.c, T);
        S.played[sc >> 4] |= 1 << (sc & 15);
      }
    }
    if (p === G.bidder) {
      for (const c of G.buried) {
        seen[c] = 1;
        const sc = simCard(c, T);
        S.dead[sc >> 4] |= 1 << (sc & 15);
      }
      S.pen = G.buriedPts;
    }
    for (let q = 0; q < 4; q++) for (let s = 0; s < 4; s++) S.voids[(q << 2) + s] = G.voids[q][s] ? 1 : 0;
    S.pts[0] = G.taken[0];
    S.pts[1] = G.taken[1];
    S.left = 13 - G.tricks.length;
    S.leader = G.leader;
    for (const pl of G.trick) {
      seen[pl.c] = 1;
      const sc = simCard(pl.c, T);
      simPlay(S, pl.p, sc >> 4, sc & 15);
    }
    const unseen = [];
    for (let c = 0; c <= BIRD; c++) if (!seen[c]) unseen.push(simCard(c, T));
    const caps = [0, 0, 0, 0, 0];
    for (let q = 0; q < 4; q++) if (q !== p) caps[q] = G.hands[q].length;
    caps[4] = p === G.bidder ? 0 : 5;
    const allow = new Uint8Array(unseen.length);
    for (let i = 0; i < unseen.length; i++) {
      const s = unseen[i] >> 4;
      let a = 0;
      for (let q = 0; q < 4; q++) if (q !== p && caps[q] > 0 && !S.voids[(q << 2) + s]) a++;
      if (caps[4] > 0 && PTS[unseen[i] & 15] === 0) a++;
      allow[i] = a;
    }
    return { S, p, unseen, caps, allow, idx: new Uint8Array(unseen.length) };
  }

  /* Deal the unseen cards into W in a way that fits everything known. The
     bidder is assumed to be long in trumps and to have buried low side cards
     without points. */
  function sampleWorld(base, W, rng) {
    const S0 = base.S;
    const p = base.p;
    const T = S0.T;
    const bidder = S0.bidder;
    const cards = base.unseen;
    const n = cards.length;
    const idx = base.idx;
    const allow = base.allow;
    const cap = [0, 0, 0, 0, 0];
    const w = [0, 0, 0, 0, 0];
    for (let attempt = 0; attempt < 40; attempt++) {
      const strict = attempt < 39;
      copySim(S0, W);
      for (let i = 0; i < 5; i++) cap[i] = base.caps[i];
      for (let i = 0; i < n; i++) idx[i] = i;
      for (let i = n - 1; i > 0; i--) {
        const j = (rng() * (i + 1)) | 0;
        const t = idx[i];
        idx[i] = idx[j];
        idx[j] = t;
      }
      idx.sort((a, b) => allow[a] - allow[b]);
      let ok = true;
      for (let k = 0; k < n; k++) {
        const sc = cards[idx[k]];
        const s = sc >> 4;
        const r = sc & 15;
        let tot = 0;
        for (let q = 0; q < 4; q++) {
          let x = 0;
          if (q !== p && cap[q] > 0 && (!strict || !S0.voids[(q << 2) + s])) {
            x = cap[q];
            if (s === T && q === bidder) x *= 2.2;
          }
          w[q] = x;
          tot += x;
        }
        let xn = 0;
        if (cap[4] > 0 && (PTS[r] === 0 || !strict)) {
          xn = cap[4] * (s === T ? 0.08 : r >= 12 ? 0.45 : 1);
          if (PTS[r] !== 0) xn *= 0.01;
        }
        w[4] = xn;
        tot += xn;
        if (tot <= 0) { ok = false; break; }
        let x = rng() * tot;
        let q = 0;
        while (q < 4 && x >= w[q]) { x -= w[q]; q++; }
        if (w[q] <= 0) { q = 4; while (q > 0 && w[q] <= 0) q--; }
        cap[q]--;
        if (q === 4) W.dead[s] |= 1 << r;
        else W.h[(q << 2) + s] |= 1 << r;
      }
      if (ok) return true;
    }
    return false;
  }

  /* Pick a card for player p. max: 0 skips the sampling and plays the rule-based choice. */
  function playJob(G, p, opts) {
    const o = Object.assign({ min: 60, max: 260, budget: 45, margin: 1.5, rng: Math.random }, opts);
    const base = baseFromGame(G, p);
    const S0 = base.S;
    const legal = legalSim(S0, p);
    const job = { done: false, result: -1, n: 0, spent: 0, info: null, step() {}, finish() {} };
    let hc = policy(S0, p);
    if (legal.indexOf(hc) < 0) hc = legal[0];
    const cand = legal.length > 1 ? dedupe(S0, p, legal, hc) : legal;
    if (cand.length === 1 || o.max <= 0) {
      job.done = true;
      job.result = realCard(cand.length === 1 ? cand[0] : hc);
      return job;
    }
    const k = cand.length;
    const hi = cand.indexOf(hc);
    const sum = new Float64Array(k);
    const dsum = new Float64Array(k); // difference to the rule-based choice
    const dsq = new Float64Array(k);
    const W = newSim();
    const R = newSim();
    const team = p & 1;
    const vals = new Float64Array(k);
    const once = () => {
      sampleWorld(base, W, o.rng);
      for (let i = 0; i < k; i++) {
        copySim(W, R);
        simPlay(R, p, cand[i] >> 4, cand[i] & 15);
        rollout(R);
        vals[i] = utility(R, team);
        sum[i] += vals[i];
      }
      const ref = hi >= 0 ? vals[hi] : 0;
      for (let i = 0; i < k; i++) {
        const d = vals[i] - ref;
        dsum[i] += d;
        dsq[i] += d * d;
      }
    };
    job.finish = () => {
      const n = job.n;
      let best = 0;
      for (let i = 1; i < k; i++) if (sum[i] > sum[best]) best = i;
      let pick = best;
      if (hi >= 0 && best !== hi) {
        // Only overrule the rule-based card when the gain is clear of the noise.
        const d = dsum[best] / n;
        const sd = Math.sqrt(Math.max(0, dsq[best] / n - d * d));
        const se = sd / Math.sqrt(n);
        if (d < o.margin || d < se) pick = hi;
      }
      job.result = realCard(cand[pick]);
      job.info = { n, cards: cand.map(realCard), means: Array.from(sum, v => v / n), rule: realCard(hc) };
    };
    job.step = ms => runSlices(job, o, ms, once);
    return job;
  }

  function runJob(job) {
    while (!job.done) job.step(1e9);
    return job.result;
  }

  const api = {
    mulberry32, estimateJob, chooseBid, nestJob, playJob, runJob,
    // exposed for tests
    _t: { newSim, copySim, resetSim, simPlay, rollout, policy, hLead, hFollow, chooseDiscards, baseFromGame, sampleWorld, legalSim, dedupe, utility, simCard, realCard, loadHand, outMask, PTS, CNT },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AI = api;
})(typeof self !== 'undefined' ? self : this);

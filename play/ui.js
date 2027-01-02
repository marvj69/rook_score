/* The table: layout, card movement, input, and the loop that walks a hand
   through its phases. All 57 cards are permanent elements that slide between
   zones; where each one belongs is worked out from the game state alone, so
   any saved state can be drawn and carried on from.

   This page sits beside the score keeper and plays by its rules. A finished
   game is handed to the keeper (record.js), which files it with the games
   scored there. */
(function () {
  'use strict';

  const E = self.Engine;
  const A = self.AI;
  const R = self.Record;

  const $ = (s, r) => (r || document).querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function h(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  const store = {
    get(k) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage is optional */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* storage is optional */ } },
  };
  // Both stay on this device: the keeper never syncs a key that starts with "localOnly:".
  const KEY_GAME = 'localOnly:botGame';
  const KEY_PREFS = 'localOnly:botGamePrefs';
  // A rule the player sets in the keeper: only a made bid can win a game.
  const KEY_MUST_WIN_BY_BID = 'rookMustWinByBid';
  const TARGET = 500; // the keeper's games run to 500
  const KEEPER = './'; // the keeper is the page this one sits beside
  const FREEZER = 'localOnly:playedRookFreezer';
  function freezerRows() {
    const raw = localStorage.getItem(FREEZER);
    const rows = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(rows)) throw new Error('Invalid freezer');
    return rows;
  }
  function writeFreezer(rows) { localStorage.setItem(FREEZER, JSON.stringify(rows)); }
  const freezer = {
    read(id) { return freezerRows().find(row => row && row.id === id); },
    add(entry) {
      const row = Object.assign({ id: R.newId(), at: Date.now() }, entry);
      const rows = freezerRows();
      writeFreezer([row, ...rows.filter(r => !r || r.resumeKey !== row.resumeKey || !row.resumeKey)]);
    },
    drop(id) {
      const rows = freezerRows();
      writeFreezer(rows.filter(row => !row || row.id !== id));
    },
  };


  // The four names round the table, starting with the person looking at this screen.
  let NAMES = R.NAMES;
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = s => String(s).replace(/[&<>"']/g, c => ESC[c]);
  // A name as markup. At a friends table the names are typed by other people.
  const nm = p => esc(NAMES[p]);
  const LABEL = E.SUIT_LABEL;
  const lower = s => LABEL[s].toLowerCase();
  const cardName = c => (c === E.BIRD ? 'the Bird' : lower(E.suitOf(c)) + ' ' + E.rankOf(c));
  /* "You", "Us" and "Dem" are true for one person. What several people read
     off one phone, or someone reads about a game they were not in, names the
     players instead. */
  let byName = false;
  const verb = (p, you, they) => (p === 0 && !byName ? you : they);

  // One silhouette stays legible both on the face and in the small corner index.
  const BIRD_SVG =
    '<svg viewBox="0 0 120 110" aria-hidden="true">' +
    '<g class="bird-sun" fill="none" stroke="#b28442"><circle cx="59" cy="55" r="48"/><circle cx="59" cy="55" r="38" stroke-dasharray="1 3" stroke-width="16"/></g>' +
    '<path fill="currentColor" d="M3 99 26 70Q34 46 62 33L69 22Q74 11 87 15L95 20Q108 22 115 30L93 29 91 34Q96 48 90 63 83 82 60 81L46 78 11 101l4-7ZM51 76l1 14 9 6H51l-5-5 2-15m19 2 4 12 9 5H69l-6-5-3-11M26 96l71-3-5 4-60 2Z"/>' +
    '<circle class="bird-eye" cx="85" cy="23" r="2.8"/>' +
    '<path class="bird-wing" d="M73 27q3-6 9-7M74 36l11 8M71 42l13 9M71 49l11 8M66 38Q51 38 37 57m33-13Q56 39 25 78m42-28L32 81m35-24L48 72m21-9-10 9"/></svg>';

  const prefs = Object.assign({ fast: false, confirm: true, sound: true }, store.get(KEY_PREFS) || {});
  const reduced = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const pace = () => (prefs.fast ? 0.5 : 1) * (reduced ? 0.6 : 1);

  let G = null;
  const ui = { armed: -1, shake: -1, win: -1, dealt: null, est: {}, canAct: false, nestMode: false, reveal: false, trump: -1, bury: [], plan: null, T: null, lastSaid: [null, null, null, null] };
  const L = { ok: false };
  let app, stage;

  /* ---------- Run control ---------- */

  let runId = 0;
  let pending = null;
  let waiter = null; // a friends table's loop, waiting for news
  let endReveal = null; // moves on from the middle lying face up (showNest)
  let F = null; // the friends table being played, or null at the solo table
  class Halt extends Error {}
  function halt() {
    runId++;
    if (endReveal) endReveal();
    if (pending) {
      const p = pending;
      pending = null;
      p.reject(new Halt());
    }
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(new Halt());
    }
  }
  function pause(ms) {
    const id = runId;
    return new Promise((res, rej) => setTimeout(() => (id === runId ? res() : rej(new Halt())), ms));
  }
  const wait = ms => pause(ms * pace());
  function think(t0, ms) {
    const left = ms * pace() - (performance.now() - t0);
    return left > 0 ? pause(left) : Promise.resolve();
  }
  function ask() {
    return new Promise((resolve, reject) => {
      pending = { resolve(v) { pending = null; resolve(v); }, reject };
    });
  }
  async function runJob(job) {
    while (!job.done) {
      job.step(6);
      if (!job.done) await pause(0);
    }
    return job.result;
  }
  /* The play clock, kept with the game as G.ms. Time counts while the table
     is on screen and things are happening; a longer gap is a break, not play. */
  const IDLE_MS = 90000;
  let clockAt = 0;
  function tick() {
    const now = Date.now();
    if (G && clockAt && now > clockAt && now - clockAt < IDLE_MS) G.ms = (G.ms || 0) + (now - clockAt);
    clockAt = G && !document.hidden ? now : 0;
  }
  /* The solo game as this page last read or wrote it. The browser can keep
     this page asleep behind another one and bring it back with Back; if the
     stored game has changed since, it was played on, finished or put away
     elsewhere, and the copy held here is the old one. */
  let seen = null;
  const stored = () => { try { return localStorage.getItem(KEY_GAME); } catch (e) { return seen; } };
  function keep(g) {
    store.set(KEY_GAME, g);
    seen = stored();
  }
  function drop() {
    store.del(KEY_GAME);
    seen = stored();
  }
  // Leaves an old copy for the opening screen, which offers the stored game. True when it had to.
  function outdated() {
    if (F || stored() === seen) return false;
    if ($('#home').classList.contains('away')) exit();
    else offerStored(); // the lobby may be open over the opening screen, and stays
    return true;
  }
  // False when the game on screen turned out to be an old copy and was put away.
  function save() {
    // A friends table is kept by its own authority, never under the solo game's key.
    if (F) return true;
    if (outdated()) return false;
    tick();
    // A finished game is handOver's to store or clear.
    if (G && G.phase !== 'over') keep(G);
    return true;
  }

  /* A finished game goes to the score keeper before it is cleared from here.
     If the device will not store it, the game stays where it is and is
     offered again the next time this page opens. */
  function handOver(g) {
    if (!g.endedAt) g.endedAt = Date.now();
    let kept = false;
    try {
      kept = R.file(localStorage, R.toSavedGame(g, g.endedAt));
    } catch (e) { /* storage is switched off */ }
    if (kept) drop();
    else keep(g);
    return kept;
  }

  /* ---------- Sound: a few synthesised clicks, nothing loaded ---------- */

  const Snd = (() => {
    let ctx = null;
    let master = null;
    function ac() {
      if (!prefs.sound) return null;
      try {
        if (!ctx) {
          const C = window.AudioContext || window.webkitAudioContext;
          if (!C) return null;
          ctx = new C();
          master = ctx.createGain();
          master.gain.value = 0.5;
          master.connect(ctx.destination);
        }
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        return ctx.state === 'running' ? ctx : null;
      } catch (e) {
        return null;
      }
    }
    function tone(f, at, d, type, g, f2) {
      const c = ac();
      if (!c) return;
      try {
        const o = c.createOscillator();
        const v = c.createGain();
        const t0 = c.currentTime + at;
        o.type = type;
        o.frequency.setValueAtTime(f, t0);
        if (f2) o.frequency.exponentialRampToValueAtTime(f2, t0 + d);
        v.gain.setValueAtTime(0.0001, t0);
        v.gain.exponentialRampToValueAtTime(g, t0 + 0.008);
        v.gain.exponentialRampToValueAtTime(0.0001, t0 + d);
        o.connect(v);
        v.connect(master);
        o.start(t0);
        o.stop(t0 + d + 0.03);
      } catch (e) { /* sound is optional */ }
    }
    function snap(g, d, freq) {
      const c = ac();
      if (!c) return;
      try {
        const n = Math.floor(c.sampleRate * d);
        const buf = c.createBuffer(1, n, c.sampleRate);
        const data = buf.getChannelData(0);
        for (let i = 0; i < n; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2.5);
        const s = c.createBufferSource();
        s.buffer = buf;
        const f = c.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = freq;
        f.Q.value = 0.8;
        const v = c.createGain();
        v.gain.value = g;
        s.connect(f);
        f.connect(v);
        v.connect(master);
        s.start();
      } catch (e) { /* sound is optional */ }
    }
    return {
      unlock: ac,
      card() { snap(0.55, 0.07, 1700); tone(190, 0, 0.06, 'sine', 0.12, 120); },
      deal() { snap(0.16, 0.04, 2600); },
      take() { snap(0.3, 0.12, 900); tone(140, 0.02, 0.1, 'sine', 0.14, 90); },
      bid() { tone(520, 0, 0.09, 'triangle', 0.14, 660); },
      pass() { tone(300, 0, 0.1, 'sine', 0.08, 220); },
      trump() { tone(392, 0, 0.14, 'triangle', 0.14); tone(523, 0.1, 0.22, 'triangle', 0.14); },
      good() { [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.09, 0.24, 'triangle', 0.13)); },
      bad() { tone(330, 0, 0.22, 'triangle', 0.13, 294); tone(220, 0.18, 0.36, 'triangle', 0.13, 175); },
      tick() { tone(900, 0, 0.025, 'sine', 0.04); },
    };
  })();

  /* ---------- Cards and seats ---------- */

  const cards = [];
  const seatEls = [];

  function makeCard(c, extra) {
    const s = E.suitOf(c);
    const r = E.rankOf(c);
    const pts = E.pointsOf(c);
    const e = h('div', 'card ' + (c === E.BIRD ? 's-bird' : 's-' + E.SUITS[s]) + (extra ? ' ' + extra : ''));
    const coin = pts ? '<span class="coin">' + pts + '</span>' : '';
    const field = c === E.BIRD
      ? '<span class="idx">' + BIRD_SVG + '</span><span class="art">' + BIRD_SVG + '</span><span class="stripes"><i></i><i></i><i></i><i></i></span>' + coin
      : '<span class="idx">' + r + '<i></i></span><span class="num' + (r > 9 ? ' two' : '') + '">' + r + '</span>' + coin;
    e.innerHTML = '<div class="card-in"><div class="face"><div class="field">' + field + '</div></div><div class="back"></div></div>';
    return e;
  }
  const staticCard = c => {
    const e = makeCard(c, 'static');
    e.setAttribute('role', 'img');
    e.setAttribute('aria-label', cardName(c));
    return e;
  };

  // The pointer handler works on the geometry of overlapping cards. Keyboard
  // and assistive clicks address the same cards directly, including the tray.
  function activateCard(c) {
    const e = cards[c].el;
    if (e.tabIndex !== 0 || e.closest('[inert]') || !G || !G.hands[0].includes(c)) return;
    if (ui.nestMode) toggleBury(c);
    else tryPlay(c, true);
  }

  function describeCard(e, c, t) {
    if (!t.up || !t.op) {
      e.inert = true;
      e.removeAttribute('aria-label');
      e.removeAttribute('tabindex');
      e.removeAttribute('role');
      e.removeAttribute('aria-pressed');
      return;
    }
    e.inert = false;
    const points = E.pointsOf(c);
    const label = cardName(c) + (points ? ', ' + points + ' points' : '');
    e.setAttribute('aria-label', (t.action || '') + label);
    e.setAttribute('role', t.action ? 'button' : 'img');
    if (t.action) e.tabIndex = 0;
    else e.removeAttribute('tabindex');
    if (t.action && ui.nestMode) e.setAttribute('aria-pressed', ui.bury.includes(c));
    else e.removeAttribute('aria-pressed');
  }

  function build() {
    const layer = $('#cards');
    for (let c = 0; c <= E.BIRD; c++) {
      const e = makeCard(c, 'down');
      e.inert = true;
      e.addEventListener('click', event => {
        if (event.detail === 0) activateCard(c);
      });
      e.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (!event.repeat) activateCard(c);
      });
      layer.appendChild(e);
      cards.push({ el: e, base: e.className.replace(' down', ''), key: '' });
    }
    const seats = $('#seats');
    for (let p = 0; p < 4; p++) {
      const e = h('div', 'seat ' + (p % 2 ? 'they' : 'we'),
        '<div class="tag"><span class="nm">' + nm(p) + '</span><span class="bidchip" hidden></span></div><span class="dealer" hidden>D</span><div class="bubble" hidden></div>');
      e.dataset.seat = p;
      seats.appendChild(e);
      seatEls.push(e);
    }
    const hero = $('#hero');
    [E.cardId(1, 10), E.cardId(0, 14), E.BIRD, E.cardId(3, 1), E.cardId(2, 5)].forEach(c => hero.appendChild(makeCard(c, 'static')));
  }

  /* ---------- Geometry ---------- */

  function measure() {
    const W = stage.clientWidth;
    const H = stage.clientHeight;
    if (!W || !H) return;
    const sab = parseFloat(getComputedStyle($('.probe')).paddingBottom) || 0;
    L.W = W;
    L.H = H;
    L.cw = clamp(Math.min(W * 0.172, H * 0.125), 40, 90);
    L.ch = L.cw * 1.42;
    stage.style.setProperty('--cw', L.cw.toFixed(2) + 'px');
    L.handY = H - L.ch / 2 - 10 - sab;
    L.hintY = L.handY - L.ch / 2 - 36;
    const top = 20;
    const bot = L.hintY - 32;
    L.cx = W / 2;
    L.rx = W / 2 - 48;
    L.ry = Math.max(70, Math.min((bot - top) / 2, L.rx * 1.55));
    L.cy = (top + bot) / 2;
    L.fanS = 0.36;
    const fanH = L.ch * L.fanS;
    const innerTop = L.cy - L.ry + 14 + 6 + fanH + 8;
    const innerBot = L.cy + L.ry - 14 - 10;
    L.tcy = (innerTop + innerBot) / 2;
    L.ts = clamp(Math.min((innerBot - innerTop) / (2.2 * L.ch), (L.cx - 84) / (1.42 * L.cw)), 0.55, 1.3);
    L.seat = [
      { x: L.cx, y: L.cy + L.ry },
      { x: 48, y: L.cy },
      { x: L.cx, y: L.cy - L.ry },
      { x: W - 48, y: L.cy },
    ];
    L.fan = [
      null,
      { x: 48, y: L.cy + 22 + fanH / 2 },
      { x: L.cx, y: L.cy - L.ry + 20 + fanH / 2 },
      { x: W - 48, y: L.cy + 22 + fanH / 2 },
    ];
    const dx = 0.92 * L.cw * L.ts;
    const dy = 0.6 * L.ch * L.ts;
    L.slot = [
      { x: L.cx, y: L.tcy + dy, rot: 2 },
      { x: L.cx - dx, y: L.tcy, rot: -5 },
      { x: L.cx, y: L.tcy - dy, rot: -3 },
      { x: L.cx + dx, y: L.tcy, rot: 4 },
    ];
    const oval = $('#oval');
    oval.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    for (const el of oval.children) {
      el.setAttribute('cx', L.cx);
      el.setAttribute('cy', L.cy);
      el.setAttribute('rx', L.rx);
      el.setAttribute('ry', L.ry);
    }
    placeSeats();
    $('#hint').style.top = L.hintY + 'px';
    const nl = $('#nest-label');
    nl.style.left = L.cx + 'px';
    nl.style.top = L.tcy + L.ch * 0.4 + 12 + 'px';
    $('#bidpanel').style.bottom = H - (L.handY - L.ch / 2) + 12 + 'px';
    measureNest();
    placeNet();
    L.ok = true;
  }

  // The line-is-down pill keeps clear of the partner's name, chip and dealer button: above them where the oval
  // leaves room, else below. Over the nest panel it sits at the end of the first step's line, which is always bare.
  function placeNet() {
    let top = L.seat[2].y >= 66 ? 6 : Math.round(L.seat[2].y + 26);
    if (ui.nestMode) {
      const r = $('#nestui .step').getBoundingClientRect();
      // Smaller here, and ending above the ring a chosen trump wears.
      top = Math.round(r.bottom - stage.getBoundingClientRect().top - 24);
    }
    stage.style.setProperty('--net-top', top + 'px');
  }

  // The side seats sit close to the edge, so a tag that has grown (bid chip, dealer button, turn dot) is nudged back on screen.
  function placeSeats() {
    seatEls.forEach((e, p) => {
      const tw = $('.tag', e).offsetWidth || 60;
      let x = L.seat[p].x;
      if (p === 1) x = Math.max(x, 6 + tw / 2);
      if (p === 3) x = Math.min(x, L.W - 6 - tw / 2 - (G && G.dealer === 3 ? 9 : 0));
      e.style.left = x + 'px';
      e.style.top = L.seat[p].y + 'px';
      e.style.setProperty('--tw', tw + 'px');
    });
  }

  // Where the tray and the 18-card grid sit while the nest is being buried.
  function measureNest() {
    const sr = stage.getBoundingClientRect();
    const box = $('#nest-hand').getBoundingClientRect();
    L.nestRect = { x: box.left - sr.left, y: box.top - sr.top, w: box.width, h: box.height };
    L.tray = Array.from($('#tray').children).map(s => {
      const r = s.getBoundingClientRect();
      return { x: r.left - sr.left + r.width / 2, y: r.top - sr.top + r.height / 2, sc: 0.82 };
    });
  }

  function rowsLayout(n, rect) {
    let best = null;
    for (let R = 1; R <= 3; R++) {
      const k = Math.ceil(n / R);
      const gap = 8;
      const s = Math.min(rect.w / (L.cw * (1 + (k - 1) * 0.7)), (rect.h - (R - 1) * gap) / (R * L.ch), 1.2);
      if (!best || s > best.s + 0.01) best = { s, R, k, gap };
    }
    const cw = L.cw * best.s;
    const ch = L.ch * best.s;
    const k = best.k;
    const step = k > 1 ? Math.min(cw * 1.08, (rect.w - cw) / (k - 1)) : 0;
    const totalH = best.R * ch + (best.R - 1) * best.gap;
    const y0 = rect.y + (rect.h - totalH) / 2 + ch / 2;
    const out = [];
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / k);
      const inRow = Math.min(k, n - r * k);
      const rowW = cw + (inRow - 1) * step;
      out.push({ x: rect.x + (rect.w - rowW) / 2 + cw / 2 + (i % k) * step, y: y0 + r * (ch + best.gap), sc: best.s });
    }
    return out;
  }

  function handSlots(n) {
    const avail = L.W - 16;
    const step = n > 1 ? Math.min(L.cw * 0.8, (avail - L.cw) / (n - 1)) : 0;
    const x0 = (L.W - (L.cw + step * (n - 1))) / 2 + L.cw / 2;
    const mid = (n - 1) / 2;
    const k = L.cw / 66;
    const out = [];
    for (let i = 0; i < n; i++) out.push({ x: x0 + i * step, y: L.handY + (i - mid) * (i - mid) * 0.2 * k, rot: (i - mid) * 1.1 });
    return out;
  }

  const myHand = () => E.sortHand(G.hands[0], ui.nestMode ? ui.trump : G.trump);

  function computeTargets() {
    const T = [];
    const hide = { x: L.cx, y: L.tcy, rot: 0, sc: 0.3, z: 0, up: false, op: 0, cls: '' };
    for (let c = 0; c <= E.BIRD; c++) T.push(hide);
    if (!G || G.phase === 'idle') return T;
    const dealt = ui.dealt;
    let di = 0;
    const deck = () => ({ x: L.cx, y: L.tcy - di * 0.14, rot: 0, sc: 0.8, z: 5 + di++, up: false, op: 1, cls: '' });
    const legal = G.phase === 'play' && G.turn === 0 && ui.canAct ? E.legalPlays(G, 0) : null;

    const mine = myHand();
    if (ui.nestMode) {
      const slots = rowsLayout(mine.length, L.nestRect);
      const plan = currentPlan();
      mine.forEach((c, i) => {
        const b = ui.bury.indexOf(c);
        const fresh = G.nestOrig.indexOf(c) >= 0 ? ' fresh' : '';
        const can = b >= 0
          ? !plan.locked.includes(c)
          : plan.pool.includes(c) && !(plan.forced && ui.trump < 0);
        if (b >= 0) {
          const s = L.tray[b];
          T[c] = { x: s.x, y: s.y, rot: 0, sc: s.sc, z: 60 + b, up: true, op: 1, cls: fresh + (ui.shake === c ? ' shake' : '') };
        } else {
          const s = slots[i];
          T[c] = { x: s.x, y: s.y, rot: 0, sc: s.sc, z: 100 + i, up: true, op: 1, cls: (can ? '' : 'locked') + fresh + (ui.shake === c ? ' shake' : '') };
        }
        if (can) T[c].action = 'Bury ';
      });
    } else {
      const slots = handSlots(mine.length);
      // A shared phone is shown round the table while the middle is face up, so the hand on it turns over.
      // It stays over until the phone is back in the right hands.
      const up = !(sharedPhone() && (ui.reveal || F.cover));
      mine.forEach((c, i) => {
        if (dealt && !dealt.has(c)) { T[c] = deck(); return; }
        const s = slots[i];
        let y = s.y;
        let cls = '';
        const can = legal && legal.includes(c);
        if (can) y -= 8;
        else if (legal) cls = 'dim';
        if (ui.armed === c) { y -= 22; cls += ' armed'; }
        if (ui.shake === c) cls += ' shake';
        T[c] = { x: s.x, y, rot: s.rot, sc: 1, z: 100 + i, up, op: 1, cls };
        if (up && can) T[c].action = 'Play ';
      });
    }

    for (let p = 1; p < 4; p++) {
      const hand = G.hands[p];
      const f = L.fan[p];
      const step = L.cw * 0.056;
      const mid = (hand.length - 1) / 2;
      hand.forEach((c, i) => {
        if (dealt && !dealt.has(c)) { T[c] = deck(); return; }
        T[c] = { x: f.x + (i - mid) * step, y: f.y, rot: (i - mid) * 2.2, sc: L.fanS, z: 10 + i, up: false, op: ui.nestMode ? 0 : 1, cls: '' };
      });
    }

    // Once the bidding is over the nest is turned face up and spread out for everyone to see.
    const spread = ui.reveal ? Math.min(L.cw * 0.5, (L.W * 0.52 - L.cw * 0.9) / 4) : 0;
    G.nest.forEach((c, i) => {
      if (dealt && !dealt.has(c)) { T[c] = deck(); return; }
      if (spread) T[c] = { x: L.cx + (i - 2) * spread, y: L.tcy, rot: (i - 2) * 3, sc: 0.9, z: 200 + i, up: true, op: 1, cls: '' };
      else T[c] = { x: L.cx + (i - 2) * L.cw * 0.3, y: L.tcy, rot: (i - 2) * 7, sc: 0.8, z: 40 + i, up: false, op: 1, cls: '' };
    });

    G.trick.forEach((t, i) => {
      const s = L.slot[t.p];
      T[t.c] = { x: s.x, y: s.y, rot: s.rot, sc: L.ts, z: 300 + i, up: true, op: 1, cls: ui.win === t.c ? 'win' : '' };
    });

    const goneAt = p => ({ x: L.seat[p].x, y: L.seat[p].y, rot: 0, sc: 0.3, z: 250, up: false, op: 0, cls: '' });
    for (const tr of G.tricks) for (const t of tr.plays) T[t.c] = goneAt(tr.winner);
    for (const c of G.buried) T[c] = goneAt(G.bidder);
    return T;
  }

  function apply(c, t, animate) {
    const o = cards[c];
    const e = o.el;
    const key = t.x.toFixed(1) + '|' + t.y.toFixed(1) + '|' + t.rot + '|' + t.sc.toFixed(3) + '|' + t.z + '|' + t.up + '|' + t.op + '|' + t.cls + '|' + (t.action || '');
    if (key === o.key) return;
    o.key = key;
    describeCard(e, c, t);
    if (!animate) {
      e.style.transition = 'none';
      e.firstChild.style.setProperty('--turn', '0s');
    }
    e.style.transform = 'translate3d(' + (t.x - L.cw / 2).toFixed(1) + 'px,' + (t.y - L.ch / 2).toFixed(1) + 'px,0) rotate(' + t.rot + 'deg) scale(' + t.sc.toFixed(3) + ')';
    e.style.zIndex = t.z;
    e.style.opacity = t.op;
    e.className = o.base + (t.up ? '' : ' down') + (t.cls ? ' ' + t.cls : '');
    if (!animate) {
      void e.offsetWidth;
      e.style.transition = '';
      e.firstChild.style.removeProperty('--turn');
    }
  }

  function place(animate) {
    if (!L.ok || !G) return;
    // A single-seat device may still need a handoff after entering an active game.
    if (F && F.cover && F.mine.length === 1) return hideCards();
    // The note over the tray can grow a line, which moves the tray and the grid: they are measured where they are now.
    if (ui.nestMode) measureNest();
    const T = computeTargets();
    ui.T = T;
    for (let c = 0; c <= E.BIRD; c++) apply(c, T[c], animate !== false);
  }

  /* ---------- Scoreboard, seats, hint ---------- */

  function renderHud() {
    $('#sc-we').textContent = num(G.scores[0]);
    $('#sc-they').textContent = num(G.scores[1]);
    const ct = $('#contract');
    const hasTrump = G.trump >= 0 && (G.phase === 'play' || G.phase === 'score');
    if (hasTrump) {
      ct.className = 'contract s-' + E.SUITS[G.trump];
      ct.innerHTML = '<i class="tile"></i><b>' + G.bid + '</b><span>' + nm(G.bidder) + '</span>';
      ct.setAttribute('aria-label', 'Trump is ' + lower(G.trump) + '. ' + NAMES[G.bidder] + ' bid ' + G.bid + '.');
    } else {
      ct.className = 'contract plain';
      ct.removeAttribute('aria-label');
      // At a friends table a name is as long as its owner made it: the bid first, then as much of the name as fits.
      if (G.phase === 'nest') {
        ct.innerHTML = F ? '<b>' + G.bid + '</b><span>' + nm(G.bidder) + '</span>' : '<span>' + nm(G.bidder) + '<i class="say">' + verb(G.bidder, ' have', ' has') + ' it at</i></span><b>' + G.bid + '</b>';
        ct.setAttribute('aria-label', NAMES[G.bidder] + verb(G.bidder, ' have', ' has') + ' the bid at ' + G.bid + '.');
      }
      else if (G.phase === 'bid' && G.high) ct.innerHTML = 'High bid <b>' + G.high + '</b>';
      else ct.innerHTML = 'Hand <b>' + Math.max(1, G.handNo) + '</b>';
    }
    // Between two long scores there may not be room for all of it: smaller then, before any of a name is cut.
    const who = $('span', ct);
    if (who && who.scrollWidth > who.clientWidth) ct.classList.add('tight');
    app.classList.toggle('has-trump', hasTrump);
    const col = hasTrump ? 'var(--' + E.SUITS[G.trump] + ')' : '';
    app.style.setProperty('--trump-c', col || 'transparent');

    const meter = $('#meter');
    const playing = G.phase === 'play' || G.phase === 'score';
    meter.classList.toggle('off', !playing);
    if (playing) {
      const we = G.taken[0];
      const they = G.taken[1];
      $('#m-we').textContent = we;
      $('#m-they').textContent = they;
      $('#m-fill-we').style.width = (we / 180) * 100 + '%';
      $('#m-fill-they').style.width = (they / 180) * 100 + '%';
      const frac = (G.bidder & 1) === 0 ? G.bid / 180 : 1 - G.bid / 180;
      $('#m-tick').style.left = frac * 100 + '%';
      meter.setAttribute('aria-label', 'This hand: Us ' + we + ', Dem ' + they + '. The bid is ' + G.bid + '.');
    }
    $('#btn-last').disabled = !(G.phase === 'play' && G.tricks.length > 0);
    $('#nest-label').hidden = !((G.phase === 'bid' && !ui.dealt) || ui.reveal);
  }

  function renderSeats() {
    for (let p = 0; p < 4; p++) {
      const e = seatEls[p];
      const turn = (G.phase === 'bid' && G.bidTurn === p) || (G.phase === 'play' && G.turn === p) || (G.phase === 'nest' && G.bidder === p);
      e.classList.toggle('turn', turn && !ui.dealt);
      const chip = $('.bidchip', e);
      const showChip = G.bidder === p && ((G.phase === 'nest' && G.nestTaken) || G.phase === 'play');
      chip.hidden = !showChip;
      if (showChip) chip.textContent = G.bid;
      const b = $('.bubble', e);
      const said = G.phase === 'bid' || G.phase === 'nest' ? G.said[p] : null;
      b.hidden = said == null || (G.phase === 'nest' && G.nestTaken);
      if (said != null) {
        b.textContent = said === 'pass' ? 'Pass' : said;
        b.className = 'bubble' + (said === 'pass' ? ' pass' : '') + (G.highBidder === p && said !== 'pass' ? ' high' : '');
        if (ui.lastSaid[p] !== said) {
          void b.offsetWidth;
          b.classList.add('new');
        }
      }
      ui.lastSaid[p] = said;
      $('.dealer', e).hidden = G.dealer !== p || G.phase === 'idle';
      const tag = seatLabel(p);
      const nmEl = $('.nm', e);
      if (nmEl.textContent !== tag) nmEl.textContent = tag;
    }
    if (L.ok) placeSeats();
  }

  function setHint(text, nudge) {
    const e = $('#hint');
    e.textContent = text || '';
    if (nudge) {
      e.classList.remove('nudge');
      void e.offsetWidth;
      e.classList.add('nudge');
    }
  }

  function render() {
    renderHud();
    renderSeats();
  }

  async function stamp(html, ms, cls) {
    const s = h('div', 'stamp' + (cls ? ' ' + cls : ''), html);
    s.style.left = L.cx + 'px';
    s.style.top = L.tcy + 'px';
    $('#pop').appendChild(s);
    try {
      await wait(ms);
    } finally {
      s.classList.add('out');
      setTimeout(() => s.remove(), 260);
    }
  }

  function plus(pts, seat) {
    const e = h('div', 'plus ' + (seat % 2 ? 'they' : 'we'), '+' + pts);
    e.style.left = (L.cx * 2 + L.seat[seat].x) / 3 + 'px';
    e.style.top = (L.tcy * 2 + L.seat[seat].y) / 3 + 'px';
    $('#pop').appendChild(e);
    setTimeout(() => e.remove(), 1100);
  }

  function shake(c) {
    ui.shake = c;
    place(true);
    setTimeout(() => {
      if (ui.shake === c) {
        ui.shake = -1;
        place(true);
      }
    }, 320);
  }

  /* ---------- Sheets ---------- */

  // Whatever a sheet or the opening screen covers is taken out of reach of the keyboard and of screen readers.
  let sheetId = 0;
  function syncInert() {
    const sheets = app.querySelectorAll('.sheet');
    const sheet = sheets.length > 0;
    sheets.forEach((s, i) => { s.inert = i !== sheets.length - 1; });
    const home = !$('#home').classList.contains('away');
    app.classList.toggle('at-home', home);
    app.classList.toggle('sheeted', sheet);
    $('#hud').inert = sheet || home;
    stage.inert = sheet || home;
    $('#home').inert = sheet || !home;
  }

  function openSheet(html, opts) {
    const o = opts || {};
    const s = h('div', 'sheet' + (o.center ? ' center' : '') + (o.cover ? ' cover' : ''), '<div class="panel' + (o.tone ? ' tone-' + o.tone : '') + '" role="dialog" aria-modal="true">' + html + '</div>');
    const panel = $('.panel', s);
    const heading = $('h2', panel);
    if (heading) {
      heading.id = heading.id || 'play-title-' + (++sheetId);
      panel.setAttribute('aria-labelledby', heading.id);
    } else panel.setAttribute('aria-label', 'Table seats');
    const opener = document.activeElement;
    const close = () => {
      const restore = s.contains(document.activeElement);
      s.remove();
      syncInert();
      if (restore && opener && opener.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true });
      if (o.onClose) o.onClose();
    };
    s.addEventListener('keydown', event => {
      if (event.key !== 'Tab') return;
      const controls = Array.from(panel.querySelectorAll('button:enabled, input:enabled, a[href], [tabindex="0"]'))
        .filter(el => el.getClientRects().length && !el.closest('[inert]'));
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first || (event.shiftKey ? event.target === first : event.target === last)) {
        event.preventDefault();
        if (first) (event.shiftKey ? last : first).focus();
      }
    });
    s.addEventListener('click', e => {
      if (e.target === s && !o.sticky) close();
      const t = e.target.closest('[data-close]');
      if (t) close();
    });
    app.appendChild(s);
    syncInert();
    const first = $('button', s);
    if (first && o.focus !== false) first.focus({ preventScroll: true });
    return { el: s, close };
  }

  const headHtml = title => '<div class="panel-head"><h2>' + title + '</h2><button class="close" data-close aria-label="Close">&times;</button></div>';
  const num = v => String(v).replace('-', '−'); // a real minus sign, not a hyphen
  const signed = v => (v > 0 ? '+' + v : num(v));
  const CHEVRON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';

  const pair = t => nm(t) + ' and ' + nm(t + 2);
  // Whether someone holding this phone plays for team t. A phone can carry both teams, or someone who only looked on.
  const here = t => {
    if (!byName || !F) return t === 0;
    const v = F.link.view;
    return !F.mine.length || !!(v && v.phase === 'over' && v.sat === false) || F.mine.some(a => ((a ^ F.me) & 1) === t);
  };
  const teamHeads = () => (byName
    ? '<th class="we nms"><span>' + nm(0) + '</span><span>' + nm(2) + '</span></th><th class="they nms"><span>' + nm(1) + '</span><span>' + nm(3) + '</span></th>'
    : '<th class="we">Us</th><th class="they">Dem</th>');

  function padHtml(log) {
    let rows = '';
    for (const en of log) {
      const bt = en.bidder & 1;
      const cell = t => '<td' + (en.delta[t] < 0 ? ' class="neg"' : '') + '>' + num(en.totals[t]) + '<small>' + signed(en.delta[t]) + '</small></td>';
      rows += '<tr><td>' + en.n + '</td><td><i class="dot s-' + E.SUITS[en.trump] + '"></i>' + en.bid + ' ' + nm(en.bidder) +
        '<small>' + (en.made ? 'made with ' + en.raw[bt] : 'set, took ' + en.raw[bt]) + '</small></td>' + cell(0) + cell(1) + '</tr>';
    }
    return '<table class="pad"><thead><tr><th>Hand</th><th>Bid</th>' + teamHeads() + '</tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function summaryHtml(en) {
    const bt = en.bidder & 1;
    const dt = 1 - bt;
    const side = byName ? pair(bt) : bt ? 'Dem' : 'Us';
    const title = side + (en.made ? ' made it' : ' got set');
    // Good news is the colour of whoever holds the phone. With both teams on it, the bidders' side of the story.
    const good = here(0) && here(1) ? en.made : here(bt) === en.made;
    const lede = nm(en.bidder) + ' bid ' + en.bid + ' with ' + lower(en.trump) + ' as trump. ' +
      (en.made ? side + ' took ' + en.raw[bt] + (en.raw[bt] === en.bid ? ', right on the bid.' : ', ' + (en.raw[bt] - en.bid) + ' more than needed.')
        : side + ' took ' + en.raw[bt] + ', ' + (en.bid - en.raw[bt]) + ' short, and lost the bid.');
    const col = t => (t === bt ? en.taken[bt] : en.taken[dt]);
    let rows = '<tr><td>Taken in tricks</td><td>' + col(0) + '</td><td>' + col(1) + '</td></tr>';
    if (en.buriedPts > 0) {
      const give = t => (t === dt ? '+' + en.buriedPts : '');
      rows += '<tr><td>Points buried in the middle</td><td>' + give(0) + '</td><td>' + give(1) + '</td></tr>';
    }
    const d = t => '<td' + (en.delta[t] < 0 ? ' class="neg"' : '') + '>' + signed(en.delta[t]) + '</td>';
    rows += '<tr><td>This hand</td>' + d(0) + d(1) + '</tr>';
    rows += '<tr class="total"><td>Score</td><td class="big we">' + num(en.totals[0]) + '</td><td class="big they">' + num(en.totals[1]) + '</td></tr>';
    return { title, good, lede, table: '<table class="pad"><thead><tr><th></th>' + teamHeads() + '</tr></thead><tbody>' + rows + '</tbody></table>' };
  }

  function showSummary(en) {
    const s = summaryHtml(en);
    const html = '<div class="panel-head"><h2><span class="verdict ' + (s.good ? 'good' : 'bad') + (byName ? ' by' : '') + '">' + s.title + '</span></h2></div>' +
      '<p class="lede">' + s.lede + '</p>' + s.table +
      '<h3>Buried in the middle</h3><div class="minis" id="sum-nest"></div>' +
      '<div class="actions"><button class="btn primary wide" id="sum-next">Deal the next hand</button></div>';
    const sh = openSheet(html, { sticky: true, tone: s.good ? 'success' : 'danger' });
    const box = $('#sum-nest', sh.el);
    E.sortHand(G.buried, G.trump).forEach(c => box.appendChild(staticCard(c)));
    $('#sum-next', sh.el).addEventListener('click', () => {
      sh.close();
      if (pending) pending.resolve();
    });
    return sh;
  }

  // Why the last hand ended the game, in the keeper's terms (Engine.gameOutcome).
  const ENDINGS = {
    bid: 'A team that makes its bid with ' + TARGET + ' or more wins the game.',
    set: 'A team that goes set while the other has ' + TARGET + ' or more loses the game.',
    spread: 'A lead of 1,000 ends the game.',
  };

  function showGameOver(kept) {
    const won = here(G.winner);
    const a = G.scores[G.winner];
    const b = G.scores[1 - G.winner];
    const last = G.log[G.log.length - 1];
    const s = summaryHtml(last);
    // At a friends table the host starts the next game and everyone can leave. o says which applies.
    const o = F ? F.overOpts() : null;
    // At a friends table the buttons come before the pad: with four names in the headline they would start below the screen.
    const acts = '<div class="actions">' + (o
      ? (o.again ? '<button class="btn primary wide" id="over-again">Play again</button><button class="btn wide" id="over-seats">' + esc(o.seatsTitle) + '</button>' : '<p class="await">' + o.note + '</p>') + '<button class="btn wide" id="over-leave">Leave the table</button>'
      : '<button class="btn primary wide" id="over-again">Play again</button><a class="btn wide" href="' + KEEPER + '">Back to the score keeper</a>') + '</div>';
    const html = '<div class="panel-head"><h2><span class="verdict ' + (won ? 'win' : 'bad') + (byName ? ' by' : '') + '">' + (byName ? pair(G.winner) + ' win' : won ? 'Us won' : 'Dem won') + '</span></h2></div>' +
      '<p class="lede">Final score ' + num(a) + ' to ' + num(b) + ' after ' + G.log.length + (G.log.length === 1 ? ' hand. ' : ' hands. ') + s.lede + ' ' + (G.how === 'bid' && a < b ? 'Making the bid with ' + TARGET + ' or more wins the game, even with fewer points.' : ENDINGS[G.how] || '') + '</p>' +
      '<p class="kept' + ((o ? o.kept.ok : kept) ? '' : ' not') + '">' + (o ? esc(o.kept.text) : kept ? 'Saved to your Game Library.' : 'Couldn’t save the result. Check your phone’s storage and reopen the game to try again.') + '</p>' +
      (o ? acts + padHtml(G.log) : padHtml(G.log) + acts);
    const sh = openSheet(html, { sticky: true, tone: won ? 'gold' : 'danger' });
    const again = $('#over-again', sh.el);
    if (again) again.addEventListener('click', () => {
      if (o) {
        again.disabled = true;
        o.again();
        return;
      }
      sh.close();
      newGame();
    });
    if (o) $('#over-leave', sh.el).addEventListener('click', o.leave);
    if (o && o.again) $('#over-seats', sh.el).addEventListener('click', o.seats);
    return sh;
  }

  function showLastTrick() {
    if (!G || !G.tricks.length) return;
    const tr = G.tricks[G.tricks.length - 1];
    const sh = openSheet(headHtml('Last trick') +
      '<p>' + nm(tr.winner) + ' took it' + (tr.pts ? ' for ' + tr.pts + ' points.' : '. No points in it.') + ' ' + nm(tr.leader) + ' led.</p>' +
      '<div class="trick-view" id="lt"></div><div class="actions"><button class="btn primary wide" data-close>Back to the table</button></div>');
    const box = $('#lt', sh.el);
    const pos = [[50, 78], [20, 50], [50, 22], [80, 50]];
    for (const t of tr.plays) {
      const slot = h('div', 'slot' + (t.p === tr.winner ? ' won' : ''));
      slot.style.left = pos[t.p][0] + '%';
      slot.style.top = pos[t.p][1] + '%';
      slot.appendChild(staticCard(t.c));
      slot.appendChild(h('span', '', nm(t.p)));
      box.appendChild(slot);
    }
  }

  const rulesHtml = () =>
    '<div class="rules">' +
    '<h3>The deck</h3><p>57 cards: 1 to 14 in red, yellow, green and black, plus the Bird. In every color the 14 is the highest card and the 1 is the lowest.</p>' +
    '<h3>Points</h3><p>Each hand is worth 180 points. Point cards have a round badge.</p>' +
    '<div class="pts"><div><b>15</b>each 1</div><div><b>10</b>each 14</div><div><b>10</b>each 10</div><div><b>5</b>each 5</div><div><b>20</b>the Bird</div></div>' +
    '<h3>Teams and the deal</h3><p>' + nm(0) + ' and ' + nm(2) + ' play against ' + nm(1) + ' and ' + nm(3) + '. Each player gets 13 cards and 5 go face down in the middle. The deal moves one seat to the left each hand.</p>' +
    '<h3>Bidding</h3><p>The player to the dealer’s left starts. A bid is the number of points your team promises to take, from 5 to 180 in steps of 5. Bid more than the last bid or pass. Once you pass you are out for the hand. The auction ends when three players have passed. If the first three pass without a bid, the fourth has to bid.</p>' +
    '<h3>The middle and trump</h3><p>When the bidding ends, the middle is turned face up for everyone to see. Then whoever won the bid picks it up, names a trump color, and buries five cards face down.</p><p>Bury cards without points first. If you have to bury point cards, bury trump point cards before other point cards. The other team gets any points you bury.</p>' +
    '<h3>The Bird</h3><p>The Bird belongs to the trump color and is its lowest card, below the 1.</p>' +
    '<h3>Playing</h3><p>The bidder leads the first trick. Follow the color of the first card if you can. If someone leads the Bird, follow trump. If you can’t follow suit, play any card.</p><p>The highest trump wins the trick. If no one plays trump, the highest card of the color led wins. The winner leads next.</p>' +
    '<h3>Scoring</h3><p>If the bidding team takes at least its bid, both teams score the points they took. If it falls short, it loses the amount of the bid and the other team still scores what it took.</p>' +
    '<h3>Winning</h3><p>You win when you make your bid and finish the hand with at least ' + TARGET + ' points. You can still earn points when the other team makes its bid.</p>' +
    // A friends table plays by the host's rule, whatever this phone's settings say.
    '<p>' + (!F ? 'A team with ' + TARGET + ' or more also wins when the other team bids and goes set, unless “Must win by making bid” is on in the score keeper’s settings.'
      : G && G.mustWinByBid ? 'At this table a team has to make its own bid to win. Reaching ' + TARGET + ' when the other team goes set is not enough.'
      : 'A team with ' + TARGET + ' or more also wins when the other team bids and goes set.') + ' A lead of 1,000 ends the game at once.</p>' +
    '</div>';

  function showRules() {
    openSheet(headHtml('How to play') + rulesHtml() + '<div class="actions"><button class="btn primary wide" data-close>Got it</button></div>');
  }

  function showScores() {
    const body = G && G.log.length ? padHtml(G.log) : '<p>No hands have been scored yet.</p>';
    openSheet(headHtml('Scores') + '<p>Playing to ' + TARGET + '. A team wins by making a bid once it has ' + TARGET + ' or more.</p>' + body + '<div class="actions"><button class="btn primary wide" data-close>Back to the table</button></div>');
  }

  function confirmFreeze(sh) {
    const online = F && F.link.kind === 'net';
    sh.close();
    const box = openSheet(headHtml(online ? 'Save online table' : 'Freeze game') +
      '<p>' + (online ? 'This saves a link to this game on this device. Others can keep playing and the table can expire.' : 'Pause here and pick up from Freezer Games on this device.') + '</p>' +
      '<p id="freeze-error" role="status"></p><div class="actions"><button class="btn primary wide" id="freeze-save">' + (online ? 'Save and leave' : 'Freeze and leave') + '</button><button class="btn wide" data-close>Keep playing</button></div>', { center: true });
    $('#freeze-save', box.el).addEventListener('click', () => {
      try {
        if (F) {
          if (!F.hooks.freeze()) throw new Error('No active table');
        } else {
          if (!G || G.phase === 'over' || G.phase === 'idle') throw new Error('No active game');
          const active = JSON.parse(localStorage.getItem(KEY_GAME));
          if (active && active.id !== G.id) throw new Error('Another active game');
          tick();
          freezer.add({ kind: 'solo', names: Array.from(R.NAMES), scores: G.scores.slice(), state: G, resumeKey: G.id });
          localStorage.removeItem(KEY_GAME);
          seen = null;
          halt();
          G = null; // visibilitychange/pagehide must not put it back
        }
        location.assign(KEEPER + '?playedFreezer=1');
      } catch (e) {
        $('#freeze-error', box.el).textContent = 'Couldn’t finish saving. Check this device’s storage and try again.';
      }
    });
  }

  function showMenu() {
    const sw = (id, on, title, note) => '<div class="row"><span id="' + id + '-l">' + title + '<small>' + note + '</small></span><button class="switch" role="switch" id="' + id + '" aria-labelledby="' + id + '-l" aria-checked="' + on + '"></button></div>';
    const sh = openSheet(headHtml('Menu') +
      sw('sw-confirm', prefs.confirm, 'Tap twice to play a card', 'Tap once to select a card and again to play it.') +
      sw('sw-fast', prefs.fast, 'Fast play', 'Shorter pauses between plays.') +
      sw('sw-sound', prefs.sound, 'Sound', 'Soft card and bid sounds.') +
      (F ? '<button class="row" id="mn-table"><span>' + esc(F.hooks.menu().title) + '<small>' + esc(F.hooks.menu().note) + '</small></span><span class="go">' + CHEVRON + '</span></button>' : '') +
      (G && G.phase !== 'over' ? '<button class="row" id="mn-freeze"><span>' + (F && F.link.kind === 'net' ? 'Freeze online game' : 'Freeze game') + '</span><span class="go">' + CHEVRON + '</span></button>' : '') +
      '<a class="row" href="' + KEEPER + '"><span>Score keeper<small>' + (F ? 'Leave the table open.' : 'Resume this game later.') + '</small></span><span class="go">' + CHEVRON + '</span></a>' +
      '<div class="actions"><button class="btn wide" id="mn-rules">How to play</button><button class="btn wide" id="mn-scores">Scores</button>' +
      '<button class="btn wide" id="mn-new">' + (F ? 'Leave the table' : 'Start a new game') + '</button><button class="btn primary wide" data-close>Back to the table</button></div>');
    const bind = (id, key) => {
      const b = $('#' + id, sh.el);
      b.addEventListener('click', () => {
        prefs[key] = !prefs[key];
        b.setAttribute('aria-checked', prefs[key]);
        store.set(KEY_PREFS, prefs);
        applyPrefs();
        if (key === 'sound' && prefs.sound) { Snd.unlock(); setTimeout(Snd.bid, 60); }
      });
    };
    bind('sw-confirm', 'confirm');
    bind('sw-fast', 'fast');
    bind('sw-sound', 'sound');
    const freezeBtn = $('#mn-freeze', sh.el);
    if (freezeBtn) freezeBtn.addEventListener('click', () => confirmFreeze(sh));

    $('#mn-rules', sh.el).addEventListener('click', () => { sh.close(); showRules(); });
    $('#mn-scores', sh.el).addEventListener('click', () => { sh.close(); showScores(); });
    if (F) $('#mn-table', sh.el).addEventListener('click', () => { sh.close(); F.hooks.manage(); });
    $('#mn-new', sh.el).addEventListener('click', () => {
      sh.close();
      if (F) {
        F.hooks.leave();
        return;
      }
      startOver(G, false);
    });
  }

  // Asks before a game in progress is thrown away, then deals a fresh one. Back out and the game is as it was.
  function startOver(g, fromHome) {
    const c = openSheet('<div class="panel-head"><h2>Start over?</h2></div><p class="lede">The score is ' + num(g.scores[0]) + ' to ' + num(g.scores[1]) + '. Starting over will erase this game.</p>' +
      '<div class="actions"><button class="btn primary wide" id="cf-yes">Start a new game</button><button class="btn wide" data-close>' + (fromHome ? 'Keep this game' : 'Keep playing') + '</button></div>', { center: true, tone: 'danger acts' });
    $('#cf-yes', c.el).addEventListener('click', () => {
      c.close();
      if (outdated()) return;
      drop();
      newGame();
    });
  }

  function applyPrefs() {
    document.documentElement.style.setProperty('--pace', pace());
  }

  /* ---------- Bidding ---------- */

  const bp = { min: 5, value: 5, auto: false, timer: 0 };
  const TICK = 30;

  function setBid(v, scroll) {
    v = clamp(v, bp.min, 180);
    bp.value = v;
    const r = $('#bid-ruler');
    r.setAttribute('aria-valuenow', v);
    $('#bid-value').textContent = v;
    $('#bid-go').textContent = 'Bid ' + v;
    $('#bid-minus').disabled = v <= bp.min;
    $('#bid-plus').disabled = v >= 180;
    if (scroll) {
      bp.auto = true;
      const left = ((v - bp.min) / 5) * TICK;
      if (r.scrollTo) r.scrollTo({ left, behavior: reduced ? 'auto' : 'smooth' });
      else r.scrollLeft = left;
      clearTimeout(bp.timer);
      bp.timer = setTimeout(() => { bp.auto = false; }, 450);
    }
  }

  async function humanBid() {
    const o = E.bidOptions(G);
    const info = $('#bid-info');
    if (G.mustBid) info.textContent = 'Everyone else passed, so the bid is yours. Name the amount.';
    else if (!o.canBid) info.textContent = NAMES[G.highBidder] + ' bid the maximum of 180. You can only pass.';
    else if (G.highBidder < 0) info.textContent = 'No bids yet. Open with any amount, or pass.';
    else info.textContent = NAMES[G.highBidder] + (G.highBidder === 2 ? ', your partner,' : '') + ' has the bid at ' + G.high + '.';
    const r = $('#bid-ruler');
    r.innerHTML = '';
    bp.min = Math.min(o.min, o.max);
    r.setAttribute('aria-valuemin', bp.min);
    if (o.canBid) for (let v = o.min; v <= 180; v += 5) r.appendChild(h('i', v % 10 === 0 ? 'ten' : '', v % 10 === 0 ? String(v) : ''));
    r.scrollLeft = 0;
    $('.bid-row').style.visibility = o.canBid ? '' : 'hidden';
    $('.ruler-wrap').style.visibility = o.canBid ? '' : 'hidden';
    setBid(o.min, false);
    $('#bid-pass').disabled = !o.canPass;
    $('#bid-go').disabled = !o.canBid;
    if (!o.canBid) $('#bid-go').textContent = 'No higher bid';
    setHint('');
    $('#bidpanel').classList.remove('shut');
    try {
      return await ask();
    } finally {
      $('#bidpanel').classList.add('shut');
    }
  }

  async function doBid() {
    const p = G.bidTurn;
    render();
    let amount;
    if (p === 0) {
      amount = await humanBid();
    } else {
      const t0 = performance.now();
      if (!ui.est[p]) ui.est[p] = await runJob(A.estimateJob(G.hands[p], p));
      amount = A.chooseBid(G, p, ui.est[p]);
      await think(t0, 700);
    }
    E.applyBid(G, p, amount);
    await afterBid(p, amount);
  }

  // What the table shows once a bid or a pass is down.
  async function afterBid(p, amount) {
    if (amount == null) Snd.pass();
    else Snd.bid();
    render();
    await wait(p === 0 ? 200 : 300);
    if (G.phase === 'nest') {
      await wait(350);
      await stamp('<small>' + nm(G.bidder) + ' won the bid at</small><b>' + G.bid + '</b>', 1200, G.bidder % 2 ? 'they' : 'we');
    }
  }

  /* ---------- Trump and the nest ---------- */

  // How long the nest lies face up once someone has won the bid. A tap on the table moves on sooner.
  const NEST_SHOWN_MS = 8000;

  // The nest turned face up in the middle for everyone, before the bidder picks it up.
  // A phone that is passed round is also shown round: its hand lies face down and it waits for the tap.
  async function showNest() {
    const id = runId;
    const shared = sharedPhone();
    ui.reveal = true;
    Snd.card();
    place(true);
    render();
    setHint(shared ? 'Show everyone the middle, then tap to go on.' : 'Here’s the middle. Tap to go on.');
    let done;
    const moveOn = e => {
      if (!e.target.closest('button, .sheet, a')) done();
    };
    // Enter or Space moves on too, unless a sheet is open or a button has the keyboard.
    const keyOn = e => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.repeat && !document.querySelector('.sheet') && !e.target.closest('button, a, input')) {
        e.preventDefault();
        done();
      }
    };
    try {
      await new Promise((res, rej) => {
        let timer = 0;
        // The time runs only while the table is in sight: not under the menu or the rules.
        const later = ms => { timer = setTimeout(() => (document.querySelector('.sheet') ? later(1000) : done()), ms); };
        if (!shared) later(NEST_SHOWN_MS);
        done = () => {
          clearTimeout(timer);
          endReveal = null;
          if (id === runId) res();
          else rej(new Halt());
        };
        // Leaving the table, or the table going, ends it at once (see halt and nudge).
        endReveal = done;
        stage.addEventListener('click', moveOn);
        document.addEventListener('keydown', keyOn);
      });
    } finally {
      stage.removeEventListener('click', moveOn);
      document.removeEventListener('keydown', keyOn);
      if (id === runId) {
        ui.reveal = false;
        setHint('');
        render();
      }
    }
  }

  const currentPlan = () => ui.plan || E.discardPlan(G.hands[0], -1);

  function updateNestUI() {
    const plan = currentPlan();
    const n = ui.bury.length;
    document.querySelectorAll('.trump-opt').forEach(b => b.setAttribute('aria-checked', Number(b.dataset.suit) === ui.trump));
    const note = $('#bury-note');
    if (plan.forced) note.textContent = 'You have fewer than five cards without points. The other team gets any points you bury.';
    else note.textContent = 'Tap five cards without points.';
    const btn = $('#btn-bury');
    const ready = ui.trump >= 0 && E.discardLegal(G.hands[0], ui.trump, ui.bury);
    btn.disabled = !ready;
    btn.textContent = ready ? 'Bury these and lead' : n < 5 ? (ui.trump < 0 ? 'Name trump and bury ' + (5 - n) + (n ? ' more' : '') : 'Bury ' + (5 - n) + ' more') : 'Name trump to go on';
  }

  function pickTrump(s) {
    if (!ui.nestMode) return;
    ui.trump = s;
    const plan = E.discardPlan(G.hands[0], s);
    ui.plan = plan;
    const keep = ui.bury.filter(c => plan.pool.indexOf(c) >= 0).slice(0, plan.pick);
    ui.bury = plan.locked.concat(keep);
    Snd.bid();
    updateNestUI();
    place(true);
  }

  function toggleBury(c) {
    const plan = currentPlan();
    const i = ui.bury.indexOf(c);
    if (i >= 0) {
      if (plan.locked.indexOf(c) >= 0) {
        setHint('');
        $('#bury-note').textContent = 'That card must stay in the middle.';
        shake(c);
        return;
      }
      ui.bury.splice(i, 1);
    } else {
      if (plan.forced && ui.trump < 0) {
        $('#bury-note').textContent = 'Name trump first. Which point cards must go depends on it.';
        place(true);
        return;
      }
      if (plan.pool.indexOf(c) < 0) {
        $('#bury-note').textContent = plan.forced ? 'Trump point cards have to go before point cards of other colors.' : 'Point cards stay in your hand. Pick a card without a badge.';
        shake(c);
        return;
      }
      if (ui.bury.length >= 5) {
        $('#bury-note').textContent = 'The middle is full. Tap a buried card to take it back.';
        place(true);
        return;
      }
      ui.bury.push(c);
    }
    Snd.card();
    updateNestUI();
    place(true);
  }

  async function humanNest() {
    ui.trump = -1;
    ui.plan = null;
    ui.bury = [];
    $('#nest-title').textContent = 'You won the bid at ' + G.bid;
    document.querySelectorAll('.trump-opt').forEach(b => {
      const s = Number(b.dataset.suit);
      const n = G.hands[0].filter(c => E.suitOf(c) === s).length;
      $('small', b).textContent = n + (n === 1 ? ' card' : ' cards');
    });
    app.classList.add('nesting');
    $('#nestui').classList.remove('shut');
    setHint('');
    ui.nestMode = true;
    measureNest();
    placeNet();
    const plan = currentPlan();
    if (plan.forced) ui.bury = [];
    updateNestUI();
    place(true);
    try {
      return await ask();
    } finally {
      ui.nestMode = false;
      app.classList.remove('nesting');
      $('#nestui').classList.add('shut');
      if (L.ok) placeNet();
    }
  }

  async function doNest() {
    const b = G.bidder;
    render();
    let choice;
    if (b === 0) {
      if (!G.nestTaken) {
        await showNest();
        E.takeNest(G);
        save();
        Snd.take();
      }
      choice = await humanNest();
    } else {
      if (!G.nestTaken) await showNest();
      setHint(NAMES[b] + ' picks up the middle.');
      if (!G.nestTaken) {
        E.takeNest(G);
        save();
        Snd.take();
        place(true);
        render();
        await wait(700);
      }
      setHint(NAMES[b] + ' is choosing trump.');
      const t0 = performance.now();
      choice = await runJob(A.nestJob(G, b));
      await think(t0, 1300);
    }
    E.applyNest(G, choice.trump, choice.discards);
    save();
    await afterTrump(b);
  }

  // What the table shows once trump is named and the five cards are buried.
  async function afterTrump(b) {
    setHint('');
    place(true);
    render();
    Snd.trump();
    const suit = E.SUITS[G.trump];
    await wait(250);
    await stamp('<small>' + nm(b) + verb(b, ' name', ' names') + ' trump</small><b>' + LABEL[G.trump] + '</b>', 1500, 's-' + suit);
  }

  /* ---------- Tricks ---------- */

  function playHint() {
    if (!G.trick.length) return G.tricks.length === 0 ? 'You won the bid, so you lead.' : 'Your lead.';
    const lead = E.leadSuit(G);
    const has = G.hands[0].some(c => E.effSuit(c, G.trump) === lead);
    const name = lower(lead);
    if (has) return 'Follow ' + name + (lead === G.trump && G.trick[0].c === E.BIRD ? '. The Bird is trump.' : '.');
    return 'You have no ' + name + '. Play any card.';
  }

  async function humanPlay() {
    ui.canAct = true;
    ui.armed = -1;
    setHint(playHint());
    place(true);
    try {
      return await ask();
    } finally {
      ui.canAct = false;
      ui.armed = -1;
      setHint('');
    }
  }

  async function aiPlay(p) {
    const t0 = performance.now();
    const c = await runJob(A.playJob(G, p));
    await think(t0, G.trick.length ? 600 : 800);
    return c;
  }

  // Four cards are down: show who takes them, then clear the trick away.
  async function takeTrick() {
    const w = E.trickWinner(G.trick, G.trump);
    ui.win = G.trick.find(t => t.p === w).c;
    place(true);
    render();
    await wait(900);
    const res = E.resolveTrick(G);
    ui.win = -1;
    Snd.take();
    if (res.pts) plus(res.pts, w);
    place(true);
    render();
    await wait(560);
  }

  // What the table shows once a card is down.
  async function afterPlay(p) {
    Snd.card();
    place(true);
    render();
    await wait(p === 0 ? 240 : 300);
  }

  async function doPlay() {
    if (G.trick.length === 4) {
      await takeTrick();
      return;
    }
    const p = G.turn;
    render();
    const c = p === 0 ? await humanPlay() : await aiPlay(p);
    E.applyPlay(G, p, c);
    await afterPlay(p);
  }

  /* ---------- The deal, scoring, and the loop ---------- */

  async function doDeal() {
    ui.dealt = new Set();
    ui.est = {};
    ui.armed = -1;
    ui.lastSaid = [null, null, null, null];
    render();
    setHint(NAMES[G.dealer] + verb(G.dealer, ' deal.', ' deals.'));
    place(false);
    await wait(400);
    const order = [];
    const mine = myHand();
    for (let i = 0; i < 13; i++) {
      for (let k = 1; k <= 4; k++) {
        const p = (G.dealer + k) % 4;
        order.push(p === 0 ? mine[i] : G.hands[p][i]);
      }
      if (i >= 4 && i < 9) order.push(G.nest[i - 4]);
    }
    for (let i = 0; i < order.length; i++) {
      ui.dealt.add(order[i]);
      place(true);
      if (i % 2 === 0) Snd.deal();
      await wait(24);
    }
    await wait(450);
    ui.dealt = null;
    G.phase = 'bid';
    setHint('');
  }

  async function doScore() {
    await wait(350);
    G.mustWinByBid = store.get(KEY_MUST_WIN_BY_BID) === true;
    const en = E.scoreHand(G);
    save();
    render();
    if ((en.bidder & 1) === 0 ? en.made : !en.made) Snd.good();
    else Snd.bad();
  }

  async function doSummary() {
    render();
    place(false);
    const sh = showSummary(G.log[G.log.length - 1]);
    try {
      await ask();
    } finally {
      sh.close();
    }
    E.startHand(G);
  }

  async function run() {
    const id = runId;
    try {
      while (id === runId) {
        switch (G.phase) {
          case 'deal': await doDeal(); break;
          case 'bid': await doBid(); break;
          case 'nest': await doNest(); break;
          case 'play': await doPlay(); break;
          case 'score': await doScore(); break;
          case 'scored': await doSummary(); break;
          case 'over':
            render();
            place(false);
            tick();
            showGameOver(handOver(G));
            return;
          default: return;
        }
        if (id === runId) save();
      }
    } catch (e) {
      if (e instanceof Halt) return;
      console.error(e);
      setHint('Something went wrong with this hand. Open the menu and start a new game.');
    }
  }

  function closeSheets() {
    document.querySelectorAll('.sheet').forEach(s => s.remove());
    $('#pop').innerHTML = '';
    $('#bidpanel').classList.add('shut');
    $('#nestui').classList.add('shut');
    app.classList.remove('nesting');
    ui.nestMode = false;
    ui.reveal = false;
    ui.canAct = false;
    ui.dealt = null;
    ui.armed = -1;
    ui.win = -1;
  }

  function begin(state) {
    halt();
    closeSheets();
    G = state;
    clockAt = 0;
    for (const o of cards) o.key = '';
    $('#home').classList.add('away');
    syncInert();
    measure();
    render();
    setHint('');
    place(false);
    if (save()) run();
  }

  function newGame() {
    const g = E.newGame({ target: TARGET });
    g.id = R.newId();
    g.ms = 0;
    E.startHand(g);
    begin(g);
  }

  let resumable = null;
  function syncHome(saved) {
    resumable = saved;
    $('#btn-start').textContent = saved ? 'Resume solo game' : 'Play against bots';
    $('#btn-fresh').hidden = !saved;
    $('#home-note').textContent = saved ? 'Solo game · ' + num(saved.scores[0]) + ' to ' + num(saved.scores[1]) : '';
  }
  function offerStored() {
    const g = store.get(KEY_GAME);
    seen = stored();
    syncHome(g && g.v === 1 && Array.isArray(g.log) && Array.isArray(g.scores) && g.phase && g.phase !== 'idle' && g.phase !== 'over' ? g : null);
  }


  /* ---------- Friends tables ----------
     A friends table is run by an authority somewhere else: this phone for a
     shared-phone game, a server for an online one. It sends what each player
     did, in order, and only ever this device's own cards. Shadow keeps a state
     the table can draw from that, turned so the person holding the phone is
     always seat 0 and "Us". The loop below replays each step with the solo
     table's own movements, and asks for a move when it is this device's turn. */

  const S = self.Shadow;
  // Thrown into an open prompt when the table moved on without it.
  class Redo extends Error {}

  // A phone passed between several players at one friends table.
  const sharedPhone = () => !!F && F.mine.length > 1;

  // On a shared phone "You" changes hands, so that seat carries the real name.
  function seatLabel(p) {
    return F && p === 0 && F.me >= 0 && F.mine.length > 1 ? F.names[F.me] : NAMES[p];
  }

  // Resolves at the next news from the table.
  function news() {
    return new Promise((resolve, reject) => {
      waiter = { resolve() { waiter = null; resolve(); }, reject };
    });
  }
  // Moves the loop on, out of a wait or out of a prompt that no longer holds.
  function nudge(hard) {
    // A seat or a table that is gone is not kept waiting behind the middle.
    if (hard && endReveal) endReveal();
    if (waiter) waiter.resolve();
    else if (pending && F && (F.asking || (hard && F.waiting))) {
      const p = pending;
      pending = null;
      p.reject(new Redo());
    }
  }

  function eventAt(v, i) {
    const ev = v.events[i - v.from];
    return ev && ev.i === i ? ev : null;
  }
  const sameMove = (a, b) => a.e === b.e && a.p === b.p && (a.e === 'bid' ? a.a === b.a : a.e === 'play' ? a.c === b.c : a.t === b.t);
  // Nothing of ours is still on its way to the table.
  const settled = v => !F.sent.length && v.seq >= G.seen;

  function onNews() {
    if (!F) return;
    $('#net').hidden = F.link.status !== 'offline';
    if (F.sum) labelSummary();
    const seats = F.over && $('#over-seats', F.over.el);
    if (seats) seats.textContent = F.hooks.menu().title;
    const v = F.link.view;
    // The table is gone, the game is another one, or the seat is no longer this device's.
    const lost = !v || F.link.status === 'gone' || F.me < 0 || v.gameNo !== F.gameNo || !v.seats[F.me].mine || (F.to >= 0 && !v.seats[F.to].mine);
    // A prompt is only pulled when what it asks about is no longer true.
    // A hand summary being read stays up when all that changed is which of this phone's seats it looks from.
    const moved = !!F.sum && !!v && F.link.status !== 'gone' && v.gameNo === F.gameNo && v.seats.some(s => s.mine);
    if (waiter || lost || F.fresh || (G && v.seq > G.seen)) nudge(lost && !moved);
  }

  // Who sits where, as this device knows it now.
  function seated(v) {
    const had = F.mine.length;
    const shared = had > 1;
    // Once a game is over the names are those of the people who finished it, whoever sits there now.
    const ended = v.phase === 'over' && v.final ? v.final.seats : null;
    F.mine = [];
    v.seats.forEach((s, i) => {
      if (s.mine) F.mine.push(i);
      F.names[i] = (ended && ended[i] && ended[i].name) || s.name || 'Open seat';
      F.kinds[i] = s.kind;
    });
    if (F.mine.indexOf(F.me) < 0) {
      // The first look at this table, or the seat we were looking from went to someone else.
      F.me = F.mine.indexOf(v.actor) >= 0 ? v.actor : F.mine.length ? F.mine[0] : -1;
      F.fresh = true;
      // A phone that was shared a moment ago is still in someone else's hands. So is one that had no seat
      // and now has one for somebody other than its owner, with a hand already dealt.
      F.cover = F.mine.length > 1 || shared || (!had && F.gameNo > 0 && v.phase !== 'over' && F.mine.length === 1 && F.names[F.me] !== F.self);
    }
    if (F.mine.length === 1) F.self = F.names[F.me];
    byName = F.mine.length > 1 || (v.phase === 'over' && v.sat === false);
    named();
  }
  function named() {
    if (F.me >= 0) NAMES = [0, 1, 2, 3].map(q => (q || byName ? F.names[S.unrot(q, F.me)] : 'You'));
  }
  // Every card off the table at once, with no fade to show a hand on its way out.
  function hideCards() {
    for (const o of cards) {
      o.key = '';
      o.el.style.transition = 'none';
      o.el.style.opacity = 0;
      o.el.inert = true;
      void o.el.offsetWidth;
      o.el.style.transition = '';
    }
  }
  // The cover over a shared phone comes down only when the table is drawn for whoever now holds it.
  function unveil() {
    if (F.veil) F.veil.close();
    F.veil = null;
  }

  // Draws the table as it stands, with nothing moving.
  function snap(v) {
    // Watching a game begin is worth the deal. Anything else is shown as it is.
    const opening = v.events.length && v.events[0].e === 'deal' && v.events[0].n === 1 && v.seq - v.from <= 16 && (F.live || (F.gameNo && v.gameNo !== F.gameNo));
    // The game before this one ended while this screen was not looking.
    // Either this screen was at that game and never showed its end, or the lobby filed it just now unseen.
    const prev = v.last && v.last.gameNo < v.gameNo && F.shown !== v.last.gameNo ? v.last : null;
    const missed = prev && ((F.gameNo && v.gameNo > F.gameNo && prev.gameNo === F.gameNo) || F.hooks.owed(prev)) ? prev : null;
    if (F.over && (v.phase !== 'over' || v.gameNo !== F.gameNo)) {
      F.over.close();
      F.over = null;
    }
    // A hand summary already read stays read when all that changed is the seat this phone looks from.
    const read = G && F.gameNo === v.gameNo && G.phase === 'scored' && F.summed === G.seen ? G.seen : -1;
    // This screen has no trusted handoff state when first entering a game in progress.
    // Even one local seat may have been assigned while somebody else held this phone.
    // A shared phone that slept through a deal has not been handed over for the new hand either.
    if (v.phase !== 'over' && (F.gameNo ? F.mine.length > 1 && v.phase !== 'scored' && (!G || v.gameNo !== F.gameNo || v.handNo !== G.handNo) : F.mine.length === 1)) {
      F.cover = true;
      hideCards();
    }
    F.live = false;
    F.fresh = false;
    F.gameNo = v.gameNo;
    F.sent = [];
    // Back at the table while the middle still lies face up, unseen here: it is shown rather than skipped.
    const last = opening ? null : eventAt(v, v.seq - 1);
    const reveal = last && last.e === 'nest' && last.cards != null && F.mine.indexOf(last.p) < 0 && F.saw !== v.gameNo + ':' + last.i;
    G = S.build(v, F.me, opening ? v.from : reveal ? last.i : v.seq);
    F.summed = G.phase === 'scored' && G.seen === read ? read : -1;
    ui.armed = -1;
    ui.win = -1;
    ui.dealt = null;
    ui.lastSaid = [null, null, null, null];
    render();
    setHint('');
    // On a shared phone nobody's cards show until the phone is in the right hands.
    if (!F.cover) {
      unveil();
      place(false);
    }
    if (missed) showMissed(missed);
  }

  function showMissed(last) {
    const seats = last.final.seats;
    const w = last.winner;
    const kept = F.hooks.kept(last);
    openSheet('<div class="panel-head"><h2>Last game</h2></div>' +
      '<p class="lede">' + esc(seats[w].name) + ' and ' + esc(seats[w + 2].name) + ' won ' + num(last.scores[w]) + ' to ' + num(last.scores[1 - w]) + '. The next game has started.</p>' +
      '<p class="kept' + (kept.ok ? '' : ' not') + '">' + esc(kept.text) + '</p>' +
      '<div class="actions"><button class="btn primary wide" data-close>OK</button></div>', { center: true });
  }

  // Shadow had to trade two face-down cards so the right one can move. Trade them on screen first, unseen.
  function traded(pairs) {
    if (!ui.T) return;
    for (const pair of pairs) {
      const a = pair[0];
      const b = pair[1];
      const ta = ui.T[a];
      const tb = ui.T[b];
      apply(a, tb, false);
      apply(b, ta, false);
      ui.T[a] = tb;
      ui.T[b] = ta;
    }
  }

  const COVER_DEAF = 500;
  // Hands the phone to the player in seat abs. Nothing of anyone's hand shows until they say they have it.
  async function passTo(abs) {
    const who = esc(F.names[abs]);
    const old = F.veil;
    const sh = openSheet('<div class="panel-head"><h2>Pass the phone to ' + who + '</h2></div>' +
      '<p class="lede">Tap below when you’re ready to see your hand.</p>' +
      '<div class="actions"><button class="btn primary wide" id="cv-go" disabled>I’m ' + who + '</button></div>', { sticky: true, center: true, cover: true, focus: false });
    F.veil = sh;
    if (old) old.close();
    /* The key or the tap that played the last card must not also answer for the next player: the button is
       not given the keyboard, and it is deaf, and looks it, for the first moment the cover is up. */
    const panel = $('.panel', sh.el);
    const btn = $('#cv-go', sh.el);
    panel.tabIndex = -1;
    panel.focus({ preventScroll: true });
    const up = performance.now();
    const go = () => { if (F && F.veil === sh && F.waiting && pending && performance.now() - up > COVER_DEAF) pending.resolve(); };
    setTimeout(() => { btn.disabled = false; }, COVER_DEAF);
    btn.addEventListener('click', go);
    // A fresh press of Enter or Space answers too, for a keyboard that cannot reach the button. A key still held
    // down does not, nor one pressed into a sheet lying over the cover.
    const key = e => {
      if ((e.target !== panel && e.target !== document.body) || e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
      const open = app.querySelectorAll('.sheet');
      if (open[open.length - 1] !== sh.el) return;
      e.preventDefault();
      go();
    };
    document.addEventListener('keydown', key);
    // Until the tap the cover stays up whatever happens, over whichever hand was drawn last.
    F.cover = true;
    F.to = abs;
    F.waiting = true;
    try {
      await ask();
    } finally {
      document.removeEventListener('keydown', key);
      F.waiting = false;
      F.to = -1;
    }
    let g;
    try {
      g = S.build(F.link.view, abs, G ? G.seen : undefined);
    } catch (e) {
      g = S.build(F.link.view, abs);
    }
    F.me = abs;
    F.cover = false;
    G = g;
    named();
    render();
    setHint('');
    place(false);
    unveil();
  }

  // Shows one step someone took, the way the solo table shows a bot's.
  async function replay(ev) {
    const t0 = performance.now();
    const p = ev.p == null ? -1 : S.rot(ev.p, F.me);
    const bot = p >= 0 && F.kinds[ev.p] === 'bot';
    if (ev.e === 'deal') {
      if (F.mine.length > 1) {
        // The cards come face up to the bottom seat, so the first of our players to bid takes the phone now.
        let first = F.me;
        for (let k = 4; k >= 1; k--) if (F.mine.indexOf((ev.dealer + k) % 4) >= 0) first = (ev.dealer + k) % 4;
        // Always, even when that is whoever held it last: the hand summary before a deal is read by everyone.
        await passTo(first);
      }
      S.apply(G, ev);
      await doDeal();
    } else if (ev.e === 'bid') {
      render();
      if (bot) await think(t0, 700);
      S.apply(G, ev);
      await afterBid(p, ev.a);
    } else if (ev.e === 'nest') {
      const shown = ev.cards != null;
      if (shown) {
        traded(S.turnUp(G, ev.cards).swaps);
        await showNest();
        F.saw = F.gameNo + ':' + ev.i;
      }
      // Everyone has just looked at a shared phone. It goes back to whoever plays next before any hand shows.
      if (shown && sharedPhone()) {
        traded(S.apply(G, ev).swaps);
        Snd.take();
        F.cover = true;
        render();
        place(true);
        return;
      }
      if (p !== 0) setHint(NAMES[p] + ' picks up the middle.');
      traded(S.apply(G, ev).swaps);
      Snd.take();
      render();
      if (p !== 0) {
        place(true);
        await wait(700);
        setHint(NAMES[p] + ' is choosing trump.');
      }
    } else if (ev.e === 'trump') {
      if (bot) await think(t0, 1300);
      S.apply(G, ev);
      await afterTrump(p);
    } else if (ev.e === 'play') {
      render();
      if (bot) await think(t0, G.trick.length ? 600 : 800);
      traded(S.apply(G, ev).swaps);
      await afterPlay(p);
    } else if (ev.e === 'score') {
      await wait(350);
      traded(S.apply(G, ev).swaps);
      render();
      const en = G.log[G.log.length - 1];
      if ((en.bidder & 1) === 0 ? en.made : !en.made) Snd.good();
      else Snd.bad();
    }
  }

  // Sends a move to the table. What it shows is already on screen, so a refusal means drawing the table again.
  function send(action) {
    const f = F;
    f.link.act(action).catch(e => {
      if (F !== f || (e && e.code === 'STOPPED')) return;
      if (action.kind === 'again') {
        // Nothing was drawn ahead of the answer, so nothing needs drawing again: say why, on top.
        const b = F.over && $('#over-again', F.over.el);
        if (b) b.disabled = false;
        openSheet('<div class="panel-head"><h2>Not yet</h2></div><p class="lede">' + esc((e && e.message) || 'The table could not do that.') + '</p><div class="actions"><button class="btn primary wide" data-close>OK</button></div>', { center: true });
        return;
      }
      F.fresh = true;
      nudge();
    });
  }

  /* At a table of phones the wait for one's turn is spent looking elsewhere.
     A short buzz, where the phone has one, and a word in the tab's name say it has come round. */
  const PAGE_TITLE = document.title;
  function yourTurn(on) {
    document.title = on && document.hidden ? 'Your turn · ' + PAGE_TITLE : PAGE_TITLE;
    try {
      const ua = navigator.userActivation;
      if (on && F.link.kind === 'net' && navigator.vibrate && (!ua || ua.hasBeenActive)) navigator.vibrate(60);
    } catch (e) { /* a buzz is a nicety */ }
  }

  async function takeTurn() {
    render();
    yourTurn(true);
    let ev;
    let action;
    F.asking = true;
    try {
      if (G.phase === 'bid') {
        const a = await humanBid();
        ev = { e: 'bid', p: F.me, a };
        action = { kind: 'bid', seat: F.me, amount: a };
      } else if (G.phase === 'nest') {
        const c = await humanNest();
        ev = { e: 'trump', p: F.me, t: c.trump, buried: c.discards };
        action = { kind: 'nest', seat: F.me, trump: c.trump, discards: c.discards };
      } else {
        const c = await humanPlay();
        ev = { e: 'play', p: F.me, c };
        action = { kind: 'play', seat: F.me, card: c };
      }
    } finally {
      F.asking = false;
      document.title = PAGE_TITLE;
    }
    // The move shows at once. The table's own account of it follows and is checked against this.
    ev.i = action.at = G.seen;
    F.sent.push({ i: ev.i, ev });
    send(action);
    S.apply(G, ev);
    if (ev.e === 'bid') await afterBid(0, ev.a);
    else if (ev.e === 'trump') await afterTrump(0);
    else await afterPlay(0);
  }

  function labelSummary() {
    const b = $('#sum-next', F.sum.el);
    if (b) b.textContent = eventAt(F.link.view, G.seen) ? 'Go to the next hand' : 'Deal the next hand';
  }

  // Anyone at the table may deal the next hand. If someone already has, the button only moves this screen on.
  async function friendsSummary() {
    render();
    setHint('');
    place(false);
    const sh = showSummary(G.log[G.log.length - 1]);
    F.sum = sh;
    labelSummary();
    F.waiting = true;
    try {
      await ask();
    } finally {
      F.waiting = false;
      F.sum = null;
      sh.close();
    }
    F.summed = G.seen;
    if (!eventAt(F.link.view, G.seen)) send({ kind: 'deal', handNo: G.handNo });
  }

  async function friendsStep(id) {
    const link = F.link;
    const v = link.view;
    const hook = (name, arg) => {
      F.hooks[name](arg);
      if (id !== runId) throw new Halt();
    };
    if (link.status === 'gone') {
      hook('gone', link.error);
      return news();
    }
    if (!v) {
      setHint(link.status === 'offline' ? 'Can’t reach the table. Still trying…' : 'Finding the table.');
      return news();
    }
    seated(v);
    if (!F.mine.length || v.phase === 'lobby') {
      // No seat left on this phone: nobody's hand stays drawn on it, and no cover waits for a tap that means nothing.
      if (!F.mine.length) {
        hideCards();
        unveil();
        F.cover = false;
      }
      // If the lobby now says how the last game ended, it is not said again when this phone sits back down.
      const due = !F.mine.length && !!v.last && F.hooks.owed(v.last);
      hook('out', v);
      if (due && !F.hooks.owed(v.last)) F.shown = v.last.gameNo;
      return news();
    }
    // Moves of ours the table has now answered: they must be the moves we showed.
    while (F.sent.length && v.seq > F.sent[0].i) {
      const s = F.sent.shift();
      const got = eventAt(v, s.i);
      if (got && !sameMove(got, s.ev)) F.fresh = true;
    }
    if (F.fresh || v.gameNo !== F.gameNo || G.seen < v.from || (G.seen > v.seq && !F.sent.length)) return snap(v);
    if (F.cover) {
      const next = eventAt(v, G.seen);
      if (G.phase === 'over') {
        // A finished game has no hands left to hide.
        F.cover = false;
        unveil();
        place(false);
      } else if (!(next && next.e === 'deal' && F.mine.length > 1)) {
        // A deal hands the phone over itself, so it is not asked for twice.
        return passTo(F.mine.indexOf(v.actor) >= 0 ? v.actor : F.me);
      }
    }

    if (G.phase === 'play' && G.trick.length === 4) return takeTrick();
    // Every screen shows how the hand came out, even one that got here after someone dealt the next.
    if (G.phase === 'scored' && F.summed !== G.seen) return friendsSummary();
    const ev = eventAt(v, G.seen);
    if (ev) return replay(ev);

    if (G.phase === 'scored') {
      setHint('Dealing the next hand.');
      return news();
    }
    if (G.phase === 'over') {
      if (!F.over) {
        render();
        setHint('');
        place(false);
        hook('over', v);
        F.shown = v.gameNo;
        F.over = showGameOver(true);
      }
      return news();
    }
    const a = G.phase === 'bid' ? G.bidTurn : G.phase === 'nest' && G.nestTaken ? G.bidder : G.phase === 'play' ? G.turn : -1;
    const abs = a < 0 ? -1 : S.unrot(a, F.me);
    const ours = F.mine.indexOf(abs) >= 0;
    if (ours && a !== 0) {
      // A shared phone: the hand on screen belongs to whoever holds it.
      if (settled(v)) return passTo(abs);
      return news();
    }
    if (ours) return takeTurn();
    render();
    const seat = abs < 0 ? null : v.seats[abs];
    setHint(!seat || seat.kind === 'bot' ? '' : (seat.open ? 'Waiting for someone to fill the open seat.' : 'Waiting for ' + NAMES[a] + '.') + stalled(v, seat));
    return news();
  }

  /* A phone that went away leaves its seat waiting. The host can hand that seat to a bot at any time,
     and anyone at the table can once it has stood still for Table.STUCK_MS: the host may be the one who
     went. After a long wait the hint says who can, and how. The wait is timed from the last change this
     phone saw, so it never ends sooner than the table's own. Returns what to add to the hint. */
  const STALL_MS = 60000;
  const STUCK_MS = self.Table.STUCK_MS;
  function stalled(v, seat) {
    if (F.link.kind !== 'net') return '';
    if (!F.stall || F.stall.key !== v.version) {
      if (F.stall) F.stall.t.forEach(clearTimeout);
      const f = F;
      // They only wake a loop that is idle: never one asking this phone for a move.
      const wake = ms => setTimeout(() => { if (F === f) { f.hooks.stuck(); if (waiter) waiter.resolve(); } }, ms + 50);
      F.stall = { key: v.version, at: Date.now(), t: [wake(STALL_MS), wake(STUCK_MS)] };
      return '';
    }
    const waited = Date.now() - F.stall.at;
    const can = waited >= (v.host ? STALL_MS : STUCK_MS);
    const host = v.seats.filter(s => s.host)[0];
    if (seat.open) return can ? ' To play on, give it to a bot from the menu.' : '';
    if (!can && (waited < STALL_MS || !host || seat.host)) return '';
    return ' If they’ve left, ' + (can ? 'give their seat to a bot from the menu.' : host.name + ' can give their seat to a bot.');
  }

  // The seat this phone may give to a bot though it is not the host's phone (see stalled), or -1.
  function stuck() {
    const v = F && F.link.view;
    return v && F.stall && F.stall.key === v.version && Date.now() - F.stall.at >= STUCK_MS ? v.actor : -1;
  }

  async function runFriends() {
    const id = runId;
    let slips = 0;
    while (id === runId && F) {
      try {
        await friendsStep(id);
        slips = 0;
      } catch (e) {
        if (e instanceof Halt || id !== runId || !F) return;
        if (e instanceof Redo) continue;
        // The stream and this screen disagree. Draw what the table has now and carry on from there.
        console.error(e);
        if (++slips > 3) {
          setHint('Something went wrong at this table. Leave it from the menu and come back.');
          return;
        }
        F.fresh = true;
        try {
          await pause(400);
        } catch (h) {
          return;
        }
      }
    }
  }

  // The screen stays awake at a friends table: most of the time is spent waiting for someone else.
  let awakeLock = null;
  function stayAwake(on) {
    try {
      if (on && !awakeLock && navigator.wakeLock && !document.hidden) {
        navigator.wakeLock.request('screen').then(l => {
          if (!F) return l.release();
          awakeLock = l;
          l.addEventListener('release', () => { if (awakeLock === l) awakeLock = null; });
        }).catch(() => {});
      } else if (!on && awakeLock) {
        awakeLock.release().catch(() => {});
        awakeLock = null;
      }
    } catch (e) { /* staying awake is a nicety */ }
  }

  let hiddenAt = 0;
  function onShown() {
    if (document.hidden) {
      hiddenAt = Date.now();
      return;
    }
    document.title = PAGE_TITLE;
    if (!F) return;
    stayAwake(true);
    // Back after a while: show the table as it is rather than replaying everything that was missed.
    if (hiddenAt && Date.now() - hiddenAt > 8000) {
      F.fresh = true;
      nudge();
    }
  }

  /* Sits this screen down at a friends table. link is its line to the
     authority (play/link.js). hooks is the lobby's side of things:
       out(view)    this device no longer has a seat, or the table went back to waiting
       gone(error)  the table is closed or cannot be reached again
       over(view)   the game ended: file it with the keeper
       kept(view)   { ok, text }: the line under a finished game about where it was saved
       owed(view)   whether that finished game was filed just now with nobody told
       leave()      the player asked to leave
       manage()     the player asked for the seats and invites
       menu()       { title, note } for that row of the menu
       stuck()      the table has stood still a while: what the seats offer may have changed */
  function enter(link, hooks, live) {
    halt();
    closeSheets();
    if (F) F.off();
    F = {
      link, hooks, me: -1, mine: [], names: [], kinds: [], gameNo: 0, sent: [], fresh: true, live: !!live,
      cover: false, summed: -1, asking: false, sum: null, over: null, veil: null, to: -1, waiting: false, shown: 0, self: null,
      overOpts() {
        const v = link.view;
        const host = v.seats.filter(s => s.host)[0];
        return {
          kept: hooks.kept(v),
          again: v.host ? () => send({ kind: 'again', gameNo: v.gameNo }) : null,
          note: esc(host ? host.name : 'The host') + ' can start another game.',
          leave: hooks.leave,
          seats: hooks.manage,
          seatsTitle: hooks.menu().title,
        };
      },
    };
    F.off = link.on(onNews);
    G = null;
    clockAt = 0;
    hideCards();
    $('#net').hidden = link.status !== 'offline';
    app.classList.add('friends');
    $('#home').classList.add('away');
    syncInert();
    measure();
    setHint('');
    stayAwake(true);
    runFriends();
  }

  // Gets up from a friends table and goes back to the opening screen. The table itself is the lobby's to keep or close.
  function exit() {
    halt();
    if (F) F.off();
    F = null;
    app.classList.remove('friends');
    byName = false;
    stayAwake(false);
    NAMES = R.NAMES;
    // The cards go before the sheets do: a cover may be all that hides them.
    hideCards();
    closeSheets();
    G = null;
    seatEls.forEach((e, p) => { $('.nm', e).textContent = NAMES[p]; });
    $('#net').hidden = true;
    setHint('');
    offerStored();
    $('#home').classList.remove('away');
    syncInert();
    // A second tap meant for the table must not land on the opening screen under it.
    app.classList.add('deaf');
    setTimeout(() => app.classList.remove('deaf'), 400);
  }

  function thawSolo(row) {
    const g = row.state;
    if (!g || typeof g.id !== 'string' || g.v !== 1 || !Array.isArray(g.log) || !Array.isArray(g.scores) ||
        !['deal', 'bid', 'nest', 'play', 'score', 'scored'].includes(g.phase)) throw new Error('Wrong game');
    const active = JSON.parse(localStorage.getItem(KEY_GAME));
    if (active && (active.phase === 'over' || JSON.stringify(active) !== JSON.stringify(g))) throw new Error('Active solo game');
    localStorage.setItem(KEY_GAME, JSON.stringify(g));
    seen = stored();
    begin(g);
    try { freezer.drop(row.id); } catch (e) { /* backup retained */ }
  }

  self.Play = { enter, exit, freezer, thawSolo, openSheet, headHtml, esc, unlock: Snd.unlock, seated: () => !!F, stuck, mustWinByBid: () => store.get(KEY_MUST_WIN_BY_BID) === true };

  /* ---------- Input ---------- */

  function hit(x, y) {
    if (!G || !ui.T) return -1;
    let best = -1;
    let bz = -1;
    const padTop = ui.nestMode ? 0 : 26;
    const padBot = ui.nestMode ? 0 : 300;
    for (const c of G.hands[0]) {
      const t = ui.T[c];
      if (!t || t.op === 0) continue;
      const hw = (L.cw * t.sc) / 2;
      const hh = (L.ch * t.sc) / 2;
      if (x >= t.x - hw && x <= t.x + hw && y >= t.y - hh - padTop && y <= t.y + hh + padBot && t.z > bz) {
        best = c;
        bz = t.z;
      }
    }
    return best;
  }

  let press = null;
  const myTurn = () => !!(G && G.phase === 'play' && G.turn === 0 && ui.canAct && pending);

  function tryPlay(c, force) {
    if (!myTurn() || c < 0) return;
    if (E.legalPlays(G, 0).indexOf(c) < 0) {
      shake(c);
      setHint(playHint(), true);
      ui.armed = -1;
      place(true);
      return;
    }
    if (force) {
      pending.resolve(c);
      return;
    }
    ui.armed = c;
    setHint('Tap it again to play ' + cardName(c) + '.');
    place(true);
  }

  function onDown(e) {
    if (!G || e.target.closest('button, .ruler, a')) return;
    Snd.unlock();
    const r = stage.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const c = hit(x, y);
    if (ui.nestMode) {
      press = c >= 0 ? { c, nest: true } : null;
      return;
    }
    if (c < 0) {
      if (ui.armed >= 0) {
        ui.armed = -1;
        if (myTurn()) setHint(playHint());
        place(true);
      }
      press = null;
      return;
    }
    press = { was: ui.armed, y0: y, id: e.pointerId };
    try { stage.setPointerCapture(e.pointerId); } catch (err) { /* not essential */ }
    if (ui.armed !== c) {
      ui.armed = c;
      place(true);
    }
  }

  function onMove(e) {
    if (!press || press.nest) return;
    const r = stage.getBoundingClientRect();
    const c = hit(e.clientX - r.left, e.clientY - r.top);
    if (c >= 0 && c !== ui.armed) {
      ui.armed = c;
      press.was = -1;
      Snd.tick();
      place(true);
    }
  }

  function onUp(e) {
    const p = press;
    press = null;
    if (!p) return;
    const r = stage.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (p.nest) {
      if (hit(x, y) === p.c) toggleBury(p.c);
      return;
    }
    const c = ui.armed;
    if (!myTurn()) {
      ui.armed = -1;
      place(true);
      return;
    }
    const flick = y < L.handY - L.ch / 2 - 30;
    tryPlay(c, !prefs.confirm || p.was === c || flick);
  }

  function onKey(e) {
    if (e.defaultPrevented) return;
    if (e.key === 'Escape') {
      const s = document.querySelector('.sheet:last-of-type');
      if (s && $('[data-close]', s)) $('[data-close]', s).click();
      return;
    }
    if (!myTurn() || document.querySelector('.sheet')) return;
    const legal = E.legalPlays(G, 0);
    const order = myHand().filter(c => legal.indexOf(c) >= 0);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const i = order.indexOf(ui.armed);
      const n = order.length;
      const j = i < 0 ? (e.key === 'ArrowRight' ? 0 : n - 1) : (i + (e.key === 'ArrowRight' ? 1 : n - 1)) % n;
      ui.armed = order[j];
      if (e.target.closest('#cards')) cards[ui.armed].el.focus({ preventScroll: true });
      setHint('Press Enter to play ' + cardName(ui.armed) + '.');
      place(true);
      e.preventDefault();
    } else if ((e.key === 'Enter' || e.key === ' ') && ui.armed >= 0 && !e.target.closest('button')) {
      tryPlay(ui.armed, true);
      e.preventDefault();
    }
  }

  /* ---------- Start ---------- */

  function start() {
    app = $('#app');
    stage = $('#stage');
    build();
    applyPrefs();

    stage.addEventListener('pointerdown', onDown);
    stage.addEventListener('pointermove', onMove);
    stage.addEventListener('pointerup', onUp);
    stage.addEventListener('pointercancel', () => {
      press = null;
      if (ui.armed >= 0 && !myTurn()) {
        ui.armed = -1;
        place(true);
      }
    });
    document.addEventListener('keydown', onKey);

    $('#btn-menu').addEventListener('click', showMenu);
    $('#btn-last').addEventListener('click', showLastTrick);
    $('#bid-minus').addEventListener('click', () => { setBid(bp.value - 5, true); Snd.tick(); });
    $('#bid-plus').addEventListener('click', () => { setBid(bp.value + 5, true); Snd.tick(); });
    $('#bid-pass').addEventListener('click', () => { if (pending && G.phase === 'bid') pending.resolve(null); });
    $('#bid-go').addEventListener('click', () => { if (pending && G.phase === 'bid') pending.resolve(bp.value); });
    const ruler = $('#bid-ruler');
    ruler.addEventListener('scroll', () => {
      if (bp.auto) return;
      const v = bp.min + Math.round(ruler.scrollLeft / TICK) * 5;
      if (v !== bp.value && v <= 180) {
        setBid(v, false);
        Snd.tick();
      }
    }, { passive: true });
    ruler.addEventListener('keydown', e => {
      if (e.key === 'Home') setBid(bp.min, true);
      else if (e.key === 'End') setBid(E.MAX_BID, true);
      else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') setBid(bp.value + 5, true);
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') setBid(bp.value - 5, true);
      else return;
      e.preventDefault();
    });
    const options = Array.from(document.querySelectorAll('.trump-opt'));
    options.forEach((b, i) => {
      b.addEventListener('click', () => pickTrump(Number(b.dataset.suit)));
      b.addEventListener('keydown', e => {
        const direction = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
        if (!direction) return;
        e.preventDefault();
        const next = options[(i + direction + options.length) % options.length];
        next.focus();
        next.click();
      });
    });
    $('#btn-bury').addEventListener('click', () => {
      if (pending && ui.nestMode && E.discardLegal(G.hands[0], ui.trump, ui.bury)) pending.resolve({ trump: ui.trump, discards: ui.bury.slice() });
    });

    $('#btn-start').addEventListener('click', () => {
      Snd.unlock();
      if (resumable) begin(resumable);
      else newGame();
    });
    $('#btn-fresh').addEventListener('click', () => {
      Snd.unlock();
      if (resumable) startOver(resumable, true);
    });
    $('#btn-rules').addEventListener('click', showRules);
    // Leaving the table, or switching away from it, stops the clock and keeps the game.
    document.addEventListener('visibilitychange', save);
    addEventListener('pagehide', save);
    // Back to a page the browser kept asleep.
    addEventListener('pageshow', e => { if (e.persisted) outdated(); });
    document.addEventListener('visibilitychange', onShown);

    // A hand that is covered, or no longer this phone's, is not drawn again because the screen changed shape.
    const reshape = () => {
      measure();
      if (!F || (F.mine.length && !F.cover)) place(false);
    };
    if (window.ResizeObserver) new ResizeObserver(reshape).observe(stage);
    else window.addEventListener('resize', reshape);
    // The keyboard covers the page without making it shorter, so a sheet is told how much of it is covered (see
    // .sheet) and rises clear. iOS may also scroll the page, which runs on behind Safari's toolbar (see
    // style.css), and leave it there: it always goes back to the top. innerHeight is no measure here, since
    // Safari shortens it part way. A small difference is a toolbar, and any at all while zoomed in is the zoom.
    const view = window.visualViewport;
    if (view) view.onresize = view.onscroll = () => {
      const covered = app.clientHeight - view.height;
      if (view.scale > 1.01) return;
      app.style.setProperty('--keys', (covered > 150 ? covered : 0) + 'px');
      scrollTo(0, 0);
    };
    measure();
    syncInert();

    const saved = store.get(KEY_GAME);
    // A game that ended while the device was full: hand it over now.
    if (saved && saved.v === 1 && Array.isArray(saved.log) && Array.isArray(saved.scores) && saved.phase === 'over' && saved.winner >= 0) handOver(saved);
    offerStored();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();

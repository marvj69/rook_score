/* How the page talks to whoever keeps the table.

   A table has one authority (play/table.js says what that means). When every
   person is on this device the authority is this file, and the table lives in
   this browser. Otherwise it is the server, and this file is the line to it.
   Either way the screen gets the same thing, a link: the latest view of the
   table, whether the line is up, and a way to ask for a move.

   Phones lose their connection all the time, in lifts and car parks and when
   the screen locks. So the line to the server is built on three promises:

     - The view only ever moves forward. An old answer that turns up late is
       dropped, whatever it was an answer to.
     - Anything asked of the table is asked again until the table itself says
       yes or no. A move carries a number of its own, so one that landed
       while its answer was lost is not made twice.
     - Nothing this device keeps is thrown away on a hunch. Only the table
       service saying, in its own words, that a table is gone removes it from
       the list of recent tables. A page of some other server's "not found"
       is a bad connection, not an answer.

   Everything this file needs from the browser can be handed in (opts), which
   is how the tests run it with a clock and a network of their own. */
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const T = node ? require('./table.js') : root.Table;

  const KEY_TABLE = 'localOnly:friendsTable';
  const KEY_DEVICE = 'localOnly:friendsDevice';
  const KEY_ROOMS = 'localOnly:friendsRooms';
  const ROOMS_MAX = 5;
  const KEY_SHAPE = /^[a-f0-9]{48}$/;
  const CODE_LENGTH = 6;

  // The score keeper is also served from a host that has no functions of its own.
  const PAGES_HOST = 'marvj69.github.io';
  const SERVICE = 'https://rook-score.vercel.app/api/friend-room';
  const SERVICE_PATH = 'api/friend-room';

  // The device id of the one device at a table kept in this browser.
  const HERE = 'local';
  // A bot thinks a few milliseconds at a time, so the screen never freezes under a finger.
  const SLICE_MS = 6;
  const BOT_PAUSE_MS = 400;

  /* The server holds a waiting read for up to 25 seconds; a phone network
     drops a quiet connection after about 30. The read is given a little
     longer than the server needs before it is called lost. */
  const WAIT_SECONDS = 25;
  const WAIT_TIMEOUT_MS = 35000;
  const CALL_TIMEOUT_MS = 15000;
  /* Setting a table up, or a quick look at one, has a person watching a
     spinner: a shorter limit, and only two tries, keep the worst case under
     twenty seconds. */
  const QUICK_TIMEOUT_MS = 8000;
  // Should a server ever answer a waiting read at once with no news, it is asked this often and no faster.
  const QUIET_GAP_MS = 800;
  const BACKOFF_MS = [1000, 2000, 4000, 8000];
  /* A table nothing has happened at for a quarter of an hour is not being
     played. A request the server holds keeps that server awake for as long
     as it is held, and a page left open on a desk would have one held, back
     to back, for the week a table lasts. So an idle table is only looked in
     on now and then, and the first thing to happen there, or on this screen,
     puts the line back to the held request. */
  const IDLE_AFTER_MS = 15 * 60 * 1000;
  const DOZE_GAP_MS = 15000;
  const LONG_IDLE_MS = 60 * 60 * 1000;
  const LONG_DOZE_GAP_MS = 60000;
  /* A page in the background holds no request open, but a person with a
     seat at a game in progress still needs to hear that it is their turn
     (the page says so in its tab). So it asks plainly, this often. */
  const HIDDEN_GAP_MS = 7500;
  const CODE_TRIES = 5;
  const CREATE_TRIES = 2;
  const PEEK_TRIES = 2;
  // A closed table hands over the few finished games it still holds; more than this is not one of ours.
  const GAMES_MAX = 8;

  /* The refusals the table service makes. An answer is only believed when it
     carries one of these: any other "no" came from something in between. */
  const CODES = {
    BAD_REQUEST: 1, BAD_NAME: 1, ILLEGAL: 1, NOT_SEATED: 1, NOT_HOST: 1, ORIGIN_NOT_ALLOWED: 1, ROOM_GONE: 1,
    CODE_TAKEN: 1, SEAT_TAKEN: 1, NAME_TAKEN: 1, NOT_YOUR_TURN: 1, STALE: 1, NOT_READY: 1, UPDATE: 1,
    RATE_LIMITED: 1, NOT_CONFIGURED: 1, UNAVAILABLE: 1,
  };

  const MESSAGES = {
    STOPPED: 'This table is no longer open on this screen.',
    OFFLINE: 'The table could not be reached. Check the connection and try again.',
    BAD_REQUEST: 'That request does not make sense.',
    ROOM_GONE: 'This table has closed or expired.',
    CLOSED: 'This table has been closed.',
    ELSEWHERE: 'This table was opened again somewhere else on this device.',
    UNAVAILABLE: 'Something went wrong at the table.',
    BOT_STUCK: 'A bot could not make its move.',
    NO_OPEN_SEATS: 'A table on one device has no open seats: seat a person or a bot.',
    NO_LEAVING: 'Close the table instead of leaving it.',
    BAD_CODE: 'That is not a table code.',
    BAD_KEY: 'This device has no valid key.',
  };

  /* What a refused request is rejected with: a code for the program and a
     message for the person, the same pair the table and the server use. */
  class LinkError extends Error {
    constructor(code, message) {
      super(message || MESSAGES[code] || code);
      this.name = 'LinkError';
      this.code = code;
    }
  }
  const asError = e => new LinkError(e.code, e.message);
  const plainError = (code, message) => ({ code, message: message || MESSAGES[code] || code });

  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const isRecord = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const isInt = Number.isInteger;

  /* ---------- What the browser provides ---------- */

  // Dice from the operating system: a table code should not be guessable, nor a deal.
  function fairDice(crypto) {
    if (!crypto || typeof crypto.getRandomValues !== 'function' || typeof Uint32Array !== 'function') return null;
    const box = new Uint32Array(1);
    return () => {
      crypto.getRandomValues(box);
      return box[0] / 4294967296;
    };
  }

  // Reading the name alone can throw where storage is switched off.
  function ownStorage() {
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch (e) {
      return null;
    }
  }
  const ownCrypto = () => (typeof crypto !== 'undefined' ? crypto : null);

  function surroundings(opts) {
    const o = opts || {};
    const given = (name, otherwise) => (has(o, name) && o[name] !== undefined ? o[name] : otherwise());
    const crypto = given('crypto', ownCrypto);
    const report = given('log', () => (typeof console !== 'undefined' && console.error ? e => console.error(e) : () => {}));
    return {
      fetch: given('fetch', () => (typeof fetch === 'function' ? (url, init) => fetch(url, init) : null)),
      setTimeout: given('setTimeout', () => (fn, ms) => setTimeout(fn, ms)),
      clearTimeout: given('clearTimeout', () => id => clearTimeout(id)),
      now: given('now', () => () => Date.now()),
      // For deals and table codes.
      rng: given('rng', () => fairDice(crypto) || Math.random),
      // For the bots' guesses and for spreading retries out: quick dice will do.
      dice: given('rng', () => Math.random),
      doc: given('doc', () => (typeof document !== 'undefined' ? document : null)),
      win: given('win', () => (typeof self !== 'undefined' && typeof self.addEventListener === 'function' ? self : null)),
      storage: given('storage', ownStorage),
      crypto,
      url: given('url', () => serviceUrl()),
      // Only tests pass this: how hard the bots think.
      ai: given('ai', () => undefined),
      // A fault in someone else's code is said out loud and then stepped over.
      log(e) {
        try {
          report(e);
        } catch (e2) { /* nobody to tell */ }
      },
    };
  }

  function listen(target, name, fn) {
    if (!target || typeof target.addEventListener !== 'function') return;
    try {
      target.addEventListener(name, fn);
    } catch (e) { /* a page that cannot listen still plays, it just notices later */ }
  }
  function unlisten(target, name, fn) {
    if (!target || typeof target.removeEventListener !== 'function') return;
    try {
      target.removeEventListener(name, fn);
    } catch (e) { /* as above */ }
  }

  /* ---------- Storage that may fail ---------- */

  /* Private windows, full disks and locked-down browsers all make storage
     throw. Nothing here lets that reach the game: a read that failed is told
     apart from a key that is not there, so a failure is never mistaken for
     "nothing kept" and written over. */
  function rawRead(storage, key) {
    if (!storage) return { ok: false, text: null };
    try {
      const text = storage.getItem(key);
      return { ok: true, text: typeof text === 'string' ? text : null };
    } catch (e) {
      return { ok: false, text: null };
    }
  }
  function rawWrite(storage, key, text) {
    if (!storage) return false;
    try {
      storage.setItem(key, text);
      return true;
    } catch (e) {
      return false;
    }
  }
  function drop(storage, key) {
    if (!storage) return;
    try {
      storage.removeItem(key);
    } catch (e) { /* it stays; whoever reads it next will judge it again */ }
  }
  function parse(text) {
    if (typeof text !== 'string') return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }
  const pickStorage = storage => (storage === undefined ? ownStorage() : storage);

  /* ---------- This device's key ---------- */

  function freshKey(crypto) {
    const bytes = [];
    if (crypto && typeof crypto.getRandomValues === 'function' && typeof Uint8Array === 'function') {
      const box = new Uint8Array(24);
      crypto.getRandomValues(box);
      for (let i = 0; i < box.length; i++) bytes.push(box[i]);
    } else {
      // No browser this page runs in lacks the real thing; a guessable key still beats no game.
      for (let i = 0; i < 24; i++) bytes.push(Math.floor(Math.random() * 256));
    }
    return bytes.map(b => (b < 16 ? '0' : '') + b.toString(16)).join('');
  }

  /* Where storage will not keep the key, it at least stays the same until
     the page is closed. Kept per store, so the key made for a store that
     failed is never handed to one that works. */
  const spares = typeof WeakMap === 'function' ? new WeakMap() : null;
  let spareForNone = null;
  const keepable = store => !!spares && store !== null && typeof store === 'object';
  const spareOf = store => (keepable(store) ? spares.get(store) || null : spareForNone);
  function keepSpare(store, key) {
    if (keepable(store)) spares.set(store, key);
    else spareForNone = key;
  }

  /* The secret that says "this browser" to the server: seats are held by it.
     Made once and kept. It is only ever replaced when what is stored is
     plainly not a key; a store that cannot be read is left alone. */
  function deviceKey(storage, crypto) {
    const store = pickStorage(storage);
    const got = rawRead(store, KEY_DEVICE);
    if (got.ok && got.text !== null) {
      const kept = parse(got.text);
      const key = isRecord(kept) ? kept.key : kept;
      if (typeof key === 'string' && KEY_SHAPE.test(key)) return key;
    }
    const key = spareOf(store) || freshKey(crypto === undefined ? ownCrypto() : crypto);
    if (!(got.ok && rawWrite(store, KEY_DEVICE, JSON.stringify({ key })))) keepSpare(store, key);
    return key;
  }

  /* ---------- Recent online tables ---------- */

  // Whatever is stored, what comes out is a clean list: real codes, each once, newest first.
  function tidyRooms(list) {
    const out = [];
    if (!Array.isArray(list)) return out;
    for (const r of list) {
      if (out.length >= ROOMS_MAX) break;
      if (!isRecord(r) || !T.isCode(r.id) || out.some(x => x.id === r.id)) continue;
      out.push({ id: r.id, at: typeof r.at === 'number' && isFinite(r.at) ? r.at : 0 });
    }
    return out;
  }

  function rooms(storage) {
    return tidyRooms(parse(rawRead(pickStorage(storage), KEY_ROOMS).text));
  }

  function remember(storage, id, at) {
    const store = pickStorage(storage);
    const got = rawRead(store, KEY_ROOMS);
    const list = tidyRooms(parse(got.text));
    if (!T.isCode(id)) return list;
    const when = typeof at === 'number' && isFinite(at) ? at : Date.now();
    const next = [{ id, at: when }].concat(list.filter(r => r.id !== id)).slice(0, ROOMS_MAX);
    // A list that could not be read is not replaced by a shorter one.
    if (got.ok) rawWrite(store, KEY_ROOMS, JSON.stringify(next));
    return next;
  }

  function forget(storage, id) {
    const store = pickStorage(storage);
    const got = rawRead(store, KEY_ROOMS);
    const list = tidyRooms(parse(got.text));
    const next = list.filter(r => r.id !== id);
    if (got.ok && next.length !== list.length) {
      if (next.length) rawWrite(store, KEY_ROOMS, JSON.stringify(next));
      else drop(store, KEY_ROOMS);
    }
    return next;
  }

  /* ---------- Codes and addresses ---------- */

  function symbols(rng, n) {
    const roll = typeof rng === 'function' ? rng : fairDice(ownCrypto()) || Math.random;
    const letters = T.CODE_ALPHABET;
    let s = '';
    for (let i = 0; i < n; i++) {
      const k = Math.floor(roll() * letters.length);
      // Dice that roll out of range still give a letter.
      s += letters[k >= 0 && k < letters.length ? k : 0];
    }
    return s;
  }
  const code = rng => symbols(rng, CODE_LENGTH);

  function serviceUrl(loc) {
    const l = loc === undefined ? (typeof location !== 'undefined' ? location : null) : loc;
    if (l && l.hostname === PAGES_HOST) return SERVICE;
    if (l && typeof l.href === 'string' && typeof URL === 'function') {
      try {
        return new URL(SERVICE_PATH, l.href).href;
      } catch (e) { /* an address that cannot be worked out is asked for as it stands */ }
    }
    return SERVICE_PATH;
  }

  /* ---------- What both kinds of link share ---------- */

  /* The link itself and the people listening to it. A listener is never
     called from inside the call that changed something: the news waits until
     that call has returned, and several changes made together are told once. */
  function newLink(kind, env) {
    /* `games`: what a closed table still owed this device (finished games it
       sat through to the end), handed over with the table's "gone". */
    const link = { kind, id: '', view: null, status: 'connecting', error: null, games: [] };
    const subs = [];
    let silent = false;
    let due = false;

    function tell() {
      if (silent || due) return;
      due = true;
      Promise.resolve().then(() => {
        due = false;
        for (const sub of subs.slice()) {
          if (silent) return;
          if (!sub.live) continue;
          try {
            sub.fn(link);
          } catch (e) {
            env.log(e);
          }
        }
      });
    }

    link.on = fn => {
      if (typeof fn !== 'function') return () => {};
      const sub = { fn, live: true };
      subs.push(sub);
      return () => {
        sub.live = false;
        const k = subs.indexOf(sub);
        if (k >= 0) subs.splice(k, 1);
      };
    };

    return {
      link,
      tell,
      hush() {
        silent = true;
        subs.length = 0;
      },
    };
  }

  /* A number for each request that changes the table, so the table can tell
     one sent twice from two. The part before the dot is this page's own; the
     count after it only ever goes up, which is how the server knows a copy
     the network held back from the request that came after it. */
  function midMaker(env) {
    const stamp = Math.max(0, Math.floor(env.now()) || 0).toString(36) + symbols(env.dice, 6);
    let n = 0;
    return () => stamp + '.' + (++n).toString(36);
  }

  /* ---------- A table kept on this device ---------- */

  /* Is this a table this file could have stored? Checked before anything is
     built on it: a table from an older release, or one cut short by a full
     disk, would otherwise fail later with cards on the screen. */
  function sound(table) {
    try {
      if (!isRecord(table) || table.proto !== T.PROTO || table.host !== HERE) return false;
      if (typeof table.id !== 'string' || !table.id) return false;
      if (!Array.isArray(table.seats) || table.seats.length !== 4) return false;
      for (const s of table.seats) {
        if (!isRecord(s) || typeof s.name !== 'string' || !s.name) return false;
        if (s.kind === 'human' ? s.owner !== HERE : s.kind !== 'bot') return false;
      }
      if (!isRecord(table.rules) || !isInt(table.version) || !isInt(table.seq) || !isInt(table.gameNo)) return false;
      if (!Array.isArray(table.events) || !isRecord(table.est) || !isRecord(table.moves)) return false;
      const g = table.game;
      // A table on one device is dealt the moment it is made: it is never still waiting.
      if (!isRecord(g) || ['bid', 'nest', 'play', 'scored', 'over'].indexOf(g.phase) < 0) return false;
      if (!Array.isArray(g.hands) || g.hands.length !== 4 || !g.hands.every(h => Array.isArray(h) && h.every(isInt))) return false;
      if (!Array.isArray(g.scores) || g.scores.length !== 2 || !Array.isArray(g.log)) return false;
      for (const k of ['nest', 'buried', 'trick', 'tricks', 'passed', 'said', 'taken']) if (!Array.isArray(g[k])) return false;
      const who = T.actor(table);
      if (g.phase === 'bid' || g.phase === 'nest' || g.phase === 'play') {
        if (!isInt(who) || who < 0 || who > 3) return false;
      }
      const v = T.view(table, HERE);
      return v.member === true && v.host === true;
    } catch (e) {
      return false;
    }
  }

  // One table per browser, so one link to it: a second one takes over from the first.
  let keeper = null;

  function localLink(env, table, storedText) {
    const made = newLink('local', env);
    const link = made.link;
    const nextMid = midMaker(env);
    let stopped = false;
    // The text this link believes is in storage. Null when it does not know.
    let kept = storedText;
    let timer = null;
    let thinking = false;
    let stumbles = 0;

    link.id = table.id;
    link.status = 'ok';
    link.view = T.view(table, HERE);

    const halted = () => stopped || link.status === 'gone';
    const haltedError = () => (stopped ? new LinkError('STOPPED') : asError(link.error));

    function quiet() {
      if (timer !== null) env.clearTimeout(timer);
      timer = null;
      thinking = false;
      unlisten(env.win, 'storage', onStorage);
      if (keeper === handle) keeper = null;
    }

    function giveWay() {
      if (halted()) return;
      link.status = 'gone';
      link.error = plainError('ROOM_GONE', MESSAGES.ELSEWHERE);
      quiet();
      made.tell();
    }
    const handle = { storage: env.storage, giveWay };

    /* Two tabs on one stored table would each deal and each let the bots
       play, and the last to save would win. So before changing anything the
       link looks at what is stored: if it is not what this link put there,
       another tab has the table now and this one steps aside. */
    const freezerKey = 'localOnly:playedRookFreezer';
    function parked() {
      const frozen = parse(rawRead(env.storage, freezerKey).text);
      return Array.isArray(frozen) && frozen.some(row => row && row.kind === 'shared' &&
        row.state && row.state.id === table.id && row.state.gameNo === table.gameNo);
    }
    function taken() {
      if (kept === null) return false;
      const got = rawRead(env.storage, KEY_TABLE);
      if (!got.ok || got.text === kept || (got.text === null && !parked())) return false;
      giveWay();
      return true;
    }
    function onStorage(e) {
      if (!e || e.key !== KEY_TABLE || e.newValue === kept || (e.newValue === null && !parked())) return;
      giveWay();
    }

    function save() {
      const text = JSON.stringify(table);
      if (rawWrite(env.storage, KEY_TABLE, text)) kept = text;
    }

    // The table changed: show it, keep it, tell everyone, and see whether a bot is up.
    function commit() {
      stumbles = 0;
      link.error = null;
      link.view = T.view(table, HERE);
      save();
      made.tell();
      bots();
    }

    function refused(e) {
      let err;
      if (e instanceof T.TableError) {
        err = new LinkError(e.code, e.message);
      } else {
        env.log(e);
        err = new LinkError('UNAVAILABLE');
      }
      link.error = plainError(err.code, err.message);
      made.tell();
      return err;
    }

    function attempt(change) {
      return new Promise((resolve, reject) => {
        if (halted()) return reject(haltedError());
        if (taken()) return reject(haltedError());
        let changed;
        try {
          changed = change();
        } catch (e) {
          return reject(refused(e));
        }
        if (changed) commit();
        resolve(link.view);
      });
    }

    /* ----- bots ----- */

    function botUp() {
      try {
        return T.botTurn(table) >= 0;
      } catch (e) {
        return false;
      }
    }

    /* One bot move at a time, each on a timer of its own, so a tap is never
       stuck behind a bot that is thinking. */
    function bots() {
      if (halted() || thinking || stumbles > 2 || !botUp()) return;
      thinking = true;
      timer = env.setTimeout(plan, stumbles ? BOT_PAUSE_MS : 0);
    }

    function plan() {
      timer = null;
      if (halted()) return;
      let p;
      try {
        const seat = T.botTurn(table);
        if (seat < 0) {
          thinking = false;
          return;
        }
        // Thinking has failed twice: a plan with nothing worked out makes the plainest legal move.
        p = stumbles > 1 ? { seat, phase: table.game.phase, job: null } : T.botPlan(table, env.dice, env.ai);
      } catch (e) {
        return stumble(e);
      }
      work(p, table.version);
    }

    function work(p, version) {
      timer = null;
      if (halted()) return;
      // Someone moved or the seats changed while the bot was thinking: what it worked out is about another table.
      if (table.version !== version) {
        thinking = false;
        return bots();
      }
      let moved;
      try {
        if (p.job && !p.job.done) p.job.step(SLICE_MS);
        if (p.job && !p.job.done) {
          timer = env.setTimeout(() => work(p, version), 0);
          return;
        }
        if (taken()) return;
        moved = T.botCommit(table, p, env.now(), env.dice);
      } catch (e) {
        return stumble(e);
      }
      if (!moved) return stumble(new Error('A bot move did not land.'));
      thinking = false;
      commit();
    }

    /* A bot that falls over must not leave people looking at a table that
       will not move. The table undoes a move that failed half way, so there
       is nothing to tidy: wait a moment and try again, then settle for the
       plainest move. If even that fails the host can still seat a person in
       the bot's place, which starts all this afresh. */
    function stumble(e) {
      env.log(e);
      thinking = false;
      stumbles += 1;
      if (stumbles > 2) {
        link.error = plainError('UNAVAILABLE', MESSAGES.BOT_STUCK);
        made.tell();
        return;
      }
      bots();
    }

    /* ----- the surface ----- */

    link.act = action => attempt(() => {
      if (!isRecord(action)) throw new T.TableError('BAD_REQUEST');
      return T.act(table, HERE, Object.assign({}, action, { mid: nextMid() }), env.now(), env.rng);
    });
    link.setSeat = (seat, change) => attempt(() => {
      // Nobody else can reach a table that lives in this browser.
      if (isRecord(change) && change.kind === 'open') throw new T.TableError('BAD_REQUEST', MESSAGES.NO_OPEN_SEATS);
      return T.setSeat(table, HERE, seat, change, env.now());
    });
    // Everyone is seated and the cards are out from the start.
    link.join = () => attempt(() => false);
    link.start = () => attempt(() => false);
    link.leave = () => Promise.reject(new LinkError('BAD_REQUEST', MESSAGES.NO_LEAVING));
    link.park = saveEntry => {
      if (halted() || taken() || !table.game || table.game.phase === 'over') return false;
      saveEntry(JSON.parse(JSON.stringify(table)));
      if (taken()) return false;
      env.storage.removeItem(KEY_TABLE);
      link.stop();
      return true;
    };

    link.close = () => new Promise((resolve, reject) => {
      if (stopped) return reject(new LinkError('STOPPED'));
      if (link.status === 'gone') return resolve();
      // Only this link's own table is removed, not one another tab has since put there.
      const got = rawRead(env.storage, KEY_TABLE);
      if (kept === null || !got.ok || got.text === null || got.text === kept) drop(env.storage, KEY_TABLE);
      link.status = 'gone';
      link.error = plainError('ROOM_GONE', MESSAGES.CLOSED);
      quiet();
      made.tell();
      resolve();
    });
    link.stop = () => {
      if (stopped) return;
      stopped = true;
      made.hush();
      quiet();
    };

    if (keeper && keeper.storage === env.storage) keeper.giveWay();
    keeper = handle;
    listen(env.win, 'storage', onStorage);
    bots();
    return link;
  }

  /* The table in progress on this device, or null. A stored table that
     cannot be used is removed, so it is not found broken again every time. */
  function local(opts) {
    try {
      const env = surroundings(opts);
      const got = rawRead(env.storage, KEY_TABLE);
      // Storage that will not answer is not an empty one: leave what may be there alone.
      if (!got.ok || got.text === null) return null;
      const table = parse(got.text);
      if (!sound(table)) {
        drop(env.storage, KEY_TABLE);
        return null;
      }
      return localLink(env, table, got.text);
    } catch (e) {
      return null;
    }
  }

  /* A new table on this device, dealt and ready. Throws a LinkError (the
     table's own code and message) when the seats will not do. It replaces
     whatever table was stored before. */
  function newLocal(o, opts) {
    const env = surroundings(opts);
    const want = o || {};
    if (Array.isArray(want.seats) && want.seats.some(s => isRecord(s) && s.kind === 'open')) {
      throw new LinkError('BAD_REQUEST', MESSAGES.NO_OPEN_SEATS);
    }
    let table;
    try {
      const now = env.now();
      table = T.create({ id: 'L' + symbols(env.rng, 8), host: HERE, seats: want.seats, mustWinByBid: want.mustWinByBid === true, now });
      T.start(table, HERE, now, env.rng);
    } catch (e) {
      if (e instanceof T.TableError) throw new LinkError(e.code, e.message);
      throw e;
    }
    // An earlier link to the old table steps aside before the new one is written over it.
    if (keeper && keeper.storage === env.storage) keeper.giveWay();
    const text = JSON.stringify(table);
    return localLink(env, table, rawWrite(env.storage, KEY_TABLE, text) ? text : null);
  }

  /* ---------- A table kept by the server ---------- */

  function isView(v, id) {
    return isRecord(v) && v.id === id && isInt(v.version) && typeof v.phase === 'string' &&
      Array.isArray(v.seats) && v.seats.length === 4 && Array.isArray(v.events);
  }

  const DOWN = { kind: 'down', code: '', message: '' };

  /* What an answer means. There are only three things it can be:
       ok       the table service said yes
       refused  the table service said no, in its own words, and means it
       down     anything else: no answer, half an answer, a busy server, or
                a page from something that is not the table service at all */
  /* The finished games a closed table hands over with its "gone": only
     well-formed ones, only of this table, and only a few. */
  function owedGames(data, id) {
    if (!Array.isArray(data.games)) return [];
    return data.games.filter(g => isRecord(g) && g.id === id && g.phase === 'over' && typeof g.gameId === 'string' && g.gameId).slice(0, GAMES_MAX);
  }

  function judge(status, text, id, bare) {
    const data = parse(text);
    if (!isRecord(data)) return DOWN;
    if (status === 200 && !has(data, 'error')) {
      if (isView(data.view, id)) return { kind: 'ok', view: data.view };
      // Leaving or closing a table that is no longer there: done, with nothing to show.
      if (bare && data.ok === true && data.view == null) return { kind: 'ok', view: null, games: owedGames(data, id) };
      return DOWN;
    }
    const e = isRecord(data.error) ? data.error : null;
    if (!e || typeof e.code !== 'string' || !has(CODES, e.code)) return DOWN;
    const message = typeof e.message === 'string' && e.message ? e.message.slice(0, 300) : MESSAGES[e.code] || e.code;
    // Too many requests, or the service having a bad moment: both pass.
    if (e.code === 'RATE_LIMITED' || e.code === 'UNAVAILABLE') return { kind: 'down', code: e.code, message };
    // The server has no store to keep tables in. Asking again will not give it one.
    if (e.code === 'NOT_CONFIGURED') return { kind: 'refused', code: e.code, message };
    if (status >= 400 && status < 500) {
      return e.code === 'ROOM_GONE' ? { kind: 'refused', code: e.code, message, games: owedGames(data, id) } : { kind: 'refused', code: e.code, message };
    }
    return { kind: 'down', code: e.code, message };
  }

  /* One request. `done` always resolves, with one of the three answers above
     or { kind: 'aborted' }. The time limit is kept here and not left to the
     network: a request that never comes back is over when the limit says so. */
  function post(env, body, ms, bare) {
    let settle;
    const done = new Promise(resolve => {
      settle = resolve;
    });
    let over = false;
    let timer = null;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const hangUp = () => {
      if (!ctrl) return;
      try {
        ctrl.abort();
      } catch (e) { /* already gone */ }
    };
    const end = out => {
      if (over) return;
      over = true;
      if (timer !== null) env.clearTimeout(timer);
      timer = null;
      settle(out);
    };
    timer = env.setTimeout(() => {
      timer = null;
      end(DOWN);
      hangUp();
    }, ms);
    try {
      /* Sent as plain text so a browser does not first ask the server's
         permission (a second request for every one) when the page is served
         from another host. */
      const init = { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body), cache: 'no-store' };
      if (ctrl) init.signal = ctrl.signal;
      Promise.resolve(env.fetch(env.url, init))
        .then(res => Promise.resolve(res.text()).then(text => judge(res.status, text, body.id, bare)))
        .then(end, () => end(DOWN));
    } catch (e) {
      end(DOWN);
    }
    return {
      done,
      abort() {
        end({ kind: 'aborted' });
        hangUp();
      },
    };
  }

  // 1, 2, 4, then 8 seconds, each a little longer by chance so a whole table does not retry in step.
  function backoff(env, fails) {
    const base = BACKOFF_MS[Math.min(Math.max(fails, 1), BACKOFF_MS.length) - 1];
    let r = 0;
    try {
      r = env.dice();
    } catch (e) { /* no dice, no spread */ }
    return base + Math.floor((r >= 0 && r < 1 ? r : 0) * base * 0.25);
  }

  function netLink(env, id, key, seed) {
    const made = newLink('net', env);
    const link = made.link;
    const nextMid = midMaker(env);
    let stopped = false;
    // The read in flight, the timer for the next one, and how many have failed in a row.
    let reading = null;
    let readTimer = null;
    let readFails = 0;
    // The timer is waiting out a failure (and not just keeping a polite gap).
    let readRetry = false;
    // The next read asks how the table stands right now instead of waiting for news.
    let fresh = true;
    // When the table last changed in this page's sight, or the page was last used. An idle table is read less often.
    let stirredAt = env.now();
    // The timer is the pause between two looks at an idle table (and not a gap or a retry).
    let dozing = false;
    // This table is on the device's list of recent tables.
    let listed = false;
    // Requests that change the table, in the order they were asked. One is sent at a time.
    const queue = [];
    let writing = null;

    link.id = id;

    const halted = () => stopped || link.status === 'gone';
    const hidden = () => !!env.doc && env.doc.hidden === true;
    /* Whether a page in the background keeps looking in: only for a person
       with a seat at a game that is still being played (the lobby included,
       since the start may put them first to bid). A finished table, or one
       this device only looks at, waits until it is shown again. */
    function watchedHidden() {
      const v = link.view;
      return !!v && v.phase !== 'over' && Array.isArray(v.seats) && v.seats.some(seat => isRecord(seat) && seat.mine === true);
    }
    // The pause between two looks at a table nobody is doing anything at.
    const dozeGap = idle => (idle >= LONG_IDLE_MS ? LONG_DOZE_GAP_MS : DOZE_GAP_MS);
    // In the background with nothing on the way: the next plain look, if this table is worth one.
    function lookInLater() {
      if (halted() || reading || readTimer !== null || !hidden() || !watchedHidden()) return;
      const idle = env.now() - stirredAt;
      readIn(idle >= IDLE_AFTER_MS ? dozeGap(idle) : HIDDEN_GAP_MS, false, true);
    }

    /* ----- the view and the state of the line ----- */

    /* The only way a view gets in. Answers arrive out of order (a read that
       was waiting, the answer to a move, a retry of either), and an older one
       must never undo a newer one. */
    function take(view) {
      if (!view || (link.view && !(view.version > link.view.version))) return false;
      link.view = view;
      stirredAt = env.now();
      if (!view.member) {
        listed = false;
      } else if (!listed) {
        listed = true;
        remember(env.storage, id, env.now());
      }
      // A move made just before the page was put away may have started a game: keep an eye on it.
      lookInLater();
      made.tell();
      return true;
    }

    function heard() {
      readFails = 0;
      if (link.status === 'ok') return;
      link.status = 'ok';
      made.tell();
    }

    function lost() {
      if (link.status === 'offline') return;
      link.status = 'offline';
      made.tell();
    }

    function quiet() {
      if (readTimer !== null) env.clearTimeout(readTimer);
      readTimer = null;
      const r = reading;
      reading = null;
      if (r) r.abort();
      unlisten(env.doc, 'visibilitychange', onVisibility);
      unlisten(env.win, 'online', onWake);
      unlisten(env.win, 'offline', onOffline);
      unlisten(env.win, 'pageshow', onWake);
    }

    // Leaving or closing a table that is no longer there is done already.
    const moot = op => (op === 'leave' || op === 'close') && !stopped && link.status === 'gone' && !!link.error && link.error.code === 'ROOM_GONE';

    // Every request still waiting is answered now: nothing more will be sent.
    function dropWrites(makeError) {
      const all = (writing ? [writing] : []).concat(queue.splice(0));
      writing = null;
      for (const w of all) {
        if (w.timer !== null) env.clearTimeout(w.timer);
        w.timer = null;
        const call = w.call;
        w.call = null;
        if (call) call.abort();
        if (moot(w.op)) w.resolve(link.view);
        else w.reject(makeError());
      }
    }

    /* The table is closed, or this page can never reach it. Only the table
       service's own "gone" takes it off the list of recent tables. */
    function goGone(error, lose, games) {
      if (halted()) return;
      link.status = 'gone';
      link.error = plainError(error.code, error.message);
      // Before anyone is told, so the page can file them as it deals with the table being gone.
      link.games = Array.isArray(games) ? games : [];
      if (lose) {
        listed = false;
        forget(env.storage, id);
      }
      quiet();
      dropWrites(() => asError(link.error));
      made.tell();
    }

    /* ----- reading ----- */

    function readIn(ms, retry, doze) {
      if (readTimer !== null) env.clearTimeout(readTimer);
      readRetry = !!retry;
      dozing = !!doze;
      readTimer = env.setTimeout(() => {
        readTimer = null;
        read();
      }, ms);
    }

    /* The loop that keeps the view current. Each read asks the server to
       hold the request until the table changes, so news arrives the moment
       there is any. A table that has long been idle is not worth a held
       request: it is asked how it stands, and asked again after a pause.
       A page in the background holds nothing open either: it asks plainly
       every few seconds while its person has a game going, and not at all
       otherwise (see watchedHidden). */
    function read() {
      if (readTimer !== null) env.clearTimeout(readTimer);
      readTimer = null;
      dozing = false;
      if (halted() || reading) return;
      const away = hidden();
      if (away && !watchedHidden()) return;
      const since = link.view ? link.view.version : null;
      const idle = env.now() - stirredAt;
      const asleep = idle >= IDLE_AFTER_MS;
      const waits = !away && !fresh && since !== null && !asleep;
      const body = { proto: T.PROTO, op: 'read', id, key };
      if (waits) {
        body.since = since;
        body.wait = WAIT_SECONDS;
      }
      const began = env.now();
      const call = post(env, body, waits ? WAIT_TIMEOUT_MS : CALL_TIMEOUT_MS, false);
      reading = call;
      call.done.then(out => {
        // Replaced or dropped in the meantime: whoever did that has already said what happens next.
        if (reading !== call) return;
        reading = null;
        if (halted()) return;
        if (out.kind === 'ok' && out.view) {
          fresh = false;
          const news = since === null || out.view.version > since;
          take(out.view);
          heard();
          wakeWrite();
          if (hidden()) {
            if (watchedHidden()) readIn(asleep && !news ? dozeGap(idle) : HIDDEN_GAP_MS, false, true);
          } else if (waits && !news) {
            const spent = env.now() - began;
            readIn(Math.min(QUIET_GAP_MS, Math.max(0, QUIET_GAP_MS - (spent > 0 ? spent : 0))));
          } else if (asleep && !news) {
            readIn(dozeGap(idle), false, true);
          } else {
            read();
          }
        } else if (out.kind === 'refused') {
          // A read is refused only when there is nothing here for this page to read, now or later.
          goGone(out, out.code === 'ROOM_GONE', out.games);
        } else if (out.kind !== 'aborted') {
          readFails += 1;
          lost();
          readIn(backoff(env, readFails), true);
        }
      });
    }

    // Ask now how the table stands, dropping whatever read was under way.
    function refresh() {
      if (halted()) return;
      fresh = true;
      const r = reading;
      reading = null;
      if (r) r.abort();
      read();
    }

    // The line just worked for a move: a read that was waiting out a failure can go at once.
    function wakeRead() {
      if (!halted() && !reading && readTimer !== null && readRetry) read();
    }

    /* ----- changing the table ----- */

    function write(op, extra) {
      return new Promise((resolve, reject) => {
        if (stopped) return reject(new LinkError('STOPPED'));
        if (moot(op)) return resolve(link.view);
        if (link.status === 'gone') return reject(asError(link.error));
        queue.push({ op, body: Object.assign({ proto: T.PROTO, op, id, key }, extra), resolve, reject, fails: 0, call: null, timer: null, doubt: null });
        // Somebody is at this screen: whatever follows should be heard of at once.
        stirredAt = env.now();
        if (dozing) read();
        pump();
      });
    }

    function pump() {
      if (writing || halted() || !queue.length) return;
      writing = queue.shift();
      stampMove(writing);
      send(writing);
    }

    /* A move is made looking at a table, and says which: `at` is the number
       of the next thing to happen there. Should a copy of the request turn up
       after the table has moved on (a pass, say, arriving in the next hand)
       the server refuses it instead of taking it for a new move. It is
       written in once, when the request is first sent, and is by then about
       the table as this device's own earlier requests have left it. */
    function stampMove(w) {
      const a = w.op === 'act' ? w.body.action : null;
      if (!a || a.at !== undefined || !link.view || !isInt(link.view.seq)) return;
      w.body.action = Object.assign({}, a, { at: link.view.seq });
    }

    /* Sends the request at the head of the queue, and sends it again, word
       for word, until the table service answers. Sending twice is safe:
       every request carries its number, and the server does nothing for a
       number it has already acted on. */
    function send(w) {
      if (w.timer !== null) env.clearTimeout(w.timer);
      w.timer = null;
      if (writing !== w || halted()) return;
      const old = w.call;
      w.call = null;
      if (old) old.abort();
      const call = post(env, w.body, CALL_TIMEOUT_MS, w.op === 'leave' || w.op === 'close');
      w.call = call;
      call.done.then(out => {
        if (w.call !== call) return;
        w.call = null;
        if (writing !== w || halted()) return;
        if (out.kind === 'ok') {
          writing = null;
          landed(w, out);
        } else if (out.kind === 'refused') {
          writing = null;
          turnedDown(w, out);
        } else if (out.kind !== 'aborted') {
          w.fails += 1;
          lost();
          w.timer = env.setTimeout(() => send(w), backoff(env, w.fails));
          return;
        }
        pump();
      });
    }

    // A move that was waiting out a failure goes again now.
    function wakeWrite() {
      if (writing && writing.timer !== null) send(writing);
    }

    function landed(w, out) {
      if (out.view) take(out.view);
      heard();
      if (w.doubt) {
        // The fresh look that settles a doubtful "start" (see turnedDown).
        if (link.view && link.view.phase !== 'lobby') w.resolve(link.view);
        else decline(w, w.doubt);
        wakeRead();
        return;
      }
      if (w.op === 'leave' || w.op === 'close') {
        listed = false;
        forget(env.storage, id);
      }
      if (link.error) {
        link.error = null;
        made.tell();
      }
      w.resolve(link.view);
      if (w.op === 'close') goGone(plainError('ROOM_GONE', MESSAGES.CLOSED), true, out.games);
      // Left a table that had already closed.
      else if (w.op === 'leave' && !out.view) goGone(plainError('ROOM_GONE'), true, out.games);
      else wakeRead();
    }

    // A plain no: the request is over, the person is told why, and the view is brought up to date.
    function decline(w, error) {
      link.error = plainError(error.code, error.message);
      made.tell();
      w.reject(asError(error));
      refresh();
    }

    function turnedDown(w, out) {
      if (out.code === 'ROOM_GONE' || out.code === 'UPDATE' || out.code === 'NOT_CONFIGURED') {
        // This request and every one queued behind it get the same answer.
        writing = w;
        goGone(out, out.code === 'ROOM_GONE', out.games);
        return;
      }
      /* "Start" is the one request the server refuses when it has already
         been done. If the first answer was lost, the retry is told the game
         has started, which is what was wanted. So before believing that
         refusal, look at the table: a game under way means the start landed. */
      if (w.op === 'start' && out.code === 'NOT_READY' && !w.doubt) {
        w.doubt = plainError(out.code, out.message);
        w.body = { proto: T.PROTO, op: 'read', id, key };
        w.fails = 0;
        writing = w;
        send(w);
        return;
      }
      decline(w, out);
    }

    /* ----- the screen going away and coming back ----- */

    /* A phone in a pocket should not hold a request open. The held read is
       hung up when the page is hidden; from then on the table is only looked
       in on plainly, and only while this device has a game going there (see
       read). The moment the page is shown it takes a fresh look and goes
       back to held reads. Moves already on their way are left to finish. */
    function onVisibility() {
      if (halted()) return;
      if (hidden()) {
        if (readTimer !== null) env.clearTimeout(readTimer);
        readTimer = null;
        const r = reading;
        reading = null;
        if (r) r.abort();
        lookInLater();
        return;
      }
      onWake();
    }

    /* The browser knows the connection has gone before any request does: a
       held read would otherwise go on looking fine for up to half a minute.
       Nothing is hung up (the browser can be wrong, and a request that does
       come back puts the line right); 'online' takes a fresh look. */
    function onOffline() {
      if (halted()) return;
      lost();
    }

    function onWake(e) {
      if (halted()) return;
      // The first showing of a page is not a return to it: the read that began with the link is still good.
      if (e && e.type === 'pageshow' && e.persisted === false) return;
      if (writing) {
        // Back on a network: a request sent over the old one will never be answered.
        if (writing.timer !== null || (e && e.type === 'online')) send(writing);
      }
      if (hidden()) return;
      readFails = 0;
      stirredAt = env.now();
      refresh();
    }

    /* ----- the surface ----- */

    link.act = action => {
      if (!isRecord(action)) return Promise.reject(new LinkError('BAD_REQUEST'));
      return write('act', { action: Object.assign({}, action, { mid: nextMid() }) });
    };
    link.join = (seat, name) => write('join', { seat, name, mid: nextMid() });
    link.setSeat = (seat, change) => write('seat', { seat, change, mid: nextMid() });
    link.start = () => write('start', { mid: nextMid() });
    link.leave = () => write('leave', { mid: nextMid() });
    // Closing needs no number: a table that is gone cannot be closed twice.
    link.close = () => write('close', {});
    link.stop = () => {
      if (stopped) return;
      stopped = true;
      made.hush();
      quiet();
      dropWrites(() => new LinkError('STOPPED'));
    };

    if (!T.isCode(id) || typeof key !== 'string' || !KEY_SHAPE.test(key)) {
      // Never sent, never stored, never retried: a mistyped code is just told so.
      link.status = 'gone';
      link.error = plainError('BAD_REQUEST', T.isCode(id) ? MESSAGES.BAD_KEY : MESSAGES.BAD_CODE);
      return link;
    }
    listen(env.doc, 'visibilitychange', onVisibility);
    listen(env.win, 'online', onWake);
    listen(env.win, 'offline', onOffline);
    listen(env.win, 'pageshow', onWake);
    if (seed) {
      // The answer to "create" is already a first view.
      fresh = false;
      link.status = 'ok';
      take(seed);
    }
    read();
    return link;
  }

  // People type codes in whatever case their keyboard is in.
  const tidyCode = id => (typeof id === 'string' ? id.trim().toUpperCase() : '');

  /* The line to an online table this device knows the code of. It starts
     reading at once; link.view is null until the first answer. */
  function net(o, opts) {
    const want = o || {};
    return netLink(surroundings(opts), tidyCode(want.id), want.key, null);
  }

  /* Sets up a new online table and resolves with the line to it. The code is
     chosen here, so asking again after a lost answer finds the same table
     instead of making a second one. */
  function createNet(o, opts) {
    const env = surroundings(opts);
    const want = o || {};
    return new Promise((resolve, reject) => {
      if (typeof want.key !== 'string' || !KEY_SHAPE.test(want.key)) return reject(new LinkError('BAD_REQUEST', MESSAGES.BAD_KEY));
      const mustWinByBid = want.mustWinByBid === true;
      // The server runs the same check. Doing it here says "that name is taken" without a network.
      try {
        T.create({ id: 'CHECK', host: HERE, seats: want.seats, mustWinByBid });
      } catch (e) {
        if (e instanceof T.TableError) return reject(new LinkError(e.code, e.message));
        return reject(e);
      }
      let id = code(env.rng);
      let codes = 1;
      let fails = 0;
      const attempt = () => {
        /* Every try for one code is the same request, so a try whose answer
           was lost and a later one meet at the same table: the server hands
           its own host the table again. Only a new code (after CODE_TAKEN)
           is a new table. */
        post(env, { proto: T.PROTO, op: 'create', id, key: want.key, seats: want.seats, mustWinByBid }, QUICK_TIMEOUT_MS, false).done.then(out => {
          if (out.kind === 'ok' && out.view) return resolve(netLink(env, id, want.key, out.view));
          if (out.kind === 'refused' && out.code === 'CODE_TAKEN' && codes < CODE_TRIES) {
            codes += 1;
            fails = 0;
            id = code(env.rng);
            return attempt();
          }
          if (out.kind === 'refused') return reject(new LinkError(out.code, out.message));
          /* Nobody is at this table yet, so there is no reason to keep
             trying for ever: a few goes, then the person is told. */
          fails += 1;
          if (out.code === 'RATE_LIMITED' || fails >= CREATE_TRIES) return reject(new LinkError(out.code || 'OFFLINE', out.message || MESSAGES.OFFLINE));
          env.setTimeout(attempt, backoff(env, fails));
          return undefined;
        });
      };
      attempt();
    });
  }

  /* One look at an online table without sitting down at it: no waiting
     read, no listeners, nothing remembered. Resolves (never rejects) with
       { view }                  the table as the service shows it to this device
       { gone: true, games }     closed or expired; `games` is what it still owed
                                 this device (finished games it sat through), else []
       { error: { code, message } }  anything else, OFFLINE included
     A line that is down is tried once more after a moment. The page uses it
     at start-up to file games this phone missed. */
  function peek(o, opts) {
    return new Promise(resolve => {
      try {
        const env = surroundings(opts);
        const want = o || {};
        const id = tidyCode(want.id);
        if (!T.isCode(id)) return resolve({ error: plainError('BAD_REQUEST', MESSAGES.BAD_CODE) });
        if (typeof want.key !== 'string' || !KEY_SHAPE.test(want.key)) return resolve({ error: plainError('BAD_REQUEST', MESSAGES.BAD_KEY) });
        let tries = 0;
        const look = () => {
          tries += 1;
          post(env, { proto: T.PROTO, op: 'read', id, key: want.key }, QUICK_TIMEOUT_MS, false).done.then(out => {
            if (out.kind === 'ok' && out.view) return resolve({ view: out.view });
            if (out.kind === 'refused') {
              return resolve(out.code === 'ROOM_GONE' ? { gone: true, games: out.games || [] } : { error: plainError(out.code, out.message) });
            }
            if (out.code !== 'RATE_LIMITED' && tries < PEEK_TRIES) {
              env.setTimeout(look, backoff(env, tries));
              return undefined;
            }
            return resolve({ error: plainError(out.code || 'OFFLINE', out.message || MESSAGES.OFFLINE) });
          }).catch(() => resolve({ error: plainError('UNAVAILABLE') }));
        };
        look();
      } catch (e) {
        resolve({ error: plainError('UNAVAILABLE') });
      }
      return undefined;
    });
  }

  const api = {
    LinkError,
    local, newLocal, net, createNet, peek,
    deviceKey, rooms, remember, forget, code, api: serviceUrl,
  };
  if (node) module.exports = api;
  else root.Link = api;
})(typeof self !== 'undefined' ? self : this);

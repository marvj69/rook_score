"use strict";

/* The referee for online tables ("Play with friends").

   A table that is shared between phones is kept here, on the server, because
   it holds the whole deck: no phone may be trusted with the other hands. The
   rules themselves live in play/table.js, the same file a phone runs for a
   pass-and-play table. This file only decides who is asking, loads the table,
   lets Table change it, saves it, and answers with what that device may see.

   It knows nothing about HTTP (api/friend-room.js does that) and nothing
   about Firestore beyond the small store interface below, so the whole
   referee can be run in memory by the tests and by a local dev server.

   THE STORE

     get(id) -> Promise<{ json, version, expiresAt } | null>
         The stored room: `json` is the table as JSON text, `version` is
         table.version, `expiresAt` is a time in milliseconds. Null if there
         is no such room. Expired rooms are returned as they are; this file
         decides what expired means.

     update(id, fn) -> Promise<void>
         Runs `fn(current | null)` inside a transaction (or compare-and-set)
         and writes what it returns: `{ json, version, expiresAt }` to save,
         `null` to delete, `undefined` to leave the room alone. `fn` is
         synchronous and may be run more than once when two requests collide,
         so it must not keep anything from an earlier run. What `fn` throws
         comes out of `update` and nothing is written.

     watch(id, onChange, onError) -> unsubscribe
         Calls `onChange(version | null, doc | null)` soon after subscribing
         with the room as it is now, and again every time it changes or goes
         away. The first call matters: it is what catches a change that
         slipped in between a read and the subscription. `onError(err)` is
         called at most once, when the store can no longer watch; nothing
         follows it. `unsubscribe()` may be called any number of times. */

const { createHash, randomInt } = require("node:crypto");
const Table = require("../play/table.js");

const COLLECTION = "friendRooms";
// A table nobody has touched for a week is over.
const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
// Under the 30 seconds or so after which phone networks drop a quiet connection.
const MAX_WAIT_SECONDS = 25;
const KEY_PATTERN = /^[a-f0-9]{48}$/;
const OPS = new Set(["create", "read", "join", "seat", "start", "act", "leave", "close"]);

const STATUS = Object.freeze({
  BAD_REQUEST: 400,
  BAD_NAME: 400,
  ILLEGAL: 400,
  NOT_SEATED: 403,
  NOT_HOST: 403,
  ORIGIN_NOT_ALLOWED: 403,
  ROOM_GONE: 404,
  CODE_TAKEN: 409,
  SEAT_TAKEN: 409,
  NAME_TAKEN: 409,
  NOT_YOUR_TURN: 409,
  STALE: 409,
  NOT_READY: 409,
  UPDATE: 426,
  RATE_LIMITED: 429,
  NOT_CONFIGURED: 503,
  UNAVAILABLE: 503,
});

const MESSAGES = Object.freeze({
  BAD_REQUEST: "That request does not make sense.",
  ROOM_GONE: "This table has closed or expired.",
  CODE_TAKEN: "That table code is already in use.",
  NOT_HOST: "Only the person who set up the table can do that.",
  NOT_SEATED: "You do not have a seat at this table.",
  UPDATE: "This version of the game is out of date. Reload the page to update.",
  NOT_CONFIGURED: "Online tables are not set up on this server.",
  UNAVAILABLE: "Online tables are unavailable right now. Try again in a moment.",
});

/* A refusal this file makes itself (Table makes the rest, as TableErrors).
   Anything thrown that is neither is a fault of ours, never of the person
   asking, and is answered as UNAVAILABLE. */
class RoomError extends Error {
  constructor(code, message, games) {
    super(message || MESSAGES[code] || code);
    this.name = "RoomError";
    this.code = code;
    // Only on ROOM_GONE, and only for a device a closed table still owes finished games (see `owed`).
    if (Array.isArray(games) && games.length) this.games = games;
  }
}
const refuse = (code, message) => {
  throw new RoomError(code, message);
};

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const deviceOf = key => createHash("sha256").update(key).digest("hex");

/* ---------- requests that arrive twice, or late ---------- */

/* A phone asks again when it hears nothing, and the network may deliver the
   first asking after all: minutes later, after the same phone has asked for
   something else. So every request that changes a table carries a number of
   its own (`mid`; a move carries it inside the action, where Table also looks
   at it), and the table remembers, for each device, the number of the last
   request that changed anything from each page it has lately had open:

     - the same number again: that request has landed. It is answered with
       the table as it stands and changes nothing. Without this, "open this
       seat" asked twice would put out whoever sat down in between.
     - an earlier number from the same page: a copy the network held back.
       The phone has long since been answered and has moved on, so the copy
       is refused, whatever it asks.

   "Earlier" can be told because the page numbers its requests in order:
   "<something of its own>.<count in base 36>" (play/link.js). A page that is
   closed and opened again starts a count of its own, which is why the last
   few pages are remembered and not just the latest. A number that is not
   spelt that way is only ever compared for being the same. */
const MID_MAX = 40;
// Four seats, the host, and room for the people who came and went this evening.
const HEARD_MAX = 12;
// A page reloaded more often than this while a copy of its request is still on the way is not a case worth keeping for.
const PAGES_MAX = 3;

function midParts(mid) {
  const dot = mid.lastIndexOf(".");
  if (dot < 1) return null;
  const count = mid.slice(dot + 1);
  if (!/^[0-9a-z]{1,10}$/.test(count)) return null;
  return { page: mid.slice(0, dot), count: parseInt(count, 36) };
}

// Numbers that are not spelt as a count all belong to one "page" with no name.
const pageOf = mid => {
  const parts = midParts(mid);
  return parts ? parts.page : null;
};

function isEarlier(mid, last) {
  const a = midParts(mid);
  const b = midParts(last);
  return !!a && !!b && a.page === b.page && a.count < b.count;
}

// The deck is shuffled with the operating system's dice: 47 random bits (randomInt stops just
// short of 48), which can never come to 1.
const RANGE = 2 ** 47;
const cryptoRng = () => randomInt(RANGE) / RANGE;

function errorBody(code, message) {
  return { error: { code, message: message || MESSAGES[code] || code } };
}

function describe(err) {
  if (!err) return "unknown error";
  const code = err.code === undefined ? "" : ` (code ${err.code})`;
  return `${err.stack || err.message || String(err)}${code}`;
}

function createService(options = {}) {
  const store = options.store;
  if (!store || typeof store.get !== "function" || typeof store.update !== "function" || typeof store.watch !== "function") {
    throw new TypeError("createService needs a store with get, update and watch.");
  }
  const now = typeof options.now === "function" ? options.now : Date.now;
  const rng = typeof options.rng === "function" ? options.rng : cryptoRng;
  const aiRng = typeof options.aiRng === "function" ? options.aiRng : Math.random;
  // Only tests pass this: how hard the bots think.
  const aiOptions = options.aiOptions;
  const logError = typeof options.logError === "function" ? options.logError : (...args) => console.error(...args);
  /* How a quiet watch is told from a broken one. A healthy store reports the
     room as it stands within moments of subscribing. One that has not after
     `watchGraceMs` is taken to be deaf, and the wait goes on by asking again
     every `pollMs` instead, so a change is late by a couple of seconds and
     never by the whole wait. The watch is tried afresh after `deafMs`. */
  const watchGraceMs = options.watchGraceMs > 0 ? options.watchGraceMs : 3000;
  const pollMs = options.pollMs > 0 ? options.pollMs : 2000;
  const deafMs = options.deafMs >= 0 ? options.deafMs : 60000;
  let deafUntil = 0;

  const expired = doc => !(doc.expiresAt > now());
  // Past its time a room is not there, whatever the store still holds.
  const live = doc => (doc && !expired(doc) ? doc : null);

  function parse(doc) {
    const table = JSON.parse(doc.json);
    if (!isRecord(table) || !Array.isArray(table.seats) || !isRecord(table.game)) throw new Error("The stored room is not a table.");
    return table;
  }

  /* ---------- a closed table that still owes games ---------- */

  /* A finished game counts in every phone's statistics, but a phone only
     files it once it has seen the last card. One that lost its signal just
     then and comes back after the host has closed the table would find
     nothing, and its statistics would differ from the other three's. So a
     table with a finished game in it is not deleted on close: it is marked
     closed and kept until it would have expired anyway. To everyone it is a
     table that is gone, exactly as if deleted. The one difference is that an
     answer to a device that sat through the end of one of its games carries
     those games, and nothing about the table beyond them. */
  const isClosed = table => table.closed === true;
  const owed = (table, device) => Table.finished(table, device);
  // Any device at all the table still owes a game, judged by Table and not by guessing at its fields.
  function owesAnyone(table) {
    const lists = [table.final && table.final.owners, table.last && table.last.owners];
    for (const past of Array.isArray(table.past) ? table.past : []) lists.push(past && past.owners);
    const devices = new Set();
    for (const list of lists) for (const d of Array.isArray(list) ? list : []) if (typeof d === "string" && d) devices.add(d);
    for (const d of devices) if (owed(table, d).length) return true;
    return false;
  }
  // "Gone", with what is owed to this device, if anything.
  const goneFor = (table, device) => new RoomError("ROOM_GONE", MESSAGES.ROOM_GONE, table ? owed(table, device) : null);
  function goneBody(table, device) {
    const games = table ? owed(table, device) : [];
    return games.length ? { ok: true, view: null, games } : { ok: true, view: null };
  }
  /* The table in a stored room that is still open, or a ROOM_GONE refusal
     (carrying what is owed) for a room that has expired, was never there, or
     has been closed. */
  function standing(doc, device) {
    if (!doc) throw goneFor(null, device);
    const table = parse(doc);
    if (isClosed(table)) throw goneFor(table, device);
    return table;
  }

  const isMember = (table, device) => table.host === device || table.seats.some(s => s.kind === "human" && s.owner === device);

  // The number a request was sent under, or null. A move's number is Table's to judge: a bad one is left for it to refuse.
  function midOf(op, body) {
    if (op === "act") {
      const mid = isRecord(body.action) ? body.action.mid : null;
      return typeof mid === "string" && mid && mid.length <= MID_MAX ? mid : null;
    }
    if (body.mid === undefined || body.mid === null) return null;
    if (typeof body.mid !== "string" || !body.mid || body.mid.length > MID_MAX) refuse("BAD_REQUEST", "`mid` is a short piece of text.");
    return body.mid;
  }

  // What a device's pages last said that changed the table: one number a page, the latest page last.
  const heardFrom = (table, device) => {
    const list = isRecord(table.heard) && own(table.heard, device) ? table.heard[device] : null;
    return Array.isArray(list) ? list.filter(m => typeof m === "string") : [];
  };
  // The last number from the page this one came from, or null.
  function lastHeard(table, device, mid) {
    const page = pageOf(mid);
    const found = heardFrom(table, device).filter(m => pageOf(m) === page);
    return found.length ? found[found.length - 1] : null;
  }

  function remember(table, device, mid) {
    const heard = isRecord(table.heard) ? table.heard : {};
    const page = pageOf(mid);
    const list = heardFrom(table, device).filter(m => pageOf(m) !== page);
    list.push(mid);
    // Taken out and put back, so the keys stay in the order the devices were last heard from.
    delete heard[device];
    heard[device] = list.slice(-PAGES_MAX);
    const keys = Object.keys(heard);
    for (let k = 0; k < keys.length && Object.keys(heard).length > HEARD_MAX; k++) {
      // Whoever is at the table is kept; of the others, the longest silent go first.
      if (keys[k] !== device && !isMember(table, keys[k])) delete heard[keys[k]];
    }
    table.heard = heard;
  }

  /* ---------- read, and waiting for news ---------- */

  /* Resolves when the room is no longer the one that was read (`seen`), when
     the time is up, or when the caller has gone away. Whatever happens, the
     watcher and every timer are let go before it resolves.

     "No longer the one" is judged by the version and, where the store hands
     the room over, by its text as well: a table closed and set up again under
     the same code starts counting from nought, and may be standing at the
     very version the old one was left at. */
  function waitForChange(id, seen, ms, signal) {
    const since = seen.version;
    const moved = doc => doc === null || (doc !== undefined && (doc.version !== since || doc.json !== seen.json));
    return new Promise(resolve => {
      let over = false;
      let unsubscribe = null;
      let polling = false;
      let heard = false;
      let deadline = null;
      let grace = null;
      let poller = null;

      const release = () => {
        const stop = unsubscribe;
        unsubscribe = null;
        if (!stop) return;
        try {
          stop();
        } catch (err) {
          logError("friend-room: could not release a watcher:", describe(err));
        }
      };
      const onAbort = () => finish("abort");
      function finish(why, doc) {
        if (over) return;
        over = true;
        clearTimeout(deadline);
        clearTimeout(grace);
        clearTimeout(poller);
        if (signal) signal.removeEventListener("abort", onAbort);
        release();
        resolve({ why, doc });
      }
      const pollSoon = () => {
        poller = setTimeout(async () => {
          let doc;
          try {
            doc = await store.get(id);
          } catch (err) {
            // The store may be back by the next try, and the deadline ends this either way.
            doc = undefined;
          }
          if (over) return;
          if (moved(doc)) finish("change", doc);
          else pollSoon();
        }, pollMs);
      };
      const fallBack = err => {
        if (over || polling) return;
        polling = true;
        deafUntil = Date.now() + deafMs;
        clearTimeout(grace);
        release();
        logError("friend-room: watching a room failed, polling instead:", describe(err));
        pollSoon();
      };

      if (signal && signal.aborted) return finish("abort");
      deadline = setTimeout(() => finish("timeout"), ms);
      if (signal) signal.addEventListener("abort", onAbort);

      if (Date.now() < deafUntil) {
        polling = true;
        pollSoon();
        return;
      }
      try {
        const stop = store.watch(
          id,
          (version, doc) => {
            heard = true;
            clearTimeout(grace);
            if (over || polling) return;
            /* A watcher shared with other requests starts a newcomer off with
               the last thing it heard, and that may be the table as it was
               before the one this request has just read (the stream has yet
               to catch up). Old news is not news: answering on it would send
               the phone away empty-handed, only to ask again. It is old when
               it is behind in both version and time; a table closed and set
               up again counts from nought but is later in time, and is news. */
            if (doc && doc.version < since && doc.expiresAt < seen.expiresAt) return;
            if (version !== since || moved(doc)) finish("change", doc);
          },
          err => fallBack(err || new Error("the watch ended")),
        );
        // A store may report at once, before there was anything to unsubscribe.
        if (over || polling) {
          try {
            if (typeof stop === "function") stop();
          } catch (err) {
            logError("friend-room: could not release a watcher:", describe(err));
          }
        } else {
          unsubscribe = stop;
        }
      } catch (err) {
        fallBack(err);
      }
      if (!over && !polling && !heard) {
        grace = setTimeout(() => {
          if (!heard) fallBack(new Error(`no word from the store in ${watchGraceMs} ms`));
        }, watchGraceMs);
      }
    });
  }

  async function read(body, device, signal) {
    const since = body.since === undefined || body.since === null ? null : body.since;
    const asked = body.wait === undefined || body.wait === null ? 0 : body.wait;
    if (since !== null && !Number.isInteger(since)) refuse("BAD_REQUEST", "`since` is a table version.");
    if (typeof asked !== "number" || !Number.isFinite(asked)) refuse("BAD_REQUEST", "`wait` is a number of seconds.");
    const wait = Math.min(Math.max(asked, 0), MAX_WAIT_SECONDS);

    let doc = live(await store.get(body.id));
    let table = standing(doc, device);
    if (wait > 0 && since !== null && doc.version === since) {
      const news = await waitForChange(body.id, doc, wait * 1000, signal);
      if (news.why === "change") {
        /* The watcher usually hands over the changed room itself, which saves
           reading it again. It is only believed when it is plainly newer than
           what the device has: a watcher shared with other requests may still
           be about to hear of a write this request has already seen. */
        const fresh = news.doc && Number.isInteger(news.doc.version) && news.doc.version > since ? live(news.doc) : null;
        doc = fresh || live(await store.get(body.id));
        table = standing(doc, device);
      }
      // Time up, or nobody listening any more: the room as it was read is still the answer.
    }
    return { view: Table.view(table, device) };
  }

  /* ---------- everything that changes a room ---------- */

  function apply(op, body, table, device, at) {
    const mid = midOf(op, body);
    const last = mid === null ? null : lastHeard(table, device, mid);
    if (last !== null) {
      // Landed already: there is nothing left to do, whatever has happened at the table since.
      if (last === mid) return;
      if (isEarlier(mid, last)) refuse("STALE", "That request was overtaken by a later one from the same device.");
    }
    const before = table.version;
    change(op, body, table, device, at);
    if (mid !== null && table.version !== before) remember(table, device, mid);
  }

  function change(op, body, table, device, at) {
    if (op === "join") {
      Table.join(table, device, body.seat, body.name, at);
    } else if (op === "leave") {
      /* Leaving twice is leaving. A device with no seat here (its first
         request landed and the answer was lost) has what it asked for. */
      if (isMember(table, device)) Table.leave(table, device, at);
    } else {
      if (!isMember(table, device)) refuse("NOT_SEATED");
      if (op === "seat") Table.setSeat(table, device, body.seat, body.change, at);
      else if (op === "start") Table.start(table, device, at, rng);
      else Table.act(table, device, body.action, at, rng);
    }
    // Whatever just happened may have left a bot to move. They all move now, in the same save.
    Table.runBots(table, at, aiRng, aiOptions);
  }

  async function save(op, body, device) {
    let out = null;
    await store.update(body.id, current => {
      // This may run again after a collision: nothing is carried over.
      out = null;
      const at = now();
      const doc = live(current);
      try {
        if (op === "create") {
          if (doc) {
            const existing = parse(doc);
            /* A closed table keeps its code until it expires, even from its own
               host: what it still owes is not written over. The page picks
               another code, and there are a billion of them. */
            if (isClosed(existing)) refuse("CODE_TAKEN");
            // The same phone asking again, because the first answer never reached it.
            if (existing.host !== device) refuse("CODE_TAKEN");
            out = { body: { view: Table.view(existing, device) } };
            return undefined;
          }
          const table = Table.create({ id: body.id, host: device, seats: body.seats, mustWinByBid: body.mustWinByBid, now: at });
          out = { body: { view: Table.view(table, device) } };
          return { json: JSON.stringify(table), version: table.version, expiresAt: at + LIFETIME_MS };
        }
        const table = doc ? parse(doc) : null;
        if (!table || isClosed(table)) {
          // Gone is what both of these were asking for.
          if (op === "leave" || op === "close") {
            out = { body: goneBody(table, device) };
            return undefined;
          }
          throw goneFor(table, device);
        }
        if (op === "close") {
          if (table.host !== device) refuse("NOT_HOST");
          out = { body: goneBody(table, device) };
          if (!owesAnyone(table)) return null;
          // Kept, closed, until it would have expired anyway; a change all the same, so waiting phones hear of it.
          table.closed = true;
          table.closedAt = at;
          table.version += 1;
          return { json: JSON.stringify(table), version: table.version, expiresAt: doc.expiresAt };
        }
        apply(op, body, table, device, at);
        const json = JSON.stringify(table);
        const view = Table.view(table, device);
        out = { body: op === "leave" ? { ok: true, view } : { view } };
        if (json === doc.json) return undefined;
        return { json, version: table.version, expiresAt: at + LIFETIME_MS };
      } catch (err) {
        /* A refusal is an answer, not a failure: it is carried out of the
           update as a value, so the store never mistakes it for something
           worth retrying. */
        if (err instanceof RoomError || err instanceof Table.TableError) {
          out = { refusal: err };
          return undefined;
        }
        throw err;
      }
    });
    if (!out) throw new Error("The store did not run the update.");
    if (out.refusal) throw out.refusal;
    return out.body;
  }

  async function dispatch(body, signal) {
    if (!isRecord(body)) refuse("BAD_REQUEST");
    // Before anything else: a page from another release may not even spell its requests this way.
    if (body.proto !== Table.PROTO) refuse("UPDATE");
    if (typeof body.op !== "string" || !OPS.has(body.op)) refuse("BAD_REQUEST", "Unknown request.");
    if (!Table.isCode(body.id)) refuse("BAD_REQUEST", "That is not a table code.");
    if (typeof body.key !== "string" || !KEY_PATTERN.test(body.key)) refuse("BAD_REQUEST", "This device has no valid key.");
    const device = deviceOf(body.key);
    if (body.op === "read") return read(body, device, signal);
    return save(body.op, body, device);
  }

  async function handle(body, context) {
    try {
      const signal = (context && context.signal) || null;
      return { status: 200, body: await dispatch(body, signal) };
    } catch (err) {
      const refusal = err instanceof RoomError || err instanceof Table.TableError;
      if (refusal && Object.prototype.hasOwnProperty.call(STATUS, err.code)) {
        const answer = errorBody(err.code, err.message);
        if (err.code === "ROOM_GONE" && Array.isArray(err.games) && err.games.length) answer.games = err.games;
        return { status: STATUS[err.code], body: answer };
      }
      // Never a 400: this is our fault, and the log has to say what it really was.
      const op = isRecord(body) && typeof body.op === "string" ? body.op.slice(0, 12) : "?";
      logError(`friend-room: ${op} failed:`, describe(err));
      return { status: STATUS.UNAVAILABLE, body: errorBody("UNAVAILABLE") };
    }
  }

  return { handle };
}

/* ---------- a store in memory, for tests and local development ---------- */

function memoryStore(options = {}) {
  const docs = new Map();
  const watchers = new Map();
  /* `pause` is awaited between reading a room and saving it, which is where
     another request can get in. Tests use it to make two requests collide. */
  const pause = typeof options.pause === "function" ? options.pause : () => Promise.resolve();
  const copy = doc => (doc ? { json: doc.json, version: doc.version, expiresAt: doc.expiresAt } : null);

  // Later, as a real store would: never from inside the write that caused it.
  function flush(id) {
    setImmediate(() => {
      for (const sub of Array.from(watchers.get(id) || [])) {
        if (!sub.due) continue;
        sub.due = false;
        const doc = copy(docs.get(id));
        sub.onChange(doc ? doc.version : null, doc);
      }
    });
  }
  function tell(id) {
    const subs = watchers.get(id);
    if (!subs) return;
    for (const sub of subs) sub.due = true;
    flush(id);
  }

  return {
    async get(id) {
      await Promise.resolve();
      return copy(docs.get(id));
    },
    async update(id, fn) {
      for (;;) {
        const before = docs.get(id) || null;
        await pause(id);
        const next = fn(copy(before));
        await pause(id);
        // Somebody saved in the meantime: what was decided is about a room that no longer exists.
        if ((docs.get(id) || null) !== before) continue;
        if (next === undefined) return;
        if (next === null) {
          if (before) {
            docs.delete(id);
            tell(id);
          }
          return;
        }
        if (typeof next.json !== "string" || !Number.isFinite(next.version) || !Number.isFinite(next.expiresAt)) {
          throw new TypeError("A room is saved as { json, version, expiresAt }.");
        }
        docs.set(id, copy(next));
        tell(id);
        return;
      }
    },
    watch(id, onChange) {
      // Due from the start: a new watcher is told how the room stands now.
      const sub = { onChange, due: true };
      if (!watchers.has(id)) watchers.set(id, new Set());
      watchers.get(id).add(sub);
      flush(id);
      let done = false;
      return function unsubscribe() {
        if (done) return;
        done = true;
        const subs = watchers.get(id);
        if (!subs) return;
        subs.delete(sub);
        if (!subs.size) watchers.delete(id);
      };
    },
    // For tests: what is stored, and who is listening.
    peek: id => copy(docs.get(id)),
    put(id, doc) {
      docs.set(id, copy(doc));
      tell(id);
    },
    size: () => docs.size,
    watching: id => (id === undefined ? Array.from(watchers.values()).reduce((n, subs) => n + subs.size, 0) : (watchers.get(id) || new Set()).size),
  };
}

/* ---------- the real store: Firestore ---------- */

/* One document per room: { room: <the table as JSON text>, version, expiresAt }.
   The table goes in as text because Firestore cannot hold the engine's
   arrays of arrays. `version` and `expiresAt` sit beside it so they can be
   read (and a time-to-live policy can act) without opening the text. */
/* What Firestore answers when a conditional write finds the document changed
   under it: gone (5), there after all (6), not the version that was read (9),
   or caught up in someone else's write (10). */
const COLLISIONS = new Set([5, 6, 9, 10]);
// Four phones cannot collide this often. Past it something else is wrong, and it is reported.
const MAX_ATTEMPTS = 12;

function firestoreStore(db, options = {}) {
  const collection = db.collection(options.collection || COLLECTION);
  const logError = typeof options.logError === "function" ? options.logError : (...args) => console.error(...args);
  // Room code -> the one live listener this process keeps on it, shared by every request waiting on that room.
  const listeners = new Map();

  function docOf(snapshot) {
    if (!snapshot.exists) return null;
    const json = snapshot.get("room");
    const version = snapshot.get("version");
    const stamp = snapshot.get("expiresAt");
    if (typeof json !== "string" || !Number.isFinite(version)) throw new Error(`Room document ${snapshot.id} is not in the expected shape.`);
    // A room with no readable expiry has expired: it can then be replaced instead of blocking its code for good.
    const expiresAt = stamp && typeof stamp.toMillis === "function" ? stamp.toMillis() : 0;
    return { json, version, expiresAt };
  }

  async function get(id) {
    return docOf(await collection.doc(id).get());
  }

  /* Read, decide, then write on the condition that the document is still the
     one that was read; if it is not, start again. Firestore's own
     transactions would do, but they lock what they read: two phones tapping
     in the same instant then each wait on the other's lock, and both taps
     take seconds (2 to 3.5 s measured on the emulator, against 20 ms this
     way). Nothing is locked here, so the tap that comes second simply finds
     the table changed and is decided again on the new one. */
  async function update(id, fn) {
    const ref = collection.doc(id);
    for (let attempt = 1; ; attempt++) {
      const snapshot = await ref.get();
      const next = fn(docOf(snapshot));
      if (next === undefined) return;
      try {
        if (next === null) {
          if (snapshot.exists) await ref.delete({ lastUpdateTime: snapshot.updateTime });
        } else {
          // A Date is stored as a Firestore Timestamp, which is what a time-to-live policy needs.
          const data = { room: next.json, version: next.version, expiresAt: new Date(next.expiresAt) };
          if (snapshot.exists) await ref.update(data, { lastUpdateTime: snapshot.updateTime });
          else await ref.create(data);
        }
        return;
      } catch (err) {
        if (!COLLISIONS.has(err && err.code) || attempt >= MAX_ATTEMPTS) throw err;
        // A short, uneven pause, so a crowd of retries does not arrive in step.
        await new Promise(resolve => setTimeout(resolve, Math.random() * 15 * attempt));
      }
    }
  }

  function watch(id, onChange, onError) {
    let listener = listeners.get(id);
    if (!listener) {
      const created = { subs: new Set(), heard: false, last: null, stop: null };
      listener = created;
      listeners.set(id, created);
      const fail = err => {
        // The stream is dead. Everyone waiting is told once, and the next request starts a new one.
        if (listeners.get(id) === created) listeners.delete(id);
        const subs = Array.from(created.subs);
        created.subs.clear();
        try {
          if (created.stop) created.stop();
        } catch (stopError) {
          logError("friend-room: could not stop a dead listener:", stopError && stopError.message);
        }
        for (const sub of subs) sub.fail(err);
      };
      try {
        created.stop = collection.doc(id).onSnapshot(
          snapshot => {
            let doc;
            try {
              doc = docOf(snapshot);
            } catch (err) {
              fail(err);
              return;
            }
            created.heard = true;
            created.last = doc;
            for (const sub of Array.from(created.subs)) sub.change(doc);
          },
          fail,
        );
      } catch (err) {
        listeners.delete(id);
        throw err;
      }
    }

    const shared = listener;
    let done = false;
    const sub = {
      change(doc) {
        if (!done) onChange(doc ? doc.version : null, doc);
      },
      fail(err) {
        if (done) return;
        done = true;
        if (typeof onError === "function") onError(err);
      },
    };
    shared.subs.add(sub);
    // Joining a listener that is already running: it will not repeat what it has heard, so say it now.
    if (shared.heard) {
      setImmediate(() => {
        if (shared.subs.has(sub)) sub.change(shared.last);
      });
    }
    return function unsubscribe() {
      if (done) return;
      done = true;
      shared.subs.delete(sub);
      // The last one out closes the stream. An open stream keeps a function instance (and its bill) alive.
      if (!shared.subs.size && listeners.get(id) === shared) {
        listeners.delete(id);
        if (shared.stop) shared.stop();
      }
    };
  }

  return {
    db,
    get,
    update,
    watch,
    // For tests: how many rooms this process is listening to, and how many requests share them.
    listening: () => listeners.size,
    watching: id => (listeners.has(id) ? listeners.get(id).subs.size : 0),
  };
}

module.exports = {
  COLLECTION,
  KEY_PATTERN,
  LIFETIME_MS,
  MAX_WAIT_SECONDS,
  MESSAGES,
  STATUS,
  RoomError,
  createService,
  cryptoRng,
  deviceOf,
  errorBody,
  firestoreStore,
  memoryStore,
};

/* A table of four seats, and the one place that decides what happens at it.

   A seat is a person on some device or a bot. One device may hold several
   seats (a phone passed round the room) and a table may mix all of that.
   Whoever keeps the table is its authority: the phone itself when every
   person is on it, a server otherwise. Both run exactly this file.

   The table holds the whole deck, so it never leaves the authority. A device
   gets a view: everything anyone at the table could see, plus the cards of
   the seats it holds. A view is mostly a list of events (who was dealt what,
   who bid, who played) that the device replays on its own screen.

   Nothing here reads a clock, a store or the network. The time and the dice
   are passed in, so a game can be replayed move for move. */
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const E = node ? require('./engine.js') : root.Engine;
  const A = node ? require('./ai.js') : root.AI;

  const PROTO = 1;
  // Letters and digits that cannot be mistaken for one another when read aloud or typed.
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const CODE_LENGTH = 6;
  const TARGET = 500;
  const BOT_NAMES = ['Robin', 'Milo', 'Juno', 'Remy'];
  const NAME_MAX = 16;
  const MID_MAX = 40;
  // A phone left on the table for an hour is not an hour of play.
  const IDLE_CAP = 90000;
  // Finished games a table keeps besides the last one, for a phone that missed their endings.
  const PAST_MAX = 3;
  // More bot moves than one hand can hold. A hand is at most 39 calls, the nest and 52 cards.
  const BOT_RUN_MAX = 200;
  /* A game that has waited this long on one seat, with nothing else changing
     at the table, is waiting on someone who has gone: a phone that died, or
     the host stepping away. Then anyone at the table may give that seat to a
     bot, not only the host, who may be the one who has gone (see standIn). */
  const STUCK_MS = 3 * 60000;

  const MESSAGES = {
    BAD_REQUEST: 'That request does not make sense.',
    BAD_NAME: 'Choose a name of 1 to 16 characters. "You" is taken by the solo game.',
    NAME_TAKEN: 'Someone at this table already has that name.',
    SEAT_TAKEN: 'That seat is taken.',
    NOT_HOST: 'Only the person who set up the table can do that.',
    NOT_SEATED: 'You do not have a seat at this table.',
    NOT_YOUR_TURN: 'It is not your turn.',
    NOT_READY: 'The table is not ready for that.',
    STALE: 'The table has moved on.',
    ILLEGAL: 'That move is not allowed.',
  };

  /* Every refusal is one of these. The code is for programs, the message for people. */
  class TableError extends Error {
    constructor(code, message) {
      super(message || MESSAGES[code] || code);
      this.name = 'TableError';
      this.code = code;
    }
  }
  const refuse = (code, message) => { throw new TableError(code, message); };

  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const copy = x => JSON.parse(JSON.stringify(x));
  const isSeat = n => Number.isInteger(n) && n >= 0 && n <= 3;
  // Device ids are keys of table.moves, and this is the one string a plain object cannot keep as a key.
  const isDevice = d => typeof d === 'string' && d.length > 0 && d !== '__proto__';
  /* The dice, checked at every roll. A roll outside 0 to 1, or of 1 itself,
     would deal a card that does not exist, and the table would be kept that
     way for good. Thrown here, it undoes the deal instead (see atomic). */
  function dice(rng) {
    const roll = typeof rng === 'function' ? rng : Math.random;
    return () => {
      const x = roll();
      if (typeof x !== 'number' || !(x >= 0 && x < 1)) throw new Error('The dice rolled ' + x);
      return x;
    };
  }
  const clock = (now, fallback) => (typeof now === 'number' && isFinite(now) ? now : fallback);

  function isCode(s) {
    if (typeof s !== 'string' || s.length !== CODE_LENGTH) return false;
    for (let i = 0; i < s.length; i++) if (CODE_ALPHABET.indexOf(s[i]) < 0) return false;
    return true;
  }

  /* ---------- Names ---------- */

  /* The keeper files a game under its players' names, so a name is tidied
     once here and every device sees the same spelling. */
  function normName(s) {
    const raw = typeof s === 'string' ? s : typeof s === 'number' ? String(s) : '';
    /* Half of a two-part character on its own is not text: some stores and
       encoders refuse a string that holds one, and this name is written into
       every player's records. Whole pairs stay, stray halves go. */
    const whole = raw.replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, m => (m.length === 2 ? m : ''));
    let name = whole.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().replace(/\s+/g, ' ').slice(0, NAME_MAX);
    // Nor may the cut leave the first half of one behind.
    const last = name.charCodeAt(name.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) name = name.slice(0, -1);
    name = name.trim();
    if (!name || name.toLowerCase() === 'you') refuse('BAD_NAME');
    return name;
  }

  /* A name is spoken for by the seat it sits in. While a game is being played
     it is also spoken for by the seat it last played in (the sheet, see
     sheetOf below): that seat's place on the score sheet is still under it,
     and one name on the sheet twice would file two players as one. */
  function nameTaken(seats, sheet, name, except) {
    const key = name.toLowerCase();
    const is = n => !!n && n.toLowerCase() === key;
    return seats.some((s, i) => i !== except && (is(s.name) || (!!sheet && is(sheet[i].name))));
  }

  function freeName(seats, sheet, seat, wanted) {
    const name = normName(wanted);
    if (nameTaken(seats, sheet, name, seat)) refuse('NAME_TAKEN');
    return name;
  }

  function botName(seats, sheet, seat, avoid) {
    const free = n => n.toLowerCase() !== avoid && !nameTaken(seats, sheet, n, seat);
    if (free(BOT_NAMES[seat])) return BOT_NAMES[seat];
    for (const n of BOT_NAMES) if (free(n)) return n;
    for (let i = 1; i <= 4; i++) if (free('Bot ' + i)) return 'Bot ' + i;
    return 'Bot ' + (seat + 1);
  }

  /* A bot's name is only a label. A person who wants it gets it, and the bot,
     in its seat and on the sheet, takes another. A person's name stays theirs. */
  function makeWay(table, seat, wanted) {
    const key = normName(wanted).toLowerCase();
    const is = e => !!e && !!e.name && e.name.toLowerCase() === key;
    const sheet = sheetOf(table);
    const hits = [];
    for (let i = 0; i < table.seats.length; i++) if (i !== seat && (is(table.seats[i]) || (!!sheet && is(sheet[i])))) hits.push(i);
    if (!hits.length || hits.some(i => [table.seats[i], sheet && sheet[i]].some(e => is(e) && e.kind !== 'bot'))) return false;
    for (const i of hits) {
      const name = botName(table.seats, sheet, i, key);
      if (is(table.seats[i])) table.seats[i].name = name;
      if (sheet && is(sheet[i])) sheet[i] = { name, kind: 'bot' };
    }
    return true;
  }

  /* ---------- Seats ---------- */

  const openSeat = () => ({ name: '', kind: 'human', owner: null });
  const isOpen = s => s.kind === 'human' && s.owner === null;
  const allPeople = seats => seats.every(s => s.kind === 'human');
  const holds = (table, device, seat) => table.seats[seat].kind === 'human' && table.seats[seat].owner === device;
  const seated = (table, device) => isDevice(device) && table.seats.some((s, i) => holds(table, device, i));
  const isHost = (table, device) => isDevice(device) && device === table.host;
  // Between the first deal and the last hand's score.
  const inPlay = table => table.game.phase !== 'idle' && table.game.phase !== 'over';

  /* Who played this game, for the score keeper. Seats change hands: someone
     leaves once the last card has fallen, or the host seats a bot for the
     next game while a phone that was asleep has yet to hear the result. So
     the table keeps the last player each seat had during the game, and stops
     keeping it the moment the game is over. Every device then files the same
     four names, whenever it gets round to it. */
  const rosterOf = seats => seats.map(s => ({ name: s.name, kind: s.kind }));
  // That record while it is still being written: nothing in the lobby or once the game is over.
  const sheetOf = table => (inPlay(table) && table.final ? table.final.seats : null);
  function noteSeat(table, seat) {
    const s = table.seats[seat];
    if (!inPlay(table) || !table.final || isOpen(s)) return;
    // Names distinguish people sharing a phone. The original device also
    // distinguishes a takeover under the same name from a normal reconnect.
    if (s.kind === 'human' && (!table.startOwners || s.owner !== table.startOwners[seat]
        || s.name.toLowerCase() !== table.final.seats[seat].name.toLowerCase())) table.substituted = true;
    table.final.seats[seat] = { name: s.name, kind: s.kind };
  }

  /* Every change to the table, and when it was made. How long the table has
     stood still is how long it has been waiting on someone. */
  function changed(table, now) {
    table.version += 1;
    table.changedAt = clock(now, table.changedAt);
  }

  // A device with no seat left has no retry worth remembering.
  function forget(table) {
    for (const d of Object.keys(table.moves)) if (d !== table.host && !seated(table, d)) delete table.moves[d];
  }

  function create(o) {
    o = o || {};
    if (!isDevice(o.id) || !isDevice(o.host)) refuse('BAD_REQUEST', 'A table needs a code and a host.');
    if (!Array.isArray(o.seats) || o.seats.length !== 4) refuse('BAD_REQUEST', 'A table has four seats.');
    for (const s of o.seats) {
      if (!s || typeof s !== 'object' || ['here', 'open', 'bot'].indexOf(s.kind) < 0) refuse('BAD_REQUEST', 'Each seat is a person here, an open seat or a bot.');
    }
    if (!o.seats.some(s => s.kind === 'here')) refuse('BAD_REQUEST', 'The host needs a seat at the table.');
    const seats = [openSeat(), openSeat(), openSeat(), openSeat()];
    // Names people chose go down first, so a bot's usual name can step aside for them.
    o.seats.forEach((s, i) => {
      if (s.kind === 'here') seats[i] = { name: freeName(seats, null, i, s.name), kind: 'human', owner: o.host };
      else if (s.kind === 'bot') seats[i] = { name: s.name == null || s.name === '' ? '' : freeName(seats, null, i, s.name), kind: 'bot', owner: null };
    });
    seats.forEach((s, i) => {
      if (s.kind === 'bot' && !s.name) s.name = botName(seats, null, i);
    });
    const mustWinByBid = o.mustWinByBid === true;
    return {
      proto: PROTO,
      id: o.id,
      host: o.host,
      seats,
      rules: { target: TARGET, mustWinByBid },
      gameNo: 1,
      pure: allPeople(seats),
      startedAt: 0,
      endedAt: 0,
      ms: 0,
      lastAt: 0,
      version: 0,
      changedAt: clock(o.now, 0),
      game: E.newGame({ target: TARGET, mustWinByBid }),
      seq: 0,
      events: [],
      est: {},
      moves: {},
      final: null,
      last: null,
      past: [],
    };
  }

  /* Take an open seat. Asking again for a seat already held is not an error,
     so a request that was sent twice lands once. */
  function join(table, device, seat, name, now) {
    if (!isDevice(device) || !isSeat(seat)) refuse('BAD_REQUEST');
    const s = table.seats[seat];
    if (holds(table, device, seat)) {
      // Once cards are out the name is on the score sheet and stays.
      if (table.game.phase !== 'idle') return false;
      const moved = makeWay(table, seat, name);
      const renamed = freeName(table.seats, null, seat, name);
      if (renamed === s.name && !moved) return false;
      s.name = renamed;
      changed(table, now);
      return true;
    }
    if (!isOpen(s)) refuse('SEAT_TAKEN');
    makeWay(table, seat, name);
    table.seats[seat] = { name: freeName(table.seats, sheetOf(table), seat, name), kind: 'human', owner: device };
    noteSeat(table, seat);
    changed(table, now);
    return true;
  }

  /* Someone at the table who is not the host may do one thing with a seat
     that is not theirs: give it to a bot, when it is the seat the game is
     waiting on and nothing has changed at the table for STUCK_MS. Returns
     false when a bot is in that seat already (two people asked at once). */
  function standIn(table, device, seat, change, now) {
    const s = isSeat(seat) ? table.seats[seat] : null;
    if (!seated(table, device) || !s || !change || change.kind !== 'bot') refuse('NOT_HOST');
    if (s.kind === 'bot') return false;
    if (seat !== actor(table) || holds(table, device, seat)) refuse('NOT_HOST');
    if (!(clock(now, -Infinity) - clock(table.changedAt, table.lastAt) >= STUCK_MS)) {
      refuse('NOT_READY', 'Give them a few more minutes.');
    }
    return true;
  }

  /* The host changes who sits in a seat: nobody yet, a bot, or a person on
     the host's own device. Anyone else at the table may only stand a bot in
     for a seat the game is stuck on (standIn). Bots are not run here; the
     caller does that. */
  function setSeat(table, device, seat, change, now) {
    if (!isHost(table, device) && !standIn(table, device, seat, change, now)) return false;
    if (!isSeat(seat) || !change || typeof change !== 'object') refuse('BAD_REQUEST');
    const s = table.seats[seat];
    const sheet = sheetOf(table);
    let next;
    if (change.kind === 'open') {
      next = openSeat();
    } else if (change.kind === 'bot') {
      const unnamed = change.name == null || change.name === '';
      const name = !unnamed ? freeName(table.seats, sheet, seat, change.name) : s.kind === 'bot' ? s.name : botName(table.seats, sheet, seat);
      next = { name, kind: 'bot', owner: null };
    } else if (change.kind === 'here') {
      makeWay(table, seat, change.name);
      next = { name: freeName(table.seats, sheet, seat, change.name), kind: 'human', owner: table.host };
    } else {
      refuse('BAD_REQUEST', 'A seat is a person here, an open seat or a bot.');
    }
    if (next.name === s.name && next.kind === s.kind && next.owner === s.owner) return false;
    if (!table.seats.some((x, i) => (i === seat ? next : x).kind === 'human')) refuse('BAD_REQUEST', 'A table needs at least one person.');
    table.seats[seat] = next;
    /* A game counts for statistics only if four people played all of it. One
       bot card is enough to spoil that, and a game that is already over is
       not changed by who sits down afterwards. */
    if (table.game.phase === 'idle') table.pure = allPeople(table.seats);
    else if (next.kind === 'bot' && inPlay(table)) table.pure = false;
    noteSeat(table, seat);
    forget(table);
    changed(table, now);
    return true;
  }

  /* A device gives up its seats. The seats wait for someone else, or for the
     host to seat a bot. */
  function leave(table, device, now) {
    if (!isDevice(device)) refuse('BAD_REQUEST');
    if (device === table.host) refuse('BAD_REQUEST', 'The host closes the table instead of leaving it.');
    let left = 0;
    table.seats.forEach((s, i) => {
      if (holds(table, device, i)) {
        table.seats[i] = openSeat();
        left += 1;
      }
    });
    if (!left) return false;
    forget(table);
    changed(table, now);
    return true;
  }

  /* ---------- Changing the table safely ---------- */

  /* All or nothing. If a change is refused part of the way through, the table
     is put back exactly as it was, so a refused request can never leave a
     half-made move for the next one to trip over. */
  function atomic(table, change) {
    const before = JSON.stringify(table);
    try {
      return change();
    } catch (e) {
      if (JSON.stringify(table) !== before) {
        const old = JSON.parse(before);
        for (const k of Object.keys(table)) delete table[k];
        Object.assign(table, old);
      }
      throw e;
    }
  }

  function emit(table, ev) {
    table.events.push(Object.assign({ i: table.seq }, ev));
    table.seq += 1;
  }

  function begin(table, at) {
    table.startedAt = at;
    table.lastAt = at;
    table.ms = 0;
    table.endedAt = 0;
    table.pure = allPeople(table.seats);
    table.startOwners = table.seats.map(s => s.owner);
    table.substituted = false;
    table.final = { pure: table.pure, seats: rosterOf(table.seats) };
  }

  /* The engine pauses on 'deal' for the solo game's animation. Here the cards
     are simply out, and each screen plays the deal from the event. */
  function dealHand(table, rng) {
    const g = table.game;
    E.startHand(g, dice(rng));
    g.phase = 'bid';
    table.est = {};
    // A device that was away comes back at most one hand behind, so that is all that is kept.
    let from = -1;
    for (let k = table.events.length - 1; k >= 0 && from < 0; k--) if (table.events[k].e === 'deal') from = k;
    if (from > 0) table.events = table.events.slice(from);
    emit(table, { e: 'deal', n: g.handNo, dealer: g.dealer, hands: g.hands.map(h => h.slice()) });
  }

  function start(table, device, now, rng) {
    if (!isHost(table, device)) refuse('NOT_HOST');
    if (table.game.phase !== 'idle') refuse('NOT_READY', 'The game has already started.');
    if (table.seats.some(isOpen)) refuse('NOT_READY', 'Every seat needs a player or a bot.');
    return atomic(table, () => {
      begin(table, clock(now, table.lastAt));
      dealHand(table, rng);
      changed(table, now);
      return true;
    });
  }

  /* ---------- Moves ---------- */

  function actor(table) {
    const g = table.game;
    if (g.phase === 'bid') return g.bidTurn;
    if (g.phase === 'nest') return g.bidder;
    if (g.phase === 'play') return g.turn;
    return -1;
  }

  /* One move by the seat whose turn it is, person or bot, and everything
     that follows from it without anyone choosing: the nest goes to the
     winning bidder, a full trick is taken, a finished hand is scored. */
  function move(table, seat, m, at) {
    const g = table.game;
    let settled = false;
    try {
      if (m.kind === 'bid') settled = E.applyBid(g, seat, m.amount);
      else if (m.kind === 'nest') E.applyNest(g, m.trump, m.discards);
      else E.applyPlay(g, seat, m.card);
    } catch (e) {
      throw new TableError('ILLEGAL', e && e.message);
    }
    if (m.kind === 'bid') {
      emit(table, { e: 'bid', p: seat, a: m.amount });
      if (settled) {
        const cards = g.nest.slice();
        E.takeNest(g);
        emit(table, { e: 'nest', p: g.bidder, cards });
      }
    } else if (m.kind === 'nest') {
      emit(table, { e: 'trump', p: seat, t: g.trump, buried: g.buried.slice() });
    } else {
      emit(table, { e: 'play', p: seat, c: m.card });
      if (g.trick.length === 4) {
        E.resolveTrick(g);
        if (g.phase === 'score') {
          const entry = E.scoreHand(g);
          const over = g.phase === 'over' ? { winner: g.winner, how: g.how } : null;
          emit(table, { e: 'score', entry: copy(entry), buried: g.buried.slice(), over });
          if (over) {
            table.endedAt = at;
            if (table.final) {
              table.final.pure = table.pure;
              // Whose phones were at the table when it ended: they are the ones that file the game.
              table.final.owners = table.seats.map(s => s.owner);
            }
          }
        }
      }
    }
  }

  function checkMove(a) {
    if (!isSeat(a.seat)) refuse('BAD_REQUEST');
    if (a.kind === 'bid') {
      if (!(a.amount === null || Number.isInteger(a.amount))) refuse('BAD_REQUEST', 'A bid is a number, or null to pass.');
    } else if (a.kind === 'nest') {
      if (!Number.isInteger(a.trump) || !Array.isArray(a.discards) || !a.discards.every(Number.isInteger)) refuse('BAD_REQUEST', 'Name a trump color and five cards.');
    } else if (!Number.isInteger(a.card)) {
      refuse('BAD_REQUEST', 'Name a card.');
    }
  }

  function act(table, device, action, now, rng) {
    if (!isDevice(device) || !action || typeof action !== 'object' || typeof action.kind !== 'string') refuse('BAD_REQUEST');
    const mid = action.mid == null ? null : action.mid;
    const at = action.at == null ? null : action.at;
    if (mid !== null && (typeof mid !== 'string' || !mid || mid.length > MID_MAX)) refuse('BAD_REQUEST');
    if (at !== null && !Number.isInteger(at)) refuse('BAD_REQUEST');
    // The answer to a move got lost and the device sent it again: it already landed.
    if (mid !== null && has(table.moves, device) && table.moves[device] === mid) return false;
    /* Two people tapped "next hand" at once, or the host tapped "play again"
       twice. The second tap has nothing left to do, and that is not an error
       even though the table it was looking at is no longer the latest. */
    if (action.kind === 'deal' && seated(table, device) && Number.isInteger(action.handNo) && table.game.handNo > action.handNo) return false;
    if (action.kind === 'again' && isHost(table, device) && Number.isInteger(action.gameNo) && table.gameNo > action.gameNo) return false;
    // The device chose this move looking at an older table.
    if (at !== null && at !== table.seq) refuse('STALE');

    return atomic(table, () => {
      const g = table.game;
      const kind = action.kind;
      const t = clock(now, table.lastAt);
      if (kind === 'bid' || kind === 'nest' || kind === 'play') {
        checkMove(action);
        if (g.phase !== kind || action.seat !== actor(table) || !holds(table, device, action.seat)) refuse('NOT_YOUR_TURN');
        table.ms += Math.min(Math.max(0, t - table.lastAt), IDLE_CAP);
        table.lastAt = t;
        move(table, action.seat, action, t);
      } else if (kind === 'deal') {
        if (!seated(table, device)) refuse('NOT_SEATED');
        if (!Number.isInteger(action.handNo)) refuse('BAD_REQUEST');
        if (g.phase !== 'scored' || g.handNo !== action.handNo) refuse('NOT_READY', 'That hand is not finished.');
        dealHand(table, rng);
        table.lastAt = t;
      } else if (kind === 'again') {
        if (!isHost(table, device)) refuse('NOT_HOST');
        if (!Number.isInteger(action.gameNo)) refuse('BAD_REQUEST');
        if (g.phase !== 'over' || table.gameNo !== action.gameNo) refuse('NOT_READY', 'That game is not finished.');
        if (table.seats.some(isOpen)) refuse('NOT_READY', 'Every seat needs a player or a bot.');
        /* A phone that was asleep when the last card fell wakes up in the
           next game. The ones before are kept in short form, so that phone
           can still file them with its score keeper. */
        if (table.last) table.past = [table.last].concat(Array.isArray(table.past) ? table.past : []).slice(0, PAST_MAX);
        table.last = ended(table);
        table.gameNo += 1;
        table.game = E.newGame({ target: table.rules.target, mustWinByBid: table.rules.mustWinByBid });
        // Event numbers carry on, so a screen can tell the new game's events from the old one's.
        table.events = [];
        begin(table, t);
        dealHand(table, rng);
      } else {
        refuse('BAD_REQUEST', 'Unknown kind of move.');
      }
      if (mid !== null) table.moves[device] = mid;
      changed(table, now);
      return true;
    });
  }

  /* ---------- Bots ---------- */

  function botTurn(table) {
    const p = actor(table);
    return p >= 0 && table.seats[p].kind === 'bot' ? p : -1;
  }

  /* A bot must never leave the table stuck, with three people looking at a
     screen that will not move. So a job that falls over, when it is made or
     while it runs, simply ends with no answer, and the bot then makes the
     plainest legal move (plainMove below). */
  function careful(make) {
    const failed = { done: true, result: null, n: 0, spent: 0, step() {}, finish() {} };
    let job;
    try {
      job = make();
    } catch (e) {
      return failed;
    }
    if (!job || typeof job.step !== 'function') return failed;
    const step = job.step;
    job.step = ms => {
      try {
        step(ms);
      } catch (e) {
        job.done = true;
        job.result = null;
      }
    };
    return job;
  }

  /* The thinking a bot has to do before its move, as a job the caller runs:
     all at once on a server, a few milliseconds at a time on a phone. A bot
     sizes up its hand once and bids from that for the whole auction, so a
     later bid has no job. Returns null when it is not a bot's turn. */
  function botPlan(table, rng, opts) {
    const seat = botTurn(table);
    if (seat < 0) return null;
    const g = table.game;
    const o = Object.assign({}, opts, { rng: dice(rng) });
    let job = null;
    if (g.phase === 'bid') {
      if (!table.est[seat]) job = careful(() => A.estimateJob(g.hands[seat].slice(), seat, o));
    } else if (g.phase === 'nest') {
      job = careful(() => A.nestJob(g, seat, o));
    } else {
      job = careful(() => A.playJob(g, seat, o));
    }
    return { seat, phase: g.phase, at: table.seq, job };
  }

  function plainMove(g, seat) {
    if (g.phase === 'bid') {
      const o = E.bidOptions(g);
      return { kind: 'bid', amount: o.canPass ? null : o.min };
    }
    if (g.phase === 'nest') {
      const count = [0, 0, 0, 0];
      for (const c of g.hands[seat]) if (c !== E.BIRD) count[E.suitOf(c)] += 1;
      const trump = count.indexOf(Math.max.apply(null, count));
      const plan = E.discardPlan(g.hands[seat], trump);
      return { kind: 'nest', trump, discards: plan.locked.concat(plan.pool.slice(0, plan.pick)) };
    }
    return { kind: 'play', card: E.legalPlays(g, seat)[0] };
  }

  /* The move a finished plan came to, or null when it came to nothing usable.
     The bid estimate is kept for the rest of the hand, as the solo game keeps
     it: a bot that sized its hand up afresh every round would argue with itself. */
  function botMove(table, seat, plan, rng) {
    const g = table.game;
    const result = plan.job ? plan.job.result : null;
    if (g.phase === 'bid') {
      if (!table.est[seat] && result && typeof result.maxBid === 'number' && isFinite(result.maxBid)) {
        table.est[seat] = { maxBid: result.maxBid, suit: result.suit };
      }
      if (!table.est[seat]) return null;
      let amount;
      try {
        amount = A.chooseBid(g, seat, table.est[seat], dice(rng));
      } catch (e) {
        return null;
      }
      return amount === null || Number.isInteger(amount) ? { kind: 'bid', amount } : null;
    }
    if (g.phase === 'nest') {
      if (!result || !Number.isInteger(result.trump) || !Array.isArray(result.discards)) return null;
      return { kind: 'nest', trump: result.trump, discards: result.discards.slice() };
    }
    return Number.isInteger(result) ? { kind: 'play', card: result } : null;
  }

  /* Make the move a plan came to. Returns false, changing nothing, when the
     table has moved since the plan was made (the seat was given to a person,
     say): the caller just plans again. */
  function botCommit(table, plan, now, rng) {
    if (!plan || typeof plan !== 'object') refuse('BAD_REQUEST');
    if (plan.job && !plan.job.done) refuse('NOT_READY', 'The bot is still thinking.');
    const seat = botTurn(table);
    if (seat < 0 || plan.seat !== seat || plan.phase !== table.game.phase) return false;
    if (plan.at != null && plan.at !== table.seq) return false;
    return atomic(table, () => {
      // Bots do not run the play clock: it measures the people.
      const t = clock(now, table.lastAt);
      const m = botMove(table, seat, plan, rng);
      let made = false;
      if (m) {
        try {
          // On its own, so a move refused part of the way leaves nothing behind for the plain one to trip over.
          atomic(table, () => move(table, seat, m, t));
          made = true;
        } catch (e) {
          if (!(e instanceof TableError) || e.code !== 'ILLEGAL') throw e;
        }
      }
      if (!made) move(table, seat, plainMove(table.game, seat), t);
      changed(table, now);
      return true;
    });
  }

  /* Every bot move that is due, one after another, until a person is to act
     or the hand is scored. */
  function runBots(table, now, rng, opts) {
    let n = 0;
    while (botTurn(table) >= 0) {
      if (n >= BOT_RUN_MAX) throw new Error('The bots did not stop');
      const plan = botPlan(table, rng, opts);
      if (plan.job) A.runJob(plan.job);
      botCommit(table, plan, now, rng);
      n += 1;
    }
    return n;
  }

  /* ---------- What a device may see ---------- */

  function shown(ev, mine) {
    if (ev.e === 'deal') {
      const hands = {};
      ev.hands.forEach((h, p) => {
        if (mine[p]) hands[p] = h.slice();
      });
      return { i: ev.i, e: ev.e, n: ev.n, dealer: ev.dealer, hands };
    }
    // The nest is turned face up for the whole table before the bidder picks it up.
    if (ev.e === 'nest') return { i: ev.i, e: ev.e, p: ev.p, cards: ev.cards.slice() };
    if (ev.e === 'trump') {
      const out = { i: ev.i, e: ev.e, p: ev.p, t: ev.t };
      if (mine[ev.p]) out.buried = ev.buried.slice();
      return out;
    }
    // Bids, cards played and the score are on the table for everyone.
    if (ev.e === 'bid') return { i: ev.i, e: ev.e, p: ev.p, a: ev.a };
    if (ev.e === 'play') return { i: ev.i, e: ev.e, p: ev.p, c: ev.c };
    if (ev.e === 'score') return { i: ev.i, e: ev.e, entry: copy(ev.entry), buried: ev.buried.slice(), over: ev.over ? { winner: ev.over.winner, how: ev.over.how } : null };
    // An event this file does not know is not shown to anyone.
    return { i: ev.i, e: ev.e };
  }

  /* Built up field by field from nothing, so that a new field on the table
     is private until someone decides otherwise. */
  function view(table, device) {
    const g = table.game;
    const dev = isDevice(device) ? device : null;
    const mine = table.seats.map((s, i) => dev !== null && holds(table, dev, i));
    const host = dev !== null && dev === table.host;
    const member = host || mine.some(Boolean);
    const events = member ? table.events.map(ev => shown(ev, mine)) : [];
    return {
      proto: PROTO,
      id: table.id,
      version: table.version,
      member,
      host,
      seats: table.seats.map((s, i) => ({
        name: s.name,
        kind: s.kind,
        open: isOpen(s),
        mine: mine[i],
        host: holds(table, table.host, i),
      })),
      phase: g.phase === 'idle' ? 'lobby' : g.phase,
      rules: { target: table.rules.target, mustWinByBid: table.rules.mustWinByBid },
      gameNo: table.gameNo,
      gameId: 'friends-' + table.id + '-' + table.gameNo,
      pure: table.pure,
      substituted: table.substituted === true,
      startedAt: table.startedAt,
      endedAt: table.endedAt,
      ms: table.ms,
      handNo: g.handNo,
      dealer: g.dealer,
      scores: g.scores.slice(),
      log: copy(g.log),
      winner: g.winner,
      how: g.how,
      // Who sat where when the game ended, whatever the seats say now.
      final: g.phase === 'over' && table.final ? { pure: table.final.pure === true, seats: rosterOf(table.final.seats) } : null,
      // Whether this device was at the table when the game ended. Only those devices file it.
      sat: g.phase === 'over' && !!table.final && dev !== null && Array.isArray(table.final.owners) && table.final.owners.indexOf(dev) >= 0,
      actor: actor(table),
      seq: table.seq,
      from: events.length ? events[0].i : table.seq,
      events,
      last: lastGame(table, dev),
      // The few games before that one, the same way.
      past: (Array.isArray(table.past) ? table.past : []).filter(l => satAt(l, dev)).map(l => shortView(table, l)),
    };
  }

  // A finished game in the short form the table keeps of it, or null before the first deal.
  function ended(table) {
    const g = table.game;
    return table.final ? {
      gameNo: table.gameNo,
      pure: table.final.pure === true,
      substituted: table.substituted === true,
      startedAt: table.startedAt,
      endedAt: table.endedAt,
      ms: table.ms,
      scores: g.scores.slice(),
      log: copy(g.log),
      winner: g.winner,
      how: g.how,
      seats: rosterOf(table.final.seats),
      owners: Array.isArray(table.final.owners) ? table.final.owners.slice() : [],
    } : null;
  }

  const satAt = (l, dev) => !!l && dev !== null && Array.isArray(l.owners) && l.owners.indexOf(dev) >= 0;

  /* Every finished game this table still holds that the device sat at when
     it ended, newest first, each shaped like the view of a finished game. It
     is what a table that has been closed still owes that device. */
  function finished(table, device) {
    const dev = isDevice(device) ? device : null;
    const all = [];
    if (table.game.phase === 'over') all.push(ended(table));
    all.push(table.last);
    return all.concat(Array.isArray(table.past) ? table.past : []).filter(l => satAt(l, dev)).map(l => shortView(table, l));
  }

  /* The game before this one, shaped like the view of a finished game, for a
     device that sat at the table when it ended. Anyone else gets nothing. */
  function lastGame(table, dev) {
    return satAt(table.last, dev) ? shortView(table, table.last) : null;
  }

  function shortView(table, l) {
    return {
      proto: PROTO,
      id: table.id,
      member: true,
      sat: true,
      phase: 'over',
      gameNo: l.gameNo,
      gameId: 'friends-' + table.id + '-' + l.gameNo,
      pure: l.pure === true,
      substituted: l.substituted === true,
      startedAt: l.startedAt,
      endedAt: l.endedAt,
      ms: l.ms,
      scores: l.scores.slice(),
      log: copy(l.log),
      winner: l.winner,
      how: l.how,
      final: { pure: l.pure === true, seats: rosterOf(l.seats) },
    };
  }

  const api = {
    PROTO, CODE_ALPHABET, BOT_NAMES, STUCK_MS, TableError, isCode, normName,
    create, join, setSeat, leave, start, act, actor, botTurn, botPlan, botCommit, runBots, view, finished,
  };
  if (node) module.exports = api;
  else root.Table = api;
})(typeof self !== 'undefined' ? self : this);

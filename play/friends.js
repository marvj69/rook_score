/* Playing with friends: everything round the table that is not the cards.

   Setting a table up, joining one with a code, the seats and who is in them,
   the invite to pass on, leaving, and handing each finished game to the
   score keeper. The table itself is play/ui.js; who decides what happens at
   it is play/table.js, reached through play/link.js.

   A seat is a friend on a phone of their own, someone sharing this phone, or
   a bot. With no friend on another phone the table lives on this phone and
   needs no connection. Otherwise it is kept by the server and everyone, in
   the room or miles away, joins it with a six-letter code.

   A finished game goes to the keeper from every phone that was at the table
   when it ended. It counts in statistics only if four people played all of
   it; a game a bot had a hand in is kept apart, like a solo game. */
(function () {
  'use strict';

  const P = self.Play;
  const L = self.Link;
  const T = self.Table;
  const R = self.Record;
  const Q = self.QR;
  const esc = P.esc;
  const $ = (s, r) => (r || document).querySelector(s);

  // All four stay on this device, like everything else this page keeps.
  const KEY_NAME = 'localOnly:friendsName'; // the name this person last played under
  const KEY_FILED = 'localOnly:friendsFiled'; // games already handed to the keeper
  const KEY_SEAT = 'localOnly:friendsSeat'; // the table this device is sitting at now
  const KEY_TABLE = 'localOnly:friendsTable'; // the table kept on this phone (play/link.js owns it)
  const FILED_MAX = 50;
  const RATED_NOTE = 'If the same four people play the whole game, it counts toward stats.';
  const BOT_NOTE = 'Games with bots go in your library and don’t count toward stats.';
  // Coming back within this long goes straight to the table. After that the opening screen comes first.
  const SEAT_MS = 12 * 3600000;
  const DAY_MS = 24 * 3600000;

  const store = {
    get(k) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* storage is optional */ } },
  };

  let link = null; // the line to the table this screen is at
  let back = false; // this screen came back to that table rather than arriving at it for the first time
  let off = null;
  let seats = null; // the open sheet of seats: { el, close, auto }
  let copiedAt = 0;
  // Which of the other three seats the last table was set up with, for the next one.
  let lastKinds = { 1: 'open', 2: 'open', 3: 'open' };

  const WHY = {
    NOT_CONFIGURED: 'Online play is unavailable. You can still share one phone.',
    OFFLINE: 'Check your internet connection and try again.',
    UNAVAILABLE: 'Can’t reach the table. Try again in a moment.',
    RATE_LIMITED: 'Too many requests. Try again in a few minutes.',
    UPDATE: 'Reopen the game to load the latest version.',
    ORIGIN_NOT_ALLOWED: 'Tables cannot be reached from this address.',
  };
  const why = e => (e && WHY[e.code]) || (e && e.message) || 'Something went wrong. Try again.';

  function say(title, text, more) {
    return P.openSheet('<div class="panel-head"><h2>' + esc(title) + '</h2></div><p class="lede">' + esc(text) + '</p>' +
      '<div class="actions">' + (more || '') + '<button class="btn' + (more ? '' : ' primary') + ' wide" data-close>OK</button></div>', { center: true });
  }

  // A name as the table will spell it, or the reason it will not do.
  function named(raw) {
    try {
      return { name: T.normName(raw) };
    } catch (e) {
      return { error: String(raw || '').trim() ? e.message : 'Enter a name.' };
    }
  }

  /* ---------- Finished games ---------- */

  /* Hands a finished game to the score keeper, once. Returns false only when
     the device would not store it; it is tried again at the next news. */
  function file(v) {
    let rec = null;
    try {
      rec = R.toFriendsGame(v);
    } catch (e) { /* not a game to file */ }
    if (!rec) return null;
    const got = store.get(KEY_FILED);
    const done = Array.isArray(got) ? got.filter(x => typeof x === 'string') : [];
    if (done.indexOf(rec.id) >= 0) return true;
    let ok = false;
    try {
      ok = R.fileFriends(localStorage, rec);
    } catch (e) { /* no storage at all */ }
    if (!ok) return false;
    done.unshift(rec.id);
    store.set(KEY_FILED, done.slice(0, FILED_MAX));
    unsaid.push({ id: rec.id, v });
    return true;
  }

  /* A game filed while its last card was not on this screen: the phone was
     asleep, the seat had gone to someone else, the table had closed. Whoever
     played it is told how it came out, once, where that does not interrupt a hand. */
  let unsaid = [];
  const idOf = v => {
    try {
      const rec = R.toFriendsGame(v);
      return rec ? rec.id : '';
    } catch (e) {
      return '';
    }
  };
  const owed = v => {
    const id = idOf(v);
    return !!id && unsaid.some(u => u.id === id);
  };
  function said(v) {
    const id = idOf(v);
    if (id) unsaid = unsaid.filter(u => u.id !== id);
  }
  let telling = 0;
  // On the opening screen, once nothing else is on it. A table in play is never interrupted.
  function tell() {
    clearTimeout(telling);
    if (!unsaid.length || link) return;
    if (document.querySelector('.sheet') || $('#home').classList.contains('away')) {
      telling = setTimeout(tell, 800);
      return;
    }
    const all = unsaid;
    unsaid = [];
    speak(all);
  }
  function speak(all) {
    const pts = n => String(n).replace('-', '−');
    let text = '';
    if (all.length === 1) {
      const v = all[0].v;
      try {
        const names = v.final.seats;
        const w = v.winner;
        text = names[w].name + ' and ' + names[w + 2].name + ' won ' + pts(v.scores[w]) + ' to ' + pts(v.scores[1 - w]) + '. ' + kept(v).text;
      } catch (e) {
        text = '';
      }
    }
    say(all.length === 1 ? 'Final score' : 'Finished games', text || 'You can find the results in your Game Library.');
  }

  function tend(v) {
    if (!v) return;
    if (v.phase === 'over') file(v);
    // The games before this one, for a phone that slept through their last cards.
    if (v.last) file(v.last);
    if (Array.isArray(v.past)) v.past.forEach(file);
  }

  /* Games this phone played to the end but never heard the end of: the
     signal dropped, the page was shut, the table has since been closed. Each
     table it was at lately is asked once, quietly, when the page opens. */
  function catchUp(skip) {
    try {
      const t = store.get(KEY_TABLE);
      if (t && t.game && t.game.phase === 'over') tend(T.view(t, 'local'));
    } catch (e) { /* not a table this page made */ }
    // Every table is heard from before anything is said, so several games make one sheet and not a stack of them.
    let asked = 1;
    const heard = () => { if (!--asked) tell(); };
    let key = null;
    try {
      key = typeof L.peek === 'function' ? L.deviceKey() : null;
    } catch (e) { /* no tables to ask */ }
    if (key) {
      L.rooms().slice(0, 5).forEach(r => {
        if (!r || r.id === skip) return;
        asked++;
        Promise.resolve(L.peek({ id: r.id, key })).then(out => {
          if (out && out.view) tend(out.view);
          if (out && out.gone) {
            if (Array.isArray(out.games)) out.games.forEach(file);
            L.forget(undefined, r.id);
          }
        }).then(heard, heard);
      });
    }
    heard();
    // A table slow to answer does not hold the others back.
    setTimeout(tell, 3000);
  }

  function kept(v) {
    const filed = file(v);
    said(v);
    if (filed === null) return { ok: false, text: 'You joined after the game ended. The result won’t appear in your library.' };
    if (!filed) return { ok: false, text: 'Couldn’t save the result. Check your phone’s storage and reopen this table to try again.' };
    const pure = v.final ? v.final.pure === true : v.pure === true;
    if (pure && v.substituted) return { ok: true, text: 'Saved to your Game Library. Games with substitutions don’t count toward stats.' };
    return { ok: true, text: pure ? 'Saved to your Game Library and counted in your stats.' : 'Saved to your Game Library. Games with bots don’t count toward stats.' };
  }

  /* ---------- Sitting down and getting up ---------- */

  function detach() {
    if (off) off();
    off = null;
    link = null;
    seats = null;
  }

  // Back to the opening screen. The table carries on without this screen.
  function home(keepSeat, quiet) {
    const l = link;
    detach();
    if (l) l.stop();
    if (keepSeat !== true) store.del(KEY_SEAT);
    P.exit();
    if (!quiet) tell();
  }

  function sit(l, live) {
    const old = link;
    detach();
    if (old) old.stop();
    link = l;
    back = live === false;
    off = l.on(onNews);
    store.set(KEY_SEAT, { kind: l.kind, id: l.id, at: Date.now() });
    P.unlock();
    tend(l.view);
    P.enter(l, hooks, live);
  }

  let thawing = null;
  const seatedIn = (row, v) => v && v.gameNo === row.gameNo && v.startedAt === row.startedAt &&
    playing(v) && v.seats.some(s => s.mine);
  function freezeTable() {
    const l = link;
    const v = l && l.view;
    if (!v || !playing(v) || !v.seats.some(s => s.mine)) return false;
    const entry = {
      kind: l.kind === 'net' ? 'online' : 'shared',
      names: v.seats.map(s => s.name || 'Open seat'), scores: v.scores.slice(),
    };
    if (l.kind === 'local') {
      if (!l.park(state => P.freezer.add(Object.assign(entry, { state, resumeKey: state.id + ':' + state.gameNo })))) return false;
    } else {
      P.freezer.add(Object.assign(entry, {
        roomId: l.id, gameNo: v.gameNo, startedAt: v.startedAt,
        resumeKey: l.id + ':' + v.gameNo + ':' + v.startedAt,
      }));
      l.stop();
    }
    home(false, true);
    return true;
  }

  function onNews() {
    if (!link) return;
    const v = link.view;
    if (thawing && link.id === thawing.roomId && v) {
      const row = thawing;
      thawing = null;
      if (!seatedIn(row, v)) {
        tend(v);
        home(false, true);
        say('Saved table unavailable', 'This game ended, changed, or no longer has a seat on this device. The freezer entry was kept.');
        return;
      }
      try { P.freezer.drop(row.id); } catch (e) { /* keep the backup if cleanup fails */ }
    }
    tend(v);
    // A question about leaving is about the game it was asked in.
    if (leaving && !leaving.el.isConnected) leaving = null;
    if (leaving && v && (v.gameNo !== leaving.gameNo || playing(v) !== leaving.playing)) {
      leaving.close();
      leaving = null;
    }
    if (!seats) return;
    if (!seats.el.isConnected) seats = null;
    else if (v && seats.auto && v.phase !== 'lobby' && v.seats.some(s => s.mine)) seats.close();
    else drawSeats();
  }

  /* Gives the seat up, or closes the table, for good. The request is left to
     finish on its own line while the screen goes home. */
  function endTable() {
    const l = link;
    if (!l) return;
    const v = l.view;
    tend(v);
    const net = l.kind === 'net';
    detach();
    store.del(KEY_SEAT);
    P.exit();
    tell();
    const done = () => l.stop();
    let op;
    try {
      op = net && !(v && v.host) ? l.leave() : l.close();
    } catch (e) {
      op = Promise.resolve();
    }
    Promise.resolve(op).then(done, done);
  }

  const playing = v => v.phase !== 'lobby' && v.phase !== 'over';
  let leaving = null;
  function leaveSheet() {
    const l = link;
    if (!l) return;
    const v = l.view;
    const mine = !!v && v.seats.some(s => s.mine);
    // Nothing here to give up.
    if (!v || !(v.host || mine)) return home();
    const net = l.kind === 'net';
    // A finished game on this phone alone has nothing left to come back to.
    // One that could not be handed to the keeper is kept, to be tried again.
    if (!net && v.phase === 'over') return file(v) === false ? home() : endTable();
    let lede;
    let end;
    if (!net) {
      lede = 'You can resume this game from Play with friends. Ending it removes it from this phone.';
      end = 'End this game';
    } else if (v.host) {
      lede = 'You can come back later. Closing the table ends the game for everyone.';
      end = 'Close the table for everyone';
    } else {
      lede = 'You can leave and keep your seat. If you give it up, another player or a bot can take over.';
      end = 'Give up my seat';
    }
    const sh = P.openSheet('<div class="panel-head"><h2>Leave the table?</h2></div><p class="lede">' + esc(lede) + '</p>' +
      '<div class="actions"><button class="btn primary wide" data-close>Stay at the table</button>' +
      '<button class="btn wide" id="lv-away">Step away for now</button><button class="btn wide warn" id="lv-end">' + esc(end) + '</button></div>', { center: true, tone: 'danger' });
    leaving = { el: sh.el, close: sh.close, gameNo: v.gameNo, playing: playing(v) };
    $('#lv-away', sh.el).addEventListener('click', () => home());
    // In the middle of a game it takes a second, separate tap. The game is looked at when the tap comes.
    let armed = 0;
    $('#lv-end', sh.el).addEventListener('click', e => {
      const now = link === l && l.view ? l.view : v;
      if (playing(now)) {
        if (!armed) {
          armed = Date.now();
          e.currentTarget.textContent = net && !v.host ? 'Tap again to give it up' : net ? 'Tap again to close it for everyone' : 'Tap again to end it';
          return;
        }
        if (Date.now() - armed < 600) return;
      }
      endTable();
    });
  }

  function gone(error) {
    thawing = null;
    const l = link;
    const code = error && error.code;
    const id = l ? l.id : '';
    const met = !!(l && l.view) || back;
    const net = !!l && l.kind === 'net';
    // A table that has closed still hands over the games this phone played to the end.
    const due = l && Array.isArray(l.games) ? l.games : [];
    const kept = due.filter(g => {
      const ok = file(g) === true;
      said(g);
      return ok;
    }).length;
    // A game on this phone that another tab has taken over is still the one this device is sitting at.
    // Games held back from other tables are told once this sheet is out of the way, not underneath it.
    home(!net && code === 'ROOM_GONE', true);
    if (code === 'ROOM_GONE' && net && !met) {
      const sh = say('No table found', 'There’s no open table with the code ' + id + '. Check the code with your host.', '<button class="btn primary wide" id="gn-again">Try another code</button>');
      $('#gn-again', sh.el).addEventListener('click', () => { sh.close(); joinSheet(); });
    } else if (code === 'ROOM_GONE' && net) {
      say('Table closed', 'The host closed this table or it expired after a week of inactivity.' +
        (kept ? ' You can find your results in the Game Library.' : ''));
    } else {
      say('The table cannot be opened', why(error));
    }
    tell();
  }

  const hooks = {
    out(v) {
      showSeats(true);
      // With no seat left here there is no game to interrupt: how this table's games ended is said now.
      // Games from other tables wait for the opening screen.
      if (v && !v.seats.some(s => s.mine)) {
        const ids = [v].concat(v.last || [], v.past || []).map(idOf);
        const here = unsaid.filter(u => ids.indexOf(u.id) >= 0);
        unsaid = unsaid.filter(u => here.indexOf(u) < 0);
        if (here.length) speak(here);
      }
    },
    owed,
    gone,
    over(v) { tend(v); },
    kept,
    leave: leaveSheet,
    freeze: freezeTable,
    manage() { showSeats(false); },
    stuck: drawSeats,
    menu() {
      const v = link && link.view;
      if (v && !v.host) return { title: 'Seats', note: 'Table ' + link.id };
      if (link && link.kind === 'net') {
        const open = !!v && v.seats.some(s => s.open);
        return { title: open ? 'Seats and invites' : 'Seats', note: 'Table ' + link.id };
      }
      return { title: 'Seats', note: 'Change players or add a bot.' };
    },
  };

  /* ---------- The seats ---------- */

  const inviteUrl = id => location.origin + location.pathname + '#join=' + id;
  let qrFor = '';
  let qrSvg = '';
  function qr(id) {
    if (qrFor !== id) {
      qrFor = id;
      try {
        qrSvg = Q.svg(inviteUrl(id));
      } catch (e) {
        qrSvg = '';
      }
    }
    return qrSvg;
  }

  function seatsHtml(v, auto) {
    const net = link.kind === 'net';
    const lobby = v.phase === 'lobby';
    const held = v.seats.filter(s => s.mine).length;
    const open = v.seats.some(s => s.open);
    const hostSeat = v.seats.filter(s => s.host)[0];
    const hostName = hostSeat ? hostSeat.name : 'the host';
    const myTeam = held && !(v.seats[0].mine || v.seats[2].mine) ? 1 : 0;

    const title = !held && !v.host ? (open ? 'Take a seat' : 'The table is full') : lobby ? (open ? 'Waiting for players' : 'Ready to deal') : 'Seats';
    let html = '<div class="panel-head"><h2>' + title + '</h2>' +
      (auto ? '' : '<button class="close" data-close aria-label="Close">&times;</button>') + '</div>';

    // Only while there is a seat to fill: a full table has nobody left to invite.
    if (net && open) {
      const code = qr(v.id);
      html += '<div class="invite">' + (code ? '<div class="qr">' + code + '</div>' : '') +
        '<div><div class="code">' + esc(v.id) + '</div><p>' + (code ? 'Scan the QR code or enter the table code in Join a table.' : 'Enter this code in Join a table.') + '</p>' +
        '<button class="btn" data-act="share">' + (Date.now() - copiedAt < 2500 ? 'Link copied' : 'Share invite link') + '</button></div></div>';
    }

    const row = i => {
      const s = v.seats[i];
      const note = s.open ? (net ? 'Waiting for a player' : 'Empty') : s.kind === 'bot' ? 'Bot' : s.mine ? (held > 1 ? 'On this phone' : 'You') : s.host ? (s === hostSeat ? 'Host' : 'On ' + esc(hostName) + '’s phone') : 'On another phone';
      // Not the host's phone, but the game has waited on this seat so long that anyone at the table may give it to a bot.
      const stuck = !v.host && i === P.stuck();
      const act = v.host || stuck ? 'seat' : s.open ? 'sit' : s.mine && lobby ? 'name' : '';
      const tag = stuck ? '<span class="pill act">Add a bot</span>' : act === 'sit' ? '<span class="pill act">Sit here</span>' : act === 'seat' ? '<span class="pill">Change</span>' : act === 'name' ? '<span class="pill">Rename</span>' : '';
      const inner = '<span class="who">' + (s.open ? 'Open seat' : esc(s.name)) + '<small>' + note + '</small></span>' + tag;
      return act ? '<button class="row place' + (s.open ? ' empty' : '') + '" data-act="' + act + '" data-seat="' + i + '">' + inner + '</button>'
        : '<div class="row place' + (s.open ? ' empty' : '') + '">' + inner + '</div>';
    };
    [myTeam, 1 - myTeam].forEach((t, k) => {
      html += '<p class="team ' + (k ? 'they' : 'we') + '">' + (held ? (k ? 'The other team' : 'Your team') : k ? 'Second team' : 'First team') + '</p>' + row(t) + row(t + 2);
    });

    const people = v.seats.every(s => s.kind === 'human');
    html += '<div class="actions">';
    if (lobby) {
      if (v.host) {
        html += '<p class="await">' + (open ? 'Invite a friend or add a bot to each open seat before dealing.'
          : people ? RATED_NOTE : BOT_NOTE) + '</p>' +
          '<button class="btn primary wide" data-act="deal"' + (open ? ' disabled' : '') + '>Deal the cards</button>';
      } else if (held) {
        html += '<p class="await">Waiting for ' + esc(hostName) + ' to deal the cards.</p>';
      } else {
        if (open) html += '<p class="await">Choose an open seat to join.</p>';
      }
    } else if (v.phase === 'over' && v.host) {
      // The host starts the next game from here too, with or without a seat of their own.
      if (open) html += '<p class="await">Fill the open seats to start another game.</p>';
      html += '<button class="btn primary wide" data-act="again"' + (open ? ' disabled' : '') + '>Play again</button>' + (auto ? '' : '<button class="btn wide" data-close>Back</button>');
    } else if (!held && v.host) {
      html += '<p class="await">Choose a seat to join the game.</p>';
    } else if (!held) {
      html += '<p class="await">' + (v.phase === 'over' ? 'The game is over. ' + (open ? 'Pick an open seat to play the next one.' : esc(hostName) + ' can start another game.')
        : open ? 'Choose an open seat to join this game.' : 'Ask ' + esc(hostName) + ' to open a seat for you.') + '</p>';
    } else {
      if (v.phase !== 'over') {
        html += '<p class="await">' + (!v.pure ? BOT_NOTE
          : v.substituted ? 'A player was replaced, so this game won’t count toward stats.' : RATED_NOTE) + '</p>';
      }
      html += '<button class="btn primary wide" data-close>Back to the table</button>';
    }
    if (auto) html += '<button class="btn wide" data-act="leave">' + (v.host ? (net ? 'Close or leave the table' : 'Leave this game') : held ? 'Leave the table' : 'Back') + '</button>';
    return html + '</div>';
  }

  function drawSeats() {
    if (!seats || !link || !link.view) return;
    $('.panel', seats.el).innerHTML = seatsHtml(link.view, seats.auto);
  }

  /* The sheet of seats. auto is the one the table itself puts up, before the
     first deal or when this device has no seat: it stays until that changes.
     Otherwise the player asked for it and can put it away. */
  function showSeats(auto) {
    if (!link || !link.view) return;
    if (seats && seats.el.isConnected) {
      if (auto && !seats.auto) seats.auto = true;
      drawSeats();
      return;
    }
    const sh = P.openSheet('', { sticky: true, focus: false, onClose() { if (seats && seats.el === sh.el) seats = null; } });
    seats = { el: sh.el, close: sh.close, auto: !!auto };
    sh.el.addEventListener('click', e => {
      const b = e.target.closest('[data-act]');
      if (!b || b.disabled || !link) return;
      const act = b.dataset.act;
      const i = Number(b.dataset.seat);
      if (act === 'share') share();
      else if (act === 'deal') deal(b);
      else if (act === 'again') again(b);
      else if (act === 'leave') leaveSheet();
      else if (act === 'seat') seatSheet(i);
      else if (act === 'sit') sitSheet(i);
      else if (act === 'name') nameSheet('Your name', '', link.view.seats[i].name, name => link.join(i, name).then(() => { store.set(KEY_NAME, name); }));
    });
    drawSeats();
  }

  function deal(b) {
    b.disabled = true;
    link.start().catch(e => {
      if (e && e.code === 'STOPPED') return;
      drawSeats();
      say('Not yet', why(e));
    });
  }

  // The host starts another game from the seats, once every seat is filled.
  function again(b) {
    b.disabled = true;
    const l = link;
    l.act({ kind: 'again', gameNo: l.view.gameNo }).then(() => {
      if (link === l && seats && !seats.auto) seats.close();
    }, e => {
      if (e && e.code === 'STOPPED') return;
      drawSeats();
      say('Not yet', why(e));
    });
  }

  function share() {
    const id = link.id;
    const url = inviteUrl(id);
    const copy = () => {
      const fail = () => say('Copy this link', url);
      try {
        navigator.clipboard.writeText(url).then(() => {
          copiedAt = Date.now();
          drawSeats();
          setTimeout(drawSeats, 2600);
        }, fail);
      } catch (e) {
        fail();
      }
    };
    if (navigator.share) {
      navigator.share({ title: 'Play Rook', text: 'Join my Rook table. The code is ' + id + '.', url }).catch(e => {
        if (!e || e.name !== 'AbortError') copy();
      });
    } else {
      copy();
    }
  }

  /* Asks for a name and hands it to submit, which answers with a promise.
     The sheet stays up, with the reason, until the table takes the name. */
  function nameSheet(title, lede, initial, submit) {
    const sh = P.openSheet(P.headHtml(esc(title)) + (lede ? '<p class="lede">' + esc(lede) + '</p>' : '') +
      '<p class="err" id="nm-err" role="alert"></p>' +
      '<label class="entry">Name<input id="nm-in" maxlength="16" autocomplete="off" autocapitalize="words" autocorrect="off" spellcheck="false" enterkeyhint="done"></label>' +
      '<div class="actions"><button class="btn primary wide" id="nm-go">OK</button></div>', { center: true, focus: false });
    const input = $('#nm-in', sh.el);
    const err = $('#nm-err', sh.el);
    const go = $('#nm-go', sh.el);
    input.value = initial || '';
    input.focus();
    const send = () => {
      if (go.disabled) return;
      const n = named(input.value);
      if (n.error) {
        err.textContent = n.error;
        input.focus();
        return;
      }
      go.disabled = true;
      err.textContent = '';
      let op;
      try {
        op = Promise.resolve(submit(n.name));
      } catch (e) {
        op = Promise.reject(e);
      }
      op.then(() => sh.close(), e => {
        if (e && e.code === 'STOPPED') return sh.close();
        go.disabled = false;
        err.textContent = why(e);
        if (sh.el.isConnected) input.focus();
        return undefined;
      });
    };
    go.addEventListener('click', send);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') send(); });
  }

  // Someone without a seat here sits down. The first seat on a phone is its owner's; a second is a friend sharing it.
  function sitSheet(i) {
    const first = !link.view.seats.some(s => s.mine);
    const known = store.get(KEY_NAME);
    nameSheet(first ? 'Your name' : 'Add a player', first ? 'Use your usual name so your stats stay together.' : 'Enter the name of the person sharing this phone.',
      first && typeof known === 'string' ? known : '', name => link.join(i, name).then(() => { if (first) store.set(KEY_NAME, name); }));
  }

  // The host changes who sits in a seat. Anyone else may only give a stuck seat to a bot.
  function seatSheet(i) {
    const v = link.view;
    const s = v.seats[i];
    const net = link.kind === 'net';
    const playing = v.phase !== 'lobby' && v.phase !== 'over';
    const notes = [];
    if (s.kind === 'human' && !s.open && !s.mine) notes.push(s.name + ' will lose this seat if you change it.');
    if (playing && v.pure && !v.substituted) notes.push('If you replace a player, this game won’t count toward stats.');
    const lede = notes.join(' ');
    let buttons = '';
    if (s.kind !== 'bot') buttons += '<button class="btn wide" data-to="bot">Add a bot</button>';
    if (v.host) {
      if (net && !s.open) buttons += '<button class="btn wide" data-to="open">Open seat for a friend</button>';
      if (!s.mine) buttons += '<button class="btn wide" data-to="here">Add a player on this phone</button>';
      else if (!playing) buttons += '<button class="btn wide" data-to="name">Change name</button>';
    }
    const sh = P.openSheet(P.headHtml(s.open ? 'Open seat' : esc(s.name)) + (lede ? '<p class="lede">' + esc(lede) + '</p>' : '') +
      '<p class="err" id="st-err" role="alert"></p><div class="actions">' + buttons + '</div>', { center: true });
    sh.el.addEventListener('click', e => {
      const b = e.target.closest('[data-to]');
      if (!b || !link) return;
      const to = b.dataset.to;
      if (to === 'here' || to === 'name') {
        sh.close();
        nameSheet(to === 'name' ? 'Change name' : 'Add a player', to === 'name' ? '' : 'Enter the name of the person playing this seat on your phone.',
          to === 'name' ? s.name : '', name => link.setSeat(i, { kind: 'here', name }).then(() => { if (to === 'name' && link.view.seats.filter(x => x.mine).length === 1) store.set(KEY_NAME, name); }));
        return;
      }
      sh.el.querySelectorAll('[data-to]').forEach(x => { x.disabled = true; });
      link.setSeat(i, { kind: to }).then(() => sh.close(), err => {
        if (err && err.code === 'STOPPED') return sh.close();
        sh.el.querySelectorAll('[data-to]').forEach(x => { x.disabled = false; });
        $('#st-err', sh.el).textContent = why(err);
        return undefined;
      });
    });
  }

  /* ---------- Starting and joining ---------- */

  // Round the table from the person setting it up, who is seat 0.
  const PLACES = {
    2: ['Your partner', 'sits across from you', 'your partner'],
    1: ['On your left', 'the other team', 'the player on your left'],
    3: ['On your right', 'the other team', 'the player on your right'],
  };
  const KINDS = [['open', 'Friend’s phone'], ['here', 'This phone'], ['bot', 'Bot']];

  // The game kept on this phone, in a few words, or null.
  function localGame() {
    const t = store.get(KEY_TABLE);
    try {
      if (!t || !Array.isArray(t.seats) || t.seats.length !== 4 || !t.game || !Array.isArray(t.game.scores)) return null;
      const done = store.get(KEY_FILED);
      return {
        names: t.seats.map(s => String(s.name || '')), scores: t.game.scores.map(Number), over: t.game.phase === 'over',
        filed: Array.isArray(done) && done.indexOf('friends-' + t.id + '-' + t.gameNo) >= 0,
      };
    } catch (e) {
      return null;
    }
  }

  function setupSheet() {
    const set = i => '<div class="seat-set" data-seat="' + i + '"><b>' + PLACES[i][0] + '<small>' + PLACES[i][1] + '</small></b>' +
      '<div class="seg" role="radiogroup" aria-label="' + PLACES[i][0] + '">' +
      KINDS.map(k => '<button role="radio" data-kind="' + k[0] + '" aria-checked="' + (lastKinds[i] === k[0]) + '">' + k[1] + '</button>').join('') + '</div>' +
      '<label class="entry"' + (lastKinds[i] === 'here' ? '' : ' hidden') + '>Their name<input maxlength="16" autocomplete="off" autocapitalize="words" autocorrect="off" spellcheck="false" enterkeyhint="done"></label></div>';
    const sh = P.openSheet(P.headHtml('Start a table') +
      '<label class="entry">Your name<input id="fs-me" maxlength="16" autocomplete="off" autocapitalize="words" autocorrect="off" spellcheck="false" enterkeyhint="done"></label>' +
      set(2) + set(1) + set(3) +
      '<p class="fine" id="fs-fine"></p><p class="err" id="fs-err" role="alert"></p>' +
      '<div class="actions"><button class="btn primary wide" id="fs-go"></button></div>', { focus: false });
    const me = $('#fs-me', sh.el);
    const err = $('#fs-err', sh.el);
    const go = $('#fs-go', sh.el);
    const known = store.get(KEY_NAME);
    if (typeof known === 'string') me.value = known;
    let busy = false;
    let replace = 0; // when the warning about the game already on this phone went up

    const kindOf = i => $('.seat-set[data-seat="' + i + '"] [aria-checked="true"]', sh.el).dataset.kind;
    const sync = () => {
      const kinds = [1, 2, 3].map(kindOf);
      const online = kinds.indexOf('open') >= 0;
      const bots = kinds.indexOf('bot') >= 0;
      $('#fs-fine', sh.el).textContent =
        (online ? 'Open the table to get an invite link and code.'
          : kinds.indexOf('here') >= 0 ? 'Pass this phone between turns. You can play offline.'
            : 'You can play offline.') + ' ' + (bots ? BOT_NOTE : RATED_NOTE);
      if (!busy) go.textContent = online ? 'Open the table' : 'Deal the cards';
      replace = 0;
    };
    sh.el.addEventListener('click', e => {
      const b = e.target.closest('.seg button');
      if (!b || busy) return;
      const box = b.closest('.seat-set');
      box.querySelectorAll('.seg button').forEach(x => x.setAttribute('aria-checked', x === b));
      const field = $('.entry', box);
      field.hidden = b.dataset.kind !== 'here';
      if (!field.hidden) $('input', field).focus();
      err.textContent = '';
      sync();
    });
    sync();

    const send = () => {
      if (busy) return;
      // A second tap that was already on its way is not an answer to the warning.
      if (replace && Date.now() - replace < 700) return;
      err.textContent = '';
      const mine = named(me.value);
      if (mine.error) {
        err.textContent = mine.error === 'Enter a name.' ? 'Enter your name.' : mine.error;
        me.focus();
        return;
      }
      const want = [{ kind: 'here', name: mine.name }];
      for (const i of [1, 2, 3]) {
        const kind = kindOf(i);
        const seat = { kind };
        if (kind === 'here') {
          const input = $('.seat-set[data-seat="' + i + '"] input', sh.el);
          const n = named(input.value);
          if (n.error) {
            err.textContent = n.error === 'Enter a name.' ? 'Enter a name for ' + PLACES[i][2] + '.' : n.error;
            input.focus();
            return;
          }
          seat.name = n.name;
        }
        want[i] = seat;
      }
      const mustWinByBid = P.mustWinByBid();
      // The table's own check, made here so "that name is taken" needs no network.
      try {
        T.create({ id: 'CHECK', host: 'local', seats: want, mustWinByBid });
      } catch (e) {
        err.textContent = why(e);
        return;
      }
      const online = want.some(s => s.kind === 'open');
      if (!online) {
        const old = localGame();
        if (old && !replace && (!old.over || !old.filed)) {
          // One game at a time is kept on a phone. Say so before dealing over it, and make going ahead a different button.
          replace = Date.now();
          go.textContent = 'Discard game and deal';
          err.textContent = old.over ? 'The last game hasn’t been saved to your library. A new deal will erase it.'
            : 'Your current game is ' + old.scores[0] + ' to ' + old.scores[1] + '. A new deal will erase it.';
          return;
        }
      }
      store.set(KEY_NAME, mine.name);
      [1, 2, 3].forEach(i => { lastKinds[i] = want[i].kind; });
      if (!online) {
        let l;
        try {
          l = L.newLocal({ seats: want, mustWinByBid });
        } catch (e) {
          err.textContent = why(e);
          return;
        }
        sh.close();
        sit(l, true);
        return;
      }
      busy = true;
      go.disabled = true;
      go.textContent = 'Opening the table';
      L.createNet({ key: L.deviceKey(), seats: want, mustWinByBid }).then(l => {
        // Put away while the table was being made: nobody is coming to it.
        if (!sh.el.isConnected) {
          const done = () => l.stop();
          l.close().then(done, done);
          return;
        }
        sh.close();
        sit(l, true);
      }, e => {
        busy = false;
        go.disabled = false;
        sync();
        err.textContent = why(e);
      });
    };
    go.addEventListener('click', send);
    // The keyboard's Done key puts the keyboard away. Only the button opens the table.
    sh.el.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.target.blur(); });
    sh.el.addEventListener('input', () => {
      err.textContent = '';
      // The warning went with it, so the button goes back to asking.
      if (replace) sync();
    });
    if (!me.value) me.focus();
  }

  // Goes to the online table with this code. fresh says this screen has not been at it before now.
  function joinCode(raw, fresh) {
    const id = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!T.isCode(id)) return false;
    if (link && link.kind === 'net' && link.id === id) return true;
    sit(L.net({ id, key: L.deviceKey() }), fresh !== false);
    return true;
  }

  // What someone typed or pasted where a code goes: the code itself, spaced or not, or a whole invite link.
  function codeIn(raw) {
    let text = String(raw || '');
    const m = /join=([^&#\s]*)/i.exec(text);
    if (m) {
      text = m[1];
      try {
        text = decodeURIComponent(text);
      } catch (e) { /* as typed */ }
    }
    const code = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (m || code.length <= 6) return code;
    // A whole sentence with the code in it, as the share sheet words it: the last word that could be a code.
    const up = text.toUpperCase();
    const fits = (up.match(/[A-Z0-9]+/g) || []).filter(w => T.isCode(w));
    // The word after "code" before any other, and one with a digit in it before a plain word, which may only be a word.
    const aft = [];
    up.replace(/\bCODE(?:[^A-Z0-9]+IS)?[^A-Z0-9]+(?=([A-Z0-9]+))/g, (all, w) => { if (T.isCode(w)) aft.push(w); return all; });
    const dig = a => a.filter(w => /\d/.test(w)).pop();
    return dig(aft) || dig(fits) || aft.pop() || fits.pop() || code;
  }

  function joinSheet() {
    const sh = P.openSheet(P.headHtml('Join a table') +
      '<p class="err" id="fj-err" role="alert"></p>' +
      '<label class="entry">Table code or invite link<input class="code" id="fj-code" maxlength="200" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" enterkeyhint="go"></label>' +
      '<div class="actions"><button class="btn primary wide" id="fj-go">Find table</button></div>', { focus: false });
    const input = $('#fj-code', sh.el);
    const send = () => {
      const code = codeIn(input.value);
      if (!joinCode(code)) {
        $('#fj-err', sh.el).textContent = code.length !== 6 ? 'Enter the six-character code from your host.' : 'Check the code. Table codes don’t use I, O, 0 or 1.';
        input.focus();
      }
    };
    $('#fj-go', sh.el).addEventListener('click', send);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') send(); });
    input.addEventListener('input', () => {
      // A pasted link becomes its code at once, so the box shows what will be looked for.
      if (/join=/i.test(input.value)) input.value = codeIn(input.value);
    });
    input.focus();
  }

  const ago = at => {
    const days = Math.floor((Date.now() - at) / DAY_MS);
    return !at ? '' : days < 1 ? 'Opened today' : days < 2 ? 'Opened yesterday' : 'Opened ' + days + ' days ago';
  };

  function friendsSheet() {
    const chevron = '<span class="go"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></span>';
    let rows = '';
    const mine = localGame();
    if (mine) {
      rows += '<button class="row" data-back="local"><span>Game on this phone<small>' + esc(mine.names.filter(Boolean).join(', ')) + '. ' +
        (mine.over ? 'Finished ' : '') + esc(mine.scores[0] + ' to ' + mine.scores[1]) + '</small></span>' + chevron + '</button>';
    }
    // The server lets a table go after a week with nobody at it.
    for (const r of L.rooms()) {
      if (r.at && Date.now() - r.at > 8 * DAY_MS) {
        L.forget(undefined, r.id);
        continue;
      }
      rows += '<button class="row" data-back="' + esc(r.id) + '"><span>Table ' + esc(r.id) + '<small>' + (ago(r.at) || 'Rejoin table') + '</small></span>' + chevron + '</button>';
    }
    const sh = P.openSheet(P.headHtml('Play with friends') +
      '<p class="lede">Take turns on one phone or play online. Bots can fill any open seats.</p>' +
      '<div class="actions"><button class="btn primary wide" id="fr-new">Start a table</button><button class="btn wide" id="fr-join">Join a table</button></div>' +
      (rows ? '<p class="team">Recent tables</p>' + rows : ''));
    $('#fr-new', sh.el).addEventListener('click', () => { sh.close(); setupSheet(); });
    $('#fr-join', sh.el).addEventListener('click', () => { sh.close(); joinSheet(); });
    sh.el.addEventListener('click', e => {
      const b = e.target.closest('[data-back]');
      if (!b) return;
      sh.close();
      if (b.dataset.back === 'local') {
        const l = L.local();
        if (l) sit(l, false);
        else say('Game unavailable', 'Couldn’t open the saved game on this phone.');
      } else {
        joinCode(b.dataset.back, false);
      }
    });
  }

  /* ---------- Arriving ---------- */

  // An invite link ends in #join= and the code. The code is taken out of the address once read.
  function fromHash() {
    const hash = location.hash || '';
    if (hash.startsWith('#thaw=')) {
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
      try {
        const id = decodeURIComponent(hash.slice(6));
        const row = /^[-A-Za-z0-9_]{1,96}$/.test(id) && P.freezer.read(id);
        if (!row) throw new Error('Missing entry');
        if (row.kind === 'solo') {
          if (link) home(true, true);
          P.thawSolo(row);
        } else if (row.kind === 'shared') {
          const state = row.state;
          const active = JSON.parse(localStorage.getItem(KEY_TABLE));
          if (active && active.game && active.game.phase !== 'over' && JSON.stringify(active) !== JSON.stringify(state)) {
            say('A shared game is already open', 'Freeze or finish the other shared game first. Your freezer entry was kept.');
            return true;
          }
          if (!state || !state.game || state.game.phase === 'over') throw new Error('Invalid game');
          if (active && active.game && active.game.phase === 'over') {
            const view = T.view(active, 'local');
            if ([view, view.last].concat(view.past || []).filter(Boolean).some(game => file(game) === false)) throw new Error('Unable to preserve completed results');
          }
          localStorage.setItem(KEY_TABLE, JSON.stringify(state));
          const l = L.local();
          if (!l) throw new Error('Table unavailable');
          sit(l, false);
          try { P.freezer.drop(id); } catch (e) { /* backup retained */ }
        } else if (row.kind === 'online' && T.isCode(row.roomId) && !link) {
          thawing = row;
          joinCode(row.roomId, false);
        } else throw new Error('Wrong game');
      } catch (e) {
        say('Couldn’t resume game', 'Freeze or finish any other active game first, or check this device’s storage. The freezer entry was kept.');
      }
      return true;
    }
    if (!/^#join=/i.test(hash)) return false;
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch (e) { /* the address keeps the code, which does no harm */ }
    if (!joinCode(codeIn(hash))) say('Invalid invite link', 'Ask the host for a new link or enter their code in Join a table.');
    return true;
  }

  function start() {
    $('#btn-friends').addEventListener('click', () => { P.unlock(); friendsSheet(); });
    addEventListener('hashchange', fromHash);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && link && P.seated()) store.set(KEY_SEAT, { kind: link.kind, id: link.id, at: Date.now() });
    });
    arrive();
    catchUp(link && link.kind === 'net' ? link.id : '');
  }

  function arrive() {
    if (fromHash()) return;
    // Back within the evening: straight to the table this device was sitting at.
    const seat = store.get(KEY_SEAT);
    if (!seat || typeof seat.at !== 'number' || Date.now() - seat.at > SEAT_MS) return;
    if (seat.kind === 'local') {
      const l = L.local();
      if (l && l.view && l.view.phase !== 'over') sit(l, false);
      else {
        if (l) l.stop();
        store.del(KEY_SEAT);
      }
    } else if (!joinCode(seat.id, false)) {
      store.del(KEY_SEAT);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();

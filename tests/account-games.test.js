'use strict';
// Two people, one browser. The real js/firebase-init.js runs against a small
// stand-in for Firebase: one sign-in shared by the page, one cloud document per
// account, and the page's own localStorage.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../js/firebase-init.js'), 'utf8');
const OWNER = 'localOnly:gameDataOwner';
const ASIDE = 'localOnly:setAsideGames';
const RECOVERY = 'localOnly:deletedGameDataRecovery';
const FREEZER = 'localOnly:playedRookFreezer';
const MARKERS = 'localOnly:gameDataResetMarkers';

const game = (id, team = id) => ({ id, timestamp: '2026-12-20T18:00:00.000Z', usTeamName: team, demTeamName: 'x', rounds: [{}] });
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(check, what) {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await settle();
  }
  assert.fail(`timed out waiting for ${what}`);
}

function makeStorage(values, limits) {
  const size = () => [...values].reduce((total, [key, value]) => total + key.length + value.length, 0);
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem(key, value) {
      const text = String(value);
      const next = size() - (values.has(key) ? key.length + values.get(key).length : 0) + key.length + text.length;
      if (next > limits.quota) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
      values.set(key, text);
    },
    removeItem: key => values.delete(key),
    key: index => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
}

function makeElement() {
  const classes = new Set(['hidden']);
  return {
    textContent: '', disabled: false, onclick: null,
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
  };
}

// The browser outlives its pages: storage and the sign-in stay, scripts do not.
function browser({ local = {}, cloud = {}, signedInAs = null, quota = Infinity } = {}) {
  const values = new Map(Object.entries(local).map(([key, value]) => [key, JSON.stringify(value)]));
  const limits = { quota };
  const world = { values, cloud, limits, offline: false, failSignOut: false, anonymousCount: 0, user: signedInAs, pages: [] };
  world.read = key => (values.has(key) ? JSON.parse(values.get(key)) : undefined);
  world.games = uid => (cloud[uid]?.savedGames || []).map(item => item.id).sort();
  world.localGames = () => (world.read('savedGames') || []).map(item => item.id).sort();
  world.setUser = user => {
    world.user = user;
    world.pages.forEach(page => page.authChanged());
  };

  world.openPage = async () => {
    const elements = new Map();
    const element = id => {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    };
    const storageListeners = [];
    const page = { listeners: [], refreshes: 0, home: 0, toasts: [] };
    const requireNetwork = () => {
      if (world.offline) throw Object.assign(new Error('client is offline'), { code: 'unavailable' });
    };
    const snapshot = uid => ({ exists: () => Boolean(cloud[uid]), data: () => structuredClone(cloud[uid] || {}) });
    const write = (ref, fields) => { cloud[ref.uid] = { ...(cloud[ref.uid] || {}), ...structuredClone(fields) }; };
    const auth = { get currentUser() { return world.user; } };
    const window = {
      getRookAppInteractionRevision: () => 0,
      loadCurrentGameState() { page.refreshes += 1; },
      hasActiveGame: active => Boolean(active?.rounds?.length),
      openHomeScreen() { page.home += 1; },
      openModal: id => element(id).classList.remove('hidden'),
      closeModal: id => element(id).classList.add('hidden'),
      showWarningToast: text => page.toasts.push(text),
      // As js/modules/13-home-screen.js words it, from the account in use at that moment.
      renderHomeAuthLabel() { page.homeLabel = world.user && !world.user.isAnonymous ? 'Sign out' : 'Sign in to sync'; },
      addEventListener: (type, listener) => { if (type === 'storage') storageListeners.push(listener); },
    };
    window.window = window;
    const context = {
      window, setTimeout, clearTimeout,
      document: { readyState: 'complete', addEventListener() {}, getElementById: id => (id === 'authLabel' ? null : element(id)) },
      localStorage: makeStorage(values, limits),
      navigator: { get onLine() { return !world.offline; } },
      fetch: async () => { throw new Error('no network in this test'); },
      console: { log() {}, info() {}, warn() {}, error() {} },
      fake: {
        auth,
        doc: (_db, _collection, uid) => ({ uid }),
        getDoc: async ref => { requireNetwork(); return snapshot(ref.uid); },
        setDoc: async (ref, fields) => { requireNetwork(); write(ref, fields); },
        runTransaction: async (_db, operation) => {
          await settle();
          requireNetwork();
          let pending = null;
          const result = await operation({ get: async ref => snapshot(ref.uid), set: (...args) => { pending = args; } });
          requireNetwork();
          if (pending) write(...pending);
          return result;
        },
        onAuthStateChanged: (_auth, listener) => {
          page.listeners.push(listener);
          setTimeout(() => listener(world.user), 0);
        },
        signOut: async () => {
          if (world.failSignOut) throw new Error('sign-out failed');
          world.setUser(null);
        },
        signInAnonymously: async () => {
          requireNetwork();
          await settle();
          if (!world.user) world.setUser({ uid: `anon-${world.anonymousCount += 1}`, isAnonymous: true });
          return { user: world.user };
        },
      },
    };
    const wiring = 'db = {}; auth = fake.auth; doc = fake.doc; getDoc = fake.getDoc; setDoc = fake.setDoc; runTransaction = fake.runTransaction;'
      + 'onAuthStateChanged = fake.onAuthStateChanged; signOut = fake.signOut; signInAnonymously = fake.signInAnonymously;';
    const start = source.lastIndexOf('scheduleFirebaseInitialization();');
    vm.runInNewContext(`${source.slice(0, start)}${wiring}watchAuthState();`, context, { filename: 'firebase-init.js' });
    Object.assign(page, {
      window,
      element,
      authChanged: () => page.listeners.forEach(listener => listener(world.user)),
      storageChanged: event => storageListeners.forEach(listener => listener(event)),
      dialogOpen: () => !element('accountGamesModal').classList.contains('hidden'),
      title: () => element('accountGamesTitle').textContent,
      tap: name => element(`accountGames${name}`).onclick(),
      error: () => element('accountGamesError').textContent,
    });
    world.pages.push(page);
    await settle();
    return page;
  };
  world.signIn = uid => world.setUser({ uid, isAnonymous: false });
  return world;
}

const synced = (world, uid, ids) => until(() => assertEqual(world.games(uid), ids), `${uid} to hold ${ids}`);
const assertEqual = (left, right) => JSON.stringify(left) === JSON.stringify(right);

test('one person: games scored before signing in join the account, with no question asked', async () => {
  const world = browser({ local: { savedGames: [game('a1')] }, cloud: { alice: { savedGames: [game('a0')] } } });
  const page = await world.openPage();
  await synced(world, 'anon-1', ['a1']);
  world.signIn('alice');
  await synced(world, 'alice', ['a0', 'a1']);
  assert.equal(page.dialogOpen(), false);
  assert.deepEqual(world.read(OWNER), { uid: 'alice' });
  assert.deepEqual(world.localGames(), ['a0', 'a1']);
});

test('two people on one browser never get each other’s games', async () => {
  const world = browser({
    local: { savedGames: [game('a1')], teams: { __storageVersion: 2, 'ann|al': {} }, voiceImprovementOptIn: true },
    cloud: { bob: { savedGames: [game('b1')] } },
  });
  const page = await world.openPage();
  world.signIn('alice');
  await synced(world, 'alice', ['a1']);

  // Alice signs out and leaves her games on the device.
  const signingOut = page.window.signOutUser();
  await until(page.dialogOpen, 'the sign-out question');
  assert.equal(page.title(), 'Sign out?');
  page.tap('Secondary');
  assert.equal(await signingOut, true);
  await until(() => world.user?.isAnonymous, 'the anonymous session');
  await settle(); await settle();
  assert.deepEqual(world.localGames(), ['a1'], 'her games are still here');
  assert.equal(world.cloud[world.user.uid], undefined, 'and no anonymous account was given a copy');
  // Not even when something is saved while signed out.
  assert.equal(await page.window.syncToFirestore('savedGames', world.read('savedGames')), false);
  assert.equal(await page.window.syncToFirestore('savedGames', world.read('savedGames'), { replace: true }), false);
  assert.equal(world.cloud[world.user.uid], undefined);

  // Bob signs in.
  world.signIn('bob');
  await until(page.dialogOpen, 'the question about the other games');
  assert.equal(page.title(), 'Games from another account');
  await settle(); await settle();
  assert.deepEqual(world.games('bob'), ['b1'], 'nothing is sent while the question is open');
  assert.equal(await Promise.race([page.window.syncToFirestore('proModeEnabled', true), settle().then(() => 'waiting')]), 'waiting');
  page.tap('Primary');
  await until(() => assertEqual(world.localGames(), ['b1']), 'Bob’s own games');
  await until(() => world.cloud.bob.proModeEnabled === true, 'the save that was waiting');
  assert.deepEqual(world.games('bob'), ['b1']);
  assert.equal(world.cloud.bob.teams, undefined, 'the team names are Alice’s too');
  assert.notEqual(world.cloud.bob.voiceImprovementOptIn, true, 'Bob did not agree to share voice feedback');
  assert.equal(world.read('voiceImprovementOptIn'), undefined);
  assert.equal(page.dialogOpen(), false);
  assert.ok(page.home > 0, 'the scoreboard is not left showing her game');

  // Bob removes his when he leaves, and Alice comes back.
  const bobLeaves = page.window.signOutUser();
  await until(page.dialogOpen, 'the sign-out question');
  page.tap('Primary');
  assert.equal(await bobLeaves, true);
  assert.deepEqual(world.localGames(), []);
  await until(() => world.user?.isAnonymous, 'the anonymous session');
  world.signIn('alice');
  await until(() => assertEqual(world.localGames(), ['a1']), 'Alice’s games');
  await settle(); await settle();
  assert.equal(page.dialogOpen(), false);
  assert.deepEqual(world.games('alice'), ['a1']);
  assert.deepEqual(world.games('bob'), ['b1']);
  assert.equal(world.read(ASIDE), undefined, 'nothing is left set aside');
});

test('games scored after signing out are kept for the account that comes back', async () => {
  const world = browser({ local: { savedGames: [game('a1')] } });
  const page = await world.openPage();
  world.signIn('alice');
  await synced(world, 'alice', ['a1']);
  const leaving = page.window.signOutUser();
  await until(page.dialogOpen, 'the question');
  page.tap('Secondary');
  await leaving;
  await until(() => world.user?.isAnonymous, 'the anonymous session');
  world.values.set('savedGames', JSON.stringify([game('a1'), game('a2')]));
  world.signIn('bob');
  await until(page.dialogOpen, 'the question');
  page.tap('Primary');
  await until(() => world.read(OWNER).uid === 'bob' && !page.dialogOpen(), 'Bob');
  const bobLeaves = page.window.signOutUser();
  assert.equal(await bobLeaves, true, 'with no games there is nothing to ask');
  world.signIn('alice');
  await synced(world, 'alice', ['a1', 'a2']);
  assert.deepEqual(world.games('bob'), []);
});

test('someone with two accounts can still move the games to the other one', async () => {
  const world = browser({ local: { savedGames: [game('a1')], [OWNER]: { uid: 'old' } } });
  const page = await world.openPage();
  world.signIn('new');
  await until(page.dialogOpen, 'the question');
  page.tap('Secondary');
  await synced(world, 'new', ['a1']);
  assert.deepEqual(world.read(OWNER), { uid: 'new' });
  assert.deepEqual(world.localGames(), ['a1']);
});

test('cancelling the sign-in signs out again and changes nothing', async () => {
  const world = browser({ local: { savedGames: [game('a1')], [OWNER]: { uid: 'alice' } }, cloud: { bob: { savedGames: [game('b1')] } } });
  const page = await world.openPage();
  world.signIn('bob');
  await until(page.dialogOpen, 'the question');
  page.window.cancelAccountGamesDialog();
  await until(() => world.user?.isAnonymous && !page.dialogOpen(), 'the sign-out');
  assert.deepEqual(world.read(OWNER), { uid: 'alice' });
  assert.deepEqual(world.localGames(), ['a1']);
  assert.deepEqual(world.games('bob'), ['b1']);
});

test('closing the app with the question open asks again next time', async () => {
  const world = browser({ local: { savedGames: [game('a1')], [OWNER]: { uid: 'alice' } } });
  const first = await world.openPage();
  world.signIn('bob');
  await until(first.dialogOpen, 'the question');
  world.pages.length = 0; // closed
  const second = await world.openPage();
  await until(second.dialogOpen, 'the question again');
  assert.deepEqual(world.games('bob'), []);
});

test('games are removed at sign-out only once the account is known to hold them', async () => {
  const world = browser({ local: { savedGames: [game('a1')] } });
  const page = await world.openPage();
  world.signIn('alice');
  await synced(world, 'alice', ['a1']);
  world.values.set('savedGames', JSON.stringify([game('a1'), game('a2')])); // not uploaded yet

  world.offline = true;
  const signingOut = page.window.signOutUser();
  await until(page.dialogOpen, 'the question');
  page.tap('Primary');
  await until(page.error, 'the warning');
  assert.match(page.error(), /nothing was removed/);
  assert.equal(world.user.uid, 'alice', 'still signed in');
  assert.deepEqual(world.localGames(), ['a1', 'a2']);

  world.offline = false;
  page.tap('Primary');
  assert.equal(await signingOut, true);
  assert.deepEqual(world.games('alice'), ['a1', 'a2'], 'the last game went up first');
  assert.deepEqual(world.localGames(), []);
  assert.deepEqual(world.read(OWNER), { uid: '' });
  assert.equal(page.dialogOpen(), false);
});

test('a cloud write that is refused, or a sign-out that fails, removes nothing', async () => {
  const world = browser({ local: { savedGames: [game('a1')] } });
  const page = await world.openPage();
  world.signIn('alice');
  await synced(world, 'alice', ['a1']);
  world.failSignOut = true;
  const signingOut = page.window.signOutUser();
  await until(page.dialogOpen, 'the question');
  page.tap('Primary');
  await until(page.error, 'the warning');
  assert.deepEqual(world.localGames(), ['a1']);
  assert.equal(page.element('accountGamesPrimary').disabled, false, 'the buttons work again');
  page.tap('Cancel');
  assert.equal(await signingOut, false);
  assert.equal(world.user.uid, 'alice');
  assert.equal(page.dialogOpen(), false);
});

test('asking to sign out twice does not sign out behind the open question', async () => {
  const world = browser({ local: { savedGames: [game('a1')] } });
  const page = await world.openPage();
  world.signIn('alice');
  await synced(world, 'alice', ['a1']);
  const first = page.window.signOutUser();
  await until(page.dialogOpen, 'the question');
  assert.equal(await page.window.signOutUser(), false);
  assert.equal(world.user.uid, 'alice', 'still signed in');
  assert.equal(page.dialogOpen(), true, 'and still asking');
  page.tap('Cancel');
  assert.equal(await first, false);
  assert.equal(world.user.uid, 'alice');
});

test('while games are being saved the dialog cannot be answered or dismissed', async () => {
  const world = browser({ local: { savedGames: [game('a1')] } });
  const page = await world.openPage();
  world.signIn('alice');
  await synced(world, 'alice', ['a1']);
  const signingOut = page.window.signOutUser();
  await until(page.dialogOpen, 'the question');
  page.tap('Primary');
  await until(() => page.element('accountGamesCancel').disabled, 'the buttons to switch off');
  assert.match(page.element('accountGamesStatus').textContent, /saved to your account/);
  page.window.cancelAccountGamesDialog();
  assert.equal(await signingOut, true, 'the removal goes through');
});

test('what only this device holds is named before it is erased, and set aside with the rest', async () => {
  const local = {
    savedGames: [game('a1')], [OWNER]: { uid: 'alice' }, proModeEnabled: true,
    [RECOVERY]: { entries: { savedGames: [game('gone')] }, expiresAt: '2099-01-01T00:00:00.000Z' },
    [FREEZER]: [{ id: 'f1' }],
  };
  const world = browser({ local, signedInAs: { uid: 'alice', isAnonymous: false } });
  const page = await world.openPage();
  await synced(world, 'alice', ['a1']);
  const leaving = page.window.signOutUser();
  await until(page.dialogOpen, 'the question');
  assert.match(page.element('accountGamesNote').textContent, /recently deleted games and frozen Play Rook games/);
  page.tap('Primary');
  await leaving;
  assert.equal(world.read(RECOVERY), undefined);
  assert.equal(world.read(FREEZER), undefined);

  const shared = browser({ local });
  const other = await shared.openPage();
  shared.signIn('bob');
  await until(other.dialogOpen, 'the question');
  other.tap('Primary');
  await until(() => shared.read(OWNER).uid === 'bob', 'Bob');
  assert.equal(shared.read(RECOVERY), undefined, 'Bob cannot restore Alice’s deleted games');
  assert.equal(shared.read(FREEZER), undefined);
  await until(() => shared.cloud.bob, 'Bob’s merge');
  assert.equal(await other.window.signOutUser(), true);
  shared.signIn('alice');
  await until(() => shared.read(RECOVERY) && shared.read(FREEZER), 'Alice’s own');
  assert.deepEqual(shared.read(FREEZER), [{ id: 'f1' }]);
});

test('a device too full to set games aside keeps them and sends nothing', async () => {
  const world = browser({ local: { savedGames: [game('a1')], [OWNER]: { uid: 'alice' } } });
  const page = await world.openPage();
  world.limits.quota = [...world.values].reduce((total, [key, value]) => total + key.length + value.length, 0) + 5;
  const before = new Map(world.values);
  world.signIn('bob');
  await until(page.dialogOpen, 'the question');
  page.tap('Primary');
  await until(page.error, 'the warning');
  assert.match(page.error(), /too full/);
  assert.deepEqual(new Map(world.values), before);
  assert.deepEqual(world.games('bob'), []);
  page.tap('Cancel');
  await until(() => !page.dialogOpen(), 'the dialog to close');
});

test('a device that was signed out before owners were recorded asks whose games these are', async () => {
  const known = { agreed: { 'anon-old': '', alice: '', 'anon-new': '' }, lastUid: 'anon-new' };
  const world = browser({ local: { savedGames: [game('a1')], [MARKERS]: known } });
  const page = await world.openPage();
  world.signIn('bob');
  await until(page.dialogOpen, 'the question');
  assert.equal(page.title(), 'Are these games yours?');
  page.tap('Secondary'); // No, keep separate
  await until(() => assertEqual(world.localGames(), []), 'the games to be set aside');
  await until(() => world.read(OWNER).uid === 'bob', 'Bob');
  world.signIn('alice');
  await synced(world, 'alice', ['a1']);

  // The account that was used here before, and a device only ever used signed out, are not asked.
  for (const [uid, markers] of [['alice', known], ['alice', { agreed: { 'anon-old': '' }, lastUid: 'anon-old' }]]) {
    const again = browser({ local: { savedGames: [game('a1')], [MARKERS]: markers } });
    const same = await again.openPage();
    again.signIn(uid);
    await synced(again, uid, ['a1']);
    assert.equal(same.dialogOpen(), false);
  }
});

test('games changing hands in one tab reach the other', async () => {
  const world = browser({ local: { savedGames: [game('a1')], [OWNER]: { uid: 'alice' }, proModeEnabled: true } });
  const page = await world.openPage();
  world.signIn('bob');
  await until(page.dialogOpen, 'the question');
  // The other tab answered: her games are gone from storage and Bob owns the rest.
  world.values.delete('savedGames');
  const oldValue = world.values.get(OWNER);
  world.values.set(OWNER, JSON.stringify({ uid: 'bob' }));
  const refreshes = page.refreshes;
  page.storageChanged({ key: OWNER, oldValue, newValue: world.values.get(OWNER) });
  await until(() => !page.dialogOpen(), 'the question to close');
  assert.ok(page.refreshes > refreshes, 'the old game is no longer in memory');
  await until(() => world.cloud.bob, 'Bob’s merge');
  assert.equal(world.read(ASIDE), undefined);
});

test('Home says whether someone is signed in even when signing in brings no new games', async () => {
  const world = browser({ local: { savedGames: [game('a1')], [OWNER]: { uid: 'alice' } }, cloud: { alice: { savedGames: [game('a1')] } } });
  const page = await world.openPage();
  await until(() => world.user?.isAnonymous && page.homeLabel, 'the anonymous session');
  assert.equal(page.homeLabel, 'Sign in to sync');
  const refreshes = page.refreshes;
  world.signIn('alice');
  assert.equal(page.homeLabel, 'Sign out');
  // A save is sent only after the sign-in's merge has finished.
  assert.equal(await page.window.syncToFirestore('proModeEnabled', true), true);
  assert.equal(page.refreshes, refreshes, 'nothing else drew Home again');

  // Signed out with no network, the anonymous session never comes.
  world.offline = true;
  const leaving = page.window.signOutUser();
  await until(page.dialogOpen, 'the question');
  page.tap('Secondary');
  assert.equal(await leaving, true);
  assert.equal(page.homeLabel, 'Sign in to sync');
});

test('a backup never carries the owner or another account’s games', () => {
  const storage = readFileSync(path.join(__dirname, '../js/modules/03-storage-icons-presets.js'), 'utf8');
  const list = storage.match(/const DEVICE_BOOKKEEPING_STORAGE_KEYS = new Set\(\[([\s\S]*?)\]\)/)[1];
  assert.match(list, /GAME_DATA_OWNER_KEY/);
  assert.match(list, /SET_ASIDE_GAMES_KEY/);
  for (const [name, key] of [['GAME_DATA_OWNER_KEY', 'gameDataOwner'], ['SET_ASIDE_GAMES_KEY', 'setAsideGames']]) {
    const line = `const ${name} = \`\${LOCAL_ONLY_STORAGE_PREFIX}${key}\``;
    assert.ok(storage.includes(line) && source.includes(line), `${name} is the same in both files`);
  }
});

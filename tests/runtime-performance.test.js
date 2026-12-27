const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { gzipSync, inflateSync } = require('node:zlib');

const root = path.join(__dirname, '..');
const modules = require('../scripts/app-module-files.cjs');
const voiceModules = ['js/modules/09-voice-tools.js', 'js/modules/09-voice-scoring.js'];
const probabilityModules = ['js/modules/10-probability-explanation.js'];
const statsModules = ['js/modules/12-stats-engine.js', 'js/modules/12-stats-charts.js', 'js/modules/12-stats-ui.js'];
const read = file => readFileSync(path.join(root, file), 'utf8');

// Run the real classic scripts without CommonJS exports, in their browser order.
// Fake clocks let lifecycle tests prove elapsed time without sleeping.
function createRuntime(bundled, readyState = 'loading') {
  const noop = () => {};
  const listeners = { document: new Map(), window: new Map() };
  const elements = new Map();
  const storage = new Map();
  const frames = [];
  const intervals = new Map();
  let now = 100000;
  let nextTimer = 0;
  let measurements = 0;
  let stylesApplied = true; // what getComputedStyle reports for the --rook-styles marker
  const timeouts = [];
  function element() {
    const classes = new Set();
    return {
      style: { setProperty: noop, removeProperty: noop }, dataset: {}, inert: false,
      textContent: '', innerHTML: '', scrollHeight: 900, offsetWidth: 280,
      classList: {
        add: name => classes.add(name), remove: name => classes.delete(name),
        contains: name => classes.has(name),
        toggle(name, enabled) {
          const shouldAdd = enabled ?? !classes.has(name);
          if (shouldAdd) classes.add(name); else classes.delete(name);
          return shouldAdd;
        },
      },
      insertAdjacentHTML(position, html) { this.innerHTML += html; }, closest: () => null,
      appendChild: noop, remove: noop, setAttribute: noop, removeAttribute: noop, hasAttribute: () => false, getAttribute: () => null,
      addEventListener: noop, removeEventListener: noop, focus: noop, blur: noop,
      querySelector: () => null, querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 0, left: 0, width: 390, height: 100 }),
    };
  }
  const listen = target => (name, callback, options) => {
    const list = listeners[target].get(name) || [];
    list.push({ callback, options });
    listeners[target].set(name, list);
  };
  const document = {
    hidden: false, readyState, body: element(), head: element(),
    documentElement: element(), addEventListener: listen('document'),
    createElement: element, querySelector: () => null, querySelectorAll: () => [],
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
  };
  const localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
    key: index => [...storage.keys()][index] ?? null,
    get length() { return storage.size; },
  };
  const context = vm.createContext({
    console, document, localStorage, URL, atob,
    navigator: { userAgent: 'test', platform: 'test' },
    location: { hostname: 'localhost', origin: 'http://localhost' },
    innerHeight: 844, innerWidth: 390, addEventListener: listen('window'),
    matchMedia: () => ({ matches: false, addEventListener: noop }),
    getComputedStyle: () => {
      measurements += 1;
      return { paddingTop: '0', getPropertyValue: name => (name === '--rook-styles' ? (stylesApplied ? '1' : '') : '0') };
    },
    Date: class extends Date { static now() { return now; } },
    requestAnimationFrame: callback => frames.push(callback),
    setTimeout: (callback, ms) => { timeouts.push({ callback, ms }); return ++nextTimer; }, clearTimeout: noop,
    setInterval: callback => { intervals.set(++nextTimer, callback); return nextTimer; },
    clearInterval: id => intervals.delete(id),
  });
  vm.runInContext('window = globalThis; self = globalThis;', context);
  const run = code => vm.runInContext(code, context);
  for (const file of bundled ? ['js/app.bundle.js'] : modules.filter(file => ![...voiceModules, ...probabilityModules, ...statsModules].includes(file))) {
    run(read(file));
  }
  return {
    run, document, elements, frames, intervals, localStorage, timeouts,
    get measurements() { return measurements; },
    setStylesApplied(value) { stylesApplied = value; },
    advance(ms) { now += ms; },
    event(target, name, payload = {}) {
      for (const { callback } of listeners[target].get(name) || []) callback(payload);
    },
    listeners,
    loadVoice() { for (const file of bundled ? ['js/voice-score.bundle.js'] : voiceModules) run(read(file)); },
    loadProbability() { for (const file of bundled ? ['js/probability-explanation.bundle.js'] : probabilityModules) run(read(file)); },
    loadStats() { for (const file of bundled ? ['js/stats.bundle.js'] : statsModules) run(read(file)); },
  };
}

for (const bundled of [false, true]) {
  const label = bundled ? 'production bundles' : 'source modules';

  test(`${label}: viewport bursts use one frame and one safe-area measurement`, () => {
    const app = createRuntime(bundled);
    app.run('for (let i = 0; i < 30; i++) scheduleViewportCompatibilitySync();');
    assert.equal(app.frames.length, 1);
    app.frames.shift()();
    assert.equal(app.measurements, 1);
    assert.equal(app.elements.get('bodyRoot').classList.contains('app-content-overflows'), true);
    app.run('innerHeight = 1000; scheduleViewportCompatibilitySync();');
    app.frames.shift()();
    assert.equal(app.measurements, 2);
    assert.equal(app.elements.get('bodyRoot').classList.contains('app-content-overflows'), false);
  });

  test(`${label}: timer sleeps when idle or hidden and recovers elapsed time exactly`, () => {
    const app = createRuntime(bundled);
    app.run('initializeCurrentGameTimer(); initializeCurrentGameTimer();');
    assert.equal(app.intervals.size, 0);
    app.run('ensureCurrentGameTimerStarted(); syncCurrentGameTimerInterval();');
    assert.equal(app.intervals.size, 1);
    app.advance(5000);
    app.document.hidden = true;
    app.event('document', 'visibilitychange');
    assert.equal(app.intervals.size, 0);
    app.event('window', 'pagehide');
    const saved = JSON.parse(app.localStorage.getItem('activeGameState'));
    app.advance(60000);
    app.document.hidden = false;
    app.event('document', 'visibilitychange');
    assert.equal(app.intervals.size, 0, 'pagehide keeps ticks stopped until pageshow');
    app.event('window', 'pageshow');
    assert.equal(app.intervals.size, 1);
    assert.equal(app.run('getCurrentGameTime(state)'), 65000);
    app.run(`state = normalizeLoadedGameTimerState(${JSON.stringify(saved)});`);
    assert.equal(app.run('getCurrentGameTime(state)'), 65000, 'reload restores all hidden time');
    app.advance(15000);
    app.event('document', 'pointerdown');
    [...app.intervals.values()][0]();
    const touched = app.localStorage.getItem('activeGameState');
    assert.equal(app.run(`getCurrentGameTime(normalizeLoadedGameTimerState(${touched}))`), 80000, 'ticks persist the latest touch');
    app.run('state = settleCurrentGameTimer(state); updateState({ gameOver: true });');
    assert.equal(app.intervals.size, 0);
    app.advance(10000);
    assert.equal(app.run('getCurrentGameTime(state)'), 80000);
    app.run('resetGame();');
    assert.equal(app.intervals.size, 0);
    app.run('ensureCurrentGameTimerStarted();');
    assert.equal(app.intervals.size, 1);
  });

  test(`${label}: unchanged timer text does not rewrite the DOM`, () => {
    const app = createRuntime(bundled);
    const timer = app.document.getElementById('currentGameTimerValue');
    let writes = 0;
    let text = '00:00';
    Object.defineProperty(timer, 'textContent', {
      get: () => text, set: value => { text = value; writes++; },
    });
    app.run('updateCurrentGameTimerDisplay();');
    const initialWrites = writes;
    app.run('updateCurrentGameTimerDisplay(); updateCurrentGameTimerDisplay();');
    assert.equal(writes, initialWrites);
  });

  test(`${label}: win odds need no download, unpack only the table in use, and rate the players once`, () => {
    const app = createRuntime(bundled);
    app.run(`
      state = { ...DEFAULT_STATE, usPlayers: ['Ann', 'Bob'], demPlayers: ['Cy', 'Di'], rounds: [
        { biddingTeam: 'us', bidAmount: 120, usPoints: 140, demPoints: 40,
          runningTotals: { us: 140, dem: 40 } }
      ] };
      globalThis.testGames = [{ id: 'test', winner: 'us', rounds: state.rounds, usPlayers: ['Ann', 'Bob'], demPlayers: ['Cy', 'Di'] }];
      globalThis.fits = 0;
      const fitRatings = fitOpponentAdjustedPlayerRatings;
      fitOpponentAdjustedPlayerRatings = (...args) => { fits += 1; return fitRatings(...args); };
      globalThis.predicted = getWinProbability(state, testGames);
    `);
    assert.equal(app.run('Object.keys(PLAY_OUT_TABLES).join()'), 'standard');
    app.run(`
      for (const bidAmount of ['120', '125', '130']) getWinProbability({ ...state, biddingTeam: 'us', bidAmount }, testGames);
      getWinProbability(state, JSON.parse(JSON.stringify(testGames)));
    `);
    assert.equal(app.run('fits'), 1, 'choosing bids, or reading the same library again, does not refit the ratings');
    app.loadProbability();
    app.run('state.showWinProbability = true; globalThis.explained = generateProbabilityBreakdown();');
    assert.equal(app.run('explained.includes(`<strong>${getWinProbability(state, getRatedGames()).us}%</strong>`)'), true);
    app.run("setLocalStorage('rookMustWinByBid', true); getWinProbability(state, testGames);");
    assert.equal(app.run('Object.keys(PLAY_OUT_TABLES).join()'), 'standard,mustWin');
    assert.doesNotMatch(read(bundled ? 'js/app.bundle.js' : 'js/modules/02-win-prob-engine.js'), /model_runtime/);
  });

  test(`${label}: probability explanation loads once from the Pages base path`, async () => {
    const app = createRuntime(bundled);
    assert.equal(app.run('typeof generateProbabilityBreakdown'), 'undefined');
    app.document.baseURI = 'https://marvj69.github.io/rook_score/index.html';
    const scripts = [];
    app.document.createElement = () => ({
      events: {}, addEventListener(name, callback) { this.events[name] = callback; }, remove() {},
    });
    app.document.head.appendChild = script => scripts.push(script);
    const first = app.run('loadProbabilityExplanation()');
    const concurrent = app.run('loadProbabilityExplanation()');
    assert.equal(first, concurrent);
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].src, 'https://marvj69.github.io/rook_score/js/probability-explanation.bundle.js');
    app.loadProbability();
    scripts[0].events.load();
    await first;
    await app.run('loadProbabilityExplanation()');
    assert.equal(scripts.length, 1);
    assert.equal(app.run('typeof generateProbabilityBreakdown'), 'function');
  });

  test(`${label}: probability explanation can retry a failed download`, async () => {
    const app = createRuntime(bundled);
    app.document.baseURI = 'http://localhost/';
    const scripts = [];
    app.document.createElement = () => ({
      events: {}, removed: false,
      addEventListener(name, callback) { this.events[name] = callback; },
      remove() { this.removed = true; },
    });
    app.document.head.appendChild = script => scripts.push(script);
    const first = app.run('loadProbabilityExplanation()');
    scripts[0].events.error();
    await assert.rejects(first, /could not load/);
    assert.equal(scripts[0].removed, true);
    const retry = app.run('loadProbabilityExplanation()');
    assert.equal(scripts.length, 2);
    app.loadProbability();
    scripts[1].events.load();
    await retry;
  });

  test(`${label}: statistics stay out of the core and load once, script and styles, from the Pages base path`, async () => {
    const app = createRuntime(bundled);
    for (const name of ['renderStatisticsApp', 'buildStatsModel', 'statsRenderOverview', 'getStatsModel']) {
      assert.equal(app.run(`typeof ${name}`), 'undefined', `${name} belongs to the lazy bundle`);
    }
    assert.equal(app.run('typeof openStatisticsModal'), 'function');
    assert.equal(app.run('typeof getStatisticsRoster'), 'function', 'voice resolves names from the core roster');
    app.document.baseURI = 'https://marvj69.github.io/rook_score/index.html';
    const added = [];
    app.document.createElement = tag => ({
      tag, events: {}, addEventListener(name, callback) { this.events[name] = callback; }, remove() {},
    });
    app.document.head.appendChild = node => added.push(node);
    const first = app.run('loadStatistics()');
    app.run('loadStatistics()');
    assert.equal(added.length, 2, 'one script and one stylesheet, however many callers');
    const script = added.find(node => node.tag === 'script');
    const link = added.find(node => node.tag === 'link');
    assert.equal(script.src, 'https://marvj69.github.io/rook_score/js/stats.bundle.js');
    assert.equal(link.href, 'https://marvj69.github.io/rook_score/css/stats.css');
    assert.equal(link.rel, 'stylesheet');
    app.loadStats();
    script.events.load();
    link.events.load();
    await first;
    assert.equal(app.run('typeof renderStatisticsApp'), 'function');
    await app.run('loadStatistics()');
    assert.equal(added.length, 2, 'nothing loads twice');
  });

  test(`${label}: statistics can retry a failed download, and a missing stylesheet never blocks them`, async () => {
    const app = createRuntime(bundled);
    app.document.baseURI = 'http://localhost/';
    const added = [];
    app.document.createElement = tag => ({
      tag, events: {}, removed: false,
      addEventListener(name, callback) { this.events[name] = callback; },
      remove() { this.removed = true; },
    });
    app.document.head.appendChild = node => added.push(node);
    const first = app.run('loadStatistics()');
    added.find(node => node.tag === 'script').events.error();
    added.find(node => node.tag === 'link').events.error();
    await assert.rejects(first, /could not load/);
    assert.equal(added.find(node => node.tag === 'script').removed, true);
    const retry = app.run('loadStatistics()');
    const scripts = added.filter(node => node.tag === 'script');
    const links = added.filter(node => node.tag === 'link');
    assert.equal(scripts.length, 2, 'the script is requested again');
    assert.equal(links.length, 2, 'so is the stylesheet that failed');
    app.loadStats();
    scripts[1].events.load();
    links[1].events.error();
    await retry;
  });

  test(`${label}: opening Statistics shows the sheet at once, draws it when the bundle lands, and says so when it cannot`, async () => {
    const game = { usPlayers: ['Ann', 'Bob'], demPlayers: ['Cy', 'Di'], usTeamName: 'Ann & Bob', demTeamName: 'Cy & Di', winner: 'us',
      timestamp: new Date(100000 - 3600000).toISOString(), finalScore: { us: 520, dem: 300 },
      rounds: [{ biddingTeam: 'us', bidAmount: 120, usPoints: 130, demPoints: 50, runningTotals: { us: 130, dem: 50 } }] };
    const open = () => {
      const app = createRuntime(bundled);
      app.document.baseURI = 'http://localhost/';
      app.localStorage.setItem('savedGames', JSON.stringify([game]));
      const added = [];
      app.document.createElement = tag => ({ tag, events: {}, addEventListener(name, callback) { this.events[name] = callback; }, remove() {} });
      app.document.head.appendChild = node => added.push(node);
      // The sheet ships with its loading placeholder and aria-busy, as index.html has them.
      const content = app.document.getElementById('statisticsModalContent');
      const attributes = new Set(['aria-busy']);
      Object.assign(content, { hasAttribute: name => attributes.has(name), setAttribute: name => attributes.add(name), removeAttribute: name => attributes.delete(name) });
      content.innerHTML = '<div class="st-skeleton"></div><p class="sr-only" role="status">Loading statistics…</p>';
      return { app, added, content, attributes, opening: app.run('openStatisticsModal()') };
    };

    const good = open();
    assert.equal(good.app.document.getElementById('statisticsModal').classList.contains('hidden'), false, 'the sheet is up before anything has loaded');
    assert.equal(good.app.run('typeof renderStatisticsApp'), 'undefined');
    good.app.loadStats();
    good.added.find(node => node.tag === 'script').events.load();
    good.added.find(node => node.tag === 'link').events.load();
    assert.equal(await good.opening, true);
    assert.match(good.app.document.getElementById('statisticsModalContent').innerHTML, /st-hero/);
    assert.equal(await good.app.run('openStatisticsModal()'), true, 'already loaded, so it draws straight away');

    const broken = open();
    broken.added.find(node => node.tag === 'script').events.error();
    broken.added.find(node => node.tag === 'link').events.error();
    assert.equal(await broken.opening, false);
    assert.match(broken.app.document.getElementById('statisticsModalContent').innerHTML, /Statistics didn't load/);
    assert.match(broken.app.document.getElementById('statisticsModalContent').innerHTML, /openStatisticsModal\(\)/);
    assert.equal(broken.attributes.has('aria-busy'), false);

    // Trying again goes back to the loading placeholder instead of leaving the old error up while it waits.
    const retry = broken.app.run('openStatisticsModal()');
    assert.match(broken.content.innerHTML, /st-skeleton/);
    assert.doesNotMatch(broken.content.innerHTML, /didn't load/);
    assert.equal(broken.attributes.has('aria-busy'), true);
    assert.equal(broken.added.filter(node => node.tag === 'script').length, 2, 'the script is requested again');
    broken.app.loadStats();
    broken.added.filter(node => node.tag === 'script')[1].events.load();
    broken.added.filter(node => node.tag === 'link')[1].events.load();
    assert.equal(await retry, true);
    assert.match(broken.content.innerHTML, /st-hero/);
  });

  test(`${label}: a stylesheet that failed once is requested again the next time Statistics opens`, async () => {
    const app = createRuntime(bundled);
    app.document.baseURI = 'http://localhost/';
    app.localStorage.setItem('savedGames', JSON.stringify([]));
    const added = [];
    app.document.createElement = tag => ({ tag, events: {}, addEventListener(name, callback) { this.events[name] = callback; }, remove() {} });
    app.document.head.appendChild = node => added.push(node);
    const opening = app.run('openStatisticsModal()');
    app.loadStats();
    added.find(node => node.tag === 'script').events.load();
    added.find(node => node.tag === 'link').events.error(); // the script arrived; the stylesheet did not
    assert.equal(await opening, true);
    assert.equal(added.filter(node => node.tag === 'link').length, 1);
    assert.equal(await app.run('openStatisticsModal()'), true);
    assert.equal(added.filter(node => node.tag === 'link').length, 2, 'opened again, the stylesheet gets another try');
    added.filter(node => node.tag === 'link')[1].events.load();
    await app.run('openStatisticsModal()');
    assert.equal(added.filter(node => node.tag === 'link').length, 2, 'once it is in, it is not requested again');
  });

  test(`${label}: classic global handlers and lazy voice integration survive packaging`, () => {
    const app = createRuntime(bundled);
    assert.equal(app.run('getVoiceScoreRuntime()'), null);
    for (const name of ['handleTeamClick', 'handleFormSubmit', 'handleUndo', 'handleRedo',
      'startHistoryEdit', 'openSettingsModal', 'openSavedGamesModal', 'openStatisticsModal']) {
      assert.equal(app.run(`typeof ${name}`), 'function', name);
    }
    for (const name of ['touchstart', 'touchmove', 'touchend']) {
      const listener = app.listeners.document.get(name).find(entry => entry.callback.name.startsWith('onTouch'));
      assert.equal(listener?.options?.passive, true, `${name} menu tracking is passive`);
    }
    app.loadVoice();
    assert.equal(app.run('typeof getVoiceScoreRuntime().refreshVoiceScoreControls'), 'function');
    assert.equal(app.run('normalizeVoiceScorePlan({ status: "answer", message: "Us leads.", actions: [{ type: "undo" }] }).actions.length'), 0);
    assert.equal(app.run('Object.keys(VOICE_TOOLS.actions).length > 0 && window.ROOK_VOICE_TOOLS === VOICE_TOOLS'), true);
    assert.equal(app.run('validateBid(125)'), '');
    assert.equal(app.run('validateBid(123)').length > 0, true);
  });
}

for (const bundled of [false, true]) {
  const label = bundled ? 'production bundles' : 'source modules';

  test(`${label}: the game library renders large collections a page at a time`, () => {
    const app = createRuntime(bundled);
    const games = Array.from({ length: 100 }, (_, i) => ({
      usTeamName: i === 90 ? 'Zelda & Link' : 'Alice & Bob', demTeamName: 'Cara & Dan',
      winner: 'us', timestamp: new Date(100000 - i * 36e5).toISOString(),
      finalScore: { us: 500 + i, dem: 200 }, rounds: [],
    }));
    app.localStorage.setItem('savedGames', JSON.stringify(games));
    const list = app.elements.get('savedGamesList') || app.document.getElementById('savedGamesList');
    const scroller = app.document.getElementById('savedGamesScroll');
    const cards = () => (list.innerHTML.match(/<article /g) || []).length;

    app.run("switchGamesTab('completed')");
    assert.equal(cards(), 30);
    assert.equal((list.innerHTML.match(/library-enter/g) || []).length > 0, true);
    assert.equal((list.innerHTML.match(/game-card[^"]*library-enter/g) || []).length, 8);

    Object.assign(scroller, { scrollHeight: 5000, clientHeight: 800, scrollTop: 0 });
    assert.equal(app.run('loadMoreLibraryGames()'), false);
    scroller.scrollTop = 3500;
    assert.equal(app.run('loadMoreLibraryGames()'), true);
    assert.equal(cards(), 60);
    assert.equal(scroller.scrollTop, 3500);

    // A delete re-render keeps everything already loaded and the scroll position.
    app.run('renderGamesWithFilter({ keepPosition: true })');
    assert.equal(cards(), 60);
    assert.equal(scroller.scrollTop, 3500);

    // Search covers games that were never rendered, and resets to the top.
    app.document.getElementById('gameSearchInput').value = 'zelda';
    app.run('renderGamesWithFilter()');
    assert.equal(cards(), 1);
    assert.match(list.innerHTML, /viewSavedGame\(90,/);
    assert.equal(scroller.scrollTop, 0);

    // Oldest-first sort reaches the end of the list with no duplicate cards.
    app.document.getElementById('gameSearchInput').value = '';
    app.document.getElementById('gameSortSelect').value = 'oldest';
    app.run('renderGamesWithFilter()');
    assert.match(list.innerHTML, /viewSavedGame\(99,/);
    for (let i = 0; i < 5; i++) { scroller.scrollTop = 1e6; app.run('loadMoreLibraryGames()'); }
    assert.equal(cards(), 100);
    assert.equal(new Set(list.innerHTML.match(/viewSavedGame\(\d+,/g)).size, 100);
  });

  test(`${label}: saving games refreshes cached library search text`, () => {
    const app = createRuntime(bundled);
    app.run("setLocalStorage('savedGames', [{ usTeamName: 'Old Name', demTeamName: 'Them', timestamp: '2026-01-01T00:00:00Z', finalScore: { us: 500, dem: 100 } }], { sync: false })");
    assert.equal(app.run("getLibrarySearchText(getLocalStorage('savedGames')[0]).includes('old name')"), true);
    app.run("{ const games = getLocalStorage('savedGames'); games[0].usTeamName = 'New Name'; setLocalStorage('savedGames', games, { sync: false }); }");
    assert.equal(app.run("getLibrarySearchText(getLocalStorage('savedGames')[0]).includes('new name')"), true);
  });

  test(`${label}: Home launch is stable and initialization only runs once`, () => {
    const app = createRuntime(bundled);
    app.localStorage.setItem('localOnly:onboardingCompleted', 'true');
    app.document.documentElement.classList.add('home-boot');
    app.run('initializeRookApp()');
    const home = app.elements.get('homeScreen');
    assert.equal(home.inert, false);
    assert.equal(home.classList.contains('home-animate'), false);
    assert.equal(app.document.body.classList.contains('home-open'), true);
    assert.equal(app.document.documentElement.classList.contains('home-boot'), false);
    const keydownListeners = app.listeners.document.get('keydown').length;
    app.event('document', 'DOMContentLoaded');
    assert.equal(app.listeners.document.get('keydown').length, keydownListeners);
    app.run('closeHomeScreen(); openHomeScreen()');
    assert.equal(home.classList.contains('home-animate'), true, 'later Home navigation still animates');
  });

  test(`${label}: a parsed document starts local play before DOMContentLoaded`, () => {
    const app = createRuntime(bundled, 'interactive');
    assert.equal(app.run('rookAppInitialized'), true);
    const listeners = app.listeners.document.get('keydown').length;
    app.event('document', 'DOMContentLoaded');
    assert.equal(app.listeners.document.get('keydown').length, listeners);
  });

  test(`${label}: Home controls wait for full styling even when the core is ready`, () => {
    const app = createRuntime(bundled);
    const styles = app.document.getElementById('appStyles');
    styles.tagName = 'LINK';
    app.localStorage.setItem('localOnly:onboardingCompleted', 'true');
    app.run('initializeRookApp()');
    assert.equal(app.run('rookAppInitialized'), false);
    styles.dataset.loaded = 'true';
    app.run('initializeRookApp()');
    assert.equal(app.run('rookAppInitialized'), true);
    assert.equal(app.elements.get('homeScreen').inert, false);
  });

  test(`${label}: restoring an active game hides the page only until styles and initialization are ready`, () => {
    const app = createRuntime(bundled);
    const styles = app.document.getElementById('appStyles');
    styles.tagName = 'LINK';
    app.localStorage.setItem('localOnly:onboardingCompleted', 'true');
    app.localStorage.setItem('activeGameState', JSON.stringify({ biddingTeam: 'us', bidAmount: '125' }));
    app.document.documentElement.classList.add('app-boot');
    app.run('initializeRookApp()');
    assert.equal(app.run('rookAppInitialized'), false);
    assert.equal(app.document.documentElement.classList.contains('app-boot'), true);
    styles.dataset.loaded = 'true';
    app.run('initializeRookApp()');
    assert.equal(app.run('rookAppInitialized'), true);
    assert.equal(app.document.documentElement.classList.contains('app-boot'), false);
    assert.equal(app.run('isHomeScreenOpen()'), false);
    assert.equal(app.run('state.biddingTeam'), 'us');
  });

  test(`${label}: the app waits for the stylesheet to be in effect, not merely loaded`, () => {
    const app = createRuntime(bundled);
    const styles = app.document.getElementById('appStyles');
    styles.tagName = 'LINK';
    styles.dataset.loaded = 'true'; // the load event fired, but the browser has not applied the sheet yet
    app.setStylesApplied(false);
    app.localStorage.setItem('localOnly:onboardingCompleted', 'true');
    app.document.documentElement.classList.add('app-boot');
    app.run('initializeRookApp()');
    assert.equal(app.run('rookAppInitialized'), false);
    assert.equal(app.timeouts.length, 1, 'it asks again shortly');
    assert.ok(app.timeouts[0].ms <= 50);
    app.timeouts.shift().callback();
    assert.equal(app.run('rookAppInitialized'), false, 'still waiting');
    assert.equal(app.document.documentElement.classList.contains('app-boot'), true, 'nothing is revealed unstyled');
    app.setStylesApplied(true);
    app.timeouts.shift().callback();
    assert.equal(app.run('rookAppInitialized'), true);
    assert.equal(app.document.documentElement.classList.contains('app-boot'), false);
  });

  test(`${label}: a stylesheet that never applies, or fails, cannot keep the app from starting`, () => {
    const never = createRuntime(bundled);
    const styles = never.document.getElementById('appStyles');
    styles.tagName = 'LINK';
    styles.dataset.loaded = 'true';
    never.setStylesApplied(false);
    never.localStorage.setItem('localOnly:onboardingCompleted', 'true');
    never.run('initializeRookApp()');
    let polls = 0;
    while (never.timeouts.length && !never.run('rookAppInitialized')) { never.timeouts.shift().callback(); polls += 1; assert.ok(polls < 1000, 'bounded'); }
    assert.equal(never.run('rookAppInitialized'), true, 'starts after a bounded wait');
    assert.ok(polls >= 50, 'but only after waiting a good while');

    const failed = createRuntime(bundled);
    const failedStyles = failed.document.getElementById('appStyles');
    failedStyles.tagName = 'LINK';
    failedStyles.dataset.loaded = 'error';
    failed.setStylesApplied(false);
    failed.localStorage.setItem('localOnly:onboardingCompleted', 'true');
    failed.run('initializeRookApp()');
    assert.equal(failed.run('rookAppInitialized'), true, 'a failed sheet starts the app at once');
  });

  // Every panel the shared Escape / backdrop handlers know starts hidden, as in the real page.
  const MODAL_IDS = ['noticeModal', 'confirmationModal', 'savedGamesModal', 'viewSavedGameModal', 'aboutModal', 'bugReportModal', 'versionInfoModal',
    'statisticsModal', 'entityStatisticsModal', 'teamSelectionModal', 'resumeGameModal', 'settingsModal', 'themeModal', 'presetEditorModal', 'tableTalkModal',
    'probabilityModal', 'dealerOrderModal', 'dealerPairSelectionModal', 'zeroPointsModal', 'rematchDealerModal', 'voiceExperimentalOnboardingModal', 'deleteGameDataModal',
    'accountGamesModal'];
  function startedApp({ onboarded = true } = {}) {
    const app = createRuntime(bundled);
    if (onboarded) app.localStorage.setItem('localOnly:onboardingCompleted', 'true');
    for (const id of [...MODAL_IDS, 'onboarding']) app.document.getElementById(id).classList.add('hidden');
    app.run('initializeRookApp()');
    const keydown = key => {
      const event = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.event('document', 'keydown', event);
      return event;
    };
    const isOpen = id => !app.elements.get(id).classList.contains('hidden');
    return { app, keydown, isOpen };
  }

  test(`${label}: Escape closes a notice before a confirmation, a confirmation before the menu, the menu before the keypad`, () => {
    const { app, keydown, isOpen } = startedApp();
    const sheet = app.document.getElementById('scoreKeypadSheet');
    // Nothing open: Escape does nothing at all.
    assert.equal(keydown('Escape').defaultPrevented, false);

    app.run("activeScoreKeypadTarget = 'points'");
    app.run('setMenuOpenState(true)');
    app.elements.get('confirmationModal').classList.remove('hidden');
    app.elements.get('noticeModal').classList.remove('hidden');

    assert.equal(keydown('Escape').defaultPrevented, true);
    assert.equal(isOpen('noticeModal'), false, 'the notice sits above everything');
    assert.equal(isOpen('confirmationModal'), true);
    keydown('Escape');
    assert.equal(isOpen('confirmationModal'), false);
    assert.equal(app.elements.get('menu').classList.contains('show'), true, 'the menu waits for the dialogs above it');

    keydown('Escape');
    assert.equal(app.elements.get('menu').classList.contains('show'), false);
    assert.equal(sheet.classList.contains('score-keypad-sheet--closing'), false, 'the keypad is still up');

    assert.equal(keydown('Escape').defaultPrevented, true);
    assert.equal(sheet.classList.contains('score-keypad-sheet--closing'), true, 'then the keypad goes');
    assert.equal(keydown('a').defaultPrevented, false, 'other keys are left alone');
  });

  test(`${label}: the drawer reports its state and keeps the page behind it out of reach`, () => {
    const { app } = startedApp();
    const el = id => app.elements.get(id);
    const announced = {};
    el('hamburgerIcon').setAttribute = (name, value) => { announced[name] = value; };
    app.run('closeHomeScreen()');
    app.run('toggleMenu()');
    assert.equal(el('menu').classList.contains('show'), true);
    assert.equal(el('menu').inert, false);
    assert.deepEqual(announced, { 'aria-expanded': 'true', 'aria-label': 'Close Menu' }, 'a screen reader hears the state');
    assert.equal(el('menuOverlay').classList.contains('show'), true);
    assert.equal(app.document.body.classList.contains('overflow-hidden'), true);
    assert.equal(el('app').inert, true);
    assert.equal(el('versionBadge').inert, true);
    assert.equal(el('hamburgerIcon').inert, false, 'the button that closes the drawer stays usable');

    // A panel opened over the drawer (the microphone can) and closed again: the drawer is still open,
    // so the page behind it must stay out of reach, and the drawer itself is out of reach while the panel is up.
    app.run('activateModalEnvironment()');
    assert.equal(el('menu').inert, true);
    assert.equal(el('hamburgerIcon').inert, true);
    assert.equal(el('versionBadge').inert, true);
    app.run('deactivateModalEnvironment()');
    assert.equal(el('menu').classList.contains('show'), true);
    assert.equal(el('menu').inert, false);
    assert.equal(el('app').inert, true);
    assert.equal(el('versionBadge').inert, true);
    assert.equal(el('hamburgerIcon').inert, false);

    app.run('toggleMenu()');
    assert.equal(el('menu').inert, true);
    assert.equal(el('app').inert, false);
    assert.equal(el('versionBadge').inert, false);
    assert.deepEqual(announced, { 'aria-expanded': 'false', 'aria-label': 'Open Menu' });
    assert.equal(el('menuOverlay').classList.contains('show'), false);
    assert.equal(app.document.body.classList.contains('overflow-hidden'), false);
  });

  test(`${label}: canceled menu swipes restore the drawer instead of committing a system gesture`, () => {
    const { app } = startedApp();
    app.run('closeHomeScreen()');
    const menu = app.elements.get('menu');
    const overlay = app.elements.get('menuOverlay');
    const touch = (name, x, y) => app.event('document', name, {
      touches: name === 'touchcancel' ? [] : [{ identifier: 7, clientX: x, clientY: y }],
      changedTouches: [{ identifier: 7, clientX: x, clientY: y }],
    });

    touch('touchstart', 5, 400);
    touch('touchmove', 180, 405);
    touch('touchcancel', 180, 405);
    assert.equal(menu.classList.contains('show'), false, 'a canceled edge swipe cannot open the menu');
    assert.equal(menu.inert, true);
    assert.equal(overlay.classList.contains('show'), false);
    assert.equal(app.document.body.classList.contains('overflow-hidden'), false);

    app.run('setMenuOpenState(true)');
    touch('touchstart', 220, 400);
    touch('touchmove', 20, 405);
    touch('touchcancel', 20, 405);
    assert.equal(menu.classList.contains('show'), true, 'canceling a closing swipe keeps the menu open');
    assert.equal(menu.inert, false);
    assert.equal(menu.style.transform, '');
    assert.equal(menu.style.transition, '');
    assert.equal(overlay.style.opacity, '');
  });

  test(`${label}: vertical menu scrolling and app-switch swipes do not drag the drawer`, () => {
    const { app } = startedApp();
    app.run('closeHomeScreen()');
    const menu = app.elements.get('menu');
    for (const open of [false, true]) {
      app.run(`setMenuOpenState(${open})`);
      const startX = open ? 220 : 5;
      const endX = open ? 100 : 125;
      app.event('document', 'touchstart', { touches: [{ identifier: 7, clientX: startX, clientY: 650 }] });
      app.event('document', 'touchmove', { touches: [{ identifier: 7, clientX: endX, clientY: 200 }] });
      assert.equal(menu.style.transform || '', '', 'vertical movement never writes a horizontal transform');
      app.event('document', 'touchend', { touches: [], changedTouches: [{ identifier: 7, clientX: endX, clientY: 200 }] });
      assert.equal(menu.classList.contains('show'), open);
    }
  });

  test(`${label}: backgrounding or losing focus clears an interrupted menu drag`, () => {
    const { app } = startedApp();
    app.run('closeHomeScreen()');
    const menu = app.elements.get('menu');
    for (const [target, name] of [['window', 'blur'], ['window', 'pagehide'], ['document', 'visibilitychange'], ['window', 'pageshow']]) {
      app.run('setMenuOpenState(true)');
      app.event('document', 'touchstart', { touches: [{ identifier: 7, clientX: 220, clientY: 400 }] });
      app.event('document', 'touchmove', { touches: [{ identifier: 7, clientX: 20, clientY: 405 }] });
      app.document.hidden = true;
      app.document.visibilityState = 'hidden';
      app.event(target, name);
      assert.equal(menu.style.transform, '', `${name} clears the transform even when no touchend arrives`);
      assert.equal(menu.style.transition, '');
      assert.equal(app.elements.get('menuOverlay').style.opacity, '');
      assert.equal(menu.classList.contains('show'), true, `${name} preserves the intended open state`);
      app.event('document', 'touchend', { touches: [] });
      assert.equal(menu.classList.contains('show'), true, 'a late touchend cannot change it');
      app.document.hidden = false;
      app.document.visibilityState = 'visible';
    }
  });

  test(`${label}: a menu action during a swipe cannot be undone by the old touchend`, () => {
    const { app } = startedApp();
    app.run('closeHomeScreen(); setMenuOpenState(true)');
    app.event('document', 'touchstart', { touches: [{ identifier: 7, clientX: 220, clientY: 400 }] });
    app.event('document', 'touchmove', { touches: [{ identifier: 7, clientX: 190, clientY: 405 }] });
    app.run('closeMenuOverlay()'); // Sign-in and other menu actions close the drawer themselves.
    app.event('document', 'touchend', { touches: [] });
    assert.equal(app.elements.get('menu').classList.contains('show'), false);
    assert.equal(app.elements.get('menu').inert, true);
    assert.equal(app.document.body.classList.contains('overflow-hidden'), false);
  });

  test(`${label}: horizontal menu swipes still work, with taps and extra fingers left alone`, () => {
    const { app } = startedApp();
    app.run('closeHomeScreen()');
    const menu = app.elements.get('menu');
    const point = (x, y, identifier = 7) => ({ identifier, clientX: x, clientY: y });
    const move = (start, end) => {
      app.event('document', 'touchstart', { touches: [start] });
      app.event('document', 'touchmove', { touches: [end] });
      app.event('document', 'touchend', { touches: [], changedTouches: [end] });
    };
    move(point(5, 400), point(200, 405));
    assert.equal(menu.classList.contains('show'), true);
    move(point(220, 400), point(30, 405));
    assert.equal(menu.classList.contains('show'), false);
    move(point(5, 400), point(50, 405));
    assert.equal(menu.classList.contains('show'), false, 'a short opening swipe settles closed');

    app.event('document', 'touchstart', { touches: [point(5, 400)] });
    app.event('document', 'touchend', { touches: [], changedTouches: [point(5, 400)] });
    assert.equal(menu.classList.contains('show'), false, 'a tap is not a swipe');
    app.event('document', 'touchstart', { touches: [point(5, 400)] });
    app.event('document', 'touchmove', { touches: [point(200, 405), point(210, 420, 8)] });
    app.event('document', 'touchend', { touches: [] });
    assert.equal(menu.classList.contains('show'), false, 'a second finger cancels the gesture');
    assert.equal(menu.style.transform, '');
    assert.equal(app.elements.get('menuOverlay').classList.contains('show'), false);
  });

  test(`${label}: opening and closing panels keeps only the top one live and gives focus back`, () => {
    const { app } = startedApp();
    const el = id => app.elements.get(id);
    const lower = el('settingsModal');
    const upper = el('confirmationModal');
    const order = [lower, upper]; // the later one is painted on top (equal layers)
    app.document.querySelectorAll = selector => (selector === '.modal' ? order.filter(modal => !modal.classList.contains('hidden')) : []);

    let focused = null;
    const opener = { isConnected: true, closest: () => null, focus() { focused = this; app.document.activeElement = this; } };
    app.document.activeElement = opener;
    app.run("openModal('settingsModal')"); // remembers what had focus, before the page goes inert
    app.document.activeElement = lower;
    assert.equal(lower.inert, false, 'the only panel is live');

    app.run("openModal('confirmationModal')");
    assert.equal(lower.inert, true, 'the panel under another is out of reach');
    assert.equal(upper.inert, false);

    // Closing the top one brings the one below back, and leaves the closed one usable for its next opening.
    upper.inert = true;
    app.run("closeModal('confirmationModal')");
    assert.equal(upper.inert, false, 'a closed panel is not left inert');
    assert.equal(lower.inert, false, 'the panel underneath comes back');

    app.run("closeModal('settingsModal')");
    assert.equal(focused, opener, 'focus goes back to what had it when the first panel opened');
  });

  test(`${label}: a game landing under an open sheet does not make the page behind it reachable`, () => {
    const { app } = startedApp();
    const el = id => app.elements.get(id);
    assert.equal(app.run('isHomeScreenOpen()'), true);
    app.document.body.classList.add('modal-open'); // a sheet is open over Home
    app.run('closeHomeScreen()');
    for (const id of ['app', 'hamburgerIcon', 'versionBadge']) assert.equal(el(id).inert, true, `${id} stays out of reach`);
    app.document.body.classList.remove('modal-open');
    app.run('deactivateModalEnvironment()');
    for (const id of ['app', 'hamburgerIcon', 'versionBadge']) assert.equal(el(id).inert, false, `${id} is back once the sheet closes`);
  });

  test(`${label}: a panel opening over the walkthrough, not Home, is what the keys and focus follow`, () => {
    const { app, keydown, isOpen } = startedApp({ onboarded: false });
    const el = id => app.elements.get(id);
    assert.equal(app.document.body.classList.contains('onboarding-open'), true);
    let focusedHome = false;
    el('homeNewGameBtn').focus = () => { focusedHome = true; };
    app.document.body.classList.add('modal-open'); // the voice consent dialog opens over the walkthrough
    el('voiceExperimentalOnboardingModal').classList.remove('hidden');

    assert.equal(keydown('Escape').defaultPrevented, true);
    assert.equal(isOpen('voiceExperimentalOnboardingModal'), false, 'Escape closes the dialog on top');
    assert.equal(app.document.body.classList.contains('onboarding-open'), true, 'and leaves the walkthrough running');

    // Finishing the walkthrough while a panel is still open must not hand Home the keys or the focus.
    app.document.body.classList.add('modal-open');
    app.run("finishOnboarding('skipped')");
    assert.equal(el('homeScreen').inert, true);
    assert.equal(focusedHome, false);
  });

  test(`${label}: backdrop taps close a panel, but not one that just opened or a drag that began on a field`, () => {
    const { app, isOpen } = startedApp();
    const modal = app.elements.get('settingsModal');
    const field = { id: 'a field inside the panel' };
    const press = (target) => app.event('document', 'pointerdown', { target });
    const click = (target) => app.event('document', 'click', { target });

    modal.classList.remove('hidden');
    modal.dataset.openedAt = String(app.run('Date.now()')); // it has just opened
    press(modal);
    click(modal);
    assert.equal(isOpen('settingsModal'), true, 'the second tap of a double tap on its opener lands on the backdrop');

    app.advance(1000);
    press(field); // selecting text in a field and letting go over the backdrop
    click(modal);
    assert.equal(isOpen('settingsModal'), true, 'a drag that began elsewhere is not a backdrop tap');

    press(modal);
    click(modal);
    assert.equal(isOpen('settingsModal'), false, 'a plain tap on the backdrop closes it');
  });

  test(`${label}: the bid preset editor and the rematch dialog leave backdrop dismissal to the shared handler`, () => {
    const { app } = startedApp();
    const clickListeners = id => {
      const added = [];
      const modal = app.elements.get(id);
      modal.addEventListener = (type) => added.push(type);
      return added;
    };
    const editor = clickListeners('presetEditorModal');
    app.run('openPresetEditorModal()');
    assert.equal(editor.includes('click'), false, 'a private handler would not see where the press began');

    const rematch = clickListeners('rematchDealerModal');
    app.run("updateState({ usPlayers: ['Ann', 'Bob'], demPlayers: ['Cy', 'Di'] }); openRematchDealerModal()");
    assert.equal(rematch.includes('click'), false);
  });

  test(`${label}: a different game landing on the scoreboard drops what was typed, remembered, and scrolled for the last one`, () => {
    const { app } = startedApp();
    const typedForTheLastGame = () => app.run(`
      ephemeralCustomBid = '130'; ephemeralPoints = '45'; activeScoreKeypadTarget = 'points';
      state.savedScoreInputStates = { us: { bidAmount: '130', customBidValue: '', showCustomBid: false, enterBidderPoints: false }, dem: null };
      state.historyEdit = { idx: 0, field: 'us' };
    `);
    const leftBehind = () => app.run(`[ephemeralCustomBid, ephemeralPoints, activeScoreKeypadTarget, JSON.stringify(state.savedScoreInputStates), state.historyEdit].join('|')`);
    const nothingLeft = '|||{"us":null,"dem":null}|';
    const epoch = () => app.run('historyScrollEpoch');
    app.localStorage.setItem('freezerGames', JSON.stringify([{
      id: 'frozen-1', usPlayers: ['Ann', 'Bob'], demPlayers: ['Cy', 'Di'], finalScore: { us: 200, dem: 150 },
      startingTotals: { us: 0, dem: 0 }, rounds: [], timestamp: '2026-01-01T00:00:00.000Z', accumulatedTime: 1000,
    }]));

    typedForTheLastGame();
    let before = epoch();
    app.run('loadFreezerGame(0, { confirm: false })');
    assert.equal(leftBehind(), nothingLeft, 'resuming a frozen game');
    assert.equal(epoch(), before + 1, 'the History list of the old game is not the one that was scrolled');
    assert.equal(app.run('getHistoryScrollKey(0)'), `0:${before + 1}`);

    typedForTheLastGame();
    before = epoch();
    app.document.getElementById('resumeUsScore').value = '200';
    app.document.getElementById('resumeDemScore').value = '150';
    app.run('handleResumeGameSubmit({ preventDefault() {} })');
    assert.equal(leftBehind(), nothingLeft, 'starting from paper scores');
    assert.equal(epoch(), before + 1);

    typedForTheLastGame();
    before = epoch();
    app.run('resetGame()');
    assert.equal(epoch() > before, true, 'a new game');
    assert.equal(app.run('[ephemeralCustomBid, ephemeralPoints, activeScoreKeypadTarget].join("|")'), '||');
  });

  test(`${label}: starting a paper game by voice drops what was typed for the game it replaces`, () => {
    const { app } = startedApp();
    app.loadVoice();
    app.run(`ephemeralCustomBid = '130'; ephemeralPoints = '45'; activeScoreKeypadTarget = 'points';`);
    app.run('applyVoiceScoreStartPaperGame({ usScore: 200, demScore: 150 })');
    assert.equal(app.run('[ephemeralCustomBid, ephemeralPoints, activeScoreKeypadTarget].join("|")'), '||');
    assert.equal(app.run('JSON.stringify(state.startingTotals)'), '{"us":200,"dem":150}');
  });

  test(`${label}: early authentication waits for the shared client and returns its result`, async () => {
    const app = createRuntime(bundled);
    app.run(`
      authCalls = [];
      firebaseClientLoadPromise = new Promise(resolve => { resolveFirebaseClient = resolve; });
      earlySignIn = window.signInWithGoogle('home');
      earlySignOut = window.signOutUser('menu');
    `);
    assert.equal(app.run('authCalls.length'), 0);
    app.run(`
      window.signInWithGoogle = async source => { authCalls.push(source); return { uid: 'test-user' }; };
      window.signOutUser = async source => { authCalls.push(source); return 'signed-out'; };
      window.startFirebaseInitialization = () => {};
      resolveFirebaseClient();
    `);
    const [user, signedOut] = await app.run('Promise.all([earlySignIn, earlySignOut])');
    assert.equal(user.uid, 'test-user');
    assert.equal(signedOut, 'signed-out');
    assert.equal(app.run('authCalls.join(",")'), 'home,menu');
  });
}

test('early Home destination handles empty and invalid saves without hiding active games', () => {
  const bootScript = read('index.html').match(/<script>([\s\S]*?)<\/script>/)[1];
  const fixtures = [
    [null, true], ['null', true], ['{}', true], ['[]', true], ['"bad"', true], ['{broken', true],
    [{ rounds: [], dealers: [], usPlayers: [], demPlayers: [] }, true],
    [{ rounds: [null, false, 5, []] }, true],
    [{ usPlayers: [' ', 15, 'ignored third player'] }, true],
    [{ startingTotals: { us: 'bad', dem: '0' } }, true],
    [{ rounds: [{}] }, false], [{ biddingTeam: 'us' }, false], [{ gameOver: true }, false],
    [{ dealers: ['Alice'] }, false], [{ usPlayers: [' Alice '] }, false],
    [{ startingTotals: { us: '-120', dem: 0 } }, false],
  ];
  for (const [state, expectedHome] of fixtures) {
    const classes = new Set();
    vm.runInNewContext(bootScript, {
      localStorage: { getItem: key => key !== 'activeGameState' ? null : typeof state === 'object' && state !== null ? JSON.stringify(state) : state },
      document: { documentElement: { classList: { add: name => classes.add(name), contains: name => classes.has(name) } } },
      setTimeout: () => {},
    });
    assert.equal(classes.has('home-boot'), expectedHome, JSON.stringify(state));
    assert.equal(classes.has('app-boot'), !expectedHome, JSON.stringify(state));
  }
  const classes = new Set();
  vm.runInNewContext(bootScript, {
    localStorage: { getItem: () => { throw new Error('Storage blocked'); } },
    document: { documentElement: { classList: { add: name => classes.add(name), contains: name => classes.has(name) } } },
    setTimeout: () => {},
  });
  assert.equal(classes.has('home-boot'), true);
});

// Runs the head boot script against stored values; returns its root classes,
// the injected first-frame color rule, and its pending timers.
function runBootScript(stored) {
  const classes = new Set();
  const styles = [];
  const timers = [];
  vm.runInNewContext(read('index.html').match(/<script>([\s\S]*?)<\/script>/)[1], {
    localStorage: { getItem: key => stored[key] ?? null },
    document: {
      documentElement: { classList: { add: name => classes.add(name), contains: name => classes.has(name), remove: name => classes.delete(name) } },
      createElement: () => ({}),
      head: { appendChild: style => styles.push(style) },
    },
    setTimeout: (callback, ms) => timers.push({ callback, ms }),
  });
  return { classes, style: styles[0], timers };
}

test('launch paints saved team colors in the first frame, sanitized like the app', () => {
  const { style } = runBootScript({ customUsColor: '"#16A34A"', customDemColor: '"f90"' });
  assert.equal(style.id, 'rookBootColors');
  assert.match(style.textContent, /^body\{--primary-color:#16A34A;.*--accent-color:#ff9900;.*\}$/);
  assert.equal(runBootScript({ customUsColor: '"#12"', customDemColor: '"red"' }).style, undefined);
  assert.equal(runBootScript({}).style, undefined);
  const demOnly = runBootScript({ customDemColor: '"#ef4444"' }).style.textContent;
  assert.match(demOnly, /--accent-color:#ef4444;/);
  assert.doesNotMatch(demOnly, /--primary-color/);
  // Initialization owns the colors afterwards; the first-frame copy must go.
  assert.match(read('js/modules/14-initialization-and-exports.js'), /initializeCustomThemeColors\(\);[^\n]*\n\s*document\.getElementById\("rookBootColors"\)\?\.remove\(\);/);
});

test('launch Home stays hidden until it is filled in, with a timed fallback reveal', () => {
  const home = runBootScript({});
  assert.equal(home.timers.length, 1);
  assert.ok(home.timers[0].ms >= 1000 && home.timers[0].ms <= 4000);
  home.timers[0].callback();
  assert.equal(home.classes.has('home-boot-timeout'), true);

  const initialized = runBootScript({});
  initialized.classes.delete('home-boot');
  initialized.timers[0].callback();
  assert.equal(initialized.classes.has('home-boot-timeout'), false, 'no stray class after initialization');
  assert.equal(runBootScript({ activeGameState: '{"rounds":[{}]}' }).timers.length, 0);

  const inline = read('index.html').match(/<style id="rook-startup-styles">([\s\S]*?)<\/style>/)[1];
  for (const css of [read('css/app.css'), inline]) {
    assert.match(css, /html\.home-boot \.home-screen__inner\s*\{\s*opacity:\s*0;?\s*\}/);
    assert.match(css, /html\.home-boot\.home-boot-timeout \.home-screen__inner\s*\{\s*opacity:\s*1;?\s*\}/);
    // Nothing may still be animating toward its styled state when a boot class lifts.
    assert.match(css, /html\.app-boot \*::after\s*\{\s*transition:\s*none !important;?\s*\}/);
    // The menu sits under Home's transparent background; keep it out of sight.
    assert.match(css, /body\.home-open nav,\s*body\.home-open #menuOverlay,/);
  }
});

test('an activated update reloads only once the untouched app is in the background', () => {
  const source = read('js/modules/14-initialization-and-exports.js');
  const listeners = { document: new Map(), serviceWorker: new Map() };
  const listen = map => (name, callback) => map.set(name, callback);
  let reloads = 0;
  let interactions = 0;
  const document = { visibilityState: 'visible', addEventListener: listen(listeners.document) };
  const context = vm.createContext({
    document,
    window: { location: { reload: () => { reloads += 1; } }, addEventListener: () => {} },
    navigator: { serviceWorker: { controller: {}, addEventListener: listen(listeners.serviceWorker) } },
    console: { info: () => {} },
    getRookAppInteractionRevision: () => interactions,
    shouldReloadForServiceWorkerUpdate: (hasController, atStartup, current) => Boolean(hasController) && current === atStartup,
  });
  vm.runInContext(source.match(/if \('serviceWorker' in navigator\) \{[\s\S]*?\n\}\n/)[0], context);

  listeners.document.get('visibilitychange')();
  assert.equal(reloads, 0, 'backgrounding without an update does nothing');
  listeners.serviceWorker.get('controllerchange')();
  assert.equal(reloads, 0, 'an update never swaps the page on screen');
  document.visibilityState = 'hidden';
  listeners.document.get('visibilitychange')();
  assert.equal(reloads, 1);
  listeners.document.get('visibilitychange')();
  assert.equal(reloads, 1, 'reloads once');
});

test('service worker lookups stay inside this version cache on the shared Pages origin', () => {
  const source = read('service-worker.js');
  assert.doesNotMatch(source.replace(/\/\/.*$/gm, ''), /caches\.match\(/);
  assert.match(source, /async function matchAppCache\(request\) \{\s*const cache = await caches\.open\(CACHE_NAME\);/);
  assert.match(source, /return matchAppCache\(OFFLINE_URL\);/);
  assert.match(source, /const cachedResponse = await matchAppCache\(request\);/);
});

test('an activated update never reloads an app that is in use', () => {
  const source = read('js/modules/14-initialization-and-exports.js');
  const listeners = new Map();
  let reloads = 0;
  let interactions = 0;
  const document = { visibilityState: 'visible', addEventListener: (name, callback) => listeners.set(name, callback) };
  const context = vm.createContext({
    document,
    window: { location: { reload: () => { reloads += 1; } }, addEventListener: () => {} },
    navigator: { serviceWorker: { controller: {}, addEventListener: (name, callback) => listeners.set(name, callback) } },
    console: { info: () => {} },
    getRookAppInteractionRevision: () => interactions,
    shouldReloadForServiceWorkerUpdate: (hasController, atStartup, current) => Boolean(hasController) && current === atStartup,
  });
  vm.runInContext(source.match(/if \('serviceWorker' in navigator\) \{[\s\S]*?\n\}\n/)[0], context);
  listeners.get('controllerchange')();
  interactions += 1;
  document.visibilityState = 'hidden';
  listeners.get('visibilitychange')();
  assert.equal(reloads, 0);
});

test('analytics replays early local-play events through its existing privacy filters', () => {
  const app = createRuntime(true);
  app.run(`emitRookEvent('round_recorded', { round_count: 2, player_name: 'private' }); emitRookEvent('unsupported_event');`);
  assert.equal(app.run('rookPendingAnalyticsEvents.length'), 2);
  app.run(`location.hostname = 'marvj69.github.io'; ${read('js/analytics.js')}`);
  assert.equal(app.run('typeof rookPendingAnalyticsEvents'), 'undefined');
  assert.equal(app.run(`dataLayer.filter(entry => entry[0] === 'event').length`), 1);
  assert.equal(app.run(`dataLayer.find(entry => entry[0] === 'event')[2].round_count`), 2);
  assert.equal(app.run(`'player_name' in dataLayer.find(entry => entry[0] === 'event')[2]`), false);
});

test('production JavaScript stays within the download budgets', () => {
  for (const [file, bytes, gzipBytes] of [
    // Includes menu gesture/lifecycle cleanup and filing games played against the bots; statistics load on demand.
    // Raised by 500 bytes each for filing games played with friends (about 600 bytes, 200 gzipped): a second waiting
    // list, its checks, and the recount a game of four people needs. The gzip figure had 31 bytes to spare without it.
    // Includes the Pro-only entry points and the separate, device-local Play Rook Freezer list.
    ['js/app.bundle.js', 282000, 75100],
    ['js/voice-score.bundle.js', 60000, 17000],
    ['js/probability-explanation.bundle.js', 26000, 8800],
    ['css/probability-explanation.css', 12000, 2800],
    ['js/stats.bundle.js', 104000, 33000], // engine, charts, and screens: fetched when Statistics first opens
    ['css/stats.css', 29000, 6300],
  ]) {
    const source = read(file);
    assert.ok(Buffer.byteLength(source) < bytes, `${file} raw size`);
    assert.ok(gzipSync(source).length < gzipBytes, `${file} gzip size`);
  }
});

test('the stylesheet-in-effect marker ships in the full stylesheet only, never in the inline startup CSS', () => {
  // Present inline, it would read as true before app.min.css applies, and the launch gate would never wait.
  assert.match(read('css/app.min.css'), /html\[lang\]\s*\{\s*--rook-styles:\s*1/);
  assert.doesNotMatch(read('index.html').match(/<style id="rook-startup-styles">([\s\S]*?)<\/style>/)[1], /--rook-styles/);
  assert.match(read('js/modules/14-initialization-and-exports.js'), /getPropertyValue\("--rook-styles"\)/);
});

test('Home styling stays small and every generated asset is checked before deployment', () => {
  const css = read('css/app.min.css');
  const html = read('index.html');
  const inlineStyles = html.match(/<style id="rook-startup-styles">([\s\S]*?)<\/style>/)[1];
  assert.ok(Buffer.byteLength(css) < 127000);
  assert.ok(gzipSync(css).length < 23000);
  // The utility reset/rules now travel with Home, eliminating a blocking fetch.
  assert.ok(Buffer.byteLength(inlineStyles) < 45000);
  assert.ok(gzipSync(inlineStyles).length < 10000);
  assert.equal(inlineStyles.startsWith(read('css/tailwind.css')), true);
  assert.match(inlineStyles, /home-boot/);
  assert.match(inlineStyles, /\.home-tile/);
  assert.match(read('.github/workflows/pages.yml'), /git diff --exit-code -- index\.html[^\n]*css\/app\.min\.css/);
});

test('Home can parse and paint without any external render-blocking CSS', () => {
  const head = read('index.html').split('</head>')[0].replace(/<noscript>[\s\S]*?<\/noscript>/g, '');
  const stylesheets = [...head.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)];
  assert.equal(stylesheets.length, 1);
  assert.match(stylesheets[0][0], /id="appStyles"/);
  assert.match(stylesheets[0][0], /media="print"/);
  const synchronousScripts = [...head.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');
  assert.doesNotMatch(synchronousScripts, /\.media\s*=\s*["']all["']/);
  assert.match(head, /name="color-scheme" content="dark"/);
});

test('iPhone launch images are real, correctly sized dark PNGs and ship under relative URLs', () => {
  const html = read('index.html');
  const screens = require('../scripts/ios-launch-screens.cjs');
  const deployed = require('../scripts/static-site-files.cjs');
  for (const [width, height, scale] of screens) {
    for (const [orientation, w, h] of [['portrait', width * scale, height * scale], ['landscape', height * scale, width * scale]]) {
      const file = `icons/startup-${w}x${h}.png`;
      const image = readFileSync(path.join(root, file));
      assert.equal(image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), true);
      assert.equal(image.readUInt32BE(16), w);
      assert.equal(image.readUInt32BE(20), h);
      assert.equal(deployed.includes(file), true);
      assert.ok(html.includes(`href="${file}" media="(device-width: ${width}px) and (device-height: ${height}px) and (-webkit-device-pixel-ratio: ${scale}) and (orientation: ${orientation})"`));
    }
  }
  const expectedColor = Buffer.from(JSON.parse(read('manifest.json')).background_color.slice(1), 'hex');
  for (const [w, h] of [[1206, 2622], [2622, 1206]]) {
    const image = readFileSync(path.join(root, `icons/startup-${w}x${h}.png`));
    const idatSize = image.readUInt32BE(33);
    const pixels = inflateSync(image.subarray(41, 41 + idatSize));
    const row = Buffer.alloc(1 + w * 3);
    row.fill(expectedColor, 1);
    assert.equal(pixels.length, row.length * h);
    for (let y = 0; y < h; y++) assert.equal(pixels.subarray(y * row.length, (y + 1) * row.length).equals(row), true);
  }
  assert.match(read('.github/workflows/pages.yml'), /icons\/startup-\*\.png/);
});

test('stylesheet minification preserves every authored rule, value and browser fallback', () => {
  const postcss = require('postcss');
  const semanticTree = node => {
    if (node.type === 'comment') return null;
    const result = { type: node.type };
    for (const field of ['selector', 'name', 'params', 'prop', 'value', 'important']) {
      if (node[field] !== undefined) result[field] = node[field];
    }
    if (node.nodes) result.nodes = node.nodes.map(semanticTree).filter(Boolean);
    return result;
  };
  assert.deepEqual(semanticTree(postcss.parse(read('css/app.min.css'))), semanticTree(postcss.parse(read('css/app.css'))));
});

test('statistics work offline: their lazy bundle and styles are precached', () => {
  const precache = read('service-worker.js').match(/const urlsToCache = \[([\s\S]*?)\];/)[1];
  assert.match(precache, /"\.\/js\/stats\.bundle\.js"/);
  assert.match(precache, /"\.\/css\/stats\.css"/);
  assert.match(read('.github/workflows/pages.yml'), /git diff --exit-code -- [^\n]*js\/stats\.bundle\.js/);
});

test('Pages ships every local precache asset and every lazily loaded file', () => {
  const workflow = read('.github/workflows/pages.yml');
  assert.match(workflow, /node scripts\/stage-static-site\.mjs _pages/);
  const copiedFiles = require('../scripts/static-site-files.cjs');
  const precacheBlock = read('service-worker.js').match(/const urlsToCache = \[([\s\S]*?)\];/)[1];
  const precacheFiles = [...precacheBlock.matchAll(/"\.\/([^"]+)"/g)].map(match => match[1]);
  for (const file of [...precacheFiles, 'js/voice-score.bundle.js', 'js/probability-explanation.bundle.js', 'css/probability-explanation.css', 'js/stats.bundle.js', 'css/stats.css']) {
    assert.equal(existsSync(path.join(root, file)), true, `${file} exists`);
    assert.equal(copiedFiles.includes(file), true, `${file} is deployed`);
  }
});

// The body of the first rule whose selector list is exactly `selector`.
function cssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|[}/])\\s*${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `rule ${selector} exists`);
  return match[1].replace(/\/\*[\s\S]*?\*\//g, '');
}

test('layout guards: nothing filters #app itself, and short or narrow screens cannot clip a dialog', () => {
  const css = read('css/app.css');
  // A filter makes #app the containing block of fixed descendants (the keypad, the game-over card),
  // which then jump by the page's scroll offset whenever a dialog opens over them.
  assert.doesNotMatch(cssRuleBody(css, '#app.modal-active'), /filter/);
  assert.match(cssRuleBody(css, '#app.modal-active > *'), /filter:\s*blur/);
  // An auto grid column grows to the inputs' intrinsic width and pushes the dialog off a 320px screen.
  assert.match(cssRuleBody(css, '.dealer-seats'), /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  // The full keypad is taller than a phone held sideways.
  const sheet = cssRuleBody(css, '.score-keypad-sheet');
  assert.match(sheet, /max-height:\s*100dvh/);
  assert.match(sheet, /overflow-y:\s*auto/);
  // Onboarding slides used to clip their content, top and bottom, on a short screen.
  assert.match(cssRuleBody(css, '.onboarding__slide'), /overflow-y:\s*auto/);
  assert.doesNotMatch(cssRuleBody(css, '.onboarding__slide'), /justify-content:\s*center/);
  // Long single-word names clip or wrap instead of widening their card.
  assert.match(cssRuleBody(css, '.name-fit'), /overflow-wrap:\s*anywhere/);
  assert.match(cssRuleBody(css, '.name-clip'), /text-overflow:\s*ellipsis/);
});


test('Undo and Redo follow the order of misdeals and hands without resetting played time', () => {
  const app = createRuntime(true);
  app.run("updateState({ dealers: ['Ann', 'Bo', 'Cam', 'Di'] }); handleMisdeal()");
  app.advance(60000);
  app.run("submitStructuredRound({ biddingTeam: 'us', bidAmount: 125, points: 130 }); handleMisdeal()");
  assert.equal(app.run('getCurrentDealer(state)'), 'Di');
  app.run('handleUndo()');
  assert.equal(app.run('state.rounds.length'), 1);
  app.run('handleUndo(); handleUndo()');
  assert.equal(app.run('state.rounds.length + state.misdealCount'), 0);
  assert.equal(app.run('getCurrentGameTime(state)'), 60000);
  app.run('handleRedo(); handleRedo(); handleRedo()');
  assert.equal(app.run('getCurrentDealer(state)'), 'Di');
  assert.equal(app.run('state.rounds.length'), 1);
  assert.equal(app.run('getCurrentGameTime(state)'), 60000);
});

test('New Game from Home clears redo-only state and the previous clock', () => {
  const app = createRuntime(true);
  app.run('homeStartNewGame()');
  assert.equal(app.localStorage.getItem('activeGameState'), null, 'a fresh device can still restore a cloud game');
  app.run('updateState({ undoneRounds: [{}], timerStarted: true, accumulatedTime: 65000 }); homeStartNewGame()');
  assert.equal(app.run('state.undoneRounds.length'), 0);
  assert.equal(app.run('hasStartedCurrentGameTimer(state)'), false);
  assert.equal(app.run('getCurrentGameTime(state)'), 0);
});

test('a read-only device can open the scoreboard even if its previous save is unreadable', () => {
  const app = createRuntime(true);
  app.localStorage.removeItem = () => { throw new Error('Read only'); };
  for (const unreadable of ['{', '[]']) {
    app.localStorage.setItem('activeGameState', unreadable);
    app.run('loadCurrentGameState()');
    assert.equal(app.run('state.rounds.length'), 0);
    assert.equal(app.run('state.gameOver'), false);
  }
});

test('Fix Score reverses the winning history edit after reload and keeps pending Redo', () => {
  const app = createRuntime(true);
  app.run("submitStructuredRound({ biddingTeam: 'us', bidAmount: 125, points: 130 }); submitStructuredRound({ biddingTeam: 'dem', bidAmount: 125, points: 150 }); handleUndo()");
  const original = app.run('JSON.stringify(state.rounds)');
  app.run("updateState({ historyEdit: { idx: 0, field: 'us' } }); commitHistoryEdit(0, 'us', '550')");
  assert.equal(app.run('state.gameOver'), true);
  app.run('loadCurrentGameState(); handleGameOverFixClick()');
  assert.equal(app.run('state.gameOver'), false);
  assert.equal(app.run('JSON.stringify(state.rounds)'), original);
  app.run('handleRedo()');
  assert.equal(app.run('state.rounds.length'), 2);
});

test('resuming a game keeps both copies when the active snapshot cannot be stored', () => {
  const app = createRuntime(true);
  app.run(`updateState({ startingTotals: { us: 90, dem: 30 } }); saveCurrentGameState();
    setLocalStorage('freezerGames', [{ id: 'ice', usName: 'Ann', demName: 'Jo', finalScore: {us: 10, dem: 20}, rounds: [] }]);`);
  const before = app.localStorage.getItem('activeGameState');
  const store = app.localStorage.setItem;
  app.localStorage.setItem = (key, value) => {
    if (key === 'activeGameState') throw new Error('Full device');
    return store(key, value);
  };
  app.run("loadFreezerGame(0, { confirm: false })");
  assert.equal(app.localStorage.getItem('activeGameState'), before);
  assert.equal(app.run('state.startingTotals.us'), 90);
  assert.equal(app.run("getLocalStorage('freezerGames').length"), 1);
  assert.equal(app.localStorage.getItem('removedGames'), null);
});

test('account resets advance beyond the account clock and leave other accounts out', () => {
  const app = createRuntime(true);
  app.run(`firebaseAuth = { currentUser: { uid: 'ours' } };
    setLocalStorage(GAME_DATA_RESET_MARKERS_KEY, { agreed: { ours: '2030-01-01T00:00:00.000Z', other: '2040-01-01T00:00:00.000Z' } });`);
  assert.equal(app.run('nextGameDataResetMarker(100000)'), '2030-01-01T00:00:00.001Z');
});

test('voice actions require an explicit plan and the confirmation captured with the request', async () => {
  const app = createRuntime(true);
  app.loadVoice();
  assert.equal(app.run("normalizeVoiceScorePlan({ actions: [{ type: 'newGame' }] }).actions.length"), 0);
  const button = app.document.getElementById('confirmModalButton');
  let clicks = 0;
  button.click = () => { clicks++; };
  const action = "{ type: 'confirmationAction', confirmationChoice: 'confirm' }";
  await app.run(`executeVoiceScorePlanActions({ actions: [${action}] }, { confirmationButton: getVoiceScoreConfirmationButton() })`);
  assert.equal(clicks, 1);
  await assert.rejects(app.run(`executeVoiceScorePlanActions({ actions: [${action}] }, { confirmationButton: null })`), /answer the confirmation/);
  await assert.rejects(app.run("executeVoiceScorePlanActions({ actions: [{ type: 'confirmationAction' }] }, { confirmationButton: getVoiceScoreConfirmationButton() })"), /yes or no/);
  assert.equal(clicks, 1);
});

test('voice samples redact known library and historical team labels', () => {
  const app = createRuntime(true);
  app.loadVoice();
  const redacted = app.run(`redactVoiceImprovementText("Show Barn Birds and the Winter Final", buildVoiceImprovementIdentityMap({
    statistics: { teams: [{ name: "Barn Birds", players: ["Ann", "Bo"] }] }, library: { completed: [{ name: "Winter Final" }] }
  }))`);
  assert.equal(redacted, 'Show team-1 and the saved game');
});

test('legacy team migration creates independent own entries', () => {
  const app = createRuntime(true);
  assert.equal(app.run("Object.getPrototypeOf(normalizeTeamsStorage({ 'Ann & Bo': {wins: 1} }).data)"), null);
  assert.equal(app.run("Object.hasOwn(normalizeTeamsStorage({ 'Ann & Bo': {wins: 1} }).data, 'ann||bo')"), true);
});

// The worker with its cache storage and network replaced: what a page gets, and what ends up stored.
function createWorkerRuntime() {
  const base = 'https://marvj69.github.io/rook_score/';
  const network = { online: true, asked: [] };
  const caches = new Map();
  const href = request => new URL(typeof request === 'string' ? request : request.url, base).href;
  const fetchFile = async request => {
    network.asked.push(href(request));
    if (!network.online) throw new TypeError('Failed to fetch');
    return { from: 'network', url: href(request), ok: true, type: 'basic', clone() { return this; } };
  };
  const listeners = {};
  const waiting = [];
  vm.runInNewContext(read('service-worker.js'), {
    URL, Promise, console,
    Request: class { constructor(url) { this.url = new URL(url, base).href; } },
    Response: { error: () => ({ from: 'refused' }) },
    fetch: fetchFile,
    self: {
      location: new URL(base), registration: { scope: base }, clients: { claim() {} },
      addEventListener: (name, callback) => { listeners[name] = callback; },
    },
    caches: {
      keys: async () => [...caches.keys()],
      delete: async name => caches.delete(name),
      open: async name => {
        if (!caches.has(name)) caches.set(name, new Map());
        const files = caches.get(name);
        return {
          match: async request => files.get(href(request)),
          put: async (request, response) => { files.set(href(request), response); },
          addAll: async requests => {
            const got = await Promise.all(requests.map(fetchFile));
            requests.forEach((request, i) => files.set(href(request), { ...got[i], from: 'cache' }));
          },
        };
      },
    },
  });
  const settle = async () => { while (waiting.length) await waiting.shift(); };
  return {
    network, caches, settle,
    install: async () => { listeners.install({ waitUntil: promise => waiting.push(promise) }); await settle(); },
    get: (file, mode = 'no-cors') => new Promise((resolve, reject) => {
      listeners.fetch({
        request: { method: 'GET', mode, url: base + file },
        respondWith: promise => Promise.resolve(promise).then(resolve, reject),
        waitUntil: promise => waiting.push(promise),
      });
    }),
  };
}

test('the app survives another app on the shared origin deleting its cache', async () => {
  const worker = createWorkerRuntime();
  await worker.install();
  const installed = [...worker.caches.values()][0].size;
  assert.equal((await worker.get('js/app.bundle.js')).from, 'cache');

  worker.caches.clear();
  worker.network.asked = [];
  const [page, code] = await Promise.all([worker.get('', 'navigate'), worker.get('js/app.bundle.js')]);
  assert.deepEqual([page.from, code.from], ['network', 'network'], 'the app still starts');
  await worker.settle();
  assert.equal([...worker.caches.values()][0].size, installed, 'the whole release is stored again');

  worker.network.online = false;
  assert.equal((await worker.get('', 'navigate')).from, 'cache', 'and opens offline from then on');
  assert.equal((await worker.get('js/app.bundle.js')).from, 'cache');

  // Deleted while offline: nothing to give, and nothing half stored to be mistaken for a release later.
  worker.caches.clear();
  await assert.rejects(worker.get('js/app.bundle.js'), /Failed to fetch/);
  await worker.settle();
  assert.equal([...worker.caches.values()].every(files => files.size === 0), true);
  worker.network.online = true;
  assert.equal((await worker.get('js/app.bundle.js')).from, 'network');
  await worker.settle();
  assert.equal([...worker.caches.values()][0].size, installed);
});

test('a single file missing beside a stored shell is refused, never taken from another release', async () => {
  const worker = createWorkerRuntime();
  await worker.install();
  [...worker.caches.values()][0].delete('https://marvj69.github.io/rook_score/js/stats.bundle.js');
  worker.network.asked = [];
  assert.equal((await worker.get('js/stats.bundle.js')).from, 'refused');
  assert.deepEqual(worker.network.asked, []);
});

const hasListInList = value => (Array.isArray(value)
  ? value.some(item => Array.isArray(item) || hasListInList(item))
  : Boolean(value) && typeof value === 'object' && Object.values(value).some(hasListInList));
const historyWinGame = app => {
  app.run(`updateState({ rounds: recalcRunningTotals([
    { biddingTeam: 'us', bidAmount: 120, usPoints: 180, demPoints: 0 },
    { biddingTeam: 'us', bidAmount: 120, usPoints: 180, demPoints: 0 },
    { biddingTeam: 'us', bidAmount: 120, usPoints: 130, demPoints: 50 },
  ], { us: 0, dem: 0 }) });`);
  return app.run('JSON.stringify(state.rounds)');
};

test('a game won by a History correction can be stored in the cloud, which refuses a list inside a list', () => {
  const app = createRuntime(true);
  const original = historyWinGame(app);
  app.run("applyHistoryEdits(2, [['bid', 130], ['us', 500]])");
  assert.equal(app.run('state.gameOver'), true);
  assert.equal(hasListInList(JSON.parse(app.localStorage.getItem('activeGameState'))), false);
  app.run('handleGameOverFixClick()');
  assert.equal(app.run('state.gameOver'), false);
  assert.equal(app.run('JSON.stringify(state.rounds)'), original);

  // A game an older build left in the refused shape is put right when the app opens, before any sync.
  app.run("applyHistoryEdits(2, [['us', 500]])");
  const stored = JSON.parse(app.localStorage.getItem('activeGameState'));
  stored.winningHistoryEdit.values = Object.entries(stored.winningHistoryEdit.values);
  assert.equal(hasListInList(stored), true);
  app.localStorage.setItem('activeGameState', JSON.stringify(stored));
  app.run('loadCurrentGameState()');
  assert.equal(hasListInList(JSON.parse(app.localStorage.getItem('activeGameState'))), false);
  app.run('handleGameOverFixClick()');
  assert.equal(app.run('JSON.stringify(state.rounds)'), original);
});

test('History totals open a keyboard that has a minus key', () => {
  const app = createRuntime(true);
  historyWinGame(app);
  for (const field of ['us', 'dem']) {
    app.run(`updateState({ historyEdit: { idx: 1, field: '${field}' } })`);
    const input = app.run('renderHistoryCard()').match(new RegExp(`<input id="history-edit-1-${field}"[^>]*>`))[0];
    assert.match(input, /type="number"/);
    assert.doesNotMatch(input, /inputmode/);
  }
});

const libraryGame = (id, us, dem, extra = {}) => ({
  id, timestamp: `2026-12-0${id.length}T10:00:00.000Z`, winner: 'us', finalScore: { us, dem }, rounds: [],
  usTeamName: `${id}-Ann & Bo`, demTeamName: `${id}-Cy & Di`, usName: `${id}-Ann & Bo`, demName: `${id}-Cy & Di`,
  usPlayers: [`${id}-Ann`, 'Bo'], demPlayers: [`${id}-Cy`, 'Di'], ...extra,
});
// The handler a card's button was drawn with, as the browser would run it.
const drawnHandler = (html, name) => html.match(new RegExp(`onclick="(${name}\\([^"]*\\))`))[1]
  .replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

test('Library and Home buttons act on the game they were drawn for after sync changes the list', () => {
  const app = createRuntime(true);
  const games = [libraryGame('a', 520, 300), libraryGame('bb', 505, 410), libraryGame('ccc', 560, 120)];
  const store = (key, list) => app.run(`setLocalStorage('${key}', ${JSON.stringify(list)})`);
  app.run('event = { stopPropagation() {} }; dialog = null; toast = null; openConfirmationModal = (message, yes, no, options) => { dialog = { message, yes, title: options.title }; }; showWarningToast = text => { toast = text; };');
  store('savedGames', games);
  store('freezerGames', games);
  const card = app.run("buildSavedGameCard(getLocalStorage('savedGames')[1], 1)");
  const details = app.run("renderReadOnlyGameDetails(getLocalStorage('savedGames')[1], 1)");
  const frozen = app.run("buildFreezerGameCard(getLocalStorage('freezerGames')[1], 1)");
  const homeLast = app.run("buildHomeLastGameCard({ game: getLocalStorage('savedGames')[1], index: 1, time: 0 })");

  // Another device removed the first game: every place in the list moves up by one.
  store('savedGames', games.slice(1));
  store('freezerGames', games.slice(1));
  for (const [html, name] of [[card, 'deleteSavedGame'], [details, 'deleteViewedSavedGame'], [frozen, 'deleteFreezerGame']]) {
    app.run('dialog = null');
    app.run(drawnHandler(html, name));
    assert.match(app.run('dialog.message'), /^bb-Ann & Bo 505–410 bb-Cy & Di\. This can't be undone\.$/, `${name} asks about the game on the card`);
  }
  app.run('dialog.yes()');
  assert.deepEqual([...app.run("getLocalStorage('freezerGames').map(game => game.id)")], ['ccc']);
  app.run(drawnHandler(card, 'viewSavedGame'));
  assert.match(app.document.getElementById('viewSavedGameDetails').innerHTML, /bb-Ann/);
  app.document.getElementById('viewSavedGameDetails').innerHTML = '';
  app.run(drawnHandler(homeLast, 'homeViewLastGame'));
  assert.match(app.document.getElementById('viewSavedGameDetails').innerHTML, /bb-Ann/);

  // The game itself is gone: say so, and leave the others alone.
  app.run('dialog = null');
  app.run(drawnHandler(frozen, 'loadFreezerGame'));
  assert.equal(app.run('toast'), 'This game is no longer in the library.');
  assert.equal(app.run('dialog'), null);
  assert.equal(app.run('state.usTeamName'), '');
  assert.equal(app.run("getLocalStorage('freezerGames').length"), 1);
});

test('a game key with quotes or markup in it stays inside its button', () => {
  const app = createRuntime(true);
  const id = `x"'><img src=x onerror=alert(1)>`;
  app.run(`setLocalStorage('savedGames', ${JSON.stringify([libraryGame('a', 1, 2, { id })])})`);
  const card = app.run("buildSavedGameCard(getLocalStorage('savedGames')[0], 0)");
  assert.doesNotMatch(card, /<img/);
  app.run(drawnHandler(card, 'viewSavedGame'));
  assert.match(app.document.getElementById('viewSavedGameDetails').innerHTML, /a-Ann/);
});

test('games restored from a backup are newer than the record of their deletion', async () => {
  const app = createRuntime(true);
  app.run(`initializeTheme = initializeCustomThemeColors = () => {};
    setLocalStorage('savedGames', ${JSON.stringify([libraryGame('a', 520, 300), libraryGame('bb', 505, 410)])});
    setLocalStorage('freezerGames', ${JSON.stringify([libraryGame('ccc', 90, 40)])});`);
  const backup = app.run('JSON.stringify(buildGameDataExport())');
  app.run("deletedAt = Date.now(); recordRemovedGame('savedGames', getLocalStorage('savedGames')[0], deletedAt); setLocalStorage('savedGames', getLocalStorage('savedGames').slice(1));");
  app.backup = backup;
  assert.equal(await app.run(`importGameData({ files: [{ size: 1, text: async () => ${JSON.stringify(backup)} }], value: '' })`), true);
  assert.deepEqual([...app.run("getLocalStorage('savedGames').map(game => game.id)")], ['a', 'bb']);
  // Cloud sync keeps a game that is newer than its removal record (dropRemovedGames in js/firebase-init.js).
  for (const list of ['savedGames', 'freezerGames']) {
    assert.equal(app.run(`getLocalStorage('${list}').every(game => Date.parse(game.restoredAt) > 0 && getStoredGameTime(game) >= Date.parse(game.restoredAt))`), true);
  }
});

test('exporting before Settings was opened leaves every rule as it was', () => {
  const app = createRuntime(true);
  app.run("setLocalStorage(MUST_WIN_BY_BID_KEY, true); setLocalStorage(MISDEAL_HANDLING_KEY, true); setLocalStorage(TABLE_TALK_PENALTY_TYPE_KEY, 'loseBid'); loadSettings(); saveSettings();");
  assert.equal(app.run('getLocalStorage(MUST_WIN_BY_BID_KEY)'), true);
  assert.equal(app.run('getLocalStorage(MISDEAL_HANDLING_KEY)'), true);
  assert.equal(app.run('getLocalStorage(TABLE_TALK_PENALTY_TYPE_KEY)'), 'loseBid');
});

test('voice says a game is saved only when it is, and a dismissed prompt is forgotten', async () => {
  const app = createRuntime(true);
  app.loadVoice();
  app.run('openTeamSelectionModal = () => {}; openHomeScreen = () => {}; showNoticeModal = () => {}; said = []; reportVoiceScoreOutcome = (text, tone) => { said.push([text, tone]); };');
  historyWinGame(app);
  app.run("applyHistoryEdits(2, [['us', 500]])");
  const save = "applyVoiceScorePlan({ status: 'execute', summary: 'Game saved.', message: 'Game saved.', actions: [{ type: 'saveGame' }] })";
  await app.run(save);
  assert.deepEqual([...app.run('said.at(-1)')], ['Choose the teams to save this game.', 'info']);
  assert.equal(app.run("getLocalStorage('savedGames', []).length"), 0);

  // Dismissed with Escape or a tap beside it; naming the teams later in another game must not save that one.
  app.run('closeTeamSelectionModal()');
  assert.equal(app.run('pendingGameAction'), null);
  app.run('handleGameOverFixClick()');
  const hands = app.run('state.rounds.length');
  await app.run("applyVoiceScorePlan({ status: 'execute', summary: 'Teams set.', actions: [{ type: 'setTeams', usPlayers: ['Ann', 'Bo'], demPlayers: ['Cy', 'Di'] }] })");
  assert.equal(app.run('state.usTeamName'), 'Ann & Bo');
  assert.equal(app.run('state.rounds.length'), hands, 'the game in progress is still on the board');
  assert.equal(app.run("getLocalStorage('savedGames', []).length"), 0);

  // Answering the prompt still finishes the save, and then voice says so.
  app.run("applyHistoryEdits(2, [['us', 500]])");
  await app.run(save);
  assert.deepEqual([...app.run('said.at(-1)')], ['Game saved.', 'success']);
  assert.equal(app.run("getLocalStorage('savedGames', []).length"), 1);
});

test('naming the teams by voice finishes the save that asked for them', async () => {
  const app = createRuntime(true);
  app.loadVoice();
  app.run('openTeamSelectionModal = () => {}; openHomeScreen = () => {};');
  historyWinGame(app);
  app.run("applyHistoryEdits(2, [['us', 500]])");
  await app.run("applyVoiceScorePlan({ status: 'execute', actions: [{ type: 'saveGame' }] })");
  await app.run("applyVoiceScorePlan({ status: 'execute', actions: [{ type: 'setTeams', usPlayers: ['Ann', 'Bo'], demPlayers: ['Cy', 'Di'] }] })");
  assert.deepEqual([...app.run("getLocalStorage('savedGames', []).map(game => game.usTeamName)")], ['Ann & Bo']);
});

test('a hand typed in while voice was working it out is not recorded twice', async () => {
  const app = createRuntime(true);
  app.loadVoice();
  const plan = "{ status: 'execute', summary: 'Scored.', actions: [{ type: 'scoreRound', biddingTeam: 'us', bidAmount: 120, points: 130, enterBidderPoints: true }] }";
  const typed = "submitStructuredRound({ biddingTeam: 'us', bidAmount: 120, points: 130 })";
  app.run(`said = []; reportVoiceScoreOutcome = (text, tone) => { said.push([text, tone]); }; heard = getVoiceScoreAppContext(); ${typed}`);
  assert.equal(await app.run(`applyVoiceScorePlan(${plan}, heard)`), false);
  assert.equal(app.run('state.rounds.length'), 1);
  assert.deepEqual([...app.run('said.at(-1)')], ['The score changed meanwhile. Please say that again.', 'error']);
  // Touching the bid buttons meanwhile is not a new score.
  app.run("heard = getVoiceScoreAppContext(); updateState({ biddingTeam: 'dem' })");
  assert.equal(await app.run(`applyVoiceScorePlan(${plan}, heard)`), true);
  assert.equal(app.run('state.rounds.length'), 2);
});

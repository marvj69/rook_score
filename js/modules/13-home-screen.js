"use strict";

// --- Home Screen & First-Run Onboarding ---
// Home is the launch destination whenever no game is in progress. It also
// reappears after a game is saved or frozen, and the menu can open it at any
// time (then it offers "Continue game"). Onboarding runs once per device.
const ONBOARDING_COMPLETED_KEY = `${LOCAL_ONLY_STORAGE_PREFIX}onboardingCompleted`;
const HOME_BOOT_CLASS = "home-boot";
let homeScreenOpen = false;
let homeScreenGameSignature = "";
let onboardingSlideIndex = 0;
let onboardingScrollFrame = null;
let onboardingScrollTarget = null; // The slide a smooth scroll is still travelling to
let onboardingScrollTargetTimer = null;

function hasActiveGame(gameState = state) {
  if (!gameState || typeof gameState !== "object") return false;
  const rounds = Array.isArray(gameState.rounds) ? gameState.rounds : [];
  const dealers = Array.isArray(gameState.dealers) ? gameState.dealers.filter(Boolean) : [];
  const players = [
    ...ensurePlayersArray(gameState.usPlayers),
    ...ensurePlayersArray(gameState.demPlayers),
  ].filter(Boolean);
  const startingTotals = sanitizeTotals(gameState.startingTotals);
  return rounds.length > 0
    || Boolean(gameState.gameOver)
    || Boolean(gameState.biddingTeam)
    || dealers.length > 0
    || players.length > 0
    || startingTotals.us !== 0
    || startingTotals.dem !== 0;
}

// Changes when a different game lands on the scoreboard (a frozen game, a paper
// game, a cloud restore), but not while the same game simply ticks along.
function getHomeScreenGameSignature(gameState = state) {
  if (!hasActiveGame(gameState)) return "";
  const totals = sanitizeTotals(gameState.startingTotals);
  return JSON.stringify([
    Array.isArray(gameState.rounds) ? gameState.rounds.length : 0,
    totals.us,
    totals.dem,
    ensurePlayersArray(gameState.usPlayers),
    ensurePlayersArray(gameState.demPlayers),
    Array.isArray(gameState.dealers) ? gameState.dealers : [],
    Boolean(gameState.gameOver),
  ]);
}

function isHomeScreenOpen() {
  return homeScreenOpen;
}

function setHomeScreenChromeInert(isInert) {
  ["app", "hamburgerIcon", "versionBadge"].forEach(id => {
    const el = document.getElementById(id);
    if (el && "inert" in el) el.inert = isInert;
  });
}

function openHomeScreen({ focus = false, animate = true } = {}) {
  const home = document.getElementById("homeScreen");
  if (!home) return false;
  closeMenuOverlay();
  homeScreenOpen = true;
  homeScreenGameSignature = getHomeScreenGameSignature();
  renderHomeScreen();
  document.documentElement.classList.remove(HOME_BOOT_CLASS);
  document.body.classList.add("home-open");
  home.classList.toggle("home-animate", animate);
  if ("inert" in home) home.inert = document.body.classList.contains("modal-open");
  setHomeScreenChromeInert(true);
  home.scrollTop = 0;
  if (focus) document.getElementById("homeNewGameBtn")?.focus({ preventScroll: true });
  return true;
}

function closeHomeScreen() {
  if (!homeScreenOpen && !document.documentElement.classList.contains(HOME_BOOT_CLASS)) return;
  const home = document.getElementById("homeScreen");
  homeScreenOpen = false;
  homeScreenGameSignature = "";
  document.documentElement.classList.remove(HOME_BOOT_CLASS);
  document.body.classList.remove("home-open");
  if (home && "inert" in home) home.inert = true;
  // A sheet or the walkthrough still open over the page keeps its controls out of reach.
  const covered = document.body.classList.contains("modal-open") || document.body.classList.contains("onboarding-open");
  setHomeScreenChromeInert(covered);
  scheduleViewportCompatibilitySync();
}

// Called after every scoreboard render so Home follows state changes it did not start.
function syncHomeScreenWithGame() {
  if (!homeScreenOpen) return;
  const signature = getHomeScreenGameSignature();
  if (signature && signature !== homeScreenGameSignature) {
    closeHomeScreen();
    return;
  }
  homeScreenGameSignature = signature;
  renderHomeScreen();
}

// --- Play vs. Bots, and with friends ---
// play.html leaves each game finished there in a device-only list (see
// play/record.js). They are filed here, through the app's own storage path, so
// they sync, back up and delete like every other saved game.
const BOT_GAMES_OUTBOX_KEY = "localOnly:botGameOutbox";
const BOT_GAME_IN_PROGRESS_KEY = "localOnly:botGame";
// Games at a table of friends wait in their own list. One played by four
// people carries no mode and counts everywhere a game scored by hand does;
// with a bot in any seat it carries mode "bots" and stays out of statistics.
const FRIEND_GAMES_OUTBOX_KEY = "localOnly:friendGameOutbox";

// Files the games one list holds that pass its test, each once. True when a game that counts in statistics went in.
function fileWaitingGames(outboxKey, accepts) {
  const waiting = getLocalStorage(outboxKey, []);
  if (!Array.isArray(waiting) || !waiting.length) return false;
  const savedGames = getLocalStorage("savedGames", []);
  const known = new Set(savedGames.map(getStoredGameKey));
  const fresh = waiting.filter(game => {
    const key = accepts(game) && Array.isArray(game.rounds) ? getStoredGameKey(game) : "";
    if (!key || known.has(key)) return false;
    known.add(key);
    return true;
  });
  // A full device leaves them waiting rather than losing them.
  if (fresh.length && !setLocalStorage("savedGames", [...savedGames, ...fresh])) return false;
  // The list is cleared only if it is still the one just read (same text, so the same cached object): a game the
  // play page finished meanwhile in another tab stays, and the next pass files it and skips the ones filed now.
  if (getLocalStorage(outboxKey, []) === waiting) removeLocalStorageKey(outboxKey);
  return !fresh.every(isUnratedGame);
}

function fileFinishedBotGames() {
  fileWaitingGames(BOT_GAMES_OUTBOX_KEY, isBotGame);
}

function fileFinishedFriendGames() {
  const counted = fileWaitingGames(FRIEND_GAMES_OUTBOX_KEY, game => game?.source === "friends"
    && (game.winner === "us" || game.winner === "dem")
    && typeof game.id === "string" && game.id.startsWith("friends-") && game.id.length <= 200);
  if (!counted) return;
  // What scoring the same game by hand does as it ends and is saved: the teams'
  // records. (Saving has already cleared the statistics, library and odds caches.)
  recalcTeamsStats();
}

// The line beside "Play vs. Bots": a game waiting there, else the record so far.
function describeBotGames() {
  const waiting = getLocalStorage(BOT_GAME_IN_PROGRESS_KEY, null);
  // The test play/ui.js applies before it offers to keep playing.
  if (waiting?.v === 1 && Array.isArray(waiting.log) && Array.isArray(waiting.scores)
      && waiting.phase && waiting.phase !== "idle" && waiting.phase !== "over") {
    return `Resume ${waiting.scores[0]} to ${waiting.scores[1]}`;
  }
  // Solo games only: at a table of friends this device's owner may sit on either side.
  const played = getLocalStorage("savedGames", []).filter(game => isBotGame(game) && game.source !== "friends");
  return played.length
    ? `Won ${played.filter(game => game.winner === "us").length} of ${played.length}`
    : "Friends or bots";
}

// Home's "Last game" is the last one scored at a table.
function getLatestSavedGameEntry() {
  const savedGames = getLocalStorage("savedGames", []);
  if (!Array.isArray(savedGames) || !savedGames.length) return null;
  let latest = null;
  savedGames.forEach((game, index) => {
    if (!game || typeof game !== "object" || isUnratedGame(game)) return;
    const stamp = game.timestamp || null;
    const time = getLibraryTimestamp(stamp)?.getTime() ?? 0;
    if (!latest || time >= latest.time) latest = { game, index, time, stamp };
  });
  return latest;
}

function getLatestFrozenGameEntry() {
  const freezerGames = getLocalStorage("freezerGames", []);
  if (!Array.isArray(freezerGames) || !freezerGames.length) return null;
  let latest = null;
  freezerGames.forEach((game, index) => {
    if (!game || typeof game !== "object") return;
    const stamp = game.frozenAt || game.timestamp || null;
    const time = getLibraryTimestamp(stamp)?.getTime() ?? 0;
    if (!latest || time > latest.time) latest = { game, index, time, stamp };
  });
  return latest;
}

function buildHomeScoreLine(usName, usScore, demName, demScore, { winner = null } = {}) {
  const side = (key, name, score) => `
    <span class="home-score__side home-score__side--${key}${winner === key ? " is-winner" : ""}">
      <span class="home-score__name"><span class="home-score__name-text">${escapeHtmlValue(name)}</span>${winner === key ? '<svg class="ui-icon" aria-hidden="true"><use href="#dialog-icon-trophy"/></svg>' : ""}</span>
      <span class="home-score__value">${escapeHtmlValue(score)}</span>
    </span>`;
  return `<span class="home-score">${side("us", usName, usScore)}<span class="home-score__vs" aria-hidden="true">vs</span>${side("dem", demName, demScore)}</span>`;
}

function buildHomeActiveGameCard() {
  const totals = getCurrentTotals();
  const usName = state.usTeamName || "Us";
  const demName = state.demTeamName || "Dem";
  const detail = state.gameOver
    ? "Game over, ready to save"
    : state.rounds.length
      ? `Round ${state.rounds.length + 1} up next`
      : "Set up, no hands played yet";
  return `
    <button type="button" class="home-card home-card--live" onclick="homeContinueGame()" aria-label="Continue game: ${escapeAttribute(usName)} ${totals.us}, ${escapeAttribute(demName)} ${totals.dem}">
      <span class="home-card__eyebrow"><span class="home-card__pulse" aria-hidden="true"></span>Game in progress</span>
      ${buildHomeScoreLine(usName, totals.us, demName, totals.dem)}
      <span class="home-card__foot">
        <span>${escapeHtmlValue(detail)}</span>
        <span class="home-card__cta">Continue<svg class="ui-icon" aria-hidden="true"><use href="#ui-icon-chevron"/></svg></span>
      </span>
    </button>`;
}

function buildHomeFrozenGameCard(entry) {
  const { game, index, time, stamp } = entry;
  const totals = sanitizeTotals(game.finalScore);
  const usName = getGameTeamDisplay(game, "us");
  const demName = getGameTeamDisplay(game, "dem");
  const when = time ? `Frozen ${formatLibraryAgo(stamp)}` : "Frozen";
  return `
    <button type="button" class="home-card home-card--frozen" onclick="homeResumeFrozenGame(${shownGameRef(index, game)})" aria-label="Resume frozen game: ${escapeAttribute(usName)} ${totals.us}, ${escapeAttribute(demName)} ${totals.dem}">
      <span class="home-card__eyebrow"><svg class="ui-icon" aria-hidden="true"><use href="#dialog-icon-snowflake"/></svg>Pick up where you left off</span>
      ${buildHomeScoreLine(usName, totals.us, demName, totals.dem)}
      <span class="home-card__foot">
        <span>${escapeHtmlValue(when)}</span>
        <span class="home-card__cta">Resume<svg class="ui-icon" aria-hidden="true"><use href="#ui-icon-chevron"/></svg></span>
      </span>
    </button>`;
}

function buildHomeLastGameCard(entry) {
  const { game, index, time, stamp } = entry;
  const totals = sanitizeTotals(game.finalScore);
  const usName = getGameTeamDisplay(game, "us");
  const demName = getGameTeamDisplay(game, "dem");
  const winner = game.winner === "us" || game.winner === "dem" ? game.winner : null;
  const when = time ? formatLibraryAgo(stamp) : "";
  return `
    <button type="button" class="home-card home-card--recent" onclick="homeViewLastGame(${shownGameRef(index, game)})" aria-label="Last game: ${escapeAttribute(usName)} ${totals.us}, ${escapeAttribute(demName)} ${totals.dem}">
      <span class="home-card__eyebrow"><svg class="ui-icon" aria-hidden="true"><use href="#dialog-icon-trophy"/></svg>Last game${when ? ` · ${escapeHtmlValue(when)}` : ""}</span>
      ${buildHomeScoreLine(usName, totals.us, demName, totals.dem, { winner })}
    </button>`;
}

function renderHomeScreen() {
  const statusEl = document.getElementById("homeScreenStatus");
  if (!statusEl) return;
  const activeGame = hasActiveGame();
  const frozenEntry = activeGame ? null : getLatestFrozenGameEntry();
  const lastEntry = getLatestSavedGameEntry();

  const cards = [];
  if (activeGame) cards.push(buildHomeActiveGameCard());
  else if (frozenEntry) cards.push(buildHomeFrozenGameCard(frozenEntry));
  if (lastEntry) cards.push(buildHomeLastGameCard(lastEntry));
  statusEl.innerHTML = cards.join("");
  statusEl.classList.toggle("hidden", !cards.length);

  const greeting = document.getElementById("homeScreenGreeting");
  if (greeting) {
    greeting.textContent = activeGame
      ? "Your game is waiting."
      : lastEntry || frozenEntry ? "Ready for another hand?" : "Ready to deal?";
  }

  const newGameBtn = document.getElementById("homeNewGameBtn");
  newGameBtn?.classList.toggle("home-primary--quiet", activeGame);

  const savedCount = (getLocalStorage("savedGames", []) || []).length;
  const frozenCount = (getLocalStorage("freezerGames", []) || []).length + getPlayedRookFreezerEntries().length;
  const gamesMeta = document.getElementById("homeGamesMeta");
  if (gamesMeta) {
    // "12 saved · 3 frozen" is too wide for a phone-width tile, so with both
    // counts the frozen one uses the freezer snowflake instead of the word.
    const frozenMeta = savedCount
      ? `<span class="home-tile__frozen"><svg class="ui-icon" aria-hidden="true"><use href="#dialog-icon-snowflake"/></svg>${frozenCount}<span class="sr-only"> frozen</span></span>`
      : `${frozenCount} frozen`;
    const parts = [];
    if (savedCount) parts.push(`${savedCount} saved`);
    if (frozenCount) parts.push(frozenMeta);
    gamesMeta.innerHTML = parts.length ? parts.join(" · ") : "Game library";
  }
  const botsMeta = document.getElementById("homeBotsMeta");
  if (botsMeta) botsMeta.textContent = describeBotGames();

  const authLabel = document.getElementById("homeAuthLabel");
  if (authLabel) authLabel.textContent = isHomeUserSignedIn() ? "Sign out" : "Sign in to sync";
}

function isHomeUserSignedIn() {
  const user = typeof window !== "undefined" ? window.firebaseAuth?.currentUser : null;
  return Boolean(user && !user.isAnonymous);
}

function homeToggleAuth() {
  if (isHomeUserSignedIn()) {
    window.signOutUser?.();
  } else {
    window.signInWithGoogle?.();
  }
}

function homeContinueGame() {
  closeHomeScreen();
}

function homeStartNewGame() {
  if (!hasActiveGame()) {
    // A fresh device has no scoreboard to clear and may still be restoring one from the cloud.
    if (state.undoneRounds.length || state.undoneMisdeals.length || state.misdealCount || hasStartedCurrentGameTimer(state)) resetGame();
    closeHomeScreen();
    emitRookEvent("home_new_game");
    return;
  }
  openConfirmationModal(
    "Unsaved progress on the current game will be lost.",
    () => {
      closeConfirmationModal();
      closeTeamSelectionModal();
      resetGame();
      closeHomeScreen();
      emitRookEvent("home_new_game");
    },
    closeConfirmationModal,
    { title: "Start a new game?", confirmLabel: "New game", tone: "warning", icon: "refresh" }
  );
}

function homeResumeFrozenGame(index, shown) {
  loadFreezerGame(index, shown); // Asks first only when there is a game on the scoreboard to replace
}

function homeViewLastGame(index, shown) {
  viewSavedGame(index, { ...shown, returnToLibrary: false });
}

// --- Onboarding ---
function isOnboardingComplete() {
  return Boolean(getLocalStorage(ONBOARDING_COMPLETED_KEY, false));
}

// People who already have games on this device are not new; don't greet them with a tour.
// Only games count: startup migrations write settings and an empty teams record on every launch.
function hasExistingRookData() {
  const savedGames = getLocalStorage("savedGames", []);
  const freezerGames = getLocalStorage("freezerGames", []);
  return (Array.isArray(savedGames) && savedGames.length > 0)
    || (Array.isArray(freezerGames) && freezerGames.length > 0)
    || hasActiveGame();
}

function getOnboardingSlides() {
  return Array.from(document.querySelectorAll("#onboardingTrack .onboarding__slide"));
}

function setOnboardingSlide(index, { scroll = true, smooth = true } = {}) {
  const slides = getOnboardingSlides();
  if (!slides.length) return;
  const nextIndex = Math.max(0, Math.min(slides.length - 1, index));
  onboardingSlideIndex = nextIndex;
  const track = document.getElementById("onboardingTrack");
  if (scroll && track) {
    const reduceMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const animated = smooth && !reduceMotion;
    track.scrollTo({ left: slides[nextIndex].offsetLeft, behavior: animated ? "smooth" : "auto" });
    // While the scroll is under way the track is between slides; reading its position then would put the
    // dots and slide back on the one being left, so scroll events are ignored until it arrives (or a
    // moment passes, in case the reader grabs the track).
    clearTimeout(onboardingScrollTargetTimer);
    onboardingScrollTarget = animated ? nextIndex : null;
    if (animated) onboardingScrollTargetTimer = setTimeout(() => { onboardingScrollTarget = null; }, 800);
  }
  // A slide can scroll vertically with large text. Keep the current one in
  // the tab order and carry focus along when an arrow key changes slides.
  const focusedSlide = slides.includes(document.activeElement);
  slides.forEach((slide, i) => {
    slide.classList.toggle("is-active", i === nextIndex);
    slide.tabIndex = i === nextIndex ? 0 : -1;
    if ("inert" in slide) slide.inert = i !== nextIndex;
    slide.setAttribute("aria-hidden", String(i !== nextIndex));
  });
  if (focusedSlide) slides[nextIndex].focus({ preventScroll: true });
  document.querySelectorAll("#onboardingDots .onboarding__dot").forEach((dot, i) => {
    dot.classList.toggle("is-active", i === nextIndex);
    dot.setAttribute("aria-current", i === nextIndex ? "step" : "false");
  });
  const isLast = nextIndex === slides.length - 1;
  const nextBtn = document.getElementById("onboardingNext");
  if (nextBtn) nextBtn.textContent = isLast ? "Get started" : "Next";
  document.getElementById("onboardingSkip")?.classList.toggle("is-hidden", isLast);
}

function handleOnboardingScroll() {
  if (onboardingScrollFrame) return;
  onboardingScrollFrame = scheduleFrame(() => {
    onboardingScrollFrame = null;
    const track = document.getElementById("onboardingTrack");
    if (!track || !track.clientWidth) return;
    const index = Math.round(track.scrollLeft / track.clientWidth);
    if (onboardingScrollTarget !== null) {
      if (index === onboardingScrollTarget) onboardingScrollTarget = null;
      return;
    }
    if (index !== onboardingSlideIndex) setOnboardingSlide(index, { scroll: false });
  });
}

function openOnboarding({ replay = false } = {}) {
  const overlay = document.getElementById("onboarding");
  if (!overlay) return false;
  overlay.dataset.replay = String(replay);
  overlay.classList.remove("hidden");
  document.body.classList.add("onboarding-open");
  const home = document.getElementById("homeScreen");
  if (home && "inert" in home) home.inert = true;
  setHomeScreenChromeInert(true);
  setOnboardingSlide(0, { smooth: false });
  overlay.focus?.({ preventScroll: true });
  emitRookEvent("onboarding_started", { replay });
  return true;
}

function finishOnboarding(outcome = "completed") {
  const overlay = document.getElementById("onboarding");
  if (!overlay || overlay.classList.contains("hidden")) return;
  setLocalStorage(ONBOARDING_COMPLETED_KEY, true);
  overlay.classList.add("hidden");
  document.body.classList.remove("onboarding-open");
  emitRookEvent(`onboarding_${outcome}`, { step: onboardingSlideIndex + 1 });
  // A panel opened over the walkthrough takes focus until it closes.
  const panelOpen = document.body.classList.contains("modal-open");
  if (homeScreenOpen) {
    const home = document.getElementById("homeScreen");
    if (home && "inert" in home) home.inert = panelOpen;
    if (!panelOpen) document.getElementById("homeNewGameBtn")?.focus({ preventScroll: true });
  } else {
    setHomeScreenChromeInert(panelOpen);
  }
}

function advanceOnboarding() {
  const slides = getOnboardingSlides();
  if (onboardingSlideIndex >= slides.length - 1) {
    finishOnboarding("completed");
    return;
  }
  setOnboardingSlide(onboardingSlideIndex + 1);
}

function maybeStartOnboarding() {
  if (isOnboardingComplete()) return false;
  if (hasExistingRookData()) {
    setLocalStorage(ONBOARDING_COMPLETED_KEY, true);
    return false;
  }
  return openOnboarding();
}

function initializeHomeScreen() {
  const track = document.getElementById("onboardingTrack");
  track?.addEventListener("scroll", handleOnboardingScroll, { passive: true });
  document.querySelectorAll("#onboardingDots .onboarding__dot").forEach((dot, i) => {
    dot.addEventListener("click", () => setOnboardingSlide(i));
  });

  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (document.body.classList.contains("modal-open")) return; // the panel on top owns the keys (Escape closes it)
    const overlay = document.getElementById("onboarding");
    if (overlay && !overlay.classList.contains("hidden")) {
      if (event.key === "Escape") { event.preventDefault(); finishOnboarding("skipped"); }
      else if (event.key === "ArrowRight") { event.preventDefault(); setOnboardingSlide(onboardingSlideIndex + 1); }
      else if (event.key === "ArrowLeft") { event.preventDefault(); setOnboardingSlide(onboardingSlideIndex - 1); }
      return;
    }
    // Escape on Home returns to a game in progress; with no game there is nowhere to go back to.
    if (event.key === "Escape" && homeScreenOpen && hasActiveGame()
        && !document.body.classList.contains("modal-open")) {
      event.preventDefault();
      homeContinueGame();
    }
  });

  // The back button can restore this page exactly as it was left, and a second
  // tab never restarts: both look again for games finished on play.html.
  const collectPlayedGames = render => {
    fileFinishedBotGames();
    fileFinishedFriendGames();
    if (render) renderHomeScreen();
  };
  window.addEventListener("pageshow", event => {
    if (event.persisted) {
      collectPlayedGames(true);
      refreshPlayedRookFreezerUI();
    }
  });
  window.addEventListener("storage", event => {
    if ((event.key === BOT_GAMES_OUTBOX_KEY || event.key === FRIEND_GAMES_OUTBOX_KEY) && event.newValue) collectPlayedGames(true);
    if (event.key === PLAYED_ROOK_FREEZER_KEY || event.key === null) refreshPlayedRookFreezerUI();
  });
  collectPlayedGames();

  if (hasActiveGame()) {
    closeHomeScreen();
  } else {
    openHomeScreen({ animate: false });
  }
  maybeStartOnboarding();
}

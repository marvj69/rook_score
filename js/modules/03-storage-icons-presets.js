"use strict";

// --- Local Storage & Sync ---
// Returns false when the value could not be stored (typically a full quota), so
// callers that are about to discard the in-memory copy can keep it instead.
function setLocalStorage(key, value, { sync = true } = {}) {
  try {
    const serialized = JSON.stringify(value);
    localStorage.setItem(key, serialized);
    LOCAL_STORAGE_CACHE.set(key, { raw: serialized, parsed: value });
    if ((key === "savedGames" || key === "freezerGames") && typeof clearLibraryGameCache === "function") clearLibraryGameCache();
    if (key === "savedGames") {
      if (typeof invalidateProbabilityCachesForGames === "function") invalidateProbabilityCachesForGames(value);
      if (typeof clearStatisticsCache === "function") clearStatisticsCache();
    }
    if (sync && !key.startsWith(LOCAL_ONLY_STORAGE_PREFIX)
        && window.syncToFirestore && window.firebaseReady && window.firebaseAuth?.currentUser) {
      // Non-blocking sync
      const owner = window.firebaseAuth.currentUser.uid;
      setTimeout(() => {
        // A newer save/reset may have superseded this deferred write.
        if (window.firebaseAuth?.currentUser?.uid !== owner || localStorage.getItem(key) !== serialized) return;
        window.syncToFirestore(key, JSON.parse(serialized)).catch(err => console.warn(`Firestore sync failed for ${key}:`, err));
      }, 0);
    }
    return true;
  } catch (error) {
    console.error(`Error in setLocalStorage for key ${key}:`, error);
    return false;
  }
}

function removeLocalStorageKey(key, { sync = true } = {}) {
  try {
    localStorage.removeItem(key);
    LOCAL_STORAGE_CACHE.delete(key);
    if ((key === "savedGames" || key === "freezerGames") && typeof clearLibraryGameCache === "function") clearLibraryGameCache();
    if (key === "savedGames") {
      if (typeof invalidateProbabilityCachesForGames === "function") invalidateProbabilityCachesForGames();
      if (typeof clearStatisticsCache === "function") clearStatisticsCache();
    }
    if (sync && !key.startsWith(LOCAL_ONLY_STORAGE_PREFIX)
        && window.syncToFirestore && window.firebaseReady && window.firebaseAuth?.currentUser) {
      const owner = window.firebaseAuth.currentUser.uid;
      setTimeout(() => {
        if (window.firebaseAuth?.currentUser?.uid !== owner || localStorage.getItem(key) !== null) return;
        window.syncToFirestore(key, null).catch(err => console.warn(`Firestore removal sync failed for ${key}:`, err));
      }, 0);
    }
  } catch (error) {
    console.error(`Error removing localStorage key ${key}:`, error);
  }
}

function shouldAttemptJsonParse(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const first = trimmed[0];
  if (first === '{' || first === '[' || first === '"') return true;
  if (trimmed === 'true' || trimmed === 'false' || trimmed === 'null') return true;
  return /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed);
}

// The game library is read as an array of game objects everywhere; a corrupt
// import or synced value must never crash the library, statistics, or saving.
function normalizeStoredCollection(key, value) {
  if (key !== "savedGames" && key !== "freezerGames") return value;
  if (!Array.isArray(value)) return [];
  const isGame = item => item && typeof item === "object" && !Array.isArray(item);
  return value.every(isGame) ? value : value.filter(isGame);
}

function readLocalStorageItem(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function getLocalStorage(key, defaultValue = null) {
  const raw = readLocalStorageItem(key);
  if (raw === null) {
    LOCAL_STORAGE_CACHE.delete(key);
    if (defaultValue !== null) return defaultValue;
    if (key === "savedGames" || key === "freezerGames") return [];
    return {};
  }
  const cached = LOCAL_STORAGE_CACHE.get(key);
  if (cached && cached.raw === raw) return cached.parsed;
  if (!shouldAttemptJsonParse(raw)) {
    // Text that is not JSON is still a bad value for a game list (a hand-edited or damaged
    // backup); the library must see an empty list rather than a string.
    const parsed = normalizeStoredCollection(key, raw);
    LOCAL_STORAGE_CACHE.set(key, { raw, parsed });
    return parsed;
  }
  try {
    const parsed = normalizeStoredCollection(key, JSON.parse(raw));
    LOCAL_STORAGE_CACHE.set(key, { raw, parsed });
    return parsed;
  } catch {
    if (defaultValue !== null) return defaultValue;
    if (key === "savedGames" || key === "freezerGames") return [];
    return {};
  }
}

// --- Games against the bots ---
// play.html is a card game against three computer players (sources in play/).
// The games finished there are saved, synced, backed up and deleted like any
// other, and carry mode "bots". They say nothing about real players, so
// statistics, team records, name suggestions and win odds read the saved
// games through getRatedGames(), which leaves them out.
// A game at a table of friends there (source "friends") carries the mode too
// if a bot sat in any seat at any time. One that four people played from the
// first deal to the last carries no mode, and counts like a game scored by hand.
function isBotGame(game) {
  return game?.mode === "bots";
}

function isUnratedGame(game) {
  return isBotGame(game) || game?.mode === "substitutions";
}

const RATED_GAMES_CACHE = new WeakMap();
// Hands back the same array when it holds no bot games, so nothing changes for
// a library without them. Otherwise one filtered copy is kept per list (the
// win-odds caches are keyed on the array) until the list grows or shrinks.
function withoutUnratedGames(games) {
  if (!Array.isArray(games) || !games.some(isUnratedGame)) return games;
  let rated = RATED_GAMES_CACHE.get(games);
  if (!rated || rated.size !== games.length) {
    rated = { size: games.length, games: games.filter(game => !isUnratedGame(game)) };
    RATED_GAMES_CACHE.set(games, rated);
  }
  return rated.games;
}

function getRatedGames() {
  return withoutUnratedGames(getLocalStorage("savedGames", []));
}

function isFirebaseInternalStorageKey(key) {
  return typeof key === "string" && key.toLowerCase().startsWith("firebase");
}

// Every localStorage key Rook Score owns. GitHub Pages serves this app from an
// origin shared with the author's other project pages, so cloud sync, backup
// export, and backup import are restricted to these keys (plus the device-only
// "localOnly:" entries) and never touch another app's data.
// js/firebase-init.js mirrors this list; a test keeps the two identical.
const ROOK_APP_STORAGE_KEYS = new Set([
  "activeGameState",
  "savedGames",
  "freezerGames",
  "teams",
  "customPresetBids",
  "proModeEnabled",
  "rookSelectedTheme",
  "customUsColor",
  "customDemColor",
  "rookMustWinByBid",
  "misdealHandlingEnabled",
  "tableTalkPenaltyType",
  "tableTalkPenaltyPoints",
  "experimentalFeaturesEnabled",
  "probabilityPersonalizationV1",
  "darkModeEnabled",
  "removedGames",
]);

// Cloud sync joins the saved and frozen game lists of every device, so a game
// deleted here (or a frozen game resumed here) would come back from any copy
// that still holds it. Each removal is recorded as { list, key, at } and synced;
// the merge in js/firebase-init.js drops a listed game from both sides. A game
// stamped later than its record (restored from Recently Deleted) is kept.
// js/firebase-init.js mirrors the key and the two limits.
const REMOVED_GAMES_KEY = "removedGames";
const REMOVED_GAMES_MAX = 500;
const REMOVED_GAMES_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;

// The same identity the cloud merge uses to tell two games apart.
function getStoredGameKey(game) {
  if (!game || typeof game !== "object") return "";
  const key = game.id || game.timestamp;
  return typeof key === "string" || typeof key === "number" ? String(key) : "";
}

// Mirrors getGameDataTime in js/firebase-init.js.
function getStoredGameTime(game) {
  if (!game || typeof game !== "object") return 0;
  return [game.timestamp, game.frozenAt, game.timerLastActivityAt, game.timerLastSavedAt, game.startTime, game.restoredAt]
    .map(time => (typeof time === "number" ? time : Date.parse(time || "")))
    .filter(Number.isFinite)
    .reduce((latest, time) => Math.max(latest, time), 0);
}

function normalizeRemovedGames(entries, now = Date.now()) {
  const latest = new Map();
  (Array.isArray(entries) ? entries : []).forEach(entry => {
    if (!entry || typeof entry !== "object") return;
    const { list, key, at } = entry;
    if (list !== "savedGames" && list !== "freezerGames") return;
    if (typeof key !== "string" || !key || key.length > 200) return;
    if (typeof at !== "number" || !Number.isFinite(at)) return;
    const id = `${list}\n${key}`;
    if (!latest.has(id) || latest.get(id).at < at) latest.set(id, { list, key, at });
  });
  return [...latest.values()]
    .filter(entry => entry.at >= now - REMOVED_GAMES_MAX_AGE_MS)
    .sort((left, right) => right.at - left.at
      || left.list.localeCompare(right.list)
      || left.key.localeCompare(right.key))
    .slice(0, REMOVED_GAMES_MAX);
}

// Called after a game has left a list for good. Never earlier than the game's
// own latest time, so a device with a slow clock still outranks the copy it removed.
function recordRemovedGame(listKey, game, now = Date.now()) {
  const key = getStoredGameKey(game);
  if (!key || key.length > 200 || (listKey !== "savedGames" && listKey !== "freezerGames")) return false;
  const stored = getLocalStorage(REMOVED_GAMES_KEY, []);
  const entry = { list: listKey, key, at: Math.max(now, getStoredGameTime(game)) };
  return setLocalStorage(REMOVED_GAMES_KEY, normalizeRemovedGames([entry, ...(Array.isArray(stored) ? stored : [])], now));
}

// "Delete All Game Data" erases these keys; settings and preferences stay.
// js/firebase-init.js mirrors this list; a test keeps the two identical.
const GAME_DATA_KEYS = [
  ACTIVE_GAME_KEY,
  "savedGames",
  "freezerGames",
  "teams",
  "probabilityPersonalizationV1",
];

// Device bookkeeping for deletes: when this device last deleted its game data,
// the delete time it last agreed on with each cloud account, and the optional
// recovery copy. A backup file never carries them and an import never replaces
// them, so restoring an old backup cannot undo a delete's sync protection.
const GAME_DATA_RESET_DEVICE_KEY = `${LOCAL_ONLY_STORAGE_PREFIX}gameDataResetAt`;
const GAME_DATA_RESET_MARKERS_KEY = `${LOCAL_ONLY_STORAGE_PREFIX}gameDataResetMarkers`;
const DELETED_GAME_DATA_RECOVERY_KEY = `${LOCAL_ONLY_STORAGE_PREFIX}deletedGameDataRecovery`;
// Which account the games here belong to, and another account's games set aside
// for it (js/firebase-init.js owns both). In a backup they would hand one
// person's games to another.
const GAME_DATA_OWNER_KEY = `${LOCAL_ONLY_STORAGE_PREFIX}gameDataOwner`;
const SET_ASIDE_GAMES_KEY = `${LOCAL_ONLY_STORAGE_PREFIX}setAsideGames`;
// The same holds for what play.html keeps about tables of friends: this
// browser's secret key for the tables it sits at, the list of those tables, and
// a table being played on this device alone. A backup is a file people pass
// around, and restoring one must not end a game in progress.
const DEVICE_BOOKKEEPING_STORAGE_KEYS = new Set([
  "localOnly:emberDisclosureV1", // Retired device preference, keep out of backups.
  GAME_DATA_RESET_DEVICE_KEY,
  GAME_DATA_RESET_MARKERS_KEY,
  DELETED_GAME_DATA_RECOVERY_KEY,
  GAME_DATA_OWNER_KEY,
  SET_ASIDE_GAMES_KEY,
  "localOnly:friendsDevice",
  "localOnly:friendsRooms",
  "localOnly:friendsTable",
  "localOnly:friendsSeat",
  "localOnly:playedRookFreezer",
]);

function isRookAppStorageKey(key) {
  return typeof key === "string"
    && !isFirebaseInternalStorageKey(key)
    && (ROOK_APP_STORAGE_KEYS.has(key) || key.startsWith(LOCAL_ONLY_STORAGE_PREFIX));
}

function isCloudSyncStorageKey(key) {
  return isRookAppStorageKey(key)
    && key !== "timestamp"
    && !key.startsWith(LOCAL_ONLY_STORAGE_PREFIX);
}

function captureCloudSyncStorageSnapshot(storage = localStorage) {
  const snapshot = new Map();
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (isCloudSyncStorageKey(key)) {
      snapshot.set(key, storage.getItem(key));
    }
  }
  return snapshot;
}

function getCloudSyncStorageChanges(snapshot, storage = localStorage) {
  const before = snapshot instanceof Map ? snapshot : new Map();
  const current = captureCloudSyncStorageSnapshot(storage);
  const keys = new Set([...before.keys(), ...current.keys()]);
  const changes = new Map();

  keys.forEach(key => {
    const previousRaw = before.has(key) ? before.get(key) : null;
    const currentRaw = current.has(key) ? current.get(key) : null;
    if (previousRaw !== currentRaw) changes.set(key, currentRaw);
  });

  return changes;
}

function getAppStorageEntries(storage = localStorage) {
  const entries = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!isRookAppStorageKey(key) || DEVICE_BOOKKEEPING_STORAGE_KEYS.has(key)) continue;
    const value = storage.getItem(key);
    if (value !== null) entries.push({ key, value });
  }
  return entries.sort((left, right) => left.key.localeCompare(right.key));
}

function buildGameDataExport(storage = localStorage, exportedAt = new Date(), activeGameSnapshot = null) {
  const timestamp = exportedAt instanceof Date ? exportedAt : new Date(exportedAt);
  const storageEntries = getAppStorageEntries(storage);
  if (activeGameSnapshot && typeof activeGameSnapshot === "object") {
    const activeGameEntry = {
      key: ACTIVE_GAME_KEY,
      value: JSON.stringify(activeGameSnapshot),
    };
    const existingIndex = storageEntries.findIndex(({ key }) => key === ACTIVE_GAME_KEY);
    if (existingIndex >= 0) storageEntries[existingIndex] = activeGameEntry;
    else storageEntries.push(activeGameEntry);
    storageEntries.sort((left, right) => left.key.localeCompare(right.key));
  }
  return {
    format: GAME_DATA_EXPORT_FORMAT,
    version: GAME_DATA_EXPORT_VERSION,
    appVersion: APP_VERSION,
    exportedAt: timestamp.toISOString(),
    storage: storageEntries,
  };
}

function getCurrentGameExportSnapshot(gameState = state, now = Date.now()) {
  if (!gameState || typeof gameState !== "object") return null;
  const checkpoint = buildCurrentGameTimerCheckpoint(gameState, now);
  return {
    ...checkpoint,
    isSubmittingRound: false,
    startingTotals: sanitizeTotals(gameState.startingTotals),
  };
}

// A backup that carries a game list must carry a real one: the import replaces everything, so a
// damaged list would otherwise wipe the library and still report success.
function assertImportedGameListIsValid(key, value) {
  if (key !== "savedGames" && key !== "freezerGames") return;
  let list;
  try {
    list = JSON.parse(value);
  } catch {
    list = null;
  }
  const isGame = item => item && typeof item === "object" && !Array.isArray(item);
  if (!Array.isArray(list) || !list.every(isGame)) {
    throw new Error(`The saved ${key === "savedGames" ? "games" : "frozen games"} in this file are damaged, so nothing was imported.`);
  }
}

function normalizeImportedStorageEntries(entries) {
  if (!Array.isArray(entries)) {
    throw new Error("This file does not contain Rook Score game data.");
  }
  if (entries.length > 1000) {
    throw new Error("This game data file contains too many storage entries.");
  }

  const seenKeys = new Set();
  let totalCharacters = 0;
  const normalized = [];
  entries.forEach((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("This game data file contains an invalid storage entry.");
    }
    const { key, value } = entry;
    if (typeof key !== "string" || !key || key.length > 256) {
      throw new Error("This game data file contains an invalid storage key.");
    }
    if (isFirebaseInternalStorageKey(key)) {
      throw new Error("This game data file contains protected sign-in data.");
    }
    if (seenKeys.has(key)) {
      throw new Error(`This game data file contains the key "${key}" more than once.`);
    }
    if (typeof value !== "string") {
      throw new Error(`The saved value for "${key}" is invalid.`);
    }
    seenKeys.add(key);
    assertImportedGameListIsValid(key, value);
    totalCharacters += key.length + value.length;
    if (totalCharacters > MAX_GAME_DATA_IMPORT_BYTES) {
      throw new Error("This game data file is too large.");
    }
    // Backups made on the shared GitHub Pages origin by older versions may
    // carry other apps' keys; those are neither Rook data nor safe to restore.
    if (!isRookAppStorageKey(key) || DEVICE_BOOKKEEPING_STORAGE_KEYS.has(key)) return;
    normalized.push({ key, value });
  });
  return normalized;
}

function parseGameDataImport(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("The selected file is empty.");
  }
  if (text.length > MAX_GAME_DATA_IMPORT_BYTES) {
    throw new Error("The selected file is too large.");
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The selected file is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || parsed.format !== GAME_DATA_EXPORT_FORMAT) {
    throw new Error("The selected file is not a Rook Score game data export.");
  }
  if (parsed.version !== GAME_DATA_EXPORT_VERSION) {
    throw new Error(`This Rook Score game data version is not supported (version ${String(parsed.version)}).`);
  }

  return {
    format: parsed.format,
    version: parsed.version,
    appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : "",
    exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : "",
    storage: normalizeImportedStorageEntries(parsed.storage),
  };
}

function replaceAppStorage(entries, storage = localStorage) {
  const nextEntries = normalizeImportedStorageEntries(entries);
  const previousEntries = getAppStorageEntries(storage);

  const removeAppEntries = () => {
    getAppStorageEntries(storage).forEach(({ key }) => storage.removeItem(key));
  };

  try {
    removeAppEntries();
    nextEntries.forEach(({ key, value }) => storage.setItem(key, value));
  } catch (error) {
    try {
      removeAppEntries();
      previousEntries.forEach(({ key, value }) => storage.setItem(key, value));
    } catch (rollbackError) {
      console.error("Could not restore the previous local game data after import failed.", rollbackError);
    }
    throw new Error(`Rook Score could not store the imported game data: ${error?.message || "storage failed"}`);
  }

  if (storage === localStorage) LOCAL_STORAGE_CACHE.clear();
  return { previousEntries, importedEntries: nextEntries };
}

// Restoring a backup is asking for its games back. Stamped as restored now, they are newer than the record
// of any delete made since the backup, so the next cloud merge keeps them.
function stampRestoredGames(entries, restoredAt = new Date().toISOString()) {
  return entries.map(entry => {
    const games = /^(saved|freezer)Games$/.test(entry.key) && deserializeGameDataStorageValue(entry.value);
    if (!Array.isArray(games)) return entry;
    return { ...entry, value: JSON.stringify(games.map(game => (game && typeof game === "object" ? { ...game, restoredAt } : game))) };
  });
}

function deserializeGameDataStorageValue(raw) {
  if (!shouldAttemptJsonParse(raw)) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function synchronizeImportedGameData(previousEntries, importedEntries) {
  if (typeof window === "undefined" || !window.firebaseReady
      || typeof window.syncToFirestore !== "function") {
    return false;
  }

  const previousKeys = previousEntries.map(({ key }) => key);
  const importedValues = new Map(importedEntries.map(({ key, value }) => [key, value]));
  const keysToSync = [...new Set([...previousKeys, ...importedValues.keys()])]
    .filter(isCloudSyncStorageKey);
  const results = await Promise.allSettled(keysToSync.map((key) => {
    const value = importedValues.has(key)
      ? deserializeGameDataStorageValue(importedValues.get(key))
      : null;
    return window.syncToFirestore(key, value, { replace: true });
  }));
  return results.every(result => result.status === "fulfilled" && result.value !== false);
}

function rehydrateImportedGameData() {
  refreshPresetBidsFromStorage();
  performTeamPlayerMigration({ force: true });
  initializeTheme();
  initializeCustomThemeColors();
  loadCurrentGameState();

  const proModeEnabled = Boolean(getLocalStorage(PRO_MODE_KEY, false));
  updateProModeUI(proModeEnabled);
  loadSettings();
  resetRenderAnimationState();
  renderApp();
}

function setGameDataTransferStatus(message, isError = false) {
  const status = document.getElementById("gameDataTransferStatus");
  if (!status) return;
  status.textContent = message;
  status.classList.toggle("hidden", !message);
  status.classList.toggle("text-red-600", isError);
  status.classList.toggle("dark:text-red-400", isError);
  status.classList.toggle("text-green-700", !isError && Boolean(message));
  status.classList.toggle("dark:text-green-300", !isError && Boolean(message));
}

function exportGameData() {
  try {
    saveSettings();
    const payload = buildGameDataExport(localStorage, new Date(), getCurrentGameExportSnapshot());
    const contents = `${JSON.stringify(payload, null, 2)}\n`;
    const blob = new Blob([contents], { type: "application/json" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = `rook-score-game-data-${payload.exportedAt.slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Safari starts the download after the click returns; revoking the link right away can cancel it.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
    setGameDataTransferStatus(`Exported ${payload.storage.length} saved data items.`);
    return payload;
  } catch (error) {
    console.error("Game data export failed.", error);
    setGameDataTransferStatus(error?.message || "Game data export failed.", true);
    return null;
  }
}

function readGameDataFile(file) {
  if (file && typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result || "")), { once: true });
    reader.addEventListener("error", () => reject(reader.error || new Error("The selected file could not be read.")), { once: true });
    reader.readAsText(file);
  });
}

async function importGameData(input) {
  const file = input?.files?.[0];
  if (!file) return false;

  setGameDataTransferStatus("Importing game data...");
  try {
    if (Number(file.size) > MAX_GAME_DATA_IMPORT_BYTES) {
      throw new Error("The selected file is too large.");
    }
    const imported = parseGameDataImport(await readGameDataFile(file));
    const { previousEntries } = replaceAppStorage(stampRestoredGames(imported.storage));
    rehydrateImportedGameData();
    const restoredEntries = getAppStorageEntries();
    setGameDataTransferStatus(`Imported ${restoredEntries.length} saved data items.`);
    synchronizeImportedGameData(previousEntries, restoredEntries)
      .catch(error => console.warn("Imported data could not be mirrored to Firebase.", error));
    return true;
  } catch (error) {
    console.error("Game data import failed.", error);
    setGameDataTransferStatus(error?.message || "Game data import failed.", true);
    return false;
  } finally {
    input.value = "";
  }
}


// --- Icons ---
const Icons = { // SVG strings for icons to avoid multiple DOM elements
  AlertCircle: '<svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><path d="M12 8v4m0 4h.01"></path></svg>',
  Undo: '<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M3 7v6h6M21 17a9 9 0 0 0-9-9c-2.5 0-4.75.9-6.5 2.4L3 11"/></svg>',
  Redo: '<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M21 7v6h-6M3 17a9 9 0 0 1 9-9c2.5 0 4.75.9 6.5 2.4L21 11"/></svg>',
  Trash: '<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 pointer-events-none" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>',
  Load: '<svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 mr-1 pointer-events-none" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>',
  Mic: '<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 pointer-events-none" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path stroke-linecap="round" stroke-linejoin="round" d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3M8 22h8"/></svg>',
};

// --- Bid Preset Logic ---
function savePresetBids() { setLocalStorage(PRESET_BIDS_KEY, presetBids); }
function openPresetEditorModal() {
  // No longer restrict to Pro Mode
  const settingsModal = document.getElementById("settingsModal");
  settingsModal?.classList.add("hidden");

  const existingModal = document.getElementById("presetEditorModal");
  if (existingModal) existingModal.remove();
  rememberModalFocus("presetEditorModal");

  const modalHtml = `
      <div id="presetEditorModal" class="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 modal" role="dialog" aria-modal="true" aria-labelledby="presetEditorTitle" tabindex="-1">
          <div class="bg-white w-full max-w-md rounded-xl shadow-lg dark:bg-gray-800 p-6 transform transition-all overflow-y-auto">
              <div class="flex items-center justify-between mb-4">
                  <h2 id="presetEditorTitle" class="text-2xl font-bold text-gray-800 dark:text-white">Edit Bid Presets</h2>
                  <button type="button" onclick="closePresetEditorModal()" aria-label="Close bid presets" class="text-gray-500 dark:text-gray-300 focus:outline-none focus:ring-2 focus:ring-blue-500 rounded-full p-1">
                      <svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>
                  </button>
              </div>
              <p class="text-sm text-gray-600 dark:text-gray-300 mb-4">Customize quick bid buttons. Values must be multiples of 5.</p>
              <div id="presetInputs" class="space-y-3 max-h-64 overflow-y-auto pr-2 mb-4">
                  ${presetBids.filter(b => b !== "other").map((bid, index) => `
                      <div class="flex items-center space-x-3 preset-input-row">
                          <div class="flex-grow relative">
                              <input type="number" value="${bid}" min="5" max="360" step="5" aria-label="Bid preset ${index + 1}" class="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:bg-gray-700 dark:border-gray-600 dark:text-white" data-index="${index}" oninput="hidePresetError()" onchange="validatePresetInput(this)">
                              <div class="preset-error text-xs text-red-500 mt-1 hidden"></div>
                          </div>
                          <button type="button" onclick="removePreset(${index})" aria-label="Remove preset ${index + 1}" class="bg-gray-100 dark:bg-gray-700 text-red-600 dark:text-red-400 p-2 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-500 transition-colors">${Icons.Trash}</button>
                      </div>`).join('')}
              </div>
              <div class="flex gap-2 flex-wrap mb-6">
                  <button type="button" onclick="addPreset()" class="flex items-center bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 px-4 py-2 rounded-lg font-medium focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors threed"><svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4" /></svg>Add Preset</button>
              </div>
              <div id="presetErrorMsg" class="text-red-500 text-sm mb-4 hidden"></div>
              <div class="flex justify-end gap-3">
                  <button type="button" onclick="closePresetEditorModal()" class="px-4 py-2 border border-gray-300 rounded-lg text-gray-700 dark:border-gray-600 dark:text-gray-300 focus:outline-none focus:ring-2 focus:ring-gray-400 transition-colors threed">Cancel</button>
                  <button type="button" onclick="savePresets()" class="px-4 py-2 bg-blue-600 text-white rounded-lg dark:bg-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors threed">Save Changes</button>
              </div>
          </div>
      </div>`;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modalEl = document.getElementById("presetEditorModal");
  if (modalEl) {
    // Backdrop dismissal is the shared handler's (modalCloseHandlers): it also ignores a drag that began on a field.
    const content = modalEl.querySelector(".bg-white, .dark\\:bg-gray-800");
    if (content) content.addEventListener("click", (event) => event.stopPropagation());
  }
  activateModalEnvironment();
  modalEl?.focus();
}
// The "Fix errors before saving." line is about values the player is now editing.
function hidePresetError() {
  document.getElementById('presetErrorMsg')?.classList.add('hidden');
}
function closePresetEditorModal() {
  const modal = document.getElementById('presetEditorModal');
  if (!modal) return; // Nothing to close, and Settings must not appear out of nowhere
  modal.remove();
  const settingsModal = document.getElementById("settingsModal");
  if (settingsModal) settingsModal.classList.remove("hidden");
  deactivateModalEnvironment();
  restoreModalFocus("presetEditorModal");
}

function validatePresetInput(inputEl) {
  const val = Number(inputEl.value);
  const errDiv = inputEl.nextElementSibling;
  let msg = "";
  if (isNaN(val)) msg = "Must be a number.";
  else if (val <= 0) msg = "Must be > 0.";
  else if (val % 5 !== 0) msg = "Must be div by 5.";
  else if (val > 360) msg = "Cannot exceed 360.";
  else if (val > 180 && val !== 360) msg = "Only 360 allowed above 180.";
  errDiv.textContent = msg;
  errDiv.classList.toggle("hidden", !msg);
  return !msg;
}
function addPreset() {
  const container = document.getElementById('presetInputs');
  const newIdx = container.querySelectorAll('.preset-input-row').length;
  container.insertAdjacentHTML('beforeend', `
      <div class="flex items-center space-x-3 preset-input-row animate-fadeIn">
          <div class="flex-grow relative">
              <input type="number" value="120" min="5" max="360" step="5" aria-label="Bid preset ${newIdx + 1}" class="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:bg-gray-700 dark:border-gray-600 dark:text-white" data-index="${newIdx}" oninput="hidePresetError()" onchange="validatePresetInput(this)">
              <div class="preset-error text-xs text-red-500 mt-1 hidden"></div>
          </div>
          <button type="button" onclick="removePreset(${newIdx})" aria-label="Remove preset ${newIdx + 1}" class="bg-gray-100 dark:bg-gray-700 text-red-600 dark:text-red-400 p-2 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-500 transition-colors">${Icons.Trash}</button>
      </div>`);
  container.scrollTop = container.scrollHeight;
}
function removePreset(index) {
  const rows = document.querySelectorAll('#presetInputs .preset-input-row');
  const errorMsgEl = document.getElementById('presetErrorMsg');
  if (rows.length <= 1) {
      errorMsgEl.textContent = 'Must have at least one preset.';
      errorMsgEl.classList.remove('hidden');
      setTimeout(() => errorMsgEl.classList.add('hidden'), 3000);
      return;
  }
  const rowToRemove = Array.from(rows).find(r => r.querySelector('input[data-index]')?.dataset.index == index);
  if (rowToRemove) {
      rowToRemove.classList.add('animate-fadeOut');
      setTimeout(() => {
          rowToRemove.remove();
          // Re-index remaining rows
          document.querySelectorAll('#presetInputs .preset-input-row').forEach((r, i) => {
              r.querySelector('input').dataset.index = i;
              r.querySelector('input').setAttribute('aria-label', `Bid preset ${i + 1}`);
              r.querySelector('button').setAttribute('onclick', `removePreset(${i})`);
              r.querySelector('button').setAttribute('aria-label', `Remove preset ${i + 1}`);
          });
      }, 150);
  }
}
function savePresets() {
  const inputs = Array.from(document.querySelectorAll('#presetInputs input'));
  const errorMsgEl = document.getElementById('presetErrorMsg');
  if (inputs.some(input => !validatePresetInput(input))) {
      errorMsgEl.textContent = 'Fix errors before saving.';
      errorMsgEl.classList.remove('hidden');
      return;
  }
  const newPresetsNum = inputs.map(input => Number(input.value));
  if (new Set(newPresetsNum).size !== newPresetsNum.length) {
      errorMsgEl.textContent = 'Duplicate values not allowed.';
      errorMsgEl.classList.remove('hidden');
      return;
  }
  if (newPresetsNum.length === 0) {
      errorMsgEl.textContent = 'At least one preset required.';
      errorMsgEl.classList.remove('hidden');
      return;
  }
  presetBids = [...newPresetsNum.sort((a, b) => a - b), "other"];
  savePresetBids();
  closePresetEditorModal();
  scheduleRender();
}

function normalizePresetBidValues(values) {
  const normalized = Array.isArray(values)
    ? values.map(Number).filter(Number.isFinite)
    : [];
  const unique = [...new Set(normalized.map(value => Math.round(value / 5) * 5))]
    .filter(value => value > 0 && value <= 360 && (value <= 180 || value === 360))
    .sort((a, b) => a - b);
  if (!unique.length) throw new Error("At least one valid preset is required.");
  return unique;
}

function setPresetBidsFromValues(values) {
  presetBids = [...normalizePresetBidValues(values), "other"];
  savePresetBids();
  closePresetEditorModal();
  scheduleRender();
  return presetBids;
}

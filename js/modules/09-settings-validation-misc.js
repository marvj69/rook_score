"use strict";

// --- Settings & Pro Mode ---
// Stores a setting only when it differs from the value in effect. Writing an
// untouched default would make it look like this device's own choice, and the
// cloud merge would then put it over the value saved on the account.
function saveSettingIfChanged(key, value, fallback) {
  if (String(getLocalStorage(key, fallback)) === String(value)) return false;
  return setLocalStorage(key, value);
}

function saveSettings() {
  const mustWinToggle = document.getElementById("mustWinByBidToggle");
  if (mustWinToggle) saveSettingIfChanged(MUST_WIN_BY_BID_KEY, mustWinToggle.checked, false);

  const misdealToggle = document.getElementById("misdealHandlingToggle");
  if (misdealToggle) saveSettingIfChanged(MISDEAL_HANDLING_KEY, misdealToggle.checked, false);

  const penaltySelect = document.getElementById("tableTalkPenaltySelect");
  if (penaltySelect) saveSettingIfChanged(TABLE_TALK_PENALTY_TYPE_KEY, penaltySelect.value, "setPoints");

  const penaltyPointsInput = document.getElementById("penaltyPointsInput");
  if (penaltyPointsInput) {
    const points = normalizePenaltyPoints(penaltyPointsInput.value);
    penaltyPointsInput.value = points; // Show the corrected value
    saveSettingIfChanged(TABLE_TALK_PENALTY_POINTS_KEY, points, "180");
  }

  renderApp();
}
function updateProModeUI(isProMode) {
  const proToggleModal = document.getElementById("proModeToggleModal");
  if (proToggleModal) proToggleModal.checked = isProMode;
  document.querySelectorAll("[data-pro-play-rook]").forEach(entry => { entry.hidden = !isProMode; });
  updateState({ showWinProbability: isProMode }); // Update live state
}
function toggleProMode(checkbox) {
  const isPro = checkbox.checked;
  setLocalStorage(PRO_MODE_KEY, isPro);
  updateProModeUI(isPro);
  saveCurrentGameState(); // Save state with new pro mode setting
  emitRookEvent("pro_mode_toggled", getRookGameEventParams(state, { pro_mode: isPro }));
}

// fetch() rejects with a bare "Failed to fetch" ("Load failed" in Safari) when the server cannot be
// reached; that is not something to show or read aloud to a player at the table.
function describeRequestFailure(error, fallback) {
  const text = String(error?.message || "");
  if (error?.name === "TypeError" || /failed to fetch|load failed|networkerror|network request failed/i.test(text)) {
    return "Couldn't reach the server. Check your connection and try again.";
  }
  return text || fallback;
}

function isExperimentalFeaturesEnabled() {
  return Boolean(getLocalStorage(EXPERIMENTAL_FEATURES_KEY, false));
}

// Whether the voice runtime was last told to run, so it is only started or stopped when that changes.
let experimentalRuntimeEnabled = null;

function updateExperimentalFeaturesUI(isEnabled) {
  const experimentalFeaturesToggle = document.getElementById("experimentalFeaturesToggle");
  if (experimentalFeaturesToggle) experimentalFeaturesToggle.checked = Boolean(isEnabled);
  if (typeof updatePaperGamePhotoExperimentUI === "function") {
    updatePaperGamePhotoExperimentUI(isEnabled);
  }
  document.getElementById("voiceSettingsContainer")?.classList.toggle("hidden", !isEnabled);
  document.getElementById("voicePrivacyNote")?.classList.toggle("hidden", !isEnabled);
  // Loading the controls never opens the microphone. Recording starts on a hold.
  const runtimeShouldRun = Boolean(isEnabled);
  if (experimentalRuntimeEnabled !== runtimeShouldRun) {
    experimentalRuntimeEnabled = runtimeShouldRun;
    if (runtimeShouldRun) initializeVoiceScoreModuleWhenEnabled();
    else cancelLoadedVoiceScoreEntry();
  }
}

// Erases every feedback sample this account (or this signed-out device) has shared.
function confirmDeleteVoiceFeedback() {
  openConfirmationModal(
    "Erase previously shared voice feedback from this account? New commands are never saved by Rook Score.",
    async () => {
      closeConfirmationModal();
      const deleted = await window.deleteVoiceImprovementSamples?.().catch(() => null) ?? null;
      if (deleted === null) {
        showNoticeModal("Your shared feedback could not be deleted. Check your connection and try again.", { title: "Not deleted" });
      } else {
        showNoticeModal(
          deleted ? "Your shared voice feedback is gone." : "There was no shared voice feedback to delete.",
          { title: deleted ? "Feedback deleted" : "Nothing to delete", tone: "success", icon: "check", buttonLabel: "Done" },
        );
      }
    },
    closeConfirmationModal,
    { title: "Delete shared voice feedback?", confirmLabel: "Delete", tone: "danger" },
  );
}

function setExperimentalFeaturesEnabled(isEnabled) {
  setLocalStorage(EXPERIMENTAL_FEATURES_KEY, isEnabled);
  updateExperimentalFeaturesUI(isEnabled);
  return isEnabled;
}

function toggleExperimentalFeatures(checkbox) {
  return setExperimentalFeaturesEnabled(Boolean(checkbox?.checked));
}

// Shows the points field only for the "set number of points" penalty. Display
// only: this also runs when settings are loaded, which must not store anything.
function updateTableTalkPenaltyUI() {
  const penaltySelect = document.getElementById("tableTalkPenaltySelect");
  const customPointsDiv = document.getElementById("customPenaltyPoints");
  if (!penaltySelect || !customPointsDiv) return;
  customPointsDiv.classList.toggle("hidden", penaltySelect.value !== "setPoints");
}

// The player picked a penalty type.
function handleTableTalkPenaltyChange() {
  const penaltySelect = document.getElementById("tableTalkPenaltySelect");
  updateTableTalkPenaltyUI();
  if (penaltySelect && document.getElementById("customPenaltyPoints")) {
    setLocalStorage(TABLE_TALK_PENALTY_TYPE_KEY, penaltySelect.value);
  }
}

// 5 to 500 in steps of 5; anything else goes back to the standard 180.
function normalizePenaltyPoints(raw) {
  let points = parseInt(raw, 10);
  if (isNaN(points) || points < 5 || points > 500) points = 180;
  if (points % 5 !== 0) points = Math.round(points / 5) * 5;
  return points;
}

function handlePenaltyPointsChange() {
  const penaltyPointsInput = document.getElementById("penaltyPointsInput");
  if (penaltyPointsInput) {
    const points = normalizePenaltyPoints(penaltyPointsInput.value);
    penaltyPointsInput.value = points;
    setLocalStorage(TABLE_TALK_PENALTY_POINTS_KEY, points.toString());
  }
}

// --- Validation ---
function validateBid(bidStr) {
  const bidNum = Number(bidStr);
  if (isNaN(bidNum)) return "Bid must be a number.";
  if (bidNum <= 0) return "Bid must be > 0.";
  if (bidNum % 5 !== 0) return "Bid must be multiple of 5.";
  if (bidNum > 360) return "Bid max 360.";
  if (bidNum > 180 && bidNum < 360) return "Bids between 180 and 360 are not allowed.";
  return "";
}
function validatePoints(pointsStr) {
  const pointsNum = Number(pointsStr);
  if (isNaN(pointsNum)) return "Points must be a number.";
  if (pointsNum % 5 !== 0) return "Points must be multiple of 5.";
  if (pointsNum !== 360 && (pointsNum < 0 || pointsNum > 180)) return "Points 0-180 or 360.";
  return "";
}

// --- Misc UI & Utility ---
function showVersionNum() {
  const modal = document.getElementById("versionInfoModal");
  if (!modal) return;

  const title = document.getElementById("versionInfoModalTitle");
  if (title) title.textContent = `Version ${APP_VERSION}`;

  const message = document.getElementById("versionInfoModalMessage");
  if (message) message.textContent = APP_RELEASE_SUMMARY;

  openModal("versionInfoModal");
}

function closeVersionInfoModal() {
  closeModal("versionInfoModal");
}
function formatDuration(ms) {
  if (!ms || ms < 0) return "0:00";
  const totalMinutes = Math.floor(ms / 60000);
  const hrs = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  const minutePart = mins.toString().padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}h ${minutePart}m`;
  }
  return `${mins}m`;
}

function formatLiveGameDuration(ms) {
  const totalSeconds = Math.floor(clampDurationMs(ms) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const secondsPart = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${secondsPart}`;
  }
  return `${minutes}:${secondsPart}`;
}

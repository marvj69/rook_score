"use strict";

const SAME_ORIGIN_PAPER_GAME_PHOTO_URL = "/api/paper-game-photo";
const VERCEL_PAPER_GAME_PHOTO_URL = "https://rook-score.vercel.app/api/paper-game-photo";
const PAPER_GAME_PHOTO_GITHUB_PAGES_HOSTNAMES = new Set([
  "marvj69.github.io",
  "www.marvj69.github.io",
]);
const PAPER_GAME_PHOTO_MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const PAPER_GAME_PHOTO_MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
const PAPER_GAME_PHOTO_MAX_DIMENSION = 1800;
const PAPER_GAME_PHOTO_TIMEOUT_MS = 30000;
let activePaperGamePhotoController = null;
// Editable transcription for the open form only. Never keep the photo.
let pendingPaperGameHistory = null;

function getPaperGamePhotoUrl() {
  if (typeof window === "undefined" || !window.location) return SAME_ORIGIN_PAPER_GAME_PHOTO_URL;
  return PAPER_GAME_PHOTO_GITHUB_PAGES_HOSTNAMES.has(window.location.hostname)
    ? VERCEL_PAPER_GAME_PHOTO_URL
    : SAME_ORIGIN_PAPER_GAME_PHOTO_URL;
}

function normalizePaperGamePhotoResult(result) {
  const sheet = normalizePaperSheet(result);
  if (!sheet) throw new Error("The photo result contained an invalid score.");
  return {
    ...sheet,
    confidence: ["high", "medium", "low"].includes(result.confidence) ? result.confidence : "low",
    warning: typeof result.warning === "string" ? result.warning.trim().slice(0, 240) : "",
  };
}

// When a bid is unmarked, use how each total moved. A team
// that dropped by exactly the bid was set; otherwise the only team that gained
// at least the bid made it. Anything else (penalties, odd house rules) falls
// back to the team that went down, then to the larger gain.
function inferPaperGameBiddingTeam(usPoints, demPoints, bid) {
  if (usPoints === -bid && demPoints !== -bid) return "us";
  if (demPoints === -bid && usPoints !== -bid) return "dem";
  const usMade = usPoints >= bid;
  const demMade = demPoints >= bid;
  if (usMade !== demMade) return usMade ? "us" : "dem";
  if ((usPoints < 0) !== (demPoints < 0)) return usPoints < 0 ? "us" : "dem";
  return usPoints >= demPoints ? "us" : "dem";
}

// Turns the running totals written on a paper sheet into app rounds. Returns
// null for an incomplete hand, so a gap never turns into points for the next hand.
function buildPaperGameRoundsFromRows(rows, { usTeamName = "Us", demTeamName = "Dem" } = {}) {
  const sourceRows = Array.isArray(rows) ? rows.map(normalizePaperRow) : [];
  // A leading "0 | | 0" line is where the sheet starts, not a hand.
  if (isPaperStartLine(sourceRows[0])) sourceRows.shift();
  if (!sourceRows.length) return null;

  const rounds = [];
  let previous = { us: 0, dem: 0 };
  for (const row of sourceRows) {
    if (row.us === null || row.dem === null || !row.bid) return null;
    const usPoints = row.us - previous.us;
    const demPoints = row.dem - previous.dem;
    rounds.push({
      roundIndex: rounds.length,
      biddingTeam: row.biddingTeam || inferPaperGameBiddingTeam(usPoints, demPoints, row.bid),
      bidAmount: row.bid,
      usPoints,
      demPoints,
      runningTotals: { us: row.us, dem: row.dem },
      usTeamNameOnRound: usTeamName || "Us",
      demTeamNameOnRound: demTeamName || "Dem",
    });
    previous = { us: row.us, dem: row.dem };
  }
  return rounds;
}

// Hands the scanned rounds to the resume form when its scores still match the
// sheet's final totals, then forgets them.
function takePaperGameImportedRounds(usScore, demScore, teamNames = {}) {
  const history = pendingPaperGameHistory;
  pendingPaperGameHistory = null;
  if (!history || history.usScore !== usScore || history.demScore !== demScore) return null;
  const rounds = buildPaperGameRoundsFromRows(history.rows, teamNames);
  return rounds?.length === history.rows.length ? rounds : null;
}

function setPaperGamePhotoStatus(message = "", tone = "neutral") {
  const status = document.getElementById("resumePaperPhotoStatus");
  if (!status) return;

  status.textContent = message;
  status.classList.toggle("hidden", !message);
  status.classList.remove(
    "text-blue-700",
    "dark:text-blue-200",
    "text-green-700",
    "dark:text-green-300",
    "text-red-700",
    "dark:text-red-300",
  );

  if (tone === "success") {
    status.classList.add("text-green-700", "dark:text-green-300");
  } else if (tone === "error") {
    status.classList.add("text-red-700", "dark:text-red-300");
  } else {
    status.classList.add("text-blue-700", "dark:text-blue-200");
  }
}

function setPaperGamePhotoBusy(isBusy) {
  const start = document.querySelector('#resumeGameForm [type="submit"]');
  if (start) start.disabled = isBusy;
  const button = document.getElementById("resumePaperPhotoButton");
  if (!button) return;
  button.disabled = Boolean(isBusy);
  button.setAttribute("aria-busy", String(Boolean(isBusy)));
  const label = button.querySelector("[data-paper-photo-label]");
  if (label) {
    label.textContent = isBusy ? "Reading Score Sheet…" : "Take Photo / Choose Image";
  }
}

function updatePaperGamePhotoExperimentUI(isEnabled = isExperimentalFeaturesEnabled()) {
  const container = document.getElementById("resumePaperPhotoContainer");
  if (container) container.classList.toggle("hidden", !isEnabled);
  if (!isEnabled) cancelPaperGamePhotoScan();
  return Boolean(isEnabled);
}

function clearPaperGameReview() {
  pendingPaperGameHistory = null;
  document.getElementById("resumePaperReview")?.classList.add("hidden");
  const body = document.getElementById("resumePaperRows");
  if (body) body.textContent = "";
}

function resetPaperGamePhotoUI() {
  clearPaperGameReview();
  const input = document.getElementById("resumePaperPhotoInput");
  if (input) input.value = "";
  setPaperGamePhotoBusy(false);
  setPaperGamePhotoStatus("");
  updatePaperGamePhotoExperimentUI();
}

function triggerPaperGamePhotoInput() {
  if (!isExperimentalFeaturesEnabled()) {
    setPaperGamePhotoStatus("Turn on Experimental Features in Settings to use photo import.", "error");
    return false;
  }
  document.getElementById("resumePaperPhotoInput")?.click();
  return true;
}

function loadPaperGamePhotoImage(file) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("This image could not be opened. Try a JPEG photo."));
    };
    image.src = objectUrl;
  });
}

function canvasToPaperGamePhotoBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error("The photo could not be prepared for upload."));
    }, "image/jpeg", quality);
  });
}

async function preparePaperGamePhoto(file) {
  if (!file || !String(file.type || "").startsWith("image/")) {
    throw new Error("Choose an image of the paper score sheet.");
  }
  if (file.size > PAPER_GAME_PHOTO_MAX_SOURCE_BYTES) {
    throw new Error("That photo is too large. Try a closer crop or a lower-resolution photo.");
  }

  const image = await loadPaperGamePhotoImage(file);
  const sourceWidth = Number(image.naturalWidth || image.width);
  const sourceHeight = Number(image.naturalHeight || image.height);
  if (!sourceWidth || !sourceHeight || sourceWidth < 160 || sourceHeight < 160) {
    throw new Error("That photo is too small. Take a clearer photo of the whole score table.");
  }

  let scale = Math.min(1, PAPER_GAME_PHOTO_MAX_DIMENSION / Math.max(sourceWidth, sourceHeight));
  const qualityLevels = [0.9, 0.82, 0.74, 0.66];

  for (const quality of qualityLevels) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(sourceWidth * scale));
    canvas.height = Math.max(1, Math.round(sourceHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Photo preparation is unavailable in this browser.");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await canvasToPaperGamePhotoBlob(canvas, quality);
    if (blob.size <= PAPER_GAME_PHOTO_MAX_UPLOAD_BYTES) return blob;
    scale *= 0.86;
  }

  throw new Error("The prepared photo is still too large. Crop it to the score table and try again.");
}

async function requestPaperGamePhotoScan(photoBlob, signal) {
  const body = new FormData();
  body.append("photo", photoBlob, "rook-paper-score.jpg");
  const response = await fetch(getPaperGamePhotoUrl(), {
    method: "POST",
    headers: { Accept: "application/json", "X-Rook-AI": "ember-v1" },
    body,
    signal,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "The score sheet could not be read. Try a clearer photo.");
  }
  return normalizePaperGamePhotoResult(payload.scan);
}

function applyPaperGamePhotoResult(result) {
  const normalized = normalizePaperGamePhotoResult(result);
  const usScoreInput = document.getElementById("resumeUsScore");
  const demScoreInput = document.getElementById("resumeDemScore");
  if (!usScoreInput || !demScoreInput) {
    throw new Error("The Resume Paper Game score fields are unavailable.");
  }

  clearPaperGameReview();
  const rows = (normalized.reviewRows || normalized.rows).slice();
  if (isPaperStartLine(rows[0])) rows.shift();
  usScoreInput.value = String(normalized.usScore);
  demScoreInput.value = String(normalized.demScore);
  usScoreInput.dispatchEvent(new Event("input", { bubbles: true }));
  demScoreInput.dispatchEvent(new Event("input", { bubbles: true }));

  if (rows.length) {
    pendingPaperGameHistory = { usScore: normalized.usScore, demScore: normalized.demScore, warning: normalized.warning, rows };
    renderPaperGameReview(rows);
    handleResumeScoreEdited();
  } else {
    setPaperGamePhotoStatus(`Us ${normalized.usScore}, Dem ${normalized.demScore}. Only the current scores will be used. Check the bottom row or try a closer photo for round history.`);
  }
  return normalized;
}

// Render only normalized numbers. The last totals stay tied to the photo so
// changing the current scores below still opts out of the entire history.
function renderPaperGameReview(rows) {
  const review = document.getElementById("resumePaperReview");
  const body = document.getElementById("resumePaperRows");
  if (!review || !body) return;
  body.innerHTML = rows.map((row, i) => {
    const cells = ["us", "bid", "dem"].map(field => {
      const value = row[field];
      if (field !== "bid" && i === rows.length - 1) return `<td>${value}</td>`;
      return `<td><input data-field="${field}" aria-label="Round ${i + 1} ${field}" aria-invalid="${value === null}" value="${value ?? ""}" placeholder="?" ${field === "bid" ? 'inputmode="numeric"' : ""}></td>`;
    });
    return `<tr><th scope="row">${i + 1}</th>${cells.join("")}<td><select data-field="biddingTeam" aria-label="Round ${i + 1} bidder"><option value="">Auto</option><option value="us">Us</option><option value="dem">Dem</option></select></td></tr>`;
  }).join("");
  review.open = true;
  review.classList.remove("hidden");
}

function editPaperGameCell(input) {
  const field = input.dataset.field;
  const row = pendingPaperGameHistory?.rows[input.closest("tr").sectionRowIndex];
  if (!row) return;
  if (field === "biddingTeam") {
    row.biddingTeam = input.value;
  } else {
    if (field === "bid") Object.assign(row, parsePaperBid(input.value));
    else row[field] = parsePaperScore(input.value);
    input.setAttribute("aria-invalid", String(row[field] === null));
  }
  handleResumeScoreEdited();
}

function handleResumeScoreEdited() {
  const history = pendingPaperGameHistory;
  if (!history) return;
  const { rows, usScore, demScore, warning } = history;
  const rounds = buildPaperGameRoundsFromRows(rows);
  const complete = rounds?.length === rows.length;
  document.querySelectorAll("#resumePaperRows select").forEach((select, i) => {
    select.value = rows[i].biddingTeam || (complete ? rounds[i].biddingTeam : "");
  });
  if (parsePaperScore(document.getElementById("resumeUsScore")?.value) !== usScore
      || parsePaperScore(document.getElementById("resumeDemScore")?.value) !== demScore) {
    setPaperGamePhotoStatus("The scores no longer match the photo. Round history will not be imported.");
  } else if (!complete) {
    setPaperGamePhotoStatus(`Us ${usScore}, Dem ${demScore}. Fill the highlighted cells to import the rounds, or start with just the current scores.`);
  } else {
    setPaperGamePhotoStatus(`Us ${usScore}, Dem ${demScore}. ${rows.length} round${rows.length === 1 ? "" : "s"} of history will be imported. ${warning}`.trim(), "success");
  }
}

async function handlePaperGamePhotoSelected(input) {
  const file = input?.files?.[0];
  if (input) input.value = "";
  if (!file) return false;
  if (!isExperimentalFeaturesEnabled()) {
    setPaperGamePhotoStatus("Turn on Experimental Features in Settings to use photo import.", "error");
    return false;
  }

  cancelPaperGamePhotoScan();
  const controller = new AbortController();
  activePaperGamePhotoController = controller;
  setPaperGamePhotoBusy(true);
  setPaperGamePhotoStatus("Preparing and reading the score sheet…");
  // A reader that never answers must not leave the button stuck on "Reading…".
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PAPER_GAME_PHOTO_TIMEOUT_MS);

  try {
    const preparedPhoto = await preparePaperGamePhoto(file);
    if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
    const result = await requestPaperGamePhotoScan(preparedPhoto, controller.signal);
    if (activePaperGamePhotoController !== controller) return false;
    applyPaperGamePhotoResult(result);
    return true;
  } catch (error) {
    if (activePaperGamePhotoController === controller && (error?.name !== "AbortError" || timedOut)) {
      setPaperGamePhotoStatus(
        timedOut
          ? "Reading the score sheet took too long. Check your connection and try again."
          : describeRequestFailure(error, "The score sheet could not be read. Try a clearer photo."),
        "error",
      );
    }
    return false;
  } finally {
    clearTimeout(timeoutId);
    if (activePaperGamePhotoController === controller) {
      activePaperGamePhotoController = null;
      setPaperGamePhotoBusy(false);
    }
  }
}

function cancelPaperGamePhotoScan() {
  clearPaperGameReview();
  if (activePaperGamePhotoController) {
    activePaperGamePhotoController.abort();
    activePaperGamePhotoController = null;
  }
  setPaperGamePhotoBusy(false);
}

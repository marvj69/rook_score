import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { normalizeTrainingSnapshot } from "./rook-training-normalizer.mjs";

const DEFAULT_PROJECT_ID = "rookscore-dadfd";
const DEFAULT_OUTPUT_DIRECTORY = "Logistic Regression Model/generated";

function parseArgs(argv) {
  const options = {
    projectId: DEFAULT_PROJECT_ID,
    outputDirectory: DEFAULT_OUTPUT_DIRECTORY,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--project") options.projectId = argv[++index];
    else if (arg === "--output-dir") options.outputDirectory = argv[++index];
    else if (arg === "--help") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`Usage: node scripts/export-live-rook-training-data.mjs [options]

Options:
  --project <id>       Firebase project ID (default: ${DEFAULT_PROJECT_ID})
  --output-dir <path>  Private generated output directory
  --help               Show this help

This command performs a read-only Firestore runQuery. It does not update or
delete Firebase documents and never writes raw user IDs or player names.`);
}

function decodeFirestoreValue(value) {
  if (!value || typeof value !== "object") return null;
  if ("nullValue" in value) return null;
  if ("stringValue" in value) return value.stringValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("timestampValue" in value) return value.timestampValue;
  if ("arrayValue" in value) return (value.arrayValue.values || []).map(decodeFirestoreValue);
  if ("mapValue" in value) return decodeFirestoreFields(value.mapValue.fields || {});
  return null;
}

function decodeFirestoreFields(fields) {
  return Object.fromEntries(
    Object.entries(fields || {}).map(([key, value]) => [key, decodeFirestoreValue(value)]),
  );
}

// The app uploads finished games gzipped in "savedGamesPacked"
// (["gzip-json-v1;<delete marker>", "<base64>", ...], see js/firebase-init.js).
// Older app versions write the plain "savedGames" list; a document can hold both.
function gameTime(game) {
  return Math.max(0, ...[game.timestamp, game.frozenAt, game.timerLastActivityAt, game.timerLastSavedAt, game.startTime, game.restoredAt]
    .map(value => typeof value === "number" ? value : Date.parse(value || ""))
    .filter(Number.isFinite));
}

function readSavedGames(data) {
  const pieces = data.savedGamesPacked;
  let packed = [];
  if (pieces != null) {
    if (!Array.isArray(pieces) || pieces.length < 2 || !pieces.every(piece => typeof piece === "string")
        || !/^gzip-json-v1;[^;]*$/.test(pieces[0])) throw new Error("Unreadable saved-game pack");
    // Above the app's 15 MiB backup limit, while bounding memory per input.
    const decoded = gunzipSync(Buffer.from(pieces.slice(1).join(""), "base64"), { maxOutputLength: 32 * 1024 * 1024 });
    packed = JSON.parse(decoded.toString("utf8"));
    if (!Array.isArray(packed)) throw new Error("Invalid saved-game list");
    const packedReset = Date.parse(pieces[0].split(";")[1]) || 0;
    const reset = Date.parse(data.gameDataResetAt) || 0;
    if (packedReset < reset) packed = packed.filter(game => game && gameTime(game) > reset);
  }
  const removals = new Map();
  for (const entry of Array.isArray(data.removedGames) ? data.removedGames : []) {
    if (entry?.list === "savedGames" && typeof entry.key === "string" && Number.isFinite(entry.at)) {
      removals.set(entry.key, Math.max(removals.get(entry.key) || 0, entry.at));
    }
  }
  const games = new Map();
  for (const game of [...packed, ...(Array.isArray(data.savedGames) ? data.savedGames : [])]) {
    if (!game || typeof game !== "object" || Array.isArray(game)) continue;
    const key = game.id || game.timestamp || JSON.stringify(game);
    const removedAt = removals.get(String(key));
    if (removedAt !== undefined && gameTime(game) <= removedAt) continue;
    if (!games.has(key) || gameTime(game) > gameTime(games.get(key))) games.set(key, game);
  }
  return [...games.values()];
}

function collectTrainingSources(rows) {
  const sources = [];
  let unreadableLibraries = 0;
  for (const { document } of rows) {
    if (!document) continue;
    try {
      const games = readSavedGames(decodeFirestoreFields(document.fields || {}));
      sources.push({ sourceKey: sourceKey(document.name), games });
    } catch {
      unreadableLibraries += 1;
    }
  }
  return { sources, unreadableLibraries };
}

function sourceKey(documentName) {
  return `source_${createHash("sha256").update(documentName).digest("hex").slice(0, 20)}`;
}

function loadFirebaseAuthModule() {
  const require = createRequire(import.meta.url);
  const candidates = [
    process.env.FIREBASE_TOOLS_AUTH_MODULE,
    path.join(os.homedir(), ".npm-global/lib/node_modules/firebase-tools/lib/auth.js"),
  ].filter(Boolean);

  try {
    candidates.push(require.resolve("firebase-tools/lib/auth.js"));
  } catch {}

  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {}
  }
  throw new Error(
    "Firebase CLI authentication was not found. Install firebase-tools and sign in with firebase login.",
  );
}

async function getFirebaseAccessToken() {
  const auth = loadFirebaseAuthModule();
  const account = auth.getGlobalDefaultAccount();
  if (!account?.tokens?.refresh_token) {
    throw new Error("No Firebase CLI session is available. Run firebase login --reauth.");
  }
  const token = await auth.getAccessToken(account.tokens.refresh_token, []);
  if (!token?.access_token) throw new Error("Firebase CLI did not return an access token.");
  return token.access_token;
}

async function queryRookData(projectId) {
  const accessToken = await getFirebaseAccessToken();
  const endpoint = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`
    + "/databases/(default)/documents:runQuery";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: "rookData" }],
      },
    }),
  });
  if (!response.ok) throw new Error(`Firestore read-only query failed (${response.status}).`);

  const rows = await response.json();
  return collectTrainingSources(rows);
}

async function writePrivateJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(filePath, 0o600);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const outputDirectory = path.resolve(repoRoot, options.outputDirectory);
  const { sources: sourceDocuments, unreadableLibraries } = await queryRookData(options.projectId);
  if (unreadableLibraries && !sourceDocuments.length) throw new Error("No readable game libraries were available for export.");
  const { dataset, audit } = normalizeTrainingSnapshot(sourceDocuments, {
    projectId: options.projectId,
  });

  audit.unreadableLibraries = unreadableLibraries;
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  await chmod(outputDirectory, 0o700);
  const datasetPath = path.join(outputDirectory, "games_normalized_v2.json");
  const auditPath = path.join(outputDirectory, "normalization_audit_v2.json");
  await writePrivateJson(datasetPath, dataset);
  await writePrivateJson(auditPath, audit);

  console.log(JSON.stringify({
    firebaseOperation: "read-only runQuery",
    firebaseMutated: false,
    unreadableLibraries,
    datasetPath,
    auditPath,
    rawStoredGameCopies: audit.rawStoredGameCopies,
    botGameCopiesExcluded: audit.botGameCopiesExcluded,
    substitutionGameCopiesExcluded: audit.substitutionGameCopiesExcluded,
    normalizedLogicalGames: audit.normalizedLogicalGames,
    quarantinedLogicalGames: audit.quarantinedLogicalGames,
    nonTerminalTrainingObservations: audit.nonTerminalTrainingObservations,
    identityCoveragePct: audit.identity.completeIdentityCoveragePct,
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

export const __test = {
  readSavedGames,
  collectTrainingSources,
  decodeFirestoreValue,
  decodeFirestoreFields,
  sourceKey,
};

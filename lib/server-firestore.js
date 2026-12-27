"use strict";

// The server's own way into Firestore: a service account from the environment,
// past the security rules that bind the app. The online tables
// (api/friend-room.js) and the shared usage limits (lib/shared-limits.js) use it.

const NOT_CONFIGURED = "SERVER_FIRESTORE_NOT_CONFIGURED";
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
// The message says what is missing, never what was in a variable.
const notConfigured = reason => Object.assign(new Error(reason), { code: NOT_CONFIGURED });

function parseCredentials(value) {
  let text = String(value).trim();
  // A key pasted as base64 is as good as one pasted as JSON.
  if (text && text[0] !== "{") text = Buffer.from(text, "base64").toString("utf8").trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw notConfigured("FRIEND_ROOM_CREDENTIALS is not valid JSON (expected a service-account key file, as JSON or base64)");
  }
  if (!isRecord(parsed) || typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") {
    throw notConfigured("FRIEND_ROOM_CREDENTIALS has no client_email and private_key (expected a service-account key file)");
  }
  // Some dashboards store the key's line breaks as the two characters \ and n.
  return { ...parsed, private_key: parsed.private_key.replace(/\\n/g, "\n") };
}

let configured = null;
/* Without credentials the Google library does not give up: it goes looking for
   some for minutes while the request hangs. So the absence is checked here and
   answered at once. */
function serverFirestore() {
  const env = process.env;
  const raw = env.FRIEND_ROOM_CREDENTIALS || "";
  const keyFile = env.GOOGLE_APPLICATION_CREDENTIALS || "";
  const emulator = env.FIRESTORE_EMULATOR_HOST || "";
  const project = env.FIREBASE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT || "";
  if (!raw && !keyFile && !emulator) {
    throw notConfigured("set FRIEND_ROOM_CREDENTIALS (a service-account key) or GOOGLE_APPLICATION_CREDENTIALS, or FIRESTORE_EMULATOR_HOST for local work");
  }
  const signature = JSON.stringify([raw, keyFile, emulator, project]);
  if (configured && configured.signature === signature) return configured.db;

  const settings = {};
  if (raw) settings.credentials = parseCredentials(raw);
  const projectId = project || (settings.credentials && settings.credentials.project_id) || "";
  if (projectId) settings.projectId = projectId;
  // A key file names its own project; nothing else does.
  else if (!keyFile) throw notConfigured("no project id: set FIREBASE_PROJECT_ID");

  // Loaded only now, so a server without credentials never pays for the library.
  const { Firestore } = require("@google-cloud/firestore");
  configured = { signature, db: new Firestore(settings) };
  return configured.db;
}

module.exports = { NOT_CONFIGURED, serverFirestore };

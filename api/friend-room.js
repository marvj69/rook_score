"use strict";

// POST /api/friend-room: the door to the online tables of "Play with friends".
// Everything about the game is decided in lib/friend-rooms.js. This file is the
// HTTP around it: who may call, how often, how big, and where the rooms are kept.
const { createHash } = require("node:crypto");
const {
  assertBrowserOrigin,
  createHttpError,
  createRateLimiter,
  getHeader,
  setCorsHeaders,
} = require("../lib/api-guards.js");
const Rooms = require("../lib/friend-rooms.js");

// Unioned with the app's own origins by api-guards, so production works with this unset.
const ALLOWED_ORIGIN_ENV_NAMES = ["FRIEND_ROOM_ALLOWED_ORIGINS"];
// The largest honest request (creating a table with four names) is a few hundred bytes.
const MAX_BODY_BYTES = 8 * 1024;
const BODY_READ_TIMEOUT_MS = 10000;
/* All of these count per network address and per server instance. A whole
   table is often behind one address (four phones on one Wi-Fi, or one mobile
   carrier's gateway), and each phone asks again after every change: five
   requests a move. Measured with four phones on one address: about 630 a
   minute at its busiest for four people playing a card a second, and 900
   when every move is made the instant it can be. The general allowance
   covers that with room to spare, and two brisk tables in one house. Setting
   tables up is rare and is kept rare. Asking for tables that do not exist is
   what guessing codes looks like. */
const DEFAULT_LIMITS = Object.freeze({
  general: Object.freeze({ windowMs: 60 * 1000, max: 1200 }),
  create: Object.freeze({ windowMs: 10 * 60 * 1000, max: 20 }),
  miss: Object.freeze({ windowMs: 10 * 60 * 1000, max: 100 }),
});
const TOO_MANY = "Too many requests. Please try again in a moment.";

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const badRequest = message => createHttpError(400, message, "BAD_REQUEST");
const tooLarge = () => badRequest("That request is too large.");

function addressKey(request) {
  const forwardedFor = getHeader(request, "x-forwarded-for").split(",")[0].trim();
  return createHash("sha256").update(forwardedFor || getHeader(request, "x-real-ip") || "unknown").digest("hex");
}

/* Counts answers of "no such table" per address. Unlike the other limiters it
   is charged after the answer is known, and checked before the next lookup. */
function createMissLimiter({ windowMs, max }) {
  const buckets = new Map();
  const live = (key, now) => {
    const bucket = buckets.get(key);
    return bucket && now - bucket.startedAt < windowMs ? bucket : null;
  };
  return {
    check(request, response, now = Date.now()) {
      const bucket = live(addressKey(request), now);
      if (!bucket || bucket.count < max) return;
      response.setHeader("Retry-After", String(Math.max(1, Math.ceil((windowMs - (now - bucket.startedAt)) / 1000))));
      throw createHttpError(429, TOO_MANY, "RATE_LIMITED");
    },
    note(request, now = Date.now()) {
      for (const [key, bucket] of buckets) {
        if (now - bucket.startedAt >= windowMs) buckets.delete(key);
      }
      const key = addressKey(request);
      const bucket = live(key, now) || { startedAt: now, count: 0 };
      bucket.count += 1;
      buckets.set(key, bucket);
    },
    reset: () => buckets.clear(),
  };
}

/* ---------- the body ---------- */

function readStream(request) {
  // Nothing to read: no stream at all, or one a framework has already emptied.
  if (typeof request.on !== "function" || request.complete === true || request.readableEnded === true) {
    return Promise.resolve(Buffer.alloc(0));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => settle(reject, badRequest("The request did not arrive in time.")), BODY_READ_TIMEOUT_MS);
    request.on("data", chunk => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_BODY_BYTES) {
        settle(reject, tooLarge());
        if (typeof request.destroy === "function") request.destroy();
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => settle(resolve, Buffer.concat(chunks)));
    request.on("error", () => settle(reject, badRequest("The request did not arrive whole.")));
  });
}

/* The page posts JSON as text/plain, which a browser sends to another origin
   without asking first (no preflight), so the body usually arrives as a
   string. A platform may also have parsed it already, or left it on the
   stream. Size is checked before any parsing wherever the bytes are in hand. */
async function readBody(request) {
  if (Number(getHeader(request, "content-length")) > MAX_BODY_BYTES) throw tooLarge();
  let raw;
  try {
    raw = request.body;
  } catch {
    // Vercel parses application/json on first touch and throws when it is not JSON.
    throw badRequest("That request is not valid JSON.");
  }
  if (raw === undefined || raw === null) raw = await readStream(request);

  let text = null;
  if (Buffer.isBuffer(raw)) {
    if (raw.length > MAX_BODY_BYTES) throw tooLarge();
    text = raw.toString("utf8");
  } else if (typeof raw === "string") {
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw tooLarge();
    text = raw;
  }

  let body = raw;
  if (text !== null) {
    try {
      body = JSON.parse(text);
    } catch {
      throw badRequest("That request is not valid JSON.");
    }
  } else if (isRecord(raw)) {
    let size;
    try {
      size = Buffer.byteLength(JSON.stringify(raw));
    } catch {
      throw badRequest("That request is not valid JSON.");
    }
    if (size > MAX_BODY_BYTES) throw tooLarge();
  }
  if (!isRecord(body)) throw badRequest("That request does not make sense.");
  return body;
}

/* ---------- where the rooms are kept ---------- */

const loggedReasons = new Set();
function notConfigured(reason) {
  // Said once per instance: four phones asking every few seconds would bury the log.
  if (!loggedReasons.has(reason)) {
    loggedReasons.add(reason);
    console.error("friend-room: not configured:", reason);
  }
  return createHttpError(503, Rooms.MESSAGES.NOT_CONFIGURED, "NOT_CONFIGURED");
}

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
/* Firestore, from the environment. Without credentials the Google library
   does not give up: it goes looking for some for minutes while the request
   hangs. So the absence is checked here and answered at once. */
function configuredStore() {
  const env = process.env;
  const raw = env.FRIEND_ROOM_CREDENTIALS || "";
  const keyFile = env.GOOGLE_APPLICATION_CREDENTIALS || "";
  const emulator = env.FIRESTORE_EMULATOR_HOST || "";
  const project = env.FIREBASE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT || "";
  if (!raw && !keyFile && !emulator) {
    throw notConfigured("set FRIEND_ROOM_CREDENTIALS (a service-account key) or GOOGLE_APPLICATION_CREDENTIALS, or FIRESTORE_EMULATOR_HOST for local work");
  }
  const signature = JSON.stringify([raw, keyFile, emulator, project]);
  if (configured && configured.signature === signature) return configured.store;

  const settings = {};
  if (raw) settings.credentials = parseCredentials(raw);
  const projectId = project || (settings.credentials && settings.credentials.project_id) || "";
  if (projectId) settings.projectId = projectId;
  // A key file names its own project; nothing else does.
  else if (!keyFile) throw notConfigured("no project id: set FIREBASE_PROJECT_ID");

  // Loaded only now, so a server without credentials never pays for the library.
  const { Firestore } = require("@google-cloud/firestore");
  configured = { signature, store: Rooms.firestoreStore(new Firestore(settings)) };
  return configured.store;
}

/* ---------- the handler ---------- */

function send(response, status, body) {
  if (typeof response.status === "function" && typeof response.json === "function") {
    return response.status(status).json(body);
  }
  // A plain Node server (local development) has no helpers.
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  return response.end(JSON.stringify(body));
}

function sendEmpty(response, status) {
  if (typeof response.status === "function") return response.status(status).end();
  response.statusCode = status;
  return response.end();
}

/* `store` (or `getStore`, asked on every request) says where rooms are kept.
   The rest is passed on to the referee: now, rng, aiRng and friends. `limits`
   overrides the rate limits. */
function createHandler(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const general = createRateLimiter({ ...limits.general, message: TOO_MANY });
  const creates = createRateLimiter({ ...limits.create, message: "Too many tables were set up from here. Please try again later." });
  const misses = createMissLimiter(limits.miss);
  const getStore = typeof options.getStore === "function" ? options.getStore : () => options.store;

  let service = null;
  let serviceStore = null;
  function serviceFor(store) {
    if (!service || store !== serviceStore) {
      service = Rooms.createService({ ...options, store });
      serviceStore = store;
    }
    return service;
  }

  async function handler(request, response) {
    setCorsHeaders(request, response, { methods: "POST, OPTIONS", envNames: ALLOWED_ORIGIN_ENV_NAMES });
    // Without this a browser asks permission again every few seconds, doubling the calls.
    response.setHeader("Access-Control-Max-Age", "86400");
    response.setHeader("Access-Control-Expose-Headers", "Retry-After");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");

    /* A phone that has gone away should not keep a waiting request open.
       Node's own "close" on the REQUEST is no use for this: since Node 16 it
       fires as soon as the body has been read. The response closing before
       it was written, or the request failing (how Vercel reports a cancelled
       call), is the real thing. The listeners stay for the life of the
       request so a late "error" is never left unhandled. */
    const gone = new AbortController();
    const hangUp = () => gone.abort();
    if (typeof request.on === "function") {
      request.on("aborted", hangUp);
      request.on("error", hangUp);
    }
    if (typeof response.on === "function") response.on("close", hangUp);

    const method = String(request.method || "GET").toUpperCase();
    if (method === "OPTIONS") return sendEmpty(response, 204);

    let answer;
    try {
      if (method !== "POST") {
        response.setHeader("Allow", "POST, OPTIONS");
        throw createHttpError(405, "Method not allowed.", "METHOD_NOT_ALLOWED");
      }
      assertBrowserOrigin(request, ALLOWED_ORIGIN_ENV_NAMES, "This site is not allowed to use online tables.");
      general.enforce(request, response);
      const body = await readBody(request);
      misses.check(request, response);
      if (body.op === "create") creates.enforce(request, response);

      answer = await serviceFor(getStore()).handle(body, { signal: gone.signal });
      if (answer.status === 404) misses.note(request);
    } catch (err) {
      const status = Number(err && err.statusCode);
      if (status >= 400 && status < 600 && typeof err.code === "string") {
        answer = { status, body: Rooms.errorBody(err.code, err.message) };
      } else {
        console.error("friend-room: request failed:", (err && (err.stack || err.message)) || err);
        answer = { status: Rooms.STATUS.UNAVAILABLE, body: Rooms.errorBody("UNAVAILABLE") };
      }
    }
    try {
      return send(response, answer.status, answer.body);
    } catch (err) {
      // Nobody is left to tell, and an instance must not fall over for it.
      console.error("friend-room: could not send the answer:", (err && err.message) || err);
      return undefined;
    }
  }

  handler.resetRateLimits = () => {
    general.reset();
    creates.reset();
    misses.reset();
  };
  return handler;
}

const handler = createHandler({ getStore: configuredStore });

module.exports = handler;
module.exports.createHandler = createHandler;
module.exports.configuredStore = configuredStore;
module.exports.DEFAULT_LIMITS = DEFAULT_LIMITS;
module.exports.MAX_BODY_BYTES = MAX_BODY_BYTES;
module.exports.resetRateLimitsForTests = () => {
  handler.resetRateLimits();
  loggedReasons.clear();
};

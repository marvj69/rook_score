"use strict";

// Usage limits that hold across every server instance. createRateLimiter in
// lib/api-guards.js counts in one instance's memory, so a busy (or hostile)
// caller got a fresh allowance from each new instance. These counts are kept in
// Firestore, one document per endpoint (apiUsage/{name}), and they add a daily
// ceiling: the Origin check can be forged by a script, so what an endpoint can
// cost in a day has to be bounded whoever is asking.
//
// The document only holds the current window and the current day, so it stays
// small and nothing has to be cleaned up. Addresses are stored as keyed hashes,
// which cannot be turned back into addresses without the server's own key.
const { createHmac } = require("node:crypto");
const { createHttpError, getHeader } = require("./api-guards.js");
const { NOT_CONFIGURED, serverFirestore } = require("./server-firestore.js");

const COLLECTION = "apiUsage";
const DAY_MS = 24 * 60 * 60 * 1000;
const STORE_TIMEOUT_MS = 1500;
const MAX_ATTEMPTS = 8;
// Another instance wrote first: not found, already exists, failed precondition, aborted.
const COLLISIONS = new Set([5, 6, 9, 10]);
// While the counts cannot be reached, each instance serves this many requests
// per window in all, so an outage neither stops honest players nor lifts the limit.
const UNCHECKED_ALLOWANCE = 20;

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const dayOf = time => new Date(time).toISOString().slice(0, 10);
const wholeNumber = value => (Number.isInteger(value) && value > 0 ? value : 0);

// Decides one request. { next } is the document to store; { refused, until }
// means no: "address" for this caller only, "everyone" for the daily ceiling.
function spend(stored, address, now, { windowMs, max, dailyMaxEach, dailyMax }) {
  // Requests are written in a different order than they arrive, and no two servers
  // keep exactly the same time, so what is stored may be a little ahead of `now`.
  // That is still the current window and day: starting over would lift the limit.
  const today = dayOf(now);
  const sameDay = isRecord(stored) && (stored.day === today || stored.day === dayOf(now + DAY_MS));
  const day = sameDay ? stored.day : today;
  const total = sameDay ? wholeNumber(stored.total) : 0;
  const daily = sameDay && isRecord(stored.daily) ? stored.daily : {};
  const start = isRecord(stored) ? stored.windowStart : null;
  const sameWindow = Number.isFinite(start) && Math.abs(now - start) < windowMs;
  const windowStart = sameWindow ? start : now;
  const recent = sameWindow && isRecord(stored.recent) ? stored.recent : {};

  const tomorrow = Date.parse(`${day}T00:00:00.000Z`) + DAY_MS;
  if (total >= dailyMax) return { refused: "everyone", until: tomorrow };
  if (wholeNumber(daily[address]) >= dailyMaxEach) return { refused: "address", until: tomorrow };
  if (wholeNumber(recent[address]) >= max) return { refused: "address", until: windowStart + windowMs };
  return {
    next: {
      day,
      total: total + 1,
      daily: { ...daily, [address]: wholeNumber(daily[address]) + 1 },
      windowStart,
      recent: { ...recent, [address]: wholeNumber(recent[address]) + 1 },
    },
  };
}

function withTimeout(work, ms) {
  let timer = null;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  work.catch(() => undefined); // A late failure has nobody left to tell.
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/* name: the document. limits: { windowMs, max, dailyMaxEach, dailyMax }.
   dailyMaxEnv: an environment variable that replaces dailyMax. message and
   dailyMessage are shown to the player. The rest is for tests. */
function createSharedLimiter({
  name, limits, dailyMaxEnv, message, dailyMessage, requireSharedInProduction = false,
  getDatabase = serverFirestore, now = Date.now, timeoutMs = STORE_TIMEOUT_MS, logError = console.error,
}) {
  const EVERYONE = "*";
  // Refusals already known here, so a flood costs no further reads.
  const refusals = new Map();
  let unchecked = { startedAt: 0, count: 0 };
  let warmed = null;
  let saidNotConfigured = false;

  function currentLimits() {
    const configured = wholeNumber(Number(dailyMaxEnv ? process.env[dailyMaxEnv] : 0));
    return configured ? { ...limits, dailyMax: configured } : limits;
  }

  function addressOf(request) {
    const forwardedFor = getHeader(request, "x-forwarded-for").split(",")[0].trim();
    const secret = process.env.FRIEND_ROOM_CREDENTIALS || process.env.GOOGLE_APPLICATION_CREDENTIALS || "local";
    return createHmac("sha256", secret)
      .update(forwardedFor || getHeader(request, "x-real-ip") || "unknown")
      .digest("base64url")
      .slice(0, 16);
  }

  function refuse(response, { refused, until }, at) {
    response.setHeader("Retry-After", String(Math.max(1, Math.ceil((until - at) / 1000))));
    throw createHttpError(429, refused === "everyone" ? dailyMessage : message, "RATE_LIMITED");
  }

  function knownRefusal(address, at) {
    for (const [key, refusal] of refusals) {
      if (refusal.until <= at) refusals.delete(key);
    }
    return refusals.get(EVERYONE) || refusals.get(address);
  }

  function database() {
    try {
      return getDatabase();
    } catch (error) {
      if (error?.code !== NOT_CONFIGURED) throw error;
      if (requireSharedInProduction && process.env.VERCEL_ENV === "production") throw error;
      // Local work and previews: the per-instance limiter still applies.
      if (!saidNotConfigured) {
        saidNotConfigured = true;
        console.warn(`${name}: usage is limited per server instance only (${error.message}).`);
      }
      return null;
    }
  }

  /* Read, decide, then write on the condition that nobody wrote in between; if
     somebody did, decide again on what they left (as lib/friend-rooms.js does). */
  async function count(db, address, at) {
    const ref = db.collection(COLLECTION).doc(name);
    for (let attempt = 1; ; attempt += 1) {
      const snapshot = await ref.get();
      const decision = spend(snapshot.exists ? snapshot.data() : null, address, at, currentLimits());
      if (!decision.next) return decision;
      try {
        // update() replaces each named field whole, so last window's addresses go with it.
        if (snapshot.exists) await ref.update(decision.next, { lastUpdateTime: snapshot.updateTime });
        else await ref.create(decision.next);
        return decision;
      } catch (error) {
        if (!COLLISIONS.has(error?.code) || attempt >= MAX_ATTEMPTS) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.random() * 15 * attempt));
      }
    }
  }

  function spendUnchecked(at) {
    if (at - unchecked.startedAt >= limits.windowMs) unchecked = { startedAt: at, count: 0 };
    unchecked.count += 1;
    if (unchecked.count > UNCHECKED_ALLOWANCE) {
      throw createHttpError(503, "This is temporarily unavailable. Please try again later.", "UNAVAILABLE");
    }
  }

  return {
    // Counts one request, or throws a 429. Call it once the request is known to
    // be a real one, so junk cannot use up everybody's day.
    async spend(request, response) {
      const at = now();
      const address = addressOf(request);
      const known = knownRefusal(address, at);
      if (known) refuse(response, known, at);
      let decision;
      try {
        const db = database();
        if (!db) return;
        decision = await withTimeout(count(db, address, at), timeoutMs);
      } catch (error) {
        logError(`${name}: the shared usage count could not be reached:`, String(error?.message || error).slice(0, 200));
        if (requireSharedInProduction && process.env.VERCEL_ENV === "production") {
          throw createHttpError(503, "Usage limits are unavailable. Try again later.", "UNAVAILABLE");
        }
        spendUnchecked(at);
        return;
      }
      if (!decision.refused) return;
      refusals.set(decision.refused === "everyone" ? EVERYONE : address, decision);
      refuse(response, decision, at);
    },
    // Opens the connection ahead of the request that needs it. Once per instance.
    warm() {
      warmed = warmed || (async () => {
        const db = database();
        if (db) await withTimeout(db.collection(COLLECTION).doc(name).get(), timeoutMs);
      })().catch(() => undefined);
      return warmed;
    },
    reset() {
      refusals.clear();
      unchecked = { startedAt: 0, count: 0 };
      warmed = null;
      saidNotConfigured = false;
    },
  };
}

module.exports = { COLLECTION, UNCHECKED_ALLOWANCE, createSharedLimiter, spend };

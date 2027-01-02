"use strict";

// Shared by the photo endpoint and the browser. A dash has different meanings
// in the outer columns (a negative total) and the middle column (who bid).
function paperCellText(value) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim().replace(/[‐‑‒–—−﹣－]/g, "-")
    : "";
}

function parsePaperScore(value) {
  const text = paperCellText(value).replace(/^([+-])\s+/, "$1");
  if (!/^[+-]?\d+$/.test(text)) return null;
  const score = Number(text);
  return Math.abs(score) <= 1000 && score % 5 === 0 ? score : null;
}

function parsePaperBid(value, team) {
  const match = paperCellText(value).match(/^(-|←)?\s*(\d+)\s*(-|→)?$/);
  if (!match || (match[1] && match[3])) return { bid: null };
  const bid = Number(match[2]);
  if (bid < 20 || (bid > 180 && bid !== 360) || bid % 5 !== 0) return { bid: null };
  // A numeric -125 can be the model's rendering of either "-125" or "125-".
  // Only a literal marker preserves which side it was on.
  if (typeof value === "string" && (match[1] || match[3])) team = match[1] ? "us" : "dem";
  return team === "us" || team === "dem" ? { bid, biddingTeam: team } : { bid };
}

function normalizePaperRow(row) {
  return { us: parsePaperScore(row?.us), ...parsePaperBid(row?.bid, row?.biddingTeam), dem: parsePaperScore(row?.dem) };
}

function isPaperStartLine(row) {
  return row?.us === 0 && row.dem === 0 && !row.bid;
}

function normalizePaperSheet(candidate) {
  const usScore = parsePaperScore(candidate?.usScore);
  const demScore = parsePaperScore(candidate?.demScore);
  if (usScore === null || demScore === null) return null;
  const lastBid = parsePaperBid(candidate.bid);
  const sheet = { usScore, demScore, bid: lastBid.bid, rows: [] };
  const source = candidate.rows?.length ? candidate.rows : candidate.reviewRows;
  if (!Array.isArray(source) || !source.length || source.length > 60) return sheet;
  const rows = source.map(normalizePaperRow);
  const last = rows[rows.length - 1];
  if (last.us !== usScore || last.dem !== demScore) return sheet;
  // Some readers count an opening 0 | blank | 0 line as a row, others do not.
  const count = Number(candidate.rowCount);
  if (count > 0 && count !== rows.length && !(isPaperStartLine(rows[0]) && count === rows.length - 1)) return sheet;
  if (last.bid === null && lastBid.bid !== null) Object.assign(last, lastBid);
  sheet.bid = last.bid;
  // Never send an incomplete score to older clients as a playable hand.
  if (rows.some(row => row.us === null || row.dem === null)) sheet.reviewRows = rows;
  else sheet.rows = rows;
  return sheet;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { normalizePaperSheet };
}

// The rules of a network race, with no page and no network attached, so they
// can be tested alone (scripts/test-race.mjs). js/party.js drives them.
//
// A race is two to four players, each on their own board, all dealt from one
// seed. Every player plays an ordinary game with js/game.js; in a ranked race
// each also has a run of their own on the server and submits it to the
// leaderboard exactly like a solo game. What crosses the channel is only
// progress: pairs found, turns, score so far, and whether the game is over.
// Never the board and, in a ranked race, never the seed (each device is dealt
// its own copy by the server). The host keeps the standings, believes nothing
// it has not clamped, and sends every device the same snapshot.

import { MAX_LOG, RUN_TTL_MS, cleanDifficulty, cleanLimit, cleanPack, cleanTurn } from "./rules.js";
import { parseSeed } from "./seed.js";

export const MAX_PLAYERS = 4;

// A ranked race can be joined for this long after the host's run started.
// The server keeps the same rule (api/_lib/race.js) and has the last word.
export const RACE_FRESH_MS = 10 * 60 * 1000;
export const COUNTDOWN_MS = 3000;
// A player away this long, with their game unfinished, no longer holds the
// race open.
export const AWAY_MS = 20000;
export const NAME_MAX = 20;
export const MAX_SCORE = 1e6;

export const FINISHED = new Set(["done", "time", "quit"]);
const STATES = new Set(["joining", "playing", "done", "time", "quit"]);
const REASONS = new Set(["done", "time", "quit"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Text from another device: no control characters, at most NAME_MAX of the
// rest. Always shown as text, never as markup.
export function cleanName(value, fallback = "") {
  const text = String(value ?? "")
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX)
    .trim();
  return text || fallback;
}

export const isRaceId = (v) => typeof v === "string" && UUID.test(v);

// A whole number in a range, or `fallback` for anything else.
const int = (v, lo, hi, fallback = lo) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
// A number from another device, clamped into a range; null if it is not one.
const clamp = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : null);

/* ---- one player's standing ---- */

export const blankEntry = () => ({ state: "joining", pairs: 0, turns: 0, score: 0, ms: 0 });

// What a guest sent, as the host will believe it, or null. `total` is the
// race's pairs. Unknown fields are dropped; numbers are clamped, not trusted.
export function cleanProgress(m, total) {
  if (!m || typeof m !== "object" || m.type !== "progress") return null;
  const pairs = clamp(m.pairs, 0, total);
  const turns = clamp(m.turns, 0, MAX_LOG);
  const score = clamp(m.score, 0, MAX_SCORE);
  if (pairs === null || turns === null || score === null) return null;
  const over = m.over === true;
  let reason = null;
  let ms = 0;
  if (over) {
    if (!REASONS.has(m.reason)) return null;
    // A cleared board needs every pair; anything else is the clock or a quit.
    reason = m.reason === "done" && pairs < total ? "time" : m.reason;
    ms = clamp(m.ms, 0, RUN_TTL_MS);
    if (ms === null) return null;
  }
  return { n: int(m.n, 0, 1e6, -1), pairs, turns: Math.max(turns, pairs), score, over, reason, ms };
}

// Applies a cleaned progress to a player's entry. Pairs and turns only go up,
// and a finished game stays finished. True if anything changed.
export function applyProgress(entry, p) {
  if (FINISHED.has(entry.state)) return false;
  const before = JSON.stringify(entry);
  entry.pairs = Math.max(entry.pairs, p.pairs);
  entry.turns = Math.max(entry.turns, p.turns, entry.pairs);
  entry.score = p.score;
  if (p.over) {
    entry.state = p.reason;
    entry.ms = p.ms;
  } else {
    entry.state = "playing";
  }
  return JSON.stringify(entry) !== before;
}

// Place numbers for a list of entries: score, then pairs, then the quicker
// finish. Equal on all three share a place. Returns [{ index, rank }] best
// first.
export function rankPlayers(entries) {
  const order = entries
    .map((e, index) => ({ e, index }))
    .sort((a, b) => b.e.score - a.e.score || b.e.pairs - a.e.pairs || (a.e.ms || Infinity) - (b.e.ms || Infinity) || a.index - b.index);
  const same = (a, b) => a.score === b.score && a.pairs === b.pairs && (a.ms || 0) === (b.ms || 0);
  const out = [];
  order.forEach(({ e, index }, i) => {
    out.push({ index, rank: i > 0 && same(e, order[i - 1].e) ? out[i - 1].rank : i + 1 });
  });
  return out;
}

// Whether the race is over: every player finished, or away for too long.
// `seats`: [{ connected, awaySince }]; `entries` the same length.
export function allDone(seats, entries, now) {
  return entries.every((e, i) => {
    if (FINISHED.has(e.state)) return true;
    const s = seats[i];
    return !s.connected && s.awaySince && now - s.awaySince > AWAY_MS;
  });
}

/* ---- what the host tells guests ---- */

// A guest's check of the host's start. A ranked race names the race and no
// seed; an unranked one carries the seed. Null if it is neither.
export function cleanRaceStart(m) {
  if (!m || m.type !== "race_start" || !Number.isInteger(m.n) || m.n < 0 || m.n > 1e6) return null;
  const out = {
    n: m.n,
    ranked: m.ranked === true,
    raceId: null,
    seed: null,
    difficulty: cleanDifficulty(m.difficulty),
    pack: cleanPack(m.pack),
    turn: cleanTurn(m.turn),
    limit: cleanLimit(m.limit),
    startIn: int(m.startIn, 0, 10000, 0),
  };
  if (out.ranked) {
    if (!isRaceId(m.race_id)) return null;
    out.raceId = m.race_id;
  } else {
    const seed = parseSeed(m.seed);
    if (!seed) return null;
    out.seed = seed.text;
    out.difficulty = seed.difficulty;
    out.pack = seed.pack;
  }
  return out;
}

// The standings snapshot, checked before anything is drawn.
export function cleanRaceSnapshot(m) {
  if (!m || m.type !== "race") return null;
  if (!Array.isArray(m.players) || !m.players.length || m.players.length > MAX_PLAYERS) return null;
  const total = int(m.total, 1, 100, 0);
  if (!total) return null;
  const players = m.players.map((p, i) => {
    const state = STATES.has(p?.state) ? p.state : "joining";
    return {
      name: cleanName(p?.name, `Player ${i + 1}`),
      connected: p?.connected === true,
      state,
      pairs: clamp(p?.pairs, 0, total) ?? 0,
      turns: clamp(p?.turns, 0, MAX_LOG) ?? 0,
      score: clamp(p?.score, 0, MAX_SCORE) ?? 0,
      ms: clamp(p?.ms, 0, RUN_TTL_MS) ?? 0,
    };
  });
  return {
    n: int(m.n, 0, 1e6, 0),
    ranked: m.ranked === true,
    over: m.over === true,
    you: int(m.you, 0, players.length - 1, 0),
    total,
    players,
  };
}

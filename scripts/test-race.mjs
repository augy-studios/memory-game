#!/usr/bin/env node
// Tests for network races, with no browser and no database:
//
//   node scripts/test-race.mjs
//
// 1. api/_lib/race.js: who may join, and who keeps a seat.
// 2. js/racecore.js: what progress and snapshots from other devices are
//    believed, the standings, when a race is over.
// 3. api/run/start.js against an in-memory stand in for Supabase: solo runs
//    work before migration 002, a host opens a race, guests get runs of their
//    own on the same seed and limits, four players at most, ten minutes to
//    join; then a guest's game going through api/leaderboard/submit.js like
//    any other.

import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";

process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_KEY = "test-key";

const { planJoin, holdsSeat, RACE_FRESH_MS, RACE_MAX_PLAYERS } = await import("../main-site/api/_lib/race.js");
const core = await import("../main-site/js/racecore.js");
const { createGame, flip } = await import("../main-site/js/rules.js");
const { parseSeed } = await import("../main-site/js/seed.js");
const startRun = (await import("../main-site/api/run/start.js")).default;
const submit = (await import("../main-site/api/leaderboard/submit.js")).default;

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
};

const KEY = (c) => `${c}`.repeat(24);
const SEED = "NM-BXK4-M9TR";

/* ---- join rules ---- */

const row = (id, key, age = 0) => ({ id, client_key: key, seed: SEED, turn_limit: 5, game_limit: 8, created_at: new Date(Date.now() - age).toISOString() });

await test("planJoin: a new guest gets the host's seed and limits", () => {
  const plan = planJoin([row("a", KEY("a"))], KEY("b"), Date.now());
  assert.deepEqual(plan, { seed: SEED, turn_limit: 5, game_limit: 8 });
});

await test("planJoin: a client with a run in the race gets it back", () => {
  const rows = [row("a", KEY("a")), row("b", KEY("b"))];
  assert.equal(planJoin(rows, KEY("b"), Date.now()).existing.id, "b");
  assert.equal(planJoin(rows, KEY("a"), Date.now()).existing.id, "a", "the host too");
});

await test("planJoin: no race, race too old, race full", () => {
  assert.throws(() => planJoin([], KEY("a"), Date.now()), { status: 404, code: "no_race" });
  const old = [row("a", KEY("a"), RACE_FRESH_MS + 1000)];
  assert.throws(() => planJoin(old, KEY("b"), Date.now()), { status: 410, code: "race_over" });
  assert.equal(planJoin([row("a", KEY("a"), RACE_FRESH_MS - 5000)], KEY("b"), Date.now()).seed, SEED, "just inside the window");
  const full = ["a", "b", "c", "d"].map((c) => row(c, KEY(c)));
  assert.throws(() => planJoin(full, KEY("e"), Date.now()), { status: 409, code: "race_full" });
  assert.equal(planJoin(full, KEY("d"), Date.now()).existing.id, "d", "a full race still gives a member its own run back");
  assert.equal(RACE_MAX_PLAYERS, 4);
});

await test("holdsSeat: only the first four rows keep a seat", () => {
  const rows = ["a", "b", "c", "d", "e"].map((c) => ({ id: c }));
  assert.ok(holdsSeat(rows, "d"));
  assert.ok(!holdsSeat(rows, "e"));
  assert.ok(!holdsSeat(rows, "zzz"));
});

/* ---- what other devices may say ---- */

await test("progress: numbers are clamped, junk refused", () => {
  const good = { type: "progress", n: 3, pairs: 5, turns: 9, score: 400, over: false };
  assert.deepEqual(core.cleanProgress(good, 12), { n: 3, pairs: 5, turns: 9, score: 400, over: false, reason: null, ms: 0 });
  assert.equal(core.cleanProgress({ ...good, pairs: 99 }, 12).pairs, 12, "more pairs than the board has");
  assert.equal(core.cleanProgress({ ...good, pairs: -4 }, 12).pairs, 0);
  assert.equal(core.cleanProgress({ ...good, turns: 1 }, 12).turns, 5, "never fewer turns than pairs");
  assert.equal(core.cleanProgress({ ...good, score: 1e12 }, 12).score, core.MAX_SCORE);
  assert.equal(core.cleanProgress({ ...good, score: "9" }, 12), null);
  assert.equal(core.cleanProgress({ ...good, pairs: NaN }, 12), null);
  assert.equal(core.cleanProgress({ ...good, score: Infinity }, 12), null);
  assert.equal(core.cleanProgress({ ...good, type: "flip" }, 12), null);
  assert.equal(core.cleanProgress(null, 12), null);
  assert.equal(core.cleanProgress("progress", 12), null);
  assert.equal(core.cleanProgress({ ...good, n: "x" }, 12).n, -1);
  const extra = core.cleanProgress({ ...good, board: [1, 2], seed: "NM-AAAA-BBBB" }, 12);
  assert.ok(!("board" in extra) && !("seed" in extra), "nothing else is kept");
});

await test("progress: finishing needs a reason, and done needs every pair", () => {
  const over = { type: "progress", n: 1, pairs: 12, turns: 20, score: 900, over: true, reason: "done", ms: 61000 };
  assert.equal(core.cleanProgress(over, 12).reason, "done");
  assert.equal(core.cleanProgress({ ...over, pairs: 7 }, 12).reason, "time", "not a cleared board");
  assert.equal(core.cleanProgress({ ...over, reason: "win" }, 12), null);
  assert.equal(core.cleanProgress({ ...over, ms: "late" }, 12), null);
  assert.equal(core.cleanProgress({ ...over, ms: 1e12 }, 12).ms, 3 * 60 * 60 * 1000);
});

await test("applyProgress: pairs only go up and a finish sticks", () => {
  const e = core.blankEntry();
  assert.ok(core.applyProgress(e, { pairs: 3, turns: 4, score: 100, over: false, reason: null, ms: 0 }));
  assert.equal(e.state, "playing");
  assert.ok(!core.applyProgress(e, { pairs: 3, turns: 4, score: 100, over: false, reason: null, ms: 0 }), "no change");
  core.applyProgress(e, { pairs: 1, turns: 1, score: 100, over: false, reason: null, ms: 0 });
  assert.equal(e.pairs, 3);
  assert.equal(e.turns, 4);
  assert.ok(core.applyProgress(e, { pairs: 12, turns: 15, score: 900, over: true, reason: "done", ms: 5000 }));
  assert.equal(e.state, "done");
  assert.ok(!core.applyProgress(e, { pairs: 2, turns: 2, score: 5, over: false, reason: null, ms: 0 }));
  assert.equal(e.score, 900);
});

await test("standings: score, then pairs, then the quicker finish; ties share a place", () => {
  const e = (score, pairs, ms = 0, state = "playing") => ({ state, score, pairs, turns: pairs, ms });
  const ranks = core.rankPlayers([e(100, 3), e(500, 8), e(500, 8), e(500, 9, 4000, "done")]);
  assert.deepEqual(ranks.map((r) => r.index), [3, 1, 2, 0]);
  assert.deepEqual(ranks.map((r) => r.rank), [1, 2, 2, 4]);
  const quick = core.rankPlayers([e(500, 12, 9000, "done"), e(500, 12, 4000, "done")]);
  assert.deepEqual(quick.map((r) => r.index), [1, 0]);
});

await test("a race is over when everyone finished, or has been away too long", () => {
  const done = { ...core.blankEntry(), state: "done" };
  const live = { ...core.blankEntry(), state: "playing" };
  const here = { connected: true, awaySince: 0 };
  assert.ok(core.allDone([here, here], [done, { ...done, state: "quit" }], 1e6));
  assert.ok(!core.allDone([here, here], [done, live], 1e6));
  const gone = { connected: false, awaySince: 1000 };
  assert.ok(!core.allDone([here, gone], [done, live], 1000 + core.AWAY_MS - 1), "a drop is not the end");
  assert.ok(core.allDone([here, gone], [done, live], 1000 + core.AWAY_MS + 1));
});

await test("race_start: ranked names the race and no seed, unranked carries one", () => {
  const id = randomUUID();
  const ranked = core.cleanRaceStart({ type: "race_start", n: 2, ranked: true, race_id: id, seed: SEED, difficulty: "hard", pack: "food", turn: 5, limit: 8, startIn: 3000 });
  assert.equal(ranked.raceId, id);
  assert.equal(ranked.seed, null, "a ranked start's seed, if sent, is not used");
  assert.deepEqual([ranked.difficulty, ranked.pack, ranked.turn, ranked.limit, ranked.startIn], ["hard", "food", 5, 8, 3000]);
  assert.equal(core.cleanRaceStart({ type: "race_start", n: 2, ranked: true, race_id: "../x" }), null);
  const unranked = core.cleanRaceStart({ type: "race_start", n: 2, ranked: false, seed: SEED, difficulty: "easy", pack: "jungle", turn: 0, limit: 0, startIn: 99999 });
  assert.equal(unranked.seed, SEED);
  assert.equal(unranked.difficulty, "normal", "the seed decides the board");
  assert.equal(unranked.pack, "mixed");
  assert.equal(unranked.startIn, 0, "an absurd wait is not believed");
  assert.equal(core.cleanRaceStart({ type: "race_start", n: 2, ranked: false, seed: "nope" }), null);
  assert.equal(core.cleanRaceStart({ type: "race_start", n: -1, ranked: false, seed: SEED }), null);
  assert.equal(core.cleanRaceStart({ type: "state" }), null);
  assert.equal(core.cleanRaceStart({ type: "race_start", n: 2, ranked: false, seed: SEED, turn: 7 }).turn, 0, "an unknown turn limit is none");
});

await test("race snapshot: clamped, named safely, five players refused", () => {
  const p = (extra = {}) => ({ name: "Ann", connected: true, state: "playing", pairs: 3, turns: 5, score: 120, ms: 0, ...extra });
  const good = { type: "race", n: 1, ranked: true, over: false, you: 1, total: 12, players: [p(), p({ name: "Bo" })] };
  const s = core.cleanRaceSnapshot(good);
  assert.equal(s.players.length, 2);
  assert.equal(s.you, 1);
  assert.equal(core.cleanRaceSnapshot({ ...good, you: 9 }).you, 0);
  assert.equal(core.cleanRaceSnapshot({ ...good, players: [] }), null);
  assert.equal(core.cleanRaceSnapshot({ ...good, players: new Array(5).fill(p()) }), null);
  assert.equal(core.cleanRaceSnapshot({ ...good, total: 0 }), null);
  assert.equal(core.cleanRaceSnapshot({ ...good, type: "state" }), null);
  const wild = core.cleanRaceSnapshot({ ...good, players: [p({ pairs: 500, score: -5, state: "winning", name: "<b>\u0007x\n" + "y".repeat(50) })] });
  assert.equal(wild.players[0].pairs, 12);
  assert.equal(wild.players[0].score, 0);
  assert.equal(wild.players[0].state, "joining");
  assert.ok(wild.players[0].name.length <= core.NAME_MAX && !/[\u0007\n]/.test(wild.players[0].name));
  assert.equal(core.cleanRaceSnapshot({ ...good, over: "yes" }).over, false);
  assert.ok(!("seed" in s) && !("board" in s));
});

/* ---- the API, against an in-memory database ---- */

const db = { runs: [], leaderboard: [], migrated: true, tick: 0, inserts: [] };

function fakeFetch(url, { method = "GET", body } = {}) {
  const u = new URL(url);
  const path = u.pathname.replace("/rest/v1/", "");
  const reply = (data, status = 200) => ({ ok: status < 300, status, text: async () => (data === null ? "" : JSON.stringify(data)) });
  const data = body === undefined ? undefined : JSON.parse(body);

  if (path === "rpc/uwumemy_prune") return reply(null);
  if (path === "rpc/uwumemy_submit") {
    const run = db.runs.find((r) => r.id === data.p_run_id && r.client_key === data.p_client_key);
    const status = !run ? "not_found" : run.submitted ? "already_submitted" : "ok";
    if (status !== "ok") return reply([{ status }]);
    run.submitted = true;
    db.leaderboard.push({ run_id: run.id, score: data.p_score, name: data.p_name });
    return reply([{ status, best_score: data.p_score, best_rank: 1, total: data.p_score, games: 1, total_rank: 1 }]);
  }
  if (path !== "uwumemy_runs" || false) return reply({ message: "no such table" }, 404);

  const matches = (r) =>
    [...u.searchParams].every(([k, v]) => {
      if (!v.startsWith("eq.")) return true;
      const want = decodeURIComponent(v.slice(3));
      return String(r[k] ?? "") === want;
    });
  if (method === "GET") {
    let rows = db.runs.filter(matches);
    if ((u.searchParams.get("order") ?? "").startsWith("created_at")) {
      rows = rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    }
    rows = rows.slice(0, Number(u.searchParams.get("limit") ?? 1000));
    const cols = (u.searchParams.get("select") ?? "*").split(",");
    return reply(rows.map((r) => (cols.includes("*") ? { ...r } : Object.fromEntries(cols.map((c) => [c, r[c]])))));
  }
  if (method === "POST") {
    db.inserts.push(data);
    if ("race_id" in data && !db.migrated) return reply({ message: "column race_id does not exist" }, 400);
    const run = { id: randomUUID(), submitted: false, race_id: null, ...data, created_at: new Date(Date.now() + db.tick++).toISOString() };
    db.runs.push(run);
    return reply([run], 201);
  }
  if (method === "DELETE") {
    db.runs = db.runs.filter((r) => !matches(r));
    return reply(null, 204);
  }
  return reply({ message: "unsupported" }, 400);
}
globalThis.fetch = async (url, init) => fakeFetch(url, init);

// Calls an endpoint the way Vercel does.
async function call(handler, body) {
  const out = { status: 0, body: null };
  const res = {
    headersSent: false,
    setHeader() {},
    status(code) {
      out.status = code;
      return this;
    },
    json(value) {
      out.body = value;
      this.headersSent = true;
    },
  };
  await handler({ method: "POST", body }, res);
  return out;
}
const origError = console.error;
console.error = () => {}; // upstream failures are logged by the endpoint on purpose

const hostBody = (key, extra = {}) => ({ client_key: key, difficulty: "hard", pack: "food", turn: 5, limit: 8, race: true, ...extra });
const solo = { difficulty: "easy", pack: "jungle", turn: 0, limit: 0 };

await test("a solo run is as before, and works before migration 002", async () => {
  db.migrated = false;
  db.inserts = [];
  const r = await call(startRun, { client_key: KEY("s"), ...solo });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ["expires_in", "run_id", "seed"]);
  assert.ok(!("race_id" in db.inserts[0]), "a solo insert never names race_id");
  assert.ok(parseSeed(r.body.seed)?.text.startsWith("EJ-"));
  db.migrated = true;
});

await test("before migration 002 a host's race fails, so the client falls back to unranked", async () => {
  db.migrated = false;
  const r = await call(startRun, hostBody(KEY("h")));
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "upstream");
  db.migrated = true;
});

let race = null;
await test("a host opens a race: a normal run plus race_id", async () => {
  const r = await call(startRun, hostBody(KEY("h")));
  assert.equal(r.status, 200);
  assert.match(r.body.race_id, /^[0-9a-f-]{36}$/);
  assert.ok(parseSeed(r.body.seed)?.text.startsWith("HF-"));
  const stored = db.runs.find((x) => x.id === r.body.run_id);
  assert.equal(stored.race_id, r.body.race_id);
  assert.equal(stored.turn_limit, 5);
  assert.equal(stored.game_limit, 8);
  assert.equal(stored.client_key, KEY("h"));
  race = { id: r.body.race_id, seed: r.body.seed, host: r.body.run_id };
});

let guestA = null;
await test("a guest gets a run of its own on the host's seed and limits", async () => {
  const r = await call(startRun, { client_key: KEY("a"), race_id: race.id });
  assert.equal(r.status, 200);
  assert.equal(r.body.seed, race.seed, "the seed is returned: the browser plays the game");
  assert.notEqual(r.body.run_id, race.host);
  assert.deepEqual([r.body.difficulty, r.body.pack, r.body.turn, r.body.limit, r.body.race_id], ["hard", "food", 5, 8, race.id]);
  assert.ok(r.body.expires_in > 0);
  const stored = db.runs.find((x) => x.id === r.body.run_id);
  assert.equal(stored.client_key, KEY("a"));
  assert.equal(stored.race_id, race.id);
  assert.equal(stored.seed, race.seed);
  guestA = r.body;
});

await test("asking again from the same browser gives the same run, the host's too", async () => {
  const again = await call(startRun, { client_key: KEY("a"), race_id: race.id });
  assert.equal(again.body.run_id, guestA.run_id);
  assert.equal(again.body.seed, race.seed);
  const host = await call(startRun, { client_key: KEY("h"), race_id: race.id });
  assert.equal(host.body.run_id, race.host);
  assert.equal(db.runs.filter((r) => r.race_id === race.id).length, 2);
});

await test("bad shapes are refused", async () => {
  assert.equal((await call(startRun, { client_key: KEY("x"), race_id: "nope" })).status, 400);
  assert.equal((await call(startRun, { client_key: KEY("x"), race_id: randomUUID() })).body.error, "no_race");
  assert.equal((await call(startRun, { client_key: KEY("x"), race_id: race.id, race: true })).body.error, "bad_race");
  assert.equal((await call(startRun, hostBody(KEY("x"), { race: "yes" }))).body.error, "bad_race");
  assert.equal((await call(startRun, { client_key: "short", race_id: race.id })).body.error, "bad_client_key");
});

await test("four players at most, and a seat lost in a tie is given back", async () => {
  const b = await call(startRun, { client_key: KEY("b"), race_id: race.id });
  assert.equal(b.status, 200);
  // Both of these see three runs and insert: one of them is the fifth.
  const [c, d] = await Promise.all([
    call(startRun, { client_key: KEY("c"), race_id: race.id }),
    call(startRun, { client_key: KEY("d"), race_id: race.id }),
  ]);
  const statuses = [c.status, d.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const loser = c.status === 409 ? c : d;
  assert.equal(loser.body.error, "race_full");
  assert.equal(db.runs.filter((r) => r.race_id === race.id).length, 4, "the loser's row is gone");
  const late = await call(startRun, { client_key: KEY("e"), race_id: race.id });
  assert.equal(late.status, 409);
  assert.equal(db.runs.filter((r) => r.race_id === race.id).length, 4);
  const seated = await call(startRun, { client_key: KEY("b"), race_id: race.id });
  assert.equal(seated.status, 200, "a member of a full race still gets its run back");
});

await test("a race cannot be joined more than ten minutes after the host's run", async () => {
  const h = await call(startRun, hostBody(KEY("o")));
  db.runs.find((r) => r.id === h.body.run_id).created_at = new Date(Date.now() - RACE_FRESH_MS - 1000).toISOString();
  const r = await call(startRun, { client_key: KEY("p"), race_id: h.body.race_id });
  assert.equal(r.status, 410);
  assert.equal(r.body.error, "race_over");
});

// A player who remembers every card, as in scripts/test-rules.mjs.
function honestLog(setup) {
  const state = createGame(setup);
  const log = [];
  const known = new Map();
  let t = 0;
  const turn = (card) => {
    t += 700 + randomInt(900);
    if (!flip(state, card, t)) throw new Error("refused flip");
    log.push([t, card]);
    known.set(card, state.cards[card]);
  };
  while (state.phase === "play" && log.length < 3000) {
    const open = state.cards.map((_, i) => i).filter((i) => state.status[i] === 0);
    const pair = open.find((i) => known.has(i) && open.some((j) => j !== i && known.get(j) === known.get(i)));
    let first = pair;
    let second = pair === undefined ? undefined : open.find((j) => j !== pair && known.get(j) === known.get(pair));
    if (pair === undefined) {
      const unseen = open.filter((i) => !known.has(i));
      first = unseen[0] ?? open[0];
    }
    turn(first);
    if (state.phase !== "play") break;
    if (second === undefined) {
      const mate = open.find((j) => j !== first && known.get(j) === state.cards[first]);
      second = mate ?? open.filter((i) => i !== first && !known.has(i))[0] ?? open.find((i) => i !== first);
    }
    turn(second);
  }
  return { log, duration: state.endedAt ?? t, state };
}

await test("a guest's game is submitted like any other, under its own run", async () => {
  const run = db.runs.find((r) => r.id === guestA.run_id);
  const setup = { seed: parseSeed(guestA.seed), turn: guestA.turn, limit: guestA.limit, players: ["Ann"] };
  const { log, duration, state } = honestLog(setup);
  assert.equal(state.phase, "over");
  // The game was played over the last few minutes.
  run.created_at = new Date(Date.now() - duration - 5000).toISOString();

  const wrongKey = await call(submit, { run_id: run.id, client_key: KEY("h"), name: "Ann", log, duration_ms: duration });
  assert.equal(wrongKey.status, 404, "another player's key does not submit it");
  const ok = await call(submit, { run_id: run.id, client_key: KEY("a"), name: "Ann", log, duration_ms: duration });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.body.score > 0);
  assert.equal(db.leaderboard.length, 1);
  const twice = await call(submit, { run_id: run.id, client_key: KEY("a"), name: "Ann", log, duration_ms: duration });
  assert.equal(twice.status, 409);
  // The same moves under the host's own run are the host's to submit, not Ann's.
  const hostRun = db.runs.find((r) => r.id === race.host);
  assert.equal(hostRun.submitted, false);
});

console.error = origError;
if (!process.exitCode) console.log(`race ok: ${passed} tests passed.`);

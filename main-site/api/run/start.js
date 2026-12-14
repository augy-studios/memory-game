// POST /api/run/start  { client_key, difficulty, pack, turn, limit }
//   -> { run_id, seed, expires_in }
// Deals a scored game: the server picks the seed and starts its clock. A
// finished game can only go on the leaderboard under a run, and is checked
// against this seed, these limits and the time the server saw pass.
//
// Network races (js/party.js) use two more shapes of the same call:
//
//   { client_key, difficulty, pack, turn, limit, race: true }
//     -> { run_id, seed, expires_in, race_id }
//     The host opens a race: an ordinary run, plus the id its guests join by.
//   { client_key, race_id }
//     -> { run_id, seed, expires_in, race_id, difficulty, pack, turn, limit }
//     A guest takes a run of its own in that race, on the host's seed and
//     limits. The seed is returned: the game is played in the browser, as in
//     solo. Asking again from the same browser gives the same run back.
//     See _lib/race.js for who may join.

import { randomInt, randomUUID } from "node:crypto";
import { clientKey, endpoint, HttpError } from "../_lib/http.js";
import { holdsSeat, planJoin } from "../_lib/race.js";
import { rest, rpc } from "../_lib/supabase.js";
import { RUN_TTL_MS, cleanDifficulty, cleanLimit, cleanPack, cleanTurn } from "../../js/rules.js";
import { newSeed, parseSeed } from "../../js/seed.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RACE_RUNS = "id,client_key,seed,turn_limit,game_limit,created_at";

function joined(run, raceId) {
  const seed = parseSeed(run.seed);
  return {
    run_id: run.id,
    seed: run.seed,
    expires_in: RUN_TTL_MS,
    race_id: raceId,
    difficulty: seed?.difficulty,
    pack: seed?.pack,
    turn: run.turn_limit,
    limit: run.game_limit,
  };
}

// A guest's own run in a race, on the host's seed and limits.
async function joinRace(key, value) {
  const raceId = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!UUID.test(raceId)) throw new HttpError(400, "bad_race_id");

  const rows = (await rest(`uwumemy_runs?race_id=eq.${raceId}&select=${RACE_RUNS}&order=created_at.asc,id.asc&limit=8`)) ?? [];
  const plan = planJoin(rows, key, Date.now());
  if (plan.existing) return joined(plan.existing, raceId);

  const [run] = await rest("uwumemy_runs", {
    method: "POST",
    body: { client_key: key, seed: plan.seed, turn_limit: plan.turn_limit, game_limit: plan.game_limit, race_id: raceId },
    prefer: "return=representation",
  });

  // Two guests can both have passed the check above. Whoever is not among the
  // first RACE_MAX_PLAYERS now gives the seat back.
  const after = (await rest(`uwumemy_runs?race_id=eq.${raceId}&select=id&order=created_at.asc,id.asc&limit=8`)) ?? [];
  if (!holdsSeat(after, run.id)) {
    await rest(`uwumemy_runs?id=eq.${run.id}`, { method: "DELETE" });
    throw new HttpError(409, "race_full", "That race is full.");
  }
  return joined(run, raceId);
}

export default endpoint("POST", async ({ body }) => {
  const key = clientKey(body.client_key);

  if (body.race_id !== undefined) {
    if (body.race !== undefined) throw new HttpError(400, "bad_race");
    return joinRace(key, body.race_id);
  }
  if (body.race !== undefined && typeof body.race !== "boolean") throw new HttpError(400, "bad_race");
  const raceId = body.race === true ? randomUUID() : null;

  const seed = newSeed(cleanDifficulty(body.difficulty), cleanPack(body.pack), () => randomInt(256));

  const [run] = await rest("uwumemy_runs", {
    method: "POST",
    body: {
      client_key: key,
      seed: seed.text,
      turn_limit: cleanTurn(body.turn),
      game_limit: cleanLimit(body.limit),
      // race_id only goes in for a race, so a solo run works even before
      // migration 002 has been run.
      ...(raceId ? { race_id: raceId } : {}),
    },
    prefer: "return=representation",
  });

  // Now and then, clear out runs nobody submitted.
  if (randomInt(50) === 0) rpc("uwumemy_prune", {}).catch((err) => console.warn("prune failed:", err.message));

  return { run_id: run.id, seed: seed.text, expires_in: RUN_TTL_MS, ...(raceId ? { race_id: raceId } : {}) };
});

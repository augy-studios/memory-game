// Who may join a network race, worked out from the runs already in it. Kept
// apart from the database calls in run/start.js so it can be tested alone.
//
// A race is the host's run plus up to RACE_MAX_PLAYERS - 1 guests', all on
// the host's seed. A guest's run is its own row, with its own client_key, so
// it is submitted and scored like any other run; it just shares the deal.

import { HttpError } from "./http.js";

export const RACE_MAX_PLAYERS = 4;

// A race is joined as it starts. Past this, the host's run is just an old
// game, and a guest joining it would be handed a board that has been played.
export const RACE_FRESH_MS = 10 * 60 * 1000;

// `rows` are the race's runs, oldest first:
// { id, client_key, seed, turn_limit, game_limit, created_at }.
// Returns { existing } when this client already has a run in the race (a
// reload asking again gets the same one back), or { seed, turn_limit,
// game_limit } for a new run copied from the host's.
export function planJoin(rows, key, now) {
  if (!rows.length) throw new HttpError(404, "no_race", "That race does not exist.");

  const [host] = rows;
  if (now - Date.parse(host.created_at) > RACE_FRESH_MS) {
    throw new HttpError(410, "race_over", "That race started too long ago to join.");
  }

  const mine = rows.find((row) => row.client_key === key);
  if (mine) return { existing: mine };

  if (rows.length >= RACE_MAX_PLAYERS) throw new HttpError(409, "race_full", "That race is full.");
  return { seed: host.seed, turn_limit: host.turn_limit, game_limit: host.game_limit };
}

// Whether `id` is among the first RACE_MAX_PLAYERS rows. Two guests joining at
// the same moment can both pass planJoin; the one that did not make the cut
// takes its row back out.
export function holdsSeat(rows, id) {
  return rows.slice(0, RACE_MAX_PLAYERS).some((row) => row.id === id);
}

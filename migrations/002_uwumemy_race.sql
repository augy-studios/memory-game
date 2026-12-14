-- Network races: two to four players on the same seed. Run after 001.
-- Safe to run again.
--
-- Run it before deploying the site version that starts races:
-- /api/run/start writes the new column when it opens or joins one. Until
-- then a host's race falls back to an unranked one (nothing is scored), and
-- solo games, which never send a race_id, are not affected.
--
-- race_id ties the runs of one race together. The host's run is the first
-- row with it and holds the seed; every other row in the race is a guest's
-- own run (their own client_key) carrying a copy of that seed and of the
-- host's turn and game limits. Runs outside a race have none. Everything
-- else about a race run, submit, scoring, replays, is as for any other run.
--
-- uwumemy_prune is unchanged: it only deletes unsubmitted runs more than a
-- day old, and a race can only be joined for ten minutes after its host's
-- run. RLS stays on with no policies and the functions stay service role
-- only, as in 001; a new column needs no new grants.

alter table uwumemy_runs add column if not exists race_id uuid;

-- Only race runs, which are few: looking one up by its race.
create index if not exists uwumemy_runs_race
  on uwumemy_runs (race_id)
  where race_id is not null;

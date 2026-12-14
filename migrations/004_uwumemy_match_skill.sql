-- uwuMemy: the skill behind "Find a match". Paste into the Supabase SQL
-- editor and run once, after 001 and 003. Safe to run again.
--
-- A browser's skill is its percentile (0..1, 1 = best) on the best-score
-- board: this browser's top leaderboard score, against every name's best
-- score. Games are tied to a browser by uwumemy_runs.client_key, which the
-- API checks on every submission (uwumemy_leaderboard.run_id points at the
-- run it was submitted from). Higher scores rank better. A browser with no
-- game on the board has no skill (null), and matchmaking treats it as 0.5.
--
-- Ties count half, so a lone player is 0.5, not 1.
create or replace function uwumemy_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select max(l.score) as score
    from uwumemy_leaderboard l
    join uwumemy_runs r on r.id = l.run_id
    where r.client_key = p_client_key
  )
  select case
    when (select score from mine) is null then null
    else (
      select ((count(*) filter (where b.score < m.score))
            + 0.5 * (count(*) filter (where b.score = m.score)))::real
            / nullif(count(*), 0)
      from uwumemy_leaderboard_best b, mine m
    )
  end;
$$;

revoke all on function uwumemy_match_skill(text) from public, anon, authenticated;
grant execute on function uwumemy_match_skill(text) to service_role;

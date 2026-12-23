# Memory Game

Flip cards and find every pair. Four board sizes, five picture packs, a flat
board or a 3D one with models on the cards, turn and game clocks that score
more, seeds to share a board, an instant replay of every game, short links to
share it, a leaderboard, and party games for two to four players, each on
their own device: ranked races, or taking turns on one shared board. A PWA: once opened, everything plays offline.

Live at <https://memy.uwuapps.org>.

## Liquid glass

The header, full screen tray, dialogs and chat are liquid glass, with a High
and Low graphics setting in Settings. How it works and how it is fitted:
[docs/liquid-glass-spec.md](docs/liquid-glass-spec.md).

## What runs where

| Part | Runs on |
| --- | --- |
| `main-site/`, the PWA and its API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `uwumemy_*` tables | The shared uwuapps Supabase project |
| Party games | Browser to browser over WebRTC. PeerJS's public broker introduces the devices. When a guest cannot reach the host directly, it retries through Cloudflare's TURN relay, with short-lived credentials from `main-site/api/turn.js` |
| Relay credentials | Cloudflare Realtime TURN, key `CF_TURN_KEY_ID` |

The game runs entirely in the browser. The server deals scored games, checks
them before they go on the leaderboard, and stores short replay links.

**Privacy.** PeerJS's broker sees every device's IP address while it pairs
them. When the relay is used, Cloudflare also sees the IP addresses and how
much traffic passes, never the game: the data channel is DTLS encrypted end
to end.

## Layout

```text
README.md
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks and the rules test
main-site/       the site Vercel deploys, including api/
```

The specs in `docs/` are what this is built to: `docs/uwuapps-theme.md` and
`docs/uwuapps-retrofit-time-mode.md` (theme, with time-based mode),
`docs/update-bar-spec.md` (the update prompt), `docs/edge-tray-spec.md` (the tray the
header becomes in full screen), `docs/STUN-p2p-spec.md` (party pairing) and
`docs/CFTURN-p2p-spec.md` (the relay fallback on top of it).
`main-site/README.md` covers the app itself.

## First setup

1. Run every file in `migrations/`, in number order, in the Supabase SQL
   editor of the shared uwuapps project, **including `002_uwumemy_race.sql`,
   which ranked races need**. Each is safe to run again. Never edit
   one that has been run; a change is a new numbered file.
2. On the Vercel project (root directory `main-site`), set the variables in
   `main-site/.env.example`: `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, and
   for the relay `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (a key made under
   **Realtime > TURN Server** in the Cloudflare dashboard; best as team-level
   shared variables linked to each project).
3. Add the relay's rate limit: in the Vercel project, **Firewall > Configure >
   New rule**. If Request Path equals `/api/turn`, then Rate Limit, keyed by
   IP, 30 requests per 60 seconds, action Deny (429). This is the relay's cost
   guard, and it is a dashboard setting, not code.
4. Add the domain `memy.uwuapps.org` to the Vercel project.
5. Deploy.

Without the Supabase variables the site still works in full; the API answers
`not_configured`, games say they are not scored, and shared replays use long
links. Without the Cloudflare ones, `/api/turn` answers 503 and party games
stay STUN only, exactly as before the relay.

## Live chat

Every multiplayer game (take-turns parties, races and online matches) has a chat
button and a Chat switch in Settings. It goes peer to peer over the game's own
connection, relayed by the host; nothing is sent to or stored on a server and it
is gone when the game ends. Messages are 140 characters at most, filtered with the
GFTV word lists and with links removed (`js/chat-core.js`, the same file in every
uwugames repo), plus one-tap quick reactions. The host cleans and rate limits every
message (3 per 5 seconds per player) and takes names from its own list. Players can
mute others on their own device, turn chat off on theirs (the host still relays for
the others), and the host can remove a guest, who cannot rejoin that session.
Kicks also use a hidden random per-browser id, so a reload doesn't get round them; the id isn't the leaderboard key and never leaves the game connection.

## Online matches

"Find a match" pairs strangers over the party's peer to peer pairing, as a
ranked race; `main-site/README.md` says how. Skill comes from the browser's
own games on the best-score board (`migrations/004_uwumemy_match_skill.sql`),
and the match window widens to anyone after 30 seconds. Run
`migrations/003_uwugames_matchmaking.sql` (the queue every uwugames app
shares, already applied; safe to run again) and `004`; without 004, searches
run unrated. **Add by hand in the Vercel Firewall**: a rule for `/api/match`,
keyed by IP, 120 requests per 60 seconds, action Deny.

A match is remembered in the tab (sessionStorage, 15 minutes), so a reload reopens it
as an ordinary party: the host hosts again under the same code (its own stored host
code is untouched) and starts by hand; a guest rejoins that code, retrying for 20
seconds while the host loads. A guest rejoining a ranked race gets the same run
back. Leaving, cancelling or being removed forgets the match.

## The relay: cost and emergency stop

Cloudflare bills relayed data sent to clients: the first 1,000 GB a month is
free, then $0.05 per GB. Only games whose direct path failed use it, at about
80 MB per relayed guest-hour. Watch usage under **Realtime** in the
Cloudflare dashboard. To switch the relay off, fastest first:

1. Delete or regenerate the TURN key in the Cloudflare dashboard. Immediate.
   To turn it back on, make a new key, update `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` in Vercel, and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Either way party games fall back to STUN only. Credentials already handed out
keep working until their 4 hour TTL ends, unless the key is deleted.

| Migration | What it does |
| --- | --- |
| `001_uwumemy_schema.sql` | Runs, the leaderboard and its two boards, short replay links, and the submit and prune functions. |
| `002_uwumemy_race.sql` | Ranked races: a nullable `race_id` on `uwumemy_runs` and a partial index on it. Run it after 001 and before deploying the site that starts races. Until it is run, a host's race falls back to an unranked one and everything solo is unaffected. |

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks, from the repo root, with Node 20 or later and nothing to
   install:

```text
node scripts/check-sw.mjs          # the worker only activates when asked
node scripts/check-precache.mjs    # everything the site serves is precached
node scripts/check-theme.mjs       # pre-paint script matches js/theme.js
node scripts/check-p2p.mjs         # the first attempt is STUN only, every peer passes its ICE list
node scripts/check-turn.mjs        # no TURN URL or credential in the site
node scripts/test-rules.mjs        # seeds, scoring, anti-cheat, replay links
node scripts/test-race.mjs         # race join rules, progress checks, /api/run/start for races
```

**If you change `js/rules.js`, `js/seed.js` or the picture lists,** games
played on the old build stop verifying, and old seeds deal different boards:
the API replays every game with the code it has now. Adding a picture at the
end of a pack is safe; reordering or removing one is not.

## Leaderboard integrity

A browser game cannot prove its score, and the board is dealt in the browser
from the seed, so a script can know it. What the API does instead, with
`checkGame` in `main-site/js/rules.js`, is refuse a game real play could not
have made:

- it replays the log from the run's own seed and limits and works the score
  out itself, refusing any move the rules would not allow
- a game longer than the time the server saw pass since its run started
- cards turned over quicker than a hand can, more than now and then
- matches on cards whose partner had never been seen, more than chance
  allows: refused when chance would give that many less than once in a
  million games, which every script that knows the board hits
- a game played at the same time as another under the same name

Only games dealt by the server count: a pasted seed's board could be known in
advance, and an offline game never started a run. Each run can be submitted
once, only from the browser that started it, within three hours. This bounds
cheating; it does not prevent it. A script that plays like a person, misses
included, gets through.

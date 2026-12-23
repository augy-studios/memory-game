# main-site

What Vercel deploys, served at <https://memy.uwuapps.org>. No build step:
the files are served as they are, and `api/` holds the serverless functions.

| Path | What it is |
| --- | --- |
| `index.html` | The only page. Its `<head>` is the template for any page added later. |
| `404.html`, `404.css` | The template's not-found page, as it was. |
| `sw.js` | Service worker: the offline shell, and the update bar's waiting worker. |
| `manifest.json` | PWA manifest. |
| `css/theme.css` | The uwuapps theme, verbatim from `docs/uwuapps-theme.md`, time-based mode included. |
| `css/style.css` | Layout, the cards, the tray. Fixed-meaning colours (card face, QR) are tokens at the top. |
| `css/liquid-glass.css` | The liquid glass, unchanged from the spec. |
| `js/` | ES modules, below. |
| `api/` | The API and the relay credentials, below. |
| `tiles/` | The pictures, one folder per pack. |
| `models/` | The 3D models for the food, pets and holiday packs, with each pack's texture. |
| `vendor/` | three.js 0.186.1 (MIT) and PeerJS 1.5.4 (MIT), served from here so they are precached. PeerJS's default TURN servers are taken out; see *Party games*. |
| `fonts/` | Jua, self-hosted, with its licence. |
| `images/` | Manifest screenshots. |

## Liquid glass

The header, the full screen tray, the dialogs and the chat are liquid glass, to
`docs/liquid-glass-spec.md` at the repo root: they bend the page behind them
in Chromium, and are frosted with lit edges elsewhere. The cards are content,
so they stay plain. `js/glass-page.js`, `js/glass-blobs.js` and `css/liquid-glass.css` are copied
from the spec unchanged; `js/glass.js` says what is glass here. Graphics Low in
Settings brings back the frosted glass.

## js

Every file here is precached; `scripts/check-precache.mjs` fails if one is
not. `rules.js`, `seed.js` and `replay-format.js` are pure, with no DOM, and
the API imports them, so the browser and the server always agree on a game.

| File | What it does |
| --- | --- |
| `rules.js` | The rules: difficulties, picture packs, the deal, turns, timeouts, scoring, and the server's check of a finished game. |
| `seed.js` | Seeds. |
| `replay-format.js` | The replay format, and packing a whole game into a long link. |
| `board.js` | The board: the flat cards, and the switch to 3D. The flat cards stay for the keyboard and screen readers in 3D too. |
| `board3d.js` | The 3D board, with three.js. Loaded only when chosen. |
| `game.js` | A solo game: start, play, pause, the result, submitting, seeds, resuming after a reload. |
| `replay.js` | The instant replay, and sharing replays. |
| `p2p.js` | Pairing over PeerJS, from `docs/STUN-p2p-spec.md`, with the TURN fallback of `docs/CFTURN-p2p-spec.md`. |
| `party.js` | Party games on top of `p2p.js`: hosting, joining, the lobby, taking turns, races, the messages. |
| `racecore.js` | The rules of a race with no page attached: what progress and snapshots from other devices are believed, the standings, when a race is over. Pure, and tested by `scripts/test-race.mjs`. |
| `glass.js`, `glass-page.js`, `glass-blobs.js` | What is liquid glass here, and the script that draws it. |
| `qr.js` | QR encoder for the join link, from uwuPromptr, so it works offline. |
| `fullscreen.js` | Full screen, and the header turning into the Edge Tray. |
| `api.js`, `leaderboard.js`, `settings.js` | The API client, and the leaderboard and settings windows, after MRT Station Guesser's. |
| `theme.js`, `icons.js`, `ui.js`, `update-bar.js`, `app.js` | Theme, inline SVG icons, view, modal and storage helpers, the update bar, and boot. |

## The game

**Playing.** Turn over two cards a turn. A pair stays face up; a miss turns
back after a moment, or as soon as the next card is turned. Cards work by
tap, click, or the keyboard: arrow keys move between cards, Enter or Space
turns one. `P` pauses, which stops the clock and hides the board. A game left
in a tab is paused when the tab is hidden, and a reload comes back to it
paused (Resume game).

**Difficulty.** Easy is 4 by 4, Normal 6 by 4, Hard 6 by 6, Expert 8 by 6. A
wide board turns on its side on a tall screen.

**Pictures.** Five packs, 114 pictures in all. The pack decides the view:
flat packs play on the flat board, 3D packs on the 3D one, and a board is
never part of each. Mixed draws from every flat pack, Mixed 3D from every 3D
pack, and a pack smaller than the board is topped up from the others of its
kind.

| Pack | Pictures | View | Source |
| --- | --- | --- | --- |
| Jungle | 12 | flat | The original game's tiles |
| Animals | 30 | flat | Kenney, Animal Pack Redux, CC0 |
| Food | 30 | 3D, models | Kenney, Food Kit, CC0 |
| Pets | 24 | 3D, animated models | Kenney, Cube Pets, CC0 |
| Holiday | 18 | 3D, models | Kenney, Holiday Kit, CC0 |

**3D.** The 3D packs are drawn with three.js: thick cards on a table that
flip over, each face with a model on it that turns slowly; the pets idle,
cheer on a match and sulk on a miss. Where WebGL is not available a 3D pack
plays flat, and the new game card says so. Replays and party games follow
the pack, so everyone sees a game in the view it was played in.

**Full screen.** The first header button. The footer goes, the board grows,
and the header's buttons become the Edge Tray (`docs/edge-tray-spec.md`, as in
sg-psi): a column top right that slides off the edge to an arrow tab. Whether
it is open is remembered. Where the browser cannot go full screen, as Safari
on iPhone, it fills the window instead.

**Seeds.** A seed looks like `NM-BXK4-M9TR`: difficulty (E, N, H, X), pack
(M mixed, J jungle, A animals; D mixed 3D, F food, P pets, W holiday), and
eight characters. The pack letter also fixes flat or 3D. The same seed
always deals the same board. It shows during play
and at the end, where it can be copied; paste one on the new game card or
the result to play that board. Eight characters on their own use the current
difficulty and pack.

**Scoring.** The score grows as the game goes on.

| | Points |
| --- | --- |
| A match | 100 |
| Each match in a row after the first | +20% on that match, up to +100% |
| A quick turn | up to +50% on that match: full at 1.5 s, nothing at 10 s or the turn limit |
| A miss on a card whose pair had been seen (a slip) | minus 25 |
| Clearing the board in few turns | 60 x pairs x pairs / turns |
| Time to spare | up to +50%, by the share of the game clock left (12 s a pair without one) |

The total is then scaled by the difficulty (100%, 150%, 225%, 350%), the
turn limit (none 100%, 10 s 110%, 5 s 125%, 3 s 150%) and the game clock
(none 100%, Relaxed 110%, Brisk 125%, Tight 150%, at 12, 8 and 5 seconds a
pair). Running out of turn time ends the turn; running out of game clock ends
the game, keeping the points so far but no finishing bonus.

**Replay.** Watch replay on the result, or automatically (a setting). Every
card, match, miss and timeout plays back in order, with a caption, the score
as it was, and a red tick on the timeline at each miss. Play and pause, a
step back or forward, drag the timeline, and 0.5x to 4x, as Word Rain's; the
speed is remembered. `Space`, `←` `→` and `Esc` work too.

**Sharing a replay.** Share replay makes a link through the share sheet or
the clipboard. Online it is short, `/r/<id>`, stored by `/api/replay/create`
as MRT Station Guesser's are. Offline, or if the API will not take it, the
link holds the whole game, as chess-game's do:
`/?watch=<moves>&seed=...&turn=...&limit=...&names=...`, a couple of bytes a
move. Every score in a replay is worked out again from its moves. A solo
replay made from a scored run is checked by the server and says so; anything
else says it is not checked.

**Settings,** kept in this browser, as MRT Station Guesser's:

| Setting | Default | What it does |
| --- | --- | --- |
| Leaderboard name | not set | Checked by `/api/leaderboard/name`; also saved by every successful submit. |
| Add finished games automatically | off | Needs a name. |
| Play the replay when a game ends | off | |
| Difficulty | Normal | From the next game. |
| Pictures | Mixed | From the next game. |
| Time per turn | None | None, 10, 5 or 3 seconds. |
| Game clock | None | None, Relaxed, Brisk or Tight. |

**Leaderboards.** Best score and total points, one row per name, as MRT
Station Guesser's. Only games the server dealt count; see the root README
for what it checks.

## Party games

The people button. One device hosts and shows a code, a QR code and a link
(`/join?id=CODE`); up to three more join, four players in all. The host picks
the board, the pictures and the time per turn, picks **Take turns** or
**Race**, and starts. In Take turns players take
turns, a match keeps the turn, and a timed-out turn passes. The host's device
runs the game with `rules.js` and sends each guest a snapshot 20 times a
second, showing only the pictures on face-up cards and the seed only at the
end. At the end everyone gets the replay, to watch or share.

Pairing follows `docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md`, the
way uwuPromptr's remote pairs. The same wifi, or a hotspot from one device, is
still the most reliable; different networks usually work through the relay. A
guest that drops rejoins its seat by itself; a host that reloads carries on
with the same game and code. Taking turns is not ranked and never goes on the
leaderboard: the host holds the board.

**Races are ranked.** Everyone plays the same board at once, each on their
own device, with the game engine `game.js` uses solo. The host also picks a
game clock. On Start the host asks the server to open a race (`POST
/api/run/start` with `race: true`), which deals one seed and records the
host's run with a `race_id`. The host sends the guests that `race_id` and the
settings, never the seed; each guest asks for a run of its own in that race
(`{ race_id }`) and the server copies the host's seed, turn limit and game
limit into it. After a three second countdown everybody plays. Each device
sends only progress to the host (pairs, turns, score so far, finished or
not, never a board), the host clamps it and sends everyone the standings on
every change and 20 times a second. When a game ends the player gets the
normal result screen, with the same leaderboard form, replay and sharing as a
solo game: it is submitted through `/api/leaderboard/submit` and checked and
scored by the server exactly like a solo game, from its own run. The race
screen shows live standings, and final ones when everyone has finished or the
host ends the race. A race takes four players at most, and can be joined for
ten minutes after the host's run, which also covers late joiners and a guest
reloading (it gets the same run back).

**Migration 002 must be applied** (`migrations/002_uwumemy_race.sql`, the
`race_id` column). Solo games never send a `race_id` and work without it.

**Unranked fallback.** If the host's ranked start fails (offline, the API
erroring, migration 002 not applied), the host deals a seed itself and sends
it, and the race is played Unranked: marked so in the race screen, the strip
over the board and the standings, and with no leaderboard form. A guest in a
ranked race cannot fall back, since only the server can give it a run: it
sees why (full, too late, offline) and can Retry.

A race does not touch a solo game left to resume: a race game is not kept in
storage, so a reload during a race loses that board, not the saved solo one.
Starting a solo game from the card is refused while a race game is in play.
Leaving a race returns to the new game card.

**Direct first, relay second.** A guest first tries for 15 seconds with STUN
only, which works on the same wifi or a hotspot. If that cannot reach the
host, it fetches TURN credentials from `/api/turn` and tries once more, for
20 seconds, with Cloudflare's relay added. The screen says "Trying another
route." meanwhile, and never shows the failure in between. After 5 seconds of
a slow direct attempt the credentials are fetched ahead. A code that needed
the relay is remembered for the tab (sessionStorage), so a reconnect goes
straight to it. If the credentials cannot be had (403, 429, 503, offline),
the guest shows the same "could not reach" message as without the relay. A
wrong code or a broker error never touches the relay. The host is unchanged
and stays STUN only; a relayed guest shows "Connected via relay." once
connected. The relay carries DTLS encrypted packets: Cloudflare sees the IP
addresses and how much passes, never the game. Credentials live only in
memory, never in storage. No TURN URL is in the site's own files, and
`scripts/check-turn.mjs` fails if one appears. That includes
`vendor/peerjs/peerjs.min.js`: its default config named PeerJS's own public
TURN servers, and they have been taken out by hand, leaving Google's STUN
server. Do it again when updating PeerJS. Every peer passes its own list
anyway, so the default is never used.

To test the relay on purpose, `join` in `js/party.js` takes
`{ forceRelay: true }`, which skips the direct attempt (it is not exported:
call it from a debugger, or temporarily set `iceTransportPolicy: "relay"` in
`config` for the relay attempt and never ship that). Then check the selected
pair in `chrome://webrtc-internals` or `about:webrtc`: it should have a
`relay` candidate.

**Privacy:** in a party game each device learns the others' public IP
addresses, as any peer-to-peer connection does, and PeerJS's broker sees
peer ids and IP addresses, never the game. When the relay is used,
Cloudflare also sees the IP addresses and how much traffic passes, and a
relayed guest's peers see a Cloudflare address instead of its own. The
privacy policy should say so.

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

## Online matches

"Find a match" in the party panel pairs a player with strangers. They pick a
size, 2 to 4 players (a host and up to three guests, as for a race), and
`js/matchmaking.js` polls `POST /api/match` about every two seconds. The
queue is one table shared by every uwugames app (`uwugames_matchmaking`,
migration 003); only players who chose the same size are matched, by skill
first. **Skill** is the browser's percentile (0 to 1, 1 best) of its best
leaderboard score among every name's best, worked out on the server from the
runs that `client_key` started (`uwumemy_match_skill`, migration 004, called
by `api/_lib/skill.js`; the browser never sends it). No game on the board
means unrated, counted as 0.5, and so does the function not being applied
yet. The window starts at plus or minus 0.1 and widens until, after **30
seconds**, anyone matches. The longest waiting player hosts, with a fresh
code and their own race options (board, pictures, turn and game clock), which
the others see on "Match found". The match is a race, so it is ranked: if
the ranked start fails, the usual Unranked fallback applies. The host starts
the race once everyone is in, or after 30 seconds with at least one guest;
nobody joining stops the match with "Search again". A guest retries
`peer-unavailable` every 2 seconds for 20 seconds while the host registers.
The display name is the leaderboard name saved in Settings, else "Player".

A match is remembered in the tab (sessionStorage, 15 minutes), so a reload reopens it
as an ordinary party: the host hosts again under the same code (its own stored host
code is untouched) and starts by hand; a guest rejoins that code, retrying for 20
seconds while the host loads. A guest rejoining a ranked race gets the same run
back. Leaving, cancelling or being removed forgets the match.

## Offline and updates

Everything the site serves is precached on the first visit: the page, every
module, the font, all 114 pictures, the 72 models and their textures,
three.js and PeerJS. The whole game, both views and replays included, plays
with no connection. Only scoring, the leaderboard, short replay links and
pairing a party (and a ranked race's runs) need the network; nothing under `/api/` is ever cached.
Analytics and ads are other sites and simply fail offline.

A new service worker installs and waits. The update bar offers Reload or Not
now, and nothing reloads until the player asks (`docs/update-bar-spec.md`). Bump
`VERSION` in `sw.js` on every change to anything in this directory.

## API

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/run/start` | `client_key, difficulty, pack, turn, limit` | `run_id, seed, expires_in` |
| `POST /api/run/start` (open a race) | the same, and `race: true` | the same, and `race_id` |
| `POST /api/run/start` (join a race) | `client_key, race_id` | `run_id, seed, expires_in, race_id, difficulty, pack, turn, limit`: a run of this browser's own, on the host's seed and limits; the same run again if asked again. `404` no such race, `409` full, `410` more than ten minutes old |
| `POST /api/leaderboard/submit` | `run_id, client_key, name, log, duration_ms` | `name, score, rank, best_score, total, games, total_rank` |
| `POST /api/leaderboard/name` | `name` | `name`, cleaned, or a `400` saying why not |
| `GET /api/leaderboard` | `?board=best` (default) or `?board=total` | `board, entries`, cached 30 s |
| `POST /api/replay/create` | `replay`, and `run_id, client_key` for a scored game | `id`, for `/r/<id>` |
| `GET /api/replay` | `?id=<id>` | `id, kind, verified, created_at, replay`, cached a day |
| `POST /api/turn` | `{}` | `iceServers, ttl`: Cloudflare TURN credentials for 4 hours |

`log` is every card turned over, `[ms into the game, card]`. The score is
never taken from the browser. Errors are `{ error, message? }`: `400` bad
input, `404` no such run for this browser, `409` already submitted or
overlapping, `410` older than three hours, `422` a game real play could not
have made (the reason goes to the logs, not the caller). There is no login
and there are no rate limits.

`/api/turn` answers only pages on this same site, plus any origin listed in
`TURN_ALLOWED_ORIGINS`, and `403` to anything else. It answers `503` when
switched off or not configured, and `502` when Cloudflare fails. It does not
need Supabase. Its rate limit, 30 an address per minute, is a Vercel Firewall
rule, set in the dashboard rather than in code: see the root README.

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | Used for |
| --- | --- |
| `SUPABASE_URL` | The shared uwuapps project. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. |
| `CF_TURN_KEY_ID` | Cloudflare TURN key ID. Without it, party games stay STUN only. |
| `CF_TURN_API_TOKEN` | That key's API token. Server side only, never sent to a browser. |
| `TURN_ALLOWED_ORIGINS` | Optional. Extra origins allowed to use `/api/turn`, comma separated. |
| `TURN_DISABLED` | Optional. Any value switches the relay off, after a redeploy. |

// Party games: two to four players, each on their own device. One device
// hosts and shows a code, a link and a QR code; the others join with any of
// them. Players take turns; a match keeps the turn.
//
// Pairing is js/p2p.js, per docs/STUN-p2p-spec.md, the way uwuPromptr's
// remote pairs: PeerJS's public broker introduces the devices, then they talk
// directly. A guest that cannot reach the host that way retries once through
// a Cloudflare TURN relay (docs/CFTURN-p2p-spec.md). Same wifi, or a hotspot
// from the other device, is still the most reliable.
//
// The host is authoritative. Its device runs the game with js/rules.js and
// sends each guest a full snapshot on every change and 20 times a second.
// A snapshot shows only the pictures on face-up cards, and the seed only
// once the game is over, so a guest cannot read the board out of it. Guests
// send which card they picked, and the host applies it if it is their turn.
//
// Party scores never go on the leaderboard: the host holds the board.
//
// A party can instead be a race (js/racecore.js): every player on their own
// board, all dealt from one seed, each playing an ordinary game with
// js/game.js. A race is ranked. The host asks the server to open one
// (POST /api/run/start with race: true) and sends the guests its race_id and
// the settings; each guest asks the server for a run of its own in that race,
// plays it, and submits it to the leaderboard as in a solo game. The channel
// carries only progress, never a board and never the seed. If the host
// cannot open a ranked race (offline, an API error, the migration not yet
// run) the race is played Unranked: the host deals the seed itself and sends
// it, and nothing is submitted. A guest cannot fall back, since only the
// server can give it a run: it sees why, and can retry.
//
// Live chat rides the same channel (js/chat.js, js/chatrelay.js):
//
//   { type: "chat", text }          guest to host: raw text
//   { type: "chat", from, name, text, mine }
//                                   host to every guest: cleaned and rate
//                                   limited by the host, names from its list
//   { type: "chatSlow" }            host to a guest sending too fast
//   { type: "kicked" }              host to a guest it removed
//   { type: "hello", v, pid }       guest to host, once the link is open; pid is
//                                   its hidden player id, used only to keep a
//                                   removed guest out. A guest is not seated
//                                   until its hello has been read.
//
// Messages for a race, beyond hello, state, bye, ping, full and started:
//
//   { type: "race_start", n, ranked, race_id | seed, difficulty, pack,
//     turn, limit, startIn }       host to guest: the race is on
//   { type: "race", n, ranked, over, you, total, players }
//                                  host to guest: the standings, on every
//                                  change and 20 times a second
//   { type: "progress", n, pairs, turns, score, over, reason, ms }
//                                  guest to host: how this player stands

import {
  CODE_LENGTH,
  Guest,
  Host,
  PROTOCOL_VERSION,
  RELAY_TIMEOUT_MS,
  generateCode,
  getRelayIceServers,
  isRelayed,
  isValidCode,
  normaliseCode,
} from "./p2p.js";
import { qrToSvg } from "./qr.js";
import { chatActive, chatIncoming, chatReset, chatRoster, chatSlowDown, initChat } from "./chat.js";
import { cleanChat } from "./chat-core.js";
import { findSeat, makeChatRelay, partyFresh } from "./chatrelay.js";
import { getPlayerId, validPlayerId } from "./player-id.js";
import { api, clientKey } from "./api.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { endRace, pause, showRaceBoard, startRaceGame } from "./game.js";
import {
  COUNTDOWN_MS,
  FINISHED,
  RACE_FRESH_MS,
  allDone,
  applyProgress,
  blankEntry,
  cleanProgress,
  cleanRaceSnapshot,
  cleanRaceStart,
  rankPlayers,
} from "./racecore.js";
import {
  ALL_TILES,
  DIFFICULTIES,
  JOIN,
  LEAVE,
  PACKS,
  TURN_LIMITS,
  advance,
  applyEntry,
  GAME_LIMIT_LABELS,
  cleanDifficulty,
  cleanLimit,
  cleanPack,
  cleanTurn,
  createGame,
  finalScores,
  flip,
  liveScore,
  tileLabel,
} from "./rules.js";
import { newSeed, parseSeed } from "./seed.js";
import { DOWN, MATCHED, UP } from "./board.js";
import { REPLAY_VERSION, cleanReplay, cleanText } from "./replay-format.js";
import { shareReplay } from "./replay.js";
import { getSettings } from "./settings.js";
import { copyText, currentView, escapeHtml, formatTime, showView, store } from "./ui.js";

const MAX_PLAYERS = 4;
const SHOW_MISS_MS = 900;
const HOST_CODE_KEY = "uwumemy.hostCode";
const LAST_CODE_KEY = "uwumemy.lastCode";
const CLIENT_ID_KEY = "uwumemy.clientId";
// sessionStorage: the code that last needed the relay (see join).
const RELAY_KEY = "uwumemy.relayCode";
// Relay credentials are fetched ahead while a slow direct attempt runs.
const PREFETCH_AFTER_MS = 5000;
// The host's game, in this tab only: a reload carries on with it.
const PARTY_KEY = "uwumemy.party";
// sessionStorage: hidden ids of removed guests, so a host reload that reopens
// the same code keeps them out. Cleared on a new code or when the host leaves.
const BANNED_PIDS_KEY = "uwumemy.bannedPids";
// A guest that has not said hello this soon is dropped without a seat.
const HELLO_WAIT_MS = 5000;
const STALE_MS = 2000;
const SILENT_GUEST_MS = 6000;
// Online matches ("Find a match"): see js/matchmaking.js.
const MATCH_SIZE_KEY = "uwumemy.matchSize";
const MATCH_HOST_WAIT_MS = 30000; // the host waits this long for the others
const MATCH_JOIN_RETRY_MS = 2000; // a guest that finds nobody yet tries again
const MATCH_JOIN_FOR_MS = 20000; // ...for this long
const MATCH_START_DELAY_MS = 800; // a full table starts just after the last arrival
// The match is remembered in this tab, so a reload reopens it as a party.
const ONLINE_KEY = "uwumemy.onlineMatch";
const ONLINE_FRESH_MS = 15 * 60 * 1000;
// A guest that loses the host keeps trying the same code for this long, after
// 1.5s, 3s, then every 5s. No state for HOST_STALE_MS counts as a lost host.
const REJOIN_WINDOW_MS = 120000;
const REJOIN_DELAYS = [1500, 3000, 5000];
const HOST_STALE_MS = 6000;
const REOPEN_RETRY_MS = 2000; // the broker may still hold the old host's id
const REOPEN_TRIES = 10;

const $ = (id) => document.getElementById(id);

let board = null;
let replayer = null;
let role = null; // "host", "guest" or null

/* ---- shared ---- */

function clientId() {
  let id = store.get(CLIENT_ID_KEY);
  if (!/^[A-Za-z0-9]{12}$/.test(id ?? "")) {
    const abc = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => abc[b % abc.length]).join("");
    store.set(CLIENT_ID_KEY, id);
  }
  return id;
}

const joinLink = (code) => `${location.origin}/join?id=${code}`;

const STATUS_TEXT = {
  idle: "",
  connecting: "Connecting.",
  waiting: "Waiting for players. Players on the same wifi connect directly; anyone else connects through a relay.",
  connected: "Connected.",
  dropped: "The connection dropped. Reconnecting.",
  unreachable:
    "Could not reach the other device, even through the relay. Check the code is still the one on screen and that both devices are online. Joining the same wifi also helps.",
};

const UPDATED_TEXT = "This game was updated. Reload to play together.";

// Writes a list only when it changed: lists are redrawn many times a second,
// and a button replaced between press and release never gets its click.
function setHtml(el, html) {
  if (el._html === html) return;
  el._html = html;
  el.innerHTML = html;
}

// The host's remove button, next to each guest.
function kickButton(i, name) {
  if (role !== "host" || i < 1) return "";
  return `<button type="button" class="kick-btn" data-kick="${i}" aria-label="Remove ${escapeHtml(name)}">Remove</button>`;
}

function renderStatus(detail) {
  if (rejoin && detail.status !== "connected" && detail.status !== "idle") {
    $("partyStatus").textContent = "Host disconnected. Reconnecting.";
    $("partyStatus").classList.remove("error");
    chatActive(false);
    return;
  }
  let text = detail.status === "error" ? detail.message : STATUS_TEXT[detail.status] ?? "";
  if (detail.relay && detail.status === "connecting") text = "Trying another route.";
  if (detail.relay && detail.status === "connected" && viaRelay) text = "Connected via relay.";
  $("partyStatus").textContent = text;
  $("partyStatus").classList.toggle("error", detail.status === "error" || detail.status === "unreachable");
  // A guest that could not (re)join its match forgets it.
  if (role === "guest" && onlineMatch && (detail.status === "error" || detail.status === "unreachable")) forgetMatch();
  $("reloadBtn").hidden = !(role === "guest" && detail.status === "error" && detail.message === UPDATED_TEXT);
  // A match that cannot be joined: back to the search.
  $("searchAgainBtn").hidden = !(onlineMatch && role === "guest" && (detail.status === "error" || detail.status === "unreachable"));
  chatActive(role !== null && (detail.status === "connected" || (role === "host" && detail.status === "waiting")));
  if (detail.status === "connected" || detail.status === "waiting") wakeLock(true);
  if (detail.status === "idle") wakeLock(false);
}

// Keeps the screen on while in a party: a phone that sleeps drops out.
let lock = null;
async function wakeLock(on) {
  try {
    if (on && !lock && document.visibilityState === "visible") {
      lock = await navigator.wakeLock?.request("screen");
      lock?.addEventListener?.("release", () => (lock = null));
    } else if (!on && lock) {
      await lock.release();
      lock = null;
    }
  } catch {
    lock = null;
  }
}

function showPanel(name) {
  for (const p of ["partyChoose", "partySearch", "partyLobby", "partyGame", "partyOver", "partyRace"]) $(p).hidden = p !== name;
}

/* ---- drawing a snapshot, on both ends ---- */

let drawn = { game: -1, pulse: -1, sig: "" };

// Draws only while the party is on screen: a snapshot arriving while
// somebody watches the replay must not pull them away from it.
function renderParty(snap) {
  chatRoster(snap.players.map((p) => p.name), snap.you);
  if (snap.phase === "over") lastReplay = snap.replay ? cleanReplay(snap.replay) : null;
  if (currentView() !== "party") return;
  const host = role === "host";
  document.querySelectorAll("#party .host-only").forEach((el) => (el.hidden = !host));
  document.querySelectorAll("#party .guest-only").forEach((el) => (el.hidden = host));

  const players = snap.players
    .map((p, i) => {
      const bits = [];
      if (i === snap.you) bits.push("you");
      if (i === 0) bits.push("host");
      if (!p.connected) bits.push("away");
      const turn = snap.phase === "game" && i === snap.current;
      return `<li class="${turn ? "turn" : ""}${p.connected ? "" : " away"}"><span class="pl-name">${escapeHtml(p.name)}${
        bits.length ? ` <small>(${bits.join(", ")})</small>` : ""
      }</span><span class="pl-score">${snap.phase === "lobby" ? "" : `${p.score} · ${p.pairs} pairs`}${kickButton(i, p.name)}</span></li>`;
    })
    .join("");

  if (snap.phase === "lobby") {
    showPanel("partyLobby");
    renderMatchFound();
    setHtml($("lobbyPlayers"), players);
    $("lobbyCount").textContent = `${snap.players.length} of ${MAX_PLAYERS} players`;
    const o = snap.options;
    const press = (id, attr, value) =>
      document.querySelectorAll(`#${id} [data-${attr}]`).forEach((el) => {
        const on = el.dataset[attr] === String(value);
        el.classList.toggle("active", on);
        el.setAttribute("aria-pressed", String(on));
        el.disabled = !host;
      });
    press("pDifficulty", "difficulty", o.difficulty);
    press("pPack", "pack", o.pack);
    press("pTurn", "turn", o.turn);
    press("pMode", "gamemode", snap.mode);
    press("pLimit", "limit", o.limit);
    const racing = snap.mode === "race";
    $("pLimitBox").hidden = !racing;
    const d = DIFFICULTIES[o.difficulty];
    $("lobbySummary").textContent =
      `${d.label}, ${d.cols} by ${d.rows}, ${PACKS[o.pack].label} pictures, ${o.turn ? `${o.turn} s turns` : "untimed turns"}` +
      (racing ? `, ${o.limit ? `${GAME_LIMIT_LABELS[o.limit].toLowerCase()} game clock` : "no game clock"}.` : ".");
    $("lobbyModeNote").textContent = racing
      ? "A ranked race: everyone plays the same board at once, each on their own device, and each game can go on the leaderboard. If the game server cannot be reached, the race is played Unranked and nothing is scored."
      : "Taking turns on one shared board is not ranked.";
    $("partyStartLabel").textContent = racing ? "Start the race" : "Start the game";
    $("partyStartBtn").disabled = starting || snap.players.length < 2;
    $("partyStartNote").textContent = starting
      ? "Opening a ranked race."
      : onlineMatch && host && snap.players.length < onlineMatch.size && snap.players.length >= 2 && !autoStarted
        ? `The race starts when all ${onlineMatch.size} players are in, or soon.`
      : snap.players.length < 2
        ? "Waiting for at least one more player."
        : racing && snap.lastUnranked
          ? "The last race was Unranked: the game server could not be reached. This one tries a ranked race again."
          : "";
    return;
  }

  if (snap.phase === "game") {
    showPanel("partyGame");
    // The board is shared with the solo game and the replay: taken back, it
    // is set up again for this game.
    const remount = $("partyStage") !== board.host.parentElement;
    if (remount) $("partyStage").append(board.host);
    board.onFlip = onBoardFlip;
    if (remount || drawn.game !== snap.game) {
      board.setup({ count: snap.shape.count, cols: snap.shape.cols, rows: snap.shape.rows, pack: snap.options.pack });
      drawn = { game: snap.game, pulse: snap.pulse?.n ?? -1, sig: "" };
    }
    const tiles = snap.status.map((_, i) => snap.faces[i] ?? null);
    const mine = snap.current === snap.you;
    const sig = `${snap.status.join("")}|${mine}`;
    if (sig !== drawn.sig) {
      board.render({ tiles, status: snap.status, interactive: mine });
      drawn.sig = sig;
    }
    if (snap.pulse && snap.pulse.n !== drawn.pulse) {
      drawn.pulse = snap.pulse.n;
      board.pulse(snap.pulse.cards, snap.pulse.kind);
    }
    setHtml($("partyPlayers"), players);
    $("partyTurn").textContent = mine ? "Your turn." : `${snap.players[snap.current]?.name ?? ""}'s turn.`;
    $("partyTurn").classList.toggle("mine", mine);
    $("partyCaption").textContent = snap.caption;
    $("partyTurnBar").hidden = !snap.turnMs;
    if (snap.turnMs) {
      $("partyTurnFill").style.transform = `scaleX(${Math.max(0, Math.min(1, snap.turnLeft / snap.turnMs))})`;
      $("partyTurnBar").classList.toggle("low", snap.turnLeft < 1500);
    }
    return;
  }

  showPanel("partyOver");
  const results = snap.results ?? [];
  const best = Math.max(0, ...results.map((r) => r.score));
  $("partyStandings").innerHTML = results
    .map((r, i) => `<li class="${r.score === best ? "lead" : ""}"><span>${escapeHtml(r.name)}${i === snap.you ? " <small>(you)</small>" : ""}</span><span>${r.score} points, ${r.pairs} pairs</span></li>`)
    .join("");
  const winners = results.filter((r) => r.score === best).map((r) => r.name);
  $("partyOverTitle").textContent = winners.length > 1 ? "A draw" : `${winners[0] ?? "Nobody"} wins`;
  $("partySeed").textContent = snap.replay?.seed ?? "";
}

let lastReplay = null;

function onBoardFlip(card) {
  if (role === "host") hostFlip(0, card);
  else if (role === "guest") guest?.send({ type: "flip", card });
}

/* ---- host ---- */

let hostConn = null;
let H = null; // the host's party
let retriedTaken = false;
let reopenTries = 0;
let reopenUntil = 0; // after a reload: keep trying for the same code until then
let resumedParty = false; // this load is reopening a saved party
let reopenNote = ""; // shown in the lobby of a reopened match
let hostTimers = [];

// What this device would host a race with.
function hostOptions() {
  const s = getSettings();
  return { difficulty: s.difficulty, pack: s.pack, turn: s.turn || 10, limit: s.limit };
}

function freshParty() {
  const s = getSettings();
  return {
    code: null,
    seats: [{ cid: clientId(), name: s.name ?? "Host", peer: null, connected: true, heard: 0, awaySince: 0 }],
    mode: "turns", // "turns" (unranked, one shared board) or "race" (ranked)
    options: hostOptions(),
    online: false, // started from "Find a match"
    phase: "lobby", // "lobby", "game" and "over" for turns; "race" for a race
    race: null, // { n, ranked, id, seed, total, startedAt, over, entries }
    lastUnranked: false,
    game: null, // { setup, state, log, startEpoch, at }
    count: 0,
    showing: null,
    pulse: null,
    caption: "",
    replay: null,
  };
}

function saveParty() {
  if (!H) return;
  const g = H.game;
  const data = {
    code: H.code,
    seats: H.seats.map((s) => ({ cid: s.cid, name: s.name })),
    mode: H.mode,
    options: H.options,
    phase: H.phase,
    count: H.count,
    game: g && { seed: g.setup.seed.text, turn: g.setup.turn, limit: g.setup.limit, players: g.setup.players, log: g.log, startEpoch: g.startEpoch, at: g.at },
    replay: H.replay,
    at: Date.now(),
  };
  try {
    sessionStorage.setItem(PARTY_KEY, JSON.stringify(data));
  } catch {
    // Not kept across a reload.
  }
}

function loadParty() {
  try {
    const data = JSON.parse(sessionStorage.getItem(PARTY_KEY) ?? "null");
    if (!data || !isValidCode(data.code) || !Array.isArray(data.seats) || !data.seats.length) return null;
    const party = freshParty();
    party.code = data.code;
    party.seats = data.seats.slice(0, MAX_PLAYERS).map((s, i) => ({ cid: String(s.cid), name: cleanText(s.name, 20) || `Player ${i + 1}`, peer: null, connected: i === 0, heard: 0, awaySince: 0 }));
    party.mode = data.mode === "race" ? "race" : "turns";
    party.options = { difficulty: cleanDifficulty(data.options?.difficulty), pack: cleanPack(data.options?.pack), turn: cleanTurn(data.options?.turn), limit: cleanLimit(data.options?.limit) };
    party.count = Number(data.count) || 0;
    party.replay = data.replay ? cleanReplay(data.replay) : null;
    const seed = data.game ? parseSeed(data.game.seed) : null;
    party.phase = seed && (data.phase === "game" || (data.phase === "over" && party.replay)) ? data.phase : "lobby";
    if (party.phase !== "lobby") {
      const setup = { seed, turn: cleanTurn(data.game.turn), limit: 0, players: party.seats.map((s) => s.name) };
      const state = createGame(setup);
      const log = Array.isArray(data.game.log) ? data.game.log : [];
      for (const entry of log) applyEntry(state, entry);
      party.game = { setup, state, log, startEpoch: Number(data.game.startEpoch), at: data.game.at };
      // Guests are away until they reconnect, so their turns are skipped.
      const t = Date.now() - party.game.startEpoch;
      if (party.phase === "game") {
        party.seats.forEach((_, i) => {
          if (i > 0 && state.players[i].active) logEntry(party, [t, LEAVE, i]);
        });
      }
    }
    return party;
  } catch {
    return null;
  }
}

function logEntry(party, entry) {
  const events = applyEntry(party.game.state, entry) ?? [];
  party.game.log.push(entry);
  return events;
}

const gameTime = () => Date.now() - H.game.startEpoch;

function displayStatus() {
  const state = H.game?.state;
  if (!state) return [];
  const status = state.status.map((s) => (s === 2 ? MATCHED : DOWN));
  for (const i of state.up) status[i] = UP;
  if (H.showing && performance.now() < H.showing.until) for (const i of H.showing.cards) if (status[i] === DOWN) status[i] = UP;
  return status;
}

function snapshot(you) {
  const state = H.game?.state;
  const status = displayStatus();
  const faces = {};
  status.forEach((s, i) => {
    if (s !== DOWN) faces[i] = state.cards[i];
  });
  const t = state ? gameTime() : 0;
  return {
    type: "state",
    v: PROTOCOL_VERSION,
    phase: H.phase,
    game: H.count,
    you,
    players: H.seats.map((s, i) => ({
      name: s.name,
      connected: s.connected,
      score: state ? liveScore(state, i) : 0,
      pairs: state ? state.players[i]?.pairs ?? 0 : 0,
    })),
    mode: H.mode,
    lastUnranked: H.lastUnranked,
    options: H.options,
    shape: state ? { count: state.cards.length, cols: state.cols, rows: state.rows } : null,
    current: state ? state.current : -1,
    status,
    faces,
    turnMs: state?.turnMs ?? 0,
    turnLeft: state?.turnMs ? Math.max(0, state.turnStart + state.turnMs - t) : 0,
    caption: H.caption,
    pulse: H.pulse,
    results: H.phase === "over" && H.game ? finalScores(H.game.state) : null,
    replay: H.phase === "over" ? H.replay : null,
  };
}

function broadcast() {
  if (!H) return;
  const make = H.phase === "race" ? raceSnapshot : snapshot;
  if (role === "host") (H.phase === "race" ? renderRace : renderParty)(make(0));
  H.seats.forEach((s, i) => {
    if (i > 0 && s.peer) hostConn?.send(make(i), s.peer);
  });
}

function handleEvents(events) {
  const names = H.seats.map((s) => s.name);
  for (const e of events) {
    if (e.type === "flip") H.caption = `${names[e.player]} turned over ${tileLabel(e.tile)}.`;
    else if (e.type === "match") {
      H.caption = `${names[e.player]} found a pair: +${e.points}.`;
      H.pulse = { n: (H.pulse?.n ?? 0) + 1, cards: e.cards, kind: "match" };
    } else if (e.type === "miss") {
      H.caption = `${names[e.player]} missed.`;
      H.showing = { cards: e.cards, until: performance.now() + SHOW_MISS_MS };
      H.pulse = { n: (H.pulse?.n ?? 0) + 1, cards: e.cards, kind: "miss" };
    } else if (e.type === "timeout") H.caption = `${names[e.player]} ran out of time.`;
    else if (e.type === "over") {
      H.phase = "over";
      const g = H.game;
      H.replay = {
        v: REPLAY_VERSION,
        kind: "party",
        seed: g.setup.seed.text,
        turn: g.setup.turn,
        limit: 0,
        players: g.setup.players,
        log: g.log,
        at: g.at,
      };
    }
  }
  saveParty();
  broadcast();
}

function hostFlip(p, card) {
  const g = H?.game;
  if (H?.phase !== "game" || g.state.current !== p) return;
  const t = gameTime();
  const events = flip(g.state, card, t);
  if (!events) return;
  g.log.push([t, card]);
  H.showing = null;
  handleEvents(events);
}

function hostTick() {
  if (!H) return;
  const now = Date.now();
  // Guests heard from nothing for a while have gone, whatever PeerJS says.
  H.seats.forEach((s, i) => {
    if (i > 0 && s.peer && s.heard && now - s.heard > SILENT_GUEST_MS) {
      const link = hostConn?.links.get(s.peer);
      if (link) hostConn.drop(link);
      guestGone(s.peer);
    }
  });
  if (H.phase === "game") {
    const events = advance(H.game.state, gameTime());
    if (events.length) handleEvents(events);
  }
  if (H.phase === "race" && !H.race.over) checkRaceOver();
}

function seatOf(peer) {
  return H.seats.findIndex((s, i) => i > 0 && s.peer === peer);
}

// Links that are open but have not said hello yet: not a seat, not in any
// list. The hello carries the hidden player id the ban check needs.
const pendingGuests = new Map();

function refuseGuest(peer, type) {
  hostConn.send({ type }, peer);
  const link = hostConn.links.get(peer);
  setTimeout(() => link && hostConn.drop(link), 300);
}

function guestJoined(peer, metadata) {
  const cid = typeof metadata?.cid === "string" ? metadata.cid.slice(0, 32) : "";
  if (chatRelay.isBanned(peer, cid)) {
    // Removed by the host: not let back in for the rest of this session.
    refuseGuest(peer, "kicked");
    return;
  }
  clearTimeout(pendingGuests.get(peer)?.timer);
  const timer = setTimeout(() => {
    pendingGuests.delete(peer);
    const link = hostConn?.links.get(peer);
    if (link) hostConn.drop(link);
  }, HELLO_WAIT_MS);
  pendingGuests.set(peer, { metadata, timer });
}

function forgetPending(peer) {
  clearTimeout(pendingGuests.get(peer)?.timer);
  pendingGuests.delete(peer);
}

// The guest has said hello, and is not banned: now it may take a seat.
function seatGuest(peer, metadata, pid) {
  const cid = typeof metadata?.cid === "string" ? metadata.cid.slice(0, 32) : "";
  const name = cleanText(metadata?.name, 20);
  let i = findSeat(H.seats, cid, pid);
  const cap = H.online && onlineMatch ? onlineMatch.size : MAX_PLAYERS;
  if (i > 0) {
    H.seats[i].peer = peer;
    H.seats[i].pid ??= pid;
    H.seats[i].connected = true;
    H.seats[i].heard = Date.now();
    H.seats[i].awaySince = 0;
    if (H.phase === "game") handleEvents(logEntry(H, [gameTime(), JOIN, i]));
  } else if (H.phase === "lobby" && H.seats.length < cap) {
    H.seats.push({ cid, pid, name: name || `Player ${H.seats.length + 1}`, peer, connected: true, heard: Date.now(), awaySince: 0 });
    i = H.seats.length - 1;
    checkMatchFull();
  } else if (H.phase === "race" && H.seats.length < cap && !H.race.over && Date.now() - H.race.startedAt < RACE_FRESH_MS) {
    // Late, but inside the ten minutes a ranked race can be joined.
    H.seats.push({ cid, pid, name: name || `Player ${H.seats.length + 1}`, peer, connected: true, heard: Date.now(), awaySince: 0 });
    H.race.entries.push(blankEntry());
    i = H.seats.length - 1;
  } else {
    refuseGuest(peer, H.phase === "lobby" ? "full" : "started");
    return -1;
  }
  saveParty();
  broadcast();
  return i;
}

function guestGone(peer) {
  forgetPending(peer);
  const i = seatOf(peer);
  if (i < 0) return;
  const seat = H.seats[i];
  seat.peer = null;
  seat.connected = false;
  seat.awaySince = Date.now();
  if (H.phase === "lobby") H.seats.splice(i, 1);
  else if (H.phase === "game") handleEvents(logEntry(H, [gameTime(), LEAVE, i]));
  saveParty();
  broadcast();
}

/* ---- chat and kicking: the host ---- */

let chatRelay = makeChatRelay();

function writeBannedPids() {
  try {
    if (chatRelay.pids.size) sessionStorage.setItem(BANNED_PIDS_KEY, chatRelay.savePids());
    else sessionStorage.removeItem(BANNED_PIDS_KEY);
  } catch {
    // Not remembered: a host reload starts with nobody removed.
  }
}

// A new code or leaving on purpose: nobody stays removed.
function forgetBans() {
  chatRelay.clearPids();
  writeBannedPids();
}

// A host reload that reopens the same code: the saved ids go back in.
function restoreBans() {
  try {
    chatRelay.restorePids(sessionStorage.getItem(BANNED_PIDS_KEY));
  } catch {
    // Nothing kept.
  }
}

// A message from seat i (0 is the host's own): cleaned and rate limited here,
// then sent to every guest, the sender included, and shown on the host.
function hostChat(i, raw) {
  const seat = H?.seats[i];
  if (!seat) return;
  const res = chatRelay.accept(seat.cid || seat.peer || "host", raw);
  if (res.kind === "drop") return;
  if (res.kind === "slow") {
    if (i === 0) chatSlowDown();
    else if (seat.peer) hostConn?.send({ type: "chatSlow" }, seat.peer);
    return;
  }
  // The name is the host's own record of the seat, never the message's.
  const msg = { type: "chat", from: i, name: seat.name, text: res.text };
  H.seats.forEach((s, j) => {
    if (j > 0 && s.peer) hostConn?.send({ ...msg, mine: j === i }, s.peer);
  });
  chatIncoming({ name: seat.name, text: res.text, mine: i === 0 });
}

// Removes a guest: told, dropped, seat freed as when it leaves, and refused
// (peer id and client key) from then on.
function hostKick(i) {
  const seat = H?.seats[i];
  if (!seat || i < 1) return;
  const peer = seat.peer;
  chatRelay.ban(peer, seat.cid, seat.pid);
  writeBannedPids();
  if (peer) {
    hostConn?.send({ type: "kicked" }, peer);
    const link = hostConn?.links.get(peer);
    setTimeout(() => link && hostConn.drop(link), 300);
    guestGone(peer);
  } else {
    // Away already: only the seat goes (in a game it stays, marked away).
    if (H.phase === "lobby") H.seats.splice(i, 1);
    saveParty();
    broadcast();
  }
}

function hostMessage({ message, from }) {
  if (!H || !message || typeof message !== "object") return;
  let i = seatOf(from);
  if (i > 0) H.seats[i].heard = Date.now();
  switch (message.type) {
    case "hello": {
      const pending = pendingGuests.get(from);
      if (message.v !== PROTOCOL_VERSION) {
        forgetPending(from);
        hostConn.send({ type: "reload" }, from);
        break;
      }
      const pid = validPlayerId(message.pid);
      if (pending) {
        forgetPending(from);
        if (chatRelay.isBanned(from, pending.metadata?.cid, pid)) {
          // Refused before it takes a seat: told, dropped, and its peer id banned too.
          chatRelay.ban(from, null, null);
          refuseGuest(from, "kicked");
          break;
        }
        i = seatGuest(from, pending.metadata, pid);
      } else if (i > 0 && chatRelay.isBanned(from, null, pid)) {
        refuseGuest(from, "kicked");
        break;
      }
      if (i > 0 && H.phase === "race") {
        // A guest back after a drop, or joining late: the race it is in.
        hostConn.send(raceStart(), from);
        hostConn.send(raceSnapshot(i), from);
      } else if (i > 0) hostConn.send(snapshot(i), from);
      break;
    }
    case "flip":
      if (i > 0 && Number.isInteger(message.card)) hostFlip(i, message.card);
      break;
    case "progress":
      if (i > 0) hostProgress(i, message);
      break;
    case "chat":
      if (i > 0) hostChat(i, message.text);
      break;
    case "bye":
      guestGone(from);
      break;
    default:
      // ping, and anything unknown, which is never thrown on.
      break;
  }
}

// `online` is a match's own code: used as given and never stored, so the
// player's own host code stays theirs. A match is always a ranked race, with
// this device's race options.
async function startHosting({ online = null, reopen = null } = {}) {
  if (hostConn) return;
  if (!online) cancelSearch();
  role = "host";
  if (reopen) {
    // An online match reopened after a reload: an ordinary party under the
    // match's own code, which never replaces the player's stored host code.
    H ??= loadParty() ?? freshParty();
    H.reopened = true;
    H.code = reopen.code;
    restoreBans();
    H.mode = "race";
    reopenNote = `Reopened your online match: players can rejoin with code ${reopen.code}.`;
  } else if (online) {
    H = freshParty();
    H.online = true;
    H.mode = "race";
    H.code = online;
    forgetBans();
  } else {
    if (!H) {
      H = loadParty();
      // A reload that carries on with the same party and code keeps its bans.
      if (H) restoreBans();
      else {
        H = freshParty();
        forgetBans();
      }
    }
    const stored = store.get(HOST_CODE_KEY);
    H.code ??= isValidCode(stored) ? stored : generateCode();
    store.set(HOST_CODE_KEY, H.code);
    if (resumedParty) reopenNote = `Reopened your game. Players can rejoin with code ${H.code}.`;
  }
  resumedParty = false;
  if (!H.online) autoStarted = true; // only a match that is still forming starts by itself
  showCode(H.code);
  saveParty();
  broadcast();

  hostConn = new Host({ maxGuests: MAX_PLAYERS - 1 });
  hostConn.addEventListener("status", ({ detail }) => {
    if (detail.taken && H?.online) {
      matchFailed("That match's code was taken. Search again.");
      return;
    }
    if (detail.taken && H?.reopened) {
      // The old page's id can linger at the broker for a moment: same code, again.
      if (reopenTries++ >= REOPEN_TRIES) {
        hostLeave();
        showChoose();
        renderStatus({ status: "error", message: "Could not reopen your online match. Search again." });
      } else {
        stopHosting();
        renderStatus({ status: "connecting" });
        setTimeout(() => role === "host" && H?.reopened && startHosting({ reopen: { code: H.code } }), REOPEN_RETRY_MS);
      }
      return;
    }
    if (detail.taken && Date.now() < reopenUntil) {
      // A reload: the old page's id can linger at the broker. Same code, again.
      stopHosting();
      setTimeout(() => role === "host" && H && !hostConn && startHosting(), REOPEN_RETRY_MS);
      return;
    }
    if (detail.taken && !retriedTaken) {
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") {
      retriedTaken = false;
      reopenTries = 0;
    }
    renderStatus(detail);
  });
  hostConn.addEventListener("join", ({ detail }) => guestJoined(detail.id, detail.metadata));
  hostConn.addEventListener("leave", ({ detail }) => guestGone(detail.id));
  hostConn.addEventListener("message", ({ detail }) => hostMessage(detail));
  hostTimers = [setInterval(hostTick, 100), setInterval(broadcast, 50)];
  if (H.online) {
    autoStarted = false;
    hostWaitTimer = setTimeout(matchHostTimeout, MATCH_HOST_WAIT_MS);
  }

  try {
    await hostConn.start(H.code);
  } catch {
    renderStatus({ status: "error", message: "Could not load pairing. Check your connection." });
  }
}

function stopHosting(linger = false) {
  clearTimeout(hostWaitTimer);
  clearTimeout(hostStartTimer);
  hostTimers.forEach(clearInterval);
  hostTimers = [];
  hostConn?.close({ linger });
  hostConn = null;
  for (const peer of [...pendingGuests.keys()]) forgetPending(peer);
}

async function restartWithFreshCode({ manual = false } = {}) {
  if (H?.online || H?.reopened) return;
  reopenNote = "";
  stopHosting();
  store.remove(HOST_CODE_KEY);
  if (H) H.code = null;
  if (manual) forgetBans();
  await startHosting();
}

function showCode(code) {
  const link = joinLink(code);
  $("partyCode").textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
  $("partyLink").textContent = link.replace(/^https?:\/\//, "");
  $("partyLink").href = link;
  $("partyQr").innerHTML = qrToSvg(link);
}

function hostStartGame() {
  if (!H || H.phase === "game" || H.seats.length < 2) return;
  const seed = newSeed(H.options.difficulty, H.options.pack);
  const setup = { seed, turn: H.options.turn, limit: 0, players: H.seats.map((s) => s.name) };
  H.game = { setup, state: createGame(setup), log: [], startEpoch: Date.now(), at: new Date().toISOString() };
  H.count += 1;
  H.phase = "game";
  H.caption = `${H.seats[0].name} goes first.`;
  H.pulse = null;
  H.showing = null;
  H.replay = null;
  saveParty();
  broadcast();
}

// Back to the lobby with the same players, for another game.
function hostAgain() {
  if (!H) return;
  H.seats = H.seats.filter((s, i) => i === 0 || s.connected);
  if (H.race) H.lastUnranked = !H.race.ranked;
  stopRaceLocal();
  H.phase = "lobby";
  H.game = null;
  H.race = null;
  saveParty();
  broadcast();
}

let leaveArmed = 0;
function hostLeave() {
  if ((H?.phase === "game" || (H?.phase === "race" && !H.race.over)) && Date.now() - leaveArmed > 3000) {
    leaveArmed = Date.now();
    $("partyLeaveLabel").textContent = "Tap again to end the party";
    $("raceLeaveLabel").textContent = "Tap again to end the race";
    setTimeout(() => {
      $("partyLeaveLabel").textContent = "Leave";
      $("raceLeaveLabel").textContent = "Leave";
    }, 3000);
    return;
  }
  const racing = H?.phase === "race";
  stopRaceLocal({ abandon: true });
  hostConn?.send({ type: "bye" });
  stopHosting(true);
  H = null;
  role = null;
  onlineMatch = null;
  reopenNote = "";
  forgetMatch();
  chatRelay = makeChatRelay();
  forgetBans();
  chatReset();
  try {
    sessionStorage.removeItem(PARTY_KEY);
  } catch {
    // Nothing kept.
  }
  wakeLock(false);
  racing ? goHome() : showChoose();
}

/* ---- races: the host ---- */

let starting = false;

const raceTotal = () => H.race.total;

// What every guest is told when a race begins, or when one joins it late.
function raceStart() {
  const r = H.race;
  const left = Math.max(0, r.startedAt + COUNTDOWN_MS - Date.now());
  return {
    type: "race_start",
    n: r.n,
    ranked: r.ranked,
    ...(r.ranked ? { race_id: r.id } : { seed: r.seed }),
    difficulty: r.options.difficulty,
    pack: r.options.pack,
    turn: r.options.turn,
    limit: r.options.limit,
    startIn: left,
  };
}

function raceSnapshot(you) {
  const r = H.race;
  return {
    type: "race",
    n: r.n,
    ranked: r.ranked,
    over: r.over,
    you,
    total: r.total,
    players: H.seats.map((s, i) => ({ name: s.name, connected: s.connected, ...r.entries[i] })),
  };
}

async function hostStartRace() {
  if (!H || H.phase !== "lobby" || starting) return;
  H.seats = H.seats.filter((s, i) => i === 0 || s.connected);
  if (H.seats.length < 2) return;
  autoStarted = true;
  clearTimeout(hostWaitTimer);
  clearTimeout(hostStartTimer);
  starting = true;
  broadcast();
  const o = { ...H.options };
  let run = null;
  let seed = null;
  let raceId = null;
  try {
    const r = await api.startRun({ difficulty: o.difficulty, pack: o.pack, turn: o.turn, limit: o.limit, race: true });
    seed = parseSeed(r.seed);
    raceId = r.race_id;
    if (seed && isRaceId(raceId) && r.run_id) run = { id: r.run_id };
    else seed = null;
  } catch {
    // Offline, refused, or the migration is not applied: an unranked race.
  }
  starting = false;
  if (!H || H.phase !== "lobby" || role !== "host") return;
  // Anyone who left while the server was asked is not in the race.
  H.seats = H.seats.filter((s, i) => i === 0 || s.connected);
  if (H.seats.length < 2) {
    broadcast();
    return;
  }

  const ranked = Boolean(run);
  seed ??= newSeed(o.difficulty, o.pack);
  H.count += 1;
  H.lastUnranked = false;
  H.race = {
    n: H.count,
    ranked,
    id: ranked ? raceId : null,
    seed: seed.text,
    options: { difficulty: seed.difficulty, pack: seed.pack, turn: o.turn, limit: o.limit },
    total: DIFFICULTIES[seed.difficulty].pairs,
    startedAt: Date.now(),
    over: false,
    entries: H.seats.map(() => blankEntry()),
  };
  H.phase = "race";
  saveParty();
  hostConn?.send(raceStart());
  launchRace({
    n: H.race.n,
    ranked,
    startIn: COUNTDOWN_MS,
    getRun: async () => ({ seed: seed.text, run, turn: o.turn, limit: o.limit }),
  });
  broadcast();
}

// A player's progress, from a guest or from the host's own game.
function hostProgress(i, m) {
  if (H?.phase !== "race" || !H.race || i >= H.race.entries.length) return;
  const p = cleanProgress(m, raceTotal());
  if (!p || p.n !== H.race.n) return;
  if (!applyProgress(H.race.entries[i], p)) return;
  checkRaceOver();
  broadcast();
}

function checkRaceOver() {
  const r = H.race;
  if (r.over) return;
  if (allDone(H.seats, r.entries, Date.now())) {
    r.over = true;
    broadcast();
  }
}

function hostEndRace() {
  if (H?.phase !== "race" || H.race.over) return;
  H.race.over = true;
  broadcast();
}

/* ---- guest ---- */

let guest = null;
let guestCode = "";
let lastHeard = 0;
let staleTimer = null;
let rejoin = null; // { since, n, timer } while the host is being retried

// A snapshot is input from another device: checked before it is drawn.
function cleanSnapshot(m) {
  if (m.phase !== "lobby" && m.phase !== "game" && m.phase !== "over") return null;
  if (!Array.isArray(m.players) || !m.players.length || m.players.length > MAX_PLAYERS) return null;
  const players = m.players.map((p, i) => ({
    name: cleanText(p?.name, 20) || `Player ${i + 1}`,
    connected: p?.connected === true,
    score: Math.max(0, Math.floor(Number(p?.score) || 0)),
    pairs: Math.max(0, Math.floor(Number(p?.pairs) || 0)),
  }));
  const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : lo);
  const snap = {
    phase: m.phase,
    game: int(m.game, 0, 1e6),
    you: int(m.you, 0, players.length - 1),
    players,
    mode: m.mode === "race" ? "race" : "turns",
    options: { difficulty: cleanDifficulty(m.options?.difficulty), pack: cleanPack(m.options?.pack), turn: cleanTurn(m.options?.turn), limit: cleanLimit(m.options?.limit) },
    current: int(m.current, -1, players.length - 1),
    caption: cleanText(m.caption, 120),
    turnMs: int(m.turnMs, 0, Math.max(...TURN_LIMITS) * 1000),
    turnLeft: int(Math.round(Number(m.turnLeft) || 0), 0, 60000),
    shape: null,
    status: [],
    faces: {},
    pulse: null,
    results: null,
    replay: null,
  };
  if (m.phase === "game") {
    const d = Object.values(DIFFICULTIES).find((x) => x.pairs * 2 === m.shape?.count && x.cols === m.shape?.cols);
    if (!d || !Array.isArray(m.status) || m.status.length !== d.pairs * 2) return null;
    snap.shape = { count: d.pairs * 2, cols: d.cols, rows: d.rows };
    snap.status = m.status.map((s) => (s === UP || s === MATCHED ? s : DOWN));
    for (const [k, tile] of Object.entries(m.faces ?? {})) {
      const i = Number(k);
      if (Number.isInteger(i) && i >= 0 && i < snap.status.length && ALL_TILES.includes(tile)) snap.faces[i] = tile;
    }
    if (m.pulse && Number.isInteger(m.pulse.n) && Array.isArray(m.pulse.cards) && (m.pulse.kind === "match" || m.pulse.kind === "miss")) {
      snap.pulse = { n: m.pulse.n, kind: m.pulse.kind, cards: m.pulse.cards.filter((c) => Number.isInteger(c) && c >= 0 && c < snap.status.length).slice(0, 2) };
    }
  }
  if (m.phase === "over") {
    snap.replay = cleanReplay(m.replay);
    snap.results = Array.isArray(m.results)
      ? m.results.slice(0, MAX_PLAYERS).map((r, i) => ({
          name: players[i]?.name ?? `Player ${i + 1}`,
          score: Math.max(0, Math.floor(Number(r?.score) || 0)),
          pairs: Math.max(0, Math.floor(Number(r?.pairs) || 0)),
        }))
      : [];
  }
  return snap;
}

// Joining follows docs/CFTURN-p2p-spec.md: a direct, STUN only attempt first,
// and if that reports unreachable, one more attempt through the Cloudflare
// relay. The guest stays "connecting" across the switch. A relay that cannot
// be had (switched off, rate limited, offline) ends in the same unreachable
// message as the STUN only build.
let mode = "direct"; // "direct" | "relay"
let attemptId = 0;
let viaRelay = false;
let prefetch = null;
let prefetchTimer = null;

// sessionStorage: the code that last needed the relay, so a reconnect in this
// tab goes straight to it instead of failing the direct path for 15 seconds.
const session = {
  set(value) {
    try {
      sessionStorage.setItem(RELAY_KEY, value);
    } catch {
      // Not remembered: the next reconnect tries direct first.
    }
  },
  get() {
    try {
      return sessionStorage.getItem(RELAY_KEY);
    } catch {
      return null;
    }
  },
  remove() {
    try {
      sessionStorage.removeItem(RELAY_KEY);
    } catch {
      // Nothing to forget.
    }
  },
};

// `forceRelay` skips the direct attempt, for testing from the console.
async function join(input, { forceRelay = false, online = null } = {}) {
  if (!online) {
    cancelSearch();
    onlineMatch = null;
  }
  clearTimeout(joinRetryTimer);
  const code = normaliseCode(input);
  if (!isValidCode(code)) {
    renderStatus({ status: "error", message: `A code is ${CODE_LENGTH} characters.` });
    return;
  }
  guestCode = code;
  role = "guest";

  if (!$("partyChoose").hidden) $("partyStatus").textContent = "Connecting.";
  // Skip the direct attempt if this code needed the relay last time.
  await attempt(forceRelay || session.get() === code ? "relay" : "direct");
}

async function attempt(next) {
  const id = ++attemptId;
  const code = guestCode;
  mode = next;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined: STUN only
  if (mode === "relay") {
    if (!$("partyChoose").hidden) renderStatus({ status: "connecting", relay: true });
    const pending = prefetch;
    prefetch = null;
    iceServers = await (pending || getRelayIceServers());
    if (id !== attemptId || role !== "guest") return; // left, or superseded
    if (!iceServers) {
      // Relay unavailable: reported exactly as the STUN only build does.
      if (rejoin) nextRejoin();
      else renderStatus({ status: "unreachable", relay: true });
      return;
    }
  }

  guest = new Guest();
  const mine = guest;
  guest.addEventListener("status", ({ detail }) => {
    if (guest !== mine) return;
    onGuestStatus(mine, { ...detail, relay: mode === "relay" });
  });
  guest.addEventListener("message", ({ detail: { message } }) => {
    if (guest !== mine) return;
    lastHeard = Date.now();
    if (!message || typeof message !== "object") return;
    if (message.type === "state" && message.v !== PROTOCOL_VERSION) {
      // A host on another version: its messages are not read.
      renderStatus({ status: "error", message: UPDATED_TEXT });
    } else if (message.type === "state") {
      const snap = cleanSnapshot(message);
      if (snap) {
        // The host is back in the lobby: the race is over for everyone.
        if (snap.phase === "lobby" && myRace) stopRaceLocal();
        renderParty(snap);
      }
    } else if (message.type === "race_start") {
      const start = cleanRaceStart(message);
      if (start && start.n !== myRace?.n) guestRace(start);
    } else if (message.type === "race") {
      const snap = cleanRaceSnapshot(message);
      if (snap && snap.n === myRace?.n) renderRace(snap);
    } else if (message.type === "chat") {
      const text = cleanChat(message.text);
      if (text !== null) chatIncoming({ name: cleanText(message.name, 20) || "Player", text, mine: message.mine === true });
    } else if (message.type === "chatSlow") chatSlowDown();
    else if (message.type === "kicked") onKicked();
    else if (message.type === "full") {
      haltGuest(mine);
      renderStatus({ status: "error", message: "This game is full." });
    } else if (message.type === "started") {
      haltGuest(mine);
      renderStatus({ status: "error", message: "That game has already started. Join when it is back in the lobby. A race can be joined for ten minutes." });
    } else if (message.type === "reload") {
      haltGuest(mine);
      renderStatus({ status: "error", message: UPDATED_TEXT });
    } else if (message.type === "host-reload") startRejoin(mine);
    else if (message.type === "bye") onHostLeft();
  });

  if (mode === "direct" && !$("partyChoose").hidden) $("partyStatus").textContent = "Connecting.";
  const name = onlineMatch ? cleanText(getSettings().name, 20) : cleanText($("joinName").value, 20) || getSettings().name || "";
  try {
    await guest.connect(code, { cid: clientId(), name }, {
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    store.set(LAST_CODE_KEY, code);
  } catch {
    if (guest !== mine) return;
    if (rejoin) nextRejoin();
    else renderStatus({ status: "error", message: "Could not load pairing. Check your connection." });
  }
  clearInterval(staleTimer);
  staleTimer = setInterval(() => {
    if (guest?.status !== "connected") return;
    guest.send({ type: "ping" });
    // Said again every second, so progress lost in a drop is not lost for good.
    if (myRace?.last) guest.send(myRace.last);
    const quiet = Date.now() - lastHeard;
    $("partyStale").hidden = quiet < STALE_MS;
    // No state for a while: the host is gone, whatever the link says.
    if (quiet > HOST_STALE_MS) startRejoin(guest);
  }, 1000);
}

function onGuestStatus(mine, detail) {
  if (mine.halted) return;
  if (detail.status === "connected") {
    rejoin = null;
    lastHeard = Date.now();
  }
  // Rejoining: a missing host has not re-registered yet, so keep trying.
  if (rejoin && (detail.status === "error" || detail.status === "unreachable")) {
    nextRejoin();
    return;
  }
  if (rejoin && detail.status === "dropped") {
    startRejoin(mine);
    return;
  }
  // A match's host may not have reached the broker yet: try again for a while.
  if (onlineMatch && detail.status === "error" && detail.type === "peer-unavailable" && performance.now() - onlineMatch.since < MATCH_JOIN_FOR_MS) {
    renderStatus({ status: "connecting" });
    clearTimeout(joinRetryTimer);
    joinRetryTimer = setTimeout(() => {
      if (role === "guest" && guest === mine) attempt("direct");
    }, MATCH_JOIN_RETRY_MS);
    return;
  }

  if (detail.status === "connecting" && mode === "direct") {
    // Warm the relay credentials while a slow direct attempt is still running.
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest === mine && mine.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  } else if (detail.status !== "connecting") {
    clearTimeout(prefetchTimer);
  }

  // The direct path failed: one retry through the relay, never more. The
  // user sees "connecting" throughout, never this unreachable.
  if (detail.status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  renderStatus(detail);
  if (detail.status === "connected") {
    prefetch = null;
    if (detail.relay) session.set(guestCode);
    else session.remove();
    // A relay attempt keeps the STUN entries, so a direct pair can still win.
    if (detail.relay) {
      isRelayed(mine.link).then((yes) => {
        if (guest !== mine || mine.status !== "connected") return;
        viaRelay = yes;
        renderStatus({ status: "connected", relay: yes });
      });
    }
  }
  // Back by itself after a drop; never after unreachable at the first join,
  // since the network has not changed.
  if (detail.status === "dropped") startRejoin(mine);
}

// Stops a guest for good: a refusal from the host is not to be retried.
function haltGuest(mine) {
  mine.halted = true;
  stopRejoin();
  if (guest === mine) mine.close();
}

function stopRejoin() {
  if (rejoin) clearTimeout(rejoin.timer);
  rejoin = null;
}

// The host is gone (reloading, dropped or silent): hang up and retry the
// same code with backoff for a couple of minutes.
function startRejoin(mine) {
  if (role !== "guest" || guest !== mine || mine.halted) return;
  if (!rejoin) rejoin = { since: Date.now(), n: 0, timer: null };
  guest = null;
  mine.close();
  renderStatus({ status: "dropped" });
  nextRejoin();
}

function nextRejoin() {
  const r = rejoin;
  if (!r || role !== "guest") return;
  clearTimeout(r.timer);
  if (Date.now() - r.since > REJOIN_WINDOW_MS) {
    rejoinGiveUp();
    return;
  }
  const delay = REJOIN_DELAYS[Math.min(r.n, REJOIN_DELAYS.length - 1)];
  r.n += 1;
  r.timer = setTimeout(() => rejoin === r && role === "guest" && join(guestCode, { online: onlineMatch }), delay);
}

// Leaves for the normal error and retry, never a frozen board.
function guestFailed(message) {
  const code = guestCode;
  rejoin = null;
  if (onlineMatch) {
    matchFailed(message);
    return;
  }
  guestLeave();
  showChoose();
  $("joinCode").value = code;
  renderStatus({ status: "error", message });
}

function rejoinGiveUp() {
  guestFailed("Could not reach the host. Check the code and try again.");
}

// The host left on purpose.
function onHostLeft() {
  guestFailed("Host left the game.");
}

function onKicked() {
  guestLeave();
  showChoose(); // also after a race, which leaves for the home card
  renderStatus({ status: "error", message: "The host removed you from the game." });
}

function guestLeave() {
  stopRejoin();
  chatReset();
  forgetMatch();
  clearTimeout(joinRetryTimer);
  onlineMatch = null;
  const racing = Boolean(myRace);
  stopRaceLocal({ abandon: true });
  attemptId++;
  clearTimeout(prefetchTimer);
  prefetch = null;
  guest?.leave();
  guest = null;
  role = null;
  clearInterval(staleTimer);
  store.remove(LAST_CODE_KEY);
  session.remove();
  wakeLock(false);
  racing ? goHome() : showChoose();
}

// Back to the solo card, with any saved solo game ready to resume.
const goHome = () => document.dispatchEvent(new CustomEvent("memy:home"));

/* ---- races: both ends ---- */

const isRaceId = (v) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);

let myRace = null; // this device's part: { n, ranked, state, until, getRun, run, ready, error, last }
let raceSnap = null; // the latest standings
let raceTimer = null;

// A race starts here: the countdown runs while this device gets its own
// board (the host already has it). `getRun` resolves to
// { seed, run, turn, limit }; it throws, with a reason to show, if a ranked
// guest cannot be given a run.
function launchRace({ n, ranked, startIn, getRun }) {
  clearInterval(raceTimer);
  // A solo game on screen is kept, not lost, by pausing it.
  pause();
  raceSnap = null;
  myRace = { n, ranked, state: "count", until: performance.now() + startIn, getRun, run: null, ready: false, error: "", last: null };
  showView("party");
  fetchRun();
  raceTimer = setInterval(raceTick, 100);
  renderRacePanel();
}

async function fetchRun() {
  const mine = myRace;
  mine.error = "";
  mine.ready = false;
  renderRacePanel();
  try {
    mine.run = await mine.getRun();
    mine.ready = true;
  } catch (err) {
    if (myRace !== mine) return;
    mine.error = raceErrorText(err);
  }
  if (myRace === mine) raceTick();
}

function raceErrorText(err) {
  switch (err?.code) {
    case "race_full":
      return "That race is full: four players at most.";
    case "race_over":
      return "That race started more than ten minutes ago, so it can no longer be joined.";
    case "no_race":
      return "The server does not know that race.";
    case "offline":
      return "Joining a ranked race needs a connection.";
    default:
      return err?.message || "Could not join the ranked race.";
  }
}

function raceTick() {
  const mine = myRace;
  if (!mine || mine.state !== "count") return;
  if (mine.ready && performance.now() >= mine.until) {
    clearInterval(raceTimer);
    mine.state = "play";
    const { seed, run, turn, limit } = mine.run;
    startRaceGame({ seed, turn, limit, run, onProgress: myProgress });
    renderRacePanel();
    return;
  }
  renderRacePanel();
}

// This player's game reporting in: to the host's standings directly, or over
// the channel.
function myProgress(p) {
  const mine = myRace;
  if (!mine || mine.state !== "play") return;
  const msg = { type: "progress", n: mine.n, ...p };
  mine.last = msg;
  if (role === "host") hostProgress(0, msg);
  else guest?.send(msg);
}

// The host's start has arrived at a guest.
function guestRace(start) {
  const ranked = start.ranked;
  launchRace({
    n: start.n,
    ranked,
    startIn: start.startIn,
    getRun: ranked
      ? async () => {
          const r = await api.joinRace(start.raceId);
          const seed = parseSeed(r.seed);
          if (!seed) throw new Error("The server sent a board this version cannot deal.");
          return { seed: seed.text, run: { id: r.run_id }, turn: cleanTurn(r.turn), limit: cleanLimit(r.limit) };
        }
      : async () => ({ seed: start.seed, run: null, turn: start.turn, limit: start.limit }),
  });
}

// The race is over for this device, or it left: the standings go, a game in
// play carries on as an ordinary one (or is dropped, on leaving).
function stopRaceLocal({ abandon = false } = {}) {
  clearInterval(raceTimer);
  const had = myRace;
  myRace = null;
  raceSnap = null;
  $("raceBar").hidden = true;
  $("resultRace").hidden = true;
  if (had || abandon) endRace({ abandon });
}

const STATE_TEXT = { joining: "getting ready", playing: "playing", done: "finished", time: "time up", quit: "stopped" };

function racePlayersHtml(snap) {
  return rankPlayers(snap.players)
    .map(({ index, rank }) => {
      const p = snap.players[index];
      const bits = [];
      if (index === snap.you) bits.push("you");
      if (index === 0) bits.push("host");
      if (!p.connected && !FINISHED.has(p.state)) bits.push("away");
      const detail =
        p.state === "joining"
          ? STATE_TEXT.joining
          : `${p.score} · ${p.pairs}/${snap.total} pairs${FINISHED.has(p.state) ? ` · ${STATE_TEXT[p.state]}${p.state === "done" ? ` in ${formatTime(p.ms)}` : ""}` : ""}`;
      const classes = [index === snap.you ? "me" : "", p.connected || FINISHED.has(p.state) ? "" : "away", snap.over && rank === 1 ? "lead" : ""].filter(Boolean).join(" ");
      return `<li class="${classes}"><span class="pl-name">${rank}. ${escapeHtml(p.name)}${bits.length ? ` <small>(${bits.join(", ")})</small>` : ""}</span><span class="pl-score">${detail}${snap.over ? "" : kickButton(index, p.name)}</span></li>`;
    })
    .join("");
}

// Draws the standings wherever they show: the race panel, the strip over
// the board, and under the result. On both ends.
function renderRace(snap) {
  raceSnap = snap;
  chatRoster(snap.players.map((p) => p.name), snap.you);
  const html = racePlayersHtml(snap);
  setHtml($("raceMini"), html);
  setHtml($("raceResult"), html);
  $("raceBarChip").textContent = snap.ranked ? "Ranked race" : "Unranked race";
  $("raceResultChip").textContent = snap.ranked ? "Ranked race" : "Unranked race";
  // Shown only while a game of this race is the one on screen.
  $("raceBar").hidden = !(myRace?.state === "play");
  renderRacePanel();
}

function renderRacePanel() {
  if (currentView() !== "party" || !myRace) return;
  showPanel("partyRace");
  const host = role === "host";
  document.querySelectorAll("#party .host-only").forEach((el) => (el.hidden = !host));
  document.querySelectorAll("#party .guest-only").forEach((el) => (el.hidden = host));

  const snap = raceSnap;
  const over = snap?.over === true;
  const left = Math.max(0, myRace.until - performance.now());
  $("raceTitle").textContent = over ? "Final standings" : "Race";
  $("raceChip").textContent = myRace.ranked ? "Ranked" : "Unranked, not scored";
  $("raceChip").classList.toggle("muted", !myRace.ranked);
  $("raceCount").textContent = myRace.error
    ? ""
    : myRace.state === "count"
      ? left > 0
        ? `Starting in ${Math.ceil(left / 1000)}.`
        : "Getting your board."
      : over
        ? "The race is over."
        : "The race is on.";
  $("raceNote").textContent =
    myRace.error ||
    (myRace.ranked ? "" : "This race is Unranked: the game server could not be reached, so nothing goes on the leaderboard.");
  $("raceNote").classList.toggle("error", Boolean(myRace.error));
  $("raceRetryBtn").hidden = !myRace.error;
  setHtml($("raceStandings"), snap ? racePlayersHtml(snap) : "");
  $("raceBoardBtn").hidden = myRace.state !== "play";
  $("raceEndBtn").hidden = !host || over;
  $("raceAgainBtn").hidden = !host || !over;
}

/* ---- online matches ---- */

// "Find a match" queues this device with strangers who chose the same size.
// The server names one of them the host and gives everyone the host's code and
// options; from there it is an ordinary race, ranked like any other, since
// each player's game is started and submitted as always.

let search = null; // the running MatchSearch
let onlineMatch = null; // { size, players, settings, since }, once matched
let autoStarted = false;
let hostWaitTimer = null; // host: the 30 second wait for the others
let hostStartTimer = null;
let joinRetryTimer = null; // guest: the next try while the host registers

// The options this device would host with, as short text for the others.
function matchSettings() {
  const o = hostOptions();
  return {
    mode: "Race (ranked)",
    board: DIFFICULTIES[o.difficulty].label,
    pictures: PACKS[o.pack].label,
    turn: o.turn ? `${o.turn} s turns` : "untimed turns",
    clock: o.limit ? `${GAME_LIMIT_LABELS[o.limit]} game clock` : "no game clock",
  };
}

function showSearch({ title, info = "", cancel = "Cancel", again = false }) {
  showView("party");
  showPanel("partySearch");
  $("searchTitle").textContent = title;
  $("searchInfo").textContent = info;
  $("searchCancelLabel").textContent = cancel;
  $("searchAgainBtn").hidden = !again;
}

function cancelSearch() {
  search?.cancel();
  search = null;
}

function startSearch() {
  if (role) return;
  cancelSearch();
  onlineMatch = null;
  const size = Math.max(2, Math.min(MAX_PLAYERS, Number($("matchSize").value) || 2));
  store.set(MATCH_SIZE_KEY, String(size));
  $("partyStatus").textContent = "";
  $("partyStatus").classList.remove("error");
  showSearch({ title: "Searching for players... 0:00" });
  const s = new MatchSearch({
    clientKey: clientKey(),
    size,
    code: generateCode(), // fresh: the player's own host code is left alone
    name: getSettings().name ?? "",
    settings: matchSettings(),
  });
  search = s;
  s.addEventListener("status", ({ detail }) => {
    if (s !== search) return;
    const others = Math.max(0, detail.searching - 1);
    showSearch({
      title: `Searching for players... ${formatWait(detail.waitedMs)}`,
      info: detail.searching > 0 ? `${others} other${others === 1 ? "" : "s"} searching for a ${size} player match.` : "",
    });
  });
  s.addEventListener("matched", ({ detail }) => {
    if (s !== search) return;
    search = null;
    onMatched(detail);
  });
  s.addEventListener("error", ({ detail }) => {
    if (s !== search) return;
    search = null;
    showSearch({ title: "Could not find a match", info: detail.message, again: true });
  });
  s.start();
}

function cleanMatchSettings(value) {
  const out = {};
  for (const [k, v] of Object.entries(value ?? {}).slice(0, 8)) {
    if (typeof v === "string") out[k] = v.slice(0, 40);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

function rememberMatch(role, code) {
  try {
    sessionStorage.setItem(ONLINE_KEY, JSON.stringify({ role, code, size: onlineMatch.size, players: onlineMatch.players, settings: onlineMatch.settings, at: Date.now() }));
  } catch {
    // Not kept: a reload ends the match, as before.
  }
}

function forgetMatch() {
  try {
    sessionStorage.removeItem(ONLINE_KEY);
  } catch {
    // Nothing kept.
  }
}

// What a reload should reopen, or null: the match is dropped when it is
// unreadable or more than 15 minutes old.
function savedMatch() {
  let raw = null;
  try {
    raw = JSON.parse(sessionStorage.getItem(ONLINE_KEY) ?? "null");
  } catch {
    // Unreadable.
  }
  const fresh = raw && (raw.role === "host" || raw.role === "guest") && isValidCode(raw.code) && Date.now() - Number(raw.at) < ONLINE_FRESH_MS && Date.now() >= Number(raw.at) - 60000;
  if (!fresh) {
    forgetMatch();
    return null;
  }
  return {
    role: raw.role,
    code: raw.code,
    match: {
      size: Math.max(2, Math.min(MAX_PLAYERS, Number(raw.size) || 2)),
      players: (Array.isArray(raw.players) ? raw.players : []).slice(0, MAX_PLAYERS).map((p) => ({ name: cleanText(p?.name, 20), host: p?.host === true })),
      settings: cleanMatchSettings(raw.settings),
      since: performance.now(),
    },
  };
}

function onMatched(detail) {
  onlineMatch = {
    size: Math.max(2, Math.min(MAX_PLAYERS, Number(detail.size) || 2)),
    players: (Array.isArray(detail.players) ? detail.players : []).slice(0, MAX_PLAYERS).map((p) => ({ name: cleanText(p?.name, 20), host: p?.host === true })),
    settings: cleanMatchSettings(detail.settings),
    since: performance.now(),
  };
  const names = onlineMatch.players.map((p) => p.name || "Player").join(", ");
  showSearch({ title: "Match found", info: `${names}. Connecting to the host.`, cancel: "Leave" });
  rememberMatch(detail.role === "host" ? "host" : "guest", detail.code);
  if (detail.role === "host") startHosting({ online: detail.code });
  else join(detail.code, { online: onlineMatch });
}

// "Match found": who is in, and the host's rules.
function renderMatchFound() {
  const box = $("matchFound");
  if (reopenNote && role === "host") {
    box.hidden = false;
    box.textContent = reopenNote;
    return;
  }
  box.hidden = !onlineMatch;
  if (!onlineMatch) return;
  const names = onlineMatch.players.map((p) => `${p.name || "Player"}${p.host ? " (host)" : ""}`).join(", ");
  const rules = Object.values(onlineMatch.settings).join(", ");
  box.textContent = `Online match. ${names}.${rules ? ` The host's rules: ${rules}.` : ""}`;
}

// Back to the search screen with a reason.
function matchFailed(message) {
  if (role === "host") hostLeave();
  else guestLeave();
  showSearch({ title: "Could not start the match", info: message, again: true });
}

// Host: everyone the match promised is in; the race starts a moment later.
function checkMatchFull() {
  if (!H?.online || role !== "host" || autoStarted || !onlineMatch) return;
  if (H.seats.length >= onlineMatch.size) {
    clearTimeout(hostStartTimer);
    hostStartTimer = setTimeout(() => H?.phase === "lobby" && hostStartRace(), MATCH_START_DELAY_MS);
  }
}

function matchHostTimeout() {
  if (!H?.online || role !== "host" || autoStarted || H.phase !== "lobby") return;
  if (H.seats.filter((s, i) => i > 0 && s.connected).length > 0) hostStartRace();
  else matchFailed("Nobody joined this match.");
}

function cancelOnline() {
  if (role === "host") hostLeave();
  else if (role === "guest") guestLeave();
  else {
    cancelSearch();
    onlineMatch = null;
    showChoose();
  }
}

/* ---- the choose panel ---- */

function showChoose() {
  showView("party");
  showPanel("partyChoose");
  $("partyStatus").textContent = navigator.onLine === false ? "Party games need a connection to pair." : "";
  $("partyStale").hidden = true;
  if (!$("joinName").value) $("joinName").value = getSettings().name ?? "";
}

export function openParty() {
  if (!role) {
    showChoose();
    return;
  }
  showView("party");
  if (role === "host") broadcast();
  else if (myRace) renderRacePanel();
}

// Picks a party back up on load: a host's game in this tab, or a join link.
// True when the page opens on the party.
export function resumeParty() {
  const code = normaliseCode(new URLSearchParams(location.search).get("id"));
  if (location.pathname === "/join") {
    history.replaceState(null, "", "/");
    showChoose();
    $("joinCode").value = code;
    if (isValidCode(code)) join(code);
    return true;
  }
  // An online match reopens as an ordinary party: the host under the same
  // code, a guest back on it. Never a new search.
  const match = savedMatch();
  if (match?.role === "host") {
    showView("party");
    startHosting({ reopen: { code: match.code } });
    return true;
  }
  if (match) {
    onlineMatch = match.match;
    showView("party");
    join(match.code, { online: onlineMatch });
    return true;
  }
  let saved = (() => {
    try {
      return sessionStorage.getItem(PARTY_KEY);
    } catch {
      return null;
    }
  })();
  if (saved) {
    let at = NaN;
    try {
      at = JSON.parse(saved).at;
    } catch {
      at = NaN;
    }
    if (!partyFresh(at)) {
      // Too old to reopen: forgotten.
      forgetBans();
      try {
        sessionStorage.removeItem(PARTY_KEY);
      } catch {
        // Nothing kept.
      }
      saved = null;
    }
  }
  if (saved) {
    resumedParty = true;
    reopenUntil = Date.now() + REOPEN_RETRY_MS * REOPEN_TRIES;
    showView("party");
    startHosting();
    return true;
  }
  return false;
}

export function initParty({ board: b, replayer: r }) {
  board = b;
  replayer = r;
  const remembered = store.get(LAST_CODE_KEY) ?? "";
  if (remembered) $("joinCode").value = remembered;

  $("hostBtn").addEventListener("click", () => startHosting());
  const sizes = $("matchSize");
  for (let n = 2; n <= MAX_PLAYERS; n++) sizes.append(new Option(`${n} players`, String(n)));
  const savedSize = Number(store.get(MATCH_SIZE_KEY));
  sizes.value = savedSize >= 2 && savedSize <= MAX_PLAYERS ? String(savedSize) : "2";
  $("matchBtn").addEventListener("click", startSearch);
  $("searchCancelBtn").addEventListener("click", cancelOnline);
  $("reloadBtn").addEventListener("click", () => window.location.reload());
  initChat({
    send: (text) => (role === "host" ? hostChat(0, text) : role === "guest" && guest?.send({ type: "chat", text })),
  });
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.("[data-kick]");
    if (!btn || role !== "host" || !H) return;
    const seat = H.seats[Number(btn.dataset.kick)];
    if (!seat || !window.confirm(`Remove ${seat.name}?`)) return;
    const i = H.seats.indexOf(seat); // the list may have moved meanwhile
    if (i > 0) hostKick(i);
  });
  $("searchAgainBtn").addEventListener("click", () => {
    if (role === "host") hostLeave();
    else if (role === "guest") guestLeave();
    startSearch();
  });
  // Leaving the party screen ends a search.
  document.addEventListener("memy:view", ({ detail }) => detail !== "party" && cancelSearch());
  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("joinCode").value);
  });
  $("partyStartBtn").addEventListener("click", () => (H?.mode === "race" ? hostStartRace() : hostStartGame()));
  $("pMode").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-gamemode]");
    if (!btn || role !== "host" || H?.phase !== "lobby") return;
    H.mode = btn.dataset.gamemode === "race" ? "race" : "turns";
    saveParty();
    broadcast();
  });
  $("raceBoardBtn").addEventListener("click", () => showRaceBoard());
  $("raceRetryBtn").addEventListener("click", () => myRace?.error && fetchRun());
  $("raceAgainBtn").addEventListener("click", hostAgain);
  let endArmed = 0;
  $("raceEndBtn").addEventListener("click", () => {
    if (Date.now() - endArmed > 3000) {
      endArmed = Date.now();
      $("raceEndLabel").textContent = "Tap again to end the race";
      setTimeout(() => ($("raceEndLabel").textContent = "End race"), 3000);
      return;
    }
    $("raceEndLabel").textContent = "End race";
    hostEndRace();
  });
  $("raceBarBtn").addEventListener("click", () => {
    pause();
    openParty();
  });
  $("resultRaceBtn").addEventListener("click", () => openParty());
  $("newCodeBtn").addEventListener("click", () => restartWithFreshCode({ manual: true }));
  $("copyJoinBtn").addEventListener("click", async () => {
    const label = $("copyJoinLabel");
    label.textContent = (await copyText(joinLink(H.code))) ? "Copied" : "Copy failed";
    setTimeout(() => (label.textContent = "Copy link"), 2000);
  });
  const option = (id, attr, clean) =>
    $(id).addEventListener("click", (e) => {
      const btn = e.target.closest(`[data-${attr}]`);
      if (!btn || role !== "host" || H?.phase !== "lobby") return;
      H.options[attr] = clean(btn.dataset[attr]);
      saveParty();
      broadcast();
    });
  option("pDifficulty", "difficulty", cleanDifficulty);
  option("pPack", "pack", cleanPack);
  option("pTurn", "turn", cleanTurn);
  option("pLimit", "limit", cleanLimit);
  document.querySelectorAll("[data-party-leave]").forEach((btn) =>
    btn.addEventListener("click", () => (role === "host" ? hostLeave() : guestLeave()))
  );
  $("partyAgainBtn").addEventListener("click", hostAgain);
  $("partyReplayBtn").addEventListener("click", () => lastReplay && replayer.open(lastReplay, { verified: false }));
  $("partyShareBtn").addEventListener("click", () => lastReplay && shareReplay(lastReplay, null, $("partyShareLabel")));
  $("partyBackBtn").addEventListener("click", () => document.dispatchEvent(new CustomEvent("memy:home")));

  // The page is going away: tell the guests, so they rejoin the reopened code.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !hostConn) return;
    // Seen now, so a reload inside the window reopens it.
    if (H && (H.phase === "game" || H.phase === "race" || H.seats.some((s, i) => i > 0 && s.connected))) saveParty();
    hostConn.send({ type: "host-reload" });
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role) wakeLock(true);
    if (role === "guest" && guest?.status === "dropped") join(guestCode, { online: onlineMatch });
  });
}

export const inParty = () => role !== null;

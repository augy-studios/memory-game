// The host's side of live chat, without the DOM so a node test can run it.
// Every message from a guest, and the host's own, goes through accept():
// cleaned, then rate limited per sender. The host also keeps the list of
// kicked guests (peer id, client key and hidden player id) for the rest of
// the session.

import { cleanChat, makeRateLimit } from "./chat-core.js";
import { validPlayerId } from "./player-id.js";

// Hidden player ids kept for a reload of the host, at most this many.
export const BANNED_PIDS_CAP = 50;

// The saved list (a JSON array in sessionStorage) as a clean array of ids.
export function parseBannedPids(raw) {
  let list;
  try {
    list = JSON.parse(raw ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.map(validPlayerId).filter(Boolean).slice(-BANNED_PIDS_CAP);
}

// A saved party older than this is not reopened by a reload.
export const PARTY_TTL_MS = 15 * 60 * 1000;
export function partyFresh(at, now = Date.now()) {
  return Number.isFinite(at) && now - at >= 0 && now - at < PARTY_TTL_MS;
}

// The seat a returning guest owns (seat 0 is the host): the same player id,
// else the same client key unless the seat knows a different player id. -1
// when none, so a newcomer never takes over another player's seat.
export function findSeat(seats, cid, pid) {
  return seats.findIndex(
    (s, i) => i > 0 && ((pid && s.pid === pid) || (cid && s.cid === cid && (!s.pid || s.pid === pid)))
  );
}

export function makeChatRelay() {
  const limit = makeRateLimit();
  const peers = new Set();
  const cids = new Set();
  // Hidden per-browser ids (js/player-id.js): they survive a reload, which a
  // peer id does not. Never shown, relayed or sent to a server.
  const pids = new Set();
  return {
    // -> { kind: "drop" } | { kind: "slow" } | { kind: "relay", text }
    accept(sender, raw, now = Date.now()) {
      const text = cleanChat(raw); // null for anything that is not a usable string
      if (text === null) return { kind: "drop" };
      if (!limit.allow(sender, now)) return { kind: "slow" };
      return { kind: "relay", text };
    },
    ban(peer, cid, pid) {
      if (peer) peers.add(peer);
      if (cid) cids.add(cid);
      const clean = validPlayerId(pid);
      if (!clean) return;
      pids.delete(clean);
      pids.add(clean);
      while (pids.size > BANNED_PIDS_CAP) pids.delete(pids.values().next().value);
    },
    isBanned(peer, cid, pid) {
      return (Boolean(peer) && peers.has(peer)) || (Boolean(cid) && cids.has(cid)) || pids.has(validPlayerId(pid));
    },
    pids,
    // Restore saved ids (a host reload that reopens the same code).
    restorePids(raw) {
      for (const pid of parseBannedPids(raw)) pids.add(pid);
    },
    savePids: () => JSON.stringify([...pids]),
    clearPids: () => pids.clear(),
  };
}

#!/usr/bin/env node
// docs/STUN-p2p-spec.md, rule 1, as docs/CFTURN-p2p-spec.md keeps it: every
// peer is made with this app's own ICE list, never PeerJS's default, which
// names PeerJS's public TURN servers. The first attempt is STUN only, and no
// TURN URL is written into the app: relay servers only arrive at runtime
// from /api/turn (scripts/check-turn.mjs checks the served files for that).
//
// Fails on:
//   - a turn: or turns: URL in a string anywhere in the app's own code
//   - a `new Peer(` that does not go through peerOptions()
//   - peerOptions() not setting config.iceServers, or not defaulting to
//     STUN_SERVERS (the first, direct attempt)
//   - an entry in STUN_SERVERS that is not a stun: URL
//   - the host passing a list to peerOptions(): host side relay stays off
//
// The vendored PeerJS (main-site/vendor/peerjs) is left out on purpose.
//
// Run: node scripts/check-p2p.mjs

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const JS = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site", "js");
const failures = [];

for (const file of readdirSync(JS).filter((f) => f.endsWith(".js"))) {
  const code = readFileSync(join(JS, file), "utf8");
  // A TURN URL in a string, such as "turn:host:3478". Not the game's own
  // `turn:` keys, which are seconds per turn.
  if (/["'`]turns?:[a-z0-9[]/i.test(code)) failures.push(`${file}: names a turn: or turns: server`);
  for (const call of code.matchAll(/new Peer\(([^;]*)\)/g)) {
    if (!call[1].includes("peerOptions(")) failures.push(`${file}: new Peer(${call[1]}) without peerOptions()`);
  }
}

const p2p = readFileSync(join(JS, "p2p.js"), "utf8");
if (!/function peerOptions\(iceServers = STUN_SERVERS\)\s*\{\s*return \{[^}]*config:\s*\{\s*iceServers\s*\}/.test(p2p)) {
  failures.push("p2p.js: peerOptions() must default to STUN_SERVERS and set config.iceServers");
}
const stun = p2p.match(/const STUN_SERVERS = \[([\s\S]*?)\];/);
if (!stun) failures.push("p2p.js: STUN_SERVERS not found");
else {
  const urls = [...stun[1].matchAll(/urls:\s*"([^"]+)"/g)].map((m) => m[1]);
  if (!urls.length || urls.some((u) => !u.startsWith("stun:"))) failures.push("p2p.js: STUN_SERVERS holds something other than stun: URLs");
}
if (/new Peer\(PEER_PREFIX[^)]*peerOptions\([^)]/.test(p2p)) failures.push("p2p.js: the host passes an ICE list (host side relay is off by default)");

if (failures.length) {
  console.error("p2p check failed:");
  failures.forEach((f) => console.error(`  - ${f}`));
  process.exit(1);
}
console.log("p2p ok: first attempt STUN only, no TURN URL in the code, every peer passes peerOptions().");

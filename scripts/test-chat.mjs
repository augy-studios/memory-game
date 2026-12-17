#!/usr/bin/env node
// Live chat without a browser: the word filter, the host's rate limit and
// the kick list (js/chat-core.js, js/chatrelay.js).
//
// Run: node scripts/test-chat.mjs

import assert from "node:assert/strict";
import { CHAT_MAX, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";
import { findSeat, makeChatRelay, partyFresh, PARTY_TTL_MS, parseBannedPids, BANNED_PIDS_CAP } from "../main-site/js/chatrelay.js";
import { validPlayerId } from "../main-site/js/player-id.js";

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log("  ok  ", name);
};

const okAsync = async (name, fn) => {
  await fn();
  n++;
  console.log("  ok  ", name);
};

ok("plain text passes", () => assert.equal(cleanChat("  good   luck "), "good luck"));
ok("a bad word is masked", () => assert.notEqual(cleanChat("you fuuuck"), "you fuuuck"));
ok("an ordinary word is not", () => assert.equal(cleanChat("classic assessment"), "classic assessment"));
ok("links are removed", () => assert.equal(cleanChat("see www.evil.com now"), "see [link] now"));
ok("not a string is dropped", () => {
  for (const v of [null, undefined, 5, {}, [], "", "   "]) assert.equal(cleanChat(v), null);
});
ok("length is capped", () => assert.equal([...cleanChat("x".repeat(500))].length, CHAT_MAX));
ok("rate limit: 3 per 5 s per sender", () => {
  const r = makeRateLimit();
  assert.deepEqual([0, 1, 2, 3].map((i) => r.allow("a", 1000 + i)), [true, true, true, false]);
  assert.equal(r.allow("b", 1004), true);
  assert.equal(r.allow("a", 6100), true);
});
ok("relay: cleans, then limits, per sender", () => {
  const relay = makeChatRelay();
  assert.deepEqual(relay.accept("g1", 42, 0), { kind: "drop" });
  assert.deepEqual(relay.accept("g1", "hi", 0), { kind: "relay", text: "hi" });
  relay.accept("g1", "a", 1);
  relay.accept("g1", "b", 2);
  assert.deepEqual(relay.accept("g1", "c", 3), { kind: "slow" });
  assert.equal(relay.accept("g2", "c", 3).kind, "relay");
  // a dropped message does not use up the limit
  assert.deepEqual(relay.accept("g2", "", 4), { kind: "drop" });
});
ok("relay: kicked peer id and client key stay refused", () => {
  const relay = makeChatRelay();
  assert.equal(relay.isBanned("p1", "c1"), false);
  relay.ban("p1", "c1");
  assert.equal(relay.isBanned("p1", "other"), true);
  assert.equal(relay.isBanned("p2", "c1"), true);
  assert.equal(relay.isBanned("p2", "c2"), false);
  assert.equal(relay.isBanned(null, ""), false);
});

// hidden player id (js/player-id.js)
let loads = 0;
async function freshPlayerId(store) {
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => {
      store[k] = String(v);
    },
  };
  return import(`../main-site/js/player-id.js?load=${loads++}`);
}
const PID = "11111111-2222-4333-8444-555555555555";
const PID2 = "99999999-2222-4333-8444-555555555555";
await okAsync("player id: stable across calls and reloads, own key only", async () => {
  const store = {};
  const a = await freshPlayerId(store);
  const first = a.getPlayerId();
  assert.equal(a.validPlayerId(first), first);
  assert.equal(a.getPlayerId(), first);
  assert.deepEqual(Object.keys(store), ["uwugames.playerId"]);
  assert.equal(store["uwugames.playerId"], first);
  assert.equal((await freshPlayerId(store)).getPlayerId(), first);
});
await okAsync("player id: junk in storage is replaced", async () => {
  const store = { "uwugames.playerId": "no spaces allowed!" };
  const id = (await freshPlayerId(store)).getPlayerId();
  assert.notEqual(id, "no spaces allowed!");
  assert.equal(validPlayerId(id), id);
  assert.equal(store["uwugames.playerId"], id);
});
ok("player id: validPlayerId rejects non-strings, short, long, bad chars", () => {
  assert.equal(validPlayerId(PID), PID);
  for (const v of [null, undefined, 5, {}, [], true]) assert.equal(validPlayerId(v), null);
  assert.equal(validPlayerId("abc1234"), null);
  assert.equal(validPlayerId("a".repeat(65)), null);
  assert.equal(validPlayerId("a".repeat(64)), "a".repeat(64));
  for (const v of ["abcdefg ", "ab cd1234", "abcd1234!", "abcd_1234", "abcd1234\n"]) assert.equal(validPlayerId(v), null);
});
ok("relay: a banned pid is refused on a new peer id and a new client key", () => {
  const relay = makeChatRelay();
  relay.ban("p1", "c1", PID);
  assert.equal(relay.isBanned("p9", "c9", PID), true);
  assert.equal(relay.isBanned("p9", "c9", PID2), false);
  assert.equal(relay.isBanned("p9", "c9", "x"), false);
  assert.equal(relay.isBanned("p9", "c9", undefined), false);
  relay.ban("p2", "c2", "not valid!");
  assert.equal(relay.pids.size, 1);
});
ok("relay: bans survive a host reload on the same code", () => {
  const before = makeChatRelay();
  before.ban("p1", "c1", PID);
  const saved = before.savePids();
  assert.deepEqual(JSON.parse(saved), [PID]);
  const after = makeChatRelay(); // the reload
  assert.equal(after.isBanned("p2", "c2", PID), false);
  after.restorePids(saved);
  assert.equal(after.isBanned("p2", "c2", PID), true);
  after.restorePids("not json");
  after.restorePids('{"a":1}');
  after.restorePids('["bad id", 5, "' + PID2 + '"]');
  assert.equal(after.pids.size, 2);
  assert.deepEqual(parseBannedPids(null), []);
  after.clearPids();
  assert.equal(after.isBanned("p2", "c2", PID), false);
});
ok("relay: pid bans are capped", () => {
  const relay = makeChatRelay();
  const idFor = (i) => "abcdefgh-" + String(i).padStart(4, "0");
  for (let i = 0; i < BANNED_PIDS_CAP + 5; i++) relay.ban("p" + i, "c" + i, idFor(i));
  assert.equal(relay.pids.size, BANNED_PIDS_CAP);
  assert.equal(relay.isBanned("q", "r", idFor(BANNED_PIDS_CAP + 4)), true);
  assert.equal(relay.isBanned("q", "r", idFor(0)), false);
});
ok("seats: a returning guest keeps its own seat, a third device never takes one", () => {
  const seats = [{ cid: "h" }, { cid: "c1", pid: "pid-aaaa-1111" }, { cid: "c2", pid: "pid-bbbb-2222" }, { cid: "c3" }];
  assert.equal(findSeat(seats, "c1", "pid-aaaa-1111"), 1);
  assert.equal(findSeat(seats, "zz", "pid-bbbb-2222"), 2);
  assert.equal(findSeat(seats, "c1", "pid-other-9999"), -1);
  assert.equal(findSeat(seats, "c1", undefined), -1);
  assert.equal(findSeat(seats, "c3", "pid-cccc-3333"), 3);
  assert.equal(findSeat(seats, "h", "pid-hhhh-0000"), -1);
  assert.equal(findSeat(seats, "", ""), -1);
});
ok("a saved party reopens for 15 minutes only", () => {
  assert.equal(partyFresh(1000, 1000 + 60000), true);
  assert.equal(partyFresh(1000, 1000 + PARTY_TTL_MS), false);
  assert.equal(partyFresh(undefined), false);
  assert.equal(partyFresh("x"), false);
  assert.equal(partyFresh(5000, 1000), false);
});
console.log(`chat ok: ${n} tests passed.`);

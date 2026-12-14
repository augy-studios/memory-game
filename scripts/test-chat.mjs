#!/usr/bin/env node
// Live chat without a browser: the word filter, the host's rate limit and
// the kick list (js/chat-core.js, js/chatrelay.js).
//
// Run: node scripts/test-chat.mjs

import assert from "node:assert/strict";
import { CHAT_MAX, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";
import { makeChatRelay } from "../main-site/js/chatrelay.js";

let n = 0;
const ok = (name, fn) => {
  fn();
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
console.log(`chat ok: ${n} tests passed.`);

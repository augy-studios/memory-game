// The host's side of live chat, without the DOM so a node test can run it.
// Every message from a guest, and the host's own, goes through accept():
// cleaned, then rate limited per sender. The host also keeps the list of
// kicked guests (peer id and client key) for the rest of the session.

import { cleanChat, makeRateLimit } from "./chat-core.js";

export function makeChatRelay() {
  const limit = makeRateLimit();
  const peers = new Set();
  const cids = new Set();
  return {
    // -> { kind: "drop" } | { kind: "slow" } | { kind: "relay", text }
    accept(sender, raw, now = Date.now()) {
      const text = cleanChat(raw); // null for anything that is not a usable string
      if (text === null) return { kind: "drop" };
      if (!limit.allow(sender, now)) return { kind: "slow" };
      return { kind: "relay", text };
    },
    ban(peer, cid) {
      if (peer) peers.add(peer);
      if (cid) cids.add(cid);
    },
    isBanned(peer, cid) {
      return (Boolean(peer) && peers.has(peer)) || (Boolean(cid) && cids.has(cid));
    },
  };
}

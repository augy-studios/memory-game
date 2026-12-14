#!/usr/bin/env node
// api/match.js input checks, with a stub database: sizes, codes, tickets,
// names and settings are validated before anything reaches the queue.
//
// Run: node scripts/test-match.mjs

process.env.SUPABASE_URL = "http://stub.invalid";
process.env.SUPABASE_SERVICE_KEY = "stub";

const calls = [];
globalThis.fetch = async (url, init) => {
  const name = String(url).split("/rpc/")[1];
  const body = JSON.parse(init.body);
  calls.push({ name, body });
  const out = name === "uwugames_match_poll" ? { status: "waiting", ticket: "t" } : null;
  return { ok: true, status: 200, text: async () => JSON.stringify(out) };
};

const { default: handler } = await import("../main-site/api/match.js");

async function post(body) {
  let status = 0;
  let json = null;
  const res = {
    headersSent: false,
    setHeader() {},
    status(s) { status = s; return this; },
    json(j) { json = j; this.headersSent = true; },
  };
  await handler({ method: "POST", body, headers: {} }, res);
  return { status, json };
}

let failures = 0;
const check = (label, ok) => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}`);
  if (!ok) failures += 1;
};

const key = "k".repeat(24);
const good = { action: "poll", client_key: key, size: 2, code: "ABCDEF" };

check("a good poll passes", (await post(good)).status === 200);
const sent = calls.at(-1).body;
check("app is memory", sent.p_app === "memory");
check("skill is null without a database", sent.p_skill === null);
check("size 4 passes", (await post({ ...good, size: 4 })).status === 200);
check("size 5 refused", (await post({ ...good, size: 5 })).json?.error === "bad_size");
check("size 1 refused", (await post({ ...good, size: 1 })).json?.error === "bad_size");
check("size 2.5 refused", (await post({ ...good, size: 2.5 })).json?.error === "bad_size");
check("bad code refused", (await post({ ...good, code: "no way" })).json?.error === "bad_code");
check("bad key refused", (await post({ ...good, client_key: "x" })).json?.error === "bad_client_key");
check("bad ticket refused", (await post({ ...good, ticket: "nope" })).json?.error === "bad_ticket");
check("bad action refused", (await post({ ...good, action: "x" })).json?.error === "bad_action");
await post({ ...good, name: "  <b>Ann</b>\n  Lee ".padEnd(60, "x"), settings: { mode: "Easy", n: 3, bad: {}, "no way": 1 } });
const p = calls.at(-1).body;
check("name cleaned and cut", p.p_name.length <= 24 && !/[<>\n]/.test(p.p_name));
check("settings cleaned", JSON.stringify(p.p_settings) === JSON.stringify({ mode: "Easy", n: 3 }));
const before = calls.length;
await post({ action: "cancel", client_key: key, ticket: "123e4567-e89b-12d3-a456-426614174000" });
check("cancel calls the queue", calls.length === before + 1 && calls.at(-1).name === "uwugames_match_cancel");

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
console.log("match ok");

// Live chat panel for party games, races and online matches. Messages go
// over the game's own connection, relayed and cleaned by the host (see
// js/chatrelay.js); nothing is sent to or kept on a server, and the list is
// gone when the game ends. Everything is drawn with textContent.

import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, setChatEnabled } from "./chat-core.js";
import { icon } from "./icons.js";

const $ = (id) => document.getElementById(id);

let send = () => {};
let active = false; // connected in a multiplayer session
let open = false;
let unread = 0;
let messages = []; // { name, text, mine }
let roster = []; // other players' names
let rosterSig = "";
const muted = new Set(); // names, this device and session only
let noteTimer = null;

function note(text) {
  $("chatNote").textContent = text;
  clearTimeout(noteTimer);
  if (text) noteTimer = setTimeout(() => ($("chatNote").textContent = ""), 3000);
}

function refresh() {
  const on = active && chatEnabled();
  $("chatBtn").hidden = !on;
  if (!on) setOpen(false);
  $("chatBadge").hidden = unread === 0 || open;
  $("chatBadge").textContent = unread > 9 ? "9+" : String(unread);
  $("chatBtn").setAttribute("aria-label", unread && !open ? `Open chat, ${unread} unread` : "Open chat");
  const toggle = $("chatToggle");
  if (toggle) {
    toggle.setAttribute("aria-checked", String(chatEnabled()));
    toggle.querySelector(".switch-state").textContent = chatEnabled() ? "On" : "Off";
  }
}

function setOpen(next) {
  open = next && active && chatEnabled();
  $("chatPanel").hidden = !open;
  $("chatBtn").setAttribute("aria-expanded", String(open));
  if (open) {
    unread = 0;
    drawLog(true);
    $("chatInput").focus({ preventScroll: true });
  }
  $("chatBadge").hidden = unread === 0 || open;
}

function drawLog(force = false) {
  if (!open && !force) return;
  const log = $("chatLog");
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.replaceChildren(
    ...messages
      .filter((m) => m.mine || !muted.has(m.name))
      .map((m) => {
        const li = document.createElement("li");
        li.className = m.mine ? "mine" : "";
        const who = document.createElement("strong");
        who.textContent = `${m.name}: `;
        const text = document.createElement("span");
        text.textContent = m.text;
        li.append(who, text);
        return li;
      }),
  );
  if (stick || force) log.scrollTop = log.scrollHeight;
}

function drawRoster() {
  const box = $("chatRoster");
  box.replaceChildren(
    ...roster.map((name) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chat-mute";
      b.textContent = `${muted.has(name) ? "Unmute" : "Mute"} ${name}`;
      b.setAttribute("aria-pressed", String(muted.has(name)));
      b.addEventListener("click", () => {
        muted.has(name) ? muted.delete(name) : muted.add(name);
        drawRoster();
        drawLog(true);
      });
      return b;
    }),
  );
}

function submit(raw) {
  const text = cleanChat(raw);
  if (text === null) return;
  send(text);
  $("chatInput").value = "";
  $("chatCount").textContent = "";
}

/* ---- the game's side ---- */

// A message that arrived (or the host's own): already cleaned by the host.
export function chatIncoming({ name, text, mine }) {
  if (!chatEnabled()) return; // dropped; the host still relays for others
  if (typeof text !== "string" || typeof name !== "string") return;
  messages.push({ name, text: [...text].slice(0, CHAT_MAX).join(""), mine: mine === true });
  if (messages.length > CHAT_KEEP) messages = messages.slice(-CHAT_KEEP);
  if (open) drawLog();
  else if (!mine) unread += 1;
  refresh();
}

export function chatSlowDown() {
  note("Slow down a little.");
}

// Chat shows only while connected in a multiplayer session.
export function chatActive(on) {
  if (active === on) return;
  active = on;
  refresh();
}

// Everyone else in the game, for the mute buttons.
export function chatRoster(names, you) {
  const others = names.filter((_, i) => i !== you);
  const sig = others.join("\u0000");
  if (sig === rosterSig) return;
  rosterSig = sig;
  roster = others;
  drawRoster();
}

// The session ended: nothing is kept.
export function chatReset() {
  active = false;
  messages = [];
  unread = 0;
  roster = [];
  rosterSig = "";
  muted.clear();
  note("");
  if ($("chatLog")) $("chatLog").replaceChildren();
  drawRoster();
  refresh();
}

export function initChat({ send: sendFn }) {
  send = sendFn;
  $("chatBtn").insertAdjacentHTML("afterbegin", icon("chat"));
  $("chatClose").insertAdjacentHTML("afterbegin", icon("close"));
  $("chatBtn").addEventListener("click", () => setOpen(!open));
  $("chatClose").addEventListener("click", () => {
    setOpen(false);
    $("chatBtn").focus();
  });
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submit($("chatInput").value);
  });
  $("chatInput").addEventListener("input", () => {
    const left = CHAT_MAX - [...$("chatInput").value].length;
    $("chatCount").textContent = left <= 30 ? String(left) : "";
  });
  // Typing here is never a game shortcut.
  $("chatPanel").addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      setOpen(false);
      $("chatBtn").focus();
    }
  });
  for (const q of QUICK_CHAT) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chat-chip";
    b.textContent = q;
    b.addEventListener("click", () => submit(q));
    $("chatQuick").append(b);
  }
  const off = () => {
    setChatEnabled(!chatEnabled());
    refresh();
  };
  $("chatOffBtn").addEventListener("click", off);
  $("chatToggle").addEventListener("click", off);
  refresh();
}

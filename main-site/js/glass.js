// What is liquid glass here: the header (in full screen, its tray's buttons),
// the dialogs and the chat. The cards and the board are content: plain.

import { startGlass } from "./glass-page.js";

const root = document.documentElement;

startGlass({
  lens: [
    ":root:not(.is-full) .topbar",
    ".is-full .tray-tab",
    ".is-full .topbar-actions > .icon-btn",
    ".modal",
    ".chat-btn",
    ".chat-panel",
  ],
});

// The lens looks again only when elements come or go, so give it one when
// full screen swaps the header for the tray.
let full = root.classList.contains("is-full");
new MutationObserver(() => {
  if (full === root.classList.contains("is-full")) return;
  full = !full;
  const nudge = document.createElement("i");
  nudge.hidden = true;
  document.body.append(nudge);
  nudge.remove();
}).observe(root, { attributes: true, attributeFilter: ["class"] });

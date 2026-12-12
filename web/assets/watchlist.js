import { currentNet, el, fmt, href, shortHash } from "./common.js";

const key = `watchlist:${currentNet()}`;
const hash = /^[0-9a-f]{64}$/;

function read() {
  try {
    const ids = JSON.parse(localStorage.getItem(key) || "[]");
    return new Set(ids.filter((id) => typeof id === "string" && hash.test(id)));
  } catch {
    return new Set();
  }
}

export let watched = read();

export function withPlatform(rows, platform) {
  if (!platform?.now) return rows;
  const evos = new Map(platform.evonodes.map((node) => [node.protx, node]));
  return rows.map((node) => {
    const evo = evos.get(node.protx);
    if (!evo) return node;
    const last_blocks = platform.epochs?.length ? evo.last_blocks : null;
    return { ...node, platform: { ...evo, last_blocks, in_sets: platform.schedule ? !!evo.next : null } };
  });
}

function sync() {
  watched = read();
  for (const button of document.querySelectorAll("[data-watch]")) paint(button);
  for (const link of document.querySelectorAll(".watch-link")) link.textContent = label();
  document.dispatchEvent(new Event("watchchange"));
}

addEventListener("storage", (event) => { if (!event.key || event.key === key) sync(); });
addEventListener("pageshow", (event) => { if (event.persisted) sync(); });

function save(ids) {
  try {
    localStorage.setItem(key, JSON.stringify([...ids]));
  } catch {
    alert("Couldn't save My nodes. Check that this site can store data in your browser.");
    return false;
  }
  sync();
  return true;
}

const label = () => `My nodes (${fmt(watched.size)})`;
export const watchLink = () => el("a", { class: "btn watch-link", href: href("/masternodes?watch=1"), text: label() });

function paint(button) {
  const id = button.dataset.watch;
  const active = watched.has(id);
  button.setAttribute("aria-pressed", String(active));
  button.title = active ? "Remove from My nodes" : "Add to My nodes";
  button.textContent = active ? "★" : "☆";
  if (button.classList.contains("btn")) button.append(active ? " Watching" : " Watch");
}

export function watchButton(id, full = false) {
  const button = el("button", { type: "button", class: full ? "btn watch" : "watch", "data-watch": id,
    "aria-label": `Watch ${shortHash(id)}`, onclick: () => {
      const ids = read();
      if (!ids.delete(id)) ids.add(id);
      save(ids);
    } });
  paint(button);
  return button;
}

export function parseNodes(text, rows) {
  const known = new Set(rows.map((node) => node.protx));
  const ids = new Set();
  for (const token of text.trim().split(/[\s,]+/)) {
    const link = /^https?:\/\/(?:radar|nodes)\.dashhq\.org\/mn\/([a-f0-9]{64})\/?(?:[?#].*)?$/i.exec(token);
    const id = (link?.[1] || token).toLowerCase();
    if (!known.has(id)) return { invalid: token };
    ids.add(id);
  }
  return { ids };
}

export function setupAddNodes(getRows, mine) {
  const dialog = document.getElementById("add-dialog");
  const input = dialog.querySelector("textarea");
  document.getElementById("add-nodes").onclick = () => dialog.showModal();
  document.getElementById("cancel-add").onclick = () => dialog.close();
  input.oninput = () => input.setCustomValidity("");
  dialog.querySelector("form").onsubmit = (event) => {
    event.preventDefault();
    const result = parseNodes(input.value, getRows());
    if (!result.ids) {
      input.setCustomValidity(`Not found on ${currentNet()}: ${result.invalid || "enter a node link or ProTx hash"}`);
      input.reportValidity();
      return;
    }
    if (save(new Set([...read(), ...result.ids]))) {
      input.value = "";
      dialog.close();
      if (!mine) location.href = href("/masternodes?watch=1");
    }
  };
}

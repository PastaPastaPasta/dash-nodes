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

function compareUint256(a, b) {
  const x = a.toLowerCase(), y = b.toLowerCase();
  if (x.length === 64 && y.length === 64) {
    for (let i = 62; i >= 0; i -= 2) {
      const bx = x.slice(i, i + 2), by = y.slice(i, i + 2);
      if (bx !== by) return bx < by ? -1 : 1;
    }
    return 0;
  }
  return x < y ? -1 : x > y ? 1 : 0;
}

export function paymentQueue(rows) {
  const enabled = rows
    .filter((node) => node.status === "enabled")
    .map((node) => {
      const paid = Math.max(0, node.last_paid_height || 0);
      const revived = node.pose_revived_height > paid ? node.pose_revived_height : null;
      return { protx: node.protx, height: revived ?? (paid || node.registered_height || 0), revived };
    })
    .sort((a, b) => a.height - b.height || compareUint256(a.protx, b.protx));
  const total = enabled.length;
  const queue = new Map();
  enabled.forEach((node, index) => queue.set(node.protx, { blocks: index + 1, total, revived: node.revived }));
  return queue;
}

function mean(list, get) {
  let sum = 0, count = 0;
  for (const item of list) {
    const v = get(item);
    if (Number.isFinite(v)) { sum += v; count++; }
  }
  return count ? sum / count : null;
}

export function platformAverages(rows) {
  const evos = rows.filter((node) => node.type === "Evo" && node.status === "enabled" && node.platform);
  if (!evos.length) return null;
  return {
    count: evos.length,
    d30: mean(evos, (node) => node.platform.d30),
    epoch_blocks: mean(evos, (node) => node.platform.epoch_blocks),
    last_blocks: mean(evos, (node) => node.platform.last_blocks),
    last_epoch: mean(evos, (node) => node.platform.last_epoch),
  };
}

function sync() {
  watched = read();
  for (const button of document.querySelectorAll("[data-watch]")) paint(button);
  for (const count of document.querySelectorAll(".watch-count")) count.textContent = fmt(watched.size);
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

export const watchLink = () => el("a", { class: "btn watch-link", href: href("/masternodes?watch=1") },
  "My nodes ", el("span", { class: "watch-count", text: fmt(watched.size) }));

const EYE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="eye-body" d="M2.25 12s3.5-6.25 9.75-6.25S21.75 12 21.75 12s-3.5 6.25-9.75 6.25S2.25 12 2.25 12Z"/><circle class="eye-pupil" cx="12" cy="12" r="3"/></svg>`;

function paint(button) {
  const id = button.dataset.watch;
  const active = watched.has(id);
  button.setAttribute("aria-pressed", String(active));
  button.title = active ? "Remove from My nodes" : "Add to My nodes";
  const label = button.querySelector(".watch-label");
  if (label) label.textContent = active ? "Watching" : "Watch";
}

export function watchButton(id, full = false) {
  const button = el("button", { type: "button", class: full ? "btn watch" : "watch", "data-watch": id,
    "aria-label": full ? null : `Watch ${shortHash(id)}`, onclick: () => {
      const ids = read();
      if (!ids.delete(id)) ids.add(id);
      save(ids);
    } });
  button.innerHTML = EYE;
  if (full) button.append(el("span", { class: "watch-label" }));
  paint(button);
  return button;
}

export function setupEditNodes(getRows) {
  const dialog = document.getElementById("edit-dialog");
  const list = dialog.querySelector("fieldset");
  const remove = dialog.querySelector("[type=submit]");
  const selected = () => list.querySelectorAll("input:checked");
  function update() {
    const count = selected().length;
    remove.disabled = !count;
    remove.textContent = count ? `Remove (${fmt(count)})` : "Remove";
  }
  document.getElementById("edit-nodes").onclick = () => {
    const nodes = new Map(getRows().map((node) => [node.protx, node]));
    list.replaceChildren(...[...watched].map((id) => {
      const node = nodes.get(id);
      return el("label", {}, el("input", { type: "checkbox", value: id }),
        el("span", { class: "mono", text: node ? node.service || "No address" : "Not registered" }),
        el("span", { class: "mono sub", title: id, text: shortHash(id) }));
    }));
    update();
    dialog.showModal();
  };
  list.onchange = update;
  document.getElementById("cancel-edit").onclick = () => dialog.close();
  dialog.querySelector("form").onsubmit = (event) => {
    event.preventDefault();
    const ids = read();
    for (const input of selected()) ids.delete(input.value);
    if (save(ids)) dialog.close();
  };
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

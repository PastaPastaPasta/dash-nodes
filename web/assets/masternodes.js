import { api, chrome, currentNet, el, fmt, pct, href, countryName, flag, shortHash, badge, ago, nodeStatus, registration, poseBadge, uptimeKind, evoPill, everyVisible, amount,
  MN_FILTERS, mnFilters, mnMatches, dropUnavailableDkg, rememberParams, filterQuery, filterControls, blocksAgo, behind, blockSpan, listTip, credits, inAbout, blocks, countdown, dateTime } from "./common.js";
import { watched, watchButton, watchLink, setupAddNodes, setupEditNodes, withPlatform, paymentQueue, platformAverages } from "./watchlist.js";

chrome("masternodes", { ownScroll: true });
const net = currentNet();
const PAGE = 100;

const params = new URLSearchParams(location.search);
const mine = params.get("watch") === "1";
const defaultSort = mine ? "protx" : "registered_height";
const state = {
  ...mnFilters(mine ? new URLSearchParams() : params),
  sort: params.get("sort") || defaultSort,
  dir: params.get("dir") === "desc" ? -1 : 1,
  page: Math.max(0, (parseInt(params.get("page"), 10) || 1) - 1),
};
// Coming back to this list (Back from a masternode) returns to where it was: the page is in the
// address, the scroll position in the history entry. The list renders after its data arrives, too
// late for the browser's own restore.
const savedY = history.state?.y;
history.scrollRestoration = "manual";
const saveScroll = () => history.replaceState({ y: scrollY }, "");
addEventListener("pagehide", saveScroll);
addEventListener("click", (e) => { if (e.target.closest("a[href]")) saveScroll(); }, true);
let rows = [];
let tip = null;
let queue = new Map();
let avg = null;
let epoch = null;
const epochLink = el("a", { class: "quiet num epoch-countdown", href: `${href("/platform")}#now` });

const hoverTip = el("div", { id: "table-tip", class: "tooltip table-tip", role: "tooltip", hidden: true });
let tipAnchor = null;
const tips = new WeakMap();

function hideTip() {
  tipAnchor?.removeAttribute("aria-describedby");
  tipAnchor = null;
  hoverTip.hidden = true;
}

function showTip(anchor) {
  const build = tips.get(anchor);
  if (!build) return;
  const content = build();
  if (!content?.length) { hideTip(); return; }
  tipAnchor?.removeAttribute("aria-describedby");
  tipAnchor = anchor;
  anchor.setAttribute("aria-describedby", hoverTip.id);
  hoverTip.replaceChildren(...content);
  hoverTip.style.left = "0px";
  hoverTip.style.top = "0px";
  hoverTip.hidden = false;
  const rect = anchor.getBoundingClientRect();
  const w = hoverTip.offsetWidth, h = hoverTip.offsetHeight;
  const left = Math.max(8, Math.min(innerWidth - w - 8, rect.right - w));
  const above = rect.top - h - 8;
  const top = above >= 8 ? above : Math.min(innerHeight - h - 8, rect.bottom + 8);
  hoverTip.style.left = `${left}px`;
  hoverTip.style.top = `${Math.max(8, top)}px`;
}

function withTip(node, build) {
  if (!build) return node;
  node.classList.add("has-tip");
  if (mine && node.tagName === "TD" && !node.hasAttribute("tabindex")) node.setAttribute("tabindex", "0");
  tips.set(node, build);
  return node;
}

const avgBlocks = (n) => `${n.toFixed(1)} blocks`;
const avgHead = () => el("div", { class: "tt-head", text: `Network avg · ${fmt(avg.count)} enabled evonodes` });
function vsAvg(val, mean) {
  if (!Number.isFinite(val) || !(mean > 0)) return null;
  const d = Math.round((val / mean - 1) * 100);
  return d === 0 ? "at avg" : `${d > 0 ? "+" : "−"}${fmt(Math.abs(d))}%`;
}

function tipRow(label, value, note) {
  return el("div", { class: "tt-row" },
    el("span", { text: label }),
    el("b", { text: value }),
    note !== undefined ? el("span", { class: "tt-note", text: note || "" }) : null);
}

function platform30dTip(p) {
  const hasAvg = avg && (avg.d30 != null || avg.epoch_blocks != null || (p && avg.last_epoch != null));
  if (!hasAvg) return p?.last_epoch != null ? [tipRow("Last epoch", credits(p.last_epoch, 2))] : null;
  return [
    avgHead(),
    avg.d30 != null ? tipRow("30 days", credits(avg.d30, 2), p ? vsAvg(p.d30, avg.d30) : undefined) : null,
    avg.epoch_blocks != null ? tipRow("This epoch", avgBlocks(avg.epoch_blocks), p ? vsAvg(p.epoch_blocks, avg.epoch_blocks) : undefined) : null,
    p && avg.last_epoch != null ? tipRow("Last epoch", credits(avg.last_epoch, 2), vsAvg(p.last_epoch, avg.last_epoch)) : null,
    p?.last_epoch != null ? el("div", { class: "tt-foot", text: `This node earned ${credits(p.last_epoch, 2)} last epoch` }) : null,
  ].filter(Boolean);
}

function lastEpochTip(p) {
  if (avg?.last_blocks == null) return p?.last_epoch != null ? [tipRow("Last epoch", credits(p.last_epoch, 2))] : null;
  return [
    avgHead(),
    tipRow("Last epoch", avgBlocks(avg.last_blocks), p ? vsAvg(p.last_blocks, avg.last_blocks) : undefined),
    avg.last_epoch != null ? tipRow("Earned", credits(avg.last_epoch, 2), p ? vsAvg(p.last_epoch, avg.last_epoch) : undefined) : null,
    p?.last_epoch != null ? el("div", { class: "tt-foot", text: `This node earned ${credits(p.last_epoch, 2)} last epoch` }) : null,
  ].filter(Boolean);
}

const uptimePct = (u) => pct(u, u >= 0.999 ? 0 : 1);

function uptimeBadge(u) {
  if (u == null) return el("span", { class: "muted", text: "–" });
  return badge(uptimeKind(u), uptimePct(u));
}

/**
 * A value in a row that narrows the current search to it, keeping the other filters. A plain click
 * applies it in place; the href carries the same filters, so a new tab gets the same list.
 */
function filterLink(name, value, content) {
  if (mine) return content;
  return el("a", { class: "quiet", href: href(`/masternodes${filterQuery({ ...state, [name]: value })}`),
    onclick: (e) => {
      if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      state[name] = value;
      state.page = 0;
      renderFilters();
      render();
    } }, content);
}

const COLUMNS = [
  { key: "protx", label: "ProTx", get: (m) => m.protx,
    cell: (m) => {
      const link = el("a", { class: "mono", href: href(`/mn/${m.protx}`), text: shortHash(m.protx) });
      const evo = m.type === "Evo" ? filterLink("type", m.type, evoPill(m)) : null;
      if (mine) return el("td", {}, link, evo ? [" ", evo] : null, el("small", { class: "under mono", text: m.service || "–" }));
      return el("td", {}, el("span", { class: "node-id" }, watchButton(m.protx), link, evo));
    } },
  { key: "service", label: "Address", get: (m) => m.service || "", cell: (m) => el("td", { class: "mono", text: m.service || "–" }) },
  { key: "country", label: "Country", get: (m) => countryName(m.country),
    cell: (m) => el("td", { title: countryName(m.country) }, m.country ? filterLink("country", m.country, `${flag(m.country)} ${m.country}`) : "–") },
  { key: "as_org", label: "Hosting", get: (m) => m.as_org || "",
    cell: (m) => el("td", { title: m.asn ? `AS${m.asn} ${m.as_org || ""}` : "", style: { maxWidth: "180px", overflow: "hidden", textOverflow: "ellipsis" } },
      m.as_org ? filterLink("host", m.as_org, m.as_org) : "–") },
  { key: "version", label: mine ? "Core" : "Version", get: (m) => m.version || "",
    cell: (m) => el("td", { title: m.user_agent || "" }, m.version ? filterLink("version", m.version, m.version) : "–") },
  { key: "protocol", label: "Protocol", r: true, get: (m) => m.protocol ?? -1, cell: (m) => el("td", { class: "r", text: m.protocol ?? "–" }) },
  { key: "state", label: "Status", get: (m) => `${nodeStatus(m)[1]} ${registration(m)}`,
    cell: (m) => {
      const [k, l] = nodeStatus(m);
      const pose = poseBadge(m);
      return el("td", { title: m.last_error || (m.last_seen ? `last answered ${ago(m.last_seen)}` : "") },
        filterLink("reach", l, badge(k, l)), " ", pose ? filterLink("status", registration(m), pose) : null);
    } },
  { key: "uptime_7d", label: "Uptime 7d", r: true, get: (m) => m.uptime_7d ?? -1, cell: (m) => el("td", { class: "r" }, uptimeBadge(m.uptime_7d)) },
  { key: "uptime_30d", label: "30d", r: true, get: (m) => m.uptime_30d ?? -1, cell: (m) => el("td", { class: "r" }, uptimeBadge(m.uptime_30d)) },
  { key: "last_paid_height", label: "Last paid", r: true, get: (m) => m.last_paid_height || 0,
    cell: (m) => {
      const h = m.last_paid_height;
      if (!h) return el("td", { class: "r", text: "never" });
      if (!tip) return blockCell(`block ${fmt(h)}`);
      const b = behind(tip, h);
      return blockCell(b ? b[0] : "latest block", b?.[1], `block ${fmt(h)}`);
    } },
  { key: "registered_height", label: "Registered", r: true, get: (m) => m.registered_height || 0,
    cell: (m) => blockCell(fmt(m.registered_height), m.registered_height > 0 && tip ? behind(tip, m.registered_height)?.[0] : null) },
  { key: "pose_penalty", label: "PoSe", r: true, get: (m) => m.pose_penalty || 0, cell: (m) => el("td", { class: "r", text: m.pose_penalty ?? "–" }) },
  // Evonodes' Platform rewards (rewards.rs): shown when the list is narrowed to evonodes.
  { key: "platform_d30", label: "Platform 30d", r: true, evo: true, get: (m) => m.platform?.d30 ?? -1,
    headTip: () => platform30dTip(null),
    cell: (m) => {
      const td = el("td", { class: "r" },
        m.platform ? credits(m.platform.d30, 2) : "–",
        m.platform ? el("small", { class: "under", text: `${blocks(m.platform.epoch_blocks)} this epoch` }) : null);
      return m.platform ? withTip(td, () => platform30dTip(m.platform)) : td;
    } },
  { key: "platform_next", label: "Next block", r: true, evo: true, get: (m) => m.platform?.next ?? Infinity,
    cell: (m) => el("td", { class: "r", title: m.platform?.next ? "When its turn to propose a Platform block comes, an estimate"
      : m.platform?.in_sets === false ? "Not in a validator set that takes turns now" : "Unknown: the validator sets haven't been read lately" },
      m.platform?.next ? inAbout(m.platform.next) : m.platform && m.platform.in_sets == null ? "unknown" : "–") },
];
const column = (key) => COLUMNS.find((item) => item.key === key);
const watchColumns = [
  column("protx"), column("state"), column("version"),
  { key: "dapi", label: "DAPI", get: (node) => node.platform?.dapi || "",
    cell: (node) => el("td", {}, node.platform?.dapi || "–",
      node.platform?.drive ? el("small", { class: "under", text: `Drive ${node.platform.drive}` }) : null) },
  column("pose_penalty"), column("uptime_7d"), column("uptime_30d"), column("last_paid_height"),
  { key: "next_paid", label: "Next paid", r: true, get: (node) => queue.get(node.protx)?.blocks ?? "",
    cell: (node) => {
      const q = queue.get(node.protx);
      if (!q) return withTip(el("td", { class: "r", text: "–" }), () => [
        el("div", { class: "tt-head", text: "Not in Core payment queue" }),
        el("div", { class: "tt-foot", text: "PoSe-banned nodes aren't paid until revived." }),
      ]);
      return withTip(blockCell(`in ${blockSpan(q.blocks)}`, blocks(q.blocks)), () => [
        el("div", { class: "tt-head", text: "Core payment queue (estimate)" }),
        tipRow("Position", `#${fmt(q.blocks)} of ${fmt(q.total)}`),
        tip ? tipRow("Target block", `~${fmt(tip + q.blocks)}`) : null,
        q.revived ? el("div", { class: "tt-foot", text: `Queued from PoSe revival at block ${fmt(q.revived)}` }) : null,
      ].filter(Boolean));
    } },
  column("platform_d30"),
  { key: "last_blocks", label: "Last epoch", r: true, get: (node) => node.platform?.last_blocks ?? "",
    headTip: () => lastEpochTip(null),
    cell: (node) => {
      const td = el("td", { class: "r", text: node.platform?.last_blocks == null ? "–" : blocks(node.platform.last_blocks) });
      return node.platform?.last_blocks == null ? td : withTip(td, () => lastEpochTip(node.platform));
    } },
  column("platform_next"),
  { key: "balance", label: "Claimable", r: true, get: (node) => node.platform?.balance ?? -1,
    cell: (node) => el("td", { class: "r", text: amount(node.platform?.balance) }) },
];
const columns = () => mine ? watchColumns : COLUMNS.filter((c) => !c.evo || state.type === "Evo");

/** A cell with a value and, under it, the same in the other unit (time or blocks). */
function blockCell(main, under, title) {
  return el("td", { class: "r", title }, main, under ? el("small", { class: "under", text: under }) : null);
}

function filtered() {
  const out = rows.filter((m) => mine ? watched.has(m.protx) : mnMatches(m, state));
  const col = columns().find((c) => c.key === state.sort) || COLUMNS[0];
  // Rows without a value (no address, never crawled) go last whichever way the column sorts.
  out.sort((a, b) => {
    const x = col.get(a), y = col.get(b);
    if ((x === "") !== (y === "")) return x === "" ? 1 : -1;
    return (x < y ? -1 : x > y ? 1 : 0) * state.dir || (a.protx < b.protx ? -1 : 1);
  });
  return out;
}

function remember() {
  rememberParams(state, {
    sort: state.sort === defaultSort ? "" : state.sort,
    dir: state.dir < 0 ? "desc" : "",
    page: state.page ? String(state.page + 1) : "",
  });
  if (!mine) document.getElementById("to-map").href = href(`/map${filterQuery(state)}`);
}

function render() {
  hideTip();
  const list = filtered();
  if (mine) renderSummary(list);
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  state.page = Math.min(state.page, pages - 1);
  const cols = columns();
  const head = el("tr", {}, ...cols.map((c) => withTip(el("th", {
    class: `sortable${c.r ? " r" : ""}`, scope: "col", tabindex: 0,
    "aria-sort": state.sort === c.key ? (state.dir > 0 ? "ascending" : "descending") : null,
    onclick: () => sortBy(c.key), onkeydown: (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), sortBy(c.key)),
    text: c.label,
  }), c.headTip?.()?.length ? c.headTip : null)));
  const pageRows = list.slice(state.page * PAGE, (state.page + 1) * PAGE);
  const emptyText = mine ? (watched.size ? "No watched nodes are currently registered." : "Watch a node from the list or use Add nodes to paste a list.")
    : rows.length ? "No masternode matches these filters." : "No masternode list yet.";
  document.getElementById("cards").replaceChildren(...(pageRows.length ? pageRows.map(cardFor) : [el("li", { class: "empty", text: emptyText })]));
  document.getElementById("table").replaceChildren(el("thead", { hidden: mine && !list.length }, head), el("tbody", {}, ...(pageRows.length
    ? pageRows.map((m) => el("tr", {}, ...cols.map((c) => c.cell(m))))
    : [el("tr", {}, el("td", { colspan: cols.length, class: "empty", text: emptyText }))])));
  document.getElementById("pager").replaceChildren(
    el("button", { class: "btn", type: "button", disabled: state.page === 0, onclick: () => turn(-1), text: "Previous" }),
    el("span", { text: `Page ${state.page + 1} of ${pages}` }),
    el("button", { class: "btn", type: "button", disabled: state.page >= pages - 1, onclick: () => turn(1), text: "Next" }));
  if (!mine) {
    const active = MN_FILTERS.filter((k) => state[k]).length;
    document.getElementById("match-count").textContent = active && rows.length
      ? `${fmt(list.length)} matching ${list.length === 1 ? "masternode" : "masternodes"}` : "";
    document.getElementById("filters-toggle").textContent = active ? `Filters and sort (${active} on)` : "Filters and sort";
  }
  // Without the list (it failed to load) the page was clamped to 1: keep the address for a reload.
  if (rows.length) remember();
}

function renderSummary(list) {
  document.getElementById("edit-nodes").disabled = !watched.size;
  document.getElementById("csv").disabled = !list.length;
  document.getElementById("filters").hidden = !list.length;
  document.getElementById("pager").hidden = list.length <= PAGE;
  const present = new Set(list.map((node) => node.protx));
  const missing = [...watched].filter((id) => !present.has(id));
  const reachable = list.filter((node) => node.reachable).length;
  const banned = list.filter((node) => node.status === "pose_banned").length;
  document.getElementById("lede").replaceChildren(list.length
    ? `${fmt(reachable)} of ${fmt(list.length)} registered nodes reachable · ${fmt(banned)} PoSe-banned`
    : "Track masternodes and evonodes together.");
  if (epoch && list.some((node) => node.type === "Evo")) {
    tickEpoch();
    document.getElementById("lede").append(el("span", { class: "epoch-sep", text: " · " }), epochLink);
  }
  document.getElementById("missing-nodes").replaceChildren(...missing.map((id) =>
    el("div", { class: "banner" }, el("a", { href: href(`/mn/${id}`), text: shortHash(id) }), " is missing from the latest list.")));
}

function tickEpoch() {
  if (!epoch) return;
  const left = countdown(epoch.ends - Date.now() / 1000);
  const text = `Epoch ${fmt(epoch.epoch)} ${left ? `ends in ~${left}` : "is ending"}`;
  if (epochLink.textContent !== text) epochLink.textContent = text;
  epochLink.title = left ? `Platform epoch, estimated to end ${dateTime(epoch.ends)}` : "Waiting for the next Platform epoch's data";
}

/** Next or previous page, starting from its first row (the pager sits below the last). */
function turn(by) {
  state.page += by;
  render();
  const list = document.getElementById("cards");
  (list.offsetParent ? list : document.getElementById("table")).scrollIntoView({ block: "start" });
}

/** Phones: one card per masternode with what matters most; the whole card opens it. */
function cardFor(m) {
  const [k, l] = nodeStatus(m);
  const paid = !m.last_paid_height ? "never paid" : tip ? `paid ${blocksAgo(tip, m.last_paid_height)}` : `paid at block ${fmt(m.last_paid_height)}`;
  const nextPay = mine ? queue.get(m.protx) : null;
  return el("li", {}, mine ? null : watchButton(m.protx), el("a", { class: "mn-card", href: href(`/mn/${m.protx}`) },
    el("div", { class: "mn-card-top" }, badge(k, l), poseBadge(m), m.type === "Evo" ? el("span", { class: "pill evo", text: "Evo" }) : null,
      el("span", { class: "mn-card-version", text: mine ? `Core ${m.version || "–"}` : m.version || "–" })),
    el("div", { class: "mono mn-card-addr", text: m.service || shortHash(m.protx) }),
    mine && m.type === "Evo" ? el("div", { class: "mn-card-sub", text: `DAPI ${m.platform?.dapi || "–"} · Drive ${m.platform?.drive || "–"}` }) : null,
    el("div", { class: "mn-card-sub" },
      [m.country ? `${flag(m.country)} ${m.country}` : null, m.as_org, m.uptime_7d != null ? `${uptimePct(m.uptime_7d)} up 7d` : null]
        .filter(Boolean).join(" · ")),
    // Its own line: time and blocks don't fit beside the rest on a phone.
    el("div", { class: "mn-card-sub", text: paid }),
    mine ? el("div", { class: "mn-card-sub", text: nextPay ? `next paid in ${blockSpan(nextPay.blocks)} · ${blocks(nextPay.blocks)}` : "next paid: not queued (PoSe-banned)" }) : null,
    mine ? el("div", { class: "mn-card-sub", text: `PoSe ${m.pose_penalty ?? "–"} · 30d uptime ${m.uptime_30d == null ? "–" : uptimePct(m.uptime_30d)}` }) : null,
    m.platform ? el("div", { class: "mn-card-sub", text: `Platform: ${credits(m.platform.d30, 2)} in 30 days` +
      (avg?.d30 != null ? ` (avg ${credits(avg.d30, 2)})` : "") +
      (m.platform.next ? `, next block ${inAbout(m.platform.next)}` : "") }) : null,
    mine && m.platform ? el("div", { class: "mn-card-sub", text: `${blocks(m.platform.epoch_blocks)} this epoch` +
      (avg?.epoch_blocks != null ? ` (avg ${avg.epoch_blocks.toFixed(1)})` : "") +
      (m.platform.last_blocks != null ? ` · ${blocks(m.platform.last_blocks)} last epoch` +
        (avg?.last_blocks != null ? ` (avg ${avg.last_blocks.toFixed(1)})` : "") : "") }) : null,
    mine && m.platform ? el("div", { class: "mn-card-sub", text: `${amount(m.platform.balance)} claimable` }) : null));
}

function sortBy(key) {
  if (state.sort === key) state.dir = -state.dir;
  else { state.sort = key; state.dir = key.startsWith("uptime") || key === "pose_penalty" ? -1 : 1; }
  state.page = 0;
  render();
}

/** Phones have no column headers to click, so sorting is a select there (hidden on wide screens). */
function sortSelect() {
  const sort = el("select", { "aria-label": "Sort by", onchange: () => {
    const [key, dir] = sort.value.split(":");
    state.sort = key; state.dir = Number(dir); state.page = 0; render();
  } }, ...columns().flatMap((c) => [1, -1].map((d) => el("option", { value: `${c.key}:${d}`, text: `${c.label} ${d > 0 ? "↑" : "↓"}` }))));
  sort.value = `${state.sort}:${state.dir}`;
  return el("label", { class: "sort-select" }, "Sort", sort);
}

/** Back to the default sort when the sorted column isn't shown (a Platform column outside the evonode list). */
function normalizeSort() {
  if (columns().some((c) => c.key === state.sort)) return;
  state.sort = defaultSort;
  state.dir = 1;
}

function renderFilters() {
  normalizeSort();
  if (mine) {
    document.getElementById("filters-toggle").remove();
    document.getElementById("filters").classList.add("watch-sort");
    document.getElementById("filters").append(sortSelect());
    return;
  }
  let sort = sortSelect(), type = state.type;
  document.getElementById("filters").replaceChildren(...filterControls(rows, state, () => {
    state.page = 0;
    // Narrowing to evonodes (or back) adds or drops the Platform columns, so the sort choices follow.
    if (state.type !== type) { type = state.type; normalizeSort(); const next = sortSelect(); sort.replaceWith(next); sort = next; }
    render();
  }), sort);
  const toggle = document.getElementById("filters-toggle");
  const box = document.getElementById("filters");
  toggle.onclick = () => toggle.setAttribute("aria-expanded", String(box.classList.toggle("open")));
}

function csv() {
  const cols = ["protx", "type", "status", "service", "reachable", "version", "user_agent", "protocol", "country", "asn", "as_org",
    "uptime_7d", "uptime_30d", "last_seen", "registered_height", "last_paid_height", "pose_penalty", "pose_ban_height", "payout_address", "platform_node_id",
    "dkg_readiness", "platform_d30_credits", "platform_last_epoch_credits", "platform_epoch_blocks", "platform_next_block"];
  // Operators choose their user agent: neutralize spreadsheet formulas, then quote.
  const esc = (v) => {
    if (v == null) return "";
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // DKG readiness goes in as its overall state: pass, fail or unknown.
  const platform = { platform_d30_credits: "d30", platform_last_epoch_credits: "last_epoch", platform_epoch_blocks: "epoch_blocks", platform_next_block: "next" };
  const value = (m, c) => (c === "dkg_readiness" ? m.dkg_readiness?.overall
    : c === "next_payment_blocks" ? queue.get(m.protx)?.blocks
    : c in platform ? m.platform?.[platform[c]] : m[c]);
  if (mine) {
    cols.push("next_payment_blocks", "platform_balance_credits", "drive", "dapi", "platform_last_blocks");
    platform.platform_balance_credits = "balance";
    platform.drive = "drive";
    platform.dapi = "dapi";
    platform.platform_last_blocks = "last_blocks";
  }
  const text = [cols.join(","), ...filtered().map((m) => cols.map((c) => esc(value(m, c))).join(","))].join("\n");
  const a = el("a", { href: URL.createObjectURL(new Blob([text], { type: "text/csv" })), download: `dash-${net}-masternodes.csv` });
  a.click();
  URL.revokeObjectURL(a.href);
}

let refreshing = false;
let initialized = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const note = document.getElementById("watch-note");
  let data, platform;
  try {
    [data, platform] = await Promise.all([
      api(`${net}/masternodes`),
      mine ? api(`${net}/platform`).catch(() => null) : null,
    ]);
  } catch (error) {
    note.textContent = `Couldn't load the masternode list: ${error.message}.${rows.length ? " Showing the previous snapshot." : ""}`;
    if (!initialized) {
      document.getElementById("lede").textContent = mine ? "Retrying every minute." : "Reload to try again.";
      document.getElementById("cards").replaceChildren();
      document.getElementById("table").replaceChildren();
    }
    return;
  } finally {
    refreshing = false;
  }
  rows = withPlatform(data.masternodes, platform);
  tip = listTip(data);
  if (platform?.now) epoch = platform.now;
  queue = mine ? paymentQueue(rows) : new Map();
  avg = platformAverages(rows);
  if (mine) {
    const freshness = platform?.now?.updated ? `Platform updated ${ago(platform.now.updated)}` : "Platform details unavailable";
    note.textContent = `Checks every minute · ${freshness} · Saved in this browser`;
  } else {
    dropUnavailableDkg(state, rows);
    const reach = rows.filter((m) => m.status === "enabled" && m.reachable === true).length;
    const enabled = rows.filter((m) => m.status === "enabled").length;
    document.getElementById("lede").textContent =
      `${fmt(rows.length)} registered, ${fmt(enabled)} enabled; ${pct(enabled ? reach / enabled : null)} of enabled masternodes answered our latest port check.`;
  }
  if (!initialized) {
    renderFilters();
    document.getElementById("add-nodes").disabled = false;
    initialized = true;
  }
  render();
}

async function main() {
  document.body.append(hoverTip);
  const tableEl = document.getElementById("table");
  tableEl.addEventListener("pointerover", (e) => {
    if (e.pointerType === "touch") return;
    const cell = e.target.closest(".has-tip");
    if (cell !== tipAnchor) cell ? showTip(cell) : hideTip();
  });
  tableEl.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    const cell = e.target.closest("td.has-tip");
    if (cell) cell === tipAnchor ? hideTip() : showTip(cell);
  });
  tableEl.addEventListener("pointerleave", hideTip);
  tableEl.addEventListener("focusin", (e) => {
    const cell = e.target.closest(".has-tip");
    if (cell) showTip(cell);
  });
  tableEl.addEventListener("focusout", (e) => {
    if (tipAnchor && !e.currentTarget.contains(e.relatedTarget)) hideTip();
    else if (e.target.closest(".has-tip") === tipAnchor) hideTip();
  });
  document.addEventListener("pointerdown", (e) => {
    if (tipAnchor && !e.target.closest("td.has-tip")) hideTip();
  });
  addEventListener("scroll", hideTip, true);
  addEventListener("resize", hideTip);
  addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
  const link = watchLink();
  if (mine) {
    document.querySelector("h1").textContent = "My nodes";
    document.title = "DashHQ Radar: My nodes";
    document.getElementById("lede").textContent = "Loading your nodes…";
    const edit = document.getElementById("edit-nodes");
    edit.hidden = false;
    edit.after(document.getElementById("csv"));
    document.querySelector(".page-head .actions").remove();
    setupEditNodes(() => rows);
    link.setAttribute("aria-current", "page");
    document.addEventListener("watchchange", () => { if (initialized) render(); });
    everyVisible(refresh, 60_000);
    setInterval(tickEpoch, 1000);
  }
  document.getElementById("watch-bar").prepend(el("nav", { class: "seg", "aria-label": "Node lists" },
    el("a", { class: "btn", href: href("/masternodes"), text: "All nodes", "aria-current": mine ? null : "page" }), link));
  setupAddNodes(() => rows, mine);
  document.getElementById("csv").addEventListener("click", csv);
  const loading = "Loading the masternode list…";
  document.getElementById("cards").replaceChildren(el("li", { class: "empty", text: loading }));
  document.getElementById("table").replaceChildren(el("tbody", {}, el("tr", {}, el("td", { class: "empty", text: loading }))));
  await refresh();
  if (savedY) scrollTo(0, savedY);
}

main();

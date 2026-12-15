import { api, chrome, currentNet, el, fmt, pct, href, countryName, flag, shortHash, badge, ago, nodeStatus, registration, poseBadge, uptimeKind, evoPill, everyVisible, amount,
  MN_FILTERS, mnFilters, mnMatches, dropUnavailableDkg, rememberParams, filterQuery, filterControls, blocksAgo, behind, listTip, credits, inAbout, blocks } from "./common.js";
import { watched, watchButton, watchLink, setupAddNodes, setupEditNodes, withPlatform } from "./watchlist.js";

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
    cell: (m) => el("td", { class: "r", title: m.platform ? `Last epoch: ${credits(m.platform.last_epoch)}` : "" },
      m.platform ? credits(m.platform.d30, 2) : "–", m.platform ? el("small", { class: "under", text: `${blocks(m.platform.epoch_blocks)} this epoch` }) : null) },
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
  column("pose_penalty"), column("uptime_7d"), column("uptime_30d"), column("last_paid_height"), column("platform_d30"),
  { key: "last_blocks", label: "Last epoch", r: true, get: (node) => node.platform?.last_blocks ?? "",
    cell: (node) => el("td", { class: "r", text: node.platform?.last_blocks == null ? "–" : blocks(node.platform.last_blocks) }) },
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
  const list = filtered();
  if (mine) renderSummary(list);
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  state.page = Math.min(state.page, pages - 1);
  const cols = columns();
  const head = el("tr", {}, ...cols.map((c) => el("th", {
    class: `sortable${c.r ? " r" : ""}`, scope: "col", tabindex: 0,
    "aria-sort": state.sort === c.key ? (state.dir > 0 ? "ascending" : "descending") : null,
    onclick: () => sortBy(c.key), onkeydown: (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), sortBy(c.key)),
    text: c.label,
  })));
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
  document.getElementById("lede").textContent = list.length
    ? `${fmt(reachable)} of ${fmt(list.length)} registered nodes reachable · ${fmt(banned)} PoSe-banned`
    : "Track masternodes and evonodes together.";
  document.getElementById("missing-nodes").replaceChildren(...missing.map((id) =>
    el("div", { class: "banner" }, el("a", { href: href(`/mn/${id}`), text: shortHash(id) }), " is missing from the latest list.")));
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
    mine ? el("div", { class: "mn-card-sub", text: `PoSe ${m.pose_penalty ?? "–"} · 30d uptime ${m.uptime_30d == null ? "–" : uptimePct(m.uptime_30d)}` }) : null,
    m.platform ? el("div", { class: "mn-card-sub", text: `Platform: ${credits(m.platform.d30, 2)} in 30 days` +
      (m.platform.next ? `, next block ${inAbout(m.platform.next)}` : "") }) : null,
    mine && m.platform ? el("div", { class: "mn-card-sub", text: `${blocks(m.platform.epoch_blocks)} this epoch · ${blocks(m.platform.last_blocks)} last epoch` }) : null,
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
  const value = (m, c) => (c === "dkg_readiness" ? m.dkg_readiness?.overall : c in platform ? m.platform?.[platform[c]] : m[c]);
  if (mine) {
    cols.push("platform_balance_credits", "drive", "dapi", "platform_last_blocks");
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

import { api, chrome, currentNet, el, fmt, pct, href, countryName, flag, shortHash, badge, ago, nodeStatus, registration, poseBadge, uptimeKind, evoPill,
  MN_FILTERS, mnFilters, mnMatches, dropUnavailableDkg, rememberParams, filterQuery, filterControls, blocksAgo, behind, listTip, credits, inAbout, blocks } from "./common.js";

chrome("masternodes", { ownScroll: true });
const net = currentNet();
const PAGE = 100;

const params = new URLSearchParams(location.search);
const state = {
  ...mnFilters(params),
  sort: params.get("sort") || "registered_height",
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
    cell: (m) => el("td", {}, el("a", { class: "mono", href: href(`/mn/${m.protx}`), text: shortHash(m.protx) }), " ",
      m.type === "Evo" ? filterLink("type", m.type, evoPill(m)) : null) },
  { key: "service", label: "Address", get: (m) => m.service || "", cell: (m) => el("td", { class: "mono", text: m.service || "–" }) },
  { key: "country", label: "Country", get: (m) => countryName(m.country),
    cell: (m) => el("td", { title: countryName(m.country) }, m.country ? filterLink("country", m.country, `${flag(m.country)} ${m.country}`) : "–") },
  { key: "as_org", label: "Hosting", get: (m) => m.as_org || "",
    cell: (m) => el("td", { title: m.asn ? `AS${m.asn} ${m.as_org || ""}` : "", style: { maxWidth: "180px", overflow: "hidden", textOverflow: "ellipsis" } },
      m.as_org ? filterLink("host", m.as_org, m.as_org) : "–") },
  { key: "version", label: "Version", get: (m) => m.version || "",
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
/** The columns for the current filters: the Platform ones only for a list of evonodes. */
const columns = () => COLUMNS.filter((c) => !c.evo || state.type === "Evo");

/** A cell with a value and, under it, the same in the other unit (time or blocks). */
function blockCell(main, under, title) {
  return el("td", { class: "r", title }, main, under ? el("small", { class: "under", text: under }) : null);
}

function filtered() {
  const out = rows.filter((m) => mnMatches(m, state));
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
    sort: state.sort === "registered_height" ? "" : state.sort,
    dir: state.dir < 0 ? "desc" : "",
    page: state.page ? String(state.page + 1) : "",
  });
  document.getElementById("to-map").href = href(`/map${filterQuery(state)}`);
}

function render() {
  const list = filtered();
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
  const emptyText = rows.length ? "No masternode matches these filters." : "No masternode list yet.";
  document.getElementById("cards").replaceChildren(...(pageRows.length ? pageRows.map(cardFor) : [el("li", { class: "empty", text: emptyText })]));
  document.getElementById("table").replaceChildren(el("thead", {}, head), el("tbody", {}, ...(pageRows.length
    ? pageRows.map((m) => el("tr", {}, ...cols.map((c) => c.cell(m))))
    : [el("tr", {}, el("td", { colspan: cols.length, class: "empty", text: emptyText }))])));
  document.getElementById("pager").replaceChildren(
    el("button", { class: "btn", type: "button", disabled: state.page === 0, onclick: () => turn(-1), text: "Previous" }),
    el("span", { text: `Page ${state.page + 1} of ${pages}` }),
    el("button", { class: "btn", type: "button", disabled: state.page >= pages - 1, onclick: () => turn(1), text: "Next" }));
  const active = MN_FILTERS.filter((k) => state[k]).length;
  document.getElementById("match-count").textContent = active && rows.length
    ? `${fmt(list.length)} matching ${list.length === 1 ? "masternode" : "masternodes"}` : "";
  document.getElementById("filters-toggle").textContent = active ? `Filters and sort (${active} on)` : "Filters and sort";
  // Without the list (it failed to load) the page was clamped to 1: keep the address for a reload.
  if (rows.length) remember();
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
  return el("li", {}, el("a", { class: "mn-card", href: href(`/mn/${m.protx}`) },
    el("div", { class: "mn-card-top" }, badge(k, l), poseBadge(m), m.type === "Evo" ? el("span", { class: "pill evo", text: "Evo" }) : null,
      el("span", { class: "mn-card-version", text: m.version || "–" })),
    el("div", { class: "mono mn-card-addr", text: m.service || shortHash(m.protx) }),
    el("div", { class: "mn-card-sub" },
      [m.country ? `${flag(m.country)} ${m.country}` : null, m.as_org, m.uptime_7d != null ? `${uptimePct(m.uptime_7d)} up 7d` : null]
        .filter(Boolean).join(" · ")),
    // Its own line: time and blocks don't fit beside the rest on a phone.
    el("div", { class: "mn-card-sub", text: paid }),
    m.platform ? el("div", { class: "mn-card-sub", text: `Platform: ${credits(m.platform.d30, 2)} in 30 days` +
      (m.platform.next ? `, next block ${inAbout(m.platform.next)}` : "") }) : null));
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
  state.sort = "registered_height";
  state.dir = 1;
}

function renderFilters() {
  normalizeSort();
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
  const text = [cols.join(","), ...filtered().map((m) => cols.map((c) => esc(value(m, c))).join(","))].join("\n");
  const a = el("a", { href: URL.createObjectURL(new Blob([text], { type: "text/csv" })), download: `dash-${net}-masternodes.csv` });
  a.click();
  URL.revokeObjectURL(a.href);
}

async function main() {
  document.getElementById("csv").addEventListener("click", csv);
  const loading = "Loading the masternode list…";
  document.getElementById("cards").replaceChildren(el("li", { class: "empty", text: loading }));
  document.getElementById("table").replaceChildren(el("tbody", {}, el("tr", {}, el("td", { class: "empty", text: loading }))));
  try {
    const data = await api(`${net}/masternodes`);
    rows = data.masternodes;
    dropUnavailableDkg(state, rows);
    tip = listTip(data);
    const reach = rows.filter((m) => m.status === "enabled" && m.reachable === true).length;
    const enabled = rows.filter((m) => m.status === "enabled").length;
    document.getElementById("lede").textContent =
      `${fmt(rows.length)} registered, ${fmt(enabled)} enabled; ${pct(enabled ? reach / enabled : null)} of enabled masternodes answered our latest port check.`;
  } catch (e) {
    document.getElementById("lede").textContent = `Couldn't load the masternode list: ${e.message}`;
  }
  renderFilters();
  render();
  if (savedY) scrollTo(0, savedY);
}

main();

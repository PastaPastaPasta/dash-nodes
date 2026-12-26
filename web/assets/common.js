// Shared page chrome, network selection, fetching and formatting.

export const NETWORKS = ["mainnet", "testnet"];

// The page's network, settled once on load. A link that names its network is a choice too: remember
// it, or the next page (whose links leave ?net out for mainnet) would switch back to the network
// picked before. Only on load, so a tab left open doesn't keep overriding a later switch in another.
const NET = (() => {
  const q = new URLSearchParams(location.search).get("net");
  if (NETWORKS.includes(q)) {
    localStorage.setItem("net", q);
    return q;
  }
  const saved = localStorage.getItem("net");
  return NETWORKS.includes(saved) ? saved : "mainnet";
})();

export function currentNet() {
  return NET;
}

export function setNet(net) {
  localStorage.setItem("net", net);
  const u = new URL(location.href);
  if (net === "mainnet") u.searchParams.delete("net");
  else u.searchParams.set("net", net);
  location.href = u.toString();
}

/** Link to a page on this site, carrying the network along. */
export function href(path) {
  const net = currentNet();
  return net === "mainnet" ? path : `${path}${path.includes("?") ? "&" : "?"}net=${net}`;
}

export async function api(path) {
  // Always ask the server (a cheap 304 when nothing changed): data changes every crawl, and a cached
  // copy would outlive it.
  const r = await fetch(`/api/v1/${path}`, { cache: "no-cache" });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { msg = (await r.json()).error || msg; } catch { /* not json */ }
    throw new Error(msg);
  }
  return r.json();
}

/**
 * Calls `fn` about every `ms` while the page is visible. A hidden tab asks nothing; once it is shown again after a
 * full interval it calls `fn` at once. Every call is a Worker request against a daily allowance.
 */
export function everyVisible(fn, ms) {
  let last = Date.now();
  const tick = () => {
    if (document.hidden || Date.now() - last < ms) return;
    last = Date.now();
    fn();
  };
  setInterval(tick, Math.min(ms, 30_000));
  document.addEventListener("visibilitychange", tick);
}

/** Tiny element builder. Text is always set via textContent (data is untrusted). */
export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "style" && typeof v === "object") Object.assign(e.style, v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

const nf = new Intl.NumberFormat("en-US");
export const fmt = (n) => (n == null ? "–" : nf.format(Math.round(n)));
export const pct = (x, digits = 1) => (x == null ? "–" : `${(x * 100).toFixed(digits)}%`);
/** n of `of` as a percentage cut (not rounded) to 0.1: 3,225 of 4,032 reads 79.9%, never the threshold's 80.0%. */
export const share = (n, of) => `${(Math.floor((n / of) * 1000) / 10).toFixed(1)}%`;
export const dash = (duffs) => (duffs == null ? "–" : `${(duffs / 1e8).toLocaleString("en-US", { maximumFractionDigits: 4 })} DASH`);

/** Platform credits (1 DASH = 100,000,000,000 credits) as DASH: "6.4321 DASH". */
const CREDITS_PER_DASH = 1e11;
export const toDash = (c) => c / CREDITS_PER_DASH;
export const credits = (c, digits = 4) => (c == null ? "–" : `${toDash(c).toLocaleString("en-US", { maximumFractionDigits: digits })} DASH`);
/** Credits as DASH with as many decimals as the size needs: 2,317 DASH, 6.43 DASH, 0.0412 DASH. */
export const amount = (c) => {
  const d = Math.abs(toDash(c));
  return credits(c, d >= 100 ? 0 : d >= 1 ? 2 : 4);
};

export function compact(n) {
  if (Math.abs(n) >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e3) return `${+(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n * 10) / 10);
}

export function ago(ts) {
  if (!ts) return "never";
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// Block counts become time at the chain's average spacing, an estimate: Dash targets 2.5 minutes, but
// since the masternode list began (block 1,028,160, February 2019) blocks have come about every 158 s.
const BLOCK_SECONDS = 158;

/** A span in seconds the way people say it: "40 min", "5 h", "12 days", "8 months", "2.4 years". */
export function duration(s) {
  if (s < 5400) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 129600) return `${Math.round(s / 3600)} h`;
  const d = s / 86400;
  if (d < 60) return `${Math.round(d)} days`;
  if (d < 365) return `${Math.round(d / 30.44)} months`;
  const y = Number((d / 365.25).toFixed(1));
  return `${y} year${y === 1 ? "" : "s"}`;
}

/** A time to come, roughly: "in 40 min", "in 5 h", "in 3 days"; "any moment" when it's due or past. */
export function inAbout(ts) {
  const s = ts - Date.now() / 1000;
  return s < 60 ? "any moment" : `in ${duration(s)}`;
}

/** Time left, for a ticking display: "42m 05s", "10h 02m 05s", "7d 10h 02m"; null once it has run out. */
export function countdown(seconds) {
  const s = Math.floor(seconds);
  if (!(s > 0)) return null;
  const two = (n) => String(n).padStart(2, "0");
  const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
  if (d) return `${d}d ${two(h)}h ${two(m)}m`;
  return h ? `${h}h ${two(m)}m ${two(s % 60)}s` : `${m}m ${two(s % 60)}s`;
}

/** "the last 55 days", "the last 6 h": the span a pace is over, given in days; null when there's none. */
export const lastSpan = (d) => (d > 0 ? `the last ${duration(d * 86400)}` : null);

export const blocks = (n) => `${fmt(n)} block${n === 1 ? "" : "s"}`;
/** About how long n blocks take: "8 months". */
export const blockSpan = (n) => duration(n * BLOCK_SECONDS);
/** About how many blocks come in s seconds. */
export const blocksIn = (s) => Math.round(s / BLOCK_SECONDS);

/**
 * How far a height is behind the tip, as ["8 months ago", "129,400 blocks"]; null at the tip or past
 * it (the masternode list can be a block ahead of the payments index the tip comes from).
 */
export function behind(tip, height) {
  const n = tip - height;
  return n > 0 ? [`${blockSpan(n)} ago`, blocks(n)] : null;
}

/** A past height in time and blocks: "8 months ago · 129,400 blocks". */
export function blocksAgo(tip, height) {
  const b = behind(tip, height);
  return b ? b.join(" · ") : "in the latest block";
}

/** A height, and about when it was if the tip is known: "2,435,262, about 8 months ago". */
export function heightWhen(height, tip) {
  if (!(height > 0) || !tip) return fmt(height);
  const b = behind(tip, height);
  return `${fmt(height)}, ${b ? `about ${b[0]}` : "the latest block"}`;
}

/**
 * The tip for a masternode list: the API's (the payments index's top), or the latest payment the list
 * knows of if that's higher, since the index can fall behind the list.
 */
export const listTip = (data) => Math.max(data.tip ?? 0, ...data.masternodes.map((m) => m.last_paid_height || 0)) || null;

export function dateTime(ts) {
  return new Date(ts * 1000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";
}

const regions = (() => { try { return new Intl.DisplayNames(["en"], { type: "region" }); } catch { return null; } })();
export function countryName(code) {
  if (!code || code === "Unknown") return "Unknown";
  try { return regions?.of(code) || code; } catch { return code; }
}
export function flag(code) {
  if (!code || code.length !== 2) return "";
  return String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1a5 + c.charCodeAt(0)));
}

export function shortHash(h, n = 8) {
  return h && h.length > 2 * n ? `${h.slice(0, n)}…${h.slice(-4)}` : h || "";
}

/** "Frankfurt, Germany" behind its flag; empty when the country is unknown. */
export function place(m) {
  return m.country ? `${flag(m.country)} ${[m.city, countryName(m.country)].filter(Boolean).join(", ")}` : "";
}

export const evoPill = (m) => (m.type === "Evo" ? el("span", { class: "pill evo", text: "Evo" }) : null);

/** Status badge: color is never the only signal, the label always rides along. */
export function badge(kind, label) {
  return el("span", { class: `badge ${kind}` }, el("i"), label);
}

// Two separate questions about a masternode: does it answer our port check (reachability), and is it
// in good standing on the network (registration: enabled or PoSe-banned)? A banned masternode can still
// answer, and an enabled one can be down.
export const REACH = ["Reachable", "Unreachable", "Not checked"];
export const REGISTRATION = ["Enabled", "PoSe-banned"];

/** Reachability as [badge kind, label], one of REACH (`unchecked` renames the last). */
export function nodeStatus(m, unchecked = "Not checked") {
  if (m.reachable === true) return ["good", "Reachable"];
  if (m.reachable === false) return ["critical", "Unreachable"];
  return ["none", unchecked];
}

export const registration = (m) => (m.status === "pose_banned" ? "PoSe-banned" : "Enabled");
export const poseBadge = (m) => (m.status === "pose_banned" ? badge("serious", "PoSe-banned") : null);

// DKG readiness (readiness.rs): would quorum members vote this masternode a bad connection under the
// rules of the Core release in `rules.release` (Dash Core 24)? Each check is "pass", "fail" or "unknown"; the thresholds come from the API.
// `rules.protocol_check` false (PROTOCOL_CHECK in readiness.rs) leaves the protocol check out of the data.
export const DKG_CHECKS = [
  ["protocol", "Protocol version"],
  ["relay", "Transaction relay"],
  ["filters", "Compact block filters"],
  ["reachable", "Reachable"],
  ["platform_ban", "No Platform ban"],
];
export const DKG_OVERALL = { pass: ["good", "Ready"], fail: ["critical", "Not ready"], unknown: ["none", "Unknown"] };
/** The `dkg` filter: overall state, or masternodes failing one check. */
export const DKG_OPTIONS = [["ready", "Ready"], ["not-ready", "Not ready"], ["unknown", "Unknown"],
  ...DKG_CHECKS.map(([k, label]) => [k, `Fails: ${label.toLowerCase()}`])];
const DKG_OVERALL_OF = { ready: "pass", "not-ready": "fail", unknown: "unknown" };
/**
 * DKG_OPTIONS without the checks the data leaves out (the protocol check while `rules.protocol_check` is
 * false), which no row could match.
 */
export const dkgOptions = (rows) => {
  const withChecks = rows.filter((r) => r.dkg_readiness?.checks);
  return withChecks.length
    ? DKG_OPTIONS.filter(([k]) => k in DKG_OVERALL_OF || withChecks.some((r) => k in r.dkg_readiness.checks))
    : DKG_OPTIONS;
};
/** Clears a `dkg` filter on a check the data leaves out (a link from when it had it), rather than match nothing. */
export function dropUnavailableDkg(f, rows) {
  if (f.dkg && !dkgOptions(rows).some(([k]) => k === f.dkg)) f.dkg = "";
}

/** Data published before readiness existed has none: such rows aren't filtered out. */
function dkgMatches(m, v) {
  const r = m.dkg_readiness;
  if (!r) return true;
  return v in DKG_OVERALL_OF ? r.overall === DKG_OVERALL_OF[v] : r.checks[v] === "fail";
}

/** Masternode filters shared by the list and the map, so either page can link to the other. */
export const MN_FILTERS = ["q", "type", "reach", "status", "version", "country", "host", "dkg"];

export function mnFilters(params) {
  const f = Object.fromEntries(MN_FILTERS.map((k) => [k, params.get(k) || ""]));
  // Links from before reachability and registration were separate: ?status=Unreachable and the like.
  if (REACH.includes(f.status)) [f.reach, f.status] = [f.reach || f.status, ""];
  // An unknown readiness value (a stale or mistyped link) would hide every row: ignore it.
  if (!DKG_OPTIONS.some(([v]) => v === f.dkg)) f.dkg = "";
  return f;
}

/** Hosting filter: "AS24940" for one network, or a provider's name for all of its networks. */
function hostMatches(m, host) {
  const asn = /^AS(\d+)$/.exec(host);
  return asn ? String(m.asn) === asn[1] : (m.as_org || "Unknown") === host;
}

export function mnMatches(m, f) {
  if (f.type && m.type !== f.type) return false;
  if (f.reach && nodeStatus(m)[1] !== f.reach) return false;
  if (f.status && registration(m) !== f.status) return false;
  if (f.host && !hostMatches(m, f.host)) return false;
  if (f.version && (m.version || "Unknown") !== f.version) return false;
  if (f.country && (m.country || "Unknown") !== f.country) return false;
  if (f.dkg && !dkgMatches(m, f.dkg)) return false;
  const q = f.q.trim().toLowerCase();
  if (q) {
    const hay = [m.protx, m.service, m.payout_address, m.as_org, m.user_agent, m.platform_node_id, m.city].join(" ").toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

/** Writes the filters in `f` plus any `extra` params into the address bar (empty ones removed) without a reload. */
export function rememberParams(f, extra = {}) {
  const u = new URL(location.href);
  for (const [k, v] of [...MN_FILTERS.map((k) => [k, f[k]]), ...Object.entries(extra)]) {
    if (v) u.searchParams.set(k, v);
    else u.searchParams.delete(k);
  }
  history.replaceState(null, "", u);
}

/** The current page's filters as a query string for a link to another page. */
export function filterQuery(f) {
  const s = new URLSearchParams(MN_FILTERS.filter((k) => f[k]).map((k) => [k, f[k]])).toString();
  return s ? `?${s}` : "";
}

/** One option list per filter, with counts, ordered most common first. */
export function countBy(rows, key) {
  const m = new Map();
  for (const r of rows) { const k = key(r); m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

/** A select bound to `f[name]`: choosing stores the value and calls onChange. `any` names the empty option. */
export function filterSelect(f, name, label, options, onChange, any = "All") {
  const s = el("select", { "aria-label": label, onchange: () => { f[name] = s.value; onChange(); } },
    el("option", { value: "", text: any }), ...options.map(([v, t]) => el("option", { value: v, text: t })));
  s.value = f[name];
  return s;
}

/** Search box bound to `f.q`, applied 150 ms after typing stops. */
export function searchBox(f, onChange, placeholder, label) {
  const search = el("input", { type: "search", placeholder, value: f.q, "aria-label": label });
  let timer;
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => { f.q = search.value; onChange(); }, 150); });
  return search;
}

export const TYPE_OPTIONS = [["Regular", "Regular"], ["Evo", "Evo"]];
export const versionOptions = (rows) => countBy(rows, (r) => r.version || "Unknown").map(([v, n]) => [v, `${v} (${fmt(n)})`]);
export const countryOptions = (rows) => countBy(rows, (r) => r.country || "Unknown").map(([c, n]) => [c, `${flag(c)} ${countryName(c)} (${fmt(n)})`]);
/** Hosting providers by name, plus the one network (AS…) a link may have picked. */
export function hostOptions(rows, current) {
  const opts = countBy(rows, (r) => r.as_org || "Unknown").map(([o, n]) => [o, `${o} (${fmt(n)})`]);
  if (/^AS\d+$/.test(current || "")) {
    const of = rows.filter((r) => hostMatches(r, current));
    opts.unshift([current, `${current}${of[0]?.as_org ? ` ${of[0].as_org}` : ""} (${fmt(of.length)})`]);
  }
  return opts;
}

/**
 * Search box and selects for the shared masternode filters. They edit `f` in place and call
 * onChange; option lists and counts come from `rows`.
 */
export function filterControls(rows, f, onChange) {
  const select = (name, label, options) => el("label", {}, label, filterSelect(f, name, label, options, onChange));
  return [
    searchBox(f, onChange, "ProTx, IP, payout address, hosting…", "Search"),
    select("type", "Type", TYPE_OPTIONS),
    select("reach", "Reachability", REACH.map((s) => [s, s])),
    select("status", "Registration", REGISTRATION.map((s) => [s, s])),
    select("version", "Version", versionOptions(rows)),
    select("country", "Country", countryOptions(rows)),
    select("host", "Hosting", hostOptions(rows, f.host)),
    select("dkg", "DKG readiness", dkgOptions(rows)),
  ];
}

/** Badge kind for a share of port checks answered (0..1). */
export function uptimeKind(share) {
  if (share >= 0.99) return "good";
  if (share >= 0.9) return "warning";
  return "critical";
}

export function tile(label, value, foot) {
  return el("div", { class: "tile" }, el("div", { class: "label", text: label }), el("div", { class: "value" }, value), el("div", { class: "foot" }, foot));
}

export function card(title, sub, body) {
  return el("section", { class: "card" }, el("div", { class: "card-head" }, el("h2", { text: title }), el("span", { class: "sub", text: sub })), body);
}

/** Gives each cell its column's name, which stacked tables show as the row label on phones. */
export function labelled(heads, tr) {
  let i = 0;
  for (const td of tr.children) {
    td.dataset.label ||= heads[i];
    i += Number(td.getAttribute("colspan") || 1);
  }
  return tr;
}

/** A two-column table of [label, value] rows; falsy rows are skipped and a missing value shows "–". */
export function kv(rows) {
  return el("table", { class: "data kv" }, el("tbody", {}, ...rows.filter(Boolean).map(([k, v]) => el("tr", {}, el("td", { text: k }), el("td", {}, v ?? "–")))));
}

const SUN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`;
const LINK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>`;
const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
const MORE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h10"/></svg>`;
const MOON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`;

function applyTheme() {
  const t = localStorage.getItem("theme");
  if (t) document.documentElement.dataset.theme = t;
}
applyTheme();

function isDark() {
  const t = document.documentElement.dataset.theme;
  return t ? t === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Renders header and footer. `page` marks the current nav item; full-screen pages skip the footer; `ownScroll` pages
 * restore their own scroll position, so a `#section` in the address isn't followed there. */
export function chrome(page, { footer = true, ownScroll = false } = {}) {
  const net = currentNet();
  document.title = `${document.title}${net === "testnet" ? " · testnet" : ""}`;
  const nav = el("nav", { class: "main" },
    ...[["overview", "/", "Overview"], ["masternodes", "/masternodes", "Masternodes"], ["platform", "/platform", "Platform"], ["changes", "/changes", "Changes"], ["map", "/map", "Map"], ["api", "/api", "API"]].map(([id, path, label]) =>
      el("a", { href: href(path), class: ["api", "changes", "overview"].includes(id) ? `nav-${id}` : null, "aria-current": id === page ? "page" : null, text: label })));
  const seg = el("div", { class: "seg net", role: "group", "aria-label": "Network" },
    ...NETWORKS.map((n) => el("button", {
      type: "button", "data-net": n, "aria-pressed": String(n === net),
      onclick: () => n !== net && setNet(n), "aria-label": n === "mainnet" ? "Mainnet" : "Testnet",
    }, n === "mainnet" ? "Mainnet" : "Testnet")));
  const status = el("span", { class: "chain-status", id: "chain-status" }, el("span", { class: "dot" }), "connecting…");
  const theme = el("button", { class: "theme-toggle", type: "button", "aria-label": "Toggle dark mode", title: "Toggle dark mode" });
  const paintTheme = () => { theme.innerHTML = isDark() ? SUN : MOON; };
  const themeChanged = () => { paintTheme(); window.dispatchEvent(new Event("themechange")); };
  theme.addEventListener("click", () => {
    const next = isDark() ? "light" : "dark";
    localStorage.setItem("theme", next);
    document.documentElement.dataset.theme = next;
    themeChanged();
  });
  paintTheme();
  // Named here because narrow screens hide the text and the logo is decoration.
  // Phones show a short name and, where the network switch is in the menu, which network this is.
  const brand = el("a", { class: "brand", href: href("/"), "aria-label": net === "testnet" ? "DashHQ Radar, testnet" : "DashHQ Radar, mainnet" });
  brand.append(el("img", { src: "/assets/icons/mark-96.png", alt: "", width: 22, height: 22 }));
  brand.append(el("span", { class: "brand-name", text: "DashHQ Radar" }), el("span", { class: "brand-short", text: "Radar" }));
  brand.append(el("b", { class: `net-badge ${net}`, text: net === "testnet" ? "Testnet" : "Mainnet" }));
  // Phones: the network switch, theme and status fold into a menu behind one button.
  const more = el("button", { class: "more-toggle", type: "button", "aria-label": "More pages, network and display", "aria-expanded": "false", "aria-controls": "top-right" });
  more.innerHTML = MORE;
  const right = el("div", { class: "top-right", id: "top-right" }, status, seg,
    el("div", { class: "menu-row" }, theme, el("a", { class: "menu-only", href: href("/api"), text: "API" }),
      el("a", { class: "menu-narrow", href: href("/changes"), "aria-current": page === "changes" ? "page" : null, text: "Changes" })));
  const header = el("header", { class: "top" }, el("div", { class: "top-inner" }, brand, nav, more, right));
  const setMenu = (open) => { header.classList.toggle("menu-open", open); more.setAttribute("aria-expanded", String(open)); };
  more.addEventListener("click", (e) => { e.stopPropagation(); setMenu(!header.classList.contains("menu-open")); });
  // A tap outside the open menu only closes it, as with a native menu: it doesn't also follow the link
  // or press the button underneath.
  document.addEventListener("click", (e) => {
    if (!header.classList.contains("menu-open") || right.contains(e.target) || more.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    setMenu(false);
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !header.classList.contains("menu-open")) return;
    const inside = right.contains(document.activeElement);
    setMenu(false);
    if (inside) more.focus();
  });
  document.body.prepend(header);
  sectionLinks();
  if (!ownScroll) followHash();

  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (!localStorage.getItem("theme")) themeChanged(); });
  if (footer) document.body.append(el("footer", { class: "bottom" }, el("div", { class: "inner" },
    el("span", {}, "DashHQ Radar, an independent Dash network monitor. It crawls the P2P network every 15 minutes from one vantage point; reachability is as seen from there."),
    el("span", {},
      el("a", { href: href("/api"), text: "API" }), " · ",
      "IP geolocation by ", el("a", { href: "https://db-ip.com", text: "DB-IP" }), " (CC BY 4.0)"))));
  refreshStatus();
  everyVisible(refreshStatus, 5 * 60_000);
}

// ---- section links: every section marked `data-anchor="<name>"` (with a stable id) gets a link beside its heading ----

/** Puts a link beside each `[data-anchor][id]` section's first heading, now and whenever a page (re)renders one. The
 * link sits next to the heading, not in it, so headings and the regions they label keep their own names. */
function sectionLinks() {
  const status = el("div", { class: "sr-only", role: "status" }); // the icon change is invisible to screen readers
  document.body.append(status);
  let statusTimer;
  const add = () => {
    for (const section of document.querySelectorAll("[data-anchor][id]")) {
      const heading = section.querySelector("h1, h2, h3");
      if (!heading || heading.parentElement.classList.contains("anchored")) continue;
      const name = section.dataset.anchor || heading.textContent.trim();
      const link = el("a", { class: "anchor", href: `#${section.id}`, title: "Copy a link to this section", "aria-label": `Link to this section: ${name}` });
      const show = (copied) => { link.classList.toggle("copied", copied); link.innerHTML = copied ? CHECK : LINK; };
      let timer;
      // A plain click follows the link (the address keeps its query: scope, filters, network) and copies it.
      link.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const say = (text) => {
          status.textContent = text;
          clearTimeout(statusTimer);
          statusTimer = setTimeout(() => { status.textContent = ""; }, 1600);
        };
        // No clipboard (an insecure context, an old browser) or a refused write: say so; the address still has the link.
        const copy = navigator.clipboard ? navigator.clipboard.writeText(link.href) : Promise.reject(new Error("no clipboard"));
        copy.then(() => {
          show(true);
          say(`Link copied: ${name}`);
          clearTimeout(timer);
          timer = setTimeout(() => show(false), 1600);
        }, () => say(`Couldn't copy the link: ${name}`));
      });
      show(false);
      const wrap = el("div", { class: "anchored" });
      heading.replaceWith(wrap);
      wrap.append(heading, link);
    }
  };
  add();
  new MutationObserver(add).observe(document.querySelector("main") || document.body, { childList: true, subtree: true });
}

/** Sections fill in after their data arrives, so the browser's own jump to `#section` lands too early, or on a
 * hidden section. Until the reader scrolls, taps or types, keep the section at the top as the page grows. Back and
 * Forward are left to the browser, which puts the reader where they were. */
function followHash() {
  let id;
  try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; } // a malformed hash isn't ours
  if (!id) return;
  if (performance.getEntriesByType("navigation")[0]?.type === "back_forward") {
    history.scrollRestoration = "auto"; // in case an earlier visit left before following stopped
    return;
  }
  const land = () => {
    const target = document.getElementById(id);
    if (target?.hasAttribute("data-anchor") && target.getClientRects().length) target.scrollIntoView({ block: "start" });
  };
  const resize = new ResizeObserver(land);
  const reader = new AbortController();
  // Manual only while following: a reload lands on the section too, but later Back/Forward between sections
  // (entries copy this mode) scroll as usual.
  history.scrollRestoration = "manual";
  const stop = () => { resize.disconnect(); reader.abort(); history.scrollRestoration = "auto"; };
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown", "hashchange", "pagehide"]) {
    addEventListener(type, stop, { capture: true, passive: true, signal: reader.signal });
  }
  resize.observe(document.body);
  setTimeout(stop, 20_000);
}

const STALE_AFTER = 45 * 60; // three missed crawls

async function refreshStatus() {
  const box = document.getElementById("chain-status");
  try {
    const s = await api("status");
    const n = s.networks[currentNet()];
    if (!n) { box.replaceChildren(el("span", { class: "dot warn" }), "network not monitored"); return; }
    const c = n.chain;
    let dot = "ok", text;
    if (!c.synced) {
      dot = "warn";
      text = `dashd syncing · ${(c.verification_progress * 100).toFixed(1)}%`;
    } else {
      text = `block ${fmt(c.blocks)}`;
      if (n.crawl.last_finished) text += ` · crawled ${ago(n.crawl.last_finished)}`;
      if (n.crawl.running) text += " · crawling now";
    }
    if (c.error) dot = "warn";
    // The site keeps serving the last published data if the crawler stops; say so once it's clearly old.
    const age = n.crawl.last_finished ? Date.now() / 1000 - n.crawl.last_finished : 0;
    const stale = age > STALE_AFTER;
    if (stale) { dot = "warn"; text = `last crawl ${ago(n.crawl.last_finished)}`; }
    document.getElementById("stale-bar")?.remove();
    if (stale) {
      const bar = el("div", { class: "stale-bar", id: "stale-bar", role: "status" },
        `This data is from ${ago(n.crawl.last_finished)}; the crawler hasn't published since.`);
      // Full-screen pages float it over the map; others get a strip under the header.
      if (document.body.classList.contains("app")) document.querySelector("main").prepend(bar);
      else document.querySelector("header.top").after(bar);
    }
    box.replaceChildren(el("span", { class: `dot ${dot}` }), text);
    box.title = c.dashd_version ? `Our dashd: ${c.dashd_version}` : "";
  } catch {
    box.replaceChildren(el("span", { class: "dot warn" }), "status unavailable");
  }
}

/** Segmented control over [value, text, disabled?] options. Returns the element; calls onChange(value). */
export function segmented(options, value, onChange, label) {
  const root = el("div", { class: "seg", role: "group", "aria-label": label });
  const paint = (v) => root.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === v)));
  for (const [v, text, disabled] of options) {
    root.append(el("button", { type: "button", "data-v": v, disabled, onclick: () => { paint(v); onChange(v); }, text }));
  }
  paint(value);
  return root;
}

// ---- registration changes (collector.rs records them; the masternode page and /changes show them) ----

const CHANGE_LABELS = {
  registered: "Registered", removed: "Left the list", returned: "Back in the list", service: "Core P2P address", platform_p2p: "Platform P2P address",
  platform_https: "Platform HTTPS address", platform_node_id: "Platform node ID", payout_address: "Payout address",
  operator_payout_address: "Operator payout address", owner_address: "Owner address", voting_address: "Voting address",
  pubkey_operator: "Operator key", operator_reward: "Operator reward", pose: "PoSe status",
};

/** Kinds of change, for filtering the feed. */
export const CHANGE_KINDS = [
  ["joins", "Registrations and removals", (f) => f === "registered" || f === "removed" || f === "returned"],
  ["pose", "PoSe bans and revivals", (f) => f === "pose"],
  ["address", "Address changes", (f) => ["service", "platform_p2p", "platform_https"].includes(f)],
  ["keys", "Payout and key changes", (f) => ["payout_address", "operator_payout_address", "owner_address", "voting_address", "pubkey_operator", "platform_node_id", "operator_reward"].includes(f)],
];

/** A stored value as people read it. */
function changeValue(field, v) {
  if (v == null || v === "") return "–";
  if (field === "pose") return v === "enabled" ? "Enabled" : v.replace(/^banned at (\d+)$/, (_, h) => `Banned at block ${fmt(Number(h))}`);
  if (field === "operator_reward") return `${v}%`;
  if (field === "pubkey_operator" || field === "platform_node_id") return shortHash(v, 10);
  return v;
}

/** "Payout address: Xa… → Xb…", or "Registered (1.2.3.4:9999)" for joins and leaves. */
export function changeText(c) {
  const label = CHANGE_LABELS[c.field] || c.field;
  if (c.field === "registered" || c.field === "returned") return c.new ? `${label} at ${c.new}` : label;
  if (c.field === "removed") return c.old ? `${label} (was at ${c.old})` : label;
  return `${label}: ${changeValue(c.field, c.old)} → ${changeValue(c.field, c.new)}`;
}

/** Badge kind for a change: bans stand out, revivals and joins read as good news. */
export function changeKind(c) {
  if (c.field === "pose") return c.new === "enabled" ? "good" : "serious";
  if (c.field === "registered" || c.field === "returned") return "good";
  if (c.field === "removed") return "critical";
  return "none";
}

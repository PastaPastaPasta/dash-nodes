import { api, badge, card, chrome, compact, currentNet, dateTime, el, fmt, href, kv, labelled, searchBox, segmented, share, shortHash, tile } from "./common.js";

// Unlisted: chrome() has no nav item for this page, so none is marked current.
chrome("quantum");
const net = currentNet();
const PAGE = 200;
/** A large amount in a tile: short, with the exact figure on hover. */
const amount = (duffs) => el("span", { title: `${dashOf(duffs)} DASH`, text: `${compact(duffs / 1e8)} DASH` });
const dashOf = (duffs) => (duffs / 1e8).toLocaleString("en-US", { maximumFractionDigits: 0 });
const explorer = (a) => `https://explorer.dashhq.org/address/${encodeURIComponent(a)}${net === "testnet" ? "?network=testnet" : ""}`;

const REASONS = {
  spent: ["Has spent", "Spending an output shows the key (or a P2SH redeem script with its keys) in the input."],
  p2pk: ["Holds a bare-pubkey output", "An output paying the public key itself, not its hash."],
  registration: ["Signed a masternode registration", "A ProRegTx named an output at this address as its collateral, so it carries this key's signature, from which the public key can be recovered."],
  key_reuse: ["Is a masternode owner or voting key", "Those keys sign on Core and Platform, so the key counts as exposed whether or not it has signed yet."],
};
const VERDICT = { true: ["good", "Safe"], false: ["critical", "Exposed"], null: ["none", "Not checked yet"] };

let doc = null;
const f = { q: "", verdict: "", kind: "" };
let shown = PAGE;

function matches(r) {
  if (f.verdict && String(r.safe) !== f.verdict) return false;
  if (f.kind === "mn" && !r.masternodes) return false;
  if (f.kind === "other" && r.masternodes) return false;
  return !f.q || r.address.toLowerCase().includes(f.q.trim().toLowerCase());
}

function totals() {
  const t = doc.totals;
  const all = t.all;
  const part = (b) => `${fmt(b.addresses)} addresses · ${share(b.balance, all.balance || 1)} of the DASH`;
  document.getElementById("totals").replaceChildren(
    tile("Addresses over 100 DASH", fmt(all.addresses), `${dashOf(all.balance)} DASH`),
    tile("Public key on chain", amount(t.exposed.balance), part(t.exposed)),
    tile("Never on chain (safe)", amount(t.safe.balance), part(t.safe)),
    tile("Not checked yet", amount(t.unknown.balance), part(t.unknown)));
}

function explain() {
  const n = (k) => fmt(doc.exposed_by[k] ?? 0);
  const rules = card("When a public key is on chain", "the rules for every address", el("div", {},
    el("p", { class: "sub", text: "A quantum computer could work a private key out from its public key, but not from an address, which is only a hash of it. An address is exposed once any of these is on chain:" }),
    kv(Object.entries(REASONS).map(([k, [label, why]]) => [`${label} (${n(k)})`, why])),
    el("p", { class: "sub", text: "Only the chain counts: keys shown elsewhere, such as in signed messages, aren't. Not seen: the same key under its other encoding, or inside some other script. A P2SH address is safe until it spends. Each address is one row: none are grouped by owner." })));
  const m = doc.masternodes;
  const mn = card("Masternode collateral", "every registered masternode", m ? kv([
    ["Quantum safe", `${fmt(m.safe)} of ${fmt(m.masternodes)} (${share(m.safe, m.masternodes || 1)})`],
    ["Collateral safe", `${fmt(m.collateral.safe)} of ${fmt(m.collateral.safe + m.collateral.exposed + m.collateral.unknown + (m.collateral.keyless ?? 0))} DASH`],
    ["Registration signed with the collateral key", fmt(m.exposed_by.registration)],
    ["Collateral address has spent", fmt(m.exposed_by.spent)],
    ["Collateral key is another masternode's owner or voting key", fmt(m.exposed_by.key_reuse ?? 0)],
    m.keyless ? ["Shared collateral, held by no key of its own", fmt(m.keyless)] : null,
    m.unknown ? ["Not checked yet", fmt(m.unknown)] : null,
  ]) : el("p", { class: "sub", text: "Not available." }));
  document.getElementById("explain").replaceChildren(rules, mn);
}

function table() {
  const heads = ["#", "Address", "Balance", "Public key", "Why"];
  const rows = doc.addresses.map((r, i) => [r, i + 1]).filter(([r]) => matches(r));
  const row = ([r, rank]) => labelled(heads, el("tr", {},
    el("td", { class: "num", text: fmt(rank) }),
    el("td", {}, el("a", { class: "mono", href: explorer(r.address), text: r.address }),
      ...(r.masternodes || []).map((m) => [" ", el("a", { class: `pill${m.type === "Evo" ? " evo" : ""}`, href: href(`/mn/${m.protx}`),
        title: `Masternode ${m.protx}`, text: `${m.type === "Evo" ? "Evonode" : "Masternode"} ${shortHash(m.protx, 6)}` })])),
    el("td", { class: "num", text: `${dashOf(r.balance)} DASH` }),
    el("td", {}, badge(...VERDICT[String(r.safe)])),
    el("td", { text: r.exposed_by.map((e) => REASONS[e]?.[0] ?? e).join(", ") || "–" })));
  document.getElementById("quantum-table").replaceChildren(
    el("thead", {}, el("tr", {}, ...heads.map((h) => el("th", { text: h })))),
    el("tbody", {}, ...(rows.length ? rows.slice(0, shown).map(row)
      : [el("tr", {}, el("td", { colspan: heads.length, class: "empty", text: "No address matches." }))])));
  const left = rows.length - Math.min(shown, rows.length);
  document.getElementById("shown").textContent = `${fmt(Math.min(shown, rows.length))} of ${fmt(rows.length)} matching addresses, largest first.`;
  document.getElementById("more-wrap").replaceChildren(left > 0
    ? el("button", { type: "button", class: "btn", text: `Show ${fmt(Math.min(PAGE, left))} more`, onclick: () => { shown += PAGE; table(); } })
    : "");
}

function filters() {
  const again = () => { shown = PAGE; table(); };
  document.getElementById("filters").replaceChildren(
    segmented([["", "Every verdict"], ["false", "Exposed"], ["true", "Safe"], ["null", "Not checked"]], f.verdict, (v) => { f.verdict = v; again(); }, "Verdict"),
    segmented([["", "All addresses"], ["mn", "Masternode collateral"], ["other", "Other"]], f.kind, (v) => { f.kind = v; again(); }, "Kind of address"),
    searchBox(f, again, "Find an address", "Find an address"));
}

async function main() {
  const lede = document.getElementById("lede");
  try {
    doc = await api(`${net}/quantum`);
  } catch (e) {
    lede.textContent = `Couldn't load the list: ${e.message}`;
    return;
  }
  if (!doc.addresses.length) {
    lede.textContent = "The list of large addresses hasn't been read yet. Try again in a few minutes.";
    return;
  }
  lede.textContent = `Every address holding more than ${fmt(doc.min_balance / 1e8)} DASH, and whether its public key is on chain.` +
    `${doc.height ? ` As of block ${fmt(doc.height)}` : ""}${doc.fetched ? `${doc.height ? "," : ""} read ${dateTime(doc.fetched)}` : ""}.` +
    " Addresses come from Hyphen's index, masternodes from our dashd.";
  totals();
  explain();
  filters();
  table();
}

main();

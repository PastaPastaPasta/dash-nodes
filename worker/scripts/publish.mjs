// Publisher: copies what the crawler's API serves into the Worker's R2, so nodes.dashhq.org never
// talks to the crawler host. Runs next to the app (deploy/docker-compose.yml, service "publisher").
//
//   node scripts/publish.mjs            loop: status and activation every minute, Platform rewards every two (the
//                                       upgrade vote is read that often), a network's documents after each of its
//                                       crawls (and hourly), retrying a failed network with backoff
//   node scripts/publish.mjs --once     one full pass, then exit (also: seeding a local `wrangler dev`)
//
// Env: SOURCE (the app, e.g. http://app:8080), NETWORKS (default "mainnet testnet"),
//      STATE_FILE (optional: remembers what was uploaded across restarts), and where to:
//      - R2_ENDPOINT (https://<account id>.r2.cloudflarestorage.com), R2_ACCESS_KEY_ID(_FILE),
//        R2_SECRET_ACCESS_KEY(_FILE): straight into the data bucket over R2's S3 API.
//        Production does this: each upload through the Worker is a Worker request, and the Free plan
//        allows 100k a day.
//      - otherwise TARGET (e.g. http://127.0.0.1:8787 for `wrangler dev`) and INGEST_TOKEN(_FILE): the
//        Worker's `PUT /_ingest/<key>`.
// Documents whose content didn't change since the last upload are skipped. Within a network, documents
// go up in dependency order (payments, masternode details, then the list and summaries that link to them).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { KEY, SCOPES, DIMS, DAYS, MAX_TOP, SHARDS, PAYMENT_BUCKET, shardKey } from "../src/api.js";
import { bucket } from "./r2.mjs";

const SOURCE = process.env.SOURCE || "http://127.0.0.1:8080";
const TARGET = process.env.TARGET || "http://127.0.0.1:8788";
const R2_ENDPOINT = process.env.R2_ENDPOINT || "";
/** The Worker's DATA binding (wrangler.jsonc); not configurable, so the two can't drift apart. */
const R2_BUCKET = "dash-nodes-data";
/** Where uploads go; what was uploaded is remembered per destination (see loadState). */
const DESTINATION = R2_ENDPOINT ? `r2:${R2_ENDPOINT}/${R2_BUCKET}` : `ingest:${TARGET}`;
const NETS = (process.env.NETWORKS || "mainnet testnet").split(/\s+/).filter(Boolean);
const STATE_FILE = process.env.STATE_FILE || "";
/** A network is republished at least this often even without a new crawl (list and payments move). */
const REFRESH_EVERY = 60 * 60_000;
/** Dash Core's releases are fetched from GitHub this often (unauthenticated: 60 requests an hour). */
const RELEASES_EVERY = 60 * 60_000;
/** Platform rewards between crawls: the crawler reads the upgrade vote every two minutes (rewards.rs VOTE_INTERVAL). */
const PLATFORM_EVERY = 2 * 60_000;
const once = process.argv.includes("--once");

/** A secret from env `name`, else from the file in `${name}_FILE` (or `file`); "" if neither has one. */
function readSecret(name, file) {
  if (process.env[name]) return process.env[name];
  file = process.env[`${name}_FILE`] || file;
  try {
    return readFileSync(file, "utf8").trim();
  } catch (e) {
    if (e.code !== "ENOENT") log(`can't read ${file}: ${e.code}`);
    return "";
  }
}

/** Sends one document's JSON to `key`, resolving to the Response; null until its secrets are in place. */
function uploader() {
  if (R2_ENDPOINT) {
    const accessKeyId = readSecret("R2_ACCESS_KEY_ID", "/run/secrets/r2_access_key_id");
    const secretAccessKey = readSecret("R2_SECRET_ACCESS_KEY", "/run/secrets/r2_secret_access_key");
    if (!accessKeyId || !secretAccessKey) return null;
    const b = bucket({ endpoint: R2_ENDPOINT, name: R2_BUCKET, accessKeyId, secretAccessKey });
    return (key, body) => b.put(key, body);
  }
  const token = readSecret("INGEST_TOKEN", "/run/secrets/ingest_token");
  if (!token) return null;
  return (key, body) => fetch(`${TARGET}/_ingest/${key}`, {
    method: "PUT", body: gzipSync(body),
    headers: { authorization: `Bearer ${token}`, "x-body-encoding": "gzip", "content-type": "application/json" },
  });
}
let send = null;
const needs = R2_ENDPOINT ? "R2 credentials (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)" : "ingest token (INGEST_TOKEN / INGEST_TOKEN_FILE)";

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `request()`, retried up to `tries` times with a growing pause unless `permanent(status)`; returns the last response. */
async function fetchRetry(request, tries, pause, permanent = () => false) {
  for (let n = 1; ; n++) {
    const r = await request().catch((e) => ({ ok: false, status: e.message, text: async () => "" }));
    if (r.ok || n >= tries || permanent(r.status)) return r;
    await sleep(pause * n);
  }
}

async function get(path, final = [], timeoutMs = null) {
  // 404 for an endpoint this build doesn't have, 400 for a parameter it doesn't know (and `final`, statuses the
  // caller expects); anything else is worth a retry. `timeoutMs` bounds each attempt, body included.
  const request = () => fetch(`${SOURCE}/api/v1/${path}`, timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {});
  const r = await fetchRetry(request, 3, 1000, (status) => status === 404 || status === 400 || final.includes(status));
  if (!r.ok) throw Object.assign(new Error(`${path}: ${r.status}`), { status: r.status });
  return r.json();
}

// What's already in R2, so unchanged documents aren't uploaded again (kept in STATE_FILE across restarts).
let sentHash = new Map(); // key -> sha256 of the last upload
let paymentCounts = new Map(); // `${net}/${protx}` -> payment count last published
/**
 * Bumped when the crawler rewrites past payments (2: they no longer count the platform share), so every
 * payment history is published again once; unchanged buckets are still skipped by their hash.
 */
const PAYMENTS_REVISION = 2;
let known = new Map(); // net -> protx hashes ever published, so removed masternodes keep their page
let puts = 0;

function loadState() {
  if (!STATE_FILE) return;
  try {
    const st = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    known = new Map(Object.entries(st.known || {}).map(([net, list]) => [net, new Set(list)]));
    // Uploads to another destination say nothing about this one. (State from before destinations were
    // recorded went through the Worker into the same bucket.)
    if (st.destination && st.destination !== DESTINATION) {
      log(`state is for ${st.destination}, not ${DESTINATION}; republishing everything`);
      return;
    }
    sentHash = new Map(Object.entries(st.sentHash || {}));
    if (st.paymentsRevision === PAYMENTS_REVISION) paymentCounts = new Map(Object.entries(st.paymentCounts || {}));
    else log(`payments revision ${st.paymentsRevision ?? 1} → ${PAYMENTS_REVISION}; republishing payment histories`);
    log(`state: ${sentHash.size} documents already published`);
  } catch (e) {
    if (e.code !== "ENOENT") log(`state file unreadable (${e.message}); republishing everything`);
  }
}

function saveState() {
  if (!STATE_FILE) return;
  const st = { destination: DESTINATION, sentHash: Object.fromEntries(sentHash), paymentCounts: Object.fromEntries(paymentCounts),
    paymentsRevision: PAYMENTS_REVISION,
    known: Object.fromEntries([...known].map(([net, set]) => [net, [...set]])) };
  writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(st));
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

async function put(key, doc) {
  const body = JSON.stringify(doc);
  const hash = createHash("sha256").update(body).digest("hex");
  if (sentHash.get(key) === hash) return;
  // The Worker's ingest refuses other keys; R2 doesn't, so check here what the site would serve.
  if (!KEY.test(key)) throw new Error(`${key}: key not allowed`);
  const r = await fetchRetry(() => send(key, body), 4, 2000);
  if (!r.ok) throw new Error(`${key}: ${r.status} ${await r.text()}`);
  sentHash.set(key, hash);
  puts++;
}

/**
 * Dash Core's published releases, so pages can tell a release from a release candidate or a build that
 * matches none: [{tag, version, prerelease, published}], newest first, drafts left out.
 */
async function publishReleases() {
  const r = await fetch("https://api.github.com/repos/dashpay/dash/releases?per_page=100", {
    headers: { accept: "application/vnd.github+json", "user-agent": "dash-nodes (radar.dashhq.org)" },
    // A stalled connection would hold up the whole loop (status and every network).
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`GitHub releases: ${r.status}`);
  const releases = (await r.json()).filter((x) => !x.draft && x.published_at).map((x) => ({
    tag: x.tag_name, version: x.tag_name.replace(/^v/, "").replace(/-.*$/, ""), prerelease: x.prerelease, published: x.published_at,
  }));
  await put("v1/releases.json", { releases });
}

/** Uploads a document an older crawler may not have yet (its endpoint answers 400/404); skips it if so. */
async function putIfServed(key, load) {
  // Only "this build doesn't have it" is skipped; any other failure fails the pass, which is retried.
  const doc = await load().catch((e) => { if (e.status === 404 || e.status === 400) return undefined; throw e; });
  if (doc !== undefined) await put(key, doc);
}

/** Runs `fn` over `items`, `width` at a time. */
async function inBatches(items, width, fn) {
  for (let i = 0; i < items.length; i += width) await Promise.all(items.slice(i, i + width).map(fn));
}

/** A history document: every precomputed range of one series set. */
async function historyDoc(net, scope, dim) {
  const ranges = await Promise.all(DAYS.map(async (d) =>
    [String(d), await get(`${net}/history?scope=${scope}&dim=${dim}&days=${d}&top=${MAX_TOP}`)]));
  return { ranges: Object.fromEntries(ranges) };
}

/** Every payment of one masternode, newest first, paged by height. Only the newest bucket usually changes. */
async function allPayments(net, protx) {
  const list = [];
  for (let before = null; ;) {
    const { payments } = await get(`${net}/masternodes/${protx}/payments?limit=1000${before != null ? `&before=${before}` : ""}`);
    list.push(...payments);
    if (payments.length < 1000) return list;
    before = payments.at(-1).height;
  }
}

async function publishPayments(net, protx) {
  const buckets = new Map();
  for (const p of await allPayments(net, protx)) {
    const b = Math.floor(p.height / PAYMENT_BUCKET);
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push(p);
  }
  for (const [b, list] of buckets) await put(`v1/${net}/payments/${protx}/${b}.json`, list);
  await put(`v1/${net}/payments/${protx}.json`, { buckets: [...buckets.keys()].sort((a, b) => b - a) });
}

async function publishNetwork(net) {
  const list = await get(`${net}/masternodes`);
  // Removed masternodes drop off the list but keep their page, so their details stay published.
  const seen = known.get(net) || new Set();
  // Masternodes named in the changes feed keep their page too, even across a publisher restart.
  const changes = await get(`${net}/changes`).catch((e) => { if (e.status === 404 || e.status === 400) return null; throw e; });
  const ids = [...new Set([...list.masternodes.map((m) => m.protx), ...seen, ...(changes?.changes || []).map((c) => c.protx)])];
  // Every shard goes up, empty ones too, so an unknown ProTx is a 404 rather than "not published".
  const shards = new Map(Array.from({ length: SHARDS }, (_, i) =>
    [shardKey(net, ((i * 256) / SHARDS).toString(16).padStart(2, "0")), {}]));
  await inBatches(ids, 24, async (protx) => {
    const detail = await get(`${net}/masternodes/${protx}`).catch(() => null);
    if (!detail) return;
    shards.get(shardKey(net, protx))[protx] = detail;
    // The payment list only changes when the masternode is paid again.
    const count = detail.payments_summary?.count ?? 0;
    const id = `${net}/${protx}`;
    if (!count || paymentCounts.get(id) === count) return;
    await publishPayments(net, protx);
    paymentCounts.set(id, count);
  });
  for (const [key, doc] of shards) await put(key, doc);
  known.set(net, new Set(ids));
  await put(`v1/${net}/masternodes.json`, list);
  await put(`v1/${net}/summary.json`, await get(`${net}/summary`));
  // Evonodes' Platform rewards (the crawler's rewards.rs).
  await putIfServed(`v1/${net}/platform.json`, () => get(`${net}/platform`));
  await putIfServed(`v1/${net}/geo.json`, () => get(`${net}/geo`));
  // Every address over 100 DASH and its quantum exposure (the crawler's rich.rs), for the unlisted /quantum page.
  await putIfServed(`v1/${net}/quantum.json`, () => get(`${net}/quantum`));
  // The latest registration changes (see the crawler's collector.rs).
  if (changes) await put(`v1/${net}/changes.json`, changes);
  // Block hashes speed-test vantages check downloaded headers against.
  await putIfServed(`v1/${net}/reference.json`, () => get(`${net}/reference`));
  await put(`v1/${net}/history/totals.json`, await historyDoc(net, "all", "totals"));
  const pairs = SCOPES.flatMap((s) => DIMS.filter((d) => d !== "totals").map((d) => [s, d]));
  await inBatches(pairs, 4, ([scope, dim]) =>
    putIfServed(`v1/${net}/history/${scope}/${dim}.json`, () => historyDoc(net, scope, dim)));
}

async function main() {
  send = uploader();
  if (!send && once) { log(`no ${needs}`); process.exit(1); }
  // Not configured yet: stay up quietly rather than crash-loop, and start once the secrets appear.
  if (!send) log(`no ${needs} yet; waiting`);
  while (!send) { await sleep(60_000); send = uploader(); }
  log(R2_ENDPOINT ? `publishing straight to R2 (${new URL(R2_ENDPOINT).host})` : `publishing through ${TARGET}/_ingest`);
  loadState();
  const lastCrawl = new Map(); // net -> crawl id last published
  const lastPass = new Map(); // net -> time of the last successful pass
  const failures = new Map(); // net -> consecutive failed passes
  const retryAt = new Map(); // net -> earliest next attempt after a failure
  let platformAt = 0; // when to publish Platform rewards next, between crawls
  let releasesAt = 0; // when to fetch Dash Core's releases next
  for (;;) {
    const started = Date.now();
    let status = null;
    try {
      status = await get("status");
      await put("v1/status.json", status);
    } catch (e) {
      log("status failed:", e.message);
    }
    // Activation moves with every block: published each minute, like status. Before the app has read it
    // (503) or in a build without it (404), skip it.
    // Even if status failed: the app may still serve activation. 503: it hasn't read it yet. 20 s per
    // attempt, so a stalled answer can't hold up the rest.
    for (const net of NETS) {
      await putIfServed(`v1/${net}/activation.json`, () => get(`${net}/activation`, [503], 20_000))
        .catch((e) => { if (e.status !== 503) log(`${net}: activation failed:`, e.message); });
    }
    if (status && started >= platformAt) {
      platformAt = started + PLATFORM_EVERY - 5_000;
      for (const net of NETS) {
        await putIfServed(`v1/${net}/platform.json`, () => get(`${net}/platform`, [], 20_000))
          .catch((e) => log(`${net}: platform failed:`, e.message));
      }
    }
    if (started >= releasesAt) {
      // A failure tries again in 10 minutes; pages keep the last list meanwhile.
      releasesAt = started + RELEASES_EVERY;
      await publishReleases().catch((e) => { releasesAt = started + 10 * 60_000; log("releases failed:", e.message); });
    }
    for (const net of NETS) {
      const id = status?.networks?.[net]?.crawl?.last_id ?? null;
      const due = once || id !== lastCrawl.get(net) || started - (lastPass.get(net) || 0) > REFRESH_EVERY;
      if (!status || !due || started < (retryAt.get(net) || 0)) continue;
      const before = puts;
      try {
        await publishNetwork(net);
        lastCrawl.set(net, id);
        lastPass.set(net, started);
        failures.delete(net);
        log(`${net}: crawl ${id}, ${puts - before} documents uploaded in ${((Date.now() - started) / 1000).toFixed(0)} s`);
      } catch (e) {
        // Back off 1, 2, 4 … 15 minutes; what did go up is remembered, so a retry only sends the rest.
        const n = (failures.get(net) || 0) + 1;
        failures.set(net, n);
        retryAt.set(net, Date.now() + Math.min(15, 2 ** (n - 1)) * 60_000);
        log(`${net}: publish failed (${n} in a row, ${puts - before} documents went up):`, e.message);
      }
      saveState();
    }
    if (once) break;
    await sleep(Math.max(5_000, 60_000 - (Date.now() - started)));
  }
}

main();

import { test } from "node:test";
import assert from "node:assert/strict";

const first = "ab".repeat(32);
const second = "cd".repeat(32);
const rows = [{ protx: first }, { protx: second }];
globalThis.location = { search: "" };
globalThis.localStorage = { getItem: (key) => key === "watchlist:mainnet" ? JSON.stringify([first, first, "bad"]) : null };
globalThis.addEventListener = () => {};
const { watched, parseNodes, withPlatform } = await import("../../web/assets/watchlist.js");

test("only valid, unique ProTx hashes from the current network are watched", () => {
  assert.deepEqual(watched, new Set([first]));
});

test("bulk add accepts Radar links and hashes, ignoring case and duplicates", () => {
  const text = `https://radar.dashhq.org/mn/${first}?net=mainnet\n${second.toUpperCase()}, https://nodes.dashhq.org/mn/${second}/`;
  assert.deepEqual(parseNodes(text, rows), { ids: new Set([first, second]) });
});

test("one unknown or partial hash rejects the entire batch", () => {
  for (const invalid of ["ef".repeat(32), first.slice(0, 8), `https://example.org/mn/${first}`]) {
    assert.deepEqual(parseNodes(`${second} ${invalid}`, rows), { invalid });
  }
});

test("Platform refresh updates only the matching node and distinguishes a missing schedule", () => {
  const evo = { protx: second, balance: 42, next: null };
  const platform = { now: {}, evonodes: [evo] };
  assert.deepEqual(withPlatform(rows, platform), [rows[0], { ...rows[1], platform: { ...evo, in_sets: null } }]);
  assert.equal(withPlatform(rows, { ...platform, schedule: {} })[1].platform.in_sets, false);
  assert.equal(withPlatform(rows, { now: null }), rows);
  assert.equal(withPlatform(rows, null), rows);
});

import { test } from "node:test";
import assert from "node:assert/strict";

const first = "ab".repeat(32);
const second = "cd".repeat(32);
const rows = [{ protx: first }, { protx: second }];
globalThis.location = { search: "" };
globalThis.localStorage = { getItem: (key) => key === "watchlist:mainnet" ? JSON.stringify([first, first, "bad"]) : null };
globalThis.addEventListener = () => {};
const { watched, watchButton, parseNodes, withPlatform } = await import("../../web/assets/watchlist.js");

test("only valid, unique ProTx hashes from the current network are watched", () => {
  assert.deepEqual(watched, new Set([first]));
});

test("watch controls label saved and unsaved nodes without relying on icons", (context) => {
  context.after(() => { delete globalThis.document; });
  globalThis.document = {
    createElement: () => ({
      dataset: {},
      addEventListener() {},
      setAttribute(name, value) {
        if (name === "data-watch") this.dataset.watch = value;
        else this[name] = value;
      },
    }),
  };
  for (const full of [false, true]) {
    const saved = watchButton(first, full);
    const other = watchButton(second, full);
    assert.equal(saved.textContent, "Watching");
    assert.equal(saved["aria-pressed"], "true");
    assert.equal(other.textContent, "Watch");
    assert.equal(other["aria-pressed"], "false");
  }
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
  const evo = { protx: second, balance: 42, next: null, drive: "5.1.0", dapi: "5.1.1", last_blocks: 0, epoch_blocks: 8 };
  const platform = { now: {}, epochs: [{ epoch: 86 }], evonodes: [evo] };
  assert.deepEqual(withPlatform(rows, platform), [rows[0], { ...rows[1], platform: { ...evo, in_sets: null } }]);
  assert.equal(withPlatform(rows, { ...platform, schedule: {} })[1].platform.in_sets, false);
  assert.equal(withPlatform(rows, { ...platform, epochs: [] })[1].platform.last_blocks, null);
  assert.equal(withPlatform(rows, { now: null }), rows);
  assert.equal(withPlatform(rows, null), rows);
});

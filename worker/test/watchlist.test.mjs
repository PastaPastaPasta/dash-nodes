import { test } from "node:test";
import assert from "node:assert/strict";

const first = "ab".repeat(32);
const second = "cd".repeat(32);
const rows = [{ protx: first }, { protx: second }];
const store = new Map([["watchlist:mainnet", JSON.stringify([first, first, "bad"])]]);
globalThis.location = { search: "" };
globalThis.localStorage = {
  getItem: (key) => store.has(key) ? store.get(key) : null,
  setItem: (key, value) => store.set(key, String(value)),
};
globalThis.addEventListener = () => {};
const { watched, watchButton, parseNodes, withPlatform } = await import("../../web/assets/watchlist.js");

test("only valid, unique ProTx hashes from the current network are watched", () => {
  assert.deepEqual(watched, new Set([first]));
});

test("watch controls render an eye icon in compact rows, a labeled eye button on node pages, and repaint on toggle", (context) => {
  const buttons = [];
  const count = { textContent: "1" };
  let events = 0;
  context.after(() => {
    delete globalThis.document;
    store.set("watchlist:mainnet", JSON.stringify([first]));
  });
  globalThis.document = {
    createElement: (tag) => {
      const listeners = {};
      const node = {
        tag,
        dataset: {},
        children: [],
        addEventListener(type, fn) { listeners[type] = fn; },
        click() { listeners.click?.(); },
        append(...items) { this.children.push(...items); },
        querySelector(sel) {
          return sel === ".watch-label" ? this.children.find((child) => child?.className === "watch-label") || null : null;
        },
        setAttribute(name, value) {
          if (name === "data-watch") this.dataset.watch = value;
          else this[name] = value;
        },
      };
      return node;
    },
    querySelectorAll(sel) {
      if (sel === "[data-watch]") return buttons;
      if (sel === ".watch-count") return [count];
      return [];
    },
    dispatchEvent() { events++; },
  };
  const savedCompact = watchButton(first, false);
  const otherCompact = watchButton(second, false);
  assert.match(savedCompact.innerHTML, /<svg\b[^>]*aria-hidden="true"/);
  assert.equal(savedCompact.querySelector(".watch-label"), null);
  assert.equal(savedCompact["aria-pressed"], "true");
  assert.equal(savedCompact.title, "Remove from My nodes");
  assert.match(savedCompact["aria-label"], /^Watch /);
  assert.match(otherCompact.innerHTML, /<svg\b[^>]*aria-hidden="true"/);
  assert.equal(otherCompact.querySelector(".watch-label"), null);
  assert.equal(otherCompact["aria-pressed"], "false");
  assert.equal(otherCompact.title, "Add to My nodes");

  const savedFull = watchButton(first, true);
  const otherFull = watchButton(second, true);
  assert.match(savedFull.innerHTML, /<svg\b[^>]*aria-hidden="true"/);
  assert.equal(savedFull["aria-label"], undefined);
  assert.equal(savedFull.querySelector(".watch-label").textContent, "Watching");
  assert.equal(savedFull["aria-pressed"], "true");
  assert.equal(otherFull.querySelector(".watch-label").textContent, "Watch");
  assert.equal(otherFull["aria-pressed"], "false");

  buttons.push(savedCompact, otherCompact, savedFull, otherFull);
  otherCompact.click();
  assert.equal(otherCompact["aria-pressed"], "true");
  assert.equal(otherCompact.title, "Remove from My nodes");
  assert.equal(otherFull["aria-pressed"], "true");
  assert.equal(otherFull.querySelector(".watch-label").textContent, "Watching");
  assert.equal(count.textContent, "2");
  assert.equal(events, 1);

  otherFull.click();
  assert.equal(otherCompact["aria-pressed"], "false");
  assert.equal(otherFull["aria-pressed"], "false");
  assert.equal(otherFull.querySelector(".watch-label").textContent, "Watch");
  assert.equal(count.textContent, "1");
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

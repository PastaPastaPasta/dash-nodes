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
const { watched, watchButton, parseNodes, withPlatform, paymentQueue, platformAverages } = await import("../../web/assets/watchlist.js");
const { countdown } = await import("../../web/assets/common.js");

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

test("paymentQueue follows Dash Core height rules, little-endian ProTx tie-breaks, and excludes PoSe-banned nodes", () => {
  assert.equal(paymentQueue([]).size, 0);
  const tieA = "FF".repeat(31) + "01";
  const tieB = "00".repeat(31) + "02";
  const list = [
    { protx: "11".repeat(32), status: "pose_banned", registered_height: 10, last_paid_height: 50, pose_revived_height: -1 },
    { protx: "22".repeat(32), status: "enabled", registered_height: 100, last_paid_height: 500, pose_revived_height: 900 },
    { protx: tieB, status: "enabled", registered_height: 600, last_paid_height: 0, pose_revived_height: -1 },
    { protx: tieA, status: "enabled", registered_height: 600, last_paid_height: 0 },
    { protx: "33".repeat(32), status: "enabled", registered_height: 100, last_paid_height: 800, pose_revived_height: 800 },
    { protx: "44".repeat(32), status: "enabled", registered_height: 50, last_paid_height: 0, pose_revived_height: 950 },
  ];
  const queue = paymentQueue(list);
  assert.equal(queue.size, 5);
  assert.equal(queue.get("11".repeat(32)), undefined);
  assert.deepEqual(queue.get(tieA), { blocks: 1, total: 5, revived: null });
  assert.deepEqual(queue.get(tieB), { blocks: 2, total: 5, revived: null });
  assert.deepEqual(queue.get("33".repeat(32)), { blocks: 3, total: 5, revived: null });
  assert.deepEqual(queue.get("22".repeat(32)), { blocks: 4, total: 5, revived: 900 });
  assert.deepEqual(queue.get("44".repeat(32)), { blocks: 5, total: 5, revived: 950 });
});

test("platformAverages averages enabled evonodes only and preserves missing last_blocks", () => {
  const list = [
    { protx: first, type: "Regular", status: "enabled" },
    { protx: second, type: "Evo", status: "enabled", platform: { d30: 20, epoch_blocks: 4, last_blocks: 16, last_epoch: 6 } },
    { protx: "ef".repeat(32), type: "Evo", status: "enabled", platform: { d30: 10, epoch_blocks: 10, last_blocks: 20, last_epoch: 8 } },
    { protx: "03".repeat(32), type: "Evo", status: "enabled", platform: { d30: 0, epoch_blocks: 0, last_blocks: 0, last_epoch: 0 } },
    { protx: "04".repeat(32), type: "Evo", status: "enabled", platform: { d30: Number.NaN, epoch_blocks: undefined, last_blocks: null, last_epoch: null } },
    { protx: "01".repeat(32), type: "Evo", status: "pose_banned", platform: { d30: 100, epoch_blocks: 100, last_blocks: 100, last_epoch: 100 } },
    { protx: "02".repeat(32), type: "Evo", status: "enabled" },
  ];
  assert.deepEqual(platformAverages(list), {
    count: 4,
    d30: 10,
    epoch_blocks: 14 / 3,
    last_blocks: 12,
    last_epoch: 14 / 3,
  });
  assert.deepEqual(platformAverages([
    { protx: second, type: "Evo", status: "enabled", platform: { d30: 20, epoch_blocks: 4, last_blocks: null, last_epoch: 6 } },
  ]), {
    count: 1,
    d30: 20,
    epoch_blocks: 4,
    last_blocks: null,
    last_epoch: 6,
  });
  assert.equal(platformAverages([{ protx: first, type: "Regular", status: "enabled" }]), null);
});

test("the epoch countdown pads its smaller units and stops at zero", () => {
  assert.equal(countdown(7 * 86400 + 10 * 3600 + 125), "7d 10h 02m");
  assert.equal(countdown(86400), "1d 00h 00m");
  assert.equal(countdown(86399), "23h 59m 59s");
  assert.equal(countdown(3600), "1h 00m 00s");
  assert.equal(countdown(3599.9), "59m 59s");
  assert.equal(countdown(5), "0m 05s");
  for (const done of [0.4, 0, -60, NaN]) assert.equal(countdown(done), null);
});

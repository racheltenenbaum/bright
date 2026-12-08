import { test } from "node:test";
import assert from "node:assert/strict";
import { HOME_SEEN_KEY, markHomeSeen, shouldSkipHome } from "./firstOpen.js";

function memoryStorage(items = {}) {
  const data = { ...items };
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
  };
}

test("the app shows the home page the very first time it is opened", () => {
  assert.equal(shouldSkipHome({ isNative: true, storage: memoryStorage() }), false);
});

test("after the home page has been seen once, the app opens straight to planning", () => {
  const storage = memoryStorage();
  markHomeSeen(storage);
  assert.equal(storage.getItem(HOME_SEEN_KEY), "1");
  assert.equal(shouldSkipHome({ isNative: true, storage }), true);
});

test("people who used the app before this change skip it too", () => {
  assert.equal(shouldSkipHome({ isNative: true, storage: memoryStorage({ user: "{}" }) }), true);
  assert.equal(shouldSkipHome({ isNative: true, storage: memoryStorage({ bright_lat: "40.7" }) }), true);
});

test("the website always keeps its home page", () => {
  const storage = memoryStorage({ [HOME_SEEN_KEY]: "1", user: "{}" });
  assert.equal(shouldSkipHome({ isNative: false, storage }), false);
});

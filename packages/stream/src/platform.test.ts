// `apple()` reads the user agent on every call, so a test can change it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { apple, clockStepUs } from "./platform.ts";

const asPage = (ua: string) => {
  Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
  try {
    return apple();
  } finally {
    delete (navigator as { userAgent?: unknown }).userAgent;
  }
};

test("Apple platforms are a Mac, an iPhone and an iPad, in mobile or desktop mode", () => {
  assert.equal(asPage("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15"), true);
  assert.equal(asPage("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"), true);
  assert.equal(asPage("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"), true);
});

test("Windows, Linux, Android and Node are not Apple platforms", () => {
  assert.equal(asPage("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36"), false);
  assert.equal(asPage("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"), false);
  assert.equal(asPage("Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36"), false);
  assert.equal(apple(), false);
});

test("clockStepUs measures fine, 1 ms, coarse, and unmeasurable background-tab clocks", async () => {
  // Fine clock (0.05 ms steps -> 50 µs)
  let t = 100;
  let calls = 0;
  const fine = await clockStepUs(() => {
    calls++;
    if (calls % 3 === 0) t += 0.05;
    return t;
  });
  assert.equal(fine, 50);

  // 1 ms clock (Firefox / Safari)
  let ms = 10;
  let msCalls = 0;
  const oneMs = await clockStepUs(() => {
    msCalls++;
    if (msCalls % 5 === 0) ms += 1;
    return ms;
  });
  assert.equal(oneMs, 1000);

  // Coarse 16.67 ms clock (as under Firefox resistFingerprinting) resolved asynchronously
  let coarse = 0;
  const rfpStep = await clockStepUs(
    () => coarse,
    async () => {
      coarse += 16.67;
    },
  );
  assert.equal(rfpStep, 16670);

  // Coarse 20 ms clock (as under custom reduceTimerPrecision.microseconds = 20000)
  let reduced = 0;
  const twenty = await clockStepUs(
    () => reduced,
    async () => {
      reduced += 20;
    },
  );
  assert.equal(twenty, 20000);

  // Background tab with 1 s timer throttling past the 250 ms deadline returns safe coarse fallback
  let bg = 0;
  const bgTab = await clockStepUs(
    () => bg,
    async () => {
      bg += 1000;
    },
  );
  assert.equal(bgTab, 100000);

  // Frozen clock returns safe coarse fallback without looping forever
  const frozen = await clockStepUs(
    () => 42,
    async () => {},
  );
  assert.equal(frozen, 100000);
});

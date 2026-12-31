import { test } from "node:test";
import assert from "node:assert/strict";
import {
  charToVk,
  DEFAULT_PAD_CONFIG,
  PAD_CONSTANTS,
  parsePadConfig,
  serializePadConfig,
  TouchTrackpad,
  TRACKPAD_TUNING,
  unpackStick,
} from "./virtual-pad.ts";

test("parsePadConfig clamps out-of-range fields and round-trips wide and narrow tweaks", () => {
  const cfg = parsePadConfig(
    JSON.stringify({
      layout: "sticks",
      opacity: 9.0,
      scale: 0.1,
      controls: { ls: { x: 0.25, y: 0.75, scale: 9.0 } },
      controls_narrow: { face: { hidden: true } },
    }),
  );
  assert.equal(cfg.layout, "sticks");
  assert.equal(cfg.opacity, PAD_CONSTANTS.opacityMax);
  assert.equal(cfg.scale, PAD_CONSTANTS.scaleMin);
  assert.equal(cfg.controls.ls?.scale, PAD_CONSTANTS.tweakScaleMax);
  assert.equal(cfg.controls_narrow.face?.hidden, true);

  const roundtrip = parsePadConfig(serializePadConfig(cfg));
  assert.deepEqual(roundtrip, cfg);

  assert.deepEqual(parsePadConfig("not-json"), DEFAULT_PAD_CONFIG);
  assert.deepEqual(parsePadConfig(""), DEFAULT_PAD_CONFIG);
});

test("unpackStick decodes signed 16-bit x and y", () => {
  const pack = (x: number, y: number) => ((x & 0xffff) | ((y & 0xffff) << 16)) >>> 0;
  assert.deepEqual(unpackStick(pack(0, 0)), [0, 0]);
  assert.deepEqual(unpackStick(pack(32767, -32767)), [32767, -32767]);
  assert.deepEqual(unpackStick(pack(-13107, 9830)), [-13107, 9830]);
});

test("TouchTrackpad handles 1-finger drag, tap, tap-and-drag, 2-finger right-click and scroll, and 3-finger swipe", () => {
  const events: string[] = [];
  const tp = new TouchTrackpad(
    {
      move: (dx, dy) => events.push(`move:${dx},${dy}`),
      button: (b, down) => events.push(`btn:${b}:${down ? "down" : "up"}`),
      scroll: (dx, dy) => events.push(`scroll:${dx},${dy}`),
      onKeyboardGesture: (show) => events.push(`kb:${show}`),
      onCycleStats: () => events.push("stats"),
    },
    { ...TRACKPAD_TUNING, tapHoldMs: 0 },
  );

  // 1-finger tap -> left click
  tp.down(1, 100, 100, 1000);
  tp.up(1, 1050);
  assert.deepEqual(events, ["btn:1:down", "btn:1:up"]);

  // Immediate second touch near tap -> tap-and-drag (left button held)
  events.length = 0;
  tp.down(2, 102, 101, 1150);
  tp.move(2, 122, 101, 1200, 800, 1);
  tp.up(2, 1250);
  assert.equal(events[0], "btn:1:down");
  assert.ok(events.some((e) => e.startsWith("move:")));
  assert.equal(events.at(-1), "btn:1:up");

  // 2-finger tap -> right click
  events.length = 0;
  tp.down(3, 100, 100, 2000);
  tp.down(4, 140, 100, 2010);
  tp.up(3, 2060);
  tp.up(4, 2070);
  assert.deepEqual(events, ["btn:3:down", "btn:3:up"]);

  // 2-finger drag -> scroll
  events.length = 0;
  tp.down(5, 100, 200, 3000);
  tp.down(6, 140, 200, 3010);
  tp.move(5, 100, 150, 3040, 800, 1);
  tp.move(6, 140, 150, 3045, 800, 1);
  tp.up(5, 3100);
  tp.up(6, 3100);
  assert.ok(events.some((e) => e.startsWith("scroll:")));
  assert.ok(!events.some((e) => e.startsWith("btn:")));

  // 3-finger swipe up -> summon soft keyboard
  events.length = 0;
  tp.down(7, 100, 400, 4000);
  tp.down(8, 140, 400, 4005);
  tp.down(9, 180, 400, 4010);
  tp.move(7, 100, 280, 4060, 800, 1);
  tp.move(8, 140, 280, 4065, 800, 1);
  tp.move(9, 180, 280, 4070, 800, 1);
  tp.up(7, 4100);
  tp.up(8, 4100);
  tp.up(9, 4100);
  assert.deepEqual(events, ["kb:true"]);

  // 3-finger tap -> cycle stats
  events.length = 0;
  tp.down(10, 100, 400, 5000);
  tp.down(11, 140, 400, 5005);
  tp.down(12, 180, 400, 5010);
  tp.up(10, 5050);
  tp.up(11, 5055);
  tp.up(12, 5060);
  assert.deepEqual(events, ["stats"]);
});

test("charToVk maps lowercase, uppercase, digits and punctuation", () => {
  assert.deepEqual(charToVk("a"), { vk: 0x41, shift: false });
  assert.deepEqual(charToVk("Z"), { vk: 0x5a, shift: true });
  assert.deepEqual(charToVk("7"), { vk: 0x37, shift: false });
  assert.deepEqual(charToVk("!"), { vk: 0x31, shift: true });
  assert.deepEqual(charToVk("/"), { vk: 0xbf, shift: false });
});

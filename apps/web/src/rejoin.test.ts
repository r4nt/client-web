import { test } from "node:test";
import assert from "node:assert/strict";
import type { EngineState } from "@punktfunk/stream";
import { REJOIN_MS, rejoinStep } from "./rejoin.ts";

const ORIGIN = "https://pf.example";
const lost: EngineState = { kind: "error", origin: ORIGIN, message: "the connection was lost", lost: true };
const at = (until: number) => ({ origin: ORIGIN, until });

test("a stream lost after its move starts a rejoin; a host's close does not", () => {
  assert.deepEqual(rejoinStep(null, lost, "streaming", 1000), { rejoin: at(1000 + REJOIN_MS), act: "retry" });
  const closed: EngineState = { kind: "error", origin: ORIGIN, message: "the host closed the session (code 5)" };
  assert.deepEqual(rejoinStep(null, closed, "streaming", 1000), { rejoin: null, act: "none" });
  assert.deepEqual(rejoinStep(null, lost, "connecting", 1000), { rejoin: null, act: "none" }, "not from a stream");
});

test("a rejoin dials again on each miss until its minute is spent", () => {
  const r = at(61_000);
  const unreachable: EngineState = { kind: "unreachable", origin: ORIGIN };
  assert.deepEqual(rejoinStep(r, unreachable, "reaching", 5000), { rejoin: r, act: "retry" });
  assert.deepEqual(rejoinStep(r, lost, "starting", 30_000), { rejoin: r, act: "retry" });
  assert.deepEqual(rejoinStep(r, { kind: "reaching", origin: ORIGIN }, "error", 6000), { rejoin: r, act: "show" });
  assert.deepEqual(rejoinStep(r, { kind: "connecting", origin: ORIGIN }, "reaching", 6000), { rejoin: r, act: "show" });
  assert.deepEqual(rejoinStep(r, unreachable, "reaching", 61_000), { rejoin: null, act: "none" }, "spent");
});

test("a rejoin ends once streaming, on another host, or on a question for the player", () => {
  const r = at(61_000);
  const streaming = { kind: "streaming", origin: ORIGIN, stats: {} } as unknown as EngineState;
  assert.deepEqual(rejoinStep(r, streaming, "starting", 9000), { rejoin: null, act: "none" });
  assert.deepEqual(rejoinStep(r, { kind: "starting", origin: ORIGIN }, "ready", 9000), { rejoin: null, act: "none" });
  assert.deepEqual(rejoinStep(r, { kind: "idle" }, "error", 9000), { rejoin: null, act: "none" }, "cancelled");
  assert.deepEqual(rejoinStep(r, { ...lost, origin: "https://other.example" }, "streaming", 9000), { rejoin: null, act: "none" });
  assert.deepEqual(rejoinStep(r, { kind: "needs-pairing", origin: ORIGIN }, "connecting", 9000), { rejoin: null, act: "none" });
});

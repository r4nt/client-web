// The twin of `pf_client_core::profiles`: the same cases its own tests pin, so a browser picks,
// wakes and waits the way every native client does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { canLogOff, canRestartSeatHost, initials, pickOf, pickerDecision, profileNote, seatGate, type ProfileRow } from "./profiles.ts";
import { useEnglish } from "./words.testing.ts";

useEnglish();

const row = (id: string, display_name: string, more: Partial<ProfileRow> = {}): ProfileRow => ({ id, display_name, ...more });
const MIA = row("a1", "Mia");
const KID = row("b2", "Kid", { seat: { state: "stopped" } });

test("a box without profiles sends none, or the link's", () => {
  assert.deepEqual(pickerDecision(null, null), { picker: false, remember: null });
  assert.deepEqual(pickerDecision(null, null, "Kid"), { picker: false, send: "Kid", remember: null });
});

test("a pick carries the picture only when there is one", () => {
  assert.equal(pickOf(row("a1", "Mia", { avatar: "/api/v1/profiles/a1/avatar?v=1" })).avatar, "/api/v1/profiles/a1/avatar?v=1");
  assert.equal("avatar" in pickOf(row("a1", "Mia", { avatar: null })), false);
});

test("one profile plays without asking; a saved one still listed plays", () => {
  assert.deepEqual(pickerDecision([MIA], null), { picker: false, send: "a1", remember: null });
  const saved = { id: "b2", display_name: "Kiddo", remember: true };
  assert.deepEqual(pickerDecision([MIA, KID], saved), {
    picker: false,
    send: "b2",
    remember: { id: "b2", display_name: "Kid", remember: true },
  });
});

test("a link wins by id or name, and asks when it names nobody", () => {
  assert.equal(pickerDecision([MIA, KID], null, "kid").send, "b2");
  assert.equal(pickerDecision([MIA, KID], null, "a1").send, "a1");
  assert.deepEqual(pickerDecision([MIA, KID], null, "Ghost"), { picker: true, remember: null });
});

test("a device's old seat plays as its profile; otherwise the picker asks, naming a gone pick", () => {
  const legacy = row("c3", "Desk", { legacy_seat: true });
  assert.deepEqual(pickerDecision([MIA, legacy], null), {
    picker: false,
    send: "c3",
    remember: { id: "c3", display_name: "Desk" },
  });
  assert.deepEqual(pickerDecision([MIA, KID], { id: "zz", display_name: "Old" }), {
    picker: true,
    gone: "Old",
    remember: null,
  });
  assert.deepEqual(pickerDecision([MIA, KID], null), { picker: true, remember: null });
});

test("the seat decides: dial, wake, wait or refuse", () => {
  assert.deepEqual(seatGate(MIA), { kind: "dial" });
  assert.deepEqual(seatGate(KID), { kind: "wake" });
  assert.deepEqual(seatGate(row("x", "X", { seat: { state: "starting", detail: "Signing in…" } })), {
    kind: "wait",
    detail: "Signing in…",
  });
  assert.deepEqual(seatGate(row("x", "X", { seat: { state: "unavailable" } })), {
    kind: "refuse",
    line: "That profile can't play on this host right now.",
  });
  for (const state of ["ready", "occupied", "from-a-newer-host"]) {
    assert.deepEqual(seatGate(row("x", "X", { seat: { state } })), { kind: "dial" }, state);
  }
});

test("a stopped seat that needs an unlock dials: the unlock starts it", () => {
  for (const unlock of ["pin", "pin_key", "password", "key", "passkey"]) {
    assert.deepEqual(seatGate(row("x", "X", { unlock, seat: { state: "stopped" } })), { kind: "dial" }, unlock);
  }
  assert.deepEqual(seatGate(row("x", "X", { unlock: "none", seat: { state: "stopped" } })), { kind: "wake" });
  // Any other state decides as without a lock.
  assert.deepEqual(seatGate(row("x", "X", { unlock: "pin", seat: { state: "starting" } })), { kind: "wait" });
});

test("a seat line the host names by id reads in the page's words, else as the host sent it", () => {
  const starting = (seat: object) => row("x", "X", { seat: { state: "starting", detail: "The host's English", ...seat } });
  const named = starting({ detail_id: "seatline_stage_host_try", detail_params: { attempt: "2", total: "3" } });
  assert.equal(profileNote(named), "Starting Punktfunk on the seat (try 2 of 3)…");
  assert.deepEqual(seatGate(named), { kind: "wait", detail: "Starting Punktfunk on the seat (try 2 of 3)…" });
  assert.equal(profileNote(starting({ detail_id: "seatline_from_a_newer_host" })), "The host's English");
  assert.equal(profileNote(starting({ detail_id: "seatline_sign_in_once" })), "The host's English", "a value it needs is missing");
});

test("a card says what its seat is doing", () => {
  assert.equal(profileNote(MIA), undefined);
  assert.equal(profileNote(row("x", "X", { seat: { state: "stopped" } })), undefined);
  assert.equal(profileNote(row("x", "X", { seat: { state: "ready" } })), "Desktop running");
  assert.equal(profileNote(row("x", "X", { seat: { state: "occupied", occupant: "Pixel" } })), "In use by Pixel");
  assert.equal(profileNote(row("x", "X", { seat: { state: "starting" } })), "Getting ready…");
  assert.equal(profileNote(row("x", "X", { seat: { state: "ready", steam_sign_in: true } })), "Sign in to Steam on the first stream");
  assert.equal(initials("mia van  der berg"), "MV");
});

test("seat controls match running, starting, and failed seats and exclude take-turns", () => {
  const withSeat = (state: string, extra: Record<string, unknown> = {}) => row("x", "X", { seat: { state, ...extra } });
  assert.equal(canLogOff(MIA), false);
  assert.equal(canLogOff(withSeat("stopped")), false);
  assert.equal(canLogOff(withSeat("unavailable")), false);
  assert.equal(canLogOff(withSeat("unavailable", { detail_id: "seatline_not_started" })), true);
  assert.equal(canLogOff(withSeat("starting")), true);
  assert.equal(canLogOff(withSeat("ready")), true);
  assert.equal(canLogOff(withSeat("occupied")), true);
  assert.equal(canLogOff(withSeat("ready", { take_turns: true })), false);
  assert.equal(canLogOff(withSeat("starting", { take_turns: true })), false);

  assert.equal(canRestartSeatHost(MIA), false);
  assert.equal(canRestartSeatHost(withSeat("stopped")), false);
  assert.equal(canRestartSeatHost(withSeat("starting")), false);
  assert.equal(canRestartSeatHost(withSeat("unavailable", { detail_id: "seatline_not_started" })), false);
  assert.equal(canRestartSeatHost(withSeat("ready")), true);
  assert.equal(canRestartSeatHost(withSeat("occupied")), true);
  assert.equal(canRestartSeatHost(withSeat("ready", { take_turns: true })), false);
  assert.equal(profileNote(withSeat("ready", { take_turns: true })), undefined);
});

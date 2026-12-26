import { test } from "node:test";
import assert from "node:assert/strict";
import {
  errorRecovery,
  gateRefusalTarget,
  hasPermittedActions,
  hasPowerGrant,
  keepLogOffOffer,
  toolsMatchOrigin,
} from "./seat-recovery.ts";

const ORIGIN = "https://192.168.1.21:47990";

test("hasPowerGrant and hasPermittedActions respect permitted flags", () => {
  const denied = [
    { group: "power", permitted: false },
    { group: "host", permitted: false },
  ];
  assert.equal(hasPowerGrant(denied), false);
  assert.equal(hasPermittedActions(denied), false);

  const manageOnly = [
    { group: "power", permitted: false },
    { group: "host", permitted: true },
  ];
  assert.equal(hasPowerGrant(manageOnly), false);
  assert.equal(hasPermittedActions(manageOnly), true);

  const power = [{ group: "power", permitted: true }];
  assert.equal(hasPowerGrant(power), true);
  assert.equal(hasPermittedActions(power), true);
});

test("errorRecovery gates manageSeats, logOffRetry, and hostTools on GRANT_POWER", () => {
  assert.deepEqual(
    errorRecovery({
      origin: ORIGIN,
      noSeat: true,
      seatUnavailable: true,
      hasPower: false,
      hasHostApi: true,
      failedProfile: { id: "a1", name: "Kid" },
    }),
    {},
    "ungranted device gets no destructive or power controls",
  );

  assert.deepEqual(
    errorRecovery({
      origin: ORIGIN,
      noSeat: true,
      hasPower: true,
      hasHostApi: true,
    }),
    { manageSeats: true, hostTools: true },
  );

  assert.deepEqual(
    errorRecovery({
      origin: ORIGIN,
      seatUnavailable: true,
      hasPower: true,
      hasHostApi: true,
      failedProfile: { id: "a1", name: "Kid" },
    }),
    { logOffRetry: { name: "Kid" }, hostTools: true },
  );
});

test("gateRefusalTarget evaluates latest polled seat row and GRANT_POWER", () => {
  const failed = {
    id: "a1",
    display_name: "Kid",
    seat: { state: "unavailable", detail_id: "seatline_not_started" },
  };
  const nonResettable = {
    id: "a1",
    display_name: "Kid",
    seat: { state: "unavailable", detail_id: "seatline_seats_off" },
  };
  const takeTurns = {
    id: "b2",
    display_name: "Win",
    seat: { state: "ready", take_turns: true },
  };

  assert.deepEqual(gateRefusalTarget(failed, true), { id: "a1", name: "Kid" });
  assert.equal(gateRefusalTarget(failed, false), undefined);
  assert.equal(gateRefusalTarget(nonResettable, true), undefined);
  assert.equal(gateRefusalTarget(takeTurns, true), undefined);
});

test("keepLogOffOffer suppresses retry loop on 403 and 404", () => {
  assert.equal(keepLogOffOffer(403), false);
  assert.equal(keepLogOffOffer(404), false);
  assert.equal(keepLogOffOffer(503), true);
  assert.equal(keepLogOffOffer(undefined), true);
});

test("toolsMatchOrigin prevents cross-host HostSheet leaks", () => {
  assert.equal(toolsMatchOrigin(ORIGIN, ORIGIN), true);
  assert.equal(toolsMatchOrigin(ORIGIN, "https://192.168.1.22:47990"), false);
  assert.equal(toolsMatchOrigin(null, ORIGIN), false);
  assert.equal(toolsMatchOrigin(ORIGIN, undefined), false);
});

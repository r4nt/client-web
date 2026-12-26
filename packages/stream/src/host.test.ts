// Management API helpers for remote seat controls (`logOffProfile`, `restartSeatHost`).

import { test } from "node:test";
import assert from "node:assert/strict";
import { Host, statusOf } from "./host.ts";
import { useEnglish } from "./words.testing.ts";

useEnglish();

function fakeHost(responder: (url: string, init?: RequestInit) => Response) {
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  const host = Object.create(Host.prototype) as Host;
  Object.assign(host, {
    origin: "https://192.168.1.21:47990",
    conn: {
      credential: { header: async () => "Bearer test-token" },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
        return responder(url, init);
      },
    },
  });
  return { host, calls };
}

test("logOffProfile and restartSeatHost URL-encode profile ids and accept 204/202", async () => {
  const { host, calls } = fakeHost((url) =>
    url.endsWith("/log-off") ? new Response(null, { status: 204 }) : new Response(null, { status: 202 }),
  );
  await host.logOffProfile("a/b?c");
  await host.restartSeatHost("a/b?c");
  assert.deepEqual(calls, [
    { url: "https://192.168.1.21:47990/api/v1/profiles/a%2Fb%3Fc/log-off", method: "POST", auth: "Bearer test-token" },
    { url: "https://192.168.1.21:47990/api/v1/profiles/a%2Fb%3Fc/restart-host", method: "POST", auth: "Bearer test-token" },
  ]);
});

test("logOffProfile and restartSeatHost surface localized ApiError refusals and preserve HTTP status", async () => {
  const { host } = fakeHost((url) =>
    url.endsWith("/log-off")
      ? new Response(JSON.stringify({ code: "device_not_allowed_log_off", error: "fallback" }), { status: 403 })
      : new Response(JSON.stringify({ code: "seat_not_running", error: "fallback" }), { status: 409 }),
  );
  await assert.rejects(
    () => host.logOffProfile("kid"),
    (err: unknown) => {
      assert.equal(statusOf(err), 403);
      assert.match((err as Error).message, /Host power/);
      return true;
    },
  );
  await assert.rejects(
    () => host.restartSeatHost("kid"),
    (err: unknown) => {
      assert.equal(statusOf(err), 409);
      assert.equal((err as Error).message, "This profile's seat isn't running.");
      return true;
    },
  );
});

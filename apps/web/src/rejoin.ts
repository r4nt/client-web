// Reconnecting to a stream whose connection dropped and whose move found no new one: a phone
// out of coverage for a while, or between networks. The host's seat keeps running, so a fresh
// connection resumes it.

import type { EngineState } from "@punktfunk/stream";

/** How long after the drop the page keeps dialling. The host keeps a seat's desktop a minute. */
export const REJOIN_MS = 60_000;
/** The pause between dials. */
export const REJOIN_EVERY_MS = 3000;

/** A rejoin in progress: the host, and when it gives up. */
export interface Rejoin {
  origin: string;
  until: number;
}

/** What the page does now: nothing of its own, show that it is reconnecting, or show that and
 *  dial again after [`REJOIN_EVERY_MS`]. */
export type RejoinAct = "none" | "show" | "retry";

/** The rejoin after the engine moved from `was` to `s` at `now`, and what the page does. */
export function rejoinStep(
  r: Rejoin | null,
  s: EngineState,
  was: EngineState["kind"],
  now: number,
): { rejoin: Rejoin | null; act: RejoinAct } {
  const none = { rejoin: null, act: "none" } as const;
  if (!r) {
    const dropped = (was === "streaming" || was === "starting") && s.kind === "error" && s.lost && s.origin;
    return dropped ? { rejoin: { origin: s.origin!, until: now + REJOIN_MS }, act: "retry" } : none;
  }
  if (!("origin" in s) || s.origin !== r.origin || now >= r.until) return none;
  switch (s.kind) {
    case "error":
    case "unreachable":
      return { rejoin: r, act: "retry" };
    case "reaching":
    case "connecting":
    case "ready":
      return { rejoin: r, act: "show" };
    default:
      return none;
  }
}

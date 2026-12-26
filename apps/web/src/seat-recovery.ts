// Pure decision rules for remote seat recovery in the web shell: GRANT_POWER gating, latest
// polled seat evaluation, retry suppression after 403/404, and origin-bound host tools.

import { canLogOff, type HostAction, type ProfileRow } from "@punktfunk/stream";

export interface ErrorRecoveryInput {
  readonly origin?: string | undefined;
  readonly noSeat?: boolean | undefined;
  readonly seatUnavailable?: boolean | undefined;
  readonly hasPower: boolean;
  readonly hasHostApi: boolean;
  readonly failedProfile?: { readonly id: string; readonly name: string } | undefined;
}

export interface ErrorRecovery {
  readonly manageSeats?: true;
  readonly logOffRetry?: { readonly name: string };
  readonly hostTools?: true;
}

/** Whether `actions` from `GET /api/v1/actions` include at least one permitted power action
 *  (`GRANT_POWER`). */
export function hasPowerGrant(actions: ReadonlyArray<Pick<HostAction, "group" | "permitted">>): boolean {
  return actions.some((a) => a.group === "power" && a.permitted);
}

/** Whether `actions` include at least one action this device is permitted to run. */
export function hasPermittedActions(actions: ReadonlyArray<Pick<HostAction, "permitted">>): boolean {
  return actions.some((a) => a.permitted);
}

/** Recovery controls for an engine `error` screen. Every seat-management control requires
 *  confirmed `GRANT_POWER`; ungranted devices keep only normal Retry. */
export function errorRecovery(input: ErrorRecoveryInput): ErrorRecovery {
  if (!input.origin || !input.hasPower) return {};
  const manageSeats = input.noSeat ? (true as const) : undefined;
  const logOffRetry = input.seatUnavailable && input.failedProfile ? { name: input.failedProfile.name } : undefined;
  const hostTools = input.hasHostApi && (input.noSeat || input.seatUnavailable) ? (true as const) : undefined;
  return {
    ...(manageSeats ? { manageSeats } : {}),
    ...(logOffRetry ? { logOffRetry } : {}),
    ...(hostTools ? { hostTools } : {}),
  };
}

/** Whether a seat that was refused in `settleSeat` can offer Log off & try again: requires
 *  `GRANT_POWER` and evaluates the latest polled row rather than the pre-wake row. */
export function gateRefusalTarget(
  latest: ProfileRow | undefined,
  canManageSeats: boolean,
): { readonly id: string; readonly name: string } | undefined {
  if (!latest || !canManageSeats || !canLogOff(latest)) return undefined;
  return { id: latest.id, name: latest.display_name };
}

/** Whether a failed `logOffProfile` attempt from `gateFailed` should keep offering the button.
 *  403 (no grant) and 404 (older host without log-off) must not loop back onto the same action. */
export function keepLogOffOffer(status: number | undefined): boolean {
  return status !== 403 && status !== 404;
}

/** Whether an open HostSheet belonging to `toolsOrigin` is valid for `currentOrigin`. */
export function toolsMatchOrigin(toolsOrigin: string | null, currentOrigin: string | undefined): boolean {
  return !!toolsOrigin && !!currentOrigin && toolsOrigin === currentOrigin;
}

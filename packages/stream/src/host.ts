// The management API, through the SDK.
//
// `@punktfunk/host/core` is the generated client — every operation typed, every response
// decoded through its Schema — on an `HttpClient` that carries the device credential and
// re-earns it when the host says 401. Nothing here names a path or a JSON shape; if the host's
// API changes, this file finds out by failing to compile against the regenerated client, which
// is the whole reason to consume the SDK rather than `fetch`.
//
// Effect stops at this file's edge. The app holds a `Screen` and the renderers draw it, and
// neither needs to know a `Layer` exists — the SDK's own front door makes the same choice.

import {
  api,
  connection,
  DeviceRefused,
  deviceKey,
  type Fetch,
  httpClientFor,
  type Connection,
  type Signer,
} from "@punktfunk/host/core";
import { Effect } from "effect";
import { SchemaError } from "effect/Schema";
import { type GameEnd, gameEndOf } from "./game-end.ts";
import { fetchHidden, type HideOutcome, hideOutcome, hideRequest } from "./hide.ts";
import { PAGE_LIMIT, walkPagesWithSeq } from "./pages.ts";
import { renewPass, serverFetch, TooMany } from "./pass.ts";
import type { ScreenPick, ScreenTargets } from "./screens.ts";
import { hostWord, words } from "./words.ts";

export { DeviceRefused };
export type LibraryEntry = api.OperatorGameEntry;
export type HostInfo = api.HostInfo;
export type HostStatus = api.RuntimeStatus;
export type HostAction = api.ActionInfo;
export type ListedProfile = api.ProfilePublic;

/** A catalog, the profile it was fetched as (unset: the box's), and where a library watch
 *  starts (unset: the host has no change route, or answered the whole list). */
export interface Catalog {
  readonly entries: ReadonlyArray<LibraryEntry>;
  readonly as?: string;
  readonly seq?: number;
}

/** The host speaks a wire shape this page does not: one side is newer than the other. */
export class VersionSkew extends Error {
  constructor(readonly operation: string, readonly issue: string) {
    super(`this host's ${operation} does not match what this page expects`);
    this.name = "VersionSkew";
  }
}

/** This device at one host, past the key that signs for it. */
export interface DeviceAt {
  /** The fingerprint the host keeps this device under, when that is not the signing key's: a
   *  device that moved to a new key keeps the one it paired with. */
  readonly fingerprint?: string | undefined;
  /** A P-384 or ML-DSA-87 key to move to, and what to do once the host keeps it. The exchange
   *  signs with it from then on. */
  readonly next?: { readonly signer: Signer; readonly kept: () => void } | undefined;
}

export class Host {
  private readonly conn: Connection;
  private readonly client: Promise<ReturnType<typeof api.make>>;
  /** Ask this page's server for the pass again, which a bridge dial shows. Never rejects. */
  readonly renewPass: () => Promise<void>;

  constructor(
    readonly origin: string,
    /** SHA-256 of the host's long-lived certificate — what pairing stored, and what every
     *  device signature is bound to. */
    hostFingerprint: string,
    private readonly signer: Signer,
    /** How the host is reached when not by the page's own `fetch`: the plane's tunnel, for a
     *  packaged page. Every call goes through it, the device exchange included. */
    fetch?: Fetch,
    private readonly device: DeviceAt = {},
  ) {
    // The plane's tunnel for a packaged page; otherwise this page's own server, told which host
    // a token is for, and shown the pass a login renews.
    const via = fetch ?? serverFetch(hostFingerprint);
    const next = device.next && { next: device.next.signer, onNextKey: device.next.kept };
    const key = deviceKey({ url: origin, hostFingerprint, signer, fetch: via, ...next });
    // The token the pass was last renewed with. A renewal the server refused leaves it, so the
    // next call asks again; one in flight is shared.
    let earned = "";
    let renewing: Promise<void> | null = null;
    const renew = (header: string): Promise<void> =>
      (renewing ??= renewPass(origin, header, hostFingerprint)
        .then((held) => void (held && (earned = header)), () => undefined)
        .finally(() => (renewing = null)));
    this.renewPass = () => (fetch ? Promise.resolve() : key.header().then(renew, () => undefined));
    const credential = {
      kind: key.kind,
      header: async () => {
        const header = await key.header();
        if (!fetch && header && header !== earned) await renew(header);
        return header;
      },
      invalidate: () => key.invalidate(),
    };
    this.conn = connection({ url: origin, credential, fetch: via });
    this.client = Effect.runPromise(httpClientFor(this.conn)).then((http) => api.make(http));
  }

  /**
   * The catalog as profile `as` plays it, else the box's, walked a page at a time. A host older
   * than the paged route refuses it, so the whole list is asked for instead. A profile the host
   * no longer holds (404 `profile_unknown`) is asked once more as the box, and that answer
   * stands, as the box's. The seq is the first page's `event_seq` in the walk that stood.
   */
  async library(as?: string): Promise<Catalog> {
    const walk = async (profile: string | undefined): Promise<{ items: ReadonlyArray<LibraryEntry>; seq?: number }> => {
      const who = profile ? { as: profile } : {};
      try {
        return await walkPagesWithSeq((cursor) =>
          this.run("library", (c) => c.getLibraryPage({ params: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}), ...who } })),
        );
      } catch (e) {
        if (profileGone(e) || ![401, 403, 404].includes(statusOf(e) ?? 0)) throw e;
        return { items: await this.run("library", (c) => c.getLibrary(profile ? { params: who } : undefined)) };
      }
    };
    const catalog = (walked: { items: ReadonlyArray<LibraryEntry>; seq?: number }, as?: string): Catalog => ({
      entries: walked.items,
      ...(as ? { as } : {}),
      ...(walked.seq === undefined ? {} : { seq: walked.seq }),
    });
    if (!as) return catalog(await walk(undefined));
    try {
      return catalog(await walk(as), as);
    } catch (e) {
      if (!profileGone(e)) throw e;
      return catalog(await walk(undefined));
    }
  }

  /** The host's library changes from `since` (`GET /api/v1/library/changes`), held open as
   *  server-sent events until `signal` aborts. The route is not in the generated client. */
  changes(since: number, signal: AbortSignal): Promise<Response> {
    return this.send("GET", `/api/v1/library/changes?since=${since}`, undefined, undefined, signal);
  }

  /** What profile `as` hides, its person asking. Fetched when asked for, never kept. */
  hidden(as: string): Promise<LibraryEntry[]> {
    return fetchHidden<LibraryEntry>(as, async (path) => {
      const res = await this.send("GET", path);
      return { status: res.status, body: await res.text() };
    });
  }

  /** Hide (`hidden`) or show title `id` for profile `as`. A call the host never answered is
   *  `failed`, with why. */
  async setHidden(as: string, id: string, hidden: boolean): Promise<HideOutcome> {
    try {
      const { path, body } = hideRequest(as, id, hidden);
      const res = await this.send("PUT", path, body, "application/json");
      return hideOutcome(res.status, await res.text());
    } catch (e) {
      return { kind: "failed", why: e instanceof Error ? e.message : String(e) };
    }
  }

  info(): Promise<HostInfo> {
    return this.run("host", (c) => c.getHostInfo(undefined));
  }

  /**
   * What the host is doing now: sessions, the running title, whether pairing is waiting on a
   * PIN. Polled rather than pushed — `/events` names every other client and is not on the
   * paired-device lane; `/status` is, and it is what a shell needs to show a running game.
   */
  status(): Promise<HostStatus> {
    return this.run("status", (c) => c.getStatus(undefined));
  }

  /**
   * Cover art as something an `<img>` can show.
   *
   * A CDN URL is returned as it is. A host-relative one needs the credential, which an `<img
   * src>` cannot carry, so it is fetched and handed back as an object URL. The caller revokes.
   */
  async art(url: string): Promise<string | null> {
    if (/^https?:\/\//.test(url)) return url;
    // Unbound: `window.fetch` called as a method of anything but `window` throws "Illegal invocation".
    const fetch = this.conn.fetch;
    const res = await fetch(`${this.origin}${url.startsWith("/") ? "" : "/"}${url}`, {
      cache: "no-store",
      headers: { authorization: await this.conn.credential.header() },
    });
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  }

  /** The box's profiles, or `null` for a box without any: its 404, as a host older than the
   *  route answers too. */
  async profiles(): Promise<ReadonlyArray<ListedProfile> | null> {
    try {
      return await this.run("profiles", (c) => c.enumerateProfiles(undefined));
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw e;
    }
  }

  /** Start profile `id`'s stopped seat. Its row says `starting` until the seat is up; a device
   *  the host won't let start that seat gets its 403 back as `statusOf`. */
  wakeProfile(id: string): Promise<ListedProfile> {
    return this.run("profile wake", (c) => c.wakeProfile(id, undefined));
  }

  /** Log profile `id`'s seat off, disconnecting whoever plays there. Demands `GRANT_POWER`. */
  async logOffProfile(id: string): Promise<void> {
    const res = await this.send("POST", `/api/v1/profiles/${encodeURIComponent(id)}/log-off`);
    if (!res.ok) {
      throw Object.assign(new Error(await refusal(res, "the host did not log that profile off")), {
        response: { status: res.status },
      });
    }
  }

  /** Ask profile `id`'s running seat host to restart itself while keeping its desktop open.
   *  Demands `GRANT_POWER`. */
  async restartSeatHost(id: string): Promise<void> {
    const res = await this.send("POST", `/api/v1/profiles/${encodeURIComponent(id)}/restart-host`);
    if (!res.ok) {
      throw Object.assign(new Error(await refusal(res, "the host did not restart that seat host")), {
        response: { status: res.status },
      });
    }
  }

  /** The host actions this device sees, power among them, and whether its access allows each. */
  async actions(): Promise<ReadonlyArray<HostAction>> {
    return (await this.run("actions", (c) => c.listActions(undefined))).actions;
  }

  /**
   * Run a host action. Power actions end every session first, this device's included.
   *
   * By hand rather than through the client: a power action answers `202` with no body, which the
   * generated decoder, written for `display.next`'s `200`, would report as a version mismatch.
   */
  async invoke(id: string): Promise<void> {
    const res = await this.send("POST", `/api/v1/actions/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(await refusal(res, "the host did not run that action"));
  }

  /**
   * End a title this device launched, live stream included. By hand like `invoke`: each status
   * is an answer to tell the player (409, 403, an older host's 404), not an error to decode.
   */
  async endGame(appId: string): Promise<GameEnd> {
    try {
      const body = JSON.stringify({ app_id: appId, streaming: true });
      return gameEndOf((await this.send("POST", "/api/v1/game/end", body, "application/json")).status);
    } catch (e) {
      return { kind: "failed", why: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Hand the page's log to the host, which files it under this device for its console. The
   * client does not carry the plain-text body this route takes, so this is by hand too.
   */
  async uploadLog(text: string): Promise<string> {
    const res = await this.send("POST", "/api/v1/client-logs", text);
    if (!res.ok) throw new Error(await refusal(res, "the host did not take the log"));
    return ((await res.json()) as { id: string }).id;
  }

  /** Where this host's browser plane answers directly (`plane_addresses` in `GET /host`), for
   *  the dial to race. By hand: the SDK this page pins predates the field. Empty from an older
   *  host or on any failure, which leaves the dial as it was. */
  async planeAddresses(): Promise<string[]> {
    try {
      const res = await this.send("GET", "/api/v1/host");
      if (!res.ok) return [];
      const got = ((await res.json()) as { plane_addresses?: unknown }).plane_addresses;
      return Array.isArray(got) ? got.filter((a): a is string => typeof a === "string") : [];
    } catch {
      return [];
    }
  }

  /**
   * The screens this device may stream and its pick (`GET /display/targets`), as the host sent
   * them; `null` from a host without the route. By hand: the SDK this page pins predates it.
   */
  async screens(): Promise<ScreenTargets | null> {
    const res = await this.send("GET", "/api/v1/display/targets");
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await refusal(res, words.error_mgmt_refused({ code: res.status })));
    return (await res.json()) as ScreenTargets;
  }

  /** Write this device's pick on its own row (`PUT /display/clients/{fingerprint}`). A refusal
   *  throws the host's sentence: `screen_choice_not_granted` without the screen grant. */
  async setScreen(pick: ScreenPick): Promise<void> {
    const fp = this.device.fingerprint ?? (await fingerprintOf(this.signer));
    const res = await this.send("PUT", `/api/v1/display/clients/${fp}`, JSON.stringify(pick), "application/json");
    if (!res.ok) throw new Error(await refusal(res, words.error_mgmt_refused({ code: res.status })));
  }

  private async send(
    method: string,
    path: string,
    body?: string,
    type = "text/plain; charset=utf-8",
    signal?: AbortSignal,
  ): Promise<Response> {
    // Unbound: `window.fetch` called as a method of anything but `window` throws "Illegal invocation".
    const fetch = this.conn.fetch;
    return fetch(`${this.origin}${path}`, {
      method,
      cache: "no-store",
      headers: {
        authorization: await this.conn.credential.header(),
        ...(body === undefined ? {} : { "content-type": type }),
      },
      ...(body === undefined ? {} : { body }),
      ...(signal ? { signal } : {}),
    });
  }

  private async run<A>(
    operation: string,
    f: (client: ReturnType<typeof api.make>) => Effect.Effect<A, unknown>,
  ): Promise<A> {
    const client = await this.client;
    try {
      return await Effect.runPromise(f(client));
    } catch (e) {
      throw translate(operation, e);
    }
  }
}

/** The HTTP status a call failed with, when the host answered at all. */
export function statusOf(e: unknown): number | undefined {
  return (e as { response?: { status?: number } } | null)?.response?.status;
}

/** `e` is the host's 404 for a profile it no longer holds (`profile_unknown`). The route
 *  documents that 404, so the SDK's typed error carries the decoded body as its `cause`. */
function profileGone(e: unknown): boolean {
  return statusOf(e) === 404 && (e as { cause?: { code?: unknown } | null }).cause?.code === "profile_unknown";
}

/** The host's sentence for a refusal, when its body carries one, else `fallback`: its message
 *  `apierr_<code>` in the page's language, else the English it sent beside it. */
async function refusal(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string; code?: string; params?: Record<string, string> };
    return hostWord(body.code && `apierr_${body.code}`, body.params, body.error ?? fallback);
  } catch {
    return fallback;
  }
}

/** The SDK's errors, as the three things the app can act on. */
function translate(operation: string, e: unknown): Error {
  const cause = unwrap(e);
  if (statusOf(cause) === 429) return new TooMany();
  // The sign-in: only a 401 says the host no longer knows this device.
  if (cause instanceof DeviceRefused && cause.status !== 401) {
    return cause.status === 429 ? new TooMany() : new Error(words.browser_sign_in_failed());
  }
  if (cause instanceof DeviceRefused) return cause;
  if (cause instanceof SchemaError) return new VersionSkew(operation, String(cause));
  if (cause instanceof Error) return cause;
  return new Error(String(cause));
}

/** `Effect.runPromise` rejects with the failure wrapped in a `FiberFailure`; the cause is what
 *  the app wants. An error that carries the host's response is the failure itself: its `cause`
 *  is the decoded body. */
function unwrap(e: unknown): unknown {
  if (statusOf(e) !== undefined) return e;
  const inner = (e as { cause?: unknown } | null)?.cause;
  return inner ?? e;
}

/** The SHA-256 of a signer's SPKI, hex: the fingerprint a host keeps a device under. */
export async function fingerprintOf(signer: Signer): Promise<string> {
  const der = Uint8Array.from(atob(await signer.spki()), (c) => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", der));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

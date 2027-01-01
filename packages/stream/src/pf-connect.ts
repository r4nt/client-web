// Finding a host, and deciding whether to trust it.
//
// This page is not served by the host, so it starts knowing nothing: the user names a host, and
// everything below hangs off that. Two walls stand between naming one and streaming from it, and
// they fail in completely different ways.
//
// **The certificate.** A punktfunk host serves its management API under a self-signed
// certificate, and no browser will let a page `fetch` that — not with CORS relaxed, not with
// `no-cors`, which fails identically because the connection never completes. The user has to open
// the host once in a tab and accept it; after that the exception is the browser's and fetches
// work. `reach` is what tells that case apart from a host that is simply not there, because the
// two are the same `TypeError` and only one of them is worth explaining.
//
// **Identity.** `GET /api/v1/webtransport` is unauthenticated and has to be — a browser that has
// never paired holds no credential. PAKE pairing proves only the plane's hash, so the identity it
// pins is the one the plane serves over its own certificate (`Engine.prove`). From then on the
// route publishes that identity's signature over the short-lived WebTransport hash, and `verify`
// refuses to dial a host that cannot produce it. A 0.49 host also signs the hash with a P-384
// browser key and an ML-DSA-87 identity, which its P-256 identity names; a browser pins those two
// in its place (`HostKeys`).

import { ours, serverFetch, TooMany } from "./pass.ts";
import { hostWord, words } from "./words.ts";
import type { ProfilePick } from "./profiles.ts";
import { derToRaw, fromBase64, hexToBytes } from "@punktfunk/host/core";

const CTX = "punktfunk-wt-cert-v1:";
/** `punktfunk_core::tls::PLANE_ROLLOVER_CONTEXT`: the P-256 identity naming the later keys. */
const ROLLOVER = "punktfunk-wt-pin-v1:";

/** Where a host's management API lives when the user does not say. */
export const DEFAULT_MGMT_PORT = 47990;

/** What `GET /api/v1/webtransport` publishes. The two attestation fields are absent on a host
 *  still serving the legacy RSA identity, and the five after them on a host before 0.49. */
export interface Plane {
  port: number;
  cert_hash_sha256: string;
  expires_at: number;
  allow_pooling: boolean;
  cert_hash_sig?: string;
  host_cert_der?: string;
  /** The P-384 browser key's signature over the hash (DER, hex), and its certificate. */
  browser_sig?: string;
  browser_cert_der?: string;
  /** The ML-DSA-87 identity's signature over the hash (hex), and its certificate. */
  mldsa_sig?: string;
  mldsa_cert_der?: string;
  /** The P-256 identity's signature over `ROLLOVER` and both certificates' fingerprints. */
  rollover_sig?: string;
  /** The host's WebRTC peer, absent while it is off: its DTLS certificate hash, attested as
   *  `cert_hash_sha256` is, and the ICE servers both sides use. */
  rtc?: {
    cert_hash_sha256: string;
    cert_hash_sig?: string;
    browser_sig?: string;
    mldsa_sig?: string;
    ice_servers: string[];
  };
}

/** The SHA-256 of a 0.49 host's browser certificate and of its ML-DSA-87 identity, hex. */
export interface HostKeys {
  browser: string;
  mldsa: string;
}

/** What a browser holds to check a host: the P-256 identity it paired with, the later keys that
 *  identity named (`next`), and those keys once a session on them went live (`keys`). */
export interface HostPin {
  fingerprint: string;
  next?: HostKeys | undefined;
  keys?: HostKeys | undefined;
}

/** `ok`, `blocked` (there, but its certificate has not been accepted in this browser) or
 *  `unreachable`. */
export type Reach = "ok" | "blocked" | "unreachable";

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

// `192.168.1.25`, `192.168.1.25:47991`, `host.local`, or a full origin. Anything else throws
// rather than being guessed at — a mistyped address should say so, not fail later as a network
// error the user reads as "the host is down".
export function originOf(input: string | null | undefined): string {
  const raw = String(input ?? "").trim().replace(/\/+$/, "");
  if (!raw) throw new Error(words.hosts_error_address_empty());
  let url: URL;
  try {
    url = new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`);
  } catch {
    // The browser's own message quotes the `https://` we just added, which reads as though the
    // user typed it. Say what they can act on instead.
    throw new Error(words.hosts_error_address_invalid({ address: raw }));
  }
  // A host is https. Loopback is the one exception: it is a secure context in every browser,
  // and a dev server there is how this client is developed against a real host without
  // accepting its certificate — `npm run dev` proxies `/api` to one.
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(words.browser_host_https());
  }
  if (!url.port) url.port = String(DEFAULT_MGMT_PORT);
  return url.origin;
}

// Is this host reachable, and if not, why not?
//
// The distinction cannot be made from the error — every failure is the same opaque `TypeError` —
// so it is made from timing instead: a TLS refusal comes back immediately, where an unroutable
// address hangs until the timeout. Imperfect, and it only decides which sentence the user reads.
export async function reach(origin: string, timeoutMs = 4000): Promise<Reach> {
  return (await reachWhy(origin, timeoutMs)).reach;
}

/** `reach`, plus the page's own server's sentence when it refused a host (a 502), such as a
 *  certificate that no longer matches its pin. A 503/504 from it is nothing answering. A host on
 *  the page's own server is never `blocked`: the page loaded from there, so its certificate is
 *  accepted, and any other refusal is that server's sentence. */
export async function reachWhy(origin: string, timeoutMs = 4000): Promise<{ reach: Reach; said?: string }> {
  const own = ours(origin);
  const started = performance.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const r = await serverFetch()(`${origin}/api/v1/health`, {
      cache: "no-store",
      signal: abort.signal,
    });
    if (r.status === 429) return { reach: "unreachable", said: words.browser_too_many() };
    if (r.status === 503 || r.status === 504) return { reach: "unreachable" };
    if (r.status === 502 || (own && !r.ok)) {
      // Plain text is the page's server speaking; anything else (a proxy's HTML page) says nothing.
      // The server names its message beside the English (`server/src/say.rs`).
      const plain = r.headers.get("content-type")?.startsWith("text/plain") ?? false;
      const english = plain ? (await r.text().catch(() => "")).trim() : "";
      const said = english && hostWord(r.headers.get("x-punktfunk-message"), null, english);
      return said ? { reach: "unreachable", said } : { reach: "unreachable" };
    }
    return { reach: r.ok ? "ok" : "blocked" };
  } catch {
    if (own) return { reach: "unreachable" };
    return { reach: performance.now() - started < timeoutMs * 0.75 ? "blocked" : "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

/** Where to send someone to accept the certificate. Open, so it renders rather than prompting for
 *  a credential behind the warning the user is there to click through. */
export const acceptUrl = (origin: string): string => `${origin}/api/v1/health`;

/**
 * A host as a page reaches it when the management API is not on the page's own origin: the API
 * at `api`, the plane dialled at `plane`, a URL host (an IPv6 address in brackets).
 *
 * Two shapes. Through the page's own server (`punktfunk-client-web-server`), `api` is the
 * server's route for the host. With `tunnel`, `api` is the host's own https origin, which the page
 * can never `fetch`: the plane's hash comes over plain HTTP on that port ([`bootstrapUrl`]) and
 * every call after it rides the plane's `/mgmt` tunnel. That is a packaged page's only route.
 *
 * `bridge` is the page server's WebSocket route to the plane (`w/<id>`, `wa/<ip:port>`, relative
 * to the page), for a network that blocks UDP. Absent, the engine dials WebTransport only.
 */
export interface HostTarget {
  readonly api: string;
  /** Absent for a stranger outside the server's network, who is not told it: then only the
   *  bridge reaches the host. */
  readonly plane?: string;
  readonly tunnel?: boolean;
  readonly bridge?: string;
}

/** Where a packaged page reads the plane's hash: plain HTTP on the management port, at the
 *  plane's address. The host answers this one route in plain text and nothing else. */
export function bootstrapUrl(api: string, plane: string): string {
  const port = new URL(api).port || String(DEFAULT_MGMT_PORT);
  const host = plane.includes(":") && !plane.startsWith("[") ? `[${plane}]` : plane;
  return `http://${host}:${port}`;
}

/** What the bootstrap said: the plane, the host's own word that the plane is off, or nothing. */
export type Bootstrap = { reach: "ok"; plane: Plane } | { reach: "no-plane" } | { reach: "unreachable" };

/**
 * The bootstrap: the plane's hash, and the only probe a packaged page has. There is no
 * `blocked` here — nothing to accept — so a failure is the host off, the address wrong, or the
 * host's own 404 saying its browser plane is off, which is the one answer worth its own word.
 */
export async function bootstrap(url: string, timeoutMs = 4000): Promise<Bootstrap> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const r = await fetch(`${url}/api/v1/webtransport`, { cache: "no-store", signal: abort.signal });
    const json = r.headers.get("content-type")?.startsWith("application/json") ?? false;
    if (r.status === 404 && json) return { reach: "no-plane" };
    if (!r.ok || !json) return { reach: "unreachable" };
    return { reach: "ok", plane: (await r.json()) as Plane };
  } catch {
    return { reach: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

/** [`reach`] for whatever a page connects to: a tunnel target is probed by its bootstrap, where
 *  the plane being off reads as `blocked` — there, and not serving pages. */
export async function reachTarget(target: string | HostTarget): Promise<Reach> {
  if (typeof target === "string" || !target.tunnel) return reach(typeof target === "string" ? target : target.api);
  const b = await bootstrap(bootstrapUrl(target.api, target.plane ?? new URL(target.api).hostname));
  return b.reach === "ok" ? "ok" : b.reach === "no-plane" ? "blocked" : "unreachable";
}

/** What the host says about its browser plane. Everything here is public. */
export async function fetchPlane(origin: string): Promise<Plane> {
  const r = await serverFetch()(`${origin}/api/v1/webtransport`, { cache: "no-store" });
  if (r.status === 404) throw new Error(words.browser_no_plane());
  if (r.status === 429) throw new TooMany();
  if (!r.ok) throw new Error(words.browser_host_status({ status: r.status }));
  return (await r.json()) as Plane;
}

/**
 * Is this plane's certificate vouched for by the host we paired with? Returns the later keys the
 * plane proved, for the caller to pin, or `undefined` for a host before 0.49.
 *
 * Once `keys` are pinned, only they vouch: the P-256 identity alone is not enough. Before that,
 * the P-256 identity vouches, and its rollover statement must name the later keys the plane
 * carries; keys pinned as `next` also vouch alone. Each check is a signature over THIS hash, and
 * a host that fails one is not dialled: the point is to refuse before the connection.
 */
export async function verify(plane: Plane, pin: HostPin): Promise<HostKeys | undefined> {
  const named = await laterKeys(plane);
  if (pin.keys) {
    if (!named) throw new Error(words.browser_no_attestation());
    if (!sameKeys(pin.keys, named)) throw new Error(words.browser_not_paired_host());
    if (!(await laterKeysSign(plane))) throw new Error(words.browser_bad_signature());
    return named;
  }
  if (pin.next && named && sameKeys(pin.next, named) && (await laterKeysSign(plane))) return named;
  await identitySigns(plane, pin.fingerprint);
  if (!named) return undefined;
  if (!(await laterKeysSign(plane)) || !(await rolloverSigns(plane, named))) {
    throw new Error(words.browser_bad_signature());
  }
  return named;
}

/** The P-256 identity: the certificate we paired with, and its signature over this hash. */
async function identitySigns(plane: Plane, hostFingerprint: string): Promise<void> {
  if (!plane.cert_hash_sig || !plane.host_cert_der) {
    throw new Error(words.browser_no_attestation());
  }
  const der = fromBase64(plane.host_cert_der);
  if ((await sha256Hex(der)) !== hostFingerprint) {
    throw new Error(words.browser_not_paired_host());
  }
  const msg = new TextEncoder().encode(CTX + plane.cert_hash_sha256);
  if (!(await ecdsaVerifies(der, P256, plane.cert_hash_sig, msg))) {
    throw new Error(words.browser_bad_signature());
  }
}

/** The later keys the plane names, or `undefined` when it carries none. */
async function laterKeys(plane: Plane): Promise<HostKeys | undefined> {
  if (!plane.browser_cert_der || !plane.mldsa_cert_der) return undefined;
  return {
    browser: await sha256Hex(fromBase64(plane.browser_cert_der)),
    mldsa: await sha256Hex(fromBase64(plane.mldsa_cert_der)),
  };
}

const sameKeys = (a: HostKeys, b: HostKeys): boolean =>
  a.browser === b.browser && a.mldsa === b.mldsa;

/** The later keys' signature over this hash: the ML-DSA-87 one where this browser's WebCrypto
 *  has ML-DSA-87, the P-384 one elsewhere. */
async function laterKeysSign(plane: Plane): Promise<boolean> {
  const msg = new TextEncoder().encode(CTX + plane.cert_hash_sha256);
  try {
    const spki = spkiOf(fromBase64(plane.mldsa_cert_der ?? ""), MLDSA87);
    const key = await crypto.subtle
      .importKey("spki", buffer(spki), { name: "ML-DSA-87" }, false, ["verify"])
      .catch(() => null);
    if (key) {
      const sig = buffer(hexToBytes(plane.mldsa_sig ?? ""));
      return await crypto.subtle.verify({ name: "ML-DSA-87" }, key, sig, msg);
    }
    const cert = fromBase64(plane.browser_cert_der ?? "");
    return await ecdsaVerifies(cert, P384, plane.browser_sig ?? "", msg);
  } catch {
    return false;
  }
}

/** The P-256 identity's statement naming `named`. */
async function rolloverSigns(plane: Plane, named: HostKeys): Promise<boolean> {
  const msg = new TextEncoder().encode(ROLLOVER + named.browser + named.mldsa);
  const cert = fromBase64(plane.host_cert_der ?? "");
  return ecdsaVerifies(cert, P256, plane.rollover_sig ?? "", msg).catch(() => false);
}

/** An ECDSA signature (DER, hex) by the key in `cert`. The host signs DER; WebCrypto verifies
 *  raw `r || s`, the mismatch the client's own signatures have in the other direction. */
async function ecdsaVerifies(
  cert: Uint8Array,
  curve: Spki,
  sigHex: string,
  msg: Uint8Array,
): Promise<boolean> {
  const p384 = curve === P384;
  const key = await crypto.subtle.importKey(
    "spki",
    buffer(spkiOf(cert, curve)),
    { name: "ECDSA", namedCurve: p384 ? "P-384" : "P-256" },
    false,
    ["verify"],
  );
  const raw = derToRaw(hexToBytes(sigHex), p384 ? 48 : 32);
  const alg = { name: "ECDSA", hash: p384 ? "SHA-384" : "SHA-256" };
  return crypto.subtle.verify(alg, key, buffer(raw), buffer(msg));
}

const sha256Hex = async (b: Uint8Array): Promise<string> =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", buffer(b))));

/** WebCrypto refuses a view over a `SharedArrayBuffer`, which is what a plain `Uint8Array`
 *  type leaves open; this is the copy that makes the type say `ArrayBuffer`. */
const buffer = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

/** A SubjectPublicKeyInfo's fixed header and whole length, for one key type. */
interface Spki {
  header: number[];
  length: number;
}

const P256: Spki = {
  header: [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
    0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
  ],
  length: 91,
};
const P384: Spki = {
  header: [
    0x30, 0x76, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05,
    0x2b, 0x81, 0x04, 0x00, 0x22, 0x03, 0x62, 0x00,
  ],
  length: 120,
};
const MLDSA87: Spki = {
  header: [
    0x30, 0x82, 0x0a, 0x32, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04,
    0x03, 0x13, 0x03, 0x82, 0x0a, 0x21, 0x00,
  ],
  length: 2614,
};

// The SubjectPublicKeyInfo inside an X.509 certificate.
//
// Each key type's SPKI has a fixed shape, so finding its header is exact rather than a parse: the
// SEQUENCE, the OIDs and the BIT STRING tag are all determined by the key type. A certificate on
// any other key is not one we can verify, which is the correct answer.
function spkiOf(der: Uint8Array, kind: Spki): Uint8Array {
  for (let i = 0; i + kind.length <= der.length; i++) {
    if (kind.header.every((b, j) => der[i + j] === b)) return der.subarray(i, i + kind.length);
  }
  throw new Error(words.browser_cert_no_key());
}

/** What this browser remembers about one host. Nothing here is secret. */
export interface KnownHost {
  /** SHA-256 of the host's long-lived certificate, stored at pairing. Absent until then. */
  fingerprint?: string;
  /** The host's own name, once we have streamed from it. */
  name?: string;
  /** What someone here decided to call it. Outranks `name`: two machines on a network can
   *  report the same hostname, and only the person looking at them can tell them apart. */
  label?: string;
  /** Where the plane is dialled when the API is reached through the page's server. */
  plane?: string;
  /** The profile this browser plays as on a box with profiles. */
  profile?: ProfilePick;
  /** What is copied on one side pastes on the other. Off until someone turns it on. */
  clipboard?: boolean;
  /** The later keys the paired identity named, pending until a session on them goes live. */
  next?: HostKeys | undefined;
  /** The later keys, confirmed: from here on only they vouch for this host's plane. */
  keys?: HostKeys | undefined;
  /** `v2`: this browser signs for this host with its P-384 or ML-DSA-87 device key. Absent: with
   *  its P-256 one, which a host before 0.49 pairs. */
  deviceKey?: "v2" | undefined;
  /** The fingerprint the host keeps this browser under once it moved from its P-256 key: still
   *  that key's. Absent: the signing key's own. */
  deviceName?: string | undefined;
  seen?: number;
}

// The hosts this browser knows, by origin. `localStorage`, because it must survive the tab and
// holds nothing secret — the device key itself is in IndexedDB and non-extractable. Losing this
// costs a re-pair, not a compromise.
const KEY = "pf.hosts";

/** Storage that is blocked or full loses the change, which costs a re-pair later; throwing here
 *  would strand a connect or a pairing halfway. */
function save(all: Record<string, KnownHost>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Kept nowhere: see above.
  }
}

export const hosts = {
  all(): Record<string, KnownHost> {
    try {
      return (JSON.parse(localStorage.getItem(KEY) ?? "") as Record<string, KnownHost>) || {};
    } catch {
      return {};
    }
  },
  fingerprint(origin: string): string | null {
    return hosts.all()[origin]?.fingerprint ?? null;
  },
  /** What `verify` checks this host against; `null` unpaired. */
  pin(origin: string): HostPin | null {
    const h = hosts.all()[origin];
    return h?.fingerprint ? { fingerprint: h.fingerprint, next: h.next, keys: h.keys } : null;
  },
  remember(origin: string, fields: KnownHost): void {
    const all = hosts.all();
    all[origin] = { ...all[origin], ...fields, seen: Date.now() };
    save(all);
  },
  /** The pairing this browser holds, under another origin, with the host behind `plane`, when
   *  that pin vouches for this plane: one host at a second address. The host knows this browser
   *  by its key, not by where it came from, so the pairing holds at `origin` too. `null` for a
   *  host this browser is not paired with, and for a plane the pin does not vouch for. */
  async pairedElsewhere(origin: string, plane: Plane): Promise<KnownHost | null> {
    const fingerprint = await hostFingerprint(plane);
    const all = hosts.all();
    const at = Object.keys(all).find((o) => o !== origin && !!fingerprint && all[o]?.fingerprint === fingerprint);
    const twin = at ? all[at] : undefined;
    if (!twin?.fingerprint) return null;
    const pin: HostPin = { fingerprint: twin.fingerprint, next: twin.next, keys: twin.keys };
    try {
      await verify(plane, pin);
    } catch {
      return null;
    }
    return { ...pin, deviceKey: twin.deviceKey, deviceName: twin.deviceName };
  },
  forget(origin: string): void {
    const all = hosts.all();
    delete all[origin];
    save(all);
  },
  /** Rename a host, or drop the name again when `label` is empty. A host the page's server lists
   *  has no record until its first connect, so a name can be what starts one. */
  rename(origin: string, label: string): void {
    const all = hosts.all();
    const host = (all[origin] ??= {});
    const trimmed = label.trim();
    if (trimmed) host.label = trimmed;
    else delete host.label;
    save(all);
  },
  /** Keep `pick` as the profile this browser plays as on `origin`, or forget it. */
  setProfile(origin: string, pick: ProfilePick | null): void {
    const all = hosts.all();
    const host = (all[origin] ??= {});
    if (pick) host.profile = pick;
    else delete host.profile;
    save(all);
  },
  /** Share the clipboard with `origin` from its next stream on, or stop. */
  setClipboard(origin: string, on: boolean): void {
    const all = hosts.all();
    const host = (all[origin] ??= {});
    if (on) host.clipboard = true;
    else delete host.clipboard;
    save(all);
  },
  /** Drop the pairing but keep the host: it is still one this browser knows, just not one it is
   *  paired with any more. */
  unpair(origin: string): void {
    const all = hosts.all();
    const h = all[origin];
    if (!h) return;
    delete h.fingerprint;
    delete h.next;
    delete h.keys;
    delete h.deviceKey;
    delete h.deviceName;
    save(all);
  },
  /** Most recently used first: the list the picker shows. */
  list(): Array<KnownHost & { origin: string }> {
    const all = hosts.all();
    return Object.keys(all)
      .sort((a, b) => (all[b]?.seen ?? 0) - (all[a]?.seen ?? 0))
      .map((origin) => ({ origin, ...all[origin] }));
  },
};

/** The host fingerprint to store at pairing: the identity that signed, not the throwaway plane
 *  certificate, which is replaced every twelve days. */
export async function hostFingerprint(plane: Plane): Promise<string | null> {
  return plane.host_cert_der ? sha256Hex(fromBase64(plane.host_cert_der)) : null;
}

/** What to store at pairing or approval: the identity, which must sign this plane's hash, and the
 *  later keys the plane proves against it, confirmed at once. Throws for an identity that doesn't
 *  sign. Later keys that do not hold pin the identity alone, and the next connect refuses it. */
export async function pairedPin(plane: Plane): Promise<KnownHost> {
  const fingerprint = (await hostFingerprint(plane)) ?? "";
  await identitySigns(plane, fingerprint);
  const keys = await verify(plane, { fingerprint }).catch(() => undefined);
  return keys ? { fingerprint, keys, next: undefined } : { fingerprint };
}

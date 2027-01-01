// The emscripten module's shape, declared once so both sides of the boundary are typed.
//
// Two different scopes live in here and they are not interchangeable:
//
//   * `PunktfunkModule` is what `PunktfunkWeb()` resolves to — what the PAGE holds. Every `_pf_*`
//     is a wasm export named in `build.sh`'s `EXPORTED_FUNCTIONS`; adding one here without adding
//     it there gives a typed call to `undefined`.
//   * The `declare global` block below is the scope `pf-glue.ts` runs in. That file is not
//     imported by anything: emscripten reads it with `--js-library` and splices its functions
//     into the generated module, where `GL`, `HEAPU8`, `_malloc` and the `$`-prefixed library
//     members are already in scope. Nothing there may be imported, and nothing outside a function
//     body may be referenced from inside one — see `tsconfig.json`.

/** A two-way stream beside the control stream, for one clipboard format. */
export interface Transfer {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

/**
 * How session bytes reach the host: `src/carrier/`. The engine picks one per dial; once closed,
 * a carrier says nothing more — no feed call, and a pending `open` never settles.
 */
export interface Carrier {
  /** Dial. Resolves once the session is open; rejects with why. Throws when the browser refuses
   *  to dial at all. */
  open(): Promise<void>;
  /** One datagram out. `false` when nothing is open. */
  sendDatagram(bytes: Uint8Array): boolean;
  /** Open the control stream; bytes in arrive through `feed.control`. */
  openControl(): void;
  sendControl(bytes: Uint8Array): void;
  /** Open a transfer stream. Absent on a carrier that has none: no clipboard crosses it. */
  openTransfer?(): Promise<Transfer>;
  close(code?: number): void;
  /** Smoothed round trip in µs, 0 when unknown. */
  rttUs(): number;
}

export interface PunktfunkModule {
  // --- the console -----------------------------------------------------------------------
  /** Bring up GL, Skia and the shell on a canvas already sized in device pixels. `0` on failure. */
  _pf_start(optionsPtr: number, optionsLen: number): number;
  /** Draw one frame at this size. `1` when one was drawn. */
  _pf_frame(width: number, height: number): number;
  /** Index into the console's key table (`KEYS` in `src/host.rs`). */
  _pf_key(key: number, shift: number, repeat: number): number;
  _pf_console_text(ptr: number, len: number): void;
  _pf_console_pointer(kind: number, x: number, y: number, dy: number): number;
  _pf_console_pad(buttons: number, lx: number, ly: number): void;
  _pf_console_phase(phase: number, ptr: number, len: number): void;
  /** Move what the console's prompt typed for its last `Launch` into the session, for that
   *  launch's `Hello`. `1` when it typed one. */
  _pf_console_unlock?(): number;
  _pf_console_state(): number;
  /** What a cost sweep leaves out: bit 0 the blur behind chrome, bit 1 motion, bit 2 the idle
   *  frame cap. `0` restores. */
  _pf_console_leave_out(what: number): void;
  _pf_console_push(kind: number, ptr: number, len: number): void;
  _pf_console_art(idPtr: number, idLen: number, bytesPtr: number, len: number): void;
  _pf_console_avatar(urlPtr: number, urlLen: number, bytesPtr: number, len: number): void;
  /** One face for chars the console reported missing: TrueType, OpenType or WOFF. */
  _pf_console_font(bytesPtr: number, len: number): void;

  // --- the transport ---------------------------------------------------------------------
  /** Close `__pfCarrier`, with the host's application close code when one is given. */
  _pf_wt_close(code?: number): void;
  /** Where core's token for close `code` starts (`busy`, `quit`, `path-shrank`), and its byte
   *  length: `0` for a code core does not name. A token is an id, never text a person reads. */
  _pf_close_token_ptr(code: number): number;
  _pf_close_token_len(code: number): number;
  /** Core's class for a session that close `code` ended, a `CLASS` value; below 0, a carrier that
   *  failed with no code. */
  _pf_close_class(code: number): number;
  /** The close a player's quit sends: the host ends the title and drops its display at once. */
  _pf_quit_close_code(): number;
  _pf_wt_ctl_open(): number;
  _pf_ctl_recv(ptr: number, len: number): void;
  _pf_uni_recv(ptr: number, len: number): void;
  /** Ask the host, on `__pfHandover`, to move the running session there. `0`: no session runs. */
  _pf_handover_begin(): number;
  /** That connection's control bytes: `1` the session moved, `-1` it did not, `0` not yet. */
  _pf_handover_recv(ptr: number, len: number): number;
  /** The old connection's control stream ended: the session reads the new one from here. */
  _pf_handover_adopt(): void;
  _pf_handover_cancel(): void;
  /** Send a clock probe stamped `t1Ms` (`performance.now()`), while a session is live. */
  _pf_clock_probe(t1Ms: number): void;

  // --- the session -----------------------------------------------------------------------
  /** Share the clipboard from here on, or stop. Nothing on a host that did not grant it. */
  _pf_clip_enable?(on: number): void;
  /** Offer the host this device's copy `seq`, in the formats of `mask` (`rust/clipboard.rs`). */
  _pf_clip_offer?(seq: number, mask: number): void;
  /** Write what opens a stream for format `kind` of the host's offer `seq` to `out`; its length. */
  _pf_clip_ask?(seq: number, kind: number, out: number, cap: number): number;
  /** Write the answer to the host's ask: `size` bytes follow, or none do when it is negative. */
  _pf_clip_answer?(size: number, out: number, cap: number): number;
  /** Read a transfer stream's head into the two numbers at `out`. The bytes it took, 0 while it
   *  is not whole, -1 for a stream this page does not serve. */
  _pf_clip_head?(ptr: number, len: number, ask: number, out: number): number;
  _pf_session_codecs?(mask: number, hdr: number, preferred: number): void;
  _pf_session_external_video?(on: number): void;
  _pf_session_audio?(channels: number): void;
  _pf_session_audio_layout?(out: number): number;
  _pf_mic_send?(ptr: number, len: number, seq: number, ptsNs: number): void;
  _pf_session_access_seq?(): number;
  _pf_session_access_grants?(): number;
  _pf_session_access_secs?(): number;
  _pf_session_host_caps?(): number;
  _pf_cursor_render?(clientDraws: number): void;
  _pf_cursor_serial?(): number;
  _pf_cursor_flags?(): number;
  _pf_session_hello(
    width: number,
    height: number,
    fps: number,
    bitrateKbps: number,
    launchPtr: number,
    launchLen: number,
    namePtr: number,
    nameLen: number,
    profilePtr: number,
    profileLen: number,
    takeOver: number,
  ): number;
  /** This page asks for a profile's PIN or password, so `Hello` offers the unlock. */
  _pf_session_prompts?(on: number): void;
  /** The secret the next `Hello` sends after itself: `len` bytes of UTF-8 at `ptr`, and whether
   *  to stay signed in. `0` when the wire refuses it. */
  _pf_session_unlock?(ptr: number, len: number, stay: number): number;
  /** Picture size in millimetres for the next `Hello` or `Reconfigure`; `0, 0` clears it. */
  _pf_session_display_mm?(wMm: number, hMm: number): void;
  /** Measured `performance.now()` step in µs for `ClientHello::stamp_error_us`. */
  _pf_session_stamp_error_us?(us: number): void;
  /** `Pending` frames since `Hello`: the host admitted this device and holds the dial. */
  _pf_session_pending?(): number;
  /** Drain the ring and hand each finished access unit to the page. Returns how many. */
  _pf_session_pump(): number;
  /** `0` idle, `1` offered, `2` live, `3` failed. */
  _pf_session_phase(): number;
  _pf_session_frames(): number;
  /** Channels in the negotiated audio plane; `0` before `Welcome`. */
  _pf_session_audio_channels(): number;
  /** Drop all session state so the next connection starts clean. */
  _pf_session_reset(): void;
  /** Ask the host to switch to width x height at fps mid-session (a window resize). */
  _pf_session_reconfigure(width: number, height: number, fps: number): void;
  _pf_audio_frames(): number;
  _pf_audio_lost(): number;

  // --- the stats overlay -------------------------------------------------------------------
  /** A frame left the decoder: its pts in µs, and when in Unix ms. */
  _pf_hud_decoded(ptsUs: number, decodedMs: number): void;
  /** A frame was drawn: its pts in µs, when it was decoded and when it was drawn, in Unix ms. */
  _pf_hud_presented(ptsUs: number, decodedMs: number, presentedMs: number): void;
  /** A frame left the decoder: `1` show it, `0` keep the last picture (post-loss hold). */
  _pf_gate_decoded(flags: number, key: number): number;
  /** The decoder refused an access unit or failed; a streak asks the host for an IDR. */
  _pf_gate_no_output(): void;
  /** The page rebuilt its decoder: hold, and ask the host for an IDR. */
  _pf_request_keyframe(): void;
  /** This device's charge, 0–100, and whether it is on external power. Below 0: it has none. */
  _pf_hud_battery(percent: number, charging: number): void;
  /** Close the overlay window. `skipped`: frames replaced before drawing since the last call. */
  _pf_hud_drain(skipped: number): void;
  _pf_hud_rtp?(
    width: number,
    height: number,
    frames: number,
    bytes: number,
    decoded: number,
    skipped: number,
    lost: number,
    decodeUs: number,
    audioBufferMs: number,
    hardware: number,
  ): void;
  /** The connection dot as of the last drain: `0` starting, `1` good, `2` fair, `3` poor. */
  _pf_hud_quality(): number;
  /** How the decoder that works runs, for the overlay: `0` unknown, `1` hardware, `2` software. */
  _pf_video_decoder?(accel: number): void;
  /** Lay the last window out at `tier` (0–3) in the Advanced vocabulary or not; byte length, 0
   *  for no panel. */
  _pf_hud_panel(tier: number, advanced: number): number;
  /** Where `_pf_hud_panel` left its bytes, which `decodeStatsPanel` reads. */
  _pf_hud_panel_ptr(): number;

  // --- the device credential ---------------------------------------------------------------
  _pf_device_init(hashPtr: number): number;
  _pf_device_set(spkiPtr: number, spkiLen: number, hostFpPtr: number): number;
  _pf_device_sign(): number;
  /** Writes 64 hex characters to `out`. `0` when no key is loaded. */
  _pf_device_fingerprint_hex(out: number): number;
  /** `0` empty, `1` ready, `2` needs a signature, `3` pairing, `4` paired, `5` failed. */
  _pf_cred_phase(): number;
  _pf_cred_sign_ptr(): number;
  _pf_cred_sign_len(): number;
  _pf_cred_signed(sigPtr: number, len: number): number;
  _pf_pair_begin(pinPtr: number, pinLen: number, namePtr: number, nameLen: number): number;

  // --- input ---------------------------------------------------------------------------------
  /** One `InputEvent`, fields as core's `InputKind` documents them. Dropped unless a session is live. */
  _pf_input(kind: number, code: number, x: number, y: number, flags: number): void;
  /** The whole pad; Rust sends what changed. Sticks −32768..32767 with +y = up, triggers 0..255. */
  _pf_gamepad(pad: number, buttons: number, lsX: number, lsY: number, rsX: number, rsY: number, lt: number, rt: number): void;
  /** A pad appeared; `kind` is `_pf_pad_kind`'s byte. */
  _pf_gamepad_arrival(pad: number, kind: number): void;
  /** The wire byte for core's pad kind name at `ptr`; Xbox 360's for a name core does not know. */
  _pf_pad_kind(ptr: number, len: number): number;
  _pf_gamepad_remove(pad: number): void;

  // --- virtual controller --------------------------------------------------------------------
  /** Compute `PadControl[]` JSON for a `PadConfig` blob on a `w` × `h` logical layer; returns byte length. */
  _pf_vpad_layout?(cfgPtr: number, cfgLen: number, w: number, h: number): number;
  /** Pointer to the UTF-8 JSON bytes written by the last `_pf_vpad_layout` call. */
  _pf_vpad_layout_ptr?(): number;
  /** Eight-way D-pad `BTN_*` bitmask for `(dx, dy)` from centre (`+y` down). */
  _pf_vpad_dpad?(dx: number, dy: number, dead: number): number;
  /** Stick `(x, y)` packed as `(x & 0xffff) | ((y & 0xffff) << 16)` (`i16`, `+y` up). */
  _pf_vpad_stick?(dx: number, dy: number, radius: number, dead: number): number;
  /** Trigger pull `0..255` for vertical position `y` down a pill of height `h`. */
  _pf_vpad_trigger?(y: number, h: number): number;

  // --- the datagram ring -------------------------------------------------------------------
  _pf_rx_base(): number;
  _pf_rx_stride(): number;
  _pf_rx_claim(): number;
  _pf_rx_commit(slot: number, len: number): void;
  /** A datagram the feed gave up: the ring stayed full after a drain, or it outgrew a slot. */
  _pf_rx_lost(): void;
  _pf_rx_dropped(): number;

  _malloc(bytes: number): number;
  _free(ptr: number): void;

  /** Emscripten's view of wasm memory. Detached by a heap growth, so never hold one across an await. */
  HEAPU8: Uint8Array;
  stringToNewUTF8(s: string): number;

  /** The carrier the glue's `pf_wt_*` shims hand over to. The engine installs one per dial. */
  __pfCarrier?: Carrier | undefined;
  /** The connection a handover is opening, until the session moves onto it. */
  __pfHandover?: Carrier | undefined;
  /** The host echoed the clock probe stamped `t1Ms`. */
  __pfOnClockEcho?: ((t1Ms: number) => void) | undefined;

  // --- callbacks the page installs ---------------------------------------------------------
  //
  // `pf-glue.ts` calls these, so they are the page's half of the same boundary. All optional:
  // the glue checks before calling, and a page that does not decode video simply omits them.
  /** Sign with the device key, for messages the page composes — the management API's nonce.
   *  Installed by `pf_device_init` once the key is out of IndexedDB; absent before that. */
  __pfDevice?: {
    spki(): Promise<string>;
    sign(message: Uint8Array): Promise<Uint8Array>;
  };
  /** Where `pf_device_init` takes the key from: `device`, the P-256 key a host before 0.49
   *  pairs, or `device-v2`, the P-384 or ML-DSA-87 key. The engine sets it before each init. */
  __pfKeySlot?: "device" | "device-v2";
  /** The v2 key, made on first use, beside a P-256 `__pfDevice`: what a host from 0.49 on moves
   *  this browser to. Absent when `__pfDevice` is the v2 key. */
  __pfNextDevice?:
    | {
        spki(): Promise<string>;
        sign(message: Uint8Array): Promise<Uint8Array>;
      }
    | undefined;
  /** The console's canvas (`EngineOptions.uiCanvas`), where `pf_gl_setup` brings up WebGL2. */
  __pfUiCanvas?: HTMLCanvasElement;
  /** The device key is loaded and Rust holds its SPKI. Dial now, not before. */
  __pfOnDeviceReady?: () => void;
  /** The device key could not be loaded or made. */
  __pfOnDeviceFailed?: () => void;
  /** The control stream is open. Send `Hello`, or ask for a PIN. */
  __pfOnCtlReady?: () => void;
  /** The connection closed. `code` is the host's application close code (`-1` for a transport
   *  failure) and `reason` its text, if the host gave one. */
  __pfOnClosed?: (code: number, reason: string) => void;
  /** The host said why it is closing, on the control plane (`Refused`). Comes before the close.
   *  `said` is JSON, see `hostSaid`. */
  __pfOnRefused?: (code: number, said: string) => void;
  /** The host's `Redirect`: dial `port` on the same address, pinning `certHash`, and say `Hello`
   *  there. */
  __pfOnRedirect?: (port: number, certHash: string) => void;
  /** The host's verdict on a launch that did not give the player their game: JSON, see
   *  `hostSaid`. */
  __pfOnLaunchNotice?: (verdict: string) => void;
  /** Datagrams have landed in the ring: pump the session now rather than at the next frame. */
  __pfOnData?: () => void;
  /** Something was copied on the host: its number, and the formats of it the page can place. */
  __pfOnClipOffer?: ((seq: number, mask: number) => void) | undefined;
  /** A host pointer bitmap: straight-alpha RGBA, copied out of wasm memory. */
  __pfOnCursorShape?: (serial: number, w: number, h: number, hotX: number, hotY: number, rgba: Uint8Array) => void;
  /** The negotiated video format, once `Welcome` has been read. */
  __pfOnVideoConfig?: (
    codec: number,
    width: number,
    height: number,
    depth: number,
    hdr: boolean,
    fullRange: boolean,
  ) => void;
  /** One access unit. The bytes are copied out of wasm memory before this is called. */
  __pfOnAccessUnit?: (data: Uint8Array, ptsUs: number, key: boolean, flags: number) => void;
  /** One thing the console raised, as JSON: a bridge event or `{"cmd": ConsoleCmd}`. */
  __pfOnConsole?: (json: string) => void;
  /** One Opus frame, in order, for the page's decoder. */
  __pfOnAudioFrame?: (data: Uint8Array, seq: number, ptsNs: number) => void;
  /** One rumble command from core's policy: four motor levels (0–65535) for `ms`, `0` a stop. */
  __pfOnRumble?: (pad: number, low: number, high: number, lt: number, rt: number, ms: number) => void;
}

declare global {
  /** `MODULARIZE=1` with `EXPORT_NAME=PunktfunkWeb`: the page starts the module itself. */
  function PunktfunkWeb(): Promise<PunktfunkModule>;

  // --- the `--js-library` scope, for `pf-glue.ts` only -------------------------------------
  function mergeInto(library: unknown, additions: Record<string, unknown>): void;
  const LibraryManager: { library: unknown };
  const Module: PunktfunkModule;
  const HEAPU8: Uint8Array;
  function _malloc(bytes: number): number;
  function _free(ptr: number): void;
  function UTF8ToString(ptr: number, maxBytes?: number): string;
  /** Emscripten's WebGL bookkeeping. The only place a GL object may be named. */
  const GL: {
    createContext(canvas: HTMLCanvasElement, attrs: Record<string, unknown>): number;
    makeContextCurrent(handle: number): void;
  };
}

//! The session pump on wasm (`design/web-client-implementation-plan.md` WP2.2).
//!
//! This is the plan's claim tested: **unchanged code, new target.** FEC, decrypt and reassembly
//! are `punktfunk_core::session::Session`, the same one the desktop client runs, over the
//! [`WebTransportDatagrams`](crate::transport::WebTransportDatagrams) ring instead of a UDP
//! socket. Nothing here reimplements the protocol.
//!
//! What is new is the control plane's carrier. The native client runs the handshake on a quinn
//! stream; a browser has a WebTransport stream on the host's `/pf2` path, so the `punktfunk/2`
//! frames are the same and the I/O is not. JavaScript owns the stream, Rust owns the codec:
//! [`pf_ctl_recv`] takes what arrived and `pf_wt_ctl_send` hands back what to write.
//!
//! R3 holds throughout. An access unit leaves as a `(ptr, len)` view for `VideoDecoder`; no
//! decoded pixel ever enters this heap.

use crate::abr::{Abr, LossReporter};
use crate::credential;
use crate::recovery::{self, Ask, Freeze, Step};
use crate::transport::{send_feedback, send_frame_report, WebTransportDatagrams};
use punktfunk_core::client::{FeedbackOut, FrameReport, PtsIndex};
use punktfunk_core::config::{CompositorPref, GamepadPref, Mode, Role};
use punktfunk_core::error::PunktfunkError;
use punktfunk_core::hud::{self, StatsSnapshot, StatsVerbosity};
use punktfunk_core::packet::FLAG_PROBE;
use punktfunk_core::quic::v2::features::FeatureSet;
use punktfunk_core::quic::v2::field::split_frame;
use punktfunk_core::quic::v2::hello::{ClientHello, Ready, ServerHello};
use punktfunk_core::quic::v2::msg::{
    ProfileUnlock, Redirect, V2Message, Zeroizing, ENROLL_NONE, UNLOCK_PASSWORD,
};
use punktfunk_core::quic::v2::registry as reg;
use punktfunk_core::quic::v2::report::{Entry, FrameTime};
use punktfunk_core::quic::{
    AccessUpdate, AuthChallenge, BitrateChanged, ClipControl, ClipOffer, Codec, CodecPreference,
    CursorRenderMode, CursorShape, Hello, HostLoad, LaunchOutcome, LinkFacts, PairChallenge,
    PairResult, PipelineGap, RateLine, Reconfigure, Reconfigured, Refused, SetBitrate,
};
use punktfunk_core::reanchor::GateVerdict;
use punktfunk_core::session::{MediaV2, Session};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::sync::{atomic::AtomicI64, Arc};
use std::time::Instant;

/// Receipt stamps kept for timing a decode: about 2 s of frames at 120 Hz.
const RECEIPTS: usize = 256;

/// How far the handshake has got. A browser cannot block, so the client is a state machine the
/// page steps rather than an `async fn`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    Idle,
    /// `ClientHello` written, waiting for the host's `ServerHello` — or, on a host that requires
    /// pairing, for the `AuthChallenge` it sends first.
    Offered,
    /// Streaming: `Session` is up and `poll_frame` yields access units.
    Live,
    Failed,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct ReconfigAsk {
    width: u32,
    height: u32,
    display_mm: Option<(u16, u16)>,
}

struct Client {
    phase: Phase,
    /// Control-stream bytes JavaScript has delivered but that do not yet form a whole frame.
    inbox: Vec<u8>,
    /// Boxed: `Session` carries the reassembly and replay state inline and is far larger
    /// than emscripten's default stack. Constructing a `Client` that embedded one by value
    /// overflowed before the function body ran, which surfaces as an out-of-bounds trap.
    session: Option<Box<Session>>,
    /// Automatic bitrate, built with the session and dropped with it (absent when the host
    /// decides the rate via `FEATURE_HOST_DECIDES`, or while video rides an RTP track).
    abr: Option<Box<Abr>>,
    /// Loss-window reporter when the host decides the rate (`FEATURE_HOST_DECIDES`), so the
    /// host's adaptive FEC keeps receiving closed loss windows without a client-side ABR driver.
    loss_reporter: Option<LossReporter>,
    /// Host agreed to decide the rate from our frame reports (`FEATURE_HOST_DECIDES`).
    host_decides: bool,
    /// Latest bitrate the host acknowledged via `BitrateChanged` or `RateLine` (for HUD when
    /// `abr` is `None`).
    host_bitrate_kbps: u32,
    /// Latest `RateLine` sent by a host driving Automatic ABR via `FEATURE_HOST_DECIDES`.
    rate_line: Option<RateLine>,
    /// Frame report builder when the host negotiated `FEATURE_FRAME_REPORT`.
    frame_report: Option<FrameReport>,
    /// Capture-timestamp → wire frame index map so `pf_hud_decoded` can report `PictureOut`.
    pts_index: PtsIndex,
    /// The running stream's `Welcome`, which a bitrate control built mid-stream starts from.
    welcome: Option<punktfunk_core::quic::Welcome>,
    /// The rate `Hello` asked for; `0` is Automatic.
    bitrate_kbps: u32,
    /// The negotiated video format, for the page's `VideoDecoder.configure`. `None` before the
    /// host's answer.
    codec: Option<Codec>,
    width: u32,
    height: u32,
    /// The display size in millimetres last accepted by the host (`None`: unscaled).
    display_mm: Option<(u16, u16)>,
    /// The mode and display size the last `Reconfigure` asked for, until the host answers it. A
    /// change back to what is still on screen must go out too, or the host settles on the one in
    /// between.
    asked: Option<ReconfigAsk>,
    /// `Welcome::host_caps`: what this host understands beyond the base wire (gamepad snapshots,
    /// text input). Input chooses its vocabulary by it.
    host_caps: u8,
    /// `Welcome::host_caps2`: key edges on the control stream, among others.
    host_caps2: u8,
    /// `Welcome::audio_channels`: what the Opus frames carry. The page's decoder is configured
    /// from it.
    audio_channels: u8,
    /// `Welcome`'s bit depth, whether its colour is HDR and whether it is full range: the decoder
    /// string, the plane's dynamic range and the HDR decoder's range follow them.
    depth: u8,
    hdr: bool,
    full_range: bool,
    /// How the page's decoder runs, as `pf_video_decoder` last said: `0` unknown, `1` hardware,
    /// `2` software. The overlay's decoder line names it.
    decoder_accel: u32,
    /// Access units delivered, so the page can tell "connected" from "streaming".
    frames: u64,
    /// The running session's id, from its `ServerHello`: what a handover names.
    session_id: Option<[u8; 16]>,
    /// The stats overlay's window. No clock handshake runs in a browser, so its offset stays
    /// zero and every capture-anchored figure carries the same-host tag.
    hud: hud::Stats,
    /// Receipt stamps by pts in whole µs (what `VideoFrame.timestamp` hands back), so a decoded
    /// frame is timed from its arrival.
    receipts: VecDeque<(u64, u64)>,
    /// The refresh `Hello` asked for, which the overlay names.
    fps: u32,
    /// The last closed window, the minute up to it, and the panel last laid out from both.
    snap: Option<StatsSnapshot>,
    minute: hud::History,
    panel: String,
    /// The connection dot's last three windows.
    quality: hud::QualityState,
    /// The shared post-loss freeze: the page withholds decoded frames until the stream
    /// re-anchors, as every native client does. It knows whether the page raised it.
    freeze: Freeze,
    /// The frame index the next access unit should carry; a jump is a loss.
    next_index: Option<u32>,
    /// A lost range not yet asked for (the throttle held it), widened by later gaps.
    pending_rfi: Option<(u32, u32)>,
    /// The feedback datagrams: the recovery ask the host has not answered yet, which repeats once
    /// per frame, and the levels each one carries.
    asks: FeedbackOut,
    last_ask: Option<Instant>,
    /// This device's grants and seconds of access left, from `Welcome` and then each
    /// `AccessUpdate`; `access_seq` counts them so the page reads each once.
    grants: u32,
    access_secs: u32,
    access_seq: u32,
    /// The host pointer's last `CursorState`: shape serial and flags (`CURSOR_VISIBLE`), with
    /// `0x100` set once one has arrived. Zero until the host forwards its cursor.
    cursor_serial: u32,
    cursor_flags: u32,
    /// `Pending` frames since `Hello`: the host admitted this device and holds the dial.
    pending: u32,
}

fn new_hud() -> hud::Stats {
    hud::Stats::new(Arc::new(AtomicI64::new(0)))
}

impl Client {
    fn new() -> Client {
        Client {
            phase: Phase::Idle,
            inbox: Vec::new(),
            session: None,
            abr: None,
            loss_reporter: None,
            host_decides: false,
            host_bitrate_kbps: 0,
            rate_line: None,
            frame_report: None,
            pts_index: PtsIndex::default(),
            welcome: None,
            bitrate_kbps: 0,
            codec: None,
            width: 0,
            height: 0,
            display_mm: None,
            host_caps: 0,
            host_caps2: 0,
            audio_channels: 0,
            depth: 8,
            hdr: false,
            full_range: false,
            decoder_accel: 0,
            frames: 0,
            session_id: None,
            hud: new_hud(),
            receipts: VecDeque::with_capacity(RECEIPTS),
            fps: 0,
            snap: None,
            minute: hud::History::default(),
            panel: String::new(),
            quality: hud::QualityState::default(),
            freeze: Freeze::default(),
            next_index: None,
            pending_rfi: None,
            asks: FeedbackOut::default(),
            last_ask: None,
            grants: 0,
            access_secs: 0,
            access_seq: 0,
            cursor_serial: 0,
            cursor_flags: 0,
            pending: 0,
            asked: None,
        }
    }
}

/// How many access adverts this session has had: `Welcome`'s, then each `AccessUpdate`. The
/// page reads the pair below when it moves.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_access_seq() -> u32 {
    CLIENT.with(|c| c.borrow().access_seq)
}

/// The grant mask of the last access advert.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_access_grants() -> u32 {
    CLIENT.with(|c| c.borrow().grants)
}

/// Seconds of access left as of the last advert; `0` is permanent.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_access_secs() -> u32 {
    CLIENT.with(|c| c.borrow().access_secs)
}

/// Channels in the negotiated audio plane; `0` before `Welcome`.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_audio_channels() -> u32 {
    CLIENT.with(|c| u32::from(c.borrow().audio_channels))
}

/// Is a session up? Input is sent only then: the host reads it on the connection it admitted.
pub fn is_live() -> bool {
    CLIENT.with(|c| c.borrow().phase == Phase::Live)
}

/// Drop all session state so the next connection starts clean, stopping any pad still rumbling.
///
/// The page calls this on disconnect. Without it a second connect in the same page keeps the old
/// phase (`Live`) and session, so the client reports "streaming" against a torn-down decoder — a
/// black picture until a reload. Idempotent.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_reset() {
    hold_unlock(None);
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        c.phase = Phase::Idle;
        c.session = None;
        c.abr = None;
        c.loss_reporter = None;
        c.host_decides = false;
        c.host_bitrate_kbps = 0;
        c.rate_line = None;
        c.frame_report = None;
        c.pts_index = PtsIndex::default();
        c.welcome = None;
        c.inbox.clear();
        c.frames = 0;
        c.session_id = None;
        c.codec = None;
        c.decoder_accel = 0;
        c.width = 0;
        c.height = 0;
        c.display_mm = None;
        c.asked = None;
        c.host_caps = 0;
        c.host_caps2 = 0;
        c.audio_channels = 0;
        c.grants = 0;
        c.access_secs = 0;
        c.access_seq = 0;
        c.cursor_serial = 0;
        c.cursor_flags = 0;
        c.pending = 0;
        c.hud = new_hud();
        c.receipts.clear();
        c.snap = None;
        c.minute = hud::History::default();
        c.panel.clear();
        c.quality = hud::QualityState::default();
    });
    crate::audio::reset();
    crate::rumble::reset();
    crate::transport::reset();
    crate::credential::reset();
}

/// Ask the host to switch to `width` x `height` at `fps` (and the display size set by
/// [`pf_session_display_mm`]) without reconnecting (a window resize or monitor DPI change).
///
/// No-op unless a session is live and the mode or display size differs from what was last asked
/// for, or the current one when nothing is pending. Dimensions must be even (4:2:0); the caller
/// rounds. The host answers with `Reconfigured`, handled in [`pf_ctl_recv`].
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_reconfigure(width: u32, height: u32, fps: u32) {
    let ask = ReconfigAsk {
        width,
        height,
        display_mm: DISPLAY_MM.with(std::cell::Cell::get),
    };
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        let current = ReconfigAsk {
            width: c.width,
            height: c.height,
            display_mm: c.display_mm,
        };
        if c.phase != Phase::Live || c.asked.unwrap_or(current) == ask {
            return;
        }
        c.asked = Some(ask);
        send(&Reconfigure {
            mode: punktfunk_core::config::Mode {
                width,
                height,
                refresh_hz: fps,
                // The page asks whole hertz.
                refresh_mhz: 0,
            },
            exclude_codecs: 0,
            // Set, it asks for HDR or SDR in place of a mode.
            hdr: None,
            // The page shows the mode it asks for; it renders at no scale above it.
            view: None,
            // Never `Kept`: that keeps the size of an earlier ask the host has yet to answer.
            display_mm: punktfunk_core::quic::DisplaySize::changed(ask.display_mm),
            monitor_mm: punktfunk_core::quic::DisplaySize::Kept,
        });
    });
}

pub fn host_caps() -> u8 {
    CLIENT.with(|c| c.borrow().host_caps)
}

pub fn host_caps2() -> u8 {
    CLIENT.with(|c| c.borrow().host_caps2)
}

/// `Welcome::host_caps`, for the page: `HOST_CAP_CURSOR` says whether the host forwards its
/// pointer instead of drawing it into the picture.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_host_caps() -> u32 {
    u32::from(host_caps())
}

/// Who draws the pointer from here on: the page (`1`, the host leaves it out of the picture) or
/// the host (`0`, pointer lock). A no-op on a host that did not grant the cursor channel.
#[unsafe(no_mangle)]
pub extern "C" fn pf_cursor_render(client_draws: u32) {
    CLIENT.with(|c| {
        let c = c.borrow();
        if c.phase == Phase::Live && c.host_caps & punktfunk_core::quic::HOST_CAP_CURSOR != 0 {
            send(&CursorRenderMode {
                client_draws: client_draws != 0,
            });
        }
    });
}

/// Share the clipboard with the host from here on, or stop. Files stay out: a page can't paste
/// them. A no-op on a host that did not grant the clipboard.
#[unsafe(no_mangle)]
pub extern "C" fn pf_clip_enable(on: u32) {
    if is_live() && host_caps() & punktfunk_core::quic::HOST_CAP_CLIPBOARD != 0 {
        send(&ClipControl {
            enabled: on != 0,
            flags: 0,
        });
    }
}

/// Offer the host what this device's clipboard holds, as the page's copy `seq`.
#[unsafe(no_mangle)]
pub extern "C" fn pf_clip_offer(seq: u32, mask: u32) {
    if is_live() {
        send(&crate::clipboard::offer_of(seq, mask));
    }
}

/// One `CursorState` datagram (0xD0). Only the serial and visibility are kept: the page's own
/// pointer is already where the user put it.
pub fn on_cursor_state(datagram: &[u8]) {
    if let Some(s) = punktfunk_core::quic::decode_cursor_state_datagram(datagram) {
        CLIENT.with(|c| {
            let mut c = c.borrow_mut();
            c.cursor_serial = s.serial;
            c.cursor_flags = 0x100 | u32::from(s.flags);
        });
    }
}

/// The last `CursorState`'s shape serial; see [`pf_cursor_flags`].
#[unsafe(no_mangle)]
pub extern "C" fn pf_cursor_serial() -> u32 {
    CLIENT.with(|c| c.borrow().cursor_serial)
}

/// The last `CursorState`'s flags, `0x100` set once one has arrived.
#[unsafe(no_mangle)]
pub extern "C" fn pf_cursor_flags() -> u32 {
    CLIENT.with(|c| c.borrow().cursor_flags)
}

thread_local! {
    static CLIENT: RefCell<Client> = RefCell::new(Client::new());
    /// What this browser decodes, and whether it can show HDR10, as the next `Hello` offers them.
    /// The page's to say, not one session's, so a reset leaves them.
    static CODECS: std::cell::Cell<u8> = const { std::cell::Cell::new(punktfunk_core::quic::CODEC_H264) };
    static HDR: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The codec the person picked, or `None` for the host's own order.
    static PREFERRED: std::cell::Cell<Option<Codec>> = const { std::cell::Cell::new(None) };
    /// The video comes outside this module, as the carrier's RTP track: no bitrate control here.
    static EXTERNAL_VIDEO: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The page asks for a profile's PIN or password, so `Hello` offers the unlock.
    static PROMPTS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// What opens the profile the next `Hello` names. That `Hello` announces it, the answer to
    /// the host's `AuthChallenge` sends it, and a reset wipes it.
    static UNLOCK: RefCell<Option<ProfileUnlock>> = const { RefCell::new(None) };
    /// Synthetic display size in millimetres for `Hello` and `Reconfigure`. Kept across redirects
    /// and redials until the page updates or clears it.
    static DISPLAY_MM: std::cell::Cell<Option<(u16, u16)>> = const { std::cell::Cell::new(None) };
}

/// The page prompts when the host closes with `profile-locked`. Without this the host tells
/// a locked profile's player to update instead.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_prompts(on: i32) {
    PROMPTS.with(|p| p.set(on != 0));
}

/// Hold `unlock` for the next `Hello`, wiping one still held.
pub(crate) fn hold_unlock(unlock: Option<ProfileUnlock>) {
    UNLOCK.with(|u| *u.borrow_mut() = unlock);
}

/// What the page's prompt holds, for the next `Hello`: a PIN's digits or an account password,
/// as typed. `stay` asks the host to keep this device signed in. `0` when the wire refuses
/// it, and then nothing is held. The copy made here wipes as it drops.
///
/// # Safety
/// `ptr` is null or points to `len` readable bytes for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_session_unlock(ptr: *const u8, len: u32, stay: i32) -> i32 {
    let unlock = (!ptr.is_null()).then(|| {
        // SAFETY: the caller guarantees `len` readable bytes at `ptr`.
        let typed = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
        Zeroizing::new(typed.to_vec())
    });
    let unlock = unlock.and_then(|secret| {
        ProfileUnlock::new(UNLOCK_PASSWORD, secret, stay != 0, ENROLL_NONE, Vec::new()).ok()
    });
    let held = unlock.is_some();
    hold_unlock(unlock);
    i32::from(held)
}

/// Set the picture's size in millimetres for the next `Hello` or `Reconfigure` (synthesized from
/// `devicePixelRatio` so the host scales its desktop to match). Passing `0` for either axis clears
/// it, leaving the host unscaled.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_display_mm(w_mm: u32, h_mm: u32) {
    let mm = (w_mm > 0 && h_mm > 0).then(|| {
        (
            u16::try_from(w_mm).unwrap_or(u16::MAX),
            u16::try_from(h_mm).unwrap_or(u16::MAX),
        )
    });
    DISPLAY_MM.with(|d| d.set(mm));
}

/// `Pending` frames the host sent since `Hello`. Non-zero: it admitted this device and holds
/// the dial, for an approval or while a profile's desktop starts.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_pending() -> u32 {
    CLIENT.with(|c| c.borrow().pending)
}

/// Send a clock probe stamped `t1_ms` on the page's clock, when a session is live: its echo's
/// round trip is the stream's under load ([`crate::clock`]).
#[unsafe(no_mangle)]
pub extern "C" fn pf_clock_probe(t1_ms: f64) {
    let live = CLIENT.with(|c| matches!(c.borrow().phase, Phase::Live));
    if live {
        send_frame(&crate::clock::probe(t1_ms));
    }
}

/// Whether the session's video comes as the carrier's RTP track rather than through this
/// module. Its rate is then the host bridge's to set: this module's bitrate control stays off, as
/// it would read the missing video as a clean link and climb. Said of a live stream, as a move
/// between carriers does, it drops that control or starts a fresh one.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_external_video(on: u32) {
    EXTERNAL_VIDEO.with(|e| e.set(on != 0));
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        if !matches!(c.phase, Phase::Live) {
            return;
        }
        if on != 0 {
            c.abr = None;
            c.loss_reporter = None;
        } else if c.host_decides {
            if c.loss_reporter.is_none() {
                let drops = u64::from(crate::transport::pf_rx_dropped());
                c.loss_reporter = Some(LossReporter::new(drops));
            }
        } else if let (None, Some(welcome)) = (c.abr.as_ref(), c.welcome) {
            let drops = u64::from(crate::transport::pf_rx_dropped());
            c.abr = Some(Box::new(Abr::new(&welcome, c.bitrate_kbps, drops)));
        }
    });
}

/// The codecs this browser decodes (`CODEC_*` bits), from the page's `isConfigSupported` probe
/// less those it failed to decode, whether it presents BT.2020 PQ, and the one codec bit to ask
/// for first (`0`: the host's order). An empty mask offers H.264: the host reads `0` as an old
/// HEVC-only client. A preference that is not one codec this browser decodes is dropped.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_codecs(mask: u32, hdr: u32, preferred: u32) {
    use punktfunk_core::quic::{CODEC_AV1, CODEC_H264, CODEC_HEVC};
    let offered = match mask as u8 & (CODEC_H264 | CODEC_HEVC | CODEC_AV1) {
        0 => CODEC_H264,
        m => m,
    };
    CODECS.with(|c| c.set(offered));
    HDR.with(|h| h.set(hdr != 0));
    PREFERRED.with(|p| {
        p.set(Codec::from_bit(
            u8::try_from(preferred).unwrap_or(0) & offered,
        ))
    });
}

unsafe extern "C" {
    /// Write control-stream bytes to the WebTransport stream.
    fn pf_wt_ctl_send(ptr: *const u8, len: u32);
    /// Write control-stream bytes on the connection a handover is opening.
    fn pf_ho_send(ptr: *const u8, len: u32);
    /// The host echoed the clock probe sent at `t1_ms` on the page's clock.
    fn pf_clock_echo(t1_ms: f64);
    /// Hand one access unit to the page for `VideoDecoder`. Borrowed for the call only — the
    /// page copies what it needs before returning, and no pixel comes back.
    fn pf_video_au(ptr: *const u8, len: u32, pts_us: f64, key: i32, flags: u32);
    /// The negotiated format, once `ServerHello` has been read.
    fn pf_video_config(codec: u32, width: u32, height: u32, depth: u32, hdr: u32, full_range: u32);
    /// The host said why it is closing: `said` is JSON for the page's `hostSaid`
    /// (`said_json`). UTF-8, borrowed for the call.
    fn pf_refused(code: u32, said: *const u8, len: u32);
    /// The session runs on another host of this box: dial `port` on the address dialed,
    /// pinning `cert_hash` (64 hex characters, borrowed for the call).
    fn pf_redirect(port: u32, cert_hash: *const u8, len: u32);
    /// The host's verdict on a launch that did not give the player their game, as JSON
    /// (`launch_notice`). UTF-8, borrowed for the call.
    fn pf_launch_notice(json: *const u8, len: u32);
    /// Something was copied on the host: its number, and the formats of it the page can place
    /// (`clipboard::mask_of`).
    fn pf_clip_offered(seq: u32, mask: u32);
    /// A host pointer bitmap: straight-alpha RGBA, `w * h * 4` bytes, borrowed for the call.
    fn pf_cursor_shape(
        serial: u32,
        w: u32,
        h: u32,
        hot_x: u32,
        hot_y: u32,
        rgba: *const u8,
        len: u32,
    );
}

/// Write one whole frame (`type ‖ len ‖ body`) to the control stream.
pub(crate) fn send_frame(frame: &[u8]) {
    // SAFETY: `pf_wt_ctl_send` copies `len` bytes out of `ptr` before returning; the buffer
    // outlives the call and nothing is written through the pointer.
    unsafe { pf_wt_ctl_send(frame.as_ptr(), frame.len() as u32) };
}

pub(crate) fn send<M: V2Message>(msg: &M) {
    send_frame(&msg.encode_v2());
}

/// Pull one whole frame out of the inbox, if there is one. `Err` for a frame over its type's
/// bound: the stream cannot be read past it.
fn take_frame(inbox: &mut Vec<u8>) -> Result<Option<(u64, Vec<u8>)>, PunktfunkError> {
    let Some((ty, body, used)) = split_frame(inbox, reg::max_body)? else {
        return Ok(None);
    };
    let body = body.to_vec();
    inbox.drain(..used);
    Ok(Some((ty, body)))
}

/// Open the session: offer a stream of `width` × `height` at `fps`, optionally launching a title.
///
/// Called once the page's control stream is up. The browser always speaks first — a stream it
/// opened does not reach the host until it writes on it — so `ClientHello` goes out here even
/// against a host that will demand a credential. Everything after arrives through [`pf_ctl_recv`].
///
/// `launch` is a library id (`OperatorGameEntry::id`) or null: the host resolves it to a command
/// on the real-display source and streams the desktop otherwise. `name` is this device's name.
/// `profile` is the id of the profile to play as, or null for the one the host picks.
/// `take_over` non-zero takes that profile's seat from whoever streams it.
///
/// # Safety
/// `launch`, `name` and `profile` are each null or point to their length in readable UTF-8
/// bytes, valid for the call.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn pf_session_hello(
    width: u32,
    height: u32,
    fps: u32,
    bitrate_kbps: u32,
    launch: *const u8,
    launch_len: u32,
    name: *const u8,
    name_len: u32,
    profile: *const u8,
    profile_len: u32,
    take_over: i32,
) -> i32 {
    // SAFETY: the caller guarantees `launch_len` readable bytes at `launch` for this call.
    let launch = unsafe { utf8_arg(launch, launch_len) };
    // SAFETY: as above, `name_len` bytes at `name`.
    let name = unsafe { utf8_arg(name, name_len) };
    // SAFETY: as above, `profile_len` bytes at `profile`.
    let profile = unsafe { utf8_arg(profile, profile_len) };
    let unlock = UNLOCK.with(|u| u.borrow().is_some());
    // `PROFILES`: this page follows a `Redirect` to the seat a door sends it to.
    // `HOST_LOAD`: the overlay shows the host's CPU and GPU load.
    // `FRAME_REPORT` + `HOST_DECIDES`: let the host drive Automatic ABR without a shared clock
    // (omitted when video rides an external WebRTC RTP track, whose bridge drives the rate).
    let mut features = FeatureSet::default()
        .with(reg::FEATURE_PROFILES)
        .with(reg::FEATURE_HOST_LOAD);
    if !EXTERNAL_VIDEO.with(std::cell::Cell::get) {
        features = features
            .with(reg::FEATURE_FRAME_REPORT)
            .with(reg::FEATURE_HOST_DECIDES);
    }
    if unlock || PROMPTS.with(std::cell::Cell::get) {
        features = features.with(reg::FEATURE_PROFILE_UNLOCK);
    }
    // Announced here, sent by `pf_cred_signed`.
    if unlock {
        features = features.with(reg::FEATURE_UNLOCK_FOLLOWS);
    }
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        let hello = Hello {
            mode: Mode {
                width,
                height,
                refresh_hz: fps,
                refresh_mhz: 0,
            },
            compositor: CompositorPref::Auto,
            gamepad: GamepadPref::Auto,
            bitrate_kbps,
            // What a request for access shows in the host's console, before any pairing names it.
            name: Some(name.unwrap_or_else(|| "Browser".to_string())),
            launch,
            // `STREAMED_AU` is deliberately absent: slice-progressive delivery hands over pieces
            // of an access unit, and `VideoDecoder` wants whole ones.
            // `HOST_TIMING`: the host's own share of each frame, which the overlay reports.
            video_caps: punktfunk_core::quic::VIDEO_CAP_PROBE_SEQ
                | punktfunk_core::quic::VIDEO_CAP_HOST_TIMING
                | if HDR.with(std::cell::Cell::get) {
                    punktfunk_core::quic::VIDEO_CAP_10BIT | punktfunk_core::quic::VIDEO_CAP_HDR
                } else {
                    0
                },
            audio_channels: crate::audio::requested_channels(),
            // What `VideoDecoder` said it takes; H.264 always.
            video_codecs: CODECS.with(std::cell::Cell::get),
            // A hint: the host honours it when both sides have that codec.
            preferred_codec: PREFERRED
                .with(std::cell::Cell::get)
                .map_or(CodecPreference::None, CodecPreference::Known),
            display_hdr: None,
            // The page wears the host's pointer as its own cursor, so the host leaves it out of
            // the picture until pointer lock hands drawing back (`pf_cursor_render`).
            // `AUDIO_RED`: `audio::on_datagram` rebuilds a lost frame from the copy in the next.
            client_caps: punktfunk_core::quic::CLIENT_CAP_CURSOR
                | punktfunk_core::quic::CLIENT_CAP_AUDIO_RED,
            max_shard_payload: punktfunk_core::config::max_shard_payload() as u16,
            audio_rate_hz: 0,
            audio_bits: 0,
            audio_layout: punktfunk_core::audio::AudioLayout::Legacy.wire(),
            // The video plane letterboxes a frame whose shape differs from the window.
            video_fit: punktfunk_core::video_fit::VideoFit::Fit.wire(),
            // Opus only: a browser has no AC-3 passthrough to a receiver.
            audio_bitstreams: 0,
        };
        let display_mm = DISPLAY_MM.with(std::cell::Cell::get);
        // No media suites: WebTransport already encrypts, so the media arrives unsealed.
        send(&ClientHello {
            hello,
            client_label: None,
            // Acks name why a rate fell short, which the driver learns host caps from.
            abr_features: punktfunk_core::quic::EXT_ABR_ACK_REASON,
            preset: None,
            link: LinkFacts::default(),
            probe_only: false,
            pyrowave_bpp_x100: 0,
            slices: 0,
            resume: None,
            suites: Vec::new(),
            features,
            profile,
            access_only: false,
            // One canvas, one screen.
            screens: Vec::new(),
            view: None,
            // No presets here, so no host screen to wish for: the device's pick decides.
            screen_wish: None,
            display_mm,
            monitor_mm: None,
            platform: None,
            // A browser has no client certificate; it moves its key over the token exchange.
            rollover: None,
            vr: None,
            // Firefox and Safari coarsen clocks to 1 ms; stating 1000 µs bounds the error so
            // clean frame reports can still prove link capacity and let the host raise the rate.
            stamp_error_us: Some(1000),
            take_over: take_over != 0,
        });
        c.display_mm = display_mm;
        c.pending = 0;
        c.fps = fps;
        c.bitrate_kbps = bitrate_kbps;
        c.phase = Phase::Offered;
        1
    })
}

/// An optional UTF-8 argument from the page: `None` when absent, empty or not UTF-8.
///
/// # Safety
/// `ptr` must point to `len` readable bytes for this call, or be null.
unsafe fn utf8_arg(ptr: *const u8, len: u32) -> Option<String> {
    if ptr.is_null() || len == 0 {
        return None;
    }
    // SAFETY: the caller guarantees `len` readable bytes at `ptr`.
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
    std::str::from_utf8(bytes).ok().map(str::to_string)
}

/// The page has signed what the credential waited on. A pairing's signature sends its
/// `PairRequest`. A session's sends the credential, and behind it the unlock the hello
/// announced; the host answers with `ServerHello`.
///
/// The unlock goes here, not behind the hello: the host reads this response with a reader that
/// drops any unlock in front of it, and opens a locked profile only for a device it knows.
///
/// # Safety
/// `sig` must point to `len` readable bytes: WebCrypto's signature, raw `r || s` for ECDSA.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_cred_signed(sig: *const u8, len: u32) -> i32 {
    if sig.is_null() {
        return 0;
    }
    // SAFETY: the caller guarantees `len` readable bytes, read here and not held.
    let raw = unsafe { std::slice::from_raw_parts(sig, len as usize) };
    if let Some(request) = credential::pair_request(raw) {
        send_frame(&request);
        return 1;
    }
    let Some(response) = credential::auth_response(raw) else {
        return 0;
    };
    // A handover's challenge: the answer goes on its connection, and no unlock follows it.
    if MOVE.with(|m| m.borrow().is_some()) {
        ho_send(&response);
        return 1;
    }
    send_frame(&response);
    // The frame wipes as it drops.
    if let Some(unlock) = UNLOCK.with(|u| u.borrow_mut().take()) {
        send_frame(&unlock.encode());
    }
    1
}

/// Begin pairing with the PIN the host is showing. The request goes once the page has signed it
/// ([`pf_cred_signed`]). Ends this connection either way — the host closes after the ceremony,
/// and the page reconnects to stream.
///
/// # Safety
/// Both pointers must reference their stated number of readable UTF-8 bytes for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_pair_begin(
    pin: *const u8,
    pin_len: u32,
    name: *const u8,
    name_len: u32,
) -> i32 {
    if pin.is_null() || name.is_null() {
        return 0;
    }
    // SAFETY: the caller guarantees both ranges; both are copied into owned `String`s here.
    let (pin, name) = unsafe {
        (
            String::from_utf8_lossy(std::slice::from_raw_parts(pin, pin_len as usize)).into_owned(),
            String::from_utf8_lossy(std::slice::from_raw_parts(name, name_len as usize))
                .into_owned(),
        )
    };
    i32::from(credential::pair_begin(&pin, &name))
}

/// Control-stream bytes from the browser. Copied in, then parsed as frames complete.
///
/// # Safety
/// `ptr` must point to `len` readable bytes for the duration of the call. The page passes a view
/// into wasm memory it just filled.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_ctl_recv(ptr: *const u8, len: u32) {
    if ptr.is_null() || len == 0 {
        return;
    }
    // SAFETY: the caller guarantees `len` readable bytes at `ptr`; the slice is copied out and
    // not held.
    take_control(unsafe { std::slice::from_raw_parts(ptr, len as usize) });
}

/// Control-stream bytes, parsed as frames complete.
fn take_control(bytes: &[u8]) {
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        c.inbox.extend_from_slice(bytes);
        loop {
            match take_frame(&mut c.inbox) {
                Ok(Some((ty, body))) => on_frame(&mut c, ty, &body),
                Ok(None) => break,
                Err(e) => {
                    println!("punktfunk-web: control stream unreadable: {e:?}");
                    c.inbox.clear();
                    c.phase = Phase::Failed;
                    break;
                }
            }
        }
    });
}

thread_local! {
    /// A handover's new control stream, until the host has answered it.
    static MOVE: RefCell<Option<crate::handover::Asking>> = const { RefCell::new(None) };
    /// The session's control bytes that followed the host's `HandoverAck`, for
    /// [`pf_handover_adopt`].
    static AFTER_ACK: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn ho_send(frame: &[u8]) {
    // SAFETY: `pf_ho_send` copies `len` bytes out of `ptr` before returning.
    unsafe { pf_ho_send(frame.as_ptr(), frame.len() as u32) };
}

/// The handover's connection has its control stream open: ask the host to move the running
/// session there. `0` when no session runs.
#[unsafe(no_mangle)]
pub extern "C" fn pf_handover_begin() -> i32 {
    let id = CLIENT.with(|c| {
        let c = c.borrow();
        c.session_id.filter(|_| c.phase == Phase::Live)
    });
    let Some(id) = id else {
        return 0;
    };
    MOVE.with(|m| *m.borrow_mut() = Some(crate::handover::Asking::default()));
    AFTER_ACK.with(|a| a.borrow_mut().clear());
    ho_send(&crate::handover::ask(id));
    1
}

/// Control-stream bytes from the handover's connection, before the host answered. `1` once the
/// session moved, `-1` when it did not, `0` while the answer is still to come.
///
/// # Safety
/// As [`pf_ctl_recv`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_handover_recv(ptr: *const u8, len: u32) -> i32 {
    if ptr.is_null() || len == 0 {
        return 0;
    }
    // SAFETY: the caller guarantees `len` readable bytes at `ptr`; nothing is held past the call.
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
    let heard = MOVE.with(|m| m.borrow_mut().as_mut().map(|a| a.hear(bytes)));
    for h in heard.unwrap_or_default() {
        match h {
            crate::handover::Heard::Challenge(nonce) => credential::on_challenge(&nonce),
            crate::handover::Heard::Moved(rest) => {
                MOVE.with(|m| m.borrow_mut().take());
                AFTER_ACK.with(|a| *a.borrow_mut() = rest);
                return 1;
            }
            crate::handover::Heard::Refused => {
                pf_handover_cancel();
                return -1;
            }
        }
    }
    0
}

/// The old connection's control stream has ended: the session reads on from the new one. Any
/// frame the old one left torn is dropped.
#[unsafe(no_mangle)]
pub extern "C" fn pf_handover_adopt() {
    CLIENT.with(|c| c.borrow_mut().inbox.clear());
    let rest = AFTER_ACK.with(|a| std::mem::take(&mut *a.borrow_mut()));
    if !rest.is_empty() {
        take_control(&rest);
    }
}

/// No handover: forget what one began, a signature it asked for included.
#[unsafe(no_mangle)]
pub extern "C" fn pf_handover_cancel() {
    let asked = MOVE.with(|m| m.borrow_mut().take()).is_some();
    AFTER_ACK.with(|a| a.borrow_mut().clear());
    if asked {
        credential::forget_challenge();
    }
}

/// The whole of a stream the host opened: one frame saying why it is about to close.
///
/// # Safety
/// As [`pf_ctl_recv`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_uni_recv(ptr: *const u8, len: u32) {
    if ptr.is_null() || len == 0 {
        return;
    }
    // SAFETY: the caller guarantees `len` readable bytes at `ptr`; nothing is held past the call.
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
    if let Ok(Some((ty, body, _))) = split_frame(bytes, reg::max_body) {
        CLIENT.with(|c| on_frame(&mut c.borrow_mut(), ty, body));
    }
}

/// One frame from the host. A type with no arm here is skipped: `vocabulary::NOT_READ` gives
/// the reason for each one a host may send.
fn on_frame(c: &mut Client, ty: u64, body: &[u8]) {
    match ty {
        // The host resizes the stream's datagrams; a grow waits for this ack.
        crate::shard::CHANGED => {
            if let Some(ack) = crate::shard::ack(body) {
                send_frame(&ack);
            }
        }
        crate::clock::ECHO => {
            if let Some(t1) = crate::clock::echoed(body) {
                // SAFETY: a plain number to a JavaScript function that returns before this does.
                unsafe { pf_clock_echo(t1) };
            }
        }
        // `CODECS` is what this dial's `Hello` offered.
        ServerHello::TYPE if c.phase == Phase::Offered => {
            match crate::answer::take(body, CODECS.with(std::cell::Cell::get)) {
                Ok(server) => on_server_hello(c, server),
                Err(e) => {
                    println!("punktfunk-web: server hello rejected: {e}");
                    c.phase = Phase::Failed;
                }
            }
        }
        // A door's answer for a profile that plays on a seat: the page dials the seat's browser
        // plane and says `Hello` again there. One without a hash names no plane a browser can
        // pin, so it ends the connect.
        Redirect::TYPE if c.phase == Phase::Offered => match Redirect::from_body(body) {
            Ok(to) if !to.cert_hash.is_empty() => {
                c.phase = Phase::Idle;
                // SAFETY: the string is borrowed for a call into JavaScript that copies it.
                unsafe {
                    pf_redirect(
                        u32::from(to.port),
                        to.cert_hash.as_ptr(),
                        to.cert_hash.len() as u32,
                    )
                };
            }
            Ok(_) | Err(_) => {
                println!("punktfunk-web: a redirect this page can't follow");
                c.phase = Phase::Failed;
            }
        },
        AuthChallenge::TYPE => {
            if let Ok(ch) = AuthChallenge::from_body(body) {
                // The page signs and calls back into `pf_cred_signed`; nothing to send here.
                credential::on_challenge(&ch.nonce);
            }
        }
        PairChallenge::TYPE => {
            if let Ok(ch) = PairChallenge::from_body(body) {
                match credential::on_pair_challenge(&ch) {
                    Some(proof) => send_frame(&proof),
                    None => println!("punktfunk-web: pairing rejected (wrong PIN, or a MITM)"),
                }
            }
        }
        PairResult::TYPE => {
            if let Ok(r) = PairResult::from_body(body) {
                credential::on_pair_result(&r);
            }
        }
        Reconfigured::TYPE => {
            // The host switched (or refused) the mode. On accept, re-point the page's decoder at
            // the new size; the next IDR carries matching parameter sets. On refusal the active
            // mode is unchanged, so there is nothing to do.
            if let Ok(r) = Reconfigured::from_body(body) {
                let asked = c.asked.take();
                if r.accepted {
                    c.width = r.mode.width;
                    c.height = r.mode.height;
                    c.asks.set_refresh(r.mode.refresh_hz);
                    if let Some(ask) = asked {
                        c.display_mm = ask.display_mm;
                    }
                    if let Some(abr) = c.abr.as_mut() {
                        abr.on_mode(r.mode);
                    }
                    // SAFETY: plain integers to a JavaScript function that returns before this does.
                    unsafe { video_config(c) };
                }
            }
        }
        BitrateChanged::TYPE => {
            if let Ok(changed) = BitrateChanged::from_body(body) {
                c.host_bitrate_kbps = changed.bitrate_kbps;
            }
            if let Some(abr) = c.abr.as_mut() {
                abr.on_ack(body);
            }
        }
        RateLine::TYPE => {
            if let Ok(line) = RateLine::from_body(body) {
                c.host_bitrate_kbps = line.bitrate_kbps;
                c.rate_line = Some(line);
            }
        }
        // The host rebuilt capture and encoder: the bitrate window in flight is not the link's.
        PipelineGap::TYPE => {
            if let Ok(gap) = PipelineGap::from_body(body) {
                if let Some(abr) = c.abr.as_mut() {
                    abr.on_pipeline_gap(gap.gap_ms);
                } else if let Some(loss) = c.loss_reporter.as_mut() {
                    loss.on_pipeline_gap(gap.gap_ms);
                }
            }
        }
        AccessUpdate::TYPE => {
            if let Ok(u) = AccessUpdate::from_body(body) {
                c.grants = u.grants;
                c.access_secs = u.remaining_secs;
                c.access_seq = c.access_seq.wrapping_add(1);
            }
        }
        Refused::TYPE => {
            if let Ok(r) = Refused::from_body(body) {
                let said = said_json(&r.reason, &r.reason_id, &r.reason_params);
                // SAFETY: the string is borrowed for a call into JavaScript that copies it.
                unsafe { pf_refused(r.code, said.as_ptr(), said.len() as u32) };
            }
        }
        HostLoad::TYPE => {
            if let Ok(load) = HostLoad::from_body(body) {
                c.hud.set_host_load(load);
            }
        }
        CursorShape::TYPE => {
            if let Ok(shape) = CursorShape::from_body(body) {
                // SAFETY: the bitmap is borrowed for a call into JavaScript that copies it.
                unsafe {
                    pf_cursor_shape(
                        shape.serial,
                        u32::from(shape.w),
                        u32::from(shape.h),
                        u32::from(shape.hot_x),
                        u32::from(shape.hot_y),
                        shape.rgba.as_ptr(),
                        shape.rgba.len() as u32,
                    )
                };
            }
        }
        LaunchOutcome::TYPE => {
            if let Some(said) = LaunchOutcome::from_body(body)
                .ok()
                .as_ref()
                .and_then(launch_notice)
            {
                // SAFETY: the string is borrowed for a call into JavaScript that copies it.
                unsafe { pf_launch_notice(said.as_ptr(), said.len() as u32) };
            }
        }
        ClipOffer::TYPE => {
            if let Ok(offer) = ClipOffer::from_body(body) {
                // SAFETY: plain integers to a JavaScript function that returns before this does.
                unsafe { pf_clip_offered(offer.seq, crate::clipboard::mask_of(&offer)) };
            }
        }
        // `Pending` repeats while the host decides or a profile's desktop starts; the page
        // shows its own wait.
        reg::MSG_PENDING => c.pending = c.pending.wrapping_add(1),
        _ => {}
    }
}

/// The verdict as JSON for the page (`said_json`). `None` when the player got their game.
fn launch_notice(outcome: &LaunchOutcome) -> Option<String> {
    if !outcome.kind.needs_telling()
        || (outcome.message.is_empty() && outcome.message_id.is_empty())
    {
        return None;
    }
    Some(said_json(
        &outcome.message,
        &outcome.message_id,
        &outcome.message_params,
    ))
}

/// What the host said, as JSON for the page, which words it: its `english`, and when it named a
/// message its `id` and the values that fill it. Always a string: a refusal with no words still
/// carries its code to the page.
fn said_json(english: &str, id: &str, params: &[(String, String)]) -> String {
    let params: serde_json::Map<String, serde_json::Value> = params
        .iter()
        .map(|(name, value)| (name.clone(), value.clone().into()))
        .collect();
    serde_json::json!({ "english": english, "id": id, "params": params }).to_string()
}

/// The host accepted: build the session the `ServerHello` describes and say we are ready.
fn on_server_hello(c: &mut Client, server: ServerHello) {
    let welcome = server.welcome;
    let cfg = welcome.session_config(Role::Client);
    crate::audio::reset();
    c.codec = Some(welcome.codec);
    c.width = welcome.mode.width;
    c.height = welcome.mode.height;
    c.host_caps = welcome.host_caps;
    c.host_caps2 = welcome.host_caps2;
    c.depth = welcome.bit_depth;
    c.hdr = welcome.color.is_hdr();
    c.full_range = welcome.color.full_range != 0;
    c.audio_channels = welcome.audio_channels;
    crate::audio::negotiated(welcome.audio_channels, welcome.audio_layout);
    c.grants = welcome.grants;
    c.access_secs = welcome.expires_in_secs;
    c.access_seq = c.access_seq.wrapping_add(1);
    c.freeze = Freeze::default();
    c.next_index = None;
    c.pending_rfi = None;
    c.asks = FeedbackOut::default();
    c.asks.set_refresh(welcome.mode.refresh_hz);
    c.session_id = Some(server.session_id);
    // The media arrives unsealed: WebTransport already encrypts it.
    let media = MediaV2 {
        clock_origin_ns: server.clock_origin_ns,
        keys: None,
        clock: None,
        clear_placement: false,
    };
    match Session::new(cfg, media, Box::new(WebTransportDatagrams)) {
        Ok(mut session) => {
            let wants_report = server.features.has(reg::FEATURE_FRAME_REPORT);
            let host_decides = server.features.host_decides();
            session.set_note_arrivals(wants_report);
            session.set_measure_train(host_decides);
            c.session = Some(Box::new(session));
            let drops = u64::from(crate::transport::pf_rx_dropped());
            c.host_decides = host_decides;
            c.host_bitrate_kbps = welcome.bitrate_kbps;
            c.rate_line = None;
            c.frame_report = wants_report.then(FrameReport::default);
            c.pts_index = PtsIndex::default();
            let external_video = EXTERNAL_VIDEO.with(std::cell::Cell::get);
            c.abr = (!c.host_decides && !external_video)
                .then(|| Box::new(Abr::new(&welcome, c.bitrate_kbps, drops)));
            c.loss_reporter = (c.host_decides && !external_video).then(|| LossReporter::new(drops));
            c.welcome = Some(welcome);
            c.phase = Phase::Live;
            send(&Ready {});
            // SAFETY: plain integers to a JavaScript function that returns before this does.
            unsafe { video_config(c) };
            println!(
                "punktfunk-web: session live, codec {} at {}x{}",
                welcome.codec.as_str(),
                c.width,
                c.height
            );
        }
        Err(e) => {
            println!("punktfunk-web: session refused: {e:?}");
            c.phase = Phase::Failed;
        }
    }
}

/// Drain the ring, FEC-check and reassemble it, and hand each finished access unit to the page;
/// the media arrives unsealed, so nothing is decrypted here. Send the host the recovery asks and
/// the bitrate driver's report windows, and play whatever rumble is due. Returns how many units
/// were delivered. Called as datagrams land, once per burst, and once per `requestAnimationFrame`.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_pump() -> u32 {
    crate::rumble::pump();
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        if c.phase != Phase::Live {
            return 0;
        }
        let Client {
            session,
            hud,
            receipts,
            codec,
            frames,
            freeze,
            next_index,
            pending_rfi,
            last_ask,
            asks,
            abr,
            loss_reporter,
            frame_report,
            pts_index,
            ..
        } = &mut *c;
        let (Some(codec), Some(session)) = (*codec, session.as_mut()) else {
            return 0;
        };
        let drain_arrivals = |session: &mut Session, report: &mut Option<FrameReport>| {
            let Some(report) = report.as_mut() else {
                return;
            };
            let now = Instant::now();
            for arrival in session.take_arrivals() {
                if let Some(dg) = report.note(Entry::Frame(arrival), now) {
                    send_frame_report(&dg);
                }
            }
            if let Some(train) = session.take_train() {
                if let Some(dg) = report.note(Entry::Train(train), now) {
                    send_frame_report(&dg);
                }
            }
        };
        let mut delivered = 0;
        // `poll_frame` returns an error when the ring is empty, which is the non-blocking
        // contract rather than a failure — stop draining and come back next frame.
        while let Ok(frame) = session.poll_frame() {
            // Report frame arrivals right after each `poll_frame()`, before hand-in, matching
            // the native pump's order.
            drain_arrivals(session, frame_report);
            if frame.data.is_empty() {
                break;
            }
            // Probe filler measures the link and is never a picture.
            if frame.flags & u32::from(FLAG_PROBE) != 0 {
                continue;
            }
            // Frames are numbered consecutively: a jump is a lost frame, and everything after it
            // predicts from a picture the decoder never got. Hold at once (the decoder still takes
            // every frame, so a wave can heal it) and ask for the range.
            match recovery::on_index(next_index, pending_rfi, frame.frame_index) {
                Step::Deliver => {}
                Step::Gap(gap) => {
                    freeze.step(false, |g| {
                        g.arm_expecting_drops(Instant::now(), u64::from(gap))
                    });
                }
                Step::Straggler => continue,
            }
            asks.on_frame(frame.frame_index, frame.flags);
            if let Some(abr) = abr.as_mut() {
                abr.on_au(frame.flags);
            }
            hud.note_received(frame.pts_ns, frame.received_ns, frame.data.len(), true);
            if receipts.len() >= RECEIPTS {
                receipts.pop_front();
            }
            receipts.push_back((frame.pts_ns / 1000, frame.received_ns));
            let key = i32::from(crate::keyframe::is_keyframe(&frame.data, codec));
            if let Some(report) = frame_report.as_mut() {
                pts_index.insert(frame.pts_ns, frame.frame_index);
                let handed = Entry::HandedToDecoder(FrameTime {
                    index: frame.frame_index,
                    at_us: Some(punktfunk_core::client::now_us()),
                });
                if let Some(dg) = report.note(handed, Instant::now()) {
                    send_frame_report(&dg);
                }
            }
            // SAFETY: the page reads `len` bytes at `ptr` and returns before this does; `frame`
            // owns the buffer for the whole call. R3: what crosses is the encoded access unit,
            // never a decoded pixel. Whole µs, as WebCodecs keeps a timestamp and the page looks
            // each frame's flags up by it.
            unsafe {
                pf_video_au(
                    frame.data.as_ptr(),
                    frame.data.len() as u32,
                    (frame.pts_ns / 1000) as f64,
                    key,
                    frame.flags,
                )
            };
            delivered += 1;
            if delivered >= 240 {
                break; // a burst this large means the page is behind; let it draw.
            }
        }
        *frames += u64::from(delivered);
        drain_arrivals(session, frame_report);
        let now = Instant::now();
        if let Some(report) = frame_report.as_mut() {
            if let Some(dg) = report.overdue(now) {
                send_frame_report(&dg);
            }
        }
        // A drop the reassembler booked past the gap's credit is a fresh loss, and a hold with
        // no re-anchor for 500 ms re-asks: both want an IDR. Otherwise the lost range goes out
        // as RFI, which a capable host answers with a clean P or a wave instead of an IDR.
        let dropped = session.stats().frames_dropped;
        let want_keyframe = freeze.step(false, |g| g.poll(dropped, now));
        let ask = recovery::pump_asks(want_keyframe, pending_rfi, last_ask, asks, now, |fb| {
            send_feedback(fb);
        });
        // A range too wide for RFI asks for a keyframe too, and that one is a loss's.
        if let (Some(Ask::Keyframe), Some(abr)) = (ask, abr.as_mut()) {
            abr.on_keyframe_ask(want_keyframe && freeze.starved());
        }
        if let Some(abr) = abr.as_mut() {
            let drops = u64::from(crate::transport::pf_rx_dropped());
            // Live is the control stream's lifetime: its close resets the session.
            abr.tick(
                session,
                drops,
                asks,
                |kbps| {
                    // `0` leaves the frame rate to the host's own thin-link rule.
                    send(&SetBitrate {
                        bitrate_kbps: kbps,
                        frame_divisor: 0,
                        // The bitrate driver's ask, not the player's pick.
                        by_user: None,
                    });
                    true
                },
                |fb| {
                    send_feedback(fb);
                },
            );
        } else if let Some(loss) = loss_reporter.as_mut() {
            let drops = u64::from(crate::transport::pf_rx_dropped());
            loss.tick(session, drops, asks, |fb| {
                send_feedback(fb);
            });
        }
        delivered
    })
}

/// A frame left the decoder: may the page show it? `flags` are the wire flags of the access unit
/// it came from and `key` whether that was an IDR. `1` present, `0` keep the last picture: after
/// a loss only an IDR, an honoured recovery anchor or an intra-refresh wave lifts the hold.
#[unsafe(no_mangle)]
pub extern "C" fn pf_gate_decoded(flags: u32, key: i32) -> i32 {
    CLIENT.with(|c| {
        let verdict = c
            .borrow_mut()
            .freeze
            .step(false, |g| g.on_decoded(flags, key != 0, Instant::now()));
        i32::from(verdict == GateVerdict::Present)
    })
}

/// The decoder refused an access unit or failed. Three in a row hold the picture and ask for an
/// IDR, the same streak the native clients count. The bitrate driver hears the ask as a starved
/// decoder's unless a loss already holds the picture.
#[unsafe(no_mangle)]
pub extern "C" fn pf_gate_no_output() {
    CLIENT.with(|c| {
        let c = &mut *c.borrow_mut();
        let now = Instant::now();
        if c.freeze.step(true, |g| g.on_no_output(now)) && c.phase == Phase::Live {
            c.last_ask = Some(now);
            send_feedback(&c.asks.ask(None, true, now));
            if let Some(abr) = c.abr.as_mut() {
                abr.on_keyframe_ask(c.freeze.starved());
            }
        }
    });
}

/// The page rebuilt its decoder, which can resume only on an IDR: hold, and ask for one now.
/// The bitrate driver hears the ask as a starved decoder's unless a loss already holds the
/// picture.
#[unsafe(no_mangle)]
pub extern "C" fn pf_request_keyframe() {
    CLIENT.with(|c| {
        let c = &mut *c.borrow_mut();
        let now = Instant::now();
        c.freeze.step(true, |g| g.arm(now));
        c.pending_rfi = None;
        if c.phase == Phase::Live {
            c.last_ask = Some(now);
            send_feedback(&c.asks.ask(None, true, now));
            if let Some(abr) = c.abr.as_mut() {
                abr.on_keyframe_ask(c.freeze.starved());
            }
        }
    });
}

/// Unix ms from the page's `Date.now()`, the clock `SystemTime` reads here, as ns.
fn ms_to_ns(ms: f64) -> u64 {
    if ms.is_finite() && ms > 0.0 {
        (ms * 1e6) as u64
    } else {
        0
    }
}

/// The page's decoder produced the frame stamped `pts_us` at `decoded_ms`.
#[unsafe(no_mangle)]
pub extern "C" fn pf_hud_decoded(pts_us: f64, decoded_ms: f64) {
    let key = pts_us as u64;
    let decoded_ns = ms_to_ns(decoded_ms);
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        c.hud.note_decoded(key * 1000, decoded_ns);
        if let Some(&(_, received_ns)) = c.receipts.iter().rev().find(|(p, _)| *p == key) {
            let us = decoded_ns.saturating_sub(received_ns) / 1000;
            c.hud.note_decode_us(us, false);
            if let Some(abr) = c.abr.as_mut() {
                abr.on_decode_us(us);
            }
        }
        if let Some(index) = c.pts_index.take(key * 1_000) {
            if let Some(report) = c.frame_report.as_mut() {
                if let Some(at_us) = punktfunk_core::client::picture_out_us(decoded_ns) {
                    if let Some(dg) = report.note(
                        Entry::PictureOut(FrameTime {
                            index,
                            at_us: Some(at_us),
                        }),
                        Instant::now(),
                    ) {
                        send_frame_report(&dg);
                    }
                }
            }
        }
    });
}

/// How the page's decoder runs, once it has produced a frame: `0` unknown, `1` hardware,
/// `2` software.
#[unsafe(no_mangle)]
pub extern "C" fn pf_video_decoder(accel: u32) {
    CLIENT.with(|c| c.borrow_mut().decoder_accel = accel);
}

/// The page drew the frame stamped `pts_us`: decoded at `decoded_ms`, drawn at `presented_ms`.
#[unsafe(no_mangle)]
pub extern "C" fn pf_hud_presented(pts_us: f64, decoded_ms: f64, presented_ms: f64) {
    CLIENT.with(|c| {
        let key = pts_us as u64;
        c.borrow()
            .hud
            .note_displayed(key * 1000, ms_to_ns(decoded_ms), 0, ms_to_ns(presented_ms));
    });
}

/// The charge of the device the page runs on, 0 to 100, and whether it is on external power.
/// Below 0: it has no battery, or the browser does not say. A new session starts without one.
#[unsafe(no_mangle)]
pub extern "C" fn pf_hud_battery(percent: i32, charging: u32) {
    let battery = u8::try_from(percent).ok().map(|percent| hud::Battery {
        percent: percent.min(100),
        charging: charging != 0,
    });
    CLIENT.with(|c| c.borrow().hud.set_battery(battery));
}

/// Close the overlay window. `skipped`: frames the page decoded and replaced before drawing.
#[unsafe(no_mangle)]
pub extern "C" fn pf_hud_drain(skipped: u32) {
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        c.hud.note_skipped(skipped, 0);
        let mut counters = c.session.as_ref().map_or_else(hud::Counters::default, |s| {
            let st = s.stats();
            hud::Counters {
                frames_dropped: st.frames_dropped,
                fec_recovered: st.fec_recovered_shards,
                ..hud::Counters::default()
            }
        });
        if let Some(abr) = &c.abr {
            (counters.target_kbps, counters.rate_cut) = (abr.target_kbps, abr.rate_cut);
        } else if c.host_bitrate_kbps > 0 {
            counters.target_kbps = c.host_bitrate_kbps;
        }
        let mut snap = c.hud.drain(&counters);
        snap.auto_rate = c.bitrate_kbps == 0;
        snap.rate_line = c.rate_line;
        (snap.width, snap.height, snap.refresh_hz) = (c.width, c.height, c.fps);
        snap.codec = c.codec.map_or("", Codec::label).into();
        snap.decoder = match c.decoder_accel {
            1 => "WebCodecs, hardware",
            2 => "WebCodecs, software",
            _ => "WebCodecs",
        }
        .into();
        let rtt = crate::transport::rtt_us();
        snap.rtt_us = (rtt > 0).then_some(rtt);
        hud::quality(&snap, &mut c.quality);
        c.snap = Some(snap);
        c.minute = c.hud.history();
    });
}

/// Close the overlay window of a stream whose video and audio ride RTP tracks, from the
/// browser's receive stats over the last second: frames received, bytes, decoded and skipped,
/// packets lost, the mean decode time, and the audio buffer. Nothing reaches this module's own
/// counters on that path. `hardware` is `1` for a power-efficient decoder, `2` for one that is
/// not, `0` when the browser does not say.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn pf_hud_rtp(
    width: u32,
    height: u32,
    frames: u32,
    bytes: f64,
    decoded: u32,
    skipped: u32,
    lost: u32,
    decode_us: u32,
    audio_buffer_ms: u32,
    hardware: u32,
) {
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        let counters = hud::Counters {
            audio_buffer_ms,
            ..hud::Counters::default()
        };
        let mut snap = c.hud.drain(&counters);
        snap.window_ms = 1000;
        snap.auto_rate = true;
        (snap.width, snap.height, snap.refresh_hz) = (width, height, c.fps);
        snap.picture = Some((width, height));
        snap.codec = c.codec.map_or("", Codec::label).into();
        snap.decoder = match hardware {
            1 => "WebRTC, hardware",
            2 => "WebRTC, software",
            _ => "WebRTC",
        }
        .into();
        snap.received = frames;
        snap.bytes = bytes as u64;
        snap.decoded = Some(decoded);
        snap.skipped = Some(skipped);
        snap.lost = lost;
        if decoded > 0 {
            snap.decode = hud::Summary {
                n: decoded,
                mean_us: decode_us,
                min_us: decode_us,
                max_us: decode_us,
                p50_us: decode_us,
                p95_us: decode_us,
                p99_us: decode_us,
            };
        }
        let rtt = crate::transport::rtt_us();
        snap.rtt_us = (rtt > 0).then_some(rtt);
        hud::quality(&snap, &mut c.quality);
        c.snap = Some(snap);
    });
}

/// The connection dot, `0` starting to `3` poor ([`hud::Quality::index`]), as of the last
/// [`pf_hud_drain`].
#[unsafe(no_mangle)]
pub extern "C" fn pf_hud_quality() -> u32 {
    CLIENT.with(|c| c.borrow().quality.shown().index())
}

/// The last window as an overlay panel ([`hud::encode_panel`]) for `tier` (`StatsVerbosity`
/// index) and vocabulary. Returns the byte length, 0 for no panel; [`pf_hud_panel_ptr`] points at
/// the bytes until the next call.
#[unsafe(no_mangle)]
pub extern "C" fn pf_hud_panel(tier: u32, advanced: u32) -> u32 {
    CLIENT.with(|c| {
        let mut c = c.borrow_mut();
        let tier = StatsVerbosity::from_index(tier);
        c.panel = c
            .snap
            .as_ref()
            .and_then(|s| hud::panel(s, &c.minute, tier, advanced != 0))
            .map(|p| hud::encode_panel(&p))
            .unwrap_or_default();
        u32::try_from(c.panel.len()).unwrap_or(0)
    })
}

/// See [`pf_hud_panel`].
#[unsafe(no_mangle)]
pub extern "C" fn pf_hud_panel_ptr() -> *const u8 {
    CLIENT.with(|c| c.borrow().panel.as_ptr())
}

/// One per-frame host timing datagram (0xCF): the host's own share, for the overlay.
pub fn on_host_timing(datagram: &[u8]) {
    if let Some(t) = punktfunk_core::quic::decode_host_timing_datagram(datagram) {
        CLIENT.with(|c| {
            let mut c = c.borrow_mut();
            c.hud.note_host_timing(&t);
            if let Some(abr) = c.abr.as_mut() {
                abr.on_host_timing(&t);
            }
        });
    }
}

/// Access units delivered so far — the page's "is it actually streaming" check.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_frames() -> u32 {
    CLIENT.with(|c| u32::try_from(c.borrow().frames).unwrap_or(u32::MAX))
}

/// `0` idle, `1` offered, `2` live, `3` failed. Small enough to poll from the page.
#[unsafe(no_mangle)]
pub extern "C" fn pf_session_phase() -> u32 {
    CLIENT.with(|c| match c.borrow().phase {
        Phase::Idle => 0,
        Phase::Offered => 1,
        Phase::Live => 2,
        Phase::Failed => 3,
    })
}

/// Point the page's decoder and plane at what the host now sends.
///
/// # Safety
/// Calls into JavaScript with plain integers; nothing is borrowed across the call.
unsafe fn video_config(c: &Client) {
    // SAFETY: plain integers to a JavaScript function that returns before this does.
    unsafe {
        pf_video_config(
            u32::from(c.codec.map_or(0, Codec::bit)),
            c.width,
            c.height,
            u32::from(c.depth),
            u32::from(c.hdr),
            u32::from(c.full_range),
        )
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn framing_waits_for_a_whole_frame() {
        let frame = Ready {}.encode_v2();
        let mut inbox = Vec::new();
        assert!(take_frame(&mut inbox).unwrap().is_none(), "empty");
        for &b in &frame[..frame.len() - 1] {
            inbox.push(b);
            assert!(
                take_frame(&mut inbox).unwrap().is_none(),
                "a frame still short"
            );
        }
        inbox.push(frame[frame.len() - 1]);
        let (ty, _) = take_frame(&mut inbox).unwrap().unwrap();
        assert_eq!(ty, Ready::TYPE);
        assert!(inbox.is_empty(), "a taken frame is consumed");
    }

    #[test]
    fn two_frames_in_one_chunk_both_come_out() {
        // A stream hands over arbitrary chunk boundaries, so several frames can arrive at once.
        let mut inbox = Ready {}.encode_v2();
        let notice = Refused {
            code: 0x41,
            reason: "busy".into(),
            ..Default::default()
        };
        inbox.extend(notice.encode_v2());
        assert_eq!(take_frame(&mut inbox).unwrap().unwrap().0, Ready::TYPE);
        let (ty, body) = take_frame(&mut inbox).unwrap().unwrap();
        assert_eq!(ty, Refused::TYPE);
        assert_eq!(Refused::from_body(&body).unwrap(), notice);
        assert!(take_frame(&mut inbox).unwrap().is_none());
    }

    /// A length past the type's bound fails the stream before the body is held.
    #[test]
    fn an_oversized_frame_is_refused() {
        let mut inbox = Vec::new();
        punktfunk_core::quic::v2::field::put_varint(&mut inbox, reg::MSG_CURSOR_SHAPE);
        punktfunk_core::quic::v2::field::put_varint(
            &mut inbox,
            reg::max_body(reg::MSG_CURSOR_SHAPE) as u64 + 1,
        );
        assert!(take_frame(&mut inbox).is_err());
    }
}

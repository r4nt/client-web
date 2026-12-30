//! Automatic bitrate on the page: core's driver, fed through `punktfunk_core::abr::feed` the
//! way the native pump feeds it. The session calls in at four points: the Welcome builds an
//! [`Abr`], each access unit and each control frame it reads goes in, and each pump ticks it.
//!
//! No clock handshake runs in a browser and the page asks for no probe burst, so loss, the
//! session's counters and the host's acks drive it. Each tick sends the host the report windows
//! it closes, and the link rate and shape it moves, as feedback datagrams.

use punktfunk_core::abr::feed::{Facts, Feed, Inputs};
use punktfunk_core::abr::Action;
use punktfunk_core::audio::{plan_audio_budget, AudioLayout, AudioTier};
use punktfunk_core::client::{FeedbackOut, LossWindow};
use punktfunk_core::config::Mode;
use punktfunk_core::hud::RateCut;
use punktfunk_core::packet::USER_FLAG_REPEAT;
use punktfunk_core::quic::v2::dgram::Feedback;
use punktfunk_core::quic::v2::msg::V2Message;
use punktfunk_core::quic::{
    AckReason, BitrateChanged, HostLink, HostTiming, LinkFacts, Welcome, HOST_CAP2_RAMP,
    HOST_CAP2_REPEAT_MARK, HOST_CAP_AUDIO_RED,
};
use punktfunk_core::session::Session;
use std::time::Instant;

/// Host timings held between two ticks, the native plane's bound.
const HOST_TIMINGS: usize = 512;

/// What the session read since the last tick.
#[derive(Default)]
struct Since {
    acks: Vec<(u32, Option<AckReason>)>,
    mode: Option<Mode>,
    /// `(sum µs, samples)`: the page's arrival → decoded, and the host's encode share.
    decode_lat: (u64, u32),
    encode_lat: (u64, u32),
    host_timings: Vec<HostTiming>,
    /// Keyframe asks a loss stood behind, and those the page's own hold made.
    keyframe_asks: u32,
    starved_keyframe_asks: u32,
    /// The newest host pipeline gap, ms: one discard per window.
    gap_ms: Option<u32>,
}

impl Since {
    /// One `BitrateChanged` body. One that does not parse is skipped.
    fn on_ack(&mut self, body: &[u8]) {
        if let Ok(ack) = BitrateChanged::from_body(body) {
            self.acks.push((ack.bitrate_kbps, ack.reason));
        }
    }

    fn on_keyframe_ask(&mut self, starved: bool) {
        let n = if starved {
            &mut self.starved_keyframe_asks
        } else {
            &mut self.keyframe_asks
        };
        *n += 1;
    }

    /// One `PipelineGap`. The newest wins: a tick discards one window however many landed.
    fn on_pipeline_gap(&mut self, gap_ms: u32) {
        self.gap_ms = Some(gap_ms);
    }

    /// What was read, as the driver's inputs. The session's own counters go in at the tick.
    fn into_inputs(self) -> Inputs {
        Inputs {
            gap_ms: self.gap_ms,
            mode: self.mode,
            acks: self.acks,
            decode_lat: self.decode_lat,
            encode_lat: self.encode_lat,
            host_timings: self.host_timings,
            keyframe_asks: self.keyframe_asks,
            starved_keyframe_asks: self.starved_keyframe_asks,
            ..Inputs::default()
        }
    }
}

/// One session's driver, and what it has heard since its last tick.
pub struct Abr {
    feed: Feed,
    since: Since,
    /// The ring's drops before this session: the driver counts the session's own.
    drops_at_start: u64,
    /// What the overlay shows as of the last closed window: the rate, and why it was last cut
    /// (a `RateCut` code, `0` none).
    pub target_kbps: u32,
    pub rate_cut: u8,
}

impl Abr {
    /// `bitrate_kbps` is what `Hello` asked for, `0` Automatic; `ring_drops` the ring's count now.
    pub fn new(welcome: &Welcome, bitrate_kbps: u32, ring_drops: u64) -> Abr {
        let m = welcome.mode;
        let facts = Facts {
            bitrate_kbps,
            resolved_bitrate_kbps: welcome.bitrate_kbps,
            // Core's own ceiling and probe target: a page has no environment to override them.
            max_mbps: None,
            probe_kbps: None,
            codec: welcome.codec,
            bit_depth: welcome.bit_depth,
            chroma_format: welcome.chroma_format,
            refresh_hz: m.refresh_hz,
            stream_cap_kbps: punktfunk_core::abr::stream_ceiling_kbps(
                m.width,
                m.height,
                m.refresh_hz,
                welcome.codec,
                welcome.bit_depth,
                welcome.chroma_format,
            ),
            // The page decodes no PyroWave.
            pyrowave_floor_kbps: None,
            // The page takes Opus only, so the reservation is Opus's default tier.
            audio_reserved_kbps: plan_audio_budget(
                welcome.bitrate_kbps,
                welcome.audio_channels,
                AudioLayout::from_wire(welcome.audio_layout).unwrap_or_default(),
                AudioTier::default(),
                welcome.host_caps & HOST_CAP_AUDIO_RED != 0,
            )
            .kbps,
            marks_repeats: welcome.host_caps2 & HOST_CAP2_REPEAT_MARK != 0,
            serves_ramp: welcome.host_caps2 & HOST_CAP2_RAMP != 0,
            probe_only: false,
        };
        let feed = Feed::new(
            facts,
            HostLink::default(),
            LinkFacts::default(),
            Instant::now(),
        );
        Abr {
            feed,
            since: Since::default(),
            drops_at_start: ring_drops,
            target_kbps: 0,
            rate_cut: 0,
        }
    }

    pub fn on_ack(&mut self, body: &[u8]) {
        self.since.on_ack(body);
    }

    /// The host accepted a new mode.
    pub fn on_mode(&mut self, mode: Mode) {
        self.since.mode = Some(mode);
    }

    /// The host rebuilt its pipeline and nothing flowed for `gap_ms`: the window in flight
    /// describes the rebuild, not the link, and the next tick discards it.
    pub fn on_pipeline_gap(&mut self, gap_ms: u32) {
        self.since.on_pipeline_gap(gap_ms);
    }

    /// One access unit for the decoder. A repeat is the host's idle keepalive, not content.
    pub fn on_au(&mut self, flags: u32) {
        self.feed.driver.on_au(flags & USER_FLAG_REPEAT != 0);
    }

    /// One frame's arrival → decoded time.
    pub fn on_decode_us(&mut self, us: u64) {
        let d = &mut self.since.decode_lat;
        (d.0, d.1) = (d.0 + us, d.1 + 1);
    }

    pub fn on_host_timing(&mut self, t: &HostTiming) {
        let s = &mut self.since;
        if let Some(st) = &t.stages {
            s.encode_lat = (s.encode_lat.0 + u64::from(st.encode_us), s.encode_lat.1 + 1);
        }
        if s.host_timings.len() < HOST_TIMINGS {
            s.host_timings.push(*t);
        }
    }

    /// A keyframe ask went out. `starved`: the page's own hold made it, with nothing lost
    /// ([`crate::recovery::Freeze`]); the driver reads only the others as a reason to cut.
    pub fn on_keyframe_ask(&mut self, starved: bool) {
        self.since.on_keyframe_ask(starved);
    }

    /// Tick the driver with what was read since the last pump, and send what it asks for.
    /// `send` writes a `SetBitrate` and says whether the control stream took it; `feedback`
    /// sends a datagram for each closed window and each level that moved.
    pub fn tick(
        &mut self,
        session: &mut Session,
        ring_drops: u64,
        asks: &mut FeedbackOut,
        send: impl FnMut(u32) -> bool,
        feedback: impl FnMut(&Feedback),
    ) {
        let s = std::mem::take(&mut self.since);
        let tick = self.feed.tick(Inputs {
            // No clock offset: the driver reads no one-way delay. The shard delays are drained
            // anyway, to stay bounded.
            clock_offset_ns: 0,
            stats: session.stats(),
            loss_positions: session.take_loss_positions(),
            sock_drops: Some(ring_drops.saturating_sub(self.drops_at_start)),
            shard_delays: session.take_shard_delays().collect(),
            probe_active: false,
            ..s.into_inputs()
        });
        let unsent = apply(tick.actions, asks, send, feedback);
        let d = &mut self.feed.driver;
        for kbps in unsent.requests {
            d.on_request_dropped(kbps);
        }
        for _ in 0..unsent.probes {
            d.on_probe_dropped();
        }
        if tick.window.is_some() {
            self.target_kbps = d.target_kbps();
            self.rate_cut = d
                .last_cut()
                .and_then(RateCut::of_reason)
                .map_or(0, |c| c as u8);
        }
    }
}

/// Loss-window reporter for sessions where the host decides the rate (`FEATURE_HOST_DECIDES`).
/// Keeps the host's adaptive FEC fed with closed loss windows without running a client-side ABR
/// controller.
pub struct LossReporter {
    loss: LossWindow,
    drops_at_start: u64,
    gap_ms: Option<u32>,
}

impl LossReporter {
    pub fn new(ring_drops: u64) -> Self {
        Self {
            loss: LossWindow::new(Instant::now()),
            drops_at_start: ring_drops,
            gap_ms: None,
        }
    }

    pub fn on_pipeline_gap(&mut self, gap_ms: u32) {
        self.gap_ms = Some(gap_ms);
    }

    pub fn tick(
        &mut self,
        session: &mut Session,
        ring_drops: u64,
        asks: &mut FeedbackOut,
        feedback: impl FnMut(&Feedback),
    ) {
        // Drain shard delays so the ring stays bounded even when no client ABR driver reads them.
        let _ = session.take_shard_delays().count();
        let tick = self.loss.tick(Inputs {
            gap_ms: self.gap_ms.take(),
            stats: session.stats(),
            loss_positions: session.take_loss_positions(),
            sock_drops: Some(ring_drops.saturating_sub(self.drops_at_start)),
            probe_active: false,
            ..Inputs::default()
        });
        let _ = apply(tick.actions, asks, |_| true, feedback);
    }
}

/// What a tick asked for that never went out, for the driver to hear back.
#[derive(Debug, Default, PartialEq)]
struct Unsent {
    requests: Vec<u32>,
    probes: u32,
}

/// Send what a tick asked for, in order. A closed window, a moved link rate and a moved shape
/// each go out as a feedback datagram; `asks` keeps them as levels for every later one.
fn apply(
    actions: Vec<Action>,
    asks: &mut FeedbackOut,
    mut send: impl FnMut(u32) -> bool,
    mut feedback: impl FnMut(&Feedback),
) -> Unsent {
    let mut unsent = Unsent::default();
    for action in actions {
        match action {
            Action::SetBitrate(kbps) => {
                if !send(kbps) {
                    unsent.requests.push(kbps);
                }
            }
            // The page asks for no burst: each goes back unsent.
            Action::Probe { .. } => unsent.probes += 1,
            Action::Report {
                loss_ppm,
                dead_ppm,
                packets_received,
                head,
                mid,
                tail,
                sock_drops,
            } => feedback(&asks.window(Feedback {
                loss_ppm,
                dead_ppm,
                packets_received,
                head,
                mid,
                tail,
                sock_drops,
                ..Feedback::default()
            })),
            Action::LinkRate(kbps) => {
                if let Some(fb) = asks.link(kbps) {
                    feedback(&fb);
                }
            }
            Action::Shape(shape) => {
                // The page sends no datagram per frame for a new shape to ride on.
                if asks.again().shape != shape {
                    asks.shape(shape);
                    feedback(&asks.again());
                }
            }
            // Only a burst raises these; the page asks for none.
            Action::Keyframe | Action::AbandonProbe => {}
        }
    }
    unsent
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every ack reaches the next tick in arrival order, its reason with it.
    #[test]
    fn acks_queue_for_the_next_tick() {
        let mut since = Since::default();
        let short = Some(AckReason::EncoderLimit);
        for ack in [
            BitrateChanged {
                bitrate_kbps: 8_000,
                reason: short,
            },
            BitrateChanged {
                bitrate_kbps: 20_000,
                reason: None,
            },
        ] {
            let frame = ack.encode_v2();
            let (ty, body, _) = punktfunk_core::quic::v2::field::split_frame(
                &frame,
                punktfunk_core::quic::v2::registry::max_body,
            )
            .unwrap()
            .unwrap();
            assert_eq!(ty, BitrateChanged::TYPE);
            since.on_ack(body);
        }
        since.on_ack(&[0xff]);
        assert_eq!(since.acks, vec![(8_000, short), (20_000, None)]);
    }

    /// The newest host pipeline gap reaches one tick, which discards its window; the next
    /// tick has none.
    #[test]
    fn the_newest_pipeline_gap_reaches_one_tick() {
        let mut since = Since::default();
        since.on_pipeline_gap(401);
        since.on_pipeline_gap(120);
        assert_eq!(std::mem::take(&mut since).into_inputs().gap_ms, Some(120));
        assert_eq!(since.into_inputs().gap_ms, None);
    }

    /// A starved decoder's asks reach the driver apart from those a loss stood behind.
    #[test]
    fn starved_asks_are_counted_apart() {
        let mut since = Since::default();
        for starved in [true, false, true] {
            since.on_keyframe_ask(starved);
        }
        let inputs = since.into_inputs();
        assert_eq!((inputs.keyframe_asks, inputs.starved_keyframe_asks), (1, 2));
    }

    /// A rate the control stream took is sent; one it did not goes back, as every probe does.
    #[test]
    fn an_unsent_rate_goes_back_to_the_driver() {
        let probe = Action::Probe {
            target_kbps: 50_000,
            duration_ms: 300,
            ramp: true,
        };
        let actions = vec![Action::LinkRate(100_000), Action::SetBitrate(12_000), probe];
        let mut sent = Vec::new();
        let open = apply(
            actions.clone(),
            &mut FeedbackOut::default(),
            |kbps| {
                sent.push(kbps);
                true
            },
            |_| {},
        );
        assert_eq!(sent, vec![12_000]);
        assert_eq!(
            open,
            Unsent {
                requests: vec![],
                probes: 1
            }
        );
        let closed = apply(actions, &mut FeedbackOut::default(), |_| false, |_| {});
        assert_eq!(
            closed,
            Unsent {
                requests: vec![12_000],
                probes: 1
            }
        );
    }

    /// A closed window goes out numbered with its fields, and a moved shape or link rate goes
    /// out at once; a repeat sends nothing. Every later datagram, an ask's too, carries them.
    #[test]
    fn a_window_and_its_levels_ride_every_feedback() {
        let report = Action::Report {
            loss_ppm: 20_000,
            dead_ppm: 5_000,
            packets_received: 900,
            head: 3,
            mid: 1,
            tail: 2,
            sock_drops: 4,
        };
        let actions = vec![
            report,
            Action::Shape(1),
            Action::Shape(1),
            Action::LinkRate(800_000),
            Action::LinkRate(800_000),
        ];
        let mut asks = FeedbackOut::default();
        let mut sent = Vec::new();
        apply(actions, &mut asks, |_| true, |fb| sent.push(*fb));
        let window = Feedback {
            window: 1,
            loss_ppm: 20_000,
            dead_ppm: 5_000,
            packets_received: 900,
            head: 3,
            mid: 1,
            tail: 2,
            sock_drops: 4,
            ..Feedback::default()
        };
        let levels = Feedback {
            shape: 1,
            link_kbps: 800_000,
            ..window
        };
        assert_eq!(
            sent,
            vec![window, Feedback { shape: 1, ..window }, levels],
            "one datagram each, none of them an ask"
        );
        let rfi = asks.ask(Some((3, 5)), false, Instant::now());
        let asked = Feedback {
            ask: 1,
            invalidate: Some((3, 5)),
            ..levels
        };
        assert_eq!(rfi, asked, "no acked frames, and a wave heals");
        apply(vec![report], &mut asks, |_| true, |fb| sent.push(*fb));
        assert_eq!(sent[3], Feedback { window: 2, ..asked }, "the next window");
    }

    /// Under host-decides ABR, `LossWindow` still closes report windows and feeds `FeedbackOut`
    /// so the host's adaptive FEC keeps running, while `PipelineGap` discards the in-flight window.
    #[test]
    fn loss_window_emits_feedback_and_discards_on_pipeline_gap() {
        let mut asks = FeedbackOut::default();
        let mut loss = LossWindow::new(Instant::now() - punktfunk_core::abr::WINDOW);
        let mut sent = Vec::new();
        let tick = loss.tick(Inputs {
            gap_ms: Some(150),
            ..Inputs::default()
        });
        apply(tick.actions, &mut asks, |_| true, |fb| sent.push(*fb));
        assert!(sent.is_empty(), "a pipeline gap discards the window");

        std::thread::sleep(punktfunk_core::abr::WINDOW);
        let tick = loss.tick(Inputs::default());
        apply(tick.actions, &mut asks, |_| true, |fb| sent.push(*fb));
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].window, 1);
    }
}

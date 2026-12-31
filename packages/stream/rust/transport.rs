//! [`Transport`] over WebTransport datagrams (`design/web-client-implementation-plan.md` §3).
//!
//! The hot path gets a ring, not an allocation. At roughly 4–5k datagrams a second for a 50 Mbps
//! stream, a `Vec` per packet is garbage the collector on the other side of the boundary has to
//! chase. Instead Rust owns a fixed ring of slots, hands JavaScript a pointer into wasm memory,
//! and JavaScript writes each datagram straight in with `HEAPU8.set`. One memcpy, no allocation,
//! nothing per-packet for either runtime to free.
//!
//! The pump takes each datagram as its own buffer ([`Transport::recv_owned`]'s default), so the
//! second copy, ring into that buffer, is one wasm-heap allocation per datagram. Nothing reaches
//! JavaScript's collector.
//!
//! Single-threaded by construction: emscripten runs this on one thread, and every entry point
//! here is called from it. The ring therefore lives in a `thread_local` behind `RefCell`, and the
//! [`Transport`] implementor is a zero-sized handle — which is what makes `Send + Sync` honest
//! rather than an `unsafe impl` promising something the platform cannot break anyway.

use punktfunk_core::packet::MAX_DATAGRAM_BYTES;
use punktfunk_core::quic::v2::dgram::{self, Dgram};
use punktfunk_core::quic::v2::registry::DGRAM_MEDIA;
use punktfunk_core::transport::Transport;
use std::cell::RefCell;
use std::io;

/// Slots in the receive ring. 256 × 9216 B ≈ 2.4 MB, which at 5k datagrams/s is ~50 ms of buffer —
/// far more than the pump's cadence needs, and the point at which a stall should be dropping
/// packets rather than growing memory.
const RING_SLOTS: usize = 256;

/// One slot holds any datagram the protocol allows.
const SLOT_BYTES: usize = MAX_DATAGRAM_BYTES;

/// Fixed slots, written by JavaScript and drained by the session pump.
struct Ring {
    /// `RING_SLOTS * SLOT_BYTES`, allocated once and never moved. JavaScript is handed offsets
    /// into this, so it must not be reallocated while the client runs.
    buf: Vec<u8>,
    /// Bytes written into each slot, valid for indices between `tail` and `head`.
    lens: [u32; RING_SLOTS],
    /// Next slot JavaScript will fill.
    head: usize,
    /// Next slot the pump will read.
    tail: usize,
    /// Datagrams the page dropped ([`pf_rx_lost`]). FEC covers the gap; the count is what says
    /// whether it had to, and the bitrate driver reads it as this receiver's own loss.
    dropped: u64,
}

impl Ring {
    fn new() -> Ring {
        Ring {
            buf: vec![0; RING_SLOTS * SLOT_BYTES],
            lens: [0; RING_SLOTS],
            head: 0,
            tail: 0,
            dropped: 0,
        }
    }

    fn is_full(&self) -> bool {
        (self.head + 1) % RING_SLOTS == self.tail
    }

    fn pop(&mut self) -> Option<(usize, usize)> {
        if self.tail == self.head {
            return None;
        }
        let slot = self.tail;
        let len = self.lens[slot] as usize;
        self.tail = (self.tail + 1) % RING_SLOTS;
        Some((slot * SLOT_BYTES, len))
    }
}

thread_local! {
    static RING: RefCell<Ring> = RefCell::new(Ring::new());
}

unsafe extern "C" {
    /// Hand one datagram to the browser's WebTransport writer. `1` when it was queued. Defined in
    /// `web/pf-glue.js`, which is the only place a browser object is named.
    fn pf_wt_send(ptr: *const u8, len: u32) -> i32;
    /// The connection's smoothed round trip in µs, `0` when the browser reports none. Each call
    /// also asks for a fresh reading, which the next call returns.
    fn pf_wt_rtt_us() -> u32;
}

/// See [`pf_wt_rtt_us`].
pub fn rtt_us() -> u32 {
    // SAFETY: no arguments and no memory handed across; the glue reads its own cached number.
    unsafe { pf_wt_rtt_us() }
}

/// Drop what the ring holds: a datagram the last connection left must not reach the next session.
pub fn reset() {
    RING.with(|r| {
        let mut r = r.borrow_mut();
        r.tail = r.head;
    });
}

/// Base of the receive ring, for `HEAPU8.set(bytes, base + slot * stride)`.
#[unsafe(no_mangle)]
pub extern "C" fn pf_rx_base() -> *const u8 {
    RING.with(|r| r.borrow().buf.as_ptr())
}

/// Bytes per slot — the stride JavaScript multiplies a slot index by.
#[unsafe(no_mangle)]
pub extern "C" fn pf_rx_stride() -> u32 {
    SLOT_BYTES as u32
}

/// Claim the slot to write the next datagram into, or `-1` when the ring is full.
///
/// Full means the pump is behind. The page drains it and claims again; a refusal is not a drop
/// until the page gives the datagram up and says so with [`pf_rx_lost`].
#[unsafe(no_mangle)]
pub extern "C" fn pf_rx_claim() -> i32 {
    RING.with(|r| {
        let r = r.borrow();
        if r.is_full() {
            -1
        } else {
            r.head as i32
        }
    })
}

/// The page dropped a datagram: the ring stayed full after a drain, or it is longer than a slot.
///
/// Dropping is the protocol's answer: FEC and the next keyframe recover a lost datagram, where
/// growing a queue only adds latency to every packet behind it.
#[unsafe(no_mangle)]
pub extern "C" fn pf_rx_lost() {
    RING.with(|r| r.borrow_mut().dropped += 1);
}

/// Publish the slot `pf_rx_claim` handed out. `len` is clamped to the slot.
///
/// Every datagram opens with its `punktfunk/2` kind. Only media is published, moved to the
/// slot's start so the session pump reads a bare packet. Audio goes to [`crate::audio`], rumble
/// to [`crate::rumble`], host timing and the host pointer's state to [`crate::session`], and the
/// slot is reused for the next datagram.
#[unsafe(no_mangle)]
pub extern "C" fn pf_rx_commit(slot: i32, len: u32) {
    RING.with(|r| {
        let mut r = r.borrow_mut();
        let Ok(slot) = usize::try_from(slot) else {
            return;
        };
        if slot >= RING_SLOTS || slot != r.head {
            return;
        }
        let len = len.min(SLOT_BYTES as u32) as usize;
        let start = slot * SLOT_BYTES;
        let media_at = match dgram::decode(&r.buf[start..start + len]) {
            Some(Dgram::Media(packet)) => Some(len - packet.len()),
            Some(Dgram::Audio(payload)) => {
                crate::audio::on_datagram(payload);
                None
            }
            Some(Dgram::HostEvent(payload)) => {
                on_host_event(payload);
                None
            }
            // Input, feedback and clock samples go the other way; a newer kind is skipped.
            _ => None,
        };
        let Some(at) = media_at else {
            return;
        };
        r.buf.copy_within(start + at..start + len, start);
        r.lens[slot] = (len - at) as u32;
        r.head = (r.head + 1) % RING_SLOTS;
    });
}

/// One host event: rumble, or the host timing and pointer state the overlay and cursor read.
fn on_host_event(payload: &[u8]) {
    match payload.first() {
        Some(&punktfunk_core::quic::RUMBLE_MAGIC) => crate::rumble::on_datagram(payload),
        Some(&punktfunk_core::quic::HOST_TIMING_MAGIC) => crate::session::on_host_timing(payload),
        Some(&punktfunk_core::quic::CURSOR_STATE_MAGIC) => crate::session::on_cursor_state(payload),
        _ => {}
    }
}

/// Datagrams the page dropped ([`pf_rx_lost`]). Read by the page for the §5.4 measurement.
#[unsafe(no_mangle)]
pub extern "C" fn pf_rx_dropped() -> u32 {
    RING.with(|r| u32::try_from(r.borrow().dropped).unwrap_or(u32::MAX))
}

/// The browser's datagram plane, as core's session pump sees it.
///
/// Zero-sized: the ring is a `thread_local`, so there is no state to share and nothing for
/// `Send + Sync` to lie about.
#[derive(Clone, Copy, Default)]
pub struct WebTransportDatagrams;

/// One input or mic datagram to the host, under the kind its tag byte names. `false` when nothing
/// is connected, the write was refused, or the tag has no kind — the lossy contract every
/// datagram plane has.
pub fn send_datagram(datagram: &[u8]) -> bool {
    dgram::wrap(datagram).is_some_and(|framed| send_raw(&framed))
}

/// The client's feedback datagram: how the host hears a recovery ask and each report window.
pub fn send_feedback(fb: &dgram::Feedback) -> bool {
    send_raw(&fb.encode())
}

/// One encoded `DGRAM_FRAME_REPORT` datagram from [`punktfunk_core::client::FrameReport`].
pub fn send_frame_report(framed: &[u8]) -> bool {
    send_raw(framed)
}

fn send_raw(framed: &[u8]) -> bool {
    // SAFETY: `pf_wt_send` reads `len` bytes at `ptr` and returns before this call does; the
    // slice outlives it. It writes nothing through the pointer.
    unsafe { pf_wt_send(framed.as_ptr(), framed.len() as u32) == 1 }
}

impl Transport for WebTransportDatagrams {
    /// A media packet, under `DGRAM_MEDIA`.
    fn send(&self, packet: &[u8]) -> io::Result<bool> {
        if packet.len() > SLOT_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "datagram over the protocol's maximum",
            ));
        }
        Ok(send_raw(&dgram::encode(DGRAM_MEDIA, packet)))
    }

    /// `Ok(None)` when the ring is empty — the contract the pump relies on to never block.
    fn recv(&self) -> io::Result<Option<Vec<u8>>> {
        RING.with(|r| {
            let mut r = r.borrow_mut();
            match r.pop() {
                Some((offset, len)) => Ok(Some(r.buf[offset..offset + len].to_vec())),
                None => Ok(None),
            }
        })
    }
}

/// Send `count` datagrams of `size` bytes through the seam, returning how many the browser
/// queued. Each carries its sequence number in the first four bytes so the page can tell a
/// round-trip from an echo of something older.
///
/// This exists for plan §5.4 — "datagram crossing cost at 4–5k/s, the ring's actual overhead" —
/// which is a number Phase 2 has to produce before the tier framing survives contact. It is also
/// what makes the whole path live before the session pump lands on top of it.
#[unsafe(no_mangle)]
pub extern "C" fn pf_net_blast(count: u32, size: u32) -> u32 {
    let size = (size as usize).clamp(4, SLOT_BYTES);
    let mut packet = vec![0u8; size];
    let mut queued = 0;
    for seq in 0..count {
        packet[..4].copy_from_slice(&seq.to_le_bytes());
        match WebTransportDatagrams.send(&packet) {
            Ok(true) => queued += 1,
            Ok(false) | Err(_) => break,
        }
    }
    queued
}

/// Drain whatever the browser has written into the ring, the way the pump will. Returns how many
/// datagrams came out, so the page can watch the echo come back without touching the ring itself.
#[unsafe(no_mangle)]
pub extern "C" fn pf_net_drain() -> u32 {
    let mut total = 0;
    while let Ok(Some(_)) = WebTransportDatagrams.recv() {
        total += 1;
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drain() {
        let t = WebTransportDatagrams;
        while t.recv().unwrap().is_some() {}
        RING.with(|r| r.borrow_mut().dropped = 0);
    }

    /// Write through the same entry points JavaScript uses, then read through the trait. `bytes`
    /// is a media packet; it arrives under `DGRAM_MEDIA`, as the host sends it.
    fn push(bytes: &[u8]) -> bool {
        push_raw(&dgram::encode(DGRAM_MEDIA, bytes))
    }

    fn push_raw(datagram: &[u8]) -> bool {
        let slot = pf_rx_claim();
        if slot < 0 {
            return false;
        }
        RING.with(|r| {
            let mut r = r.borrow_mut();
            let offset = slot as usize * SLOT_BYTES;
            r.buf[offset..offset + datagram.len()].copy_from_slice(datagram);
        });
        pf_rx_commit(slot, datagram.len() as u32);
        true
    }

    /// Only media reaches the pump: a datagram of another kind, or none, leaves the ring as it was.
    #[test]
    fn only_media_is_published() {
        drain();
        assert!(push_raw(&dgram::encode(
            punktfunk_core::quic::v2::registry::DGRAM_CLOCK,
            &[1, 2, 3]
        )));
        assert!(push_raw(&[0x40]), "a kind this build does not know");
        assert!(push_raw(&[]));
        assert!(push(&[9, 9]));
        let t = WebTransportDatagrams;
        assert_eq!(t.recv().unwrap().as_deref(), Some(&[9u8, 9][..]));
        assert!(t.recv().unwrap().is_none());
    }

    #[test]
    fn datagrams_come_back_in_order_and_the_ring_wraps() {
        drain();
        let t = WebTransportDatagrams;
        assert!(t.recv().unwrap().is_none(), "empty ring yields Ok(None)");

        // More than one lap, so the wrap is exercised rather than assumed.
        for lap in 0..3u8 {
            for i in 0..(RING_SLOTS - 1) as u8 {
                assert!(push(&[lap, i]), "slot should be free after draining");
            }
            for i in 0..(RING_SLOTS - 1) as u8 {
                assert_eq!(t.recv().unwrap().as_deref(), Some(&[lap, i][..]));
            }
        }
        assert!(t.recv().unwrap().is_none());
    }

    /// A full ring refuses without counting: only the page knows whether a drain then made room.
    #[test]
    fn a_full_ring_refuses_and_only_a_given_up_datagram_counts() {
        drain();
        for i in 0..(RING_SLOTS - 1) {
            assert!(push(&[i as u8]), "slot {i} should be free");
        }
        assert!(!push(&[0xff]), "the ring is full and must refuse");
        assert_eq!(pf_rx_dropped(), 0, "a refusal is not yet a drop");
        pf_rx_lost();
        assert_eq!(pf_rx_dropped(), 1, "a datagram given up is counted");
    }

    #[test]
    fn commit_ignores_a_slot_it_did_not_hand_out() {
        drain();
        let slot = pf_rx_claim();
        assert!(slot >= 0);
        // Out of range, and a valid-but-wrong slot: both must leave the ring where it was.
        pf_rx_commit(RING_SLOTS as i32 + 5, 4);
        pf_rx_commit(slot + 1, 4);
        pf_rx_commit(-1, 4);
        let t = WebTransportDatagrams;
        assert!(
            t.recv().unwrap().is_none(),
            "nothing was published, so nothing is readable"
        );
    }
}

//! The browser's device credential: pairing with a WebCrypto key, and proving it afterwards.
//!
//! A browser presents no client certificate, so the identity mTLS gave every other client has to
//! come from somewhere else. The page generates a **non-extractable** keypair (P-256, P-384 or
//! ML-DSA-87) and keeps it in IndexedDB; this module never sees the private half — it holds the SPKI, whose SHA-256 is
//! the fingerprint the host stores, and asks the page to sign when a signature is needed.
//!
//! Both flows live here because both are the same key. Pairing is SPAKE2 role A against the PIN,
//! the identity being that fingerprint and the host's being the certificate hash the page had to
//! pin to connect. The request that starts it carries the key's signature over the SPAKE2 message,
//! so a host re-pairs a browser it already knows only for the browser holding that key. Afterwards
//! each session opens with a host nonce the page signs, bound to that same hash — see
//! `design/web-client-implementation-plan.md` Phase 3.

use punktfunk_core::quic::v2::msg::V2Message;
use punktfunk_core::quic::{
    auth_signed_message, pair_signed_message, pake, AuthResponse, PairChallenge, PairProof,
    PairRequest, PairResult, HELLO_NAME_MAX,
};
use std::cell::RefCell;

/// Where the credential has got to. The page polls this; a browser cannot block, and signing is
/// asynchronous even when nothing is waiting on the network.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub enum Cred {
    /// No device key handed over yet.
    #[default]
    Empty,
    /// A key is loaded. Nothing in flight.
    Ready,
    /// A signature is wanted and [`signing_message`] is what to sign: the host's session nonce,
    /// or this device's own `PairRequest`.
    NeedsSignature,
    /// Pairing: `PairRequest` sent, waiting for the host's challenge.
    Pairing,
    /// Pairing finished and the host said yes. The page stores the host fingerprint now.
    Paired,
    /// Pairing was refused, or a message did not parse. Terminal for this connection.
    Failed,
}

#[derive(Default)]
struct Credential {
    /// SPKI DER of the device key. Empty until the page hands it over.
    spki: Vec<u8>,
    /// SHA-256 of `spki` — what the host stores and looks a session up by.
    fingerprint: [u8; 32],
    /// SHA-256 of the transport certificate this connection is on: the SPAKE2 host identity
    /// while pairing, and the channel binding afterwards.
    host_fp: [u8; 32],
    /// The exact bytes the page must sign, valid only while [`Cred::NeedsSignature`].
    to_sign: Vec<u8>,
    /// SPAKE2 role A, live between `PairRequest` and `PairProof`.
    pake: Option<pake::PairingPake>,
    /// The `PairRequest` waiting on its signature. While it is here, a signature is the pairing's
    /// and never an `AuthResponse`.
    pair_req: Option<PairRequest>,
    /// The host's confirmation checked out: it knows the PIN. Only then can a `PairResult` pair.
    host_proved: bool,
    phase: Cred,
}

thread_local! {
    static CRED: RefCell<Credential> = RefCell::new(Credential::default());
}

pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    use sha2::Digest as _;
    sha2::Sha256::digest(bytes).into()
}

/// Take the page's device key and the certificate hash of the connection it is about to open.
///
/// `spki` is the public half only — the page keeps the private key non-extractable, which is the
/// point: a script that reads IndexedDB gets something that cannot sign.
///
/// # Safety
/// `spki` must point to `spki_len` readable bytes and `host_fp` to 32, for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_device_set(spki: *const u8, spki_len: u32, host_fp: *const u8) -> i32 {
    if spki.is_null() || host_fp.is_null() || spki_len == 0 {
        return 0;
    }
    // SAFETY: the caller guarantees both ranges for the call; both are copied out here.
    let (spki, hfp) = unsafe {
        (
            std::slice::from_raw_parts(spki, spki_len as usize).to_vec(),
            std::slice::from_raw_parts(host_fp, 32),
        )
    };
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        c.fingerprint = sha256(&spki);
        c.spki = spki;
        c.host_fp.copy_from_slice(hfp);
        c.to_sign.clear();
        c.pake = None;
        c.pair_req = None;
        c.host_proved = false;
        c.phase = Cred::Ready;
        1
    })
}

/// Drop any in-flight challenge or pairing state while keeping the bound device key.
pub fn reset() {
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        c.to_sign.clear();
        c.pake = None;
        c.pair_req = None;
        c.host_proved = false;
        if !c.spki.is_empty() {
            c.phase = Cred::Ready;
        }
    });
}

/// The device fingerprint as 64 lowercase hex characters — what the console shows and what the
/// host's paired-device list holds.
///
/// # Safety
/// `out` must point to 64 writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_device_fingerprint_hex(out: *mut u8) -> i32 {
    if out.is_null() {
        return 0;
    }
    CRED.with(|c| {
        let c = c.borrow();
        if c.phase == Cred::Empty {
            return 0;
        }
        let hex: Vec<u8> = c
            .fingerprint
            .iter()
            .flat_map(|b| format!("{b:02x}").into_bytes())
            .collect();
        // SAFETY: `hex` is exactly 64 bytes and the caller promises 64 writable.
        unsafe { std::ptr::copy_nonoverlapping(hex.as_ptr(), out, 64) };
        1
    })
}

pub fn phase() -> Cred {
    CRED.with(|c| c.borrow().phase)
}

/// `0` empty, `1` ready, `2` needs a signature, `3` pairing, `4` paired, `5` failed.
#[unsafe(no_mangle)]
pub extern "C" fn pf_cred_phase() -> u32 {
    match phase() {
        Cred::Empty => 0,
        Cred::Ready => 1,
        Cred::NeedsSignature => 2,
        Cred::Pairing => 3,
        Cred::Paired => 4,
        Cred::Failed => 5,
    }
}

/// The bytes the page must sign while [`Cred::NeedsSignature`]. Empty otherwise.
///
/// The page uses the pointer pair below instead; this is what lets a test say which bytes those
/// are, and both sides signing the same message is the one thing that must not drift.
#[cfg_attr(not(test), allow(dead_code))]
pub fn signing_message() -> Vec<u8> {
    CRED.with(|c| c.borrow().to_sign.clone())
}

/// Where those bytes live, so the page signs them without a copy through JavaScript.
///
/// Valid until the next call into this module — read it, sign it, and do not hold it. The
/// pointer is null and the length zero unless a signature is actually being asked for.
#[unsafe(no_mangle)]
pub extern "C" fn pf_cred_sign_ptr() -> *const u8 {
    CRED.with(|c| {
        let c = c.borrow();
        if c.phase == Cred::NeedsSignature {
            c.to_sign.as_ptr()
        } else {
            std::ptr::null()
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pf_cred_sign_len() -> u32 {
    CRED.with(|c| {
        let c = c.borrow();
        if c.phase == Cred::NeedsSignature {
            c.to_sign.len() as u32
        } else {
            0
        }
    })
}

/// The host's session nonce arrived. Nothing is sent yet: only the page can sign.
///
/// A browser with no key ignores this — an unpaired one still connects, and a host that requires
/// pairing is the side that refuses it.
pub fn on_challenge(nonce: &[u8; 32]) {
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        if c.phase != Cred::Ready {
            return;
        }
        c.to_sign = auth_signed_message(&c.host_fp, nonce);
        c.phase = Cred::NeedsSignature;
    });
}

/// A challenge no answer is wanted for any more: the next signature is for the next one.
pub fn forget_challenge() {
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        if c.phase == Cred::NeedsSignature {
            c.to_sign.clear();
            c.phase = Cred::Ready;
        }
    });
}

/// The page's WebCrypto signature over [`signing_message`], as an `AuthResponse` frame.
///
/// Returns `None` when nothing was waiting on a session signature, so a page that calls this
/// twice cannot put a second credential on the wire, and for a signature no device key makes.
pub fn auth_response(raw_sig: &[u8]) -> Option<Vec<u8>> {
    let signature = crate::ecdsa::wire_signature(raw_sig)?;
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        if c.phase != Cred::NeedsSignature || c.pair_req.is_some() {
            return None;
        }
        c.to_sign.clear();
        c.phase = Cred::Ready;
        Some(
            AuthResponse {
                device_key: c.spki.clone(),
                signature,
            }
            .encode_v2(),
        )
    })
}

/// Start pairing: SPAKE2 role A over the PIN, bound to this device key and this connection's
/// certificate. Nothing is sent yet: the request waits in [`Cred::NeedsSignature`] for the page
/// to sign it, and [`pair_request`] makes the frame. `false` without a key. The name is cut to
/// [`HELLO_NAME_MAX`] bytes on a char boundary first, so the bytes signed are the bytes sent.
pub fn pair_begin(pin: &str, name: &str) -> bool {
    let mut cut = name.len().min(HELLO_NAME_MAX);
    while !name.is_char_boundary(cut) {
        cut -= 1;
    }
    let name = &name[..cut];
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        if c.spki.is_empty() {
            return false;
        }
        let (state, spake_a) = pake::start(true, pin, &c.fingerprint, &c.host_fp);
        c.to_sign = pair_signed_message(&c.host_fp, &spake_a, name);
        c.pair_req = Some(PairRequest {
            name: name.to_string(),
            spake_a,
            device_key: c.spki.clone(),
            // A browser moves its key over the token exchange, not a pairing.
            rollover: None,
            device_sig: Vec::new(),
        });
        c.pake = Some(state);
        c.host_proved = false;
        c.phase = Cred::NeedsSignature;
        true
    })
}

/// The page's WebCrypto signature over its own `PairRequest`, and that request as a frame to send.
/// `None` when no pairing waits on a signature, and for a signature no device key makes.
pub fn pair_request(raw_sig: &[u8]) -> Option<Vec<u8>> {
    let signature = crate::ecdsa::wire_signature(raw_sig)?;
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        if c.phase != Cred::NeedsSignature {
            return None;
        }
        let mut req = c.pair_req.take()?;
        req.device_sig = signature;
        c.to_sign.clear();
        c.phase = Cred::Pairing;
        Some(req.encode_v2())
    })
}

/// The host's SPAKE2 message and confirmation. Returns the `PairProof` frame to send back.
///
/// The host's MAC is checked first and a mismatch ends this here: it means a wrong PIN or a man
/// in the middle, and either way we must not prove our own key to whoever is on the other end.
pub fn on_pair_challenge(ch: &PairChallenge) -> Option<Vec<u8>> {
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        if c.phase != Cred::Pairing {
            return None;
        }
        let pake = c.pake.take()?;
        let Ok(confirms) = pake.finish(&ch.spake_b) else {
            c.phase = Cred::Failed;
            return None;
        };
        if !pake::verify(&confirms.host, &ch.confirm) {
            c.phase = Cred::Failed;
            return None;
        }
        c.host_proved = true;
        Some(
            PairProof {
                confirm: confirms.client,
            }
            .encode_v2(),
        )
    })
}

/// The host's verdict. The page stores the host fingerprint only on `Paired`, so a yes counts
/// only from a host that proved the PIN first: anything else answering `ok` skipped the PAKE.
pub fn on_pair_result(r: &PairResult) {
    CRED.with(|c| {
        let mut c = c.borrow_mut();
        if c.phase != Cred::Pairing {
            return;
        }
        c.phase = if r.ok && c.host_proved {
            Cred::Paired
        } else {
            Cred::Failed
        };
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The message one whole frame carries.
    fn body<M: V2Message>(frame: &[u8]) -> M {
        let (ty, body, _) = punktfunk_core::quic::v2::field::split_frame(frame, |_| usize::MAX)
            .unwrap()
            .unwrap();
        assert_eq!(ty, M::TYPE);
        M::from_body(body).unwrap()
    }

    fn load(spki: &[u8], host_fp: [u8; 32]) {
        CRED.with(|c| {
            let mut c = c.borrow_mut();
            c.fingerprint = sha256(spki);
            c.spki = spki.to_vec();
            c.host_fp = host_fp;
            c.pake = None;
            c.pair_req = None;
            c.to_sign.clear();
            c.phase = Cred::Ready;
        });
    }

    /// Pairing as "Browser" with `pin`, signed with a fixed P-256 signature: the request sent.
    fn begin(pin: &str) -> PairRequest {
        assert!(pair_begin(pin, "Browser"));
        body::<PairRequest>(&pair_request(&[7; 64]).unwrap())
    }

    /// The whole ceremony against the host's own role B, so a divergence in either half shows up
    /// here rather than against a live host.
    #[test]
    fn pairing_agrees_with_the_host_half() {
        let spki = b"a device key".as_slice();
        let host_fp = [0x42u8; 32];
        load(spki, host_fp);

        let req = begin("1234");
        assert_eq!(
            req.device_key, spki,
            "the host derives our identity from this"
        );
        assert_eq!(phase(), Cred::Pairing);

        // The host's side: same PIN, and it takes our identity from the key we just sent.
        let client_fp = sha256(&req.device_key);
        let (host, spake_b) = pake::start(false, "1234", &client_fp, &host_fp);
        let hc = host.finish(&req.spake_a).unwrap();
        let proof = body::<PairProof>(
            &on_pair_challenge(&PairChallenge {
                spake_b,
                confirm: hc.host,
            })
            .unwrap(),
        );
        assert!(pake::verify(&hc.client, &proof.confirm), "host accepts us");
        on_pair_result(&PairResult {
            ok: true,
            ..Default::default()
        });
        assert_eq!(phase(), Cred::Paired);
    }

    /// A wrong PIN must not get our proof: the host's MAC is checked first, and failing it ends
    /// the ceremony rather than answering.
    #[test]
    fn a_bad_host_confirmation_is_never_answered() {
        load(b"a device key", [0x42; 32]);
        let req = begin("1234");
        let (host, spake_b) = pake::start(false, "9999", &sha256(&req.device_key), &[0x42; 32]);
        let hc = host.finish(&req.spake_a).unwrap();
        assert!(
            on_pair_challenge(&PairChallenge {
                spake_b,
                confirm: hc.host,
            })
            .is_none(),
            "wrong PIN: no proof goes back"
        );
        assert_eq!(phase(), Cred::Failed);
        on_pair_result(&PairResult {
            ok: true,
            ..Default::default()
        });
        assert_eq!(
            phase(),
            Cred::Failed,
            "a yes after a failed MAC stays a failure"
        );
    }

    /// A yes with no challenge before it comes from something that never knew the PIN.
    #[test]
    fn a_yes_without_the_ceremony_is_a_failure() {
        load(b"a device key", [0x42; 32]);
        begin("1234");
        on_pair_result(&PairResult {
            ok: true,
            ..Default::default()
        });
        assert_eq!(phase(), Cred::Failed);
    }

    /// The session credential is offered once. A second call must not put another on the wire.
    #[test]
    fn a_signature_is_spent_when_it_is_used() {
        let spki = b"a device key".as_slice();
        load(spki, [0x42; 32]);
        assert!(auth_response(&[7; 64]).is_none(), "nothing asked for one");

        on_challenge(&[0x99; 32]);
        assert_eq!(phase(), Cred::NeedsSignature);
        assert_eq!(
            signing_message(),
            auth_signed_message(&[0x42; 32], &[0x99; 32]),
            "both sides must sign the same bytes"
        );

        assert!(auth_response(&[7; 65]).is_none(), "no key signs 65 bytes");
        let sent = body::<AuthResponse>(&auth_response(&[7; 64]).unwrap());
        assert_eq!(sent.device_key, spki);
        assert_eq!(
            crate::ecdsa::der_to_raw(&sent.signature, 32),
            Some(vec![7u8; 64]),
            "the host reads DER, WebCrypto writes raw"
        );
        assert!(signing_message().is_empty());
        assert!(auth_response(&[7; 64]).is_none(), "spent");
    }

    /// The pairing request is signed over the bytes the host checks, and only that signature
    /// sends it: an `AuthResponse` can't spend it, and it can't be sent twice.
    #[test]
    fn a_pairing_request_carries_its_signature() {
        let spki = b"a device key".as_slice();
        load(spki, [0x42; 32]);
        assert!(pair_begin("1234", "Browser"));
        assert_eq!(phase(), Cred::NeedsSignature);
        let signed = signing_message();
        assert!(
            auth_response(&[7; 64]).is_none(),
            "a pairing signature is no session one"
        );
        assert!(pair_request(&[7; 65]).is_none(), "no key signs 65 bytes");

        let req = body::<PairRequest>(&pair_request(&[7; 64]).unwrap());
        assert_eq!(
            signed,
            pair_signed_message(&[0x42; 32], &req.spake_a, &req.name),
            "both sides must sign the same bytes"
        );
        assert_eq!(
            crate::ecdsa::der_to_raw(&req.device_sig, 32),
            Some(vec![7u8; 64]),
            "the host reads DER, WebCrypto writes raw"
        );
        assert_eq!((req.device_key.as_slice(), phase()), (spki, Cred::Pairing));
        assert!(pair_request(&[7; 64]).is_none(), "spent");
    }

    /// A name past the wire's cap is cut on a char boundary before it is signed, so the host
    /// decodes the request and checks the signature over the name it got.
    #[test]
    fn a_long_name_is_cut_before_it_is_signed() {
        load(b"a device key", [0x42; 32]);
        let long = format!("{}\u{00fc}", "x".repeat(HELLO_NAME_MAX - 1));
        assert!(pair_begin("1234", &long));
        let signed = signing_message();
        let req = body::<PairRequest>(&pair_request(&[7; 64]).unwrap());
        assert_eq!(req.name, "x".repeat(HELLO_NAME_MAX - 1));
        assert_eq!(
            signed,
            pair_signed_message(&[0x42; 32], &req.spake_a, &req.name)
        );
    }

    /// A session challenge can't take over a pairing that waits on its signature.
    #[test]
    fn a_challenge_during_pairing_is_ignored() {
        load(b"a device key", [0x42; 32]);
        assert!(pair_begin("1234", "Browser"));
        let signed = signing_message();
        on_challenge(&[0x99; 32]);
        assert_eq!(signing_message(), signed);
        assert!(pair_request(&[7; 64]).is_some());
    }

    /// An ML-DSA-87 key and signature fit the frame whole, and the signature crosses as it is.
    #[test]
    fn an_mldsa87_response_fits_its_frame() {
        let spki = vec![0x30; 2614];
        load(&spki, [0x42; 32]);
        on_challenge(&[0x99; 32]);
        let frame = auth_response(&[7; 4627]).unwrap();
        let sent = body::<AuthResponse>(&frame);
        assert_eq!((sent.device_key, sent.signature), (spki, vec![7; 4627]));
    }

    /// Resetting or re-binding clears any unfinished challenge or pairing state so a later
    /// `AuthChallenge` is accepted and never consumes a stale `PairRequest`.
    #[test]
    fn reset_and_rebind_clear_stale_pairing_and_challenge_state() {
        let spki = b"a device key";
        let host_fp = [0x42u8; 32];
        load(spki, host_fp);
        assert!(pair_begin("1234", "Browser"));
        assert_eq!(phase(), Cred::NeedsSignature);

        reset();
        assert_eq!(phase(), Cred::Ready);
        on_challenge(&[0x55; 32]);
        assert!(
            pair_request(&[7; 64]).is_none(),
            "stale pair_req was cleared"
        );
        assert!(
            auth_response(&[7; 64]).is_some(),
            "auth challenge signs cleanly"
        );

        // Same guarantee through `pf_device_set` when a previous pairing was interrupted.
        assert!(pair_begin("1234", "Browser"));
        assert_eq!(
            unsafe { pf_device_set(spki.as_ptr(), spki.len() as u32, host_fp.as_ptr()) },
            1
        );
        assert_eq!(phase(), Cred::Ready);
        on_challenge(&[0x66; 32]);
        assert!(pair_request(&[7; 64]).is_none());
        assert!(auth_response(&[7; 64]).is_some());
    }
}

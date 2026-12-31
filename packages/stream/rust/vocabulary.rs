//! Core's wire vocabulary as the page reads it. The page compares a close by core's token, never
//! by its number, and words a refusal by the message `reject_<token>`. What a close means for the
//! session is core's end class. The page names a pad's kind by core's name, and core gives the
//! byte the wire carries. Each frame a host may send that the page skips is listed in
//! [`NOT_READ`].

use punktfunk_core::client::{end_class, PunktfunkEndReason};
use punktfunk_core::config::GamepadPref;
use punktfunk_core::quic::v2::features::FeatureSet;
use punktfunk_core::quic::v2::registry as reg;
use punktfunk_core::quic::{PATH_SHRANK_CLOSE_CODE, QUIT_CLOSE_CODE};
use punktfunk_core::reject::RejectReason;

/// Feature flags advertised in `ClientHello`.
///
/// - `PROFILES`: this page follows a `Redirect` to the seat a door sends it to.
/// - `HOST_LOAD`: the overlay shows the host's CPU and GPU load.
/// - `FRAME_REPORT` + `HOST_DECIDES`: let the host drive Automatic bitrate from frame reports
///   without a shared clock.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub fn hello_features(unlock: bool, prompts: bool) -> FeatureSet {
    let mut features = FeatureSet::default()
        .with(reg::FEATURE_PROFILES)
        .with(reg::FEATURE_HOST_LOAD)
        .with(reg::FEATURE_FRAME_REPORT)
        .with(reg::FEATURE_HOST_DECIDES);
    if unlock || prompts {
        features = features.with(reg::FEATURE_PROFILE_UNLOCK);
    }
    // Announced here, sent by `pf_cred_signed`.
    if unlock {
        features = features.with(reg::FEATURE_UNLOCK_FOLLOWS);
    }
    features
}

/// Core's stable token for close `code`: a refusal's [`RejectReason::as_str`], `quit` and
/// `path-shrank` for the two stream codes, empty for a code core does not name.
fn close_token(code: u32) -> &'static str {
    match code {
        QUIT_CLOSE_CODE => "quit",
        PATH_SHRANK_CLOSE_CODE => "path-shrank",
        _ => RejectReason::from_close_code(code).map_or("", RejectReason::as_str),
    }
}

/// Where the bytes of `code`'s token start. They are static, so the pointer stays valid.
#[unsafe(no_mangle)]
pub extern "C" fn pf_close_token_ptr(code: u32) -> *const u8 {
    close_token(code).as_ptr()
}

/// How many bytes `code`'s token has; `0` for a code core does not name.
#[unsafe(no_mangle)]
pub extern "C" fn pf_close_token_len(code: u32) -> u32 {
    close_token(code).len() as u32
}

/// Core's class ([`end_class`]) for a session that close `code` ended, as its byte. A `code`
/// below 0 is a carrier that failed: no host sent it, and the link was lost.
#[unsafe(no_mangle)]
pub extern "C" fn pf_close_class(code: i32) -> u32 {
    let code = u32::try_from(code).ok();
    let typed = code.and_then(RejectReason::from_close_code);
    end_class(PunktfunkEndReason::from_close_code(code), typed) as u32
}

/// The close a player's quit sends: the host ends the title and drops its display at once.
#[unsafe(no_mangle)]
pub extern "C" fn pf_quit_close_code() -> u32 {
    QUIT_CLOSE_CODE
}

/// The wire byte of the pad kind core calls `name` ([`GamepadPref::from_name`]); Xbox 360, which
/// every game reads, for a name core does not know.
fn pad_byte(name: &str) -> u8 {
    GamepadPref::from_name(name)
        .unwrap_or(GamepadPref::Xbox360)
        .to_u8()
}

/// [`pad_byte`] of the name `len` bytes at `ptr`: what `pf_gamepad_arrival` and the console's
/// `pref` take.
///
/// # Safety
/// `ptr` must point to `len` readable bytes for this call, or be null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_pad_kind(ptr: *const u8, len: u32) -> u32 {
    if ptr.is_null() {
        return u32::from(pad_byte(""));
    }
    // SAFETY: the caller guarantees `len` readable bytes at `ptr` for this call.
    let name = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
    u32::from(pad_byte(std::str::from_utf8(name).unwrap_or_default()))
}

/// The frames a host may send a client that `session::on_frame` skips, each under its reason.
/// Only the test reads it: the dispatch skips a frame by having no arm for it.
#[cfg(test)]
const NOT_READ: &[u64] = &[
    // The `ServerHello` carries the first; later ones follow features the page does not offer.
    reg::MSG_STREAM_CONFIG,
    // Sent only under `FEATURE_AUDIO_EPOCH`, which the page does not offer.
    reg::MSG_AUDIO_CONFIG,
    // Sent only under `FEATURE_SCREENS`: the page shows one screen.
    reg::MSG_SCREEN_LAYOUT,
    // The answer to a probe request, which the page never sends.
    reg::MSG_PROBE_RESULT,
    // The page has no line for a session the host muted.
    reg::MSG_AUDIO_STATE,
    // The page does not say which player a pad is.
    reg::MSG_PAD_SLOTS,
    // The host changes the shard size only on its UDP plane, never over WebTransport.
    reg::MSG_SHARD_PAYLOAD_CHANGED,
    // The answer to a clock probe, which the page never sends.
    reg::MSG_CLOCK_ECHO,
    // The page has no start line yet.
    reg::MSG_START_STATUS,
    // Sent only under `FEATURE_LIVE_CAPS`, which the page does not offer.
    reg::MSG_SESSION_CAPS,
    // The page has no line for a clipboard the host keeps to itself.
    reg::MSG_CLIP_STATE,
    // Sent only under `FEATURE_PAD_WRITES`, which the page does not offer.
    reg::MSG_PAD_FEATURE,
    // On a transfer stream, and the page opens none: it sends and takes no files.
    reg::MSG_FILE_ANSWER,
    reg::MSG_FILE_ASK,
    reg::MSG_FILE_TELL,
    reg::MSG_FILE_ENTRY,
    // The answer to a drag ask, which the page never sends.
    reg::MSG_DRAG_FILES,
];

#[cfg(test)]
mod tests {
    use super::*;
    use punktfunk_core::quic::APP_EXITED_CLOSE_CODE;
    use reg::{frames_read_in, Reader, FRAMES};
    use serde_json::Value;

    #[test]
    fn every_close_core_names_reads_as_its_token() {
        for &r in RejectReason::ALL {
            let token = close_token(r.close_code());
            assert_eq!(RejectReason::from_token(token), Some(r), "{r:?}");
        }
        assert_eq!(close_token(QUIT_CLOSE_CODE), "quit");
        assert_eq!(close_token(PATH_SHRANK_CLOSE_CODE), "path-shrank");
        assert_eq!(close_token(0), "");
        assert_eq!(close_token(u32::MAX), "");
    }

    /// `session-end-vectors.json` of the Punktfunk checkout Cargo resolved for this crate.
    fn session_end_vectors() -> Value {
        let run = std::process::Command::new(env!("CARGO"))
            .args(["metadata", "--format-version", "1", "--locked"])
            .output()
            .expect("cargo runs");
        let meta: Value = serde_json::from_slice(&run.stdout).expect("cargo metadata");
        let packages = meta["packages"].as_array().expect("packages");
        let core = packages.iter().find(|p| p["name"] == "punktfunk-core");
        let manifest = core.expect("core is a dependency")["manifest_path"].as_str();
        let file = std::path::Path::new(manifest.expect("a path"))
            .ancestors()
            .map(|dir| dir.join("clients/shared/session-end-vectors.json"))
            .find(|f| f.exists())
            .expect("the checkout holds the file");
        serde_json::from_slice(&std::fs::read(file).expect("readable")).expect("JSON")
    }

    /// Every shared class case, by the close code the page hears it as.
    #[test]
    fn every_shared_class_case_reads_from_its_close_code() {
        let file = session_end_vectors();
        let cases = file["class_cases"].as_array().expect("class_cases");
        assert!(!cases.is_empty());
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let code = match (case["reject"].as_str(), case["reason"].as_str()) {
                (Some(token), _) => {
                    RejectReason::from_token(token).expect(name).close_code() as i32
                }
                (None, Some("game-exited")) => APP_EXITED_CLOSE_CODE as i32,
                (None, Some("host-ended")) => 0,
                (None, Some("host-error")) => 1,
                (None, Some("lost")) => -1,
                // No close came yet, or the page made it: the page classes neither.
                (None, Some("none" | "local")) => continue,
                other => panic!("{name}: {other:?}"),
            };
            let want = &file["classes"][case["expect"].as_str().expect("expect")];
            assert_eq!(want.as_u64(), Some(pf_close_class(code).into()), "{name}");
        }
        let shrunk = pf_close_class(PATH_SHRANK_CLOSE_CODE as i32);
        assert_eq!(shrunk, pf_close_class(-1), "a redial heals it");
    }

    #[test]
    fn a_pad_name_reads_as_its_kind_byte() {
        for &(name, byte) in &[
            ("xbox360", 1),
            ("dualsense", 2),
            ("xboxone", 3),
            ("dualshock4", 4),
            ("steamcontroller", 5),
            ("steamdeck", 6),
            ("dualsenseedge", 7),
            ("switchpro", 8),
        ] {
            assert_eq!(pad_byte(name), byte, "{name}");
        }
        assert_eq!(pad_byte("a pad from a newer page"), 1, "Xbox 360");
    }

    #[test]
    fn hello_features_offer_host_decides_and_frame_report() {
        let base = hello_features(false, false);
        assert!(base.has(reg::FEATURE_PROFILES));
        assert!(base.has(reg::FEATURE_HOST_LOAD));
        assert!(base.has(reg::FEATURE_FRAME_REPORT));
        assert!(base.has(reg::FEATURE_HOST_DECIDES));
        assert!(!base.has(reg::FEATURE_PROFILE_UNLOCK));
        assert!(!base.has(reg::FEATURE_UNLOCK_FOLLOWS));

        let prompt = hello_features(false, true);
        assert!(prompt.has(reg::FEATURE_PROFILE_UNLOCK));
        assert!(!prompt.has(reg::FEATURE_UNLOCK_FOLLOWS));

        let unlock = hello_features(true, false);
        assert!(unlock.has(reg::FEATURE_PROFILE_UNLOCK));
        assert!(unlock.has(reg::FEATURE_UNLOCK_FOLLOWS));
    }

    /// Every frame core's table says a client reads is read by the page's dispatch or listed in
    /// [`NOT_READ`], and none is both.
    #[test]
    fn the_page_reads_or_lists_every_frame_a_host_sends() {
        let mut read = frames_read_in(include_str!("session.rs"));
        // The two frames that open a clipboard stream.
        read.extend(frames_read_in(include_str!("clipboard.rs")));
        for &(name, ty, _, reader) in FRAMES {
            let skipped = NOT_READ.contains(&ty);
            assert!(!(read.contains(&ty) && skipped), "{name}: read and listed");
            assert_eq!(
                read.contains(&ty) || skipped,
                matches!(reader, Reader::Client | Reader::Both),
                "{name}: the table says {reader:?}"
            );
        }
    }
}

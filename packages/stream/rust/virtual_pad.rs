//! Virtual on-screen controller WASM exports, backed directly by `pf_client_core::virtual_pad`.
//!
//! Layout geometry, tweak clamping, D-pad angle sectors, stick deadzone/travel, and trigger pull
//! all come from the exact same Rust implementation that mobile clients can share, so web and
//! mobile virtual pads never drift.

use pf_client_core::virtual_pad::{
    dpad_bits, pad_controls_for, parse_pad_config, stick_wire, trigger_wire,
};
use std::cell::RefCell;

thread_local! {
    /// Serialized JSON of the most recent [`pf_vpad_layout`] call, read via [`pf_vpad_layout_ptr`].
    static LAYOUT_JSON: RefCell<String> = const { RefCell::new(String::new()) };
}

/// Compute laid-out controls for `PadConfig` JSON at `cfg_ptr..cfg_ptr+cfg_len` on a logical
/// layer `w` × `h`. Returns the byte length of the JSON array stored at [`pf_vpad_layout_ptr`].
///
/// # Safety
/// `cfg_ptr` must be null or point to `cfg_len` readable UTF-8 bytes for the duration of the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pf_vpad_layout(
    cfg_ptr: *const u8,
    cfg_len: u32,
    w: f32,
    h: f32,
) -> u32 {
    let json = if cfg_ptr.is_null() || cfg_len == 0 {
        ""
    } else {
        // SAFETY: caller guarantees `cfg_len` readable bytes at `cfg_ptr`.
        let bytes = unsafe { std::slice::from_raw_parts(cfg_ptr, cfg_len as usize) };
        std::str::from_utf8(bytes).unwrap_or("")
    };
    let cfg = parse_pad_config(json);
    let controls = pad_controls_for(&cfg, w, h);
    let encoded = serde_json::to_string(&controls).unwrap_or_else(|_| "[]".to_string());
    let len = encoded.len() as u32;
    LAYOUT_JSON.with(|buf| *buf.borrow_mut() = encoded);
    len
}

/// Pointer to the UTF-8 JSON bytes written by the last [`pf_vpad_layout`] call.
#[unsafe(no_mangle)]
pub extern "C" fn pf_vpad_layout_ptr() -> *const u8 {
    LAYOUT_JSON.with(|buf| buf.borrow().as_ptr())
}

/// Eight-way D-pad button bitmask for a finger offset `(dx, dy)` from centre (screen `+y` down).
#[unsafe(no_mangle)]
pub extern "C" fn pf_vpad_dpad(dx: f32, dy: f32, dead: f32) -> u32 {
    dpad_bits(dx, dy, dead)
}

/// Analogue stick wire pair packed into `u32`: low 16 bits = `x as i16`, high 16 bits = `y as i16`
/// (`+y` up).
#[unsafe(no_mangle)]
pub extern "C" fn pf_vpad_stick(dx: f32, dy: f32, radius: f32, dead: f32) -> u32 {
    let (x, y) = stick_wire(dx, dy, radius, dead);
    u32::from(x as u16) | (u32::from(y as u16) << 16)
}

/// Trigger pull value `0..=255` for vertical position `y` inside a pill of height `h`.
#[unsafe(no_mangle)]
pub extern "C" fn pf_vpad_trigger(y: f32, h: f32) -> u32 {
    u32::from(trigger_wire(y, h))
}

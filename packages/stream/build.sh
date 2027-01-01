#!/usr/bin/env bash
# Build the wasm module for `@punktfunk/stream`.
#
#   ./build.sh [--release]
#
# Emits `wasm/punktfunk-client-web.js` (an ES module) and `wasm/punktfunk_client_web.wasm`, which
# the engine imports lazily and tsdown packages. Needs an activated emsdk on PATH (`emcc`) and
# the `wasm32-unknown-emscripten` Rust target. README.md has the emsdk pin and why Skia is built
# rather than downloaded here.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# This crate is its own workspace, so the target directory is beside the manifest rather than at
# a monorepo root. `CARGO_TARGET_DIR` still wins if the caller sets one.
target="${CARGO_TARGET_DIR:-$here/target}"
profile="debug"
cargo_profile=()
if [ "${1:-}" = "--release" ]; then profile="release"; cargo_profile=(--release); fi

# --- TypeScript ---------------------------------------------------------------------------
#
# Before cargo, not after: `build/pf-glue.js` is an INPUT to the link — emscripten reads it with
# `--js-library`. Everything else tsc emits is the page, copied into `dist/` at the end.
echo "==> tsc (the glue)"
rm -rf "$here/build"
npm --prefix "$here" run --silent build:glue

command -v emcc >/dev/null || {
  echo "emcc not on PATH: source your emsdk's emsdk_env.sh first (README.md pins the version)" >&2
  exit 1
}
: "${EMSDK:?set EMSDK to your emsdk root — skia-bindings reads it to find the sysroot}"

# --- Skia -------------------------------------------------------------------------------------
#
# 🛑 rust-skia's own wasm archives cannot be used here. They are — 0.99.0 and 0.158.0 alike —
# compiled for EMSCRIPTEN exception handling, while Rust's `wasm32-unknown-emscripten` std has
# used WASM exception handling since 1.87. The two cannot be linked: with the prebuilt the link
# ends in `undefined symbol: emscripten_longjmp`, and stripping rustc's `-fwasm-exceptions` to
# meet it halfway ends in `undefined symbol: __cpp_exception` from libstd instead. `EMCC_CFLAGS`
# below is what puts Skia on Rust's side of that line.
#
# That archive is published and pinned here by its SHA-256, the pin punktfunk's
# ci/skia-binaries.sh holds too. A build downloads it into the cache and uses a cached copy only
# when the digest matches; skia-bindings itself is pointed at that local file, never at a URL. A key
# nobody published 404s, and skia-bindings then builds from source (30+ minutes). That build is
# packed into `$cache/built/`, which later builds reuse. To publish it, pin its key and digest
# here and in ci/skia-binaries.sh.
skia_version="0.158.0"
skia_key="92f4495fa0fd94959e3b-wasm32-unknown-emscripten-ganesh-gl-jpegd-jpege-pdf-textlayout"
skia_sha="a64815c995701c7491f0d0492666b5c9557777da64ffbd9529681831ca05fd50"
cache="${PF_SKIA_WASM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/punktfunk/skia-wasm}"
archive="$cache/skia-binaries-$skia_key.tar.gz"

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# A newer skia-bindings wants an archive nobody pinned.
if ! grep -A1 '^name = "skia-bindings"$' "$here/Cargo.lock" | grep -qx "version = \"$skia_version\""; then
  echo "Cargo.lock no longer resolves skia-bindings $skia_version: update skia_version, skia_key and skia_sha here and in ci/skia-binaries.sh" >&2
  exit 1
fi

if [ -f "$archive" ] && [ "$(sha256 "$archive")" != "$skia_sha" ]; then
  echo "$archive is not the pinned Skia archive; moved to $archive.rejected" >&2
  mv "$archive" "$archive.rejected"
fi
if [ ! -f "$archive" ]; then
  mkdir -p "$cache"
  # Not inline in `${…:-…}`: the `}` of `{key}` would end the expansion there.
  published="https://git.unom.io/api/packages/unom/generic/skia-binaries/$skia_version/skia-binaries-{key}.tar.gz"
  url="${SKIA_BINARIES_URL:-$published}"
  url="${url//\{key\}/$skia_key}"
  echo "==> $url"
  fetched=0
  # `000` is what curl reports for a `file://` URL it read.
  code="$(curl -sSL --retry 3 --retry-all-errors -o "$archive.part" -w '%{http_code}' "$url")" || fetched=$?
  if [ "$fetched" -eq 0 ] && [ "$code" = 404 ]; then
    rm -f "$archive.part"
    echo "no Skia archive is published for this key; $cache/built or a source build supplies it" >&2
  elif [ "$fetched" -eq 0 ] && { [ "$code" = 200 ] || [ "$code" = 000 ]; } &&
    [ -f "$archive.part" ] && [ "$(sha256 "$archive.part")" = "$skia_sha" ]; then
    mv "$archive.part" "$archive"
  else
    rm -f "$archive.part"
    echo "couldn't fetch the pinned Skia archive from $url (curl $fetched, HTTP $code, want sha256 $skia_sha)" >&2
    exit 1
  fi
fi
# With no verified archive this names a file that exists only after an earlier source build.
if [ -f "$archive" ]; then
  export SKIA_BINARIES_URL="file://$cache/skia-binaries-{key}.tar.gz"
else
  export SKIA_BINARIES_URL="file://$cache/built/skia-binaries-{key}.tar.gz"
fi
# Match what rustc emits for this target. Applies to every emcc the build runs, which is what we
# want here: Skia's objects and ours must agree about exceptions.
export EMCC_CFLAGS="${EMCC_CFLAGS:-} -fwasm-exceptions"

link=(
  # rustc drives `emcc`, not `em++`, so nothing pulls libc++ in — and Skia is C++. Without this
  # the link ends in pages of `undefined symbol: operator new(unsigned long)` from skparagraph.
  -C link-arg=-sDEFAULT_TO_CXX=1
  # `MODULARIZE` so the page starts the module once it has sized the canvas, not on script parse.
  -C link-arg=-sMODULARIZE=1
  -C link-arg=-sEXPORT_NAME=PunktfunkWeb
  # An ES module with a default-exported factory, not a classic script defining a global. That
  # is what lets a bundler import the glue like any other module and treat the `.wasm` it
  # locates through `import.meta.url` as an asset — the difference between a library and a
  # file someone has to copy next to their page.
  -C link-arg=-sEXPORT_ES6=1
  # Browser only. Drops the Node branches (`createRequire`, `fs` reads), which a bundler would
  # otherwise flag as unresolved and which this module has no use for.
  -C link-arg=-sENVIRONMENT=web
  # What makes `GL.createContext({majorVersion: 2})` in pf-glue.js legal, and what supplies the
  # GLES3 entry points Skia's WebGL interface assembles itself from (`emscripten_glGetStringi` …).
  -C link-arg=-sMAX_WEBGL_VERSION=2
  -C link-arg=-sMIN_WEBGL_VERSION=2
  # The shell's glyph atlases and poster decodes are not bounded at start-up; plan §5.5 turns the
  # ceiling into a measurement rather than a guess.
  -C link-arg=-sALLOW_MEMORY_GROWTH=1
  # 64 KB is emscripten's default and far too little for Rust: a session's state is large,
  # and an overflow surfaces as `Out of bounds memory access` from any export, not as a
  # stack error, which is a miserable thing to debug.
  -C link-arg=-sSTACK_SIZE=4MB
  # Every `_pf_*` the page calls, the ring's included: `src/carrier/feed.ts` writes datagrams
  # into it.
  -C link-arg=-sEXPORTED_FUNCTIONS=_main,_pf_start,_pf_frame,_pf_key,_pf_console_text,_pf_console_pointer,_pf_console_pad,_pf_console_phase,_pf_console_unlock,_pf_console_state,_pf_console_leave_out,_pf_console_push,_pf_console_art,_pf_console_avatar,_pf_console_font,_pf_rx_base,_pf_rx_stride,_pf_rx_claim,_pf_rx_commit,_pf_rx_lost,_pf_rx_dropped,_pf_net_blast,_pf_net_drain,_pf_wt_close,_pf_wt_ctl_open,_pf_ctl_recv,_pf_uni_recv,_pf_clip_enable,_pf_clip_offer,_pf_clip_ask,_pf_clip_answer,_pf_clip_head,_pf_session_hello,_pf_session_unlock,_pf_session_prompts,_pf_session_pending,_pf_session_codecs,_pf_session_pump,_pf_session_phase,_pf_session_frames,_pf_device_init,_pf_device_set,_pf_device_sign,_pf_device_fingerprint_hex,_pf_cred_phase,_pf_cred_sign_ptr,_pf_cred_sign_len,_pf_cred_signed,_pf_pair_begin,_pf_input,_pf_gamepad,_pf_gamepad_arrival,_pf_gamepad_remove,_pf_audio_frames,_pf_audio_lost,_pf_session_audio_channels,_pf_session_audio,_pf_session_audio_layout,_pf_mic_send,_pf_session_access_seq,_pf_session_access_grants,_pf_session_access_secs,_pf_session_reset,_pf_session_reconfigure,_pf_hud_decoded,_pf_hud_presented,_pf_gate_decoded,_pf_gate_no_output,_pf_request_keyframe,_pf_hud_battery,_pf_hud_drain,_pf_hud_quality,_pf_video_decoder,_pf_hud_panel,_pf_hud_panel_ptr,_pf_session_host_caps,_pf_cursor_render,_pf_cursor_serial,_pf_cursor_flags,_pf_close_token_ptr,_pf_close_token_len,_pf_close_class,_pf_quit_close_code,_pf_pad_kind,_malloc,_free,_pf_session_external_video,_pf_hud_rtp,_pf_session_display_mm,_pf_session_stamp_error_us,_pf_handover_begin,_pf_handover_recv,_pf_handover_adopt,_pf_handover_cancel,_pf_clock_probe,_pf_vpad_layout,_pf_vpad_layout_ptr,_pf_vpad_dpad,_pf_vpad_stick,_pf_vpad_trigger
  # `stringToNewUTF8` is how the page hands a string across; `HEAPU8` is emscripten's view of
  # wasm memory, which `src/carrier/feed.ts` writes datagrams into.
  -C link-arg=-sEXPORTED_RUNTIME_METHODS=stringToNewUTF8,HEAPU8
  -C link-arg=--js-library -C "link-arg=$here/build/pf-glue.js"
)

# `cargo rustc`, not `cargo build`: these are link settings for the page's module alone. Passing
# them through `EMCC_CFLAGS` would also reach the `SIDE_MODULE` link of punktfunk-core's cdylib
# (its `[lib] crate-type` carries one for the Swift/Kotlin embedders), which fails on `_main`.
echo "==> cargo rustc (${profile})"
cargo rustc --manifest-path "$here/Cargo.toml" --target wasm32-unknown-emscripten \
  ${cargo_profile[@]+"${cargo_profile[@]}"} -- "${link[@]}"

# Pack a Skia that was built from source, so the next build skips that build once the registry
# answers 404 for its key; a fetch that fails any other way still ends the build. skia-bindings renames
# `lib*.wasm.a` to `lib*.a` on import, so the archive has to carry both spellings.
built="$(ls -td "$target"/wasm32-unknown-emscripten/"$profile"/build/skia-bindings-*/out/skia 2>/dev/null | head -1)"
packed="$cache/built/skia-binaries-$(cat "$built/key.txt" 2>/dev/null || echo "$skia_key").tar.gz"
if [ ! -f "$archive" ] && [ ! -f "$packed" ] && [ -n "$built" ]; then
  echo "==> caching the Skia build as $packed"
  mkdir -p "$cache/built"
  work="$(mktemp -d)"
  mkdir -p "$work/skia-binaries"
  cp "$built"/bindings.rs "$built"/key.txt "$built"/tag.txt "$built"/LICENSE_SKIA "$work/skia-binaries/" 2>/dev/null || true
  for a in "$built"/lib*.a; do
    case "$a" in *.wasm.a) continue;; esac
    cp "$a" "$work/skia-binaries/"
    cp "$a" "$work/skia-binaries/$(basename "${a%.a}").wasm.a"
  done
  tar czf "$packed.tmp" -C "$work" skia-binaries
  mv "$packed.tmp" "$packed"
  rm -rf "$work"
  echo "    sha256 $(sha256 "$packed")"
fi

# --- The module ---------------------------------------------------------------------------
#
# The emitted JS asks for the underscored wasm name rustc gave the linker; cargo only renames
# the `.js`. Both land in `wasm/` under the names the module actually looks for, where the
# engine's dynamic import finds the glue and the glue's `new URL(…, import.meta.url)` finds the
# binary. tsdown keeps that chunk separate; the `.wasm` is copied beside it into `dist/` by the
# `build:lib` step's postbuild below, so a consumer's bundler sees the same relative layout.
wasm="$here/wasm"
mkdir -p "$wasm"
cp "$target/wasm32-unknown-emscripten/$profile/punktfunk-client-web.js" "$wasm/"
cp "$target/wasm32-unknown-emscripten/$profile/punktfunk_client_web.wasm" "$wasm/"
echo "==> $wasm"
ls -la "$wasm"

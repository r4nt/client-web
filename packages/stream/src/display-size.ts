// Synthetic display dimensions (in millimetres) derived from `devicePixelRatio`, so the host
// scales its virtual desktop to match the browser's OS display scale without any wire change.
//
// Mirrors `pf-vdisplay`'s `panel_scale::for_panel` rule:
// - diagonal >= 20 in uses DESK_DPI (110 PPI = 100%)
// - diagonal < 20 in uses NEAR_DPI (135 PPI = 100%)
// - scale <= 1.0 returns null (host stays at 1.0x)

const MM_PER_INCH = 25.4;
const DESK_FROM_INCHES = 20;
const DESK_DPI = 110;
const NEAR_DPI = 135;
const MAX_MM = 0xffff;

/**
 * Synthesize `(widthMm, heightMm)` for a stream of `widthPx` × `heightPx` that should be scaled
 * by `scale` on the host. Returns `null` when `scale <= 1` or any input is non-positive /
 * non-finite, leaving the host unscaled.
 */
export function syntheticDisplayMm(
  widthPx: number,
  heightPx: number,
  scale: number,
): [number, number] | null {
  if (
    !Number.isFinite(widthPx) ||
    !Number.isFinite(heightPx) ||
    !Number.isFinite(scale) ||
    widthPx <= 0 ||
    heightPx <= 0 ||
    scale <= 1
  ) {
    return null;
  }
  const mmAt = (dpi: number): [number, number] => [
    Math.min(MAX_MM, Math.max(1, Math.round((widthPx * MM_PER_INCH) / dpi))),
    Math.min(MAX_MM, Math.max(1, Math.round((heightPx * MM_PER_INCH) / dpi))),
  ];
  const desk = mmAt(DESK_DPI * scale);
  if (Math.hypot(desk[0], desk[1]) / MM_PER_INCH >= DESK_FROM_INCHES) {
    return desk;
  }
  return mmAt(NEAR_DPI * scale);
}

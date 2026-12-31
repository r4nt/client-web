// On-screen virtual controller overlay (`design/touch-client-overlay.md` §4).
//
// Layout geometry and input math come directly from `pf-client-core::virtual_pad` compiled into
// wasm, so web and mobile clients share one exact layout, preset set, and `PadConfig` schema.
// Between controls the layer is `pointer-events: none` so touches fall through to the stream
// canvas underneath (trackpad/direct tap-to-click keeps working beside the controller).

import {
  PAD_CONSTANTS,
  type PadConfig,
  type PadControl,
  type VirtualPadState,
  ZERO_PAD_STATE,
} from "@punktfunk/stream";
import { type JSX, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Actions } from "./types.ts";

/** Visual palette matching `VirtualPadLayer.swift`. */
const FILL = "rgba(255, 255, 255, 0.16)";
const FILL_STICK = "rgba(255, 255, 255, 0.12)";
const FILL_ON = "rgba(255, 255, 255, 0.55)";
const EDGE = "rgba(255, 255, 255, 0.75)";
const STROKE_W = 1.5;
const STROKE_INSET = STROKE_W / 2;

const DPAD_UP = 0x0001;
const DPAD_DOWN = 0x0002;
const DPAD_LEFT = 0x0004;
const DPAD_RIGHT = 0x0008;

const AXIS_LS_X = 0;
const AXIS_LS_Y = 1;
const AXIS_RS_X = 2;
const AXIS_RS_Y = 3;
const AXIS_LT = 4;

/** Optional light haptic tick on supported mobile browsers (Android Chrome). */
function hapticTick(): void {
  try {
    navigator.vibrate?.(8);
  } catch {
    // Ignore when blocked or unsupported.
  }
}

export interface ControlVisualState {
  heldBits?: number;
  knobX?: number;
  knobY?: number;
  pull?: number;
  active?: boolean;
}

/**
 * Pure visual renderer for one `PadControl`, shared by `VirtualPadOverlay` and `PadLayoutEditor`
 * so the editor shows identical pixels to the live stream.
 */
export function PadControlVisual({
  control,
  scale,
  opacity,
  state,
}: {
  control: PadControl;
  scale: number;
  opacity: number;
  state?: ControlVisualState | undefined;
}): JSX.Element {
  const w = Math.max(1, control.rect.w * scale);
  const h = Math.max(1, control.rect.h * scale);
  const active = state?.active ?? false;
  const alpha = active ? Math.min(1, opacity + 0.35) : opacity;
  const held = state?.heldBits ?? 0;

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      className="block select-none overflow-visible"
      style={{ opacity: alpha }}
      aria-hidden="true"
    >
      {control.kind.type === "buttons" &&
        control.kind.discs.map((d) => {
          const cx = d.cx * scale;
          const cy = d.cy * scale;
          const r = Math.max(1, d.r * scale - STROKE_INSET);
          const pressed = (held & d.bit) !== 0;
          return (
            <g key={d.bit}>
              <circle cx={cx} cy={cy} r={r} fill={pressed ? FILL_ON : FILL} stroke={EDGE} strokeWidth={STROKE_W} />
              <text
                x={cx}
                y={cy}
                fill="#ffffff"
                fontSize={d.r * scale * 0.7}
                fontWeight="700"
                textAnchor="middle"
                dominantBaseline="central"
              >
                {d.glyph}
              </text>
            </g>
          );
        })}

      {control.kind.type === "dpad" && (() => {
        const minSide = Math.min(w, h);
        const s = Math.max(2, minSide - 2 * STROKE_INSET);
        const arm = s * 0.34;
        const c = minSide / 2;
        const rx = arm / 4;
        const reach = Math.max(0, c - arm / 2 - STROKE_INSET);
        return (
          <g>
            <rect x={c - arm / 2} y={STROKE_INSET} width={arm} height={s} rx={rx} fill={FILL} stroke={EDGE} strokeWidth={STROKE_W} />
            <rect x={STROKE_INSET} y={c - arm / 2} width={s} height={arm} rx={rx} fill={FILL} stroke={EDGE} strokeWidth={STROKE_W} />
            {(held & DPAD_UP) !== 0 && (
              <rect x={c - arm / 2} y={STROKE_INSET} width={arm} height={reach} rx={rx} fill={FILL_ON} />
            )}
            {(held & DPAD_DOWN) !== 0 && (
              <rect x={c - arm / 2} y={c + arm / 2} width={arm} height={reach} rx={rx} fill={FILL_ON} />
            )}
            {(held & DPAD_LEFT) !== 0 && (
              <rect x={STROKE_INSET} y={c - arm / 2} width={reach} height={arm} rx={rx} fill={FILL_ON} />
            )}
            {(held & DPAD_RIGHT) !== 0 && (
              <rect x={c + arm / 2} y={c - arm / 2} width={reach} height={arm} rx={rx} fill={FILL_ON} />
            )}
          </g>
        );
      })()}

      {control.kind.type === "stick" && (() => {
        const cx = w / 2;
        const cy = h / 2;
        const r = PAD_CONSTANTS.stickRadius * scale * control.sc;
        const k = PAD_CONSTANTS.stickKnobRadius * scale * control.sc;
        const kx = state?.knobX ?? 0;
        const ky = state?.knobY ?? 0;
        return (
          <g>
            <circle cx={cx} cy={cy} r={r} fill={FILL_STICK} stroke={EDGE} strokeWidth={STROKE_W} />
            <circle cx={cx + kx} cy={cy + ky} r={k} fill={FILL_ON} />
          </g>
        );
      })()}

      {control.kind.type === "trigger" && (() => {
        const pw = Math.max(2, w - 2 * STROKE_INSET);
        const ph = Math.max(2, h - 2 * STROKE_INSET);
        const rx = pw / 2;
        const pull = state?.pull ?? 0;
        const clipId = `pf-vpad-trig-${control.id}`;
        const label = control.kind.axis === AXIS_LT ? "LT" : "RT";
        return (
          <g>
            <defs>
              <clipPath id={clipId}>
                <rect x={STROKE_INSET} y={STROKE_INSET} width={pw} height={ph} rx={rx} />
              </clipPath>
            </defs>
            <rect x={STROKE_INSET} y={STROKE_INSET} width={pw} height={ph} rx={rx} fill={FILL} />
            {pull > 0 && <rect x={0} y={0} width={w} height={h * pull} fill={FILL_ON} clipPath={`url(#${clipId})`} />}
            <rect x={STROKE_INSET} y={STROKE_INSET} width={pw} height={ph} rx={rx} fill="none" stroke={EDGE} strokeWidth={STROKE_W} />
            <text
              x={w / 2}
              y={h / 2}
              fill="#ffffff"
              fontSize={15 * scale * control.sc}
              fontWeight="700"
              textAnchor="middle"
              dominantBaseline="central"
            >
              {label}
            </text>
          </g>
        );
      })()}

      {control.kind.type === "ring" && (() => {
        const cx = w / 2;
        const cy = h / 2;
        const r = Math.max(1, Math.min(w, h) / 2 - STROKE_INSET);
        return (
          <g>
            <circle cx={cx} cy={cy} r={r} fill={active ? FILL_ON : FILL} stroke={EDGE} strokeWidth={STROKE_W} />
            <text
              x={cx}
              y={cy}
              fill="#ffffff"
              fontSize={w * 0.3}
              fontWeight="700"
              textAnchor="middle"
              dominantBaseline="central"
            >
              •••
            </text>
          </g>
        );
      })()}
    </svg>
  );
}

interface ControlRuntime {
  bits: number;
  axes: Partial<Record<number, number>>;
  visual: ControlVisualState;
}

/** Measure a container's CSS content size via `ResizeObserver`. */
export function useElementSize(): [React.RefObject<HTMLDivElement | null>, { width: number; height: number }] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const r = el.getBoundingClientRect();
      setSize((prev) => (prev.width === r.width && prev.height === r.height ? prev : { width: r.width, height: r.height }));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    window.addEventListener("resize", read);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", read);
    };
  }, []);
  return [ref, size];
}

/**
 * Interactive multi-touch virtual controller overlay. Mounted only while active; automatically
 * attaches a virtual Xbox 360 pad on the lowest free wire slot and flushes/detaches on unmount,
 * window blur, or tab hide.
 */
export function VirtualPadOverlay({
  config,
  actions,
}: {
  config: PadConfig;
  actions: Actions;
}): JSX.Element {
  const [boxRef, box] = useElementSize();
  const scale = Math.min(Math.max(config.scale, PAD_CONSTANTS.scaleMin), PAD_CONSTANTS.scaleMax);
  const opacity = Math.min(Math.max(config.opacity, PAD_CONSTANTS.opacityMin), PAD_CONSTANTS.opacityMax);

  const controls = useMemo(() => {
    if (box.width <= 0 || box.height <= 0) return [];
    return actions.vpadLayout(config, box.width / scale, box.height / scale).filter((c) => !c.hidden);
  }, [actions, config, box.width, box.height, scale]);

  const runtimeRef = useRef<Map<string, ControlRuntime>>(new Map());
  const [visuals, setVisuals] = useState<Record<string, ControlVisualState>>({});
  const [resetEpoch, setResetEpoch] = useState(0);

  const emitWire = useCallback(() => {
    const next: VirtualPadState = { ...ZERO_PAD_STATE };
    for (const r of runtimeRef.current.values()) {
      next.buttons |= r.bits;
      if (r.axes[AXIS_LS_X] !== undefined) next.lsX = r.axes[AXIS_LS_X]!;
      if (r.axes[AXIS_LS_Y] !== undefined) next.lsY = r.axes[AXIS_LS_Y]!;
      if (r.axes[AXIS_RS_X] !== undefined) next.rsX = r.axes[AXIS_RS_X]!;
      if (r.axes[AXIS_RS_Y] !== undefined) next.rsY = r.axes[AXIS_RS_Y]!;
      if (r.axes[AXIS_LT] !== undefined) next.lt = r.axes[AXIS_LT]!;
      if (r.axes[5] !== undefined) next.rt = r.axes[5]!;
    }
    actions.vpadUpdate(next);
  }, [actions]);

  const setControlRuntime = useCallback(
    (id: string, next: ControlRuntime | null) => {
      if (next) runtimeRef.current.set(id, next);
      else runtimeRef.current.delete(id);
      emitWire();
      setVisuals((prev) => {
        if (!next) {
          if (!(id in prev)) return prev;
          const copy = { ...prev };
          delete copy[id];
          return copy;
        }
        return { ...prev, [id]: next.visual };
      });
    },
    [emitWire],
  );

  // Attach virtual pad on mount; flush and detach on unmount.
  useEffect(() => {
    actions.vpadAttach();
    const clearAll = () => {
      runtimeRef.current.clear();
      setVisuals({});
      setResetEpoch((n) => n + 1);
      actions.vpadUpdate(ZERO_PAD_STATE);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") clearAll();
    };
    window.addEventListener("blur", clearAll);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", clearAll);
      document.removeEventListener("visibilitychange", onVisibility);
      runtimeRef.current.clear();
      actions.vpadDetach();
    };
  }, [actions]);

  return (
    <div
      className="pointer-events-none fixed inset-0 z-10 select-none"
      style={{
        paddingTop: "env(safe-area-inset-top)",
        paddingRight: "env(safe-area-inset-right)",
        paddingBottom: "env(safe-area-inset-bottom)",
        paddingLeft: "env(safe-area-inset-left)",
      }}
      data-pf-vpad="overlay"
    >
      <div ref={boxRef} className="relative h-full w-full">
        {controls.map((control) => (
          <PadControlTouchBox
            key={`${control.id}-${resetEpoch}`}
            control={control}
            scale={scale}
            opacity={opacity}
            visual={visuals[control.id]}
            actions={actions}
            onRuntime={setControlRuntime}
          />
        ))}
      </div>
    </div>
  );
}

function PadControlTouchBox({
  control,
  scale,
  opacity,
  visual,
  actions,
  onRuntime,
}: {
  control: PadControl;
  scale: number;
  opacity: number;
  visual: ControlVisualState | undefined;
  actions: Actions;
  onRuntime: (id: string, next: ControlRuntime | null) => void;
}): JSX.Element {
  const fingersRef = useRef<Map<number, number>>(new Map());
  const ownerRef = useRef<number | null>(null);
  const originRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const heldRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      fingersRef.current.clear();
      ownerRef.current = null;
      heldRef.current = 0;
      onRuntime(control.id, null);
    };
  }, [control.id, onRuntime]);

  const localPos = (e: ReactPointerEvent<HTMLDivElement>): [number, number, number, number] => {
    const r = e.currentTarget.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top, r.width, r.height];
  };

  const hitBits = (x: number, y: number, w: number): number => {
    if (control.kind.type === "buttons") {
      let best = 0;
      let bestDist = Infinity;
      for (const d of control.kind.discs) {
        const dist = Math.hypot(x - d.cx * scale, y - d.cy * scale);
        if (dist <= d.r * scale * PAD_CONSTANTS.hitSlop && dist < bestDist) {
          best = d.bit;
          bestDist = dist;
        }
      }
      return best;
    }
    if (control.kind.type === "dpad") {
      const c = w / 2;
      return actions.vpadDpad(x - c, y - c, PAD_CONSTANTS.dpadDead * scale * control.sc);
    }
    return 0;
  };

  const syncButtons = () => {
    let bits = 0;
    for (const b of fingersRef.current.values()) bits |= b;
    const newlyPressed = bits & ~heldRef.current;
    if (newlyPressed) hapticTick();
    heldRef.current = bits;
    onRuntime(control.id, {
      bits,
      axes: {},
      visual: { heldBits: bits, active: bits !== 0 },
    });
  };

  const emitStick = (dx: number, dy: number, active: boolean) => {
    if (control.kind.type !== "stick") return;
    const radius = PAD_CONSTANTS.stickRadius * scale * control.sc;
    const dead = PAD_CONSTANTS.stickDead * scale * control.sc;
    const [wx, wy] = active ? actions.vpadStick(dx, dy, radius, dead) : [0, 0];
    onRuntime(control.id, {
      bits: 0,
      axes: { [control.kind.axis_x]: wx, [control.kind.axis_y]: wy },
      visual: {
        knobX: (wx / 32767) * radius,
        knobY: (-wy / 32767) * radius,
        active,
      },
    });
  };

  const emitTrigger = (y: number, h: number, active: boolean) => {
    if (control.kind.type !== "trigger") return;
    const val = active ? actions.vpadTrigger(y, h) : 0;
    onRuntime(control.id, {
      bits: 0,
      axes: { [control.kind.axis]: val },
      visual: { pull: val / 255, active: val > 0 },
    });
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture.
    }
    const [x, y, w, h] = localPos(e);
    if (control.kind.type === "buttons" || control.kind.type === "dpad") {
      fingersRef.current.set(e.pointerId, hitBits(x, y, w));
      syncButtons();
    } else if (control.kind.type === "stick") {
      if (ownerRef.current !== null) return;
      ownerRef.current = e.pointerId;
      originRef.current = { x, y };
      emitStick(0, 0, true);
    } else if (control.kind.type === "trigger") {
      if (ownerRef.current !== null) return;
      ownerRef.current = e.pointerId;
      hapticTick();
      emitTrigger(y, h, true);
    } else if (control.kind.type === "ring") {
      if (ownerRef.current !== null) return;
      ownerRef.current = e.pointerId;
      hapticTick();
      onRuntime(control.id, { bits: 0, axes: {}, visual: { active: true } });
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const [x, y, w, h] = localPos(e);
    if (control.kind.type === "buttons" || control.kind.type === "dpad") {
      if (!fingersRef.current.has(e.pointerId)) return;
      e.preventDefault();
      e.stopPropagation();
      fingersRef.current.set(e.pointerId, hitBits(x, y, w));
      syncButtons();
    } else if (control.kind.type === "stick") {
      if (ownerRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      emitStick(x - originRef.current.x, y - originRef.current.y, true);
    } else if (control.kind.type === "trigger") {
      if (ownerRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      emitTrigger(y, h, true);
    }
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const [x, y, w, h] = localPos(e);
    if (control.kind.type === "buttons" || control.kind.type === "dpad") {
      if (!fingersRef.current.delete(e.pointerId)) return;
      e.preventDefault();
      e.stopPropagation();
      syncButtons();
    } else if (control.kind.type === "stick") {
      if (ownerRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      ownerRef.current = null;
      emitStick(0, 0, false);
    } else if (control.kind.type === "trigger") {
      if (ownerRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      ownerRef.current = null;
      emitTrigger(0, h, false);
    } else if (control.kind.type === "ring") {
      if (ownerRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      ownerRef.current = null;
      onRuntime(control.id, { bits: 0, axes: {}, visual: { active: false } });
      if (!cancelled && x >= 0 && y >= 0 && x <= w && y <= h) {
        actions.openMenu(true);
      }
    }
  };

  return (
    <div
      role="button"
      tabIndex={-1}
      aria-label={control.label}
      data-vpad-control={control.id}
      className="pointer-events-auto absolute touch-none select-none"
      style={{
        left: `${control.rect.x * scale}px`,
        top: `${control.rect.y * scale}px`,
        width: `${control.rect.w * scale}px`,
        height: `${control.rect.h * scale}px`,
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => onPointerEnd(e, false)}
      onPointerCancel={(e) => onPointerEnd(e, true)}
      onContextMenu={(e) => e.preventDefault()}
    >
      <PadControlVisual control={control} scale={scale} opacity={opacity} state={visual} />
    </div>
  );
}

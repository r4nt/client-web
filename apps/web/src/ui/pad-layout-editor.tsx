// Interactive virtual controller layout editor, matching `PadLayoutEditor.swift`.
//
// Renders the exact same `PadControlVisual` elements over a dark backdrop so identical pixels
// answer to drag-to-move, tap-to-select, per-control scaling (50%–200%), hide/show (ghosted at
// 35%), preset switching (`full` / `sticks` / `dpad`), and global scale & opacity sliders.
// Wide and narrow (`w < 720`) overrides stay separate, matching the mobile clients.

import {
  PAD_CONSTANTS,
  PAD_LAYOUTS,
  type PadConfig,
  type PadControl,
  type PadLayoutPreset,
  type PadTweak,
} from "@punktfunk/stream";
import { type JSX, type PointerEvent as ReactPointerEvent, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { m } from "../paraglide/messages.js";
import type { Actions } from "./types.ts";
import { PadControlVisual, useElementSize } from "./virtual-pad.tsx";

const PRESET_LABELS: Record<PadLayoutPreset, string> = {
  full: "Full",
  sticks: "Sticks",
  dpad: "D-pad",
};

export function PadLayoutEditor({
  config,
  actions,
}: {
  config: PadConfig;
  actions: Actions;
}): JSX.Element {
  const [boxRef, box] = useElementSize();
  const [selected, setSelected] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const dragOrigin = useRef<{ pointerId: number; id: string; startX: number; startY: number; moved: boolean } | null>(null);

  const scale = Math.min(Math.max(config.scale, PAD_CONSTANTS.scaleMin), PAD_CONSTANTS.scaleMax);
  const opacity = Math.min(Math.max(config.opacity, PAD_CONSTANTS.opacityMin), PAD_CONSTANTS.opacityMax);
  const logicalW = box.width > 0 ? box.width / scale : 0;
  const logicalH = box.height > 0 ? box.height / scale : 0;
  const narrow = logicalW > 0 && logicalW < PAD_CONSTANTS.narrow;

  const controls = useMemo(() => {
    if (logicalW <= 0 || logicalH <= 0) return [];
    return actions.vpadLayout(config, logicalW, logicalH);
  }, [actions, config, logicalW, logicalH]);

  const selectedControl = selected ? controls.find((c) => c.id === selected) ?? null : null;

  const currentTweaks = (): Record<string, PadTweak> => (narrow ? config.controls_narrow : config.controls);

  const writeTweaks = (nextMap: Record<string, PadTweak>) => {
    actions.savePadConfig(
      narrow ? { ...config, controls_narrow: nextMap } : { ...config, controls: nextMap },
    );
  };

  const updateTweak = (id: string, mutate: (t: PadTweak) => PadTweak) => {
    const map = currentTweaks();
    const next = mutate({ ...(map[id] ?? {}) });
    writeTweaks({ ...map, [id]: next });
  };

  const removeTweak = (id: string) => {
    const map = { ...currentTweaks() };
    delete map[id];
    writeTweaks(map);
  };

  const onControlDown = (c: PadControl, e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic pointers.
    }
    setSelected(c.id);
    dragOrigin.current = { pointerId: e.pointerId, id: c.id, startX: e.clientX, startY: e.clientY, moved: false };
  };

  const onControlMove = (c: PadControl, e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragOrigin.current;
    if (!d || d.pointerId !== e.pointerId || d.id !== c.id) return;
    e.preventDefault();
    e.stopPropagation();
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (Math.hypot(dx, dy) > 3) d.moved = true;
    setDrag({ id: c.id, dx, dy });
  };

  const onControlUp = (c: PadControl, e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragOrigin.current;
    if (!d || d.pointerId !== e.pointerId || d.id !== c.id) return;
    e.preventDefault();
    e.stopPropagation();
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    const moved = d.moved;
    dragOrigin.current = null;
    setDrag(null);
    if (!moved || box.width <= 0 || box.height <= 0) return;
    const cx = (c.rect.x + c.rect.w / 2) * scale + dx;
    const cy = (c.rect.y + c.rect.h / 2) * scale + dy;
    const nx = Math.min(Math.max(cx / box.width, 0), 1);
    const ny = Math.min(Math.max(cy / box.height, 0), 1);
    updateTweak(c.id, (t) => ({ ...t, x: nx, y: ny }));
  };

  return (
    <div
      data-pf-keys="local"
      data-pf-vpad="editor"
      className="pointer-events-auto fixed inset-0 z-30 select-none"
      style={{
        background: "linear-gradient(180deg, rgba(20, 26, 31, 0.92), rgba(36, 48, 56, 0.92))",
        paddingTop: "env(safe-area-inset-top)",
        paddingRight: "env(safe-area-inset-right)",
        paddingBottom: "env(safe-area-inset-bottom)",
        paddingLeft: "env(safe-area-inset-left)",
      }}
      onPointerDown={() => setSelected(null)}
    >
      <div ref={boxRef} className="relative h-full w-full">
        {controls.map((c) => {
          const live = drag?.id === c.id ? drag : null;
          const isSelected = selected === c.id;
          return (
            <div
              key={c.id}
              role="button"
              tabIndex={0}
              aria-label={c.label}
              data-vpad-edit={c.id}
              className="absolute cursor-grab touch-none active:cursor-grabbing"
              style={{
                left: `${c.rect.x * scale}px`,
                top: `${c.rect.y * scale}px`,
                width: `${c.rect.w * scale}px`,
                height: `${c.rect.h * scale}px`,
                opacity: c.hidden ? 0.35 : 1,
                transform: live ? `translate(${live.dx}px, ${live.dy}px)` : undefined,
                borderRadius: "12px",
                outline: isSelected ? "2px solid #ffffff" : undefined,
                outlineOffset: "2px",
              }}
              onPointerDown={(e) => onControlDown(c, e)}
              onPointerMove={(e) => onControlMove(c, e)}
              onPointerUp={(e) => onControlUp(c, e)}
              onPointerCancel={(e) => onControlUp(c, e)}
            >
              <PadControlVisual control={c} scale={scale} opacity={opacity} />
            </div>
          );
        })}

        {/* Floating chrome card: bottom on narrow portrait screens, top on wide landscape screens. */}
        <div
          className={`pointer-events-auto absolute left-1/2 z-10 flex w-[min(23rem,calc(100%-2rem))] -translate-x-1/2 flex-col gap-2.5 rounded-2xl border border-white/15 bg-card/90 p-3.5 text-foreground shadow-xl backdrop-blur-md ${
            narrow ? "bottom-4" : "top-4"
          }`}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2">
            <Button size="sm" variant="default" onClick={() => actions.openPadEditor(false)}>
              {m.common_done()}
            </Button>
            <div className="text-center">
              <div className="text-sm font-semibold">Controller layout</div>
              <div className="text-xs text-muted-foreground">
                {narrow ? "Upright layout" : "Wide layout"}
              </div>
            </div>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                writeTweaks({});
                setSelected(null);
              }}
            >
              {m.common_reset()}
            </Button>
          </div>

          {selectedControl ? (
            <div className="flex flex-col gap-2 border-t border-border/60 pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{selectedControl.label}</span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => updateTweak(selectedControl.id, (t) => ({ ...t, hidden: !selectedControl.hidden }))}
                  >
                    {selectedControl.hidden ? "Show" : "Hide"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => removeTweak(selectedControl.id)}>
                    {m.common_reset()}
                  </Button>
                </div>
              </div>
              <Slider
                label="Size"
                min={50}
                max={200}
                step={5}
                value={Math.round(selectedControl.sc * 100)}
                formatValue={(n) => `${n}%`}
                onValueChange={(n) => updateTweak(selectedControl.id, (t) => ({ ...t, scale: n / 100 }))}
              />
            </div>
          ) : (
            <div className="flex flex-col gap-2 border-t border-border/60 pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">Preset</span>
                <div className="flex gap-1">
                  {PAD_LAYOUTS.map((preset) => (
                    <Button
                      key={preset}
                      size="sm"
                      variant={config.layout === preset ? "default" : "secondary"}
                      onClick={() => actions.savePadConfig({ ...config, layout: preset })}
                    >
                      {PRESET_LABELS[preset]}
                    </Button>
                  ))}
                </div>
              </div>
              <Slider
                label="Scale"
                min={60}
                max={160}
                step={5}
                value={Math.round(scale * 100)}
                formatValue={(n) => `${n}%`}
                onValueChange={(n) => actions.savePadConfig({ ...config, scale: n / 100 })}
              />
              <Slider
                label="Opacity"
                min={15}
                max={100}
                step={5}
                value={Math.round(opacity * 100)}
                formatValue={(n) => `${n}%`}
                onValueChange={(n) => actions.savePadConfig({ ...config, opacity: n / 100 })}
              />
              <p className="text-center text-xs text-muted-foreground">
                Drag a control to move it, or tap one to resize or hide it.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

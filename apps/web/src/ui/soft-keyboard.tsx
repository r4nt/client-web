// Mobile soft-keyboard dock + quick-key strip (Esc, Tab, Ctrl, Alt, Shift, arrows, F1–F12).
//
// Focusing a real `<input>` summons the mobile OS keyboard; committed text is sent straight to
// the host (`InputKind::TextInput` when supported, else US VK synthesis), and Backspace/Enter
// go as virtual-key taps. Sticky modifiers let phone users press chords like Ctrl+C or Alt+F4.

import { X } from "lucide-react";
import { type ChangeEvent, type CompositionEvent, type JSX, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Actions } from "./types.ts";

interface QuickKey {
  label: string;
  vk: number;
  modifier?: boolean;
}

const QUICK_KEYS: readonly QuickKey[] = [
  { label: "Esc", vk: 0x1b },
  { label: "Tab", vk: 0x09 },
  { label: "Ctrl", vk: 0xa2, modifier: true },
  { label: "Alt", vk: 0xa4, modifier: true },
  { label: "Shift", vk: 0xa0, modifier: true },
  { label: "Enter", vk: 0x0d },
  { label: "Bksp", vk: 0x08 },
  { label: "←", vk: 0x25 },
  { label: "↓", vk: 0x28 },
  { label: "↑", vk: 0x26 },
  { label: "→", vk: 0x27 },
  { label: "Del", vk: 0x2e },
  { label: "F1", vk: 0x70 },
  { label: "F2", vk: 0x71 },
  { label: "F3", vk: 0x72 },
  { label: "F4", vk: 0x73 },
  { label: "F5", vk: 0x74 },
  { label: "F6", vk: 0x75 },
  { label: "F7", vk: 0x76 },
  { label: "F8", vk: 0x77 },
  { label: "F9", vk: 0x78 },
  { label: "F10", vk: 0x79 },
  { label: "F11", vk: 0x7a },
  { label: "F12", vk: 0x7b },
];

export function SoftKeyboard({ actions }: { actions: Actions }): JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const [heldMods, setHeldMods] = useState<number[]>([]);
  const heldModsRef = useRef<number[]>([]);

  // Release any held sticky modifiers if the keyboard closes.
  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      for (const vk of heldModsRef.current) actions.sendKeyEdge(vk, false);
      heldModsRef.current = [];
    };
  }, [actions]);

  const releaseMods = () => {
    if (heldModsRef.current.length === 0) return;
    for (const vk of heldModsRef.current) actions.sendKeyEdge(vk, false);
    heldModsRef.current = [];
    setHeldMods([]);
  };

  const toggleMod = (vk: number) => {
    const active = heldModsRef.current.includes(vk);
    if (active) {
      actions.sendKeyEdge(vk, false);
      heldModsRef.current = heldModsRef.current.filter((m) => m !== vk);
    } else {
      actions.sendKeyEdge(vk, true);
      heldModsRef.current = [...heldModsRef.current, vk];
    }
    setHeldMods([...heldModsRef.current]);
    inputRef.current?.focus();
  };

  const tapKey = (vk: number) => {
    actions.sendKeyTap(vk);
    releaseMods();
    inputRef.current?.focus();
  };

  const commitText = (text: string) => {
    if (!text) return;
    if (heldModsRef.current.length > 0 && text.length === 1) {
      // With a sticky modifier held (e.g. Ctrl+C), send a real VK press rather than TextInput.
      const code = text.toUpperCase().charCodeAt(0);
      if ((code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39)) {
        actions.sendKeyTap(code);
        releaseMods();
        return;
      }
    }
    actions.sendText(text);
    releaseMods();
  };

  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (composingRef.current) return;
    const val = e.currentTarget.value;
    if (!val) return;
    e.currentTarget.value = "";
    commitText(val);
  };

  const onCompositionEnd = (e: CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false;
    const val = e.currentTarget.value || e.data;
    e.currentTarget.value = "";
    commitText(val);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace") {
      e.preventDefault();
      tapKey(0x08);
    } else if (e.key === "Enter") {
      e.preventDefault();
      tapKey(0x0d);
    } else if (e.key === "Tab") {
      e.preventDefault();
      tapKey(0x09);
    } else if (e.key === "Escape") {
      e.preventDefault();
      actions.toggleSoftKeyboard(false);
    }
  };

  return (
    <div
      data-pf-keys="local"
      data-pf-soft-keyboard="open"
      className="pointer-events-auto fixed inset-x-0 bottom-0 z-20 flex flex-col gap-1.5 border-t border-border bg-card/95 px-2.5 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-2xl backdrop-blur-md"
    >
      {/* Scrollable strip of desktop/MMO keys missing from phone keyboards. */}
      <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
        {QUICK_KEYS.map((k) => {
          const active = k.modifier ? heldMods.includes(k.vk) : false;
          return (
            <Button
              key={k.label}
              type="button"
              size="sm"
              variant={active ? "default" : "secondary"}
              className="h-8 shrink-0 px-2.5 text-xs font-medium"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => (k.modifier ? toggleMod(k.vk) : tapKey(k.vk))}
            >
              {k.label}
            </Button>
          );
        })}
      </div>

      {/* Live text capture field that opens the mobile OS keyboard. */}
      <div className="flex items-center gap-2">
        <input
          ref={inputRef}
          type="text"
          inputMode="text"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="send"
          placeholder="Type to send to host…"
          className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background/80 px-3 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={onCompositionEnd}
          onChange={onChange}
          onKeyDown={onKeyDown}
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Hide keyboard"
          onClick={() => actions.toggleSoftKeyboard(false)}
        >
          <X className="size-4" />
        </Button>
      </div>
    </div>
  );
}

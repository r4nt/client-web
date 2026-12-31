// The web-native interface, on React.
//
// The alternative to `console.ts`, which is the gamepad shell every punktfunk client shares.
// That one is built for a D-pad across a room and cannot offer a text field at all; this one
// is built for the thing actually holding the browser — a mouse, a trackpad, a phone. Same
// `Screen` values, same `Actions`, no state of its own beyond what is on screen.
//
// The layout is the macOS client's in the host console's clothes: a sidebar with Hosts, Library
// and Settings, the page beside it, and nothing at all around a live stream. React, @unom/ui and
// Tailwind on the shared brand tokens in `../styles.css`; nothing here names a colour, and every
// string comes from `app.ts` or from the network — none of it goes through `innerHTML`.
//
// `render(screen)` is one external store the tree subscribes to. The DOM follows a value, and
// the frame loop underneath never waits on it: React commits on its own tick.

import { packaged } from "@punktfunk/stream";
import { toast, Toaster } from "@unom/ui/toast";
import { MotionConfig } from "motion/react";
import { type JSX, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import "../styles.css";
import { Stagger } from "@/components/stagger";
import { m } from "../paraglide/messages.js";
import { Frame } from "./frame.tsx";
import { Home } from "./home.tsx";
import { Hud } from "./hud.tsx";
import { Library } from "./library.tsx";
import { PadLayoutEditor } from "./pad-layout-editor.tsx";
import { SettingsDialog, SettingsPage } from "./settings.tsx";
import { installRemote } from "./remote.ts";
import { Accept, Connecting, ErrorCard, LinkSheet, Pair, Profiles, SeatWait, TakeOver, Trust, Unlock, Waiting } from "./sheets.tsx";
import { type Actions, type Screen, tabOf, type Ui } from "./types.ts";

export class WebShell implements Ui {
  private screen: Screen = { kind: "home", hosts: [], adding: true };
  private actions: Actions = noop;
  private readonly listeners = new Set<() => void>();
  private readonly root: Root;
  private readonly remote: (() => void) | null;

  constructor(container: HTMLElement) {
    const el = document.createElement("div");
    container.append(el);
    this.root = createRoot(el);
    this.root.render(<Shell shell={this} />);
    // On a TV the sheets this shell still draws — trust, the stream's menu — are driven by a
    // remote: arrows between the buttons, Enter, and Back as the sheet's own way back.
    this.remote = packaged() ? installRemote(() => this.screen, () => this.actions) : null;
  }

  /** `useSyncExternalStore`'s two halves. Arrow properties, so they can be passed bare. */
  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  readonly snapshot = (): Screen => this.screen;
  get act(): Actions {
    return this.actions;
  }

  mount(actions: Actions): void {
    this.actions = actions;
  }

  render(screen: Screen): void {
    this.screen = screen;
    for (const fn of this.listeners) fn();
  }

  /** The console's toaster: a line in the corner, gone by itself, with `action` as its button. */
  notify(text: string, tone?: "error", action?: { label: string; run: () => void }): void {
    const more = action ? { action: { label: action.label, onClick: action.run } } : undefined;
    if (tone === "error") toast.error(text, more);
    else toast(text, more);
  }

  destroy(): void {
    this.remote?.();
    this.root.unmount();
  }
}

export const noop: Actions = {
  connect() {}, streamDesktop() {}, resume() {}, browse() {}, navigate() {},
  pair() {}, requestAccess() {}, cancelRequest() {}, retry() {}, back() {}, play() {},
  forget() {}, wake: async () => false, disconnect() {},
  openTools() {}, hostAction() {}, endGame() {}, sendLog() {},
  followLink() {}, copyLink() {},
  setAdding() {}, rename() {}, setClipboard() {}, setScreen() {}, openSettings() {}, setSettings() {}, toggleCapture() {},
  showDiagnostics() {}, openMenu() {}, fullscreen() {}, cycleStats() {}, toggleMic() {},
  consoleMode() {}, pickProfile() {}, takeOver() {}, switchProfile() {},
  unlock() {}, setHidden: async () => ({ done: false, notice: "" }), openHidden() {},
  toggleVirtualPad() {}, openPadEditor() {}, savePadConfig() {},
  toggleSoftKeyboard() {}, toggleTouchMode() {},
  sendText() {}, sendKeyTap() {}, sendKeyEdge() {},
  vpadLayout: () => [], vpadDpad: () => 0, vpadStick: () => [0, 0], vpadTrigger: () => 0,
  vpadAttach: () => false, vpadUpdate() {}, vpadDetach() {},
};

// --- the root ---------------------------------------------------------------------------

function Shell({ shell }: { shell: WebShell }): JSX.Element {
  const screen = useSyncExternalStore(shell.subscribe, shell.snapshot);
  return (
    <>
      <ShellFrame screen={screen} actions={shell.act} />
      {/* Outside the frame, so a toast shows over a live picture and over the gamepad console
          alike, and never comes and goes with a page. Clear of a notch at the right edge. */}
      <Toaster offset={{ right: "max(24px, env(safe-area-inset-right))" }} />
    </>
  );
}

/** The whole interface for one `Screen`. Exported so Storybook draws a screen exactly as the
 *  page does, with no `WebShell` behind it. */
export function ShellFrame({ screen, actions }: { screen: Screen; actions: Actions }): JSX.Element | null {
  const kind = screen.kind;
  // The console's own canvas is the interface: nothing here may cover it or take its pointer.
  if (kind === "console") return null;
  // Over a live picture: the overlay, or settings in a dialog. Transparent to the pointer except
  // where they draw, and no ground: the picture is the page.
  if (kind === "streaming" || (kind === "settings" && screen.streaming)) {
    return (
      <MotionConfig reducedMotion="user">
        <div className="pointer-events-none fixed inset-0 z-2 grid items-start justify-items-center overflow-hidden" data-screen={kind}>
          <Announce screen={screen} />
          {kind === "streaming" ? (
            <Hud screen={screen} actions={actions} />
          ) : screen.padEditorOpen && screen.virtualPadConfig ? (
            <PadLayoutEditor config={screen.virtualPadConfig} actions={actions} />
          ) : (
            <SettingsDialog screen={screen} actions={actions} />
          )}
        </div>
      </MotionConfig>
    );
  }
  return (
    <MotionConfig reducedMotion="user">
      {/* `data-screen` is for the harness driver and devtools, not styling. */}
      <div className="fixed inset-0 z-2" data-screen={kind}>
        <div className="pf-aurora" aria-hidden="true" />
        <Announce screen={screen} />
        <Frame tab={tabOf(screen)} host={kind === "library" ? screen.host : undefined} actions={actions}>
          {/* A new page fades in; the old one does not wait to fade out first. The page is the
              root of its own cascade, as the console's `<Section>` is: the cards on it arrive
              one after another, from the moment the page does. */}
          <Stagger root key={kind} className="flex min-h-full flex-col animate-in fade-in duration-150">
            <Page screen={screen} actions={actions} />
          </Stagger>
        </Frame>
        {kind === "settings" && screen.padEditorOpen && screen.virtualPadConfig && (
          <PadLayoutEditor config={screen.virtualPadConfig} actions={actions} />
        )}
      </div>
    </MotionConfig>
  );
}

function Page({ screen, actions }: { screen: Screen; actions: Actions }): JSX.Element {
  switch (screen.kind) {
    case "home": return <Home screen={screen} actions={actions} />;
    case "accept": return <Accept screen={screen} actions={actions} />;
    case "connecting": return <Connecting screen={screen} actions={actions} />;
    case "pair": return <Pair screen={screen} actions={actions} />;
    case "waiting": return <Waiting screen={screen} actions={actions} />;
    case "profiles": return <Profiles screen={screen} actions={actions} />;
    case "takeover": return <TakeOver screen={screen} actions={actions} />;
    case "seat": return <SeatWait screen={screen} actions={actions} />;
    case "unlock": return <Unlock screen={screen} actions={actions} />;
    case "trust": return <Trust screen={screen} actions={actions} />;
    case "link": return <LinkSheet screen={screen} actions={actions} />;
    case "library": return <Library screen={screen} actions={actions} />;
    case "settings": return <SettingsPage screen={screen} actions={actions} />;
    case "error": return <ErrorCard screen={screen} actions={actions} />;
    case "streaming":
    case "console": return <></>;
  }
}

/** One live region for the whole interface: state changes are announced without any screen
 *  having to remember to. Short, and only the part that is new. */
function Announce({ screen }: { screen: Screen }): JSX.Element {
  return <div className="sr-only" role="status" aria-live="polite">{announce(screen)}</div>;
}

function announce(s: Screen): string {
  switch (s.kind) {
    case "home": return s.error ? s.error : s.busy ? m.browser_announce_connecting_a11y() : m.browser_announce_hosts_a11y({ count: s.hosts.length });
    case "accept": return m.browser_announce_accept_a11y();
    case "connecting": return m.browser_announce_connecting_to_a11y({ host: s.origin });
    case "pair": return s.error ?? m.browser_announce_pair_a11y();
    case "waiting": {
      const waiting = m.browser_announce_waiting_a11y({ name: s.name });
      return s.code ? `${waiting}. ${m.pair_device_code({ code: s.code })}` : waiting;
    }
    case "profiles": return s.error ?? m.browser_announce_profiles_a11y({ host: s.host });
    case "takeover": return `${m.profile_take_over_title()} ${s.body}`;
    case "seat": return s.detail ? `${s.title} ${s.detail}` : s.title;
    case "unlock": return s.error ?? m.unlock_title({ name: s.name });
    case "trust": return m.browser_announce_trust_a11y();
    case "link": return m.browser_announce_link_a11y({ name: s.name });
    case "library": return s.busy ? m.browser_announce_library_loading_a11y() : m.lib_collection_titles({ count: s.entries.length });
    case "streaming": return m.browser_announce_streaming_a11y();
    case "settings": return m.browser_announce_settings_a11y();
    case "error": return s.text ? `${s.head}. ${s.text}` : s.head;
    case "console": return "";
  }
}

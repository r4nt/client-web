// The pages that are a question rather than a list: one sheet each, centred in the frame.

import { passwordProblem, pinDigits } from "@punktfunk/stream";
import { MoreHorizontal } from "lucide-react";
import { type JSX, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { m } from "../paraglide/messages.js";
import { HostSheet } from "./library.tsx";
import { bare, ErrorLine, Row, Sheet, Sub } from "./pieces.tsx";
import type { Actions, ProfileCard, Screen } from "./types.ts";

type Props<K extends Screen["kind"]> = { screen: Extract<Screen, { kind: K }>; actions: Actions };

export function Connecting({ screen, actions }: Props<"connecting">): JSX.Element {
  const title =
    screen.phase === "reaching" ? m.browser_dial_reaching()
      : screen.phase === "starting" ? m.browser_dial_starting_stream()
      : screen.phase === "opening" ? m.unlock_starting({ host: screen.host ?? bare(screen.origin) })
      : screen.phase === "reconnecting" ? m.notice_reconnecting()
      : m.dial_connecting();
  return (
    <Sheet title={title}>
      <Sub>{bare(screen.origin)}</Sub>
      <Spinner className="mx-auto my-8 block size-12" />
      <Row>
        <Button variant="secondary" onClick={() => actions.back()}>{m.common_cancel()}</Button>
      </Row>
    </Sheet>
  );
}

/** Who plays on a box with profiles. The saved pick leads, so it is where focus starts. */
export function Profiles({ screen, actions }: Props<"profiles">): JSX.Element {
  const cards = [...screen.cards].sort((a, b) => Number(b.id === screen.saved) - Number(a.id === screen.saved));
  const [managingId, setManagingId] = useState<string | null>(null);
  const [confirmLogOff, setConfirmLogOff] = useState(false);
  const managing: ProfileCard | undefined = managingId ? cards.find((c) => c.id === managingId) : undefined;
  const closeManage = () => {
    setManagingId(null);
    setConfirmLogOff(false);
  };
  return (
    <Sheet title={m.profile_title({ host: screen.host })}>
      {screen.gone && <Sub>{m.profile_gone({ name: screen.gone })}</Sub>}
      {screen.error ? (
        <ErrorLine text={screen.error} />
      ) : cards.length === 0 ? (
        <Sub>{m.profile_none()}</Sub>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-3">
          {cards.map((c, i) => {
            const hasSeatActions = !!screen.canManageSeats && !!(c.canLogOff || c.canRestartHost);
            return (
              <div key={c.id} className="relative flex min-w-0 flex-col">
                <button
                  type="button"
                  autoFocus={i === 0}
                  disabled={!!screen.busy}
                  onClick={() => actions.pickProfile(c.id)}
                  className="flex min-w-0 flex-1 flex-col items-center gap-2 rounded-xl p-3 text-center outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  <span
                    className={`grid size-16 place-items-center rounded-full text-lg font-bold text-white ${c.accent ? "" : "bg-brand"} ${c.id === screen.saved ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : ""}`}
                    style={c.accent ? { background: c.accent } : undefined}
                    aria-hidden="true"
                  >
                    {c.picture ? (
                      <img src={c.picture} alt="" className="size-16 rounded-full object-cover" />
                    ) : (
                      c.initials
                    )}
                  </span>
                  <span className="w-full truncate font-semibold">{c.name}</span>
                  {c.note && <span className="text-xs text-muted-foreground">{c.note}</span>}
                </button>
                {hasSeatActions && (
                  <Button
                    size="icon"
                    variant="ghost"
                    disabled={!!screen.busy}
                    aria-label={m.seat_control_actions_a11y({ name: c.name })}
                    title={m.seat_control_actions_a11y({ name: c.name })}
                    className="absolute right-1 top-1 size-7 rounded-full"
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmLogOff(false);
                      setManagingId(c.id);
                    }}
                  >
                    <MoreHorizontal className="size-4" />
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}
      <Row>
        <Button variant="secondary" autoFocus={cards.length === 0} onClick={() => actions.back()}>
          {cards.length ? m.common_cancel() : m.common_close()}
        </Button>
        {screen.hasHostActions && (
          <Button variant="secondary" disabled={!!screen.busy} onClick={() => actions.openTools(true)}>
            {m.browser_host_actions()}
          </Button>
        )}
      </Row>
      {managing && (
        <Dialog open onOpenChange={(open) => { if (!open) closeManage(); }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{confirmLogOff ? m.logoff_confirm_title({ name: managing.name }) : managing.name}</DialogTitle>
              <DialogDescription>
                {confirmLogOff
                  ? m.logoff_confirm_body({ name: managing.name })
                  : managing.note ?? m.seat_control_restart_host_note()}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-2">
              {!confirmLogOff && managing.canRestartHost && (
                <>
                  <Button
                    variant="secondary"
                    disabled={!!screen.busy}
                    onClick={() => {
                      const id = managing.id;
                      closeManage();
                      actions.restartSeatHost(id);
                    }}
                  >
                    {m.seat_control_restart_host()}
                  </Button>
                  <p className="text-xs text-muted-foreground">{m.seat_control_restart_host_note()}</p>
                </>
              )}
              {managing.canLogOff && (
                <Button
                  variant={confirmLogOff ? "destructive" : "secondary"}
                  disabled={!!screen.busy}
                  onClick={() => {
                    if (!confirmLogOff) return setConfirmLogOff(true);
                    const id = managing.id;
                    closeManage();
                    actions.logOffProfile(id);
                  }}
                >
                  {m.logoff_action()}
                </Button>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
      {screen.tools && <HostSheet host={screen.host} tools={screen.tools} actions={actions} />}
    </Sheet>
  );
}

/** A profile's seat coming up. Cancel is the way out; there is no timeout. */
export function SeatWait({ screen, actions }: Props<"seat">): JSX.Element {
  return (
    <Sheet title={screen.title}>
      {screen.detail && <Sub>{screen.detail}</Sub>}
      <Spinner className="mx-auto my-8 block size-12" />
      <Row>
        <Button variant="secondary" autoFocus onClick={() => actions.back()}>{m.common_cancel()}</Button>
      </Row>
    </Sheet>
  );
}

/** Why what the field holds can't be sent, in the prompt's words. */
const UNLOCK_PROBLEMS = {
  empty: () => m.unlock_error_empty(),
  too_long: () => m.unlock_error_too_long(),
  bad_char: () => m.unlock_error_bad_char(),
};

/**
 * A profile's PIN or its account password, typed masked before the dial. The line under the
 * field is the host's sentence for one it refused, or why this one can't be sent. Nothing typed
 * outlives the sheet. An account signed in at the host's own screen gets the choice to sign it
 * out there, with what that may lose.
 */
export function Unlock({ screen, actions }: Props<"unlock">): JSX.Element {
  const pin = screen.form === "pin";
  const [typed, setTyped] = useState("");
  const [stay, setStay] = useState(false);
  const [problem, setProblem] = useState<string>();
  const submit = () => {
    let secret = typed;
    if (pin) {
      const digits = pinDigits(typed);
      if ("error" in digits) return setProblem(digits.error === "empty" ? m.unlock_pin_error_empty() : m.apierr_profile_pin_invalid());
      secret = digits.sent;
    } else {
      const why = passwordProblem(typed);
      if (why) return setProblem(UNLOCK_PROBLEMS[why]());
    }
    setTyped("");
    actions.unlock(secret, stay, screen.atDesk);
  };
  const error = problem ?? screen.error;
  return (
    <Sheet title={m.unlock_title({ name: screen.name })}>
      <Sub>{pin ? m.unlock_pin_intro({ host: screen.host }) : m.unlock_intro({ host: screen.host })}</Sub>
      <Input
        autoFocus
        type="password"
        inputMode={pin ? "numeric" : undefined}
        maxLength={pin ? 8 : undefined}
        autoComplete="off"
        placeholder={pin ? m.unlock_pin_placeholder() : m.unlock_password_placeholder()}
        aria-label={pin ? m.unlock_pin() : m.unlock_password()}
        aria-invalid={error ? true : undefined}
        className={pin ? "h-auto! py-3 text-center text-2xl md:text-2xl" : undefined}
        value={typed}
        onChange={(e) => {
          const v = e.currentTarget.value;
          // A PIN is digits: a full-width one reads as its ASCII one, anything else is dropped.
          setTyped(pin ? v.normalize("NFKC").replace(/\D/g, "").slice(0, 8) : v);
          setProblem(undefined);
        }}
        onKeyDown={(e) => { if (e.nativeEvent.isComposing || e.keyCode === 229) return; if (e.key === "Enter") submit(); }}
      />
      <label className="mt-4 flex items-center gap-2.5 text-sm">
        <input type="checkbox" className="size-4 accent-primary" checked={stay} onChange={(e) => setStay(e.currentTarget.checked)} />
        {m.unlock_stay_signed_in()}
      </label>
      {error && <ErrorLine text={error} />}
      {screen.atDesk && <Sub>{m.unlock_leave_desk_note()}</Sub>}
      <Row>
        <Button variant="secondary" onClick={() => actions.back()}>{m.common_cancel()}</Button>
        <Button onClick={submit}>{screen.atDesk ? m.unlock_leave_desk() : m.unlock_sign_in()}</Button>
      </Row>
    </Sheet>
  );
}

export function Accept({ screen, actions }: Props<"accept">): JSX.Element {
  return (
    <Sheet title={m.browser_accept_title()}>
      <Sub>{m.browser_accept_body()}</Sub>
      {screen.again && <Sub>{m.browser_accept_again()}</Sub>}
      <a
        autoFocus
        className="break-all text-primary underline-offset-4 hover:underline"
        href={screen.url}
        target="_blank"
        rel="noopener"
      >
        {screen.url}
      </a>
      <Row>
        <Button variant="secondary" onClick={() => actions.back()}>{m.common_back()}</Button>
        <Button onClick={() => actions.retry()}>{m.browser_accept_done()}</Button>
      </Row>
    </Sheet>
  );
}

export function Pair({ screen, actions }: Props<"pair">): JSX.Element {
  const [pin, setPin] = useState("");
  const submit = () => { const v = pin.trim(); if (v) actions.pair(v); };
  const again = screen.mode === "again";
  return (
    <Sheet title={again ? m.browser_pair_title_again() : m.pair_title({ host: bare(screen.origin) })}>
      <Sub>{again ? m.browser_pair_again_body() : m.pair_intro_pin_only()}</Sub>
      {!screen.pinOnly && <Sub>{m.pair_no_pin_hint()}</Sub>}
      {/* The console's PIN readout, as a field: it is copied off another screen digit by
          digit, and a mistyped one costs a whole pairing window. `h-auto!` because the input's
          own `h-input-height` is a token tailwind-merge cannot see as a height. */}
      <Input
        autoFocus
        type="text"
        inputMode="numeric"
        maxLength={8}
        placeholder="0000"
        autoComplete="one-time-code"
        aria-label={m.pair_pin()}
        disabled={!!screen.busy}
        className="h-auto! rounded-lg bg-muted/40 py-5 text-center font-mono text-4xl font-semibold tracking-[0.3em] tabular-nums placeholder:text-muted-foreground/30 md:text-4xl"
        value={pin}
        onChange={(e) => setPin(e.currentTarget.value.normalize("NFKC").replace(/\D/g, ""))}
        onKeyDown={(e) => { if (e.nativeEvent.isComposing || e.keyCode === 229) return; if (e.key === "Enter") submit(); }}
      />
      {screen.error && <ErrorLine text={screen.error} />}
      <Row>
        <Button variant="secondary" onClick={() => actions.back()}>{m.common_back()}</Button>
        {!screen.pinOnly && (
          <Button variant="secondary" disabled={!!screen.busy} onClick={() => actions.requestAccess()}>
            {m.pair_request_access()}
          </Button>
        )}
        <Button disabled={!!screen.busy} onClick={submit}>
          {screen.busy ? m.pair_pairing() : m.pair_action()}
        </Button>
      </Row>
    </Sheet>
  );
}

export function Waiting({ screen, actions }: Props<"waiting">): JSX.Element {
  return (
    <Sheet title={m.pair_waiting_for_approval()}>
      <Sub>{m.dial_approve_no_pin({ host: bare(screen.origin) })}</Sub>
      {screen.code && <Sub>{m.pair_device_code({ code: screen.code })}</Sub>}
      <Spinner className="mx-auto my-8 block size-12" />
      <Row>
        <Button autoFocus variant="secondary" onClick={() => actions.cancelRequest()}>{m.common_cancel()}</Button>
      </Row>
    </Sheet>
  );
}

// A trust moment, not an error. The host is answering but cannot prove it is the one this
// browser paired with, and the two explanations — a reinstalled machine, or something standing
// in the way of it — need different things from the person reading it.
export function Trust({ screen, actions }: Props<"trust">): JSX.Element {
  return (
    <Sheet title={m.trust_mismatch_title()}>
      <Sub>{m.browser_trust_body({ host: bare(screen.origin) })}</Sub>
      <Sub>{m.browser_trust_advice()}</Sub>
      <Badge variant="outline">{screen.reason}</Badge>
      <Row>
        <Button autoFocus variant="secondary" onClick={() => actions.back()}>{m.common_back()}</Button>
        <Button variant="destructive" onClick={() => actions.forget(screen.origin)}>
          {m.browser_trust_forget()}
        </Button>
      </Row>
    </Sheet>
  );
}

export function LinkSheet({ screen, actions }: Props<"link">): JSX.Element {
  return (
    <Sheet title={m.link_confirm_title()}>
      <Sub>
        {[
          m.link_confirm_asks({ host: screen.name, address: screen.address }),
          screen.launch ? m.link_confirm_launch({ game: screen.launch }) : "",
          m.link_confirm_guessable(),
        ]
          .filter(Boolean)
          .join(" ")}
      </Sub>
      <Row>
        <Button variant="secondary" onClick={() => actions.followLink(false)}>{m.common_cancel()}</Button>
        <Button autoFocus onClick={() => actions.followLink(true)}>{m.common_connect()}</Button>
      </Row>
    </Sheet>
  );
}

export function ErrorCard({ screen, actions }: Props<"error">): JSX.Element {
  const [confirmLogOff, setConfirmLogOff] = useState(false);
  return (
    <Sheet title={screen.head}>
      {screen.text && <Sub>{screen.text}</Sub>}
      {screen.takeOver && <Sub>{m.profile_take_over_note()}</Sub>}
      {confirmLogOff && screen.logOffRetry && <Sub>{m.logoff_confirm_body({ name: screen.logOffRetry.name })}</Sub>}
      <Row>
        <Button autoFocus variant="secondary" onClick={() => actions.back()}>{m.common_back()}</Button>
        {screen.hostTools && (
          <Button variant="secondary" onClick={() => actions.openTools(true)}>{m.browser_host_actions()}</Button>
        )}
        {screen.manageSeats && (
          <Button variant="secondary" onClick={() => actions.manageSeats()}>{m.seat_control_manage()}</Button>
        )}
        {screen.logOffRetry && (
          <Button
            variant={confirmLogOff ? "destructive" : "secondary"}
            onClick={() => {
              if (!confirmLogOff) return setConfirmLogOff(true);
              setConfirmLogOff(false);
              actions.logOffAndRetry();
            }}
          >
            {confirmLogOff ? m.logoff_action() : m.seat_control_log_off_retry()}
          </Button>
        )}
        {screen.takeOver ? (
          <Button onClick={() => actions.takeOver()}>{m.profile_take_over()}</Button>
        ) : (
          screen.retry && <Button onClick={() => actions.retry()}>{m.common_retry()}</Button>
        )}
      </Row>
      {screen.tools && <HostSheet host={screen.host ?? ""} tools={screen.tools} actions={actions} />}
    </Sheet>
  );
}

// What every phone screen has in common.
//
// The screens share a frame, a header and the way between them, and differ
// only in what sits under the header. Extracted here so a change to the frame
// is one change, and so the phone's destinations are named in exactly one
// place — a screen that disagreed with the others about what the phone can
// reach would be a bug nobody notices until they tap it.
import { useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AskDock, RailGroup, RailItem } from "../../kit";
import { useInstalled } from "../frame";
import { ChatSessionContext } from "../ChatSession";
import { VoiceIndicator } from "../VoiceIndicator";

/**
 * Everywhere the phone can go, grouped as the desktop rail groups it.
 *
 * This was a five-entry bar along the bottom, with the other destinations
 * behind a row of chips on the screen each was filed under. Nine places do not
 * fit a 390px bar, and the filing had to be learned: Pi was a chip on
 * Workflows. So the bar is gone and the list is the rail's own, behind the
 * menu button in the header — every destination is one tap from the drawer
 * and is called what the desktop calls it.
 *
 * Screening has no phone screen drawn, so it is absent, not hidden.
 */
export const PHONE_NAV = [
  { label: "Today", items: ["Chat", "Activity", "Calendar", "Reminders"] },
  { label: "Memory", items: ["Things I know", "Recommendations", "Collections"] },
  { label: "Automation", items: ["Workflows", "Pi"] },
] as const;

export type PhoneTab = (typeof PHONE_NAV)[number]["items"][number];

const DESTINATIONS: readonly string[] = PHONE_NAV.flatMap((group) => [...group.items]);

export const isPhoneTab = (view: string): view is PhoneTab => DESTINATIONS.includes(view);

/**
 * The design's phone frame is 390×844.
 *
 * Kept at that size where there is room — a desktop browser narrowed past the
 * breakpoint, the design's own canvas — and allowed to fill a smaller window
 * rather than overflow it, which is what an actual phone gives it.
 *
 * Installed, it stops being a frame and becomes the window. The border, the
 * rounded corners and the shadow are all drawing a device sitting on a canvas;
 * once the OS is drawing the real window around it, they read as a picture of
 * a phone inside a phone. So they go, and it fills.
 */
export const phoneFrame = (installed = false): CSSProperties => ({
  // Installed it is pinned to the window rather than laid out in the page, so
  // being taller than iOS's short viewport (--app-height, see useAppHeight)
  // cannot make the page behind it scroll.
  position: installed ? "fixed" : "relative",
  top: 0,
  left: 0,
  // The border is part of the 390, not added to it. Without this the frame is
  // 392px wide inside a 390px viewport and the whole app scrolls sideways by
  // the width of its own border — which on a phone is a page that slides under
  // your thumb while you are trying to scroll it down.
  boxSizing: "border-box",
  width: "100%",
  // dvh rather than vh: on iOS the visible height changes as the URL bar
  // collapses, and vh is the taller of the two, which hides the bottom edge.
  height: installed ? "var(--app-height, 100dvh)" : "100dvh",
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
  // The home indicator sits over the bottom edge once installed; whatever a
  // screen ends in — a composer, the last row of a list — stops above it.
  paddingBottom: "var(--phone-foot)",
  background: "var(--surface-app)",
  color: "var(--text-2)",
  border: "none",
  borderRadius: 0,
  boxShadow: "none",
  font: "var(--text-body)",
});

/** The frame, the header, and the drawer behind its menu button. Everything a
 *  screen passes as children scrolls or sits under the header. */
export function PhoneScreen({
  meta,
  tab,
  onTab,
  onAsk,
  children,
}: {
  /** The mono line top-right: "8 workflows", "Aug 24 – 30". */
  meta?: ReactNode;
  tab: PhoneTab;
  onTab: (tab: PhoneTab) => void;
  /**
   * Say something from here.
   *
   * Every screen gets the disc, because the design puts one on every screen:
   * asking is not a destination you navigate to, it is something you do from
   * wherever you already are. It is not how you REACH Chat — that is the first
   * entry in the drawer — and the dock says so before you type: "Sending
   * starts a new conversation."
   */
  onAsk?: (text: string) => void;
  children?: ReactNode;
}) {
  const installed = useInstalled();
  const session = useContext(ChatSessionContext);
  const voiceBusy = session && (session.voice.active || session.voice.status === "connecting");
  const [menu, setMenu] = useState(false);
  return (
    <div data-frame="phone" data-installed={installed ? "" : undefined} style={phoneFrame(installed)}>
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--sp-4)",
          // The status bar and the notch sit over the header once installed, so
          // the header owns the inset. It is 0 in a browser tab. The button is
          // a full touch target, so the row is padded less than it was and the
          // button is pulled left until its lines sit on the gutter.
          padding: "calc(var(--sp-5) + var(--safe-top)) var(--gutter-phone) var(--sp-3)",
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          aria-label="Menu"
          aria-haspopup="dialog"
          aria-expanded={menu}
          onClick={() => setMenu(true)}
          style={{
            all: "unset",
            boxSizing: "border-box",
            cursor: "pointer",
            width: "var(--touch)",
            height: "var(--touch)",
            marginLeft: -12,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 5,
            flexShrink: 0,
          }}
        >
          {/* Three rules. There are no icons in this system; a line is one of
              the things it does draw. */}
          {[0, 1, 2].map((line) => (
            <span key={line} aria-hidden="true" style={{ width: 20, height: 1.5, background: "var(--text-2)" }} />
          ))}
        </button>
        <span style={{ font: "var(--text-title)", color: "var(--text-1)" }}>Solenoid</span>
        {meta ? (
          <span
            style={{
              marginLeft: "auto",
              font: "var(--text-mono-meta)",
              letterSpacing: "var(--tracking-control)",
              textTransform: "uppercase",
              color: "var(--text-3)",
            }}
          >
            {meta}
          </span>
        ) : null}
      </header>

      {children}

      {onAsk && !voiceBusy ? <AskDock onSend={onAsk} /> : null}
      {session && tab !== "Chat" ? <VoiceIndicator voice={session.voice} phone onReturn={() => onTab("Chat")} /> : null}

      <PhoneDrawer
        open={menu}
        tab={tab}
        onClose={() => setMenu(false)}
        onTab={(next) => {
          setMenu(false);
          onTab(next);
        }}
      />
    </div>
  );
}

/**
 * The way between screens: the desktop's rail, kept off-screen to the left
 * until the menu button asks for it.
 *
 * It is always in the document and slides, rather than being mounted when
 * opened, so it can move; `inert` is what keeps a closed one out of the tab
 * order and away from a screen reader. The rest of the screen is dimmed and is
 * one large close button — the one place this system puts a scrim, because a
 * drawer beside a live, tappable screen reads as two screens.
 */
function PhoneDrawer({
  open,
  tab,
  onClose,
  onTab,
}: {
  open: boolean;
  tab: PhoneTab;
  onClose: () => void;
  onTab: (tab: PhoneTab) => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    close.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  return (
    <div inert={!open} style={{ position: "absolute", inset: 0, zIndex: 20, pointerEvents: open ? "auto" : "none" }}>
      <button
        type="button"
        aria-label="Close menu"
        tabIndex={-1}
        onClick={onClose}
        style={{
          all: "unset",
          position: "absolute",
          inset: 0,
          background: "var(--surface-app)",
          opacity: open ? 0.72 : 0,
          transition: "opacity var(--dur) var(--ease)",
        }}
      />
      <nav
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: 0,
          width: "min(300px, 82%)",
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          background: "var(--surface-panel)",
          borderRight: "var(--border-strong)",
          transform: open ? "none" : "translateX(-100%)",
          transition: "transform var(--dur) var(--ease)",
          padding: "calc(var(--sp-5) + var(--safe-top)) var(--sp-6) calc(var(--sp-8) + var(--phone-foot))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-5)", minHeight: "var(--touch)", padding: "0 var(--sp-3) var(--sp-3)", flexShrink: 0 }}>
          {/* The product name beside two geometric marks. There is no logo in
              this system and drawing one would read as foreign immediately. */}
          <span aria-hidden="true" style={{ width: 11, height: 11, borderRadius: "50%", background: "var(--signal-rust)" }} />
          <span aria-hidden="true" style={{ width: 11, height: 11, background: "var(--accent)" }} />
          <span style={{ font: "var(--text-title)", color: "var(--text-1)" }}>Solenoid</span>
          <button
            ref={close}
            type="button"
            onClick={onClose}
            style={{
              all: "unset",
              cursor: "pointer",
              marginLeft: "auto",
              minHeight: "var(--touch)",
              display: "flex",
              alignItems: "center",
              font: "var(--text-mono-control)",
              letterSpacing: "var(--tracking-control)",
              textTransform: "uppercase",
              color: "var(--text-3)",
            }}
          >
            Close
          </button>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", display: "flex", flexDirection: "column", gap: "var(--sp-7)", paddingTop: "var(--sp-5)" }}>
          {PHONE_NAV.map((group) => (
            <RailGroup key={group.label} label={group.label}>
              {group.items.map((label) => (
                <RailItem
                  key={label}
                  label={label}
                  selected={label === tab}
                  onClick={() => onTab(label)}
                  // A thumb, not a pointer: the rail's rows at touch height
                  // and in the phone's own size.
                  style={{ minHeight: "var(--touch)", font: "var(--text-phone-lede)", gap: "var(--sp-5)", padding: "0 var(--sp-4)" }}
                />
              ))}
            </RailGroup>
          ))}
        </div>
      </nav>
    </div>
  );
}

/** The screen's name and the agent's line under it. */
export function PhoneTitle({ title, lede }: { title: string; lede?: string }) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--sp-3)",
        padding: "0 var(--gutter-phone) var(--sp-7)",
        flexShrink: 0,
      }}
    >
      <h1 style={{ margin: 0, font: "var(--text-phone-display)", letterSpacing: "var(--tracking-display)", color: "var(--text-1)" }}>
        {title}
      </h1>
      {lede ? <p style={{ margin: 0, font: "var(--text-phone-lede)", color: "var(--text-3)", textWrap: "pretty" }}>{lede}</p> : null}
    </div>
  );
}

/** What I did not do, under the list. Nothing when nobody wrote one. */
export function PhoneRestraint({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <p style={{ margin: "var(--sp-8) 0 0", font: "var(--text-phone-note)", color: "var(--text-3)", textWrap: "pretty" }}>{children}</p>
  );
}

/**
 * The scrolling body under the title.
 *
 * The foot is padded by `--phone-scroll-pad`, which is the ask button plus
 * clearance: the disc floats over the bottom-right of the list, so the last row
 * has to be scrollable out from under it. It was ordinary breathing room while
 * there was no chat to open; the disc is here now, so this is back.
 */
export function PhoneBody({ children, style }: { children?: ReactNode; style?: CSSProperties }) {
  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        padding: "0 var(--gutter-phone) var(--phone-scroll-pad)",
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/** Something a write was refused with. One line above the list rather than a
 *  whole body, because the list underneath is still true and still usable. */
export function PhoneAlert({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <p
      role="alert"
      style={{
        margin: 0,
        padding: "var(--sp-5) var(--gutter-phone)",
        borderTop: "var(--border-alert)",
        borderBottom: "var(--border-alert)",
        background: "var(--surface-alert)",
        font: "var(--text-phone-note)",
        color: "var(--text-2)",
        textWrap: "pretty",
        flexShrink: 0,
      }}
    >
      <span
        style={{
          font: "var(--text-mono-label)",
          letterSpacing: "var(--tracking-label)",
          textTransform: "uppercase",
          color: "var(--danger-text)",
          marginRight: "var(--sp-4)",
        }}
      >
        {label}
      </span>
      {children}
    </p>
  );
}

/** What a screen says while it is reading, and when it could not. Same two
 *  states the desktop draws, in the phone's own measure. */
export function PhoneNotice({ label, text }: { label: string; text: string }) {
  return (
    <PhoneBody>
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-5)", paddingTop: "var(--sp-9)" }}>
        <span
          style={{
            font: "var(--text-mono-label)",
            letterSpacing: "var(--tracking-label)",
            textTransform: "uppercase",
            color: "var(--text-4)",
          }}
        >
          {label}
        </span>
        <p style={{ margin: 0, font: "var(--text-phone-lede)", color: "var(--text-2)", textWrap: "pretty" }}>{text}</p>
      </div>
    </PhoneBody>
  );
}

// Which frame the browser is, and which theme it wants.
//
// Both are readings of the browser rather than choices the app makes, so both
// are media queries and both re-read when the query changes — a window dragged
// narrow, a phone turned sideways, the system flipping to dark at sunset.
import { useEffect, useState } from "react";
import { clientLog } from "../log";
import type { Surface } from "./api";

/**
 * The breakpoint.
 *
 * "Below roughly 700px" is where the design says the system drops to its bones:
 * the rail flattens to a tab bar, the aside is deleted and the cards give way
 * to a timeline. It is written here once, as a number, because a component that
 * decided for itself would eventually disagree with the one beside it.
 *
 * A tablet is above it on purpose. The iPad is the desktop narrowed — rail at
 * 212px, cards intact — and the phone timeline on a tablet is wrong.
 */
export const PHONE_MAX = 699;

/** True while the viewport is a phone. Server-rendered as false: there is no
 *  window to measure, and the desktop is the frame the design starts from. */
export function usePhoneFrame(): boolean {
  return useMediaQuery(`(max-width: ${PHONE_MAX}px)`);
}

/**
 * Whether the system is asking for the dark theme.
 *
 * The desktop rail carries a button that flips Paper and Dusk. The phone has no
 * rail and the design draws no control in its place, so rather than invent one
 * the phone follows what the device already says it wants. That is the
 * platform's own signal, not a new affordance.
 */
export function usePrefersDusk(): boolean {
  return useMediaQuery("(prefers-color-scheme: dark)");
}

/**
 * Whether the app is running installed rather than in a browser tab.
 *
 * Two signals, because one of them is not enough. `display-mode` is the
 * standard and is what a Mac dock app and Android answer to; iOS only started
 * reporting it in 16.4, and before that a home-screen app is only identifiable
 * by `navigator.standalone`, which is Apple's own and older than the spec.
 *
 * Neither changes while the app is open — you cannot install it out from under
 * itself — so the non-standard half is read once rather than subscribed to.
 */
export function useInstalled(): boolean {
  const byDisplayMode = useMediaQuery("(display-mode: standalone), (display-mode: fullscreen)");
  return byDisplayMode || APPLE_STANDALONE;
}

/**
 * Make the page behind the phone frame the frame's own colour.
 *
 * The theme is set on a wrapper inside the app, so `body` kept Paper's canvas
 * whatever the phone was drawing. Installed on an iPhone the system's status
 * bar takes the page's colour, and anywhere the frame stops short of the
 * window the page shows; over a Dusk app both were pale. Putting the theme on
 * <html> makes the page the app's colour (base.css paints the phone's page
 * with --surface-app), and the same colour is written to the theme-color tags,
 * which is the other place a browser reads its bars' colour from.
 */
export function usePhonePage(dusk: boolean): void {
  useEffect(() => {
    const root = document.documentElement;
    if (dusk) root.dataset.theme = "dusk";
    else delete root.dataset.theme;

    const tags = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
    const before = tags.map((tag) => tag.content);
    const colour = asHex(getComputedStyle(document.body).backgroundColor);
    if (colour) for (const tag of tags) tag.content = colour;

    return () => {
      delete root.dataset.theme;
      tags.forEach((tag, index) => {
        tag.content = before[index] ?? tag.content;
      });
    };
  }, [dusk]);
}

/**
 * Tell the installed frame how tall the window really is.
 *
 * An iPhone home-screen app is laid out from the top of the screen, under the
 * status bar, but iOS 26 reports its viewport one status bar shorter than the
 * screen: 100dvh ends that far above the bottom edge, about where the screen's
 * corners start to curve, and the composer floats above an empty strip. When
 * the page is under the status bar (the top inset is not 0) and the window is
 * short of the screen by no more than a status bar, the screen's height is the
 * true one and is published as --app-height for the frame.
 *
 * Both conditions are there so this stops by itself: a window that really does
 * start below the status bar has no top inset, and a fixed iOS has no
 * shortfall.
 *
 * Stretched like this, what a screen ends in still sat about 14px too low on
 * an iPhone: the last line under the chat composer was cut by the bottom
 * edge. Why is not known (the numbers iOS reports say it should clear), so
 * the foot is raised by FOOT_LIFT while the stretch is in force, and the
 * numbers themselves are logged once so the next change can be made from
 * them rather than from a screenshot.
 */
const FOOT_LIFT = 16;

export function useAppHeight(installed: boolean): void {
  useEffect(() => {
    if (!installed) return;
    const root = document.documentElement;
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px)";
    document.body.appendChild(probe);
    const measure = () => {
      const under = Number.parseFloat(getComputedStyle(probe).paddingTop) > 0;
      const short = window.screen.height - window.innerHeight;
      const portrait = window.innerHeight > window.innerWidth;
      if (under && portrait && short > 0 && short <= 100) {
        root.style.setProperty("--app-height", `${window.screen.height}px`);
        root.style.setProperty("--phone-foot", `calc(env(safe-area-inset-bottom, 0px) + ${FOOT_LIFT}px)`);
      } else {
        root.style.removeProperty("--app-height");
        root.style.removeProperty("--phone-foot");
      }
    };
    measure();
    window.addEventListener("resize", measure);
    // Once the first screen has drawn: after the stretch, so the frame's own
    // rectangle is the one being lived with.
    const report = setTimeout(() => clientLog("info", `installed viewport ${JSON.stringify(viewportReading())}`, { component: "viewport" }), 2_000);
    return () => {
      clearTimeout(report);
      window.removeEventListener("resize", measure);
      probe.remove();
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--phone-foot");
    };
  }, [installed]);
}

/** Every number that bears on where the frame's edges fall, as the device
 *  reports them. Lengths are measured off a probe, since env() and the
 *  viewport units cannot be read any other way. */
function viewportReading(): Record<string, unknown> {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;top:0;left:0;width:0";
  document.body.appendChild(probe);
  const length = (value: string) => {
    probe.style.height = value;
    return probe.getBoundingClientRect().height;
  };
  const rect = (selector: string) => {
    const box = document.querySelector(selector)?.getBoundingClientRect();
    return box ? { top: box.top, bottom: box.bottom, height: box.height } : null;
  };
  const reading = {
    inner: [window.innerWidth, window.innerHeight],
    screen: [window.screen.width, window.screen.height],
    avail: [window.screen.availWidth, window.screen.availHeight],
    client: [document.documentElement.clientWidth, document.documentElement.clientHeight],
    visual: window.visualViewport
      ? { height: window.visualViewport.height, offsetTop: window.visualViewport.offsetTop, pageTop: window.visualViewport.pageTop, scale: window.visualViewport.scale }
      : null,
    dvh: length("100dvh"),
    svh: length("100svh"),
    lvh: length("100lvh"),
    vh: length("100vh"),
    insetTop: length("env(safe-area-inset-top, 0px)"),
    insetBottom: length("env(safe-area-inset-bottom, 0px)"),
    appHeight: document.documentElement.style.getPropertyValue("--app-height") || null,
    frame: rect('[data-frame="phone"]'),
    body: rect("body"),
    lastField: (() => {
      const fields = document.querySelectorAll('[data-frame="phone"] :is(input, textarea)');
      const box = fields[fields.length - 1]?.getBoundingClientRect();
      return box ? { top: box.top, bottom: box.bottom } : null;
    })(),
    scroll: [window.scrollX, window.scrollY],
    standalone: (navigator as Navigator & { standalone?: boolean }).standalone ?? null,
    agent: navigator.userAgent,
  };
  probe.remove();
  return reading;
}

/** A computed colour as #rrggbb. The tokens are oklch, which not every reader
 *  of a meta tag parses; a canvas does the conversion the browser would. */
function asHex(colour: string): string | null {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return null;
  context.fillStyle = colour;
  context.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
  return `#${[red, green, blue].map((part) => part.toString(16).padStart(2, "0")).join("")}`;
}

const APPLE_STANDALONE =
  typeof navigator !== "undefined" && (navigator as Navigator & { standalone?: boolean }).standalone === true;

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => (typeof window === "undefined" ? false : window.matchMedia(query).matches));

  useEffect(() => {
    const list = window.matchMedia(query);
    // Read once on subscribe as well: the query can have changed between the
    // first render and this effect, and the app would then draw the wrong frame
    // until something else happened to resize the window.
    setMatches(list.matches);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

/** What to ask the API for, given the frame. The two names are deliberately
 *  the same word: the query parameter is this reading, sent. */
export function surfaceOf(phone: boolean): Surface {
  return phone ? "phone" : "desktop";
}

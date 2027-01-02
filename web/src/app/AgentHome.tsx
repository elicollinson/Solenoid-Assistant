import { CollectionsView } from "./CollectionsView";
import { PiView } from "./PiView";
import { ScreeningView } from "./ScreeningView";
import { useRunLater } from "./WorkflowRunLater";
import { useEffect, useState, type CSSProperties } from "react";
import { MonoLabel } from "../kit";
import { usePhoneFrame } from "./frame";
import { PhoneHome } from "./phone/PhoneHome";
import { ActivityView } from "./ActivityView";
import { AgentAside } from "./AgentAside";
import { AgentRail, RAIL_SHAPE } from "./AgentRail";
import { CalendarDetail } from "./CalendarDetail";
import { CalendarView } from "./CalendarView";
import { ChatView } from "./ChatView";
import { KnowledgeObject } from "./KnowledgeObject";
import { RecommendationDetail } from "./RecommendationDetail";
import { RecommendationsView, type LocalStance } from "./RecommendationsView";
import { ReminderDetail } from "./ReminderDetail";
import { RemindersView, type LocalMark } from "./RemindersView";
import { ThingsIKnowView } from "./ThingsIKnowView";
import { WorkflowDetail, runGoing, type WorkflowEdits, type WorkflowTrigger } from "./WorkflowDetail";
import { isRunPermission } from "./settle";
import { WorkflowsView } from "./WorkflowsView";
import { useChat } from "./chat";
import { useVoiceMode } from "./useVoiceMode";
import { ChatSessionContext, useChatSession } from "./ChatSession";
import { VoiceIndicator } from "./VoiceIndicator";
import { isDeferredWrite, pendingDecisionFor, withoutResolved } from "./settle";
import {
  useCalendar,
  useCalendarItem,
  useActivity,
  useHome,
  useKnowledge,
  useKnowledgeObject,
  answerDeferredWrite as writeDeferred,
  approveWorkflow,
  continueWorkflow,
  answerRecommendation as writeAnswer,
  useRecommendation,
  useRecommendations,
  useReminder,
  useReminders,
  pauseWorkflow,
  runWorkflow,
  saveInstructions,
  saveWorkflowPermission,
  stopWorkflow,
  useWorkflow,
  useWorkflows,
  type ActivityFilter,
  type HomeAction,
  type HomeFeedItem,
  type HomePayload,
  type WorkflowRunAccepted,
} from "./api";

/**
 * The design's frame is 1240×840.
 *
 * Kept at that size where there is room, and allowed to fill a smaller window
 * rather than overflow it — the three columns are what carries the layout, not
 * the exact canvas.
 *
 * Installed as a Mac app it fills instead, for the same reason the phone's does:
 * the border, the corners and the shadow draw a window sitting on a desk, and
 * the OS is already drawing the real one around them.
 */
const frame = (): CSSProperties => ({
  // The border is inside the 1240, not added to it — otherwise the frame is
  // 1242px wide in any window narrower than that and the whole app scrolls
  // sideways by two pixels. The phone frame is built the same way, and the
  // same two pixels were the more obvious bug there.
  position: "relative",
  boxSizing: "border-box",
  width: "100%",
  height: "100dvh",
  overflow: "hidden",
  display: "grid",
  gridTemplateColumns: "var(--rail-w) 1fr var(--aside-w)",
  background: "var(--surface-app)",
  color: "var(--text-2)",
  border: "none",
  borderRadius: 0,
  boxShadow: "none",
  font: "var(--text-body)",
});

/** Where you are. `slug` names the one thing you opened — a workflow's slug or
 *  a reminder's id — and `tab` only means anything under Workflows. An
 *  action's navigate effect is written in exactly these three fields. */
interface Route {
  view: string;
  slug?: string;
  tab?: string;
  /** Set by Run on the workflow table: open this one with its trigger form
   *  already asking, rather than merely opening it. */
  ask?: boolean;
}

/** Conversation and audio outlive every destination, including frame changes. */
export function AgentHome() {
  const phone = usePhoneFrame();
  const chat = useChat(phone ? "phone" : "desktop");
  const voice = useVoiceMode({ conversationId: chat.openId, onTurnComplete: chat.reload, ensureConversation: chat.start });
  return (
    <ChatSessionContext value={{ chat, voice }}>
      {phone ? <PhoneHome /> : <DesktopHome />}
    </ChatSessionContext>
  );
}

const VIEWS = ["Chat", "Activity", "Calendar", "Reminders", "Things I know", "Recommendations", "Collections", "Workflows", "Pi", "Screening"];

/** `#/Workflows/weekly-digest/Runs` ⇄ a Route. `ask` is a one-shot and stays out. */
export function routeFromHash(hash: string): Route {
  const [view, slug, tab] = hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  if (!view || !VIEWS.includes(view)) return { view: "Chat" };
  return { view, slug: slug || undefined, tab: slug && tab ? tab : undefined };
}

export function hashFromRoute(route: Route): string {
  return "#/" + [route.view, route.slug, route.slug && route.tab].filter(Boolean).map((part) => encodeURIComponent(part as string)).join("/");
}

/**
 * Where you are, kept in the URL: a reload lands back on the same screen, and
 * the browser's Back steps out of a detail instead of out of the app.
 */
function useHashRoute(): [Route, (route: Route) => void] {
  const [route, setRoute] = useState<Route>(() => routeFromHash(window.location.hash));
  useEffect(() => {
    const onPop = () => setRoute(routeFromHash(window.location.hash));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const go = (next: Route) => {
    const hash = hashFromRoute(next);
    if (hash !== window.location.hash) window.history.pushState(null, "", hash);
    setRoute(next);
  };
  return [route, go];
}

const THEME_KEY = "solenoid.theme";

function initialTheme(): "paper" | "dusk" {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (saved === "paper" || saved === "dusk") return saved;
  } catch {
    // Storage blocked: fall through to the OS preference.
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dusk" : "paper";
}

function DesktopHome() {
  const { chat, voice } = useChatSession();
  const [theme, setTheme] = useState<"paper" | "dusk">(initialTheme);
  const [route, setRoute] = useHashRoute();

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Not remembered across reloads; nothing else depends on it.
    }
  }, [theme]);

  // Escape closes whatever detail is open, as its back link would — unless
  // you are typing, where Escape belongs to the field.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !route.slug) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      setRoute({ view: route.view });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  // Nothing writes to the database yet, so an action that resolves a decision
  // resolves it here: the entry turns done, the aside clears, and the header
  // recounts — the click-through the design specifies, with no side effect.
  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
  // Same bargain for a reminder closed or pushed from the list. Pausing a
  // workflow is not on this list any more: it is written, so what is on screen
  // is what the schedule and the Run button will actually honour.
  const [reminderMarks, setReminderMarks] = useState<ReadonlyMap<string, LocalMark>>(() => new Map());
  const [recommendationStances, setRecommendationStances] = useState<ReadonlyMap<string, LocalStance>>(() => new Map());
  // How many of the reminders and suggestions the rail was counting have since
  // been answered here. The rail's numbers are the server's; these are what is
  // no longer true about them.
  // Which deferred write is being run right now, and what went wrong if it
  // was refused. Separate from `resolved` because this one can fail: the rule
  // may have been narrowed to deny since the run asked.
  const [pendingWrite, setPendingWrite] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [remindersCleared, setRemindersCleared] = useState(0);
  const [recommendationsCleared, setRecommendationsCleared] = useState(0);
  const [homeNonce, setHomeNonce] = useState(0);

  // On the table's slow timer too: the rail's "Nothing running" otherwise
  // holds from page load through a whole workflow run.
  const home = useHome("desktop", homeNonce + useTick(TABLE_TICK_MS));

  const invoke = (action: HomeAction, item?: HomeFeedItem) => {
    const effect = action.effect as { view?: string; id?: string; tab?: string } | null;
    if (effect && typeof effect.view === "string") {
      setRoute({ view: effect.view, slug: effect.id, tab: effect.tab });
      return;
    }
    const shell = home.status === "ready" ? home.data : null;
    const decisionId = action.decisionId ?? pendingDecisionFor(shell, action.id, item);

    // A `tool_call` is the one button on this page that DOES something rather
    // than closing a question: a workflow deferred a write because its
    // permission said a person decides, and this is that write being made. It
    // goes to the server and waits, where everything else settles locally.
    if (action.effectKind === "tool_call" || action.effectKind === "resolve") {
      if (decisionId && (action.effectKind === "tool_call" || isDeferredWrite(shell, action.id, item))) {
        answerDeferred(action.id, decisionId);
        return;
      }
    }
    // An answer to a paused write in a workflow run. It releases subagents on
    // the server, or fails them, so like a deferred write it waits for the
    // server rather than settling here.
    if (decisionId && isRunPermission(action)) {
      answerDeferred(action.id, decisionId);
      return;
    }
    if (decisionId) setResolved((current) => new Set(current).add(decisionId));
  };


  const markReminder = (id: string, mark: LocalMark, wasDue: boolean) => {
    if (wasDue && !reminderMarks.has(id)) setRemindersCleared((n) => n + 1);
    setReminderMarks((current) => new Map(current).set(id, mark));
  };

  // Answering a suggestion also closes the decision behind it, because the
  // Activity aside draws one of these as a card: leaving that open would have
  // the agent still asking on one screen what you already answered on another.
  //
  // The screen moves first and the write follows. An answer is one click and
  // the row it moves is right under the cursor, so waiting for the server would
  // show you a button that looks unpressed for as long as the round trip takes.
  // If the write is refused — you answered it in another tab, or I withdrew it
  // while this page was open — the row goes back to asking, which is the truth:
  // the next read would put it back there anyway.
  const answerRecommendation = (id: string, stance: LocalStance, wasOpen: boolean, action: HomeAction) => {
    const counted = wasOpen && !recommendationStances.has(id);
    if (counted) setRecommendationsCleared((n) => n + 1);
    setRecommendationStances((current) => new Map(current).set(id, stance));
    invoke(action);

    writeAnswer(id, stance).catch(() => {
      if (counted) setRecommendationsCleared((n) => Math.max(0, n - 1));
      setRecommendationStances((current) => {
        const next = new Map(current);
        next.delete(id);
        return next;
      });
    });
  };

  /**
   * A deferred write, answered.
   *
   * The screen waits for the server here, unlike every other button on this
   * page. The others close a question — true the instant you press them. This
   * one runs a tool that can still be refused by a rule narrowed since the run
   * asked, so moving the row first would show you a write as done that the
   * server was about to turn down.
   */
  const answerDeferred = (actionId: string, decisionId: string) => {
    // One at a time. These make real writes, and a double click is two.
    if (pendingWrite) return;
    setWriteError(null);
    setPendingWrite(actionId);
    writeDeferred(actionId)
      .then(() => {
        setResolved((current) => new Set(current).add(decisionId));
        setHomeNonce((n) => n + 1);
      })
      .catch((error: unknown) => {
        setWriteError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setPendingWrite(null));
  };

  const resolve = (decisionId: string) => setResolved((current) => new Set(current).add(decisionId));

  const toggleTheme = () => setTheme((t) => (t === "paper" ? "dusk" : "paper"));

  return (
    <div data-theme={theme === "dusk" ? "dusk" : undefined} style={frame()}>
      <AgentRail
        rail={
          home.status === "ready"
            ? withoutCleared(
                withoutCleared(withoutResolved(home.data, resolved).rail, "Reminders", remindersCleared),
                "Recommendations",
                recommendationsCleared,
              )
            : RAIL_SHAPE
        }
        selected={route.view}
        onSelect={(view) => setRoute({ view })}
        theme={theme}
        onToggleTheme={toggleTheme}
      />

      {/* Only Activity waits on the shell's read: it draws the header and the
          aside from it. Every other screen reads its own data and draws now. */}
      {route.view === "Activity" && home.status === "loading" ? <Notice label="Reading" text="Fetching what I did overnight." /> : null}
      {route.view === "Activity" && home.status === "error" ? (
        <Notice
          label="No answer"
          text={`I couldn't reach the API — ${home.message}. Start it with \`bun run start:server\`, and seed it with \`bun run db:seed\` if you haven't yet.`}
        />
      ) : null}

      {writeError ? (
        <Notice
          label="Not written"
          text={`${writeError} Nothing changed; the question is still open, and re-reading will say so.`}
        />
      ) : null}

      {route.view === "Chat" ? <ChatView chat={chat} voice={voice} /> : null}
      {route.view !== "Chat" ? <VoiceIndicator voice={voice} onReturn={() => setRoute({ view: "Chat" })} /> : null}
      {route.view === "Collections" ? <CollectionsView /> : null}
      {route.view === "Pi" ? (
        <PiView
          route={{ projectId: route.slug ?? null, sessionId: route.tab ?? null }}
          go={(next) => setRoute({ view: "Pi", slug: next.projectId ?? undefined, tab: next.sessionId ?? undefined })}
        />
      ) : null}
      {route.view === "Screening" ? <ScreeningView run={route.slug ?? null} onAll={() => setRoute({ view: "Screening" })} /> : null}


      {home.status === "ready" && route.view === "Activity" ? (
        <Activity home={home.data} resolved={resolved} onInvoke={invoke} onChanged={() => setHomeNonce((n) => n + 1)} />
      ) : null}

      {route.view === "Workflows" ? (
        <Workflows route={route} setRoute={setRoute} onInvoke={invoke} />
      ) : null}

      {route.view === "Reminders" ? (
        <Reminders route={route} setRoute={setRoute} marks={reminderMarks} onMark={markReminder} onInvoke={invoke} onResolve={resolve} />
      ) : null}

      {route.view === "Calendar" ? <Calendar route={route} setRoute={setRoute} onInvoke={invoke} /> : null}

      {route.view === "Things I know" ? <Knowledge route={route} setRoute={setRoute} /> : null}

      {route.view === "Recommendations" ? (
        <Recommendations
          route={route}
          setRoute={setRoute}
          stances={recommendationStances}
          onAnswer={answerRecommendation}
        />
      ) : null}
    </div>
  );
}

/**
 * The feed and the aside are one destination and one recount: a gate closed
 * here has to drop out of the header's sentence and the aside's list together,
 * or the two halves of the same screen disagree about what is still waiting.
 */
function Activity({
  home,
  resolved,
  onInvoke,
  onChanged,
}: {
  home: HomePayload;
  resolved: ReadonlySet<string>;
  onInvoke: (action: HomeAction, item?: HomeFeedItem) => void;
  /** The feed was written to (a repeat dismissed): recount the rail. */
  onChanged: () => void;
}) {
  const shown = withoutResolved(home, resolved);
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [feedNonce, setFeedNonce] = useState(0);
  const feed = useActivity(filter, feedNonce);
  return (
    <>
      <ActivityView
        header={shown.header}
        feed={feed}
        filter={filter}
        onFilter={setFilter}
        resolved={resolved}
        onInvoke={onInvoke}
        onDismissed={() => {
          setFeedNonce((n) => n + 1);
          onChanged();
        }}
      />
      <AgentAside aside={shown.aside} onInvoke={onInvoke} />
    </>
  );
}

/**
 * The week and one thing on it are one destination.
 *
 * The canvas stays mounted while the aside opens, which is what keeps week/day
 * and which day you were looking at: opening a block is not leaving the screen.
 * And the block you clicked is handed to the aside straight away, so only the
 * account and the pairs wait on the read.
 */
function Calendar({
  route,
  setRoute,
  onInvoke,
}: {
  route: Route;
  setRoute: (route: Route) => void;
  onInvoke: (action: HomeAction) => void;
}) {
  const list = useCalendar();
  const one = useCalendarItem(route.slug ?? null);

  if (list.status === "loading") return <Notice label="Reading" text="Laying out your week." />;
  if (list.status === "error") return <Notice label="No answer" text={`I couldn't read the week — ${list.message}.`} />;

  // The detail payload is a block plus everything behind it, so a thing opened
  // from outside the drawn week still has a header to draw.
  const drawn = route.slug ? list.data.items.find((item) => item.id === route.slug) : undefined;
  const open = drawn ?? (route.slug && one.status === "ready" ? one.data : null);

  return (
    <>
      <CalendarView
        calendar={list.data}
        selected={open?.id ?? null}
        detailOpen={open != null}
        onOpen={(id) => setRoute(id ? { view: "Calendar", slug: id } : { view: "Calendar" })}
      />
      {open ? (
        <CalendarDetail item={open} detail={one} onClose={() => setRoute({ view: "Calendar" })} onInvoke={onInvoke} />
      ) : null}
    </>
  );
}

/** The list and one suggestion are one destination, so they share a fetch seam
 *  rather than each being a branch in the surface above. */
function Recommendations({
  route,
  setRoute,
  stances,
  onAnswer,
}: {
  route: Route;
  setRoute: (route: Route) => void;
  stances: ReadonlyMap<string, LocalStance>;
  onAnswer: (id: string, stance: LocalStance, wasOpen: boolean, action: HomeAction) => void;
}) {
  const list = useRecommendations();
  const one = useRecommendation(route.slug ?? null);

  if (route.slug) {
    if (one.status === "loading") return <Notice label="Reading" text="Opening it." />;
    if (one.status === "error") return <Notice label="No answer" text={`I couldn't open that one — ${one.message}.`} />;
    const recommendation = one.data;
    return (
      <RecommendationDetail
        recommendation={recommendation}
        stance={stances.get(recommendation.id)}
        onAnswer={(stance, wasOpen, action) => onAnswer(recommendation.id, stance, wasOpen, action)}
        onBack={() => setRoute({ view: "Recommendations" })}
      />
    );
  }

  if (list.status === "loading") return <Notice label="Reading" text="Listing what I'd change about how I work." />;
  if (list.status === "error") return <Notice label="No answer" text={`I couldn't list them — ${list.message}.`} />;
  return (
    <RecommendationsView
      recommendations={list.data}
      stances={stances}
      onAnswer={onAnswer}
      onOpen={(id) => setRoute({ view: "Recommendations", slug: id })}
    />
  );
}

/** The store and one memory are one destination, so they share a fetch seam
 *  rather than each being a branch in the surface above. */
function Knowledge({ route, setRoute }: { route: Route; setRoute: (route: Route) => void }) {
  const list = useKnowledge();
  const one = useKnowledgeObject(route.slug ?? null);

  if (route.slug) {
    if (one.status === "loading") return <Notice label="Reading" text="Opening it." />;
    if (one.status === "error") return <Notice label="No answer" text={`I couldn't open that one — ${one.message}.`} />;
    return <KnowledgeObject memory={one.data} onBack={() => setRoute({ view: "Things I know" })} />;
  }

  if (list.status === "loading") return <Notice label="Reading" text="Going through what I've written down." />;
  if (list.status === "error") return <Notice label="No answer" text={`I couldn't read the store — ${list.message}.`} />;
  return <ThingsIKnowView knowledge={list.data} onOpen={(id) => setRoute({ view: "Things I know", slug: id })} />;
}

/** The list and one reminder are one destination, so they share a fetch seam
 *  rather than each being a branch in the surface above. */
function Reminders({
  route,
  setRoute,
  marks,
  onMark,
  onInvoke,
  onResolve,
}: {
  route: Route;
  setRoute: (route: Route) => void;
  marks: ReadonlyMap<string, LocalMark>;
  onMark: (id: string, mark: LocalMark, wasDue: boolean) => void;
  onInvoke: (action: HomeAction) => void;
  onResolve: (decisionId: string) => void;
}) {
  const list = useReminders();
  const one = useReminder(route.slug ?? null);

  if (route.slug) {
    if (one.status === "loading") return <Notice label="Reading" text="Opening it." />;
    if (one.status === "error") return <Notice label="No answer" text={`I couldn't open that one — ${one.message}.`} />;
    const reminder = one.data;
    return (
      <ReminderDetail
        reminder={reminder}
        mark={marks.get(reminder.id)}
        onMark={(mark, wasDue) => onMark(reminder.id, mark, wasDue)}
        onBack={() => setRoute({ view: "Reminders" })}
        // A gate's button closes the gate as well as doing whatever it says,
        // so the aside and the header stop counting it.
        onInvoke={(action) => {
          if (reminder.gate) onResolve(reminder.gate.id);
          onInvoke(action);
        }}
      />
    );
  }

  if (list.status === "loading") return <Notice label="Reading" text="Listing what I'm holding for you." />;
  if (list.status === "error") return <Notice label="No answer" text={`I couldn't list them — ${list.message}.`} />;
  return <RemindersView reminders={list.data} marks={marks} onMark={onMark} onOpen={(id) => setRoute({ view: "Reminders", slug: id })} />;
}

/** The table and one workflow are one destination, so they share a fetch seam
 *  rather than each being a branch in the surface above. */
function Workflows({
  route,
  setRoute,
  onInvoke,
}: {
  route: Route;
  setRoute: (route: Route) => void;
  onInvoke: (action: HomeAction) => void;
}) {
  if (route.slug) return <One route={route} setRoute={setRoute} onInvoke={onInvoke} />;
  return <All setRoute={setRoute} />;
}

/**
 * A write, and the re-read that has to follow it.
 *
 * Every mutation on this surface is the same three lines — mark busy, send it,
 * ask the server what is true now — so they are written once. Nothing is
 * applied optimistically: pausing a workflow decides whether the scheduler will
 * fire it, and a screen that says paused while the server disagrees is worse
 * than one that takes a beat to say it.
 */
function useWrites(): {
  busy: boolean;
  error: string | null;
  reads: number;
  /** Force a re-read without writing — what a timer does. */
  reread: () => void;
  run: (write: () => Promise<unknown>) => void;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reads, setReads] = useState(0);

  return {
    busy,
    error,
    reads,
    reread: () => setReads((n) => n + 1),
    run: (write) => {
      setBusy(true);
      setError(null);
      write()
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => {
          setReads((n) => n + 1);
          setBusy(false);
        });
    },
  };
}

function All({ setRoute }: { setRoute: (route: Route) => void }) {
  const writes = useWrites();
  const { chat } = useChatSession();
  // The table is the one place a run someone started elsewhere — the cron
  // worker, a second tab, curl — shows up, so it re-reads on a slow timer.
  // Both counters only ever go up, so their sum is a stable cache key.
  const workflows = useWorkflows("desktop", useTick(TABLE_TICK_MS) + writes.reads);
  if (workflows.status === "loading") return <Notice label="Reading" text="Listing everything I run." />;
  if (workflows.status === "error") return <Notice label="No answer" text={`I couldn't list them — ${workflows.message}.`} />;
  return (
    <WorkflowsView
      workflows={workflows.data}
      busy={writes.busy}
      error={writes.error}
      onTogglePause={(slug, paused) => writes.run(() => pauseWorkflow(slug, paused))}
      onOpen={(slug) => setRoute({ view: "Workflows", slug })}
      onRun={(slug) => setRoute({ view: "Workflows", slug, tab: "Summary", ask: true })}
      onAddPipe={(goal) => {
        void chat.start().then((id) => {
          if (id) chat.send(`/create-pipe ${goal}`, id);
        });
        setRoute({ view: "Chat" });
      }}
    />
  );
}

/** How often each surface asks again. The detail is watching something move;
 *  the table is only catching up with what someone else started. */
const RUNNING_TICK_MS = 2000;
const TABLE_TICK_MS = 15000;

function One({
  route,
  setRoute,
  onInvoke,
}: {
  route: Route;
  setRoute: (route: Route) => void;
  onInvoke: (action: HomeAction) => void;
}) {
  const slug = route.slug ?? "";
  // Writing is what has to invalidate: `reads` bumps once per write, and then
  // on a timer for as long as a run is going.
  const writes = useWrites();
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [opened, setOpened] = useState<WorkflowRunAccepted | null>(null);

  const workflow = useWorkflow(slug, "desktop", writes.reads);
  // By the run, not the mark: a paused workflow's mark is idle while the run
  // it started before the pause is still going, and that run still moves.
  const running = workflow.status === "ready" && runGoing(workflow.data);
  const tick = useTick(running ? RUNNING_TICK_MS : null);
  const later = useRunLater(slug, writes.reread);

  useEffect(() => {
    if (tick > 0) writes.reread();
  }, [tick]);

  const start = (args: Record<string, string>) => {
    setStarting(true);
    setRefused(null);
    runWorkflow(slug, args)
      .then((accepted) => {
        setOpened(accepted);
        writes.reread();
      })
      .catch((error: unknown) => {
        setRefused(error instanceof Error ? error.message : String(error));
        // What refused it may have changed since this page last read: show it.
        writes.reread();
      })
      .finally(() => setStarting(false));
  };

  if (workflow.status === "loading") return <Notice label="Reading" text="Opening the run." />;
  if (workflow.status === "error") return <Notice label="No answer" text={`I couldn't open ${slug} — ${workflow.message}.`} />;

  const trigger: WorkflowTrigger = {
    pending: starting,
    error: refused,
    started: opened?.label ?? null,
    onRun: start,
    // A new request begins clean. The last run's label is what closes the
    // form once a run is accepted; left in place, it closed the form for the
    // NEXT run the moment it opened, and a workflow could not be run twice.
    onClear: () => {
      setRefused(null);
      setOpened(null);
    },
  };

  const edits: WorkflowEdits = {
    busy: writes.busy,
    error: writes.error,
    onStop: () => writes.run(() => stopWorkflow(slug)),
    onInstructions: (text) => writes.run(() => saveInstructions(slug, text)),
    // Either can clear what refused the last Run, so that refusal goes with it.
    onPermission: (capability, mode) => {
      setRefused(null);
      writes.run(() => saveWorkflowPermission(slug, capability, mode));
    },
    onContinue: () => writes.run(() => continueWorkflow(slug)),
    onApprove: () => {
      setRefused(null);
      writes.run(() => approveWorkflow(slug));
    },
  };

  return (
    <WorkflowDetail
      // Keyed, so opening a second workflow starts on its own Summary tab with
      // its own form closed rather than inheriting the first one's.
      key={slug}
      workflow={workflow.data}
      tab={route.tab ?? "Summary"}
      onTab={(tab) => setRoute({ ...route, tab, ask: false })}
      paused={workflow.data.paused}
      onTogglePause={() => writes.run(() => pauseWorkflow(slug, !workflow.data.paused))}
      onBack={() => setRoute({ view: "Workflows" })}
      onInvoke={(action) => {
        onInvoke(action);
        writes.reread();
      }}
      trigger={trigger}
      later={later}
      edits={edits}
      askOnOpen={route.ask === true}
      nonce={writes.reads}
    />
  );
}

/**
 * A counter that goes up every `ms`, or never when `ms` is null.
 *
 * The server cannot tell the browser that a run moved, so the browser asks. It
 * is a count rather than a boolean because what reads it is a fetch key: the
 * same value twice would be the same question and would not re-read.
 */
function useTick(ms: number | null): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (ms == null) return;
    const timer = setInterval(() => setTick((n) => n + 1), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return tick;
}

/** The rail counts what still wants you. Answering one here has to take it off
 *  the count, or the badge goes on claiming something the list no longer shows. */
function withoutCleared(rail: HomePayload["rail"], label: string, cleared: number): HomePayload["rail"] {
  if (cleared === 0) return rail;
  return {
    ...rail,
    groups: rail.groups.map((group) => ({
      ...group,
      items: group.items.map((item) =>
        item.label === label && item.count != null ? { ...item, count: Math.max(0, item.count - cleared) || null } : item,
      ),
    })),
  };
}

function Notice({ label, text }: { label: string; text: string }) {
  return (
    <main style={{ display: "flex", flexDirection: "column", gap: "var(--sp-5)", padding: "var(--sp-10)", gridColumn: "2 / span 2" }}>
      <MonoLabel>{label}</MonoLabel>
      <p style={{ margin: 0, font: "var(--text-body)", color: "var(--text-2)", textWrap: "pretty", maxWidth: "var(--measure)" }}>{text}</p>
    </main>
  );
}

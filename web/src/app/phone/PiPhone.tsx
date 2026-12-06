// Pi at 390px: three screens in one frame.
//
// Folders, one folder's sessions, one session. The desktop shows the first two
// side by side in its aside; here each is a screen of its own and you drill
// down, coming back with the link at the top rather than the tab bar — the
// same shape Chat has on the phone, one level deeper.
//
// It sits under the Workflows entry of the bar, the way Reminders sits under
// Calendar: the rail groups both as Automation, and five bar slots are all a
// phone has.
//
// Folders are added on the desktop. Typing an absolute path on a phone
// keyboard is nobody's idea of a feature, and the list is short and changes
// rarely.
import { useEffect, useState, type ReactNode } from "react";
import { Button, Composer, ConversationRow, MonoLabel, StatusMark } from "../../kit";
import { PiScroll, PiTranscript, StopButton } from "../PiBlocks";
import { pathTail, sessionMark } from "../PiView";
import { ago, piHash, piRouteFromHash, sessionTitle, startPiSession, usePiCommands, usePiLists, usePiSession, usePiStatus } from "../pi";
import { PhoneBody, PhoneNotice, PhoneScreen, PhoneTitle, type PhoneTab } from "./chrome";

const CONTROL = {
  font: "var(--text-mono-control)",
  letterSpacing: "var(--tracking-control)",
  textTransform: "uppercase",
} as const;

function BackLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        all: "unset",
        cursor: "pointer",
        display: "inline-flex",
        alignItems: "center",
        minHeight: "var(--touch)",
        alignSelf: "flex-start",
        padding: "0 var(--sp-4)",
        margin: "0 calc(var(--sp-4) * -1)",
        ...CONTROL,
        color: "var(--text-3)",
      }}
    >
      {children}
    </button>
  );
}

const EDGE = { margin: "0 calc(-1 * var(--gutter-phone))", padding: "var(--sp-6) var(--gutter-phone)" };

export function PiPhone({
  tab,
  onTab,
}: {
  tab: PhoneTab;
  onTab: (tab: PhoneTab) => void;
}) {
  // Where you are is in the address, as it is on the desktop and in the same
  // form, so a link to a session opens that session on either frame and a
  // reload leaves you where you were.
  const [projectId, setProjectId] = useState<string | null>(() => piRouteFromHash(window.location.hash)?.projectId ?? null);
  // `undefined` is the session list; null is a new session not yet started.
  const [sessionId, setSessionId] = useState<string | null | undefined>(
    () => piRouteFromHash(window.location.hash)?.sessionId ?? undefined,
  );
  useEffect(() => {
    const next = piHash({ projectId, sessionId: sessionId ?? null });
    if (next !== window.location.hash) window.history.replaceState(null, "", next);
  }, [projectId, sessionId]);
  // Leaving for another tab takes the address with it, or a reload from Chat
  // would come back here.
  useEffect(
    () => () => {
      if (piRouteFromHash(window.location.hash)) {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
    },
    [],
  );
  const status = usePiStatus();
  const ready = status.status === "ready" && status.data.reachable;
  const lists = usePiLists(ready, projectId);
  const view = usePiSession(ready && sessionId ? sessionId : null, lists.refresh);
  const commands = usePiCommands(ready, projectId);
  const [starting, setStarting] = useState(false);
  // A session's name is a sentence, and at title size it is three lines: a
  // fifth of the screen, over a transcript that is the reason you are here.
  // So it rides as one clipped line at the top right, and is drawn in full
  // only while asked for: tap it to read it, touch the transcript and it
  // folds away again. A session not yet started has nothing under it to make
  // room for, and says "New session" in full.
  const [titleOpen, setTitleOpen] = useState(false);
  useEffect(() => setTitleOpen(false), [sessionId]);
  const [startError, setStartError] = useState<string | null>(null);

  const projects = lists.projects.status === "ready" ? lists.projects.data.projects : [];
  const project = projects.find((candidate) => candidate.id === projectId) ?? null;
  const sessions = lists.sessions.status === "ready" ? lists.sessions.data.sessions : [];
  const chrome = { tab, onTab };

  // ---- one session, or a new one ------------------------------------------
  if (project && sessionId !== undefined) {
    const session = view.session ?? sessions.find((candidate) => candidate.id === sessionId) ?? null;
    const state = sessionId ? view.state : "idle";
    const send = (text: string) => {
      if (sessionId) return view.send(text);
      if (starting) return;
      setStartError(null);
      setStarting(true);
      startPiSession(project.id, text)
        .then((started) => {
          lists.refresh();
          setSessionId(started.sessionId);
        })
        .catch((error: unknown) => setStartError(error instanceof Error ? error.message : String(error)))
        .finally(() => setStarting(false));
    };
    const title = sessionId ? sessionTitle(session) ?? "Session" : "New session";
    const full = titleOpen || !sessionId;
    return (
      <PhoneScreen
        {...chrome}
        meta={
          full ? undefined : (
            <button
              type="button"
              aria-expanded={false}
              aria-label={`Session: ${title}. Show the full name.`}
              onClick={() => setTitleOpen(true)}
              style={{
                all: "unset",
                boxSizing: "border-box",
                cursor: "pointer",
                display: "block",
                maxWidth: "52vw",
                height: "var(--touch)",
                lineHeight: "var(--touch)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {title}
            </button>
          )
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)", padding: `0 var(--gutter-phone) ${full ? "var(--sp-6)" : "var(--sp-2)"}`, flexShrink: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-4)" }}>
            <BackLink onClick={() => setSessionId(undefined)}>← {project.name}</BackLink>
            {state !== "idle" ? (
              <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "var(--sp-3)", font: "var(--text-mono)", color: "var(--text-3)", whiteSpace: "nowrap" }}>
                <StatusMark state={state === "waiting" ? "attention" : "running"} size={11} />
                {state === "waiting" ? "waiting on you" : "working"}
              </span>
            ) : null}
            {sessionId ? (
              <span style={state === "idle" ? { marginLeft: "auto" } : undefined}>
                <StopButton view={view} touch />
              </span>
            ) : null}
          </div>
          {full ? (
            <h1
              onClick={sessionId ? () => setTitleOpen(false) : undefined}
              style={{ margin: 0, font: "var(--text-phone-title)", letterSpacing: "var(--tracking-title)", color: "var(--text-1)", textWrap: "pretty" }}
            >
              {title}
            </h1>
          ) : null}
        </div>
        <PiScroll
          key={sessionId ?? "new"}
          onReach={titleOpen ? () => setTitleOpen(false) : undefined}
          style={{ borderTop: "var(--border)", padding: "0 var(--gutter-phone) var(--sp-8)" }}
        >
            {sessionId && view.status === "error" ? <Note>I couldn't read it — {view.message}.</Note> : null}
            {!sessionId ? <Note>Nothing said yet. Whatever you send starts a new pi session in {project.name}.</Note> : null}
            {sessionId ? <PiTranscript view={view} touch /> : null}
            {startError ? <Note>pi did not start — {startError}</Note> : null}
        </PiScroll>
        <div style={{ padding: "var(--sp-5) var(--gutter-phone) var(--sp-6)", borderTop: "var(--border)", background: "var(--surface-panel)", flexShrink: 0 }}>
          <Composer
            size="touch"
            onSend={send}
            busy={starting || state === "running"}
            waiting={state === "waiting"}
            placeholder="Tell pi what to do"
            label="Message pi"
            commands={commands}
            style={{ borderTop: "none", padding: 0 }}
          />
        </div>
      </PhoneScreen>
    );
  }

  // ---- one folder's sessions ----------------------------------------------
  if (project) {
    return (
      <PhoneScreen {...chrome} meta={`${sessions.length} session${sessions.length === 1 ? "" : "s"}`}>
        <div style={{ display: "flex", flexDirection: "column", padding: "0 var(--gutter-phone)", flexShrink: 0 }}>
          <BackLink onClick={() => setProjectId(null)}>← Folders</BackLink>
        </div>
        <PhoneTitle title={project.name} lede={pathTail(project.path, 44)} />
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", borderTop: "var(--border)", background: "var(--surface-panel)", padding: "0 var(--gutter-phone) var(--sp-8)" }}>
          {sessions.map((session) => (
            <ConversationRow
              key={session.id}
              touch
              title={sessionTitle(session)}
              lede={`${session.messageCount} message${session.messageCount === 1 ? "" : "s"}`}
              when={ago(session.updatedAt)}
              state={sessionMark(session.state, session.messageCount)}
              onOpen={() => setSessionId(session.id)}
              style={EDGE}
            />
          ))}
          {lists.sessions.status === "ready" && !sessions.length ? <Note>No sessions in this folder yet.</Note> : null}
        </div>
        <div style={{ padding: "var(--sp-6) var(--gutter-phone)", borderTop: "var(--border)", flexShrink: 0 }}>
          <Button variant="affirm" size="touch" onClick={() => setSessionId(null)} style={{ width: "100%" }}>
            Start a new one
          </Button>
        </div>
      </PhoneScreen>
    );
  }

  // ---- folders -------------------------------------------------------------
  return (
    <PhoneScreen {...chrome} meta={ready ? `${projects.length} folder${projects.length === 1 ? "" : "s"}` : undefined}>
      <PhoneTitle title="Pi" lede="Coding sessions on the Mac. Pick a folder to see what is running in it." />
      {status.status === "loading" ? <PhoneNotice label="Reading" text="Asking the Mac about pi." /> : null}
      {status.status === "error" ? <PhoneNotice label="No answer" text={`I couldn't ask about pi — ${status.message}.`} /> : null}
      {status.status === "ready" && !status.data.reachable ? (
        <PhoneNotice label="Not available" text={status.data.detail ?? "pi is not reachable."} />
      ) : null}
      {ready ? (
        <PhoneBody style={{ borderTop: "var(--border)", background: "var(--surface-panel)" }}>
          {projects.map((candidate) => (
            <div
              key={candidate.id}
              role="button"
              tabIndex={0}
              onClick={() => setProjectId(candidate.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") setProjectId(candidate.id);
              }}
              style={{
                ...EDGE,
                cursor: "pointer",
                display: "grid",
                gridTemplateColumns: "18px 1fr auto",
                gap: "var(--sp-5)",
                alignItems: "center",
                minHeight: "var(--touch)",
                borderBottom: "var(--border)",
              }}
            >
              <StatusMark state={candidate.liveCount ? "running" : "idle"} size={11} />
              <span style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                <span style={{ font: "var(--text-phone-head)", color: "var(--text-1)" }}>{candidate.name}</span>
                <span style={{ font: "var(--text-mono-meta)", color: "var(--text-4)", overflow: "hidden", whiteSpace: "nowrap" }}>
                  {pathTail(candidate.path, 40)}
                </span>
              </span>
              <MonoLabel>{candidate.sessionCount || ""}</MonoLabel>
            </div>
          ))}
          {lists.projects.status === "ready" && !projects.length ? (
            <Note>No folders yet. Add one from the desktop, by its path on the Mac.</Note>
          ) : null}
        </PhoneBody>
      ) : null}
    </PhoneScreen>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p style={{ margin: 0, padding: "var(--sp-8) 0", font: "var(--text-phone-lede)", color: "var(--text-3)", textWrap: "pretty" }}>
      {children}
    </p>
  );
}

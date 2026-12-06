import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Button, Composer, ConversationRow, MonoLabel, StatusMark, type State } from "../kit";
import { PiScroll, PiTranscript, StopButton } from "./PiBlocks";
import {
  ago,
  sessionTitle,
  startPiSession,
  usePiLists,
  usePiCommands,
  usePiSession,
  usePiStatus,
  type PiLists,
  type PiProject,
  type PiSessionState,
  type PiSessionSummary,
} from "./pi";

/** Same bounded column as Chat, so the two transcripts sit in the same place. */
const COLUMN: CSSProperties = { width: "100%", maxWidth: 880, marginInline: "auto" };

export interface PiRoute {
  projectId: string | null;
  sessionId: string | null;
}

/** A session's place among the four marks: asking, working, or simply there. */
export function sessionMark(state: PiSessionState, messageCount: number): State {
  if (state === "waiting") return "attention";
  if (state === "running") return "running";
  return messageCount ? "done" : "idle";
}

/**
 * Pi, on the desktop: coding-agent sessions running on the Mac.
 *
 * Laid out as Chat is, because it is the same act — a transcript in the
 * middle, and in the aside the other things like the one you are looking at.
 * Here those come in two levels: the folders pi works in, and under the open
 * one, its sessions.
 *
 * A session is pi's own file. Ones started from a terminal are listed beside
 * ones started here, and opening either only reads it; a pi process is
 * started when you say something, and let go after it has sat idle.
 */
export function PiView({ route, go }: { route: PiRoute; go: (route: PiRoute) => void }) {
  const status = usePiStatus();
  const ready = status.status === "ready" && status.data.reachable;
  const lists = usePiLists(ready, route.projectId);
  const view = usePiSession(ready ? route.sessionId : null, lists.refresh);
  const commands = usePiCommands(ready, route.projectId);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const projects = lists.projects.status === "ready" ? lists.projects.data.projects : [];
  const project = projects.find((candidate) => candidate.id === route.projectId) ?? null;
  const sessions = lists.sessions.status === "ready" ? lists.sessions.data.sessions : [];
  const listed = sessions.find((session) => session.id === route.sessionId) ?? null;
  const session = view.session ?? listed;
  // The stream knows the state first; the list catches up on its next read.
  const state = route.sessionId ? view.state : "idle";

  const send = (text: string) => {
    if (route.sessionId) return view.send(text);
    if (!project || starting) return;
    setStartError(null);
    setStarting(true);
    startPiSession(project.id, text)
      .then(({ sessionId }) => {
        lists.refresh();
        go({ projectId: project.id, sessionId });
      })
      .catch((error: unknown) => setStartError(error instanceof Error ? error.message : String(error)))
      .finally(() => setStarting(false));
  };

  const title = route.sessionId ? sessionTitle(session) ?? "Session" : project ? `New session in ${project.name}` : "Pi";
  const lede = !ready
    ? null
    : route.sessionId
      ? session?.cwd ?? null
      : project
        ? project.path
        : "Coding sessions on this Mac. Pick a folder to see its sessions, or start one.";

  return (
    <>
      <main style={{ gridColumn: "2", display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0 }}>
        <header style={{ padding: "var(--sp-9) var(--sp-10) 18px", borderBottom: "var(--border)" }}>
          {/* The title has the column to itself. The model, state and Stop sit
              on the line under it with the path: beside the title they took
              two thirds of the width whenever pi was working and squeezed the
              title to a word a line. */}
          <div style={{ ...COLUMN, display: "flex", flexDirection: "column", gap: "var(--sp-2)" }}>
              <h1
                style={{
                  margin: 0,
                  font: "var(--text-display)",
                  letterSpacing: "var(--tracking-display)",
                  color: "var(--text-1)",
                  textWrap: "pretty",
                  // A session is titled by its first prompt, which can be a
                  // paragraph. Two lines of it is a title; more is the prompt.
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                }}
              >
                {title}
              </h1>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--sp-6)", minHeight: 28 }}>
              {lede ? (
                <p
                  style={{
                    margin: 0,
                    // A path is a machine fact, so it is set in mono; the
                    // sentence that stands in for one is prose.
                    font: route.sessionId || project ? "var(--text-mono)" : "var(--text-body)",
                    color: "var(--text-3)",
                    maxWidth: "var(--measure)",
                    overflowWrap: "anywhere",
                    minWidth: 0,
                  }}
                >
                  {lede}
                </p>
              ) : <span />}
            {route.sessionId ? (
              <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-4)", flexShrink: 0 }}>
                {view.model ? <ModelChip model={view.model} /> : null}
                <StateLine state={state} connected={view.connected} />
                <StopButton view={view} />
              </div>
            ) : null}
            </div>
          </div>
        </header>

        <PiScroll
          key={route.sessionId ?? "none"}
          style={{ padding: "0 var(--sp-10) var(--sp-9)" }}
          innerStyle={{ ...COLUMN, display: "flex", flexDirection: "column" }}
        >
            {status.status === "error" ? <Notice>I couldn't ask about pi — {status.message}.</Notice> : null}
            {status.status === "ready" && !status.data.reachable ? <Notice>{status.data.detail}</Notice> : null}
            {ready && lists.projects.status === "error" ? (
              <Notice>I couldn't read the projects — {lists.projects.message}.</Notice>
            ) : null}
            {ready && lists.projects.status === "ready" && !projects.length ? (
              <Notice>No folders yet. Add one on the right, by its path on this Mac, and pi can be started in it.</Notice>
            ) : null}
            {ready && project && !route.sessionId ? (
              <Notice>Nothing said yet. Whatever you send starts a new pi session in this folder.</Notice>
            ) : null}
            {route.sessionId && view.status === "error" ? <Notice>I couldn't read it — {view.message}.</Notice> : null}
            {route.sessionId ? <PiTranscript view={view} /> : null}
            {startError ? (
              <p role="alert" style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--danger-text)" }}>
                pi did not start — {startError}
              </p>
            ) : null}
        </PiScroll>

        {ready && (project || route.sessionId) ? (
          <footer style={{ padding: "var(--sp-6) var(--sp-10) var(--sp-8)", borderTop: "var(--border)", background: "var(--surface-panel)" }}>
            <div style={COLUMN}>
              <Composer
                onSend={send}
                busy={starting || state === "running"}
                waiting={state === "waiting"}
                placeholder={route.sessionId ? "Tell pi what to do next" : "Tell pi what to do"}
                label="Message pi"
                commands={commands}
                style={{ borderTop: "none", padding: 0 }}
              />
            </div>
          </footer>
        ) : null}
      </main>

      <aside
        style={{
          gridColumn: "3",
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
          borderLeft: "var(--border)",
          background: "var(--surface-panel)",
        }}
      >
        <ProjectList lists={lists} projects={projects} ready={ready} selected={route.projectId} onOpen={(id) => go({ projectId: id, sessionId: null })} />
        {project ? (
          <SessionList
            sessions={sessions}
            loading={lists.sessions.status === "loading"}
            selected={route.sessionId}
            onOpen={(id) => go({ projectId: project.id, sessionId: id })}
            onNew={() => go({ projectId: project.id, sessionId: null })}
          />
        ) : null}
      </aside>
    </>
  );
}

function ModelChip({ model }: { model: string }) {
  return (
    <span
      title={model}
      style={{
        maxWidth: 180,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        padding: "4px 9px",
        borderRadius: "var(--radius-control)",
        background: "var(--surface-raised)",
        border: "var(--border)",
        color: "var(--text-3)",
        font: "var(--text-mono-meta)",
        textTransform: "uppercase",
        letterSpacing: "0.06em",
      }}
    >
      {model}
    </span>
  );
}

function StateLine({ state, connected }: { state: PiSessionState; connected: boolean }) {
  if (!connected) return <span style={{ font: "var(--text-mono)", color: "var(--text-4)" }}>reconnecting</span>;
  if (state === "idle") return null;
  return (
    <span style={{ display: "flex", alignItems: "center", gap: "var(--sp-3)" }}>
      <StatusMark state={state === "waiting" ? "attention" : "running"} size={11} />
      <span style={{ font: "var(--text-mono)", color: "var(--text-3)" }}>
        {state === "waiting" ? "waiting on you" : "working"}
      </span>
    </span>
  );
}

const ASIDE_HEAD: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "var(--sp-5)",
  padding: "var(--sp-8) var(--sp-8) var(--sp-6)",
  borderBottom: "var(--border)",
};

const HEAD_BUTTON: CSSProperties = {
  font: "var(--text-mono-control)",
  letterSpacing: "var(--tracking-control)",
  textTransform: "uppercase",
};

function ProjectList({
  lists,
  projects,
  ready,
  selected,
  onOpen,
}: {
  lists: PiLists;
  projects: PiProject[];
  ready: boolean;
  selected: string | null;
  onOpen: (id: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);

  const add = () => {
    if (!path.trim()) return;
    setError(null);
    lists
      .addProject(path.trim())
      .then((project) => {
        setPath("");
        setAdding(false);
        onOpen(project.id);
      })
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  };

  return (
    // With a folder open its sessions take the rest of the column, so the list
    // is held to under half of it. With none open there is nothing below, and
    // capping it only hid folders behind a scroll nobody could see was there.
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, ...(selected ? { maxHeight: "45%" } : { flex: 1 }) }}>
      <div style={ASIDE_HEAD}>
        <MonoLabel style={{ letterSpacing: "0.14em" }}>Folders</MonoLabel>
        {ready ? (
          <Button variant="bare" size="sm" onClick={() => setAdding(!adding)} style={HEAD_BUTTON}>
            {adding ? "Close" : "Add"}
          </Button>
        ) : null}
      </div>
      {adding ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
          style={{ display: "flex", flexDirection: "column", gap: "var(--sp-3)", padding: "var(--sp-6) var(--sp-8)", borderBottom: "var(--border)" }}
        >
          <input
            aria-label="Folder path on this Mac"
            value={path}
            placeholder="/Users/you/Code/project"
            autoFocus
            spellCheck={false}
            onChange={(event) => setPath(event.target.value)}
            style={{
              boxSizing: "border-box",
              width: "100%",
              padding: "8px var(--sp-4)",
              borderRadius: "var(--radius-control)",
              border: "var(--border-strong)",
              background: "var(--surface-raised)",
              color: "var(--text-1)",
              font: "var(--text-mono)",
            }}
          />
          <Button type="submit" variant="quiet" size="sm" disabled={!path.trim()}>
            Add this folder
          </Button>
          {error ? (
            <span role="alert" style={{ font: "var(--text-body-sm)", color: "var(--danger-text)", textWrap: "pretty" }}>
              {error}
            </span>
          ) : null}
        </form>
      ) : null}
      <div style={{ overflow: "auto", minHeight: 0 }}>
        {projects.map((project) => (
          <ProjectRow key={project.id} project={project} selected={project.id === selected} onOpen={() => onOpen(project.id)} />
        ))}
      </div>
    </div>
  );
}

/** Clipped from the left: the end of a path is what tells two folders apart. */
export function pathTail(path: string, limit = 30): string {
  return path.length > limit ? `…${path.slice(path.length - limit + 1)}` : path;
}

function ProjectRow({ project, selected, onOpen }: { project: PiProject; selected: boolean; onOpen: () => void }) {
  const [lit, setLit] = useState(false);
  const row = useRef<HTMLButtonElement>(null);
  // The open folder is always on show: the list scrolls once sessions take
  // their share of the column, and the one you just added is at its end.
  useEffect(() => {
    if (selected) row.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  return (
    <button
      ref={row}
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={onOpen}
      onPointerEnter={() => setLit(true)}
      onPointerLeave={() => setLit(false)}
      style={{
        all: "unset",
        boxSizing: "border-box",
        width: "100%",
        cursor: "pointer",
        display: "grid",
        gridTemplateColumns: "13px 1fr auto",
        gap: "var(--sp-5)",
        alignItems: "center",
        padding: "var(--sp-5) var(--sp-8)",
        borderBottom: "var(--border)",
        background: selected ? "var(--surface-selected)" : lit ? "var(--surface-hover)" : "transparent",
        transition: "background var(--dur) var(--ease)",
      }}
    >
      <StatusMark state={project.liveCount ? "running" : "idle"} size={11} />
      <span style={{ display: "flex", flexDirection: "column", gap: "var(--sp-1)", minWidth: 0 }}>
        <span style={{ font: "var(--text-ui-sm)", fontWeight: 500, color: "var(--text-1)" }}>{project.name}</span>
        <span
          title={project.path}
          style={{ font: "var(--text-mono-meta)", color: "var(--text-4)", overflow: "hidden", whiteSpace: "nowrap" }}
        >
          {pathTail(project.path)}
        </span>
      </span>
      <span style={{ font: "var(--text-mono-meta)", color: "var(--text-4)" }}>{project.sessionCount || ""}</span>
    </button>
  );
}

function SessionList({
  sessions,
  loading,
  selected,
  onOpen,
  onNew,
}: {
  sessions: PiSessionSummary[];
  loading: boolean;
  selected: string | null;
  onOpen: (id: string) => void;
  onNew: () => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, borderTop: "var(--border-strong)" }}>
      <div style={ASIDE_HEAD}>
        <MonoLabel style={{ letterSpacing: "0.14em" }}>Sessions</MonoLabel>
        <Button variant="bare" size="sm" onClick={onNew} style={HEAD_BUTTON}>
          New
        </Button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        {sessions.map((session) => (
          <ConversationRow
            key={session.id}
            title={sessionTitle(session)}
            lede={`${session.messageCount} message${session.messageCount === 1 ? "" : "s"}`}
            when={ago(session.updatedAt)}
            state={sessionMark(session.state, session.messageCount)}
            selected={session.id === selected}
            onOpen={() => onOpen(session.id)}
          />
        ))}
        {!loading && !sessions.length ? (
          <p style={{ margin: 0, padding: "var(--sp-7) var(--sp-8)", font: "var(--text-body-sm)", color: "var(--text-3)", textWrap: "pretty" }}>
            No sessions in this folder yet.
          </p>
        ) : null}
      </div>
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p style={{ margin: 0, padding: "var(--sp-9) 0", font: "var(--text-body)", color: "var(--text-3)", textWrap: "pretty" }}>
      {children}
    </p>
  );
}

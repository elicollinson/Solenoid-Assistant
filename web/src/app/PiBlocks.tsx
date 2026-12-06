// What a pi transcript is drawn with, on either frame.
//
// As much of Chat's vocabulary as fits: the same turn (your words a bubble,
// the agent's prose), the same collapsed thinking, the same sunken mono strip
// for tool calls, the same approval panel for a question. The one thing pi
// needs that Chat does not is the *output* of a call — a coding agent's work
// is mostly what `bash` printed — so a call here opens to its arguments and
// result where Chat's stops at a name.
import { useState, type CSSProperties, type ReactNode } from "react";
import { ApprovalBubble, Button, ChatTurn, MonoLabel, StatusMark, type ApprovalChoice } from "../kit";
import { useFollowBottom } from "./chat";
import { ReasoningAccordion } from "./ChatBlocks";
import { PiMarkdown } from "./PiMarkdown";
import { clock, type PiDialog, type PiDialogAnswer, type PiNotice, type PiSessionView, type PiToolBlock, type PiTurn } from "./pi";

/** The first line of a call's arguments, short enough to sit beside its name. */
function argLine(block: PiToolBlock): string {
  try {
    const args = JSON.parse(block.args) as Record<string, unknown>;
    const first = Object.values(args).find((value) => typeof value === "string" || typeof value === "number");
    const text = String(first ?? "").split("\n")[0]!;
    return text.length > 64 ? `${text.slice(0, 63)}…` : text;
  } catch {
    return "";
  }
}

const PRE = {
  margin: 0,
  padding: "var(--sp-3) var(--sp-4)",
  maxHeight: 280,
  overflow: "auto",
  borderRadius: "var(--radius-control)",
  background: "var(--surface-panel)",
  border: "var(--border)",
  font: "var(--text-mono)",
  color: "var(--text-2)",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
} as const;

function ToolRow({ block }: { block: PiToolBlock }) {
  const [open, setOpen] = useState(false);
  const failed = block.isError === true;
  const arg = argLine(block);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)" }}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        style={{
          all: "unset",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          gap: "var(--sp-3)",
          minWidth: 0,
          font: "inherit",
          color: failed ? "var(--danger-text)" : "inherit",
        }}
      >
        <span style={{ color: "var(--accent)", flexShrink: 0 }}>{open ? "▾" : "▸"}</span>
        <StatusMark state={block.state === "running" ? "running" : failed ? "failed" : "done"} size={9} />
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {block.name}
          {arg ? <span style={{ color: "var(--text-4)" }}>{` ${arg}`}</span> : null}
          {block.state === "running" ? <span style={{ color: "var(--text-4)" }}>{" · running"}</span> : null}
          {failed ? " · failed" : null}
        </span>
      </button>
      {open ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)", paddingLeft: 18 }}>
          <pre style={PRE}>{block.args}</pre>
          {block.result ? <pre style={PRE}>{block.result}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}

function ToolStrip({ blocks, touch }: { blocks: PiToolBlock[]; touch: boolean }) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--sp-2)",
        padding: "var(--sp-3) var(--sp-4)",
        borderRadius: "var(--radius-control)",
        background: "var(--surface-sunken)",
        font: "var(--text-mono)",
        color: "var(--text-3)",
        maxWidth: touch ? "none" : "var(--measure)",
      }}
    >
      {blocks.map((block) => (
        <ToolRow key={block.id} block={block} />
      ))}
    </div>
  );
}

function Note({ children, touch }: { children: ReactNode; touch: boolean }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)", maxWidth: touch ? "none" : "var(--measure)" }}>
      <MonoLabel>Note</MonoLabel>
      <pre style={{ ...PRE, background: "var(--surface-sunken)", border: "none" }}>{children}</pre>
    </div>
  );
}

/**
 * One message. pi's assistant works in steps — think, call a tool, read the
 * result, think again — and each step is its own message, so `continued`
 * drops the stamp from every step after the first: one answer, signed once.
 */
function Turn({
  turn,
  continued,
  writing = false,
  touch,
}: {
  turn: PiTurn;
  continued: boolean;
  writing?: boolean;
  touch: boolean;
}) {
  const text = turn.blocks
    .filter((block) => block.kind === "text")
    .map((block) => block.text)
    .join("\n\n")
    .trim();
  if (turn.role === "note") return <Note touch={touch}>{text}</Note>;
  if (turn.role === "user") {
    return (
      <ChatTurn by="user" at={clock(turn.at)} touch={touch}>
        {text}
      </ChatTurn>
    );
  }
  const thinking = turn.blocks
    .filter((block) => block.kind === "thinking")
    .map((block) => block.text)
    .join("\n\n");
  const tools = turn.blocks.filter((block): block is PiToolBlock => block.kind === "tool");
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-3)" }}>
      <ChatTurn
        by="agent"
        name="Pi"
        at={clock(turn.at)}
        continued={continued}
        touch={touch}
        reasoning={<ReasoningAccordion text={thinking} streaming={writing && !text && !tools.length} touch={touch} />}
        // The caret only while there is prose to end, or nothing at all yet:
        // once a tool is running its ring is what says the turn is alive.
        pending={writing && !tools.length}
      >
        {text ? <PiMarkdown text={text} touch={touch} /> : null}
      </ChatTurn>
      {tools.length ? <ToolStrip blocks={tools} touch={touch} /> : null}
    </div>
  );
}

function DialogCard({
  dialog,
  touch,
  onAnswer,
}: {
  dialog: PiDialog;
  touch: boolean;
  onAnswer: (answer: PiDialogAnswer) => void;
}) {
  const [text, setText] = useState(dialog.prefill ?? "");
  const typed = dialog.method === "input" || dialog.method === "editor";
  const choices: ApprovalChoice[] =
    dialog.method === "confirm"
      ? [
          { id: "yes", label: "Yes", stance: "affirm" },
          { id: "no", label: "No", stance: "quiet" },
        ]
      : dialog.method === "select"
        ? [
            ...(dialog.options ?? []).map((option) => ({ id: `option:${option}`, label: option, stance: "quiet" as const })),
            { id: "cancel", label: "Dismiss", stance: "bare" as const },
          ]
        : [
            { id: "send", label: "Send answer", stance: "affirm" },
            { id: "cancel", label: "Dismiss", stance: "bare" },
          ];
  return (
    <ApprovalBubble
      title={dialog.title || "Pi is asking"}
      why={dialog.message ?? null}
      hold="Pi has stopped here and is waiting for this answer."
      choices={choices}
      touch={touch}
      onChoose={(id) => {
        if (id === "yes") onAnswer({ confirmed: true });
        else if (id === "no") onAnswer({ confirmed: false });
        else if (id === "send") onAnswer({ value: text });
        else if (id.startsWith("option:")) onAnswer({ value: id.slice("option:".length) });
        else onAnswer({ cancelled: true });
      }}
    >
      {typed ? (
        <textarea
          aria-label={dialog.title || "Answer"}
          value={text}
          rows={dialog.method === "editor" ? 6 : 1}
          placeholder={dialog.placeholder}
          onChange={(event) => setText(event.target.value)}
          style={{
            resize: "vertical",
            boxSizing: "border-box",
            width: "100%",
            padding: "8px var(--sp-5)",
            borderRadius: "var(--radius-control)",
            border: "var(--border-strong)",
            background: "var(--surface-raised)",
            color: "var(--text-1)",
            font: touch ? "var(--text-phone-body)" : "var(--text-body)",
          }}
        />
      ) : null}
    </ApprovalBubble>
  );
}

const NOTICE_COLOR: Record<PiNotice["level"], string> = {
  info: "var(--text-3)",
  warning: "var(--text-2)",
  error: "var(--danger-text)",
};

/** The transcript: what was said, what is being written, and what is asked. */
export function PiTranscript({ view, touch = false }: { view: PiSessionView; touch?: boolean }) {
  const turns = view.writing ? [...view.turns, view.writing] : view.turns;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-8)", paddingTop: "var(--sp-6)" }}>
      {turns.map((turn, index) => (
        <Turn
          key={turn.id}
          turn={turn}
          continued={turn.role === "assistant" && turns[index - 1]?.role === "assistant"}
          writing={turn === view.writing}
          touch={touch}
        />
      ))}
      {view.state === "running" && !view.writing ? (
        <span style={{ display: "flex", alignItems: "center", gap: "var(--sp-3)", font: "var(--text-mono)", color: "var(--text-3)" }}>
          <StatusMark state="running" size={11} />
          Working
        </span>
      ) : null}
      {view.dialogs.map((dialog) => (
        <DialogCard key={dialog.id} dialog={dialog} touch={touch} onAnswer={(answer) => view.answer(dialog.id, answer)} />
      ))}
      {view.notices.map((notice) => (
        <span key={notice.key} style={{ font: "var(--text-mono)", color: NOTICE_COLOR[notice.level], overflowWrap: "anywhere" }}>
          {notice.text}
        </span>
      ))}
      {view.refusal ? (
        <p role="alert" style={{ margin: 0, font: touch ? "var(--text-phone-body)" : "var(--text-body-sm)", color: "var(--danger-text)" }}>
          That did not go through — {view.refusal}
        </p>
      ) : null}
    </div>
  );
}

/** Stop is the one control a running agent always needs within reach. */
export function StopButton({ view, touch = false }: { view: PiSessionView; touch?: boolean }) {
  if (view.state === "idle") return null;
  return (
    <Button variant="danger" size={touch ? "touch" : "sm"} onClick={view.stop}>
      Stop
    </Button>
  );
}

/**
 * The scrolling box a transcript sits in, kept at its end.
 *
 * A component rather than the hook used in place, for two reasons that were
 * both bugs. The hook attaches once, when it mounts, to whatever its refs hold
 * then: on the phone the transcript is the third screen, so the box did not
 * exist yet and nothing ever followed — a reply arrived below the fold and
 * sending looked like it had done nothing. And "following" is per transcript:
 * give this a `key` of the session, and opening another one starts at its end
 * even if you had scrolled up in the last.
 */
export function PiScroll({
  style,
  innerStyle,
  onReach,
  children,
}: {
  style?: CSSProperties;
  innerStyle?: CSSProperties;
  /** You put a finger or a wheel to the transcript. Not a scroll event: those
   *  also fire when the box follows new output or is resized, and whoever is
   *  listening wants to know about you. */
  onReach?: () => void;
  children: ReactNode;
}) {
  const { box, content } = useFollowBottom();
  return (
    <div ref={box} onTouchMove={onReach} onWheel={onReach} style={{ flex: 1, minHeight: 0, overflow: "auto", ...style }}>
      <div ref={content} style={innerStyle}>
        {children}
      </div>
    </div>
  );
}

import { useState, type CSSProperties } from "react";
import { Button, MonoLabel, Panel } from "../kit";
import type { WorkflowInputField } from "./api";
import { localToIso } from "./WorkflowRunLater";

/**
 * What a workflow needs before it can be started.
 *
 * Drawn from the fields the server sends rather than written per workflow, so a
 * workflow added to src/workflows/catalog.ts arrives here with its form already
 * made. The design has no text input in it — the editor is the one screen it
 * leaves out on purpose — so the control below is built from the same tokens
 * every kit component reads rather than promoted into the kit, which stays a
 * port of the design and not a place to invent.
 *
 * Nothing is validated here. The schema on the server is the one that decides,
 * and it is the only one that can — a second opinion in the browser is a second
 * thing to keep in step. What comes back from a refusal is put on screen.
 *
 * The same form asks for a run later: with `later` set it adds the time and
 * its button schedules instead of starting. One form and one set of values,
 * so what was typed for a run now is still there when it becomes a run later.
 */
export function WorkflowRunForm({
  inputs,
  pending,
  error,
  onRun,
  onCancel,
  later,
  touch = false,
}: {
  inputs: readonly WorkflowInputField[];
  pending: boolean;
  /** What the server said when it refused. Null while nothing is wrong. */
  error: string | null;
  onRun: (args: Record<string, string>) => void;
  onCancel: () => void;
  /** Set when the form is asking for one run at a later time rather than now.
   *  `onSchedule` is given that time as an ISO string. */
  later?: {
    pending: boolean;
    error: string | null;
    onSchedule: (at: string, args: Record<string, string>) => void;
  };
  /** Drawn in a phone sheet: buttons at touch height and stacked, and the
   *  controls at 16px so Safari does not zoom the page on focus. */
  touch?: boolean;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => defaults(inputs));
  const [when, setWhen] = useState("");
  const at = localToIso(when);
  const said = later ? later.error : error;

  const missing = inputs.filter((input) => input.required && !values[input.name]?.trim());
  const size = touch ? "touch" : "md";

  return (
    <Panel style={{ maxWidth: touch ? undefined : 560, gap: "var(--sp-6)" }}>
      <MonoLabel>{later ? "Run this later" : "Run this now"}</MonoLabel>

      <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-5)" }}>
        {later ? <Field input={WHEN} value={when} touch={touch} onChange={setWhen} /> : null}
        {inputs.map((input) => (
          <Field
            key={input.name}
            input={input}
            value={values[input.name] ?? ""}
            touch={touch}
            onChange={(next) => setValues((current) => ({ ...current, [input.name]: next }))}
          />
        ))}
      </div>

      {said ? (
        <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--danger-text)", textWrap: "pretty" }}>{said}</p>
      ) : null}

      <div
        style={
          touch
            ? { display: "flex", flexDirection: "column", gap: "var(--sp-3)" }
            : { display: "flex", alignItems: "center", gap: "var(--sp-3)" }
        }
      >
        {later ? (
          <Button
            variant="affirm"
            size={size}
            disabled={later.pending || missing.length > 0 || at == null}
            onClick={() => {
              if (at) later.onSchedule(at, values);
            }}
          >
            {later.pending ? "Scheduling…" : "Schedule it"}
          </Button>
        ) : (
          <Button
            variant="affirm"
            size={size}
            disabled={pending || missing.length > 0}
            onClick={() => onRun(values)}
          >
            {pending ? "Starting…" : "Run it"}
          </Button>
        )}
        <Button variant="bare" size={size} onClick={onCancel}>
          Not now
        </Button>
        {missing.length ? (
          <span style={{ font: "var(--text-mono-meta)", color: "var(--text-4)" }}>
            {missing.map((input) => input.label.toLowerCase()).join(" and ")} first
          </span>
        ) : null}
      </div>
    </Panel>
  );
}

/** The one field the form adds for a run later: when, on this browser's clock. */
const WHEN: WorkflowInputField = {
  name: "when",
  label: "When",
  kind: "datetime",
  required: true,
  placeholder: null,
  default: null,
  help: "Your local time. It runs once, then. If the workflow is paused or already running, it starts when it next can.",
};

/** Everything prefilled the way the server said it would fall back anyway. */
function defaults(inputs: readonly WorkflowInputField[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const input of inputs) values[input.name] = input.default == null ? "" : String(input.default);
  return values;
}

const CONTROL: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  padding: "7px 10px",
  border: "var(--border-strong)",
  borderRadius: "var(--radius-control)",
  background: "var(--surface-app)",
  color: "var(--text-1)",
  font: "var(--text-body-sm)",
  outline: "none",
};

/* `datetime-local` is what the browser has, and what it gives back is a local
   wall clock with no zone on it — which is exactly what someone typing "from
   Tuesday morning" means. The server parses it in its own zone, the one the
   whole product runs in. */
const TYPE: Record<WorkflowInputField["kind"], string> = {
  text: "text",
  textarea: "text",
  number: "number",
  datetime: "datetime-local",
};

function Field({
  input,
  value,
  touch,
  onChange,
}: {
  input: WorkflowInputField;
  value: string;
  touch: boolean;
  onChange: (value: string) => void;
}) {
  const [focused, setFocused] = useState(false);
  const style: CSSProperties = {
    ...CONTROL,
    borderColor: focused ? "var(--accent)" : undefined,
    ...(touch ? { font: "var(--text-phone-lede)", padding: "10px 12px" } : null),
  };

  return (
    <label style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)" }}>
      <MonoLabel>
        {input.label}
        {input.required ? " ·" : ""}
      </MonoLabel>
      {input.kind === "textarea" ? (
        <textarea
          rows={4}
          value={value}
          placeholder={input.placeholder ?? undefined}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(event) => onChange(event.target.value)}
          style={{ ...style, resize: "vertical", font: "var(--text-mono)", lineHeight: 1.5 }}
        />
      ) : (
        <input
          type={TYPE[input.kind]}
          value={value}
          placeholder={input.placeholder ?? undefined}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(event) => onChange(event.target.value)}
          style={style}
        />
      )}
      {input.help ? (
        <span style={{ font: "var(--text-mono-meta)", color: "var(--text-4)" }}>{input.help}</span>
      ) : null}
    </label>
  );
}

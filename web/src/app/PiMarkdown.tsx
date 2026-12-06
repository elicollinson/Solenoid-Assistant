// What pi writes, drawn as what it is.
//
// A coding agent answers in markdown — a fenced diff, a list of files, a table
// of results — and as plain text that is a page of backticks and asterisks.
// Chat's agent writes prose and is drawn as prose; this one is not, so its
// text goes through a renderer.
//
// Only pi's own words. What you typed is yours and stays as typed, and a
// tool's output is shown raw in its row: both are text somebody needs to read
// exactly, not a document.
//
// react-markdown builds elements, never HTML: raw HTML in the source is shown
// as text and `javascript:` links are dropped, which matters because this
// text is another model's and may quote files a stranger wrote.
import { isValidElement, type CSSProperties, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

const HEAD: CSSProperties = { margin: 0, color: "var(--text-1)", textWrap: "balance" };

const CODE_BLOCK: CSSProperties = {
  margin: 0,
  padding: "var(--sp-4) var(--sp-5)",
  borderRadius: "var(--radius-control)",
  background: "var(--surface-sunken)",
  border: "var(--border)",
  font: "var(--text-mono)",
  color: "var(--text-2)",
  // Code keeps its lines; a long one scrolls inside the block rather than
  // wrapping into something that no longer reads as code.
  whiteSpace: "pre",
  overflowX: "auto",
  maxWidth: "100%",
};

const INLINE_CODE: CSSProperties = {
  font: "var(--text-mono)",
  fontSize: "0.92em",
  padding: "1px 5px",
  borderRadius: "var(--radius-control)",
  background: "var(--surface-sunken)",
  border: "var(--border)",
  color: "var(--text-1)",
  overflowWrap: "anywhere",
};

const CELL: CSSProperties = { padding: "var(--sp-2) var(--sp-4)", borderBottom: "var(--border)", textAlign: "left", verticalAlign: "top" };

/** The text of a fence: `pre` is handed the <code> element, not its string. */
function fenced(children: ReactNode): ReactNode {
  return isValidElement<{ children?: ReactNode }>(children) ? children.props.children : children;
}

export function PiMarkdown({ text, touch = false }: { text: string; touch?: boolean }) {
  const list: CSSProperties = { margin: 0, paddingLeft: touch ? 22 : 26, display: "flex", flexDirection: "column", gap: "var(--sp-2)" };
  return (
    <div
      style={{
        // The turn around this keeps line breaks as written; markdown has its
        // own idea of a paragraph, and the newlines between its blocks are not
        // lines to draw.
        whiteSpace: "normal",
        display: "flex",
        flexDirection: "column",
        gap: "var(--sp-4)",
        minWidth: 0,
        overflowWrap: "anywhere",
      }}
    >
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p style={{ margin: 0 }}>{children}</p>,
          h1: ({ children }) => <h3 style={{ ...HEAD, font: "var(--text-title)" }}>{children}</h3>,
          h2: ({ children }) => <h4 style={{ ...HEAD, font: "var(--text-title)" }}>{children}</h4>,
          h3: ({ children }) => <h5 style={{ ...HEAD, font: "inherit", fontWeight: 600 }}>{children}</h5>,
          h4: ({ children }) => <h6 style={{ ...HEAD, font: "inherit", fontWeight: 600 }}>{children}</h6>,
          ul: ({ children }) => <ul style={list}>{children}</ul>,
          ol: ({ children }) => <ol style={list}>{children}</ol>,
          li: ({ children }) => <li style={{ paddingLeft: 2 }}>{children}</li>,
          strong: ({ children }) => <strong style={{ fontWeight: 600, color: "var(--text-1)" }}>{children}</strong>,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer noopener" style={{ color: "var(--accent)", textDecoration: "underline", textUnderlineOffset: 3 }}>
              {children}
            </a>
          ),
          blockquote: ({ children }) => (
            <blockquote style={{ margin: 0, paddingLeft: "var(--sp-5)", borderLeft: "var(--border-strong)", color: "var(--text-3)", display: "flex", flexDirection: "column", gap: "var(--sp-3)" }}>
              {children}
            </blockquote>
          ),
          hr: () => <hr style={{ margin: 0, border: "none", borderTop: "var(--border)", width: "100%" }} />,
          // A fence arrives as <pre><code>. The block draws the code itself, so
          // a one-line fence is not mistaken for code in a sentence and given
          // a chip inside its own block.
          pre: ({ children }) => (
            <pre style={CODE_BLOCK}>
              <code style={{ font: "inherit" }}>{fenced(children)}</code>
            </pre>
          ),
          code: ({ children }) => <code style={INLINE_CODE}>{children}</code>,
          table: ({ children }) => (
            <div style={{ overflowX: "auto", maxWidth: "100%" }}>
              <table style={{ borderCollapse: "collapse", font: touch ? "var(--text-phone-note)" : "var(--text-body-sm)" }}>{children}</table>
            </div>
          ),
          th: ({ children }) => <th style={{ ...CELL, color: "var(--text-1)", fontWeight: 600, borderBottom: "var(--border-strong)" }}>{children}</th>,
          td: ({ children }) => <td style={CELL}>{children}</td>,
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}

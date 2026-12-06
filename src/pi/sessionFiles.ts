// Reading pi's session store.
//
// pi keeps every session as a JSONL file under ~/.pi/agent/sessions, one
// folder per working directory. That store is the record: the daemon never
// keeps its own copy of a transcript, so a session started from a terminal,
// or by anything else that runs pi, shows up here the same as one started
// from Solenoid — and nothing here can disagree with what pi will resume.
//
// The format is pi's documented one (docs/session-format.md in the pi
// package): a header line, then entries linked by id/parentId into a tree.
// What is drawn is the active branch: the path from the last entry written
// back to the root.
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { contentText, turnsFromMessages, type RawMessage } from "./transcript";
import type { PiTurn } from "../shared/pi";

export interface SessionFile {
  id: string;
  path: string;
  cwd: string;
  name: string | null;
  firstPrompt: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  model: string | null;
}

export interface ParsedSession extends SessionFile {
  /** The active branch's messages, oldest first. */
  messages: RawMessage[];
}

/** Where pi keeps sessions, honouring the same overrides pi itself reads. */
export function sessionsDir(env: Record<string, string | undefined> = process.env): string {
  if (env.PI_CODING_AGENT_SESSION_DIR) return env.PI_CODING_AGENT_SESSION_DIR;
  const agentDir = env.PI_CODING_AGENT_DIR ?? join(env.HOME ?? homedir(), ".pi", "agent");
  return join(agentDir, "sessions");
}

type Entry = Record<string, unknown>;

function parseLines(text: string): Entry[] {
  const entries: Entry[] = [];
  // Split on LF only. A session line can hold U+2028 inside a JSON string,
  // and a splitter that treats that as a line end would cut the record.
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed as Entry);
    } catch {
      // A half-written last line while pi is appending. The next read has it.
    }
  }
  return entries;
}

/** The entries from the last one written back to the root, oldest first. */
function activeBranch(entries: Entry[]): Entry[] {
  const byId = new Map<string, Entry>();
  let leaf: Entry | undefined;
  for (const entry of entries) {
    if (typeof entry.id !== "string" || entry.type === "session") continue;
    byId.set(entry.id, entry);
    leaf = entry;
  }
  const branch: Entry[] = [];
  const seen = new Set<string>();
  for (let at = leaf; at && !seen.has(at.id as string); ) {
    seen.add(at.id as string);
    branch.push(at);
    at = typeof at.parentId === "string" ? byId.get(at.parentId) : undefined;
  }
  return branch.reverse();
}

export function parseSession(path: string, text: string, updatedAt: string): ParsedSession | null {
  const entries = parseLines(text);
  const header = entries[0];
  if (!header || header.type !== "session" || typeof header.id !== "string") return null;

  const messages: RawMessage[] = [];
  let name: string | null = null;
  let model: string | null = null;
  for (const entry of activeBranch(entries)) {
    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      messages.push(entry.message as RawMessage);
    } else if (entry.type === "custom_message") {
      // An extension's injected message. It has no nested message object, so
      // it is given the shape of one; the entry time stands in for the
      // millisecond timestamp real messages carry.
      messages.push({
        role: "custom",
        content: entry.content,
        display: entry.display,
        timestamp: Date.parse(String(entry.timestamp)),
      });
    } else if (entry.type === "session_info" && typeof entry.name === "string") {
      name = entry.name.trim() || null;
    } else if (entry.type === "model_change" && typeof entry.modelId === "string") {
      model = entry.modelId;
    }
  }

  let firstPrompt: string | null = null;
  let messageCount = 0;
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    messageCount++;
    if (message.role === "user") firstPrompt ??= contentText(message.content).slice(0, 200) || null;
    else if (typeof message.model === "string") model = message.model;
  }

  return {
    id: header.id,
    path,
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    name,
    firstPrompt,
    createdAt: typeof header.timestamp === "string" ? header.timestamp : updatedAt,
    updatedAt,
    messageCount,
    model,
    messages,
  };
}

export function sessionTurns(session: ParsedSession, settled: boolean): PiTurn[] {
  return turnsFromMessages(session.messages, settled);
}

/**
 * The session store, read on demand.
 *
 * Summaries are cached against each file's size and modification time, so
 * listing a folder of large transcripts costs a `stat` per file after the
 * first read rather than a parse.
 */
export class SessionStore {
  private cache = new Map<string, { stamp: string; file: SessionFile }>();

  constructor(private readonly dir: string = sessionsDir()) {}

  async list(): Promise<SessionFile[]> {
    const files: SessionFile[] = [];
    const live = new Set<string>();
    let folders: string[];
    try {
      folders = await readdir(this.dir);
    } catch {
      return []; // pi has never run here.
    }
    for (const folder of folders) {
      let names: string[];
      try {
        names = await readdir(join(this.dir, folder));
      } catch {
        continue; // A stray file beside the folders.
      }
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const path = join(this.dir, folder, name);
        live.add(path);
        const file = await this.summary(path);
        if (file) files.push(file);
      }
    }
    for (const path of this.cache.keys()) if (!live.has(path)) this.cache.delete(path);
    return files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async find(id: string): Promise<SessionFile | null> {
    return (await this.list()).find((file) => file.id === id) ?? null;
  }

  async read(id: string): Promise<ParsedSession | null> {
    const file = await this.find(id);
    return file ? this.parse(file.path) : null;
  }

  private async parse(path: string): Promise<ParsedSession | null> {
    try {
      const info = await stat(path);
      return parseSession(path, await Bun.file(path).text(), info.mtime.toISOString());
    } catch {
      return null;
    }
  }

  private async summary(path: string): Promise<SessionFile | null> {
    let stamp: string;
    try {
      const info = await stat(path);
      stamp = `${info.size}:${info.mtimeMs}`;
    } catch {
      return null;
    }
    const cached = this.cache.get(path);
    if (cached?.stamp === stamp) return cached.file;
    const parsed = await this.parse(path);
    if (!parsed) return null;
    const { messages: _messages, ...file } = parsed;
    this.cache.set(path, { stamp, file });
    return file;
  }
}

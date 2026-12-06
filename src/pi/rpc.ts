// One pi process, driven over its RPC mode.
//
// `pi --mode rpc` reads JSON commands on stdin and writes JSON records on
// stdout, one per line (docs/rpc.md in the pi package). This file is the pipe
// and nothing more: it frames records, matches a response to the command that
// asked for it, and reports the exit. What the records mean is the
// supervisor's business.
//
// pi is run as the installed program, not imported. It needs Node and this
// daemon runs on Bun; more to the point, running the same `pi` a terminal
// would is what keeps the user's models, packages, skills and settings in
// force without this code knowing any of them exist.

export type PiRecord = Record<string, unknown>;

export interface PiExit {
  code: number | null;
  /** The end of stderr, for saying why a process died. */
  stderr: string;
}

export interface PiProcess {
  /**
   * Send a command and wait for its response's `data`. Rejects on
   * `success: false`, and after two minutes unanswered unless `timeoutMs` says
   * otherwise; null waits for as long as the process lives.
   */
  request(command: PiRecord, options?: { timeoutMs?: number | null }): Promise<unknown>;
  /** Write a record that gets no response, such as an extension UI answer. */
  write(record: PiRecord): void;
  /**
   * Every record that is not a response to `request`. One listener. Records
   * that arrived before it was set are handed over first, in order.
   */
  onRecord(listener: (record: PiRecord) => void): void;
  readonly exited: Promise<PiExit>;
  /** Ask it to finish, and insist if it does not. Resolves once it has gone. */
  close(): Promise<void>;
}

export type SpawnPi = (options: { cwd: string; args: string[] }) => PiProcess;

/** How long a command may go unanswered. Startup loads every extension first. */
const REQUEST_TIMEOUT_MS = 120_000;
/** pi finishes pending work on stdin EOF; this is how long it gets to. */
const CLOSE_GRACE_MS = 10_000;
const STDERR_TAIL = 4_000;

/** Records kept for a listener that has not been set yet. Startup emits a handful. */
const EARLY_RECORDS = 200;

/**
 * What pi and everything it runs inherits. The daemon's own settings stay
 * behind: one of them is where its token is, and a session's `bash` has no
 * business being able to read how to drive the daemon it runs under.
 */
export function childEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("PI_HOST_")));
}

export function createSpawnPi(
  binary: string,
  env: Record<string, string | undefined>,
  /** Arguments every pi gets, ahead of a call's own: extensions the daemon brings. */
  always: readonly string[] = [],
): SpawnPi {
  const inherited = childEnv(env);
  return ({ cwd, args }) => {
    const child = Bun.spawn([binary, "--mode", "rpc", ...always, ...args], {
      cwd,
      env: inherited,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    // pi starts talking before anyone knows which session this is: extensions
    // report problems, and may ask something, while the session starts. Its
    // docs say to subscribe before sending for that reason. What arrives ahead
    // of the listener is kept rather than dropped.
    let listener: ((record: PiRecord) => void) | null = null;
    let early: PiRecord[] = [];
    let nextId = 0;
    let stderr = "";
    let gone = false;
    const waiting = new Map<
      string,
      { resolve: (data: unknown) => void; reject: (error: Error) => void; timer: Timer | undefined }
    >();

    const settle = (record: PiRecord) => {
      const pending = typeof record.id === "string" ? waiting.get(record.id) : undefined;
      if (!pending) return;
      waiting.delete(record.id as string);
      clearTimeout(pending.timer);
      if (record.success === false) pending.reject(new Error(String(record.error ?? "pi refused the command")));
      else pending.resolve(record.data);
    };

    const readRecords = async () => {
      const decoder = new TextDecoder();
      let buffered = "";
      // Split on LF and nothing else. A JSON string may contain U+2028, and a
      // generic line reader would cut the record there.
      for await (const chunk of child.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        let end: number;
        while ((end = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, end).replace(/\r$/, "");
          buffered = buffered.slice(end + 1);
          if (!line) continue;
          let record: PiRecord;
          try {
            record = JSON.parse(line) as PiRecord;
          } catch {
            continue; // Not protocol. pi keeps diagnostics on stderr, so this is rare.
          }
          if (record.type === "response") settle(record);
          else if (listener) listener(record);
          else if (early.length < EARLY_RECORDS) early.push(record);
        }
      }
    };

    const readStderr = async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr) {
        stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL);
      }
    };

    const exited = Promise.all([child.exited, readRecords().catch(() => {}), readStderr().catch(() => {})]).then(
      ([code]) => {
        gone = true;
        for (const pending of waiting.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error("pi exited before answering"));
        }
        waiting.clear();
        return { code, stderr: stderr.trim() };
      },
    );

    const write = (record: PiRecord) => {
      if (gone) return;
      try {
        child.stdin.write(`${JSON.stringify(record)}\n`);
        child.stdin.flush();
      } catch {
        // The pipe closed under us. `exited` reports it.
      }
    };

    return {
      exited,
      write,
      onRecord(next) {
        listener = next;
        const held = early;
        early = [];
        for (const record of held) next(record);
      },
      request(command, options) {
        if (gone) return Promise.reject(new Error("pi is not running"));
        const id = `r${++nextId}`;
        const timeoutMs = options?.timeoutMs === undefined ? REQUEST_TIMEOUT_MS : options.timeoutMs;
        return new Promise((resolve, reject) => {
          const timer =
            timeoutMs == null
              ? undefined
              : setTimeout(() => {
                  waiting.delete(id);
                  reject(new Error(`pi did not answer ${String(command.type)} in time`));
                }, timeoutMs);
          waiting.set(id, { resolve, reject, timer });
          write({ ...command, id });
        });
      },
      async close() {
        if (gone) return;
        try {
          child.stdin.end();
        } catch {
          // Already closed.
        }
        const grace = setTimeout(() => child.kill("SIGTERM"), CLOSE_GRACE_MS);
        const force = setTimeout(() => child.kill("SIGKILL"), CLOSE_GRACE_MS * 2);
        await exited;
        clearTimeout(grace);
        clearTimeout(force);
      },
    };
  };
}

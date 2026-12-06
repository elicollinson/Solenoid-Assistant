# Pi coding sessions

Status: built. The host daemon, the server pass-through, the Pi page (desktop
and phone) and the chat tool group are in the tree. Deploying it to the
mini-cloud appliance is two steps that are still to do — see "Deploy".

## What this is

[pi](https://pi.dev) is a coding agent that runs in a terminal. This puts it
inside Solenoid: a **Pi** page that lists the folders pi works in, their
sessions, and a live transcript you can type into; and a `pi` tool group so
the assistant in Chat can start a session, hand it an instruction, and report
on it — with the same session then visible on the Pi page for you to watch,
steer or stop.

It replaces pi-web, which did the first half as a separate app.

## Shape

```
browser ── /api/pi/* ──► Solenoid server ── bearer ──► pi host daemon ── stdin/stdout ──► pi --mode rpc
          (no token)     (src/http/routes/pi.ts)        (src/piHost.ts,                    (one per live
                          pass-through                    launchd, loopback :8505)           session)
```

Three decisions carry most of the design.

**pi runs on the Mac, driven by a daemon of its own.** The server may be in a
container (it is, on the mini-cloud appliance) and cannot see the folders, the
git credentials or `~/.pi/agent`. So a small daemon runs in the user's session
under launchd and is the only thing that starts pi. It is separate from the
server even where both are on the host, so that deploying Solenoid does not
kill an agent halfway through a change.

**pi is run, not imported.** The daemon spawns the installed `pi` in RPC mode
(`pi --mode rpc`, JSON lines on stdin/stdout). It does not depend on pi's
packages and knows nothing of pi's configuration: the child gets the daemon's
`HOME` and reads models, packages, skills, `AGENTS.md` and trust settings from
`~/.pi/agent` exactly as a terminal would. Updating pi needs no change here.

**pi's session files are the record.** Sessions live where pi keeps them,
`~/.pi/agent/sessions/`. The daemon reads those files to list sessions and
draw transcripts, and holds nothing of its own but what a file cannot say yet:
whether the agent is working, the message being written, a question it is
blocked on. A session started in a terminal shows up on the page; a session
with no process is not stopped, it is a file, and the next message reopens it
(`pi --mode rpc --session <file>`). An idle process is closed after ten
minutes.

## The pieces

| | |
|---|---|
| `src/shared/pi.ts` | Wire types for all three programs. |
| `src/pi/sessionFiles.ts` | Reads pi's JSONL sessions: header, active branch, name, model. |
| `src/pi/transcript.ts` | pi messages → drawn turns; one converter for file and stream, so ids agree. |
| `src/pi/projects.ts` | The folders pi may be started in (`projects.json` in the daemon's state dir). |
| `src/pi/rpc.ts` | One pi process: framing, request/response matching, shutdown. |
| `src/pi/supervisor.ts` | Live sessions: start, open, message, stop, dialogs, idle reaping, subscribers. |
| `src/pi/hostApp.ts`, `src/piHost.ts` | The daemon's HTTP API and its entry point. |
| `src/pi/client.ts`, `src/http/routes/pi.ts` | The server's side: adds the token, passes everything through. |
| `src/tools/pi.ts` | The `pi` tool group for Chat. |
| `web/src/app/pi.ts`, `PiView.tsx`, `PiBlocks.tsx`, `phone/PiPhone.tsx` | The page. |

### The stream

`GET /api/pi/sessions/:id/stream` is SSE. The first frame is always a
`snapshot` — state, the in-flight assistant message, open dialogs — so a
client that reconnects needs no replay: it re-reads the transcript and takes
what is in flight from the snapshot. A finished message can reach the browser
both ways (read from the file, pushed as a `turn`), so turns carry an id
derived from the message itself (`role:timestamp`) and are drawn once. On
`settled` the browser re-reads the file and trusts that.

### Questions from extensions

pi extensions can block on a question (`select`, `confirm`, `input`,
`editor`). In RPC mode those arrive as `extension_ui_request`; the daemon
holds the session as `waiting` and the page draws the question with the same
approval panel Chat uses. A question with a timeout is withdrawn when pi
answers it itself. Status lines, widgets and titles are terminal furniture and
are dropped; `notify` becomes a line under the transcript.

pi tells nobody when a question dies with its run: on Stop it resolves the
question on its own side and emits nothing. The daemon withdraws a run's
unanswered questions when the run settles or is stopped; a question asked
outside a run, by a command, is left.

### Asking you something: `ask_user`

pi has no tool for a top-level session to ask its person a question.
`pi-subagents` shows every session `contact_supervisor`, which only works
inside a subagent, and a model that needs a decision reaches for it and is
refused. So the daemon brings one extension of its own,
`src/pi/askUser.extension.txt`: it is written to
`<state dir>/extensions/ask-user.ts` on every start and every pi the daemon
runs is given `--extension` with that path. It registers `ask_user`
(question, optional options, optional free text) on pi's `select` and `input`
dialogs, so the question arrives on the page as the same panel an approval
does. A `pi` run in a terminal does not load it.

### Stop

Stop sends `clear_queue` and then `abort`. pi's `abort` ends the current run
and carries on with anything queued behind it, so without the first a queued
message starts instead of the session stopping. What was dropped is said in a
notice.

### What pi inherits

pi and everything it runs get the daemon's environment without its own
`PI_HOST_*` settings, one of which is where the token is. The LaunchAgent sets
`HOME`, `PATH` and `LANG` and nothing from a shell profile: a provider key or
`GH_TOKEN` exported in `~/.zprofile` is not there unless it is added to the
plist.

## Security

Read this section before exposing the server anywhere new.

- **The UI has no login.** Like every other `/api` route, `/api/pi/*` trusts
  whoever can reach the server, and what it offers is running a coding agent
  as you on the Mac. Reaching the server must stay a tailnet-only matter.
  pi-web had the same property.
- **The daemon listens on loopback and requires a bearer token** on every
  route but `/health`. Loopback is reachable from every container in the VM
  (`host.lima.internal`), so the token is what separates Solenoid from the
  rest. It is read from a `0600` file, refuses everything if shorter than 32
  characters, and never reaches the browser.
- **The chat tools that start or message a session are writes.** In Chat each
  call stops for approval with the full prompt shown. They also refuse to run
  outside an interactive chat turn, so a scheduled workflow — which reads
  mail, messages and web pages — cannot start an agent whatever it reads.
  Do not hand the `pi` group to a workflow in anything but read-only form.
- **A transcript is untrusted text.** It holds another model's prose and the
  contents of files it read. The tool group says so and clips what it returns.
- **Projects are a fence, not a sandbox.** A session starts in a registered
  folder under an allowed root (`PI_HOST_ROOTS`, default `$HOME`). pi itself
  runs with your permissions and can reach whatever you can.

## Deploy

On the Mac that has pi:

```sh
deploy/host/install-pihost.sh            # build, token, LaunchAgent
deploy/host/install-pihost.sh --seed <projects.json>   # first time, to import a project list
```

It compiles the daemon to `~/.local/bin/solenoid-pi-host`, creates
`~/.config/solenoid/pi-host.token` if there is none, and loads
`com.solenoid.pihost` (log: `~/Library/Logs/solenoid/pi-host.log`). Run it
again to update. Restarting ends open pi processes; sessions are files and
survive, but a running agent is cut short.

### macOS folder permission

Folders under `~/Documents`, `~/Desktop` and `~/Downloads` are protected by
macOS. The first time the daemon starts pi in one, the system asks "allow
solenoid-pi-host to access files in your Documents folder?" **on the Mac's own
screen** and holds the process until someone answers. Remotely that looks like
a session that will not start; after 30 seconds the daemon gives up and says
so. Answer the dialog once at the Mac, or add `solenoid-pi-host` under System
Settings › Privacy & Security › Files and Folders (or Full Disk Access).

The grant is tied to the built binary. The installer therefore leaves the
binary alone when the source has not changed, but a real update produces a new
one and macOS asks again.

Then give the server two values:

| | Server on the Mac | Server in the mini-cloud VM |
|---|---|---|
| `PI_HOST_URL` | `http://127.0.0.1:8505` | `http://host.lima.internal:8505` |
| `PI_HOST_TOKEN` | contents of the token file | the same, as a SOPS secret |

With either unset the Pi page says pi is not set up and the tools report the
same; nothing else changes.

For mini-cloud that means, in the mini-cloud repo: add `PI_HOST_URL` and
`PI_HOST_TOKEN: ${SOLENOID_PI_HOST_TOKEN:-}` to
`compose/apps/solenoid-assistant.yaml`, add the secret, and promote an image
that contains this code.

## Not built

- Steering from the page. The daemon steers a running session when sent a
  message (`streamingBehavior: "steer"`); the composer holds messages until
  the run ends, as Chat's does.
- Telling Chat when a session finishes. The assistant reads the session to
  find out, as it does for workflow runs.
- A count or dot for Pi in the rail: the rail is the database's read and the
  daemon is another program.
- Model switching, forking, the session tree, images in prompts.
- pi's own `/compact`, `/model` and `/new`: they are terminal commands, not
  RPC ones, and typed here they go to the model as text.
- Extension commands whose interface is a terminal panel (`ctx.ui.custom`).
  They are listed by the `/` picker because pi lists them, and do nothing.
- Project trust. pi cannot ask about it in RPC mode, so a folder pi does not
  already trust runs without its project-level `.pi` resources; run `pi` once
  in the folder in a terminal to answer it.
- A lock on a session file. A terminal `pi` and the daemon can both write the
  same session.
- pi-web's terminals, file browser, git worktree workspaces and plugins.

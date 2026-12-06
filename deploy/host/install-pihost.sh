#!/bin/sh
# Install (or update) the pi host daemon on this Mac.
#
#   deploy/host/install-pihost.sh [--seed projects.json]
#
# Builds src/piHost.ts into one binary, makes a token if there is not one,
# and loads the LaunchAgent. Safe to run again: it rebuilds, keeps the token
# and the project list, and restarts the daemon.
#
# Restarting ends any pi process the daemon has open. A session is pi's own
# file and is not lost — the next message reopens it — but an agent that was
# mid-run is cut short, so run this when nothing is working.
#
# --seed copies a project list into place if there is none yet. The format is
# {"projects":[{"id","name","path","createdAt"}]}, which is also what pi-web
# kept in ~/.pi-web/projects.json.
set -eu

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
LABEL=com.solenoid.pihost
BIN="$HOME/.local/bin/solenoid-pi-host"
TOKEN="$HOME/.config/solenoid/pi-host.token"
STATE="$HOME/Library/Application Support/solenoid-pi-host"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
BUN="${BUN:-$HOME/.bun/bin/bun}"

SEED=""
if [ "${1:-}" = "--seed" ]; then
  SEED="${2:?--seed needs a file}"
fi

[ -x "$BUN" ] || { echo "No bun at $BUN. Set BUN=/path/to/bun." >&2; exit 1; }
[ -x "$HOME/.local/bin/pi" ] || echo "Warning: no pi at ~/.local/bin/pi. The daemon will not start until there is." >&2

echo "Building $BIN"
mkdir -p "$(dirname "$BIN")" "$(dirname "$TOKEN")" "$STATE" "$HOME/Library/Logs/solenoid"
(cd "$REPO" && "$BUN" build src/piHost.ts --compile --outfile "$BIN.new" >/dev/null)
# Bun's linker signature is not accepted on current macOS: the binary is
# killed on launch with no message. An ad-hoc signature is enough.
codesign --force --sign - "$BIN.new" 2>/dev/null
# macOS ties a Files and Folders grant to this exact binary, so an identical
# rebuild must not replace it: that would bring the permission dialog back for
# every folder under ~/Documents. Only a build that differs is installed.
if [ -x "$BIN" ] && [ "$(codesign -dvvv "$BIN.new" 2>&1 | grep '^CDHash=')" = "$(codesign -dvvv "$BIN" 2>&1 | grep '^CDHash=')" ]; then
  rm "$BIN.new"
  echo "Binary unchanged; keeping the installed one and its macOS permissions"
else
  mv "$BIN.new" "$BIN"
  echo "Installed a new binary. macOS will ask again, on this Mac's screen, before pi can run under ~/Documents"
fi

if [ ! -s "$TOKEN" ]; then
  echo "Creating a token at $TOKEN"
  (umask 077 && openssl rand -hex 32 > "$TOKEN")
fi

if [ -n "$SEED" ] && [ ! -e "$STATE/projects.json" ]; then
  echo "Seeding the project list from $SEED"
  cp "$SEED" "$STATE/projects.json"
fi

sed "s|__HOME__|$HOME|g" "$REPO/deploy/host/$LABEL.plist" > "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# bootout returns before the job is gone, and bootstrap fails with "5:
# Input/output error" until it is — which left the daemon down after an update.
tries=0
until launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -lt 10 ] || { echo "Could not load $LABEL. Try: launchctl bootstrap gui/$(id -u) $PLIST" >&2; exit 1; }
  sleep 1
done
launchctl enable "gui/$(id -u)/$LABEL"

sleep 2
if curl -fsS -m 3 http://127.0.0.1:8505/health >/dev/null; then
  echo "pi host is up on 127.0.0.1:8505"
else
  echo "pi host did not answer. See ~/Library/Logs/solenoid/pi-host.log" >&2
  exit 1
fi

cat <<EOF

Solenoid's server needs two values to use it:

  PI_HOST_URL    http://127.0.0.1:8505             server on this Mac
                 http://host.lima.internal:8505    server in the mini-cloud VM
  PI_HOST_TOKEN  the contents of $TOKEN

The token is not printed. It lets its holder run a coding agent as you, so it
belongs wherever the deployment keeps its other secrets.
EOF

#!/bin/sh
# Prepares n8n on first start, then runs it.
# Credentials are rebuilt from the environment every time, so a changed .env takes effect.
# Workflows are imported once, so edits made in the n8n editor are kept.
set -e
umask 077

MARKER=/home/node/.n8n/.workflows-imported

# n8n 3 creates its encryption key the first time the server starts, and credentials cannot be
# imported before that. So on a new volume, start it once, wait until it is ready, and stop it.
if [ ! -f "$MARKER" ]; then
  echo "First start: preparing the n8n database"
  N8N_PORT=5699 n8n start &  # a separate port, so the container is not reported healthy too early
  pid=$!
  until wget -qO- http://127.0.0.1:5699/healthz/readiness >/dev/null 2>&1; do
    kill -0 "$pid" # stops this script if n8n died
    sleep 1
  done
  kill "$pid"
  wait "$pid" || true
fi

node /setup/credentials.js > /tmp/credentials.json
n8n import:credentials --input=/tmp/credentials.json
rm /tmp/credentials.json

if [ ! -f "$MARKER" ] || [ "$REIMPORT_WORKFLOWS" = "true" ]; then
  n8n import:workflow --separate --input=/setup/workflows
  # Shared workflows first: n8n will not publish a workflow that calls an unpublished one.
  for id in onboarding-errors onboarding-notify client-onboarding employee-onboarding overdue-reminders; do
    n8n publish:workflow --id="$id"
  done
  touch "$MARKER"
fi

exec n8n start

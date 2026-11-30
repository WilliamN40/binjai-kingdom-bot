#!/usr/bin/env bash
# Deploys the commit the bot asked for (after the owner confirmed it in the chat).
#
# Runs on the host as root, started by binjaibot-deploy.service whenever
# data/deploy/request.json appears (see binjaibot-deploy.path). It waits until
# nothing is running (unless the request says "now"), checks out exactly that
# commit, rebuilds and restarts the containers, rolls back if the bot does not
# come up, and leaves data/deploy/result.json for the bot to post.
set -uo pipefail

APP_DIR=${APP_DIR:-/home/ubuntu/binjaibot}
APP_USER=${APP_USER:-ubuntu}
DIR="$APP_DIR/data/deploy"
REQUEST="$DIR/request.json"
WORK="$DIR/processing.json"
LOG="$DIR/last-deploy.log"

[ -f "$REQUEST" ] || exit 0
mv -f "$REQUEST" "$WORK"
: > "$LOG"

field() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1])).get(sys.argv[2]); print("" if v is None else v)' "$WORK" "$1"; }
SHA=$(field sha)
CHAT=$(field chatId)
THREAD=$(field threadId)
NOW=$(field now)
# How long to wait for running work before giving up (the systemd unit allows 3 hours in all).
MAX_WAIT=${DEPLOY_MAX_WAIT_SECONDS:-7200}

git_as_app() { sudo -u "$APP_USER" git -C "$APP_DIR" "$@"; }
PREVIOUS=$(git_as_app rev-parse HEAD 2>/dev/null || echo "")

# result <true|false> <message>
result() {
  python3 - "$1" "$SHA" "$PREVIOUS" "$2" "$CHAT" "$THREAD" "$DIR/result.json" <<'EOF'
import json, sys, datetime
ok, sha, previous, message, chat, thread, out = sys.argv[1:8]
data = {"ok": ok == "true", "sha": sha, "previous": previous or None, "message": message[-1500:],
        "chatId": int(chat), "threadId": int(thread) if thread else None,
        "finishedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}
open(out + ".tmp", "w").write(json.dumps(data, indent=2))
import os; os.replace(out + ".tmp", out)
EOF
  rm -f "$WORK"
}

log() { echo "[$(date -u +%H:%M:%S)] $*" >> "$LOG"; }
tail_log() { tail -c 1200 "$LOG"; }

if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$CHAT" =~ ^-?[0-9]+$ ]]; then
  result false "The deploy request was malformed."
  exit 1
fi

build_and_start() {
  cd "$APP_DIR" || return 1
  log "building"
  docker compose build >> "$LOG" 2>&1 || return 1
  # The groups' machines are rebuilt whenever their image changes, which stops their background
  # programs, so their image is only rebuilt when its own files changed (or it does not exist yet).
  if grep -q '^SANDBOX_BACKEND=workbench' .env 2>/dev/null; then
    if ! docker image inspect binjaibot-workbench:latest >/dev/null 2>&1 \
      || [ -z "$PREVIOUS" ] \
      || ! git_as_app diff --quiet "$PREVIOUS" HEAD -- sandbox/workbench; then
      log "building the workbench image"
      docker compose --profile image build workbench-image >> "$LOG" 2>&1 || return 1
    fi
  fi
  log "starting"
  docker compose up -d >> "$LOG" 2>&1 || return 1
  # Healthy = the bot container is running and has not restarted for 30 seconds.
  sleep 30
  [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' binjaibot 2>/dev/null)" = "true 0" ]
}

# What the bot is busy with, from the activity.json it rewrites every 10 seconds. A stale
# file means the bot is not running, so there is nothing of its own to wait for.
bot_busy() {
  python3 - "$DIR/activity.json" <<'EOF'
import datetime, json, sys
try:
    d = json.load(open(sys.argv[1]))
    at = datetime.datetime.fromisoformat(d["updatedAt"].replace("Z", "+00:00"))
except Exception:
    sys.exit(0)
if (datetime.datetime.now(datetime.timezone.utc) - at).total_seconds() > 60:
    sys.exit(0)
names = (("answers", "answer"), ("jobs", "background job"), ("privateChats", "private chat"))
print(", ".join(f"{d[k]} {n}{'' if d[k] == 1 else 's'}" for k, n in names if d.get(k)))
EOF
}

# Programs the groups left running in their machines (besides each machine's own init and idle loop).
machine_programs() {
  local count=0 c n
  for c in $(docker ps --format '{{.Names}}' | grep '^binjai-wb-' || true); do
    n=$(docker exec "$c" ps -eo pid=,args= 2>/dev/null | awk '$1 != 1 && $0 !~ /sleep infinity/ && $0 !~ /ps -eo/' | wc -l)
    count=$((count + n))
  done
  [ "$count" -gt 0 ] && echo "$count program(s) in the group machines, which this deploy rebuilds"
  return 0
}

waiting_notice() {
  python3 - "$SHA" "$1" "$((MAX_WAIT / 60))" "$CHAT" "$THREAD" "$DIR/waiting.json" <<'EOF'
import json, os, sys
sha, busy, minutes, chat, thread, out = sys.argv[1:7]
data = {"sha": sha, "waitingFor": busy, "maxWaitMinutes": int(minutes), "chatId": int(chat), "threadId": int(thread) if thread else None}
open(out + ".tmp", "w").write(json.dumps(data))
os.replace(out + ".tmp", out)
EOF
}

log "fetching $SHA (running ${PREVIOUS:-unknown})"
if ! git_as_app fetch --quiet origin "$SHA" >> "$LOG" 2>&1; then
  result false "Could not fetch that commit from GitHub.
$(tail_log)"
  exit 1
fi

# The group machines are only rebuilt when their image's files change.
REBUILDS_MACHINES=""
if grep -q '^SANDBOX_BACKEND=workbench' "$APP_DIR/.env" 2>/dev/null \
  && { [ -z "$PREVIOUS" ] || ! git_as_app diff --quiet "$PREVIOUS" "$SHA" -- sandbox/workbench; }; then
  REBUILDS_MACHINES=1
fi

# Never cut off running work: wait until the bot is idle (and the machines, if they get rebuilt).
if [ "$NOW" != "True" ]; then
  waited=0
  announced=""
  while :; do
    busy=$(bot_busy)
    if [ -n "$REBUILDS_MACHINES" ]; then
      programs=$(machine_programs)
      [ -n "$programs" ] && busy="${busy:+$busy, }$programs"
    fi
    [ -z "$busy" ] && break
    if [ "$waited" -ge "$MAX_WAIT" ]; then
      log "gave up waiting: $busy"
      result false "Not deployed: after $((MAX_WAIT / 60)) minutes there was still $busy running. Nothing was changed. Send /deploy again later, or add \"now\" to the confirm to deploy anyway."
      exit 1
    fi
    if [ -z "$announced" ]; then
      log "waiting for: $busy"
      waiting_notice "$busy"
      announced=1
    fi
    sleep 15
    waited=$((waited + 15))
  done
  [ -n "$announced" ] && log "idle after ${waited}s"
fi

if ! git_as_app checkout --quiet -f --detach "$SHA" >> "$LOG" 2>&1; then
  result false "Could not check out that commit.
$(tail_log)"
  exit 1
fi

# Keeps the host's deploy units in step with the repository, so a change to them installs itself.
install_units() {
  local unit changed=""
  for unit in binjaibot-deploy.path binjaibot-deploy.service; do
    sed -e "s#__APP_DIR__#$APP_DIR#g" -e "s#__APP_USER__#$APP_USER#g" "$APP_DIR/deploy/$unit" > "/tmp/$unit.new"
    if cmp -s "/tmp/$unit.new" "/etc/systemd/system/$unit"; then
      rm -f "/tmp/$unit.new"
    else
      mv "/tmp/$unit.new" "/etc/systemd/system/$unit"
      changed=1
    fi
  done
  [ -n "$changed" ] && systemctl daemon-reload && log "updated the deploy units"
  return 0
}

if build_and_start; then
  python3 -c 'import json,sys,datetime; open(sys.argv[1],"w").write(json.dumps({"sha":sys.argv[2],"deployedAt":datetime.datetime.now(datetime.timezone.utc).isoformat()}))' "$DIR/current.json" "$SHA"
  install_units
  log "done"
  result true ""
  exit 0
fi

log "failed, rolling back to ${PREVIOUS:-nothing}"
FAILURE=$(tail_log)
if [ -n "$PREVIOUS" ]; then
  git_as_app checkout --quiet -f --detach "$PREVIOUS" >> "$LOG" 2>&1 && build_and_start || log "rollback did not come up cleanly either"
fi
result false "$FAILURE"
exit 1

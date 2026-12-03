#!/usr/bin/env bash
# Deploys the commit the bot asked for (after the owner confirmed it in the chat, or, for
# self-deploys, under the owner's standing permission: /autodeploy on).
#
# Runs on the host as root, started by binjaibot-deploy.service whenever
# data/deploy/request.json appears (see binjaibot-deploy.path). It waits until
# nothing is running (unless the request says "now"), checks out exactly that
# commit, rebuilds and restarts the containers, rolls back if the bot does not
# come up, and leaves data/deploy/result.json for the bot to post.
#
# Self-deploys ("auto": true in the request) get more, all decided here on the host and not
# by the bot: the kill switch (data/deploy/autodeploy.json, and AUTO_DEPLOY_DISABLED=true in
# .env, which the bot cannot touch), a daily limit, commits that already failed are refused,
# the commit must be on origin/main and newer than what runs, and must not touch the
# containers, dependencies, sandbox or this deploy setup. Before anything is switched, the
# exact commit's typecheck + full test suite + build run in a throwaway container with no
# network and no secrets, and the new image must pass a dry boot (--self-check). After the
# switch the new bot must write health.json and stay up; otherwise the previous commit is
# rebuilt and started again, the commit is marked bad and auto-deploy switches itself off.
#
# The whole script is one { ... } block, so bash has read all of it before a checkout
# replaces this file.
{
set -uo pipefail

APP_DIR=${APP_DIR:-/home/ubuntu/binjaibot}
APP_USER=${APP_USER:-ubuntu}
DIR="$APP_DIR/data/deploy"
REQUEST="$DIR/request.json"
WORK="$DIR/processing.json"
LOG="$DIR/last-deploy.log"
# How long the new bot gets to come up (write health.json), and then must stay up without restarting.
HEALTH_TIMEOUT=${DEPLOY_HEALTH_TIMEOUT_SECONDS:-180}
SETTLE=${DEPLOY_SETTLE_SECONDS:-30}
POLL=${DEPLOY_POLL_SECONDS:-15}
HEALTH_POLL=${DEPLOY_HEALTH_POLL_SECONDS:-5}
SYSTEMD_DIR=${DEPLOY_SYSTEMD_DIR:-/etc/systemd/system}
TMP_BASE=${DEPLOY_TMP_DIR:-/var/tmp}
AUTO_MAX_PER_DAY=${AUTO_DEPLOY_MAX_PER_DAY:-3}
# Files whose change needs the owner to read it and /deploy by hand (same list as the bot's).
SENSITIVE_RE='^(Dockerfile|docker-compose\.yml|package(-lock)?\.json|sandbox/|deploy/|\.env\.example|\.dockerignore|src/secretary/(payments|lnbot|sats4ai|bolt11|deploy-review|qwen|qwen-vm|personal|aircon|aircon-chat)\.ts)'

[ -f "$REQUEST" ] || exit 0
mv -f "$REQUEST" "$WORK"
: > "$LOG"

field() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1])).get(sys.argv[2]); print("" if v is None else v)' "$WORK" "$1"; }
SHA=$(field sha)
CHAT=$(field chatId)
THREAD=$(field threadId)
NOW=$(field now)
AUTO=$(field auto)
# How long to wait for running work before giving up (the systemd unit allows 3 hours in all).
MAX_WAIT=${DEPLOY_MAX_WAIT_SECONDS:-9000}

git_as_app() { sudo -u "$APP_USER" git -C "$APP_DIR" "$@"; }
PREVIOUS=$(git_as_app rev-parse HEAD 2>/dev/null || echo "")

# Extra facts for the bot's report, set along the way.
R_STAGE=""
R_ROLLED_BACK=""
R_REFUSED=""
R_ROLLBACK_FAILED=""

# result <true|false> <message>
result() {
  R_STAGE="$R_STAGE" R_ROLLED_BACK="$R_ROLLED_BACK" R_REFUSED="$R_REFUSED" R_ROLLBACK_FAILED="$R_ROLLBACK_FAILED" R_REVIEW_REPORT="${REVIEW_REPORT:-}" \
  python3 - "$1" "$SHA" "$PREVIOUS" "$2" "$CHAT" "$THREAD" "$DIR/result.json" "$WORK" <<'EOF'
import json, os, sys, datetime
ok, sha, previous, message, chat, thread, out, work = sys.argv[1:9]
data = {"ok": ok == "true", "sha": sha, "previous": previous or None, "message": message[-1500:],
        "chatId": int(chat), "threadId": int(thread) if thread else None,
        "finishedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}
try:
    request = json.load(open(work))
except Exception:
    request = {}
if request.get("auto") is True:
    data["auto"] = True
    for key in ("pr", "prTitle"):
        if request.get(key) is not None:
            data[key] = request[key]
    if os.environ.get("R_STAGE"):
        data["stage"] = os.environ["R_STAGE"]
    for env, key in (("R_ROLLED_BACK", "rolledBack"), ("R_REFUSED", "refused"), ("R_ROLLBACK_FAILED", "rollbackFailed")):
        if os.environ.get(env):
            data[key] = os.environ[env] == "true"
    report = os.environ.get("R_REVIEW_REPORT", "")
    if report and os.path.exists(report):
        try:
            data["review"] = json.load(open(report))
        except Exception:
            pass
open(out + ".tmp", "w").write(json.dumps(data, indent=2))
os.replace(out + ".tmp", out)
EOF
  # The bot reads and removes the result, so it must own it.
  chown --reference="$DIR" "$DIR/result.json" 2>/dev/null || true
  rm -f "$WORK"
}

log() { echo "[$(date -u +%H:%M:%S)] $*" >> "$LOG"; }

# ── Claude's review (self-deploys) ──────────────────────────────────────────
# Root-only: verdicts per commit, and the report of the last review (embedded in result.json).
REVIEW_DIR=${DEPLOY_REVIEW_DIR:-/var/lib/binjaibot-deploy}
REVIEW_REPORT="$REVIEW_DIR/last-review.json"
BOT_CONTAINER=${DEPLOY_BOT_CONTAINER:-binjaibot}
# A report belongs to this run only (never to a later, unrelated refusal).
rm -f "$REVIEW_REPORT" 2>/dev/null || true

# review_commits: 0 all approved, 1 a rejection, 2 unsure (the owner decides). Writes $REVIEW_REPORT.
review_commits() {
  mkdir -p "$REVIEW_DIR" && chmod 700 "$REVIEW_DIR"
  rm -f "$REVIEW_REPORT"
  REVIEW_DIR="$REVIEW_DIR" APP_DIR="$APP_DIR" APP_USER="$APP_USER" BOT_CONTAINER="$BOT_CONTAINER" LOG="$LOG" \
  REVIEW_TIMEOUT="${DEPLOY_REVIEW_TIMEOUT_SECONDS:-900}" MAX_COMMITS="${DEPLOY_REVIEW_MAX_COMMITS:-15}" \
  python3 - "$PREVIOUS" "$SHA" "$WORK" <<'EOF'
import json, os, subprocess, sys, datetime
prev, sha, work = sys.argv[1:4]
E = os.environ
cache_path = os.path.join(E["REVIEW_DIR"], "reviews.json")
report_path = os.path.join(E["REVIEW_DIR"], "last-review.json")
container = E["BOT_CONTAINER"]

def log(line):
    with open(E["LOG"], "a") as f:
        f.write(f"[{datetime.datetime.now(datetime.timezone.utc):%H:%M:%S}] {line}\n")

def git(*args, text=True):
    return subprocess.run(["sudo", "-u", E["APP_USER"], "git", "-C", E["APP_DIR"], *args], capture_output=True, text=text).stdout

def load(path, default):
    try:
        return json.load(open(path))
    except Exception:
        return default

def save(path, data):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, json.dumps(data, indent=1).encode())
    os.close(fd)
    os.replace(tmp, path)

def review(diff, tree, label):
    """Unpacks `tree` into the running bot and asks it; returns (verdict, text)."""
    archive = subprocess.run(["sudo", "-u", E["APP_USER"], "git", "-C", E["APP_DIR"], "archive", tree], capture_output=True).stdout
    unpack = subprocess.run(["docker", "exec", "-i", container, "sh", "-c", "rm -rf /tmp/review && mkdir -p /tmp/review && tar -x -C /tmp/review"],
                            input=archive, capture_output=True)
    if unpack.returncode != 0:
        return "unsure", "could not unpack the new version for the review"
    try:
        run = subprocess.run(["timeout", E["REVIEW_TIMEOUT"], "docker", "exec", "-i", container, "node", "dist/index.js", "--review-deploy", label, "--repo", "/tmp/review"],
                             input=diff.encode(), capture_output=True)
    finally:
        subprocess.run(["docker", "exec", container, "rm", "-rf", "/tmp/review"], capture_output=True)
    lines = [l for l in run.stdout.decode(errors="replace").splitlines() if l.startswith(("REVIEW-APPROVE ", "REVIEW-REJECT ", "REVIEW-UNSURE "))]
    if not lines:
        return "unsure", "no verdict (the review could not run)"
    tag, _, text = lines[-1].partition(" ")
    return {"REVIEW-APPROVE": "approve", "REVIEW-REJECT": "reject", "REVIEW-UNSURE": "unsure"}[tag], text

def split(text):
    parts = [p.strip() for p in text.split(" | ") if p.strip()]
    return (parts[0] if parts else ""), parts[1:]

cache = load(cache_path, {})
request = load(work, {})
owner_ok = {c for c in request.get("ownerApproved", []) if isinstance(c, str) and len(c) == 40}
commits = [c for c in git("rev-list", "--first-parent", "--reverse", f"{prev}..{sha}").split() if c]
items, now = [], datetime.datetime.now(datetime.timezone.utc).isoformat()

for c in commits:
    if c in owner_ok:
        cache[c] = {"verdict": "owner", "at": now}
        items.append({"sha": c, "verdict": "owner"})
approved = lambda c: cache.get(c, {}).get("verdict") in ("approve", "owner", "span")

pending = [c for c in commits if not approved(c)]
if len(pending) > int(E["MAX_COMMITS"]):
    log(f"review: {len(pending)} new commits, more than {E['MAX_COMMITS']}: reviewing them as one span")
else:
    for c in pending:
        subject = git("log", "-1", "--format=%s", c).strip()[:200]
        log(f"review: {c[:7]} {subject[:80]}")
        verdict, text = review(git("diff", f"{c}^1", c), c, f"commit {c[:7]} \"{subject}\" (one of {len(commits)} new commits since the running {prev[:7]})")
        summary, concerns = split(text)
        cache[c] = {"verdict": verdict, "summary": summary, "at": now}
        items.append({"sha": c, "subject": subject, "verdict": verdict, "summary": summary, "concerns": concerns})
        log(f"review: {c[:7]} -> {verdict}")
        save(cache_path, cache)

pending = [c for c in commits if not approved(c)]
outcome = "approve"
if pending:
    # The span from the first commit not approved to the new head, as one change: a later fix
    # (or the context of the commits after it) can clear an earlier verdict.
    first = pending[0]
    base = git("rev-parse", f"{first}^1").strip()
    span = commits[commits.index(first):]
    just = [i for i in items if i["sha"] == first and i.get("verdict") in ("reject", "unsure")]
    if len(span) == 1 and just:
        # The span is that one commit, reviewed a moment ago: a second review would only repeat it.
        log(f"review: span is the single commit {first[:7]}, already reviewed")
        outcome = just[0]["verdict"]
        save(cache_path, cache)
        save(report_path, {"outcome": outcome, "items": items})
        sys.exit({"approve": 0, "reject": 1}.get(outcome, 2))
    log(f"review: span {first[:7]}..{sha[:7]} ({len(span)} commits)")
    verdict, text = review(git("diff", base, sha), sha, f"the span of {len(span)} commits from {first[:7]} to {sha[:7]} (an earlier commit in it was not approved on its own; judge the net change)")
    summary, concerns = split(text)
    log(f"review: span -> {verdict}")
    if verdict == "approve":
        for c in span:
            if not approved(c):
                cache[c] = {"verdict": "span", "at": now, "span": sha}
        items.append({"sha": sha, "verdict": "span", "summary": summary, "commits": span})
    else:
        items.append({"sha": sha, "verdict": verdict, "summary": summary, "concerns": concerns, "commits": [c for c in span if not approved(c)]})
        outcome = verdict
save(cache_path, cache)
save(report_path, {"outcome": outcome, "items": items})
sys.exit({"approve": 0, "reject": 1}.get(outcome, 2))
EOF
}
tail_log() { tail -c 1200 "$LOG"; }

if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$CHAT" =~ ^-?[0-9]+$ ]]; then
  result false "The deploy request was malformed."
  exit 1
fi

# ── Self-deploy rules (host side) ──────────────────────────────────────────

# refuse <message>: a self-deploy the host's rules do not allow. Nothing was changed.
refuse() {
  # A pre-flight running beside the review is stopped (no-op before it started).
  [ -z "${PF_PID:-}" ] || stop_preflight
  log "refused: $1"
  R_REFUSED=true
  R_ROLLED_BACK=false
  result false "$1"
  exit 1
}

auto_enabled() {
  python3 - "$DIR/autodeploy.json" <<'EOF'
import json, sys
try:
    sys.exit(0 if json.load(open(sys.argv[1])).get("enabled") is True else 1)
except Exception:
    sys.exit(1)
EOF
}

is_bad_sha() {
  python3 - "$DIR/bad-shas.json" "$1" <<'EOF'
import json, sys
try:
    sys.exit(0 if sys.argv[2] in json.load(open(sys.argv[1])) else 1)
except Exception:
    sys.exit(1)
EOF
}

# A failed self-deploy: never try this commit by itself again, and switch auto-deploy off.
mark_failed_auto() {
  python3 - "$DIR" "$SHA" "$1" <<'EOF'
import json, os, sys, datetime
d, sha, reason = sys.argv[1:4]
def load(name, fallback):
    try:
        return json.load(open(os.path.join(d, name)))
    except Exception:
        return fallback
def save(name, value):
    path = os.path.join(d, name)
    open(path + ".tmp", "w").write(json.dumps(value, indent=2))
    os.replace(path + ".tmp", path)
bad = load("bad-shas.json", [])
if not isinstance(bad, list):
    bad = []
if sha not in bad:
    bad.append(sha)
save("bad-shas.json", bad[-200:])
settings = load("autodeploy.json", {})
if not isinstance(settings, dict):
    settings = {}
settings.update({"enabled": False, "pausedReason": reason[:300], "changedBy": "failed self-deploy",
                 "changedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()})
save("autodeploy.json", settings)
EOF
  chown --reference="$DIR" "$DIR/bad-shas.json" "$DIR/autodeploy.json" 2>/dev/null || true
}

# Self-deploys started in the last 24 hours, from the host's own log (the bot keeps its own count too).
auto_count_today() {
  local since count=0 at
  since=$(( $(date +%s) - 86400 ))
  if [ -f "$DIR/host-auto-history" ]; then
    while read -r at _; do
      [[ "$at" =~ ^[0-9]+$ ]] && [ "$at" -ge "$since" ] && count=$((count + 1))
    done < "$DIR/host-auto-history"
  fi
  echo "$count"
}

PF=""
R_DETAIL=""
PF_TEST_IMAGE=""
PF_BOOT_IMAGE=""
PF_PID=""
PF_STATUS=""
PF_NAME=""
cleanup_preflight() {
  [ -n "$PF" ] && rm -rf "$PF" "$PF-test" "$PF.env" "$PF.status" "$PF".*.yml
  [ -n "$PF_NAME" ] && docker rm -f "$PF_NAME-test" "$PF_NAME-boot" >/dev/null 2>&1
  [ -n "$PF_TEST_IMAGE" ] && docker image rm -f "$PF_TEST_IMAGE" >/dev/null 2>&1
  [ -n "$PF_BOOT_IMAGE" ] && docker image rm -f "$PF_BOOT_IMAGE" >/dev/null 2>&1
  return 0
}

# build_image <context> <dockerfile> <tag> <name>: through compose's BuildKit builder when there is
# one, which keeps a layer cache between deploys (the legacy `docker build` here re-ran apt-get and
# npm ci every time, about two minutes); plain `docker build` otherwise.
build_image() {
  if docker compose version >/dev/null 2>&1; then
    local yml="$PF.$4.yml"
    printf 'services:\n  image:\n    build:\n      context: "%s"\n      dockerfile: "%s"\n    image: "%s"\n' "$1" "$2" "$3" > "$yml"
    docker compose -f "$yml" -p "binjaibot-pf-$4" build -q
  else
    docker build -q -f "$2" -t "$3" "$1"
  fi
}

# Typecheck, full tests and build of the exact commit, then a dry boot of its production image.
# Runs beside the live bot, which keeps running untouched; nothing here can reach the network.
# Runs in the background while Claude reviews the same commits (start_preflight); its failure
# reason goes to $PF_STATUS for the main script.
preflight() {
  git_as_app archive "$SHA" | tar -x -C "$PF" || { R_STAGE="in the pre-flight (could not unpack the commit)"; return 1; }
  # The test image sees the whole tree (tests, sandbox scripts), not what .dockerignore leaves for production.
  cp -a "$PF" "$PF-test" && rm -f "$PF-test/.dockerignore"

  # The production image builds while the tests run (the tests are held to their own CPU share).
  log "pre-flight: building the test and production images"
  build_image "$PF" "$PF/Dockerfile" "$PF_BOOT_IMAGE" boot >> "$LOG" 2>&1 &
  local boot_build=$!
  if ! build_image "$PF-test" "$APP_DIR/deploy/preflight.Dockerfile" "$PF_TEST_IMAGE" test >> "$LOG" 2>&1; then
    wait "$boot_build"
    R_STAGE="in the pre-flight (test image build)"; return 1
  fi
  log "pre-flight: typecheck, full test suite and build (no network, no secrets)"
  if ! timeout "${PREFLIGHT_TEST_TIMEOUT_SECONDS:-1500}" docker run --rm --name "$PF_NAME-test" --network none --memory 2g --cpus 2 --cpu-shares 256 --pids-limit 1024 \
      --cap-drop ALL --security-opt no-new-privileges "$PF_TEST_IMAGE" >> "$LOG" 2>&1; then
    wait "$boot_build"
    R_STAGE="the pre-flight tests"
    R_DETAIL=$(grep -m1 -E '^[[:space:]]*not ok|error TS[0-9]+' "$LOG" | sed 's/^[[:space:]]*//' | cut -c1-180)
    return 1
  fi
  if ! wait "$boot_build"; then
    R_STAGE="in the pre-flight (production image build)"; return 1
  fi
  log "pre-flight: tests passed, production image built"
  return 0
}

# The dry boot of the new production image. It gets the real .env (no network), so unlike the
# tests it runs only after Claude's review approved the commits; it takes about a second.
dry_boot() {
  log "pre-flight: dry boot (--self-check, no network, scratch data)"
  # HOME too: the image's /home/node is read-only here (--read-only), and the bot creates
  # ~/.claudegram while its modules load, so without a writable HOME every dry boot crashed.
  # docker run --env-file keeps quotes that compose would strip, so hand it the values as compose reads them.
  python3 - "$APP_DIR/.env" "$PF.env" <<'EOF'
import os, re, sys
out = []
try:
    lines = open(sys.argv[1]).read().splitlines()
except OSError:
    lines = []
for line in lines:
    s = line.strip()
    if not s or s.startswith('#') or '=' not in s:
        continue
    if s.startswith('export '):
        s = s[7:]
    key, value = s.split('=', 1)
    key, value = key.strip(), value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
        value = value[1:-1]
    else:
        value = re.sub(r'\s+#.*$', '', value)
    out.append(f'{key}={value}')
fd = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, ('\n'.join(out) + '\n').encode())
os.close(fd)
EOF
  local out
  out=$(timeout "${PREFLIGHT_BOOT_TIMEOUT_SECONDS:-120}" docker run --rm --name "$PF_NAME-boot" --network none --env-file "$PF.env" \
      -e DATA_DIR=/tmp/data -e WORKSPACE_DIR=/tmp/workspace -e BOT_MODE=prod -e CLAUDE_CONFIG_DIR=/tmp/claude -e HOME=/tmp/home \
      --read-only --tmpfs /tmp --memory 1g --cap-drop ALL --security-opt no-new-privileges \
      "$PF_BOOT_IMAGE" node dist/index.js --self-check 2>&1)
  echo "$out" | tail -n 20 >> "$LOG"
  if ! grep -q 'SELF-CHECK OK' <<< "$out"; then
    R_STAGE="the dry boot"
    R_DETAIL=$(grep -m1 -E '(^|[^A-Za-z])[A-Za-z]*Error\b|ERR_|timeout' <<< "$out" | cut -c1-180)
    [ -n "$R_DETAIL" ] || R_DETAIL=$(grep -v '^[[:space:]]*$' <<< "$out" | tail -n 1 | cut -c1-180)
    [ -n "$R_DETAIL" ] || R_DETAIL="no output (timed out after ${PREFLIGHT_BOOT_TIMEOUT_SECONDS:-120}s, or docker run failed)"
    return 1
  fi
  log "pre-flight passed"
  return 0
}

# kill_tree <pid>: that process and everything it started (children are listed before each kill,
# so a killed step cannot start the next one unseen).
kill_tree() {
  local child children
  children=$(cat /proc/"$1"/task/*/children 2>/dev/null)
  kill "$1" 2>/dev/null
  for child in $children; do kill_tree "$child"; done
  return 0
}

# The pre-flight in the background, so it runs while Claude reviews the commits.
start_preflight() {
  PF_NAME="binjaibot-pf-${SHA:0:12}"
  PF_TEST_IMAGE="binjaibot-preflight-test:${SHA:0:12}"
  PF_BOOT_IMAGE="binjaibot-preflight:${SHA:0:12}"
  PF=$(mktemp -d "$TMP_BASE/binjaibot-preflight.XXXXXX") || { PF=""; return 1; }
  PF_STATUS="$PF.status"
  ( preflight; rc=$?; printf '%s\n%s\n' "$R_STAGE" "$R_DETAIL" > "$PF_STATUS"; exit "$rc" ) &
  PF_PID=$!
}

# finish_preflight: waits for it; on failure sets R_STAGE / R_DETAIL from it.
finish_preflight() {
  local rc=0
  if [ -z "$PF_PID" ]; then
    R_STAGE="in the pre-flight (could not create its folder)"; return 1
  fi
  wait "$PF_PID" || rc=$?
  PF_PID=""
  if [ "$rc" -ne 0 ] && [ -f "$PF_STATUS" ]; then
    R_STAGE=$(sed -n 1p "$PF_STATUS")
    R_DETAIL=$(sed -n 2p "$PF_STATUS")
  fi
  return "$rc"
}

# stop_preflight: the review refused, so the pre-flight's work is not needed: stop it and clean up.
stop_preflight() {
  if [ -n "$PF_PID" ]; then
    kill_tree "$PF_PID"
    wait "$PF_PID" 2>/dev/null
    PF_PID=""
    log "pre-flight stopped"
  fi
  cleanup_preflight
}

if [ "$AUTO" = "True" ]; then
  if grep -qi '^AUTO_DEPLOY_DISABLED=true' "$APP_DIR/.env" 2>/dev/null; then
    refuse "Auto-deploy is disabled on the server (AUTO_DEPLOY_DISABLED in .env)."
  fi
  auto_enabled || refuse "Auto-deploy is off (/autodeploy on)."
  [ -n "$PREVIOUS" ] || refuse "The running version is unknown, so a self-deploy cannot check what changes."
  is_bad_sha "$SHA" && refuse "${SHA:0:7} already failed a self-deploy; only the owner can deploy it (/deploy)."
  if [ "$(auto_count_today)" -ge "$AUTO_MAX_PER_DAY" ]; then
    refuse "The limit of $AUTO_MAX_PER_DAY self-deploys in 24 hours is reached."
  fi
  echo "$(date +%s) $SHA" >> "$DIR/host-auto-history"
fi

log "fetching $SHA (running ${PREVIOUS:-unknown})"
if ! git_as_app fetch --quiet origin "$SHA" >> "$LOG" 2>&1; then
  R_REFUSED=true; R_ROLLED_BACK=false
  result false "Could not fetch that commit from GitHub.
$(tail_log)"
  exit 1
fi

if [ "$AUTO" = "True" ]; then
  git_as_app fetch --quiet origin '+refs/heads/main:refs/remotes/origin/main' >> "$LOG" 2>&1 || refuse "Could not fetch main from GitHub."
  git_as_app merge-base --is-ancestor "$SHA" refs/remotes/origin/main || refuse "${SHA:0:7} is not on main."
  [ "$SHA" != "$PREVIOUS" ] || refuse "${SHA:0:7} is already running."
  git_as_app merge-base --is-ancestor "$PREVIOUS" "$SHA" || refuse "${SHA:0:7} is not newer than the running ${PREVIOUS:0:7}; self-deploys only go forward."
  sensitive=$(git_as_app diff --name-only "$PREVIOUS" "$SHA" | grep -E "$SENSITIVE_RE" | head -n 6 | tr '\n' ' ')
  [ -z "$sensitive" ] || refuse "It changes files that need the owner's /deploy: ${sensitive% }."
  # Claude reviews every new commit, with the whole new version of the code to read (deploy-review.ts),
  # through the RUNNING bot so the code under review never reviews itself. Verdicts are kept in a
  # file only root can write (the bot cannot forge an approval). Reject blocks; unsure goes to the
  # owner as a card in the chat; commits the owner approved there count as approved.
  # The tests and image builds (no secrets, no network) run meanwhile; a refusal stops them. The
  # dry boot, which gets the real .env, waits for the approval.
  start_preflight
  log "Claude review of ${PREVIOUS:0:7}..${SHA:0:7} (pre-flight tests running alongside)"
  review_rc=0
  review_commits || review_rc=$?
  case "$review_rc" in
    0) log "Claude review: every new commit is approved" ;;
    1) refuse "Claude's safety review found a problem; see the review card." ;;
    *) refuse "Claude's safety review could not confirm it is safe; the owner decides on the review card." ;;
  esac
  if ! finish_preflight || ! dry_boot; then
    # The chat report shows only the last log line, so that line says what went wrong.
    log "pre-flight failed${R_DETAIL:+: $R_DETAIL}"
    FAILURE=$(tail_log)
    cleanup_preflight
    R_ROLLED_BACK=false
    mark_failed_auto "PR failed ${R_STAGE:-the pre-flight} (${SHA:0:7})"
    result false "$FAILURE"
    exit 1
  fi
  cleanup_preflight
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
  local started
  started=$(date +%s)
  docker compose up -d >> "$LOG" 2>&1 || return 1
  # Versions that write health.json once they are up are waited for until they do. When the
  # bot's image did not change (docs or tests only), compose leaves the container running as it
  # was, and there is no new start to wait for.
  if git_as_app grep -q BOT_HEALTH_V1 HEAD -- src/secretary/deploy.ts 2>/dev/null && restarted_since "$started"; then
    if ! wait_healthy "$started"; then
      log "the bot did not report itself started within ${HEALTH_TIMEOUT}s"
      return 1
    fi
  fi
  # Healthy = the bot container is running and has not restarted for $SETTLE seconds.
  sleep "$SETTLE"
  [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' binjaibot 2>/dev/null)" = "true 0" ]
}

# restarted_since <epoch>: the bot container was (re)started at or after that moment.
restarted_since() {
  python3 - "$(docker inspect -f '{{.State.StartedAt}}' binjaibot 2>/dev/null)" "$1" <<'EOF'
import datetime, re, sys
raw, since = sys.argv[1].strip(), float(sys.argv[2])
m = re.match(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)?$", raw)
if not m:
    sys.exit(0)  # unknown: wait for health.json to be safe
frac = (m.group(2) or ".0")[:7]
zone = m.group(3) or "Z"
at = datetime.datetime.fromisoformat(m.group(1) + frac + ("+00:00" if zone == "Z" else zone))
sys.exit(0 if at.timestamp() >= since - 1 else 1)
EOF
}

# wait_healthy <epoch>: health.json written by a bot started after that moment.
wait_healthy() {
  local waited=0
  while [ "$waited" -lt "$HEALTH_TIMEOUT" ]; do
    if python3 - "$DIR/health.json" "$1" <<'EOF'
import datetime, json, sys
try:
    at = datetime.datetime.fromisoformat(json.load(open(sys.argv[1]))["startedAt"].replace("Z", "+00:00"))
    sys.exit(0 if at.timestamp() >= float(sys.argv[2]) - 1 else 1)
except Exception:
    sys.exit(1)
EOF
    then
      log "the bot reported itself started"
      return 0
    fi
    sleep "$HEALTH_POLL"
    waited=$((waited + HEALTH_POLL))
  done
  return 1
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
  python3 - "$SHA" "$1" "$((MAX_WAIT / 60))" "$CHAT" "$THREAD" "$DIR/waiting.json" "$AUTO" <<'EOF'
import json, os, sys
sha, busy, minutes, chat, thread, out, auto = sys.argv[1:8]
data = {"sha": sha, "waitingFor": busy, "maxWaitMinutes": int(minutes), "chatId": int(chat), "threadId": int(thread) if thread else None}
if auto == "True":
    data["auto"] = True
open(out + ".tmp", "w").write(json.dumps(data))
os.replace(out + ".tmp", out)
EOF
  chown --reference="$DIR" "$DIR/waiting.json" 2>/dev/null || true
}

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
      R_REFUSED=true; R_ROLLED_BACK=false
      result false "Not deployed: after $((MAX_WAIT / 60)) minutes there was still $busy running. Nothing was changed. Send /deploy again later, or add \"now\" to the confirm to deploy anyway."
      exit 1
    fi
    if [ -z "$announced" ]; then
      log "waiting for: $busy"
      waiting_notice "$busy"
      announced=1
    fi
    sleep "$POLL"
    waited=$((waited + POLL))
  done
  [ -n "$announced" ] && log "idle after ${waited}s"
fi

if ! git_as_app checkout --quiet -f --detach "$SHA" >> "$LOG" 2>&1; then
  R_ROLLED_BACK=false
  result false "Could not check out that commit.
$(tail_log)"
  exit 1
fi

# Keeps the host's deploy units in step with the repository, so a change to them installs itself.
install_units() {
  local unit changed=""
  for unit in binjaibot-deploy.path binjaibot-deploy.service; do
    sed -e "s#__APP_DIR__#$APP_DIR#g" -e "s#__APP_USER__#$APP_USER#g" "$APP_DIR/deploy/$unit" > "/tmp/$unit.new"
    if cmp -s "/tmp/$unit.new" "$SYSTEMD_DIR/$unit"; then
      rm -f "/tmp/$unit.new"
    else
      mv "/tmp/$unit.new" "$SYSTEMD_DIR/$unit"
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
R_STAGE="the health check after the switch"
FAILURE=$(tail_log)
if [ -n "$PREVIOUS" ]; then
  if git_as_app checkout --quiet -f --detach "$PREVIOUS" >> "$LOG" 2>&1 && build_and_start; then
    R_ROLLED_BACK=true
    log "rolled back to $PREVIOUS"
  else
    R_ROLLBACK_FAILED=true
    log "rollback did not come up cleanly either"
  fi
else
  R_ROLLBACK_FAILED=true
fi
[ "$AUTO" = "True" ] && mark_failed_auto "PR failed the health check after the switch (${SHA:0:7})"
result false "$FAILURE"
exit 1
}

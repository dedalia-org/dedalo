#!/usr/bin/env bash
# THE PROVISIONED SITE BUILDER, WHOLE, ON A REAL HOST — run as root. It provisions a museum of its own
# with the real `provision apply`, then uses it as an engine does: creates a site, builds it, publishes it
# and reads the page through the web server. What the suite can only model is shown here: the unit's
# settings reach the daemon, its sandbox lets it work, the engine's account and no other reaches the
# socket, the web server may read the pages, a changed limit reaches the kernel (RC1 findings F2 to F8).
#
# NEEDS: root's copy of the site builder (docs/administration/site_builder.md, "The commands") made from
# the release under test, nginx or Apache running, curl, polkit, and the network (a build installs its
# packages from the registry). No Claude account: the agent binary is a stand-in, and no turn is run.
# TOUCHES only what is named `sbprobe`, and removes it on exit. Usage:
#   sudo bash /opt/dedalo/provision/publication/site_builder/deploy/probes/provisioned_site_probe.sh
#   PROBE_KEEP=1 leaves everything in place, to look at a failure (the next run clears it first).
# OUTPUT: PASS and FAIL lines. EXIT: 0 only when every line passed; 2 when it could not start.
set -uo pipefail # no -e: every leg is reported; one that fails must not hide the others

SITE=alpha
DOMAIN=alpha.sbprobe.test
ENGINE=sbprobe-engine
STRANGER=sbprobe-other
COPY=${PROBE_COPY:-/opt/dedalo/provision}
BUN=$COPY/bin/bun
PACKAGE=$COPY/publication/site_builder
CONFIG=/etc/dedalo_sites/instances/sbprobe
STATE=/var/lib/dedalo_sites/sbprobe
UNIT=dedalo-site-builder@sbprobe.service
RUNS=dedalo_site_agents_sbprobe-runs.slice
MACHINE=dedalo_site_agents_sbprobe.slice
OWN=/usr/local/lib/sbprobe
WEBSPACE=/srv/www/$DOMAIN
SOCKET=/run/dedalo-sites/sbprobe/daemon.sock

fail=0
ok() { echo "PASS $*"; }
bad() { echo "FAIL $*"; fail=1; }
check() { # check <what> <expected> <found>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: expected '$2', found '$3'"; fi
}
stop() { echo "CANNOT START: $*" >&2; exit 2; }

[ "$(id -u)" = 0 ] || stop "run it as root"
[ -x "$BUN" ] || stop "no $BUN (see the header)"
[ -f "$PACKAGE/src/provision/cli.ts" ] || stop "no site builder in $PACKAGE (see the header)"
WEB=apache
VHOSTS=
if systemctl is-active --quiet nginx; then
  WEB=nginx
  [ -d /etc/nginx/sites-available ] || VHOSTS=/etc/nginx/conf.d
elif systemctl is-active --quiet httpd; then
  VHOSTS=/etc/httpd/conf.d
elif ! systemctl is-active --quiet apache2; then
  stop "neither nginx nor Apache is running"
fi
WEB_GROUP=
for name in www-data "$WEB"; do
  if getent group "$name" >/dev/null; then WEB_GROUP=$name; break; fi
done

provision() { "$BUN" run --cwd "$PACKAGE" provision "$@"; }

accounts() { # accounts <passwd|group>: the names this probe made, the provisioner's included
  getent "$1" | cut -d: -f1 | grep -E '^(dedalo-site-sbprobe|dedalo-a-sbprobe_[0-9]+|sbprobe-engine|sbprobe-other)$'
}
# Every path is spelled out: nothing here is removed through a variable.
cleanup() {
  local name
  if [ -f "$CONFIG/instance.json" ]; then provision remove --instance sbprobe --purge-published >/dev/null 2>&1; fi
  systemctl stop sbprobe-hold.service "$UNIT" "$RUNS" "$MACHINE" >/dev/null 2>&1
  for name in $(accounts passwd); do userdel "$name" >/dev/null 2>&1; done
  for name in $(accounts group); do groupdel "$name" >/dev/null 2>&1; done
  rm -rf /etc/dedalo_sites/instances/sbprobe /etc/dedalo_sites/instances/sbprobe.retired-*
  rm -rf /var/lib/dedalo_sites/sbprobe /var/lib/dedalo_sites/sbprobe.retired-*
  rm -rf /srv/www/alpha.sbprobe.test /srv/www/alpha.sbprobe.test.retired-*
  rm -rf /run/dedalo-sites/sbprobe /run/dedalo-sites-agents/sbprobe /usr/local/lib/sbprobe
  systemctl daemon-reload
}
finish() {
  if [ "${PROBE_KEEP:-0}" = 1 ]; then echo "INFO kept, as asked"; else cleanup; fi
}

cleanup
trap finish EXIT

# --- the situation: an engine's account, a stranger's, a stand-in agent, a declaration
for name in "$ENGINE" "$STRANGER"; do
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$name"
done
install -d -m 0755 "$OWN" "$CONFIG"
install -d -o "$ENGINE" -g "$ENGINE" -m 0700 "$OWN/private"
printf '#!/bin/sh\necho "2.1.306 (Claude Code)"\n' > "$OWN/claude"
chmod 0755 "$OWN/claude"
install -d -m 0700 "$CONFIG/secrets"
printf 'no-account' > "$CONFIG/secrets/ANTHROPIC_API_KEY"
chmod 0600 "$CONFIG/secrets/ANTHROPIC_API_KEY"
PATHS=
if [ -n "$VHOSTS" ]; then PATHS="\"paths\": { \"vhost_dir\": \"$VHOSTS\", \"vhost_enabled_dir\": \"$VHOSTS\" },"; fi
cat > "$CONFIG/instance.json" <<EOF
{ "instance": "sbprobe", "description": "The site builder's own probe",
  "engine": { "private_dir": "$OWN/private", "group": "$ENGINE", "checkout_dir": "$COPY", "bun_bin": "$BUN" },
  "web": { "server": "$WEB", "group": "$WEB_GROUP" }, $PATHS
  "publication_api": { "url": "http://127.0.0.1:3104/publication/server_api/v2",
    "public_url": "https://data.example.org/publication/server_api/v2" },
  "sites": [ { "slug": "$SITE", "domain": "$DOMAIN" } ], "webspace_base": "/srv/www",
  "serving": { "preprod": { "enabled": true, "auth": { "mode": "none" } }, "prod": { "tls": { "mode": "none" } } },
  "agent": { "driver": "claude_code", "bins": { "claude_code": "$OWN/claude" } },
  "secrets": { "ANTHROPIC_API_KEY": "$CONFIG/secrets/ANTHROPIC_API_KEY" } }
EOF

# --- S1: apply ends 0 only when the daemon serves; a second look finds nothing to do
provision apply --instance sbprobe
check "S1 provision apply ends 0" 0 $?
provision check --instance sbprobe
check "S1 provision check ends 0 right after it" 0 $?
check "S1 the daemon runs" active "$(systemctl is-active "$UNIT")"

# --- S2: the engine's account reaches the socket, and no other does
BASE=$(sed -n 's/^BASE_PATH=//p' "$CONFIG/env" | tr -d "\"'")
as() { # as <account> <curl arguments…>: the bearer goes in through a pipe, never in the arguments
  local who=$1
  shift
  printf 'header = "Authorization: Bearer %s"\n' "$(cat "$CONFIG/secrets/SERVICE_TOKEN")" \
    | runuser -u "$who" -- curl -sS -m 60 --config - --unix-socket "$SOCKET" "$@" 2>&1
}
call() { # call <METHOD> <path> [more JSON fields] — as the engine
  local body="{\"actor\":{\"user_id\":1,\"username\":\"root\"}${3:+,$3}}"
  if [ "$1" = GET ]; then
    as "$ENGINE" "http://localhost$BASE$2"
  else
    as "$ENGINE" -X "$1" -H 'Content-Type: application/json' -d "$body" "http://localhost$BASE$2"
  fi
}
field() { grep -oE "\"$1\":\"[^\"]+\"" | head -n 1 | cut -d'"' -f4; }
settled() { # settled <path>: the answer once its outcome is no longer pending, five minutes at most
  local answer='' n
  for ((n = 0; n < 150; n++)); do
    answer=$(call GET "$1")
    case $answer in
      *'"outcome":"running"'* | *'"outcome":"queued"'*) sleep 2 ;;
      *) break ;;
    esac
  done
  printf '%s' "$answer"
}
healthy() { call GET /health | grep -c '"status":"ok"'; }
refused() { # refused <what> <command…>: the command must fail
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then bad "$what"; else ok "$what"; fi
}
check "S2 the socket is the service user's and the engine group's, 0660" "dedalo-site-sbprobe:$ENGINE 660" "$(stat -c '%U:%G %a' "$SOCKET" 2>&1)"
check "S2 the engine's account is answered" 1 "$(healthy)"
refused "S2 another account does not reach the socket" runuser -u "$STRANGER" -- curl -sS -m 10 --unix-socket "$SOCKET" "http://localhost$BASE/health"
refused "S2 the engine cannot read the daemon's settings" runuser -u "$ENGINE" -- cat "$CONFIG/env"
refused "S2 the engine cannot see the workspaces" runuser -u "$ENGINE" -- ls "$STATE/workspaces"

# --- S3: a site is created, built, published and read
created=$(call POST /v1/sites "\"slug\":\"$SITE\",\"name\":\"$SITE\",\"domain\":\"$DOMAIN\"")
check "S3 the site is created with a shared workspace" 2770 "$(stat -c %a "$STATE/workspaces/$SITE" 2>&1)"
[ -d "$STATE/workspaces/$SITE" ] || echo "INFO the answer was: ${created:0:600}"
started=$(call POST "/v1/sites/$SITE/build")
build=$(printf '%s' "$started" | field build_id)
built=$(settled "/v1/sites/$SITE/builds/${build:-none}")
release=$(basename "$(readlink -f "$WEBSPACE/pre")")
if [ -n "$build" ] && [ -s "$WEBSPACE/pre/index.html" ]; then
  ok "S3 the site is built (release $release)"
else
  bad "S3 the site was not built"
  echo "INFO the answers were: ${started:0:300} ${built:0:1200}"
fi
published=$(call POST "/v1/sites/$SITE/publish" "\"confirm\":true,\"release\":\"$release\"")
for ((n = 0; n < 60; n++)); do
  [ -s "$WEBSPACE/web/index.html" ] && break
  sleep 1
done
if [ -s "$WEBSPACE/web/index.html" ]; then
  ok "S3 the site is published"
else
  bad "S3 the site was not published"
  echo "INFO the answer was: ${published:0:600}"
fi
page() { curl -s -m 15 -o "$OWN/page" -w '%{http_code}' --resolve "$1:80:127.0.0.1" "http://$1/"; }
check "S3 the web server serves the draft" 200 "$(page "pre.$DOMAIN")"
check "S3 the web server serves the public page" 200 "$(page "$DOMAIN")"
if cmp -s "$OWN/page" "$WEBSPACE/web/index.html"; then ok "S3 the page is the published one"; else bad "S3 the page is not the published one"; fi

# --- S4: a changed limit reaches a slice that stands
kernel_limit() { cat "/sys/fs/cgroup/$MACHINE/$RUNS/memory.max" 2>&1; }
systemd-run --quiet --collect --slice="$RUNS" --unit=sbprobe-hold /usr/bin/sleep 600
declared=$(kernel_limit)
sed -i -E 's/^MemoryMax=.*/MemoryMax=300M/' "/etc/systemd/system/$RUNS"
systemctl daemon-reload
systemd-run --quiet --wait --collect --slice="$RUNS" /usr/bin/true
check "S4 the kernel took an edited limit (the premise)" 314572800 "$(kernel_limit)"
provision apply --instance sbprobe >/dev/null
check "S4 provision apply over the edited limit ends 0" 0 $?
check "S4 the kernel holds the declared limit again" "$declared" "$(kernel_limit)"
systemctl stop sbprobe-hold.service

# --- S5: a socket the engine cannot open is drift and is mended; the pairing survives a restart and a boot
chgrp dedalo-site-sbprobe "$SOCKET"
provision check --instance sbprobe >/dev/null
check "S5 provision check reports a socket of another group" 1 $?
provision apply --instance sbprobe >/dev/null
check "S5 provision apply mends it" 0 $?
answered_after() { # answered_after <what>: within a minute of a start
  local n
  for ((n = 0; n < 60; n++)); do
    [ "$(healthy)" = 1 ] && break
    sleep 1
  done
  check "S5 the engine's account is answered after $1" 1 "$(healthy)"
}
systemctl restart "$UNIT"
answered_after "a restart"
# What a boot does: /run is empty, systemd-tmpfiles makes the folder, the unit starts.
systemctl stop "$UNIT"
rm -rf /run/dedalo-sites/sbprobe
systemd-tmpfiles --create /etc/tmpfiles.d/dedalo-site-sbprobe-agent.conf
systemctl start "$UNIT"
answered_after "the steps of a boot"

if [ "$fail" = 0 ]; then
  echo "PROVISIONED SITE PROBE: ALL PASS"
else
  echo "PROVISIONED SITE PROBE: FAILURES. The daemon's last lines:"
  journalctl -u "$UNIT" -n 30 --no-pager
fi
exit "$fail"

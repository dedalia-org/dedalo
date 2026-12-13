#!/usr/bin/env bash
#
# CONTAINER WATCHDOG — the consumer of /health's 503 on a docker host
# (P2-33 / OPS-09).
#
# THE DEFECT THIS CLOSES. The engine's self-diagnosis assumes an external actor:
# the poison latch logs "the watchdog must recycle this process", and the same
# contract carries the wedged-pool and DB-down cases. Under systemd that actor
# exists (dedalo-ts-watchdog.timer). Under Compose it did NOT: a healthcheck has
# exactly two consumers there — start ordering and the `(unhealthy)` string in
# `docker ps` — Docker Engine never restarts an unhealthy container (only Swarm
# does), and `restart: unless-stopped` fires on process EXIT, which a poisoned or
# wedged process never does. So the three failure modes the engine was hardened
# to SURVIVE became permanent on the deployment the installer builds.
#
# WHAT IT DOES. It IS the healthcheck of both shipped stacks. It probes /health
# over the unix socket and:
#   * green  → clears the counter, ARMS escalation, exits 0 (healthy);
#   * red    → increments a consecutive-red counter and exits non-zero, so
#              `docker ps` still reports unhealthy exactly as before;
#   * red for WATCHDOG_THRESHOLD consecutive probes, while ARMED → sends SIGTERM
#     to PID 1 before exiting non-zero. On the shipped stacks PID 1 IS the engine
#     (the Dockerfile ENTRYPOINT execs it; an overlay whose PID 1 is a wrapper —
#     the QNAP dev loop — signals the wrapper instead, not the engine), the
#     healthcheck runs as the same `bun` user, and the
#     server installs a SIGTERM handler — so its own drain runs and
#     `restart: unless-stopped` recycles the container on the resulting exit.
#     The restart policy becomes the 503's consumer, with no docker.sock exposed
#     to a container and no third-party image in the inventory.
#
# ARMED ONLY AFTER A FIRST GREEN. A container that has NEVER answered green is a
# boot or install problem, not a recycle case: an engine that refused to start
# (exit 78: not installed) never answers at all, and a slow boot answers red for
# a while. Red-after-green makes both inert as a CONSEQUENCE of the rule rather
# than as a special case — no wire change, no install knowledge here.
#
# CADENCE. The threshold is the compose `retries`, so the two cannot disagree
# (asserted by test/unit/stack_ops_policy_tripwire.test.ts): 3 consecutive reds
# at `interval: 30s` = a recycle in roughly 90 s, not systemd's 30.
#
# After escalating, the counter resets but the arming stays FOR THAT ENGINE: a
# wedged engine that answers again and wedges again is recycled a cycle later.
#
# THE ARMING BELONGS TO ONE PID 1 (RCX-224). The state file lives in the
# container's writable layer, which survives `restart: unless-stopped`,
# `ddc restart`, a host reboot and this script's own recycle. An arming that
# outlived its engine killed the NEXT boot at ~90 s — before its SIGTERM handler
# exists, mid-migration — forever. So the state carries PID 1's identity (the
# kernel boot id + PID 1's start time, from /proc): another PID 1 starts unarmed,
# and an identity that cannot be read never arms (it cannot tell a restart).
#
# THE BOOT MARKER (RCX-224; deploy/dedalo-ts-watchdog.sh's twin). The engine
# writes `<socket dir>/booting` holding its pid through module warm-up, the boot
# migrations and the search-store backfill (src/core/update/boot_marker.ts —
# supervised: DEDALO_SUPERVISED). While it names a live pid, a red is a BOOT,
# never a recycle — bounded by the age of THAT pid, the engine's own
# (BOOT_MARKER_MAX_SECONDS, the systemd watchdog's 4 x 900 s). Not PID 1's
# (RCY-364): on the shipped stacks the engine IS PID 1, but on a stack whose PID 1
# is a wrapper that restarts the engine in place (the QNAP dev overlay's
# `bun run dev:server` exit-75 loop) PID 1 is as old as the container, so a
# PID-1 bound expired after an hour and a code update's slow boot was killed
# mid-migration. The engine's age is read from <proc>/<pid>/stat like PID 1's; an
# unreadable one is never "young".
#
# A red on a BOOT FACT (failed boot migration, a data version ahead or
# unreachable) is never escalated: /health says `needs_human` (RCX-069).
#
# Usage (the arguments exist so the gate can drive it with no engine and no
# docker; the defaults are what the stacks run):
#   container_watchdog.sh [--socket /run/dedalo/dedalo_ts.sock]
#     [--state-file <path>] [--probe-cmd <cmd>] [--escalate-cmd <cmd>]
#     [--proc-root /proc]

set -uo pipefail

# THE THRESHOLD IS PART OF THE CONTRACT WITH THE COMPOSE FILES. Keep the literal
# default equal to `retries:` in the healthcheck of every shipped stack.
WATCHDOG_THRESHOLD=3

SOCKET="/run/dedalo/dedalo_ts.sock"
STATE_FILE="/tmp/dedalo_container_watchdog.state"
PROBE_CMD=""
ESCALATE_CMD=""
PROC_ROOT="/proc"
# The boot marker is honoured while PID 1 is younger than this (the systemd
# watchdog's bound: --grace 900, times four).
BOOT_MARKER_MAX_SECONDS=3600
while [ $# -gt 0 ]; do
	case "$1" in
		--socket) SOCKET="$2"; shift 2 ;;
		--state-file) STATE_FILE="$2"; shift 2 ;;
		--probe-cmd) PROBE_CMD="$2"; shift 2 ;;
		--escalate-cmd) ESCALATE_CMD="$2"; shift 2 ;;
		--proc-root) PROC_ROOT="$2"; shift 2 ;;
		*) echo "ERROR: unknown arg $1" >&2; exit 2 ;;
	esac
done

# --max-time 8 stays inside the stacks' `timeout: 10s`, so a hung engine yields a
# RED probe rather than a killed watchdog that never counts it.
if [ -z "$PROBE_CMD" ]; then
	PROBE_CMD="curl --fail-with-body --silent --show-error --max-time 8 --unix-socket $SOCKET http://localhost/health"
fi
# SIGTERM to PID 1, i.e. the engine itself. Not `docker restart` (that needs the
# host socket inside a container: a root-equivalent surface on a museum box).
if [ -z "$ESCALATE_CMD" ]; then
	ESCALATE_CMD="kill -TERM 1"
fi

# A process's start time in ticks since boot: field 22 of <proc>/<pid>/stat,
# counted after the parenthesised comm (which may hold spaces); empty when
# unreadable. PID 1's identity is "<kernel boot id>:<PID 1 start time>".
start_ticks() {
	local stat
	stat="$(cat "$PROC_ROOT/$1/stat" 2>/dev/null)" || return 0
	stat="${stat##*) }"
	printf '%s' "$stat" | awk '{print $20}'
}
PID1_START="$(start_ticks 1)"
case "$PID1_START" in ''|*[!0-9]*) PID1_START="" ;; esac
BOOT_ID="$(head -n1 "$PROC_ROOT/sys/kernel/random/boot_id" 2>/dev/null | tr -cd '0-9a-zA-Z-')"
IDENTITY=""
if [ -n "$PID1_START" ] && [ -n "$BOOT_ID" ]; then
	IDENTITY="$BOOT_ID:$PID1_START"
fi

# State: "<armed> <consecutive_reds> <PID 1 identity>". A missing/unreadable/
# garbled file, another PID 1's state, or an identity this probe cannot read
# means "this engine never seen green yet", the safe reading — it cannot escalate.
armed=0
reds=0
if [ -r "$STATE_FILE" ] && [ -n "$IDENTITY" ]; then
	read -r file_armed file_reds file_identity < "$STATE_FILE" || true
	if [ "${file_identity:-}" = "$IDENTITY" ]; then
		case "${file_armed:-}" in 1) armed=1 ;; esac
		case "${file_reds:-}" in ''|*[!0-9]*) reds=0 ;; *) reds="$file_reds" ;; esac
	fi
fi

write_state() {
	# Never armed without an identity to bind the arming to.
	local arm="$1"
	[ -n "$IDENTITY" ] || arm=0
	# Best effort: a read-only /tmp must not turn the healthcheck itself red.
	printf '%s %s %s\n' "$arm" "$2" "${IDENTITY:-unknown}" > "$STATE_FILE" 2>/dev/null || true
}

# Is the engine still BOOTING? `<socket dir>/booting` names a live pid, and THAT
# pid is younger than the bound (an unreadable clock is never "young").
still_booting() {
	local marker pid uptime ticks age engine_start
	marker="$(dirname "$SOCKET")/booting"
	[ -f "$marker" ] || return 1
	pid="$(head -n1 "$marker" 2>/dev/null || true)"
	case "$pid" in ''|*[!0-9]*) return 1 ;; esac
	kill -0 "$pid" 2>/dev/null || return 1
	engine_start="$(start_ticks "$pid")"
	case "$engine_start" in ''|*[!0-9]*) return 1 ;; esac
	uptime="$(awk '{printf "%d", $1}' "$PROC_ROOT/uptime" 2>/dev/null || true)"
	ticks="$(getconf CLK_TCK 2>/dev/null || echo 100)"
	case "$uptime" in ''|*[!0-9]*) return 1 ;; esac
	case "$ticks" in ''|0|*[!0-9]*) return 1 ;; esac
	age=$(( uptime - engine_start / ticks ))
	[ "$age" -ge 0 ] && [ "$age" -lt "$BOOT_MARKER_MAX_SECONDS" ]
}

# --fail-with-body: a red /health still prints its body — the boot facts below.
if HEALTH_BODY=$(eval "$PROBE_CMD" 2>/dev/null); then
	write_state 1 0
	exit 0
fi

# A red on a BOOT FACT no restart can change (RCX-069: failed boot migration, a
# data version ahead of the code or of an older major never migrated): /health
# says so with "needs_human":true (src/core/api/health_payload.ts
# restartCannotHeal). Recycling re-reads the same database forever — stay red,
# never escalate, keep the arming as it is.
if printf '%s' "$HEALTH_BODY" | grep -q '"needs_human"[[:space:]]*:[[:space:]]*true'; then
	echo "== container watchdog: /health red on a boot fact — the engine NEEDS A HUMAN, not a recycle (see its log)" >&2
	write_state "$armed" 0
	exit 1
fi

if still_booting; then
	echo "== container watchdog: /health red, but the engine is still booting (boot marker names a live pid) — not a recycle case" >&2
	write_state "$armed" 0
	exit 1
fi

reds=$((reds + 1))

if [ "$armed" -eq 1 ] && [ "$reds" -ge "$WATCHDOG_THRESHOLD" ]; then
	echo "== container watchdog: /health red $reds times in a row — recycling the engine (SIGTERM to PID 1)" >&2
	write_state 1 0
	eval "$ESCALATE_CMD" >/dev/null 2>&1 || \
		echo "== container watchdog: WARN — escalation command failed" >&2
	exit 1
fi

if [ "$armed" -eq 0 ]; then
	echo "== container watchdog: /health red ($reds), but this container has never answered green — not a recycle case (boot or install)" >&2
fi
write_state "$armed" "$reds"
exit 1

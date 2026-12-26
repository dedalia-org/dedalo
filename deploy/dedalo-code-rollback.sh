#!/usr/bin/env bash
#
# CODE-UPDATE ROLLBACK — restore the previous code tree after a failed update.
#
# INSTALLED OUT OF TREE. This file SHIPS at <repo>/deploy/, but its installed
# home is the ROOT-OWNED bin dir OUTSIDE the instance dir ($ROOT_BIN_DIR in the
# units: /opt/dedalo/bin/ by hand, /opt/dedalo/instances/<i>/bin/ from the
# installer), alongside the pinned bun. The swap pipeline renames the
# whole app tree; a rollback script living inside that tree vanishes in the
# crash window it exists for (old tree renamed away, new tree not yet in — no
# tree at APP_DIR, no script for systemd's OnFailure= to run). The units point
# at the out-of-tree copy; refresh it after updating (PRODUCTION.md §12):
#   sudo install -m 0755 "$SRC"/deploy/dedalo-code-rollback.sh /opt/dedalo/bin/
#   ($SRC: a root-owned copy of the release verified against its sha256 — the
#   installer refreshes these with --refresh-units; never the instance's own tree)
#
# EVERY MOVE STAYS INSIDE THE INSTANCE DIR (engineering/PRODUCTION.md §2.2): the
# app tree is an entry of the instance dir (the service user's), the backup it
# restores and the failed tree's parking place (<backupRoot>/failed_<stamp>) are
# entries of the backup root below it — so the instance dir's parent may be
# root-owned. Gate: test/unit/code_update.test.ts (the instance-dir rule) runs
# this script against a scratch instance dir whose parent is 0555.
#
# Fired by systemd (dedalo-ts-rollback.service) in exactly two situations:
#   - dedalo-ts.service exhausts its start limit and enters `failed`
#     (OnFailure= on the main unit): the new tree never boots;
#   - the watchdog (dedalo-ts-watchdog.sh) sees a red /health while a
#     pending, unconfirmed code update exists: the new tree boots but is dead.
#
# THE SENTINEL is the contract: <backupRoot>/last_code_update.json, written by
# the update pipeline (src/core/update/code_update.ts) with status "pending"
# BEFORE the swap's first rename — it names the backupDir the pipeline INTENDS
# to create, so a crash at any point leaves a sentinel this script can read:
#   { "version", "previousVersion": <RELEASE IDENTITIES of the new / the old
#       tree, e.g. 7.0.0-beta.7 / 7.0.0-beta.5 (data triples before 2026-10-30);
#       this script only LOGS them, never compares them>,
#     "updateMode", "stamp",
#     "backupDir": <absolute path of the backed-up old tree>,
#     "installDigest": <sha256 of the installed archive, absent pre-2026-08-24>,
#     "status": "pending" | "confirmed" | "rolled_back" | "needs_restore",
#     "rollback_attempted": false | true }
# installDigest is REWRITTEN VERBATIM below and must never be dropped: on the
# dev channel the release identity is identical on both sides of the swap, so it
# is the only field that tells the new tree from the restored old one. A rewrite that
# lost it would leave a `pending` sentinel that the OLD tree happily confirms.
# The NEW tree flips status to "confirmed" once it listens and reaches the
# database and its boot migrations succeeded; a failed boot migration that
# already moved the schema flips it to "needs_restore" instead (a database
# backup restore by a human — this script never acts on it, U-01/D-2). This script acts ONLY on status=="pending" && rollback_attempted==
# false. rollback_attempted turns true ONLY with an OUTCOME (P1-4, 2026-12-20): with
# "rolled_back", once the restore rename succeeded — so a restored tree that is dead
# too is never rolled back again (no loop) — or in state 2, where nothing was swapped.
# It was flipped BEFORE the first rename until then: a restore rename that failed left
# no tree at APP_DIR AND a sentinel that blocked every later rollback (the watchdog
# acts only on rollback_attempted == false). Now a run that fails while the trees move
# puts a WHOLE tree back at APP_DIR on EXIT (the parked failed tree; the backup stays
# whole beside it) and leaves the sentinel pending and unattempted, so the next trigger
# retries; a run killed outright (SIGKILL, power cut) leaves it unattempted too, and the
# next run resumes from the state it finds — the four states below are re-entrant.
#
# FOUR STATES of a pending, unattempted sentinel (each is logged by name):
#   state 1  backupDir exists, APP_DIR missing/broken — the crash landed
#            BETWEEN the two renames (window W1): restore backupDir → APP_DIR.
#   state 2  backupDir missing, APP_DIR present — the crash landed BEFORE the
#            first rename: nothing was swapped, nothing to restore; mark the
#            sentinel attempted and exit 0.
#   state 3  both present — the normal post-swap rollback: park the failed
#            tree, restore the backup.
#            (3b: backupDir missing, APP_DIR present AND this stamp's restore
#            marker standing — an earlier run of state 1 or 3 restored, then
#            died before it marked the sentinel: carry .git back, finish the
#            bookkeeping and the restart.)
#   state 4  sentinel confirmed / absent / already attempted — exit 0.
#
# LOAD-BEARING INVARIANT: the update pipeline backs up the old tree WITH its
# node_modules (it no longer strips it). That is the ONLY reason `mv backupDir
# APP_DIR` + `systemctl start` yields a bootable server with no network and no
# `bun install`. If that invariant ever changes, this script changes with it.
#
# JSON handling: the systemd hosts are Debian minimal — jq is NOT assumed.
# Chosen approach: a grep/sed reader over the known, machine-written key set
# (the sentinel is produced by one writer with a fixed shape, never by hand),
# plus a FULL REWRITE of the file when patching. A sed in-place patch of one
# key would silently corrupt on an unexpected layout; rewriting the whole
# object from the values just read is idempotent and self-evidently valid.
#
# Usage:
#   dedalo-code-rollback.sh [--app-dir /opt/dedalo/master_dedalo]
#     [--backup-root /opt/dedalo/backups/code] [--service dedalo-ts]
#     [--socket /run/dedalo/dedalo_ts.sock] [--check] [--no-restart]
#
# --check       exit 0 when a pending, unattempted sentinel is there (a rollback
#               would act), 1 otherwise; changes nothing (a unit's ExecCondition=).
# --no-restart  do the file work only; the caller restarts the service. The
#               installer's per-instance unit (dedalo-ts-rollback@<i>) runs this
#               script AS THE INSTANCE USER — every tree it moves and the sentinel
#               are the instance's — and only the restart as root
#               (ExecStartPost=+systemctl …). A root process never reads the
#               instance-written sentinel or moves instance-named paths.
#
# REFUSED, whoever runs it: a sentinel that is a symbolic link, a backupDir that
# is a symbolic link or lies outside the backup root (it is read from a file
# the instance writes — never trusted to name any other path).

set -euo pipefail

APP_DIR="/opt/dedalo/master_dedalo"
BACKUP_ROOT=""
SERVICE="dedalo-ts"
SOCKET="/run/dedalo/dedalo_ts.sock"
CHECK_ONLY=false
RESTART=true
while [ $# -gt 0 ]; do
	case "$1" in
		--app-dir) APP_DIR="$2"; shift 2 ;;
		--backup-root) BACKUP_ROOT="$2"; shift 2 ;;
		--service) SERVICE="$2"; shift 2 ;;
		--socket) SOCKET="$2"; shift 2 ;;
		--check) CHECK_ONLY=true; shift ;;
		--no-restart) RESTART=false; shift ;;
		*) echo "ERROR: unknown arg $1" >&2; exit 2 ;;
	esac
done

log() { echo "== rollback: $*"; }

# --- backup-root resolution: SAME precedence as the engine's readEnv --------
# 1. --backup-root  2. DEDALO_BACKUP_PATH in the process environment
# 3. DEDALO_BACKUP_PATH in <private>/.env (private dir = $DEDALO_PRIVATE_DIR,
#    default: the checkout's sibling `private/` — src/config/env.ts)
# 4. the documented default <parent of APP_DIR>/backups/code.
# The systemd units do NOT source .env, so without step 3 any install that
# relocated backups gets a script looking in the wrong place and exiting 0
# "nothing to do" — the whole contract silently inert. A wrong or unreadable
# .env degrades to the default and SAYS so; it never fails silently.
# Parser: the conservative KEY=value subset src/config/env.ts parseEnvFile
# accepts — comments ignored, one pair of surrounding quotes stripped, last
# assignment wins. No interpolation, no multiline.
resolve_backup_root() {
	if [ -n "$BACKUP_ROOT" ]; then return 0; fi
	if [ -n "${DEDALO_BACKUP_PATH:-}" ]; then
		BACKUP_ROOT="$DEDALO_BACKUP_PATH"
		return 0
	fi
	local private_dir env_file value
	private_dir="${DEDALO_PRIVATE_DIR:-$(dirname "$APP_DIR")/private}"
	env_file="$private_dir/.env"
	if [ -f "$env_file" ] && [ -r "$env_file" ]; then
		value="$(sed -n 's/^[[:space:]]*DEDALO_BACKUP_PATH[[:space:]]*=[[:space:]]*//p' "$env_file" | tail -n1)"
		value="${value%$'\r'}"
		case "$value" in
			\"*\") value="${value#\"}"; value="${value%\"}" ;;
			\'*\') value="${value#\'}"; value="${value%\'}" ;;
		esac
		if [ -n "$value" ]; then
			BACKUP_ROOT="$value"
			return 0
		fi
	elif [ -e "$env_file" ]; then
		log "WARN — $env_file exists but is unreadable; falling back to the default backup root" >&2
	fi
	BACKUP_ROOT="$(dirname "$APP_DIR")/backups/code"
}
resolve_backup_root
SENTINEL="$BACKUP_ROOT/last_code_update.json"

# --- sentinel reader (fixed machine-written shape; see header) --------------
json_str() { # json_str <key> — first string value for the key, or ''
	sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SENTINEL" | head -n1
}
json_raw() { # json_raw <key> — first bare (non-string) value, or ''
	sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*\([a-z]*\).*/\1/p' "$SENTINEL" | head -n1
}

write_sentinel() { # write_sentinel <status> <rollback_attempted>
	# Rewrites ONLY the two keys this script owns (U-37, audit 2026-10-29): every
	# other key — installDigest, backup_waived (the durable waiver trace), and any
	# key a later engine adds — survives verbatim. The two keys are matched as
	# quoted JSON keys, and the rewrite is read back before it replaces the file.
	# ATOMIC + DURABLE (U-19): a temp file in the same directory, synced, renamed
	# over the sentinel, then the directory synced — a crash or a full disk leaves
	# the previous bytes or these, never a torn file read as "nothing to do".
	local tmp
	# SEC7-218: unpredictable temp file in same dir, refuse symlink target.
	tmp="$(mktemp "$SENTINEL.rollback.XXXXXX")" || return 1
	sed -e 's/\("status"[[:space:]]*:[[:space:]]*\)"[^"]*"/\1"'"$1"'"/' \
		-e 's/\("rollback_attempted"[[:space:]]*:[[:space:]]*\)[a-z]*/\1'"$2"'/' \
		"$SENTINEL" > "$tmp" || { rm -f "$tmp"; return 1; }
	if [ "$(json_str_of "$tmp" status)" != "$1" ] || [ "$(json_raw_of "$tmp" rollback_attempted)" != "$2" ]; then
		rm -f "$tmp"
		echo "== rollback: RED — could not rewrite $SENTINEL (status/rollback_attempted not found); manual intervention required" >&2
		return 1
	fi
	sync_path "$tmp"
	mv -f "$tmp" "$SENTINEL"
	sync_path "$(dirname "$SENTINEL")"
}
json_str_of() { sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n1; }
json_raw_of() { sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*\([a-z]*\).*/\1/p' "$1" | head -n1; }
sync_path() { # flush one file/dir: GNU sync takes paths (the production
	# hosts); BSD/macOS sync takes none, so fsync the path itself where python3
	# exists, and only then fall back to a global sync (correct, but slow on a
	# busy disk)
	if [ "$(uname -s)" = Linux ]; then # GNU coreutils sync flushes just the path; BSD sync ignores any argument (even --version) and flushes EVERYTHING
		sync "$1" && return 0
	fi
	if command -v python3 >/dev/null 2>&1 \
		&& python3 -c 'import os, sys
fd = os.open(sys.argv[1], os.O_RDONLY)
os.fsync(fd)' "$1" 2>/dev/null; then
		return 0
	fi
	sync
}

health_wait() { # up to 30s for /health over the unix socket (deploy.sh idiom)
	for _ in $(seq 1 30); do
		if curl -fsS --unix-socket "$SOCKET" http://localhost/health >/dev/null 2>&1; then
			return 0
		fi
		sleep 1
	done
	return 1
}

# carry_git_back: .git from the failed tree into the restored one when the backup lacks it
# (the pipeline preserves .git in the LIVE tree across swaps, so the backup may not have
# it). Idempotent — state 3b repeats it after a run killed between the restore and this
# step. Not fatal: the restored tree serves without it, and the marker must follow.
carry_git_back() {
	if [ ! -e "$APP_DIR/.git" ] && [ -e "$FAILED_DIR/.git" ]; then
		if mv "$FAILED_DIR/.git" "$APP_DIR/.git"; then
			log "carried .git back from the failed tree"
		else
			log "WARN — could not carry .git back from $FAILED_DIR; the restored tree serves without it" >&2
		fi
	fi
}

# The EXIT trap while the trees move (states 1 and 3; header, P1-4): a run that
# stops before the restore landed leaves a WHOLE tree at APP_DIR — the parked
# failed tree goes back; the backup is never touched here, so the next run finds
# state 3 again — and the sentinel pending and unattempted. Armed only for that
# window (TREES_MOVING); every other exit passes through untouched.
TREES_MOVING=false
put_a_tree_back() {
	local code=$?
	[ "$TREES_MOVING" = true ] || return 0
	if [ -d "$BACKUP_DIR" ]; then rm -f "$RESTORING"; fi # the restore did not land
	if [ ! -e "$APP_DIR" ] && [ -d "$FAILED_DIR" ] && mv "$FAILED_DIR" "$APP_DIR"; then
		echo "== rollback: RED — the restore of $BACKUP_DIR did not land; the failed tree is back at $APP_DIR and the backup is whole; the sentinel stays pending and unattempted, so the next trigger retries" >&2
	elif [ ! -e "$APP_DIR" ]; then
		echo "== rollback: RED — the restore did not land and no tree could be put back at $APP_DIR (backup: $BACKUP_DIR, failed tree: $FAILED_DIR); the sentinel stays pending and unattempted" >&2
	else
		echo "== rollback: RED — stopped before the restore; $APP_DIR is untouched and the sentinel stays pending and unattempted" >&2
	fi
	exit "$((code == 0 ? 1 : code))"
}
trap put_a_tree_back EXIT

# --- the sentinel is a plain file, never a link ------------------------------
if [ -L "$SENTINEL" ]; then
	echo "== rollback: RED — $SENTINEL is a symbolic link; refusing; manual intervention required" >&2
	exit 1
fi

# --- state 4: nothing to do? ------------------------------------------------
if [ ! -f "$SENTINEL" ]; then
	$CHECK_ONLY && exit 1
	log "state 4 — no sentinel at $SENTINEL — nothing to do"
	exit 0
fi
STATUS="$(json_str status)"
ATTEMPTED="$(json_raw rollback_attempted)"
# A sentinel that exists but carries no status is TORN or foreign (U-19): it is
# never "nothing to do" — a crash mid-update is exactly when it gets torn.
if [ -z "$STATUS" ]; then
	echo "== rollback: RED — $SENTINEL exists but has no readable status (torn or foreign); manual intervention required" >&2
	exit 1
fi
if [ "$STATUS" != "pending" ]; then
	$CHECK_ONLY && exit 1
	log "state 4 — sentinel status is '$STATUS' (not pending) — nothing to do"
	exit 0
fi
if [ "$ATTEMPTED" != "false" ]; then
	$CHECK_ONLY && exit 1
	log "state 4 — rollback already attempted (rollback_attempted=$ATTEMPTED) — refusing to loop; manual intervention required" >&2
	exit 0
fi
if $CHECK_ONLY; then
	log "a pending, unattempted code update is recorded — the rollback acts"
	exit 0
fi

VERSION="$(json_str version)"
PREVIOUS_VERSION="$(json_str previousVersion)"
UPDATE_MODE="$(json_str updateMode)"
STAMP="$(json_str stamp)"
# SEC7-218: validate STAMP as a safe path segment before interpolating into FAILED_DIR / RESTORING.
case "$STAMP" in
	''|.*|*[!A-Za-z0-9._-]*) echo "== rollback: RED — sentinel stamp '$STAMP' is invalid; manual intervention required" >&2; exit 1 ;;
esac
BACKUP_DIR="$(json_str backupDir)"
INSTALL_DIGEST="$(json_str installDigest)"
FAILED_DIR="$BACKUP_ROOT/failed_$STAMP"
# The restore's step marker (states 1/3 → 3b): written, durably, BEFORE the trees move
# and removed once the sentinel says rolled_back. A backup that is gone while this marker
# stands means the restore LANDED — whether or not a failed tree was parked (state 1
# parks nothing) — and is told from state 2 by it, never by the trees.
RESTORING="$BACKUP_ROOT/restoring_$STAMP"

# --- sanity gates: refuse absurd inputs, loudly -----------------------------
if [ -z "$BACKUP_DIR" ]; then
	echo "== rollback: RED — sentinel has empty backupDir; manual intervention required" >&2
	exit 1
fi
if [ "$BACKUP_DIR" = "$APP_DIR" ]; then
	echo "== rollback: RED — backupDir equals APP_DIR ('$APP_DIR'); refusing; manual intervention required" >&2
	exit 1
fi
case "$BACKUP_DIR" in
	*/../*|*/..|*/./*) echo "== rollback: RED — backupDir '$BACKUP_DIR' is not a plain path; refusing; manual intervention required" >&2; exit 1 ;;
	"${BACKUP_ROOT%/}"/*) ;;
	*) echo "== rollback: RED — backupDir '$BACKUP_DIR' lies outside the backup root '$BACKUP_ROOT'; refusing; manual intervention required" >&2; exit 1 ;;
esac
if [ -L "$BACKUP_DIR" ]; then
	echo "== rollback: RED — backupDir '$BACKUP_DIR' is a symbolic link; refusing; manual intervention required" >&2
	exit 1
fi
# SEC7-218: canonicalize BACKUP_ROOT and BACKUP_DIR (no intermediate symlink hops / trailing slash).
_canon() {
	if command -v realpath >/dev/null 2>&1; then
		realpath -e "$1" 2>/dev/null || readlink -f "$1" 2>/dev/null
	else
		readlink -f "$1" 2>/dev/null
	fi
}
_root_real="$(_canon "$BACKUP_ROOT" || true)"
_dir_real="$(_canon "$BACKUP_DIR" || true)"
if [ -e "$BACKUP_DIR" ] && { [ -z "$_dir_real" ] || [ -z "$_root_real" ]; }; then
	echo "== rollback: RED — could not canonicalize backupDir '$BACKUP_DIR' or backupRoot '$BACKUP_ROOT'; refusing; manual intervention required" >&2
	exit 1
fi
if [ -n "$_dir_real" ] && [ -n "$_root_real" ]; then
	case "$_dir_real" in
		"${_root_real%/}"/*) ;;
		*) echo "== rollback: RED — canonical backupDir '$_dir_real' lies outside '$_root_real'; refusing; manual intervention required" >&2; exit 1 ;;
	esac
	BACKUP_DIR="$_dir_real"
fi

# An app tree is PRESENT when it can at least name the server entrypoint —
# a bare or empty directory left by a mid-swap crash does not count.
app_present=false
if [ -f "$APP_DIR/src/server.ts" ]; then
	app_present=true
fi

if [ ! -d "$BACKUP_DIR" ] && $app_present && [ -f "$RESTORING" ] && [ ! -L "$RESTORING" ]; then
	# --- state 3b: an earlier run restored, then died before marking ---------
	# Only this script writes the marker, and only right before the trees move:
	# the backup is gone because it IS the tree at APP_DIR now.
	carry_git_back
	write_sentinel "rolled_back" "true"
	rm -f "$RESTORING"
	log "state 3b — an earlier run restored $PREVIOUS_VERSION over failed $VERSION but stopped before marking the sentinel — marked rolled_back"
elif [ ! -d "$BACKUP_DIR" ]; then
	if $app_present; then
		# --- state 2: the crash happened BEFORE the first rename ------------
		# The sentinel is written pre-swap and names the backupDir the
		# pipeline INTENDED to create; it never got there, so the old tree
		# was never moved and there is nothing to restore. Mark the sentinel
		# so nothing fires on it again, and leave the tree alone.
		write_sentinel "pending" "true"
		log "state 2 — sentinel pending but backupDir '$BACKUP_DIR' was never created and $APP_DIR still holds a tree; nothing was swapped, nothing to restore — sentinel marked attempted"
		exit 0
	fi
	echo "== rollback: RED — sentinel pending, backupDir '$BACKUP_DIR' missing AND no tree at $APP_DIR — nothing restorable; manual intervention required" >&2
	exit 1
else
	# --- states 1 & 3: move the trees; the sentinel records only the outcome --
	if $app_present; then
		log "state 3 — post-swap rollback: restoring $PREVIOUS_VERSION over failed $VERSION ($UPDATE_MODE, stamp $STAMP, installed digest ${INSTALL_DIGEST:-unrecorded})"
	else
		log "state 1 — crash window W1: no usable tree at $APP_DIR; restoring $PREVIOUS_VERSION from $BACKUP_DIR ($UPDATE_MODE, stamp $STAMP, installed digest ${INSTALL_DIGEST:-unrecorded})"
	fi
	# A tree to park onto a name that is taken would land INSIDE it. (State 1 after a
	# run killed right after the park finds the parked tree there and APP_DIR empty:
	# nothing to park — it just restores.)
	if [ -e "$APP_DIR" ] && { [ -e "$FAILED_DIR" ] || [ -L "$FAILED_DIR" ]; }; then
		echo "== rollback: RED — $FAILED_DIR already exists and $APP_DIR holds a tree to park there; refusing to nest one inside the other; manual intervention required" >&2
		exit 1
	fi

	# While the trees move, a failure must leave a WHOLE tree at APP_DIR (header,
	# P1-4): put_a_tree_back (above) acts on EXIT until the restore has landed.
	# The marker first: a run killed after the restore is then state 3b, never 2.
	TREES_MOVING=true
	# SEC7-218: refuse symlink target and create RESTORING exclusively (set -C / O_EXCL),
	# while allowing a re-entrant retry (P1-4) when an earlier run left a plain marker file.
	if [ -L "$RESTORING" ]; then
		echo "== rollback: RED — $RESTORING is a symbolic link; refusing; manual intervention required" >&2
		exit 1
	fi
	if [ ! -f "$RESTORING" ]; then
		(set -C; : >"$RESTORING") || { echo "== rollback: RED — could not create $RESTORING exclusively; manual intervention required" >&2; exit 1; }
	fi
	sync_path "$RESTORING"
	sync_path "$BACKUP_ROOT"

	if [ -e "$APP_DIR" ]; then
		mv "$APP_DIR" "$FAILED_DIR"
		log "failed tree parked at $FAILED_DIR"
	fi
	# The backup carries its own node_modules (see header) — this mv is the
	# complete restore, no install step.
	mv "$BACKUP_DIR" "$APP_DIR"
	TREES_MOVING=false
	carry_git_back
	write_sentinel "rolled_back" "true"
	rm -f "$RESTORING"
fi

if ! $RESTART; then
	log "restored — the restart is the unit's (ExecStartPost, as root)"
	exit 0
fi

# The start limit may be what fired us — clear it or the restart is refused. Restart, never
# start: on the watchdog's trigger the failed process still runs, and a start of an active
# unit does nothing (RDA-608).
systemctl reset-failed "$SERVICE" || true
systemctl restart "$SERVICE"

if ! health_wait; then
	echo "== rollback: RED — restored tree never went green on /health — manual intervention required (failed tree: $FAILED_DIR)" >&2
	exit 1
fi
# The green path is the script's natural end (no trailing `exit`), so the EXIT trap
# above stays a reachable handler to shellcheck too.
if [ -e "$FAILED_DIR" ]; then
	log "GREEN — previous tree ($PREVIOUS_VERSION) healthy; failed $VERSION kept at $FAILED_DIR"
else
	log "GREEN — previous tree ($PREVIOUS_VERSION) healthy; failed $VERSION left no tree to park"
fi

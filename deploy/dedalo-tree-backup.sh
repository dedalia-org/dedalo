#!/bin/sh
# Dédalo backup set — STORES 3 AND 4: a GENERATIONAL copy of one directory tree.
#
# WHY IT EXISTS (P0-13, 2026-08-30). The nightly media job was
#
#     rsync -a --delete "$MEDIA_PATH/" /opt/dedalo/backups/media/
#
# — ONE generation, mirrored, no retention, against the store
# engineering/PRODUCTION.md §6 calls "the source of truth every derivative rebuilds
# from". A mass deletion (a mis-run maintenance tool, a bad import, ransomware, an
# unmounted volume that makes the source look empty) is faithfully propagated into
# the only copy that exists within 24 hours, and a museum with ONE copy of an
# irreplaceable photograph then has none. `--delete` is not the villain by itself:
# the absence of yesterday is.
#
# So each run writes its OWN generation and the previous ones are left alone:
#
#     <destination>/2026-08-30_033000/     one run
#     <destination>/2026-08-29_033000/     the run before it
#     <destination>/latest -> 2026-08-30_033000
#
# Unchanged files are HARD LINKED to the previous generation (rsync --link-dest),
# so N generations of a media library that barely changes cost about one copy plus
# the changes. That is what makes retention affordable, which is what makes it get
# left switched on.
#
# RETENTION RULE — stated here because a retention rule that lives only in
# somebody's head is not a rule: KEEP THE 14 MOST RECENT GENERATIONS (--keep,
# default 14). Nightly, that is a fortnight in which a deletion can be noticed and
# undone. Older generations are removed after a successful run, never before one
# and never when the copy failed. Two consequences worth being explicit about:
# a deletion older than 14 runs IS eventually propagated (this is a backup, not an
# archive), and a restore of a partially damaged tree means picking the newest
# generation that predates the damage, which is why the directory names are dates.
# A generation stamped LATER than this run's own clock takes no slot (RCZ-268): it was
# written while the host's clock ran ahead. Counted, such names would push out every
# genuine generation, the one just made included, so they are left alone and NAMED.
#
# HARD LINKS ARE A LOAD-BEARING PROPERTY OF THE COPY, NOT OF THE DATA. Editing a
# file in a generation in place would silently edit it in every generation that
# shares the inode. Restore by COPYING OUT of a generation; never work inside one.
# (The engine never writes here at all — this destination is the backup's.)
#
# Usage (the nightly unit's ExecStart, and the same thing by hand):
#
#     dedalo-tree-backup.sh --dest <directory> --label <what> \
#         [--source <path> | --source-key <KEY>] [--keep <n>] [--exclude <pattern>]
#         [--pid-lock]
#
# --pid-lock skips the flock(1) half of the lock even where flock exists (see
# ONE RUN PER DESTINATION below), so a gate can drive the lock directory alone.
# It is a test seam, not a tuning knob: no shipped or installer-rendered unit
# passes it, and a --pid-lock run and a flock run still exclude each other on one
# --dest, because every mode takes the same lock directory
# (test/unit/tree_backup_pid_lock_native.test.ts gates both).
#
# --source-key names an env key to read the source from (with the same TS-native →
# PHP-alias fallback the engine uses), so the unit reads as the mapping it is and
# the path is not duplicated into the unit file. An unresolvable source is a loud
# refusal, never a guess: for MEDIA_PATH there are two plausible defaults
# (<projectRoot>/media and <privateDir>/media, src/config/catalog/media.ts) and
# guessing the wrong one backs up an empty directory while reporting success.
#
# Exit 0 only when a complete new generation exists under its final name.
set -u # no -e: every failure is judged at its site through fail, so the lock and the work copy are settled first

DEST=''
LABEL=''
SOURCE=''
SOURCE_KEY=''
KEEP=14
EXCLUDES=''
LOCK_MODE=auto

fail() {
	echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: $*" >&2
	exit 1
}

while [ "$#" -gt 0 ]; do
	case "$1" in
	--dest) DEST=${2:-}; shift 2 ;;
	--label) LABEL=${2:-}; shift 2 ;;
	--source) SOURCE=${2:-}; shift 2 ;;
	--source-key) SOURCE_KEY=${2:-}; shift 2 ;;
	--keep) KEEP=${2:-}; shift 2 ;;
	--exclude) EXCLUDES="$EXCLUDES $2"; shift 2 ;;
	--pid-lock) LOCK_MODE=pid; shift ;;
	*) fail "unknown argument '$1'" ;;
	esac
done

# The same TS-native-then-PHP-alias precedence src/config/env.ts applies. MEDIA_PATH
# is the only key of this store's kind that has an alias; the table is kept next to
# the one in deploy/dedalo-db-backup.sh and both are held equal to env.ts by
# test/unit/operator_commands_tripwire.test.ts.
# ALIAS <ts-native> <php-catalog>
alias_of() {
	case "$1" in
	MEDIA_PATH) echo DEDALO_MEDIA_PATH ;;
	*) echo '' ;;
	esac
}

value_of() {
	name=$1
	case "$name" in
	'' | *[!A-Za-z0-9_]*) fail "'$name' is not a config key name" ;;
	esac
	eval "printf '%s' \"\${$name:-}\""
}

if [ -z "$SOURCE" ] && [ -n "$SOURCE_KEY" ]; then
	SOURCE=$(value_of "$SOURCE_KEY")
	if [ -z "$SOURCE" ]; then
		alias_name=$(alias_of "$SOURCE_KEY")
		[ -n "$alias_name" ] && SOURCE=$(value_of "$alias_name")
	fi
	[ -n "$SOURCE" ] || fail "neither '$SOURCE_KEY' nor its PHP alias is set, and this store's location cannot be guessed. Set $SOURCE_KEY in ../private/.env (it is append-only: add the line) to the directory the engine actually uses, and re-run."
fi

[ -n "$DEST" ] || fail "--dest is required"
[ -n "$SOURCE" ] || fail "--source or --source-key is required"
[ -d "$SOURCE" ] || fail "the source '$SOURCE' is not a directory — NOTHING was copied (an absent source and an empty backup look identical at restore time)"

case "$KEEP" in
'' | *[!0-9]*) fail "--keep must be a whole number, got '$KEEP'" ;;
esac
[ "$KEEP" -ge 1 ] || fail "--keep must be at least 1: a backup with no generation is not a backup"

command -v rsync >/dev/null 2>&1 || fail "rsync is not installed; refusing to half-copy a museum's data"

mkdir -p "$DEST" || fail "cannot create the destination '$DEST'"

# ONE RUN PER DESTINATION (W8 review2 #6/#7). The nightly unit and a by-hand run
# against the same --dest would otherwise interleave: the stale-tree sweep below
# would delete the other run's live work tree, and a gutted tree could be promoted
# as a complete generation. A held lock is a loud refusal, never a wait.
#
# THE lock, in every mode, is a lock DIRECTORY `.tree-backup.lock.d`, because
# mkdir(2) is atomic on every filesystem a backup lands on: exactly one of any
# number of concurrent takers creates it (W8 review3 #5/#6/#8). It holds `pid`,
# its owner's pid. ONE object for every mode (W8b review3 #5/#12): a flock run and
# a --pid-lock run once locked two different paths and walked past each other.
#
# flock(1), where the host has it (util-linux, busybox) and --pid-lock is not
# given, is taken FIRST on `.tree-backup.lock`, and the run marks its lock
# directory `mode` = flock. Under the flock, a lock directory marked flock is
# stale by construction — its run would still hold the flock if it were alive —
# so it is taken over whatever its pid now names (the kernel's auto-release,
# pid reuse included). So is, under the flock, an EMPTY lock directory (no pid,
# no mode) more than a minute old (`find -mmin +1`): a run killed between its
# mkdir and its first write (W8b review4 #3). The only live taker that can show
# an empty directory is a --pid-lock run in that same microsecond window, never
# a minute long; a FRESH empty one is refused. Not a rename-into-place: neither
# POSIX mv nor the macOS one can rename a directory onto a path and fail if it
# exists (mv moves INTO an existing directory), and rename(2) silently replaces
# an EMPTY directory — a --pid-lock taker's, mid-write. Any other holder is
# judged by its pid:
#  - Held: the holder counts as ALIVE unless `kill -0` affirmatively says "No
#    such process". EPERM (a live run of ANOTHER user, e.g. the root unit against
#    an operator's by-hand run) is alive. An empty or unreadable `pid` (a taker
#    between its mkdir and its write) is alive too: refuse, never guess (the one
#    exception: the minute-old empty directory under the flock, above — "empty"
#    meaning no pid or mode file with a byte in it, by size, so an unreadable pid
#    file still names a holder).
#  - Stale takeover is serialised by a mutex INSIDE that stale lock: `takeover/`.
#    Whoever creates it re-reads the pid; if it is still the dead one, nobody else
#    can remove that lock (its owner is dead; every other taker is refused by the
#    takeover mutex), so it is renamed aside and the lock retaken with a fresh
#    mkdir that, again, exactly one taker wins. Never an `rm -f` of a path someone
#    else may have just re-created.
#  - The EXIT trap removes the lock only while it still names this run.
LOCK="$DEST/.tree-backup.lock.d"
FLOCKED=0
if [ "$LOCK_MODE" = auto ] && command -v flock >/dev/null 2>&1; then
	FLOCK_FILE="$DEST/.tree-backup.lock"
	exec 9>>"$FLOCK_FILE" || fail "cannot open the lock '$FLOCK_FILE'"
	flock -n 9 || fail "another tree backup is running into '$DEST' (it holds '$FLOCK_FILE'); NOTHING was copied by this run"
	FLOCKED=1
fi
# 0 = the pid is alive or cannot be proven dead; 1 = it is dead.
holder_alive() {
	case "$1" in
	'' | *[!0-9]*) return 0 ;;
	esac
	said=$( (LC_ALL=C; export LC_ALL; kill -0 "$1") 2>&1) && return 0
	case "$said" in
	*'o such process'*) return 1 ;;
	esac
	return 0
}
take_lock() {
	mkdir "$LOCK" 2>/dev/null || return 1
	if [ "$FLOCKED" = 1 ]; then
		echo flock >"$LOCK/mode" || { rm -rf "$LOCK"; fail "cannot write '$LOCK/mode'"; }
	fi
	echo "$$" >"$LOCK/pid" || { rm -rf "$LOCK"; fail "cannot write '$LOCK/pid'"; }
}
if ! take_lock; then
	holder=$(cat "$LOCK/pid" 2>/dev/null || true)
	held_mode=$(cat "$LOCK/mode" 2>/dev/null || true)
	if [ "$FLOCKED" = 1 ] && [ "$held_mode" = flock ]; then
		: # left by a flock-mode run that no longer holds the flock: dead
	elif [ "$FLOCKED" = 1 ] && [ ! -s "$LOCK/pid" ] && [ ! -s "$LOCK/mode" ] &&
		[ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
		# empty for over a minute, under the flock: killed between mkdir and write.
		# Judged by SIZE, never by what cat read: an unreadable pid file reads as
		# empty but names a holder (W8b review5 #3)
		:
	elif holder_alive "$holder"; then
		fail "another tree backup (pid ${holder:-unknown}) is running into '$DEST' (it holds '$LOCK'); NOTHING was copied by this run. If no such run exists, remove '$LOCK' by hand"
	fi
	mkdir "$LOCK/takeover" 2>/dev/null ||
		fail "another run is taking over the stale lock '$LOCK' (pid ${holder:-unknown} is dead); NOTHING was copied by this run. If '$LOCK/takeover' outlives every run, remove '$LOCK' by hand"
	now=$(cat "$LOCK/pid" 2>/dev/null || true)
	if [ "$now" != "$holder" ]; then
		rmdir "$LOCK/takeover" 2>/dev/null
		fail "the lock '$LOCK' changed hands while this run inspected it; NOTHING was copied by this run"
	fi
	aside="$DEST/.tree-backup.lock.stale.$$"
	mv "$LOCK" "$aside" || fail "could not set the stale lock '$LOCK' aside"
	rm -rf "$aside"
	echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: took over the lock of dead pid ${holder:-unknown}"
	take_lock || fail "another tree backup took '$LOCK' first; NOTHING was copied by this run"
fi
trap '[ "$(cat "$LOCK/pid" 2>/dev/null)" = "$$" ] && rm -rf "$LOCK"' EXIT
trap 'exit 1' INT TERM HUP

STAMP=$(date '+%Y-%m-%d_%H%M%S')

# The generations, split at THIS run's clock (RCZ-268, the rule RCY-361 gave the
# database dumps). Stamps compare as strings: fixed width, most significant first;
# LC_ALL=C so a locale's collation cannot reorder them.
# shellcheck disable=SC2010 # only names of the fixed stamp grammar pass the grep, so no odd name reaches a caller
generations() { ls -1 "$DEST" 2>/dev/null | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}$' | LC_ALL=C sort; }
generations_until_now() { generations | LC_ALL=C awk -v now="$STAMP" '($0 "") <= (now "")'; }
generations_after_now() { generations | LC_ALL=C awk -v now="$STAMP" '($0 "") > (now "")'; }

# The newest genuine generation, by name — the names are timestamps, so the
# lexical order IS the chronological one. It becomes --link-dest, and it is read
# before anything is written so a failed run cannot change what the next one links
# against.
previous=$(generations_until_now | tail -n 1)

# Stamped later than this run: named BEFORE the copy, so a copy that runs out of
# space still says which generations hold it.
future=$(generations_after_now)
if [ -n "$future" ]; then
	{
		echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: WARNING — generations in '$DEST' are stamped LATER than this run's clock ($STAMP):"
		printf '%s\n' "$future" | sed 's/^/  /'
		echo "  They were written while this host's clock ran ahead (or were put here by hand). They are NOT counted toward --keep and NOT removed: counted, they would push out every genuine generation. Check the clock (timedatectl), then move or remove them once checked; when the real time passes their stamps they rejoin the series by themselves."
	} >&2
	# No genuine generation: link against the newest of these rather than copy the
	# whole tree again. A link source takes no retention slot, and rsync compares
	# every file with the source either way.
	[ -n "$previous" ] || previous=$(printf '%s\n' "$future" | tail -n 1)
fi

TARGET="$DEST/$STAMP"
# A generation is built under a name that is NOT a generation name and moved into
# place when it is complete, so an interrupted run can never be mistaken for a
# finished one — not by the next run's --link-dest, not by the retention scan, and
# not by an operator restoring at 3am.
WORK="$DEST/.incomplete_$STAMP"

if [ -e "$TARGET" ]; then
	fail "generation '$TARGET' already exists — refusing to write over a copy that is already made"
fi

# RCX-247: an earlier failed run left its .incomplete_ tree as evidence (one, the
# newest failure's: each run removes the previous one here). Safe only because
# this run holds the destination's lock: no other run is alive to own one. Never a
# generation name, so a finished generation is never touched.
for stale in "$DEST"/.incomplete_*; do
	[ -d "$stale" ] && rm -rf "$stale"
done

set -- --archive --delete --delete-excluded
for pattern in $EXCLUDES; do
	set -- "$@" --exclude="$pattern"
done
if [ -n "$previous" ]; then
	# Unchanged files become hard links into the previous generation instead of
	# copies. If the destination filesystem or the rsync build does not support it,
	# rsync still produces a COMPLETE generation — it just costs a full copy.
	set -- "$@" --link-dest="$DEST/$previous"
fi

echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: $SOURCE -> $TARGET${previous:+ (linked against $previous)}"
rsync "$@" "$SOURCE/" "$WORK/"
code=$?
if [ "$code" -ne 0 ]; then
	# The incomplete tree is kept, under its .incomplete_ name: it is evidence, and
	# it is never mistaken for a generation. The next run removes it.
	fail "rsync exited $code — '$WORK' is INCOMPLETE and was not promoted to a generation"
fi

mv "$WORK" "$TARGET" || fail "could not promote '$WORK' to '$TARGET'"

# `latest` is a convenience for the operator and for a restore recipe; the
# generations are the truth. ln -sfn replaces the link itself rather than writing
# through it into the directory it points at.
ln -sfn "$STAMP" "$DEST/latest" 2>/dev/null || true

# RETENTION, after a successful run only. It removes ONLY entries that match the
# generation name pattern exactly — never `latest`, never an .incomplete_ tree,
# never anything an operator left in this directory, never a generation stamped
# later than this run, and never the one this run just made.
count=$(generations_until_now | wc -l)
if [ "$count" -gt "$KEEP" ]; then
	drop=$((count - KEEP))
	generations_until_now | head -n "$drop" | while read -r old; do
		[ -n "$old" ] || continue
		[ "$old" = "$STAMP" ] && continue
		echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: retention: removing generation $old (keeping $KEEP)"
		rm -rf "${DEST:?}/$old"
	done
fi

echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: generation $STAMP complete"

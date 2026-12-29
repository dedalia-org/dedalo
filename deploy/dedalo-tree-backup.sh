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
# A SOURCE THAT WENT MISSING IS A FAILED RUN, NEVER AN EMPTY GENERATION (RDA-601). An
# unmounted volume leaves its bare mount point, which is a directory like any other: the
# run copied nothing, said "complete", spent a retention slot, and made the next good run
# link against nothing (a full second copy). So a source that holds nothing while a kept
# generation holds something is refused. For the media store (--source-key MEDIA_PATH) the
# same is asked of every media type folder, because each may be a volume of its own — and
# there only a FILE counts (RDA-937): the engine's boot fills the bare mount point of a type
# folder with empty quality directories, and counting those let every night succeed without
# the images until retention had removed the last generation that held them. LIMIT: one file
# written to that bare mount point during the outage (an upload) makes the folder count.
#
# THE PUBLICATION MARKERS ARE NOT COPIED (RDA-902). `/.publication` in the media store says
# which records' files anyone may open NOW. It is derived (Maintenance → Rebuild media
# index); a copy put back would open again the media of a record unpublished since.
#
# THE TEMPORARY UPLOADS ARE NOT COPIED. <media root>/<DEDALO_UPLOAD_TMP_SUBDIR> (default
# upload/service_upload/tmp) holds chunks half written and files nobody has imported yet;
# the engine sweeps it. That ONE folder is left out of the media store, by the path the
# engine itself resolves (stagingBaseOf, src/core/media/ingest/add_file.ts) and anchored:
# any other folder, whatever its name, is copied. A value the engine refuses — empty, `.`,
# a way out of the media root, a media type folder — leaves NOTHING out, and so does one that
# is, or holds, another folder the engine keeps there (OTHER_FOLDERS: `import` holds the logs
# and sources of every completed import): to copy too much is the safe side. The run says
# so, and every run names the folder it left out. Earlier generations keep what they hold.
#
# A LINKED MEDIA FOLDER IS COPIED AS WHAT IT HOLDS (RDA-600). The manual lets a media type
# folder be a symbolic link to a directory on another volume. rsync --archive copies a link
# as a link, so the generation held no original at all. In the media store every first-level
# link that leads to a directory outside the media root is copied as a real directory; one
# that leads nowhere, or to an empty directory, is a refusal. Links deeper in the tree stay
# links: the engine refuses to read or write behind them.
#
# THE BACKUP FOLDER MAY LIE INSIDE WHAT IS COPIED (RDF-15, RDF-16), e.g. <private>/backups.
# Copied, each generation held all the earlier ones as full copies and the disk use doubled
# every night. So a destination inside its source is always left out, with the set's other
# stores beside it (db, rag, media, private, state — those that hold backups). They are found
# by their real path and anchored: any other folder, whatever its name, is copied (RDA-1629).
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
#         [--env-file <file>] [--pid-lock]
#
# --env-file names the engine's settings file (the units pass <install dir>/private/.env),
# read by the engine's own grammar; without it only the process environment is read.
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
# refusal, never a guess: for MEDIA_PATH there are three plausible defaults
# (media beside the private dir, inside it, or in the code tree —
# src/config/legacy_dir_default.ts) and
# guessing the wrong one backs up an empty directory while reporting success.
#
# Exit 0 only when a complete new generation exists under its final name.
set -u # no -e: every failure is judged at its site through fail, so the lock and the work copy are settled first

ENV_FILE=''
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
	--env-file) ENV_FILE=${2:?--env-file needs a file}; shift 2 ;;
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

# >>> THE ENGINE'S .env READER — the same bytes in deploy/dedalo-db-backup.sh and
# deploy/dedalo-tree-backup.sh: each script is one file, so root's copy of it (the
# instance's bin directory, a container's file mount) can never miss a helper.
#
# --env-file is read HERE, by the engine's grammar (src/config/env.ts parseEnvFile), and
# never by systemd, whose EnvironmentFile= drops a backslash outside quotes, reads escapes
# inside them and keeps an inline comment: the backup connected with another password than
# the engine. Never sourced, never executed: `$`, backquotes and `export ` mean nothing.
# The rules, line by line:
#   - blanks around the line, the key and the value are dropped (JavaScript's trim());
#   - an empty line, a `#` line and a line with no `KEY=` are skipped;
#   - one pair of surrounding quotes is dropped, and `\"` inside double quotes is `"`;
#   - the LAST line that names a key wins;
#   - a `#` after a blank in an unquoted value, or anything after a closing quote, is
#     REFUSED, on any line: the engine refuses to start on that file too.
# Refused besides, because no shell can hand the engine's value on: a NUL byte anywhere, and
# a value that is not UTF-8. A refusal names the line and the key, never the value.
#
# A key is resolved as the engine's readEnv does: the process environment, then the file,
# then both again under the key's PHP-catalog name. SET BUT EMPTY IS SET: it stops the search.
# LIMIT: a `.env` in the engine's own code folder, which Bun loads before the engine starts,
# is not read here. No installation has one; settings live in ../private/.env.
# Gate: test/unit/env_file_shell_reader_native.test.ts (one corpus, both readers).
ENV_TEXT=''
NEWLINE='
'
# What JavaScript's trim() and \s call a blank, one per line, as UTF-8 bytes.
ENV_BLANKS=$(printf ' \n\t\n\013\n\014\n\r\n\302\240\n\341\232\200\n\342\200\200\n\342\200\201\n\342\200\202\n\342\200\203\n\342\200\204\n\342\200\205\n\342\200\206\n\342\200\207\n\342\200\210\n\342\200\211\n\342\200\212\n\342\200\250\n\342\200\251\n\342\200\257\n\342\201\237\n\343\200\200\n\357\273\277')

# TRIMMED = <text> without the blanks around it (parse_env_file sets the IFS this needs).
env_trim() {
	TRIMMED=$1
	again=yes
	while [ -n "$again" ]; do
		again=''
		for blank in $ENV_BLANKS; do
			case "$TRIMMED" in "$blank"*) TRIMMED=${TRIMMED#"$blank"} again=yes ;; esac
			case "$TRIMMED" in *"$blank") TRIMMED=${TRIMMED%"$blank"} again=yes ;; esac
		done
	done
}

# Does <value> (trimmed), written as <written>, carry what a reader may take as a comment?
env_ambiguous() {
	case "$1" in
	'"' | "'") return 0 ;;
	'"'*'"' | "'"*"'") return 1 ;;
	'"'* | "'"*) return 0 ;;
	*'#'*) ;;
	*) return 1 ;;
	esac
	case "$1" in
	'#'*) case "$2" in '#'*) ;; *) return 0 ;; esac ;; # `KEY= # note`
	esac
	for blank in $ENV_BLANKS; do
		case "$1" in *"$blank#"*) return 0 ;; esac
	done
	return 1
}

# UNQUOTED = <value> without its pair of quotes.
env_unquote() {
	UNQUOTED=$1
	case "$1" in
	"'"*"'") UNQUOTED=${1#?} UNQUOTED=${UNQUOTED%?} ;;
	'"'*'"')
		inner=${1#?}
		inner=${inner%?}
		UNQUOTED=''
		while :; do
			case "$inner" in *'\"'*) ;; *) break ;; esac
			UNQUOTED=$UNQUOTED${inner%%'\"'*}'"'
			inner=${inner#*'\"'}
		done
		UNQUOTED=$UNQUOTED$inner
		;;
	esac
}

# The key as a message may show it: itself, or a description of a malformed one.
env_shown_key() {
	case "$1" in
	[0-9]* | *[!A-Za-z0-9_]*) echo 'a malformed key name' ;;
	*) printf '%s' "$1" ;;
	esac
}

# <file> → one `KEY=value` line per setting, the value as the engine holds it. A subshell:
# its locale, IFS and noglob are its own.
parse_env_file() (
	LC_ALL=C
	export LC_ALL
	IFS=$NEWLINE
	set -f
	[ "$(tr -d '\000' <"$1" | wc -c)" -eq "$(wc -c <"$1")" ] ||
		fail "$1 holds a NUL byte: it is not a text file. NOTHING was read from it"
	number=0
	while IFS= read -r line || [ -n "$line" ]; do
		number=$((number + 1))
		env_trim "$line"
		case "$TRIMMED" in
		'' | '#'* | '='*) continue ;;
		*=*) ;;
		*) continue ;;
		esac
		written=${TRIMMED#*=}
		env_trim "${TRIMMED%%=*}"
		name=$TRIMMED
		env_trim "$written"
		if env_ambiguous "$TRIMMED" "$written"; then
			fail "$1 line $number ($(env_shown_key "$name")): a '#' after the value is not a comment here, or a quote is not closed. Move the comment to its own line, or quote the value. The engine refuses this file too"
		fi
		env_unquote "$TRIMMED"
		printf '%s=%s\n' "$name" "$UNQUOTED"
	done <"$1" || exit 1
)

load_env_file() {
	[ -n "$ENV_FILE" ] || return 0
	{ [ -f "$ENV_FILE" ] && [ -r "$ENV_FILE" ]; } ||
		fail "the settings file '$ENV_FILE' is missing or this account cannot read it"
	ENV_TEXT=$(parse_env_file "$ENV_FILE") || exit 1
}

# The value the file gives <name>; status 3 when no line names it.
env_file_value() {
	printf '%s\n' "$ENV_TEXT" | (
		code=3
		value=''
		while IFS= read -r line; do
			case "$line" in "$1="*) value=${line#*=} code=0 ;; esac
		done
		if [ -n "$(printf '%s' "$value" | LC_ALL=C tr -d '\001-\177')" ]; then
			printf '%s' "$value" | iconv -f UTF-8 -t UTF-8 >/dev/null 2>&1 ||
				fail "the value of $1 in '$ENV_FILE' is not UTF-8 text (or this host has no iconv to check it)"
		fi
		printf '%s' "$value"
		exit "$code"
	)
}

# The value of <key>; status 3 when it is set nowhere, 1 when it was refused. `eval` only on
# a name checked to be a plain identifier: a POSIX shell has no other way to read a variable
# whose NAME is data.
config_value() {
	case "$1" in
	'' | [0-9]* | *[!A-Za-z0-9_]*) fail "'$1' is not a config key name" ;;
	esac
	for name in "$1" "$(alias_of "$1")"; do
		[ -n "$name" ] || continue
		if eval "[ -n \"\${$name+set}\" ]"; then
			eval "printf '%s' \"\$$name\""
			return 0
		fi
		env_file_value "$name" && return 0
		code=$?
		[ "$code" -eq 3 ] || exit "$code"
	done
	return 3
}

# The value of <key>, empty when it is set nowhere. Call it as `X=$(value_of KEY) || exit 1`:
# a refusal inside $(…) ends only the subshell.
value_of() {
	config_value "$1"
	code=$?
	[ "$code" -eq 3 ] || return "$code"
}
# <<< THE ENGINE'S .env READER
load_env_file

if [ -z "$SOURCE" ] && [ -n "$SOURCE_KEY" ]; then
	SOURCE=$(value_of "$SOURCE_KEY") || exit 1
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
# The physical path of a directory; empty when there is none.
real_path() { (CDPATH='' cd "$1" 2>/dev/null && pwd -P); }
DEST_REAL=$(real_path "$DEST")
[ -n "$DEST_REAL" ] || fail "cannot enter the destination '$DEST'"
[ "$DEST_REAL" != "$(real_path "$SOURCE")" ] || fail "the destination '$DEST' is the source itself — NOTHING was copied"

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

# Does this directory hold anything? (A fresh ext volume's own lost+found is nothing.)
holds() { [ -n "$(find "$1/" -mindepth 1 -maxdepth 1 ! -name 'lost+found' 2>/dev/null | head -n 1)" ]; }

# Does it hold a FILE, at any depth? The question for a media type folder (header, RDA-937).
holds_file() { [ -n "$(find "$1/" -type f ! -path '*/lost+found/*' 2>/dev/null | head -n 1)" ]; }

# The newest genuine generation in which <path> is a real directory that <test> (holds,
# or holds_file) says yes to.
newest_holding() {
	generations_until_now | LC_ALL=C sort -r | while IFS= read -r stamp; do
		if [ ! -L "$DEST/$stamp/$1" ] && "${2:-holds}" "$DEST/$stamp/$1"; then
			echo "$stamp"
			break
		fi
	done
}

# The newest genuine generation, by name — the names are timestamps, so the
# lexical order IS the chronological one. It becomes --link-dest, and it is read
# before anything is written so a failed run cannot change what the next one links
# against. An EMPTY one (an outage recorded before RDA-601) is passed over: linking
# against it is a full copy.
previous=$(newest_holding .)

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

not_mounted() {
	fail "$1. If it is a volume of its own, it is NOT MOUNTED: mount it and re-run. NOTHING was copied, and the earlier generations are untouched. If it was emptied on purpose, move the generations that still hold it out of '$DEST'"
}
if [ -n "$previous" ] && ! holds "$SOURCE"; then
	not_mounted "the source '$SOURCE' holds nothing, but generation $previous does"
fi

# The media type folders: the env key that names each and its default, held equal to
# the engine's (mediaTypeFolderNames) by test/unit/tree_backup_retention_native.test.ts.
media_type_folders() {
	for pair in DEDALO_IMAGE_FOLDER:image DEDALO_AV_FOLDER:av DEDALO_PDF_FOLDER:pdf \
		DEDALO_SVG_FOLDER:svg DEDALO_3D_FOLDER:3d; do
		configured=$(value_of "${pair%%:*}") || exit 1
		printf '%s\n' "${configured:-${pair#*:}}" | sed -e 's|^/*||' -e 's|/*$||'
	done
}
TYPE_FOLDERS=$(media_type_folders) || exit 1
# The type folders a kept generation holds and the source does not.
lost_type_folders() {
	printf '%s\n' "$TYPE_FOLDERS" | while IFS= read -r folder; do
		[ -n "$folder" ] && ! holds_file "$SOURCE/$folder" && [ -n "$(newest_holding "$folder" holds_file)" ] && echo "$folder"
	done
}

# <path> as the engine's resolve() writes it: absolute, without empty, `.` or `..` steps.
# Lexical, like the engine's: a link on the way is not followed.
lexical_path() (
	set -f
	IFS=/
	path=''
	for step in $1; do
		case "$step" in
		'' | .) ;;
		..) path=${path%/*} ;;
		*) path=$path/$step ;;
		esac
	done
	printf '%s' "$path"
)
# What else the engine keeps in the media root, `[KEY]:<default folder>`: held equal to the
# tree it makes (mediaTreeEntries, src/core/install/media_tree.ts) by
# test/unit/tree_backup_upload_tmp_native.test.ts.
OTHER_FOLDERS='DEDALO_HTML_FILES_FOLDER:html_files DEDALO_TOOL_EXPORT_FOLDER_PATH:export/files :import :import/history :import/files'
UPLOAD_DEFAULT=/upload/service_upload/tmp # the engine's (src/config/catalog/media.ts)
PUBLICATION_STORE=/.publication
# Is </path below the root> one of them, or a folder that holds one? A folder above the default
# upload folder holds more than uploads too. An export folder outside the root matches nothing.
holds_other_folder() {
	case "$UPLOAD_DEFAULT" in "$1"/*) return 0 ;; esac
	case "$PUBLICATION_STORE/" in "$1"/*) return 0 ;; esac
	for pair in $OTHER_FOLDERS; do
		folder=''
		[ -z "${pair%%:*}" ] || folder=$(value_of "${pair%%:*}") || exit 1
		folder=$(lexical_path "${folder:-${pair#*:}}")
		case "${folder#"$root"}/" in "$1"/*) return 0 ;; esac
	done
	return 1
}
# The temporary upload folder, as /<path below the source>. Status 1: a value the engine
# refuses; 2: it is, or holds, another folder of the engine; 3: a setting was refused.
upload_tmp_path() {
	case "$SOURCE" in
	/*) root=$(lexical_path "$SOURCE") ;;
	*) root=$(lexical_path "$(pwd)/$SOURCE") ;;
	esac
	case "$1" in
	/*) below=$(lexical_path "$1") ;;
	*) below=$(lexical_path "$root/$1") ;;
	esac
	case "$below" in
	"$root"/?*) below=${below#"$root"} ;;
	*) return 1 ;;
	esac
	printf '%s\n' "$TYPE_FOLDERS" | (
		while IFS= read -r folder; do
			[ -n "$folder" ] || continue
			case "$below/" in "/$folder/"*) exit 1 ;; esac
			case "/$folder/" in "$below/"*) exit 1 ;; esac
		done
	) || return 1
	(holds_other_folder "$below")
	case "$?" in
	0) return 2 ;;
	1) printf '%s' "$below" ;;
	*) return 3 ;;
	esac
}
UPLOAD_TMP=''
if [ "$SOURCE_KEY" = MEDIA_PATH ]; then
	subdir=$(config_value DEDALO_UPLOAD_TMP_SUBDIR)
	code=$?
	case "$code" in
	0) ;;
	3) subdir=${UPLOAD_DEFAULT#/} ;;
	*) exit 1 ;;
	esac
	UPLOAD_TMP=$(upload_tmp_path "$subdir")
	case "$?" in
	0) echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: left out: the temporary uploads, $UPLOAD_TMP" ;;
	1) echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: WARNING — DEDALO_UPLOAD_TMP_SUBDIR is not a folder below the media root and outside every media type folder. The engine takes no upload with that value; this run leaves nothing out" >&2 ;;
	2) echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: WARNING — DEDALO_UPLOAD_TMP_SUBDIR is, or holds, a folder Dédalo keeps other files in; this run leaves nothing out. Give the uploads a folder of their own" >&2 ;;
	*) exit 1 ;;
	esac
fi

first_level_links() { find "$1/" -mindepth 1 -maxdepth 1 -type l 2>/dev/null | sed 's|.*/||'; }
# The name of what a store writes, as a pattern: a generation, or a dump of that night.
STAMPED='[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_[0-9][0-9][0-9][0-9][0-9][0-9]*'
# Is what this link leads to already inside the source (an alias of a copied folder), or is it
# the destination or a generation in it (copied, a generation would hold the earlier ones)?
# Any other folder in there is somebody's data, with no other copy: it is copied.
leads_inside() {
	# The second pattern is STAMPED, written out: shellcheck refuses a variable there.
	case "$(real_path "$SOURCE/$1")/" in
	"$DEST_REAL"/ | "$DEST_REAL"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_[0-9][0-9][0-9][0-9][0-9][0-9]* | "$DEST_REAL"/.incomplete_*) return 0 ;;
	"$DEST_REAL"/*) return 1 ;;
	"$(real_path "$SOURCE")"/*) return 0 ;;
	esac
	return 1
}
linked_outside() {
	first_level_links "$SOURCE" | while IFS= read -r entry; do
		[ "/$entry" != "$UPLOAD_TMP" ] || continue # never copied, so never asked
		[ -f "$SOURCE/$entry" ] || leads_inside "$entry" || echo "$entry"
	done
}
links=''
if [ "$SOURCE_KEY" = MEDIA_PATH ]; then
	lost=$(lost_type_folders)
	[ -z "$lost" ] || not_mounted "the media folder(s) $(echo "$lost" | tr '\n' ' ')of '$SOURCE' are missing or hold no file, but an earlier generation holds files of them"
	links=$(linked_outside)
	bare=$(printf '%s\n' "$links" | while IFS= read -r entry; do [ -z "$entry" ] || holds "$SOURCE/$entry" || echo "$entry"; done)
	[ -z "$bare" ] || not_mounted "the link(s) $(echo "$bare" | tr '\n' ' ')in '$SOURCE' lead nowhere or to an empty directory"
fi

# A folder the previous generation holds as a bare LINK (a run before RDA-600) and the
# source as a real directory: rsync would look for unchanged files THROUGH that link, and
# could hard link the generation to the live files behind it. That run copies in full.
base=$previous
if [ -n "$base" ]; then
	stale_links=$(first_level_links "$DEST/$base" | while IFS= read -r entry; do
		[ -d "$SOURCE/$entry" ] && [ ! -L "$SOURCE/$entry" ] && echo "$entry"
	done)
	[ -z "$stale_links" ] || base=''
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

# RDA-769: rsync answers 24 when files left the source between its listing and their copy
# (a finished upload, a temporary file renamed, a logout's marker): everything else IS
# copied. One more pass takes what changed meanwhile, and 24 again is a complete copy
# too. But a volume unmounted mid-copy answers 24 as well, so after one the source must
# still hold every folder the copy holds. Never `--delete` in the second pass: what the
# first one copied is not removed because the source lost it.
emptied_meanwhile() {
	holds "$SOURCE" || echo "$SOURCE"
	[ "$SOURCE_KEY" = MEDIA_PATH ] || return 0
	lost_type_folders
	printf '%s\n' "$TYPE_FOLDERS" | while IFS= read -r folder; do
		[ -n "$folder" ] && ! holds_file "$SOURCE/$folder" && holds_file "$WORK/$folder" && echo "$folder"
	done
}
second_pass() {
	echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: some files left the source during the copy (rsync 24) — one more pass"
	rsync "$@"
	code=$?
	[ "$code" -ne 24 ] || code=0
	emptied=$(emptied_meanwhile | sort -u | tr '\n' ' ')
	[ -z "$emptied" ] || fail "'$SOURCE' was emptied or unmounted DURING the copy (now empty or missing: $emptied) — '$WORK' was not promoted to a generation"
}

# Does this directory hold what a store of the backup set writes: generations, dumps, or
# the state files? A folder that only has the name of a store is not one.
is_store() {
	[ -n "$(find "$1/" -mindepth 1 -maxdepth 1 \( -name "$STAMPED" -o -name '.incomplete_*' \
		-o -name LAST_OK -o -name BACKUP_FAILED \) 2>/dev/null | head -n 1)" ]
}
# The destination, and the other stores of the set beside it: beside its real path, and beside
# the path given, which is another folder when the destination is itself a link.
backup_stores() {
	printf '%s\n' "$DEST_REAL"
	for parent in "${DEST_REAL%/*}" "$(real_path "$DEST/..")"; do
		for name in db rag media private state; do
			beside=$(real_path "$parent/$name")
			[ -n "$beside" ] && is_store "$beside" && printf '%s\n' "$beside"
		done
	done
}
# <path> (stdin, one per line) as an rsync pattern that means that path alone. rsync reads a
# backslash as an escape only in a pattern that has a wildcard.
as_pattern() { sed '/[[*?]/s/[][*?\\]/\\&/g'; }
# Those of them inside <directory>, as rsync patterns anchored there, one per line.
stores_inside() {
	inside_of=$(real_path "$1")
	backup_stores | sort -u | while IFS= read -r store; do
		case "$store" in
		"${inside_of%/}"/*) printf '%s\n' "${store#"${inside_of%/}"}" | as_pattern ;;
		esac
	done
}

# copy_into <folder of the tree, '' for the whole> <generation to link against, or ''>
copy_into() {
	into=$1
	against=$2
	set -- --archive
	own=$(stores_inside "$SOURCE/$into")
	if [ -n "$own" ]; then
		echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: the backup folder lies inside '${SOURCE%/}${into:+/$into}' — left out: $(printf '%s\n' "$own" | tr '\n' ' ')"
		while IFS= read -r pattern; do
			set -- "$@" --exclude="$pattern"
		done <<EOF
$own
EOF
	fi
	case "$UPLOAD_TMP" in
	'') ;;
	"${into:+/$into}"/?*)
		staged=${UPLOAD_TMP#"${into:+/$into}"}
		set -- "$@" --exclude="$(printf '%s\n' "$staged" | as_pattern)"
		;;
	esac
	markers=''
	[ "$SOURCE_KEY" != MEDIA_PATH ] || markers=/.publication # RDA-902: never copied (header)
	for pattern in $markers $EXCLUDES; do
		# A pattern anchored at the source's root, seen from inside one of its folders.
		case "$into:$pattern" in
		:*) ;;
		"$into:/$into/"?*) pattern=${pattern#"/$into"} ;;
		"$into:/"*) continue ;;
		esac
		set -- "$@" --exclude="$pattern"
	done
	if [ -n "$against" ]; then
		# Unchanged files become hard links into the previous generation instead of
		# copies. If the destination filesystem or the rsync build does not support it,
		# rsync still produces a COMPLETE generation — it just costs a full copy.
		set -- "$@" --link-dest="$DEST/$against${into:+/$into}"
	fi
	rsync --delete --delete-excluded "$@" "$SOURCE/${into:+$into/}" "$WORK/${into:+$into/}"
	code=$?
	[ "$code" -ne 24 ] || second_pass "$@" "$SOURCE/${into:+$into/}" "$WORK/${into:+$into/}"
	if [ "$code" -ne 0 ]; then
		# The incomplete tree is kept, under its .incomplete_ name: it is evidence, and
		# it is never mistaken for a generation. The next run removes it.
		where=''
		[ -z "$into" ] || where=" on the linked folder '$into'"
		fail "rsync exited $code$where — '$WORK' is INCOMPLETE and was not promoted to a generation"
	fi
}

echo "dedalo-tree-backup${LABEL:+ [$LABEL]}: $SOURCE -> $TARGET${base:+ (linked against $base)}"
copy_into '' "$base"
# The run above copied each linked folder as a link: put what it holds in its place. One
# that is not there was excluded. `|| exit`: a pipe's loop runs in a subshell.
printf '%s\n' "$links" | while IFS= read -r entry; do
	[ -n "$entry" ] || continue
	[ -L "$WORK/$entry" ] || continue
	rm "$WORK/$entry" || fail "could not replace the link '$WORK/$entry' with what it holds"
	copy_into "$entry" "$(newest_holding "$entry")"
done || exit 1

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

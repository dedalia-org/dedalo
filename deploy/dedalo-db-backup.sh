#!/bin/sh
# Dédalo backup set — STORES 1 AND 2: a PostgreSQL dump that has been READ BACK
# before it is allowed to look like a backup.
#
# WHY IT EXISTS (P0-13, 2026-08-30). Two defects, one consequence.
#
# 1. THE UNIT NAMED KEYS THE INSTALLER DOES NOT WRITE. It read $DB_PASSWORD,
#    $DB_HOST, $DB_USER, $DB_NAME. Those are the TS-native spellings; the install
#    wizard then wrote the PHP-catalog ones — DEDALO_PASSWORD_CONN, DEDALO_HOSTNAME_CONN,
#    DEDALO_USERNAME_CONN, DEDALO_DATABASE_CONN. (Since 2026-10-09 the installer
#    writes the TS-native names, but a .env written before that, or carried over
#    from PHP, still holds only the alias.) Both spellings are legitimate — src/config/env.ts resolves the PHP
#    name as a FALLBACK for the TS-native one — so this script resolves each key
#    exactly the way the engine's readEnv does: the TS-native name first, then its
#    PHP alias. On the wizard's own .env the old unit expanded four empty strings and
#    dumped as the wrong role, on the wrong host, into a file named `.`.
#
# 2. THE ARTIFACT WAS NEVER VERIFIED. `pg_dump > file` that dies at 60% leaves a
#    non-empty, truncated file that the maintenance panel lists, that
#    newestBackupMtimeMs() counts (src/core/area_maintenance/backup.ts), and that
#    satisfies backupFreshness() — the gate that turns "no recent backup" into a
#    REFUSAL to update the code. So the operator is told "ready to update" BECAUSE
#    a broken dump is fresh, and swaps the whole tree believing there is a way back.
#
# WHAT THIS DOES ABOUT IT, in order:
#
#   a. dumps to `<final name>.part`. Nothing under `*.part` matches the `*.backup`
#      suffix newestBackupMtimeMs scans, so a dump that is STILL RUNNING — or that
#      died with the machine — can never be the freshest "backup" on disk. That
#      corner is otherwise open by construction: a running dump always has the
#      newest mtime.
#   b. verifies the artifact by READING IT BACK: `pg_restore --list` (the archive
#      header and table of contents parse) and then a full `pg_restore --file
#      /dev/null` (every data block is decompressed to EOF). The listing alone is
#      NOT enough and this is the whole point: the TOC of a custom-format archive is
#      written near the FRONT, so a dump truncated during the data stream still
#      lists perfectly. Only reading it through catches the truncation.
#   c. renames into place only then, and syncs. The rename is atomic within the
#      directory, so an artifact under the real name has always been read back.
#   d. removes the .part when pg_dump failed — an INT/TERM/HUP while it is still
#      writing included (systemd's stop, a Ctrl-C) — or when the read-back proves
#      its bytes damaged, and exits non-zero. A read-back that failed on THIS HOST
#      (pg_restore killed, a disk read error) proves nothing about the bytes: the
#      .part stays for a later run to read again (RDA-1719), exit non-zero too.
#
# LEFTOVERS OF EARLIER FAILED RUNS (RCX-247). A run that dies before d. (SIGKILL,
# the OOM killer, a power cut) leaves its `.part` under its own run-unique name.
# A later run ADOPTS it after a day (below: a full read decides), and a part the
# bytes disprove is kept aside as `<final>.orphaned[.<n>]` — evidence, never a
# restore point, and a name no door reads again. Those kept-aside files are what
# nothing used to reclaim: every run, a FAILING one included, now READS AGAIN the
# ones of ITS OWN series that earlier runs (or the engine) left, before it adopts or
# writes anything, and removes those whose bytes are damaged now; one that reads
# back end to end takes its free final name again, one this host cannot read stays
# (review #25: the engine keeps aside on a weaker verdict than the bytes). So a
# kept-aside file is evidence until the next run. Never another label's, another
# database's or the panel's, never a name off the exact grammar, never a symlink
# — and never one whose final name is TAKEN: a COMPLETE part adopted into a taken
# name is kept aside under the same `.orphaned` name, so while that name exists
# the file may be a whole dump; it is reclaimed once the name is gone (pruned).
# Two kinds are deliberately left: an EMPTY part (maybe a live dump still queued
# behind a table lock) and an UNDECIDED one (the host could not read it — a
# complete dump stays in the backup set until the bytes themselves decide).
#
# This makes the nightly artifact a VERIFIED RESTORE POINT in the only sense a
# machine can check on its own: the bytes are a complete, readable archive.
# It does not prove the archive restores into a working catalogue — nothing but a
# real restore does. engineering/PRODUCTION.md §6 says to test one quarterly, and
# that instruction stands untouched by anything here.
#
# Usage (the nightly unit's ExecStart, and the same thing by hand):
#
#     dedalo-db-backup.sh [--env-file <file>] --dir <directory> [--dir-key <KEY>] \
#         --label <label> --keep <n> [--keep-monthly <m>] \
#         --db-key <KEY> --host-key <KEY> --port-key <KEY> \
#         --user-key <KEY> --password-key <KEY> [--socket-key <KEY>] \
#         [--db <name>] [--pg-dump <bin>] [--pg-restore <bin>]
#
# The connection is given as the NAMES OF THE ENV KEYS to read, not as values.
# That is deliberate: the unit then reads as the mapping it is (store 1 uses the
# main DB keys, store 2 the DEDALO_RAG_DB_* ones), no secret is ever on a command
# line or in a systemd argv, and there is exactly one place — config_value below —
# that knows about the TS-native/PHP-alias pair. `--env-file` names the engine's
# settings file (the units pass <install dir>/private/.env), read by the engine's own
# grammar; without it only the process environment is read (the docker stacks'
# database store). `--db` overrides the resolved
# database name for a caller that has one but no key.
#
# RETENTION (RCX-086). Every run adds a full dump, so a series that is never
# pruned fills the disk — and then Postgres, on the same disk, stops writing.
# `--keep <n>` is REQUIRED: after the new dump is verified and promoted, the
# series is pruned to the n newest dumps, plus, with `--keep-monthly <m>`, the
# newest dump of each of the last m calendar months that has one (PRODUCTION.md
# §6.3: dailies plus monthlies). The SERIES is this database and this label
# only — `<Y-m-d_His>.<db>.postgresql_<label>.custom.backup`, exactly — so a
# panel dump, another label's series, another database's dumps and a `.part` are
# never pruned (an `.orphaned` file of the series is reclaimed above, not
# pruned), and the dump just made is always kept. A file an OPERATOR puts here
# under the series' own name IS a series member and is pruned like any nightly:
# a restore point to keep belongs under another label or name.
# NEWEST MEANS BY THE NAME'S STAMP, so a stamp LATER than this run's own clock
# (written while the host's clock ran ahead) is NOT counted (RCY-361): counted,
# such dumps would take every keep and monthly slot, and each run would then
# delete the previous genuine dump. They are left in place, named in a loud
# warning, and rejoin the series by themselves once the real time passes them.
# Without --keep the dump is still made and kept (a missing flag never costs a
# restore point), nothing is pruned, and the run exits 3 so the alarm names it.
# That exit needs THIS script: the installer's units run a root-owned COPY in
# the instance's bin dir, which an in-app code update does not refresh (RCY-365)
# — a copy from before RCX-086 keeps every dump and exits 0 until the units are
# re-rendered as root (`--refresh-units`, which stages the scripts too).
#
# Exit 0 only when a verified artifact exists under its final name (and the
# series was pruned).
set -u # no -e: every failure is judged at its site (fail, the partial-dump trap) so nothing half-made keeps a final name

ENV_FILE=''
DIR=''
DIR_KEY=''
LABEL='timer'
DB_KEY=''
HOST_KEY=''
PORT_KEY=''
USER_KEY=''
PASSWORD_KEY=''
SOCKET_KEY=''
DB_OVERRIDE=''
PG_DUMP='pg_dump'
PG_RESTORE='pg_restore'
KEEP=''
KEEP_MONTHLY='0'

fail() {
	echo "dedalo-db-backup: $*" >&2
	exit 1
}

while [ "$#" -gt 0 ]; do
	case "$1" in
	--env-file) ENV_FILE=${2:?--env-file needs a file}; shift 2 ;;
	--dir) DIR=${2:-}; shift 2 ;;
	--dir-key) DIR_KEY=${2:-}; shift 2 ;;
	--label) LABEL=${2:-}; shift 2 ;;
	--keep) KEEP=${2:-}; shift 2 ;;
	--keep-monthly) KEEP_MONTHLY=${2:-}; shift 2 ;;
	--db-key) DB_KEY=${2:-}; shift 2 ;;
	--host-key) HOST_KEY=${2:-}; shift 2 ;;
	--port-key) PORT_KEY=${2:-}; shift 2 ;;
	--user-key) USER_KEY=${2:-}; shift 2 ;;
	--password-key) PASSWORD_KEY=${2:-}; shift 2 ;;
	--socket-key) SOCKET_KEY=${2:-}; shift 2 ;;
	--db) DB_OVERRIDE=${2:-}; shift 2 ;;
	--pg-dump) PG_DUMP=${2:-}; shift 2 ;;
	--pg-restore) PG_RESTORE=${2:-}; shift 2 ;;
	*) fail "unknown argument '$1'" ;;
	esac
done

# THE ALIAS TABLE — the TS-native key and the PHP-catalog key the install wizard
# actually writes. It is the subset of PHP_KEY_ALIASES (src/config/env.ts) that a
# backup needs, in the same direction and with the same precedence: the TS-native
# name WINS, the PHP name is the fallback. Held equal to env.ts by
# test/unit/operator_commands_tripwire.test.ts, so the two cannot drift.
# ALIAS <ts-native> <php-catalog>
alias_of() {
	case "$1" in
	DB_NAME) echo DEDALO_DATABASE_CONN ;;
	DB_HOST) echo DEDALO_HOSTNAME_CONN ;;
	DB_PORT) echo DEDALO_DB_PORT_CONN ;;
	DB_USER) echo DEDALO_USERNAME_CONN ;;
	DB_PASSWORD) echo DEDALO_PASSWORD_CONN ;;
	DB_SOCKET) echo DEDALO_SOCKET_CONN ;;
	# Store 2's database name has a PHP spelling too, and readEnv honours it — so
	# this table covers every key the unit passes, not only the ones the wizard
	# writes. A .env carried over from the PHP engine resolves here exactly as it
	# does in the engine.
	DEDALO_RAG_DB_NAME) echo DEDALO_RAG_DB_DATABASE_CONN ;;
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

# The value of a key given as an argument; an argument left out is a key not asked for.
resolve_key() {
	[ -z "$1" ] || value_of "$1"
}

# DEDALO_BACKUP_DIR moves the dumps (src/core/area_maintenance/backup.ts
# getBackupDir: the key first, else <privateDir>/backups/db). The nightly job MUST
# follow it: the maintenance panel lists that directory, and the code updater's
# backupFreshness() scans it — a nightly dump written anywhere else is a backup the
# engine cannot see, which is the same as not having one.
if [ -n "$DIR_KEY" ]; then
	dir_value=$(value_of "$DIR_KEY") || exit 1
	[ -n "$dir_value" ] && DIR=$dir_value
fi

[ -n "$DIR" ] || fail "--dir is required"

case "$KEEP" in
'') ;;
*[!0-9]*) fail "--keep must be a whole number, got '$KEEP'" ;;
*) [ "$KEEP" -ge 1 ] || fail "--keep must be at least 1: the dump just made is always kept" ;;
esac
case "$KEEP_MONTHLY" in
'' | *[!0-9]*) fail "--keep-monthly must be a whole number, got '$KEEP_MONTHLY'" ;;
esac
# The label names the series the retention prunes: a glob character in it would
# widen the series past this job's own dumps.
case "$LABEL" in
'' | *[!A-Za-z0-9_-]*) fail "--label must be [A-Za-z0-9_-]+, got '$LABEL'" ;;
esac

DB=$DB_OVERRIDE
[ -n "$DB" ] || DB=$(resolve_key "$DB_KEY") || exit 1
# Store 2's database name legitimately has no value: DEDALO_RAG_DB_NAME unset means
# "the engine's default vector database". A backup may not invent a name — dumping
# a database nobody named is either a failure or, worse, a dump of the wrong one.
[ -n "$DB" ] || fail "no database name: neither --db nor the key '$DB_KEY' (nor its PHP alias) is set. Set it in ../private/.env, or drop this store's ExecStart line if the subsystem is not installed."

HOST=$(resolve_key "$HOST_KEY") || exit 1
PORT=$(resolve_key "$PORT_KEY") || exit 1
USER=$(resolve_key "$USER_KEY") || exit 1
SOCKET=$(resolve_key "$SOCKET_KEY") || exit 1
[ -n "$PORT" ] || PORT=5432
# A socket outranks host/port — the ONE transport rule the engine applies to every
# connection (src/config/pg_transport.ts): DB_SOCKET for the matrix (store 1,
# --socket-key DB_SOCKET, alias DEDALO_SOCKET_CONN), DEDALO_RAG_DB_SOCKET_CONN for
# the vector store (store 2). pg_dump takes a directory in -h exactly as libpq
# does; a value naming the socket FILE (`<dir>/.s.PGSQL.<port>`) is split into its
# directory and the port its name carries, as the engine does.
if [ -n "$SOCKET" ]; then
	case "${SOCKET##*/}" in
	.s.PGSQL.[0-9]*)
		PORT=${SOCKET##*/.s.PGSQL.}
		SOCKET=${SOCKET%/*}
		[ -n "$SOCKET" ] || SOCKET=/
		;;
	esac
	HOST=$SOCKET
fi

# The client must not be OLDER than the server (an older pg_dump refuses a newer
# server outright). DEDALO_PG_BIN_PATH is the key the engine's own resolvePgDump
# honours for exactly this; a bare binary name is resolved through it when set.
PG_BIN_PATH=$(value_of DEDALO_PG_BIN_PATH) || exit 1
resolve_bin() {
	bin=$1
	case "$bin" in
	/*) printf '%s' "$bin"; return ;;
	esac
	if [ -n "$PG_BIN_PATH" ]; then
		candidate="${PG_BIN_PATH%/}/$bin"
		if [ -x "$candidate" ]; then
			printf '%s' "$candidate"
			return
		fi
	fi
	printf '%s' "$bin"
}
PG_DUMP=$(resolve_bin "$PG_DUMP")
PG_RESTORE=$(resolve_bin "$PG_RESTORE")

command -v "$PG_DUMP" >/dev/null 2>&1 || fail "'$PG_DUMP' is not installed"
command -v "$PG_RESTORE" >/dev/null 2>&1 ||
	fail "'$PG_RESTORE' is not installed — it is what reads the dump back, and an unverified dump is not a backup"

mkdir -p "$DIR" || fail "cannot create the backup directory '$DIR'"
# The dump is a complete, unprotected copy of the catalogue (DEDALO_BACKUP_DIR's
# own documentation says so). 0700 on the directory is the least this can do about
# it; the file below is created 0600 by the umask this sets.
chmod 0700 "$DIR" 2>/dev/null || true
umask 077

# Remains of a run that nothing will ever promote: a `*.custom.backup.part` older
# than a day — this script's own, or the engine's (the maintenance widget's dump
# keeps running across a server restart, but the process that would have promoted
# it does not). Such a part may be a COMPLETE dump, so it is ADOPTED, never
# deleted, by the engine's rule (adoptOrphanedParts in
# src/core/area_maintenance/backup.ts): read back END TO END (the full read, not
# only --list: a 60% cut lists perfectly), and then
#   - PROVEN → it gets its final name (or, when that name is taken, it is kept
#     aside like a disproved one — the taken name is never overwritten);
#   - DISPROVED — pg_restore's own words say the BYTES are damaged (ARCHIVE_DAMAGE
#     below, the engine's list) → kept aside as `<final>.orphaned` (or the first
#     free `.orphaned.<n>`);
#   - UNDECIDED — anything else: a read killed from outside (the OOM killer), an
#     I/O error on the backup storage, a pg_restore older than the archive, words
#     nobody catalogued → LEFT IN PLACE for the next pass. ONLY THE BYTES
#     DISPROVE: a bad night on the host must never take a complete dump out of the
#     backup set for good (`.orphaned` is a name no door ever reads again). The
#     engine reads an uncatalogued failure a second time and calls it damage when
#     it repeats word for word; this script does not — it leaves the part for the
#     engine, which is the conservative half of the same rule.
# An EMPTY part is left exactly where it is: a custom-format pg_dump writes nothing
# until it holds every table lock, so a dump queued behind a lock for a day is a
# live 0-byte part — removing it would make that dump write into an unlinked file.
# Every move is NO-CLOBBER (`ln`, which refuses a taken name atomically, then the
# old name is dropped). What this script DELETES is two things only, both of its
# own series (`<stamp>.<db>.postgresql_<label>.custom.backup`, this database and
# label, exactly): the `.orphaned` files earlier runs kept aside whose bytes are
# damaged now (RCX-247, the header) and, after a verified dump, the series members beyond --keep N plus
# the monthlies (RCX-086). The directory also holds files that are not that
# series — the panel's dumps, an operator's copies, a frozen oracle snapshot — and
# no rule here reaches them; but a file an operator puts under the series' own
# name is a series member and is pruned with it.

# pg_restore's words for damaged BYTES — the engine's ARCHIVE_DAMAGE, in ERE
# (`unsupported version (<not 1>.<n>)`: garbage after the magic; a real archive's
# format major is always 1). Measured with pg_restore 18 on real archives.
ARCHIVE_DAMAGE='could not read from input file: end of file|unexpected end of file|did not find magic string|unsupported version \(([02-9]|[1-9][0-9]+)\.[0-9]+\)|could not find block ID|possibly corrupt|unrecognized data block type|found unexpected block ID|does not appear to be a valid archive|input file is too short|unrecognized file format|could not (un|de)compress data'

# Failures about THIS HOST, never the bytes — the engine's HOST_BOUND_FAILURE:
# the file could not be opened, a read error that is not end-of-file (EIO), or a
# pg_restore older than the archive (`unsupported version (1.<n>)`).
host_bound() {
	printf '%s\n' "$1" | grep -Eq 'could not open input file|unsupported version \(1\.[0-9]+\)' && return 0
	printf '%s\n' "$1" | grep 'could not read from input file' |
		grep -vq 'could not read from input file: end of file'
}

# One pg_restore read of a dump, classified: proven | damaged | undecided. Its words
# on a failure go to stderr. THE MESSAGE LOCALE IS C, as in the engine's
# pgRestoreEnvironment (RDA-1718): the two lists above are English, and a unit
# inherits the host's language, under which an NLS build matches neither.
read_verdict() {
	err=$(LC_ALL=C LANGUAGE='' "$PG_RESTORE" "$@" 2>&1 >/dev/null)
	status=$?
	if [ "$status" -eq 0 ]; then
		echo proven
		return
	fi
	printf '%s\n' "${err:-pg_restore exited $status and said nothing}" | head -n 5 >&2
	if [ "$status" -gt 128 ] || host_bound "$err"; then
		echo undecided # killed by a signal, or the host could not read
	elif printf '%s\n' "$err" | grep -Eq "$ARCHIVE_DAMAGE"; then
		echo damaged
	else
		echo undecided
	fi
}

# The TOC first (a fast fail), then the full read — the only one that sees a cut:
# --list parses the header and the table of contents, which sit near the front of a
# custom-format archive; the full read decompresses every data block to EOF.
archive_verdict() {
	toc=$(read_verdict --list "$1")
	if [ "$toc" != proven ]; then
		echo "$toc"
		return
	fi
	read_verdict --file=/dev/null "$1"
}

# THE NO-CLOBBER RENAME: `ln` fails when the target exists, atomically, and the
# old name is dropped only once the new one exists. A filesystem without hard
# links falls back to check-then-rename (the engine's renameNoClobber, same
# narrow race).
rename_no_clobber() {
	if ln "$1" "$2" 2>/dev/null; then
		rm -f "$1"
		return 0
	fi
	[ -e "$2" ] && return 1
	mv "$1" "$2"
}

# Kept aside under `<final>.orphaned`, or the first free `.orphaned.<n>`.
keep_aside() {
	aside="$2.orphaned"
	n=1
	until rename_no_clobber "$1" "$aside"; do
		[ "$n" -lt 100 ] || return 0
		aside="$2.orphaned.$n"
		n=$((n + 1))
	done
	sync
	echo "dedalo-db-backup: kept $aside — it is NOT a restore point" >&2
}

# A dump name's stamp: `<Y-m-d_His>`, exactly (the one shape the series knows).
is_stamp() {
	case "$1" in
	[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_[0-9][0-9][0-9][0-9][0-9][0-9]) return 0 ;;
	esac
	return 1
}

# The files earlier runs KEPT ASIDE from this series: exactly
# `<stamp>.<db>.postgresql_<label>.custom.backup.orphaned` or `….orphaned.<n>`,
# regular files only (a symlink is never followed into a delete), and only while
# their final name is free (the header: a taken name may mean a complete twin).
# $DB is quoted in the globs (a literal there) and LABEL is checked above.
kept_aside_of_series() {
	for file in "$DIR"/*."$DB".postgresql_"$LABEL".custom.backup.orphaned \
		"$DIR"/*."$DB".postgresql_"$LABEL".custom.backup.orphaned.*; do
		[ -f "$file" ] || continue
		[ -L "$file" ] && continue
		base=${file##*/}
		stamp=${base%%.*}
		is_stamp "$stamp" || continue
		stem="$stamp.$DB.postgresql_$LABEL.custom.backup.orphaned"
		case "$base" in
		"$stem") ;;
		"$stem".*)
			case "${base#"$stem".}" in '' | *[!0-9]*) continue ;; esac
			;;
		*) continue ;;
		esac
		[ -e "$DIR/${stem%.orphaned}" ] && continue
		printf '%s\n' "$base"
	done
}

# RCX-247 (the header): reclaimed BEFORE this run adopts anything, so what this run
# keeps aside below stays as evidence until the next run — and a failing run
# reclaims as surely as a succeeding one, because nothing has failed yet here.
# ONLY THE BYTES DISPROVE, here too: a file may have been kept aside by the ENGINE
# (adoptOrphanedParts) on a weaker verdict than this script's, so each one is read
# again and deleted only when its bytes are damaged NOW. A file that reads back end to
# end is a complete dump: it takes its free final name again (adopted). One that
# cannot be read here is left for the next pass (no verdict on its bytes).
kept_aside_of_series | while IFS= read -r base; do
	stem=${base%.orphaned*}
	case "$(archive_verdict "$DIR/$base")" in
	damaged)
		echo "dedalo-db-backup: reclaiming $base — its bytes are damaged, never a restore point (RCX-247)"
		rm -f -- "$DIR/$base"
		;;
	proven)
		if rename_no_clobber "$DIR/$base" "$DIR/$stem"; then
			sync
			echo "dedalo-db-backup: adopted $stem — kept aside earlier, but it reads back end to end"
		fi
		;;
	*) echo "dedalo-db-backup: left $base in place — it could not be read back here (not a verdict on its bytes)" >&2 ;;
	esac
done

find "$DIR" -maxdepth 1 -name '*.custom.backup.part' -mtime +1 2>/dev/null |
	while IFS= read -r orphan; do
		orphan_final=${orphan%.part}
		# Empty: maybe a live dump still waiting on its locks — never touched.
		[ -s "$orphan" ] || continue
		verdict=$(archive_verdict "$orphan")
		case "$verdict" in
		proven)
			if rename_no_clobber "$orphan" "$orphan_final"; then
				sync
				echo "dedalo-db-backup: adopted the orphaned dump $orphan_final (read back end to end)"
			else
				keep_aside "$orphan" "$orphan_final"
			fi
			;;
		damaged) keep_aside "$orphan" "$orphan_final" ;;
		*) echo "dedalo-db-backup: left $orphan in place — it could not be read back here (not a verdict on its bytes); the next pass reads it again" >&2 ;;
		esac
	done

STAMP=$(date '+%Y-%m-%d_%H%M%S')
# The naming the maintenance widget uses (src/core/area_maintenance/backup.ts):
# <Y-m-d_His>.<db>.postgresql_<label>.custom.backup — so the panel's list and the
# nightly job's output are one series, sorted by name as they are by time.
FINAL="$DIR/$STAMP.$DB.postgresql_$LABEL.custom.backup"
PART="$FINAL.part"

echo "dedalo-db-backup: dumping '$DB' from '${HOST:-<local socket>}:$PORT' as '${USER:-<current user>}' -> $FINAL"

# PGPASSWORD is EXPORTED, never passed as an argument: a command line is world
# readable in /proc on Linux, so a password on the argv of a nightly job is a
# password disclosed to every local account, every night.
PGPASSWORD=$(resolve_key "$PASSWORD_KEY") || exit 1
export PGPASSWORD

# The TLS mode is the ENGINE'S (RDA-872): DB_SSLMODE for every PostgreSQL connection,
# the vector store's own key before it, and the engine's default when neither is
# set. Left to libpq, a DB_SSLMODE=verify-full install would dump over `prefer`:
# unverified, and in clear text when the server offers no TLS.
PGSSLMODE=''
case "$DB_KEY" in
DEDALO_RAG_*) PGSSLMODE=$(value_of DEDALO_RAG_DB_SSLMODE) || exit 1 ;;
esac
[ -n "$PGSSLMODE" ] || PGSSLMODE=$(value_of DB_SSLMODE) || exit 1
[ -n "$PGSSLMODE" ] || PGSSLMODE=disable
export PGSSLMODE
# With verify-ca/verify-full libpq needs the authority's certificate, which the manual lets
# an operator name in the settings file (PGSSLROOTCERT) — and a client certificate, a
# revocation list. They are libpq's own names, not the engine's keys, so pg_dump gets them
# from here: nothing else puts a line of that file into its environment.
for tls_key in PGSSLROOTCERT PGSSLCERT PGSSLKEY PGSSLCRL; do
	tls_value=$(value_of "$tls_key") || exit 1
	[ -z "$tls_value" ] || export "$tls_key=$tls_value"
done

set -- --format=custom --blobs --file="$PART"
[ -n "$HOST" ] && set -- "$@" --host="$HOST"
[ -n "$PORT" ] && set -- "$@" --port="$PORT"
[ -n "$USER" ] && set -- "$@" --username="$USER"

# A stop WHILE pg_dump writes (systemd's SIGTERM to the whole unit, a Ctrl-C) leaves
# a part that is incomplete by construction: removed here, by the run that made it
# (RCX-247 — before this, only a later run's adoption pass ever looked at it). The
# shell runs the trap once the foreground pg_dump has ended, so nothing is still
# writing into the name it removes. Only for the dump itself: once pg_dump has
# exited 0 the part may be COMPLETE, and a stop during the read-back leaves it for
# the adoption rule (a full read decides), never for a guess.
trap 'rm -f "$PART"; echo "dedalo-db-backup: stopped while dumping — the partial dump was removed" >&2; exit 1' INT TERM HUP
# NOT `if ! "$PG_DUMP" …`: inside such a branch `$?` is the status of the `!`
# itself (always 1), so the message would report a number pg_dump never returned.
"$PG_DUMP" "$@" "$DB"
code=$?
trap - INT TERM HUP
if [ "$code" -ne 0 ]; then
	rm -f "$PART"
	fail "pg_dump exited $code — no artifact was left behind (a half dump under a backup's name is worse than no backup)"
fi

if [ ! -s "$PART" ]; then
	rm -f "$PART"
	fail "pg_dump exited 0 but produced an empty file"
fi

# READ IT BACK, judged by the rule the leftovers are judged by: ONLY THE BYTES
# DISPROVE. pg_dump exited 0, so a read this host could not finish leaves what may be
# the night's complete dump (RDA-1719).
case "$(archive_verdict "$PART")" in
proven) ;;
damaged)
	rm -f "$PART"
	fail "the dump could not be read back end to end (truncated or corrupt) — the artifact is NOT a restore point and was deleted"
	;;
*) fail "pg_restore could not read the dump back on this host (it was killed, or the disk or the binary failed: see above). That says nothing about its bytes, so it was kept as $PART. It is not a restore point yet: a run more than a day from now reads it again and puts it in the series if it is complete. Until then it takes its disk space" ;;
esac

mv "$PART" "$FINAL" || {
	rm -f "$PART"
	fail "could not put the verified dump under its final name '$FINAL'"
}
# DURABLE: a rename is only on disk once its directory entry is. Without this a
# power loss right after the success line below can revert the rename, leaving
# only the .part behind. (`sync` with no operand is POSIX; it flushes everything.)
sync

SIZE=$(wc -c < "$FINAL" | tr -d ' ')
echo "dedalo-db-backup: verified $FINAL ($SIZE bytes)"

# RETENTION (see the header). Only after a verified dump is under its final name.
if [ -z "$KEEP" ]; then
	echo "dedalo-db-backup: NO --keep — nothing was pruned and this series grows by one full dump per run until the disk is full. Add --keep <n> [--keep-monthly <m>] to the job (re-render the units)." >&2
	exit 3
fi

# The series, newest first: exactly `<Y-m-d_His>.<db>.postgresql_<label>.custom.backup`.
# `case` on the stamp, so `*` in the glob cannot widen it; $DB is quoted in the glob
# (a literal there), and LABEL is checked above.
series() {
	for file in "$DIR"/*."$DB".postgresql_"$LABEL".custom.backup; do
		[ -f "$file" ] || continue
		[ -L "$file" ] && continue
		base=${file##*/}
		stamp=${base%%.*}
		is_stamp "$stamp" || continue
		[ "$base" = "$stamp.$DB.postgresql_$LABEL.custom.backup" ] || continue
		printf '%s\n' "$base"
	done | LC_ALL=C sort -r
}

# RCY-361: the series split at THIS run's clock. A name's first 17 bytes are its
# stamp, and stamps compare as strings (fixed width, most significant first;
# LC_ALL=C so a locale's collation cannot reorder them). The dump just made is
# stamped STAMP, so it is always on the counted side.
series_until_now() { series | LC_ALL=C awk -v now="$STAMP" 'substr($0, 1, 17) <= now'; }
series_after_now() { series | LC_ALL=C awk -v now="$STAMP" 'substr($0, 1, 17) > now'; }

future=$(series_after_now)
if [ -n "$future" ]; then
	{
		echo "dedalo-db-backup: WARNING — dumps of this series are stamped LATER than this run's clock ($STAMP):"
		printf '%s\n' "$future" | sed 's/^/  /'
		echo "  They were written while this host's clock ran ahead (or were put here by hand). They are NOT counted toward --keep/--keep-monthly and NOT removed: counted, they would take every slot and each run would delete the previous genuine dump. The maintenance panel may also show one of them as the newest backup. Check the clock (timedatectl), then move or rename them once checked; when the real time passes their stamps they rejoin the series by themselves."
	} >&2
fi

kept=0
months=0
last_month=''
series_until_now | while IFS= read -r base; do
	month=$(printf '%s' "$base" | cut -c1-7)
	# `months` = this month's place in the series (0 = the newest month present).
	newest_of_month=false
	if [ "$month" != "$last_month" ]; then
		[ -n "$last_month" ] && months=$((months + 1))
		last_month=$month
		newest_of_month=true
	fi
	keep_it=false
	[ "$kept" -lt "$KEEP" ] && keep_it=true
	# The newest dump of one of the last KEEP_MONTHLY months: a monthly.
	[ "$newest_of_month" = true ] && [ "$months" -lt "$KEEP_MONTHLY" ] && keep_it=true
	kept=$((kept + 1))
	if [ "$keep_it" = false ]; then
		[ "$DIR/$base" = "$FINAL" ] && continue
		echo "dedalo-db-backup: retention: removing $base (keeping the $KEEP newest + $KEEP_MONTHLY monthlies)"
		rm -f -- "$DIR/$base"
	fi
done

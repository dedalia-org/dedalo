#!/bin/sh
# Dédalo v7 — THE INSTALLER'S BOOTSTRAP (terminal installer phase 4, 2026-10-12).
#
#   sh install.sh [--release <file|https-url> --release-sha256 <sha256>]
#                 [--offline-bun <bun zip> [<SHASUMS256.txt>]] [--mirror <https base url>]
#                 [--] [installer arguments…]
#
# Operator guides: docs/install/installer_reference.md (every route and flag),
# docs/install/quickstart.md, docs/install/production.md, docs/install/docker.md.
#
# WHAT IT DOES, AND ONLY THIS. Every install — production, docker, trial,
# developer — is the ONE TypeScript installer (scripts/install.ts): its
# questions, its plan, its steps, its resume. This file only gets it running:
#
#   1. a Linux host (glibc) on x86_64 or aarch64 — every route; or macOS (Apple
#      silicon or Intel) — the docker and trial routes, through Docker Desktop
#      (the production route is Linux-only: the installer's System check says
#      so). Anything else is refused. `--route production` on a Linux system
#      the production route does not support is refused HERE, before anything
#      is downloaded or installed, with the installer's own sentence (campaign
#      3 C3-24; the TypeScript System check stays the authority — the table
#      below is its twin, held equal by the gate);
#   2. THE RELEASE: the checkout this file sits in (proven to be a Dédalo tree),
#      or --release: an archive (.zip as the code server cuts it, or .tar.gz)
#      HASHED BEFORE ANYTHING READS IT and refused unless it equals
#      --release-sha256 — there is no "confirm on the terminal" instead: a yes
#      is not integrity. That sha256 is the one the release was PUBLISHED with
#      (taken from its publication, never from the archive); a --release or a
#      --release-sha256 given EMPTY (a pasted "$URL" / "$SHA" left unset) is
#      refused, never read as "no release" (RCX-078). Its member names are checked (relative, no `..`), then
#      it is extracted into a private stage of this run's own (another run of the
#      same release keeps its tree: RDA-1722). Release FIRST: the Bun pin and the
#      hash table below come from the verified release, never from elsewhere;
#   3. BUN AT THE RELEASE'S PIN (.bun-version): the zip of this host's asset is
#      checked against the hash table COMMITTED in the release (.bun-sha256,
#      derived from Bun's signed SHASUMS256.txt.asc — a mirror cannot substitute
#      bytes; on macOS its twin .bun-sha256-darwin, the same signed payload's
#      darwin rows); Bun's own SHASUMS256.txt, when fetched or given, must AGREE or
#      both are refused. The verified zip is CACHED and re-hashed against the
#      table on every reuse (a cached binary is never trusted by its --version);
#      the binary is unpacked from it afresh each run. Production's host steps
#      install the instance runtime from this same verified zip;
#   4. the installer's own dependencies (a release carries no node_modules):
#      `bun install --frozen-lockfile --production --ignore-scripts`, EVERY run —
#      an existing node_modules is never trusted for existing (P3-12): one an
#      interrupted install left half-filled is completed, a whole one is left as
#      it is (Bun judges completeness against the lockfile, transitive packages
#      included; a developer's devDependencies are not pruned). Run as root in a checkout that is NOT root's (an
#      operator's clone), they are installed BY THAT CHECKOUT'S OWNER (runuser,
#      a root-owned copy of the verified Bun it can run, in a new session with
#      no descriptor of root's terminal — RCX-088 — and NONE of root's
#      environment: `env -i` with an allowlist, OWNER_ENV_NAMES — P2-5): root
#      never writes in
#      a user's tree (campaign 3 C3-24 — a root-owned node_modules the user
#      could not `git clean`, and a 400 MB /root/.bun). Root installing into its
#      own tree (a staged --release) keeps Bun's package cache under the cache
#      root below, never in /root/.bun. With FAPOLICYD running (RHEL), first
#      ONE named rule file, /etc/fapolicyd/rules.d/40-dedalo-installer.rules,
#      lets the bootstrap's Bun run and open the release, the cache and the
#      owner's package cache — by directory, never trust-database entries
#      (campaign C6: 35 318 entries overflowed it). Its name sorts BEFORE
#      fapolicyd's 41-shared-obj, whose deny of every untrusted shared
#      library no later rule can undo (campaign C7: the one package with a
#      native library, EPERM); a dependency failure there
#      is named as fapolicyd, not as the network. The file is for this run
#      only: the bootstrap removes it when the installer ends, however it
#      ends (campaign C8: it stayed behind, unannounced). Another account than root
#      is refused and told to run as root (no rule for a Bun under a cache
#      an unprivileged account writes);
#   5. `exec bun scripts/install.ts <your arguments>` — stdin and the terminal
#      are the installer's; your arguments reach it unchanged (holding the
#      fapolicyd rule file of step 4 the installer is a child instead, so
#      the shell can remove the file afterwards; same stdin, terminal, status). Bun starts with
#      --no-env-file (no stray .env), --no-install and the release's own
#      bunfig (never one from the directory you run this in).
#
# THE CACHE: as root /var/lib/dedalo-install (the host's install state root,
# 0755; bun/<pin>/ and release/<sha256>/ under it 0700); otherwise
# ${XDG_CACHE_HOME:-~/.cache}/dedalo-install (0700). Production needs root:
# `sudo sh install.sh …` (the installer itself says so when it is not).
# `install.sh` is a copy you downloaded, never the one inside the instance folder.
#
# Library mode (the gates): `set -- --lib; . ./install.sh` defines the
# functions and runs nothing. POSIX sh: no bash-isms, no `local`. Functions
# return or die (exit 3); every `$(…)` that can die ends `|| exit 3`.
# Gates: test/unit/install_bootstrap_sh.test.ts (owner: the gates package).
#
# Exit codes: 3 refused here; otherwise the installer's own.

set -eu

# ── constants (the host agent's twins: publication/host_agent/deploy/install.sh) ──
BUN_ASSETS='bun-linux-aarch64 bun-linux-x64-baseline bun-linux-x64 bun-darwin-aarch64 bun-darwin-x64-baseline bun-darwin-x64'
BUN_RELEASE_BASE=https://github.com/oven-sh/bun/releases/download
PIN_RE='^[0-9]+\.[0-9]+\.[0-9]+$'
TABLE_PIN_RE='^# bun-v[0-9]+\.[0-9]+\.[0-9]+$'
TABLE_SIGNED_BY_RE='^# signed-by: [0-9A-F]{40}$'
SHA256_RE='^[0-9a-f]{64}$'
ROOT_CACHE=/var/lib/dedalo-install
# Every download is bounded in TIME as well as size (RDA-1560): a mirror or a proxy that accepts and
# then stalls ends the run with a sentence, never holds it silently. FETCH_CONNECT_S bounds TCP + TLS,
# each fetch has its own total — the host agent's values (Bun's zip: ~40 MB at ~200 kbit/s), and four
# times its zip's for a whole release. The pinned sha256 gates whatever arrives.
FETCH_CONNECT_S=30
BUN_ZIP_MAX_S=1800
BUN_SUMS_MAX_S=60
RELEASE_MAX_S=7200
# The files that make a directory a Dédalo tree this bootstrap can start.
TREE_FILES='scripts/install.ts .bun-version .bun-sha256 package.json bun.lock'
# The production route's systems (<ID>:<VERSION_ID or its major>) and their words — the
# twins of src/core/install/host/os_support.ts OS_ROWS / supportedOsList (gate-held equal).
SUPPORTED_PRODUCTION='ubuntu:26.04 debian:13 rhel:10 rocky:10 almalinux:10'
SUPPORTED_PRODUCTION_WORDS='Ubuntu 26.04 LTS, Debian 13 (trixie), RHEL / Rocky Linux / AlmaLinux 10'
# fapolicyd's rule fragments and Dédalo's file name in it — the twins of
# publication/host_agent/src/provision/fapolicyd_rules.ts (gate-held equal).
FAPOLICYD_RULES_DIR=/etc/fapolicyd/rules.d
FAPOLICYD_RULES_PREFIX=40-dedalo-
# Set by fapolicyd_gate once this run holds the bootstrap's rule file (fapolicyd_withdraw removes it).
FAPOLICYD_HELD=
# The rule file is SHARED by every bootstrap run on the host (one name) — but its TEXT is each run's
# own (its tree, its cache, its checkout owner's package cache): each run that relies on it holds a
# SHARED flock on this file (descriptor 7, inherited by the installer it starts) for its whole life,
# and a run withdraws the rule file only when it can turn that into an EXCLUSIVE lock without
# waiting — no other run holds it. Review 5efca2cddb..1f2927897d #2: a second run that merely found
# the file removed it as it ended, under the first run's feet. Pubhost review2 #4: a second run with
# OTHER directories rewrote it under the first run's Bun — so the file is compared and written by one
# run at a time (descriptor 8 on "$FAPOLICYD_HOLD_LOCK.write", held only around that), and a text that
# differs from this run's is replaced only when no other run holds it; otherwise this run is refused
# (fapolicyd_gate says why refusing, not waiting).
FAPOLICYD_HOLD_LOCK=/run/dedalo-installer-fapolicyd.lock
# fapolicyd's restart, which a run makes while it holds descriptor 8 (review5 #2), is bounded: 300 s
# is above systemd's default stop + start timeouts (90 s each) and a restart behind a queued job,
# so a restart systemd still runs is not cut short — past it the run stops and says so. Run under
# `timeout --foreground` (review6 #5): plain `timeout` puts systemctl in a process group of its own,
# where the terminal's Ctrl-C never reaches it, and the run sat out the whole limit.
FAPOLICYD_RESTART_LIMIT=300
# A run waits for descriptor 8 at most this long FOR EACH run that holds it in turn (the clock
# restarts when the holder changes: fapolicyd_take_wlock), and says it waits. One holder keeps it
# at most two restarts — its gate's, and, when that one fails, its withdrawal's under the same
# hold (review6 #4) — plus the seconds its compare-and-write takes. Derived, so the two cannot drift
# (gate: the shipped values in install_bootstrap_fapolicyd.test.ts).
FAPOLICYD_LOCK_WAIT=$((2 * FAPOLICYD_RESTART_LIMIT + 30))
# Set while this run holds descriptor 8 (fapolicyd_take_wlock): a withdrawal that runs then — the
# gate died under it — withdraws under that SAME hold, never re-opening the descriptor (which
# would drop the lock and let a queued run in between: review6 #4).
FAPOLICYD_WLOCK_HELD=
# This run's turns on descriptor 8 (its holder mark is <pid>.<turn>).
FAPOLICYD_WLOCK_TURN=0
# This run's own temporary file while it writes the rule file (never another run's).
FAPOLICYD_TMP=

die() {
	printf 'install.sh: %s\n' "$*" >&2
	exit 3
}

say() {
	printf '%s\n' "$*" >&2
}

# ── the host ──────────────────────────────────────────────────────────────────

# refuse_kernel <uname -s>: Linux (every route) or Darwin (docker and trial through
# Docker Desktop — the production route's own System check refuses a Mac).
refuse_kernel() {
	case "$1" in
		Linux | Darwin) ;;
		*) die "this installer runs on Linux, or on macOS for the trial and Docker routes (this is $1) — see docs/install/quickstart.md" ;;
	esac
}

# refuse_musl <uname -s>: Bun ships no musl build this pin table names (Linux only).
refuse_musl() {
	[ "$1" = Linux ] || return 0
	for _musl in /lib/ld-musl-*; do
		[ -e "$_musl" ] && die "musl libc ($_musl): no supported Bun build — use a glibc distribution"
	done
	return 0
}

# pick_asset <uname -m> <cpuinfo file>: the Bun asset of this CPU.
pick_asset() {
	case "$1" in
		x86_64)
			if grep -qw avx2 "$2" 2>/dev/null; then echo bun-linux-x64; else echo bun-linux-x64-baseline; fi
			;;
		aarch64 | arm64) echo bun-linux-aarch64 ;;
		*) die "no Bun build for CPU '$1'" ;;
	esac
}

# pick_darwin_asset <uname -m> <avx2: yes|no>: the macOS Bun asset of this CPU.
pick_darwin_asset() {
	case "$1" in
		arm64 | aarch64) echo bun-darwin-aarch64 ;;
		x86_64)
			if [ "$2" = yes ]; then echo bun-darwin-x64; else echo bun-darwin-x64-baseline; fi
			;;
		*) die "no Bun build for CPU '$1'" ;;
	esac
}

# darwin_avx2: yes when this Intel Mac's CPU has AVX2 (sysctl), else no.
darwin_avx2() {
	case " $(sysctl -n machdep.cpu.leaf7_features 2>/dev/null || true) " in
		*" AVX2 "*) echo yes ;;
		*) echo no ;;
	esac
}

# host_asset <uname -s> <uname -m>: the Bun asset of this host.
host_asset() {
	if [ "$1" = Darwin ]; then
		pick_darwin_asset "$2" "$(darwin_avx2)"
	else
		pick_asset "$2" /proc/cpuinfo
	fi
}

# hash_table <tree> <uname -s>: the committed table that vouches for this host's asset.
hash_table() {
	if [ "$2" = Darwin ]; then
		[ -f "$1/.bun-sha256-darwin" ] || die "$1 is not a Dédalo release for macOS (no .bun-sha256-darwin)"
		echo "$1/.bun-sha256-darwin"
	else
		echo "$1/.bun-sha256"
	fi
}

# $SHA256 <file> prints '<hex>  <file>'. Resolved once: sha256sum, else shasum -a 256.
resolve_sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		SHA256=sha256sum
	elif command -v shasum >/dev/null 2>&1; then
		SHA256='shasum -a 256'
	else
		die 'no sha256sum (coreutils) on this host'
	fi
}

# require_tool <command> <why>: the tool is on PATH, or die naming the package to install.
# The bootstrap runs BEFORE host_packages, so what it needs the host must already have.
require_tool() {
	command -v "$1" >/dev/null 2>&1 \
		|| die "$1 is not installed and is needed $2 — install it first (Debian/Ubuntu: apt-get install $1; RHEL family: dnf install $1)"
}

sha_of() {
	# shellcheck disable=SC2086 # $SHA256 is a command with its arguments
	$SHA256 "$1" | cut -d' ' -f1
}

# cache_root <uid>: where verified downloads are kept.
cache_root() {
	if [ "$1" = 0 ]; then
		echo "$ROOT_CACHE"
	else
		echo "${XDG_CACHE_HOME:-${HOME:?HOME is not set}/.cache}/dedalo-install"
	fi
}

# prepare_cache <dir> <uid>: the cache root. As root it is the host's install state
# root, 0755 (the installer serves the Let's Encrypt challenge from a directory
# under it — its own subdirectories are 0700); otherwise the user's own, 0700.
prepare_cache() {
	[ ! -L "$1" ] || die "$1 is a symbolic link: refused"
	if [ "$2" != 0 ]; then
		private_dir "$1"
		return 0
	fi
	mkdir -p "$1" || die "cannot create $1"
	chmod 0755 "$1" || die "cannot set the mode of $1"
}

# private_dir <dir>: create it (and parents) and make it 0700.
private_dir() {
	mkdir -p "$1" || die "cannot create $1"
	chmod 0700 "$1" || die "cannot make $1 private"
}

# ── what ONE run owns in the shared cache (RDA-1722) ──
# Several runs share the cache: two instances of one release, a --plan beside an install. What a run
# USES while it lives — the release's tree, the unpacked Bun — is therefore its own directory, never
# a fixed path a second run would empty under it. It is named <kind>.<pid>.<rest>: the pid is this
# shell's, and the installer's for its whole life (start_installer execs, or waits for it).

# own_dir <parent> <kind>: a new private directory of this run's (its path).
own_dir() {
	mktemp -d "$1/$2.$$.XXXXXX" || die "cannot create a directory in $1"
}

# own_part <file>: this run's temporary name beside <file> — written whole, then renamed over it, so
# no run ever reads (or trusts: obtain_bun_zip) a file another one is still writing or left half-way.
own_part() {
	echo "${1%/*}/part.$$.${1##*/}"
}

# sweep_ended_runs <dir>: removes what runs that ENDED left in <dir>. Kept: a name no run gave, a run
# whose process is alive, and a tree a Docker or trial install was made from — its compose files and
# its record live in it.
sweep_ended_runs() {
	for _left in "$1"/run.* "$1"/unpack.* "$1"/part.*; do
		_pid=${_left##*/}
		_pid=${_pid#*.}
		_pid=${_pid%%.*}
		case "$_pid" in '' | *[!0-9]*) continue ;; esac
		if kill -0 "$_pid" 2>/dev/null; then continue; fi
		if [ -e "$_left/.dedalo-install" ] || [ -e "$_left/.dedalo.env" ]; then continue; fi
		rm -rf "$_left" || say "install.sh: could not remove $_left, left by a run that ended"
	done
}

# fetch <https url> <file> <max bytes> <max seconds>: THE one download door — https only, redirects
# included; bounded in size and time. <file> appears only once the whole transfer succeeded.
fetch() {
	case "$1" in https://*) ;; *) die "refusing a non-https download: $1" ;; esac
	require_tool curl "to download $1"
	_part=$(own_part "$2")
	_rc=0
	curl -fsSL --proto =https --proto-redir =https --tlsv1.2 --max-filesize "$3" \
		--connect-timeout "$FETCH_CONNECT_S" --max-time "$4" -o "$_part" "$1" || _rc=$?
	if [ "$_rc" -eq 0 ]; then
		mv -f "$_part" "$2" || die "cannot write $2"
		return 0
	fi
	rm -f "$_part"
	[ "$_rc" -ne 28 ] \
		|| die "download failed: $1 timed out (no connection within ${FETCH_CONNECT_S} s, or not complete within $4 s) — run it again, or bring the file yourself: --release <file>, --offline-bun <bun zip>, or --mirror <https base url> for Bun"
	die "download failed: $1 (curl exit $_rc)"
}

# ── the release ───────────────────────────────────────────────────────────────

# check_tree <dir>: a Dédalo tree this bootstrap can start, or die.
check_tree() {
	for _file in $TREE_FILES; do
		[ -f "$1/$_file" ] || die "$1 is not a Dédalo release (no $_file)"
	done
}

# member_names_ok <names file>: every archive member relative, no '.'/'..' segment.
member_names_ok() {
	! grep -Eq '^/|(^|/)\.\.?(/|$)' "$1"
}

# archive_kind <name>: zip | tgz, or die.
archive_kind() {
	case "$1" in
		*.zip) echo zip ;;
		*.tar.gz | *.tgz) echo tgz ;;
		*) die "--release must be a .zip or a .tar.gz archive: $1" ;;
	esac
}

# list_members <kind> <archive> <names file>
list_members() {
	if [ "$1" = zip ]; then
		unzip -Z1 "$2" >"$3" || die 'cannot list the release archive'
	else
		tar -tzf "$2" >"$3" || die 'cannot list the release archive'
	fi
}

# extract_members <kind> <archive> <dir>
extract_members() {
	if [ "$1" = zip ]; then
		unzip -q -o "$2" -d "$3" || die 'cannot extract the release archive'
	else
		tar -xzf "$2" -C "$3" --no-same-owner || die 'cannot extract the release archive'
	fi
}

# tree_root <extracted dir>: the tree itself, or its ONE top-level directory (dedalo_code/).
tree_root() {
	if [ -f "$1/scripts/install.ts" ]; then
		echo "$1"
		return 0
	fi
	_found=''
	for _child in "$1"/*; do
		if [ -f "$_child/scripts/install.ts" ]; then
			[ -z "$_found" ] || die 'the release archive holds more than one tree'
			_found=$_child
		fi
	done
	[ -n "$_found" ] || die 'the release archive holds no Dédalo tree (no scripts/install.ts)'
	echo "$_found"
}

# stage_release <file|https-url> <sha256> <cache>: the verified, extracted tree's path — this run's
# own (own_dir): another run of the same release keeps the tree its installer reads (RDA-1722).
stage_release() {
	[ -n "$2" ] \
		|| die '--release needs --release-sha256 <the sha256 the release was published with> (64 hex digits)'
	printf '%s\n' "$2" | grep -Eq "$SHA256_RE" \
		|| die "--release-sha256 takes the 64 hex digits of the release's sha256, not '$2' — the first field of <archive>.sha256 (curl -fsSL <archive url>.sha256 | cut -c1-64)"
	_kind=$(archive_kind "$1") || exit 3
	# The stage is writable by root alone, whatever the umask: the --refresh-units verb
	# (refresh_units_verb.ts) refuses a stage dir a group or other could write.
	private_dir "$3/release"
	_stage=$3/release/$2
	private_dir "$_stage"
	private_dir "$_stage/tree"
	sweep_ended_runs "$_stage"
	sweep_ended_runs "$_stage/tree"
	_work=$(own_dir "$_stage" unpack) || exit 3
	_archive=$_work/release.$_kind
	case "$1" in
		https://*) fetch "$1" "$_archive" 2000000000 "$RELEASE_MAX_S" ;;
		*) cp "$1" "$_archive" || die "cannot read $1" ;;
	esac
	_got=$(sha_of "$_archive") || exit 3
	[ "$_got" = "$2" ] || {
		rm -rf "$_work"
		die "the release archive has sha256 $_got, not $2: refused (nothing was extracted)"
	}
	list_members "$_kind" "$_archive" "$_work/members"
	member_names_ok "$_work/members" || die 'the release archive names a member outside itself: refused'
	private_dir "$_work/tree"
	extract_members "$_kind" "$_archive" "$_work/tree"
	# Neither the archive's modes nor the umask leave a member a group or other can write, or one
	# they cannot read: a stack bind-mounts deploy/ scripts its containers run as another account,
	# and tar applies a 077 umask to them (RDF-1). The cache above stays the invoker's own.
	chmod -R u+rwX,go+rX,go-w "$_work/tree" || die "cannot set the modes of $_work/tree"
	_unpacked=$(tree_root "$_work/tree") || exit 3
	# This run's own tree, <sha256>/tree/<one dir>: the shape every release's stage judge accepts
	# (refresh_units_verb.ts isStageShape) — an older release may be staged by this file.
	_own=$_stage/tree/run.${_work##*/unpack.}
	mv "$_unpacked" "$_own" || die "cannot create $_own"
	rm -rf "$_work"
	echo "$_own"
}

# read_pin <tree>: the one x.y.z line of .bun-version.
read_pin() {
	[ "$(wc -l <"$1/.bun-version" | tr -d ' ')" -le 1 ] || die '.bun-version holds more than one line'
	_pin=$(tr -d '\r\n' <"$1/.bun-version")
	printf '%s\n' "$_pin" | grep -Eq "$PIN_RE" || die ".bun-version '$_pin' is not <major>.<minor>.<patch>"
	echo "$_pin"
}

# ── Bun ───────────────────────────────────────────────────────────────────────

# verify_bun_zip <zip> <sums|-> <asset> <pin> <table>: the committed table, then the
# cross-check. Dies on any disagreement (the zip is removed: it is not the release).
verify_bun_zip() {
	_zip=$1 _sums=$2 _asset=$3 _pin=$4 _table=$5
	case " $BUN_ASSETS " in
		*" $_asset "*) ;;
		*) die "'$_asset' is not a Bun asset ($BUN_ASSETS)" ;;
	esac
	printf '%s\n' "$_pin" | grep -Eq "$PIN_RE" || die "pin '$_pin' is not <major>.<minor>.<patch>"
	[ -f "$_table" ] || die "no hash table $_table"
	sed -n 1p "$_table" | grep -Eq "$TABLE_PIN_RE" || die ".bun-sha256 line 1 is not '# bun-v<pin>'"
	[ "$(sed -n 1p "$_table")" = "# bun-v$_pin" ] \
		|| die ".bun-sha256 line 1 is not '# bun-v$_pin' (table and .bun-version disagree)"
	sed -n 2p "$_table" | grep -Eq "$TABLE_SIGNED_BY_RE" || die ".bun-sha256 line 2 is not '# signed-by: <fingerprint>'"
	_n=$(grep -Ec "^[0-9a-f]{64}  $_asset\\.zip\$" "$_table") || true
	[ "$_n" = 1 ] || die ".bun-sha256 names $_asset.zip $_n times (exactly once required)"
	_want=$(grep -E "^[0-9a-f]{64}  $_asset\\.zip\$" "$_table" | cut -d' ' -f1)
	[ -f "$_zip" ] || die "no archive $_zip"
	_got=$(sha_of "$_zip") || exit 3
	[ "$_got" = "$_want" ] || {
		rm -f "$_zip"
		die "$_asset.zip has sha256 $_got, .bun-sha256 says $_want: not the pinned release (removed)"
	}
	[ "$_sums" = - ] && return 0
	[ -f "$_sums" ] || die "no SHASUMS file $_sums"
	_n=$(grep -c "  $_asset\\.zip\$" "$_sums") || true
	[ "$_n" = 1 ] || die "SHASUMS256.txt names $_asset.zip $_n times (exactly once required)"
	_line=$(grep "  $_asset\\.zip\$" "$_sums" | tr -d '\r')
	[ "$_line" = "$_want  $_asset.zip" ] || {
		rm -f "$_zip"
		die "SHASUMS256.txt disagrees with .bun-sha256 for $_asset.zip: refusing both"
	}
}

# obtain_bun_zip <dir> <asset> <pin>: the zip into <dir> (offline copy, the cache, or a
# download with Bun's SHASUMS256.txt beside it). Prints the sums file, or '-'.
obtain_bun_zip() {
	_zip=$1/$2.zip
	if [ -n "$OFFLINE_BUN" ]; then
		_part=$(own_part "$_zip")
		if ! cp "$OFFLINE_BUN" "$_part" || ! mv -f "$_part" "$_zip"; then
			die "cannot copy $OFFLINE_BUN"
		fi
		[ -n "$OFFLINE_SUMS" ] || { echo -; return 0; }
		cp "$OFFLINE_SUMS" "$1/SHASUMS256.txt" || die "cannot copy $OFFLINE_SUMS"
		echo "$1/SHASUMS256.txt"
		return 0
	fi
	if [ -s "$_zip" ]; then
		echo -
		return 0
	fi
	_base=${MIRROR:-$BUN_RELEASE_BASE}
	fetch "$_base/bun-v$3/$2.zip" "$_zip" 200000000 "$BUN_ZIP_MAX_S"
	fetch "$_base/bun-v$3/SHASUMS256.txt" "$1/SHASUMS256.txt" 1000000 "$BUN_SUMS_MAX_S"
	echo "$1/SHASUMS256.txt"
}

# unpack_bun <zip> <asset> <dir> <pin>: the binary, unpacked afresh, answering the pin.
unpack_bun() {
	rm -rf "$3"
	private_dir "$3"
	unzip -q -o -j "$1" "$2/bun" -d "$3" || die "unzip of $2.zip failed"
	chmod 0755 "$3/bun" || die "cannot make $3/bun executable"
	_said=$("$3/bun" --version 2>/dev/null) || die "bun --version failed (a noexec filesystem under $3, or a glibc older than Bun needs)"
	[ "$_said" = "$4" ] || die "bun --version says '$_said', the pin is $4"
}

# provide_bun <tree> <pin> <asset> <cache> [<table>]: the path of a verified Bun at the pin
# (<table>: the committed hash table of this host — .bun-sha256 unless given).
provide_bun() {
	_dir=$4/bun/$2
	private_dir "$_dir"
	sweep_ended_runs "$_dir"
	_sums=$(obtain_bun_zip "$_dir" "$3" "$2") || exit 3
	verify_bun_zip "$_dir/$3.zip" "$_sums" "$3" "$2" "${5:-$1/.bun-sha256}"
	_own=$(own_dir "$_dir" run) || exit 3
	unpack_bun "$_dir/$3.zip" "$3" "$_own" "$2"
	echo "$_own/bun"
}

# tree_owner_uid <dir>: the uid that owns it (GNU stat, else BSD stat).
tree_owner_uid() {
	stat -c %u "$1" 2>/dev/null || stat -f %u "$1" 2>/dev/null || die "cannot read the owner of $1"
}

# deps_user <tree> <uid> <kernel>: the account that installs the tree's dependencies —
# its OWNER when root runs in a tree that is not root's (Linux); '' = this process.
deps_user() {
	[ "$2" = 0 ] && [ "$3" = Linux ] || return 0
	_owner=$(tree_owner_uid "$1") || exit 3
	[ "$_owner" != 0 ] || return 0
	_name=$(getent passwd "$_owner" | cut -d: -f1) || true
	[ -n "$_name" ] || die "$1 is owned by uid $_owner, which has no account — chown it to its user, or install from a --release archive"
	echo "$_name"
}

# shared_bun <bun> <cache> <pin>: a root-owned 0755 copy of the verified Bun another account
# can RUN (the verified cache is root's alone, 0700) — never one it can replace. Renamed into place:
# another run's install may be running the copy that is there.
shared_bun() {
	mkdir -p "$2/bun-shared/$3" || die "cannot create $2/bun-shared/$3"
	chmod 0755 "$2/bun-shared" "$2/bun-shared/$3" || die "cannot set the mode of $2/bun-shared"
	sweep_ended_runs "$2/bun-shared/$3"
	_shared=$2/bun-shared/$3/bun
	_part=$(own_part "$_shared")
	cp "$1" "$_part" || die "cannot copy Bun to $2/bun-shared/$3"
	chmod 0755 "$_part" || die "cannot make $_part executable"
	mv -f "$_part" "$_shared" || die "cannot create $_shared"
	echo "$_shared"
}

# show_owner_output <log>: the output of a command run as another account (install_deps), shown
# on stderr once that command ended — at most 1 MiB, every control character but tab and
# newline removed (no escape sequence of that account's reaches the operator's screen) — then
# the file removed.
show_owner_output() {
	head -c 1048576 "$1" | LC_ALL=C tr -d '\000-\010\013-\037\177' >&2
	rm -f "$1"
}

# install_deps <bun> <tree> <uid> <cache> <kernel> <pin>: the installer's dependencies, every
# run (a node_modules that exists may be half-filled: Bun completes it, or changes nothing —
# P3-12) — as the tree's owner (deps_user), or as this process with root's
# package cache under <cache> (never /root/.bun).
#
# AS THE OWNER (RCX-088): an account this root process does not trust with its terminal. Its
# `bun install` starts in a NEW SESSION (setsid -w: no controlling terminal — no /dev/tty to
# read a later prompt from, no TIOCSTI into root's shell) and holds NO descriptor of root's
# terminal: stdin is /dev/null, its output goes to a root-owned file in the cache root, shown
# when it ended (show_owner_output). A file, never a pipe: a grandchild that kept a pipe open
# would hold this bootstrap until it exits (RCY-201's class); one that keeps the file open
# holds nothing of root's.
#
# NONE OF ROOT'S ENVIRONMENT (P2-5): `runuser` keeps the caller's environment, so root's —
# a secret exported in the operator's shell, a BUN_*/NODE_* variable steering the install —
# reached a process of an account root does not trust. The owner's install runs under
# `env -i` with a fixed PATH, the owner's own HOME (its package cache, where the fapolicyd
# rule file expects it) and only the names in OWNER_ENV_NAMES that are set: the plain mode's
# colour switches, the locale, and what a host needs to REACH the registry (proxy, CA bundle).
# Their VALUES reach it on its standard input, never on a command line (RDA-1076): a proxy URL
# may carry a password, and setsid and runuser wait with their arguments for every account to read.
install_deps() {
	say 'Installing the installer'"'"'s dependencies (bun install --frozen-lockfile --production)…'
	_as=$(deps_user "$2" "$3" "$5") || exit 3
	if [ -n "$_as" ]; then
		require_tool runuser "to install the dependencies as $_as, the owner of $2"
		require_tool setsid "to install the dependencies as $_as without root's terminal"
		_home=$(getent passwd "$_as" | cut -d: -f6) || true
		[ -n "$_home" ] || die "$_as has no home directory in the account database — Bun keeps its package cache there"
		_run=$(shared_bun "$1" "$4" "$6") || exit 3
		say "  as $_as (the owner of $2: root never writes in it; its output follows when it ends)"
		sweep_ended_runs "$4"
		_log=$(own_part "$4/deps-install.log")
		rm -f "$_log"
		_rc=0
		owner_bun_install "$2" "$_as" "$_home" "$_run" </dev/null >"$_log" 2>&1 || _rc=$?
		show_owner_output "$_log"
		[ "$_rc" = 0 ] || deps_failed
		return 0
	fi
	if [ "$3" = 0 ]; then
		(cd "$2" && BUN_INSTALL_CACHE_DIR="$4/bun-install-cache" "$1" install --frozen-lockfile --production --ignore-scripts ${DEPS_QUIET:+"$DEPS_QUIET"}) \
			|| deps_failed
		return 0
	fi
	(cd "$2" && "$1" install --frozen-lockfile --production --ignore-scripts ${DEPS_QUIET:+"$DEPS_QUIET"}) \
		|| deps_failed
}
# DEPS_QUIET (P2-6) is `--no-progress` or empty — set by plain_colours only, initialised with the
# arguments (never a value from the environment), and expanded as ${DEPS_QUIET:+"$DEPS_QUIET"}:
# no word when empty, exactly ONE quoted word when set, never split into more.

# The environment the checkout owner's install receives (P2-5): these names, when set — nothing
# else of root's. A fixed PATH (never root's), the owner's HOME (install_deps).
OWNER_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
OWNER_ENV_NAMES='LANG LC_ALL NO_COLOR FORCE_COLOR http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS'

# What the owner's `env -i` shell runs: each line of its standard input is one NAME=value to export,
# then the command it was given takes its place, reading nothing.
OWNER_ENV_READER=$(
	cat <<'READER'
while IFS= read -r _line; do [ -z "$_line" ] || export "$_line"; done; exec "$@" </dev/null
READER
)

# owner_env_lines: NAME=value, one line per name of OWNER_ENV_NAMES that is set. The names are this
# file's literals, so the eval reads a variable — never runs a value. A value of several lines is
# none of these (a locale, a URL, a path): it is left out, never read as a second name.
owner_env_lines() {
	_ob_set='' _ob_value=''
	for _ob_name in $OWNER_ENV_NAMES; do
		eval "_ob_set=\${$_ob_name+1}"
		[ -n "$_ob_set" ] || continue
		eval "_ob_value=\$$_ob_name"
		case "$_ob_value" in
			*"
"*) say "  $_ob_name holds a line break: not passed to the install" ;;
			*) printf '%s=%s\n' "$_ob_name" "$_ob_value" ;;
		esac
	done
}

# owner_bun_install <tree> <account> <home> <bun>: the install in <tree> as <account>, in a new
# session (RCX-088), under `env -i` with PATH, HOME and the allowlist (owner_env_lines, on its
# standard input: OWNER_ENV_READER).
owner_bun_install() {
	_ob_tree=$1
	_ob_as=$2
	_ob_run=$4
	_ob_env=$(owner_env_lines)
	# SEC7-207: close inherited lock descriptors (fds 3-9) before running the owner's bun install.
	(cd "$_ob_tree" && setsid -w runuser -u "$_ob_as" -- env -i PATH="$OWNER_PATH" HOME="$3" /bin/sh -c "$OWNER_ENV_READER" sh "$_ob_run" install --frozen-lockfile --production --ignore-scripts ${DEPS_QUIET:+"$DEPS_QUIET"} 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-) <<EOF
$_ob_env
EOF
}

# deps_failed: the dependency install failed — named as fapolicyd when it is running (its denial
# reads 'Operation not permitted', EPERM: never a network problem), else as the registry. The hint
# names the REAL cause (C7 campaign, S4): fapolicyd obeys the first rule that matches, so with our
# rule file in place a denial is a rule read BEFORE it or a path outside the directories it names —
# never "the file is missing". (Measured: 41-shared-obj denied one native library while the
# message sent the operator to check a file that was there and loaded.)
deps_failed() {
	fapolicyd_active || die 'bun install failed — see its output above (this host needs to reach the npm registry once)'
	_rules=$FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}installer.rules
	if [ -f "$_rules" ]; then
		_state="This bootstrap's rule file $_rules is in place, so the denial comes from a rule fapolicyd reads BEFORE it (a file in $FAPOLICYD_RULES_DIR that sorts before ${FAPOLICYD_RULES_PREFIX}*: the first rule that matches decides, and no later one can allow it) or from a path outside the directories that file names"
	else
		_state="This bootstrap's rule file $_rules is NOT there: only root writes it — run this bootstrap as root (with sudo)"
	fi
	die "bun install failed — fapolicyd is running on this host, and an 'Operation not permitted' (EPERM) above is fapolicyd denying Bun, not the network. $_state. See what was denied and which rule decided: ausearch -m fanotify -ts recent (the denied path and the rule's number); fapolicyd-cli --list (the rules, numbered in the order fapolicyd reads them); journalctl -u fapolicyd"
}

# ── fapolicyd (C6 campaign, RHEL 10): rules by directory, never trust entries ──

# fapolicyd_active: is fapolicyd running here? (No systemd, or not running: no.)
fapolicyd_active() {
	command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet fapolicyd 2>/dev/null
}

# ── fapolicyd reads rules.d through ONE door (C11 S4b F3): reloaded, never stopped ──
# Every rule change of this bootstrap (the write of its rule file, its removal) has the RUNNING
# fapolicyd read rules.d with `fagenrules --load` — the same process rereads its rules — and the
# outcome is probed: the bootstrap's Bun reading the installer's code. A restart stopped and
# started the daemon (MainPID=0 for ~1.5 s, twice per install, measured on RHEL 10): while it is
# down nothing on the host is checked. It is now ONLY the fallback, said in a line with why. The
# twin of the publication host's install.sh door (publication/host_agent/deploy/install.sh).
#
# Each fagenrules run and each probe is bounded: FAPOLICYD_PROBE_S seconds, then TERM, then KILL a
# second later (`timeout --foreground`: Ctrl-C still reaches it). Status 124 or 137: it did not
# finish — never read as allowed, nor as denied.
FAPOLICYD_PROBE_S=5
# How long a load waits for the outcome to show: no probe STARTS once FAPOLICYD_SHOW_S seconds have
# passed on a clock that never steps back (fapolicyd_now_cs) — nor after FAPOLICYD_SHOW_S * 4 polls,
# whatever the clock says (review of e7c43aa163 #7, review2 #5). A probe that started keeps its own
# whole bound: one that does not finish gave NO answer (status 3), never "the window ended" (review2
# #1). A load waits at most FAPOLICYD_SHOW_S + FAPOLICYD_PROBE_S + 1 s for its outcome.
FAPOLICYD_SHOW_S=5
# The clock the window is counted on: Linux's /proc/uptime (seconds since boot — CLOCK_BOOTTIME: a
# clock step of chronyd/ntpd never moves it; fapolicyd runs on Linux only). Without it (the gates on
# macOS) the wall clock, read as over once it steps back.
FAPOLICYD_UPTIME=/proc/uptime
# The commands run (test seams: stand-ins — timeout runs no shell function).
FAPOLICYD_FAGENRULES=fagenrules
FAPOLICYD_SYSTEMCTL=systemctl
# What the probe runs: the bootstrap's Bun, reading the installer's entry, with an EMPTY bunfig of
# the root-only cache from / (fapolicyd_gate sets all three): a bunfig.toml in the directory root
# runs this from is never read — its preload would run as root (review of e7c43aa163 #2).
FAPOLICYD_PROBE_BUN=
FAPOLICYD_PROBE_FILE=
FAPOLICYD_PROBE_CONFIG=
# The probe's answer before this run's rule file was written (whether or not a file of that name
# was there): allow | deny | '' (not known — the probe did not answer, or failed otherwise). It
# decides what each load waits to see.
FAPOLICYD_BEFORE=
# How this run last had fapolicyd read rules.d: '' | reload | restart (fapolicyd_load).
FAPOLICYD_LOAD=

# (This file runs under `set -eu`: every status these read is taken with `|| _rc=$?`.)
# fapolicyd_timed_out <status>: a bounded command's status that means its bound stopped it.
fapolicyd_timed_out() {
	[ "$1" -eq 124 ] || [ "$1" -eq 137 ]
}

# fapolicyd_reads: may the bootstrap's Bun read the installer's code? Its status, read by
# fapolicyd_seen. Under fapolicyd's default rules root may run an untrusted Bun, but that Bun may not
# OPEN the TypeScript it runs (a language file): reading the entry is what the rule file changes.
# A refused open is status 42 (EPERM/EACCES); any other failure is not a denial. Bounded by
# FAPOLICYD_PROBE_S; run from / with the pinned empty bunfig.
fapolicyd_reads() {
	[ -n "$FAPOLICYD_PROBE_BUN" ] || return 2
	(cd / && timeout --foreground -k 1 "$FAPOLICYD_PROBE_S" env -i PATH="$PATH" HOME=/nonexistent BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
		"$FAPOLICYD_PROBE_BUN" --no-env-file --config="$FAPOLICYD_PROBE_CONFIG" \
		-e "try { require('node:fs').readFileSync('$FAPOLICYD_PROBE_FILE') } catch (e) { process.exit(e.code === 'EPERM' || e.code === 'EACCES' ? 42 : 1) }") >/dev/null 2>&1
}

# fapolicyd_now_cs: now, in hundredths of a second, on FAPOLICYD_UPTIME's clock (else the wall clock's).
fapolicyd_now_cs() {
	if [ -r "$FAPOLICYD_UPTIME" ]; then
		awk '{ split($1, t, "."); printf "%d\n", t[1] * 100 + substr(t[2] "00", 1, 2) }' "$FAPOLICYD_UPTIME"
	else
		echo $(($(date +%s) * 100))
	fi
}

# fapolicyd_seen <status>: a fapolicyd_reads status in words — allow (0), deny (42: the open refused;
# 126: env could not run the Bun, refused its execute), timeout (124/137: it did not finish), or
# unknown (anything else: a Bun gone, a crash — never taken for a denial, review of e7c43aa163 #9).
fapolicyd_seen() {
	case $1 in
		0) echo allow ;;
		42 | 126) echo deny ;;
		124 | 137) echo timeout ;;
		*) echo unknown ;;
	esac
}

# fapolicyd_restart: `systemctl try-restart fapolicyd`, bounded by FAPOLICYD_RESTART_LIMIT. Called ONLY
# by fapolicyd_load, as its fallback (census: install_bootstrap_fapolicyd.test.ts).
fapolicyd_restart() {
	timeout --foreground "$FAPOLICYD_RESTART_LIMIT" "$FAPOLICYD_SYSTEMCTL" try-restart fapolicyd
}

# fapolicyd_load <want>: THE ONE DOOR by which this run has the running fapolicyd read rules.d.
# `fagenrules --load` (bounded) signals the daemon, which rereads LATER, so the outcome is probed
# until it shows (every 0.25 s, while FAPOLICYD_SHOW_S lasts): <want> allow = the Bun may now
# read its code, deny = it may not any more, none = nothing to tell apart (the Bun read its code
# before the change) — then fagenrules' own success is all there is: fapolicyd was TOLD
# (FAPOLICYD_LOAD=told); unknown = whether it could before is not known, so nothing would show it:
# the restart, which returns once the daemon read rules.d (fagenrules answering 0 is the daemon
# signalled, not the rules applied — 37ec020fc4). The restart is the fallback ONLY — that, fagenrules
# missing, failing or not finishing, the outcome never showing, or an earlier load of this run that
# needed it — and a line says so, with why. Status 0: read (FAPOLICYD_LOAD says how); 3: a probe gave
# no answer (did not finish, or failed otherwise) — the reload stands, NOT confirmed, nothing more is
# run; 4: the restart did not finish within FAPOLICYD_RESTART_LIMIT; other: neither made fapolicyd
# read rules.d.
fapolicyd_load() {
	_want=$1
	if [ "$FAPOLICYD_LOAD" = restart ]; then
		_why='fagenrules --load did not make fapolicyd read rules.d earlier in this run'
	elif ! command -v "$FAPOLICYD_FAGENRULES" >/dev/null 2>&1; then
		_why='fagenrules is not installed'
	elif [ "$_want" = unknown ]; then
		_why="whether this run's Bun could read its code before the change is not known (the check gave no answer), so a reload could not be shown to have worked"
	else
		_rc=0
		timeout --foreground -k 1 "$FAPOLICYD_PROBE_S" "$FAPOLICYD_FAGENRULES" --load >/dev/null 2>&1 || _rc=$?
		if [ "$_rc" -eq 0 ]; then
			FAPOLICYD_LOAD=told
			[ "$_want" != none ] || return 0
			FAPOLICYD_LOAD=reload
			_start=$(fapolicyd_now_cs)
			_polls=0
			while :; do
				sleep 0.25
				_polls=$((_polls + 1))
				_now=$(fapolicyd_now_cs)
				# the window is over: its time passed, the clock stepped back, or its polls are spent
				if ! { [ "$_now" -ge "$_start" ] && [ $((_now - _start)) -lt $((FAPOLICYD_SHOW_S * 100)) ] &&
					[ "$_polls" -le $((FAPOLICYD_SHOW_S * 4)) ]; }; then
					break
				fi
				_rc=0
				fapolicyd_reads || _rc=$?
				_seen=$(fapolicyd_seen "$_rc")
				[ "$_seen" != "$_want" ] || return 0
				case $_seen in allow | deny) ;; *) return 3 ;; esac
			done
			_why="fapolicyd did not show it read rules.d within $FAPOLICYD_SHOW_S s of fagenrules --load"
		elif fapolicyd_timed_out "$_rc"; then
			_why="fagenrules --load did not finish within $FAPOLICYD_PROBE_S s"
		else
			_why="fagenrules --load failed (status $_rc)"
		fi
	fi
	FAPOLICYD_LOAD=restart
	say "install.sh: $_why: RESTARTING fapolicyd instead to read rules.d (it stops and starts: while it is down, nothing on this host is checked)"
	_rc=0
	fapolicyd_restart || _rc=$?
	! fapolicyd_timed_out "$_rc" || return 4
	return "$_rc"
}

# fapolicyd_how: how the last fapolicyd_load had fapolicyd read rules.d, in words — told: signalled
# only, with nothing this run could see change (37ec020fc4 F4: never claimed read).
fapolicyd_how() {
	case $FAPOLICYD_LOAD in
		restart) printf 'restarted fapolicyd' ;;
		told) printf 'told fapolicyd to read its rules again (fagenrules --load, no restart)' ;;
		*) printf 'had fapolicyd read its rules again (fagenrules --load, no restart)' ;;
	esac
}

# fapolicyd_load_failed <status> <what>: the words for a fapolicyd_load that did not make fapolicyd
# read <what> (its status 3, 4 or another).
fapolicyd_load_failed() {
	case $1 in
		3) printf 'fapolicyd was told to read %s (fagenrules --load), but whether it did is NOT confirmed: the check gave no answer (it did not finish in time, or failed otherwise) — read why: systemctl status fapolicyd; ausearch -m fanotify -ts recent' "$2" ;;
		4) printf 'fapolicyd did not read %s: fagenrules --load did not make it, and its restart did not finish within %s s (whether it read it is NOT confirmed) — read why: systemctl status fapolicyd; journalctl -u fapolicyd; fagenrules --check' "$2" "$FAPOLICYD_RESTART_LIMIT" ;;
		*) printf 'fapolicyd did not read %s: fagenrules --load did not make it, and it did not restart — read why: systemctl status fapolicyd; fagenrules --check' "$2" ;;
	esac
}

# rule_dir <dir>: <dir> resolved, when a rule can name it unquoted (absolute, no space, no quote).
rule_dir() {
	_d=$(cd "$1" 2>/dev/null && pwd -P) || _d=$1
	case "$_d" in
		/*) ;;
		*) die "fapolicyd rules: '$_d' is not an absolute directory" ;;
	esac
	case "$_d" in
		*[!A-Za-z0-9._@+,=:~/-]* | */ | *//* | */./* | */../* | */. | */..)
			die "fapolicyd rules: the directory '$_d' cannot be named in a rule (a space or a sign fapolicyd reads apart) — move it to a plain path"
			;;
	esac
	echo "$_d"
}

# fapolicyd_rules_text <name> <writer> <runtime dirs> <trees> (space-separated, already
# rule_dir'd): the rule file — the twin of fapolicyd_rules.ts renderFapolicydRules (byte-equal).
fapolicyd_rules_text() {
	printf '%s\n' "# dedalo-fapolicyd-rules: $1" \
		"# GENERATED by $2 - do not edit: it is rewritten. To withdraw it: rm $FAPOLICYD_RULES_DIR/$FAPOLICYD_RULES_PREFIX$1.rules && fagenrules --load" \
		'# fapolicyd denies an untrusted program every language file (.js, .ts) and an unprivileged account every' \
		'# untrusted program. These rules let the Bun runtimes under the named directories run, and open the named' \
		'# Dedalo trees; nothing else is allowed by this file, and no file is added to the trust database.'
	for _r in $3; do printf 'allow perm=execute all : dir=%s/\n' "$_r"; done
	for _r in $3; do
		for _t in $4; do printf 'allow perm=open dir=%s/ : dir=%s/\n' "$_r" "$_t"; done
	done
}

# fapolicyd_write_rules <rules dir> <name> <text>: write the file unless it already holds <text>
# (status 1: unchanged). A file of that name without Dédalo's first line is the operator's: refused.
fapolicyd_write_rules() {
	_file=$1/$FAPOLICYD_RULES_PREFIX$2.rules
	if [ -e "$_file" ]; then
		[ "$(head -n 1 "$_file")" = "# dedalo-fapolicyd-rules: $2" ] \
			|| die "$_file is not Dédalo's (its first line is not '# dedalo-fapolicyd-rules: $2'): left as it is — rename yours, then run again"
		[ "$(cat "$_file")" != "$3" ] || return 1
	fi
	# A temporary of this run's own (another run may be writing the same file): never `$_file.new`.
	FAPOLICYD_TMP=$(mktemp "$_file.XXXXXX") || die "cannot write $_file"
	(chmod 0644 "$FAPOLICYD_TMP" && printf '%s\n' "$3" >"$FAPOLICYD_TMP" && mv -f "$FAPOLICYD_TMP" "$_file") || die "cannot write $_file"
	FAPOLICYD_TMP=
}

# root_only_dir <dir>: <dir> — or, while it does not exist yet, the nearest directory above it —
# and every directory above it up to /: owned by root, not writable by group or others, and no
# symbolic link. An `allow perm=execute all : dir=<dir>/` rule lets EVERY account run ANY program
# found under <dir>: whoever can write there, or rename a directory above it, runs what they
# like past fapolicyd — so the rule is written only for such a directory. Dies otherwise.
root_only_dir() {
	_at=$1
	while :; do
		[ ! -L "$_at" ] \
			|| die "fapolicyd rules: $_at (the Bun directory $1, or a directory above it) is a symbolic link — no rule is written for it: a rule lets every account run any program under the directory it names, so it must be root's all the way up. Use $ROOT_CACHE (run this bootstrap as root with its own cache)"
		if [ -e "$_at" ]; then
			_loose=$(find "$_at" -prune \( ! -user 0 -o -perm -020 -o -perm -002 \) -print) \
				|| die "fapolicyd rules: cannot read the owner and mode of $_at"
			[ -z "$_loose" ] \
				|| die "fapolicyd rules: $_at (the Bun directory $1, or a directory above it) is not root's alone (another owner, or writable by group or others) — no rule is written for it: a rule lets every account run any program under the directory it names. Use $ROOT_CACHE: chown root and chmod go-w every directory from / down to it"
		fi
		[ "$_at" != / ] || return 0
		_at=$(dirname "$_at")
	done
}

# fapolicyd_gate <uid> <cache> <tree> <kernel> [<bun>]: with fapolicyd running, the bootstrap's Bun (the
# verified one under <cache>/bun, the shared copy under <cache>/bun-shared) may run and open the
# release, the cache, and the checkout owner's package cache — through ONE named rule file
# (fapolicyd_rules.ts's header says why not trust entries). Root writes it, for runtime
# directories that are root's alone (root_only_dir), and has fapolicyd read it. Another account
# is refused and told to run as root: its cache is its own, and a rule that lets every account
# run programs from a directory an unprivileged account writes is never printed.
# Each directory is resolved in an assignment of its own: `die` inside $(…) ends only the
# subshell, and of two substitutions in one assignment `set -e` sees the last status alone.
fapolicyd_gate() {
	fapolicyd_active || return 0
	if [ "$1" != 0 ]; then
		die "fapolicyd is running on this host: it denies Bun every program and every .js/.ts file, so nothing below can run (an 'Operation not permitted'). Only root can let it, and only for a Bun in a directory nobody but root can write: run this bootstrap as root (with sudo) — it then keeps its Bun under $ROOT_CACHE and writes $FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}installer.rules itself. No rule is offered for the Bun under your own cache ($2): it would let every account run any program put there"
	fi
	_cache=$(rule_dir "$2") || exit 3
	_tree=$(rule_dir "$3") || exit 3
	_runtimes="$_cache/bun $_cache/bun-shared"
	for _runtime in $_runtimes; do root_only_dir "$_runtime"; done
	# A staged release lies under the cache, in a directory of this run's own: the cache's rule covers
	# it, and two runs of one release keep the SAME text (RDA-1722: naming it would refuse the second).
	case "$_tree" in
		"$_cache"/*) _trees=$_cache ;;
		*) _trees="$_tree $_cache" ;;
	esac
	_owner=$(deps_user "$3" "$1" "$4") || exit 3
	if [ -n "$_owner" ]; then
		_home=$(getent passwd "$_owner" | cut -d: -f6) || true
		if [ -n "$_home" ]; then
			_home=$(rule_dir "$_home") || exit 3
			_trees="$_trees $_home/.bun/install/cache"
		fi
	fi
	_text=$(fapolicyd_rules_text installer "install.sh (the installer's bootstrap)" "$_runtimes" "$_trees") || exit 3
	# the probe of every load (fapolicyd_load): this Bun reading the installer's entry, with the
	# cache's empty bunfig (root's: the gate runs as root only)
	FAPOLICYD_PROBE_BUN=${5:-}
	FAPOLICYD_PROBE_FILE=$_tree/scripts/install.ts
	FAPOLICYD_PROBE_CONFIG=$(empty_bunfig "$2") || exit 3
	# This run relies on the file from here: a SHARED hold on FAPOLICYD_HOLD_LOCK (descriptor 7).
	# Holding it MEANS "my text is in the file": it is taken only once the file holds this run's text,
	# still under the compare-and-write lock (descriptor 8) — a run merely queued for that lock holds
	# nothing yet, so it never counts as a live user of a text it has not written (review3 #4). A run
	# withdrawing the file takes descriptor 8 too, so no run looks at the file while it is removed.
	# flock is util-linux's, timeout coreutils' (fapolicyd runs on EL only).
	(: >>"$FAPOLICYD_HOLD_LOCK") 2>/dev/null || die "cannot open $FAPOLICYD_HOLD_LOCK"
	exec 7>>"$FAPOLICYD_HOLD_LOCK"
	# From here the file is this run's to withdraw, however the run ends (fapolicyd_withdraw): the
	# trap is armed BEFORE the write, so a write that dies half-way is still cleaned up.
	FAPOLICYD_HELD=1
	trap fapolicyd_withdraw EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM
	trap 'exit 129' HUP
	# Compare-and-write, one run at a time (descriptor 8). A Dédalo file holding ANOTHER text is
	# another run's: replaced only when no run holds descriptor 7 (a run killed before it could
	# withdraw it), never under a live run — its Bun would lose its own release half-way. That run
	# is REFUSED, not made to wait: an installer run is interactive and may sit at a prompt for any
	# time, so a wait would hang this one silently on another; a union file would need per-run
	# bookkeeping of whose lines may leave when. Refusing names the cause and the remedy.
	_wlock=$FAPOLICYD_HOLD_LOCK.write
	(: >>"$_wlock") 2>/dev/null || die "cannot open $_wlock"
	exec 8>>"$_wlock"
	fapolicyd_take_wlock "$_wlock" "fapolicyd: waiting for another run of this installer — it is changing $FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}installer.rules and having fapolicyd read it" ||
		die "fapolicyd: another run of this installer$FAPOLICYD_WLOCK_HOLDER held $_wlock for ${FAPOLICYD_LOCK_WAIT} s — it is changing the rule file or restarting fapolicyd, which did not end. See it: systemctl status fapolicyd; then run this again"
	_file=$FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}installer.rules
	if [ -e "$_file" ] && [ "$(head -n 1 "$_file")" = '# dedalo-fapolicyd-rules: installer' ] && [ "$(cat "$_file")" != "$_text" ]; then
		# Exclusive WITHOUT waiting = no run holds the text that is in the file. (Every holder of
		# descriptor 7 wrote that text: under descriptor 8 nobody else is between its write and its hold.)
		flock -x -n 7 || die "fapolicyd: another run of this installer, still running, holds $_file with ITS directories (another checkout, cache or checkout owner than this run's: $_trees). Replacing them would deny that run's Bun its own release half-way. Let it end, then run this again"
	fi
	# What the probe says BEFORE this run's text is in place — no file yet, or another run's stale one
	# (review of e7c43aa163 #3: that branch waited for nothing): what the load waits for, and what its
	# removal waits to see again. A probe that gave no answer: not known (the load then restarts).
	FAPOLICYD_BEFORE=
	if [ -n "$FAPOLICYD_PROBE_BUN" ]; then
		_rc=0
		fapolicyd_reads || _rc=$?
		case $(fapolicyd_seen "$_rc") in
			allow) FAPOLICYD_BEFORE=allow ;;
			deny) FAPOLICYD_BEFORE=deny ;;
		esac
	fi
	_wrote=
	if fapolicyd_write_rules "$FAPOLICYD_RULES_DIR" installer "$_text"; then _wrote=1; fi
	# The file holds this run's text: the shared hold (an exclusive one taken above turns shared). It
	# never waits — under descriptor 8 no run holds descriptor 7 exclusively (fapolicyd_withdraw gives
	# its exclusive hold up BEFORE descriptor 8).
	flock -s -n 7 || die "cannot take a shared lock on $FAPOLICYD_HOLD_LOCK"
	# fapolicyd reads the file BEFORE descriptor 8 is given up (review4 #3): a run that finds this
	# text already in place writes nothing and restarts nothing, so it may go on only once fapolicyd
	# has read it — whoever holds descriptor 8 changes the file AND has fapolicyd read it. A restart
	# that fails or runs out dies UNDER descriptor 8: the withdrawal (EXIT trap) removes the file
	# fapolicyd never read under that same hold, so no queued run takes it as read (review6 #4).
	if [ -n "$_wrote" ]; then
		case $FAPOLICYD_BEFORE in
			allow) _want=none ;;
			deny) _want=allow ;;
			*) _want=unknown ;;
		esac
		_rc=0
		fapolicyd_load "$_want" || _rc=$?
		[ "$_rc" -eq 0 ] || die "$(fapolicyd_load_failed "$_rc" "$_file")"
		say "fapolicyd is running: wrote $_file (Bun under $2 may run and open the release — by directory, no trust entry) and $(fapolicyd_how) to read it. It is for this installer only: it is removed when the last run of it ends"
	fi
	fapolicyd_unmark "$_wlock"
	exec 8>&-
}

# fapolicyd_take_wlock <lock file> <waiting line>: takes descriptor 8 (opened on <lock file> by the
# caller) exclusively — at once, or after saying <waiting line>. The wait is bounded PER HOLDER:
# each holder marks the file with <pid>.<turn> as it takes its turn, and the wait is counted in
# one-second slices from when the CURRENT mark was first seen — a mark that changes starts the count
# again (a queue of runs, each within its bounds, is outwaited: review6 #7), and a holder whose mark
# appears after the wait began is counted from then, never given a second whole bound (review7 #6).
# Returns 1 when ONE holder kept it FAPOLICYD_LOCK_WAIT s; FAPOLICYD_WLOCK_HOLDER is then
# " (pid <its pid>)", or empty for a holder that left no mark.
fapolicyd_take_wlock() {
	if ! flock -x -n 8 2>/dev/null; then
		say "$2 (at most ${FAPOLICYD_LOCK_WAIT} s for each run ahead of this one)…"
		_mark=$(cat "$1" 2>/dev/null)
		_waited=0
		until flock -x -w 1 8 2>/dev/null; do
			_now=$(cat "$1" 2>/dev/null)
			if [ "$_now" != "$_mark" ]; then
				_mark=$_now
				_waited=0
				continue
			fi
			_waited=$((_waited + 1))
			if [ "$_waited" -ge "$FAPOLICYD_LOCK_WAIT" ]; then
				FAPOLICYD_WLOCK_HOLDER=${_now:+ (pid ${_now%%.*})}
				return 1
			fi
		done
	fi
	FAPOLICYD_WLOCK_HELD=1
	FAPOLICYD_WLOCK_TURN=$((FAPOLICYD_WLOCK_TURN + 1))
	printf '%s.%s\n' "$$" "$FAPOLICYD_WLOCK_TURN" >"$1" 2>/dev/null || true
}

# fapolicyd_unmark <lock file>: the holder's mark is taken off as its turn ends (the caller then
# closes descriptor 8) — a run waiting then never names a run that no longer holds it.
fapolicyd_unmark() {
	FAPOLICYD_WLOCK_HELD=
	: >"$1" 2>/dev/null || true
}

# fapolicyd_withdraw: the bootstrap's rule file is for the bootstrap's own run (C8 S4 F8: it stayed
# on the host after the install, unannounced, naming the checkout owner's package cache). Nothing
# that runs afterwards needs it — the instance has its own Bun under /opt/dedalo/bun and its own
# rule file (40-dedalo-instance-<i>.rules), and the next `sh install.sh` writes this one again —
# so the run that held it removes it and has fapolicyd read its rules again, on every way out
# (the EXIT trap fapolicyd_gate arms; INT, TERM and HUP exit through it). Only Dédalo's file (its
# first line) is removed, and only by a run that can take FAPOLICYD_HOLD_LOCK exclusively (no
# other run holds it shared: that run removes it as IT ends). It never fails the run: it executes while the shell is already
# exiting, so what it could not do is said, with the two commands.
fapolicyd_withdraw() {
	[ -n "$FAPOLICYD_HELD" ] || return 0
	FAPOLICYD_HELD=
	_held=$FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}installer.rules
	[ -z "$FAPOLICYD_TMP" ] || rm -f "$FAPOLICYD_TMP" 2>/dev/null || true
	if [ ! -e "$_held" ]; then
		# Died holding descriptor 8 with no file to withdraw: its mark comes off all the same, so a
		# waiting run never names a run that is gone (review7 #6).
		[ -z "$FAPOLICYD_WLOCK_HELD" ] || fapolicyd_unmark "$FAPOLICYD_HOLD_LOCK.write"
		return 0
	fi
	# Under the compare-and-write lock (descriptor 8, fapolicyd_gate): no run looks at the file, or
	# takes its hold on it, while this one decides and removes.
	# The gate died while holding it: withdraw under THAT hold — re-opening descriptor 8 would drop
	# the lock and let a queued run take a file fapolicyd never read (review6 #4).
	_wlock=$FAPOLICYD_HOLD_LOCK.write
	if [ -z "$FAPOLICYD_WLOCK_HELD" ]; then
		if ! (: >>"$_wlock") 2>/dev/null; then
			exec 7>&-
			say "fapolicyd: left $_held in place — $_wlock cannot be opened. It is no longer needed once no run of this installer is running — as root: rm -f $_held && fagenrules --load"
			return 0
		fi
		exec 8>>"$_wlock"
		if ! fapolicyd_take_wlock "$_wlock" "fapolicyd: waiting for another run of this installer to finish with $_held"; then
			exec 7>&-
			exec 8>&-
			say "fapolicyd: left $_held in place — another run of this installer$FAPOLICYD_WLOCK_HOLDER held $_wlock for ${FAPOLICYD_LOCK_WAIT} s. It is no longer needed once no run of this installer is running — as root: rm -f $_held && fagenrules --load"
			return 0
		fi
	fi
	# Every way out gives descriptor 7 up BEFORE descriptor 8 (review4 #3). Held past it — shared,
	# or exclusive as taken below — it outlives this decision until the shell exits: a run starting
	# in between writes its text under descriptor 8 and dies at its shared hold, or two runs ending
	# together each see the other and both leave the file behind.
	# Another run still relies on it (its shared hold): it is that run's to withdraw.
	if ! flock -x -n 7 2>/dev/null; then
		fapolicyd_unmark "$_wlock"
		exec 7>&-
		exec 8>&-
		say "fapolicyd: left $_held in place — another run of this installer is still using it (the last one to end removes it)"
		return 0
	fi
	if [ "$(head -n 1 "$_held" 2>/dev/null)" != '# dedalo-fapolicyd-rules: installer' ]; then
		fapolicyd_unmark "$_wlock"
		exec 7>&-
		exec 8>&-
		return 0
	fi
	# Removed AND re-read by fapolicyd under descriptor 8, as fapolicyd_gate writes and has it read:
	# a run that starts meanwhile waits for both, then writes its own text and has it read.
	# What it waits to see: the Bun denied again, when it was denied before this run's file.
	_removed=
	_load_rc=
	rm -f "$_held" 2>/dev/null && _removed=1
	if [ -n "$_removed" ]; then
		_want=none
		[ "$FAPOLICYD_BEFORE" != deny ] || _want=deny
		_load_rc=0
		fapolicyd_load "$_want" || _load_rc=$?
	fi
	fapolicyd_unmark "$_wlock"
	exec 7>&-
	exec 8>&-
	if [ "$_load_rc" = 0 ]; then
		say "fapolicyd: removed $_held and $(fapolicyd_how) — that file only let this installer's own Bun run; an installed instance keeps its own rule file (${FAPOLICYD_RULES_PREFIX}instance-<instance>.rules)"
	elif [ -n "$_removed" ]; then
		say "fapolicyd: $_held is removed, but $(fapolicyd_load_failed "$_load_rc" "rules.d without it") — it still allows what that file allowed until it does. As root: fagenrules --load"
	else
		say "fapolicyd: $_held could not be removed. It is no longer needed (it only let this installer's own Bun run) — as root: rm -f $_held && fagenrules --load"
	fi
	return 0
}

# start_installer <argv…>: the installer takes over. Without a rule file to withdraw the shell is
# REPLACED (exec: stdin, the terminal and the exit status are the installer's, nothing of the
# bootstrap stays). Holding the rule file, the shell must outlive the installer to remove it: the
# installer runs as its foreground child with the same stdin and terminal, Ctrl-C is the
# installer's to answer (the shell only notes it — a caught signal, never an ignored one, which
# the child would inherit), and the shell exits with the installer's status through the trap.
start_installer() {
	[ -n "$FAPOLICYD_HELD" ] || exec "$@"
	trap : INT
	_status=0
	"$@" || _status=$?
	exit "$_status"
}

# root_bun_env <uid> <cache>: as root, the installer's own Bun keeps nothing in /root/.bun —
# its runtime transpiler cache (Bun's default is ~/.bun/install/cache/@t@: campaign C4 left
# 4.4 MB there) is off, and a package cache, were one ever needed, sits under <cache>. The
# children the installer starts get a fixed environment (host/runner.ts): this reaches only it.
root_bun_env() {
	[ "$1" = 0 ] || return 0
	BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
	BUN_INSTALL_CACHE_DIR="$2/bun-install-cache"
	export BUN_RUNTIME_TRANSPILER_CACHE_PATH BUN_INSTALL_CACHE_DIR
}

# plain_output [installer args…]: will the installer run in its plain line mode (--plain, TERM
# unset or dumb, stdout not a terminal)?
plain_output() {
	case "${TERM-}" in '' | dumb) return 0 ;; esac
	[ -t 1 ] || return 0
	for _arg in "$@"; do
		[ "$_arg" = --plain ] && return 0
	done
	return 1
}

# plain_colours [installer args…]: in the plain mode nothing the bootstrap runs may colour its
# output either (NO_COLOR, FORCE_COLOR=0 — the dependency install's bun honours them) nor draw
# a progress bar (DEPS_QUIET=--no-progress): the plain mode promises no escape sequence of any
# kind (campaign 3 C3-58, 3b N25).
plain_colours() {
	if plain_output "$@"; then
		export NO_COLOR=1 FORCE_COLOR=0
		# NO_COLOR does not cover cursor movement: the progress bar's ESC[<n>D / ESC[0K
		# reached the plain transcript (campaign 3b N25).
		DEPS_QUIET=--no-progress
	fi
}

# os_value <os-release file> <KEY>: one value, its quotes removed ('' when absent).
os_value() {
	sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1 | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//'
}

# wants_production [installer args…]: do the installer's arguments ask for the production route?
wants_production() {
	_prev=''
	for _arg in "$@"; do
		case "$_prev $_arg" in '--route production' | *' --route=production') return 0 ;; esac
		_prev=$_arg
	done
	return 1
}

# os_release_file: /etc/os-release — or, under the gates' scratch seam (the installer's own,
# host/scratch.ts), the scratch root's, which must carry its marker.
os_release_file() {
	_root=${DEDALO_INSTALL_HOST_ROOT:-}
	if [ -z "$_root" ]; then
		echo /etc/os-release
		return 0
	fi
	[ -d "$_root/.dedalo_install_scratch" ] || die "DEDALO_INSTALL_HOST_ROOT=$_root is not a scratch root (no .dedalo_install_scratch)"
	echo "$_root/etc/os-release"
}

# production_os_gate <os-release file> <kernel> [installer args…]: `--route production` on a
# Linux system the route does not support is refused before anything is fetched or installed.
production_os_gate() {
	_file=$1 _kernel=$2
	shift 2
	wants_production "$@" || return 0
	[ "$_kernel" = Linux ] || return 0
	_id=$(os_value "$_file" ID | tr '[:upper:]' '[:lower:]')
	_ver=$(os_value "$_file" VERSION_ID)
	case " $SUPPORTED_PRODUCTION " in
		*" $_id:$_ver "* | *" $_id:${_ver%%.*} "*) return 0 ;;
	esac
	_name=$(os_value "$_file" PRETTY_NAME)
	[ -n "$_name" ] || _name=${_id:-this system}
	die "$_name is not supported — the production route supports $SUPPORTED_PRODUCTION_WORDS (newest releases only)"
}

# empty_bunfig <cache>: an empty bunfig in <cache> (its path) — what a Bun run with no release
# bunfig reads instead of one from the directory it runs in.
empty_bunfig() {
	: >"$1/empty.bunfig.toml" || die 'cannot write an empty bunfig'
	echo "$1/empty.bunfig.toml"
}

# bun_config <tree> <cache>: the release's own bunfig (an empty one when it has none).
bun_config() {
	if [ -f "$1/bunfig.toml" ]; then
		echo "$1/bunfig.toml"
		return 0
	fi
	empty_bunfig "$2"
}

# ── the arguments ─────────────────────────────────────────────────────────────

RELEASE='' RELEASE_SHA='' OFFLINE_BUN='' OFFLINE_SUMS='' MIRROR=''
# Whether each release flag was GIVEN, empty or not (RCX-078): a pasted `--release "$URL"` with
# URL unset is an empty value, and an empty --release must refuse — never fall back to the
# checkout this file sits in, which is no published release. --offline-bun the same (P3-12): an
# empty one must refuse, never quietly download what the operator asked to bring.
RELEASE_GIVEN='' RELEASE_SHA_GIVEN='' OFFLINE_BUN_GIVEN=''
# Set by plain_colours only (P2-6): a DEPS_QUIET in the environment never reaches an argv.
DEPS_QUIET=''

# need_value <flag> <count of remaining args>
need_value() {
	[ "$2" -ge 2 ] || die "$1 needs a value"
}

# The bootstrap's own flags come first; everything from the first other argument
# (or after `--`) is the installer's, passed through unchanged.
parse_args() {
	while [ $# -gt 0 ]; do
		case "$1" in
			--release) need_value "$1" $#; RELEASE=$2; RELEASE_GIVEN=1; shift 2 ;;
			--release-sha256) need_value "$1" $#; RELEASE_SHA=$2; RELEASE_SHA_GIVEN=1; shift 2 ;;
			--offline-bun)
				need_value "$1" $#
				OFFLINE_BUN=$2
				OFFLINE_BUN_GIVEN=1
				shift 2
				case "${1-}" in *SHASUMS256.txt) OFFLINE_SUMS=$1; shift ;; esac
				;;
			--mirror) need_value "$1" $#; MIRROR=$2; shift 2 ;;
			--wizard)
				die '--wizard is retired: the installer asks every question in the terminal (sh install.sh).'
				;;
			--) shift; break ;;
			*) break ;;
		esac
	done
	REST_COUNT=$#
}

# root_umask <uid>: what root creates from here on, in this script and in the installer it
# starts, is readable by the service user whatever umask the administrator's login carries
# (RDA-079). The private directories and files set their own modes.
root_umask() {
	[ "$1" != 0 ] || umask 022
}

if [ "${1-}" = --lib ]; then
	# shellcheck disable=SC2317 # library mode: sourced by the gates
	return 0 2>/dev/null || exit 0
fi

main() {
	KERNEL=$(uname -s)
	refuse_kernel "$KERNEL"
	refuse_musl "$KERNEL"
	OS_RELEASE=$(os_release_file) || exit 3
	production_os_gate "$OS_RELEASE" "$KERNEL" "$@"
	resolve_sha256
	require_tool unzip 'to unpack the Bun runtime'
	[ -z "$MIRROR" ] || case "$MIRROR" in https://*) ;; *) die '--mirror must start with https://' ;; esac
	[ -n "$RELEASE_GIVEN" ] || [ -z "$RELEASE_SHA_GIVEN" ] || die '--release-sha256 without --release'
	[ -z "$RELEASE_GIVEN" ] || [ -n "$RELEASE" ] \
		|| die '--release was given empty (is URL set?): it takes the release archive, a file or an https URL'
	[ -z "$OFFLINE_BUN_GIVEN" ] || [ -n "$OFFLINE_BUN" ] \
		|| die '--offline-bun was given empty (is its variable set?): it takes the Bun zip, nothing is downloaded instead'
	_uid=$(id -u)
	root_umask "$_uid"
	CACHE=$(cache_root "$_uid") || exit 3
	prepare_cache "$CACHE" "$_uid"
	if [ -n "$RELEASE" ]; then
		SRC=$(stage_release "$RELEASE" "$RELEASE_SHA" "$CACHE") || exit 3
	else
		SRC=$(cd "$(dirname "$0")" && pwd) || exit 3
	fi
	check_tree "$SRC"
	PIN=$(read_pin "$SRC") || exit 3
	ASSET=$(host_asset "$KERNEL" "$(uname -m)") || exit 3
	TABLE=$(hash_table "$SRC" "$KERNEL") || exit 3
	BUN=$(provide_bun "$SRC" "$PIN" "$ASSET" "$CACHE" "$TABLE") || exit 3
	plain_colours "$@"
	fapolicyd_gate "$_uid" "$CACHE" "$SRC" "$KERNEL" "$BUN"
	install_deps "$BUN" "$SRC" "$_uid" "$CACHE" "$KERNEL" "$PIN"
	CONFIG=$(bun_config "$SRC" "$CACHE") || exit 3
	root_bun_env "$_uid" "$CACHE"
}

parse_args "$@"
shift $(($# - REST_COUNT))
main "$@"
start_installer "$BUN" --no-env-file --no-install --config="$CONFIG" "$SRC/scripts/install.ts" "$@"

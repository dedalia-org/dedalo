#!/bin/sh
# FIRST, before a word below runs: this file must end with INSTALL_SH_TRAILER (init/constants.ts) —
# sh runs a script as it reads it, so a copy cut short (a truncated kept copy) would half-run or end
# at exit 0 having done nothing. Refused instead, exit 3 (library mode, `--lib`, is sourced: no file).
INSTALL_SH_TRAILER='# dedalo-publication-host install.sh: end of file'
if [ "${1-}" != --lib ] && [ "$(tail -n 1 "$0" 2>/dev/null)" != "$INSTALL_SH_TRAILER" ]; then
  printf 'install.sh: %s does not end with its last line (%s): a copy cut short, refused before anything ran — replace it (sh <agent_dir>/deploy/install.sh <instance> --keep, or a run with --source/--kit)\n' "$0" "$INSTALL_SH_TRAILER" >&2
  exit 3
fi
set +eu # no -e: a death inside $(…) exits only its subshell, so each such line ends || exit 3 (header); no -u: optional inputs are read as empty strings ([ -z "$KIT" ]), the idiom this file is written in
# Dédalo publication host — THE ONLY ENTRY POINT of `provision init` (spec §1.1, S3, S7).
#
#   sh <INIT_BASE>/<instance>/kept/install.sh <instance> apply | check [--exit-code]   (provision apply/check, root's entry: Q8)
#   sh <INIT_BASE>/<instance>/kept/install.sh <instance> uninstall   (provision uninstall: lists what it removes, then asks)
#   sh <agent_dir>/deploy/install.sh <instance> --keep   (once, ending the manual install: Q10)
#   sh deploy/install.sh <instance> [--source <dir>] [--draft <file>]
#                        [--offline <bun zip> [<SHASUMS256.txt>]] [--mirror <https base url>]
#                        [--source-digest <sha256>] [-- <init flags>]
#   sh install.sh <instance> --kit <kit.tar.gz> [--kit-sha256 <sha256>] [--offline …] [--mirror …] [-- <init flags>]
#
# First run: --source <dir> (the work checkout, or the copied SOURCE_MANIFEST entries), or
# --kit <file>: the ONE archive `bun run hostagent:pack -- --draft <draft.json>` built on the work
# host (the source layout + the draft + a MANIFEST of every file's sha256).
# Re-runs: no --source; the Bun and agent the declaration names (bun_bin, agent_dir — read from the
# root-owned declaration on every run, owner ruling 2026-12-17, Q12) are reused — run ROOT'S
# OWN COPY of this file, `sh <INIT_BASE>/<instance>/kept/install.sh <instance>` (init.keep_ref keeps
# it there; owner ruling 2026-12-16, RCZ-053), never the one in the agent tree: a script judging the
# tree it lives in is judged by nobody. Before Bun starts, the copy walks the installed agent tree
# file by file (agent_tree_trusted) and refuses it whole unless every entry is root's.
#
# THE KIT. Its sha256 is the trust anchor: the copy staged here is hashed BEFORE any tar reads it
# and must equal --kit-sha256 (the value the work host printed), or the operator confirms it on the
# terminal. Only then is it listed (every member name relative, clean, no '.'/'..' segment) and
# extracted by tar into a root 0700 directory, and the MANIFEST is verified (verify_kit: regular
# files and directories only, the file set exactly the MANIFEST's, every sha256 equal) before
# anything in it is used. The kit consent replaces the source-digest prompt.
#
# ROOT NEVER RUNS CODE OR CONFIG A NON-ROOT ACCOUNT CAN WRITE. Before Bun starts, this file
#   1. stages the source into root-owned 0700 directories, refusing any special file and any
#      symlink that is absolute or resolves outside the tree, and shows its digest for consent;
#   2. verifies Bun against the hash table COMMITTED IN THE SOURCE (.bun-sha256, generated only
#      from Bun's signed SHASUMS256.txt.asc) — a mirror cannot substitute bytes; SHASUMS256.txt
#      is a cross-check that must agree; `bun --version` runs only after the hash matched;
#   3. starts Bun from the stage with `env -i`, --no-env-file, --no-install and an empty bunfig
#      (--config=<file>; see the hand-over below for why never `-c`).
# A re-run stages nothing: it runs the declared Bun on the declared agent tree, so it holds BOTH to
# trusted_chain (the path and every directory above it) and the tree to agent_tree_trusted (every
# entry below it, `find -P`: root's, not group/other-writable, no special file, no symlink that is
# absolute or leaves the tree) — before Bun starts.
# Whoever can write the source can become root through init: give it only a source you trust.
#
# Library mode (the tests): `set -- --lib; . deploy/install.sh` defines the functions and does
# not run main. The library functions (verify_bun, check_tree, tree_digest, family_of,
# refuse_host, refuse_kernel, hold_install_lock, pick_asset, kit_names_ok, kit_types_ok,
# verify_kit, kit_unreleased_notice, fetch_https, agent_tree_trusted) use POSIX tools plus $SHA256 (and hold_install_lock util-linux flock,
# fetch_https curl) only; GNU-only forms (stat -c) are confined to main and the
# re-run trust check, which run only on Linux. There is no `set -e`: a function that dies inside
# `$(…)` exits only that subshell, so every such assignment in main ends `|| exit 3`.
#
# Exit codes: 3 refused (every refusal here), else init's own code.

# ── constants: held EQUAL to the TS ones by tests/init_install_sh.test.ts ───────────
INIT_BASE=/var/lib/dedalo_publication_host_init
BUN_ASSETS='bun-linux-aarch64 bun-linux-x64-baseline bun-linux-x64'
BUN_RELEASE_BASE=https://github.com/oven-sh/bun/releases/download
# Every download is bounded in TIME as well as size (tests/init_install_sh_fetch.test.ts): a mirror
# that accepts and then stalls — in the TLS handshake or mid-body — ends the run through `die`,
# never hangs a root install holding its lock. FETCH_CONNECT_S bounds TCP + TLS; each fetch has its
# own total (the archive's covers ~40 MB at ~200 kbit/s; slower links: --offline). The pinned
# sha256 gates whatever arrives.
FETCH_CONNECT_S=30
BUN_ZIP_MAX_S=1800
BUN_SUMS_MAX_S=60
# SOURCE_MANIFEST: <path>:<file|tree>, in init/constants.ts order; excludes are tree children.
SOURCE_MANIFEST='.bun-version:file .bun-sha256:file publication/host_agent:tree publication/server_api/v2/.env.example:file publication/server_api/v1/config_api/sample.server_config_api.php:file'
SOURCE_EXCLUDES='publication/host_agent/.test-tmp'
# May be absent (a kit built from a v2-only draft carries no v1 sample): skipped, never refused.
SOURCE_OPTIONAL='publication/server_api/v1/config_api/sample.server_config_api.php'
# The kit (init/constants.ts KIT_*): its MANIFEST's first line, its fixed top-level names.
KIT_FORMAT_LINE='# dedalo publication-host kit 1'
KIT_MANIFEST_NAME=MANIFEST
KIT_DRAFT_NAME=draft.json
KIT_INSTALL_NAME=install.sh
KIT_SOURCE_DIR=source
# Present only in a kit built by a work system with no verified release (its one line: the kit's
# marked release id). Listed in the MANIFEST like any file; main prints it after verify_kit.
KIT_UNRELEASED_NAME=UNRELEASED_BUILD
KIT_PATH_RE='^[A-Za-z0-9._@+-]+(/[A-Za-z0-9._@+-]+)*$'
KIT_DOT_SEGMENT_RE='(^|/)\.\.?(/|$)'
KIT_MAX_ENTRIES=20000
HANDOVER_FLAGS='--draft --source --source-digest-confirmed --bun-archive --bun-sums --kit-file --kit-digest-confirmed'
BUN_HANDOVER_FLAGS='--no-env-file --no-install'
EMPTY_BUNFIG_NAME=empty.bunfig.toml
STAGE_DIR_NAME=stage
# fapolicyd's rule fragments and Dédalo's file name in it: the twins of
# src/provision/fapolicyd_rules.ts FAPOLICYD_RULES_DIR / FAPOLICYD_RULES_PREFIX (gate-held equal).
FAPOLICYD_RULES_DIR=/etc/fapolicyd/rules.d
FAPOLICYD_RULES_PREFIX=40-dedalo-
INSTALL_LOCK_NAME=install.lock
# EL majors below this have systemd 239 and kernel 4.18 (below Bun's floor): refused here,
# before any Bun is fetched (parse/os.ts OS_SUPPORT holds the supported rows: 9 and 10).
EL_MAJOR_FLOOR=9
BUN_KERNEL_FLOOR=5.1
# Root's kept copy of this script under <INIT_BASE>/<instance>/ (init/constants.ts KEPT_DIR_NAME,
# KEPT_INSTALL_NAME): every re-run, `apply` and `--keep` name it.
KEPT_DIR_NAME=kept
KEPT_INSTALL_NAME=install.sh
# Where the declarations live (layout.ts DEFAULT_PATHS.configBase): `--keep` reads bun_bin/agent_dir there.
CONFIG_BASE=/etc/dedalo_publication_host
# The answers a run that did not finish kept (init/answers_pending.ts PENDING_ANSWERS_NAME, gate-held
# equal). `--abort` forgets them HERE, with no source and no Bun: forgetting kept answers never
# needs the source (C9 S3 F4: after a failed FIRST run there is no kept copy, and the documented
# `install.sh <instance> -- --abort` was refused).
PENDING_ANSWERS_NAME=answers_pending.json
# A kept answer's time exactly as init writes it (toISOString; answers_pending.ts AT): one spelling,
# so text order is time order.
PENDING_AT_RE='[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z'
# The file as init writes it (answers_pending.ts writePending: JSON.stringify of the grammar
# parsePending reads, one line): the header, then each row's keys in the writer's order. A string is
# JSON's (stringify escapes " \ and control characters). Gate-held: every file the writer makes is
# read, the corrupt ones init refuses are not (init_install_sh.test.ts).
PENDING_WORD_RE='"[a-z0-9_.-]{1,128}"'
PENDING_HEX_RE='"[0-9a-f]{64}"'
# How many changes the confirming question named (answers_pending.ts ASKED_MAX: 1 to 9 digits, no
# leading zero — the probe set of init_install_sh.test.ts holds the two grammars equal).
PENDING_ASKED_RE='[1-9][0-9]{0,8}'
PENDING_TEXT_RE='"([^"\\[:cntrl:]]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"'
INVOCATION_NAME=invocation
# the run's own re-run command (src/provision/init/constants.ts RERUN_ARGS_NAME): RERUN_TEXT, one
# line, written fresh into the stage of every run (a temporary file in the stage renamed over it, 0600)
RERUN_ARGS_NAME=rerun_args
# the hand-over mark (src/provision/init/handover.ts INIT_HANDOVER_NAME): written in the stage before
# init starts, removed by init once it can own the staged rule (init/run.ts, past its guards) — the
# sign that init STARTED, never that it cleaned up (staged_handover)
INIT_HANDOVER_NAME=init_handover
# init's verdict that it KEEPS this run's rule by design (init/handover.ts INIT_RULE_KEPT_NAME, in the
# stage, one line of why; written by init only on a deliberate keep): without it, a rule (or this run's copy of an earlier file) still there when init
# returns is undone here — the mark proves init started, never that it cleaned up (review5)
INIT_RULE_KEPT_NAME=init_rule_kept
INSTANCE_RE='^[a-z][a-z0-9_]{1,31}$'
# The owner every entry of the installed agent tree must have before a re-run runs it (agent_tree_trusted):
# root. A constant like INIT_BASE (the gates, run by an account that is not root, set their own uid).
TREE_OWNER_UID=0
PIN_RE='^[0-9]+\.[0-9]+\.[0-9]+$'
TABLE_PIN_RE='^# bun-v[0-9]+\.[0-9]+\.[0-9]+$'
TABLE_SIGNED_BY_RE='^# signed-by: [0-9A-F]{40}$'
SAFE_PATH_RE='^/[A-Za-z0-9._/-]+$'
ENTRY_REL=publication/host_agent/src/provision/cli.ts
HANDOVER_PATH=/usr/sbin:/usr/bin:/sbin:/bin
# The HOME the staged Bun runs with: root's, except for `--questions`, whose Bun writes its caches
# into the run's own stage (and so goes with it: C9 #5, /root/.bun was left behind).
BUN_HOME=/root
# `--questions` changes nothing on this host (C9 #5): what the run makes is recorded as it goes and
# undone however it ends (questions_undo), from the moment it holds the instance's install lock. Its stage is its own (<state>/QUESTIONS_STAGE_PREFIX<pid>):
# the stage a run that installs left is never cleared for it.
QUESTIONS_STAGE_PREFIX=questions.
Q_ARMED=
# how this run last had fapolicyd read rules.d: '' (not yet) | reload | restart (fapolicyd_load)
FAPOLICYD_LOAD=
# confirm_terminal's reader and its tick, while they run: confirm_stopped ends the one, waits for the other
CONFIRM_READER=
CONFIRM_TICK=

die() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 3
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

sha_of() {
  # shellcheck disable=SC2086 # $SHA256 is a command with its arguments
  $SHA256 "$1" | cut -d' ' -f1
}

# refuse_host <uid> <kernel name>: main's first refusals.
refuse_host() {
  [ "$1" = 0 ] || die 'run as root (sudo sh deploy/install.sh …)'
  [ "$2" = Linux ] || die "a publication host runs Linux (this is $2)"
}

# family_of <os-release file>: prints debian or el (read as data, never sourced), else exit 3.
# The package family only, plus ONE release check: an EL major below EL_MAJOR_FLOOR (EL 8) is
# refused here, because its kernel is below Bun's floor and Bun must never be fetched for it.
# Every other release question (Ubuntu 22.04, CentOS Stream, Oracle Linux…) is init's host.os.
family_of() {
  [ -f "$1" ] || die "no $1: cannot tell the package family"
  _id=$(sed -n 's/^ID=//p' "$1" | tr -d '"' | head -n 1)
  _like=$(sed -n 's/^ID_LIKE=//p' "$1" | tr -d '"' | head -n 1)
  case " $_id $_like " in
    *' debian '* | *' ubuntu '*) echo debian ;;
    *' rhel '* | *' rocky '* | *' almalinux '* | *' fedora '* | *' centos '*)
      _ver=$(sed -n 's/^VERSION_ID=//p' "$1" | tr -d '"' | head -n 1)
      _major=${_ver%%.*}
      case "$_major" in
        '' | *[!0-9]*) die "EL host without a numeric VERSION_ID ('$_ver'): RHEL/Rocky/Alma 9 and 10 are supported" ;;
      esac
      [ "$_major" -ge "$EL_MAJOR_FLOOR" ] ||
        die "EL $_ver (ID=$_id) is not supported: EL 8 and older ship a kernel below Bun's floor $BUN_KERNEL_FLOOR; upgrade to RHEL, Rocky or Alma 9 or 10"
      echo el
      ;;
    *) die "unsupported OS family (ID=$_id): Debian 12/13, Ubuntu 24.04/26.04 and RHEL/Rocky/Alma 9/10 are supported" ;;
  esac
}

# refuse_kernel <release>: exit 3 when the kernel's <major>.<minor> is below BUN_KERNEL_FLOOR
# (layout.ts, moved with the pin) — checked before any Bun is fetched or run.
refuse_kernel() {
  _k=$(printf '%s\n' "$1" | sed -n 's/^\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')
  [ -n "$_k" ] || die "kernel release '$1' has no <major>.<minor>"
  _kmaj=${_k% *} _kmin=${_k#* }
  _fmaj=${BUN_KERNEL_FLOOR%%.*} _fmin=${BUN_KERNEL_FLOOR#*.}
  if [ "$_kmaj" -gt "$_fmaj" ] || { [ "$_kmaj" -eq "$_fmaj" ] && [ "$_kmin" -ge "$_fmin" ]; }; then
    return 0
  fi
  die "kernel $1 is below Bun's floor $BUN_KERNEL_FLOOR: no supported Bun runs here"
}

# take_install_lock <state dir>: opens <state dir>/INSTALL_LOCK_NAME on fd 9 and takes a
# non-blocking exclusive flock on it; dies when another run holds it. The fd stays open across the
# exec, so the lock lives until init exits: a second install.sh for the instance refuses instead of
# wiping the stage a running one reads. Lock, then recheck (review10 #4/#6): a --questions run
# removes the lock file IT made as it ends, while it holds it — so a run that opened the file
# before that may lock an inode no path names any more, while a later run locks a new file. Held,
# the lock is this instance's only while the path still names the locked file (lock_fd_identity
# equals the path's device and inode); otherwise fd 9 is let go and 1 returned: take it again. 1
# too when the file (or its directory) is gone before it is opened.
# The file is CREATED only by an exclusive create (O_EXCL: `set -C` in a subshell, dash and bash 3.2
# alike) — then HOLD_LOCK_MADE=1, THIS call made it (review12 #5) — and OPENED only without O_CREAT
# (`exec 9<`, read-only: flock(2) needs no write), so the open never makes a file this call would
# then call someone else's (review13 #3). A file gone between the look after a failed create and
# the open ends the run with the shell's own error (a plain `exec`: `command exec` makes bash 3.2
# spin at exit), holding and having made nothing — run again.
take_install_lock() {
  _lock=$1/$INSTALL_LOCK_NAME
  [ -L "$_lock" ] && die "$_lock is a symlink"
  HOLD_LOCK_MADE=
  [ -d "$1" ] || return 1
  if (set -C && : >"$_lock") 2>/dev/null; then
    HOLD_LOCK_MADE=1
  elif [ ! -e "$_lock" ]; then
    return 1
  fi
  exec 9<"$_lock"
  flock -n 9 ||
    die "another install.sh (or its init) is running for this instance (it holds $_lock): wait for it to finish, then re-run"
  _held=$(lock_fd_identity)
  if [ -n "$_held" ] && [ "$_held" = "$(stat -c '%d %i' "$_lock" 2>/dev/null)" ]; then return 0; fi
  exec 9>&-
  return 1
}

# lock_fd_identity: '<device> <inode>' of the file open on fd 9 (Linux: /proc/self/fd, the stat
# child's inherited fd 9).
lock_fd_identity() {
  stat -L -c '%d %i' /proc/self/fd/9 2>/dev/null
}

# hold_install_lock <state dir>: take_install_lock, else exit 3 — for a state dir that stays (the
# --abort branch: it never makes one).
hold_install_lock() {
  take_install_lock "$1" ||
    die "the install lock $1/$INSTALL_LOCK_NAME went away as this run took it (a --questions run of this instance had just ended): run install.sh again"
}

# fetch_https <url> <out> <max bytes> <max seconds>: THE one download door (no other curl in this
# file). HTTPS only (redirects too), TLS 1.2+, size-capped, and time-bounded: no connection within
# FETCH_CONNECT_S, or no whole transfer within <max seconds>, dies (exit 3) naming the deadline and
# the ways on; any other failure dies naming curl's exit. Either way followed by the command that
# runs it again (C11 S4b F6: a download failed once by a server answer, the retry passed).
fetch_https() {
  curl -fsSL --proto =https --proto-redir =https --tlsv1.2 --max-filesize "$3" \
    --connect-timeout "$FETCH_CONNECT_S" --max-time "$4" -o "$2" "$1"
  _rc=$?
  [ "$_rc" -eq 0 ] && return 0
  if [ "$_rc" -eq 28 ]; then
    _fetch_failed="download of $1 timed out (no connection within ${FETCH_CONNECT_S}s, or not complete within ${4}s): retry, or use --mirror <https base url> or --offline <bun zip> [<SHASUMS256.txt>]"
  else
    _fetch_failed="download of $1 failed (curl exit $_rc)"
  fi
  printf 'install.sh: %s\nthen re-run: %s\n' "$_fetch_failed" "$RERUN_TEXT" >&2
  exit 3
}

# pkg_hint <family>: the command that installs the tools main needs.
pkg_hint() {
  case "$1" in
    debian) echo 'apt install curl unzip coreutils util-linux' ;;
    *) echo 'dnf install curl unzip coreutils util-linux' ;;
  esac
}

# pick_asset <uname -m> <cpuinfo file>
pick_asset() {
  case "$1" in
    x86_64)
      if grep -qw avx2 "$2" 2>/dev/null; then echo bun-linux-x64; else echo bun-linux-x64-baseline; fi
      ;;
    aarch64 | arm64) echo bun-linux-aarch64 ;;
    *) die "no Bun build for CPU '$1'" ;;
  esac
}

# bad_links <resolved root>: every symlink below it that is absolute, dangling or resolves outside.
bad_links() {
  find "$1" -type l -print | while IFS= read -r _link; do
    _target=$(readlink "$_link")
    case "$_target" in
      /*) printf '%s\n' "$_link"; continue ;;
    esac
    if ! _real=$(readlink -f "$_link" 2>/dev/null) || [ ! -e "$_real" ]; then
      printf '%s\n' "$_link"
      continue
    fi
    case "$_real" in
      "$1"/*) ;;
      *) printf '%s\n' "$_link" ;;
    esac
  done
}

# kit_names_ok <listing file>: every line (a `tar -tzf` member name; a directory's trailing '/'
# dropped) is relative, in KIT_PATH_RE, without a '.' or '..' segment, and there are at most
# KIT_MAX_ENTRIES of them. Exit 3 naming the first offender. Run BEFORE tar extracts anything.
kit_names_ok() {
  [ -f "$1" ] || die "kit_names_ok: no listing $1"
  _count=$(wc -l <"$1" | tr -d ' ')
  [ "$_count" -le "$KIT_MAX_ENTRIES" ] || die "the kit lists $_count entries (at most $KIT_MAX_ENTRIES)"
  _bad=$(sed 's#/$##' "$1" | grep -Ev "$KIT_PATH_RE" | head -n 1)
  [ -z "$_bad" ] || die "the kit holds a member outside the kit path grammar: '$_bad'"
  _bad=$(sed 's#/$##' "$1" | grep -E "$KIT_DOT_SEGMENT_RE" | head -n 1)
  [ -z "$_bad" ] || die "the kit holds a member with a '.' or '..' segment: '$_bad'"
  return 0
}

# kit_types_ok <verbose listing file>: every line of `tar -tvzf` starts with '-' (a regular file)
# or 'd' (a directory) — GNU tar and bsdtar both print the member type first. A link, a device or
# a FIFO member is refused BEFORE extraction (verify_kit refuses one after it, too).
kit_types_ok() {
  [ -f "$1" ] || die "kit_types_ok: no listing $1"
  _bad=$(grep -Ev '^[-d]' "$1" | head -n 1)
  [ -z "$_bad" ] || die "the kit holds a member that is not a regular file or directory: '$_bad'"
  return 0
}

# verify_kit <extracted dir>: the MANIFEST is the kit's whole truth. Its first line is
# KIT_FORMAT_LINE; every other line is '<sha256>  <path>' (path in the kit grammar, no dot
# segment); the dir holds regular files and directories ONLY (a symlink, FIFO or device is a
# refusal); the regular files other than MANIFEST are EXACTLY the listed paths (an extra or a
# missing file, a duplicated line: refused); every file's sha256 equals its line; the draft,
# install.sh and the source directory are present. Exit 3 on any failure.
verify_kit() {
  _kit=$(cd "$1" 2>/dev/null && pwd -P) || die "verify_kit: cannot enter $1"
  _manifest=$_kit/$KIT_MANIFEST_NAME
  if [ -L "$_manifest" ] || [ ! -f "$_manifest" ]; then die "the kit has no $KIT_MANIFEST_NAME"; fi
  [ "$(sed -n 1p "$_manifest")" = "$KIT_FORMAT_LINE" ] || die "the kit's $KIT_MANIFEST_NAME does not start with '$KIT_FORMAT_LINE'"
  _odd=$(find "$_kit" ! -type f ! -type d -print | head -n 1)
  [ -z "$_odd" ] || die "the kit holds something that is not a regular file or directory: ${_odd#"$_kit"/}"
  _bad=$(sed 1d "$_manifest" | grep -Ev "^[0-9a-f]{64}  " | head -n 1)
  [ -z "$_bad" ] || die "a $KIT_MANIFEST_NAME line is not '<sha256>  <path>': '$_bad'"
  _paths=$(sed 1d "$_manifest" | cut -c 67-)
  _bad=$(printf '%s\n' "$_paths" | grep -Ev "$KIT_PATH_RE" | head -n 1)
  [ -z "$_bad" ] || die "a $KIT_MANIFEST_NAME path is outside the kit path grammar: '$_bad'"
  _bad=$(printf '%s\n' "$_paths" | grep -E "$KIT_DOT_SEGMENT_RE" | head -n 1)
  [ -z "$_bad" ] || die "a $KIT_MANIFEST_NAME path has a '.' or '..' segment: '$_bad'"
  _listed=$(printf '%s\n' "$_paths" | LC_ALL=C sort)
  _found=$(cd "$_kit" && find . -type f ! -path "./$KIT_MANIFEST_NAME" -print | sed 's#^\./##' | LC_ALL=C sort)
  if [ "$_listed" != "$_found" ]; then
    _extra=$(printf '%s\n' "$_found" | while IFS= read -r _f; do printf '%s\n' "$_listed" | grep -Fqx -- "$_f" || printf '%s\n' "$_f"; done | head -n 1)
    [ -z "$_extra" ] || die "the kit holds '$_extra', which its $KIT_MANIFEST_NAME does not list"
    die "the kit's files are not exactly its $KIT_MANIFEST_NAME's (a listed file is missing, or a line is repeated)"
  fi
  sed 1d "$_manifest" | while IFS= read -r _line; do
    _want=${_line%%  *}
    _rel=${_line#*  }
    _got=$(sha_of "$_kit/$_rel")
    [ "$_got" = "$_want" ] || die "the kit's '$_rel' has sha256 $_got, its $KIT_MANIFEST_NAME says $_want: the kit was altered"
  done || exit 3
  for _need in "$KIT_DRAFT_NAME" "$KIT_INSTALL_NAME"; do
    if [ -L "$_kit/$_need" ] || [ ! -f "$_kit/$_need" ]; then die "the kit has no $_need"; fi
  done
  [ -d "$_kit/$KIT_SOURCE_DIR" ] || die "the kit has no $KIT_SOURCE_DIR/ directory"
  return 0
}

# kit_unreleased_notice <verified kit dir> <kit name>: says, on stdout, that the kit is an
# UNRELEASED BUILD when it carries KIT_UNRELEASED_NAME (verify_kit has already held that file to
# the MANIFEST); its id is printed through a closed character set. Silent for any other kit.
kit_unreleased_notice() {
  [ -f "$1/$KIT_UNRELEASED_NAME" ] || return 0
  printf 'kit %s: UNRELEASED BUILD %s (built by a work system with no verified release, from its own files)\n' "$2" "$(sed -n 1p "$1/$KIT_UNRELEASED_NAME" | tr -cd '0-9A-Za-z._-')"
  return 0
}

# check_tree <dir>: regular files, directories and RELATIVE symlinks that resolve to an existing
# path inside <dir> only; no name holding a newline. Exit 3 on any failure.
check_tree() {
  _root=$(readlink -f "$1") || die "check_tree: cannot resolve $1"
  [ -d "$_root" ] || die "check_tree: $1 is not a directory"
  _nl=$(printf '\n_')
  _nl=${_nl%_}
  _odd=$(find "$_root" -name "*${_nl}*" -print | head -n 1)
  [ -z "$_odd" ] || die 'the source holds a file name with a newline'
  _odd=$(find "$_root" ! -type f ! -type d ! -type l -print | head -n 1)
  [ -z "$_odd" ] || die "the source holds a special file (not a file, directory or symlink): $_odd"
  _bad=$(bad_links "$_root" | head -n 1)
  [ -z "$_bad" ] || die "a symlink is absolute, dangling or leaves the source: $_bad"
}

# tree_digest <dir>: sha256 over, for every entry below <dir> in LC_ALL=C byte order of its
# './…' path, 'F <sha256> <path>' | 'L <target> <path>' | 'D <path>', joined with '\n'
# (no final newline). Equal to init/source.ts sourceDigest (spec §1.3).
tree_digest() {
  _lines=$(
    cd "$1" || exit 3
    find . ! -path . -print | LC_ALL=C sort | while IFS= read -r _p; do
      if [ -L "$_p" ]; then
        printf 'L %s %s\n' "$(readlink "$_p")" "$_p"
      elif [ -d "$_p" ]; then
        printf 'D %s\n' "$_p"
      else
        printf 'F %s %s\n' "$(sha_of "$_p")" "$_p"
      fi
    done
  ) || die "tree_digest: cannot walk $1"
  # $(…) dropped the final newline: the lines are joined with '\n', nothing after the last
  printf '%s' "$_lines" | $SHA256 | cut -d' ' -f1
}

# verify_bun <zip> <sums|-> <asset> <pin> <table> <dir>: the committed table, then the
# cross-check, then unzip, then --version. Any failure removes <dir> and exits 3.
verify_bun() {
  _zip=$1 _sums=$2 _asset=$3 _pin=$4 _table=$5 _dir=$6
  _fail() {
    rm -rf "$_dir"
    die "$*"
  }
  case " $BUN_ASSETS " in
    *" $_asset "*) ;;
    *) _fail "'$_asset' is not a Bun asset ($BUN_ASSETS)" ;;
  esac
  printf '%s\n' "$_pin" | grep -Eq "$PIN_RE" || _fail "pin '$_pin' is not <major>.<minor>.<patch>"
  [ -f "$_table" ] || _fail "no hash table $_table"
  sed -n 1p "$_table" | grep -Eq "$TABLE_PIN_RE" || _fail ".bun-sha256 line 1 is not '# bun-v<pin>'"
  [ "$(sed -n 1p "$_table")" = "# bun-v$_pin" ] || _fail ".bun-sha256 line 1 is not '# bun-v$_pin' (table and .bun-version disagree)"
  sed -n 2p "$_table" | grep -Eq "$TABLE_SIGNED_BY_RE" || _fail ".bun-sha256 line 2 is not '# signed-by: <fingerprint>'"
  _n=$(grep -Ec "^[0-9a-f]{64}  $_asset\\.zip\$" "$_table")
  [ "$_n" = 1 ] || _fail ".bun-sha256 names $_asset.zip $_n times (exactly once required)"
  _want=$(grep -E "^[0-9a-f]{64}  $_asset\\.zip\$" "$_table" | cut -d' ' -f1)
  [ -f "$_zip" ] || _fail "no archive $_zip"
  _got=$(sha_of "$_zip")
  [ "$_got" = "$_want" ] || _fail "$_asset.zip has sha256 $_got, .bun-sha256 says $_want: not the pinned release"
  if [ "$_sums" != - ]; then
    [ -f "$_sums" ] || _fail "no SHASUMS file $_sums"
    _n=$(grep -c "  $_asset\\.zip\$" "$_sums")
    [ "$_n" = 1 ] || _fail "SHASUMS256.txt names $_asset.zip $_n times (exactly once required)"
    _line=$(grep "  $_asset\\.zip\$" "$_sums" | tr -d '\r')
    [ "$_line" = "$_want  $_asset.zip" ] || _fail "SHASUMS256.txt disagrees with .bun-sha256 for $_asset.zip: refusing both"
  fi
  mkdir -p "$_dir" || _fail "cannot create $_dir"
  unzip -q -o -j "$_zip" "$_asset/bun" -d "$_dir" || _fail "unzip of $_asset.zip failed"
  _said=$("$_dir/bun" --version 2>/dev/null)
  _rc=$?
  if [ "$_rc" = 126 ]; then
    _fail "$INIT_BASE is on a noexec filesystem (or fapolicyd denies it): see \`findmnt -T $INIT_BASE\` / \`fapolicyd-cli --list\`"
  fi
  [ "$_rc" = 0 ] || _fail "bun --version failed (exit $_rc): the pinned Bun may need a newer glibc (\`getconf GNU_LIBC_VERSION\`)"
  [ "$_said" = "$_pin" ] || _fail "bun --version says '$_said', the pin is $_pin"
}

# fapolicyd_active: fapolicyd enforces on this host (its unit is active).
fapolicyd_active() {
  command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet fapolicyd 2>/dev/null
}

# fapolicyd_reads <bun> <entry> <bunfig>: may that Bun read the code it is about to run? Under
# fapolicyd's default rules root may EXECUTE an untrusted Bun, but that Bun may not READ the
# TypeScript it runs: libmagic types it text/x-java, a language type an untrusted subject may not
# open (measured, RHEL 9.8, fapolicyd 1.4.5: "EPERM reading …/cli.ts"). Probed by reading the entry.
# Each probe is bounded (review7 #3: the undo probes inside the EXIT trap, and a probe fapolicyd
# never answers kept the operator's terminal): PROBE_S seconds, then TERM, then KILL a second later
# (`timeout --foreground`: the Bun stays in the terminal's group, Ctrl-C still reaches it). Status
# 124 or 137: it did not answer (probe_timed_out) — never read as allowed, nor as denied.
PROBE_S=5
# fapolicyd's restart is bounded as the work system's installer bounds it (install.sh at the repo
# root, FAPOLICYD_RESTART_LIMIT): 300 s is above systemd's default stop + start timeouts (90 s each)
# and a restart behind a queued job, so a restart systemd still runs is not cut short — past it the
# run stops, or the undo says so. Run under `timeout --foreground`: plain `timeout` puts systemctl in
# a process group of its own, where the terminal's Ctrl-C never reaches it. FAPOLICYD_SYSTEMCTL is
# the command run (the test seam: a stand-in script, since main resets PATH).
FAPOLICYD_RESTART_LIMIT=300
FAPOLICYD_SYSTEMCTL=systemctl

# fapolicyd_restart: `systemctl try-restart fapolicyd`, bounded. Status 124/137: it did not finish
# within the limit (restart_timed_out) — whether fapolicyd read its rules is then NOT known. Called
# ONLY by fapolicyd_load, as its fallback (C11 S4 F1; census: init_install_sh.test.ts).
fapolicyd_restart() {
  timeout --foreground "$FAPOLICYD_RESTART_LIMIT" "$FAPOLICYD_SYSTEMCTL" try-restart fapolicyd
}
fapolicyd_reads() {
  # shellcheck disable=SC2086 # BUN_HANDOVER_FLAGS is a constant list of flags
  timeout --foreground -k 1 "$PROBE_S" env -i PATH=$HANDOVER_PATH HOME="$BUN_HOME" LC_ALL=C "$1" $BUN_HANDOVER_FLAGS --config="$3" \
    -e "require('node:fs').readFileSync('$2')" >/dev/null 2>&1
}

# probe_timed_out <status>: a fapolicyd_reads status that means the probe was stopped by its bound.
probe_timed_out() {
  [ "$1" -eq 124 ] || [ "$1" -eq 137 ]
}

# fapolicyd_read_known <bun> <entry> <bunfig> [<loaded file>]: fapolicyd_reads on the installing
# paths — 0 allowed, 1 denied. A probe stopped by its bound is neither (checkpoint review
# 071c84322e-bb6fea9c8c #3): the run ends saying the read is NOT confirmed, before any restart or
# rule file a denial would bring. <loaded file>: the rule file just loaded, named in that line.
fapolicyd_read_known() {
  fapolicyd_reads "$1" "$2" "$3"
  _probe_rc=$?
  [ "$_probe_rc" -ne 0 ] || return 0
  probe_timed_out "$_probe_rc" || return 1
  [ -z "$4" ] ||
    gate_die "whether fapolicyd lets $1 read the code it runs ($2) with $4 loaded is NOT confirmed: the check did not answer within $PROBE_S s — read why: systemctl status fapolicyd; ausearch -m fanotify -ts recent; then run install.sh again"
  die "whether fapolicyd lets $1 read the code it runs ($2) is NOT confirmed: the check did not answer within $PROBE_S s. fapolicyd and its rules were not touched — read why: systemctl status fapolicyd; ausearch -m fanotify -ts recent; then run install.sh again"
}

# fapolicyd_load <want> <bun> <entry> <bunfig>: THE ONE DOOR by which this run has the running
# fapolicyd read rules.d — every path: --questions' setup and undo, an installing run's rule write
# and its undo (put back, removed), the installed Bun's rule file (C11 S4 F1: every installing run
# stopped and started the daemon 1-2 times, MainPID=0 for up to 0.8 s each — the host unenforced —
# while --questions had proved the reload enough). `fagenrules --load` (bounded: PROBE_S, then TERM,
# then KILL) compiles rules.d and signals the daemon, which rereads its rules in the same process —
# LATER (the signal is answered asynchronously), so the outcome is probed until it shows (<= 5 s):
# <want> allow = the Bun may now read its code (the rule read), deny = it may not any more (the
# rules as they were read: before them it was denied, or no rule file would have been written),
# none = not probed (nothing to tell apart). The restart (fapolicyd_restart: its ExecStartPre runs
# fagenrules; Type=notify: synchronous) is ONLY the fallback — fagenrules missing, failing or not
# finishing, the outcome never showing, or the reload known not to work here (an earlier load of
# this run needed the restart) — and it is said, in a line, with why. FAPOLICYD_LOAD says which way
# it went: reload | restart. Status 1: neither made fapolicyd read rules.d; 4: the restart did not
# finish within FAPOLICYD_RESTART_LIMIT (NOT confirmed); 3: a probe did not answer within PROBE_S —
# the reload stands, NOT confirmed, and no further probe is run (the whole load is then bounded by
# one fagenrules and one probe). FAPOLICYD_FAGENRULES is the command run (the test seam: a stand-in
# script — timeout runs no shell function).
FAPOLICYD_FAGENRULES=fagenrules
fapolicyd_load() {
  _want=$1
  shift
  if [ "$FAPOLICYD_LOAD" = restart ]; then
    _why='fagenrules --load did not make fapolicyd read rules.d earlier in this run'
  elif ! command -v "$FAPOLICYD_FAGENRULES" >/dev/null 2>&1; then
    _why='fagenrules is not installed'
  else
    timeout --foreground -k 1 "$PROBE_S" "$FAPOLICYD_FAGENRULES" --load >/dev/null 2>&1
    _rc=$?
    if [ "$_rc" -eq 0 ]; then
      FAPOLICYD_LOAD=reload
      [ "$_want" != none ] || return 0
      _try=0
      while [ "$_try" -lt 20 ]; do
        sleep 0.25
        fapolicyd_reads "$@"
        _rc=$?
        ! probe_timed_out "$_rc" || return 3
        if [ "$_rc" -eq 0 ]; then _seen=allow; else _seen=deny; fi
        [ "$_seen" != "$_want" ] || return 0
        _try=$((_try + 1))
      done
      _why='fapolicyd did not show it read rules.d within 5 s of fagenrules --load'
    elif probe_timed_out "$_rc"; then
      _why="fagenrules --load did not finish within $PROBE_S s"
    else
      _why="fagenrules --load failed (status $_rc)"
    fi
  fi
  FAPOLICYD_LOAD=restart
  printf 'install.sh: %s: RESTARTING fapolicyd instead to read rules.d (it stops and starts: while it is down, nothing on this host is checked)\n' "$_why"
  fapolicyd_restart
  _rc=$?
  ! probe_timed_out "$_rc" || return 4
  return "$_rc"
}

# fapolicyd_load_failed <status> <file> <whose code>: the words for a fapolicyd_load that did not
# make fapolicyd read <file> (its status 3, 4 or another) — the caller dies with them.
fapolicyd_load_failed() {
  case $1 in
    3) printf 'fapolicyd was told to read %s (fagenrules --load), but whether it lets %s read its code is NOT confirmed: the check did not answer within %s s — read why: systemctl status fapolicyd; ausearch -m fanotify -ts recent' "$2" "$3" "$PROBE_S" ;;
    4) printf 'fapolicyd did not read %s: fagenrules --load did not make it, and its restart did not finish within %s s (whether it read the file is NOT confirmed) — read why: systemctl status fapolicyd; journalctl -u fapolicyd; fagenrules --check' "$2" "$FAPOLICYD_RESTART_LIMIT" ;;
    *) printf 'fapolicyd did not read %s: fagenrules --load did not make it, and it did not restart — read why: systemctl status fapolicyd; fagenrules --check' "$2" ;;
  esac
}

# init_rules_text <instance> <runtime dir>: the rule file of the guided install's own Bun — the
# twin of fapolicyd_rules.ts renderFapolicydRules for fapolicyd_instance.ts installerFapolicydRules
# (byte-equal, tests/init_install_sh.test.ts). That Bun may run, and open every file: what the
# hand-run trust entry gave it before, for a directory only root can reach (closed_dir).
init_rules_text() {
  printf '%s\n' "# dedalo-fapolicyd-rules: pubhost-init-$1" \
    "# GENERATED by deploy/install.sh (the guided install of instance $1) - do not edit: it is rewritten. To withdraw it: rm $FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}pubhost-init-$1.rules && fagenrules --load" \
    '# fapolicyd denies an untrusted program every language file (.js, .ts) and an unprivileged account every' \
    '# untrusted program. These rules let the Bun under the named directory run, and open every file: it is the' \
    '# guided install, run by root, which reads the host it configures. The directory is closed to every account' \
    '# but root (0700), so nobody else reaches that Bun. No file is added to the trust database.' \
    "allow perm=execute all : dir=$2/" \
    "allow perm=open dir=$2/ : all"
}

# closed_dir <dir> <uid>: <dir> is a real directory owned by <uid> with no permission bit for group
# or others (0700): no other account can reach a program in it. Dies otherwise.
closed_dir() {
  if [ -L "$1" ] || [ ! -d "$1" ]; then die "fapolicyd rules: $1 is not a real directory: no rule is written for it"; fi
  [ -n "$(find "$1" -prune -user "$2" -perm 0700 -print)" ] ||
    die "fapolicyd rules: $1 is not closed to every account but its owner (uid $2, mode 0700): no rule is written for it — a rule that lets its programs open every file is only for a directory nobody else can reach"
}

# root_only_dir <dir>: <dir> and every directory above it up to /: owned by root, not writable by
# group or others, and no symbolic link (whoever can rename a directory above the runtime swaps
# what the rule names). Dies otherwise.
root_only_dir() {
  _at=$1
  while :; do
    [ ! -L "$_at" ] || die "fapolicyd rules: $_at (the Bun directory $1, or a directory above it) is a symbolic link: no rule is written for it"
    _loose=$(find "$_at" -prune \( ! -user 0 -o -perm -020 -o -perm -002 \) -print) || die "fapolicyd rules: cannot read the owner and mode of $_at"
    [ -z "$_loose" ] || die "fapolicyd rules: $_at (the Bun directory $1, or a directory above it) is not root's alone (another owner, or writable by group or others): no rule is written for it"
    [ "$_at" != / ] || return 0
    _at=$(dirname "$_at")
  done
}

# The staged Bun's init rule file on an INSTALLING run (not --questions, whose EXIT trap undoes its
# own): from its write until the gate is through (the window), every way out undoes it first
# (checkpoint ruling 9670b68a47: a refused run must not leave a trust rule in rules.d — "a later
# run removes it" assumes a later run): a death through gate_die, and INT/TERM/HUP through
# gate_signal (review 8b19d99a87 #4/#6: a fallback restart alone may take FAPOLICYD_RESTART_LIMIT s).
# STAGED_RULES: the file; STAGED_KEPT: this run's copy of it as it was (absent: there was none);
# STAGED_LOADED: this run had fapolicyd read rules.d with it (fapolicyd_load); STAGED_PROBE_*: the
# Bun, entry and bunfig whose read shows what fapolicyd has read. STAGED_KEPT_OUT: where the copy
# goes when it could not be put back — beside the stage, never cleared by a run: the next run
# refuses until root has put it back (review 8b19d99a87 #5).
STAGED_RULES=
STAGED_KEPT=
STAGED_KEPT_OUT=
STAGED_LOADED=
STAGED_PROBE_BUN=
STAGED_PROBE_ENTRY=
STAGED_PROBE_BUNFIG=
# STAGED_HOLD: main sets it — the window then does not end at the gate: main hands over in
# staged_handover (init as a CHILD, never exec: no trap survives an exec — review 802b6157df), and
# the window ends only when init has returned: its rule left to init only on init's verdict
# (INIT_RULE_KEPT_NAME), else undone if still there. Unset (a library caller), it ends at the gate.
STAGED_HOLD=

# gate_die <reason>: die — after undoing the staged Bun's init rule file when this run wrote it.
gate_die() {
  [ -n "$STAGED_RULES" ] || die "$1"
  staged_rules_undo
  die "$1. $UNDO_SAID"
}

# gate_signal <signal>: INT/TERM/HUP in the window — undo, say so, and die of that same signal.
gate_signal() {
  trap - EXIT INT TERM HUP
  if [ -n "$STAGED_RULES" ]; then
    staged_rules_undo
    printf 'install.sh: stopped by SIG%s %s. %s\n' "$1" "$STAGED_FILE_SAID" "$UNDO_SAID" >&2
  fi
  kill -s "$1" $$
}

# gate_exit: EXIT in the window by any other way (an `exit` or a `die` in the gate or anything it
# calls — review cc24d90150 #1/#2): undo, and say so after what ended the run.
gate_exit() {
  trap - EXIT
  [ -n "$STAGED_RULES" ] || return 0
  staged_rules_undo
  printf 'install.sh: stopped %s. %s\n' "$STAGED_FILE_SAID" "$UNDO_SAID" >&2
}

# staged_window <on|off>: the window's traps — every way out of it undoes the rule.
staged_window() {
  if [ "$1" = on ]; then
    trap gate_exit EXIT
    trap 'gate_signal INT' INT
    trap 'gate_signal TERM' TERM
    trap 'gate_signal HUP' HUP
  else
    trap - EXIT INT TERM HUP
  fi
}

# staged_handover <bun> <entry> <bunfig> <instance> <init flags…>: main's hand-over while the
# staged window is held (STAGED_RULES set). init runs as a CHILD in the foreground — its standard
# input and terminal are this run's, and a signal from the terminal or a service stop reaches it
# itself (it is in this foreground group, with the default dispositions an exec would give it). This
# shell is not killed first: INT/TERM/HUP are only noted while init runs. Then, whatever the status
# or signal, decided by what is THERE, never inferred: the hand-over mark still there → init never
# started (a Bun that cannot run, a missing binary, 126/127, a death before its first act); removed
# → init started, which does not prove it cleaned up (review5: killed by TERM/HUP, an early USAGE).
# Either way, unless init left its verdict INIT_RULE_KEPT_NAME (a deliberate keep), this run's rule
# — or this run's copy of an earlier file, STAGED_KEPT — still there is undone, once, and said;
# then the run ends with init's status, or of the signal noted.
staged_handover() {
  _handover=$STAGE/$INIT_HANDOVER_NAME
  _kept_verdict=$STAGE/$INIT_RULE_KEPT_NAME
  # a verdict is only ever this init's: none may be there before it starts
  rm -f "$_kept_verdict" || gate_die "cannot remove $_kept_verdict (init's verdict that it keeps the rule)"
  (umask 077 && : >"$_handover") || gate_die "cannot write $_handover (the mark init removes when it starts)"
  STAGED_NOTED=
  trap 'STAGED_NOTED=INT' INT
  trap 'STAGED_NOTED=TERM' TERM
  trap 'STAGED_NOTED=HUP' HUP
  _bun=$1 _entry=$2 _bunfig=$3 _instance=$4
  shift 4
  # shellcheck disable=SC2086 # BUN_HANDOVER_FLAGS is a constant list of flags
  env -i PATH=$HANDOVER_PATH HOME=/root LC_ALL=C \
    "$_bun" $BUN_HANDOVER_FLAGS --config="$_bunfig" "$_entry" init "$_instance" "$@"
  _init_status=$?
  _noted=${STAGED_NOTED:+, SIG$STAGED_NOTED noted}
  _undo_status=0
  staged_handover_settle
  trap - EXIT INT TERM HUP
  staged_stage_settle
  [ -z "$STAGED_NOTED" ] || kill -s "$STAGED_NOTED" $$
  # an undo NOT confirmed is never a success, whatever init's status (its line says what is left)
  [ "$_undo_status" -eq 0 ] || exit 3
  exit "$_init_status"
}

# staged_stage_settle: after init returned and the rule is settled (staged_handover) — C11 S4 F2/F4.
# The stage is THIS run's (it cleared and made it under the install lock, which it still holds):
# removed whatever init's status or signal — a run init refused, a Ctrl-C, a failure — unless it
# must stay: init's verdict init_rule_kept is there (the stage it is in outlives the run: the
# kept rule may name it), or the undo is NOT confirmed (this run's copy of an earlier file may
# still be in it). A converged init removed it already. A status 2 (init refused the command line)
# says nothing more here: init printed the command to run again itself, from RERUN_ARGS_NAME
# (init/rerun_args.ts — ONE source on the exec and the child path, C11 S4b F5).
staged_stage_settle() {
  if [ "$_undo_status" -eq 0 ] && [ ! -e "$_kept_verdict" ] && [ ! -L "$_kept_verdict" ] && [ -d "$STAGE" ]; then
    cd / && rm -rf "$STAGE" 2>/dev/null
  fi
}

# staged_handover_settle: after init returned (staged_handover) — what is THERE decides, the undo's
# status in _undo_status (1: NOT confirmed).
staged_handover_settle() {
  if [ -e "$_handover" ] || [ -L "$_handover" ]; then
    rm -f "$_handover"
    staged_rules_undo || _undo_status=1
    printf 'install.sh: init did not start (status %s%s) %s. %s\n' "$_init_status" "$_noted" "$STAGED_FILE_SAID" "$UNDO_SAID" >&2
  elif [ -f "$_kept_verdict" ] && [ ! -L "$_kept_verdict" ]; then
    # init's deliberate keep (another run of this instance holds its lock and may run by the file):
    # the rule is no longer this run's — said with init's reason (control bytes dropped: it reaches
    # the operator's terminal); this run's copy of an earlier file is never put back over it
    _kept_reason=$(head -n 1 "$_kept_verdict" 2>/dev/null | LC_ALL=C tr -d '\000-\037\177')
    printf 'install.sh: init kept %s (%s): %s\n' "$STAGED_RULES" "$INIT_RULE_KEPT_NAME" "${_kept_reason:-no reason given}" >&2
    staged_window off
    STAGED_RULES=
    rm -f "$STAGED_KEPT"
  elif [ -e "$STAGED_RULES" ] || [ -L "$STAGED_RULES" ]; then
    # init started and did not keep it, yet this run's rule is still there: init did not clean up
    staged_rules_undo || _undo_status=1
    printf 'install.sh: init ended (status %s%s) without keeping %s (no %s from init): %s\n' "$_init_status" "$_noted" "$_undo_file" "$INIT_RULE_KEPT_NAME" "$UNDO_SAID" >&2
  elif [ -e "$STAGED_KEPT" ] || [ -L "$STAGED_KEPT" ]; then
    # init withdrew its rule (as it should); an earlier file of that name was there before this
    # run: this run's copy of it is put back
    staged_rules_undo || _undo_status=1
    printf 'install.sh: init withdrew its rule (status %s%s); the earlier %s: %s\n' "$_init_status" "$_noted" "$_undo_file" "$UNDO_SAID" >&2
  else
    # init withdrew it: nothing of this run is left in rules.d
    staged_window off
    STAGED_RULES=
  fi
}

# staged_rules_undo: put STAGED_RULES back as it was before this run (removed, or this run's copy
# put back), then fapolicyd_load (the reload, the restart only as its fallback), so fapolicyd reads
# rules.d as it was — probed: the staged Bun denied again. Sets UNDO_SAID, and
# STAGED_FILE_SAID from what it FOUND (review 51124c2a30 #5: "with <file> written", "with <file>
# unchanged", "before writing <file>"); status 0 confirmed, 1 NOT confirmed — that line names the
# file and the root command for what is left, which never deletes an earlier file it should have
# put back. A signal during the undo stops it, saying so with that command.
staged_rules_undo() {
  _undo_file=$STAGED_RULES
  _undo_restart='systemctl restart fapolicyd'
  _undo_why='read why: systemctl status fapolicyd; journalctl -u fapolicyd'
  # the remedy and the undo's own signal traps come FIRST, before the window's marker is cleared and
  # before anything forks (review 51124c2a30 #4): a signal before this line finds STAGED_RULES still
  # set (gate_signal runs the whole undo); after it, staged_undo_stopped says what is left. Refined
  # (quoted) below.
  if [ -e "$STAGED_KEPT" ] || [ -L "$STAGED_KEPT" ]; then
    _undo_by_hand="As root: cp -p $STAGED_KEPT $_undo_file && $_undo_restart"
  else
    _undo_by_hand="As root: rm -f $_undo_file && $_undo_restart"
  fi
  trap - EXIT
  trap "staged_undo_stopped INT" INT
  trap "staged_undo_stopped TERM" TERM
  trap "staged_undo_stopped HUP" HUP
  STAGED_RULES=
  STAGED_FILE_SAID="with $_undo_file written"
  # a write that failed half-way (write_init_rules: printf done, mv not) leaves no stray file
  rm -f "$_undo_file.new" 2>/dev/null
  if [ -e "$STAGED_KEPT" ] || [ -L "$STAGED_KEPT" ]; then
    _undo_by_hand="As root: cp -p $(sh_quote "$STAGED_KEPT") $(sh_quote "$_undo_file") && $_undo_restart"
  else
    _undo_by_hand="As root: rm -f $(sh_quote "$_undo_file") && $_undo_restart"
  fi
  if [ -e "$STAGED_KEPT" ] || [ -L "$STAGED_KEPT" ]; then
    if cmp -s "$STAGED_KEPT" "$_undo_file" 2>/dev/null; then
      rm -f "$STAGED_KEPT"
      STAGED_FILE_SAID="with $_undo_file unchanged"
      # the file is as it was (and its copy gone): from here a stop leaves only the restart to do
      _undo_by_hand="As root: $_undo_restart"
      if [ -z "$STAGED_LOADED" ]; then
        UNDO_SAID="$_undo_file is as it was before this run (this run did not change it), and this run did not have fapolicyd read it: nothing to undo"
        staged_window off
        return 0
      fi
      # this run's load may have read a file fapolicyd had not read: it reads rules.d as it is (the
      # Bun's outcome tells nothing apart here: not probed)
      fapolicyd_load none
      undo_loaded "$?" "$_undo_file is as it was before this run (this run did not change it); fapolicyd read rules.d again as it is (this run's load may have read it)" \
        "$_undo_file is as it was before this run (this run did not change it), but" 'to read rules.d as it is' 'what fapolicyd has read is NOT confirmed'
      return
    fi
    # per-command redirections: a trap that runs here must still reach the operator's stderr
    if ! { cp -pP "$STAGED_KEPT" "$_undo_file.new" 2>/dev/null && mv -f "$_undo_file.new" "$_undo_file" 2>/dev/null; }; then
      rm -f "$_undo_file.new" 2>/dev/null
      # the earlier text must survive the next run (it clears the stage): kept beside it
      if mv -f "$STAGED_KEPT" "$STAGED_KEPT_OUT" 2>/dev/null; then
        _undo_by_hand="As root: cp -p $(sh_quote "$STAGED_KEPT_OUT") $(sh_quote "$_undo_file") && rm -f $(sh_quote "$STAGED_KEPT_OUT") && $_undo_restart"
        _undo_kept=$STAGED_KEPT_OUT
      else
        _undo_kept="$STAGED_KEPT (the next run clears it)"
      fi
      UNDO_SAID="$_undo_file (this run's rule for the staged Bun) could not be put back as it was: that fapolicyd no longer lets the staged Bun run is NOT confirmed. Its earlier text is kept in $_undo_kept. $_undo_by_hand"
      staged_window off
      return 1
    fi
    rm -f "$STAGED_KEPT"
    _undo_was='put back as it was'
  else
    if [ -z "$STAGED_LOADED" ] && [ ! -e "$_undo_file" ] && [ ! -L "$_undo_file" ]; then
      STAGED_FILE_SAID="before writing $_undo_file"
      UNDO_SAID="this run had not written it, nor had fapolicyd read rules.d: nothing to undo"
      staged_window off
      return 0
    fi
    rm -f "$_undo_file" 2>/dev/null
    if [ -e "$_undo_file" ] || [ -L "$_undo_file" ]; then
      UNDO_SAID="$_undo_file (this run's rule for the staged Bun) could not be removed: that fapolicyd no longer lets the staged Bun run is NOT confirmed. $_undo_by_hand"
      staged_window off
      return 1
    fi
    _undo_was='removed again'
  fi
  # the file is as it was: from here a stop leaves only the reading of rules.d to do
  _undo_by_hand="As root: $_undo_restart"
  # 'deny' is the outcome only where it is KNOWN: the gate proved fapolicyd denied the staged Bun
  # before this run wrote a file, so with that file removed again the denial must come back. An
  # earlier file put back may itself admit the stage (another run's, an older text naming the same
  # directory): what it lets run is its own, never probed for — 'none' (beta9 review of 8baab869cf
  # #7: 'deny' there never showed, and the fallback restarted the daemon for nothing).
  if [ "$_undo_was" = 'removed again' ] && [ -n "$STAGED_PROBE_BUN" ]; then
    fapolicyd_load deny "$STAGED_PROBE_BUN" "$STAGED_PROBE_ENTRY" "$STAGED_PROBE_BUNFIG"
  else
    fapolicyd_load none
  fi
  _undo_rc=$?
  _undo_unconfirmed='that it no longer lets the staged Bun run is NOT confirmed'
  [ "$_undo_was" = 'removed again' ] || _undo_unconfirmed='what fapolicyd has read is NOT confirmed'
  undo_loaded "$_undo_rc" "$_undo_file was $_undo_was, and fapolicyd read rules.d without this run's rule" \
    "$_undo_file was $_undo_was, but" "to read rules.d without this run's rule" "$_undo_unconfirmed"
}

# undo_loaded <fapolicyd_load status> <said when read> <head> <what for> <what is not confirmed>:
# staged_rules_undo's last step — UNDO_SAID by the way fapolicyd read rules.d (FAPOLICYD_LOAD:
# reload, or the fallback restart), the window lifted; status 0 confirmed, 1 NOT confirmed (with
# the remedy for what is left: the restart, by hand).
undo_loaded() {
  staged_window off
  case $1 in
    0)
      if [ "$FAPOLICYD_LOAD" = restart ]; then
        UNDO_SAID="$2 (RESTARTED: fagenrules --load did not make it)"
      else
        UNDO_SAID="$2 (fagenrules --load, no restart)"
      fi
      return 0
      ;;
    3) UNDO_SAID="$3 fapolicyd was told $4 (fagenrules --load) and the check did not answer within $PROBE_S s: $5. $_undo_by_hand — and read why the check hung: systemctl status fapolicyd; ausearch -m fanotify -ts recent" ;;
    4) UNDO_SAID="$3 fagenrules --load did not make fapolicyd read rules.d, and its restart $4 did not finish (within ${FAPOLICYD_RESTART_LIMIT} s): $5. $_undo_by_hand — and $_undo_why" ;;
    *) UNDO_SAID="$3 fagenrules --load did not make fapolicyd read rules.d, and its restart $4 failed: $5. $_undo_by_hand — and $_undo_why" ;;
  esac
  return 1
}

# staged_undo_stopped <signal>: a signal during staged_rules_undo — it is not finished: say what is
# left to do, and die of that signal.
staged_undo_stopped() {
  trap - EXIT INT TERM HUP
  rm -f "$_undo_file.new" 2>/dev/null
  printf 'install.sh: stopped by SIG%s while undoing %s: that it is undone is NOT confirmed. %s\n' "$1" "$_undo_file" "$_undo_by_hand" >&2
  kill -s "$1" $$
}

# write_init_rules <rules dir> <instance> <text>: write the file unless it already holds <text>.
# A file of that name without Dédalo's first line is the operator's: refused, kept.
write_init_rules() {
  _file=$1/${FAPOLICYD_RULES_PREFIX}pubhost-init-$2.rules
  if [ -e "$_file" ] || [ -L "$_file" ]; then
    if [ -L "$_file" ] || [ "$(head -n 1 "$_file")" != "# dedalo-fapolicyd-rules: pubhost-init-$2" ]; then
      die "$_file is not Dédalo's (its first line is not '# dedalo-fapolicyd-rules: pubhost-init-$2'): left as it is — rename yours, then run install.sh again"
    fi
    [ "$(cat "$_file")" != "$3" ] || return 0
  fi
  (umask 022 && printf '%s\n' "$3" >"$_file.new" && mv -f "$_file.new" "$_file") || die "cannot write $_file"
}

# installed_bun_gate <bun> <entry> <bunfig> <instance>: a re-run, and fapolicyd denies the INSTALLED
# Bun its own code. That Bun runs by the instance's rule file alone (provision apply writes it and
# then has fapolicyd load it). Two states, told apart by the file (review febefad040 F2):
#   - the file is there and Dédalo's: it was written and never loaded (the run that wrote it
#     stopped before its load, or the load failed). init is what asks for that load — and init
#     cannot start. So the load is done HERE, before the hand-over: fapolicyd_load (as for the
#     staged Bun's file) and the read probed again; init then records the load itself.
#   - no such file: nothing on this host admits that Bun, and no re-run can write the file. The
#     way through is the run that brings its own admission: install.sh with the kit (or --source),
#     whose staged Bun gets a rule of its own, and whose init writes and loads the instance's.
# Never the every-file rule: the installed Bun's directory is not closed.
installed_bun_gate() {
  _own=$FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}pubhost-$4.rules
  if [ -L "$_own" ] || [ ! -f "$_own" ] || [ "$(head -n 1 "$_own")" != "# dedalo-fapolicyd-rules: pubhost-$4" ]; then
    die "fapolicyd denies $1 the code it runs ($2). That is the installed Bun, which runs by the instance's own rule file, and $_own is not there (or is not Dédalo's): a re-run cannot write it. Run install.sh again with the kit (--kit, or --source): its staged Bun is admitted by a rule of its own, and it writes and loads $_own"
  fi
  [ -z "$Q_ARMED" ] ||
    die "fapolicyd has not loaded $_own (the rule file of this instance), so the installed Bun cannot run; loading it changes this host, which --questions never does: run install.sh without --questions once (it loads the file), then ask again"
  fapolicyd_load allow "$1" "$2" "$3"
  _loaded=$?
  [ "$_loaded" -eq 0 ] || die "$(fapolicyd_load_failed "$_loaded" "$_own" "$1")"
  fapolicyd_read_known "$1" "$2" "$3" "$_own" ||
    die "fapolicyd still denies $1 the code it runs ($2) with $_own loaded: a rule read before it decides (the first rule that matches wins), or the file is of an older version — run install.sh again with the kit (--kit, or --source). See which rule decided: ausearch -m fanotify -ts recent; fapolicyd-cli --list"
  if [ "$FAPOLICYD_LOAD" = restart ]; then
    printf 'fapolicyd is running and had not loaded %s (the rule file of this instance): RESTARTED fapolicyd to load it (fagenrules --load did not make it)\n' "$_own"
  else
    printf 'fapolicyd is running and had not loaded %s (the rule file of this instance): had fapolicyd read it without a restart (fagenrules --load)\n' "$_own"
  fi
}

# fapolicyd_gate <bun> <entry> <bunfig> <instance> <stage>: with fapolicyd running and the read
# denied (fapolicyd_reads), the STAGED Bun (<stage>/bun/bun: verified, root's, in a directory only
# root reaches) is let run and read by ONE rule file of the instance's own,
# 40-dedalo-pubhost-init-<instance>.rules — by directory, no trust entry, nothing run by hand (C7
# campaign 2026-11-30, S4: the hand-run trust entry for that Bun (file dedalo_init_<i>)
# was the last stop of a RHEL install). fapolicyd reads it through fapolicyd_load (the reload, probed
# until the staged Bun may read its code; the restart only as the fallback) and the read is probed again: still
# denied is said with what shows which rule decided. init removes the file when its run ends —
# converged, failed, stopped, or the census (C8 campaign S4 F2/F7). The INSTALLED Bun (a re-run) is never given this rule: its directory is
# not closed, and provision apply's own rule file (40-dedalo-pubhost-<instance>.rules) names it —
# installed_bun_gate.
fapolicyd_gate() {
  # an earlier run could not put the init rule file back as it was: its earlier text waits for root.
  # Looked at FIRST (review cc24d90150 #3): before fapolicyd's state or the probe — a probe this
  # run's leftover rule lets through would otherwise pass over it, and it would wait forever. Never
  # reconciled here (which text is right is root's to say): refused, every run, until done.
  STAGED_KEPT_OUT=$(dirname "$5")/${FAPOLICYD_RULES_PREFIX}pubhost-init-$4.rules.before
  if [ -e "$STAGED_KEPT_OUT" ] || [ -L "$STAGED_KEPT_OUT" ]; then
    _kept_for=$FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}pubhost-init-$4.rules
    die "refused: an earlier run could not put $_kept_for back as it was; its earlier text is kept in $STAGED_KEPT_OUT. Nothing was changed (this run does not choose between the two texts). As root: cp -p $(sh_quote "$STAGED_KEPT_OUT") $(sh_quote "$_kept_for") && rm -f $(sh_quote "$STAGED_KEPT_OUT") && systemctl restart fapolicyd — then run install.sh again"
  fi
  fapolicyd_active || return 0
  fapolicyd_read_known "$1" "$2" "$3" && return 0
  _runtime=$(dirname "$1")
  if [ "$_runtime" != "$5/bun" ]; then
    installed_bun_gate "$1" "$2" "$3" "$4"
    return 0
  fi
  case "$_runtime" in
    *[!A-Za-z0-9._@+,=:~/-]* | *//* | */./* | */../* | */. | */..) die "fapolicyd rules: the directory '$_runtime' cannot be named in a rule (a space or a sign fapolicyd reads apart)" ;;
  esac
  closed_dir "$_runtime" 0
  root_only_dir "$_runtime"
  _text=$(init_rules_text "$4" "$_runtime")
  _file=$FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}pubhost-init-$4.rules
  if [ -n "$Q_ARMED" ]; then
    # --questions: the file as it was (a run that died may have left one), put back by questions_undo
    if [ -e "$_file" ] || [ -L "$_file" ]; then cp -pP "$_file" "$5/rules.before" || die "cannot keep a copy of $_file"; fi
    Q_RULES=$_file
  else
    # an installing run: the file as it was, put back by staged_rules_undo if the gate dies
    STAGED_KEPT=$5/rules.before
    rm -f "$STAGED_KEPT" || die "cannot clear $STAGED_KEPT"
    if [ -e "$_file" ] || [ -L "$_file" ]; then cp -pP "$_file" "$STAGED_KEPT" || die "cannot keep a copy of $_file"; fi
    STAGED_LOADED=
    STAGED_PROBE_BUN=$1
    STAGED_PROBE_ENTRY=$2
    STAGED_PROBE_BUNFIG=$3
    STAGED_RULES=$_file
    staged_window on
  fi
  write_init_rules "$FAPOLICYD_RULES_DIR" "$4" "$_text"
  if [ -n "$Q_ARMED" ]; then
    # the undo probes the same Bun to see the rules as they were read again
    Q_PROBE_BUN=$1
    Q_PROBE_ENTRY=$2
    Q_PROBE_BUNFIG=$3
    fapolicyd_load allow "$1" "$2" "$3"
    _loaded=$?
    [ "$_loaded" -eq 0 ] || die "$(fapolicyd_load_failed "$_loaded" "$_file" 'the staged Bun')"
  else
    STAGED_LOADED=1
    fapolicyd_load allow "$1" "$2" "$3"
    _loaded=$?
    [ "$_loaded" -eq 0 ] || gate_die "$(fapolicyd_load_failed "$_loaded" "$_file" 'the staged Bun')"
  fi
  fapolicyd_read_known "$1" "$2" "$3" "$_file" ||
    gate_die "fapolicyd still denies $1 the code it runs ($2) with $_file loaded: a rule read before it decides (the first rule that matches wins). See which: ausearch -m fanotify -ts recent; fapolicyd-cli --list"
  # through: from here init owns the file (it removes it when its run ends) — under STAGED_HOLD
  # (main) once init has taken it over (staged_handover); until then the window's traps stay armed
  if [ -n "$STAGED_RULES" ] && [ -z "$STAGED_HOLD" ]; then
    staged_window off
    STAGED_RULES=
    rm -f "$STAGED_KEPT"
  fi
  if [ "$FAPOLICYD_LOAD" = reload ]; then
    _how='had fapolicyd read it without a restart (fagenrules --load)'
  else
    _how='RESTARTED fapolicyd to read it (fagenrules --load did not make it read the file)'
  fi
  if [ -n "$Q_ARMED" ]; then
    printf 'fapolicyd is running: wrote %s (the staged Bun may run and read, by directory: no trust entry) and %s; --questions puts the rules back as they were, and has fapolicyd read them again, when it ends\n' "$_file" "$_how"
  else
    printf 'fapolicyd is running: wrote %s (the staged Bun may run and read, by directory: no trust entry) and %s; init removes the file when its run ends, however it ends\n' "$_file" "$_how"
  fi
}

# root_dir <path>: when present, a root:root real directory not writable by group/other; else made 0700
# — then ROOT_DIR_MADE=1: THIS call's mkdir made it. Returns 1 when the path changes under it — gone
# between the look and its stat, made by another process as this mkdir runs (EEXIST), or its parent
# gone (review12 #6/#7); every caller but main's lock loop dies then. Any other mkdir failure dies
# with mkdir's own words.
root_dir() {
  ROOT_DIR_MADE=
  if [ -e "$1" ] || [ -L "$1" ]; then
    if [ -L "$1" ] || [ ! -d "$1" ]; then
      [ -e "$1" ] || [ -L "$1" ] || return 1
      die "$1 must be a real directory (not a symlink)"
    fi
    if ! _meta=$(stat -c '%u %g %a' "$1" 2>/dev/null); then
      [ -e "$1" ] || [ -L "$1" ] || return 1
      die "cannot read the owner and mode of $1"
    fi
    case "$_meta" in
      '0 0 '*) ;;
      *) die "$1 must be root:root (is uid/gid ${_meta% *}); fix: chown root:root '$1' && chmod 0700 '$1'" ;;
    esac
    _mode=${_meta##* }
    _go=$(printf '%s' "$_mode" | sed 's/.*\(..\)$/\1/')
    case "$_go" in
      [0145][0145]) ;;
      *) die "$1 is group- or other-writable (mode $_mode); fix: chmod 0700 '$1'" ;;
    esac
  else
    if ! _mkdir_err=$(mkdir -m 0700 "$1" 2>&1); then
      # made meanwhile by another process, or its parent went away (a --questions run that made it
      # just ended): the caller takes it again
      if [ -e "$1" ] || [ -L "$1" ] || [ ! -d "$(dirname "$1")" ]; then return 1; fi
      die "cannot create $1: ${_mkdir_err:-mkdir failed}"
    fi
    ROOT_DIR_MADE=1
  fi
}

# restore_tty: puts back the terminal settings discard_typed_ahead saved — once (a second call,
# from the EXIT trap after the INT trap, does nothing).
restore_tty() {
  [ -n "${_tty_saved:-}" ] || return 0
  stty "$_tty_saved" 2>/dev/null </dev/tty
  _tty_saved=''
}

# discard_typed_ahead: throws away what the terminal holds that nobody has read yet. A block pasted
# into a root shell reaches the terminal WHOLE, before its first line runs: every line the shell has
# not consumed when a question is printed (an empty line after the last command is enough) would be
# taken as its answer, and the answer the operator then types would be lost (measured, Ubuntu 24.04
# and Debian 13, 2026-11-30: the panel's block, `y`, "declined: nothing was run"). Non-canonical
# mode with no wait (min 0, time 0) makes every pending byte readable at once, whatever mode it
# arrived in; the saved settings are put back. Without a terminal it does nothing, and says nothing.
#
# Two laws of this function (review febefad040 F7):
#   - THE TERMINAL IS PUT BACK HOWEVER THIS ENDS. Between the two stty calls the operator's
#     terminal has no line discipline: a Ctrl-C or a kill there left the root shell reading
#     end-of-file at once (it exits) or without line editing. So the restore is trapped for INT,
#     TERM and EXIT before the mode is changed, and the traps are lifted once it is back.
#   - `2>/dev/null` IS WRITTEN BEFORE `</dev/tty`. Redirections are made left to right: with the
#     input first, a /dev/tty that cannot be opened (no controlling terminal: cron, ssh without
#     -t, a pipe from CI) is reported by the shell on the standard error BEFORE it is silenced.
discard_typed_ahead() {
  _tty_saved=$(stty -g 2>/dev/null </dev/tty) || {
    _tty_saved=''
    return 0
  }
  trap on_exit EXIT
  trap 'on_exit; trap - EXIT; exit 130' INT
  trap 'on_exit; trap - EXIT; exit 143' TERM
  if stty -icanon min 0 time 0 2>/dev/null </dev/tty; then
    while [ "$(dd bs=1024 count=1 2>/dev/null </dev/tty | wc -c | tr -d ' ')" -gt 0 ]; do :; done
  fi
  restore_tty
  arm_exit
  return 0
}

# on_exit: every way out — the terminal put back, and what a --questions run made undone.
on_exit() {
  restore_tty
  questions_undo
}

# arm_exit: the traps a run holds outside discard_typed_ahead — none, or, for --questions, the undo on
# every way out (INT, TERM and HUP exit through EXIT).
arm_exit() {
  if [ -n "$Q_ARMED" ]; then
    trap on_exit EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
  else
    trap - EXIT INT TERM
  fi
}

# questions_arm <state dir> <made base> <made state> <made lock>: a --questions run holds the
# instance's install lock; from now on what it makes is undone however it ends. Only what THIS run
# provably made is ever removed (review8 #4/#5/#6): INIT_BASE and the state dir only when its own
# mkdir made them (root_dir's ROOT_DIR_MADE), and then only by rmdir — another instance's run (its
# own lock) may have put its state under INIT_BASE meanwhile; the install lock file only when it
# opened it into being. Never armed before the lock is held: a run refused at the lock undoes
# nothing (the state is the holder's).
questions_arm() {
  Q_STATE=$1
  Q_MADE_BASE=$2
  Q_MADE_STATE=$3
  Q_MADE_LOCK=$4
  Q_RULES=
  Q_STAGE=
  Q_KEPT=
  Q_ARMED=1
  arm_exit
}

# questions_restore_line: the command that puts the kept copy back as the undo would have — beside
# the live file and renamed over it (never cp onto it in place), fapolicyd restarted to read it (a
# pasted remedy: synchronous and sure, where the automatic undo already failed to put it back), then
# the kept stage removed; every path quoted, each step only after the last one succeeded.
questions_restore_line() {
  printf 'cp -pP %s %s && mv -f %s %s && systemctl try-restart fapolicyd && rm -rf %s' \
    "$(sh_quote "$Q_KEPT/rules.before")" "$(sh_quote "$Q_RULES.new")" "$(sh_quote "$Q_RULES.new")" \
    "$(sh_quote "$Q_RULES")" "$(sh_quote "$Q_KEPT")"
}

# names_in DIR [SKIP]: DIR's entries on one line, space-separated, SKIP (a name) left out — what a
# message SAYS is left there, never parsed. Nothing when DIR cannot be read.
names_in() {
  # shellcheck disable=SC2010,SC2012 # names said to the operator, never parsed: ls -A is the listing they would type
  if [ -z "${2-}" ]; then ls -A "$1" 2>/dev/null; else ls -A "$1" 2>/dev/null | grep -Fxv -- "$2"; fi | tr '\n' ' ' | sed 's/ $//'
}

# questions_undo: a --questions run ends, however it ends, still holding the install lock — the
# fapolicyd rule file as it was before (written beside it and renamed over, as write_init_rules
# writes it; fapolicyd made to read it again, as the run made it read ours), the run's own stage
# removed (its mkdir made it), then the install lock file, the state dir and INIT_BASE if this run
# made them — the dirs by rmdir, so what another process put in them stays, and is said. Never
# changes the exit status.
questions_undo() {
  [ -n "$Q_ARMED" ] || return 0
  Q_ARMED=
  cd / || :
  if [ -n "$Q_RULES" ]; then
    if [ -n "$Q_STAGE" ] && { [ -e "$Q_STAGE/rules.before" ] || [ -L "$Q_STAGE/rules.before" ]; }; then
      if ! cmp -s "$Q_STAGE/rules.before" "$Q_RULES" 2>/dev/null; then
        if ! { cp -pP "$Q_STAGE/rules.before" "$Q_RULES.new" && mv -f "$Q_RULES.new" "$Q_RULES"; }; then
          rm -f "$Q_RULES.new" 2>/dev/null
          printf 'install.sh: --questions could not put %s back as it was (a copy: %s)\n' "$Q_RULES" "$Q_STAGE/rules.before" >&2
          # the stage stays: it holds the only copy of the file as it was
          Q_KEPT=$Q_STAGE
          Q_STAGE=
        fi
      fi
    else
      rm -f "$Q_RULES" 2>/dev/null
    fi
    if [ -n "$Q_KEPT" ]; then
      _was="still holds this run's rules — as root: $(questions_restore_line)"
    else
      _was='is as it was'
    fi
    # put back: the staged Bun is denied again once fapolicyd read them (probed); still ours: not probed
    if [ -n "$Q_KEPT" ] || [ -z "${Q_PROBE_BUN-}" ]; then _want=none; else _want=deny; fi
    fapolicyd_load "$_want" "${Q_PROBE_BUN-}" "${Q_PROBE_ENTRY-}" "${Q_PROBE_BUNFIG-}" 2>/dev/null
    _loaded=$?
    if [ "$_loaded" -eq 4 ]; then
      printf 'install.sh: --questions: %s %s, but fapolicyd'"'"'s restart did not finish within %s s: that it read its rules again is NOT confirmed, and it may still let this run'"'"'s Bun run. As root: systemctl restart fapolicyd — and read why: systemctl status fapolicyd; journalctl -u fapolicyd\n' "$Q_RULES" "$_was" "$FAPOLICYD_RESTART_LIMIT" >&2
    elif [ "$_loaded" -eq 3 ]; then
      printf 'install.sh: --questions: %s %s, and fapolicyd was told to read its rules again (fagenrules --load), but that it did is NOT confirmed: the check did not answer within %s s. As root, to be sure: systemctl restart fapolicyd — and read why the check hung: systemctl status fapolicyd; ausearch -m fanotify -ts recent\n' "$Q_RULES" "$_was" "$PROBE_S" >&2
    elif [ "$_loaded" -ne 0 ]; then
      printf 'install.sh: --questions: %s %s, but fapolicyd did not read its rules again: it may still let this run'"'"'s Bun run. As root: systemctl restart fapolicyd — and read why it did not: systemctl status fapolicyd; fagenrules --check\n' "$Q_RULES" "$_was" >&2
    elif [ "$FAPOLICYD_LOAD" = restart ]; then
      printf 'install.sh: --questions: %s %s, and fapolicyd was RESTARTED to read its rules again (fagenrules --load did not make it read them)\n' "$Q_RULES" "$_was" >&2
    elif [ "$_want" = deny ]; then
      printf 'install.sh: --questions: %s %s, and fapolicyd has read its rules again, without a restart (fagenrules --load)\n' "$Q_RULES" "$_was" >&2
    else
      printf 'install.sh: --questions: %s %s, and fapolicyd was told to read its rules again, without a restart (fagenrules --load)\n' "$Q_RULES" "$_was" >&2
    fi
  fi
  [ -z "$Q_STAGE" ] || rm -rf "$Q_STAGE"
  # the lock file last of what is in the state dir: until here this run holds it
  [ -z "$Q_MADE_LOCK" ] || rm -f "$Q_STATE/$INSTALL_LOCK_NAME"
  if [ -n "$Q_MADE_STATE" ] && ! rmdir "$Q_STATE" 2>/dev/null; then
    _others=$(names_in "$Q_STATE" "${Q_KEPT##*/}")
    if [ -n "$Q_KEPT" ]; then
      printf 'install.sh: --questions left %s: it holds this run'"'"'s copy of the rule file as it was (%s)%s\n' "$Q_STATE" "$Q_KEPT/rules.before" "${_others:+, and what another process put there ($_others)}" >&2
    else
      printf 'install.sh: --questions left %s: it holds what another process put there (%s)\n' "$Q_STATE" "$_others" >&2
    fi
  fi
  if [ -n "$Q_MADE_BASE" ] && [ -d "$INIT_BASE" ] && ! rmdir "$INIT_BASE" 2>/dev/null; then
    if [ -n "$Q_KEPT" ] && [ "$(ls -A "$INIT_BASE" 2>/dev/null)" = "${Q_STATE##*/}" ]; then
      printf 'install.sh: --questions left %s: it holds %s (above)\n' "$INIT_BASE" "$Q_STATE" >&2
    else
      printf 'install.sh: --questions left %s: another instance has its state there now\n' "$INIT_BASE" >&2
    fi
  fi
}

# nothing_ran <message>: the run stops at the confirmation of the source or kit — the operator said
# no, or the digest/sha256 was not confirmed — before anything of it ran or was extracted. The run
# leaves nothing it made (C10 S3 #4), by the --questions undo's ownership rule: its own
# stage (it cleared and made it under the lock), the install lock file only when its create made it,
# the state dir and INIT_BASE only when its mkdir made them, and those by rmdir — what another
# process put there stays, and is said. Under --questions the armed undo does all of it on EXIT.
# Then exit 3 with <message>.
nothing_ran() {
  nothing_ran_undo
  die "$1"
}

# nothing_ran_undo: what nothing_ran removes (outside --questions; there the armed undo does it on EXIT).
nothing_ran_undo() {
  if [ -z "$QUESTIONS" ]; then
    rm -rf "$STAGE"
    [ -z "$HOLD_LOCK_MADE" ] || rm -f "$STATE/$INSTALL_LOCK_NAME"
    if [ -n "$_made_state" ] && ! rmdir "$STATE" 2>/dev/null; then
      printf 'install.sh: left %s: it holds what another process put there (%s)\n' "$STATE" "$(names_in "$STATE")" >&2
    fi
    if [ -n "$_made_base" ] && [ -d "$INIT_BASE" ] && ! rmdir "$INIT_BASE" 2>/dev/null; then
      if [ "$(ls -A "$INIT_BASE" 2>/dev/null)" = "${STATE##*/}" ]; then
        printf 'install.sh: left %s: it holds %s (above)\n' "$INIT_BASE" "$STATE" >&2
      else
        printf 'install.sh: left %s: another instance has its state there now\n' "$INIT_BASE" >&2
      fi
    fi
  fi
}

# confirm_terminal <question> <what a stop leaves>: 0 only when the operator answers y/yes AT THE
# TERMINAL, AFTER the question was printed. The answer is one fresh line of /dev/tty: never the
# standard input (a pipe or a paste may feed it), never a line that was already waiting
# (discard_typed_ahead). A Ctrl-C (or TERM/HUP) at the question is a stop like a "no" (C11 S1 F5:
# it printed nothing and left the stage): what the run made is removed, it is said, with the
# command that runs it again — and the run ends of 130 (143, 129).
confirm_terminal() {
  discard_typed_ahead
  CONFIRM_LEAVES=$2
  trap 'confirm_stopped 130 INT' INT
  trap 'confirm_stopped 143 TERM' TERM
  trap 'confirm_stopped 129 HUP' HUP
  # The line is read by a CHILD — a shell's own `read` is restarted after a trapped signal (bash),
  # so the question would wait on — started in the BACKGROUND, so this shell is in `wait` while it
  # reads: a trapped signal interrupts `wait` (POSIX) and the trap above runs AT ONCE, whoever the
  # signal was sent to. (Held in a command substitution, this shell ran its trap only after the
  # reader returned: a TERM or HUP sent to its pid alone waited for a typed line — C11 S4b F1, 5 of
  # 5.) confirm_stopped ends the reader by KILL: the reader is never trusted to receive the stop
  # itself (a forked child holds its shell's signal handling until it execs, and bash 3.2 catches
  # and drops a signal there; a background job ignores SIGINT). The reader is ONE process, awk,
  # whose status is the answer (0: y/yes, else 1; end-of-file or no terminal: 1), so nothing it read
  # outlives it. The question is printed after the reader started: a stop from then on ends the run.
  # THE TICK (confirm_tick): a signal that arrives after the shell looked for one and before `wait`
  # sleeps is noted, not acted on, and nothing would wake that `wait` again (bash under load: 2 of 50
  # stops at the instant the question shows waited for a typed line). So each `wait` has a USR1 of this
  # run's own on its way: the wait it ends runs the trap of whatever came before it, and is entered again.
  LC_ALL=C awk 'NR == 1 { exit ($0 ~ /^(y|Y|yes|YES)$/) ? 0 : 1 } END { if (NR == 0) exit 1 }' 2>/dev/null </dev/tty &
  CONFIRM_READER=$!
  trap : USR1
  printf '%s' "$1"
  while :; do
    confirm_tick &
    CONFIRM_TICK=$!
    if wait "$CONFIRM_READER"; then _answer=0; else _answer=$?; fi
    # above 128 with the reader still there: a signal ended the wait, not an answer
    if [ "$_answer" -le 128 ] || ! kill -0 "$CONFIRM_READER" 2>/dev/null; then break; fi
    wait "$CONFIRM_TICK" 2>/dev/null
  done
  CONFIRM_READER=''
  confirm_tick_over
  trap - HUP
  arm_exit
  [ "$_answer" -eq 0 ]
}

# confirm_tick: one USR1 to this run, half a second from now, whoever waits then.
confirm_tick() {
  sleep 0.5 >/dev/null 2>&1 # its input is /dev/null already: a job in the background
  kill -s USR1 "$$" 2>/dev/null
}

# confirm_tick_over: the last tick ended and reaped (at most half a second), its signal dropped.
confirm_tick_over() {
  trap '' USR1
  [ -z "$CONFIRM_TICK" ] || wait "$CONFIRM_TICK" 2>/dev/null
  CONFIRM_TICK=''
  trap - USR1
}

# confirm_stopped <status> <signal>: a signal at the question — the run leaves nothing it made (the
# --questions undo on EXIT, or nothing_ran_undo), says so with the re-run command, ends of <status>.
confirm_stopped() {
  # ignored, not default: a second Ctrl-C while the last tick is waited for would end the run before its undo
  trap '' INT TERM HUP
  if [ -n "$CONFIRM_READER" ]; then
    kill -s KILL "$CONFIRM_READER" 2>/dev/null
    # reaped HERE, not left to the machine's PID 1 (a container's init does not reap): the reader
    # this run killed must not stand in its group when the run ends (C10 S3 #4). Silent: the
    # "Killed" job notice is not for the operator.
    wait "$CONFIRM_READER" 2>/dev/null
  fi
  confirm_tick_over
  trap '' USR1 # a stop between a tick's start and its name (CONFIRM_TICK): that one still comes
  arm_exit
  nothing_ran_undo
  printf '\ninstall.sh: stopped at the question (SIG%s): %s\nthen re-run: %s\n' "$2" "$CONFIRM_LEAVES" "$RERUN_TEXT" >&2
  exit "$1"
}

# declined <what it leaves>: the operator said no at the question — as nothing_ran, and the exact
# command that runs it again (C11 S2 F4: the stop had no re-run line).
declined() {
  nothing_ran_undo
  printf 'install.sh: declined: %s\nthen re-run: %s\n' "$1" "$RERUN_TEXT" >&2
  exit 3
}

# trusted_chain <path>: the path and every ancestor up to / root-owned, not g/o-writable, no symlink.
trusted_chain() {
  _p=$1
  while :; do
    [ -L "$_p" ] && die "$_p is a symlink (re-run trust)"
    _meta=$(stat -c '%u %a' "$_p" 2>/dev/null) || die "$_p does not exist (re-run trust)"
    [ "${_meta%% *}" = 0 ] || die "$_p is not root-owned (re-run trust)"
    _go=$(printf '%s' "${_meta#* }" | sed 's/.*\(..\)$/\1/')
    case "$_go" in
      [0145][0145]) ;;
      *) die "$_p is group- or other-writable (re-run trust)" ;;
    esac
    [ "$_p" = / ] && break
    _p=$(dirname "$_p")
  done
}

# agent_tree_trusted <dir> (RCZ-053, owner ruling 2026-12-16): EVERY entry below the installed agent
# tree — walked by `find -P`, a symlink listed and never followed — is a directory or regular file
# owned by TREE_OWNER_UID and not group- or other-writable, or a relative symlink that resolves inside
# the tree (bad_links); no special file, no name with a newline. trusted_chain judges the path and
# what is above it; this judges what is below, in root's own copy of this script, BEFORE Bun runs any
# of it (the plan's own walk, plan.ts agentTreeTrustRefusals, runs inside the code it would judge).
# Exit 3 naming the first offender. POSIX find only (-user takes a numeric uid).
agent_tree_trusted() {
  _tree=$(readlink -f "$1") || die "$1 cannot be resolved (re-run trust)"
  [ -d "$_tree" ] || die "$1 is not a directory (re-run trust)"
  _nl=$(printf '\n_')
  _nl=${_nl%_}
  _bad=$(find -P "$_tree" -name "*${_nl}*" -print | head -n 1)
  [ -z "$_bad" ] || die "$_tree holds a file name with a newline (re-run trust)"
  _bad=$(find -P "$_tree" ! -type f ! -type d ! -type l -print | head -n 1)
  [ -z "$_bad" ] || die "$_bad is not a file, directory or symlink (re-run trust)"
  _bad=$(find -P "$_tree" \( -type f -o -type d \) ! -user "$TREE_OWNER_UID" -print | head -n 1)
  [ -z "$_bad" ] || die "$_bad is not root-owned (re-run trust): chown -R root:root $_tree"
  _bad=$(find -P "$_tree" \( -type f -o -type d \) \( -perm -020 -o -perm -002 \) -print | head -n 1)
  [ -z "$_bad" ] || die "$_bad is group- or other-writable (re-run trust): chmod -R go-w $_tree"
  _bad=$(bad_links "$_tree" | head -n 1)
  [ -z "$_bad" ] || die "$_bad is a symlink that is absolute, dangling or leaves $_tree (re-run trust)"
  return 0
}

# as_source_owner <owner> <cmd…>: THE ONE DOOR for every child this root script runs as another
# account (RCY-260, the RCX-088 class): never in root's session. `setsid --wait` gives it a session of
# its own with no controlling terminal, stdin is /dev/null and stderr discarded, `env -i` hands it no
# root environment — so whatever the account can make it run (its git config: an fsmonitor, a clean
# filter, a hook) can neither read what the operator types nor write to the terminal, nor push input
# into it (TIOCSTI). It runs as that account, which may run its own code anyway: the door only keeps
# it out of root's terminal AND out of root's descriptors (RCZ-169): every descriptor above stderr
# is closed at the door (3-9, all a POSIX sh can name — this script opens only fd 9, the instance
# lock take_install_lock holds; one leaked to the account's code would let it flock(LOCK_UN) root's
# lock mid-run, or hold it open past init forever). Its stdout is the caller's (a pipe), never
# shown unsanitized.
as_source_owner() {
  _aso_owner=$1
  shift
  setsid --wait runuser -u "$_aso_owner" -- env -i PATH=/usr/bin:/bin LC_ALL=C HOME=/ "$@" </dev/null 2>/dev/null \
    3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-
}

# source_git_line <owner> <dir>: the one informational line about a git checkout given as --source
# (its HEAD and how many uncommitted changes), asked of git AS ITS OWNER through as_source_owner, its
# fsmonitor and hooks switched off, no system/global config or attributes read (GIT_ATTR_NOSYSTEM,
# core.attributesFile=/dev/null) and no optional lock taken on the owner's index
# (--no-optional-locks: root's question leaves the checkout as it was). The checkout's OWN filters
# (.gitattributes / .git/info/attributes naming a filter its .git/config defines) still run: they
# are the account's code, run as the account — argv cannot name every filter.<driver>, and the
# door (no terminal, no descriptor, no environment of root's) is what keeps them from root. What
# comes back is the owner's to write: the line shows a HEAD only when it is 40 or 64 hex digits
# and a count only when it is digits — never a byte that could drive root's terminal. Nothing when there is no .git or no git.
# util-linux setsid + runuser (main's tool census): Linux only, like main.
source_git_line() {
  [ -d "$2/.git" ] || return 0
  command -v git >/dev/null 2>&1 || return 0
  _sgl_git='GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git --no-optional-locks -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null -C'
  # shellcheck disable=SC2086 # _sgl_git is a constant list of words (env assignments, git and its flags)
  _sgl_head=$(as_source_owner "$1" $_sgl_git "$2" rev-parse HEAD)
  # shellcheck disable=SC2086 # _sgl_git is a constant list of words (env assignments, git and its flags)
  _sgl_dirty=$(as_source_owner "$1" $_sgl_git "$2" status --porcelain | wc -l | tr -d ' ')
  printf '%s\n' "$_sgl_head" | grep -Eqx '[0-9a-f]{40}|[0-9a-f]{64}' || _sgl_head=unknown
  case "$_sgl_dirty" in '' | *[!0-9]*) _sgl_dirty='?' ;; esac
  printf 'source %s: git %s, %s uncommitted change(s)\n' "$2" "$_sgl_head" "$_sgl_dirty"
}

# sh_quote <word>: the word as a shell reads it back unchanged (bare when it holds only safe
# characters, else single-quoted with each ' written '\'').
sh_quote() {
  case $1 in
    '' | *[!A-Za-z0-9._/=:@+,-]*) printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
    *) printf '%s' "$1" ;;
  esac
}

# rerun_text <cwd> <script> <args...>: this run's own command as ONE line a root shell runs again
# from anywhere — every word as given (a stop at the question re-runs the same thing, --questions
# and --dry-run included; invocation_text below is init's, for the run that changes the host).
rerun_text() {
  _cwd=$1
  shift
  printf 'cd %s && sh' "$(sh_quote "$_cwd")"
  for _word in "$@"; do printf ' %s' "$(sh_quote "$_word")"; done
  printf '\n'
}

# one_line_command <script> <args...>: this command is written as ONE line to run again (RERUN_ARGS_NAME,
# INVOCATION_NAME), so a newline in any word, or in the working directory, is refused before
# anything is made (beta9 on 6cb2f1f0d6: sh_quote keeps a newline, and the file became two lines).
# The directory is read whole: $(pwd -P) alone drops trailing newlines.
one_line_command() {
  _nl='
'
  _here=$(pwd -P && printf x) || die 'cannot read the working directory'
  _here=${_here%x}
  _here=${_here%"$_nl"}
  case $_here in
    *"$_nl"*) die 'the working directory has a newline in its path: run install.sh from a directory whose path has none (the command is written as one line to run again)' ;;
  esac
  for _word in "$@"; do
    case $_word in
      *"$_nl"*) die 'a word of this command has a newline in it: give every word without one (the command is written as one line to run again)' ;;
    esac
  done
}

# invocation_text <cwd> <script> <args...>: the command that ran this install as ONE line a root
# shell runs again from anywhere — `cd <cwd> && sh <script> <args...>`. After `--`, --dry-run,
# --questions and --abort are left out (the line is for the run that changes the host). init quotes it as its
# re-run command until root's kept install.sh exists (init/constants.ts INVOCATION_NAME).
invocation_text() {
  _cwd=$1
  shift
  printf 'cd %s && sh' "$(sh_quote "$_cwd")"
  _after=''
  for _word in "$@"; do
    if [ -n "$_after" ]; then
      case $_word in --dry-run | --questions | --abort) continue ;; esac
    fi
    [ "$_word" != -- ] || _after=1
    printf ' %s' "$(sh_quote "$_word")"
  done
  printf '\n'
}

# abort_alone <install flags given (concatenated)> <init flags…>: `--abort` does one thing — it
# takes no source, kit, draft or Bun flag, and no other init flag (init's own rule: none of --yes,
# --resume, --decide, --dry-run, --questions). Dies otherwise.
abort_alone() {
  _given=$1
  shift
  if [ "$#" != 1 ] || [ "$1" != --abort ]; then
    die '--abort only forgets the kept answers; it takes no other init flag (none of --yes, --resume, --decide, --dry-run, --questions): sh install.sh <instance> -- --abort'
  fi
  [ -z "$_given" ] ||
    die '--abort only forgets the kept answers: it needs no --source, --kit, --draft, --offline, --mirror or digest — sh install.sh <instance> -- --abort'
}

# kept_answers_read <file>: true when <file> is as init writes it (PENDING_*_RE): one line, the
# header and three lists of rows, each row exactly its keys. What init could not read is not quoted.
kept_answers_read() {
  _at="\"$PENDING_AT_RE\""
  _decision="\\{\"id\":$PENDING_WORD_RE,\"option\":$PENDING_WORD_RE,\"sha\":$PENDING_HEX_RE,\"at\":$_at\\}"
  _value="\\{\"label\":$PENDING_TEXT_RE,\"enter\":(null|$PENDING_TEXT_RE),\"value\":$PENDING_TEXT_RE,\"at\":$_at\\}"
  _confirmed="\\{\"id\":$PENDING_WORD_RE,\"sha\":$PENDING_HEX_RE,\"at\":$_at,\"asked\":$PENDING_ASKED_RE\\}"
  _shape="\\{\"v\":1,\"identity\":$PENDING_HEX_RE,\"decisions\":\\[($_decision(,$_decision)*)?\\],\"values\":\\[($_value(,$_value)*)?\\],\"confirmed\":\\[($_confirmed(,$_confirmed)*)?\\]\\}"
  [ "$(LC_ALL=C awk 'END { print NR }' "$1")" = 1 ] && LC_ALL=C grep -Eqx "$_shape" "$1"
}

# forget_kept_answers <state dir>: `--abort` — removes <state dir>/PENDING_ANSWERS_NAME and says
# exactly what it forgot (the runs whose answers they were, the file), in init's words (run.ts
# abortRun, gate-held equal but for who speaks); nothing else is touched, nothing created. A
# <state dir> that does not exist (init never ran here) is the same as no file.
forget_kept_answers() {
  _pending=$1/$PENDING_ANSWERS_NAME
  if [ ! -e "$_pending" ] && [ ! -L "$_pending" ]; then
    printf '%s\n' 'install.sh: --abort: no answers were kept from an earlier run — nothing to forget, nothing removed'
    return 0
  fi
  if [ -L "$_pending" ] || [ ! -f "$_pending" ]; then
    die "$_pending is not a regular file (init writes one): nothing was removed — look at it, then remove it by hand"
  fi
  _read=
  _times=
  _runs=0
  if kept_answers_read "$_pending"; then
    _read=1
    # a key's quotes are never inside a string (stringify escapes them): each match is a row's time;
    # one run is one instant (init stamps every answer of a run with the run's time), so the distinct
    # times are the runs, oldest first, said as a list: 'X', 'X and Y', 'X, Y and Z'
    _list=$(grep -Eo "\"at\":\"$PENDING_AT_RE\"" "$_pending" | sed 's/^"at":"//; s/"$//' | sort -u)
    if [ -n "$_list" ]; then
      _runs=$(printf '%s\n' "$_list" | awk 'END { print NR }')
      _times=$(printf '%s\n' "$_list" | awk '{ t[NR] = $0 } END { for (i = 1; i <= NR; i++) printf "%s%s", (i == 1 ? "" : (i == NR ? " and " : ", ")), t[i] }')
    fi
  fi
  rm -f "$_pending" || die "cannot remove $_pending"
  if [ -z "$_read" ]; then
    _whose='a file of kept answers install.sh could not read'
  elif [ "$_runs" -eq 0 ]; then
    _whose='the kept answers (the file held none)'
  elif [ "$_runs" -eq 1 ]; then
    _whose="the answers kept from the run of $_times"
  else
    _whose="the answers kept from the runs of $_times"
  fi
  printf 'install.sh: --abort forgot %s (removed %s): the next run asks every question again. --abort removed nothing else\n' "$_whose" "$_pending"
}

# abort_kept_answers <state dir>: `--abort` in full — init never ran here (no <state dir>): nothing
# to forget, nothing created. Otherwise <state dir> is judged as every run judges it (root_dir) and
# the answers are forgotten under the instance's install lock (every running init holds it: a run's
# answers are never taken from under it).
abort_kept_answers() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    command -v flock >/dev/null 2>&1 || die "missing 'flock': $(pkg_hint "$(family_of /etc/os-release)")"
    root_dir "$1" || die "$1 went away as this run took it (a --questions run of this instance had just ended): run install.sh again"
    hold_install_lock "$1"
  fi
  forget_kept_answers "$1"
}

# read_declared_paths (owner ruling 2026-12-17, Q12: one source): BUN and AGENT are the declaration's
# bun_bin and agent_dir, read on EVERY run (re-run, apply, check, --keep) from
# <CONFIG_BASE>/<instance>.json — the file and every directory above it root's alone (trusted_chain),
# each key once on its own line (decl_path_value). So a new bun_bin is the Bun the next run starts:
# no second copy of the two paths that could go stale. A first run has no declaration: it needs
# --source or --kit.
read_declared_paths() {
  _decl=$CONFIG_BASE/$INSTANCE.json
  if [ ! -e "$_decl" ] && [ ! -L "$_decl" ]; then die "no --source and no declaration $_decl: the first run needs --source <dir> (or --kit <file>)"; fi
  trusted_chain "$_decl"
  [ -f "$_decl" ] || die "$_decl is not a regular file"
  BUN=$(decl_path_value "$_decl" bun_bin) || exit 3
  AGENT=$(decl_path_value "$_decl" agent_dir) || exit 3
}

# installed_trusted: the installed Bun and agent tree the declaration names, judged before Bun runs either —
# the path and every directory above each (trusted_chain), every entry below the tree
# (agent_tree_trusted, RCZ-053). A re-run and the `apply` verb both start Bun only after it.
installed_trusted() {
  if printf '%s\n%s\n' "$BUN" "$AGENT" | grep -Evq "$SAFE_PATH_RE"; then die "the declared bun_bin/agent_dir are not clean paths"; fi
  trusted_chain "$BUN"
  trusted_chain "$AGENT"
  agent_tree_trusted "$AGENT"
  [ -f "$BUN" ] || die "$BUN is not a regular file"
}

# installed_verb_gate <apply|check|uninstall> <entry> <bunfig>: the same door a re-run's installed Bun passes
# (fapolicyd_gate), for the verbs that start it without a stage (RDA-491). `check` changes nothing, a
# fapolicyd that reads its rules included: it says what would.
installed_verb_gate() {
  fapolicyd_active || return 0
  fapolicyd_read_known "$BUN" "$2" "$3" "" && return 0
  [ "$1" != check ] ||
    die "fapolicyd denies $BUN the code it runs ($2), so nothing was checked, and check changes nothing. When $FAPOLICYD_RULES_DIR/${FAPOLICYD_RULES_PREFIX}pubhost-$INSTANCE.rules names $(dirname "$BUN"), apply has fapolicyd read it: sh $0 $INSTANCE apply. When it does not (a new bun_bin), run install.sh with the kit (--kit, or --source): its staged Bun is admitted by a rule of its own, and it writes and loads that file"
  installed_bun_gate "$BUN" "$2" "$3" "$INSTANCE"
}

# provision_verb <apply|check|uninstall> [--exit-code] (owner ruling 2026-12-17, Q8; `check` the same entry, one for every
# host): `sh <INIT_BASE>/<instance>/kept/install.sh <instance> apply|check` is THE root entry for
# `provision apply`/`provision check` on a host, and `uninstall` for `provision uninstall`, which asks at
# this terminal (owner ruling 2026-12-24). It runs the declared Bun on the declared agent tree
# only after installed_trusted, with no environment, no env file, no install and an empty bunfig,
# from the instance's root-only state directory, and only once fapolicyd lets that Bun read it
# (installed_verb_gate). `check --exit-code` (RDA-525) is the one flag taken after a verb: a scheduled
# check needs a status that says "something is to do", and has this entry alone. A bare `bun run … provision` from agent_dir runs
# code nobody judged first: developer use only.
provision_verb() {
  for _t in stat find readlink; do
    command -v "$_t" >/dev/null 2>&1 || die "missing '$_t'"
  done
  STATE=$INIT_BASE/$INSTANCE
  read_declared_paths
  installed_trusted
  _bunfig=$STATE/$EMPTY_BUNFIG_NAME
  if ! : >"$_bunfig" || ! chmod 0600 "$_bunfig"; then die 'cannot write the empty bunfig'; fi
  cd "$STATE" || die "cannot enter $STATE"
  _entry=$AGENT/src/provision/cli.ts
  installed_verb_gate "$1" "$_entry" "$_bunfig"
  _verb=$1
  shift
  # shellcheck disable=SC2086 # BUN_HANDOVER_FLAGS is a constant list of flags
  exec env -i PATH=$HANDOVER_PATH HOME=/root LC_ALL=C \
    "$BUN" $BUN_HANDOVER_FLAGS --config="$_bunfig" "$_entry" "$_verb" "$INSTANCE" "$@"
}

# script_path: this script's own path (a function, so the library-mode gates can name the file
# they stand for).
script_path() { printf '%s\n' "$0"; }

# decl_path_value <file> <key>: the declaration's "<key>": "<path>" — the key named exactly once,
# on a line of its own (a declaration that spells it otherwise is refused, never guessed at).
decl_path_value() {
  [ "$(grep -c "\"$2\"" "$1")" = 1 ] || die "$1 must name \"$2\" exactly once, on a line of its own"
  _v=$(sed -n "s|^[[:space:]]*\"$2\"[[:space:]]*:[[:space:]]*\"\(/[A-Za-z0-9._/-]*\)\"[[:space:]]*,\{0,1\}[[:space:]]*\$|\1|p" "$1")
  [ -n "$_v" ] || die "$1: \"$2\" must be an absolute path written as \"$2\": \"/…\" on its own line"
  printf '%s\n' "$_v"
}

# script_whole <file>: a non-empty file whose last line is INSTALL_SH_TRAILER — a whole install.sh,
# never one cut short (the guard at the top judges the running script the same way).
script_whole() {
  [ -s "$1" ] && [ "$(tail -n 1 "$1")" = "$INSTALL_SH_TRAILER" ]
}

# keep_verb (owner ruling 2026-12-17, Q10; refresh: review finding 8): `sh <agent_dir>/deploy/install.sh
# <instance> --keep`, the manual install's last step — and, after a code upgrade, the step that
# refreshes the copy. From the root-owned declaration it takes bun_bin and agent_dir, requires this
# script to be agent_dir's own, runs the re-run trust walk on both (installed_trusted) BEFORE anything
# is written, then, under the instance's install lock, makes <INIT_BASE>/<instance>/kept/install.sh
# (root 0600) agent_dir's install.sh: written beside it whole (script_whole) and durable (the file
# synced before the rename, the directory after: a crash leaves the old copy or the new, never an
# empty one). An existing copy with the same bytes is left as it is (said so); one that differs is
# replaced, its old and new sha256 printed. No Bun runs (Q12: the paths are the declaration's, read on
# every run — nothing else is kept).
keep_verb() {
  for _t in stat find readlink grep sed tail cmp sync; do
    command -v "$_t" >/dev/null 2>&1 || die "missing '$_t'"
  done
  resolve_sha256
  read_declared_paths
  _self=$(script_path)
  _here=$(cd "$(dirname "$_self")/.." 2>/dev/null && pwd -P) || die "cannot resolve the directory of $_self"
  [ "$_here" = "$AGENT" ] || die "this install.sh is under $_here, not the declared agent_dir: run sh $AGENT/deploy/install.sh $INSTANCE --keep"
  installed_trusted
  STATE=$INIT_BASE/$INSTANCE
  _kept=$STATE/$KEPT_DIR_NAME
  _dst=$_kept/$KEPT_INSTALL_NAME
  root_dir "$INIT_BASE" || die "$INIT_BASE went away"
  root_dir "$STATE" || die "$STATE went away"
  take_install_lock "$STATE" || die "cannot take $STATE/$INSTALL_LOCK_NAME"
  root_dir "$_kept" || die "$_kept went away"
  if [ -L "$_dst" ] || { [ -e "$_dst" ] && [ ! -f "$_dst" ]; }; then die "$_dst is not a regular file: remove it, then run --keep again"; fi
  _tmp=$_kept/.$KEPT_INSTALL_NAME.tmp
  rm -f "$_tmp"
  if ! (set -C && cat "$AGENT/deploy/install.sh" >"$_tmp") || ! chmod 0600 "$_tmp"; then
    rm -f "$_tmp"
    die "cannot write $_tmp"
  fi
  if ! script_whole "$_tmp"; then
    rm -f "$_tmp"
    die "$AGENT/deploy/install.sh does not end with its last line ($INSTALL_SH_TRAILER): a copy cut short is never kept — reinstall the agent tree"
  fi
  _new=$(sha_of "$_tmp")
  if [ -f "$_dst" ] && cmp -s "$_tmp" "$_dst"; then
    rm -f "$_tmp"
    printf 'install.sh: the kept copy %s is already agent_dir'"'"'s install.sh (sha256 %s): nothing to replace\n' "$_dst" "$_new"
  else
    _old=
    [ ! -f "$_dst" ] || _old=$(sha_of "$_dst")
    if ! sync "$_tmp" || ! mv -f "$_tmp" "$_dst" || ! sync "$_kept"; then
      rm -f "$_tmp"
      die "cannot write $_dst durably"
    fi
    if [ -n "$_old" ]; then
      printf 'install.sh: replaced the kept copy %s: sha256 %s (old) -> %s (new)\n' "$_dst" "$_old" "$_new"
    else
      printf 'install.sh: kept %s (sha256 %s)\n' "$_dst" "$_new"
    fi
  fi
  printf 'install.sh: from now on, provision apply: sh %s %s apply\n' "$_dst" "$INSTANCE"
  printf 'install.sh: and provision check: sh %s %s check\n' "$_dst" "$INSTANCE"
  exit 0
}

usage() {
  die 'usage: sh deploy/install.sh <instance> apply | sh deploy/install.sh <instance> check [--exit-code] | sh deploy/install.sh <instance> uninstall | sh deploy/install.sh <instance> --keep | sh deploy/install.sh <instance> [--source <dir> | --kit <kit.tar.gz> [--kit-sha256 <sha256>]] [--draft <file>] [--offline <bun zip> [<SHASUMS256.txt>]] [--mirror <https base url>] [--source-digest <sha256>] [-- <init flags>]'
}

main() {
  PATH=$HANDOVER_PATH
  export PATH
  umask 077
  refuse_host "$(id -u)" "$(uname -s)"
  [ $# -ge 1 ] || usage
  one_line_command "$0" "$@"
  INVOCATION=$(invocation_text "$(pwd -P)" "$0" "$@") || exit 3
  RERUN_TEXT=$(rerun_text "$(pwd -P)" "$0" "$@") || exit 3
  INSTANCE=$1
  shift
  printf '%s\n' "$INSTANCE" | grep -Eq "$INSTANCE_RE" || die "instance '$INSTANCE' must match $INSTANCE_RE"
  case "${1-}" in
    apply | check | uninstall)
      if [ "$1" = check ] && [ "${2-}" = --exit-code ] && [ $# -eq 2 ]; then
        provision_verb check --exit-code
      fi
      [ $# -eq 1 ] || die "$1 takes nothing after it$([ "$1" != check ] || echo ' but --exit-code'): sh $0 $INSTANCE $1"
      provision_verb "$1"
      ;;
  esac
  if [ "${1-}" = --keep ]; then
    [ $# -eq 1 ] || die "--keep takes nothing after it: sh $0 $INSTANCE --keep"
    keep_verb
  fi
  SOURCE='' DRAFT='' OFFLINE='' OFFLINE_SUMS='' MIRROR='' DIGEST_GIVEN='' KIT='' KIT_SHA_GIVEN='' KIT_FILE=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --source) [ $# -ge 2 ] || usage; SOURCE=$2; shift 2 ;;
      --kit) [ $# -ge 2 ] || usage; KIT=$2; shift 2 ;;
      --kit-sha256) [ $# -ge 2 ] || usage; KIT_SHA_GIVEN=$2; shift 2 ;;
      --draft) [ $# -ge 2 ] || usage; DRAFT=$2; shift 2 ;;
      --offline)
        [ $# -ge 2 ] || usage
        OFFLINE=$2
        shift 2
        if [ $# -gt 0 ]; then
          case "$1" in
            -*) ;;
            *) OFFLINE_SUMS=$1; shift ;;
          esac
        fi
        ;;
      --mirror) [ $# -ge 2 ] || usage; MIRROR=$2; shift 2 ;;
      --source-digest) [ $# -ge 2 ] || usage; DIGEST_GIVEN=$2; shift 2 ;;
      --) shift; break ;;
      *) usage ;;
    esac
  done
  # what remains in "$@" are the operator's init flags; the hand-over flags are ours alone
  for _arg in "$@"; do
    case " $HANDOVER_FLAGS " in *" $_arg "*) die "$_arg is set by install.sh itself, not after --" ;; esac
  done
  # `--abort` before anything about a source or Bun: it forgets the kept answers in this shell,
  # whatever the run state (a first run that failed has no kept install.sh). Init never ran here: nothing
  # is created. Otherwise under the instance's install lock, so never under a running init.
  for _arg in "$@"; do
    [ "$_arg" = --abort ] || continue
    abort_alone "$SOURCE$KIT$KIT_SHA_GIVEN$DRAFT$OFFLINE$OFFLINE_SUMS$MIRROR$DIGEST_GIVEN" "$@"
    abort_kept_answers "$INIT_BASE/$INSTANCE"
    exit 0
  done
  QUESTIONS=
  for _arg in "$@"; do
    [ "$_arg" != --questions ] || QUESTIONS=1
  done
  # What the kit's or the source's confirmation says the code does: --questions runs it as root too
  # (so it is still asked), only to list the questions — and the run changes nothing (C9 #7).
  AS_ROOT='will run as root'
  [ -z "$QUESTIONS" ] ||
    AS_ROOT='will run as root to list the questions; it changes nothing on this host (what it stages is removed when it ends)'
  if [ -n "$KIT" ]; then
    [ -z "$SOURCE" ] || die '--kit and --source are exclusive (the kit IS the source)'
    [ -z "$DRAFT" ] || die '--kit carries its draft: drop --draft (or build a new kit from the draft you want)'
    [ -z "$DIGEST_GIVEN" ] || die '--source-digest is for --source; a kit is confirmed by --kit-sha256'
  fi
  [ -z "$KIT_SHA_GIVEN" ] || [ -n "$KIT" ] || die '--kit-sha256 needs --kit'
  if [ -n "$KIT_SHA_GIVEN" ] && ! printf '%s\n' "$KIT_SHA_GIVEN" | grep -Eqx '[0-9a-f]{64}'; then
    die '--kit-sha256 must be 64 lowercase hex (the sha256 the work host printed)'
  fi
  if [ -z "$SOURCE" ] && [ -z "$KIT" ] && { [ -n "$OFFLINE" ] || [ -n "$MIRROR" ] || [ -n "$DIGEST_GIVEN" ]; }; then
    die '--offline, --mirror and --source-digest need --source or --kit (a re-run installs no Bun)'
  fi

  for _musl in /lib/ld-musl-*; do
    [ -e "$_musl" ] && die "musl libc ($_musl): no supported Bun build"
  done
  FAMILY=$(family_of /etc/os-release) || exit 3
  refuse_kernel "$(uname -r)"
  _tools='unzip sha256sum stat find readlink runuser setsid flock timeout'
  [ -n "$OFFLINE" ] || _tools="curl $_tools"
  [ -z "$KIT" ] || _tools="$_tools tar gzip"
  for _t in $_tools; do
    command -v "$_t" >/dev/null 2>&1 || die "missing '$_t': $(pkg_hint "$FAMILY")"
  done
  resolve_sha256
  if [ -e /sys/fs/selinux/enforce ]; then
    _ctx=$(id -Z 2>/dev/null)
    _type=$(printf '%s' "$_ctx" | cut -d: -f3)
    [ "$_type" = unconfined_t ] || die "run install.sh from an unconfined root shell (\`id -Z\` shows $_ctx)"
  fi

  STATE=$INIT_BASE/$INSTANCE
  STAGE=$STATE/$STAGE_DIR_NAME
  [ -n "$SOURCE" ] || [ -n "$KIT" ] || read_declared_paths
  if [ -z "$DRAFT" ] && [ -z "$KIT" ] && [ ! -f "/etc/dedalo_publication_host/$INSTANCE.json" ]; then
    die "first run: give the draft with --draft <file>"
  fi

  # The state dir and its lock, taken again while a --questions run that made them is ending
  # (review10 #6): it removes them under this run (they were its own), never after this run holds
  # the lock. What THIS run's own mkdir made (any turn) is recorded for --questions.
  _made_base=
  _made_state=
  _turn=0
  while :; do
    if root_dir "$INIT_BASE"; then
      [ -z "$ROOT_DIR_MADE" ] || _made_base=1
      if root_dir "$STATE"; then
        [ -z "$ROOT_DIR_MADE" ] || _made_state=1
        take_install_lock "$STATE" && break
      fi
    fi
    _turn=$((_turn + 1))
    [ "$_turn" -lt 3 ] ||
      die "$STATE or its install lock went away $_turn times as this run took it (runs of this instance starting and ending together): run install.sh again"
  done
  [ -z "$QUESTIONS" ] || questions_arm "$STATE" "$_made_base" "$_made_state" "$HOLD_LOCK_MADE"
  if [ -n "$QUESTIONS" ]; then
    STAGE=$STATE/$QUESTIONS_STAGE_PREFIX$$
    if [ -e "$STAGE" ] || [ -L "$STAGE" ]; then die "$STAGE is in the way (no run of this instance is running): remove it, then ask again"; fi
    mkdir -m 0700 "$STAGE" || die "cannot create $STAGE"
    Q_STAGE=$STAGE
    BUN_HOME=$STAGE/home
    mkdir -m 0700 "$BUN_HOME" || die "cannot create $BUN_HOME"
  else
    root_dir "$STAGE" || die "cannot create $STAGE"
    rm -rf "$STAGE" || die "cannot clear $STAGE"
    mkdir -m 0700 "$STAGE" || die "cannot create $STAGE"
  fi
  if ! : >"$STAGE/$EMPTY_BUNFIG_NAME" || ! chmod 0600 "$STAGE/$EMPTY_BUNFIG_NAME"; then die 'cannot write the empty bunfig'; fi
  if ! printf '%s\n' "$INVOCATION" >"$STAGE/$INVOCATION_NAME" || ! chmod 0600 "$STAGE/$INVOCATION_NAME"; then die 'cannot write the invocation'; fi
  # the re-run command, whole: written aside and renamed over the name (never a half-written file
  # under it); the stage was made by this run, so no earlier run's file is there to stand for it
  _rerun_args=$STAGE/.$RERUN_ARGS_NAME.$$
  if ! printf '%s\n' "$RERUN_TEXT" >"$_rerun_args" || ! chmod 0600 "$_rerun_args" || ! mv -f "$_rerun_args" "$STAGE/$RERUN_ARGS_NAME"; then
    rm -f "$_rerun_args"
    die 'cannot write the re-run command'
  fi

  if [ -n "$DRAFT" ]; then
    if [ -L "$DRAFT" ] || [ ! -f "$DRAFT" ]; then die "--draft $DRAFT must be a regular file (not a symlink)"; fi
    _meta=$(stat -c '%u %a' "$DRAFT")
    [ "${_meta%% *}" = 0 ] || die "--draft $DRAFT must be root-owned"
    _go=$(printf '%s' "${_meta#* }" | sed 's/.*\(..\)$/\1/')
    case "$_go" in [0145][0145]) ;; *) die "--draft $DRAFT is group- or other-writable" ;; esac
    if ! cp "$DRAFT" "$STAGE/draft.json" || ! chmod 0600 "$STAGE/draft.json"; then die 'cannot copy the draft'; fi
  fi

  if [ -n "$KIT" ]; then
    if [ -L "$KIT" ] || [ ! -f "$KIT" ]; then die "--kit $KIT must be a regular file (not a symlink)"; fi
    # The kit as the operator named it, absolute (init runs from the stage): once the install
    # converged init offers to remove THIS file — and only while it still hashes to KIT_SHA.
    KIT_FILE=$(cd "$(dirname "$KIT")" && pwd -P)/$(basename "$KIT") || die "cannot resolve $KIT"
    printf '%s\n' "$KIT_FILE" | grep -Eq "$SAFE_PATH_RE" || die "--kit $KIT resolves to a path init cannot take ($KIT_FILE)"
    # The hash is taken of root's OWN copy: what is verified is what is read.
    _kitcopy=$STAGE/kit.tar.gz
    cp "$KIT" "$_kitcopy" || die "cannot copy $KIT"
    KIT_SHA=$(sha_of "$_kitcopy")
    if [ -n "$KIT_SHA_GIVEN" ]; then
      [ "$KIT_SHA_GIVEN" = "$KIT_SHA" ] ||
        nothing_ran "the kit $KIT has sha256 $KIT_SHA, not the --kit-sha256 $KIT_SHA_GIVEN the work host printed: refusing it (nothing was extracted)"
    elif [ -t 0 ] && [ -t 1 ]; then
      confirm_terminal "Kit $KIT (sha256 $KIT_SHA): compare it with the sha256 the work host printed. Its code $AS_ROOT. Continue? [y/N] " 'nothing was extracted' ||
        declined 'nothing was extracted'
    else
      nothing_ran "not a terminal: confirm the kit with --kit-sha256 <the sha256 the work host printed> (this file is $KIT_SHA)"
    fi
    tar -tzf "$_kitcopy" >"$STAGE/kit.list" || die 'the kit is not a gzip-compressed tar archive'
    kit_names_ok "$STAGE/kit.list"
    tar -tvzf "$_kitcopy" >"$STAGE/kit.vlist" || die 'the kit is not a gzip-compressed tar archive'
    kit_types_ok "$STAGE/kit.vlist"
    mkdir -m 0700 "$STAGE/kit" || die 'cannot create the kit stage'
    tar -xzf "$_kitcopy" -C "$STAGE/kit" --no-same-owner --no-same-permissions || die 'tar could not extract the kit'
    verify_kit "$STAGE/kit"
    kit_unreleased_notice "$STAGE/kit" "$KIT"
    mv "$STAGE/kit/$KIT_SOURCE_DIR" "$STAGE/source" || die 'cannot stage the kit source'
    if ! cp "$STAGE/kit/$KIT_DRAFT_NAME" "$STAGE/draft.json" || ! chmod 0600 "$STAGE/draft.json"; then die "cannot stage the kit's draft"; fi
    DRAFT=$KIT
    rm -rf "$STAGE/kit" "$STAGE/kit.list" "$STAGE/kit.vlist" "$_kitcopy" || die 'cannot clear the kit stage'
    printf 'kit %s: sha256 %s, MANIFEST verified\n' "$KIT" "$KIT_SHA"
  fi

  if [ -n "$SOURCE" ]; then
    [ -d "$SOURCE" ] || die "--source $SOURCE is not a directory"
    SOURCE=$(cd "$SOURCE" && pwd -P) || die "cannot enter $SOURCE"
    mkdir -m 0700 "$STAGE/source" || die 'cannot create the staged source'
    for _entry in $SOURCE_MANIFEST; do
      _path=${_entry%:*}
      _kind=${_entry##*:}
      if [ ! -e "$SOURCE/$_path" ] && [ ! -L "$SOURCE/$_path" ]; then
        case " $SOURCE_OPTIONAL " in *" $_path "*) continue ;; esac
        die "the source lacks $_path"
      fi
      mkdir -p "$STAGE/source/$(dirname "$_path")" || die "cannot stage $_path"
      if [ "$_kind" = tree ]; then
        if [ -L "$SOURCE/$_path" ] || [ ! -d "$SOURCE/$_path" ]; then die "$_path must be a real directory"; fi
        mkdir -m 0700 "$STAGE/source/$_path" || die "cannot stage $_path"
        for _child in "$SOURCE/$_path"/* "$SOURCE/$_path"/.[!.]* "$SOURCE/$_path"/..?*; do
          [ -e "$_child" ] || [ -L "$_child" ] || continue
          _rel=$_path/${_child##*/}
          case " $SOURCE_EXCLUDES " in *" $_rel "*) continue ;; esac
          cp -RP "$_child" "$STAGE/source/$_path/" || die "cannot copy $_rel"
        done
      else
        if [ -L "$SOURCE/$_path" ] || [ ! -f "$SOURCE/$_path" ]; then die "$_path must be a regular file"; fi
        cp -P "$SOURCE/$_path" "$STAGE/source/$_path" || die "cannot copy $_path"
      fi
    done
  fi

  if [ -n "$SOURCE" ] || [ -n "$KIT" ]; then
    check_tree "$STAGE/source"
    chown -R root:root "$STAGE/source" || die 'cannot chown the staged source'
    chmod -R u=rwX,go=rX,-s "$STAGE/source" || die 'cannot chmod the staged source'

    DIGEST=$(tree_digest "$STAGE/source") || exit 3
  fi

  if [ -n "$SOURCE" ]; then
    # the checkout's git facts, asked as its owner OUTSIDE root's session (as_source_owner)
    source_git_line "$(stat -c '%U' "$SOURCE")" "$SOURCE"
    if [ -t 0 ] && [ -t 1 ]; then
      confirm_terminal "Code from $SOURCE (digest $DIGEST) $AS_ROOT. Continue? [y/N] " 'nothing was run' || declined 'nothing was run'
    else
      [ "$DIGEST_GIVEN" = "$DIGEST" ] || nothing_ran "not a terminal: confirm the source with --source-digest $DIGEST"
    fi
  fi

  if [ -n "$SOURCE" ] || [ -n "$KIT" ]; then
    PIN=$(cat "$STAGE/source/.bun-version")
    if [ "$(wc -l <"$STAGE/source/.bun-version" | tr -d ' ')" -gt 1 ] || ! printf '%s\n' "$PIN" | grep -Eq "$PIN_RE"; then
      die ".bun-version '$PIN' is not <major>.<minor>.<patch>"
    fi
    ASSET=$(pick_asset "$(uname -m)" /proc/cpuinfo) || exit 3
    mkdir -m 0700 "$STAGE/bun" || die 'cannot create the Bun stage'
    ZIP=$STAGE/bun/$ASSET.zip
    SUMS=$STAGE/bun/SHASUMS256.txt
    if [ -n "$OFFLINE" ]; then
      cp "$OFFLINE" "$ZIP" || die "cannot copy $OFFLINE"
      if [ -n "$OFFLINE_SUMS" ]; then cp "$OFFLINE_SUMS" "$SUMS" || die "cannot copy $OFFLINE_SUMS"; else SUMS=-; fi
    else
      BASE=${MIRROR:-$BUN_RELEASE_BASE}
      case "$BASE" in https://*) ;; *) die '--mirror must start with https://' ;; esac
      fetch_https "$BASE/bun-v$PIN/$ASSET.zip" "$ZIP" 200000000 "$BUN_ZIP_MAX_S"
      fetch_https "$BASE/bun-v$PIN/SHASUMS256.txt" "$SUMS" 1000000 "$BUN_SUMS_MAX_S"
    fi
    verify_bun "$ZIP" "$SUMS" "$ASSET" "$PIN" "$STAGE/source/.bun-sha256" "$STAGE/bun"
    BUNX=$STAGE/bun/bun
    ENTRY=$STAGE/source/$ENTRY_REL
    [ -z "$KIT" ] || set -- --kit-file "$KIT_FILE" --kit-digest-confirmed "$KIT_SHA" "$@"
    [ "$SUMS" = - ] || set -- --bun-sums "$SUMS" "$@"
    set -- --source "$STAGE/source" --source-digest-confirmed "$DIGEST" --bun-archive "$ZIP" "$@"
  else
    installed_trusted
    BUNX=$BUN
    ENTRY=$AGENT/src/provision/cli.ts
  fi
  [ -z "$DRAFT" ] || set -- --draft "$STAGE/draft.json" "$@"

  cd "$STAGE" || die "cannot enter $STAGE"
  # the staged window holds past the gate, until init takes the rule over (STAGED_HOLD, staged_handover)
  STAGED_HOLD=1
  fapolicyd_gate "$BUNX" "$ENTRY" "$STAGE/$EMPTY_BUNFIG_NAME" "$INSTANCE" "$STAGE"
  # --config=<file> ONLY: measured on bun 1.4.2, `-c <file>` takes <file> as the ENTRY (nothing
  # of ours runs) and `-c=<file>` still loads $cwd/bunfig.toml (a preload there runs) — only the
  # long form replaces the cwd bunfig. tests/init_install_sh.test.ts pins this spelling; the --questions
  # child's env, flags and bunfig are measured as init receives them (init_install_sh_questions.test.ts).
  if [ -n "$QUESTIONS" ]; then
    # --questions: init lists the questions as a CHILD, so this shell outlives it to undo what the
    # run made (questions_undo, on EXIT); the status is init's.
    # shellcheck disable=SC2086 # BUN_HANDOVER_FLAGS is a constant list of flags
    env -i PATH=$HANDOVER_PATH HOME="$BUN_HOME" LC_ALL=C \
      "$BUNX" $BUN_HANDOVER_FLAGS --config="$STAGE/$EMPTY_BUNFIG_NAME" "$ENTRY" init "$INSTANCE" "$@"
    exit $?
  fi
  # the staged window held (a rule of this run in rules.d): init as a child, never exec
  [ -z "$STAGED_RULES" ] || staged_handover "$BUNX" "$ENTRY" "$STAGE/$EMPTY_BUNFIG_NAME" "$INSTANCE" "$@"
  # shellcheck disable=SC2086 # BUN_HANDOVER_FLAGS is a constant list of flags
  exec env -i PATH=$HANDOVER_PATH HOME=/root LC_ALL=C \
    "$BUNX" $BUN_HANDOVER_FLAGS --config="$STAGE/$EMPTY_BUNFIG_NAME" "$ENTRY" init "$INSTANCE" "$@"
}

if [ "${1:-}" = --lib ]; then
  resolve_sha256
else
  main "$@"
fi
# dedalo-publication-host install.sh: end of file

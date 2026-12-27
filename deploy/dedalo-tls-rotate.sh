#!/usr/bin/env bash
#
# TLS ROTATION AND RENEWAL — issue, replace or renew the local certificate
# authority and the site certificate of an install (container OR native),
# without reinstalling anything.
#
# WHY THIS EXISTS (audit 2026-08-26, OPS-01). Until that change the container
# build context carried `deploy/certs/` into the image: `Dockerfile` was
# `COPY . .` and `.dockerignore` named neither the certificate directory nor
# `.dedalo.env`. Any image built on a host that ran the installer with the
# local-CA option therefore contains `dedalo-local-ca.key` — the private key of
# a certificate authority the operator was instructed to install into the
# Trusted Root store of EVERY computer that uses Dédalo. Whoever holds that key
# can mint a browser-trusted certificate for ANY hostname on all of those
# workstations. The build context is now deny-all and the COPY is narrowed
# (deploy/build_context.ts), but a key that has ALREADY travelled inside an
# image is compromised and stays compromised: it must be replaced, and the old
# CA must be REMOVED from every trust store it was installed in. That is what
# `--mode local-ca` on an existing install is for. See engineering/PRODUCTION.md §13.
#
# It is also the ONE generator of local-CA material, for BOTH install routes:
# the docker route's stack_tls step and the native (production) route's TLS
# step call it for the first issue, and the native route's renewal timer calls
# `--mode renew`, so the certificate an install gets, a rotation gets and a
# renewal gets are produced by the same code (no second generator anywhere —
# build_context_secret_tripwire H).
#
# THE AUTHORITY IS NAME-CONSTRAINED, AND ITS ROOT KEY DOES NOT SURVIVE THE ISSUE
# (2026-10-16). The authority workstations trust (`dedalo-local-ca.pem`) and
# the issuing authority under it (`dedalo-issuing-ca.pem`, whose key stays on
# the server to sign renewals) both carry
#   nameConstraints = critical, permitted;DNS:<each name>, permitted;IP:<each ip>/32,
#                     excluded;DNS:.<each name>   (exact names — see EXACT NAMES)
# (plus localhost and 127.0.0.1; a leaf names 127.0.0.1 only when it was asked for) and
#   extendedKeyUsage = serverAuth
# (the name types the constraint does not list — e-mail, the subject DN — would
# otherwise stay open: see write_config). A leaked key on the server can then
# mint a certificate only for this install's own names and only for a web
# server — never for a bank, a mail provider, signed mail or signed code. Two tiers, not one, because constraints on a
# TRUST ANCHOR are OPTIONAL in RFC 5280 (§6.1: "implementations are free to
# process or ignore" anchor information) and client support is uneven:
#   - enforced on the anchor: OpenSSL (`openssl verify`, error 47 "permitted
#     subtree violation" — measured by the gate, not assumed), Firefox/NSS
#     (mozilla::pkix), Chromium/Chrome/Edge >= 112 on every platform (Edge's
#     EnforceLocalAnchorConstraintsEnabled policy page: "From Microsoft Edge
#     112, such constraints in certificates loaded from the platform
#     certificate store will now be enforced"; the opt-out was removed in 128);
#   - NOT reliably enforced on the anchor: Apple's system verifier (Safari,
#     curl linked against Secure Transport) — reported ignoring constraints on
#     a Keychain-trusted root (recursecenter/ca-tools README; alexsci.com
#     "name-non-constraint", 2023).
# Constraints on an INTERMEDIATE are mandatory path-validation processing
# (RFC 5280 §6.1.4 (g)), honoured by every verifier above, Apple's included —
# so the key that lives on the server is the issuing CA's, constrained where
# every client checks; the ROOT key is generated in a private staging
# directory, signs the issuing CA once, and is deleted before this script exits.
# Nobody — not this server, not a thief — can sign with the root again. The
# price: adding a name means a NEW authority (re-trusted on each workstation),
# because only the root could certify a wider issuing CA.
#
# EXACT NAMES, NOT SUBTREES. A DNS constraint alone permits the name AND every
# name below it (RFC 5280 §4.2.1.10: "zero or more labels" added on the left),
# so `permitted;DNS:museo.lan` would let a stolen issuing key certify
# `mail.museo.lan`, `nas.museo.lan`, `x.localhost`. Each DNS name is therefore
# also written as `excluded;DNS:.<name>`: a LEADING-DOT dNSName constraint
# matches only names BELOW it, never the name itself, and an excluded match
# overrides a permitted one — so the authority certifies exactly its list.
# The leading dot is outside RFC 5280's dNSName text (it defines it for URIs
# and mail), so every verifier we rely on was READ, not assumed (2026-10-16):
#   - OpenSSL x509/v3_ncons.c nc_dns, and LibreSSL: measured by the gate
#     (tls_local_ca_native A: a sub.<name> and an x.localhost leaf REFUSED,
#     the names themselves accepted);
#   - Firefox/NSS lib/mozpkix/lib/pkixnames.cpp: "a leading '.' is legal and
#     means the same thing as when the '.' is omitted, EXCEPT that a presented
#     identifier equal … to the name constraint is not matched";
#   - Chromium/Chrome/Edge (BoringSSL pki/name_constraints.cc DNSNameMatches):
#     "If dNSName constraint starts with a dot, only subdomains should match";
#     IsPermittedDNSName checks every excluded name first;
#   - Apple trustd trust/trustd/nameconstraints.c (SecDNSNameConstraintsMatch):
#     a leading-dot constraint skips the label check and needs a longer name;
#   - Windows CryptoAPI: no public source; Wine's crypt32 chain.c
#     dns_name_matches (its reimplementation) needs a strictly longer name.
# A verifier that ignored the dot rule would only fall back to the subtree
# behaviour above (never refuse the install's own name), because `.<name>` can
# never equal `<name>`. Hence a name may not lie under another listed name
# (`museo.lan` + `dedalo.museo.lan`): the exclusion would refuse the second —
# normalise_names refuses that list, and so does the installer's validator.
#
# AN IP ADDRESS SHUTS OTHER DÉDALO SERVERS OUT (measured 2026-12-25, Bun 1.4.5). BoringSSL, the TLS
# library of the runtime every Dédalo server calls others with, supports no name
# constraint on an IP address: when an authority of the chain carries one AND the
# certificate names an IP address, it refuses the chain (UNSUPPORTED_CONSTRAINT_TYPE),
# trusted or not. A certificate of DNS names only is accepted. So 127.0.0.1 is in the
# authority's list (without an IP entry every IP address would be allowed) but in the
# certificate only when asked for with --host (owner 2026-12-25); one issued before that
# loses it at its next renewal. The browsers' verifiers above and curl are not affected. A
# server that others call (code, ontology) at an IP address needs a certificate from another
# authority (--mode existing): docs/install/troubleshooting.md.
#
# Existing (pre-2026-10-16) single-tier, UNCONSTRAINED authorities keep
# working: `--mode renew` re-issues their leaf from `dedalo-local-ca.key` as
# before. The next `--mode local-ca` rotation replaces them with a constrained
# two-tier one (and the operator re-trusts, as for any rotation).
#
# USAGE
#   deploy/dedalo-tls-rotate.sh --mode local-ca --host dedalo.local [--host 192.168.1.20 …]
#   deploy/dedalo-tls-rotate.sh --mode renew [--force] [--renew-days 30]
#   deploy/dedalo-tls-rotate.sh --mode existing --cert /path/fullchain.pem --key /path/privkey.pem
#   deploy/dedalo-tls-rotate.sh --mode migrate [--check]
#
#   --check                migrate: only say whether it would be accepted (exit 0) or
#                          refused (exit 1, the same sentence); nothing is changed
#   --host <name|ipv4>     an address staff type in the browser; repeatable
#                          (--address is the same option). The first one is the
#                          certificate's subject; every one is in the SAN list
#                          and in the authority's permitted names.
#   --dir <path>           certificate directory (default: deploy/certs; REQUIRED
#                          with --reload systemd — the native layout names it)
#   --reload <how>         docker (default: `nginx -s reload` inside the stack),
#                          systemd (`systemctl reload <unit>` of the HOST web
#                          server — never docker), none. nginx counts as reloaded only
#                          once it has started new worker processes (up to 30 s)
#   --unit <name>          the systemd unit with --reload systemd: nginx | apache2 | httpd
#   --compose-file <path>  stack to reload with --reload docker (default: docker-compose.simple.yml)
#   --no-reload            the same as --reload none (the gates and dry runs use this)
#   --renew-days <n>       renew: re-issue when the certificate expires within n days (default 30)
#   --force                renew: re-issue now, whatever the expiry
#   --quiet                no operator epilogue (the installer prints its own)
#   --key-group <group>    the site key root:<group> 0640 instead of root 0600 —
#                          applied on EVERY run (a renewal with nothing to renew
#                          included). For a host web server that loads the
#                          certificate in its unprivileged WORKERS: the native
#                          route's nginx catch-all picks a claimed IP address's
#                          certificate per handshake (ssl_certificate with
#                          variables). REMEMBERED in <dir>/dedalo-key-group, so
#                          a later run WITHOUT the flag (a rotation typed by
#                          hand, a renewal) keeps the access instead of putting
#                          the key back to 0600 and cutting the address off;
#                          delete that file to go back to 0600. Never given
#                          nor remembered: 0600, as always.
#
# EXIT: 0 done (or renew had nothing to do); 1 refused / failed: the pair served
# before is still served, with the authority that signed it (only a run stopped AFTER
# the new pair was switched in, a full disk for example, ends otherwise: the new pair and
# its new authority are then both in place, or the next run puts them there, and says
# so); 3 the new certificate is in place but the web server could not be
# reloaded (a renewal timer or cron job must show that as a failure) — with
# --reload docker or systemd. The obligation is remembered: every later run,
# even one with nothing to renew, retries the reload and exits 3 until it works.
#
# WHAT IT DOES NOT DO: it never touches the database password, the engine's
# `/private/.env`, or a Let's Encrypt certificate (that one renews itself and
# its key never enters the build context — it lives in a named volume). The
# procedure for a rotated DB password is in engineering/PRODUCTION.md §13.
#
# Portable to bash 3.2 (macOS docker hosts) and bash 5: no associative arrays,
# and an array that may be empty is expanded as ${a[@]+"${a[@]}"} — bash < 4.4
# treats "${a[@]}" of an empty array as unbound under `set -u`.

set -euo pipefail

MODE='' CERT_IN='' KEY_IN='' QUIET='false' RELOAD='docker' UNIT='' FORCE='false'
CHECK='false' RENEW_DAYS='30' CERT_DIR='' COMPOSE_FILE='docker-compose.simple.yml' KEY_GROUP=''
NAMES=()

# Lifetimes. 397 days: the leaf lifetime every current client accepts (Apple's
# limit for publicly-trusted leaves is 398; longer locally-trusted leaves are
# accepted today but are the first thing a platform tightens). The renewal
# timer re-issues it from the SAME authority, so a short leaf costs workstations
# nothing. The authorities live ten years; the issuing CA one day less than its
# root, so it never outlives what certifies it.
LEAF_DAYS=397
ROOT_DAYS=3650
ISSUING_DAYS=3649

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(dirname "$HERE")"

fail() { printf '\033[31m✖ %s\033[0m\n' "$*" >&2; exit 1; }
say()  { [ "$QUIET" = 'true' ] || printf '%s\n' "$*"; }

# One cleanup for every staging directory this run creates.
CLEANUP=()
cleanup() {
	local path
	# A rotation that ends early leaves the authority of the pair that is served.
	if [ "${LOCKED:-false}" = 'true' ] && [ -d "$NEXT_AUTHORITY" ]; then (settle_authority) || true; fi
	for path in ${CLEANUP[@]+"${CLEANUP[@]}"}; do rm -rf "$path"; done
	# Only this run's own lock (taken once the directory exists, below).
	if [ "${LOCKED:-false}" = 'true' ] && [ "$(readlink "$LOCK" 2>/dev/null)" = "$LOCK_ID" ]; then rm -f "$LOCK"; fi
}
trap cleanup EXIT

while [ $# -gt 0 ]; do
	case "$1" in
		--mode) MODE="${2-}"; shift 2 ;;
		--host|--address) NAMES+=("${2-}"); shift 2 ;;
		--cert) CERT_IN="${2-}"; shift 2 ;;
		--key) KEY_IN="${2-}"; shift 2 ;;
		--dir) CERT_DIR="${2-}"; shift 2 ;;
		--compose-file) COMPOSE_FILE="${2-}"; shift 2 ;;
		--reload) RELOAD="${2-}"; shift 2 ;;
		--unit) UNIT="${2-}"; shift 2 ;;
		--no-reload) RELOAD='none'; shift ;;
		--renew-days) RENEW_DAYS="${2-}"; shift 2 ;;
		--force) FORCE='true'; shift ;;
		--check) CHECK='true'; shift ;;
		--quiet) QUIET='true'; shift ;;
		--key-group) KEY_GROUP="${2-}"; shift 2 ;;
		*) fail "unknown argument: $1" ;;
	esac
done

# --- 0. Arguments -----------------------------------------------------------

case "$RELOAD" in
	docker|none) [ -z "$UNIT" ] || fail '--unit goes with --reload systemd only.' ;;
	systemd)
		# An allowlist, not a free string: the renewal timer runs this as root, and
		# the unit name reaches systemctl. Debian/Ubuntu ship apache2, EL httpd.
		case "$UNIT" in
			nginx|apache2|httpd) ;;
			*) fail '--reload systemd needs --unit nginx | apache2 | httpd (the host web server).' ;;
		esac
		[ -n "$CERT_DIR" ] || fail '--reload systemd needs --dir (the native install names its certificate directory).'
		# Checked BEFORE anything changes: without systemctl the reload below
		# would read as "not running" and a renewal would report success while
		# the web server kept serving the old certificate.
		command -v systemctl >/dev/null 2>&1 || fail '--reload systemd needs systemctl (this host has none).'
		;;
	*) fail '--reload is docker | systemd | none.' ;;
esac
[ -n "$CERT_DIR" ] || CERT_DIR="$REPO_ROOT/deploy/certs"

[ "$CHECK" != 'true' ] || [ "$MODE" = 'migrate' ] || fail '--check goes with --mode migrate only.'

# A group NAME (useradd's default pattern): it reaches chgrp, run as root by
# the renewal timer — never a free string.
KEY_GROUP_PATTERN='^[a-z_][a-z0-9_-]*$'
if [ -n "$KEY_GROUP" ] && ! [[ "$KEY_GROUP" =~ $KEY_GROUP_PATTERN ]]; then
	fail "--key-group takes a group name: $KEY_GROUP"
fi

case "$RENEW_DAYS" in
	''|*[!0-9]*) fail '--renew-days takes a whole number of days.' ;;
esac
[ "$RENEW_DAYS" -lt "$LEAF_DAYS" ] || [ "$MODE" != 'renew' ] || [ "$FORCE" = 'true' ] \
	|| say "Note: --renew-days $RENEW_DAYS is not shorter than the $LEAF_DAYS-day certificate — every run re-issues."

# A dotted quad with every octet 0-255. IPv6 is REFUSED rather than half
# handled: the authority's IP constraint is written per address family, and a
# family the constraint does not list must stay refused (gate: an IPv6 leaf is
# rejected), so supporting it is a deliberate change, not a pattern tweak.
is_ipv4() {
	local value="$1" octet rest
	case "$value" in *[!0-9.]*|.*|*.|*..*) return 1 ;; esac
	rest="$value."
	local count=0
	while [ -n "$rest" ]; do
		octet="${rest%%.*}"
		rest="${rest#*.}"
		[ -n "$octet" ] || return 1
		[ "${#octet}" -le 3 ] || return 1
		[ "$((10#$octet))" -le 255 ] || return 1
		count=$((count + 1))
	done
	[ "$count" -eq 4 ]
}

# A host name: letters, digits, hyphens; labels 1-63, never starting or ending
# with a hyphen; 253 at most. No wildcard — a `*` in a SAN on a constrained
# authority would be a second way to widen it.
DNS_LABEL='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
DNS_NAME="^${DNS_LABEL}(\\.${DNS_LABEL})*\$"
# A last label of digits only is never a host name (RFC 3696 §2): `300.1.1.1`
# is a mistyped address, and accepting it as a NAME would constrain the
# authority to a DNS name nobody can type instead of refusing.
is_dns_name() {
	[ "${#1}" -le 253 ] && [[ "$1" =~ $DNS_NAME ]] || return 1
	case "${1##*.}" in *[!0-9]*) return 0 ;; *) return 1 ;; esac
}

# Normalise and validate the requested names: lower case, deduplicated, in
# the order given (the first is the subject).
normalise_names() {
	local raw name seen wanted=()
	for raw in ${NAMES[@]+"${NAMES[@]}"}; do
		name="$(printf '%s' "$raw" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
		[ -n "$name" ] || fail '--host needs a value.'
		case "$name" in
			*:*) fail "IPv6 addresses are not supported for the local CA: $raw (use a name or an IPv4 address)." ;;
		esac
		if ! is_ipv4 "$name" && ! is_dns_name "$name"; then
			fail "Not a host name or IPv4 address: $raw"
		fi
		seen='false'
		local kept
		for kept in ${wanted[@]+"${wanted[@]}"}; do [ "$kept" != "$name" ] || seen='true'; done
		[ "$seen" = 'true' ] || wanted+=("$name")
	done
	# A name under another listed name (localhost included) cannot be served:
	# the authority excludes everything BELOW each DNS name (header, EXACT
	# NAMES), so the leaf would not verify. Refused before anything changes.
	local upper lower
	for upper in ${wanted[@]+"${wanted[@]}"} localhost; do
		is_ipv4 "$upper" && continue
		for lower in ${wanted[@]+"${wanted[@]}"}; do
			case "$lower" in
				*".$upper") fail "$lower lies under $upper: the local CA certifies each name exactly, never the names below it. Give staff names that are not inside one another." ;;
			esac
		done
	done
	NAMES=(${wanted[@]+"${wanted[@]}"})
}

case "$MODE" in
	local-ca)
		[ "${#NAMES[@]}" -gt 0 ] || fail 'local-ca mode needs --host (the name or IP staff type in the browser).'
		command -v openssl >/dev/null 2>&1 || fail 'openssl is required for the local-CA mode.'
		normalise_names
		;;
	renew)
		command -v openssl >/dev/null 2>&1 || fail 'openssl is required to renew.'
		normalise_names
		;;
	migrate)
		# Only the layout: a flat pair moved into a generation, the served directory made,
		# the leftovers of a killed run swept — nothing issued, nothing reloaded (the
		# image updater runs it before any compose call can mount deploy/certs/served).
		;;
	existing)
		if [ -z "$CERT_IN" ] || [ -z "$KEY_IN" ]; then fail 'existing mode needs --cert and --key.'; fi
		[ -f "$CERT_IN" ] || fail "No such file: $CERT_IN"
		[ -f "$KEY_IN" ] || fail "No such file: $KEY_IN"
		;;
	*) fail 'Usage: --mode local-ca --host <name> [--host …] | --mode renew | --mode existing --cert <file> --key <file> | --mode migrate' ;;
esac

STAMP="$(date -u '+%Y-%m-%dT%H%M%SZ')"
# Publications this run made (a generation's name carries the count).
PUBLISHED=0
# The authority workstations trust (its key is deleted at issue; a legacy
# single-tier install still has dedalo-local-ca.key and renews from it).
CA_CRT="$CERT_DIR/dedalo-local-ca.pem"
LEGACY_CA_KEY="$CERT_DIR/dedalo-local-ca.key"
LEGACY_CA_SRL="$CERT_DIR/dedalo-local-ca.srl"
# The issuing authority: its key signs every leaf and every renewal.
ISSUING_KEY="$CERT_DIR/dedalo-issuing-ca.key"
ISSUING_CRT="$CERT_DIR/dedalo-issuing-ca.pem"
ISSUING_SRL="$CERT_DIR/dedalo-issuing-ca.srl"
# A new authority between "made" and "in use" (settle_authority): the five files above and
# below, whole, waiting for the pair they signed to be served.
NEXT_AUTHORITY="$CERT_DIR/.dedalo-next-authority"
AUTHORITY_FILES='dedalo-local-ca.pem dedalo-issuing-ca.pem dedalo-issuing-ca.key dedalo-issuing-ca.srl dedalo-local-ca.names'
# The names the authority was constrained to — what a renewal re-issues for.
NAMES_FILE="$CERT_DIR/dedalo-local-ca.names"
# THE SERVED PAIR IS ONE GENERATION BEHIND ONE LINK (P3-18, 2026-12-20). The key and the
# certificate a web server reads live together in `served/gen-<stamp>-<pid>/`, reached
# through ONE relative link, `served/current`. A rotation or a renewal stages a whole
# generation beside the live one and then renames `current` over itself: that rename(2) is
# the only change to live state, so a reader (nginx starting or reloading, a handshake that
# loads the key) sees the old pair or the new pair — never a new key beside an old
# certificate, which is what two consecutive file renames left after a kill between them.
# Fixed names point through `current`: served/{privkey,fullchain}.pem (all the docker
# route's nginx mounts — the directory `served/`, never the authority's keys beside it) and
# the top-level privkey.pem / fullchain.pem -> served/… (what a native site names). Every
# link is RELATIVE, so it resolves identically on the host and inside a container mount.
SITE_KEY="$CERT_DIR/privkey.pem"
SITE_CRT="$CERT_DIR/fullchain.pem"
SERVED="$CERT_DIR/served"
CURRENT="$SERVED/current"
# The generation served before `current` — the one a failed publication flips back to, and
# never pruned (nor is `current`): only older ones are, and only after a publication verified.
PREVIOUS="$SERVED/previous"
# The site key's group, remembered from the run that gave --key-group (USAGE):
# the documented rotation command carries no such flag, and a rotation that
# put the key back to 0600 would leave nginx's workers unable to load it — the
# claimed IP address refused until the next timer run. Validated like the flag.
KEY_GROUP_FILE="$CERT_DIR/dedalo-key-group"
SUPPLIED_FILE="$CERT_DIR/dedalo-certificate-supplied" # serves_supplied_certificate
if [ -z "$KEY_GROUP" ] && [ -s "$KEY_GROUP_FILE" ]; then
	KEY_GROUP="$(head -n 1 "$KEY_GROUP_FILE")"
	[[ "$KEY_GROUP" =~ $KEY_GROUP_PATTERN ]] || fail "$KEY_GROUP_FILE does not hold a group name — fix or delete it."
fi

# The DIRECTORY permission is left alone on purpose: the shipped stacks
# bind-mount deploy/certs into the nginx container, and tightening a directory a
# running proxy reads is how a rotation takes a museum's HTTPS down. The KEY
# FILES carry the protection (600, below), which is what matters; a new
# directory is created under the caller's umask. A renewal never creates it:
# no directory means no authority, and that is a refusal, not an empty dir.
if [ "$MODE" != 'renew' ] && [ "$CHECK" != 'true' ]; then mkdir -p "$CERT_DIR"; fi

# ONE RUN AT A TIME PER DIRECTORY. Two overlapping runs (the renewal timer and an
# operator's rotation) would each switch `current`, and each one's verify would see the
# other's generation and switch back — to a generation the other already removed. The
# lock is a symbolic link whose target is the holder's pid: created in one step (`ln -s`
# fails when it exists) and read without a race. The protocol is the one of
# dedalo-tree-backup.sh and dedalo-image-lib.sh (RDA-1223), written out here because this
# script is installed alone:
#  - flock(1), where the host has it, is taken FIRST, on the certificate directory itself
#    (nothing is created for it), and the lock then reads `<pid>-flock`. Under the flock such
#    a lock is stale by construction: its run would still hold the flock. So a pid that a
#    power loss left behind and another program has since been given blocks no renewal.
#  - Any other lock is judged by its pid. `ps -p`, not `kill -0`: a holder of another
#    account must read as alive, never as dead.
#  - A dead lock is taken over by ONE run: whoever creates `<lock>.takeover` reads the lock
#    again and replaces it only when it still names the same dead run.
#  - docker runs with the descriptor closed (as in dedalo-image-lib.sh): a child that
#    outlived the run would hold the flock with nobody behind it.
docker() { (exec 9<&- && exec docker "$@"); }
LOCK="$CERT_DIR/.dedalo-tls-lock"
LOCK_ID="$$"
LOCKED='false'

lock_holder() { readlink "$LOCK" 2>/dev/null || true; }

# take_flock — status 1 only when another run holds the flock. No flock here, or a directory
# this account cannot open: status 0, and the pid decides.
take_flock() {
	command -v flock >/dev/null 2>&1 && [ -r "$CERT_DIR" ] || return 0
	exec 9<"$CERT_DIR" || return 0
	flock -n 9 || { exec 9<&-; return 1; }
	LOCK_ID="$$-flock"
}

# lock_alive <holder> — is the run a lock names still there?
lock_alive() {
	case "$1" in
		'') return 1 ;;
		*-flock) [ "$LOCK_ID" = "$$" ] || return 1 ;;
	esac
	ps -p "${1%-flock}" >/dev/null 2>&1
}

lock_refused() {
	fail "Another run (pid ${1%-flock}) is changing $CERT_DIR — nothing was done. Run again once it has finished. If no such run exists (after a power loss another program can have that number: ps -p ${1%-flock}), delete $LOCK and run again."
}

# take_over_lock <holder> — the dead run's lock replaced, by exactly one taker.
take_over_lock() {
	local mutex="$LOCK.takeover" taken='false'
	if [ "$LOCK_ID" != "$$" ] && [ -n "$(find "$mutex" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
		rmdir "$mutex" 2>/dev/null || true # its taker was killed: under the flock none is alive
	fi
	mkdir "$mutex" 2>/dev/null \
		|| fail "Another run is taking over the lock $LOCK of a run that ended — nothing was done. Run again. If $mutex is still there after a minute, delete it."
	if [ "$(lock_holder)" = "$1" ]; then
		rm -f "$LOCK"
		if ln -s "$LOCK_ID" "$LOCK" 2>/dev/null; then taken='true'; fi
	fi
	rmdir "$mutex" 2>/dev/null || true
	[ "$taken" = 'true' ] || fail "Another run took the lock on $CERT_DIR at the same moment — nothing was done. Run again."
}

take_lock() {
	local holder
	[ -d "$CERT_DIR" ] || return 0
	take_flock || lock_refused "$(lock_holder)"
	holder="$(lock_holder)"
	if lock_alive "$holder"; then lock_refused "$holder"; fi
	if [ "$CHECK" = 'true' ]; then exec 9<&-; return 0; fi
	ln -s "$LOCK_ID" "$LOCK" 2>/dev/null || take_over_lock "$holder"
	LOCKED='true'
}
take_lock

# THE RELOAD OBLIGATION OUTLIVES THE RUN. Written before a run replaces the
# served files (unless the caller took the reload on, --reload none), removed
# only once the web server reloaded or was not running. Without it a failed
# reload is forgotten by the NEXT run: the leaf on disk is fresh, a renewal is
# a no-op that exits 0, the failed timer turns green, and the web server keeps
# serving the old leaf from memory until it expires. With it, every run retries
# the reload and exits 3 until it succeeds (gate: tls_local_ca_native D).
RELOAD_PENDING="$CERT_DIR/.dedalo-reload-pending"
mark_reload_pending() {
	[ "$RELOAD" = 'none' ] || : >"$RELOAD_PENDING"
}

# SWEEP STAGING LEFT BY A KILLED RUN. The EXIT trap removes this run's staging
# directory on every exit a shell can see — not on SIGKILL, an OOM kill or a
# power loss. An issue killed between creating the ROOT key and deleting it
# would leave that key in `.dedalo-tls.*` next to the certificates, and the
# root (pathlen 1) can sign a new, UNCONSTRAINED intermediate — which every
# workstation trusting the root would then honour. So every run removes them.
# Only directories older than ten minutes: a younger one may be a concurrent
# run's live staging (an issue takes seconds), and removing it mid-run could
# leave a key and a certificate that do not match (gate: tls_local_ca_native C).
if [ -d "$CERT_DIR" ] && [ "$CHECK" != 'true' ]; then
	while IFS= read -r stale; do
		[ -n "$stale" ] || continue
		rm -rf "$stale"
		printf 'Removed a staging directory left by an interrupted run: %s\n' "$stale" >&2
	done <<EOF
$(find "$CERT_DIR" -mindepth 1 -maxdepth 1 -type d -name '.dedalo-tls.*' -mmin +10 2>/dev/null)
EOF
fi

# A staging directory INSIDE the certificate directory: same filesystem, so the
# final `mv` is a rename (atomic), and private from its first byte. Sets STAGE
# (not printed: a command substitution is a subshell, and the cleanup list it
# appended to would be lost with it — the directory would outlive the run).
STAGE=''
new_stage() {
	STAGE="$(umask 077 && mktemp -d "$CERT_DIR/.dedalo-tls.XXXXXX")" || fail "Could not create a staging directory in $CERT_DIR."
	CLEANUP+=("$STAGE")
}

# --- The served pair: generations and the one link ---------------------------

# The generation a link names ('' when it is not a link).
gen_of() { readlink "$1" 2>/dev/null || true; }

# Make <link> a link to <target> with ONE rename(2) — over a link, or over a regular file
# (the migration of a flat install below). GNU mv says -T, BSD mv -h: "replace the link
# itself, never move into the directory it points at".
swap_link() {
	local target="$1" link="$2" next="$2.next.$$"
	rm -f "$next"
	ln -s "$target" "$next"
	if [ "$(uname -s)" = Linux ]; then mv -fT "$next" "$link"; else mv -fh "$next" "$link"; fi
}

# <link> names <target>, swapped in only when it does not already. LINKED counts the swaps
# (a caller flushes only what changed).
LINKED=0
ensure_link() {
	[ "$(gen_of "$2")" = "$1" ] || { swap_link "$1" "$2"; LINKED=$((LINKED + 1)); }
}

# fsync what was written — each named file and directory: Linux's sync takes them (coreutils
# and busybox); a BSD/macOS sync IGNORES every argument, --version included, and flushes the
# whole system (seconds on a busy disk — so it is never probed), so there perl's fsync(2)
# does it per path (perl ships in the base system); with neither, a plain sync — slower,
# never weaker. A publication flushes twice, around the switch, and once more only when a
# name changed.
if [ "$(uname -s)" = Linux ]; then
	FSYNC='gnu'
elif command -v perl >/dev/null 2>&1; then
	FSYNC='perl'
else
	FSYNC='all'
fi
flush() {
	case "$FSYNC" in
		gnu) sync -- "$@" ;;
		perl) perl -MIO::Handle -e 'for (@ARGV) { open(my $h, "<", $_) or die "$_: $!\n"; $h->sync or die "fsync $_: $!\n" }' -- "$@" ;;
		*) sync ;;
	esac
}

# The key is the certificate's — two non-empty public keys that are equal (an unreadable
# file answers nothing, and nothing never matches).
key_matches() {
	local from_crt
	from_crt="$(openssl x509 -in "$1" -noout -pubkey 2>/dev/null)" || return 1
	[ -n "$from_crt" ] && [ "$from_crt" = "$(openssl pkey -in "$2" -pubout 2>/dev/null)" ]
}

# THE OUTCOME, judged where a web server reads it: `current` names the new generation, the
# served names deliver exactly the staged bytes, and that key is that certificate's.
served_is() {
	local gen="$1" key="$2" crt="$3"
	[ "$(gen_of "$CURRENT")" = "$gen" ] \
		&& cmp -s "$key" "$SERVED/privkey.pem" && cmp -s "$crt" "$SERVED/fullchain.pem" \
		&& key_matches "$SERVED/fullchain.pem" "$SERVED/privkey.pem"
}

# GENERATIONS NOBODY SERVES. `unserved` (every run, before anything): a half-built
# generation (`.gen-*.partial`), one built but never flipped to (newer than `current`), and
# a link a kill left half-swapped (`*.next.<pid>`) — the leftovers of a killed run. `all`
# (only after a publication verified): also every older generation but `previous`.
# `current` and `previous` are never removed. Only past ten minutes, as for staging: a
# younger one may be a concurrent run's, mid-publication.
sweep_generations() {
	local which="$1" current previous path name
	[ -d "$SERVED" ] || return 0
	current="$(gen_of "$CURRENT")"
	previous="$(gen_of "$PREVIOUS")"
	while IFS= read -r path; do
		[ -n "$path" ] || continue
		name="${path##*/}"
		case "$name" in
			.gen-*.partial|*.next.*) ;;
			gen-*)
				if [ "$name" = "$current" ] || [ "$name" = "$previous" ]; then continue; fi
				if [ "$which" = unserved ] && [ -n "$current" ] && ! [[ "$name" > "$current" ]]; then continue; fi
				;;
			*) continue ;;
		esac
		rm -rf "$path"
		[ "$which" = all ] || printf 'Removed a generation left by an interrupted run: %s\n' "$path" >&2
	done <<EOF
$(find "$SERVED" -mindepth 1 -maxdepth 1 \( -type d \( -name 'gen-*' -o -name '.gen-*.partial' \) -o -type l -name '*.next.*' \) -mmin +10 2>/dev/null)
EOF
}

# PUBLISH <key> <certificate> AS THE SERVED PAIR. A whole generation is staged beside the
# live one (private until complete: key 0600 or 0640 to --key-group, certificate 0644,
# fsync'd), renamed into place, and only then is `current` flipped — the commit point,
# fsync'd on both sides. The outcome is verified THROUGH THE SERVED NAMES; a failure flips
# `current` back to the generation it named, which is still whole on disk. <reload>:
# `reload` when what is served changes (the obligation is written BEFORE the flip, so a run
# killed right after it reloads on the next run), `keep` for a migration that moves the
# same bytes.
publish_pair() {
	local key="$1" crt="$2" reload="$3" gen partial old was_previous
	if [ ! -d "$SERVED" ]; then
		mkdir "$SERVED"
		# Traversable: the web server's workers load the key per handshake on a claimed IP
		# address (--key-group). The names in it are public; the key file carries the
		# protection, as in the certificate directory.
		chmod 755 "$SERVED"
	fi
	# One name per PUBLICATION, not per run: a flat install's migration and the renewal
	# after it publish twice in one run, and a reused name would nest the second inside
	# the first — and its rollback would remove the generation being served.
	PUBLISHED=$((PUBLISHED + 1))
	gen="gen-$STAMP-$$-$PUBLISHED"
	partial="$SERVED/.$gen.partial"
	if [ -e "$SERVED/$gen" ] || [ -e "$partial" ]; then
		fail "$SERVED/$gen already exists — nothing was replaced."
	fi
	CLEANUP+=("$partial")
	(umask 077 && mkdir "$partial" && cp "$key" "$partial/privkey.pem")
	key_access "$partial/privkey.pem"
	cp "$crt" "$partial/fullchain.pem"
	chmod 644 "$partial/fullchain.pem"
	chmod 755 "$partial"
	mv "$partial" "$SERVED/$gen"
	ensure_link current/privkey.pem "$SERVED/privkey.pem"
	ensure_link current/fullchain.pem "$SERVED/fullchain.pem"
	old="$(gen_of "$CURRENT")"
	was_previous="$(gen_of "$PREVIOUS")"
	if [ -n "$old" ]; then swap_link "$old" "$PREVIOUS"; fi
	# BEFORE the switch, durable: the generation's bytes, its entry, the links beside it. (A
	# crash before this lands leaves at worst a generation nothing names — swept next run.)
	flush "$SERVED/$gen/privkey.pem" "$SERVED/$gen/fullchain.pem" "$SERVED/$gen" "$SERVED"
	if [ "$reload" = reload ]; then mark_reload_pending; fi
	swap_link "$gen" "$CURRENT"
	flush "$SERVED"
	if ! served_is "$gen" "$key" "$crt"; then
		# Back only from THIS run's switch, and only to a generation that still exists; the
		# generation removed is this run's own, never the one served before or `previous`.
		if [ "$(gen_of "$CURRENT")" = "$gen" ]; then
			if [ -n "$old" ] && [ -d "$SERVED/$old" ]; then swap_link "$old" "$CURRENT"; else rm -f "$CURRENT"; fi
			if [ -n "$was_previous" ] && [ -d "$SERVED/$was_previous" ]; then
				swap_link "$was_previous" "$PREVIOUS"
			else
				rm -f "$PREVIOUS"
			fi
			flush "$SERVED"
		fi
		if [ "$gen" != "$old" ] && [ "$gen" != "$was_previous" ] && [ "$(gen_of "$CURRENT")" != "$gen" ]; then
			rm -rf "${SERVED:?}/$gen"
		fi
		fail "The new key and certificate did not verify through $SERVED after the switch — the previous pair is served again${old:+ ($old)}. Nothing else in the served pair changed."
	fi
	link_site_names
	sweep_generations all
}

# The two top-level names, links to the served ones.
link_site_names() {
	LINKED=0
	ensure_link served/privkey.pem "$SITE_KEY"
	ensure_link served/fullchain.pem "$SITE_CRT"
	if [ "$LINKED" -gt 0 ]; then flush "$CERT_DIR"; fi
}

# --- The authority goes with the pair it signed -------------------------------
# Clients trust the authority on disk, and the renewal signs with it: it must always be the
# one that signed what is SERVED (RDA-378). The served link is one rename, the authority is
# five files, so they cannot switch in one step. The new authority therefore waits, whole,
# in NEXT_AUTHORITY while the pair is published, and settle_authority decides by the
# outcome: its certificate is served, so its files take their names; or it is not, so it is
# discarded and the authority in use was never touched. Every run asks first, and so does
# the exit of the run that made it: a run killed at any point is finished by the next.

# `openssl verify` trusting ONLY the -CAfile it is given (RDA-725). OpenSSL adds the host's
# own CA directory and store to it, and an operator is told to put the institution's root
# there: that institution's certificate then read as "signed by the local CA", and the
# renewal replaced it. Both defaults are found through SSL_CERT_DIR.
verify_only() {
	SSL_CERT_DIR=/nonexistent/dedalo SSL_CERT_FILE=/dev/null openssl verify "$@"
}

# Did <ca> sign <chain>'s certificate (through <untrusted>, when not empty)? Whatever its
# dates: an expired leaf is still its authority's, and "expired" (error 10) is then the only
# error `openssl verify` lists — it goes on past that one (OpenSSL and LibreSSL).
signed_by() {
	local ca="$1" chain="$2" untrusted="$3" args said
	args=(-CAfile "$ca")
	[ -z "$untrusted" ] || args+=(-untrusted "$untrusted")
	said="$(verify_only "${args[@]}" "$chain" 2>&1)" && return 0
	[ "$(grep -Eo 'error [0-9]+ at' <<<"$said" | sort -u)" = 'error 10 at' ]
}

# The waiting authority's files at their names — each a whole file in one rename, the copy
# removed last, so a run cut short here is simply done again. Status 1: not finished.
adopt_authority() {
	local name
	for name in $AUTHORITY_FILES; do
		cp -p "$NEXT_AUTHORITY/$name" "$CERT_DIR/.$name.next" || return 1
		mv -f "$CERT_DIR/.$name.next" "$CERT_DIR/$name" || return 1
	done
	rm -f "$LEGACY_CA_KEY" "$LEGACY_CA_SRL" "$SUPPLIED_FILE"
	link_site_names || return 1
	flush "$CERT_DIR" || return 1
	rm -rf "$NEXT_AUTHORITY"
}

settle_authority() {
	[ -d "$NEXT_AUTHORITY" ] || return 0
	command -v openssl >/dev/null 2>&1 \
		|| fail "openssl is required to finish the rotation an earlier run began ($NEXT_AUTHORITY)."
	if [ -s "$SERVED/fullchain.pem" ] && signed_by "$NEXT_AUTHORITY/dedalo-local-ca.pem" \
		"$SERVED/fullchain.pem" "$NEXT_AUTHORITY/dedalo-issuing-ca.pem"; then
		adopt_authority \
			|| fail "The new certificate is served, but the files of its authority could not be put in $CERT_DIR. They are kept in $NEXT_AUTHORITY: free some space and run any mode of this script again."
		printf 'A rotation cut short is finished: the site is served with a certificate of a NEW local CA, %s. Install it on every computer that uses Dédalo, or they will refuse the site.\n' "$CA_CRT" >&2
	else
		rm -rf "$NEXT_AUTHORITY"
		printf 'A rotation cut short was undone: the certificate and the local CA are the ones from before it.\n' >&2
	fi
}

# --- The archive of what a run replaces -----------------------------------------
# NEVER overwrite key material in place: a rotation must leave the operator
# able to put the working certificate back, and the OLD CA CERTIFICATE is
# what identifies the entry to delete from every trust store. The archive
# stays inside the certificate directory — gitignored, outside the build
# context and outside every release archive. Everything is archived by COPY: what is
# served, and the authority that signed it, stay in place until the new pair is served.
ARCHIVE=''
archive_dir() {
	local attempt=2
	if [ -z "$ARCHIVE" ]; then
		# The stamp has one-second resolution. Two rotations inside the same
		# second would land in the SAME directory and the second copy would
		# overwrite the first archive's files — losing key material silently,
		# which is the one thing this script must never do.
		ARCHIVE="$CERT_DIR/rotated-$STAMP"
		while [ -e "$ARCHIVE" ]; do
			ARCHIVE="$CERT_DIR/rotated-$STAMP-$attempt"
			attempt=$((attempt + 1))
		done
		mkdir -p "$ARCHIVE"
		chmod 700 "$ARCHIVE"
	fi
}
archive_files() {
	local path
	for path in "$@"; do
		[ -f "$path" ] || continue
		archive_dir
		(umask 077 && cp -L "$path" "$ARCHIVE/${path##*/}")
	done
}

# A FLAT INSTALL (before 2026-12-20): privkey.pem and fullchain.pem as FILES in the
# certificate directory. Their pair becomes a generation of its own, and only then is each
# name renamed into a link to the same bytes: every step serves the same pair, a run killed
# at any point is finished by the next one (this is idempotent), and a flat file is gone
# only once the served names verified to deliver its bytes. A pair that does not match (a
# renewal of before 2026-12-20 killed between its two renames, one file replaced by hand) is
# never served as a generation: `migrate` has nothing else to give and refuses it; every
# other mode publishes a pair of its own over it, archiving what was there (RDA-269).
FLAT_MISMATCH='false'
# <sentence> — a flat pair nothing can serve, as `migrate` refuses it.
flat_refusal() {
	printf '%s' "$SITE_KEY is not the key of $SITE_CRT — the pair cannot be served from $SERVED. Replace it: --mode existing --cert <file> --key <file> (your institution's certificate), --mode renew (when the local CA in that directory issued it), or --mode local-ca --host <name>. The pair there now is archived first."
}
flat_pair() {
	{ [ -f "$SITE_KEY" ] && [ ! -L "$SITE_KEY" ]; } || { [ -f "$SITE_CRT" ] && [ ! -L "$SITE_CRT" ]; }
}
flat_already_served() {
	cmp -s "$SITE_KEY" "$SERVED/privkey.pem" && cmp -s "$SITE_CRT" "$SERVED/fullchain.pem"
}
migrate_flat() {
	flat_pair || return 0
	if flat_already_served; then
		# Already a generation (a run killed while renaming the names): only the names remain.
		[ "$CHECK" = 'true' ] || link_site_names
	else
		command -v openssl >/dev/null 2>&1 || fail 'openssl is required to move a flat key and certificate into a generation.'
		if ! key_matches "$SITE_CRT" "$SITE_KEY"; then
			[ "$MODE" != 'migrate' ] || fail "$(flat_refusal)"
			FLAT_MISMATCH='true'
			return 0
		fi
		[ "$CHECK" != 'true' ] || return 0
		# A pair dropped over the served names replaces what is served: reload. The first
		# migration moves the bytes already served: nothing to reload.
		if [ -L "$CURRENT" ]; then publish_pair "$SITE_KEY" "$SITE_CRT" reload; else publish_pair "$SITE_KEY" "$SITE_CRT" keep; fi
	fi
	[ "$CHECK" = 'true' ] || say "The served key and certificate are now one generation in $SERVED."
}

# The site key's access: root 0600, or root:<KEY_GROUP> 0640 (--key-group).
# Applied to the STAGED key before it is moved in, so the served file never
# passes through a mode the web server's workers cannot read.
key_access() {
	if [ -n "$KEY_GROUP" ]; then
		chgrp "$KEY_GROUP" "$1" || fail "Could not give the group $KEY_GROUP the key $1."
		chmod 640 "$1"
	else
		chmod 600 "$1"
	fi
}

# Remember the group for the runs that will not repeat the flag (KEY_GROUP_FILE)
# — written only once the key carries it, so a refused run changes nothing.
remember_key_group() {
	if [ -n "$KEY_GROUP" ]; then
		printf '%s\n' "$KEY_GROUP" >"$KEY_GROUP_FILE"
		chmod 644 "$KEY_GROUP_FILE"
	fi
}

# The SAN list: every requested name + localhost. 127.0.0.1 only when requested: an IP
# address in the certificate shuts other Dédalo servers out (header).
# Browsers have ignored the legacy CN for years — a name missing from the SAN
# is rejected outright.
san_list() {
	local name out=''
	for name in "$@" localhost; do
		case ",$out," in *",DNS:$name,"*|*",IP:$name,"*) continue ;; esac
		if is_ipv4 "$name"; then out="$out${out:+,}IP:$name"; else out="$out${out:+,}DNS:$name"; fi
	done
	printf '%s' "$out"
}

# The authority's permitted subtrees: the same list and 127.0.0.1. localhost and 127.0.0.1
# are ALWAYS present, so the DNS and the IP type are both constrained — a type
# with no permitted entry would be UNCONSTRAINED (RFC 5280 §4.2.1.10), and an
# IPv4 /32 also refuses every IPv6 address (address length mismatch).
constraint_list() {
	local name out='' excluded='' seen=','
	for name in "$@" localhost 127.0.0.1; do
		case "$seen" in *",$name,"*) continue ;; esac
		seen="$seen$name,"
		if is_ipv4 "$name"; then
			out="$out${out:+,}permitted;IP:$name/255.255.255.255"
		else
			out="$out${out:+,}permitted;DNS:$name"
			excluded="$excluded,excluded;DNS:.$name"
		fi
	done
	# The exclusions make each DNS name exact (no name below it — header,
	# EXACT NAMES); IP entries are /32, exact already.
	printf '%s%s' "$out" "$excluded"
}

# BOTH authorities carry `extendedKeyUsage = serverAuth`: name constraints
# cover only the name TYPES they list (DNS and IP here). Every other type —
# rfc822Name (e-mail), directoryName (the subject DN) — stays UNCONSTRAINED
# (RFC 5280 §4.2.1.10), so without an EKU limit a leaked issuing key could
# still mint an S/MIME certificate for any mailbox, or a code-signing one with
# any publisher name, and Windows trusts an imported root for every purpose.
# An EKU on a CA certificate restricts the chain beneath it in Windows
# CryptoAPI, NSS and Chrome's verifier (the documented behaviour of each, not
# measured here) and in OpenSSL for S/MIME (`-purpose smimesign` fails —
# measured by tls_local_ca_native A). OpenSSL's `-purpose codesign` checks the
# leaf only, so code signing is held by the CryptoAPI rule; the gate asserts
# both authorities' EKU is exactly serverAuth. The e-mail type is not closed
# separately: without the emailProtection purpose in the chain, no client
# accepts such a certificate for mail.
#
# One openssl configuration for the whole issue: the three extension profiles.
# The subject always comes from -subj; the [ dn ] section is empty and there is
# no `prompt = no` — with it, LibreSSL (macOS's /usr/bin/openssl) takes the
# subject from the config and IGNORES -subj (measured: every certificate came
# out as the placeholder name).
write_config() {
	local file="$1" san="$2" constraints="$3"
	{
		printf '[ req ]\ndistinguished_name = dn\n[ dn ]\n'
		if [ -n "$constraints" ]; then
			printf '[ v3_root ]\nbasicConstraints = critical,CA:TRUE,pathlen:1\nkeyUsage = critical,keyCertSign,cRLSign\nextendedKeyUsage = serverAuth\nsubjectKeyIdentifier = hash\nnameConstraints = critical,%s\n' "$constraints"
			printf '[ v3_issuing ]\nbasicConstraints = critical,CA:TRUE,pathlen:0\nkeyUsage = critical,keyCertSign,cRLSign\nextendedKeyUsage = serverAuth\nsubjectKeyIdentifier = hash\nauthorityKeyIdentifier = keyid:always\nnameConstraints = critical,%s\n' "$constraints"
		fi
		printf '[ v3_leaf ]\nbasicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature,keyEncipherment\nextendedKeyUsage = serverAuth\nsubjectKeyIdentifier = hash\nauthorityKeyIdentifier = keyid,issuer\nsubjectAltName = %s\n' "$san"
	} >"$file"
}

# Issue a leaf for NAMES into <stage>/{privkey,leaf}.pem, signed by <ca crt> +
# <ca key>, serial file <srl>.
issue_leaf() {
	local stage="$1" ca_crt="$2" ca_key="$3" srl="$4" config="$5"
	openssl req -new -newkey rsa:2048 -nodes -keyout "$stage/privkey.pem" -out "$stage/leaf.csr" \
		-subj "/CN=${NAMES[0]}" -config "$config" 2>/dev/null \
		|| fail 'Could not create the server key.'
	openssl x509 -req -in "$stage/leaf.csr" -CA "$ca_crt" -CAkey "$ca_key" \
		-CAserial "$srl" -CAcreateserial -out "$stage/leaf.pem" -days "$LEAF_DAYS" -sha256 \
		-extfile "$config" -extensions v3_leaf 2>/dev/null \
		|| fail 'Could not sign the server certificate.'
}

# The chain must verify against the authority workstations trust — the outcome
# check, not a spelling check: with a constrained authority this is what
# refuses a name outside its list, BEFORE anything replaces a working
# certificate. And the key must be the certificate's.
verify_chain() {
	local chain="$1" key="$2" untrusted="$3" ca="${4:-$CA_CRT}" args
	args=(-purpose sslserver -CAfile "$ca")
	[ -z "$untrusted" ] || args+=(-untrusted "$untrusted")
	verify_only "${args[@]}" "$chain" >/dev/null 2>&1 || return 1
	[ "$(openssl x509 -in "$chain" -noout -pubkey 2>/dev/null)" = "$(openssl pkey -in "$key" -pubout 2>/dev/null)" ]
}

# Every run, first: the leftovers of a killed run, then a flat install moved to the
# generation layout — whatever the mode, and before the renewal reads the served leaf.
# First of all the rotation a killed run left half done (its pair may be the one served).
if [ "$CHECK" = 'true' ]; then
	migrate_flat
	say "The key and certificate in $CERT_DIR can be served from $SERVED."
	exit 0
fi
if [ -d "$CERT_DIR" ]; then
	settle_authority
	sweep_generations unserved
	migrate_flat
fi
if [ "$MODE" = 'migrate' ]; then
	if [ ! -d "$SERVED" ]; then
		mkdir "$SERVED"
		chmod 755 "$SERVED"
	fi
	say "$SERVED is the served key and certificate's directory."
	exit 0
fi

# THE CERTIFICATE OF AN OUTSIDE ISSUER (RDA-1650). `--mode existing` leaves a directory
# with no local CA, and the renewal timer of a local-CA install goes on calling
# `--mode renew` on it: a failure every day, whose remedy was a new local CA over the
# institution's certificate. So the switch records the certificate it published, and a
# renewal that finds exactly that one served has nothing to do. Anything else without a
# local CA is still a failure.
fingerprint_of() { openssl x509 -in "$1" -noout -fingerprint -sha256 2>/dev/null; }
serves_supplied_certificate() {
	local served
	[ -s "$SUPPLIED_FILE" ] && [ -s "$SITE_CRT" ] || return 1
	served="$(fingerprint_of "$SITE_CRT")" || return 1
	[ "$served" = "$(cat "$SUPPLIED_FILE")" ]
}

# Nothing to re-issue. The key's access is still this run's to keep (--key-group: an
# install that claims an IP address after the issue), and so is a reload an earlier run
# could not do: then it returns and the run goes on to it; else the run ends here. Never
# call it before `||`: set -e would be off inside, and a failed chmod would pass unseen.
nothing_to_issue() {
	if [ -n "$KEY_GROUP" ] && [ -f "$SITE_KEY" ]; then key_access "$SITE_KEY"; remember_key_group; fi
	if [ "$RELOAD" != 'none' ] && [ -f "$RELOAD_PENDING" ]; then
		say "The certificate in $SITE_CRT is current, but an earlier run could not reload the web server — reloading now."
		return 0
	fi
	say "$1"
	exit 0
}

# --- 1. Renew: a new leaf from the SAME authority ---------------------------
# Workstations never re-trust: the authority they trust is untouched. No
# archive — the replaced leaf has no value once its successor verifies, and a
# timer that archived a key a year would accumulate key material for nothing.
renew() {
	local ca_key srl untrusted='' stage config expires
	if serves_supplied_certificate; then
		expires="$(openssl x509 -in "$SITE_CRT" -noout -enddate | sed 's/^notAfter=//')"
		openssl x509 -in "$SITE_CRT" -noout -checkend 0 >/dev/null 2>&1 \
			|| fail "The certificate in $SITE_CRT was supplied with --mode existing and EXPIRED on $expires. It is not renewed here: ask its issuer for the next one, then --mode existing --cert <file> --key <file>."
		[ "$FORCE" != 'true' ] || fail "The certificate in $SITE_CRT was supplied with --mode existing (valid until $expires): this script cannot renew it. Ask its issuer for the next one, then --mode existing --cert <file> --key <file>."
		nothing_to_issue "The certificate in $SITE_CRT was supplied with --mode existing and is not renewed here. It is valid until $expires: install the next one with --mode existing before then."
		return 0
	fi
	[ -s "$CA_CRT" ] || fail "No local CA in $CERT_DIR ($CA_CRT is missing) — there is nothing to renew from. If your institution issued the certificate served here, run --mode existing --cert <file> --key <file> with it once more: that records it, and a renewal then leaves it alone. A new local CA: --mode local-ca --host <name> (every workstation then trusts the new one)."
	if [ -s "$ISSUING_KEY" ] && [ -s "$ISSUING_CRT" ]; then
		ca_key="$ISSUING_KEY"; srl="$ISSUING_SRL"; untrusted="$ISSUING_CRT"
	elif [ -s "$LEGACY_CA_KEY" ]; then
		# A pre-2026-10-16 single-tier, unconstrained authority: still renewable.
		ca_key="$LEGACY_CA_KEY"; srl="$LEGACY_CA_SRL"
	else
		fail "The local CA's signing key is not in $CERT_DIR — a renewal needs it. Issue a new authority with --mode local-ca."
	fi
	local signer="${untrusted:-$CA_CRT}"

	# "The SAME authority" is what a renewal promises. A certificate the local CA here did
	# not sign (your institution's, or one of an authority replaced since) is not this
	# mode's to replace: every workstation that trusts its issuer would refuse the new one.
	if [ -s "$SITE_CRT" ] && ! signed_by "$CA_CRT" "$SITE_CRT" "$untrusted"; then
		fail "The certificate in $SITE_CRT was not issued by the local CA in $CERT_DIR ($CA_CRT), so it cannot be renewed from it. Nothing was replaced. Your institution's certificate: --mode existing --cert <file> --key <file>. A new local CA: --mode local-ca --host <name> (every workstation then trusts the new one)."
	fi
	# A flat pair whose key and certificate do not match: re-issued now, whatever its dates.
	if [ "$FLAT_MISMATCH" = 'true' ]; then FORCE='true'; fi

	if [ "$FORCE" != 'true' ] && [ -s "$SITE_CRT" ] \
		&& openssl x509 -in "$SITE_CRT" -noout -checkend "$((RENEW_DAYS * 86400))" >/dev/null 2>&1; then
		nothing_to_issue "The certificate in $SITE_CRT is valid for more than $RENEW_DAYS days — nothing to do."
		return 0
	fi

	# The authority must outlive the leaf it signs; past that it cannot renew,
	# only be replaced — said loudly, not papered over with a shorter leaf.
	for authority in "$CA_CRT" "$signer"; do
		openssl x509 -in "$authority" -noout -checkend "$((LEAF_DAYS * 86400))" >/dev/null 2>&1 \
			|| fail "The local CA ($authority) expires within $LEAF_DAYS days and cannot sign a full-length certificate. Rotate it: --mode local-ca (every workstation then trusts the new one)."
	done

	if [ "${#NAMES[@]}" -eq 0 ]; then
		[ -s "$NAMES_FILE" ] || fail "No names to renew for: pass --host (this authority predates $NAMES_FILE)."
		local line
		while IFS= read -r line || [ -n "$line" ]; do
			[ -z "$line" ] || NAMES+=("$line")
		done <"$NAMES_FILE"
		normalise_names
		[ "${#NAMES[@]}" -gt 0 ] || fail "$NAMES_FILE lists no names."
	fi

	new_stage
	stage="$STAGE"
	config="$stage/openssl.cnf"
	write_config "$config" "$(san_list "${NAMES[@]}")" ''
	# The serial file advances in staging too: a refused renewal leaves the
	# directory byte-identical (gate: tls_local_ca_native C).
	if [ -f "$srl" ]; then cp -p "$srl" "$stage/serial.srl"; fi
	(umask 077 && issue_leaf "$stage" "$signer" "$ca_key" "$stage/serial.srl" "$config")
	if [ -n "$untrusted" ]; then cat "$stage/leaf.pem" "$untrusted" >"$stage/fullchain.pem"; else cp "$stage/leaf.pem" "$stage/fullchain.pem"; fi
	verify_chain "$stage/fullchain.pem" "$stage/privkey.pem" "$untrusted" \
		|| fail "The renewed certificate does not verify against $CA_CRT — a name outside the authority's list? (${NAMES[*]}). Nothing was replaced. Adding a name needs a new authority: --mode local-ca."
	chmod 600 "$stage/serial.srl" "$ca_key"
	# The serial first: a run killed before the pair is published has only advanced it.
	mv -f "$stage/serial.srl" "$srl"
	if [ "$FLAT_MISMATCH" = 'true' ]; then
		archive_files "$SITE_KEY" "$SITE_CRT"
		say "The key and certificate there did not match: they are kept in $ARCHIVE."
	fi
	publish_pair "$stage/privkey.pem" "$stage/fullchain.pem" reload
	say "Renewed $SITE_CRT for: ${NAMES[*]} (same authority — nothing to do on the workstations)."
}

# --- 2. Issue a new authority + leaf, or install the institution's files -----
issue() {
	local stage config root_key
	new_stage
	stage="$STAGE"
	config="$stage/openssl.cnf"
	root_key="$stage/root.key"
	write_config "$config" "$(san_list "${NAMES[@]}")" "$(constraint_list "${NAMES[@]}")"
	# THE SUBJECT CARRIES THE ISSUE STAMP. Two authorities both called "Dedalo
	# local CA" are indistinguishable in a Windows or macOS trust store, and an
	# operator rotating away from a compromised key MUST be able to tell which
	# entry to delete.
	(
		umask 077
		openssl req -x509 -new -newkey rsa:4096 -nodes -sha256 -days "$ROOT_DAYS" \
			-keyout "$root_key" -out "$stage/dedalo-local-ca.pem" \
			-subj "/CN=Dedalo local CA $STAMP" -config "$config" -extensions v3_root 2>/dev/null \
			|| fail 'Could not create the local CA.'
		openssl req -new -newkey rsa:4096 -nodes -keyout "$stage/dedalo-issuing-ca.key" \
			-out "$stage/issuing.csr" -subj "/CN=Dedalo issuing CA $STAMP" -config "$config" 2>/dev/null \
			|| fail 'Could not create the issuing CA key.'
		openssl x509 -req -in "$stage/issuing.csr" -CA "$stage/dedalo-local-ca.pem" -CAkey "$root_key" \
			-CAserial "$stage/root.srl" -CAcreateserial -out "$stage/dedalo-issuing-ca.pem" \
			-days "$ISSUING_DAYS" -sha256 -extfile "$config" -extensions v3_issuing 2>/dev/null \
			|| fail 'Could not sign the issuing CA.'
		# The root key has done its one job. Deleted now, not at exit: nothing
		# after this line may sign with it.
		rm -f "$root_key" "$stage/root.srl"
		issue_leaf "$stage" "$stage/dedalo-issuing-ca.pem" "$stage/dedalo-issuing-ca.key" \
			"$stage/dedalo-issuing-ca.srl" "$config"
	)
	[ ! -e "$root_key" ] || fail 'The root key was not deleted.'
	key_access "$stage/privkey.pem"
	cat "$stage/leaf.pem" "$stage/dedalo-issuing-ca.pem" >"$stage/fullchain.pem"
	printf '%s\n' "${NAMES[@]}" >"$stage/dedalo-local-ca.names"
	verify_chain "$stage/fullchain.pem" "$stage/privkey.pem" "$stage/dedalo-issuing-ca.pem" \
		"$stage/dedalo-local-ca.pem" || fail 'The new certificate does not verify against the new authority — nothing was replaced.'
	ISSUED="$stage"
}

if [ "$MODE" = 'renew' ]; then
	renew
else
	ISSUED=''
	STAGED=''
	if [ "$MODE" = 'local-ca' ]; then
		# Everything is made and VERIFIED in staging before the working
		# certificate is touched: a failed issue leaves the install as it was.
		issue
	else
		# THE INPUT MAY BE THE DESTINATION. Re-running with
		# `--cert deploy/certs/fullchain.pem` is a natural thing to do, and the
		# publication below replaces it. Stage the inputs first.
		STAGED="$(mktemp -d "${TMPDIR:-/tmp}/dedalo-tls-rotate.XXXXXX")"
		CLEANUP+=("$STAGED")
		cp "$CERT_IN" "$STAGED/fullchain.pem" || fail "Could not read $CERT_IN."
		(umask 077 && cp "$KEY_IN" "$STAGED/privkey.pem") || fail "Could not read $KEY_IN."
		key_matches "$STAGED/fullchain.pem" "$STAGED/privkey.pem" \
			|| fail "$KEY_IN is not the key of $CERT_IN — nothing was replaced."
	fi

	# --- Archive whatever is there (archive_dir) ------------------------------
	archive_files "$LEGACY_CA_KEY" "$CA_CRT" "$LEGACY_CA_SRL" "$ISSUING_KEY" "$ISSUING_CRT" \
		"$ISSUING_SRL" "$NAMES_FILE" "$SITE_KEY" "$SITE_CRT"
	[ -z "$ARCHIVE" ] || say "Previous material kept in $ARCHIVE (delete it once the new CA is distributed)."

	if [ "$MODE" = 'local-ca' ]; then
		# The new authority waits, whole and durable, for its pair to be served
		# (settle_authority) — then takes its names. publish_pair is the commit.
		mkdir -m 700 "$ISSUED/authority"
		for name in $AUTHORITY_FILES; do mv "$ISSUED/$name" "$ISSUED/authority/$name"; done
		chmod 600 "$ISSUED/authority/"*.key "$ISSUED/authority/"*.srl
		chmod 644 "$ISSUED/authority/"*.pem "$ISSUED/authority/"*.names
		for name in $AUTHORITY_FILES; do flush "$ISSUED/authority/$name"; done
		mv "$ISSUED/authority" "$NEXT_AUTHORITY"
		flush "$NEXT_AUTHORITY" "$CERT_DIR"
		publish_pair "$ISSUED/privkey.pem" "$ISSUED/fullchain.pem" reload
		adopt_authority \
			|| fail "The new certificate is served, but the files of its authority could not be put in $CERT_DIR. They are kept in $NEXT_AUTHORITY: free some space and run any mode of this script again."
	else
		# Copied in (into a generation) rather than referenced, so a later start cannot
		# break on a path that moved.
		publish_pair "$STAGED/privkey.pem" "$STAGED/fullchain.pem" reload
		fingerprint_of "$SITE_CRT" >"$SUPPLIED_FILE"
		# The local CA of before signed nothing that is served now: it is only in the
		# archive. (A run cut short here leaves it, and a renewal refuses to use it.)
		rm -f "$LEGACY_CA_KEY" "$CA_CRT" "$LEGACY_CA_SRL" "$ISSUING_KEY" "$ISSUING_CRT" \
			"$ISSUING_SRL" "$NAMES_FILE"
	fi
fi

# Keys 600, certificates and the names list 644 — the CA certificate has to be
# copied to every workstation, so a 600 there would be a support call, not
# security (the served pair got its modes in its generation, before the switch:
# publish_pair). `[ -f x ] && chmod …` as a bare statement returns non-zero when the
# file is absent, and `set -e` would exit on it — hence the if-forms.
remember_key_group
for secret in "$ISSUING_KEY" "$LEGACY_CA_KEY" "$ISSUING_SRL" "$LEGACY_CA_SRL"; do
	if [ -f "$secret" ]; then chmod 600 "$secret"; fi
done
for public in "$CA_CRT" "$ISSUING_CRT" "$NAMES_FILE" "$SUPPLIED_FILE"; do
	if [ -f "$public" ]; then chmod 644 "$public"; fi
done

# --- 3. Reload the web server ----------------------------------------------
# BEGIN nginx reload proof
# (one text, three scripts — see deploy/dedalo-nginx-reload.sh, which explains it)
# nginx_master [unit] — the pid of nginx's master: systemd's, else the pid file's.
nginx_master() {
	_found=''
	if [ -n "${1-}" ]; then _found=$(systemctl show --property MainPID --value "$1" 2>/dev/null) || _found=''; fi
	for _file in /run/nginx.pid /var/run/nginx.pid; do
		case "$_found" in '' | 0) ;; *) break ;; esac
		if [ -s "$_file" ]; then _found=$(cat "$_file"); fi
	done
	case "$_found" in '' | 0 | *[!0-9]*) return 1 ;; esac
	echo "$_found"
}

# nginx_workers <master> — the pids of its worker processes (not the cache's helpers).
# /proc, because an nginx image has no usable ps; ps where there is no /proc (macOS).
nginx_workers() {
	if [ ! -r /proc/self/status ]; then
		ps -axo pid=,ppid=,command= | awk -v master="$1" '$2 == master && /nginx: worker process/ { print $1 }'
		return 0
	fi
	for _status in /proc/[0-9]*/status; do
		_pid=${_status%/status}
		_pid=${_pid##*/}
		_key=''
		_value=''
		{ while read -r _key _value; do [ "$_key" != 'PPid:' ] || break; done <"$_status"; } 2>/dev/null
		[ "$_key$_value" = "PPid:$1" ] || continue
		case "$({ tr '\000' ' ' <"/proc/$_pid/cmdline"; } 2>/dev/null)" in
			'nginx: worker process'*) echo "$_pid" ;;
		esac
	done
}

# nginx_takes <unit, or '' in a container> <reload command…> — reload, then wait (30 s) for
# a new worker. 0: taken. 1: the command failed, or the master is unknown. 4: not taken.
nginx_takes() {
	_unit=$1
	shift
	_master=$(nginx_master "$_unit") || _master=''
	_before=" $([ -z "$_master" ] || nginx_workers "$_master" | tr '\n' ' ')"
	"$@" || return 1
	if [ -z "$_master" ]; then
		echo "nginx was told to reload, but its master process could not be found (no main process known to systemd, no pid file in /run), so it is not known whether it runs on the new configuration" >&2
		return 1
	fi
	_left=30
	while :; do
		for _pid in $(nginx_workers "$_master"); do
			case "$_before" in *" $_pid "*) ;; *) return 0 ;; esac
		done
		[ "$_left" -gt 0 ] || break
		_left=$((_left - 1))
		sleep 1
	done
	if [ -n "$_unit" ]; then _restart="systemctl restart $_unit"; else _restart='restart the nginx container'; fi
	echo "nginx KEPT ITS PREVIOUS CONFIGURATION: it was told to reload, but 30 seconds later it has started no new worker process. What was changed is NOT served, and later reloads will most likely be refused too. The reason is in nginx's error log (usually /var/log/nginx/error.log; in a container, its log), on a line marked emerg. To load the configuration: nginx -t, then $_restart" >&2
	return 4
}
# END nginx reload proof

# A web server reads the certificate once, at start and on reload.
RELOAD_FAILED='false'
case "$RELOAD" in
	docker)
		# Only the shipped SIMPLE stack also reloads every 6 hours on its own; the
		# full stack keeps serving the old certificate until a reload, and an
		# operator rotating a COMPROMISED key needs it now either way. So a failed
		# reload is exit 3, as on the native route: a renewal run from cron (where
		# `docker` is often not on PATH) must not report success while the renewed
		# leaf sits on disk unserved. --env-file: the stack's
		# TLS decision lives in .dedalo.env, and a compose command without it
		# resolves the plain-HTTP defaults (P1-6/OPS-02).
		ENV_FILE_ARGS=()
		[ ! -f "$REPO_ROOT/.dedalo.env" ] || ENV_FILE_ARGS=(--env-file "$REPO_ROOT/.dedalo.env")
		# The check runs INSIDE the container (its processes, its pid file); it carries its
		# own text, so an nginx started from an older checkout answers it too.
		TAKEN=0
		docker compose -f "$REPO_ROOT/$COMPOSE_FILE" ${ENV_FILE_ARGS[@]+"${ENV_FILE_ARGS[@]}"} exec -T nginx \
			sh -c "$(declare -f nginx_master nginx_workers nginx_takes)
nginx_takes '' nginx -s reload" >/dev/null 2>&1 || TAKEN=$?
		if [ "$TAKEN" = 0 ]; then
			say 'nginx reloaded — the new certificate is being served.'
			rm -f "$RELOAD_PENDING"
		elif [ "$TAKEN" = 4 ]; then
			RELOAD_FAILED='true'
			printf '\033[31m✖ The certificate is in place but nginx KEPT ITS PREVIOUS CONFIGURATION, the old certificate included: it was told to reload and started no new worker process. Its log says why, on a line marked emerg. Read it, then restart nginx, from %s:\033[0m\n' "$REPO_ROOT" >&2
			printf '    docker compose -f %s --env-file .dedalo.env logs --tail 50 nginx\n' "$COMPOSE_FILE" >&2
			printf '    docker compose -f %s --env-file .dedalo.env restart nginx\n' "$COMPOSE_FILE" >&2
		else
			RELOAD_FAILED='true'
			printf '\033[31m✖ The certificate is in place but nginx could not be reloaded from here (is the stack up, is docker on PATH?). Run, from %s:\033[0m\n' "$REPO_ROOT" >&2
			printf '    docker compose -f %s --env-file .dedalo.env exec nginx nginx -s reload\n' "$COMPOSE_FILE" >&2
		fi
		;;
	systemd)
		# The HOST web server (native route) — never docker. A server that is not
		# running reads the certificate when it starts (an install issues the
		# certificate before it configures the site): nothing to reload. A running
		# one that refuses the reload is a failure the timer must show.
		if ! systemctl is-active --quiet "$UNIT" 2>/dev/null; then
			say "$UNIT is not running — it reads the new certificate when it starts."
			rm -f "$RELOAD_PENDING"
		elif [ "$UNIT" = nginx ] && nginx_takes "$UNIT" systemctl reload "$UNIT"; then
			say "$UNIT reloaded — the new certificate is being served."
			rm -f "$RELOAD_PENDING"
		elif [ "$UNIT" != nginx ] && systemctl reload "$UNIT"; then
			say "$UNIT reloaded — the new certificate is being served."
			rm -f "$RELOAD_PENDING"
		else
			RELOAD_FAILED='true'
			printf '\033[31m✖ The certificate is in place but %s does not serve it: its reload failed or was not taken. Run: systemctl reload %s — and when that changes nothing: systemctl restart %s\033[0m\n' "$UNIT" "$UNIT" "$UNIT" >&2
		fi
		;;
	none) ;;
esac

# --- 4. Tell the operator what only they can do ----------------------------
if [ "$QUIET" != 'true' ] && [ "$MODE" != 'renew' ]; then
	echo
	if [ "$MODE" = 'local-ca' ]; then
		printf 'New local CA: %s\n' "$CA_CRT"
		openssl x509 -in "$CA_CRT" -noout -subject -fingerprint -sha256 2>/dev/null || true
		printf 'It can only certify exactly: %s (and localhost) — no name below them\n' "${NAMES[*]}"
		echo
		echo 'On EVERY computer that uses Dédalo, in this order:'
		echo '  1. install the NEW CA file above (Windows: double-click → Install'
		echo '     Certificate → Local Machine → Trusted Root Certification Authorities;'
		echo '     macOS: Keychain Access → System → Always Trust; Debian/Ubuntu: copy'
		echo '     it to /usr/local/share/ca-certificates/dedalo-local-ca.crt, then run'
		echo '     update-ca-certificates; Fedora/RHEL: copy it to'
		echo '     /etc/pki/ca-trust/source/anchors/, then run update-ca-trust;'
		echo '     Firefox keeps its own store: Settings → Privacy & Security →'
		echo '     Certificates → View Certificates → Authorities → Import);'
		echo '  2. DELETE any previous "Dedalo local CA" entry. Until you do, a'
		echo '     certificate signed with the old key is still trusted by that machine —'
		echo '     which is the whole reason for rotating.'
		printf 'Check from any computer: curl --cacert dedalo-local-ca.pem https://%s/\n' "${NAMES[0]}"
	else
		echo "Installed $SITE_CRT + $SITE_KEY."
		echo 'It is not renewed by --mode renew, nor by a timer or cron job that calls it:'
		echo 'before it expires, install the next one with --mode existing.'
		echo 'Revoke the previous certificate with the authority that issued it — a key'
		echo 'that travelled inside an image is compromised whether or not it is in use.'
	fi
	echo
fi

[ "$RELOAD_FAILED" = 'false' ] || exit 3

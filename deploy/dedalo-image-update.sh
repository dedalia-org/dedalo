#!/usr/bin/env bash
#
# IMAGE UPDATE — the code update of a Docker installation: replace the IMAGE,
# with a database backup before, a health check after, and an automatic rollback
# (the container sibling of the tree-swap pipeline in src/core/update/code_update.ts).
#
# WHY AN IMAGE SWAP, NOT A TREE SWAP. In the shipped stacks the code tree lives
# INSIDE the image; only /private, the media tree, the client and the socket are
# volumes. A tree swap inside the container would land in its writable layer and
# be DISCARDED at the next recreation — so an image install updates by replacing
# the image, and rolls back by re-pinning the previous one. That is atomic and
# complete: the old image is bit-identical to what ran before, dependencies
# included. The engine refuses the in-container swap and points here.
#
# Usage (from anywhere; it works in the stack directory — this checkout):
#   ./deploy/dedalo-image-update.sh --version <X.Y.Z | X.Y.Z-(alpha|beta|rc).N>
#       [--env-file .dedalo.env] [--outcome-file FILE] [--request-id UUID]
#       [--no-backup] [--health-timeout SECONDS (default 900)]
#       [--skip-version-check] [--ref <git ref> (build mode, a prerelease version)]
#       [--check]
#   ./deploy/dedalo-image-update.sh --recover [--env-file .dedalo.env] [--outcome-file FILE]
#   ./deploy/dedalo-image-update.sh --ancillary [--env-file .dedalo.env] [--health-timeout SECONDS]
#   ./deploy/dedalo-image-update.sh --site [--env-file .dedalo.env] [--health-timeout SECONDS]
#
# --site updates nothing: it is step 7c on the INSTALLED version — the full stack's nginx
# site rendered again, with the request-body limits .dedalo.env records now
# (DEDALO_PROXY_BODY_LIMITS, RDA-883), tested and served.
#
# --check is a DRY RUN: it runs only the read-only steps below (1c judged and not written,
# 2-4, 4b, the judgement of 4c, the backup service of 5 and the image check of 7), so it reports whether a real run would be accepted. It takes no lock
# (step 1), no backup, no rollback tag and changes no file (.dedalo.env included). No container
# is started, stopped, recreated or written: the one container contact is step 4's
# read-only question to the running engine (`exec … check-target`), because only the
# engine itself can walk the version exactly as a real run does. No layer is pulled:
# the image is checked by its manifest, and when DEDALO_IMAGE_VERIFY=cosign its
# signature and the version label of EVERY platform are read from the registry.
# Accepted: `check: would update <from> -> <to>` and exit 0. Refused: the same refusal
# and non-zero exit a real run gives, and no outcome file is written. In build mode
# the release is judged on a clean export of its ref (git archive, the bytes the
# builder snapshots): the same local-changes and release-identity refusals, while the
# checkout, its HEAD and the working tree stay where they are (no fetch, no build).
#
# A VERSION IS AN IMAGE TAG, and names a RELEASE IDENTITY (deploy/dedalo-image-lib.sh
# — the twin of src/core/update/release_identity.ts): X.Y.Z a release,
# X.Y.Z-beta.N (alpha, beta, rc) a prerelease of it. A -dev identity is no image
# (VERSIONING_SPEC §2, S3): a -dev version is refused here, in every mode.
# They order as semver does — 7.0.0-beta.6 < 7.0.0-beta.7 < 7.0.0-rc.1 < 7.0.0.
#
# EVERYTHING ELSE COMES FROM .dedalo.env (parsed through deploy/dedalo-image-lib.sh):
# the stack (DEDALO_COMPOSE_FILE), the repository (DEDALO_IMAGE), the pinned
# version (DEDALO_VERSION), pull or build (DEDALO_IMAGE_MODE) and whether a pull
# must carry Dédalo's signature (DEDALO_IMAGE_VERIFY). The retired flags --mode,
# --image and --tag (and DEDALO_IMAGE_UPDATE_MODE) let one run pull from a
# repository the installation never chose; now the source is the operator's
# recorded answer and nothing else.
#
# THE STEPS, in order — each refuses before the next one changes anything:
#    1. one run at a time (a mkdir lock in the stack directory, flock-serialised
#       where the host has flock: dedalo_lock_acquire in deploy/dedalo-image-lib.sh
#       states the protocol — a dead holder's lock is taken over by exactly one run);
#   1b. an earlier BUILD run that moved the checkout and ended before its re-pin
#       (its checkout marker, below) has the operator's checkout put back first;
#   1c. compose.override.yaml as an EARLIER installer wrote it for Let's Encrypt is
#       rewritten with this release's text, only when its stamp and its bytes prove nobody
#       edited it; an edited one is kept and named (owner ruling 2026-12-23). Its certbot
#       (step 7b) and nginx (step 10) services are then brought to what it says;
#    2. .dedalo.env is complete, or the exact lines to add are printed (the
#       adoption path of an installation that predates the image pin);
#    3. the version is a release or prerelease (never -dev) and moves FORWARD in
#       release order; a refusal WITHIN one data version (X.Y.Z) — a step back
#       that crosses no migration — is waived by --skip-version-check, which the
#       first update of a stack BUILT from a beta before 7.0.0-beta.7 needs (it is
#       pinned at the bare X.Y.Z although it runs the beta: owner Q4); a step back
#       to an older data version is never waived;
#    4. the RUNNING engine walks the version (scripts/ops/image_update_channel.ts
#       check-target: exit 0 ok, 3 refused + reason, anything else unavailable —
#       refused unless --skip-version-check, which the first update from an image
#       that predates that program needs); an engine blind to prereleases (it
#       cannot read the tag, or sees rc.1 → X.Y.Z as X.Y.Z → X.Y.Z) is asked about
#       the DATA walk instead, X.Y.Z-dev (engine_blind_to_identity);
#   4b. the stack file's THIRD-PARTY SERVICE PINS (owner ruling C25, 2026-11-13):
#       every service whose `image:` is pinned `name:tag@sha256:…` (postgres, nginx,
#       certbot, mariadb, pgvector — never the product image) and whose RUNNING
#       container carries another image is queued for step 7b; a DATA-FORMAT image
#       (postgres, mariadb, pgvector: owner C24) whose pinned MAJOR differs from the
#       running one — or whose running major cannot be read — REFUSES the whole run
#       (service_major_mismatch): a major is a migration (docs/install/docker.md,
#       "A new PostgreSQL, pgvector or MariaDB major"), never an image update. A
#       service that is not running (an opt-in profile) is left alone. In BUILD
#       mode the stack file judged is the RELEASE's (step 7 checks the release out
#       and so replaces the stack file step 9 brings up — RCD-12): read from the
#       release commit when this clone already has it, and judged AGAIN on disk
#       right after the checkout, before the build — a refusal there restores the
#       checkout and the stack file it carried;
#   4c. a stack installed before 2026-12-20 keeps its key and certificate as files in
#       deploy/certs: they are moved into deploy/certs/served, which nginx mounts (same
#       bytes). A key that is not the certificate's: `refused / cert_migration_failed`,
#       with the way out — in a dry run too, by the same judgement;
#    5. a verified database dump through the stack's `backup` service, unless
#       --no-backup (a waiver the operator types, never the default);
#    6. the running image is tagged <DEDALO_IMAGE>:rollback-<UTC stamp>;
#    7. the new image: `docker pull` (+ `cosign verify` of its digest when
#       DEDALO_IMAGE_VERIFY=cosign), or the release checked out and built here
#       from a CLEAN SNAPSHOT of that commit — the installer's own builder,
#       dedalo_image_build (git archive → docker build → snapshot removed): no
#       uncommitted or untracked file in the image; the commit checked out must
#       BE the version asked for (its release identity — a release or prerelease
#       is its exact annotated tag v<version>, a -dev build any commit of that
#       data version), or it is refused before anything is built; a tree without
#       git is refused (nothing to check out or snapshot). Before the checkout
#       moves, where it was (branch, else commit) is written DURABLY to the
#       CHECKOUT MARKER (.dedalo-image-update.checkout): from then on EVERY
#       outcome but green puts the operator's checkout back — every refusal and
#       failure of 7, 7b and 8 included — and drops this run's rollback tag
#       while DEDALO_VERSION has not moved (RCY-191);
#   7b. the queued service pins are RECONCILED, after the dump and before anything
#       of the engine moves: `docker pull <pin>` then `up -d --no-build --no-deps <svc>`
#       per service, so the engine of step 9 comes up against the stack the checkout
#       describes and the health check covers both. A pull or recreation that fails
#       is `failed / service_pin_failed`: nothing re-pinned, the engine untouched, the
#       operator's checkout put back in build mode (a service already recreated
#       keeps the release's pin — the rollback of step 11 moves the ENGINE only);
#   7c. THE FULL STACK'S SITE (RCZ-030, coordinator ruling 2026-12-17): when the stack
#       serves deploy/nginx.docker.generated.conf (DEDALO_NGINX_CONF), the NEW image
#       renders it again from the install record (.dedalo-install/, fed on stdin to
#       scripts/ops/stack_site_render.ts in a network-less one-off container — the
#       checkout's code never renders: in pull mode it is the install-time release).
#       A file whose first line is not the installer's stamp, whose stamp is not
#       this record's, or whose text is not the one its second line's sha256 names (edited
#       below the stamp, RDA-883), is KEPT and named with the command that renders it by
#       hand; one from before that second line is replaced and kept as <site>.replaced;
#       byte-identical is left untouched (no rewrite, no recreation). Otherwise the new
#       site replaces it (the previous one kept as <site>.pre-update) and must pass
#       `nginx -t` in a one-off nginx container, over the media-rule copies this
#       release's script renders, else it goes back: `failed /
#       site_render_failed` (a render the image refuses — a broken record, an answer
#       the site needs and the record lacks — is the same outcome, before anything
#       moved; a stack file or a copy script of another release is refused there too,
#       with the command that updates the checkout — the copy script whatever site the
#       stack serves, RDA-066). nginx is recreated with it once the engine is healthy (step 10), and
#       also when the site did not change but the running nginx still holds the copy script of
#       the previous release (a file mount is pinned at container start, RDA-877); every
#       other outcome puts the previous site back (step 11, or the settlement);
#    8. DEDALO_VERSION is re-pinned (the ONE key this script writes) — first the
#       PIN MARKER is written (.dedalo-image-update.pin: from, to, the rollback
#       tag, the request id, the checkout to restore) and TERM/INT/HUP are trapped;
#    9. `up -d dedalo backup` — the third-party services are touched only by 7b;
#   10. the compose healthcheck: `healthy` is green; `starting` AND `unhealthy` keep
#       waiting until --health-timeout (boot migrations run BEFORE the socket binds,
#       so /health is red through them and Docker flips the state to `unhealthy`
#       ~2 min in — a state it recovers from on the first green probe); red is the
#       deadline, or the engine process restarting (a crash is not a slow boot);
#   11. green keeps only the newest rollback tag; red re-tags the rollback image
#       as the old version, re-pins it (re-checks out the old ref in build mode),
#       brings it back and waits again; nginx then gets the copy script of the old
#       release back too, or the outcome says what to do (RDA-878);
#  11b. green, the pin confirmed: THE ANCILLARY PHASE, once, in the healthy new container
#       and under this run's lock (RDA-261, owner decision 2026-12-23): the tools registry,
#       the search stores and the media rules of the new release, by the engine's own
#       program (scripts/ops/ancillary_phase.ts — the phase an update run ends with). The
#       engine is then restarted and seen healthy again: its tools registry is in memory,
#       and the phase is another process. A phase that fails NEVER rolls back a healthy
#       update: `green / ancillary_failed`, exit 3, with the command that runs it again
#       (--ancillary, which takes the same lock). It starts only after the pin marker says
#       healthy=1 and before that marker goes: an update killed in between is finished by
#       --recover (the host updater's next pass), phase included. A second run is harmless;
#   12. --outcome-file receives ONE JSON object; exit 0 only on green with nothing owed.
#
# INTERRUPTED BEFORE THE RE-PIN (RCY-195). From the backup (step 5) until the pin
# marker exists, a TERM, INT or HUP (an operator's Ctrl-C during the build, the host
# updater unit's start timeout) ends the run `failed / interrupted`: nothing was
# re-pinned, the checkout is put back on the operator's branch and the rollback tag
# dropped. A KILL (or a power cut) runs nothing: the checkout marker stays, and the
# next run — or --recover, which the host updater runs on its next pass — puts the
# checkout back before anything else, never mistaking the release a dead run left
# behind for the operator's checkout. A marker whose run DID re-pin (DEDALO_VERSION
# names its `to`, not its `from`) and has no pin marker beside it was a GREEN run
# whose cleanup was cut short: the release checkout and the anchor are kept, only
# the marker goes. A green run removes the checkout marker BEFORE the pin marker,
# each durably, so that state arises only from a lost removal. A signal right after
# the pin marker lands (before the run owns it) adopts it and rolls back.
#
# INTERRUPTED AFTER THE RE-PIN (U-20). From step 8 until the health check answers,
# DEDALO_VERSION names a target nobody has seen healthy. A TERM, INT or HUP in that
# window runs step 11's rollback ONCE (a signal during the rollback does not start
# another) with the detail `interrupted`, and exits non-zero. A KILL (or a power
# cut) runs nothing: the pin marker stays. While it is there every run is refused
# (refused / interrupted) — the pinned version is no baseline — until --recover
# reconciles it: when DEDALO_VERSION still names the marker's target or source,
# the rollback runs (rolled_back | rollback_failed / interrupted, addressed to the
# marker's request); a pin someone changed by hand is refused and the marker kept.
# The host updater (deploy/dedalo-image-updater.sh) runs --recover on its next
# pass; in build mode the rollback puts back the checkout the marker names (the
# branch). The marker goes with any final outcome, except a rollback that could not
# put the pin back (that one keeps the checkout marker too: --recover settles both).
#
# THE OUTCOME (one object, every value from a closed set or a checked grammar —
# no quote or backslash can reach it; read by scripts/ops/image_update_channel.ts):
#   {"schema":1,"request_id":uuid|null,"from":"<tag>","to":"<tag>","mode":"pull"|"build"|null,
#    "image":"<repository>","status":"green"|"rolled_back"|"rollback_failed"|"refused"|"failed",
#    "detail":"healthy"|"health_timeout"|"unhealthy"|"pull_failed"|"verify_failed"|
#             "build_failed"|"backup_failed"|"version_refused"|"same_version"|
#             "downgrade_refused"|"not_running"|"env_incomplete"|"locked"|"interrupted"|
#             "service_major_mismatch"|"service_pin_failed"|"site_render_failed"|
#             "cert_migration_failed"|"ancillary_failed",
#    "backup":"/backups/db/…"|null,"digest":"sha256:…"|null,"started_at":ISO,"finished_at":ISO}
# `refused` changed nothing; `failed` tried and left the running stack as it was.
# A usage error (exit 2) writes no outcome. Exit 3: --recover with no pin marker, with no
# checkout left to settle, whose interrupted nginx site alone could not be put back; or a
# healthy update (or --ancillary) whose ancillary phase failed.
#
# THREAT NOTE. The host decides the repository, the mode and every flag; a caller
# chooses only a version, and that version still has to walk forward, survive the
# engine's check, the backup and the health check. The engine never gets docker.
#
# The whole program is functions and ONE brace group at the end, `{ main "$@"; exit; }`:
# bash reads a script as it runs, and build mode checks out another version of THIS file —
# a group is parsed whole before any of it runs (see the comment above that last line).

set -euo pipefail

# --- output -------------------------------------------------------------------

say() { printf '== image-update: %s\n' "$*" >&2; }

usage() {
	printf 'Usage: %s --version <X.Y.Z|X.Y.Z-(alpha|beta|rc).N> [--env-file F] [--outcome-file F] [--request-id UUID]\n' "$0" >&2
	printf '         [--no-backup] [--health-timeout SECONDS] [--skip-version-check] [--ref <git ref>] [--check]\n' >&2
	printf '       %s --recover [--env-file F] [--outcome-file F]\n' "$0" >&2
	printf '       %s --ancillary | --site [--env-file F] [--health-timeout SECONDS]\n' "$0" >&2
	exit 2
}

# --- arguments ----------------------------------------------------------------

TARGET='' ENV_FILE='.dedalo.env' OUTCOME_FILE='' REQUEST_ID='' NO_BACKUP='false'
HEALTH_TIMEOUT='900' SKIP_VERSION_CHECK='false' GIT_REF='' CHECK_ONLY='false' RECOVER='false' ANCILLARY_ONLY='false' SITE_ONLY='false'
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
GIT_REF_RE='^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,199}$'

parse_args() {
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--version | --env-file | --outcome-file | --request-id | --health-timeout | --ref)
				[ "$#" -ge 2 ] || usage
				parse_value "$1" "$2"
				shift 2
				;;
			--no-backup) NO_BACKUP='true'; shift ;;
			--skip-version-check) SKIP_VERSION_CHECK='true'; shift ;;
			--check) CHECK_ONLY='true'; shift ;;
			--recover) RECOVER='true'; shift ;;
			--ancillary) ANCILLARY_ONLY='true'; shift ;;
			--site) SITE_ONLY='true'; shift ;;
			*) say "unknown argument: $1"; usage ;;
		esac
	done
	check_args
}

parse_value() {
	case "$1" in
		--version) TARGET="$2" ;;
		--env-file) ENV_FILE="$2" ;;
		--outcome-file) OUTCOME_FILE="$2" ;;
		--request-id) REQUEST_ID="$2" ;;
		--health-timeout) HEALTH_TIMEOUT="$2" ;;
		--ref) GIT_REF="$2" ;;
	esac
}

check_args() {
	if ! [[ "$HEALTH_TIMEOUT" =~ ^[1-9][0-9]{0,5}$ ]]; then say 'the health timeout is a number of seconds'; usage; fi
	if [ "$ANCILLARY_ONLY$SITE_ONLY" != 'falsefalse' ]; then check_installed_args; return 0; fi
	if [ "$RECOVER" = 'true' ]; then check_recover_args; return 0; fi
	[ -n "$TARGET" ] || usage
	if [ -n "$REQUEST_ID" ] && ! [[ "$REQUEST_ID" =~ $UUID_RE ]]; then say 'the request id is not a UUID'; usage; fi
	if [ -n "$GIT_REF" ] && ! [[ "$GIT_REF" =~ $GIT_REF_RE ]]; then say 'that is not a git ref'; usage; fi
	ENV_FILE="$(absolute_path "$ENV_FILE")"
	if [ -n "$OUTCOME_FILE" ]; then OUTCOME_FILE="$(absolute_path "$OUTCOME_FILE")"; fi
}

# --ancillary and --site work on the installed version: no update, so no outcome either.
check_installed_args() {
	if [ "$ANCILLARY_ONLY$SITE_ONLY" = 'truetrue' ] || [ -n "$TARGET$REQUEST_ID$GIT_REF$OUTCOME_FILE" ] || [ "$CHECK_ONLY$RECOVER$NO_BACKUP$SKIP_VERSION_CHECK" != 'falsefalsefalsefalse' ]; then
		say '--ancillary and --site (one of them) take only --env-file and --health-timeout'
		usage
	fi
	ENV_FILE="$(absolute_path "$ENV_FILE")"
}

# --recover takes its version, request and checkout from the pin marker: nothing else.
check_recover_args() {
	if [ -n "$TARGET$REQUEST_ID$GIT_REF" ] || [ "$CHECK_ONLY" = 'true' ] || [ "$NO_BACKUP" = 'true' ] || [ "$SKIP_VERSION_CHECK" = 'true' ]; then
		say '--recover takes only --env-file and --outcome-file'
		usage
	fi
	ENV_FILE="$(absolute_path "$ENV_FILE")"
	if [ -n "$OUTCOME_FILE" ]; then OUTCOME_FILE="$(absolute_path "$OUTCOME_FILE")"; fi
}

# Relative paths are the CALLER's, resolved before the script moves to the stack.
absolute_path() {
	case "$1" in
		/*) printf '%s' "$1" ;;
		*) printf '%s/%s' "$(pwd)" "$1" ;;
	esac
}

# --- the outcome ----------------------------------------------------------------

STARTED_AT='' FROM='' MODE='' IMAGE='' VERIFY='' BACKUP_PATH='' DIGEST='' STAMP=''
ROLLBACK_REF='' PREV_HEAD='' PREV_BRANCH=''
ISO_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
BACKUP_PATH_RE='^/[A-Za-z0-9._/+:-]+$'

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# json_value VALUE CHECK FALLBACK — "VALUE" when the CHECK function accepts it,
# else FALLBACK (null, or ""): nothing outside a checked grammar is ever written.
json_value() {
	if [ -n "$1" ] && "$2" "$1"; then printf '"%s"' "$1"; else printf '%s' "$3"; fi
}

uuid_grammar() { [[ "$1" =~ $UUID_RE ]]; }
# shellcheck disable=SC2317 # reached only as json_value's CHECK argument ("$2" "$1")
mode_grammar() { [ "$1" = 'pull' ] || [ "$1" = 'build' ]; }
# shellcheck disable=SC2317 # reached only as json_value's CHECK argument ("$2" "$1")
iso_grammar() { [[ "$1" =~ $ISO_RE ]]; }
backup_path_grammar() { [[ "$1" =~ $BACKUP_PATH_RE ]]; }

outcome_json() {
	local status="$1" detail="$2"
	printf '{"schema":1,"request_id":%s,"from":%s,"to":%s,"mode":%s,"image":%s,' \
		"$(json_value "$REQUEST_ID" uuid_grammar null)" \
		"$(json_value "$FROM" dedalo_version_grammar '""')" \
		"$(json_value "$TARGET" dedalo_version_grammar '""')" \
		"$(json_value "$MODE" mode_grammar null)" \
		"$(json_value "$IMAGE" dedalo_repository_grammar '""')"
	printf '"status":"%s","detail":"%s","backup":%s,"digest":%s,"started_at":%s,"finished_at":%s}\n' \
		"$status" "$detail" \
		"$(json_value "$BACKUP_PATH" backup_path_grammar null)" \
		"$(json_value "$DIGEST" dedalo_digest_grammar null)" \
		"$(json_value "$STARTED_AT" iso_grammar null)" \
		"$(json_value "$(now_iso)" iso_grammar null)"
}

write_outcome() {
	local tmp=''
	[ -n "$OUTCOME_FILE" ] || return 0
	if ! { tmp="$(mktemp "$(dirname "$OUTCOME_FILE")/.image-update-outcome.XXXXXX")" &&
		outcome_json "$1" "$2" >"$tmp" && mv -f "$tmp" "$OUTCOME_FILE"; }; then
		say "could not write the outcome to $OUTCOME_FILE"
	fi
}

# finish STATUS DETAIL [message] — write the outcome, print the verdict, exit.
finish() {
	local status="$1" detail="$2" verdict=''
	# a signal from here on lets the settlement finish (on_signal)
	FINISHING='true'
	if [ -n "${3-}" ]; then say "$3"; fi
	# A dry run writes no outcome: nothing was run, so there is no outcome to report.
	if [ "$CHECK_ONLY" != 'true' ]; then write_outcome "$status" "$detail"; fi
	# The checkout marker settles BEFORE the pin marker, each removal durable: a
	# run killed between the two leaves the pin marker (a green one says healthy=1,
	# which --recover settles as green), never a lone checkout marker that reads as
	# "interrupted before the re-pin" under a release that went green (review C2#11).
	settle_checkout "$status"
	settle_site "$status"
	settle_nginx "$status"
	settle_pin_marker "$status"
	verdict="$(printf '%s' "$status" | tr '[:lower:]_' '[:upper:] ')"
	say "$verdict ($detail): ${FROM:-?} -> $TARGET${IMAGE:+ ($IMAGE)}"
	if [ "$detail" = 'ancillary_failed' ]; then exit 3; fi
	if [ "$status" = 'green' ]; then exit 0; fi
	# --recover with no pin marker: only the interrupted site failed (recover())
	if [ "$SITE_ONLY_FAILED" = 'true' ]; then exit 3; fi
	exit 1
}
SITE_ONLY_FAILED='false'

# --- the pin marker (U-20) --------------------------------------------------------

# Written before DEDALO_VERSION moves, gone with the final outcome: while it is
# there, the pin may name a target that was never seen healthy. In the stack
# directory, next to the lock; never in the image (git archive snapshots).
PIN_MARKER='.dedalo-image-update.pin'
# MARKER_OWNED: this run wrote (or --recover adopted) the marker, so its final
# outcome settles it. PIN_RESTORED: the rollback put DEDALO_VERSION back.
MARKER_OWNED='false' PIN_RESTORED='false' ROLLING_BACK='false'
# PIN_MOVED: this run started the re-pin of DEDALO_VERSION (or --recover adopted a
# marker that says one started). FINISHING: finish() is settling the run.
PIN_MOVED='false' FINISHING='false'
# ANCHOR_OWNED: the rollback tag in ROLLBACK_REF was created by THIS run (step 6).
ANCHOR_OWNED='false'

write_pin_marker() {
	local tmp=''
	if ! { tmp="$(mktemp "./.dedalo-image-update-pin.XXXXXX")" &&
		printf 'from=%s\nto=%s\nrollback=%s\nrequest=%s\nprev_head=%s\nprev_branch=%s\n' \
			"$FROM" "$TARGET" "$ROLLBACK_REF" "$REQUEST_ID" "$PREV_HEAD" "$PREV_BRANCH" >"$tmp" &&
		mv -f "$tmp" "$PIN_MARKER"; }; then
		rm -f "$tmp"
		return 1
	fi
	# Owned the moment it exists: a TERM during the sync below runs on_signal, and
	# its rollback must settle (remove) the marker it wrote — never leave one that
	# refuses every later run as 'interrupted' (review 2026-10-30 #8).
	MARKER_OWNED='true'
	# DURABLE before the re-pin may be: a power cut must never persist the new
	# DEDALO_VERSION without the marker that names it unverified. `sync FILE DIR`
	# (GNU coreutils) fsyncs the file and the directory entry; a sync without
	# path arguments flushes everything (review 2026-10-30 #13).
	sync "$PIN_MARKER" . 2>/dev/null || sync
}

# mark_pin_healthy — the health check went green: from here the marker no longer
# names an unverified pin. Rewritten atomically (and durably) with `healthy=1`
# BEFORE the cleanup (prune, outcome), so a SIGKILL / power cut in that window
# leaves a marker --recover reads as green, never one it rolls back: the boot
# migrations of the target already ran (review 2026-10-30 #2). A marker that
# cannot be rewritten is removed — the pin is confirmed either way.
mark_pin_healthy() {
	local tmp=''
	[ "$MARKER_OWNED" = 'true' ] || return 0
	if tmp="$(mktemp "./.dedalo-image-update-pin.XXXXXX")" &&
		{ grep -v '^healthy=' "$PIN_MARKER" && printf 'healthy=1\n'; } >"$tmp" &&
		mv -f "$tmp" "$PIN_MARKER"; then
		sync "$PIN_MARKER" . 2>/dev/null || sync
		return 0
	fi
	rm -f "$tmp"
	say "could not mark $(pwd)/$PIN_MARKER healthy — removing it (the pin is confirmed)"
	# the checkout marker and the site's previous copy first (a green build: the release
	# checkout IS the stack; the new site is served) — never a lone copy that
	# reconcile_site would read as an interrupted run's (review 3 #10)
	drop_checkout_marker
	if [ "$SITE_OWNED" = 'true' ]; then drop_site_prev; fi
	rm -f "$PIN_MARKER"
	sync . 2>/dev/null || sync
}

# settle_pin_marker STATUS — the final outcome settles the marker this run owns,
# unless the rollback failed before the pin was back (then the pin may still name
# the unverified target, and --recover must see it).
settle_pin_marker() {
	[ "$MARKER_OWNED" = 'true' ] || return 0
	if pin_marker_stays "$1"; then
		say "the pin marker stays ($(pwd)/$PIN_MARKER): run --recover once the cause is fixed"
		return 0
	fi
	rm -f "$PIN_MARKER"
	sync . 2>/dev/null || sync
}

# pin_marker_stays STATUS — the rollback failed before the pin was back: the
# marker (and the checkout it names) is --recover's to settle.
pin_marker_stays() {
	[ "$MARKER_OWNED" = 'true' ] && [ "$1" = 'rollback_failed' ] && [ "$PIN_RESTORED" != 'true' ]
}

# marker_field KEY [FILE] — one value of a marker (default: the pin marker; '' when absent).
marker_field() { sed -n "s/^$1=//p" "${2:-$PIN_MARKER}" | head -n 1; }

# read_pin_marker — the marker into FROM / TARGET / ROLLBACK_REF / REQUEST_ID /
# PREV_HEAD / PREV_BRANCH; status 1 when a value is outside its grammar.
read_pin_marker() {
	FROM="$(marker_field from)" TARGET="$(marker_field to)" ROLLBACK_REF="$(marker_field rollback)"
	REQUEST_ID="$(marker_field request)" PREV_HEAD="$(marker_field prev_head)" PREV_BRANCH="$(marker_field prev_branch)"
	# a branch name outside the ref grammar is dropped: the restore detaches at PREV_HEAD
	[[ "$PREV_BRANCH" =~ $GIT_REF_RE ]] || PREV_BRANCH=''
	dedalo_version_grammar "$FROM" && dedalo_version_grammar "$TARGET" &&
		[[ "$ROLLBACK_REF" =~ ^.+:rollback-[0-9]{8}T[0-9]{6}Z$ ]] && [ "${ROLLBACK_REF%:*}" = "$IMAGE" ] &&
		{ [ -z "$REQUEST_ID" ] || uuid_grammar "$REQUEST_ID"; } &&
		{ [ -z "$PREV_HEAD" ] || [[ "$PREV_HEAD" =~ $GIT_REF_RE ]]; }
}

# refuse_if_interrupted — an earlier run moved the pin and never settled it: the
# pinned version is no baseline until --recover has run.
refuse_if_interrupted() {
	[ -f "$PIN_MARKER" ] || return 0
	finish refused interrupted "an earlier update moved DEDALO_VERSION and was interrupted before its health check ($(pwd)/$PIN_MARKER) — run ./deploy/dedalo-image-update.sh --recover first (the host updater does it on its next pass)"
}

# recover — reconcile the marker: roll back when DEDALO_VERSION still names its
# target (or its source: a rollback cut short after the re-pin); refuse a pin
# someone changed by hand, keeping the marker. A `healthy=1` marker is a GREEN
# update cut short in its cleanup: settled as green, never rolled back.
recover() {
	local pinned="$FROM"
	# a killed run's render and temporary copies, whichever branch reconciles it (review 5 #5)
	sweep_site_leftovers
	if ! [ -f "$PIN_MARKER" ]; then
		# The operator's checkout FIRST (review 3 #9): nginx is recreated under the stack
		# file it names, and a site that cannot be served never blocks the checkout's return.
		# A checkout that cannot move is refused AFTER the site's bytes went back (review 4
		# #4), with nginx left for the pass that puts the checkout back (review 5 #4).
		# Exit 3 = only the site failed (no checkout left to settle): the host updater tells
		# the two apart (review 4 #5).
		local found='false'
		if [ -f "$CHECKOUT_MARKER" ]; then
			if [ -f "$SITE_PREV" ]; then CHECKOUT_REFUSAL_DEFERRED='true'; fi
			restore_interrupted_checkout
			found='true'
		fi
		if [ -f "$SITE_PREV" ] && [ -n "$CHECKOUT_REFUSAL" ]; then
			# the checkout stays on the release: the previous site's BYTES go back (a restart
			# never serves the new one), nginx is NOT recreated under the release's stack file
			# — the copy stays, and the pass that puts the checkout back recreates it under the
			# operator's (review 5 #4)
			SITE_OWNED='true' found='true'
			if restore_site; then
				say "the previous site's bytes are back in $SITE_CONF; nginx is recreated on it once the checkout is back (its copy $SITE_PREV kept until then)"
			else
				say "could not copy $SITE_PREV back to $SITE_CONF"
			fi
		elif [ -f "$SITE_PREV" ]; then
			SITE_OWNED='true' found='true'
			if ! restore_interrupted_site; then
				SITE_ONLY_FAILED='true'
				finish failed site_render_failed "the previous site an interrupted update left ($(pwd)/$SITE_PREV) could not be put back and served — it is kept: the next pass retries, or copy it to $SITE_CONF by hand and recreate the nginx service"
			fi
		fi
		[ -z "$CHECKOUT_REFUSAL" ] || finish refused interrupted "$CHECKOUT_REFUSAL"
		# the killed run may have recreated nginx on the release's copy script (7b)
		if [ "$found" = 'true' ]; then nginx_on_previous || say 'nginx could not be recreated on the copy script of this checkout: recreate the nginx service by hand'; fi
		[ "$found" = 'true' ] || say 'no interrupted update to recover'
		exit 0
	fi
	read_pin_marker ||
		finish rollback_failed interrupted "the pin marker $(pwd)/$PIN_MARKER is unreadable — check DEDALO_VERSION in $ENV_FILE by hand, then delete it"
	if [ "$(marker_field healthy)" = '1' ]; then
		if [ "$pinned" = "$TARGET" ]; then
			# green settles the site too: its previous copy dropped, never later read as an
			# interrupted run's and put back over the served one (review 2 #3/#5)
			MARKER_OWNED='true' SITE_OWNED='true'
			finish_green "the update to $TARGET had come up healthy before it was cut short — nothing rolled back"
		fi
		finish rollback_failed interrupted "DEDALO_VERSION is $pinned, but the update $FROM -> $TARGET came up healthy at $TARGET — someone changed it: check it by hand, then delete $(pwd)/$PIN_MARKER"
	fi
	if [ "$pinned" != "$TARGET" ] && [ "$pinned" != "$FROM" ]; then
		finish rollback_failed interrupted "DEDALO_VERSION is $pinned, but the interrupted update moved it $FROM -> $TARGET — someone changed it: check it by hand, then delete $(pwd)/$PIN_MARKER"
	fi
	MARKER_OWNED='true' PIN_MOVED='true' SITE_OWNED='true'
	# a build run's marker names the operator's checkout: the rollback puts it back
	if [ -n "$PREV_HEAD" ]; then CHECKOUT_MOVED='true'; fi
	roll_back interrupted
}

# on_signal NAME — TERM/INT/HUP from the backup on (RCY-195). Before the pin
# marker exists nothing is re-pinned: `failed / interrupted`, and finish puts a
# moved checkout back and drops the rollback tag. Once the pin may have moved:
# roll back ONCE. A signal during the rollback or the final settlement lets it
# finish. Either way the exit is non-zero (finish).
# shellcheck disable=SC2317 # reached only through the TERM/INT/HUP traps
on_signal() {
	if [ "$ROLLING_BACK" = 'true' ] || [ "$FINISHING" = 'true' ]; then
		say "SIG$1 during the rollback or the final settlement — letting it finish"
		return 0
	fi
	# The marker FILE decides, not only the flag (review C2#13): a signal between
	# write_pin_marker's mv and its MARKER_OWNED finds a marker this run wrote (the
	# traps are armed after refuse_if_interrupted, so no other run's marker can be
	# here) — adopted and rolled back, never left behind with its anchor dropped.
	if [ "$MARKER_OWNED" != 'true' ] && [ -f "$PIN_MARKER" ]; then
		MARKER_OWNED='true' PIN_MOVED='true'
	fi
	if [ "$MARKER_OWNED" != 'true' ]; then
		finish failed interrupted "interrupted by SIG$1 before DEDALO_VERSION moved — nothing re-pinned, the engine untouched"
	fi
	say "interrupted by SIG$1 before the health check of $TARGET"
	roll_back interrupted
}

trap_interrupts() {
	trap 'on_signal TERM' TERM
	trap 'on_signal INT' INT
	trap 'on_signal HUP' HUP
}

# --- compose --------------------------------------------------------------------

dc() { dedalo_compose "$ENV_FILE" plain "$@"; }

running_container() { dc ps -q "$1" 2>/dev/null | head -n 1 || true; }

# --- 2. the env file ------------------------------------------------------------

read_env() {
	MODE="$(dedalo_env_get "$ENV_FILE" DEDALO_IMAGE_MODE)"
	IMAGE="$(dedalo_env_get "$ENV_FILE" DEDALO_IMAGE)"
	FROM="$(dedalo_env_get "$ENV_FILE" DEDALO_VERSION)"
	VERIFY="$(dedalo_env_get "$ENV_FILE" DEDALO_IMAGE_VERIFY)"
}

check_env() {
	local problems='' key='' why=''
	[ -f "$ENV_FILE" ] || finish refused env_incomplete "no $ENV_FILE here — run this from the stack directory, or name it with --env-file"
	[ -r "$ENV_FILE" ] || finish refused env_incomplete "$ENV_FILE cannot be read by this account ($(id -un)) — run this as the account that owns it"
	problems="$(dedalo_env_problems "$ENV_FILE")"
	if [ -z "$problems" ] && ! [ -f "$(dedalo_env_get "$ENV_FILE" DEDALO_COMPOSE_FILE)" ]; then
		problems='DEDALO_COMPOSE_FILE names a file that is not in this directory'
	fi
	[ -n "$problems" ] || return 0
	say "$ENV_FILE does not say where this installation's image comes from:"
	while read -r key why; do
		say "  $key is $why"
	done <<<"$problems"
	# The lines to paste: bare KEY=value, no indentation, no inline comment — exactly
	# the shape both readers of the file (compose and this script) agree on.
	say 'Add (or correct) these lines in it:'
	while read -r key why; do
		printf '%s=%s\n' "$key" "$(suggested_value "$key")" >&2
	done <<<"$problems"
	say 'A local build (the values above) is right for an installation that built its image here; to pull, see docs/install/docker.md.'
	finish refused env_incomplete
}

suggested_value() {
	case "$1" in
		DEDALO_COMPOSE_FILE) echo 'docker-compose.simple.yml' ;;
		DEDALO_IMAGE) echo 'localhost/dedalo' ;;
		# the image tag of this checkout's own release identity (7.0.0-beta.7, 7.0.0-dev):
		# what a build here is tagged and labelled — never the bare data version (C3i-F1)
		DEDALO_VERSION) checkout_image_tag || echo '<the release or prerelease this installation runs>' ;;
		DEDALO_IMAGE_MODE) echo 'build' ;;
		DEDALO_IMAGE_VERIFY) echo 'none' ;;
	esac
}

# checkout_image_tag — the image tag of this checkout's identity, or status 1 when the
# identity is a -dev build (no image is ever named by one: VERSIONING_SPEC §2).
checkout_image_tag() {
	local identity=''
	identity="$(dedalo_release_identity .)" || return 1
	dedalo_is_dev_tag "$identity" && return 1
	dedalo_image_tag_of "$identity"
}

# --- 3. the version -------------------------------------------------------------

check_version() {
	local order='' why='' hint=''
	dedalo_version_grammar "$TARGET" ||
		finish refused version_refused "'$TARGET' is not a version (X.Y.Z or X.Y.Z-alpha.N / -beta.N / -rc.N)"
	# Docker has no nightly images: a -dev version is refused whatever the pin (VERSIONING_SPEC S3).
	if dedalo_is_dev_tag "$TARGET"; then
		finish refused version_refused "Docker has no nightly images: $TARGET is a development build, so there is no image to install. Nightlies reach tree installs through the code update path (tree archives); a Docker install runs tagged releases only"
	fi
	# --ref names the commit of a prerelease built under another name (owner Q3); a
	# release is built from its own tag only.
	if [ -n "$GIT_REF" ] && { [ "$MODE" != 'build' ] || ! dedalo_is_prerelease_tag "$TARGET"; }; then
		finish refused version_refused '--ref names what to build: build mode, and a prerelease version only (a release is built from its own tag)'
	fi
	order="$(dedalo_version_cmp "$TARGET" "$FROM")"
	case "$order" in
		-1) why="$TARGET comes before the pinned $FROM" ;;
		0) why="$TARGET is the pinned version" ;;
	esac
	[ -n "$why" ] || return 0
	# Back to an older DATA version: never — its migrations ran on this database.
	if [ "$(dedalo_version_triple "$TARGET")" != "$(dedalo_version_triple "$FROM")" ]; then
		finish refused downgrade_refused "$why"
	fi
	# Within ONE data version no migration separates the two, so the operator may
	# waive the order — and one installation must (owner Q4): a stack BUILT from a
	# beta before 7.0.0-beta.7 is pinned at the bare X.Y.Z while it runs that beta,
	# so its first prerelease update reads as a step back.
	if [ "$SKIP_VERSION_CHECK" = 'true' ]; then
		say "$why — waived (--skip-version-check: same data version $(dedalo_version_triple "$FROM"), no migration between them)"
		return 0
	fi
	# The hint is for a stack pinned at a BARE X.Y.Z (a beta built before beta.7). A
	# pin that already names a prerelease or -dev is not that stack: no hint for it.
	hint=''
	# The same release asked for again is its own outcome: nothing steps back,
	# so there is no skip hint — the hint below is for a step back only.
	if [ "$order" = '0' ]; then finish refused same_version "$why"; fi
	case "$FROM" in
		*-*) ;;
		*) hint=". A stack built from a beta before 7.0.0-beta.7 is pinned at the bare $(dedalo_version_triple "$FROM") although it runs that beta: if this is one, re-run ONCE with --skip-version-check (it waives this order within the data version $(dedalo_version_triple "$FROM") only — never a step back to an older one; docs/install/docker.md)" ;;
	esac
	finish refused downgrade_refused "$why$hint"
}

# --- 4. the engine's own walk ---------------------------------------------------

ENGINE_SAID='' ENGINE_CODE=0

# engine_check TAG — ask the running engine; its reason id in ENGINE_SAID (a-z_
# only, bounded: it reaches the terminal), its exit code in ENGINE_CODE.
engine_check() {
	local said=''
	ENGINE_CODE=0
	said="$(dc exec -T dedalo bun scripts/ops/image_update_channel.ts check-target "$1" 2>/dev/null)" || ENGINE_CODE=$?
	ENGINE_SAID="$(printf '%s' "$said" | tr -cd 'a-z_' | head -c 64)"
}

# engine_blind_to_identity — status 0 when the engine's refusal of TARGET is about
# a PRERELEASE it cannot see, not about the data walk. Every engine that predates
# the identity walk (7.0.0-beta.6 and older) reads only X.Y.Z(-dev) and knows only
# its own X.Y.Z — and the engine that answers is the OLD image, so no later engine
# fixes this for the stack being updated. A current engine answers a prerelease
# itself (scripts/ops/image_update_channel.ts: the identity walk from what the image
# calls itself) and never says either blind answer for one: its same-X.Y.Z refusal
# is `not_newer_release`, which is never re-asked. Two answers are blind: `malformed_version` for a prerelease target (it cannot read
# the tag), and `downgrade_or_same_version` for a release from a prerelease of the
# same X.Y.Z (rc.1 → 7.0.0: it sees 7.0.0 → 7.0.0). The walk of either is its DATA
# walk (design 2.8.3: the same X.Y.Z crosses no migration, another X.Y.Z must be
# the next rung), and an engine of any age answers exactly that for X.Y.Z-dev:
# the same X.Y.Z or the next rung legal, a skip or a step back refused. Release
# order WITHIN the data version was step 3's job.
engine_blind_to_identity() {
	[ "$ENGINE_CODE" = 3 ] || return 1
	case "$ENGINE_SAID" in
		malformed_version) dedalo_is_prerelease_tag "$TARGET" ;;
		downgrade_or_same_version)
			dedalo_is_prerelease_tag "$FROM" &&
				[ "$(dedalo_version_triple "$TARGET")" = "$(dedalo_version_triple "$FROM")" ]
			;;
		*) return 1 ;;
	esac
}

check_with_engine() {
	local asked="$TARGET"
	[ -n "$(running_container dedalo)" ] || finish refused not_running 'the dedalo service is not running — start it (up -d dedalo) and run this again'
	engine_check "$TARGET"
	if engine_blind_to_identity; then
		asked="$(dedalo_version_triple "$TARGET")-dev"
		say "the running engine does not know prerelease versions: asking it about the data version of $TARGET ($asked) instead"
		engine_check "$asked"
	fi
	case "$ENGINE_CODE" in
		0) return 0 ;;
		3) finish refused version_refused "the engine refuses $asked: $ENGINE_SAID" ;;
	esac
	if [ "$SKIP_VERSION_CHECK" = 'true' ]; then
		say 'the engine could not check the version walk — skipped (--skip-version-check)'
		return 0
	fi
	finish refused version_refused 'the running engine could not check this version (an image older than its update channel?). If it predates it, re-run with --skip-version-check'
}

# --- 4c. the served certificate's layout (P3-18, 2026-12-20) ----------------------
# The shipped stack files mount deploy/certs/served into nginx, never deploy/certs: a stack
# installed before then keeps its key and certificate as FILES in deploy/certs, which the
# new mount does not reach — the next recreation of nginx would start it with no
# certificate. So before anything changes, THIS tree's generator moves a flat pair into
# a generation: the same bytes, nothing issued, nothing reloaded. It is safe under the
# OLD stack file too — the top-level names become RELATIVE links inside deploy/certs, so
# the old mount resolves them the same way, and a rollback serves exactly what it did.
# A flat pair the generator refuses (a key that is not the certificate's) is a refusal
# with nothing changed, never an nginx left to fail later.
CERTS_DIR='deploy/certs'
certs_flat() {
	[ -f "$CERTS_DIR/fullchain.pem" ] && [ ! -L "$CERTS_DIR/fullchain.pem" ]
}
migrate_certs() {
	certs_flat || return 0
	if [ "$CHECK_ONLY" = 'true' ]; then
		bash deploy/dedalo-tls-rotate.sh --mode migrate --check --dir "$CERTS_DIR" --no-reload --quiet ||
			finish refused cert_migration_failed "the key and certificate in $(pwd)/$CERTS_DIR cannot be moved into $CERTS_DIR/served, which is what nginx mounts: a real run would be refused here — fix what the line above names"
		say "check: would move the key and certificate in $(pwd)/$CERTS_DIR into $CERTS_DIR/served (same bytes)"
		return 0
	fi
	bash deploy/dedalo-tls-rotate.sh --mode migrate --dir "$CERTS_DIR" --no-reload --quiet ||
		finish refused cert_migration_failed "the key and certificate in $(pwd)/$CERTS_DIR could not be moved into $CERTS_DIR/served, which is what nginx mounts — nothing changed; fix what the line above names (bash deploy/dedalo-tls-rotate.sh … --dir $CERTS_DIR)"
	! certs_flat ||
		finish refused cert_migration_failed "$(pwd)/$CERTS_DIR still holds its key and certificate as plain files after the move — nothing changed"
	say "moved the key and certificate in $CERTS_DIR into $CERTS_DIR/served (same bytes)"
}

# --- 4b. the stack file's third-party service pins (C25) --------------------------

# The services queued for 7b: one "<service> <running image> <pinned image>" line each.
SERVICE_RECONCILE=''

# stack_service_pins — one "<service> <image>" line per service of the stack file
# whose `image:` is a PINNED third-party reference (name:tag@sha256:<64 hex>, the
# tag never `latest`): plain awk over the stack files' own shape (two-space service
# keys under `services:`, four-space `image:`), the grammar judged by bash (an awk
# without interval expressions would misread `{64}`). The product image
# (`${DEDALO_IMAGE…}`) and an unpinned image are not pins and are skipped — the
# installer's twin is src/core/install/host/stack/images.ts stackFileServiceImages.
stack_service_pins() {
	local svc='' img=''
	stack_file_text | awk '
		/^services:/ { in_services = 1; next }
		/^[^ \t#]/ { in_services = 0 }
		in_services && /^  [A-Za-z0-9_.-]+:[ \t]*$/ { svc = $1; sub(/:$/, "", svc); next }
		in_services && svc != "" && /^    image:[ \t]*[^ \t]/ { print svc, $2 }
	' |
		while read -r svc img; do
			if [[ "$img" =~ ^[^@[:space:]:]+:[^@[:space:]:/]+@sha256:[0-9a-f]{64}$ ]] && [[ "$img" != *:latest@* ]]; then
				printf '%s %s\n' "$svc" "$img"
			fi
		done
}

# PINS_REF — the commit whose stack file the pins are judged on; empty = the file
# on disk. Build mode sets it to the release ref while the checkout has not moved.
PINS_REF=''

# stack_file_text — the stack file the pins are judged on: the file on disk, or
# PINS_REF's committed copy (a release that does not track it leaves the one on
# disk in place, so that one is read).
stack_file_text() {
	local file=''
	file="$(dedalo_env_get "$ENV_FILE" DEDALO_COMPOSE_FILE)"
	if [ -n "$PINS_REF" ] && git cat-file -e "$PINS_REF:$file" 2>/dev/null; then
		git show "$PINS_REF:$file"
	else
		cat "$file"
	fi
}

# release_pins_ref — build mode: the release ref when this clone already holds it
# (status 0, printed); status 1 otherwise (pull mode, or the fetch brings it).
release_pins_ref() {
	local ref=''
	[ "$MODE" = 'build' ] && dedalo_is_checkout "$(pwd)" || return 1
	ref="$(build_ref)"
	git rev-parse --verify -q "$ref^{commit}" >/dev/null || return 1
	printf '%s' "$ref"
}

# service_running_image SERVICE — the image reference the RUNNING container of a
# service was created from (as compose passed it: `postgres:18.6@sha256:…`, or a
# pre-pin `postgres:18`); empty when the service is not running.
service_running_image() {
	local container=''
	container="$(running_container "$1")"
	[ -n "$container" ] || return 0
	docker inspect --format '{{.Config.Image}}' "$container" 2>/dev/null || true
}

# service_major_of IMAGE — the DATA-FORMAT MAJOR an image reference names: `18` for
# postgres:18.6, `11` for mariadb:11.8.9, `pg18` for pgvector/pgvector:0.8.7-pg18;
# empty for an image whose major is no data format (nginx, certbot) or a tag that
# spells none. The bash twin of src/core/install/host/stack/images.ts
# dataFormatMajorOf (owner C24) — image_update_script_native holds them equal.
service_major_of() {
	local named="${1%%@*}" name='' tag='' rest=''
	rest="${named##*/}"
	case "$rest" in
		*:*) tag="${rest##*:}"; name="${named%:*}" ;;
		*) return 0 ;;
	esac
	case "$name" in
		postgres | mariadb) printf '%s' "$tag" | sed -nE 's/^([0-9]+)([.-].*)?$/\1/p' ;;
		pgvector/pgvector) printf '%s' "$tag" | tr '-' '\n' | grep -m1 -E '^pg[0-9]+$' | tr -d '\n' || true ;;
	esac
}

# data_format_image IMAGE — status 0 when the image's major is an on-disk data format.
data_format_image() {
	case "$(printf '%s' "${1%%@*}" | sed 's/:[^/:]*$//')" in
		postgres | mariadb | pgvector/pgvector) return 0 ;;
	esac
	return 1
}

# judge_service_pins — read-only: queue (SERVICE_RECONCILE) every pinned
# third-party service whose running image differs from the stack file's pin;
# status 1 with PIN_REFUSAL set when a data-format service's pinned major is not
# the running one (or the running one cannot be read — fail closed: a volume of an
# unknown format is never recreated under another server).
judge_service_pins() {
	local svc='' pinned='' running='' want='' have=''
	SERVICE_RECONCILE='' PIN_REFUSAL=''
	while read -r svc pinned; do
		[ -n "$svc" ] || continue
		running="$(service_running_image "$svc")"
		[ -n "$running" ] || continue
		[ "$running" != "$pinned" ] || continue
		if data_format_image "$pinned"; then
			want="$(service_major_of "$pinned")"
			have="$(service_major_of "$running")"
			if [ -z "$have" ]; then
				PIN_REFUSAL="the running $svc image '$running' spells no readable major, so this run cannot tell whether the stack file's pin ($pinned) is the same on-disk data format — check the service by hand, then run this again"
				return 1
			fi
			if [ "$want" != "$have" ]; then
				PIN_REFUSAL="the stack file pins $svc at $pinned (major $want) but the running service is $running (major $have): a $(printf '%s' "${pinned%%@*}" | sed 's/:[^/:]*$//') MAJOR is an on-disk data format and never moves with an image update — follow docs/install/docker.md (A new PostgreSQL, pgvector or MariaDB major), then run this again"
				return 1
			fi
		fi
		SERVICE_RECONCILE="${SERVICE_RECONCILE}${svc} ${running} ${pinned}"$'\n'
	done <<<"$(stack_service_pins)"
}

# check_service_pins — step 4b: the pins judged before anything changes; in build
# mode on the release's stack file when this clone holds the release (RCD-12).
check_service_pins() {
	PINS_REF="$(release_pins_ref || true)"
	judge_service_pins || finish refused service_major_mismatch "$PIN_REFUSAL"
	PINS_REF=''
}

# say_service_pins VERB — one line per queued service ("would also reconcile" in a dry run).
say_service_pins() {
	local svc='' running='' pinned=''
	[ -n "$SERVICE_RECONCILE" ] || return 0
	while read -r svc running pinned; do
		[ -n "$svc" ] || continue
		say "$1 $svc: $running -> $pinned"
	done <<<"$SERVICE_RECONCILE"
}

# --- 7b. the service pins, reconciled -----------------------------------------------

# reconcile_service_pins — pull each queued pin and recreate ONLY that service
# (`--no-deps`: the engine is recreated by step 9, against the reconciled stack).
# --- the installer's Let's Encrypt override (owner ruling 2026-12-23) -------------
# Before the first compose call that matters: compose.override.yaml as an earlier installer
# wrote it, never edited, becomes this release's text (deploy/dedalo-image-lib.sh). Its
# text belongs to THIS checkout's stack file, so it stays whatever this update's outcome.
# A dry run judges the stack over the text a real run would write, in a file of its own.
refresh_install_override() {
	local status=0
	case "$(dedalo_install_override_state "$DEDALO_INSTALL_OVERRIDE")" in
		edited)
			say "kept $DEDALO_INSTALL_OVERRIDE: it is not, byte for byte, what an installer wrote, so this update does not replace it. This release's text, to compare: bash -c '. deploy/dedalo-image-lib.sh; dedalo_install_override_text'"
			return 0
			;;
		outdated) : ;;
		*) return 0 ;;
	esac
	if [ "$CHECK_ONLY" = 'true' ]; then
		say "check: would rewrite $DEDALO_INSTALL_OVERRIDE (an earlier installer's Let's Encrypt text, never edited)"
		CHECK_OVERRIDE="$(mktemp "${TMPDIR:-/tmp}/dedalo-override.XXXXXX")"
		trap 'rm -f "$CHECK_OVERRIDE"' EXIT
		dedalo_install_override_renewed "$DEDALO_INSTALL_OVERRIDE" >"$CHECK_OVERRIDE"
		DEDALO_INSTALL_OVERRIDE="$CHECK_OVERRIDE"
		return 0
	fi
	dedalo_install_override_refresh || status=$?
	[ "$status" -eq 0 ] ||
		finish failed service_pin_failed "could not rewrite $(pwd)/$DEDALO_INSTALL_OVERRIDE with this release's Let's Encrypt text — it is untouched, nothing re-pinned"
	say "rewrote $DEDALO_INSTALL_OVERRIDE: an earlier installer wrote it and nobody edited it"
}
CHECK_OVERRIDE=''

# renewal_override — the stack runs this release's Let's Encrypt override.
renewal_override() { [ "$(dedalo_install_override_state "$DEDALO_INSTALL_OVERRIDE")" = 'current' ]; }

# reconcile_renewal — the certificate renewal of a Let's Encrypt stack runs as the override
# and the stack file say. Asked every update, not only when this run rewrote the override: a
# run that ended in between left it rewritten and the service as it was. compose recreates
# it only when its definition changed.
reconcile_renewal() {
	renewal_override || return 0
	dc up -d --no-build --no-deps certbot ||
		finish failed service_pin_failed "the certbot service (the certificate renewal) could not be started as $DEDALO_INSTALL_OVERRIDE and the stack file say — nothing re-pinned, the engine untouched"
}

reconcile_service_pins() {
	local svc='' running='' pinned=''
	[ -n "$SERVICE_RECONCILE" ] || return 0
	while read -r svc running pinned; do
		[ -n "$svc" ] || continue
		say "reconciling the $svc pin: $running -> $pinned"
		docker pull "$pinned" || finish failed service_pin_failed "could not pull $pinned for the $svc service — nothing re-pinned, the engine untouched"
		if [ "$svc" = 'nginx' ]; then NGINX_TOUCHED='true'; fi
		dc up -d --no-build --no-deps "$svc" || finish failed service_pin_failed "could not recreate the $svc service at $pinned — nothing re-pinned, the engine untouched; a service already recreated keeps that pin until \`up -d\` reconciles it with the stack file of the checkout"
	done <<<"$SERVICE_RECONCILE"
}

# --- 7 (dry run). the new image, read and not pulled ----------------------------

# remote_digest REF — the registry digest REF names, read from its manifest (no
# layer is pulled); status 1 when the registry does not say one.
remote_digest() {
	local digest=''
	digest="$(docker buildx imagetools inspect "$1" --format '{{.Manifest.Digest}}' 2>/dev/null)" || return 1
	dedalo_digest_grammar "$digest" || return 1
	printf '%s' "$digest"
}

# remote_version_label REF — the org.opencontainers.image.version label of EVERY
# platform's image config REF names, read from the registry (no layer pulled), one
# bracketed value per platform: "[7.0.1][7.0.1]" for a multi-platform index,
# "[7.0.1]" for a single image; a platform without the label reads "[]". The
# template takes both shapes: `.Image` is a platform map for an index (where
# `.Image.Config` is absent) and one image for a single manifest. Verified against
# registry-1.docker.io (alpine:3.19, its index and one of its platform digests).
remote_version_label() {
	docker buildx imagetools inspect "$1" --format '{{if .Image.Config}}[{{index .Image.Config.Labels "org.opencontainers.image.version"}}]{{else}}{{range $platform, $image := .Image}}[{{index $image.Config.Labels "org.opencontainers.image.version"}}]{{end}}{{end}}' 2>/dev/null
}

# declares_version LABELS — status 0 when LABELS (remote_version_label) names TARGET
# for every platform and there is at least one. Fails closed: an empty answer, a
# platform without the label, or another version anywhere is a refusal.
declares_version() {
	[ -n "$1" ] && [ -z "${1//"[$TARGET]"/}" ]
}

# check_build_source — the read-only half of build mode (the dry run): what
# build_image would refuse, judged on a clean export of the release ref. git archive
# applies export-subst, so the export carries the same stamp the builder's snapshot
# does; the checkout, its HEAD and its working tree are not moved, and nothing is
# fetched or built.
check_build_source() {
	local ref='' tree='' identity=''
	dedalo_is_checkout "$(pwd)" || finish refused build_failed "$(dedalo_no_checkout_sentence "$(pwd)")"
	[ -z "$(git status --porcelain --untracked-files=no)" ] ||
		finish refused build_failed 'this checkout has local changes to tracked files — commit or discard them first'
	ref="$(build_ref)"
	git rev-parse --verify -q "$ref^{commit}" >/dev/null ||
		finish refused build_failed "$ref is not a commit of this checkout — fetch it first (git fetch --all --tags), or name another with --ref"
	tree="$(mktemp -d)"
	if ! git archive "$ref" | tar -x -C "$tree"; then
		rm -rf "$tree"
		finish refused build_failed "could not export $ref"
	fi
	identity="$(dedalo_release_identity "$tree" || true)"
	rm -rf "$tree"
	builds_target "$identity" ||
		finish refused version_refused "$ref is ${identity:-no Dédalo version}, not $TARGET"
}

# check_image — the read-only half of step 7 (the dry run). Pull mode: the image is
# in the registry and, when the install asks for it, its signed digest carries the
# version it names — the same two claims dedalo_verify_release makes after a pull
# (the labels of every platform here, where a real pull reads the one it fetched:
# stricter, never looser). Build mode: check_build_source.
check_image() {
	local ref="$IMAGE:$TARGET" digest='' labels='' code=0
	if [ "$MODE" = 'build' ]; then
		check_build_source
		return 0
	fi
	dedalo_image_available "$ref" || code=$?
	[ "$code" = 0 ] || finish refused pull_failed "could not pull $ref (the registry has no such image, or it could not be reached: code $code)"
	[ "$VERIFY" = 'cosign' ] || return 0
	command -v cosign >/dev/null 2>&1 || finish refused verify_failed 'DEDALO_IMAGE_VERIFY=cosign but cosign is not installed on this host'
	digest="$(remote_digest "$ref" || true)"
	labels="$(remote_version_label "$IMAGE@$digest" || true)"
	if ! { [ -n "$digest" ] && dedalo_cosign_verify "$IMAGE@$digest" && declares_version "$labels"; }; then
		finish refused verify_failed "$ref does not carry Dédalo's signature for version $TARGET"
	fi
	say "signature verified (dry run): $IMAGE@$digest is version $TARGET"
}

# --- 5. the backup --------------------------------------------------------------

# check_backup_service — the backup's read-only precondition, judged by a real run and by
# --check alike (RDA-750): a dry run that skipped it promised an update the run refused.
check_backup_service() {
	[ "$NO_BACKUP" != 'true' ] || return 0
	[ -n "$(dc ps -q --status running backup 2>/dev/null || true)" ] ||
		finish refused backup_failed 'the backup service is not running — start it (up -d backup), or waive the backup with --no-backup'
}

take_backup() {
	local said=''
	if [ "$NO_BACKUP" = 'true' ]; then
		say 'NO pre-update backup (--no-backup): a failed update can only roll the CODE back'
		return 0
	fi
	say 'taking a verified database backup first…'
	said="$(dc exec -T backup /opt/dedalo/master_dedalo/deploy/dedalo-db-backup.sh \
		--label pre-image-update --dir /backups/db --keep 5 \
		--db-key DB_NAME --host-key DB_HOST --port-key DB_PORT \
		--user-key DB_USER --password-key DB_PASSWORD --socket-key DB_SOCKET \
		--pg-dump pg_dump --pg-restore pg_restore)" || finish failed backup_failed 'the database backup failed — nothing was changed'
	BACKUP_PATH="$(printf '%s\n' "$said" | sed -n 's/^dedalo-db-backup: verified \([^ ]*\).*$/\1/p' | tail -n 1)"
	backup_path_grammar "$BACKUP_PATH" || finish failed backup_failed 'the backup reported no verified dump — nothing was changed'
	say "backup: $BACKUP_PATH"
}

# --- 6. the rollback anchor -----------------------------------------------------

anchor_rollback() {
	local container='' image_id=''
	container="$(running_container dedalo)"
	image_id="$(docker inspect --format '{{.Image}}' "$container" 2>/dev/null || true)"
	dedalo_digest_grammar "$image_id" || finish refused not_running 'could not read the image the engine runs — nothing was changed'
	STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
	ROLLBACK_REF="$IMAGE:rollback-$STAMP"
	docker tag "$image_id" "$ROLLBACK_REF" || finish failed not_running "could not tag the running image as $ROLLBACK_REF"
	ANCHOR_OWNED='true'
	say "the running image is kept as $ROLLBACK_REF"
}

# --- 7. the new image -----------------------------------------------------------

# RELEASE_TAG_MOVED: this run began a pull or a build that moves the local tag
# $IMAGE:$TARGET. IMAGE_VERIFIED: what that tag names passed the verification .dedalo.env
# asks for (`none` asks for none). Both are set BEFORE the command they describe, because
# bash runs a signal's trap only when docker or cosign returns: the tag has moved by then.
RELEASE_TAG_MOVED='false' IMAGE_VERIFIED='true'

# settle_release_tag — part of every outcome but green that did not reach the re-pin,
# whatever ended the run (a refusal, a failed step, a signal), before the rollback tag is
# dropped. Status 1: the tag could not be put back, so the rollback tag must stay.
#  - TARGET = FROM (--skip-version-check): the PINNED tag is the one that moved, and the
#    next `up -d` would start an image that was never checked, with no backup and no
#    rollback (RDA-368). It names the running image again.
#  - another TARGET whose image was not verified: it does not stay under a release tag
#    (SEC7-055, RDA-321).
settle_release_tag() {
	[ "$RELEASE_TAG_MOVED" = 'true' ] && [ "$PIN_MOVED" != 'true' ] && [ "$ROLLING_BACK" != 'true' ] || return 0
	if [ "$TARGET" = "$FROM" ]; then
		docker tag "$ROLLBACK_REF" "$IMAGE:$FROM" >/dev/null || {
			say "$IMAGE:$FROM, the pinned tag, names the NEW image and could not be put back. Before any 'up -d', run: docker tag $ROLLBACK_REF $IMAGE:$FROM"
			return 1
		}
	elif [ "$IMAGE_VERIFIED" != 'true' ]; then
		docker rmi "$IMAGE:$TARGET" >/dev/null 2>&1 || true
	fi
	if [ "$IMAGE_VERIFIED" != 'true' ] && [ -n "$DIGEST" ]; then
		docker rmi "$IMAGE@$DIGEST" >/dev/null 2>&1 || true
	fi
}

pull_image() {
	RELEASE_TAG_MOVED='true'
	[ "$VERIFY" != 'cosign' ] || IMAGE_VERIFIED='false'
	docker pull "$IMAGE:$TARGET" || finish failed pull_failed "could not pull $IMAGE:$TARGET"
	DIGEST="$(dedalo_repo_digest "$IMAGE" "$TARGET" || true)"
	[ "$VERIFY" = 'cosign' ] || return 0
	command -v cosign >/dev/null 2>&1 ||
		finish failed verify_failed 'DEDALO_IMAGE_VERIFY=cosign but cosign is not installed on this host'
	{ [ -n "$DIGEST" ] && dedalo_verify_release "$IMAGE" "$DIGEST" "$TARGET"; } ||
		finish failed verify_failed "$IMAGE:$TARGET does not carry Dédalo's signature for version $TARGET"
	IMAGE_VERIFIED='true'
	say "signature verified: $IMAGE@$DIGEST is version $TARGET"
}

# build_ref — the commit a build checks out: --ref, or the prerelease's own tag (a
# release or prerelease is built from its exact annotated tag; -dev is never built).
build_ref() {
	if [ -n "$GIT_REF" ]; then
		echo "$GIT_REF"
	else
		echo "v$TARGET"
	fi
}

# builds_target IDENTITY — status 0 when a commit of that identity builds TARGET.
builds_target() {
	[ "$(dedalo_image_tag_of "$1" || true)" = "$TARGET" ]
}

restore_checkout() {
	if [ -n "$PREV_BRANCH" ]; then
		git checkout -q "$PREV_BRANCH"
	else
		git checkout -q --detach "$PREV_HEAD"
	fi
}

# --- the checkout marker (RCY-191 / RCY-195) ---------------------------------------

# Build mode moves the operator's checkout to the release BEFORE anything is
# re-pinned. Where it was (the branch, else the commit) is written HERE, durably,
# before that first checkout — the pin marker comes much later, and a run killed
# in between (a TERM it could not answer, a KILL, the unit's start timeout, a
# power cut) must never leave the release commit to be mistaken for the
# operator's checkout by the next run. Gone when the checkout is back, or with a
# green outcome (the release checkout IS then the stack). Never in the image.
CHECKOUT_MARKER='.dedalo-image-update.checkout'
# CHECKOUT_MOVED: this run (or the marker it adopted) moved the checkout;
# CHECKOUT_RESTORED: it is back.
CHECKOUT_MOVED='false' CHECKOUT_RESTORED='false'

write_checkout_marker() {
	local tmp=''
	if ! { tmp="$(mktemp "./.dedalo-image-update-checkout.XXXXXX")" &&
		printf 'prev_head=%s\nprev_branch=%s\nrollback=%s\nfrom=%s\nto=%s\n' \
			"$PREV_HEAD" "$PREV_BRANCH" "$ROLLBACK_REF" "$FROM" "$TARGET" >"$tmp" &&
		mv -f "$tmp" "$CHECKOUT_MARKER"; }; then
		rm -f "$tmp"
		return 1
	fi
	sync "$CHECKOUT_MARKER" . 2>/dev/null || sync
}

# drop_checkout_marker — the checkout marker removed, durably.
drop_checkout_marker() {
	rm -f "$CHECKOUT_MARKER"
	sync . 2>/dev/null || sync
}

# put_checkout_back — the operator's checkout restored ONCE (its branch, else its
# commit), a build snapshot a signal cut short swept; the marker goes only when
# the checkout is back. Status 1 (said) when git could not move it.
put_checkout_back() {
	[ "$CHECKOUT_MOVED" = 'true' ] && [ "$CHECKOUT_RESTORED" != 'true' ] || return 0
	dedalo_image_context_sweep .
	if restore_checkout; then
		CHECKOUT_RESTORED='true'
		drop_checkout_marker
		return 0
	fi
	say "could not put the checkout back on ${PREV_BRANCH:-$PREV_HEAD} — $(pwd)/$CHECKOUT_MARKER names it, and the next run puts it back first (or by hand: git checkout ${PREV_BRANCH:-$PREV_HEAD})"
	return 1
}

# drop_rollback_tag — a run that ends before DEDALO_VERSION moved (and never
# rolled back) leaves no rollback anchor behind: the pinned image still runs.
# Only the anchor THIS run created (ANCHOR_OWNED): a --recover that read one from
# a pin marker it then refuses (a pin changed by hand, an unreadable marker) must
# keep it — it is the image the later recovery re-tags (review C#10). Never forced
# (a tag the running engine's image needs is refused by docker).
drop_rollback_tag() {
	[ "$ANCHOR_OWNED" = 'true' ] && [ "$PIN_MOVED" != 'true' ] && [ "$ROLLING_BACK" != 'true' ] || return 0
	docker rmi "$ROLLBACK_REF" >/dev/null 2>&1 || true
}

# settle_checkout STATUS — part of every final outcome. Green: the release
# checkout is the stack now, the marker goes. Any other: the release tag settled and
# this run's rollback tag dropped (above), then the operator's checkout put back — unless the pin marker
# stays, whose --recover puts it back together with the pin.
settle_checkout() {
	if [ "$1" = 'green' ]; then
		drop_checkout_marker
		return 0
	fi
	if settle_release_tag; then drop_rollback_tag; fi
	pin_marker_stays "$1" && return 0
	put_checkout_back || true
}

# read_checkout_marker — the marker into PREV_HEAD / PREV_BRANCH / STALE_ROLLBACK /
# STALE_FROM / STALE_TO; status 1 when the commit is outside the ref grammar.
STALE_ROLLBACK='' STALE_FROM='' STALE_TO=''
read_checkout_marker() {
	PREV_HEAD="$(marker_field prev_head "$CHECKOUT_MARKER")"
	PREV_BRANCH="$(marker_field prev_branch "$CHECKOUT_MARKER")"
	STALE_ROLLBACK="$(marker_field rollback "$CHECKOUT_MARKER")"
	STALE_FROM="$(marker_field from "$CHECKOUT_MARKER")"
	STALE_TO="$(marker_field to "$CHECKOUT_MARKER")"
	[[ "$PREV_BRANCH" =~ $GIT_REF_RE ]] || PREV_BRANCH=''
	[[ "$STALE_ROLLBACK" =~ ^.+:rollback-[0-9]{8}T[0-9]{6}Z$ ]] && [ "${STALE_ROLLBACK%:*}" = "$IMAGE" ] || STALE_ROLLBACK=''
	[[ "$PREV_HEAD" =~ $GIT_REF_RE ]]
}

# reached_repin — the checkout marker's run moved DEDALO_VERSION to its target
# (FROM is the pin read now): `to` names the pin, and `from` (when the marker has
# one) is not the pin too — a same-version rebuild cannot tell, and is put back.
reached_repin() {
	dedalo_version_grammar "$STALE_TO" && [ "$STALE_TO" = "$FROM" ] && [ "$STALE_FROM" != "$FROM" ]
}

# restore_interrupted_checkout — an earlier BUILD run moved the checkout and ended
# before it re-pinned (its checkout marker, no pin marker): the checkout goes back
# to the operator's branch FIRST, so this run's own PREV_HEAD is the operator's
# checkout and never the release a dead run left behind; that run's rollback tag
# is dropped. A pin marker is --recover's (refuse_if_interrupted ran before).
# A dry run only says it.
# settle_stale_rollback — the dead run's rollback tag dropped; a rebuild of the PINNED
# version may have moved the pinned tag, which first names the running image again
# (settle_release_tag's rule, for a run that could not apply it).
settle_stale_rollback() {
	[ -n "$STALE_ROLLBACK" ] || return 0
	if [ "$STALE_TO" = "$FROM" ]; then docker tag "$STALE_ROLLBACK" "$IMAGE:$FROM" >/dev/null 2>&1 || return 0; fi
	docker rmi "$STALE_ROLLBACK" >/dev/null 2>&1 || true
}

# checkout_refused MESSAGE — restore_interrupted_checkout's refusal: final, unless
# --recover still has an interrupted site to put back (CHECKOUT_REFUSAL_DEFERRED), which
# a checkout that cannot move must not block (review 4 #4) — recover() refuses after it.
CHECKOUT_REFUSAL_DEFERRED='false' CHECKOUT_REFUSAL=''
checkout_refused() {
	[ "$CHECKOUT_REFUSAL_DEFERRED" = 'true' ] || finish refused interrupted "$1"
	CHECKOUT_REFUSAL="$1"
}

restore_interrupted_checkout() {
	[ -f "$CHECKOUT_MARKER" ] && ! [ -f "$PIN_MARKER" ] || return 0
	read_checkout_marker || {
		checkout_refused "the checkout marker $(pwd)/$CHECKOUT_MARKER is unreadable — put the checkout back on your branch by hand (git checkout <branch>), then delete it"
		return 0
	}
	# What FINISHED, not that a marker exists (review C2#11): DEDALO_VERSION already
	# names the marker's target (and it is not where that run started) — with no pin
	# marker, that run reached its re-pin and settled GREEN; only the marker's own
	# removal was lost. The release checkout IS the stack, and the anchor is its
	# rollback point: both kept, only the marker goes.
	if reached_repin; then
		say "an earlier build re-pinned $STALE_TO and settled green — the checkout stays on the release"
		[ "$CHECK_ONLY" = 'true' ] || drop_checkout_marker
		STALE_ROLLBACK='' PREV_HEAD='' PREV_BRANCH=''
		return 0
	fi
	if [ "$CHECK_ONLY" = 'true' ]; then
		say "an earlier build was interrupted before it re-pinned: a real run first puts the checkout back on ${PREV_BRANCH:-$PREV_HEAD}"
		return 0
	fi
	say "an earlier build was interrupted before it re-pinned: putting the checkout back on ${PREV_BRANCH:-$PREV_HEAD} first"
	CHECKOUT_MOVED='true'
	if ! put_checkout_back; then
		CHECKOUT_MOVED='false'
		checkout_refused "the checkout is not where $(pwd)/$CHECKOUT_MARKER says it was — put it back by hand, then delete the marker"
		return 0
	fi
	settle_stale_rollback
	CHECKOUT_MOVED='false' CHECKOUT_RESTORED='false' PREV_HEAD='' PREV_BRANCH=''
}

# build_image — the release checked out here, then built by THE local builder
# (dedalo_image_build, deploy/dedalo-image-lib.sh — the installer's): a clean
# snapshot of that commit, never the working tree, so no uncommitted or untracked
# file reaches the image and it reports the version it is tagged with. The
# library was sourced before the checkout: the builder that runs is this one.
# Tracked changes are still refused: the checkout itself moves to the release.
# WHAT was checked out is judged by its RELEASE IDENTITY (dedalo_release_identity
# — what the engine built from it will call itself), not by the triple version.ts
# declares: a release or prerelease target must be exactly that tagged release.
build_image() {
	local ref='' identity=''
	dedalo_is_checkout "$(pwd)" || finish refused build_failed "$(dedalo_no_checkout_sentence "$(pwd)")"
	[ -z "$(git status --porcelain --untracked-files=no)" ] ||
		finish refused build_failed 'this checkout has local changes to tracked files — commit or discard them first'
	PREV_HEAD="$(git rev-parse HEAD)"
	PREV_BRANCH="$(git symbolic-ref -q --short HEAD || true)"
	git fetch --all --tags --quiet || finish failed build_failed 'git fetch failed'
	ref="$(build_ref)"
	# From the marker on, EVERY non-green outcome puts the checkout back (finish →
	# settle_checkout): these refusals, a failed pin reconcile, a pin marker or
	# re-pin that cannot be written, a signal (RCY-191 / RCY-195).
	write_checkout_marker ||
		finish failed build_failed "could not record where the checkout is ($(pwd)/$CHECKOUT_MARKER) — nothing checked out"
	CHECKOUT_MOVED='true'
	git checkout -q --detach "$ref" || finish refused build_failed "could not check out $ref"
	identity="$(dedalo_release_identity . || true)"
	builds_target "$identity" ||
		finish refused version_refused "$ref is ${identity:-no Dédalo version}, not $TARGET"
	# RCD-12: the checkout replaced the stack file — its pins, not the ones judged
	# before the fetch, are what step 9 brings up: judged again, the queue rebuilt.
	judge_service_pins || finish refused service_major_mismatch "$PIN_REFUSAL"
	RELEASE_TAG_MOVED='true'
	dedalo_image_build "$(pwd)" "$IMAGE:$TARGET" ||
		finish failed build_failed "the build of $ref failed — the running stack is unchanged"
}

# --- 7c. the full stack's site, rendered by the NEW image (RCZ-030) ------------------

SITE_CONF='deploy/nginx.docker.generated.conf'
SITE_PREV="$SITE_CONF.pre-update"
SITE_RECORD='.dedalo-install'
SITE_STAMP_RE='^# dedalo-install docker [0-9a-f]{16}$'
# SITE_OWNED: this run holds the lock and may settle a previous site (never another
# run's, e.g. on a `locked` refusal). SITE_REPLACED: this run put a new site in place.
SITE_OWNED='false' SITE_REPLACED='false'

# recorded_body_limits — DEDALO_PROXY_BODY_LIMITS as the renderer reads it (no byte that a
# JSON string would need escaped: such a value is refused there, by its form).
recorded_body_limits() {
	local limits=''
	limits="$(dedalo_env_get "$ENV_FILE" DEDALO_PROXY_BODY_LIMITS)"
	printf '%s' "${limits//[^A-Za-z0-9=,]/?}"
}

# site_record — the install record and the recorded body limits, as the renderer reads
# them: {"plan":…,"state":…,"body_limits":"…"}.
site_record() {
	printf '{"plan":' && cat "$SITE_RECORD/install.plan.json" &&
		printf ',"state":' && cat "$SITE_RECORD/install.state.json" &&
		printf ',"body_limits":"%s"}' "$(recorded_body_limits)"
}

# site_origin FILE — whose text follows the stamp (which survives an edit below it, so it
# proves nothing): `rendered` = what a renderer wrote, by the sha256 it put on line 2;
# `edited`; or `unproven` — a site from before that line, or no sha256 tool here.
SITE_HASH_RE='^# render sha256 [0-9a-f]{64}$'
site_origin() {
	local line='' sum=''
	line="$(sed -n 2p "$1")"
	if ! [[ "$line" =~ $SITE_HASH_RE ]] || ! sum="$(tail -n +3 "$1" | dedalo_sha256)"; then
		echo unproven
	elif [ "$line" = "# render sha256 $sum" ]; then
		echo rendered
	else
		echo edited
	fi
}

# new_image_ref — the new image; in pull mode its verified immutable digest (SEC7-055).
new_image_ref() {
	local ref="$IMAGE:$TARGET"
	if [ "$MODE" = 'pull' ] && [ -n "$DIGEST" ]; then
		ref="$IMAGE@$DIGEST"
	fi
	printf '%s' "$ref"
}

# render_site — this release's site on stdout, rendered INSIDE the new image.
render_site() {
	site_record | docker run --rm -i --network none --entrypoint bun "$(new_image_ref)" \
		run scripts/ops/stack_site_render.ts
}

# site_hand_command — the render an operator runs by hand (a kept, unstamped site).
site_hand_command() {
	printf "{ printf '{\"plan\":'; cat %s/install.plan.json; printf ',\"state\":'; cat %s/install.state.json; printf ',\"body_limits\":\"%s\"}'; } | docker run --rm -i --network none --entrypoint bun %s run scripts/ops/stack_site_render.ts > %s.new — compare it with the site, move it into place, then recreate the nginx service" \
		"$SITE_RECORD" "$SITE_RECORD" "$(recorded_body_limits)" "$IMAGE:$TARGET" "$SITE_CONF"
}

# sync_site_paths PATH… — the files' data and the deploy directory's entries durable
# (GNU sync fsyncs each argument; elsewhere a whole sync).
sync_site_paths() {
	sync "$@" deploy 2>/dev/null || sync
}

# copy_into_place FILE NAME — the bytes of FILE at NAME in ONE rename: a temporary copy
# in deploy/, durable, renamed over NAME, the rename durable. Status 1: NAME untouched and
# the temporary copy gone — a half-written file never takes a name (review 3 #1/#3).
SITE_TMP_PREFIX='deploy/.nginx-site-copy.'
copy_into_place() {
	local tmp=''
	tmp="$(mktemp "${SITE_TMP_PREFIX}XXXXXX")" || return 1
	if cp -p "$1" "$tmp" && sync_site_paths "$tmp" && mv -f "$tmp" "$2"; then
		sync_site_paths "$2"
		return 0
	fi
	rm -f "$tmp"
	return 1
}

# restore_site — the previous site's bytes back at the name (status 1: they could not
# be). A COPY: $SITE_PREV stays until nginx serves what it holds (drop_site_prev) — the
# retry handle of a run that dies between the two (review 3 #2/#8). Never a moment
# without a file there (a bind mount of a missing source makes Docker create a DIRECTORY).
restore_site() {
	[ -f "$SITE_PREV" ] || return 0
	copy_into_place "$SITE_PREV" "$SITE_CONF"
}

# drop_site_prev — the previous copy gone, durably: before the pin marker's removal on
# green (settle order), so a crash never leaves it without the marker over a site that
# went green (review 3 #7 — reconcile_site would put it back).
# A replaced site nobody can prove unedited is not deleted: it keeps a name of its own.
SITE_KEPT="$SITE_CONF.replaced"
drop_site_prev() {
	[ -f "$SITE_PREV" ] || return 0
	if [ "$(site_origin "$SITE_PREV")" != 'rendered' ] && ! cmp -s "$SITE_PREV" "$SITE_CONF"; then
		mv -f "$SITE_PREV" "$SITE_KEPT"
		say "the site this one replaced is kept as $SITE_KEPT: it was edited, or an earlier release wrote it and an edit in it cannot be told apart. If you edited it, compare the two; the request-body limits go in DEDALO_PROXY_BODY_LIMITS ($ENV_FILE), then --site"
	fi
	rm -f "$SITE_PREV"
	sync deploy 2>/dev/null || sync
}

# sweep_site_leftovers — a killed run's render and temporary copies (never a name the
# site is served from): every --recover (both branches) and step 7c's reconcile.
sweep_site_leftovers() {
	rm -f "$SITE_TMP_PREFIX"?????? "$SITE_CONF.next"
}

# restore_interrupted_site — a run killed after it kept the previous site aside and
# before it re-pinned left it beside the name (the green paths drop it: settle_site,
# mark_pin_healthy's fallback, --recover's healthy-marker branch). Back first, and nginx
# recreated on it — a restart since (a reboot) may run it on the new site under the old
# engine — and only then dropped. Status 1: it could not; $SITE_PREV stays, and the host
# updater's next pass retries (reconcile_site → --recover).
restore_interrupted_site() {
	sweep_site_leftovers
	[ -f "$SITE_PREV" ] || return 0
	say "an earlier update replaced $SITE_CONF and was cut short before it re-pinned — putting the previous site back"
	restore_site || {
		say "could not copy $SITE_PREV back to $SITE_CONF"
		return 1
	}
	# --recover ends on FROM's engine: nginx starts on FROM's copy script (RDA-878). An
	# update that goes on needs the release's; it puts FROM's back if it fails (settle_nginx).
	if [ "$RECOVER" = 'true' ]; then
		rules_script_of_from
		[ -z "$RULES_NOTE" ] || say "${RULES_NOTE#. }"
	else
		NGINX_TOUCHED='true'
	fi
	dc up -d --no-build --no-deps --force-recreate nginx || {
		say "nginx could not be recreated with the previous $SITE_CONF"
		return 1
	}
	drop_site_prev
}

# settle_site STATUS — green keeps the new site (its previous copy dropped, durably).
# Any other outcome of a run that replaced the site puts the previous one back and
# drops the copy; if it cannot, the copy stays for --recover. Never another run's copy
# (SITE_REPLACED false: an interrupted run's, kept for its own retry), never a failed
# rollback's (its marker stays — --recover's rollback does it).
settle_site() {
	[ "$SITE_OWNED" = 'true' ] && [ -f "$SITE_PREV" ] || return 0
	if [ "$1" = 'green' ]; then
		drop_site_prev
		return 0
	fi
	[ "$SITE_REPLACED" = 'true' ] || return 0
	pin_marker_stays "$1" && return 0
	if restore_site; then
		drop_site_prev
		return 0
	fi
	say "could not copy $SITE_PREV back to $SITE_CONF — kept: the host updater's next pass puts it back (--recover), or copy it there by hand and recreate the nginx service"
}

# The site includes root's copies of the media rules, which HOST files make: the stack
# file's nginx command and the copy script (G2 #2-4). Both must fit the new image, or
# nginx would come up without the copies, or refuse the new engine's rules. Asked before
# anything is replaced.
media_rules_how() {
	printf 'bring this checkout to the release (git fetch --tags && git checkout -- %s && git checkout v%s) and run the update again — nothing re-pinned, the running stack unchanged' "$RULES_SCRIPT" "$TARGET"
}

# nginx_copies_media_rules — the stack's nginx service makes the copies at its start.
nginx_copies_media_rules() {
	local resolved=''
	resolved="$(dc config 2>/dev/null)" || return 1
	grep -q -- '--container ' <<<"$resolved"
}

# rules_script_known REF — status 0: the copy script on stdin knows the media rules of that
# image (asked inside it; an image from before the question answers no).
rules_script_known() {
	docker run --rm -i --network none --entrypoint bun "$1" run scripts/ops/media_rules_script_check.ts
}

# --- the copy script nginx runs (RDA-877 / RDA-878) ------------------------------------
# The nginx service mounts the script as ONE FILE: the container keeps the file as it was
# at its start, whatever the checkout holds since. And a script knows one release's rules:
# whichever engine ends this run, nginx must hold the script of THAT release, or it refuses
# the engine's rules (published media hidden from visitors, a new mode never served).
RULES_SCRIPT='deploy/dedalo-media-rules.sh'
# NGINX_TOUCHED: this run recreated nginx (7b, 7c's leftover site, step 10) — on the checkout's
# script then.
NGINX_TOUCHED='false'
# RULES_NOTE: what the outcome of a rollback says about the script ('' = nothing owed).
RULES_NOTE=''

# nginx_rules_script — the script the running nginx container holds, on stdout.
nginx_rules_script() { dc exec -T nginx cat /usr/local/bin/dedalo-media-rules.sh </dev/null; }

# nginx_script_stale — a running nginx that makes the copies holds another script than the
# checkout's (or none: a container of an earlier stack file).
nginx_script_stale() {
	[ -n "$(running_container nginx)" ] || return 1
	nginx_copies_media_rules || return 1
	! nginx_rules_script 2>/dev/null | cmp -s - "$RULES_SCRIPT"
}

# site_includes_copies — the site nginx serves includes the script's copies (the one of a
# release before them includes the engine's own files: nothing to know there).
site_includes_copies() {
	local conf=''
	conf="$(dedalo_env_get "$ENV_FILE" DEDALO_NGINX_CONF)"
	grep -q '/etc/nginx/dedalo/docker/' "deploy/${conf:-nginx.docker.conf}" 2>/dev/null
}

# put_rules_script_back — the script on stdin takes the copy script's name (whole,
# executable) when it knows FROM's rules. Status 1: it does not, or could not be written.
put_rules_script_back() {
	local tmp='' status=1
	tmp="$(mktemp "${SITE_TMP_PREFIX}XXXXXX")" || return 1
	if cat >"$tmp" && grep -q -- '--container' "$tmp" &&
		rules_script_known "$IMAGE:$FROM" <"$tmp" 2>/dev/null &&
		chmod 755 "$tmp" && copy_into_place "$tmp" "$RULES_SCRIPT"; then
		status=0
	fi
	rm -f "$tmp"
	return "$status"
}

# rules_script_of_from — the checkout's copy script fits FROM's engine again. In build mode
# the checkout is back already; in pull mode the operator moved it to the release, so the
# script comes from the nginx that still holds it, else from FROM's tag.
rules_script_of_from() {
	nginx_copies_media_rules && site_includes_copies || return 0
	if rules_script_known "$IMAGE:$FROM" <"$RULES_SCRIPT" 2>/dev/null; then return 0; fi
	if nginx_rules_script 2>/dev/null | put_rules_script_back ||
		git show "v$FROM:$RULES_SCRIPT" 2>/dev/null | put_rules_script_back; then
		RULES_NOTE=". $RULES_SCRIPT is the one of $FROM again, so that nginx serves its media rules; the rest of this checkout is not. Before the next update: git checkout -- $RULES_SCRIPT"
		return 0
	fi
	RULES_NOTE=". BUT $RULES_SCRIPT of this checkout does not know the media rules of $FROM: from the next start of nginx on, published media is hidden from visitors. Bring the checkout back to that release (git checkout v$FROM), then recreate the nginx service"
}

# nginx_on_previous [force] — nginx recreated when it must be: forced (the previous site
# is back), recreated by this run, or holding another script than the checkout's.
nginx_on_previous() {
	if [ "${1-}" != 'force' ] && [ "$NGINX_TOUCHED" != 'true' ] && ! nginx_script_stale; then return 0; fi
	dc up -d --no-build --no-deps --force-recreate nginx || return 1
	NGINX_TOUCHED='false'
}

# settle_nginx STATUS — a run that FAILED before the re-pin after 7b recreated nginx: the
# engine that runs is still FROM's, and so must the script be.
settle_nginx() {
	[ "$1" = 'failed' ] && [ "$NGINX_TOUCHED" = 'true' ] || return 0
	rules_script_of_from
	[ -z "$RULES_NOTE" ] || say "${RULES_NOTE#. }"
	nginx_on_previous || say 'nginx could not be recreated after the failed update: recreate the nginx service by hand'
}

# check_media_rules_command — the generated site includes the copies: nginx must make them.
check_media_rules_command() {
	nginx_copies_media_rules ||
		finish failed site_render_failed "the stack's nginx service does not keep the media rules' copies this release's site includes: $(media_rules_how). If compose.override.yaml gives nginx a \`command:\` (a Let's Encrypt stack of an earlier release), delete that \`command:\` from it first: the stack file's own does its work now"
}

# check_media_rules_script — WHATEVER site the stack serves (RDA-066: the reference one, or
# a hand-written one this update keeps): an nginx that makes the copies makes them with the
# checkout's script, and one of another release refuses the new engine's rules — from the
# next start of nginx on, published media would be hidden from visitors.
check_media_rules_script() {
	nginx_copies_media_rules || return 0
	rules_script_known "$(new_image_ref)" <"$RULES_SCRIPT" ||
		finish failed site_render_failed "$RULES_SCRIPT is not the one that knows the media rules of $IMAGE:$TARGET: $(media_rules_how)"
}

# site_accepted — `nginx -t` over the new site with the copies it includes: this
# release's closed gate, rendered into a throw-away volume over the service's own (the
# running nginx's copies are not touched).
site_accepted() {
	dc run --rm --no-deps -v /etc/nginx/dedalo/docker --entrypoint sh nginx \
		-c '/usr/local/bin/dedalo-media-rules.sh --source /srv/dedalo/media --dest /etc/nginx/dedalo/docker --media-dir media --closed && nginx -t'
}

# refresh_stack_site — step 7c (the header).
refresh_stack_site() {
	local stamp='' next="$SITE_CONF.next"
	if [ "$(dedalo_env_get "$ENV_FILE" DEDALO_NGINX_CONF)" != "${SITE_CONF#deploy/}" ]; then
		check_media_rules_script
		return 0
	fi
	SITE_OWNED='true'
	restore_interrupted_site ||
		finish failed site_render_failed "the previous site an interrupted update left ($(pwd)/$SITE_PREV) could not be put back and served — it is kept for the next pass (--recover); nothing re-pinned"
	check_media_rules_script
	stamp="$(head -n 1 "$SITE_CONF" 2>/dev/null || true)"
	if ! [[ "$stamp" =~ $SITE_STAMP_RE ]]; then
		say "kept $SITE_CONF: it does not start with the installer's stamp, so this update does not replace it. To render this release's site by hand: $(site_hand_command)"
		return 0
	fi
	if ! { [ -f "$SITE_RECORD/install.plan.json" ] && [ -f "$SITE_RECORD/install.state.json" ]; }; then
		finish failed site_render_failed "$SITE_CONF is the installer's, but its install record ($(pwd)/$SITE_RECORD) is gone — nothing re-pinned, the running stack unchanged"
	fi
	check_media_rules_command
	render_site >"$next" || {
		rm -f "$next"
		finish failed site_render_failed "$IMAGE:$TARGET could not render the stack's nginx site from the install record — nothing re-pinned, the running stack unchanged"
	}
	if [ "$(head -n 1 "$next")" != "$stamp" ]; then
		rm -f "$next"
		say "kept $SITE_CONF: its stamp is not the one of this checkout's install record. To render this release's site by hand: $(site_hand_command)"
		return 0
	fi
	if cmp -s "$next" "$SITE_CONF"; then
		rm -f "$next"
		say "$SITE_CONF: unchanged in $TARGET"
		return 0
	fi
	# --site is the operator asking for the render: the edited file goes to $SITE_KEPT
	if [ "$SITE_ONLY" != 'true' ] && [ "$(site_origin "$SITE_CONF")" = 'edited' ]; then
		rm -f "$next"
		say "kept $SITE_CONF: it was edited after it was rendered, so this update does not replace it. To have this release's site instead (yours is kept as $SITE_KEPT): ./deploy/dedalo-image-update.sh --site"
		return 0
	fi
	# The previous site COPIED aside under its own name (copy_into_place: whole or absent),
	# then the new one renamed over the name: the path always holds a whole file (review
	# 2 #11/#12). The running nginx keeps the inode it opened (a bind mount follows it)
	# until it is recreated. A copy that fails touched nothing: no restore (review 3 #1).
	copy_into_place "$SITE_CONF" "$SITE_PREV" || {
		rm -f "$next"
		finish failed site_render_failed "could not keep a copy of $SITE_CONF before replacing it — nothing replaced, nothing re-pinned"
	}
	# from here any outcome but green puts the copy back (settle_site)
	SITE_REPLACED='true'
	{ sync_site_paths "$next" && mv -f "$next" "$SITE_CONF" && sync_site_paths "$SITE_CONF"; } || {
		rm -f "$next"
		finish failed site_render_failed "could not put the new $SITE_CONF in place — the previous site is back, nothing re-pinned"
	}
	site_accepted ||
		finish failed site_render_failed "the site $IMAGE:$TARGET renders fails nginx -t — the previous site is back, nothing re-pinned"
	say "rendered $SITE_CONF from $IMAGE:$TARGET (nginx -t passed); nginx is recreated with it once the engine is healthy"
}

# serve_site — step 10's last part: nginx recreated with the new site, or because it holds
# the copy script of the previous release (RDA-877) (status 1: red). A Let's Encrypt stack's nginx also follows its override (reconcile_renewal's reason):
# recreated only when its definition changed.
serve_site() {
	local how=(--force-recreate)
	if [ "$SITE_REPLACED" != 'true' ] && ! nginx_script_stale; then
		renewal_override || return 0
		how=()
	fi
	note_container nginx
	NGINX_TOUCHED='true'
	dc up -d --no-build --no-deps ${how[@]+"${how[@]}"} nginx && nginx_stays_up && return 0
	HEALTH_DETAIL='site_render_failed'
	say "nginx could not be recreated with $SITE_CONF, or did not stay up on it: the log of the nginx container says why"
	return 1
}

# nginx_stays_up — `up -d` answers once the container is CREATED: nginx is up when it is
# still running, never restarted since, over NGINX_LOOKS looks two seconds apart.
NGINX_LOOKS=5
nginx_stays_up() {
	local i=0 container='' seen=''
	while [ "$i" -lt "$NGINX_LOOKS" ]; do
		sleep 2
		container="$(running_container nginx)"
		[ -n "$container" ] || return 1
		seen="$(docker inspect --format '{{.State.Status}} {{.RestartCount}}' "$container" 2>/dev/null || true)"
		[[ "$seen" =~ ^running\ [0-9]+$ ]] || return 1
		if restarted_since "$container" "${seen#* }"; then return 1; fi
		i=$((i + 1))
	done
}

# RestartCount counts a container's whole life, and an `up -d` KEEPS a container whose
# definition did not change: one crash weeks ago is no verdict on this update (RDA-595).
# note_container SERVICE — before an `up`: the container it has now and its count.
KEPT_ID='' KEPT_RESTARTS=0
note_container() {
	KEPT_ID="$(running_container "$1")"
	KEPT_RESTARTS=0
	[ -n "$KEPT_ID" ] || return 0
	KEPT_RESTARTS="$(docker inspect --format '{{json .RestartCount}}' "$KEPT_ID" 2>/dev/null || true)"
	[[ "$KEPT_RESTARTS" =~ ^[0-9]+$ ]] || KEPT_RESTARTS=0
}

# restarted_since CONTAINER COUNT — did it restart since note_container? A container
# created after it starts at 0, and so does a kept one that was started again.
restarted_since() {
	if [ "$1" != "$KEPT_ID" ]; then
		KEPT_ID="$1"
		KEPT_RESTARTS=0
	fi
	if [ "$2" -lt "$KEPT_RESTARTS" ]; then KEPT_RESTARTS="$2"; fi
	[ "$2" -gt "$KEPT_RESTARTS" ]
}

# --- 10. health -----------------------------------------------------------------

HEALTH_DETAIL=''

# health_wait — green on the first `healthy`. `unhealthy` is NOT final: Docker
# reports it after start_period + retries x interval (~2 min in both stacks) while
# boot migrations still run, and flips back on the first green probe, so only the
# deadline or a RESTART of the engine process since the `up` (it exited — a
# crash, never a slow boot) is red. At the deadline the detail is the last state
# seen: `unhealthy` (it answered red) or `health_timeout` (it never answered).
health_wait() {
	local attempts=$(((HEALTH_TIMEOUT + 4) / 5)) i=0 seen='' state=''
	while [ "$i" -lt "$attempts" ]; do
		seen="$(health_state)"
		state="${seen#* }"
		[ "$state" = 'healthy' ] && return 0
		if [[ "$seen" =~ ^[1-9][0-9]*\  ]] && restarted_since "$(running_container dedalo)" "${seen%% *}"; then
			say "the engine process restarted (${seen%% *} time(s)) before it came up healthy"
			HEALTH_DETAIL='unhealthy'
			return 1
		fi
		sleep 5
		i=$((i + 1))
	done
	HEALTH_DETAIL='health_timeout'
	if [ "$state" = 'unhealthy' ]; then HEALTH_DETAIL='unhealthy'; fi
	return 1
}

# health_state — "<restart count> <health status>" of the engine container, or
# empty while there is none.
health_state() {
	local container=''
	container="$(running_container dedalo)"
	[ -n "$container" ] || return 0
	docker inspect --format '{{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || true
}

# --- 11b. the ancillary phase, in the new container (RDA-261) ------------------------

# The engine's own program (the phase an update run ends with), and its exit code for "the
# engine's update lock stayed held": nothing was run.
ANCILLARY_PROGRAM='scripts/ops/ancillary_phase.ts'
ANCILLARY_BUSY=4

# ancillary_command — what an operator types to run the phase again.
ancillary_command() {
	printf './deploy/dedalo-image-update.sh --ancillary'
	[ "$ENV_FILE" = "$(pwd)/.dedalo.env" ] || printf ' --env-file %s' "$ENV_FILE"
}

# engine_healthy — the engine container is healthy within the health timeout. Not
# health_wait: a pin already confirmed has nothing to roll back, so a restart of the
# container (this phase's own, or a reboot's) is no verdict.
engine_healthy() {
	local attempts=$(((HEALTH_TIMEOUT + 4) / 5)) i=0
	while [ "$i" -lt "$attempts" ]; do
		case "$(health_state)" in *' healthy') return 0 ;; esac
		sleep 5
		i=$((i + 1))
	done
	return 1
}

# restart_engine — the running engine keeps the tools registry in memory and the phase
# wrote it from another process: without this, users keep the previous release's tools.
restart_engine() {
	say 'restarting the engine, which keeps the tools registry in memory…'
	dc restart dedalo && engine_healthy
}

# run_ancillary — the phase, then the restart. Status 1: said, and something is owed.
run_ancillary() {
	local code=0
	if ! engine_healthy; then
		say 'the ancillary phase was not run: the engine is not healthy'
		return 1
	fi
	if ! dc exec -T dedalo test -f "$ANCILLARY_PROGRAM"; then
		say "the ancillary phase was not run: $IMAGE:$TARGET has no $ANCILLARY_PROGRAM (a release before it) — register its tools in Maintenance > Register tools"
		return 1
	fi
	say 'bringing the tools registry, the search stores and the media rules to this release (a large database may take a while; let it finish)…'
	dc exec -T dedalo bun "$ANCILLARY_PROGRAM" --wait "$HEALTH_TIMEOUT" >&2 || code=$?
	if [ "$code" = "$ANCILLARY_BUSY" ]; then return 1; fi
	# after a failure too: the reconcilers before the one that failed have written
	if ! restart_engine; then
		say 'the engine did not come back healthy after its restart — see the log of the dedalo container'
		return 1
	fi
	[ "$code" = 0 ]
}

# finish_green MESSAGE — a confirmed update ends here: the phase, then the outcome. Its
# failure never rolls back a healthy update.
finish_green() {
	if run_ancillary; then finish green healthy "$1"; fi
	finish green ancillary_failed "$1 — but its tools registry, search stores and media rules were NOT all brought up to date: run it again with $(ancillary_command)"
}

# ancillary_by_hand — `--ancillary`: the phase alone, on the installed version. Not
# finish(): there is no update to settle here, and no outcome.
ancillary_by_hand() {
	TARGET="$FROM"
	if run_ancillary; then
		say "the ancillary phase of $IMAGE:$TARGET is done"
		exit 0
	fi
	say "the ancillary phase of $IMAGE:$TARGET is NOT done — once the cause above is fixed, run it again with $(ancillary_command)"
	exit 3
}

# site_by_hand — `--site`: step 7c alone, on the installed version. The engine first (its
# DEDALO_PROXY_BODY_LIMITS is the stack file's), then nginx; a failure puts the previous
# site back and serves it (finish: settle_site, settle_nginx).
site_by_hand() {
	TARGET="$FROM"
	local served=''
	served="$(dedalo_env_get "$ENV_FILE" DEDALO_NGINX_CONF)"
	if [ "$served" != "${SITE_CONF#deploy/}" ]; then
		say "nothing to render: this stack serves deploy/${served:-nginx.docker.conf}, not $SITE_CONF — change that file itself"
		exit 1
	fi
	refresh_stack_site
	if [ "$SITE_REPLACED" != 'true' ]; then
		say "$SITE_CONF was not replaced (above: why)"
		exit 0
	fi
	if ! dc up -d --no-build --pull never dedalo || ! engine_healthy || ! serve_site; then
		finish failed site_render_failed "the site rendered again could not be served — the previous one is back"
	fi
	settle_site green
	say "nginx serves $SITE_CONF, rendered again from the install record and $ENV_FILE"
	exit 0
}

# --- 11. green, or back ---------------------------------------------------------

prune_rollback_tags() {
	local tag=''
	for tag in $(docker image ls --format '{{.Tag}}' "$IMAGE" 2>/dev/null || true); do
		case "$tag" in
			"rollback-$STAMP") : ;;
			rollback-*) docker rmi "$IMAGE:$tag" >/dev/null 2>&1 || true ;;
		esac
	done
}

roll_back() {
	local failure="$1"
	ROLLING_BACK='true'
	say "the new version did not come up healthy ($failure) — ROLLING BACK to $FROM"
	docker tag "$ROLLBACK_REF" "$IMAGE:$FROM" || finish rollback_failed "$failure" "could not re-tag $ROLLBACK_REF"
	dedalo_env_set "$ENV_FILE" DEDALO_VERSION "$FROM" || finish rollback_failed "$failure" "could not re-pin DEDALO_VERSION=$FROM"
	PIN_RESTORED='true'
	# build mode: the operator's checkout, BEFORE the old engine comes up under it
	put_checkout_back || true
	# the previous site, BEFORE nginx is recreated with it (RCZ-030)
	local site_back='false'
	if [ -f "$SITE_PREV" ] && [ "$SITE_OWNED" = 'true' ]; then
		restore_site || finish rollback_failed "$failure" "could not copy $SITE_PREV back to $SITE_CONF"
		# the previous bytes are back: from here the copy is a retry handle until nginx
		# serves them — settle_site never drops it (review 4 #0); a run that ends before
		# the recreate leaves it to reconcile_site (--recover) on the next pass
		site_back='true' SITE_REPLACED='false'
	fi
	note_container dedalo
	if dc up -d --no-build --pull never dedalo backup && health_wait; then
		# the copy script of FROM first: nginx starts on it (RDA-878)
		rules_script_of_from
		if [ "$site_back" = 'true' ]; then
			nginx_on_previous force ||
				finish rollback_failed "$failure" "back on $FROM, healthy, but nginx could not be recreated with the previous site — its copy ($(pwd)/$SITE_PREV) is kept: the host updater's next pass recreates nginx on it (--recover), or recreate the nginx service by hand"
			# served: the copy goes (kept until here — --recover's rollback redoes it)
			drop_site_prev
		fi
		nginx_on_previous ||
			finish rollback_failed "$failure" "back on $FROM, healthy, but nginx could not be recreated — recreate the nginx service by hand$RULES_NOTE"
		finish rolled_back "$failure" "back on $FROM, healthy — the update FAILED; the database backup is ${BACKUP_PATH:-not taken}$RULES_NOTE"
	fi
	finish rollback_failed "$failure" "the rollback to $FROM is NOT healthy either — manual intervention required (backup: ${BACKUP_PATH:-not taken})"
}

# --- main -----------------------------------------------------------------------

main() {
	local lock=0
	parse_args "$@"
	cd "$(dirname "$0")/.."
	# shellcheck source=deploy/dedalo-image-lib.sh
	. deploy/dedalo-image-lib.sh
	dedalo_registries_load deploy/image_registries.sh || say 'deploy/image_registries.sh is missing — no official signing identity loaded'
	dedalo_env_isolate
	STARTED_AT="$(now_iso)"
	read_env
	# A dry run takes no lock: it changes nothing a running update could be holding.
	if [ "$CHECK_ONLY" != 'true' ]; then
		dedalo_lock_acquire "$(pwd)" dedalo-image-update || lock=$?
		if [ "$lock" = 2 ]; then finish refused locked "$(dedalo_lock_dead_note "$(pwd)/.dedalo-image-update.lock")"; fi
		[ "$lock" = 0 ] ||
			finish refused locked "another image update is running (lock: $(pwd)/.dedalo-image-update.lock; a lock whose run is dead is taken over by itself — one that stays with no run behind it is removed by hand)"
		trap 'dedalo_lock_release "$(pwd)" dedalo-image-update' EXIT
	fi
	check_env
	if [ "$RECOVER" = 'true' ]; then recover; fi
	refuse_if_interrupted
	if [ "$ANCILLARY_ONLY" = 'true' ]; then ancillary_by_hand; fi
	if [ "$SITE_ONLY" = 'true' ]; then site_by_hand; fi
	restore_interrupted_checkout
	refresh_install_override
	check_version
	check_with_engine
	check_service_pins
	migrate_certs
	check_backup_service
	if [ "$CHECK_ONLY" = 'true' ]; then
		check_image
		say_service_pins 'check: would also reconcile'
		printf 'check: would update %s -> %s\n' "$FROM" "$TARGET"
		exit 0
	fi
	# armed from the backup on: before the pin marker a signal is `failed /
	# interrupted` (the checkout put back), after it the rollback (RCY-195)
	trap_interrupts
	take_backup
	anchor_rollback
	if [ "$MODE" = 'pull' ]; then pull_image; else build_image; fi
	reconcile_service_pins
	reconcile_renewal
	refresh_stack_site
	if [ "$MODE" = 'pull' ] && [ -n "$DIGEST" ]; then
		docker tag "$IMAGE@$DIGEST" "$IMAGE:$TARGET" ||
			finish failed verify_failed "could not pin local tag $IMAGE:$TARGET to verified digest $DIGEST"
	fi
	write_pin_marker || finish failed pull_failed "could not write the pin marker $(pwd)/$PIN_MARKER — nothing re-pinned"
	PIN_MOVED='true'
	dedalo_env_set "$ENV_FILE" DEDALO_VERSION "$TARGET" || finish failed pull_failed "could not re-pin DEDALO_VERSION in $ENV_FILE"
	say "pinned DEDALO_VERSION=$TARGET; recreating dedalo and backup…"
	note_container dedalo
	if dc up -d --pull never dedalo backup && health_wait && serve_site; then
		# confirmed: from here a signal can only cut the cleanup short
		trap '' TERM INT HUP
		mark_pin_healthy
		prune_rollback_tags
		finish_green "healthy at $IMAGE:$TARGET (previous image kept as $ROLLBACK_REF)"
	fi
	roll_back "${HEALTH_DETAIL:-unhealthy}"
}

# One parsed unit, read whole before it runs (build mode checks out another version of this
# file); main never returns, and the exit stops bash reading whatever the file holds later.
# shellcheck disable=SC2317 # the exit is the guard for a main that returned anyway
{ main "$@"; exit; }

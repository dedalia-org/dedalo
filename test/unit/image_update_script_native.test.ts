/**
 * deploy/dedalo-image-update.sh, EXECUTED — the code update of a Docker
 * installation (installer unification D2, design 3.9 + the outcome object 5.4).
 *
 * The script replaces the image the stack runs: a verified database backup,
 * the running image anchored as a rollback tag, the new image pulled (signature
 * checked when the install asks for it) or built from the release checkout,
 * DEDALO_VERSION re-pinned, the engine recreated, the healthcheck awaited — and,
 * on red, the old image re-tagged, re-pinned and brought back. Its source of
 * truth is `.dedalo.env`; the caller chooses only a version.
 *
 * HOW. Each case builds a scratch STACK DIRECTORY — the real deploy/ scripts
 * (updater, host library, generated registry list, build override), a stack
 * file, a `.dedalo.env`, a version.ts — and runs the real script through the
 * shell drill harness (test/helpers/shell_drill.ts) with stub `docker`, `git`,
 * `cosign` and `sleep` first on PATH, and the REAL mv / cp observed and failed by
 * its injection primitives (a rename that fails, a kill after one, a half copy).
 * The stubs record every
 * argv and simulate the states (engine running, backup service, health per
 * recreation, pull/build/verify failures, the engine's check-target verdict).
 * The assertions read the OUTCOMES: the env file afterwards (byte for byte),
 * the outcome JSON (validated against the 5.4 contract), the ORDER of effects,
 * and what was never touched (postgres, nginx).
 *
 * The engine CLI (`scripts/ops/image_update_channel.ts check-target`) is stubbed
 * to its contract (exit 0 ok, 3 refused + a reason id on stdout, anything else
 * unavailable) where a case sets the verdict; a case that names an `engine` is
 * answered by a REAL engine instead, so the prerelease cases meet the engine a
 * stack really runs (an always-ok stub once hid that every engine refused a
 * prerelease tag as `malformed_version`):
 *  - `engine: '<identity>'` — the CURRENT engine: this checkout's CLI run from an
 *    engine tree that calls itself that identity (test/helpers/engine_cli_tree.ts —
 *    the identity walk starts from what the image calls itself);
 *  - `engine: 'old'` — an engine that PREDATES the identity walk (7.0.0-beta.6
 *    and older, the old image a stack is often updated FROM): its exact
 *    check-target contract — the X.Y.Z(-dev) grammar, `malformed_version` for
 *    anything else, the triple walk from its X.Y.Z — over the unchanged data
 *    walk it ran (version_walk.ts assertLinearUpgrade). The host's data-walk
 *    re-ask exists for this engine.
 * A prerelease ask with no engine named is a loud stub failure, never an "ok".
 * Those cases name their versions from DEDALO_DATA_VERSION (T).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STACK_RUN_DIR } from '../../src/core/install/host/layout.ts';
import { BUILD_CONTEXT } from '../../src/core/install/host/stack/image.ts';
import { dataFormatMajorOf } from '../../src/core/install/host/stack/images.ts';
import { GENERATED_CONF } from '../../src/core/install/host/stack/layout.ts';
import { PLAN_FILE, STATE_FILE } from '../../src/core/install/run_files_core.ts';
import { BUILD_INFO_PATH, readReleaseIdentityOf } from '../../src/core/update/build_stamp.ts';
import { loadImageRegistries } from '../../src/core/update/image_registries.ts';
import {
	OUTCOME_DETAILS,
	OUTCOME_STATUSES,
	validOutcome,
} from '../../src/core/update/image_update_channel.ts';
import { DEDALO_DATA_VERSION } from '../../src/core/update/version.ts';
import { engineCliAt } from '../helpers/engine_cli_tree.ts';
import { FORMER_LE_OVERRIDES } from '../helpers/letsencrypt_override_history.ts';
import { escapeRegExp } from '../helpers/regex_escape.ts';
import { scratchRunEntries } from '../helpers/scratch_run_entries.ts';
import {
	enospc,
	expectOldOrNewSet,
	failNth,
	type Injection,
	killAfter,
	ShellDrill,
	signalAfter,
	snapshotSet,
} from '../helpers/shell_drill.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
// realpath: the script resolves its env file against the PHYSICAL cwd (/private/var on macOS).
const SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo-image-update-')));
let scratchCount = 0;

/**
 * THE engine recreation, in every spelling the script gives it (forward and roll back). One
 * matcher for "it happened" and "it did not": a negative with its own spelling goes dead the day
 * the argv gains an option (RDA-1550), this one takes the success cases down with it.
 */
const ENGINE_UP = / up -d (?:\S+ )*dedalo(?: backup)?$/;

/**
 * The engine that PREDATES the identity walk, as its check-target contract
 * (the header): written once, run by the pinned bun like the real CLI.
 */
const OLD_ENGINE_CLI = join(SCRATCH, 'old_engine_check_target.ts');
writeFileSync(
	OLD_ENGINE_CLI,
	`import { compareVersionArrays, DEDALO_DATA_VERSION } from ${JSON.stringify(join(REPO_ROOT, 'src', 'core', 'update', 'version.ts'))};
import { assertLinearUpgrade } from ${JSON.stringify(join(REPO_ROOT, 'src', 'core', 'update', 'version_walk.ts'))};
const match = /^(\\d{1,6})\\.(\\d{1,6})\\.(\\d{1,6})(-dev)?$/.exec(process.argv[3] ?? '');
if (process.argv[2] !== 'check-target' || match === null) {
	console.log('malformed_version');
	process.exit(3);
}
const triple = [Number(match[1]), Number(match[2]), Number(match[3])];
if (assertLinearUpgrade(DEDALO_DATA_VERSION, triple, match[4] ? 'dev' : 'master') === null) process.exit(0);
console.log(compareVersionArrays(triple, DEDALO_DATA_VERSION) === 1 ? 'version_skip' : 'downgrade_or_same_version');
process.exit(3);
`,
);

/** One engine tree per identity, shared by the cases (a copy of the engine sources each). */
const ENGINE_TREES = new Map<string, string>();
function engineCliOf(engine: string): string {
	if (engine === 'old') return OLD_ENGINE_CLI;
	let cli = ENGINE_TREES.get(engine);
	if (cli === undefined) {
		cli = engineCliAt(join(SCRATCH, `engine-${ENGINE_TREES.size}`), engine);
		ENGINE_TREES.set(engine, cli);
	}
	return cli;
}

afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/**
 * The RUNNING engine's /health, as check-target asks it: since RCY-075 the CLI,
 * after a legal walk, refuses unless the engine it serves reports
 * `data_version.state: ok` over SERVER_UNIX_SOCKET (fail closed: nothing
 * answering is `data_version_unknown`). A separate process — runUpdate and the
 * direct asks are spawnSync, an in-process server would never answer. Short
 * socket dir: macOS caps a unix socket path at 104 bytes.
 */
const HEALTH_DIRS: string[] = [];
const HEALTH_STUBS: { kill: () => void }[] = [];
async function healthEngine(state: string): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), 'dd_h_'));
	HEALTH_DIRS.push(dir);
	const socket = join(dir, 'engine.sock');
	const script = join(dir, 'stub.ts');
	const body = JSON.stringify({ status: 'ok', data_version: { state } });
	writeFileSync(
		script,
		`Bun.serve({ unix: ${JSON.stringify(socket)}, fetch: () => new Response(${JSON.stringify(body)}, { headers: { 'content-type': 'application/json' } }) });`,
	);
	HEALTH_STUBS.push(Bun.spawn([process.execPath, script], { stdout: 'ignore', stderr: 'ignore' }));
	for (let tries = 0; tries < 200 && !existsSync(socket); tries++) await Bun.sleep(25);
	if (!existsSync(socket)) throw new Error('the /health stub never bound its socket');
	return socket;
}
afterAll(() => {
	for (const stub of HEALTH_STUBS) stub.kill();
	for (const dir of HEALTH_DIRS) rmSync(dir, { recursive: true, force: true });
});

/** The engine every case asks: a database at the code's data version. Every
 * engine tree reads `<SCRATCH>/private/.env` (its `../private`), which names it —
 * runUpdate's minimal environment carries no SERVER_UNIX_SOCKET of its own. */
const OK_HEALTH = await healthEngine('ok');
mkdirSync(join(SCRATCH, 'private'), { recursive: true });
writeFileSync(join(SCRATCH, 'private', '.env'), `SERVER_UNIX_SOCKET=${OK_HEALTH}\n`);

const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const REPO_DIGEST = `sha256:${'b'.repeat(64)}`;
const BACKUP = '/backups/db/pre-image-update_2026-10-09.dump';
const REQUEST_ID = '0b9d3c8e-7f6a-4d2b-9c1e-5a4b3c2d1e0f';

// ---------------------------------------------------------------------------
// The stubs.
// ---------------------------------------------------------------------------

/**
 * docker. Compose argv is `compose -f … [-f …] --env-file F <sub> …`; every call
 * is logged with the env file's DEDALO_VERSION AT THAT MOMENT, so the order of
 * re-pin and recreation is a fact the log holds.
 */
const DOCKER_STUB = `#!/bin/bash
S="$STUB_STATE"
log() { printf '%s\\n' "$*" >> "$S/calls.log"; }
last_arg() { local a=''; for a in "$@"; do :; done; printf '%s' "$a"; }
if [ "$1" = compose ]; then
	shift
	envf='' files=''
	while [ $# -gt 0 ]; do
		case "$1" in
			-f) files="$files $2"; shift 2 ;;
			--env-file) envf="$2"; shift 2 ;;
			*) break ;;
		esac
	done
	pinned="$(grep '^DEDALO_VERSION=' "$envf" | tail -n 1)"
	log "compose[$files ][env=$envf][$pinned] $*"
	sub="$1"; shift
	case "$sub" in
		ps)
			svc="$(last_arg "$@")"
			# a recreated nginx is another container
			if [ -e "$S/running_$svc" ]; then echo "cid-$svc$(cat "$S/recreated_$svc" 2>/dev/null)"; fi
			;;
		exec)
			[ "$1" = -T ] && shift
			svc="$1"
			# the ancillary phase in the new container (RDA-261): no_ancillary_program = a
			# release without it; signal_on_ancillary = sent ONCE to the update script while the
			# phase runs; ancillary_code = its exit code
			case "$*" in
				"nginx cat /usr/local/bin/dedalo-media-rules.sh")
					# the file its mount pinned at its start: nginx_script, else the checkout's
					cat "$S/nginx_script" 2>/dev/null || cat deploy/dedalo-media-rules.sh; exit ;;
				"dedalo test -f scripts/ops/ancillary_phase.ts") [ ! -e "$S/no_ancillary_program" ]; exit ;;
				"dedalo bun scripts/ops/ancillary_phase.ts"*)
					if [ -e "$S/signal_on_ancillary" ]; then
						sig="$(cat "$S/signal_on_ancillary")"; rm -f "$S/signal_on_ancillary"
						kill -"$sig" "$(cat .dedalo-image-update.lock/pid)"
					fi
					echo '{"reconcilers":{}}'
					exit "$(cat "$S/ancillary_code" 2>/dev/null || echo 0)" ;;
			esac
			if [ "$svc" = dedalo ]; then
				# check_code set: the contract stub. An engine named (engine_cli): that
				# REAL engine answers — its grammar and walk are what a stack meets. A
				# prerelease ask with none named is a stub failure. Otherwise: ok.
				tag="$(last_arg "$@")"
				if [ -e "$S/check_code" ]; then
					cat "$S/check_out" 2>/dev/null || true
					exit "$(cat "$S/check_code")"
				fi
				[ -e "$S/engine_cli" ] && exec "$ENGINE_BUN" "$(cat "$S/engine_cli")" check-target "$tag"
				case "$tag" in
					*-alpha.* | *-beta.* | *-rc.*) echo 'stub_names_no_engine'; exit 9 ;;
				esac
				exit 0
			fi
			[ -e "$S/backup_fail" ] && { echo 'dedalo-db-backup: pg_dump failed' >&2; exit 1; }
			echo "dedalo-db-backup: dumping 'dedalo' -> ${BACKUP}"
			echo "dedalo-db-backup: verified ${BACKUP} (4242 bytes)"
			;;
		up)
			# a SERVICE recreation (C25: up -d --no-build --no-deps SVC) is not an
			# engine recreation: it does not move the health probe index
			# nginx recreated with a new site (RCZ-030): nginx_up_fail fails it ONCE,
			# nginx_up_fail_always every time (review 4 #0: the rollback's recreate too)
			case " $* " in *" --force-recreate nginx "*) : > "$S/running_nginx"; echo -new > "$S/recreated_nginx"; cp deploy/dedalo-media-rules.sh "$S/nginx_script"; [ -e "$S/nginx_up_fail_always" ] && exit 1; [ -e "$S/nginx_up_fail" ] && { rm -f "$S/nginx_up_fail"; exit 1; }; exit 0 ;; esac
			case " $* " in *" --no-deps "*) [ -e "$S/service_up_fail" ] && exit 1
				# a moved nginx pin recreates it too, on the checkout's copy script of now
				[ "$(last_arg "$@")" = nginx ] && [ -e "$S/nginx_pin_moved" ] && cp deploy/dedalo-media-rules.sh "$S/nginx_script"
				exit 0 ;; esac
			n=$(( $(cat "$S/up_count" 2>/dev/null || echo 0) + 1 ))
			echo "$n" > "$S/up_count"
			# signal_on_up_<n>: a signal name sent to the update script (the lock holder)
			# during the n-th recreation — a host shutdown or an operator's Ctrl-C there
			if [ -e "$S/signal_on_up_$n" ]; then
				kill -"$(cat "$S/signal_on_up_$n")" "$(cat .dedalo-image-update.lock/pid)"
			fi
			[ -e "$S/up_fail" ] && exit 1
			[ -e "$S/up_fail_$n" ] && exit 1
			;;
		run)
			# the new site's configuration test (RCZ-030): nginx_t_fail fails it
			# nginx_t_kill: a SIGKILL / power cut during it (after the site was replaced, before the re-pin)
			case " $* " in *" --entrypoint sh nginx -c "*"nginx -t "*)
				[ -e "$S/nginx_t_kill" ] && kill -KILL "$(cat .dedalo-image-update.lock/pid)"
				[ -e "$S/nginx_t_fail" ] && exit 1; exit 0 ;; esac
			# a one-off container of the channel CLI (the host updater's record_outcome):
			# what it was handed on stdin, kept per verb
			cat > "$S/recorded_$(last_arg "$@")"
			;;
		restart) : > "$S/restarted" ;;
		config)
			# the resolved stack: old_stack_file is one whose nginx never makes the rule copies,
			# and so is the simple stack (its site has no media gate)
			grep -q '^DEDALO_NGINX_CONF=nginx.simple.conf' .dedalo.env && exit 0
			[ -e "$S/old_stack_file" ] || echo '      - dedalo-media-rules.sh --container /etc/dedalo/certs'
			;;
		build)
			log "build-env DEDALO_VERSION=\${DEDALO_VERSION-unset}"
			[ -e "$S/build_fail" ] && exit 1
			;;
	esac
	exit 0
fi
log "docker $*"
case "$1" in
	tag)
		# retag_fails: the rollback's re-tag (source = a rollback-* anchor) fails —
		# the anchor itself (source = the running image id) still succeeds
		case "$2" in *:rollback-*) [ -e "$S/retag_fails" ] && exit 1 ;; esac
		;;
	buildx)
		# the registry read of the dry run: the manifest digest and the image config's label
		case "$*" in
			*Digest*) printf '%s\\n' "${REPO_DIGEST}" ;;
			*Labels*) cat "$S/label" 2>/dev/null || true ;;
		esac
		;;
	inspect)
		case "$3" in
			*Config.Image*)
				# the image the RUNNING container of a service was created from
				# ($STUB_STATE/image_<svc>, the container id being cid-<svc>)
				cat "$S/image_\${4#cid-}" 2>/dev/null || true ;;
			*"json .RestartCount"*)
				# before an up: restarts_before_<svc> = the count of the container it has now
				cat "$S/restarts_before_\${4#cid-}" 2>/dev/null || echo 0 ;;
			*Health*)
				# restart_unhealthy: the engine does not come back from the phase's restart
				if [ -e "$S/restarted" ] && [ -e "$S/restart_unhealthy" ]; then echo '0 unhealthy'; exit 0; fi
				# health_<n>: the states of the n-th recreation, one per probe, the last
				# repeating; restarts_<n>: its RestartCount (default 0).
				n="$(cat "$S/up_count" 2>/dev/null || echo 0)"
				k=$(( $(cat "$S/probe_$n" 2>/dev/null || echo 0) + 1 )); echo "$k" > "$S/probe_$n"
				st="$(tr ' ' '\n' < "$S/health_$n" 2>/dev/null | grep -v '^$' | sed -n "\${k}p")"
				[ -n "$st" ] || st="$(tr ' ' '\n' < "$S/health_$n" 2>/dev/null | grep -v '^$' | tail -n 1)"
				printf '%s %s\n' "$(cat "$S/restarts_$n" 2>/dev/null || echo 0)" "\${st:-healthy}" ;;
			*State.Status*)
				# nginx after its recreation: nginx_crashes = up, then restarting on the second look
				k=$(( $(cat "$S/nginx_looks" 2>/dev/null || echo 0) + 1 )); echo "$k" > "$S/nginx_looks"
				# nginx_restarts: the RestartCount at each look, the last repeating
				count="$(tr ' ' '\n' < "$S/nginx_restarts" 2>/dev/null | grep -v '^$' | head -n "$k" | tail -n 1)"
				if [ -e "$S/nginx_crashes" ] && [ "$k" -gt 1 ]; then echo 'restarting 1'; else echo "running \${count:-0}"; fi ;;
			*Image*) echo "${IMAGE_ID}" ;;
		esac
		;;
	run)
		# the copy script handed to the new image: old_copy_script = of another release
		case "$*" in *media_rules_script_check.ts)
			cat > "$S/copy_script_stdin"
			# from_rules: a line only the copy script of the version before the update holds
			case "$*" in *":7.0.0 run "*) [ ! -e "$S/from_rules" ] || grep -qF "$(cat "$S/from_rules")" "$S/copy_script_stdin"; exit ;; esac
			[ -e "$S/old_copy_script" ] && { echo 'media_rules_script_check: the script holds the media rules of another release' >&2; exit 1; }
			exit 0 ;;
		esac
		# the site renderer inside the new image (RCZ-030): the record it was fed, kept;
		# render_fail refuses, else $S/render is the site it prints
		cat > "$S/render_stdin"
		[ -e "$S/render_fail" ] && { echo 'stack_site_render: the install record holds no measured host facts' >&2; exit 1; }
		cat "$S/render" 2>/dev/null || true
		;;
	pull)
		[ -e "$S/pull_fail" ] && exit 1
		# a third-party service pin (C25) that the registry does not have
		case "$2" in postgres:* | nginx:* | mariadb:* | pgvector/* | certbot/*) [ -e "$S/service_pull_fail" ] && exit 1 ;; esac
		case "$2" in *:*) printf '%s' "\${2##*:}" > "$S/pulled_tag" ;; esac
		# signal_on_pull: sent to the update script while docker pulls the ENGINE image
		case "$2" in *dedalo:*) [ -e "$S/signal_on_pull" ] && kill -"$(cat "$S/signal_on_pull")" "$(cat .dedalo-image-update.lock/pid)" ;; esac
		;;
	build)
		# the context the build READ, kept for the assertions (the builder removes its own)
		ctx="$(last_arg "$@")"
		rm -rf "$S/context_seen"; cp -R "$ctx" "$S/context_seen"
		# signal_on_build: a signal name sent ONCE to the update script (the lock
		# holder) during the build — an operator's Ctrl-C, the unit's start timeout,
		# or (KILL) a power cut, with the checkout on the release (RCY-195)
		if [ -e "$S/signal_on_build" ]; then
			sig="$(cat "$S/signal_on_build")"; rm -f "$S/signal_on_build"
			kill -"$sig" "$(cat .dedalo-image-update.lock/pid)"
		fi
		[ -e "$S/build_fail" ] && exit 1 ;;
	image)
		case "$2" in
			inspect)
				ref="$(last_arg "$@")"
				case "$*" in
					*Labels*)
						if [ -e "$S/label" ]; then
							cat "$S/label"
						elif [[ "$ref" == *@* ]] && [ -e "$S/pulled_tag" ]; then
							cat "$S/pulled_tag"; printf '\\n'
						else
							printf '%s\\n' "\${ref##*:}"
						fi
						;;
					*) printf '%s@%s\\n' "\${ref%:*}" "${REPO_DIGEST}" ;;
				esac ;;
			ls)
				# signal_on_image_ls: a signal sent to the update script during the
				# post-green prune (a power cut / SIGKILL in the cleanup window)
				if [ -e "$S/signal_on_image_ls" ]; then
					kill -"$(cat "$S/signal_on_image_ls")" "$(cat .dedalo-image-update.lock/pid)"
				fi
				cat "$S/tags" 2>/dev/null || true ;;
		esac
		;;
esac
exit 0
`;

/**
 * git: a checkout of the release ref rewrites version.ts to $STUB_STATE/target_triple
 * and records the ref as HEAD; `describe --exact-match` answers the exact tag of
 * HEAD — the ref itself when it is a `v…` tag (unless $STUB_STATE/lightweight: then
 * no annotated tag, as git says), $STUB_STATE/describe when that file exists (empty
 * = untagged), else "no tag"; `archive` tars $STUB_STATE/commit (the "committed"
 * tree) to its -o file, with version.ts and an EXPANDED build_info.txt in it, as
 * export-subst writes it.
 */
const GIT_STUB = `#!/bin/bash
S="$STUB_STATE"
printf '%s\\n' "git $*" >> "$S/calls.log"
while [ "$1" = -c ] || [ "$1" = -C ]; do shift 2; done
write_version() {
	printf 'export const DEDALO_DATA_VERSION = Object.freeze([\\n\\t%s,\\n]);\\n' "$(printf '%s' "$1" | sed 's/\\./, /g')" > src/core/update/version.ts
}
exact_tag() {
	if [ -e "$S/describe" ]; then cat "$S/describe"; return 0; fi
	h="$(cat "$S/head_ref" 2>/dev/null || true)"
	case "$h" in v[0-9]*) [ -e "$S/lightweight" ] || printf '%s' "$h" ;; esac
}
case "$1" in
	describe)
		tag="$(exact_tag)"
		[ -n "$tag" ] && { echo "$tag"; exit 0; }
		echo "fatal: no tag exactly matches 'abc1234def'" >&2
		exit 128
		;;
	status) cat "$S/git_dirty" 2>/dev/null || true ;;
	rev-parse)
		# ref_after_fetch: the release ref is not in this clone until \`git fetch\` brings it
		case " $* " in *" --verify "*) [ -e "$S/ref_after_fetch" ] && [ ! -e "$S/fetched" ] && exit 1 ;; esac
		echo prevsha0000 ;;
	symbolic-ref) echo master ;;
	fetch) : > "$S/fetched"; exit 0 ;;
	cat-file) [ -e "$S/release_stack" ] || [ -e "\${3#*:}" ] || exit 128 ;;
	show)
		# the copy script FROM's tag holds (from_script); none = a clone without that tag
		case "$2" in v7.0.0:deploy/dedalo-media-rules.sh) cat "$S/from_script" 2>/dev/null || exit 128; exit 0 ;; esac
		# <ref>:<file> — the release's stack file ($STUB_STATE/release_stack), else the working one
		if [ -e "$S/release_stack" ]; then cat "$S/release_stack"; else cat "\${2#*:}"; fi ;;
	archive)
		out=''
		while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done
		mkdir -p "$S/commit/src/core/update"
		cp src/core/update/version.ts "$S/commit/src/core/update/version.ts"
		printf 'abc1234def 2026-10-15T00:00:00Z %s\\n' "$(exact_tag)" > "$S/commit/src/core/update/build_info.txt"
		tar -cf "$out" -C "$S/commit" .
		;;
	remote) cat "$S/git_remotes" 2>/dev/null || echo origin ;;
	checkout)
		for ref in "$@"; do :; done
		printf '%s' "$ref" > "$S/head_ref"
		if [ "$ref" = master ] || [ "$ref" = prevsha0000 ]; then
			write_version "$(cat "$S/orig_triple")"
			[ -e "$S/orig_stack" ] && cp "$S/orig_stack" docker-compose.simple.yml
			exit 0
		fi
		[ -e "$S/checkout_fail" ] && exit 1
		write_version "$(cat "$S/target_triple")"
		# release_stack: the stack file AS THE RELEASE COMMITS IT — the checkout moves it (RCD-12)
		[ -e "$S/release_stack" ] && cp "$S/release_stack" docker-compose.simple.yml
		;;
esac
exit 0
`;

const COSIGN_STUB = `#!/bin/bash
printf '%s\\n' "cosign $*" >> "$STUB_STATE/calls.log"
[ -e "$STUB_STATE/signal_on_cosign" ] && kill -"$(cat "$STUB_STATE/signal_on_cosign")" "$(cat .dedalo-image-update.lock/pid)"
exit "$(cat "$STUB_STATE/cosign_code" 2>/dev/null || echo 0)"
`;

const SLEEP_STUB = '#!/bin/sh\nexit 0\n';

/**
 * mktemp: the real one, except that `mktemp_fail_pin` / `mktemp_fail_env` make the
 * temp file of the PIN MARKER / of the DEDALO_VERSION re-pin fail — the two writes
 * between the pin reconcile and the recreation that can fail (RCY-191).
 */
const REAL_MKTEMP = Bun.which('mktemp', { PATH: '/usr/bin:/bin' }) ?? '/usr/bin/mktemp';
const MKTEMP_STUB = `#!/bin/bash
for arg in "$@"; do
	case "$arg" in
		*.dedalo-image-update-pin.*)
			[ -e "$STUB_STATE/mktemp_fail_pin" ] && exit 1
			# the healthy=1 rewrite (the marker exists already): mark_pin_healthy's fallback
			[ -e "$STUB_STATE/mktemp_fail_healthy" ] && [ -e .dedalo-image-update.pin ] && exit 1
			;;
		*.dedalo-env.*) [ -e "$STUB_STATE/mktemp_fail_env" ] && exit 1 ;;
		# the site's temporary copies: each one made is recorded (the gates check none is left)
		deploy/.nginx-site-copy.*)
			made="$(${REAL_MKTEMP} "$@")" || exit
			printf '%s\\n' "$made" >>"$STUB_STATE/site_tmp_made"
			printf '%s\\n' "$made"
			exit 0
			;;
	esac
done
exec ${REAL_MKTEMP} "$@"
`;

/**
 * sync: a no-op, except `signal_on_marker_sync` — a signal name sent ONCE to the
 * update script (the lock holder) while it syncs the freshly written pin marker
 * (`sync .dedalo-image-update.pin .`): the window between the marker's mv and the
 * re-pin. `kill_on_dir_sync`: SIGKILL ONCE at the first bare `sync .` — the
 * durable removal of a marker (a power cut right after it). `signal_on_dir_sync`:
 * a signal name sent ONCE there — inside finish()'s settlement (review C7a R3 #13).
 */
const SYNC_STUB = `#!/bin/bash
S="$STUB_STATE"
# every call's arguments, in order (review 3 #7: the site copy's removal made durable
# before the pin marker's)
printf '%s\\n' "$*" >>"$S/sync_calls"
if [ "$1" = .dedalo-image-update.pin ] && [ -e "$S/signal_on_marker_sync" ]; then
	sig="$(cat "$S/signal_on_marker_sync")"; rm -f "$S/signal_on_marker_sync"
	kill -"$sig" "$(cat .dedalo-image-update.lock/pid)"
fi
if [ "$#" = 1 ] && [ "$1" = . ] && [ -e "$S/kill_on_dir_sync" ]; then
	rm -f "$S/kill_on_dir_sync"
	kill -KILL "$(cat .dedalo-image-update.lock/pid)"
fi
if [ "$#" = 1 ] && [ "$1" = . ] && [ -e "$S/signal_on_dir_sync" ]; then
	sig="$(cat "$S/signal_on_dir_sync")"; rm -f "$S/signal_on_dir_sync"
	kill -"$sig" "$(cat .dedalo-image-update.lock/pid)"
fi
exit 0
`;

/**
 * mv and cp are the REAL commands, observed by the drill harness (test/helpers/shell_drill.ts)
 * and failed through its injection primitives, armed per case (`Situation.inject`):
 *  - `SWAP_RENAME_FAILS(path)` — the FIRST mv onto that path fails, renaming nothing (review 4 #8);
 *  - `KILL_AFTER_RENAME(path)` — SIGKILL right after a mv onto that path (review 3 #0: each
 *    rename of the site swap, a power cut between them);
 *  - `TERM_AFTER_MARKER_MV` — TERM right after the pin marker is moved into place: the
 *    window between write_pin_marker's mv and the line that owns the marker (review C2#13);
 *  - `KILL_AFTER_TMP_COPY` — the site's temporary copy written, then SIGKILL before its
 *    rename (review 4 #3);
 *  - `COPY_BACK_FAILS` — every copy BACK from the previous site fails until disarmed (review 4 #7);
 *  - `HALF_COPY` — a copy into the site's temporary copy writes HALF the source and fails,
 *    as ENOSPC does (review 3 #1/#3).
 * Every signal goes to the update script's lock holder, as the stubs above send theirs.
 */
const LOCK_HOLDER = { pidFile: '.dedalo-image-update.lock/pid' };
const SITE_TMP_COPY_GLOB = 'deploy/.nginx-site-copy.*';
const SWAP_RENAME_FAILS = (path: string): Injection =>
	failNth('mv', { id: 'swap_rename_fails', match: { lastArg: path } });
const KILL_AFTER_RENAME = (path: string): Injection =>
	killAfter('mv', { id: 'kill_after_rename', match: { lastArg: path }, target: LOCK_HOLDER });
const TERM_AFTER_MARKER_MV = (): Injection =>
	signalAfter('mv', 'TERM', {
		id: 'term_after_marker_mv',
		match: { lastArg: '.dedalo-image-update.pin' },
		target: LOCK_HOLDER,
	});
const KILL_AFTER_TMP_COPY = (): Injection =>
	killAfter('cp', {
		id: 'kill_after_tmp_copy',
		match: { lastArg: SITE_TMP_COPY_GLOB },
		target: LOCK_HOLDER,
	});
const COPY_BACK_FAILS = (): Injection =>
	failNth('cp', {
		id: 'copy_back_fails',
		repeat: true,
		match: { lastArg: SITE_TMP_COPY_GLOB, argv: '\\.pre-update( |$)' },
	});
const HALF_COPY = (): Injection =>
	enospc('cp', { id: 'half_copy', repeat: true, match: { lastArg: SITE_TMP_COPY_GLOB } });

// ---------------------------------------------------------------------------
// The scratch stack.
// ---------------------------------------------------------------------------

interface Situation {
	mode?: 'pull' | 'build';
	verify?: 'cosign' | 'none';
	image?: string;
	pinned?: string;
	/** Files created in the stub state dir (flags), with optional content. */
	state?: Record<string, string>;
	/** Replace the whole .dedalo.env. */
	envText?: string;
	cosign?: boolean;
	/** No `.git` in the stack directory (a release tree). */
	noGit?: boolean;
	/** The REAL engine that answers check-target: a release identity, or 'old' (see the header). */
	engine?: string;
	/** The stack file's text (default: no services — the pre-C25 cases name none). */
	stackFile?: string;
	/** Failures injected into the real mv / cp (and the stubs) — see the primitives above. */
	inject?: Injection[];
}

interface Stack {
	dir: string;
	state: string;
	envFile: string;
	envBefore: string;
	/** The harness that runs the scripts with the stubs first on PATH (test/helpers/shell_drill.ts). */
	drill: ShellDrill;
}

/** The data version (X.Y.Z) an image tag names. */
function tripleOf(tag: string): string {
	return (tag.match(/^\d+\.\d+\.\d+/) as RegExpMatchArray)[0];
}

function makeStack(situation: Situation = {}): Stack {
	scratchCount += 1;
	const root = join(SCRATCH, `case-${scratchCount}`);
	const dir = join(root, 'stack');
	const state = join(root, 'state');
	const bin = join(root, 'bin');
	for (const path of [join(dir, 'deploy'), join(dir, 'src', 'core', 'update'), state, bin]) {
		mkdirSync(path, { recursive: true });
	}
	for (const file of [
		'dedalo-image-update.sh',
		'dedalo-image-lib.sh',
		'image_registries.sh',
		'compose.build.yml',
	]) {
		copyFileSync(join(REPO_ROOT, 'deploy', file), join(dir, 'deploy', file));
	}
	writeFileSync(join(dir, 'docker-compose.simple.yml'), situation.stackFile ?? 'services: {}\n');
	if (situation.noGit !== true) mkdirSync(join(dir, '.git'));
	mkdirSync(join(state, 'commit'));
	writeFileSync(join(state, 'commit', 'committed.txt'), 'in the last commit\n');
	const pinned = situation.pinned ?? '7.0.0';
	writeFileSync(
		join(dir, 'src', 'core', 'update', 'version.ts'),
		`export const T = Object.freeze([${tripleOf(pinned).split('.').join(', ')}]);\n`,
	);
	const envText =
		situation.envText ??
		[
			'# Written by install.sh — compose variable substitution only.',
			'POSTGRES_DB=dedalo',
			'POSTGRES_PASSWORD=s3cret$with"odd',
			'DEDALO_NGINX_CONF=nginx.simple.conf',
			'SESSION_COOKIE_SECURE=false',
			'COMPOSE_PROFILES=',
			'DEDALO_COMPOSE_FILE=docker-compose.simple.yml',
			`DEDALO_IMAGE=${situation.image ?? 'ghcr.io/dedalia-org/dedalo'}`,
			`DEDALO_VERSION=${pinned}`,
			`DEDALO_IMAGE_MODE=${situation.mode ?? 'pull'}`,
			`DEDALO_IMAGE_VERIFY=${situation.verify ?? 'none'}`,
			'',
		].join('\n');
	const envFile = join(dir, '.dedalo.env');
	writeFileSync(envFile, envText, { mode: 0o600 });
	const drill = new ShellDrill({ subject: 'deploy/dedalo-image-update.sh', root, bin, state });
	const stubs: Record<string, string> = {
		docker: DOCKER_STUB,
		git: GIT_STUB,
		sleep: SLEEP_STUB,
		sync: SYNC_STUB,
		mktemp: MKTEMP_STUB,
	};
	if (situation.cosign !== false) stubs.cosign = COSIGN_STUB;
	for (const [name, body] of Object.entries(stubs)) drill.stub(name, body);
	drill.wrap('mv');
	drill.wrap('cp');
	drill.inject(...(situation.inject ?? []));
	const flags: Record<string, string> = {
		running_dedalo: '',
		running_backup: '',
		orig_triple: tripleOf(pinned),
		tags: 'rollback-20260101T000000Z\n7.0.0\nrollback-20261001T000000Z\n',
		...(situation.engine === undefined ? {} : { engine_cli: engineCliOf(situation.engine) }),
		...situation.state,
	};
	for (const [name, content] of Object.entries(flags)) writeFileSync(join(state, name), content);
	return { dir, state, envFile, envBefore: envText, drill };
}

/** Run git in `cwd` (identity and config isolated from the host's). */
function git(cwd: string, ...args: string[]): void {
	const run = Bun.spawnSync(
		['git', '-c', 'user.name=gate', '-c', 'user.email=gate@example.org', ...args],
		{ cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } },
	);
	if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`);
}

/**
 * A build-mode stack that is a REAL git repository (git is NOT stubbed): master
 * at 7.0.0, the ANNOTATED tag v7.0.1 one commit ahead (release tags are annotated),
 * the repo's REAL build_info.txt placeholder, export-subst as in the repo; then what a live checkout holds and no commit does — an untracked
 * file at the root, one nested in the code tree, and .dedalo.env itself.
 */
function realGitStack(stacks: { stackFile?: string; releaseStackFile?: string } = {}): Stack {
	const stack = makeStack({
		mode: 'build',
		image: 'localhost/dedalo',
		...(stacks.stackFile === undefined ? {} : { stackFile: stacks.stackFile }),
	});
	rmSync(join(stack.state, '..', 'bin', 'git'));
	rmSync(join(stack.dir, '.git'), { recursive: true });
	const { dir } = stack;
	writeFileSync(join(dir, BUILD_INFO_PATH), readFileSync(join(REPO_ROOT, BUILD_INFO_PATH)));
	writeFileSync(
		join(dir, '.gitattributes'),
		readFileSync(join(REPO_ROOT, '.gitattributes'), 'utf8')
			.split('\n')
			.filter((line) => line.includes('build_info.txt export-subst'))
			.join('\n'),
	);
	writeFileSync(join(dir, '.gitignore'), '/.dedalo-install/\n');
	git(dir, 'init', '-q', '-b', 'master');
	git(dir, 'add', '-A', '.', ':!.dedalo.env');
	git(dir, 'commit', '-q', '-m', '7.0.0');
	git(dir, 'checkout', '-q', '--detach');
	writeFileSync(
		join(dir, 'src', 'core', 'update', 'version.ts'),
		'export const T = Object.freeze([7, 0, 1]);\n',
	);
	if (stacks.releaseStackFile !== undefined) {
		writeFileSync(join(dir, 'docker-compose.simple.yml'), stacks.releaseStackFile);
	}
	git(dir, 'commit', '-q', '-am', '7.0.1');
	git(dir, 'tag', '-a', 'v7.0.1', '-m', 'release 7.0.1');
	git(dir, 'checkout', '-q', 'master');
	writeFileSync(join(dir, 'stray_untracked.txt'), 'never committed\n');
	writeFileSync(join(dir, 'src', 'core', 'stray_untracked.ts'), 'export const stray = 1;\n');
	return stack;
}

interface Result {
	code: number;
	stdout: string;
	stderr: string;
	calls: string[];
	outcome: Record<string, unknown> | null;
	env: string;
}

function runUpdate(stack: Stack, args: string[]): Result {
	const outcomeFile = join(stack.state, 'outcome.json');
	// --site writes no outcome: it takes no such option
	const outcome = args.includes('--site') ? [] : ['--outcome-file', outcomeFile];
	const run = stack.drill.run([...args, ...outcome], {
		script: join(stack.dir, 'deploy', 'dedalo-image-update.sh'),
		cwd: stack.dir,
		env: { STUB_STATE: stack.state, ENGINE_BUN: process.execPath },
	});
	const calls = existsSync(join(stack.state, 'calls.log'))
		? readFileSync(join(stack.state, 'calls.log'), 'utf8').split('\n').filter(Boolean)
		: [];
	return {
		code: run.code ?? -1,
		stdout: run.stdout,
		stderr: run.stderr,
		calls,
		outcome: existsSync(outcomeFile) ? JSON.parse(readFileSync(outcomeFile, 'utf8')) : null,
		env: readFileSync(stack.envFile, 'utf8'),
	};
}

/** The env file with DEDALO_VERSION replaced — what a correct re-pin leaves. */
function repinned(stack: Stack, version: string): string {
	return stack.envBefore.replace(/^DEDALO_VERSION=.*$/m, `DEDALO_VERSION=${version}`);
}

/** Index of the first call matching `pattern`; -1 when absent. */
function at(calls: string[], pattern: RegExp): number {
	return calls.findIndex((line) => pattern.test(line));
}

// ---------------------------------------------------------------------------
// The outcome contract (design 5.4).
// ---------------------------------------------------------------------------

const OUTCOME_KEYS = [
	'schema',
	'request_id',
	'from',
	'to',
	'mode',
	'image',
	'status',
	'detail',
	'backup',
	'digest',
	'started_at',
	'finished_at',
].sort();
// The engine's closed enums — imported, never copied: a local copy once kept
// `same_version` while the engine lacked it, so the script's own outcome read
// as malformed to the channel and its request as interrupted (U-35).
const STATUSES: readonly string[] = OUTCOME_STATUSES;
const DETAILS: readonly string[] = OUTCOME_DETAILS;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const VERSION = /^\d+\.\d+\.\d+(-dev|-(alpha|beta|rc)\.\d+)?$/;

/** Every violation of the 5.4 shape in `outcome`, as words. */
function outcomeViolations(outcome: Record<string, unknown> | null): string[] {
	if (outcome === null) return ['no outcome written'];
	const problems: string[] = [];
	const keys = Object.keys(outcome).sort();
	if (JSON.stringify(keys) !== JSON.stringify(OUTCOME_KEYS))
		problems.push(`keys ${keys.join(',')}`);
	const checks: [string, boolean][] = [
		['schema', outcome.schema === 1],
		[
			'request_id',
			outcome.request_id === null || /^[0-9a-f-]{36}$/.test(String(outcome.request_id)),
		],
		['from', outcome.from === '' || VERSION.test(String(outcome.from))],
		['to', outcome.to === '' || VERSION.test(String(outcome.to))],
		['mode', outcome.mode === null || outcome.mode === 'pull' || outcome.mode === 'build'],
		['image', typeof outcome.image === 'string'],
		['status', STATUSES.includes(String(outcome.status))],
		['detail', DETAILS.includes(String(outcome.detail))],
		['backup', outcome.backup === null || /^\/[\w./+:-]+$/.test(String(outcome.backup))],
		['digest', outcome.digest === null || /^sha256:[0-9a-f]{64}$/.test(String(outcome.digest))],
		['started_at', ISO.test(String(outcome.started_at))],
		['finished_at', ISO.test(String(outcome.finished_at))],
	];
	for (const [key, ok] of checks) if (!ok) problems.push(`${key}=${JSON.stringify(outcome[key])}`);
	return problems;
}

/**
 * A third-party service is named by a compose call ONLY as the C25 reconciliation
 * of a pin the case declared drifted (`up -d --no-build --no-deps <svc>`, once each,
 * in the stack file's order); every call carries the env file.
 */
function expectStackHygiene(
	stack: Stack,
	result: Result,
	reconciled: readonly string[] = [],
): void {
	const compose = result.calls.filter((line) => line.startsWith('compose['));
	const serviceCalls: string[] = [];
	for (const line of compose) {
		expect(line).toContain(`[env=${stack.envFile}]`);
		expect(line).toContain('docker-compose.simple.yml');
		const named = /\b(postgres|nginx|certbot|mariadb|pgvector)\b/.exec(line);
		if (named === null) continue;
		// the read-only question "is it running?" (ps -q) is how the pins are judged
		if (new RegExp(`\\] ps -q ${named[1]}$`).test(line)) continue;
		expect(line, 'a third-party service named outside its pin reconciliation').toMatch(
			new RegExp(`\\] up -d --no-build --no-deps ${named[1]}$`),
		);
		serviceCalls.push(named[1] as string);
	}
	expect(serviceCalls).toEqual([...reconciled]);
	expect(outcomeViolations(result.outcome)).toEqual([]);
	// …and the ENGINE's validator (the channel's `outcome` verb) takes it as written.
	expect(validOutcome(result.outcome), 'the channel would reject this outcome').toBe(true);
}

// ---------------------------------------------------------------------------
// The cases.
// ---------------------------------------------------------------------------

describe('pull mode', () => {
	test('green: check → backup → anchor → pull → re-pin → up; the env keeps every other line', () => {
		const stack = makeStack();
		const result = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(result.code, result.stderr).toBe(0);
		expect(result.env).toBe(repinned(stack, '7.0.1'));
		expect(result.outcome).toMatchObject({
			request_id: REQUEST_ID,
			from: '7.0.0',
			to: '7.0.1',
			mode: 'pull',
			image: 'ghcr.io/dedalia-org/dedalo',
			status: 'green',
			detail: 'healthy',
			backup: BACKUP,
			digest: REPO_DIGEST,
		});
		const order = [
			at(
				result.calls,
				/exec -T dedalo bun scripts\/ops\/image_update_channel\.ts check-target 7\.0\.1$/,
			),
			at(
				result.calls,
				/exec -T backup \/opt\/dedalo\/master_dedalo\/deploy\/dedalo-db-backup\.sh --label pre-image-update/,
			),
			at(
				result.calls,
				new RegExp(`^docker tag ${IMAGE_ID} ghcr\\.io/dedalia-org/dedalo:rollback-\\d{8}T\\d{6}Z$`),
			),
			at(result.calls, /^docker pull ghcr\.io\/dedalia-org\/dedalo:7\.0\.1$/),
			at(result.calls, /\[DEDALO_VERSION=7\.0\.1\] up -d --pull never dedalo backup$/),
		];
		expect(
			order.every((index) => index >= 0),
			result.calls.join('\n'),
		).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		// Nothing was recreated BEFORE the re-pin.
		expect(at(result.calls, /\[DEDALO_VERSION=7\.0\.0\] up /)).toBe(-1);
		// Only the newest rollback tag survives.
		expect(result.calls).toContain(
			'docker rmi ghcr.io/dedalia-org/dedalo:rollback-20260101T000000Z',
		);
		expect(result.calls).toContain(
			'docker rmi ghcr.io/dedalia-org/dedalo:rollback-20261001T000000Z',
		);
		expect(result.calls.filter((line) => line.startsWith('docker rmi')).length).toBe(2);
		expect(result.calls.some((line) => line.startsWith('cosign'))).toBe(false);
		expectStackHygiene(stack, result);
	});

	test('DEDALO_IMAGE_VERIFY=cosign: the pulled DIGEST is verified with the official identity', () => {
		const stack = makeStack({ verify: 'cosign' });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		const list = loadImageRegistries();
		expect(result.calls).toContain(
			`cosign verify --certificate-identity-regexp ${list.signing.identity_regexp} --certificate-oidc-issuer ${list.signing.issuer} ghcr.io/dedalia-org/dedalo@${REPO_DIGEST}`,
		);
		expect(at(result.calls, /^cosign verify/)).toBeLessThan(at(result.calls, ENGINE_UP));
		expectStackHygiene(stack, result);
	});

	test('a SIGNED image declaring another version (a re-pointed mirror tag): verify_failed, nothing changed', () => {
		// The genuinely signed 7.0.0 published under :7.0.1 would walk the install
		// backwards past the version floor; the signed label is what binds the tag.
		const stack = makeStack({ verify: 'cosign', state: { label: '7.0.0' } });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'verify_failed' });
		expect(result.calls).toContain(
			`docker image inspect --format {{index .Config.Labels "org.opencontainers.image.version"}} ghcr.io/dedalia-org/dedalo@${REPO_DIGEST}`,
		);
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, / up /)).toBe(-1);
		expectStackHygiene(stack, result);
	});

	test('a signature that does not verify: failed/verify_failed, nothing re-pinned or recreated', () => {
		const stack = makeStack({ verify: 'cosign', state: { cosign_code: '1' } });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'verify_failed' });
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, / up /)).toBe(-1);
		expectStackHygiene(stack, result);
	});

	test('cosign required but not installed: refused at verification, nothing recreated', () => {
		const stack = makeStack({ verify: 'cosign', cosign: false });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'verify_failed' });
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, / up /)).toBe(-1);
	});

	test('a failed pull: failed/pull_failed, the stack untouched', () => {
		const stack = makeStack({ state: { pull_fail: '' } });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'pull_failed' });
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, / up /)).toBe(-1);
		expectStackHygiene(stack, result);
	});
});

describe('build mode', () => {
	test('green: the release tag is checked out, then built from a SNAPSHOT of it by the shared builder, as that version', () => {
		const stack = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			state: { target_triple: '7.0.1' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		const checkout = at(result.calls, /^git checkout -q --detach v7\.0\.1$/);
		const archive = at(result.calls, / archive --format=tar -o .* HEAD$/);
		const context = join(stack.dir, BUILD_CONTEXT);
		const build = result.calls.findIndex((call) => isBuildOf(call, '7.0.1', context));
		expect(checkout).toBeGreaterThan(-1);
		expect(archive).toBeGreaterThan(checkout);
		expect(build, result.calls.join('\n')).toBeGreaterThan(archive);
		// never the checkout through the override
		expect(at(result.calls, / build dedalo$/)).toBe(-1);
		// the build read the snapshot, which is gone afterwards
		expect(existsSync(join(stack.state, 'context_seen', 'committed.txt'))).toBe(true);
		expect(existsSync(context)).toBe(false);
		expect(existsSync(`${context}.tar`)).toBe(false);
		expect(at(result.calls, /^docker pull/)).toBe(-1);
		expect(result.env).toBe(repinned(stack, '7.0.1'));
		expect(result.outcome).toMatchObject({
			mode: 'build',
			status: 'green',
			digest: null,
			image: 'localhost/dedalo',
		});
		expectStackHygiene(stack, result);
	});

	test('the checked-out tree declares another version: refused, the checkout restored, nothing built', () => {
		const stack = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			state: { target_triple: '7.0.9' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(result.calls).toContain('git checkout -q master');
		expect(at(result.calls, /^docker build /)).toBe(-1);
		expect(result.env).toBe(stack.envBefore);
	});

	test('a -dev target is refused before any checkout or build, with the nightly sentence (VERSIONING_SPEC S3)', () => {
		// Docker has no nightly images: a -dev version is never built or pulled, whatever the
		// checkout or --ref says. The refusal names why, and nothing changes.
		for (const ref of [[], ['--ref', 'feature/x']]) {
			const stack = makeStack({
				mode: 'build',
				image: 'localhost/dedalo',
				state: { target_triple: '7.0.2' },
			});
			const result = runUpdate(stack, ['--version', '7.0.1-dev', ...ref]);
			expect({ ref, detail: result.outcome?.detail }).toEqual({ ref, detail: 'version_refused' });
			expect(result.stderr).toContain('Docker has no nightly images: 7.0.1-dev');
			expect(at(result.calls, /^docker build /)).toBe(-1);
			expect(at(result.calls, /^git checkout/)).toBe(-1);
			expect(result.env).toBe(stack.envBefore);
		}
	});

	test('a failed build: failed/build_failed, the checkout restored', () => {
		const stack = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			state: { target_triple: '7.0.1', build_fail: '' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'build_failed' });
		expect(result.calls.at(-1)).toBe('git checkout -q master');
		expect(result.env).toBe(stack.envBefore);
		// a red build removes its snapshot too
		expect(existsSync(join(stack.dir, BUILD_CONTEXT))).toBe(false);
	});

	test('not a git checkout (a release tree): refused with the sentence, nothing fetched, checked out or built', () => {
		const stack = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			noGit: true,
			state: { target_triple: '7.0.1' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'build_failed' });
		expect(result.stderr).toContain(`${stack.dir} is not a git checkout`);
		expect(result.stderr).toContain('DEDALO_IMAGE_MODE=pull');
		expect(result.calls.filter((line) => line.startsWith('git '))).toEqual([]);
		expect(at(result.calls, /^docker build /)).toBe(-1);
		expect(result.env).toBe(stack.envBefore);
	});

	test('OUTCOME over a REAL git checkout: no uncommitted or untracked file in the build context, build_info expanded (no .dev)', async () => {
		const stack = realGitStack();
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', mode: 'build' });
		const context = join(stack.dir, BUILD_CONTEXT);
		expect(result.calls.filter((call) => isBuildOf(call, '7.0.1', context))).toHaveLength(1);
		const seen = join(stack.state, 'context_seen');
		// the release commit, as committed
		expect(readFileSync(join(seen, 'src', 'core', 'update', 'version.ts'), 'utf8')).toContain(
			'7, 0, 1',
		);
		// what the working tree holds and the commit does not never travels
		for (const stray of ['stray_untracked.txt', 'src/core/stray_untracked.ts', '.dedalo.env']) {
			expect(existsSync(join(stack.dir, stray)), `${stray} is in the checkout`).toBe(true);
			expect(existsSync(join(seen, stray)), `${stray} reached the build context`).toBe(false);
		}
		// export-subst expanded: the image calls itself by the tag it was built from
		expect(await readReleaseIdentityOf(seen, { triple: [7, 0, 1] })).toMatchObject({
			version: '7.0.1',
			kind: 'stable',
			tag: 'v7.0.1',
		});
		// the checkout's commit carries the v7.0.1 tag over data 7.0.0: a code-only
		// patch names its own release (the tag), never a developer build
		expect(
			(await readReleaseIdentityOf(stack.dir, { triple: [7, 0, 0], nextDevTriple: [7, 0, 1] }))
				.version,
		).toBe('7.0.1');
		expect(existsSync(context)).toBe(false);
	});

	test('a REAL checkout with a dirty tracked file: refused before the checkout moves (the build never sees it)', () => {
		const stack = realGitStack();
		writeFileSync(join(stack.dir, 'docker-compose.simple.yml'), 'services: {} # local edit\n');
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'build_failed' });
		expect(result.stderr).toContain('local changes to tracked files');
		expect(at(result.calls, /^docker build /)).toBe(-1);
	});

	test('local changes to tracked files: refused before anything is checked out', () => {
		const stack = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			state: { git_dirty: ' M install.sh\n' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'build_failed' });
		expect(at(result.calls, /^git checkout/)).toBe(-1);
	});

	test('a -dev version is refused in every mode and with any remote set; --ref names only a prerelease or a release tag', () => {
		const stacks = [
			() =>
				makeStack({ mode: 'build', image: 'localhost/dedalo', state: { target_triple: '7.0.1' } }),
			() =>
				makeStack({
					mode: 'build',
					image: 'localhost/dedalo',
					state: { target_triple: '7.0.1', git_remotes: 'origin\nupstream\n' },
				}),
			() => makeStack(),
		];
		for (const make of stacks) {
			for (const extra of [[], ['--ref', 'feature/x']]) {
				const result = runUpdate(make(), ['--version', '7.0.1-dev', ...extra]);
				expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
				expect(
					result.calls.filter((call) => /^(git checkout|docker (build|pull))/.test(call)),
				).toEqual([]);
			}
		}
		const release = makeStack({ mode: 'build', image: 'localhost/dedalo' });
		expect(runUpdate(release, ['--version', '7.0.1', '--ref', 'feature/x']).outcome).toMatchObject({
			status: 'refused',
			detail: 'version_refused',
		});
	});
});

// The real engine of this checkout walks from its own data version, so the
// prerelease cases name theirs from it: T is what the running engine is at.
const T = DEDALO_DATA_VERSION.join('.');
const T_NEXT = [DEDALO_DATA_VERSION[0], DEDALO_DATA_VERSION[1], DEDALO_DATA_VERSION[2] + 1].join(
	'.',
);
const T_SKIP = [DEDALO_DATA_VERSION[0], DEDALO_DATA_VERSION[1], DEDALO_DATA_VERSION[2] + 2].join(
	'.',
);

/** The check-target asks the run made, in order. */
function engineAsks(calls: string[]): string[] {
	return calls
		.map((line) =>
			/ exec -T dedalo bun scripts\/ops\/image_update_channel\.ts check-target (\S+)$/.exec(line),
		)
		.filter((match): match is RegExpExecArray => match !== null)
		.map((match) => match[1] as string);
}

describe('prereleases against an engine that PREDATES the identity walk (design step 6, owner Q3/Q4): the host re-asks the data walk', () => {
	test('the emulated old engine is that engine: a prerelease is malformed_version, its data walk answers (control)', () => {
		const ask = (tag: string) => {
			const run = Bun.spawnSync([process.execPath, OLD_ENGINE_CLI, 'check-target', tag]);
			return { out: run.stdout.toString().trim(), code: run.exitCode };
		};
		expect(ask(`${T}-beta.7`)).toEqual({ out: 'malformed_version', code: 3 });
		expect(ask(`${T}-dev`)).toEqual({ out: '', code: 0 });
		expect(ask(T)).toEqual({ out: 'downgrade_or_same_version', code: 3 });
		expect(ask(`${T_SKIP}-dev`)).toEqual({ out: 'version_skip', code: 3 });
	});

	test('pull: beta.6 → beta.7 moves forward; the engine is asked the DATA walk (X.Y.Z-dev) and agrees — no flag needed', () => {
		const stack = makeStack({ pinned: `${T}-beta.6`, engine: 'old' });
		const result = runUpdate(stack, ['--version', `${T}-beta.7`]);
		expect(result.code, result.stderr).toBe(0);
		expect(engineAsks(result.calls)).toEqual([`${T}-beta.7`, `${T}-dev`]);
		expect(result.stderr).toContain('does not know prerelease versions');
		expect(result.calls).toContain(`docker pull ghcr.io/dedalia-org/dedalo:${T}-beta.7`);
		expect(result.env).toBe(repinned(stack, `${T}-beta.7`));
		expect(result.outcome).toMatchObject({
			from: `${T}-beta.6`,
			to: `${T}-beta.7`,
			status: 'green',
		});
		expectStackHygiene(stack, result);
	});

	test('the data walk of a prerelease of ANOTHER X.Y.Z: the next rung is legal, a rung skip is the engine refusal no flag waives', () => {
		const next = makeStack({ pinned: T, engine: 'old' });
		const green = runUpdate(next, ['--version', `${T_NEXT}-beta.1`]);
		expect(green.code, green.stderr).toBe(0);
		expect(engineAsks(green.calls)).toEqual([`${T_NEXT}-beta.1`, `${T_NEXT}-dev`]);
		for (const flags of [[], ['--skip-version-check']]) {
			const skip = makeStack({ pinned: T, engine: 'old' });
			const refused = runUpdate(skip, ['--version', `${T_SKIP}-beta.1`, ...flags]);
			expect({ flags, detail: refused.outcome?.detail }).toEqual({
				flags,
				detail: 'version_refused',
			});
			expect(refused.stderr).toContain(`the engine refuses ${T_SKIP}-dev: version_skip`);
			expect(refused.env).toBe(skip.envBefore);
			expect(at(refused.calls, /^docker (tag|pull)|exec -T backup| up /)).toBe(-1);
		}
	});

	test('order: rc.1 → X.Y.Z forward (the engine, seeing X.Y.Z → X.Y.Z, is asked the data walk); beta.7 → beta.6 and X.Y.Z → rc.1 are steps back', () => {
		const forward = runUpdate(makeStack({ pinned: `${T}-rc.1`, engine: 'old' }), ['--version', T]);
		expect(forward.code, forward.stderr).toBe(0);
		expect(engineAsks(forward.calls)).toEqual([T, `${T}-dev`]);
		for (const [pinned, target] of [
			[`${T}-beta.7`, `${T}-beta.6`],
			[`${T}-rc.1`, `${T}-beta.10`],
			[T, `${T}-rc.1`],
		] as const) {
			const stack = makeStack({ pinned, engine: 'old' });
			const result = runUpdate(stack, ['--version', target]);
			expect({ pinned, target, detail: result.outcome?.detail }).toEqual({
				pinned,
				target,
				detail: 'downgrade_refused',
			});
			expect(result.env).toBe(stack.envBefore);
		}
	});

	test('the same X.Y.Z re-installed from a RELEASE pin is not blind: the engine refusal stands', () => {
		// A bare pin is not a prerelease, so X.Y.Z → X.Y.Z (waived at step 3) is
		// still the engine's downgrade_or_same_version — no data-walk re-ask.
		const stack = makeStack({ pinned: T, engine: 'old' });
		const result = runUpdate(stack, ['--version', T, '--skip-version-check']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(engineAsks(result.calls)).toEqual([T]);
	});

	test('Q4: a bare X.Y.Z pin (a beta BUILT before beta.7) → X.Y.Z-beta.7 is refused, the refusal names --skip-version-check and why; with it, the REAL engine lets it through', () => {
		const stack = makeStack({ pinned: T, engine: 'old' });
		const result = runUpdate(stack, ['--version', `${T}-beta.7`]);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'downgrade_refused' });
		expect(result.stderr).toContain('--skip-version-check');
		expect(result.stderr).toContain('built from a beta before 7.0.0-beta.7');
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, /^docker (tag|pull)|exec -T backup| up /)).toBe(-1);
		// …and the flag waives it ONCE, within the same data version — the documented
		// command (docs/install/docker.md) green end to end
		const waived = makeStack({ pinned: T, engine: 'old' });
		const green = runUpdate(waived, ['--version', `${T}-beta.7`, '--skip-version-check']);
		expect(green.code, green.stderr).toBe(0);
		expect(engineAsks(green.calls)).toEqual([`${T}-beta.7`, `${T}-dev`]);
		expect(green.env).toBe(repinned(waived, `${T}-beta.7`));
		expect(green.stderr).toContain(`waived (--skip-version-check: same data version ${T}`);
	});

	test('Q4: the flag never waives a step back to an OLDER data version (its migrations ran)', () => {
		for (const [pinned, target] of [
			['7.0.1', '7.0.0-beta.7'],
			['7.0.1-beta.1', '7.0.0'],
			['7.0.1', '6.9.9'],
		] as const) {
			const stack = makeStack({ pinned });
			const result = runUpdate(stack, ['--version', target, '--skip-version-check']);
			expect({ pinned, target, detail: result.outcome?.detail }).toEqual({
				pinned,
				target,
				detail: 'downgrade_refused',
			});
			expect(result.stderr).not.toContain('re-run ONCE');
			expect(result.env).toBe(stack.envBefore);
		}
	});
});

/** The engine's own check-target, its /health named in the process environment (which outranks .env). */
function askEngine(
	engine: string,
	tag: string,
	health: string,
): { out: string; code: number | null } {
	const run = Bun.spawnSync([process.execPath, engineCliOf(engine), 'check-target', tag], {
		env: { ...process.env, SERVER_UNIX_SOCKET: health },
	});
	return { out: run.stdout.toString().trim(), code: run.exitCode };
}

describe('prereleases against the CURRENT engine: the identity walk answers directly, no re-ask (design step 9c)', () => {
	test('a legal walk still refuses while the running engine reports its data version not current (RCY-075)', async () => {
		const pending = await healthEngine('pending');
		expect(askEngine(`${T}-beta.6`, `${T}-beta.7`, pending)).toEqual({
			out: 'data_version_pending',
			code: 3,
		});
		// control: the same walk against the `ok` engine passes
		expect(askEngine(`${T}-beta.6`, `${T}-beta.7`, OK_HEALTH)).toEqual({ out: '', code: 0 });
	});

	test('the current engine reads a prerelease tag and walks it from what it calls itself — the premise the re-ask no longer needs', () => {
		const ask = (engine: string, tag: string) => askEngine(engine, tag, OK_HEALTH);
		expect(ask(`${T}-beta.6`, `${T}-beta.7`)).toEqual({ out: '', code: 0 });
		expect(ask(`${T}-rc.1`, T)).toEqual({ out: '', code: 0 });
		expect(ask(`${T}-beta.7`, `${T}-beta.6`)).toEqual({ out: 'not_newer_release', code: 3 });
		expect(ask(T, `${T}-rc.1`)).toEqual({ out: 'not_newer_release', code: 3 });
		expect(ask(T, `${T_NEXT}-beta.1`)).toEqual({ out: '', code: 0 });
		expect(ask(T, `${T_SKIP}-beta.1`)).toEqual({ out: 'version_skip', code: 3 });
	});

	test('pull: beta.6 → beta.7 and rc.1 → X.Y.Z are asked ONCE, as themselves', () => {
		for (const [pinned, target] of [
			[`${T}-beta.6`, `${T}-beta.7`],
			[`${T}-rc.1`, T],
		] as const) {
			const stack = makeStack({ pinned, engine: pinned });
			const result = runUpdate(stack, ['--version', target]);
			expect(result.code, result.stderr).toBe(0);
			expect(engineAsks(result.calls)).toEqual([target]);
			expect(result.stderr).not.toContain('does not know prerelease versions');
			expect(result.env).toBe(repinned(stack, target));
			expectStackHygiene(stack, result);
		}
	});

	test('an INFORMED refusal is never re-asked away: the engine runs a newer beta than the pin says', () => {
		// the pin says beta.6 (step 3 lets beta.7 through), the image calls itself
		// beta.8: the engine's not_newer_release stands — the old engine's blind
		// downgrade_or_same_version is the only refusal the host re-asks
		const stack = makeStack({ pinned: `${T}-beta.6`, engine: `${T}-beta.8` });
		const result = runUpdate(stack, ['--version', `${T}-beta.7`, '--skip-version-check']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(result.stderr).toContain(`the engine refuses ${T}-beta.7: not_newer_release`);
		expect(engineAsks(result.calls)).toEqual([`${T}-beta.7`]);
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, /^docker (tag|pull)|exec -T backup| up /)).toBe(-1);
	});

	test('a rung skip to a prerelease is the engine refusal, asked once', () => {
		const stack = makeStack({ pinned: T, engine: T });
		const result = runUpdate(stack, ['--version', `${T_SKIP}-beta.1`, '--skip-version-check']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(result.stderr).toContain(`the engine refuses ${T_SKIP}-beta.1: version_skip`);
		expect(engineAsks(result.calls)).toEqual([`${T_SKIP}-beta.1`]);
	});

	test('build: the prerelease TAG is checked out and built, labelled with its identity', () => {
		const stack = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			pinned: `${T}-beta.6`,
			state: { target_triple: T },
			engine: `${T}-beta.6`,
		});
		const result = runUpdate(stack, ['--version', `${T}-beta.7`]);
		expect(result.code, result.stderr).toBe(0);
		expect(result.calls).toContain(`git checkout -q --detach v${T}-beta.7`);
		const context = join(stack.dir, BUILD_CONTEXT);
		expect(result.calls.filter((call) => isBuildOf(call, `${T}-beta.7`, context))).toHaveLength(1);
		expect(result.env).toBe(repinned(stack, `${T}-beta.7`));
	});

	test('build, --ref (Q3): a prerelease may be named by another ref — when that commit IS the prerelease', () => {
		const named = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			pinned: `${T}-beta.6`,
			state: { target_triple: T, describe: `v${T}-beta.7` },
			engine: `${T}-beta.6`,
		});
		const green = runUpdate(named, ['--version', `${T}-beta.7`, '--ref', 'release/beta-7']);
		expect(green.code, green.stderr).toBe(0);
		expect(green.calls).toContain('git checkout -q --detach release/beta-7');
		// a ref at ANOTHER release: refused before anything is built, the checkout restored
		const other = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			pinned: `${T}-beta.6`,
			state: { target_triple: T, describe: `v${T}-beta.6` },
			engine: `${T}-beta.6`,
		});
		const refused = runUpdate(other, ['--version', `${T}-beta.7`, '--ref', 'release/beta-6']);
		expect(refused.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(refused.stderr).toContain(`release/beta-6 is ${T}-beta.6, not ${T}-beta.7`);
		expect(at(refused.calls, /^docker build /)).toBe(-1);
		expect(refused.calls.at(-1)).toBe('git checkout -q master');
		expect(refused.env).toBe(other.envBefore);
	});

	test('build: a LIGHTWEIGHT prerelease tag is no release (the image would call itself X.Y.Z.dev): refused, nothing built', () => {
		const stack = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			pinned: `${T}-beta.6`,
			state: { target_triple: T, lightweight: '' },
			engine: `${T}-beta.6`,
		});
		const result = runUpdate(stack, ['--version', `${T}-beta.7`]);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(result.stderr).toContain(`v${T}-beta.7 is ${T}-dev, not ${T}-beta.7`);
		expect(at(result.calls, /^docker build /)).toBe(-1);
		expect(result.env).toBe(stack.envBefore);
	});

	test('build, REAL git: a lightweight v7.0.1 (the annotated one deleted) is refused; the annotated one builds', () => {
		const stack = realGitStack();
		git(stack.dir, 'tag', '-d', 'v7.0.1');
		git(stack.dir, 'tag', 'v7.0.1', 'HEAD@{1}');
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(result.stderr).toContain('v7.0.1 is 7.0.1-dev, not 7.0.1');
		expect(at(result.calls, /^docker build /)).toBe(-1);
	});
});

describe('red → rollback', () => {
	test('unhealthy: the rollback image is re-tagged as the old version, re-pinned, recreated without building', () => {
		// Unhealthy until the deadline (a short one: unhealthy is waited through).
		const stack = makeStack({ state: { health_1: 'unhealthy' } });
		const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({
			status: 'rolled_back',
			detail: 'unhealthy',
			backup: BACKUP,
		});
		const anchor = result.calls.find((line) => /^docker tag sha256:/.test(line)) as string;
		const rollbackRef = anchor.split(' ')[3] as string;
		expect(rollbackRef).toMatch(/^ghcr\.io\/dedalia-org\/dedalo:rollback-\d{8}T\d{6}Z$/);
		const retag = at(
			result.calls,
			new RegExp(
				`^docker tag ${escapeRegExp(rollbackRef)} ghcr\\.io/dedalia-org/dedalo:7\\.0\\.0$`,
			),
		);
		const back = at(
			result.calls,
			/\[DEDALO_VERSION=7\.0\.0\] up -d --no-build --pull never dedalo backup$/,
		);
		expect(retag).toBeGreaterThan(-1);
		expect(back).toBeGreaterThan(retag);
		expect(result.env).toBe(stack.envBefore);
		// A failed update keeps every rollback tag.
		expect(result.calls.some((line) => line.startsWith('docker rmi'))).toBe(false);
		expectStackHygiene(stack, result);
	});

	test('`unhealthy` during a long boot migration is NOT red: it waits, and green on the first healthy probe', () => {
		// Docker reports unhealthy ~2 min in while migrations run before the socket binds;
		// the documented --health-timeout, not that flip, is the budget.
		const stack = makeStack({
			state: { health_1: 'starting unhealthy unhealthy unhealthy unhealthy healthy' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '60']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
		// the health wait's probes: up to the prune that follows green (the ancillary phase
		// after it asks again, RDA-261)
		const probes = result.calls
			.slice(0, at(result.calls, /^docker image ls/))
			.filter((line) => line.startsWith('docker inspect --format {{.RestartCount}}'));
		expect(probes.length).toBe(6);
		expect(result.calls.some((line) => line.includes('up -d --no-build'))).toBe(false);
	});

	test('a RESTART of the engine process is red at once (a crash, not a slow boot)', () => {
		const stack = makeStack({ state: { health_1: 'starting', restarts_1: '1' } });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'rolled_back', detail: 'unhealthy' });
		const probes = result.calls.filter((line) =>
			line.startsWith('docker inspect --format {{.RestartCount}}'),
		);
		expect(probes.length).toBe(2); // one on the new image, one green on the rollback
		expect(result.stderr).toContain('the engine process restarted (1 time(s))');
	});

	test('RDA-595: the engine was never recreated: its restarts of before do not fail the rollback', () => {
		const stack = makeStack({
			state: { up_fail_1: '', restarts_before_dedalo: '2', restarts_2: '2' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'rolled_back' });
	});

	test('the rollback is unhealthy too: rollback_failed', () => {
		const stack = makeStack({ state: { health_1: 'unhealthy', health_2: 'unhealthy' } });
		const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'rollback_failed', detail: 'unhealthy' });
		expect(result.env).toBe(stack.envBefore);
		// the pin WAS restored before the failing recreation: the marker is settled
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
	});

	test('`starting` until the timeout: health_timeout, rolled back', () => {
		const stack = makeStack({ state: { health_1: 'starting' } });
		const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(result.outcome).toMatchObject({ status: 'rolled_back', detail: 'health_timeout' });
		// 10 s at 5 s a probe = 2 probes on the new image before giving up.
		const probes = result.calls.filter((line) =>
			line.startsWith('docker inspect --format {{.RestartCount}}'),
		);
		expect(probes.length).toBe(3);
	});

	test('build mode rollback also restores the previous checkout', () => {
		const stack = makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			state: { target_triple: '7.0.1', health_1: 'unhealthy' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(result.outcome).toMatchObject({ status: 'rolled_back', mode: 'build' });
		expect(at(result.calls, /^git checkout -q master$/)).toBeLessThan(
			at(result.calls, / up -d --no-build /),
		);
		expect(at(result.calls, /^git checkout -q master$/)).toBeGreaterThan(-1);
	});
});

/**
 * INTERRUPTED AFTER THE RE-PIN (update audit 2026-10-29, U-20). DEDALO_VERSION
 * names the target from the re-pin until the health check answers; the stub's
 * `signal_on_up_<n>` signals the script (the lock holder) during the n-th
 * recreation — inside exactly that window.
 *
 * RED BEFORE THE FIX (verified 2026-10-30 against the unfixed script, whose only
 * trap was EXIT): a TERM/INT/HUP there killed the script with the env naming the
 * unverified 7.0.1, no rollback and no outcome; and after a KILL nothing recorded
 * that the pin had moved, so the next run read 7.0.1 as its baseline. Now a
 * catchable signal rolls back once and exits non-zero; an uncatchable one leaves
 * the pin marker, which refuses further runs and is reconciled by `--recover`
 * (the host updater runs it on its next pass).
 */
describe('interrupted after the re-pin (U-20)', () => {
	const MARKER = '.dedalo-image-update.pin';
	/** The rollback anchor an interrupted update's pin marker names (checked non-empty). */
	const markerAnchor = (stack: Stack): string => {
		const anchor = /^rollback=(.+)$/m.exec(readFileSync(join(stack.dir, MARKER), 'utf8'))?.[1];
		expect(anchor).toMatch(/:rollback-\d{8}T\d{6}Z$/);
		return anchor as string;
	};
	const killedAfterRepin = (signal: string, extra: Record<string, string> = {}): Stack =>
		makeStack({ state: { signal_on_up_1: signal, ...extra } });

	for (const signal of ['TERM', 'INT', 'HUP']) {
		test(`SIG${signal} between the re-pin and green: rolled back ONCE, exit non-zero, the pin restored`, () => {
			const stack = killedAfterRepin(signal);
			const result = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
			expect(result.code, result.stderr).toBe(1);
			expect(result.env).toBe(stack.envBefore);
			expect(result.outcome).toMatchObject({
				request_id: REQUEST_ID,
				from: '7.0.0',
				to: '7.0.1',
				status: 'rolled_back',
				detail: 'interrupted',
			});
			// the target recreation happened, then exactly one rollback recreation on 7.0.0
			expect(
				at(result.calls, /\[DEDALO_VERSION=7\.0\.1\] up -d --pull never dedalo backup$/),
			).toBeGreaterThan(-1);
			expect(
				result.calls.filter((line) => / up -d --no-build --pull never dedalo backup$/.test(line)),
			).toEqual([
				expect.stringMatching(
					/\[DEDALO_VERSION=7\.0\.0\] up -d --no-build --pull never dedalo backup$/,
				),
			]);
			expect(existsSync(join(stack.dir, MARKER))).toBe(false);
			expect(existsSync(join(stack.dir, '.dedalo-image-update.lock'))).toBe(false);
			expectStackHygiene(stack, result);
		});
	}

	test('a signal DURING the rollback does not re-enter it: one rollback, finished', () => {
		const stack = makeStack({ state: { health_1: 'unhealthy', signal_on_up_2: 'TERM' } });
		const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'rolled_back', detail: 'unhealthy' });
		expect(result.calls.filter((line) => / up -d --no-build /.test(line)).length).toBe(1);
		expect(result.env).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, MARKER))).toBe(false);
	});

	/**
	 * Review 2026-10-30 #8: the traps are armed before the marker is written, and
	 * MARKER_OWNED used to be set only after its sync — a TERM there rolled back
	 * but left the marker, so every later run was refused as interrupted.
	 */
	test('SIGTERM during the pin marker sync: rolled back, the marker settled, the next run is not refused', () => {
		const stack = makeStack({ state: { signal_on_marker_sync: 'TERM' } });
		const result = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(result.code, result.stderr).toBe(1);
		expect(existsSync(join(stack.state, 'signal_on_marker_sync'))).toBe(false); // it fired
		expect(result.outcome).toMatchObject({ status: 'rolled_back', detail: 'interrupted' });
		expect(result.env).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, MARKER))).toBe(false);
		const next = runUpdate(stack, ['--version', '7.0.1']);
		expect(next.code, next.stderr).toBe(0);
		expect(next.outcome).toMatchObject({ from: '7.0.0', to: '7.0.1', status: 'green' });
	});

	/**
	 * Review C2#13: a signal between write_pin_marker's mv and its MARKER_OWNED
	 * found an unowned flag: `failed`, the marker left behind and its rollback tag
	 * dropped — every later run refused, every --recover rollback_failed (no tag).
	 */
	test('SIGTERM right after the pin marker is moved into place: the marker adopted, rolled back, the next run is not refused', () => {
		const stack = makeStack({ inject: [TERM_AFTER_MARKER_MV()] });
		const result = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(result.code, result.stderr).toBe(1);
		expect(stack.drill.fired('term_after_marker_mv')).toBe(true); // it fired
		expect(result.outcome).toMatchObject({ status: 'rolled_back', detail: 'interrupted' });
		expect(result.env).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, MARKER))).toBe(false);
		const next = runUpdate(stack, ['--version', '7.0.1']);
		expect(next.code, next.stderr).toBe(0);
		expect(next.outcome).toMatchObject({ from: '7.0.0', to: '7.0.1', status: 'green' });
	});

	/**
	 * settle_pin_marker's keep branch (review 2026-10-30 #9): the rollback failed
	 * BEFORE the pin was back (its re-tag failed), so DEDALO_VERSION still names the
	 * unverified target — the marker must stay for --recover.
	 */
	test('the rollback re-tag fails: rollback_failed, the marker stays, a new run is refused, --recover reconciles', () => {
		const stack = makeStack({ state: { health_1: 'unhealthy', retag_fails: '' } });
		const failed = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(failed.code).toBe(1);
		expect(failed.outcome).toMatchObject({ status: 'rollback_failed', detail: 'unhealthy' });
		expect(failed.env).toBe(repinned(stack, '7.0.1'));
		expect(existsSync(join(stack.dir, MARKER))).toBe(true);
		expect(failed.stderr).toContain('the pin marker stays');
		const again = runUpdate(stack, ['--version', '7.0.2']);
		expect(again.code).toBe(1);
		expect(again.outcome).toMatchObject({ status: 'refused', detail: 'interrupted' });
		expect(again.env).toBe(repinned(stack, '7.0.1'));
		rmSync(join(stack.state, 'retag_fails'));
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code).toBe(1);
		expect(recovered.outcome).toMatchObject({
			from: '7.0.0',
			to: '7.0.1',
			status: 'rolled_back',
			detail: 'interrupted',
		});
		expect(recovered.env).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, MARKER))).toBe(false);
		expectStackHygiene(stack, recovered);
	});

	test('green clears the marker; a signal-free run never leaves one', () => {
		const stack = makeStack();
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(existsSync(join(stack.dir, MARKER))).toBe(false);
	});

	test('SIGKILL (no trap can run): the marker stays; a new run is refused; --recover restores the pin', () => {
		const stack = killedAfterRepin('KILL');
		const killed = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(killed.outcome).toBeNull();
		expect(killed.env).toBe(repinned(stack, '7.0.1'));
		const marker = readFileSync(join(stack.dir, MARKER), 'utf8');
		expect(marker).toContain('from=7.0.0\n');
		expect(marker).toContain('to=7.0.1\n');
		expect(marker).toContain(`request=${REQUEST_ID}\n`);
		// the unverified pin is no baseline: a new run refuses and changes nothing
		const again = runUpdate(stack, ['--version', '7.0.2']);
		expect(again.code).toBe(1);
		expect(again.outcome).toMatchObject({ status: 'refused', detail: 'interrupted' });
		expect(again.env).toBe(repinned(stack, '7.0.1'));
		expect(again.stderr).toContain('--recover');
		// the reconcile: the rollback image back as 7.0.0, re-pinned, recreated
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code).toBe(1);
		expect(recovered.outcome).toMatchObject({
			request_id: REQUEST_ID,
			from: '7.0.0',
			to: '7.0.1',
			status: 'rolled_back',
			detail: 'interrupted',
		});
		expect(recovered.env).toBe(stack.envBefore);
		expect(
			at(
				recovered.calls,
				/^docker tag ghcr\.io\/dedalia-org\/dedalo:rollback-\d{8}T\d{6}Z ghcr\.io\/dedalia-org\/dedalo:7\.0\.0$/,
			),
		).toBeGreaterThan(-1);
		expect(existsSync(join(stack.dir, MARKER))).toBe(false);
		expectStackHygiene(stack, recovered);
		// nothing left to recover: exit 0, no outcome change
		rmSync(join(stack.state, 'outcome.json'));
		const idle = runUpdate(stack, ['--recover']);
		expect(idle.code, idle.stderr).toBe(0);
		expect(idle.outcome).toBeNull();
	});

	/**
	 * Review 2026-10-30 #2: the marker used to be removed only by finish(), AFTER
	 * the prune and the outcome — a SIGKILL there left it while DEDALO_VERSION named
	 * the target, and --recover rolled back a HEALTHY, already-migrated update.
	 * Now the green health check marks it `healthy=1` first; --recover settles that
	 * as green and touches nothing.
	 */
	test('SIGKILL after green, during the cleanup: the marker says healthy; --recover settles green and rolls NOTHING back', () => {
		const stack = makeStack({ state: { signal_on_image_ls: 'KILL' } });
		const killed = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(killed.outcome).toBeNull();
		expect(killed.env).toBe(repinned(stack, '7.0.1'));
		const marker = readFileSync(join(stack.dir, MARKER), 'utf8');
		expect(marker).toContain('to=7.0.1\n');
		expect(marker).toContain('healthy=1\n');
		rmSync(join(stack.state, 'signal_on_image_ls'));
		const before = killed.calls.length;
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.outcome).toMatchObject({
			request_id: REQUEST_ID,
			from: '7.0.0',
			to: '7.0.1',
			status: 'green',
			detail: 'healthy',
		});
		expect(validOutcome(recovered.outcome)).toBe(true);
		// the healthy target stays pinned: no re-tag, no re-pin, no recreation
		expect(recovered.env).toBe(repinned(stack, '7.0.1'));
		expect(
			recovered.calls.slice(before).filter((line) => / up -d |^docker tag /.test(line)),
		).toEqual([]);
		expect(existsSync(join(stack.dir, MARKER))).toBe(false);
		expectStackHygiene(stack, recovered);
		// the confirmed pin is the baseline again: the next update runs from 7.0.1
		const next = runUpdate(stack, ['--version', '7.0.2']);
		expect(next.code, next.stderr).toBe(0);
		expect(next.outcome).toMatchObject({ from: '7.0.1', to: '7.0.2', status: 'green' });
	});

	test('a healthy marker whose pin someone changed by hand: refused, nothing rolled back, the marker stays', () => {
		const stack = makeStack({ state: { signal_on_image_ls: 'KILL' } });
		const before = runUpdate(stack, ['--version', '7.0.1']).calls.length;
		const anchor = markerAnchor(stack);
		writeFileSync(stack.envFile, repinned(stack, '7.0.0'));
		const result = runUpdate(stack, ['--recover']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'rollback_failed', detail: 'interrupted' });
		expect(result.env).toBe(repinned(stack, '7.0.0'));
		expect(existsSync(join(stack.dir, MARKER))).toBe(true);
		expect(result.calls.slice(before).some((line) => / up -d |^docker tag /.test(line))).toBe(
			false,
		);
		// the anchor the later recovery re-tags is kept (review C#10)
		expect(result.calls.slice(before)).not.toContain(`docker rmi ${anchor}`);
	});

	test('--recover refuses a pin someone changed by hand (neither side of the marker): the marker stays', () => {
		const stack = killedAfterRepin('KILL');
		const before = runUpdate(stack, ['--version', '7.0.1']).calls.length;
		const anchor = markerAnchor(stack);
		writeFileSync(stack.envFile, repinned(stack, '7.0.5'));
		const result = runUpdate(stack, ['--recover']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'rollback_failed', detail: 'interrupted' });
		expect(result.env).toBe(repinned(stack, '7.0.5'));
		expect(existsSync(join(stack.dir, MARKER))).toBe(true);
		// the calls log is the stack's: only this run's calls
		expect(result.calls.slice(before).some((line) => / up -d |^docker tag /.test(line))).toBe(
			false,
		);
		// the interrupted update's rollback anchor survives the refusal (review C#10)
		expect(result.calls.slice(before)).not.toContain(`docker rmi ${anchor}`);
	});

	test('--recover refuses an UNREADABLE marker and keeps the rollback anchor it names (review C#10)', () => {
		const stack = killedAfterRepin('KILL');
		const before = runUpdate(stack, ['--version', '7.0.1']).calls.length;
		const anchor = markerAnchor(stack);
		const marker = join(stack.dir, MARKER);
		// one field outside its grammar: the anchor read, the marker refused
		writeFileSync(
			marker,
			readFileSync(marker, 'utf8').replace(/^request=.*$/m, 'request=not-a-request-id'),
		);
		const result = runUpdate(stack, ['--recover']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'rollback_failed', detail: 'interrupted' });
		expect(result.env).toBe(repinned(stack, '7.0.1'));
		expect(existsSync(marker)).toBe(true);
		expect(result.calls.slice(before)).not.toContain(`docker rmi ${anchor}`);
	});

	test('--recover takes no version', () => {
		const stack = makeStack();
		expect(runUpdate(stack, ['--recover', '--version', '7.0.1']).code).toBe(2);
	});

	test('the HOST UPDATER reconciles on its next pass: --recover runs, the outcome is recorded, the pin restored', () => {
		const stack = killedAfterRepin('KILL');
		runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(existsSync(join(stack.dir, MARKER))).toBe(true);
		copyFileSync(
			join(REPO_ROOT, 'deploy', 'dedalo-image-updater.sh'),
			join(stack.dir, 'deploy', 'dedalo-image-updater.sh'),
		);
		const pass = stack.drill.run(['run', '--stack-dir', stack.dir], {
			script: join(stack.dir, 'deploy', 'dedalo-image-updater.sh'),
			as: 'deploy/dedalo-image-updater.sh',
			cwd: stack.dir,
			env: { STUB_STATE: stack.state, ENGINE_BUN: process.execPath, TMPDIR: stack.state },
		});
		const stderr = pass.stderr;
		expect(pass.code, stderr).toBe(0);
		expect(readFileSync(stack.envFile, 'utf8')).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, MARKER))).toBe(false);
		const recorded = JSON.parse(readFileSync(join(stack.state, 'recorded_outcome'), 'utf8'));
		expect(recorded).toMatchObject({
			request_id: REQUEST_ID,
			status: 'rolled_back',
			detail: 'interrupted',
		});
		expect(validOutcome(recorded)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// C25 — the stack file's third-party service pins (owner ruling 2026-11-13).
// ---------------------------------------------------------------------------

const D = (letter: string) => `sha256:${letter.repeat(64)}`;
const PG_PIN = `postgres:18.6@${D('1')}`;
const NGINX_PIN = `nginx:1.31.8-alpine@${D('2')}`;
const MARIADB_PIN = `mariadb:11.8.9@${D('3')}`;
const PGVECTOR_PIN = `pgvector/pgvector:0.8.7-pg18@${D('4')}`;

/** A stack file in the operator stacks' own shape: comments, nested keys, profiles, the product image. */
function pinnedStackFile(pins: Record<string, string> = {}): string {
	const postgres = pins.postgres ?? PG_PIN;
	const nginx = pins.nginx ?? NGINX_PIN;
	const mariadb = pins.mariadb ?? MARIADB_PIN;
	const pgvector = pins.pgvector ?? PGVECTOR_PIN;
	return [
		'# the stack',
		'name: dedalo',
		'',
		'services:',
		'  # --- PostgreSQL ---',
		'  postgres:',
		`    image: ${postgres}`,
		'    restart: unless-stopped',
		'    environment:',
		'      POSTGRES_DB: ${POSTGRES_DB:-dedalo}',
		'  dedalo:',
		'    image: ${DEDALO_IMAGE:-localhost/dedalo}:${DEDALO_VERSION:-local}',
		'    environment:',
		'      image: not-a-service-image',
		'  nginx:',
		`    image: ${nginx}`,
		'  mariadb:',
		`    image: ${mariadb}`,
		'    profiles: ["diffusion"]',
		'  pgvector:',
		`    image: ${pgvector}`,
		'    profiles: ["rag"]',
		'  unpinned:',
		'    image: certbot/certbot',
		'  backup:',
		'    image: ${DEDALO_IMAGE:-localhost/dedalo}:${DEDALO_VERSION:-local}',
		'',
		'volumes:',
		'  pgdata:',
		'',
	].join('\n');
}

/** The running services and their images: `running_<svc>` + `image_<svc>` stub flags. */
function running(images: Record<string, string>): Record<string, string> {
	const flags: Record<string, string> = {};
	for (const [svc, image] of Object.entries(images)) {
		flags[`running_${svc}`] = '';
		flags[`image_${svc}`] = `${image}\n`;
	}
	return flags;
}

/** The script's bash `service_major_of`, run on its own (the function sourced out of the program). */
function bashMajorOf(ref: string): string {
	const script = readFileSync(join(REPO_ROOT, 'deploy', 'dedalo-image-update.sh'), 'utf8');
	const fn = /^service_major_of\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)?.[0];
	if (fn === undefined) throw new Error('service_major_of not found in the script');
	const run = Bun.spawnSync(['bash', '-c', `${fn}\nservice_major_of "$1"`, '_', ref], {
		env: { PATH: '/usr/bin:/bin' },
	});
	return new TextDecoder().decode(run.stdout);
}

describe("the stack file's third-party service pins (C25)", () => {
	test('a service whose running image is not the pin: pulled and recreated alone, AFTER the dump and the engine pull, BEFORE the re-pin; the engine recreation follows', () => {
		const stack = makeStack({
			stackFile: pinnedStackFile(),
			state: running({
				postgres: `postgres:18.5@${D('9')}`,
				nginx: 'nginx:alpine',
				// mariadb runs AT its pin: nothing to do; pgvector is not running (profile off)
				mariadb: MARIADB_PIN,
			}),
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
		expect(result.env).toBe(repinned(stack, '7.0.1'));
		const order = [
			at(result.calls, /exec -T backup .*dedalo-db-backup\.sh --label pre-image-update/),
			at(result.calls, /^docker pull ghcr\.io\/dedalia-org\/dedalo:7\.0\.1$/),
			at(result.calls, new RegExp(`^docker pull ${escapeRegExp(PG_PIN)}$`)),
			at(result.calls, /\[DEDALO_VERSION=7\.0\.0\] up -d --no-build --no-deps postgres$/),
			at(result.calls, new RegExp(`^docker pull ${escapeRegExp(NGINX_PIN)}$`)),
			at(result.calls, /\[DEDALO_VERSION=7\.0\.0\] up -d --no-build --no-deps nginx$/),
			at(result.calls, /\[DEDALO_VERSION=7\.0\.1\] up -d --pull never dedalo backup$/),
		];
		expect(
			order.every((index) => index >= 0),
			result.calls.join('\n'),
		).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		// mariadb (at its pin) and pgvector (not running) are never pulled or recreated
		expect(
			result.calls.filter((line) => /(docker pull|--no-deps).*(mariadb|pgvector)/.test(line)),
		).toEqual([]);
		expect(result.stderr).toContain(
			`reconciling the postgres pin: postgres:18.5@${D('9')} -> ${PG_PIN}`,
		);
		expect(result.stderr).toContain(`reconciling the nginx pin: nginx:alpine -> ${NGINX_PIN}`);
		expectStackHygiene(stack, result, ['postgres', 'nginx']);
	});

	test('every running service at its pin: no service is pulled or recreated (the pre-C25 shape)', () => {
		const stack = makeStack({
			stackFile: pinnedStackFile(),
			state: running({ postgres: PG_PIN, nginx: NGINX_PIN, mariadb: MARIADB_PIN }),
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.calls.filter((line) => /--no-deps/.test(line))).toEqual([]);
		expect(
			result.calls.filter((line) => /^docker pull (postgres|nginx|mariadb)/.test(line)),
		).toEqual([]);
		expectStackHygiene(stack, result);
	});

	for (const [svc, pin, runningImage] of [
		['postgres', `postgres:19.1@${D('5')}`, `postgres:18.6@${D('1')}`],
		['mariadb', `mariadb:12.0.1@${D('6')}`, MARIADB_PIN],
		['pgvector', `pgvector/pgvector:0.8.7-pg19@${D('7')}`, PGVECTOR_PIN],
		// a pre-pin container whose tag spells the same major is reconcilable; one whose tag spells NO major is not
		['postgres', PG_PIN, 'postgres'],
	] as const) {
		test(`${svc} pinned at another MAJOR than the running one (${runningImage} → ${pin}): refused / service_major_mismatch BEFORE the backup — nothing pulled, tagged or re-pinned`, () => {
			const stack = makeStack({
				stackFile: pinnedStackFile({ [svc]: pin }),
				state: running({
					postgres: PG_PIN,
					nginx: NGINX_PIN,
					mariadb: MARIADB_PIN,
					pgvector: PGVECTOR_PIN,
					[svc]: runningImage,
				}),
			});
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.code).toBe(1);
			expect(result.outcome).toMatchObject({ status: 'refused', detail: 'service_major_mismatch' });
			expect(result.env).toBe(stack.envBefore);
			expect(
				result.calls.some(
					(line) =>
						/dedalo-db-backup|docker tag|docker pull|--no-deps/.test(line) || ENGINE_UP.test(line),
				),
			).toBe(false);
			expect(result.stderr).toContain(svc);
			expect(result.stderr).toMatch(
				/A new PostgreSQL, pgvector or MariaDB major|spells no readable major/,
			);
			expectStackHygiene(stack, result);
			// the dry run judges it the same way
			const dry = runUpdate(stack, ['--version', '7.0.1', '--check']);
			expect(dry.code).toBe(1);
			expect(dry.stdout).not.toContain('check: would update');
			expect(dry.stderr).toContain('service_major_mismatch');
		});
	}

	test('a pre-pin container (postgres:18) under a pin of the same major is reconciled; the dry run says so and moves nothing', () => {
		const stack = makeStack({
			stackFile: pinnedStackFile(),
			state: running({ postgres: 'postgres:18', nginx: NGINX_PIN }),
		});
		const dry = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(dry.code, dry.stderr).toBe(0);
		expect(dry.stdout).toContain('check: would update 7.0.0 -> 7.0.1');
		expect(dry.stderr).toContain(`check: would also reconcile postgres: postgres:18 -> ${PG_PIN}`);
		expect(dry.calls.some((line) => /--no-deps|docker pull/.test(line))).toBe(false);
		expect(dry.env).toBe(stack.envBefore);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expectStackHygiene(stack, result, ['postgres']);
	});

	test('a service pin that cannot be pulled, or a service that cannot be recreated: failed / service_pin_failed — nothing re-pinned, the engine untouched', () => {
		for (const flag of ['service_pull_fail', 'service_up_fail']) {
			const stack = makeStack({
				stackFile: pinnedStackFile(),
				state: { ...running({ postgres: 'postgres:18', nginx: NGINX_PIN }), [flag]: '' },
			});
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.code).toBe(1);
			expect(result.outcome).toMatchObject({ status: 'failed', detail: 'service_pin_failed' });
			expect(result.env).toBe(stack.envBefore);
			expect(result.calls.some((line) => ENGINE_UP.test(line))).toBe(false);
			expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
			expectStackHygiene(stack, result, flag === 'service_up_fail' ? ['postgres'] : []);
		}
	});

	test("the bash data-format major equals the installer's (images.ts dataFormatMajorOf), ref by ref", () => {
		const refs = [
			PG_PIN,
			'postgres:18',
			'postgres:19.1-alpine',
			'postgres',
			MARIADB_PIN,
			'mariadb:11',
			PGVECTOR_PIN,
			'pgvector/pgvector:pg18',
			'pgvector/pgvector:0.8.7',
			NGINX_PIN,
			'certbot/certbot:v5.10.0',
			`localhost:5000/postgres:18.6@${D('8')}`,
		];
		for (const ref of refs) expect(bashMajorOf(ref), ref).toBe(dataFormatMajorOf(ref) ?? '');
		expect(bashMajorOf(PG_PIN)).toBe('18');
		expect(bashMajorOf(PGVECTOR_PIN)).toBe('pg18');
		expect(bashMajorOf(MARIADB_PIN)).toBe('11');
	});
});

// RCD-12 — build mode: the checkout MOVES the stack file, so the pins judged are the
// release's (the stack step 9 brings up), never only the ones the checkout replaces.
describe("build mode: the RELEASE's stack file pins are the ones judged (RCD-12)", () => {
	const PG19 = `postgres:19.1@${D('5')}`;
	const MOVED = `postgres:18.7@${D('6')}`;
	const buildStack = (release: string, extra: Record<string, string> = {}): Stack => {
		const current = pinnedStackFile();
		return makeStack({
			mode: 'build',
			image: 'localhost/dedalo',
			stackFile: current,
			state: {
				target_triple: '7.0.1',
				release_stack: release,
				orig_stack: current,
				...running({ postgres: PG_PIN, nginx: NGINX_PIN }),
				...extra,
			},
		});
	};
	const nothingRan = (result: Result): void => {
		expect(
			result.calls.filter(
				(line) =>
					/^docker (build|pull)|--no-deps|^git checkout -q --detach/.test(line) ||
					ENGINE_UP.test(line),
			),
			result.calls.join('\n'),
		).toEqual([]);
	};

	test('the release (in this clone) pins postgres at another MAJOR: refused / service_major_mismatch BEFORE the backup, nothing checked out', () => {
		const stack = buildStack(pinnedStackFile({ postgres: PG19 }));
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'service_major_mismatch' });
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, /dedalo-db-backup|^docker tag/)).toBe(-1);
		nothingRan(result);
		expect(readFileSync(join(stack.dir, 'docker-compose.simple.yml'), 'utf8')).toBe(
			pinnedStackFile(),
		);
		expectStackHygiene(stack, result);
	});

	test('the release arrives only with the fetch: judged AFTER the checkout, BEFORE the build — refused, the checkout and its stack file restored, nothing built, recreated or re-pinned', () => {
		const stack = buildStack(pinnedStackFile({ postgres: PG19 }), { ref_after_fetch: '' });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'service_major_mismatch' });
		expect(result.env).toBe(stack.envBefore);
		expect(result.stderr).toContain(PG19);
		expect(at(result.calls, /^git checkout -q --detach v7\.0\.1$/)).toBeGreaterThan(-1);
		expect(result.calls.filter((line) => line.startsWith('git checkout')).at(-1)).toBe(
			'git checkout -q master',
		);
		expect(
			result.calls.filter((line) => /^docker (build|pull)|--no-deps| up -d /.test(line)),
		).toEqual([]);
		expect(readFileSync(join(stack.dir, 'docker-compose.simple.yml'), 'utf8')).toBe(
			pinnedStackFile(),
		);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
		expectStackHygiene(stack, result);
	});

	test("a same-major pin the RELEASE moves is reconciled from the release's file (after the checkout and build, before the engine recreation)", () => {
		for (const extra of [{}, { ref_after_fetch: '' }] as Record<string, string>[]) {
			const stack = buildStack(pinnedStackFile({ postgres: MOVED }), extra);
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.code, result.stderr).toBe(0);
			expect(result.outcome).toMatchObject({ status: 'green', mode: 'build' });
			const order = [
				at(result.calls, /exec -T backup .*dedalo-db-backup\.sh/),
				at(result.calls, /^git checkout -q --detach v7\.0\.1$/),
				at(result.calls, /^docker build --tag localhost\/dedalo:7\.0\.1 /),
				at(result.calls, new RegExp(`^docker pull ${escapeRegExp(MOVED)}$`)),
				at(result.calls, /\[DEDALO_VERSION=7\.0\.0\] up -d --no-build --no-deps postgres$/),
				at(result.calls, /\[DEDALO_VERSION=7\.0\.1\] up -d --pull never dedalo backup$/),
			];
			expect(
				order.every((index) => index >= 0),
				result.calls.join('\n'),
			).toBe(true);
			expect([...order].sort((a, b) => a - b)).toEqual(order);
			expectStackHygiene(stack, result, ['postgres']);
		}
	}, 15_000);

	test('REAL git: a release commit whose stack file pins postgres 19 over a running 18 — --check and the run both refuse, the checkout never moves', () => {
		const stack = realGitStack({
			stackFile: pinnedStackFile(),
			releaseStackFile: pinnedStackFile({ postgres: PG19 }),
		});
		for (const [name, content] of Object.entries(running({ postgres: PG_PIN, nginx: NGINX_PIN }))) {
			writeFileSync(join(stack.state, name), content);
		}
		const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: stack.dir }).stdout.toString();
		const dry = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(dry.code).toBe(1);
		expect(dry.stderr).toContain('service_major_mismatch');
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'service_major_mismatch' });
		expect(at(result.calls, /dedalo-db-backup|^docker (build|pull|tag)| up -d /)).toBe(-1);
		expect(Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: stack.dir }).stdout.toString()).toBe(
			head,
		);
		expect(readFileSync(join(stack.dir, 'docker-compose.simple.yml'), 'utf8')).toBe(
			pinnedStackFile(),
		);
	});

	test("REAL git: --check lists the release's same-major pin move (not the replaced file's), moving nothing; the run reconciles it", () => {
		const stack = realGitStack({
			stackFile: pinnedStackFile(),
			releaseStackFile: pinnedStackFile({ postgres: MOVED }),
		});
		for (const [name, content] of Object.entries(running({ postgres: PG_PIN, nginx: NGINX_PIN }))) {
			writeFileSync(join(stack.state, name), content);
		}
		const dry = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(dry.code, dry.stderr).toBe(0);
		expect(dry.stderr).toContain(`check: would also reconcile postgres: ${PG_PIN} -> ${MOVED}`);
		expect(dry.calls.some((line) => /--no-deps|docker pull|^git checkout/.test(line))).toBe(false);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.calls).toContain(`docker pull ${MOVED}`);
		expectStackHygiene(stack, result, ['postgres']);
	});
});

/**
 * BUILD MODE NEVER STRANDS THE OPERATOR'S CHECKOUT (RCY-191 / RCY-195). Build mode
 * moves the stack checkout to the release before anything is re-pinned. Every
 * outcome but green must put it back — the BRANCH, not just the commit — and a
 * run that dies where nothing can answer (a KILL) must leave a durable record of
 * where it was, so the NEXT run (or --recover) restores the operator's checkout
 * instead of taking the release commit for it. REAL git, so HEAD and the branch
 * are git's own answer, never the stub's.
 *
 * RED BEFORE THE FIX: a failed pin reconcile, a pin marker / re-pin that could not
 * be written, and a TERM/INT/HUP during the build all left HEAD detached at
 * v7.0.1; after a KILL the next run recorded that release commit as PREV_HEAD
 * (PREV_BRANCH empty) and its rollback detached there.
 */
describe('build mode: every outcome but green puts the operator checkout back (RCY-191, RCY-195)', () => {
	const MOVED = `postgres:18.7@${D('6')}`;
	const CHECKOUT_MARKER = '.dedalo-image-update.checkout';

	/** git's own answer: HEAD's commit, the branch ('' when detached), the stack file. */
	const checkoutOf = (stack: Stack) => {
		const out = (...args: string[]): string =>
			Bun.spawnSync(['git', ...args], {
				cwd: stack.dir,
				env: { PATH: '/usr/bin:/bin', HOME: stack.dir, GIT_CONFIG_NOSYSTEM: '1' },
			})
				.stdout.toString()
				.trim();
		return {
			head: out('rev-parse', 'HEAD'),
			branch: out('symbolic-ref', '-q', '--short', 'HEAD'),
			stackFile: readFileSync(join(stack.dir, 'docker-compose.simple.yml'), 'utf8'),
		};
	};

	/** A REAL-git build stack on branch master whose release moves a same-major postgres pin. */
	const operatorStack = (flags: Record<string, string> = {}): Stack => {
		const stack = realGitStack({
			stackFile: pinnedStackFile(),
			releaseStackFile: pinnedStackFile({ postgres: MOVED }),
		});
		const state = { ...running({ postgres: PG_PIN, nginx: NGINX_PIN }), ...flags };
		for (const [name, content] of Object.entries(state)) {
			writeFileSync(join(stack.state, name), content);
		}
		return stack;
	};

	/** The rollback tag this run anchored (the `docker tag <running image> <ref>` call). */
	/**
	 * The rollback anchor this run tagged. Throws when none was tagged or its shape
	 * moved (review C7a R3 #9): a '' needle made `not.toContain('docker rmi ')` vacuous.
	 */
	const anchorOf = (result: Result): string => {
		const tag = result.calls.find((line) => line.startsWith(`docker tag ${IMAGE_ID} `));
		const anchor = tag?.split(' ')[3] ?? '';
		if (!/^localhost\/dedalo:rollback-\d{8}T\d{6}Z$/.test(anchor))
			throw new Error(`no rollback anchor tagged (docker tag ${IMAGE_ID} …): ${tag ?? 'none'}`);
		return anchor;
	};

	const expectPutBack = (
		stack: Stack,
		result: Result,
		before: ReturnType<typeof checkoutOf>,
	): void => {
		expect(checkoutOf(stack), result.stderr).toEqual(before);
		expect(before.branch).toBe('master');
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
		expect(existsSync(join(stack.dir, BUILD_CONTEXT))).toBe(false);
		expect(result.env).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.lock'))).toBe(false);
	};

	test('the release pin cannot be pulled after the checkout: failed / service_pin_failed, HEAD + branch back, the rollback tag dropped', () => {
		const stack = operatorStack({ service_pull_fail: '' });
		const before = checkoutOf(stack);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'service_pin_failed' });
		// the failure really came after the checkout and the build (the RCY-191 window)
		expect(at(result.calls, /^docker build /)).toBeGreaterThan(-1);
		expect(result.calls).toContain(`docker pull ${MOVED}`);
		expectPutBack(stack, result, before);
		const anchor = anchorOf(result);
		expect(anchor).toMatch(/^localhost\/dedalo:rollback-\d{8}T\d{6}Z$/);
		expect(result.calls).toContain(`docker rmi ${anchor}`);
		expectStackHygiene(stack, result);
	});

	/** The verdict lines a run printed (finish's `say "$VERDICT ($detail): …"`). */
	const verdicts = (result: Result): string[] =>
		result.stderr
			.split('\n')
			.filter((line) =>
				/^== image-update: (GREEN|FAILED|ROLLED BACK|ROLLBACK FAILED) \(/.test(line),
			);

	// Review C7a R3 #13: a signal inside finish()'s settlement (FINISHING) lets it finish —
	// never a rollback of a release already judged healthy, never a second finish.
	test("SIGTERM during a GREEN run's final settlement: still green, ONE verdict, nothing rolled back", () => {
		const stack = operatorStack({ signal_on_dir_sync: 'TERM' });
		const result = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(existsSync(join(stack.state, 'signal_on_dir_sync'))).toBe(false); // it fired
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green' });
		// (a green run ignores signals from the confirmation on — `trap ''` — before finish)
		expect(verdicts(result)).toHaveLength(1);
		expect(result.env).toBe(repinned(stack, '7.0.1'));
		expect(result.calls).not.toContain(`docker rmi ${anchorOf(result)}`);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
	});

	test("SIGTERM during a FAILED run's settlement (the checkout put back): failed with ITS detail, ONE verdict", () => {
		const stack = operatorStack({ service_pull_fail: '', signal_on_dir_sync: 'TERM' });
		const before = checkoutOf(stack);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(existsSync(join(stack.state, 'signal_on_dir_sync'))).toBe(false); // it fired
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'service_pin_failed' });
		expect(verdicts(result)).toHaveLength(1);
		expect(result.stderr).toContain(
			'during the rollback or the final settlement — letting it finish',
		);
		expectPutBack(stack, result, before);
	});

	test('the pin marker, or the re-pin itself, cannot be written: failed, HEAD + branch back', () => {
		for (const flag of ['mktemp_fail_pin', 'mktemp_fail_env']) {
			const stack = operatorStack({ [flag]: '' });
			const before = checkoutOf(stack);
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect({ flag, code: result.code }).toEqual({ flag, code: 1 });
			expect(result.outcome).toMatchObject({ status: 'failed', detail: 'pull_failed' });
			expect(result.calls.some((line) => ENGINE_UP.test(line))).toBe(false);
			expectPutBack(stack, result, before);
		}
	});

	for (const signal of ['TERM', 'INT', 'HUP']) {
		test(`SIG${signal} during the build: failed / interrupted, HEAD + branch back, nothing re-pinned, the rollback tag dropped`, () => {
			const stack = operatorStack({ signal_on_build: signal });
			const before = checkoutOf(stack);
			const result = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
			expect(existsSync(join(stack.state, 'signal_on_build'))).toBe(false); // it fired
			expect(result.code, result.stderr).toBe(1);
			expect(result.outcome).toMatchObject({
				request_id: REQUEST_ID,
				status: 'failed',
				detail: 'interrupted',
			});
			expect(result.calls.some((line) => / up -d /.test(line))).toBe(false);
			expectPutBack(stack, result, before);
			expect(result.calls).toContain(`docker rmi ${anchorOf(result)}`);
			expectStackHygiene(stack, result);
		});
	}

	test('KILLED during the build: the checkout marker survives; the NEXT run puts the branch back first, and its rollback lands on the branch, not the release', () => {
		const stack = operatorStack({ signal_on_build: 'KILL' });
		const before = checkoutOf(stack);
		const killed = runUpdate(stack, ['--version', '7.0.1']);
		expect(killed.code).not.toBe(0);
		expect(killed.outcome).toBeNull();
		// what the dead run left: the release checked out, detached, and the marker naming the branch
		expect(checkoutOf(stack).branch).toBe('');
		expect(checkoutOf(stack).head).not.toBe(before.head);
		const marker = readFileSync(join(stack.dir, CHECKOUT_MARKER), 'utf8');
		expect(marker).toContain(`prev_head=${before.head}\n`);
		expect(marker).toContain('prev_branch=master\n');
		// the next run (the release health-checks red, so it rolls back)
		writeFileSync(join(stack.state, 'health_1'), 'unhealthy');
		const next = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(next.stderr).toContain('putting the checkout back on master first');
		expect(next.outcome).toMatchObject({ status: 'rolled_back', detail: 'unhealthy' });
		expect(next.calls).toContain(`docker rmi ${anchorOf(killed)}`);
		expectPutBack(stack, next, before);
	});

	test('KILLED during the build: --recover (the host updater next pass) puts the branch back, no outcome, exit 0', () => {
		const stack = operatorStack({ signal_on_build: 'KILL' });
		const before = checkoutOf(stack);
		runUpdate(stack, ['--version', '7.0.1']);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(true);
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.outcome).toBeNull();
		expectPutBack(stack, recovered, before);
		// and the stack is a plain baseline again: the next run goes green from the branch
		const next = runUpdate(stack, ['--version', '7.0.1']);
		expect(next.code, next.stderr).toBe(0);
		expect(next.outcome).toMatchObject({ from: '7.0.0', to: '7.0.1', status: 'green' });
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
	});

	/**
	 * Review C#5/#13: the HOST UPDATER's step 2b (reconcile_checkout) — its next
	 * pass after a build killed before the re-pin runs `--recover`, which puts the
	 * branch back. The REAL updater, copied into the stack like the U-20 leg.
	 */
	const runPass = (stack: Stack) => {
		copyFileSync(
			join(REPO_ROOT, 'deploy', 'dedalo-image-updater.sh'),
			join(stack.dir, 'deploy', 'dedalo-image-updater.sh'),
		);
		const pass = stack.drill.run(['run', '--stack-dir', stack.dir], {
			script: join(stack.dir, 'deploy', 'dedalo-image-updater.sh'),
			as: 'deploy/dedalo-image-updater.sh',
			cwd: stack.dir,
			env: { STUB_STATE: stack.state, ENGINE_BUN: process.execPath, TMPDIR: stack.state },
		});
		return { code: pass.code, stderr: pass.stderr };
	};
	const STEP_2B = 'an image build was interrupted before it re-pinned';

	test("KILLED during the build: the HOST UPDATER's next pass puts the branch back (step 2b), records nothing, exits 0", () => {
		const stack = operatorStack({ signal_on_build: 'KILL' });
		const before = checkoutOf(stack);
		runUpdate(stack, ['--version', '7.0.1']);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(true);
		expect(checkoutOf(stack).branch).toBe('');
		const pass = runPass(stack);
		expect(pass.code, pass.stderr).toBe(0);
		expect(pass.stderr).toContain(STEP_2B);
		expect(checkoutOf(stack)).toEqual(before);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		// the pin never moved: no outcome to record
		expect(existsSync(join(stack.state, 'recorded_outcome'))).toBe(false);
		expect(readFileSync(stack.envFile, 'utf8')).toBe(stack.envBefore);
	});

	test('KILLED after the re-pin (both markers): the pin reconcile rolls back AND puts the branch back; step 2b does not run --recover again', () => {
		const stack = operatorStack({ signal_on_up_1: 'KILL' });
		const before = checkoutOf(stack);
		runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(true);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(true);
		const pass = runPass(stack);
		expect(pass.code, pass.stderr).toBe(0);
		expect(pass.stderr).not.toContain(STEP_2B);
		expect(checkoutOf(stack)).toEqual(before);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		expect(readFileSync(stack.envFile, 'utf8')).toBe(stack.envBefore);
		const recorded = JSON.parse(readFileSync(join(stack.state, 'recorded_outcome'), 'utf8'));
		expect(recorded).toMatchObject({
			request_id: REQUEST_ID,
			status: 'rolled_back',
			detail: 'interrupted',
		});
	});

	test("both markers and a pin marker --recover refuses: step 2b leaves the checkout to the pin marker's next recovery (never a second --recover in the pass)", () => {
		const stack = operatorStack({ signal_on_up_1: 'KILL' });
		runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		const pin = join(stack.dir, '.dedalo-image-update.pin');
		writeFileSync(
			pin,
			readFileSync(pin, 'utf8').replace(/^request=.*$/m, 'request=not-a-request-id'),
		);
		const pass = runPass(stack);
		expect(pass.code, pass.stderr).toBe(0);
		expect(pass.stderr).toContain('rolling it back');
		expect(pass.stderr).not.toContain(STEP_2B);
		expect(existsSync(pin)).toBe(true);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(true);
	});

	test('a checkout marker --recover cannot settle (unreadable): the pass says so, leaves the marker, exits 0', () => {
		const stack = operatorStack({ signal_on_build: 'KILL' });
		runUpdate(stack, ['--version', '7.0.1']);
		const marker = join(stack.dir, CHECKOUT_MARKER);
		writeFileSync(
			marker,
			readFileSync(marker, 'utf8').replace(/^prev_head=.*$/m, 'prev_head=not a ref'),
		);
		const pass = runPass(stack);
		expect(pass.code, pass.stderr).toBe(0);
		expect(pass.stderr).toContain(STEP_2B);
		expect(pass.stderr).toContain('the marker is left for the next pass');
		expect(existsSync(marker)).toBe(true);
	});

	/**
	 * Review C2#11: a GREEN build whose checkout marker outlived its pin marker
	 * (killed between the two removals, or in mark_pin_healthy's fallback) read as
	 * "interrupted before the re-pin": --recover put the operator's branch back
	 * under the live release and dropped its rollback anchor.
	 */
	test('a checkout marker whose target IS the pin (no pin marker): --recover keeps the release checkout and the anchor, drops the marker', () => {
		const stack = operatorStack();
		const before = checkoutOf(stack);
		const green = runUpdate(stack, ['--version', '7.0.1']);
		expect(green.code, green.stderr).toBe(0);
		const release = checkoutOf(stack);
		expect(release.branch).toBe('');
		const anchor = anchorOf(green);
		expect(anchor).toMatch(/:rollback-\d{8}T\d{6}Z$/);
		// the state a lost marker removal leaves: the green run's own checkout marker
		writeFileSync(
			join(stack.dir, CHECKOUT_MARKER),
			`prev_head=${before.head}\nprev_branch=master\nrollback=${anchor}\nfrom=7.0.0\nto=7.0.1\n`,
		);
		rmSync(join(stack.state, 'outcome.json'));
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.outcome).toBeNull();
		expect(checkoutOf(stack)).toEqual(release);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		expect(recovered.calls.slice(green.calls.length)).not.toContain(`docker rmi ${anchor}`);
		expect(recovered.env).toBe(repinned(stack, '7.0.1'));
	});

	test('a green build KILLED at the first durable marker removal: the checkout marker went FIRST; --recover settles green on the release', () => {
		const stack = operatorStack({ kill_on_dir_sync: '' });
		const killed = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(existsSync(join(stack.state, 'kill_on_dir_sync'))).toBe(false); // it fired
		const release = checkoutOf(stack);
		expect(release.branch).toBe('');
		// what survives the kill: the healthy pin marker, never a lone checkout marker
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		expect(readFileSync(join(stack.dir, '.dedalo-image-update.pin'), 'utf8')).toContain(
			'healthy=1\n',
		);
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
		expect(checkoutOf(stack)).toEqual(release);
		expect(killed.env).toBe(repinned(stack, '7.0.1'));
	});

	test('--recover with a checkout marker AND a previous site it cannot serve: the checkout goes back FIRST, the site failure does not block it (review 3 #9)', () => {
		const stack = operatorStack({ signal_on_build: 'KILL' });
		const before = checkoutOf(stack);
		runUpdate(stack, ['--version', '7.0.1']);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(true);
		// a site the dead run had replaced, its nginx that cannot be recreated now
		const site = 'deploy/nginx.docker.generated.conf';
		mkdirSync(join(stack.dir, 'deploy'), { recursive: true });
		writeFileSync(join(stack.dir, site), '# the new site\n');
		writeFileSync(join(stack.dir, `${site}.pre-update`), '# the previous site\n');
		writeFileSync(join(stack.state, 'nginx_up_fail'), '');
		rmSync(join(stack.state, 'signal_on_build'), { force: true });
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code).not.toBe(0);
		expect(recovered.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		expect(checkoutOf(stack)).toEqual(before);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		// the copy kept for the next pass
		expect(existsSync(join(stack.dir, `${site}.pre-update`))).toBe(true);
	});

	/** A build killed mid-run, its marker replaced by `marker`, a site it had replaced beside it. */
	const refusedCheckout = (
		marker: (real: string) => string,
		flags: Record<string, string> = {},
	) => {
		const stack = operatorStack({ signal_on_build: 'KILL' });
		const before = checkoutOf(stack);
		const killed = runUpdate(stack, ['--version', '7.0.1']);
		const real = readFileSync(join(stack.dir, CHECKOUT_MARKER), 'utf8');
		writeFileSync(join(stack.dir, CHECKOUT_MARKER), marker(real));
		const site = 'deploy/nginx.docker.generated.conf';
		mkdirSync(join(stack.dir, 'deploy'), { recursive: true });
		writeFileSync(join(stack.dir, site), '# the new site\n');
		writeFileSync(join(stack.dir, `${site}.pre-update`), '# the previous site\n');
		for (const [name, content] of Object.entries(flags))
			writeFileSync(join(stack.state, name), content);
		return { stack, before, killed, real, site, prev: `${site}.pre-update` };
	};

	for (const [why, marker, said] of [
		['unreadable', () => 'garbage\n', 'is unreadable'],
		[
			'not where it says',
			(real: string) =>
				real
					.replace(/^prev_head=.*$/m, `prev_head=${'f'.repeat(40)}`)
					.replace(/^prev_branch=.*$/m, 'prev_branch='),
			'is not where',
		],
	] as const) {
		test(`--recover, a checkout it cannot put back (${why}) AND an interrupted site: the site's bytes back, nginx NOT recreated under the release, the copy kept, then the refusal (review 4 #4, review 5 #2 #4)`, () => {
			const { stack, killed, site, prev } = refusedCheckout(marker);
			const recovered = runUpdate(stack, ['--recover']);
			expect(recovered.code).toBe(1);
			expect(recovered.outcome).toMatchObject({ status: 'refused', detail: 'interrupted' });
			expect(recovered.stderr).toContain(said);
			expect(recovered.stderr).toContain("the previous site's bytes are back");
			expect(readFileSync(join(stack.dir, site), 'utf8')).toBe('# the previous site\n');
			expect(readFileSync(join(stack.dir, prev), 'utf8')).toBe('# the previous site\n');
			expect(
				recovered.calls.slice(killed.calls.length).filter((line) => NGINX_RECREATE.test(line)),
			).toEqual([]);
			expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(true);
		});
	}

	test("… and the pass that puts the checkout back recreates nginx on the previous site under the operator's stack file, then drops the copy (review 5 #4)", () => {
		const { stack, before, real, site, prev } = refusedCheckout(() => 'garbage\n');
		const refused = runUpdate(stack, ['--recover']);
		expect(refused.code).toBe(1);
		// the operator fixes the marker; the next pass
		writeFileSync(join(stack.dir, CHECKOUT_MARKER), real);
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(checkoutOf(stack)).toEqual(before);
		expect(readFileSync(join(stack.dir, site), 'utf8')).toBe('# the previous site\n');
		expect(existsSync(join(stack.dir, prev))).toBe(false);
		const served = recovered.calls
			.slice(refused.calls.length)
			.filter((line) => NGINX_RECREATE.test(line));
		expect(served).toHaveLength(1);
	});

	test('--recover, a refused checkout AND a site whose bytes cannot be copied back: exit 1 (never 3 — the checkout is not settled), the copy and the marker kept (review 5 #1 #6)', () => {
		const { stack, site, prev } = refusedCheckout(() => 'garbage\n');
		stack.drill.inject(COPY_BACK_FAILS());
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code).toBe(1);
		expect(recovered.outcome).toMatchObject({ status: 'refused', detail: 'interrupted' });
		expect(recovered.stderr).toContain('is unreadable');
		expect(recovered.stderr).toContain(`could not copy ${prev} back`);
		expect(readFileSync(join(stack.dir, site), 'utf8')).toBe('# the new site\n');
		expect(readFileSync(join(stack.dir, prev), 'utf8')).toBe('# the previous site\n');
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(true);
	});

	test('--recover: the checkout back, only the site failed — exit 3, the host updater says which (review 4 #5)', () => {
		const stack = operatorStack({ signal_on_build: 'KILL' });
		const before = checkoutOf(stack);
		runUpdate(stack, ['--version', '7.0.1']);
		const site = 'deploy/nginx.docker.generated.conf';
		mkdirSync(join(stack.dir, 'deploy'), { recursive: true });
		writeFileSync(join(stack.dir, site), '# the new site\n');
		writeFileSync(join(stack.dir, `${site}.pre-update`), '# the previous site\n');
		writeFileSync(join(stack.state, 'nginx_up_fail_always'), '');
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code).toBe(3);
		expect(checkoutOf(stack)).toEqual(before);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
	});

	test("mark_pin_healthy's fallback (healthy=1 cannot be written), then KILLED: no lone checkout marker; the release checkout stays", () => {
		const stack = operatorStack({ mktemp_fail_healthy: '', signal_on_image_ls: 'KILL' });
		const killed = runUpdate(stack, ['--version', '7.0.1']);
		expect(killed.outcome).toBeNull();
		expect(killed.stderr).toContain('could not mark');
		const release = checkoutOf(stack);
		expect(release.branch).toBe('');
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		rmSync(join(stack.state, 'signal_on_image_ls'));
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(checkoutOf(stack)).toEqual(release);
	});

	test('green keeps the release checkout and leaves no marker', () => {
		const stack = operatorStack();
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(checkoutOf(stack).branch).toBe('');
		expect(existsSync(join(stack.dir, CHECKOUT_MARKER))).toBe(false);
		// the anchor of a green run is the rollback point: kept
		expect(result.calls).not.toContain(`docker rmi ${anchorOf(result)}`);
	});
});

describe('the backup', () => {
	test('required: refused when the backup service is not running — nothing anchored, pulled or pinned', () => {
		const stack = makeStack({ state: { running_backup: '' } });
		rmSync(join(stack.state, 'running_backup'));
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({
			status: 'refused',
			detail: 'backup_failed',
			backup: null,
		});
		expect(at(result.calls, /^docker (tag|pull)/)).toBe(-1);
		expect(result.env).toBe(stack.envBefore);
		// RDA-750: the dry run gives the same refusal and exit, unless the backup is waived.
		const dry = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(dry.code).toBe(result.code);
		expect(dry.code).not.toBe(0);
		expect(dry.stderr).toContain('the backup service is not running');
		expect(dry.stdout).not.toContain('would update');
		const waived = runUpdate(stack, ['--version', '7.0.1', '--check', '--no-backup']);
		expect(waived.code, waived.stderr).toBe(0);
		expect(waived.stdout).toContain('would update');
	});

	test('a backup that fails: failed/backup_failed, nothing changed', () => {
		const stack = makeStack({ state: { backup_fail: '' } });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'backup_failed' });
		expect(at(result.calls, /^docker (tag|pull)/)).toBe(-1);
	});

	test('--no-backup waives it: green, backup null, no backup exec at all', () => {
		const stack = makeStack();
		rmSync(join(stack.state, 'running_backup'));
		const result = runUpdate(stack, ['--version', '7.0.1', '--no-backup']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', backup: null });
		expect(at(result.calls, /exec -T backup/)).toBe(-1);
	});
});

// ---------------------------------------------------------------------------
// The local release tag after a run that did not re-pin (RDA-321, RDA-368): docker pull
// and docker build MOVE it, and compose starts whatever it names.
// ---------------------------------------------------------------------------

/** What a local tag names once these docker calls ran: an image id, 'NEW', or nothing. */
function imageBehind(calls: readonly string[], tag: string, start: string | null): string | null {
	const names = new Map<string, string | null>([[tag, start]]);
	for (const call of calls) {
		const [program, verb, ...args] = call.split(' ');
		if (program !== 'docker') continue;
		const last = args.at(-1) as string;
		if (verb === 'tag') names.set(last, names.get(args[0] as string) ?? (args[0] as string));
		if (verb === 'pull') names.set(last, 'NEW');
		if (verb === 'build') {
			const flag = args.findIndex((arg) => arg === '--tag' || arg === '-t');
			if (flag === -1) throw new Error(`a build whose tag this model cannot read: ${call}`);
			names.set(args[flag + 1] as string, 'NEW');
		}
		if (verb === 'rmi') names.delete(last);
	}
	return names.get(tag) ?? null;
}

describe('a run that did not re-pin leaves no tag on an image nobody checked', () => {
	const REPO = 'ghcr.io/dedalia-org/dedalo';
	const endings: Record<string, Situation> = {
		'SIGTERM during the pull': { state: { signal_on_pull: 'TERM' } },
		'SIGINT during cosign': { state: { signal_on_cosign: 'INT' } },
		'cosign refuses': { state: { cosign_code: '1' } },
		'cosign is not installed': { cosign: false },
	};

	for (const [ending, situation] of Object.entries(endings)) {
		test(`${ending}: the pinned tag names the running image (same version), a newer one's tag is gone`, () => {
			for (const target of ['7.0.0', '7.0.1']) {
				const stack = makeStack({ ...situation, verify: 'cosign' });
				const result = runUpdate(stack, ['--version', target, '--skip-version-check']);
				expect(result.outcome?.status, result.stderr).toBe('failed');
				expect(result.env).toBe(stack.envBefore);
				expect(result.calls).toContain(`docker pull ${REPO}:${target}`);
				const pinned = `${REPO}:7.0.0`;
				expect({ target, image: imageBehind(result.calls, pinned, IMAGE_ID) }).toEqual({
					target,
					image: IMAGE_ID,
				});
				if (target !== '7.0.0')
					expect(imageBehind(result.calls, `${REPO}:${target}`, null)).toBeNull();
				expectStackHygiene(stack, result);
			}
		});
	}

	const afterTheImage: Record<string, Situation> = {
		'a service pin that cannot be pulled': {
			stackFile: `services:\n  postgres:\n    image: postgres:18.7@${D('6')}\n`,
			state: {
				...running({ postgres: `postgres:18.7@${D('5')}` }),
				service_pull_fail: '',
			},
		},
		'a pin marker that cannot be written': { state: { mktemp_fail_pin: '' } },
	};
	for (const [ending, situation] of Object.entries(afterTheImage)) {
		test(`the pinned version again, then ${ending}: failed, and the pinned tag names the running image`, () => {
			const stack = makeStack(situation);
			const result = runUpdate(stack, ['--version', '7.0.0', '--skip-version-check']);
			expect(result.outcome?.status, result.stderr).toBe('failed');
			expect(result.calls).toContain(`docker pull ${REPO}:7.0.0`);
			expect(imageBehind(result.calls, `${REPO}:7.0.0`, IMAGE_ID)).toBe(IMAGE_ID);
			expect(result.calls.some((line) => /^docker rmi .*:rollback-/.test(line))).toBe(true);
			expectStackHygiene(stack, result);
		});
	}

	// build mode MOVES the pinned tag too: the same promise, whatever ends the run (RDA-1601)
	const LOCAL = 'localhost/dedalo:7.0.0';
	const builtOver = (state: Record<string, string>): Situation => ({
		...(afterTheImage['a service pin that cannot be pulled'] as Situation),
		mode: 'build',
		image: 'localhost/dedalo',
		state: {
			...running({ postgres: `postgres:18.7@${D('5')}` }),
			target_triple: '7.0.0',
			...state,
		},
	});
	const built = (calls: readonly string[]): boolean =>
		calls.some((line) => line.startsWith(`docker build --tag ${LOCAL} `));

	for (const [ending, state] of [
		['a service pin that cannot be pulled', { service_pull_fail: '' }],
		['SIGTERM during the build', { signal_on_build: 'TERM' }],
	] as const) {
		test(`the pinned version BUILT again, then ${ending}: failed, and the pinned tag names the running image`, () => {
			const stack = makeStack(builtOver(state));
			const result = runUpdate(stack, ['--version', '7.0.0', '--skip-version-check']);
			expect(result.outcome?.status, result.stderr).toBe('failed');
			expect(built(result.calls), result.calls.join('\n')).toBe(true);
			expect(imageBehind(result.calls, LOCAL, IMAGE_ID)).toBe(IMAGE_ID);
		});
	}

	test('the pinned version BUILT again and KILLED: --recover puts the pinned tag back on the running image', () => {
		const stack = makeStack(builtOver({ signal_on_build: 'KILL' }));
		const killed = runUpdate(stack, ['--version', '7.0.0', '--skip-version-check']);
		expect(killed.outcome).toBeNull();
		expect(built(killed.calls)).toBe(true);
		expect(imageBehind(killed.calls, LOCAL, IMAGE_ID)).toBe('NEW');
		const recovered = runUpdate(stack, ['--recover']);
		expect(imageBehind(recovered.calls, LOCAL, IMAGE_ID), recovered.stderr).toBe(IMAGE_ID);
		expect(recovered.calls.some((line) => /^docker rmi .*:rollback-/.test(line))).toBe(true);
	});

	test('the pinned tag cannot be put back: the rollback tag stays, and the run says the command', () => {
		const stack = makeStack({ state: { mktemp_fail_pin: '', retag_fails: '' } });
		const result = runUpdate(stack, ['--version', '7.0.0', '--skip-version-check']);
		expect(result.outcome?.status).toBe('failed');
		expect(result.calls.some((line) => /^docker rmi .*:rollback-/.test(line))).toBe(false);
		expect(result.stderr).toMatch(
			/run: docker tag ghcr\.io\/dedalia-org\/dedalo:rollback-\S+ ghcr\.io\/dedalia-org\/dedalo:7\.0\.0/,
		);
	});
});

describe('refusals before anything changes', () => {
	const unchanged = (stack: Stack, result: Result): void => {
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, /^docker (tag|pull)|exec -T backup| up /)).toBe(-1);
		expectStackHygiene(stack, result);
	};

	test('grammar: not a version → version_refused', () => {
		for (const bad of [
			'7.0',
			'v7.0.1',
			'7.0.1-pre.1',
			'7.0.1-beta',
			'07.0.1',
			'7.0.1.dev',
			'latest',
		]) {
			const stack = makeStack();
			const result = runUpdate(stack, ['--version', bad]);
			expect({ bad, outcome: result.outcome?.detail }).toEqual({ bad, outcome: 'version_refused' });
			unchanged(stack, result);
		}
	});

	test('downgrade and same version refused; a -dev version is refused as a nightly image', () => {
		// an older data version is a downgrade; the pinned release again is same_version
		const older = makeStack();
		const olderResult = runUpdate(older, ['--version', '6.9.9']);
		expect({ target: '6.9.9', detail: olderResult.outcome?.detail }).toEqual({
			target: '6.9.9',
			detail: 'downgrade_refused',
		});
		unchanged(older, olderResult);
		const same = makeStack();
		const sameResult = runUpdate(same, ['--version', '7.0.0']);
		expect({ target: '7.0.0', detail: sameResult.outcome?.detail }).toEqual({
			target: '7.0.0',
			detail: 'same_version',
		});
		unchanged(same, sameResult);
		// a developer build of the NEXT triple is no image: refused, and nothing is repinned
		const dev = makeStack();
		const result = runUpdate(dev, ['--version', '7.0.1-dev']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(result.env).toBe(dev.envBefore);
	});

	test('the engine refuses the walk (exit 3): version_refused, with its reason', () => {
		const stack = makeStack({ state: { check_code: '3', check_out: 'version_skip\n' } });
		const result = runUpdate(stack, ['--version', '7.0.2']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		expect(result.stderr).toContain('version_skip');
		unchanged(stack, result);
		// --skip-version-check does NOT override a refusal.
		const skipped = makeStack({ state: { check_code: '3', check_out: 'version_skip\n' } });
		expect(runUpdate(skipped, ['--version', '7.0.2', '--skip-version-check']).outcome?.detail).toBe(
			'version_refused',
		);
	});

	test('the check is unavailable (any other exit): refused unless --skip-version-check', () => {
		const stack = makeStack({ state: { check_code: '127' } });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'version_refused' });
		unchanged(stack, result);
		const waived = makeStack({ state: { check_code: '127' } });
		expect(runUpdate(waived, ['--version', '7.0.1', '--skip-version-check']).outcome?.status).toBe(
			'green',
		);
	});

	test('the engine is not running: not_running', () => {
		const stack = makeStack();
		rmSync(join(stack.state, 'running_dedalo'));
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'not_running' });
		unchanged(stack, result);
	});

	test('an incomplete .dedalo.env: env_incomplete, and the exact lines to add', () => {
		// The checkout is AT the beta tag (version.ts 7.0.0): the suggested pin is the image
		// tag of its release identity, never the bare data version (C3i-F1).
		const stack = makeStack({
			envText: 'POSTGRES_PASSWORD=x\nDEDALO_NGINX_CONF=nginx.simple.conf\nDEDALO_IMAGE=bad"image\n',
			state: { describe: 'v7.0.0-beta.6' },
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({
			status: 'refused',
			detail: 'env_incomplete',
			mode: null,
			image: '',
		});
		for (const line of [
			'DEDALO_COMPOSE_FILE=docker-compose.simple.yml',
			'DEDALO_IMAGE=localhost/dedalo',
			'DEDALO_VERSION=7.0.0-beta.6',
			'DEDALO_IMAGE_MODE=build',
			'DEDALO_IMAGE_VERIFY=none',
		]) {
			// A bare line of its own — no indentation, no inline comment — so pasting it
			// verbatim gives a line compose and the updater read identically.
			expect(result.stderr.split('\n')).toContain(line);
		}
		// nothing but the read-only question to git (which tag is this checkout at?)
		expect(
			result.calls.filter((call) => !/ describe --exact-match --match v\[0-9\]\* HEAD$/.test(call)),
		).toEqual([]);
		expect(result.calls.length).toBe(1);
		// an untagged (development) checkout has no image tag to suggest: a placeholder, never -dev
		const untagged = makeStack({ envText: 'POSTGRES_PASSWORD=x\n', state: { describe: '' } });
		expect(runUpdate(untagged, ['--version', '7.0.1']).stderr.split('\n')).toContain(
			'DEDALO_VERSION=<the release or prerelease this installation runs>',
		);
		expect(outcomeViolations(result.outcome)).toEqual([]);
	});

	test('one run at a time: a live holder refuses (locked); a dead holder is taken over', () => {
		const held = makeStack();
		mkdirSync(join(held.dir, '.dedalo-image-update.lock'));
		writeFileSync(join(held.dir, '.dedalo-image-update.lock', 'pid'), `${process.pid}\n`);
		const result = runUpdate(held, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'locked' });
		expect(result.calls).toEqual([]);
		// The refused run did not remove the holder's lock.
		expect(existsSync(join(held.dir, '.dedalo-image-update.lock', 'pid'))).toBe(true);

		const stale = makeStack();
		mkdirSync(join(stale.dir, '.dedalo-image-update.lock'));
		writeFileSync(join(stale.dir, '.dedalo-image-update.lock', 'pid'), '999999\n');
		expect(runUpdate(stale, ['--version', '7.0.1']).outcome?.status).toBe('green');
		// …and a finished run leaves no lock behind.
		expect(existsSync(join(stale.dir, '.dedalo-image-update.lock'))).toBe(false);
	});

	test('usage errors exit 2 and write no outcome; a request id must be a UUID', () => {
		for (const args of [
			[],
			['--version'],
			['--version', '7.0.1', '--request-id', 'x"y'],
			['--mode', 'pull'],
			['--version', '7.0.1', '--health-timeout', '0'],
		]) {
			const stack = makeStack();
			const result = runUpdate(stack, args);
			expect({ args, code: result.code }).toEqual({ args, code: 2 });
			expect(result.outcome).toBeNull();
			expect(result.calls).toEqual([]);
		}
	});
});

describe('the refusal hint (F6): printed only for a stack pinned at a bare X.Y.Z', () => {
	test('a beta.7 pin asked for beta.6: refused, exit 1, and NO --skip-version-check hint (it does not apply)', () => {
		const stack = makeStack({ pinned: '7.0.0-beta.7' });
		const result = runUpdate(stack, ['--version', '7.0.0-beta.6']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'downgrade_refused' });
		expect(result.stderr).toContain('comes before the pinned 7.0.0-beta.7');
		expect(result.stderr).not.toContain('--skip-version-check');
		expect(result.env).toBe(stack.envBefore);
	});

	test('the same beta.7 pin asked for itself: refused as same_version, without the hint too', () => {
		const stack = makeStack({ pinned: '7.0.0-beta.7' });
		const result = runUpdate(stack, ['--version', '7.0.0-beta.7']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'same_version' });
		expect(result.stderr).not.toContain('--skip-version-check');
	});

	test('a bare X.Y.Z pin (the beta built before beta.7) keeps the hint: that is the stack it is for', () => {
		// the same data version stepped back to a prerelease: the Q4 case the hint exists for
		const stack = makeStack({ pinned: '7.0.0' });
		const result = runUpdate(stack, ['--version', '7.0.0-beta.7']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'downgrade_refused' });
		expect(result.stderr).toContain('--skip-version-check');
	});
});

describe('the dry run (--check): the real checks, no change', () => {
	test('a pull that would be accepted: "check: would update" on stdout, exit 0, nothing changed, no outcome, no lock', () => {
		const stack = makeStack({ pinned: '7.0.0' });
		const result = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe('check: would update 7.0.0 -> 7.0.1');
		expect(result.outcome).toBeNull();
		expect(result.env).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.lock'))).toBe(false);
		// the image is checked by its manifest, and nothing is pulled, tagged, built or recreated
		expect(
			at(result.calls, /^docker manifest inspect ghcr\.io\/dedalia-org\/dedalo:7\.0\.1$/),
		).toBeGreaterThanOrEqual(0);
		expect(at(result.calls, /^docker (pull|tag|build|rmi)|exec -T backup| up | build /)).toBe(-1);
	});

	test('the version order and the upgrade path are checked exactly as a real run: a step back is the same refusal, exit 1, .dedalo.env untouched', () => {
		const stack = makeStack({ pinned: '7.0.0' });
		const result = runUpdate(stack, ['--version', '6.9.9', '--check']);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe('');
		expect(result.outcome).toBeNull();
		expect(result.env).toBe(stack.envBefore);
		expect(
			result.calls.filter((line) => /^docker (tag|pull|manifest)|exec -T backup| up /.test(line)),
		).toEqual([]);
	});

	test('a dry run refused by the engine walk: the engine refusal, exit 1, no backup taken', () => {
		const stack = makeStack({
			pinned: '7.0.0',
			state: { running_dedalo: 'x', check_code: '3', check_out: 'version_skip' },
		});
		const result = runUpdate(stack, ['--version', '7.0.2', '--check']);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('the engine refuses 7.0.2: version_skip');
		expect(result.calls.filter((line) => /exec -T backup/.test(line))).toEqual([]);
	});

	test('DEDALO_IMAGE_VERIFY=cosign: the signed digest must carry the target version as its label; a mismatch is refused', () => {
		const ok = makeStack({ pinned: '7.0.0', verify: 'cosign', state: { label: '[7.0.1]\n' } });
		const accepted = runUpdate(ok, ['--version', '7.0.1', '--check']);
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(accepted.stdout.trim()).toBe('check: would update 7.0.0 -> 7.0.1');
		// the signature is checked against the DIGEST the registry names, not the tag
		expect(
			accepted.calls.some(
				(line) =>
					line.startsWith('cosign verify') &&
					line.includes(`ghcr.io/dedalia-org/dedalo@${REPO_DIGEST}`),
			),
		).toBe(true);
		expect(accepted.env).toBe(ok.envBefore);

		const other = makeStack({ pinned: '7.0.0', verify: 'cosign', state: { label: '[7.0.2]\n' } });
		const refused = runUpdate(other, ['--version', '7.0.1', '--check']);
		expect(refused.code).toBe(1);
		expect(refused.outcome).toBeNull();
		expect(refused.stderr).toContain('does not carry');
		expect(refused.env).toBe(other.envBefore);
	});

	test('DEDALO_IMAGE_VERIFY=cosign, multi-platform index: EVERY platform must declare the target; one unlabelled or other platform is refused (fail closed)', () => {
		const index = makeStack({
			pinned: '7.0.0',
			verify: 'cosign',
			state: { label: '[7.0.1][7.0.1][7.0.1]\n' },
		});
		expect(runUpdate(index, ['--version', '7.0.1', '--check']).stdout.trim()).toBe(
			'check: would update 7.0.0 -> 7.0.1',
		);

		for (const labels of ['[7.0.1][]\n', '[7.0.1][7.0.2]\n', '[7.0.1][7.0.10]\n', '\n']) {
			const bad = makeStack({ pinned: '7.0.0', verify: 'cosign', state: { label: labels } });
			const refused = runUpdate(bad, ['--version', '7.0.1', '--check']);
			expect(refused.code, labels).toBe(1);
			expect(refused.stderr, labels).toContain('does not carry');
			expect(refused.env).toBe(bad.envBefore);
		}
	});

	test('the label is read with the buildx template that takes both an index and a single image (no empty-answer pass)', () => {
		const stack = makeStack({ pinned: '7.0.0', verify: 'cosign', state: { label: '[7.0.1]\n' } });
		const reads = runUpdate(stack, ['--version', '7.0.1', '--check']).calls.filter(
			(line) => line.startsWith('docker buildx imagetools inspect') && line.includes('Labels'),
		);
		expect(reads.length).toBeGreaterThan(0);
		for (const line of reads) {
			expect(line).toContain('{{if .Image.Config}}');
			expect(line).toContain('{{range $platform, $image := .Image}}');
		}
	});

	test('--check reaches the running engine only by a read-only exec of check-target: no backup, no pull, no tag, no recreation', () => {
		const stack = makeStack({ pinned: '7.0.0' });
		const result = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(result.code, result.stderr).toBe(0);
		const execs = result.calls.filter((line) => / exec -T /.test(line));
		expect(execs).toEqual([
			expect.stringMatching(
				/ exec -T dedalo bun scripts\/ops\/image_update_channel\.ts check-target 7\.0\.1$/,
			),
		]);
		expect(
			result.calls.filter((line) =>
				/^docker (pull|tag|build|rmi|rm|stop|start|restart)| up | build /.test(line),
			),
		).toEqual([]);
	});

	test('build mode, REAL checkout: --check accepts the release and moves nothing (checkout, HEAD, working tree, .dedalo.env)', () => {
		const stack = realGitStack();
		const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: stack.dir }).stdout.toString();
		const branch = Bun.spawnSync(['git', 'symbolic-ref', '-q', 'HEAD'], {
			cwd: stack.dir,
		}).stdout.toString();
		const result = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe('check: would update 7.0.0 -> 7.0.1');
		expect(result.outcome).toBeNull();
		expect(result.env).toBe(stack.envBefore);
		expect(Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: stack.dir }).stdout.toString()).toBe(
			head,
		);
		expect(
			Bun.spawnSync(['git', 'symbolic-ref', '-q', 'HEAD'], { cwd: stack.dir }).stdout.toString(),
		).toBe(branch);
		expect(existsSync(join(stack.dir, 'stray_untracked.txt'))).toBe(true);
		expect(
			result.calls.filter((call) => /^git checkout|^git fetch|^docker build /.test(call)),
		).toEqual([]);
	});

	test('build mode, REAL checkout: --check refuses a -dev target (no nightly image), exit 1, nothing changed', () => {
		const stack = realGitStack();
		const result = runUpdate(stack, ['--version', '7.0.1-dev', '--ref', 'master', '--check']);
		expect(result.code).toBe(1);
		expect(result.outcome).toBeNull();
		expect(result.stderr).toContain('Docker has no nightly images');
		expect(result.env).toBe(stack.envBefore);
	});

	test('build mode, REAL checkout with a tracked local change: --check refuses as the real run does', () => {
		const stack = realGitStack();
		writeFileSync(join(stack.dir, 'docker-compose.simple.yml'), 'services: {} # local edit\n');
		const result = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('local changes to tracked files');
	});
});

describe('the script itself', () => {
	/**
	 * Every outcome the host scripts can write names a status and a detail the
	 * ENGINE accepts (U-35: `finish refused same_version` was rejected by the
	 * channel's closed enum, so the request read as failed/interrupted). Derived
	 * from the script TEXT, so a new literal cannot slip past: `finish S D`,
	 * the updater's `record_own S D`, the health details and the host floors'
	 * `echo <detail>`. A detail passed as a variable resolves to one of these.
	 */
	test('every literal status/detail in the host scripts is in the engine enum (derived from the text)', () => {
		const pairs: [string, string][] = [];
		const details: string[] = [];
		for (const file of ['dedalo-image-update.sh', 'dedalo-image-updater.sh']) {
			const code = readFileSync(join(REPO_ROOT, 'deploy', file), 'utf8')
				.split('\n')
				.filter((line) => !/^\s*#/.test(line))
				.join('\n');
			for (const match of code.matchAll(
				/\b(?:finish|record_own)\s+([a-z_]+)\s+("?\$?[a-z_{}A-Z]+"?)/g,
			)) {
				const [, status, detail] = match as unknown as [string, string, string];
				pairs.push([status, detail]);
				if (/^[a-z_]+$/.test(detail)) details.push(detail);
			}
			for (const match of code.matchAll(/\bHEALTH_DETAIL='([a-z_]+)'/g))
				details.push(match[1] as string);
			for (const match of code.matchAll(/\becho\s+([a-z]+_refused)\b/g))
				details.push(match[1] as string);
		}
		// the scan reads the scripts (vacuity guard): both files contribute
		expect(pairs.length).toBeGreaterThan(30);
		expect(details).toContain('same_version');
		expect(details).toContain('downgrade_refused');
		for (const [status] of pairs) expect(STATUSES, `status ${status}`).toContain(status);
		for (const detail of details) expect(DETAILS, `detail ${detail}`).toContain(detail);
	});

	test('bash -n, set -euo pipefail, and no retired interface', () => {
		const path = join(REPO_ROOT, 'deploy', 'dedalo-image-update.sh');
		expect(Bun.spawnSync(['bash', '-n', path]).exitCode).toBe(0);
		expect(
			Bun.spawnSync(['bash', '-n', join(REPO_ROOT, 'deploy', 'dedalo-image-lib.sh')]).exitCode,
		).toBe(0);
		const source = readFileSync(path, 'utf8');
		expect(source).toMatch(/^set -euo pipefail$/m);
		const code = source.split('\n').filter((line) => !/^\s*#/.test(line));
		expect(code.length).toBeGreaterThan(100);
		for (const retired of ['DEDALO_IMAGE_UPDATE_MODE', '--mode)', '--image)', '--tag)']) {
			expect(
				code.filter((line) => line.includes(retired)),
				retired,
			).toEqual([]);
		}
		// Executed as one parsed unit: build mode checks out another version of this file.
		expect(source.trimEnd().split('\n').at(-1)).toBe('{ main "$@"; exit; }');
	});
});

/**
 * Is `call` the shared builder's `docker build` of `context` as `version` — its
 * tag, and its OWN version label (campaign 3b N1: never the base image's)?
 */
function isBuildOf(call: string, version: string, context: string): boolean {
	return (
		call.startsWith(`docker build --tag localhost/dedalo:${version} `) &&
		call.includes(` --label org.opencontainers.image.version=${version} `) &&
		call.endsWith(` ${context}`)
	);
}

// ---------------------------------------------------------------------------
// RCZ-030 (coordinator ruling 2026-12-17): the full stack's site is rendered again by
// the NEW image from the install record — replaced only when it differs AND carries the
// installer's stamp; tested before the re-pin; served once the engine is healthy; back
// on every other outcome.
// ---------------------------------------------------------------------------

const SITE = 'deploy/nginx.docker.generated.conf';
const STAMP = '# dedalo-install docker 0123456789abcdef';
const OLD_SITE = `${STAMP}\nserver { listen 443; } # the install's\n`;
const NEW_SITE = `${STAMP}\nserver { listen 443; disable_symlinks if_not_owner; } # this release's\n`;
const RECORD = { plan: { plan_hash: 'sha256:p' }, state: { schema: 's' } };
/** A site as the renderer writes it: the stamp, the sha256 of the rest, the rest. */
const renderedSite = (body: string): string =>
	`${STAMP}\n# render sha256 ${createHash('sha256').update(body).digest('hex')}\n${body}`;

/** A docker-route stack serving the generated site, its install record beside it. */
function siteStack(
	site: string | null,
	state: Record<string, string> = {},
	record = true,
	inject: Injection[] = [],
): Stack {
	const stack = makeStack({ state, inject });
	const env = stack.envBefore.replace(
		'DEDALO_NGINX_CONF=nginx.simple.conf',
		'DEDALO_NGINX_CONF=nginx.docker.generated.conf',
	);
	writeFileSync(stack.envFile, env, { mode: 0o600 });
	stack.envBefore = env;
	if (site !== null) writeFileSync(join(stack.dir, SITE), site);
	copyFileSync(
		join(REPO_ROOT, 'deploy', 'dedalo-media-rules.sh'),
		join(stack.dir, 'deploy', 'dedalo-media-rules.sh'),
	);
	if (record) {
		mkdirSync(join(stack.dir, '.dedalo-install'));
		writeFileSync(
			join(stack.dir, '.dedalo-install', 'install.plan.json'),
			JSON.stringify(RECORD.plan),
		);
		writeFileSync(
			join(stack.dir, '.dedalo-install', 'install.state.json'),
			JSON.stringify(RECORD.state),
		);
	}
	return stack;
}

const RENDER_CALL = new RegExp(
	`^docker run --rm -i --network none --entrypoint bun ghcr\\.io/dedalia-org/dedalo@${REPO_DIGEST} run scripts/ops/stack_site_render\\.ts$`,
);
const NGINX_TEST_CALL =
	/\[DEDALO_VERSION=7\.0\.0\] run --rm --no-deps -v \/etc\/nginx\/dedalo\/docker --entrypoint sh nginx -c \/usr\/local\/bin\/dedalo-media-rules\.sh .* --closed && nginx -t$/;
const NGINX_RECREATE = /\] up -d --no-build --no-deps --force-recreate nginx$/;

/** The temporary copy prefix (the script's SITE_TMP_PREFIX, held by the layout test). */
const TMP_COPY = '.nginx-site-copy.';
/** The temporary copies the script made (recorded by the mktemp stub) still on disk. */
const tmpCopies = (stack: Stack): string[] => {
	// floored: a run that made no temporary copy makes every `toEqual([])` on this vacuous
	const made = join(stack.state, 'site_tmp_made');
	if (!existsSync(made)) throw new Error('the script made no temporary site copy');
	return readFileSync(made, 'utf8')
		.split('\n')
		.filter((path) => path.includes(TMP_COPY) && existsSync(join(stack.dir, path)));
};

/** The site file afterwards, and no leftovers beside it. */
function siteAfter(stack: Stack): string {
	expect(existsSync(join(stack.dir, `${SITE}.pre-update`)), 'the previous site left behind').toBe(
		false,
	);
	expect(existsSync(join(stack.dir, `${SITE}.next`)), 'a render left behind').toBe(false);
	return readFileSync(join(stack.dir, SITE), 'utf8');
}

function validSiteOutcome(result: Result): void {
	expect(outcomeViolations(result.outcome)).toEqual([]);
	expect(validOutcome(result.outcome)).toBe(true);
}

// ---------------------------------------------------------------------------
// Owner ruling 2026-12-23: an earlier installer's Let's Encrypt override, never edited,
// is rewritten before any compose call; an edited one is kept and named.
// ---------------------------------------------------------------------------

describe("an earlier installer's Let's Encrypt override", () => {
	const OVERRIDE = 'compose.override.yaml';
	const former = (release: string): string => `${STAMP}\n${FORMER_LE_OVERRIDES[release] as string}`;
	const leStack = (override: string, state: Record<string, string> = {}): Stack => {
		const stack = makeStack({ state: { running_nginx: '', running_certbot: '', ...state } });
		writeFileSync(join(stack.dir, OVERRIDE), override);
		return stack;
	};
	const overrideOf = (stack: Stack): string => readFileSync(join(stack.dir, OVERRIDE), 'utf8');
	const CERTBOT_UP = /\] up -d --no-build --no-deps certbot$/;
	const NGINX_UP = /\] up -d --no-build --no-deps nginx$/;

	for (const release of Object.keys(FORMER_LE_OVERRIDES)) {
		test(`written by ${release}: rewritten, the renewal and nginx brought to it, green`, () => {
			const stack = leStack(former(release));
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.code, result.stderr).toBe(0);
			expect(result.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
			expect(overrideOf(stack)).toStartWith(`${STAMP}\n# WRITTEN BY THE INSTALLER`);
			expect(overrideOf(stack)).not.toContain('command:');
			expect(overrideOf(stack)).not.toContain('certbot/certbot');
			expect(result.stderr).toContain(`rewrote ${OVERRIDE}`);
			const order = [
				at(result.calls, CERTBOT_UP),
				at(result.calls, ENGINE_UP),
				at(result.calls, NGINX_UP),
			];
			expect(order[0], result.calls.join('\n')).toBeGreaterThan(-1);
			expect([...order].sort((a, b) => a - b)).toEqual(order);
			expect(
				scratchRunEntries(stack.dir).filter((name) => name.includes('dedalo-override')),
			).toEqual([]);

			// The next update has nothing to rewrite, and still asks for both services: a run
			// that ended in between would have left them as they were.
			const settled = overrideOf(stack);
			rmSync(join(stack.state, 'calls.log'));
			const again = runUpdate(stack, ['--version', '7.0.2']);
			expect(again.outcome).toMatchObject({ status: 'green' });
			expect(overrideOf(stack)).toBe(settled);
			expect(again.stderr).not.toContain('rewrote');
			expect(at(again.calls, CERTBOT_UP)).toBeGreaterThan(-1);
		});
	}

	// RDA-595: RestartCount is the container's whole life; compose keeps this container.
	for (const [name, looks, status] of [
		['restarted long before the update', '3', 'green'],
		['restarted again during it', '3 3 4', 'rolled_back'],
		['stopped, so started again from zero', '0', 'green'],
	] as const) {
		test(`a kept nginx ${name}: ${status}`, () => {
			const stack = leStack(former('7.0.0-beta.9 and beta.10'), {
				restarts_before_nginx: '3',
				nginx_restarts: looks,
			});
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(at(result.calls, NGINX_UP), result.stderr).toBeGreaterThan(-1);
			expect(result.outcome).toMatchObject({ status });
		});
	}

	test('edited: kept byte for byte and named; the services are not touched', () => {
		const mine = `${former('7.0.0-beta.9 and beta.10')}# mine\n`;
		const stack = leStack(mine);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'green' });
		expect(overrideOf(stack)).toBe(mine);
		expect(result.stderr).toContain(`kept ${OVERRIDE}`);
		expect(result.stderr).toContain('dedalo_install_override_text');
		expect(at(result.calls, CERTBOT_UP)).toBe(-1);
		expect(at(result.calls, NGINX_UP)).toBe(-1);
	});

	test('--check accepts over the text a real run would write, and changes nothing', () => {
		const before = former('7.0.0-beta.6 to beta.8');
		const stack = leStack(before);
		const result = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stderr).toContain(`check: would rewrite ${OVERRIDE}`);
		expect(overrideOf(stack)).toBe(before);
		expect(at(result.calls, / up /)).toBe(-1);
	});

	test('the renewal cannot be started: failed / service_pin_failed, nothing re-pinned', () => {
		const stack = leStack(former('7.0.0-beta.9 and beta.10'), { service_up_fail: '' });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'service_pin_failed' });
		expect(validOutcome(result.outcome)).toBe(true);
		expect(result.env).toBe(stack.envBefore);
	});
});

describe("RCZ-030: the full stack's site, rendered by the new image", () => {
	test('a stale stamped site is re-rendered from the record, tested before the re-pin, served once healthy', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
		validSiteOutcome(result);
		expect(siteAfter(stack)).toBe(NEW_SITE);
		// the record, exactly as the installer kept it, is what the image rendered from
		expect(JSON.parse(readFileSync(join(stack.state, 'render_stdin'), 'utf8'))).toEqual({
			...RECORD,
			body_limits: '',
		});
		const order = [
			at(result.calls, /^docker pull ghcr\.io\/dedalia-org\/dedalo:7\.0\.1$/),
			at(result.calls, RENDER_CALL),
			at(result.calls, NGINX_TEST_CALL),
			at(result.calls, /\[DEDALO_VERSION=7\.0\.1\] up -d --pull never dedalo backup$/),
			at(
				result.calls,
				new RegExp(`\\[DEDALO_VERSION=7\\.0\\.1\\]${NGINX_RECREATE.source.slice(2)}`),
			),
		];
		expect(
			order.every((index) => index >= 0),
			result.calls.join('\n'),
		).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(result.env).toBe(repinned(stack, '7.0.1'));
	});

	test('a byte-identical render leaves the file untouched: no rewrite, no test, no recreation', () => {
		const stack = siteStack(OLD_SITE, { render: OLD_SITE });
		const { ino, mtimeMs } = statSync(join(stack.dir, SITE));
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		validSiteOutcome(result);
		expect(at(result.calls, RENDER_CALL)).toBeGreaterThan(-1);
		expect(at(result.calls, NGINX_TEST_CALL)).toBe(-1);
		expect(at(result.calls, NGINX_RECREATE)).toBe(-1);
		const after = statSync(join(stack.dir, SITE));
		expect([after.ino, after.mtimeMs]).toEqual([ino, mtimeMs]);
		expect(siteAfter(stack)).toBe(OLD_SITE);
	});

	test('an unstamped site is kept, named with the command that renders it by hand; the update goes on', () => {
		const handWritten = 'server { listen 443; } # mine\n';
		const stack = siteStack(handWritten, { render: NEW_SITE });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
		validSiteOutcome(result);
		expect(siteAfter(stack)).toBe(handWritten);
		expect(at(result.calls, RENDER_CALL)).toBe(-1);
		expect(at(result.calls, NGINX_RECREATE)).toBe(-1);
		expect(result.stderr).toContain(`kept ${SITE}`);
		expect(result.stderr).toContain(
			'docker run --rm -i --network none --entrypoint bun ghcr.io/dedalia-org/dedalo:7.0.1 run scripts/ops/stack_site_render.ts',
		);
	});

	// RDA-883: the stamp survives an edit below it, so the text decides.
	describe('an edit below the stamp', () => {
		const ours = renderedSite('client_max_body_size 9m;\n');
		const next = renderedSite('client_max_body_size 9m; # this release\n');
		const kept = (stack: Stack): string | null => {
			const path = join(stack.dir, `${SITE}.replaced`);
			return existsSync(path) ? readFileSync(path, 'utf8') : null;
		};

		test('edited: kept byte for byte and named; nothing tested, nothing recreated', () => {
			const edited = ours.replace('9m', '18m');
			const stack = siteStack(edited, { render: next });
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.outcome, result.stderr).toMatchObject({ status: 'green' });
			expect(siteAfter(stack)).toBe(edited);
			expect(result.stderr).toContain(`kept ${SITE}: it was edited`);
			expect(at(result.calls, NGINX_RECREATE)).toBe(-1);
		});

		test('edited, and the render asked for by hand (--site): replaced, the edited one kept', () => {
			const edited = ours.replace('9m', '18m');
			const stack = siteStack(edited, { render: next, running_nginx: '' });
			expect(runUpdate(stack, ['--site']).code).toBe(0);
			expect([siteAfter(stack), kept(stack)]).toEqual([next, edited]);
		});

		test('as it was rendered: replaced, no copy left', () => {
			const proven = siteStack(ours, { render: next });
			expect(runUpdate(proven, ['--version', '7.0.1']).outcome).toMatchObject({ status: 'green' });
			expect([siteAfter(proven), kept(proven)]).toEqual([next, null]);
		});

		test('from before the sha256 line: replaced, the old one kept and named', () => {
			const earlier = siteStack(OLD_SITE, { render: next });
			const result = runUpdate(earlier, ['--version', '7.0.1']);
			expect([siteAfter(earlier), kept(earlier)]).toEqual([next, OLD_SITE]);
			expect(result.stderr).toContain(`${SITE}.replaced`);
			expect(result.stderr).toContain('DEDALO_PROXY_BODY_LIMITS');
		});

		/** A stack whose operator recorded the raised limits in .dedalo.env. */
		const raised = (state: Record<string, string>): Stack => {
			const stack = siteStack(ours, { running_nginx: '', ...state });
			stack.envBefore += 'DEDALO_PROXY_BODY_LIMITS=api=18874368,upload=301989888\n';
			writeFileSync(stack.envFile, stack.envBefore, { mode: 0o600 });
			return stack;
		};

		test('--site: the installed version renders with the recorded limits, the engine and nginx are recreated, nothing re-pinned', () => {
			const stack = raised({ render: next });
			const result = runUpdate(stack, ['--site']);
			expect(result.code, result.stderr).toBe(0);
			expect(JSON.parse(readFileSync(join(stack.state, 'render_stdin'), 'utf8'))).toEqual({
				...RECORD,
				body_limits: 'api=18874368,upload=301989888',
			});
			expect(result.calls).toContain(
				'docker run --rm -i --network none --entrypoint bun ghcr.io/dedalia-org/dedalo:7.0.0 run scripts/ops/stack_site_render.ts',
			);
			expect(siteAfter(stack)).toBe(next);
			const engine = at(result.calls, /\] up -d --no-build --pull never dedalo$/);
			expect(engine).toBeGreaterThan(-1);
			expect(at(result.calls, NGINX_RECREATE)).toBeGreaterThan(engine);
			expect(result.env).toBe(stack.envBefore);
			expect(result.outcome).toBeNull();
		});

		test('--site: an nginx that does not stay up gets the previous site back', () => {
			const stack = raised({ render: next, nginx_crashes: '' });
			const result = runUpdate(stack, ['--site']);
			expect(result.code).toBe(1);
			expect(siteAfter(stack)).toBe(ours);
			expect(result.calls.filter((line) => NGINX_RECREATE.test(line))).toHaveLength(2);
		});

		test('--site on a stack that serves a site of its own, or with another verb: refused', () => {
			const simple = runUpdate(makeStack(), ['--site']);
			expect(simple.code).toBe(1);
			expect(simple.stderr).toContain('nothing to render');
			expect(runUpdate(makeStack(), ['--site', '--ancillary']).code).toBe(2);
		});
	});

	test('a site stamped by another record is kept too (rendered, compared, not replaced)', () => {
		const foreign = OLD_SITE.replace('0123456789abcdef', 'ffffffffffffffff');
		const stack = siteStack(foreign, { render: NEW_SITE });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(siteAfter(stack)).toBe(foreign);
		expect(at(result.calls, NGINX_TEST_CALL)).toBe(-1);
		expect(result.stderr).toContain('its stamp is not the one of this checkout');
	});

	test('a render the image refuses: failed / site_render_failed before the re-pin, the site untouched', () => {
		const stack = siteStack(OLD_SITE, { render_fail: '' });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		validSiteOutcome(result);
		expect(result.stderr).toContain('no measured host facts');
		expect(result.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		expect(at(result.calls, ENGINE_UP)).toBe(-1);
	});

	test('a stamped site whose install record is gone: failed loudly before anything moves', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE }, false);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		expect(result.stderr).toContain('install record');
		expect(at(result.calls, RENDER_CALL)).toBe(-1);
		expect(result.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
	});

	test('a new site that fails nginx -t goes back: failed / site_render_failed, nothing re-pinned', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, nginx_t_fail: '' });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		validSiteOutcome(result);
		expect(at(result.calls, NGINX_TEST_CALL)).toBeGreaterThan(-1);
		expect(result.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		expect(at(result.calls, ENGINE_UP)).toBe(-1);
	});

	test('the engine red after the site was replaced: the rollback puts the previous site back and serves it', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, health_1: 'unhealthy' });
		const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(result.outcome).toMatchObject({ status: 'rolled_back' });
		validSiteOutcome(result);
		expect(result.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		// nginx recreated once, by the rollback, with the previous site
		const recreations = result.calls.filter((line) => NGINX_RECREATE.test(line));
		expect(recreations).toHaveLength(1);
		expect(recreations[0]).toContain('[DEDALO_VERSION=7.0.0]');
	});

	// G2 #2-4: the site includes copies that HOST files make — the stack file's nginx
	// command and the copy script. Either one of another release: refused, with the way out.
	for (const [state, words] of [
		['old_stack_file', ['does not keep the media rules', 'compose.override.yaml']],
		['old_copy_script', ['deploy/dedalo-media-rules.sh is not the one']],
	] as const) {
		test(`${state}: failed before anything is replaced, naming the checkout update`, () => {
			const stack = siteStack(OLD_SITE, { render: NEW_SITE, [state]: '' });
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
			validSiteOutcome(result);
			for (const word of [...words, 'git checkout v7.0.1']) expect(result.stderr).toContain(word);
			expect(at(result.calls, RENDER_CALL)).toBe(-1);
			expect(at(result.calls, NGINX_RECREATE)).toBe(-1);
			expect(result.env).toBe(stack.envBefore);
			expect(siteAfter(stack)).toBe(OLD_SITE);
		});
	}

	// RDA-877 / RDA-878: the running nginx holds the copy script as it was at its start, and a
	// script knows one release's rules. Whatever ends the run, nginx holds the one of the engine.
	describe('the copy script nginx runs is the one of the engine that ends the run', () => {
		const SCRIPT = 'deploy/dedalo-media-rules.sh';
		const FROM_MARK = '# zz the media rules of 7.0.0';
		const FROM_SCRIPT = `#!/bin/sh\n${FROM_MARK}\n# --container\n`;
		const COPIES = 'include /etc/nginx/dedalo/docker/media_protection.conf;\n';
		const site = `${OLD_SITE}${COPIES}`;
		const held = (stack: Stack): string => readFileSync(join(stack.state, 'nginx_script'), 'utf8');
		const onDisk = (stack: Stack): string => readFileSync(join(stack.dir, SCRIPT), 'utf8');
		/** Pull mode: the operator moved the checkout; nginx still holds 7.0.0's script. */
		const moved = (state: Record<string, string>): Stack =>
			siteStack(site, {
				render: site,
				running_nginx: '',
				nginx_script: FROM_SCRIPT,
				from_rules: FROM_MARK,
				...state,
			});
		const recreations = (result: Result): number =>
			result.calls.filter((line) => NGINX_RECREATE.test(line)).length;

		for (const conf of ['nginx.docker.generated.conf', 'nginx.docker.conf']) {
			test(`green, ${conf} unchanged: nginx recreated on the new script once the engine is healthy`, () => {
				const stack = moved({});
				stack.envBefore = stack.envBefore.replace('nginx.docker.generated.conf', conf);
				writeFileSync(stack.envFile, stack.envBefore, { mode: 0o600 });
				const result = runUpdate(stack, ['--version', '7.0.1']);
				expect(result.outcome, result.stderr).toMatchObject({ status: 'green', detail: 'healthy' });
				expect(held(stack)).toBe(onDisk(stack));
				expect(recreations(result)).toBe(1);
				expect(at(result.calls, NGINX_RECREATE)).toBeGreaterThan(at(result.calls, ENGINE_UP));
			});
		}

		test('green, a running nginx that already holds the new script: not touched', () => {
			const stack = moved({});
			rmSync(join(stack.state, 'nginx_script'));
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.outcome, result.stderr).toMatchObject({ status: 'green' });
			expect(recreations(result)).toBe(0);
		});

		for (const [name, state] of [
			['the site unchanged', { health_1: 'unhealthy' }],
			['the site replaced', { health_1: 'unhealthy', render: `${NEW_SITE}${COPIES}` }],
			[
				'nginx already on the new script, 7.0.0 in the clone',
				{ render: `${NEW_SITE}${COPIES}`, nginx_crashes: '', from_script: FROM_SCRIPT },
			],
		] as const) {
			test(`rolled back, ${name}: nginx and the checkout hold the script of 7.0.0 again`, () => {
				const stack = moved(state);
				const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
				expect(result.outcome, result.stderr).toMatchObject({ status: 'rolled_back' });
				validSiteOutcome(result);
				expect(held(stack)).toBe(FROM_SCRIPT);
				expect(onDisk(stack)).toBe(FROM_SCRIPT);
				expect(statSync(join(stack.dir, SCRIPT)).mode & 0o777).toBe(0o755);
				expect(result.stderr).toContain(`git checkout -- ${SCRIPT}`);
				expect(siteAfter(stack)).toBe(site);
				expect(tmpCopies(stack)).toEqual([]);
			});
		}

		test('rolled back with no script of 7.0.0 to be found: the outcome says what visitors lose and the way out', () => {
			const stack = moved({ render: `${NEW_SITE}${COPIES}`, nginx_crashes: '' });
			const before = onDisk(stack);
			const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
			expect(result.outcome, result.stderr).toMatchObject({ status: 'rolled_back' });
			expect(result.stderr).toContain('published media is hidden from visitors');
			expect(result.stderr).toContain('git checkout v7.0.0');
			expect(onDisk(stack)).toBe(before);
		});

		test('failed before the re-pin, after a moved nginx pin recreated it: the script of 7.0.0 is back too', () => {
			const pin = `nginx:1.29@sha256:${'c'.repeat(64)}`;
			const stack = moved({
				image_nginx: `nginx:1.28@sha256:${'d'.repeat(64)}`,
				nginx_pin_moved: '',
				from_script: FROM_SCRIPT,
				render_fail: '',
			});
			writeFileSync(
				join(stack.dir, 'docker-compose.simple.yml'),
				`services:\n  nginx:\n    image: ${pin}\n`,
			);
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.outcome, result.stderr).toMatchObject({
				status: 'failed',
				detail: 'site_render_failed',
			});
			expect(
				at(result.calls, new RegExp(`^docker pull ${pin}$`)),
				result.calls.join('\n'),
			).toBeGreaterThan(-1);
			expect(held(stack)).toBe(FROM_SCRIPT);
			expect(onDisk(stack)).toBe(FROM_SCRIPT);
			expect(result.env).toBe(stack.envBefore);
		});

		test('failed because the moved nginx pin cannot be pulled: nginx was not touched, nor the checkout', () => {
			const stack = moved({
				image_nginx: `nginx:1.28@sha256:${'d'.repeat(64)}`,
				service_pull_fail: '',
			});
			writeFileSync(
				join(stack.dir, 'docker-compose.simple.yml'),
				`services:\n  nginx:\n    image: nginx:1.29@sha256:${'c'.repeat(64)}\n`,
			);
			const before = onDisk(stack);
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.outcome, result.stderr).toMatchObject({
				status: 'failed',
				detail: 'service_pin_failed',
			});
			expect(recreations(result)).toBe(0);
			expect(onDisk(stack)).toBe(before);
		});

		// a run KILLED between the new site and the re-pin: the engine is still 7.0.0's
		const killedOverSite = (state: Record<string, string>): Stack => {
			const stack = moved(state);
			writeFileSync(join(stack.dir, SITE), `${NEW_SITE}${COPIES}`);
			writeFileSync(join(stack.dir, `${SITE}.pre-update`), site);
			return stack;
		};

		test('--recover after a kill over the new site: nginx starts once, on the script of 7.0.0', () => {
			const stack = killedOverSite({});
			const result = runUpdate(stack, ['--recover']);
			expect(siteAfter(stack), result.stderr).toBe(site);
			expect(held(stack)).toBe(FROM_SCRIPT);
			expect(onDisk(stack)).toBe(FROM_SCRIPT);
			expect(result.stderr).toContain(`git checkout -- ${SCRIPT}`);
			expect(recreations(result)).toBe(1);
		});

		test('the next update over that leftover fails before the re-pin: the script of 7.0.0 is back', () => {
			const stack = killedOverSite({ from_script: FROM_SCRIPT, render_fail: '' });
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.outcome, result.stderr).toMatchObject({
				status: 'failed',
				detail: 'site_render_failed',
			});
			expect(held(stack)).toBe(FROM_SCRIPT);
			expect(onDisk(stack)).toBe(FROM_SCRIPT);
		});
	});

	// RDA-066: the copies are made whatever site is served, so an old script is refused there too.
	test('an old copy script behind a site the update keeps, or the reference one: refused, nothing re-pinned', () => {
		const reference = siteStack(null, { old_copy_script: '' });
		reference.envBefore = reference.envBefore.replace('.generated.conf', '.conf');
		writeFileSync(reference.envFile, reference.envBefore, { mode: 0o600 });
		for (const stack of [
			siteStack('server { listen 443; } # mine\n', { old_copy_script: '' }),
			reference,
		]) {
			const result = runUpdate(stack, ['--version', '7.0.1']);
			expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
			validSiteOutcome(result);
			expect(result.stderr).toContain('deploy/dedalo-media-rules.sh is not the one');
			expect(at(result.calls, /\] up -d /)).toBe(-1);
			expect(result.env).toBe(stack.envBefore);
		}
	});

	test('RDA-595: a RECREATED nginx starts at zero: the count of the one before excuses nothing', () => {
		const stack = siteStack(OLD_SITE, {
			render: NEW_SITE,
			running_nginx: '',
			restarts_before_nginx: '3',
			nginx_restarts: '1',
		});
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'rolled_back', detail: 'site_render_failed' });
	});

	test('nginx recreated but not staying up: rolled_back / site_render_failed, never green', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, nginx_crashes: '' });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'rolled_back', detail: 'site_render_failed' });
		validSiteOutcome(result);
		expect(result.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
	});

	test('nginx cannot be recreated with the new site: rolled_back / site_render_failed, the previous site served', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, nginx_up_fail: '' });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'rolled_back', detail: 'site_render_failed' });
		validSiteOutcome(result);
		expect(result.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		expect(result.calls.filter((line) => NGINX_RECREATE.test(line))).toHaveLength(2);
	});

	test('a site an earlier run replaced and was killed over goes back first', () => {
		const stack = siteStack(NEW_SITE, { render: NEW_SITE });
		writeFileSync(join(stack.dir, `${SITE}.pre-update`), OLD_SITE);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stderr).toContain('putting the previous site back');
		// back to the install's, then rendered again by THIS run from the new image
		expect(siteAfter(stack)).toBe(NEW_SITE);
		expect(at(result.calls, NGINX_TEST_CALL)).toBeGreaterThan(-1);
		// the previous site SERVED before this run renders (review 3 #11): nginx recreated
		// on it under the pin that runs, ahead of the render
		const served = result.calls.filter((line) => NGINX_RECREATE.test(line));
		expect(served.length).toBeGreaterThan(0);
		expect(served[0]).toContain('[DEDALO_VERSION=7.0.0]');
		expect(result.calls.indexOf(served[0] ?? '')).toBeLessThan(at(result.calls, RENDER_CALL));
	});

	test('a previous site an earlier run left that cannot be served stops the update before it renders: failed / site_render_failed, nothing re-pinned, the copy kept', () => {
		const stack = siteStack(NEW_SITE, { render: NEW_SITE, nginx_up_fail: '' });
		writeFileSync(join(stack.dir, `${SITE}.pre-update`), OLD_SITE);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		validSiteOutcome(result);
		expect(result.env).toBe(stack.envBefore);
		expect(at(result.calls, RENDER_CALL)).toBe(-1);
		expect(at(result.calls, ENGINE_UP)).toBe(-1);
		// the bytes are back; the copy stays — the retry handle until nginx serves them
		expect(readFileSync(join(stack.dir, SITE), 'utf8')).toBe(OLD_SITE);
		expect(readFileSync(join(stack.dir, `${SITE}.pre-update`), 'utf8')).toBe(OLD_SITE);
	});

	test('a stack that does not serve the generated site (the trial) renders nothing', () => {
		const stack = makeStack({ state: { render: NEW_SITE } });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(at(result.calls, RENDER_CALL)).toBe(-1);
	});

	// review 2 #2-#6: every --recover lane settles the site the interrupted run left
	const PREV = `${SITE}.pre-update`;
	const recreations = (calls: readonly string[]) =>
		calls.filter((line) => NGINX_RECREATE.test(line));

	test('--recover after SIGKILL in the green cleanup: green, the NEW site kept, its previous copy dropped — the next update never puts it back', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, signal_on_image_ls: 'KILL' });
		const killed = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		expect(killed.outcome).toBeNull();
		expect(readFileSync(join(stack.dir, PREV), 'utf8')).toBe(OLD_SITE);
		rmSync(join(stack.state, 'signal_on_image_ls'));
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
		validSiteOutcome(recovered);
		expect(siteAfter(stack)).toBe(NEW_SITE);
		// the next update renders the same site: untouched, never the old one put back
		const next = runUpdate(stack, ['--version', '7.0.2']);
		expect(next.code, next.stderr).toBe(0);
		expect(next.stderr).not.toContain('putting the previous site back');
		expect(siteAfter(stack)).toBe(NEW_SITE);
	});

	test('--recover after SIGKILL between the re-pin and health: rolled back, the PREVIOUS site back, nginx recreated once on 7.0.0', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, signal_on_up_1: 'KILL' });
		const killed = runUpdate(stack, ['--version', '7.0.1']);
		expect(killed.outcome).toBeNull();
		expect(readFileSync(join(stack.dir, SITE), 'utf8')).toBe(NEW_SITE);
		rmSync(join(stack.state, 'signal_on_up_1'));
		const before = killed.calls.length;
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.outcome).toMatchObject({ status: 'rolled_back', detail: 'interrupted' });
		validSiteOutcome(recovered);
		expect(recovered.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		const served = recreations(recovered.calls.slice(before));
		expect(served).toHaveLength(1);
		expect(served[0]).toContain('[DEDALO_VERSION=7.0.0]');
	});

	test('SIGKILL during nginx -t (site replaced, nothing re-pinned): --recover puts the previous site back and recreates nginx on it', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, nginx_t_kill: '' });
		const killed = runUpdate(stack, ['--version', '7.0.1']);
		expect(killed.outcome).toBeNull();
		expect(killed.env).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
		// the state the kill left: the new site at the name, its previous copy beside it
		// (each moment of the swap itself: the kill-point gate below)
		expect(readFileSync(join(stack.dir, SITE), 'utf8')).toBe(NEW_SITE);
		expect(readFileSync(join(stack.dir, PREV), 'utf8')).toBe(OLD_SITE);
		rmSync(join(stack.state, 'nginx_t_kill'));
		const before = killed.calls.length;
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.stderr).toContain('putting the previous site back');
		expect(siteAfter(stack)).toBe(OLD_SITE);
		expect(recreations(recovered.calls.slice(before))).toHaveLength(1);
	});

	test('a lone previous site whose nginx cannot be recreated: --recover fails loudly and KEEPS the copy; the next pass serves it', () => {
		const stack = siteStack(NEW_SITE, { nginx_up_fail: '' });
		writeFileSync(join(stack.dir, PREV), OLD_SITE);
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code).not.toBe(0);
		expect(recovered.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		validSiteOutcome(recovered);
		expect(recovered.env).toBe(stack.envBefore);
		expect(recovered.stderr).toContain('nginx could not be recreated with the previous');
		expect(readFileSync(join(stack.dir, SITE), 'utf8')).toBe(OLD_SITE);
		// review 3 #2/#8: the retry handle survives a failed recreate
		expect(readFileSync(join(stack.dir, PREV), 'utf8')).toBe(OLD_SITE);
		// the next pass (the failure gone): served, then dropped
		const before = recovered.calls.length;
		const again = runUpdate(stack, ['--recover']);
		expect(again.code, again.stderr).toBe(0);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		expect(recreations(again.calls.slice(before))).toHaveLength(1);
	});

	// review 3 #0: a kill at EACH rename of the swap leaves a whole site at the name, and
	// --recover serves the previous one. RED on the two-rename swap (site → copy, new →
	// site): a kill between them left no file at the name (Docker then binds a directory).
	for (const point of ['copy', 'site'] as const) {
		test(`SIGKILL right after the swap's rename onto the ${point === 'copy' ? 'previous copy' : 'site'}: a whole site at the name; --recover serves the previous one`, () => {
			const target = point === 'copy' ? PREV : SITE;
			const stack = siteStack(OLD_SITE, { render: NEW_SITE }, true, [KILL_AFTER_RENAME(target)]);
			const killed = runUpdate(stack, ['--version', '7.0.1']);
			expect(killed.outcome).toBeNull();
			expect(stack.drill.fired('kill_after_rename'), 'the kill point was reached').toBe(true);
			expect(killed.env).toBe(stack.envBefore);
			expect(statSync(join(stack.dir, SITE)).isFile()).toBe(true);
			// the served site is WHOLE: exactly the old one or exactly the new one
			expectOldOrNewSet(
				snapshotSet(stack.dir, [SITE]),
				{ old: { [SITE]: OLD_SITE }, new: { [SITE]: NEW_SITE } },
				'the served site',
			);
			expect(readFileSync(join(stack.dir, PREV), 'utf8')).toBe(OLD_SITE);
			const recovered = runUpdate(stack, ['--recover']);
			expect(recovered.code, recovered.stderr).toBe(0);
			expect(siteAfter(stack)).toBe(OLD_SITE);
			expect(tmpCopies(stack)).toEqual([]);
		});
	}

	for (const sweeper of ['--recover', 'the next update'] as const) {
		test(`SIGKILL after the temporary copy is written, before its rename: no copy at the name; ${sweeper} sweeps it (review 4 #3 #6, review 5 #3)`, () => {
			const stack = siteStack(OLD_SITE, { render: NEW_SITE }, true, [KILL_AFTER_TMP_COPY()]);
			const killed = runUpdate(stack, ['--version', '7.0.1']);
			expect(killed.outcome).toBeNull();
			expect(tmpCopies(stack)).toHaveLength(1);
			expect(existsSync(join(stack.dir, PREV))).toBe(false);
			expect(readFileSync(join(stack.dir, SITE), 'utf8')).toBe(OLD_SITE);
			const swept =
				sweeper === '--recover'
					? runUpdate(stack, ['--recover'])
					: runUpdate(stack, ['--version', '7.0.1']);
			expect(swept.code, swept.stderr).toBe(0);
			expect(tmpCopies(stack)).toEqual([]);
			expect(siteAfter(stack)).toBe(sweeper === '--recover' ? OLD_SITE : NEW_SITE);
		});
	}

	test('a temporary copy a killed ROLLBACK left (pin marker branch): --recover sweeps it too (review 5 #5)', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, signal_on_up_1: 'KILL' });
		const killed = runUpdate(stack, ['--version', '7.0.1']);
		expect(killed.outcome).toBeNull();
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(true);
		rmSync(join(stack.state, 'signal_on_up_1'));
		// the rollback's copy-back killed after its temporary copy is written
		stack.drill.inject(KILL_AFTER_TMP_COPY());
		const first = runUpdate(stack, ['--recover']);
		expect(first.outcome).toBeNull();
		expect(tmpCopies(stack)).toHaveLength(1);
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.outcome).toMatchObject({ status: 'rolled_back', detail: 'interrupted' });
		expect(tmpCopies(stack)).toEqual([]);
		expect(siteAfter(stack)).toBe(OLD_SITE);
	});

	test('the new site cannot take the name (mv fails): failed / site_render_failed, the previous site back, nothing left (review 4 #8)', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE }, true, [SWAP_RENAME_FAILS(SITE)]);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		validSiteOutcome(result);
		expect(result.stderr).toContain('could not put the new');
		expect(result.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		expect(tmpCopies(stack)).toEqual([]);
		expect(at(result.calls, NGINX_TEST_CALL)).toBe(-1);
	});

	test('nginx -t fails AND the previous site cannot be copied back: the copy KEPT, said; --recover serves it (review 4 #7)', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, nginx_t_fail: '' }, true, [
			COPY_BACK_FAILS(),
		]);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		expect(result.env).toBe(stack.envBefore);
		expect(result.stderr).toContain(`could not copy ${PREV} back`);
		expect(readFileSync(join(stack.dir, PREV), 'utf8')).toBe(OLD_SITE);
		stack.drill.disarm('copy_back_fails');
		const before = result.calls.length;
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		expect(recreations(recovered.calls.slice(before))).toHaveLength(1);
	});

	test("the rollback's nginx recreate on the previous site fails: rollback_failed, the copy KEPT (no pin marker); --recover serves it (review 4 #0)", () => {
		const stack = siteStack(OLD_SITE, {
			render: NEW_SITE,
			health_1: 'unhealthy',
			nginx_up_fail_always: '',
		});
		const result = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(result.outcome).toMatchObject({ status: 'rollback_failed' });
		validSiteOutcome(result);
		expect(result.env).toBe(stack.envBefore);
		expect(result.stderr).toContain('is kept');
		expect(readFileSync(join(stack.dir, SITE), 'utf8')).toBe(OLD_SITE);
		expect(readFileSync(join(stack.dir, PREV), 'utf8')).toBe(OLD_SITE);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
		rmSync(join(stack.state, 'nginx_up_fail_always'));
		const before = result.calls.length;
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		const served = recreations(recovered.calls.slice(before));
		expect(served).toHaveLength(1);
		expect(served[0]).toContain('[DEDALO_VERSION=7.0.0]');
	});

	test('a copy of the previous site that fails half-written touches nothing: failed / site_render_failed, the site intact, no copy left (review 3 #1/#3)', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE }, true, [HALF_COPY()]);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code).toBe(1);
		expect(result.outcome).toMatchObject({ status: 'failed', detail: 'site_render_failed' });
		validSiteOutcome(result);
		expect(result.stderr).toContain('could not keep a copy');
		expect(result.env).toBe(stack.envBefore);
		expect(siteAfter(stack)).toBe(OLD_SITE);
		expect(tmpCopies(stack)).toEqual([]);
		expect(at(result.calls, NGINX_TEST_CALL)).toBe(-1);
	});

	test("green: the site copy's removal is made durable BEFORE the pin marker's (review 3 #7)", () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE });
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(siteAfter(stack)).toBe(NEW_SITE);
		const syncs = readFileSync(join(stack.state, 'sync_calls'), 'utf8').split('\n');
		const dropped = syncs.lastIndexOf('deploy');
		const markerGone = syncs.lastIndexOf('.');
		expect(dropped).toBeGreaterThan(-1);
		expect(markerGone).toBeGreaterThan(dropped);
	});

	test("mark_pin_healthy's fallback, then KILLED: the site copy went before the pin marker — --recover keeps the NEW site (review 3 #10)", () => {
		const stack = siteStack(OLD_SITE, {
			render: NEW_SITE,
			mktemp_fail_healthy: '',
			signal_on_image_ls: 'KILL',
		});
		const killed = runUpdate(stack, ['--version', '7.0.1']);
		expect(killed.outcome).toBeNull();
		expect(killed.stderr).toContain('could not mark');
		expect(existsSync(join(stack.dir, '.dedalo-image-update.pin'))).toBe(false);
		expect(existsSync(join(stack.dir, PREV))).toBe(false);
		rmSync(join(stack.state, 'signal_on_image_ls'));
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.stderr).not.toContain('putting the previous site back');
		expect(siteAfter(stack)).toBe(NEW_SITE);
	});

	test('a rollback whose re-tag fails keeps the previous site for --recover (the marker stays); --recover then restores it', () => {
		const stack = siteStack(OLD_SITE, { render: NEW_SITE, health_1: 'unhealthy', retag_fails: '' });
		const failed = runUpdate(stack, ['--version', '7.0.1', '--health-timeout', '10']);
		expect(failed.outcome).toMatchObject({ status: 'rollback_failed' });
		expect(readFileSync(join(stack.dir, PREV), 'utf8')).toBe(OLD_SITE);
		rmSync(join(stack.state, 'retag_fails'));
		const recovered = runUpdate(stack, ['--recover']);
		expect(recovered.outcome).toMatchObject({ status: 'rolled_back', detail: 'interrupted' });
		expect(siteAfter(stack)).toBe(OLD_SITE);
	});

	test('the site the script refreshes is the one the installer writes (layout.ts GENERATED_CONF)', () => {
		const script = readFileSync(join(REPO_ROOT, 'deploy', 'dedalo-image-update.sh'), 'utf8');
		expect(script).toContain(`SITE_CONF='deploy/${GENERATED_CONF}'`);
		// the host updater reconciles the same leftover (review 2 #4)
		const updater = readFileSync(join(REPO_ROOT, 'deploy', 'dedalo-image-updater.sh'), 'utf8');
		expect(updater).toContain(`SITE_PREV='deploy/${GENERATED_CONF}.pre-update'`);
		expect(script).toContain(`SITE_PREV="$SITE_CONF.pre-update"`);
		expect(script).toContain(`SITE_TMP_PREFIX='deploy/${TMP_COPY}'`);
		expect(script).toContain(`SITE_RECORD='${STACK_RUN_DIR}'`);
		expect(script).toContain(`"$SITE_RECORD/${PLAN_FILE}"`);
		expect(script).toContain(`"$SITE_RECORD/${STATE_FILE}"`);
	});
});

// ---------------------------------------------------------------------------
// 4c. The served certificate's layout (P3-18): the shipped stacks mount deploy/certs/served,
// so a stack installed before then (the pair as FILES in deploy/certs) is moved into a
// generation by THIS tree's generator before anything changes — or refused.
// ---------------------------------------------------------------------------

describe("the served certificate's layout", () => {
	/** A self-signed pair (or, `mismatched`, a certificate with another key) as flat files. */
	const flatCerts = (stack: Stack, mismatched = false): { key: string; cert: string } => {
		const certs = join(stack.dir, 'deploy', 'certs');
		mkdirSync(certs, { recursive: true });
		copyFileSync(
			join(REPO_ROOT, 'deploy', 'dedalo-tls-rotate.sh'),
			join(stack.dir, 'deploy', 'dedalo-tls-rotate.sh'),
		);
		const openssl = (...args: string[]): void => {
			const run = Bun.spawnSync(['openssl', ...args], { cwd: certs });
			if (run.exitCode !== 0) throw new Error(`openssl ${args[0]}: ${run.stderr.toString()}`);
		};
		openssl(
			...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'],
			...[
				'-keyout',
				'privkey.pem',
				'-out',
				'fullchain.pem',
				'-days',
				'30',
				'-subj',
				'/CN=dedalo.test',
			],
		);
		if (mismatched) {
			openssl(
				'genpkey',
				'-algorithm',
				'EC',
				'-pkeyopt',
				'ec_paramgen_curve:P-256',
				'-out',
				'privkey.pem',
			);
		}
		chmodSync(join(certs, 'privkey.pem'), 0o600);
		return {
			key: readFileSync(join(certs, 'privkey.pem'), 'utf8'),
			cert: readFileSync(join(certs, 'fullchain.pem'), 'utf8'),
		};
	};
	const certsOf = (stack: Stack): string => join(stack.dir, 'deploy', 'certs');

	test('a flat pair is moved into a generation BEFORE the backup — same bytes, then green', () => {
		const stack = makeStack();
		const before = flatCerts(stack);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
		const certs = certsOf(stack);
		// the generation is what `current` names, and the served names reach the SAME bytes
		const generation = readlinkSync(join(certs, 'served', 'current'));
		expect(generation).toMatch(/^gen-/);
		expect(lstatSync(join(certs, 'served', generation)).isDirectory()).toBe(true);
		expect(readFileSync(join(certs, 'served', 'privkey.pem'), 'utf8')).toBe(before.key);
		expect(readFileSync(join(certs, 'served', 'fullchain.pem'), 'utf8')).toBe(before.cert);
		// the top-level names are RELATIVE links inside deploy/certs (what an OLD mount reads)
		for (const name of ['privkey.pem', 'fullchain.pem']) {
			expect(lstatSync(join(certs, name)).isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(certs, name))).toBe(`served/${name}`);
		}
		expect(readFileSync(join(certs, 'fullchain.pem'), 'utf8')).toBe(before.cert);
		expect(result.stdout + result.stderr).toContain('into deploy/certs/served');
		expectStackHygiene(stack, result);
	});

	test('a flat pair the generator refuses: refused/cert_migration_failed, nothing changed', () => {
		const stack = makeStack();
		const before = flatCerts(stack, true);
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.outcome).toMatchObject({ status: 'refused', detail: 'cert_migration_failed' });
		expect(result.code).not.toBe(0);
		expect(result.env).toBe(stack.envBefore);
		// no backup, no tag, no pull, no recreation
		expect(at(result.calls, /^docker (tag|pull)|exec -T backup| up /)).toBe(-1);
		const certs = certsOf(stack);
		for (const [name, bytes] of [
			['privkey.pem', before.key],
			['fullchain.pem', before.cert],
		] as const) {
			expect(lstatSync(join(certs, name)).isFile()).toBe(true);
			expect(readFileSync(join(certs, name), 'utf8')).toBe(bytes);
		}
		expect(existsSync(join(certs, 'served', 'current'))).toBe(false);
		expectStackHygiene(stack, result);
	});

	// RDA-356: the dry run judged nothing here and answered "would update".
	test('--check refuses the pair a real run refuses, with the same detail and the way out, and changes nothing', () => {
		const stack = makeStack();
		const before = flatCerts(stack, true);
		const result = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(result.code).not.toBe(0);
		expect(result.stdout).not.toContain('would update');
		expect(result.stderr).toContain('cert_migration_failed');
		expect(result.stderr).toContain('is not the key of');
		const certs = certsOf(stack);
		expect(scratchRunEntries(certs)).toEqual(['fullchain.pem', 'privkey.pem']);
		expect(readFileSync(join(certs, 'privkey.pem'), 'utf8')).toBe(before.key);
	});

	test('--check names the move and makes none', () => {
		const stack = makeStack();
		flatCerts(stack);
		const result = runUpdate(stack, ['--version', '7.0.1', '--check']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout + result.stderr).toContain('would move the key and certificate');
		expect(lstatSync(join(certsOf(stack), 'fullchain.pem')).isFile()).toBe(true);
		expect(existsSync(join(certsOf(stack), 'served'))).toBe(false);
	});
});

/**
 * RDA-261 (owner decision 2026-12-23): an image update has no update run, so nothing
 * registered the new release's tools or re-derived its search stores. The script runs the
 * engine's own ancillary phase, once, in the healthy new container.
 */
describe('the ancillary phase after an image update (RDA-261)', () => {
	const MARKER = '.dedalo-image-update.pin';
	const PHASE = / exec -T dedalo bun scripts\/ops\/ancillary_phase\.ts --wait \d+$/;
	const RESTART = / restart dedalo$/;
	const AGAIN = './deploy/dedalo-image-update.sh --ancillary';
	const phases = (calls: string[]) => calls.filter((line) => PHASE.test(line)).length;
	/** `--ancillary` as an operator types it: no outcome file. */
	const byHand = (stack: Stack, ...args: string[]) => {
		const run = stack.drill.run(['--ancillary', ...args], {
			script: join(stack.dir, 'deploy', 'dedalo-image-update.sh'),
			cwd: stack.dir,
			env: { STUB_STATE: stack.state, ENGINE_BUN: process.execPath },
		});
		const calls = readFileSync(join(stack.state, 'calls.log'), 'utf8').split('\n').filter(Boolean);
		return { ...run, calls };
	};

	test('once, after the pin moved and the health check went green, then the engine restarted; the outcome is green / healthy', () => {
		const stack = makeStack();
		const result = runUpdate(stack, ['--version', '7.0.1']);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
		expect(phases(result.calls)).toBe(1);
		const phase = at(result.calls, PHASE);
		expect(result.calls[phase]).toContain('[DEDALO_VERSION=7.0.1]');
		expect(phase).toBeGreaterThan(at(result.calls, ENGINE_UP));
		expect(phase).toBeGreaterThan(at(result.calls, /Health/));
		expect(at(result.calls, RESTART)).toBeGreaterThan(phase);
		expect(result.calls.slice(at(result.calls, RESTART)).some((line) => /Health/.test(line))).toBe(
			true,
		);
	});

	for (const [name, state, says] of [
		['the phase fails', { ancillary_code: '1' }, ''],
		['the update lock of the engine stays held', { ancillary_code: '4' }, ''],
		['the release has no such program', { no_ancillary_program: '' }, 'Register tools'],
		['the engine does not come back from the restart', { restart_unhealthy: '' }, 'restart'],
	] as const) {
		test(`${name}: green / ancillary_failed, exit 3, NOTHING rolled back, the command that runs it again is named`, () => {
			const stack = makeStack({ state: { ...state } });
			const result = runUpdate(stack, [
				...['--version', '7.0.1', '--request-id', REQUEST_ID],
				...['--health-timeout', '5'],
			]);
			expect(result.code, result.stderr).toBe(3);
			expect(result.outcome).toMatchObject({
				request_id: REQUEST_ID,
				status: 'green',
				detail: 'ancillary_failed',
			});
			expect(validOutcome(result.outcome)).toBe(true);
			expect(result.env).toBe(repinned(stack, '7.0.1'));
			expect(result.stderr).toContain(AGAIN);
			expect(result.stderr).toContain(says);
			expect(result.stderr).not.toContain('ROLLING BACK');
			expect(result.calls.filter((line) => ENGINE_UP.test(line))).toHaveLength(1);
			// settled: the next update is not refused as interrupted
			expect(existsSync(join(stack.dir, MARKER))).toBe(false);
			expectStackHygiene(stack, result);
		});
	}

	test('a failed phase has written something: the engine is restarted all the same; a phase that never ran restarts nothing', () => {
		const failed = runUpdate(makeStack({ state: { ancillary_code: '1' } }), ['--version', '7.0.1']);
		expect(at(failed.calls, RESTART)).toBeGreaterThan(at(failed.calls, PHASE));
		const busy = runUpdate(makeStack({ state: { ancillary_code: '4' } }), ['--version', '7.0.1']);
		expect(at(busy.calls, RESTART)).toBe(-1);
	});

	for (const [name, flag] of [
		['before the phase started', 'signal_on_image_ls'],
		['during the phase', 'signal_on_ancillary'],
	] as const) {
		test(`KILLED ${name}: --recover runs it, settles green, rolls nothing back`, () => {
			const stack = makeStack({ state: { [flag]: 'KILL' } });
			const killed = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
			expect(killed.outcome).toBeNull();
			expect(readFileSync(join(stack.dir, MARKER), 'utf8')).toContain('healthy=1\n');
			rmSync(join(stack.state, flag), { force: true });
			const recovered = runUpdate(stack, ['--recover']);
			expect(recovered.code, recovered.stderr).toBe(0);
			expect(recovered.outcome).toMatchObject({
				request_id: REQUEST_ID,
				status: 'green',
				detail: 'healthy',
			});
			expect(phases(recovered.calls.slice(killed.calls.length))).toBe(1);
			expect(recovered.env).toBe(repinned(stack, '7.0.1'));
			expect(existsSync(join(stack.dir, MARKER))).toBe(false);
			// nothing left to do: a second recovery does not run it again
			const again = runUpdate(stack, ['--recover']);
			expect(phases(again.calls.slice(recovered.calls.length))).toBe(0);
		});
	}

	test("KILLED during the phase: the HOST UPDATER's next pass runs it and records the outcome", () => {
		const stack = makeStack({ state: { signal_on_ancillary: 'KILL' } });
		const killed = runUpdate(stack, ['--version', '7.0.1', '--request-id', REQUEST_ID]);
		const updater = join(stack.dir, 'deploy', 'dedalo-image-updater.sh');
		copyFileSync(join(REPO_ROOT, 'deploy', 'dedalo-image-updater.sh'), updater);
		const pass = stack.drill.run(['run', '--stack-dir', stack.dir], {
			script: updater,
			as: 'deploy/dedalo-image-updater.sh',
			cwd: stack.dir,
			env: { STUB_STATE: stack.state, ENGINE_BUN: process.execPath, TMPDIR: stack.state },
		});
		expect(pass.code, pass.stderr).toBe(0);
		expect(pass.stderr).toContain('finishing it');
		expect(pass.stderr).not.toContain('rolling it back');
		const calls = readFileSync(join(stack.state, 'calls.log'), 'utf8').split('\n').filter(Boolean);
		expect(phases(calls.slice(killed.calls.length))).toBe(1);
		expect(JSON.parse(readFileSync(join(stack.state, 'recorded_outcome'), 'utf8'))).toMatchObject({
			request_id: REQUEST_ID,
			status: 'green',
			detail: 'healthy',
		});
	});

	test('SIGTERM during the phase lets it finish: green, and no rollback', () => {
		const result = runUpdate(makeStack({ state: { signal_on_ancillary: 'TERM' } }), [
			'--version',
			'7.0.1',
		]);
		expect(result.code, result.stderr).toBe(0);
		expect(result.outcome).toMatchObject({ status: 'green', detail: 'healthy' });
	});

	test('never by --check, a refused update, a failed one or a rollback', () => {
		const never: [Record<string, string>, string[], string | null][] = [
			[{}, ['--version', '7.0.1', '--check'], null],
			[{}, ['--version', '6.9.9'], 'refused'],
			[{ pull_fail: '' }, ['--version', '7.0.1'], 'failed'],
			[{ health_1: 'unhealthy' }, ['--version', '7.0.1', '--health-timeout', '5'], 'rolled_back'],
		];
		for (const [state, args, status] of never) {
			const result = runUpdate(makeStack({ state }), args);
			expect(result.outcome?.status ?? null, result.stderr).toBe(status);
			expect(phases(result.calls)).toBe(0);
			expect(at(result.calls, RESTART)).toBe(-1);
		}
	});

	test('--ancillary by hand: the phase alone, as often as wanted; it changes no pin and takes the update lock', () => {
		const stack = makeStack();
		for (let time = 1; time <= 2; time++) {
			const run = byHand(stack);
			expect(run.code, run.stderr).toBe(0);
			expect(phases(run.calls)).toBe(time);
		}
		const calls = byHand(stack).calls;
		expect(at(calls, /^docker (tag|pull|rmi)|exec -T backup| up /)).toBe(-1);
		expect(readFileSync(stack.envFile, 'utf8')).toBe(stack.envBefore);
		expect(existsSync(join(stack.dir, '.dedalo-image-update.lock'))).toBe(false);
		writeFileSync(join(stack.state, 'ancillary_code'), '1');
		const failed = byHand(stack);
		expect(failed.code).toBe(3);
		expect(failed.stderr).toContain(AGAIN);
		// another update is running: its lock is honoured
		const lock = join(stack.dir, '.dedalo-image-update.lock');
		mkdirSync(lock);
		writeFileSync(join(lock, 'pid'), String(process.pid));
		const before = phases(failed.calls);
		const locked = byHand(stack);
		expect(locked.code).toBe(1);
		expect(phases(locked.calls)).toBe(before);
	});

	test('--ancillary beside an interrupted update is refused, and it takes no update argument', () => {
		const stack = makeStack({ state: { signal_on_up_1: 'KILL' } });
		runUpdate(stack, ['--version', '7.0.1']);
		const refused = byHand(stack);
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain('--recover');
		expect(phases(refused.calls)).toBe(0);
		for (const extra of [['--version', '7.0.1'], ['--check'], ['--recover']])
			expect(byHand(stack, ...extra).code).toBe(2);
	});
});

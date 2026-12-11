/**
 * THE IMAGE-UPDATE CHANNEL CLI — the one door the Docker HOST uses to talk to
 * the engine about image updates (installer unification D3/D4, 2026-10-09).
 *
 *   bun scripts/ops/image_update_channel.ts <verb> [--dir D]
 *
 *   check-target <tag>  may the RUNNING engine walk to <tag>
 *                       (X.Y.Z | X.Y.Z-(alpha|beta|rc).N | X.Y.Z-dev)?
 *                       exit 0 yes; exit 3 no, the reason id on stdout
 *                       (version_walk.ts WalkRefusal: downgrade_or_same_version |
 *                       version_skip | not_newer_release | channel_refused — or
 *                       malformed_version — or, when the walk is legal, the
 *                       data-version verdict: data_version_pending |
 *                       data_version_ahead | data_version_unreachable |
 *                       data_version_unknown)
 *   heartbeat           stdin: the host updater's heartbeat JSON; stamps seen_at
 *   claim               prints `<id> <tag>` when it claimed the pending request;
 *                       nothing when there is none (or one is already in flight)
 *   orphan              prints `<id> <tag>` of a request in flight nobody finished
 *   outcome             stdin: the outcome JSON dedalo-image-update.sh wrote
 *   status              prints the channel state as JSON
 *
 * Exit codes: 0 ok, 2 usage or invalid input, 3 check-target refusal.
 *
 * WHO CALLS IT. deploy/dedalo-image-update.sh (`check-target`, through
 * `docker compose exec`) and the opt-in host updater (every other verb). The
 * host never reads the channel files itself: it gets back only what this
 * program validated — a uuid and a tag grammar, or an exit code.
 *
 * WHY A LEAF. It runs inside the image the operator is about to replace, in
 * whatever state that engine is in — not yet installed included — and must answer
 * fast. So it imports the channel module, the version walk and the build
 * stamp only, never config.ts (which would demand a configured instance and
 * open the pool). The walk is THE rule the tree swap and the panel request use
 * (src/core/update/version_walk.ts identityWalkRefusal), so all three doors
 * agree by construction — and it starts from what this image CALLS ITSELF
 * (build_stamp.ts DEDALO_ENGINE_VERSION, read from the image's own expanded
 * build_info.txt), so a prerelease target is answered directly: `7.0.0-beta.6`
 * → `7.0.0-beta.7` is legal, `7.0.0` → `7.0.0-rc.1` is not. An engine that
 * predates the identity walk answers `malformed_version` there, which
 * deploy/dedalo-image-update.sh still re-asks as the data walk.
 *
 * THE DATA VERSION (RCY-075, the host half of RCX-150 / U-04). A legal walk
 * is not enough: the panel's request door (image_update_request.ts gate 7)
 * refuses while the installed data version is not the one the running code
 * declares — a pending rung would then run under the NEXT release's code, a
 * database ahead would be walked further — and the host's `--version` path
 * must refuse alike. This leaf opens no pool, so it asks the RUNNING engine:
 * GET /health over its own unix socket (SERVER_UNIX_SOCKET, read through
 * env.ts — no config.ts), whose `data_version.state` is the boot verdict
 * (boot_state.ts). Anything but `ok` refuses `data_version_<state>`; no socket,
 * no answer, or an answer without a verdict refuses `data_version_unknown`
 * (fail closed: the panel door refuses an unread version too). The host script
 * reads exit 3 as a refusal and prints the id — no deploy/ change needed.
 *
 * Gate: test/unit/image_update_channel_native.test.ts (executes every verb).
 */

import { readEnv } from '../../src/config/env.ts';
import type { DataVersionStateName } from '../../src/core/update/boot_state.ts';
import { DEDALO_ENGINE_VERSION } from '../../src/core/update/build_stamp.ts';
import {
	claimRequest,
	imageUpdateDir,
	orphanInflight,
	readChannelStatus,
	recordHeartbeat,
	recordOutcome,
} from '../../src/core/update/image_update_channel.ts';
import { parseImageTag, walkRefusalOf } from '../../src/core/update/version_walk.ts';

const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_REFUSED = 3;

const USAGE =
	'usage: image_update_channel.ts <check-target <tag> | heartbeat | claim | orphan | outcome | status> [--dir D]';

/** What a verb needs from the world — the seam the in-process path would use. */
export interface CliIo {
	stdin: () => Promise<string>;
	out: (line: string) => void;
	err: (line: string) => void;
	now: () => Date;
	/**
	 * The running engine's data-version verdict (default: its /health over
	 * SERVER_UNIX_SOCKET); null when it gave none.
	 */
	dataVersionState?: () => Promise<DataVersionStateName | null>;
}

interface Invocation {
	verb: string | undefined;
	args: string[];
	dir: string;
}

/** Split `--dir D` out of argv; everything else is positional. */
export function parseArgs(argv: readonly string[]): Invocation | null {
	const positional: string[] = [];
	let dir: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] !== '--dir') {
			positional.push(argv[i] as string);
			continue;
		}
		dir = argv[i + 1];
		if (dir === undefined || dir === '') return null;
		i++;
	}
	return { verb: positional[0], args: positional.slice(1), dir: imageUpdateDir(dir) };
}

async function checkTarget(args: readonly string[], io: CliIo): Promise<number> {
	if (args.length !== 1) return usage(io);
	const target = parseImageTag(args[0]);
	const refusal =
		target === null
			? 'malformed_version'
			: (walkRefusalOf(DEDALO_ENGINE_VERSION, target.identity, target.channel) ??
				(await dataVersionRefusal(io)));
	if (refusal === null) return EXIT_OK;
	io.out(refusal);
	return EXIT_REFUSED;
}

/** Every verdict /health may name (exhaustive over DataVersionStateName: a new one is a type error). */
const DATA_VERSION_STATES: Readonly<Record<DataVersionStateName, true>> = Object.freeze({
	ok: true,
	pending: true,
	ahead: true,
	unreachable: true,
	unknown: true,
});

/** `data_version_<state>` unless the running engine reports `ok` (RCY-075). */
async function dataVersionRefusal(io: CliIo): Promise<string | null> {
	const state = await (io.dataVersionState ?? runningDataVersionState)();
	return state === 'ok' ? null : `data_version_${state ?? 'unknown'}`;
}

/** How long the running engine may take to answer /health. */
const HEALTH_TIMEOUT_MS = 8_000;

/**
 * `data_version.state` of the running engine's /health (its own unix socket),
 * or null: no socket configured, no answer, or no verdict in it. A 503 body is
 * read too — /health is red exactly when the verdict matters most. A WEDGED
 * engine (accepts, never answers) is cut at `timeoutMs` and counts as no
 * answer: the host's `--version` refuses instead of hanging (review AB9; the
 * parameter is the gate's seam, the CLI always passes the default).
 */
export async function runningDataVersionState(
	socket: string = readEnv('SERVER_UNIX_SOCKET') ?? '',
	timeoutMs: number = HEALTH_TIMEOUT_MS,
): Promise<DataVersionStateName | null> {
	if (socket.trim() === '') return null;
	try {
		const response = await fetch('http://localhost/health', {
			unix: socket,
			signal: AbortSignal.timeout(timeoutMs),
		});
		const body = (await response.json()) as { data_version?: { state?: unknown } } | null;
		const state = body?.data_version?.state;
		return typeof state === 'string' && Object.hasOwn(DATA_VERSION_STATES, state)
			? (state as DataVersionStateName)
			: null;
	} catch {
		return null;
	}
}

/** stdin as JSON, or undefined when it is not JSON. */
async function readJson(io: CliIo): Promise<unknown> {
	try {
		return JSON.parse(await io.stdin());
	} catch {
		return undefined;
	}
}

async function heartbeat(invocation: Invocation, io: CliIo): Promise<number> {
	if (await recordHeartbeat(await readJson(io), io.now(), invocation.dir)) return EXIT_OK;
	io.err('heartbeat: invalid heartbeat on stdin');
	return EXIT_USAGE;
}

async function outcome(invocation: Invocation, io: CliIo): Promise<number> {
	if (await recordOutcome(await readJson(io), io.now(), invocation.dir)) return EXIT_OK;
	io.err('outcome: invalid outcome on stdin');
	return EXIT_USAGE;
}

async function claim(invocation: Invocation, io: CliIo): Promise<number> {
	const result = await claimRequest(io.now(), invocation.dir);
	if (result.kind === 'claimed') io.out(`${result.inflight.id} ${result.inflight.tag}`);
	if (result.kind === 'malformed')
		io.err('claim: the pending request was malformed — recorded as refused');
	return EXIT_OK;
}

async function orphan(invocation: Invocation, io: CliIo): Promise<number> {
	const result = await orphanInflight(io.now(), invocation.dir);
	if (result.kind === 'orphan') io.out(`${result.inflight.id} ${result.inflight.tag}`);
	if (result.kind === 'malformed')
		io.err('orphan: the request in flight was malformed — recorded as interrupted');
	return EXIT_OK;
}

async function status(invocation: Invocation, io: CliIo): Promise<number> {
	io.out(JSON.stringify(await readChannelStatus(io.now(), invocation.dir)));
	return EXIT_OK;
}

function usage(io: CliIo): number {
	io.err(USAGE);
	return EXIT_USAGE;
}

/** The verbs that take no positional argument. */
const NO_ARG_VERBS: Readonly<
	Record<string, (invocation: Invocation, io: CliIo) => number | Promise<number>>
> = Object.freeze({ heartbeat, outcome, claim, orphan, status });

/** Run one invocation; resolves the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
	const invocation = parseArgs(argv);
	if (invocation === null || invocation.verb === undefined) return usage(io);
	if (invocation.verb === 'check-target') return checkTarget(invocation.args, io);
	const verb = NO_ARG_VERBS[invocation.verb];
	if (verb === undefined || invocation.args.length > 0) return usage(io);
	return await verb(invocation, io);
}

if (import.meta.main) {
	const code = await runCli(process.argv.slice(2), {
		stdin: () => Bun.stdin.text(),
		out: (line) => process.stdout.write(`${line}\n`),
		err: (line) => process.stderr.write(`${line}\n`),
		now: () => new Date(),
	});
	process.exit(code);
}

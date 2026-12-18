/**
 * image_update_channel_native — the image-update channel CLI, EXECUTED
 * (installer unification D3/D4, 2026-10-09).
 *
 * scripts/ops/image_update_channel.ts is the ONLY door the Docker host uses to
 * talk to the engine about image updates: deploy/dedalo-image-update.sh asks
 * `check-target`, the opt-in host updater runs every other verb through
 * `docker compose exec|run`. So every verb is run here as the host runs it — a
 * real `bun` process, argv, stdin, exit code, stdout — against a scratch
 * `--dir`, and the files it leaves are read back.
 *
 * What is pinned:
 *   1. check-target's verdict IS the walk rule: for a census of targets around
 *      the running version, exit 0 ⇔ the identity walk answers null (and, for
 *      a release or -dev tag, ⇔ the data walk assertLinearUpgrade does), and a
 *      refusal prints the id walkRefusalOf names (or malformed_version). The
 *      CLI runs from an engine tree that calls itself the RELEASE of the data
 *      version (test/helpers/engine_cli_tree.ts): the checkout's own identity
 *      is `.dev` on a branch and the tag on a release commit, and the walk
 *      starts from it. The prerelease rows are gate 15
 *      (release_identity_walk_native);
 *   2. heartbeat / outcome accept exactly the closed shapes and stamp their
 *      own instant (seen_at / recorded_at are the CLI's, never the host's);
 *   3. claim moves request → inflight atomically and prints `<id> <tag>`;
 *      a malformed request becomes a `refused / malformed_request` outcome;
 *   4. orphan reports a request in flight; outcome clears it when it answers it;
 *   5. modes: the dir 0750 and every file 0640, whatever the umask;
 *   6. check-target asks the RUNNING engine's data-version verdict (RCY-075):
 *      a stub engine answers /health on a scratch unix socket (its own process —
 *      the CLI is spawned synchronously), every non-ok verdict, a 503 body, no
 *      verdict, no socket and a dead socket each refuse `data_version_<state>`
 *      after a legal walk; the walk's own refusal is printed first.
 *      A WEDGED engine (accepts, never answers) is cut at the /health timeout
 *      (runningDataVersionState's bound, in-process with a short one): no verdict.
 *   7. VERSION SKEW: the host programs (the checkout's) and the engine (the image's) are
 *      of different releases during an update. A well-formed id this engine does not know
 *      in a DESCRIPTIVE field (an outcome's detail / mode, a heartbeat's mode / verify)
 *      reads as that field's neutral value and the rest of the file stands; in a field
 *      something DECIDES on (an outcome's status, a request's channel) it still refuses
 *      the file; a malformed value is refused whole and never echoed. Every field of the
 *      three files has its disposition in a table, so a new one must be decided.
 *
 * Hermetic: no DB, no network — scratch dirs and sockets under the OS tmp dir.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runningDataVersionState } from '../../scripts/ops/image_update_channel.ts';
import {
	ensureChannelDir,
	type ImageUpdateRequest,
	OUTCOME_DETAILS,
	OUTCOME_STATUSES,
	readChannelStatus,
	recordOutcome,
	UNKNOWN_OUTCOME_DETAIL,
	writeRequest,
} from '../../src/core/update/image_update_channel.ts';
import { DEDALO_DATA_VERSION, DEDALO_NEXT_RELEASE } from '../../src/core/update/version.ts';
import {
	assertLinearUpgrade,
	parseImageTag,
	walkRefusalOf,
} from '../../src/core/update/version_walk.ts';
import { createHealthStubs, engineCliAt } from '../helpers/engine_cli_tree.ts';

const SCRATCH: string[] = [];
/** The running engine: the stable release of this checkout's data version. */
const RUNNING = DEDALO_DATA_VERSION.join('.');
const ENGINE_ROOT = mkdtempSync(join(tmpdir(), 'dedalo_image_channel_engine_'));
SCRATCH.push(ENGINE_ROOT);
const CLI = engineCliAt(ENGINE_ROOT, RUNNING);

afterAll(() => {
	for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

/** A fresh channel dir (not created yet: the CLI creates it with its own mode). */
function scratchDir(): string {
	const parent = mkdtempSync(join(tmpdir(), 'dedalo_image_channel_'));
	SCRATCH.push(parent);
	return join(parent, 'image_update');
}

interface Run {
	code: number;
	out: string;
	err: string;
}

/** Stub ENGINES answering /health on scratch sockets (test/helpers/engine_cli_tree.ts createHealthStubs). */
const { healthStub, hungStub, stop: stopStubs } = createHealthStubs();
afterAll(stopStubs);

/** The engine every walk-census run asks: data version `ok`. */
const OK_ENGINE = await healthStub({ status: 'ok', data_version: { state: 'ok' } });

/** Run the CLI exactly as the host does (inside the container: SERVER_UNIX_SOCKET names the engine). */
function cli(args: string[], stdin?: string, socket: string = OK_ENGINE): Run {
	const result = Bun.spawnSync([process.execPath, CLI, ...args], {
		stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
		stdout: 'pipe',
		stderr: 'pipe',
		env: { ...Bun.env, SERVER_UNIX_SOCKET: socket },
	});
	return {
		code: result.exitCode ?? -1,
		out: result.stdout.toString().trim(),
		err: result.stderr.toString().trim(),
	};
}

const [MAJOR, MINOR, PATCH] = DEDALO_DATA_VERSION;

/** The census of targets around the running version (each a tag the code server could name). */
const TARGETS: readonly string[] = [
	`${MAJOR}.${MINOR}.${PATCH + 1}`, // next patch
	`${MAJOR}.${MINOR + 1}.0`, // next minor
	`${MAJOR + 1}.0.0`, // next major
	`${MAJOR}.${MINOR}.${PATCH}`, // same version, release channel
	`${MAJOR}.${MINOR}.${PATCH}-dev`, // same version, developer image
	`${MAJOR}.${MINOR}.${PATCH + 1}-dev`, // next patch, developer image
	`${MAJOR}.${MINOR}.${PATCH + 2}`, // patch skip
	`${MAJOR}.${MINOR + 2}.0`, // minor skip
	`${MAJOR}.${MINOR + 1}.1`, // minor bump not on .0
	`${MAJOR + 2}.0.0`, // major skip
	`${MAJOR + 1}.1.0`, // major bump not on .0.0
	...(PATCH > 0 ? [`${MAJOR}.${MINOR}.${PATCH - 1}`] : []), // downgrade (patch)
	...(MAJOR > 0 ? [`${MAJOR - 1}.9.9`] : []), // downgrade (major)
];

const MALFORMED: readonly string[] = [
	'7.0',
	'v7.0.1',
	'7.0.1.dev', // an identity, never a tag
	'7.0.1-pre.1', // not a prerelease label (owner Q9: alpha|beta|rc)
	'7.0.1-beta.01', // non-canonical number
	'7.0.1-beta',
	'07.0.1',
	'7.0.1;id',
	'',
];

function uuid(): string {
	return crypto.randomUUID();
}

function request(tag: string): ImageUpdateRequest {
	const parsed = parseImageTag(tag);
	if (parsed === null) throw new Error(`bad fixture tag ${tag}`);
	return {
		schema: 1,
		id: uuid(),
		tag,
		version: parsed.version,
		channel: parsed.channel,
		from_version: DEDALO_DATA_VERSION.join('.'),
		requested_at: new Date().toISOString(),
		requested_by: -1,
	};
}

const HEARTBEAT = {
	schema: 1,
	interval_seconds: 60,
	mode: 'pull',
	image: 'ghcr.io/dedalia-org/dedalo',
	pinned: DEDALO_DATA_VERSION.join('.'),
	verify: 'cosign',
	running_digest: `sha256:${'a'.repeat(64)}`,
};

/** An outcome exactly as deploy/dedalo-image-update.sh writes it (its documented shape). */
function outcome(requestId: string | null, overrides: Record<string, unknown> = {}) {
	return {
		schema: 1,
		request_id: requestId,
		from: DEDALO_DATA_VERSION.join('.'),
		to: `${MAJOR}.${MINOR}.${PATCH + 1}`,
		mode: 'pull',
		image: 'ghcr.io/dedalia-org/dedalo',
		status: 'green',
		detail: 'healthy',
		backup: '/backups/db/2026-10-09_101010.pre-image-update.custom.backup',
		digest: `sha256:${'b'.repeat(64)}`,
		started_at: '2026-10-09T10:10:10Z',
		finished_at: '2026-10-09T10:14:02Z',
		...overrides,
	};
}

function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, 'utf8'));
}

function modeOf(path: string): number {
	return statSync(path).mode & 0o777;
}

describe('check-target: the verdict IS the walk rule', () => {
	test('the census is populated and has both verdicts (anti-vacuity)', () => {
		const verdicts = TARGETS.map((tag) => {
			const parsed = parseImageTag(tag);
			return parsed === null
				? 'malformed'
				: assertLinearUpgrade(DEDALO_DATA_VERSION, parsed.triple, parsed.channel);
		});
		expect(TARGETS.length).toBeGreaterThanOrEqual(11);
		expect(verdicts.filter((verdict) => verdict === null).length).toBeGreaterThanOrEqual(4);
		expect(verdicts.filter((verdict) => verdict !== null).length).toBeGreaterThanOrEqual(6);
	});

	for (const tag of TARGETS) {
		test(`${tag}: exit and reason equal assertLinearUpgrade / walkRefusalOf`, () => {
			const parsed = parseImageTag(tag);
			if (parsed === null) throw new Error(`census tag ${tag} does not parse`);
			const expected = walkRefusalOf(RUNNING, parsed.identity, parsed.channel);
			// the identity walk never admits what the triple walk refuses; the one
			// legacy relaxation the triple walk keeps is a same-triple developer build
			// (the identity order decides that one)
			const triple = assertLinearUpgrade(DEDALO_DATA_VERSION, parsed.triple, parsed.channel);
			if (expected === null) expect(triple, tag).toBeNull();
			else if (triple === null)
				expect(parsed.identity.endsWith('-dev') && parsed.triple.join('.') === RUNNING, tag).toBe(
					true,
				);
			const run = cli(['check-target', tag, '--dir', scratchDir()]);
			expect(run.code).toBe(expected === null ? 0 : 3);
			expect(run.out).toBe(expected ?? '');
		});
	}

	test('the same version is refused on the release channel and accepted as a developer image', () => {
		const same = DEDALO_DATA_VERSION.join('.');
		expect(cli(['check-target', same]).out).toBe('not_newer_release');
		// nothing moves back: the nightly of the running release sorts BELOW it (dev < stable)
		expect(cli(['check-target', `${same}-dev`]).code).toBe(3);
		// the nightly of the next patch triple is the admitted forward move (dev channel, above the release)
		expect(cli(['check-target', `${MAJOR}.${MINOR}.${PATCH + 1}-dev`]).code).toBe(0);
	});

	for (const tag of MALFORMED) {
		test(`malformed '${tag}' → exit 3, malformed_version`, () => {
			const run = cli(['check-target', tag]);
			expect(run.code).toBe(3);
			expect(run.out).toBe('malformed_version');
		});
	}

	test('usage errors exit 2 and print nothing on stdout', () => {
		for (const args of [
			[],
			['check-target'],
			['check-target', '7.0.1', 'x'],
			['nope'],
			['status', '--dir'],
		]) {
			const run = cli(args);
			expect(run.code, args.join(' ')).toBe(2);
			expect(run.out).toBe('');
		}
	});
});

describe('check-target asks the running engine its data version (RCY-075, U-04 host half)', () => {
	/** A target the walk admits from RUNNING (the next patch). */
	const LEGAL = `${MAJOR}.${MINOR}.${PATCH + 1}`;
	/** A target the walk refuses (a patch skip). */
	const SKIP = `${MAJOR}.${MINOR}.${PATCH + 2}`;

	test('precondition: LEGAL is a legal walk and SKIP is not', () => {
		const legal = parseImageTag(LEGAL);
		const skip = parseImageTag(SKIP);
		expect(legal && walkRefusalOf(RUNNING, legal.identity, legal.channel)).toBeNull();
		expect(skip && walkRefusalOf(RUNNING, skip.identity, skip.channel)).not.toBeNull();
		expect(cli(['check-target', LEGAL]).code, 'the ok engine admits a legal walk').toBe(0);
	});

	for (const state of ['pending', 'ahead', 'unreachable', 'unknown'] as const) {
		test(`${state}: a legal walk is refused data_version_${state} (exit 3)`, async () => {
			const socket = await healthStub({ status: 'ok', data_version: { state } });
			const run = cli(['check-target', LEGAL], undefined, socket);
			expect(run).toMatchObject({ code: 3, out: `data_version_${state}` });
		});
	}

	test('a RED /health (503) is read: its verdict refuses', async () => {
		const socket = await healthStub(
			{ status: 'error', needs_human: true, data_version: { state: 'unreachable' } },
			503,
		);
		expect(cli(['check-target', LEGAL], undefined, socket)).toMatchObject({
			code: 3,
			out: 'data_version_unreachable',
		});
	});

	test('no verdict, a foreign verdict, no socket, a dead socket → data_version_unknown (fail closed)', async () => {
		const silent = await healthStub({ status: 'ok' });
		const foreign = await healthStub({ status: 'ok', data_version: { state: 'zz_bogus' } });
		const deadDir = mkdtempSync(join(tmpdir(), 'dd_ic_'));
		SCRATCH.push(deadDir);
		const dead = join(deadDir, 'nobody.sock');
		for (const socket of [silent, foreign, '', dead]) {
			expect(cli(['check-target', LEGAL], undefined, socket), socket).toMatchObject({
				code: 3,
				out: 'data_version_unknown',
			});
		}
	});

	test('a WEDGED engine (accepts, never answers) is cut at the timeout: no verdict, never a hang (AB9)', async () => {
		const socket = await hungStub();
		const started = performance.now();
		expect(await runningDataVersionState(socket, 300)).toBeNull();
		const elapsed = performance.now() - started;
		expect(elapsed).toBeGreaterThanOrEqual(250); // it really waited on the engine…
		expect(elapsed).toBeLessThan(5_000); // …and did not hang past its bound
	}, 10_000);

	test('the walk refuses first: a skip names the walk reason even over a pending database', async () => {
		const socket = await healthStub({ status: 'ok', data_version: { state: 'pending' } });
		const skip = parseImageTag(SKIP);
		const run = cli(['check-target', SKIP], undefined, socket);
		expect(run.code).toBe(3);
		expect(run.out).toBe(skip ? (walkRefusalOf(RUNNING, skip.identity, skip.channel) ?? '') : '');
	});
});

describe('heartbeat', () => {
	test('a valid heartbeat is stored with the CLI’s own seen_at, dir 0750 and file 0640', async () => {
		const dir = scratchDir();
		const before = Date.now();
		const run = cli(['heartbeat', '--dir', dir], JSON.stringify(HEARTBEAT));
		expect(run.code).toBe(0);
		const stored = readJson(join(dir, 'host_updater.json'));
		expect({ ...stored, seen_at: undefined }).toEqual({ ...HEARTBEAT, seen_at: undefined });
		expect(Date.parse(stored.seen_at as string)).toBeGreaterThanOrEqual(before - 1000);
		expect(modeOf(dir)).toBe(0o750);
		expect(modeOf(join(dir, 'host_updater.json'))).toBe(0o640);
		expect((await readChannelStatus(new Date(), dir)).host_updater.state).toBe('alive');
	});

	test('a host-supplied seen_at is refused (the instant is the engine’s)', () => {
		const dir = scratchDir();
		const run = cli(
			['heartbeat', '--dir', dir],
			JSON.stringify({ ...HEARTBEAT, seen_at: '2030-01-01T00:00:00Z' }),
		);
		expect(run.code).toBe(2);
		expect(existsSync(join(dir, 'host_updater.json'))).toBe(false);
	});

	const INVALID: Record<string, unknown> = {
		'not JSON': '{',
		'an extra key': { ...HEARTBEAT, docker_sock: '/var/run/docker.sock' },
		'an interval below 10 s': { ...HEARTBEAT, interval_seconds: 5 },
		'an interval above an hour': { ...HEARTBEAT, interval_seconds: 3601 },
		'an image WITH a tag': { ...HEARTBEAT, image: 'ghcr.io/dedalia-org/dedalo:7.0.1' },
		'a pinned version outside the tag grammar': { ...HEARTBEAT, pinned: 'latest' },
		'a malformed digest': { ...HEARTBEAT, running_digest: 'sha256:abc' },
		'a wrong schema': { ...HEARTBEAT, schema: 2 },
	};
	for (const [what, body] of Object.entries(INVALID)) {
		test(`refused: ${what}`, () => {
			const dir = scratchDir();
			const run = cli(
				['heartbeat', '--dir', dir],
				typeof body === 'string' ? body : JSON.stringify(body),
			);
			expect(run.code).toBe(2);
			expect(existsSync(join(dir, 'host_updater.json'))).toBe(false);
		});
	}
});

describe('host-reported tags read the host grammar (design step 6): a prerelease pin and outcome are RECORDED', () => {
	const data = DEDALO_DATA_VERSION.join('.');
	// The installer pins every beta stack at its own `X.Y.Z-beta.N` (design step 5) and
	// the host library writes such tags back; a reader refusing them blinded the panel.
	test.each([`${data}-beta.7`, `${data}-rc.1`, `${data}-alpha.0`])(
		'heartbeat pinned %p is stored',
		(pinned) => {
			const dir = scratchDir();
			expect(cli(['heartbeat', '--dir', dir], JSON.stringify({ ...HEARTBEAT, pinned })).code).toBe(
				0,
			);
			expect(readJson(join(dir, 'host_updater.json')).pinned).toBe(pinned);
		},
	);

	test.each([`${data}.dev`, `${data}-pre.1`, `${data}-beta.01`, `${data}-beta`])(
		'heartbeat pinned %p (no image tag) is refused',
		(pinned) => {
			const dir = scratchDir();
			expect(cli(['heartbeat', '--dir', dir], JSON.stringify({ ...HEARTBEAT, pinned })).code).toBe(
				2,
			);
		},
	);

	test('an outcome from/to a prerelease is recorded', async () => {
		const dir = scratchDir();
		const body = outcome(null, { from: `${data}-beta.6`, to: `${data}-beta.7` });
		expect(cli(['outcome', '--dir', dir], JSON.stringify(body)).code).toBe(0);
		expect((await readChannelStatus(new Date(), dir)).last_outcome).toMatchObject({
			from: `${data}-beta.6`,
			to: `${data}-beta.7`,
		});
	});

	test('a REQUEST still targets only what the engine walks: a prerelease target is refused (identity walk: design step 9c)', async () => {
		const dir = scratchDir();
		const pending = { ...request(`${MAJOR}.${MINOR}.${PATCH + 1}`), tag: `${data}-beta.7` };
		expect(await writeRequest(pending, dir)).toEqual({ ok: false, reason: 'invalid' });
	});
});

describe('from_version — the asking engine names itself by its RELEASE IDENTITY (design gate 5)', () => {
	const data = DEDALO_DATA_VERSION.join('.');
	// A private grammar here once refused a prerelease engine's OWN request: every
	// image-update click from a `7.0.0-beta.6` failed its own validation.
	// a developer engine names itself by the NEXT triple (version.ts)
	const next = DEDALO_NEXT_RELEASE.join('.');
	test.each([data, `${next}-dev`, `${data}-alpha.1`, `${data}-beta.6`, `${data}-rc.2`])(
		'%p is written, and the host claims it',
		async (fromVersion) => {
			const dir = scratchDir();
			const pending = { ...request(`${MAJOR}.${MINOR}.${PATCH + 1}`), from_version: fromVersion };
			expect(await writeRequest(pending, dir)).toEqual({ ok: true });
			expect(cli(['claim', '--dir', dir]).out.trim()).toBe(`${pending.id} ${pending.tag}`);
		},
	);

	test.each([
		`${data}-pre.1`,
		`${data}-beta`,
		`${data}-beta.01`,
		`v${data}`,
		`${data}.dev`, // the retired dotted spelling
		'',
		`${data}-beta.${'9'.repeat(70)}`,
	])('%p is not an identity: refused, nothing written', async (fromVersion) => {
		const dir = scratchDir();
		const pending = { ...request(`${MAJOR}.${MINOR}.${PATCH + 1}`), from_version: fromVersion };
		expect(await writeRequest(pending, dir)).toEqual({ ok: false, reason: 'invalid' });
		expect(existsSync(join(dir, 'request.json'))).toBe(false);
	});
});

describe('claim / orphan / outcome', () => {
	test('nothing pending: claim and orphan print nothing, exit 0', () => {
		const dir = scratchDir();
		expect(cli(['claim', '--dir', dir])).toEqual({ code: 0, out: '', err: '' });
		expect(cli(['orphan', '--dir', dir])).toEqual({ code: 0, out: '', err: '' });
	});

	test('claim moves the request in flight and prints `<id> <tag>`; a second claim prints nothing', async () => {
		const dir = scratchDir();
		const pending = request(`${MAJOR}.${MINOR}.${PATCH + 1}`);
		expect(await writeRequest(pending, dir)).toEqual({ ok: true });
		expect(modeOf(join(dir, 'request.json'))).toBe(0o640);

		const run = cli(['claim', '--dir', dir]);
		expect(run).toEqual({ code: 0, out: `${pending.id} ${pending.tag}`, err: '' });
		expect(existsSync(join(dir, 'request.json'))).toBe(false);
		const inflight = readJson(join(dir, 'inflight.json'));
		expect({ ...inflight, claimed_at: undefined }).toEqual({ ...pending, claimed_at: undefined });
		expect(Number.isNaN(Date.parse(inflight.claimed_at as string))).toBe(false);
		expect(modeOf(join(dir, 'inflight.json'))).toBe(0o640);

		expect(cli(['claim', '--dir', dir]).out).toBe('');
		// orphan sees the request in flight (the host died before `outcome`)
		expect(cli(['orphan', '--dir', dir]).out).toBe(`${pending.id} ${pending.tag}`);
	});

	test('a developer request is claimed with its -dev tag', async () => {
		const dir = scratchDir();
		const pending = request(`${MAJOR}.${MINOR}.${PATCH}-dev`);
		expect(await writeRequest(pending, dir)).toEqual({ ok: true });
		expect(cli(['claim', '--dir', dir]).out).toBe(`${pending.id} ${MAJOR}.${MINOR}.${PATCH}-dev`);
	});

	test('a malformed request is never claimed: it becomes a refused / malformed_request outcome', async () => {
		const dir = scratchDir();
		cli(['status', '--dir', dir]); // creates nothing
		await writeRequest(request(`${MAJOR}.${MINOR}.${PATCH + 1}`), dir);
		// tamper: a tag that does not name the version it claims
		const path = join(dir, 'request.json');
		writeFileSync(path, JSON.stringify({ ...readJson(path), tag: '9.9.9' }));
		const run = cli(['claim', '--dir', dir]);
		expect(run.code).toBe(0);
		expect(run.out).toBe('');
		expect(existsSync(path)).toBe(false);
		expect(existsSync(join(dir, 'inflight.json'))).toBe(false);
		const recorded = readJson(join(dir, 'last_outcome.json'));
		expect(recorded.status).toBe('refused');
		expect(recorded.detail).toBe('malformed_request');
		expect(recorded.request_id).toBeNull();
	});

	test('an outcome answering the request in flight is recorded and clears it', async () => {
		const dir = scratchDir();
		const pending = request(`${MAJOR}.${MINOR}.${PATCH + 1}`);
		await writeRequest(pending, dir);
		cli(['claim', '--dir', dir]);
		const result = outcome(pending.id);
		const run = cli(['outcome', '--dir', dir], JSON.stringify(result));
		expect(run.code).toBe(0);
		const recorded = readJson(join(dir, 'last_outcome.json'));
		expect({ ...recorded, recorded_at: undefined }).toEqual({ ...result, recorded_at: undefined });
		expect(modeOf(join(dir, 'last_outcome.json'))).toBe(0o640);
		expect(existsSync(join(dir, 'inflight.json'))).toBe(false);
		expect((await readChannelStatus(new Date(), dir)).request).toBeNull();
	});

	test('an outcome for ANOTHER request is recorded but leaves the one in flight alone', async () => {
		const dir = scratchDir();
		const pending = request(`${MAJOR}.${MINOR}.${PATCH + 1}`);
		await writeRequest(pending, dir);
		cli(['claim', '--dir', dir]);
		expect(cli(['outcome', '--dir', dir], JSON.stringify(outcome(uuid()))).code).toBe(0);
		expect(existsSync(join(dir, 'inflight.json'))).toBe(true);
	});

	test('the script’s early-refusal shape is accepted (mode null, from empty, request id null)', () => {
		const dir = scratchDir();
		const early = outcome(null, {
			from: '',
			mode: null,
			image: '',
			status: 'refused',
			detail: 'env_incomplete',
			backup: null,
			digest: null,
		});
		expect(cli(['outcome', '--dir', dir], JSON.stringify(early)).code).toBe(0);
	});

	const INVALID: Record<string, Record<string, unknown>> = {
		'an unknown status': { status: 'maybe' },
		'an extra key': { note: 'hello' },
		'a request id that is not a uuid v4': { request_id: '12345' },
		'a relative backup path': { backup: 'backups/db/x' },
		'an image with a tag': { image: 'ghcr.io/dedalia-org/dedalo:7.0.1' },
		'a host-supplied recorded_at': { recorded_at: '2026-10-09T10:14:02Z' },
	};
	for (const [what, overrides] of Object.entries(INVALID)) {
		test(`outcome refused: ${what}`, () => {
			const dir = scratchDir();
			const run = cli(['outcome', '--dir', dir], JSON.stringify(outcome(uuid(), overrides)));
			expect(run.code).toBe(2);
			expect(existsSync(join(dir, 'last_outcome.json'))).toBe(false);
		});
	}

	test('status prints the channel as JSON (the verb the operator can read by hand)', async () => {
		const dir = scratchDir();
		cli(['heartbeat', '--dir', dir], JSON.stringify(HEARTBEAT));
		const pending = request(`${MAJOR}.${MINOR}.${PATCH + 1}`);
		await writeRequest(pending, dir);
		const status = JSON.parse(cli(['status', '--dir', dir]).out);
		expect(status.host_updater.state).toBe('alive');
		expect(status.request.id).toBe(pending.id);
		expect(status.request.state).toBe('requested');
		expect(status.last_outcome).toBeNull();
	});
});

describe('version skew: an id from a newer release never hides what IS known', () => {
	/** A well-formed machine id no release knows — what a newer host program would write. */
	const FUTURE = 'zz_future_id';
	const last = (dir: string) => join(dir, 'last_outcome.json');
	/** A channel file as another engine (or a hand) left it, past the CLI's own validation. */
	function plant(dir: string, file: string, value: unknown): void {
		ensureChannelDir(dir);
		writeFileSync(join(dir, file), JSON.stringify(value));
	}

	async function claimed(): Promise<{ dir: string; id: string }> {
		const dir = scratchDir();
		const pending = request(`${MAJOR}.${MINOR}.${PATCH + 1}`);
		await writeRequest(pending, dir);
		expect(cli(['claim', '--dir', dir]).out).toContain(pending.id);
		return { dir, id: pending.id };
	}

	test.each([...OUTCOME_STATUSES])(
		'outcome %p with an unknown detail: the status stands and the request is answered',
		async (status) => {
			const { dir, id } = await claimed();
			const run = cli(
				['outcome', '--dir', dir],
				JSON.stringify(outcome(id, { status, detail: FUTURE })),
			);
			expect(run.code).toBe(0);
			const stored = readJson(last(dir));
			expect(stored).toMatchObject({ request_id: id, status, detail: UNKNOWN_OUTCOME_DETAIL });
			expect(readFileSync(last(dir), 'utf8')).not.toContain(FUTURE);
			// answered, so the orphan sweep has nothing to settle as `interrupted`
			expect(existsSync(join(dir, 'inflight.json'))).toBe(false);
			expect(cli(['orphan', '--dir', dir]).out).toBe('');
			expect((await readChannelStatus(new Date(), dir)).last_outcome).toMatchObject({
				status,
				detail: UNKNOWN_OUTCOME_DETAIL,
			});
		},
	);

	test('every KNOWN detail is recorded as itself — the neutral id is none of them', async () => {
		expect(OUTCOME_DETAILS.length).toBeGreaterThanOrEqual(18);
		expect(OUTCOME_DETAILS as readonly string[]).not.toContain(UNKNOWN_OUTCOME_DETAIL);
		const dir = scratchDir();
		for (const detail of OUTCOME_DETAILS) {
			expect(await recordOutcome(outcome(null, { detail }), new Date(), dir), detail).toBe(true);
			expect(readJson(last(dir)).detail).toBe(detail);
		}
	});

	test('an unknown STATUS is refused, whatever its detail; the request stays in flight', async () => {
		const { dir, id } = await claimed();
		for (const detail of ['healthy', FUTURE]) {
			const body = JSON.stringify(outcome(id, { status: FUTURE, detail }));
			expect(cli(['outcome', '--dir', dir], body).code, detail).toBe(2);
		}
		expect(existsSync(last(dir))).toBe(false);
		expect(existsSync(join(dir, 'inflight.json'))).toBe(true);
	});

	const MALFORMED_IDS: Record<string, unknown> = {
		'a number': 918273,
		null: null,
		'an object': { zz_inner: 'zz_text' },
		'an array holding a known id': ['healthy'],
		empty: '',
		'over-long': 'z'.repeat(65),
		'two words': 'zz two words',
		'upper case': 'ZZ_LOUD',
		markup: '<b>zz</b>',
		'a known id with a newline': 'healthy\n',
	};
	for (const [what, value] of Object.entries(MALFORMED_IDS)) {
		test(`a malformed detail is refused whole and never echoed: ${what}`, async () => {
			const dir = scratchDir();
			const body = outcome(null, { detail: value });
			const run = cli(['outcome', '--dir', dir], JSON.stringify(body));
			expect(run).toMatchObject({
				code: 2,
				out: '',
				err: 'outcome: invalid outcome on stdin',
			});
			expect(existsSync(last(dir))).toBe(false);
			// …nor served from a file some other writer left there
			plant(dir, 'last_outcome.json', { ...body, recorded_at: '2026-10-09T10:14:03Z' });
			expect((await readChannelStatus(new Date(), dir)).last_outcome).toBeNull();
		});
	}

	test('a detail missing altogether is refused; the longest legal id is accepted', async () => {
		const dir = scratchDir();
		const { detail: _detail, ...without } = outcome(null);
		expect(cli(['outcome', '--dir', dir], JSON.stringify(without)).code).toBe(2);
		expect(await recordOutcome(outcome(null, { detail: 'z'.repeat(64) }), new Date(), dir)).toBe(
			true,
		);
		expect(readJson(last(dir)).detail).toBe(UNKNOWN_OUTCOME_DETAIL);
	});

	test('a file a NEWER engine stored (then rolled back) reads the same way', async () => {
		const dir = scratchDir();
		const at = new Date().toISOString();
		plant(dir, 'last_outcome.json', {
			...outcome(null, { status: 'rolled_back', detail: FUTURE, mode: FUTURE }),
			recorded_at: at,
		});
		plant(dir, 'host_updater.json', { ...HEARTBEAT, mode: FUTURE, verify: FUTURE, seen_at: at });
		const printed = cli(['status', '--dir', dir]).out;
		expect(printed).not.toContain(FUTURE);
		const status = JSON.parse(printed);
		expect(status.last_outcome).toMatchObject({
			status: 'rolled_back',
			detail: UNKNOWN_OUTCOME_DETAIL,
			mode: null,
		});
		expect(status.host_updater).toMatchObject({ state: 'alive', mode: null, verify: null });
	});

	test('a heartbeat with an unknown mode or verify is still a heartbeat: alive, the field null', async () => {
		for (const key of ['mode', 'verify'] as const) {
			const dir = scratchDir();
			const body = JSON.stringify({ ...HEARTBEAT, [key]: FUTURE });
			expect(cli(['heartbeat', '--dir', dir], body).code, key).toBe(0);
			const { host_updater } = await readChannelStatus(new Date(), dir);
			const { schema: _schema, ...told } = HEARTBEAT;
			expect(host_updater).toMatchObject({ ...told, state: 'alive', [key]: null });
		}
	});

	/** What one unknown-but-well-formed id does in each field: the value it reads as, or a refusal. */
	const REFUSED = Symbol('refused');
	const DISPOSITIONS: {
		file: string;
		valid: Record<string, unknown>;
		read: (dir: string) => Promise<unknown>;
		fields: Record<string, unknown>;
	}[] = [
		{
			file: 'last_outcome.json',
			valid: { ...outcome(null), recorded_at: '2026-10-09T10:14:03Z' },
			read: async (dir) => (await readChannelStatus(new Date(), dir)).last_outcome,
			fields: {
				schema: REFUSED,
				request_id: REFUSED,
				from: REFUSED,
				to: REFUSED,
				mode: null,
				image: FUTURE, // an open grammar: any repository name is a value, not an unknown id
				status: REFUSED,
				detail: UNKNOWN_OUTCOME_DETAIL,
				backup: REFUSED,
				digest: REFUSED,
				started_at: REFUSED,
				finished_at: REFUSED,
				recorded_at: REFUSED,
			},
		},
		{
			file: 'host_updater.json',
			valid: { ...HEARTBEAT, seen_at: '2026-10-09T10:14:03Z' },
			read: async (dir) => {
				const view = (await readChannelStatus(new Date(), dir)).host_updater;
				return view.state === 'absent' ? null : view;
			},
			fields: {
				schema: REFUSED,
				interval_seconds: REFUSED,
				mode: null,
				image: FUTURE, // an open grammar: any repository name is a value, not an unknown id
				pinned: REFUSED,
				verify: null,
				running_digest: REFUSED,
				seen_at: REFUSED,
			},
		},
		{
			// the request is an INSTRUCTION: every field decides what gets installed
			file: 'request.json',
			valid: { ...request(`${MAJOR}.${MINOR}.${PATCH + 1}`) },
			read: async (dir) => (await readChannelStatus(new Date(), dir)).request,
			fields: {
				schema: REFUSED,
				id: REFUSED,
				tag: REFUSED,
				version: REFUSED,
				channel: REFUSED,
				from_version: REFUSED,
				requested_at: REFUSED,
				requested_by: REFUSED,
			},
		},
	];
	for (const { file, valid, read, fields } of DISPOSITIONS) {
		test(`${file}: every field has its disposition for an unknown id`, async () => {
			expect(Object.keys(fields).sort()).toEqual(Object.keys(valid).sort());
			const dir = scratchDir();
			plant(dir, file, valid);
			expect(await read(dir), 'the unchanged file reads').not.toBeNull();
			for (const [field, disposition] of Object.entries(fields)) {
				plant(dir, file, { ...valid, [field]: FUTURE });
				const value = (await read(dir)) as Record<string, unknown> | null;
				if (disposition === REFUSED) expect(value, field).toBeNull();
				else expect(value?.[field], field).toBe(disposition);
			}
		});
	}
});

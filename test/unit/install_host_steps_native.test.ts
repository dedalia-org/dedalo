/**
 * THE PRODUCTION HOST STEPS, RUN END TO END ON A SCRATCH HOST (terminal
 * installer phase 4, 2026-10-12; src/core/install/host/ — the production table
 * host_table.ts, the executor host_executor.ts over the ONE step loop).
 *
 * Every host step runs for real — the executor, the step loop, the state file,
 * every step's run/verify/undo — against a SCRATCH ROOT (host/fs.ts under a
 * marked mkdtemp dir) with the RECORDING RUNNER (host/runner.ts: nothing is
 * executed; each argv is logged and answered from the scratch host's response
 * table, test/helpers/install_host_scratch.ts). Nothing touches this machine:
 * no package manager, systemctl, useradd, certbot or web-server reload runs.
 *
 * WHAT IS MEASURED (outcomes, never spellings), for EVERY supported OS row ×
 * nginx|apache × Let's Encrypt|the institution's files:
 *  (a) REVIEW EQUALS RUN: every command the run executed that CHANGES the host
 *      is one the Review listed (the run's own frozen plan context through
 *      hostReview), in the Review's order — a listed command is absent only
 *      when its `unless` probe said it was already done (or the web user was
 *      already in the instance group); every other logged command is a
 *      read-only probe. And the Review the operator SAW before the run
 *      (reviewHostCommands, through the scratch seam) is the run's list.
 *  (b) WHAT LANDED: every file the Review writes holds its rendered bytes at
 *      its mode and owner, every directory its mode and owner (the owners
 *      sidecar of the scratch root).
 *  (c) IDEMPOTENT: a second run of a complete install runs no command that
 *      changes the host (only verifies) and answers `already_complete`.
 *  (d) NO SECRET LEAVES: the root password is in no logged argv, no file under
 *      the scratch root and no transcript line; the engine child received it
 *      on stdin (the log records only that there WAS a stdin).
 *  (e) ABORT UNDOES ONLY WHAT THIS INSTALL CREATED: pre-existing decoys (another
 *      site's file, another instance's registry entry, the shared templates and
 *      Bun it uses) survive byte-equal; a COMPLETE install is never taken apart
 *      (only the host steps after the engine are undone); a failed one drops
 *      its database only with --confirm-database, removes the user and the
 *      directories it created, and TELLS the packages it kept.
 *  (f) REFUSALS, each with its sentence, before anything changes: an
 *      unsupported OS (the sentence lists the supported rows), no root (the
 *      sudo command), nginx older than 1.25.1, an Apache module missing (the
 *      enabling command TOLD — the run stops, a resume continues once it is
 *      enabled), every name clash (user, database, role, unit, drop-ins, site
 *      file, socket, the address served by another site, a port held, another
 *      PostgreSQL major on the port), a foreign template unit, and the
 *      institution's certificate expired, for another address or with another key.
 *  (g) THE LOCAL CA ON PRODUCTION (owner decision 2026-10-16), every row ×
 *      nginx|apache: the same (a)–(c) end to end; the ONE generator run from
 *      its root-owned copy with every address as a --host, no certbot, no
 *      challenge site; the renewal drop-in and timer; the public probe trusting
 *      the install's own authority; Done telling its file and fingerprint; an
 *      abort removing exactly the timer, the drop-in and the directory this
 *      install made — never an authority that was there before; an authority
 *      for OTHER addresses refused on the System check.
 *
 * DB-FREE and network-free (the hermetic tier runs it): the certificate is
 * minted in memory by the openssl CLI (absent = RED, never a skip).
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash, X509Certificate } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NOT_INSTALLED_EXIT_CODE } from '../../src/config/install_state.ts';
import { unitsRefreshClause, unitsRefreshCommand } from '../../src/config/units_refresh_command.ts';
import { pgIdent } from '../../src/core/db/pg_quote.ts';
import type {
	ExecCommand,
	HostCommand,
	HostPlanCtx,
	MkdirCommand,
} from '../../src/core/install/host/contract.ts';
import {
	commandsDigest,
	commandText,
	effectiveArgv,
	instanceMkdirExec,
	stdinShown,
} from '../../src/core/install/host/execute.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import {
	type HostExecutorOptions,
	hostPlanRefusals,
	hostResumeSecrets,
} from '../../src/core/install/host/host_executor.ts';
import { hostReview, hostTable, stepDigest } from '../../src/core/install/host/host_table.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { osRowById, supportedOsList } from '../../src/core/install/host/os_support.ts';
import { sitePath } from '../../src/core/install/host/production/common.ts';
import { databaseCommands } from '../../src/core/install/host/production/database.ts';
import {
	abortRequest,
	engineAnswers,
} from '../../src/core/install/host/production/engine_delegate.ts';
import {
	REFUSED_BOOT_EXIT,
	unitEverRan,
} from '../../src/core/install/host/production/first_boot.ts';
import { recordedPlanContext } from '../../src/core/install/host/production/instance_record.ts';
import { host_packages } from '../../src/core/install/host/production/packages.ts';
import { dropinWrites, siblingTreeVerdict } from '../../src/core/install/host/production/units.ts';
import { refreshInstanceUnits } from '../../src/core/install/host/production/units_refresh.ts';
import {
	certificatePaths,
	siteInputOf,
	siteText,
	WEB_LOCK_DIR,
	WEB_LOCK_WAIT_MS,
} from '../../src/core/install/host/production/web.ts';
import {
	backendWrites,
	claimBackendPort,
} from '../../src/core/install/host/production/web_backend.ts';
import {
	EXISTS_NOT_CREATED,
	REVIEW_TODO_STEP,
	reviewHostCommands,
	__test as reviewTest,
	reviewTodo,
} from '../../src/core/install/host/review.ts';
import {
	type CommandRunner,
	type RecordedResponse,
	scratchRunner,
} from '../../src/core/install/host/runner.ts';
import { stackFileOf } from '../../src/core/install/host/stack/layout.ts';
import {
	dropinPath,
	instanceDropins,
	instanceManifests,
	renderTemplate,
	UNIT_TEMPLATES,
	WRITABLE_ROOTS_MANIFEST,
	writableRootsManifestPath,
} from '../../src/core/install/host/systemd/render.ts';
import {
	parseShippedDigests,
	SHIPPED_DIGESTS_FILE,
	type ShippedDigests,
} from '../../src/core/install/host/systemd/shipped_digests.ts';
import { chainTrustVerdict } from '../../src/core/install/host/tls_trust.ts';
import { BACKEND_PORT_FIRST } from '../../src/core/install/host/web/apache_backend.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { CATCH_ALL_STAMP } from '../../src/core/install/host/web/catch_all.ts';
import { mapInclude, NGINX_MAP_INCLUDE } from '../../src/core/install/host/web/nginx.ts';
import {
	ANSWERS_FILE_SCHEMA,
	buildInstallPlan,
	type HostStepId,
	type InstallAnswers,
	normalizeInstallAnswers,
} from '../../src/core/install/install_plan.ts';
import { MEDIA_DIR_MODE } from '../../src/core/install/media_tree.ts';
import { resolveOntologyCatalog } from '../../src/core/install/ontology_catalog.ts';
import type { RunEnding } from '../../src/core/install/run_events.ts';
import {
	PLAN_FILE,
	readPlanFile,
	readStateFile,
	runConfirmed,
	STATE_FILE,
	writeStateFile,
} from '../../src/core/install/run_files_core.ts';
import { DONE_TEXT } from '../../src/core/install/screen_text.ts';
import { ALREADY_COMPLETE_LINE } from '../../src/core/install/step_loop.ts';
import { doneSummary } from '../../src/core/install/ui/screens/done.ts';
import { type LogRecord, setLogSink } from '../../src/core/log/sink.ts';
import { BUILD_INFO_PATH } from '../../src/core/update/release_identity.ts';
import {
	asService,
	asServiceHome,
	asServiceHomeDying,
	BUN_PIN,
	CERT_PATHS,
	changesHost,
	freshRequest,
	HOST_VARIANTS,
	type HostVariant,
	hostFiles,
	hostResponses,
	INSTANCE,
	LOCAL_CA_DIR,
	LOCAL_CA_EXTRA_NAMES,
	LOCAL_CA_VARIANTS,
	laterRequest,
	localCaScratchAuthority,
	loggedCommands,
	loggedRequests,
	loggedRuns,
	mintCertificate,
	productionPlan,
	productionPlanCtx,
	productionRaw,
	READ_ONLY_PROBES,
	REPO_ROOT,
	ROOT_PASSWORD,
	runHost,
	SCRATCH_DIR,
	type ScratchHost,
	SERVER_NAME,
	scratchFilePaths,
	sourceFiles,
	systemCaBundle,
	UNIT_NEVER_RAN,
	UNIT_RAN,
	UNSUPPORTED_OS_RELEASE,
	variantName,
} from '../helpers/install_host_scratch.ts';
import { plantRuntime } from '../helpers/refresh_units_scene.ts';

const scratchBase = mkdtempSync(join(tmpdir(), 'dedalo_install_host_steps_'));
afterAll(() => rmSync(scratchBase, { recursive: true, force: true }));

const CERT = mintCertificate(SERVER_NAME);
const RUN_DIR = `/var/lib/dedalo-install/${INSTANCE}`;
const DB = `dedalo_${INSTANCE}`;

// ── planting (this gate writes; the helper only answers bytes) ───────────────

/** Write `files` under `base` (a path ending in `/` is a directory). */
function plant(base: string, files: ReadonlyMap<string, string>): void {
	for (const [path, content] of files) {
		const real = join(base, path);
		if (path.endsWith('/')) {
			mkdirSync(real, { recursive: true });
			continue;
		}
		mkdirSync(dirname(real), { recursive: true });
		writeFileSync(real, content);
	}
}

let counter = 0;

interface PlantOptions {
	/** Extra host files (decoys, a planted binary, a foreign unit…). */
	files?: ReadonlyMap<string, string>;
	/** Responses placed BEFORE the scratch host's (first match wins). */
	responses?: readonly RecordedResponse[];
	/** Replace the os-release. */
	osRelease?: string;
	/** Modes to set on planted host paths, after planting (owner stays root). */
	modes?: readonly [string, number][];
}

/** A planted scratch host of `variant`. */
function scratchHost(variant: HostVariant, options: PlantOptions = {}): ScratchHost {
	counter += 1;
	const base = join(scratchBase, `h${counter}`);
	const root = join(base, 'root');
	const source = join(base, 'source');
	plant(root, hostFiles(variant, CERT));
	plant(source, sourceFiles());
	if (options.osRelease !== undefined)
		plant(root, new Map([['/etc/os-release', options.osRelease]]));
	plant(root, options.files ?? new Map());
	for (const [path, mode] of options.modes ?? []) chmodSync(join(root, path), mode);
	mkdirSync(join(root, SCRATCH_DIR), { recursive: true });
	writeFileSync(
		join(root, SCRATCH_DIR, 'responses.json'),
		JSON.stringify([...(options.responses ?? []), ...hostResponses(variant)]),
	);
	return { root, source };
}

/** Replace the responses of a planted host (an operator fixed something between runs). */
function replaceResponses(
	host: ScratchHost,
	variant: HostVariant,
	first: readonly RecordedResponse[],
): void {
	writeFileSync(
		join(host.root, SCRATCH_DIR, 'responses.json'),
		JSON.stringify([...first, ...hostResponses(variant)]),
	);
}

// ── the run's own Review (its frozen plan context) ───────────────────────────

/** The plan context the run froze (the plan file + the preflight's facts). */
function frozenContext(host: ScratchHost): HostPlanCtx {
	const dir = join(host.root, RUN_DIR);
	const plan = readPlanFile(dir);
	const state = readStateFile(dir);
	const facts = state?.preflight.host?.facts;
	if (plan === null || facts === undefined || facts.os === null) throw new Error('no frozen run');
	const answers = normalizeInstallAnswers(plan.answers as Record<string, unknown>).answers;
	return {
		plan,
		answers,
		facts,
		row: osRowById(facts.os),
		paths: instancePaths(answers, BUN_PIN),
		source: host.source,
	};
}

/** Every host command of the plan, per step (the Review's list, as objects). */
function reviewCommands(ctx: HostPlanCtx): { step: HostStepId; command: HostCommand }[] {
	const table = hostTable(() => ({ ...ctx, bunPin: BUN_PIN }));
	return (ctx.plan.steps as HostStepId[]).flatMap((step) =>
		table[step].commands(ctx).map((command) => ({ step, command })),
	);
}

/** An exec command as the runner logs it. */
function logged(ctx: HostPlanCtx, command: HostCommand & { kind: 'exec' }): string {
	const shown = stdinShown(command);
	const stdin = shown === null ? '' : `  < ${shown} on stdin`;
	return `${effectiveArgv(command, ctx.row, ctx.paths).join(' ')}${stdin}`;
}

/** The commands a run may log without the Review listing them: READ-ONLY probes only. */
const READ_ONLY = READ_ONLY_PROBES;

/** The Review's mutating execs, in order, with what may excuse their absence from a run. */
function mutatingReview(ctx: HostPlanCtx): { line: string; skippable: boolean }[] {
	return reviewCommands(ctx)
		.map(({ command }) =>
			command.kind === 'mkdir' && command.as === 'instance'
				? instanceMkdirExec(command, ctx.row)
				: command,
		)
		.filter((command): command is HostCommand & { kind: 'exec' } => command.kind === 'exec')
		.filter((command) => command.mutates)
		.map((command) => ({
			line: logged(ctx, command),
			// An `unless` probe said "already done"; the web user already in the group.
			skippable: command.unless !== undefined || command.argv.includes('-aG'),
		}));
}

/** Walk the Review's mutating list against the run's mutating log: in order, nothing extra. */
function reviewEqualsRun(ctx: HostPlanCtx, log: readonly string[]): string[] {
	const review = mutatingReview(ctx);
	const reviewed = new Set(review.map((item) => item.line));
	const problems = log
		.filter((line) => !reviewed.has(line) && !READ_ONLY.some((pattern) => pattern.test(line)))
		.map((line) => `not on the Review, not a read-only probe: ${line}`);
	const ran = log.filter((line) => reviewed.has(line));
	let at = 0;
	for (const item of review) {
		if (ran[at] === item.line) at += 1;
		else if (!item.skippable) problems.push(`on the Review, not run (in order): ${item.line}`);
	}
	if (at < ran.length) problems.push(`run out of the Review's order: ${ran.slice(at).join(' | ')}`);
	return problems;
}

/** Every file and directory the Review writes, at its last write's bytes, mode and owner. */
function landedProblems(host: ScratchHost, ctx: HostPlanCtx): string[] {
	const fs = hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json'));
	const last = new Map<string, HostCommand>();
	for (const { command } of reviewCommands(ctx)) {
		if (command.kind === 'write' || command.kind === 'mkdir' || command.kind === 'remove')
			last.set(command.path, command);
	}
	const problems: string[] = [];
	for (const [path, command] of last) {
		// a path the run's own last word removes (the staged SELinux module) must be gone
		if (command.kind === 'remove') {
			if (fs.exists(path)) problems.push(`${path}: left, though the run removes it`);
			continue;
		}
		const stat = fs.stat(path);
		if (command.kind === 'write' && fs.readText(path) !== command.content)
			problems.push(`${path}: not its render`);
		if (command.kind !== 'write' && command.kind !== 'mkdir') continue;
		if (stat?.mode !== command.mode)
			problems.push(`${path}: mode ${stat?.mode.toString(8)}, not ${command.mode.toString(8)}`);
		if (stat?.owner !== command.owner || stat.group !== command.group)
			problems.push(
				`${path}: owner ${stat?.owner}:${stat?.group}, not ${command.owner}:${command.group}`,
			);
	}
	return problems;
}

/** Every file under `dir` (recursive), as text. */
function allFiles(dir: string): { path: string; text: string }[] {
	return scratchFilePaths(dir).map((path) => ({ path, text: readFileSync(path, 'utf8') }));
}

/** Mutating log lines (anything that is not a read-only probe). */
function mutatingLog(log: readonly string[]): string[] {
	return log.filter((line) => !READ_ONLY.some((pattern) => pattern.test(line)));
}

// ── (a)–(d) every variant ────────────────────────────────────────────────────

// RCZ-284/302: the SQL root runs as the PostgreSQL superuser is ON the Review, frozen in its
// digest, and held to the run; the read-only allow-list excuses only the probes' own statements.
describe('RCZ-284/302: the superuser SQL is shown, frozen and checked', () => {
	const ctx = productionPlanCtx(UBUNTU_NGINX_LE);
	const commands = databaseCommands(ctx);
	test('every host_database statement is on its Review line, verbatim', () => {
		const lines = commands.map((command) => commandText(command, ctx.row, ctx.paths));
		expect(lines).toHaveLength(3);
		for (const [index, sql] of [CREATE_ROLE, CREATE_DATABASE, CONNECT_ONLY].entries()) {
			expect(lines[index]).toContain(`  < ${JSON.stringify(sql)} on stdin`);
		}
	});
	test('a changed statement changes the frozen digest (same argv)', () => {
		const first = commands[0] as ExecCommand;
		const escalated = {
			...first,
			stdin: { text: CREATE_ROLE.replace('LOGIN;', 'LOGIN SUPERUSER;') },
		} as ExecCommand;
		expect(commandsDigest([escalated], ctx.row, ctx.paths)).not.toBe(
			commandsDigest([first], ctx.row, ctx.paths),
		);
	});
	test('a resume from the same release, staged in another directory, runs the commands the run showed (RDA-1722)', () => {
		// install.sh stage_release: each run extracts the release into tree/run.<pid>.<random>.
		const root = mkdtempSync(join(tmpdir(), 'dedalo_resume_stage_'));
		try {
			const frozen = (sha: string, run: string) => {
				const tree = join(root, 'release', sha.repeat(64), 'tree');
				mkdirSync(tree, { recursive: true });
				symlinkSync(REPO_ROOT, join(tree, run));
				const staged = productionPlanCtx(UBUNTU_NGINX_LE, join(tree, run));
				const { host_runtime } = hostTable(() => ({ ...staged, bunPin: BUN_PIN }));
				expect(
					host_runtime
						.commands(staged)
						.map((command) => commandText(command, staged.row, staged.paths))
						.join('\n'),
				).toContain(`/tree/${run} `);
				return stepDigest(host_runtime, staged);
			};
			const shown = frozen('a', 'run.812.Xy12Zq');
			expect(frozen('a', 'run.99013.bbbbbb')).toBe(shown);
			expect(frozen('b', 'run.812.Xy12Zq'), 'another release is another command').not.toBe(shown);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("the read-only allow-list excuses no statement but the probes' own", () => {
		const psqlSuper = `/usr/sbin/runuser -u postgres -- ${PG}/psql`;
		const disguised = [
			`${psqlSuper} -XAtq -d postgres -c ALTER ROLE x SUPERUSER`,
			`${psqlSuper} -XAtq -c DROP DATABASE x`,
			`${PSQL_POSTGRES} -c SELECT 1; DROP ROLE x`,
			`${PSQL_POSTGRES} -c SELECT pg_terminate_backend(1)`,
			'/usr/bin/find /srv/x -user ded_x -delete -print -quit',
			'/usr/bin/find /srv/x -user ded_x -exec rm {} ; -print -quit',
			'/usr/bin/find /srv/x -delete -user ded_x -print -quit',
		];
		expect(disguised.filter((line) => !changesHost(line))).toEqual([]);
		// controls: the probes as the installer spells them stay excused
		const genuine = [
			`${psqlSuper} -XAtq -d postgres -c SELECT (SELECT count(*) FROM pg_database WHERE datname = 'd''x') || ' ' || (SELECT count(*) FROM pg_roles WHERE rolname = 'r')`,
			`${PSQL_POSTGRES} -c SELECT 1 / count(*) FROM pg_roles WHERE rolname = 'ded_x'`,
			'/usr/bin/find /srv/x /home/ded_x -user ded_x -print -quit',
		];
		expect(genuine.filter((line) => changesHost(line))).toEqual([]);
		expect(genuine.length + disguised.length).toBe(10);
	});
});

describe('every production variant runs end to end: Review ≡ run, files landed, idempotent, no secret (a–d)', () => {
	test('the matrix is every supported row × nginx|apache × letsencrypt|files', () => {
		expect(HOST_VARIANTS.length).toBe(12);
		expect(new Set(HOST_VARIANTS.map((variant) => variant.os))).toEqual(
			new Set(['ubuntu2604', 'debian13', 'el10']),
		);
	});

	for (const variant of HOST_VARIANTS) {
		test(variantName(variant), async () => {
			const host = scratchHost(variant);
			const { plan, planFile } = productionPlan(variant);
			const first = await runHost(host, freshRequest(planFile));
			expect(first.outcome.message).toBeNull();
			expect(first.outcome.result).toBe('complete');
			const ctx = frozenContext(host);
			const log = loggedCommands(host.root);
			// (a) Review equals run.
			expect(reviewEqualsRun(ctx, loggedRuns(host.root))).toEqual([]);
			expect(mutatingReview(ctx).length).toBeGreaterThan(20);
			// (b) what landed.
			expect(landedProblems(host, ctx)).toEqual([]);
			// The firewall is checked, never changed: said on the preflight's line, and told
			// (the closing To-do) only when there is something to do — campaign 3c D16.
			expect(first.transcript.lines.join('\n')).toContain('firewall (checked, not changed)');
			expect(
				first.outcome.told.some((line) => line.startsWith('firewall (checked, not changed)')),
			).toBe(false);
			expect(
				log.some((line) => /firewall-cmd --(add|remove)|ufw (allow|deny|enable)/.test(line)),
			).toBe(false);
			// (d) no secret: argv, files, transcript; the engine child got it on stdin.
			const leaks = [
				...log.filter((line) => line.includes(ROOT_PASSWORD)),
				...allFiles(host.root)
					.filter((file) => file.text.includes(ROOT_PASSWORD))
					.map((file) => file.path),
				...first.transcript.lines.filter((line) => line.includes(ROOT_PASSWORD)),
			];
			expect(leaks).toEqual([]);
			const child = loggedRequests(host.root).find((entry) =>
				entry.argv.includes('--request-stdin'),
			);
			expect(child?.stdin).toBe(true);
			// It dies with the installer (C3-29): `setpriv --pdeathsig KILL` outside runuser (runuser
			// dies with us) AND inside it (the child dies with runuser, which forks it).
			expect(child?.argv.slice(0, 14)).toEqual([
				'/usr/bin/setpriv',
				'--pdeathsig',
				'KILL',
				'--',
				'/usr/sbin/runuser',
				'-u',
				`ded_${INSTANCE}`,
				'-g',
				`ded_${INSTANCE}`,
				'--',
				'/usr/bin/setpriv',
				'--pdeathsig',
				'KILL',
				'--',
			]);
			// The scratch child still sends an OLDER child's salt frame: printed nowhere (RCY-184).
			expect(first.transcript.lines.join('\n')).toContain('engine steps: seed, ontologies, root');
			expect([...first.transcript.lines, ...first.transcript.told].join('\n')).not.toContain(
				'scratch-salt-value',
			);
			// (c) idempotent.
			const second = await runHost(host, laterRequest('resume', plan));
			expect(second.outcome.result).toBe('already_complete');
			// The host executor says it too (campaign 3b N7: only the engine did).
			expect(second.transcript.lines).toContain(ALREADY_COMPLETE_LINE);
			expect(mutatingLog(loggedCommands(host.root).slice(log.length))).toEqual([]);
		});
	}
});

describe("host_packages' headline names exactly what its commands install (campaign 3f U26)", () => {
	for (const variant of HOST_VARIANTS) {
		test(variantName(variant), () => {
			// A bare host (pending facts: nothing installed): the commands install every desired package.
			const ctx = productionPlanCtx(variant);
			const argv = host_packages
				.commands(ctx)
				.flatMap((command) => (command.kind === 'exec' ? command.argv : []));
			const installsCertbot = argv.includes('certbot');
			expect(installsCertbot).toBe(variant.tls === 'letsencrypt');
			expect(host_packages.label(ctx.plan).includes('certbot')).toBe(installsCertbot);
		});
	}
});

// ── (a) the Review the operator saw ─────────────────────────────────────────

describe('the Review shown before the run lists the commands the run executes (a)', () => {
	for (const variant of [HOST_VARIANTS[0], HOST_VARIANTS.at(-1)] as HostVariant[]) {
		test(`${variantName(variant)}: reviewHostCommands (before) ≡ the run's frozen list (after)`, async () => {
			const host = scratchHost(variant);
			// The Review reads this checkout (a git one): so does the run here.
			mkdirSync(join(host.source, '.git'));
			const { plan, planFile } = productionPlan(variant);
			const previous = process.env.DEDALO_INSTALL_HOST_ROOT;
			process.env.DEDALO_INSTALL_HOST_ROOT = host.root;
			let shown: Awaited<ReturnType<typeof reviewHostCommands>>;
			try {
				shown = await reviewHostCommands(plan);
			} finally {
				if (previous === undefined) delete process.env.DEDALO_INSTALL_HOST_ROOT;
				else process.env.DEDALO_INSTALL_HOST_ROOT = previous;
			}
			// The Review's own probes are read-only.
			expect(mutatingLog(loggedCommands(host.root))).toEqual([]);
			const before = loggedCommands(host.root).length;
			expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
			expect(loggedCommands(host.root).length).toBeGreaterThan(before);
			// The exact TEXT: every Review line equals the run's — the checkout the Review
			// read its templates from (this repo) and the run's (the scratch source) aside.
			// The Review's "exists: not created" marker on a mkdir line is display, not a command (N26).
			const normalize = (line: string) =>
				line
					.replace(EXISTS_NOT_CREATED, '')
					.replace(reviewTest.USED_AS_IS, '')
					.split(host.source)
					.join('<source>')
					.split(REPO_ROOT)
					.join('<source>');
			const run = hostReview(frozenContext(host));
			// The to-do block runs nothing (review.ts): every OTHER block is a step's list.
			const steps = shown.filter((block) => block.step !== REVIEW_TODO_STEP);
			expect(run.map((block): string => block.step)).toEqual(
				steps.map((block): string => block.step),
			);
			for (const block of steps) {
				const ran = run.find((item) => item.step === block.step)?.commands ?? [];
				expect(ran.map(normalize), block.step).toEqual(block.commands.map(normalize));
			}
		});
	}
});

// ── (e) abort ────────────────────────────────────────────────────────────────

const UBUNTU_NGINX_LE = HOST_VARIANTS[0] as HostVariant;
const DEBIAN_APACHE_LE = HOST_VARIANTS.find(
	(variant) =>
		variant.os === 'debian13' && variant.web === 'apache' && variant.tls === 'letsencrypt',
) as HostVariant;

/** Another instance on the same host, and another site: what an abort must never touch. */
function decoys(variant: HostVariant): Map<string, string> {
	const row = osRowById(variant.os);
	const files = new Map<string, string>([
		[
			'/etc/nginx/conf.d/museum-shop.conf',
			'server {\n\tlisten 443 ssl;\n\tserver_name shop.example.org;\n}\n',
		],
		[
			'/var/lib/dedalo-install/instances/other.json',
			`${JSON.stringify({ instance: 'other', bun_pin: BUN_PIN, templates: true, selinux_module: false, nginx_map_owner: false, media: '/srv/dedalo/other/dedalo/media' }, null, '\t')}\n`,
		],
		[`/opt/dedalo/bun/${BUN_PIN}/bun`, 'the runtime instance other runs\n'],
		['/srv/dedalo/other/dedalo/media/image/original/x_test3_1.jpg', 'a heritage image\n'],
	]);
	// The shared templates other already installed: byte-equal to this release's.
	for (const name of UNIT_TEMPLATES)
		files.set(`/etc/systemd/system/${name}`, renderTemplate(name, row, REPO_ROOT));
	return files;
}

/** Each decoy still holds its bytes. */
function decoysIntact(host: ScratchHost, files: ReadonlyMap<string, string>): string[] {
	return [...files]
		.filter(([path, text]) => {
			try {
				return readFileSync(join(host.root, path), 'utf8') !== text;
			} catch {
				return true;
			}
		})
		.map(([path]) => path);
}

/**
 * The SQL of every logged run of `argv` fed a stdin, in order (psql's CREATE/GRANT/DROP
 * travel there) — the statements themselves, never a count (RCZ-302: a DROP ROLE in
 * place of a DROP DATABASE keeps every count).
 */
function stdinSql(host: ScratchHost, argv: string): string[] {
	return loggedRequests(host.root)
		.filter((entry) => entry.stdin && entry.argv.join(' ') === argv)
		.map((entry) => JSON.parse(entry.stdinShown ?? 'null') as string);
}

/** The statements host_database runs as postgres, by name (production/database.ts). */
const CREATE_ROLE = `CREATE ROLE ${pgIdent(`ded_${INSTANCE}`)} LOGIN;\n`;
const CREATE_DATABASE = `CREATE DATABASE ${pgIdent(DB)} OWNER ${pgIdent(`ded_${INSTANCE}`)} ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8' TEMPLATE template0;\n`;
const CONNECT_ONLY = `REVOKE CONNECT, TEMPORARY ON DATABASE ${pgIdent(DB)} FROM PUBLIC;\nGRANT CONNECT, TEMPORARY ON DATABASE ${pgIdent(DB)} TO ${pgIdent(`ded_${INSTANCE}`)};\n`;
const DROP_DATABASE = `DROP DATABASE ${pgIdent(DB)};\n`;
const DROP_ROLE = `DROP ROLE ${pgIdent(`ded_${INSTANCE}`)};\n`;

describe('abort undoes only what this install created (e)', () => {
	test('a COMPLETE install: only the host steps after the engine are undone; the instance and every decoy survive', async () => {
		const files = decoys(UBUNTU_NGINX_LE);
		const host = scratchHost(UBUNTU_NGINX_LE, { files });
		const { plan, planFile } = productionPlan(UBUNTU_NGINX_LE);
		expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
		const site = join(host.root, `/etc/nginx/conf.d/dedalo-${INSTANCE}.conf`);
		expect(statSync(site).isFile()).toBe(true);
		const before = loggedCommands(host.root).length;
		const abort = await runHost(host, laterRequest('abort', plan));
		expect(abort.outcome.result).toBe('aborted');
		expect(abort.outcome.keptLive).toBe(true);
		const undoing = abort.transcript.lines.find((line) => line.startsWith('→ undoing:')) ?? '';
		expect(undoing.replace('→ undoing: ', '').split(', ')).toEqual([
			'host_backup_verify',
			'host_web_site',
			'host_tls',
			'host_web_http',
			'host_watchdog',
			'host_first_boot',
			'host_selinux',
			'host_units',
		]);
		const undone = loggedCommands(host.root).slice(before);
		// The instance stays: no user removed, no engine abort, the database untouched.
		expect(undone.filter((line) => /userdel|groupdel|--abort/.test(line))).toEqual([]);
		expect(decoysIntact(host, files)).toEqual([]);
		// What it created after the engine is gone: our site file and drop-ins.
		expect(() => statSync(site)).toThrow();
		expect(() =>
			statSync(
				join(
					host.root,
					`/etc/systemd/system/dedalo-ts@${INSTANCE}.service.d/10-dedalo-install.conf`,
				),
			),
		).toThrow();
		// The record stays (a --resume puts the undone steps back).
		expect(readStateFile(join(host.root, RUN_DIR))?.outcome).toBe('in_progress');
	});

	test('a FAILED install: no database dropped without --confirm-database; with it, the database, the user and the empty directories go, the packages are told kept', async () => {
		const files = decoys(UBUNTU_NGINX_LE);
		const pg = osRowById('ubuntu2604').pgBinDir;
		const bun = `/opt/dedalo/bun/${BUN_PIN}/bun`;
		const child = `/usr/sbin/runuser -u ded_${INSTANCE} -g ded_${INSTANCE} -- /usr/bin/env HOME=/home/ded_${INSTANCE} ${bun} run /home/ded_${INSTANCE}/dedalo/scripts/install.ts`;
		// The run and the abort die with the installer (C3-29): the death prefix at both ends.
		const dying = `${asServiceHomeDying()} ${bun} run /home/ded_${INSTANCE}/dedalo/scripts/install.ts`;
		const host = scratchHost(UBUNTU_NGINX_LE, {
			files,
			responses: [
				{ match: `${dying} --request-stdin`, exit: 9, stderr: 'the seed restore failed' },
				{
					match: `${child} --status --json`,
					after: `${dying} --request-stdin`,
					until: `${dying} --abort`,
					stdout:
						'{"exists":true,"outcome":"in_progress","failed_step":"install_db_from_default_file"}\n',
				},
			],
		});
		const { plan, planFile } = productionPlan(UBUNTU_NGINX_LE);
		const fresh = await runHost(host, freshRequest(planFile));
		expect(fresh.outcome.result).toBe('failed');
		expect(fresh.outcome.failedStep).toBe('host_engine');
		const psql = `/usr/sbin/runuser -u postgres -- ${pg}/psql -X -q -A -t -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432 -d postgres`;
		const created = [CREATE_ROLE, CREATE_DATABASE, CONNECT_ONLY];
		expect(stdinSql(host, psql)).toEqual(created);
		// Without the database name typed back: refused, nothing dropped.
		const beforeRefusal = loggedCommands(host.root).length;
		const refused = await runHost(host, laterRequest('abort', plan));
		expect(refused.outcome.result).not.toBe('aborted');
		expect(refused.outcome.message).toContain(`--confirm-database ${DB}`);
		expect(stdinSql(host, psql)).toEqual(created);
		// Checked BEFORE anything is undone: no engine --abort (it would reset the database on
		// the operator's behalf), no user removed, no step undone — the install is whole.
		const duringRefusal = loggedCommands(host.root).slice(beforeRefusal);
		expect(duringRefusal.filter((line) => /--abort|userdel|groupdel|rm -rf/.test(line))).toEqual(
			[],
		);
		expect(refused.transcript.lines.some((line) => line.startsWith('→ undoing:'))).toBe(false);
		// With it: dropped (DROP DATABASE, DROP ROLE), the user removed, empty dirs gone.
		const aborted = await runHost(host, laterRequest('abort', plan, DB));
		expect(aborted.outcome.message).toBeNull();
		expect(aborted.outcome.result).toBe('aborted');
		expect(stdinSql(host, psql)).toEqual([...created, DROP_DATABASE, DROP_ROLE]);
		expect(aborted.outcome.keptLive).toBe(false);
		const log = loggedCommands(host.root);
		expect(log).toContain(`/usr/sbin/userdel ded_${INSTANCE}`);
		// What the user left in the shared temp dirs goes first, AS the user (campaign 3c
		// D12: Bun's /tmp/bun-node-<hash>/ and .<hash>-0.hm outlived the account as files of
		// a bare uid — the real-host proof is the drill's /tmp tmpfs + `find -nouser` leg).
		const sweep = log.indexOf(
			`${asService()} /usr/bin/find /tmp /var/tmp -xdev -mindepth 1 -maxdepth 1 -user ded_${INSTANCE} -exec rm -rf -- {} +`,
		);
		expect(sweep).toBeGreaterThan(-1);
		expect(sweep).toBeLessThan(log.indexOf(`/usr/sbin/userdel ded_${INSTANCE}`));
		// The folder this install created goes with the user (no file left to a reusable uid):
		// emptied BY THE SERVICE USER (root never works by path inside a tree another account
		// controls — critique B1), then removed; never filled by useradd's skeleton.
		expect(log).toContain(
			`/usr/sbin/runuser -u ded_${INSTANCE} -g ded_${INSTANCE} -- /usr/bin/rm -rf -- /home/ded_${INSTANCE}/backups /home/ded_${INSTANCE}/dedalo /home/ded_${INSTANCE}/private`,
		);
		expect(log.filter((line) => /^\/usr\/bin\/rm .*\/home\//.test(line))).toEqual([]);
		expect(log.some((line) => line.includes('useradd') && line.includes('--create-home'))).toBe(
			false,
		);
		const install = loggedRequests(host.root).find((entry) =>
			entry.argv.join(' ').includes(`/bun install --frozen-lockfile`),
		);
		expect(install?.env.BUN_INSTALL_CACHE_DIR?.startsWith(`/home/ded_${INSTANCE}/dedalo/`)).toBe(
			true,
		);
		// Bun's temporary files in the tree too (campaign 3c D12): a /tmp on another
		// filesystem got a `.<hash>-0.hm` of the service user, orphaned by --abort's userdel
		// (the real-host proof: the drill's /tmp tmpfs + `find -nouser` leg).
		expect(install?.env.TMPDIR).toBe(`/home/ded_${INSTANCE}/dedalo`);
		// No lifecycle scripts (TODO-063): any script run leaves Bun's `.<hash>-<pid>.node-gyp`
		// shim dir in TMPDIR — here, the tree.
		expect(install?.argv).toContain('--ignore-scripts');
		expect(log).toContain(
			`/usr/sbin/runuser -u ded_${INSTANCE} -g ded_${INSTANCE} -- /usr/bin/rm -rf /home/ded_${INSTANCE}/dedalo/.bun-install-cache`,
		);
		expect(
			log.filter((line) => line.startsWith(`${dying} --abort --confirm-database ${DB}`)).length,
		).toBe(1);
		for (const dir of [
			`/home/ded_${INSTANCE}/media`,
			`/home/ded_${INSTANCE}/private`,
			`/opt/dedalo/instances/${INSTANCE}/bin`,
		])
			expect(() => statSync(join(host.root, dir)), dir).toThrow();
		expect(decoysIntact(host, files)).toEqual([]);
		expect(aborted.transcript.lines.join('\n')).toContain(
			'kept (shared host state, never removed)',
		);
		// No record is left (a fresh install may start again).
		expect(readPlanFile(join(host.root, RUN_DIR))).toBeNull();
	});
});

describe('an abort keeps only the packages the host HAS (campaign 3b N17)', () => {
	test('interrupted during `apt-get update`: the abort names no package as kept — none was installed', async () => {
		const { host, plan, outcome } = await freshOn(DEBIAN_APACHE_LE, {
			responses: [{ match: '/usr/bin/apt-get update', exit: 100, stderr: 'E: network down' }],
		});
		expect(outcome.failedStep).toBe('host_packages');
		// Before the engine steps: no salt was generated, the ✖ hint says nothing of one (campaign 3e E3).
		expect(outcome.hint.join('\n')).not.toContain('DEDALO_SALT_STRING');
		const aborted = await runHost(host, laterRequest('abort', plan, DB));
		expect(aborted.outcome.result).toBe('aborted');
		const text = aborted.transcript.lines.join('\n');
		expect(text).not.toContain('apache2');
		expect(text).toContain('no package was added');
	});

	test('RDA-1146: on EL the optional packages it installed are named too (ocrmypdf, the Tesseract packs)', async () => {
		const el = HOST_VARIANTS.find((variant) => variant.os === 'el10') as HostVariant;
		const { host, plan, outcome } = await freshOn(el, {
			responses: [{ match: '/usr/sbin/useradd', exit: 1, stderr: 'useradd: failure' }],
		});
		// The step after the packages failed: the abort speaks of what is on the host by now.
		expect(outcome.failedStep).toBe('host_identity');
		const ran = loggedCommands(host.root).filter((line) => line.startsWith('/usr/bin/dnf install'));
		expect(ran).toContain('/usr/bin/dnf install -y ocrmypdf');
		const packs = ran.flatMap((line) => /tesseract-\S+$/.exec(line) ?? []);
		expect(packs.length).toBeGreaterThan(0);
		const aborted = await runHost(host, laterRequest('abort', plan, DB));
		const kept =
			aborted.transcript.lines.find((line) => line.includes('kept (shared host state')) ?? '';
		for (const name of ['ocrmypdf', ...packs]) expect(kept).toContain(name);
	});
});

// ── (f) refusals ─────────────────────────────────────────────────────────────

/** A fresh run of `variant` on a planted host; answers the outcome and whether anything changed. */
async function freshOn(
	variant: HostVariant,
	options: PlantOptions = {},
	extra: Record<string, unknown> = {},
	now?: () => number,
) {
	const host = scratchHost(variant, options);
	const { plan, planFile } = productionPlan(variant, extra);
	const run = await runHost(host, freshRequest(planFile), now === undefined ? {} : { now });
	return { host, plan, outcome: run.outcome, changed: mutatingLog(loggedCommands(host.root)) };
}

/** A System check refusal: refused or failed AT host_preflight, nothing changed on the host. */
async function preflightRefusal(
	variant: HostVariant,
	options: PlantOptions,
	extra: Record<string, unknown> = {},
	now?: () => number,
): Promise<string> {
	const { host, outcome, changed } = await freshOn(variant, options, extra, now);
	// A refused host keeps NOTHING of the attempt (campaign 3 C3-23): refused before the
	// record exists — no run dir, no state, no resume or abort to offer.
	expect(outcome.result).toBe('refused');
	expect(outcome.failedStep).toBeNull();
	expect(outcome.hint).toEqual([]);
	expect(() => statSync(join(host.root, RUN_DIR))).toThrow();
	expect(changed).toEqual([]);
	return outcome.message ?? '';
}

const NGINX_PRESENT = new Map([['/usr/sbin/nginx', '']]);

describe('refusals, each before anything changes (f)', () => {
	test('an unsupported OS: the sentence names it and lists every supported row (newest releases only)', async () => {
		const message = await preflightRefusal(UBUNTU_NGINX_LE, { osRelease: UNSUPPORTED_OS_RELEASE });
		expect(message).toContain('Ubuntu 24.04.3 LTS is not supported');
		expect(message).toContain(supportedOsList());
		expect(supportedOsList()).toBe(
			'Ubuntu 26.04 LTS, Debian 13 (trixie), RHEL / Rocky Linux / AlmaLinux 10',
		);
	});

	test('not root: refused with the sudo command (the preflight measures the effective uid)', async () => {
		const message = await preflightRefusal(UBUNTU_NGINX_LE, {
			responses: [{ match: '/usr/bin/id -u', stdout: '1000\n' }],
		});
		expect(message).toContain('the production route must run as root: sudo sh install.sh');
	});

	test('not root, before the preflight: the executor refuses before writing its record', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		expect(process.geteuid?.()).not.toBe(0);
		const { executeHostInstall } = await import('../../src/core/install/host/host_executor.ts');
		const { scratchRunner } = await import('../../src/core/install/host/runner.ts');
		const marker = join(host.root, SCRATCH_DIR);
		const outcome = await executeHostInstall(
			freshRequest(planFile),
			{ log: () => {}, warn: () => {} },
			{
				runner: scratchRunner(marker),
				fs: hostFs(host.root, join(marker, 'owners.json')),
				source: host.source,
			},
		);
		expect(outcome.result).toBe('refused');
		// Linux: the sudo form; any other system: the production route is Linux-only.
		expect(outcome.message).toContain(
			process.platform === 'linux' ? 'sudo sh install.sh' : 'use the docker or trial route',
		);
		expect(() => statSync(join(host.root, RUN_DIR))).toThrow();
		expect(loggedCommands(host.root)).toEqual([]);
	});

	test('nginx older than 1.25.1 (`http2 on;`): refused with the minimum, no fallback form', async () => {
		const message = await preflightRefusal(UBUNTU_NGINX_LE, {
			files: NGINX_PRESENT,
			responses: [{ match: '/usr/sbin/nginx -v', stderr: 'nginx version: nginx/1.24.0\n' }],
		});
		expect(message).toContain('nginx 1.24.0 is older than 1.25.1');
	});

	test('nginx 1.26 on the host is accepted (the version floor is not vacuous)', async () => {
		const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
			files: NGINX_PRESENT,
			responses: [{ match: '/usr/sbin/nginx -v', stderr: 'nginx version: nginx/1.26.3\n' }],
		});
		expect(outcome.result).toBe('complete');
	});

	test('an Apache module missing: the enabling command is TOLD, never run; a resume continues once it is enabled', async () => {
		const { host, plan, outcome } = await freshOn(DEBIAN_APACHE_LE, {
			responses: [
				{
					match: '/usr/sbin/apache2ctl -M',
					stdout:
						' ssl_module (shared)\n headers_module (shared)\n http2_module (shared)\n rewrite_module (shared)\n proxy_module (shared)\n',
				},
			],
		});
		expect(outcome.failedStep).toBe('host_web_http');
		expect(outcome.message).toContain('a2enmod proxy_http && systemctl restart apache2');
		expect(loggedCommands(host.root).filter((line) => line.includes('a2enmod'))).toEqual([]);
		replaceResponses(host, DEBIAN_APACHE_LE, []);
		expect((await runHost(host, laterRequest('resume', plan))).outcome.result).toBe('complete');
	});

	const clashes: {
		name: string;
		options: PlantOptions;
		extra?: Record<string, unknown>;
		variant?: HostVariant;
		sentence: string;
	}[] = [
		{
			// An existing REGULAR account is used as it is (install_host_identity_native); a
			// SYSTEM account of the default name is an earlier install's leftover — never reused.
			name: 'the default service user exists as a system account (a leftover)',
			options: {
				responses: [
					{
						match: `/usr/bin/getent passwd ded_${INSTANCE}`,
						stdout: `ded_${INSTANCE}:x:998:998::/home/ded_${INSTANCE}:/usr/sbin/nologin\n`,
					},
				],
			},
			sentence: `account ded_${INSTANCE} is a system account (uid 998)`,
		},
		{
			name: 'the database exists',
			options: {
				responses: [
					{
						match: '/usr/sbin/runuser -u postgres -- /usr/lib/postgresql/18/bin/psql -XAtq',
						stdout: '1 0\n',
					},
				],
			},
			sentence: `database ${DB} already exists — choose another name, or use it with --db-mode existing only if it is EMPTY`,
		},
		{
			name: 'the role exists',
			options: {
				responses: [
					{
						match: '/usr/sbin/runuser -u postgres -- /usr/lib/postgresql/18/bin/psql -XAtq',
						stdout: '0 1\n',
					},
				],
			},
			sentence: `role ded_${INSTANCE} already exists — choose another service user, or use this role and an EMPTY database with --db-mode existing`,
		},
		{
			name: 'the server unit is enabled',
			options: {
				responses: [
					{
						match: '/usr/bin/systemctl list-unit-files',
						stdout: `dedalo-ts@${INSTANCE}.service enabled enabled\n`,
					},
				],
			},
			sentence: `dedalo-ts@${INSTANCE}.service is already enabled`,
		},
		{
			name: 'the server unit has drop-ins',
			options: { files: new Map([[`/etc/systemd/system/dedalo-ts@${INSTANCE}.service.d/`, '']]) },
			sentence: 'already has drop-ins',
		},
		{
			name: 'the site file exists',
			options: { files: new Map([[`/etc/nginx/conf.d/dedalo-${INSTANCE}.conf`, 'server {}\n']]) },
			sentence: `/etc/nginx/conf.d/dedalo-${INSTANCE}.conf already exists`,
		},
		{
			name: 'the socket exists',
			options: { files: new Map([[`/run/dedalo-${INSTANCE}/dedalo_ts.sock`, '']]) },
			sentence: `the socket /run/dedalo-${INSTANCE}/dedalo_ts.sock already exists`,
		},
		{
			name: 'another site serves the address on our ports',
			options: {
				files: NGINX_PRESENT,
				responses: [
					{ match: '/usr/sbin/nginx -v', stderr: 'nginx version: nginx/1.26.3\n' },
					{
						match: '/usr/sbin/nginx -T',
						stdout: `# configuration file /etc/nginx/sites-enabled/museum.conf:\nserver {\n\tlisten 443 ssl;\n\tserver_name ${SERVER_NAME};\n}\n`,
					},
				],
			},
			sentence: `${SERVER_NAME} is already served on port 80/443 by /etc/nginx/sites-enabled/museum.conf`,
		},
		{
			name: 'a non-standard port held by another program',
			variant: HOST_VARIANTS.find(
				(variant) =>
					variant.os === 'ubuntu2604' && variant.web === 'nginx' && variant.tls === 'files',
			) as HostVariant,
			extra: { https_port: '8443' },
			options: {
				responses: [
					{
						match: '/usr/bin/ss -ltnpH',
						stdout: 'LISTEN 0 511 0.0.0.0:8443 0.0.0.0:* users:(("node",pid=812,fd=21))\n',
					},
				],
			},
			sentence: 'port 8443 is held by node',
		},
		{
			name: 'another PostgreSQL major on the database port (a second cluster would be made beside it)',
			variant: HOST_VARIANTS.find(
				(variant) =>
					variant.os === 'debian13' && variant.web === 'nginx' && variant.tls === 'letsencrypt',
			) as HostVariant,
			options: {
				files: new Map([['/usr/bin/pg_lsclusters', '']]),
				responses: [
					{
						match: '/usr/bin/pg_lsclusters --no-header',
						stdout:
							'16  main    5432 online postgres /var/lib/postgresql/16/main /var/log/postgresql/postgresql-16-main.log\n',
					},
				],
			},
			sentence: 'PostgreSQL 16 already runs on this host on port 5432',
		},
		{
			name: "another file defines the site's nginx upstream (global names: nginx -t would fail host-wide)",
			options: {
				files: NGINX_PRESENT,
				responses: [
					{ match: '/usr/sbin/nginx -v', stderr: 'nginx version: nginx/1.26.3\n' },
					{
						match: '/usr/sbin/nginx -T',
						stdout: `# configuration file /etc/nginx/conf.d/legacy.conf:\nupstream dedalo_${INSTANCE} { server 127.0.0.1:9; }\n`,
					},
				],
			},
			sentence: `nginx name dedalo_${INSTANCE} is already defined in /etc/nginx/conf.d/legacy.conf`,
		},
		{
			name: 'the web server configuration dump fails (an unread dump is no evidence of no clash)',
			options: {
				files: NGINX_PRESENT,
				responses: [
					{ match: '/usr/sbin/nginx -v', stderr: 'nginx version: nginx/1.26.3\n' },
					{ match: '/usr/sbin/nginx -T', exit: 1, stderr: 'nginx: [emerg] unknown directive' },
				],
			},
			sentence: '`nginx -T` (the configuration dump) failed (exit 1)',
		},
		{
			name: "EL Apache's site listing fails (`httpd -S`)",
			variant: HOST_VARIANTS.find(
				(variant) => variant.os === 'el10' && variant.web === 'apache' && variant.tls === 'files',
			) as HostVariant,
			options: {
				files: new Map([['/usr/sbin/apachectl', '']]),
				responses: [
					{ match: '/usr/sbin/httpd -v', stdout: 'Server version: Apache/2.4.63 (AlmaLinux)\n' },
					{ match: '/usr/sbin/httpd -S', exit: 1, stderr: 'AH00526: Syntax error' },
				],
			},
			sentence: '`/usr/sbin/httpd -S` failed (exit 1)',
		},
		{
			name: 'an instance directory already exists (never taken over: the answers may point at /var/www, /srv…)',
			options: { files: new Map([[`/srv/dedalo/${INSTANCE}/`, '']]) },
			sentence: `/srv/dedalo/${INSTANCE} already exists`,
		},
		{
			name: 'a media path that is an existing directory (someone else’s files)',
			extra: { media_path: '/var/www/dedalo/media' },
			options: { files: new Map([['/var/www/dedalo/media/logo.png', 'a site of its own\n']]) },
			sentence: '/var/www/dedalo/media already exists',
		},
	];

	for (const clash of clashes) {
		test(`a clash — ${clash.name}: refused at the System check`, async () => {
			const message = await preflightRefusal(
				clash.variant ?? UBUNTU_NGINX_LE,
				clash.options,
				clash.extra ?? {},
			);
			expect(message).toContain(clash.sentence);
		});
	}

	// campaign 3b N3: Apache chosen on a host where a neighbouring instance's nginx serves
	// 80/443 passed the System check and planned `apt-get install apache2` — and the mirror.
	const listening = (process: string): string =>
		['80', '443']
			.map((port) => `LISTEN 0 511 0.0.0.0:${port} 0.0.0.0:* users:(("${process}",pid=812,fd=6))\n`)
			.join('');
	const NGINX_RUNNING = [
		{ match: '/usr/sbin/nginx -v', stderr: 'nginx version: nginx/1.26.3\n' },
		{ match: '/usr/sbin/nginx -T', stdout: '' },
		{ match: '/usr/bin/ss -ltnpH', stdout: listening('nginx') },
	];

	test('another web server: Apache chosen where nginx is installed and holds 80/443 — refused, naming nginx (N3)', async () => {
		const message = await preflightRefusal(DEBIAN_APACHE_LE, {
			files: NGINX_PRESENT,
			responses: NGINX_RUNNING,
		});
		expect(message).toContain('port 80 is held by nginx — this install configures apache');
		expect(message).toContain('port 443 is held by nginx');
		expect(message).toContain(
			'nginx is installed on this host and this run would install apache beside it',
		);
	});

	test('the mirror: nginx chosen where Apache is installed and holds 80/443 — refused, naming apache2 (N3)', async () => {
		const message = await preflightRefusal(UBUNTU_NGINX_LE, {
			files: new Map([['/usr/sbin/apachectl', '']]),
			responses: [{ match: '/usr/bin/ss -ltnpH', stdout: listening('apache2') }],
		});
		expect(message).toContain('port 80 is held by apache2 — this install configures nginx');
		expect(message).toContain(
			'apache is installed on this host and this run would install nginx beside it',
		);
	});

	test('control: nginx chosen, installed and holding 80/443 (another instance) is not refused (N3)', async () => {
		const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
			files: NGINX_PRESENT,
			responses: NGINX_RUNNING,
		});
		expect(outcome.message ?? '').not.toContain('is held by');
		expect(outcome.result).toBe('complete');
	});

	test('the Review says it BEFORE `yes`: the other web server is on its to-do list (N3)', async () => {
		const { todo } = await todoOn(DEBIAN_APACHE_LE, {
			files: NGINX_PRESENT,
			responses: NGINX_RUNNING,
		});
		expect(todo.join('\n')).toContain('port 80 is held by nginx — this install configures apache');
		const clean = await todoOn(UBUNTU_NGINX_LE, { files: NGINX_PRESENT, responses: NGINX_RUNNING });
		expect(clean.todo.join('\n')).not.toContain('is held by');
	});

	test('a foreign template unit (another installer, an edited copy): refused, never overwritten', async () => {
		const foreign = '[Service]\nExecStart=/usr/local/bin/someone-else\n';
		const { host, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			files: new Map([['/etc/systemd/system/dedalo-ts@.service', foreign]]),
		});
		expect(outcome.failedStep).toBe('host_units');
		expect(outcome.message).toContain('already exist(s) with other content');
		expect(readFileSync(join(host.root, '/etc/systemd/system/dedalo-ts@.service'), 'utf8')).toBe(
			foreign,
		);
	});

	const FILES_VARIANT = HOST_VARIANTS.find(
		(variant) => variant.os === 'ubuntu2604' && variant.web === 'nginx' && variant.tls === 'files',
	) as HostVariant;

	test("the institution's certificate EXPIRED: refused at the System check", async () => {
		const later = Date.now() + 400 * 24 * 3600 * 1000;
		const message = await preflightRefusal(FILES_VARIANT, {}, {}, () => later);
		expect(message).toContain(`${CERT_PATHS.cert}: the certificate expired on`);
	});

	test("the institution's certificate names ANOTHER address: refused", async () => {
		const other = mintCertificate('other.example.org');
		const message = await preflightRefusal(FILES_VARIANT, {
			files: new Map([
				[CERT_PATHS.cert, other.cert],
				[CERT_PATHS.key, other.key],
			]),
		});
		expect(message).toContain(`the certificate does not name ${SERVER_NAME}`);
	});

	test("the institution's key belongs to ANOTHER certificate: refused", async () => {
		const stranger = mintCertificate(SERVER_NAME);
		const message = await preflightRefusal(FILES_VARIANT, {
			files: new Map([[CERT_PATHS.key, stranger.key]]),
		});
		expect(message).toContain('the key does not belong to the certificate');
	});

	test("the institution's chain is NOT TRUSTED by this host: refused at the System check, naming the issuer (campaign 3 C3-13)", async () => {
		const unrelated = mintCertificate('some-other-ca.example.org');
		const message = await preflightRefusal(FILES_VARIANT, {
			files: new Map([[systemCaBundle(FILES_VARIANT.os), unrelated.cert]]),
		});
		expect(message).toContain(
			`${CERT_PATHS.cert}: its chain ends at CN=${SERVER_NAME}, which this machine does not trust`,
		);
		expect(message).toContain('update-ca-certificates');
	});

	test("the institution's VALID certificate passes (the refusals above are not vacuous)", async () => {
		const { outcome } = await freshOn(FILES_VARIANT);
		expect(outcome.result).toBe('complete');
	});
});

// ── the directory modes (the DIR_MODE_REGISTER's rule, for the host steps) ───

describe('every directory a production install creates has a deliberate mode (b)', () => {
	test("the instance's data is never world-readable; MEDIA_PATH at the media tree's mode; root's dirs are root's", () => {
		for (const variant of HOST_VARIANTS) {
			const ctx = productionPlanCtx(variant);
			const dirs = reviewCommands(ctx)
				.map(({ command }) => command)
				.filter((command): command is MkdirCommand => command.kind === 'mkdir');
			expect(dirs.length).toBeGreaterThan(15);
			for (const dir of dirs) {
				// Nothing world-writable, ever; nothing of the instance world-readable.
				expect(dir.mode & 0o002, dir.path).toBe(0);
				if (dir.owner === ctx.paths.user) expect(dir.mode & 0o007, dir.path).toBe(0);
				// A world-searchable dir is root's (the /opt runtime, the shared parents).
				if (dir.mode & 0o001) expect(`${dir.owner}:${dir.group}`, dir.path).toBe('root:root');
			}
			const mode = (path: string) => dirs.find((dir) => dir.path === path)?.mode;
			expect(mode(ctx.paths.media)).toBe(MEDIA_DIR_MODE);
			expect(mode(ctx.paths.privateDir)).toBe(0o700);
			expect(mode(ctx.paths.instanceDir)).toBe(0o750);
			expect(mode(ctx.paths.binDir)).toBe(0o755);
		}
	});
});

// ── the package lists come first (measured: the Debian 13 drill) ────────────

describe('apt: the package lists are fetched before anything is installed (a fresh host has none)', () => {
	test('every apt row: `apt-get update` precedes the first `apt-get install` (a repository setup package included)', () => {
		for (const variant of HOST_VARIANTS.filter((item) => osRowById(item.os).tool === 'apt')) {
			const ctx = productionPlanCtx(variant);
			const apt = reviewCommands(ctx)
				.map(({ command }) => command)
				.filter((command): command is HostCommand & { kind: 'exec' } => command.kind === 'exec')
				.map((command) => command.argv.join(' '))
				.filter((line) => line.startsWith('/usr/bin/apt-get '));
			expect(apt[0], variantName(variant)).toBe('/usr/bin/apt-get update');
			// Debian 13 adds PGDG: its lists are fetched again before the transaction.
			if (variant.os === 'debian13') {
				const install = apt.findIndex((line) => line.includes(' postgresql-18'));
				expect(apt[install - 1], variantName(variant)).toBe('/usr/bin/apt-get update');
			}
		}
	});
});

// ── the 2026-10-12 review: the web steps, the probes, the abort's own guarantees ──

const PG = osRowById('ubuntu2604').pgBinDir;
const PSQL_POSTGRES = `/usr/sbin/runuser -u postgres -- ${PG}/psql -X -q -A -t -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432 -d postgres`;
const PUBLIC_HEALTH = `/usr/bin/curl -sS -o /dev/null -w %{http_code} --max-time 20 --resolve ${SERVER_NAME}:443:127.0.0.1 https://${SERVER_NAME}/health`;
const RULE_COPY = `/etc/nginx/dedalo/${INSTANCE}/media_protection.conf`;
const MAP_COPY = `/etc/nginx/dedalo/${INSTANCE}/media_protection_map.conf`;

/** An instance's host registry entry on the scratch root (null: none). */
function registryEntryOf(host: ScratchHost, name: string): { nginx_map_owner?: boolean } | null {
	const path = join(host.root, `/var/lib/dedalo-install/instances/${name}.json`);
	return existsSync(path)
		? (JSON.parse(readFileSync(path, 'utf8')) as { nginx_map_owner?: boolean })
		: null;
}

/** The engine child failing its run (an abort is then a FULL one: nothing live). */
function engineFails(): RecordedResponse[] {
	const bun = `/opt/dedalo/bun/${BUN_PIN}/bun`;
	const child = `/usr/sbin/runuser -u ded_${INSTANCE} -g ded_${INSTANCE} -- /usr/bin/env HOME=/home/ded_${INSTANCE} ${bun} run /home/ded_${INSTANCE}/dedalo/scripts/install.ts`;
	const dying = `${asServiceHomeDying()} ${bun} run /home/ded_${INSTANCE}/dedalo/scripts/install.ts`;
	return [
		{ match: `${dying} --request-stdin`, exit: 9, stderr: 'the seed restore failed' },
		{
			match: `${child} --status --json`,
			after: `${dying} --request-stdin`,
			until: `${dying} --abort`,
			stdout:
				'{"exists":true,"outcome":"in_progress","failed_step":"install_db_from_default_file"}\n',
		},
	];
}

describe('the web steps never leave the host half-configured (review)', () => {
	test('a failed configuration test at host_web_site: the site goes back to stage 1; an abort removes every web file and the group membership', async () => {
		const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{
					match: '/usr/sbin/nginx -t',
					whenPath: RULE_COPY,
					exit: 1,
					stderr: `nginx: [emerg] duplicate upstream "dedalo_${INSTANCE}"`,
				},
			],
		});
		expect(outcome.failedStep).toBe('host_web_site');
		const ctx = frozenContext(host);
		const site = `/etc/nginx/conf.d/dedalo-${INSTANCE}.conf`;
		// The host's nginx is left with the configuration it accepted (stage 1), never the refused one.
		expect(readFileSync(join(host.root, site), 'utf8')).toBe(siteText(ctx, null));
		// RCY-205: the rule copies the script rendered are put back too — absent on this fresh
		// host — BEFORE any abort; the map ownership recorded first is rolled back (RCY-203).
		for (const path of [RULE_COPY, MAP_COPY, NGINX_MAP_INCLUDE])
			expect(existsSync(join(host.root, path)), path).toBe(false);
		expect(registryEntryOf(host, INSTANCE)?.nginx_map_owner).toBe(false);
		const abort = await runHost(host, laterRequest('abort', plan));
		expect(abort.outcome.message).toBeNull();
		expect(abort.outcome.result).toBe('aborted');
		for (const path of [
			site,
			RULE_COPY,
			`/etc/nginx/dedalo/${INSTANCE}/media_protection_map.conf`,
			`/etc/nginx/dedalo/${INSTANCE}`,
		])
			expect(() => statSync(join(host.root, path)), path).toThrow();
		expect(loggedCommands(host.root)).toContain(`/usr/bin/gpasswd -d www-data ded_${INSTANCE}`);
	});

	// RDA-381: the files go first, then the test and the reload. An --abort that stopped there
	// left the server serving the site from memory, and the next one saw nothing to do.
	test('an --abort whose configuration test fails is finished by the next one: tested and reloaded with no file left', async () => {
		const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE);
		expect(outcome.result).toBe('complete');
		const site = join(host.root, `/etc/nginx/conf.d/dedalo-${INSTANCE}.conf`);
		replaceResponses(host, UBUNTU_NGINX_LE, [
			{ match: '/usr/sbin/nginx -t', exit: 1, stderr: 'nginx: [emerg] in another-site.conf' },
		]);
		const stopped = await runHost(host, laterRequest('abort', plan));
		expect(stopped.outcome.message).toContain('another-site.conf');
		expect(existsSync(site)).toBe(false);
		replaceResponses(host, UBUNTU_NGINX_LE, []);
		const before = loggedCommands(host.root).length;
		const finished = await runHost(host, laterRequest('abort', plan));
		expect(finished.outcome.result).toBe('aborted');
		const ran = loggedCommands(host.root).slice(before);
		const tested = ran.indexOf('/usr/sbin/nginx -t');
		expect(tested).toBeGreaterThan(-1);
		const reload = `/bin/sh ${host.source}/deploy/dedalo-nginx-reload.sh nginx`;
		expect(ran.indexOf(reload)).toBeGreaterThan(tested);
		// once, not at every web step's undo
		expect(ran.filter((line) => line === reload)).toHaveLength(1);
	});

	test("Apache: a failed module listing is refused as what it is — never read as 'modules missing'", async () => {
		const { outcome } = await freshOn(DEBIAN_APACHE_LE, {
			responses: [{ match: '/usr/sbin/apache2ctl -M', exit: 1, stderr: 'AH00526: Syntax error' }],
		});
		expect(outcome.failedStep).toBe('host_web_http');
		expect(outcome.message).toContain("listing Apache's modules failed");
		expect(outcome.message).not.toContain('lacks the modules');
	});

	test('the site includes only ROOT-OWNED copies of the media rules, never a file under MEDIA_PATH', () => {
		const ctx = productionPlanCtx(UBUNTU_NGINX_LE);
		const includes = [
			...siteText(ctx, certificatePaths(ctx)).matchAll(/^\s*include\s+(\S+);/gm),
		].map((m) => m[1] as string);
		expect(includes).toEqual([RULE_COPY]);
		expect(includes.filter((path) => path.startsWith(ctx.paths.media))).toEqual([]);
		const apache = productionPlanCtx(DEBIAN_APACHE_LE);
		const rules = `/etc/apache2/dedalo/${apache.paths.instance}`;
		// Owner ruling E4: the host vhost serves NOTHING from disk — no Directory, no Alias, its
		// one Include root's proxy-secret file; the instance's own backend reads the files.
		const vhost = siteText(apache, certificatePaths(apache));
		// (the :80 vhost's one Alias is root's ACME webroot, never the instance's)
		// floored (second review #7): a moved marker must not slice to one character
		const at = vhost.indexOf(`<VirtualHost *:${apache.answers.https_port}>`);
		expect(at).toBeGreaterThan(-1);
		const https = vhost.slice(at);
		expect(https).toContain(
			`ProxyPass / http://127.0.0.1:${apache.facts.web.backendPort ?? BACKEND_PORT_FIRST}/`,
		);
		expect(https).not.toMatch(/^\s*(<Directory|Alias|AllowOverride)\b/m);
		for (const path of [apache.paths.instanceDir, apache.paths.media]) {
			expect(vhost).not.toContain(path);
		}
		expect([...vhost.matchAll(/^\s*Include\s+(\S+)$/gm)].map((m) => m[1])).toEqual([
			`${rules}/frontend_secret.conf`,
		]);
		const backend = backendWrites(apache, siteInputOf(apache, certificatePaths(apache)))[0]
			?.content as string;
		// RCX-245: no .htaccess is ever read (every AllowOverride is None), and the media
		// gate is an Include of root's copy — never a file under MEDIA_PATH.
		const overrides = [...backend.matchAll(/^\s*AllowOverride\s+(.+)$/gm)].map((m) => m[1]);
		expect(overrides.length).toBeGreaterThan(0);
		expect(new Set(overrides)).toEqual(new Set(['None']));
		const apacheIncludes = [...backend.matchAll(/^\s*Include\s+(\S+)$/gm)].map((m) => m[1]);
		expect(apacheIncludes).toEqual([
			`${rules}/backend_secret.conf`,
			`${rules}/media_protection.conf`,
		]);
		const media =
			new RegExp(`<Directory ${apache.paths.media}>([\\s\\S]*?)</Directory>`).exec(backend)?.[1] ??
			'';
		expect(media).toContain(`Include ${rules}/media_protection.conf`);
	});
});

describe('the public address is polled while the reload settles (review)', () => {
	test('it answers on the 4th probe: the install completes', async () => {
		const { host, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{ match: PUBLIC_HEALTH, afterCount: 3, stdout: '200' },
				{ match: PUBLIC_HEALTH, stdout: '000' },
			],
		});
		expect(outcome.message).toBeNull();
		expect(outcome.result).toBe('complete');
		expect(loggedCommands(host.root).filter((line) => line === PUBLIC_HEALTH).length).toBe(4);
	});

	test('it never answers: refused after the bound, the probe file removed', async () => {
		let clock = Date.now();
		const { host, outcome } = await freshOn(
			UBUNTU_NGINX_LE,
			{ responses: [{ match: PUBLIC_HEALTH, stdout: '000' }] },
			{},
			() => {
				clock += 5_000;
				return clock;
			},
		);
		expect(outcome.failedStep).toBe('host_public_probe');
		expect(outcome.message).toContain('/health through the public address: expected 200, got 000');
		const log = loggedCommands(host.root);
		expect(log.filter((line) => line === PUBLIC_HEALTH).length).toBeGreaterThan(3);
		// The probe file: written and removed by the instance user, never by root through a path.
		const probe = `/home/ded_${INSTANCE}/media/image/thumb/dd_install_probe_dd0_0.jpg`;
		expect(log).toContain(
			`/usr/sbin/runuser -u ded_${INSTANCE} -g ded_${INSTANCE} -- /usr/bin/install -D -m 0640 /dev/null ${probe}`,
		);
		expect(log).toContain(
			`/usr/sbin/runuser -u ded_${INSTANCE} -g ded_${INSTANCE} -- /usr/bin/rm -f ${probe}`,
		);
	});
});

/** The Review the operator sees for `variant` on a planted host (the scratch seam armed). */
async function reviewOn(host: ScratchHost, plan: ReturnType<typeof productionPlan>['plan']) {
	const previous = process.env.DEDALO_INSTALL_HOST_ROOT;
	process.env.DEDALO_INSTALL_HOST_ROOT = host.root;
	try {
		return await reviewHostCommands(plan);
	} finally {
		if (previous === undefined) delete process.env.DEDALO_INSTALL_HOST_ROOT;
		else process.env.DEDALO_INSTALL_HOST_ROOT = previous;
	}
}

/** The package default-site note of a run that installs nginx (campaign 3e E5 — its own gate). */
const PLANNED_DEFAULT =
	/^port 80: the default site stays yours \(\/etc\/nginx\/sites-enabled\/default,/;

/**
 * The Review's to-do lines ([] when it has no to-do block) — `todo` without the
 * nginx package's default-site note (asserted by the E5 gate: `allTodo`).
 */
async function todoOn(
	variant: HostVariant,
	options: PlantOptions,
	extra: Record<string, unknown> = {},
) {
	const host = scratchHost(variant, options);
	const { plan } = productionPlan(variant, extra);
	const blocks = await reviewOn(host, plan);
	const allTodo = blocks.find((block) => block.step === REVIEW_TODO_STEP)?.commands ?? [];
	return {
		host,
		blocks,
		allTodo,
		todo: allTodo.filter((line) => !PLANNED_DEFAULT.test(line)),
	};
}

const FIREWALLD = (services: string, ports = ''): RecordedResponse[] => [
	{ match: '/usr/bin/systemctl is-active firewalld', stdout: 'active\n' },
	{ match: '/usr/bin/firewall-cmd --get-default-zone', stdout: 'public\n' },
	{ match: '/usr/bin/firewall-cmd --zone=public --list-services', stdout: `${services}\n` },
	{ match: '/usr/bin/firewall-cmd --zone=public --list-ports', stdout: `${ports}\n` },
];

const UFW = (rules: string): { files: Map<string, string>; responses: RecordedResponse[] } => ({
	files: new Map([['/usr/sbin/ufw', '']]),
	responses: [
		{
			match: '/usr/sbin/ufw status',
			stdout: `Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n${rules}`,
		},
	],
});

describe('what the operator must do is on the Review BEFORE the install (campaign 3)', () => {
	const OPEN_80_443 =
		'firewall-cmd --permanent --add-service=http --add-service=https && firewall-cmd --reload';

	test('firewalld without http/https: the Review to-do and the run tell the exact command (C3-6)', async () => {
		const { todo } = await todoOn(UBUNTU_NGINX_LE, {
			responses: FIREWALLD('cockpit dhcpv6-client ssh'),
		});
		expect(todo.join('\n')).toContain(OPEN_80_443);
		expect(todo.join('\n')).toContain(
			'firewalld (default zone public) does not allow port 80 and 443',
		);
		const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: FIREWALLD('cockpit dhcpv6-client ssh'),
		});
		expect(outcome.result).toBe('complete');
		// The closing To-do carries it (told — never run).
		expect(outcome.told.join('\n')).toContain(OPEN_80_443);
	});

	test('firewalld with http and https (or the ports): no to-do, the run says they are allowed', async () => {
		for (const [services, ports] of [
			['ssh http https', ''],
			['ssh', '80/tcp 443/tcp'],
			['ssh http', '400-500/tcp'],
		] as const) {
			const { todo } = await todoOn(UBUNTU_NGINX_LE, { responses: FIREWALLD(services, ports) });
			expect(todo, `${services} | ${ports}`).toEqual([]);
		}
		// Nothing to do: said once on the preflight's own line, never under To do (campaign 3c D16).
		const host = scratchHost(UBUNTU_NGINX_LE, { responses: FIREWALLD('ssh http https') });
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		const { outcome, transcript } = await runHost(host, freshRequest(planFile));
		expect(outcome.result).toBe('complete');
		expect(transcript.lines.join('\n')).toContain(
			'firewall (checked, not changed): firewalld (default zone public) allows port 80 and 443',
		);
		expect(outcome.told.join('\n')).not.toContain('firewall');
	});

	test('ufw active and allowing 80/443: not under To do; ufw closed: told with its command (campaign 3c D16)', async () => {
		const open = UFW('80,443/tcp                 ALLOW       Anywhere\n');
		const allowed = await runHost(
			scratchHost(UBUNTU_NGINX_LE, open),
			freshRequest(productionPlan(UBUNTU_NGINX_LE).planFile),
		);
		expect(allowed.outcome.result).toBe('complete');
		expect(allowed.outcome.told.join('\n')).not.toContain('firewall');
		expect(allowed.transcript.lines.join('\n')).toContain('ufw (active) allows port 80 and 443');
		// CONTROL: closed — the closing To-do carries the command.
		const closed = await runHost(
			scratchHost(UBUNTU_NGINX_LE, UFW('')),
			freshRequest(productionPlan(UBUNTU_NGINX_LE).planFile),
		);
		expect(closed.outcome.result).toBe('complete');
		expect(closed.outcome.told.join('\n')).toContain('ufw allow 80,443/tcp');
	});

	test('only https missing: only https is opened', async () => {
		const { todo } = await todoOn(UBUNTU_NGINX_LE, { responses: FIREWALLD('ssh http') });
		expect(todo.join('\n')).toContain(
			'firewall-cmd --permanent --add-service=https && firewall-cmd --reload',
		);
		expect(todo.join('\n')).not.toContain('--add-service=http ');
	});

	test('ufw active without 80/443: `ufw allow 80,443/tcp`; with a web profile or the ports: nothing to do', async () => {
		const closed = await todoOn(UBUNTU_NGINX_LE, UFW(''));
		expect(closed.todo.join('\n')).toContain('ufw allow 80,443/tcp');
		for (const rules of [
			'Nginx Full                 ALLOW       Anywhere\n',
			'80,443/tcp                 ALLOW       Anywhere\n80,443/tcp (v6)            ALLOW       Anywhere (v6)\n',
			'80/tcp                     ALLOW       Anywhere\n443                        ALLOW       Anywhere\n',
		]) {
			expect((await todoOn(UBUNTU_NGINX_LE, UFW(rules))).todo, rules).toEqual([]);
		}
		// A DENY rule opens nothing.
		const denied = await todoOn(
			UBUNTU_NGINX_LE,
			UFW('80,443/tcp                 DENY        Anywhere\n'),
		);
		expect(denied.todo.join('\n')).toContain('ufw prepend allow 80,443/tcp');
	});

	test('RDA-705: an outbound rule, one source’s ALLOW and an ALLOW behind a DENY do not open the site', async () => {
		const told = async (rules: string): Promise<string> =>
			(await todoOn(UBUNTU_NGINX_LE, UFW(rules))).todo.join('\n');
		for (const outbound of ['ALLOW OUT', 'ALLOW FWD']) {
			expect(await told(`80,443/tcp                 ${outbound}   Anywhere\n`)).toContain(
				'ufw (active) does not allow port 80 and 443',
			);
		}
		expect(await told('80,443/tcp                 ALLOW       10.0.0.0/8\n')).toContain(
			'ufw (active) allows port 80 and 443 only from 10.0.0.0/8',
		);
		// First match decides, and a plain `ufw allow` would be appended behind the DENY.
		for (const target of ['80,443/tcp', 'Anywhere  ']) {
			const behind = await told(
				`${target}                 DENY        Anywhere\n80,443/tcp                 ALLOW       Anywhere\n`,
			);
			expect(behind).toContain('ufw prepend allow 80,443/tcp');
		}
		// CONTROL: one source refused, one interface refused, or the verbose `ALLOW IN`: open.
		for (const open of [
			'80,443/tcp                 DENY        203.0.113.9\n80,443/tcp                 ALLOW       Anywhere\n',
			'80,443/tcp on eth1         DENY        Anywhere\n80,443/tcp                 ALLOW       Anywhere\n',
			'80,443/tcp                 ALLOW IN    Anywhere                   # web\n',
			'80,443/tcp                 ALLOW       10.0.0.0/8\n80,443/tcp                 ALLOW       Anywhere\n',
		]) {
			expect(await told(open), open).toBe('');
		}
	});

	test('Debian, Apache chosen and not installed yet: the a2enmod line is on the Review and told by the preflight (C3-34)', async () => {
		const command =
			'a2enmod ssl headers http2 rewrite proxy proxy_http && systemctl restart apache2';
		const { todo } = await todoOn(DEBIAN_APACHE_LE, {});
		expect(todo.join('\n')).toContain(command);
		expect(todo.join('\n')).toContain('this run installs Apache');
		const { outcome } = await freshOn(DEBIAN_APACHE_LE);
		expect(outcome.told.join('\n')).toContain(command);
		// The RHEL family's httpd + mod_ssl + mod_http2 load them all: nothing to do.
		const el = HOST_VARIANTS.find((v) => v.os === 'el10' && v.web === 'apache') as HostVariant;
		expect((await todoOn(el, {})).todo).toEqual([]);
		// nginx: never.
		expect((await todoOn(UBUNTU_NGINX_LE, {})).todo).toEqual([]);
	});

	test("the institution's certificate expires in 10 days: the warning is on the Review and in the System check (C3-56)", async () => {
		const FILES = HOST_VARIANTS.find(
			(v) => v.os === 'ubuntu2604' && v.web === 'nginx' && v.tls === 'files',
		) as HostVariant;
		const soon = mintCertificate(SERVER_NAME, 10);
		const files = new Map([
			[CERT_PATHS.cert, soon.cert],
			[CERT_PATHS.key, soon.key],
			[systemCaBundle(FILES.os), soon.cert],
		]);
		const { todo } = await todoOn(FILES, { files });
		expect(todo.join('\n')).toMatch(
			/certificate \/etc\/ssl\/demo\/fullchain\.pem: the certificate expires on \S+ \(under 30 days\)/,
		);
		const host = scratchHost(FILES, { files });
		const { planFile } = productionPlan(FILES);
		const { outcome, transcript } = await runHost(host, freshRequest(planFile));
		expect(outcome.result).toBe('complete');
		expect(transcript.lines.join('\n')).toContain('(under 30 days)');
		// A certificate with a year left: nothing on the Review.
		expect((await todoOn(FILES, {})).todo).toEqual([]);
	});

	test('a second instance of the same pin: the byte-identical runtime is NOT reinstalled (C3-57)', async () => {
		const bun = `/opt/dedalo/bun/${BUN_PIN}/bun`;
		const identical = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{ match: '/usr/bin/cmp -s', exit: 0 },
				{ match: `${bun} --version`, stdout: `${BUN_PIN}\n` },
			],
		});
		expect(identical.outcome.result).toBe('complete');
		const log = loggedCommands(identical.host.root);
		expect(log).toContain(
			`/usr/bin/cmp -s /var/lib/dedalo-install/bun/${BUN_PIN}/extract/bun-linux-x64/bun ${bun}`,
		);
		expect(log.filter((line) => line.startsWith('/usr/bin/install -D -m 0755'))).toEqual([]);
		// A different (or absent) runtime IS installed — the skip is not vacuous.
		const fresh = await freshOn(UBUNTU_NGINX_LE);
		expect(
			loggedCommands(fresh.host.root).filter((line) =>
				line.startsWith('/usr/bin/install -D -m 0755'),
			),
		).toHaveLength(1);
	});

	test('a second instance: the shared directories that exist are marked "exists, not created" (C3-57)', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE, {
			files: new Map([
				['/srv/dedalo/', ''],
				['/opt/dedalo/', ''],
			]),
		});
		const { plan } = productionPlan(UBUNTU_NGINX_LE);
		const blocks = await reviewOn(host, plan);
		const labels = blocks.map((block) => block.label).join('\n');
		expect(labels).toContain('exists, not created: ');
		expect(labels).toMatch(/exists, not created: [^\n]*\/srv\/dedalo(,|$)/m);
		const fresh = await reviewOn(scratchHost(UBUNTU_NGINX_LE), plan);
		// A fresh host: only what really exists there (the bootstrap's Bun cache) is marked.
		expect(fresh.map((block) => block.label).join('\n')).not.toMatch(
			/exists, not created: [^\n]*\/(srv|opt)\/dedalo(,|$)/m,
		);
		// campaign 3b N26: the mkdir line of an existing directory says so ITSELF — never a
		// header "exists" above a bare `mkdir` of the same path.
		const lines = (review: typeof blocks): string[] => review.flatMap((block) => block.commands);
		const bare = (review: typeof blocks, path: string): string[] =>
			lines(review).filter(
				(line) =>
					line.startsWith(`mkdir ${path} (`) &&
					!line.endsWith(EXISTS_NOT_CREATED) &&
					!line.endsWith(reviewTest.USED_AS_IS),
			);
		expect(lines(blocks).filter((line) => line.startsWith('mkdir /srv/dedalo (')).length).toBe(1);
		expect(bare(blocks, '/srv/dedalo')).toEqual([]);
		expect(bare(blocks, '/opt/dedalo')).toEqual([]);
		// …and the bootstrap's Bun cache on a fresh host (the measured N26 case)
		const cache = `/var/lib/dedalo-install/bun/${BUN_PIN}`;
		expect(lines(fresh).some((line) => line.startsWith(`mkdir ${cache} (`))).toBe(true);
		expect(bare(fresh, cache)).toEqual([]);
		// a directory that does not exist keeps its plain mkdir line (not vacuous)
		expect(bare(fresh, '/srv/dedalo')).toHaveLength(1);
	});

	test('RDA-1145: what the Review says of an existing directory is what the run does to it', async () => {
		const existing = ['/srv/dedalo', '/opt/dedalo', `/var/lib/dedalo-install/bun/${BUN_PIN}`];
		const host = scratchHost(UBUNTU_NGINX_LE, {
			files: new Map(existing.map((path) => [`${path}/`, ''])),
			modes: existing.map((path) => [path, 0o711] as const),
		});
		const { plan, planFile } = productionPlan(UBUNTU_NGINX_LE);
		const lines = (await reviewOn(host, plan)).flatMap((block) => block.commands);
		expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
		const said = existing.map((path) => {
			const line = lines.find((text) => text.startsWith(`mkdir ${path} (`)) ?? '';
			const mode = statSync(join(host.root, path)).mode & 0o7777;
			const shown = Number.parseInt(/\((\d+) /.exec(line)?.[1] ?? '', 8);
			if (line.endsWith(reviewTest.USED_AS_IS)) return [path, 'kept', mode === 0o711];
			return [path, 'set as shown', line.endsWith(EXISTS_NOT_CREATED) && mode === shown];
		});
		expect(said).toEqual([
			['/srv/dedalo', 'kept', true],
			['/opt/dedalo', 'kept', true],
			[`/var/lib/dedalo-install/bun/${BUN_PIN}`, 'set as shown', true],
		]);
	});
});

describe("the instance's database is its role's alone (campaign 3 C3-62)", () => {
	test('PUBLIC loses CONNECT and TEMPORARY right after CREATE DATABASE; the role keeps them', () => {
		const ctx = productionPlanCtx(UBUNTU_NGINX_LE);
		const stdin = databaseCommands(ctx).map((command) =>
			command.stdin !== undefined && 'text' in command.stdin ? command.stdin.text : '',
		);
		const create = stdin.findIndex((text) => text.startsWith('CREATE DATABASE'));
		expect(create).toBeGreaterThan(-1);
		expect(stdin[create + 1]).toBe(
			`REVOKE CONNECT, TEMPORARY ON DATABASE "dedalo_${INSTANCE}" FROM PUBLIC;\nGRANT CONNECT, TEMPORARY ON DATABASE "dedalo_${INSTANCE}" TO "ded_${INSTANCE}";\n`,
		);
		// --db-mode existing: nothing is created, nothing revoked.
		expect(
			databaseCommands(productionPlanCtx(UBUNTU_NGINX_LE, REPO_ROOT, { db_mode: 'existing' })),
		).toEqual([]);
	});

	test('PUBLIC can still connect: host_database does not verify', async () => {
		const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{
					match:
						'/usr/sbin/runuser -u postgres -- /usr/lib/postgresql/18/bin/psql -X -q -A -t -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432 -d postgres -c SELECT has_database_privilege(',
					stdout: 't\n',
				},
			],
		});
		expect(outcome.failedStep).toBe('host_database');
		expect(outcome.message).toContain(`PUBLIC may still connect to dedalo_${INSTANCE}`);
	});
});

describe('the release from a CHECKOUT the operator owns (campaign 3 C3-7)', () => {
	/** A fresh run whose source is a git checkout (the operator's clone). */
	async function fromCheckout(responses: RecordedResponse[] = []) {
		const host = scratchHost(UBUNTU_NGINX_LE, { responses });
		mkdirSync(join(host.source, '.git'));
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		return { host, outcome: (await runHost(host, freshRequest(planFile))).outcome };
	}

	test('git archive names THAT checkout safe for this one command (never the global config), fsmonitor off', async () => {
		const { host, outcome } = await fromCheckout();
		expect(outcome.result).toBe('complete');
		const archive = loggedCommands(host.root).filter((line) => line.includes(' archive '));
		expect(archive).toEqual([
			`/usr/bin/git -c safe.directory=${host.source} -c core.fsmonitor=false -C ${host.source} archive --format=tar -o /var/lib/dedalo-install/release-${INSTANCE}/release.tar HEAD`,
		]);
		expect(loggedCommands(host.root).filter((line) => line.includes('--global'))).toEqual([]);
	});

	test("the release is extracted without re-moding the 0750 tree (the archive's `./` entry: --no-overwrite-dir)", async () => {
		// A release tree (not a checkout) is archived with its `./` entry, whose mode GNU tar
		// would otherwise give the existing 0750 tree (campaign 3, the hand-install runs).
		const { host, outcome } = await freshOn(UBUNTU_NGINX_LE);
		expect(outcome.result).toBe('complete');
		const extract = loggedCommands(host.root).filter((line) => line.includes('/usr/bin/tar -xf'));
		expect(extract).toHaveLength(1);
		expect(extract[0]).toContain(' --no-overwrite-dir');
	});

	test("a git refusal shows git's `fatal:` line, not only its trailing hint", async () => {
		const { outcome } = await fromCheckout([
			{
				match: '/usr/bin/git ',
				exit: 128,
				stderr: [
					"fatal: detected dubious ownership in repository at '/home/op/dedalo'",
					'To add an exception for this directory, call:',
					'',
					'\tgit config --global --add safe.directory /home/op/dedalo',
				].join('\n'),
			},
		]);
		expect(outcome.failedStep).toBe('host_runtime');
		expect(outcome.message).toContain(
			"archive the source tree (HEAD) failed (exit 128): fatal: detected dubious ownership in repository at '/home/op/dedalo' … git config --global --add safe.directory /home/op/dedalo",
		);
	});
});

describe('a failed public probe says WHY (campaign 3 C3-13)', () => {
	test('curl exit 60 (the chain is not trusted by this host): the sentence names it and how to trust the CA', async () => {
		let clock = Date.now();
		const { outcome } = await freshOn(
			UBUNTU_NGINX_LE,
			{
				responses: [
					{
						match: PUBLIC_HEALTH,
						exit: 60,
						stdout: '000',
						stderr:
							'curl: (60) SSL certificate problem: self-signed certificate in certificate chain',
					},
				],
			},
			{},
			() => {
				clock += 5_000;
				return clock;
			},
		);
		expect(outcome.failedStep).toBe('host_public_probe');
		expect(outcome.message).toContain(
			'expected 200, got 000 — the certificate chain is not trusted by this host',
		);
		expect(outcome.message).toContain('update-ca-certificates');
		expect(outcome.message).toContain('update-ca-trust');
		expect(outcome.message).toContain('(curl: (60) SSL certificate problem');
	});

	test("a failed configuration test quotes nginx's [emerg] line, not only its closing `test failed`", async () => {
		const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{
					match: '/usr/sbin/nginx -t',
					exit: 1,
					stderr: [
						'nginx: [emerg] a duplicate default server for 0.0.0.0:80 in /etc/nginx/sites-enabled/default:22',
						'nginx: configuration file /etc/nginx/nginx.conf test failed',
					].join('\n'),
				},
			],
		});
		expect(outcome.message).toContain(
			'test the nginx configuration failed (exit 1): nginx: [emerg] a duplicate default server for 0.0.0.0:80 in /etc/nginx/sites-enabled/default:22 … nginx: configuration file /etc/nginx/nginx.conf test failed',
		);
	});

	test('curl exit 7 (nothing listens): the web server is named, not a TLS problem', async () => {
		let clock = Date.now();
		const { outcome } = await freshOn(
			UBUNTU_NGINX_LE,
			{ responses: [{ match: PUBLIC_HEALTH, exit: 7, stdout: '000' }] },
			{},
			() => {
				clock += 5_000;
				return clock;
			},
		);
		expect(outcome.message).toContain('nothing answers on that port (is nginx running?');
		expect(outcome.message).not.toContain('not trusted');
	});
});

describe("a Let's Encrypt STAGING install completes (the probe cannot verify a test chain)", () => {
	const STAGING_HEALTH = `/usr/bin/curl -sS -o /dev/null -w %{http_code} --max-time 20 --resolve ${SERVER_NAME}:443:127.0.0.1 --insecure https://${SERVER_NAME}/health`;

	test('staging: every public probe skips chain verification, the install completes and says so', async () => {
		const { host, outcome } = await freshOn(
			UBUNTU_NGINX_LE,
			{ responses: [{ match: STAGING_HEALTH, stdout: '200' }] },
			{ letsencrypt_staging: true },
		);
		expect(outcome.message).toBeNull();
		expect(outcome.result).toBe('complete');
		const probes = loggedCommands(host.root).filter((line) =>
			line.includes('--max-time 20 --resolve'),
		);
		expect(probes.length).toBeGreaterThanOrEqual(3);
		for (const line of probes) expect(line).toContain(' --insecure ');
	});

	test('a real certificate: no probe ever skips chain verification', async () => {
		const { host, outcome } = await freshOn(UBUNTU_NGINX_LE);
		expect(outcome.result).toBe('complete');
		const probes = loggedCommands(host.root).filter((line) =>
			line.includes('--max-time 20 --resolve'),
		);
		expect(probes.length).toBeGreaterThanOrEqual(3);
		for (const line of probes) expect(line).not.toContain('--insecure');
	});
});

describe('a unit that REFUSED to boot, or that systemd gave up on, stops the first-boot wait at once (phase 5, VM F5)', () => {
	const SOCKET_HEALTH = '/usr/bin/curl -s -o /dev/null -w %{http_code} --max-time 10 --unix-socket';
	const show = (property: string) =>
		`/usr/bin/systemctl show -p ${property} --value dedalo-ts@${INSTANCE}.service`;

	test('the refusal exit is the engine one (not imported by the root-run step — held equal here)', () => {
		expect(REFUSED_BOOT_EXIT).toBe(NOT_INSTALLED_EXIT_CODE);
	});

	test('exit 78 (`failed`, never restarted): refused on the first poll, naming the unit and the journal', async () => {
		let clock = Date.now();
		const { host, outcome } = await freshOn(
			UBUNTU_NGINX_LE,
			{
				responses: [
					{ match: SOCKET_HEALTH, exit: 7, stdout: '000' },
					{ match: show('Result'), stdout: 'exit-code\n' },
					{ match: show('ExecMainStatus'), stdout: '78\n' },
				],
			},
			{},
			() => {
				clock += 5_000;
				return clock;
			},
		);
		expect(outcome.failedStep).toBe('host_first_boot');
		// Past the engine steps: the ✖ hint names no salt (RCY-184 retired campaign 3e E3's read command).
		const hint = outcome.hint.join('\n');
		expect(hint).toContain('--resume');
		expect(hint).not.toContain('DEDALO_SALT_STRING');
		expect(hint).not.toContain('scratch-salt-value');
		expect(outcome.message).toContain(`dedalo-ts@${INSTANCE}.service refused to boot (exit 78`);
		expect(outcome.message).toContain(`journalctl -u dedalo-ts@${INSTANCE}.service`);
		// One poll, not the whole bound.
		expect(loggedCommands(host.root).filter((line) => line.startsWith(SOCKET_HEALTH)).length).toBe(
			1,
		);
	});

	/** Run an install over `responses`, five seconds a clock read: its outcome and how often each wait polled. */
	const waited = async (responses: RecordedResponse[], variant: HostVariant = UBUNTU_NGINX_LE) => {
		let clock = Date.now();
		const { host, outcome } = await freshOn(variant, { responses }, {}, () => {
			clock += 5_000;
			return clock;
		});
		const log = loggedCommands(host.root);
		return {
			outcome,
			healthPolls: log.filter((line) => line.startsWith(SOCKET_HEALTH)).length,
			migrationPolls: log.filter((line) => line.includes('scripts/ops/boot_status.ts')).length,
			publicPolls: log.filter((line) => line === PUBLIC_HEALTH).length,
		};
	};
	const BOOT_STATUS = `${asServiceHome()} /opt/dedalo/bun/${BUN_PIN}/bun run scripts/ops/boot_status.ts --json`;
	const GIVEN_UP = `dedalo-ts@${INSTANCE}.service failed and systemd will not start it again (Result=exit-code)`;
	const gaveUp: RecordedResponse[] = [
		{ match: show('ActiveState'), stdout: 'failed\n' },
		{ match: show('Result'), stdout: 'exit-code\n' },
		{ match: show('ExecMainStatus'), stdout: '1\n' },
	];

	test('the /health wait: a `failed` unit is refused on the first poll, naming the result and the journal', async () => {
		const { outcome, healthPolls } = await waited([
			{ match: SOCKET_HEALTH, exit: 7, stdout: '000' },
			...gaveUp,
		]);
		expect(outcome.failedStep).toBe('host_first_boot');
		expect(outcome.message).toContain(GIVEN_UP);
		expect(outcome.message).toContain(`journalctl -u dedalo-ts@${INSTANCE}.service`);
		expect(outcome.message).not.toContain('refused to boot');
		expect(healthPolls).toBe(1);
	});

	test('each start forgets the failed ones before it, so a resume after the cause was corrected is not refused by StartLimitBurst', async () => {
		const { host } = await freshOn(DEBIAN_APACHE_LE);
		const log = loggedCommands(host.root);
		for (const [verb, unit] of [
			['start', `dedalo-ts@${INSTANCE}.service`],
			['restart', `dedalo-web@${INSTANCE}.service`],
		]) {
			const at = log.indexOf(`/usr/bin/systemctl ${verb} ${unit}`);
			expect(at).toBeGreaterThan(0);
			expect(log[at - 1]).toBe(`/usr/bin/systemctl reset-failed ${unit}`);
		}
	});

	test('the migrations wait: a unit that fails after it answered is refused on the first poll too', async () => {
		const { outcome, migrationPolls } = await waited([
			{ match: BOOT_STATUS, stdout: '{"pending":["0001_x.sql"]}\n' },
			...gaveUp,
		]);
		expect(outcome.failedStep).toBe('host_first_boot');
		expect(outcome.message).toContain(GIVEN_UP);
		expect(migrationPolls).toBe(1);
	});

	test('the public address: a serving unit systemd gave up on ends the retries, the probe failure still said', async () => {
		const web = '/usr/bin/systemctl show -p';
		const { outcome, publicPolls } = await waited([
			{ match: PUBLIC_HEALTH, stdout: '000' },
			{ match: `${web} ActiveState --value nginx.service`, stdout: 'failed\n' },
			{ match: `${web} Result --value nginx.service`, stdout: 'signal\n' },
		]);
		expect(outcome.failedStep).toBe('host_public_probe');
		expect(outcome.message).toContain('/health through the public address: expected 200, got 000');
		expect(outcome.message).toContain(
			'nginx.service failed and systemd will not start it again (Result=signal) — see journalctl -u nginx.service',
		);
		expect(publicPolls).toBe(1);
	});

	test('a unit between two automatic restarts (`activating`) is waited for: the wait runs to its bound (the check is not vacuous)', async () => {
		let clock = Date.now();
		const { host, outcome } = await freshOn(
			UBUNTU_NGINX_LE,
			{
				responses: [
					{ match: SOCKET_HEALTH, exit: 7, stdout: '000' },
					{ match: show('ActiveState'), stdout: 'activating\n' },
					{ match: show('Result'), stdout: 'exit-code\n' },
					{ match: show('ExecMainStatus'), stdout: '1\n' },
				],
			},
			{},
			() => {
				clock += 60_000;
				return clock;
			},
		);
		expect(outcome.failedStep).toBe('host_first_boot');
		expect(outcome.message).not.toContain('refused to boot');
		expect(outcome.message).toContain('not reached after');
		expect(
			loggedCommands(host.root).filter((line) => line.startsWith(SOCKET_HEALTH)).length,
		).toBeGreaterThan(1);
	});
});

describe('an abort undoes only what it measured as created (review)', () => {
	test("the shared runtime is kept while another instance's server drop-in runs it, even under a stale registry pin; an unreadable one keeps it too (RCY-119, runtime.ts undoBun)", async () => {
		const abortWith = async (siblingDropin: string | null) => {
			const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, { responses: engineFails() });
			expect(outcome.failedStep).toBe('host_engine');
			const entry = join(host.root, '/var/lib/dedalo-install/instances/other.json');
			writeFileSync(
				entry,
				JSON.stringify({ instance: 'other', bun_pin: '0.0.1', templates: true }),
			);
			if (siblingDropin !== null) {
				const dropin = join(host.root, dropinPath('dedalo-ts@.service', 'other'));
				mkdirSync(dirname(dropin), { recursive: true });
				writeFileSync(dropin, siblingDropin);
			}
			const aborted = await runHost(host, laterRequest('abort', plan, DB));
			expect(aborted.outcome.result).toBe('aborted');
			return aborted.transcript.lines.join('\n');
		};
		const bun = `/opt/dedalo/bun/${BUN_PIN}/bun`;
		expect(await abortWith(`[Service]\nExecStart=\nExecStart=${bun} run /x/server.ts\n`)).toContain(
			'Bun kept (another instance uses it)',
		);
		expect(await abortWith('[Service]\nExecStart=/usr/bin/env bun run x\n')).toContain('Bun kept');
		// CONTROL: the stale registry pin alone, no drop-in running it — removed
		expect(await abortWith(null)).toContain('Bun removed');
	});

	test('PostgreSQL unknowable at the System check: the existing role is measured before the CREATE and never dropped', async () => {
		const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{ match: `/usr/sbin/runuser -u postgres -- ${PG}/psql -XAtq`, stdout: '' },
				{ match: `${PSQL_POSTGRES} -c SELECT 1 / count(*) FROM pg_roles`, stdout: '1\n' },
				...engineFails(),
			],
		});
		expect(outcome.failedStep).toBe('host_engine');
		const state = readStateFile(join(host.root, RUN_DIR));
		expect(state?.preflight.host?.facts.roleExists).toBeNull();
		expect(state?.created.host?.pg_role).toBe(false);
		expect(state?.created.host?.pg_database).toBe(true);
		expect(stdinSql(host, PSQL_POSTGRES)).toEqual([CREATE_DATABASE, CONNECT_ONLY]);
		const aborted = await runHost(host, laterRequest('abort', plan, DB));
		expect(aborted.outcome.result).toBe('aborted');
		// + DROP DATABASE — never DROP ROLE (the role existed before the install)
		expect(stdinSql(host, PSQL_POSTGRES)).toEqual([CREATE_DATABASE, CONNECT_ONLY, DROP_DATABASE]);
		expect(aborted.transcript.lines.join('\n')).toContain(`dropped ${DB}`);
		expect(aborted.transcript.lines.join('\n')).not.toContain(`ded_${INSTANCE} and`);
	});

	test('PostgreSQL not answering whether the role exists: refused, nothing created', async () => {
		const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{ match: `/usr/sbin/runuser -u postgres -- ${PG}/psql -XAtq`, stdout: '' },
				{ match: `${PSQL_POSTGRES} -c SELECT 1 / count(*) FROM pg_roles`, exit: 2 },
			],
		});
		expect(outcome.failedStep).toBe('host_database');
		expect(outcome.message).toContain('PostgreSQL did not answer whether');
	});

	test("templates an earlier (aborted) instance wrote: the last instance's abort removes them — the registry decides, not the writer", async () => {
		const row = osRowById(UBUNTU_NGINX_LE.os);
		const templates = new Map(
			UNIT_TEMPLATES.map((name) => [
				`/etc/systemd/system/${name}`,
				renderTemplate(name, row, REPO_ROOT),
			]),
		);
		const host = scratchHost(UBUNTU_NGINX_LE, { files: templates });
		const { plan, planFile } = productionPlan(UBUNTU_NGINX_LE);
		expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
		expect(readStateFile(join(host.root, RUN_DIR))?.created.host?.units).toEqual([]);
		const abort = await runHost(host, laterRequest('abort', plan));
		expect(abort.outcome.result).toBe('aborted');
		for (const path of templates.keys())
			expect(() => statSync(join(host.root, path)), path).toThrow();
	});

	/** An older render of a template, and the scratch SOURCE's ledger extended to say a release shipped it (C33). */
	function plantEarlierShipped(host: ScratchHost, name: (typeof UNIT_TEMPLATES)[number]) {
		const older = `# an earlier release's render of ${name}\n[Unit]\nDescription=older ${name}\n[Service]\nExecStart=/bin/false\n`;
		const ledgerPath = join(host.source, SHIPPED_DIGESTS_FILE);
		const ledger = parseShippedDigests(readFileSync(ledgerPath, 'utf8')) as ShippedDigests;
		ledger.templates[name] = [
			createHash('sha256').update(older).digest('hex'),
			...(ledger.templates[name] ?? []),
		];
		writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, '\t')}\n`);
		writeFileSync(join(host.root, `/etc/systemd/system/${name}`), older);
		return older;
	}

	test("an EARLIER RELEASE's template (its digest in the shipped ledger, owner C33): UPGRADED in place, never refused; the hand-edited copy beside it is still refused", async () => {
		const row = osRowById(UBUNTU_NGINX_LE.os);
		// the host already holds every template of an earlier release's render...
		const host = scratchHost(UBUNTU_NGINX_LE, {
			files: new Map(
				UNIT_TEMPLATES.map((name) => [
					`/etc/systemd/system/${name}`,
					renderTemplate(name, row, REPO_ROOT),
				]),
			),
		});
		// ...and dedalo-ts@.service is an OLDER shipped render
		const older = plantEarlierShipped(host, 'dedalo-ts@.service');
		const { plan, planFile } = productionPlan(UBUNTU_NGINX_LE);
		const run = await runHost(host, freshRequest(planFile));
		expect(run.outcome.result).toBe('complete');
		// upgraded: the current render is on disk, said in the step's line, not counted as created
		expect(readFileSync(join(host.root, '/etc/systemd/system/dedalo-ts@.service'), 'utf8')).toBe(
			renderTemplate('dedalo-ts@.service', row, host.source),
		);
		expect(run.transcript.lines.join('\n')).toContain(
			'1 template(s) of an earlier release upgraded to this one (dedalo-ts@.service',
		);
		expect(readStateFile(join(host.root, RUN_DIR))?.created.host?.units).toEqual([]);
		// the abort removes the templates by the registry's refcount (an upgraded one is a shipped one)
		const abort = await runHost(host, laterRequest('abort', plan));
		expect(abort.outcome.result).toBe('aborted');
		expect(() => statSync(join(host.root, '/etc/systemd/system/dedalo-ts@.service'))).toThrow();
		// CONTROL: the same older bytes WITHOUT the ledger line are foreign — refused, kept
		const foreignHost = scratchHost(UBUNTU_NGINX_LE, {
			files: new Map([['/etc/systemd/system/dedalo-ts@.service', older]]),
		});
		const refused = await runHost(
			foreignHost,
			freshRequest(productionPlan(UBUNTU_NGINX_LE).planFile),
		);
		expect(refused.outcome.failedStep).toBe('host_units');
		expect(refused.outcome.message).toContain('other content than any release shipped');
		expect(
			readFileSync(join(foreignHost.root, '/etc/systemd/system/dedalo-ts@.service'), 'utf8'),
		).toBe(older);
	});

	test('the root re-render command (units_refresh, owner C32/C33): renders from the recorded plan — a shipped template upgraded, the current ones kept, the drop-ins and the manifest rewritten, daemon-reload; a foreign template refuses the whole refresh with nothing written', async () => {
		const row = osRowById(UBUNTU_NGINX_LE.os);
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
		const dir = join(host.root, RUN_DIR);
		const fs = hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json'));
		const systemctlCalls: string[][] = [];
		const deps = {
			fs,
			readRecord: (name: string) => {
				const plan = name === INSTANCE ? readPlanFile(dir) : null;
				return plan === null ? null : { plan, state: readStateFile(dir) };
			},
			systemctl: (args: readonly string[]) => void systemctlCalls.push([...args]),
			// the body caps did not move: the refresh runs no root command
			runRoot: (argv: readonly string[]) => {
				throw new Error(`unexpected root command: ${argv.join(' ')}`);
			},
			source: host.source,
		};
		plantRuntime(host);
		// the host drifted: an earlier release's server template, a hand-trimmed server drop-in
		plantEarlierShipped(host, 'dedalo-ts@.service');
		const serverDropin = join(host.root, dropinPath('dedalo-ts@.service', INSTANCE));
		const rendered = readFileSync(serverDropin, 'utf8');
		writeFileSync(serverDropin, rendered.replace(/^ReadWritePaths=.*\n/gm, ''));
		const manifestPath = join(host.root, writableRootsManifestPath(INSTANCE));
		const manifest = readFileSync(manifestPath, 'utf8');
		writeFileSync(manifestPath, '{}');
		const report = refreshInstanceUnits(INSTANCE, deps);
		expect(report.upgraded).toEqual(['/etc/systemd/system/dedalo-ts@.service']);
		expect(report.written).toEqual([]);
		expect(report.kept.length).toBe(UNIT_TEMPLATES.length - 1);
		expect(readFileSync(join(host.root, '/etc/systemd/system/dedalo-ts@.service'), 'utf8')).toBe(
			renderTemplate('dedalo-ts@.service', row, host.source),
		);
		// the instance files are the plan's render again
		expect(readFileSync(serverDropin, 'utf8')).toBe(rendered);
		expect(readFileSync(manifestPath, 'utf8')).toBe(manifest);
		expect(report.dropins).toContain(dropinPath('dedalo-ts@.service', INSTANCE));
		expect(report.dropins).toContain(writableRootsManifestPath(INSTANCE));
		expect(systemctlCalls).toEqual([['daemon-reload']]);
		expect(report.next).toContain(`systemctl restart dedalo-ts@${INSTANCE}.service`);
		// a second refresh changes nothing: everything current
		const again = refreshInstanceUnits(INSTANCE, deps);
		expect(again.upgraded).toEqual([]);
		expect(again.kept.length).toBe(UNIT_TEMPLATES.length);
		// a FOREIGN template refuses the whole refresh: nothing written, no reload
		const foreign = '[Service]\nExecStart=/usr/local/bin/someone-else\n';
		writeFileSync(join(host.root, '/etc/systemd/system/dedalo-backup@.timer'), foreign);
		writeFileSync(manifestPath, '{}');
		systemctlCalls.length = 0;
		expect(() => refreshInstanceUnits(INSTANCE, deps)).toThrow(
			/dedalo-backup@\.timer already exist\(s\) with other content than any release shipped.*nothing re-rendered/,
		);
		expect(readFileSync(join(host.root, '/etc/systemd/system/dedalo-backup@.timer'), 'utf8')).toBe(
			foreign,
		);
		expect(readFileSync(manifestPath, 'utf8')).toBe('{}');
		expect(systemctlCalls).toEqual([]);
		// an unknown instance / a name that is not one: refused before any read
		expect(() => refreshInstanceUnits('no_such', deps)).toThrow(/no production install record/);
		expect(() => refreshInstanceUnits('Bad Name', deps)).toThrow(/is not an instance name/);
		// the installer's own grammar (INSTANCE_PATTERN): a hand-deployed dotted name never had a record
		expect(() => refreshInstanceUnits('master7.dedalo.dev', deps)).toThrow(
			/must start with a lowercase letter and contain only a-z, 0-9 and _/,
		);
		// names the old private regex took and the shared grammar refuses (pins WHICH grammar)
		for (const name of ['a-b', '7abc']) {
			expect(() => refreshInstanceUnits(name, deps)).toThrow(/must start with a lowercase letter/);
		}
	});

	/** A record reader over the scratch root for ANY instance (the refresh's seam, the sibling check's too). */
	function readRecordOver(host: ScratchHost) {
		return (name: string) => {
			const dir = join(host.root, `/var/lib/dedalo-install/${name}`);
			const plan = readPlanFile(dir);
			return plan === null ? null : { plan, state: readStateFile(dir) };
		};
	}

	/** The refresh's seams over a scratch host; `calls` collects every systemctl argv. */
	function refreshDeps(host: ScratchHost, calls: string[][]) {
		plantRuntime(host);
		return {
			fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
			readRecord: readRecordOver(host),
			systemctl: (args: readonly string[]) => void calls.push([...args]),
			runRoot: (argv: readonly string[]) => {
				calls.push(['<root>', ...argv]);
				return { exitCode: 0, output: '' };
			},
			source: host.source,
		};
	}

	/**
	 * A SECOND instance on the host, planted from a completed demo record: its
	 * registry entry (templates: true), its install record (demo's plan and state
	 * with the name swapped) and — LEGACY — its drop-ins as a release before C32
	 * rendered them: the server's WITHOUT ReadWritePaths= / the manifest line, and
	 * no writable-roots manifest. Answers the drop-in paths it planted.
	 */
	function plantLegacySibling(host: ScratchHost, recordDir: string, name: string): string[] {
		const swap = (text: string) => text.replaceAll(INSTANCE, name);
		const dir = join(host.root, `/var/lib/dedalo-install/${name}`);
		mkdirSync(dir, { recursive: true });
		for (const file of [PLAN_FILE, STATE_FILE]) {
			writeFileSync(join(dir, file), swap(readFileSync(join(recordDir, file), 'utf8')));
		}
		const registry = join(host.root, `/var/lib/dedalo-install/instances/${name}.json`);
		mkdirSync(dirname(registry), { recursive: true });
		const entry = {
			instance: name,
			bun_pin: BUN_PIN,
			templates: true,
			selinux_module: false,
			nginx_map_owner: false,
			catch_all: false,
			media: `/srv/dedalo/${name}/dedalo/media`,
			user: `ded_${name}`,
			group: `ded_${name}`,
			install_dir: `/home/ded_${name}`,
			backup_dir: `/home/ded_${name}/backups`,
		};
		writeFileSync(registry, `${JSON.stringify(entry, null, '\t')}\n`);
		const sibling = recordedPlanContext(name, {
			fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
			readRecord: readRecordOver(host),
			source: host.source,
		});
		const planted: string[] = [];
		for (const write of dropinWrites(sibling)) {
			if (write.path.endsWith(WRITABLE_ROOTS_MANIFEST)) continue;
			const real = join(host.root, write.path);
			mkdirSync(dirname(real), { recursive: true });
			writeFileSync(
				real,
				write.content
					.replace(/^ReadWritePaths=.*\n/gm, '')
					.replace(/^Environment="?DEDALO_WRITABLE_ROOTS_MANIFEST=.*\n/gm, ''),
			);
			planted.push(write.path);
		}
		// Its site, as an install writes it (stamped: the refresh re-renders only the
		// installer's own file — body_caps_refresh.ts).
		const site = join(host.root, sitePath(sibling));
		mkdirSync(dirname(site), { recursive: true });
		writeFileSync(site, siteText(sibling, certificatePaths(sibling)));
		return planted;
	}

	test("THE SIBLING LAW (C32/C33 review gap): a shipped template is upgraded only once every OTHER instance runs this release's drop-ins — two instances, one legacy: the refresh and host_units KEEP the earlier template and name the legacy instance with its own command; re-rendering the legacy instance upgrades it; an unreadable sibling record blocks too", async () => {
		const row = osRowById(UBUNTU_NGINX_LE.os);
		const SERVER_TEMPLATE = '/etc/systemd/system/dedalo-ts@.service';
		// ── A. the refresh path: demo installed, `other` a legacy instance, the server
		//       template an earlier shipped render (the state the host is in after a
		//       release that changed the template was installed — or synced — on it).
		const host = scratchHost(UBUNTU_NGINX_LE);
		expect(
			(await runHost(host, freshRequest(productionPlan(UBUNTU_NGINX_LE).planFile))).outcome.result,
		).toBe('complete');
		const recordDir = join(host.root, RUN_DIR);
		const legacyDropins = plantLegacySibling(host, recordDir, 'other');
		expect(legacyDropins.length).toBeGreaterThan(0);
		const older = plantEarlierShipped(host, 'dedalo-ts@.service');
		const calls: string[][] = [];
		const deps = refreshDeps(host, calls);
		const deferred = refreshInstanceUnits(INSTANCE, deps);
		// RED before: `upgraded` was [SERVER_TEMPLATE] — `other` would run read-only at its next restart.
		expect(deferred.upgraded).toEqual([]);
		expect(deferred.deferred).toEqual([SERVER_TEMPLATE]);
		expect(deferred.kept.length).toBe(UNIT_TEMPLATES.length - 1);
		expect(deferred.blockers.map((b) => b.instance)).toEqual(['other']);
		expect(deferred.blockers[0]?.refresh).toContain('--instance other --refresh-units');
		expect(deferred.blockers[0]?.reason).toContain(
			`dedalo-ts@other.service.d/10-dedalo-install.conf`,
		);
		expect(deferred.blockers[0]?.reason).toContain(WRITABLE_ROOTS_MANIFEST);
		expect(readFileSync(join(host.root, SERVER_TEMPLATE), 'utf8')).toBe(older);
		expect(deferred.next).toContain('KEPT (dedalo-ts@.service)');
		expect(deferred.next).toContain('--instance other');
		expect(deferred.next).toContain(`--instance ${INSTANCE}`);
		// demo's own files are still re-rendered, one reload; the sibling's files are never written here
		expect(deferred.dropins).toContain(dropinPath('dedalo-ts@.service', INSTANCE));
		expect(calls).toEqual([['daemon-reload']]);
		for (const path of legacyDropins) {
			expect(readFileSync(join(host.root, path), 'utf8')).not.toContain('ReadWritePaths=');
		}
		expect(existsSync(join(host.root, writableRootsManifestPath('other')))).toBe(false);
		// THE REMEDY is judged on the sibling's TREE. `other` has no tree here: no
		// build stamp to compare (RCD-04: the verb refuses an archive of another
		// release than the instance runs, so the remedy says to make sure it runs
		// this release first, THEN run its command).
		const otherTree = recordedPlanContext('other', {
			fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
			readRecord: readRecordOver(host),
			source: host.source,
		}).paths.tree;
		expect(deferred.blockers[0]?.remedy).toContain('cannot be compared');
		// the remedy names the verb with its recipe (the rule its last words), the field the rule-bearing line
		expect(deferred.blockers[0]?.remedy).toContain(unitsRefreshClause('other'));
		expect(deferred.blockers[0]?.refresh).toBe(unitsRefreshCommand('other'));
		expect(deferred.next).toContain('cannot be compared');
		// Its tree IS this release (the same build stamp as this source tree): the
		// remedy is its command alone.
		const stamp = (sha: string) => `${sha} 2026-11-14T00:00:00+00:00 v7.0.0-beta.9\n`;
		const plantTree = (buildInfo: string) => {
			for (const [relative, content] of [[BUILD_INFO_PATH, buildInfo]]) {
				const real = join(host.root, otherTree, relative as string);
				mkdirSync(dirname(real), { recursive: true });
				writeFileSync(real, content as string);
			}
		};
		mkdirSync(dirname(join(host.source, BUILD_INFO_PATH)), { recursive: true });
		writeFileSync(join(host.source, BUILD_INFO_PATH), stamp('a'.repeat(40)));
		plantTree(stamp('a'.repeat(40)));
		expect(siblingTreeVerdict(deps.fs, otherTree, host.source)).toBe('same_release');
		const sameRelease = refreshInstanceUnits(INSTANCE, deps);
		expect(sameRelease.blockers[0]?.remedy).toBe(
			`re-render it as root: ${unitsRefreshClause('other')}`,
		);
		expect(sameRelease.next).not.toContain('update that instance');
		// Another release's build: update first. A checkout's placeholder (or no
		// stamp) on either side: the trees cannot be compared — said, the command named.
		plantTree(stamp('b'.repeat(40)));
		expect(siblingTreeVerdict(deps.fs, otherTree, host.source)).toBe('other_release');
		expect(refreshInstanceUnits(INSTANCE, deps).blockers[0]?.remedy).toContain(
			"another release's build (an earlier release renders its own drop-ins, never this release's) — update that instance to this release first",
		);
		plantTree('$Format:%H %cI %(describe:match=v[0-9]*,abbrev=40)$\n');
		expect(siblingTreeVerdict(deps.fs, otherTree, host.source)).toBe('unknown');
		expect(refreshInstanceUnits(INSTANCE, deps).blockers[0]?.remedy).toContain(
			'cannot be compared',
		);
		// RCX-244: the service user owns that stamp. A FIFO, a /dev/zero link or an
		// oversize file is "no stamp" — answered at once, never a hang or an OOM.
		const stampFile = join(host.root, otherTree, BUILD_INFO_PATH);
		const plantOdd = (make: () => void) => {
			rmSync(stampFile, { force: true });
			make();
			const started = performance.now();
			expect(siblingTreeVerdict(deps.fs, otherTree, host.source)).toBe('unknown');
			expect(performance.now() - started).toBeLessThan(2000);
		};
		plantOdd(() => Bun.spawnSync(['mkfifo', stampFile]));
		plantOdd(() => symlinkSync('/dev/zero', stampFile));
		plantOdd(() => writeFileSync(stampFile, `${stamp('a'.repeat(40))}${'#'.repeat(8192)}\n`));
		// control: the same stamp as a small regular file is read
		rmSync(stampFile, { force: true });
		plantTree(stamp('a'.repeat(40)));
		expect(siblingTreeVerdict(deps.fs, otherTree, host.source)).toBe('same_release');
		rmSync(join(host.root, otherTree), { recursive: true, force: true });
		expect(siblingTreeVerdict(deps.fs, otherTree, host.source)).toBe('unknown');
		// every refresh above reloaded once and wrote nothing of the sibling's
		expect(calls.every((argv) => argv.join(' ') === 'daemon-reload')).toBe(true);
		for (const path of legacyDropins) {
			expect(readFileSync(join(host.root, path), 'utf8')).not.toContain('ReadWritePaths=');
		}
		// Re-render the LEGACY instance: demo already runs this release's drop-ins, so
		// nothing blocks — the template is upgraded by the LAST instance brought up.
		const upgraded = refreshInstanceUnits('other', deps);
		expect(upgraded.upgraded).toEqual([SERVER_TEMPLATE]);
		expect(upgraded.deferred).toEqual([]);
		expect(upgraded.blockers).toEqual([]);
		expect(readFileSync(join(host.root, SERVER_TEMPLATE), 'utf8')).toBe(
			renderTemplate('dedalo-ts@.service', row, host.source),
		);
		expect(existsSync(join(host.root, writableRootsManifestPath('other')))).toBe(true);
		expect(
			readFileSync(join(host.root, dropinPath('dedalo-ts@.service', 'other')), 'utf8'),
		).toContain('ReadWritePaths=');
		// Everything current now: a demo refresh upgrades nothing and defers nothing.
		const settled = refreshInstanceUnits(INSTANCE, deps);
		expect(settled.upgraded).toEqual([]);
		expect(settled.deferred).toEqual([]);
		expect(settled.kept.length).toBe(UNIT_TEMPLATES.length);
		// A sibling whose record cannot be read blocks too (fail closed), named, no command.
		rmSync(join(host.root, `/var/lib/dedalo-install/other/${PLAN_FILE}`));
		plantEarlierShipped(host, 'dedalo-backup@.timer');
		const unreadable = refreshInstanceUnits(INSTANCE, deps);
		expect(unreadable.deferred).toEqual(['/etc/systemd/system/dedalo-backup@.timer']);
		expect(unreadable.blockers.map((b) => b.instance)).toEqual(['other']);
		expect(unreadable.blockers[0]?.reason).toContain('cannot be read');
		expect(unreadable.blockers[0]?.refresh).toBeUndefined();
		// A sibling whose record file is CORRUPT (truncated by a full disk) or of
		// another schema: the CLI's reader THROWS install.state_conflict on it
		// (host_executor readHostRecord → run_files_core readJson), and so does the
		// gate's readRecordOver. The law says: a blocker, fail closed, this module's
		// own sentence — and the refreshing instance's OWN files are still rendered.
		// RED before: the throw escaped refreshInstanceUnits; demo's drop-ins were
		// never re-rendered (an instance refusing boot stayed unbootable until an
		// unrelated instance's record was repaired).
		const otherPlan = join(host.root, `/var/lib/dedalo-install/other/${PLAN_FILE}`);
		const demoDropin = join(host.root, dropinPath('dedalo-ts@.service', INSTANCE));
		for (const [corrupt, thrown] of [
			['{"schema":', /not readable JSON/],
			[JSON.stringify({ schema: 'dedalo-install-plan/0', answers: {} }), /schema is not/],
		] as const) {
			writeFileSync(otherPlan, corrupt);
			expect(() => readRecordOver(host)('other')).toThrow(thrown);
			rmSync(demoDropin);
			const blocked = refreshInstanceUnits(INSTANCE, deps);
			expect(blocked.blockers.map((b) => b.instance)).toEqual(['other']);
			expect(blocked.blockers[0]?.reason).toContain('cannot be read');
			expect(blocked.blockers[0]?.reason).not.toContain('JSON');
			expect(blocked.blockers[0]?.refresh).toBeUndefined();
			expect(blocked.deferred).toEqual(['/etc/systemd/system/dedalo-backup@.timer']);
			expect(existsSync(demoDropin)).toBe(true);
		}

		// ── B. the host_units STEP: a fresh install beside a legacy instance, the
		//       server template an earlier shipped render — the step completes, keeps
		//       the template, verifies, and says what blocks the upgrade.
		const host2 = scratchHost(UBUNTU_NGINX_LE, {
			files: new Map(
				UNIT_TEMPLATES.map((name) => [
					`/etc/systemd/system/${name}`,
					renderTemplate(name, row, REPO_ROOT),
				]),
			),
		});
		plantLegacySibling(host2, recordDir, 'other');
		const older2 = plantEarlierShipped(host2, 'dedalo-ts@.service');
		const run = await runHost(host2, freshRequest(productionPlan(UBUNTU_NGINX_LE).planFile));
		expect(run.outcome.result).toBe('complete');
		// RED before: the template was upgraded ('upgraded to this one' in the transcript).
		expect(readFileSync(join(host2.root, SERVER_TEMPLATE), 'utf8')).toBe(older2);
		const transcript = run.transcript.lines.join('\n');
		expect(transcript).toContain('KEPT (dedalo-ts@.service)');
		expect(transcript).toContain('--instance other --refresh-units');
		expect(transcript).not.toContain('upgraded to this one');
		expect(readStateFile(join(host2.root, RUN_DIR))?.created.host?.units).toEqual([]);
		// the Review's command list is unchanged (the deferral is the run's, said in its line)
		// and the legacy instance's re-render upgrades the template on this host too
		const calls2: string[][] = [];
		const after = refreshInstanceUnits('other', refreshDeps(host2, calls2));
		expect(after.upgraded).toEqual([SERVER_TEMPLATE]);
		expect(readFileSync(join(host2.root, SERVER_TEMPLATE), 'utf8')).toBe(
			renderTemplate('dedalo-ts@.service', row, host2.source),
		);
	});

	/**
	 * A sibling INSTALLED BY HAND (manual_install.md): what that page writes for
	 * it, the way the page writes it — the installer's render over the page's
	 * `@@NAME@@` placeholders (docs_manual_install_tripwire proves the page prints
	 * exactly that), then the page's `render` substitution. Its registry entry
	 * (templates: true) and NO install record — the page writes none.
	 */
	function plantManualSibling(host: ScratchHost, name: string, siteBuilder = false): string[] {
		const values: Record<string, string> = {
			'@@INSTANCE@@': name,
			'@@USER@@': `ded_${name}`,
			'@@GROUP@@': `ded_${name}`,
			'@@DIR@@': `/home/ded_${name}`,
			'@@BACKUP_DIR@@': `/home/ded_${name}/backups`,
			'@@PIN@@': BUN_PIN,
			'@@PG_BIN@@': osRowById(UBUNTU_NGINX_LE.os).pgBinDir,
		};
		const fill = (text: string) =>
			Object.entries(values).reduce((out, [key, value]) => out.replaceAll(key, value), text);
		const answers = {
			instance: '@@INSTANCE@@',
			install_dir: '@@DIR@@',
			service_user: '@@USER@@',
			service_group: '@@GROUP@@',
			media_path: '/srv/dedalo/@@INSTANCE@@/dedalo/media',
			unix_socket: '/run/dedalo-@@INSTANCE@@/dedalo_ts.sock',
			backup_dir: '@@BACKUP_DIR@@',
			backup_site_builder: siteBuilder,
		} as InstallAnswers;
		const paths = instancePaths(answers, '@@PIN@@', '@@GROUP@@');
		const row = { ...osRowById(UBUNTU_NGINX_LE.os), pgBinDir: '@@PG_BIN@@' };
		const stamp = '# dedalo-install @@INSTANCE@@ manual';
		const planted: string[] = [];
		for (const file of [
			...instanceDropins(paths, row, answers, stamp, DEFAULT_BODY_CAPS),
			...instanceManifests(paths, answers, stamp),
		]) {
			const path = fill(file.path);
			mkdirSync(dirname(join(host.root, path)), { recursive: true });
			writeFileSync(join(host.root, path), fill(file.content));
			planted.push(path);
		}
		const registry = join(host.root, `/var/lib/dedalo-install/instances/${name}.json`);
		mkdirSync(dirname(registry), { recursive: true });
		const entry = {
			instance: name,
			bun_pin: BUN_PIN,
			templates: true,
			selinux_module: false,
			nginx_map_owner: false,
			catch_all: true,
			media: `/srv/dedalo/${name}/dedalo/media`,
			user: `ded_${name}`,
			group: `ded_${name}`,
			install_dir: `/home/ded_${name}`,
			backup_dir: `/home/ded_${name}/backups`,
		};
		writeFileSync(registry, `${JSON.stringify(entry, null, '\t')}\n`);
		return planted;
	}

	test("RCD-34: a sibling INSTALLED BY HAND (no install record) is judged by its bytes against this release's manual_install.md render — current: the template is upgraded; stale: blocked with a remedy that, carried out, makes it ready; no hand stamp: still fail-closed", async () => {
		const SERVER_TEMPLATE = '/etc/systemd/system/dedalo-ts@.service';
		const host = scratchHost(UBUNTU_NGINX_LE);
		expect(
			(await runHost(host, freshRequest(productionPlan(UBUNTU_NGINX_LE).planFile))).outcome.result,
		).toBe('complete');
		const planted = plantManualSibling(host, 'hand');
		const deps = refreshDeps(host, []);
		// ── current hand instance: nothing blocks, the shipped template is upgraded.
		// RED before: blocked forever as "its install record cannot be read".
		plantEarlierShipped(host, 'dedalo-ts@.service');
		const current = refreshInstanceUnits(INSTANCE, deps);
		expect(current.blockers).toEqual([]);
		expect(current.deferred).toEqual([]);
		expect(current.upgraded).toEqual([SERVER_TEMPLATE]);
		// its files are never written by another instance's refresh
		const pageBytes = new Map(planted.map((p) => [p, readFileSync(join(host.root, p), 'utf8')]));
		// ── the site-builder variation the page allows (two lines after the stamp): still ready.
		plantManualSibling(host, 'hand', true);
		const backupDropin = dropinPath('dedalo-backup@.service', 'hand');
		expect(readFileSync(join(host.root, backupDropin), 'utf8')).toContain(
			'Wants=dedalo-backup-site-builder@hand.service',
		);
		plantEarlierShipped(host, 'dedalo-backup@.timer');
		expect(refreshInstanceUnits(INSTANCE, deps).blockers).toEqual([]);
		// ── stale hand instance (an earlier page: no ReadWritePaths=): blocked, named,
		//    a remedy that names the page and the files, no re-render command (it reads a record).
		plantManualSibling(host, 'hand');
		const serverDropin = join(host.root, dropinPath('dedalo-ts@.service', 'hand'));
		writeFileSync(
			serverDropin,
			(pageBytes.get(dropinPath('dedalo-ts@.service', 'hand')) ?? '').replace(
				/^ReadWritePaths=.*\n/gm,
				'',
			),
		);
		const older = plantEarlierShipped(host, 'dedalo-ts@.service');
		const stale = refreshInstanceUnits(INSTANCE, deps);
		expect(stale.deferred).toEqual([SERVER_TEMPLATE]);
		expect(stale.blockers.map((b) => b.instance)).toEqual(['hand']);
		expect(stale.blockers[0]?.reason).not.toContain('cannot be read');
		expect(stale.blockers[0]?.reason).toContain('dedalo-ts@hand.service.d/10-dedalo-install.conf');
		expect(stale.blockers[0]?.reason).not.toContain('dedalo-backup@hand');
		expect(stale.blockers[0]?.remedy).toContain('manual_install.md');
		expect(stale.blockers[0]?.remedy).toContain('daemon-reload');
		expect(stale.blockers[0]?.refresh).toBeUndefined();
		expect(stale.next).toContain('manual_install.md');
		expect(readFileSync(join(host.root, SERVER_TEMPLATE), 'utf8')).toBe(older);
		// a drifted manifest alone is stale too
		plantManualSibling(host, 'hand');
		writeFileSync(join(host.root, writableRootsManifestPath('hand')), '{}\n');
		expect(refreshInstanceUnits(INSTANCE, deps).blockers[0]?.reason).toContain(
			WRITABLE_ROOTS_MANIFEST,
		);
		// ── the remedy carried out (the page's bytes rewritten): ready, the template upgraded.
		plantManualSibling(host, 'hand');
		const after = refreshInstanceUnits(INSTANCE, deps);
		expect(after.blockers).toEqual([]);
		expect(after.upgraded).toEqual([SERVER_TEMPLATE]);
		// ── a registry entry without a bun pin is still READY: a hand sibling's runtime is
		// read from its own drop-in's ExecStart, never from the registry (RCY-119).
		const registry = join(host.root, '/var/lib/dedalo-install/instances/hand.json');
		const entry = JSON.parse(readFileSync(registry, 'utf8'));
		writeFileSync(registry, JSON.stringify({ ...entry, bun_pin: null }));
		plantEarlierShipped(host, 'dedalo-ts@.service');
		const noPin = refreshInstanceUnits(INSTANCE, deps);
		expect(noPin.blockers).toEqual([]);
		expect(noPin.upgraded).toEqual([SERVER_TEMPLATE]);
		writeFileSync(registry, JSON.stringify(entry));
		// ── CONTROL: no hand stamp and no record — still fail closed, as before (the
		// template an earlier release's again: the law judges only an upgrade).
		plantEarlierShipped(host, 'dedalo-ts@.service');
		writeFileSync(
			serverDropin,
			(pageBytes.get(dropinPath('dedalo-ts@.service', 'hand')) ?? '').replace(
				'# dedalo-install hand manual',
				'# dedalo-install hand 0123456789abcdef',
			),
		);
		const control = refreshInstanceUnits(INSTANCE, deps);
		expect(control.blockers.map((b) => b.instance)).toEqual(['hand']);
		expect(control.blockers[0]?.reason).toContain('cannot be read');
		expect(control.blockers[0]?.reason).not.toContain('re-render');
	});
});

describe('Done says what the route did (review)', () => {
	const outcome = (result: 'complete' | 'aborted') => ({
		exitCode: 0,
		result,
		message: null,
		failedStep: null,
		hint: [],
	});
	const summary = (
		route: RunEnding['route'],
		result: 'complete' | 'aborted',
		keptLive = false,
		undone: readonly string[] = [],
	) =>
		doneSummary({
			kind: 'run',
			outcome: outcome(result),
			mode: result === 'aborted' ? 'abort' : 'fresh',
			rootVerified: false,
			ending: { route, instance: INSTANCE, keptLive, undone },
		});

	test('production: the instance unit is already running — never the single-instance unit hint', () => {
		const text = summary('production', 'complete');
		expect(text).toContain(`dedalo-ts@${INSTANCE} is running under systemd`);
		expect(text).not.toContain('systemctl enable --now dedalo-ts');
	});

	// VM check of RC1, D7: `--release` leaves the live stack inside the installer's cache.
	test('docker and trial: the Done sentence names the live folder, and warns about the cache only when it is in it', () => {
		const done = (folder: string) =>
			DONE_TEXT.next({ route: 'docker', instance: '', keptLive: false, folder });
		const cached = done(`/home/ana/.cache/dedalo-install/release/${'a'.repeat(64)}/tree`);
		expect(cached).toContain(
			`from /home/ana/.cache/dedalo-install/release/${'a'.repeat(64)}/tree:`,
		);
		expect(cached).toContain('That folder IS this installation');
		expect(cached).toContain('never clean /home/ana/.cache/dedalo-install,');
		const checkout = done('/srv/dedalo/master_dedalo');
		expect(checkout).toContain('from /srv/dedalo/master_dedalo:');
		expect(checkout).toContain('Keep it.');
		expect(checkout).not.toContain('cache');
	});

	test('docker and trial: the stack is up; the engine-only run keeps its supervisor sentence', () => {
		for (const route of ['docker', 'trial'] as const) {
			expect(summary(route, 'complete')).toContain('The stack is up under Docker');
			expect(summary(route, 'complete')).not.toContain('systemctl enable --now dedalo-ts');
			// The compose command the operator copies carries the stack's THREE files
			// (without them compose resolves its built-in defaults, not this install's).
			const stack = stackFileOf({ route } as InstallAnswers);
			expect(summary(route, 'complete')).toContain(
				`docker compose -f ${stack} -f compose.override.yaml --env-file .dedalo.env ps`,
			);
		}
		// The developer route: its own launchers, never the manual host's unit as the path.
		expect(summary('engine', 'complete')).toContain('bun run start:supervised');
		expect(summary('engine', 'complete')).toContain('docs/install/dev_quickstart.md');
		expect(summary('engine', 'complete')).not.toContain('systemctl enable --now dedalo-ts');
	});

	test('a host abort says what it ACTUALLY undid (C3-50), in the route’s words (C3-52) — or that the live instance was kept', () => {
		const undone = ['host_database', 'host_identity'];
		expect(summary('production', 'aborted', false, undone)).toContain('2 steps undone');
		expect(summary('production', 'aborted', false, undone)).toContain('installed packages');
		expect(summary('production', 'aborted', false, undone)).not.toContain(
			'the database itself is kept',
		);
		expect(summary('docker', 'aborted', false, ['stack_database'])).toContain('1 step undone');
		expect(summary('docker', 'aborted', false, ['stack_database'])).toContain('images are kept');
		// Nothing undone: never the "removed: its site, units, user…" sentence.
		const nothing = summary('production', 'aborted');
		expect(nothing).toContain('nothing was undone');
		expect(nothing).not.toMatch(/removed: its site|steps? undone/);
		// A live instance: kept, in the route's words — never the production account on docker.
		expect(summary('production', 'aborted', true, ['host_units'])).toContain(
			'its user, database and code are kept',
		);
		expect(summary('trial', 'aborted', true, ['stack_up'])).toContain(
			'its containers and volumes (the database) are kept',
		);
		expect(summary('trial', 'aborted', true, ['stack_up'])).not.toContain('its user');
		expect(summary('production', 'aborted', true)).toContain('nothing was undone');
	});

	test('an --engine-only run (the by-hand host procedure) ends with the systemd pointer only (C3-54)', () => {
		const text = summary('engine_only', 'complete');
		expect(text).toContain('manual_install.md#manual-host_units');
		expect(text).not.toContain('bun run dev');
		expect(summary('engine', 'complete')).toContain('bun run dev');
	});
});

// ── campaign 3 (2026-10-13): abort / resume / undo semantics and the engine child ──

const ENGINE_BUN = `/opt/dedalo/bun/${BUN_PIN}/bun`;
const ENGINE_STATUS = `/usr/sbin/runuser -u ded_${INSTANCE} -g ded_${INSTANCE} -- /usr/bin/env HOME=/home/ded_${INSTANCE} ${ENGINE_BUN} run /home/ded_${INSTANCE}/dedalo/scripts/install.ts --status --json`;
const ENGINE_DYING = `${asServiceHomeDying()} ${ENGINE_BUN} run /home/ded_${INSTANCE}/dedalo/scripts/install.ts`;
const ENABLE_UNIT = `/usr/bin/systemctl enable dedalo-ts@${INSTANCE}.service`;

/** The executor seams of a scratch host (what runHost passes), for the exported entry points. */
function hostOptions(host: ScratchHost): HostExecutorOptions {
	const marker = join(host.root, SCRATCH_DIR);
	return {
		runner: scratchRunner(marker),
		fs: hostFs(host.root, join(marker, 'owners.json')),
		source: host.source,
		skipPrivilegeCheck: true,
		sleep: async () => {},
	};
}

describe('an instance is LIVE once it could have served — before that, --abort removes it whole (C3-11)', () => {
	test('a failure after the engine sealed but before the first start: the hint offers the full undo; the abort takes the engine install apart too (attested unserved) and leaves no user, database or record', async () => {
		const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [{ match: ENABLE_UNIT, exit: 1, stderr: 'Failed to enable unit' }],
		});
		expect(outcome.failedStep).toBe('host_units');
		// The hint is true to what --abort will do: the full undo, the database named.
		expect(outcome.hint.join('\n')).toContain(`--abort --confirm-database ${DB}`);
		expect(outcome.hint.join('\n')).toContain('deletes the database this install created');
		const aborted = await runHost(host, laterRequest('abort', plan, DB));
		expect(aborted.outcome.message).toBeNull();
		expect(aborted.outcome.result).toBe('aborted');
		expect(aborted.outcome.keptLive).toBe(false);
		expect(aborted.outcome.undone).toContain('host_engine');
		expect(aborted.outcome.undone).toContain('host_identity');
		const log = loggedCommands(host.root);
		// The engine child's own --abort, its events as JSON lines (no sentence of its own leaks).
		expect(log).toContain(
			`${ENGINE_DYING} --abort --confirm-database ${DB} --request-stdin --events-jsonl`,
		);
		expect(log).toContain(`/usr/sbin/userdel ded_${INSTANCE}`);
		expect(readPlanFile(join(host.root, RUN_DIR))).toBeNull();
		expect(existsSync(join(host.root, `/var/lib/dedalo-install/instances/${INSTANCE}.json`))).toBe(
			false,
		);
	});

	test("the engine child's abort request attests UNSERVED only while the instance never started", () => {
		expect(abortRequest({ db_database: DB }, false)).toEqual({
			schema: 'dedalo.install.request/1',
			answers: { db_database: DB },
			unserved: true,
		});
		expect(abortRequest({ db_database: DB }, true)).not.toHaveProperty('unserved');
	});

	test('a failure AFTER the first start: the hint says the abort only partly undoes and keeps the instance', async () => {
		const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{
					match: '/usr/sbin/nginx -t',
					whenPath: RULE_COPY,
					exit: 1,
					stderr: `nginx: [emerg] duplicate upstream "dedalo_${INSTANCE}"`,
				},
			],
		});
		expect(outcome.failedStep).toBe('host_web_site');
		const hint = outcome.hint.join('\n');
		expect(hint).toContain('Or partly undo it');
		expect(hint).toContain('the instance has served: its user, database and code are kept');
		expect(hint).not.toContain('--confirm-database');
	});
});

/**
 * SERVED IS MEASURED (campaign 3c D1): the VM run's SIGINT landed 7 ms into
 * host_first_boot — the start issued, the unit never ran (no journal, no
 * ActiveEnterTimestamp) — and the hint and --abort kept user, database and
 * code as "served". The start fails here the same way: issued, never taken.
 */
describe('served = the unit ran or the engine answered, never "the start was issued" (campaign 3c D1)', () => {
	const START = `/usr/bin/systemctl start dedalo-ts@${INSTANCE}.service`;
	const SHOW = `/usr/bin/systemctl show -p ExecMainStartTimestampMonotonic -p ActiveEnterTimestampMonotonic dedalo-ts@${INSTANCE}.service`;
	const SOCKET_HEALTH = '/usr/bin/curl -s -o /dev/null -w %{http_code} --max-time 10 --unix-socket';
	const startTaken = (ran: boolean): RecordedResponse[] => [
		{ match: START, exit: 1, stderr: `Job for dedalo-ts@${INSTANCE}.service canceled.` },
		{ match: SOCKET_HEALTH, exit: 7, stdout: '000' },
		{ match: SHOW, stdout: ran ? UNIT_RAN : UNIT_NEVER_RAN },
	];

	test('the start issued, the unit never ran: the hint offers the full undo, and --abort removes the instance whole', async () => {
		const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: startTaken(false),
		});
		expect(outcome.failedStep).toBe('host_first_boot');
		expect(outcome.hint.join('\n')).toContain(`--abort --confirm-database ${DB}`);
		expect(outcome.hint.join('\n')).not.toContain('has served');
		const aborted = await runHost(host, laterRequest('abort', plan, DB));
		expect(aborted.outcome.message).toBeNull();
		expect(aborted.outcome.keptLive).toBe(false);
		expect(aborted.outcome.undone).toContain('host_engine');
		expect(aborted.outcome.undone).toContain('host_identity');
		expect(aborted.transcript.lines.join('\n')).not.toContain('has served');
		expect(loggedCommands(host.root)).toContain(`/usr/sbin/userdel ded_${INSTANCE}`);
		expect(readPlanFile(join(host.root, RUN_DIR))).toBeNull();
	});

	test('CONTROL — the start "failed" but systemd ran the unit: served, measured; the abort keeps the instance', async () => {
		const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: startTaken(true),
		});
		expect(outcome.failedStep).toBe('host_first_boot');
		expect(outcome.hint.join('\n')).toContain(
			'the instance has served: its user, database and code are kept',
		);
		const aborted = await runHost(host, laterRequest('abort', plan, DB));
		expect(aborted.outcome.keptLive).toBe(true);
		expect(aborted.outcome.undone).not.toContain('host_engine');
		expect(loggedCommands(host.root)).not.toContain(`/usr/sbin/userdel ded_${INSTANCE}`);
		// Measured once, recorded: the record says served from now on.
		expect(readStateFile(join(host.root, RUN_DIR))?.created.host?.served).toBe(true);
	});

	test("systemd's start stamps: zero = never ran, non-zero = ran, unreadable = unknown (kept as served)", () => {
		expect(unitEverRan(UNIT_NEVER_RAN)).toBe(false);
		expect(unitEverRan(UNIT_RAN)).toBe(true);
		expect(
			unitEverRan('ExecMainStartTimestampMonotonic=0\nActiveEnterTimestampMonotonic=77\n'),
		).toBe(true);
		expect(unitEverRan('')).toBeNull();
	});
});

describe('the Review refuses Apache beside a running nginx BEFORE `yes` (campaign 3c D2)', () => {
	test('hostPlanRefusals — what the Review asks before it offers install — names the clash; nginx chosen: nothing', async () => {
		const listening = ['80', '443']
			.map((port) => `LISTEN 0 511 0.0.0.0:${port} 0.0.0.0:* users:(("nginx",pid=812,fd=6))\n`)
			.join('');
		const running = {
			files: NGINX_PRESENT,
			responses: [
				{ match: '/usr/sbin/nginx -v', stderr: 'nginx version: nginx/1.26.3\n' },
				{ match: '/usr/sbin/nginx -T', stdout: '' },
				{ match: '/usr/bin/ss -ltnpH', stdout: listening },
			],
		};
		const apache = await hostPlanRefusals(
			productionPlan(DEBIAN_APACHE_LE).planFile,
			hostOptions(scratchHost(DEBIAN_APACHE_LE, running)),
		);
		const errors = apache.errors.join('\n');
		expect(errors).toContain('port 80 is held by nginx — this install configures apache');
		expect(errors).toContain(
			'nginx is installed on this host and this run would install apache beside it',
		);
		const debianNginx = HOST_VARIANTS.find(
			(v) => v.os === DEBIAN_APACHE_LE.os && v.web === 'nginx' && v.tls === DEBIAN_APACHE_LE.tls,
		) as HostVariant;
		const nginx = await hostPlanRefusals(
			productionPlan(debianNginx).planFile,
			hostOptions(scratchHost(debianNginx, running)),
		);
		expect(nginx.errors.join('\n')).not.toContain('is held by');
		expect(nginx.errors.join('\n')).not.toContain('beside it');
	});
});

describe('a local ontology source the service user cannot read is refused before `yes` (campaign C4 RHEL10 F1)', () => {
	// The plan reads the catalog for real (as root would); the System check judges the
	// SCRATCH host's copy of the same absolute path — planted, its home moded per case.
	const release = join(REPO_ROOT, 'install/import/ontology/7.0');
	const realHome = join(scratchBase, 'onto_src', 'home', 'op');
	const source = join(realHome, '7.0');
	mkdirSync(source, { recursive: true });
	const manifest = readFileSync(join(release, 'ontology.json'), 'utf8');
	writeFileSync(join(source, 'ontology.json'), manifest);
	const files = new Map([
		[`${source}/ontology.json`, manifest],
		[`${source}/oh.copy.gz`, ''],
	]);
	const refusals = async (homeMode: number) =>
		(
			await hostPlanRefusals(
				productionPlan(
					UBUNTU_NGINX_LE,
					{ ontology_source: source },
					(
						await resolveOntologyCatalog({ kind: 'local', path: source }, { allowedServers: [] })
					).catalog,
				).planFile,
				hostOptions(scratchHost(UBUNTU_NGINX_LE, { files, modes: [[realHome, homeMode]] })),
			)
		).errors.join('\n');

	test('behind a 0700 home (root-owned here): the System check names the directory and the service user', async () => {
		expect(await refusals(0o700)).toContain(
			`--ontology-source ${source}: ${realHome} (root:root, mode 700) is not traversable by ded_${INSTANCE}`,
		);
	});

	test('positive control: the same tree with a traversable home is not refused', async () => {
		expect(await refusals(0o711)).not.toContain('--ontology-source');
	});
});

describe('the service user is never removed while it still owns something (C3-9)', () => {
	test('the empty web tree is pruned AS THE USER before userdel; a file of the user left behind KEEPS the user (no tree owned by a bare uid)', async () => {
		const pruned = (log: readonly string[]) =>
			log.findIndex(
				(line) =>
					line.startsWith(`${asService()} /usr/bin/find /srv/dedalo/${INSTANCE}`) &&
					line.endsWith('-type d -empty -delete'),
			);
		// Clean: pruned, then removed.
		const clean = await freshOn(UBUNTU_NGINX_LE, { responses: engineFails() });
		await runHost(clean.host, laterRequest('abort', clean.plan, DB));
		const cleanLog = loggedCommands(clean.host.root);
		const userdel = cleanLog.indexOf(`/usr/sbin/userdel ded_${INSTANCE}`);
		expect(pruned(cleanLog)).toBeGreaterThan(-1);
		expect(userdel).toBeGreaterThan(pruned(cleanLog));
		// A file of the user remains: the user is KEPT, and the sentence names the file.
		const left = `/home/ded_${INSTANCE}/media/image/original/x.jpg`;
		const kept = await freshOn(UBUNTU_NGINX_LE, { responses: engineFails() });
		// The file the engine child left in its media tree (the tree is not empty: it stays).
		mkdirSync(dirname(join(kept.host.root, left)), { recursive: true });
		writeFileSync(join(kept.host.root, left), 'a heritage image\n');
		replaceResponses(kept.host, UBUNTU_NGINX_LE, [
			...engineFails(),
			{
				match: `/usr/bin/find /home/ded_${INSTANCE} /home/ded_${INSTANCE}/media`,
				stdout: `${left}\n`,
			},
		]);
		const aborted = await runHost(kept.host, laterRequest('abort', kept.plan, DB));
		expect(aborted.outcome.result).toBe('aborted');
		expect(
			loggedCommands(kept.host.root).some((line) => line.startsWith('/usr/sbin/userdel')),
		).toBe(false);
		expect(aborted.transcript.lines.join('\n')).toContain(
			`user ded_${INSTANCE} KEPT: it still owns ${left}`,
		);
		// The media is never the install's to delete, inside the folder too: every other entry
		// goes, the media tree is only pruned of its empty directories.
		const undone = loggedCommands(kept.host.root);
		const removed = undone.filter((line) => /\/usr\/bin\/rm -rf .*\/home\//.test(line));
		expect(removed.some((line) => line.includes(`/home/ded_${INSTANCE}/private`))).toBe(true);
		expect(
			removed.filter((line) =>
				line
					.split(' ')
					.some(
						(word) =>
							word === `/home/ded_${INSTANCE}` || word.startsWith(`/home/ded_${INSTANCE}/media`),
					),
			),
		).toEqual([]);
		expect(undone).toContain(
			`${asService()} /usr/bin/find /home/ded_${INSTANCE}/media -mindepth 1 -depth -type d -empty -delete`,
		);
		expect(statSync(join(kept.host.root, left)).size).toBeGreaterThan(0);
	});

	test('media deeper in the install folder: the folder that holds it is never removed; media on its own volume is pruned too', async () => {
		const home = `/home/ded_${INSTANCE}`;
		const deep = await freshOn(
			UBUNTU_NGINX_LE,
			{ responses: engineFails() },
			{ media_path: `${home}/data/media` },
		);
		const left = join(deep.host.root, home, 'data/media/original.jpg');
		mkdirSync(dirname(left), { recursive: true });
		writeFileSync(left, 'a heritage image\n');
		await runHost(deep.host, laterRequest('abort', deep.plan, DB));
		const removals = loggedCommands(deep.host.root).filter((line) => line.includes('/bin/rm -rf'));
		expect(removals.some((line) => line.includes(`${home}/private`))).toBe(true);
		const words = removals.flatMap((line) => line.split(' '));
		expect(words.filter((word) => `${home}/data/media/`.startsWith(`${word}/`))).toEqual([]);
		expect(statSync(left).size).toBeGreaterThan(0);

		const volume = await freshOn(
			UBUNTU_NGINX_LE,
			{ responses: engineFails() },
			{ media_path: '/mnt/volume/media' },
		);
		await runHost(volume.host, laterRequest('abort', volume.plan, DB));
		const log = loggedCommands(volume.host.root);
		const prune = log.indexOf(
			`${asService()} /usr/bin/find /mnt/volume/media -mindepth 1 -depth -type d -empty -delete`,
		);
		expect(prune).toBeGreaterThan(-1);
		expect(log.indexOf(`/usr/sbin/userdel ded_${INSTANCE}`)).toBeGreaterThan(prune);
	});
});

describe('no run shows a salt (RCY-184; was the C3-18 one-time display)', () => {
	test('a fresh run, a resume of the complete install and one that ADOPTS an orphaned engine print none; the record keeps no salt flag', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { plan, planFile } = productionPlan(UBUNTU_NGINX_LE);
		const first = await runHost(host, freshRequest(planFile));
		expect(first.outcome.result).toBe('complete');
		const second = await runHost(host, laterRequest('resume', plan));
		expect(second.outcome.result).toBe('already_complete');
		// The parent died while its child went on and sealed (C3-29's orphan): host_engine running.
		const runDir = join(host.root, RUN_DIR);
		const state = readStateFile(runDir) as NonNullable<ReturnType<typeof readStateFile>>;
		(state.steps.host_engine as { status: string }).status = 'running';
		state.outcome = 'in_progress';
		writeStateFile(state, runDir);
		const resumed = await runHost(host, laterRequest('resume', plan));
		expect(resumed.outcome.result).toBe('complete');
		expect(resumed.transcript.lines.join('\n')).toContain('verified (completed in an earlier run)');
		for (const run of [first, second, resumed]) {
			const printed = [...run.transcript.lines, ...run.transcript.told].join('\n');
			expect(printed).not.toContain('scratch-salt-value');
			expect(printed).not.toContain('DEDALO_SALT_STRING');
		}
		expect(JSON.stringify(readStateFile(runDir))).not.toMatch(/salt/i);
	});
});

describe('a --resume asks only the secrets a remaining step still needs (C3-51)', () => {
	test('an engine child that already set the root password needs it no more; one without a record needs it', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { plan, planFile } = productionPlan(UBUNTU_NGINX_LE);
		await runHost(host, freshRequest(planFile));
		const runDir = join(host.root, RUN_DIR);
		const state = readStateFile(runDir) as NonNullable<ReturnType<typeof readStateFile>>;
		(state.steps.host_engine as { status: string }).status = 'running';
		writeStateFile(state, runDir);
		const options = hostOptions(host);
		// The child's record is complete (the scratch status after its run): nothing to ask.
		expect(await hostResumeSecrets(plan.answers, options)).toEqual([]);
		// A child with no record: every secret the engine step takes (the root password always).
		replaceResponses(host, UBUNTU_NGINX_LE, [
			{ match: ENGINE_STATUS, stdout: '{"exists":false,"outcome":null,"failed_step":null}\n' },
		]);
		expect(await hostResumeSecrets(plan.answers, options)).toContain('root_password');
		// A child that still needs it says so.
		replaceResponses(host, UBUNTU_NGINX_LE, [
			{
				match: ENGINE_STATUS,
				stdout:
					'{"exists":true,"outcome":"in_progress","failed_step":null,"needs":["root_password"]}\n',
			},
		]);
		expect(await hostResumeSecrets(plan.answers, options)).toEqual(['root_password']);
	});
});

describe('the engine child dies with the installer; a resume never races one still working (C3-29)', () => {
	test('a child of an earlier run that still holds its install lock: the resume refuses, naming its pid — and starts no second child', async () => {
		const { host, plan } = await freshOn(UBUNTU_NGINX_LE, { responses: engineFails() });
		replaceResponses(host, UBUNTU_NGINX_LE, [
			{
				match: ENGINE_STATUS,
				stdout:
					'{"exists":true,"outcome":"in_progress","failed_step":null,"needs":[],"running":{"pid":4242,"started_at":"2026-10-13T10:00:00Z"}}\n',
			},
		]);
		const before = loggedCommands(host.root).length;
		const resumed = await runHost(host, laterRequest('resume', plan));
		expect(resumed.outcome.result).toBe('failed');
		expect(resumed.outcome.message).toContain('still running (pid 4242');
		expect(
			loggedCommands(host.root)
				.slice(before)
				.filter((line) => line.startsWith(`${ENGINE_DYING} --request-stdin`)),
		).toEqual([]);
	});
});

describe("the engine child's own refusal reaches the host's ✖ block (campaign 3e F4, production)", () => {
	test('run and abort quote the child’s outcome sentence (never "see above" over nothing); a crash quotes its stderr', async () => {
		const said = `a seed restore into '${DB}' is still running (backend pid 124)`;
		const outcome = `{"event":"outcome","exitCode":1,"result":"refused","message":"${said}","failedStep":null,"hint":[]}\n`;
		const {
			host,
			plan,
			outcome: crashed,
		} = await freshOn(UBUNTU_NGINX_LE, {
			responses: engineFails(),
		});
		// engineFails: exit 9 with only a stderr line — the reason, quoted.
		expect(crashed.message).toContain(
			'the engine steps failed: the seed restore failed — their record is in',
		);
		replaceResponses(host, UBUNTU_NGINX_LE, [
			{ match: `${ENGINE_DYING} --request-stdin`, exit: 1, stdout: outcome },
			{ match: `${ENGINE_DYING} --abort`, exit: 1, stdout: outcome },
			{
				match: ENGINE_STATUS,
				stdout:
					'{"exists":true,"outcome":"in_progress","failed_step":"install_db_from_default_file","needs":[]}\n',
			},
		]);
		const resumed = await runHost(host, laterRequest('resume', plan));
		expect(resumed.outcome.message).toContain(`the engine steps failed: ${said} — their record`);
		const aborted = await runHost(host, laterRequest('abort', plan, DB));
		expect(aborted.outcome.result).not.toBe('aborted');
		expect(aborted.outcome.message).toContain(
			`the engine child refused its --abort: ${said} — nothing before it was undone (exit 1)`,
		);
		for (const message of [resumed, aborted].map((r) => r.outcome.message ?? ''))
			expect(message).not.toContain('see above');
	});
});

describe('RDA-320: "the full error is on stderr" is true of the HOST run too', () => {
	test("a failed engine child's stderr reaches this process's, without the progress chatter", async () => {
		const sentence = 'the run stopped on an unexpected error — the full error is on stderr';
		const logged: string[] = [];
		const restore = setLogSink(() => (record: LogRecord) => {
			if (record.kind === 'event' && record.severity === 'error')
				logged.push(record.line, String(record.error));
		});
		try {
			const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
				responses: [
					{
						match: `${ENGINE_DYING} --request-stdin`,
						exit: 1,
						stdout: `{"event":"outcome","exitCode":1,"result":"failed","message":"${sentence}","failedStep":"register_tools","hint":[]}\n`,
						stderr:
							'[install] run.failed PostgresError: planted relation missing\nSession terminated, killing shell... ...killed.\n',
					},
					...engineFails(),
				],
			});
			expect(outcome.message).toContain(sentence);
		} finally {
			restore();
		}
		expect(logged.join('\n')).toContain('planted relation missing');
		expect(logged.join('\n')).not.toContain('Session terminated');
	});
});

describe('a signal-killed engine child is named killed; runuser chatter is never the reason (campaign 3f F1, production)', () => {
	test('exit 137 with runuser\'s "Session terminated" stderr: killed by SIGKILL', async () => {
		const bun = `/opt/dedalo/bun/${BUN_PIN}/bun`;
		const dying = `${asServiceHomeDying()} ${bun} run /home/ded_${INSTANCE}/dedalo/scripts/install.ts`;
		const { outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [
				{
					match: `${dying} --request-stdin`,
					exit: 137,
					stderr: 'Session terminated, killing shell... ...killed.\n',
				},
				...engineFails(),
			],
		});
		expect(outcome.message).toContain(
			'the engine steps failed: the engine child was killed by SIGKILL — out of memory, or a kill — their record is in',
		);
		expect(outcome.message).not.toContain('Session terminated');
	});
});

describe("the engine child's last words while it stops are INSIDE the ✖ block (campaign 3f F2, production)", () => {
	test('a line the child prints AFTER the signal: waited for, kept, printed after the ✖ header — once', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		const ended = "  ended the seed restore's database session (backend pid 42800)";
		const child = `${ENGINE_DYING} --request-stdin`;
		// Ctrl-C reaches the process group: the child gets it and SPEAKS LATER (its own stop), then exits 130.
		const wrapRunner = (inner: CommandRunner): CommandRunner => ({
			run: async (request) => {
				if (!request.argv.join(' ').startsWith(child)) return inner.run(request);
				process.emit('SIGINT');
				await new Promise((done) => setTimeout(done, 0));
				request.onStdoutLine?.(JSON.stringify({ event: 'log', line: ended }));
				return { exitCode: 130, stdout: '', stderr: '', timedOut: false };
			},
		});
		const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
			throw new Error(`exit ${code}`);
		}) as never);
		const transcript = { lines: [] as string[], told: [] as string[] };
		try {
			await runHost(host, freshRequest(planFile), { wrapRunner, transcript });
		} catch {
			// the mocked exit
		} finally {
			exit.mockRestore();
		}
		const lines = transcript.lines;
		const block = lines.findIndex((line) => line.includes('✖ install interrupted (SIGINT)'));
		expect(block).toBeGreaterThan(-1);
		const at = lines.findIndex((line) => line.includes(ended.trim()));
		expect(at).toBeGreaterThan(block);
		expect(lines.filter((line) => line.includes(ended.trim())).length).toBe(1);
		expect(at).toBeLessThan(lines.findIndex((line) => line.startsWith('  Progress saved:')));
	});
});

describe('the run record says an install was confirmed to execute (C3-63)', () => {
	test('--execute or the Review’s yes → execute: true; a headless run without --execute → false', async () => {
		expect(runConfirmed(false, true)).toBe(true);
		expect(runConfirmed(true, false)).toBe(true);
		expect(runConfirmed(false, false)).toBe(false);
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		await runHost(host, { ...freshRequest(planFile), execute: runConfirmed(false, true) });
		expect(readStateFile(join(host.root, RUN_DIR))?.runs[0]?.execute).toBe(true);
	});
});

describe('--plan --route production runs the System check’s read-only measurements (C3-25)', () => {
	test('an unsupported OS: errors name it; a supported host: none', async () => {
		const refused = scratchHost(UBUNTU_NGINX_LE, { osRelease: UNSUPPORTED_OS_RELEASE });
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		const bad = await hostPlanRefusals(planFile, hostOptions(refused));
		expect(bad.errors.join('; ')).toContain('Ubuntu 24.04.3 LTS is not supported');
		const good = await hostPlanRefusals(planFile, hostOptions(scratchHost(UBUNTU_NGINX_LE)));
		expect(good.errors).toEqual([]);
		// Nothing written: --plan measures, never records.
		expect(existsSync(join(refused.root, RUN_DIR))).toBe(false);
	});

	test('measured as a normal user: the root refusal becomes a warning, the rest stays', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE, {
			responses: [{ match: '/usr/bin/id -u', stdout: '1000\n' }],
		});
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		const verdict = await hostPlanRefusals(planFile, hostOptions(host));
		expect(verdict.errors).toEqual([]);
		expect(verdict.warnings.join('\n')).toContain('run --plan with sudo');
	});
});

describe('THE CLI: `--plan --route production` reports the host refusals and exits 1 (C3-25)', () => {
	test('scripts/install.ts --plan on an unsupported OS (the scratch seam): errors name it, exit 1; a supported host: exit 0', () => {
		const plan = (osRelease?: string) => {
			const host = scratchHost(UBUNTU_NGINX_LE, osRelease === undefined ? {} : { osRelease });
			const dir = mkdtempSync(join(scratchBase, 'plan_cli_'));
			const answers = join(dir, 'answers.json');
			writeFileSync(
				answers,
				JSON.stringify({ schema: ANSWERS_FILE_SCHEMA, answers: productionRaw(UBUNTU_NGINX_LE) }),
			);
			const proc = Bun.spawnSync(
				[
					process.execPath,
					'run',
					join(REPO_ROOT, 'scripts/install.ts'),
					'--plan',
					'--answers',
					answers,
				],
				{
					cwd: REPO_ROOT,
					env: {
						...Bun.env,
						DEDALO_INSTALL_PRIVATE_DIR: mkdtempSync(join(dir, 'private_')),
						DEDALO_INSTALL_HOST_ROOT: host.root,
					} as Record<string, string>,
					stdout: 'pipe',
					stderr: 'pipe',
				},
			);
			const line = proc.stdout.toString().trim().split('\n').at(-1) ?? '{}';
			return { exitCode: proc.exitCode, errors: (JSON.parse(line) as { errors: string[] }).errors };
		};
		const refused = plan(UNSUPPORTED_OS_RELEASE);
		expect(refused.errors.join('; ')).toContain('Ubuntu 24.04.3 LTS is not supported');
		expect(refused.exitCode).toBe(1);
		const supported = plan();
		expect(supported.errors).toEqual([]);
		expect(supported.exitCode).toBe(0);
	}, 120_000);
});

describe('the engine checks the backup directory the units write to (C3-55)', () => {
	test("the engine child runs with DEDALO_BACKUP_DIR = <backup dir>/db — the units' --dir — never a second one under private/", async () => {
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
		const ctx = frozenContext(host);
		const child = loggedRequests(host.root).find((entry) => entry.argv.includes('--request-stdin'));
		expect(child?.env.DEDALO_BACKUP_DIR).toBe(`${ctx.paths.backupDir}/db`);
		// The same directory the backup unit's drop-in hands its dump step.
		const dropin = readFileSync(
			join(
				host.root,
				`/etc/systemd/system/dedalo-backup@${INSTANCE}.service.d/10-dedalo-install.conf`,
			),
			'utf8',
		);
		expect(dropin).toContain(`--dir ${ctx.paths.backupDir}/db`);
	});

	test('the instance .env pins DEDALO_BACKUP_DIR to that same directory, so the RUNNING server uses it too', () => {
		// A backup dir of the operator's own (the default would also be what the child derives).
		const ctx = productionPlanCtx(UBUNTU_NGINX_LE, REPO_ROOT, {
			backup_dir: '/data/zz_backups/museo',
		});
		expect(ctx.paths.backupDir).toBe('/data/zz_backups/museo');
		// What the engine child is handed, planned as the child plans it.
		const child = buildInstallPlan({
			...(engineAnswers(ctx) as Record<string, unknown>),
			root_password: ROOT_PASSWORD,
		});
		expect(child.errors).toEqual([]);
		const written = child.env.flatMap((section) => section.entries);
		expect(written.find((item) => item.key === 'DEDALO_BACKUP_DIR')?.value).toBe(
			`${ctx.paths.backupDir}/db`,
		);
		// The developer route has no backup units: it writes no such key.
		const developer = buildInstallPlan({ route: 'developer', entity: 'mus', root_password: 'x' });
		expect(
			developer.env
				.flatMap((section) => section.entries)
				.some((item) => item.key === 'DEDALO_BACKUP_DIR'),
		).toBe(false);
	});
});

describe("the closing To-do of a run completed by --resume lists every step's (campaign 3b N19)", () => {
	test("the firewall line host_preflight told in the FIRST run is in the resume's closing To-do", async () => {
		const open =
			'firewall-cmd --permanent --add-service=http --add-service=https && firewall-cmd --reload';
		const closed = FIREWALLD('cockpit dhcpv6-client ssh');
		const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [...closed, ...engineFails()],
		});
		expect(outcome.failedStep).toBe('host_engine');
		// The operator fixed the cause; the firewall is still closed.
		replaceResponses(host, UBUNTU_NGINX_LE, closed);
		const resumed = await runHost(host, laterRequest('resume', plan));
		expect(resumed.outcome.result).toBe('complete');
		// host_preflight ran in the first run only — its told line still closes this one.
		expect(resumed.outcome.told.join('\n')).toContain(open);
		expect(resumed.transcript.told.join('\n')).toContain(open);
		// Each line once.
		expect(new Set(resumed.outcome.told).size).toBe(resumed.outcome.told.length);
	});
});

describe('a resume that re-ran earlier steps probes the public address again (campaign 3b N6, production)', () => {
	test('complete → abort (live: the web steps undone) → resume: host_public_probe runs again, never "nothing to re-check"', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { plan, planFile } = productionPlan(UBUNTU_NGINX_LE);
		expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
		expect((await runHost(host, laterRequest('abort', plan))).outcome.keptLive).toBe(true);
		const probes = (): number =>
			loggedCommands(host.root).filter((line) => line === PUBLIC_HEALTH).length;
		const before = probes();
		// The scratch world after the resume starts the services again (its `until`s are sticky).
		replaceResponses(host, UBUNTU_NGINX_LE, [
			{
				match: '/usr/bin/curl -s -o /dev/null -w %{http_code} --max-time 10 --unix-socket',
				stdout: '200',
			},
			{ match: `/usr/bin/systemctl is-active dedalo-ts-watchdog@${INSTANCE}.timer` },
		]);
		const resumed = await runHost(host, laterRequest('resume', plan));
		expect(resumed.outcome.message).toBeNull();
		expect(resumed.outcome.result).toBe('complete');
		expect(probes()).toBeGreaterThan(before);
		const said = resumed.transcript.lines.join('\n');
		expect(said).toContain('a step before it ran again in this run — checked again');
		// CONTROL: a resume that ran nothing re-runs no probe (already complete).
		const idle = probes();
		const again = await runHost(host, laterRequest('resume', plan));
		expect(again.outcome.result).toBe('already_complete');
		expect(probes()).toBe(idle);
	});
});

describe('a run that INSTALLS nginx tells the default site its package wrote (campaign 3d C3d-F2)', () => {
	/** Debian/Ubuntu's nginx package: sites-enabled/default, `default_server` on 80 (after host_packages). */
	const PACKAGE_DEFAULT: RecordedResponse = {
		match: '/usr/sbin/nginx -T',
		after: '/usr/bin/apt-get install -y --no-install-recommends git',
		stdout:
			'# configuration file /etc/nginx/sites-enabled/default:\nserver {\n\tlisten 80 default_server;\n\tlisten [::]:80 default_server;\n\troot /var/www/html;\n}\n',
	};
	const NOTE =
		'port 80: the default site stays yours (/etc/nginx/sites-enabled/default, default_server)';

	test('nginx absent at the System check: the first instance still gets the port-80 note', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE, { responses: [PACKAGE_DEFAULT] });
		const { outcome } = await runHost(host, freshRequest(productionPlan(UBUNTU_NGINX_LE).planFile));
		expect(outcome.result).toBe('complete');
		expect(outcome.told.join('\n')).toContain(NOTE);
		// Measured, never changed: the dump is a read-only probe of the run.
		expect(loggedCommands(host.root)).toContain('/usr/sbin/nginx -T');
		// CONTROL: a package that wrote no default site — no note.
		const bare = await runHost(
			scratchHost(UBUNTU_NGINX_LE),
			freshRequest(productionPlan(UBUNTU_NGINX_LE).planFile),
		);
		expect(bare.outcome.result).toBe('complete');
		expect(bare.outcome.told.join('\n')).not.toContain('the default site stays yours');
	});

	test('campaign 3e E5: the Review (measured, as the installer computes it) carries the note on a host without nginx', async () => {
		const { allTodo } = await todoOn(UBUNTU_NGINX_LE, {});
		expect(allTodo.join('\n')).toContain(NOTE);
		expect(allTodo.filter((line) => PLANNED_DEFAULT.test(line)).length).toBe(1);
	});

	test('campaign 3e E5: the Review says it BEFORE yes when the run installs nginx (Debian/Ubuntu package)', () => {
		const fs = { readText: () => null, exists: () => false };
		const now = Date.now();
		const planned = productionPlanCtx(UBUNTU_NGINX_LE);
		expect(planned.facts.web.installed).toBe(false);
		expect(reviewTodo(planned, fs, now).join('\n')).toContain(NOTE);
		// CONTROL: nginx already installed — host_web_site measures it, the Review predicts nothing.
		const present = {
			...planned,
			facts: { ...planned.facts, web: { ...planned.facts.web, installed: true } },
		};
		expect(reviewTodo(present, fs, now).join('\n')).not.toContain('the default site stays yours');
		// CONTROL: the RHEL family's nginx package declares no default_server.
		const el = HOST_VARIANTS.find((item) => item.os === 'el10' && item.web === 'nginx');
		expect(el).toBeDefined();
		const elTodo = reviewTodo(productionPlanCtx(el as HostVariant), fs, now);
		expect(elTodo.join('\n')).not.toContain('the default site stays yours');
	});
});

describe('the untrusted-chain refusal names the real recovery path (campaign 3d C3d-F2)', () => {
	test('"check again" (the Review re-checks on install), never "run this again"', () => {
		const chain = mintCertificate('x.example.org').cert;
		const untrusted = chainTrustVerdict(chain, [mintCertificate('y.example.org').cert]).problem;
		expect(untrusted).toContain('which this machine does not trust');
		expect(untrusted).not.toContain('run this again');
		expect(untrusted).toContain('then check again (on the Review: install, which checks first');
		// CONTROL: the chain in the trust store is no problem.
		expect(chainTrustVerdict(chain, [chain]).problem).toBeNull();
	});
});

// ── (g) the local CA on production (owner decision 2026-10-16) ───────────────

describe('the local CA on production: end to end on every row × web server (g)', () => {
	const GENERATOR = `/opt/dedalo/instances/${INSTANCE}/bin/dedalo-tls-rotate.sh`;
	const TIMER = `dedalo-tls-renew@${INSTANCE}.timer`;
	const DROPIN = `/etc/systemd/system/dedalo-tls-renew@${INSTANCE}.service.d/10-dedalo-install.conf`;
	const NAMES = [SERVER_NAME, ...LOCAL_CA_EXTRA_NAMES.split(',')];

	test('the matrix: every supported row × nginx|apache', () => {
		expect(LOCAL_CA_VARIANTS.length).toBe(6);
		expect(new Set(LOCAL_CA_VARIANTS.map((variant) => variant.os))).toEqual(
			new Set(['ubuntu2604', 'debian13', 'el10']),
		);
	});

	for (const variant of LOCAL_CA_VARIANTS) {
		test(`${variantName(variant)}: Review ≡ run, files landed, the generator, the timer, the trust told, idempotent`, async () => {
			const host = scratchHost(variant);
			const { plan, planFile } = productionPlan(variant);
			expect(plan.steps).not.toContain('host_web_http');
			const first = await runHost(host, freshRequest(planFile));
			expect(first.outcome.message).toBeNull();
			expect(first.outcome.result).toBe('complete');
			const ctx = frozenContext(host);
			const log = loggedCommands(host.root);
			expect(reviewEqualsRun(ctx, loggedRuns(host.root))).toEqual([]);
			expect(landedProblems(host, ctx)).toEqual([]);
			// The ONE generator, from its root-owned copy, every address a --host (the subject first).
			expect(log.filter((line) => line.includes('dedalo-tls-rotate.sh'))).toEqual([
				[
					GENERATOR,
					'--mode local-ca',
					...NAMES.map((name) => `--host ${name}`),
					`--dir ${LOCAL_CA_DIR} --no-reload --quiet`,
				].join(' '),
			]);
			// No ACME anywhere: no certbot command, no certbot package, no challenge root.
			expect(log.filter((line) => /certbot|acme/.test(line))).toEqual([]);
			expect(existsSync(join(host.root, `/var/lib/dedalo-install/acme/${INSTANCE}`))).toBe(false);
			// The renewal: the drop-in pins the root-owned generator, this directory, the host web server.
			const service = osRowById(variant.os).web[variant.web].service;
			expect(readFileSync(join(host.root, DROPIN), 'utf8')).toContain(
				`ExecStart=${GENERATOR} --mode renew --dir ${LOCAL_CA_DIR} --reload systemd --unit ${service}\n`,
			);
			expect(log).toContain(`/usr/bin/systemctl enable --now ${TIMER}`);
			// EL: the certificate directory is relabelled cert_t after the generator wrote it.
			const relabel = log.indexOf(`/usr/sbin/restorecon -RF ${LOCAL_CA_DIR}`);
			expect(relabel >= 0).toBe(variant.os === 'el10');
			if (relabel >= 0)
				expect(relabel).toBeGreaterThan(
					log.indexOf(log.find((l) => l.startsWith(GENERATOR)) ?? ''),
				);
			// The site names the local CA's files and every address.
			const site = readFileSync(join(host.root, sitePathOf(variant)), 'utf8');
			expect(site).toContain(`${LOCAL_CA_DIR}/fullchain.pem`);
			expect(site).toContain(`${LOCAL_CA_DIR}/privkey.pem`);
			for (const name of NAMES) expect(site).toContain(name);
			// The public probe verified the chain against the install's OWN authority.
			expect(
				log.some(
					(line) =>
						line.includes('/health') &&
						line.includes(`--cacert ${LOCAL_CA_DIR}/dedalo-local-ca.pem`),
				),
			).toBe(true);
			expect(log.some((line) => line.includes('--insecure'))).toBe(false);
			// Done: where the authority is, its fingerprint, how to trust it, the curl check.
			const told = first.outcome.told.join('\n');
			const fingerprint = new X509Certificate(localCaScratchAuthority().cert).fingerprint256;
			expect(told).toContain(
				`${LOCAL_CA_DIR}/dedalo-local-ca.pem — SHA-256 fingerprint ${fingerprint}`,
			);
			for (const how of [
				'Windows',
				'macOS',
				'update-ca-certificates',
				'update-ca-trust',
				'Firefox',
				// Windows opens no .pem as a certificate (no Install button): a .crt copy, or certutil.
				'save it as dedalo-local-ca.crt',
				'certutil -addstore -f Root dedalo-local-ca.pem',
				// Firefox imports with website trust OFF unless the box is ticked.
				"tick 'Trust this CA to identify websites'",
			])
				expect(told).toContain(how);
			expect(told).toContain(`curl --cacert dedalo-local-ca.pem https://${SERVER_NAME}/health`);
			// Idempotent.
			const second = await runHost(host, laterRequest('resume', plan));
			expect(second.outcome.result).toBe('already_complete');
			expect(mutatingLog(loggedCommands(host.root).slice(log.length))).toEqual([]);
		});
	}

	test('abort removes exactly what the local CA made: the timer, its drop-in, the directory', async () => {
		const variant = LOCAL_CA_VARIANTS[0] as HostVariant;
		const host = scratchHost(variant);
		const { plan, planFile } = productionPlan(variant);
		expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
		const before = loggedCommands(host.root).length;
		const abort = await runHost(host, laterRequest('abort', plan));
		expect(abort.outcome.result).toBe('aborted');
		const undone = loggedCommands(host.root).slice(before);
		expect(undone).toContain(`/usr/bin/systemctl disable --now ${TIMER}`);
		expect(undone).toContain(`/usr/bin/rm -rf ${LOCAL_CA_DIR}`);
		// (The recording runner executes no `rm`: the logged command is the outcome; the
		// drop-in is removed through the HostFs, measured on the scratch root.)
		expect(existsSync(join(host.root, DROPIN))).toBe(false);
		// Nothing else under the instance's root-owned dir (the bin dir is host_runtime's).
		expect(
			undone.filter((line) => line.includes('rm -rf') && line.includes('/opt/dedalo/instances/')),
		).toEqual([`/usr/bin/rm -rf ${LOCAL_CA_DIR}`]);
	});

	test('an authority that was there BEFORE (same addresses) is used as it is, and an abort keeps it', async () => {
		const variant = LOCAL_CA_VARIANTS[0] as HostVariant;
		const authority = localCaScratchAuthority();
		const files = new Map([
			[`${LOCAL_CA_DIR}/dedalo-local-ca.pem`, authority.cert],
			[`${LOCAL_CA_DIR}/fullchain.pem`, authority.cert],
			[`${LOCAL_CA_DIR}/dedalo-local-ca.names`, `${NAMES.join('\n')}\n`],
		]);
		const host = scratchHost(variant, {
			files,
			responses: [
				// The authority is there from the start: the issue is skipped.
				{
					match: `/usr/bin/test -s ${LOCAL_CA_DIR}/fullchain.pem -a -s ${LOCAL_CA_DIR}/dedalo-local-ca.pem`,
				},
			],
		});
		writeFileSync(join(host.root, LOCAL_CA_DIR, 'privkey.pem'), authority.key, { mode: 0o600 });
		const { plan, planFile } = productionPlan(variant);
		expect((await runHost(host, freshRequest(planFile))).outcome.result).toBe('complete');
		expect(loggedCommands(host.root).some((line) => line.startsWith(GENERATOR))).toBe(false);
		await runHost(host, laterRequest('abort', plan));
		expect(readFileSync(join(host.root, LOCAL_CA_DIR, 'dedalo-local-ca.pem'), 'utf8')).toBe(
			authority.cert,
		);
	});

	test('an authority made for OTHER addresses is refused on the System check, before anything changes', async () => {
		const variant = LOCAL_CA_VARIANTS[0] as HostVariant;
		const authority = localCaScratchAuthority();
		const host = scratchHost(variant, {
			files: new Map([
				[`${LOCAL_CA_DIR}/dedalo-local-ca.pem`, authority.cert],
				[`${LOCAL_CA_DIR}/dedalo-local-ca.names`, 'old.example.org\n'],
			]),
		});
		const { planFile } = productionPlan(variant);
		const run = await runHost(host, freshRequest(planFile));
		expect(run.outcome.result).not.toBe('complete');
		expect(run.outcome.message ?? '').toContain(
			`${LOCAL_CA_DIR} already holds a local certificate authority for old.example.org`,
		);
		expect(mutatingLog(loggedCommands(host.root))).toEqual([]);
	});

	test('a pre-2026-10-16 authority (unconstrained, no names list) is refused on the System check — never adopted silently', async () => {
		const variant = LOCAL_CA_VARIANTS[0] as HostVariant;
		const authority = localCaScratchAuthority();
		// What a copied docker deploy/certs of that era holds: the single-tier root and its
		// key, the leaf — a certificate that even names every address. Refused all the same.
		const host = scratchHost(variant, {
			files: new Map([
				[`${LOCAL_CA_DIR}/dedalo-local-ca.pem`, authority.cert],
				[`${LOCAL_CA_DIR}/fullchain.pem`, authority.cert],
			]),
		});
		writeFileSync(join(host.root, LOCAL_CA_DIR, 'dedalo-local-ca.key'), authority.key, {
			mode: 0o600,
		});
		const { planFile } = productionPlan(variant);
		const run = await runHost(host, freshRequest(planFile));
		expect(run.outcome.result).not.toBe('complete');
		expect(run.outcome.message ?? '').toContain(
			`${LOCAL_CA_DIR} already holds a local certificate authority made before 2026-10-16 — UNCONSTRAINED`,
		);
		expect(run.outcome.message ?? '').toContain(
			`${GENERATOR} --mode local-ca --dir ${LOCAL_CA_DIR}`,
		);
		expect(mutatingLog(loggedCommands(host.root))).toEqual([]);
		expect(loggedCommands(host.root).some((line) => line.startsWith(GENERATOR))).toBe(false);
	});
});

/** The site file of a variant's instance. */
function sitePathOf(variant: HostVariant): string {
	return osRowById(variant.os).web[variant.web].sitePath.replace('<i>', INSTANCE);
}

/**
 * REVIEW C7a #4/#6/#7/#11 — host_web_site's own guarantees, each by its outcome:
 * the host-wide web lock (RCY-209), the map ownership recorded before the include
 * and handed over by a named include (RCY-203), the rule copies restored on a
 * failed test (RCY-205), the same-map judge reading ROOT's copies only (RCY-202).
 */
describe('review C7a: host_web_site — web lock, map ownership, rule-copy restore, same-map judge', () => {
	const MEDIA_RULES = `/opt/dedalo/instances/${INSTANCE}/bin/dedalo-media-rules.sh`;
	const LOCK = `${WEB_LOCK_DIR}/install.lock`;
	const OTHER_MAP = '/etc/nginx/dedalo/other/media_protection_map.conf';
	const CATCH_ALL = '/etc/nginx/conf.d/dedalo-00-default.conf';
	const lockText = (pid: number) =>
		`${JSON.stringify({ pid, host: hostname(), started_at: 'x', mode: 'fresh' })}\n`;

	/** Another process holds the web lock on the scratch root (its file names a pid not ours). */
	function foreignHeld(host: ScratchHost): boolean {
		try {
			return JSON.parse(readFileSync(join(host.root, LOCK), 'utf8')).pid !== process.pid;
		} catch {
			return false;
		}
	}

	/**
	 * A fresh run whose clock ticks 1 s per read while host_web_site runs and another
	 * process holds the web lock (the waiting loop reads it); the real clock otherwise.
	 */
	async function clockedRun(
		host: ScratchHost,
		onTick: (ticks: number) => void = () => {},
		variant: HostVariant = UBUNTU_NGINX_LE,
	) {
		const transcript = { lines: [] as string[], told: [] as string[] };
		const t0 = Date.now();
		let ticks = 0;
		const now = () => {
			const site = transcript.lines.some((line) => line.includes('web: the site of'));
			if (!site || !foreignHeld(host)) return Date.now();
			ticks += 1;
			onTick(ticks);
			return t0 + ticks * 1000;
		};
		const { planFile } = productionPlan(variant);
		const { outcome } = await runHost(host, freshRequest(planFile), { now, transcript });
		return { outcome, transcript, ticks: () => ticks };
	}

	test('owner ruling E4 (review E4 #7): Apache — the backend port is claimed UNDER the web lock: a live holder refuses before any port reaches the registry', async () => {
		const holder = Bun.spawn(['/bin/sleep', '60']);
		try {
			const host = scratchHost(DEBIAN_APACHE_LE, {
				files: new Map([[LOCK, lockText(holder.pid)]]),
			});
			const run = await clockedRun(host, () => {}, DEBIAN_APACHE_LE);
			expect(run.outcome.failedStep).toBe('host_web_site');
			expect(run.outcome.message).toContain('another install holds the host-wide web lock');
			const entry = registryEntryOf(host, INSTANCE) as { web_backend_port?: number } | null;
			expect(entry).not.toBeNull();
			expect(entry?.web_backend_port).toBeUndefined();
			expect(existsSync(join(host.root, `/etc/apache2/dedalo/${INSTANCE}/backend.conf`))).toBe(
				false,
			);
		} finally {
			holder.kill();
		}
	});

	test('RCY-209: a LIVE holder of the host-wide web lock — the step waits past the bound, then refuses with nothing of the site written', async () => {
		const holder = Bun.spawn(['/bin/sleep', '60']);
		try {
			const host = scratchHost(UBUNTU_NGINX_LE, { files: new Map([[LOCK, lockText(holder.pid)]]) });
			const run = await clockedRun(host);
			expect(run.outcome.failedStep).toBe('host_web_site');
			expect(run.outcome.message).toContain(
				`another install holds the host-wide web lock (pid ${holder.pid}, since x)`,
			);
			expect(run.ticks()).toBeGreaterThan(WEB_LOCK_WAIT_MS / 1000);
			expect(readFileSync(join(host.root, sitePathOf(UBUNTU_NGINX_LE)), 'utf8')).toBe(
				siteText(frozenContext(host), null),
			);
			expect(loggedCommands(host.root).filter((line) => line.startsWith(MEDIA_RULES))).toEqual([]);
			for (const path of [NGINX_MAP_INCLUDE, MAP_COPY])
				expect(existsSync(join(host.root, path))).toBe(false);
			// the foreign holder's lock is never taken from it
			expect(readFileSync(join(host.root, LOCK), 'utf8')).toBe(lockText(holder.pid));
		} finally {
			holder.kill();
		}
	});

	test('RCY-209: a holder that finishes while the step waits — the step goes on and the install completes', async () => {
		const holder = Bun.spawn(['/bin/sleep', '60']);
		try {
			const host = scratchHost(UBUNTU_NGINX_LE, { files: new Map([[LOCK, lockText(holder.pid)]]) });
			const run = await clockedRun(host, (ticks) => {
				if (ticks === 60) rmSync(join(host.root, LOCK), { force: true });
			});
			expect(run.outcome.message).toBeNull();
			expect(run.outcome.result).toBe('complete');
			expect(run.ticks()).toBeGreaterThanOrEqual(60);
		} finally {
			holder.kill();
		}
	});

	test("RDA-726: the catch-all another install's --abort removed while the step waited for the lock is written again", async () => {
		const holder = Bun.spawn(['/bin/sleep', '60']);
		try {
			const files = decoys(UBUNTU_NGINX_LE);
			files.set(CATCH_ALL, `${CATCH_ALL_STAMP}\n`);
			files.set('/usr/sbin/nginx', '');
			files.set(LOCK, lockText(holder.pid));
			const host = scratchHost(UBUNTU_NGINX_LE, { files });
			const run = await clockedRun(host, (ticks) => {
				if (ticks === 5) {
					rmSync(join(host.root, CATCH_ALL));
					rmSync(join(host.root, LOCK), { force: true });
				}
			});
			expect(run.outcome.message).toBeNull();
			expect(run.outcome.result).toBe('complete');
			expect(frozenContext(host).facts.web.catchAll).toBe('ours');
			const text = readFileSync(join(host.root, CATCH_ALL), 'utf8');
			expect(text.startsWith(`${CATCH_ALL_STAMP}\n`)).toBe(true);
			expect(text).toContain('ssl_reject_handshake on;');
			expect(registryEntryOf(host, INSTANCE)).toMatchObject({ catch_all: true });
		} finally {
			holder.kill();
		}
	});

	test('RCY-209: a DEAD holder is reclaimed and said; the lock is released after the step', async () => {
		const dead = Number(Bun.spawnSync(['/bin/sh', '-c', 'echo $$']).stdout.toString().trim());
		const host = scratchHost(UBUNTU_NGINX_LE, { files: new Map([[LOCK, lockText(dead)]]) });
		const run = await clockedRun(host);
		expect(run.outcome.result).toBe('complete');
		expect(run.transcript.lines.join('\n')).toContain(
			`the earlier, interrupted run's install lock was released (process ${dead} is no longer running)`,
		);
		expect(existsSync(join(host.root, LOCK))).toBe(false);
	});

	test('RCY-203: the map ownership is in the registry BEFORE the include is written (seen at the copy phase)', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE);
		const seen: { owner: boolean | undefined; include: boolean }[] = [];
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		const { outcome } = await runHost(host, freshRequest(planFile), {
			wrapRunner: (runner) => ({
				run: async (request) => {
					if (request.argv[0] === MEDIA_RULES)
						seen.push({
							owner: registryEntryOf(host, INSTANCE)?.nginx_map_owner,
							include: existsSync(join(host.root, NGINX_MAP_INCLUDE)),
						});
					return runner.run(request);
				},
			}),
		});
		expect(outcome.result).toBe('complete');
		expect(seen).toEqual([{ owner: true, include: false }]);
		expect(readFileSync(join(host.root, NGINX_MAP_INCLUDE), 'utf8')).toBe(mapInclude(INSTANCE));
	});

	/** Another instance on the host (its root map copy in place), its entry `owner` of the map. */
	function withOther(owner: boolean, otherMap: string): Map<string, string> {
		const files = decoys(UBUNTU_NGINX_LE);
		files.set(
			'/var/lib/dedalo-install/instances/other.json',
			`${JSON.stringify({ instance: 'other', bun_pin: BUN_PIN, templates: true, selinux_module: false, nginx_map_owner: owner, media: '/srv/dedalo/other/dedalo/media' }, null, '\t')}\n`,
		);
		files.set(OTHER_MAP, otherMap);
		return files;
	}

	const FAILS_AFTER_INCLUDE: RecordedResponse = {
		match: '/usr/sbin/nginx -t',
		whenPath: RULE_COPY,
		exit: 1,
		stderr: `nginx: [emerg] duplicate upstream "dedalo_${INSTANCE}"`,
	};

	for (const [state, owner, include] of [
		['killed after the ownership, before the include', true, false],
		['killed after the include', true, true],
		[
			'the registry says NOT the owner, the include names this instance (named fallback)',
			false,
			true,
		],
	] as const) {
		test(`RCY-203: --abort of a run ${state} hands the include to the other instance`, async () => {
			const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, {
				files: withOther(false, '# config-hash: other\n'),
				responses: [FAILS_AFTER_INCLUDE],
			});
			expect(outcome.failedStep).toBe('host_web_site');
			// the state a kill (no catch ran) would have left
			const registry = join(host.root, `/var/lib/dedalo-install/instances/${INSTANCE}.json`);
			const entry = JSON.parse(readFileSync(registry, 'utf8'));
			writeFileSync(
				registry,
				`${JSON.stringify({ ...entry, nginx_map_owner: owner }, null, '\t')}\n`,
			);
			if (include) writeFileSync(join(host.root, NGINX_MAP_INCLUDE), mapInclude(INSTANCE));
			const abort = await runHost(host, laterRequest('abort', plan));
			expect(abort.outcome.message).toBeNull();
			expect(readFileSync(join(host.root, NGINX_MAP_INCLUDE), 'utf8')).toBe(mapInclude('other'));
			expect(registryEntryOf(host, 'other')?.nginx_map_owner).toBe(true);
		});
	}

	test('review C7a R3 #12: a resumed run that fails its test KEEPS a map ownership this instance held before the run (the include names it; no owner-less include left)', async () => {
		const { host, plan, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			responses: [FAILS_AFTER_INCLUDE],
		});
		expect(outcome.failedStep).toBe('host_web_site');
		// the state a run killed after the include leaves: this instance owns the map, the include names it
		const registry = join(host.root, `/var/lib/dedalo-install/instances/${INSTANCE}.json`);
		const entry = JSON.parse(readFileSync(registry, 'utf8'));
		writeFileSync(registry, `${JSON.stringify({ ...entry, nginx_map_owner: true }, null, '\t')}\n`);
		writeFileSync(join(host.root, NGINX_MAP_INCLUDE), mapInclude(INSTANCE));
		const resumed = await runHost(host, laterRequest('resume', plan));
		expect(resumed.outcome.failedStep).toBe('host_web_site');
		expect(readFileSync(join(host.root, NGINX_MAP_INCLUDE), 'utf8')).toBe(mapInclude(INSTANCE));
		expect(registryEntryOf(host, INSTANCE)?.nginx_map_owner).toBe(true);
	});

	test('review C7a R3 #12 control: a first run that fails its test gives up the ownership it took', async () => {
		const { host, outcome } = await freshOn(UBUNTU_NGINX_LE, { responses: [FAILS_AFTER_INCLUDE] });
		expect(outcome.failedStep).toBe('host_web_site');
		expect(existsSync(join(host.root, NGINX_MAP_INCLUDE))).toBe(false);
		expect(registryEntryOf(host, INSTANCE)?.nginx_map_owner).toBe(false);
	});

	test('RCY-205: a failed test after the copy phase puts the PREVIOUS rule copies back byte for byte (before any abort)', async () => {
		const previous = new Map([
			[RULE_COPY, '# the previous server copy\n'],
			[MAP_COPY, '# config-hash: previous\n'],
		]);
		const { host, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			files: previous,
			responses: [
				{ match: '/usr/sbin/nginx -t', after: MEDIA_RULES, exit: 1, stderr: 'nginx: [emerg] x' },
			],
		});
		expect(outcome.failedStep).toBe('host_web_site');
		expect(loggedCommands(host.root).some((line) => line.startsWith(MEDIA_RULES))).toBe(true);
		for (const [path, text] of previous)
			expect(readFileSync(join(host.root, path), 'utf8'), path).toBe(text);
	});

	test("RCY-202: the owner's ROOT map copy differs from this one's — refused, nothing of the site written, the ownership not taken", async () => {
		const { host, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			files: withOther(
				true,
				'# config-hash: other\nmap $uri $dedalo_svg_disposition { default inline; }\n',
			),
		});
		expect(outcome.failedStep).toBe('host_web_site');
		expect(outcome.message).toContain(
			"the nginx media map of instance other (config-hash other) differs from this one's (scratch)",
		);
		expect(readFileSync(join(host.root, sitePathOf(UBUNTU_NGINX_LE)), 'utf8')).toBe(
			siteText(frozenContext(host), null),
		);
		for (const path of [NGINX_MAP_INCLUDE, MAP_COPY])
			expect(existsSync(join(host.root, path)), path).toBe(false);
		expect(registryEntryOf(host, INSTANCE)?.nginx_map_owner).not.toBe(true);
	});

	test("RCY-202 control: the owner's root copy serves the same rules — the install completes, the engine's own (service-user) map never read", async () => {
		const { host, outcome } = await freshOn(UBUNTU_NGINX_LE, {
			files: withOther(true, '# config-hash: other\n'),
		});
		expect(outcome.message).toBeNull();
		expect(outcome.result).toBe('complete');
		expect(
			existsSync(
				join(host.root, `/home/ded_${INSTANCE}/media/dedalo_media_protection_map.nginx.conf`),
			),
		).toBe(false);
		expect(existsSync(join(host.root, NGINX_MAP_INCLUDE))).toBe(false);
	});
});

// ── owner ruling E4: every Apache instance runs its own backend httpd ────────

const BACKEND_USER = `dw_${INSTANCE}`;
const BACKEND_RULES = `/etc/apache2/dedalo/${INSTANCE}`;
const BACKEND_FILES = [
	`${BACKEND_RULES}/backend.conf`,
	`${BACKEND_RULES}/frontend_secret.conf`,
	`${BACKEND_RULES}/backend_secret.conf`,
	`/etc/systemd/system/dedalo-web@${INSTANCE}.service.d/10-dedalo-install.conf`,
];

describe('owner ruling E4: the Apache instance backend, through the installer', () => {
	test('a fresh Apache install: the host account joins no group; dw_<i>, the port claimed, the secret 0600 root / 0640 group, the unit started', async () => {
		const { host, outcome } = await freshOn(DEBIAN_APACHE_LE);
		expect(outcome.message).toBeNull();
		const log = loggedCommands(host.root);
		// the host's Apache account is never put into an instance group (nginx's usermod only)
		expect(log.filter((line) => line.includes('/usr/sbin/usermod'))).toEqual([]);
		expect(log).toContain(
			`/usr/sbin/useradd --system --gid ded_${INSTANCE} --no-user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin ${BACKEND_USER}`,
		);
		// RCZ-037: the scratch host answers `<httpd> -t -f backend.conf` as httpd does — a
		// syntax error while the unit's RuntimeDirectory (the configuration's
		// DefaultRuntimeDir) is absent, i.e. before its first start. The install completes
		// (outcome above) because the UNIT tests its configuration (ExecStartPre, after
		// systemd made the dir); no root-side test runs before the start.
		const start = log.indexOf(`/usr/bin/systemctl restart dedalo-web@${INSTANCE}.service`);
		expect(start).toBeGreaterThan(-1);
		const firstTest = log.indexOf(`/usr/sbin/apache2 -t -f ${BACKEND_RULES}/backend.conf`);
		if (firstTest !== -1) expect(firstTest).toBeGreaterThan(start);
		const dropin = readFileSync(
			join(
				host.root,
				`/etc/systemd/system/dedalo-web@${INSTANCE}.service.d/10-dedalo-install.conf`,
			),
			'utf8',
		);
		expect(dropin).toContain(
			`\nExecStartPre=/usr/sbin/apache2 -t -f ${BACKEND_RULES}/backend.conf\n`,
		);
		const entry = registryEntryOf(host, INSTANCE) as { web_backend_port?: number } | null;
		expect(entry?.web_backend_port).toBe(648);
		const fs = hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json'));
		const front = fs.stat(`${BACKEND_RULES}/frontend_secret.conf`);
		const back = fs.stat(`${BACKEND_RULES}/backend_secret.conf`);
		expect([front?.mode, front?.owner, front?.group]).toEqual([0o600, 'root', 'root']);
		expect([back?.mode, back?.owner, back?.group]).toEqual([0o640, 'root', `ded_${INSTANCE}`]);
		const secret = /"([0-9a-f]{64})"/.exec(
			fs.readText(`${BACKEND_RULES}/frontend_secret.conf`) ?? '',
		);
		expect(secret).not.toBeNull();
		expect(fs.readText(`${BACKEND_RULES}/backend_secret.conf`)).toContain(`!=${secret?.[1]}`);
		// the secret is a file, never an argument any account could read in the process list
		expect(log.filter((line) => line.includes(secret?.[1] as string))).toEqual([]);
	});

	test('an existing dw_<i> with another group is refused before any backend file is written', async () => {
		const { host, outcome } = await freshOn(DEBIAN_APACHE_LE, {
			responses: [
				{
					match: `/usr/bin/getent passwd ${BACKEND_USER}`,
					stdout: `${BACKEND_USER}:x:990:33::/nonexistent:/usr/sbin/nologin\n`,
				},
				{ match: `/usr/bin/id -Gn ${BACKEND_USER}`, stdout: `ded_${INSTANCE} www-data\n` },
			],
		});
		expect(outcome.failedStep).toBe('host_web_site');
		expect(outcome.message).toContain('as its ONLY group');
		for (const path of BACKEND_FILES) expect(existsSync(join(host.root, path)), path).toBe(false);
		const log = loggedCommands(host.root);
		expect(log.filter((line) => /\/usr\/sbin\/(useradd|usermod|gpasswd).*dw_/.test(line))).toEqual(
			[],
		);
	});

	test('a failed backend configuration test: the site back to stage 1, the backend files gone, the unit stopped', async () => {
		// the unit's ExecStartPre test fails: systemd fails the start, so the restart exits 1
		const { host, outcome } = await freshOn(DEBIAN_APACHE_LE, {
			responses: [
				{
					match: `/usr/bin/systemctl restart dedalo-web@${INSTANCE}.service`,
					exit: 1,
					stderr: `Job for dedalo-web@${INSTANCE}.service failed because the control process exited with error code.`,
				},
			],
		});
		expect(outcome.failedStep).toBe('host_web_site');
		const ctx = frozenContext(host);
		expect(readFileSync(join(host.root, sitePath(ctx)), 'utf8')).toBe(siteText(ctx, null));
		// the configuration and the drop-in go; the secret pair (root's, never read by the
		// host's stage-1 site) is kept for the resume to reuse — --abort removes it
		for (const path of [BACKEND_FILES[0], BACKEND_FILES[3]] as string[])
			expect(existsSync(join(host.root, path)), path).toBe(false);
		expect(loggedCommands(host.root)).toContain(
			`/usr/bin/systemctl disable --now dedalo-web@${INSTANCE}.service`,
		);
	});

	test('--abort removes the backend: unit, files, the account it created, the registry port', async () => {
		const { host, plan, outcome } = await freshOn(DEBIAN_APACHE_LE);
		expect(outcome.message).toBeNull();
		const abort = await runHost(host, laterRequest('abort', plan, DB));
		expect(abort.outcome.result).toBe('aborted');
		const log = loggedCommands(host.root);
		expect(log).toContain(`/usr/bin/systemctl disable --now dedalo-web@${INSTANCE}.service`);
		// the account this install created goes with the web steps (the served instance's
		// own user and group are kept — the database may hold records)
		expect(log).toContain(`/usr/sbin/userdel ${BACKEND_USER}`);
		for (const path of BACKEND_FILES) expect(existsSync(join(host.root, path)), path).toBe(false);
		const entry = registryEntryOf(host, INSTANCE) as { web_backend_port?: number } | null;
		expect(entry?.web_backend_port).toBeUndefined();
	});

	test('review C7a R3 #4: with the gate ON the install copies under --require-source (an absent file is refused — media_rules_copy_native 3b — never rendered OFF); gate off: no flag', async () => {
		const rulesRun = (host: ScratchHost) =>
			loggedCommands(host.root).filter((line) =>
				line.startsWith(`/opt/dedalo/instances/${INSTANCE}/bin/dedalo-media-rules.sh `),
			);
		for (const variant of [DEBIAN_APACHE_LE, UBUNTU_NGINX_LE]) {
			const gated = await freshOn(variant, {}, { media_access_mode: 'private' });
			expect(gated.outcome.message).toBeNull();
			expect(rulesRun(gated.host).length).toBeGreaterThan(0);
			for (const line of rulesRun(gated.host)) expect(line).toContain(' --require-source');
			const open = await freshOn(variant, {}, { media_access_mode: 'false' });
			expect(open.outcome.message).toBeNull();
			expect(rulesRun(open.host).length).toBeGreaterThan(0);
			for (const line of rulesRun(open.host)) expect(line).not.toContain('--require-source');
		}
	});

	test('review E4 #10: a dw_<i> that was ALREADY there (the right group) is used, never created — and --abort leaves it', async () => {
		const { host, plan, outcome } = await freshOn(DEBIAN_APACHE_LE, {
			responses: [
				{
					match: `/usr/bin/getent passwd ${BACKEND_USER}`,
					stdout: `${BACKEND_USER}:x:990:990::/nonexistent:/usr/sbin/nologin\n`,
				},
				{ match: `/usr/bin/id -Gn ${BACKEND_USER}`, stdout: `ded_${INSTANCE}\n` },
			],
		});
		expect(outcome.message).toBeNull();
		expect(loggedCommands(host.root).filter((line) => line.includes('/useradd '))).toEqual([
			expect.not.stringContaining(BACKEND_USER),
		]);
		const abort = await runHost(host, laterRequest('abort', plan, DB));
		expect(abort.outcome.result).toBe('aborted');
		const log = loggedCommands(host.root);
		expect(log).toContain(`/usr/bin/systemctl disable --now dedalo-web@${INSTANCE}.service`);
		expect(log.filter((line) => line.includes(`userdel ${BACKEND_USER}`))).toEqual([]);
	});

	test('the claim: another instance holding the port since the Review refuses, nothing claimed (the lock: the review C7a block)', () => {
		const ctx = productionPlanCtx(DEBIAN_APACHE_LE);
		const root = mkdtempSync(join(tmpdir(), 'dedalo_backend_port_'));
		try {
			const fs = hostFs(root, join(root, 'owners.json'));
			const other = '/var/lib/dedalo-install/instances/other.json';
			fs.write(
				other,
				`${JSON.stringify({ instance: 'other', web_backend_port: 648 })}\n`,
				0o600,
				'root',
				'root',
			);
			expect(() => claimBackendPort(ctx, fs)).toThrow(/held by instance other/);
			expect(fs.exists(`/var/lib/dedalo-install/instances/${INSTANCE}.json`)).toBe(false);
			fs.remove(other);
			claimBackendPort(ctx, fs);
			const own = JSON.parse(
				fs.readText(`/var/lib/dedalo-install/instances/${INSTANCE}.json`) ?? '{}',
			);
			expect(own.web_backend_port).toBe(648);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("review E4 #2: the port another instance's registry entry names is never allocated (the next free one is)", async () => {
		const other = `${JSON.stringify({
			instance: 'other',
			bun_pin: BUN_PIN,
			templates: true,
			selinux_module: false,
			nginx_map_owner: false,
			catch_all: false,
			web_backend_port: 648,
			media: '/srv/dedalo/other/dedalo/media',
			user: 'ded_other',
			group: 'ded_other',
			install_dir: '/home/ded_other',
			backup_dir: '/home/ded_other/backups',
		})}\n`;
		const { host, outcome } = await freshOn(DEBIAN_APACHE_LE, {
			files: new Map([['/var/lib/dedalo-install/instances/other.json', other]]),
		});
		expect(outcome.message).toBeNull();
		expect(frozenContext(host).facts.web.backendPort).toBe(649);
		const entry = registryEntryOf(host, INSTANCE) as { web_backend_port?: number } | null;
		expect(entry?.web_backend_port).toBe(649);
	});

	test('the System check refuses an Apache host with no free backend port (never found when the backend fails to start)', async () => {
		const held = (from: number, to: number): string =>
			Array.from({ length: to - from + 1 }, (_, i) => from + i)
				.map((port) => `LISTEN 0 511 127.0.0.1:${port} 0.0.0.0:* users:(("x",pid=9,fd=3))\n`)
				.join('');
		const message = await preflightRefusal(DEBIAN_APACHE_LE, {
			responses: [{ match: '/usr/bin/ss -ltnpH', stdout: held(648, 704) }],
		});
		expect(message).toContain('no port of 648–704 is free');
		// control: one port left is taken, and frozen into the facts the run uses
		const { host, outcome } = await freshOn(DEBIAN_APACHE_LE, {
			responses: [{ match: '/usr/bin/ss -ltnpH', stdout: held(648, 703) }],
		});
		expect(outcome.message).toBeNull();
		expect(frozenContext(host).facts.web.backendPort).toBe(704);
	});

	// Review E4 #1: the backend's port is a door only root can open — a kernel that lets
	// any account bind it (a container's 0, an operator's lowered limit) is refused.
	test('review E4 #1: the System check refuses a host whose kernel lets any account bind the backend port', async () => {
		const LIMIT = '/proc/sys/net/ipv4/ip_unprivileged_port_start';
		for (const [limit, why] of [
			['0\n', 'net.ipv4.ip_unprivileged_port_start is 0'],
			['648\n', 'net.ipv4.ip_unprivileged_port_start is 648'],
			['', `${LIMIT} is unreadable`],
		] as const) {
			const message = await preflightRefusal(DEBIAN_APACHE_LE, {
				files: new Map([[LIMIT, limit]]),
			});
			expect(message).toContain(`${why}: any local account could bind 127.0.0.1:648`);
		}
		// control: one above the port is enough; nginx never asks
		const { outcome } = await freshOn(DEBIAN_APACHE_LE, { files: new Map([[LIMIT, '649\n']]) });
		expect(outcome.message).toBeNull();
		const nginx = await freshOn(UBUNTU_NGINX_LE, { files: new Map([[LIMIT, '0\n']]) });
		expect(nginx.outcome.message).toBeNull();
	});
});

describe('P2-23: a run that THROWS says a vetted sentence, never the thrown text', () => {
	test('a plain Error from a command: the outcome names the failure and stderr — the raw words reach neither the outcome nor the state file', async () => {
		const host = scratchHost(UBUNTU_NGINX_LE);
		const { planFile } = productionPlan(UBUNTU_NGINX_LE);
		const raw = 'planted EIO at /srv/secret-internal-path';
		let thrown = false;
		const logged: LogRecord[] = [];
		const restore = setLogSink(() => (record) => {
			logged.push(record);
		});
		try {
			const { outcome } = await runHost(host, freshRequest(planFile), {
				wrapRunner: (runner) => ({
					run: async (request) => {
						if (!thrown && request.argv.join(' ').includes('useradd')) {
							thrown = true;
							throw new Error(raw);
						}
						return runner.run(request);
					},
				}),
			});
			expect(thrown).toBe(true);
			expect(outcome.exitCode).toBe(1);
			expect(outcome.message).toBe('an unexpected error — the full error is on stderr');
			expect(JSON.stringify(outcome)).not.toContain(raw);
			const state = readFileSync(join(host.root, RUN_DIR, STATE_FILE), 'utf8');
			expect(state).not.toContain(raw);
			// the thrown value itself went to the run's log: the line's error, which the run's
			// sink (redactConsole) hands on as its redacted stack text
			expect(
				logged.some((record) => record.kind === 'event' && String(record.error).includes(raw)),
			).toBe(true);
		} finally {
			restore();
		}
	});
});

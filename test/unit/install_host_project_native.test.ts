/**
 * AN EXISTING PROJECT ON THE HOST ROUTES (src/core/install/host/project_files.ts and
 * the host steps' existing-project rules), on scratch hosts: every command is recorded,
 * none is run.
 *
 *  (a) production: the backup is copied by the SERVICE USER before the engine child,
 *      which is told the copy's path, and the copy goes after it; the settings files'
 *      content is on the child's stdin and in no argument, log line or run file;
 *  (b) the project's media is used in place: never made, re-moded, or removed — and a
 *      host without it is refused before anything changes;
 *  (c) an abort drops an EMPTY database only, never the restored project, and once the
 *      engine steps are complete it keeps the instance;
 *  (d) an unreadable or wrong backup refuses with nothing recorded;
 *  (e) Docker: the same copy through the private volume; an abort keeps the volumes
 *      that hold the project;
 *  (f) the first boot has no time limit, and a stopped engine still ends it;
 *  (h) a later run copies the backup again only when it still has to be restored, takes
 *      an old copy away, hands an abort the settings, and never prints a credential;
 *  (g) an account whose primary group is the web server's is refused with the commands.
 *
 * DB-free, network-free.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	type CommandRunner,
	type RecordedResponse,
	systemRunner,
} from '../../src/core/install/host/runner.ts';
import { imageVersionOf, officialRepositories } from '../../src/core/install/host/stack/layout.ts';
import { buildInstallPlan } from '../../src/core/install/install_plan.ts';
import { projectConfigOf } from '../../src/core/install/project_config.ts';
import { buildPlanFile, redactSecrets } from '../../src/core/install/run_files_core.ts';
import {
	asService,
	composePrefix,
	freshRequest,
	HOST_VARIANTS,
	type HostVariant,
	hostFiles,
	hostResponses,
	laterRequest,
	loggedCommands,
	loggedRequests,
	productionRaw,
	REPO_ROOT,
	ROOT_PASSWORD,
	runHost,
	SCRATCH_DIR,
	type ScratchHost,
	SECRETS,
	scratchFilePaths,
	sourceFiles,
	stackHostFiles,
	stackPlanCtx,
	stackResponses,
} from '../helpers/install_host_scratch.ts';
import { PINNED_IDENTITY, pinInstallerIdentity } from '../helpers/installer_identity.ts';

pinInstallerIdentity(PINNED_IDENTITY.stable);

const scratch = mkdtempSync(join(tmpdir(), 'dedalo_install_host_project_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const VARIANT = HOST_VARIANTS[0] as HostVariant;
const DB = 'dedalo_demo';
const MEDIA = '/srv/zz_museum/media';
const RUN_DIR = '/var/lib/dedalo-install/demo';
/** The engine child's own record, under the default install folder of `demo`. */
const ENGINE_RECORD = '/home/ded_demo/private/install/install.state.json';
const BACKUP = join(scratch, 'zz.backup');
writeFileSync(BACKUP, 'PGDMP rest of an archive');
const ENV = join(scratch, 'old.env');
writeFileSync(
	ENV,
	[
		'ENTITY=demo',
		'DEDALO_INFORMATION=ZQSECRET-info',
		'DEDALO_INFO_KEY=ZQSECRET-key',
		'DEDALO_SMTP_HOST=ZQSECRET-relay',
		'DEDALO_SMTP_PASS=ZQSECRET-pass',
		'DEDALO_TIMEZONE=Europe/Madrid',
		'DEDALO_APPLICATION_LANGS={"lg-eng":"English"}',
		'DEDALO_PROJECTS_DEFAULT_LANGS=["lg-eng"]',
		'DEDALO_APPLICATION_LANGS_DEFAULT=lg-eng',
		'DEDALO_DATA_LANG_DEFAULT=lg-eng',
		'',
	].join('\n'),
);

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

function hostWith(files: ReadonlyMap<string, string>, answers: readonly RecordedResponse[]) {
	counter += 1;
	const root = join(scratch, `h${counter}`);
	plant(root, files);
	mkdirSync(join(root, SCRATCH_DIR), { recursive: true });
	writeFileSync(join(root, SCRATCH_DIR, 'responses.json'), JSON.stringify(answers));
	return root;
}

function production(
	options: { media?: boolean; first?: readonly RecordedResponse[] } = {},
	variant: HostVariant = VARIANT,
) {
	const root = hostWith(hostFiles(variant, null), [
		...(options.first ?? []),
		...hostResponses(variant),
	]);
	const source = join(scratch, `s${counter}`);
	plant(source, sourceFiles());
	if (options.media !== false) {
		plant(root, new Map([[`${MEDIA}/image/original/0/test_1.jpg`, 'x']]));
		chmodSync(join(root, MEDIA), 0o711);
	}
	return { root, source };
}

const DOCKER_PROJECT = { project: 'existing', project_backup: BACKUP };
const PROJECT = { ...DOCKER_PROJECT, media_path: MEDIA };
/** What the project's own settings file would say, typed. */
const TYPED = {
	entity: 'demo',
	timezone: 'Europe/Madrid',
	locale: 'es-ES',
	langs: ['lg-eng'],
	app_lang_default: 'lg-eng',
	data_lang_default: 'lg-eng',
	ontologies: 'oh',
};

function planOf(raw: Record<string, unknown>) {
	const projectConfig = projectConfigOf(raw);
	const plan = buildInstallPlan(raw, {
		rootPassword: ROOT_PASSWORD,
		requireRootPassword: true,
		...(projectConfig === undefined ? {} : { projectConfig }),
	});
	expect(plan.errors).toEqual([]);
	return { plan, request: freshRequest(buildPlanFile(plan, SECRETS)) };
}

/** Its settings from its own file, none typed. */
const CARRIED = {
	project_config: 'v7_env',
	project_config_path: ENV,
	entity: undefined,
	langs: undefined,
	app_lang_default: undefined,
	data_lang_default: undefined,
	ontologies: undefined,
	timezone: undefined,
	locale: undefined,
};

const productionProject = (extra: Record<string, unknown> = {}) =>
	planOf(productionRaw(VARIANT, { ...PROJECT, ...TYPED, ...extra }));

/** A runner that keeps every stdin fed to it (the log never does). */
function listening(fed: { argv: string; stdin: string }[]) {
	return (inner: CommandRunner): CommandRunner => ({
		run: (request) => {
			if (request.stdin !== undefined) {
				fed.push({ argv: request.argv.join(' '), stdin: request.stdin });
			}
			return inner.run(request);
		},
	});
}

/** Where `needle` is: the lines the run said, and the files it left on the host. */
function holding(host: ScratchHost, lines: readonly string[], needle: string): string[] {
	const files = scratchFilePaths(host.root).filter(
		// The recorded answers are this gate's own script, no file of the host.
		(path) => !path.endsWith('/responses.json') && readFileSync(path, 'utf8').includes(needle),
	);
	return [...lines.filter((line) => line.includes(needle)), ...files];
}

describe('production', () => {
	test('(a) the backup and the settings reach the engine child, and nothing else', async () => {
		const host = production();
		const fed: { argv: string; stdin: string }[] = [];
		const raw = productionRaw(VARIANT, {
			...PROJECT,
			project_config: 'v7_env',
			project_config_path: ENV,
		});
		for (const key of ['entity', 'langs', 'app_lang_default', 'data_lang_default']) {
			delete raw[key];
		}
		const { request } = planOf(raw);
		const run = await runHost(host, request, { wrapRunner: listening(fed) });
		expect(run.outcome.message).toBeNull();
		expect(run.outcome.result).toBe('complete');

		const log = loggedRequests(host.root);
		const at = (needle: string) => log.findIndex(({ argv }) => argv.join(' ').includes(needle));
		const copy = at('of=');
		const child = at('--request-stdin');
		const removed = at('/usr/bin/rm -f -- ');
		expect(copy).toBeGreaterThan(0);
		expect(at('/usr/bin/mv -f')).toBeGreaterThan(copy);
		expect(child).toBeGreaterThan(at('/usr/bin/mv -f'));
		expect(removed).toBeGreaterThan(child);
		for (const index of [copy, removed]) {
			expect(log[index]?.argv.join(' ')).toStartWith(asService());
		}
		expect(log[copy]).toMatchObject({ stdin: true, stdinShown: `{the file ${BACKUP}}` });

		const engine = fed.filter(({ argv }) => argv.includes('--request-stdin'));
		expect(engine).toHaveLength(1);
		const handed = JSON.parse(engine[0]?.stdin ?? '{}');
		expect(handed.answers.project_backup).toEndWith('/private/install_project.backup');
		expect(handed.project_config).toMatchObject({ kind: 'v7_env' });
		expect(JSON.stringify(handed.project_config)).toContain('ZQSECRET-relay');
		expect(holding(host, run.transcript.lines, 'ZQSECRET')).toEqual([]);
	});

	test('(b) its media is used as it is', async () => {
		const host = production();
		const run = await runHost(host, productionProject().request);
		expect(run.outcome.result).toBe('complete');
		expect(statSync(join(host.root, MEDIA)).mode & 0o777).toBe(0o711);
		expect(existsSync(join(host.root, MEDIA, 'image/original/0/test_1.jpg'))).toBe(true);
		const commands = loggedCommands(host.root);
		expect(commands.length).toBeGreaterThan(20);
		const touched = commands.filter(
			(line) =>
				/\b(mkdir|install|chmod|chown|rm)\b/.test(line) &&
				line.includes(MEDIA) &&
				// the media gate's own probe file, made and removed
				!line.includes('/dd_install_probe_'),
		);
		expect(touched).toHaveLength(0);
	});

	test('(b) a host without it: refused, nothing recorded — "no media" makes a new tree', async () => {
		const host = production({ media: false });
		const run = await runHost(host, productionProject().request);
		expect(run.outcome.result).not.toBe('complete');
		expect(run.outcome.message).toContain('--project-no-media');
		expect(existsSync(join(host.root, RUN_DIR))).toBe(false);
		const empty = production({ media: false });
		const { request } = productionProject({ project_no_media: true });
		expect((await runHost(empty, request)).outcome.result).toBe('complete');
	});

	test('(d) a backup that cannot be read, or is none: refused, nothing recorded', async () => {
		const text = join(scratch, 'dump.backup');
		writeFileSync(text, 'CREATE TABLE zz();');
		for (const [path, said] of [
			[join(scratch, 'absent.backup'), 'cannot be read'],
			[text, 'custom format'],
		] as const) {
			const host = production();
			const run = await runHost(host, productionProject({ project_backup: path }).request);
			expect(run.outcome.message).toContain(said);
			expect(existsSync(join(host.root, RUN_DIR))).toBe(false);
			expect(loggedCommands(host.root).some((line) => line.includes('useradd'))).toBe(false);
		}
	});

	/** The engine child fails, then an abort over a database holding `objects`. */
	async function abortAfterEngine(objects: string) {
		const count: RecordedResponse = {
			match: '/usr/sbin/runuser -u postgres',
			stdout: `${objects}\n`,
		};
		const host = production({
			first: engineFailure(),
		});
		const { plan, request } = productionProject();
		const failed = await runHost(host, request);
		expect(failed.outcome.failedStep).toBe('host_engine');
		const psql = loggedCommands(host.root).length;
		const run = await runHost(host, laterRequest('abort', plan, DB), {
			wrapRunner: (inner) => ({
				run: async (asked) => {
					const result = await inner.run(asked);
					return asked.argv.join(' ').includes('FROM pg_class c JOIN')
						? { ...result, exitCode: 0, stdout: count.stdout as string }
						: result;
				},
			}),
		});
		return { host, failed, run, after: loggedRequests(host.root).slice(psql) };
	}

	test('(c) an abort keeps the restored records, and drops a database left empty', async () => {
		const kept = await abortAfterEngine('212');
		expect(kept.failed.outcome.hint.join('\n')).toContain("the project's records are kept");
		expect(kept.run.outcome.result).toBe('aborted');
		expect(kept.run.transcript.lines.join('\n')).toContain(`database ${DB} and role`);
		expect(kept.run.transcript.lines.join('\n')).toContain('KEPT');
		expect(JSON.stringify(kept.after)).not.toContain('DROP DATABASE');
		expect(existsSync(join(kept.host.root, MEDIA, 'image/original/0/test_1.jpg'))).toBe(true);
		const empty = await abortAfterEngine('0');
		expect(empty.run.transcript.lines.join('\n')).toContain('dropped');
	});

	test('(c) once the engine steps are complete an abort keeps the instance', async () => {
		const host = production({
			first: [{ match: '/usr/bin/systemctl enable dedalo-ts@demo', exit: 1, stderr: 'x' }],
		});
		const { plan, request } = productionProject();
		const failed = await runHost(host, request);
		expect(failed.outcome.result).toBe('failed');
		expect(failed.outcome.failedStep).toBe('host_units');
		expect(failed.outcome.hint.join('\n')).toContain('Or partly undo it');
		const run = await runHost(host, laterRequest('abort', plan));
		expect(run.outcome.keptLive).toBe(true);
		expect(run.outcome.undone).not.toContain('host_engine');
		expect(run.outcome.undone).not.toContain('host_database');
	});

	/** A resume or abort whose engine child answers `status`, after a failed engine step. */
	async function later(
		mode: 'resume' | 'abort',
		status: Record<string, unknown> | null,
		record = false,
	) {
		const host = production({ first: engineFailure() });
		const { plan, request } = productionProject(CARRIED);
		await runHost(host, request);
		if (record) plant(host.root, new Map([[ENGINE_RECORD, '{}']]));
		const before = loggedCommands(host.root).length;
		const fed: { argv: string; stdin: string }[] = [];
		const run = await runHost(host, laterRequest(mode, plan, DB), {
			wrapRunner: (inner) =>
				listening(fed)({
					run: async (asked) => {
						const result = await inner.run(asked);
						const line = asked.argv.join(' ');
						if (line.endsWith('--status --json')) {
							if (status === null) return { ...result, exitCode: 1, stdout: '' };
							const answer = JSON.stringify(status);
							asked.onStdoutLine?.(answer);
							// What the real runner keeps once a setting says `false` in a secret's place.
							return { ...result, exitCode: 0, stdout: redactSecrets(`${answer}\n`, ['false']) };
						}
						return result;
					},
				}),
		});
		const lines = loggedCommands(host.root).slice(before);
		return {
			host,
			run,
			fed,
			engine: lines.filter((line) => line.includes('--request-stdin')),
			copies: lines.filter((line) => line.includes('of=')).length,
			removals: lines.filter((line) => line.includes('/usr/bin/rm -f -- ')).length,
		};
	}

	test('(h) restored already: the copy is taken away, never made again', async () => {
		const restored = await later('resume', { ...FAILED, restored: true });
		expect(restored.copies).toBe(0);
		expect(restored.removals).toBeGreaterThan(0);
		const again = await later('resume', { ...FAILED, restored: false });
		expect(again.copies).toBe(1);
		const complete = await later('resume', { ...FAILED, outcome: 'complete' });
		expect(complete.copies).toBe(0);
		expect(complete.removals).toBeGreaterThan(0);
		const none = await later('abort', { exists: false, outcome: null, failed_step: null });
		expect(none.removals).toBeGreaterThan(0);
	});

	test('(h) a record whose answer holds a masked word is resumed, never started again', async () => {
		const { engine } = await later('resume', { ...FAILED, restored: false });
		expect(engine).toHaveLength(1);
		expect(engine[0]).toContain('--resume');
	});

	test('(h) a record that cannot say what it holds stops a resume and an abort', async () => {
		for (const mode of ['resume', 'abort'] as const) {
			const { run, engine } = await later(mode, null, true);
			expect(engine, mode).toEqual([]);
			expect(run.outcome.message, mode).toContain('could not say what it holds');
		}
	});

	test('(h) an abort is handed the settings; no later run prints a credential', async () => {
		for (const mode of ['resume', 'abort'] as const) {
			const { host, run, fed } = await later(mode, FAILED);
			const child = fed.find(({ stdin }) => stdin.includes('"project_config"'));
			expect(child?.stdin, mode).toContain('ZQSECRET-relay');
			expect(run.outcome.message ?? run.outcome.result).toContain(
				mode === 'resume' ? 'refused' : 'aborted',
			);
			expect(holding(host, run.transcript.lines, 'ZQSECRET')).toEqual([]);
		}
	});

	test('(b) SELinux: an abort gives its media back the labels it had', async () => {
		const variant = HOST_VARIANTS.find(({ os }) => os === 'el10') as HostVariant;
		const host = production(
			{
				first: [
					{
						match: '/usr/sbin/semanage fcontext -l -C',
						after: '/usr/sbin/semanage fcontext -a',
						stdout: `${MEDIA}(/.*)?  all files  system_u:object_r:httpd_sys_content_t:s0\n`,
					},
				],
			},
			variant,
		);
		const { plan, request } = planOf(productionRaw(variant, { ...PROJECT, ...TYPED }));
		expect((await runHost(host, request)).outcome.failedStep).toBe('host_selinux');
		const before = loggedCommands(host.root).length;
		expect((await runHost(host, laterRequest('abort', plan, DB))).outcome.keptLive).toBe(true);
		const lines = loggedCommands(host.root).slice(before);
		const removed = lines.indexOf(`/usr/sbin/semanage fcontext -d ${MEDIA}(/.*)?`);
		expect(removed).toBeGreaterThanOrEqual(0);
		expect(lines.findIndex((line) => line.endsWith(`restorecon -RF ${MEDIA}`))).toBeGreaterThan(
			removed,
		);
	});

	test('(f) the first boot waits as long as the engine runs', async () => {
		const booted = async (extra: Record<string, unknown>) => {
			const host = production();
			let clock = 0;
			let asked = 0;
			const raw = productionRaw(VARIANT, extra);
			const run = await runHost(host, planOf(raw).request, {
				now: () => {
					clock += 10 * 60_000;
					return clock;
				},
				wrapRunner: (inner) => ({
					run: async (request) => {
						const result = await inner.run(request);
						if (!request.argv.join(' ').includes('/health')) return result;
						asked += 1;
						return asked < 20 ? { ...result, exitCode: 7, stdout: '000' } : result;
					},
				}),
			});
			return run.outcome;
		};
		expect((await booted({ ...PROJECT, ...TYPED })).result).toBe('complete');
		expect((await booted({})).failedStep).toBe('host_first_boot');
	});

	test('(g) the web server’s group as the account’s primary one: refused, with the commands', async () => {
		const identity = {
			user: 'museum',
			group: 'www-data',
			dir: '/home/museum',
			uid: 1010,
			gid: 1011,
			shell: '/bin/bash',
			existing: true,
		};
		const root = hostWith(hostFiles(VARIANT, null, identity), hostResponses(VARIANT, identity));
		const source = join(scratch, `s${counter}`);
		plant(source, sourceFiles());
		plant(root, new Map([[`${MEDIA}/image/x.jpg`, 'x']]));
		const { request } = productionProject({
			service_user: 'museum',
			service_group: 'www-data',
			install_dir: '/home/museum',
		});
		const run = await runHost({ root, source }, request);
		expect(run.outcome.message).toContain('sudo groupadd ded_demo');
		expect(run.outcome.message).toContain('--service-group ded_demo');
		expect(loggedCommands(root).some((line) => /usermod|groupadd/.test(line))).toBe(false);
	});
});

/** What an engine child that failed says of its own record. */
const FAILED = { exists: true, outcome: 'failed', failed_step: 'x', needs: [], running: null };

/** The engine child of a production host exits 1 on a fresh run, and says so afterwards. */
function engineFailure(): RecordedResponse[] {
	const responses = hostResponses(VARIANT);
	const child = responses.filter(({ match }) => match.endsWith('--request-stdin'));
	const status = responses.filter(
		({ match, after }) => match.endsWith('--status --json') && after !== undefined,
	);
	return [
		...child.map(({ match }) => ({
			match,
			exit: 1,
			stderr: 'the engine failed: login ZQSECRET-pass refused',
		})),
		...status.map((response) => ({ ...response, stdout: `${JSON.stringify(FAILED)}\n` })),
	];
}

describe('Docker', () => {
	const RAW = {
		route: 'docker',
		server_name: 'dedalo.example.org',
		letsencrypt_email: 'ops@example.org',
		...DOCKER_PROJECT,
		...TYPED,
	};

	function machine(first: readonly RecordedResponse[] = []): ScratchHost {
		const version = imageVersionOf(stackPlanCtx(RAW).answers);
		const root = hostWith(stackHostFiles({}), [
			...first,
			...stackResponses('docker', version, officialRepositories()[0] as string),
		]);
		return { root, source: REPO_ROOT };
	}

	test('(e) the backup goes in and out through the private volume', async () => {
		const host = machine();
		const fed: { argv: string; stdin: string }[] = [];
		const { plan, request } = planOf(RAW);
		expect(plan.steps).toContain('stack_engine');
		const run = await runHost(host, request, { wrapRunner: listening(fed) });
		expect(run.outcome.message).toBeNull();
		const log = loggedRequests(host.root);
		const lines = log.map(({ argv }) => argv.join(' '));
		const copy = lines.findIndex((line) => line.includes('cat > "$0.part"'));
		const child = lines.findIndex((line) => line.includes('--request-stdin'));
		const removed = lines.findIndex((line) => line.includes('rm -f "$0"'));
		expect(copy).toBeGreaterThan(0);
		expect(child).toBeGreaterThan(copy);
		expect(removed).toBeGreaterThan(child);
		expect(log[copy]).toMatchObject({ stdin: true, stdinShown: `{the file ${BACKUP}}` });
		const engine = fed.find(({ argv }) => argv.includes('--request-stdin'));
		expect(JSON.parse(engine?.stdin ?? '{}').answers.project_backup).toBe(
			'/private/install_project.backup',
		);
	});

	test('(e) an abort keeps the database and the media volumes', async () => {
		const compose = composePrefix('docker');
		for (const [tables, databaseKept] of [
			['212', true],
			['0', false],
		] as const) {
			const host = machine([
				{ match: `${compose} exec -T postgres psql`, stdout: `${tables}\n` },
				{
					match: `${compose} run --rm --name dedalo-install-engine -T dedalo bun run scripts/install.ts --request-stdin`,
					exit: 1,
					stderr: 'x',
				},
				{
					match: `${compose} run --rm -T --no-deps dedalo bun run scripts/install.ts --status --json`,
					after: `${compose} run --rm --name dedalo-install-engine -T dedalo bun run scripts/install.ts --request-stdin`,
					stdout: `${JSON.stringify(FAILED)}\n`,
				},
			]);
			const { plan, request } = planOf(RAW);
			const failed = await runHost(host, request);
			expect(failed.outcome.failedStep).toBe('stack_engine');
			const run = await runHost(host, laterRequest('abort', plan, plan.answers.db_database));
			const removed = loggedCommands(host.root)
				.filter((line) => line.includes(' volume rm '))
				.join('\n');
			expect(run.transcript.lines.join('\n')).toContain('volumes KEPT');
			expect(removed).not.toContain('dedalo_media');
			expect(removed.includes('dedalo_pgdata')).toBe(!databaseKept);
		}
	});
});

describe('the runner', () => {
	test('a file is the command’s stdin, whole', async () => {
		const runner = systemRunner({ children: new Set(), redactions: () => [] });
		const big = join(scratch, 'big');
		writeFileSync(big, 'z'.repeat(3_000_000));
		const file = openSync(big, 'r');
		const run = await runner.run({ argv: ['/usr/bin/wc', '-c'], stdinFd: file });
		closeSync(file);
		expect(run.stdout.trim()).toBe('3000000');
	});
});

/**
 * ROOT'S AGENT RUNTIME COPY (owner ruling 2026-12-16, RCZ-057) — src/provision/agent_runtime.ts,
 * plan.ts planAgentRuntime, render/unit_agent.ts + render/unit_v2.ts.
 *
 * THE COPY RUNS ALONE: the file set derived from THIS package (runtimeFileSet over a real walk) is
 * copied into an OS scratch directory (no node_modules above it) with an empty bunfig, and the
 * agent is BOOTED from it exactly as the unit's command line does — /health answers. The control
 * leg drops one production dependency from the same copy and the boot fails: the gate can fail.
 *
 * THE UNIT CENSUS (outcome, every committed example declaration + the home layouts): no rendered
 * systemd unit, of ANY account, runs a program, a working directory or an asserted executable under
 * agent_dir, equal to bun_bin, or under a home tree. Named exemption: the v2 units' release tree
 * (the ruling keeps v2 on its RELEASE tree; only its Bun moved).
 *
 * THE PLAN: installed when absent or another digest, never when the same — into a FRESH version
 * directory, `current` switched to it after (finding 7); what the switch leaves removed in the tail,
 * after the restarts; the agent restarted after a reinstall, v2 only when the copied Bun changes; a
 * source that cannot make a copy, or a `current` that is not root's switch, refused.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	copyFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { scratchDir } from '../../../test/helpers/scratch_dir';
import { ENV_FILE_VAR } from '../src/config';
import {
	AGENT_RUNTIME_CURRENT,
	AGENT_RUNTIME_ENTRY,
	AGENT_RUNTIME_SWITCH_TEMP,
	agentRuntimeDecision,
	digestOfFileHashes,
	manifestDependencies,
	type RuntimeLinkFacts,
	type RuntimeTreeEntry,
	renderAgentRuntimeVersion,
	runtimeBun,
	runtimeFileSet,
	runtimeLinkVerdict,
	runtimeRemovals,
} from '../src/provision/agent_runtime';
import { apply, TEMP_SUFFIX } from '../src/provision/apply';
import { rendererDigest } from '../src/provision/host_map_renderer';
import {
	type AgentLayout,
	derive,
	HOME_TREES,
	type HostDeclaration,
} from '../src/provision/layout';
import {
	type Action,
	type HostState,
	PlanRefused,
	plan,
	RENDERERS,
	type RuntimeInstallAction,
	renderAll,
} from '../src/provision/plan';
import { PENDING_FACTS } from '../src/provision/render/types';
import { parseDeclaration } from '../src/provision/schema';
import { BASE_PATH } from '../src/router';
import { freshScratch, resetInstance } from './fixtures/instance';
import { tlsDeclaration, unixDeclaration } from './fixtures/provision_declaration';
import { FakeHost } from './support/provision_fake_host';

const PACKAGE = join(import.meta.dir, '..');
const D1 = '1'.repeat(64);
const D2 = '2'.repeat(64);

/* ── the file set ─────────────────────────────────────────────────────────────────── */

const e = (rel: string, type: RuntimeTreeEntry['type'] = 'file'): RuntimeTreeEntry => ({
	rel,
	type,
});
const dirs = (...rels: string[]) => rels.map((rel) => e(rel, 'dir'));

/** A checkout: code, manifest, a dependency with its own dependency, and what must never be copied. */
function checkout(): RuntimeTreeEntry[] {
	return [
		e('', 'dir'),
		...dirs(
			'src',
			'src/routes',
			'node_modules',
			'node_modules/a',
			'node_modules/@s',
			'node_modules/@s/b',
			'node_modules/typescript',
			'tests',
			'deploy',
		),
		e('package.json'),
		e('src/index.ts'),
		e('src/routes/status.ts'),
		e('node_modules/a/package.json'),
		e('node_modules/a/index.js'),
		e('node_modules/@s/b/package.json'),
		e('node_modules/@s/b/index.js'),
		e('node_modules/typescript/package.json'),
		e('tests/x.test.ts'),
		e('.env.test'),
		e('bunfig.toml'),
		e('deploy/install.sh'),
	];
}

const MANIFESTS: Readonly<Record<string, string>> = {
	'package.json': JSON.stringify({
		dependencies: { a: '^1' },
		devDependencies: { typescript: '^7' },
	}),
	'node_modules/a/package.json': JSON.stringify({ dependencies: { '@s/b': '^1' } }),
	'node_modules/@s/b/package.json': '{}',
};
const read = (rel: string) => MANIFESTS[rel] ?? null;

describe('runtimeFileSet: derived from the manifest and the tree, never listed by hand', () => {
	test('src/ whole, package.json, the production dependencies transitively — no test, dev or install material', () => {
		expect(runtimeFileSet(checkout(), read)).toEqual({
			files: [
				'node_modules/@s/b/index.js',
				'node_modules/@s/b/package.json',
				'node_modules/a/index.js',
				'node_modules/a/package.json',
				'package.json',
				'src/index.ts',
				'src/routes/status.ts',
			],
			problems: [],
		});
	});

	test('a link or special file on the way is a problem (never skipped); so is a dependency that is missing or a link', () => {
		const linked = [
			...checkout().filter((x) => x.rel !== 'src/index.ts'),
			e('src/index.ts', 'symlink'),
		];
		expect(runtimeFileSet(linked, read).problems).toEqual([
			"'src/index.ts' is a symlink (the copy takes regular files only)",
		]);
		const missing = checkout().filter((x) => !x.rel.startsWith('node_modules/@s'));
		expect(runtimeFileSet(missing, read).problems).toEqual(["'node_modules/@s' is missing"]);
		const dirLink = [
			...checkout().filter((x) => x.rel !== 'node_modules/a'),
			e('node_modules/a', 'symlink'),
		];
		expect(runtimeFileSet(dirLink, read).problems).toContain(
			"'node_modules/a' is a symlink, not a real directory",
		);
	});

	test('no manifest: said once; a manifest naming no package name is refused', () => {
		expect(
			runtimeFileSet(
				checkout().filter((x) => x.rel !== 'package.json'),
				read,
			).problems,
		).toEqual(["'package.json' is missing"]);
		const bad = (rel: string) =>
			rel === 'package.json' ? JSON.stringify({ dependencies: { '../x': '1' } }) : read(rel);
		expect(runtimeFileSet(checkout(), bad).problems).toEqual([
			"'package.json' names a dependency '../x' that is no package name",
		]);
	});

	test('manifestDependencies: unreadable, not JSON, no dependencies, dependencies not an object', () => {
		expect(manifestDependencies(null, 'p')).toEqual({ names: [], problem: "'p' cannot be read" });
		expect(manifestDependencies('{', 'p')).toEqual({ names: [], problem: "'p' is not JSON" });
		expect(manifestDependencies('{}', 'p')).toEqual({ names: [], problem: null });
		expect(manifestDependencies('{"dependencies":["zod"]}', 'p')).toEqual({
			names: [],
			problem: "'p' dependencies is not an object",
		});
		expect(manifestDependencies('{"dependencies":{"zod":"^4","@s/b":"1"}}', 'p')).toEqual({
			names: ['@s/b', 'zod'],
			problem: null,
		});
		const dirAsManifest = [
			...checkout().filter((x) => x.rel !== 'package.json'),
			e('package.json', 'dir'),
		];
		expect(runtimeFileSet(dirAsManifest, read).problems).toEqual([
			"'package.json' is a dir, not a regular file",
		]);
	});

	test('runtimeRemovals: every entry of the instance runtime directory but `current` and the versions kept', () => {
		const entries = [
			{ name: 'current', type: 'symlink' },
			{ name: D2, type: 'dir' },
			{ name: D1, type: 'dir' },
			{ name: 'bun', type: 'file' },
		] as const;
		expect(runtimeRemovals(entries, new Set([D1])).map((entry) => entry.name)).toEqual([D2, 'bun']);
		expect(runtimeRemovals(entries, new Set()).map((entry) => entry.name)).toEqual([D1, D2, 'bun']);
	});

	// Review round 3 #0/#4: two spellings tied to the door they stand for — the switch's temp link is
	// `current` + apply's TEMP_SUFFIX; the install's digest of what it wrote is rendererDigest's value.
	test("the switch temp is hostIo.switchLink's; digestOfFileHashes is rendererDigest from per-file sha256", () => {
		expect(AGENT_RUNTIME_SWITCH_TEMP).toBe(`${AGENT_RUNTIME_CURRENT}${TEMP_SUFFIX}`);
		const files = [
			{ path: 'src/z.ts', bytes: new TextEncoder().encode('z\n') },
			{ path: 'bun', bytes: new Uint8Array([0, 1, 2, 255]) },
			{ path: 'package.json', bytes: new Uint8Array() },
		];
		const hashes = files.map((file) => ({
			path: file.path,
			sha256: createHash('sha256').update(file.bytes).digest('hex'),
		}));
		expect(digestOfFileHashes(hashes)).toBe(rendererDigest(files));
		expect(digestOfFileHashes(hashes.slice(1))).not.toBe(rendererDigest(files));
	});

	// Finding 7: `current` is root's switch — or refused, never replaced on a guess (only root writes there).
	test("runtimeLinkVerdict: absent, root's link to a judged version directory, or a problem naming why", () => {
		const LINK = '/var/lib/x/runtime/test/current';
		const good: RuntimeLinkFacts = {
			type: 'symlink',
			uid: 0,
			text: D1,
			named: { type: 'dir', uid: 0, mode: 0o755 },
		};
		expect(runtimeLinkVerdict(LINK, null, 0)).toEqual({ active: null, problem: null });
		expect(runtimeLinkVerdict(LINK, good, 0)).toEqual({ active: D1, problem: null });
		expect(runtimeLinkVerdict(LINK, { ...good, uid: 7 }, 7).active).toBe(D1); // the host's own root uid
		const problems: [Partial<RuntimeLinkFacts>, string][] = [
			[{ type: 'dir', text: null }, 'is a dir, not the link root switches'],
			[{ uid: 1000 }, 'is owned by uid 1000, not root'],
			[{ text: '../elsewhere' }, "names '../elsewhere', not a version directory beside it"],
			[
				{ named: null },
				`names '${D1}', which is not a root-owned directory closed to group and others`,
			],
			[{ named: { type: 'symlink', uid: 0, mode: 0o777 } }, 'which is not a root-owned directory'],
			[{ named: { type: 'dir', uid: 1000, mode: 0o755 } }, 'which is not a root-owned directory'],
			[{ named: { type: 'dir', uid: 0, mode: 0o775 } }, 'which is not a root-owned directory'],
		];
		for (const [over, says] of problems) {
			const verdict = runtimeLinkVerdict(LINK, { ...good, ...over }, 0);
			expect(verdict.active).toBeNull();
			expect(verdict.problem).toContain(
				`root's agent runtime copy: its link '${LINK}' ${says}`.slice(0, 60),
			);
			expect(verdict.problem).toContain(says);
			expect(verdict.problem).toEndWith(
				'remove /var/lib/x/runtime/test as root (the next provision apply rebuilds it)',
			);
		}
	});

	test('agentRuntimeDecision: absent, another digest, the same', () => {
		expect(agentRuntimeDecision(null, D1)).toEqual({ install: true, why: 'absent' });
		expect(agentRuntimeDecision('not json', D1)).toEqual({ install: true, why: 'absent' });
		expect(agentRuntimeDecision(renderAgentRuntimeVersion(D2, 'test'), D1)).toEqual({
			install: true,
			why: 'digest',
		});
		expect(agentRuntimeDecision(renderAgentRuntimeVersion(D1, 'test'), D1)).toEqual({
			install: false,
			why: 'same',
		});
	});
});

/* ── the copy boots alone ─────────────────────────────────────────────────────────── */

/** THIS package's tree as lstat entries (the production observer's shape: apply.ts walkAgentTree). */
function walk(root: string, rel = '', out: RuntimeTreeEntry[] = []): RuntimeTreeEntry[] {
	const stats = lstatSync(join(root, rel));
	const type = stats.isSymbolicLink()
		? 'symlink'
		: stats.isDirectory()
			? 'dir'
			: stats.isFile()
				? 'file'
				: 'other';
	out.push({ rel, type });
	if (type !== 'dir' || rel === '.test-tmp' || rel === '.git') return out;
	for (const name of readdirSync(join(root, rel)).sort())
		walk(root, rel === '' ? name : `${rel}/${name}`, out);
	return out;
}

describe('the copy runs from the derived file set alone (no node_modules above it, no bunfig, no .env.test)', () => {
	let files: readonly string[] = [];
	beforeAll(() => {
		const set = runtimeFileSet(walk(PACKAGE), (rel) => {
			try {
				return readFileSync(join(PACKAGE, rel), 'utf8');
			} catch {
				return null;
			}
		});
		expect(set.problems).toEqual([]);
		files = set.files;
		expect(files).toContain('node_modules/zod/package.json');
		expect(
			files.some(
				(f) =>
					f.startsWith('tests/') ||
					f === '.env.test' ||
					f === 'bunfig.toml' ||
					f.startsWith('node_modules/typescript/'),
			),
		).toBe(false);
	});

	/** A copy of `files` in an OS scratch directory, as apply's runtime-install lays it out. */
	const copyOf = (subset: readonly string[]): string => {
		const dir = scratchDir('dd_agent_runtime_copy', { realpath: true });
		for (const rel of subset) {
			mkdirSync(dirname(join(dir, rel)), { recursive: true });
			copyFileSync(join(PACKAGE, rel), join(dir, rel));
		}
		writeFileSync(join(dir, 'empty.bunfig.toml'), '');
		return dir;
	};

	/** The run's env file with every relative path made absolute (the copy is not the checkout). */
	async function envFile(): Promise<string> {
		const run = process.env[ENV_FILE_VAR] as string;
		const text = readFileSync(run, 'utf8').replaceAll('=./', `=${dirname(run)}/`);
		const file = join(await freshScratch('rtenv'), 'agent.env');
		writeFileSync(file, text);
		return file;
	}

	/** The agent unit's command line, with the suite's Bun in place of the copy's (the same binary). */
	function boot(dir: string, env: string) {
		return Bun.spawn(
			[
				process.execPath,
				'--no-env-file',
				'--no-install',
				`--config=${join(dir, 'empty.bunfig.toml')}`,
				join(dir, AGENT_RUNTIME_ENTRY),
			],
			{
				cwd: dir,
				env: { [ENV_FILE_VAR]: env, PATH: '/usr/bin:/bin' },
				stdout: 'ignore',
				stderr: 'pipe',
			},
		);
	}

	test('boots and serves /health; SIGTERM drains it', async () => {
		await resetInstance();
		const env = await envFile();
		const socket = /^SOCKET_PATH=(.*)$/m.exec(readFileSync(env, 'utf8'))?.[1] as string;
		const dir = copyOf(files);
		const child = boot(dir, env);
		try {
			let status = 0;
			for (let i = 0; i < 100 && status !== 200 && child.exitCode === null; i++) {
				try {
					status = (await fetch(`http://localhost${BASE_PATH}/health`, { unix: socket })).status;
				} catch {
					await Bun.sleep(50);
				}
			}
			if (status !== 200)
				throw new Error(`the copy did not boot: ${await new Response(child.stderr).text()}`);
			child.kill('SIGTERM');
			expect(await child.exited).toBe(0);
		} finally {
			if (child.exitCode === null) child.kill('SIGKILL');
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);

	test('control: the same copy without its production dependency does not boot (the gate can fail)', async () => {
		const env = await envFile();
		const dir = copyOf(files.filter((f) => !f.startsWith('node_modules/zod/')));
		try {
			const child = boot(dir, env);
			expect(await child.exited).not.toBe(0);
			expect(await new Response(child.stderr).text()).toContain('zod');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);
});

/* ── the unit census ──────────────────────────────────────────────────────────────── */

const EXAMPLES = join(PACKAGE, 'deploy', 'examples');
const HOME = '/home/museum.example.org';

function homeDecl(extra: Partial<HostDeclaration> = {}): HostDeclaration {
	return {
		...unixDeclaration(),
		agent_dir: `${HOME}/host_agent`,
		state_root: `${HOME}/dedalo`,
		bun_bin: `${HOME}/.bun/bin/bun`,
		site: { domain: 'museum.example.org', fpm: { flavor: 'debian', version: '8.2' } },
		...extra,
	};
}

/** Every committed example (EL ones render their real apachectl) and the home layouts. */
function layouts(): Array<readonly [string, AgentLayout]> {
	const examples = readdirSync(EXAMPLES)
		.filter((name) => name.endsWith('.example.json'))
		.sort()
		.map((name) => {
			const source = join(EXAMPLES, name);
			const options = name.includes('_el')
				? { isRealFile: (path: string) => path === '/usr/sbin/apachectl' }
				: {};
			return [
				name,
				parseDeclaration(JSON.parse(readFileSync(source, 'utf8')), source, options).layout,
			] as const;
		});
	return [
		...examples,
		['tls', derive(tlsDeclaration())],
		['home layout (apache)', derive(homeDecl())],
		[
			'home layout (nginx conf_d)',
			derive(homeDecl({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } })),
		],
	];
}

const EXEC_LINE =
	/^(Exec[A-Za-z]*|AssertFileIsExecutable|AssertPathIsDirectory|WorkingDirectory)=[-@+!:]*(.*)$/;

/** Each unit's absolute paths on the lines that decide WHAT RUNS (`--config=<p>` included). */
function unitPaths(body: string): string[] {
	const paths: string[] = [];
	for (const line of body.split('\n')) {
		const match = EXEC_LINE.exec(line);
		if (match === null) continue;
		for (const word of (match[2] ?? '').split(/\s+/)) {
			const path = word.replace(/^--[a-z-]+=/, '');
			if (path.startsWith('/')) paths.push(path);
		}
	}
	return paths;
}

/**
 * The named exemptions: v2 runs its RELEASE tree (the ruling: only its Bun moved); the rotate
 * unit's `--audit-dir` is DATA it rotates, not code (the rotator census's own exemption).
 */
function exempt(layout: AgentLayout, unitPath: string, path: string): boolean {
	const v2 =
		unitPath.endsWith(`/${layout.v2.unit}.service`) ||
		unitPath.includes(`/${layout.v2.unit}-scratch@`);
	if (v2 && path.startsWith(`${layout.state.apis.v2.root}/`)) return true;
	return unitPath.endsWith('-audit-rotate.service') && path === layout.state.audit;
}

/** THE CENSUS (one function: the layout legs and the planted control both run it). */
function unitViolations(
	layout: AgentLayout,
	artifacts = renderAll(layout, PENDING_FACTS, RENDERERS),
): string[] {
	const out: string[] = [];
	for (const art of artifacts) {
		if (!/^\[Service\]$/m.test(art.body)) continue;
		const paths = unitPaths(art.body);
		if (paths.length === 0) out.push(`${art.path}: no path seen (the parse went blind)`);
		for (const path of paths) {
			if (exempt(layout, art.path, path)) continue;
			const bad =
				path === layout.agentDir ||
				path.startsWith(`${layout.agentDir}/`) ||
				path === layout.bunBin ||
				HOME_TREES.test(path);
			if (bad) out.push(`${art.path}: ${path}`);
		}
	}
	return out;
}

describe('the unit census (RCZ-057): no unit runs agent_dir, bun_bin or a home', () => {
	for (const [name, layout] of layouts()) {
		test(name, () => {
			const artifacts = renderAll(layout, PENDING_FACTS, RENDERERS);
			// anti-vacuity: the agent unit and the v2 unit are in the census, and run the copy's Bun.
			const agent = artifacts.find((a) => a.path.endsWith(`/${layout.agentUnitName}.service`));
			const v2 = artifacts.find((a) => a.path.endsWith(`/${layout.v2.unit}.service`));
			expect(unitPaths(agent?.body ?? '')).toContain(runtimeBun(layout));
			expect(unitPaths(v2?.body ?? '')).toContain(runtimeBun(layout));
			expect(unitViolations(layout, artifacts)).toEqual([]);
		});
	}

	test('control: the agent unit as it was (bun_bin running agent_dir) and a v2 unit on bun_bin are named', () => {
		const layout = derive(homeDecl());
		const artifacts = renderAll(layout, PENDING_FACTS, RENDERERS).map((art) => {
			if (art.path.endsWith(`/${layout.agentUnitName}.service`)) {
				const body = art.body
					.replace(/^WorkingDirectory=.*$/m, `WorkingDirectory=${layout.agentDir}`)
					.replace(
						/^ExecStart=.*$/m,
						`ExecStart=${layout.bunBin} run ${layout.agentDir}/src/index.ts`,
					);
				return { ...art, body };
			}
			if (art.path.endsWith(`/${layout.v2.unit}.service`))
				return { ...art, body: art.body.replaceAll(runtimeBun(layout), layout.bunBin) };
			return art;
		});
		const found = unitViolations(layout, artifacts);
		expect(found).toContain(`${layout.agentUnitPath}: ${layout.agentDir}`);
		expect(found).toContain(`${layout.agentUnitPath}: ${layout.bunBin}`);
		expect(found).toContain(`${layout.agentUnitPath}: ${layout.agentDir}/src/index.ts`);
		expect(found).toContain(`${layout.v2UnitPath}: ${layout.bunBin}`);
	});
});

/* ── the plan ─────────────────────────────────────────────────────────────────────── */

type Runtime = NonNullable<HostState['agentRuntime']>;
const runtime = (over: Partial<Runtime> = {}): Runtime => ({
	installed: null,
	files: ['package.json', 'src/index.ts', 'src/routes/status.ts'],
	problems: [],
	ownDigest: D1,
	bunCurrent: null,
	active: null,
	linkProblem: null,
	entries: [],
	...over,
});
/** A host whose `current` names version D2 (whole, VERSION D2): what a converged earlier apply left. */
const servingD2 = (over: Partial<Runtime> = {}): Runtime =>
	runtime({
		installed: renderAgentRuntimeVersion(D2, 'test'),
		active: D2,
		bunCurrent: true,
		entries: [
			{ name: 'current', type: 'symlink' },
			{ name: D2, type: 'dir' },
		],
		...over,
	});

function refusalsOf(l: AgentLayout, state: HostState): readonly string[] {
	try {
		plan(l, state);
	} catch (error) {
		if (error instanceof PlanRefused) return error.reasons;
		throw error;
	}
	return [];
}

describe("plan: root's agent runtime copy", () => {
	const l = derive(unixDeclaration());
	/** A converged host (its agent and v2 units running): only this copy's effects restart anything. */
	const running = (): HostState => {
		const host = new FakeHost(l);
		const report = apply(plan(l, host.state()), host);
		if (!report.ok) throw new Error(`fixture apply failed: ${report.failure?.detail}`);
		// v2 is started by the agent's first deploy, never by provision: here it runs.
		host.units.set(l.v2.unit, { enabled: true, active: true });
		const state = host.state();
		expect(plan(l, state)).toEqual([]);
		for (const unit of [l.agentUnitName, l.v2.unit])
			expect(state.units.get(unit)?.active).toBe(true);
		return state;
	};
	const installs = (state: HostState) =>
		plan(l, state).filter((a) => a.op === 'runtime-install') as RuntimeInstallAction[];
	const restarts = (state: HostState) =>
		plan(l, state)
			.filter((a) => a.op === 'restart')
			.map((a) => (a as { unit: string }).unit);
	/** The removals of the instance runtime directory, in plan order: [op, path, resume?]. */
	const removals = (actions: readonly Action[]) =>
		actions
			.filter(
				(a): a is Extract<Action, { op: 'remove' | 'remove-leftover' | 'remove-tree' }> =>
					a.op === 'remove' || a.op === 'remove-leftover' || a.op === 'remove-tree',
			)
			.filter((a) => a.path.startsWith(`${l.agentRuntimeRoot}/`))
			.map((a) => (a.op === 'remove-tree' ? [a.op, a.path, a.resume] : [a.op, a.path]));

	test('absent → a fresh version directory named by the digest, VERSION naming it, then `current` switched to it', () => {
		const [install, ...rest] = installs({ ...running(), agentRuntime: runtime() });
		expect(rest).toEqual([]);
		expect(install).toMatchObject({
			root: l.agentRuntimeRoot,
			dir: join(l.agentRuntimeRoot, D1),
			link: l.agentRuntimeDir,
			clear: false,
			sourceDir: l.agentDir,
			bun: l.bunBin,
			why: 'absent',
		});
		expect(l.agentRuntimeDir).toBe(join(l.agentRuntimeRoot, 'current'));
		expect(install?.files).toEqual(['package.json', 'src/index.ts', 'src/routes/status.ts']);
		expect(install?.subdirs).toEqual(['src', 'src/routes']); // every one: the directory is fresh
		expect(JSON.parse(install?.versionBody ?? '{}')).toEqual({
			digest: D1,
			from: l.instance,
			grammar: 1,
		});
	});

	test('the same digest → nothing; a code change → the new version, the agent restarted (v2 not: its Bun is the same bytes), the previous version removed AFTER the restarts', () => {
		expect(plan(l, { ...running(), agentRuntime: servingD2({ ownDigest: D2 }) })).toEqual([]);
		const code = { ...running(), agentRuntime: servingD2() };
		expect(installs(code).map((a) => [a.why, a.dir])).toEqual([
			['digest', join(l.agentRuntimeRoot, D1)],
		]);
		expect(restarts(code)).toEqual([l.agentUnitName]);
		const actions = plan(l, code);
		expect(removals(actions)).toEqual([['remove-tree', join(l.agentRuntimeRoot, D2), false]]);
		const ops = actions.map((a) => a.op);
		expect(ops.indexOf('runtime-install')).toBeLessThan(ops.indexOf('restart'));
		expect(ops.indexOf('restart')).toBeLessThan(ops.indexOf('remove-tree'));
	});

	test('a first install puts the copy in place BEFORE any file that names its Bun (RDA-619)', () => {
		const actions = plan(l, { ...new FakeHost(l).state(), agentRuntime: runtime() });
		const names = actions.findIndex(
			(a) =>
				a.op === 'write' &&
				a.content.source === 'literal' &&
				a.content.body.includes(runtimeBun(l)),
		);
		expect(names).toBeGreaterThan(-1);
		const install = actions.findIndex((a) => a.op === 'runtime-install');
		expect(install).toBeGreaterThan(-1);
		expect(install).toBeLessThan(names);
	});

	test('a new Bun → reinstalled, the agent AND v2 restarted (both exec the copy)', () => {
		const bun = { ...running(), agentRuntime: servingD2({ bunCurrent: false }) };
		expect(restarts(bun)).toEqual([l.agentUnitName, l.v2.unit]);
	});

	test('a half-made directory of the digest installed now (an apply stopped before its switch) is cleared by the install itself', () => {
		const left = {
			...running(),
			agentRuntime: servingD2({
				entries: [
					{ name: 'current', type: 'symlink' },
					{ name: D2, type: 'dir' },
					{ name: D1, type: 'dir' },
				],
			}),
		};
		expect(installs(left).map((a) => [a.dir, a.clear])).toEqual([
			[join(l.agentRuntimeRoot, D1), true],
		]);
		expect(removals(plan(l, left))).toEqual([['remove-tree', join(l.agentRuntimeRoot, D2), false]]);
		// A non-directory at that name is removed first, then the version made.
		const file = {
			...running(),
			agentRuntime: servingD2({
				entries: [
					{ name: 'current', type: 'symlink' },
					{ name: D2, type: 'dir' },
					{ name: D1, type: 'file' },
				],
			}),
		};
		const ops = plan(l, file).filter(
			(a): a is Extract<Action, { op: 'remove' | 'runtime-install' }> =>
				a.op === 'runtime-install' ||
				(a.op === 'remove' && a.path === join(l.agentRuntimeRoot, D1)),
		);
		expect(ops.map((a) => [a.op, a.op === 'runtime-install' ? a.clear : a.path])).toEqual([
			['remove', join(l.agentRuntimeRoot, D1)],
			['runtime-install', false],
		]);
	});

	// Final review #8/#9: the clear renames `<digest>` onto `<digest>.dedalo-provision.retired` — so a
	// retirement of that very name cut short earlier (a second interruption) is the INSTALL's to finish,
	// before its rename, in the same step; never the tail's (which runs after the install, too late).
	// A non-directory at that name is removed before the install. Other leftovers keep their order.
	test('a cut-short retirement of the digest installed now is finished by the install, before its clear — never left to the tail', () => {
		const RETIRED = `${D1}.dedalo-provision.retired`;
		const both = (type: 'dir' | 'file') => ({
			...running(),
			agentRuntime: servingD2({
				entries: [
					{ name: 'current', type: 'symlink' },
					{ name: D2, type: 'dir' },
					{ name: D1, type: 'dir' },
					{ name: RETIRED, type },
				],
			}),
		});
		expect(installs(both('dir')).map((a) => [a.clear, a.resumeRetired])).toEqual([[true, true]]);
		expect(removals(plan(l, both('dir')))).toEqual([
			['remove-tree', join(l.agentRuntimeRoot, D2), false],
		]);
		const file = plan(l, both('file'));
		expect(installs(both('file')).map((a) => [a.clear, a.resumeRetired])).toEqual([[true, false]]);
		const ops = file.filter(
			(a): a is Extract<Action, { op: 'remove' | 'runtime-install' }> =>
				a.op === 'remove' || a.op === 'runtime-install',
		);
		expect(ops.map((a) => (a.op === 'remove' ? a.path : a.op))).toEqual([
			join(l.agentRuntimeRoot, RETIRED),
			'runtime-install',
		]);
		// Nothing installed now: the retirement is the tail's, resumed first (the version it held is gone).
		const idle = {
			...running(),
			agentRuntime: servingD2({
				ownDigest: D2,
				entries: [
					{ name: 'current', type: 'symlink' },
					{ name: D2, type: 'dir' },
					{ name: RETIRED, type: 'dir' },
				],
			}),
		};
		expect(removals(plan(l, idle))).toEqual([['remove-tree', join(l.agentRuntimeRoot, D1), true]]);
	});

	test("a version left beside the serving one, nothing to install: removed in the tail, and both units restarted (an earlier switch's follow-through did not run)", () => {
		const state = {
			...running(),
			agentRuntime: servingD2({
				ownDigest: D2,
				entries: [
					{ name: 'current', type: 'symlink' },
					{ name: D2, type: 'dir' },
					{ name: D1, type: 'dir' },
				],
			}),
		};
		expect(installs(state)).toEqual([]);
		expect(removals(plan(l, state))).toEqual([
			['remove-tree', join(l.agentRuntimeRoot, D1), false],
		]);
		expect(restarts(state)).toEqual([l.agentUnitName, l.v2.unit]);
	});

	// Coordinator review of the versioned copies, finding 0: a leftover FILE is removed in the tail too,
	// after daemon-reload and the restarts — a loaded unit may name a flat file until the reload.
	test('an earlier flat copy and an interrupted removal: files removed, then directories retired, after the restarts — the interrupted one resumed first', () => {
		const RETIRED = `${D2}.dedalo-provision.retired`;
		const entries = [
			{ name: 'bun', type: 'file' },
			{ name: 'src', type: 'dir' },
			{ name: D2, type: 'dir' },
			{ name: RETIRED, type: 'dir' },
			{ name: 'current.dedalo-provision.tmp', type: 'symlink' },
		] as const;
		const state = { ...running(), agentRuntime: runtime({ entries }) };
		// Installing: the switch clears its own temp link — never removed too (review round 3 #0).
		const planned = plan(l, state);
		expect(removals(planned)).toEqual([
			['remove-leftover', join(l.agentRuntimeRoot, 'bun')],
			['remove-tree', join(l.agentRuntimeRoot, D2), true],
			['remove-tree', join(l.agentRuntimeRoot, D2), false],
			['remove-tree', join(l.agentRuntimeRoot, 'src'), false],
		]);
		const lastRestart = planned.map((a) => a.op).lastIndexOf('restart');
		expect(lastRestart).toBeGreaterThan(-1);
		expect(planned.findIndex((a) => a.op === 'remove-leftover')).toBeGreaterThan(lastRestart);
		const resumed = planned.find((a) => a.op === 'remove-tree' && a.resume);
		expect(resumed).toMatchObject({ temp: join(l.agentRuntimeRoot, RETIRED) });
		// Nothing installed now: no switch will clear it — removed in the tail.
		const idle = {
			...running(),
			agentRuntime: servingD2({
				ownDigest: D2,
				entries: [
					{ name: 'current', type: 'symlink' },
					{ name: D2, type: 'dir' },
					{ name: 'current.dedalo-provision.tmp', type: 'symlink' },
				],
			}),
		};
		expect(removals(plan(l, idle))).toEqual([
			['remove-leftover', join(l.agentRuntimeRoot, 'current.dedalo-provision.tmp')],
		]);
	});

	test("refused: a `current` that is not root's switch; the serving digest's VERSION altered; a source that cannot make a copy, or be read whole", () => {
		const link = refusalsOf(l, {
			...running(),
			agentRuntime: runtime({ linkProblem: 'the link problem' }),
		});
		expect(link).toContain('the link problem');
		const altered = refusalsOf(l, {
			...running(),
			agentRuntime: servingD2({ ownDigest: D2, installed: null }),
		});
		expect(altered.join('\n')).toContain(
			`root's agent runtime copy '${join(l.agentRuntimeRoot, D2)}' serves now, and its VERSION does not name it`,
		);
		const problems = refusalsOf(l, {
			...running(),
			agentRuntime: runtime({ files: null, problems: ["'package.json' is missing"] }),
		});
		expect(problems.join('\n')).toContain(
			`root's agent runtime copy cannot be built from agent_dir '${l.agentDir}': 'package.json' is missing`,
		);
		const unread = refusalsOf(l, { ...running(), agentRuntime: runtime({ ownDigest: null }) });
		expect(unread.join('\n')).toContain(
			`root's agent runtime copy could not be read whole from agent_dir '${l.agentDir}'`,
		);
	});

	test('the copy lives under the host base, per instance, root 0755 — never under agent_dir or a home', () => {
		const home = derive(homeDecl());
		expect(home.agentRuntimeRoot).toBe(`${home.host.base}/runtime/${home.instance}`);
		expect(home.agentRuntimeDir).toBe(`${home.host.base}/runtime/${home.instance}/current`);
		expect(HOME_TREES.test(home.agentRuntimeDir)).toBe(false);
		const made = plan(l, new FakeHost(l).state())
			.filter((a) => a.op === 'mkdir')
			.map((a) => [(a as { path: string }).path, (a as { mode: number }).mode]);
		expect(made).toEqual(
			expect.arrayContaining([
				[l.host.agentRuntimeBase, 0o755],
				[l.agentRuntimeRoot, 0o755],
			]),
		);
		expect(made.map(([path]) => path)).not.toContain(l.agentRuntimeDir); // the link: made by the install's switch
	});
});

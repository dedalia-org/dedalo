/**
 * RCX-078 — THE ONE-MACHINE PUBLICATION-HOST VERB runs the agent's install ONLY from the verified,
 * root-owned release stage (host/production/publication_host_verb.ts): the release archive
 * install.sh checked against the PUBLISHED sha256 (its refusals — a mismatch, a missing sha, an
 * empty `--release` — are install_bootstrap_sh.test.ts's; this gate judges the verb that runs
 * after them, and the one-machine block that names it: publication_host_setup_native).
 *
 * Built here, never borrowed: a scratch stage `<root>/<64 hex>/tree` (owned by the test process,
 * which plays root's uid under the judge), a stand-in Bun and a stand-in install.sh that record
 * what they were given. The real bounded runner and the real terminal door run them.
 */

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicationHostCommand } from '../../src/config/units_refresh_command.ts';
import {
	AGENT_DEPS_INSTALL_ARGS,
	AGENT_DEPS_INSTALL_TIMEOUT_MS,
	AGENT_INSTALL_SH_REL,
	agentDepsCacheDir,
	type PublicationHostRequest,
	type PublicationHostVerbDeps,
	publicationHostVerb,
	realPublicationHostDeps,
	runPublicationHostCli,
	stagedInstallArgv,
	verbEnv,
} from '../../src/core/install/host/production/publication_host_verb.ts';
import type { RunRequest } from '../../src/core/install/host/runner.ts';
import {
	answersFromCliArgs,
	isHeadlessInvocation,
	PUBLICATION_HOST_ALONE_SENTENCE,
	PUBLICATION_HOST_FLAGS_SENTENCE,
	REFRESH_UNITS_ALONE_SENTENCE,
} from '../../src/core/install/install_plan.ts';
import {
	V2_DEPS_INSTALL_ARGS,
	V2_DEPS_INSTALL_TIMEOUT_MS,
} from '../../src/core/publication_host/api_bundles.ts';

// the real path: macOS's tmpdir is behind a link, and the judge refuses a stage reached through one
const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'dedalo_pubhost_verb_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SHA = 'ab'.repeat(32);
const REQUEST: PublicationHostRequest = {
	instance: 'museum_org',
	draft: '/root/museum_org.draft.json',
	pairName: null,
};

/** A verified-stage shape under a fresh stage root; the agent's files planted in its tree. */
function stage(opts: { agent?: boolean } = {}) {
	const stageRoot = mkdtempSync(join(scratch, 'stage_root_'));
	chmodSync(stageRoot, 0o755);
	const tree = join(stageRoot, SHA, 'tree');
	mkdirSync(tree, { recursive: true, mode: 0o755 });
	chmodSync(join(stageRoot, SHA), 0o755);
	chmodSync(tree, 0o755);
	const record = join(stageRoot, 'record');
	const agent = join(tree, 'publication', 'host_agent');
	if (opts.agent !== false) {
		mkdirSync(join(agent, 'deploy'), { recursive: true });
		mkdirSync(join(agent, 'node_modules', '.cache'), { recursive: true }); // stale: an earlier run
		writeFileSync(join(agent, 'package.json'), '{}\n');
		writeFileSync(
			join(tree, AGENT_INSTALL_SH_REL),
			`printf '%s\\n' "$0" "$*" "\${HTTPS_PROXY-}" "\${DEDALO_INSTALL_ROOT_PASSWORD-unset}" > '${record}.install'\nexit 5\n`,
		);
	}
	return { stageRoot, tree, agent, record };
}

/** A stand-in Bun: records cwd, args and its env, then answers `status`. */
function fakeBun(dir: string, record: string, status: number): string {
	const bun = join(dir, 'bun');
	writeFileSync(
		bun,
		`#!/bin/sh\nprintf '%s\\n' "$PWD" "$*" "\${HTTPS_PROXY-}" "\${DEDALO_INSTALL_ROOT_PASSWORD-unset}" "\${BUN_INSTALL_CACHE_DIR-unset}" > '${record}.bun'\n` +
			`[ -d node_modules ] && echo stale-left >> '${record}.bun'\nexit ${status}\n`,
		{ mode: 0o755 },
	);
	return bun;
}

/** Deps that record every call and run nothing (the refusal legs). */
function recordingDeps(over: Partial<PublicationHostVerbDeps> = {}) {
	const runs: RunRequest[] = [];
	const interactive: (readonly string[])[] = [];
	const notes: string[] = [];
	const deps: PublicationHostVerbDeps = {
		source: join(import.meta.dir, '..', '..'),
		stageRoot: join(scratch, 'no_stage_root'),
		stageUid: process.getuid?.() ?? 0,
		bun: '/nonexistent/bun',
		runner: {
			run: async (request) => {
				runs.push(request);
				return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
			},
		},
		env: {},
		interactive: async (argv) => {
			interactive.push(argv);
			return 0;
		},
		note: (line) => notes.push(line),
		...over,
	};
	return { deps, runs, interactive, notes };
}

const savedEnv = { ...process.env };
afterEach(() => {
	for (const key of ['HTTPS_PROXY', 'DEDALO_INSTALL_ROOT_PASSWORD', 'BUN_INSTALL_CACHE_DIR']) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

describe('the verb runs only from a verified stage (RCX-078)', () => {
	test("the work system's own tree (a checkout) is refused before anything runs", async () => {
		const { deps, runs, interactive } = recordingDeps();
		const refused = await publicationHostVerb(REQUEST, deps).catch((error: unknown) => error);
		// TYPED: the stage judge's code, under THIS verb's name (never --refresh-units')
		expect((refused as { code?: string }).code).toBe('install.state_conflict');
		expect((refused as Error).message).toMatch(
			/^--publication-host runs only from a release install\.sh verified and staged as root: .* is not a verified stage/,
		);
		expect({ runs: runs.length, interactive: interactive.length }).toEqual({
			runs: 0,
			interactive: 0,
		});
	});

	test('a stage writable by others is refused before anything runs', async () => {
		const s = stage();
		chmodSync(join(s.stageRoot, SHA), 0o777);
		const { deps, runs, interactive } = recordingDeps({ source: s.tree, stageRoot: s.stageRoot });
		await expect(publicationHostVerb(REQUEST, deps)).rejects.toThrow(/writable by others/);
		expect({ runs: runs.length, interactive: interactive.length }).toEqual({
			runs: 0,
			interactive: 0,
		});
	});

	test('a verified release without the agent is refused before anything runs', async () => {
		const s = stage({ agent: false });
		const { deps, runs, interactive } = recordingDeps({ source: s.tree, stageRoot: s.stageRoot });
		await expect(publicationHostVerb(REQUEST, deps)).rejects.toThrow(
			/carries no publication host agent/,
		);
		expect({ runs: runs.length, interactive: interactive.length }).toEqual({
			runs: 0,
			interactive: 0,
		});
	});

	test('the request grammar: every value reaches argv, so an option-shaped or odd value is refused first', async () => {
		for (const bad of [
			{ ...REQUEST, instance: '-x' },
			{ ...REQUEST, instance: 'Museum' },
			{ ...REQUEST, pairName: '--abort' },
			{ ...REQUEST, draft: 'museum_org.draft.json' },
			{ ...REQUEST, draft: '/root/x\nrm -rf /' },
		]) {
			const { deps, runs, interactive } = recordingDeps();
			await expect(publicationHostVerb(bad, deps), JSON.stringify(bad)).rejects.toThrow(
				/nothing was run/,
			);
			expect(runs.length + interactive.length).toBe(0);
		}
	});
});

describe('from a verified stage: the dependencies INTO the stage, bounded, then the STAGED install.sh', () => {
	test('end to end through the real runner and terminal door: argv, cwd, env allow-list, stale node_modules dropped, exit status passed on', async () => {
		const s = stage();
		const bun = fakeBun(s.stageRoot, s.record, 0);
		process.env.HTTPS_PROXY = 'http://proxy.test:3128';
		process.env.DEDALO_INSTALL_ROOT_PASSWORD = 'Zz-Root-Sentinel-078';
		process.env.BUN_INSTALL_CACHE_DIR = join(
			s.tree,
			'publication',
			'host_agent',
			'node_modules',
			'.cache',
		); // never obeyed
		const deps: PublicationHostVerbDeps = {
			...realPublicationHostDeps(null),
			source: s.tree,
			stageRoot: s.stageRoot,
			stageUid: process.getuid?.() ?? 0,
			bun,
		};
		const status = await publicationHostVerb({ ...REQUEST, pairName: 'museum_www' }, deps);
		expect(status).toBe(5); // install.sh's own exit status is the verb's
		const [bunCwd, bunArgs, bunProxy, bunSecret, bunCache, stale] = readFileSync(
			`${s.record}.bun`,
			'utf8',
		)
			.trimEnd()
			.split('\n');
		expect(bunCwd).toBe(s.agent);
		expect(bunArgs).toBe(AGENT_DEPS_INSTALL_ARGS.join(' '));
		expect(bunProxy).toBe('http://proxy.test:3128'); // the named keys reach the child
		expect(bunSecret).toBe('unset'); // nothing else of the live environment does
		// Bun's cache is install.sh's, beside the stage root: never the tree, never the environment's
		expect(bunCache).toBe(agentDepsCacheDir(s.stageRoot));
		expect(bunCache?.startsWith(s.tree)).toBe(false);
		expect(stale).toBeUndefined(); // node_modules was dropped before the install
		const [self, args, proxy, secret] = readFileSync(`${s.record}.install`, 'utf8')
			.trimEnd()
			.split('\n');
		expect(self).toBe(join(s.tree, AGENT_INSTALL_SH_REL)); // the STAGED script, never a tree's
		expect(args).toBe(
			`museum_org --source ${s.tree} --draft /root/museum_org.draft.json -- --pair-name museum_www`,
		);
		expect({ proxy, secret }).toEqual({ proxy: 'http://proxy.test:3128', secret: 'unset' });
	});

	test("a failed dependency install stops the verb: install.sh never runs, the output's tail is named", async () => {
		const s = stage();
		const { deps, interactive } = recordingDeps({
			source: s.tree,
			stageRoot: s.stageRoot,
			runner: {
				run: async () => ({
					exitCode: 1,
					stdout: '',
					stderr: 'error: GET https://registry.npmjs.org/zod - 403',
					timedOut: false,
				}),
			},
		});
		await expect(publicationHostVerb(REQUEST, deps)).rejects.toThrow(
			/did not install .* \(exit 1; .*\):\nerror: GET/s,
		);
		expect(interactive).toEqual([]);
	});

	// positive control of the recorder the refusal legs read as empty: a verified stage whose
	// dependencies install DOES reach the staged install.sh, once, and says which release it ran
	test('the recorder sees the staged install.sh once when the dependencies install', async () => {
		const s = stage();
		const { deps, runs, interactive, notes } = recordingDeps({
			source: s.tree,
			stageRoot: s.stageRoot,
		});
		expect(await publicationHostVerb(REQUEST, deps)).toBe(0);
		expect(runs).toHaveLength(1);
		expect(interactive).toHaveLength(1);
		expect(interactive[0]).toEqual(stagedInstallArgv(s.tree, REQUEST));
		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatch(/^from the verified release .* \(no build stamp\)$/);
	});

	test('the dependency install is bounded and carries only the verb env', async () => {
		const s = stage();
		const { deps, runs, notes } = recordingDeps({
			source: s.tree,
			stageRoot: s.stageRoot,
			bun: '/stage/bun',
			env: { TERM: 'xterm' },
		});
		await publicationHostVerb(REQUEST, deps);
		expect(runs).toEqual([
			{
				argv: ['/stage/bun', ...AGENT_DEPS_INSTALL_ARGS],
				cwd: s.agent,
				env: {
					TERM: 'xterm',
					BUN_INSTALL_CACHE_DIR: agentDepsCacheDir(s.stageRoot),
					BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
				},
				timeoutMs: AGENT_DEPS_INSTALL_TIMEOUT_MS,
			},
		]);
		// the operator reads which release the stage holds (no stamp in this scratch tree)
		expect(notes).toEqual([`from the verified release ${s.tree} (no build stamp)`]);
	});
});

describe('twins and spellings', () => {
	test("the dependency install is the kit builder's own (api_bundles.ts)", () => {
		expect(AGENT_DEPS_INSTALL_ARGS).toEqual(V2_DEPS_INSTALL_ARGS);
		expect(AGENT_DEPS_INSTALL_TIMEOUT_MS).toBe(V2_DEPS_INSTALL_TIMEOUT_MS);
	});

	test('verbEnv keeps the named keys only', () => {
		expect(
			verbEnv({
				HTTPS_PROXY: 'http://p',
				TERM: 'xterm',
				DEDALO_INSTALL_ROOT_PASSWORD: 's',
				PATH: '/x',
				HOME: '/h',
				EMPTY: '',
				BUN_INSTALL_CACHE_DIR: '/tree/node_modules/.cache',
			}),
		).toEqual({ HTTPS_PROXY: 'http://p', TERM: 'xterm' });
	});

	test('the staged argv without a pair name ends at the draft', () => {
		expect(stagedInstallArgv('/s', REQUEST)).toEqual([
			'/bin/sh',
			`/s/${AGENT_INSTALL_SH_REL}`,
			'museum_org',
			'--source',
			'/s',
			'--draft',
			'/root/museum_org.draft.json',
		]);
	});

	test('the bootstrap line: the release by "$URL"/"$SHA" (never filled in by the engine), the rule as its comment', () => {
		expect(publicationHostCommand('museum_org', '/root/museum_org.draft.json')).toBe(
			'sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --publication-host museum_org --draft /root/museum_org.draft.json  # `install.sh` is a copy you downloaded, never the one inside the instance folder.',
		);
		expect(
			publicationHostCommand('museum_org', '/root/museum_org.draft.json', 'museum_www'),
		).toContain('--draft /root/museum_org.draft.json --pair-name museum_www  # ');
	});

	test.if(process.getuid?.() !== 0)(
		'not root, no scratch seam: 77 and the bootstrap line, nothing run',
		async () => {
			const seam = process.env.DEDALO_INSTALL_HOST_ROOT;
			delete process.env.DEDALO_INSTALL_HOST_ROOT;
			try {
				let built = false;
				const code = await runPublicationHostCli(REQUEST, (s) => {
					built = true;
					return realPublicationHostDeps(s);
				});
				expect({ code, built }).toEqual({ code: 77, built: false });
			} finally {
				if (seam !== undefined) process.env.DEDALO_INSTALL_HOST_ROOT = seam;
			}
		},
	);
});

describe('the installer flags: the verb is alone (install_plan.ts answersFromCliArgs)', () => {
	test('--publication-host <i> --draft <file> [--pair-name <n>] parses clean and headless', () => {
		const plain = answersFromCliArgs([
			'--publication-host',
			'museum_org',
			'--draft',
			'/root/museum_org.draft.json',
		]);
		expect(plain.errors).toEqual([]);
		expect({ host: plain.publicationHost, draft: plain.draft, pair: plain.pairName }).toEqual({
			host: 'museum_org',
			draft: '/root/museum_org.draft.json',
			pair: undefined,
		});
		expect(isHeadlessInvocation(plain)).toBe(true);
		const named = answersFromCliArgs([
			'--publication-host',
			'museum_org',
			'--draft',
			'/root/museum_org.draft.json',
			'--pair-name',
			'museum_www',
		]);
		expect(named.errors).toEqual([]);
		expect(named.pairName).toBe('museum_www');
	});

	test('anything joined to it, or its own flags without it, is refused', () => {
		const verb = ['--publication-host', 'museum_org', '--draft', '/root/d.json'];
		for (const argv of [
			['--publication-host', 'museum_org'], // no --draft
			[...verb, '--route', 'production'],
			[...verb, '--refresh-units'],
			[...verb, '--allow-downgrade'],
			[...verb, '--resume'],
			[...verb, '--plan'],
			[...verb, '--db-name', 'x'],
		]) {
			expect(answersFromCliArgs(argv).errors, argv.join(' ')).toContain(
				PUBLICATION_HOST_ALONE_SENTENCE,
			);
		}
		for (const argv of [
			['--draft', '/root/d.json'],
			['--pair-name', 'museum_www'],
		]) {
			expect(answersFromCliArgs(argv).errors, argv.join(' ')).toContain(
				PUBLICATION_HOST_FLAGS_SENTENCE,
			);
		}
		// and the sibling verb still refuses it
		expect(
			answersFromCliArgs(['--route', 'production', '--instance', 'a', '--refresh-units', ...verb])
				.errors,
		).toContain(REFRESH_UNITS_ALONE_SENTENCE);
	});
});

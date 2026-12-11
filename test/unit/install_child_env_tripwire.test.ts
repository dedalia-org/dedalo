/**
 * RCY-183 — EVERY INSTALLER CHILD IS SPAWNED WITH AN EXPLICIT ENV.
 *
 * THE TRAP (measured, config/env.ts liveProcessEnv): Bun.spawn / Bun.spawnSync
 * WITHOUT `env` hand the child the process's ORIGINAL environ — a key removed
 * with `delete process.env[k]` still reaches it. The installer reads its secrets
 * (DEDALO_INSTALL_ROOT_PASSWORD, …_SMTP_PASSWORD, …_MYSQL_PASSWORD) from its
 * environment once and removes them (scripts/install_main.ts unsetProcessEnv),
 * so the claim "the root, SMTP and diffusion passwords reach no child" holds only
 * for a child given an explicit env. verify_dev_server's curl children had none:
 * every /health poll carried the root password in its /proc/<pid>/environ.
 *
 * TWO LEGS.
 *  1. OUTCOME — the curl child itself (dev_serve.ts Curl, the class the step
 *     uses): a driver LAUNCHED with sentinel secrets removes the root password
 *     as install_main does, then makes one request through a stand-in curl that
 *     reports its own environment. The child sees neither the removed root
 *     password nor the database password still in the live env; the control
 *     shows Bun's default spawn in the same driver WOULD pass the removed one
 *     (the trap is real, the gate is not vacuous).
 *  2. CENSUS — every Bun.spawn / Bun.spawnSync / bun or node:child_process spawn
 *     call under src/core/install/** and scripts/install*.ts passes an options
 *     object with an `env` property (an AST walk: a comment, a string or a
 *     spread is not an env). A site that cannot — a pass-through whose callers
 *     pass the env — is a NAMED exemption with its reason; a stale exemption
 *     (no such site, or the site now passes an env) is red.
 *
 * HONEST LIMITS: the census proves an env is PASSED, not what it holds (leg 1
 * and install_probe_child.test.ts measure that for the curl and probe children;
 * pg_exec's children are given the database password on purpose). A spawn
 * reached through a wrapper outside the scanned trees is not seen.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parse } from '@babel/parser';
import {
	type AstNode,
	literalSpecifier,
	nameOf,
	readsProperty,
	walkAst,
} from '../helpers/ast_walk.ts';
import { writePathSourceFiles } from '../helpers/write_path_corpus.ts';

const ROOT = join(import.meta.dir, '..', '..');
const scratchRoot = mkdtempSync(join(tmpdir(), 'dedalo_install_child_env_'));
afterAll(() => rmSync(scratchRoot, { recursive: true, force: true }));

// ── leg 1: the curl child's environment, measured ────────────────────────────

describe('install child env — the outcome (the dev-serve curl child)', () => {
	test('a curl child sees neither a removed DEDALO_INSTALL_ROOT_PASSWORD nor the live DB_PASSWORD (Bun default env would leak the first)', () => {
		const rootSentinel = 'Zz-RootSentinel-1183';
		const dbSentinel = 'Zz-DbSentinel-2183';
		const dir = mkdtempSync(join(scratchRoot, 'curl_'));
		// The stand-in curl: reports its own environment as the body, then the status line.
		const fakeCurl = join(dir, 'curl');
		writeFileSync(
			fakeCurl,
			'#!/bin/sh\nprintf \'%s|%s\\n200\' "${DEDALO_INSTALL_ROOT_PASSWORD-absent}" "${DB_PASSWORD-absent}"\n',
		);
		chmodSync(fakeCurl, 0o755);
		const driver = join(dir, 'driver.ts');
		writeFileSync(
			driver,
			[
				`import { unsetProcessEnv } from ${JSON.stringify(join(ROOT, 'src/config/env.ts'))};`,
				`import { Curl } from ${JSON.stringify(join(ROOT, 'src/core/install/dev_serve.ts'))};`,
				// As install_main does: the secret is read, then removed from process.env.
				"unsetProcessEnv(['DEDALO_INSTALL_ROOT_PASSWORD']);",
				`const answer = await new Curl(${JSON.stringify(fakeCurl)}, []).request('http://127.0.0.1:9/health');`,
				`const control = Bun.spawnSync([${JSON.stringify(fakeCurl)}], { stdin: 'ignore' }).stdout.toString();`,
				'console.log(JSON.stringify({ body: answer.body, status: answer.status, control }));',
			].join('\n'),
		);
		const proc = Bun.spawnSync([process.execPath, 'run', driver], {
			cwd: ROOT,
			env: { ...Bun.env, DEDALO_INSTALL_ROOT_PASSWORD: rootSentinel, DB_PASSWORD: dbSentinel },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
		const out = JSON.parse(proc.stdout.toString().trim().split('\n').at(-1) as string);
		// Anti-vacuity: the launch environ carried it, and Bun's default spawn still passes it.
		expect(out.control).toContain(rootSentinel);
		// The request ran through the stand-in (its status line parsed)…
		expect(out.status).toBe(200);
		// …and the child had neither secret.
		expect(out.body).toBe('absent|absent');
	}, 60000);
});

// ── leg 2: the census ────────────────────────────────────────────────────────

/** Where installer children are spawned (non-test TS): the registered write-path
 * corpus (census_derivation: a gate never chooses its own walk root), narrowed to the
 * installer — src/core/install/** and scripts/install*.ts. */
function scannedFiles(): string[] {
	return writePathSourceFiles().filter(
		(file) => file.startsWith('src/core/install/') || /^scripts\/install[^/]*\.ts$/.test(file),
	);
}

/**
 * Sites that do not pass an env literally, each with WHY that is sound — or, for a
 * file another lane owns, the fix it still needs (shrink-only: an entry whose
 * site now passes an env, or no longer exists, is red).
 * Key: `<repo path>#<enclosing function>`. Each entry pins HOW MANY env-less sites
 * its key covers (review: a key is a scope, so a second env-less spawn under an
 * exempt function or module would otherwise be absorbed).
 */
const EXEMPT_SITES: Readonly<Record<string, number>> = Object.freeze({
	'src/core/install/install_probe_client.ts#defaultSpawn': 1,
	'scripts/install_subpackages.ts#lockedSubpackageDirs': 1,
	'scripts/install_subpackages.ts#<module>': 1,
});
const EXEMPT: Readonly<Record<string, string>> = Object.freeze({
	'src/core/install/install_probe_client.ts#defaultSpawn':
		"a pass-through (Bun.spawn(argv, options)): its only caller, spawnChild, passes env: probeChildEnv(scratch) — measured by install_probe_child.test.ts ('a removed DEDALO_INSTALL_* secret reaches no probe child')",
	'scripts/install_subpackages.ts#lockedSubpackageDirs':
		'PENDING (Phase C P2, owned by another lane): the developer dependency installer (never the Dédalo installer; no installer secret in its env) runs git ls-files with the original environ — needs env: liveProcessEnv() (remove this entry with the fix)',
	'scripts/install_subpackages.ts#<module>':
		'PENDING (Phase C P2, owned by another lane): the same script runs bun install per sub-package with the original environ — needs env: liveProcessEnv() (remove this entry with the fix)',
});

/** The child-process modules whose spawn-family exports start a process. */
const CHILD_MODULES: ReadonlySet<string> = new Set(['bun', 'node:child_process', 'child_process']);
const SPAWN_NAMES: ReadonlySet<string> = new Set([
	'spawn',
	'spawnSync',
	'exec',
	'execSync',
	'execFile',
	'execFileSync',
	'fork',
]);

/** Local names bound to a spawn function, and namespace names bound to a child-process module. */
interface SpawnBindings {
	readonly functions: Set<string>;
	readonly namespaces: Set<string>;
}

function spawnBindings(program: AstNode): SpawnBindings {
	const bindings: SpawnBindings = { functions: new Set(), namespaces: new Set(['Bun']) };
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
		if (!CHILD_MODULES.has(literalSpecifier(statement.source) ?? '')) continue;
		for (const specifier of statement.specifiers as AstNode[]) {
			const local = nameOf(specifier.local);
			if (specifier.type === 'ImportNamespaceSpecifier') bindings.namespaces.add(local);
			if (specifier.type === 'ImportSpecifier' && SPAWN_NAMES.has(nameOf(specifier.imported))) {
				bindings.functions.add(local);
			}
		}
	}
	return bindings;
}

/** Is `call` (a CallExpression) a spawn of a child process? */
function isSpawnCall(call: AstNode, bindings: SpawnBindings): boolean {
	const callee = call.callee as AstNode;
	if (callee.type === 'Identifier') return bindings.functions.has(callee.name as string);
	if (callee.type !== 'MemberExpression') return false;
	const object = callee.object as AstNode;
	if (object.type !== 'Identifier' || !bindings.namespaces.has(object.name as string)) return false;
	return [...SPAWN_NAMES].some((name) => readsProperty(callee, name));
}

/** An object literal that names `env` itself (a spread or a computed key is not proof). */
function namesEnv(node: AstNode): boolean {
	if (node.type !== 'ObjectExpression') return false;
	return (node.properties as AstNode[]).some(
		(property) =>
			property.type === 'ObjectProperty' &&
			property.computed !== true &&
			nameOf(property.key) === 'env' &&
			!(
				(property.value as AstNode).type === 'Identifier' && nameOf(property.value) === 'undefined'
			),
	);
}

/** The nearest named function (declaration, method, or the variable an arrow/function is bound to). */
function enclosingName(ancestors: readonly AstNode[]): string {
	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const node = ancestors[index] as AstNode;
		if (node.type === 'FunctionDeclaration' && node.id) return nameOf(node.id);
		if (node.type === 'ClassMethod' || node.type === 'ObjectMethod') return nameOf(node.key);
		const bound = node.type === 'VariableDeclarator' ? node.init : node.value;
		const named = node.type === 'VariableDeclarator' ? node.id : node.key;
		const binds = ['VariableDeclarator', 'ObjectProperty', 'ClassProperty'].includes(node.type);
		if (binds && /Function/.test((bound as AstNode | undefined)?.type ?? '')) return nameOf(named);
	}
	return '<module>';
}

interface SpawnSite {
	readonly key: string;
	readonly line: number;
	readonly hasEnv: boolean;
}

/** Every spawn call in `source`, keyed by file and enclosing function. */
function spawnSites(file: string, source: string): SpawnSite[] {
	const program = parse(source, { sourceType: 'module', plugins: ['typescript'] })
		.program as unknown as AstNode;
	const bindings = spawnBindings(program);
	const sites: SpawnSite[] = [];
	walkAst(program, [], (node, ancestors) => {
		if (node.type !== 'CallExpression' || !isSpawnCall(node, bindings)) return;
		sites.push({
			key: `${file}#${enclosingName(ancestors)}`,
			line: (node.loc as { start: { line: number } }).start.line,
			hasEnv: (node.arguments as AstNode[]).some(namesEnv),
		});
	});
	return sites;
}

function census(): SpawnSite[] {
	return scannedFiles().flatMap((file) =>
		spawnSites(relative(ROOT, join(ROOT, file)), readFileSync(join(ROOT, file), 'utf8')),
	);
}

describe('install child env — the census (src/core/install/**, scripts/install*.ts)', () => {
	const sites = census();

	test('the census sees the installer spawn sites (anti-vacuity: the known doors are found)', () => {
		const keys = new Set(sites.map((site) => site.key));
		for (const known of [
			'src/core/install/dev_serve.ts#request',
			'src/core/install/dev_serve.ts#startDev',
			'src/core/install/pg_exec.ts#runPsql',
			'src/core/install/host/runner.ts#run',
		]) {
			expect(keys.has(known), `census missed ${known}`).toBe(true);
		}
		expect(sites.length).toBeGreaterThanOrEqual(15);
	});

	test('every spawn passes an explicit env, or is a named exemption', () => {
		const offenders = sites
			.filter((site) => !site.hasEnv && EXEMPT[site.key] === undefined)
			.map((site) => `${site.key} (line ${site.line})`);
		expect(
			offenders,
			'installer children spawned WITHOUT `env` inherit the ORIGINAL environ (DEDALO_INSTALL_ROOT_PASSWORD included): pass env: liveProcessEnv() — or a narrower map — explicitly',
		).toEqual([]);
	});

	test('the exemption list and its site counts name the same keys', () => {
		expect(Object.keys(EXEMPT_SITES).sort()).toEqual(Object.keys(EXEMPT).sort());
	});

	test('every exemption is live (its site exists and still passes no env) and reasoned', () => {
		for (const [key, reason] of Object.entries(EXEMPT)) {
			expect(reason.length, `exemption ${key} needs a reason`).toBeGreaterThan(40);
			const matching = sites.filter((site) => site.key === key);
			expect(matching.length, `stale exemption: no spawn at ${key}`).toBeGreaterThan(0);
			expect(
				matching.length,
				`${key} covers ${matching.length} env-less sites, ${EXEMPT_SITES[key]} pinned: a NEW spawn under an exempt key passes an env`,
			).toBe(EXEMPT_SITES[key] as number);
			expect(
				matching.every((site) => !site.hasEnv),
				`stale exemption: ${key} now passes an env — remove its entry`,
			).toBe(true);
		}
	});

	test('the walk reads code, not text: a commented env, a spread and env: undefined are not an env; aliased and namespace imports are spawns', () => {
		const source = [
			"import { spawn as run } from 'node:child_process';",
			"import * as cp from 'node:child_process';",
			'function a() { Bun.spawn(["x"], { stdout: "pipe" /* env: liveProcessEnv() */ }); }',
			'function b(o) { Bun.spawnSync(["x"], { ...o }); }',
			'function c() { run("x", [], { env: undefined }); }',
			'function d() { cp.execFile("x", [], {}); }',
			'function e() { Bun.spawn(["x"], { env: {} }); }',
		].join('\n');
		const found = spawnSites('planted.ts', source);
		expect(found.map((site) => [site.key, site.hasEnv])).toEqual([
			['planted.ts#a', false],
			['planted.ts#b', false],
			['planted.ts#c', false],
			['planted.ts#d', false],
			['planted.ts#e', true],
		]);
	});
});

/**
 * knip_unused_export_census — EVERY PRODUCTION EXPORT IS REACHED BY PRODUCTION CODE
 * (plan Q6.3, audit P3-25). Shrink-only, per file.
 *
 * The measure is knip's module graph in PRODUCTION mode (knip 6.57.0, an exact
 * devDependency; `knip.jsonc`; scripts/lib/knip_census.ts). A test is not an entry there,
 * so an export only a test reaches counts. A symbol a gate genuinely needs goes under the
 * one `__test` export (engineering/CONVENTIONS.md §3). Sites are fingerprinted
 * `kind:name`, so an export moved to another module is a relocation, not growth. Whole
 * unused files are dead_module_tripwire's.
 *
 * Legs:
 *   - corpus: the engine server corpus, floored and ⊇ git; knip saw it (a floor of files
 *     with findings), so a knip that measured nothing is red, never a perfect score.
 *   - ratchet: no file above its frozen entry, no stale entry, ceiling = frozen total.
 *   - packages: an unused DEPENDENCY knip reports must be a browser library the engine
 *     serves (src/core/client_libs/registry.ts, an `npm` lib under node_modules/) — knip
 *     cannot see a package the browser loads. Every other package finding is red.
 *   - config: knip.jsonc holds exactly its four keys. An `ignore*` key would hide
 *     findings without a reason. Production globs carry `!`; the test glob does not.
 *   - sites also count a whole module no production module reaches (`files:module`; a
 *     test reaching it keeps it alive for dead_module_tripwire, not here) and an export
 *     behind a knip escape tag (`tagged:<name>`; knip never reports a tagged export).
 *   - `__test`: a `const` object literal of LOCAL references (an imported binding would
 *     keep another module's export alive); a test imports it and reads EACH member, and
 *     the module's OWN code uses each one: a member only a test runs is dead production
 *     code with a green test (RDA-1588). TEST_ONLY_MEMBERS names the inspectors.
 *   - planted: knip over a scratch package goes red on a dead export, type and enum member,
 *     and stays clean on a used one and on `__test`; the `__test` judge's reds and cleans.
 */

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	repoKnipRun,
	runKnip,
	TEST_EXPORT_NAME,
	taggedExportSites,
} from '../../scripts/lib/knip_census.ts';
import {
	computeDrift,
	loadBaseline,
	type PerFileBaseline,
} from '../../scripts/lib/per_file_ratchet.ts';
import { type CensusRun, perFileCensus, runCensus } from '../../scripts/lib/source_census.ts';
import { CLIENT_LIBS } from '../../src/core/client_libs/registry.ts';
import { type AstNode, isNameOnly, walkAst } from '../helpers/ast_walk.ts';
import { trackedRepoFiles } from '../helpers/deploy_artifact_corpus.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	isEngineServerPath,
	type PlantedCase,
	parseModule,
	plantedMismatches,
	REPO_ROOT,
	resolveSpecifier,
	trackedEngineFiles,
	trackedGap,
} from '../helpers/door_census.ts';

const CENSUS = perFileCensus('knip_unused_export_baseline');
const CORPUS = engineServerFiles();
const RUN = runCensus(CENSUS, CORPUS);
const BASELINE = loadBaseline(CENSUS);
const DRIFT = computeDrift(CENSUS, RUN, BASELINE, ENGINE_SERVER_FLOOR);
const FIX = `bun run scripts/source_census_baseline.ts ${CENSUS.id} --update`;

/** Below the measured count of corpus files holding a finding (896 at the freeze). */
const FILES_WITH_FINDINGS_FLOOR = 400;

/**
 * SHRINK-ONLY. `__test` members only a test uses, `file:member` → why production cannot be the one
 * that uses it. An inspector or a reset of module state belongs here; logic never does.
 */
const TEST_ONLY_MEMBERS: ReadonlyMap<string, string> = new Map([
	[
		'src/core/area_maintenance/widgets/legacy_passwords.ts:resetLegacyPasswordsThrottleForTest',
		'reset of module state between cases: a server clears the throttle only by restarting',
	],
	[
		'src/core/edge/routes.ts:edgePrecedenceProblems',
		'the judge of the table beside it: the table is a constant, so its gate runs it, not a boot',
	],
	[
		'src/core/edge/routes.ts:edgeReadDoors',
		'lists what the constant table declares, for the read-door gate to compare with the engine',
	],
	[
		'src/core/edge/routes.ts:unclassifiedReadDoors',
		'the judge of the table beside it: the type holds it for the real table, the gate for a planted one',
	],
	[
		'src/core/harvest/pacing.ts:personLoad',
		'inspector of the private queue state: what one person holds, read, never decided on',
	],
	[
		'src/core/harvest/robots.ts:inFlightRobotsCount',
		'inspector of the private in-flight map: its size, read, never decided on',
	],
	[
		'src/core/security/session_store.ts:loadPasswordReset',
		'inspector of a stored reset: production only reserves an attempt, which a gate must not spend to look',
	],
]);

// ── the `__test` judge ─────────────────────────────────────────────────────────

/** A `__test` member's name and the module binding it references. */
interface TestMember {
	name: string;
	line: number;
	/** The root identifier of the referenced binding, or null when it is not a reference. */
	root: string | null;
}

/** The root identifier of a reference (`x`, `x.y.z`), or null. */
function referenceRoot(node: AstNode | undefined): string | null {
	if (node?.type === 'Identifier') return String(node.name);
	if (node?.type === 'MemberExpression') return referenceRoot(node.object as AstNode);
	return null;
}

/** The names a module imports (every local binding an import declares). */
function importedLocals(program: AstNode): Set<string> {
	const locals = new Set<string>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration') continue;
		for (const specifier of (statement.specifiers ?? []) as AstNode[]) {
			locals.add(String((specifier.local as AstNode).name));
		}
	}
	return locals;
}

/** The `__test` declarations of one module: its members, and problems with its shape. */
function testExportShape(
	file: string,
	program: AstNode,
): { members: TestMember[] | null; problems: string[] } {
	const problems: string[] = [];
	let members: TestMember[] | null = null;
	const imported = importedLocals(program);
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ExportNamedDeclaration') continue;
		for (const specifier of (statement.specifiers ?? []) as AstNode[]) {
			const exported = specifier.exported as AstNode | undefined;
			if (exported?.name === TEST_EXPORT_NAME || exported?.value === TEST_EXPORT_NAME) {
				members = members ?? [];
				problems.push(
					`${file}: \`${TEST_EXPORT_NAME}\` re-exported — declare it as a const object`,
				);
			}
		}
		const declaration = statement.declaration as AstNode | null | undefined;
		if (declaration === null || declaration === undefined) continue;
		if (declaration.type !== 'VariableDeclaration') {
			if ((declaration.id as AstNode | null | undefined)?.name === TEST_EXPORT_NAME) {
				members = members ?? [];
				problems.push(
					`${file}: \`${TEST_EXPORT_NAME}\` is a ${declaration.type}, not a const object`,
				);
			}
			continue;
		}
		for (const declarator of declaration.declarations as AstNode[]) {
			if ((declarator.id as AstNode).name !== TEST_EXPORT_NAME) continue;
			members = members ?? [];
			const init = declarator.init as AstNode | null;
			if (declaration.kind !== 'const' || init?.type !== 'ObjectExpression') {
				problems.push(
					`${file}: \`${TEST_EXPORT_NAME}\` must be \`export const ${TEST_EXPORT_NAME} = { … }\``,
				);
				continue;
			}
			for (const property of init.properties as AstNode[]) {
				const line = (property.loc as { start: { line: number } }).start.line;
				const key = property.key as AstNode | undefined;
				const name = String(key?.name ?? key?.value ?? '?');
				const root =
					property.type === 'ObjectProperty' && property.computed !== true
						? referenceRoot(property.value as AstNode)
						: null;
				members.push({ name, line, root });
				if (root === null) {
					problems.push(
						`${file}:${line}: \`${TEST_EXPORT_NAME}.${name}\` must be a REFERENCE to a module binding, not new code`,
					);
				} else if (imported.has(root)) {
					problems.push(
						`${file}:${line}: \`${TEST_EXPORT_NAME}.${name}\` references an IMPORTED binding — it would keep another module's export alive`,
					);
				}
			}
		}
	}
	return { members, problems };
}

/** The names a statement declares at module level (through its `export`, when it has one). */
function declaredBy(statement: AstNode): string[] {
	const exported = statement.type === 'ExportNamedDeclaration';
	const node = (exported ? statement.declaration : statement) as AstNode | null | undefined;
	if (node?.type === 'VariableDeclaration') {
		return (node.declarations as AstNode[]).map((d) => String((d.id as AstNode).name ?? '?'));
	}
	return node?.id === undefined || node.id === null ? [] : [String((node.id as AstNode).name)];
}

/**
 * The bindings a module's OWN code uses: referenced outside the statement that declares them and
 * outside `__test`, or exported (knip judges those). A `__test` member that is not one of them is
 * production code only a test runs (RDA-1588).
 */
function usedByTheModule(program: AstNode): Set<string> {
	const used = new Set<string>();
	for (const statement of program.body as AstNode[]) {
		const own = declaredBy(statement);
		if (own.includes(TEST_EXPORT_NAME) || statement.type === 'ImportDeclaration') continue;
		if (statement.type === 'ExportNamedDeclaration') for (const name of own) used.add(name);
		walkAst(statement, [], (node, ancestors) => {
			if (node.type !== 'Identifier' || isNameOnly(node, ancestors.at(-1))) return;
			if (!own.includes(String(node.name))) used.add(String(node.name));
		});
	}
	return used;
}

/** The `__test` members one test reads from each module it imports `__test` from. */
function membersReadByTest(
	file: string,
	source: string,
	declaring: ReadonlySet<string>,
	reads: Map<string, Set<string>>,
): void {
	const program = parseModule(file, source).program;
	const localToModule = new Map<string, string>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration') continue;
		for (const specifier of (statement.specifiers ?? []) as AstNode[]) {
			const imported = specifier.imported as AstNode | undefined;
			if (
				specifier.type !== 'ImportSpecifier' ||
				(imported?.name ?? imported?.value) !== TEST_EXPORT_NAME
			) {
				continue;
			}
			const target = resolveSpecifier(file, String((statement.source as AstNode).value), declaring);
			if (target === null) continue;
			localToModule.set(String((specifier.local as AstNode).name), target);
			if (!reads.has(target)) reads.set(target, new Set());
		}
	}
	if (localToModule.size === 0) return;
	walkAst(program, [], (node) => {
		if (node.type === 'MemberExpression') {
			const module = localToModule.get(String((node.object as AstNode).name ?? ''));
			const property = node.property as AstNode;
			const name = node.computed === true ? property.value : property.name;
			if (module !== undefined && typeof name === 'string') reads.get(module)?.add(name);
		}
		if (node.type === 'VariableDeclarator' && (node.id as AstNode).type === 'ObjectPattern') {
			const module = localToModule.get(String((node.init as AstNode | null)?.name ?? ''));
			if (module === undefined) return;
			for (const property of ((node.id as AstNode).properties ?? []) as AstNode[]) {
				const key = property.key as AstNode | undefined;
				const name = key?.name ?? key?.value;
				if (typeof name === 'string') reads.get(module)?.add(name);
			}
		}
	});
}

/** Every `__test` problem over a path → text map (engine modules + test files). */
function testExportProblems(sources: ReadonlyMap<string, string>): string[] {
	const problems: string[] = [];
	const spent = new Set<string>();
	const declared = new Map<string, TestMember[]>();
	for (const [file, source] of sources) {
		if (!isEngineServerPath(file) || !source.includes(TEST_EXPORT_NAME)) continue;
		const shape = testExportShape(file, parseModule(file, source).program);
		problems.push(...shape.problems);
		const used = usedByTheModule(parseModule(file, source).program);
		for (const { name, line, root } of shape.members ?? []) {
			if (root === null || used.has(root)) continue;
			if (TEST_ONLY_MEMBERS.has(`${file}:${name}`)) {
				spent.add(`${file}:${name}`);
			} else {
				problems.push(
					`${file}:${line}: \`${TEST_EXPORT_NAME}.${name}\` is used by no code of its module — production never runs it: delete it, and test what production does run`,
				);
			}
		}
		if (shape.members !== null) declared.set(file, shape.members);
	}
	for (const row of TEST_ONLY_MEMBERS.keys()) {
		if (sources.has(row.slice(0, row.lastIndexOf(':'))) && !spent.has(row)) {
			problems.push(
				`TEST_ONLY_MEMBERS names ${row}, which is gone or used by its module: delete the row`,
			);
		}
	}
	const declaring = new Set(declared.keys());
	const reads = new Map<string, Set<string>>();
	for (const [file, source] of sources) {
		if (!file.startsWith('test/') || !source.includes(TEST_EXPORT_NAME)) continue;
		membersReadByTest(file, source, declaring, reads);
	}
	for (const [file, members] of declared) {
		const read = reads.get(file);
		if (read === undefined) {
			problems.push(
				`${file}: \`${TEST_EXPORT_NAME}\` is imported by no test — delete what it holds`,
			);
			continue;
		}
		for (const member of members) {
			if (!read.has(member.name)) {
				problems.push(
					`${file}:${member.line}: \`${TEST_EXPORT_NAME}.${member.name}\` is read by no test — delete it`,
				);
			}
		}
	}
	return problems.sort();
}

// ── the config judge ───────────────────────────────────────────────────────────

const CONFIG_KEYS = ['$schema', 'entry', 'include', 'project'];

/** The kinds the census needs knip to report (`files` too: test-only modules are dead here). */
const REQUIRED_KINDS = ['files', 'exports', 'types', 'enumMembers', 'duplicates', 'dependencies'];

function configProblems(text: string): string[] {
	const config = Bun.JSONC.parse(text) as Record<string, unknown>;
	const problems: string[] = [];
	const keys = Object.keys(config).sort();
	if (JSON.stringify(keys) !== JSON.stringify(CONFIG_KEYS)) {
		problems.push(`knip.jsonc keys ${JSON.stringify(keys)} ≠ ${JSON.stringify(CONFIG_KEYS)}`);
	}
	const include = (config.include ?? []) as string[];
	for (const kind of REQUIRED_KINDS) {
		if (!include.includes(kind)) problems.push(`include lacks \`${kind}\``);
	}
	for (const key of ['entry', 'project'] as const) {
		for (const glob of (config[key] ?? []) as string[]) {
			if (glob.startsWith('!')) {
				problems.push(`${key} ${glob}: a negated glob hides files from the census`);
				continue;
			}
			const isTest = glob.startsWith('test/');
			if (isTest === glob.endsWith('!')) {
				problems.push(
					`${key} ${glob}: ${isTest ? 'the test tree is never production (no `!`)' : 'production code carries `!`'}`,
				);
			}
		}
	}
	return problems;
}

// ── the package judge ──────────────────────────────────────────────────────────

const SERVED_PACKAGES = new Set(
	Object.values(CLIENT_LIBS)
		.filter((lib) => lib.source === 'npm' && lib.base.startsWith('node_modules/'))
		.map((lib) => lib.base.slice('node_modules/'.length)),
);

function packageProblems(findings: readonly string[]): string[] {
	return findings.filter((finding) => {
		const [kind, ...rest] = finding.split(':');
		return !(kind === 'dependencies' && SERVED_PACKAGES.has(rest.join(':')));
	});
}

// ── the gate ───────────────────────────────────────────────────────────────────

describe('knip unused-export census — the corpus', () => {
	test('the engine server corpus (floor, ⊇ git) and a knip run that measured it', () => {
		expect(CORPUS.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(RUN.scanned).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(trackedGap(CORPUS, trackedEngineFiles(), isEngineServerPath)).toEqual([]);
		expect(
			RUN.counts.size,
			'knip reported findings in almost no file — it measured nothing',
		).toBeGreaterThan(FILES_WITH_FINDINGS_FLOOR);
		expect(RUN.problems).toEqual([]);
	});
});

describe('knip unused-export census — the ratchet', () => {
	test('no file holds more unused exports than its frozen entry (new files: 0)', () => {
		expect(
			DRIFT.regressions,
			'A NEW production export no production module reaches. Delete it — or, if a gate ' +
				`genuinely needs it, move it under \`export const ${TEST_EXPORT_NAME} = { … }\` ` +
				`(engineering/CONVENTIONS.md §3). Raising an entry: ${FIX} --allow-regression --reason "<why>".`,
		).toEqual([]);
	});

	test('the baseline matches reality: no stale entry, the frozen summary agrees', () => {
		expect(
			DRIFT.relocated,
			`Moved exports — bank with ${FIX} --reason "<what moved where>"`,
		).toEqual([]);
		expect(DRIFT.stale, `Re-freeze: ${FIX}`).toEqual([]);
		expect(DRIFT.summary, `Re-freeze: ${FIX}`).toEqual([]);
		expect(DRIFT.vacuity).toEqual([]);
		expect(BASELINE.summary.total, 'the ceiling equals the frozen total').toBe(CENSUS.totalCeiling);
	});
});

describe('knip unused-export census — packages, config, `__test`', () => {
	test('an unused dependency is only ever a browser library the engine serves', () => {
		expect(SERVED_PACKAGES.size).toBeGreaterThan(5);
		expect(
			packageProblems(repoKnipRun().packageFindings),
			'A package finding that is not a served browser library: remove the dependency, list ' +
				'the missing one, or add the production entry that uses it to knip.jsonc.',
		).toEqual([]);
	});

	test('knip.jsonc holds its four keys, the kinds the census needs, `!` on production globs only', () => {
		expect(configProblems(readFileSync(join(REPO_ROOT, 'knip.jsonc'), 'utf8'))).toEqual([]);
	});

	test('every `__test` is a const object of LOCAL references, each member read by a test', () => {
		const sources = new Map<string, string>(CORPUS.map(({ file, source }) => [file, source]));
		for (const file of trackedRepoFiles()) {
			if (file.startsWith('test/') && file.endsWith('.ts')) {
				sources.set(file, readFileSync(join(REPO_ROOT, file), 'utf8'));
			}
		}
		expect(testExportProblems(sources)).toEqual([]);
	});
});

describe('knip unused-export census — planted', () => {
	test('knip over a scratch package: dead export, type and enum member red; used and `__test` clean', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-knip-plant-'));
		try {
			mkdirSync(join(dir, 'src'));
			writeFileSync(join(dir, 'package.json'), '{"name":"plant","type":"module","private":true}');
			writeFileSync(
				join(dir, 'knip.json'),
				JSON.stringify({
					entry: ['src/main.ts!'],
					project: ['src/**/*.ts!'],
					include: ['files', 'exports', 'types', 'enumMembers'],
				}),
			);
			writeFileSync(
				join(dir, 'tsconfig.json'),
				'{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","allowImportingTsExtensions":true,"noEmit":true}}',
			);
			writeFileSync(
				join(dir, 'src', 'main.ts'),
				"import { Mode, used } from './lib.ts';\nused(Mode.On);\n",
			);
			writeFileSync(
				join(dir, 'src', 'lib.ts'),
				[
					'export enum Mode { On, Off }',
					'export function used(mode: Mode): Mode { return mode; }',
					'function helper(): void {}',
					'export function dead(): void {}',
					'export type DeadType = string;',
					`export const ${TEST_EXPORT_NAME} = { helper };`,
				].join('\n'),
			);
			// A module no production module reaches (a test would): the whole file counts.
			writeFileSync(join(dir, 'src', 'test_only.ts'), 'export function seam(): void {}\n');
			const run = runKnip(dir);
			const prints = (run.sites.get('src/lib.ts') ?? []).map((site) => site.fingerprint).sort();
			expect(prints).toEqual(['enumMembers:Mode.Off', 'exports:dead', 'types:DeadType']);
			expect(run.sites.has('src/main.ts')).toBe(false);
			expect((run.sites.get('src/test_only.ts') ?? []).map((site) => site.fingerprint)).toEqual([
				'files:module',
			]);

			// …and the ratchet reds the same prints in a file the baseline never had.
			const planted: CensusRun = {
				counts: new Map([['src/core/planted/lib.ts', prints.length]]),
				fingerprints: new Map([['src/core/planted/lib.ts', prints]]),
				problems: [],
				sites: [],
				scanned: ENGINE_SERVER_FLOOR + 1,
			};
			const baseline: PerFileBaseline = {
				generated_by: 'planted',
				rule: 'planted',
				files: { 'src/core/planted/other.ts': 1 },
				summary: { files: 1, total: 1 },
				fingerprints: { 'src/core/planted/other.ts': ['exports:other'] },
				raises: [],
			};
			const drift = computeDrift(CENSUS, planted, baseline, ENGINE_SERVER_FLOOR);
			expect(drift.regressions.some((line) => line.startsWith('src/core/planted/lib.ts'))).toBe(
				true,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('an export behind a knip escape tag is a site; an untagged one or a prose mention is not', () => {
		const file = 'src/core/planted/tags.ts';
		const source = [
			'/** @internal TEST SEAM */',
			'export function seam(): void {}',
			'/** @public */',
			'export const shown = 1;',
			'/** A helper. Mentions @internal only in a property doc below. */',
			'export function plain(): void {}',
			'const o = {',
			'\t/** @internal */',
			'\tk: 1,',
			'};',
			'void o;',
		].join('\n');
		expect(taggedExportSites(file, source).map((site) => site.fingerprint)).toEqual([
			'tagged:seam',
			'tagged:shown',
		]);
	});

	test('the `__test`, config and package judges', () => {
		const module = 'src/core/planted/mod.ts';
		const reader = `import { ${TEST_EXPORT_NAME} } from '../../src/core/planted/mod.ts';`;
		const cases: PlantedCase[] = [
			{
				name: '__test imported by a test that reads each member',
				files: {
					[module]: `function a() {}\nfunction b() {}\nexport const go = () => [a(), b()];\nexport const ${TEST_EXPORT_NAME} = { a, b };`,
					'test/unit/planted.test.ts': `${reader}\n${TEST_EXPORT_NAME}.a();\nconst { b } = ${TEST_EXPORT_NAME};\nb();`,
				},
				expect: 'clean',
			},
			{
				name: '__test member a test reads and production never runs (its last caller is gone)',
				files: {
					[module]: `function a() {}\nfunction b(n) { return n > 0 ? b(n - 1) : 0; }\nexport const go = () => a();\nexport const ${TEST_EXPORT_NAME} = { a, b };`,
					'test/unit/planted.test.ts': `${reader}\n${TEST_EXPORT_NAME}.a();\n${TEST_EXPORT_NAME}.b(1);`,
				},
				expect: 'red',
			},
			{
				name: '__test member no test reads (a parking place inside the object)',
				files: {
					[module]: `function a() {}\nfunction dead() {}\nexport const go = () => [a(), dead()];\nexport const ${TEST_EXPORT_NAME} = { a, dead };`,
					'test/unit/planted.test.ts': `${reader}\n${TEST_EXPORT_NAME}.a();`,
				},
				expect: 'red',
			},
			{
				name: "__test holding an IMPORTED binding (keeps another module's export alive)",
				files: {
					[module]: `import { other } from './other.ts';\nexport const ${TEST_EXPORT_NAME} = { other };`,
					'test/unit/planted.test.ts': `${reader}\n${TEST_EXPORT_NAME}.other();`,
				},
				expect: 'red',
			},
			{
				name: '__test no test imports (a parking place)',
				files: { [module]: `function a() {}\nexport const ${TEST_EXPORT_NAME} = { a };` },
				expect: 'red',
			},
			{
				name: '__test holding new code, not a reference',
				files: {
					[module]: `export const ${TEST_EXPORT_NAME} = { a: () => 1 };`,
					'test/unit/planted.test.ts': `import { ${TEST_EXPORT_NAME} } from '../../src/core/planted/mod.ts';`,
				},
				expect: 'red',
			},
			{
				name: '__test as a let',
				files: {
					[module]: `function a() {}\nexport let ${TEST_EXPORT_NAME} = { a };`,
					'test/unit/planted.test.ts': `import { ${TEST_EXPORT_NAME} } from '../../src/core/planted/mod.ts';`,
				},
				expect: 'red',
			},
			{
				name: '__test re-exported under the name',
				files: {
					[module]: `function a() {}\nexport { a as ${TEST_EXPORT_NAME} };`,
					'test/unit/planted.test.ts': `import { ${TEST_EXPORT_NAME} } from '../../src/core/planted/mod.ts';`,
				},
				expect: 'red',
			},
		];
		expect(plantedMismatches(cases, testExportProblems)).toEqual([]);

		const good = readFileSync(join(REPO_ROOT, 'knip.jsonc'), 'utf8');
		expect(configProblems(good)).toEqual([]);
		const config = Bun.JSONC.parse(good) as Record<string, unknown>;
		expect(configProblems(JSON.stringify({ ...config, ignore: ['src/**'] })).length).toBe(1);
		expect(
			configProblems(JSON.stringify({ ...config, entry: ['src/server.ts', 'test/**/*.ts'] }))
				.length,
		).toBe(1);
		expect(
			configProblems(
				JSON.stringify({
					...config,
					include: (config.include as string[]).filter((kind) => kind !== 'files'),
				}),
			).length,
		).toBe(1);
		expect(
			configProblems(
				JSON.stringify({ ...config, project: [...(config.project as string[]), '!src/core/**'] }),
			).length,
		).toBe(1);

		const served = [...SERVED_PACKAGES][0] as string;
		expect(packageProblems([`dependencies:${served}`])).toEqual([]);
		expect(packageProblems(['dependencies:left-pad', 'unlisted:vite', 'binaries:getent'])).toEqual([
			'dependencies:left-pad',
			'unlisted:vite',
			'binaries:getent',
		]);
	});
});

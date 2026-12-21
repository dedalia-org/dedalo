/**
 * TRIPWIRE MANIFEST — the single machine-read source of truth for the tripwire
 * index (F2.1 / D2, F2.7; CODE_QUALITY_PLAN.md).
 *
 * `engineering/tripwires.json` generates all four targets:
 *   - `engineering/TRIPWIRES.md` (concise generated table, < 100 KB)
 *   - `scripts/verify.ts` (`TRIPWIRES` array)
 *   - `scripts/ci/hermetic.sh` (`HERMETIC_TRIPWIRES` + `HERMETIC_SERIAL_LANE`)
 *   - `scripts/ci/db_tier.sh` (`DB_TIER_TRIPWIRES`)
 *
 * Essays live in each test file's own header docblock; this manifest stores the
 * concise invariant summary (<= 300 chars), tier assignment, measured kind, and
 * findings. Kind and claim-vs-scope rules are measured on each gate's AST via
 * `@babel/parser` (`measureGateSource` / `judgeManifestKinds`).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse } from '@babel/parser';
import { findStatusProse } from './status_prose.ts';

export type TripwireKind = 'outcome' | 'structural' | 'spelling' | 'exemption-census' | 'docs';
export type TripwireTier = 'hermetic' | 'db';

export interface TripwireEntry {
	id: string;
	file: string;
	kind: TripwireKind;
	tier: TripwireTier;
	invariant: string;
	findings: string[];
	chokepoint?: string;
	not_hermetic_reason?: string;
	serial_reason?: string;
}

export interface TripwireManifest {
	generated_targets: string[];
	regenerate: string;
	entries: TripwireEntry[];
}

export interface GateKindMeasurement {
	file: string;
	usesAstAnalysis: boolean;
	totalExpects: number;
	sourceSpellingExpects: number;
	spellingRatio: number;
	hasDerivedCorpus: boolean;
	hasFloor: boolean;
	hasHardcodedPathList: boolean;
	forcesSpelling: boolean;
}

export const MANIFEST_PATH = 'engineering/tripwires.json';
export const TRIPWIRES_MD_PATH = 'engineering/TRIPWIRES.md';
export const VERIFY_TS_PATH = 'scripts/verify.ts';
export const HERMETIC_SH_PATH = 'scripts/ci/hermetic.sh';
export const DB_TIER_SH_PATH = 'scripts/ci/db_tier.sh';
export const REGENERATE_CMD = 'bun run tripwires:gen';
export const MAX_INVARIANT_CHARS = 300;
export const SPELLING_EXPECT_THRESHOLD = 0.4;

export const TS_BEGIN =
	'// BEGIN GENERATED — engineering/tripwires.json · regenerate: bun run tripwires:gen';
export const TS_END = '// END GENERATED';
export const SH_BEGIN =
	'# BEGIN GENERATED — engineering/tripwires.json · regenerate: bun run tripwires:gen';
export const SH_END = '# END GENERATED';

const ALLOWED_KINDS = new Set<string>([
	'outcome',
	'structural',
	'spelling',
	'exemption-census',
	'docs',
]);
const ALLOWED_TIERS = new Set<string>(['hermetic', 'db']);
const GENERATED_TARGETS = [TRIPWIRES_MD_PATH, VERIFY_TS_PATH, HERMETIC_SH_PATH, DB_TIER_SH_PATH];

type AstNode = { type: string; [key: string]: unknown };
const NOT_CODE_KEYS = new Set([
	'loc',
	'extra',
	'leadingComments',
	'trailingComments',
	'innerComments',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
	return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function parseEntry(raw: unknown, index: number): TripwireEntry {
	if (!isRecord(raw)) throw new Error(`${MANIFEST_PATH}: entry[${index}] must be an object`);
	const id = asNonEmptyString(raw.id);
	const file = asNonEmptyString(raw.file);
	const kind = asNonEmptyString(raw.kind);
	const tier = asNonEmptyString(raw.tier);
	const invariant = asNonEmptyString(raw.invariant);
	if (id === null || file === null || kind === null || tier === null || invariant === null) {
		throw new Error(
			`${MANIFEST_PATH}: entry[${index}] requires non-empty id, file, kind, tier, invariant`,
		);
	}
	if (!Array.isArray(raw.findings) || !raw.findings.every((f) => typeof f === 'string')) {
		throw new Error(`${MANIFEST_PATH}: entry[${index}].findings must be a string array`);
	}
	const entry: TripwireEntry = {
		id,
		file,
		kind: kind as TripwireKind,
		tier: tier as TripwireTier,
		invariant,
		findings: [...raw.findings],
	};
	if (raw.chokepoint !== undefined) {
		if (typeof raw.chokepoint !== 'string')
			throw new Error(`${MANIFEST_PATH}: entry[${index}].chokepoint must be a string`);
		entry.chokepoint = raw.chokepoint;
	}
	if (raw.not_hermetic_reason !== undefined) {
		if (typeof raw.not_hermetic_reason !== 'string')
			throw new Error(`${MANIFEST_PATH}: entry[${index}].not_hermetic_reason must be a string`);
		entry.not_hermetic_reason = raw.not_hermetic_reason;
	}
	if (raw.serial_reason !== undefined) {
		if (typeof raw.serial_reason !== 'string')
			throw new Error(`${MANIFEST_PATH}: entry[${index}].serial_reason must be a string`);
		entry.serial_reason = raw.serial_reason;
	}
	return entry;
}

export function loadTripwireManifest(root: string): TripwireManifest {
	const rawText = readFileSync(join(root, MANIFEST_PATH), 'utf8');
	const parsed: unknown = JSON.parse(rawText);
	if (!isRecord(parsed)) throw new Error(`${MANIFEST_PATH}: root must be an object`);
	if (
		!Array.isArray(parsed.generated_targets) ||
		!parsed.generated_targets.every((t) => typeof t === 'string')
	) {
		throw new Error(`${MANIFEST_PATH}: generated_targets must be a string array`);
	}
	const regenerate = asNonEmptyString(parsed.regenerate);
	if (regenerate === null) throw new Error(`${MANIFEST_PATH}: regenerate must be a string`);
	if (!Array.isArray(parsed.entries)) {
		throw new Error(`${MANIFEST_PATH}: entries must be an array`);
	}
	return {
		generated_targets: [...parsed.generated_targets],
		regenerate,
		entries: parsed.entries.map((raw, index) => parseEntry(raw, index)),
	};
}

function validateEntrySchema(
	entry: TripwireEntry,
	root: string,
	seenIds: Set<string>,
	seenFiles: Set<string>,
): string[] {
	const problems: string[] = [];
	if (seenIds.has(entry.id)) problems.push(`${entry.id}: duplicate id`);
	seenIds.add(entry.id);
	if (seenFiles.has(entry.file)) problems.push(`${entry.file}: duplicate file`);
	seenFiles.add(entry.file);
	const expectedId = basename(entry.file, '.test.ts');
	if (entry.id !== expectedId) {
		problems.push(`${entry.file}: id '${entry.id}' must equal '${expectedId}'`);
	}
	if (!existsSync(join(root, entry.file))) {
		problems.push(`${entry.file}: listed file does not exist`);
	}
	if (!ALLOWED_KINDS.has(entry.kind)) {
		problems.push(`${entry.file}: invalid kind '${entry.kind}'`);
	}
	if (!ALLOWED_TIERS.has(entry.tier)) {
		problems.push(`${entry.file}: invalid tier '${entry.tier}'`);
	}
	if (entry.invariant.includes('\n')) {
		problems.push(`${entry.file}: invariant must be single-line`);
	}
	if (entry.invariant.length > MAX_INVARIANT_CHARS) {
		problems.push(
			`${entry.file}: invariant length ${entry.invariant.length} exceeds ${MAX_INVARIANT_CHARS}`,
		);
	}
	const statusHits = findStatusProse(entry.invariant);
	if (statusHits.length > 0) {
		problems.push(`${entry.file}: invariant contains status prose (${statusHits.join(', ')})`);
	}
	if (entry.findings.some((finding) => finding.trim().length === 0)) {
		problems.push(`${entry.file}: findings contains an empty string`);
	}
	if (entry.tier === 'db') {
		if (!entry.not_hermetic_reason || entry.not_hermetic_reason.trim().length < 20) {
			problems.push(`${entry.file}: tier 'db' requires not_hermetic_reason (>= 20 chars)`);
		}
		if (entry.serial_reason !== undefined) {
			problems.push(`${entry.file}: serial_reason is only allowed on tier 'hermetic'`);
		}
	} else {
		if (entry.not_hermetic_reason !== undefined) {
			problems.push(`${entry.file}: tier 'hermetic' must not carry not_hermetic_reason`);
		}
		if (entry.serial_reason !== undefined && entry.serial_reason.trim().length < 20) {
			problems.push(`${entry.file}: serial_reason must be >= 20 chars`);
		}
	}
	if (entry.kind === 'outcome') {
		if (!entry.chokepoint || entry.chokepoint.trim().length < 3) {
			problems.push(`${entry.file}: kind 'outcome' requires chokepoint (>= 3 chars)`);
		} else if (!existsSync(join(root, entry.chokepoint))) {
			problems.push(`${entry.file}: chokepoint '${entry.chokepoint}' does not exist on disk`);
		}
	}
	return problems;
}

export function validateManifestSchema(manifest: TripwireManifest, root: string): string[] {
	const problems: string[] = [];
	if (manifest.regenerate !== REGENERATE_CMD) {
		problems.push(`regenerate must equal '${REGENERATE_CMD}', got '${manifest.regenerate}'`);
	}
	const expectedTargets = [...GENERATED_TARGETS].sort();
	const actualTargets = [...manifest.generated_targets].sort();
	if (JSON.stringify(actualTargets) !== JSON.stringify(expectedTargets)) {
		problems.push(
			`generated_targets must equal ${JSON.stringify(expectedTargets)}, got ${JSON.stringify(actualTargets)}`,
		);
	}
	if (manifest.entries.length === 0) problems.push('entries must not be empty');
	const seenIds = new Set<string>();
	const seenFiles = new Set<string>();
	for (const entry of manifest.entries) {
		problems.push(...validateEntrySchema(entry, root, seenIds, seenFiles));
	}
	return problems;
}

function walkNode(node: unknown, visit: (current: AstNode) => void): void {
	if (Array.isArray(node)) {
		for (const item of node) walkNode(item, visit);
		return;
	}
	if (typeof node !== 'object' || node === null || !('type' in node)) return;
	const current = node as AstNode;
	visit(current);
	for (const [key, value] of Object.entries(current)) {
		if (NOT_CODE_KEYS.has(key)) continue;
		walkNode(value, visit);
	}
}

const AST_IMPORTS =
	/^(?:@babel\/parser|typescript)$|(?:^|\/)(?:ast_walk|door_census|raw_text_flow|source_census|matrix_table_brand_census|marker_law_census|client_lifecycle_census|client_outcome_census|client_compat_census|vacuity_census|throw_census|knip_census|emptiness_binding|authz_substring_census|predictable_tmp_census|third_party_census)(?:\.ts)?$/;
const DERIVED_CORPUS_IMPORTS =
	/(?:^|\/)(?:test\/helpers\/.*_corpus|test\/helpers\/door_census|scripts\/lib\/|.*_corpus\.ts)/;
const REPO_PATH_LITERAL = /^(?:src|tools|client|scripts|deploy)\/[A-Za-z0-9_./-]+$/;
const SOURCE_CALL_NAMES = new Set([
	'readFileSync',
	'read',
	'readRepo',
	'readSrc',
	'readSource',
	'stripComments',
	'loadSource',
]);
const CORPUS_CALL_NAMES = new Set([
	'readdirSync',
	'Glob',
	'scanSync',
	'trackedRepoFiles',
	'engineSourceFiles',
	'engineSourceFilesRelative',
	'sourceFiles',
	'writePathSourceFiles',
	'writePathSources',
	'listFiles',
	'walkFiles',
	'onDiskTestFiles',
]);
const FLOOR_MATCHERS = new Set(['toBeGreaterThan', 'toBeGreaterThanOrEqual']);
const SPELLING_MATCHERS = new Set([
	'toMatch',
	'toContain',
	'toInclude',
	'toStartWith',
	'toEndWith',
]);
const SOURCE_NAME_HINT = /^(?:src|source|code|text|content|body|script|conf|yaml|md|markdown)/i;

function calleeName(callee: AstNode | undefined): string | null {
	if (!callee) return null;
	if (callee.type === 'Identifier' && typeof callee.name === 'string') return callee.name;
	if (callee.type === 'MemberExpression') {
		const prop = callee.property as AstNode | undefined;
		if (prop?.type === 'Identifier' && typeof prop.name === 'string') return prop.name;
	}
	return null;
}

function isSourceExpression(node: AstNode | undefined, sourceBindings: Set<string>): boolean {
	if (!node) return false;
	if (node.type === 'Identifier' && typeof node.name === 'string') {
		return sourceBindings.has(node.name) || SOURCE_NAME_HINT.test(node.name);
	}
	if (node.type === 'CallExpression') {
		const name = calleeName(node.callee as AstNode | undefined);
		if (name !== null && SOURCE_CALL_NAMES.has(name)) return true;
		const callee = node.callee as AstNode | undefined;
		if (callee?.type === 'MemberExpression') {
			return isSourceExpression(callee.object as AstNode | undefined, sourceBindings);
		}
	}
	return false;
}

function isRegexOrStringTestOnSource(
	arg: AstNode | undefined,
	sourceBindings: Set<string>,
): boolean {
	if (arg?.type !== 'CallExpression') return false;
	const callee = arg.callee as AstNode | undefined;
	if (callee?.type !== 'MemberExpression') return false;
	const prop = calleeName(callee);
	const obj = callee.object as AstNode | undefined;
	const firstArg = (arg.arguments as AstNode[] | undefined)?.[0];
	if (prop === 'test' && obj?.type === 'RegExpLiteral') {
		return isSourceExpression(firstArg, sourceBindings);
	}
	if (prop === 'includes' || prop === 'match' || prop === 'startsWith' || prop === 'endsWith') {
		return isSourceExpression(obj, sourceBindings);
	}
	return false;
}

function collectImportsAndBindings(program: AstNode): {
	usesAstAnalysis: boolean;
	hasDerivedCorpus: boolean;
	sourceBindings: Set<string>;
} {
	let usesAstAnalysis = false;
	let hasDerivedCorpus = false;
	const sourceBindings = new Set<string>();
	walkNode(program, (node) => {
		if (node.type === 'ImportDeclaration') {
			const src = (node.source as AstNode | undefined)?.value;
			if (typeof src === 'string') {
				if (AST_IMPORTS.test(src)) usesAstAnalysis = true;
				if (DERIVED_CORPUS_IMPORTS.test(src)) hasDerivedCorpus = true;
			}
			return;
		}
		if (node.type === 'CallExpression') {
			const name = calleeName(node.callee as AstNode | undefined);
			if (name !== null && CORPUS_CALL_NAMES.has(name)) hasDerivedCorpus = true;
			if (name === 'spawnSync' || name === 'spawn') {
				const text = JSON.stringify(node.arguments ?? []);
				if (text.includes('ls-files')) hasDerivedCorpus = true;
			}
			return;
		}
		if (node.type === 'VariableDeclarator') {
			const id = node.id as AstNode | undefined;
			const init = node.init as AstNode | undefined;
			if (id?.type === 'Identifier' && typeof id.name === 'string') {
				if (isSourceExpression(init, sourceBindings)) sourceBindings.add(id.name);
			}
		}
	});
	return { usesAstAnalysis, hasDerivedCorpus, sourceBindings };
}

function countExpectsAndPaths(
	program: AstNode,
	sourceBindings: Set<string>,
): {
	totalExpects: number;
	sourceSpellingExpects: number;
	hasFloor: boolean;
	rawHardcodedPaths: boolean;
} {
	let totalExpects = 0;
	let sourceSpellingExpects = 0;
	let hasFloor = false;
	let rawHardcodedPaths = false;
	walkNode(program, (node) => {
		if (node.type === 'ArrayExpression') {
			const elems = (node.elements as Array<AstNode | null> | undefined) ?? [];
			const repoCount = elems.filter(
				(e) =>
					e?.type === 'StringLiteral' &&
					typeof e.value === 'string' &&
					REPO_PATH_LITERAL.test(e.value),
			).length;
			if (repoCount >= 3) rawHardcodedPaths = true;
			return;
		}
		if (node.type !== 'CallExpression') return;
		const callee = node.callee as AstNode | undefined;
		const method = calleeName(callee);
		if (method !== null && FLOOR_MATCHERS.has(method)) hasFloor = true;
		if (method === 'expect' && callee?.type === 'Identifier') {
			totalExpects += 1;
			const firstArg = (node.arguments as AstNode[] | undefined)?.[0];
			if (isRegexOrStringTestOnSource(firstArg, sourceBindings)) {
				sourceSpellingExpects += 1;
			}
			return;
		}
		if (callee?.type === 'MemberExpression' && method !== null && SPELLING_MATCHERS.has(method)) {
			const obj = callee.object as AstNode | undefined;
			if (
				obj?.type === 'CallExpression' &&
				calleeName(obj.callee as AstNode | undefined) === 'expect'
			) {
				const expectArg = (obj.arguments as AstNode[] | undefined)?.[0];
				if (isSourceExpression(expectArg, sourceBindings)) sourceSpellingExpects += 1;
			}
		}
	});
	return { totalExpects, sourceSpellingExpects, hasFloor, rawHardcodedPaths };
}

export function measureGateSource(source: string, file: string): GateKindMeasurement {
	const parsed = parse(source, {
		sourceType: 'module',
		plugins: [['typescript', { dts: false }]],
	});
	const program = parsed.program as unknown as AstNode;
	const { usesAstAnalysis, hasDerivedCorpus, sourceBindings } = collectImportsAndBindings(program);
	const { totalExpects, sourceSpellingExpects, hasFloor, rawHardcodedPaths } = countExpectsAndPaths(
		program,
		sourceBindings,
	);
	const spellingRatio = totalExpects > 0 ? sourceSpellingExpects / totalExpects : 0;
	const hasHardcodedPathList = rawHardcodedPaths && !hasDerivedCorpus;
	const forcesSpelling =
		(totalExpects >= 3 && spellingRatio >= SPELLING_EXPECT_THRESHOLD && !usesAstAnalysis) ||
		hasHardcodedPathList;
	return {
		file,
		usesAstAnalysis,
		totalExpects,
		sourceSpellingExpects,
		spellingRatio,
		hasDerivedCorpus,
		hasFloor,
		hasHardcodedPathList,
		forcesSpelling,
	};
}

export function judgeManifestKinds(manifest: TripwireManifest, root: string): string[] {
	const problems: string[] = [];
	for (const entry of manifest.entries) {
		const abs = join(root, entry.file);
		if (!existsSync(abs)) continue;
		const measured = measureGateSource(readFileSync(abs, 'utf8'), entry.file);
		if (measured.forcesSpelling && entry.kind !== 'spelling' && entry.kind !== 'docs') {
			const why = measured.hasHardcodedPathList
				? 'hard-coded repo path list without derived corpus'
				: `spelling ratio ${(measured.spellingRatio * 100).toFixed(0)}% (${measured.sourceSpellingExpects}/${measured.totalExpects}) >= 40%`;
			problems.push(
				`${entry.file}: kind '${entry.kind}' rejected (${why}) — reclassify as 'spelling' or fix the gate`,
			);
		}
		if (entry.kind === 'structural' && (!measured.hasDerivedCorpus || !measured.hasFloor)) {
			const missing = [
				!measured.hasDerivedCorpus ? 'derived corpus' : '',
				!measured.hasFloor ? 'floor' : '',
			]
				.filter(Boolean)
				.join(' and ');
			problems.push(
				`${entry.file}: kind 'structural' requires a ${missing} (F2.7) — add it or reclassify`,
			);
		}
	}
	return problems;
}

function escapeCell(text: string): string {
	return text.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();
}

export function renderTripwiresMarkdown(manifest: TripwireManifest): string {
	const lines = [
		'# TRIPWIRE INDEX (GENERATED)',
		'',
		`<!-- GENERATED — ${MANIFEST_PATH} · regenerate: ${REGENERATE_CMD} -->`,
		`Do not edit by hand. Source of truth: \`${MANIFEST_PATH}\` (validated by \`ci_workflow_tripwire\`). Detailed essays live in each gate file's header docblock.`,
		'',
		'| Tripwire | Kind | Tier | Invariant |',
		'|---|---|---|---|',
	];
	for (const entry of manifest.entries) {
		lines.push(
			`| ${entry.file} | ${entry.kind} | ${entry.tier} | ${escapeCell(entry.invariant)} |`,
		);
	}
	lines.push('');
	return lines.join('\n');
}

export function renderVerifyTripwiresBlock(manifest: TripwireManifest): string {
	const lines = [TS_BEGIN, 'const TRIPWIRES = ['];
	for (const entry of manifest.entries) {
		lines.push(`\t'${entry.file}',`);
	}
	lines.push('];', TS_END);
	return lines.join('\n');
}

export function renderHermeticTripwiresBlock(manifest: TripwireManifest): string {
	const hermetic = manifest.entries.filter((entry) => entry.tier === 'hermetic');
	const serial = hermetic.filter((entry) => entry.serial_reason !== undefined);
	const lines = [SH_BEGIN, 'HERMETIC_TRIPWIRES=('];
	for (const entry of hermetic) {
		lines.push(`\t${entry.file}`);
	}
	lines.push(')', '', 'HERMETIC_SERIAL_LANE=(');
	for (const entry of serial) {
		const reason = (entry.serial_reason ?? '').replaceAll('(', '[').replaceAll(')', ']').trim();
		lines.push(`\t# ${reason}`);
		lines.push(`\t${entry.file}`);
	}
	lines.push(')', SH_END);
	return lines.join('\n');
}

export function renderDbTierTripwiresBlock(manifest: TripwireManifest): string {
	const db = manifest.entries.filter((entry) => entry.tier === 'db');
	const lines = [SH_BEGIN, 'DB_TIER_TRIPWIRES=('];
	for (const entry of db) {
		lines.push(`\t${entry.file}`);
	}
	lines.push(')', SH_END);
	return lines.join('\n');
}

export function replaceGeneratedRegion(
	source: string,
	begin: string,
	end: string,
	rendered: string,
): string {
	const start = source.indexOf(begin);
	if (start === -1) throw new Error(`missing generated-region start marker: ${begin}`);
	const finish = source.indexOf(end, start + begin.length);
	if (finish === -1) throw new Error(`missing generated-region end marker: ${end}`);
	return `${source.slice(0, start)}${rendered}${source.slice(finish + end.length)}`;
}

function renderAllTargets(
	manifest: TripwireManifest,
	root: string,
): Array<{ path: string; next: string; current: string }> {
	const specs: Array<{ path: string; render: (current: string) => string }> = [
		{ path: TRIPWIRES_MD_PATH, render: () => renderTripwiresMarkdown(manifest) },
		{
			path: VERIFY_TS_PATH,
			render: (current) =>
				replaceGeneratedRegion(current, TS_BEGIN, TS_END, renderVerifyTripwiresBlock(manifest)),
		},
		{
			path: HERMETIC_SH_PATH,
			render: (current) =>
				replaceGeneratedRegion(current, SH_BEGIN, SH_END, renderHermeticTripwiresBlock(manifest)),
		},
		{
			path: DB_TIER_SH_PATH,
			render: (current) =>
				replaceGeneratedRegion(current, SH_BEGIN, SH_END, renderDbTierTripwiresBlock(manifest)),
		},
	];
	return specs.map((spec) => {
		const current = readFileSync(join(root, spec.path), 'utf8');
		return { path: spec.path, current, next: spec.render(current) };
	});
}

export function checkGeneratedTargets(root: string): { ok: boolean; drifted: string[] } {
	const manifest = loadTripwireManifest(root);
	const drifted = renderAllTargets(manifest, root)
		.filter((target) => target.current !== target.next)
		.map((target) => target.path);
	return { ok: drifted.length === 0, drifted };
}

export function writeGeneratedTargets(root: string): string[] {
	const manifest = loadTripwireManifest(root);
	const written: string[] = [];
	for (const target of renderAllTargets(manifest, root)) {
		if (target.current !== target.next) {
			writeFileSync(join(root, target.path), target.next, 'utf8');
			written.push(target.path);
		}
	}
	return written;
}

export const __test = {
	measureGateSource,
	replaceGeneratedRegion,
	renderTripwiresMarkdown,
	renderVerifyTripwiresBlock,
	renderHermeticTripwiresBlock,
	renderDbTierTripwiresBlock,
	ALLOWED_KINDS,
};

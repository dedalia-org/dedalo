/**
 * The UNUSED-EXPORT census (plan Q6.3, audit P3-25): a production export that no
 * production module reaches. The measure is knip's module graph (exact devDependency,
 * `knip.jsonc` at the repo root), read ONCE per process: a test reaching an export does
 * not keep it alive — production entries carry knip's `!`, the test tree does not.
 *
 * Two more kinds of site, so nothing production-dead hides between the gates:
 *   - a whole FILE no production module reaches (knip `files`, fingerprint `files:module`).
 *     dead_module_tripwire roots the suite, so a module only a test reaches is alive
 *     there. Here it counts, and knip would report none of its exports.
 *   - an export whose JSDoc carries one of knip's ESCAPE TAGS (`@internal`, `@public`,
 *     `@beta`, `@alias`). knip never reports a tagged export, so the tag itself is the
 *     site (`tagged:<name>`), read from the AST.
 *
 * A symbol a gate needs from a production module goes under the `__test` export (one
 * object of LOCAL references, `export const __test = { … }`, see
 * engineering/CONVENTIONS.md §3). That one name is not counted here.
 * knip_unused_export_census holds that a test imports it and reads each of its members, and
 * that the module itself uses each one.
 *
 * Measured corpus: src/ and tools/<tool>/server/. scripts/ and install/ are knip ENTRIES,
 * whose exports knip does not judge.
 */

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { AstNode } from '../../test/helpers/ast_walk.ts';
import { parseModule, REPO_ROOT } from '../../test/helpers/door_census.ts';

/** The per-file kinds this census counts (knip issue keys). */
export const KNIP_EXPORT_KINDS = [
	'exports',
	'types',
	'nsExports',
	'nsTypes',
	'enumMembers',
	'duplicates',
	'files',
] as const;

/** knip's escape tags: an export carrying one is never reported, so the tag is the site. */
export const KNIP_ESCAPE_TAG = /@(internal|public|beta|alias)\b/;

/** The tag as JSDoc writes it: at the start of a doc line (prose that names it is not one). */
const KNIP_ESCAPE_TAG_LINE = /(?:^|\n)[\s*]*@(internal|public|beta|alias)\b/;

/** The one export name a test-only symbol lives under (not counted). */
export const TEST_EXPORT_NAME = '__test';

/** One unused symbol, as the census fingerprints it. */
export interface KnipSite {
	line: number;
	what: string;
	fingerprint: string;
}

/** A knip run, reduced: per-file sites + the package-level findings. */
export interface KnipRun {
	sites: ReadonlyMap<string, readonly KnipSite[]>;
	/** `kind:name` package findings (unused dependencies, unlisted, binaries, unresolved). */
	packageFindings: readonly string[];
}

interface KnipSymbol {
	name: string;
	line?: number;
	/** The owning enum / namespace (enum members). */
	namespace?: string;
}

interface KnipIssue {
	file: string;
	[kind: string]: unknown;
}

const PACKAGE_KINDS = [
	'dependencies',
	'devDependencies',
	'optionalPeerDependencies',
	'unlisted',
	'binaries',
	'unresolved',
] as const;

function symbolsOf(value: unknown): KnipSymbol[] {
	return Array.isArray(value) ? (value as KnipSymbol[]) : [];
}

/** The sites of one knip issue row (one file). */
function sitesOfIssue(issue: KnipIssue): KnipSite[] {
	const sites: KnipSite[] = [];
	for (const kind of KNIP_EXPORT_KINDS) {
		const value = issue[kind];
		if (kind === 'duplicates') {
			// A duplicate is a GROUP of names exporting one binding: one site per group.
			for (const group of Array.isArray(value) ? (value as KnipSymbol[][]) : []) {
				const names = group.map((symbol) => symbol.name).sort();
				sites.push({
					line: group[0]?.line ?? 0,
					what: `duplicates ${names.join(' = ')}`,
					fingerprint: `duplicates:${names.join('=')}`,
				});
			}
			continue;
		}
		if (kind === 'files') {
			// The whole module: no production module reaches it.
			if (symbolsOf(value).length > 0) {
				sites.push({
					line: 1,
					what: 'files (no production module reaches it)',
					fingerprint: 'files:module',
				});
			}
			continue;
		}
		if (kind === 'enumMembers' && value !== null && !Array.isArray(value)) {
			// Older shape: { EnumName: [members] }.
			for (const [owner, members] of Object.entries(value as Record<string, unknown>)) {
				for (const member of symbolsOf(members)) {
					sites.push({
						line: member.line ?? 0,
						what: `enumMembers ${owner}.${member.name}`,
						fingerprint: `enumMembers:${owner}.${member.name}`,
					});
				}
			}
			continue;
		}
		for (const symbol of symbolsOf(value)) {
			if (kind === 'exports' && symbol.name === TEST_EXPORT_NAME) continue;
			const name =
				symbol.namespace === undefined ? symbol.name : `${symbol.namespace}.${symbol.name}`;
			sites.push({
				line: symbol.line ?? 0,
				what: `${kind} ${name}`,
				fingerprint: `${kind}:${name}`,
			});
		}
	}
	return sites;
}

/**
 * Run the repo's knip over `directory` (its own knip config) in production mode. Bun runs
 * the bin (the CI image has no node). THROWS when knip did not answer a report: exit 0 is
 * "no issue", exit 1 is "issues" — anything else, or unparseable output, measured nothing.
 */
export function runKnip(requested: string, config?: string): KnipRun {
	// knip reports paths relative to the REAL directory: a symlinked one (macOS /var →
	// /private/var) would report every file under a `../` path the corpus never names.
	const directory = realpathSync(requested);
	const bin = join(REPO_ROOT, 'node_modules', 'knip', 'bin', 'knip.js');
	const run = Bun.spawnSync(
		[
			process.execPath,
			bin,
			'--production',
			'--no-progress',
			'--reporter',
			'json',
			'--directory',
			directory,
			...(config === undefined ? [] : ['--config', config]),
		],
		{ cwd: directory, stdout: 'pipe', stderr: 'pipe' },
	);
	const out = run.stdout.toString();
	if (run.exitCode !== 0 && run.exitCode !== 1) {
		throw new Error(
			`knip_census: knip exited ${run.exitCode} — ${run.stderr.toString().slice(0, 800)}`,
		);
	}
	let report: { issues?: KnipIssue[]; suppressed?: unknown[] };
	try {
		report = JSON.parse(out) as { issues?: KnipIssue[]; suppressed?: unknown[] };
	} catch {
		throw new Error(`knip_census: knip printed no JSON report — ${out.slice(0, 400)}`);
	}
	if (!Array.isArray(report.issues)) {
		throw new Error('knip_census: the knip report has no `issues` array');
	}
	if ((report.suppressed ?? []).length > 0) {
		// A knip suppressions file moves findings out of `issues`: a census that read only
		// `issues` would call them gone. Delete the suppressions file; the ratchet is the record.
		throw new Error(
			`knip_census: knip suppressed ${(report.suppressed ?? []).length} finding(s) — a knip suppressions file hides what this census counts`,
		);
	}
	const sites = new Map<string, KnipSite[]>();
	const packageFindings: string[] = [];
	for (const issue of report.issues) {
		const found = sitesOfIssue(issue);
		if (found.length > 0) sites.set(issue.file, found);
		for (const kind of PACKAGE_KINDS) {
			for (const symbol of symbolsOf(issue[kind])) {
				packageFindings.push(`${kind}:${symbol.name}`);
			}
		}
	}
	return { sites, packageFindings: packageFindings.sort() };
}

let repoRun: KnipRun | null = null;

/** The repository's knip run — once per process. */
export function repoKnipRun(): KnipRun {
	if (repoRun === null) repoRun = runKnip(REPO_ROOT, join(REPO_ROOT, 'knip.jsonc'));
	return repoRun;
}

/** The per-file measure: the repo run's sites of `file` (the source is knip's to read). */
/** The exported names of one statement (a declaration, or `export default`). */
function exportedNames(statement: AstNode): string[] {
	if (statement.type === 'ExportDefaultDeclaration') return ['default'];
	if (statement.type !== 'ExportNamedDeclaration') return [];
	const declaration = statement.declaration as AstNode | null | undefined;
	if (declaration === null || declaration === undefined) return [];
	if (declaration.type === 'VariableDeclaration') {
		return (declaration.declarations as AstNode[]).map((d) =>
			String((d.id as AstNode).name ?? '?'),
		);
	}
	return [String((declaration.id as AstNode | null)?.name ?? '?')];
}

/** Exports whose leading JSDoc carries a knip escape tag (knip would never report them). */
export function taggedExportSites(file: string, source: string): KnipSite[] {
	if (!KNIP_ESCAPE_TAG.test(source)) return [];
	const sites: KnipSite[] = [];
	for (const statement of parseModule(file, source).program.body as AstNode[]) {
		const names = exportedNames(statement);
		if (names.length === 0) continue;
		const leading = (statement.leadingComments ?? []) as AstNode[];
		const doc = leading[leading.length - 1];
		if (doc === undefined || !KNIP_ESCAPE_TAG_LINE.test(String(doc.value))) continue;
		const line = (statement.loc as { start: { line: number } }).start.line;
		for (const name of names) {
			sites.push({
				line,
				what: `tagged ${name} (a knip escape tag)`,
				fingerprint: `tagged:${name}`,
			});
		}
	}
	return sites;
}

/** The per-file measure: the repo run's sites of `file`, plus its escape-tagged exports. */
export function knipUnusedExportCensus(
	file: string,
	source: string,
): {
	sites: { file: string; line: number; what: string; fingerprint: string }[];
	problems: never[];
} {
	const sites = [...(repoKnipRun().sites.get(file) ?? []), ...taggedExportSites(file, source)];
	return { sites: sites.map((site) => ({ file, ...site })), problems: [] };
}

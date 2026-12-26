/**
 * TRIPWIRE — hierarchy consistency has exactly ONE writer.
 *
 * The bug this guards against is not a line of code, it is a SHAPE: three call sites
 * (tool_hierarchy Generate, the installer's activation, ontology_write) each establishing
 * a different subset of the same invariant, none of them checking the end state. That is
 * how a hierarchy ended up with an ontology, an active flag, and a General Term locator
 * pointing at a record that was never created (Albania, 2026-07-14).
 *
 * The invariant, and every write that establishes it, now lives in
 * src/core/ontology/hierarchy_state.ts. This test fails the moment a second writer appears:
 *
 *  1. `generateVirtualSection` — the ontology provisioner — may only be called by
 *     hierarchy_state.ts (and its own module). A caller that provisions WITHOUT converging
 *     the rest of the invariant reintroduces the half-built hierarchy.
 *  2. A root-term locator (hierarchy45 / hierarchy59) may only be WRITTEN by
 *     hierarchy_state.ts. Anyone else writing one is hard-coding an id — the exact defect
 *     behind the dangling `<tld>1`/1 and `<tld>2`/2 pointers.
 *
 * ontology_write.ts is the ONE allowed exception for (2): it seeds the `dd` ONTOLOGY
 * registry (ontology35 / the 'dd' tld), which is not a thesaurus hierarchy and has no
 * <tld>1 terms to resolve a root from. It is listed explicitly, not pattern-matched.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RAW_PRIMITIVES } from '../helpers/matrix_writer_closure.ts';
import { moduleRuntimeExports } from '../helpers/module_exports.ts';
import {
	INSTALL_PLANT,
	WRITE_PATH_CORPUS_FLOOR,
	writePathSourceFiles,
	writePathSources,
} from '../helpers/write_path_corpus.ts';

/** The module that owns the invariant. */
const OWNER = 'src/core/ontology/hierarchy_state.ts';
/** The provisioner's own module (it defines the function). */
const PROVISIONER = 'src/core/ontology/hierarchy_provision.ts';
/**
 * ontology_write seeds the 'dd' ONTOLOGY registry's root children — the ontology tree,
 * not a thesaurus hierarchy (no <tld>1 terms exist to resolve a root from).
 */
const ROOT_TERM_WRITER_EXEMPT = new Set([
	OWNER,
	'src/core/ontology/ontology_write.ts',
	// The SUITE's own corpus builder: it composes a hierarchy record's relation
	// payload (including hierarchy45, which the tree refuses to render without)
	// for the disposable test database. It writes a fixture, never an
	// installation's hierarchy. Surfaced 2026-08-31 by hardening the matcher
	// below — it was invisible to the three-shape version.
	'src/core/test_data/test_corpus/ensure.ts',
]);

/** Strip comments — a mention in prose is documentation, not a second writer. */
function code(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * The files naming the provisioner outside its owner. The NAME, not the call site:
 * `import { generateVirtualSection as gvs }` followed by `gvs(...)` is the same second
 * writer, and a call-shaped regex (`generateVirtualSection\s*\(`) waved it through.
 */
function provisionerUsers(sources: ReadonlyMap<string, string>): string[] {
	return [...sources]
		.filter(
			([file, text]) =>
				file !== OWNER && file !== PROVISIONER && /\bgenerateVirtualSection\b/.test(code(text)),
		)
		.map(([file]) => file);
}

/**
 * THE CONSTANT NAME PLUS A WRITE VERB (P2-21 / GATE-36), which is how the provisioner
 * rule was already written. Three SYNTACTIC shapes used to require the tipo to appear
 * inside the call, so ordinary ES shorthand walked through:
 *
 *   const componentTipo = HIERARCHY_GENERAL_TERM;
 *   await saveComponentData({ …, componentTipo, … });
 *
 * The invariant that produced the dangling-root-term incident was held by a matcher
 * one refactor weaker than its sibling in the same file.
 *
 * The verbs are DERIVED (RDA-1522): every raw matrix primitive (matrix_writer_closure
 * RAW_PRIMITIVES), every exported `persist*` chokepoint of record_write.ts, the save door
 * and the dd_ontology upsert — plus a raw UPDATE / INSERT on the registry table.
 */
const WRITE_VERBS: readonly string[] = [
	...RAW_PRIMITIVES,
	...moduleRuntimeExports(
		readFileSync(join(import.meta.dir, '../../src/core/section_record/record_write.ts'), 'utf8'),
	).filter((name) => name.startsWith('persist')),
	'saveComponentData',
	'upsertDdOntologyNode',
];
const WRITE_CALL = new RegExp(`\\b(?:${WRITE_VERBS.join('|')})\\s*\\(`);
const REGISTRY_SQL = /\b(?:UPDATE|INSERT\s+INTO)\s+"?matrix_hierarchy_main\b/;

function writesRootTerm(body: string): boolean {
	return (
		/\b(HIERARCHY_GENERAL_TERM|HIERARCHY_GENERAL_TERM_MODEL)\b|'hierarchy45'|'hierarchy59'/.test(
			body,
		) &&
		(WRITE_CALL.test(body) || REGISTRY_SQL.test(body))
	);
}

function rootTermWriters(sources: ReadonlyMap<string, string>): string[] {
	return [...sources]
		.filter(([file, text]) => !ROOT_TERM_WRITER_EXEMPT.has(file) && writesRootTerm(code(text)))
		.map(([file]) => file);
}

describe('hierarchy consistency has one writer', () => {
	test('generateVirtualSection is called only by hierarchy_state.ts', () => {
		expect(provisionerUsers(writePathSources())).toEqual([]);
	});

	test('a root-term locator (hierarchy45/59) is written only by hierarchy_state.ts', () => {
		const offenders = rootTermWriters(writePathSources());
		expect(
			offenders,
			'Only hierarchy_state.ts may write a root-term locator. A file that NAMES the ' +
				`general-term tipo and calls a persist verb is a writer.\n  ${offenders.join('\n  ')}`,
		).toEqual([]);
	});

	test('both rules reach install/ (planted)', () => {
		const files = writePathSourceFiles();
		expect(files.length).toBeGreaterThan(WRITE_PATH_CORPUS_FLOOR);
		const planted = writePathSources({
			[INSTALL_PLANT]:
				"await generateVirtualSection(tld);\nawait updateMatrixKeyData('matrix_hierarchy_main', 'hierarchy45');",
		});
		expect(provisionerUsers(planted)).toEqual([INSTALL_PLANT]);
		expect(rootTermWriters(planted)).toEqual([INSTALL_PLANT]);
	});

	test('every write door is a verb: one offender planted per derived name, and raw SQL (RDA-1522)', () => {
		expect(WRITE_VERBS).toEqual(
			expect.arrayContaining(['persistRecordKeys', 'persistRecordColumns', 'updateMatrixKeysData']),
		);
		for (const verb of WRITE_VERBS) {
			const body = `const t = HIERARCHY_GENERAL_TERM;\nawait ${verb}(ref, [{ key: t }]);`;
			expect(rootTermWriters(new Map([['src/planted.ts', body]])), verb).toEqual([
				'src/planted.ts',
			]);
		}
		expect(
			writesRootTerm(
				"const t = 'hierarchy45';\nawait sql.unsafe(`UPDATE matrix_hierarchy_main SET relation = $1`);",
			),
		).toBe(true);
	});

	test('anti-vacuity: the shorthand shape that used to walk through is caught', () => {
		// The mutation control the audit asks for: the evading shape must red the
		// matcher, and an ordinary READ must still be free.
		const shorthand =
			'const componentTipo = HIERARCHY_GENERAL_TERM;\nawait saveComponentData({ componentTipo });';
		expect(writesRootTerm(shorthand)).toBe(true);
		// The three OLD shapes all scored zero on it — that is the defect.
		expect(/componentTipo:\s*HIERARCHY_GENERAL_TERM/.test(shorthand)).toBe(false);
		expect(/updateMatrixKeyData\([^)]*?HIERARCHY_GENERAL_TERM/s.test(shorthand)).toBe(false);
		// A pure READ of the tree is still free.
		const reader = 'const tree = await readHierarchy(HIERARCHY_GENERAL_TERM);';
		expect(writesRootTerm(reader)).toBe(false);
	});
});

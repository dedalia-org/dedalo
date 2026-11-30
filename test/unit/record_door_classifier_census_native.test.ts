/**
 * THE RECORD DOOR'S REFUSAL CLASSIFIER IS ONE — census (W5 review 3 #2/#9/#10).
 *
 * write_door.ts `isRecordDoorRefusal` / `isMembershipRefusal` are THE classifiers
 * of a write-door refusal: a batch door (a sweep, an import, a revert, an
 * ingest) skips and reports such a row and goes on. A door that matched an exact
 * code instead (`error.code === 'request.invalid'`, or `perm.*` alone) let step
 * 4b's `request.invalid_data` — the section-membership law — abort a
 * multi-section run on its first foreign row (WC-2026-11-30-write-door-membership).
 *
 * THE LAW, derived from the source (Babel AST, not a spelling list): in every
 * engine/tool file that calls `authorizeRecordAccess`, an INLINE test of a door
 * code family — `<x>.code === 'perm.…' | 'request.invalid…'` or
 * `<x>.code.startsWith('perm' | 'request…')` — must sit in a scope (its nearest
 * `catch` clause, else its function) that ALSO calls one of the two
 * classifiers; else it is a named exemption below, with its reason. A stale
 * exemption (its unit no longer tests a code inline) is red too: shrink-only.
 *
 * FLOOR: the walk must see the door's known adopters — every batch door this
 * change rewired — so a parser that sees nothing cannot pass.
 *
 * Mutation-checked: reverting any adopter (bulk_revert_records mayWriteWipedKeys,
 * bulk_revert_undo authorizeKeyWrite, companion_writes companionGrant,
 * pdf_transcription transcriptionGrant, tool_transcription
 * isBackgroundSaveRefusal, update_cache, rdf import) to the exact-code match is red.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { type AstNode, literalSpecifier, walkAst } from '../helpers/ast_walk.ts';

const ROOT = join(import.meta.dir, '..', '..');
const DOOR_FILE = 'src/core/security/write_door.ts';
const CLASSIFIERS = new Set(['isRecordDoorRefusal', 'isMembershipRefusal']);

/** Units (`file#function`) that test a door code inline WITHOUT the classifier — and why that is right. */
const EXEMPT: Readonly<Record<string, string>> = {
	'src/core/tools/import_execute.ts#recordDoorRefusal':
		'a RECORD-level door (no component_tipo): step 4b is unreachable, and the address is one the importer itself matched or minted — only a perm.* verdict is a per-record refusal; anything else rolls the record back and the run reports it.',
	'src/core/ontology/hierarchy_state.ts#principalRootNameWriter':
		'ONE target per call — the hierarchy’s own term component on its own root record (the ontology names both, never a payload). A membership refusal here is a misconfigured hierarchy, not a foreign row of a batch: it propagates loudly instead of being reported as a permission verdict.',
	'src/core/ontology/hierarchy_state.ts#ensureRootTerm':
		'classifies the CREATE rule’s refusal of a root term (mintDeclaredRootTerm — a section-level create, no component target): step 4b never answers it.',
};

/** The batch doors that adopted the classifier (W5 review #7/#9, c09d905a7a) — the walk's floor. */
const ADOPTERS: readonly string[] = [
	'src/core/media/ingest/companion_writes.ts',
	'src/core/media/ingest/pdf_transcription.ts',
	'tools/tool_import_rdf/server/rdf_import_execute.ts',
	'tools/tool_propagate_component_data/server/index.ts',
	'tools/tool_time_machine/server/bulk_revert_records.ts',
	'tools/tool_time_machine/server/bulk_revert_undo.ts',
	'tools/tool_transcription/server/index.ts',
	'tools/tool_update_cache/server/index.ts',
];

const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
	'ClassPrivateMethod',
]);

function corpus(): string[] {
	const listed = Bun.spawnSync(['git', 'ls-files', 'src', 'tools'], { cwd: ROOT })
		.stdout.toString()
		.split('\n');
	return listed.filter(
		(path) =>
			path.endsWith('.ts') &&
			!path.endsWith('.test.ts') &&
			!path.includes('/tests/') &&
			!path.includes('/test/') &&
			path !== DOOR_FILE,
	);
}

function isCodeRead(node: unknown): boolean {
	const member = node as AstNode | undefined;
	if (member?.type !== 'MemberExpression' && member?.type !== 'OptionalMemberExpression') {
		return false;
	}
	const property = member.property as AstNode;
	return member.computed !== true && property.type === 'Identifier' && property.name === 'code';
}

const DOOR_FAMILY = (literal: string | null): boolean =>
	literal !== null && (literal.startsWith('perm') || literal.startsWith('request.invalid'));
const DOOR_PREFIX = (literal: string | null): boolean =>
	literal !== null && (literal.startsWith('perm') || literal.startsWith('request'));

/** Is `node` an inline test of a door code family? */
function isInlineDoorCodeTest(node: AstNode): boolean {
	if (
		node.type === 'BinaryExpression' &&
		['===', '!==', '==', '!='].includes(node.operator as string)
	) {
		const left = node.left;
		const right = node.right;
		return (
			(isCodeRead(left) && DOOR_FAMILY(literalSpecifier(right))) ||
			(isCodeRead(right) && DOOR_FAMILY(literalSpecifier(left)))
		);
	}
	if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
		const callee = node.callee as AstNode;
		if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression')
			return false;
		const method = callee.property as AstNode;
		if (method.type !== 'Identifier' || method.name !== 'startsWith') return false;
		const first = (node.arguments as unknown[])[0];
		return isCodeRead(callee.object) && DOOR_PREFIX(literalSpecifier(first));
	}
	return false;
}

function callsClassifier(scope: AstNode): boolean {
	let found = false;
	walkAst(scope, [], (node) => {
		if (node.type !== 'CallExpression') return;
		const callee = node.callee as AstNode;
		if (callee.type === 'Identifier' && CLASSIFIERS.has(callee.name as string)) found = true;
	});
	return found;
}

function unitName(ancestors: readonly AstNode[]): string {
	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const node = ancestors[index] as AstNode;
		if (node.type === 'FunctionDeclaration' && node.id) return (node.id as AstNode).name as string;
		if (node.type === 'VariableDeclarator' && (node.id as AstNode).type === 'Identifier') {
			return (node.id as AstNode).name as string;
		}
		if (['ObjectMethod', 'ClassMethod', 'ObjectProperty'].includes(node.type)) {
			const key = literalSpecifier(node.key) ?? ((node.key as AstNode).name as string);
			if (key) return key;
		}
	}
	return '<module>';
}

interface Census {
	scanned: string[];
	adopters: Set<string>;
	inline: Map<string, { classified: boolean; line: number }[]>;
}

function takeCensus(): Census {
	const census: Census = { scanned: [], adopters: new Set(), inline: new Map() };
	for (const path of corpus()) {
		const source = readFileSync(join(ROOT, path), 'utf8');
		if (!source.includes('authorizeRecordAccess')) continue;
		const ast = parse(source, {
			sourceType: 'module',
			plugins: ['typescript'],
			errorRecovery: true,
		}) as unknown as AstNode;
		let callsDoor = false;
		walkAst(ast.program, [], (node) => {
			if (node.type === 'CallExpression') {
				const callee = node.callee as AstNode;
				if (callee.type === 'Identifier' && callee.name === 'authorizeRecordAccess')
					callsDoor = true;
				if (callee.type === 'Identifier' && CLASSIFIERS.has(callee.name as string)) {
					census.adopters.add(path);
				}
			}
		});
		if (!callsDoor) continue;
		census.scanned.push(path);
		walkAst(ast.program, [], (node, ancestors) => {
			if (!isInlineDoorCodeTest(node)) return;
			const scope =
				[...ancestors].reverse().find((a) => a.type === 'CatchClause') ??
				[...ancestors].reverse().find((a) => FUNCTION_TYPES.has(a.type)) ??
				(ast.program as AstNode);
			const key = `${path}#${unitName(ancestors)}`;
			const loc = node.loc as { start: { line: number } } | undefined;
			const rows = census.inline.get(key) ?? [];
			rows.push({ classified: callsClassifier(scope), line: loc?.start.line ?? 0 });
			census.inline.set(key, rows);
		});
	}
	return census;
}

describe('the record door’s refusal classifier is one (W5 review 3 #2/#9/#10)', () => {
	const census = takeCensus();

	test('FLOOR: the walk sees every known adopter among the door’s callers', () => {
		expect(census.scanned.length).toBeGreaterThanOrEqual(ADOPTERS.length);
		for (const adopter of ADOPTERS) {
			expect(census.adopters.has(adopter), `${adopter} no longer calls the classifier`).toBe(true);
			expect(census.scanned, `${adopter} no longer calls authorizeRecordAccess`).toContain(adopter);
		}
	});

	test('no inline door-code test outside a classifier scope, beyond the named exemptions', () => {
		const offenders: string[] = [];
		for (const [key, rows] of census.inline) {
			if (key in EXEMPT) continue;
			for (const row of rows) if (!row.classified) offenders.push(`${key} (line ${row.line})`);
		}
		expect(
			offenders,
			'classify a write-door refusal with write_door.ts isRecordDoorRefusal / isMembershipRefusal — an exact-code match aborts a batch on its first foreign row',
		).toEqual([]);
	});

	test('every exemption is live (shrink-only) and carries a reason', () => {
		for (const [key, reason] of Object.entries(EXEMPT)) {
			const rows = census.inline.get(key) ?? [];
			expect(
				rows.some((row) => !row.classified),
				`stale exemption ${key}`,
			).toBe(true);
			expect(reason.length).toBeGreaterThan(40);
		}
	});
});

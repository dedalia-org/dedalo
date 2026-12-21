/**
 * P2-14 — only the public-tier RUN LINE drives the scan (hermetic tripwire).
 *
 * THE LAW. `runPublicTierReconcile` runs its scan and its unpublish inside
 * `serializedOperatorRun`, so a boot run, an interval run and an operator's button never
 * stack their probes on the target pool publish and delete share. A door that called
 * `scanPublicTier` / `unpublishGhosts` directly would bypass that line.
 *
 * ASSERTED (Babel AST over src/** + tools/<tool>/server/**, floored at ENGINE_SERVER_FLOOR):
 *   1 no engine file but the owner (src/diffusion/targets/mariadb/public_tier_reconcile.ts)
 *     refers to either name — an import, a re-export, a call, an alias are all references;
 *   2 in the owner, every reference that is not the function's own declaration sits INSIDE
 *     a function passed to `serializedOperatorRun` (judged by its ancestor chain), and there
 *     is at least one of each (the census is not blind);
 *   3 planted sources: an import + a call in another file are 2 references; prose is none; an
 *     owner-shaped source calling the scan OUTSIDE the line is red, inside it is green.
 * Honest limit: a reference reached through a computed member (`mod[name]`) is not seen.
 */

import { describe, expect, test } from 'bun:test';
import { type AstNode, isNameOnly, walkAst } from '../helpers/ast_walk.ts';
import { ENGINE_SERVER_FLOOR, engineServerFiles, parseProgram } from '../helpers/door_census.ts';

const OWNER = 'src/diffusion/targets/mariadb/public_tier_reconcile.ts';
const PHASES = new Set(['scanPublicTier', 'unpublishGhosts']);
const LINE = 'serializedOperatorRun';

interface Reference {
	name: string;
	line: number;
	/** The function's own declaration name — not a use. */
	declaration: boolean;
	/** Inside a function passed to serializedOperatorRun. */
	onTheLine: boolean;
}

/** Is this ancestor chain inside a call `serializedOperatorRun(...)`'s arguments? */
function insideTheLine(ancestors: readonly AstNode[]): boolean {
	return ancestors.some((node) => {
		if (node.type !== 'CallExpression') return false;
		const callee = node.callee as AstNode | undefined;
		return callee?.type === 'Identifier' && callee.name === LINE;
	});
}

/** Every reference to the scan's two phases in one program. */
function phaseReferences(program: AstNode): Reference[] {
	const found: Reference[] = [];
	// `import { x }` carries `x` twice (imported + local, one source position): one reference
	const seen = new Set<number>();
	walkAst(program.body, [], (node, ancestors) => {
		if (node.type !== 'Identifier' || !PHASES.has(String(node.name))) return;
		const parent = ancestors[ancestors.length - 1];
		if (isNameOnly(node, parent)) return;
		const at = Number(node.start);
		if (seen.has(at)) return;
		seen.add(at);
		found.push({
			name: String(node.name),
			line: (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0,
			declaration: parent?.type === 'FunctionDeclaration' && parent.id === node,
			onTheLine: insideTheLine(ancestors),
		});
	});
	return found;
}

/** The owner's uses that are not on the line (its declarations excluded). */
function offLine(references: readonly Reference[]): string[] {
	return references
		.filter((reference) => !reference.declaration && !reference.onTheLine)
		.map((reference) => `${reference.name}:${reference.line}`);
}

describe('P2-14 — only the run line drives the public-tier scan', () => {
	test('1+2 the engine: no other file refers to the phases; the owner uses them only on the line', () => {
		const files = engineServerFiles();
		expect(files.length).toBeGreaterThanOrEqual(ENGINE_SERVER_FLOOR);
		const offenders: string[] = [];
		let owner: Reference[] | null = null;
		for (const { file, source } of files) {
			if (!source.includes('scanPublicTier') && !source.includes('unpublishGhosts')) continue;
			const found = phaseReferences(parseProgram(file, source));
			if (file === OWNER) owner = found;
			else if (found.length > 0) offenders.push(file);
		}
		expect(offenders).toEqual([]);
		if (owner === null) throw new Error(`${OWNER} is not in the engine corpus`);
		const uses = (owner as Reference[]).filter((reference) => !reference.declaration);
		// the floor: the owner is seen USING each phase (a blind census passes vacuously)
		expect(new Set(uses.map((reference) => reference.name))).toEqual(PHASES);
		expect(offLine(owner)).toEqual([]);
	});

	test('3 planted: another file refers; the owner off the line reds, on the line passes', () => {
		const other = "import { scanPublicTier } from './x.ts';\nawait unpublishGhosts([]);";
		expect(phaseReferences(parseProgram('planted.ts', other))).toHaveLength(2);
		expect(phaseReferences(parseProgram('planted.ts', '// scanPublicTier in prose'))).toHaveLength(
			0,
		);
		const offTheLine = `export async function scanPublicTier() {}
export async function unpublishGhosts() {}
export async function door() { return unpublishGhosts(await scanPublicTier()); }`;
		expect(offLine(phaseReferences(parseProgram('owner.ts', offTheLine)))).toEqual([
			'unpublishGhosts:3',
			'scanPublicTier:3',
		]);
		const onTheLine = `export async function scanPublicTier() {}
export async function unpublishGhosts() {}
export function run() { return serializedOperatorRun(async () => unpublishGhosts(await scanPublicTier())); }`;
		expect(offLine(phaseReferences(parseProgram('owner.ts', onTheLine)))).toEqual([]);
	});
});

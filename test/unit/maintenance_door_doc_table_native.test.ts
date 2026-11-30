/**
 * RCX-295 gate — the maintenance manual's per-operation rule table IS the rule
 * the dispatcher enforces (src/core/update/door_class_table.ts).
 *
 *   1. the page's generated block equals renderDoorClassTable() (the table
 *      cannot drift from DOOR_CLASSES — re-render with
 *      `bun run scripts/render_door_classes.ts`);
 *   2. OUTCOME, every row: a maintenance admin who is not the superuser is
 *      refused by enterDoor (perm.superuser_required) exactly when the row says
 *      "the superuser"; a row's dry run, when it has one, admits that admin;
 *   3. the page no longer claims the state-writing operations are root-only.
 *
 * Mutations (each red): enterDoor ignores `superuser: true` → leg 2; a row's
 * rule text says "a maintenance admin" for a superuser door → leg 2; a door
 * re-classed without a re-render → leg 1.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Principal } from '../../src/core/security/permissions.ts';
import { DOOR_CLASSES, type DoorDeps, enterDoor } from '../../src/core/update/door_class.ts';
import {
	currentDoorClassBlock,
	DOOR_TABLE_PAGE,
	renderDoorClassTable,
} from '../../src/core/update/door_class_table.ts';

const page = readFileSync(join(import.meta.dir, '..', '..', DOOR_TABLE_PAGE), 'utf8');

/** A global admin with the maintenance grant — NOT the superuser. */
const ADMIN: Principal = { userId: 2, isGlobalAdmin: true, isDeveloper: true };

/** Seams that would let a destructive door through — the superuser check must refuse first. */
const OPEN_DEPS: DoorDeps = {
	runsRoot: '/nonexistent-zz-door-doc',
	requireBackup: async () => {},
	acquire: async () => ({ release: async () => {} }) as never,
};

/** The page's row for `what`: its "Who may run it" cell. */
function ruleCell(what: string): string {
	const row = page.split('\n').find((line) => line.startsWith(`| \`${what}\` |`));
	expect(row).toBeDefined();
	return (row as string).split(' | ')[2]?.replace(/ \|$/, '') ?? '';
}

/** What enterDoor answers this admin: 'admitted' or the refusal code. */
async function outcome(what: string, options: Record<string, unknown>): Promise<string> {
	try {
		const release = await enterDoor(what, ADMIN, options, OPEN_DEPS);
		await release();
		return 'admitted';
	} catch (error) {
		return String((error as { code?: string }).code);
	}
}

describe('the maintenance page’s door table', () => {
	test('1. the page carries exactly the table rendered from DOOR_CLASSES', () => {
		expect(currentDoorClassBlock(page)).toBe(renderDoorClassTable());
	});

	test('2. each row’s rule is the outcome enterDoor gives a non-superuser maintenance admin', async () => {
		const wrong: string[] = [];
		for (const [what, declared] of Object.entries(DOOR_CLASSES)) {
			const rule = ruleCell(what);
			const real = declared.dryRun === undefined ? {} : { [declared.dryRun.option]: false };
			const expected = rule.startsWith('the superuser') ? 'perm.superuser_required' : 'admitted';
			const got = await outcome(what, real);
			if (got !== expected)
				wrong.push(`${what}: page "${rule}" → expected ${expected}, got ${got}`);
			if (declared.dryRun !== undefined) {
				expect(rule).toMatch(/its dry run( \(the default\))?: a maintenance admin$/);
				const dry = declared.dryRun.absentMeansDry ? {} : { [declared.dryRun.option]: true };
				const gotDry = await outcome(what, dry);
				if (gotDry !== 'admitted') wrong.push(`${what} (dry run): got ${gotDry}`);
			}
		}
		expect(wrong).toEqual([]);
		// the census is not vacuous: both kinds of row exist
		const cells = Object.keys(DOOR_CLASSES).map(ruleCell);
		expect(cells.filter((cell) => cell.startsWith('the superuser')).length).toBeGreaterThan(10);
		expect(cells.filter((cell) => cell === 'a maintenance admin').length).toBeGreaterThan(10);
	});

	test('3. the page no longer says the state-writing operations are root-only', () => {
		expect(page).not.toContain('state-writing operations are root-only');
	});
});

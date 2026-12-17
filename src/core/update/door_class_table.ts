/**
 * The manual's per-operation rule table (docs/core/areas/area_maintenance.md →
 * "Who may run each operation"), RENDERED from DOOR_CLASSES — the table the
 * dispatcher enforces (door_class.ts enterDoor) — so the page cannot claim a
 * rule the code does not hold (RC deep RCX-295: the page said every
 * state-writing operation was root-only while most were open to any
 * maintenance admin). Re-render with `bun run scripts/render_door_classes.ts`;
 * gate: test/unit/maintenance_door_doc_table_native.test.ts (the page equals
 * this render, and each row's rule is the outcome enterDoor gives).
 */

import { DOOR_CLASSES, type DoorDeclaration } from './door_class.ts';

/** The markers fencing the generated block in the page. */
export const DOOR_TABLE_BEGIN =
	'<!-- door-classes:begin — GENERATED from src/core/update/door_class.ts by `bun run scripts/render_door_classes.ts`; never edit by hand -->';
export const DOOR_TABLE_END = '<!-- door-classes:end -->';

/** The page the block lives in, repository-relative. */
export const DOOR_TABLE_PAGE = 'docs/core/areas/area_maintenance.md';

const CLASS_RULE: Readonly<Record<DoorDeclaration['class'], string>> = {
	destructive_shared:
		'the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts',
	update_run: 'the superuser (starts or withdraws an update run)',
	release_build: 'the superuser',
	superuser_state: 'the superuser',
	reversible_admin: 'a maintenance admin',
	read: 'a maintenance admin',
};

/** One row's rule sentence. */
function ruleOf(declared: DoorDeclaration): string {
	const base =
		declared.superuser === true
			? 'the superuser'
			: declared.remedy === true
				? `${CLASS_RULE[declared.class]} — except those open orders: it is their remedy`
				: CLASS_RULE[declared.class];
	const rule =
		declared.superuserWhen === undefined
			? base
			: `${base}; the superuser when ${declared.superuserWhen}`;
	return declared.dryRun === undefined
		? rule
		: `${rule}; its dry run${declared.dryRun.absentMeansDry ? ' (the default)' : ''}: a maintenance admin`;
}

/** The generated block, markers included. */
export function renderDoorClassTable(): string {
	const rows = Object.entries(DOOR_CLASSES)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([what, declared]) => `| \`${what}\` | ${declared.class} | ${ruleOf(declared)} |`);
	return [
		DOOR_TABLE_BEGIN,
		'',
		'| Operation | Class | Who may run it |',
		'|---|---|---|',
		...rows,
		'',
		DOOR_TABLE_END,
	].join('\n');
}

/** The page's current block (markers included), or null when the markers are missing. */
export function currentDoorClassBlock(page: string): string | null {
	const begin = page.indexOf(DOOR_TABLE_BEGIN);
	const end = page.indexOf(DOOR_TABLE_END);
	if (begin < 0 || end < begin) return null;
	return page.slice(begin, end + DOOR_TABLE_END.length);
}

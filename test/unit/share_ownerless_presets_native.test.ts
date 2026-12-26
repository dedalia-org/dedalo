/**
 * SHARE OWNERLESS PRESETS — the one-time ops command (scripts/share_ownerless_presets.ts,
 * owner ruling 2026-12-13). Before the preset ownership rule every row of a
 * preset section was readable by every user; the rule makes an OWNERLESS row
 * (no dd654) public only through dd640. The command sets dd640 = yes on those
 * rows of every preset section except dd655, through the engine's write path.
 *
 * Built here, on the marked suite DB (rows written by this file, swept after):
 *   dd623  ownerless, no dd640        → shared
 *   dd623  ownerless, dd640 = no      → shared (the flag hid nothing before the rule)
 *   dd623  ownerless, dd640 = yes     → untouched (already public)
 *   dd623  owned by B, no dd640       → untouched (an owner's private row)
 *   dd1781 ownerless, no dd640        → shared (a dd623 virtual, by class)
 *   dd655  ownerless, no dd640        → untouched (owner-only: no public arm)
 *   dd25   ownerless, layout blob names its owner, never shared → untouched (RDA-1337)
 *   dd25   ownerless, no owner in the blob → shared
 * Legs: the plan names exactly those; --apply as root shares them through
 * saveComponentData (TM-audited) and a stranger then reads them; a second
 * plan is empty (idempotent); a non-admin --user is refused before any write; a
 * row that gains an owner between plan and apply is skipped ('changed').
 * Mutants (red): dd655 exclusion off; the ownerless test off; the locked
 * re-judgement off.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	applyOwnerlessShares,
	planOwnerlessShares,
	type ShareCandidate,
	shareSections,
} from '../../scripts/share_ownerless_presets.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { SI_NO_YES, YES_NO_SECTION } from '../../src/core/ontology/ontology_tipos.ts';
import {
	PRESET_OWNER_COMPONENT,
	PRESET_PUBLIC_COMPONENT,
	type Principal,
	resolvePrincipal,
	SEARCH_PRESET_SECTION,
	TEMP_PRESET_SECTION,
} from '../../src/core/security/permissions.ts';
import { isRecordInScope } from '../../src/core/security/record_scope.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { scopeBindingSlot } from '../helpers/scope_binding_fixture.ts';

const sb = scopeBindingSlot();
const TABLE = 'matrix_list';
const EXPORT_PRESETS = 'dd1781';
const PRINT_TEMPLATES = 'dd25';
const NO = 2;

const written: { sectionTipo: string; sectionId: number }[] = [];
const ids = {
	ownerless: 0,
	ownerlessNo: 0,
	ownerlessYes: 0,
	owned: 0,
	ownerlessVirtual: 0,
	ownerlessDd655: 0,
	privateTemplate: 0,
	ownerlessTemplate: 0,
};
let stranger: Principal;

const locator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

async function insertRow(
	sectionTipo: string,
	ownerId: number | null,
	flag: number | null,
	layout?: Record<string, unknown>,
): Promise<number> {
	const relation: Record<string, unknown> = {};
	if (ownerId !== null)
		relation[PRESET_OWNER_COMPONENT] = [locator(PRESET_OWNER_COMPONENT, 'dd128', ownerId)];
	if (flag !== null)
		relation[PRESET_PUBLIC_COMPONENT] = [locator(PRESET_PUBLIC_COMPONENT, YES_NO_SECTION, flag)];
	const sectionId = await insertMatrixRecordWithCounter(TABLE, sectionTipo, {
		relation,
		...(layout ? { misc: { dd625: [{ id: 1, value: layout }] } } : {}),
		data: {
			section_id: null,
			section_tipo: sectionTipo,
			diffusion_info: null,
			created_by_user_id: ownerId ?? -1,
		},
	});
	written.push({ sectionTipo, sectionId });
	return sectionId;
}

/** The plan restricted to this file's rows (the suite DB may hold others). */
async function ourPlan(): Promise<ShareCandidate[]> {
	const ours = new Set(written.map((w) => `${w.sectionTipo}/${w.sectionId}`));
	return (await planOwnerlessShares()).filter((c) => ours.has(`${c.sectionTipo}/${c.sectionId}`));
}

const key = (c: { sectionTipo: string; sectionId: number }) => `${c.sectionTipo}/${c.sectionId}`;

async function flagOf(sectionTipo: string, sectionId: number): Promise<unknown> {
	const [row] = (await sql.unsafe(
		`SELECT relation->'${PRESET_PUBLIC_COMPONENT}' AS flag FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as { flag: unknown }[];
	return row?.flag ?? null;
}

async function tmRows(sectionTipo: string, sectionId: number): Promise<number> {
	const [row] = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3',
		[sectionTipo, sectionId, PRESET_PUBLIC_COMPONENT],
	)) as { n: number }[];
	return row?.n ?? 0;
}

/** The newest dd640 TM row's first locator, as [section_tipo, section_id]. */
async function newestTmFlag(sectionTipo: string, sectionId: number): Promise<unknown> {
	const [row] = (await sql.unsafe(
		'SELECT data FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 ORDER BY id DESC LIMIT 1',
		[sectionTipo, sectionId, PRESET_PUBLIC_COMPONENT],
	)) as { data: Record<string, unknown>[] }[];
	const first = row?.data?.[0];
	return first === undefined ? null : [first.section_tipo, Number(first.section_id)];
}

describe.if(DB_READY)('share_ownerless_presets: the one-time ops command', () => {
	beforeAll(async () => {
		await assertTestDatabase('share_ownerless_presets_native');
		await sb.install([[SEARCH_PRESET_SECTION, SEARCH_PRESET_SECTION]]);
		stranger = await resolvePrincipal(sb.userA);
		ids.ownerless = await insertRow(SEARCH_PRESET_SECTION, null, null);
		ids.ownerlessNo = await insertRow(SEARCH_PRESET_SECTION, null, NO);
		ids.ownerlessYes = await insertRow(SEARCH_PRESET_SECTION, null, SI_NO_YES);
		ids.owned = await insertRow(SEARCH_PRESET_SECTION, sb.userB, null);
		ids.ownerlessVirtual = await insertRow(EXPORT_PRESETS, null, null);
		ids.privateTemplate = await insertRow(PRINT_TEMPLATES, null, null, {
			owner_user_id: String(sb.userB),
			visibility: 'user',
		});
		ids.ownerlessTemplate = await insertRow(PRINT_TEMPLATES, null, null, { name: 'old' });
		ids.ownerlessDd655 = await insertRow(TEMP_PRESET_SECTION, null, null);
	});
	afterAll(async () => {
		try {
			for (const row of written) {
				await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
					row.sectionTipo,
					row.sectionId,
				]);
				await sql.unsafe(
					'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
					[row.sectionTipo, row.sectionId],
				);
			}
		} finally {
			await sb.release();
		}
	});

	test('the covered sections: dd623 and its virtuals, never dd655', async () => {
		const sections = await shareSections();
		expect(sections).toContain(SEARCH_PRESET_SECTION);
		expect(sections).toContain(EXPORT_PRESETS);
		expect(sections).not.toContain(TEMP_PRESET_SECTION);
	});

	test('the plan names exactly the ownerless, not-yet-public rows (dd655 excluded)', async () => {
		const plan = await ourPlan();
		expect(plan).toHaveLength(4);
		expect(plan.map(key).sort()).toEqual(
			[
				`${SEARCH_PRESET_SECTION}/${ids.ownerless}`,
				`${SEARCH_PRESET_SECTION}/${ids.ownerlessNo}`,
				`${EXPORT_PRESETS}/${ids.ownerlessVirtual}`,
				`${PRINT_TEMPLATES}/${ids.ownerlessTemplate}`,
			].sort(),
		);
		const flags = Object.fromEntries(plan.map((c) => [key(c), c.publicFlag]));
		expect(flags[`${SEARCH_PRESET_SECTION}/${ids.ownerlessNo}`]).toBe('no');
		expect(flags[`${SEARCH_PRESET_SECTION}/${ids.ownerless}`]).toBe('absent');
		// before: the stranger cannot read an ownerless, non-public row
		expect(await isRecordInScope(SEARCH_PRESET_SECTION, ids.ownerless, stranger)).toBe(false);
	});

	test('a non-admin --user is refused before any write', async () => {
		const plan = await ourPlan();
		await expect(applyOwnerlessShares(plan, sb.userB)).rejects.toThrow(/not a global admin/);
		for (const c of plan) expect(await tmRows(c.sectionTipo, c.sectionId)).toBe(0);
	});

	test('a row that gains an owner between plan and apply is skipped, unchanged', async () => {
		const plan = await ourPlan();
		const moved = plan.find(
			// the section too: each section has its own counter, so ids repeat between them
			(c) => c.sectionTipo === EXPORT_PRESETS && c.sectionId === ids.ownerlessVirtual,
		) as ShareCandidate;
		await sql.unsafe(
			`UPDATE ${TABLE} SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), '{${PRESET_OWNER_COMPONENT}}', $3::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[
				EXPORT_PRESETS,
				ids.ownerlessVirtual,
				JSON.stringify([locator(PRESET_OWNER_COMPONENT, 'dd128', sb.userB)]),
			],
		);
		try {
			const outcomes = await applyOwnerlessShares([moved], -1);
			expect(outcomes.get(moved)).toBe('changed');
			expect(await flagOf(EXPORT_PRESETS, ids.ownerlessVirtual)).toBeNull();
			expect(await tmRows(EXPORT_PRESETS, ids.ownerlessVirtual)).toBe(0);
		} finally {
			await sql.unsafe(
				`UPDATE ${TABLE} SET relation = relation - '${PRESET_OWNER_COMPONENT}' WHERE section_tipo = $1 AND section_id = $2`,
				[EXPORT_PRESETS, ids.ownerlessVirtual],
			);
		}
	});

	test('--apply as root shares them through the write path; a stranger reads them; idempotent', async () => {
		const plan = await ourPlan();
		const outcomes = await applyOwnerlessShares(plan, -1);
		expect([...outcomes.values()]).toEqual(plan.map(() => 'shared'));
		for (const c of plan) {
			const flag = (await flagOf(c.sectionTipo, c.sectionId)) as Record<string, unknown>[];
			expect(flag.map((l) => [l.section_tipo, Number(l.section_id)])).toEqual([
				[YES_NO_SECTION, SI_NO_YES],
			]);
			// audited: the newest TM row holds the yes (a row whose dd640 said no also gets the
			// engine's prior-value row first)
			expect(await newestTmFlag(c.sectionTipo, c.sectionId)).toEqual([YES_NO_SECTION, SI_NO_YES]);
			expect(await isRecordInScope(c.sectionTipo, c.sectionId, stranger)).toBe(true);
		}
		expect(await flagOf(PRINT_TEMPLATES, ids.privateTemplate)).toBeNull();
		// untouched: the owner's private row, the already-public row, dd655
		expect(await flagOf(SEARCH_PRESET_SECTION, ids.owned)).toBeNull();
		expect(await tmRows(SEARCH_PRESET_SECTION, ids.ownerlessYes)).toBe(0);
		expect(await flagOf(TEMP_PRESET_SECTION, ids.ownerlessDd655)).toBeNull();
		expect(await isRecordInScope(SEARCH_PRESET_SECTION, ids.owned, stranger)).toBe(false);
		// idempotent: nothing left to plan
		expect(await ourPlan()).toEqual([]);
	});
});

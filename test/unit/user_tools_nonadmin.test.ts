/**
 * Phase 6 gate: the NON-ADMIN user_tools filter (PHP tool_common::
 * get_user_tools non-superuser path) — profile-granted tools (the dd234
 * profile record's dd1067 locators into the dd1324 registry) plus tools
 * flagged always_active (dd1601). The always_active half is derived from the
 * registry; the granted half is the profile this file BUILDS (RDA-1645).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { aiCapabilities, toolOfferedByCapabilities } from '../../src/ai/api/capabilities.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { invalidateAllToolCaches } from '../../src/core/tools/cache.ts';
import { getSuperuserUserTools, getUserTools } from '../../src/core/tools/registry.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { profileIdentities, profileOf } from '../helpers/profile_identities.ts';
import {
	resolveRestrictedToolRegistryId,
	toolGrantLocator,
} from '../helpers/tool_grant_fixture.ts';

const NON_ADMIN_USER = 947_301;
/** Restricted tools the profile grants; the decoy is a locator to ANOTHER section with the id of a third. */
const GRANTED = ['tool_export', 'tool_propagate_component_data'];
const NOT_GRANTED = 'tool_update_cache';

const identity = profileIdentities('zz_user_tools', {
	reader: { userId: NON_ADMIN_USER, project: 947_331, grants: [], tools: GRANTED },
});

async function installReader(): Promise<void> {
	await identity.install();
	const locators = await Promise.all(GRANTED.map((tool, i) => toolGrantLocator(tool, i + 1)));
	const decoy = {
		...(await toolGrantLocator(NOT_GRANTED, 3)),
		section_id: await resolveRestrictedToolRegistryId(NOT_GRANTED),
		section_tipo: 'dd128',
	};
	await sql.unsafe(
		`UPDATE matrix_profiles SET relation = $2::text::jsonb
		 WHERE section_tipo = 'dd234' AND section_id = $1`,
		[profileOf(NON_ADMIN_USER), encodeForJsonb({ dd1067: [decoy, ...locators] })],
	);
	invalidateAllToolCaches();
}

/** The DB-derived expected tool names for one user (the PHP filter, in SQL). */
async function expectedToolNames(userId: number): Promise<Set<string>> {
	const rows = (await sql.unsafe(
		`SELECT t.string->'dd1326'->0->>'value' AS name
		 FROM matrix_tools t
		 WHERE t.section_tipo = 'dd1324'
		   AND t.relation->'dd1354' @> '[{"section_id":"1","section_tipo":"dd64"}]'
		   AND (
			 t.relation->'dd1601' @> '[{"section_id":"1","section_tipo":"dd64"}]'
			 OR t.section_id IN (
				SELECT (grant_item->>'section_id')::int
				FROM matrix_profiles p,
					 jsonb_array_elements(COALESCE(p.relation->'dd1067', '[]'::jsonb)) AS grant_item
				WHERE p.section_tipo = 'dd234'
				  AND grant_item->>'section_tipo' = 'dd1324'
				  AND p.section_id = (
					SELECT (u.relation->'dd1725'->0->>'section_id')::int
					FROM matrix_users u WHERE u.section_id = $1
				  )
			 )
		   )`,
		[userId],
	)) as { name: string | null }[];
	return new Set(rows.map((row) => row.name).filter((name): name is string => name !== null));
}

describe.if(DB_READY)('non-admin user_tools filter (Phase 6 gate)', () => {
	beforeAll(installReader);
	afterAll(async () => {
		await identity.sweep();
		invalidateAllToolCaches();
	});

	test('a non-admin receives exactly the profile grants + always_active tools', async () => {
		const expected = await expectedToolNames(NON_ADMIN_USER);
		const tools = await getUserTools(NON_ADMIN_USER, false);
		const names = tools.map((tool) => tool.name);
		expect(new Set(names)).toEqual(expected);
		// Not only the always_active floor: what the profile grants is there, and the decoy's tool is not.
		expect(names).toEqual(expect.arrayContaining(GRANTED));
		expect(names).not.toContain(NOT_GRANTED);
		// The fixture user must see FEWER tools than the superuser (a real filter).
		const all = await getSuperuserUserTools();
		expect(tools.length).toBeLessThan(all.length);
	});

	test('a user with NO profile gets only the always_active floor (fail-closed)', async () => {
		const tools = await getUserTools(999999, false);
		const alwaysActive = (await sql.unsafe(
			`SELECT string->'dd1326'->0->>'value' AS name FROM matrix_tools
			 WHERE section_tipo = 'dd1324'
			   AND relation->'dd1354' @> '[{"section_id":"1","section_tipo":"dd64"}]'
			   AND relation->'dd1601' @> '[{"section_id":"1","section_tipo":"dd64"}]'`,
			[],
		)) as { name: string | null }[];
		expect(new Set(tools.map((tool) => tool.name))).toEqual(
			new Set(alwaysActive.map((row) => row.name).filter((name): name is string => name !== null)),
		);
	});

	test('the admin path is every active tool the AI capabilities offer', async () => {
		const viaFilter = await getUserTools(-1, true);
		const superuser = await getSuperuserUserTools();
		// The capability filter (src/ai/api/capabilities.ts) applies to root too: a hidden
		// AI tool is neither offered nor granted to anyone. tool_identify is withdrawn
		// until its redesign (WC-2026-10-29-ai-capabilities-page-globals, addendum).
		const capabilities = await aiCapabilities();
		expect(viaFilter).toEqual(
			superuser.filter((tool) => toolOfferedByCapabilities(tool.name, capabilities)),
		);
		expect(superuser.some((tool) => tool.name === 'tool_identify')).toBe(true);
		expect(viaFilter.some((tool) => tool.name === 'tool_identify')).toBe(false);
	});
});

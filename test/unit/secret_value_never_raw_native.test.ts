/**
 * A SECRET VALUE IS NEVER SERVED RAW (owner ruling D3, 2026-11-30 — RC deep
 * audit RCX-134 read_raw, RCX-136 tool_export dedalo_raw;
 * WC-2026-09-30-password-hash-never-served, addendum 2026-11-30).
 *
 * The resolved read masked dd133; the doors that hand out a STORED SLICE did
 * not: read_raw (component and section) and the dedalo_raw export served the
 * Argon2id hash (or a v6 AES blob) to any profile holding a read grant on
 * (dd128, dd133). The rule now lives at one primitive
 * (security/secret_value.ts) every raw door passes through, keyed on the
 * ontology model's `secretValue` facet.
 *
 * Proven as the STRONGEST principal (root, level 3 everywhere): if root gets
 * the mask, no grant unmasks it. The hash is a fresh sentinel; the assertion
 * is that its bytes appear NOWHERE in any door's answer, and the mask does.
 * The secretValue model set is derived from the descriptor registry: a new
 * secret model fails the census until its door coverage is stated here.
 *
 * Situation: the ACL identity fixture's non-admin account on the suite DB.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readRaw } from '../../src/core/api/handlers/read_raw.ts';
import { allComponentModels } from '../../src/core/components/registry.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { SECRET_MASK } from '../../src/core/resolve/component_data.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import type { ToolActionContext, ToolResponse } from '../../src/core/tools/module.ts';
import { toolExportGetExportGrid } from '../../tools/tool_export/server/tool_export.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';

const USERS = 'dd128';
const PASSWORD = 'dd133';

let root!: Principal;
let sentinel = '';
const sqo = () => ({
	section_tipo: [USERS],
	limit: 0,
	offset: 0,
	filter_by_locators: [{ section_tipo: USERS, section_id: String(ACL_NON_ADMIN_USER_ID) }],
});

/** The digest half of the sentinel hash — unique bytes that must leak nowhere. */
function digestOf(hash: string): string {
	return hash.split('$').at(-1) as string;
}

function expectNoLeak(answer: unknown): void {
	const text = JSON.stringify(answer);
	expect(text).not.toContain(digestOf(sentinel));
	expect(text).not.toContain('$argon2');
	expect(text).toContain(SECRET_MASK);
}

beforeAll(async () => {
	await assertTestDatabase('secret_value_never_raw_native');
	await installAclIdentityFixture();
	root = await resolvePrincipal(-1);
	sentinel = await Bun.password.hash(`sentinel-${crypto.randomUUID()}`, ARGON2_OPTIONS);
	const rows = (await sql.unsafe(
		`UPDATE matrix_users
		    SET string = COALESCE(string, '{}'::jsonb) || jsonb_build_object('dd133', $2::text::jsonb)
		  WHERE section_tipo = 'dd128' AND section_id = $1 RETURNING section_id`,
		[ACL_NON_ADMIN_USER_ID, JSON.stringify([{ id: 1, lang: 'lg-nolan', value: sentinel }])],
	)) as unknown[];
	expect(rows).toHaveLength(1);
});

afterAll(async () => {
	await removeAclIdentityFixture();
});

describe('the secretValue census (derived from the descriptor registry)', () => {
	test('every secret model is covered here — today component_password, dd133', async () => {
		const secret = allComponentModels()
			.filter((model) => model.secretValue === true)
			.map((model) => model.model);
		expect(secret).toEqual(['component_password']);
		expect(await getModelByTipo(PASSWORD)).toBe('component_password');
	});
});

describe('read_raw', () => {
	test("type 'component': the mask, never the stored hash", async () => {
		const answer = await readRaw(
			{ sectionTipo: USERS, tipo: PASSWORD, type: 'component', sqo: sqo() },
			root,
		);
		expect(answer.result).toHaveLength(1);
		expect(answer.result[0]).toEqual([{ id: 1, lang: 'lg-nolan', value: SECRET_MASK }]);
		expectNoLeak(answer);
	});

	test('a caller-supplied model cannot dodge it (keyed on the ontology model)', async () => {
		const answer = await readRaw(
			{
				sectionTipo: USERS,
				tipo: PASSWORD,
				model: 'component_input_text',
				type: 'component',
				sqo: sqo(),
			},
			root,
		);
		expectNoLeak(answer);
	});

	test("type 'section': the row's string column carries the mask under dd133", async () => {
		const answer = await readRaw(
			{ sectionTipo: USERS, tipo: USERS, type: 'section', sqo: sqo() },
			root,
		);
		expect(answer.result).toHaveLength(1);
		const row = answer.result[0] as { string: Record<string, unknown> };
		expect(row.string[PASSWORD]).toEqual([{ id: 1, lang: 'lg-nolan', value: SECRET_MASK }]);
		expectNoLeak(answer);
	});

	test('an internal (principal-less) raw read is a door too: masked', async () => {
		expectNoLeak(
			await readRaw({ sectionTipo: USERS, tipo: PASSWORD, type: 'component', sqo: sqo() }),
		);
		expectNoLeak(await readRaw({ sectionTipo: USERS, tipo: USERS, type: 'section', sqo: sqo() }));
	});
});

describe("tool_export 'dedalo_raw'", () => {
	test('a hand-built dd133 column exports the mask, never the hash', async () => {
		const context = {
			principal: root,
			userId: -1,
			background: false,
			options: {
				section_tipo: USERS,
				model: 'section',
				data_format: 'dedalo_raw',
				breakdown: 'default',
				ar_ddo_to_export: [
					{ path: [{ section_tipo: USERS, component_tipo: PASSWORD, name: PASSWORD }] },
				],
				sqo: sqo(),
			},
		} as ToolActionContext;
		const response: ToolResponse = await toolExportGetExportGrid(context);
		const data = response.data as { rows: unknown[] };
		expect(Array.isArray(data?.rows)).toBe(true);
		expectNoLeak(data);
	});
});

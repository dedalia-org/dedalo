/**
 * Append-only-log search-field restriction (WC-045, 2026-07-21).
 *
 * The edit-mode search "FIELDS" panel (dd_core_api::get_section_elements_context
 * → buildSectionElementsContext) appends the shared section-info group dd196
 * (Created/Modified by user + date, First/Last publication + user) to every
 * section with its own elements, shown to global admins. On an append-only log
 * that editorial metadata is meaningless as a search dimension, so two sections
 * omit the dd196 group (and its children) via SUPPRESS_SECTION_INFO:
 *   - dd542 (Activity): deliberate divergence from PHP (sibling of WC-044).
 *   - dd15 (Time Machine): PHP-parity restoration — PHP empties section_info for
 *     the TM section (class.common.php:3759); the TS port never enforced it.
 *
 * The exclusion is section-SCOPED, not a global change to dd196 — which is why
 * the scope-control section (dd128) still carries it for the same admin
 * principal. Model-level ar_components_exclude cannot express this: dd196's
 * children are date/relation models, the same models as legitimate log fields.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	ACTIVITY_SECTION_TIPO,
	AUDIT_TIPOS,
	TIME_MACHINE_SECTION_TIPO,
} from '../../src/core/concepts/section.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { buildSectionElementsContext } from '../../src/core/resolve/section_elements_context.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { searchElementGrant } from '../../src/core/security/search_element_grant.ts';
import { profileIdentities } from '../helpers/profile_identities.ts';

const SECTION_INFO_GROUP_TIPO = 'dd196';
const USERS_SECTION_TIPO = 'dd128'; // scope control (has its own elements → gets dd196)

interface Entry {
	tipo?: string;
	parent?: unknown;
}

async function elements(sectionTipo: string): Promise<Entry[]> {
	// resolvePrincipal(-1) is the global admin — the only role dd196 is ever
	// offered to, so the suppression is observable here (a non-admin never sees it).
	const principal = await resolvePrincipal(-1);
	return runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, () =>
		buildSectionElementsContext(principal, {
			ar_section_tipo: [sectionTipo],
		}),
	) as Promise<Entry[]>;
}

// Each suppressed section: the tipo + the real fields that MUST survive (the
// section entry itself plus its own searchable components).
const SUPPRESSED = [
	{
		label: 'Activity',
		tipo: ACTIVITY_SECTION_TIPO, // dd542
		// section, Who, IP, What, Where, When, Data
		required: ['dd542', 'dd543', 'dd544', 'dd545', 'dd546', 'dd547', 'dd551'],
	},
	{
		label: 'Time Machine',
		tipo: TIME_MACHINE_SECTION_TIPO, // dd15
		// the section entry must survive; its own TM columns stay offered too —
		// General, Id, section_id, section_tipo, Where, When, Who, Process, Value.
		// The TM floor is a RULE grant (also for root), and the search family
		// refuses rule bases but this one on dd15's own elements (C2 RCY-011
		// regression, search_element_grant.ts grantedLevel): a gate naming only
		// 'dd15' stayed green while every column vanished.
		required: [
			'dd15',
			'dd1532',
			'dd1573',
			'dd1212',
			'dd1772',
			'dd577',
			'dd559',
			'dd578',
			'dd1371',
			'dd1574',
		],
	},
];

describe('append-only-log search-field restriction (WC-045)', () => {
	for (const { label, tipo, required } of SUPPRESSED) {
		test(`${label} (${tipo}) omits the dd196 section-info group and every dd196 child`, async () => {
			const ctx = await elements(tipo);
			const tipos = new Set(ctx.map((e) => e.tipo));

			// the group itself
			expect(tipos.has(SECTION_INFO_GROUP_TIPO)).toBe(false);
			// the four named audit children
			for (const child of Object.values(AUDIT_TIPOS)) {
				expect(tipos.has(child), `${child} (dd196 child) must be absent`).toBe(false);
			}
			// robust catch-all: no entry may hang under dd196 (covers the publication
			// children whose tipos are not hardcoded in TS).
			for (const entry of ctx) {
				expect(entry.parent, `no entry may have parent ${SECTION_INFO_GROUP_TIPO}`).not.toBe(
					SECTION_INFO_GROUP_TIPO,
				);
			}
		});

		test(`${label} (${tipo}) still offers its real fields + the section entry`, async () => {
			const ctx = await elements(tipo);
			const tipos = new Set(ctx.map((e) => e.tipo));
			for (const req of required) {
				expect(tipos.has(req), `${req} must be present`).toBe(true);
			}
		});
	}

	test('the dd15 TM floor counts on dd15 OWN elements only: a foreign tipo stays refused (E1 breadth)', async () => {
		const root = await resolvePrincipal(-1);
		// FLOOR: the own column is admitted (the rule basis counts here)…
		expect(await searchElementGrant(root, TIME_MACHINE_SECTION_TIPO, 'dd578')).toBe(1);
		// …a foreign tipo is not, though getPermissions(dd15, X) = 1 for ANY X.
		expect(await searchElementGrant(root, TIME_MACHINE_SECTION_TIPO, USERS_SECTION_TIPO)).toBe(0);
		expect(await searchElementGrant(root, TIME_MACHINE_SECTION_TIPO, 'dd132')).toBe(0);
	});

	describe('the TM floor counted for a NON-admin outside a TM scope (review of the dd15 fold)', () => {
		// Root's rule level is already 1, so a mutant forcing the counted level to 1
		// survives every root probe — and would hand an unscoped non-admin family
		// level 1 on (dd15, dd578), resolving dd128 user chips without TM access.
		const IDENTITIES = profileIdentities('activity_search_fields', {
			reader: {
				userId: 947312,
				project: 947321,
				grants: [
					[USERS_SECTION_TIPO, USERS_SECTION_TIPO, 1],
					[USERS_SECTION_TIPO, 'dd132', 1],
				],
			},
		});
		let reader: Principal;
		beforeAll(async () => {
			reader = (await IDENTITIES.install()).reader;
		}, 60_000);
		afterAll(() => IDENTITIES.sweep(), 60_000);

		test('an unscoped non-admin holds 0 on dd15 own columns; its profile grant still counts', async () => {
			// FLOOR: the principal is real — its PROFILE grant is counted.
			expect(await searchElementGrant(reader, USERS_SECTION_TIPO, 'dd132')).toBe(1);
			expect(await searchElementGrant(reader, TIME_MACHINE_SECTION_TIPO, 'dd578')).toBe(0);
			expect(
				await searchElementGrant(reader, TIME_MACHINE_SECTION_TIPO, TIME_MACHINE_SECTION_TIPO),
			).toBe(0);
		});
	});

	test('scope control: a non-suppressed section (dd128) still gets dd196', async () => {
		const ctx = await elements(USERS_SECTION_TIPO);
		const tipos = new Set(ctx.map((e) => e.tipo));
		expect(tipos.has(SECTION_INFO_GROUP_TIPO)).toBe(true);
	});
});

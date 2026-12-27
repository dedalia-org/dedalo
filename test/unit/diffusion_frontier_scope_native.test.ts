/**
 * DIFFUSION FRONTIER SCOPE — the public tier's frontier matches the matrix's
 * publication flag for EVERY record a publication run reaches, and the
 * frontier obeys the ELEMENT-scope policy DIFFUSION_SPEC §8.8 records
 * (audit 2026-08-26 P1-12: CARRY-03 / DIFF-C).
 *
 * TWO LAWS, on the repo-owned `zzdif` domain (test/helpers/zzdif_diffusion_domain.ts
 * — a primary section with a portal hop into a linked section, five primaries
 * of which one is flagged unpublishable, two linked records):
 *
 *   1. FLAG ↔ FRONTIER (census TOTAL over the run). A global-admin run over
 *      the sql element drains the frontier; for EVERY record it emits —
 *      primary AND frontier — the gate's status equals the matrix's own
 *      dd64 flag read raw from the record. Non-degenerate: the run must emit
 *      at least the fixture's seven records, both sections, both statuses.
 *      MUTATION CONTROL inside the test: flipping one FRONTIER record's flag
 *      to "no" in the matrix flips its status to 'unpublish' on the next run
 *      (the resolver reads the record, not a cache of the fixture).
 *
 *   2. ELEMENT SCOPE, DROP + LEDGER (the CARRY-03 policy). A non-admin
 *      principal holding a grant on the PRIMARY section and NONE on the
 *      linked one runs the same element: the primaries are emitted, the
 *      frontier records are DROPPED — never emitted, never 'unpublish'ed (a
 *      caller who cannot READ a record must not be able to REMOVE it from the
 *      public tier) — and a `[frontier] REFUSED` ledger line names the
 *      section. Non-degenerate: the same run as the admin emits the frontier.
 *
 *   3. MATRIX ADDRESSES ONLY (2026-09-24). A stored locator whose id is NOT a
 *      record address — a padded '0940101' (an external remote id's shape) or
 *      junk 'abc' — is DROPPED by the run with a ledger line: never
 *      Number()-ed into local record 940101, never emitted as 'unpublish'
 *      (that removed a public record the run never read), never throwing the
 *      run down. readMatrixRecords itself refuses a non-address.
 *
 *   4. HOP TARGETS (RCY-242). A hop target the scoped caller cannot read
 *      projects no value into the owner's row (LAW 4); 5. the iconography hop
 *      fn's scenes, its terms, a term with no record address and a term whose
 *      LABEL crosses into another record likewise (LAW 5 — the plan's portal
 *      field recovered as a get_diffusion_iconography field); 6. the
 *      production wiring of the ANCESTOR chain and of the iri LABEL FRAME
 *      (LAW 6 — a reached ancestor / frame target the caller cannot read lends
 *      the row nothing). The builders' own legs and the producer census:
 *      diffusion_reached_target_frontier.
 *
 * The scoped identity is the shared ACL fixture's non-admin user with grants
 * added by this file (on the primary section; per leg on the `zzdfr` reached
 * sections — removed after). The reached records live in this file's own
 * `zzdfr` scratch situation (term, crossing-term, hidden, ancestor and frame
 * sections on matrix_test), built and dropped here.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { compileElementPlan } from '../../src/diffusion/plan/compile.ts';
import type { PublicationPlan } from '../../src/diffusion/plan/types.ts';
import {
	buildVirtualDiffusionTree,
	type VirtualDiffusionTree,
} from '../../src/diffusion/plan/virtual_tree.ts';
import { resolvePublication } from '../../src/diffusion/resolve/resolver.ts';
import { readMatrixRecords } from '../../src/diffusion/resolve/selection.ts';
import {
	ACL_ADMIN_USER_ID,
	ACL_NON_ADMIN_PROFILE_ID,
	ACL_NON_ADMIN_USER_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import {
	dropZzdifDomain,
	ensureZzdifDomain,
	ZZDIF_DOMAIN_NAME,
	ZZDIF_ELEMENT,
	ZZDIF_EXTRA_PUBLISHABLE_IDS,
	ZZDIF_LINKED_IDS,
	ZZDIF_LINKED_PUBLICATION,
	ZZDIF_LINKED_SECTION,
	ZZDIF_PORTAL,
	ZZDIF_PUBLICATION,
	ZZDIF_PUBLISHABLE_ID,
	ZZDIF_SECTION,
	ZZDIF_UNPUBLISHABLE_ID,
} from '../helpers/zzdif_diffusion_domain.ts';

const TABLE = 'matrix_test';
/** The fixture's component_publication tipos (primary / linked). */
const PUBLICATION_OF: Record<string, string> = {
	[ZZDIF_SECTION]: ZZDIF_PUBLICATION,
	[ZZDIF_LINKED_SECTION]: ZZDIF_LINKED_PUBLICATION,
};
/** dd64: 1 = yes, 2 = no. */
const YES = 1;
const NO = 2;

const ADMIN: Principal = { userId: ACL_ADMIN_USER_ID, isGlobalAdmin: true, isDeveloper: false };
const SCOPED: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};

let tree: VirtualDiffusionTree;
let plan: PublicationPlan;

interface Emitted {
	sectionTipo: string;
	sectionId: number;
	status: 'publish' | 'unpublish';
}

/** One full run (primaries + frontier) as the flat record list it emitted. */
async function run(principal: Principal): Promise<Emitted[]> {
	const out: Emitted[] = [];
	for await (const batch of resolvePublication(plan, {
		sectionTipo: ZZDIF_SECTION,
		runStartedAt: 1_751_700_000,
		tree,
		principal,
		maxLevels: 1,
	})) {
		for (const record of batch.records) {
			out.push({
				sectionTipo: record.sectionTipo,
				sectionId: Number(record.sectionId),
				status: record.status,
			});
		}
	}
	return out.sort(
		(a, b) => a.sectionTipo.localeCompare(b.sectionTipo) || a.sectionId - b.sectionId,
	);
}

/** The matrix's OWN flag for a record, read raw (the resolver's gate is NOT consulted). */
async function matrixFlag(
	sectionTipo: string,
	sectionId: number,
): Promise<'publish' | 'unpublish'> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3->0 AS first FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId, PUBLICATION_OF[sectionTipo] as string],
	)) as { first: { section_tipo?: string; section_id?: number | string } | string | null }[];
	const first = typeof rows[0]?.first === 'string' ? JSON.parse(rows[0].first) : rows[0]?.first;
	return first?.section_tipo === 'dd64' && Number(first?.section_id) === YES
		? 'publish'
		: 'unpublish';
}

async function setFlag(sectionTipo: string, sectionId: number, value: number): Promise<void> {
	const updated = (await sql.unsafe(
		`UPDATE "${TABLE}" SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), $4::text[], $3::text::jsonb)
		 WHERE section_tipo = $1 AND section_id = $2 RETURNING section_id`,
		[
			sectionTipo,
			sectionId,
			encodeForJsonb([{ section_tipo: 'dd64', section_id: value }]),
			`{${PUBLICATION_OF[sectionTipo]}}`,
		],
	)) as unknown[];
	if (updated.length !== 1) {
		throw new Error(
			`frontier_scope gate: the flag write touched ${updated.length} rows — the fixture is not where this gate thinks`,
		);
	}
}

/** Grant the scoped profile the PRIMARY section (and nothing on the linked one). */
async function grantPrimaryToScopedProfile(): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_profiles
		 SET misc = jsonb_set(COALESCE(misc, '{}'::jsonb), '{dd774}', COALESCE(misc->'dd774', '[]'::jsonb) || $2::text::jsonb)
		 WHERE section_tipo = 'dd234' AND section_id = $1`,
		[
			ACL_NON_ADMIN_PROFILE_ID,
			encodeForJsonb([
				{ id: 90, tipo: ZZDIF_SECTION, section_tipo: ZZDIF_SECTION, value: 2 },
				{ id: 91, tipo: ZZDIF_PORTAL, section_tipo: ZZDIF_SECTION, value: 2 },
			]),
		],
	);
	clearAclIdentityCaches();
}

/** dd774 grant ids this file adds per leg (revoked in each leg's finally). */
const GRANT_LINKED = 92;
const GRANT_TERM = 93;
const GRANT_CROSS = 94;
const GRANT_HIDDEN = 95;
const GRANT_IRI = 96;
const GRANT_AREA = 97;

/** Add dd774 grants (each `{id, tipo, section_tipo, value}`) to the scoped profile. */
async function addGrants(entries: { id: number; tipo: string }[]): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_profiles
		 SET misc = jsonb_set(COALESCE(misc, '{}'::jsonb), '{dd774}', COALESCE(misc->'dd774', '[]'::jsonb) || $2::text::jsonb)
		 WHERE section_tipo = 'dd234' AND section_id = $1`,
		[
			ACL_NON_ADMIN_PROFILE_ID,
			encodeForJsonb(entries.map(({ id, tipo }) => ({ id, tipo, section_tipo: tipo, value: 2 }))),
		],
	);
	clearAclIdentityCaches();
}

/** Remove the dd774 grants this file added, by id. */
async function revokeGrants(ids: number[]): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_profiles
		 SET misc = jsonb_set(misc, '{dd774}', COALESCE(
		   (SELECT jsonb_agg(grant_entry) FROM jsonb_array_elements(misc->'dd774') AS grant_entry
		    WHERE NOT ((grant_entry->>'id') = ANY($2::text[]))), '[]'::jsonb))
		 WHERE section_tipo = 'dd234' AND section_id = $1`,
		[ACL_NON_ADMIN_PROFILE_ID, ids.map(String)],
	);
	clearAclIdentityCaches();
}

// ---- the `zzdfr` reached-target situation (LAW 5 terms, LAW 6) -------------
/** A term section (literal term, parent component). */
const R_TERM = 'zzdfr1';
const R_TERM_NAME = 'zzdfr2';
const R_TERM_PARENT = 'zzdfr3';
/** A term section whose section_map term is a RELATION into R_HIDDEN. */
const R_CROSS = 'zzdfr10';
const R_CROSS_REL = 'zzdfr11';
/** The record a crossing label / an ancestor reaches, never granted. */
const R_HIDDEN = 'zzdfr20';
const R_HIDDEN_NAME = 'zzdfr21';
const R_HIDDEN_PARENT = 'zzdfr23';
/** The iri label frame's target section (never granted) + the iri component. */
const R_FRAME = 'zzdfr50';
const R_IRI_HOLDER = 'zzdfr60';
const R_IRI = 'zzdfr61';
/** A term section whose term is a TEXT AREA with a person mark naming R_HIDDEN/1. */
const R_AREA = 'zzdfr70';
const R_AREA_TEXT = 'zzdfr71';
/** The iri label frame node + its label component (core dd nodes). */
const IRI_FRAME = 'dd560';
const IRI_FRAME_LABEL = 'dd1715';

const TERM_LABEL = 'Reached term zzdfr';
const HIDDEN_LABEL = 'Hidden name zzdfr';
const FRAME_LABEL = 'Secret frame label zzdfr';

const nolan = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];
const rSection = (tipo: string) => ({
	tipo,
	parent: 'test1',
	model: 'section',
	term: { 'lg-eng': `zz dfr ${tipo}` },
	relations: [{ tipo: 'test24' }],
});
const rTermMap = (tipo: string, parent: string, termTipo: string, parentTipo?: string) => ({
	tipo,
	parent,
	model: 'section_map',
	properties: {
		thesaurus: { term: termTipo, ...(parentTipo === undefined ? {} : { parent: parentTipo }) },
	},
});

const REACHED = situation({
	name: 'diffusion frontier: reached targets',
	tld: 'zzdfr',
	nodes: [
		rSection(R_TERM),
		{ tipo: R_TERM_NAME, parent: R_TERM, model: 'component_input_text' },
		{ tipo: R_TERM_PARENT, parent: R_TERM, model: 'component_relation_parent' },
		rTermMap('zzdfr4', R_TERM, R_TERM_NAME, R_TERM_PARENT),

		rSection(R_CROSS),
		{
			tipo: R_CROSS_REL,
			parent: R_CROSS,
			model: 'component_autocomplete',
			relations: [{ tipo: R_HIDDEN }, { tipo: R_HIDDEN_NAME }],
		},
		rTermMap('zzdfr12', R_CROSS, R_CROSS_REL),

		rSection(R_HIDDEN),
		{ tipo: R_HIDDEN_NAME, parent: R_HIDDEN, model: 'component_input_text' },
		{ tipo: R_HIDDEN_PARENT, parent: R_HIDDEN, model: 'component_relation_parent' },
		rTermMap('zzdfr22', R_HIDDEN, R_HIDDEN_NAME, R_HIDDEN_PARENT),

		rSection(R_FRAME),
		rSection(R_IRI_HOLDER),
		{ tipo: R_IRI, parent: R_IRI_HOLDER, model: 'component_iri' },
		rTermMap('zzdfr62', R_IRI_HOLDER, R_IRI),

		rSection(R_AREA),
		{ tipo: R_AREA_TEXT, parent: R_AREA, model: 'component_text_area' },
		rTermMap('zzdfr72', R_AREA, R_AREA_TEXT),
	],
	records: [
		{
			section_tipo: R_AREA,
			section_id: 1,
			columns: {
				string: {
					[R_AREA_TEXT]: nolan(
						`Area zzdfr [person-a-1-Ana-data:{'section_tipo':'${R_HIDDEN}','section_id':'1'}:data]`,
					),
				},
			},
		},
		{
			section_tipo: R_IRI_HOLDER,
			section_id: 1,
			columns: {
				iri: { [R_IRI]: [{ id: 1, lang: 'lg-nolan', iri: 'https://example.test/zzdfr/2' }] },
				relation: {
					[IRI_FRAME]: [
						{
							id: 1,
							type: 'dd490',
							section_tipo: R_FRAME,
							section_id: 1,
							id_key: 1,
							main_component_tipo: R_IRI,
							from_component_tipo: IRI_FRAME,
						},
					],
				},
			},
		},
		{
			section_tipo: R_TERM,
			section_id: 1,
			columns: { string: { [R_TERM_NAME]: nolan(TERM_LABEL) } },
		},
		{
			// a child term whose PARENT is the hidden record (the ancestor leg)
			section_tipo: R_TERM,
			section_id: 2,
			columns: {
				string: { [R_TERM_NAME]: nolan('Child term zzdfr') },
				relation: {
					[R_TERM_PARENT]: [
						{
							id: 1,
							type: 'dd47',
							section_tipo: R_HIDDEN,
							section_id: 1,
							from_component_tipo: R_TERM_PARENT,
						},
					],
				},
			},
		},
		{
			section_tipo: R_CROSS,
			section_id: 1,
			columns: {
				relation: {
					[R_CROSS_REL]: [
						{
							id: 1,
							type: 'dd151',
							section_tipo: R_HIDDEN,
							section_id: 1,
							from_component_tipo: R_CROSS_REL,
						},
					],
				},
			},
		},
		{
			section_tipo: R_HIDDEN,
			section_id: 1,
			columns: { string: { [R_HIDDEN_NAME]: nolan(HIDDEN_LABEL) } },
		},
		{
			section_tipo: R_FRAME,
			section_id: 1,
			columns: { string: { [IRI_FRAME_LABEL]: nolan(FRAME_LABEL) } },
		},
	],
});

/** Capture the `[frontier] REFUSED` lines `body` makes. */
async function refusalsOf<T>(body: () => Promise<T>): Promise<{ value: T; refusals: string[] }> {
	const refusals: string[] = [];
	const originalWarn = console.warn;
	console.warn = (...args: unknown[]) => {
		const line = args.map(String).join(' ');
		if (line.includes('[frontier] REFUSED')) refusals.push(line);
		originalWarn(...args);
	};
	try {
		return { value: await body(), refusals };
	} finally {
		console.warn = originalWarn;
	}
}

/** The primary record's cells for `columnName` under a one-field plan variant. */
async function primaryCells(
	runPlan: PublicationPlan,
	runTree: VirtualDiffusionTree,
	columnName: string,
	principal: Principal,
): Promise<string[]> {
	const values: string[] = [];
	for await (const batch of resolvePublication(runPlan, {
		sectionTipo: ZZDIF_SECTION,
		runStartedAt: 1_751_700_000,
		tree: runTree,
		principal,
		maxLevels: 0,
		sqo: {
			section_tipo: ZZDIF_SECTION,
			filter_by_locators: [
				{ section_tipo: ZZDIF_SECTION, section_id: String(ZZDIF_PUBLISHABLE_ID) },
			],
		},
	})) {
		for (const row of batch.rows) {
			if (Number(row.sectionId) !== ZZDIF_PUBLISHABLE_ID) continue;
			const value = row.columns[columnName];
			if (value !== null && value !== undefined && value !== '' && value !== '[]') {
				values.push(typeof value === 'string' ? value : JSON.stringify(value));
			}
		}
	}
	return values;
}

/** Patch the primary record's jsonb `column` with `patch` (top-level keys). */
async function patchPrimary(column: string, patch: Record<string, unknown>): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET ${column} = COALESCE(${column}, '{}'::jsonb) || $3::text::jsonb
		 WHERE section_tipo = $1 AND section_id = $2`,
		[ZZDIF_SECTION, ZZDIF_PUBLISHABLE_ID, encodeForJsonb(patch)],
	);
}

/** Drop top-level `key` from the primary record's jsonb `column`. */
async function unpatchPrimary(column: string, key: string): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET ${column} = ${column} - $3::text WHERE section_tipo = $1 AND section_id = $2`,
		[ZZDIF_SECTION, ZZDIF_PUBLISHABLE_ID, key],
	);
}

describe.if(DB_READY)(
	'diffusion frontier scope — flag ↔ frontier, element scope (P1-12 / CARRY-03)',
	() => {
		beforeAll(async () => {
			await ensureZzdifDomain();
			// pre-sweep: a killed earlier run's zzdfr rows never survive into this one
			await dropSituation(REACHED);
			expect(await residueOf(REACHED)).toBe(0);
			await ensureSituation(REACHED);
			await installAclIdentityFixture();
			await grantPrimaryToScopedProfile();
			const built = await buildVirtualDiffusionTree(ZZDIF_DOMAIN_NAME);
			if (built === null) throw new Error(`no dd1190 domain node is named '${ZZDIF_DOMAIN_NAME}'`);
			tree = built;
			plan = await compileElementPlan(ZZDIF_ELEMENT, { tree });
		}, 180_000);

		afterAll(async () => {
			// The situation is dropped whatever the identity teardown does (and the
			// identity is removed whatever the drop does); its residue asserted 0.
			let residue: number;
			try {
				residue = await dropSituation(REACHED);
			} finally {
				await removeAclIdentityFixture();
				clearAclIdentityCaches();
			}
			expect(residue).toBe(0);
			expect(await dropZzdifDomain()).toBe(0);
		}, 120_000);

		test('LAW 1 — every emitted record (primary AND frontier) carries the status the matrix flag says; flipping a frontier flag flips the status', async () => {
			const emitted = await run(ADMIN);
			// Non-degenerate: the whole fixture, both sections, both statuses.
			const expectedIds = [
				ZZDIF_PUBLISHABLE_ID,
				ZZDIF_UNPUBLISHABLE_ID,
				...ZZDIF_EXTRA_PUBLISHABLE_IDS,
				...ZZDIF_LINKED_IDS,
			].sort((a, b) => a - b);
			expect(emitted.length).toBeGreaterThanOrEqual(7);
			expect(emitted.map((record) => record.sectionId).sort((a, b) => a - b)).toEqual(expectedIds);
			expect(emitted.filter((record) => record.sectionTipo === ZZDIF_LINKED_SECTION).length).toBe(
				ZZDIF_LINKED_IDS.length,
			);
			expect(new Set(emitted.map((record) => record.status))).toEqual(
				new Set(['publish', 'unpublish']),
			);

			// Census TOTAL: EVERY emitted record against the matrix's own flag.
			for (const record of emitted) {
				expect(
					record.status,
					`${record.sectionTipo}/${record.sectionId}: the tier's frontier disagrees with the matrix flag`,
				).toBe(await matrixFlag(record.sectionTipo, record.sectionId));
			}

			// MUTATION CONTROL: one FRONTIER record flips to "no" in the matrix.
			const flipped = ZZDIF_LINKED_IDS[1] as number;
			await setFlag(ZZDIF_LINKED_SECTION, flipped, NO);
			try {
				const after = await run(ADMIN);
				const record = after.find(
					(entry) => entry.sectionTipo === ZZDIF_LINKED_SECTION && entry.sectionId === flipped,
				);
				expect(record?.status).toBe('unpublish');
				// …and the OTHER frontier record is untouched.
				expect(
					after.find(
						(entry) =>
							entry.sectionTipo === ZZDIF_LINKED_SECTION && entry.sectionId === ZZDIF_LINKED_IDS[0],
					)?.status,
				).toBe('publish');
			} finally {
				await setFlag(ZZDIF_LINKED_SECTION, flipped, YES);
			}
			expect(await matrixFlag(ZZDIF_LINKED_SECTION, flipped)).toBe('publish');
		}, 60_000);

		test('LAW 2 — a scoped caller with no grant on the linked section: primaries emitted, frontier DROPPED (never unpublished), refusal ledgered', async () => {
			const refusals: string[] = [];
			const originalWarn = console.warn;
			console.warn = (...args: unknown[]) => {
				const line = args.map(String).join(' ');
				if (line.includes('[frontier] REFUSED')) refusals.push(line);
				originalWarn(...args);
			};
			let scoped: Emitted[];
			try {
				scoped = await run(SCOPED);
			} finally {
				console.warn = originalWarn;
			}
			const admin = await run(ADMIN);

			// Non-degenerate: the admin run DOES reach the frontier.
			expect(admin.filter((record) => record.sectionTipo === ZZDIF_LINKED_SECTION).length).toBe(2);
			// The scoped caller's primaries are emitted (the situation is real)…
			expect(
				scoped.filter((record) => record.sectionTipo === ZZDIF_SECTION).length,
			).toBeGreaterThan(0);
			// …the frontier is DROPPED: not emitted at all — in particular NOT as
			// 'unpublish', which would let a caller who cannot read a record remove it.
			expect(scoped.filter((record) => record.sectionTipo === ZZDIF_LINKED_SECTION)).toEqual([]);
			// …and the narrowing is LEDGERED, naming the section it refused.
			expect(refusals.length).toBeGreaterThan(0);
			expect(refusals.some((line) => line.includes(ZZDIF_LINKED_SECTION))).toBe(true);
			expect(refusals.some((line) => line.includes(`user ${ACL_NON_ADMIN_USER_ID}`))).toBe(true);
		}, 60_000);

		test('LAW 7 — a global admin’s OWN dd478 list binds the frontier (RCY-163): the linked record outside it is dropped (never unpublished) and the hop projects nothing of it', async () => {
			// A global admin is unscoped by grants and projects, NOT by their own
			// dd478 (WC-2026-08-12): the frontier asked only isGlobalAdmin.
			const LISTED_ADMIN_ID = 930171;
			const listedAdmin: Principal = {
				userId: LISTED_ADMIN_ID,
				isGlobalAdmin: true,
				isDeveloper: false,
			};
			const [kept] = ZZDIF_LINKED_IDS as readonly number[];
			const portalFields = (
				plan.sections.find((section) => section.sectionTipo === ZZDIF_SECTION)?.fields ?? []
			).filter(
				(field) => (field.sourceChain[0] as { tipo?: string } | undefined)?.tipo === ZZDIF_PORTAL,
			);
			const portalCells = async (principal: Principal) => {
				const values: string[] = [];
				for await (const batch of resolvePublication(plan, {
					sectionTipo: ZZDIF_SECTION,
					runStartedAt: 1_751_700_000,
					tree,
					principal,
					maxLevels: 0,
					sqo: {
						section_tipo: ZZDIF_SECTION,
						filter_by_locators: [
							{ section_tipo: ZZDIF_SECTION, section_id: String(ZZDIF_PUBLISHABLE_ID) },
						],
					},
				})) {
					for (const row of batch.rows) {
						if (Number(row.sectionId) !== ZZDIF_PUBLISHABLE_ID) continue;
						for (const field of portalFields) {
							values.push(
								`${field.columnName}|${row.lang}=${JSON.stringify(row.columns[field.columnName] ?? null)}`,
							);
						}
					}
				}
				return values.sort();
			};
			const listOn = async (ids: readonly number[]) => {
				await sql.unsafe('DELETE FROM matrix_users WHERE section_tipo = $1 AND section_id = $2', [
					'dd128',
					LISTED_ADMIN_ID,
				]);
				await sql.unsafe(
					'INSERT INTO matrix_users (section_tipo, section_id, misc) VALUES ($1, $2, $3::text::jsonb)',
					[
						'dd128',
						LISTED_ADMIN_ID,
						encodeForJsonb({ dd478: [{ id: 1, tipo: ZZDIF_LINKED_SECTION, value: [...ids] }] }),
					],
				);
				clearUserFilterRecordsCache();
			};
			try {
				await listOn([kept as number]);
				const emitted = await run(listedAdmin);
				const linkedOf = (records: Emitted[]) =>
					records
						.filter((record) => record.sectionTipo === ZZDIF_LINKED_SECTION)
						.map((record) => record.sectionId)
						.sort((a, b) => a - b);
				// frontier: only the listed linked record — the other is not emitted at
				// all (in particular not as 'unpublish')
				expect(linkedOf(emitted)).toEqual([kept as number]);
				expect(linkedOf(await run(ADMIN))).toEqual([...ZZDIF_LINKED_IDS].sort((a, b) => a - b));
				// hop: the owner row loses what the unlisted target would project…
				const admin = await portalCells(ADMIN);
				expect(await portalCells(listedAdmin)).not.toEqual(admin);
				// …and a list naming every linked record projects exactly the admin's row
				await listOn(ZZDIF_LINKED_IDS);
				expect(await portalCells(listedAdmin)).toEqual(admin);
			} finally {
				await sql.unsafe('DELETE FROM matrix_users WHERE section_tipo = $1 AND section_id = $2', [
					'dd128',
					LISTED_ADMIN_ID,
				]);
				clearUserFilterRecordsCache();
			}
		}, 120_000);

		test('LAW 4 — a hop TARGET the scoped caller cannot read projects NO value into the owner row (RCY-242); ledgered', async () => {
			const portalFields = (
				plan.sections.find((section) => section.sectionTipo === ZZDIF_SECTION)?.fields ?? []
			).filter(
				(field) => (field.sourceChain[0] as { tipo?: string } | undefined)?.tipo === ZZDIF_PORTAL,
			);
			expect(portalFields.length).toBeGreaterThan(0);
			const columnsOf = async (principal: Principal) => {
				const values: Record<string, unknown> = {};
				for await (const batch of resolvePublication(plan, {
					sectionTipo: ZZDIF_SECTION,
					runStartedAt: 1_751_700_000,
					tree,
					principal,
					maxLevels: 0,
					sqo: {
						section_tipo: ZZDIF_SECTION,
						filter_by_locators: [
							{ section_tipo: ZZDIF_SECTION, section_id: String(ZZDIF_PUBLISHABLE_ID) },
						],
					},
				})) {
					for (const row of batch.rows) {
						if (Number(row.sectionId) !== ZZDIF_PUBLISHABLE_ID) continue;
						for (const field of portalFields) {
							values[`${field.columnName}|${row.lang}`] = row.columns[field.columnName] ?? null;
						}
					}
				}
				return values;
			};
			// Non-degenerate: the ADMIN run publishes a linked value through the hop.
			const admin = await columnsOf(ADMIN);
			expect(Object.values(admin).some((value) => value !== null && value !== '')).toBe(true);

			const refusals: string[] = [];
			const originalWarn = console.warn;
			console.warn = (...args: unknown[]) => {
				const line = args.map(String).join(' ');
				if (line.includes('[frontier] REFUSED')) refusals.push(line);
				originalWarn(...args);
			};
			let scoped: Record<string, unknown>;
			try {
				scoped = await columnsOf(SCOPED);
			} finally {
				console.warn = originalWarn;
			}
			// The same row is published for the scoped caller (the record is theirs)…
			expect(Object.keys(scoped).sort()).toEqual(Object.keys(admin).sort());
			// …but NOT ONE value of the linked records it cannot read reaches it.
			for (const [cell, value] of Object.entries(scoped)) {
				expect(
					value === null || value === '' || value === '[]',
					`${cell} leaked ${String(value)}`,
				).toBe(true);
			}
			expect(refusals.some((line) => line.includes(ZZDIF_LINKED_SECTION))).toBe(true);
		}, 60_000);

		test('LAW 5 — the iconography hop fn: a scene the scoped caller cannot read projects NO value (RCY-242, review S2)', async () => {
			// The compiled zzdif plan, its portal field turned into a
			// get_diffusion_iconography field the way prepareFields recovers one:
			// the compiler's hop-fn warning + the field node's fn ddo options
			// (scenes = the linked records, the step below the portal = their dd64 flag
			// component, so each scene's "term" is the yes/no list term).
			const portalField = (
				plan.sections.find((section) => section.sectionTipo === ZZDIF_SECTION)?.fields ?? []
			).find(
				(field) => (field.sourceChain[0] as { tipo?: string } | undefined)?.tipo === ZZDIF_PORTAL,
			);
			expect(portalField).toBeDefined();
			const field = portalField as NonNullable<typeof portalField>;
			// (its runtime parser — get_v6_section_id — is dropped: it reads ids, and
			// an iconography value is a composed string)
			const iconPlan: PublicationPlan = {
				...plan,
				sections: plan.sections.map((section) => ({
					...section,
					fields: section.fields.map((candidate) =>
						candidate === field ? { ...candidate, transform: [] } : candidate,
					),
				})),
				warnings: [...plan.warnings, `relation-hop-fn:get_diffusion_iconography@${field.id}`],
			};
			const portalDdo = { fn: 'get_diffusion_iconography', tipo: ZZDIF_PORTAL };
			const innerDdo = { tipo: ZZDIF_LINKED_PUBLICATION, parent: ZZDIF_PORTAL };
			const iconProcess: { ddo_map: Record<string, unknown>[] } = {
				ddo_map: [portalDdo, innerDdo],
			};
			const fnNode = {
				tipo: field.id,
				model: 'diffusion_field',
				properties: {
					process: iconProcess,
				},
			};
			const iconTree: VirtualDiffusionTree = {
				...tree,
				index: {
					nodeOf: async (tipo: string) =>
						tipo === field.id ? (fnNode as never) : tree.index.nodeOf(tipo),
					childTipos: (tipo: string) => tree.index.childTipos(tipo),
					relatedByModel: (tipo: string, wanted: string) => tree.index.relatedByModel(tipo, wanted),
					relationTipos: (tipo: string) => tree.index.relationTipos(tipo),
					resolveAlias: (tipo: string) => tree.index.resolveAlias(tipo),
				},
			};
			// What the last run said besides its cells: the field errors, the held-back rows.
			const report = { errors: [] as string[], held: 0, rows: 0 };
			const cellsOf = async (principal: Principal) => {
				const values: string[] = [];
				Object.assign(report, { errors: [], held: 0, rows: 0 });
				for await (const batch of resolvePublication(iconPlan, {
					sectionTipo: ZZDIF_SECTION,
					runStartedAt: 1_751_700_000,
					tree: iconTree,
					principal,
					maxLevels: 0,
					sqo: {
						section_tipo: ZZDIF_SECTION,
						filter_by_locators: [
							{ section_tipo: ZZDIF_SECTION, section_id: String(ZZDIF_PUBLISHABLE_ID) },
						],
					},
				})) {
					report.errors.push(...batch.errors.map((error) => error.message));
					report.held += (batch.skipped ?? []).length;
					report.rows += batch.rows.length;
					for (const row of batch.rows) {
						if (Number(row.sectionId) !== ZZDIF_PUBLISHABLE_ID) continue;
						const value = row.columns[field.columnName];
						if (value !== null && value !== undefined && value !== '' && value !== '[]') {
							values.push(String(value));
						}
					}
				}
				return values;
			};
			// Non-degenerate: the ADMIN run publishes the scenes' terms.
			expect((await cellsOf(ADMIN)).length).toBeGreaterThan(0);

			const refusals: string[] = [];
			const originalWarn = console.warn;
			console.warn = (...args: unknown[]) => {
				const line = args.map(String).join(' ');
				if (line.includes('[frontier] REFUSED')) refusals.push(line);
				originalWarn(...args);
			};
			let scoped: string[];
			try {
				scoped = await cellsOf(SCOPED);
			} finally {
				console.warn = originalWarn;
			}
			expect(scoped, `the scoped run leaked ${scoped.join(' | ')}`).toEqual([]);
			expect(refusals.some((line) => line.includes(ZZDIF_LINKED_SECTION))).toBe(true);

			// THE TERMS are reached targets too. The scenes are made readable (a
			// grant on the linked section) and each scene's inner relation names
			// this file's own term records (the `zzdfr` situation). The planted
			// key and the grants are removed in `finally`.
			const ICON_TERMS = 'zzdif_icon_terms';
			const withTerms = async <T>(
				terms: unknown[],
				grants: { id: number; tipo: string }[],
				body: () => Promise<T>,
			): Promise<T> => {
				await sql.unsafe(
					`UPDATE "${TABLE}" SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), $3::text[], $4::text::jsonb)
					 WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
					[ZZDIF_LINKED_SECTION, [...ZZDIF_LINKED_IDS], `{${ICON_TERMS}}`, encodeForJsonb(terms)],
				);
				innerDdo.tipo = ICON_TERMS;
				await addGrants([{ id: GRANT_LINKED, tipo: ZZDIF_LINKED_SECTION }, ...grants]);
				try {
					return await body();
				} finally {
					await revokeGrants([GRANT_LINKED, ...grants.map((entry) => entry.id)]);
					innerDdo.tipo = ZZDIF_LINKED_PUBLICATION;
					await sql.unsafe(
						`UPDATE "${TABLE}" SET relation = relation - $3::text
						 WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
						[ZZDIF_LINKED_SECTION, [...ZZDIF_LINKED_IDS], ICON_TERMS],
					);
				}
			};
			const termOf = (sectionTipo: string, sectionId: unknown) => ({
				section_tipo: sectionTipo,
				section_id: sectionId,
				type: 'dd151',
			});

			// (a) A term record the scoped caller holds NO grant on (its section is
			// ungranted — the component key refuses it). The admin run publishes
			// exactly that term (non-degenerate); the scoped run publishes nothing,
			// and the refusal names the term's section, not the scenes.
			const ownTerm = await withTerms([termOf(R_TERM, 1)], [], async () => ({
				admin: await cellsOf(ADMIN),
				scoped: await refusalsOf(() => cellsOf(SCOPED)),
			}));
			expect(ownTerm.admin.length).toBeGreaterThan(0);
			for (const cell of ownTerm.admin) {
				expect(cell.split(/\s*[|,]\s*/).every((part) => part === TERM_LABEL)).toBe(true);
			}
			expect(ownTerm.scoped.refusals.some((line) => line.includes(ZZDIF_LINKED_SECTION))).toBe(
				false,
			);
			expect(ownTerm.scoped.refusals.some((line) => line.includes(R_TERM))).toBe(true);
			expect(
				ownTerm.scoped.value,
				`the scoped run leaked ${ownTerm.scoped.value.join(' | ')}`,
			).toEqual([]);

			// (b) A term with NO record address (an array id) cannot be asked of the
			// frontier: it is REFUSED, never admitted unasked. (Fail-open shape: it
			// was admitted, and its label read answered record 1's cached term.)
			const malformed = await withTerms([termOf(R_TERM, [1])], [], () => cellsOf(SCOPED));
			expect(malformed, `the malformed term leaked ${malformed.join(' | ')}`).toEqual([]);
			// …and for EVERY principal: an ADMIN run over a valid term next to an
			// array id, an EMPTY section_tipo (it used to publish the '_<id>'
			// locator fallback) and no section_tipo at all publishes the valid term
			// alone — no empty slot, no '_5' slot (WC addendum, round 3).
			const adminMalformed = await withTerms(
				[termOf(R_TERM, 1), termOf(R_TERM, [1]), termOf('', 5), { section_id: 1, type: 'dd151' }],
				[],
				() => cellsOf(ADMIN),
			);
			expect(adminMalformed.length).toBeGreaterThan(0);
			for (const cell of adminMalformed) {
				expect(
					cell.split(/\s*[|,]\s*/).every((part) => part === TERM_LABEL),
					`an address-less term left a slot: ${cell}`,
				).toBe(true);
			}

			// (c) A term whose LABEL crosses into another record: R_CROSS's term is a
			// relation into R_HIDDEN. The scoped caller may read the term record
			// (granted) but not the hidden one: the admin run publishes the hidden
			// name through the label (non-degenerate); the scoped run never does, and
			// the refusal names the hidden section.
			const crossing = await withTerms(
				[termOf(R_CROSS, 1)],
				[{ id: GRANT_CROSS, tipo: R_CROSS }],
				async () => ({
					admin: await cellsOf(ADMIN),
					scoped: await refusalsOf(() => cellsOf(SCOPED)),
				}),
			);
			expect(crossing.admin.some((cell) => cell.includes(HIDDEN_LABEL))).toBe(true);
			expect(
				crossing.scoped.value.some((cell) => cell.includes(HIDDEN_LABEL)),
				`the crossing label leaked ${crossing.scoped.value.join(' | ')}`,
			).toBe(false);
			expect(crossing.scoped.refusals.some((line) => line.includes(R_HIDDEN))).toBe(true);
			expect(crossing.scoped.refusals.some((line) => line.includes(R_CROSS))).toBe(false);

			// (d) THE COMPONENT KEY of the crossing: the scoped caller may now read
			// the hidden RECORD (a section grant) but holds no grant on its name
			// component — the implicit child R_CROSS_REL's label reads there. The
			// admin publishes the name (non-degenerate); the scoped run does not, and
			// NO record refusal names R_HIDDEN — the component key held, not the
			// record key.
			const implicit = await withTerms(
				[termOf(R_CROSS, 1)],
				[
					{ id: GRANT_CROSS, tipo: R_CROSS },
					{ id: GRANT_HIDDEN, tipo: R_HIDDEN },
				],
				async () => ({
					admin: await cellsOf(ADMIN),
					scoped: await refusalsOf(() => cellsOf(SCOPED)),
				}),
			);
			expect(implicit.admin.some((cell) => cell.includes(HIDDEN_LABEL))).toBe(true);
			expect(
				implicit.scoped.value.some((cell) => cell.includes(HIDDEN_LABEL)),
				`the ungranted implicit child leaked ${implicit.scoped.value.join(' | ')}`,
			).toBe(false);
			expect(implicit.scoped.refusals.some((line) => line.includes(R_HIDDEN))).toBe(false);

			// (d2) A LABEL THAT IS A TEXT AREA: the address of its mark is judged too.
			const marked = await withTerms(
				[termOf(R_AREA, 1)],
				[{ id: GRANT_AREA, tipo: R_AREA }],
				async () => ({ admin: await cellsOf(ADMIN), scoped: await cellsOf(SCOPED) }),
			);
			expect(marked.admin.some((cell) => cell.includes(R_HIDDEN))).toBe(true);
			expect(marked.scoped.some((cell) => cell.includes('Area zzdfr'))).toBe(true);
			expect(marked.scoped.some((cell) => cell.includes(R_HIDDEN))).toBe(false);

			// (e) THE PUBLICATION STATE (RDA-117) — for every principal, the admin
			// included: a scene, then a term, whose record is flagged NOT public lends
			// the owner's column nothing.
			const flagsBefore = new Map<number, number>();
			for (const id of ZZDIF_LINKED_IDS) {
				flagsBefore.set(id, (await matrixFlag(ZZDIF_LINKED_SECTION, id)) === 'publish' ? YES : NO);
			}
			const withFlags = async <T>(value: (id: number) => number, body: () => Promise<T>) => {
				try {
					for (const id of ZZDIF_LINKED_IDS) await setFlag(ZZDIF_LINKED_SECTION, id, value(id));
					return await body();
				} finally {
					for (const [id, flag] of flagsBefore) await setFlag(ZZDIF_LINKED_SECTION, id, flag);
				}
			};
			const scenes = (sceneFlag: number) =>
				withFlags(
					() => sceneFlag,
					() => withTerms([termOf(R_TERM, 1)], [], () => cellsOf(ADMIN)),
				);
			expect((await scenes(YES)).join('')).toContain(TERM_LABEL);
			expect(await scenes(NO), 'an unpublished scene lent its terms').toEqual([]);

			// The term is one of the linked records itself: the FIRST linked record is
			// the published scene, the LAST the term under test.
			const [sceneId, termId] = [ZZDIF_LINKED_IDS[0], ZZDIF_LINKED_IDS.at(-1)] as number[];
			expect(sceneId).not.toBe(termId);
			const termed = (termFlag: number) =>
				withFlags(
					(id) => (id === termId ? termFlag : YES),
					() =>
						withTerms([termOf(R_TERM, 1), termOf(ZZDIF_LINKED_SECTION, termId)], [], () =>
							cellsOf(ADMIN),
						),
				);
			const slots = (cells: string[]) => cells.join('|').split(/\s*[|,]\s*/);
			const publishedTerm = slots(await termed(YES));
			const unpublishedTerm = slots(await termed(NO));
			expect(publishedTerm.some((slot) => slot !== TERM_LABEL)).toBe(true);
			expect(unpublishedTerm.length).toBeGreaterThan(0);
			expect(
				unpublishedTerm.every((slot) => slot === TERM_LABEL),
				`an unpublished term lent its label: ${unpublishedTerm.join(' | ')}`,
			).toBe(true);

			// (f) THE MISCONFIGURED ddo_map (RDA-118): no step below the portal (the
			// inherited default is no component of these scenes), a foreign component, or
			// two components. A FIELD error names the section and the remedy, on every run; the
			// record still PUBLISHES with that field empty (coordinator ruling 2026-12-23:
			// one wrong ddo never withholds the record).
			try {
				for (const inner of [
					[],
					[{ tipo: R_TERM_NAME, parent: ZZDIF_PORTAL }],
					[innerDdo, { tipo: R_TERM_NAME, parent: ZZDIF_PORTAL }],
				]) {
					iconProcess.ddo_map = [portalDdo, ...inner];
					expect((await cellsOf(ADMIN)).filter((cell) => cell !== null)).toEqual([]);
					expect(report.errors.join('\n')).toContain('one component below the portal');
					expect(report.errors.join('\n')).toContain('published with this field EMPTY');
					expect(report.errors.join('\n')).toContain(ZZDIF_LINKED_SECTION);
					expect(report.held).toBe(0);
					expect(report.rows).toBeGreaterThan(0);
				}
			} finally {
				iconProcess.ddo_map = [portalDdo, innerDdo];
			}
			// …and a right component that merely holds no terms is an honest empty: the row publishes.
			expect((await cellsOf(ADMIN)).length).toBeGreaterThan(0);
			expect(report).toMatchObject({ errors: [], held: 0 });

			// (g) A LINKED RECORD OF ANOTHER SECTION (RDA-812): the ddo_map is right for one linked
			// section, so the other's record adds nothing and is said in the log. It threw: the
			// valid scenes' terms were lost and the published value overwritten with NULL.
			const alone = await cellsOf(ADMIN);
			const relationOf = async (): Promise<unknown> =>
				(
					(await sql.unsafe(
						`SELECT relation->$3 AS links FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
						[ZZDIF_SECTION, ZZDIF_PUBLISHABLE_ID, ZZDIF_PORTAL],
					)) as { links: unknown }[]
				)[0]?.links;
			const setLinks = (links: unknown) =>
				sql.unsafe(
					`UPDATE "${TABLE}" SET relation = jsonb_set(relation, $3::text[], $4::text::jsonb)
					 WHERE section_tipo = $1 AND section_id = $2`,
					[ZZDIF_SECTION, ZZDIF_PUBLISHABLE_ID, `{${ZZDIF_PORTAL}}`, encodeForJsonb(links)],
				);
			const links = (await relationOf()) as unknown[];
			const said: string[] = [];
			const quiet = console.warn;
			console.warn = (...args: unknown[]) => void said.push(args.map(String).join(' '));
			try {
				await setLinks([
					{
						id: 99,
						type: 'dd151',
						section_tipo: R_TERM,
						section_id: 1,
						from_component_tipo: ZZDIF_PORTAL,
					},
					...links,
				]);
				const mixed = await cellsOf(ADMIN);
				expect(said.filter((line) => line.includes(`'${R_TERM}' has no component`))).toHaveLength(
					1,
				);
				expect(mixed).toEqual(alone);
				expect(report).toMatchObject({ errors: [], held: 0 });
			} finally {
				console.warn = quiet;
				await setLinks(links);
			}
		}, 120_000);

		test('LAW 6 — the production wiring of the ANCESTOR chain and the iri LABEL FRAME: a reached record the caller cannot read lends the row nothing', async () => {
			const primary = plan.sections.find((section) => section.sectionTipo === ZZDIF_SECTION);
			const portalField = primary?.fields.find(
				(field) => (field.sourceChain[0] as { tipo?: string } | undefined)?.tipo === ZZDIF_PORTAL,
			);
			const titleField = primary?.fields.find(
				(field) => field.sourceChain[0]?.kind === 'component',
			);
			expect(portalField).toBeDefined();
			expect(titleField).toBeDefined();
			const hopField = portalField as NonNullable<typeof portalField>;
			const iriField = titleField as NonNullable<typeof titleField>;
			// Two plan variants of the compiled zzdif plan: the portal field asks
			// for its targets' ANCESTORS (parser_locator::parents, as term ids), the
			// title field reads a component_iri through the iri parser (the one that
			// substitutes the dd560 frame label as the title).
			const variant = (
				target: typeof hopField,
				patch: Partial<typeof hopField>,
			): PublicationPlan => ({
				...plan,
				sections: plan.sections.map((section) => ({
					...section,
					fields: section.fields.map((candidate) =>
						candidate === target ? { ...candidate, ...patch } : candidate,
					),
				})),
			});
			const ancestorPlan = variant(hopField, {
				transform: [{ fn: 'parser_locator::parents', options: { value: 'term_id' } }],
			});
			const iriPlan = variant(iriField, {
				sourceChain: [
					{ kind: 'component', tipo: R_IRI, model: 'component_iri', sectionTipo: ZZDIF_SECTION },
				] as typeof iriField.sourceChain,
				transform: [{ fn: 'parser_iri::flat', options: {} }],
			});

			/** The admin's and the scoped caller's cells while the primary's portal points at one record. */
			const pointedAt = async (
				target: { section_tipo: string; section_id: number },
				grant: { id: number; tipo: string },
				runPlan: PublicationPlan,
			) => {
				const setPortal = (links: unknown[]) =>
					sql.unsafe(
						`UPDATE "${TABLE}" SET relation = jsonb_set(relation, $3::text[], $4::text::jsonb)
						 WHERE section_tipo = $1 AND section_id = $2`,
						[ZZDIF_SECTION, ZZDIF_PUBLISHABLE_ID, `{${ZZDIF_PORTAL}}`, encodeForJsonb(links)],
					);
				await setPortal([{ ...target, type: 'dd151', from_component_tipo: ZZDIF_PORTAL }]);
				await addGrants([grant]);
				try {
					return {
						admin: await primaryCells(runPlan, tree, hopField.columnName, ADMIN),
						scoped: await refusalsOf(() =>
							primaryCells(runPlan, tree, hopField.columnName, SCOPED),
						),
					};
				} finally {
					await revokeGrants([grant.id]);
					await setPortal(
						ZZDIF_LINKED_IDS.map((id) => ({ section_tipo: ZZDIF_LINKED_SECTION, section_id: id })),
					);
				}
			};

			// ANCESTORS: the primary's portal points at R_TERM/2, whose parent is
			// R_HIDDEN/1. The scoped caller may read R_TERM (granted) but not R_HIDDEN.
			const ancestors = await pointedAt(
				{ section_tipo: R_TERM, section_id: 2 },
				{ id: GRANT_TERM, tipo: R_TERM },
				ancestorPlan,
			);
			// Non-degenerate: the admin chain names the child AND its hidden parent.
			expect(ancestors.admin.some((cell) => cell.includes(`${R_TERM}_2`))).toBe(true);
			expect(ancestors.admin.some((cell) => cell.includes(`${R_HIDDEN}_1`))).toBe(true);
			// The scoped chain keeps the readable child, drops the hidden ancestor.
			expect(ancestors.scoped.value.some((cell) => cell.includes(`${R_TERM}_2`))).toBe(true);
			expect(
				ancestors.scoped.value.some((cell) => cell.includes(R_HIDDEN)),
				`the ancestor leaked ${ancestors.scoped.value.join(' | ')}`,
			).toBe(false);
			expect(ancestors.scoped.refusals.some((line) => line.includes(R_HIDDEN))).toBe(true);

			const termPlan = variant(hopField, {
				transform: [{ fn: 'parser_locator::parents', options: { value: 'term' } }],
			});

			// A TERM THAT IS A LINK: the portal points at R_CROSS/1, whose term is a relation
			// into R_HIDDEN/1. The scoped caller may read the first, not the second.
			const linkedTerm = await pointedAt(
				{ section_tipo: R_CROSS, section_id: 1 },
				{ id: GRANT_CROSS, tipo: R_CROSS },
				termPlan,
			);
			expect(linkedTerm.admin.some((cell) => cell.includes(HIDDEN_LABEL))).toBe(true);
			expect(
				linkedTerm.scoped.value.some((cell) => cell.includes(HIDDEN_LABEL)),
				`the linked term leaked ${linkedTerm.scoped.value.join(' | ')}`,
			).toBe(false);
			expect(linkedTerm.scoped.refusals.some((line) => line.includes(R_HIDDEN))).toBe(true);
			expect(linkedTerm.scoped.refusals.some((line) => line.includes(R_CROSS))).toBe(false);

			// A TERM RENDERED BY THE CORE READER: a link titled by a label frame of R_FRAME/1.
			const renderedTerm = await pointedAt(
				{ section_tipo: R_IRI_HOLDER, section_id: 1 },
				{ id: GRANT_IRI, tipo: R_IRI_HOLDER },
				termPlan,
			);
			expect(renderedTerm.admin.some((cell) => cell.includes(FRAME_LABEL))).toBe(true);
			expect(renderedTerm.scoped.value.some((cell) => cell.includes('zzdfr/2'))).toBe(true);
			expect(renderedTerm.scoped.value.some((cell) => cell.includes(FRAME_LABEL))).toBe(false);

			// A TERM THAT IS A TEXT AREA: its mark keeps the address only for who may read it.
			const textTerm = await pointedAt(
				{ section_tipo: R_AREA, section_id: 1 },
				{ id: GRANT_AREA, tipo: R_AREA },
				termPlan,
			);
			expect(textTerm.admin.some((cell) => cell.includes(R_HIDDEN))).toBe(true);
			expect(textTerm.scoped.value.some((cell) => cell.includes('Area zzdfr'))).toBe(true);
			expect(textTerm.scoped.value.some((cell) => cell.includes(R_HIDDEN))).toBe(false);

			// IRI LABEL FRAME: the primary holds one iri item whose dd560 frame
			// points at R_FRAME/1 — a record the scoped caller cannot read.
			await patchPrimary('iri', {
				[R_IRI]: [
					{ id: 1, lang: 'lg-nolan', iri: 'https://example.test/zzdfr/1', title: 'stored' },
				],
			});
			await patchPrimary('relation', {
				[IRI_FRAME]: [
					{
						type: 'dd151',
						section_tipo: R_FRAME,
						section_id: 1,
						id_key: 1,
						main_component_tipo: R_IRI,
						from_component_tipo: IRI_FRAME,
					},
				],
			});
			let iri: { admin: string[]; scoped: { value: string[]; refusals: string[] } };
			try {
				iri = {
					admin: await primaryCells(iriPlan, tree, iriField.columnName, ADMIN),
					scoped: await refusalsOf(() => primaryCells(iriPlan, tree, iriField.columnName, SCOPED)),
				};
			} finally {
				await unpatchPrimary('iri', R_IRI);
				await unpatchPrimary('relation', IRI_FRAME);
			}
			// Non-degenerate: the admin row carries the frame label as the title.
			expect(iri.admin.some((cell) => cell.includes(FRAME_LABEL))).toBe(true);
			// The scoped row carries the iri itself, never the hidden label.
			expect(iri.scoped.value.some((cell) => cell.includes('example.test/zzdfr/1'))).toBe(true);
			expect(
				iri.scoped.value.some((cell) => cell.includes(FRAME_LABEL)),
				`the frame label leaked ${iri.scoped.value.join(' | ')}`,
			).toBe(false);
			expect(iri.scoped.refusals.some((line) => line.includes(R_FRAME))).toBe(true);
		}, 90_000);

		test('LAW 3 — a non-address locator id is dropped and ledgered: never read as another record, never unpublished, never fatal', async () => {
			// The reader itself: '0940101' is not record 940101.
			await expect(readMatrixRecords(TABLE, ZZDIF_LINKED_SECTION, ['0940101'])).rejects.toThrow(
				/not a record address/,
			);
			// Non-degenerate control: the canonical string form IS an address.
			expect(
				(await readMatrixRecords(TABLE, ZZDIF_LINKED_SECTION, ['940101'])).map(
					(record) => record.section_id,
				),
			).toEqual([940101]);

			const baseline = await run(ADMIN);
			const planted = [
				{ section_tipo: ZZDIF_LINKED_SECTION, section_id: '0940101' },
				{ section_tipo: ZZDIF_LINKED_SECTION, section_id: 'abc' },
			];
			await sql.unsafe(
				`UPDATE "${TABLE}" SET relation = jsonb_set(relation, $3::text[], (relation->$4) || $5::text::jsonb)
				 WHERE section_tipo = $1 AND section_id = $2`,
				[
					ZZDIF_SECTION,
					ZZDIF_PUBLISHABLE_ID,
					`{${ZZDIF_PORTAL}}`,
					ZZDIF_PORTAL,
					encodeForJsonb(planted),
				],
			);
			const dropped: string[] = [];
			const originalWarn = console.warn;
			console.warn = (...args: unknown[]) => {
				const line = args.map(String).join(' ');
				if (line.includes('is not a record address')) dropped.push(line);
				originalWarn(...args);
			};
			const raw: { sectionTipo: string; sectionId: unknown; status: string }[] = [];
			const adminRun: typeof raw = [];
			try {
				for (const principal of [ADMIN, SCOPED]) {
					for await (const batch of resolvePublication(plan, {
						sectionTipo: ZZDIF_SECTION,
						runStartedAt: 1_751_700_000,
						tree,
						principal,
						maxLevels: 1,
					})) {
						for (const record of batch.records) {
							const emitted = {
								sectionTipo: record.sectionTipo,
								sectionId: record.sectionId,
								status: record.status,
							};
							raw.push(emitted);
							if (principal === ADMIN) adminRun.push(emitted);
						}
						for (const id of batch.unpublishIds) {
							expect(['0940101', 'abc']).not.toContain(String(id));
						}
					}
				}
			} finally {
				console.warn = originalWarn;
				await sql.unsafe(
					`UPDATE "${TABLE}" SET relation = jsonb_set(relation, $3::text[], $4::text::jsonb)
					 WHERE section_tipo = $1 AND section_id = $2`,
					[
						ZZDIF_SECTION,
						ZZDIF_PUBLISHABLE_ID,
						`{${ZZDIF_PORTAL}}`,
						encodeForJsonb(
							ZZDIF_LINKED_IDS.map((id) => ({
								section_tipo: ZZDIF_LINKED_SECTION,
								section_id: id,
							})),
						),
					],
				);
			}
			// Neither planted id is emitted — in particular not as 'unpublish'.
			expect(
				raw.filter((record) => record.sectionId === '0940101' || record.sectionId === 'abc'),
			).toEqual([]);
			// The admin run emitted exactly what it emits without them: the same
			// records, 940101 once (through its own locator, never again through
			// the padded one).
			expect(
				adminRun
					.map((record) => `${record.sectionTipo}/${String(record.sectionId)}/${record.status}`)
					.sort(),
			).toEqual(
				baseline
					.map((record) => `${record.sectionTipo}/${record.sectionId}/${record.status}`)
					.sort(),
			);
			// Loud: the drop names each id.
			expect(dropped.some((line) => line.includes("'0940101'"))).toBe(true);
			expect(dropped.some((line) => line.includes("'abc'"))).toBe(true);
		}, 60_000);
	},
);

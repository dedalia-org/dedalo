/**
 * AN MCP LINK CARRIES THE TYPE THE COMPONENT DECLARES (RCZ-056, the RCY-045 class
 * at the doors outside core).
 *
 * `dedalo_portal_link`, `dedalo_set_field` and `dedalo_find_or_create` built their
 * locator with a literal `type: 'dd151'`, and the save door derives the type only
 * when the caller names none. On a portal whose `config_relation.relation_type` is
 * dd96 (the indexation portals) the link was stored, reported ok, and then invisible
 * to every type-keyed reader — and the type-guarded unlink refused to remove it.
 *
 *   A  each of the three tools, onto a dd96 portal: the stored locator is dd96, and
 *      the inverse reader (findInverseReferences, type dd96) names the host;
 *      CONTROL: a plain portal stores dd151.
 *   B  portal_unlink removes that link.
 *   C  census: no code outside src/core that builds a locator names a relation type.
 *      The two that do are READS (an inverse-search filter, a computed diffusion
 *      value), each named with its reason and count.
 *
 * Mutants (red here): `type: 'dd151'` back in conformLocatorValue → A + C; back in
 * a tool's server module → C.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	findOrCreate,
	portalLink,
	portalUnlink,
	setField,
} from '../../src/ai/mcp/tools/fields_write.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { findInverseReferences } from '../../src/core/search/search_related.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const REPO = join(import.meta.dir, '..', '..');
const TLD = 'zzmcplt';
/** component_portal, config_relation.relation_type dd96, targets test3. */
const INDEX_PORTAL = 'zzmcplt1';
/** component_portal with no config_relation, targets test3. */
const PLAIN_PORTAL = 'zzmcplt2';
const HOST = 'test3';
const TEXT = 'test52';
const HOST_ID = 946781;
const TARGET_ID = 946782;
const target = { section_tipo: HOST, section_id: TARGET_ID };
const created: number[] = [];

async function buildPortal(tipo: string, properties: Record<string, unknown>): Promise<void> {
	await sql.unsafe(
		`INSERT INTO dd_ontology (tipo, parent, model, tld, term, is_model, is_translatable, is_main, properties)
		 VALUES ($1, 'test34', 'component_portal', $2, $3::text::jsonb, false, false, false, $4::text::jsonb)`,
		[
			tipo,
			TLD,
			JSON.stringify({ 'lg-eng': `scratch MCP link portal ${tipo}` }),
			JSON.stringify({
				...properties,
				source: {
					request_config: [{ sqo: { section_tipo: [{ value: [HOST], source: 'section' }] } }],
				},
			}),
		],
	);
}

async function stored(portal: string, sectionId = HOST_ID): Promise<{ type?: string }[]> {
	const record = await readMatrixRecord('matrix_test', HOST, sectionId);
	return ((record?.columns.relation as Record<string, unknown[]> | null)?.[portal] ?? []) as {
		type?: string;
	}[];
}

const typesOf = async (portal: string, sectionId?: number) =>
	(await stored(portal, sectionId)).map((locator) => locator.type);

async function purge(): Promise<void> {
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	const ids = [...created, HOST_ID, TARGET_ID];
	for (const id of ids) await cleanScratchRecord(HOST, id);
	await sweepActivityRows(HOST, ids);
	await clearOntologyDerivedCaches();
}

beforeAll(async () => {
	await assertTestDatabase('mcp_link_type_native');
	await purge();
	await buildPortal(INDEX_PORTAL, { config_relation: { relation_type: 'dd96' } });
	await buildPortal(PLAIN_PORTAL, {});
	await clearOntologyDerivedCaches();
	await createScratchRecord(HOST, TARGET_ID, {});
});
afterAll(purge);

async function freshHost(): Promise<void> {
	await cleanScratchRecord(HOST, HOST_ID);
	await createScratchRecord(HOST, HOST_ID, {});
}

const address = { section_tipo: HOST, section_id: HOST_ID };

describe('RCZ-056 — the stored type is the component’s', () => {
	for (const [name, write] of [
		['portal_link', (field: string) => portalLink(ROOT, { ...address, field, target })],
		['set_field append', (field: string) => setField(ROOT, { ...address, field, value: target })],
		[
			'set_field replace',
			(field: string) => setField(ROOT, { ...address, field, value: target, mode: 'replace' }),
		],
	] as const) {
		test(`A: ${name} onto a dd96 portal stores dd96 and is read back inverse; a plain portal stores dd151`, async () => {
			await freshHost();
			await write(INDEX_PORTAL);
			expect(await typesOf(INDEX_PORTAL)).toEqual(['dd96']);
			const owners = await findInverseReferences([{ ...target, type: 'dd96' }] as never);
			expect(JSON.stringify(owners)).toContain(String(HOST_ID));
			await write(PLAIN_PORTAL);
			expect(await typesOf(PLAIN_PORTAL)).toEqual(['dd151']);
		});
	}

	test('A: find_or_create fills a dd96 portal with a dd96 link', async () => {
		const result = await findOrCreate(ROOT, {
			section_tipo: HOST,
			match: [{ field: TEXT, value: `zzmcplt-${crypto.randomUUID()}`, lang: 'lg-spa' }],
			set: [{ field: INDEX_PORTAL, value: target }],
		});
		created.push(result.section_id);
		expect(await typesOf(INDEX_PORTAL, result.section_id)).toEqual(['dd96']);
	});

	test('B: portal_unlink removes the dd96 link it made', async () => {
		await freshHost();
		await portalLink(ROOT, { ...address, field: INDEX_PORTAL, target });
		expect(await stored(INDEX_PORTAL)).toHaveLength(1);
		await portalUnlink(ROOT, { ...address, field: INDEX_PORTAL, target });
		expect(await stored(INDEX_PORTAL)).toHaveLength(0);
	});
});

/** Where code outside src/core names a relation type, and why it is no stored link. */
const REVIEWED: Record<string, { count: number; reason: string }> = {
	'src/diffusion/resolve/rdf_graph.ts': {
		count: 1,
		reason: 'READ: the filter of an inverse search, matched against stored links',
	},
	'src/diffusion/resolve/resolver.ts': {
		count: 1,
		reason: 'READ: the computed parent value of a publication, never stored',
	},
};

test('C: no writer outside src/core names a relation type', () => {
	// A literal dd_relation type under a `type` key or in a RELATION_TYPE_* constant.
	const NAMED = /\btype\s*:\s*['"`]dd\d+['"`]|\bRELATION_TYPE_[A-Z_]+\b/g;
	const found: Record<string, number> = {};
	let scanned = 0;
	const paths = ['src/ai', 'src/external', 'src/diffusion', 'tools'].flatMap((root) => [
		...new Bun.Glob(`${root}/**/*.ts`).scanSync({ cwd: REPO }),
	]);
	for (const path of paths) {
		if (path.endsWith('.test.ts')) continue;
		scanned++;
		const hits = stripComments(readFileSync(join(REPO, path), 'utf8')).match(NAMED);
		if (hits !== null) found[path] = hits.length;
	}
	expect(scanned).toBeGreaterThan(200);
	expect('	type: "dd151",'.match(NAMED)).not.toBeNull(); // the probe sees a planted one
	expect(found).toEqual(
		Object.fromEntries(Object.entries(REVIEWED).map(([file, entry]) => [file, entry.count])),
	);
});

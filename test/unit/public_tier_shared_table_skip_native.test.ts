/**
 * RCX-056 — the public-tier reconcile never SCANS a source table two sections
 * claim (public_tier_reconcile.ts scannableTablesOf / skipSharedSource).
 *
 * THE FINDING. A published source table is keyed (section_id, lang) — no
 * section_tipo column — so when sections A and B both publish into one
 * (database, table), the scan reads B's rows as A's: B/5 is a "ghost" of A when
 * A has no record 5 (and apply would DELETE it), A's record 5 is "held" by B's
 * row. The compile refuses such a pair; the runtime doors read the same rule
 * from the target map (`shared_with`) and refuse to act on the table.
 *
 * SITUATION. Scratch tld `zzpts`, its OWN diffusion domain
 * (DEDALO_DIFFUSION_DOMAIN pinned for this file, restored after):
 *   element zzpts1 → the suite target database zzdTargetDatabases()[0] → two
 *     table nodes BOTH named `zzpts_objects`, relating sections zzpts5 and
 *     zzpts6 (the shared table);
 *   element zzpts11 → zzdTargetDatabases()[1] → table `zzpts_own_t` → zzpts7
 *     (control).
 * The databases are the SUITE MariaDB's own (requireSuiteMariadb — the scan
 * opens their pools, so the file acquires); the zzpts tables are never created
 * there. One publishable record (id 1) in each section: a SCANNED table reads
 * as empty (a missing table = nothing published) and reports that record as
 * `missing` — the observable. Nothing is written to MariaDB.
 *
 * ASSERTED
 *   S  the shared table is reported once in `shared_tables`, naming both
 *      sections, and NOTHING is judged on it (no missing, no ghost row);
 *   C  the control table in the same scan IS scanned: zzpts7/1 is missing
 *      (the floor — a scan that reached no MariaDB table would pass S vacuously).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { clearDiffusionTargetsCache } from '../../src/core/diffusion_bridge/diffusion_map.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { scanPublicTier } from '../../src/diffusion/targets/mariadb/public_tier_reconcile.ts';
import { requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

const DOMAIN = 'zzpts shared table domain';
const SECTION_A = 'zzpts5';
const SECTION_B = 'zzpts6';
const SECTION_OWN = 'zzpts7';
const [SHARED_DB, OWN_DB] = zzdTargetDatabases() as [string, string];
const SHARED = `${SHARED_DB}|zzpts_objects`;
const OWN = `${OWN_DB}|zzpts_own_t`;

const SITUATION = situation({
	name: 'RCX-056 public-tier shared source table',
	tld: 'zzpts',
	nodes: [
		{ tipo: 'zzpts0', parent: 'dd1190', model: 'diffusion_domain', term: { 'lg-spa': DOMAIN } },
		{
			tipo: 'zzpts1',
			parent: 'zzpts0',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzpts sql element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{ tipo: 'zzpts2', parent: 'zzpts1', model: 'database', term: { 'lg-spa': SHARED_DB } },
		{
			tipo: 'zzpts3',
			parent: 'zzpts2',
			model: 'table',
			term: { 'lg-spa': 'zzpts_objects' },
			relations: [{ tipo: SECTION_A }],
		},
		{
			tipo: 'zzpts4',
			parent: 'zzpts2',
			model: 'table',
			term: { 'lg-spa': 'zzpts_objects' },
			relations: [{ tipo: SECTION_B }],
		},
		{
			tipo: 'zzpts11',
			parent: 'zzpts0',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzpts control element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{ tipo: 'zzpts12', parent: 'zzpts11', model: 'database', term: { 'lg-spa': OWN_DB } },
		{
			tipo: 'zzpts13',
			parent: 'zzpts12',
			model: 'table',
			term: { 'lg-spa': 'zzpts_own_t' },
			relations: [{ tipo: SECTION_OWN }],
		},
		{ tipo: SECTION_A, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzpts a' } },
		{ tipo: SECTION_B, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzpts b' } },
		{ tipo: SECTION_OWN, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzpts own' } },
	],
	records: [
		{ section_tipo: SECTION_A, section_id: 1 },
		{ section_tipo: SECTION_B, section_id: 1 },
		{ section_tipo: SECTION_OWN, section_id: 1 },
	],
});

const savedDomain = process.env.DEDALO_DIFFUSION_DOMAIN;

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, [SHARED_DB, OWN_DB]);
	await dropSituation(SITUATION);
	expect(await residueOf(SITUATION)).toBe(0);
	await ensureSituation(SITUATION);
	process.env.DEDALO_DIFFUSION_DOMAIN = DOMAIN;
	clearDiffusionTargetsCache();
}, 120_000);

afterAll(async () => {
	if (savedDomain === undefined) delete process.env.DEDALO_DIFFUSION_DOMAIN;
	else process.env.DEDALO_DIFFUSION_DOMAIN = savedDomain;
	clearDiffusionTargetsCache();
	await dropSituation(SITUATION);
	expect(await residueOf(SITUATION)).toBe(0);
}, 120_000);

describe('RCX-056 — public-tier reconcile skips a shared source table', () => {
	test('S the shared table is reported, never judged; C the control table is scanned', async () => {
		const scan = await scanPublicTier([SECTION_A, SECTION_B, SECTION_OWN]);
		// C — the floor: the scan reached the control table and judged it.
		expect(scan.unreachable).toEqual([]);
		// The floor: the scan READ a table (the control's missing row), so an empty verdict
		// below is about the shared table, never a scan that read nothing.
		expect(scan.missing.length).toBeGreaterThan(0);
		expect(scan.missing).toContainEqual({ target: OWN, section_tipo: SECTION_OWN, section_id: 1 });
		// S
		expect(scan.shared_tables).toEqual([`${SHARED}: claimed by ${SECTION_A}, ${SECTION_B}`]);
		expect(scan.missing.filter((entry) => entry.target === SHARED)).toEqual([]);
		expect(scan.ghosts.filter((ghost) => ghost.target === SHARED)).toEqual([]);
	}, 60_000);
});

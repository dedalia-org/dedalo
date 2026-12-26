/**
 * tool_numisdata_acquisition commit_lots — the WRITE door, driven for real
 * (review-diff 2026-10-21, tests S2: the door shipped with no write-path gate;
 * every earlier test of the tool avoided the write).
 *
 * The tool's targets are an installation's numisdata/rsc sections, which the
 * suite database never holds (the generic-TLD law). So the gate rebinds the
 * tool's ONE targets object (`withAcquisitionSeamForTests`) to a scratch `zzna`
 * situation of the SAME models — object / auction / entity / type / catalogue /
 * image sections, number, input_text, text_area, iri, autocomplete, select,
 * portal and image components — materialized through the engine's own write
 * path, and serves the lot image from a scripted site through the harvesting
 * door's own `hop` seam (no network). Everything else is the production path:
 * createSectionRecord, saveComponentData, the principal-scoped SQO dedup
 * searches under their advisory locks, cropCoinPair (ImageMagick), the media
 * ingest into the lane's marked suite media root, the record-delete door
 * (deleteRecordsThroughDoor, RCD-05).
 *
 * Cases:
 *  (a) one lot → exactly ONE object record, linked to ONE Auction (created with
 *      its Entity), fields written, both coin faces imported and linked;
 *  (b) a repeat commit creates nothing — on the (Auction, lot number) key, and
 *      on the canonical lot URL alone when the lot number differs;
 *  (c) a search batch ('Multiple auction houses') whose category does not
 *      split creates NO Entity and NO Auction (no sentinel junk records);
 *  (d) a failure on the SECOND face deletes the first face's image record and
 *      strips its portal locator — the pair is all-or-nothing — THROUGH THE
 *      RECORD-DELETE DOOR: the record's NEW Activity row is paired by a DELETE
 *      row (the bare engine wrote none: an Activity log naming a record that was
 *      born and never saying it is gone).
 *
 * SCRATCH HYGIENE: `zzna` situation (→ matrix_test), records created at
 * runtime, swept by dropSituation (asserted 0 residue); the image section's
 * activity rows swept (and counted 0); media files named `zzna…` swept from
 * the lane's suite media root.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { toDedaloError, toErrorBody } from '../../src/core/errors/index.ts';
import type { HarvestDeps } from '../../src/core/harvest/harvest.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import type { PinnedHopRequest, PinnedHopResponse } from '../../src/core/security/ssrf_guard.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import {
	removeCreatedImageRecords,
	tool,
} from '../../tools/tool_numisdata_acquisition/server/index.ts';
import {
	type AcquisitionTargets,
	withAcquisitionSeamForTests,
} from '../../tools/tool_numisdata_acquisition/server/lib/domain/targets.ts';
import { toolTimeMachineBulkRevert } from '../../tools/tool_time_machine/server/bulk_revert.ts';
import {
	countActivityRows,
	countRecordActivityRows,
	countScratchSectionActivityRows,
	sweepActivityRows,
	sweepBulkRuns,
	sweepScratchSectionActivityRows,
} from '../helpers/activity_rows.ts';

const TLD = 'zzna';
const USER_ID = -1;

const TARGETS: AcquisitionTargets = {
	object: 'zzna1',
	weight: 'zzna2',
	diameter: 'zzna3',
	inventoryNumber: 'zzna4',
	dateText: 'zzna5',
	auctionRelation: 'zzna6',
	obverseDesign: 'zzna7',
	reverseDesign: 'zzna8',
	publicRemark: 'zzna9',
	sourceUri: 'zzna10',
	typeRelation: 'zzna11',
	obversePortal: 'zzna12',
	reversePortal: 'zzna13',
	auctionSection: 'zzna20',
	auctionCompany: 'zzna21',
	auctionNumberTitle: 'zzna22',
	auctionCode: 'zzna23',
	entitySection: 'zzna30',
	entityName: 'zzna31',
	typeSection: 'zzna40',
	typeCode: 'zzna41',
	typeCatalogueRelation: 'zzna42',
	catalogueSection: 'zzna50',
	catalogueName: 'zzna51',
	imageSection: 'zzna60',
	imageComponent: 'zzna61',
};

/** A reverse portal no ontology node backs: its add_new_element fails, AFTER the obverse landed. */
const MISSING_PORTAL = 'zzna99';

const component = (tipo: string, parent: string, model: string, translatable = false) => ({
	tipo,
	parent,
	model,
	is_translatable: translatable,
	term: { 'lg-eng': `zz ${tipo}`, 'lg-spa': `zz ${tipo}` },
});
const section = (tipo: string) => ({
	tipo,
	parent: 'test1',
	model: 'section',
	term: { 'lg-eng': `zz ${tipo}`, 'lg-spa': `zz ${tipo}` },
});

/** A relation whose links are of another type than the general dd151 (RCZ-056). */
const INDEX_LINK = { properties: { config_relation: { relation_type: 'dd96' } } };

/** A face portal's explicit request_config: its one target is the image section. */
const imagePortalConfig = {
	source: {
		request_config: [
			{ sqo: { section_tipo: [{ source: 'section', value: [TARGETS.imageSection] }] } },
		],
	},
};

const SITUATION = situation({
	tld: TLD,
	name: 'numisdata acquisition commit',
	nodes: [
		section(TARGETS.object),
		component(TARGETS.weight, TARGETS.object, 'component_number'),
		component(TARGETS.diameter, TARGETS.object, 'component_number'),
		component(TARGETS.inventoryNumber, TARGETS.object, 'component_input_text'),
		component(TARGETS.dateText, TARGETS.object, 'component_input_text', true),
		{
			...component(TARGETS.auctionRelation, TARGETS.object, 'component_autocomplete'),
			...INDEX_LINK,
		},
		component(TARGETS.obverseDesign, TARGETS.object, 'component_text_area', true),
		component(TARGETS.reverseDesign, TARGETS.object, 'component_text_area', true),
		component(TARGETS.publicRemark, TARGETS.object, 'component_text_area', true),
		component(TARGETS.sourceUri, TARGETS.object, 'component_iri'),
		{ ...component(TARGETS.typeRelation, TARGETS.object, 'component_autocomplete'), ...INDEX_LINK },
		// The face portals TARGET the image section (as the real numisdata portals
		// target rsc170): an add_new_element outside a portal's target_sections is
		// refused (T0-2 / D2), so the situation declares what the install declares.
		{
			...component(TARGETS.obversePortal, TARGETS.object, 'component_portal'),
			properties: imagePortalConfig,
		},
		{
			...component(TARGETS.reversePortal, TARGETS.object, 'component_portal'),
			properties: imagePortalConfig,
		},
		section(TARGETS.auctionSection),
		{
			...component(TARGETS.auctionCompany, TARGETS.auctionSection, 'component_autocomplete'),
			...INDEX_LINK,
		},
		component(TARGETS.auctionNumberTitle, TARGETS.auctionSection, 'component_input_text'),
		component(TARGETS.auctionCode, TARGETS.auctionSection, 'component_input_text', true),
		section(TARGETS.entitySection),
		component(TARGETS.entityName, TARGETS.entitySection, 'component_input_text'),
		section(TARGETS.typeSection),
		component(TARGETS.typeCode, TARGETS.typeSection, 'component_input_text'),
		component(TARGETS.typeCatalogueRelation, TARGETS.typeSection, 'component_select'),
		section(TARGETS.catalogueSection),
		component(TARGETS.catalogueName, TARGETS.catalogueSection, 'component_input_text'),
		section(TARGETS.imageSection),
		component(TARGETS.imageComponent, TARGETS.imageSection, 'component_image'),
		// The image section's button_new. Each face's portal add_new_element is a
		// TOOL create (T0-2 / D3 REVISED): SECTION level + target_sections, it does
		// not ask the button; the node keeps the section create-able at the user
		// New-button doors too.
		component('zzna62', TARGETS.imageSection, 'button_new'),
	],
	// One curated Type ('ZZCAT-77') a lot's description can cite.
	records: [
		{
			section_tipo: TARGETS.catalogueSection,
			section_id: 1,
			columns: {
				string: { [TARGETS.catalogueName]: [{ id: 1, lang: 'lg-nolan', value: 'ZZCAT' }] },
			},
		},
		{
			section_tipo: TARGETS.typeSection,
			section_id: 1,
			columns: {
				string: { [TARGETS.typeCode]: [{ id: 1, lang: 'lg-nolan', value: '77' }] },
				relation: {
					[TARGETS.typeCatalogueRelation]: [
						{
							id: 1,
							type: 'dd151',
							section_tipo: TARGETS.catalogueSection,
							section_id: 1,
							from_component_tipo: TARGETS.typeCatalogueRelation,
						},
					],
				},
			},
		},
	],
});

const IMAGE_URL = 'https://www.jesusvico.com/zz/coin_pair.png';
let coinPair: Uint8Array;

/** A scripted image site through the harvesting door's own `hop` seam (no socket). */
function scriptedSite(): HarvestDeps {
	const hop = async (request: PinnedHopRequest): Promise<PinnedHopResponse> => {
		const found = request.url.toString() === IMAGE_URL;
		const headers = new Headers(found ? { 'content-type': 'image/png' } : {});
		return {
			status: found ? 200 : 404,
			headers,
			location: null,
			bytes: found ? coinPair : new Uint8Array(0),
			truncated: false,
			bodySkipped: false,
		};
	};
	return { hop, sleep: async () => {}, setTimer: () => {} };
}

async function contextFor(options: Record<string, unknown>): Promise<ToolActionContext> {
	return {
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		options,
		background: false,
		clientSignal: AbortSignal.abort(), // the client is GONE: a write finishes all the same
	};
}

interface LotResult {
	section_id: number | null;
	error: unknown;
	skipped: boolean;
	fields_unread: string[];
	auction_section_id: number | null;
	auction_created: boolean | null;
	images_created: string[] | null;
	images_error: unknown;
	images_orphaned: number[];
}

/** Run commit_lots with the tool rebound to the situation (and `targets` overrides). */
async function commit(
	options: Record<string, unknown>,
	targets: Partial<AcquisitionTargets> = {},
): Promise<LotResult[]> {
	const action = tool.apiActions?.commit_lots as {
		handler: (context: ToolActionContext) => Promise<unknown>;
	};
	const response = (await withAcquisitionSeamForTests(
		{ targets: { ...TARGETS, ...targets }, harvest: scriptedSite() },
		async () => action.handler(await contextFor(options)),
	)) as { ok: boolean; data: { results: LotResult[]; bulk_process_id: number | null } };
	expect(response.ok).toBe(true);
	lastBulkProcessId = response.data.bulk_process_id;
	if (lastBulkProcessId !== null) bulkProcessIds.push(lastBulkProcessId);
	return response.data.results;
}

/** Every dd800 run a commit minted (swept after), and the latest one. */
const bulkProcessIds: number[] = [];
let lastBulkProcessId: number | null = 0;

/** How many dd800 run records exist (a batch that writes nothing must add none). */
async function bulkRunCount(): Promise<number> {
	const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM "${bulkTable}" WHERE section_tipo = 'dd800'`,
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/** The bulk ids on every TM row of one record (null = an unattributed row). */
async function tmBulkIds(sectionTipo: string, sectionId: number): Promise<(number | null)[]> {
	const rows = (await sql.unsafe(
		`SELECT bulk_process_id FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as { bulk_process_id: number | null }[];
	return rows.map((row) => (row.bulk_process_id === null ? null : Number(row.bulk_process_id)));
}

/** The section ids a section holds now. */
async function idsOf(sectionTipo: string): Promise<number[]> {
	const table = (await getMatrixTableFromTipo(sectionTipo)) as string;
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${table}" WHERE section_tipo = $1 ORDER BY section_id`,
		[sectionTipo],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** How many image-section ids the allocator has handed out (matrix_counter.value). */
async function mintedImageIds(): Promise<number> {
	const rows =
		(await sql`SELECT value FROM matrix_counter WHERE tipo = ${TARGETS.imageSection}`) as {
			value: number;
		}[];
	return Number(rows[0]?.value ?? 0);
}

/** One stored relation component of a record, as the matrix holds it. */
async function relationOf(
	sectionTipo: string,
	sectionId: number,
	tipo: string,
): Promise<unknown[]> {
	const table = (await getMatrixTableFromTipo(sectionTipo)) as string;
	const rows = (await sql.unsafe(
		`SELECT relation->$1 AS items FROM "${table}" WHERE section_tipo = $2 AND section_id = $3`,
		[tipo, sectionTipo, sectionId],
	)) as { items: unknown }[];
	const items = rows[0]?.items;
	return Array.isArray(items) ? items : [];
}

/** The first stored value of one literal component of an object record (null = none). */
async function storedValue(sectionId: number, tipo: string): Promise<unknown> {
	const table = (await getMatrixTableFromTipo(TARGETS.object)) as string;
	const rows = (await sql.unsafe(
		`SELECT coalesce(string->$1, number->$1)->0->'value' AS value
		   FROM "${table}" WHERE section_tipo = $2 AND section_id = $3`,
		[tipo, TARGETS.object, sectionId],
	)) as { value: unknown }[];
	return rows[0]?.value ?? null;
}

/** A file of the same staging folder that no import of this gate staged: never touched. */
const OTHER_FILE = 'zz_other.txt';
const importStaging = (): string => stagingDir(USER_ID, 'numisdata_acquisition');

/** What the tool's own staging folder holds. */
function stagedFiles(): string[] {
	return readdirSync(importStaging(), { withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => entry.name);
}

/** The Activity DELETE rows (a dd551 payload carrying delete_mode) naming one record. */
async function deleteActivityRows(sectionTipo: string, sectionId: number): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_activity
		  WHERE section_tipo = 'dd542'
		    AND string->'dd546'->0->>'value' = $1
		    AND misc->'dd551'->0->'value'->>'section_id' = $2
		    AND misc->'dd551'->0->'value'->>'delete_mode' IS NOT NULL`,
		[sectionTipo, String(sectionId)],
	)) as { n: number }[];
	return rows[0]?.n ?? -1;
}

/** Remove every file this gate's ingest put under the lane's suite media root. */
function sweepMedia(dir: string | null): void {
	if (dir === null) return;
	let entries: import('node:fs').Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) sweepMedia(path);
		else if (entry.name.startsWith(TLD)) rmSync(path, { force: true });
	}
}

const AUCTION = {
	auctionHouse: 'Zz Numismatic House',
	auctionNumber: '180',
	title: 'Zz spring sale',
	sourceDomain: 'jesusvico.com',
};

/** A jesusvico lot of sale 180 (its canonical URL is rebuilt from `lotIdentifier`). */
const lot = (lotNumber: string, lotId = lotNumber) => ({
	lotIdentifier: `jesusvico:180:${lotId}`,
	lotNumber,
	description: 'A/ Laureate head right. R/ Eagle standing left. ZZCAT-77.',
	weight: '3.85 g',
	diameter: '18 mm',
	images: [{ sourceUrl: IMAGE_URL }],
});

beforeAll(async () => {
	expect(config.media.rootPath, 'no suite media root — the preload did not arm it').not.toBeNull();
	await ensureSituation(SITUATION);
	mkdirSync(importStaging(), { recursive: true });
	writeFileSync(join(importStaging(), OTHER_FILE), 'kept');
	// Two coin-sized blobs on white (each well over crop_50's 30000 px area floor):
	// what cropCoinPair splits into obverse + reverse.
	const magick = Bun.spawnSync([
		'magick',
		'-size',
		'1000x500',
		'xc:white',
		'-fill',
		'gray30',
		'-draw',
		'circle 250,250 250,80',
		'-draw',
		'circle 750,250 750,80',
		'png:-',
	]);
	expect(magick.exitCode).toBe(0);
	coinPair = new Uint8Array(magick.stdout);
}, 60000);

/** Set by (a) once it committed a lot: the per-section activity floor is measurable. */
let lotBorn = false;

afterAll(async () => {
	sweepMedia(config.media.rootPath);
	// The tool's own staging directory under the suite root (its `.names` map included).
	rmSync(importStaging(), { recursive: true, force: true });
	const bulkSwept = await sweepBulkRuns(bulkProcessIds);
	// CLEAN UP FIRST, assert after (W5 review 5 #5): a failed floor must not leak
	// the zz situation or its activity rows.
	await sweepActivityRows(TARGETS.imageSection);
	const imageResidue = await countActivityRows(TARGETS.imageSection);
	// every run's / revert's dd800 NEW row, and the lots', auctions' and entities'
	// NEW/SAVE/DELETE rows (W5 review 3 #8)
	const bulkResidue = await countRecordActivityRows('dd800', bulkProcessIds);
	const scratchSections = [TARGETS.object, TARGETS.auctionSection, TARGETS.entitySection];
	const sectionSweeps: { section: string; swept: number; residue: number }[] = [];
	for (const section of scratchSections) {
		const swept = await sweepScratchSectionActivityRows(section);
		sectionSweeps.push({ section, swept, residue: await countScratchSectionActivityRows(section) });
	}
	const situationResidue = await dropSituation(SITUATION);
	expect(imageResidue).toBe(0);
	expect(bulkSwept).toBeGreaterThanOrEqual(bulkProcessIds.length); // floored: the gate mints them all
	expect(bulkResidue).toBe(0);
	for (const { section, swept, residue } of sectionSweeps) {
		// each section is KNOWN to log once (a) ran: it births a lot, its Auction and
		// its Entity (W5 review 4 #5/#6 — the predicate floored, not only the residue);
		// a run filtered past (a) births none, so the floor has nothing to measure
		if (lotBorn)
			expect(swept, `${section}: the sweep predicate matched nothing`).toBeGreaterThan(0);
		expect(residue).toBe(0);
	}
	expect(situationResidue).toBe(0);
});

describe('commit_lots writes through the engine, once per lot', () => {
	test('(a) one lot: ONE object record, ONE Auction (+ Entity), fields and both faces linked', async () => {
		const [result] = await commit({
			lots: [lot('215')],
			auction: AUCTION,
			company_selection: { create: true, name: AUCTION.auctionHouse },
		});
		expect(result?.error).toBeNull();
		expect(result?.skipped).toBe(false);
		expect(result?.images_error).toBeNull();
		const objectId = result?.section_id as number;
		lotBorn = true;
		expect(await idsOf(TARGETS.object)).toEqual([objectId]);
		expect(result?.auction_created).toBe(true);
		const auctionIds = await idsOf(TARGETS.auctionSection);
		expect(auctionIds).toEqual([result?.auction_section_id as number]);
		expect((await idsOf(TARGETS.entitySection)).length).toBe(1);
		// The lot is linked to THAT Auction, and the Auction to its Entity.
		const auctionLink = await relationOf(TARGETS.object, objectId, TARGETS.auctionRelation);
		expect(auctionLink).toMatchObject([
			{ type: 'dd96', section_tipo: TARGETS.auctionSection, section_id: auctionIds[0] },
		]);
		expect(
			await relationOf(TARGETS.auctionSection, auctionIds[0] as number, TARGETS.auctionCompany),
		).toMatchObject([{ type: 'dd96', section_tipo: TARGETS.entitySection }]);
		expect(await relationOf(TARGETS.object, objectId, TARGETS.typeRelation)).toMatchObject([
			{ type: 'dd96', section_tipo: TARGETS.typeSection, section_id: 1 },
		]);
		// Both faces: two image records, one per portal.
		expect(result?.images_created).toHaveLength(2);
		// …and nothing stays staged: the photo is of no use once its halves are in
		expect(stagedFiles()).toEqual([OTHER_FILE]);
		const images = await idsOf(TARGETS.imageSection);
		expect(images).toHaveLength(2);
		expect(await relationOf(TARGETS.object, objectId, TARGETS.obversePortal)).toMatchObject([
			{ section_tipo: TARGETS.imageSection },
		]);
		expect(await relationOf(TARGETS.object, objectId, TARGETS.reversePortal)).toMatchObject([
			{ section_tipo: TARGETS.imageSection },
		]);
	}, 120000);

	test('(b) a repeat commit creates nothing: (Auction, lot number) key, then the URL key alone', async () => {
		const before = {
			objects: await idsOf(TARGETS.object),
			auctions: await idsOf(TARGETS.auctionSection),
			images: await idsOf(TARGETS.imageSection),
			runs: await bulkRunCount(),
		};
		const options = {
			auction: AUCTION,
			company_selection: { create: true, name: AUCTION.auctionHouse },
		};
		const [repeat] = await commit({ ...options, lots: [lot('215')] });
		expect(repeat?.skipped).toBe(true);
		expect(repeat?.section_id).toBe(before.objects[0] as number);
		// Same lot identity (same canonical URL), a lot number the lot key never saw.
		const [byUrl] = await commit({ ...options, lots: [lot(' 9215 ', '215')] });
		expect(byUrl?.skipped).toBe(true);
		expect(byUrl?.section_id).toBe(before.objects[0] as number);
		// W5 review #13: a batch that wrote nothing minted no run (no empty dd800 behind it)
		expect(lastBulkProcessId).toBeNull();
		// W5 review 3 #7: the FIRST lot of a batch with NO URL key (no identifier — the cache
		// is empty, so only a read-only Auction lookup proves it): still skipped, still no run
		const [noUrl] = await commit({
			...options,
			lots: [{ ...lot('215'), lotIdentifier: undefined }],
		});
		expect(noUrl?.skipped).toBe(true);
		expect(noUrl?.section_id).toBe(before.objects[0] as number);
		expect(lastBulkProcessId).toBeNull();
		expect(await bulkRunCount()).toBe(before.runs);
		expect(await idsOf(TARGETS.object)).toEqual(before.objects);
		expect(await idsOf(TARGETS.auctionSection)).toEqual(before.auctions);
		expect(await idsOf(TARGETS.imageSection)).toEqual(before.images);
	}, 120000);

	test('(c) a search batch whose category does not split: no Entity, no Auction', async () => {
		const entities = await idsOf(TARGETS.entitySection);
		const auctions = await idsOf(TARGETS.auctionSection);
		const [result] = await commit({
			lots: [{ ...lot('31', '31'), lotIdentifier: undefined, category: 'Roman Republic' }],
			auction: {
				auctionHouse: 'Multiple auction houses',
				auctionNumber: 'zz-search-hash',
				sourceDomain: 'biddr.com',
			},
		});
		expect(result?.error).toBeNull();
		expect(result?.auction_section_id).toBeNull();
		expect(await idsOf(TARGETS.entitySection)).toEqual(entities);
		expect(await idsOf(TARGETS.auctionSection)).toEqual(auctions);
		// The lot itself was still created, unlinked.
		expect(
			await relationOf(TARGETS.object, result?.section_id as number, TARGETS.auctionRelation),
		).toEqual([]);
	}, 120000);

	test('(d) the SECOND face fails: the first face’s image record and its locator are gone', async () => {
		const imagesBefore = await idsOf(TARGETS.imageSection);
		const mintedBefore = await mintedImageIds();
		const [result] = await commit(
			{
				lots: [lot('77')],
				auction: AUCTION,
				company_selection: { create: true, name: AUCTION.auctionHouse },
			},
			{ reversePortal: MISSING_PORTAL },
		);
		expect(result?.error).toBeNull(); // the lot itself is real and complete
		expect(result?.images_created).toBeNull();
		expect(result?.images_error).not.toBeNull();
		expect(result?.images_orphaned).toEqual([]);
		// Neither the photo nor the half no record took stays staged.
		expect(stagedFiles()).toEqual([OTHER_FILE]);
		// Anti-vacuity: the obverse record WAS minted (the failure is the second face's,
		// not an early crop/fetch refusal that never reached a record)…
		expect(await mintedImageIds()).toBe(mintedBefore + 1);
		// …through the record-delete door: its Activity DELETE row exists, exactly one.
		expect(await deleteActivityRows(TARGETS.imageSection, mintedBefore + 1)).toBe(1);
		// …and no image record survives the failed pair, nor the lot's obverse locator.
		expect(await idsOf(TARGETS.imageSection)).toEqual(imagesBefore);
		expect(
			await relationOf(TARGETS.object, result?.section_id as number, TARGETS.obversePortal),
		).toEqual([]);
	}, 120000);

	test('(i) a lot whose images failed gets them from a re-run; a lot that has them is left alone (RDA-336)', async () => {
		const options = {
			auction: AUCTION,
			company_selection: { create: true, name: AUCTION.auctionHouse },
		};
		const unreachable = { ...lot('88'), images: [{ sourceUrl: `${IMAGE_URL}?gone` }] };
		const [first] = await commit({ ...options, lots: [unreachable] });
		// FLOOR: the lot was born without images, and its report says why (RDA-1180)
		expect(first?.images_error).toMatchObject({
			message: expect.stringMatching(/^Could not download the lot image \(HTTP \d{3}\)\.$/),
		});
		const objectId = first?.section_id as number;
		expect(await relationOf(TARGETS.object, objectId, TARGETS.obversePortal)).toEqual([]);

		const [again] = await commit({ ...options, lots: [lot('88')] });
		expect(again?.skipped).toBe(true);
		expect(again?.section_id).toBe(objectId);
		expect(again?.images_error).toBeNull();
		expect(again?.images_created).toHaveLength(2);
		for (const portal of [TARGETS.obversePortal, TARGETS.reversePortal]) {
			expect(await relationOf(TARGETS.object, objectId, portal)).toHaveLength(1);
		}
		// under the re-run's own bulk id, so it can be reverted
		expect(await tmBulkIds(TARGETS.object, objectId)).toContain(lastBulkProcessId);

		const images = await idsOf(TARGETS.imageSection);
		const [third] = await commit({ ...options, lots: [lot('88')] });
		expect(third?.images_created).toBeNull();
		expect(lastBulkProcessId).toBeNull();
		expect(await idsOf(TARGETS.imageSection)).toEqual(images);
	}, 120000);

	test('(q) the whole description is kept beside the two designs, a legend is not cut, an unsure weight is said (RDA-1459, RDA-1421, RDA-1422)', async () => {
		const description =
			'Felipe II (1556-1598). 8 reales. Sevilla. A/ Escudo. R/ VICTORIA AV G. Victoria a izquierda. AR. 1.026,92 g. ZZCAT-77b. MBC.';
		const [result] = await commit({
			lots: [{ ...lot('91'), description, weight: '1,234 g', images: [] }],
			auction: AUCTION,
			company_selection: { create: true, name: AUCTION.auctionHouse },
		});
		expect(result?.error).toBeNull();
		const id = result?.section_id as number;
		expect(await storedValue(id, TARGETS.publicRemark)).toBe(`<p>${description}</p>`);
		expect(await storedValue(id, TARGETS.obverseDesign)).toBe('<p>Escudo</p>');
		expect(await storedValue(id, TARGETS.reverseDesign)).toBe(
			'<p>VICTORIA AV G. Victoria a izquierda</p>',
		);
		expect(await storedValue(id, TARGETS.diameter)).toBe(18);
		expect(await storedValue(id, TARGETS.weight)).toBeNull();
		expect(result?.fields_unread).toEqual([`zz ${TARGETS.weight}: 1,234 g`]);
		// 77b is another type than the curated 77: never linked, cited as printed
		expect(result).toMatchObject({ type_section_id: null, type_citation: 'ZZCAT-77b' });
		expect(await relationOf(TARGETS.object, id, TARGETS.typeRelation)).toEqual([]);
	}, 120000);

	test('(q2) a lot text is TEXT: what is in angle brackets is kept, one paragraph per line (RDF-21)', async () => {
		const [result] = await commit({
			lots: [
				{
					...lot('92'),
					description: 'A/ Head <style> & star. R/ Eagle <plated>.\n\nRIC 3 <title page> and more',
					datePeriod: 'AD < 100 & later',
					images: [],
				},
			],
			auction: AUCTION,
			company_selection: { create: true, name: AUCTION.auctionHouse },
		});
		expect(result?.error).toBeNull();
		const id = result?.section_id as number;
		expect(await storedValue(id, TARGETS.publicRemark)).toBe(
			'<p>A/ Head &lt;style&gt; &amp; star. R/ Eagle &lt;plated&gt;.</p><p></p><p>RIC 3 &lt;title page&gt; and more</p>',
		);
		expect(await storedValue(id, TARGETS.obverseDesign)).toBe(
			'<p>Head &lt;style&gt; &amp; star</p>',
		);
		expect(await storedValue(id, TARGETS.reverseDesign)).toMatch(/^<p>Eagle &lt;plated&gt;/);
		// a plain-text field keeps the text as it is
		expect(await storedValue(id, TARGETS.dateText)).toBe('AD < 100 & later');
	}, 120000);

	test('(r) a lot that fails with an unexpected error: its cause is in the log, under the id its line carries (RDA-1257)', async () => {
		const lines: string[] = [];
		const sink = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		});
		const scope = {
			requestId: 'zz-req-1257',
			clientIp: '127.0.0.1',
			session: null,
			principal: await resolvePrincipal(USER_ID),
		};
		// an untyped fault in the middle of the lot
		const broken = {
			...lot('92'),
			get description(): string {
				throw new TypeError('zz raw driver text');
			},
		};
		const [result] = await runWithRequestContext(scope, () =>
			commit({
				lots: [broken],
				auction: AUCTION,
				company_selection: { create: true, name: AUCTION.auctionHouse },
			}),
		).finally(() => sink.mockRestore());
		expect(result?.section_id).toBeNull();
		expect(result?.error).toMatchObject({
			code: 'internal.unexpected',
			request_id: 'zz-req-1257',
		});
		const logged = lines.filter((line) => line.includes('[req zz-req-1257]'));
		expect(logged).toHaveLength(1);
		expect(logged[0]).toStartWith('[tool_numisdata_acquisition] internal.unexpected step=lot');
		expect(logged[0]).toContain('zz raw driver text');
		expect(JSON.stringify(result)).not.toContain('zz raw driver text');
	}, 120000);

	test('(e) cleanup of an image record a CONCURRENT delete already removed: not orphaned', async () => {
		const live = await createSectionRecord(TARGETS.imageSection, USER_ID);
		const gone = await createSectionRecord(TARGETS.imageSection, USER_ID);
		// The concurrent delete: the row is gone before the cleanup reaches it.
		expect((await deleteSectionRecord(TARGETS.imageSection, gone, USER_ID)).deleted).toEqual([
			gone,
		]);
		const imagesBefore = await idsOf(TARGETS.imageSection);
		expect(imagesBefore).toContain(live);
		expect(imagesBefore).not.toContain(gone);
		const orphaned = await withAcquisitionSeamForTests(
			{ targets: TARGETS, harvest: scriptedSite() },
			async () => removeCreatedImageRecords(await contextFor({}), [gone, live]),
		);
		// Neither is orphaned: one was already gone, the other the door removed now.
		expect(orphaned).toEqual([]);
		expect(await idsOf(TARGETS.imageSection)).toEqual(imagesBefore.filter((id) => id !== live));
		expect(await deleteActivityRows(TARGETS.imageSection, live)).toBe(1);
		expect(await deleteActivityRows(TARGETS.imageSection, gone)).toBe(0);
	}, 120000);

	test('(f) the batch is ONE bulk run: every TM row of every record it wrote carries its dd800 id (RCX-146)', async () => {
		// The run CREATES an Entity ('Zz Run House' — a name no other leg uses): it is
		// a record the run wrote, so it joins `written` and the revert must remove it
		// (RCY-395 — the leg used to commit it and never look at it again).
		const entitiesBefore = await idsOf(TARGETS.entitySection);
		const [result] = await commit({
			lots: [lot('316')],
			auction: { ...AUCTION, auctionNumber: '181' },
			company_selection: { create: true, name: 'Zz Run House' },
		});
		expect(result?.error).toBeNull();
		expect(lastBulkProcessId).toBeGreaterThan(0);
		const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
		const minted = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${bulkTable}" WHERE section_tipo = 'dd800' AND section_id = $1`,
			[lastBulkProcessId],
		)) as { n: number }[];
		expect(minted[0]?.n).toBe(1);
		const createdEntities = (await idsOf(TARGETS.entitySection)).filter(
			(id) => !entitiesBefore.includes(id),
		);
		expect(createdEntities.length, 'FLOOR: the run created its Entity').toBe(1);
		const entityId = createdEntities[0] as number;
		const auctionId = result?.auction_section_id as number;
		const written: [string, number][] = [
			[TARGETS.object, result?.section_id as number],
			[TARGETS.auctionSection, auctionId],
			[TARGETS.entitySection, entityId],
		];
		// the image records the faces created through add_new_element are born INTO
		// the run too (W5 review part 1 #5) — the save's bulk id reaches the create
		// images_created reads '<portal label> #<section_id>'
		const images = (result?.images_created ?? []).map((entry) => Number(entry.split('#').pop()));
		expect(images.every((image) => Number.isInteger(image) && image > 0)).toBe(true);
		expect(images.length, 'FLOOR: the lot created its face images').toBeGreaterThan(0);
		for (const image of images) written.push([TARGETS.imageSection, image]);
		for (const [sectionTipo, sectionId] of written) {
			const ids = await tmBulkIds(sectionTipo, sectionId);
			expect(ids.length, `${sectionTipo}/${sectionId} has TM rows`).toBeGreaterThan(0); // FLOOR
			expect(
				ids.every((id) => id === lastBulkProcessId),
				`${sectionTipo}/${sectionId}: ${ids}`,
			).toBe(true);
		}
		// The media write-back of each face is AUDITED in the run (owner ruling
		// 2026-12-06, files_info_persist.ts persistUploadedMedia): its visible TM row
		// carries the run id…
		for (const image of images) {
			const media = (await sql.unsafe(
				`SELECT bulk_process_id FROM matrix_time_machine
				 WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 AND tm_role IS NULL`,
				[TARGETS.imageSection, image, TARGETS.imageComponent],
			)) as { bulk_process_id: number | null }[];
			expect(
				media.map((row) => Number(row.bulk_process_id)),
				`${image} media row`,
			).toEqual([Number(lastBulkProcessId)]);
		}
		// …so reverting the run REMOVES each image record: it holds only the run's
		// values (before the ruling the TM-less media key read as a foreign value and
		// the revert kept every image, reported created_record_kept).
		const response = await toolTimeMachineBulkRevert(
			await contextFor({ bulk_process_id: lastBulkProcessId }),
		);
		expect(response.ok, JSON.stringify(response)).toBe(true);
		const revert = response.data as {
			bulk_process_id: number;
			skipped: { reason: string; section_tipo: string; section_id: number }[];
		};
		bulkProcessIds.push(Number(revert.bulk_process_id));
		// NOTHING the run wrote is kept, in ANY section (the bibliography sibling's
		// shape): a created record the revert skipped would be a record of the run
		// surviving its revert.
		const reported = revert.skipped
			.map((entry) => `${entry.section_tipo}/${entry.section_id}:${entry.reason}`)
			.sort();
		expect(reported).toEqual([]);
		for (const image of images) expect(await idsOf(TARGETS.imageSection)).not.toContain(image);
		expect(await idsOf(TARGETS.object)).not.toContain(result?.section_id as number);
		expect(await idsOf(TARGETS.auctionSection)).not.toContain(auctionId);
		expect(await idsOf(TARGETS.entitySection)).not.toContain(entityId);
	}, 120000);
});

/** Run one of the tool's actions rebound to the situation; its envelope `data`. */
async function act<T>(name: string, options: Record<string, unknown>, hop?: HarvestDeps['hop']) {
	const action = tool.apiActions?.[name] as {
		handler: (context: ToolActionContext) => Promise<unknown>;
	};
	const site = scriptedSite();
	const response = (await withAcquisitionSeamForTests(
		{ targets: TARGETS, harvest: hop === undefined ? site : { ...site, hop } },
		// the caller is still there (contextFor's is gone: a preview stops with its client)
		async () => action.handler({ ...(await contextFor(options)), clientSignal: undefined }),
	)) as { ok: boolean; data: T };
	expect(response.ok).toBe(true);
	return response.data;
}

describe('RDA-071: one sale is one Auction, from its listing page and from its lots', () => {
	interface Preview {
		auction: Record<string, unknown>;
		lots: Record<string, unknown>[];
		auction_status: { exists: boolean; section_id: number | null; number: string };
	}
	const SALE = 'https://www.numisbids.com/sale/9071';
	const HOUSE = 'Zz Numisbids House';
	const header = `<div class="salestatus"><div class="text"><span class="name">${HOUSE}</span><b>Zz sale</b> 9 Jul 2024</div></div>`;
	const listing = `<html><body>${header}<div class="browse"><div class="browsetext-top"><div class="left"><div class="lot"><a href="/sale/9071/lot/1">Lot 1</a></div></div></div><div class="browsetext"><div class="summary"><a>Denarius</a></div></div><button class="watchlot" data-lotid="7101"></button></div></body></html>`;
	const lotPage = (id: string, n: string) =>
		`<html><body>${header}<div class="viewlot"><button class="watchlot" data-lotid="${id}"></button><div class="viewlottext"><div class="left">Lot ${n}</div></div></div><div class="description">Denarius</div></body></html>`;

	async function importPage(url: string, html: string) {
		const preview = await act<Preview>('preview_html', { url, html });
		expect(preview.lots).toHaveLength(1);
		const [result] = await commit({ lots: preview.lots, auction: preview.auction });
		expect(result?.error).toBeNull();
		expect(result?.skipped).toBe(false);
		return { status: preview.auction_status, result: result as LotResult };
	}

	test('(g) a listing page and two single lots of it: ONE Auction, and the preview says so', async () => {
		const before = await idsOf(TARGETS.auctionSection);
		const sale = await importPage(SALE, listing);
		expect(sale.status).toEqual({ exists: false, section_id: null, number: '9071' });
		expect(sale.result.auction_created).toBe(true);
		const auctionId = sale.result.auction_section_id;
		for (const [id, n] of [
			['7102', '2'],
			['7103', '3'],
		] as const) {
			const single = await importPage(`${SALE}/lot/${n}`, lotPage(id, n));
			expect(single.status).toEqual({ exists: true, section_id: auctionId, number: '9071' });
			expect(single.result.auction_section_id).toBe(auctionId);
			expect(single.result.auction_created).toBe(false);
		}
		expect(await idsOf(TARGETS.auctionSection)).toEqual([...before, auctionId as number]);
	}, 120000);

	test('(j) two biddr sales of one house whose titles share a number: two Auctions, two lots (RDA-607)', async () => {
		const house = 'Zz Biddr House';
		const page = (title: string) =>
			`<html><body><div class="catalog-title"><h1>${title}</h1><a>${house}</a></div><div class="lot-navigation"><h2>Lot 1</h2></div></body></html>`;
		const urlOf = (sale: string, id: string) =>
			`https://www.biddr.com/auctions/zzhouse/browse?a=${sale}&l=${id}`;
		const summer = await importPage(urlOf('9101', '91011'), page('Summer Sale 2024'));
		const winter = await importPage(urlOf('9102', '91021'), page('Winter Sale 2024'));
		expect([summer.status.number, winter.status.number]).toEqual(['9101', '9102']);
		expect(winter.result.auction_created).toBe(true);
		expect(winter.result.auction_section_id).not.toBe(summer.result.auction_section_id);
		expect(winter.result.section_id).not.toBe(summer.result.section_id);
	}, 120000);

	test('(k) one Auction record holding two sales: a lot of the other sale is not "already imported" (RDA-607)', async () => {
		const auction = { ...AUCTION, auctionNumber: '182' };
		const company_selection = { create: true, name: AUCTION.auctionHouse };
		const lotOf = (sale: string) => ({ ...lot('1'), lotIdentifier: `jesusvico:${sale}:1` });
		const save = async (sale: string) =>
			(await commit({ auction, company_selection, lots: [lotOf(sale)] }))[0] as LotResult;
		const first = await save('182');
		const other = await save('9182');
		expect([first.skipped, other.skipped]).toEqual([false, false]);
		expect(other.auction_section_id).toBe(first.auction_section_id);
		expect(other.section_id).not.toBe(first.section_id);
		// both found again, each as itself, whichever the number search lists first
		for (const [sale, record] of [
			['182', first],
			['9182', other],
		] as const) {
			const again = await save(sale);
			expect([again.skipped, again.section_id]).toEqual([true, record.section_id]);
		}
	}, 120000);

	test('(l) a search batch: two sales of one house with one title are two Auctions, each the one its own page links', async () => {
		const house = 'Zz Search House';
		const urlOf = (sale: string, id: string) =>
			`https://www.biddr.com/auctions/zzhouse/browse?a=${sale}&l=${id}`;
		const found = (sale: string, id: string) => ({
			...lot('5', id),
			lotIdentifier: id,
			sourceUrl: urlOf(sale, id),
			category: `${house}, E-Auction`,
		});
		const auction = {
			auctionHouse: 'Multiple auction houses',
			auctionIdentifier: 'zz-search-hash',
			sourceDomain: 'biddr.com',
		};
		const [one, two] = await commit({
			auction,
			lots: [found('9201', '92011'), found('9202', '92021')],
		});
		expect([one?.error, two?.error, two?.skipped]).toEqual([null, null, false]);
		expect(two?.auction_section_id).not.toBe(one?.auction_section_id as number);
		const own = await importPage(
			urlOf('9201', '92012'),
			`<html><body><div class="catalog-title"><h1>E-Auction</h1><a>${house}</a></div><div class="lot-navigation"><h2>Lot 6</h2></div></body></html>`,
		);
		expect(own.result.auction_section_id).toBe(one?.auction_section_id as number);
		// a lot whose link names no sale gets no Auction, never one keyed on the title
		const auctions = await idsOf(TARGETS.auctionSection);
		const [unkeyed] = await commit({
			auction,
			lots: [{ ...found('9203', '92031'), sourceUrl: 'https://www.biddr.com/search?s=zz' }],
		});
		expect([unkeyed?.error, unkeyed?.auction_section_id]).toEqual([null, null]);
		expect(await idsOf(TARGETS.auctionSection)).toEqual(auctions);
	}, 120000);

	test('(h) a listing longer than the page cap says how many pages were not read', async () => {
		const page = (last: number): PinnedHopResponse => ({
			status: 200,
			headers: new Headers({ 'content-type': 'text/html' }),
			location: null,
			bytes: new TextEncoder().encode(
				`<html><body><h1>Subasta 9072</h1><a href="?page=${last}">${last}</a></body></html>`,
			),
			truncated: false,
			bodySkipped: false,
		});
		const site =
			(last: number): HarvestDeps['hop'] =>
			async (request) =>
				request.url.pathname === '/robots.txt'
					? { ...page(last), status: 404, bytes: new Uint8Array(0) }
					: page(last);
		const url = 'https://www.jesusvico.com/en/subastas/I9072';
		const long = await act<{ pages_left_out: number }>('preview_url', { url }, site(53));
		expect(long.pages_left_out).toBe(3);
		const whole = await act<{ pages_left_out: number }>('preview_url', { url }, site(2));
		expect(whole.pages_left_out).toBe(0);
	}, 60000);
});

describe('RDA-1458: a listing address copied from a later page', () => {
	for (const { url, param, html } of [
		{
			url: 'https://www.jesusvico.com/en/subastas/I9073?page=3',
			param: 'page',
			html: '<html><body><h1>Subasta 9073</h1><a href="?page=4">4</a></body></html>',
		},
		{
			url: 'https://www.biddr.com/auctions/zz/browse?a=9074&p=3',
			param: 'p',
			html: '<html><body><div class="catalog-title"></div><div class="catalog-grid"></div><div class="pagination-1"><select><option value="4">4</option></select></div></body></html>',
		},
		{
			url: 'https://www.biddr.com/search?s=zz&p=3',
			param: 'p',
			html: '<html><body><input name="s"><div class="pagination-1"><select><option value="4">4</option></select></div></body></html>',
		},
	]) {
		test(url, async () => {
			const asked: string[] = [];
			const hop: HarvestDeps['hop'] = async (request) => {
				const robots = request.url.pathname === '/robots.txt';
				if (!robots) asked.push(request.url.searchParams.get(param) ?? '1');
				return {
					status: robots ? 404 : 200,
					headers: new Headers({ 'content-type': 'text/html' }),
					location: null,
					bytes: robots ? new Uint8Array(0) : new TextEncoder().encode(html),
					truncated: false,
					bodySkipped: false,
				};
			};
			const preview = await act<{ pages_left_out: number }>('preview_url', { url }, hop);
			expect(asked).toEqual(['1', '2', '3', '4']);
			expect(preview.pages_left_out).toBe(0);
		}, 60000);
	}
});

describe('RDA-909: a saved page is imported under its own sale, or refused', () => {
	const urlOf = (sale: string) => `https://www.numisbids.com/sale/${sale}`;
	/** A page of `sale` with one lot; `head` its own address, `rest` its pager. */
	const pageOf = (sale: string, head = '', rest = '') =>
		`<html><head>${head}</head><body><div class="salestatus"><div class="text"><span class="name">Zz House</span><b>Zz ${sale}</b> 9 Jul 2024</div></div><div class="browse"><div class="browsetext-top"><div class="left"><div class="lot"><a href="${urlOf(sale)}/lot/1">Lot 1</a></div></div></div><div class="browsetext"><div class="summary"><a>Denarius</a></div></div><button class="watchlot" data-lotid="${sale}1"></button></div>${rest}</body></html>`;
	const canonical = (url: string) => `<link rel="canonical" href="${url}">`;
	const refusal = (url: string, html: string) =>
		act('preview_html', { url, html }).then(
			() => null,
			(error: unknown) => toErrorBody(toDedaloError(error)).code,
		);
	interface Preview {
		auction: Record<string, unknown>;
		lots: Record<string, unknown>[];
		pages_left_out: number;
	}

	test('(m) the page of one sale under the URL of another is refused, by its lots or by its own address', async () => {
		expect(await refusal(urlOf('9401'), pageOf('9402'))).toBe('request.invalid_options');
		const lotless = (url: string) => `<html><head>${canonical(url)}</head><body></body></html>`;
		expect(await refusal(urlOf('9401'), lotless(urlOf('9402')))).toBe('request.invalid_options');
		expect(await refusal(`${urlOf('9401')}/lot/1`, lotless(`${urlOf('9401')}/lot/2`))).toBe(
			'request.invalid_options',
		);
		expect(
			await refusal(urlOf('9401'), lotless('https://www.biddr.com/auctions/zz/browse?a=9401')),
		).toBe('request.invalid_options');
	});

	test('(n) the page of the URL is read, whatever tracking its own address carries', async () => {
		for (const head of ['', canonical(`${urlOf('9401')}?pg=1`), canonical('https://zz.example/')]) {
			expect(await refusal(urlOf('9401'), pageOf('9401', head))).toBeNull();
		}
		expect(
			await refusal(`${urlOf('9401')}/lot/1`, pageOf('9401', canonical(urlOf('9401')))),
		).toBeNull();
	});

	test('(n2) aureo: padding, sessions and languages name one auction; another number is refused', async () => {
		const page = (id: string) =>
			`<div class="card lot-item"><div class="row my-0 small"><div class="col-4">Lot 1</div><div class="col-4"></div><div class="col-4"></div></div><div class="item-thumb"><a data-auction="${id}" data-numcatalog="1"></a></div></div>`;
		const aureo = (path: string, id: string) => refusal(`https://www.aureo.com/${path}`, page(id));
		expect(await aureo('en/subasta/466', '0466')).toBeNull();
		expect(await aureo('en/subasta/0200', '0200-1')).toBeNull();
		expect(await aureo('es/subasta/0200-2', '0200-1')).toBeNull();
		expect(await aureo('en/subasta/0466', '0467')).toBe('request.invalid_options');
		expect(await aureo('es/subasta/0466', '0467')).toBe('request.invalid_options');
	});

	test('(o) commit: a lot of another sale is refused whole; the batch goes on', async () => {
		const own = await act<Preview>('preview_html', { url: urlOf('9401'), html: pageOf('9401') });
		const other = await act<Preview>('preview_html', { url: urlOf('9402'), html: pageOf('9402') });
		const [foreign, kept] = await commit({
			auction: own.auction,
			lots: [...other.lots, ...own.lots],
		});
		expect([(foreign?.error as { code?: string } | null)?.code, foreign?.section_id]).toEqual([
			'request.invalid_options',
			null,
		]);
		expect([kept?.error, kept?.skipped]).toEqual([null, false]);
		const [again] = await commit({ auction: other.auction, lots: other.lots });
		expect([again?.error, again?.skipped]).toEqual([null, false]);
		expect(again?.auction_section_id).not.toBe(kept?.auction_section_id as number);
	}, 120000);

	test('(p) one saved page of a longer listing says how many pages it is not (RDA-1420)', async () => {
		const leftOut = async (url: string, html: string) =>
			(await act<Preview>('preview_html', { url, html })).pages_left_out;
		expect(await leftOut(urlOf('9401'), pageOf('9401', '', 'Page 1 of 21'))).toBe(20);
		expect(await leftOut(urlOf('9401'), pageOf('9401'))).toBe(0);
		expect(
			await leftOut(
				'https://www.biddr.com/auctions/zz/browse?a=9403',
				'<select class="pagination-1"><option>1</option><option>7</option></select>',
			),
		).toBe(6);
		const jesusvico = '<h1>Subasta</h1><a href="?page=3">3</a>';
		expect(await leftOut('https://www.jesusvico.com/en/subastas/I9404', jesusvico)).toBe(2);
		expect(await leftOut('https://www.jesusvico.com/en/lot/I9404-1-1/5-1-zz', jesusvico)).toBe(0);
		const aureo =
			'<a id="viewall" data-from="1" data-to="9"><span class="badge badge-light">1</span></a>';
		expect(await leftOut('https://www.aureo.com/es/subasta/9405', aureo)).toBe(1);
	});
});

describe('RDA-335: a saved page is read, or refused with a sentence, for every source', () => {
	test('the refusal of an unknown address names the sites that can be imported, and only those (RDA-968)', async () => {
		const refusal = await act('preview_url', { url: 'https://auctions.zz.test/1' }).then(
			() => 'accepted',
			(error: unknown) => toErrorBody(toDedaloError(error)).message,
		);
		for (const site of ['jesusvico.com', 'biddr.com', 'aureo.com', 'numisbids.com']) {
			expect(refusal).toContain(site);
		}
		expect(refusal).not.toContain('sixbid.com');
	});

	for (const url of [
		'https://www.jesusvico.com/en/subastas/I9072',
		'https://www.biddr.com/auctions/zz/browse?a=9073',
		'https://www.aureo.com/es/subasta/9074',
		'https://www.numisbids.com/sale/9075',
		'https://www.sixbid.com/en/zz-house/9076',
		'https://www.sixbid.com/en/lots/page/1/perPage/100?term=madrid',
	]) {
		test(url, async () => {
			const html = '<!DOCTYPE html><html><body><h1>Zz sale</h1></body></html>';
			const outcome = await act('preview_html', { url, html }).then(
				() => 'read',
				(error: unknown) => {
					const { code, message } = toErrorBody(toDedaloError(error));
					return `${code}: ${message}`;
				},
			);
			expect(outcome).toMatch(/^(read|tool\.unsupported_target: .*cannot be read.*)$/s);
		});
	}
});

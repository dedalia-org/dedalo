/**
 * tool_bibliography_acquisition commit_publications — ONE bulk run, revertable
 * as a whole (RCX-146; W5 review part 1 I).
 *
 * The tool's write path had no behavioural gate: its targets were fixed install
 * tipos (rsc205/rsc197/rsc212) the suite database never holds. They now live in
 * ONE object (lib/domain/targets.ts), rebound here by
 * `withBibliographySeamForTests` to a scratch `zzbqa` situation.
 *
 * OUTCOME, one commit of one publication (title, pages, abstract, publisher,
 * series number, ISSN + its type term, the article typology term, one author,
 * one series), as the superuser:
 *   - exactly ONE dd800 run record is minted (the response's bulk_process_id);
 *   - every TM row of every record the commit wrote — the publication, the
 *     author's new Person, the new Series — carries that run id;
 *   - the bulk revert of that run removes all three records.
 * Red with the run id dropped from the commit context (TM rows unattributed,
 * the revert finds nothing).
 *
 * SEAM SCOPE (the dd128 census's `not-dd128` verdict rests on the targets
 * being module constants): a seam naming a non-scratch tipo that is not the
 * shipped one (dd128 as the publication section) is REFUSED before the work
 * runs; the shipped targets themselves name `dd` tipos only as the two
 * match-only LOCATOR sections.
 *
 * THE DOCUMENT WRITE-BACK JOINS THE RUN (owner ruling 2026-12-06, review fold
 * 679979e65a S2 #2): a publication with an OJS-shaped `pdfUrl` reaches
 * importDocumentForPublication — the PDF arrives through the harvesting door's
 * scripted `hop` (the seam's `harvest`, no socket) — and the document key's
 * visible Time Machine row carries the commit's run, so the revert REMOVES the
 * publication with skipped empty. Red with the ingest's run dropped.
 *
 * No network: the other publications carry no landing page / PDF URL, and the
 * one that does is served by the scripted hop. Situation, dd800 runs, TM and
 * activity rows, and the document's files in the suite media root are swept
 * after, residue asserted 0.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import type { HarvestDeps } from '../../src/core/harvest/harvest.ts';
import { ghostscriptAvailable } from '../../src/core/media/engine/ghostscript.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import type { PinnedHopRequest, PinnedHopResponse } from '../../src/core/security/ssrf_guard.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	isBulkRunLive,
	withRunMintedOnFirstWrite,
} from '../../src/core/tools/bulk_run_registry.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import {
	MAX_AUTHORS_PER_PUBLICATION,
	tool,
} from '../../tools/tool_bibliography_acquisition/server/index.ts';
import {
	BIBLIOGRAPHY_ACQUISITION_TARGETS,
	type BibliographyTargets,
	withBibliographySeamForTests,
} from '../../tools/tool_bibliography_acquisition/server/lib/domain/targets.ts';
import {
	MAX_BATCH_PDFS,
	REASON_KEYS,
} from '../../tools/tool_bibliography_acquisition/server/lib/error_body.ts';
import { toolTimeMachineBulkRevert } from '../../tools/tool_time_machine/server/bulk_revert.ts';
import {
	countActivityRows,
	countRecordActivityRows,
	sweepActivityRows,
	sweepBulkRuns,
	sweepRecordActivityRows,
} from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const USER_ID = -1;

const TARGETS: BibliographyTargets = {
	publication: 'zzbqa1',
	code: 'zzbqa2',
	title: 'zzbqa3',
	authorship: 'zzbqa4',
	personalName: 'zzbqa5',
	pages: 'zzbqa6',
	abstract: 'zzbqa7',
	publisher: 'zzbqa8',
	seriesRelation: 'zzbqa9',
	seriesNumber: 'zzbqa10',
	issueNumber: 'zzbqa18',
	publicationDate: 'zzbqa11',
	url: 'zzbqa12',
	pdfUri: 'zzbqa13',
	document: 'zzbqa14',
	typologyRelation: 'zzbqa15',
	standardNumber: 'zzbqa16',
	standardNumberTypeRelation: 'zzbqa17',
	peopleSection: 'zzbqa20',
	personSurname: 'zzbqa21',
	personGivenName: 'zzbqa22',
	seriesSection: 'zzbqa30',
	seriesName: 'zzbqa31',
	typologySection: 'zzbqa40',
	standardNumberTypeSection: 'zzbqa50',
};

const term = (tipo: string) => ({ 'lg-eng': `zz ${tipo}`, 'lg-spa': `zz ${tipo}` });
const section = (tipo: string) => ({
	tipo,
	parent: 'test1',
	model: 'section',
	term: term(tipo),
	relations: [{ tipo: 'test24' }],
});
const component = (tipo: string, parent: string, model: string, translatable = false) => ({
	tipo,
	parent,
	model,
	is_translatable: translatable,
	term: term(tipo),
});

const T = TARGETS;
/** Relations whose links are of another type than the general dd151 (RCZ-056). */
const INDEX_LINK = { properties: { config_relation: { relation_type: 'dd96' } } };
const SITUATION = situation({
	tld: 'zzbqa',
	name: 'bibliography acquisition commit',
	nodes: [
		section(T.publication),
		component(T.code, T.publication, 'component_input_text'),
		component(T.title, T.publication, 'component_input_text', true),
		{ ...component(T.authorship, T.publication, 'component_autocomplete'), ...INDEX_LINK },
		component(T.personalName, T.publication, 'component_input_text'),
		component(T.pages, T.publication, 'component_input_text'),
		component(T.abstract, T.publication, 'component_text_area', true),
		component(T.publisher, T.publication, 'component_input_text'),
		{ ...component(T.seriesRelation, T.publication, 'component_portal'), ...INDEX_LINK },
		component(T.seriesNumber, T.publication, 'component_input_text'),
		component(T.issueNumber, T.publication, 'component_input_text'),
		component(T.publicationDate, T.publication, 'component_date'),
		component(T.url, T.publication, 'component_iri'),
		component(T.pdfUri, T.publication, 'component_iri'),
		component(T.document, T.publication, 'component_pdf'),
		{ ...component(T.typologyRelation, T.publication, 'component_select'), ...INDEX_LINK },
		component(T.standardNumber, T.publication, 'component_input_text'),
		component(T.standardNumberTypeRelation, T.publication, 'component_select'),
		section(T.peopleSection),
		component(T.personSurname, T.peopleSection, 'component_input_text'),
		component(T.personGivenName, T.peopleSection, 'component_input_text'),
		section(T.seriesSection),
		component(T.seriesName, T.seriesSection, 'component_input_text'),
		section(T.typologySection),
		section(T.standardNumberTypeSection),
	],
	// the match-only terms the tool links by fixed id (article = 8, ISSN = 2)
	records: [
		{ section_tipo: T.typologySection, section_id: 8, columns: {} },
		{ section_tipo: T.standardNumberTypeSection, section_id: 2, columns: {} },
	],
});

const bulkProcessIds: number[] = [];
const made: Record<string, number[]> = {};

async function contextFor(
	options: Record<string, unknown>,
	extra: Partial<ToolActionContext> = {},
): Promise<ToolActionContext> {
	return {
		...extra,
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		options,
		background: false,
		clientSignal: AbortSignal.abort(), // the client is GONE: a write finishes all the same
	};
}

interface PublicationResult {
	section_id: number | null;
	error: unknown;
	skipped: boolean;
	fields_written: string[];
	series_section_id: number | null;
	series_created: boolean | null;
	series_error: unknown;
	author_section_ids: number[];
	author_errors: unknown[];
	document_imported: boolean;
	document_error: { code: string; message: string } | null;
	abstract_skipped: { lang: string | null; reason: string }[];
}

const PDF_URL = 'https://journal.zz.example/index.php/zzj/article/download/1/2';
const PDF_BYTES = new Uint8Array(
	readFileSync(resolve(import.meta.dir, '../../src/core/test_data/media_kit/pdf.pdf')),
);
const HAVE_GS = ghostscriptAvailable();

/** Four of these fit the batch's 200 MB, a fifth does not. */
const LARGE_PDF = new Uint8Array(45 * 1024 * 1024);
/** What the one capped reader throws past a hop's ceiling (ssrf_guard.ts). */
const bodyCap = (maxBytes: number) =>
	new DedaloError('security.outbound_failed', {
		message: `response exceeds ${maxBytes} bytes`,
		coordinates: { reason: 'body_cap', max_bytes: maxBytes },
	});

/** Every PDF address asked for. */
const pdfRequests: string[] = [];
/** Runs while a PDF is on its way (between the ask and the answer). */
let duringPdfDownload: () => Promise<void> = async () => {};

/** A scripted journal site through the harvesting door's own `hop` seam (no socket). */
function scriptedJournal(): HarvestDeps {
	const hop = async (request: PinnedHopRequest): Promise<PinnedHopResponse> => {
		const url = request.url.toString();
		if (url.includes('/download/')) {
			pdfRequests.push(url);
			await duringPdfDownload();
		}
		const filler = url.includes('/zzfiller/'); // counted, but no document
		const large = url.includes('/zzlarge/'); // 45 MB, counted, but no document
		if (large && LARGE_PDF.byteLength > request.maxBytes) throw bodyCap(request.maxBytes);
		const found = url === PDF_URL || filler || large;
		return {
			status: found ? 200 : 404,
			headers: new Headers(found ? { 'content-type': 'application/pdf' } : {}),
			location: null,
			bytes: large
				? LARGE_PDF
				: filler
					? new Uint8Array([1])
					: found
						? PDF_BYTES
						: new Uint8Array(0),
			truncated: false,
			bodySkipped: false,
		};
	};
	return { hop, sleep: async () => {}, setTimer: () => {} };
}

/** The refusal of a PDF past the batch's budget: this tool's own sentence, whole (RDA-1177). */
const PDF_BUDGET_REFUSAL = {
	code: 'tool.unsupported_target',
	message: REASON_KEYS.pdf_budget_spent as string,
	details: { reason_key: 'pdf_budget_spent' },
};

interface CommitData {
	results: PublicationResult[];
	bulk_process_id: number | null;
	stopped: boolean;
}

async function commit(
	publications: Record<string, unknown>[],
	extra: Partial<ToolActionContext> = {},
): Promise<CommitData> {
	const action = tool.apiActions?.commit_publications as {
		handler: (context: ToolActionContext) => Promise<unknown>;
	};
	const response = (await withBibliographySeamForTests(
		{ targets: TARGETS, harvest: scriptedJournal() },
		async () => action.handler(await contextFor({ publications }, extra)),
	)) as { ok: boolean; data: CommitData };
	expect(response.ok, JSON.stringify(response)).toBe(true);
	if (response.data.bulk_process_id !== null) bulkProcessIds.push(response.data.bulk_process_id);
	return response.data;
}

async function tmBulkIds(sectionTipo: string, sectionId: number): Promise<(number | null)[]> {
	const rows = (await sql.unsafe(
		`SELECT bulk_process_id FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as { bulk_process_id: number | null }[];
	return rows.map((row) => (row.bulk_process_id === null ? null : Number(row.bulk_process_id)));
}

/** How many dd800 run records exist (a batch that writes nothing must add none). */
async function bulkRunCount(): Promise<number> {
	const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM "${bulkTable}" WHERE section_tipo = 'dd800'`,
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

async function exists(sectionTipo: string, sectionId: number): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT 1 FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as unknown[];
	return rows.length > 0;
}

describe('tool_bibliography_acquisition — the refusals it words itself', () => {
	test('each English label IS the declared sentence, with the limits the code applies', () => {
		const register = JSON.parse(
			readFileSync('tools/tool_bibliography_acquisition/register.json', 'utf8'),
		);
		const labels = register.labels.filter(
			(label: { lang: string; name: string }) =>
				label.lang === 'lg-eng' && label.name.startsWith('reason_'),
		);
		expect(
			Object.fromEntries(
				labels.map((label: { name: string; value: string }) => [
					label.name.slice('reason_'.length),
					label.value,
				]),
			),
		).toEqual({ ...REASON_KEYS });
		expect(tool.reasonKeys).toBe(REASON_KEYS);
	});
});

describe('tool_bibliography_acquisition — preview_html of one page of a longer list (RDA-1095)', () => {
	const preview = async (listTail: string): Promise<Record<string, unknown>> => {
		const html = `<?xml version="1.0"?><OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/"><ListRecords><record><header><identifier>oai:zz:1</identifier></header><metadata><oai_dc:dc xmlns:oai_dc="a" xmlns:dc="b"><dc:title>Zz one</dc:title></oai_dc:dc></metadata></record>${listTail}</ListRecords></OAI-PMH>`;
		const action = tool.apiActions?.preview_html as {
			handler: (context: ToolActionContext) => Promise<{ data: Record<string, unknown> }>;
		};
		const response = await action.handler(
			await contextFor({ url: 'https://journal.zz.example/index.php/zz/issue/current', html }),
		);
		expect(response.data.publications).toHaveLength(1);
		return response.data;
	};

	test('a resumptionToken with text is answered; an empty one closes the list', async () => {
		expect(
			(await preview('<resumptionToken cursor="0"> tok/1&amp;x= </resumptionToken>'))
				.next_page_token,
		).toBe('tok/1&x=');
		for (const last of [
			'',
			'<resumptionToken/>',
			'<resumptionToken cursor="100"></resumptionToken>',
		])
			expect(await preview(last)).not.toHaveProperty('next_page_token');
	});
});

describe.if(DB_READY)('tool_bibliography_acquisition — the commit is ONE revertable run', () => {
	beforeAll(async () => {
		await dropSituation(SITUATION);
		await ensureSituation(SITUATION);
	}, 60000);

	afterAll(async () => {
		await sweepBulkRuns(bulkProcessIds);
		expect(await countRecordActivityRows('dd800', bulkProcessIds)).toBe(0);
		for (const [sectionTipo, ids] of Object.entries(made)) {
			await sweepActivityRows(sectionTipo);
			await sweepRecordActivityRows(sectionTipo, ids);
			expect(await countActivityRows(sectionTipo)).toBe(0);
			expect(await countRecordActivityRows(sectionTipo, ids)).toBe(0);
		}
		// the document's files (suite media root; every quality, deleted copies too)
		const mediaRoot = config.media.rootPath;
		expect(mediaRoot, 'the suite media root is armed').not.toBeNull();
		for (const path of new Bun.Glob(`**/${T.document}_${T.publication}_*`).scanSync({
			cwd: mediaRoot as string,
			absolute: true,
		})) {
			rmSync(path, { force: true });
		}
		expect(await dropSituation(SITUATION)).toBe(0);
		expect(await residueOf(SITUATION)).toBe(0);
	});

	test('every TM row of every record it wrote carries the ONE run id; the revert removes them', async () => {
		const { results, bulk_process_id: run } = await commit([
			{
				publicationIdentifier: 'oai:zz.example:article/1',
				title: 'Zz run publication',
				pages: '1-10',
				abstract: 'An abstract',
				publisher: 'Zz Press',
				seriesNumber: '7',
				issueNumber: '3',
				seriesName: 'Zz Run Series',
				authors: ['Doe, Jane'],
				publicationDate: '2020',
				types: ['info:eu-repo/semantics/article'],
				issn: '1234-5678',
			},
		]);
		const [result] = results;
		expect(result?.error).toBeNull();
		expect(result?.skipped).toBe(false);
		expect(result?.series_error).toBeNull();
		expect(result?.author_errors).toEqual([]);
		expect(result?.series_created).toBe(true);
		// FLOOR: the commit wrote the fields and both link terms
		expect(result?.fields_written).toEqual(
			expect.arrayContaining([
				T.code,
				T.title,
				T.typologyRelation,
				T.standardNumberTypeRelation,
				T.seriesRelation,
				T.authorship,
			]),
		);
		const [links] = (await sql.unsafe(
			'SELECT relation AS bag FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
			[T.publication, result?.section_id],
		)) as { bag: Record<string, { type: string }[]> }[];
		for (const tipo of [T.authorship, T.seriesRelation, T.typologyRelation]) {
			expect([tipo, links?.bag[tipo]?.map((link) => link.type)]).toEqual([tipo, ['dd96']]);
		}
		// RDA-765/766: volume and issue in their own fields; a year stays a year
		const [stored] = (await sql.unsafe(
			'SELECT string, date FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
			[T.publication, result?.section_id],
		)) as Record<'string' | 'date', Record<string, { value?: string; start?: object }[]>>[];
		expect(stored?.string[T.seriesNumber]?.[0]?.value).toBe('7');
		expect(stored?.string[T.issueNumber]?.[0]?.value).toBe('3');
		expect(stored?.date[T.publicationDate]?.[0]?.start).toMatchObject({ year: 2020 });
		expect(stored?.date[T.publicationDate]?.[0]?.start).not.toHaveProperty('month');
		expect(run).toBeGreaterThan(0);
		const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
		const minted = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${bulkTable}" WHERE section_tipo = 'dd800' AND section_id = $1`,
			[run],
		)) as { n: number }[];
		expect(minted[0]?.n).toBe(1);

		const written: [string, number][] = [
			[T.publication, result?.section_id as number],
			[T.seriesSection, result?.series_section_id as number],
			...(result?.author_section_ids ?? []).map((id): [string, number] => [T.peopleSection, id]),
		];
		expect(written.length, 'FLOOR: publication + series + one person').toBe(3);
		for (const [sectionTipo, sectionId] of written) {
			made[sectionTipo] = [...(made[sectionTipo] ?? []), sectionId];
			const ids = await tmBulkIds(sectionTipo, sectionId);
			expect(ids.length, `${sectionTipo}/${sectionId} has TM rows`).toBeGreaterThan(0); // FLOOR
			expect(
				ids.every((id) => id === run),
				`${sectionTipo}/${sectionId}: ${ids}`,
			).toBe(true);
		}

		const response = await toolTimeMachineBulkRevert(await contextFor({ bulk_process_id: run }));
		expect(response.ok, JSON.stringify(response)).toBe(true);
		bulkProcessIds.push(Number((response.data as { bulk_process_id: number }).bulk_process_id));
		for (const [sectionTipo, sectionId] of written) {
			expect(await exists(sectionTipo, sectionId), `${sectionTipo}/${sectionId} reverted`).toBe(
				false,
			);
		}
	}, 120000);

	test.if(HAVE_GS)(
		'the PDF write-back joins the run: its TM row carries it, the revert removes the publication',
		async () => {
			const { results, bulk_process_id: run } = await commit([
				{
					publicationIdentifier: 'oai:zz.example:article/3',
					title: 'Zz document publication',
					pdfUrl: PDF_URL,
				},
			]);
			const [result] = results;
			expect(result?.error).toBeNull();
			expect(result?.document_error, JSON.stringify(result?.document_error)).toBeNull();
			expect(result?.document_imported).toBe(true); // FLOOR: the ingest ran
			expect(run).toBeGreaterThan(0);
			const id = result?.section_id as number;
			made[T.publication] = [...(made[T.publication] ?? []), id];
			const rows = (await sql.unsafe(
				`SELECT bulk_process_id FROM matrix_time_machine
				  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 AND tm_role IS NULL`,
				[T.publication, id, T.document],
			)) as { bulk_process_id: number | null }[];
			expect(
				rows.map((row) => (row.bulk_process_id === null ? null : Number(row.bulk_process_id))),
				'the document key has ONE visible row, in the run',
			).toEqual([run]);

			const response = await toolTimeMachineBulkRevert(await contextFor({ bulk_process_id: run }));
			expect(response.ok, JSON.stringify(response)).toBe(true);
			const reverted = response.data as { bulk_process_id: number; skipped: unknown[] };
			bulkProcessIds.push(Number(reverted.bulk_process_id));
			expect(reverted.skipped).toEqual([]);
			expect(await exists(T.publication, id), 'the born publication is removed').toBe(false);
		},
		120000,
	);

	/** The scratch records of a section, ids ascending, with their stored strings. */
	async function recordsOf(sectionTipo: string): Promise<{ id: number; text: string }[]> {
		return (await sql.unsafe(
			`SELECT section_id::int AS id, coalesce(string::text, '') AS text
			   FROM matrix_test WHERE section_tipo = $1 ORDER BY section_id`,
			[sectionTipo],
		)) as { id: number; text: string }[];
	}
	/** Adopt every record a commit left (publication + persons) into the sweep. */
	async function adopt(): Promise<void> {
		for (const tipo of [T.publication, T.peopleSection]) {
			const ids = (await recordsOf(tipo)).map((row) => row.id);
			made[tipo] = [...new Set([...(made[tipo] ?? []), ...ids])];
		}
	}

	// G2-R1-import-2: a Stop inside the author loop used to commit the record with the authors
	// resolved so far, and the next import skipped it as already imported.
	test('Stop while the authors resolve: the publication is NOT written, and the next import writes it whole', async () => {
		const authors = ['Zza, One', 'Zzb, Two', 'Zzc, Three', 'Zzd, Four'];
		const publication = {
			publicationIdentifier: 'oai:zz.example:article/stop',
			title: 'Zz stopped publication',
			authors,
		};
		const peopleBefore = (await recordsOf(T.peopleSection)).length;
		const publicationsBefore = (await recordsOf(T.publication)).length;
		// aborted from the SECOND read on: the batch loop's own check passes, the first author
		// resolves... the operator presses Stop while the list is half done
		let reads = 0;
		const signal = {
			get aborted() {
				reads += 1;
				return reads > 3;
			},
		} as AbortSignal;
		const stoppedRun = await commit([publication], { signal });
		await adopt();
		// FLOOR: it stopped INSIDE the loop — some persons exist, not all
		expect((await recordsOf(T.peopleSection)).length - peopleBefore).toBe(2);
		expect((await recordsOf(T.publication)).length).toBe(publicationsBefore);
		expect(stoppedRun.stopped, 'the last publication of the batch, still a stopped run').toBe(true);
		expect(stoppedRun.results).toEqual([]);

		const again = await commit([publication]);
		await adopt();
		expect(again.stopped).toBe(false);
		expect(again.results[0]?.skipped).toBe(false);
		expect(again.results[0]?.author_section_ids.length).toBe(authors.length);
		expect(again.results[0]?.author_errors).toEqual([]);
	}, 60000);

	test('authors past the Person cap: every name stays in the text, the unlinked ones are reported', async () => {
		const total = MAX_AUTHORS_PER_PUBLICATION + 3;
		const authors = Array.from({ length: total }, (_, n) => `Zzname${n}, Cap`);
		const { results } = await commit([
			{ publicationIdentifier: 'oai:zz.example:article/cap', title: 'Zz many', authors },
		]);
		await adopt();
		const [result] = results;
		expect(result?.error).toBeNull();
		// SEC7-144 stands: no more Person lookups than the cap
		expect(result?.author_section_ids.length).toBe(MAX_AUTHORS_PER_PUBLICATION);
		expect(result?.author_errors).toMatchObject([
			{
				code: 'tool.too_many_items',
				details: { count: total, limit: MAX_AUTHORS_PER_PUBLICATION },
			},
		]);
		const stored = (await recordsOf(T.publication)).find((row) => row.id === result?.section_id);
		expect(authors.filter((name) => !stored?.text.includes(name))).toEqual([]);
	}, 60000);

	test('abstracts past the variant cap are reported, never dropped in silence (RDA-389)', async () => {
		const abstractVariants = Array.from({ length: 23 }, (_, n) => ({
			lang: `q${String.fromCharCode(97 + n)}`,
			text: `Zz variant ${n}`,
		}));
		const { results } = await commit([
			{ publicationIdentifier: 'oai:zz.example:article/abs', title: 'Zz abs', abstractVariants },
		]);
		await adopt();
		const skipped = results[0]?.abstract_skipped ?? [];
		expect(skipped.map((skip) => skip.lang)).toEqual(abstractVariants.map(({ lang }) => lang));
		expect(skipped.filter((skip) => skip.reason === 'over_limit')).toHaveLength(3);
	}, 60000);

	test('a batch has no time limit: it runs to its end, says where it is, and Stop still ends it (owner decision 2026-12-23)', async () => {
		const publications = [1, 2, 3].map((n) => ({
			publicationIdentifier: `oai:zz.example:article/slow${n}`,
			title: `Zz slow ${n}`,
		}));
		const progress: number[] = [];
		const stop = new AbortController();
		const stopAtSecond = await commit(publications, {
			signal: stop.signal,
			publishProgress: (data) => {
				if ((data as { counter: number }).counter === 2) stop.abort();
			},
		});
		await adopt();
		expect(stopAtSecond.stopped).toBe(true);
		expect(stopAtSecond.results.length).toBeLessThan(publications.length);
		const realNow = Date.now;
		let reads = 0;
		const start = realNow();
		let data: CommitData;
		try {
			// every read of the clock is six minutes after the one before
			Date.now = () => start + 6 * 60_000 * reads++;
			data = await commit(publications, {
				publishProgress: (data) => {
					progress.push((data as { counter: number }).counter);
				},
			});
		} finally {
			Date.now = realNow;
		}
		await adopt();
		expect([data.stopped, data.results.length]).toEqual([false, publications.length]);
		expect(progress).toEqual([1, 2, 3]);
	}, 60000);

	test('a document added while the PDF downloads is kept, and the line says so (RDA-684)', async () => {
		const own = { [T.document]: [{ id: 1, files_info: [], original_file_name: 'curator.pdf' }] };
		duringPdfDownload = async () => {
			await sql.unsafe(
				`UPDATE matrix_test SET media = $1::text::jsonb WHERE section_tipo = $2 AND section_id =
				 (SELECT max(section_id) FROM matrix_test WHERE section_tipo = $2)`,
				[JSON.stringify(own), T.publication],
			);
		};
		let data: CommitData;
		try {
			data = await commit([
				{
					publicationIdentifier: 'oai:zz.example:article/race',
					title: 'Zz race',
					pdfUrl: PDF_URL,
				},
			]);
		} finally {
			duringPdfDownload = async () => {};
		}
		await adopt();
		const [line] = data.results;
		expect(line?.document_imported).toBe(false);
		expect(line?.document_error?.code).toBe('resource.conflict');
		expect(line?.document_error?.message).toContain('already has a document');
		const [row] = (await sql.unsafe(
			'SELECT media FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
			[T.publication, line?.section_id],
		)) as { media: unknown }[];
		expect(row?.media).toEqual(own);
		const staging = stagingDir(USER_ID, 'bibliography_acquisition');
		expect(readdirSync(staging).filter((name) => name.endsWith('.pdf'))).toEqual([]);
	}, 60000);

	test.if(HAVE_GS)(
		'a PDF past the batch budget says how to get it, and the next import gets it (RDA-237)',
		async () => {
			const late = {
				publicationIdentifier: 'oai:zz.example:article/late',
				title: 'Zz late document',
				pdfUrl: PDF_URL,
			};
			// spend the batch's budget first
			const filler = Array.from({ length: MAX_BATCH_PDFS }, (_, n) => ({
				publicationIdentifier: `oai:zz.example:article/filler${n}`,
				title: `Zz filler ${n}`,
				pdfUrl: `https://journal.zz.example/index.php/zzfiller/article/download/${100 + n}/2`,
			}));
			const first = await commit([...filler, late]);
			await adopt();
			const refused = first.results.at(-1);
			expect(refused?.document_imported).toBe(false);
			expect(refused?.document_error).toMatchObject(PDF_BUDGET_REFUSAL);

			pdfRequests.length = 0;
			const second = await commit([late]);
			expect(second.results[0]?.skipped).toBe(true);
			expect(second.results[0]?.section_id).toBe(refused?.section_id as number);
			expect(second.results[0]?.document_error).toBeNull();
			expect(second.results[0]?.document_imported).toBe(true);
			expect(second.bulk_process_id).toBeGreaterThan(0);
			expect(pdfRequests).toEqual([PDF_URL]);
			expect(await tmBulkIds(T.publication, refused?.section_id as number)).toContain(
				second.bulk_process_id,
			);

			const third = await commit([late]);
			expect(third.results[0]?.document_imported).toBe(false);
			expect(third.results[0]?.document_error).toBeNull();
			expect(third.bulk_process_id).toBeNull();
			expect(pdfRequests, 'a stored document is never asked for again').toEqual([PDF_URL]);
		},
		120000,
	);

	test('a pdfUrl the server must refuse is never asked for (SEC7-145, RDA-1626)', async () => {
		pdfRequests.length = 0;
		const refused = [
			{ pdfUrl: 'https://journal.zz.example/files/a.pdf', says: 'not a valid HTTPS OJS' },
			{ pdfUrl: PDF_URL.replace('https:', 'http:'), says: 'not a valid HTTPS OJS' },
			{
				pdfUrl: PDF_URL,
				landingPageUrl: 'https://other.zz.example/a',
				says: 'origin does not match',
			},
			{ pdfUrl: PDF_URL, landingPageUrl: 'zz no address', says: 'malformed landingPageUrl' },
		];
		// the control: an address of the landing page's own site is asked for
		const own = 'https://journal.zz.example/index.php/zzfiller/article/download/7/2';
		const lines = refused.map(({ says: _says, ...addresses }, n) => ({
			publicationIdentifier: `oai:zz.example:article/refused${n}`,
			title: `Zz refused ${n}`,
			...addresses,
		}));
		const { results } = await commit([
			...lines,
			{
				publicationIdentifier: 'oai:zz.example:article/own',
				title: 'Zz own site',
				pdfUrl: own,
				landingPageUrl: 'https://journal.zz.example/index.php/zzfiller/article/view/7',
			},
		]);
		await adopt();
		expect(results).toHaveLength(refused.length + 1);
		for (const [n, { says }] of refused.entries()) {
			expect(results[n]?.error).toBeNull(); // the publication itself is imported
			expect(results[n]?.document_imported).toBe(false);
			expect(results[n]?.document_error?.message).toContain(`Rejected pdfUrl: ${says}`);
		}
		expect(pdfRequests).toEqual([own]);
	}, 60000);

	test('one import stops at its 200 MB of PDFs, and says how to get the rest (SEC7-145, RDA-1626)', async () => {
		pdfRequests.length = 0;
		const large = (n: number) =>
			`https://journal.zz.example/index.php/zzlarge/article/download/${n}/2`;
		const { results } = await commit(
			[1, 2, 3, 4, 5, 6].map((n) => ({
				publicationIdentifier: `oai:zz.example:article/large${n}`,
				title: `Zz large ${n}`,
				pdfUrl: large(n),
			})),
		);
		await adopt();
		const codes = results.map((line) => line.document_error?.code);
		// FLOOR: the first four came whole (their bytes are no PDF, so their own line says that)
		expect(codes.slice(0, 4)).not.toContain(PDF_BUDGET_REFUSAL.code);
		for (const line of results.slice(4)) {
			expect(line.document_error).toMatchObject(PDF_BUDGET_REFUSAL);
		}
		// the fifth did not fit in what was left; from there nothing more is asked for
		expect(pdfRequests).toEqual([1, 2, 3, 4, 5].map(large));
	}, 60000);

	test('a re-commit of the same publication writes nothing and mints NO run (W5 review #13)', async () => {
		const runsBefore = await bulkRunCount();
		const publication = { publicationIdentifier: 'oai:zz.example:article/2', title: 'Zz twice' };
		const first = await commit([publication]);
		expect(first.results[0]?.skipped).toBe(false); // FLOOR: the first commit wrote
		expect(first.bulk_process_id).toBeGreaterThan(0);
		made[T.publication] = [...(made[T.publication] ?? []), first.results[0]?.section_id as number];
		expect(await bulkRunCount()).toBe(runsBefore + 1);
		const again = await commit([publication]);
		expect(again.results[0]?.skipped).toBe(true);
		expect(again.results[0]?.section_id).toBe(first.results[0]?.section_id as number);
		expect(again.bulk_process_id).toBeNull();
		expect(await bulkRunCount()).toBe(runsBefore + 1);
	}, 120000);

	test('the first-write run: minted once, live while the batch runs, never inside a transaction', async () => {
		const FAKE_RUN = 2_000_000_001; // registered in-process only, never a row
		let mints = 0;
		const mint = async () => {
			mints += 1;
			return FAKE_RUN;
		};
		const seen = await withRunMintedOnFirstWrite(mint, async (run) => {
			expect(run.current()).toBeNull();
			const first = await run.ensure();
			const second = await run.ensure();
			return { first, second, live: isBulkRunLive(FAKE_RUN), current: run.current() };
		});
		expect(seen).toEqual({ first: FAKE_RUN, second: FAKE_RUN, live: true, current: FAKE_RUN });
		expect(mints).toBe(1);
		expect(isBulkRunLive(FAKE_RUN)).toBe(false);
		// a mint inside an item's transaction is refused: its rollback would orphan the id
		mints = 0;
		const refusal = await withRunMintedOnFirstWrite(mint, (run) =>
			withTransaction(() => run.ensure()),
		).then(
			() => 'minted',
			(error: unknown) => (error as { code?: string }).code ?? String(error),
		);
		expect(refusal).toBe('internal.invariant');
		expect(mints).toBe(0);
	});

	test('seam scope: a non-scratch, non-shipped target is refused before the work runs', async () => {
		let ran = false;
		const refusal = await withBibliographySeamForTests(
			{ targets: { ...TARGETS, publication: 'dd128' } },
			async () => {
				ran = true;
			},
		).then(
			() => 'ran',
			(error: unknown) => (error as { code?: string }).code ?? String(error),
		);
		expect(refusal).toBe('internal.invariant');
		expect(ran).toBe(false);
		// control: the shipped targets, and the zz situation, run
		expect(
			await withBibliographySeamForTests(
				{ targets: BIBLIOGRAPHY_ACQUISITION_TARGETS },
				async () => 'ran',
			),
		).toBe('ran');
		expect(await withBibliographySeamForTests({ targets: TARGETS }, async () => 'ran')).toBe('ran');
		// the shipped `dd` tipos are the two match-only locator sections, nothing written
		const ddTipos = Object.entries(BIBLIOGRAPHY_ACQUISITION_TARGETS)
			.filter(([, tipo]) => tipo.startsWith('dd'))
			.map(([field]) => field)
			.sort();
		expect(ddTipos).toEqual(['standardNumberTypeSection', 'typologySection']);
	});
});

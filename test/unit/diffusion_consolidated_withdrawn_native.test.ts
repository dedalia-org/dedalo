/**
 * A RUN THAT PUBLISHES NOTHING WITHDRAWS THE CONSOLIDATED ARTIFACTS
 * (closure review cross-diffusion:r7, S2 "a run whose artifact manifest comes
 * out empty leaves the previous merged document and zip in place, so withdrawn
 * records stay downloadable").
 *
 * The consolidated artifacts (rdf/xml merged document + zip, markdown zip) are
 * the RUN's manifest — removed records absent (types.ts WriterCloseContext).
 * close() rebuilt them only when that manifest yielded a part: a run that
 * unpublished every record (its manifest empty) left the PREVIOUS run's
 * merged document and zip, still holding the withdrawn records, in the public
 * files directory, reported 'completed', and nothing ever retried.
 *
 * Outcome gate per writer: publish 2 records (run 1: merged + zip land) →
 * unpublish both in run 2 → run 2's close leaves NO merged document and NO
 * zip, its summary names none, and nothing temp is left behind. A second
 * empty close over the already-clean directory is idempotent.
 *
 * Every path lives under a marked per-process scratch root
 * (DEDALO_DIFFUSION_FILES_ROOT) — the real media tree is never touched.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { CONSOLIDATED_ARTIFACT_NAMES } from '../../src/core/diffusion_bridge/published_files.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import * as mountedTree from '../../src/core/media/mounted_tree.ts';
import type { FieldPlan, PublicationPlan, SectionPlan } from '../../src/diffusion/plan/types.ts';
import type { ProjectedRow } from '../../src/diffusion/project/lang_ladder.ts';
import { RdfGraph } from '../../src/diffusion/resolve/rdf_graph_ir.ts';
import { FILE_NOT_WITHDRAWN_REASON, localCloseContext } from '../../src/diffusion/writers/files.ts';
import { markdownWriter } from '../../src/diffusion/writers/markdown.ts';
import { rdfWriter, withdrawConsolidated } from '../../src/diffusion/writers/rdf.ts';
import type { DiffusionWriter, WriterSession } from '../../src/diffusion/writers/types.ts';
import { xmlWriter } from '../../src/diffusion/writers/xml.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';
import {
	TEST_DC,
	TEST_RDF_ELEMENT,
	testRdfDocument,
	testRecordIri,
} from '../helpers/rdf_test_documents.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';
import { readZip } from '../helpers/zip_xml_reader.ts';

const ROOT = scratchDir('ts_diffusion_consolidated_withdrawn');
let savedRoot: string | undefined;

beforeAll(() => {
	savedRoot = process.env.DEDALO_DIFFUSION_FILES_ROOT;
	process.env.DEDALO_DIFFUSION_FILES_ROOT = ROOT;
	markMediaRoot(ROOT);
});

afterAll(() => {
	if (savedRoot !== undefined) process.env.DEDALO_DIFFUSION_FILES_ROOT = savedRoot;
	else delete process.env.DEDALO_DIFFUSION_FILES_ROOT;
	rmSync(ROOT, { recursive: true, force: true });
});

function field(columnName: string): FieldPlan {
	return {
		id: `cwt_${columnName}`,
		columnName,
		sourceChain: [],
		transform: [],
		column: { fieldModel: 'field_text' },
		policy: {},
		excludeColumn: false,
	};
}

function plan(format: string, section: SectionPlan, serviceName: string): PublicationPlan {
	return {
		planId: `consolidated_withdrawn_${format}`,
		elementTipo: 'test6112',
		format,
		serviceName,
		target: { kind: 'files', serviceName },
		sections: [section],
		recursion: { maxLevels: 2 },
		langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' },
		warnings: [],
		...(format === 'rdf' ? { rdf: TEST_RDF_ELEMENT } : {}),
	};
}

function row(sectionId: number, column: string, value: string): ProjectedRow {
	return { sectionId, lang: 'lg-eng', columns: { [column]: value } };
}

interface Case {
	readonly writer: DiffusionWriter;
	readonly format: string;
	readonly dir: string;
	readonly section: SectionPlan;
	readonly column: string;
	/** The consolidated artifacts the writer's close lands (relative to the dir) — THE
	 * door's map (published_files.ts, the ONE definition the writers import, RCZ-299):
	 * the census below proves each close lands exactly these names, so a writer that
	 * drifted from the map (or a map entry that names nothing) reds here. */
	readonly consolidated: readonly string[];
}

const CASES: readonly Case[] = [
	{
		writer: rdfWriter,
		format: 'rdf',
		dir: 'rdf/svc_cw_rdf',
		section: {
			sectionTipo: 'test6100',
			tableName: 'nmo:NumismaticObject',
			tableTipo: 'test6100_table',
			fields: [field('dc:title')],
		},
		column: 'dc:title',
		consolidated: CONSOLIDATED_ARTIFACT_NAMES.rdf as readonly string[],
	},
	{
		writer: xmlWriter,
		format: 'xml',
		dir: 'xml/svc_cw_xml',
		section: {
			sectionTipo: 'test6100',
			tableName: 'objects',
			tableTipo: 'test6100_table',
			fields: [field('title')],
		},
		column: 'title',
		consolidated: CONSOLIDATED_ARTIFACT_NAMES.xml as readonly string[],
	},
	{
		writer: markdownWriter,
		format: 'markdown',
		dir: 'markdown/svc_cw_md',
		section: {
			sectionTipo: 'test6100',
			tableName: 'objects',
			tableTipo: 'test6100_table',
			fields: [field('title')],
		},
		column: 'title',
		consolidated: CONSOLIDATED_ARTIFACT_NAMES.markdown as readonly string[],
	},
];

async function openRun(c: Case, over: Partial<PublicationPlan> = {}): Promise<WriterSession> {
	const session = await c.writer.open({
		...plan(c.format, c.section, c.dir.split('/')[1] as string),
		...over,
	});
	await session.ensureSchema();
	return session;
}

/** A fenced close over the session's own events (the run ledger's replay rule, in memory). */
async function closeRun(session: WriterSession, events: Parameters<typeof localCloseContext>[0]) {
	return session.close({ ...localCloseContext(events), fenced: true });
}

describe('a run that publishes nothing withdraws the consolidated artifacts', () => {
	for (const c of CASES) {
		test(`${c.format}: publish 2 → unpublish both → merged document and zip are gone`, async () => {
			const dir = `${ROOT}/${c.dir}`;
			// RUN 1: two records published, the consolidated artifacts land holding both.
			const first = await openRun(c);
			if (c.format === 'rdf') {
				// the rdf writer publishes record GRAPHS (T1-4), never rows
				await first.writeGraphs?.(c.section, [
					testRdfDocument(1, [['withdrawn-one', 'en']]),
					testRdfDocument(2, [['withdrawn-two', 'en']]),
				]);
			} else {
				await first.writeRows(c.section, [
					row(1, c.column, 'withdrawn-one'),
					row(2, c.column, 'withdrawn-two'),
				]);
			}
			const firstSummary = await closeRun(first, first.takeArtifacts?.() ?? []);
			for (const name of c.consolidated) {
				expect(existsSync(`${dir}/${name}`), `run 1 did not land ${name}`).toBe(true);
			}
			const zipName = c.consolidated[c.consolidated.length - 1] as string;
			expect(readFileSync(`${dir}/${zipName}`).includes('test6100')).toBe(true);
			expect(firstSummary.errors).toEqual([]);
			// The directory census below reads THIS directory (its floor): 2 record
			// files + the consolidated artifacts, no temp.
			expect(readdirSync(dir).filter((name) => !name.includes('.tmp-'))).toHaveLength(
				2 + c.consolidated.length,
			);

			// RUN 2: both records unpublished — the run's manifest is empty.
			const second = await openRun(c);
			const removed = await second.removeRecords(c.section, [1, 2]);
			expect(removed.deleted).toBe(2);
			const summary = await closeRun(second, second.takeArtifacts?.() ?? []);

			for (const name of c.consolidated) {
				expect(
					existsSync(`${dir}/${name}`),
					`${name} survived a run that withdrew every record: withdrawn records stay downloadable`,
				).toBe(false);
			}
			expect(summary.tables.some((t) => t.table_name.startsWith('consolidated'))).toBe(false);
			expect(summary.errors).toEqual([]);
			expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);

			// Idempotent: another empty close over the clean directory changes nothing.
			const third = await openRun(c);
			const again = await closeRun(third, []);
			expect(again.errors).toEqual([]);
			for (const name of c.consolidated) expect(existsSync(`${dir}/${name}`)).toBe(false);
		});
	}
});

/** The section_ids whose own record file is an entry of the archive, sorted. */
function archivedRecords(zipPath: string): number[] {
	return readZip(readFileSync(zipPath))
		.entries.map((entry) => /[-_](\d+)\.\w+$/.exec(entry.name)?.[1])
		.filter((id) => id !== undefined)
		.map(Number)
		.sort((a, b) => a - b);
}

/**
 * Owner C49 (WC-2026-11-13-external-outage-keeps-previous-row, addendum 2026-11-14):
 * a record held back on an external outage writes no file, so it never entered the
 * run manifest the close consolidates from — it vanished from the merged document
 * and the zip, and a run that held EVERY record withdrew both (the "never unpublish
 * by outage" ruling broken at the artifacts consumers download). The runner now
 * carries the held records through `keepPublished`: the previous file joins the
 * manifest, a record that never had one does not.
 */
describe('a run that HOLDS records on an outage keeps their previous files in the consolidated artifacts (C49)', () => {
	for (const c of CASES) {
		test(`${c.format}: publish 2 → hold both (+ one never published) → merged document and zip still hold both; hold only the never-published one → withdrawn`, async () => {
			const dir = `${ROOT}/${c.dir}`;
			rmSync(dir, { recursive: true, force: true });
			const first = await openRun(c);
			if (c.format === 'rdf') {
				await first.writeGraphs?.(c.section, [
					testRdfDocument(1, [['held-one', 'en']]),
					testRdfDocument(2, [['held-two', 'en']]),
				]);
			} else {
				await first.writeRows(c.section, [
					row(1, c.column, 'held-one'),
					row(2, c.column, 'held-two'),
				]);
			}
			expect((await closeRun(first, first.takeArtifacts())).errors).toEqual([]);
			const zipName = c.consolidated[c.consolidated.length - 1] as string;
			const before = readFileSync(`${dir}/${zipName}`);

			// RUN 2: every record held back (outage) — nothing written, nothing removed.
			const second = await openRun(c);
			expect(second.keepPublished).toBeDefined();
			// 3 was never published: nothing to keep (RED before: no keepPublished at all)
			expect(await second.keepPublished?.(c.section, [1, 2, 3])).toEqual([1, 2]);
			const events = second.takeArtifacts();
			expect(events.map((e) => [e.op, e.sectionId])).toEqual([
				['wrote', 1],
				['wrote', 2],
			]);
			const summary = await closeRun(second, events);
			expect(summary.errors).toEqual([]);
			for (const name of c.consolidated) {
				expect(
					existsSync(`${dir}/${name}`),
					`${name} withdrawn by a run that held every record`,
				).toBe(true);
			}
			// RDA-1669: BOTH records, by name — the section tipo alone is in every entry's name
			expect(archivedRecords(`${dir}/${zipName}`)).toEqual([1, 2]);
			if (c.consolidated.length > 1) {
				const merged = readFileSync(`${dir}/${c.consolidated[0]}`, 'utf8');
				expect(merged).toContain('held-one');
				expect(merged).toContain('held-two');
			}
			// the per-record files are untouched (kept, never rewritten)
			expect(readdirSync(dir).filter((name) => !name.includes('.tmp-'))).toHaveLength(
				2 + c.consolidated.length,
			);
			expect(before.length).toBeGreaterThan(0);

			// RUN 3: both unpublished, the never-published one held: nothing left → withdrawn.
			const third = await openRun(c);
			await third.removeRecords(c.section, [1, 2]);
			expect(await third.keepPublished?.(c.section, [3])).toEqual([]);
			expect((await closeRun(third, third.takeArtifacts())).errors).toEqual([]);
			for (const name of c.consolidated) expect(existsSync(`${dir}/${name}`)).toBe(false);
		});
	}
});

/**
 * Review round 2 #3: after a write that THREW, the runner asks the writer what the
 * target HOLDS (WriterSession.holds) and ledgers only that. A per-record file writer
 * answers from the files themselves — no artifact event, nothing written.
 */
describe('a file writer says which records the target holds (WriterSession.holds)', () => {
	for (const c of CASES) {
		test(`${c.format}: published 1,2 → holds [1,2] of [1,2,3]; 1 removed → holds [2]`, async () => {
			const dir = `${ROOT}/${c.dir}`;
			rmSync(dir, { recursive: true, force: true });
			const session = await openRun(c);
			if (c.format === 'rdf') {
				await session.writeGraphs?.(c.section, [
					testRdfDocument(1, [['one', 'en']]),
					testRdfDocument(2, [['two', 'en']]),
				]);
			} else {
				await session.writeRows(c.section, [row(1, c.column, 'one'), row(2, c.column, 'two')]);
			}
			session.takeArtifacts();
			expect(await session.holds?.(c.section, [1, 2, 3])).toEqual([1, 2]);
			await session.removeRecords(c.section, [1]);
			expect(await session.holds?.(c.section, [1, 2, 3])).toEqual([2]);
			// A probe: it notes nothing.
			session.takeArtifacts();
			await session.holds?.(c.section, [2]);
			expect(session.takeArtifacts()).toEqual([]);
			await session.abort();
		});
	}
});

/** Run 1 of the legs below: records 1 and 2 published and consolidated (the map's names land). */
async function publishTwoAndClose(c: Case, dir: string): Promise<void> {
	rmSync(dir, { recursive: true, force: true });
	const first = await openRun(c);
	if (c.format === 'rdf') {
		await first.writeGraphs?.(c.section, [
			testRdfDocument(1, [['run-one', 'en']]),
			testRdfDocument(2, [['run-two', 'en']]),
		]);
	} else {
		await first.writeRows(c.section, [row(1, c.column, 'run-one'), row(2, c.column, 'run-two')]);
	}
	expect((await closeRun(first, first.takeArtifacts())).errors).toEqual([]);
	for (const name of c.consolidated) expect(existsSync(`${dir}/${name}`)).toBe(true);
}

/**
 * Sibling of RCZ-175: the media volume goes after the run's last batch. On the bare mount
 * point every file of the manifest reads as missing, which is also what "nothing to
 * consolidate" looks like, and the previous archive reads as already withdrawn.
 */
describe('a run that loses the media volume before its close never ends as "nothing to consolidate"', () => {
	for (const c of CASES) {
		test(`${c.format}: the close refuses without naming a published file as missing, and lands once it is back`, async () => {
			const dir = `${ROOT}/${c.dir}`;
			await publishTwoAndClose(c, dir);
			const session = await openRun(c);
			const events = [1, 2].map((sectionId) => ({
				op: 'wrote' as const,
				sectionTipo: c.section.sectionTipo,
				sectionId,
			}));
			renameSync(dir, `${dir}.volume`); // unmounted: the bare directory is what is left
			mkdirSync(dir);
			const gone = spyOn(mountedTree, 'assertMediaMounted').mockImplementation(() => {
				throw new DedaloError('media.not_configured');
			});
			try {
				await expect(closeRun(session, events)).rejects.toMatchObject({
					code: 'media.not_configured',
				});
				// a file of an absent volume is not a missing file: the job must not say so
				expect(session.runSummary().errors).toEqual([]);
			} finally {
				gone.mockRestore();
				rmSync(dir, { recursive: true, force: true });
				renameSync(`${dir}.volume`, dir);
			}
			// the same close lands once the volume is back (the previous set is cleared to prove it)
			for (const name of c.consolidated) rmSync(`${dir}/${name}`);
			const resumed = await openRun(c);
			expect((await closeRun(resumed, events)).errors).toEqual([]);
			for (const name of c.consolidated) expect(existsSync(`${dir}/${name}`)).toBe(true);
		});
	}
});

test('a volume that goes DURING the close: withdrawConsolidated refuses before it unlinks', () => {
	const dir = `${ROOT}/withdraw_unmounted`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(`${dir}/old.zip`, 'x');
	const gone = spyOn(mountedTree, 'assertMediaMounted').mockImplementation(() => {
		throw new DedaloError('media.not_configured');
	});
	try {
		expect(() => withdrawConsolidated(dir, ['old.zip'])).toThrow(DedaloError);
	} finally {
		gone.mockRestore();
	}
	expect(existsSync(`${dir}/old.zip`)).toBe(true);
	withdrawConsolidated(dir, ['old.zip']); // control: mounted, it is withdrawn
	expect(existsSync(`${dir}/old.zip`)).toBe(false);
});

/** The record files of the directory (everything but the consolidated set and temps). */
const recordFilesIn = (c: Case, dir: string): string[] =>
	readdirSync(dir)
		.filter((name) => !name.includes('.tmp-') && !c.consolidated.includes(name))
		.sort();

/**
 * RCZ-046 (RCY-090 class): the RUN's own withdrawal goes through THE file-record
 * withdrawal rule (published_files.ts withdrawRecordFiles) — the consolidated set
 * first. A run that removes a record and then never reaches its close (cancelled:
 * abort() consolidates nothing; a later batch failed) used to leave the previous
 * merged document + zip holding the record at a fixed public URL while the ledger
 * said 'unpublished'.
 */
describe("a run's own removal withdraws the consolidated artifacts — no close needed (RCZ-046)", () => {
	for (const c of CASES) {
		test(`${c.format}: publish 1,2 → a run removes 1 and is ABORTED → no merged document, no zip; 2 stays`, async () => {
			const dir = `${ROOT}/${c.dir}`;
			await publishTwoAndClose(c, dir);
			const records = recordFilesIn(c, dir);
			expect(records, 'FLOOR: two record files').toHaveLength(2);

			const run = await openRun(c);
			const removed = await run.removeRecords(c.section, [1]);
			expect(removed).toEqual({ written: 0, deleted: 1 });
			await run.abort(); // a cancel: nothing consolidated
			for (const name of c.consolidated) {
				expect(
					existsSync(`${dir}/${name}`),
					`${name} still holds the removed record after a run that never closed`,
				).toBe(false);
			}
			expect(recordFilesIn(c, dir)).toHaveLength(1);
		});

		test(`${c.format}: removing a record that has NO file withdraws nothing shared`, async () => {
			const dir = `${ROOT}/${c.dir}`;
			await publishTwoAndClose(c, dir);
			const run = await openRun(c);
			expect(await run.removeRecords(c.section, [99])).toEqual({ written: 0, deleted: 0 });
			await run.abort();
			for (const name of c.consolidated) expect(existsSync(`${dir}/${name}`)).toBe(true);
		});
	}
});

/**
 * RCZ-194 (RCY-244 class for file targets): a removal that cannot unlink answers
 * `unconfirmed` PER RECORD (the runner ledgers it pending, and the records it did
 * remove 'unpublished') — it used to THROW out of removeRecords, losing both.
 */
describe('a file removal that cannot unlink answers unconfirmed, per record (RCZ-194)', () => {
	for (const c of CASES) {
		test(`${c.format}: record 2's file cannot be unlinked → 1 removed, 2 unconfirmed, no throw`, async () => {
			const dir = `${ROOT}/${c.dir}`;
			await publishTwoAndClose(c, dir);
			// Learn record 2's file name by removing it once, then put a DIRECTORY at
			// that path: existsSync sees it, unlink refuses it (EPERM / EISDIR).
			const before = recordFilesIn(c, dir);
			const probe = await openRun(c);
			await probe.removeRecords(c.section, [2]);
			await probe.abort();
			const name2 = before.find((name) => !recordFilesIn(c, dir).includes(name)) as string;
			expect(name2, 'FLOOR: record 2 had a file').toBeDefined();
			mkdirSync(`${dir}/${name2}`);

			const run = await openRun(c);
			const removed = await run.removeRecords(c.section, [1, 2]);
			expect(removed).toEqual({
				written: 0,
				deleted: 1,
				unconfirmed: { sectionIds: [2], reason: FILE_NOT_WITHDRAWN_REASON },
			});
			// both still leave the manifest: neither is ever merged again
			expect(run.takeArtifacts().map((event) => [event.op, event.sectionId])).toEqual([
				['removed', 1],
				['removed', 2],
			]);
			await run.abort();
			rmSync(`${dir}/${name2}`, { recursive: true, force: true });
		});
	}
});

/**
 * RDA-433: a kept file predates the run, so it may declare a prefix under the URI the ontology has
 * since corrected. The merge refused the whole close — every run failed for as long as ONE record was
 * held back, and the message's remedy (republish) could not help.
 */
describe('an xmlns correction while a record is held back (RDA-433)', () => {
	const c = CASES[0] as Case;
	const corrected = {
		rdf: {
			...TEST_RDF_ELEMENT,
			namespaces: TEST_RDF_ELEMENT.namespaces.map(([prefix, uri]) =>
				prefix === 'nmo'
					? ([prefix, 'http://example.test/corrected#'] as const)
					: ([prefix, uri] as const),
			),
		},
	} as unknown as Partial<PublicationPlan>;
	const mergedText = () => readFileSync(`${ROOT}/${c.dir}/${c.consolidated[0]}`, 'utf8');
	/** testRdfDocument under the corrected namespace. */
	const documentOf = (sectionId: number, title: string) => {
		const document = testRdfDocument(sectionId, [[title, 'en']]);
		const graph = new RdfGraph();
		graph.resource(testRecordIri(sectionId), 'http://example.test/corrected#NumismaticObject');
		graph.add(testRecordIri(sectionId), `${TEST_DC}title`, {
			kind: 'literal',
			value: title,
			lang: 'en',
			datatype: null,
		});
		return { ...document, graph };
	};

	test('the merge is rebuilt from the current files, the older one is named', async () => {
		rmSync(`${ROOT}/${c.dir}`, { recursive: true, force: true });
		const first = await openRun(c);
		await first.writeGraphs?.(c.section, [
			testRdfDocument(1, [['old-one', 'en']]),
			testRdfDocument(2, [['old-two', 'en']]),
		]);
		await closeRun(first, first.takeArtifacts());

		const second = await openRun(c, corrected);
		await second.keepPublished?.(c.section, [1]);
		await second.writeGraphs?.(c.section, [documentOf(2, 'new-two')]);
		const summary = await closeRun(second, second.takeArtifacts());
		expect(mergedText()).toContain('new-two');
		expect(mergedText()).not.toContain('old-one');
		expect(mergedText()).toContain('http://example.test/corrected#');
		expect(summary.errors).toHaveLength(1);
		expect(summary.errors[0]).toContain("prefix 'nmo'");
		// SEC7-075: the file's NAME, never where the server keeps it
		expect(summary.errors[0]).toMatch(/^rdf close: [^/]*-1\.rdf was written before /);
		expect(summary.errors[0]).not.toContain(ROOT);
		// its own file stands, in the directory and in the archive
		const own = (await second.holds?.(c.section, [1])) ?? [];
		expect(own).toEqual([1]);
		expect(archivedRecords(`${ROOT}/${c.dir}/${c.consolidated.at(-1)}`)).toEqual([1, 2]);
	});

	test('a run that held EVERY record keeps its merged document: the older files merge among themselves', async () => {
		rmSync(`${ROOT}/${c.dir}`, { recursive: true, force: true });
		const first = await openRun(c);
		await first.writeGraphs?.(c.section, [
			testRdfDocument(1, [['old-one', 'en']]),
			testRdfDocument(2, [['old-two', 'en']]),
		]);
		await closeRun(first, first.takeArtifacts());
		const second = await openRun(c, corrected);
		await second.keepPublished?.(c.section, [1, 2]);
		const summary = await closeRun(second, second.takeArtifacts());
		expect(summary.errors).toEqual([]);
		expect(mergedText()).toContain('old-one');
		expect(mergedText()).toContain('old-two');
		expect(archivedRecords(`${ROOT}/${c.dir}/${c.consolidated.at(-1)}`)).toEqual([1, 2]);
	});
});

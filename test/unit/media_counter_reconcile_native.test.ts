/**
 * THE MEDIA TREE REMEMBERS AN ID THE DATABASE DOES NOT (P0-14 / LIFE-01).
 *
 * A `pg_restore` to backup instant T0 rolls `matrix_counter` back WITH the data,
 * while the media filesystem keeps every file written up to the disaster at T1.
 * The counter half of P0-14 widened the allocator's floor to the live rows plus
 * the time-machine witness — and neither sees this, because a restore rolls BOTH
 * back together. Only the disk remembers.
 *
 * Media identity is exactly `{component_tipo}_{section_tipo}_{section_id}`, so
 * the re-minted ids key straight into the dead records' files: `component_av`
 * re-derives `files_info` from disk and plays the dead object's derivatives, and
 * `tool_update_cache` / `media_repair_files_info --apply` then PERSIST the wrong
 * attachment. No collision fires — the rows are gone — so the allocator's
 * self-heal cannot see it either.
 *
 * These gates build that exact disagreement in a scratch media root: files whose
 * names carry ids the database has no row and no history for.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { widget as countersStatusWidget } from '../../src/core/area_maintenance/widgets/counters_status.ts';
import {
	ALTERNATE_BUILDER_BY_MODEL,
	type MediaModel,
	mediaTypeOf,
} from '../../src/core/concepts/media.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { provisionMediaTreeAtBoot } from '../../src/core/install/media_tree.ts';
import * as counterReconcileModule from '../../src/core/media/counter_reconcile.ts';
import {
	COUNTERS_MEDIA_RECONCILE,
	MEDIA_WITNESS_MAX_JUMP,
	reconcileCountersWithMedia,
	scanMediaSectionIds,
} from '../../src/core/media/counter_reconcile.ts';
import { moveToDeleted } from '../../src/core/media/file_ops.ts';
import { webImageRelDir } from '../../src/core/media/ingest/upload.ts';
import * as pathModule from '../../src/core/media/path.ts';
import {
	buildMediaIdentifier,
	buildMediaLocation,
	MEDIA_LANG_GRAMMAR,
	subtitlesRelativePath,
} from '../../src/core/media/path.ts';
import * as resolverModule from '../../src/core/ontology/resolver.ts';
import { runPostRestore } from '../../src/core/reconcile/post_restore.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { MEDIA_INDEX_RECONCILE } from '../../src/diffusion/api/reconcile.ts';
import { mustGet } from '../helpers/assert.ts';
import { resetMediaRoot, scratchMediaRoot } from '../helpers/media_scratch_root.ts';
import { cleanScratchTipo } from '../helpers/test_data.ts';

const TLD = 'zzmed';
const TIPO = `${TLD}1`;
const COMPONENT = `${TLD}2`;
const TABLE = 'matrix_test';
/** dd_ontology node of model 'matrix_table' whose term is `matrix_test`. */
const MATRIX_TEST_RELATION = 'test24';

let ROOT = '';

/** A media file named exactly as the engine would name it. */
function putMediaFile(sectionId: number, quality = 'original', extension = 'jpg'): string {
	const dir = join(ROOT, 'image', quality);
	mkdirSync(dir, { recursive: true });
	const name = `${COMPONENT}_${TIPO}_${sectionId}.${extension}`;
	writeFileSync(join(dir, name), 'not really an image');
	// The witness is reported by its media-root-RELATIVE path (RCX-097).
	return `image/${quality}/${name}`;
}

async function counterValue(): Promise<number | null> {
	const rows = (await sql`SELECT value FROM matrix_counter WHERE tipo = ${TIPO}`) as {
		value: number;
	}[];
	return rows[0] === undefined ? null : Number(rows[0].value);
}

describe('post-restore counter reconcile against the media tree', () => {
	beforeAll(async () => {
		await deleteTldNodes(TLD);
		await upsertDdOntologyNode({
			tipo: TIPO,
			model: 'section',
			tld: TLD,
			term: { 'lg-eng': 'Media reconcile scratch section' },
			properties: {},
			relations: [{ tipo: MATRIX_TEST_RELATION }],
		});
	});

	beforeEach(async () => {
		await cleanScratchTipo(TIPO, TABLE);
		ROOT = resetMediaRoot(ROOT === '' ? scratchMediaRoot('dedalo_counter_reconcile_') : ROOT);
	});

	afterAll(async () => {
		await cleanScratchTipo(TIPO, TABLE);
		await deleteTldNodes(TLD);
		if (ROOT !== '') rmSync(ROOT, { recursive: true, force: true });
	});

	test('the scan recovers the identity a file name carries', async () => {
		putMediaFile(7);
		putMediaFile(41);
		putMediaFile(12);
		// A file that is not a media identifier at all must not become evidence.
		mkdirSync(join(ROOT, 'image', 'original'), { recursive: true });
		writeFileSync(join(ROOT, 'image', 'original', 'notes.txt'), 'x');

		const { witnesses, filesScanned } = await scanMediaSectionIds(ROOT);
		expect(filesScanned).toBeGreaterThanOrEqual(4);
		expect(witnesses.get(TIPO)?.maxSectionId).toBe(41);
	});

	test('THE RESTORE CASE: the disk names an id the database has never heard of', async () => {
		// The restored database: three records, counter at 3.
		for (let i = 0; i < 3; i++) {
			await insertMatrixRecordWithCounter(TABLE, TIPO, {
				string: { [COMPONENT]: [{ id: 1, lang: 'lg-nolan', value: 'x' }] },
			});
		}
		expect(await counterValue()).toBe(3);

		// The media tree, which was never rolled back, still holds record 9's file.
		const witness = putMediaFile(9);

		// DRY RUN first — it must report and write nothing.
		const dry = await reconcileCountersWithMedia({ apply: false, mediaRoot: ROOT });
		const proposed = dry.raises.find((raise) => raise.sectionTipo === TIPO);
		expect(proposed?.before).toBe(3);
		expect(proposed?.after).toBe(9);
		expect(proposed?.witness).toBe(witness);
		expect(await counterValue()).toBe(3);

		// APPLY — and the next record is born clear of the orphaned files.
		await reconcileCountersWithMedia({ apply: true, mediaRoot: ROOT });
		expect(await counterValue()).toBe(9);
		const next = await insertMatrixRecordWithCounter(TABLE, TIPO, {
			string: { [COMPONENT]: [{ id: 1, lang: 'lg-nolan', value: 'y' }] },
		});
		expect(next).toBe(10);
	});

	test('it is RAISE-ONLY and idempotent', async () => {
		for (let i = 0; i < 5; i++) {
			await insertMatrixRecordWithCounter(TABLE, TIPO, {
				string: { [COMPONENT]: [{ id: 1, lang: 'lg-nolan', value: 'x' }] },
			});
		}
		// The disk knows LESS than the database — the normal state, and the one an
		// over-eager reconcile would wreck by lowering the counter to it.
		putMediaFile(2);

		const first = await reconcileCountersWithMedia({ apply: true, mediaRoot: ROOT });
		expect(first.raises.find((raise) => raise.sectionTipo === TIPO)).toBeUndefined();
		expect(await counterValue()).toBe(5);

		// Twice changes nothing.
		await reconcileCountersWithMedia({ apply: true, mediaRoot: ROOT });
		expect(await counterValue()).toBe(5);
	});
	/**
	 * RCX-097 — a USER-NAMED file is never evidence, and an implausible witness is
	 * never applied. Before: the walk read every directory (staging, the rich-text
	 * web folder) with a start-anchored grammar whose loose lang tail swallowed the
	 * record key, so one crafted upload pinned a counter at INT4_MAX for good.
	 */
	test('RDA-358: a file the engine retired is evidence, by its owner tag and by nothing else', async () => {
		const live = join(ROOT, 'image', 'original');
		const owner = (sectionId: number) => ({ sectionTipo: TIPO, sectionId });
		// Record 950: created and deleted after the backup. Only deleted/ remembers it.
		putMediaFile(950, 'original', 'tif');
		const retired = moveToDeleted(join(live, `${COMPONENT}_${TIPO}_950.tif`), {
			mediaRoot: ROOT,
			owner: owner(950),
			ofRecordDeletion: true,
		});
		expect(retired).not.toBeNull();
		// A file-level retirement of another record names it as well…
		putMediaFile(940);
		moveToDeleted(join(live, `${COMPONENT}_${TIPO}_940.jpg`), {
			mediaRoot: ROOT,
			owner: owner(940),
		});
		// …an ownerless backup, a name written by hand and a bulk run's folder do not.
		putMediaFile(970);
		moveToDeleted(join(live, `${COMPONENT}_${TIPO}_970.jpg`), { mediaRoot: ROOT, owner: null });
		writeFileSync(join(live, 'deleted', `${COMPONENT}_${TIPO}_980.jpg`), 'x');
		writeFileSync(join(live, 'deleted', `mine_r${TIPO}_985.jpg`), 'x');
		mkdirSync(join(live, 'deleted', '7'));
		writeFileSync(join(live, 'deleted', '7', `${COMPONENT}_${TIPO}_990.jpg`), 'x');

		const { witnesses } = await scanMediaSectionIds(ROOT);
		expect([...(witnesses.get(TIPO)?.ids ?? [])].sort()).toEqual([940, 950]);

		// The restored database: the next record is not born under the dead one's number.
		const outcome = await reconcileCountersWithMedia({ apply: true, mediaRoot: ROOT });
		const raise = outcome.raises.find((entry) => entry.sectionTipo === TIPO);
		expect(raise?.after).toBe(950);
		expect(raise?.witness).toContain('/deleted/');
		const next = await insertMatrixRecordWithCounter(TABLE, TIPO, {
			string: { [COMPONENT]: [{ id: 1, lang: 'lg-nolan', value: 'y' }] },
		});
		expect(next).toBe(951);
	});

	test('RCX-097: staging, the web image folder, an untagged deleted/ name and a key-suffixed name are not evidence', async () => {
		putMediaFile(4);
		const crafted = `${COMPONENT}_${TIPO}_2147483647_lg-x_test26_8.jpg`;
		// Each excluded tree names a HIGHER id than the one managed file, so any
		// excluded tree that is walked raises the maximum and goes red.
		const trees: [string, number][] = [
			[join(ROOT, 'upload', 'service_upload', 'tmp', '1', 'web'), 950],
			[join(ROOT, webImageRelDir()), 960],
			[join(ROOT, 'image', 'original', 'deleted'), 970],
			[join(ROOT, 'image', 'original'), 900],
		];
		for (const [dir, id] of trees) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, crafted), 'x');
			writeFileSync(join(dir, `${COMPONENT}_${TIPO}_${id}.jpg`), 'x');
		}
		const { witnesses } = await scanMediaSectionIds(ROOT);
		// Only image/original's well-formed 900 counts — the crafted name nowhere,
		// and the 900s outside engine-named trees nowhere.
		expect(witnesses.get(TIPO)?.maxSectionId).toBe(900);
		expect(witnesses.get(TIPO)?.sample).toBe(`image/original/${COMPONENT}_${TIPO}_900.jpg`);
	});

	test('RCX-097: a witness far above the floor is SUSPECT — reported, never applied', async () => {
		putMediaFile(2);
		putMediaFile(MEDIA_WITNESS_MAX_JUMP + 50);
		const outcome = await reconcileCountersWithMedia({ apply: true, mediaRoot: ROOT });
		// The far id is refused; the genuine one below it is still raised.
		expect(outcome.raises.find((raise) => raise.sectionTipo === TIPO)?.after).toBe(2);
		expect(outcome.suspect.some((line) => line.startsWith(`${TIPO}:`))).toBe(true);
		expect(await counterValue()).toBe(2);
	});

	/**
	 * RCX-097 review — the parser's grammar is the BUILDER's: every name below is
	 * produced by buildMediaLocation itself (every media model, its default
	 * quality and extension, a lang-suffixed translatable twin, an upper-case
	 * PHP-era extension), never a hand-written literal. Each carries the highest id
	 * in turn and must become the witness — drop the lang group, the case-insensitive
	 * extension, or a type folder from the walk, and a leg goes red.
	 */
	test('RCX-097: every name the builder writes is a witness (each model, lang-suffixed, upper-case ext)', async () => {
		// DERIVED, not listed: a new media model lands in the census by itself.
		const models = (Object.keys(ALTERNATE_BUILDER_BY_MODEL) as MediaModel[]).filter(
			(model) => mediaTypeOf(model) !== null,
		);
		expect(models.length).toBeGreaterThanOrEqual(5);
		// A digit in the lang: accepted by MEDIA_LANG_GRAMMAR, refused by the old
		// letters-only `lg-[a-z]+` — the case that grammar change exists for.
		const digitLang = 'lg-x1';
		expect(new RegExp(`^${MEDIA_LANG_GRAMMAR}$`).test(digitLang)).toBe(true);
		expect(/^lg-[a-z]+$/.test(digitLang)).toBe(false);
		const cases: { model: MediaModel; lang: string | null; ext?: string }[] = [];
		for (const model of models) {
			cases.push({ model, lang: null });
			cases.push({ model, lang: 'lg-spa' });
			cases.push({ model, lang: digitLang });
		}
		cases.push({ model: 'component_image', lang: null, ext: 'TIF' });
		cases.push({ model: 'component_pdf', lang: 'lg-eng', ext: 'PDF' });
		let id = 100;
		for (const { model, lang, ext } of cases) {
			id += 10;
			const spec = mustGet(mediaTypeOf(model), `spec ${model}`);
			const location = buildMediaLocation(
				spec,
				{ componentTipo: COMPONENT, sectionTipo: TIPO, sectionId: id, lang },
				spec.defaultQuality,
				ext ?? spec.defaultExtension,
				{ initialMediaPath: '', maxItemsFolder: 1000, mediaRoot: ROOT },
			);
			mkdirSync(join(location.absolutePath, '..'), { recursive: true });
			writeFileSync(location.absolutePath, 'x');
			const { witnesses } = await scanMediaSectionIds(ROOT);
			const label = `${model} lang=${lang} ext=${ext ?? spec.defaultExtension}`;
			expect(witnesses.get(TIPO)?.maxSectionId, label).toBe(id);
			expect(witnesses.get(TIPO)?.sample, label).toBe(location.relativePath.replace(/^\/+/, ''));
		}
	});

	test('RCX-097 review: the SUBTITLES path holds the same lang grammar — `_` refused, lg-spa resolves', async () => {
		const identity = { componentTipo: COMPONENT, sectionTipo: TIPO, sectionId: 8, lang: null };
		expect(subtitlesRelativePath(identity, 'lg-spa')).toContain(`${COMPONENT}_${TIPO}_8_lg-spa.`);
		let code = '';
		try {
			subtitlesRelativePath(identity, 'lg-x_test26');
		} catch (error) {
			code = String((error as { code?: string }).code);
		}
		expect(code).toBe('media.invalid_identifier');
	});

	test('RCX-097 review: the builder refuses a lang carrying `_` — the field separator the parser cannot read back', () => {
		const identity = { componentTipo: COMPONENT, sectionTipo: TIPO, sectionId: 8 };
		expect(buildMediaIdentifier({ ...identity, lang: 'lg-spa' })).toBe(
			`${COMPONENT}_${TIPO}_8_lg-spa`,
		);
		let code = '';
		try {
			buildMediaIdentifier({ ...identity, lang: 'lg-x_test26' });
		} catch (error) {
			code = String((error as { code?: string }).code);
		}
		expect(code).toBe('media.invalid_identifier');
	});

	test('RCX-097 review: one implausible file never hides the genuine gap — the plausible max is raised, the outlier reported', async () => {
		for (let i = 0; i < 3; i++) {
			await insertMatrixRecordWithCounter(TABLE, TIPO, {
				string: { [COMPONENT]: [{ id: 1, lang: 'lg-nolan', value: 'x' }] },
			});
		}
		const genuine = putMediaFile(3 + 50);
		putMediaFile(3 + 20);
		const junk = putMediaFile(3 + 2 * MEDIA_WITNESS_MAX_JUMP);
		const outcome = await reconcileCountersWithMedia({ apply: true, mediaRoot: ROOT });
		const raise = outcome.raises.find((r) => r.sectionTipo === TIPO);
		expect(raise?.after).toBe(53);
		expect(raise?.witness).toBe(genuine);
		expect(await counterValue()).toBe(53);
		const line = outcome.suspect.find((l) => l.startsWith(`${TIPO}:`)) ?? '';
		expect(line).toContain(junk);
		expect(line).toContain(String(3 + 2 * MEDIA_WITNESS_MAX_JUMP));
	});
});

/**
 * RCX-097 review — a suspect id is work the operator still owes, so every surface
 * that reports this reconcile says so: the registry counts it as drift (an apply
 * run then reports drift > applied), the post-restore report HOLDS the step, and
 * the maintenance widget never answers 'OK … nothing to reconcile'. Planted in the
 * SUITE media root (the surfaces read the configured root), under the image type
 * folder, swept after.
 */
describe('RCX-097 review: suspect ids reach every operator surface', () => {
	const SUSPECT_ID = 2 * MEDIA_WITNESS_MAX_JUMP + 7;
	let dir = '';

	beforeAll(async () => {
		await deleteTldNodes(TLD);
		await upsertDdOntologyNode({
			tipo: TIPO,
			model: 'section',
			tld: TLD,
			term: { 'lg-eng': 'Media reconcile scratch section' },
			properties: {},
			relations: [{ tipo: MATRIX_TEST_RELATION }],
		});
		await cleanScratchTipo(TIPO, TABLE);
		const root = config.media.rootPath;
		if (root === null) throw new Error('suite media root not configured');
		dir = join(root, config.media.image.folder.replace(/^\/+/, ''), 'zz_counter_suspect_scratch');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${COMPONENT}_${TIPO}_${SUSPECT_ID}.jpg`), 'x');
	});

	afterAll(async () => {
		if (dir !== '') rmSync(dir, { recursive: true, force: true });
		await cleanScratchTipo(TIPO, TABLE);
		await deleteTldNodes(TLD);
	});

	test('the registry counts it as drift; an apply run reports drift > applied', async () => {
		const run = await COUNTERS_MEDIA_RECONCILE.run({ apply: false });
		const detail = run.detail as { raises: unknown[]; suspect: string[]; skipped: string[] };
		// (failed raises stay in `raises`; a dry run has none)
		expect(detail.suspect.some((l) => l.startsWith(`${TIPO}:`))).toBe(true);
		expect(run.drift).toBe(detail.raises.length + detail.suspect.length + detail.skipped.length);
		expect(run.drift).toBeGreaterThan(0);
	});

	test('the post-restore report HOLDS the apply step, and no other counter moved', async () => {
		expect(await foreignSuiteDrift()).toEqual([]);
		const before = await counterSnapshot();
		const report = await runPostRestore({
			plan: [{ name: 'counters_media', apply: true, why: 'gate' }],
		});
		expect(report.failed).toEqual([]);
		expect(report.held).toContain('counters_media');
		expect(await counterValue()).toBeNull();
		expect(foreignCounterChanges(before, await counterSnapshot())).toEqual([]);
	});

	test("the widget names it and never answers 'OK'", async () => {
		const action = mustGet(
			countersStatusWidget.apiActions?.reconcile_media_counters,
			'reconcile_media_counters',
		);
		const response = await action({ apply: false }, await resolvePrincipal(-1));
		expect(String(response.msg)).not.toMatch(/^OK\./);
		expect(String(response.msg)).toContain(String(SUSPECT_ID));
		const extend = response.extend as { suspect?: string[] };
		expect(extend.suspect?.some((l) => l.startsWith(`${TIPO}:`))).toBe(true);
	});
});

/** Every allocator counter row, `${table}:${tipo}` → value (a residue snapshot). */
async function counterSnapshot(): Promise<Map<string, number>> {
	const tables =
		(await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'matrix_counter%'`) as {
			tablename: string;
		}[];
	const out = new Map<string, number>();
	for (const { tablename } of tables) {
		const rows = (await sql.unsafe(`SELECT tipo, value FROM "${tablename}"`)) as {
			tipo: string;
			value: number;
		}[];
		for (const row of rows) out.set(`${tablename}:${row.tipo}`, Number(row.value));
	}
	return out;
}

/** The snapshot keys whose value differs (or appeared/vanished), other than the scratch tipo. */
function foreignCounterChanges(before: Map<string, number>, after: Map<string, number>): string[] {
	const keys = new Set([...before.keys(), ...after.keys()]);
	return [...keys].filter((key) => !key.endsWith(`:${TIPO}`) && before.get(key) !== after.get(key));
}

/**
 * THE APPLY PRECONDITION (RCX-097 review 3): the post-restore and widget doors read
 * the SUITE media root, with no scope. Before any APPLY there, the gate proves the
 * suite root's drift is its OWN (every raise, suspect, failed or skipped line names
 * the scratch tipo) — any ambient finding fails the leg BEFORE a counter it did not
 * create could move. Returns the foreign lines (expected []).
 */
async function foreignSuiteDrift(): Promise<string[]> {
	const dry = await reconcileCountersWithMedia({ apply: false });
	const mine = (line: string) => line.startsWith(`${TIPO}:`);
	return [
		...dry.raises.filter((r) => r.sectionTipo !== TIPO).map((r) => `raise ${r.sectionTipo}`),
		...dry.suspect.filter((l) => !mine(l)),
		...dry.failed.filter((l) => !mine(l)),
		...dry.skipped.filter((l) => !mine(l)),
	];
}

/** The reconcile_media_counters widget, as the superuser. */
async function runWidget(
	apply: boolean,
): Promise<{ msg: string; extend: Record<string, unknown> }> {
	const action = mustGet(
		countersStatusWidget.apiActions?.reconcile_media_counters,
		'reconcile_media_counters',
	);
	const response = await action({ apply }, await resolvePrincipal(-1));
	return { msg: String(response.msg), extend: response.extend as Record<string, unknown> };
}

/**
 * RCX-097 review — `applied` counts only an upsert that RESOLVED. A raise whose
 * upsert throws stays OWED: a `skipped` line, drift > applied, the post-restore
 * report HOLDS the step. The failure is injected at the database (a trigger on the
 * suite DB's matrix_counter refusing the scratch tipo, dropped after) — the real
 * upsert, the real error path. The apply runs over the SUITE root, so the gate
 * also proves it moved no counter but its own (snapshot diff).
 */
describe('RCX-097 review: a failed raise is never counted as applied', () => {
	const GENUINE_ID = 5;
	let dir = '';

	beforeAll(async () => {
		await assertTestDatabase('counters_media failed-upsert gate');
		await deleteTldNodes(TLD);
		await upsertDdOntologyNode({
			tipo: TIPO,
			model: 'section',
			tld: TLD,
			term: { 'lg-eng': 'Media reconcile scratch section' },
			properties: {},
			relations: [{ tipo: MATRIX_TEST_RELATION }],
		});
		await cleanScratchTipo(TIPO, TABLE);
		const root = mustGet(config.media.rootPath, 'suite media root');
		dir = join(root, config.media.image.folder.replace(/^\/+/, ''), 'zz_counter_failed_raise');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${COMPONENT}_${TIPO}_${GENUINE_ID}.jpg`), 'x');
		await sql.unsafe(`CREATE OR REPLACE FUNCTION zz_refuse_counter_zzmed() RETURNS trigger AS $fn$
			BEGIN
				IF NEW.tipo = '${TIPO}' THEN RAISE EXCEPTION 'zz injected counter failure'; END IF;
				RETURN NEW;
			END $fn$ LANGUAGE plpgsql`);
		await sql.unsafe(`CREATE TRIGGER zz_refuse_counter_zzmed BEFORE INSERT OR UPDATE ON matrix_counter
			FOR EACH ROW EXECUTE FUNCTION zz_refuse_counter_zzmed()`);
	});

	afterAll(async () => {
		await sql.unsafe('DROP TRIGGER IF EXISTS zz_refuse_counter_zzmed ON matrix_counter');
		await sql.unsafe('DROP FUNCTION IF EXISTS zz_refuse_counter_zzmed()');
		if (dir !== '') rmSync(dir, { recursive: true, force: true });
		await cleanScratchTipo(TIPO, TABLE);
		await deleteTldNodes(TLD);
	});

	test('the outcome over its OWN scratch root: raise owed, applied 0, named in failed', async () => {
		// Scoped: a scratch media root holding only this gate's file.
		const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
		try {
			const own = join(scratch, config.media.image.folder.replace(/^\/+/, ''), 'original');
			mkdirSync(own, { recursive: true });
			writeFileSync(join(own, `${COMPONENT}_${TIPO}_${GENUINE_ID}.jpg`), 'x');
			const before = await counterSnapshot();
			const outcome = await reconcileCountersWithMedia({ apply: true, mediaRoot: scratch });
			expect(outcome.raises.map((r) => [r.sectionTipo, r.after])).toEqual([[TIPO, GENUINE_ID]]);
			expect(outcome.failed.length).toBe(1);
			expect(outcome.failed[0]?.startsWith(`${TIPO}:`)).toBe(true);
			expect(outcome.raised).toEqual([]);
			expect(outcome.applied).toBe(0);
			expect(await counterValue()).toBeNull();
			expect(foreignCounterChanges(before, await counterSnapshot())).toEqual([]);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	test('the post-restore report HOLDS the step — drift 1, applied 0 — and no other counter moved', async () => {
		expect(await foreignSuiteDrift()).toEqual([]);
		const before = await counterSnapshot();
		const report = await runPostRestore({
			plan: [{ name: 'counters_media', apply: true, why: 'gate' }],
		});
		expect(report.failed).toEqual([]);
		expect(report.held).toContain('counters_media');
		const step = mustGet(report.steps[0]?.report, 'counters_media report');
		// Attributed: the precondition proved the suite drift is this gate's one raise.
		expect([step.drift, step.applied]).toEqual([1, 0]);
		expect(foreignCounterChanges(before, await counterSnapshot())).toEqual([]);
	});

	test("the widget (apply): 'RAISED 0 of 1', the raise only under FAILED, failed + applied_count in extend", async () => {
		expect(await foreignSuiteDrift()).toEqual([]);
		const before = await counterSnapshot();
		const { msg, extend } = await runWidget(true);
		expect(msg).toStartWith('RAISED 0 of 1 counter(s)');
		const [raisedPart, failedPart = ''] = msg.split(' — FAILED');
		expect(raisedPart).not.toContain(`${TIPO}:`);
		expect(failedPart).toContain(`${TIPO}:`);
		expect((extend.failed as string[]).some((l) => l.startsWith(`${TIPO}:`))).toBe(true);
		expect(extend.applied_count).toBe(0);
		expect(await counterValue()).toBeNull();
		expect(foreignCounterChanges(before, await counterSnapshot())).toEqual([]);
	});
});

/**
 * RCX-097 review (WC-2026-11-30-counters-media-suspect-held) — `held` is GENERIC:
 * any APPLY step that leaves drift above what it applied (media_index's deferred
 * fence, media_copy's unreachable host) is held, not only counters_media. Pinned on
 * media_index through its own run (spied for one verdict), with the control: an
 * apply that applied all its drift is not held.
 */
describe('RCX-097 review: post-restore held covers every apply step that left drift', () => {
	test('media_index with drift 3, applied 1 → held; drift 2, applied 2 → not held', async () => {
		const spy = spyOn(MEDIA_INDEX_RECONCILE, 'run');
		try {
			spy.mockImplementation(async () => ({ drift: 3, applied: 1, unjudged: {}, detail: {} }));
			const held = await runPostRestore({
				plan: [{ name: 'media_index', apply: true, why: 'gate' }],
			});
			expect(held.failed).toEqual([]);
			expect(held.held).toEqual(['media_index']);
			spy.mockImplementation(async () => ({ drift: 2, applied: 2, unjudged: {}, detail: {} }));
			const clean = await runPostRestore({
				plan: [{ name: 'media_index', apply: true, why: 'gate' }],
			});
			expect(clean.held).toEqual([]);
		} finally {
			spy.mockRestore();
		}
	});
});

/**
 * RCX-097 review — a section the run could not JUDGE (its floor unreadable) is
 * drift: the step is HELD, never 'clean'. The judge failure is injected through
 * the resolver the judge asks (spied for the scratch tipo only, restored after).
 */
describe('RCX-097 review: an unjudgeable section is held drift', () => {
	let dir = '';
	beforeAll(async () => {
		await deleteTldNodes(TLD);
		await upsertDdOntologyNode({
			tipo: TIPO,
			model: 'section',
			tld: TLD,
			term: { 'lg-eng': 'Media reconcile scratch section' },
			properties: {},
			relations: [{ tipo: MATRIX_TEST_RELATION }],
		});
		const root = mustGet(config.media.rootPath, 'suite media root');
		dir = join(root, config.media.image.folder.replace(/^\/+/, ''), 'zz_counter_unjudgeable');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${COMPONENT}_${TIPO}_7.jpg`), 'x');
	});
	afterAll(async () => {
		if (dir !== '') rmSync(dir, { recursive: true, force: true });
		await cleanScratchTipo(TIPO, TABLE);
		await deleteTldNodes(TLD);
	});

	/**
	 * Run `body` with the reconcile's judge failing for the scratch tipo only — armed
	 * ONLY while reconcileCountersWithMedia runs, so the widget's own counter audit
	 * (which asks the same resolver) is untouched.
	 */
	async function withUnjudgeableScratch(body: () => Promise<void>): Promise<void> {
		const realResolve = resolverModule.findRecordTable;
		const realReconcile = counterReconcileModule.reconcileCountersWithMedia;
		let armed = false;
		const resolveSpy = spyOn(resolverModule, 'findRecordTable').mockImplementation(
			async (tipo: string) => {
				if (armed && tipo === TIPO) throw new Error('zz injected judge failure');
				return realResolve(tipo);
			},
		);
		const reconcileSpy = spyOn(
			counterReconcileModule,
			'reconcileCountersWithMedia',
		).mockImplementation(async (options) => {
			armed = true;
			try {
				return await realReconcile(options);
			} finally {
				armed = false;
			}
		});
		try {
			await body();
		} finally {
			reconcileSpy.mockRestore();
			resolveSpy.mockRestore();
		}
	}

	test('skipped counts as drift (attributed: drift 1, applied 0); the apply step is held; nothing written', async () => {
		expect(await foreignSuiteDrift()).toEqual([]);
		await withUnjudgeableScratch(async () => {
			const before = await counterSnapshot();
			const report = await runPostRestore({
				plan: [{ name: 'counters_media', apply: true, why: 'gate' }],
			});
			const step = mustGet(report.steps[0]?.report, 'counters_media report');
			const detail = step.detail as {
				skipped: string[];
				raises: unknown[];
				suspect: unknown[];
				failed: unknown[];
			};
			// The ONLY drift is the skipped scratch section — nothing else could carry it.
			expect(detail.skipped.length).toBe(1);
			expect(detail.skipped[0]?.startsWith(`${TIPO}:`)).toBe(true);
			expect([detail.raises.length, detail.suspect.length, detail.failed.length]).toEqual([
				0, 0, 0,
			]);
			expect([step.drift, step.applied]).toEqual([1, 0]);
			expect(report.held).toContain('counters_media');
			expect(foreignCounterChanges(before, await counterSnapshot())).toEqual([]);
			expect(await counterValue()).toBeNull();
		});
	});

	test("the widget (dry, no suspect): a skipped section is never 'OK'", async () => {
		expect(await foreignSuiteDrift()).toEqual([]);
		await withUnjudgeableScratch(async () => {
			const { msg } = await runWidget(false);
			expect(msg).not.toMatch(/^OK\./);
			expect(msg).toContain('SKIPPED (could not judge)');
			expect(msg).toContain(`${TIPO}:`);
		});
	});

	test('a section no longer countable at APPLY writes nothing and is never counted applied (own scratch root)', async () => {
		const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
		const realResolve = resolverModule.findRecordTable;
		let calls = 0;
		// Call 1 (judge) resolves the real table; call 2 (apply) finds none.
		const spy = spyOn(resolverModule, 'findRecordTable').mockImplementation(
			async (tipo: string) => {
				if (tipo === TIPO && ++calls >= 2) return null;
				return realResolve(tipo);
			},
		);
		try {
			const own = join(scratch, config.media.image.folder.replace(/^\/+/, ''), 'original');
			mkdirSync(own, { recursive: true });
			writeFileSync(join(own, `${COMPONENT}_${TIPO}_11.jpg`), 'x');
			const outcome = await reconcileCountersWithMedia({ apply: true, mediaRoot: scratch });
			expect(calls).toBe(2);
			expect(outcome.raises.map((r) => r.sectionTipo)).toEqual([TIPO]);
			expect(outcome.raised).toEqual([]);
			expect(outcome.applied).toBe(0);
			expect(outcome.failed).toEqual([`${TIPO}: no longer a countable section — nothing written`]);
			expect(await counterValue()).toBeNull();
		} finally {
			spy.mockRestore();
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	// Mode bits mean nothing to uid 0 (root reads a chmod-000 directory), so the
	// unreadable legs cannot be built there — skipped WITH this reason, never faked.
	// The suite runs unprivileged (CI image uid 1001; developer machines).
	const RUNS_AS_ROOT = process.getuid?.() === 0;

	test.skipIf(RUNS_AS_ROOT)(
		'an UNREADABLE directory is skipped drift, named — never an empty tree (own scratch root)',
		async () => {
			const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
			const locked = join(
				scratch,
				config.media.image.folder.replace(/^\/+/, ''),
				'original',
				'zz_locked',
			);
			try {
				mkdirSync(locked, { recursive: true });
				writeFileSync(join(locked, `${COMPONENT}_${TIPO}_9.jpg`), 'x');
				// Control: readable, the file is a witness and nothing is skipped (an absent
				// type folder — av/, pdf/… here — is not unreadable).
				const open = await reconcileCountersWithMedia({ apply: false, mediaRoot: scratch });
				expect(open.skipped).toEqual([]);
				expect(open.raises.some((r) => r.sectionTipo === TIPO)).toBe(true);
				chmodSync(locked, 0o000);
				const shut = await reconcileCountersWithMedia({ apply: false, mediaRoot: scratch });
				expect(shut.skipped.length).toBe(1);
				expect(shut.skipped[0]).toContain('zz_locked');
				expect(shut.skipped[0]).toContain('EACCES');
				expect(shut.raises.some((r) => r.sectionTipo === TIPO)).toBe(false);
			} finally {
				chmodSync(locked, 0o755);
				rmSync(scratch, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(RUNS_AS_ROOT)(
		'an unreadable TYPE folder (EACCES on <root>/image) is skipped drift, not an absent one',
		async () => {
			const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
			const typeFolder = join(scratch, config.media.image.folder.replace(/^\/+/, ''));
			try {
				mkdirSync(join(typeFolder, 'original'), { recursive: true });
				writeFileSync(join(typeFolder, 'original', `${COMPONENT}_${TIPO}_9.jpg`), 'x');
				chmodSync(typeFolder, 0o000);
				const shut = await reconcileCountersWithMedia({ apply: false, mediaRoot: scratch });
				expect(shut.skipped.length).toBe(1);
				expect(shut.skipped[0]).toContain(config.media.image.folder.replace(/^\/+/, ''));
				expect(shut.skipped[0]).toContain('EACCES');
			} finally {
				chmodSync(typeFolder, 0o755);
				rmSync(scratch, { recursive: true, force: true });
			}
		},
	);

	/**
	 * The media ROOT missing (an unmounted volume) or not a directory. Under the test
	 * seam requireMediaRoot refuses an unmarked root before any walk; unarmed (every
	 * real install) it returns the configured path WITHOUT checking it exists — the
	 * case this leg builds, by handing the walk that path through a spy on the
	 * resolver (restored after).
	 */
	test('a MISSING or non-directory media root is skipped drift, named — never five absent folders', async () => {
		const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
		const missing = join(scratch, 'zz_unmounted_volume');
		const notADir = join(scratch, 'zz_a_file');
		writeFileSync(notADir, 'x');
		try {
			for (const [root, code] of [
				[missing, 'ENOENT'],
				[notADir, 'ENOTDIR'],
			] as const) {
				const spy = spyOn(pathModule, 'requireMediaRoot').mockImplementation(() => root);
				try {
					const outcome = await reconcileCountersWithMedia({ apply: false });
					expect(outcome.skipped.length, root).toBe(1);
					expect(outcome.skipped[0], root).toContain(code);
					expect(outcome.skipped[0], root).toContain('media root');
					expect(outcome.filesScanned).toBe(0);
				} finally {
					spy.mockRestore();
				}
			}
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	/**
	 * The common unmounted volume on Linux: the mount point is still there as an EMPTY
	 * directory (Docker also creates one for a missing bind source). stat passes and
	 * every type folder is ENOENT — so NO managed type folder under a present root is
	 * one named skipped line, never a clean run (review 5). Control: one type folder
	 * present (an install that stored only images) — the absent others stay exempt.
	 */
	test('a PRESENT but EMPTY media root (bare mount point) is skipped drift — one type folder present is clean', async () => {
		const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
		try {
			const bare = await reconcileCountersWithMedia({ apply: false, mediaRoot: scratch });
			expect(bare.skipped.length).toBe(1);
			expect(bare.skipped[0]).toContain('EMPTY');
			expect(bare.skipped[0]).toContain('no managed media type folder');
			expect(bare.filesScanned).toBe(0);
			mkdirSync(join(scratch, config.media.image.folder.replace(/^\/+/, '')), { recursive: true });
			const oneType = await reconcileCountersWithMedia({ apply: false, mediaRoot: scratch });
			expect(oneType.skipped).toEqual([]);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	/**
	 * The two doors AGREE: a server that boots on the bare mount point must leave it
	 * bare, or the restore that follows reads the tree boot just invented as clean
	 * evidence (review 6). Boot first, then the reconcile — still EMPTY.
	 */
	test('after a BOOT on a bare root, the reconcile still holds it EMPTY (boot created nothing)', async () => {
		const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
		const quiet = spyOn(console, 'error').mockImplementation(() => {});
		try {
			provisionMediaTreeAtBoot({ root: scratch });
			const outcome = await reconcileCountersWithMedia({ apply: false, mediaRoot: scratch });
			expect(outcome.skipped.length).toBe(1);
			expect(outcome.skipped[0]).toContain('EMPTY');
		} finally {
			quiet.mockRestore();
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	test.skipIf(RUNS_AS_ROOT)(
		'a media root whose PARENT cannot be searched (EACCES on stat) is skipped drift, its code named',
		async () => {
			const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
			const parent = join(scratch, 'zz_shut_parent');
			const root = join(parent, 'media');
			mkdirSync(join(root, config.media.image.folder.replace(/^\/+/, '')), { recursive: true });
			const spy = spyOn(pathModule, 'requireMediaRoot').mockImplementation(() => root);
			try {
				chmodSync(parent, 0o000);
				const outcome = await reconcileCountersWithMedia({ apply: false });
				expect(outcome.skipped.length).toBe(1);
				expect(outcome.skipped[0]).toContain('EACCES');
				expect(outcome.skipped[0]).toContain('media root');
			} finally {
				spy.mockRestore();
				chmodSync(parent, 0o755);
				rmSync(scratch, { recursive: true, force: true });
			}
		},
	);

	test('a SUBfolder that vanishes mid-walk (ENOENT below a type folder) is skipped drift — only a type folder may be absent', async () => {
		const scratch = resetMediaRoot(scratchMediaRoot('dedalo_counter_reconcile_'));
		const vanished = join(
			scratch,
			config.media.image.folder.replace(/^\/+/, ''),
			'original',
			'zz_vanished',
		);
		mkdirSync(vanished, { recursive: true });
		// Listed by its parent, gone by the time the walk reads it: injected at the
		// one readdir call for that path, every other call real.
		const realReaddir = fsPromises.readdir;
		const spy = spyOn(fsPromises, 'readdir').mockImplementation(((
			path: string,
			options: unknown,
		) => {
			if (String(path) === vanished) {
				return Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
			}
			return (realReaddir as (p: string, o: unknown) => Promise<unknown>)(path, options);
		}) as typeof fsPromises.readdir);
		try {
			const outcome = await reconcileCountersWithMedia({ apply: false, mediaRoot: scratch });
			expect(outcome.skipped.length).toBe(1);
			expect(outcome.skipped[0]).toContain('zz_vanished');
			expect(outcome.skipped[0]).toContain('ENOENT');
		} finally {
			spy.mockRestore();
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

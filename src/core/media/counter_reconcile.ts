/**
 * POST-RESTORE COUNTER RECONCILE — the media tree is the third witness of an id
 * that was minted (P0-14 / LIFE-01).
 *
 * THE FAILURE THIS CLOSES. A `pg_restore` to backup instant T0 rolls
 * `matrix_counter` back WITH the data, while the media filesystem keeps every
 * file written up to the disaster at T1. The two stores then disagree: the
 * restored database has never heard of ids 900..950, and the disk holds their
 * originals and derivatives.
 *
 * Media identity is exactly `{component_tipo}_{section_tipo}_{section_id}`
 * (`buildMediaIdentifier`), so when the allocator re-mints those ids every new
 * record keys straight into a dead record's files. No collision fires — the rows
 * are gone — and the S2-01 self-heal is collision-triggered, so it cannot see
 * this. Then `component_av` re-derives `files_info` from disk and plays the dead
 * object's derivatives, and `tool_update_cache` / `media_repair_files_info
 * --apply` PERSIST the wrong attachment.
 *
 * The counter half of P0-14 widened the allocator's floor to the live rows plus
 * the time-machine witness. Neither sees this: a restore rolls BOTH back
 * together. Only the disk remembers.
 *
 * WHAT THIS DOES. Reads the media tree, recovers the highest `section_id` any
 * file names per section, and RAISES that section's counter to it. Raise-only,
 * so it can never point a counter at an id already in use, and re-running it is
 * a no-op.
 *
 * WHY IT IS AN OPERATOR ACTION AND NOT A BOOT STEP. It walks the whole media
 * tree — the store `engineering/PRODUCTION.md` §6 calls "the source of truth
 * every derivative rebuilds from", which on a heritage install is the largest
 * thing on the host. That is a restore-day procedure, deliberately run and
 * reported, not something a boot does silently while an operator waits.
 */

import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { type MediaModel, mediaTypeOf } from '../concepts/media.ts';
import { isMatrixTable } from '../db/matrix.ts';
import { counterFloorExpression, counterTableFor } from '../db/matrix_write.ts';
import { sql } from '../db/postgres.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../ontology/resolver.ts';
import type { ReconcileDefinition } from '../reconcile/registry.ts';
import { webImageRelDir } from './ingest/upload.ts';
import { requireMediaRoot } from './path.ts';

/**
 * A media file name, back to the identity that built it — END-ANCHORED, the exact
 * grammar `buildMediaIdentifier` writes: `{component}_{section}_{id}[_{lang}].{ext}`.
 * Tipos are `^[a-z]+[0-9]+$` (no underscore) and a lang is `lg-` + letters, so
 * nothing may follow the id but an optional lang and the extension (RCX-097: the
 * old start-anchored pattern with a loose `lg-[a-z0-9_]+` tail read a user-named
 * rich-text image `dd1_rsc170_2147483647_lg-x_<tipo>_<id>.jpg` as rsc170's id
 * 2147483647).
 */
const MEDIA_IDENTIFIER = /^([a-z]+[0-9]+)_([a-z]+[0-9]+)_([0-9]+)(?:_lg-[a-z]+)?\.[a-z0-9]+$/;

/** The id ceiling of `matrix_counter.value` (integer): a witness at or above it is never applied. */
const INT4_MAX = 2147483647;

/**
 * How far above the allocator's own floor one file may prove a section went. A
 * restore rolls back a backup's worth of records, not a billion: a witness past
 * this is REPORTED as suspect and never applied — an operator raises by hand.
 */
export const MEDIA_WITNESS_MAX_JUMP = 1_000_000;

/** One media file name, back to the (section_tipo, section_id) it carries. */
function parseMediaIdentifier(fileName: string): { sectionTipo: string; sectionId: number } | null {
	const match = MEDIA_IDENTIFIER.exec(fileName);
	if (match === null) return null;
	const sectionId = Number(match[3]);
	if (!Number.isSafeInteger(sectionId) || sectionId <= 0) return null;
	return { sectionTipo: match[2] as string, sectionId };
}

/**
 * The directories that hold ENGINE-NAMED files: each media type folder, minus the
 * image web folder (rich-text uploads, named from the CLIENT's file name) and every
 * `deleted/` tree. Staging, import, export and `.publication` are never walked —
 * they are not under a type folder (RCX-097).
 */
function managedRoots(root: string): { roots: string[]; skip: Set<string> } {
	const models: MediaModel[] = [
		'component_3d',
		'component_av',
		'component_image',
		'component_pdf',
		'component_svg',
	];
	const roots = new Set<string>();
	for (const model of models) {
		const spec = mediaTypeOf(model);
		if (spec !== null) roots.add(join(root, spec.folder.replace(/^\/+/, '')));
	}
	return { roots: [...roots], skip: new Set([join(root, webImageRelDir())]) };
}

export interface MediaWitness {
	sectionTipo: string;
	/** The highest section_id any file on disk names for this section. */
	maxSectionId: number;
	/** One file that named it — so a surprising number can be traced by hand. */
	sample: string;
}

/**
 * Walk the ENGINE-NAMED trees of the media root (managedRoots) and recover, per
 * section tipo, the highest section_id any file names. Directory names are not
 * evidence: only the identifier a file carries is, because that is what the
 * engine reads back.
 */
export async function scanMediaSectionIds(
	mediaRoot?: string,
): Promise<{ witnesses: Map<string, MediaWitness>; filesScanned: number }> {
	const root = requireMediaRoot(mediaRoot);
	const witnesses = new Map<string, MediaWitness>();
	let filesScanned = 0;

	const record = (path: string, fileName: string): void => {
		const parsed = parseMediaIdentifier(fileName);
		if (parsed === null) return;
		const seen = witnesses.get(parsed.sectionTipo);
		if (seen === undefined || parsed.sectionId > seen.maxSectionId) {
			witnesses.set(parsed.sectionTipo, {
				sectionTipo: parsed.sectionTipo,
				maxSectionId: parsed.sectionId,
				// RELATIVE path, not the bare name: an operator must see WHERE the
				// witness lives to judge it.
				sample: relative(root, path),
			});
		}
	};

	const { roots, skip } = managedRoots(root);
	const walk = async (dir: string): Promise<void> => {
		if (skip.has(dir)) return;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== 'deleted') await walk(path);
				continue;
			}
			filesScanned += 1;
			record(path, entry.name);
		}
	};
	for (const dir of roots) await walk(dir);
	return { witnesses, filesScanned };
}

/**
 * The matrix table whose counter this section owns, or null when the section is
 * not one this action may judge.
 *
 * `getMatrixTableFromTipo` admits any safe identifier the ontology names, so a
 * section can resolve to a table the write layer does not recognize (its own
 * INJ-02 note names `matrix_structurations`). Building a floor for it throws —
 * and this is a RESTORE-DAY action, so such a section is skipped rather than
 * allowed to abort the run.
 */
async function countableTableFor(sectionTipo: string): Promise<string | null> {
	// Only a real SECTION owns a counter; a file naming anything else is not
	// evidence about an allocator.
	if ((await getModelByTipo(sectionTipo)) !== 'section') return null;
	const table = await getMatrixTableFromTipo(sectionTipo);
	return table !== null && isMatrixTable(table) ? table : null;
}

/**
 * Does the DATABASE already know an id at least as high as the one this file
 * names? Returns the raise to make, or null when nothing is owed.
 *
 * The comparison is against the allocator's OWN floor (live rows + the
 * time-machine witness), not merely the stored counter: where that floor is
 * already higher, the media adds nothing and raising would be noise.
 */
async function raiseNeededFor(witness: MediaWitness): Promise<CounterRaise | null> {
	// Only a real SECTION owns a counter; a file naming anything else is not
	// evidence about an allocator.
	const table = await countableTableFor(witness.sectionTipo);
	if (table === null) return null;
	const counterTable = counterTableFor(table);

	const current = (await sql.unsafe(`SELECT value FROM "${counterTable}" WHERE tipo = $1`, [
		witness.sectionTipo,
	])) as { value: number }[];
	const floorRows = (await sql.unsafe(
		`SELECT GREATEST(COALESCE((SELECT value FROM "${counterTable}" WHERE tipo = $1), 0),
		                 ${counterFloorExpression(table)}) AS floor_value`,
		[witness.sectionTipo],
	)) as { floor_value: number }[];
	const floor = Number(floorRows[0]?.floor_value ?? 0);
	if (floor >= witness.maxSectionId) return null;
	assertPlausibleWitness(witness, floor);

	return {
		sectionTipo: witness.sectionTipo,
		before: current[0] === undefined ? null : Number(current[0].value),
		after: witness.maxSectionId,
		witness: witness.sample,
	};
}

/** A witness too far above the floor to be a restore gap (RCX-097): reported, never applied. */
class SuspectWitness extends Error {}

/** Throws SuspectWitness for an id at INT4 or more than MEDIA_WITNESS_MAX_JUMP above `floor`. */
function assertPlausibleWitness(witness: MediaWitness, floor: number): void {
	if (witness.maxSectionId < INT4_MAX && witness.maxSectionId - floor <= MEDIA_WITNESS_MAX_JUMP) {
		return;
	}
	throw new SuspectWitness(
		`${witness.sectionTipo}: ${witness.sample} names id ${witness.maxSectionId}, more than ${MEDIA_WITNESS_MAX_JUMP} above the allocator floor ${floor} — not applied; verify the file and raise by hand if it is genuine`,
	);
}

/** RAISE-ONLY: the media can only ever move a counter forward. */
async function applyRaise(witness: MediaWitness): Promise<void> {
	const table = await countableTableFor(witness.sectionTipo);
	if (table === null) return;
	const counterTable = counterTableFor(table);
	await sql.unsafe(
		`INSERT INTO "${counterTable}" (tipo, value) VALUES ($1, $2)
		 ON CONFLICT (tipo) DO UPDATE
		    SET value = GREATEST("${counterTable}".value, EXCLUDED.value)`,
		[witness.sectionTipo, witness.maxSectionId],
	);
}

export interface CounterRaise {
	sectionTipo: string;
	/** The counter before — null when the section had no counter row at all. */
	before: number | null;
	after: number;
	/** The file that proved the id was minted. */
	witness: string;
}

/** Judge one witness into the run's three lists (raise / suspect / skipped); never throws. */
async function judgeWitness(
	witness: MediaWitness,
	apply: boolean,
	into: { raises: CounterRaise[]; skipped: string[]; suspect: string[] },
): Promise<void> {
	try {
		const raise = await raiseNeededFor(witness);
		if (raise === null) return;
		into.raises.push(raise);
		if (apply) await applyRaise(witness);
	} catch (error) {
		if (error instanceof SuspectWitness) {
			into.suspect.push(error.message);
			return;
		}
		into.skipped.push(
			`${witness.sectionTipo}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Raise every section's counter to the highest id its MEDIA names, where the
 * disk knows about an id the database does not.
 *
 * `apply:false` reports what it would do and writes nothing — the restore-day
 * default, because an operator should read this list before it moves anything.
 */
export async function reconcileCountersWithMedia(
	options: { apply: boolean; mediaRoot?: string } = { apply: false },
): Promise<{
	raises: CounterRaise[];
	/** Sections the run could not judge, named rather than silently dropped. */
	skipped: string[];
	/** Witnesses refused as implausible (past MEDIA_WITNESS_MAX_JUMP or INT4) — never applied. */
	suspect: string[];
	filesScanned: number;
	sectionsWithMedia: number;
}> {
	const { witnesses, filesScanned } = await scanMediaSectionIds(options.mediaRoot);
	const raises: CounterRaise[] = [];

	const skipped: string[] = [];
	const suspect: string[] = [];
	for (const witness of witnesses.values()) {
		// ONE WITNESS CANNOT ABORT THE RUN. A restore-day action must always hand
		// back what it did before it stopped; failing the whole call leaves the
		// operator unable to tell which counters already moved, and re-running is
		// then the only way to find out.
		await judgeWitness(witness, options.apply, { raises, skipped, suspect });
	}

	return { raises, skipped, suspect, filesScanned, sectionsWithMedia: witnesses.size };
}

/**
 * The registry shape of this reconcile (core/reconcile/registry.ts, S-10):
 * drift = counters the media tree proves too low; apply = the raise-only
 * upsert above. Unscopable — the evidence is the whole media tree.
 */
export const COUNTERS_MEDIA_RECONCILE: ReconcileDefinition = {
	name: 'counters_media',
	stores: ['matrix_counter (section-id allocator)', 'media tree (file names)'],
	description:
		'Raise a section counter to the highest id its media files name — the restore-day repair; raise-only, so apply can never point a counter at a live id.',
	scopeLabel: null,
	// Walks the whole media tree: a deliberate restore-day action, never a boot step.
	schedule: 'operator',
	sources: ['src/core/media/counter_reconcile.ts'],
	async run({ apply }) {
		const outcome = await reconcileCountersWithMedia({ apply });
		return {
			drift: outcome.raises.length,
			applied: apply ? outcome.raises.length : 0,
			detail: outcome,
		};
	},
};

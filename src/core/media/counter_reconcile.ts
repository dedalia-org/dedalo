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

import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isMatrixTable } from '../db/matrix.ts';
import { counterFloorExpression, counterTableFor } from '../db/matrix_write.ts';
import { sql } from '../db/postgres.ts';
import { findRecordTable, getModelByTipo } from '../ontology/resolver.ts';
import { type ReconcileDefinition, unjudgedUnits } from '../reconcile/registry.ts';
import { deletedVersionOwner } from './file_ops.ts';
import { webImageRelDir } from './ingest/upload.ts';
import { MEDIA_EXTENSION_GRAMMAR, MEDIA_LANG_GRAMMAR, requireMediaRoot } from './path.ts';
import { mediaTypeFolders } from './type_folders.ts';
import { wireLine } from './wire_line.ts';

/**
 * A media file name, back to the identity that built it — END-ANCHORED, the exact
 * grammar `buildMediaIdentifier` writes: `{component}_{section}_{id}[_{lang}].{ext}`,
 * its lang and extension parts imported from path.ts (one definition).
 * Tipos are `^[a-z]+[0-9]+$` (no underscore) and a lang has no underscore, so
 * nothing may follow the id but an optional lang and the extension (RCX-097: the
 * old start-anchored pattern with a loose `lg-[a-z0-9_]+` tail read a user-named
 * rich-text image `dd1_rsc170_2147483647_lg-x_<tipo>_<id>.jpg` as rsc170's id
 * 2147483647).
 */
const MEDIA_IDENTIFIER = new RegExp(
	`^([a-z]+[0-9]+)_([a-z]+[0-9]+)_([0-9]+)(?:_${MEDIA_LANG_GRAMMAR})?\\.${MEDIA_EXTENSION_GRAMMAR}$`,
);

/** The id ceiling of `matrix_counter.value` (integer): a witness at or above it is never applied. */
const INT4_MAX = 2147483647;

/**
 * How far above the allocator's own floor one file may prove a section went. A
 * restore rolls back a backup's worth of records, not a billion: a witness past
 * this is REPORTED as suspect and never applied — an operator raises by hand.
 */
export const MEDIA_WITNESS_MAX_JUMP = 1_000_000;

/** One media file name, back to the (section_tipo, section_id) it carries. */
export function parseMediaIdentifier(
	fileName: string,
): { sectionTipo: string; sectionId: number } | null {
	const match = MEDIA_IDENTIFIER.exec(fileName);
	if (match === null) return null;
	const sectionId = Number(match[3]);
	if (!Number.isSafeInteger(sectionId) || sectionId <= 0) return null;
	return { sectionTipo: match[2] as string, sectionId };
}

/**
 * The directories that hold ENGINE-NAMED files: each media type folder, minus the
 * image web folder (rich-text uploads, named from the CLIENT's file name). A `deleted/`
 * folder is read by the owner tag the engine writes in its names, and by nothing else
 * (walkManagedFiles). Staging, import, export and `.publication` are never walked —
 * they are not under a type folder (RCX-097).
 */
function managedRoots(root: string): { roots: string[]; skip: Set<string> } {
	return { roots: mediaTypeFolders(root), skip: new Set([join(root, webImageRelDir())]) };
}

export interface MediaWitness {
	sectionTipo: string;
	/** The highest section_id any file on disk names for this section. */
	maxSectionId: number;
	/** One file that named it — so a surprising number can be traced by hand. */
	sample: string;
	/**
	 * EVERY distinct id the files name — NUMBERS only (RCX-097 review: a path per id
	 * held hundreds of MB on a large archive). Plausibility is judged PER ID against
	 * the floor, so one implausible file never hides the genuine restore gap below
	 * it; a sample path is recovered afterwards only for an id a verdict reports
	 * (sampleFilesFor), the max's own being kept here.
	 */
	ids: Set<number>;
}

/**
 * Every engine-named file under the managed trees (managedRoots), handed to `onFile`
 * with its media-root-RELATIVE path and its parsed identity. The ONE walk both the
 * scan and the sample lookup use.
 *
 * A RETIRED FILE IS EVIDENCE TOO (RDA-358): a record created and deleted after the backup
 * left its files only in `deleted/`, tagged with its section and id. An undelete takes a
 * version by that tag, so an id minted again would, one day, bring the dead record's
 * master back as its own. Only the engine's tag counts, never the file's own name.
 *
 * FAIL CLOSED (RCX-097 review 3): a directory it cannot read is RETURNED, named
 * (relative path + error code), never swallowed as empty — an unreadable tree may
 * hold the very ids a restore lost, so the run must not read clean over it. The
 * one exemption is a type folder that does not exist at all (an install that
 * never stored that media type): absence is not unreadability — but only while a
 * SIBLING type folder is there. Two root states are named and nothing is judged:
 *  - the root cannot be stat'ed or is not a directory (`<code>`: a missing root, a
 *    parent that cannot be searched; ENOTDIR) — review 4;
 *  - the root is a directory holding NONE of the managed type folders (EMPTY): what
 *    an unmounted Linux volume leaves behind (its bare mount point) and what Docker
 *    creates for a missing bind source — review 5. A fresh install that stored no
 *    media at all reads the same way: correctly unjudgeable, never clean.
 * Not caught: a mounted-over root that does hold type folders (e.g. a wrong volume)
 * — the files in it are then the evidence the run judges.
 */
async function walkManagedFiles(
	root: string,
	onFile: (path: string, parsed: { sectionTipo: string; sectionId: number } | null) => void,
): Promise<string[]> {
	const rootProblem = await mediaRootProblem(root);
	if (rootProblem !== null) return [rootProblem];
	const { roots, skip } = managedRoots(root);
	const unreadable: string[] = [];
	let absentTypeRoots = 0;
	const noteUnread = (dir: string, isTypeRoot: boolean, error: unknown): void => {
		const code = (error as { code?: string }).code ?? 'unknown';
		if (isTypeRoot && code === 'ENOENT') absentTypeRoots++;
		else unreadable.push(`${relative(root, dir)} (${code})`);
	};
	const readEntries = (dir: string, isTypeRoot: boolean): Promise<Dirent[] | null> =>
		readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
			// swallow:probe the folder is counted absent, or named unreadable in the answer
			noteUnread(dir, isTypeRoot, error);
			return null;
		});
	const entriesOf = async (dir: string, isTypeRoot: boolean): Promise<Dirent[]> =>
		(await readEntries(dir, isTypeRoot)) ?? [];
	/** `deleted/`: its own files only — a bulk run's subfolder names no owner. */
	const walkDeleted = async (dir: string): Promise<void> => {
		for (const entry of await entriesOf(dir, false)) {
			const path = join(dir, entry.name);
			if (!entry.isDirectory()) onFile(relative(root, path), deletedVersionOwner(entry.name));
		}
	};
	const walk = async (dir: string, isTypeRoot: boolean): Promise<void> => {
		if (skip.has(dir)) return;
		for (const entry of await entriesOf(dir, isTypeRoot)) {
			const path = join(dir, entry.name);
			if (!entry.isDirectory()) onFile(relative(root, path), parseMediaIdentifier(entry.name));
			else await (entry.name === 'deleted' ? walkDeleted(path) : walk(path, false));
		}
	};
	for (const dir of roots) await walk(dir, true);
	if (absentTypeRoots === roots.length) unreadable.push(NO_TYPE_FOLDER);
	return unreadable;
}

/** The skipped line for a present root holding none of the managed type folders. */
const NO_TYPE_FOLDER =
	'. (EMPTY: no managed media type folder under the media root — an unmounted volume?)';

/** Why the media root itself cannot be walked (any stat error code / ENOTDIR), or null. */
async function mediaRootProblem(root: string): Promise<string | null> {
	try {
		const info = await stat(root);
		return info.isDirectory() ? null : `. (ENOTDIR: the media root is not a directory)`;
	} catch (error) {
		return `. (${(error as { code?: string }).code ?? 'unknown'}: the media root cannot be read)`;
	}
}

/**
 * Walk the ENGINE-NAMED trees of the media root (managedRoots) and recover, per
 * section tipo, every section_id the files name and the highest one with a file
 * naming it. Directory names are not evidence: only the identifier a file carries
 * is, because that is what the engine reads back.
 */
export async function scanMediaSectionIds(mediaRoot?: string): Promise<{
	witnesses: Map<string, MediaWitness>;
	filesScanned: number;
	/** Directories the walk could not read (relative path + code) — never silently empty. */
	unreadable: string[];
}> {
	const root = requireMediaRoot(mediaRoot);
	const witnesses = new Map<string, MediaWitness>();
	let filesScanned = 0;
	const unreadable = await walkManagedFiles(root, (sample, parsed) => {
		filesScanned += 1;
		if (parsed !== null) recordId(witnesses, parsed, sample);
	});
	return { witnesses, filesScanned, unreadable };
}

/** Fold one parsed file into its section's witness (sample kept for the max only). */
function recordId(
	witnesses: Map<string, MediaWitness>,
	parsed: { sectionTipo: string; sectionId: number },
	sample: string,
): void {
	let seen = witnesses.get(parsed.sectionTipo);
	if (seen === undefined) {
		seen = { sectionTipo: parsed.sectionTipo, maxSectionId: 0, sample, ids: new Set() };
		witnesses.set(parsed.sectionTipo, seen);
	}
	seen.ids.add(parsed.sectionId);
	if (parsed.sectionId > seen.maxSectionId) {
		seen.maxSectionId = parsed.sectionId;
		seen.sample = sample;
	}
}

/**
 * One file naming each wanted (section, id) — a second walk, run only when a
 * verdict reports an id that is not its section's max (the max's sample is kept by
 * the scan). Key `${sectionTipo}:${id}`.
 */
async function sampleFilesFor(
	root: string,
	wanted: ReadonlySet<string>,
): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	if (wanted.size === 0) return found;
	await walkManagedFiles(root, (sample, parsed) => {
		if (parsed === null) return;
		const key = `${parsed.sectionTipo}:${parsed.sectionId}`;
		if (wanted.has(key) && !found.has(key)) found.set(key, sample);
	});
	return found;
}

/**
 * The matrix table whose counter this section owns, or null when the section is
 * not one this action may judge.
 *
 * A section on a log store (dd15 → matrix_time_machine) resolves to a table the
 * write layer does not recognize — building a floor for it throws — and this is
 * a RESTORE-DAY action, so such a section is skipped rather than allowed to
 * abort the run. One on a table outside the closed set altogether
 * (`matrix_structurations`) owns no counter either: findRecordTable answers null
 * for it (P2-11 — the record door getMatrixTableFromTipo would refuse it).
 */
async function countableTableFor(sectionTipo: string): Promise<string | null> {
	// Only a real SECTION owns a counter; a file naming anything else is not
	// evidence about an allocator.
	if ((await getModelByTipo(sectionTipo)) !== 'section') return null;
	const table = await findRecordTable(sectionTipo);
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
async function raiseNeededFor(witness: MediaWitness): Promise<WitnessVerdict | null> {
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
	const before = current[0] === undefined ? null : Number(current[0].value);
	return { witness, floor, before, ...splitByPlausibility(witness.ids, floor) };
}

/** What one section's ids say against its floor, before any sample path is attached. */
interface WitnessVerdict {
	witness: MediaWitness;
	floor: number;
	/** The counter before — null when the section had no counter row at all. */
	before: number | null;
	/** The highest plausible id above the floor — the raise owed — or null. */
	plausible: number | null;
	/** The implausible ids above the floor (count + highest), never applied — or null. */
	implausible: { id: number; count: number } | null;
}

/**
 * Split a section's ids ABOVE `floor` into the highest PLAUSIBLE one (below INT4 and
 * at most MEDIA_WITNESS_MAX_JUMP above the floor — a restore rolls back a backup's
 * worth of records, not a billion) and the implausible rest (count + highest).
 * Judged per id, so a stray far-above file never hides the genuine gap.
 */
function splitByPlausibility(
	ids: ReadonlySet<number>,
	floor: number,
): Pick<WitnessVerdict, 'plausible' | 'implausible'> {
	let plausible: number | null = null;
	let implausibleTop = 0;
	let implausibleCount = 0;
	for (const id of ids) {
		if (id <= floor) continue;
		if (isPlausibleId(id, floor)) {
			plausible = Math.max(plausible ?? id, id);
			continue;
		}
		implausibleCount += 1;
		implausibleTop = Math.max(implausibleTop, id);
	}
	const implausible =
		implausibleCount === 0 ? null : { id: implausibleTop, count: implausibleCount };
	return { plausible, implausible };
}

/** Below INT4 and at most MEDIA_WITNESS_MAX_JUMP above the floor. */
function isPlausibleId(id: number, floor: number): boolean {
	return id < INT4_MAX && id - floor <= MEDIA_WITNESS_MAX_JUMP;
}

/** The `${tipo}:${id}` sample keys a verdict reports that the scan did not keep (not the max). */
function wantedSampleKeys(verdicts: readonly WitnessVerdict[]): Set<string> {
	const wanted = new Set<string>();
	for (const { witness, plausible, implausible } of verdicts) {
		for (const id of [plausible, implausible?.id]) {
			if (id != null && id !== witness.maxSectionId) wanted.add(`${witness.sectionTipo}:${id}`);
		}
	}
	return wanted;
}

/** One file naming `id` in the verdict's section: the scan's max sample, else the lookup's. */
function sampleOf(
	verdict: WitnessVerdict,
	id: number,
	samples: ReadonlyMap<string, string>,
): string {
	if (id === verdict.witness.maxSectionId) return verdict.witness.sample;
	return samples.get(`${verdict.witness.sectionTipo}:${id}`) ?? `(id ${id}: file not found again)`;
}

/** The operator's suspect line for a verdict's implausible ids. */
function suspectLine(
	verdict: WitnessVerdict,
	implausible: { id: number; count: number },
	samples: ReadonlyMap<string, string>,
): string {
	return `${verdict.witness.sectionTipo}: ${implausible.count} file id(s) more than ${MEDIA_WITNESS_MAX_JUMP} above the allocator floor ${verdict.floor} (highest ${implausible.id}, ${sampleOf(verdict, implausible.id, samples)}) — not applied; verify and raise by hand if genuine`;
}

/**
 * RAISE-ONLY: the media can only ever move a counter forward. Returns whether it
 * WROTE: a section that stopped being countable between judge and apply writes
 * nothing, and that is not an applied raise (RCX-097 review 3).
 */
async function applyRaise(raise: CounterRaise): Promise<boolean> {
	const table = await countableTableFor(raise.sectionTipo);
	if (table === null) return false;
	const counterTable = counterTableFor(table);
	await sql.unsafe(
		`INSERT INTO "${counterTable}" (tipo, value) VALUES ($1, $2)
		 ON CONFLICT (tipo) DO UPDATE
		    SET value = GREATEST("${counterTable}".value, EXCLUDED.value)`,
		[raise.sectionTipo, raise.after],
	);
	return true;
}

export interface CounterRaise {
	sectionTipo: string;
	/** The counter before — null when the section had no counter row at all. */
	before: number | null;
	after: number;
	/** The file that proved the id was minted. */
	witness: string;
}

/** The run's lists. `applied` counts only the raises whose upsert RESOLVED. */
interface ReconcileLists {
	raises: CounterRaise[];
	skipped: string[];
	suspect: string[];
	/** Raises whose upsert THREW or wrote nothing — still owed (they stay in `raises`). */
	failed: string[];
	/** The raises whose upsert RESOLVED and wrote — what an apply may claim. */
	raised: CounterRaise[];
}

/**
 * A failure turned into one `skipped` line naming the section — never the run's
 * abort. The line carries the error system's sentence; the thrown value (a
 * driver message, a path) goes to the server log under the same label (P2-23).
 */
function skippedLine(sectionTipo: string, error: unknown): string {
	return wireLine(sectionTipo, error);
}

/** Judge every witness against its floor; a throw is a `skipped` section, the rest go on. */
async function judgeWitnesses(
	witnesses: Iterable<MediaWitness>,
	into: ReconcileLists,
): Promise<WitnessVerdict[]> {
	const verdicts: WitnessVerdict[] = [];
	for (const witness of witnesses) {
		// ONE WITNESS CANNOT ABORT THE RUN. A restore-day action must always hand
		// back what it did before it stopped.
		try {
			const verdict = await raiseNeededFor(witness);
			if (verdict !== null) verdicts.push(verdict);
		} catch (error) {
			into.skipped.push(skippedLine(witness.sectionTipo, error));
		}
	}
	return verdicts;
}

/**
 * File one verdict: its suspect line, its raise, and — when `apply` — the upsert.
 * `applied` moves only AFTER the upsert resolves; a failed upsert is a `failed`
 * line and the raise stays OWED (RCX-097 review: counted before the write, a
 * failed raise read clean in the post-restore held verdict).
 */
async function fileVerdict(
	verdict: WitnessVerdict,
	samples: ReadonlyMap<string, string>,
	apply: boolean,
	into: ReconcileLists,
): Promise<void> {
	if (verdict.implausible !== null)
		into.suspect.push(suspectLine(verdict, verdict.implausible, samples));
	if (verdict.plausible === null) return;
	const raise: CounterRaise = {
		sectionTipo: verdict.witness.sectionTipo,
		before: verdict.before,
		after: verdict.plausible,
		witness: sampleOf(verdict, verdict.plausible, samples),
	};
	into.raises.push(raise);
	if (!apply) return;
	try {
		if (await applyRaise(raise)) into.raised.push(raise);
		else into.failed.push(`${raise.sectionTipo}: no longer a countable section — nothing written`);
	} catch (error) {
		into.failed.push(skippedLine(raise.sectionTipo, error));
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
	/** Raises OWED (proposed; on apply, applied unless the section is also in `failed`). */
	raises: CounterRaise[];
	/** Raises whose upsert resolved and wrote (always empty on a dry run). */
	raised: CounterRaise[];
	/** `raised.length`. */
	applied: number;
	/** Sections the run could not JUDGE, named rather than silently dropped. */
	skipped: string[];
	/** Raises whose upsert threw or wrote nothing: owed, not applied (each still in `raises`). */
	failed: string[];
	/** Witnesses refused as implausible (past MEDIA_WITNESS_MAX_JUMP or INT4) — never applied. */
	suspect: string[];
	filesScanned: number;
	sectionsWithMedia: number;
}> {
	const root = requireMediaRoot(options.mediaRoot);
	const { witnesses, filesScanned, unreadable } = await scanMediaSectionIds(root);
	const lists: ReconcileLists = { raises: [], skipped: [], suspect: [], failed: [], raised: [] };
	const verdicts = await judgeWitnesses(witnesses.values(), lists);
	const samples = await sampleFilesFor(root, wantedSampleKeys(verdicts));
	for (const verdict of verdicts) await fileVerdict(verdict, samples, options.apply, lists);
	// An unreadable directory is a SKIPPED judgement: drift, held, named.
	for (const dir of unreadable) {
		lists.skipped.push(`media tree ${dir}: unreadable — its files could not be read as evidence`);
	}
	return {
		...lists,
		applied: lists.raised.length,
		filesScanned,
		sectionsWithMedia: witnesses.size,
	};
}

/**
 * The registry shape of this reconcile (core/reconcile/registry.ts, S-10):
 * drift = counters the media tree proves too low PLUS sections holding suspect
 * ids (never applied) PLUS sections or unreadable directories it could not judge
 * (`skipped`; a raise whose
 * upsert failed is already counted — it stays owed in `raises`);
 * applied = the upserts that RESOLVED. So an apply run that leaves anything owed
 * reports drift > applied and the post-restore report HOLDS it for the operator
 * instead of reading clean;
 * apply = the raise-only upsert above. Unscopable — the evidence is the whole
 * media tree.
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
			drift: outcome.raises.length + outcome.suspect.length + outcome.skipped.length,
			applied: outcome.applied,
			unjudged: unjudgedUnits({
				skipped: outcome.skipped,
				suspect: outcome.suspect,
				failed: outcome.failed,
			}),
			detail: outcome,
		};
	},
};

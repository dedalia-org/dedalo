/**
 * The dd_ontology recovery slot is a SAFETY NET, so a rebuild may neither
 * destroy the last good file nor replace it with a damaged one (RCX-296,
 * 2026-11-30):
 *   - GENERATIONS: the file a rebuild replaces is renamed aside
 *     (`<slot>.<stamp>.prev`), the newest RECOVERY_GENERATIONS kept — never
 *     overwritten in place;
 *   - a COUNTS MANIFEST (`<slot>.counts.json`, rows per TLD) is written beside
 *     each built file, and the next build's slice is judged against it:
 *     refused when rows were left out (identifier grammar), when `dd` has no
 *     rows, when a TLD the previous file held is now empty, or when one shrank
 *     below RECOVERY_SHRINK_FLOOR of its previous count (unless the operator
 *     accepts the shrink). A refused build leaves the slot untouched.
 * Before, a build over a damaged ontology answered ok and replaced the ONE slot
 * the offline repair (ontology_recover) swaps back into dd_ontology.
 *
 * DURABILITY (W9 review2 S3-13/14/15): the slot is NEVER absent — the file it
 * replaces is hard-linked aside as the generation, then the built file is
 * renamed over it (one atomic replacement); the manifest is written to THIS
 * session's temp sibling and fsynced BEFORE the slot is touched. The guard never
 * fails OPEN: a missing manifest falls back to the newest generation's, and a
 * present-but-unreadable one refuses (unless the operator accepts the shrink).
 */

import { existsSync, linkSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { copyFile, open, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { sql } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { logError } from '../errors/log.ts';
import { tempPathFor } from '../files/temp_path.ts';

/** Previous recovery files kept beside the live slot. */
export const RECOVERY_GENERATIONS = 3;

/** A TLD may not fall below this fraction of its previous row count without an accepted shrink. */
export const RECOVERY_SHRINK_FLOOR = 0.5;

/** Rows per TLD of one recovery file. */
export type RecoveryCounts = Record<string, number>;

/** The manifest written beside a built recovery file. */
interface RecoveryManifest {
	built: string;
	counts: RecoveryCounts;
}

/** The counts manifest path of a recovery slot. */
export function recoveryManifestPath(slot: string): string {
	return `${slot}.counts.json`;
}

/** Rows per TLD in the materialized slice table. */
export async function sliceCounts(): Promise<RecoveryCounts> {
	const rows = (await sql.unsafe(
		'SELECT tld, count(*)::int AS n FROM "dd_ontology_recovery" GROUP BY tld',
		[],
	)) as { tld: string; n: number }[];
	return Object.fromEntries(rows.map((row) => [row.tld, Number(row.n)]));
}

/** What the next build is judged against. */
export interface PreviousCounts {
	/** Rows per TLD of the file it would replace; null = nothing to judge against. */
	counts: RecoveryCounts | null;
	/** Why a manifest that EXISTS could not be read (a torn write), or null. */
	unreadable: string | null;
}

/** One manifest's counts — or why it cannot be read, carrying the thrown VALUE (never its text). */
async function readManifest(
	path: string,
): Promise<{ counts: RecoveryCounts } | { problem: string; error?: unknown }> {
	try {
		const counts = (JSON.parse(await readFile(path, 'utf8')) as RecoveryManifest).counts;
		if (counts !== null && typeof counts === 'object' && !Array.isArray(counts)) return { counts };
		return { problem: `${path} holds no counts` };
	} catch (error) {
		return { problem: path, error };
	}
}

/**
 * The refusal line's reason for a manifest read that threw (P2-23): the thrown value
 * to the server log, the line keeps the path and an engine reason (a JSON syntax
 * error, else the fs errno) — never the exception's text.
 */
function unreadableProblem(path: string, error: unknown): string {
	logError(new DedaloError('maintenance.action_failed', { cause: error, coordinates: { path } }), {
		subsystem: 'recovery_file',
	});
	const reason =
		error instanceof SyntaxError
			? 'not valid JSON'
			: ((error as NodeJS.ErrnoException).code ?? 'unreadable');
	return `${path}: ${reason} (the cause is in the server log)`;
}

/**
 * The counts the next build is judged against: the slot's manifest; when it is
 * ABSENT (a crash between the publish steps of an older build), the newest
 * generation's; none at all = a first build (or a file from before manifests).
 * A manifest that exists but cannot be read is reported, never read as "none".
 */
export async function previousCounts(slot: string): Promise<PreviousCounts> {
	const own = recoveryManifestPath(slot);
	const candidates = existsSync(own)
		? [own]
		: recoveryGenerations(slot)
				.map((generation) => generation.replace(/\.prev$/, '.counts.json'))
				.filter((path) => existsSync(path))
				.slice(0, 1);
	const [path] = candidates;
	if (path === undefined) return { counts: null, unreadable: null };
	const read = await readManifest(path);
	if ('counts' in read) return { counts: read.counts, unreadable: null };
	const unreadable = read.error === undefined ? read.problem : unreadableProblem(path, read.error);
	return { counts: null, unreadable };
}

/** How the superuser sends the waiver: the panel's own button does not offer it (RDA-1399). */
const ACCEPT_SHRINK_HOW =
	'to rebuild anyway, send this action with options.accept_shrink true from the API test environment panel';

/** The refusal line of an unreadable manifest (waived by an accepted shrink), or null. */
export function unreadableManifestLine(
	previous: PreviousCounts,
	acceptShrink: boolean,
): string | null {
	if (previous.unreadable === null || acceptShrink) return null;
	return `the previous counts manifest cannot be read (${previous.unreadable}) — the shrink guard cannot judge this build (${ACCEPT_SHRINK_HOW})`;
}

/** One TLD's verdict against its previous count, or null when it may be replaced. */
function tldShrinkLine(
	tld: string,
	now: number,
	before: number,
	acceptShrink: boolean,
): string | null {
	if (before <= 0) return null;
	if (now === 0) return `the ${tld} TLD has no rows (the previous recovery file held ${before})`;
	if (acceptShrink || now >= before * RECOVERY_SHRINK_FLOOR) return null;
	return `the ${tld} TLD shrank from ${before} to ${now} rows (${ACCEPT_SHRINK_HOW})`;
}

/** The lines judging the slice on its own: left-out rows, an empty `dd`. */
function ownLines(counts: RecoveryCounts, skipped: number): string[] {
	const lines: string[] = [];
	if (skipped > 0)
		lines.push(`${skipped} row(s) would be left out (run reconcile ontology_identifiers first)`);
	if ((counts.dd ?? 0) === 0) lines.push('the dd TLD has no rows');
	return lines;
}

/** The lines judging the slice against the previous file's counts. */
function previousLines(
	counts: RecoveryCounts,
	previous: RecoveryCounts | null,
	acceptShrink: boolean,
): string[] {
	return Object.entries(previous ?? {})
		.map(([tld, before]) => tldShrinkLine(tld, counts[tld] ?? 0, before, acceptShrink))
		.filter((line): line is string => line !== null);
}

/**
 * Why this slice may NOT replace the recovery file (empty = it may). `skipped`:
 * rows the slice left out (identifier grammar) — a recovery file must carry the
 * whole ontology it is the net of.
 */
export function sliceRefusalLines(
	counts: RecoveryCounts,
	previous: RecoveryCounts | null,
	skipped: number,
	acceptShrink: boolean,
): string[] {
	return [...ownLines(counts, skipped), ...previousLines(counts, previous, acceptShrink)];
}

/** `<slot>.<stamp>.prev` files of a slot, newest first. */
export function recoveryGenerations(slot: string): string[] {
	const dir = dirname(slot);
	if (!existsSync(dir)) return [];
	const prefix = `${basename(slot)}.`;
	return readdirSync(dir)
		.filter((name) => name.startsWith(prefix) && name.endsWith('.prev'))
		.sort()
		.reverse()
		.map((name) => join(dir, name));
}

/** Write `text` and fsync it before returning (async: the door is a served request). */
async function writeDurably(path: string, text: string): Promise<void> {
	const handle = await open(path, 'w');
	try {
		await handle.writeFile(text);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** `<slot>.<mtime stamp>` naming no existing generation (a link never replaces one). */
function freeGenerationName(slot: string): string {
	const stamp = new Date(statSync(slot).mtimeMs).toISOString().replace(/[:.]/g, '-');
	let name = `${slot}.${stamp}`;
	for (let n = 1; existsSync(`${name}.prev`); n++) name = `${slot}.${stamp}_${n}`;
	return name;
}

/** Test seam of publishRecoveryFile (production passes none). */
export interface PublishSeams {
	/** The hard-link primitive (default node:fs linkSync) — a gate makes it fail. */
	link?: (existing: string, aside: string) => void;
}

/**
 * The link(2) failures that say THIS FILESYSTEM cannot hard-link (exFAT/FAT,
 * some SMB/CIFS/FUSE mounts) — never a reason to stop keeping generations.
 */
const NO_HARD_LINK_CODES: ReadonlySet<string> = new Set([
	'EPERM',
	'ENOTSUP',
	'EOPNOTSUPP',
	'EXDEV',
	'ENOSYS',
	'EMLINK',
]);

/**
 * Keep `existing` aside as `aside` while `existing` stays in place: a hard link,
 * or — on a filesystem without link(2) (W9 review3 #14) — a COPY, written to
 * this session's temp sibling, fsynced, then renamed onto the free name. Any
 * other failure is thrown: the publish stops before the slot is touched.
 */
async function keepAside(
	existing: string,
	aside: string,
	link: PublishSeams['link'],
): Promise<void> {
	try {
		(link ?? linkSync)(existing, aside);
		return;
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code !== 'string' || !NO_HARD_LINK_CODES.has(code)) throw error;
	}
	const copy = tempPathFor(aside);
	try {
		await copyFile(existing, copy);
		const handle = await open(copy, 'r+');
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
		renameSync(copy, aside);
	} finally {
		rmSync(copy, { force: true });
	}
}

/**
 * Publish a built file onto the slot, the slot never absent (W9 review2
 * S3-13/14/15):
 *   1. the new manifest is written to THIS session's temp sibling and fsynced
 *      — a failure here leaves the slot and its manifest untouched;
 *   2. the file it replaces (and its manifest) are HARD-LINKED aside as the
 *      newest generation (same directory) — the slot stays in place; where the
 *      filesystem cannot hard-link, COPIED aside (keepAside, W9 review3 #14);
 *   3. the built file is renamed over the slot (one atomic replacement), then
 *      the manifest over the slot's manifest;
 *   4. generations beyond RECOVERY_GENERATIONS are pruned — only now.
 * A crash between 3's two renames leaves the new file judged by the previous
 * manifest next time: stricter, never open. The CALLER fsyncs the directory
 * after (recovery_file.ts — the renames durable).
 */
export async function publishRecoveryFile(
	builtFile: string,
	slot: string,
	counts: RecoveryCounts,
	seams: PublishSeams = {},
): Promise<void> {
	const manifestPath = recoveryManifestPath(slot);
	const manifestTmp = tempPathFor(manifestPath);
	const manifest: RecoveryManifest = { built: new Date().toISOString(), counts };
	try {
		await writeDurably(manifestTmp, `${JSON.stringify(manifest, null, '\t')}\n`);
		if (existsSync(slot)) {
			const generation = freeGenerationName(slot);
			await keepAside(slot, `${generation}.prev`, seams.link);
			if (existsSync(manifestPath))
				await keepAside(manifestPath, `${generation}.counts.json`, seams.link);
		}
		renameSync(builtFile, slot);
		renameSync(manifestTmp, manifestPath);
	} finally {
		rmSync(manifestTmp, { force: true });
	}
	for (const old of recoveryGenerations(slot).slice(RECOVERY_GENERATIONS)) {
		rmSync(old, { force: true });
		rmSync(old.replace(/\.prev$/, '.counts.json'), { force: true });
	}
}

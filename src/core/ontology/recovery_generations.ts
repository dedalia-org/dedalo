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
 */

import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { sql } from '../db/postgres.ts';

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

/** The previous file's counts, or null (first build, or a file from before manifests). */
export async function previousCounts(slot: string): Promise<RecoveryCounts | null> {
	try {
		const manifest = JSON.parse(
			await readFile(recoveryManifestPath(slot), 'utf8'),
		) as RecoveryManifest;
		return manifest.counts !== null && typeof manifest.counts === 'object' ? manifest.counts : null;
	} catch {
		return null;
	}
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
	return `the ${tld} TLD shrank from ${before} to ${now} rows (accept_shrink to rebuild anyway)`;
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

/**
 * Publish a built file onto the slot: the file it replaces (and its manifest)
 * renamed aside as the newest generation, the oldest beyond
 * RECOVERY_GENERATIONS pruned, then the new file and its manifest moved in.
 * The CALLER fsyncs the directory after (recovery_file.ts — the renames durable).
 */
export async function publishRecoveryFile(
	builtFile: string,
	slot: string,
	counts: RecoveryCounts,
): Promise<void> {
	if (existsSync(slot)) {
		const stamp = new Date(statSync(slot).mtimeMs).toISOString().replace(/[:.]/g, '-');
		renameSync(slot, `${slot}.${stamp}.prev`);
		const manifest = recoveryManifestPath(slot);
		if (existsSync(manifest)) renameSync(manifest, `${slot}.${stamp}.counts.json`);
	}
	for (const old of recoveryGenerations(slot).slice(RECOVERY_GENERATIONS)) {
		rmSync(old, { force: true });
		rmSync(old.replace(/\.prev$/, '.counts.json'), { force: true });
	}
	renameSync(builtFile, slot);
	const manifest: RecoveryManifest = { built: new Date().toISOString(), counts };
	const tmp = `${recoveryManifestPath(slot)}.tmp`;
	await writeFile(tmp, `${JSON.stringify(manifest, null, '\t')}\n`);
	await rename(tmp, recoveryManifestPath(slot));
}

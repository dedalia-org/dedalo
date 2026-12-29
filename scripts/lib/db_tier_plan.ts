/**
 * THE DB TIER'S PLAN — which stage runs which test file, each file ONCE.
 *
 * Three stages used to run the same files: the DB-backed tripwires (all of them unit
 * files), the unit tier, and the MariaDB stage's no-contact batch (417 unit and parity
 * files). Measured on GitHub at b30b46cf1d: 2,222 s of a 6,712 s job were repeats, and
 * restore_door_native ran three times. The plan gives every test/unit and
 * test/integration file one home:
 *
 *   mariadb  the files scripts/ci/mariadb_tier.ts runs one by one: its set (every file
 *            that acquires the suite MariaDB, plus test/integration) and the
 *            INSTALL_BOUND_EXEMPT rows, whose floor it judges;
 *   parts    every other file, in N parts balanced by the measured time of each file
 *            (engineering/test_baseline/timings.json). No file here may touch MariaDB: the
 *            unit run is measured for that per bin (scripts/lib/unit_contact.ts).
 *
 * The partition is scripts/test_shard.ts's own, so a census component stays whole and the
 * same tree gives the same parts on every machine: GitHub's db.yml runs each part in its
 * own job and exchanges nothing between them. Imported lazily by the CLIs: its graph
 * reaches the config catalog, which a gate that only reads a baseline must not load.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { classifyTestFile } from '../../test/helpers/test_footprint.ts';
import {
	INSTALL_BOUND_EXEMPT,
	type MariadbTierSet,
	mariadbTierSet,
	realListing,
} from '../ci/mariadb_tier.ts';
import { loadCostModel, partition } from '../test_shard.ts';
import { REPO_ROOT } from './parity_census.ts';
import { tierFiles } from './test_order.ts';

/** The unit tier's roots (scripts/unit_baseline.ts TIER_PATHS; shard_partition_tripwire holds them equal). */
export const UNIT_ROOTS = ['test/unit', 'test/integration'];

export interface DbTierPlan {
	/** The unit run's files, one list per part. */
	parts: string[][];
	/** The unit-tier files the MariaDB stage runs instead. */
	mariadb: string[];
	/** The MariaDB stage's derived set (its parity members and no-contact population too). */
	set: MariadbTierSet;
}

/** The files of the unit tier that the MariaDB stage owns. Pure. */
export function mariadbOwned(
	files: readonly string[],
	set: Pick<MariadbTierSet, 'files'>,
	exempt: Iterable<string> = INSTALL_BOUND_EXEMPT.keys(),
): string[] {
	const owned = new Set([...set.files, ...exempt]);
	return files.filter((file) => owned.has(file));
}

/** Split `files` in `count` parts. Throws rather than return fewer: an empty part would be a green job that ran nothing. */
export function unitParts(files: readonly string[], count: number): string[][] {
	const footprints = new Map(files.map((file) => [file, classifyTestFile(file)] as const));
	const bins = partition(files, count, footprints, loadCostModel(files), true);
	if (bins.length !== count)
		throw new Error(`db_tier_plan: ${files.length} file(s) fill ${bins.length} of ${count} parts`);
	return bins.map((bin) => bin.files);
}

export function dbTierPlan(count: number): DbTierPlan {
	const files = tierFiles(UNIT_ROOTS, REPO_ROOT);
	// The set's own faults are the MariaDB stage's red; the plan needs only its files.
	const { set } = mariadbTierSet(realListing());
	const mariadb = mariadbOwned(files, set);
	const owned = new Set(mariadb);
	return {
		parts: unitParts(
			files.filter((file) => !owned.has(file)),
			count,
		),
		mariadb,
		set,
	};
}

/**
 * Every way a plan can lose or repeat a file. Pure. `files`: the unit tier on disk;
 * `tripwires`: the DB tripwires, which have no stage of their own and so must be in it;
 * `baseline`: the unit baseline's rows. Each check reads only its own files' rows, so a row
 * whose file is gone would be read by none; and a tripwire frozen as a red would pass, which
 * its own stage never allowed. Both are faults here. Null while the baseline is being
 * RECORDED: the recording is what clears them.
 */
export function planFaults(
	plan: Pick<DbTierPlan, 'parts' | 'mariadb'>,
	files: readonly string[],
	tripwires: readonly string[],
	baseline: {
		files: Readonly<Record<string, unknown>>;
		per_file: Readonly<Record<string, unknown>>;
	} | null,
): string[] {
	const homes = new Map<string, number>();
	for (const file of [...plan.parts.flat(), ...plan.mariadb])
		homes.set(file, (homes.get(file) ?? 0) + 1);
	const onDisk = new Set(files);
	const frozen = baseline?.files ?? {};
	const recorded = new Set([...Object.keys(frozen), ...Object.keys(baseline?.per_file ?? {})]);
	return [
		...files.filter((file) => !homes.has(file)).map((file) => `${file}: no stage runs it`),
		...[...homes].filter(([, n]) => n > 1).map(([file, n]) => `${file}: ${n} stages run it`),
		...[...homes.keys()]
			.filter((file) => !onDisk.has(file))
			.map((file) => `${file}: planned, but it is not a unit-tier file`),
		...tripwires
			.filter((file) => !homes.has(file))
			.map((file) => `${file}: a DB tripwire that no stage runs`),
		...tripwires
			.filter((file) => frozen[file] !== undefined)
			.map((file) => `${file}: a DB tripwire frozen as a known red — a tripwire is never one`),
		...[...recorded]
			.filter((file) => !onDisk.has(file))
			.map((file) => `${file}: in the unit baseline, but not on disk — re-record it`),
		...plan.parts.flatMap((part, i) => (part.length === 0 ? [`part ${i + 1}: empty`] : [])),
	];
}

/**
 * Leave the unit-tier files that REPORTED in $DEDALO_CI_DB_RAN_OUT, one per line, when the
 * key is set (db.yml). scripts/ci_parts_total.sh adds the parts' lists up: what ran,
 * not what was planned.
 */
export function noteRan(files: readonly string[]): void {
	const out = process.env.DEDALO_CI_DB_RAN_OUT;
	if (out === undefined || out === '') return;
	const unit = files.filter((file) => UNIT_ROOTS.some((root) => file.startsWith(`${root}/`)));
	mkdirSync(dirname(out), { recursive: true });
	appendFileSync(out, unit.map((file) => `${file}\n`).join(''));
}

/** `M/N` → numbers, or a throw: a mistyped part must never read as "nothing to do". */
export function parsePart(text: string): { part: number; count: number } {
	const match = /^([1-9]\d?)\/([1-9]\d?)$/.exec(text);
	const part = Number(match?.[1]);
	const count = Number(match?.[2]);
	if (match === null || part > count)
		throw new Error(`db_tier_plan: a part is M/N with 1 <= M <= N, got '${text}'`);
	return { part, count };
}

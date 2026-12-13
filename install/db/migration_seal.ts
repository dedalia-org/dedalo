/**
 * THE MIGRATION SEAL (owner ruling C31, 2026-11-13; T1-25 decision 1 (b)).
 *
 * The update process rules that the data model cannot move INSIDE one release
 * triple X.Y.Z (owner ruling 2026-11-11: a same-triple run — beta.7 → beta.8,
 * rc.1 → X.Y.Z — crosses no migration, so an automatic code rollback over it is
 * sound). Until this file that was a convention: `0015_dd_ontology_machine_names.sql`
 * (class `incompatible`, release 7.0.0) shipped between 7.0.0-beta.7 and -beta.8,
 * so a rollback from beta.8 to beta.7 put back a build that did not fit the
 * database. The seal makes the ruling MECHANICAL:
 *
 *   install/db/migrations.sealed.json
 *   { "format": 1, "triples": { "<X.Y.Z>": [ "<incompatible file>", … ] } }
 *
 * A triple is SEALED by the release cut (`bun run changelog release <version>`
 * → sealReleaseTriple): the FIRST build of X.Y.Z (its first prerelease, or the
 * release itself when it had none) freezes the set of `incompatible` migrations
 * the ledger (migrations.lock.json) assigns to that triple. From then on an
 * `incompatible` migration whose `release` names a sealed triple and that is
 * NOT in its seal set is a violation: it must move to the NEXT MINOR (D-4: an
 * incompatible class needs an incompatible release). A `compatible` migration
 * may still join a sealed triple — the previous build runs against it (D-2).
 *
 * 7.0.0 was sealed RETROACTIVELY on 2026-11-13, at beta.8, with the set as it
 * stood (0015 included): the seal law starts there, it does not rewrite the
 * betas that preceded it.
 *
 * AN OWNER RULING may reopen a sealed triple (2026-12-13, E9: v7 is pre-stable,
 * so the log-id widening joins 7.0.0 instead of 7.1.0). It is DATA, not prose:
 * a `rulings` entry names the triple, the exact files it admitted, the date and
 * the ruling. The seal set then carries those files (re-sealed), and the history
 * gate admits an addition to a once-committed set ONLY when a ruling names it
 * ({@link sealHistoryDrift}); a removal is never admitted, and a committed
 * ruling can never be dropped or edited (rulings are append-only). A ruling
 * accepts that a rollback between two builds of that triple crosses the data
 * model — the restore door's confirm_downgrade is then the only guard.
 *
 * Gate: test/unit/migration_content_hash_tripwire.test.ts (every sealed triple
 * holds its incompatible set; every triple with a release directory under
 * changes/ is sealed; the history freeze with its rulings; planted violations).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
	MIGRATION_LEDGER_PATH,
	type MigrationLedger,
	readMigrationLedger,
} from './migration_ledger.ts';

/** The seal file, beside the ledger it freezes. */
export const MIGRATION_SEAL_PATH = resolve(import.meta.dir, 'migrations.sealed.json');

export const MIGRATION_SEAL_FORMAT = 1;

export interface MigrationSeal {
	format: number;
	/** Sealed triple (`X.Y.Z`) → the `incompatible` files frozen at its first build, sorted. */
	triples: Readonly<Record<string, readonly string[]>>;
	/** Owner rulings that admitted files into a sealed triple after its first build (append-only). */
	rulings?: readonly MigrationSealRuling[];
}

/** One owner ruling reopening a sealed triple for exactly `files`. */
export interface MigrationSealRuling {
	triple: string;
	/** The incompatible files this ruling admitted, each in `triples[triple]`. */
	files: readonly string[];
	/** `YYYY-MM-DD`. */
	date: string;
	/** Who ruled and why, in one sentence. */
	ruling: string;
}

const TRIPLE_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** The `X.Y.Z` of a release (`7.0.1`, `7.0.1-beta.2` → `7.0.1`), or null when it names none. */
export function releaseTripleOf(version: string): string | null {
	const match = /^(\d+\.\d+\.\d+)(?:-|$)/.exec(version);
	return match === null ? null : (match[1] as string);
}

/** Read and shape-check the seal; throws naming the file on anything malformed. */
export function readMigrationSeal(path: string = MIGRATION_SEAL_PATH): MigrationSeal {
	const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<MigrationSeal>;
	if (
		parsed.format !== MIGRATION_SEAL_FORMAT ||
		typeof parsed.triples !== 'object' ||
		parsed.triples === null
	) {
		throw new Error(`${path}: not a format-${MIGRATION_SEAL_FORMAT} migration seal`);
	}
	const malformed = Object.entries(parsed.triples).filter(
		([triple, files]) =>
			!TRIPLE_RE.test(triple) ||
			!Array.isArray(files) ||
			files.some((file) => typeof file !== 'string'),
	);
	if (malformed.length > 0) {
		throw new Error(
			`${path}: malformed triples: ${malformed.map(([triple]) => triple).join(', ')}`,
		);
	}
	const seal = parsed as MigrationSeal;
	const badRulings = rulingProblems(seal);
	if (badRulings.length > 0) throw new Error(`${path}: ${badRulings.join('; ')}`);
	return seal;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Why a ruling is malformed or names a file its triple's seal set does not carry. */
export function rulingProblems(seal: MigrationSeal): string[] {
	if (seal.rulings === undefined) return [];
	if (!Array.isArray(seal.rulings)) return ['rulings is not an array'];
	return seal.rulings.flatMap((ruling, index) => rulingProblemsOf(seal, ruling, index));
}

/** Each field a ruling must carry, one predicate apiece. */
const RULING_SHAPE: readonly ((ruling: MigrationSealRuling) => boolean)[] = [
	(ruling) => typeof ruling.triple === 'string',
	(ruling) => Array.isArray(ruling.files) && ruling.files.length > 0,
	(ruling) => typeof ruling.date === 'string' && DATE_RE.test(ruling.date),
	(ruling) => typeof ruling.ruling === 'string' && ruling.ruling.trim() !== '',
];

function isWellFormedRuling(ruling: unknown): ruling is MigrationSealRuling {
	if (typeof ruling !== 'object' || ruling === null) return false;
	return RULING_SHAPE.every((holds) => holds(ruling as MigrationSealRuling));
}

function rulingProblemsOf(
	seal: MigrationSeal,
	ruling: MigrationSealRuling,
	index: number,
): string[] {
	const where = `ruling #${index}`;
	if (!isWellFormedRuling(ruling)) {
		return [`${where}: needs triple, a non-empty files list, a YYYY-MM-DD date and the ruling`];
	}
	const set = seal.triples[ruling.triple] ?? [];
	return ruling.files
		.filter((file) => !set.includes(file))
		.map((file) => `${where}: admits ${file} but the ${ruling.triple} seal set does not carry it`);
}

/** Every file an owner ruling admitted into `triple`. */
export function ruledFiles(seal: MigrationSeal, triple: string): Set<string> {
	return new Set(
		(seal.rulings ?? []).filter((ruling) => ruling.triple === triple).flatMap((r) => r.files),
	);
}

/**
 * THE HISTORY FREEZE, as sentences (empty = holds): `past` is a committed
 * version of the seal, `now` the working tree's. A triple sealed then must be
 * sealed now; nothing may leave its set; a file may join it only when a ruling
 * in `now` admits it; and every ruling committed then must still be in `now`,
 * unchanged (rulings are append-only).
 */
export function sealHistoryDrift(
	past: Partial<MigrationSeal>,
	now: MigrationSeal,
	at: string,
): string[] {
	const drift = Object.entries(past.triples ?? {})
		.map(([triple, files]) => tripleDrift(triple, files, now, at))
		.filter((sentence): sentence is string => sentence !== null);
	return [...drift, ...droppedRulings(past.rulings ?? [], now, at)];
}

/** One committed triple against `now`, or null when it holds. */
function tripleDrift(
	triple: string,
	files: readonly string[],
	now: MigrationSeal,
	at: string,
): string | null {
	const current = now.triples[triple];
	if (current === undefined) return `${triple}: sealed at ${at}, unsealed now`;
	const ruled = ruledFiles(now, triple);
	const removed = files.filter((file) => !current.includes(file));
	const unruled = current.filter((file) => !files.includes(file) && !ruled.has(file));
	if (removed.length === 0 && unruled.length === 0) return null;
	const why =
		removed.length > 0
			? `removed ${removed.join(', ')}`
			: `added without an owner ruling: ${unruled.join(', ')}`;
	return `${triple}: sealed at ${at} as [${files.join(', ')}], now [${current.join(', ')}] — ${why}`;
}

/** A ruling's identity by FIELD — key order and file order are not content. */
function rulingKey(ruling: MigrationSealRuling): string {
	return JSON.stringify([ruling.triple, [...ruling.files].sort(), ruling.date, ruling.ruling]);
}

/** Every ruling committed at `at` that `now` no longer carries, field for field. */
function droppedRulings(
	committed: readonly MigrationSealRuling[],
	now: MigrationSeal,
	at: string,
): string[] {
	const kept = new Set((now.rulings ?? []).map(rulingKey));
	return committed
		.filter((ruling) => !kept.has(rulingKey(ruling)))
		.map(
			(ruling) =>
				`ruling of ${ruling.date} on ${ruling.triple} (committed at ${at}) was dropped or edited`,
		);
}

/** The `incompatible` files the ledger assigns to `triple`, sorted — what a seal of it freezes. */
export function incompatibleFilesOf(ledger: MigrationLedger, triple: string): string[] {
	return Object.entries(ledger.migrations)
		.filter(([, entry]) => entry.class === 'incompatible' && entry.release === triple)
		.map(([file]) => file)
		.sort();
}

/**
 * Every disagreement between the ledger and the seal, as sentences; empty when
 * the seal holds:
 *  - an `incompatible` migration whose release triple is sealed and that is not
 *    in the seal set (it was added after the triple's first build);
 *  - a sealed file the ledger does not carry as `incompatible` of that triple
 *    (the seal names what the ledger no longer says).
 */
export function sealViolations(ledger: MigrationLedger, seal: MigrationSeal): string[] {
	const problems: string[] = [];
	for (const [file, entry] of Object.entries(ledger.migrations)) {
		if (entry.class !== 'incompatible') continue;
		const sealed = seal.triples[entry.release];
		if (sealed === undefined || sealed.includes(file)) continue;
		problems.push(
			`${file}: release ${entry.release} is SEALED (its first build shipped ${sealed.length} incompatible migration(s): ${sealed.join(', ') || 'none'}) — an incompatible migration added after that must move to the next minor (install/db/migration_seal.ts)`,
		);
	}
	for (const [triple, files] of Object.entries(seal.triples)) {
		for (const file of files) {
			const entry = ledger.migrations[file];
			if (entry === undefined || entry.class !== 'incompatible' || entry.release !== triple) {
				problems.push(
					`${file}: sealed under ${triple} but the ledger ${entry === undefined ? 'does not carry it' : `says ${entry.class} / ${entry.release}`} — the seal names a file the ledger no longer frozen there`,
				);
			}
		}
	}
	return problems;
}

/** `seal` with `triple` added (its current incompatible set); unchanged when already sealed. */
export function sealed(
	seal: MigrationSeal,
	ledger: MigrationLedger,
	triple: string,
): MigrationSeal {
	if (seal.triples[triple] !== undefined) return seal;
	const triples = Object.fromEntries(
		[...Object.entries(seal.triples), [triple, incompatibleFilesOf(ledger, triple)]].sort(
			([a], [b]) => compareTriples(a as string, b as string),
		),
	);
	return seal.rulings === undefined
		? { format: seal.format, triples }
		: { format: seal.format, triples, rulings: seal.rulings };
}

function compareTriples(a: string, b: string): number {
	const left = a.split('.').map(Number);
	const right = b.split('.').map(Number);
	for (let i = 0; i < 3; i += 1) {
		const diff = (left[i] as number) - (right[i] as number);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** The seal file's text (tab-indented, trailing newline — the ledger's spelling). */
export function renderMigrationSeal(seal: MigrationSeal): string {
	return `${JSON.stringify(seal, null, '\t')}\n`;
}

/**
 * THE RELEASE CUT'S HOOK: seal `version`'s triple when its first build is being
 * cut (nothing when it is sealed already). Returns what happened, for the cut's
 * transcript. The ledger and the seal are read from disk (the repo's files).
 */
export async function sealReleaseTriple(
	version: string,
	paths: { seal?: string; ledger?: string } = {},
): Promise<{ triple: string; wrote: boolean; files: readonly string[] }> {
	const triple = releaseTripleOf(version);
	if (triple === null) throw new Error(`'${version}' names no X.Y.Z release triple to seal`);
	const sealPath = paths.seal ?? MIGRATION_SEAL_PATH;
	const seal = readMigrationSeal(sealPath);
	if (seal.triples[triple] !== undefined) {
		return { triple, wrote: false, files: seal.triples[triple] as readonly string[] };
	}
	const ledger = await readMigrationLedger(paths.ledger ?? MIGRATION_LEDGER_PATH);
	const next = sealed(seal, ledger, triple);
	writeFileSync(sealPath, renderMigrationSeal(next));
	return { triple, wrote: true, files: next.triples[triple] as readonly string[] };
}

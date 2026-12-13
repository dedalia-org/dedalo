/**
 * ARCHIVE RESTORE — the reconstruction half of the archive door: rebuild the
 * archived sections, from the artifact alone, in a database that need never
 * have held them (audit 2026-08-26 P1-10).
 *
 * ROW-LEVEL, THROUGH THE WRITER HOMES ONLY. A record is re-created with its
 * eleven columns bound as the very text the extraction read
 * (`updateMatrixRecord{rawTextPassthrough}` after `insertMatrixRecordWithExplicitId`
 * has minted the row and raised the counter), so what lands is byte-identical
 * to what was archived — no component save, no conform, no re-shaping. The
 * ontology subtree goes through `upsertDdOntologyNode`; media through the
 * media-root chokepoint (`absoluteFromRelative`), so the test-media guard and
 * the traversal gate apply to an archive exactly as to an upload.
 *
 * THE ONTOLOGY IT WRITES IS NEVER ANOTHER WRITER'S PROJECTION (ONT follow-up
 * 2026-10-21). dd_ontology(tld) is the projection of matrix_ontology(<tld>0)
 * wherever that tld has source records (ontology_state.ts). An archive carries
 * dd_ontology rows WITHOUT their source records, so a row it planted into a
 * SOURCED tld was an orphan (or a clobbered node) its tld's next rebuild — an
 * ontology update, the parser tool, the reconcile — removed or reverted, taking
 * the restored records' definitions with it. So the write (1) takes the
 * projection lock of every tld it writes (dd_ontology.ts
 * lockOntologyProjection: ordered against rebuild / teardown / the per-record
 * and lifecycle doors) and (2) under that lock REFUSES a write into a tld that
 * holds source records — the remedy is the ontology's own door (install or
 * update the tld so it defines the node; the restore then finds it unchanged,
 * or names the conflict). A tld with no source records here is the archive's
 * own: its rows are restored as before. Gate:
 * test/unit/archive_restore_projection_native.test.ts.
 *
 * THE WRITE OBLIGATIONS ARE DECLARED, NOT SKIPPED. A restored row bypasses the
 * component chokepoint by design (it carries every column at once), so — like
 * the duplicate and create doors — it declares the post-write obligations for
 * itself through `afterRecordWrite`: the save event (tool/context caches), the
 * security reaction (a restored users/profiles row is judged like a save), the
 * RAG index event (a restored record must reach the vector store like any
 * other) and the observer cascade (restoredObservation: a birth or a replace,
 * so the records observing a restored one are recomputed). Pinned by
 * write_obligations_tripwire.
 *
 * A USERS ROW IS JUDGED LIKE A SAVE (RC-delta residual, round 4;
 * WC-2026-11-28-username-unique-on-save addendum). The verbatim passthrough
 * never reaches record_write's persist* entries, so the chokepoint's two
 * users-row rules are asked HERE, by the row write itself, with the same
 * exported verdicts: §3l (username_rule.ts assertUsernamesFree — the dd132
 * names each archived row ADDS against its LIVE row, judged on the FINAL image:
 * every row of the section is written first, then every added name's claim
 * lock is taken, sorted, and each is probed against the now-final rows — so a
 * consistent swap or move of names lands, while a restore can make no
 * collision at rest, nor can two rows of one archive) and §3j
 * (root_password_guard.ts refuseRootPasswordWrite — per row, before it lands:
 * an archived row of root, dd128/-1, whose dd133 differs from the live one).
 * Refused with the rule's own typed error (`resource.conflict` /
 * `record.root_password_write_refused`) inside the rows' transaction: no row
 * is written. Gate: test/unit/archive_restore_username_rule_native.test.ts.
 * The same holds for §3i, the image_id stem rules, on EVERY row (RCY-098 —
 * {@link judgeRestoredStems}; gate test/unit/archive_structural_sections_native.test.ts).
 *
 * REFUSES BEFORE IT WRITES. Everything that can be checked is checked first —
 * digests, the structural sections (security sections the operator did not
 * name; logs and ontology source records, never — by the table each resolves
 * to), the media paths
 * that are no record's file, the ontology conflict set, the existing-record set,
 * the media target set, and every locator's resolution — and the refusal names
 * what it found. (One check runs at the head of the ontology transaction instead, under
 * the projection lock and before its first write — the derived-tld refusal
 * above: it must see the destination as the lock orders it — one right after
 * the ontology commit, before any row or file: every media path must be one the
 * media grammar derives for its own archived record, which needs the restored
 * nodes (RCX-185, refuseUnderivedMediaPaths) — and the users-row
 * rules run inside the rows' transaction (§3j per dd128 row, §3l once the
 * section's rows are written), so a refusal there rolls every row back.) Then the
 * ontology and the rows (+ the audit stamp) are written; the
 * media copies follow the commit, since the filesystem cannot join it and a
 * half-copied media tree is repairable by re-running the restore, whereas
 * half-written rows are not. (Ontology and rows are two transactions in that
 * order — see the note at the write.)
 *
 * LOCATORS (DATA-11). An address stored by an archived record must resolve:
 * to an archived record (internal), or to a record the DESTINATION already
 * holds. Neither → refused, unless the caller passes `allowExternal`, in which
 * case the dangling addresses are written as-is and REPORTED. Honest limit,
 * stated here and in the docs: for an address outside the set the restore
 * proves EXISTENCE, not identity — an installation's section_id counter is
 * local, so `zz10/7` in the destination may be a different record than
 * `zz10/7` was in the source. Archive the target sections together and the
 * question does not arise.
 *
 * TIME MACHINE. Each restored record gets ONE whole-record audit row
 * (`tipo = section_tipo`, `lg-nolan`, data = the full column snapshot) — the
 * same shape the delete door stamps — so the restore is visible in the
 * record's history without pretending to be a per-component save.
 *
 * SHAPE OF THIS MODULE. One orchestrator (`restoreArchive`) over small plan /
 * write steps, each capped at complexity 6 by crap_complexity_ratchet.
 */

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { dbTimestamp } from '../db/db_timestamp.ts';
import {
	type DdOntologyRow,
	ddOntologyIdentifierViolations,
	lockOntologyProjection,
	readDdOntologyRow,
	upsertDdOntologyNode,
} from '../db/dd_ontology.ts';
import {
	MATRIX_JSONB_COLUMNS,
	type MatrixJsonbColumn,
	readExistingSectionIds,
	readMatrixRecord,
} from '../db/matrix.ts';
import {
	insertMatrixRecordWithExplicitId,
	lockMatrixRowsForUpdate,
	type MatrixWriteValues,
	SEQUENCE_ID_MATRIX_TABLES,
	updateMatrixRecord,
} from '../db/matrix_write.ts';
import { acquireValueClaimLock, withTransaction } from '../db/postgres.ts';
import { openEpochIfReborn } from '../db/record_generation.ts';
import { recordTimeMachine } from '../db/time_machine.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { MEDIA_DIR_MODE } from '../install/media_tree.ts';
import { deriveSectionMediaPaths } from '../media/file_ops.ts';
import { absoluteFromRelative } from '../media/path.ts';
import { clearOntologyDerivedCaches } from '../ontology/cache_invalidation.ts';
import { tldHasSourceRecords } from '../ontology/ontology_state.ts';
import { getMatrixTableFromTipo } from '../ontology/resolver.ts';
import { getTldFromTipo } from '../ontology/tld.ts';
import type { KeyChange, ObservedDeclaration } from '../section_record/obligation_ledger.ts';
import {
	afterRecordWrite,
	assertColumnStemRules,
	pinCoveredObserverSlots,
	rederiveHiIndex,
	wholeRowCoveredSlots,
} from '../section_record/record_write.ts';
import {
	assertUsernamesFree,
	USERNAME_COMPONENT,
	USERS_SECTION_TIPO,
	usernameItemsOfColumns,
	usernamesOf,
} from '../section_record/username_rule.ts';
import {
	isRootUserRecord,
	ROOT_PASSWORD_COMPONENT,
	refuseRootPasswordWrite,
} from '../security/root_password_guard.ts';
import {
	type ArchiveAddress,
	type ArchiveManifest,
	type ArchiveRecordLine,
	type ArchiveSection,
	addressesOf,
	addressKey,
	archiveFilePath,
	assertSectionsDescribed,
	mediaArchivePath,
	ontologyRowsEqual,
	readArchiveOntology,
	readArchiveRecords,
	readManifest,
	sha256File,
} from './manifest.ts';

export interface RestoreOptions {
	archiveDir: string;
	/** The acting user stamped on the audit rows. */
	userId: number;
	/** Write addresses that resolve nowhere (reported). Default: refuse. */
	allowExternal?: boolean;
	/** A record the destination already holds: refuse (default) or overwrite its columns. */
	onExistingRecord?: 'refuse' | 'overwrite';
	/** An ontology node that exists with a DIFFERENT definition: refuse (default) or overwrite. */
	onOntologyConflict?: 'refuse' | 'overwrite';
	/** A media file that exists with different bytes: refuse (default) or overwrite. */
	onExistingMedia?: 'refuse' | 'overwrite';
	/**
	 * The SECURITY sections (those stored in matrix_users / matrix_profiles —
	 * SECURITY_TABLES) this restore may write, each named by the operator. An
	 * archive carrying one that is not named is refused before anything is
	 * written (RCX-185): a users or profiles row is an account or a grant, never
	 * a side effect of moving records.
	 */
	securitySections?: readonly string[];
	/** Scratch-root seam (gates); production omits it. */
	mediaRoot?: string;
}

export interface RestoreOutcome {
	manifest: ArchiveManifest;
	ontology: { inserted: number; unchanged: number; overwritten: number };
	records: { inserted: number; overwritten: number };
	media: { copied: number; unchanged: number; overwritten: number };
	locators: {
		internal: number;
		resolved_in_destination: number;
		/** Written dangling because `allowExternal` was set. */
		dangling: ArchiveAddress[];
	};
}

/** A refusal: the plan found something; NOTHING was written. */
function refuse(message: string, coordinates: Record<string, string | number> = {}): never {
	throw new DedaloError('archive.refused', {
		message: `archive restore REFUSED: ${message}. Nothing was written.`,
		coordinates,
	});
}

/**
 * VERIFY an archive without touching the database: manifest shape, every file
 * digest, the ontology digest, every records file parseable and of the stated
 * count. The CLI's `verify` and the first step of every restore.
 */
export function verifyArchive(archiveDir: string): ArchiveManifest {
	const manifest = readManifest(archiveDir);
	assertSectionsDescribed(manifest, readArchiveOntology(archiveDir, manifest));
	for (const section of manifest.sections) readArchiveRecords(archiveDir, section);
	return manifest;
}

type RecordsBySection = Map<string, ArchiveRecordLine[]>;

function readAllRecords(archiveDir: string, manifest: ArchiveManifest): RecordsBySection {
	const recordsBySection: RecordsBySection = new Map();
	for (const section of manifest.sections) {
		recordsBySection.set(section.section_tipo, readArchiveRecords(archiveDir, section));
	}
	return recordsBySection;
}

/** The ids the destination holds among `ids` of `tipo` — none when the section resolves to no table. */
async function existingInDestination(tipo: string, ids: number[]): Promise<Set<number>> {
	const table = await getMatrixTableFromTipo(tipo);
	if (table === null) return new Set<number>();
	return readExistingSectionIds(table, tipo, ids);
}

// ── plan: ontology ──────────────────────────────────────────────────────────

interface OntologyPlan {
	insert: DdOntologyRow[];
	overwrite: DdOntologyRow[];
	unchanged: number;
}

async function planOntology(
	subtree: readonly DdOntologyRow[],
	onConflict: RestoreOptions['onOntologyConflict'],
): Promise<OntologyPlan> {
	const plan: OntologyPlan = { insert: [], overwrite: [], unchanged: 0 };
	for (const row of subtree) {
		const existing = await readDdOntologyRow(row.tipo);
		if (existing === null) plan.insert.push(row);
		else if (ontologyRowsEqual(existing, row)) plan.unchanged += 1;
		else if (onConflict === 'overwrite') plan.overwrite.push(row);
		else {
			refuse(
				`ontology node '${row.tipo}' exists in the destination with a different definition (pass onOntologyConflict:'overwrite' to replace it)`,
				{ tipo: row.tipo },
			);
		}
	}
	for (const row of [...plan.insert, ...plan.overwrite]) refuseIdentifierViolations(row);
	return plan;
}

/**
 * SURF-1: a node the restore would WRITE must obey the dd_ontology identifier
 * grammar (db/dd_ontology.ts ddOntologyIdentifierViolations — the same
 * predicate the upsert door and the CHECK constraints state). Refused at PLAN
 * time, so a dry run shows it and nothing is written; the upsert door would
 * refuse it too, but mid-write, after records of earlier sections had landed.
 */
function refuseIdentifierViolations(row: DdOntologyRow): void {
	const violations = ddOntologyIdentifierViolations(row);
	if (violations.length === 0) return;
	const shown = (value: unknown) => (JSON.stringify(value) ?? 'undefined').slice(0, 64);
	refuse(
		`ontology node ${shown(row.tipo)} breaks the dd_ontology identifier grammar — ${violations
			.map((v) => `${v.column} ${shown(v.value)} (${v.reason})`)
			.join('; ')}`,
		{
			tipo: shown(row.tipo),
			violations: violations.map((v) => `${v.column}:${v.reason}`).join(','),
		},
	);
}

// ── write: ontology ─────────────────────────────────────────────────────────

/** The tlds `rows` write into (their projection-lock keys), sorted, unique. */
function writtenTlds(rows: readonly DdOntologyRow[]): string[] {
	const tlds = new Set<string>();
	for (const row of rows) {
		const tld = row.tld ?? getTldFromTipo(row.tipo);
		if (tld !== null && tld !== '') tlds.add(tld);
	}
	return [...tlds].sort();
}

/**
 * Refuse a write into a tld whose nodes this installation DERIVES from source records (see the
 * module header): the archive carries rows, not their sources, so its row would be an orphan or
 * a clobbered node that the tld's next rebuild removes or reverts. Asked UNDER the projection
 * lock, so a tld whose records land concurrently is seen.
 */
async function refuseDerivedTlds(rows: readonly DdOntologyRow[]): Promise<void> {
	for (const tld of writtenTlds(rows)) {
		if (!(await tldHasSourceRecords(tld))) continue;
		const tipos = rows
			.filter((row) => (row.tld ?? getTldFromTipo(row.tipo)) === tld)
			.map((row) => row.tipo);
		refuse(
			`ontology node(s) ${tipos.map((tipo) => `'${tipo}'`).join(', ')} belong to tld '${tld}', whose nodes this installation derives from its source records (${tld}0) — a node the archive planted there would be removed or reverted by the tld's next rebuild, taking the restored records' definitions with it. Install or update the '${tld}' ontology so it defines them, then restore (they are then found unchanged, or named as a conflict)`,
			{ tld, tipo: tipos[0] ?? '' },
		);
	}
}

/**
 * The plan's rows RE-JUDGED under the projection lock. The plan read the destination
 * before the lock, so a node another writer created in between was planned as an
 * INSERT; writing it blindly would overwrite that writer's definition without the
 * operator's consent. Re-read now: still absent → insert; now EQUAL → nothing to
 * write; now DIFFERENT → the same conflict the plan would have named (refused unless
 * `onOntologyConflict:'overwrite'`). A planned overwrite already carries consent.
 */
async function rowsToWrite(
	plan: OntologyPlan,
	onConflict: RestoreOptions['onOntologyConflict'],
): Promise<{ insert: DdOntologyRow[]; overwrite: DdOntologyRow[]; unchanged: number }> {
	const judged = { insert: [] as DdOntologyRow[], overwrite: [...plan.overwrite], unchanged: 0 };
	for (const row of plan.insert) {
		const existing = await readDdOntologyRow(row.tipo);
		if (existing === null) judged.insert.push(row);
		else if (ontologyRowsEqual(existing, row)) judged.unchanged += 1;
		else if (onConflict === 'overwrite') judged.overwrite.push(row);
		else {
			refuse(
				`ontology node '${row.tipo}' was created in the destination with a different definition while the restore was planned (pass onOntologyConflict:'overwrite' to replace it)`,
				{ tipo: row.tipo },
			);
		}
	}
	return judged;
}

/**
 * The ontology write: one transaction, under the written tlds' projection lock (module
 * header), the plan re-judged under it (rowsToWrite). Answers what was actually written.
 */
async function writeOntology(
	plan: OntologyPlan,
	onConflict: RestoreOptions['onOntologyConflict'],
): Promise<RestoreOutcome['ontology']> {
	const planned = [...plan.insert, ...plan.overwrite];
	return withTransaction(async () => {
		await lockOntologyProjection(writtenTlds(planned));
		await refuseDerivedTlds(planned);
		const judged = await rowsToWrite(plan, onConflict);
		for (const row of [...judged.insert, ...judged.overwrite]) await upsertDdOntologyNode(row);
		return {
			inserted: judged.insert.length,
			unchanged: plan.unchanged + judged.unchanged,
			overwritten: judged.overwrite.length,
		};
	});
}

// ── plan: locators ──────────────────────────────────────────────────────────

interface StoredAddress {
	address: ArchiveAddress;
	/** The first archived record seen holding it — named in the refusal. */
	holder: string;
	holders: number;
}

interface LocatorPlan {
	internal: number;
	resolvedInDestination: number;
	dangling: StoredAddress[];
}

function parseColumn(text: string | null | undefined): unknown {
	return text === null || text === undefined ? null : JSON.parse(text);
}

/**
 * One entry per distinct address stored by any archived record, counting its
 * holders — the same census the manifest carries (`references.internal` counts
 * locators, not targets). Walked over `relation` AND `relation_search`.
 */
function storedAddresses(recordsBySection: RecordsBySection): Map<string, StoredAddress> {
	const stored = new Map<string, StoredAddress>();
	for (const [tipo, lines] of recordsBySection) {
		for (const line of lines) {
			const parsed = {
				relation: parseColumn(line.columns.relation),
				relation_search: parseColumn(line.columns.relation_search),
			};
			for (const address of addressesOf(parsed)) {
				const key = addressKey(address);
				const entry = stored.get(key) ?? {
					address,
					holder: `${tipo}/${line.section_id}`,
					holders: 0,
				};
				entry.holders += 1;
				stored.set(key, entry);
			}
		}
	}
	return stored;
}

function archivedIdsOf(recordsBySection: RecordsBySection): Map<string, Set<number>> {
	const archived = new Map<string, Set<number>>();
	for (const [tipo, lines] of recordsBySection) {
		archived.set(tipo, new Set(lines.map((line) => line.section_id)));
	}
	return archived;
}

/** Internal (the target is archived) vs. to-be-checked, grouped by target section. */
function splitInternal(
	stored: Map<string, StoredAddress>,
	archived: Map<string, Set<number>>,
): { internal: number; toCheck: Map<string, StoredAddress[]> } {
	let internal = 0;
	const toCheck = new Map<string, StoredAddress[]>();
	for (const entry of stored.values()) {
		if (archived.get(entry.address.section_tipo)?.has(entry.address.section_id)) {
			internal += entry.holders;
			continue;
		}
		const list = toCheck.get(entry.address.section_tipo) ?? [];
		list.push(entry);
		toCheck.set(entry.address.section_tipo, list);
	}
	return { internal, toCheck };
}

/**
 * Existence in the DESTINATION. A target section's table resolves through the
 * destination ontology as it stands NOW — a section this restore is about to
 * create is already internal, so the pre-write resolution is the right one.
 */
async function planLocators(recordsBySection: RecordsBySection): Promise<LocatorPlan> {
	const { internal, toCheck } = splitInternal(
		storedAddresses(recordsBySection),
		archivedIdsOf(recordsBySection),
	);
	const plan: LocatorPlan = { internal, resolvedInDestination: 0, dangling: [] };
	for (const [tipo, entries] of toCheck) {
		const ids = entries.map((e) => e.address.section_id);
		const present = await existingInDestination(tipo, ids);
		for (const entry of entries) {
			if (present.has(entry.address.section_id)) plan.resolvedInDestination += 1;
			else plan.dangling.push(entry);
		}
	}
	return plan;
}

function refuseDangling(dangling: StoredAddress[], allowExternal: boolean | undefined): void {
	if (dangling.length === 0 || allowExternal === true) return;
	const first = dangling[0] as StoredAddress;
	refuse(
		`${dangling.length} stored locator(s) resolve neither to an archived record nor to a record this database holds — first: ${addressKey(first.address)} held by ${first.holder} (pass allowExternal to write them dangling)`,
		{ unresolved: dangling.length, address: addressKey(first.address), holder: first.holder },
	);
}

// ── plan: media + existing records ──────────────────────────────────────────

interface MediaCopy {
	source: string;
	target: string;
	overwrite: boolean;
}

/**
 * THE STRUCTURAL SECTIONS, judged by the TABLE a section resolves to — never a
 * literal tipo list (RCX-185 class; RCY-309, RCY-353): a virtual of users stores
 * accounts as surely as dd128 does, and `rsc0` lands in
 * matrix_ontology by the `<tld>0` rule before any node lookup. The manifest is
 * untrusted input (engineering/ARCHIVE_FORMAT.md).
 *
 *  - SECURITY tables — accounts (password hashes, profile links) and grants:
 *    written only when the operator names the section (`securitySections`, CLI
 *    `--security-sections`).
 *  - NEVER-RESTORED tables — no option writes them: the LOGS (Activity, the
 *    diffusion log, every own-sequence table: an audit trail is appended by
 *    the engine, never rewritten from an archive) and the ONTOLOGY SOURCE
 *    records (matrix_ontology / _main: `<tld>0` such as `rsc0`, the tld
 *    registry — ontology arrives through its own install / update door, and a
 *    source record planted here would become a live definition at the tld's
 *    next projection).
 *
 * Asked at plan time for every section the destination already resolves, and
 * again after the ontology commit for every section (a node the archive brings
 * resolves only then, and a conflict overwrite may have re-pointed a table) —
 * before any row is written. Gate: test/unit/archive_structural_sections_native.test.ts.
 */
const SECURITY_TABLES: readonly string[] = Object.freeze(['matrix_users', 'matrix_profiles']);

const LOG_REASON = 'a log the engine appends, never rewritten from an archive';
const ONTOLOGY_REASON =
	'ontology source records, which arrive through the ontology install / update door, never as archived records';

/** Table → why no restore writes it. */
const NEVER_RESTORED_TABLES: Readonly<Record<string, string>> = Object.freeze({
	...Object.fromEntries(SEQUENCE_ID_MATRIX_TABLES.map((table) => [table, LOG_REASON])),
	matrix_activity_diffusion: LOG_REASON,
	matrix_ontology: ONTOLOGY_REASON,
	matrix_ontology_main: ONTOLOGY_REASON,
});

/** Why `tipo` (stored in `table`) is not written by this restore — undefined: it is. */
function structuralRefusal(
	table: string,
	tipo: string,
	named: ReadonlySet<string>,
): string | undefined {
	const never = NEVER_RESTORED_TABLES[table];
	if (never !== undefined) {
		return `the archive carries the section '${tipo}', stored in ${table}: ${never} — no option restores it`;
	}
	if (!SECURITY_TABLES.includes(table) || named.has(tipo)) return undefined;
	return `the archive carries the security section '${tipo}' (${table}: accounts and grants) — restored only when named (pass securitySections:['${tipo}'], CLI --security-sections ${tipo})`;
}

/** Refuse every structural section (see above) the destination resolves now, through `refusal`. */
async function refuseStructuralSections(
	manifest: ArchiveManifest,
	options: RestoreOptions,
	refusal: (message: string, coordinates: Record<string, string | number>) => never,
): Promise<void> {
	const named = new Set(options.securitySections ?? []);
	for (const section of manifest.sections) {
		const table = await getMatrixTableFromTipo(section.section_tipo);
		if (table === null) continue;
		const reason = structuralRefusal(table, section.section_tipo, named);
		if (reason !== undefined) refusal(reason, { section_tipo: section.section_tipo, table });
	}
}

/**
 * STRUCTURAL media-path refusal (RCX-185), at plan time, before anything is
 * written. A record's media file always lives in a media-type folder, never at
 * the media root, and never under a dot segment — so a manifest path at the root
 * (the generated web-server rule files) or through a dot segment (the
 * `.publication/` access-control marker store, `.htaccess`, the test-media
 * marker) is no record's file; and a file must be owned by a record the archive
 * carries. The full ownership check needs the restored ontology and runs right
 * after it ({@link refuseUnderivedMediaPaths}).
 */
function refuseUnownedMediaClaims(
	manifest: ArchiveManifest,
	recordsBySection: RecordsBySection,
): void {
	const archived = archivedIdsOf(recordsBySection);
	for (const file of manifest.media.files) {
		const segments = file.path.split('/').filter((segment) => segment !== '');
		if (segments.length < 2 || segments.some((segment) => segment.startsWith('.'))) {
			refuse(
				`media path ${JSON.stringify(file.path)} is no record's file: a media file lives in a media-type folder, never at the media root nor under a dot segment (the access-control marker store, web-server rule files)`,
				{ path: file.path.slice(0, 200) },
			);
		}
		if (!archived.get(file.section_tipo)?.has(file.section_id)) {
			refuse(
				`media path ${JSON.stringify(file.path)} names the owner ${file.section_tipo}/${String(file.section_id)}, which is not a record of this archive`,
				{ path: file.path.slice(0, 200), section_tipo: String(file.section_tipo) },
			);
		}
	}
}

/**
 * THE OWNERSHIP CHECK (RCX-185): every manifest media path must be one the
 * engine's media grammar DERIVES for its own archived record
 * (deriveSectionMediaPaths over that record's media column — the walk the
 * extraction listed it with), resolved against the DESTINATION's ontology. Runs
 * after the ontology commit (the grammar needs the component and section nodes,
 * which may arrive with the archive) and BEFORE any row or file is written.
 */
async function refuseUnderivedMediaPaths(
	manifest: ArchiveManifest,
	recordsBySection: RecordsBySection,
	mediaRoot: string | undefined,
): Promise<void> {
	const derivedByOwner = new Map<string, Set<string>>();
	// One index of the archived lines (never a scan per owner: an archive holds ~10^6 records).
	const lineByOwner = new Map<string, ArchiveRecordLine>();
	for (const [tipo, lines] of recordsBySection) {
		for (const line of lines) lineByOwner.set(`${tipo}/${String(line.section_id)}`, line);
	}
	for (const file of manifest.media.files) {
		const owner = `${file.section_tipo}/${String(file.section_id)}`;
		let derived = derivedByOwner.get(owner);
		if (derived === undefined) {
			derived = await derivedPathsOf(file, lineByOwner.get(owner), mediaRoot);
			derivedByOwner.set(owner, derived);
		}
		if (!derived.has(absoluteFromRelative(file.path, mediaRoot))) {
			refuseAfterOntology(
				`media path ${JSON.stringify(file.path)} is not a path the media grammar derives for its record ${owner}`,
				{ path: file.path.slice(0, 200), owner },
			);
		}
	}
}

/** The derived media paths of one archived record (its own columns as the snapshot). */
async function derivedPathsOf(
	file: { section_tipo: string; section_id: number },
	line: ArchiveRecordLine | undefined,
	mediaRoot: string | undefined,
): Promise<Set<string>> {
	const snapshot = line === undefined ? {} : snapshotOf(line.columns);
	const outcome = await deriveSectionMediaPaths(
		file.section_tipo,
		file.section_id,
		bagOf(snapshot.media) as Record<string, unknown[]>,
		{ mediaRoot, snapshot },
	);
	if (outcome.errors.length > 0) {
		refuseAfterOntology(
			`the media of ${file.section_tipo}/${String(file.section_id)} cannot be derived: ${outcome.errors.join('; ')}`,
			{ section_tipo: file.section_tipo, section_id: file.section_id },
		);
	}
	return new Set(outcome.files);
}

/** A refusal after the ontology commit: no record and no media file was written. */
function refuseAfterOntology(message: string, coordinates: Record<string, string | number>): never {
	throw new DedaloError('archive.refused', {
		message: `archive restore REFUSED: ${message}. No record and no media file was written (the ontology subtree, inert without records, was committed and is re-runnable).`,
		coordinates,
	});
}

function planMedia(
	manifest: ArchiveManifest,
	options: RestoreOptions,
): { copies: MediaCopy[]; unchanged: number } {
	const copies: MediaCopy[] = [];
	let unchanged = 0;
	for (const file of manifest.media.files) {
		const source = archiveFilePath(options.archiveDir, mediaArchivePath(file.path));
		const target = absoluteFromRelative(file.path, options.mediaRoot);
		if (!existsSync(target)) {
			copies.push({ source, target, overwrite: false });
			continue;
		}
		if (sha256File(target) === file.sha256) {
			unchanged += 1;
			continue;
		}
		if (options.onExistingMedia !== 'overwrite') {
			refuse(
				`media file exists with different bytes: ${file.path} (pass onExistingMedia:'overwrite')`,
				{
					path: file.path,
				},
			);
		}
		copies.push({ source, target, overwrite: true });
	}
	return { copies, unchanged };
}

/**
 * Records the destination already holds, per section — resolved BEFORE the
 * ontology write: a section whose node is absent here cannot hold records, and
 * one whose node exists is asked now, so the refusal happens with nothing
 * written rather than inside the transaction.
 */
async function planExistingRecords(
	manifest: ArchiveManifest,
	recordsBySection: RecordsBySection,
	onExistingRecord: RestoreOptions['onExistingRecord'],
): Promise<Map<string, Set<number>>> {
	const existingBySection = new Map<string, Set<number>>();
	for (const section of manifest.sections) {
		const lines = recordsBySection.get(section.section_tipo) ?? [];
		const ids = lines.map((line) => line.section_id);
		const existing = await existingInDestination(section.section_tipo, ids);
		if (existing.size > 0 && onExistingRecord !== 'overwrite') {
			refuse(
				`${existing.size} record(s) of '${section.section_tipo}' already exist in the destination — first: ${section.section_tipo}/${[...existing][0]} (pass onExistingRecord:'overwrite' to replace their columns)`,
				{ section_tipo: section.section_tipo, existing: existing.size },
			);
		}
		existingBySection.set(section.section_tipo, existing);
	}
	return existingBySection;
}

// ── write ───────────────────────────────────────────────────────────────────

/** The whole-record snapshot the audit row carries (the delete door's shape). */
function snapshotOf(columns: Record<MatrixJsonbColumn, string | null>): Record<string, unknown> {
	const snapshot: Record<string, unknown> = {};
	for (const column of MATRIX_JSONB_COLUMNS) snapshot[column] = parseColumn(columns[column]);
	return snapshot;
}

/** The component tipos a restored row carries — the keys of every object-valued column. */
function touchedKeysOf(snapshot: Record<string, unknown>): string[] {
	const keys = new Set<string>();
	for (const value of Object.values(snapshot)) {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
		for (const key of Object.keys(value)) keys.add(key);
	}
	return [...keys];
}

interface RowWriteContext {
	table: string;
	sectionTipo: string;
	existing: Set<number>;
	userId: number;
	timestamp: string;
	outcome: RestoreOutcome;
	/** §3l — the section's username claims, judged once its rows are all written. */
	claims: UsernameClaim[];
}

/** One restored dd128 row's dd132: what it writes and what its live row stored. */
interface UsernameClaim {
	target: { table: string; sectionTipo: string; sectionId: number };
	written: unknown;
	stored: unknown;
}

/**
 * One row: mint it (raises the per-section counter past this id) unless the
 * destination holds it, bind the archived text verbatim — the lossless
 * passthrough —, stamp the audit row, declare the write obligations.
 */
async function writeRecordRow(line: ArchiveRecordLine, ctx: RowWriteContext): Promise<void> {
	const values = verbatimValues(line);
	if (ctx.existing.has(line.section_id)) {
		ctx.outcome.records.overwritten += 1;
	} else {
		await insertMatrixRecordWithExplicitId(ctx.table, ctx.sectionTipo, line.section_id, {});
		// A BIRTH at an explicit id, like every other explicit-id birth door
		// (create_record.ts recordBirthMarker): the address may carry the history
		// of a record that lived and died here — a DIFFERENT record (see LOCATORS
		// above). The epoch puts that generation below the boundary every history
		// reader applies, BEFORE the restore's own audit row, which sits above it.
		// The overwrite branch is the live record itself: no new generation.
		await openEpochIfReborn(ctx.sectionTipo, line.section_id);
		ctx.outcome.records.inserted += 1;
	}
	// THE BEFORE-IMAGE OF AN OVERWRITE IS READ UNDER THE ROW'S WRITER LOCK — every
	// section, not only users (W5 review G): read unlocked, a save committing
	// between the read and the write was absent from the image, so the key it
	// removed was never declared removed and its observers kept the phantom. A
	// birth holds the insert's own lock and has no before-image (null).
	const target = { table: ctx.table, sectionTipo: ctx.sectionTipo, sectionId: line.section_id };
	const live = ctx.existing.has(line.section_id) ? await liveColumnsLocked(target) : null;
	await judgeUsersRow(line, ctx, live ?? {});
	const snapshot = snapshotOf(line.columns);
	await judgeRestoredStems(target, values, snapshot);
	const covered = await restoredCoveredSlots(ctx.sectionTipo, snapshot, live);
	await keepLiveCoveredUnits(values, snapshot, live, covered);
	await updateMatrixRecord(ctx.table, ctx.sectionTipo, line.section_id, values, {
		rawTextPassthrough: true,
	});
	await recordTimeMachine(
		{
			sectionTipo: ctx.sectionTipo,
			sectionId: line.section_id,
			componentTipo: ctx.sectionTipo,
			lang: 'lg-nolan',
			userId: ctx.userId,
			data: snapshot,
		},
		ctx.timestamp,
	);
	await afterRecordWrite(
		{ table: ctx.table, sectionTipo: ctx.sectionTipo, sectionId: line.section_id },
		{
			door: 'restoreArchive',
			touchedKeys: touchedKeysOf(snapshot),
			rag: 'index',
			observed: restoredObservation(snapshot, live, ctx.userId, covered),
		},
	);
}

/**
 * §3i FOR THE ARCHIVED ROW (RCY-098): the image_id stem rules the chokepoint asks
 * every whole-record write (record_write.ts assertColumnStemRules — C20 unique /
 * address claim → `media.stem_in_use`, C22 locked while files exist →
 * `media.stem_locked`), asked of the archived row against the DESTINATION, under
 * the row's lock, before it lands: an archived record cannot claim a live
 * record's media address (the ownership check derives paths from this very
 * stem). A refusal rolls every row back; no media is copied. A stem the law
 * stores trimmed is rebound in its trimmed form (that column alone stops being
 * verbatim); the audit row records what is stored.
 */
async function judgeRestoredStems(
	target: { table: string; sectionTipo: string; sectionId: number },
	values: MatrixWriteValues,
	snapshot: Record<string, unknown>,
): Promise<void> {
	const judged = { ...snapshot } as MatrixWriteValues;
	const columns = await assertColumnStemRules(target, judged, 'restoreArchive');
	for (const column of columns) {
		if (judged[column] === snapshot[column]) continue;
		values[column] = judged[column] ?? null;
		snapshot[column] = judged[column] ?? null;
	}
}

/** The archived row's columns, bound verbatim (the lossless passthrough); absent = SQL NULL. */
function verbatimValues(line: ArchiveRecordLine): MatrixWriteValues {
	const values: MatrixWriteValues = {};
	for (const column of MATRIX_JSONB_COLUMNS) values[column] = line.columns[column] ?? null;
	return values;
}

/**
 * AN OVERWRITE KEEPS THE LIVE COVERED UNITS (W5 review 3 #1) — the chokepoint
 * replace's own law (record_write.ts pinCoveredObserverSlots): the archive's
 * mirror is whoever referenced the record THEN. Bound verbatim, the post-COMMIT
 * recompute read the ARCHIVE bag as `existing`, so its hop announced no removal
 * (live {A,B} -> archive {A}: B stayed in every mirror-of-mirror) and a phantom
 * referencer was served until the drain. Pinned, `existing` is the live unit
 * (main AND frames) and the recompute's hop carries the true drop; the `_hi`
 * index is re-derived with it. In place on `values` (relation + relation_search
 * bound parsed, no longer verbatim) and `snapshot` (the TM row records the bytes
 * stored). A birth has no live unit (null): untouched.
 */
async function keepLiveCoveredUnits(
	values: MatrixWriteValues,
	snapshot: Record<string, unknown>,
	live: Record<string, unknown> | null,
	covered: readonly string[],
): Promise<void> {
	if (live === null || covered.length === 0) return;
	values.relation = snapshot.relation ?? null;
	values.relation_search = snapshot.relation_search ?? null;
	await pinCoveredObserverSlots(values, bagOf(live.relation));
	// THE PAIR (W5 review 4 #1/#2): the `_hi` index is derived from the value in
	// the SAME write — the chokepoint replace re-derives after its pin
	// (persistRecordColumns). Pinned without it, the index stayed the archive's
	// while the value was the live one, and the no-drift recompute never repaired it.
	await rederiveHiIndex(values, live);
	snapshot.relation = values.relation;
	snapshot.relation_search = values.relation_search;
}

/**
 * WHAT A RESTORED ROW CHANGED, for the observer cascade (RCX-052,
 * WC-2026-11-30-archive-restore-observed): the records that observe the restored
 * one — a mirror, an info widget, a copy law in a destination record that is
 * not in the archive — are recomputed exactly as after the Time Machine's
 * whole-record restore. A new row is a BIRTH of the archived columns (verbatim:
 * the restore keeps the archive's own stamps); an overwritten row a REPLACE,
 * each key's before (the live row) against its after (the archive). The row's
 * own bytes stay the archive's: nothing here rewrites them.
 */
function restoredObservation(
	snapshot: Record<string, unknown>,
	live: Record<string, unknown> | null,
	actor: number,
	covered: readonly string[],
): ObservedDeclaration {
	const now = new Date();
	const selfRecompute = [...covered];
	if (live === null) {
		return { kind: 'birth', columns: snapshot, selfRecompute, verbatim: true, actor, now };
	}
	const derived = new Set(covered);
	return {
		kind: 'replace',
		changes: restoredKeyChanges(snapshot, live).filter((change) => !derived.has(change.tipo)),
		selfRecompute,
		actor,
		now,
	};
}

/**
 * THE COVERED OBSERVER SLOTS of a restored row (W5 review H): a mirror is DERIVED
 * state — the archive's copy is whoever referenced the record THEN, and an
 * overwrite's live copy is not the restore's to declare either. Every covered
 * slot either image carries, plus every one the section declares (the
 * chokepoint birth's own set — record_write.ts wholeRowCoveredSlots), is
 * recomputed from truth after COMMIT (selfRecompute) and never declared as an
 * edge: propagated, a phantom referencer would reach the mirror's own observers
 * as truth.
 */
async function restoredCoveredSlots(
	sectionTipo: string,
	snapshot: Record<string, unknown>,
	live: Record<string, unknown> | null,
): Promise<string[]> {
	return wholeRowCoveredSlots(sectionTipo, {
		...bagOf(live?.relation),
		...bagOf(snapshot.relation),
	});
}

/** Every key of every value column, before (live) and after (archive); derived columns skipped. */
function restoredKeyChanges(
	snapshot: Record<string, unknown>,
	live: Record<string, unknown>,
): KeyChange[] {
	const changes: KeyChange[] = [];
	for (const column of MATRIX_JSONB_COLUMNS) {
		if (column === 'relation_search' || column === 'meta' || column === 'data') continue;
		const before = bagOf(live[column]);
		const after = bagOf(snapshot[column]);
		for (const tipo of new Set([...Object.keys(before), ...Object.keys(after)])) {
			changes.push({ column, tipo, before: itemsOf(before[tipo]), after: itemsOf(after[tipo]) });
		}
	}
	return changes;
}

function bagOf(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function itemsOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * The save chokepoint's users-row rules, asked of a restored dd128 row (see A
 * USERS ROW IS JUDGED LIKE A SAVE above). Runs after the row is minted (a birth
 * holds the insert's lock) or locked (an overwrite), before its columns land;
 * the live image is the stored row ({} for a birth). §3j is judged HERE, per
 * row; §3l only RECORDS the claim — the names are judged against the FINAL
 * image once every row of the section is written ({@link assertFinalUsernamesFree}).
 * Every other section: nothing.
 */
async function judgeUsersRow(
	line: ArchiveRecordLine,
	ctx: RowWriteContext,
	live: Record<string, unknown>,
): Promise<void> {
	if (ctx.sectionTipo !== USERS_SECTION_TIPO) return;
	const target = { table: ctx.table, sectionTipo: ctx.sectionTipo, sectionId: line.section_id };
	const image = { string: parseColumn(line.columns.string) };
	// §3j — root's password is never written by a restore (the operator CLI owns it).
	if (isRootUserRecord(target.sectionTipo, target.sectionId)) {
		const changed = passwordOf(image) !== passwordOf(live) ? [ROOT_PASSWORD_COMPONENT] : [];
		refuseRootPasswordWrite(target, changed, 'restoreArchive');
	}
	ctx.claims.push({
		target,
		written: usernameItemsOfColumns(image),
		stored: usernameItemsOfColumns(live),
	});
}

/**
 * §3l on the FINAL image. A per-row verdict judged each row against a
 * half-written section, so a consistent archive that swaps or moves names
 * (5:X/6:Y → 5:Y/6:X) was always refused. Now every row is written first; then
 * the claim lock of every name ANY row adds is taken, sorted, across the whole
 * section (no two restores wait in a cycle — gate U6); then each row's added names are
 * probed by the save rule itself (assertUsernamesFree — its own re-acquire of a
 * held transaction-scoped advisory lock is immediate) against the now-final
 * rows, the claimant excluded. Two rows claiming one name see each other. A
 * refusal rolls the whole transaction back.
 */
async function assertFinalUsernamesFree(claims: readonly UsernameClaim[]): Promise<void> {
	const added = new Set<string>();
	for (const claim of claims) {
		const kept = new Set(usernamesOf(claim.stored));
		for (const name of usernamesOf(claim.written)) if (!kept.has(name)) added.add(name);
	}
	for (const name of [...added].sort()) {
		await acquireValueClaimLock(USERS_SECTION_TIPO, USERNAME_COMPONENT, name);
	}
	for (const claim of claims) {
		await assertUsernamesFree(claim.target, claim.written, claim.stored, 'restoreArchive');
	}
}

/** The stored columns of an overwritten row, read under its writer lock. */
async function liveColumnsLocked(target: {
	table: string;
	sectionTipo: string;
	sectionId: number;
}): Promise<Record<string, unknown>> {
	await lockMatrixRowsForUpdate([target]);
	const record = await readMatrixRecord(target.table, target.sectionTipo, target.sectionId);
	return (record?.columns ?? {}) as Record<string, unknown>;
}

/** dd133 of a columns image as comparable text (absent → 'null'). */
function passwordOf(columns: Record<string, unknown>): string {
	const bag = columns.string as Record<string, unknown> | null | undefined;
	return JSON.stringify(bag?.[ROOT_PASSWORD_COMPONENT] ?? null);
}

/**
 * The table resolves through the destination ontology, which now holds the
 * section node; the manifest's table is the SOURCE's and is compared, not
 * trusted — a section may legitimately store elsewhere here.
 */
async function writeSectionRows(
	section: ArchiveSection,
	lines: ArchiveRecordLine[],
	ctx: Omit<RowWriteContext, 'table' | 'sectionTipo' | 'claims'>,
): Promise<void> {
	const table = await getMatrixTableFromTipo(section.section_tipo);
	if (table === null) {
		refuse(
			`section '${section.section_tipo}' resolves to no matrix table after the ontology restore`,
			{
				section_tipo: section.section_tipo,
			},
		);
	}
	const claims: UsernameClaim[] = [];
	for (const line of lines) {
		await writeRecordRow(line, { ...ctx, table, sectionTipo: section.section_tipo, claims });
	}
	await assertFinalUsernamesFree(claims);
}

function copyMedia(copies: MediaCopy[], outcome: RestoreOutcome): void {
	for (const { source, target, overwrite } of copies) {
		mkdirSync(dirname(target), { recursive: true, mode: MEDIA_DIR_MODE });
		copyFileSync(source, target);
		if (overwrite) outcome.media.overwritten += 1;
		else outcome.media.copied += 1;
	}
}

// ── orchestrator ────────────────────────────────────────────────────────────

export async function restoreArchive(options: RestoreOptions): Promise<RestoreOutcome> {
	const { archiveDir } = options;
	const manifest = verifyArchive(archiveDir);
	const ontology = readArchiveOntology(archiveDir, manifest);
	const recordsBySection = readAllRecords(archiveDir, manifest);

	// ── plan (nothing written yet) ──
	await refuseStructuralSections(manifest, options, refuse);
	refuseUnownedMediaClaims(manifest, recordsBySection);
	const ontologyPlan = await planOntology(ontology.subtree, options.onOntologyConflict);
	const locators = await planLocators(recordsBySection);
	refuseDangling(locators.dangling, options.allowExternal);
	const media = planMedia(manifest, options);
	const existingBySection = await planExistingRecords(
		manifest,
		recordsBySection,
		options.onExistingRecord,
	);

	const outcome: RestoreOutcome = {
		manifest,
		ontology: {
			inserted: ontologyPlan.insert.length,
			unchanged: ontologyPlan.unchanged,
			overwritten: ontologyPlan.overwrite.length,
		},
		records: { inserted: 0, overwritten: 0 },
		media: { copied: 0, unchanged: media.unchanged, overwritten: 0 },
		locators: {
			internal: locators.internal,
			resolved_in_destination: locators.resolvedInDestination,
			dangling: locators.dangling.map((d) => d.address),
		},
	};

	// ── write: ontology, then rows ──
	// TWO transactions, ontology first, and the order is load-bearing: the
	// resolver caches serve COMMITTED state and are invalidated only after a
	// transaction settles (S1-14), so a section node upserted in the same
	// transaction as its rows would still resolve to NO table. The ontology
	// commit is re-runnable (a second pass finds every node 'unchanged'), and
	// definitions without records are inert — the harmful half-state, rows
	// without their definitions, cannot occur.
	outcome.ontology = await writeOntology(ontologyPlan, options.onOntologyConflict);
	await clearOntologyDerivedCaches();
	await refuseStructuralSections(manifest, options, refuseAfterOntology);
	await refuseUnderivedMediaPaths(manifest, recordsBySection, options.mediaRoot);
	const timestamp = dbTimestamp();
	await withTransaction(async () => {
		for (const section of manifest.sections) {
			await writeSectionRows(section, recordsBySection.get(section.section_tipo) ?? [], {
				existing: existingBySection.get(section.section_tipo) ?? new Set<number>(),
				userId: options.userId,
				timestamp,
				outcome,
			});
		}
	});
	await clearOntologyDerivedCaches();

	// ── write: media, after the commit ──
	copyMedia(media.copies, outcome);
	return outcome;
}

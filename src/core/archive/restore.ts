/**
 * ARCHIVE RESTORE — the reconstruction half of the archive door: rebuild the
 * archived sections, from the artifact alone, in a database that need never
 * have held them (audit 2026-08-26 P1-10).
 *
 * ROW-LEVEL, THROUGH THE WRITER HOMES ONLY. A record is re-created with its
 * eleven columns bound as the very text the extraction read
 * (`updateMatrixRecord{rawTextPassthrough}` after `insertMatrixRecordIfAbsent`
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
 * half-copied media tree is repairable by re-running the restore (each file
 * lands whole or not at all — copyMedia, RCZ-212), whereas half-written rows
 * are not. (Ontology and rows are two transactions in that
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
 * record's history without pretending to be a per-component save. An
 * OVERWRITTEN record gets one more just below it: the live row it replaced
 * (RDA-1708), because a value an import or a migration left may have no other
 * trace.
 *
 * SHAPE OF THIS MODULE. One orchestrator (`restoreArchive`) over small plan /
 * write steps, each capped at complexity 6 by crap_complexity_ratchet.
 */

import { existsSync, constants as fsConstants, readdirSync, rmSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
	readMatrixRecordBatch,
	readSectionIdsOfSection,
} from '../db/matrix.ts';
import {
	insertMatrixRecordIfAbsent,
	lockMatrixRowsForUpdate,
	type MatrixWriteValues,
	raiseSectionCounterTo,
	SEQUENCE_ID_MATRIX_TABLES,
	updateMatrixRecord,
} from '../db/matrix_write.ts';
import {
	acquireValueClaimLock,
	isProcessAlive,
	processBootId,
	withTransaction,
} from '../db/postgres.ts';
import { openEpochIfReborn } from '../db/record_generation.ts';
import { recordTimeMachine } from '../db/time_machine.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { DirectoryBarrier, syncCreatedLevels } from '../files/durable.ts';
import { MEDIA_DIR_MODE } from '../install/media_tree.ts';
import { emit } from '../log/emit.ts';
import { writeAtomically } from '../media/atomic.ts';
import { deriveSectionMediaPaths } from '../media/file_ops.ts';
import { assertMediaMounted, createMediaDir } from '../media/mounted_tree.ts';
import { absoluteFromRelative, assertInsideMediaRoot } from '../media/path.ts';
import { clearOntologyDerivedCaches } from '../ontology/cache_invalidation.ts';
import { tldHasSourceRecords } from '../ontology/ontology_state.ts';
import { getMatrixTableFromTipo } from '../ontology/resolver.ts';
import { getTldFromTipo } from '../ontology/tld.ts';
import { flooredItemCounters } from '../section_record/item_counter_floor.ts';
import type { KeyChange, ObservedDeclaration } from '../section_record/obligation_ledger.ts';
import {
	deletePendingTask,
	insertPendingTask,
	type KindTask,
	listPendingTasksOfKind,
	rewritePendingTaskPayload,
} from '../section_record/pending_task_store.ts';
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
	type ArchiveMediaFile,
	type ArchiveRecordLine,
	type ArchiveSection,
	addressesOf,
	addressKey,
	archiveFilePath,
	archiveRecordLines,
	assertSectionsDescribed,
	invalidArchive,
	MANIFEST_FILE,
	mediaArchivePath,
	ontologyRowsEqual,
	readArchiveOntology,
	readManifest,
	sha256File,
} from './manifest.ts';
import {
	type CarriedTally,
	carryTally,
	emptySkippedReferenceTally,
	identityNameOf,
	remapByIdentity,
	rewriteSkippedReferences,
	SKIPPED_SECTION_IDENTITY,
	type SkippedReferenceLedger,
	type SkippedReferences,
	type SkippedReferenceTally,
	skippedReferenceLedger,
	tallyFromCarried,
} from './skipped_references.ts';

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
	/** Rows per transaction of an ordinary section (gate seam); production: RESTORE_CHUNK_ROWS. */
	chunkRows?: number;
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
	/** Where this run took over a run that stopped (its resume marker), or null. */
	resumed: RestoreProgress | null;
	/**
	 * The archived sections this restore did NOT write, by rule ({@link SKIPPED_TABLES}):
	 * the tools registry and the per-install tool configuration. Each named with
	 * its table, record count and why — never silently.
	 */
	skipped: SkippedSection[];
	/**
	 * The locators of restored records into a skipped section (a profile's tool
	 * grants): re-pointed to this installation's record of the same identity, or
	 * dropped — never written by the archive's id (skipped_references.ts). Every
	 * dropped target is LISTED (`dropped_targets`: its archived name, how many
	 * locators named it) and logged once — never silently.
	 */
	skipped_references: SkippedReferenceTally;
}

/** One archived section a restore leaves out (see {@link SKIPPED_TABLES}). */
export interface SkippedSection {
	section_tipo: string;
	table: string;
	records: number;
	reason: string;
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
export async function verifyArchive(archiveDir: string): Promise<ArchiveManifest> {
	const manifest = readManifest(archiveDir);
	assertSectionsDescribed(manifest, readArchiveOntology(archiveDir, manifest));
	await indexArchive(archiveDir, manifest);
	return manifest;
}

/**
 * THE STREAMED ARCHIVE (RCY-308). A records file is never held whole: every
 * pass reads it a line at a time (manifest.ts archiveRecordLines) — the index
 * (which also verifies every line parses and the counts), the locator census,
 * the media ownership check, the write. What a restore keeps across passes is
 * this index — the archived ids, one number per record — and the census's
 * distinct addresses outside the archive.
 */
interface ArchiveIndex {
	/** Per section, the ids in FILE ORDER (a resume marker counts lines of it). */
	ordered: Map<string, number[]>;
	/** Per section, the same ids for membership. */
	sets: Map<string, Set<number>>;
}

async function indexArchive(archiveDir: string, manifest: ArchiveManifest): Promise<ArchiveIndex> {
	const index: ArchiveIndex = { ordered: new Map(), sets: new Map() };
	for (const section of manifest.sections) {
		const ids: number[] = [];
		for await (const line of archiveRecordLines(archiveDir, section)) ids.push(line.section_id);
		index.ordered.set(section.section_tipo, ids);
		index.sets.set(section.section_tipo, new Set(ids));
	}
	return index;
}

/** Every archived line, section by section in manifest order, streamed into `visit`. */
async function eachArchivedLine(
	archiveDir: string,
	manifest: ArchiveManifest,
	visit: (tipo: string, line: ArchiveRecordLine) => void | Promise<void>,
): Promise<void> {
	for (const section of manifest.sections) {
		for await (const line of archiveRecordLines(archiveDir, section)) {
			await visit(section.section_tipo, line);
		}
	}
}

/** Ids per existence probe (one bound array per query, never a section's whole id list). */
const EXISTENCE_PROBE_IDS = 10_000;

/** The ids the destination holds among `ids` of `tipo` — none when the section resolves to no table. */
async function existingInDestination(tipo: string, ids: readonly number[]): Promise<Set<number>> {
	const table = await getMatrixTableFromTipo(tipo);
	const present = new Set<number>();
	if (table === null) return present;
	for (let start = 0; start < ids.length; start += EXISTENCE_PROBE_IDS) {
		const page = ids.slice(start, start + EXISTENCE_PROBE_IDS);
		for (const id of await readExistingSectionIds(table, tipo, page)) present.add(id);
	}
	return present;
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
	/**
	 * Every target section outside the archive's restored set, judged by the
	 * table it resolves to HERE (null: none) — the plan's answer, asked again
	 * after the ontology commit (refuseSkipDrift).
	 */
	targetTables: Map<string, string | null>;
	/** The targets in a SKIPPED table (RCZ-067): their first holder, for the plan's refusal. */
	skippedTargets: Map<string, StoredAddress>;
}

function parseColumn(text: string | null | undefined): unknown {
	return text === null || text === undefined ? null : JSON.parse(text);
}

/** The locator census of one streamed pass: internal locators counted, the rest by distinct address. */
interface LocatorCensus {
	internal: number;
	/** Target section → address key → the stored address and its holders. */
	toCheck: Map<string, Map<string, StoredAddress>>;
}

/**
 * Take one archived line into the census — every address its `relation` AND
 * `relation_search` store (the same census the manifest carries:
 * `references.internal` counts locators, not targets).
 */
function censusLine(
	tipo: string,
	line: ArchiveRecordLine,
	archived: ArchiveIndex['sets'],
	census: LocatorCensus,
): void {
	const parsed = {
		relation: parseColumn(line.columns.relation),
		relation_search: parseColumn(line.columns.relation_search),
	};
	for (const address of addressesOf(parsed)) {
		if (archived.get(address.section_tipo)?.has(address.section_id)) {
			census.internal += 1;
			continue;
		}
		const byKey = census.toCheck.get(address.section_tipo) ?? new Map<string, StoredAddress>();
		census.toCheck.set(address.section_tipo, byKey);
		const key = addressKey(address);
		const entry = byKey.get(key) ?? { address, holder: `${tipo}/${line.section_id}`, holders: 0 };
		entry.holders += 1;
		byKey.set(key, entry);
	}
}

/**
 * Existence in the DESTINATION. A target section's table resolves through the
 * destination ontology as it stands NOW — a section this restore is about to
 * create is already internal, so the pre-write resolution is the right one.
 *
 * A TARGET IN A SKIPPED TABLE IS JUDGED BY WHERE IT POINTS (RCZ-067): a locator
 * whose section resolves HERE to a {@link SKIPPED_TABLES} table (a profile's
 * tool grant → dd1324) is a skipped reference whether or not the archive
 * carries that section — never counted resolved by its id (the archive
 * installation's number), never dangling: re-pointed or dropped at write
 * (planSkippedReferences). Keyed on the archive's own sections, a profile set
 * archived WITHOUT the registry was bound verbatim to whatever tool this
 * installation numbers alike.
 */
async function planLocators(
	archiveDir: string,
	manifest: ArchiveManifest,
	index: ArchiveIndex,
): Promise<LocatorPlan> {
	const census: LocatorCensus = { internal: 0, toCheck: new Map() };
	await eachArchivedLine(archiveDir, manifest, (tipo, line) =>
		censusLine(tipo, line, index.sets, census),
	);
	const plan: LocatorPlan = {
		internal: census.internal,
		resolvedInDestination: 0,
		dangling: [],
		targetTables: new Map(),
		skippedTargets: new Map(),
	};
	for (const [tipo, byKey] of census.toCheck) {
		const entries = [...byKey.values()];
		const table = await getMatrixTableFromTipo(tipo);
		plan.targetTables.set(tipo, table);
		if (isSkippedTable(table)) plan.skippedTargets.set(tipo, entries[0] as StoredAddress);
		else await judgeExistence(tipo, entries, plan);
	}
	return plan;
}

/** True when `table` is one no restore writes and whose locators are re-pointed or dropped. */
function isSkippedTable(table: string | null): boolean {
	return table !== null && SKIPPED_TABLES[table] !== undefined;
}

/** One target section's addresses: resolved here, or dangling. */
async function judgeExistence(
	tipo: string,
	entries: readonly StoredAddress[],
	plan: LocatorPlan,
): Promise<void> {
	const present = await existingInDestination(
		tipo,
		entries.map((e) => e.address.section_id),
	);
	for (const entry of entries) {
		if (present.has(entry.address.section_id)) plan.resolvedInDestination += 1;
		else plan.dangling.push(entry);
	}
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

/**
 * SKIPPED tables — the archive may carry them, and the restore goes on WITHOUT
 * them, even for an admin, naming each section it left out in the outcome
 * (owner ruling 2026-12-13, "never restore them"). matrix_tools holds the tools
 * registry (dd1324 — a DERIVATION of the tools installed on THIS machine, rebuilt
 * from their register.json by the installer, the Register tools widget and the
 * update run) and the per-install tool configuration (dd996 — this
 * installation's own settings, secrets included). Neither is a heritage record:
 * an archived copy describes another installation's tools. Unlike the
 * never-restored tables this is not a refusal — the records an archive moves
 * are restorable without them.
 */
const SKIPPED_TABLES: Readonly<Record<string, string>> = Object.freeze({
	matrix_tools:
		"the tools registry and tool configuration of the archive's installation — this installation's own come from its installed tools (Maintenance → Register tools), never from an archive",
});

/** Archived section tipo → its destination table, for every section a restore skips. */
async function skippedSections(manifest: ArchiveManifest): Promise<Map<string, string>> {
	const skipped = new Map<string, string>();
	for (const section of manifest.sections) {
		const table = await getMatrixTableFromTipo(section.section_tipo);
		if (isSkippedTable(table)) skipped.set(section.section_tipo, table as string);
	}
	return skipped;
}

/**
 * The manifest as the PLAN reads it: no skipped section, no media file a
 * skipped record owns. Never handed to the writers — they keep the manifest's
 * own section indices (the resume marker counts in them) and skip by tipo.
 */
function withoutSkipped(
	manifest: ArchiveManifest,
	skipped: ReadonlyMap<string, string>,
): ArchiveManifest {
	if (skipped.size === 0) return manifest;
	return {
		...manifest,
		sections: manifest.sections.filter((section) => !skipped.has(section.section_tipo)),
		media: {
			...manifest.media,
			files: manifest.media.files.filter((file) => !skipped.has(file.section_tipo)),
		},
	};
}

/** The archive index without the skipped sections (their records are not internal targets). */
function indexWithout(index: ArchiveIndex, skipped: ReadonlyMap<string, string>): ArchiveIndex {
	if (skipped.size === 0) return index;
	const keep = <T>(map: Map<string, T>) => new Map([...map].filter(([tipo]) => !skipped.has(tipo)));
	return { ordered: keep(index.ordered), sets: keep(index.sets) };
}

/**
 * The rewrite map of the locators into skipped sections — every section a
 * restored locator TARGETS in a skipped table (RCZ-067), plus the skipped
 * sections the archive carries: for a section with an identity
 * (SKIPPED_SECTION_IDENTITY), archived id → this installation's id of the record
 * with the same identity; every other skipped section maps nothing (its
 * locators drop). A targeted section WITH an identity that the archive does not
 * carry cannot be re-pointed — the archived ids have no names — and is REFUSED
 * here, at plan time, naming the fix (extract it with the records).
 */
async function planSkippedReferences(
	archiveDir: string,
	manifest: ArchiveManifest,
	skipped: ReadonlyMap<string, string>,
	targets: ReadonlyMap<string, StoredAddress>,
): Promise<SkippedReferences> {
	refuseUncarriedIdentities(skipped, targets);
	const remap = new Map<string, ReadonlyMap<number, number>>();
	const archivedNames = new Map<string, ReadonlyMap<number, string>>();
	for (const [tipo, table] of skipped) {
		const identity = SKIPPED_SECTION_IDENTITY[tipo];
		if (identity === undefined) continue;
		const archived = await archivedIdentities(archiveDir, manifest, tipo, identity);
		archivedNames.set(tipo, archived);
		remap.set(tipo, remapByIdentity(archived, await destinationIdentities(table, tipo, identity)));
	}
	return { sections: new Set([...skipped.keys(), ...targets.keys()]), remap, archivedNames };
}

/** Refuse a targeted skipped section with an identity the archive does not carry (see above). */
function refuseUncarriedIdentities(
	skipped: ReadonlyMap<string, string>,
	targets: ReadonlyMap<string, StoredAddress>,
): void {
	for (const [tipo, first] of targets) {
		if (skipped.has(tipo) || SKIPPED_SECTION_IDENTITY[tipo] === undefined) continue;
		refuse(
			`restored records reference '${tipo}' (first: ${addressKey(first.address)} held by ${first.holder}), a section this restore never writes, but the archive does not carry it: its ids are the archive installation's own numbering and cannot be re-pointed by identity here — extract '${tipo}' together with these sections`,
			{ section_tipo: tipo, address: addressKey(first.address), holder: first.holder },
		);
	}
}

/** Archived id → identity name, for one skipped section's archived lines. */
async function archivedIdentities(
	archiveDir: string,
	manifest: ArchiveManifest,
	tipo: string,
	identity: string,
): Promise<Map<number, string>> {
	const names = new Map<number, string>();
	const only = { ...manifest, sections: manifest.sections.filter((s) => s.section_tipo === tipo) };
	await eachArchivedLine(archiveDir, only, (_tipo, line) => {
		const name = identityNameOf(parseColumn(line.columns.string), identity);
		if (name !== null) names.set(line.section_id, name);
	});
	return names;
}

/** Identity name → id, for this installation's records of one skipped section. */
async function destinationIdentities(
	table: string,
	tipo: string,
	identity: string,
): Promise<Map<string, number>> {
	const ids = await readSectionIdsOfSection(table, tipo);
	const records = await readMatrixRecordBatch(table, tipo, ids);
	const byName = new Map<string, number>();
	for (const [id, record] of records) {
		const name = identityNameOf(record.columns.string, identity);
		if (name !== null && !byName.has(name)) byName.set(name, id);
	}
	return byName;
}

/**
 * Every dropped target of the rows, said once each in the log (the outcome lists
 * them too). `lead` says whose rows they are (a stopped run's committed ones).
 */
function logDroppedReferences(tally: SkippedReferenceTally, lead = ''): void {
	for (const target of tally.dropped_targets) {
		const name = target.name === null ? '' : ` '${target.name}'`;
		console.info(
			`[archive restore] ${lead}dropped ${target.locators} reference(s) to ${target.section_tipo}/${String(target.section_id)}${name} (first held by ${target.first_holder}): this installation has no record of that identity`,
		);
	}
	if (tally.dropped_unlisted > 0) {
		console.info(
			`[archive restore] ${lead}dropped ${tally.dropped_unlisted} more reference(s) to targets past the ${tally.dropped_targets.length} listed`,
		);
	}
}

/** The outcome's report of what was left out, said once in the log too. */
function skippedReport(
	manifest: ArchiveManifest,
	skipped: ReadonlyMap<string, string>,
): SkippedSection[] {
	const report = manifest.sections
		.filter((section) => skipped.has(section.section_tipo))
		.map((section) => {
			const table = skipped.get(section.section_tipo) as string;
			return {
				section_tipo: section.section_tipo,
				table,
				records: section.record_count,
				reason: SKIPPED_TABLES[table] as string,
			};
		});
	for (const entry of report) {
		emit({
			severity: 'info',
			subsystem: 'archive_restore',
			event: 'section_skipped',
			fields: { ...entry },
		});
	}
	return report;
}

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
function refuseUnownedMediaClaims(manifest: ArchiveManifest, archived: ArchiveIndex['sets']): void {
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
	archiveDir: string,
	manifest: ArchiveManifest,
	mediaRoot: string | undefined,
): Promise<void> {
	// Every media owner is an archived record (refuseUnownedMediaClaims), so one
	// streamed pass meets each owner's line exactly once.
	const filesByOwner = new Map<string, ArchiveMediaFile[]>();
	for (const file of manifest.media.files) {
		const owner = `${file.section_tipo}/${String(file.section_id)}`;
		filesByOwner.set(owner, [...(filesByOwner.get(owner) ?? []), file]);
	}
	await eachArchivedLine(archiveDir, manifest, async (tipo, line) => {
		const files = filesByOwner.get(`${tipo}/${String(line.section_id)}`);
		if (files !== undefined) await refuseUnderivedFiles(tipo, line, files, mediaRoot);
	});
}

/** One owner's manifest files, each a path the grammar derives for the owner's archived line. */
async function refuseUnderivedFiles(
	tipo: string,
	line: ArchiveRecordLine,
	files: readonly ArchiveMediaFile[],
	mediaRoot: string | undefined,
): Promise<void> {
	const owner = `${tipo}/${String(line.section_id)}`;
	const derived = await derivedPathsOf(
		{ section_tipo: tipo, section_id: line.section_id },
		line,
		mediaRoot,
	);
	for (const file of files) {
		if (derived.has(absoluteFromRelative(file.path, mediaRoot))) continue;
		refuseAfterOntology(
			`media path ${JSON.stringify(file.path)} is not a path the media grammar derives for its record ${owner}`,
			{ path: file.path.slice(0, 200), owner },
		);
	}
}

/** The derived media paths of one archived record (its own columns as the snapshot). */
async function derivedPathsOf(
	file: { section_tipo: string; section_id: number },
	line: ArchiveRecordLine,
	mediaRoot: string | undefined,
): Promise<Set<string>> {
	const snapshot = snapshotOf(line.columns);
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
	// a file two records own is listed once per owner, and is one file here
	for (const file of new Map(manifest.media.files.map((entry) => [entry.path, entry])).values()) {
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
	// before the ontology and the rows: a restore on an unmounted volume writes nothing
	for (const { target } of copies) assertMediaMounted(target);
	return { copies, unchanged };
}

/**
 * Records the destination already holds, per section — resolved BEFORE the
 * ontology write: a section whose node is absent here cannot hold records, and
 * one whose node exists is asked now, so the refusal happens with nothing
 * written rather than inside a transaction. A resumed run asks only for the
 * lines the stopped run did not commit (its own rows are not "existing"), and
 * REFUSES — whatever onExistingRecord says — a pending id the stopped run did
 * not find existing (RCZ-245): that record was created here while the restore
 * was stopped or running, and the consent the stopped run was given covered the
 * records that existed when IT planned, never a record created since.
 */
async function planExistingRecords(
	manifest: ArchiveManifest,
	index: ArchiveIndex,
	resume: ResumeState | null,
	onExistingRecord: RestoreOptions['onExistingRecord'],
): Promise<Map<string, Set<number>>> {
	const existingBySection = new Map<string, Set<number>>();
	for (const [sectionIndex, section] of manifest.sections.entries()) {
		const tipo = section.section_tipo;
		if (!index.ordered.has(tipo)) continue; // a skipped section
		const pending = pendingIdsOf(index, tipo, sectionIndex, resume?.progress ?? null);
		const existing = await existingInDestination(tipo, pending);
		if (resume !== null) refuseBornSince(tipo, existing, resume.existing);
		if (onExistingRecord !== 'overwrite') refuseExisting(tipo, existing);
		existingBySection.set(tipo, existing);
	}
	return existingBySection;
}

/**
 * THE COMMITTED ROWS ARE ASKED TOO (RDA-1744). The marker counts lines, not records: a
 * row a stopped run committed may have been deleted since, and a resume that trusts the
 * count alone skips it, copies its media and ends well with the record missing. Per
 * section, the ids the marker counts as done that the destination no longer holds — the
 * resumed run writes them again (rewriteLostRows).
 */
async function lostCommittedRows(
	manifest: ArchiveManifest,
	index: ArchiveIndex,
	resume: RestoreProgress | null,
): Promise<Map<string, Set<number>>> {
	const lost = new Map<string, Set<number>>();
	if (resume === null) return lost;
	for (const [sectionIndex, { section_tipo: tipo }] of manifest.sections.entries()) {
		const ids = index.ordered.get(tipo) ?? [];
		const done = ids.slice(0, doneLines(resume, sectionIndex, ids.length));
		const present = await existingInDestination(tipo, done);
		const gone = done.filter((id) => !present.has(id));
		if (gone.length > 0) lost.set(tipo, new Set(gone));
	}
	return lost;
}

/** The archived ids of a section not yet committed (a skipped section: none). */
function pendingIdsOf(
	index: ArchiveIndex,
	tipo: string,
	sectionIndex: number,
	resume: RestoreProgress | null,
): number[] {
	const ids = index.ordered.get(tipo) ?? [];
	return ids.slice(doneLines(resume, sectionIndex, ids.length));
}

/** Records the destination holds, without overwrite consent: refused, naming the first. */
function refuseExisting(tipo: string, existing: ReadonlySet<number>): void {
	if (existing.size === 0) return;
	refuse(
		`${existing.size} record(s) of '${tipo}' already exist in the destination — first: ${tipo}/${[...existing][0]} (pass onExistingRecord:'overwrite' to replace their columns)`,
		{ section_tipo: tipo, existing: existing.size },
	);
}

/** A pending id existing now that the stopped run's plan did not find existing — refused (see above). */
function refuseBornSince(
	tipo: string,
	existing: ReadonlySet<number>,
	planned: ReadonlyMap<string, ReadonlySet<number>>,
): void {
	const known = planned.get(tipo);
	for (const id of existing) {
		if (known?.has(id) !== true) refuseForeignRecord(tipo, id, 'since the stopped restore planned');
	}
}

/**
 * This restore met a record it must not touch. Its marker outlives the run even when
 * no row was committed: `existing` is what remembers which records the consent covered,
 * and without it the next run would plan the new record as an existing one (RDA-945).
 */
class ForeignRecordRefused extends DedaloError {}

/**
 * A record at an archived id that this restore did not plan as existing: it is
 * not the archived record, and no consent covers overwriting it (RCZ-245).
 */
function refuseForeignRecord(tipo: string, id: number, when: string): never {
	throw new ForeignRecordRefused('archive.refused', {
		message: `archive restore REFUSED: record ${tipo}/${id} was created in the destination ${when} — it is not the archived record and is never overwritten by it (whatever onExistingRecord says). Move its content to a new record and delete it, then run the SAME restore again`,
		coordinates: { section_tipo: tipo, section_id: id },
	});
}

/**
 * THE ARCHIVED ID RANGE IS RESERVED BEFORE THE FIRST ROW (RCZ-245). The rows
 * commit in chunks, so the section counter's lock is released between them; a
 * counter-driven create in between took the next id the archive had not written
 * yet, the next chunk's birth met it, and a resume with overwrite consent then
 * replaced the user's new record with the archived one. So each section's counter
 * is raised — one committed, raise-only statement (matrix_write
 * raiseSectionCounterTo: the explicit-id door's own lock, floor and ceiling) — to
 * its highest pending archived id before any row: a create during the run is
 * born above the range. Then the pending ids are asked again: a record that
 * appeared since the plan (the window before the raise, or an explicit-id door)
 * is refused, never overwritten.
 */
async function reserveArchivedIds(
	manifest: ArchiveManifest,
	run: WriteRun,
	index: ArchiveIndex,
): Promise<void> {
	for (const [sectionIndex, section] of manifest.sections.entries()) {
		const tipo = section.section_tipo;
		const pending = pendingIdsOf(index, tipo, sectionIndex, run.resume);
		const highest = pending.reduce((max, id) => Math.max(id, max), 0);
		if (highest < 1) continue;
		await raiseSectionCounterTo(run.tables.get(tipo) as string, tipo, highest);
		const existing = await existingInDestination(tipo, pending);
		refuseBornSince(tipo, existing, run.existingBySection);
	}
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
	/** Locators into skipped sections: re-pointed or dropped before the row is bound. */
	references: SkippedReferences;
	/** Where the rewrite counts and lists what it re-pointed or dropped (the outcome's tally). */
	referenceLedger: SkippedReferenceLedger;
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
async function writeRecordRow(archived: ArchiveRecordLine, ctx: RowWriteContext): Promise<void> {
	// The one column change before binding: a locator into a skipped section
	// (that column alone stops being verbatim — the stem rebind's precedent).
	const line = rewriteSkippedReferences(
		archived,
		ctx.sectionTipo,
		ctx.references,
		ctx.referenceLedger,
	);
	const values = verbatimValues(line);
	if (ctx.existing.has(line.section_id)) {
		ctx.outcome.records.overwritten += 1;
	} else {
		// RCZ-245: an id occupied since the plan is a record this run must not
		// touch — a typed refusal naming it (rolls this chunk back), never a
		// unique violation the resume would turn into an overwrite.
		const born = await insertMatrixRecordIfAbsent(ctx.table, ctx.sectionTipo, line.section_id, {});
		if (!born) refuseForeignRecord(ctx.sectionTipo, line.section_id, 'while this restore ran');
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
	keepLiveItemCounters(values, snapshot, live);
	await updateMatrixRecord(ctx.table, ctx.sectionTipo, line.section_id, values, {
		rawTextPassthrough: true,
	});
	if (live !== null) await recordWholeRow(ctx, line.section_id, live);
	await recordWholeRow(ctx, line.section_id, snapshot);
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

/** One whole-record Time Machine row of the record: the replaced image, then the restored one. */
async function recordWholeRow(
	ctx: RowWriteContext,
	sectionId: number,
	data: Record<string, unknown>,
): Promise<void> {
	const { sectionTipo, userId } = ctx;
	await recordTimeMachine(
		{ sectionTipo, sectionId, componentTipo: sectionTipo, lang: 'lg-nolan', userId, data },
		ctx.timestamp,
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
 * AN OVERWRITE NEVER LOWERS AN ITEM COUNTER (RDA-206, record_write.ts §3n): the row keeps
 * its history, so an archived counter below the live one would hand a retired item's id —
 * and its frames in that history — to a new item. Only a `meta` that must be raised is
 * rebound; otherwise it stays verbatim. A birth has no live row.
 */
function keepLiveItemCounters(
	values: MatrixWriteValues,
	snapshot: Record<string, unknown>,
	live: Record<string, unknown> | null,
): void {
	const meta = flooredItemCounters(snapshot.meta, live?.meta);
	if (meta === null) return;
	values.meta = meta;
	snapshot.meta = meta;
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

// ── write: transactions and the resume marker (RCX-182 ruling (b), RCY-308) ──

/**
 * THE TRANSACTION GRANULARITY (owner ruling 2026-12-10, (b)). One transaction
 * over every row of an archive held row locks and WAL for the whole restore and
 * could not survive a process that died near its end. Now an ORDINARY section
 * commits every RESTORE_CHUNK_ROWS rows, and a SECURITY-table section (accounts,
 * grants — dd128's §3l username rule is judged on the section's FINAL image)
 * commits whole, in one transaction. Each transaction advances the RESUME
 * MARKER in the same commit: a dd1604 Pending task of kind `archive_restore`
 * (pending_task_store.ts, the generic durable store — no new table, no new
 * node), keyed by the manifest's sha256, carrying how many lines of which
 * section are committed. A restore that stops — a refusal inside a chunk (the
 * stem rules, §3l), a crash — leaves the committed chunks and the marker; the
 * SAME archive restored again resumes after them (its own rows are not
 * "existing records"; one deleted since is written again — lostCommittedRows),
 * re-planning everything else — and refusing a pending
 * record that exists now but did not when the FIRST run planned (the marker's
 * `existing`, RCZ-245: see reserveArchivedIds). The marker is deleted when
 * the media copy completes. A marker whose writing process is ALIVE (another
 * restore of the archive is running) refuses the second run.
 */
export const RESTORE_CHUNK_ROWS = 500;

/** The dd1604 kind of a restore's resume marker. */
export const ARCHIVE_RESTORE_KIND = 'archive_restore';

/** How far a restore got: `lines_done` lines of section `section_index` (all before it: whole). */
export interface RestoreProgress {
	section_index: number;
	lines_done: number;
}

/** The marker's payload (a dd1604 record is read back by the section read: addresses and counts only). */
interface MarkerPayload extends RestoreProgress {
	v: 1;
	manifest_sha256: string;
	/**
	 * The skipped-reference tally of every row committed so far (RCZ-260), in
	 * the carried form — so the run that resumes reports the stopped run's drops
	 * with its own. Absent on a marker that recorded none.
	 */
	drops?: CarriedTally;
	/**
	 * The records the FIRST run's plan found existing among the archived ids
	 * (RCZ-245), per section, as id ranges `[from, to]` — kept for the whole life
	 * of the marker: what overwrite consent covers. A resume refuses any other
	 * pending id it finds existing. Absent reads as none.
	 */
	existing?: Record<string, [number, number][]>;
}

/** Where a stopped run got to, what its committed rows did with skipped references, what existed. */
interface ResumeState {
	progress: RestoreProgress;
	drops: SkippedReferenceTally;
	existing: Map<string, Set<number>>;
}

/** Ids as ascending inclusive ranges (archived ids are mostly contiguous: a marker stays small). */
function idRanges(ids: Iterable<number>): [number, number][] {
	const ranges: [number, number][] = [];
	for (const id of [...ids].sort((a, b) => a - b)) {
		const last = ranges.at(-1);
		if (last !== undefined && id === last[1] + 1) last[1] = id;
		else ranges.push([id, id]);
	}
	return ranges;
}

/** A marker's existing ranges read back (stored data: anything malformed is skipped). */
function existingFromRanges(stored: unknown): Map<string, Set<number>> {
	const bySection = new Map<string, Set<number>>();
	if (stored === null || typeof stored !== 'object') return bySection;
	for (const [tipo, ranges] of Object.entries(stored as Record<string, unknown>)) {
		const ids = new Set<number>();
		for (const range of Array.isArray(ranges) ? ranges : []) addRange(ids, range);
		bySection.set(tipo, ids);
	}
	return bySection;
}

/** One `[from, to]` range into `ids` (a malformed one adds nothing). */
function addRange(ids: Set<number>, range: unknown): void {
	if (!Array.isArray(range) || range.length !== 2) return;
	const [from, to] = range as unknown[];
	if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return;
	for (let id = from as number; id <= (to as number); id++) ids.add(id);
}

/** The per-section existing sets as the marker stores them. */
function existingRanges(
	existing: ReadonlyMap<string, ReadonlySet<number>>,
): Record<string, [number, number][]> {
	const out: Record<string, [number, number][]> = {};
	for (const [tipo, ids] of existing) if (ids.size > 0) out[tipo] = idRanges(ids);
	return out;
}

/** Lines of section `sectionIndex` (of `count`) a stopped run committed. */
function doneLines(resume: RestoreProgress | null, sectionIndex: number, count: number): number {
	if (resume === null || sectionIndex > resume.section_index) return 0;
	return sectionIndex < resume.section_index ? count : resume.lines_done;
}

/** The sha256 of the archive's manifest — it names every file's digest, so it names the archive. */
function manifestSha(archiveDir: string): string {
	return sha256File(archiveFilePath(archiveDir, MANIFEST_FILE));
}

/** This archive's marker, if a run left one. */
async function findMarker(sha: string): Promise<KindTask | undefined> {
	const tasks = await listPendingTasksOfKind(ARCHIVE_RESTORE_KIND);
	return tasks.find((task) => (task.payload as Partial<MarkerPayload>)?.manifest_sha256 === sha);
}

/** A marker another LIVE process holds: that restore is running — refused. */
async function refuseLiveMarker(marker: KindTask): Promise<void> {
	if (marker.owner === null || marker.owner === processBootId()) return;
	if (!(await isProcessAlive(marker.owner))) return;
	refuse(
		`a restore of this archive is running in another process (pending task ${marker.sectionId}) — wait for it, or for its process to end, then run again to resume`,
		{ task: marker.sectionId },
	);
}

/** Where a stopped run of this archive got to (refused while that run's process lives), or null. */
async function resumePoint(sha: string): Promise<ResumeState | null> {
	const marker = await findMarker(sha);
	if (marker === undefined) return null;
	await refuseLiveMarker(marker);
	const payload = marker.payload as MarkerPayload;
	return {
		progress: { section_index: payload.section_index, lines_done: payload.lines_done },
		drops: tallyFromCarried(payload.drops),
		existing: existingFromRanges(payload.existing),
	};
}

/** The marker this run advances: the stopped run's (taken over) or a new one — serialized per archive. */
async function claimMarker(
	sha: string,
	manifest: ArchiveManifest,
	userId: number,
	existing: Record<string, [number, number][]>,
): Promise<number> {
	return withTransaction(async () => {
		await acquireValueClaimLock('dd1604', ARCHIVE_RESTORE_KIND, sha);
		const marker = await findMarker(sha);
		if (marker !== undefined) {
			await refuseLiveMarker(marker);
			await rewritePendingTaskPayload(marker.sectionId, marker.payload);
			return marker.sectionId;
		}
		const payload: MarkerPayload = {
			v: 1,
			manifest_sha256: sha,
			section_index: 0,
			lines_done: 0,
			existing,
		};
		return insertPendingTask({
			kind: ARCHIVE_RESTORE_KIND,
			target: { sectionTipo: manifest.sections[0]?.section_tipo ?? 'dd1604', sectionId: 0 },
			payload,
			actor: userId,
			now: new Date(),
		});
	});
}

/** One run's write state. */
interface WriteRun {
	archiveDir: string;
	tables: Map<string, string>;
	/** `existing`: what the FIRST run's plan found existing — carried by every advance (RCZ-245). */
	marker: { taskId: number; sha: string; existing: Record<string, [number, number][]> };
	resume: RestoreProgress | null;
	chunkRows: number;
	row: Omit<RowWriteContext, 'table' | 'sectionTipo' | 'claims' | 'existing'>;
	existingBySection: Map<string, Set<number>>;
	/** Rows a stopped run committed that are gone (lostCommittedRows), per section. */
	lost: ReadonlyMap<string, ReadonlySet<number>>;
	/** Rows this run has COMMITTED (a stopped run with none leaves no marker, a foreign record met aside). */
	committed: number;
	/**
	 * The skipped-reference tally as of the last COMMIT (RCZ-260): what a stopped
	 * run reports — the live tally also holds the drops of a rolled-back chunk.
	 */
	committedDrops: SkippedReferenceTally;
	/** The sections this restore leaves out (SKIPPED_TABLES) — passed over by tipo. */
	skipped: ReadonlyMap<string, string>;
}

/** One section being written. */
interface SectionWrite {
	section: ArchiveSection;
	sectionIndex: number;
	table: string;
	skip: number;
}

/** Advance the marker to `linesDone` lines of the section, inside the ambient (chunk) transaction. */
async function advanceMarker(
	run: WriteRun,
	sectionIndex: number,
	linesDone: number,
): Promise<void> {
	const payload: MarkerPayload = {
		v: 1,
		manifest_sha256: run.marker.sha,
		section_index: sectionIndex,
		lines_done: linesDone,
		drops: carryTally(run.row.outcome.skipped_references),
		existing: run.marker.existing,
	};
	await rewritePendingTaskPayload(run.marker.taskId, payload);
}

/** After a COMMIT: the rows it carried are counted, and their drops become reportable. */
function noteCommitted(run: WriteRun, rows: number): void {
	run.committed += rows;
	run.committedDrops = structuredClone(run.row.outcome.skipped_references);
}

/**
 * Every section's table, resolved through the destination ontology (which now
 * holds the section nodes) BEFORE the first row — so a section that resolves
 * nowhere refuses with no row committed. The manifest's table is the SOURCE's,
 * compared, not trusted.
 */
async function resolveWriteTables(manifest: ArchiveManifest): Promise<Map<string, string>> {
	const tables = new Map<string, string>();
	for (const section of manifest.sections) {
		const table = await getMatrixTableFromTipo(section.section_tipo);
		if (table === null) {
			refuseAfterOntology(
				`section '${section.section_tipo}' resolves to no matrix table after the ontology restore`,
				{ section_tipo: section.section_tipo },
			);
		}
		tables.set(section.section_tipo, table);
	}
	return tables;
}

/** The row context of one section's rows. */
function rowContext(run: WriteRun, write: SectionWrite, claims: UsernameClaim[]): RowWriteContext {
	const tipo = write.section.section_tipo;
	const existing = run.existingBySection.get(tipo) ?? new Set<number>();
	return { ...run.row, table: write.table, sectionTipo: tipo, existing, claims };
}

/** Write every section not yet committed, in manifest order. */
async function writeSections(manifest: ArchiveManifest, run: WriteRun): Promise<void> {
	for (const [sectionIndex, section] of manifest.sections.entries()) {
		if (run.skipped.has(section.section_tipo)) continue;
		const skip = doneLines(run.resume, sectionIndex, section.record_count);
		if (skip >= section.record_count) continue;
		const table = run.tables.get(section.section_tipo) as string;
		const write: SectionWrite = { section, sectionIndex, table, skip };
		if (SECURITY_TABLES.includes(table)) await writeWholeSection(run, write);
		else await writeSectionInChunks(run, write);
	}
}

/**
 * Write again the committed rows that are gone, before the pending ones. The marker does
 * NOT move: it still counts them as done, so a run that stops here finds the ones left the
 * same way. Their reference drops are in the carried tally already: counted aside.
 */
async function rewriteLostRows(manifest: ArchiveManifest, run: WriteRun): Promise<void> {
	const row = {
		...run.row,
		referenceLedger: skippedReferenceLedger(emptySkippedReferenceTally()),
	};
	for (const [sectionIndex, section] of manifest.sections.entries()) {
		const lost = run.lost.get(section.section_tipo);
		if (lost === undefined) continue;
		const table = run.tables.get(section.section_tipo) as string;
		// what the stopped restore had written and is no longer here is written again
		emit({
			severity: 'info',
			subsystem: 'archive_restore',
			event: 'lost_rows_rewritten',
			fields: { section_tipo: section.section_tipo, records: lost.size },
		});
		const write: SectionWrite = { section, sectionIndex, table, skip: 0 };
		await writeLostRowsOf({ ...run, row }, write, lost);
		run.committed += lost.size;
	}
}

/** One section's lost rows, in transactions of `chunkRows` (a security section: one). */
async function writeLostRowsOf(
	run: WriteRun,
	write: SectionWrite,
	lost: ReadonlySet<number>,
): Promise<void> {
	const size = SECURITY_TABLES.includes(write.table) ? lost.size : run.chunkRows;
	const commit = (lines: readonly ArchiveRecordLine[]): Promise<void> =>
		withTransaction(async () => {
			const claims: UsernameClaim[] = [];
			const context = rowContext(run, write, claims);
			for (const line of lines) await writeRecordRow(line, context);
			await assertFinalUsernamesFree(claims);
		});
	let chunk: ArchiveRecordLine[] = [];
	for await (const line of archiveRecordLines(run.archiveDir, write.section, 0)) {
		if (!lost.has(line.section_id)) continue;
		chunk.push(line);
		if (chunk.length < size) continue;
		await commit(chunk);
		chunk = [];
	}
	if (chunk.length > 0) await commit(chunk);
}

/** A security section: every row, the §3l final-image judgment and the marker, ONE transaction. */
async function writeWholeSection(run: WriteRun, write: SectionWrite): Promise<void> {
	await withTransaction(async () => {
		const claims: UsernameClaim[] = [];
		const context = rowContext(run, write, claims);
		for await (const line of archiveRecordLines(run.archiveDir, write.section, write.skip)) {
			await writeRecordRow(line, context);
		}
		await assertFinalUsernamesFree(claims);
		await advanceMarker(run, write.sectionIndex, write.section.record_count);
	});
	noteCommitted(run, write.section.record_count - write.skip);
}

/** An ordinary section: a transaction (rows + marker) per `chunkRows` streamed lines. */
async function writeSectionInChunks(run: WriteRun, write: SectionWrite): Promise<void> {
	let chunk: ArchiveRecordLine[] = [];
	let done = write.skip;
	for await (const line of archiveRecordLines(run.archiveDir, write.section, write.skip)) {
		chunk.push(line);
		if (chunk.length < run.chunkRows) continue;
		done = await commitChunk(run, write, chunk, done);
		chunk = [];
	}
	if (chunk.length > 0) await commitChunk(run, write, chunk, done);
}

/** One chunk's rows and the marker's advance, one transaction; answers the lines now done. */
async function commitChunk(
	run: WriteRun,
	write: SectionWrite,
	chunk: readonly ArchiveRecordLine[],
	done: number,
): Promise<number> {
	await withTransaction(async () => {
		const context = rowContext(run, write, []);
		for (const line of chunk) await writeRecordRow(line, context);
		await advanceMarker(run, write.sectionIndex, done + chunk.length);
	});
	noteCommitted(run, chunk.length);
	return done + chunk.length;
}

/**
 * THE KILLED COPY'S TEMP (review of c295d61a4f): writeAtomically removes its temp
 * on every failure it SEES — a killed process (SIGKILL, OOM, the host stopped)
 * sees none, and the re-run's temp has a new uuid, so a multi-GB partial master
 * stayed beside the target forever, on exactly the disk-full hosts that need the
 * space. Before copying a target, its OWN temp siblings
 * (`<stem>.tmp.<pid>.<uuid><ext>`, core/media/atomic.ts tempSibling) are removed
 * when BOTH hold: the writer pid is not alive on this host, AND the temp has not
 * been written for DEAD_TEMP_AGE_MS. The pid alone is not proof: a writer in
 * another pid namespace (a second container on the same media volume) is
 * invisible to `kill(pid, 0)`, and a copy in flight writes its temp
 * continuously. Scoped to this target's stem and the exact temp grammar — never
 * a directory-wide glob. LIMIT, stated: a temp younger than the age floor stays
 * until a later re-run.
 */
function sweepDeadWriterTemps(target: string): void {
	const dir = dirname(target);
	const name = basename(target);
	const now = Date.now();
	for (const entry of readdirOrEmpty(dir)) {
		const pid = tempSiblingPid(entry, name);
		if (pid === undefined || pidAlive(Number(pid))) continue;
		const path = join(dir, entry);
		if (now - (modifiedAtMs(path) ?? now) >= DEAD_TEMP_AGE_MS) rmSync(path, { force: true });
	}
}

/**
 * The writer pid of `entry` when it is a temp sibling of target `name` — the
 * exact grammar `<stem>.tmp.<pid>.<uuid><ext>` — or undefined. Parsed by
 * string, never a RegExp compiled from the (untrusted) name.
 */
function tempSiblingPid(entry: string, name: string): string | undefined {
	const dot = name.lastIndexOf('.');
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : '';
	const middle = tempSiblingMiddle(entry, `${stem}.tmp.`, ext);
	return middle === undefined ? undefined : pidOfTempMiddle(middle);
}

/** `entry` between `prefix` and `suffix`, or undefined when it is not framed by both. */
function tempSiblingMiddle(entry: string, prefix: string, suffix: string): string | undefined {
	if (entry.length <= prefix.length + suffix.length) return undefined;
	if (!entry.startsWith(prefix) || !entry.endsWith(suffix)) return undefined;
	return entry.slice(prefix.length, entry.length - suffix.length);
}

const TEMP_PID = /^\d+$/;
const TEMP_UUID = /^[0-9a-f-]{36}$/;

/** `<pid>.<uuid>` → the pid; anything else → undefined. */
function pidOfTempMiddle(middle: string): string | undefined {
	const [pid = '', uuid = '', ...rest] = middle.split('.');
	if (rest.length > 0 || !TEMP_PID.test(pid)) return undefined;
	return TEMP_UUID.test(uuid) ? pid : undefined;
}

/** A directory's entries, or none when it cannot be read (gone, not a directory). */
function readdirOrEmpty(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

/** A dead writer's temp is swept only past this long without a write (see sweepDeadWriterTemps). */
const DEAD_TEMP_AGE_MS = 15 * 60 * 1000;

/** The file's last write, or null when it is gone already. */
function modifiedAtMs(path: string): number | null {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return null;
	}
}

/** Is a process with this pid alive on this host? (EPERM: alive, not ours.) */
function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as { code?: string }).code === 'EPERM';
	}
}

/**
 * A MEDIA FILE LANDS WHOLE OR NOT AT ALL (RCZ-212). The rows are committed when
 * the copies run (the records already point at their files), and a copy can stop
 * part-way — ENOSPC on a multi-GB master, the CLI killed. Copied onto the live
 * path, the truncated file was SERVED as the record's media, and the re-run the
 * stop message asks for refused it as "different bytes" (only the blanket
 * --on-existing-media overwrite got past). Now every file is copied to a temp
 * sibling (the media tree's own temp rule — core/media/atomic.ts writeAtomically,
 * which removes the temp on any failure), fsynced, and renamed over the target;
 * the directories whose entries changed are fsynced before the resume marker is
 * deleted (core/files/durable.ts). A target is the old bytes or the archived
 * bytes, never a mix, so a re-run finds it absent (copied) or whole (unchanged).
 */
/**
 * Copy a single archived media file without following symlinks at source or temp
 * destination (SEC7-012): opens source with O_NOFOLLOW, verifies it is a regular
 * file via fstat, writes temp with O_EXCL | O_NOFOLLOW, and fsyncs.
 */
async function openSourceNoFollow(source: string): Promise<Awaited<ReturnType<typeof open>>> {
	try {
		return await open(source, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
			invalidArchive(`media source is a symbolic link: ${basename(source)}`, {
				file: basename(source),
			});
		}
		throw error;
	}
}

async function copyRegularFileNoFollow(source: string, temp: string): Promise<void> {
	const srcFh = await openSourceNoFollow(source);
	try {
		const st = await srcFh.stat();
		if (!st.isFile()) {
			invalidArchive(`media source is not a regular file: ${basename(source)}`, {
				file: basename(source),
			});
		}
		const dstFh = await open(
			temp,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
			0o640,
		);
		try {
			const buf = Buffer.allocUnsafe(64 * 1024);
			let position = 0;
			while (true) {
				const { bytesRead } = await srcFh.read(buf, 0, buf.length, position);
				if (bytesRead === 0) break;
				let written = 0;
				while (written < bytesRead) {
					const out = await dstFh.write(buf, written, bytesRead - written, position + written);
					written += out.bytesWritten;
				}
				position += bytesRead;
			}
			await dstFh.sync();
		} finally {
			await dstFh.close();
		}
	} finally {
		await srcFh.close();
	}
}

async function copyMedia(
	copies: MediaCopy[],
	outcome: RestoreOutcome,
	mediaRoot?: string,
): Promise<void> {
	const barrier = new DirectoryBarrier();
	for (const { source, target, overwrite } of copies) {
		// SEC7-012: re-check realpath confinement before creating dirs or writing.
		assertInsideMediaRoot(target, mediaRoot);
		const dir = dirname(target);
		// asks again: the volume may have gone while the rows were written
		syncCreatedLevels(dir, createMediaDir(dir, { mode: MEDIA_DIR_MODE }), barrier);
		sweepDeadWriterTemps(target);
		await writeAtomically(target, async (temp) => {
			await copyRegularFileNoFollow(source, temp);
		});
		barrier.add(dir);
		if (overwrite) outcome.media.overwritten += 1;
		else outcome.media.copied += 1;
	}
	barrier.flush();
}

// ── orchestrator ────────────────────────────────────────────────────────────

export async function restoreArchive(options: RestoreOptions): Promise<RestoreOutcome> {
	const { archiveDir } = options;
	const manifest = readManifest(archiveDir);
	const ontology = readArchiveOntology(archiveDir, manifest);
	assertSectionsDescribed(manifest, ontology);
	const archivedIndex = await indexArchive(archiveDir, manifest);
	const sha = manifestSha(archiveDir);
	const resumed = await resumePoint(sha);
	const resume = resumed?.progress ?? null;

	// ── plan (nothing written yet) ──
	// The SKIPPED sections (SKIPPED_TABLES: the tools registry and tool
	// configuration) leave the plan here: `planned` is the manifest without them
	// and their media, `index` the archive without their records.
	const skipped = await skippedSections(manifest);
	const planned = withoutSkipped(manifest, skipped);
	const index = indexWithout(archivedIndex, skipped);
	await refuseStructuralSections(planned, options, refuse);
	refuseUnownedMediaClaims(planned, index.sets);
	const ontologyPlan = await planOntology(ontology.subtree, options.onOntologyConflict);
	const locators = await planLocators(archiveDir, planned, index);
	const references = await planSkippedReferences(
		archiveDir,
		manifest,
		skipped,
		locators.skippedTargets,
	);
	refuseDangling(locators.dangling, options.allowExternal);
	const media = planMedia(planned, options);
	const existingBySection = await planExistingRecords(
		manifest,
		index,
		resumed,
		options.onExistingRecord,
	);
	const lost = await lostCommittedRows(manifest, index, resume);
	const outcome = initialOutcome(manifest, ontologyPlan, media.unchanged, locators, resume);
	outcome.skipped = skippedReport(manifest, skipped);
	// RCZ-260: the drops of the rows a stopped run committed are this run's report too.
	if (resumed !== null) outcome.skipped_references = resumed.drops;

	// ── write: ontology, then rows ──
	// The ontology commits FIRST, in its own transaction, and the order is
	// load-bearing: the resolver caches serve COMMITTED state and are
	// invalidated only after a transaction settles (S1-14), so a section node
	// upserted in the same transaction as its rows would still resolve to NO
	// table. The ontology commit is re-runnable (a second pass finds every node
	// 'unchanged'), and definitions without records are inert — the harmful
	// half-state, rows without their definitions, cannot occur. The rows follow
	// in their own transactions (THE TRANSACTION GRANULARITY above).
	outcome.ontology = await writeOntology(ontologyPlan, options.onOntologyConflict);
	await clearOntologyDerivedCaches();
	await refuseSkipDrift(manifest, skipped, locators.targetTables);
	await refuseStructuralSections(planned, options, refuseAfterOntology);
	await refuseUnderivedMediaPaths(archiveDir, planned, options.mediaRoot);
	// RCZ-245: what overwrite consent covers is what the FIRST run's plan found existing.
	const markerExisting = existingRanges(resumed?.existing ?? existingBySection);
	const run: WriteRun = {
		archiveDir,
		tables: await resolveWriteTables(planned),
		marker: {
			taskId: await claimMarker(sha, manifest, options.userId, markerExisting),
			sha,
			existing: markerExisting,
		},
		resume,
		chunkRows: options.chunkRows ?? RESTORE_CHUNK_ROWS,
		row: {
			userId: options.userId,
			timestamp: dbTimestamp(),
			outcome,
			references,
			referenceLedger: skippedReferenceLedger(outcome.skipped_references),
		},
		existingBySection,
		lost,
		committed: 0,
		committedDrops: structuredClone(outcome.skipped_references),
		skipped,
	};
	await reserveArchivedIds(manifest, run, index)
		.then(() => rewriteLostRows(manifest, run))
		.then(() => writeSections(manifest, run))
		.catch((error: unknown) => settleStoppedRun(run, error));
	await clearOntologyDerivedCaches();
	logDroppedReferences(outcome.skipped_references);

	// ── write: media, after the rows; the marker goes with the last file ──
	await copyMedia(media.copies, outcome, options.mediaRoot).catch((error: unknown) => {
		// every record is written and the resume marker stays: the SAME restore copies the files left
		reportDegraded('archive_restore', 'media_copy_stopped', error, {
			marker: `dd1604/${run.marker.taskId}`,
			kind: ARCHIVE_RESTORE_KIND,
			next: 'fix the cause and run the SAME restore again to copy the files left',
		});
		throw error;
	});
	await deletePendingTask(run.marker.taskId);
	return outcome;
}

/**
 * A run that stopped inside the rows. Nothing committed by it, and not itself a
 * resume: its marker records nothing and is deleted — the refusal reads as
 * before (no row written) — unless it met a foreign record (ForeignRecordRefused).
 * Otherwise the committed chunks stay with the marker, said once, loudly, beside
 * the refusal it rethrows.
 */
async function settleStoppedRun(run: WriteRun, error: unknown): Promise<never> {
	const firstRowless = run.committed === 0 && run.resume === null;
	if (firstRowless && !(error instanceof ForeignRecordRefused)) {
		await deletePendingTask(run.marker.taskId);
		throw error;
	}
	console.error(
		`[archive restore] stopped while writing rows after committing ${run.committed} row(s): what is committed stays, and the resume marker (dd1604 Pending task ${run.marker.taskId}, kind archive_restore) records it and the records that existed when this restore was first planned — fix the cause and run the SAME restore again to resume after them.`,
	);
	// RCZ-260: what the committed rows dropped is said now, and carried by the marker.
	logDroppedReferences(run.committedDrops, 'stopped run, committed rows: ');
	throw error;
}

/** The outcome as planned (rows and media copies are counted as they land). */
function initialOutcome(
	manifest: ArchiveManifest,
	ontologyPlan: OntologyPlan,
	mediaUnchanged: number,
	locators: LocatorPlan,
	resumed: RestoreProgress | null,
): RestoreOutcome {
	return {
		manifest,
		ontology: {
			inserted: ontologyPlan.insert.length,
			unchanged: ontologyPlan.unchanged,
			overwritten: ontologyPlan.overwrite.length,
		},
		records: { inserted: 0, overwritten: 0 },
		media: { copied: 0, unchanged: mediaUnchanged, overwritten: 0 },
		locators: {
			internal: locators.internal,
			resolved_in_destination: locators.resolvedInDestination,
			dangling: locators.dangling.map((d) => d.address),
		},
		resumed,
		skipped: [],
		skipped_references: emptySkippedReferenceTally(),
	};
}

/**
 * The skip set, asked again once the archive's ontology is committed: a node it
 * brought (or a conflict overwrite) may have moved a section into or out of a
 * skipped table — an archived section, or a locator TARGET outside the archive
 * (RCZ-067: its references were planned re-pointed / dropped, or bound by id).
 * The plan was made on the first answer, so a different one refuses before any
 * row is written.
 */
async function refuseSkipDrift(
	manifest: ArchiveManifest,
	planned: ReadonlyMap<string, string>,
	targetTables: ReadonlyMap<string, string | null>,
): Promise<void> {
	const now = await skippedSections(manifest);
	const drift = manifest.sections
		.map((section) => section.section_tipo)
		.filter((tipo) => now.get(tipo) !== planned.get(tipo));
	for (const [tipo, table] of targetTables) {
		if (isSkippedTable(table) !== isSkippedTable(await getMatrixTableFromTipo(tipo))) {
			drift.push(tipo);
		}
	}
	if (drift.length > 0) {
		refuseAfterOntology(
			`the archive's ontology moved section(s) ${drift.join(', ')} into or out of a table no restore writes (${Object.keys(SKIPPED_TABLES).join(', ')})`,
			{ section_tipo: drift[0] as string },
		);
	}
}

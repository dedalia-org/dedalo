/**
 * THE ontology7 REPAIR of a `<tld>0` section (tool_ontology_parser repair_tlds;
 * RC deep audit RCX-261, WC-2026-12-06-ontology-source-writes-authored).
 *
 * A node record whose `ontology7` names another tld than its SECTION requires
 * (requiredOntologyTld — ONT-TLD derives it from the section) is misfiled or
 * invisible; the repair rewrites it to the derived value. It used to run as
 * ONE raw `UPDATE … jsonb_set` over the whole section through psql
 * (data_io_import.ts normalizeOntologyTld): no Time Machine row, no author, no
 * save event, no row lock — a concurrent save of one of those records was not
 * ordered against it, and history could neither show nor revert the change.
 *
 * Now each record goes through THE SAVE DOOR (saveComponentData: the ONT-TLD
 * shape rule, the row lock, the modified stamp, the Time Machine row naming the
 * developer, the obligations), one transaction per record:
 *   1. the record is RE-JUDGED under its row lock (a save since the census may
 *      have repaired or emptied it — then nothing is written);
 *   2. the tld's projection lock is taken AFTER the row lock (the engine's one
 *      order: rows, then projection — the save door's lifecycle hook, the
 *      ontology delete and save_order's mirror take them the same way), so a
 *      whole-tld re-derive is ordered against the write.
 *
 * PER-RECORD COMMIT (review fold): the repair is no longer one statement, so
 * it is not all-or-nothing. A record whose save fails is REPORTED and the walk
 * goes on; the caller gets how many records were rewritten (each committed
 * with its own Time Machine row) AND which ones failed, so a report never says
 * "failed" over records it already committed.
 *
 * SCOPE, unchanged from the import's normalization: only rows that ARE nodes (a
 * `string` object carrying a component besides ontology7) and whose declared
 * tld differs. Contentless shells (`tldless` drift) are left for a human.
 * The IMPORT keeps normalizeOntologyTld: an imported package is its own
 * history (no TM row by design, ontology_update.ts importOntologyPackage).
 */

import { lockOntologyProjection } from '../db/dd_ontology.ts';
import { sql, withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import type { Principal } from '../security/permissions.ts';
import { DATA_NOLAN, ONTOLOGY_TLD } from './ontology_tipos.ts';
import { requiredOntologyTld } from './tld.ts';

/** Where every `<tld>0` node record lives. */
const ONTOLOGY_TABLE = 'matrix_ontology';

/**
 * A misfiled NODE: `$1` section, `$2` the required tld, `$3` the ontology7 tipo.
 * Shape-tested ("is this a node"), never `string IS NOT NULL` (normalizeOntologyTld's notes).
 */
const MISFILED_NODE = `section_tipo = $1
	AND jsonb_typeof("string") = 'object'
	AND EXISTS (SELECT 1 FROM jsonb_object_keys("string") AS k(key) WHERE k.key <> $3)
	AND ("string"->$3->0->>'value') IS DISTINCT FROM $2`;

/** What one section's repair did: records rewritten (committed) and the ones whose save failed. */
export interface TldRepairOutcome {
	repaired: number;
	failed: { section_id: number; reason: string }[];
}

/** The save door's signature, as the repair calls it (a seam: the gate forces one failure). */
export type RepairSave = (
	args: Parameters<typeof import('../section/record/save_component.ts').saveComponentData>[0],
) => Promise<{ ok: boolean; message?: string }>;

/** Repair every misfiled node record of `sectionTipo` — each committed alone, failures reported, never fatal. */
export async function repairOntologyTldRecords(
	sectionTipo: string,
	principal: Principal,
	save?: RepairSave,
): Promise<TldRepairOutcome> {
	const outcome: TldRepairOutcome = { repaired: 0, failed: [] };
	const tld = requiredOntologyTld(sectionTipo);
	if (tld === null) return outcome;
	for (const sectionId of await misfiledNodeIds(sectionTipo, tld)) {
		try {
			if (await repairOne(sectionTipo, sectionId, tld, principal, save)) outcome.repaired++;
		} catch (error) {
			// The CODE only (error_taxonomy A6: no raw exception text into a payload);
			// the full message goes to the server log.
			console.error(`[tld_repair] ${sectionTipo}/${sectionId} not repaired:`, error);
			outcome.failed.push({
				section_id: sectionId,
				reason: error instanceof DedaloError ? error.code : 'internal.unexpected',
			});
		}
	}
	return outcome;
}

/** The census: the misfiled node records, by id (re-judged one by one under their locks). */
async function misfiledNodeIds(sectionTipo: string, tld: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${ONTOLOGY_TABLE}" WHERE ${MISFILED_NODE} ORDER BY section_id`,
		[sectionTipo, tld, ONTOLOGY_TLD],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** One record: re-judged under its row lock, then the projection lock, then the save door. */
async function repairOne(
	sectionTipo: string,
	sectionId: number,
	tld: string,
	principal: Principal,
	save: RepairSave | undefined,
): Promise<boolean> {
	return withTransaction(async () => {
		const still = (await sql.unsafe(
			`SELECT 1 FROM "${ONTOLOGY_TABLE}" WHERE ${MISFILED_NODE} AND section_id = $4 FOR NO KEY UPDATE`,
			[sectionTipo, tld, ONTOLOGY_TLD, sectionId],
		)) as unknown[];
		if (still.length === 0) return false;
		await lockOntologyProjection([tld]);
		// CONVENTIONS §2 rationale 1 (cycle): the save door reaches the ontology layer.
		const args = {
			componentTipo: ONTOLOGY_TLD,
			sectionTipo,
			sectionId,
			lang: DATA_NOLAN,
			changedData: [{ action: 'set_data' as const, value: [{ lang: DATA_NOLAN, value: tld }] }],
			userId: principal.userId,
			principal,
		};
		const saved =
			save !== undefined
				? await save(args)
				: await (await import('../section/record/save_component.ts')).saveComponentData(args);
		if (!saved.ok) {
			throw new DedaloError('record.save_failed', {
				message: `repair_tlds: ${sectionTipo}/${sectionId} ${ONTOLOGY_TLD} not saved — ${saved.message}`,
				coordinates: { section_tipo: sectionTipo, section_id: sectionId, tipo: ONTOLOGY_TLD },
			});
		}
		return true;
	});
}

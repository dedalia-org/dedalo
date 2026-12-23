/**
 * WHO MAY READ A FRAME — its main's reader (SEC7-095, RDA-133/135/226).
 *
 * A component_dataframe slot stores the frames of every main that uses it, side by
 * side. A frame says something about ONE item of its main (its target, the id_key of the
 * item), so a reader who may not read the main may not read the frame, whatever they hold
 * on the slot. One rule for every door that reads the slot itself: the direct get_data
 * (paired and whole), the slot as a column of a section read, the slot as a column of the
 * Time Machine list, whose row carries the frames of its main as of that moment, and the
 * stored bag as the raw doors serve it (read_raw, the raw record view — RDA-183).
 *
 * THE MAIN IS JUDGED WHERE IT LIVES. Grants are keyed (section, component). A main usually
 * is a component of the section that stores the frame; a SIBLING-ANCHORED slot keeps its
 * frames on another section's record at the same id (stored_members.ts mainAnchorsSlotOn),
 * and there the pair (frame section, main) has no grant for anybody.
 */

import type { MatrixRecord } from '../db/matrix.ts';
import {
	getContainingSectionTipo,
	getModelByTipo,
	tipoInSectionContainment,
} from '../ontology/resolver.ts';
import { readComponentItems } from '../resolve/component_data.ts';
import { cloneRecord, injectComponentData } from '../section_record/index.ts';
import { getRecordComponentPermission, type Principal } from '../security/permissions.ts';

const SLOT_MODEL = 'component_dataframe';

/** The section whose grant answers for `mainTipo` when its frames sit on `frameSection`. */
async function sectionOfFrameMain(
	mainTipo: string,
	slotTipo: string,
	frameSection: string,
): Promise<string> {
	if (await tipoInSectionContainment(mainTipo, frameSection)) return frameSection;
	// Dynamic: the member module reaches the relation and time machine modules.
	const { mainAnchorsSlotOn } = await import('../section/record/stored_members.ts');
	if (!(await mainAnchorsSlotOn(mainTipo, slotTipo, frameSection))) return frameSection;
	return (await getContainingSectionTipo(mainTipo)) ?? frameSection;
}

/** The principal's level on the main of a frame stored on `frameSection`/`recordId`. */
export async function frameMainLevel(
	principal: Principal,
	frame: { section: string; slotTipo: string; recordId: number | string | null },
	mainTipo: string,
): Promise<number> {
	return getRecordComponentPermission(
		principal,
		await sectionOfFrameMain(mainTipo, frame.slotTipo, frame.section),
		mainTipo,
		frame.recordId,
	);
}

/**
 * The record with a slot's bag narrowed to the frames whose main the principal may read
 * (a CLONE when anything is withheld: the record is shared). A frame naming no main is
 * attributable to no component, so it is withheld too. `section`/`recordId` address the
 * record the bag belongs to (a Time Machine cell's subject, not its dd15 row). No
 * principal = an internal read, unfiltered; a global admin reads every main.
 */
export async function withReadableFrames(
	record: MatrixRecord,
	frame: { section: string; slotTipo: string; recordId: number | string | null },
	principal: Principal | undefined,
): Promise<MatrixRecord> {
	const entries = readComponentItems(record, frame.slotTipo, SLOT_MODEL) ?? [];
	const kept = await readableFrames(entries, frame, principal);
	if (kept.length === entries.length) return record;
	const narrowed = cloneRecord(record);
	injectComponentData(narrowed, frame.slotTipo, SLOT_MODEL, kept);
	return narrowed;
}

/** The frames of one slot's stored bag whose main the principal may read, in order. */
async function readableFrames(
	entries: readonly unknown[],
	frame: { section: string; slotTipo: string; recordId: number | string | null },
	principal: Principal | undefined,
): Promise<readonly unknown[]> {
	if (principal === undefined || principal.isGlobalAdmin) return entries;
	const readable = new Set<unknown>();
	const mains = new Set(entries.map(mainOfFrame).filter((main) => typeof main === 'string'));
	for (const main of mains) {
		if ((await frameMainLevel(principal, frame, main)) >= 1) readable.add(main);
	}
	return entries.filter((entry) => readable.has(mainOfFrame(entry)));
}

function mainOfFrame(entry: unknown): unknown {
	return (entry as { main_component_tipo?: unknown } | null)?.main_component_tipo;
}

/**
 * One stored relation slice as a RAW door serves it (read_raw, the raw record view): a
 * dataframe slot's is narrowed as {@link withReadableFrames} does; any other is itself.
 */
export async function readableSlice(
	slice: unknown,
	frame: { section: string; slotTipo: string; recordId: number | string | null },
	principal: Principal | undefined,
): Promise<unknown> {
	if (!Array.isArray(slice) || (await getModelByTipo(frame.slotTipo)) !== SLOT_MODEL) return slice;
	return readableFrames(slice, frame, principal);
}

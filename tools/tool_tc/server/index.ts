/**
 * tool_tc server module — bulk-offset every timecode in a transcription text
 * component (PHP tool_tc::change_all_timecodes). Gate: 'record_tipo' level 2
 * (the (section, component) PAIR *and* the record's projects scope — PHP
 * assert_tipo_permission + assert_record_in_user_scope, :136-139).
 *
 * Shape (PHP :180-220): read the component's LANG SLICE (get_data_lang), offset
 * each element's TC marks (replaceTimecodes, src/core/media/tools/timecode.ts:
 * clamp >= 0, ONE pass over the ORIGINAL text, each mark rewritten from its own
 * original value exactly once — order-independent, so marks out of document
 * time order never collapse, RCY-118/RCX-100), rebuild the WHOLE slice, and
 * write it back with ONE set_data_lang() + save().
 *
 * Three contracts this module is pinned on (audit 2026-07-28, group B —
 * test/unit/media_timecode.test.ts, WC-061):
 *
 * - ONE SAVE, NOT ONE PER ITEM. The offset application is atomic per component:
 *   a single `set_data` change carrying the rebuilt slice, so
 *   saveComponentData's transaction covers the whole set and exactly ONE Time
 *   Machine row is appended. Saving per item (the original port) meant a
 *   mid-loop failure committed a HALF-OFFSET transcription with nothing on the
 *   wire to say so — unrecoverable by inspection, since every prefix looks like
 *   a legitimate edit.
 * - `key` INDEXES THE LANG SLICE. PHP's get_data_lang runs array_values, so its
 *   $raw_key is 0..n-1 WITHIN the slice; the returned audit map is keyed by that
 *   same index. Indexing the full stored array (the original port) selected the
 *   wrong element on any multi-language component.
 * - `lang` IS REQUIRED and the reply IS THE MAP. PHP rejects a missing lang
 *   (`empty($lang)`) instead of addressing a slice the caller never named. The
 *   reply is envelope v2 `ok({ changes, changed })` — `changes` the per-key
 *   change map (empty when nothing moved), `changed` the count — whenever the
 *   request was well-formed; a refusal is a thrown typed DedaloError, never a
 *   `false` payload.
 *
 * ONE deliberate divergence from PHP: when no element's text actually changes,
 * the write is SKIPPED (PHP saved unconditionally). The response is identical
 * either way, so nothing on the wire depends on it — what it avoids is a Time
 * Machine row and a falsified dd197/dd201 modified stamp for a request that
 * changed nothing. Gated by the "moves nothing returns the MAP, not false" test.
 */

import { type MatrixJsonbColumn, readMatrixRecord } from '../../../src/core/db/matrix.ts';
import { readMatrixKeyForUpdate } from '../../../src/core/db/matrix_write.ts';
import { withTransaction } from '../../../src/core/db/postgres.ts';
import { DedaloError, ok } from '../../../src/core/errors/index.ts';
import { replaceTimecodes } from '../../../src/core/media/tools/timecode.ts';
import {
	effectiveSaveLang,
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../../src/core/ontology/resolver.ts';
import { filterItemsByLang, readComponentItems } from '../../../src/core/resolve/component_data.ts';
import {
	isLangSlicedModel,
	saveComponentData,
} from '../../../src/core/section/record/save_component.ts';
import { authorizeRecordAccess } from '../../../src/core/security/write_door.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	type ToolServerModule,
	toolRequestId,
} from '../../../src/core/tools/module.ts';

/** The validated request: what to rewrite, in which slice, by how much. */
interface TimecodeRequest {
	componentTipo: string;
	sectionTipo: string;
	lang: string;
	offsetSeconds: number;
}

/** A request option as text: absent (`null`/`undefined`) reads as ''. */
function optionText(value: unknown): string {
	return value == null ? '' : String(value);
}

/**
 * AMBIGUITY IS A DENIAL — HERE TOO (T2-S05-b). The record_tipo gate refuses a
 * payload whose two aliases disagree; the handler refuses it again rather than
 * pick one, so the component it rewrites can never differ from the one a gate
 * authorized, whoever calls it.
 */
function componentTipoOf(options: Record<string, unknown>): string {
	const tipo = optionText(options.tipo);
	const alias = optionText(options.component_tipo);
	if (options.tipo != null && options.component_tipo != null && tipo !== alias) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'tipo and component_tipo name different components',
		});
	}
	return options.tipo != null ? tipo : alias;
}

function parseTimecodeRequest(options: Record<string, unknown>): TimecodeRequest {
	const request: TimecodeRequest = {
		componentTipo: componentTipoOf(options),
		sectionTipo: optionText(options.section_tipo),
		// PHP `empty($lang)` (:127): a bulk rewrite must name the slice it rewrites.
		// Defaulting to lg-nolan silently addressed a DIFFERENT slice than the caller
		// meant — and, since the save writes the slice back whole, could move data.
		lang: optionText(options.lang),
		offsetSeconds: Number(options.offset_seconds ?? 0),
	};
	assertTimecodeRequest(request);
	return request;
}

function assertTimecodeRequest(request: TimecodeRequest): void {
	if (request.componentTipo === '' || request.sectionTipo === '' || request.lang === '') {
		throw new DedaloError('request.invalid_options', {
			publicMessage:
				'component_tipo, section_tipo and lang are required (the write door checks the section_id)',
		});
	}
	if (!Number.isFinite(request.offsetSeconds)) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'offset_seconds must be a number',
		});
	}
}

/** Where the component lives: model, matrix table and jsonb column. */
interface ComponentStorage {
	model: string;
	table: string;
	column: MatrixJsonbColumn;
}

async function resolveStorage(
	componentTipo: string,
	sectionTipo: string,
): Promise<ComponentStorage> {
	const model = await getModelByTipo(componentTipo);
	const table = await getMatrixTableFromTipo(sectionTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (model === null || table === null || column === null) {
		throw new DedaloError('request.invalid_tipo', {
			coordinates: { tipo: componentTipo, section_tipo: sectionTipo },
		});
	}
	return { model, table, column: column as MatrixJsonbColumn };
}

type StoredItem = { id?: number | string; lang?: string; value?: unknown };

/**
 * THE MERGE BASE IS THE ROW UNDER THE LOCK (RCD-40). The write replaces the
 * slice WHOLE, so the slice it is computed from must be the row as it stands
 * NOW, held to COMMIT: an unlocked read let a transcription autosave committed
 * in between be silently reverted (the save's own lock only made the stale
 * write wait). `readMatrixKeyForUpdate` refuses outside a transaction, so the
 * lock cannot be silently lost; the items are then decoded through the read
 * chokepoint (`readComponentItems`, legacy shapes included) on the same
 * connection, after the lock — exactly the version the lock is held on.
 */
async function readLockedItems(
	storage: ComponentStorage,
	grant: { sectionTipo: string; sectionId: number; componentTipo: string },
): Promise<StoredItem[]> {
	const { table, column, model } = storage;
	const locked = await readMatrixKeyForUpdate(
		table,
		grant.sectionTipo,
		grant.sectionId,
		column,
		grant.componentTipo,
	);
	const record =
		locked === null ? null : await readMatrixRecord(table, grant.sectionTipo, grant.sectionId);
	if (record === null) {
		throw new DedaloError('tool.target_not_found', {
			coordinates: { section_tipo: grant.sectionTipo, section_id: grant.sectionId },
			message: 'record not found',
		});
	}
	return (readComponentItems(record, grant.componentTipo, model) ?? []) as StoredItem[];
}

/** The offset applied to a slice: the rebuilt slice + the per-key audit map. */
interface SliceOffset {
	newSlice: unknown[];
	changesByKey: Record<string, Record<string, string>>;
	changedCount: number;
}

/**
 * Optional single-key filter (PHP `is_null($key) || $key == $raw_key`), else
 * every element of the slice. The rebuilt slice always carries EVERY element —
 * filtered-out ones keep their original text (PHP clones them verbatim into
 * $new_data), because the write replaces the slice whole.
 */
function offsetSlice(slice: StoredItem[], keyFilter: unknown, offsetSeconds: number): SliceOffset {
	const result: SliceOffset = { newSlice: [], changesByKey: {}, changedCount: 0 };
	slice.forEach((item, rawKey) => {
		if (keyFilter != null && String(keyFilter) !== String(rawKey)) {
			result.newSlice.push(item);
			return;
		}
		offsetItem(item, String(rawKey), offsetSeconds, result);
	});
	return result;
}

function offsetItem(item: StoredItem, key: string, offsetSeconds: number, into: SliceOffset): void {
	const rawValue = typeof item?.value === 'string' ? item.value : '';
	const { text, changes } = replaceTimecodes(rawValue, offsetSeconds);
	into.changesByKey[key] = changes;
	if (text !== rawValue && item !== null && typeof item === 'object') {
		into.newSlice.push({ ...item, value: text });
		into.changedCount += 1;
	} else {
		into.newSlice.push(item);
	}
}

async function changeAllTimecodes(ctx: ToolActionContext): Promise<ToolResponse> {
	const request = parseTimecodeRequest(ctx.options);
	// THE HANDLER IS ITS OWN DOOR (T2-S05-b): the write door on the one
	// (section, component, record) it rewrites — grammar (a non-positive or
	// malformed id refused), section floor 1, the dd128-aware pair at 2, the
	// write scope — and the GRANT addresses the read and the save below. The
	// declarative record_tipo gate asked the same; asking here makes "the pair
	// written is the pair authorized" a property of the handler, measured by the
	// authorization matrix running it (tool:tool_tc:change_all_timecodes:handler).
	const grant = await authorizeRecordAccess(
		ctx.principal,
		{
			section_tipo: request.sectionTipo,
			component_tipo: request.componentTipo,
			section_id: ctx.options.section_id,
		},
		{ mode: 'write', level: 2, sectionFloor: 1, door: 'tool_tc.change_all_timecodes' },
	);
	const storage = await resolveStorage(request.componentTipo, request.sectionTipo);
	// PHP get_data_lang (:1297-1333): supports_translation === false returns the
	// FULL array; otherwise the lang slice, RE-INDEXED by array_values. The slice
	// predicate is the WRITE engine's own (isLangSlicedModel + the effective-lang
	// rule) rather than a second copy: read and write must address the same slice,
	// or the save would relocate the items it just read.
	const langSliced = isLangSlicedModel(storage.model);
	const effectiveLang = await effectiveSaveLang(request.componentTipo, storage.model, request.lang);

	// ONE transaction from the locked read to the save (RCD-40): saveComponentData
	// JOINS it, so the data write + TM row commit with the lock that made the
	// slice current — and a refused save rolls the whole request back.
	const offset = await withTransaction(async () => {
		const storedItems = await readLockedItems(storage, grant);
		const slice = langSliced
			? (filterItemsByLang(storedItems, effectiveLang) as StoredItem[])
			: storedItems;
		const computed = offsetSlice(slice, ctx.options.key, request.offsetSeconds);
		if (computed.changedCount > 0) await saveSlice(grant, request.lang, computed.newSlice);
		return computed;
	});

	// `changed` was only ever legible inside the legacy `msg` prose; it is a
	// fact of the payload, so it travels with the per-key change map.
	return ok(
		{ changes: offset.changesByKey, changed: offset.changedCount },
		{ requestId: toolRequestId(ctx) },
	);
}

/**
 * ONE save for the whole set (PHP set_data_lang + save): 'set_data' is the
 * write engine's bulk-replace, LANG-SLICED for the translation-supporting
 * literal classes exactly like set_data_lang — sibling languages survive, and
 * the data write + TM row land in the caller's transaction.
 */
async function saveSlice(
	grant: { componentTipo: string; sectionTipo: string; sectionId: number; userId: number },
	lang: string,
	newSlice: unknown[],
): Promise<void> {
	const saved = await saveComponentData({
		componentTipo: grant.componentTipo,
		sectionTipo: grant.sectionTipo,
		sectionId: grant.sectionId,
		lang,
		changedData: [{ action: 'set_data', value: newSlice }],
		userId: grant.userId,
	});
	if (!saved.ok) {
		throw new DedaloError('record.save_failed', {
			coordinates: {
				tipo: grant.componentTipo,
				section_tipo: grant.sectionTipo,
				section_id: grant.sectionId,
			},
			message: saved.message,
		});
	}
}

export const tool: ToolServerModule = {
	name: 'tool_tc',
	apiActions: {
		change_all_timecodes: { permission: 'record_tipo', minLevel: 2, handler: changeAllTimecodes },
	},
};

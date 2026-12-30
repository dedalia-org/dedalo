import { isObjectLike } from '../../concepts/guards.ts';
/**
 * TEMPORAL instances — a tool's throwaway editable clone (WC-059).
 *
 * THE INVARIANT: a temporal instance ADDRESSES NO RECORD. The `section_id` it
 * carries is a client-side sentinel (1), not an address, and every door must
 * treat it as such: the save resolves and echoes, it never persists; the read
 * resolves CONTEXT with an empty value, it never reads the record.
 *
 * WHY THIS FILE EXISTS. The client has shipped `source.is_temporal` since PHP
 * commit 5c45c71ebb (2026-01-31), where it selected `matrix_temp_manager` — a
 * `(section_tipo, user)`-keyed row in the unlogged `temp` table — so writes went
 * to a scratch store. The TS rewrite carried the five client call sites over and
 * did NOT port the store; `rqoSourceSchema` is `.passthrough()`, so the flag rode
 * along unread and `saveComponentData({sectionId: Number(source.section_id)})`
 * wrote the sentinel straight onto the REAL record 1 of the target section —
 * value replaced, Time Machine row appended, modified-stamp falsified, and for
 * relations an orphan target record created. Un-ledgered until 2026-07-28.
 *
 * WHY `saveComponentData` IS NOT MADE POLYMORPHIC. Teaching the persisted engine
 * a second store would refactor the most load-bearing write path in the codebase
 * (row lock, counter, relation index, TM) to serve a write that must not happen
 * at all. That still holds — the scratch store is a SEPARATE module over a
 * SEPARATE table, and this door still reaches no matrix write engine.
 *
 * (!) THE STORAGE HALF OF WC-059 IS SUPERSEDED BY WC-079 (2026-07-30). The old
 * text argued "nothing ever reads the value back out of it". True of the
 * propagate tool, which sends `component_to_propagate.data.entries` straight from
 * client memory — but FALSE of service_tmp_section, whose children autoload
 * (`element_instance.build(true)`), so every render re-read through this door,
 * got `entries: []`, and silently wiped the "Values" form the operator had filled
 * in: tool_import_files lost the metadata for a whole import batch on any reload.
 *
 * So a TS-native scratch store now exists — `./temporal_store.ts`, which owns its
 * own table and is the only module allowed to name it (sql_confinement T4). What
 * did NOT change is the invariant: a temporal instance still addresses no record,
 * and nothing here writes to matrix record 1, its Time Machine or its activity
 * rows.
 *
 * The store is OPT-IN and keyed by (user_id, scope, section_tipo, tipo, lang).
 * Opt-in because only service_tmp_section wants persistence: the propagate tool
 * seeds its clone from the OPEN record and then bulk-writes across a whole search
 * result set, and the two component_text_area pickers are transient — a restored
 * value in either would be a stale locator stamped into a tag, or a stale payload
 * propagated over real records. The opt-in rides `source.temporal_scope`, NOT
 * `is_temporal`: that flag means "addresses no record" and has exactly ONE reader
 * by tripwire, so giving it a second meaning is the very mistake WC-059 was.
 * `scope` also repairs PHP's key, which was per (section_tipo, user) and so
 * collided whenever two tools were open on the same section.
 *
 * The producers (all client-side, frozen by the tripwire's allowlist):
 *   tools/tool_propagate_component_data/js/tool_propagate_component_data.js
 *   client/dedalo/core/services/service_tmp_section/js/service_tmp_section.js
 *   client/dedalo/core/component_text_area/js/render_draw.js
 *   client/dedalo/core/component_text_area/js/render_reference.js
 *   client/dedalo/core/section/js/view_graph_solved_section.js
 *
 * Gate: test/unit/temporal_instance_tripwire.test.ts.
 */

import { chargeRequestBudget } from '../../api/request_budget.ts';
import type { ApiResult } from '../../api/response.ts';
import { isMonovalueModel } from '../../components/registry.ts';
import type { Rqo, RqoSource } from '../../concepts/rqo.ts';
import { isConsultationOnlySection } from '../../concepts/section.ts';
import { CLIENT_MAX_LOCATOR_PINS } from '../../concepts/sqo.ts';
import { encodeForJsonb } from '../../db/json_codec.ts';
import { withTransaction } from '../../db/postgres.ts';
import { DedaloError, ok } from '../../errors/index.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import {
	effectiveSaveLang,
	getColumnNameByModel,
	getModelByTipo,
	getTranslatableByTipo,
} from '../../ontology/resolver.ts';
import { validateRelationInsertsInOrder } from '../../relations/save.ts';
import { buildDataItem, type DataItem } from '../../resolve/component_data.ts';
import type { Principal } from '../../security/permissions.ts';
import { currentRequestId } from '../../security/request_context.ts';
import { itemIdRefusalOf } from './item_id_law.ts';
import {
	currentChipsFromPayload,
	mergeRelationChips,
	pickedDataItem,
	resolveRelationEcho,
	savedAnswerIncompleteNotice,
} from './resolve_echo.ts';
import { type ChangedDataItem, isLangSlicedModel, unnamedRemoveRefusal } from './save_component.ts';
import { saveRequestLang } from './save_request_lang.ts';
import { readTemporalOriginItems } from './temporal_origin.ts';
import type { TemporalScratchAddress } from './temporal_store.ts';
// A NAMESPACE import, read at call time: the store is a leaf of this module
// (its imports are db/errors/concepts), so no lazy hop is needed, and the
// fault-injection gates (temporal_scratch_rmw_native) reach it through the
// same namespace.
import * as temporalStore from './temporal_store.ts';

/**
 * The record id the client stamps on a temporal instance (component_common.js
 * `section_id: 1`). Documented here so the sentinel has a name — it is NEVER
 * honored as an address; the doors branch on `is_temporal`, not on this value.
 */
export const TEMPORAL_SECTION_ID_SENTINEL = 1;

/** The actions a temporal instance may apply, in memory. */
const TEMPORAL_ACTIONS: ReadonlySet<string> = new Set([
	'set_data',
	'update',
	'insert',
	'remove',
	// The EXPLICIT wipe (save_component.ts `clear`, 2026-08-30): a temporal
	// instance must accept every shape the persisted engine accepts, or the same
	// user gesture answers on a saved record and is refused on a staged one.
	'clear',
	'add_new_element',
]);

/**
 * The PREDICATE lives in concepts/rqo.ts, beside the field declaration — this
 * module reaches back into section/read.ts (via ./resolve_echo.ts), and read.ts
 * needs the predicate too, so defining it here would close a static import cycle
 * (import_scc_tripwire). This module owns the BEHAVIOUR; rqo.ts owns the flag.
 */

/** The highest in-memory item id held (the engine's counter never runs — nothing persists). */
function maxItemId(items: readonly { id?: unknown }[]): number {
	let max = 0;
	for (const item of items) max = Math.max(max, Number(item?.id ?? 0) || 0);
	return max;
}

/** A stored item id as a positive integer, or null (absent, not numeric, or not positive). */
function positiveItemId(id: unknown): number | null {
	if (typeof id !== 'number' && typeof id !== 'string') return null;
	const numeric = Math.trunc(Number(id));
	return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

/**
 * The shared-id lookup of `siblingIdsByPosition` (save_component.ts — PHP get_id_from_key),
 * with its lang grouping built ONCE for the whole array instead of once per
 * id-less item (RCY-013: that was a second O(n²) beside the id max). Same answer:
 * the first other-language group whose item at `index` carries a positive id;
 * the group holds the item OBJECTS, so an id minted earlier in the loop is seen,
 * exactly as the per-call rebuild saw it.
 */
function sharedIdAtPosition(
	items: readonly Record<string, unknown>[],
	skipLang: string,
): (index: number) => number | null {
	const grouped = new Map<string, Record<string, unknown>[]>();
	for (const item of items) {
		const itemLang = typeof item.lang === 'string' ? item.lang : null;
		if (itemLang === null || itemLang === skipLang) continue;
		const group = grouped.get(itemLang);
		if (group === undefined) grouped.set(itemLang, [item]);
		else group.push(item);
	}
	return (index) => {
		for (const group of grouped.values()) {
			const id = positiveItemId(group[index]?.id);
			if (id !== null) return id;
		}
		return null;
	};
}

/**
 * NORMALIZE a LITERAL temporal component's entries for the echo.
 *
 * (!) THE DELTA IS NOT RE-APPLIED, and that is the whole subtlety of this door.
 * The persisted engine seeds from the LOCKED MATRIX ROW and applies
 * `changed_data` to it (`save_component.ts` applySaveComponentData) — it
 * structurally cannot double-apply. A temporal instance has no row to seed from,
 * so the only base available is `data.entries` from the request — and the client
 * has ALREADY applied the delta to that: `component_common.prototype.change_value`
 * (:1272-1278) runs `update_data_value` for every changed_data item, mutating
 * `self.data.entries` in place, and only THEN calls `save(changed_data)`, which
 * ships `clone(self.data)` (:663-664). So `data.entries` is the POST-delta state.
 *
 * Re-applying it here would: fail every `remove` (the item is already gone, and
 * the engine's "unknown id" rule would 400 the user's deletion), duplicate every
 * `insert`, and append on every `update`. Only `set_data` — which replaces
 * wholesale — is idempotent, which is exactly why the first version of this door
 * looked correct against a set_data-only gate.
 *
 * What DOES still have to happen is the normalization the persisted path performs
 * on the way to storage, because the echo becomes the client's next `self.data`:
 * the lang stamp and the item-id mint. Without the id mint an id-less item stays
 * id-less, so the next `update` arrives with `id: null` and appends instead of
 * replacing — the array grows on every committed edit, and for
 * tool_propagate_component_data that array is what gets written across every
 * matched record.
 *
 * The relation branch DOES apply the delta (`mergeRelationChips`), because its
 * base may be the stored scratch row, which has not seen it; every action gives
 * the same set on a base that already holds it, so the payload is safe there too.
 *
 * Returns a message instead of throwing so the door answers 400 with the reason.
 */
export function applyTemporalLiteralChanges(
	entries: unknown[],
	changedData: ChangedDataItem[],
	options: { langSliced: boolean; effectiveLang: string; translatable: boolean; lang: string },
): { ok: true; items: unknown[] } | { ok: false; message: string } {
	const { langSliced, effectiveLang, translatable, lang } = options;

	for (const change of changedData) {
		if (!TEMPORAL_ACTIONS.has(change.action)) {
			return {
				ok: false,
				message: `action '${change.action}' is not available on a temporal instance`,
			};
		}
		if (change.action === 'add_new_element') {
			return {
				ok: false,
				message: "action 'add_new_element' is only available on a relation component",
			};
		}
		if (change.action === 'insert' && (change.value === null || typeof change.value !== 'object')) {
			return { ok: false, message: 'insert value must be an object item' };
		}
	}

	// Objects only — PHP's set_data_lang accepts nothing else and drops the rest.
	const items = entries.filter(isObjectLike).map((item) => ({ ...item }));

	// Lang stamp: a sliced component FORCE-corrects every item's lang (PHP
	// set_data_lang clone-stamps the slice); a merely translatable one fills a
	// missing lang (PHP set_data's lang-orphan guard).
	for (const item of items) {
		if (langSliced) {
			item.lang = effectiveLang;
		} else if (translatable && item.lang === undefined) {
			item.lang = lang;
		}
	}

	// Item-id mint, mirroring the persisted allocator. A sliced component first
	// tries the SHARED id at the same position in the sibling languages (PHP
	// :4110-4126 get_id_from_key), so a first translation reuses its siblings' id
	// instead of orphaning itself behind a fresh one.
	//
	// LINEAR (RCY-013): the running max is computed ONCE and incremented per mint —
	// it was a full-array reduce per id-less item, O(n²) synchronous on a READ-level
	// door. A shared id is an existing item's, so it never exceeds the running max.
	chargeRequestBudget(items.length, 'temporal.literal_mint');
	let nextId = maxItemId(items);
	const sharedAt = langSliced ? sharedIdAtPosition(items, effectiveLang) : () => null;
	items.forEach((item, index) => {
		if (item.id !== undefined && item.id !== null && item.id !== '') return;
		item.id = sharedAt(index) ?? ++nextId;
	});

	return { ok: true, items };
}

/**
 * The scratch a temporal save works against: its address (null = the source did
 * not opt in — no store, behave as before) and, for a relation save, the DURABLE
 * base (null = nothing stored yet).
 */
interface TemporalScratch {
	readonly address: TemporalScratchAddress | null;
	readonly base: Record<string, unknown>[] | null;
}

/**
 * The DURABLE base for a relation save, read UNLOCKED (the judging pass of
 * stageTemporalRelationSave — the staging transaction re-reads it under the
 * lock). Null = the source did not opt in, or nothing is stored yet.
 * AUTHORITATIVE: a failed read PROPAGATES (see lockedTemporalScratchBase).
 */
async function readTemporalScratchBase(
	source: RqoSource,
	principal: Principal,
): Promise<Record<string, unknown>[] | null> {
	const address = await temporalStore.temporalScratchAddress(source);
	if (address === null) return null;
	const stored = await temporalStore.readTemporalScratch(principal.userId, address);
	return stored === null ? null : (stored as Record<string, unknown>[]);
}

/**
 * LOCK the address and read the DURABLE base for a relation save (P2-10).
 *
 * The client can only ever ship the page it is holding, so for a persisted
 * temporal instance the store — not the payload — is the authoritative set the
 * delta applies to. The base is null (meaning "use the client's value, as
 * before") when the source did not opt in or nothing is stored yet.
 *
 * Called INSIDE the save's transaction: the address lock is held to COMMIT, so a
 * concurrent save of the same field waits and then reads THIS save's write —
 * two interleaved read-modify-writes no longer drop each other's picks.
 *
 * AUTHORITATIVE: a read that fails PROPAGATES and the save is refused. It used to
 * answer null — "nothing stored" — and the save then REPLACED the stored set with
 * the client's one page: every staged pick past that page gone, with a 200.
 */
async function lockedTemporalScratchBase(
	source: RqoSource,
	principal: Principal,
): Promise<TemporalScratch> {
	const address = await temporalStore.temporalScratchAddress(source);
	if (address === null) return { address: null, base: null };
	await temporalStore.lockTemporalScratchAddress(principal.userId, address);
	const stored = await temporalStore.readTemporalScratch(principal.userId, address);
	return { address, base: stored === null ? null : (stored as Record<string, unknown>[]) };
}

/** What a temporal RELATION save works with (resolveTemporalSave's relation branch). */
interface TemporalRelationSave {
	source: RqoSource;
	principal: Principal;
	payload: { entries?: unknown; value?: unknown };
	changedData: ChangedDataItem[];
	componentTipo: string;
	sectionTipo: string;
	model: string;
	lang: string;
}

/** How many times a relation save re-judges when the stored base moved under it. */
const TEMPORAL_SCRATCH_CAS_ATTEMPTS = 3;

/**
 * THE BASE the delta is applied to, the picks judged — UNLOCKED, outside any
 * transaction (the insert law walks every pick; inside a transaction that walk
 * is an order of magnitude slower). Ordinarily the base is the client's own
 * value — but `payload.entries` is only the CURRENT PAGE of a portal (the read
 * paginates). Once the value is DURABLE that is a data-loss bug: staging 15
 * records then linking a 16th would ship a 10-item page, and the UPSERT would
 * replace the stored 15 with 11. So when a scratch row exists it is the
 * authoritative base: seed from IT and apply the delta. Behaviour is unchanged
 * wherever no row exists (every temporal instance that did not opt in, WC-079).
 */
async function judgeTemporalPicks(
	save: TemporalRelationSave,
	originItems: readonly unknown[],
): Promise<{ base: Record<string, unknown>[] | null; picked: Record<string, unknown>[] }> {
	const { componentTipo, sectionTipo, changedData } = save;
	const base = await readTemporalScratchBase(save.source, save.principal);
	const held = base ?? currentChipsFromPayload(save.payload);
	// `remove` matches by id, so an id names ONE staged item from the save that minted it
	// on: the stored row, the echo and the get_data graft all carry it. Restamped 1..n, an
	// unlink sent from a view older than another unlink removed a different record (RDA-225).
	let picked = withStableItemIds(
		mergeRelationChips(held, changedData, isMonovalueModel(save.model)),
		held,
	);
	// RCZ-073: the echo's bound is judged BEFORE anything below writes (the
	// add_new_element creates, the scratch persist) — never stored, then refused.
	assertTemporalPickWithinEchoBound(picked, changedData, { componentTipo, sectionTipo });
	// RCZ-019: the picked set meets the persisted door's insert law BEFORE the
	// add_new_element loop creates anything — a refused batch leaves no orphan
	// record in the target section (that loop's own link is judged by
	// applyAddNewElement before its create, the relation_link_law order).
	picked = await confineTemporalPicks(picked, [...(base ?? []), ...originItems], {
		componentTipo,
		model: save.model,
		sectionTipo,
		lang: save.lang,
		principal: save.principal,
	});
	return { base, picked };
}

/** Two reads of one scratch address hold the same set (null = no row). */
function sameScratchBase(
	left: readonly unknown[] | null,
	right: readonly unknown[] | null,
): boolean {
	if (left === null || right === null) return left === right;
	return encodeForJsonb([...left]) === encodeForJsonb([...right]);
}

/** What a stage leaves: the picked set, the record it created, and whether anything was stored. */
interface StagedRelationSave {
	picked: Record<string, unknown>[];
	createdSectionId: number | null;
	stored: boolean;
}

/**
 * STAGE a temporal relation save (P2-10): the picks judged against the stored
 * base ({@link judgeTemporalPicks}), then ONE transaction holding the address
 * lock — the base re-read under it (compare-and-set: a concurrent save of the
 * same field committed in between → judge again, at most
 * TEMPORAL_SCRATCH_CAS_ATTEMPTS times, then `resource.conflict`), the batch's
 * add_new_element creates, the scratch write. A concurrent save waits on the
 * lock and then sees this one's write, so two interleaved read-modify-writes no
 * longer drop each other's picks. A refusal or a failure anywhere in the
 * transaction rolls back every record the batch created (RCZ-103) AND the
 * scratch write.
 */
async function stageTemporalRelationSave(save: TemporalRelationSave): Promise<StagedRelationSave> {
	// Once per save, whatever the attempts: a judging baseline, never the base
	// the compare-and-set below compares (WC-059 addendum 2026-12-22).
	const originItems = await readTemporalOriginItems(save.source, save.principal, save);
	for (let attempt = 1; attempt <= TEMPORAL_SCRATCH_CAS_ATTEMPTS; attempt++) {
		const judged = await judgeTemporalPicks(save, originItems);
		const staged = await withTransaction(async () => {
			const scratch = await lockedTemporalScratchBase(save.source, save.principal);
			if (!sameScratchBase(scratch.base, judged.base)) return null; // moved: judge again
			const created = await applyTemporalAddNewElements(judged.picked, save.changedData, {
				componentTipo: save.componentTipo,
				sectionTipo: save.sectionTipo,
				hostSectionId: Number(save.source.section_id ?? TEMPORAL_SECTION_ID_SENTINEL),
				principal: save.principal,
			});
			// TEMPORAL SCRATCH (WC-079). Persist the RAW picked locators, before
			// resolveRelationEcho — what comes back from that call are resolved CHIPS.
			// A stored chip freezes a label the next reader may want in another
			// language, or may not be allowed to see; the read path re-resolves.
			await persistTemporalScratch(scratch.address, save.principal, created.picked);
			return { ...created, stored: scratch.address !== null || created.createdSectionId !== null };
		});
		if (staged !== null) return staged;
	}
	throw new DedaloError('resource.conflict', {
		publicMessage: 'The field kept changing while it was being saved. Please try again',
		coordinates: {
			tipo: save.componentTipo,
			section_tipo: save.sectionTipo,
			reason: 'temporal_scratch_moved',
		},
	});
}

/** The scratch address of a temporal source (temporal_store.ts), null when it did not opt in. */
async function temporalScratchAddressOf(source: RqoSource): Promise<TemporalScratchAddress | null> {
	return temporalStore.temporalScratchAddress(source);
}

/**
 * Persist a temporal value to the scratch store — the ONE store name this module
 * knows (`temporal_instance_tripwire` pins that this door reaches no matrix write
 * engine; the scratch table is owned entirely by ./temporal_store.ts).
 *
 * NO-OP unless the source names a scope (`address` null): that is the opt-in, and
 * it is what keeps the propagate tool and the component_text_area pickers
 * persisting nothing.
 *
 * A store failure PROPAGATES (P2-10): the save is refused, never echoed as saved.
 * Echoing an edit the store did not keep is the "wrong value presented
 * confidently" failure — the next reload restores the OLDER stored value as
 * current. (The store's own deliberate refusals — an oversized payload, the
 * per-user row cap — stay its answers: logged, the row dropped, never a stale
 * restore.)
 */
async function persistTemporalScratch(
	address: TemporalScratchAddress | null,
	principal: Principal,
	entries: readonly unknown[],
): Promise<void> {
	if (address === null) return;
	await temporalStore.writeTemporalScratch(principal.userId, address, entries);
}

/**
 * The echoed `data` array of a temporal relation save's ok() envelope, and the
 * entry in it that is the saved component itself (the "main" entry).
 */
function temporalEchoMainEntry(
	echo: ApiResult,
	componentTipo: string,
	sectionTipo: string,
): Record<string, unknown> | undefined {
	const echoed = ((echo.body as { data?: { data?: unknown[] } }).data?.data ?? []) as Record<
		string,
		unknown
	>[];
	return echoed.find((entry) => entry.tipo === componentTipo && entry.section_tipo === sectionTipo);
}

/**
 * Select-family AND filter-family components re-render from data.datalist
 * (e.g. component_radio_button get_checked_value_label reads it after a save;
 * view_default_edit_filter iterates it), and the persisted door attaches it —
 * so the temporal door must too, or the post-save render dereferences
 * undefined. It belongs on the RELATION branch, not the literal one, for every
 * relation-column member (all of SELECT_FAMILY_MODELS, plus component_filter /
 * _master): a datalist attach placed after the `column === 'relation'` return
 * could never run at all. The one LITERAL member — component_filter_records —
 * is attached in resolveTemporalSave's literal branch, the only arm it reaches
 * (see attachTemporalLiteralEchoDatalist).
 */
async function attachTemporalEchoDatalist(
	echo: ApiResult,
	args: {
		model: string;
		componentTipo: string;
		sectionTipo: string;
		/** The picked locators the echo hands back (the value; never the record). */
		picked: readonly unknown[];
	},
): Promise<void> {
	const { model, componentTipo, sectionTipo, picked } = args;
	const { echoesDatalist, getEchoDatalist } = await import('../../relations/datalist.ts');
	if (!(await echoesDatalist(model))) return;
	const { getNode } = await import('../../ontology/resolver.ts');
	const node = await getNode(componentTipo);
	const main = temporalEchoMainEntry(echo, componentTipo, sectionTipo);
	if (main !== undefined) {
		// The edit door, completed against the PICKED value (the raw locators
		// the echo answers with): select_lang's "<name> *" entry matches the read's.
		// No owner RECORD: a temporal record is not persisted, so a record-
		// dependent filter has nothing to read (it would read nothing either way).
		// `picked`, NOT `stored` (datalist.ts DatalistCompletion, 2026-11-14): these
		// locators are the client's payload (confined to the component's targets by
		// the insert law, confineTemporalPicks, but the door asks only read ≥ 1 on
		// the component) — so the C6 `restricted` completion, which
		// reads the named row to say whether it EXISTS, would be an existence oracle
		// over any section and id the caller writes into changed_data. Nothing is
		// stored here, so nothing can be dropped unnoticed: the built list suffices.
		main.datalist = await getEchoDatalist(
			model,
			componentTipo,
			node?.properties ?? null,
			{ section_tipo: sectionTipo, section_id: null },
			picked,
			'picked',
		);
	}
}

/**
 * The LITERAL member of the filter family — component_filter_records — reaches
 * only the literal branch of resolveTemporalSave, so its echo datalist is
 * attached there (the relation-column members go through
 * attachTemporalEchoDatalist). The read door attaches it from the component's
 * emit hook; getEchoDatalist routes the user-scoped source, so echo == read.
 */
async function attachTemporalLiteralEchoDatalist(
	dataItem: unknown,
	args: {
		model: string;
		componentTipo: string;
		sectionTipo: string;
		items: readonly unknown[];
	},
): Promise<void> {
	const { model, componentTipo, sectionTipo, items } = args;
	const { FILTER_FAMILY_MODELS, getEchoDatalist } = await import('../../relations/datalist.ts');
	if (!FILTER_FAMILY_MODELS.has(model)) return;
	(dataItem as { datalist?: unknown }).datalist = await getEchoDatalist(
		model,
		componentTipo,
		null,
		{ section_tipo: sectionTipo, section_id: null },
		items,
	);
}

/** The picked set resolved into chips, with the datalist its editor re-renders from. */
async function relationEchoWithDatalist(
	rqo: Rqo,
	principal: Principal,
	mode: string,
	target: Parameters<typeof attachTemporalEchoDatalist>[1],
): Promise<ApiResult> {
	const picked = [...target.picked] as Record<string, unknown>[];
	const echo = await resolveRelationEcho({ rqo, principal, picked, mode, keepItemIds: true });
	await attachTemporalEchoDatalist(echo, target);
	return echo;
}

/**
 * THE POST-COMMIT BOUNDARY of this door (RDA-1676, the persisted door's committedSaveEcho): once a
 * record was created or a scratch row written, a failing answer may not say the save failed. It
 * answers `item` as it was stored, no context, and the notice to reload. Nothing stored = the
 * failure is the answer.
 */
async function answerOfStored(
	stored: boolean,
	item: DataItem,
	build: () => Promise<ApiResult>,
): Promise<ApiResult> {
	if (!stored) return await build();
	const answer = await attemptAnswer(build);
	if (answer !== null) return answer;
	return {
		status: 200,
		body: ok(
			{ context: [], data: [item] },
			{ requestId: currentRequestId(), notices: [savedAnswerIncompleteNotice()] },
		),
	};
}

/** The built answer; null (reported) when it cannot be built. */
async function attemptAnswer(build: () => Promise<ApiResult>): Promise<ApiResult | null> {
	try {
		return await build();
	} catch (error) {
		reportDegraded('save', 'temporal_echo_failed', error);
		return null;
	}
}

/**
 * WC-081: the persisted door stamps the same key — a temporal portal's add
 * button is the same button, and it must be able to open the same record.
 * The echo is an ok() envelope: the address rides INSIDE `data` (the payload),
 * exactly where dd_core_api/save.ts's persisted save puts it.
 */
function stampTemporalEchoCreatedSectionId(echo: ApiResult, createdSectionId: number | null): void {
	if (createdSectionId === null) return;
	const echoData = (echo.body as { ok?: boolean; data?: Record<string, unknown> }).data;
	if (echoData !== undefined && echoData !== null && typeof echoData === 'object') {
		echoData.created_section_id = createdSectionId;
	}
}

/**
 * THE CONFINEMENT OF A CLIENT-SUPPLIED LOCATOR SET (RCZ-019 / RCY-030): ONE LAW,
 * TWO DOORS — the temporal scratch stores only what the persisted door would let
 * this component ADD: the relation insert law (relations/save.ts
 * validateRelationInsertsInOrder — target membership through getSectionRealTipo,
 * the added-locator rule, selectability, the cap), with two SERVER-read sets as
 * its re-persist baseline (gate 0) — the scratch base and the stored value of the
 * clone's origin record (./temporal_origin.ts) — and every other locator judged
 * as net-new. ONE batch: the baseline is indexed once, not once per pick. A
 * constraint refusal THROWS the persisted door's typed `relation.insert_refused`;
 * a PHP-era drop (duplicate, bad form) is dropped.
 *
 * Before it, a level-1 reader could persist ANY section/record locator here, and
 * the get_data graft would emit it under any ddo that matched an undeclared
 * section_tipo: the leak was closed only by ontology data. Now a scratch row can
 * hold nothing but this component's targets — what the graft emits is
 * confined by construction (the graft still judges each pick at read time:
 * section/read.ts getDataScratchEntries, the link rule of
 * WC-2026-12-30-link-targets-not-project-scoped).
 * A drop leaves the others' ids as they are (withStableItemIds).
 */
async function confineTemporalPicks(
	picked: readonly Record<string, unknown>[],
	storedItems: unknown[],
	context: {
		componentTipo: string;
		model: string;
		sectionTipo: string;
		lang: string;
		principal: Principal;
	},
): Promise<Record<string, unknown>[]> {
	// In order, each judged against what is accepted before it (the batch dedup):
	// a constraint refusal THROWS, a PHP-era drop is dropped.
	return validateRelationInsertsInOrder(picked, {
		componentTipo: context.componentTipo,
		model: context.model,
		hostSectionTipo: context.sectionTipo,
		hostSectionId: TEMPORAL_SECTION_ID_SENTINEL,
		hostIsTemporal: true, // the sentinel is no record: never an autoreference (RCZ-103)
		translatable: await getTranslatableByTipo(context.componentTipo),
		lang: context.lang,
		existingItems: [],
		storedItems,
		principal: context.principal,
		attributedUserId: context.principal.userId,
	});
}

/**
 * The temporal SAVE door: normalize the client's value and echo it in the
 * canonical shape the client resolves by. No matrix read of the addressed
 * record, no write to it, no Time Machine row, no modified stamp, no activity row.
 *
 * AUTHORIZATION is the caller's: the door admits at a READ level (>= 1), because
 * nothing is persisted and the write grant is therefore not the question being
 * asked — the same reasoning as the search_<n> branch.
 *
 * (!) ONE EXCEPTION, and it is the only write anywhere under this door:
 * `add_new_element` really creates a record in the TARGET section (PHP's temp
 * store did too — the target is real, only the host anchor was scratch). The
 * save handler therefore admits that action at level >= 2, and the branch below
 * additionally refuses a consultation-only target. Any claim that this door
 * "never writes" must be read with that exception in mind.
 */
/**
 * ONE LAW, TWO DOORS: the in-memory door refuses exactly what the persisted door
 * refuses. Extracted 2026-08-30 to keep `resolveTemporalSave` under the complexity
 * ratchet; the predicate itself lives in save_component.ts so the two can never
 * drift apart.
 */
function assertTemporalRemoveNamesItem(
	changedData: ChangedDataItem[],
	componentTipo: string,
	sectionTipo: string,
): void {
	const refusal = unnamedRemoveRefusal(changedData);
	if (refusal === null) return;
	throw new DedaloError('record.remove_without_id', {
		message: `temporal save: ${refusal}`,
		publicMessage: refusal,
		coordinates: { tipo: componentTipo, section_tipo: sectionTipo },
	});
}

/**
 * RCZ-073 — THE ECHO'S BOUND, judged before the write. The echo
 * (resolveRelationEcho → resolveSearchData) refuses a picked set over
 * {@link CLIENT_MAX_LOCATOR_PINS}; judged only there, an oversized pick was
 * persisted to the scratch row (and every add_new_element record committed)
 * and THEN refused, so the next read restored a value the operator was told had
 * failed. Each add_new_element adds one link, so it counts. Same code as the
 * echo's refusal: one bound, one answer.
 */
function assertTemporalPickWithinEchoBound(
	picked: readonly unknown[],
	changedData: readonly ChangedDataItem[],
	site: { componentTipo: string; sectionTipo: string },
): void {
	const created = changedData.filter((change) => change.action === 'add_new_element').length;
	const projected = picked.length + created;
	if (projected <= CLIENT_MAX_LOCATOR_PINS) return;
	throw new DedaloError('request.invalid_source', {
		message: `temporal save: the pick carries ${projected} locators (max ${CLIENT_MAX_LOCATOR_PINS})`,
		coordinates: { tipo: site.componentTipo, section_tipo: site.sectionTipo },
	});
}

/**
 * The TARGET section of one `add_new_element` change: caller-supplied, so a
 * missing or consultation-only target is refused with a 400 (the create engine
 * would THROW on dd542/dd15 — a 500 where a 400 is the honest answer). The
 * target stays LOG-ONLY: echoing it back would confirm which sections are
 * consultation-only. Extracted from applyTemporalAddNewElements (CRAP cap).
 */
function addNewElementTarget(change: ChangedDataItem): string {
	const targetSectionTipo = String(change.value ?? '');
	if (targetSectionTipo === '' || isConsultationOnlySection(targetSectionTipo)) {
		throw new DedaloError('request.invalid_source', {
			message: `add_new_element: invalid target section '${targetSectionTipo}'`,
			coordinates: { target_section_tipo: targetSectionTipo },
		});
	}
	return targetSectionTipo;
}

/**
 * The temporal relation save's `add_new_element` changes, in order — the ONE
 * write of the temporal door (see resolveTemporalSave). Run inside the
 * caller's transaction (RCZ-103). Returns the picked set with each new link and
 * the last created record's address (WC-081).
 */
async function applyTemporalAddNewElements(
	initialPicked: Record<string, unknown>[],
	changedData: readonly ChangedDataItem[],
	site: {
		componentTipo: string;
		sectionTipo: string;
		hostSectionId: number;
		principal: Principal;
	},
): Promise<{ picked: Record<string, unknown>[]; createdSectionId: number | null }> {
	let picked = initialPicked;
	/** WC-081: the address of the record created below, echoed to the client. */
	let createdSectionId: number | null = null;
	for (const change of changedData) {
		if (change.action !== 'add_new_element') continue;
		// add_new_element genuinely creates a record — in the TARGET section,
		// never in the host. PHP's temp store behaved the same way: the target
		// is real, only the host anchor was scratch. The host-filter read is
		// SKIPPED (there is no host record to read), so the created record
		// inherits the default project locator.
		//
		// (!) This is the ONE action on this door that writes, so it carries the
		// gates the door's read-level entry check deliberately does not: the
		// caller was admitted at level >= 2 for it (see the save handler), and
		// the TARGET must be a real, writable section. Without the
		// consultation-only check the createSectionRecord engine THROWS on
		// dd542/dd15 — a 500 where a 400 is the honest answer.
		const targetSectionTipo = addNewElementTarget(change);
		const { applyAddNewElement } = await import('../../relations/save.ts');
		const outcome = await applyAddNewElement(
			picked,
			targetSectionTipo,
			site.componentTipo,
			site.sectionTipo,
			site.hostSectionId,
			{
				skipHostFilterRead: true,
				temporalHost: true, // the sentinel host is never an autoreference (RCZ-103)
				// T0-2: the New-button predicate on the target, then the portal's
				// target_sections membership (after the 400 above).
				access: { mode: 'create', principal: site.principal, membership: 'target_sections' },
			},
		);
		if (outcome === null) {
			throw new DedaloError('record.save_failed', {
				message: 'add_new_element failed',
				coordinates: { target_section_tipo: targetSectionTipo, tipo: site.componentTipo },
			});
		}
		// The temporal scratch has no record and so no item counter, and
		// applyAddNewElement mints none (RCX-306): the new link's id is minted here.
		picked = withStableItemIds(outcome.items as Record<string, unknown>[], picked);
		createdSectionId = outcome.sectionId;
	}
	return { picked, createdSectionId };
}

export async function resolveTemporalSave(rqo: Rqo, principal: Principal): Promise<ApiResult> {
	const source = rqo.source ?? {};
	const payload = (rqo.data ?? {}) as {
		changed_data?: ChangedDataItem[];
		entries?: unknown;
		value?: unknown;
	};
	const changedData = payload.changed_data ?? [];
	const componentTipo = source.tipo as string;
	const sectionTipo = source.section_tipo as string;
	// B10 request-lang law (owner ruling 2026-11-27): the save door's one default.
	const lang = await saveRequestLang(componentTipo, source.lang);

	const model = await getModelByTipo(componentTipo);
	if (model === null) {
		throw new DedaloError('request.invalid_tipo', { coordinates: { tipo: componentTipo } });
	}
	const column = getColumnNameByModel(model);

	for (const change of changedData) {
		if (!TEMPORAL_ACTIONS.has(change.action)) {
			throw new DedaloError('record.temporal_action_refused', {
				publicMessage: `action '${change.action}' is not available on a temporal instance`,
				coordinates: { action: change.action, tipo: componentTipo },
			});
		}
	}
	// THE REMOVE SENTINEL (DATA-06), one predicate for both doors: an id-less
	// remove is refused here too. It is not a no-op on this door — the client has
	// ALREADY applied the delta to the entries it ships, so a shape the persisted
	// engine refuses would be echoed back as a successful wipe, and on a durable
	// instance the wiped set is what the scratch row then stores.
	assertTemporalRemoveNamesItem(changedData, componentTipo, sectionTipo);

	// RELATION family: resolve the picked set into real chips and echo it. The
	// resolver is the same one the search_<n> door uses (./resolve_echo.ts) —
	// the client needs a labelled chip and a pagination.total, and only a real
	// resolution produces them.
	if (column === 'relation') {
		// THE BASE the delta is applied to is the STORED set when a scratch row
		// exists (the client ships only its current page — judgeTemporalPicks):
		// JUDGED, then STAGED under the address lock with a compare-and-set on the
		// base (P2-10, stageTemporalRelationSave).
		const staged = await stageTemporalRelationSave({
			source,
			principal,
			payload,
			changedData,
			componentTipo,
			sectionTipo,
			model,
			lang,
		});
		const { picked, createdSectionId, stored } = staged;
		const mode = source.mode ?? 'edit';
		const echo = await answerOfStored(stored, pickedDataItem(source, picked, mode), () =>
			relationEchoWithDatalist(rqo, principal, mode, { model, componentTipo, sectionTipo, picked }),
		);
		stampTemporalEchoCreatedSectionId(echo, createdSectionId);
		return echo;
	}

	// LITERAL family: apply in memory and echo.
	const translatable = await getTranslatableByTipo(componentTipo);
	const outcome = applyTemporalLiteralChanges(currentChipsFromPayload(payload), changedData, {
		langSliced: isLangSlicedModel(model),
		effectiveLang: await effectiveSaveLang(componentTipo, model, lang),
		translatable,
		lang,
	});
	if (!outcome.ok) {
		// The applier's own diagnostic is engine detail: it rides the log line, not
		// the wire (record.save_failed is operator-disclosure).
		throw new DedaloError('record.save_failed', {
			message: `save failed: ${outcome.message}`,
			coordinates: { tipo: componentTipo, section_tipo: sectionTipo },
		});
	}
	// TEMPORAL SCRATCH (WC-079). `outcome.items` is the normalized, lang-stamped,
	// id-minted array — the same value the client will hold as its next
	// `self.data.entries`, so a reload restores exactly what the widget had.
	const address = await temporalScratchAddressOf(source);
	await persistTemporalScratch(address, principal, outcome.items);

	const dataItem = buildDataItem(
		componentTipo,
		sectionTipo,
		source.section_id ?? null,
		source.mode ?? 'edit',
		lang,
		outcome.items,
	);
	// The one LITERAL filter-family member re-renders from data.datalist after a
	// save (view_default_edit_filter_records iterates it) — the read door
	// attaches it (the component's emit hook), so the echo must too. The
	// relation-column members are attached in attachTemporalEchoDatalist.
	return await answerOfStored(address !== null, dataItem, async () => {
		await attachTemporalLiteralEchoDatalist(dataItem, {
			model,
			componentTipo,
			sectionTipo,
			items: outcome.items,
		});
		return {
			status: 200,
			body: ok({ context: [], data: [dataItem] }, { requestId: currentRequestId() }),
		};
	});
}

/**
 * The item ids of a staged relation set: an item keeps the id it holds, the first of two
 * that claim one keeps it, and any other gets the next id above every one in `items` and
 * in `held` (what the save started from) — so a value that replaces another inside one save
 * never takes its id. Nothing is ever renumbered.
 */
function withStableItemIds(
	items: readonly Record<string, unknown>[],
	held: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const taken = new Set<number>();
	const keptIds = items.map((item) => {
		const id = positiveItemId(item.id);
		if (id === null || taken.has(id) || itemIdRefusalOf(id) !== null) return null;
		taken.add(id);
		return id;
	});
	let last = 0;
	for (const id of taken) last = Math.max(last, id);
	for (const item of held) {
		if (itemIdRefusalOf(item.id) === null) last = Math.max(last, positiveItemId(item.id) ?? 0);
	}
	return items.map((item, index) => ({ ...item, id: keptIds[index] ?? ++last }));
}

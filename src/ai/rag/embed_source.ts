/**
 * RAG embed-source resolution — turns a section's embed GROUPS (section_map
 * `rag.embed`, see config.ts) into the composite DOCUMENTS the indexer chunks
 * and embeds. This is the 2026-07-22 replacement of the literal-only
 * readComponentText extraction: each group's ddo_map is resolved through the
 * SAME request_config machinery the human section read uses (emitDdoData —
 * src/core/section/read.ts), so DEEP relation resolution (a mint relation →
 * its target's term components, to arbitrary depth) is inherited, never
 * re-implemented.
 *
 * RECORD-COHERENT, GROUP-SCOPED MODEL (user decision): a vector is a property
 * of the RECORD FACET (group), never of a user's view or a single component.
 * Per (group, dataLang) ONE document is built from the group's FULL definition
 * under a SYSTEM scope — whoever's save triggered the re-index, the document is
 * byte-identical, including components the saving user cannot read. Retrieval
 * enforces the human ACL per hit (record-level for `rag:` chunks); egress for
 * deep-resolved cross-section text is guarded via each doc's contributors
 * (stored in chunk_meta by the indexer).
 *
 * NESTED DDOS ARE GATED AT THEIR OWN SECTION (RCY-087). A declared nested entry
 * of the group map (`{tipo:'dd812', section_tipo:'dd810', parent:'rsc138'}`) is
 * what the human read gates at its declared section (read.ts
 * unscopedColumnReadable → ddoIsAuthorized at ddoGateSection). Each contributor
 * records those pairs in `gated` — every declared descendant of its top-level
 * entry, at every plain section it declares. A nested entry with no plain
 * section ('self' / absent) is the ontology map's own-config child, which the
 * human read raises to read (decision (d), inheritSubdatumPermission): not
 * recorded, the same as the human read does not gate it.
 *
 * INDEX-TIME CONTEXT (request isolation): the read-path resolvers consume the
 * request ALS stores (currentDataLang / currentPrincipal). The drain and the
 * save-hook queue establish NEITHER, and the ambient scope of a save belongs to
 * the SAVER — which must never shape the vector. So every resolution here runs
 * inside its own runWithRequestContext(RAG_SYSTEM_PRINCIPAL) +
 * runWithRequestLangs({…, dataLang}) scope, looping the DATA langs explicitly
 * (never ALS-derived). Guarded by rag_index_scope_tripwire.
 */

import { config } from '../../config/config.ts';
import { type Ddo, SELF_SENTINEL } from '../../core/concepts/ddo.ts';
import type { MatrixRecord } from '../../core/db/matrix.ts';
import { readMatrixRecord } from '../../core/db/matrix.ts';
import { DedaloError } from '../../core/errors/index.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTermByTipo,
	getTranslatableByTipo,
} from '../../core/ontology/resolver.ts';
import { isSelfSectionTipoEntry } from '../../core/relations/request_config/self_depth.ts';
import {
	type DataItem,
	EmissionContext,
	type SectionsEnvelope,
} from '../../core/resolve/component_data.ts';
import { runWithRequestLangs } from '../../core/resolve/request_lang.ts';
import { emitDdoData } from '../../core/section/read.ts';
import type { Principal } from '../../core/security/permissions.ts';
import { runWithRequestContext } from '../../core/security/request_context.ts';
import { htmlToPlainText } from './component_text.ts';
import type { RagEmbedGroup } from './config.ts';
import { isSettledRefusal } from './read_failure.ts';

/**
 * The index-time identity: an explicit superuser, NOT `undefined`. `undefined`
 * is inconsistent across the two project-filter paths (skip-filter in
 * sql_assembler.ts:651 vs fail-closed 'none' in filter_projects.ts:74); an
 * explicit isGlobalAdmin principal resolves to deterministic FULL scope
 * everywhere. Frozen and request-independent (boot-stable) — module-level by
 * design, never a captured ambient identity.
 */
export const RAG_SYSTEM_PRINCIPAL: Principal = Object.freeze({
	userId: -1,
	isGlobalAdmin: true,
	isDeveloper: true,
});

/** One composite document to chunk+embed: a group's resolved text in one lang. */
export interface EmbedDoc {
	/** The group id (storage key = `rag:<group>`). */
	group: string;
	lang: string;
	text: string;
	/** Which components contributed, and which sections their text came from. */
	contributors: EmbedContributor[];
}

/** A (section, component) pair the retrieval ACL judges with ddoIsAuthorized. */
export interface GatedPair {
	sectionTipo: string;
	componentTipo: string;
}

/** A linked/child record whose text was deep-resolved into a group chunk (SEC7-026/028). */
interface TargetRecordRef {
	sectionTipo: string;
	sectionId: number;
}

/** One top-level entry's contribution to a group document. */
export interface EmbedContributor {
	componentTipo: string;
	sectionTipos: string[];
	/**
	 * The DECLARED nested ddos under this entry AND any actually emitted
	 * own-config / inverse-relation child (section, component) pairs (RCY-087,
	 * SEC7-028). Always present on a v3 contributor — its absence marks a row
	 * indexed before the law, which retrieval withholds (fail closed).
	 */
	gated: GatedPair[];
	/**
	 * Non-host target records whose text was deep-resolved into this chunk
	 * (SEC7-026/028), so retrieval re-checks per-record project ACL and dd478
	 * allow-list on every linked record — not only the host.
	 */
	targetRecords: TargetRecordRef[];
}

/**
 * Every declared descendant of `entry` in the group map, as (section, component)
 * pairs at each plain section it declares. Map order. A DDO is the unit, not its
 * tipo: the same component declared under two parents (two sections) is two
 * ddos and both are gated, as emission gates each ddo on its own — a tipo-keyed
 * walk recorded only the first. Termination: each ddo is recorded once and each
 * tipo expanded once, so a cyclic map ends.
 */
export function declaredNestedPairs(entry: Ddo, embedMap: readonly Ddo[]): GatedPair[] {
	const pairs: GatedPair[] = [];
	const seen = new Set<string>();
	const recorded = new Set<number>();
	const expanded = new Set<string>([entry.tipo]);
	const frontier = [entry.tipo];
	while (frontier.length > 0) {
		const parent = frontier.shift() as string;
		embedMap.forEach((child, index) => {
			if (child.parent !== parent || recorded.has(index)) return;
			recorded.add(index);
			if (!expanded.has(child.tipo)) {
				expanded.add(child.tipo);
				frontier.push(child.tipo);
			}
			for (const sectionTipo of plainSections(child.section_tipo)) {
				const key = `${sectionTipo}|${child.tipo}`;
				if (seen.has(key)) continue;
				seen.add(key);
				pairs.push({ sectionTipo, componentTipo: child.tipo });
			}
		});
	}
	return pairs;
}

function plainSections(declared: unknown): string[] {
	const entries: unknown[] = Array.isArray(declared) ? declared : [declared];
	return entries.filter(
		(value): value is string =>
			typeof value === 'string' && value !== '' && !isSelfSectionTipoEntry(value),
	);
}

/** The emit seam — production is emitDdoData; unit tests inject a fake. */
export type EmitDdoFn = typeof emitDdoData;

export interface EmbedSourceDeps {
	emitDdo: EmitDdoFn;
	readRecord: (
		table: string,
		sectionTipo: string,
		sectionId: number,
	) => Promise<MatrixRecord | null>;
	resolveMatrixTable: (sectionTipo: string) => Promise<string | null>;
	/** True when the tipo is a relation-family component (column 'relation'). */
	isRelation: (tipo: string) => Promise<boolean>;
	/** True when the entry's resolved text varies by data lang (translatable OR relation). */
	entryUsesLangs: (tipo: string) => Promise<boolean>;
	/** The component label used as the doc's structural header (null → tipo). */
	labelOf: (tipo: string, lang: string) => Promise<string | null>;
}

/** Production deps over the live resolver / matrix / read path. */
export function defaultEmbedSourceDeps(): EmbedSourceDeps {
	const isRelation = async (tipo: string): Promise<boolean> => {
		const model = await getModelByTipo(tipo);
		return model !== null && getColumnNameByModel(model) === 'relation';
	};
	return {
		emitDdo: emitDdoData,
		readRecord: readMatrixRecord,
		resolveMatrixTable: getMatrixTableFromTipo,
		isRelation,
		async entryUsesLangs(tipo) {
			if (await getTranslatableByTipo(tipo)) return true;
			// Relation values resolve to the TARGET's term text, which is
			// lang-dependent even though the relation component itself is not.
			return isRelation(tipo);
		},
		labelOf: getTermByTipo,
	};
}

/**
 * INDEX-TIME MODE RULE (2026-07-22, found live: a 2.1 MB transcription embedded
 * as 154 chars): `mode` selects each model's RENDER transform, and `'list'`
 * triggers the literal list-preview — component_text_area's emit hook
 * HTML-truncates to 130 chars (PHP get_list_value parity), which is silent
 * data loss in a vector. The rule (user decision — the map means what it says):
 *   - an EXPLICIT authored `mode` is honored verbatim (write `'edit'` for full
 *     text; `'list'` knowingly embeds the preview);
 *   - an ABSENT `mode` gets the embedding-sensible default: literals → `'edit'`
 *     (full value, top-level and deep children alike), relations → `'list'`
 *     (compact target-term own-config resolution — an edit-mode portal would
 *     expand the target's whole edit form).
 */
async function effectiveEmbedMap(
	group: RagEmbedGroup,
	input: ResolveEmbedDocsInput,
	deps: EmbedSourceDeps,
): Promise<Ddo[]> {
	const out: Ddo[] = [];
	const refused = new Set<string>();
	for (const ddo of group.ddoMap) {
		if (ddo.mode !== undefined) {
			out.push(ddo); // explicit author intent wins
			continue;
		}
		const relation = await askEntry(group, ddo, input, () => deps.isRelation(ddo.tipo));
		if (relation === REFUSED) refused.add(ddo.tipo);
		else out.push({ ...ddo, mode: relation ? 'list' : 'edit' });
	}
	// A refused CHILD takes every top-level entry that declares it: a portal left without
	// its declared children embeds its OWN configured columns, which this map never named.
	return out.filter((ddo) => {
		if (!isTopLevel(ddo)) return true;
		const lost = [...declaredUnder(ddo.tipo, group.ddoMap)].filter((tipo) => refused.has(tipo));
		if (lost.length === 0) return true;
		console.error(
			`rag: embed group '${group.id}' entry '${ddo.tipo}' is left out whole for ${input.sectionTipo}-${input.sectionId}: it declares ${lost.join(', ')}, refused above`,
		);
		return false;
	});
}

/** Whether a ddo is an entry of its own, not the child of another. */
function isTopLevel(ddo: Ddo): boolean {
	return ddo.parent === undefined || ddo.parent === SELF_SENTINEL;
}

/** Every tipo declared under `tipo`, at any depth, itself included (a child names its parent by tipo). */
function declaredUnder(tipo: string, ddoMap: Ddo[]): Set<string> {
	const reached = new Set([tipo]);
	for (const at of reached) {
		for (const ddo of ddoMap) if (ddo.parent === at) reached.add(ddo.tipo);
	}
	return reached;
}

/** The answer of an entry whose question is settled as refused: the entry is dropped. */
const REFUSED = Symbol('refused');

/**
 * Ask one question about one entry of a group. A SETTLED refusal (a misauthored
 * entry: the same on every re-index, so the doc and its hash stay stable) drops that
 * entry (a refused child: the whole top-level entry). COULD NOT READ is not NO CONTENT (RCZ-175): a dropped connection or a
 * statement timeout throws, because a doc without this text would make the indexer
 * prune the stored vectors as content gone. The throw names the entry and carries the
 * error as its cause; the indexer, which keeps the vectors, logs it once.
 */
async function askEntry<T>(
	group: RagEmbedGroup,
	entry: Ddo,
	input: ResolveEmbedDocsInput,
	ask: () => Promise<T>,
): Promise<T | typeof REFUSED> {
	try {
		return await ask();
	} catch (error) {
		const named = `embed group '${group.id}' entry '${entry.tipo}'`;
		if (!isSettledRefusal(error))
			throw new DedaloError('internal.unexpected', {
				message: `${named} could not be read`,
				cause: error,
			});
		console.error(
			`rag: ${named} failed to resolve for ${input.sectionTipo}-${input.sectionId}: ${String(error)}`,
		);
		return REFUSED;
	}
}

/** The entries that answer whether they are lang-sensitive, and whether any is. */
async function langSensitivity(
	group: RagEmbedGroup,
	entries: Ddo[],
	input: ResolveEmbedDocsInput,
	deps: EmbedSourceDeps,
): Promise<{ topLevel: Ddo[]; usesLangs: boolean }> {
	const topLevel: Ddo[] = [];
	let usesLangs = false;
	for (const entry of entries) {
		const sensitive = await askEntry(group, entry, input, () => deps.entryUsesLangs(entry.tipo));
		if (sensitive === REFUSED) continue;
		topLevel.push(entry);
		usesLangs ||= sensitive;
	}
	return { topLevel, usesLangs };
}

export interface ResolveEmbedDocsInput {
	/** The tipo the RECORD is stored under — the VIRTUAL tipo for virtual sections. */
	sectionTipo: string;
	sectionId: number;
	groups: RagEmbedGroup[];
	/** The install's DATA langs (config.menu.projectsDefaultLangs). */
	langs: readonly string[];
	/** The no-lang code (DEDALO_DATA_NOLAN) for lang-independent groups. */
	nolan: string;
}

/**
 * Resolve every group of a record into its per-lang composite documents.
 * One matrix read serves ALL groups. A missing record → []; a single misauthored
 * ddo is dropped LOUDLY but deterministically (the doc stays stable across
 * re-index, so the hash-diff still converges). A read that FAILED throws: the
 * answer is then unknown, not empty, and the indexer keeps what it stores.
 */
export async function resolveEmbedDocs(
	input: ResolveEmbedDocsInput,
	deps: EmbedSourceDeps = defaultEmbedSourceDeps(),
): Promise<EmbedDoc[]> {
	const { sectionTipo, sectionId, groups } = input;
	if (groups.length === 0) return [];

	const table = (await deps.resolveMatrixTable(sectionTipo)) ?? 'matrix';
	const record = await deps.readRecord(table, sectionTipo, sectionId);
	if (record === null) return [];

	const out: EmbedDoc[] = [];
	for (const group of groups) {
		// Full-value mode rewrite (see effectiveEmbedMap): literals → 'edit',
		// relations keep their authored mode.
		const embedMap = await effectiveEmbedMap(group, input, deps);

		// A group resolves per data lang when ANY of its entries is lang-sensitive;
		// a fully lang-independent group resolves once under nolan (mirrors the
		// old extract() rule, lifted from component to group granularity).
		const { topLevel, usesLangs } = await langSensitivity(
			group,
			embedMap.filter(isTopLevel),
			input,
			deps,
		);
		if (topLevel.length === 0) continue;
		const docLangs = usesLangs && input.langs.length > 0 ? input.langs : [input.nolan];

		for (const lang of docLangs) {
			const doc = await resolveGroupDoc(group, embedMap, topLevel, record, input, lang, deps);
			if (doc !== null) out.push(doc);
		}
	}
	return out;
}

/** Resolve ONE (group, lang) document under the system index-time context. */
async function resolveGroupDoc(
	group: RagEmbedGroup,
	embedMap: Ddo[],
	topLevel: Ddo[],
	record: MatrixRecord,
	input: ResolveEmbedDocsInput,
	lang: string,
	deps: EmbedSourceDeps,
): Promise<EmbedDoc | null> {
	// The two ALS scopes: system principal (full resolution — the vector must
	// never encode the saver's privileges) + the EXPLICIT data lang of this doc.
	return runWithRequestContext(
		{
			principal: RAG_SYSTEM_PRINCIPAL,
			session: null,
			requestId: `rag-index-${input.sectionTipo}-${input.sectionId}`,
			clientIp: '',
		},
		() =>
			// lang-law-exempt(rag.embed.scope): the RAG indexer OPENS a system-principal scope; the index is install-wide, the data lang is passed per document
			runWithRequestLangs({ applicationLang: config.menu.applicationLang, dataLang: lang }, () =>
				resolveGroupDocInner(group, embedMap, topLevel, record, input, lang, deps),
			),
	);
}

async function resolveGroupDocInner(
	group: RagEmbedGroup,
	embedMap: Ddo[],
	topLevel: Ddo[],
	record: MatrixRecord,
	input: ResolveEmbedDocsInput,
	lang: string,
	deps: EmbedSourceDeps,
): Promise<EmbedDoc | null> {
	const row = { section_tipo: input.sectionTipo, section_id: input.sectionId };
	const parts: string[] = [];
	const contributors: EmbedDoc['contributors'] = [];

	for (const entry of topLevel) {
		const emission = new EmissionContext();
		// mode 'list' unless the ddo pins one — the read path's cell semantics
		// (the effective list config drives a relation's own-config children).
		const emitted = await askEntry(group, entry, input, () =>
			deps.emitDdo(
				entry,
				embedMap,
				record,
				row,
				entry.mode ?? 'list',
				lang,
				input.sectionTipo,
				emission,
				/* allowOwnConfigChildren */ true,
			),
		);
		if (emitted === REFUSED) continue;
		const harvest = harvestLeafText(emission.items, input.sectionTipo, input.sectionId, entry.tipo);
		if (harvest.text === '') continue;

		const label = await askEntry(group, entry, input, () => deps.labelOf(entry.tipo, lang));
		if (label === REFUSED) continue;
		const gated = mergeGatedPairs(declaredNestedPairs(entry, embedMap), harvest.emittedPairs);
		parts.push(`## ${label ?? entry.tipo}\n${harvest.text}`);
		contributors.push({
			componentTipo: entry.tipo,
			sectionTipos: harvest.sectionTipos,
			gated,
			targetRecords: harvest.targetRecords,
		});
	}

	if (parts.length === 0) return null;
	return { group: group.id, lang, text: parts.join('\n\n'), contributors };
}

function mergeGatedPairs(declared: GatedPair[], emitted: GatedPair[]): GatedPair[] {
	const out: GatedPair[] = [];
	const seen = new Set<string>();
	for (const pair of [...declared, ...emitted]) {
		const key = `${pair.sectionTipo}|${pair.componentTipo}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(pair);
	}
	return out;
}

function parsePositiveRecordId(raw: unknown): number | null {
	const n =
		typeof raw === 'number'
			? raw
			: typeof raw === 'string' && raw !== ''
				? Number(raw)
				: Number.NaN;
	return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Flatten an emission into leaf TEXT + the section tipos, emitted nested
 * (section, component) pairs, and non-host target record locators that
 * contributed. Literal leaves carry string `entries[].value`; relation MAIN
 * items carry locator entries (no string value) and are skipped naturally —
 * their resolved term CHILD items (pushed by the relation resolver's recursion)
 * carry the strings and ARE harvested.
 */
/** Harvest plain-text leaf strings from one emitted item's entries. */
function harvestEntryTexts(entries: unknown[]): string[] {
	const texts: string[] = [];
	for (const entry of entries) {
		const value = (entry as { value?: unknown } | null)?.value;
		if (typeof value !== 'string' || value === '') continue;
		const text = htmlToPlainText(value);
		if (text !== '') texts.push(text);
	}
	return texts;
}

/** Record an emitted nested (section, component) pair when it is not the host's own top component. */
function recordEmittedPair(
	item: DataItem,
	sectionTipo: string,
	hostSectionTipo: string,
	topComponentTipo: string,
	pairSeen: Set<string>,
	emittedPairs: GatedPair[],
): void {
	if (typeof item.tipo !== 'string' || item.tipo === '') return;
	if (sectionTipo === hostSectionTipo && item.tipo === topComponentTipo) return;
	const pairKey = `${sectionTipo}|${item.tipo}`;
	if (pairSeen.has(pairKey)) return;
	pairSeen.add(pairKey);
	emittedPairs.push({ sectionTipo, componentTipo: item.tipo });
}

/** Record a deep-resolved non-host target record locator. */
function recordTargetRef(
	item: DataItem,
	sectionTipo: string,
	hostSectionTipo: string,
	hostSectionId: number,
	targetSeen: Set<string>,
	targetRecords: TargetRecordRef[],
): void {
	const recId = parsePositiveRecordId(item.section_id);
	if (recId === null) return;
	if (sectionTipo === hostSectionTipo && recId === hostSectionId) return;
	const targetKey = `${sectionTipo}|${recId}`;
	if (targetSeen.has(targetKey)) return;
	targetSeen.add(targetKey);
	targetRecords.push({ sectionTipo, sectionId: recId });
}

function harvestLeafText(
	items: (SectionsEnvelope | DataItem)[],
	hostSectionTipo: string,
	hostSectionId: number,
	topComponentTipo: string,
): {
	text: string;
	sectionTipos: string[];
	emittedPairs: GatedPair[];
	targetRecords: TargetRecordRef[];
} {
	const parts: string[] = [];
	const sections = new Set<string>();
	const emittedPairs: GatedPair[] = [];
	const pairSeen = new Set<string>();
	const targetRecords: TargetRecordRef[] = [];
	const targetSeen = new Set<string>();
	for (const item of items) {
		if ((item as SectionsEnvelope).typo === 'sections') continue;
		const dataItem = item as DataItem;
		if (!Array.isArray(dataItem.entries)) continue;
		const itemTexts = harvestEntryTexts(dataItem.entries);
		if (itemTexts.length === 0) continue;
		parts.push(...itemTexts);
		const sectionTipo =
			typeof dataItem.section_tipo === 'string' && dataItem.section_tipo !== ''
				? dataItem.section_tipo
				: null;
		if (sectionTipo === null) continue;
		sections.add(sectionTipo);
		recordEmittedPair(
			dataItem,
			sectionTipo,
			hostSectionTipo,
			topComponentTipo,
			pairSeen,
			emittedPairs,
		);
		recordTargetRef(
			dataItem,
			sectionTipo,
			hostSectionTipo,
			hostSectionId,
			targetSeen,
			targetRecords,
		);
	}
	return { text: parts.join('\n'), sectionTipos: [...sections], emittedPairs, targetRecords };
}

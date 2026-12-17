/**
 * TAGS_PERSONS — the transcription "people talking" helper feed (PHP
 * component_text_area::get_tags_persons, class.component_text_area.php:1415).
 *
 * An oral-history transcription names its speakers constantly, so the editor
 * offers per-person insert buttons (and Ctrl+<n> shortcuts). WHICH components
 * hold the speakers is declared in the text_area's ontology
 * `properties.tags_persons`, keyed by RELATED section tipo:
 *
 *   { "oh1": [
 *       { "state":"a", "section_tipo":"oh1",    "component_tipo":"oh24" },   // informants portal
 *       { "state":"b", "section_tipo":"rsc167", "component_tipo":"rsc50" }   // interviewer (crew)
 *   ] }
 *
 * Entries whose `section_tipo` equals the HOST record's section resolve
 * against the host itself (any ontology `section_id` is stale data and is
 * overwritten — PHP :1454); other entries resolve once per RELATED record of
 * the config key's tipo (the related_sections locators). Each stored person
 * locator becomes one element with the ready-to-insert tag string.
 *
 * Wire law (WC-2026-08-10-section-id-int-canonical, repealing the STRING half
 * of WC-065): every section_id in the emitted PAYLOAD is canonical — a stored
 * numeric string becomes an int, an external remote id survives verbatim.
 *
 * (!) The `tag` field is an IN-TEXT MARKER, not payload: it is the exact byte
 * string inserted into the transcription, and its embedded locator JSON KEEPS
 * the historical string section_id (publication v1 LIKE-probes those bytes, and
 * the whole corpus of already-written marks uses that form). `buildTagPerson`
 * therefore takes a string-id locator BY TYPE — handing it the canonical int
 * form is a compile error, not a silent byte change. The client reconciles the
 * two sides with loose `==` (view_default_edit_text_area.js:1170).
 */

import { safe_tag_label } from '../../../../client/dedalo/core/component_text_area/js/tag_label.js';
import { chargeRequestBudget } from '../../api/request_budget.ts';
import type { StoredSectionId } from '../../concepts/locator.ts';
import { canonicalizeStoredSectionId } from '../../concepts/section_id.ts';
import type { MatrixRecord } from '../../db/matrix.ts';
import { readMatrixRecord } from '../../db/matrix.ts';
import { termByTipo } from '../../ontology/labels.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../../ontology/resolver.ts';
import { readComponentItems } from '../../resolve/component_data.ts';
import { currentApplicationLang, currentDataLang } from '../../resolve/request_lang.ts';
import { doorComponentAllowed, type ReadDoorScope } from '../../security/read_door.ts';
import { getTermByLocator, getTermTipos } from '../../ts_object/term_resolver.ts';

/**
 * LEGACY person name/surname component tipos — the shipped people section's
 * (rsc197) pair, which PHP hardcoded outright (get_tag_person_label $ar_tipos,
 * class.component_text_area.php:1600). Used ONLY when the target section's
 * section_map resolves no term scope at all: the section_map IS the label
 * definition (see getTagPersonLabel), and this pair exists solely so a people
 * section that predates section_maps keeps resolving as it did in v6.
 */
const LEGACY_NAME_TIPO = 'rsc85';
const LEGACY_SURNAME_TIPO = 'rsc86';

export interface TagsPersonsConfigEntry {
	section_tipo?: string;
	component_tipo?: string;
	state?: string;
	tag_id?: number | string;
	// KEPT UNION: ontology-authored `properties.tags_persons` bytes (strings in
	// every shipped config). Deliberately UNREAD — a self entry's stored id is
	// stale by definition and the host's own address wins (PHP :1454).
	section_id?: number | string;
	info?: string;
}

/**
 * The locator shape the IN-TEXT marker serializes — string section_id ONLY, so
 * the canonical int form cannot reach the marker bytes by accident (see header).
 */
export interface PersonMarkerLocator {
	section_tipo: string;
	section_id: string;
	component_tipo: string;
}

export interface PersonTagElement {
	type: 'person';
	/** OWNING record — the persons-modal grouping key, NOT the person. */
	section_tipo: string;
	section_id: StoredSectionId;
	/** Ready-to-insert wire tag: [person-a-1-DyaDa-data:{'…'}:data]. */
	tag: string;
	role: string;
	full_name: string;
	state: string;
	tag_id: number | string;
	/** Initials, the tag's visible label. */
	label: string;
	/** The PERSON record locator — tag identity on click/lookup (canonical id). */
	data: { section_tipo: string; section_id: StoredSectionId; component_tipo: string };
}

/**
 * The tag-safe label: '-'→'_', clipped to the grammar's 22 UTF-16 units WITHOUT
 * splitting a code point (RCZ-104) — the client's build_data_tag runs the SAME
 * bytes (tag_label.js), so a tag either side builds is storable and parses.
 */
export function personTagLabel(label: string): string {
	return safe_tag_label(label.trim());
}

/**
 * The PHP 3+2+2 initials of a resolved person label — first word 3, next two
 * words 2 each — counted in CODE POINTS (RCZ-104), never UTF-16 units.
 */
export function personInitials(fullName: string): string {
	const words = fullName.split(/[\s,;|]+/).filter((word) => word.length > 0);
	return (
		leadingCodePoints(words[0], 3) + leadingCodePoints(words[1], 2) + leadingCodePoints(words[2], 2)
	);
}

/** The first `count` CODE POINTS of `word` (never half a surrogate pair — RCZ-104). */
function leadingCodePoints(word: string | undefined, count: number): string {
	return word === undefined ? '' : Array.from(word).slice(0, count).join('');
}

/**
 * Build the person wire tag (PHP TR::build_tag 'person' case, class.TR.php:514).
 * The label field separator is '-', so labels are '-'→'_' sanitized and capped
 * at 22 chars (the v7 grammar RE_PERSON requires [^-]{0,22}; initials are ≤7
 * chars in practice, so real data is byte-identical to PHP, which trusted the
 * label). Data JSON swaps '"'→"'" — the payload lives in an HTML5 data-
 * attribute on the client (TR.php:504).
 */
export function buildTagPerson(
	state: string,
	tagId: number | string,
	label: string,
	locator: PersonMarkerLocator,
): string {
	const safeLabel = personTagLabel(label);
	const data = JSON.stringify(locator).replace(/"/g, "'");
	return `[person-${state}-${tagId}-${safeLabel}-data:${data}:data]`;
}

/**
 * Person display strings. The label definition belongs to the TARGET section:
 * its section_map term (scope 'default', with the standard main/thesaurus/
 * relation_list fallback walk) names the components that compose the record's
 * label — rsc197's rsc1023 declares default.term ["rsc86","rsc85"] — and
 * `getTermByLocator` is THE resolver every relation list already uses (cached,
 * lang-aware with hierarchy-main-lang fallback). The person tag shows the same
 * label as everywhere else in the app, and a people section with different
 * name components just declares its own section_map.
 *
 * initials = first word (3 chars) + next two words (2 chars each) of the
 * resolved label — the PHP 3+2+2 rule generalized to the section's own word
 * order (PHP hardcoded name+surname components and got the same split).
 * role = the ontology label of the SOURCE component (oh24 → "Informants").
 *
 * LEGACY: a target section whose section_map resolves NO term scope falls
 * back to the PHP-hardcoded rsc85/rsc86 pair (name first, v6 bytes).
 */
export async function getTagPersonLabel(locator: {
	section_tipo: string;
	section_id: StoredSectionId;
	component_tipo: string;
}): Promise<{ initials: string; full_name: string; role: string }> {
	let full_name = '';
	const termTipos = await getTermTipos(locator.section_tipo, 'default');
	if (termTipos.length > 0) {
		full_name = (await getTermByLocator(locator, currentDataLang(), true, 'default')) ?? '';
	} else {
		// Legacy pair (see module doc) — name first, like PHP composed it.
		let name = '';
		let surname = '';
		const table = await getMatrixTableFromTipo(locator.section_tipo);
		if (table !== null) {
			const record = await readMatrixRecord(
				table,
				locator.section_tipo,
				Number(locator.section_id),
			);
			if (record !== null) {
				const firstValue = async (tipo: string): Promise<string> => {
					const model = await getModelByTipo(tipo);
					if (model === null) return '';
					const items = readComponentItems(record, tipo, model);
					const first = items?.[0] as { value?: unknown } | undefined;
					return typeof first?.value === 'string' ? first.value : '';
				};
				name = (await firstValue(LEGACY_NAME_TIPO)).trim();
				surname = (await firstValue(LEGACY_SURNAME_TIPO)).trim();
			}
		}
		full_name = surname.length > 0 && name.length > 0 ? `${name} ${surname}` : name || surname;
	}

	const initials = personInitials(full_name);
	const role = (await termByTipo(locator.component_tipo, currentApplicationLang())) ?? '';
	return { initials, full_name: full_name.trim(), role };
}

/**
 * An owner's (section, source component) pair grant for the PERSONS hop,
 * memoized per (section, component) for ONE buildTagsPersons call only (the
 * map is created per call, never module-level). The read door records each
 * refusal itself (one notice per refused pair).
 */
async function ownerComponentGranted(
	scope: ReadDoorScope,
	granted: Map<string, boolean>,
	componentTipo: string,
	owner: { section_tipo: string; section_id: StoredSectionId },
): Promise<boolean> {
	const key = `${owner.section_tipo}\u0000${componentTipo}`;
	const known = granted.get(key);
	if (known !== undefined) return known;
	const allowed = await doorComponentAllowed(scope, {
		sectionTipo: owner.section_tipo,
		componentTipo,
		sectionId: owner.section_id,
	});
	granted.set(key, allowed);
	return allowed;
}

/**
 * The owners whose `componentTipo` the caller may read: an owner record's
 * persons component needs its own pair grant (section >= 1 + component >= 1),
 * exactly like the host tag-source hop of index/reference. A refused owner is
 * skipped. No principal (undefined scope or principal) = an internal read,
 * every owner passes.
 */
async function grantedOwners<Owner extends { section_tipo: string; section_id: StoredSectionId }>(
	scope: ReadDoorScope | undefined,
	granted: Map<string, boolean>,
	componentTipo: string,
	owners: Owner[],
): Promise<Owner[]> {
	if (scope?.principal === undefined) return owners;
	const readable: Owner[] = [];
	for (const owner of owners) {
		if (await ownerComponentGranted(scope, granted, componentTipo, owner)) readable.push(owner);
	}
	return readable;
}

/**
 * One owner record read on the request budget (the host's own row is already
 * loaded and costs nothing). WEIGHED BEFORE THE WORK (RCY-130 review, D2).
 */
export const PERSON_OWNER_UNITS = 10;

/** One distinct person's label (section_map term or legacy pair read + role label). */
export const PERSON_LABEL_UNITS = 10;

type Address = { section_tipo: string; section_id: StoredSectionId };

/** One config entry's readable owners — what phase 1 reads. */
interface OwnerPlan {
	/** The config key: the dedup scope (PHP resets $ar_resolved per key). */
	key: string;
	componentTipo: string;
	model: string;
	state: string;
	tagId: number | string;
	owners: Address[];
}

/** One distinct person of one owner — what phase 2 labels. */
interface PersonCandidate {
	plan: OwnerPlan;
	owner: Address;
	personLocator: { section_tipo: string; section_id: StoredSectionId; component_tipo: string };
	marker: PersonMarkerLocator;
}

/** The owners an entry reads: the host itself for a self entry (stale ontology id ignored — PHP :1454). */
function entryOwners(entry: TagsPersonsConfigEntry, host: Address, refs: Address[]): Address[] {
	return entry.section_tipo === host.section_tipo ? [host] : refs;
}

/** The related locators of one config key, canonicalized at the door (the feed may hand pre-sweep strings). */
function refsOf(relatedLocators: Address[], sectionTipo: string): Address[] {
	return relatedLocators
		.filter((l) => l.section_tipo === sectionTipo)
		.map((l) => ({
			section_tipo: l.section_tipo,
			section_id: canonicalizeStoredSectionId(l.section_id) as StoredSectionId,
		}));
}

/** The entry's tag state ('a' when unset or empty). */
function entryState(entry: TagsPersonsConfigEntry): string {
	return typeof entry.state === 'string' && entry.state.length > 0 ? entry.state : 'a';
}

/** A well-formed entry's plan (null when it names no component or its model is unknown). */
async function entryPlan(
	key: string,
	entry: TagsPersonsConfigEntry,
	owners: () => Promise<Address[]>,
): Promise<OwnerPlan | null> {
	if (typeof entry?.component_tipo !== 'string' || typeof entry.section_tipo !== 'string') {
		return null;
	}
	// Grants first (the door records each refusal), then the model — PHP order.
	const readable = await owners();
	const model = await getModelByTipo(entry.component_tipo);
	if (model === null) return null;
	return {
		key,
		componentTipo: entry.component_tipo,
		model,
		state: entryState(entry),
		tagId: entry.tag_id ?? 1,
		owners: readable,
	};
}

/** Every entry's plan, config order; each owner kept only when the caller may read its persons component. */
async function ownerPlans(
	config: Record<string, TagsPersonsConfigEntry[]>,
	host: Address,
	relatedLocators: Address[],
	scope: ReadDoorScope | undefined,
): Promise<OwnerPlan[]> {
	// Per-call memo of the owner (section, component) grants — dies with the call.
	const granted = new Map<string, boolean>();
	const plans: OwnerPlan[] = [];
	for (const [key, entries] of Object.entries(config)) {
		if (!Array.isArray(entries)) continue;
		const refs = refsOf(relatedLocators, key);
		for (const entry of entries) {
			const plan = await entryPlan(key, entry, () =>
				grantedOwners(
					scope,
					granted,
					entry.component_tipo as string,
					entryOwners(entry, host, refs),
				),
			);
			if (plan !== null) plans.push(plan);
		}
	}
	return plans;
}

/** Identity of an address among owners (both sides canonicalized first). */
const addressKey = (address: Address): string => `${address.section_tipo}_${address.section_id}`;

/** The owner reads phase 1 will pay: every owner but the already-loaded host. */
function ownerReadCount(plans: OwnerPlan[], hostKey: string, hostLoaded: boolean): number {
	let reads = 0;
	for (const plan of plans) {
		for (const owner of plan.owners) {
			if (!hostLoaded || addressKey(owner) !== hostKey) reads++;
		}
	}
	return reads;
}

/** An owner's row: the host's already-loaded one, else one read (null when gone or unaddressable). */
async function ownerRecord(
	owner: Address,
	hostKey: string,
	hostRecord: MatrixRecord | null,
): Promise<MatrixRecord | null> {
	if (hostRecord !== null && addressKey(owner) === hostKey) return hostRecord;
	const table = await getMatrixTableFromTipo(owner.section_tipo);
	if (table === null) return null;
	return readMatrixRecord(table, owner.section_tipo, Number(owner.section_id));
}

/** One stored portal item as a person candidate (null when it is no locator). */
function personCandidate(plan: OwnerPlan, owner: Address, item: unknown): PersonCandidate | null {
	const stored = item as {
		section_tipo?: unknown;
		section_id?: unknown;
		from_component_tipo?: unknown;
	};
	if (typeof stored.section_tipo !== 'string' || stored.section_id === undefined) return null;
	const componentTipo =
		typeof stored.from_component_tipo === 'string'
			? stored.from_component_tipo
			: plan.componentTipo;
	return {
		plan,
		owner,
		// PAYLOAD form — canonical id (int for a matrix address, verbatim for a
		// remote id). This is what `data` carries.
		personLocator: {
			section_tipo: stored.section_tipo,
			section_id: canonicalizeStoredSectionId(stored.section_id) as StoredSectionId,
			component_tipo: componentTipo,
		},
		// IN-TEXT MARKER form — string id, historical bytes (see header).
		// Deliberately NOT derived from `personLocator` so the type keeps the two apart.
		marker: {
			section_tipo: stored.section_tipo,
			section_id: String(stored.section_id),
			component_tipo: componentTipo,
		},
	};
}

/** One owner's persons not yet seen under its config key (marks them seen). */
function ownerCandidates(
	plan: OwnerPlan,
	owner: Address,
	record: MatrixRecord | null,
	seen: Set<string>,
): PersonCandidate[] {
	if (record === null) return [];
	const candidates: PersonCandidate[] = [];
	for (const item of readComponentItems(record, plan.componentTipo, plan.model) ?? []) {
		const candidate = personCandidate(plan, owner, item);
		if (candidate === null || seen.has(addressKey(candidate.personLocator))) continue;
		seen.add(addressKey(candidate.personLocator));
		candidates.push(candidate);
	}
	return candidates;
}

/**
 * Phase 1: read every owner and collect its persons, DEDUPED PER CONFIG KEY
 * (PHP resets $ar_resolved per key: one person may appear under two groups).
 */
async function collectCandidates(
	plans: OwnerPlan[],
	hostKey: string,
	hostRecord: MatrixRecord | null,
): Promise<PersonCandidate[]> {
	const resolved = new Map<string, Set<string>>();
	const candidates: PersonCandidate[] = [];
	for (const plan of plans) {
		const seen = resolved.get(plan.key) ?? new Set<string>();
		resolved.set(plan.key, seen);
		for (const owner of plan.owners) {
			const record = await ownerRecord(owner, hostKey, hostRecord);
			candidates.push(...ownerCandidates(plan, owner, record, seen));
		}
	}
	return candidates;
}

/** Phase 2: one candidate's wire element. */
async function personElement(candidate: PersonCandidate): Promise<PersonTagElement> {
	const { plan, owner, personLocator, marker } = candidate;
	const label = await getTagPersonLabel(personLocator);
	return {
		type: 'person',
		section_tipo: owner.section_tipo,
		section_id: owner.section_id,
		tag: buildTagPerson(plan.state, plan.tagId, label.initials, marker),
		role: label.role,
		full_name: label.full_name,
		state: plan.state,
		tag_id: plan.tagId,
		label: personTagLabel(label.initials),
		data: personLocator,
	};
}

/**
 * The full tags_persons payload for one host record (PHP get_tags_persons).
 *
 * WEIGHED BEFORE THE WORK (RCY-130 review, D2): the owner reads are charged on
 * the request budget before any is read, and the distinct persons' labels
 * before any is resolved — a related feed of thousands of owners refuses
 * request.budget_exceeded instead of reading them.
 *
 * @param config the text_area's `properties.tags_persons` object.
 * @param host the record the text_area belongs to (e.g. rsc167/528).
 * @param hostRecord the already-loaded host row (the emit path has it).
 * @param relatedLocators the related-records locators (the related_sections
 *   sections item value) — owners for non-self config entries.
 */
export async function buildTagsPersons(
	config: Record<string, TagsPersonsConfigEntry[]>,
	host: Address,
	hostRecord: MatrixRecord | null,
	relatedLocators: Address[],
	scope: ReadDoorScope | undefined,
): Promise<PersonTagElement[]> {
	// Both sides of the host identity go through the SAME canonicalization, so a
	// pre-sweep '528' and a post-sweep 528 land on one key instead of two.
	const self = {
		section_tipo: host.section_tipo,
		section_id: canonicalizeStoredSectionId(host.section_id) as StoredSectionId,
	};
	const hostKey = addressKey(self);
	const plans = await ownerPlans(config, self, relatedLocators, scope);
	chargeRequestBudget(
		ownerReadCount(plans, hostKey, hostRecord !== null) * PERSON_OWNER_UNITS,
		'tags_persons.owners',
	);
	const candidates = await collectCandidates(plans, hostKey, hostRecord);
	chargeRequestBudget(candidates.length * PERSON_LABEL_UNITS, 'tags_persons.labels');
	const result: PersonTagElement[] = [];
	for (const candidate of candidates) result.push(await personElement(candidate));
	return result;
}

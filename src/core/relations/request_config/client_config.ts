import { isJsonObject } from '../../concepts/guards.ts';
/**
 * THE CLIENT-CONFIG DOOR — `resolveClientConfig(rqo, principal)` (RC deep
 * audit G1, owner ruling D1 2026-11-30; WC-2026-12-05-client-config-door).
 *
 * WHY. An rqo `source.properties` REPLACES the element's ontology properties as
 * the feed of every request_config builder (own_config.ts step 1, the section
 * read's column map and page defaults, the context's request_config). Before
 * this door the client's object went in unjudged: its show map was "own
 * config" and raised to read (RCX-013), its sqo carried any `fixed_filter`
 * (`component_data` walks, `hierarchy_terms` subtree walks — RCX-014/121),
 * any `filter_by_list` datalist (RCX-017) and ontology-only section sources
 * (`hierarchy_types` / `field_value` — RCX-119).
 *
 * THE RULE (D1). The ontology is the ONLY inherited source. The door picks a
 * SERVER-DERIVABLE base (client_config_candidates.ts: the element's own
 * effective properties, or a tool ddo_map entry's properties for a tool the
 * principal holds) and builds the judged properties FROM THAT BASE. From the
 * client it takes only:
 *   - PRESENTATION keys (view, mode, css, show_interface, data_limit, …;
 *     `source.columns_map`; per ddo view / width / label …) — applied;
 *   - PAGINATION (`sqo.limit` / `sqo.offset`, `show.sqo_config.limit/offset`) —
 *     applied, clamped at CLIENT_MAX_LIMIT;
 *   - COLUMN ORDER and a SUBSET of the base's ddos (each client ddo must match
 *     an unused base ddo by tipo + parent + section_tipo) — the base's ddo
 *     objects, in the client's order;
 *   - NARROWING of the configured target sections (owner addition to D1): a
 *     client `sqo.section_tipo` (client grammar only) must resolve to a SUBSET
 *     of the base item's targets; every narrowed section is grant-judged
 *     (section read ≥ 1) and dropped when not readable; none left = refused.
 * Server-owned keys (`tool_config` — the server enriches it on emission) are
 * never taken from the client. EVERY other key the client sends must equal
 * the base's value (an echo is harmless) or the read is refused with
 * `request.config_override_refused`, naming the key path. When no base
 * accepts the client object, the refusal names the own base's offending key.
 *
 * THE GATE BY CONSTRUCTION. The builders take `JudgedConfig`, a branded type
 * only this module mints (`mint` is not exported): `tsc` refuses a raw
 * `source.properties` at every seam (own_config.ts, element_node.ts,
 * structure_context.ts, section/read.ts). Behaviour matrix:
 * test/unit/client_config_door_native.test.ts.
 *
 * Projects and record scope are not this door's job: every record a judged
 * config reaches is read through the principal-scoped search / record gates.
 */

import { CLIENT_MAX_LIMIT } from '../../concepts/sqo.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import type { Principal } from '../../security/permissions.ts';
import { ownCandidate, toolEntryCandidates } from './client_config_candidates.ts';
import type { ParsedRequestConfigItem, RequestConfigContext } from './explicit.ts';

declare const JUDGED: unique symbol;

/**
 * Element properties the client-config door built (see module header). The
 * brand makes the door the only producer the type system accepts.
 */
export type JudgedConfig = Readonly<Record<string, unknown>> & { readonly [JUDGED]: true };

/** The ONE mint — module-private by construction. */
function mint(properties: Record<string, unknown>): JudgedConfig {
	return properties as unknown as JudgedConfig;
}

/** Top-level property keys a client may set (presentation only). */
export const PRESENTATION_KEYS: ReadonlySet<string> = new Set([
	'view',
	'mode',
	'css',
	'show_interface',
	'data_limit',
	'children_view',
	'fields_separator',
	'records_separator',
	'with_value',
	'label',
	'default_view',
]);

/** Keys the SERVER owns: the base value always stands, the client's is discarded. */
export const SERVER_OWNED_KEYS: ReadonlySet<string> = new Set(['tool_config']);

/** `source` keys a client may set (column layout). */
const SOURCE_PRESENTATION_KEYS: ReadonlySet<string> = new Set(['columns_map']);

/** Per-ddo keys a client may set on a base ddo it keeps. */
export const DDO_PRESENTATION_KEYS: ReadonlySet<string> = new Set([
	'view',
	'width',
	'label',
	'info',
	'column_id',
	'in_mosaic',
	'hover',
	'fields_separator',
	'records_separator',
]);

/** Pagination keys (sqo and show.sqo_config). */
const PAGINATION_KEYS: ReadonlySet<string> = new Set(['limit', 'offset']);

/** The ddo-map slots of a request_config item. */
const DDO_SLOTS: ReadonlySet<string> = new Set(['show', 'search', 'choose']);

/** The element the door judges for. */
export interface ClientConfigTarget {
	readonly tipo: string;
	readonly sectionTipo: string;
	readonly mode: string;
	readonly model: string;
}

/** Internal: a refusal while judging against ONE base (the next base may still accept). */
class OverrideRefusal extends Error {
	constructor(readonly keyPath: string) {
		super(keyPath);
	}
}

/** What one judgement pass needs. */
interface JudgeContext {
	readonly principal: Principal | undefined;
	readonly configContext: RequestConfigContext;
	/**
	 * The resolved targets of the base's item at `position`, for an item that
	 * declares none (lazy) — that item's OWN, never the union of every item's;
	 * none when the built items do not line up with the base's.
	 */
	readonly itemTargets: (position: number) => Promise<string[]>;
	/** The request_config item being judged (judgeRequestConfig sets it). */
	readonly position: number;
}

function refuse(keyPath: string): never {
	throw new OverrideRefusal(keyPath);
}

/** An echo of the base value is harmless; anything else at a non-judged key is refused. */
function requireEqual(clientValue: unknown, baseValue: unknown, keyPath: string): void {
	if (!Bun.deepEquals(clientValue, baseValue)) refuse(keyPath);
}

/** A pagination number, clamped at CLIENT_MAX_LIMIT; refused when not a non-negative integer. */
function clampPagination(value: unknown, keyPath: string): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) refuse(keyPath);
	return Math.min(value, CLIENT_MAX_LIMIT);
}

/** Judge a client ddo against the unused base ddos; returns the kept base ddo. */
function judgeDdo(
	clientDdo: unknown,
	unused: Record<string, unknown>[],
	keyPath: string,
): Record<string, unknown> {
	if (!isJsonObject(clientDdo)) refuse(keyPath);
	const index = unused.findIndex(
		(base) =>
			base.tipo === clientDdo.tipo &&
			Bun.deepEquals(base.parent, clientDdo.parent) &&
			Bun.deepEquals(base.section_tipo, clientDdo.section_tipo),
	);
	if (index < 0) refuse(`${keyPath}.tipo`);
	const [base] = unused.splice(index, 1) as [Record<string, unknown>];
	const kept = structuredClone(base);
	for (const [key, value] of Object.entries(clientDdo)) {
		if (DDO_PRESENTATION_KEYS.has(key)) kept[key] = structuredClone(value);
		else requireEqual(value, base[key], `${keyPath}.${key}`);
	}
	return kept;
}

/** A client ddo_map: a SUBSET of the base's ddos, in the client's order (column order). */
function judgeDdoMap(clientMap: unknown, baseMap: unknown, keyPath: string): unknown {
	if (Bun.deepEquals(clientMap, baseMap)) return structuredClone(baseMap);
	if (!Array.isArray(clientMap)) refuse(keyPath);
	const unused = (Array.isArray(baseMap) ? baseMap : []).filter(isJsonObject);
	return clientMap.map((ddo, position) => judgeDdo(ddo, unused, `${keyPath}[${position}]`));
}

/** `show.sqo_config`: pagination only. */
function judgeSqoConfig(clientConfig: unknown, baseConfig: unknown, keyPath: string): unknown {
	if (!isJsonObject(clientConfig)) return requireEqualAndKeep(clientConfig, baseConfig, keyPath);
	const judged: Record<string, unknown> = isJsonObject(baseConfig)
		? structuredClone(baseConfig)
		: {};
	for (const [key, value] of Object.entries(clientConfig)) {
		if (PAGINATION_KEYS.has(key)) judged[key] = clampPagination(value, `${keyPath}.${key}`);
		else requireEqual(value, judged[key], `${keyPath}.${key}`);
	}
	return judged;
}

function requireEqualAndKeep(clientValue: unknown, baseValue: unknown, keyPath: string): unknown {
	requireEqual(clientValue, baseValue, keyPath);
	return structuredClone(baseValue);
}

/** A ddo slot (show / search / choose): its ddo_map and sqo_config judged, the rest echoed. */
function judgeSlot(clientSlot: unknown, baseSlot: unknown, keyPath: string): unknown {
	if (!isJsonObject(clientSlot)) return requireEqualAndKeep(clientSlot, baseSlot, keyPath);
	const judged: Record<string, unknown> = isJsonObject(baseSlot) ? structuredClone(baseSlot) : {};
	for (const [key, value] of Object.entries(clientSlot)) {
		const path = `${keyPath}.${key}`;
		if (key === 'ddo_map') judged[key] = judgeDdoMap(value, judged[key], path);
		else if (key === 'sqo_config') judged[key] = judgeSqoConfig(value, judged[key], path);
		else requireEqual(value, judged[key], path);
	}
	return judged;
}

/** The sections a section_tipo declaration resolves to. */
async function resolveSections(declared: unknown, context: JudgeContext): Promise<string[]> {
	const { resolveSqoSectionTipos } = await import('./explicit.ts');
	return resolveSqoSectionTipos(declared, context.configContext);
}

/** Keep the sections the principal may read (section grant ≥ 1). */
async function readableSections(
	sections: string[],
	principal: Principal | undefined,
): Promise<string[]> {
	if (principal === undefined) return sections;
	const { getSectionPermissions } = await import('../../security/permissions.ts');
	const readable: string[] = [];
	for (const section of sections) {
		if ((await getSectionPermissions(principal, section)) >= 1) readable.push(section);
	}
	return readable;
}

/**
 * NARROWING (owner addition to D1): the client's sections, client grammar only,
 * must be a subset of the base's; each is grant-judged.
 */
async function judgeSectionTipo(
	clientValue: unknown,
	baseValue: unknown,
	context: JudgeContext,
	keyPath: string,
): Promise<unknown> {
	if (Bun.deepEquals(clientValue, baseValue)) return structuredClone(baseValue);
	const requested = await requestedSubset(clientValue, baseValue, context, keyPath);
	const readable = await readableSections(requested, context.principal);
	if (readable.length === 0) refuse(keyPath);
	return readable;
}

/**
 * The client's sections (client grammar), refused unless a non-empty subset of
 * the base's.
 *
 * JUDGED BEFORE RESOLVED (RC deep audit RCY-027). Resolution is ontology work —
 * one dd_ontology SELECT, one warn and one cached null per unknown tipo — and
 * the client grammar capped only source OBJECTS: a plain-string array of any
 * length (~760k tipos in one body) ran all of it before the subset refusal. Now
 * the trusted base is resolved FIRST, and the client's own names are judged
 * against it with no lookup: more names than the base has (a subset can never
 * need more), or any plain name the base does not hold, is refused before one
 * client string reaches the resolver.
 */
async function requestedSubset(
	clientValue: unknown,
	baseValue: unknown,
	context: JudgeContext,
	keyPath: string,
): Promise<string[]> {
	const { clientSectionTipoRefusal } = await import('./explicit.ts');
	if (clientSectionTipoRefusal(clientValue) !== null) refuse(keyPath);
	const configured = await configuredSections(baseValue, context);
	if (!clientNamesWithin(clientValue, configured)) refuse(keyPath);
	const requested = await resolveSections(clientValue, context);
	if (requested.length === 0 || requested.some((section) => !configured.includes(section)))
		refuse(keyPath);
	return [...new Set(requested)];
}

/**
 * The client's section NAMES (a plain string, a `{source:'section'}` value) are
 * no more than the base's and each one of them is a base section; `self` (at
 * most once, outside the count — it resolves to the owner, judged after). No
 * ontology lookup. Exported for its gate (client_config_door_native).
 */
export function clientNamesWithin(clientValue: unknown, configured: readonly string[]): boolean {
	const names = clientSectionNames(clientValue);
	const named = names.filter((name) => name !== 'self');
	// `self` rides beside the cap once (a narrowing [self, T1] over a base [T1]);
	// repeats of anything still count, so the resolution stays bounded by the base.
	if (named.length > Math.max(configured.length, 1) || names.length - named.length > 1)
		return false;
	return named.every((name) => configured.includes(name as string));
}

/** Every section name a client section_tipo declaration spells (grammar already judged). */
function clientSectionNames(clientValue: unknown): unknown[] {
	const entries = Array.isArray(clientValue) ? clientValue : [clientValue];
	const names: unknown[] = [];
	for (const entry of entries) {
		if (entry === null || typeof entry !== 'object') names.push(entry);
		else names.push(...sourceEntryNames(entry as { source?: unknown; value?: unknown }));
	}
	return names;
}

/** A client source object's names: `self` for `{source:'self'}`, else its values. */
function sourceEntryNames(entry: { source?: unknown; value?: unknown }): unknown[] {
	if (entry.source === 'self') return ['self'];
	return Array.isArray(entry.value) ? entry.value : [entry.value];
}

/** The base's sections; the item's own default targets when the base declares none. */
function configuredSections(baseValue: unknown, context: JudgeContext): Promise<string[]> {
	return baseValue === undefined
		? context.itemTargets(context.position)
		: resolveSections(baseValue, context);
}

/** An item's sqo: narrowing + pagination; every data key must echo the base. */
async function judgeSqo(
	clientSqo: unknown,
	baseSqo: unknown,
	context: JudgeContext,
	keyPath: string,
): Promise<unknown> {
	if (!isJsonObject(clientSqo)) return requireEqualAndKeep(clientSqo, baseSqo, keyPath);
	const judged: Record<string, unknown> = isJsonObject(baseSqo) ? structuredClone(baseSqo) : {};
	for (const [key, value] of Object.entries(clientSqo)) {
		const path = `${keyPath}.${key}`;
		if (PAGINATION_KEYS.has(key)) judged[key] = clampPagination(value, path);
		else if (key === 'section_tipo')
			judged[key] = await judgeSectionTipo(value, judged[key], context, path);
		else requireEqual(value, judged[key], path);
	}
	return judged;
}

/** One request_config item, index-aligned with the base's. */
async function judgeItem(
	clientItem: unknown,
	baseItem: unknown,
	context: JudgeContext,
	keyPath: string,
): Promise<unknown> {
	if (!isJsonObject(clientItem) || !isJsonObject(baseItem)) refuse(keyPath);
	const judged = structuredClone(baseItem);
	for (const [key, value] of Object.entries(clientItem)) {
		const path = `${keyPath}.${key}`;
		if (key === 'sqo') judged[key] = await judgeSqo(value, baseItem[key], context, path);
		else if (DDO_SLOTS.has(key)) judged[key] = judgeSlot(value, baseItem[key], path);
		else requireEqual(value, baseItem[key], path);
	}
	return judged;
}

/** `source.request_config`: the base's items, at most as many, each judged in place. */
async function judgeRequestConfig(
	clientItems: unknown,
	baseItems: unknown,
	context: JudgeContext,
): Promise<unknown> {
	const keyPath = 'source.request_config';
	if (Bun.deepEquals(clientItems, baseItems)) return structuredClone(baseItems);
	if (!Array.isArray(clientItems) || !Array.isArray(baseItems)) refuse(keyPath);
	if (clientItems.length > baseItems.length) refuse(keyPath);
	const judged: unknown[] = [];
	for (const [position, item] of clientItems.entries()) {
		const itemContext = { ...context, position };
		judged.push(await judgeItem(item, baseItems[position], itemContext, `${keyPath}[${position}]`));
	}
	return judged;
}

/** `source`: request_config judged, columns_map presentation, the rest echoed. */
async function judgeSource(
	clientSource: unknown,
	baseSource: unknown,
	context: JudgeContext,
): Promise<unknown> {
	if (!isJsonObject(clientSource)) return requireEqualAndKeep(clientSource, baseSource, 'source');
	const judged: Record<string, unknown> = isJsonObject(baseSource)
		? structuredClone(baseSource)
		: {};
	for (const [key, value] of Object.entries(clientSource)) {
		if (key === 'request_config')
			judged[key] = await judgeRequestConfig(value, judged[key], context);
		else if (SOURCE_PRESENTATION_KEYS.has(key)) judged[key] = structuredClone(value);
		else requireEqual(value, judged[key], `source.${key}`);
	}
	return judged;
}

/** The judged properties against ONE base, or an OverrideRefusal. */
async function judgeAgainst(
	clientProperties: Record<string, unknown>,
	base: Record<string, unknown>,
	context: JudgeContext,
): Promise<Record<string, unknown>> {
	const judged = structuredClone(base);
	for (const [key, value] of Object.entries(clientProperties)) {
		if (PRESENTATION_KEYS.has(key)) judged[key] = structuredClone(value);
		else if (SERVER_OWNED_KEYS.has(key)) continue;
		else if (key === 'source') judged[key] = await judgeSource(value, base[key], context);
		else requireEqual(value, base[key], key);
	}
	return judged;
}

/** The judgement context for one base. */
function judgeContextFor(
	target: ClientConfigTarget,
	base: Record<string, unknown>,
	principal: Principal | undefined,
): JudgeContext {
	const configContext: RequestConfigContext = {
		ownerTipo: target.tipo,
		ownerSectionTipo: target.sectionTipo,
		mode: target.mode,
		ownerIsSection: target.model === 'section',
	};
	let built: Promise<ParsedRequestConfigItem[]> | null = null;
	const builtItems = async () => {
		const { buildRequestConfigForElement } = await import('./build.ts');
		built ??= buildRequestConfigForElement(base, configContext);
		return built;
	};
	return {
		principal,
		configContext,
		position: 0,
		itemTargets: async (position) => {
			const { extractSqoSectionTipos } = await import('./explicit.ts');
			return itemTargetsAt(await builtItems(), base, position, extractSqoSectionTipos);
		},
	};
}

/**
 * The built item at `position`'s targets — only when the built items line up
 * with the base's own request_config items (one built per declared item);
 * otherwise none, so a narrowing is refused rather than judged against
 * another item's targets.
 */
function itemTargetsAt(
	built: readonly ParsedRequestConfigItem[],
	base: Record<string, unknown>,
	position: number,
	extract: (item: ParsedRequestConfigItem) => string[],
): string[] {
	const declared = isJsonObject(base.source) ? base.source.request_config : undefined;
	const declaredCount = Array.isArray(declared) ? declared.length : 1;
	const item = built.length === declaredCount ? built[position] : undefined;
	return item === undefined ? [] : extract(item);
}

/** Try one base; null when it refuses (the refusal key path is reported to `refusals`). */
async function tryBase(
	clientProperties: Record<string, unknown>,
	base: Record<string, unknown>,
	target: ClientConfigTarget,
	principal: Principal | undefined,
	refusals: string[],
): Promise<Record<string, unknown> | null> {
	try {
		return await judgeAgainst(clientProperties, base, judgeContextFor(target, base, principal));
	} catch (error) {
		if (!(error instanceof OverrideRefusal)) throw error;
		refusals.push(error.keyPath);
		return null;
	}
}

/** The client's `source.properties`, when it sent any. */
function clientPropertiesOf(rqo: unknown): unknown {
	const source = isJsonObject(rqo) ? rqo.source : undefined;
	return isJsonObject(source) ? source.properties : undefined;
}

function refusedError(target: ClientConfigTarget, keyPath: string): DedaloError {
	return new DedaloError('request.config_override_refused', {
		details: { key: keyPath },
		coordinates: { tipo: target.tipo, section_tipo: target.sectionTipo },
		message: `source.properties refused for '${target.tipo}' at '${keyPath}' (D1: only presentation keys, pagination, column order and target-section narrowing may differ from the ontology)`,
	});
}

/**
 * The server-derivable bases, in trial order: the element's own, then each held
 * tool's entry — except that a base the client's properties MATCH (equal once
 * presentation and server-owned keys are set aside) is tried first, so a tool
 * entry that differs from the own config only by keys it leaves out is still
 * selected as itself, never as the own config with the client's presentation.
 */
async function candidateBases(
	tipo: string,
	principal: Principal | undefined,
	clientProperties: Record<string, unknown>,
): Promise<Record<string, unknown>[]> {
	const toolEntries = await toolEntryCandidates(tipo, principal);
	const bases = [await ownCandidate(tipo), ...toolEntries.map((entry) => entry.properties)];
	const client = dataKeysOf(clientProperties);
	const matching = bases.filter((base) => Bun.deepEquals(dataKeysOf(base), client));
	return [...matching, ...bases.filter((base) => !matching.includes(base))];
}

/** The properties without presentation and server-owned keys (the data-selecting rest). */
function dataKeysOf(properties: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(properties).filter(
			([key]) => !PRESENTATION_KEYS.has(key) && !SERVER_OWNED_KEYS.has(key),
		),
	);
}

/**
 * THE DOOR. `undefined` when the rqo carries no `source.properties` (the
 * builders then read the ontology); otherwise the judged properties, or
 * `request.config_override_refused`.
 */
export async function resolveClientConfig(
	rqo: unknown,
	principal: Principal | undefined,
	target: ClientConfigTarget,
): Promise<JudgedConfig | undefined> {
	const clientProperties = clientPropertiesOf(rqo);
	if (clientProperties === undefined || clientProperties === null) return undefined;
	if (!isJsonObject(clientProperties)) throw refusedError(target, 'properties');
	return mint(await judgeAgainstBases(clientProperties, target, principal));
}

/** The first base the client's properties pass; else the first refusal, thrown. */
async function judgeAgainstBases(
	clientProperties: Record<string, unknown>,
	target: ClientConfigTarget,
	principal: Principal | undefined,
): Promise<Record<string, unknown>> {
	const refusals: string[] = [];
	for (const base of await candidateBases(target.tipo, principal, clientProperties)) {
		const judged = await tryBase(clientProperties, base, target, principal, refusals);
		if (judged !== null) return judged;
	}
	throw refusedError(target, refusals[0] ?? 'properties');
}

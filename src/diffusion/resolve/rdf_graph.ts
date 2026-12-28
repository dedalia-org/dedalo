/**
 * rdf GRAPH BUILDER — the runtime half of the PHP class.diffusion_rdf.php
 * build_rdf_node port (frozen :537-995; v6 core/diffusion/class.diffusion_rdf.php
 * where frozen v7 lost behaviour). T1-4 / O09.
 *
 * One published record → one RdfGraph: its class subject, the triples of
 * every property, portal sub-resources, typed resources and — through `rdf`
 * link nodes — the class subjects of linked records, all in ONE document
 * (PHP diffuse_rdf publishes the selection only; linked records are inlined,
 * never queued). Values come from the resolver's ONE chain walker
 * (env.resolveField — spec §6, no third walker); this module only turns the
 * walked atoms into triples, rule for rule:
 *
 * - default → literals PER PUBLISHED LANG. v6 iterated every lang of the data
 *   (`get_dato_full`); frozen v7 read DEDALO_DATA_LANG only, a regression the
 *   real v5/v6 documents (~10 xml:lang literals per predicate) contradict. The
 *   langs are the plan's main lang plus every other plan lang the values
 *   carry, in plan order; an end ddo missing in a lang takes its main-lang
 *   value, else '' (:785-818). Several values of one component in one record are
 *   one text, joined by ' | ' (v6). Then text_format (`${id}` → value, first value
 *   per id), php_formula {type:'empty'} (PHP empty() on the condition), or a
 *   ', ' join; strip_tags; an empty result publishes nothing.
 * - get_data_uri → the first stored IRI containing the base IRI
 *   (case-insensitive) as a resource;
 * - get_data_date → `value[get_date]` keys mapped through `format` → typed
 *   literals; get_data_number → the stored number's PHP type
 *   (integer/double) mapped through `format`;
 * - get_section_id → plain literal; get_resource_link → `<base><value>`;
 * - get_portal → a sub-resource linked only when one of its children
 *   produced a triple; entity_publication_uri → a standalone typed resource,
 *   the base IRI alone unless var_uri names a component;
 * - `rdf` link → the first DEDALO_DIFFUSION_RESOLVE_LEVELS publishable
 *   locators (non-locators, other sections, missing and unpublishable records
 *   are skipped and EXTEND the cap — :612-650) built with their class; a
 *   record the run's principal may not read (DIFF-C frontier, env.linkAllowed)
 *   is skipped the same way — it would otherwise reach the PUBLIC document.
 *   DEPTH-bounded by the same levels (RCY-247 — PHP had no depth bound, so a
 *   self/cyclic link class inlined the whole connected component into every
 *   document); the scan and the document are ceiling-bounded (env.linkSkipCeiling,
 *   env.documentRecordCeiling — operator keys) — loudly.
 *
 * Subject IRIs: the dd1010 publication-services record of
 * (DEDALO_ENTITY_ID, element service_type) — PHP resolve_entity_locator —
 * holds the base IRIs in a component_iri keyed by title. A base that does not
 * resolve REFUSES the subject (PHP built the relative junk IRI '' . id): the
 * record is not written (the resolver withdraws it — 'unpublish') and the run
 * report names element, class and title.
 */

import { config } from '../../config/config.ts';
import type { Sqo } from '../../core/concepts/sqo.ts';
import type { MatrixRecord } from '../../core/db/matrix.ts';
import { DedaloError } from '../../core/errors/index.ts';
import { readComponentItems } from '../../core/resolve/component_data.ts';
import { langTagFromCode } from '../../core/resolve/lang_names.ts';
import { runSearch } from '../../core/search/search_statement.ts';
import { buildSearchSql } from '../../core/search/sql_assembler.ts';
import type { MetaValueIR } from '../parsers/types.ts';
import type {
	PublicationPlan,
	RdfBaseRef,
	RdfClassPlan,
	RdfPropertyPlan,
	RdfUriSpec,
	SectionPlan,
} from '../plan/types.ts';
import { decodeMarkupKeptEntities, publicPublicationValue } from './default_value.ts';
import { MisconfiguredFieldError } from './misconfigured_field.ts';
import { phpStripTags } from './php_strip_tags.ts';
import { plainLiteral, RdfGraph, RdfLiteralError, typedLiteral } from './rdf_graph_ir.ts';

/** What the resolver lends the builder (no import back into resolver.ts). */
export interface RdfGraphEnv {
	plan: PublicationPlan;
	/** The SectionPlan whose rdfClass is `classTipo`. */
	sectionPlanOfClass(classTipo: string): SectionPlan | undefined;
	/** The ONE chain walker: a field's atoms for one record (no frontier). */
	resolveField(section: SectionPlan, fieldId: string, record: MatrixRecord): Promise<MetaValueIR[]>;
	loadRecord(sectionTipo: string, sectionId: number | string): Promise<MatrixRecord | null>;
	isPublishable(record: MatrixRecord): Promise<boolean>;
	/**
	 * The locators a relation component holds on `record` — stored, or COMPUTED for a model that
	 * stores nothing under its tipo (RDA-569: a link over component_relation_children read the
	 * stored slice only, and every document silently lacked the linked records).
	 */
	componentLocators(record: MatrixRecord, tipo: string, model: string): Promise<readonly unknown[]>;
	/**
	 * THE DIFF-C FRONTIER for a record an `rdf` link INLINES: may the run's
	 * principal read it? A linked record reaches the PUBLIC document exactly
	 * like a frontier row does, so it answers the same question the row path's
	 * frontier answers (processBatch, door 'diffusion.frontier'): refused ⇒
	 * DROPPED with a ledger line (never loaded, never unpublished), the run goes on.
	 */
	linkAllowed(sectionTipo: string, sectionId: number | string): Promise<boolean>;
	/**
	 * The verdict for a record a published TEXT addresses (a subject IRI built from a
	 * text value): the frontier AND the record is published (resolver
	 * textLinkVerdictOf — RCY-063). A refused or unpublished target's address mark is blanked.
	 */
	textLinkAllowed(sectionTipo: string, sectionId: number | string): Promise<boolean>;
	/** component_iri item id → resolved (label-frame) title. */
	iriTitles(record: MatrixRecord, iriTipo: string): Promise<Map<string, string>>;
	/** Run-scoped memo of resolved base IRIs ('' key parts → null = unresolvable). */
	baseMemo: Map<string, string | null>;
	/** DEDALO_DIFFUSION_RESOLVE_LEVELS — the `rdf` link item cap (BREADTH, per link). */
	maxLinkItems: number;
	/**
	 * DEDALO_DIFFUSION_RESOLVE_LEVELS — how many `rdf` link HOPS a document
	 * inlines (DEPTH, RCY-247): the primary is hop 0; a record at hop
	 * `maxLinkDepth` publishes its own triples but inlines no further — the same
	 * bound the row path's frontier applies level by level.
	 */
	maxLinkDepth: number;
	/** DEDALO_DIFFUSION_RDF_LINK_SKIP_CEILING — the skipped locators one link may examine (below). */
	linkSkipCeiling: number;
	/** DEDALO_DIFFUSION_RDF_DOCUMENT_RECORD_CEILING — the records one document may inline (below). */
	documentRecordCeiling: number;
}

/**
 * The work bounds of one document's link inlining (RCY-247, D2: typed, charged
 * BEFORE the work). Depth and breadth come from the plan's levels; these two
 * stop the cases levels cannot see:
 * - a link's locator scan: a skipped locator (another section, not readable,
 *   not publishable, missing) extends the item cap, so a record citing 100k
 *   unpublishable records walked all of them. At most `maxLinkItems +
 *   linkSkipCeiling` locators of one link are examined;
 * - the document: at most `documentRecordCeiling` records inlined into one
 *   document (breadth^depth grows fast when an operator raises the levels).
 * Both are operator keys (DEDALO_DIFFUSION_RDF_LINK_SKIP_CEILING,
 * DEDALO_DIFFUSION_RDF_DOCUMENT_RECORD_CEILING — the catalog holds the
 * defaults, 1000 and 10 000), carried in RdfGraphEnv (resolver rdfGraphEnvOf).
 * Reaching either is a LOUD `cut` naming the link: the document is PUBLISHED
 * bounded (the run report says it is incomplete) — never a silent cut, and
 * never a hold-back: the bound is deterministic (data volume), so holding the
 * record back would keep it unpublished on every run (review S2, RCY-091 ×
 * RCY-247). The resolver tells a cut from a failure (rdfRecordOutcome).
 */

/**
 * A property-level report. A FAILURE (no `cut`) — a property whose resolution
 * threw — holds the record back (RCY-091: the document would replace the
 * published one without that triple). A `cut` is a DETERMINISTIC bound of the
 * data, not a fault — a link past its ceilings (RCY-247), a linked record with
 * no subject IRI from its own var_uri data (RdfSubjectError source `record`,
 * and ONLY it; a missing dd1010 base is a definition error) — so the document still lands,
 * bounded, and the report names what it omits. Any other throw while building
 * a linked record (a transient read, a timeout) is a failure: retried next run,
 * never published as a smaller document.
 */
export interface RdfPropertyError {
	fieldId: string;
	message: string;
	/** true = a bound of the data; 'definition' = a MisconfiguredFieldError (the property can never resolve). */
	cut?: true | 'definition';
}

export interface RdfRecordGraph {
	graph: RdfGraph;
	errors: RdfPropertyError[];
}

/** dd1010 components the entity lookup keys on (PHP resolve_entity_locator). */
const SERVICES_SECTION = 'dd1010';
const SERVICES_ENTITY_COMPONENT = 'dd1016';
const ENTITIES_SECTION = 'dd1000';
const SERVICES_TYPE_COMPONENT = 'dd1037';
const SERVICE_TYPES_SECTION = 'dd1020';

/**
 * A subject IRI that cannot be built — refuses the subject, loudly. The
 * definition behind the publication (element, class, dd1010 services) is
 * what must be corrected, hence `ontology.invalid_node`. `source` says WHERE
 * the subject failed: `record` = the record's own var_uri data is empty (a
 * linked record like that is a deterministic CUT of the data); `definition`
 * = no base IRI in the publication services (dd1010) — a definition error,
 * so a linked record failing on it is a FAILURE (held back), never a cut.
 */
export class RdfSubjectError extends DedaloError {
	readonly reportSentence: string;
	readonly source: 'record' | 'definition';
	constructor(
		message: string,
		coordinates: Record<string, string>,
		source: 'record' | 'definition',
	) {
		super('ontology.invalid_node', { message, coordinates });
		this.name = 'RdfSubjectError';
		this.reportSentence = message;
		this.source = source;
	}
}

/**
 * A definition the graph cannot be built from (`ontology.invalid_node`), whose
 * sentence this module AUTHORS for the run report — tipos and the rule broken,
 * never a caught exception's text.
 */
class RdfBuildError extends DedaloError {
	readonly reportSentence: string;
	constructor(message: string) {
		super('ontology.invalid_node', { message });
		this.name = 'RdfBuildError';
		this.reportSentence = message;
	}
}

/**
 * The sentence a caught build failure puts in the run report (SEC-18 / A6):
 * an authored sentence (RdfSubjectError, RdfBuildError, RdfLiteralError) as
 * written; anything else — a database or file failure, an engine fault — is
 * LOGGED with its coordinates and named in the report by its code only.
 */
export function rdfReportSentence(error: unknown, where: string): string {
	if (
		error instanceof RdfSubjectError ||
		error instanceof RdfBuildError ||
		error instanceof RdfLiteralError
	) {
		return error.reportSentence;
	}
	console.error(`[diffusion] rdf build failed at ${where}:`, error);
	const code = error instanceof DedaloError ? error.code : 'internal.unexpected';
	return `${where}: build failed (${code}) — details in the server log`;
}

/** The dd1010 record of (entity, service type), memoized per run. */
export async function servicesRecord(env: RdfGraphEnv): Promise<MatrixRecord | null> {
	const serviceType = env.plan.rdf?.serviceType ?? '';
	const memoKey = `\u0000entity|${serviceType}`;
	if (env.baseMemo.has(memoKey)) {
		const id = env.baseMemo.get(memoKey);
		return id === null || id === undefined ? null : env.loadRecord(SERVICES_SECTION, id);
	}
	const locatorCondition = (component: string, section: string, id: string) => ({
		q: [{ section_id: id, section_tipo: section, from_component_tipo: component, type: 'dd151' }],
		q_operator: null,
		path: [
			{ section_tipo: SERVICES_SECTION, component_tipo: component, model: 'component_select' },
		],
	});
	const sqo: Sqo = {
		id: 'rdf_base_uri',
		mode: 'list',
		section_tipo: [SERVICES_SECTION],
		limit: 1,
		filter: {
			$and: [
				locatorCondition(
					SERVICES_ENTITY_COMPONENT,
					ENTITIES_SECTION,
					String(config.identity.entityId),
				),
				locatorCondition(SERVICES_TYPE_COMPONENT, SERVICE_TYPES_SECTION, serviceType),
			],
		},
	};
	const statement = await buildSearchSql(sqo);
	const rows = await runSearch<{ section_id: number }>(statement);
	const sectionId = rows[0]?.section_id ?? null;
	env.baseMemo.set(memoKey, sectionId === null ? null : String(sectionId));
	return sectionId === null ? null : env.loadRecord(SERVICES_SECTION, sectionId);
}

/**
 * The base IRI titled `baseTitle` in the services record (PHP
 * resolve_base_uri dd1010 branch). The title is the item's LABEL frame when
 * it has one (the v7 iri contract), else its legacy inline `title`.
 */
async function resolveBase(env: RdfGraphEnv, base: RdfBaseRef): Promise<string | null> {
	const memoKey = `${base.baseComponentTipo}|${base.baseTitle}`;
	if (env.baseMemo.has(memoKey)) return env.baseMemo.get(memoKey) ?? null;
	const record = await servicesRecord(env);
	let iri: string | null = null;
	if (record !== null) {
		const items = (readComponentItems(record, base.baseComponentTipo, 'component_iri') ?? []) as {
			id?: unknown;
			iri?: unknown;
			title?: unknown;
		}[];
		const frameTitles = await env.iriTitles(record, base.baseComponentTipo);
		for (const item of items) {
			const title = frameTitles.get(String(item.id)) ?? item.title;
			if (title === base.baseTitle && typeof item.iri === 'string' && item.iri !== '') {
				iri = item.iri;
				break;
			}
		}
	}
	env.baseMemo.set(memoKey, iri);
	return iri;
}

async function requireBase(env: RdfGraphEnv, base: RdfBaseRef, where: string): Promise<string> {
	const iri = await resolveBase(env, base);
	if (iri === null) {
		throw new RdfSubjectError(
			`${where}: no base IRI titled '${base.baseTitle}' in the publication services (dd1010) of entity ${config.identity.entityId} / service type '${env.plan.rdf?.serviceType ?? ''}'`,
			{ element: env.plan.elementTipo, title: base.baseTitle },
			'definition',
		);
	}
	return iri;
}

/**
 * A resource's IRI: base + record part + fragment (PHP resolve_var_uri). `partWithoutVarUri` is the
 * record part when no component gives it: the section_id for a class or a portal, nothing for a
 * typed resource, which names something every record shares (a dataset).
 */
async function subjectIri(
	env: RdfGraphEnv,
	spec: RdfUriSpec,
	record: MatrixRecord,
	where: string,
	partWithoutVarUri = String(record.section_id),
): Promise<string> {
	const base = await requireBase(env, spec, where);
	let part = '';
	if (spec.varUri === undefined) {
		part = partWithoutVarUri;
	} else {
		for (const { componentTipo, model } of spec.varUri) {
			const atoms = await publicPublicationValue(
				record,
				componentTipo,
				model,
				{ tipo: componentTipo },
				env.textLinkAllowed,
			);
			const mainLang = env.plan.langPolicy.mainLang;
			const atom =
				atoms.find((candidate) => candidate.lang === null) ??
				atoms.find((candidate) => candidate.lang === mainLang);
			const value = atom?.kind === 'scalar' ? atom.value : null;
			if (value === null || value === '') {
				throw new RdfSubjectError(
					`${where}: var_uri component '${componentTipo}' is empty on ${record.section_tipo}:${record.section_id} — no subject IRI`,
					{ element: env.plan.elementTipo, component: componentTipo },
					'record',
				);
			}
			part += String(value);
		}
	}
	return `${base}${part}${spec.fragment ?? ''}`;
}

/** Text entry of a literal property (PHP ddo_value {tipo,id,lang,value}). */
interface TextEntry {
	tipo: string | null;
	id: string | null;
	lang: string | null;
	value: string;
}

/**
 * A scalar atom's value for a PLAIN-TEXT literal: a markup-safe text_area value
 * gets its kept entities decoded before the caller's phpStripTags (RCX-041 —
 * PHP's html_entity_decode-then-strip_tags; the literal serializer escapes).
 */
function plainTextOf(value: unknown, meta: MetaValueIR['meta']): string {
	const text = String(value);
	return meta?.markupSafe === true ? decodeMarkupKeptEntities(text) : text;
}

/** Between the values of one component in one record (v6 component_input_text get_valor). */
const VALUES_SEPARATOR = ' | ';

/** One component of one record, reached by one path, in one language: what v6 read as ONE value. */
function valueSourceOf({ lang, meta }: MetaValueIR): string {
	return JSON.stringify([meta?.tipo, meta?.sourceId, lang, meta?.leafRecord, meta?.readPath]);
}

/** `more` after `value`, each trimmed, an empty one left out. */
function joinValues(value: string, more: string): string {
	return [value.trim(), more.trim()].filter((part) => part !== '').join(VALUES_SEPARATOR);
}

function textEntryOf({ meta }: MetaValueIR, lang: string | null, value: string): TextEntry {
	const id = meta?.sourceId ?? null;
	return { tipo: meta?.tipo ?? null, id: id === null ? null : String(id), lang, value };
}

/**
 * The texts of a literal property. Several values of ONE component in one record are one text,
 * joined by ' | '; those of different records, components or languages stay apart — so a template
 * takes the whole component of the FIRST record.
 */
function textEntriesOf(atoms: MetaValueIR[], where: string): TextEntry[] {
	const entries: TextEntry[] = [];
	const bySource = new Map<string, TextEntry>();
	for (const atom of atoms) {
		if (atom.kind === 'chain') {
			// A relation hop ending the chain (a relation_list ddo — PHP
			// class.diffusion_rdf.php :1083-1089 `$ddo_value->value = $value->
			// section_id`, lang null): one lang-less literal per linked record.
			entries.push(...atom.links.map((link) => textEntryOf(atom, null, String(link.sectionId))));
			continue;
		}
		if (atom.kind !== 'scalar') {
			throw new RdfBuildError(
				`${where}: a literal property resolved a '${atom.kind}' value — end its ddo chain on a text component`,
			);
		}
		if (atom.value === null) continue;
		const text = plainTextOf(atom.value, atom.meta);
		const source = valueSourceOf(atom);
		const known = bySource.get(source);
		if (known !== undefined) {
			known.value = joinValues(known.value, text);
			continue;
		}
		const entry = textEntryOf(atom, atom.lang, text);
		bySource.set(source, entry);
		entries.push(entry);
	}
	return entries;
}

/**
 * Replace every `${id}` of a template by the FIRST entry value per id; a
 * placeholder no entry names stays as written. ONE PASS over the TEMPLATE
 * (RCX-038): the retired str_replace chain substituted over the running
 * output, so a value carrying another placeholder's token (`${b}` typed into a
 * title) was itself replaced by the next entry — published text an editor did
 * not write. A value is inserted once and never re-read.
 * Exported for its gate (diffusion_rdf_template_single_pass.test.ts).
 */
export function fillTemplate(
	template: string,
	entries: readonly { id: string | null; value: string | null | undefined }[],
	nullAs: string,
): string {
	const values = new Map<string, string>();
	for (const entry of entries) {
		if (entry.id === null || values.has(entry.id)) continue;
		values.set(entry.id, entry.value ?? nullAs);
	}
	return fillPlaceholders(template, values);
}

/**
 * One pass over `template`, every `${id}` placeholder a value names replaced by it.
 * A `${id}` placeholder: `${`, then anything up to the FIRST `}` — the retired
 * /\$\{([^}]*)\}/g, scanned linearly (redos_lint_tripwire: the regex retried every
 * `${` to the end of a template with no `}`). No `}` after a `${` means none after
 * any later `${` either: the rest is literal.
 */
function fillPlaceholders(template: string, values: ReadonlyMap<string, string>): string {
	let out = '';
	let at = 0;
	for (;;) {
		const open = template.indexOf('${', at);
		if (open < 0) break;
		const close = template.indexOf('}', open + 2);
		if (close < 0) break;
		const id = template.slice(open + 2, close);
		out += template.slice(at, open) + (values.get(id) ?? template.slice(open, close + 1));
		at = close + 1;
	}
	return out + template.slice(at);
}

/** The default branch: one literal per published lang. */
function literalTriples(
	env: RdfGraphEnv,
	property: Extract<RdfPropertyPlan, { kind: 'literal' }>,
	atoms: MetaValueIR[],
	subject: string,
	graph: RdfGraph,
): boolean {
	const where = `rdf property '${property.nodeTipo}'`;
	const entries = textEntriesOf(atoms, where);
	const { langs, mainLang } = env.plan.langPolicy;
	const used = langs.filter(
		(lang) => lang === mainLang || entries.some((entry) => entry.lang === lang),
	);
	let produced = false;
	for (const lang of used) {
		const xmlLang = langTagFromCode(lang);
		if (xmlLang === null) {
			throw new RdfBuildError(
				`${where}: publication lang '${lang}' is no language code (xml:lang)`,
			);
		}
		const join = entries.filter((entry) => entry.lang === lang || entry.lang === null);
		for (const end of property.endDdos) {
			if (join.some((entry) => entry.tipo === end.tipo)) continue;
			const fallback = entries.find(
				(entry) => entry.lang === mainLang && entry.tipo === end.tipo && entry.id === end.id,
			);
			join.push({ tipo: end.tipo, id: end.id, lang, value: fallback?.value ?? '' });
		}
		let value: string;
		if (property.textFormat !== undefined) {
			value = fillTemplate(property.textFormat, join, '');
		} else if (property.emptyFormula !== undefined) {
			const condition = fillTemplate(property.emptyFormula.condition, join, ' ');
			value =
				condition === '' || condition === '0'
					? fillTemplate(property.emptyFormula.whenEmpty, join, ' ')
					: fillTemplate(property.emptyFormula.otherwise, join, ' ');
		} else {
			value = join.map((entry) => entry.value).join(', ');
		}
		const text = phpStripTags(value);
		if (text === '') continue;
		graph.add(subject, property.predicate, plainLiteral(text, xmlLang));
		produced = true;
	}
	return produced;
}

/** Atoms of a non-literal kind must be what the property reads. */
function unexpected(where: string, atom: MetaValueIR, wanted: string): DedaloError {
	return new RdfBuildError(`${where}: resolved a '${atom.kind}' value where ${wanted} is read`);
}

/** get_data_uri: the first stored IRI containing the base (strripos). */
async function dataUriTriple(
	env: RdfGraphEnv,
	property: Extract<RdfPropertyPlan, { kind: 'data_uri' }>,
	atoms: MetaValueIR[],
	subject: string,
	graph: RdfGraph,
): Promise<boolean> {
	const where = `rdf property '${property.nodeTipo}'`;
	const base = (await requireBase(env, property.base, where)).toLowerCase();
	for (const atom of atoms) {
		if (atom.kind !== 'json' || !Array.isArray(atom.value)) {
			throw unexpected(where, atom, 'a component_iri value');
		}
		for (const item of atom.value as { iri?: unknown }[]) {
			const iri = typeof item?.iri === 'string' ? item.iri : '';
			if (iri !== '' && iri.toLowerCase().includes(base)) {
				graph.add(subject, property.predicate, { kind: 'resource', uri: iri });
				return true;
			}
		}
	}
	return false;
}

/** get_data_date: `value[get_date]` key → typed literal through `format`. */
function dataDateTriples(
	property: Extract<RdfPropertyPlan, { kind: 'data_date' }>,
	atoms: MetaValueIR[],
	subject: string,
	graph: RdfGraph,
): boolean {
	const where = `rdf property '${property.nodeTipo}'`;
	let produced = false;
	for (const atom of atoms) {
		if (atom.kind !== 'date') throw unexpected(where, atom, 'a component_date value');
		const point = (atom.value as Record<string, unknown> | null)?.[property.getDate];
		if (point === null || typeof point !== 'object') continue;
		for (const [key, raw] of Object.entries(point as Record<string, unknown>)) {
			const datatype = property.format[key];
			if (datatype === undefined) continue;
			if (typeof raw !== 'number' && typeof raw !== 'string') continue;
			const phpType =
				typeof raw === 'string' ? 'string' : Number.isInteger(raw) ? 'integer' : 'double';
			graph.add(subject, property.predicate, typedLiteral(raw, phpType, datatype));
			produced = true;
		}
	}
	return produced;
}

/** get_data_number: the stored value's PHP type selects the datatype. */
function dataNumberTriples(
	property: Extract<RdfPropertyPlan, { kind: 'data_number' }>,
	atoms: MetaValueIR[],
	subject: string,
	graph: RdfGraph,
): boolean {
	const where = `rdf property '${property.nodeTipo}'`;
	let produced = false;
	for (const atom of atoms) {
		if (atom.kind !== 'scalar') throw unexpected(where, atom, 'a number');
		const value = atom.value;
		if (value === null || typeof value === 'boolean') continue;
		const phpType = typeof value === 'string' ? 'string' : (atom.meta?.phpNumberType ?? 'integer');
		const datatype = property.format[phpType];
		if (datatype === undefined) continue;
		graph.add(subject, property.predicate, typedLiteral(value, phpType, datatype));
		produced = true;
	}
	return produced;
}

/** Scalar / locator values as IRI parts (section_id, resource_link). */
function valueParts(atoms: MetaValueIR[], where: string): string[] {
	const parts: string[] = [];
	for (const atom of atoms) {
		if (atom.kind === 'scalar') {
			if (atom.value !== null && atom.value !== '') parts.push(plainTextOf(atom.value, atom.meta));
		} else if (atom.kind === 'chain') {
			for (const link of atom.links) parts.push(String(link.sectionId));
		} else {
			throw unexpected(where, atom, 'an id');
		}
	}
	return parts;
}

/** Mutable state of one record's graph build. */
interface BuildState {
	graph: RdfGraph;
	errors: RdfPropertyError[];
	/**
	 * `${classTipo}|${section_tipo}|${section_id}` already built (link cycles) →
	 * the SMALLEST link hop it was built at (RCZ-068): the walk is depth-first,
	 * so a record first reached on a deep path is re-expanded when a shorter
	 * path reaches it later — its links then go `levels` hops from THAT hop,
	 * as the row path's level-ordered frontier decides (a record within
	 * `levels` hops of the published one is never left out by locator order).
	 * Re-emitted triples are idempotent (RdfGraph.add dedupes).
	 */
	built: Map<string, LinkDepth>;
}

/** Where a property is built: its record's link HOP (0 = the published record). */
type LinkDepth = number;

async function chainProperty(
	env: RdfGraphEnv,
	section: SectionPlan,
	property: Exclude<RdfPropertyPlan, { kind: 'portal' | 'typed_resource' | 'link' }>,
	record: MatrixRecord,
	subject: string,
	graph: RdfGraph,
): Promise<boolean> {
	const atoms = await env.resolveField(section, property.fieldId, record);
	const where = `rdf property '${property.nodeTipo}'`;
	switch (property.kind) {
		case 'literal':
			return literalTriples(env, property, atoms, subject, graph);
		case 'data_uri':
			return dataUriTriple(env, property, atoms, subject, graph);
		case 'data_date':
			return dataDateTriples(property, atoms, subject, graph);
		case 'data_number':
			return dataNumberTriples(property, atoms, subject, graph);
		case 'section_id': {
			let produced = false;
			for (const part of valueParts(atoms, where)) {
				const text = phpStripTags(part);
				if (text === '') continue;
				graph.add(subject, property.predicate, plainLiteral(text, null));
				produced = true;
			}
			return produced;
		}
		case 'resource_link': {
			const base = property.base === null ? '' : await requireBase(env, property.base, where);
			const parts = valueParts(atoms, where);
			for (const part of parts) {
				graph.add(subject, property.predicate, { kind: 'resource', uri: `${base}${part}` });
			}
			return parts.length > 0;
		}
	}
}

/** One property of one record; failures land in state.errors, never abort the document. */
async function buildProperty(
	env: RdfGraphEnv,
	state: BuildState,
	section: SectionPlan,
	property: RdfPropertyPlan,
	record: MatrixRecord,
	subject: string,
	depth: LinkDepth,
): Promise<boolean> {
	try {
		switch (property.kind) {
			case 'portal': {
				const where = `rdf portal '${property.nodeTipo}'`;
				const uri = await subjectIri(env, property.subject, record, where);
				state.graph.resource(uri);
				let linked = false;
				for (const child of property.children) {
					if (await buildProperty(env, state, section, child, record, uri, depth)) {
						state.graph.add(subject, property.predicate, { kind: 'resource', uri });
						linked = true;
					}
				}
				return linked;
			}
			case 'typed_resource': {
				const where = `rdf typed resource '${property.nodeTipo}'`;
				const uri = await subjectIri(env, property.subject, record, where, '');
				state.graph.resource(uri, property.predicate);
				return false;
			}
			case 'link':
				await buildLinks(env, state, property, record, depth);
				return false;
			default:
				return await chainProperty(env, section, property, record, subject, state.graph);
		}
	} catch (error) {
		state.errors.push({
			fieldId: property.nodeTipo,
			message: rdfReportSentence(error, `rdf property '${property.nodeTipo}'`),
			...(error instanceof MisconfiguredFieldError ? { cut: 'definition' as const } : {}),
		});
		return false;
	}
}

/** The linked record a locator names, or null when it is skipped (the cap extends). */
async function linkedRecordOf(
	env: RdfGraphEnv,
	targetSectionTipo: string,
	locator: unknown,
): Promise<MatrixRecord | null> {
	const candidate = locator as { section_tipo?: unknown; section_id?: unknown } | null;
	const sectionId = candidate?.section_id;
	if (
		candidate === null ||
		typeof candidate !== 'object' ||
		candidate.section_tipo !== targetSectionTipo ||
		(typeof sectionId !== 'number' && typeof sectionId !== 'string')
	) {
		return null;
	}
	// DIFF-C: a linked record the run's principal cannot read is never read,
	// never inlined — a skip like any other (the cap extends).
	if (!(await env.linkAllowed(targetSectionTipo, sectionId))) return null;
	const linked = await env.loadRecord(targetSectionTipo, sectionId);
	if (linked === null || !(await env.isPublishable(linked))) return null;
	return linked;
}

/** A link bound reached: one loud property error naming the link (RCY-247). */
function linkBoundError(
	state: BuildState,
	property: Extract<RdfPropertyPlan, { kind: 'link' }>,
	record: MatrixRecord,
	bound: string,
): void {
	state.errors.push({
		fieldId: property.nodeTipo,
		message: `rdf link '${property.nodeTipo}' on ${record.section_tipo}/${record.section_id}: ${bound} — the document is incomplete`,
		cut: true,
	});
}

/**
 * `rdf` link: the linked records' class subjects, frontier-scoped, capped
 * (skip ⇒ cap extends), DEPTH-bounded (RCY-247: a self or cyclic link class
 * inlined the whole connected component into every document — levels only
 * capped breadth), the scan and the document ceiling-bounded.
 */
async function buildLinks(
	env: RdfGraphEnv,
	state: BuildState,
	property: Extract<RdfPropertyPlan, { kind: 'link' }>,
	record: MatrixRecord,
	depth: LinkDepth,
): Promise<void> {
	if (!(depth < env.maxLinkDepth)) return; // the configured levels: deeper is not inlined
	const target = env.sectionPlanOfClass(property.classTipo);
	if (target?.rdfClass === undefined) return; // compile-time guaranteed (rdfLinkErrors)
	const locators = await env.componentLocators(
		record,
		property.componentTipo,
		property.componentModel,
	);
	const scanBudget = env.maxLinkItems + env.linkSkipCeiling;
	let inlined = 0;
	for (let position = 0; position < locators.length && inlined < env.maxLinkItems; position++) {
		if (position >= scanBudget) {
			linkBoundError(state, property, record, `${env.linkSkipCeiling} skipped locators`);
			return;
		}
		const linked = await linkedRecordOf(env, target.sectionTipo, locators[position]);
		if (linked === null) continue;
		inlined++;
		if (state.built.size >= env.documentRecordCeiling) {
			linkBoundError(state, property, record, `${env.documentRecordCeiling} records inlined`);
			return;
		}
		try {
			await buildClass(env, state, target, target.rdfClass, linked, depth + 1);
		} catch (error) {
			// ONLY a linked record whose own var_uri data is empty (RdfSubjectError
			// source `record`) is a cut: named and OMITTED (its own data,
			// deterministic), the others still build, the document lands. Any other
			// throw — a database / file failure, a timeout, an engine fault, a
			// definition error (no dd1010 base for the linked class: source
			// `definition`) — is a FAILURE (no `cut`): the
			// document would be incomplete for a reason that is not the data's, so
			// rdfRecordOutcome holds the record back (round-2 RCY-091 S2).
			const report: RdfPropertyError = {
				fieldId: property.nodeTipo,
				message: rdfReportSentence(error, `rdf link '${property.nodeTipo}'`),
			};
			if (error instanceof RdfSubjectError && error.source === 'record') report.cut = true;
			// a record re-expanded at a smaller hop reports the same failure once
			if (
				!state.errors.some(
					(known) => known.fieldId === report.fieldId && known.message === report.message,
				)
			) {
				state.errors.push(report);
			}
		}
	}
}

/** One class subject + its properties for one record (at link hop `depth`). */
async function buildClass(
	env: RdfGraphEnv,
	state: BuildState,
	section: SectionPlan,
	rdfClass: RdfClassPlan,
	record: MatrixRecord,
	depth: LinkDepth,
): Promise<void> {
	const key = `${rdfClass.classTipo}|${record.section_tipo}|${record.section_id}`;
	const builtAt = state.built.get(key);
	if (builtAt !== undefined && builtAt <= depth) return;
	state.built.set(key, depth);
	const where = `rdf class '${rdfClass.classTipo}' (${section.tableName})`;
	const subject = await subjectIri(env, rdfClass.subject, record, where);
	state.graph.resource(subject, rdfClass.typeUri);
	for (const property of rdfClass.properties) {
		await buildProperty(env, state, section, property, record, subject, depth);
	}
}

/**
 * The graph of ONE published record. Throws when the record's own subject
 * IRI cannot be built (the record must not be written); property reports are
 * returned beside the graph — the resolver holds the record back on a failure
 * and publishes it on cuts alone (rdfRecordOutcome).
 */
export async function buildRdfRecordGraph(
	env: RdfGraphEnv,
	section: SectionPlan,
	record: MatrixRecord,
): Promise<RdfRecordGraph> {
	const rdfClass = section.rdfClass;
	if (rdfClass === undefined) {
		throw new DedaloError('internal.invariant', {
			message: `rdf graph: section '${section.sectionTipo}' has no compiled class`,
		});
	}
	const state: BuildState = { graph: new RdfGraph(), errors: [], built: new Map() };
	await buildClass(env, state, section, rdfClass, record, 0);
	return { graph: state.graph, errors: state.errors };
}

/** Test-only surface (engineering/CONVENTIONS.md §3). */
export const __test = { textEntriesOf };

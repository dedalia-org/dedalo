/**
 * CODE → RECORD ADDRESS, for the mapped-import doors (MARC21 through
 * `resolveMappedCodes`, Zotero through its whole-section twin; tool_import_rdf's
 * linked terms, matched by their IRI in a component_iri; the Zotero Series
 * links, import_link.ts).
 *
 * WHY THIS MODULE EXISTS (audit DATA-08, closed 2026-08-30). An import file
 * carries a FOREIGN identifier: a library control number, a Zotero key, an
 * accession number. The MARC door used to hand that value to the shared import
 * executor AS THE section_id — so a control number of '42' wrote onto record 42
 * of the target section, whatever curated record already lived there, and when
 * no such row existed `saveComponentData`'s upsert branch minted one at that
 * meaningless id (save_component.ts :1064). Both were reported as success.
 *
 * The frozen engine never confused the two: `get_section_id_from_code`
 * (v7_php_frozen tools/tool_import_marc21/class.tool_import_marc21.php :1202,
 * and its twin in tool_import_zotero :1085) SEARCHED the identifier against the
 * section's own CODE component and let `resolve_target_section` create a record
 * when the search found none. That is the law this module restores, in the
 * engine's own search path rather than in a second hand-rolled query.
 *
 * THREE PROPERTIES A CALLER GETS:
 *
 *   1. THE SEARCH IS THE ENGINE'S. The lookup is an ordinary SQO run through
 *      `buildSearchSql` — the same assembler the list, the picker and every
 *      other search go through — so a code lookup can never drift from what the
 *      operator sees when they search that component by hand.
 *   2. THE MATCH IS EXACT, BY A SECOND READ. The `=` operator compares
 *      `f_unaccent(value) = f_unaccent(q)` and strips quotes from q
 *      (builder_string.ts :225-233), which is the right NARROWING but is not
 *      identity: 'Núñez-1' and 'Nunez-1' are one candidate set, and so are
 *      "O'Brien-1" and 'OBrien-1'. An identifier that resolves to a
 *      LOOK-ALIKE's record is the very defect this module closes, so every
 *      candidate's stored value is read back and compared as bytes; only an
 *      exact (trimmed) equal is an address.
 *   3. AMBIGUITY IS A REFUSAL, NOT A FIRST ROW. PHP took `limit 1` and wrote
 *      into whichever record the planner returned first. If two records already
 *      carry the identifier, no answer is honest — the caller is told, and
 *      writes nothing.
 *
 * SELECT-ONLY: this module resolves an address and never writes one.
 *
 * THE ONE NAMED EXCEPTION (owner ruling 2026-11-17). The Zotero door's
 * `field_to_section_id` variable (`call-number`) IS a record address: Zotero has
 * no editable id, so the cataloguer writes the section_id there, by hand, on
 * purpose. It is not an external identifier that happens to be numeric — the
 * distinction this module exists for — and it never passes through a lookup:
 * the door hands it to the executor as `MappedRecord.address`
 * (import_execute.ts), which accepts one only from a door whose tool declares
 * it (`ToolServerModule.operatorAddressActions`). The Zotero KEY keeps this
 * module's law, and so does
 * every MARC21 identifier: MARC can never address by id (gate
 * marc_identity_native). The exception's own guard reads the record's stored
 * key here ({@link readStoredCodesForUpdate}).
 *
 * THE ONE WHOLE-SECTION LOOKUP (owner ruling 2026-11-18). Every lookup above is
 * the CALLER'S search: it sees the records the importer reaches and no other.
 * For an identifier that must be unique in the SECTION that is not enough — a
 * Zotero key held by a record of another project is invisible to it, so the
 * import wrote the key onto a second record. {@link resolveMappedCodesInWholeSection}
 * asks the same search as NOBODY (no principal: no projects filter, no dd478
 * allow-list), for the identity check only: it answers section_ids, never a
 * stored value, and marks every match `unscopedMatch` so the executor asks the
 * record door before anything is written (import_execute.ts property 7). A named
 * exemption — its callers are allow-listed, each with its reason, by
 * `test/unit/iri_label_unscoped_lookup_tripwire.test.ts`.
 *
 * The heavy edges (the search assembler, the ontology resolver, the matrix
 * reader) are DYNAMIC imports, as they are in this directory's neighbours
 * (import_conform.ts, import_csv.ts): the tools layer sits above core, and the
 * import doors keep their static edge set small so a parser stays loadable when
 * an unrelated module below fails to parse.
 */

import { isLiteralQ } from '../concepts/search_terms.ts';
import type { MatrixJsonbColumn } from '../db/matrix.ts';
import { DedaloError } from '../errors/index.ts';
import { decodeHtmlSpecialChars } from '../resolve/html_text.ts';
import type { Principal } from '../security/permissions.ts';
import type { CodeClaim, LinkField, MappedField, MappedRecord } from './import_execute.ts';

/** The component an identifier is matched against: the section's CODE component. */
export interface ImportCodeTarget {
	/** The section being imported into — the same one the records are written to. */
	sectionTipo: string;
	/** The code component inside it (PHP: the `id` map entry's ddo_map tipo). */
	componentTipo: string;
}

/**
 * How many candidate rows the narrowing search asks for.
 *
 * (!) It was 2, on the reasoning that ">1 is already a refusal, so a third row
 * cannot change the answer". That is true of MATCHES and false of CANDIDATES,
 * which is what this cap bounds. Property 2 above is the whole reason: the
 * search compares `f_unaccent(value)` with quotes stripped, so "O'Brien-1",
 * 'OBrien-1' and 'O Brien-1' are ONE candidate set while only one of them is the
 * identifier. With three such look-alikes the cap could evict the byte-exact row
 * from the window, `matches` came back empty, this function answered "no such
 * code" — and the importer CREATED A DUPLICATE of a record that already existed.
 *
 * The cap still exists (a mis-pointed config naming a component that holds the
 * same word on thousands of records must not drag a section through the door),
 * but it is now high enough that a real look-alike cluster fits inside it, and
 * TRUNCATION IS DETECTED rather than silently answered — see the refusal below.
 */
const CANDIDATE_CAP = 50;

/** The stored values of one component on one record, as comparable strings. */
/**
 * ONE STORED ITEM AS COMPARABLE TEXT, or null when it carries none.
 *
 * A literal component stores `{lang, value}`; a value-less model stores something
 * else entirely, and a numeric code is compared by its text. NO lang filter: an
 * identifier is an identifier in every language slice, and the search leaf that
 * produced the candidate matched across langs too. Exported for the one other
 * identity comparison an importer makes by hand — tool_import_rdf's intermediate
 * path walk (the leaf of a ddo_map path holding the resource's identifier) — so
 * the two can never disagree on what "the same identifier" means. `html`: the
 * component stores markup, and its value is compared on its text
 * ({@link paragraphAsText}).
 */
export function itemAsText(item: unknown, html = false): string | null {
	const value = item !== null && typeof item === 'object' ? identifierOf(item) : item;
	if (typeof value === 'string') return (html ? paragraphAsText(value) : value).trim();
	if (typeof value === 'number') return String(value);
	return null;
}

/**
 * Plain text as the ONE paragraph an HTML component (render 'html' —
 * component_text_area) stores it: `&`, `<`, `>`, `"` escaped, wrapped in `<p>`.
 * The importers that write remote text into such a component build the item with
 * this, and the code lookup narrows with it, so the two cannot drift.
 */
export function textAsParagraph(text: string): string {
	const escaped = text
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;');
	return `<p>${escaped}</p>`;
}

/** Plain text of several lines as markup: escaped ({@link textAsParagraph}), one paragraph per line. */
export function textAsParagraphs(text: string): string {
	return textAsParagraph(text).replaceAll(/\r\n|\r|\n/g, '</p><p>');
}

/** How a component stores a text: an iri, markup (render 'html' — component_text_area), or the text itself. */
async function textFormOf(componentTipo: string): Promise<'iri' | 'html' | 'text'> {
	// lazy:cold only a text to store or to search needs the ontology (module header)
	const { getModelByTipo } = await import('../ontology/resolver.ts');
	// lazy:cold only a text to store or to search needs the registry (module header)
	const { getComponentModel } = await import('../components/registry.ts');
	const model = await getModelByTipo(componentTipo);
	if (model === 'component_iri') return 'iri';
	return model !== null && getComponentModel(model)?.render === 'html' ? 'html' : 'text';
}

/**
 * Plain text as `componentTipo` stores it: markup in an HTML component, else the text itself.
 * What an importer that does not know the model of its target writes: raw, the save's sanitizer
 * cut '<title page>' out with all that followed, and line breaks did not show (RDF-21).
 */
export async function textAsStored(componentTipo: string, text: string): Promise<string> {
	return (await textFormOf(componentTipo)) === 'html' ? textAsParagraphs(text) : text;
}

/**
 * The text of a stored HTML identifier: ONE wrapping paragraph removed and the
 * escaping {@link textAsParagraph} applies undone (plus the apostrophe forms an
 * editor writes, and the numeric spellings of `& < > " '`), in ONE pass. Anything else is kept as it is: an identifier holding more
 * markup than one paragraph is compared on that markup, and matches nothing.
 */
export function paragraphAsText(markup: string): string {
	const inner = /^\s*<p>([\s\S]*)<\/p>\s*$/i.exec(markup)?.[1] ?? markup;
	// ONE pass (html_text): a chain decodes `&amp;` last to stay single-decode,
	// and the html_text_tripwire refuses any `&amp;` decode outside html_text.
	return decodeHtmlSpecialChars(inner, { apos: true });
}

/**
 * The identifier an OBJECT item carries: its `value` (the literal families), else
 * its `iri` (component_iri stores `{id, iri, lang, title?}` and has no `value` —
 * without this branch an IRI could never be matched, and an importer keyed on
 * one, tool_import_rdf, would create a duplicate on every run).
 */
function identifierOf(item: object): unknown {
	const { value, iri } = item as { value?: unknown; iri?: unknown };
	return value ?? iri;
}

/** How the identifier is searched for, and read back, in one component's family. */
interface CodeQuery {
	/** The search operator that NARROWS to the identifier. */
	operator: string;
	/** The term searched for. */
	q: string;
	/** The component stores markup: a stored value is compared on its text. */
	html: boolean;
}

/**
 * The search that NARROWS to the identifier in this component's family.
 *
 * '=' is the string family's equality (builder_string 'equal'), but the iri
 * family has no single-char '=' — `classifyIri` reads '=<q>' as CONTAINS and
 * strips every '=' out of q first, so an IRI with a query string ('?a=b') could
 * never be found. '==' is the iri family's EXACT leaf (`f_unaccent(iri) =
 * f_unaccent(q)`).
 *
 * An HTML component (component_text_area) stores the identifier as the
 * paragraph `textAsParagraph` makes of it, so it is searched AS that paragraph
 * — the plain text equals no stored value, the lookup answered "none", and every
 * import created the same record again — with '==' (the string family's exact
 * leaf keeps an apostrophe in q; '=' strips it). Either way the byte comparison
 * below still decides, on the stored value's text.
 */
async function codeQueryFor(componentTipo: string, wanted: string): Promise<CodeQuery> {
	const form = await textFormOf(componentTipo);
	if (form === 'iri') return { operator: '==', q: wanted, html: false };
	if (form === 'html') return { operator: '==', q: textAsParagraph(wanted), html: true };
	// '=' drops ONE pair of quotes around its term: a code of its own quotes gets another, and
	// so does one with a star at an edge, which unquoted is the wildcard (RDA-1590)
	const quoted = isLiteralQ(wanted) || wanted.startsWith('*') || wanted.endsWith('*');
	return { operator: '=', q: quoted ? `'${wanted}'` : wanted, html: false };
}

/**
 * The component's stored items, or NONE when this section cannot be read.
 *
 * Every un-readable shape answers with no items rather than a throw: a code lookup
 * that cannot read a section has found nothing there, which is a true answer and
 * keeps the caller's refusal logic in one place.
 */
async function readItems(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<unknown[]> {
	const { getMatrixTableFromTipo, getModelByTipo } = await import('../ontology/resolver.ts');
	const { isMatrixTable, readMatrixRecord } = await import('../db/matrix.ts');
	const { readComponentItems } = await import('../resolve/component_data.ts');
	const { resolveDataTipo } = await import('../ontology/alias.ts');
	const table = await getMatrixTableFromTipo(sectionTipo);
	// RCX-082: a component_alias stores under its TARGET's key — read the DATA tipo,
	// exactly as `storedKeyOf` does, or every alias lookup answers "none".
	const dataTipo = await resolveDataTipo(componentTipo);
	const model = await getModelByTipo(dataTipo);
	if (table === null || model === null || !isMatrixTable(table)) return [];
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	if (record === null) return [];
	return readComponentItems(record, dataTipo, model) ?? [];
}

async function storedValues(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
	html: boolean,
): Promise<string[]> {
	// A VIRTUAL section whose declared matrix_table is not a readable record store
	// (dd15 -> matrix_time_machine, flat columns) has no record to read;
	// `readMatrixRecord` would throw on it (assertMatrixTable). Same guard the
	// widget reader uses (widget_common.ts :246). Every un-readable shape answers
	// with no items rather than a throw: a code lookup that cannot read a section
	// has found nothing there, which is a true answer.
	const items = await readItems(sectionTipo, sectionId, componentTipo);
	const values: string[] = [];
	for (const item of items) {
		const text = itemAsText(item, html);
		if (text !== null) values.push(text);
	}
	return values;
}

/**
 * Property 2 in force: the search NARROWED, the byte comparison DECIDES.
 *
 * Each candidate's stored value is read back and compared as bytes, because the
 * search matched `f_unaccent(value)` with quotes stripped — a fold that makes
 * 'Núñez-1' and 'Nunez-1' one candidate set. Only an exact (trimmed) equal of
 * one of `wanted` is an address; resolving to a look-alike's record is the
 * defect this module closes.
 */
async function byteExactMatches(
	candidates: readonly number[],
	target: ImportCodeTarget,
	wanted: ReadonlySet<string>,
	html: boolean,
): Promise<number[]> {
	const matches: number[] = [];
	for (const sectionId of candidates) {
		const values = await storedValues(target.sectionTipo, sectionId, target.componentTipo, html);
		if (values.some((value) => wanted.has(value))) matches.push(sectionId);
	}
	return matches;
}

/**
 * The codes ONE record holds in `target`'s component — as the lookup compares
 * them (`itemAsText`) — read under the record's row lock, or null when no such
 * record exists. For the Zotero door's address guard: a record addressed by its
 * call-number may be written only if it holds no key, or the item's own; the
 * lock holds that answer to COMMIT, so two imports addressing one record cannot
 * both read "no key" and each write theirs. MUST run inside a transaction
 * (`readMatrixKeyForUpdate` refuses otherwise). Unscoped by design: it answers
 * a fact about the record being WRITTEN, and its values never leave the guard.
 */
export async function readStoredCodesForUpdate(
	target: ImportCodeTarget,
	sectionId: number,
): Promise<string[] | null> {
	const { readMatrixKeyForUpdate } = await import('../db/matrix_write.ts');
	const stored = await storedKeyOf(target);
	const items = await readMatrixKeyForUpdate(
		stored.table,
		target.sectionTipo,
		sectionId,
		stored.column,
		stored.dataTipo,
	);
	if (items === null) return null;
	return items.map((item) => itemAsText(item, stored.html)).filter((text) => text !== null);
}

/** Where one component's items are stored: table, column, key — and whether they are markup. */
async function storedKeyOf(
	target: ImportCodeTarget,
): Promise<{ table: string; column: MatrixJsonbColumn; dataTipo: string; html: boolean }> {
	const { getColumnNameByModel, getMatrixTableFromTipo, getModelByTipo } = await import(
		'../ontology/resolver.ts'
	);
	const { resolveDataTipo } = await import('../ontology/alias.ts');
	const { getComponentModel } = await import('../components/registry.ts');
	const table = await getMatrixTableFromTipo(target.sectionTipo);
	// The DATA tipo's model: a component_alias stores under its target's key and column.
	const dataTipo = await resolveDataTipo(target.componentTipo);
	const model = (await getModelByTipo(dataTipo)) ?? '';
	const column = getColumnNameByModel(model);
	if (table === null || column === null) {
		throw new DedaloError('internal.invariant', {
			message: `readStoredCodesForUpdate: ${target.sectionTipo}/${target.componentTipo} is not a stored component of a matrix section`,
			coordinates: { section_tipo: target.sectionTipo, component_tipo: target.componentTipo },
		});
	}
	const html = getComponentModel(model)?.render === 'html';
	return { table, column: column as MatrixJsonbColumn, dataTipo, html };
}

/** How a lookup is scoped beyond the principal's section grant. */
export interface CodeLookupOptions {
	/**
	 * Answer the identifier's EXISTENCE across every project, not only the
	 * principal's (the server-only `skip_projects_filter`). For a caller that
	 * LINKS to the record it finds and never writes into it unchecked:
	 * tool_import_rdf's linked terms (v6 `get_resource_match` searched them so —
	 * an authority record another project holds is linked, never duplicated;
	 * any write into it still passes the record-scope door). An updating import
	 * (MARC) keeps the default: it writes INTO the record it resolves.
	 */
	readonly skipProjectsFilter?: boolean;
}

/**
 * The record id whose code component holds EXACTLY `code`, or null when no
 * record carries it (the caller's cue to CREATE one).
 *
 * Throws `resource.conflict` when more than one record carries it: an
 * identifier that names two records names neither.
 *
 * The principal is the CALLER'S, never absent: `buildSearchSql` treats a missing
 * principal as an internal unscoped search, and resolving an import against
 * records the operator cannot see would let one project's import silently
 * update another's record (record_pool.ts states the same rule for the same
 * reason).
 */
export async function findSectionIdByCode(
	target: ImportCodeTarget,
	code: string,
	principal: Principal,
	options: CodeLookupOptions = {},
): Promise<number | null> {
	return holderOfCode(target, code, (filter, subject) =>
		candidateIds(target, filter, { principal, options, subject }),
	);
}

/**
 * The narrowing search of ONE lookup: the ids `filter` matches, a full window
 * refused naming `subject`. Who it asks AS is the closure's — the caller's
 * principal ({@link candidateIds}) or the whole section
 * ({@link wholeSectionSearch}); everything a lookup decides after it is shared.
 */
type CandidateSearch = (filter: Record<string, unknown>, subject: string) => Promise<number[]>;

/** {@link findSectionIdByCode}'s law over whichever search narrows. */
async function holderOfCode(
	target: ImportCodeTarget,
	code: string,
	search: CandidateSearch,
): Promise<number | null> {
	const wanted = code.trim();
	if (wanted === '') return null;
	const query = await codeQueryFor(target.componentTipo, wanted);
	const candidates = await search(
		{ $and: [codeLeaf(target, query)] },
		`The identifier '${wanted}'`,
	);
	const matches = await byteExactMatches(candidates, target, new Set([wanted]), query.html);
	if (matches.length === 0) return null;
	if (matches.length > 1) {
		const sentence =
			`The identifier '${wanted}' is held by more than one record of section ${target.sectionTipo} ` +
			`(${matches.join(', ')}), so it names none of them. Nothing was imported — resolve the duplicate ` +
			`codes in ${target.componentTipo} first.`;
		throw lookupConflict(target, sentence);
	}
	return matches[0] as number;
}

/**
 * EVERY record whose code component holds EXACTLY one of `codes` (trimmed,
 * blanks dropped), in ONE search — an `$or` of the same narrowing leaf
 * {@link findSectionIdByCode} uses, decided by the same byte-exact second read.
 * Distinct ids, in the search's order; none is `[]`. Whether several are an
 * answer is the caller's question (tool_import_rdf: a term's equivalents name ONE
 * record, or a conflict). A full candidate window throws `resource.conflict`, as
 * there: TRUNCATION IS NOT AN ANSWER. The caller bounds how many codes one call
 * carries (each is a leaf of one statement).
 */
export async function findSectionIdsByCodes(
	target: ImportCodeTarget,
	codes: readonly string[],
	principal: Principal,
	options: CodeLookupOptions = {},
): Promise<number[]> {
	const wanted = [...new Set(codes.map((code) => code.trim()).filter((code) => code !== ''))];
	if (wanted.length === 0) return [];
	const queries = await Promise.all(wanted.map((code) => codeQueryFor(target.componentTipo, code)));
	const candidates = await candidateIds(
		target,
		{ $or: queries.map((query) => codeLeaf(target, query)) },
		{ principal, options, subject: `The ${wanted.length} identifiers ('${wanted[0]}'…)` },
	);
	const html = queries.some((query) => query.html);
	return byteExactMatches(candidates, target, new Set(wanted), html);
}

/**
 * EVERY record of `target.sectionTipo` whose `target.componentTipo` holds a
 * value equal to `text` under the MATCH FOLD — `lower(f_unaccent(<match trim>(…)))`
 * on BOTH sides, computed by Postgres (db/matrix.ts
 * `readSectionIdsByFoldedValue`) — whole value, never a substring; ascending
 * by section_id; none is `[]`.
 *
 * Not the engine search, deliberately: the search has no whole-value folded
 * leaf ('=' / '==' are case-SENSITIVE `f_unaccent(a) = f_unaccent(b)`), so a
 * case-insensitive lookup through it can only NARROW with a substring leaf —
 * which the candidate cap then turns into a refusal the moment enough values
 * CONTAIN the text. One exact predicate in the record store's read home is
 * the whole answer, with no cap to hit.
 *
 * (!) UNSCOPED — A NAMED EXEMPTION. No principal, no record gate, no projects
 * filter. It exists for a shared VOCABULARY a caller LINKS to and never writes
 * into (T0-12: the component_iri label section dd1706; a scoped lookup there
 * forks the vocabulary per project). `unscopedReason` is REQUIRED and must
 * name why the call site may see past the importer's scope — an empty reason
 * is refused. Ids only; no stored value leaves this function. Its callers are
 * allow-listed by `test/unit/iri_label_unscoped_lookup_tripwire.test.ts`.
 */
export async function findSectionIdsByFoldedText(
	target: ImportCodeTarget,
	text: string,
	unscopedReason: string,
): Promise<number[]> {
	if (unscopedReason.trim() === '') {
		throw new DedaloError('internal.invariant', {
			message: 'findSectionIdsByFoldedText: an UNSCOPED lookup needs its named reason',
			coordinates: { section_tipo: target.sectionTipo, component_tipo: target.componentTipo },
		});
	}
	const { getColumnNameByModel, getMatrixTableFromTipo, getModelByTipo } = await import(
		'../ontology/resolver.ts'
	);
	const { readSectionIdsByFoldedValue } = await import('../db/matrix.ts');
	const { resolveDataTipo } = await import('../ontology/alias.ts');
	const table = await getMatrixTableFromTipo(target.sectionTipo);
	// RCX-082: the stored key of a component_alias is its target's (data) tipo.
	const dataTipo = await resolveDataTipo(target.componentTipo);
	const model = await getModelByTipo(dataTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (table === null || column !== 'string') {
		throw new DedaloError('internal.invariant', {
			message: `findSectionIdsByFoldedText: ${target.sectionTipo}/${target.componentTipo} is not a string-family component of a matrix section`,
			coordinates: { section_tipo: target.sectionTipo, component_tipo: target.componentTipo },
		});
	}
	return readSectionIdsByFoldedValue(table, target.sectionTipo, column, dataTipo, text);
}

/**
 * The search leaf that narrows to one identifier. q_operator '=' is the engine's
 * EXACT-match operator (the single-char twin of '=='; '==' for an IRI or HTML
 * component, see codeQueryFor); the value travels as `q`, never glued into the
 * operator string, so an identifier that happens to start with an operator
 * character ('*x', '-x') is still read as data.
 */
function codeLeaf(target: ImportCodeTarget, query: CodeQuery): Record<string, unknown> {
	return {
		q: query.q,
		q_operator: query.operator,
		path: [{ section_tipo: target.sectionTipo, component_tipo: target.componentTipo }],
	};
}

/** Who searches, how widely, and how a refusal names what was searched. */
interface CandidateScope {
	readonly principal: Principal;
	readonly options: CodeLookupOptions;
	/** The refusal's subject ("The identifier 'x'"). */
	readonly subject: string;
}

/**
 * The NARROWING search: the ids of the records `filter` matches, through the
 * engine's own assembler, as the caller's principal. A full window is REFUSED.
 */
async function candidateIds(
	target: ImportCodeTarget,
	filter: Record<string, unknown>,
	scope: CandidateScope,
): Promise<number[]> {
	return candidateWindow(target, filter, scope.subject, {
		principal: scope.principal,
		skipProjectsFilter: scope.options.skipProjectsFilter === true,
	});
}

/** The whole section: an INTERNAL search — no principal, so no record ACL of any kind. */
const WHOLE_SECTION = Symbol('whole section');

/** Who a narrowing search asks AS: a principal (the scoped lookups), or nobody. */
type SearchAs =
	| { readonly principal: Principal; readonly skipProjectsFilter: boolean }
	| typeof WHOLE_SECTION;

/**
 * The narrowing search as NOBODY, for {@link resolveMappedCodesInWholeSection}
 * alone — the one unscoped door of the code lookups. Same assembler, same
 * window, same truncation refusal as the scoped search.
 */
function wholeSectionSearch(target: ImportCodeTarget): CandidateSearch {
	return (filter, subject) => candidateWindow(target, filter, subject, WHOLE_SECTION);
}

/** One narrowing search: the ids `filter` matches as `searchAs`. A full window is REFUSED. */
async function candidateWindow(
	target: ImportCodeTarget,
	filter: Record<string, unknown>,
	subject: string,
	searchAs: SearchAs,
): Promise<number[]> {
	const { sanitizeClientSqo } = await import('../concepts/sqo.ts');
	const { buildSearchSql } = await import('../search/sql_assembler.ts');
	const { runSearch } = await import('../search/search_statement.ts');
	const sqo = sanitizeClientSqo({
		section_tipo: [target.sectionTipo],
		filter,
		limit: CANDIDATE_CAP,
	});
	// THE CAP THE SEARCH WILL ACTUALLY HONOUR. `sanitizeClientSqo` clamps `limit`
	// to DEDALO_SEARCH_CLIENT_MAX_LIMIT, a per-install key — so on an install
	// that lowered it, the window is SMALLER than CANDIDATE_CAP and comparing the
	// row count against the constant would never detect truncation: the exact
	// record could be evicted, the lookup answers null, and the importer
	// creates a duplicate. Read the number the sanitizer left.
	const effectiveCap = Number(sqo.limit ?? CANDIDATE_CAP);
	// Server-only (sanitizeClientSqo strips it from a client SQO): set after it.
	sqo.skip_projects_filter = searchAs === WHOLE_SECTION || searchAs.skipProjectsFilter;
	const built = await buildSearchSql(
		sqo,
		searchAs === WHOLE_SECTION
			? { idsOnly: true }
			: { principal: searchAs.principal, idsOnly: true },
	);
	const rows = (await runSearch(built)) as {
		section_id: number;
	}[];
	// TRUNCATION IS NOT AN ANSWER. A full window means the search may have had
	// more to give, so neither "none" nor "exactly one" is provable: the missing
	// candidates could hold the byte-exact identifier (answering null would make
	// the caller create a duplicate of an existing record) or a SECOND copy of it
	// (answering an address would write into one of two records that share it).
	// Both are the defects this module exists to close, so it refuses instead.
	if (rows.length >= effectiveCap) {
		const sentence =
			`${subject} matched the search cap of ${effectiveCap} candidate records ` +
			`in section ${target.sectionTipo}, so the result cannot be trusted either way — the ` +
			`record that truly holds it may lie outside that window. Nothing was imported. This ` +
			`almost always means ${target.componentTipo} is not an identifier component on this ` +
			`section (it holds a shared word rather than a unique code); check the import map.`;
		throw lookupConflict(target, sentence);
	}
	return rows.map((row) => Number(row.section_id));
}

/** The lookup's refusal: `resource.conflict`, its sentence public. */
function lookupConflict(target: ImportCodeTarget, sentence: string): DedaloError {
	return new DedaloError('resource.conflict', {
		message: sentence,
		publicMessage: sentence,
		coordinates: {
			section_tipo: target.sectionTipo,
			component_tipo: target.componentTipo,
		},
	});
}

/** A mapped record before its identifier became an address. */
export interface CodedRecord {
	/** The identifier the file carries (null = none: the record is created). */
	code: string | null;
	/**
	 * Other spellings of the SAME identifier a stored code may hold (Zotero: the
	 * item's full URI beside its key). Matched exactly too; two spellings that
	 * name two different records name neither.
	 */
	altCodes?: readonly string[];
	/**
	 * LEGACY spellings (Zotero: the bare key a record stored without its library,
	 * T1-7 library ruling 2026-11-27), asked ONLY when `code` + `altCodes` found
	 * no holder — so a holder of the scoped identity always wins over a legacy
	 * one, never "two records". MARC21 never sets it.
	 */
	fallbackCodes?: readonly string[];
	fields: MappedField[];
	links?: LinkField[];
}

/** The refusal of a batch whose identifiers cannot each name one record. */
function batchRefusal(sentence: string): DedaloError {
	return new DedaloError('request.invalid', { message: sentence, publicMessage: sentence });
}

/**
 * The ONE record `codes` (one identifier's spellings) name — each matched
 * EXACTLY in `target` — or null for none. Two spellings held by two different
 * records refuse (`request.invalid`): they name none of them. Two holders
 * of one spelling refuse from the lookup itself (`resource.conflict`).
 */
export async function findSectionIdByCodes(
	codes: readonly string[],
	target: ImportCodeTarget,
	principal: Principal,
): Promise<number | null> {
	return holderOfCodes(codes, target, (filter, subject) =>
		candidateIds(target, filter, { principal, options: {}, subject }),
	);
}

/** {@link findSectionIdByCodes}'s law over whichever search narrows. */
async function holderOfCodes(
	codes: readonly string[],
	target: ImportCodeTarget,
	search: CandidateSearch,
): Promise<number | null> {
	const found = new Set<number>();
	for (const code of codes) {
		const id = await holderOfCode(target, code, search);
		if (id !== null) found.add(id);
	}
	if (found.size > 1) {
		throw batchRefusal(
			`The identifier '${codes[0]}' and its other spelling '${codes.slice(1).join("', '")}' are held by ` +
				`different records of section ${target.sectionTipo} (${[...found].join(', ')}), so they name none of them. ` +
				`Nothing was imported — resolve the duplicate codes in ${target.componentTipo} first.`,
		);
	}
	return found.size === 1 ? ([...found][0] as number) : null;
}

/**
 * Turn the identifiers a mapped-import batch carries into record ADDRESSES
 * (PHP resolve_target_section / get_section_id_from_code, restored — audit
 * DATA-08), for the WHOLE batch BEFORE its first write. The MARC21 door's; the
 * Zotero KEY goes through the same law asked of the whole section
 * ({@link resolveMappedCodesInWholeSection}; its call-number address is the
 * door's own).
 *
 * Per record: no identifier ⇒ `sectionId: null` (the executor creates). An
 * identifier ⇒ the record whose code component (`idTarget`, searched in the
 * section being WRITTEN) holds EXACTLY it — or one of its `altCodes` — else
 * `null` again. The value is never cast to an id.
 *
 * TWO IDENTICAL IDENTIFIERS IN ONE BATCH REFUSE THE RUN (nothing written): the
 * second would resolve to `null` too and mint a duplicate, or overwrite what
 * the first just wrote. So does an identifier held by two records
 * (`resource.conflict`, from the lookup). `label` names the door's identifier
 * in the sentence ("identifier", "Zotero key").
 *
 * A stop (`signal`) ends the lookups between two records: the answer then holds only the
 * records resolved so far, never one whose holder was not asked (it would be CREATED).
 */
export async function resolveMappedCodes(
	mapped: readonly CodedRecord[],
	sectionTipo: string,
	idTarget: ImportCodeTarget | undefined,
	principal: Principal,
	signal?: AbortSignal,
): Promise<MappedRecord[]> {
	const target = idTarget && { sectionTipo, componentTipo: idTarget.componentTipo };
	const search: CandidateSearch =
		target === undefined
			? noSearch
			: (filter, subject) => candidateIds(target, filter, { principal, options: {}, subject });
	return resolveBatch(mapped, { target, label: 'identifier', search, signal, unscoped: false });
}

/**
 * {@link resolveMappedCodes} over the WHOLE SECTION (owner ruling 2026-11-18,
 * the Zotero key): the same batch law, the same exact match, asked as NOBODY —
 * an identifier held by ANY record of the section is seen, a record outside the
 * importer's projects included. For an identifier that must be unique in the
 * section, the caller's own scope is the wrong question: a key it cannot see is
 * a key the import would write onto a second record.
 *
 * (!) UNSCOPED — A NAMED EXEMPTION. `unscopedReason` is REQUIRED and names why
 * the call site may see past the importer's scope (an empty one is refused);
 * the callers are allow-listed by
 * `test/unit/iri_label_unscoped_lookup_tripwire.test.ts`. What leaves this
 * function is a section_id and nothing a record holds. Every match is marked
 * `unscopedMatch`: the executor asks the record door for it AS A RECORD before
 * any field (import_execute.ts property 7), so a record the importer may not
 * write refuses the item instead of being written into.
 */
export async function resolveMappedCodesInWholeSection(
	mapped: readonly CodedRecord[],
	sectionTipo: string,
	idTarget: ImportCodeTarget | undefined,
	unscopedReason: string,
	label = 'identifier',
	signal?: AbortSignal,
): Promise<MappedRecord[]> {
	if (unscopedReason.trim() === '') {
		throw new DedaloError('internal.invariant', {
			message: 'resolveMappedCodesInWholeSection: an UNSCOPED lookup needs its named reason',
			coordinates: { section_tipo: sectionTipo },
		});
	}
	const target = idTarget && { sectionTipo, componentTipo: idTarget.componentTipo };
	const search = target === undefined ? noSearch : wholeSectionSearch(target);
	const records = await resolveBatch(mapped, { target, label, search, signal, unscoped: true });
	return records.map((record) =>
		record.sectionId === null ? record : { ...record, unscopedMatch: true as const },
	);
}

/** The search of a batch with no code component: never asked (`resolveBatch`). */
const noSearch: CandidateSearch = async () => [];

/** How one batch is resolved: the code component, the refusal's label, the search, its scope. */
interface BatchLookup {
	target: ImportCodeTarget | undefined;
	label: string;
	search: CandidateSearch;
	/** The search sees the whole section (`resolveMappedCodesInWholeSection`). */
	unscoped: boolean;
	/** The job's stop, asked between two records. */
	signal: AbortSignal | undefined;
}

/** The batch law of {@link resolveMappedCodes}, over whichever search narrows. */
async function resolveBatch(
	mapped: readonly CodedRecord[],
	lookup: BatchLookup,
): Promise<MappedRecord[]> {
	const records: MappedRecord[] = [];
	const seen = new Set<string>();
	for (const record of mapped) {
		if (lookup.signal?.aborted === true) break;
		const sectionId =
			lookup.target === undefined
				? null
				: await addressForRecord(record, seen, { ...lookup, target: lookup.target });
		records.push({
			sectionId,
			fields: record.fields,
			...(record.links === undefined ? {} : { links: record.links }),
			...claimOf(record, lookup),
		});
	}
	return records;
}

/**
 * The SPELLINGS an identifier is claimed under (`CodeClaim.codes`): the code and
 * its `altCodes`, trimmed, blanks dropped. The ONE derivation — every door that
 * creates a record keyed by a code claims through it (import_execute.ts
 * `lockCodeClaim`), the bibliography acquisition included
 * (tools/tool_bibliography_acquisition/server/lib/domain/publication_claim.ts), so
 * two doors keying one section + component can never spell one identifier apart.
 */
export function claimSpellings(code: string, altCodes: readonly string[] = []): string[] {
	return [code, ...altCodes].map((spelling) => spelling.trim()).filter((s) => s !== '');
}

/**
 * The record's identifier CLAIM for the executor (`MappedRecord.codeClaim`,
 * RCD-22): the plan was made outside any transaction, so a record planned as a
 * create or an address claims its spellings and asks THIS lookup again, in its
 * transaction. None without an identifier or a code component.
 */
function claimOf(record: CodedRecord, lookup: BatchLookup): { codeClaim?: CodeClaim } {
	const target = lookup.target;
	if (target === undefined || record.code === null) return {};
	return {
		codeClaim: {
			sectionTipo: target.sectionTipo,
			componentTipo: target.componentTipo,
			codes: claimSpellings(record.code, record.altCodes),
			holder: () => holderOfRecord(record, target, lookup.search),
			...(lookup.unscoped ? { unscoped: true as const } : {}),
		},
	};
}

/** Claim one code for this batch, refusing a code another record already carried. */
function claimBatchCode(code: string, seen: Set<string>, label: string): void {
	if (seen.has(code)) {
		throw batchRefusal(
			`The ${label} '${code}' is carried by more than one record of this import, ` +
				`so it does not identify one record. Nothing was imported — fix the file.`,
		);
	}
	seen.add(code);
}

/** One record's address (null = create), refusing a code the batch already carried. */
async function addressForRecord(
	record: CodedRecord,
	seen: Set<string>,
	lookup: BatchLookup & { target: ImportCodeTarget },
): Promise<number | null> {
	if (record.code === null) return null;
	claimBatchCode(record.code, seen, lookup.label);
	return holderOfRecord(record, lookup.target, lookup.search);
}

/**
 * The record holding a coded record's identifier: its spellings first, then —
 * only when none holds them — its legacy `fallbackCodes`. Asked at plan time
 * and again under the executor's claim ({@link claimOf}).
 */
async function holderOfRecord(
	record: CodedRecord,
	target: ImportCodeTarget,
	search: CandidateSearch,
): Promise<number | null> {
	const scoped = await holderOfCodes(
		[record.code ?? '', ...(record.altCodes ?? [])],
		target,
		search,
	);
	const fallback = record.fallbackCodes ?? [];
	if (scoped !== null || fallback.length === 0) return scoped;
	return holderOfCodes(fallback, target, search);
}

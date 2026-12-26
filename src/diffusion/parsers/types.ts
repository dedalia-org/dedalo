/**
 * Runtime parser contract (DIFFUSION_SPEC §5, DIFFUSION_PLAN D3-P1).
 *
 * The community compatibility surface of diffusion is the set of
 * `"class::method"` fn names stored in institution ontologies. At plan-compile
 * time those names SPLIT: rewriters are consumed into plan structure and never
 * execute, while the survivors here are genuine PURE value transforms run by
 * the record pipeline: `ValueIR[] in → ValueIR[] out`, no I/O, no clock, no DB.
 * Relation terms are prefetched by the resolver into chain links, so nothing
 * in this subtree may ever import from core/db or be async.
 */

import type { ValueIR } from '../resolve/record_ir.ts';

/** Per-run language configuration handed to every runtime parser. */
export interface ParserContext {
	/** Target output languages (old engine langs_config.langs). */
	langs: string[];
	/** Fallback language (old engine langs_config.main_lang), null = none. */
	mainLang: string | null;
	/**
	 * The output ceiling of the FIELD being transformed, in UTF-8 bytes (RCZ-179): its MariaDB
	 * column's storage limit (sql_generator.ts columnStorageBytes), else
	 * MEDIUMTEXT_STORAGE_BYTES. A parser whose output can grow multiplicatively charges against
	 * it as it builds (mapCustom); absent = MEDIUMTEXT_STORAGE_BYTES.
	 */
	fieldOutputMaxBytes?: number;
	/**
	 * Publication lang → its words for the units of a period (resolve/period_words.ts, from the
	 * label catalogs; handed in because a parser reads nothing itself). A lang without an entry
	 * has no catalog of its own.
	 */
	periodWords?: ReadonlyMap<string, PeriodWords>;
}

/** The unit words of a period, in one language. */
export interface PeriodWords {
	years: string;
	months: string;
	days: string;
}

/**
 * MariaDB MEDIUMTEXT's storage limit (L < 2^24 bytes) — the widest text column the SQL writer
 * declares (sql_generator.ts sqlTypeFor), so the ceiling of a field whose target gives none
 * (a non-MariaDB format, a non-text column type). ONE source: columnStorageBytes reads it too.
 */
export const MEDIUMTEXT_STORAGE_BYTES = 16_777_215;

/**
 * One link followed on the way to a value: the relation (the ddo that reads it), the link's position
 * in its list (the same record linked twice is two links) and the record it points to.
 */
export interface ReadLink {
	relation: string;
	position: number;
	record: string;
}

/** A runtime parser: pure transform over typed value atoms. Empty array = "no data" (the oracle's null). */
export type RuntimeParserFn = (
	values: ValueIR[],
	options: Record<string, unknown>,
	ctx: ParserContext,
) => ValueIR[];

/**
 * Provenance the resolver stamps on atoms (as an extra `meta` property) so
 * parsers can zip and group values exactly like the old engine did with its
 * data_item fields. record_ir.ts deliberately does not know about this bag —
 * it is a parser-subsystem contract, invisible to projection and writers.
 */
export interface ValueMeta {
	/** The ddo placeholder id ('a','b',…) or dataframe id — oracle data_item.id. */
	sourceId?: string | number | null;
	/** Source component tipo — the column identity merge() groups by. */
	tipo?: string | null;
	/** Originating record section_id (relation/portal provenance). */
	sectionId?: string | number | null;
	/** Originating record section_tipo. */
	sectionTipo?: string | null;
	/**
	 * The record this value was READ from, when it lies below the field's first hop ("tipo_id").
	 * `sectionId`/`sectionTipo` are the FIRST-hop record there, the one the cell's rows group by, so
	 * two authors of one linked publication share them. A language fallback needs this one
	 * (parsers/lang_views.ts, rule 1).
	 */
	leafRecord?: string;
	/**
	 * Every link followed from the field's own record to the one this value was read from, outermost
	 * first. The steps that fill a template per row pair values by it (parsers/record_rows.ts).
	 */
	readPath?: readonly ReadLink[];
	/**
	 * SOURCE-GROUP ORDINAL. v6's resolve_value loops the field's own locator
	 * list and json_encodes EACH source's result separately, imploding the
	 * encoded arrays with ' | ' (class.diffusion_sql.php :5241-5299) — so one
	 * cell holds several arrays, not one merged array. This is the index of the
	 * originating locator inside that list; atoms that do not descend from such
	 * a hop leave it undefined and collapse exactly as before.
	 *
	 * The INDEX, not the locator identity: a source that cites the record twice
	 * must produce the group twice, which is what get_diffusion_dato does.
	 */
	chainGroup?: number;
	/**
	 * rdf get_data_number only (FieldPlan.leafNumberTypes): the PHP type
	 * json_decode gives the STORED number token — 'double' when it carries '.',
	 * 'e' or 'E', else 'integer'. Read from the record's raw jsonb text.
	 */
	phpNumberType?: 'integer' | 'double';
	/**
	 * component_date only: this date's position in its component's stored list, from 0. The resolver
	 * emits one atom per stored date; parser_date's `keys` counts the dates left in this order (RDA-880).
	 */
	entryIndex?: number;
	/**
	 * RCX-041: the value is published HTML whose markup-significant entities
	 * (`&amp; &lt; &gt; &quot; &#039;`) were KEPT encoded (default_value.ts
	 * decodeHtmlEntities — component_text_area). An HTML sink publishes it as is;
	 * a PLAIN-TEXT sink (an RDF literal, a strip_tags map) completes the decode
	 * first (decodeMarkupKeptEntities), as PHP's html_entity_decode-then-strip_tags
	 * did, so 'Tom &amp; Jerry' publishes as 'Tom & Jerry'.
	 */
	markupSafe?: true;
	/**
	 * RDF-51: get_first picked this value, the only one of its language, out of SEVERAL sources. It
	 * keeps its own source for a step that composes; a cell that ends here shows it alone
	 * (parsers/lang_views.ts, asCellValues).
	 */
	picked?: true;
	/**
	 * The atom is a ddo `empty_value` standing in for a record without a value. It
	 * names the HOP, not a source component, so a column-aware merge gives it the
	 * first column (WC-2026-12-24-diffusion-merge-values).
	 */
	placeholder?: true;
}

/** A ValueIR atom possibly carrying parser provenance. */
export type MetaValueIR = ValueIR & { meta?: ValueMeta };

/**
 * The old engine's data_item working shape, used INSIDE parser bodies only.
 * Keeping the oracle field names (id/tipo/lang/section_id/section_tipo) makes
 * every ported body line-diffable against the old engine for parity review;
 * item_bridge.ts converts to/from ValueIR at the boundary.
 */
export interface ParserItem {
	id: string | number | null;
	value: unknown;
	tipo: string | null;
	lang: string | null;
	/** Oracle field, union KEPT: parser bodies pass the IR/published form
	 * through (raw stored bytes of an unswept install, an external remote id, or
	 * an int address) and some emit it into the MariaDB target, whose string
	 * shape is a pinned edge — WC-2026-08-10-section-id-int-canonical. */
	section_id: string | number | null;
	section_tipo: string | null;
	/** See ValueMeta.leafRecord — the record the value was read from, below the first hop. */
	leafRecord?: string;
	/** See ValueMeta.readPath — the links followed to the record the value was read from. */
	readPath?: readonly ReadLink[];
	/** Source-group ordinal — see ValueMeta.chainGroup. Carried through the
	 * bridge so the collapse step can rebuild v6's per-source arrays. */
	chainGroup?: number;
	/** See ValueMeta.entryIndex — the stored date's position. */
	entryIndex?: number;
	/** See ValueMeta.markupSafe — carried through the bridge for plain-text parser sinks. */
	markupSafe?: true;
	/** See ValueMeta.picked — one of the values get_first picked, out of several sources. */
	picked?: true;
	/** See ValueMeta.placeholder. */
	placeholder?: true;
}

/** An oracle-shaped parser body; null = "no data" (wrapped to [] by the bridge). */
export type ItemParserFn = (
	items: ParserItem[],
	options: Record<string, unknown>,
	ctx: ParserContext,
) => ParserItem[] | null;

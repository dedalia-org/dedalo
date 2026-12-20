/**
 * GOVERNING DDO — the server's own, INTERNAL ddo (plan Q3.4, 2026-12-20).
 *
 * TWO TYPES, TWO JOBS. `Ddo` (concepts/ddo.ts) is the zod WHITELIST a CLIENT
 * ddo_map is parsed through: its job is to refuse and strip what a caller may
 * not send, and its type is whatever that schema infers. The server's own ddos
 * — the children an element's config declares (relations/element_node.ts
 * `ElementNode.children`), a section column derived from a config line
 * (section/read.ts `sectionColumnDdo`), a stage-one map built from the
 * ontology (`ProcessedDdo`), the raw authored entries of a list cell
 * (`RawConfigDdo`) — were never parsed by that schema, carry fields it strips
 * on purpose (`model`, `properties`, `parent_grouper`, …), and were typed either
 * `Record<string, unknown>` or, by an `as unknown as` cast, `Ddo`. One type doing
 * both jobs is what put a dozen double casts into the read path: every hand-off
 * between the two shapes erased the type to cross.
 *
 * THIS is the internal shape: zod-free (a leaf — no runtime import), a
 * guaranteed string `tipo` (every resolution step keys on it), the governing
 * fields the read path reads typed as the ontology authors them, and an index
 * signature for the authoring fields the server forwards verbatim. A client
 * `Ddo` IS a GoverningDdo (asserted at compile time in concepts/ddo.ts), so a
 * function that takes a GoverningDdo takes both; the reverse needs the parse.
 *
 * WHAT IT DOES NOT DO: it validates nothing at runtime. A producer builds one
 * with a string `tipo` and the compiler checks the literal — no cast is needed
 * for that; a value of unknown shape (an authored ddo_map entry) is admitted
 * through `isGoverningDdo`, which config_ddo_map.ts applies, dropping a
 * tipo-less entry loudly (gated in external_multi_source_native).
 */

export interface GoverningDdo {
	/** Component (or section) tipo to resolve — always present. */
	tipo: string;
	/** Ontology typo discriminator, present in some authored ddos. */
	typo?: string;
	/** Target section(s); 'self' = the current section. A LIST is a set of targets. */
	section_tipo?: string | string[];
	/** Parent tipo in the ddo_map tree; 'self' = direct child of the caller. */
	parent?: string;
	/** Render mode: edit | list | search | … */
	mode?: string;
	/** Language override ('lg-*'). */
	lang?: string;
	/** Custom view name (the client sends null for a column with no view). */
	view?: string | null;
	/** UI label (a stage-one map carries null for an unlabelled one). */
	label?: string | null;
	/** Resolved model — server-side ddos carry it; the client whitelist strips it. */
	model?: string;
	/** Glue for multi-value display. */
	fields_separator?: string;
	/** Glue for record arrays. */
	records_separator?: string;
	/** Prepend the parent chain to the display value. */
	value_with_parents?: boolean;
	/** Table column identifier (list mode). */
	column_id?: string;
	/** CSS width hint. */
	width?: string;
	/** Mosaic layout flag. */
	in_mosaic?: boolean;
	/** Show this ddo's value as the row tooltip (portal mosaic). */
	hover?: boolean;
	/** Pagination limit (0 = all). */
	limit?: number;
	/** Pagination offset. */
	offset?: number;
	/** Authoring fields the server forwards verbatim (properties, parent_grouper, …). */
	[field: string]: unknown;
}

/** True for an object carrying a non-empty string `tipo` — the one runtime door into the type. */
export function isGoverningDdo(value: unknown): value is GoverningDdo {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		typeof (value as { tipo?: unknown }).tipo === 'string' &&
		(value as { tipo: string }).tipo !== ''
	);
}

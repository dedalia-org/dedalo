/**
 * SCALAR BOUNDS — the ONE declaration of how long a wire scalar may be, and how
 * big the untyped `options` bag may get, at the SINGLE parse door every API
 * request passes through (`server.ts` → `rqoSchema.safeParse`).
 *
 * THE DEFECT THIS CLOSES (audit 2026-08-26 SEC-21, S2, measured). Nothing in the
 * request contract bounded a string. The login handler reads
 * `String(options.username ?? '')`, the body ceiling is 256 MiB and the shipped
 * nginx configs allow `client_max_body_size 300m`, so ONE UNAUTHENTICATED login
 * POST carrying a 32 MiB username measured 67,109,061 bytes durably written to
 * `matrix_activity` in 3.16 s — inside the database `pg_dump` copies on every
 * backup. A volume defect at an unauthenticated door is a recovery defect.
 *
 * WHY HERE AND NOT AT THE HANDLER. A per-handler clamp is a rule each new door
 * must remember; a bound in the schema is a rule the parse door enforces for
 * every caller, authenticated or not, BEFORE any handler, any log line and any
 * INSERT. An oversize scalar is therefore one uniform `request.invalid_rqo`
 * (WC-2026-09-05-preauth-intake-bounds) — REFUSED, never truncated: silently
 * storing a shortened version of what the caller sent is a lie in an audit trail.
 *
 * THE NUMBERS ARE NAMED, NOT SPRINKLED. `test/unit/rqo_scalar_bound_tripwire.test.ts`
 * walks the parsed schema tree and demands every string leaf carry a maximum; it
 * reads the declarations, so raising a ceiling is an edit here and nowhere else.
 */

import { z } from 'zod';

/**
 * The named ceilings, in characters (bytes for `optionsBytes`).
 *
 * Sized from what the vocabulary IS, not from what a caller might like:
 * an ontology tipo is `<tld><digits>` (the longest shipped is well under 32),
 * a lang is `lg-xxx`, a mode/view/action is a program identifier. `label` and
 * `freeText` are the two fields that legitimately carry human prose on the
 * REQUEST side (a ddo label, a separator, an api id), so they get room.
 */
export const SCALAR_BOUNDS = {
	/** Ontology tipos, component/section names, api class + action names, models. */
	identifier: 128,
	/** Language codes ('lg-spa'). */
	lang: 32,
	/** Render mode / view / column-id / width — program vocabulary. */
	shortName: 128,
	/** Client-authored correlation ids, csrf tokens, human labels, separators. */
	label: 1024,
	/** Anything else a request scalar may legitimately carry. */
	freeText: 4096,
	/** Keys in the untyped `options` bag. */
	optionsKeys: 512,
	/**
	 * Serialized ceiling of the whole `options` bag. Deliberately 2× the
	 * error report's own `REPORT_MAX_SERIALIZED_BYTES` (256 KiB, and `send_report`
	 * arrives through this very bag), and ~500× below the body ceiling.
	 * Record CONTENT does not travel here — it travels in `rqo.data`, which stays
	 * unbounded because a heritage record legitimately is large.
	 */
	optionsBytes: 512 * 1024,
	/**
	 * Entries in ONE client-supplied `ddo_map`.
	 *
	 * A ddo_map names the components to resolve for one block; the largest
	 * authored maps in the shipped ontology are in the low hundreds. It was
	 * `z.array(z.unknown())` with no ceiling and a `console.warn` per DROPPED
	 * entry, so one in-bounds body amplified into unbounded log lines — the SEC-21
	 * class again, in the log rather than in the database.
	 */
	ddoMapEntries: 2048,
	/** Dropped-entry warnings emitted for ONE ddo_map before they are summarized. */
	ddoMapWarnings: 5,
	/**
	 * Characters of ONE search value: a filter leaf's `q` string, and any string
	 * inside a client SQO filter tree (RCX-022/023/024). It was `z.unknown()`,
	 * bounded only by the body cap, and every builder below it read the whole
	 * string — one leaf was a multi-MB fan-out or a quadratic classify. Sized for
	 * a pasted list of ids (`1,5,7-20,…` — tens of KB) with room; a search term
	 * longer than this is not a search.
	 */
	searchQ: 64 * 1024,
	/** Serialized bytes of a NON-string `q` (locator lists, date objects, arrays). */
	searchQBytes: 64 * 1024,
	/** Tokens ONE `q_split` leaf may fan out to (each is its own SQL sentence). */
	searchTerms: 256,
	/**
	 * Search TERMS a whole SQO may render (RCY-037): every leaf counts one, a
	 * `q_split` leaf one per word. The per-leaf cap alone let a ~1 MB body fan out
	 * to ~365k fragments and ~68M chars of SQL; a real advanced search holds tens.
	 */
	searchTermsPerSqo: 1024,
	/**
	 * Entries of ONE request list that is not a ddo_map (E2, RCY-021): the sections of
	 * an SQO or a ddo, the children of one `$and`/`$or`, the record pins of
	 * `filter_by_locators`, a term batch's locators, the columns of a `get_ddo_map`
	 * directive. Every array reachable from `rqoSchema` declares a maximum
	 * (rqo_scalar_bound_tripwire census); a list with a narrower SEMANTIC clamp
	 * (CLIENT_MAX_LOCATOR_PINS, MAX_TERM_LOCATORS) keeps it downstream — this is the
	 * wire's outer bound, the structural walk (SERVER_REQUEST_MAX_ARRAY) the
	 * installation's.
	 */
	listEntries: 2048,
	/** Steps of ONE component path (a filter leaf, an order clause, a select). */
	pathSteps: 32,
	/** Clauses of an SQO `select` or `order`. */
	sqoClauses: 256,
} as const;

/** An ontology tipo / component / section / model / api / action name. */
export const boundedIdentifier = (): z.ZodString => z.string().max(SCALAR_BOUNDS.identifier);
/** A language code. */
export const boundedLang = (): z.ZodString => z.string().max(SCALAR_BOUNDS.lang);
/** A mode / view / column id / width — program vocabulary, not prose. */
export const boundedShortName = (): z.ZodString => z.string().max(SCALAR_BOUNDS.shortName);
/** A label, separator, correlation id or token. */
export const boundedLabel = (): z.ZodString => z.string().max(SCALAR_BOUNDS.label);
/**
 * A filter leaf's `q`: a string of at most `searchQ` characters, or any other
 * JSON value whose serialized size stays within `searchQBytes` (early-bail walk).
 */
export const boundedSearchQ = (): z.ZodType<unknown> =>
	z
		.unknown()
		.refine(
			(value) =>
				typeof value === 'string'
					? value.length <= SCALAR_BOUNDS.searchQ
					: !serializedSizeExceeds(value, SCALAR_BOUNDS.searchQBytes),
			{ message: 'q exceeds the search value bound' },
		);
/** Any other request-side scalar. */
export const boundedFreeText = (): z.ZodString => z.string().max(SCALAR_BOUNDS.freeText);

/**
 * Serialized size of a parsed JSON value, ACCUMULATED WITH AN EARLY BAIL.
 *
 * `JSON.stringify(value).length` would re-serialize the whole 256 MiB body just
 * to discover it is too big — the exact cost the bound exists to refuse. This
 * walk adds each string's `.length` in O(1) and stops the moment the budget is
 * spent, so the check costs the budget, not the input.
 *
 * Approximate by design (it counts characters and structural glue, not exact
 * JSON escaping): a ceiling is a ceiling, not an accounting statement.
 */
export function serializedSizeExceeds(value: unknown, limit: number): boolean {
	let budget = limit;
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		budget -= chargeOne(stack.pop(), stack, budget);
		if (budget < 0) return true;
	}
	return false;
}

/**
 * The cost of ONE node, pushing its children onto `stack`. Split out of the loop
 * above — and split again below — so each piece stays one decision: the loop
 * owns the budget, these own the shapes.
 */
function chargeOne(current: unknown, stack: unknown[], remaining: number): number {
	const scalar = scalarCost(current);
	return scalar ?? containerCost(current as object, stack, remaining);
}

/**
 * Cost of a leaf, or null when the value is a container. A JSON leaf's own
 * bytes: a string is what it is, everything else is a small constant — the walk
 * is a CEILING check, not an accounting statement.
 */
function scalarCost(value: unknown): number | null {
	if (typeof value === 'string') return value.length + 2;
	if (value === null || value === undefined) return 4;
	if (typeof value === 'object') return null;
	return 8;
}

function arrayCost(value: readonly unknown[], stack: unknown[], remaining: number): number {
	let cost = value.length + 2;
	if (cost > remaining) return cost;
	for (const item of value) {
		stack.push(item);
		cost += 0;
		if (stack.length > remaining) return remaining + 1;
	}
	return cost;
}

function objectCost(record: Record<string, unknown>, stack: unknown[], remaining: number): number {
	let cost = 0;
	for (const key in record) {
		if (!Object.hasOwn(record, key)) continue;
		cost += key.length + 4;
		if (cost > remaining) return cost;
		stack.push(record[key]);
	}
	return cost;
}

/** Cost of a container's own glue; its children go on the stack (SEC7-073: early bail). */
function containerCost(value: object, stack: unknown[], remaining: number): number {
	if (Array.isArray(value)) return arrayCost(value, stack, remaining);
	return objectCost(value as Record<string, unknown>, stack, remaining);
}

/**
 * PER-KEY BUDGETS: the keys of `options` whose OWNING HANDLER declares its own,
 * larger, measured ceiling.
 *
 * WHY THIS EXISTS. A single flat ceiling on the whole bag is a bound that can be
 * SMALLER than the behaviour the engine ships: `options.images[].data_base64` is
 * the only inbound door for assistant/MCP image attachments, and its handler
 * (`src/core/api/handlers/dd_mcp_api.ts`) deliberately accepts up to 8 images,
 * 7,000,000 base64 chars each and 21,000,000 in total — a single ~750 KB
 * photograph would have been refused at the parse door by the 512 KiB bag
 * ceiling and object identification by photo would simply have been dead. The
 * SAME hole existed one door further on and was missed once: `options.image`
 * (SINGULAR) is `dd_identify_api`'s only inbound photograph, capped there at
 * 8 MiB decoded, and every realistic photograph was `request.invalid_rqo`
 * until it earned its budget below.
 *
 * THE LAW: a door's bound may never be tighter than what a handler declares it
 * accepts. So the bag ceiling applies to the UNDECLARED remainder — the open
 * space where the next SEC-21 lives — and each declared key is charged against
 * its own budget, sized ABOVE its handler's own cap (which still runs, and is
 * still the tighter, semantic check: media type, per-image length, entry count).
 * Adding a key here is therefore a deliberate, reasoned widening of ONE key, not
 * of the bag.
 *
 * Gate: `test/unit/rqo_scalar_bound_tripwire.test.ts` asserts every budget is
 * >= the handler constant it exists for, so raising the handler cap without
 * raising the budget is RED rather than a silent refusal in production.
 *
 * AND NO HANDLER MAY DECLARE MORE THAN ONE REQUEST CAN CARRY (RCY-023, owner
 * ruling (c), 2026-12-12). The 24 MiB / 12 MiB budgets these two keys had were a
 * fiction: the JSON body door refuses an authenticated body over 8 MiB
 * (`SERVER_MAX_JSON_BODY_AUTH_BYTES`) and the structural walk one whose strings
 * pass 4 MiB (`SERVER_REQUEST_MAX_STRING_BYTES`) before any handler runs. A
 * photograph larger than an INLINE image may be goes through the multipart upload
 * and is named by reference (`{key_dir, tmp_name}`, media/ingest/staged_image.ts).
 * Gate: `test/unit/api_json_image_budget_native.test.ts` — every handler's declared
 * keys + the bag fit the JSON cap, and its largest accepted inline request passes
 * both doors.
 */
export const OPTIONS_KEY_BUDGETS: Readonly<Record<string, { bytes: number; reason: string }>> = {
	images: {
		bytes: 3_200_000,
		reason:
			'assistant image attachments; dd_mcp_api caps INLINE ones at IMAGES_MAX_TOTAL_BASE64_CHARS (3,000,000) in total — a reference to a multipart upload is a few bytes — this budget sits just above that total, with room for the JSON glue of IMAGES_MAX (8) entries',
	},
	image: {
		bytes: 3_200_000,
		reason:
			'object identification by photograph; dd_identify_api caps an INLINE image at MAX_IMAGE_BASE64_CHARS (3,000,000) on the wire (a larger one is uploaded and sent as image_ref) — this budget sits just above that, with room for a data: prefix and the JSON glue',
	},
	history: {
		bytes: 1024 * 1024,
		reason:
			'assistant/MCP conversation history; dd_mcp_api caps it at HISTORY_MAX_ENTRIES (64) and HISTORY_MAX_BYTES (262,144) of text — this budget sits above that with room for the per-entry glue',
	},
};

/** The serialized ceiling that applies to one key of `options`. */
/** The budget `key` declares, by OWN property only (never one inherited from Object.prototype). */
function declaredOptionsBudget(key: string): { bytes: number; reason: string } | undefined {
	return Object.hasOwn(OPTIONS_KEY_BUDGETS, key) ? OPTIONS_KEY_BUDGETS[key] : undefined;
}

export function optionsKeyBudget(key: string): number {
	// OWN keys only: `constructor`/`toString`/`__proto__` are not declared budgets.
	return declaredOptionsBudget(key)?.bytes ?? SCALAR_BOUNDS.optionsBytes;
}

/**
 * The `options` bag: still untyped by necessity (every api class reads its own
 * action-specific keys out of it), but no longer UNBOUNDED — bounded key names,
 * a key count, a per-key budget for the keys a handler has declared, and a
 * serialized ceiling on everything else together.
 *
 * This is the bound that actually stops SEC-21: `options.username` has no
 * declaration to carry a `.max()`, and inventing one here would only move the
 * hole to the next undeclared key.
 */
export function boundedOptionsBag(): z.ZodType<Record<string, unknown>> {
	return z
		.record(boundedIdentifier(), z.unknown())
		.superRefine((bag: Record<string, unknown>, ctx: z.RefinementCtx) => {
			const message = optionsBagViolation(bag);
			if (message !== null) ctx.addIssue({ code: 'custom', message });
		});
}

/** The first ceiling `bag` breaks, or null. Split out so each piece is one decision. */
function optionsBagViolation(bag: Record<string, unknown>): string | null {
	if (Object.keys(bag).length > SCALAR_BOUNDS.optionsKeys) return 'options: too many keys';
	const remainder: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(bag)) {
		const declared = declaredOptionsBudget(key);
		if (declared === undefined) {
			remainder[key] = value;
			continue;
		}
		if (serializedSizeExceeds(value, declared.bytes)) return `options.${key}: payload too large`;
	}
	if (serializedSizeExceeds(remainder, SCALAR_BOUNDS.optionsBytes)) {
		return 'options: payload too large';
	}
	return null;
}

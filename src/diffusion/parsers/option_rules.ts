/**
 * Parser and ddo fn options that choose an OUTPUT SHAPE, judged at compile: a value that
 * cannot be honoured would publish the default shape and read as success. A LEAF module:
 * the compiler reads the rules without importing the resolver (lazy_scc_tripwire).
 */

import { isValidName } from '../../core/security/name_grammar.ts';

const isText = (value: unknown): boolean => typeof value === 'string';
const isFlag = (value: unknown): boolean => typeof value === 'boolean';
/** An HTML tag name: a lower-case identifier with no underscore. */
const isTagName = (value: unknown): boolean =>
	typeof value === 'string' && isValidName('lowerIdent', value) && isValidName('lowerAlnum', value);

/** An ontology address: a TLD's letters, then its number. */
const isTipo = (value: unknown): boolean =>
	typeof value === 'string' &&
	isValidName('lowerIdent', value) &&
	Number(value.replace(/^[a-z_]+/, '')) > 0;

/** The test of an option's value and what to say when it fails; `required` = absent fails too. */
interface OptionRule {
	ok: (value: unknown) => boolean;
	must: string;
	required?: true;
}

/** fn → option → its rule. */
const RULES: Readonly<Record<string, Readonly<Record<string, OptionRule>>>> = {
	'parser_helper::merge': {
		groups_separator: { ok: isText, must: 'a string' },
		mark_untranslated: { ok: isFlag, must: 'true or false' },
		values_separator: { ok: isText, must: 'a string' },
		split_values: { ok: (value) => isText(value) && value !== '', must: 'a non-empty string' },
	},
	'parser_locator::parents': { groups_separator: { ok: isText, must: 'a string' } },
	'parser_global::merge_columns': { plain_text: { ok: isFlag, must: 'true or false' } },
	'parser_global::rdf_document': {
		diffusion_element_tipo: { ok: isTipo, must: 'the tipo of an RDF element', required: true },
	},
	'parser_text::strip_html': {
		keep: {
			ok: (value) => Array.isArray(value) && value.every(isTagName),
			must: 'a list of lower-case tag names',
		},
		trim: { ok: isFlag, must: 'true or false' },
	},
	'parser_date::range_text': {
		separator: { ok: isText, must: 'a string' },
		range_separator: { ok: isText, must: 'a string' },
	},
};

/** Why a parser step's options cannot be honoured, or null. */
export function parserOptionProblem(fn: string, raw: unknown): string | null {
	const options = (raw ?? {}) as Record<string, unknown>;
	return optionValueProblem(fn, options) ?? groupsSeparatorProblem(fn, options);
}

/** The first option whose value its rule refuses. */
function optionValueProblem(fn: string, options: Record<string, unknown>): string | null {
	for (const [name, rule] of Object.entries(RULES[fn] ?? {})) {
		const value = options[name];
		if (value === undefined && rule.required !== true) continue;
		if (rule.ok(value)) continue;
		return `option '${name}' of '${fn}' must be ${rule.must} (got ${JSON.stringify(value)})`;
	}
	return null;
}

/** Groups are joined as text: only the one-string shapes can be joined. */
function groupsSeparatorProblem(fn: string, options: Record<string, unknown>): string | null {
	if (options.groups_separator === undefined) return null;
	const style = options.merge ?? (fn === 'parser_locator::parents' ? 'string' : undefined);
	if (style === 'string') return null;
	return `option 'groups_separator' of '${fn}' needs "merge": "string" (got ${JSON.stringify(style)})`;
}

/**
 * The ddo `options` of a component fn that choose an OUTPUT SHAPE, with every value
 * each accepts. Judged at compile ({@link ddoFnOptionProblem}): a misspelt value
 * would publish the default shape and read as success.
 */
const FN_OPTION_VALUES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
	parse_tag_to_html: { attribute_quotes: ['encoded', 'raw'], entities: ['decoded', 'stored'] },
	get_geolocation_data: { geometry: ['point', 'coordinates'] },
	get_geojson_data: { point_fallback: ['publish', 'omit'] },
};

/** Why the options of a ddo fn cannot be honoured, or null. */
export function ddoFnOptionProblem(
	fn: string,
	options: Readonly<Record<string, unknown>> | undefined,
): string | null {
	for (const [option, accepted] of Object.entries(FN_OPTION_VALUES[fn] ?? {})) {
		const value = options?.[option];
		if (value === undefined || accepted.includes(value as string)) continue;
		return `option '${option}' of '${fn}' must be one of ${accepted.map((v) => `'${v}'`).join(', ')} (got ${JSON.stringify(value)})`;
	}
	return null;
}

/**
 * THE MEDIA ITEM SHAPE (RCY-068) — what a stored media item's ADDRESSING keys may hold.
 *
 * A media item's `lang` and its `original_normalized_name` / `modified_normalized_name`
 * are read back as PATH GRAMMAR: the read rescans the disk from them (component_av's
 * emit), the tools build file names from them. A value outside that grammar made the
 * path builder throw on every read of the record, for every viewer. So the save door
 * refuses it ({@link assertMediaItemShapes}, called from write_value_gates), and the
 * read fails soft per item (component_emit.ts) for what was stored before.
 *
 * The law, per item (an absent or null key is no claim):
 *   - `lang`: the media lang grammar (path.ts MEDIA_LANG_GRAMMAR — `lg-` + 2–12
 *     lower-case letters/digits, no underscore).
 *   - a normalized name: ONE path segment (no `/`, `\`, NUL or control character, not
 *     `.`/`..`) ending in `.` + the media extension grammar.
 * Every other key is not addressing and is not judged here.
 */
import { DedaloError } from '../errors/index.ts';
import { MEDIA_EXTENSION_GRAMMAR, MEDIA_LANG_GRAMMAR } from './path.ts';

const LANG = new RegExp(`^${MEDIA_LANG_GRAMMAR}$`);
const NAME_EXTENSION = new RegExp(`\\.${MEDIA_EXTENSION_GRAMMAR}$`);
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control range IS the refusal
const NOT_ONE_SEGMENT = /^\.{0,2}$|[/\\\u0000-\u001f\u007f]/;

const NAME_KEYS = ['original_normalized_name', 'modified_normalized_name'] as const;
/** Upper bound on stored media items per component (SEC7-133). */
const MAX_MEDIA_ITEMS_PER_COMPONENT = 200;

export const __test = { MAX_MEDIA_ITEMS_PER_COMPONENT };

function isRecordObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Why one item's addressing keys are refused, or null. Pure. */
export function mediaItemShapeRefusal(item: unknown): string | null {
	if (!isRecordObject(item)) return null;
	if (!isMediaLang(item.lang)) {
		return 'its lang is not a media language (lg- + 2–12 lower-case letters or digits)';
	}
	const badName = NAME_KEYS.find((key) => !isOneMediaFileName(item[key]));
	if (badName !== undefined) {
		return `its ${badName} is not one file name with a media extension`;
	}
	if (!isAllowedExternalSource(item.external_source)) {
		return 'its external_source must use http:, https:, or a single-leading-slash relative path';
	}
	return null;
}

function tryParseExternalUrl(value: string): URL | null {
	try {
		return new URL(value);
	} catch {
		// swallow:probe malformed URL string parses as null
		return null;
	}
}

function isNonControlString(value: unknown): value is string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control chars are rejected explicitly
	return typeof value === 'string' && !/[\u0000-\u001f\u007f]/.test(value);
}

function isSafeRelativeExternalSource(value: string): boolean {
	return !/^\/[/\\]/.test(value) && !value.includes('\\');
}

function isHttpExternalSource(value: string): boolean {
	const parsed = tryParseExternalUrl(value);
	return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
}

/** SEC7-187: allowlist http:, https:, and single-leading-slash relative paths on external_source. */
function isAllowedExternalSource(value: unknown): boolean {
	if (value == null || value === '') return true;
	if (!isNonControlString(value)) return false;
	return value.startsWith('/') ? isSafeRelativeExternalSource(value) : isHttpExternalSource(value);
}

/** An absent/null lang is no claim; a present one is the media lang grammar. */
function isMediaLang(lang: unknown): boolean {
	return lang == null || (typeof lang === 'string' && LANG.test(lang));
}

/** An absent/null name is no claim; a present one is ONE segment with a media extension. */
function isOneMediaFileName(name: unknown): boolean {
	if (name == null) return true;
	return typeof name === 'string' && !NOT_ONE_SEGMENT.test(name) && NAME_EXTENSION.test(name);
}

/** Refuse a save whose media item(s) break the shape — `request.invalid_data`, naming the key. */
export function assertMediaItemShapes(
	componentTipo: string,
	changes: readonly { value: unknown }[],
): void {
	for (const change of changes) {
		const items = Array.isArray(change.value) ? change.value : [change.value];
		if (items.length > MAX_MEDIA_ITEMS_PER_COMPONENT) {
			throw new DedaloError('request.invalid_data', {
				message: `media items of ${componentTipo} exceed max count (${items.length} > ${MAX_MEDIA_ITEMS_PER_COMPONENT})`,
				publicMessage: `Too many media items (maximum ${MAX_MEDIA_ITEMS_PER_COMPONENT}).`,
				coordinates: { tipo: componentTipo },
			});
		}
		for (const item of items) {
			const why = mediaItemShapeRefusal(item);
			if (why === null) continue;
			throw new DedaloError('request.invalid_data', {
				message: `media item of ${componentTipo} refused: ${why}`,
				publicMessage: `The media item was not saved: ${why}`,
				coordinates: { tipo: componentTipo },
			});
		}
	}
}

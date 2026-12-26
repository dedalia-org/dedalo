/**
 * labels_tripwire — the repo-catalog UI-label invariants (WC-033).
 *
 * Since the 2026-07-16 label-model migration, src/core/labels/ is the SINGLE
 * source of truth for program strings (dd_ontology model='label' rows are
 * inert for the TS engine). Two files, two ROLES: master.json is the SOURCE
 * OF DEFINITIONS (the complete key set with its source strings — authored in
 * MASTER_SOURCE_LANG); catalog/lg-<code>.json are per-lang translations, all
 * equal, sparse allowed — EVERY lang has one, including the master-source
 * lang, whose file is a sparse display-text OVERRIDE of the master (it may
 * be empty; it must never become a duplicate). This gate keeps that model
 * honest:
 *
 *  1. master integrity — parses, non-empty sorted string entries;
 *  2. catalog integrity — same (empty catalog allowed: sparse), plus every
 *     lang's key set ⊆ the master, the master-source lang HAS a catalog
 *     (symmetry is deliberate), and no master-source override entry equals
 *     the master's string byte-for-byte (an equal entry is duplication, not
 *     an override);
 *  3. master completeness — every label key the client statically references
 *     (`get_label.key` / `get_label['key']`) and every plain
 *     'label'/'label_concat' widget rule key in src/ exists in the master, so
 *     a new UI string cannot ship without its definition;
 *  4. the UNCATALOGED_CLIENT_KEYS ratchet — pre-migration client keys that
 *     resolve through call-site `|| 'literal'` chains with conflicting or
 *     missing literals. SHRINK-ONLY: entries may be removed (by defining the
 *     key), never added; a stale entry (no longer referenced, or now defined)
 *     fails.
 *  4b. two wrong-word checks a machine can make (RDA-1210, 1211): words that must
 *     differ do not share one translation (WORDS_APART), and a catalog in a
 *     non-Latin script carries no Latin word its master string lacks;
 *  4c. what else shows a wrong text without knowing the language: a translation with
 *     fewer sentences than its master, a lost number, a phrase pasted from an unrelated
 *     language, an HTML entity, a button named otherwise than it is labelled. A master
 *     reworded within the same number of sentences is NOT caught: re-translate it by hand;
 *  5. tool labels (tools/<tool>/register.json → dd1372) — every lang of a
 *     label name carries the same fill-placeholder multiset (`{n}` ≡ `%s`).
 *
 * NOT covered (documented, not silently narrowed): dynamic dictionary access
 * (`get_label[variable]`) is unscannable — dead-label detection is therefore
 * out of scope; `label_mark_fallback` widget rules carry their own literal by
 * design and are exempt from check 3. Runtime fallback ORDER (master ←
 * install-default ← alias ← requested) is exercised by the serving code, not
 * here — this gate proves the FILES support it (a complete master).
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MASTER_SOURCE_LANG } from '../../src/core/labels/catalog.ts';

const LABELS_DIR = resolve(import.meta.dir, '../../src/core/labels');
const CATALOG_DIR = join(LABELS_DIR, 'catalog');
const CLIENT_ROOT = resolve(import.meta.dir, '../../client/dedalo');
const SRC_ROOT = resolve(import.meta.dir, '../../src');

/**
 * Client-referenced keys deliberately left UNDEFINED at the migration
 * (2026-07-16): each call site keeps its own `|| 'literal'` fallback because
 * the sites disagree on the string (or carry none), so one master value
 * would silently change bytes at the other sites. Burn-down: pick the
 * intended string per key, add it to master.json, delete the entry here.
 */
const UNCATALOGED_CLIENT_KEYS: ReadonlySet<string> = new Set([
	// THE tools/**/js HALF OF THE CORPUS (P2-20 / GATE-30), visible from
	// 2026-08-31 when this gate stopped walking `client/dedalo` alone. These 30
	// keys are referenced by tool browser code and defined NOWHERE — each resolves
	// through its call-site `|| '<English literal>'`, exactly like the entries
	// below. They are not new debt; they are debt that was outside the census.
	// Same burn-down: pick the intended string, add it to master.json, delete the
	// entry here.
	'alternative_extensions',
	'annotations',
	'bun_engine',
	'characters_per_line',
	'columns',
	'components',
	'connection_status',
	'default',
	'destructive',
	'diffusion_unavailable',
	'drag_component_column',
	'languages',
	'layout',
	'left',
	'link',
	'margins',
	'parents',
	'properties',
	'quality',
	'retry',
	'right',
	'rows',
	'select',
	'select_an_element',
	'show',
	'style',
	'tool_print_confirm_n',
	'tool_print_rendering',
	'error_report', // no call-site literal at all
	'theme_toggle',
]);

/**
 * Words a user must be able to tell apart: no catalog gives two of them one translation. French
 * `next` read « Supprimer » (its `delete`), `file` « Télécharger » (its `download`) and Italian
 * `less_than_or_equal` « Minore di » (its `less_than`) — RDA-1210.
 */
const WORDS_APART = [
	...['and', 'back', 'build', 'cancel', 'close', 'contains', 'copy', 'day', 'delete', 'download'],
	...['edit', 'empty', 'fail_to_save', 'file', 'greater_than', 'greater_than_or_equal', 'hour'],
	...['import', 'less_than', 'less_than_or_equal', 'literal', 'loading', 'month', 'new', 'next'],
	...['no', 'or', 'password', 'previous', 'print', 'publish', 'reset', 'save', 'saved', 'search'],
	...['situation', 'state', 'terms', 'upload', 'year', 'yes'],
] as const;

/** Catalogs not written in the Latin script. */
const NON_LATIN = ['ara', 'ben', 'chi', 'ell', 'hin', 'jpn', 'kor', 'nep', 'rus', 'urd'];

/** Latin words a translator keeps on purpose, though the master string words it otherwise. */
const KEPT_LATIN_WORDS: ReadonlySet<string> = new Set(['tables', 'endpoints']);

/** Languages near enough to share a phrase word for word; any other pair that does is a paste. */
const LANGUAGE_FAMILY: Readonly<Record<string, string>> = {
	...{ cat: 'romance', fra: 'romance', ita: 'romance', por: 'romance', spa: 'romance' },
	...{ hin: 'devanagari', nep: 'devanagari' },
};

/** A number a language words instead of writing it: Arabic « one day old ». */
const NUMBER_WORDED: ReadonlySet<string> = new Set(['lg-ara maintenance_map_day_old']);

/** How many sentences a text has. Greek asks with « ; » and Hindi, Urdu, Chinese… end their own way. */
function sentenceCount(text: string): number {
	return text
		.replace(/\$?\{[^}]*\}|%s/g, 'X')
		.replace(/\b(?:e\.g|i\.e)\./g, '')
		.split(/[.?!…;]+(?=[\s"”»)]|$)|[。！？।۔؟]/)
		.filter((sentence) => /[\p{L}\p{N}]/u.test(sentence)).length;
}

/**
 * Entries with fewer sentences than their master: a text the master outgrew (the Optimize tables
 * help did not say that indexes are dropped, RDA-1261) or one that belongs to another key (RDA-1110).
 */
function shortenedEntries(map: Record<string, string>, master: Record<string, string>): string[] {
	const sentences = (text: string): number => sentenceCount(text.replaceAll(';', ','));
	return Object.entries(map)
		.filter(([key, text]) => {
			const expected = sentences(master[key] ?? '');
			return expected > 1 && sentenceCount(text) < expected;
		})
		.map(([key, text]) => `${key}: ${text}`);
}

/** The numbers of a text, whatever digits it writes them with. */
function numbersOf(text: string): string[] {
	const latin = text.replace(/[०-९০-৯]/g, (digit) => String((digit.charCodeAt(0) & 0xf) - 6));
	return latin.match(/\d+/g) ?? [];
}

/** Entries that lost a number of their master (« Importar MARC 22 », RDA-1111). */
function lostNumbers(map: Record<string, string>, master: Record<string, string>): string[] {
	return Object.entries(map)
		.filter(([key, text]) => {
			const found = new Set(numbersOf(text));
			return numbersOf(master[key] ?? '').some((number) => !found.has(number));
		})
		.map(([key, text]) => `${key}: ${text}`);
}

/** Phrases (two words and more) two unrelated languages share and the master does not say. */
function pastedPhrases(catalogs: readonly Catalog[], master: Record<string, string>): string[] {
	const firstSeen = new Map<string, string>();
	const pasted: string[] = [];
	for (const { lang, map } of catalogs) {
		const family = LANGUAGE_FAMILY[lang.slice(3)] ?? lang;
		for (const [key, text] of Object.entries(map)) {
			if (!text.trim().includes(' ') || text === master[key]) continue;
			const seen = firstSeen.get(`${key}\n${text}`);
			if (seen !== undefined && seen !== family) pasted.push(`${lang} ${key}: ${text}`);
			firstSeen.set(`${key}\n${text}`, family);
		}
	}
	return pasted;
}

/** The pairs of WORDS_APART one catalog translates with the same words. */
function confusedWords(map: Record<string, string>): string[] {
	const byText = new Map<string, string>();
	const confused: string[] = [];
	for (const key of WORDS_APART) {
		const text = (map[key] ?? '').toLowerCase().replace(/[\s.…!]/g, '');
		const other = byText.get(text);
		if (other !== undefined && text !== '') confused.push(`${other} = ${key} (${map[key]})`);
		byText.set(text, key);
	}
	return confused;
}

/** Latin words (4 letters and more) of a non-Latin catalog that its master strings do not carry. */
function strayLatinWords(map: Record<string, string>, master: Record<string, string>): string[] {
	return Object.entries(map).flatMap(([key, text]) => {
		const source = (master[key] ?? '').toLowerCase();
		return (text.match(/[A-Za-z]{4,}/g) ?? [])
			.map((word) => word.toLowerCase())
			.filter((word) => !source.includes(word) && !KEPT_LATIN_WORDS.has(word))
			.map((word) => `${key}: ${word}`);
	});
}

interface Catalog {
	lang: string;
	map: Record<string, string>;
}

function loadMaster(): Record<string, string> {
	return JSON.parse(readFileSync(join(LABELS_DIR, 'master.json'), 'utf8')) as Record<
		string,
		string
	>;
}

function loadCatalogs(): Catalog[] {
	return readdirSync(CATALOG_DIR)
		.sort()
		.map((name) => {
			expect(name).toMatch(/^lg-[a-z0-9_]+\.json$/);
			const map = JSON.parse(readFileSync(join(CATALOG_DIR, name), 'utf8')) as Record<
				string,
				string
			>;
			return { lang: name.replace('.json', ''), map };
		});
}

/** Every file with the extension under root (client is vanilla JS, no maps). */
function* walkFiles(root: string, extension: string): Generator<string> {
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) yield* walkFiles(path, extension);
		else if (entry.name.endsWith(extension)) yield path;
	}
}

/**
 * EVERY tree that ships browser JS (P2-20 / GATE-30).
 *
 * This walked `client/dedalo` only. `tools/**​/js` is client code served to the
 * same browser and references 90 distinct `get_label` keys — 60 defined in the
 * master and 30 defined NOWHERE, each resolving through a call-site
 * `|| '<English literal>'`: precisely the shape this ratchet freezes for
 * client/, invisible because the corpus was one hardcoded root.
 */
const BROWSER_JS_ROOTS = [CLIENT_ROOT, resolve(import.meta.dir, '../../tools')];

function clientReferencedKeys(): Set<string> {
	const keys = new Set<string>();
	for (const path of BROWSER_JS_ROOTS.flatMap((root) => [...walkFiles(root, '.js')])) {
		const text = readFileSync(path, 'utf8');
		for (const match of text.matchAll(/get_label\.([A-Za-z0-9_]+)/g)) {
			keys.add(match[1] as string);
		}
		for (const match of text.matchAll(/get_label\[['"]([^'"]+)['"]\]/g)) {
			keys.add(match[1] as string);
		}
	}
	return keys;
}

function srcRuleKeys(): Set<string> {
	const keys = new Set<string>();
	for (const path of walkFiles(SRC_ROOT, '.ts')) {
		const text = readFileSync(path, 'utf8');
		for (const match of text.matchAll(/kind:\s*'label',\s*key:\s*'([^']+)'/g)) {
			keys.add(match[1] as string);
		}
		for (const match of text.matchAll(
			/kind:\s*'label_concat',\s*keys:\s*\[\s*'([^']+)',\s*'([^']+)'\s*\]/g,
		)) {
			keys.add(match[1] as string);
			keys.add(match[2] as string);
		}
	}
	return keys;
}

function expectSortedNonEmptyEntries(name: string, map: Record<string, string>): void {
	const keys = Object.keys(map);
	expect(keys, `${name} keys must be sorted`).toEqual([...keys].sort());
	for (const [key, value] of Object.entries(map)) {
		expect(typeof value, `${name} ${key} must be a string`).toBe('string');
		expect(value, `${name} ${key} must not be empty`).not.toBe('');
	}
}

describe('labels tripwire (WC-033 — master.json defines, catalogs translate)', () => {
	const master = loadMaster();
	const masterKeys = new Set(Object.keys(master));
	const catalogs = loadCatalogs();

	test('the master parses to sorted, non-empty string entries', () => {
		expect(Object.keys(master).length).toBeGreaterThan(0);
		expectSortedNonEmptyEntries('master.json', master);
	});

	test('every catalog parses to sorted, non-empty string entries', () => {
		for (const { lang, map } of catalogs) {
			expectSortedNonEmptyEntries(`${lang}.json`, map);
		}
	});

	test('the master-source lang has a catalog (symmetry), holding only real overrides', () => {
		const override = catalogs.find((catalog) => catalog.lang === MASTER_SOURCE_LANG);
		expect(override).toBeDefined();
		// An entry byte-equal to the master's string is duplication, not an
		// override — the master is this lang's baseline; delete the entry.
		const duplicates = Object.entries(override?.map ?? {})
			.filter(([key, value]) => master[key] === value)
			.map(([key]) => key);
		expect(duplicates, `${MASTER_SOURCE_LANG}.json duplicates master.json entries`).toEqual([]);
	});

	// A translation is FILLED by code: `%s`/`%d`/`%1$s` (sprintf — the
	// state_of_component messages), `${name}` (client templates) and `%name%`.
	// One the translator altered — `% s`, a translated `${total_pàgina}`, a
	// dropped `%s` — is never filled: the user reads the raw marker or loses the
	// value (T2-SC-1 found three). The SAME placeholders, as a multiset, as the
	// master's.
	test('every catalog entry carries exactly the master’s placeholders', () => {
		const placeholders = (text: string): string =>
			[...text.matchAll(/%[a-z_]+%|%(?:\d+\$)?[sd]|\$\{[A-Za-z_]+\}/g)]
				.map((match) => match[0])
				.sort()
				.join(' ');
		const carrying = Object.keys(master).filter(
			(key) => placeholders(master[key] as string) !== '',
		);
		expect(carrying.length).toBeGreaterThan(0); // the census reads something
		const drifted: string[] = [];
		for (const { lang, map } of catalogs) {
			for (const [key, text] of Object.entries(map)) {
				const expected = placeholders(master[key] ?? '');
				const found = placeholders(text);
				if (found !== expected) drifted.push(`${lang} ${key}: [${found}] ≠ master [${expected}]`);
			}
		}
		expect(drifted).toEqual([]);
	});

	test('no catalog gives one translation to two words that must differ (RDA-1210)', () => {
		for (const key of WORDS_APART) expect(masterKeys.has(key), key).toBe(true);
		expect(catalogs.length).toBeGreaterThan(15);
		const confused = catalogs.flatMap(({ lang, map }) =>
			confusedWords(map).map((pair) => `${lang} ${pair}`),
		);
		expect(confused).toEqual([]);
		expect(confusedWords({ delete: 'Supprimer', next: 'Supprimer' })).toHaveLength(1);
	});

	test('a non-Latin catalog carries no Latin word its master string lacks (RDA-1211)', () => {
		const nonLatin = catalogs.filter(({ lang }) => NON_LATIN.includes(lang.slice(3)));
		expect(nonLatin).toHaveLength(NON_LATIN.length);
		const stray = nonLatin.flatMap(({ lang, map }) =>
			strayLatinWords(map, master).map((found) => `${lang} ${found}`),
		);
		expect(stray, 'a word left untranslated: translate it, or list it in KEPT_LATIN_WORDS').toEqual(
			[],
		);
		expect(strayLatinWords({ a: 'στην langgerger' }, { a: 'in lang' })).toEqual(['a: langgerger']);
	});

	test('a translation has every sentence of its master (RDA-1110, 1261)', () => {
		expect(
			catalogs.flatMap(({ lang, map }) =>
				shortenedEntries(map, master).map((found) => `${lang} ${found}`),
			),
			'a master text gained a sentence, or the entry belongs to another key: translate it again',
		).toEqual([]);
		expect(shortenedEntries({ a: 'Solo una.' }, { a: 'One. Two.' })).toHaveLength(1);
		expect(shortenedEntries({ a: 'Μία; Δύο.' }, { a: 'One? Two.' })).toEqual([]);
	});

	test('a translation keeps the numbers of its master (RDA-1111)', () => {
		const lost = catalogs.flatMap(({ lang, map }) =>
			lostNumbers(map, master).map((found) => `${lang} ${found}`),
		);
		expect(lost.filter((found) => !NUMBER_WORDED.has(found.split(':')[0] as string))).toEqual([]);
		expect(lost).toHaveLength(NUMBER_WORDED.size); // a stale exemption fails
		expect(lostNumbers({ a: 'MARC 22' }, { a: 'MARC 21' })).toHaveLength(1);
	});

	test('no phrase is pasted from the catalog of an unrelated language (RDA-1262)', () => {
		expect(pastedPhrases(catalogs, master)).toEqual([]);
		const pasted = [
			{ lang: 'lg-deu', map: { a: 'Leere Auswahl' } },
			{ lang: 'lg-ita', map: { a: 'Leere Auswahl' } },
		];
		expect(pastedPhrases(pasted, { a: 'Empty selection' })).toHaveLength(1);
	});

	test('no label carries an HTML entity: it is shown as text (RDA-1358)', () => {
		const escaped = [{ lang: 'master', map: master }, ...catalogs].flatMap(({ lang, map }) =>
			Object.keys(map)
				.filter((key) => /&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.test(map[key] as string))
				.map((key) => `${lang} ${key}`),
		);
		expect(escaped).toEqual([]);
	});

	test('the truncated-search notice names the button by the button’s own label (RDA-1311)', () => {
		for (const { lang, map } of [{ lang: 'master', map: master }, ...catalogs]) {
			const label = (key: string): string => map[key] ?? (master[key] as string);
			expect(label('thesaurus_search_truncated'), lang).toContain(label('show_more'));
		}
	});

	test('every catalog key set is a subset of the master', () => {
		for (const { lang, map } of catalogs) {
			const orphans = Object.keys(map).filter((key) => !masterKeys.has(key));
			expect(orphans, `${lang}.json has keys missing from master.json`).toEqual([]);
		}
	});

	test('every statically client-referenced key is defined (or ratcheted)', () => {
		const missing = [...clientReferencedKeys()]
			.filter((key) => !masterKeys.has(key) && !UNCATALOGED_CLIENT_KEYS.has(key))
			.sort();
		expect(
			missing,
			'client references label keys missing from src/core/labels/master.json — add the definitions (the key ships with the code that uses it)',
		).toEqual([]);
	});

	test('every plain label/label_concat widget rule key is defined', () => {
		const missing = [...srcRuleKeys()].filter((key) => !masterKeys.has(key)).sort();
		expect(missing, 'src widget label rules reference undefined keys').toEqual([]);
	});

	test('ratchet stays honest — every entry still referenced and still undefined', () => {
		const referenced = clientReferencedKeys();
		const stale = [...UNCATALOGED_CLIENT_KEYS]
			.filter((key) => !referenced.has(key) || masterKeys.has(key))
			.sort();
		expect(stale, 'prune UNCATALOGED_CLIENT_KEYS — these entries are no longer real').toEqual([]);
	});

	// -----------------------------------------------------------------------
	// FULL TRANSLATION COVERAGE — every master key, in every catalog.
	//
	// The fallback chain means an untranslated key serves the English master
	// string — safe, but SILENT: a Spanish operator sees one English line in an
	// otherwise Spanish panel and nothing anywhere says why. That is how the
	// whole update_code panel sat at 1/107 translated in every language while
	// its neighbour update_ontology_lead was served in 17.
	//
	// So coverage is an INVARIANT, not a chore: a new UI string must ship with
	// its translations, exactly as it already must ship with its master
	// definition. NO EXEMPTION (owner ruling 2026-11-22): the `error_*` carve-out
	// is lifted — an error is the one string an operator MUST understand, and its
	// label is what the client renders for every public refusal.
	// -----------------------------------------------------------------------
	test('every master key is translated in every catalog', () => {
		const keys = Object.keys(loadMaster());
		const gaps: string[] = [];
		for (const catalog of loadCatalogs()) {
			if (catalog.lang === MASTER_SOURCE_LANG) continue; // sparse override by design
			const missing = keys.filter((key) => catalog.map[key] === undefined);
			if (missing.length > 0) {
				const shown = missing.slice(0, 5).join(', ');
				gaps.push(
					`${catalog.lang}: ${missing.length} missing (${shown}${missing.length > 5 ? ', …' : ''})`,
				);
			}
		}
		expect(
			gaps,
			'a UI string ships with its translations — `bun run scripts/labels_fill.ts --lang <code>` lists the backlog',
		).toEqual([]);
	});
});

/**
 * Tool labels (register.json → dd1372) are filled by the same code paths:
 * `get_tool_label(name, ...args)` runs util.printf, which turns each `%s` into
 * `{0}`, `{1}`… in order and then fills `{n}` positionally. A translation that
 * dropped or added a marker shows the raw marker or loses the value — the same
 * drift the master-catalog test above refuses (audit A1-02 review item 9).
 * Per label NAME, every lang carries the same placeholder multiset, `{n}` and
 * `%s` counting as one kind (a positional `{1}…{0}` reorder — lg-nep — is
 * a legitimate translation, so ORDER is not compared, only the multiset).
 */
describe('tool register.json labels', () => {
	const TOOLS_ROOT = resolve(import.meta.dir, '../../tools');

	type ToolLabel = { lang: string; name: string; value: string };

	/** The dd1372 label array of one register.json, whatever its format
	 * (column-keyed misc.dd1372[0].value, or authoring `labels`). */
	const toolLabels = (raw: Record<string, unknown>): ToolLabel[] => {
		const authoring = raw.labels;
		if (Array.isArray(authoring)) return authoring as ToolLabel[];
		const misc = (raw.misc ?? {}) as Record<string, Array<{ value?: unknown }>>;
		const value = misc.dd1372?.[0]?.value;
		return Array.isArray(value) ? (value as ToolLabel[]) : [];
	};

	/** Sorted multiset of fill markers, `{n}` / `%s` / `%1$s` normalised to `%s`. */
	const toolPlaceholders = (text: string): string =>
		[...text.matchAll(/%[a-z_]+%|%(?:\d+\$)?[sd]|\$\{[A-Za-z_]+\}|\{\d+\}/g)]
			.map((match) => (/^(?:\{\d+\}|%(?:\d+\$)?s)$/.test(match[0]) ? '%s' : match[0]))
			.sort()
			.join(' ');

	/** Every label name whose langs disagree on the placeholder multiset. */
	const driftedToolLabels = (labelsByTool: Map<string, ToolLabel[]>): string[] => {
		const drifted: string[] = [];
		for (const [tool, labels] of labelsByTool) {
			const byName = new Map<string, Map<string, string>>();
			for (const label of labels) {
				if (typeof label?.value !== 'string') continue;
				const langs = byName.get(label.name) ?? new Map<string, string>();
				langs.set(label.lang, toolPlaceholders(label.value));
				byName.set(label.name, langs);
			}
			for (const [name, langs] of byName) {
				if (new Set(langs.values()).size > 1) {
					const shown = [...langs].map(([lang, found]) => `${lang}[${found}]`).join(' ');
					drifted.push(`${tool} ${name}: ${shown}`);
				}
			}
		}
		return drifted;
	};

	const labelsByTool = new Map<string, ToolLabel[]>();
	for (const name of readdirSync(TOOLS_ROOT).filter((entry) => /^tool_[a-z0-9_]+$/.test(entry))) {
		let raw: Record<string, unknown>;
		try {
			raw = JSON.parse(readFileSync(join(TOOLS_ROOT, name, 'register.json'), 'utf8'));
		} catch {
			continue; // a tool without a register.json is the register validator's concern
		}
		labelsByTool.set(name, toolLabels(raw));
	}

	test('every lang of a tool label carries the same placeholders', () => {
		const carrying = [...labelsByTool.values()]
			.flat()
			.filter((label) => typeof label?.value === 'string' && toolPlaceholders(label.value) !== '');
		expect(carrying.length).toBeGreaterThan(0); // the census reads something
		expect(driftedToolLabels(labelsByTool)).toEqual([]);
	});

	test('the check sees a dropped marker and accepts a positional reorder', () => {
		const planted = new Map<string, ToolLabel[]>([
			[
				'tool_planted',
				[
					{ lang: 'lg-eng', name: 'dropped', value: 'Moved %s of %s' },
					{ lang: 'lg-spa', name: 'dropped', value: 'Movidos %s' },
					{ lang: 'lg-eng', name: 'reordered', value: 'Item %s in %s' },
					{ lang: 'lg-nep', name: 'reordered', value: '{1} मा {0}' },
				],
			],
		]);
		expect(driftedToolLabels(planted)).toEqual(['tool_planted dropped: lg-eng[%s %s] lg-spa[%s]']);
	});
});

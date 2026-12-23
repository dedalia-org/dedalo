/**
 * ReDoS — core / diffusion / tool-server rewrites and timing proofs (RC deep
 * audit W3, the G2 class: "no request may cost super-linear CPU").
 *
 * Two kinds of test live here:
 *  - DIFFERENTIALS: each linear scanner that replaced a regex the lint
 *    (test/unit/redos_lint_tripwire.test.ts) found super-linear or could not
 *    prove is held to the RETIRED regex, verbatim, as its oracle, on seeded
 *    random inputs over a hostile alphabet (the characters that drove the old
 *    backtracking, the ones that end it, line terminators, NBSP), captures
 *    included — plus an assertLinear leg on the input that choked the old
 *    regex and one the new code must walk whole;
 *  - TIMING PROOFS: one `test()` per FILE that keeps an UNPROVEN exemption (a
 *    runtime-built pattern the checker cannot see). The lint names these test
 *    titles; each drives the code holding that regex at N and 4N.
 */

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { parseHeadingMarker, splitAtSentenceEnds } from '../../src/ai/rag/chunker.ts';
import {
	MARK_TAG_PATTERNS_FOR_TEST,
	matchMarkTagForTest,
} from '../../src/core/components/component_text_area/tag_grammar.ts';
import { metaCharset } from '../../src/core/harvest/meta_charset.ts';
import { isSequenceSibling } from '../../src/core/media/engine/imagemagick.ts';
import { scanDateTimeOriginal } from '../../src/core/media/file_date.ts';
import { isFramedBy } from '../../src/core/media/file_ops.ts';
import { stackFrames } from '../../src/core/ontology/cache_origins.ts';
import { decodeLegacyClientEntities, stripTagsExcept } from '../../src/core/resolve/html_text.ts';
import { markShape, scanMarks } from '../../src/core/resolve/tr_mark_scan.ts';
import {
	isVoidElementTag,
	openingTagName,
	stackTagMatches,
	tagTextPairs,
} from '../../src/core/resolve/truncate_html.ts';
import { containsDedaloTag } from '../../src/core/section/record/append_merge.ts';
import { scanBoundaries } from '../../src/core/security/html_scan.ts';
import { compileTipoMatcher } from '../../src/core/tools/tipo_match.ts';
import {
	cleanupFormatting,
	replace as replacePattern,
	withoutTrailingSeparator,
} from '../../src/diffusion/parsers/parser_helper.ts';
import { columnAtRow } from '../../src/diffusion/targets/mariadb/db.ts';
import {
	qualityFolderJudge,
	refusedSegmentMatcher,
} from '../../src/diffusion/targets/mediastore/copy_scope.ts';
import { publicFileClassifier } from '../../src/diffusion/targets/mediastore/media_copy.ts';
import { sanitizeMdValue } from '../../src/diffusion/writers/markdown.ts';
import { xmlRootElement } from '../../src/diffusion/writers/xml.ts';
import {
	articleIdOfUrl,
	isOaiPmhRootName,
	ojsJournalPrefix,
} from '../../tools/tool_bibliography_acquisition/server/lib/sources/ojs_oai/acquisition.ts';
import { withoutQueryOrFragment } from '../../tools/tool_export/server/writers/media_zip.ts';
import { assertLinear } from '../helpers/linear_timing.ts';
import { shippedTipoPatterns } from '../helpers/regex_census.ts';

const DRAWS = 4000;

/** Deterministic PRNG (mulberry32): a red run replays. */
function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Random strings of 0..maxLength tokens over `alphabet` (characters or short strings). */
function draws(
	alphabet: readonly string[],
	maxLength: number,
	seed: number,
	count = DRAWS,
): string[] {
	const random = seeded(seed);
	const out: string[] = [];
	for (let draw = 0; draw < count; draw += 1) {
		const length = Math.floor(random() * (maxLength + 1));
		let text = '';
		for (let index = 0; index < length; index += 1)
			text += alphabet[Math.floor(random() * alphabet.length)];
		out.push(text);
	}
	return out;
}

/** Every draw where `rewritten` and `oracle` disagree (first 5). */
function disagreements(
	inputs: readonly string[],
	rewritten: (s: string) => unknown,
	oracle: (s: string) => unknown,
): string[] {
	const bad: string[] = [];
	for (const input of inputs) {
		const got = JSON.stringify(rewritten(input));
		const want = JSON.stringify(oracle(input));
		if (got !== want && bad.length < 5)
			bad.push(`${JSON.stringify(input)}: got ${got}, want ${want}`);
	}
	return bad;
}

/** How many draws the oracle MATCHES (a differential where nothing ever matches proves little). */
function matchCount(inputs: readonly string[], oracle: (s: string) => unknown): number {
	return inputs.filter((input) => {
		const value = oracle(input);
		return value !== null && value !== undefined && value !== false;
	}).length;
}

const WS = [' ', '\t', '\n', '\r', ' ', ' ', ' ', '﻿'];

// ---------------------------------------------------------------------------
// src/core/resolve/truncate_html.ts
// ---------------------------------------------------------------------------

describe('truncate_html.ts — tag classifiers = their retired regexes', () => {
	const VOID_ELEMENT_PATTERN =
		/^<(\s*.+?\/\s*|\s*(area|base|basefont|br|col|embed|frame|hr|img|input|isindex|link|meta|param|source|track|wbr|command|keygen|menuitem)(\s.+?)?)>$/is;
	const TAG_ALPHABET = [
		'<',
		'>',
		'/',
		'!',
		'-',
		'a',
		'x',
		'B',
		'R',
		'br',
		'BR',
		'img',
		'Img',
		'base',
		'basefont',
		'col',
		'command',
		'input',
		'isindex',
		'meta',
		'menuitem',
		'K',
		...WS,
	];
	const tags = [
		...draws(TAG_ALPHABET, 8, 101).map((s) => `<${s}>`),
		...draws(TAG_ALPHABET, 10, 102),
	];

	test('isVoidElementTag = VOID_ELEMENT_PATTERN.test', () => {
		expect(matchCount(tags, (s) => VOID_ELEMENT_PATTERN.test(s))).toBeGreaterThan(200);
		expect(disagreements(tags, isVoidElementTag, (s) => VOID_ELEMENT_PATTERN.test(s))).toEqual([]);
	});

	test('openingTagName = /^<\\s*([^\\s>!]+).*?>$/s', () => {
		const oracle = (s: string) => /^<\s*([^\s>!]+).*?>$/s.exec(s)?.[1] ?? null;
		expect(matchCount(tags, oracle)).toBeGreaterThan(200);
		expect(disagreements(tags, openingTagName, oracle)).toEqual([]);
	});

	test('stackTagMatches = matchAll(/<([^\\s>/]+)(?:\\s[^>]*)?>|<\\/([^\\s>]+)>/gs)', () => {
		const inputs = draws(['<', '>', '/', '<<', '</', 'a', 'b', '!', '-', ...WS], 24, 103);
		const oracle = (s: string) =>
			[...s.matchAll(/<([^\s>/]+)(?:\s[^>]*)?>|<\/([^\s>]+)>/gs)].map((m) => [m[0], m[1], m[2]]);
		const rewritten = (s: string) =>
			[...stackTagMatches(s)].map((m) => [m.tag, m.openName, m.closeName]);
		expect(matchCount(inputs, (s) => oracle(s).length > 0)).toBeGreaterThan(500);
		expect(disagreements(inputs, rewritten, oracle)).toEqual([]);
	});

	test('tagTextPairs = [...matchAll(/(<[^>]*>)?([^<>]*)/g)]', () => {
		const inputs = draws(['<', '>', '<a>', 'a', 'b', ' ', '\n', '/'], 16, 104);
		const oracle = (s: string) => [...s.matchAll(/(<[^>]*>)?([^<>]*)/g)].map((m) => [m[1], m[2]]);
		expect(disagreements(inputs, tagTextPairs, oracle)).toEqual([]);
	});

	test('linear on the inputs the retired regexes choked on', () => {
		assertLinear('tagTextPairs < run', (n) => '<'.repeat(n), tagTextPairs, 20_000);
		assertLinear('tagTextPairs whole', (n) => '<b>text</b> '.repeat(n), tagTextPairs, 2_000);
		assertLinear(
			'isVoidElementTag ws run',
			(n) => `<\t${'\t'.repeat(n)}\t\t>`,
			isVoidElementTag,
			20_000,
		);
		assertLinear(
			'isVoidElementTag br + ws run',
			(n) => `<br${' '.repeat(n)}x>`,
			isVoidElementTag,
			20_000,
		);
		assertLinear('openingTagName < run', (n) => `<\u0000${'<'.repeat(n)}<`, openingTagName, 20_000);
		assertLinear(
			'stackTagMatches <<\\t',
			(n) => '<<\t'.repeat(n),
			(s) => [...stackTagMatches(s)].length,
			5_000,
		);
		assertLinear(
			'stackTagMatches < run',
			(n) => '<'.repeat(n),
			(s) => [...stackTagMatches(s)].length,
			20_000,
		);
		assertLinear(
			'stackTagMatches </ run',
			(n) => '</'.repeat(n),
			(s) => [...stackTagMatches(s)].length,
			10_000,
		);
		assertLinear(
			'stackTagMatches whole',
			(n) => '<a x>b</a>'.repeat(n),
			(s) => [...stackTagMatches(s)].length,
			2_000,
		);
	});
});

// ---------------------------------------------------------------------------
// src/ai/rag/chunker.ts
// ---------------------------------------------------------------------------

describe('chunker.ts — heading marker + sentence split = their retired regexes', () => {
	test('parseHeadingMarker = /^\\s*\\[h([1-6])\\]\\s*(.+?)\\s*$/u', () => {
		const inputs = draws(['[h1]', '[h7]', '[h', '3', ']', 'a', '.', ...WS], 8, 201);
		const oracle = (s: string) => {
			const m = /^\s*\[h([1-6])\]\s*(.+?)\s*$/u.exec(s);
			return m === null ? null : [Number(m[1]), m[2]];
		};
		const rewritten = (s: string) => {
			const m = parseHeadingMarker(s);
			return m === null ? null : [m.level, m.heading];
		};
		expect(matchCount(inputs, oracle)).toBeGreaterThan(200);
		expect(disagreements(inputs, rewritten, oracle)).toEqual([]);
		// the blank-body edge: `.+?` takes ONE whitespace char that is not a line terminator
		expect(rewritten('[h1]  ')).toEqual([1, ' ']);
		expect(rewritten('[h1] ')).toEqual([1, ' ']);
		expect(rewritten('[h1] \n')).toEqual([1, ' ']);
		expect(rewritten('[h1]')).toBeNull();
		expect(rewritten('[h1]\n')).toBeNull();
	});

	test('splitAtSentenceEnds = split(/(?<=[.!?])\\s+|(?<=[。！？])\\s*/u)', () => {
		const inputs = draws(['.', '!', '?', '。', '！', '？', 'a', '😀', ...WS], 14, 202);
		const oracle = (s: string) => s.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/u);
		expect(disagreements(inputs, splitAtSentenceEnds, oracle)).toEqual([]);
	});

	test('linear on the inputs the retired regexes choked on', () => {
		assertLinear(
			'parseHeadingMarker tab run',
			(n) => `[h1]${'\t'.repeat(n)}[h1]${'\t'.repeat(n)}\nh`,
			parseHeadingMarker,
			10_000,
		);
		assertLinear(
			'parseHeadingMarker whole',
			(n) => `[h2] ${'a '.repeat(n)}`,
			parseHeadingMarker,
			10_000,
		);
		assertLinear('splitAtSentenceEnds', (n) => 'a. b。 c! '.repeat(n), splitAtSentenceEnds, 2_000);
	});
});

// ---------------------------------------------------------------------------
// src/diffusion/writers/markdown.ts + xml.ts
// ---------------------------------------------------------------------------

describe('markdown.ts — sanitizeMdValue = its retired regex', () => {
	const oracle = (value: string) => {
		let out = value.trim();
		out = out.replace(/^(\s*)(#{1,6}\s)/gm, '$1\\$2');
		out = out.replace(/^---\s*$/gm, '\\-\\-\\-');
		return out;
	};

	test('differential', () => {
		const inputs = draws(['#', '##', '#######', 'a', '-', ...WS], 16, 301);
		expect(matchCount(inputs, (s) => oracle(s) !== s.trim())).toBeGreaterThan(500);
		expect(disagreements(inputs, sanitizeMdValue, oracle)).toEqual([]);
	});

	test('linear on the input the retired regex choked on', () => {
		assertLinear(
			'sanitizeMdValue blank lines',
			(n) => `x\t${'\n\t'.repeat(n)}\nx`,
			sanitizeMdValue,
			10_000,
		);
		assertLinear('sanitizeMdValue headers', (n) => '\n# a'.repeat(n), sanitizeMdValue, 5_000);
	});
});

describe('xml.ts — xmlRootElement = its retired regexes', () => {
	const oracle = (s: string) => {
		const m =
			s.match(/<\?xml[^>]*\?>\s*<([A-Za-z_][\w:.-]*)([^>]*)>/) ??
			s.match(/^\s*<([A-Za-z_][\w:.-]*)([^>]*)>/);
		return m === null ? null : { name: m[1], attrs: m[2] ?? '' };
	};

	test('differential', () => {
		const inputs = draws(
			[
				'<?xml',
				'?>',
				'<a',
				'<_x',
				'<',
				'>',
				'?',
				'a',
				'B',
				':',
				'.',
				'-',
				'1',
				'"',
				' ',
				'\n',
				' ',
			],
			12,
			302,
		);
		expect(matchCount(inputs, oracle)).toBeGreaterThan(150);
		expect(disagreements(inputs, xmlRootElement, oracle)).toEqual([]);
	});

	test('linear on the inputs the retired regexes choked on', () => {
		assertLinear(
			'xmlRootElement <m<?xml',
			(n) => `${'<m<?xml'.repeat(n)}<m?><x${'-'.repeat(n)}`,
			xmlRootElement,
			2_000,
		);
		assertLinear(
			'xmlRootElement unclosed name',
			(n) => `<A${'A'.repeat(n)}`,
			xmlRootElement,
			20_000,
		);
		assertLinear('xmlRootElement <?xml run', (n) => `${'<?xml'.repeat(n)}`, xmlRootElement, 5_000);
		assertLinear(
			'xmlRootElement whole',
			(n) => `<?xml v?>\n<root ${'a="1" '.repeat(n)}>`,
			xmlRootElement,
			2_000,
		);
	});
});

// ---------------------------------------------------------------------------
// src/core/media/file_date.ts
// ---------------------------------------------------------------------------

describe('file_date.ts — scanDateTimeOriginal = its retired regex', () => {
	const oracle = (s: string) => {
		const m = /^(-?[0-9]+)[-:/.]?([0-9]+)?[-:/.]?([0-9]+)? ?([0-9]+)?:?([0-9]+)?:?([0-9]+)?$/.exec(
			s,
		);
		return m === null ? null : m.slice(1, 7);
	};

	test('differential over "0123456789-:/. a", groups included', () => {
		const inputs = draws([...'0123456789-:/. a'], 20, 401, 8000);
		expect(matchCount(inputs, oracle)).toBeGreaterThan(300);
		expect(disagreements(inputs, scanDateTimeOriginal, oracle)).toEqual([]);
		expect(scanDateTimeOriginal('2011:05:12 10:30:00')).toEqual([
			'2011',
			'05',
			'12',
			'10',
			'30',
			'00',
		]);
	});

	test('linear on the input the retired regex choked on', () => {
		assertLinear(
			'scanDateTimeOriginal digits + x',
			(n) => `${'0'.repeat(n)}x`,
			scanDateTimeOriginal,
			20_000,
		);
		assertLinear('scanDateTimeOriginal digits', (n) => '0'.repeat(n), scanDateTimeOriginal, 20_000);
	});
});

// ---------------------------------------------------------------------------
// tools/tool_bibliography_acquisition/.../ojs_oai/acquisition.ts
// ---------------------------------------------------------------------------

describe('ojs_oai/acquisition.ts — article id + journal prefix = their retired regexes', () => {
	const ALPHABET = [
		'/article/view/',
		'/ARTICLE/VIEW/',
		'/index.php/',
		'/INDEX.PHP/',
		'/',
		'1',
		'2',
		'?',
		'#',
		'a',
		'\n',
		' ',
		'.',
	];
	const inputs = draws(ALPHABET, 8, 501);

	test('articleIdOfUrl', () => {
		const oracle = (s: string) =>
			s.match(/\/article\/view\/(\d+)(?:\/\d+)?(?:[/?#].*)?$/i)?.[1] ?? null;
		expect(matchCount(inputs, oracle)).toBeGreaterThan(150);
		expect(disagreements(inputs, articleIdOfUrl, oracle)).toEqual([]);
	});

	test('ojsJournalPrefix', () => {
		const oracle = (s: string) => s.match(/^(.*\/index\.php\/[^/]+)(?:\/.*)?$/i)?.[1] ?? null;
		expect(matchCount(inputs, oracle)).toBeGreaterThan(300);
		expect(disagreements(inputs, ojsJournalPrefix, oracle)).toEqual([]);
	});

	test('isOaiPmhRootName = the retired sticky root-name regex at index 0', () => {
		const retired = /(?:[A-Za-z_][\w.-]*:)?OAI-PMH[\s>/]/y;
		const oracle = (s: string) => {
			retired.lastIndex = 0;
			return retired.test(s);
		};
		const names = draws(
			['OAI-PMH', 'oai', ':', 'a', '_', '.', '-', '1', ' ', '>', '/', 'x'],
			6,
			502,
		);
		expect(matchCount(names, (s) => (oracle(s) ? s : null))).toBeGreaterThan(50);
		expect(disagreements(names, (s) => isOaiPmhRootName(s, 0), oracle)).toEqual([]);
		assertLinear(
			'isOaiPmhRootName prefix run',
			(n) => `${'a'.repeat(n)}`,
			(s) => isOaiPmhRootName(s, 0),
			20_000,
		);
	});

	test('linear on the inputs the retired regexes choked on', () => {
		assertLinear(
			'articleIdOfUrl',
			(n) => `${'/ARTICLE/VIEW/0#'.repeat(n)}\n/ARTICLE/VIEW/0`,
			articleIdOfUrl,
			2_000,
		);
		assertLinear(
			'ojsJournalPrefix',
			(n) => `${'/INDEX.PHP/D/'.repeat(n)}E/\n`,
			ojsJournalPrefix,
			2_000,
		);
		assertLinear(
			'ojsJournalPrefix whole',
			(n) => `/index.php/j/${'a/'.repeat(n)}`,
			ojsJournalPrefix,
			5_000,
		);
	});
});

// ---------------------------------------------------------------------------
// tools/tool_export/server/writers/media_zip.ts
// ---------------------------------------------------------------------------

describe('media_zip.ts — withoutQueryOrFragment = replace(/[?#].*$/, "")', () => {
	test('differential', () => {
		const inputs = draws(['?', '#', '/', 'a', '\n', '\r', ' ', ' ', ' '], 14, 601);
		expect(disagreements(inputs, withoutQueryOrFragment, (s) => s.replace(/[?#].*$/, ''))).toEqual(
			[],
		);
	});

	test('linear on the input the retired regex choked on', () => {
		assertLinear(
			'withoutQueryOrFragment',
			(n) => `${'#'.repeat(n)}\n#`,
			withoutQueryOrFragment,
			20_000,
		);
		assertLinear(
			'withoutQueryOrFragment whole',
			(n) => 'a/'.repeat(n),
			withoutQueryOrFragment,
			20_000,
		);
	});
});

// ---------------------------------------------------------------------------
// src/core/components/component_text_area/tag_grammar.ts
// ---------------------------------------------------------------------------

describe('tag_grammar.ts — per-type mark parsers = their retired regexes', () => {
	// The payload `.` read as PHP PCRE's (`[^\n]`: only `\n` ends — owner 2026-12-13).
	const ORACLES: Record<keyof typeof MARK_TAG_PATTERNS_FOR_TEST, RegExp> = {
		index: /^\[(\/?)index-([a-z])-([0-9]{1,6})(?:-([^-]{0,22}))?(?:-data:[^\n]*:data)?\]$/,
		geo: /^\[geo-([a-z])-([0-9]{1,6})(?:-([^-]{0,22}))?(?:-data:[^\n]*:data)?\]$/,
		page: /^\[page-([a-z])-([0-9]{1,6})(?:-([^-]{0,22}))?(?:-data:[^\n]*:data)?\]$/,
		person: /^\[person-([a-z])-([0-9]{0,6})-([^-]{0,22})(?:-data:[^\n]*:data)?\]$/,
		note: /^\[note-([a-z])-([0-9]{1,6})(?:-([^-]{0,22}))?(?:-data:[^\n]*:data)?\]$/,
		lang: /^\[lang-([a-z])-([0-9]{1,6})-([^-]{0,22})(?:-data:[^\n]*:data)?\]$/,
		draw: /^\[draw-([a-z])-([0-9]{1,6})(?:-([^-]{0,22}))?(?:-data:[^\n]*:data)?\]$/,
	};

	/** `[` + slash? + name + `-` + state + `-` + digits + a random tail. */
	function markDraws(name: string, seed: number): string[] {
		const random = seeded(seed);
		const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
		const tails = draws(
			[
				'-',
				'ab',
				'a',
				']',
				'-data:',
				':data',
				':data]',
				'data:',
				'\n',
				'\r',
				'\u2028',
				'\u2029',
				' ',
				' ',
				'x'.repeat(11),
				':',
			],
			5,
			seed + 1,
		);
		return tails.map((tail) => {
			const digits = '0123456789'.slice(0, Math.floor(random() * 8));
			const ending = random() < 0.6 ? ']' : '';
			return `${pick(['[', '[/', '[', '[', 'x'])}${pick([name, name, name, 'NOTE'])}-${pick(['a', 'z', 'a', 'A', '-'])}-${digits}${tail}${ending}`;
		});
	}

	for (const [type, pattern] of Object.entries(MARK_TAG_PATTERNS_FOR_TEST)) {
		test(`${type}`, () => {
			const oracleRegex = ORACLES[type as keyof typeof ORACLES];
			const inputs = [
				...markDraws(pattern.name, 700 + type.length),
				...draws(['[', ']', '-', type, 'a', '1', 'data:', ':data', '/'], 10, 750),
			];
			const oracle = (s: string) => {
				const m = oracleRegex.exec(s);
				return m === null ? null : [...m];
			};
			expect(matchCount(inputs, oracle)).toBeGreaterThan(40);
			expect(disagreements(inputs, (s) => matchMarkTagForTest(s, pattern), oracle)).toEqual([]);
		});
	}

	test('owner 2026-12-13 "match PHP: only \\n ends": \\r / U+2028 / U+2029 in a payload parse, \\n refuses', () => {
		for (const [type, pattern] of Object.entries(MARK_TAG_PATTERNS_FOR_TEST)) {
			const oracleRegex = ORACLES[type as keyof typeof ORACLES];
			const head = `[${pattern.name}-a-1-L`;
			for (const gap of ['\r', '\u2028', '\u2029']) {
				const mark = `${head}-data:x${gap}y:data]`;
				const parsed = matchMarkTagForTest(mark, pattern);
				expect(parsed, `${type} ${JSON.stringify(gap)}`).not.toBeNull();
				expect(parsed).toEqual([...(oracleRegex.exec(mark) ?? [])]);
			}
			expect(matchMarkTagForTest(`${head}-data:x\ny:data]`, pattern)).toBeNull();
		}
	});

	test('linear on long payloads', () => {
		const index = MARK_TAG_PATTERNS_FOR_TEST.index;
		assertLinear(
			'index payload',
			(n) => `[index-a-1-ab-data:${':data'.repeat(n)}`,
			(s) => matchMarkTagForTest(s, index),
			5_000,
		);
		assertLinear(
			'index payload ok',
			(n) => `[index-a-1-ab-data:${'x'.repeat(n)}:data]`,
			(s) => matchMarkTagForTest(s, index),
			20_000,
		);
	});
});

// ---------------------------------------------------------------------------
// literal-frame file-name tests (imagemagick.ts, file_ops.ts, staged_files.ts)
// ---------------------------------------------------------------------------

describe('file-name frames = their retired runtime regexes', () => {
	const escapeRegExp = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const NAME = ['a', '-', '1', '.', '_', 'f', '+', '(', 'x'];
	const names = draws(NAME, 10, 801);
	const stems = draws(NAME, 3, 802);
	const exts = draws(['.', 'a', '1', '+'], 3, 803);

	test('isSequenceSibling (imagemagick sweepSequenceSiblings)', () => {
		const bad: string[] = [];
		names.forEach((name, i) => {
			const stem = stems[i] as string;
			const ext = (exts[i] as string).startsWith('.') ? (exts[i] as string) : '';
			const want = new RegExp(`^${escapeRegExp(stem)}-\\d+${escapeRegExp(ext)}$`).test(
				`${stem.slice(0, i % 3)}${name}`,
			);
			const got = isSequenceSibling(`${stem.slice(0, i % 3)}${name}`, stem, ext);
			if (got !== want && bad.length < 5) bad.push(JSON.stringify([name, stem, ext, got]));
		});
		expect(bad).toEqual([]);
		expect(isSequenceSibling('a.b-12.jpg', 'a.b', '.jpg')).toBe(true);
		expect(isSequenceSibling('a.b-.jpg', 'a.b', '.jpg')).toBe(false);
		expect(isSequenceSibling('axb-1.jpg', 'a.b', '.jpg')).toBe(false);
	});

	test('isFramedBy (deleted versions + staged collisions)', () => {
		const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{3,6}$/;
		const HEX = /^[0-9a-f]{1,8}$/;
		const random = seeded(804);
		const bad: string[] = [];
		for (let i = 0; i < DRAWS; i += 1) {
			const stem = stems[i] as string;
			const suffix = random() < 0.5 ? '' : `.${exts[i]}`;
			const stamp = [
				'2024-01-02_123',
				'2024-01-02_12',
				'2024-1-02_1234',
				'ff',
				'0a1b2c3d',
				'0a1b2c3d4',
				'',
			][Math.floor(random() * 7)];
			// the name's own suffix differs from the tested one a fifth of the time
			const nameSuffix = random() < 0.2 ? `.${exts[(i + 1) % DRAWS]}` : suffix;
			const name =
				random() < 0.7 ? `${stem}_deleted_${stamp}${nameSuffix}` : `${stem}-${stamp}${nameSuffix}`;
			const deletedWant = new RegExp(
				`^${escapeRegExp(stem)}_deleted_[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{3,6}${escapeRegExp(suffix)}$`,
			).test(name);
			if (isFramedBy(name, `${stem}_deleted_`, suffix, STAMP) !== deletedWant && bad.length < 5)
				bad.push(`deleted ${name}`);
			// staged stems are [A-Za-z0-9_.-] only (stagedTmpName); '+' / '(' would be regex syntax there
			if (/[+(]/.test(stem + suffix)) continue;
			const collisionWant = new RegExp(
				`^${stem.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}-[0-9a-f]{1,8}${suffix.replace(/\./g, '\\.')}$`,
			).test(name);
			if (isFramedBy(name, `${stem}-`, suffix, HEX) !== collisionWant && bad.length < 5)
				bad.push(`collision ${name}`);
		}
		expect(bad).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// src/core/ontology/cache_origins.ts
// ---------------------------------------------------------------------------

describe('cache_origins.ts — stackFrames = its retired runtime regex', () => {
	const oracle = (stack: string, root: string) => {
		const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const anchored = new RegExp(
			`${escapeRegExp(root.endsWith('/') ? root.slice(0, -1) : root)}[/\\\\]((?:src|test)[/\\\\][^:()\\n]+?\\.ts):(\\d+)`,
			'g',
		);
		return [...stack.matchAll(anchored)].map((m) => ({
			module: (m[1] as string).replaceAll('\\', '/'),
			line: Number(m[2]),
		}));
	};

	test('differential', () => {
		const inputs = draws(
			[
				'/r/src/a.ts:12',
				'/r\\test\\b.ts:3',
				'/r',
				'/r/src/',
				'/r\\test\\',
				'/',
				'\\',
				'src',
				'test',
				'a',
				'.ts',
				'.ts:',
				':',
				'1',
				'(',
				')',
				'\n',
				' ',
			],
			12,
			901,
		);
		expect(matchCount(inputs, (s) => oracle(s, '/r').length > 0)).toBeGreaterThan(100);
		expect(
			disagreements(
				inputs,
				(s) => stackFrames(s, '/r'),
				(s) => oracle(s, '/r'),
			),
		).toEqual([]);
	});

	test('linear', () => {
		assertLinear(
			'stackFrames root run',
			(n) => '/r/src/a'.repeat(n),
			(s) => stackFrames(s, '/r'),
			5_000,
		);
		assertLinear(
			'stackFrames whole',
			(n) => '    at f (/r/src/a.ts:12:3)\n'.repeat(n),
			(s) => stackFrames(s, '/r'),
			1_000,
		);
	});
});

// ---------------------------------------------------------------------------
// src/core/harvest/harvest.ts
// ---------------------------------------------------------------------------

describe('harvest.ts — metaCharset = its retired regex', () => {
	const oracle = (s: string) => /<meta[^>]+charset=["']?([\w.:-]+)/i.exec(s)?.[1];

	test('differential', () => {
		const inputs = draws(
			[
				'<meta',
				'<META',
				'<meta ',
				'<',
				'charset=',
				'CHARSET=',
				'"',
				"'",
				'>',
				'a',
				'-',
				' ',
				'utf-8',
				'K',
			],
			10,
			1001,
		);
		expect(matchCount(inputs, oracle)).toBeGreaterThan(150);
		expect(disagreements(inputs, metaCharset, oracle)).toEqual([]);
	});

	test('linear on the input the retired regex choked on', () => {
		assertLinear('metaCharset <META= run', (n) => '<META='.repeat(n), metaCharset, 5_000);
		assertLinear('metaCharset long tag', (n) => `<meta ${'x'.repeat(n)}`, metaCharset, 20_000);
		assertLinear('metaCharset many tags', (n) => '<meta a>'.repeat(n), metaCharset, 5_000);
	});
});

// ---------------------------------------------------------------------------
// src/diffusion/targets/mariadb/db.ts
// ---------------------------------------------------------------------------

describe('mariadb/db.ts — columnAtRow = its retired regex', () => {
	const oracle = (s: string) => {
		const m = /column (?:'([^']+)'|(?:`[^`]*`\.)*`([^`]+)`) at row (\d+)/.exec(s);
		return m === null ? null : { column: (m[1] ?? m[2]) as string, row: Number(m[3]) };
	};

	test('differential', () => {
		const inputs = draws(
			[
				'column ',
				"column 'a",
				'column `',
				"'",
				'`',
				'`.`',
				'.',
				'a',
				"' at row 1",
				'` at row 2',
				' at row ',
				'1',
				' ',
			],
			8,
			1101,
		);
		expect(matchCount(inputs, oracle)).toBeGreaterThan(200);
		expect(disagreements(inputs, columnAtRow, oracle)).toEqual([]);
	});

	test('linear', () => {
		assertLinear(
			'columnAtRow backtick run',
			(n) => `column ${'`a`.'.repeat(n)}`,
			columnAtRow,
			5_000,
		);
	});
});

// ---------------------------------------------------------------------------
// src/diffusion/parsers/parser_helper.ts
// ---------------------------------------------------------------------------

describe('parser_helper.ts — placeholder + marker cleanup = their retired runtime regexes', () => {
	const EMPTY_MARKER = '\x00EMPTY\x00';
	const esc = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const oldCleanup = (text: string) => {
		let result = text;
		const marker = esc(EMPTY_MARKER);
		for (const sep of [',', '-', '/', '\\|']) {
			result = result.replace(new RegExp(`\\s*${sep}\\s*${marker}`, 'g'), '');
			result = result.replace(new RegExp(`${marker}\\s*${sep}\\s*`, 'g'), '');
		}
		result = result.replace(new RegExp(marker, 'g'), '');
		result = result.replace(/^\s*[,\-/|]\s*/, '');
		return withoutTrailingSeparator(result);
	};
	const oldReplace = (pattern: string, values: (string | null)[]) => {
		if (!pattern) return '';
		const names: string[] = [];
		for (const m of pattern.matchAll(/\$\{([a-zA-Z0-9_]+)\}/g))
			if (!names.includes(m[1] as string)) names.push(m[1] as string);
		let result = pattern;
		names.forEach((name, i) => {
			const value = values[i];
			const isEmpty = value === null || value === undefined || value === '';
			const phRegex = new RegExp(`\\$\\{${esc(name)}\\}`, 'g');
			result = result.replace(phRegex, isEmpty ? EMPTY_MARKER : `${i}`);
		});
		return oldCleanup(result).replace(/(\d+)/g, (_, i) => String(values[Number(i)]));
	};

	test('cleanupFormatting', () => {
		const inputs = draws([',', '-', '/', '|', EMPTY_MARKER, 'a', ' ', '\t', '\n', ' '], 14, 1201);
		expect(matchCount(inputs, (s) => oldCleanup(s) !== s)).toBeGreaterThan(1000);
		expect(disagreements(inputs, cleanupFormatting, oldCleanup)).toEqual([]);
	});

	test('replace', () => {
		const patterns = draws(
			['${a}', '${b}', '${a_1}', '${', '}', ', ', ' - ', '/', '|', 'x', ' '],
			8,
			1202,
		);
		const random = seeded(1203);
		const valueSets = patterns.map(() =>
			[0, 1, 2].map(() => [null, '', 'v', '$&'][Math.floor(random() * 4)] as string | null),
		);
		const bad: string[] = [];
		patterns.forEach((pattern, i) => {
			const values = valueSets[i] as (string | null)[];
			const got = replacePattern(pattern, values);
			const want = oldReplace(pattern, values);
			if (got !== want && bad.length < 5) bad.push(JSON.stringify([pattern, values, got, want]));
		});
		expect(bad).toEqual([]);
	});

	test('linear on the inputs the retired regexes choked on', () => {
		assertLinear(
			'cleanupFormatting ws run',
			(n) => `a${' '.repeat(n)}a`,
			cleanupFormatting,
			20_000,
		);
		assertLinear(
			'cleanupFormatting ws + sep run',
			(n) => `a${' ,'.repeat(n)}a`,
			cleanupFormatting,
			10_000,
		);
		assertLinear(
			'cleanupFormatting markers',
			(n) => `a${`, ${EMPTY_MARKER} - `.repeat(n)}a`,
			cleanupFormatting,
			2_000,
		);
	});
});

// ---------------------------------------------------------------------------
// src/core/resolve/html_text.ts — decodeLegacyClientEntities (rewritten) + the
// stripTagsExcept opener (kept: exemption, timing proof below)
// ---------------------------------------------------------------------------

describe('html_text.ts — decodeLegacyClientEntities = its retired alternation', () => {
	const MAP: Record<string, string> = {
		nbsp: ' ',
		amp: '&',
		'#38': '&',
		lt: '<',
		'#60': '<',
		gt: '>',
		'#62': '>',
		apos: "'",
		'#39': "'",
		quot: '"',
		'#34': '"',
	};
	const oracle = (s: string) =>
		s.replace(
			new RegExp(`&(${Object.keys(MAP).join('|')});`, 'g'),
			(entity, body: string) => MAP[body] ?? entity,
		);

	test('differential', () => {
		const inputs = draws(
			['&', ';', '&amp;', '&lt', 'nbsp;', '&#38', '#3', '8', 'a', '&constructor;', 'quot', 'AMP'],
			10,
			1301,
		);
		expect(matchCount(inputs, (s) => oracle(s) !== s)).toBeGreaterThan(500);
		expect(disagreements(inputs, decodeLegacyClientEntities, oracle)).toEqual([]);
	});

	test('linear', () => {
		assertLinear(
			'decodeLegacyClientEntities & run',
			(n) => '&'.repeat(n),
			decodeLegacyClientEntities,
			20_000,
		);
		assertLinear(
			'decodeLegacyClientEntities whole',
			(n) => '&amp;x'.repeat(n),
			decodeLegacyClientEntities,
			5_000,
		);
	});
});

// ---------------------------------------------------------------------------
// TIMING PROOFS — files that keep an UNPROVEN exemption in the ReDoS lint
// ---------------------------------------------------------------------------

describe('ReDoS timing proofs — core / diffusion', () => {
	test('html_text.ts: the stripTagsExcept keep-list opener scales linearly', () => {
		// `<(?!\/?(?:b|i)\b)` sticky, names validated [a-z][a-z0-9]*: a bounded
		// lookahead tried once per `<` (htmlTags owns the linear walk).
		const keep = ['b', 'i', 'em'];
		assertLinear(
			'stripTagsExcept < run',
			(n) => '<'.repeat(n),
			(s) => stripTagsExcept(s, keep),
			20_000,
		);
		assertLinear(
			'stripTagsExcept </b run',
			(n) => '</b'.repeat(n),
			(s) => stripTagsExcept(s, keep),
			10_000,
		);
		assertLinear(
			'stripTagsExcept </em run',
			(n) => '<em <'.repeat(n),
			(s) => stripTagsExcept(s, keep),
			5_000,
		);
		assertLinear(
			'stripTagsExcept tags',
			(n) => '<p>a</p><b>c</b>'.repeat(n),
			(s) => stripTagsExcept(s, keep),
			2_000,
		);
	});

	test('tr_mark_scan.ts: the markShape head regex scales linearly', () => {
		// The head is `\[(?<slash>…)(?<type>a|b)-(?<state>…)-(?<id>[0-9]{n,6})`,
		// sticky, every quantifier bounded: one constant-cost attempt per `[`.
		const shape = markShape({ types: ['index', 'geo'], slash: 'optional', tail: 'labelOptional' });
		assertLinear(
			'scanMarks [ run',
			(n) => '['.repeat(n),
			(s) => scanMarks(s, shape),
			20_000,
		);
		assertLinear(
			'scanMarks near heads',
			(n) => '[/index-a-12345'.repeat(n),
			(s) => scanMarks(s, shape),
			2_000,
		);
		assertLinear(
			'scanMarks marks',
			(n) => '[index-a-1-x] t [/index-a-1-x]'.repeat(n),
			(s) => scanMarks(s, shape),
			1_000,
		);
	});

	test('append_merge.ts: the bracket-tag head and the TC detector scale linearly', () => {
		// BRACKET_TAG_HEAD = `\[\/?(?:families)-[a-z]-[0-9]{0,6}(\]|-)` and the
		// TC_PATTERN copy: alternations of literals with bounded quantifiers.
		assertLinear('containsDedaloTag [ run', (n) => '['.repeat(n), containsDedaloTag, 20_000);
		assertLinear(
			'containsDedaloTag near heads',
			(n) => '[/index-a-123456'.repeat(n),
			containsDedaloTag,
			2_000,
		);
		assertLinear(
			'containsDedaloTag near TC',
			(n) => '[TC_00:00:00.12'.repeat(n),
			containsDedaloTag,
			2_000,
		);
	});

	test('tipo_match.ts: compiled affected_tipos patterns scale linearly', () => {
		// The pattern is DATA (a tool registration's `/regex/flags`, PHP preg_match
		// parity): EVERY one the repo ships (read from tools/*/register.json, never a
		// hand copy) is compiled and timed on hostile tipos — letters, digits, both.
		const shipped = shippedTipoPatterns(join(import.meta.dir, '../..'));
		expect(shipped.length).toBeGreaterThanOrEqual(2);
		const hostile: readonly ((n: number) => string)[] = [
			(n) => 'a'.repeat(n),
			(n) => '0'.repeat(n),
			(n) => `ontology${'1'.repeat(n)}x`,
			(n) => `${'a0'.repeat(n)}!`,
		];
		for (const pattern of shipped) {
			const matcher = compileTipoMatcher([pattern], 'redos proof');
			hostile.forEach((make, index) => {
				assertLinear(`tipo matcher ${pattern} #${index}`, make, (s) => matcher.matches(s), 5_000);
			});
		}
	});

	test('media_copy.ts: the hardening denial and the Rule B classifier scale linearly', () => {
		// HARDENING_DENIED = `\.(?:ext|…|script deny)$` (i); Rule B = the generated
		// protection.ts ruleBPathPattern (per-segment lookahead over the refused names, a
		// nested quality's leading gap) over relpaths.
		const nested = publicFileClassifier(['image/1.5MB', 'av/404', 'web']);
		assertLinear('rule B gap run', (n) => `image/${'a/'.repeat(n)}x`, nested, 5_000);
		assertLinear(
			'rule B quality-name gap run',
			(n) => `image/${'1.5MB/'.repeat(n)}x`,
			nested,
			5_000,
		);
		assertLinear(
			'rule B near-refused run',
			(n) => `image/${'deletex/'.repeat(n)}1.5MB/x_a_1.jpg`,
			nested,
			5_000,
		);
		assertLinear('rule B long segment', (n) => `av/${'a'.repeat(n)}/404/x_a_1.mp4`, nested, 5_000);
		const classify = publicFileClassifier(['1.5MB', 'web']);
		assertLinear('classifier dot run', (n) => `web/${'.a'.repeat(n)}`, classify, 5_000);
		assertLinear('classifier slash run', (n) => `web/${'a/'.repeat(n)}x_a_1.jpg`, classify, 5_000);
		assertLinear(
			'classifier underscore run',
			(n) => `web/a/${'_a'.repeat(n)}.jpg`,
			classify,
			5_000,
		);
	});

	test('copy_scope.ts: the refused-segment matcher and the quality locator scale linearly', () => {
		// `^(?:<case-classed master tiers | deleted>)$` — an anchored literal alternation.
		const isRefused = refusedSegmentMatcher();
		assertLinear('refused near-miss', (n) => `${'deleted'.repeat(n)}`, isRefused, 5_000);
		assertLinear('refused case run', (n) => `${'DeLeTe'.repeat(n)}d`, isRefused, 5_000);
		const judge = qualityFolderJudge(['image/1.5MB', 'av/404']);
		assertLinear('locator gap run', (n) => `image/${'a/'.repeat(n)}x.jpg`, judge, 5_000);
	});

	test('html_scan.ts: the attribute grammar and the text element end tag scale linearly', () => {
		// name (= value)?, sticky: a failed value gives back only the blanks before it, once per name.
		assertLinear('blanks before no value', (n) => `<b${' a \t'.repeat(n)}>`, scanBoundaries, 5_000);
		assertLinear('one blank run', (n) => `<b a${' '.repeat(n)}b>`, scanBoundaries, 20_000);
		assertLinear('unclosed quote', (n) => `<b a="${"'x ".repeat(n)}`, scanBoundaries, 5_000);
		// `</name` + one lookahead character: a near-miss fails at a fixed length.
		assertLinear(
			'end tag near-miss',
			(n) => `<title>${'</titlex'.repeat(n)}`,
			scanBoundaries,
			5_000,
		);
		assertLinear('many text elements', (n) => '<title>a</title>'.repeat(n), scanBoundaries, 5_000);
		assertLinear('many unclosed ones', (n) => '<title>'.repeat(n), scanBoundaries, 5_000);
	});
});

/**
 * LINEAR REWRITES of regexes the ReDoS lint (redos_lint_tripwire) found
 * super-linear — each new scanner is held to the RETIRED regex, verbatim, as
 * its oracle on seeded random inputs over a hostile alphabet (the characters
 * that drive the old backtracking plus the ones that end it), and to linear
 * scaling on the input that made the old one quadratic (W3, the G2 class).
 *
 * A mutant that only gets the common case right (drops the interior-run case,
 * the empty-body heading, the hyphens between two dots…) diverges from the
 * oracle within a few hundred draws; 4000 per case keeps that certain.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { passageLocator } from '../../src/ai/rag/llm_provider.ts';
import {
	trimChars,
	trimEndChars,
	trimEndRegexWhitespace,
	trimLeadingZerosBeforeDigit,
	trimStartChars,
} from '../../src/core/concepts/linear_text.ts';
import { dotsAbsorbHyphens } from '../../src/core/diffusion_bridge/published_files.ts';
import { parseConnectedComponentsReport } from '../../src/core/media/region_split.ts';
import { nextNamedToken } from '../../src/core/search/params.ts';
import { PHP_NUMERIC } from '../../src/core/section/record/value_shape.ts';
import { withoutTrailingSeparator } from '../../src/diffusion/parsers/parser_helper.ts';
import { phpTrim } from '../../src/diffusion/parsers/php_string.ts';
import { fillTemplate } from '../../src/diffusion/resolve/rdf_graph.ts';
import { assertLinear } from '../helpers/linear_timing.ts';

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

/** Random strings of length 0..maxLength over `alphabet` (array of code units / short strings). */
function draws(alphabet: readonly string[], maxLength: number, seed: number): string[] {
	const random = seeded(seed);
	const out: string[] = [];
	for (let draw = 0; draw < DRAWS; draw += 1) {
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
	// The corpus floor: an empty verdict over an empty corpus would prove nothing.
	expect(inputs.length).toBeGreaterThan(0);
	const bad: string[] = [];
	for (const input of inputs) {
		const got = JSON.stringify(rewritten(input));
		const want = JSON.stringify(oracle(input));
		if (got !== want && bad.length < 5)
			bad.push(`${JSON.stringify(input)}: got ${got}, want ${want}`);
	}
	return bad;
}

const WS = [' ', '\t', '\n', '\r', '\u00a0', '\u2028', '\ufeff'];

describe('the differential can fail', () => {
	test('a planted divergence is reported, an identical pair is not', () => {
		expect(draws(['a'], 4, 0)).toHaveLength(DRAWS);
		expect(
			disagreements(
				['a', 'b'],
				(s) => s,
				(s) => (s === 'b' ? 'x' : s),
			),
		).toHaveLength(1);
		expect(
			disagreements(
				['a', 'b'],
				(s) => s,
				(s) => s,
			),
		).toHaveLength(0);
	});
});

describe('linear_text helpers = the retired `X+$` regexes', () => {
	test('trimEndChars / trimStartChars / trimChars', () => {
		const inputs = draws(['/', '-', '.', 'a', '0', ' ', '\n', '\r'], 14, 1);
		expect(
			disagreements(
				inputs,
				(s) => trimEndChars(s, '/'),
				(s) => s.replace(/\/+$/, ''),
			),
		).toEqual([]);
		expect(
			disagreements(
				inputs,
				(s) => trimEndChars(s, '\r\n'),
				(s) => s.replace(/[\r\n]+$/, ''),
			),
		).toEqual([]);
		expect(
			disagreements(
				inputs,
				(s) => trimEndChars(s, '0'),
				(s) => s.replace(/0+$/, ''),
			),
		).toEqual([]);
		expect(
			disagreements(
				inputs,
				(s) => trimStartChars(s, '-'),
				(s) => s.replace(/^-+/, ''),
			),
		).toEqual([]);
		expect(
			disagreements(
				inputs,
				(s) => trimChars(s, '/'),
				(s) => s.replace(/^\/+|\/+$/g, ''),
			),
		).toEqual([]);
		expect(
			disagreements(
				inputs,
				(s) => trimChars(s, '-.'),
				(s) => s.replace(/^[-.]+|[-.]+$/g, ''),
			),
		).toEqual([]);
	});

	test('trimEndRegexWhitespace = replace(/\\s+$/, "")', () => {
		const inputs = draws([...WS, 'a', '\u200b'], 12, 2);
		expect(disagreements(inputs, trimEndRegexWhitespace, (s) => s.replace(/\s+$/, ''))).toEqual([]);
	});

	test('trimLeadingZerosBeforeDigit = replace(/^0+(?=\\d)/, "")', () => {
		const inputs = draws(['0', '1', 'a', '.'], 8, 11);
		expect(
			disagreements(inputs, trimLeadingZerosBeforeDigit, (s) => s.replace(/^0+(?=\d)/, '')),
		).toEqual([]);
	});

	test('linear on the interior run that made `X+$` quadratic', () => {
		// The old regex: quadratic on `'/' × n + 'a'`; the scan from the end is O(1) there,
		// so time the case it does walk — an all-run value.
		const regexCost = assertLinear(
			'trimEndChars',
			(n) => `${'/'.repeat(n)}a`,
			(s) => trimEndChars(s, '/'),
			20_000,
		);
		expect(regexCost.largeMs).toBeLessThan(50);
		assertLinear(
			'trimEndChars all-run',
			(n) => '/'.repeat(n),
			(s) => trimEndChars(s, '/'),
			20_000,
		);
		assertLinear(
			'trimChars',
			(n) => `a${'-'.repeat(n)}a`,
			(s) => trimChars(s, '-'),
			20_000,
		);
	});
});

describe('bespoke rewrites = their retired regex', () => {
	test('phpTrim', () => {
		const inputs = draws([' ', '\t', '\n', '\r', '\0', '\x0B', '\u00a0', 'a'], 12, 3);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the retired oracle, verbatim.
		const retired = /^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g;
		expect(disagreements(inputs, phpTrim, (s) => s.replace(retired, ''))).toEqual([]);
	});

	test('passageLocator', () => {
		const random = seeded(4);
		const bad: string[] = [];
		for (const tipo of draws(['-', 'a', '1'], 6, 5)) {
			const sectionId = Math.floor(random() * 3) - 1;
			const got = passageLocator({ sectionTipo: tipo, sectionId });
			const want = `${tipo}-${sectionId}`.replace(/^-+|-+$/g, '');
			if (got !== want) bad.push(`${tipo}/${sectionId}: ${got} ≠ ${want}`);
		}
		expect(bad).toEqual([]);
	});

	test('dotsAbsorbHyphens = replace(/-*\\.-*/g, ".")', () => {
		const inputs = draws(['-', '.', 'a'], 14, 6);
		expect(disagreements(inputs, dotsAbsorbHyphens, (s) => s.replace(/-*\.-*/g, '.'))).toEqual([]);
		assertLinear('dotsAbsorbHyphens', (n) => `${'-'.repeat(n)}a`, dotsAbsorbHyphens, 20_000);
	});

	test('withoutTrailingSeparator = replace(/\\s*[,\\-/|]\\s*$/, "")', () => {
		const inputs = draws([...WS, ',', '-', '/', '|', 'a'], 12, 7);
		expect(
			disagreements(inputs, withoutTrailingSeparator, (s) => s.replace(/\s*[,\-/|]\s*$/, '')),
		).toEqual([]);
		assertLinear(
			'withoutTrailingSeparator',
			(n) => `a${' '.repeat(n)},${' '.repeat(n)}`,
			withoutTrailingSeparator,
			20_000,
		);
	});

	test('nextNamedToken = /_[A-Za-z][A-Za-z0-9]*?\\d+_/ resumed one character on', () => {
		const retired = /_[A-Za-z][A-Za-z0-9]*?\d+_/g;
		const oracle = (s: string): string[] => {
			const found: string[] = [];
			retired.lastIndex = 0;
			for (let m = retired.exec(s); m !== null; m = retired.exec(s)) {
				found.push(`${m.index}:${m[0]}`);
				retired.lastIndex = m.index + 1;
			}
			return found;
		};
		const scanned = (s: string): string[] => {
			const found: string[] = [];
			for (let t = nextNamedToken(s, 0); t !== null; t = nextNamedToken(s, t.start + 1))
				found.push(`${t.start}:${s.slice(t.start, t.end)}`);
			return found;
		};
		const inputs = draws(['_', 'a', 'Z', '0', '9', ' ', '-'], 16, 9);
		expect(disagreements(inputs, scanned, oracle)).toEqual([]);
		expect(scanned('x _RT0x12_ _a1_ _1a_ _ab_')).toEqual(['2:_RT0x12_', '11:_a1_']);
		assertLinear('nextNamedToken', (n) => `_A${'0'.repeat(n)}0A0_`, scanned, 20_000);
	});

	test('fillTemplate placeholders = replace(/\\$\\{([^}]*)\\}/g, …)', () => {
		const entries = [
			{ id: 'a', value: 'X' },
			{ id: '', value: 'E' },
			{ id: 'a$', value: 'Y' },
		];
		const values = new Map(entries.map((e) => [e.id, e.value]));
		const oracle = (s: string): string =>
			s.replace(/\$\{([^}]*)\}/g, (token, id: string) => values.get(id) ?? token);
		const inputs = draws(['$', '{', '}', 'a', 'b'], 14, 10);
		expect(disagreements(inputs, (s) => fillTemplate(s, entries, ''), oracle)).toEqual([]);
		assertLinear(
			'fillTemplate',
			(n) => '${'.repeat(n),
			(s) => fillTemplate(s, entries, ''),
			20_000,
		);
	});

	test('PHP_NUMERIC accepts exactly the retired language, linearly', () => {
		const retired = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
		const inputs = draws(['1', '0', '.', 'e', 'E', '+', '-', 'x'], 10, 8);
		expect(
			disagreements(
				inputs,
				(s) => retired.exec(s)?.slice(),
				(s) => PHP_NUMERIC.exec(s)?.slice(),
			),
		).toEqual([]);
		assertLinear(
			'PHP_NUMERIC',
			(n) => `${'1'.repeat(n)}x`,
			(s) => PHP_NUMERIC.test(s),
			5_000,
		);
	});

	test('parseConnectedComponentsReport: same regions as the unanchored line regex, linearly', () => {
		const retired = /(\d+)x(\d+)\+(\d+)\+(\d+)\s+[\d.,-]+\s+(\d+)\s+gray\((\d+)\)/;
		const oracle = (report: string) => {
			const out: number[][] = [];
			for (const line of report.split('\n')) {
				const match = retired.exec(line);
				if (match === null || Number(match[6]) !== 255) continue;
				out.push(match.slice(1, 6).map(Number));
			}
			return out;
		};
		// Inputs built from WHOLE report-line templates (the shape `-connected-components`
		// prints), then mutated: a random prefix (digits, letters, ':', spaces), random gray
		// level, random corruption — so the oracle finds regions in a large share of draws
		// and the differential compares real answers, not [] with [] (489c464d57 #4).
		const random = seeded(9);
		const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
		const int = () => String(Math.floor(random() * 300));
		const line = () => {
			const prefix = pick(['', '', '  ', '0: ', '12:', 'a', '7', 'x ', ':']);
			const template = `${prefix}${int()}x${int()}+${int()}+${int()} ${int()}.5,${int()}.5 ${int()} gray(${pick(['255', '255', '0', '128'])})`;
			const cut = random() < 0.2 ? Math.floor(random() * template.length) : -1;
			return cut === -1
				? template
				: template.slice(0, cut) + pick(['', ' ', 'x', '+', '\t']) + template.slice(cut + 1);
		};
		const bad: string[] = [];
		const answers = new Set<string>();
		let withRegions = 0;
		for (let draw = 0; draw < DRAWS; draw += 1) {
			const report = Array.from({ length: 1 + Math.floor(random() * 4) }, line).join('\n');
			const want = oracle(report);
			if (want.length > 0) withRegions += 1;
			answers.add(JSON.stringify(want));
			const got = parseConnectedComponentsReport(report, 0).map((r) => [
				r.width,
				r.height,
				r.x,
				r.y,
				r.area,
			]);
			if (JSON.stringify(got) !== JSON.stringify(want) && bad.length < 5)
				bad.push(JSON.stringify(report));
		}
		expect(withRegions).toBeGreaterThan(DRAWS / 4);
		expect(answers.size).toBeGreaterThan(DRAWS / 4);
		expect(bad).toEqual([]);
		assertLinear(
			'parseConnectedComponentsReport',
			(n) => '1'.repeat(n),
			(s) => parseConnectedComponentsReport(s, 0),
			5_000,
		);
	});

	test('ffmpeg encoder-list pattern: same encoders as the retired `^\\s*` form', () => {
		const retired = /^\s*A[A-Z.]{5}\s+(\S+)/gm;
		const current = /^[^\S\n\r\u2028\u2029]*A[A-Z.]{5}\s+(\S+)/gm; // src/core/media/engine/ffmpeg.ts probeAudioCodec
		// probeAudioCodec is private (it spawns ffmpeg): the gate pins the pattern IN the source.
		expect(
			readFileSync(new URL('../../src/core/media/engine/ffmpeg.ts', import.meta.url), 'utf8'),
		).toContain(`/${current.source}/gm`);
		const names = (pattern: RegExp, text: string) =>
			[...text.matchAll(pattern)].map((match) => match[1]);
		const inputs = draws([' ', '\n', '\r', 'A', 'B', '.', 'aac', '\t'], 20, 10);
		expect(
			disagreements(
				inputs,
				(s) => names(current, s),
				(s) => names(retired, s),
			),
		).toEqual([]);
		assertLinear(
			'ffmpeg encoders',
			(n) => '\n'.repeat(n),
			(s) => names(current, s),
			20_000,
		);
	});
});

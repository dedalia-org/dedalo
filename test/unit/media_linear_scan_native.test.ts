/**
 * MEDIA INPUT SCANS ARE LINEAR — the G2 class on request-reachable media input
 * (RC deep audit W3: RCX-009 / RCX-010 / RCX-011 / RCX-102).
 *
 *  - RCX-011 svg_safety ENVELOPE_REFUSALS: every pattern scales at most
 *    linearly over hostile SVG text (a `to=` + whitespace run was O(n²) — an
 *    upload froze the process for hours), and the rewritten 'script URL'
 *    pattern decides EXACTLY as the retired one (seeded differential).
 *  - RCZ-010 svg_safety svgEnvelopeRefusal (the RCX-095 STRUCTURAL parse on the
 *    save path): linear in xmlns declarations × elements (the retired scope
 *    copied the whole inherited map per element — minutes on one save), linear
 *    on mismatched close tags at the depth cap, and refused past
 *    MAX_ENVELOPE_DEPTH / MAX_ENVELOPE_XMLNS_PER_ELEMENT. Red-first: the retired
 *    `new Map(parent)` scope breaches the declarations × elements leg (×16).
 *  - RCX-010 repair.ts envelope raster href: the `xlink:href="(\S+\.ext)"`
 *    lookup is a linear scan with the retired regex's exact answer.
 *  - RCX-102 rich_text_image_reconcile: the `<img … src="…">` scan and the
 *    `[?#].*$` query strip are linear and answer as the retired regexes.
 *  - RCX-009 verify_content: a degenerate RIFF / ISO-BMFF chain of empty
 *    chunks costs a bounded walk (headers read out of windows, a top-level
 *    chunk cap past which the file is REFUSED), not one readSync per 8 bytes.
 *
 * Every retired regex is kept VERBATIM here as the differential's oracle, run
 * on SHORT inputs only (where its backtracking is harmless).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type MediaTypeSpec, mediaTypeOf } from '../../src/core/concepts/media.ts';
import {
	MAX_TOP_LEVEL_CHUNKS,
	verifyFileContent,
} from '../../src/core/media/engine/verify_content.ts';
import type { MediaIdentity, MediaPathOptions } from '../../src/core/media/path.ts';
import { envelopeRasterHref, fixEnvelopeRasterPath } from '../../src/core/media/repair.ts';
import {
	dropQueryAndFragment,
	imgSrcs,
	parseLegacyWebImageSrc,
	rewriteImgSrcs,
	__test as webImageScan,
} from '../../src/core/media/rich_text_image_reconcile.ts';
import {
	defaultRasterUrl,
	repointEnvelopeHref,
	svgOverlayLocation,
} from '../../src/core/media/svg_overlay.ts';
import {
	detectActiveSvgContent,
	ENVELOPE_REFUSALS,
	MAX_ENVELOPE_DEPTH,
	MAX_ENVELOPE_XMLNS_PER_ELEMENT,
	svgEnvelopeRefusal,
} from '../../src/core/media/svg_safety.ts';
import { assertLinear, measureScaling } from '../helpers/linear_timing.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

/** Deterministic PRNG (mulberry32) so a failure replays. */
function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A random string of `count` tokens drawn from `alphabet`. */
function hostile(random: () => number, alphabet: readonly string[], count: number): string {
	let out = '';
	for (let index = 0; index < count; index += 1) {
		out += alphabet[Math.floor(random() * alphabet.length)];
	}
	return out;
}

const DIFFERENTIAL_RUNS = 4000;
/** 8 MiB — the svg scan bound (verify_content SCAN_LIMIT) and MAX_ENVELOPE_BYTES. */
const EIGHT_MIB = 8 * 1024 * 1024;

// ─── RCX-011 ──────────────────────────────────────────────────────────────────

/** The retired 'script URL' pattern, verbatim (two \s* around an optional quote: O(n²)). */
const RETIRED_SCRIPT_URL =
	/(?:href|src|from|to|values)\s*=\s*["']?\s*(?:javascript|data:text\/html|vbscript)/i;

/** Hostile SVG text families: whitespace runs after every prefix a pattern can start on. */
const SVG_HOSTILE_FAMILIES: readonly { label: string; make: (n: number) => string }[] = [
	{ label: 'to= + newline run', make: (n) => `<svg><text to=${'\n'.repeat(n)}x</text></svg>` },
	{ label: "to=' + space run", make: (n) => `<svg><text to='${' '.repeat(n)}x</text></svg>` },
	{ label: 'href + space run before =', make: (n) => `<svg href${' '.repeat(n)}x</svg>` },
	{ label: 'repeated to=', make: (n) => `<svg>${'to= '.repeat(n)}</svg>` },
	{ label: '< + whitespace run', make: (n) => `<svg><${' '.repeat(n)}x</svg>` },
	{ label: 'repeated <', make: (n) => `<svg>${'< '.repeat(n)}</svg>` },
	{ label: ' on + letter run', make: (n) => `<svg on${'a'.repeat(n)} </svg>` },
	{ label: ' onx= + space run', make: (n) => `<svg onx=${' '.repeat(n)}x</svg>` },
	{ label: 'repeated " onx"', make: (n) => `<svg${' onx'.repeat(n)}</svg>` },
];

describe('RCX-011 svg_safety: every ENVELOPE_REFUSALS pattern is linear', () => {
	for (const family of SVG_HOSTILE_FAMILIES) {
		test(`detectActiveSvgContent on ${family.label}`, () => {
			assertLinear(family.label, family.make, detectActiveSvgContent, 256, EIGHT_MIB);
		});
	}

	test('each pattern alone, on every family (no pattern hides behind another)', () => {
		for (const { pattern, what } of ENVELOPE_REFUSALS) {
			for (const family of SVG_HOSTILE_FAMILIES) {
				assertLinear(
					`${what} / ${family.label}`,
					family.make,
					(text) => pattern.test(text),
					256,
					EIGHT_MIB,
				);
			}
		}
	});

	test('the script-URL pattern decides exactly as the retired one (seeded differential)', () => {
		const current = ENVELOPE_REFUSALS.find((entry) => entry.what === 'a script URL');
		expect(current).toBeDefined();
		const alphabet = [
			'to',
			'TO',
			'href',
			'src',
			'from',
			'values',
			'=',
			'=',
			' ',
			' ',
			'\n',
			'\t',
			'"',
			"'",
			'javascript',
			'JavaScript',
			'vbscript',
			'data:text/html',
			'data:text',
			'x',
			'j',
		];
		const random = prng(0x5eed011);
		for (let run = 0; run < DIFFERENTIAL_RUNS; run += 1) {
			const text = hostile(random, alphabet, 1 + Math.floor(random() * 14));
			const expected = RETIRED_SCRIPT_URL.test(text);
			if ((current?.pattern.test(text) ?? !expected) !== expected) {
				throw new Error(`script-URL differential diverges on ${JSON.stringify(text)}`);
			}
		}
	});

	test('the hand-picked script-URL cases still match / still pass', () => {
		const matches = [
			`href="javascript:x"`,
			`to = ' vbscript:`,
			`src=data:text/html,`,
			`values=\n"\njavascript`,
		];
		const passes = [`href="#x"`, `to=''javascript`, `on=off`, `href= x javascript`];
		for (const text of matches) expect(detectActiveSvgContent(text)).toContain('a script URL');
		for (const text of passes) expect(detectActiveSvgContent(text)).not.toContain('a script URL');
	});
});

// ─── RCZ-010 ──────────────────────────────────────────────────────────────────

const SVG_ROOT_NS = 'xmlns="http://www.w3.org/2000/svg"';

/** `count` distinct prefix declarations (`xmlns:p0="u" …`). */
function declarations(count: number, prefix = 'p'): string {
	let out = '';
	for (let index = 0; index < count; index += 1) out += ` xmlns:${prefix}${String(index)}="u"`;
	return out;
}

describe('RCZ-010 svgEnvelopeRefusal (the structural envelope parse) is linear', () => {
	test('D declarations × N elements, both grown (the retired scope copy was O(D·N))', () => {
		// Root declarations are NOT capped here on purpose: the root carries n of them
		// and the parse must refuse it at once, not copy them into every one of n children.
		assertLinear(
			'xmlns:pK × n on the root + <g/> × n',
			(n) => `<svg ${SVG_ROOT_NS}${declarations(n)}>${'<g/>'.repeat(n)}</svg>`,
			svgEnvelopeRefusal,
			256,
			EIGHT_MIB,
		);
	});

	test('the most declarations a root may carry × N elements, each sibling declaring one more', () => {
		const root = `<svg ${SVG_ROOT_NS}${declarations(MAX_ENVELOPE_XMLNS_PER_ELEMENT - 1)}>`;
		const make = (n: number) => `${root}${'<g xmlns:q="u"/>'.repeat(n)}</svg>`;
		// the answer is judged at fixed sizes: how often the timed runs repeat is the machine's speed
		for (const n of [1, 256, 1024]) expect(svgEnvelopeRefusal(make(n))).toBeNull();
		assertLinear(
			'root at the declaration cap + <g xmlns:q/> × n',
			make,
			svgEnvelopeRefusal,
			256,
			EIGHT_MIB,
		);
	});

	test('an element costs the same under a FULL inherited scope as under a bare one (the caps alone do not make the scope linear)', () => {
		// Under the two caps a per-element COPY of the inherited scope is "bounded" —
		// by 64 × 64 = 4096 bindings — so a scaling ratio cannot tell it from the
		// per-prefix stack: both grow with N. What tells them apart is the COST of one
		// element under a full scope. 62 nested ancestors each declaring 63 distinct
		// prefixes (≈3900 live bindings), then N siblings at the depth cap: the stack
		// pays nothing per sibling (no declarations, nothing pushed), a copy pays the
		// whole scope per sibling (~4000× the bare case). The bare twin has the same
		// nesting without declarations, so parse cost besides the scope is identical.
		const nesting = MAX_ENVELOPE_DEPTH - 2;
		const heavyOpen = Array.from(
			{ length: nesting },
			(_, depth) => `<g${declarations(MAX_ENVELOPE_XMLNS_PER_ELEMENT - 1, `d${String(depth)}p`)}>`,
		).join('');
		const bareOpen = '<g>'.repeat(nesting);
		const siblings = '<g/>'.repeat(20_000);
		const close = '</g>'.repeat(nesting);
		const heavy = `<svg ${SVG_ROOT_NS}>${heavyOpen}${siblings}${close}</svg>`;
		const bare = `<svg ${SVG_ROOT_NS}>${bareOpen}${siblings}${close}</svg>`;
		expect(svgEnvelopeRefusal(heavy)).toBeNull();
		expect(svgEnvelopeRefusal(bare)).toBeNull();
		// The fixed cost of reading the heavy ancestors' own ≈3900 attributes, measured
		// alone, is subtracted: what is compared is what the SIBLINGS cost.
		const heavyAncestors = `<svg ${SVG_ROOT_NS}>${heavyOpen}${close}</svg>`;
		const bareAncestors = `<svg ${SVG_ROOT_NS}>${bareOpen}${close}</svg>`;
		// MIN of runs, not a median: load on a shared CI host only ADDS time, so the
		// fastest run is the honest cost. Up to three attempts — the stack measures
		// ≈1×, the retired copy ≈30×+, so noise can redo a measurement but never turn
		// a copy into a pass.
		const fastest = (text: string): number => {
			let best = Number.POSITIVE_INFINITY;
			for (let run = 0; run < 7; run += 1) {
				const start = performance.now();
				svgEnvelopeRefusal(text);
				best = Math.min(best, performance.now() - start);
			}
			return best;
		};
		fastest(heavy); // warm
		let ratio = Number.POSITIVE_INFINITY;
		let detail = '';
		for (let attempt = 0; attempt < 3 && ratio >= 4; attempt += 1) {
			const heavySiblings = Math.max(0, fastest(heavy) - fastest(heavyAncestors));
			const bareSiblings = Math.max(0.5, fastest(bare) - fastest(bareAncestors));
			ratio = heavySiblings / bareSiblings;
			detail = `20 000 siblings cost ${heavySiblings.toFixed(1)} ms under a full scope vs ${bareSiblings.toFixed(1)} ms bare`;
		}
		// The stack: ≈1×. The retired copy: tens to thousands ×. 4× is far from both.
		expect(ratio, detail).toBeLessThan(4);
	});

	test('mismatched close tags at the depth cap (htmlparser2 walks its open stack per close)', () => {
		const opened = `<svg ${SVG_ROOT_NS}>${'<g>'.repeat(MAX_ENVELOPE_DEPTH - 1)}`;
		const make = (n: number) => `${opened}${'</x>'.repeat(n)}</svg>`;
		// the answer is judged at fixed sizes: how often the timed runs repeat is the machine's speed
		for (const n of [1, 256, 1024]) expect(svgEnvelopeRefusal(make(n))).toBeNull();
		assertLinear('</x> × n at the depth cap', make, svgEnvelopeRefusal, 256, EIGHT_MIB);
	});

	test('deep nesting is refused at the depth cap, whatever follows (the parse stops)', () => {
		const make = (n: number) => `<svg ${SVG_ROOT_NS}>${'<g>'.repeat(n)}${'</g>'.repeat(n)}</svg>`;
		expect(svgEnvelopeRefusal(make(MAX_ENVELOPE_DEPTH - 1))).toBeNull();
		expect(svgEnvelopeRefusal(make(MAX_ENVELOPE_DEPTH))).toContain('nested deeper');
		assertLinear('<g> × n nested', make, svgEnvelopeRefusal, 256, EIGHT_MIB);
	});

	test('more declarations on one element than the cap is refused; at the cap it is not', () => {
		const at = `<svg ${SVG_ROOT_NS}${declarations(MAX_ENVELOPE_XMLNS_PER_ELEMENT - 1)}><g/></svg>`;
		const past = `<svg ${SVG_ROOT_NS}${declarations(MAX_ENVELOPE_XMLNS_PER_ELEMENT)}><g/></svg>`;
		expect(svgEnvelopeRefusal(at)).toBeNull();
		expect(svgEnvelopeRefusal(past)).toContain('namespaces');
	});

	test('scope is still lexical: a prefix bound inside a sibling does not leak to the next one', () => {
		const svgNs = 'http://www.w3.org/2000/svg';
		// <x:script> resolves to SVG only inside the <g> that binds x.
		expect(
			svgEnvelopeRefusal(`<svg ${SVG_ROOT_NS}><g xmlns:x="${svgNs}"><x:script/></g></svg>`),
		).toContain('<script>');
		expect(
			svgEnvelopeRefusal(`<svg ${SVG_ROOT_NS}><g xmlns:x="${svgNs}"/><x:script/></svg>`),
		).toBeNull();
		// An inner rebinding shadows the outer one, and the outer one is back after it closes.
		expect(
			svgEnvelopeRefusal(
				`<svg ${SVG_ROOT_NS} xmlns:x="${svgNs}"><g xmlns:x="urn:inert"><x:script/></g></svg>`,
			),
		).toBeNull();
		expect(
			svgEnvelopeRefusal(
				`<svg ${SVG_ROOT_NS} xmlns:x="${svgNs}"><g xmlns:x="urn:inert"/><x:script/></svg>`,
			),
		).toContain('<script>');
	});
});

// ─── RCX-010 ──────────────────────────────────────────────────────────────────

/** The retired envelope href lookup, verbatim. */
function retiredRasterHref(content: string, extension: string): string | null {
	const match = content.match(new RegExp(`xlink:href="(\\S+\\.${extension})"`));
	return match?.[1] ?? null;
}

describe('RCX-010 repair: the envelope raster href lookup is linear', () => {
	// The repair door itself (regenerate → fixEnvelopeRasterPath), on a marked scratch root:
	// a hostile client-written envelope is read in linear time and left untouched; a real
	// drifted href is still rewritten to the current default-quality raster URL.
	const envelopeRoot = scratchMediaRoot('rcx010_envelope');
	afterAll(() => rmSync(envelopeRoot, { recursive: true, force: true }));
	const envelopeSpec = mediaTypeOf('component_image') as MediaTypeSpec;
	const envelopeIdentity: MediaIdentity = {
		componentTipo: 'test99',
		sectionTipo: 'test3',
		sectionId: 1,
		lang: null,
	};
	const envelopeOpts: MediaPathOptions = {
		initialMediaPath: '',
		maxItemsFolder: null,
		mediaRoot: envelopeRoot,
	};
	const overlayPath = svgOverlayLocation(envelopeSpec, envelopeIdentity, envelopeOpts).absolutePath;
	const writeOverlay = (content: string): string => {
		mkdirSync(dirname(overlayPath), { recursive: true });
		writeFileSync(overlayPath, content);
		return overlayPath;
	};
	const repairEnvelope = (path: string) =>
		fixEnvelopeRasterPath(path, envelopeSpec, envelopeIdentity, envelopeOpts);

	test('the repair door (fixEnvelopeRasterPath) on a hostile envelope: linear, file untouched', () => {
		const hostile = `<svg>${'xlink:href="'.repeat(1000)}`;
		repairEnvelope(writeOverlay(hostile));
		expect(readFileSync(overlayPath, 'utf8')).toBe(hostile);
		assertLinear(
			'fixEnvelopeRasterPath xlink:href=" × n',
			(n) => writeOverlay(`<svg>${'xlink:href="'.repeat(n)}`),
			repairEnvelope,
			256,
			1 << 20,
		);
	});

	test('the repair door still rewrites a drifted raster href (and nothing else)', () => {
		const expected = defaultRasterUrl(envelopeSpec, envelopeIdentity, envelopeOpts);
		const drifted = `<svg><image xlink:href="/old/media/x.${envelopeSpec.defaultExtension}" width="1"/></svg>`;
		repairEnvelope(writeOverlay(drifted));
		expect(readFileSync(overlayPath, 'utf8')).toBe(
			drifted.replace(`/old/media/x.${envelopeSpec.defaultExtension}`, expected),
		);
	});

	test("RCY-217: a replacement href carrying $& / $' / $$ is written LITERALLY, never pattern-expanded", () => {
		const drifted = `<svg><g id="raster"><image xlink:href="/old/media/x.${envelopeSpec.defaultExtension}"/></g><g id="drawing">curator</g></svg>`;
		for (const initialMediaPath of ['/a$&b', "/a$'b", '/a$$b', '/a$`b']) {
			const opts: MediaPathOptions = { ...envelopeOpts, initialMediaPath };
			const expected = defaultRasterUrl(envelopeSpec, envelopeIdentity, opts);
			expect(expected).toContain('$');
			fixEnvelopeRasterPath(writeOverlay(drifted), envelopeSpec, envelopeIdentity, opts);
			const at = drifted.indexOf('/old/media/');
			const oldHref = `/old/media/x.${envelopeSpec.defaultExtension}`;
			expect(readFileSync(overlayPath, 'utf8')).toBe(
				drifted.slice(0, at) + expected + drifted.slice(at + oldHref.length),
			);
		}
	});

	test('RCZ-283: repointEnvelopeHref (create / duplicate) writes a $-carrying URL LITERALLY', () => {
		const envelope = '<svg><image xlink:href="/old.jpg" width="1"/><g>curator</g></svg>';
		for (const url of ['/a$&b.jpg', "/a$'b.jpg", '/a$$b.jpg', '/a$`b.jpg', '/a$1b.jpg']) {
			expect(repointEnvelopeHref(envelope, url)).toBe(envelope.split('/old.jpg').join(url));
		}
	});

	test('repeated xlink:href=" (the 8 MiB envelope payload)', () => {
		assertLinear(
			'xlink:href=" × n',
			(n) => `<svg>${'xlink:href="'.repeat(n)}`,
			(text) => envelopeRasterHref(text, 'jpg'),
			64,
			EIGHT_MIB / 12,
		);
	});

	test('repeated xlink:href=" with .jpg tails but no closing quote', () => {
		assertLinear(
			'xlink:href="a.jpg × n',
			(n) => `<svg>${'xlink:href="a.jpg'.repeat(n)}`,
			(text) => envelopeRasterHref(text, 'jpg'),
			64,
			EIGHT_MIB / 17,
		);
	});

	test('answers exactly as the retired regex (seeded differential)', () => {
		const alphabet = [
			'xlink:href="',
			'xlink:href="',
			'"',
			'.jpg"',
			'.jpg',
			'.png"',
			'a',
			'/',
			' ',
			'\n',
			'.',
			'jpg',
			'<image ',
			'>',
		];
		const random = prng(0x5eed010);
		for (let run = 0; run < DIFFERENTIAL_RUNS; run += 1) {
			const text = hostile(random, alphabet, 1 + Math.floor(random() * 12));
			const expected = retiredRasterHref(text, 'jpg');
			if (envelopeRasterHref(text, 'jpg') !== expected) {
				throw new Error(`raster-href differential diverges on ${JSON.stringify(text)}`);
			}
		}
	});

	test('a real envelope answers its raster path', () => {
		const envelope =
			'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image width="10" xlink:href="/dedalo/media/image/1.5MB/0/rsc29_rsc170_1.jpg" /></svg>';
		expect(envelopeRasterHref(envelope, 'jpg')).toBe(
			'/dedalo/media/image/1.5MB/0/rsc29_rsc170_1.jpg',
		);
		expect(envelopeRasterHref(envelope, 'png')).toBeNull();
	});
});

// ─── RCX-102 ──────────────────────────────────────────────────────────────────

/** The retired rewriteImgSrcs, verbatim. */
function retiredRewrite(html: string, map: (src: string) => string | null): string {
	return html.replace(/(<img\b[^>]*?\ssrc=")([^"]*)(")/gi, (whole, open, src, close) => {
		const next = map(src);
		return next === null ? whole : `${open}${next}${close}`;
	});
}

/** The retired imgSrcs, verbatim. */
function retiredImgSrcs(html: string): string[] {
	return [...html.matchAll(/<img\b[^>]*?\ssrc="([^"]*)"/gi)].map((match) => match[1] as string);
}

/** The retired query/fragment strip, verbatim. */
function retiredDropQuery(path: string): string {
	return path.replace(/[?#].*$/, '');
}

/** Every src rewriteImgSrcs offers its map, in order (imgSrcs' answer). */
function offeredSrcs(html: string): string[] {
	const seen: string[] = [];
	rewriteImgSrcs(html, (src) => {
		seen.push(src);
		return null;
	});
	return seen;
}

/** A deterministic map: rewrites some srcs (including to `$&`), keeps the rest. */
function sampleMap(src: string): string | null {
	if (src.length % 3 === 0) return null;
	return src.length % 3 === 1 ? `N${src}` : '$&';
}

describe('RCX-102 rich_text_image_reconcile: the <img src> scans are linear', () => {
	const families: readonly { label: string; make: (n: number) => string }[] = [
		{ label: "'<img ' × n (no >)", make: (n) => '<img '.repeat(n) },
		{ label: "'<img src=\"' × n (no closing quote)", make: (n) => `<img${' src="'.repeat(n)}` },
		{ label: "'<IMG ' × n then one src", make: (n) => `${'<IMG '.repeat(n)} src="x"` },
		{ label: "'<img>' × n then src", make: (n) => `${'<img>'.repeat(n)} src="x"` },
		{ label: '\'<img src="a" \' × n (every match)', make: (n) => '<img src="a" '.repeat(n) },
	];
	for (const family of families) {
		test(`imgSrcs (the boot web_image_exposure scan) on ${family.label}`, () => {
			assertLinear(family.label, family.make, imgSrcs, 64, 1 << 22);
		});

		test(`rewriteImgSrcs on ${family.label}`, () => {
			assertLinear(
				family.label,
				family.make,
				(html) => rewriteImgSrcs(html, sampleMap),
				64,
				1 << 22,
			);
		});
	}

	test('mentionsUrlOf (the same boot scan, any url) on markers, spaces and escapes', () => {
		const name = 'x_test3_45.jpg';
		const scan = (html: string) => webImageScan.mentionsUrlOf(html, 'image/web', name);
		for (const unit of ['/image/web/', `/image/web/${name.slice(0, -1)}`, '/image/web/%20 &amp;']) {
			assertLinear(unit, (n) => unit.repeat(Math.ceil(n / unit.length)), scan, 64, 1 << 22);
		}
		expect(scan(`${'/image/web/'.repeat(9)}${name}`)).toBe(true);
	});

	test('dropQueryAndFragment on a ? run before a line break', () => {
		assertLinear('? × n + \\n', (n) => `${'?'.repeat(n)}\nx`, dropQueryAndFragment, 256, 1 << 22);
		assertLinear('#\\n × n', (n) => '#\n'.repeat(n), dropQueryAndFragment, 256, 1 << 22);
	});

	test('parseLegacyWebImageSrc (the call site) strips a ? run linearly, same answer as the retired strip', () => {
		const base = '/dedalo/media';
		expect(parseLegacyWebImageSrc(`${base}/image/a.jpg?v=1#f`, 'image', base)).toBe('a.jpg');
		// The retired strip answered 'a.jpg?x\ny' here; since RCY-066 a name carrying a
		// control character is no plain file name, so the parse answers null — the
		// linear property below is what this leg measures.
		expect(retiredDropQuery('a.jpg?x\ny')).toBe('a.jpg?x\ny');
		expect(parseLegacyWebImageSrc(`${base}/image/a.jpg?x\ny`, 'image', base)).toBeNull();
		assertLinear(
			'parseLegacyWebImageSrc ? × n + \\n',
			(n) => `${base}/image/${'?'.repeat(n)}\nx`,
			(src) => parseLegacyWebImageSrc(src, 'image', base),
			256,
			1 << 22,
		);
	});

	test('rewriteImgSrcs / its srcs answer exactly as the retired regexes (seeded differential)', () => {
		const alphabet = [
			'<img',
			'<IMG',
			'<img',
			'<image',
			' ',
			'\n',
			' src="',
			' SRC="',
			'src="',
			'"',
			'>',
			'a',
			'/x.jpg',
			'<',
			'$&',
			' ',
		];
		const random = prng(0x5eed102);
		for (let run = 0; run < DIFFERENTIAL_RUNS; run += 1) {
			const html = hostile(random, alphabet, 1 + Math.floor(random() * 14));
			if (rewriteImgSrcs(html, sampleMap) !== retiredRewrite(html, sampleMap)) {
				throw new Error(`rewriteImgSrcs differential diverges on ${JSON.stringify(html)}`);
			}
			expect(offeredSrcs(html)).toEqual(retiredImgSrcs(html));
			expect(imgSrcs(html)).toEqual(retiredImgSrcs(html));
		}
	});

	test('dropQueryAndFragment answers exactly as the retired regex (seeded differential)', () => {
		const alphabet = ['?', '#', 'a', '/', '\n', '\r', ' ', ' ', 'x.jpg', '?v=1', '\u0085'];
		const random = prng(0x5eed1020);
		for (let run = 0; run < DIFFERENTIAL_RUNS; run += 1) {
			const path = hostile(random, alphabet, Math.floor(random() * 12));
			expect(dropQueryAndFragment(path)).toBe(retiredDropQuery(path));
		}
	});
});

// ─── RCX-009 ──────────────────────────────────────────────────────────────────

const scratch = mkdtempSync(join(tmpdir(), 'dedalo_media_linear_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** `RIFF<4>WAVE` then `count` empty `RIFF<0>` chunks — the finding's degenerate WAV. */
function degenerateWav(count: number): Uint8Array {
	const bytes = new Uint8Array(12 + 8 * count);
	bytes.set([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x41, 0x56, 0x45], 0);
	for (let index = 0; index < count; index += 1)
		bytes.set([0x52, 0x49, 0x46, 0x46], 12 + 8 * index);
	return bytes;
}

/** An `ftyp isom` box then `count` empty 8-byte `free` boxes — the degenerate MP4. */
function degenerateMp4(count: number): Uint8Array {
	const bytes = new Uint8Array(16 + 8 * count);
	bytes.set([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0], 0);
	for (let index = 0; index < count; index += 1) {
		bytes.set([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65], 16 + 8 * index);
	}
	return bytes;
}

/** Write a scratch file (pure tmp — no media root is involved) and return its path. */
function scratchFile(name: string, bytes: Uint8Array): string {
	const path = join(scratch, name);
	writeFileSync(path, bytes);
	return path;
}

/** The verifier's verdict on a file: 'ok' or the error code it threw. */
function verdict(path: string, extension: string): string {
	try {
		verifyFileContent(path, extension);
		return 'ok';
	} catch (error) {
		return String((error as { code?: string }).code ?? (error as Error).message);
	}
}

const CONTAINERS = [
	{ label: 'RIFF/WAV', extension: 'wav', build: degenerateWav },
	{ label: 'ISO-BMFF/MP4', extension: 'mp4', build: degenerateMp4 },
] as const;

describe('RCX-009 verify_content: a degenerate chunk chain is a bounded walk', () => {
	for (const container of CONTAINERS) {
		test(`${container.label}: past MAX_TOP_LEVEL_CHUNKS the file is refused (media.upload_rejected)`, () => {
			const path = scratchFile(
				`over_${container.extension}`,
				// + the leading chunk = MAX + 1: the FIRST refused count.
				container.build(MAX_TOP_LEVEL_CHUNKS),
			);
			expect(verdict(path, container.extension)).toBe('media.upload_rejected');
		});

		test(`${container.label}: a chain at the cap is still accepted (decisions for real files unchanged)`, () => {
			// The leading ftyp / first RIFF chunk is one of the counted chunks.
			const path = scratchFile(
				`at_${container.extension}`,
				container.build(MAX_TOP_LEVEL_CHUNKS - 1),
			);
			expect(verdict(path, container.extension)).toBe('ok');
		});

		test(`${container.label}: headers come out of windows, not one readSync each (a chain AT the cap)`, () => {
			// Bounded by the cap alone, a 1 M-chunk walk still paid one readSync per
			// 8-byte header. The yardstick is measured HERE, on this machine under this
			// load: the per-header walk itself (one 8-byte readSync per header of the
			// same file). The windowed verifier must cost a fraction of it — a ratio,
			// never an absolute wall-clock ceiling (min of 3 on both sides).
			const path = scratchFile(
				`window_${container.extension}`,
				container.build(MAX_TOP_LEVEL_CHUNKS - 1),
			);
			const fastestOf = (run: () => void): number => {
				let fastest = Number.POSITIVE_INFINITY;
				for (let attempt = 0; attempt < 3; attempt += 1) {
					const started = performance.now();
					run();
					fastest = Math.min(fastest, performance.now() - started);
				}
				return fastest;
			};
			const perHeaderMs = fastestOf(() => {
				const fd = openSync(path, 'r');
				const header = new Uint8Array(8);
				try {
					for (let at = 0; at < MAX_TOP_LEVEL_CHUNKS; at += 1) readSync(fd, header, 0, 8, at * 8);
				} finally {
					closeSync(fd);
				}
			});
			const windowedMs = fastestOf(() => expect(verdict(path, container.extension)).toBe('ok'));
			expect(windowedMs).toBeLessThan(perHeaderMs / 4);
		}, 60_000);

		test(`${container.label}: the cost stops growing past the cap (16 MiB vs 64 MiB)`, () => {
			// The retired walk is LINEAR in the file (one readSync per 8 bytes) — so this
			// leg does not ask for linear, it asks for BOUNDED: 4× the file must cost
			// well under 4× the time once the cap has been reached.
			const paths = new Map<number, string>();
			const measure = measureScaling(
				(mebibytes) => {
					const path = scratchFile(
						`big_${mebibytes}_${container.extension}`,
						container.build((mebibytes << 20) / 8),
					);
					paths.set(mebibytes, path);
					return path;
				},
				(path) => verdict(path, container.extension),
				16,
				64,
			);
			expect(measure.ratio).toBeLessThan(2.5);
		}, 180_000);
	}
});

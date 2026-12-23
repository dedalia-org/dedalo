/**
 * A HARVESTED PAGE IS BOUNDED BY ITS WEIGHT, AND THE ACQUISITION PARSERS WALK IT LINEARLY —
 * RCY-015 / RCY-016 (RC delta re-audit 2026-12-13; prior RCX-007, RCX-142).
 *
 * THE CLASS: the acquisition parsers (tools/tool_bibliography_acquisition ojs_oai,
 * tools/tool_numisdata_acquisition aureo / biddr / jesusvico / numisbids) walked a page whose
 * elements NEST: "for every match, search its subtree / read its text" costs each subtree once
 * per enclosing match. 270 KB of nested `<record>` held the one Bun event loop for minutes
 * (bibliography preview_html, no byte cap at all); 128 KB of nested `<i>` under a biddr
 * `.lot-bidding` ~190 s (numisdata preview_html). The fix is at the ONE door every parser loads
 * through (src/core/harvest/html_selection.ts) plus each parser's own walk:
 *
 *  L  LOAD BOUNDS — nodes and depth, counted WHILE the tree is built (parse5 tree adapter, the
 *     XML DOM handler) and re-checked exactly on the finished tree: at the bound admitted, one
 *     past refused (`request.invalid_options`, a public sentence, the key in the log message);
 *     a page far past a bound is refused at a cost that does NOT grow with the page (the parse
 *     stops at the first node past the bound — nested <template>s included);
 *  W  THE WORK BUDGET — find charges the subtree it searches, text the characters it reads,
 *     BEFORE the work: a selection pattern that re-reads nested subtrees is refused, `text()`
 *     of nested elements is refused before the string exists, while ONE find over a nested
 *     selection searches each node once and is served;
 *  P  THE PARSERS ARE LINEAR — every parser entry, fed the finding's shape (cards / records /
 *     labels nested inside each other) at N and 4N, scales linearly (test/helpers/
 *     linear_timing.ts) AND is served (never refused): a nested card is not a second lot,
 *     the biddr labels are found in one pass;
 *  B  BIBLIOGRAPHY preview_html — the pasted page is byte-capped like numisdata's
 *     (MAX_PREVIEW_HTML_BYTES, refused before parsing); preview_html and preview_url show at
 *     most MAX_PUBLICATIONS publications, the rest counted in publications_truncated_by.
 *
 * Pure parsers and handlers — no database (the records carry no dc:source, so no series name
 * is looked up), no media, no network (preview_url's acquisition is stubbed on the adapter).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
	type HtmlBounds,
	type HtmlQuery,
	harvestHtmlBounds,
	loadHtml,
	loadXml,
} from '../../src/core/harvest/html_selection.ts';
import {
	tool as bibliographyTool,
	MAX_PREVIEW_HTML_BYTES,
	MAX_PUBLICATIONS,
} from '../../tools/tool_bibliography_acquisition/server/index.ts';
import { ojsOaiAdapter } from '../../tools/tool_bibliography_acquisition/server/lib/sources/ojs_oai/adapter.ts';
import { parseOaiPublications } from '../../tools/tool_bibliography_acquisition/server/lib/sources/ojs_oai/parser.ts';
import { parseAureoLots } from '../../tools/tool_numisdata_acquisition/server/lib/sources/aureo/parser.ts';
import { parseAuction } from '../../tools/tool_numisdata_acquisition/server/lib/sources/biddr/auction-parser.ts';
import {
	parseLotDetail,
	parseLotListing,
} from '../../tools/tool_numisdata_acquisition/server/lib/sources/biddr/lot-parser.ts';
import {
	parseJesusvicoAuction,
	parseJesusvicoLots,
} from '../../tools/tool_numisdata_acquisition/server/lib/sources/jesusvico/parser.ts';
import { parseNumisbidsLots } from '../../tools/tool_numisdata_acquisition/server/lib/sources/numisbids/parser.ts';
import { assertLinear } from '../helpers/linear_timing.ts';

/** The refusal a bound throws, as the wire will read it. */
interface Refusal {
	readonly code?: string;
	readonly message?: string;
	readonly publicMessage?: string;
}

function refusalOf(run: () => unknown): Refusal | null {
	try {
		run();
	} catch (error) {
		return error as Refusal;
	}
	return null;
}

/** The fastest of three runs, in ms. */
function fastestMs(run: () => unknown): number {
	let best = Number.POSITIVE_INFINITY;
	for (let index = 0; index < 3; index += 1) {
		const started = performance.now();
		refusalOf(run);
		best = Math.min(best, performance.now() - started);
	}
	return best;
}

/**
 * A page far past a bound is refused at a cost that does not grow with it: the 4N page costs
 * at most about what the N page costs (a parse that builds the whole tree and refuses after —
 * the mutant — costs 4×, one that never stops costs more). Both pages are built first.
 */
function assertRefusedFlat(
	label: string,
	make: (n: number) => string,
	load: (page: string) => unknown,
	n: number,
): void {
	const small = make(n);
	const large = make(n * 4);
	expect(refusalOf(() => load(large))?.code).toBe('request.invalid_options');
	const smallMs = fastestMs(() => load(small));
	const largeMs = fastestMs(() => load(large));
	if (!(largeMs < smallMs * 2 + 20)) {
		throw new Error(
			`${label}: refusal grew with the page — N ${smallMs.toFixed(1)} ms, 4N ${largeMs.toFixed(1)} ms`,
		);
	}
}

/** No refusal: the page is served (the parse returns). */
function served<T>(run: () => T): T {
	try {
		return run();
	} catch (error) {
		throw new Error(`refused a page the parser must serve: ${(error as Error).message}`);
	}
}

describe('L — the page is bounded at load', () => {
	test('L1 the defaults are the documented keys (nodes 200 000, depth 128, work ×32)', () => {
		expect(harvestHtmlBounds()).toEqual({ maxNodes: 200_000, maxDepth: 128, workFactor: 32 });
	});

	test('L2 depth: at the bound served, one past refused — HTML and XML — with a public sentence', () => {
		const bounds: HtmlBounds = { maxDepth: 10 };
		// html(1) > body(2) > 8 divs (3..10)
		expect(served(() => loadHtml(`${'<div>'.repeat(8)}x`, bounds))('div').length).toBe(8);
		const html = refusalOf(() => loadHtml(`${'<div>'.repeat(9)}x`, bounds));
		expect(html?.code).toBe('request.invalid_options');
		expect(html?.publicMessage).toContain('10 levels deep');
		expect(html?.message).toContain('DEDALO_HARVEST_HTML_MAX_DEPTH');
		expect(served(() => loadXml(`${'<a>'.repeat(10)}x`, bounds))('a').length).toBe(10);
		expect(refusalOf(() => loadXml(`${'<a>'.repeat(11)}x`, bounds))?.code).toBe(
			'request.invalid_options',
		);
		// a template's content is one level under its template
		expect(refusalOf(() => loadHtml('<template>'.repeat(8), bounds))?.code).toBe(
			'request.invalid_options',
		);
	});

	test('L3 nodes: at the bound served, one past refused — HTML and XML', () => {
		const bounds: HtmlBounds = { maxNodes: 100 };
		// html, head, body + 97 <i>
		expect(served(() => loadHtml('<i></i>'.repeat(97), bounds))('i').length).toBe(97);
		const html = refusalOf(() => loadHtml('<i></i>'.repeat(98), bounds));
		expect(html?.code).toBe('request.invalid_options');
		expect(html?.publicMessage).toContain('more than 100 elements');
		expect(html?.message).toContain('DEDALO_HARVEST_HTML_MAX_NODES');
		expect(served(() => loadXml('<i/>'.repeat(100), bounds))('i').length).toBe(100);
		expect(refusalOf(() => loadXml('<i/>'.repeat(101), bounds))?.code).toBe(
			'request.invalid_options',
		);
	});

	test('L4 a page far past a bound is refused DURING the parse — its cost does not grow with the page', () => {
		const unboundedNodes: HtmlBounds = { maxNodes: Number.MAX_SAFE_INTEGER };
		assertRefusedFlat(
			'html depth',
			(n) => '<div>'.repeat(n),
			(page) => loadHtml(page, unboundedNodes),
			200_000,
		);
		assertRefusedFlat(
			'template depth',
			(n) => '<template>'.repeat(n),
			(page) => loadHtml(page, unboundedNodes),
			200_000,
		);
		assertRefusedFlat(
			'xml depth',
			(n) => '<a>'.repeat(n),
			(page) => loadXml(page, unboundedNodes),
			200_000,
		);
		const fewNodes: HtmlBounds = { maxNodes: 20_000 };
		assertRefusedFlat(
			'html nodes',
			(n) => '<i></i>'.repeat(n),
			(page) => loadHtml(page, fewNodes),
			400_000,
		);
		assertRefusedFlat(
			'xml nodes',
			(n) => '<i/>'.repeat(n),
			(page) => loadXml(page, fewNodes),
			400_000,
		);
	});
});

/** `blocks` side-by-side chains of `depth` nested <div>, a <span>text</span> innermost. */
function nestedBlocks(blocks: number, depth: number, text = 'x'): string {
	return `${'<div>'.repeat(depth)}<span>${text}</span>${'</div>'.repeat(depth)}`.repeat(blocks);
}

describe('W — the work budget is charged before the work', () => {
	test('W1 re-searching every nested element is refused (work); one search of the page is served', () => {
		const $: HtmlQuery = loadHtml(nestedBlocks(50, 100));
		expect($('span').length).toBe(50);
		const refused = refusalOf(() =>
			$('div').each((_, element) => {
				$(element).find('span');
			}),
		);
		expect(refused?.code).toBe('request.invalid_options');
		expect(refused?.message).toContain('DEDALO_HARVEST_HTML_WORK_FACTOR');
		expect(refused?.publicMessage).toContain('too complex');
	});

	test('W2 text() of nested elements is refused before the string is built', () => {
		// 100 nested divs over 1 MB of text: the concatenation would be ~100 MB.
		const $ = loadHtml(nestedBlocks(1, 100, 'y'.repeat(1_000_000)));
		expect(served(() => $('span').text()).length).toBe(1_000_000);
		expect(refusalOf(() => $('div').text())?.code).toBe('request.invalid_options');
	});

	test('W3 ONE find over a nested selection searches each node once: served, unique, document order', () => {
		const $ = loadHtml(nestedBlocks(500, 100));
		const spans = served(() => $('div').find('span'));
		expect(spans.length).toBe(500);
		expect(spans.toArray()).toEqual($('span').toArray());
	});
});

// ---------------------------------------------------------------------------
// P — every parser entry on the finding's nested shape: linear and served.
// ---------------------------------------------------------------------------

/**
 * Nesting of each adversarial block: deep, yet inside the depth bound with the page around it.
 * The nested filler holds no element a per-card selector looks for: what these legs pin is
 * that a nested CARD is not a second lot (and is not re-searched). A nested chain full of
 * selector candidates is a different hostile shape — each candidate's ancestor walk is
 * charged and the page refused (leg M).
 */
const NEST = 60;
/** Most blocks timed: ×~205 nodes a block stays inside DEDALO_HARVEST_HTML_MAX_NODES (a page past it is refused). */
const MAX_BLOCKS = 960;

function oaiNestedRecords(blocks: number): string {
	const block = (index: number) =>
		`<record><header><identifier>oai:j:article/${index}</identifier></header><metadata><oai_dc:dc><dc:title>T${index}</dc:title>${'<record><x>n</x>'.repeat(NEST)}${'</record>'.repeat(NEST)}</oai_dc:dc></metadata></record>`;
	return `<OAI-PMH><ListRecords>${Array.from({ length: blocks }, (_, index) => block(index)).join('')}</ListRecords></OAI-PMH>`;
}

function aureoNestedCards(blocks: number): string {
	const block = `<div class="card lot-item"><div class="row my-0 small"><div class="col-4">Lot 7</div></div><div class="item-text">AR 3,1 g.</div>${'<div class="card lot-item"><div>n'.repeat(NEST)}${'</div></div>'.repeat(NEST)}</div>`;
	return `<html><body>${block.repeat(blocks)}</body></html>`;
}

function jesusvicoNestedCards(blocks: number): string {
	const block = `<div class="lot-card"><div class="card-lot-title">Lote 5</div><div class="card-title">Carlos III</div>${'<div class="lot-card"><div>n'.repeat(NEST)}${'</div></div>'.repeat(NEST)}</div>`;
	return `<html><body>${block.repeat(blocks)}</body></html>`;
}

function numisbidsNestedCards(blocks: number): string {
	const block = `<div class="browse"><button class="watchlot" data-lotid="9"></button><div class="browsetext"><div class="summary"><a>Denarius</a></div></div>${'<div class="browse"><div>n'.repeat(NEST)}${'</div></div>'.repeat(NEST)}</div>`;
	return `<html><body>${block.repeat(blocks)}</body></html>`;
}

function biddrNestedLots(blocks: number): string {
	const block = (index: number) =>
		`<div class="catalog-grid"><div id="lot${index}"><div class="catalog-lot"><div class="lot-description"><a href="/l">Lot ${index}. Denarius</a></div></div>${'<div class="catalog-grid"><div id="lotx">'.repeat(NEST / 2)}${'</div></div>'.repeat(NEST / 2)}</div></div>`;
	return `<html><body>${Array.from({ length: blocks }, (_, index) => block(index)).join('')}</body></html>`;
}

/**
 * The RCY-016 repro shape — `<i>` nested under `.lot-bidding` — beside one real estimate row.
 * 100 levels (html > body > .lot-bidding > 100 <i>, inside the depth bound): the retired
 * `find('*').filter(text)` reads ~50× the block's text, past the ×32 budget.
 */
const BIDDR_NEST = 100;
function biddrNestedBidding(blocks: number): string {
	const nested = `<div class="lot-bidding">${'<i>x'.repeat(BIDDR_NEST)}${'</i>'.repeat(BIDDR_NEST)}</div>`;
	const real = `<div class="lot-bidding"><div class="row"><span>Estimate</span><b>1,000 - 1,500 CHF</b></div><div class="hstack"><span>Price realized</span><b><span class="highlight-u">2,000 CHF</span></b></div></div>`;
	return `<html><body>${nested.repeat(blocks)}${real}</body></html>`;
}

const AUREO_URL = 'https://www.aureo.com/en/subasta/1';
const BIDDR_LOT_URL = 'https://www.biddr.com/auctions/x?a=1&l=2';

/**
 * The finding's repro shapes, nesting GROWING with N (the retired walks: ~6× per doubling).
 * Past the depth bound the page is refused — a refusal is an outcome here, timed like a
 * result: what the gate asserts is that neither costs more than linear.
 */
const REPRO_SHAPES: ReadonlyArray<
	readonly [string, (n: number) => string, (page: string) => unknown]
> = [
	[
		'ojs_oai <record> in <record>',
		(n) => `<OAI-PMH>${'<record>'.repeat(n)}${'</record>'.repeat(n)}</OAI-PMH>`,
		(xml) => parseOaiPublications(xml),
	],
	[
		'biddr <i> under .lot-bidding',
		(n) => `<div class="lot-bidding">${'<i>x'.repeat(n)}</div>`,
		(html) => parseLotDetail(html, BIDDR_LOT_URL),
	],
	[
		'aureo card in card',
		(n) => `${'<div class="card lot-item">'.repeat(n)}${'</div>'.repeat(n)}`,
		(html) => parseAureoLots(html, AUREO_URL),
	],
	[
		'jesusvico card in card',
		(n) => `${'<div class="lot-card">'.repeat(n)}${'</div>'.repeat(n)}`,
		(html) => parseJesusvicoLots(html, 'https://www.jesusvico.com/en/subasta/I410'),
	],
	[
		'numisbids card in card',
		(n) => `${'<div class="browse">'.repeat(n)}${'</div>'.repeat(n)}`,
		(html) => parseNumisbidsLots(html, 'https://www.numisbids.com/sale/1'),
	],
	[
		'biddr lot in lot',
		(n) => `${'<div class="catalog-grid"><div id="lot1">'.repeat(n)}`,
		(html) => parseLotListing(html, 'https://www.biddr.com/auctions/x?a=1'),
	],
];

describe('P0 — the findings’ repro shapes cost linear (served or refused, never minutes)', () => {
	for (const [label, make, parse] of REPRO_SHAPES) {
		test(label, () => {
			assertLinear(label, make, (page) => refusalOf(() => parse(page)), 1000, 1 << 16);
		});
	}
});

describe('P — every acquisition parser is linear on nested markup, and serves it', () => {
	test('P1 ojs_oai: a record nested in a record is not a second record', () => {
		expect(served(() => parseOaiPublications(oaiNestedRecords(3))).map((p) => p.title)).toEqual([
			'T0',
			'T1',
			'T2',
		]);
		assertLinear(
			'ojs_oai nested records',
			oaiNestedRecords,
			(xml) => served(() => parseOaiPublications(xml)),
			16,
			MAX_BLOCKS,
		);
	});

	test('P1b ojs_oai: a dc element nested in its own kind is read once, as one value', () => {
		const text = 'z'.repeat(20_000);
		const nested = `${'<dc:description>'.repeat(NEST)}${text}${'</dc:description>'.repeat(NEST)}`;
		const xml = `<OAI-PMH><record><header><identifier>oai:j:article/1</identifier></header><metadata><oai_dc:dc>${nested}</oai_dc:dc></metadata></record></OAI-PMH>`;
		const [publication] = served(() => parseOaiPublications(xml));
		expect(publication?.abstract).toBe(text);
		expect(publication?.abstractVariants.length).toBe(1);
	});

	test('P2 aureo: a card nested in a card is not a second lot', () => {
		expect(served(() => parseAureoLots(aureoNestedCards(3), AUREO_URL)).length).toBe(3);
		assertLinear(
			'aureo nested cards',
			aureoNestedCards,
			(html) => served(() => parseAureoLots(html, AUREO_URL)),
			16,
			MAX_BLOCKS,
		);
	});

	test('P3 jesusvico: a card nested in a card is not a second lot', () => {
		const url = 'https://www.jesusvico.com/en/subasta/I410';
		expect(served(() => parseJesusvicoLots(jesusvicoNestedCards(3), url)).length).toBe(3);
		assertLinear(
			'jesusvico nested cards',
			jesusvicoNestedCards,
			(html) => served(() => parseJesusvicoLots(html, url)),
			16,
			MAX_BLOCKS,
		);
	});

	test('P4 numisbids: a card nested in a card is not a second lot', () => {
		const url = 'https://www.numisbids.com/sale/1';
		expect(served(() => parseNumisbidsLots(numisbidsNestedCards(3), url)).length).toBe(3);
		assertLinear(
			'numisbids nested cards',
			numisbidsNestedCards,
			(html) => served(() => parseNumisbidsLots(html, url)),
			16,
			MAX_BLOCKS,
		);
	});

	test('P5 biddr listing: a lot container nested in another is not a second lot', () => {
		const url = 'https://www.biddr.com/auctions/x?a=1';
		expect(
			served(() => parseLotListing(biddrNestedLots(3), url)).map((lot) => lot.lotIdentifier),
		).toEqual(['0', '1', '2']);
		assertLinear(
			'biddr nested lots',
			biddrNestedLots,
			(html) => served(() => parseLotListing(html, url)),
			16,
			MAX_BLOCKS,
		);
	});

	test('P6 biddr lot detail: the bidding labels are found in one pass (the RCY-016 repro)', () => {
		const lot = served(() => parseLotDetail(biddrNestedBidding(900), BIDDR_LOT_URL));
		expect(lot).toMatchObject({
			estimateLow: 1000,
			estimateHigh: 1500,
			realizedPrice: 2000,
			currency: 'CHF',
		});
		assertLinear(
			'biddr nested bidding',
			biddrNestedBidding,
			(html) => served(() => parseLotDetail(html, BIDDR_LOT_URL)),
			16,
			MAX_BLOCKS,
		);
	});
});

// ---------------------------------------------------------------------------
// M — selector MATCHING is charged too (RCY-015/016 review).
// ---------------------------------------------------------------------------

/**
 * css-select 7 matches a plain descendant combinator with an UNCACHED ancestor walk:
 * `.browsetext-top .left .lot a` re-walks the ancestors from every ancestor that matched a
 * step, ~depth^(steps) per candidate. The review's probe — 115 nested `.left.lot` over 5000
 * `<a>`, 37.5 KB — cost 13.8 s with only the searched subtree charged. Each shape below is one
 * such selector of a real parser, nesting × candidates.
 */
const MATCHING_SHAPES: ReadonlyArray<
	readonly [string, (nest: number, candidates: number) => string, (page: string) => unknown]
> = [
	[
		"numisbids '.browsetext-top .left .lot a'",
		(nest, candidates) =>
			`<div class="browse">${'<div class="left lot">'.repeat(nest)}${'<a></a>'.repeat(candidates)}`,
		(html) => parseNumisbidsLots(html, 'https://www.numisbids.com/sale/1'),
	],
	[
		"biddr '.single-lot .carousel-item a[data-pswp-width]'",
		(nest, candidates) =>
			`<div class="single-lot">${'<div class="carousel-item">'.repeat(nest)}${'<a data-pswp-width="1"></a>'.repeat(candidates)}`,
		(html) => parseLotDetail(html, BIDDR_LOT_URL),
	],
	[
		"aureo '.row.my-0.small .col-4'",
		(nest, candidates) =>
			`<div class="card lot-item">${'<div class="row my-0 small">'.repeat(nest)}${'<div class="col-4"></div>'.repeat(candidates)}`,
		(html) => parseAureoLots(html, AUREO_URL),
	],
	[
		"jesusvico '.filters-auction-countdown .filter-title p'",
		(nest, candidates) =>
			`${'<div class="filter-title">'.repeat(nest)}${'<p></p>'.repeat(candidates)}`,
		(html) => parseJesusvicoAuction(html, 'https://www.jesusvico.com/en/subasta/I410'),
	],
	[
		"biddr auction '.catalog-categories .list-group-item a'",
		(nest, candidates) =>
			`${'<div class="list-group-item">'.repeat(nest)}${'<a></a>'.repeat(candidates)}`,
		(html) => parseAuction({ html, sourceUrl: 'https://www.biddr.com/auctions/x?a=1' }),
	],
];

describe('M — selector matching is charged: the nesting × candidates pages are refused, never run', () => {
	for (const [label, make, parse] of MATCHING_SHAPES) {
		test(`${label}: the review's probe size is refused`, () => {
			const started = performance.now();
			expect(refusalOf(() => parse(make(115, 5000)))?.code).toBe('request.invalid_options');
			expect(performance.now() - started).toBeLessThan(2000);
		});
		test(`${label}: nesting and candidates growing with N cost linear`, () => {
			// N=1000 → 25 levels × 1000 candidates; 4N → 100 levels × 4000 (inside the depth bound).
			assertLinear(
				label,
				(n) => make(Math.floor(n / 40), n),
				(page) => refusalOf(() => parse(page)),
				1000,
				4800,
			);
		});
	}
});

// ---------------------------------------------------------------------------
// B — bibliography preview_html / preview_url bounds.
// ---------------------------------------------------------------------------

const OAI_URL = 'https://j.org/index.php/j/oai';

function flatRecords(count: number, offset = 0): string {
	const records = Array.from(
		{ length: count },
		(_, index) =>
			`<record><header><identifier>oai:j:article/${offset + index}</identifier></header><metadata><oai_dc:dc><dc:title>T${offset + index}</dc:title></oai_dc:dc></metadata></record>`,
	).join('');
	return `<OAI-PMH><ListRecords>${records}</ListRecords></OAI-PMH>`;
}

type Handler = NonNullable<(typeof bibliographyTool.apiActions)[string]>['handler'];

function handlerOf(action: string): Handler {
	const handler = bibliographyTool.apiActions[action]?.handler;
	if (handler === undefined) throw new Error(`${action} is not registered`);
	return handler;
}

async function runAction(
	action: string,
	options: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const handler = handlerOf(action);
	const response = (await handler({ options } as unknown as Parameters<Handler>[0])) as {
		data: Record<string, unknown>;
	};
	return response.data;
}

async function refusalOfAction(action: string, options: Record<string, unknown>): Promise<Refusal> {
	try {
		await runAction(action, options);
	} catch (error) {
		return error as Refusal;
	}
	throw new Error(`${action} was not refused`);
}

describe('B — bibliography preview bounds', () => {
	const originalAcquire = ojsOaiAdapter.acquire;
	afterEach(() => {
		ojsOaiAdapter.acquire = originalAcquire;
	});

	test('B1 preview_html refuses html over MAX_PREVIEW_HTML_BYTES before parsing', async () => {
		const http = 'http://j.org/index.php/j/oai';
		// Oversize in UTF-8 while under the cap in UTF-16 units: the byte count decides.
		const oversize = '€'.repeat(Math.floor(MAX_PREVIEW_HTML_BYTES / 3) + 1);
		expect(oversize.length).toBeLessThan(MAX_PREVIEW_HTML_BYTES);
		const refused = await refusalOfAction('preview_html', { url: http, html: oversize });
		expect(refused.code).toBe('request.invalid_options');
		expect(refused.message).toContain(String(MAX_PREVIEW_HTML_BYTES));
		// At the bound the size check passes and the handler reaches its next refusal (https-only).
		const admitted = await refusalOfAction('preview_html', {
			url: http,
			html: 'x'.repeat(MAX_PREVIEW_HTML_BYTES),
		});
		expect(admitted.code).toBe('request.invalid_options');
		expect(admitted.message).toContain('https');
	});

	test('B2 preview_html shows at most MAX_PUBLICATIONS publications and counts the rest', async () => {
		const data = await runAction('preview_html', {
			url: OAI_URL,
			html: flatRecords(MAX_PUBLICATIONS + 50),
		});
		expect((data.publications as unknown[]).length).toBe(MAX_PUBLICATIONS);
		expect(data.publications_truncated_by).toBe(50);
		const small = await runAction('preview_html', { url: OAI_URL, html: flatRecords(3) });
		expect((small.publications as unknown[]).length).toBe(3);
		expect(small.publications_truncated_by).toBe(0);
	});

	test('B2b an HTML page and a bare /oai address are refused by name, never "nothing found" (RDA-767)', async () => {
		const page = await refusalOfAction('preview_html', {
			url: OAI_URL,
			html: '<!DOCTYPE html><html><body><a href="/article/view/1">One</a></body></html>',
		});
		expect(page.message).toContain('not an OAI-PMH response');
		const bare = await refusalOfAction('preview_url', { url: 'https://journal.zz.example/oai/' });
		expect(bare.message).toContain('lists no articles');
	});

	test('B3 preview_url shows at most MAX_PUBLICATIONS, adding what its pages held over to the listing truncation', async () => {
		const page = (html: string) => ({
			html,
			finalUrl: OAI_URL,
			httpStatus: 200,
			contentType: 'text/xml',
		});
		ojsOaiAdapter.acquire = async () => ({
			seriesIdentifier: OAI_URL,
			pages: [page(flatRecords(150)), page(flatRecords(150, 150))],
			truncatedBy: 3,
		});
		const data = await runAction('preview_url', { url: OAI_URL });
		expect((data.publications as unknown[]).length).toBe(MAX_PUBLICATIONS);
		expect(data.publications_truncated_by).toBe(3 + 100);
	});
});

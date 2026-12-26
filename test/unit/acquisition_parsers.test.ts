/**
 * THE ACQUISITION SOURCE PARSERS READ WHAT THE PAGE SAYS — every exported parser of
 * tools/tool_numisdata_acquisition (aureo, numisbids, jesusvico, biddr) and
 * tools/tool_bibliography_acquisition (ojs_oai), driven over a built page that walks each
 * selector path: lots and their numbers, prices and the sold/open signal, images (full-res
 * preferred, de-duplicated, ordered), auction header, status, categories, pagination, the
 * OAI-PMH record walk (deleted/blank records skipped, the English variant preferred).
 *
 * The expected values are the outputs the cheerio-era parsers produced on these very pages —
 * proven identical across 220k seeded differential comparisons when the parsers moved onto
 * src/core/harvest/html_selection.ts — so a regression in the query layer or a parser shows
 * here by OUTCOME. Dates are asserted by LOCAL calendar parts (the parsers build local-midnight
 * dates, so the ISO text depends on the machine's zone); status dates sit in 2020 / 2099 so
 * no leg flips with the clock.
 *
 * Pure: no database, no media, no network.
 */

import { describe, expect, test } from 'bun:test';
import {
	parseDcDate,
	parseDcSourceCitation,
} from '../../tools/tool_bibliography_acquisition/server/lib/extraction/parser-utils.ts';
import * as ojs from '../../tools/tool_bibliography_acquisition/server/lib/sources/ojs_oai/parser.ts';
import { findCatalogueCode } from '../../tools/tool_numisdata_acquisition/server/lib/extraction/parser-utils.ts';
import * as aureo from '../../tools/tool_numisdata_acquisition/server/lib/sources/aureo/parser.ts';
import * as biddrAuction from '../../tools/tool_numisdata_acquisition/server/lib/sources/biddr/auction-parser.ts';
import * as biddrLot from '../../tools/tool_numisdata_acquisition/server/lib/sources/biddr/lot-parser.ts';
import * as jesusvico from '../../tools/tool_numisdata_acquisition/server/lib/sources/jesusvico/parser.ts';
import * as numisbids from '../../tools/tool_numisdata_acquisition/server/lib/sources/numisbids/parser.ts';

describe('RDA-765/766: what a dc:source and a dc:date say, and nothing else', () => {
	// [source, volume, issue, pages, unread]
	const CITATIONS: [string, string | null, string | null, string | null, string | null][] = [
		['J; Vol. 43 Núm. 2 (2011); 177-192', '43', '2', '177-192', null],
		['J; Vol. 12 No. 3 (2020): Special; 1-20', '12', '3', '1-20', null],
		['J; Volume 12 (2010); 3-4', '12', null, '3-4', null],
		['J; Número 12 (2011); 1-2', null, '12', '1-2', null],
		['J; Vol. 43 (2011); 25–40', '43', null, '25–40', null],
		['J; Vol. 5, n.º 1 (2019); pp. 7 - 9', '5', '1', '7 - 9', null],
		['J; Tomo IV; Fasc. 2; 1-2', 'IV', '2', '1-2', null],
		['J; Vol. 43(2) (2011); e12', '43', '2', 'e12', null],
		['J; Vol. 12-13; No 4', '12-13', '4', null, null],
		// no label: the whole text, never a fragment of a word
		['J; 2011: Monográfico; 1-2', '2011: Monográfico', null, '1-2', null],
		['J; VII; 1-2', 'VII', null, '1-2', null],
		['J; 43', '43', null, null, null],
		['J; 177-192', null, null, '177-192', null],
		['J', null, null, null, null],
		['J; Vol. 3 (2001); passim', '3', null, null, 'passim'],
	];
	test.each(CITATIONS)('%s', (source, seriesNumber, issueNumber, pages, unread) => {
		expect(parseDcSourceCitation(source)).toEqual({
			seriesName: 'J',
			seriesNumber,
			issueNumber,
			pages,
			unread,
		});
	});

	test('a date keeps the parts the source gives; an impossible part ends it', () => {
		const dates = {
			'2011': { year: 2011 },
			'2011-05': { year: 2011, month: 5 },
			'2011-05-09': { year: 2011, month: 5, day: 9 },
			'2011-05-09T10:00:00Z': { year: 2011, month: 5, day: 9 },
			'2011-00-00': { year: 2011 },
			'2011-13-45': { year: 2011 },
			'2011-06-31': { year: 2011, month: 6 },
			'2011-2012': { year: 2011 },
			undated: null,
		};
		for (const [text, date] of Object.entries(dates)) expect(parseDcDate(text), text).toEqual(date);
	});
});

/** [year, month 1-12, day] of an ISO date, in the LOCAL zone the parser built it in. */
function localDay(iso: string | null): [number, number, number] | null {
	if (iso === null) return null;
	const date = new Date(iso);
	return [date.getFullYear(), date.getMonth() + 1, date.getDate()];
}

const aureoCard = (n: number, sold: boolean) => `
<div class="card lot-item"><div class="row my-0 small"><div class="col-4">Lot ${n}</div><div class="col-4">12/03/2026</div><div class="col-4">Auction 4${n}</div></div>
<div class="item-thumb"><a href="#" data-auction="0042" data-numcatalog="${n}"><img src="/img/${n}.jpg"></a></div>
<div class="item-text">Felipe II (1556-1598). 8 escudos. Sevilla. AU. 27,02 g. Ø27 mm MBC+ <br>line two &amp; more</div>
<div class="row"><div class="col-12 small">Start: 1.200 €${sold ? '\nHammer price: 2.500 €' : ''}</div></div></div>`;
const aureoPage = `<html><body><nav>AUCTION 42</nav>${aureoCard(1, true)}${aureoCard(2, false)}<div class="card lot-item"><div class="row my-0 small"><div class="col-4">nolot</div></div></div><p>unclosed<div class="card lot-item"><div class="row my-0 small"><div class="col-4">Lot 9</div><div class="col-4">01/01/2099</div></div><div class="item-thumb"><img src="x.jpg"></div><div class="item-text">7.14 g. EBC-</div></body></html>`;

const nbCard = (lid: string, extra = '') => `
<div class="browse"><div class="browseimg"><a class="imgenlarge_overlay" href="/big/${lid}.jpg"></a><img src="/th/${lid}.jpg"></div>
<div class="browsetext-top"><div class="left"><div class="lot"><a href="/sale/1/lot/${lid}">Lot ${lid}<br>Bid</a></div></div><div class="right">Starting price: 250 000 USD</div></div>
<div class="browsetext"><div class="summary"><a>Rome, Augustus, 27 BC-AD 14. Denarius. AR 3.80g, 19mm ${extra}</a></div><div class="bottom"><div class="right">Price realized: 1 200 USD</div></div></div>
<button class="watchlot" data-lotid="${lid}"></button></div>`;
const numisbidsSale = `<html><body><div class="salestatus"><div class="text"><span class="name">CNG</span><b>Triton XXX</b> 31 Aug - 5 Sep 2026 <span class="closing">closing in 3 days</span></div></div>
${nbCard('111')}${nbCard('222', 'Lot unsold')}<div class="browse"><a class="watchlot" href="/w?lid=333"></a><div class="browsetext-top"><div class="left"><div class="lot"><a>Lot 3</a></div></div></div></div><div class="browse"></div> Page 2 of 21</body></html>`;
const numisbidsClosed = `<div class="salestatus"><div class="text"><span class="name">Naville</span><b>Sale 90</b> 9 Jul 2024</div></div>`;
const numisbidsDetail = `<html><body><div class="viewlot"><button class="watchlot" data-lotid="777"></button><div class="viewlottext"><div class="left">Lot 3001<br><a>Bid on this lot</a></div><div class="estimate">Starting price: 100 EUR Current bid: 120 EUR</div></div></div>
<div class="description" id="postbid"></div><div class="description" id="watchnote">x</div><div class="description">Greek, Athens. Tetradrachm<br/>AR 17.2g, 25mm. &lt;b&gt; &eacute;<!-- c --> end</div>
<ul class="viewlotimgnav"><li><a href="/i/1.jpg">1</a></li><li><a href="/i/2.jpg">2</a></li><li><a href="/i/1.jpg">dup</a></li><li><a>none</a></li></ul></body></html>`;

const jvCard = (
	n: string,
	realized: boolean,
) => `<div class="lot-card"><a class="stretched-link" href="/lot/${n}"></a><div class="card-lot-title">Lote ${n}</div>
<div class="card-title">Carlos III, 1788. 8 reales. Madrid. AR. 26,92 g. 36.7 mm.</div><div class="lot-salida-price-value">1.000 €</div>${realized ? '<div class="lot-buy-to-value">2.250 €</div>' : ''}<img class="card-img-top" src="/thumbs/838/a${n}.jpg"></div>`;
const jvListing = `<html><body><h1 class="text-uppercase"><b>Subasta 60</b></h1><div data-closed="0"></div><div class="filters-auction-countdown"><div class="filter-title"><p>x</p><p>12/05/2099</p></div></div>
${jvCard('215', true)}${jvCard('216A', false)}<div class="lot-card"><div class="card-lot-title">nada</div></div><a href="?page=3">3</a><a href="?page=12">12</a><a href="http://[bad?page=99">bad</a><table><tr><td><a href="?page=14">14</a></td></tr></table></body></html>`;
const jvDetail = `<html><body><div class="lot-ficha-title"><b><a>Subasta 60 - Monedas</a></b></div><div class="long-description">Felipe V (1700-1746). 8 escudos. 6,75 g.</div>
<img src="/thumbs/838/g1.jpg"><img src="/thumbs/838/g2.jpg"><img src="/thumbs/838/g1.jpg"><img src="/other/x.jpg"></body></html>`;

const biddrCard = (
	id: string,
	label: string,
) => `<div id="lot${id}"><div class="catalog-lot"><div class="lot-image"><a href="/l/${id}" data-pswp-width="1200" data-pswp-height="600"></a><img src="/t/${id}.l.jpg"></div>
<div class="lot-description"><a href="/auctions/x?l=${id}">Lot ${id}. Augustus, 27 BC-AD 14. Denarius. AR 3.8 g, 19 mm.</a></div><div class="lot-price"><span>${label}</span><span>1,200 EUR</span></div></div></div>`;
const biddrListing = `<html><head><title>biddr.com - Auction, lot 5. Denarius</title><meta property="og:title" content="OG 77"><meta property="og:image" content="/og.jpg"></head><body>
<div class="catalog-title"><h1>Auction 77</h1><a>Leu Numismatik</a></div><div class="catalog-description"> Desc </div><div class="all-lots"><small> 1234 </small></div>
<div class="catalog-timetable"><b>The auction will take place on</b><ul><li>12 March 2099 10:00</li><li>13 March 2099</li></ul></div>
<div class="catalog-categories"><div class="list-group-item"><a href="?a=1&c=55">Greek</a><small>12</small></div><div class="list-group-item"><a href="?a=1&c=56">Roman</a><span>x</span></div><div class="list-group-item"><a href="/nocat">Nope</a></div></div>
<div class="catalog-grid">${biddrCard('101', 'Starting price')}${biddrCard('102', 'Price realized')}<div id="other"></div><div><div class="search-divider"><h2 class="h4">From Auction 12 <div>(3 lots)</div></h2></div></div>${biddrCard('103', 'Starting price')}<div id="lot"></div></div>
<select class="pagination-1"><option>1</option><option> 7 </option><option>x</option></select></body></html>`;
const biddrClosed = `<div class="catalog-timetable">The auction is closed. <b>The auction took place on</b><ul><li>1 January 2020</li></ul></div>`;
const biddrDetail = `<html><head><title>biddr.com - Leu, lot 5. Augustus denarius</title></head><body><div class="lot-navigation"><h2>Lot 5</h2></div>
<div class="lot-details"><div class="lot-description"><p>Augustus, 27 BC-AD 14.<br>Denarius &amp; <i>rare</i>.</p><span class="truncatable-expand">more</span><table><tr><td>cell</td></tr></table></div></div>
<div class="single-lot"><div class="carousel-item"><a href="/f/1.jpg" data-pswp-width="900" data-pswp-height="450"></a></div><div class="carousel-item"><a data-pswp-width="1"></a></div></div>
<div class="lot-bidding"><div class="lot-bidding-info-starting-price"><b><span class="highlight-u">500 CHF</span></b></div>
<div class="row"><span>Estimate</span><b>1,000 - 1,500 CHF</b></div><div class="hstack"><div><span>Price realized</span></div><b>800 CHF</b><b><span class="highlight-u">2,000 CHF</span></b></div></div></body></html>`;

const oai = `<?xml version="1.0" encoding="UTF-8"?><OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/"><ListRecords>
<record><header><identifier>oai:j:article/1</identifier><setSpec>j:ART</setSpec></header><metadata><oai_dc:dc xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title xml:lang="es-ES">Título &amp; más</dc:title><dc:title xml:lang="en-US">Title</dc:title><dc:creator>Pérez, Ana</dc:creator><dc:creator>Smith, J.</dc:creator>
<dc:description xml:lang="es-ES">Resumen <![CDATA[con <b>cdata</b>]]></dc:description><dc:description lang="en">Abstract</dc:description><dc:publisher>Univ</dc:publisher><dc:date>2024-05-01</dc:date>
<dc:type>info:eu-repo/semantics/article</dc:type><dc:source>Revista X; Vol. 3 Núm. 2 (2024); 10-20</dc:source><dc:source>1234-5678</dc:source><dc:identifier>https://j.org/index.php/j/article/view/1</dc:identifier><dc:identifier>10.1/x</dc:identifier></oai_dc:dc></metadata></record>
<record><header status="deleted"><identifier>oai:j:article/2</identifier></header></record>
<record><header><identifier>  </identifier></header></record>
<record><header><identifier>oai:j:article/3</identifier></header><metadata><dc><DC:title>upper</DC:title><dc:title>Only</dc:title></dc></metadata></record>
</ListRecords></OAI-PMH>`;
const ojsHome = `<html><body><a href="/index.php/j/article/view/12">a</a><a href="/index.php/j/article/view/12/30">pdf</a><a href="/index.php/j/article/view/9">b</a><a class="obj_galley_link pdf" href="/index.php/j/article/view/12/30">PDF</a><a href="/index.php/j/article/download/12/30/88">dl</a></body></html>`;

describe('aureo', () => {
	const url = 'https://www.aureo.com/en/subasta/0042';

	test('lot cards: number, prices + sold signal, weight/diameter/condition, image, skip numberless', () => {
		const lots = aureo.parseAureoLots(aureoPage, url);
		expect(lots.map((l) => l.lotIdentifier)).toEqual(['aureo:0042:1', 'aureo:0042:2', 'aureo::9']);
		expect(lots[0]).toMatchObject({
			lotNumber: '1',
			title: 'Felipe II (1556-1598). 8 escudos. Sevilla. AU. 27,02 g. Ø27 mm MBC+ line two & more',
			startingPrice: 1200,
			realizedPrice: 2500,
			currency: 'EUR',
			weight: '27.02g',
			diameter: '27mm',
			denomination: 'Escudos',
			condition: 'MBC+',
			images: [{ sourceUrl: 'https://media.aureo.com/images/subastas/0042/1.jpg', order: 0 }],
			raw: { closingDate: '12/03/2026' },
		});
		expect(lots[1]).toMatchObject({ startingPrice: 1200, realizedPrice: null });
		// no data-auction → the thumbnail is the image; a period-decimal weight.
		expect(lots[2]).toMatchObject({
			weight: '7.14g',
			condition: 'EBC-',
			images: [{ sourceUrl: 'https://www.aureo.com/en/subasta/x.jpg' }],
		});
	});

	test('auction: number from the breadcrumb, closing date from the first card, closed by a hammer price', () => {
		const auction = aureo.parseAureoAuction(aureoPage, url);
		expect(auction).toMatchObject({
			auctionIdentifier: '0042',
			title: 'Auction 42',
			status: 'closed',
			lotCount: 4,
		});
		expect(localDay(auction.startDate)).toEqual([2026, 3, 12]);
	});
});

describe('numisbids', () => {
	const sale = 'https://www.numisbids.com/sale/9000';

	test('pagination, header (house, title, date range), lot count', () => {
		expect(numisbids.parseNumisbidsTotalPages(numisbidsSale)).toBe(21);
		const auction = numisbids.parseNumisbidsAuction(numisbidsSale, sale);
		expect(auction).toMatchObject({
			auctionHouse: 'CNG',
			title: 'Triton XXX',
			status: 'closed',
			lotCount: 4,
		});
		expect(localDay(auction.startDate)).toEqual([2026, 8, 31]);
		expect(localDay(auction.endDate)).toEqual([2026, 9, 5]);
		const closed = numisbids.parseNumisbidsAuction(numisbidsClosed, sale);
		expect(closed).toMatchObject({
			auctionHouse: 'Naville',
			title: 'Sale 90',
			status: 'closed',
			lotCount: null,
		});
		expect(localDay(closed.endDate)).toEqual([2024, 7, 9]);
		expect(
			numisbids.parseNumisbidsSingleLotAuction(numisbidsClosed, `${sale}/lot/12`),
		).toMatchObject({
			// the SALE's id, as the listing page gives it: every lot of a sale shares one Auction
			auctionIdentifier: '9000',
			title: 'Sale 90',
			lotCount: 1,
		});
	});

	test('lot cards: lid from data-lotid or the old href, <br> kept apart, full image preferred, idless skipped', () => {
		const lots = numisbids.parseNumisbidsLots(numisbidsSale, sale);
		expect(lots.map((l) => l.lotIdentifier)).toEqual([
			'numisbids:111',
			'numisbids:222',
			'numisbids:333',
		]);
		expect(lots[0]).toMatchObject({
			sourceUrl: 'https://www.numisbids.com/sale/1/lot/111',
			lotNumber: '111',
			title: 'Rome, Augustus, 27 BC-AD 14. Denarius. AR 3.80g, 19mm',
			startingPrice: 250000,
			realizedPrice: 1200,
			currency: 'USD',
			images: [{ sourceUrl: 'https://www.numisbids.com/big/111.jpg' }],
		});
		expect(lots[2]).toMatchObject({ lotNumber: '3', sourceUrl: null, images: [] });
	});

	test('lot detail: number across a <br>, the real description (not #postbid/#watchnote), de-duplicated gallery', () => {
		expect(numisbids.parseNumisbidsLotDetail(numisbidsDetail, `${sale}/lot/12`)).toMatchObject({
			lotIdentifier: 'numisbids:777',
			lotNumber: '3001',
			description: 'Greek, Athens. Tetradrachm\nAR 17.2g, 25mm. <b> é end',
			startingPrice: 100,
			currency: 'EUR',
			images: [
				{ sourceUrl: 'https://www.numisbids.com/i/1.jpg', order: 0 },
				{ sourceUrl: 'https://www.numisbids.com/i/2.jpg', order: 1 },
			],
			raw: { currentBid: 120 },
		});
		expect(numisbids.parseNumisbidsLotDetail(numisbidsSale, `${sale}/lot/12`)).toBeNull();
	});
});

describe('jesusvico', () => {
	const auctionUrl = 'https://www.jesusvico.com/en/subastas/I60';

	test('pagination max over ?page= links (a malformed href ignored), header, upcoming by date', () => {
		expect(jesusvico.parseJesusvicoTotalPages(jvListing)).toBe(14);
		const auction = jesusvico.parseJesusvicoAuction(jvListing, auctionUrl);
		expect(auction).toMatchObject({
			auctionIdentifier: '60',
			title: 'Subasta 60',
			status: 'upcoming',
			lotCount: 3,
		});
		expect(localDay(auction.startDate)).toEqual([2099, 5, 12]);
		expect(
			jesusvico.parseJesusvicoSingleLotAuction(
				jvDetail,
				'https://www.jesusvico.com/en/lot/I60/215-carlos',
			),
		).toMatchObject({
			auctionIdentifier: '60',
			title: 'Subasta 60 - Monedas',
			lotCount: 1,
		});
	});

	test('lot cards: Lote/Lot number, prices, full-resolution image, numberless skipped', () => {
		const lots = jesusvico.parseJesusvicoLots(jvListing, auctionUrl);
		expect(lots.map((l) => l.lotIdentifier)).toEqual(['jesusvico:60:215', 'jesusvico:60:216A']);
		expect(lots[0]).toMatchObject({
			sourceUrl: 'https://www.jesusvico.com/lot/215',
			startingPrice: 1000,
			realizedPrice: 2250,
			currency: 'EUR',
			weight: '26.92g',
			diameter: '36.7mm',
			images: [{ sourceUrl: 'https://www.jesusvico.com/a215.jpg' }],
		});
		expect(lots[1]).toMatchObject({ realizedPrice: null });
	});

	test('lot detail: ruler/date heading, gallery from the thumbs bucket, de-duplicated', () => {
		expect(
			jesusvico.parseJesusvicoLotDetail(jvDetail, 'https://www.jesusvico.com/en/lot/I60/215'),
		).toMatchObject({
			lotIdentifier: 'jesusvico:60:215',
			description: 'Felipe V (1700-1746). 8 escudos. 6,75 g.',
			weight: '6.75g',
			ruler: 'Felipe V',
			datePeriod: '1700-1746',
			images: [
				{ sourceUrl: 'https://www.jesusvico.com/g1.jpg', order: 0 },
				{ sourceUrl: 'https://www.jesusvico.com/g2.jpg', order: 1 },
			],
		});
		expect(
			jesusvico.parseJesusvicoLotDetail(jvListing, 'https://www.jesusvico.com/en/lot/I60/215'),
		).toBeNull();
	});
});

describe('biddr', () => {
	const browse = 'https://www.biddr.com/auctions/leu/browse?a=77';

	test('auction: header, lot count, timetable status/date, categories with their next <small> count', () => {
		const auction = biddrAuction.parseAuction({ html: biddrListing, sourceUrl: browse });
		expect(auction).toMatchObject({
			auctionHouse: 'Leu Numismatik',
			title: 'Auction 77',
			// RDA-607: the digits of a title are no auction number; the sale's id is the key
			auctionIdentifier: '77',
			auctionNumber: null,
			description: 'Desc',
			status: 'upcoming',
			lotCount: 1234,
			categories: [
				{ id: '55', name: 'Greek', count: 12 },
				{ id: '56', name: 'Roman', count: null },
			],
			raw: { pageTitle: 'biddr.com - Auction, lot 5. Denarius', ogImage: '/og.jpg' },
		});
		expect(localDay(auction.startDate)).toEqual([2099, 3, 12]);
		expect(biddrAuction.parseAuction({ html: biddrClosed, sourceUrl: browse }).status).toBe(
			'closed',
		);
		expect(
			biddrAuction.parseSearchAuction(biddrListing, 'https://www.biddr.com/search?s=augustus'),
		).toMatchObject({
			title: 'Search: "augustus"',
			lotCount: 4,
		});
		expect(biddrAuction.parseTotalPages(biddrListing)).toBe(7);
	});

	test('listing: lot cards by id, Starting vs realized label, full-resolution image with its size', () => {
		const lots = biddrLot.parseLotListing(biddrListing, browse);
		expect(lots.map((l) => [l.lotIdentifier, l.startingPrice, l.realizedPrice])).toEqual([
			['101', 1200, null],
			['102', null, 1200],
			['103', 1200, null],
		]);
		expect(lots[0]).toMatchObject({
			lotNumber: '101',
			title: 'Augustus, 27 BC-AD 14. Denarius. AR 3.8 g, 19 mm.',
			images: [{ sourceUrl: 'https://www.biddr.com/l/101', width: 1200, height: 600 }],
		});
	});

	test('search results: the divider heading (minus its count) labels the lots after it', () => {
		const lots = biddrLot.parseSearchResultLots(biddrListing, 'https://www.biddr.com/search?s=a');
		expect(lots.map((l) => [l.lotIdentifier, l.category])).toEqual([
			['101', null],
			['102', null],
			['103', 'From Auction 12'],
		]);
	});

	test('lot detail: description without the expander, its HTML, estimate range, realized, gallery', () => {
		expect(biddrLot.parseLotDetail(biddrDetail, `${browse}&l=5`)).toMatchObject({
			lotIdentifier: '5',
			lotNumber: '5',
			title: 'Augustus denarius',
			description: 'Augustus, 27 BC-AD 14.\nDenarius & rare.\n\ncell',
			descriptionHtml:
				'<p>Augustus, 27 BC-AD 14.<br>Denarius &amp; <i>rare</i>.</p><table><tbody><tr><td>cell</td></tr></tbody></table>',
			estimateLow: 1000,
			estimateHigh: 1500,
			startingPrice: 500,
			realizedPrice: 2000,
			currency: 'CHF',
			images: [{ sourceUrl: 'https://www.biddr.com/f/1.jpg', order: 0, width: 900, height: 450 }],
		});
	});
});

describe('a lot text keeps its line breaks and blocks apart (RDA-1671)', () => {
	const text = 'Denarius. RIC 207<br>18 mm<div>Rome</div>MBC';
	const readers: Record<string, () => string | null | undefined> = {
		'biddr detail': () =>
			biddrLot.parseLotDetail(
				`<div class="lot-details"><div class="lot-description">${text}</div></div>`,
				'https://www.biddr.com/auctions/leu/browse?a=77&l=5',
			)?.description,
		'biddr card': () =>
			biddrLot.parseLotListing(
				`<div class="catalog-grid"><div id="lot7"><div class="catalog-lot"><div class="lot-description"><a href="/l">${text}</a></div></div></div></div>`,
				'https://www.biddr.com/auctions/leu/browse?a=77',
			)[0]?.description,
		aureo: () =>
			aureo.parseAureoLots(
				`<div class="card lot-item"><div class="row my-0 small"><div class="col-4">Lot 9</div></div><div class="item-text">${text}</div></div>`,
				'https://www.aureo.com/en/subasta/0042',
			)[0]?.description,
		jesusvico: () =>
			jesusvico.parseJesusvicoLotDetail(
				`<div class="long-description">${text}</div>`,
				'https://www.jesusvico.com/en/lot/I60/215',
			)?.description,
		'jesusvico card': () =>
			jesusvico.parseJesusvicoLots(
				`<div class="lot-card"><a class="stretched-link" href="/en/lot/I60/215"></a><div class="card-lot-title">Lot 215</div><div class="card-title">${text}</div></div>`,
				'https://www.jesusvico.com/en/auction/I60',
			)[0]?.description,
		'numisbids card': () => numisbidsCard()?.description,
		'numisbids detail': () => numisbidsDetailLot()?.description,
	};
	const numisbidsCard = () =>
		numisbids.parseNumisbidsLots(
			`<div class="browse"><button class="watchlot" data-lotid="777"></button><div class="browsetext"><div class="summary"><a>${text}</a></div></div></div>`,
			'https://www.numisbids.com/sale/9000',
		)[0];
	const numisbidsDetailLot = () =>
		numisbids.parseNumisbidsLotDetail(
			`<div class="viewlot"><button class="watchlot" data-lotid="777"></button></div><div class="description">${text}</div>`,
			'https://www.numisbids.com/sale/9000/lot/12',
		);
	test('a numisbids title is one line', () => {
		for (const lot of [numisbidsCard(), numisbidsDetailLot()]) {
			expect(lot?.title).toBe('Denarius. RIC 207 18 mm Rome MBC');
		}
	});
	for (const [source, read] of Object.entries(readers)) {
		test(`${source}: the cited number ends at the break`, () => {
			const description = read() ?? '';
			expect(description.split(/\s+/)).toEqual([
				'Denarius.',
				'RIC',
				'207',
				'18',
				'mm',
				'Rome',
				'MBC',
			]);
			expect(findCatalogueCode(description, 'RIC')?.code).toBe('207');
		});
	}
});

describe('ojs_oai', () => {
	test('OAI-PMH: deleted/blank records skipped, English variant preferred, every variant kept', () => {
		const publications = ojs.parseOaiPublications(oai);
		expect(publications.map((p) => p.publicationIdentifier)).toEqual([
			'oai:j:article/1',
			'oai:j:article/3',
		]);
		expect(publications[0]).toMatchObject({
			title: 'Title',
			authors: ['Pérez, Ana', 'Smith, J.'],
			abstract: 'Abstract',
			abstractVariants: [
				{ lang: 'es-ES', text: 'Resumen con <b>cdata</b>' },
				{ lang: 'en', text: 'Abstract' },
			],
			publisher: 'Univ',
			issn: '1234-5678',
			seriesName: 'Revista X',
			pages: '10-20',
			landingPageUrl: 'https://j.org/index.php/j/article/view/1',
		});
		// XML names are case-sensitive: <DC:title> is not dc:title.
		expect(publications[1]).toMatchObject({ title: 'Only', authors: [] });
		expect(ojs.parseOaiSeries(oai, 'j')).toMatchObject({ name: 'Revista X', issn: '1234-5678' });
	});

	test('landing pages: article ids de-duplicated in order, the PDF galley, the download link', () => {
		expect(ojs.extractArticleIds(ojsHome)).toEqual(['12', '9']);
		expect(ojs.extractGalleyViewUrl(ojsHome, 'https://j.org/')).toBe(
			'https://j.org/index.php/j/article/view/12/30',
		);
		expect(ojs.extractDownloadUrl(ojsHome, 'https://j.org/')).toBe(
			'https://j.org/index.php/j/article/download/12/30/88',
		);
		expect(ojs.extractGalleyViewUrl('<p></p>', 'https://j.org/')).toBeNull();
	});
});

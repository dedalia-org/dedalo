/**
 * WHICH SALE A PAGE AND A LOT BELONG TO (RDA-909). A saved page reaches the tool with the URL of
 * the operator's field, and every parser reads the SALE from that URL and the house, title and lots
 * from the page: the page of sale B sent with the URL of sale A became lots of B linked to the
 * Auction of A, and a later import of B under its own URL skipped them as already imported. The
 * page says what it is — its own address, its lots' addresses — so it is asked. Pure, no I/O.
 *
 * Only a CONTRADICTION refuses: a page that names no sale (no address in it, a card link that names
 * none) proves nothing and is read as before.
 */

import { loadHtml } from '../../../../../src/core/harvest/html_selection.ts';
import type { SourceAdapter } from '../sources/types.ts';

/** The address a saved page gives as its own (canonical link, else `og:url`), or null. */
function ownUrlOf(html: string): string | null {
	const $ = loadHtml(html);
	return (
		$('link[rel="canonical"]').first().attr('href') ??
		$('meta[property="og:url"]').first().attr('content') ??
		null
	);
}

/** Whether `url` names one lot's page (a single-lot identifier is `lot-…` for every source). */
export function isLotUrl(adapter: SourceAdapter, url: string): boolean {
	return adapter.parseAuctionIdentifier(url)?.startsWith('lot-') === true;
}

/** Two addresses that both name a lot, and not the same one. */
function nameTwoLots(adapter: SourceAdapter, url: string, other: string): boolean {
	return (
		isLotUrl(adapter, url) &&
		isLotUrl(adapter, other) &&
		adapter.parseAuctionIdentifier(url) !== adapter.parseAuctionIdentifier(other)
	);
}

/** Whether `own` — an address the page itself gives — is not the page `url` names. */
function namesAnotherPage(
	adapter: SourceAdapter,
	adapters: readonly SourceAdapter[],
	url: string,
	own: string,
): boolean {
	if (!adapter.matchesUrl(own)) return adapters.some((other) => other.matchesUrl(own));
	return namesAnotherSale(adapter, url, own) || nameTwoLots(adapter, url, own);
}

/** Both addresses name a sale of the source, and not the same one. */
export function namesAnotherSale(adapter: SourceAdapter, url: string, other: unknown): boolean {
	if (typeof other !== 'string') return false;
	const [sale, otherSale] = [adapter.saleOfUrl(url), adapter.saleOfUrl(other)];
	return sale !== null && otherSale !== null && sale !== otherSale;
}

/**
 * Whether a saved page is NOT the page `url` names: its own address is another source's, another
 * sale's or another lot's; or its lots name sales and none of them is `url`'s.
 */
export function isPageOfAnotherSale(
	adapter: SourceAdapter,
	adapters: readonly SourceAdapter[],
	url: string,
	html: string,
	lots: readonly { sourceUrl: string | null }[],
): boolean {
	const own = ownUrlOf(html);
	if (own !== null && namesAnotherPage(adapter, adapters, url, own)) return true;
	const ofSomeSale = lots.filter(
		({ sourceUrl }) => sourceUrl !== null && adapter.saleOfUrl(sourceUrl) !== null,
	);
	return (
		ofSomeSale.length > 0 &&
		ofSomeSale.every(({ sourceUrl }) => namesAnotherSale(adapter, url, sourceUrl))
	);
}

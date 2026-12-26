import { DedaloError } from '../../../../../../src/core/errors/dedalo_error.ts';
import { sixbidCanonicalLotUrl } from '../../acquisition/keys.ts';
import type { SourceAdapter } from '../types.ts';
import { urlHostname } from '../types.ts';
import { parseSixbidUrl, sixbidLotIdentifier, sixbidSearchIdentifier } from './api.ts';
import {
	parseSixbidAuction,
	parseSixbidLots,
	parseSixbidSearchAuction,
	parseSixbidSearchLots,
	parseSixbidSingleLotAuction,
} from './parser.ts';

const SIXBID_HOST_PATTERN = /(^|\.)sixbid\.com$/i;

const CANNOT_IMPORT =
	'sixbid.com cannot be imported: its robots.txt blocks every automated agent, and its saved pages do not hold the lots in a form this tool can read.';

/**
 * Adapter wrapping the sixbid JSON-API acquisition/extraction pipeline - a normal per-auction URL,
 * a single-lot URL (`/{company}/{auction}/{category}/{lotId}/{slug}`), and a site-wide search URL
 * (`/lots/page/{p}/perPage/{n}?term=...&currency=...`) are all handled here. Search must be
 * checked before single-lot, which must be checked before the full-auction fallback (see api.ts's
 * parseSixbidLotUrl for why that's unambiguous).
 *
 * Cannot be fetched automatically at all - lots.sixbid.com's robots.txt is a blanket "Disallow: /"
 * for every agent (confirmed live), so `acquire` always refuses (PR #114 review, 2026-09-29 - the
 * earlier "explicitly authorized by the user" bypass of that refusal is removed).
 *
 * NOR FROM A SAVED PAGE (RDA-335): the parsers below read the lots API's JSON. A page saved from the
 * browser is HTML, and no reader of it exists: preview_html refuses it with a sentence
 * (parser.ts sixbidJson). A saved page's own markup is what a reader has to be written against.
 */
export const sixbidAdapter: SourceAdapter = {
	id: 'sixbid',
	sourceDomain: 'sixbid.com',
	cannotImport: CANNOT_IMPORT,
	// The API's global lotId under its company/auction, slugs dropped (keys.ts).
	canonicalLotUrl: sixbidCanonicalLotUrl,

	matchesUrl(rawUrl) {
		const hostname = urlHostname(rawUrl);
		return hostname !== null && SIXBID_HOST_PATTERN.test(hostname);
	},

	parseAuctionIdentifier(rawUrl) {
		return (
			sixbidSearchIdentifier(rawUrl) ??
			sixbidLotIdentifier(rawUrl) ??
			parseSixbidUrl(rawUrl)?.auctionId ??
			null
		);
	},

	saleOfUrl: (rawUrl) => parseSixbidUrl(rawUrl)?.auctionId ?? null,
	// Its saved pages are refused (sixbidJson): nothing here states a page count.
	otherPages: () => 0,

	acquire() {
		throw new DedaloError('tool.unsupported_target', { publicMessage: CANNOT_IMPORT });
	},

	parseAuction: (firstPage, sourceUrl) => {
		if (sixbidSearchIdentifier(sourceUrl))
			return parseSixbidSearchAuction(firstPage.html, sourceUrl);
		if (sixbidLotIdentifier(sourceUrl))
			return parseSixbidSingleLotAuction(firstPage.html, sourceUrl);
		return parseSixbidAuction(firstPage.html, sourceUrl);
	},

	parseLots: (page, sourceUrl) =>
		sixbidSearchIdentifier(sourceUrl)
			? parseSixbidSearchLots(page.html)
			: parseSixbidLots(page.html),

	// A search's hash-shaped identifier (neither all-digit nor "lot-"-prefixed) gets its own
	// distinct prefix so it can't collide with an auctionId or single-lot key.
	storageKey: (auctionIdentifier) => {
		if (/^\d+$/.test(auctionIdentifier) || auctionIdentifier.startsWith('lot-')) {
			return `sixbid-${auctionIdentifier}`;
		}
		return `sixbid-search-${auctionIdentifier}`;
	},
};

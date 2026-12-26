import { biddrCanonicalLotUrl } from '../../acquisition/keys.ts';
import { getQueryParam } from '../../extraction/parser-utils.ts';
import type { SourceAdapter } from '../types.ts';
import { urlHostname } from '../types.ts';
import { acquireAuction, acquireBiddrSearch, acquireBiddrSingleLot } from './acquisition.ts';
import {
	parseAuction,
	parseSearchAuction,
	parseSingleLotAuction,
	parseTotalPages,
} from './auction-parser.ts';
import { biddrSearchIdentifier, biddrSingleLotIdentifier } from './identifiers.ts';
import { parseLotDetail, parseLotListing, parseSearchResultLots } from './lot-parser.ts';

const BIDDR_HOST_PATTERN = /(^|\.)biddr\.com$/i;

/**
 * Adapter wrapping Biddr's acquisition/extraction pipeline - a normal per-auction catalogue URL, a
 * `biddr.com/search?...` URL, and a single-lot `?a=...&l=...` URL are all handled by this one
 * adapter. Each method checks search, then single-lot, then falls back to the full-auction path:
 * single-lot URLs also carry an `a` param, so that check must come first or every single-lot URL
 * would be misread as a full-auction request.
 */
export const biddrAdapter: SourceAdapter = {
	id: 'biddr',
	sourceDomain: 'biddr.com',
	// (a, l) from the lot's own `?a=&l=` URL, only when its `l` is the parsed lot id (keys.ts).
	canonicalLotUrl: biddrCanonicalLotUrl,

	matchesUrl(rawUrl) {
		const hostname = urlHostname(rawUrl);
		return hostname !== null && BIDDR_HOST_PATTERN.test(hostname);
	},

	parseAuctionIdentifier(rawUrl) {
		return (
			biddrSearchIdentifier(rawUrl) ??
			biddrSingleLotIdentifier(rawUrl) ??
			getQueryParam(rawUrl, 'a')
		);
	},

	saleOfUrl: (rawUrl) => (biddrSearchIdentifier(rawUrl) ? null : getQueryParam(rawUrl, 'a')),
	otherPages: (page) => parseTotalPages(page.html) - 1,

	acquire: (rawUrl, onProgress) => {
		if (biddrSearchIdentifier(rawUrl)) return acquireBiddrSearch(rawUrl, onProgress);
		if (biddrSingleLotIdentifier(rawUrl)) return acquireBiddrSingleLot(rawUrl, onProgress);
		return acquireAuction(rawUrl, onProgress);
	},

	parseAuction: (firstPage, sourceUrl) => {
		if (biddrSearchIdentifier(sourceUrl)) return parseSearchAuction(firstPage.html, sourceUrl);
		if (biddrSingleLotIdentifier(sourceUrl))
			return parseSingleLotAuction(firstPage.html, sourceUrl);
		return parseAuction({ html: firstPage.html, sourceUrl });
	},

	parseLots: (page, sourceUrl) => {
		if (biddrSearchIdentifier(sourceUrl)) return parseSearchResultLots(page.html, sourceUrl);
		if (biddrSingleLotIdentifier(sourceUrl)) {
			const lot = parseLotDetail(page.html, sourceUrl);
			return lot ? [lot] : [];
		}
		return parseLotListing(page.html, sourceUrl);
	},

	// A real auction's numeric identifier stays unprefixed; single-lot and search identifiers get
	// a "biddr-"/"biddr-search-" prefix so they can't collide with another source's key.
	storageKey: (auctionIdentifier) => {
		if (/^\d+$/.test(auctionIdentifier)) return auctionIdentifier;
		if (auctionIdentifier.startsWith('lot-')) return `biddr-${auctionIdentifier}`;
		return `biddr-search-${auctionIdentifier}`;
	},
};

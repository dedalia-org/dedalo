import type { SourceAdapter } from '../types.ts';
import {
	acquireArticleSet,
	deriveOaiBaseUrl,
	oaiSeriesIdentifier,
	resolvePdfUrl,
} from './acquisition.ts';
import { parseOaiPublications, parseOaiSeries } from './parser.ts';

/**
 * Adapter for OAI-PMH as OJS journals speak it (article ids in the OJS form) - not tied to a single
 * fixed domain like the coin tool's adapters, since every OJS install is its own host.
 *
 * Deliberately NOT a whole-journal harvest: acquireArticleSet resolves one bounded, structured set
 * of articles from the pasted URL (a single article, or every article linked from a listing page
 * like a journal homepage's current issue) - the same "one auction's worth of lots, not the whole
 * auction house's history" scoping the coin tool uses.
 *
 * resolvePdfUrl is best-effort: some hosts (e.g. Saguntum) block the landing-page fetch it needs.
 */
export const ojsOaiAdapter: SourceAdapter = {
	id: 'ojs-oai',
	sourceDomain: 'oai-pmh',

	matchesUrl(rawUrl) {
		return deriveOaiBaseUrl(rawUrl) !== null;
	},

	parseSeriesIdentifier: oaiSeriesIdentifier,

	acquire: (rawUrl, onProgress) => acquireArticleSet(rawUrl, onProgress),

	parseSeries: (firstPage, sourceUrl) =>
		parseOaiSeries(firstPage.html, deriveOaiBaseUrl(sourceUrl) ?? sourceUrl),

	parsePublications: (page) => parseOaiPublications(page.html),

	storageKey: (seriesIdentifier) => `ojs-oai-${encodeURIComponent(seriesIdentifier)}`,

	resolvePdfUrl,
};

import {
	type HtmlQuery,
	type HtmlSelection,
	loadHtml,
	loadXml,
} from '../../../../../../src/core/harvest/html_selection.ts';
import type { ExtractedPublication } from '../../domain/publication.ts';
import type { ExtractedSeries } from '../../domain/series.ts';
import {
	cleanText,
	isIssn,
	type ParsedCitation,
	parseDcSourceCitation,
} from '../../extraction/parser-utils.ts';

interface OaiRecord {
	identifier: string;
	title: string | null;
	creators: string[];
	abstract: string | null;
	abstractVariants: { lang: string | null; text: string }[];
	publisher: string | null;
	date: string | null;
	types: string[];
	sourceValues: string[];
	landingPageUrl: string | null;
}

/** Prefers an English-tagged `xml:lang` value when several language variants are given. */
function pickPreferredText($: HtmlQuery, els: HtmlSelection): string | null {
	let fallback: string | null = null;
	let preferred: string | null = null;
	els.each((_, el) => {
		const text = cleanText($(el).text());
		if (!text) return;
		fallback ??= text;
		const lang = $(el).attr('xml:lang') ?? $(el).attr('lang');
		if (lang && /^en/i.test(lang)) preferred ??= text;
	});
	return preferred ?? fallback;
}

function collectText($: HtmlQuery, els: HtmlSelection): string[] {
	const values: string[] = [];
	els.each((_, el) => {
		const text = cleanText($(el).text());
		if (text) values.push(text);
	});
	return values;
}

/** Every element's text, paired with its own `xml:lang` (or plain `lang`) attribute - the per-
 * variant counterpart of pickPreferredText, which only keeps the one it prefers. */
function collectTextWithLang(
	$: HtmlQuery,
	els: HtmlSelection,
): { lang: string | null; text: string }[] {
	const values: { lang: string | null; text: string }[] = [];
	els.each((_, el) => {
		const text = cleanText($(el).text());
		if (!text) return;
		const lang = $(el).attr('xml:lang') ?? $(el).attr('lang') ?? null;
		values.push({ lang, text });
	});
	return values;
}

/**
 * The `dc:<name>` elements of one record's metadata, outermost only: a `dc:creator` nested in a
 * `dc:creator` is not a second creator (oai_dc never nests them), and reading each nested one
 * would re-read the same text once per enclosing element (RCY-015).
 */
function dcElements(metadata: HtmlSelection, name: string): HtmlSelection {
	return metadata.find(`dc\\:${name}`).outermost();
}

/**
 * Every `<record>` of an OAI-PMH response. The page is bounded at load (html_selection.ts:
 * nodes, depth, work); the walk itself is linear: records are read OUTERMOST — a `<record>`
 * nested inside a `<record>` is not a second record (OAI-PMH never nests them), and searching
 * each nested one re-walked the same subtree once per enclosing record (RCY-015: 68 KB of
 * nested records held the event loop ~4 s, 270 KB for minutes).
 */
function parseOaiRecords(xml: string): OaiRecord[] {
	const $ = loadXml(xml);
	const records: OaiRecord[] = [];

	$('record')
		.outermost()
		.each((_, recordEl) => {
			const record = $(recordEl);
			const header = record.find('header').first();
			if (header.attr('status') === 'deleted') return;

			const identifier = cleanText(header.find('identifier').first().text());
			if (!identifier) return;

			const metadata = record.find('metadata').first();
			const title = pickPreferredText($, dcElements(metadata, 'title'));
			const creators = collectText($, dcElements(metadata, 'creator'));
			const abstractEls = dcElements(metadata, 'description');
			const abstract = pickPreferredText($, abstractEls);
			const abstractVariants = collectTextWithLang($, abstractEls);
			const publisher = cleanText(dcElements(metadata, 'publisher').first().text());
			const date = cleanText(dcElements(metadata, 'date').first().text());
			const types = collectText($, dcElements(metadata, 'type'));
			const sourceValues = collectText($, dcElements(metadata, 'source'));
			const identifierValues = collectText($, dcElements(metadata, 'identifier'));
			const landingPageUrl = identifierValues.find((v) => /^https?:\/\//i.test(v)) ?? null;

			records.push({
				identifier,
				title,
				creators,
				abstract,
				abstractVariants,
				publisher,
				date,
				types,
				sourceValues,
				landingPageUrl,
			});
		});

	return records;
}

/**
 * The `resumptionToken` of a ListRecords answer that is not the last page, or null. The last page
 * of a list carries the element EMPTY (OAI-PMH 3.5), so only a text counts.
 */
export function parseResumptionToken(xml: string): string | null {
	const token = loadXml(xml)('resumptionToken').first().text().trim();
	return token === '' ? null : token;
}

/** The first non-ISSN `dc:source` value is the packed "<journal>; Vol...; pages" citation string. */
function firstCitation(sourceValues: string[]) {
	for (const value of sourceValues) {
		const citation = parseDcSourceCitation(value);
		if (citation) return citation;
	}
	return null;
}

/**
 * OAI-PMH's ListRecords has no separate "journal info" endpoint - like sixbid's API denormalizing
 * auction fields onto every lot, OJS packs the journal name and ISSN onto every record's own
 * `dc:source` values, so the series is derived from the first record rather than a second fetch.
 */
export function parseOaiSeries(xml: string, seriesIdentifier: string): ExtractedSeries {
	const [first] = parseOaiRecords(xml);
	const citation = first ? firstCitation(first.sourceValues) : null;
	const issn = first?.sourceValues.find((v) => isIssn(v)) ?? null;

	return {
		sourceUrl: seriesIdentifier,
		sourceDomain: 'oai-pmh',
		seriesIdentifier,
		name: citation?.seriesName ?? null,
		issn,
		publicationCount: null,
		raw: {},
	};
}

function absoluteUrl(href: string | undefined, baseUrl: string): string | null {
	if (!href) return null;
	try {
		// SEC7-154: restrict extracted galley/download URLs to http:/https: only.
		const parsed = new URL(href, baseUrl);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
	} catch {
		// swallow:probe invalid relative or base URL yields null
		return null;
	}
}

/** Every distinct article id linked from a listing page (a journal homepage showing its current
 * issue, an issue page, a search result, ...) - confirmed live: an OJS homepage links each article
 * twice (its own view page and its PDF galley), so this is de-duplicated by id, in first-seen order. */
export function extractArticleIds(html: string): string[] {
	const $ = loadHtml(html);
	const seen = new Set<string>();
	const ids: string[] = [];
	$('a[href*="/article/view/"]').each((_, el) => {
		const href = $(el).attr('href') ?? '';
		const id = href.match(/\/article\/view\/(\d+)/)?.[1];
		if (id && !seen.has(id)) {
			seen.add(id);
			ids.push(id);
		}
	});
	return ids;
}

/** The landing page's PDF galley link (`<a class="obj_galley_link pdf">`) - one level short of the
 * real downloadable file, see extractDownloadUrl. */
export function extractGalleyViewUrl(html: string, baseUrl: string): string | null {
	const $ = loadHtml(html);
	return absoluteUrl($('a.obj_galley_link.pdf').first().attr('href'), baseUrl);
}

/** The galley view page's real file link: `/article/download/{articleId}/{galleyId}/{fileId}`. */
export function extractDownloadUrl(html: string, baseUrl: string): string | null {
	const $ = loadHtml(html);
	return absoluteUrl($('a[href*="/article/download/"]').first().attr('href'), baseUrl);
}

const NO_CITATION: ParsedCitation = Object.freeze({
	seriesName: null,
	seriesNumber: null,
	issueNumber: null,
	pages: null,
	unread: null,
});

export function parseOaiPublications(xml: string): ExtractedPublication[] {
	return parseOaiRecords(xml).map((record) => {
		const citation = firstCitation(record.sourceValues) ?? NO_CITATION;
		return {
			sourceUrl: record.landingPageUrl,
			publicationIdentifier: record.identifier,
			title: record.title,
			authors: record.creators,
			abstract: record.abstract,
			abstractVariants: record.abstractVariants,
			publisher: record.publisher,
			types: record.types,
			issn: record.sourceValues.find((v) => isIssn(v)) ?? null,
			seriesName: citation.seriesName,
			seriesNumber: citation.seriesNumber,
			issueNumber: citation.issueNumber,
			pages: citation.pages,
			citationUnread: citation.unread,
			publicationDate: record.date,
			landingPageUrl: record.landingPageUrl,
			pdfUrl: null,
			detailFetched: false,
			raw: { sourceValues: record.sourceValues },
		};
	});
}

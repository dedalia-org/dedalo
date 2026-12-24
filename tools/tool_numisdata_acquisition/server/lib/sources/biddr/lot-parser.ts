import { type HtmlSelection, loadHtml } from '../../../../../../src/core/harvest/html_selection.ts';
import type { ExtractedImage, ExtractedLot } from '../../domain/lot.ts';
import {
	cleanMultilineText,
	cleanText,
	extractDenomination,
	extractDiameter,
	extractMaterial,
	extractRulerAndDate,
	extractWeight,
	parsePrice,
	parsePriceRange,
	textWithLineBreaks,
} from '../../extraction/parser-utils.ts';

/**
 * "biddr.com - <auction>, lot 12. " ahead of a lot page's own title. The retired pattern had
 * `-\s*.*?`: two quantifiers over the same whitespace, O(n²) per the ReDoS checker (RCX-142).
 * `.*?` alone covers that whitespace - identical on the input it sees, which cleanText already
 * reduced to single spaces (no line terminator for `\s*` to take that `.` could not).
 */
export const BIDDR_TITLE_PREFIX = /^biddr\.com\s*-.*?,\s*lot\s*\d+\.\s*/i;

/**
 * Longest text a bidding-block LABEL ("Estimate") may have, whitespace included: a label is a
 * word in a span, indented in the page source at most; anything longer is a block, never the
 * label (html_selection.ts findWhereText reads only texts this short, which keeps the search
 * linear).
 */
const LABEL_TEXT_MAX_CHARS = 256;

/**
 * The first element, in document order, among the descendants of `blocks` whose text passes a
 * CONTAINS-style `test` (one that a text passes whenever a part of it does). Such a test is
 * monotone — an element failing it has no descendant passing it — so the first match in
 * document order is always a CHILD of a block: each child's text is read once, never a
 * descendant's again. `blocks` must be outermost (see its caller).
 */
function firstChildWhoseText(
	blocks: HtmlSelection,
	test: (text: string) => boolean,
): HtmlSelection {
	const children = blocks.children();
	for (let index = 0; index < children.length; index += 1) {
		const child = children.eq(index);
		if (test(child.text())) return child;
	}
	return children.eq(-1);
}

function absoluteUrl(href: string | undefined | null, base: string): string | null {
	if (!href) return null;
	try {
		return new URL(href, base).toString();
	} catch {
		// swallow:probe invalid relative or base URL yields null
		return null;
	}
}

/** A listing card's title starts "Lot N. ..." - matched anywhere in the leading text rather than
 * anchored to position 0. */
function parseLotNumberAndTitle(rawTitle: string | null): {
	lotNumber: string | null;
	title: string | null;
} {
	if (!rawTitle) return { lotNumber: null, title: null };
	const match = rawTitle.match(/\blot\s+(\d+)\.\s*/i);
	const lotNumber = match?.[1];
	if (!match || lotNumber === undefined) return { lotNumber: null, title: cleanText(rawTitle) };
	const title = rawTitle.slice((match.index ?? 0) + match[0].length).trim();
	return { lotNumber, title: cleanText(title) };
}

/**
 * A listing card's `.lot-image` block carries both a thumbnail (`<img>`, the `.l.jpg` downsized
 * variant) and a full-resolution PhotoSwipe lightbox link (`<a data-pswp-width>`, plain `.jpg`).
 * Prefers the full-resolution link so an image is never downgraded needlessly.
 */
function extractCardImage($card: HtmlSelection, sourceUrl: string): ExtractedImage | null {
	const fullLink = $card.find('.lot-image a[data-pswp-width]').first();
	if (fullLink.length > 0) {
		const abs = absoluteUrl(fullLink.attr('href'), sourceUrl);
		if (abs) {
			return {
				sourceUrl: abs,
				order: 0,
				width: Number.parseInt(fullLink.attr('data-pswp-width') ?? '', 10) || null,
				height: Number.parseInt(fullLink.attr('data-pswp-height') ?? '', 10) || null,
			};
		}
	}
	// Fallback to the thumbnail if the full-resolution link is ever absent.
	const abs = absoluteUrl($card.find('.lot-image img').first().attr('src'), sourceUrl);
	return abs ? { sourceUrl: abs, order: 0, width: null, height: null } : null;
}

/**
 * Per-card extraction for one `.catalog-lot` block - shared between a normal listing
 * (parseLotListing) and search results (parseSearchResultLots). `categoryOverride` lets search
 * results attach the lot's real originating auction into `category`; null for a normal listing.
 */
function parseLotCard(
	container: HtmlSelection,
	sourceUrl: string,
	categoryOverride: string | null = null,
): ExtractedLot | null {
	const $card = container.find('.catalog-lot').first();
	const idAttr = container.attr('id') ?? '';
	const lotIdentifier = idAttr.replace(/^lot/, '');
	if (!lotIdentifier) return null;

	const linkHref =
		$card.find('.lot-description a').first().attr('href') ??
		$card.find('.lot-image a').first().attr('href');
	const lotUrl = absoluteUrl(linkHref, sourceUrl);

	const rawTitle = cleanMultilineText(textWithLineBreaks($card.find('.lot-description a').first()));
	const { lotNumber, title } = parseLotNumberAndTitle(rawTitle);

	const image = extractCardImage($card, sourceUrl);
	const images: ExtractedImage[] = image ? [image] : [];

	const priceLabel = cleanText($card.find('.lot-price').first().children().first().text());
	const priceValueText = cleanText($card.find('.lot-price').first().children().eq(1).text());
	const parsedPrice = parsePrice(priceValueText);

	let startingPrice: number | null = null;
	let realizedPrice: number | null = null;
	let currency: string | null = null;
	if (parsedPrice) {
		currency = parsedPrice.currency;
		if (priceLabel && /realized/i.test(priceLabel)) {
			realizedPrice = parsedPrice.amount;
		} else {
			startingPrice = parsedPrice.amount;
		}
	}

	const { ruler, datePeriod } = extractRulerAndDate(title);

	return {
		sourceUrl: lotUrl,
		lotIdentifier,
		lotNumber,
		title,
		description: rawTitle,
		descriptionHtml: null,
		category: categoryOverride,
		estimateLow: null,
		estimateHigh: null,
		startingPrice,
		realizedPrice,
		currency,
		weight: extractWeight(rawTitle),
		diameter: extractDiameter(rawTitle),
		material: extractMaterial(rawTitle),
		mint: null,
		ruler,
		denomination: extractDenomination(rawTitle ?? title),
		datePeriod,
		condition: null,
		referenceNumber: null,
		detailFetched: false,
		images,
		raw: {},
	};
}

/**
 * Extracts lot cards from a Biddr catalogue listing page (`.catalog-lot` blocks). Listing cards
 * carry a truncated description, one thumbnail image, and a single price field whose label
 * ("Starting price" vs "Price realized") tells us the auction's state.
 */
export function parseLotListing(html: string, sourceUrl: string): ExtractedLot[] {
	const $ = loadHtml(html);
	const lots: ExtractedLot[] = [];

	// Outermost: a lot container nested inside another (a grid inside a card) is not a second
	// lot, and parsing it would re-walk the same subtree once per enclosing lot (RCY-016).
	$(".catalog-grid > [id^='lot']")
		.outermost()
		.each((_, el) => {
			const lot = parseLotCard($(el), sourceUrl);
			if (lot) lots.push(lot);
		});

	return lots;
}

/**
 * Extracts lot cards from a Biddr search-results page. Same card markup as a normal listing, but
 * results are grouped by originating auction via sibling `.search-divider` blocks - walks
 * `.catalog-grid`'s children in order, tracking the most recent divider's label and attaching it
 * to every lot card until the next divider.
 */
export function parseSearchResultLots(html: string, sourceUrl: string): ExtractedLot[] {
	const $ = loadHtml(html);
	const lots: ExtractedLot[] = [];
	let currentGroup: string | null = null;

	$('.catalog-grid')
		.first()
		.children()
		.each((_, el) => {
			const node = $(el);
			const divider = node.find('.search-divider').first();
			if (divider.length > 0) {
				const heading = divider.find('h2.h4').first().clone();
				heading.find('div').remove();
				currentGroup = cleanText(heading.text());
				return;
			}

			const idAttr = node.attr('id') ?? '';
			if (!idAttr.startsWith('lot')) return;
			const lot = parseLotCard(node, sourceUrl, currentGroup);
			if (lot) lots.push(lot);
		});

	return lots;
}

/**
 * Extracts full detail for a single lot from its dedicated page (`?a=...&l=...`) - the untruncated
 * description and full image carousel, so the numismatic-field heuristics re-run against complete
 * text.
 */
export function parseLotDetail(html: string, sourceUrl: string): ExtractedLot | null {
	const $ = loadHtml(html);

	const lotIdMatch = sourceUrl.match(/[?&]l=(\d+)/);
	const lotIdentifier = lotIdMatch?.[1] ?? null;
	if (!lotIdentifier) return null;

	const lotNumberText = cleanText($('.lot-navigation h2').first().text());
	const lotNumber = lotNumberText ? (lotNumberText.match(/(\d+)/)?.[1] ?? null) : null;

	const titleText = cleanText($('title').text());
	const title = titleText ? cleanText(titleText.replace(BIDDR_TITLE_PREFIX, '')) : null;

	const $description = $('.lot-details .lot-description').first().clone();
	$description.find('.truncatable-expand').remove();
	const descriptionHtml = $description.html();
	const description = cleanMultilineText(textWithLineBreaks($description));

	const images: ExtractedImage[] = [];
	$('.single-lot .carousel-item a[data-pswp-width]').each((i, el) => {
		const href = $(el).attr('href');
		const abs = absoluteUrl(href, sourceUrl);
		if (abs) {
			images.push({
				sourceUrl: abs,
				order: i,
				width: Number.parseInt($(el).attr('data-pswp-width') ?? '', 10) || null,
				height: Number.parseInt($(el).attr('data-pswp-height') ?? '', 10) || null,
			});
		}
	});

	// A price is normally <b><span class="highlight-u">...</span></b>, but a "pre-bidding" lot
	// renders a plain <b>15 EUR</b> with no .highlight-u - matching either selector finds the right
	// text either way, since .find() returns the outer <b> first regardless.
	const startingPriceText = cleanText(
		$('.lot-bidding-info-starting-price').find('.highlight-u, b').first().text(),
	);
	const startingPrice = parsePrice(startingPriceText)?.amount ?? null;

	// The bidding block's labels are found in ONE pass each (RCY-016): the retired
	// `.find('*').filter(text)` re-read every element's whole text once per ancestor — 32 KB of
	// nested tags held the serving loop ~4 s, 128 KB ~190 s.
	const biddingBlocks = $('.lot-bidding').outermost();
	const estimateLabel = biddingBlocks.findWhereText(
		(text) => /^Estimate$/i.test(text.trim()),
		LABEL_TEXT_MAX_CHARS,
	);
	const estimateText = cleanText(
		estimateLabel.first().parent().find('.highlight-u, b').first().text(),
	);
	const estimateRange = parsePriceRange(estimateText);

	const realizedLabel = firstChildWhoseText(biddingBlocks, (text) => /price realized/i.test(text));
	const realizedText = cleanText(
		realizedLabel.first().closest('.hstack').find('.highlight-u, b').last().text(),
	);
	const realizedPrice = parsePrice(realizedText)?.amount ?? null;

	const currency =
		parsePrice(startingPriceText)?.currency ??
		estimateRange?.currency ??
		parsePrice(realizedText)?.currency ??
		null;

	const { ruler, datePeriod } = extractRulerAndDate(title ?? description);

	return {
		sourceUrl,
		lotIdentifier,
		lotNumber,
		title,
		description,
		descriptionHtml: descriptionHtml ?? null,
		category: null,
		estimateLow: estimateRange?.low ?? null,
		estimateHigh: estimateRange?.high ?? null,
		startingPrice,
		realizedPrice,
		currency,
		weight: extractWeight(description),
		diameter: extractDiameter(description),
		material: extractMaterial(description),
		mint: null,
		ruler,
		denomination: extractDenomination(description ?? title),
		datePeriod,
		condition: null,
		referenceNumber: null,
		detailFetched: true,
		images,
		raw: {},
	};
}

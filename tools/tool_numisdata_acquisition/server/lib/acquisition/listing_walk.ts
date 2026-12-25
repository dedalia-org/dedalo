import type { AcquisitionProgress, MultiPageAcquisition, RawSource } from '../sources/types.ts';

/** Most listing pages one preview reads; the rest are counted in `pagesLeftOut`. */
const MAX_PAGES = 50;

/** How one site numbers its listing pages, and how one of them is fetched and read. */
interface ListingSite {
	/** The query parameter that names a page (`page`, `p`). */
	readonly pageParam: string;
	fetchPage(url: string, onWait: (ms: number, origin: string) => void): Promise<RawSource>;
	/** The number of pages the first page says the listing has. */
	totalPages(html: string): number;
	/** Refuse a first page that is no listing at all. */
	assertListing?(html: string): void;
}

/**
 * Page `page` of the listing at `url`; the first one is the listing's own address, with no number.
 */
function listingPageUrl(url: string, pageParam: string, page: number): string {
	const address = new URL(url);
	if (address.searchParams.has(pageParam)) address.searchParams.delete(pageParam);
	if (page > 1) address.searchParams.set(pageParam, String(page));
	return address.toString();
}

/**
 * Every page of a listing, each fetched once, from page 1 - whichever page the pasted address is
 * of. An address copied from page 3 was taken for page 1: that page's lots were read twice, page 1's
 * never, and nothing said so (RDA-1458).
 */
export async function acquireListing(
	site: ListingSite,
	rawUrl: string,
	auctionIdentifier: string,
	onProgress?: AcquisitionProgress,
): Promise<MultiPageAcquisition> {
	const onWait = (ms: number, origin: string): void => {
		onProgress?.(0, 0, `Waiting ${Math.round(ms / 1000)}s for ${origin}`);
	};
	const first = await site.fetchPage(listingPageUrl(rawUrl, site.pageParam, 1), onWait);
	site.assertListing?.(first.html);

	const pages: RawSource[] = [first];
	const listedPages = site.totalPages(first.html);
	const totalPages = Math.min(listedPages, MAX_PAGES);
	onProgress?.(1, totalPages);

	for (let page = 2; page <= totalPages; page += 1) {
		const url = listingPageUrl(first.finalUrl, site.pageParam, page);
		pages.push(await site.fetchPage(url, onWait));
		onProgress?.(page, totalPages);
	}
	return { auctionIdentifier, pages, pagesLeftOut: listedPages - totalPages, method: 'http' };
}

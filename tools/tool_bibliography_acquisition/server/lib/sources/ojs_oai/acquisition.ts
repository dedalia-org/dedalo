import { trimEndChars } from '../../../../../../src/config/linear_text.ts';
import { DedaloError } from '../../../../../../src/core/errors/dedalo_error.ts';
import { harvestFetch } from '../../../../../../src/core/harvest/harvest.ts';
import { looksBlocked } from '../../acquisition/block-signals.ts';
import type {
	AcquisitionProgress,
	ArticleFailure,
	MultiPageAcquisition,
	RawSource,
} from '../types.ts';
import { failureBody } from './error_summary.ts';
import { extractArticleIds, extractDownloadUrl, extractGalleyViewUrl } from './parser.ts';

const METADATA_PREFIX = 'oai_dc';
/** Line terminators: what a regex `.` does not match. */
const LINE_TERMINATORS = '\n\r\u2028\u2029';

/** Index of the last line terminator of `text`, or -1. */
function lastLineTerminator(text: string): number {
	for (let index = text.length - 1; index >= 0; index -= 1) {
		if (LINE_TERMINATORS.includes(text.charAt(index))) return index;
	}
	return -1;
}

/** ASCII-only lower-casing — what a non-unicode `i` regex folds (no non-ASCII → ASCII). */
function asciiLower(text: string): string {
	return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** End of the ASCII digit run of `text` at `from`. */
function digitRunEnd(text: string, from: number): number {
	let index = from;
	while (index < text.length && text.charAt(index) >= '0' && text.charAt(index) <= '9') index += 1;
	return index;
}

const ARTICLE_VIEW = '/article/view/';

/**
 * The article id of a single-article URL: the retired
 * `match(/\/article\/view\/(\d+)(?:\/\d+)?(?:[/?#].*)?$/i)?.[1]`, linear (W3
 * ReDoS lint, G2 class: every `/article/view/` retried the `.*$` tail —
 * polynomial on a pasted URL repeating the segment). At each occurrence, left
 * to right: a digit run, then the end of the text or a `/ ? #` whose tail holds
 * no line terminator (the optional `/<digits>` is subsumed by the `/` case).
 */
export function articleIdOfUrl(rawUrl: string): string | null {
	const folded = asciiLower(rawUrl);
	const lastTerminator = lastLineTerminator(rawUrl);
	for (
		let at = folded.indexOf(ARTICLE_VIEW);
		at !== -1;
		at = folded.indexOf(ARTICLE_VIEW, at + 1)
	) {
		const idStart = at + ARTICLE_VIEW.length;
		const idEnd = digitRunEnd(rawUrl, idStart);
		if (idEnd === idStart) continue;
		const tailOk =
			idEnd === rawUrl.length || ('/?#'.includes(rawUrl.charAt(idEnd)) && lastTerminator <= idEnd);
		if (tailOk) return rawUrl.slice(idStart, idEnd);
	}
	return null;
}

const INDEX_PHP = '/index.php/';

/**
 * The `<site>/index.php/<journal>` prefix of a path: the retired
 * `match(/^(.*\/index\.php\/[^/]+)(?:\/.*)?$/i)?.[1]`, linear (W3 ReDoS lint).
 * The greedy `.*` picks the LAST `/index.php/` with no line terminator before
 * it; the journal runs to the next `/`, after which the tail holds none.
 */
export function ojsJournalPrefix(path: string): string | null {
	const folded = asciiLower(path);
	const lastTerminator = lastLineTerminator(path);
	const firstTerminator = firstLineTerminator(path);
	for (
		let at = folded.lastIndexOf(INDEX_PHP);
		at !== -1;
		at = at === 0 ? -1 : folded.lastIndexOf(INDEX_PHP, at - 1)
	) {
		if (at > firstTerminator) continue;
		const journalStart = at + INDEX_PHP.length;
		const slash = path.indexOf('/', journalStart);
		const journalEnd = slash === -1 ? path.length : slash;
		if (journalEnd === journalStart) continue;
		if (slash === -1 || lastTerminator < slash) return path.slice(0, journalEnd);
	}
	return null;
}

/** Index of the first line terminator of `text`, or its length. */
function firstLineTerminator(text: string): number {
	for (let index = 0; index < text.length; index += 1) {
		if (LINE_TERMINATORS.includes(text.charAt(index))) return index;
	}
	return text.length;
}
// A listing page's article links are UNBOUNDED input (review item G): one GetRecord fetch per
// article, each paced at least 3s apart by the harvesting door, so a pathological listing (every
// article a journal ever published, rather than one issue) would otherwise turn one preview into
// an hours-long job. Real issues run to a few dozen articles; this leaves wide headroom.
const MAX_ARTICLES = 200;

/** Whitespace the root check skips: the same class the former `\s` regex skipped, tested per char. */
const PROLOG_WHITESPACE = /\s/;
/** `[\s>/]`: a char that ends the root element name. */
const NAME_END = /[\s>/]/;
/** `[A-Za-z_]` / `[\w.-]`: the first / later chars of a namespace prefix. */
const PREFIX_START = /[A-Za-z_]/;
const PREFIX_CHAR = /[\w.-]/;

/** `OAI-PMH` + a name-ending char at `at` (-1: no candidate). */
function oaiPmhNameAt(body: string, at: number): boolean {
	return at !== -1 && body.startsWith('OAI-PMH', at) && NAME_END.test(body.charAt(at + 7));
}

/** Past a `[A-Za-z_][\w.-]*:` namespace prefix at `at`, or -1 when none starts there. */
function afterNamespacePrefix(body: string, at: number): number {
	if (!PREFIX_START.test(body.charAt(at))) return -1;
	let end = at + 1;
	while (end < body.length && PREFIX_CHAR.test(body.charAt(end))) end += 1;
	return body.charAt(end) === ':' ? end + 1 : -1;
}

/**
 * The root element name after `<` at `at`: the retired sticky
 * `/(?:[A-Za-z_][\w.-]*:)?OAI-PMH[\s>/]/y` (an optional namespace prefix — `oai:OAI-PMH`
 * is still the OAI-PMH root — then `OAI-PMH`, then a char that ends the name), as one
 * forward scan. The prefix run cannot hold `:`, so it is unique: the prefixed form or
 * the bare one, nothing to backtrack (W3 ReDoS lint: a sticky regex is checked
 * unanchored, and this one was not provable that way).
 */
export function isOaiPmhRootName(body: string, at: number): boolean {
	return oaiPmhNameAt(body, afterNamespacePrefix(body, at)) || oaiPmhNameAt(body, at);
}

/**
 * True when `body` starts with an `<OAI-PMH` root: only a BOM, whitespace, an XML declaration or
 * processing instructions (OJS sends an `<?xml-stylesheet?>`) and comments may precede it.
 *
 * A LINEAR scan (one forward pass, each `indexOf` starting past the previous token), never a
 * regex over the prolog: the former `(?:<\?[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*)*` backtracked
 * exponentially on an unterminated run (`'<?a?>'.repeat(24) + 'X'` took 45ms and doubled per two
 * more), and the body comes from ANY public OAI host - one response could stall the single Bun
 * process. A DOCTYPE is not admitted (the former regex did not admit one either).
 */
function startsWithOaiPmhRoot(body: string): boolean {
	let index = body.charCodeAt(0) === 0xfeff ? 1 : 0;
	for (;;) {
		while (index < body.length && PROLOG_WHITESPACE.test(body.charAt(index))) index += 1;
		if (body.startsWith('<?', index)) {
			const end = body.indexOf('?>', index + 2);
			if (end === -1) return false;
			index = end + 2;
			continue;
		}
		if (body.startsWith('<!--', index)) {
			const end = body.indexOf('-->', index + 4);
			if (end === -1) return false;
			index = end + 3;
			continue;
		}
		if (body.charAt(index) !== '<') return false;
		return isOaiPmhRootName(body, index + 1);
	}
}

/**
 * True when a response IS an OAI-PMH document: a non-HTML content type and an `<OAI-PMH` root.
 * Such a body is never a bot wall - its text is the journal's own metadata, where the weak
 * block words ("forbidden", "access denied", "captcha") are ordinary article vocabulary
 * ("The Forbidden City").
 */
export function isOaiPmhDocument(body: string, contentType: string | null): boolean {
	if (contentType !== null && /html/i.test(contentType)) return false;
	return startsWithOaiPmhRoot(body);
}

/**
 * One GET through the harvesting door - OAI-PMH is spoken by many independent
 * hosts (hosts:'public'), still https-only (requireHttps), same as the
 * deleted url-safety.ts enforced. harvestFetch returns a non-2xx rather than
 * throwing, so that half of the old fetchPublicPage contract is reproduced
 * here explicitly.
 */
async function fetchOaiPage(
	url: string,
	onWait?: (ms: number, origin: string) => void,
): Promise<RawSource> {
	const response = await harvestFetch({
		url,
		hosts: 'public',
		requireHttps: true,
		headers: { Accept: 'text/xml,application/xml,text/html,application/xhtml+xml' },
		onWait,
	});
	if (!response.ok) {
		throw new DedaloError('external.http_status', {
			coordinates: { source: 'ojs_oai', url, status: response.status },
		});
	}
	const html = response.text();
	// A Cloudflare/CAPTCHA interstitial is commonly served as a plain 2xx - mainly a landing-page
	// risk here (confirmed live: some OJS hosts block it), so response.ok alone does not mean "this
	// is the real page" (review item: "block-signals.ts is never imported"). The cf-mitigated header
	// is a challenge on any response; the body heuristic runs only on a response that is NOT a
	// well-formed OAI-PMH document - real OAI XML is never a bot wall, and its article text would
	// trip the weak patterns.
	const blocked =
		Boolean(response.headers['cf-mitigated']) ||
		(!isOaiPmhDocument(html, response.contentType) && looksBlocked(html));
	if (blocked) {
		throw new DedaloError('external.protocol', {
			coordinates: { source: 'ojs_oai', url, cf_mitigated: response.headers['cf-mitigated'] ?? '' },
		});
	}
	return {
		html,
		finalUrl: response.url,
		httpStatus: response.status,
		contentType: response.contentType,
	};
}

/**
 * Normalizes whatever URL the user pasted to the journal's real OAI-PMH base URL - either the OAI
 * base URL itself (ends "/oai"), or a normal OJS URL, from which it's derived via OJS's own
 * "<site>/index.php/<journal>/..." convention.
 */
export function deriveOaiBaseUrl(rawUrl: string): string | null {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		// swallow:probe unparseable URL yields no OAI base URL
		return null;
	}
	const trimmedPath = trimEndChars(url.pathname, '/');
	if (/\/oai$/i.test(trimmedPath)) {
		return `${url.origin}${trimmedPath}`;
	}
	const journalPrefix = ojsJournalPrefix(trimmedPath);
	if (journalPrefix !== null) {
		return `${url.origin}${journalPrefix}/oai`;
	}
	return null;
}

export function oaiSeriesIdentifier(rawUrl: string): string | null {
	return deriveOaiBaseUrl(rawUrl);
}

/** Refuse a bare OAI-PMH address: it answers a protocol, no page with article links (RDA-767). */
function assertListingUrl(rawUrl: string): void {
	if (!/\/oai$/i.test(trimEndChars(new URL(rawUrl).pathname, '/'))) return;
	throw new DedaloError('request.invalid_options', {
		message: `preview_url: a bare OAI-PMH address lists no articles (${rawUrl}).`,
		publicMessage:
			"This is the journal's OAI-PMH address: it lists no articles to choose from. Paste the journal's homepage, an issue page or one article page.",
	});
}

/** The numeric article id when `rawUrl` is itself a single-article page, else null. */
function singleArticleId(rawUrl: string): string | null {
	return articleIdOfUrl(rawUrl);
}

/** OAI identifiers are "oai:<repository-id>:article/<id>" - the repository id is per-install (every
 * one checked this session happened to be the PKP default, "ojs.pkp.sfu.ca", but nothing about the
 * protocol guarantees that), so it's read from a real Identify call rather than assumed. */
async function repositoryId(baseUrl: string): Promise<string> {
	const identify = await fetchOaiPage(`${baseUrl}?verb=Identify`);
	const match = identify.html.match(/<repositoryIdentifier>([^<]+)<\/repositoryIdentifier>/);
	if (!match) {
		throw new DedaloError('external.protocol', {
			coordinates: { source: 'ojs_oai', baseUrl },
		});
	}
	return match[1]?.trim() ?? '';
}

function extractOaiErrorMessage(xml: string): string | null {
	const match = xml.match(/<error code="([^"]*)">([^<]*)<\/error>/);
	if (!match) return null;
	return `OAI-PMH error (${match[1]}): ${(match[2] ?? '').trim() || 'no message'}`;
}

/**
 * Resolves ONE bounded, structured set of articles from the pasted URL - never a whole journal's
 * history. Either the URL names a single article directly, or it's a listing page (a journal
 * homepage showing its current issue, an issue page, a search result, ...) that gets scanned for
 * real `article/view/<id>` links, the same way the coin tool scrapes one auction's lot listing
 * rather than an auction house's entire history. Each discovered article is then fetched
 * individually via OAI-PMH GetRecord, for the same reliable oai_dc metadata ListRecords gave.
 */
export async function acquireArticleSet(
	rawUrl: string,
	onProgress?: AcquisitionProgress,
): Promise<MultiPageAcquisition> {
	const baseUrl = deriveOaiBaseUrl(rawUrl);
	if (!baseUrl) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: "Could not determine this journal's OAI-PMH endpoint from the given URL.",
		});
	}

	const onWait = (ms: number, origin: string): void => {
		onProgress?.(0, 0, `Waiting ${Math.round(ms / 1000)}s for ${origin}`);
	};

	let articleIds: string[];
	let truncatedCount = 0;
	const singleId = singleArticleId(rawUrl);
	if (singleId !== null) {
		articleIds = [singleId];
	} else {
		assertListingUrl(rawUrl);
		const listing = await fetchOaiPage(rawUrl, onWait);
		const found = extractArticleIds(listing.html);
		if (found.length === 0) {
			throw new DedaloError('resource.not_found', {
				publicMessage:
					'No article links found at this URL - paste a journal homepage, an issue page, or a single article URL.',
			});
		}
		articleIds = found.slice(0, MAX_ARTICLES);
		truncatedCount = found.length - articleIds.length;
	}

	const repoId = await repositoryId(baseUrl);

	const pages: RawSource[] = [];
	// One article's metadata failing to resolve doesn't sink the whole bounded batch - same
	// reasoning as the coin tool's per-lot best-effort steps. But the reason is kept (never a
	// silent count): each failure carries its whole error wire body (failureBody),
	// same as a per-item result elsewhere, so the operator can tell a transient refusal from a
	// real idDoesNotExist for a SPECIFIC article instead of just seeing "3 failed".
	const failures: ArticleFailure[] = [];
	for (let i = 0; i < articleIds.length; i++) {
		const identifier = `oai:${repoId}:article/${articleIds[i]}`;
		const requestUrl = `${baseUrl}?verb=GetRecord&identifier=${encodeURIComponent(identifier)}&metadataPrefix=${METADATA_PREFIX}`;
		try {
			const raw = await fetchOaiPage(requestUrl, (ms, origin) =>
				onProgress?.(i + 1, articleIds.length, `Waiting ${Math.round(ms / 1000)}s for ${origin}`),
			);
			const oaiError = extractOaiErrorMessage(raw.html);
			if (oaiError) {
				// `resource.not_found` (public disclosure), not `external.protocol`: this failure is
				// reported per-article into `failures` (an ok:true result field a cataloguer
				// reads), so the REAL OAI-PMH reason must reach it - an operator-disclosure code would
				// have the converter replace it with a generic sentence before it got that far.
				throw new DedaloError('resource.not_found', {
					publicMessage: oaiError,
					coordinates: { source: 'ojs_oai', identifier },
				});
			}
			pages.push(raw);
		} catch (error) {
			const article_id = articleIds[i] ?? '';
			failures.push({ article_id, error: failureBody(error, article_id) });
		}
		onProgress?.(i + 1, articleIds.length);
	}

	if (pages.length === 0) {
		throw new DedaloError('resource.not_found', {
			publicMessage: `Could not resolve metadata for any of the ${articleIds.length} article(s) found.`,
			coordinates: { source: 'ojs_oai', baseUrl },
		});
	}

	return {
		seriesIdentifier: baseUrl,
		pages,
		truncatedBy: truncatedCount > 0 ? truncatedCount : undefined,
		failures: failures.length > 0 ? failures : undefined,
	};
}

/**
 * Resolves the real downloadable PDF URL for one publication - a two-hop scrape (landing page ->
 * galley view page -> real file), since OAI-PMH data alone never carries it. Returns null when a
 * fetched page simply has no PDF galley link; a page that cannot be FETCHED at all (blocked,
 * unreachable) throws instead - the caller (index.ts's resolvePublicationPdfUrl) is the one that
 * turns that into a best-effort null.
 */
export async function resolvePdfUrl(landingPageUrl: string): Promise<string | null> {
	const landing = await fetchOaiPage(landingPageUrl);
	const galleyUrl = extractGalleyViewUrl(landing.html, landing.finalUrl);
	if (!galleyUrl) return null;

	const galleyPage = await fetchOaiPage(galleyUrl);
	return extractDownloadUrl(galleyPage.html, galleyPage.finalUrl);
}

/**
 * Highlight extraction over published text: given a transcription and the words a
 * client searched for, return the passages around each hit, `<mark>`-tagged, and
 * locate each hit within Dédalo's inline markers.
 *
 * Everything here operates on two pieces of hostile-by-assumption input — a text
 * that can be a book-length transcription, and terms typed by an anonymous caller —
 * so the module is written around BOUNDS rather than around features. All three
 * come from constants.ts and multiply into the cost of one request:
 *
 *   - MAX_SCAN_LENGTH caps the text actually scanned (the first 1 MB) — for the passages
 *     cut HERE; the AV doors' timeline (utils/timecode) walks the whole transcription, bounded
 *     there per character of text instead (RCZ-193);
 *   - MAX_REQUEST_SCAN_CHARS caps the text ONE REQUEST scans over all its rows, tapes and /batch
 *     sub-queries (SEC7-183, RDA-420): taken here, from the request's own budget scope, so no
 *     caller can leave it out. Each text counts once, however many words it is searched for;
 *   - MAX_FRAGMENT_TERMS caps how many separate regex passes that text gets;
 *   - MAX_TERM_LENGTH rejects a term no human would type.
 *
 * Take any of them away and a single cheap GET buys an arbitrary amount of CPU.
 * The terms themselves are regex-ESCAPED before use (utils/regex): they are data to
 * be found literally, never a pattern the caller gets to author.
 *
 * The markers this module reads are Dédalo's, written inline into the published
 * text by the diffusion process: `[page-n-N]` marks the start of a printed page.
 * It does not delimit a region, it only ANNOUNCES one, which is why the lookup below
 * scans forward and keeps the last marker at or before the position of interest.
 * Timecodes (`[TC_…_TC]`) are read by utils/timecode.ts, which owns the timeline.
 */

import { MAX_FRAGMENT_TERMS, MAX_SCAN_LENGTH, MAX_TERM_LENGTH, PAGE_TAG_PATTERN } from '../constants';
import { ValidationError } from '../errors';
import { takeScanChars } from '../security/request-budget';
import { booleanTerms } from './fulltext-query';
import { escapeRegExp } from './regex';
import type { VisibleText } from './visible-text';
import { escapeHtmlText, visibleText } from './visible-text';
import { wholeWordPattern } from './whole-word';

/**
 * `text` is an HTML fragment whose only tag is `<mark>`: the published markup removed, `&`, `<`, `>`
 * escaped (utils/visible-text). `position` is the hit; `start`/`end` bound the excerpt it was cut from
 * (source offsets).
 */
export interface RawFragment {
  text: string;
  position: number;
  start: number;
  end: number;
}

// Splits a terms string into bounded search words. Extra words beyond
// MAX_FRAGMENT_TERMS are ignored; oversized words are rejected because they
// indicate abuse rather than a real search.
//
// The two bounds fail differently on purpose: too MANY words is a plausible thing
// for an honest client to send, so the surplus is dropped silently; a single
// 64+-character "word" is not, so it is a 400.
/** One word to look for and the most hits to return for it. */
export interface WordQuota {
  readonly word: string;
  readonly max: number;
  /** How a result preview looks for it: a whole word, or `word*`. Absent: literal text, inside words too. */
  readonly whole?: 'word' | 'prefix';
}

/** Case-insensitive deduplication preserving first occurrence and order (SEC7-183). */
function dedupeTerms<T>(terms: T[], keyOf: (term: T) => string): T[] {
  const seen = new Set<string>();
  return terms.filter(term => {
    const key = keyOf(term).toLowerCase();
    return !seen.has(key) && seen.add(key);
  });
}

export function splitTerms(terms: string): string[] {
  const words = terms.split(/\s+/).filter(Boolean);

  for (const word of words) {
    if (word.length > MAX_TERM_LENGTH) {
      throw new ValidationError(`Search term too long (max ${MAX_TERM_LENGTH} characters): "${word.slice(0, 32)}..."`);
    }
  }

  return dedupeTerms(words, word => word).slice(0, MAX_FRAGMENT_TERMS);
}

/**
 * Extracts highlighted context fragments around each term occurrence.
 * Terms are regex-escaped (matched literally) and the scanned text is capped
 * at MAX_SCAN_LENGTH to bound CPU on very large transcriptions.
 *
 * Two properties callers depend on:
 *
 * - `position` is an offset into the ORIGINAL text, not into the returned excerpt
 *   and not into the truncated scan window. That holds because the window is a
 *   PREFIX of the text, so offsets coincide — which is what lets search.service
 *   feed these positions straight back to pageAtPosition (and `start`/`end` to
 *   utils/timecode fragmentWindow)
 *   against the full text.
 * - Results are grouped by term, in term order, then by occurrence — they are NOT
 *   sorted by position, and two terms that hit near each other yield two
 *   overlapping fragments rather than one merged passage.
 */
export function extractFragments(
  text: string,
  terms: string,
  maxChars: number,
  maxOccurrences: number,
  onTruncated?: () => void,
): RawFragment[] {
  return fragmentsByWord(text, quotasOf(splitTerms(terms), maxOccurrences), maxChars, onTruncated).flat();
}

/**
 * The words a RESULT PREVIEW highlights: the words `q` searches for — its boolean operators
 * read, not looked for (utils/fulltext-query); an excluded word is no word of a hit, a quoted
 * phrase is one — under the same caps as splitTerms, except that a word over MAX_TERM_LENGTH is SKIPPED instead of refused (RCX-266).
 *
 * The difference is whose question it is. On the fragment endpoints the terms ARE the
 * request, so an absurd one is a 400. In a fulltext search the request is `q` — already
 * validated (max 512) and already answered by MATCH — and highlighting is decoration on
 * the rows it returned: a URL, a DOI or an inventory number longer than 64 characters
 * used to turn a successful search into a 400, and only when rows matched. The bound
 * still holds (the word is never scanned); it simply no longer fails the answer.
 */
export function previewTerms(terms: string): PreviewTerm[] {
  const searched = booleanTerms(terms)
    .filter(({ text, excluded }) => !excluded && text.length <= MAX_TERM_LENGTH)
    .map(({ text, prefix }): PreviewTerm => ({ word: text, whole: prefix ? 'prefix' : 'word' }));
  return dedupeTerms(searched, ({ word, whole }) => `${whole} ${word}`).slice(0, MAX_FRAGMENT_TERMS);
}

/** A word a preview looks for, as the index matched it (utils/whole-word). */
export type PreviewTerm = Required<Pick<WordQuota, 'word' | 'whole'>>;

/** extractFragments for a result preview: an over-long word is skipped, never a 400. */
export function extractPreviewFragments(
  text: string,
  terms: string,
  maxChars: number,
  maxOccurrences: number,
  onTruncated?: () => void,
): RawFragment[] {
  const quotas = previewTerms(terms).map(term => ({ ...term, max: maxOccurrences }));
  return fragmentsByWord(text, quotas, maxChars, onTruncated).flat();
}

function quotasOf(words: readonly string[], max: number): WordQuota[] {
  return words.map(word => ({ word, max }));
}

/**
 * The hits of each word, in the order the words are given. `onTruncated` is told when the answer
 * may be missing hits: the text was not scanned to its end — its own cap (MAX_SCAN_LENGTH) or the
 * request's (takeScanChars) — while a word still had room. An empty answer over text nobody read
 * must not look like "no match" (RDA-459).
 */
export function fragmentsByWord(
  text: string,
  quotas: readonly WordQuota[],
  maxChars: number,
  onTruncated?: () => void,
): RawFragment[][] {
  // Text only: a decoded JSON cell is not a text to cut (an array's slice is an array, whose
  // `replace` threw — RCY-280). Callers pass the stored string; anything else has no passage.
  if (typeof text !== 'string' || quotas.every(({ max }) => max <= 0)) return quotas.map(() => []);
  const scanned = takeScanChars(Math.min(text.length, MAX_SCAN_LENGTH));
  // SEC7-185: matched on what the reader sees, so no entity is ever split and no published tag is served.
  const visible = visibleText(text.slice(0, scanned));
  const hits = quotas.map(quota => hitsOf(visible, quota, maxChars));
  if (scanned < text.length && hits.some((found, i) => found.length < quotas[i].max)) onTruncated?.();
  return hits;
}

/** `word` found as its quota says; literally, whatever its case, the spaces of a phrase match any white space of the text. */
function wordPattern({ word, whole }: WordQuota): RegExp {
  if (whole !== undefined) return wholeWordPattern(word, whole === 'prefix');
  return new RegExp(escapeRegExp(word).replaceAll(/\s+/g, '\\s+'), 'gi');
}

function hitsOf(visible: VisibleText, quota: WordQuota, maxChars: number): RawFragment[] {
  const regex = wordPattern(quota);
  const fragments: RawFragment[] = [];
  while (fragments.length < quota.max) {
    const match = regex.exec(visible.text);
    if (match === null) break;
    fragments.push(excerptAround(visible, match, quota, maxChars));
  }
  return fragments;
}

/**
 * The excerpt centred on one hit: half the budget of context each side, clamped to the text. The
 * ellipses then say, honestly, which side was cut. `position`, `start` and `end` are SOURCE offsets.
 */
function excerptAround(visible: VisibleText, hit: RegExpExecArray, quota: WordQuota, maxChars: number): RawFragment {
  const start = Math.max(0, Math.floor(hit.index - maxChars / 2));
  const end = Math.min(visible.text.length, Math.floor(hit.index + hit[0].length + maxChars / 2));
  const cutBefore = start > 0 ? '...' : '';
  const cutAfter = end < visible.text.length ? '...' : '';
  return {
    text: cutBefore + highlight(visible.text, start, end, quota) + cutAfter,
    position: visible.sourceStart(hit.index),
    start: visible.sourceStart(start),
    end: visible.sourceEnd(end),
  };
}

/** `text` from `start` to `end` as HTML text, every occurrence of the word in `<mark>`: the only tag it can hold. */
function highlight(text: string, start: number, end: number, quota: WordQuota): string {
  // A whole word is told by the character at each side of it, the excerpt's own edges included.
  const context = quota.whole === undefined ? 0 : 2;
  const from = Math.max(0, start - context);
  let out = '';
  let cursor = start;
  for (const hit of text.slice(from, end + context).matchAll(wordPattern(quota))) {
    const at = from + hit.index;
    if (at < start || at + hit[0].length > end) continue;
    out += `${escapeHtmlText(text.slice(cursor, at))}<mark>${escapeHtmlText(hit[0])}</mark>`;
    cursor = at + hit[0].length;
  }
  return out + escapeHtmlText(text.slice(cursor, end));
}

/**
 * Returns the last [page-n-X] tag before the given position, if any.
 *
 * `undefined` (not 0) when the position precedes every marker, or the text carries
 * none at all — a text with no page markers is normal, and reporting "page 0" would
 * be a fact the source never asserted.
 */
export function pageAtPosition(text: string, position: number): number | undefined {
  return pagesAtPositions(text, [position])[0];
}

/** The longest `[page-n-N]` marker the lookup reads past a position (a page number of ≤ 22 digits). */
const PAGE_MARKER_MAX_CHARS = 32;

/**
 * pageAtPosition for many positions in ONE pass (RCY-281): the markers are collected once,
 * from the text UP TO the last position (plus one marker's length) — never past it, so the
 * cost is the scanned prefix every fragment position lies in (MAX_SCAN_LENGTH), not the whole
 * text. A lookup per fragment used to walk the WHOLE text to its end when no marker followed
 * the hit: up to 100 full scans of an uncapped text per request. Each position is then a
 * binary search over the markers.
 */
export function pagesAtPositions(text: string, positions: readonly number[]): (number | undefined)[] {
  const markers = pageMarkersUpTo(text, Math.max(-1, ...positions));
  return positions.map(position => lastPageAtOrBefore(markers, position));
}

/** Every `[page-n-N]` marker that STARTS at or before `last`, in text order. */
function pageMarkersUpTo(text: string, last: number): { index: number; page: number }[] {
  if (last < 0) return [];
  // Rebuilt from `.source`: a shared /g regex carries a mutable `lastIndex` between callers.
  const pattern = new RegExp(PAGE_TAG_PATTERN.source, 'g');
  const markers: { index: number; page: number }[] = [];
  const scanned = text.slice(0, last + PAGE_MARKER_MAX_CHARS);
  pageScanObserver?.(scanned.length);
  for (const match of scanned.matchAll(pattern)) {
    if (match.index > last) break;
    markers.push({ index: match.index, page: parseInt(match[1], 10) });
  }
  return markers;
}

/**
 * TEST SEAM (review 2026-12-11): told the characters each page-marker scan reads. The RCY-281
 * gate counts scans and scanned characters through it instead of timing a 30 MB lookup.
 * `null` (the default) in production: no cost.
 */
let pageScanObserver: ((scannedChars: number) => void) | null = null;
export function __observePageScan(observer: ((scannedChars: number) => void) | null): void {
  pageScanObserver = observer;
}

/** Markers announce what FOLLOWS them: the page of the last one at or before `position`. */
function lastPageAtOrBefore(markers: readonly { index: number; page: number }[], position: number): number | undefined {
  let lo = 0;
  let hi = markers.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (markers[mid].index <= position) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? undefined : markers[lo - 1].page;
}

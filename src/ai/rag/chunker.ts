import { createHash } from 'node:crypto';
import { isRegexWhitespace, trimEndRegexWhitespace } from '../../config/linear_text.ts';
import { readNumber, readString } from '../../config/readers.ts';
import { scanMarks } from '../../core/resolve/tr_mark_scan.ts';
import { deleteMarks, PAGE_SHAPE } from '../../core/resolve/tr_marks.ts';
import { CHUNK_TOKENS_CEILING } from '../bounds.ts';

/**
 * Structure-aware SEMANTIC chunking — faithful port of PHP rag_chunker
 * (core/rag/class.rag_chunker.php), brought over from the reference
 * implementation `src/ai/rag2/src/chunker.ts` (Brick 1). Produces "solid"
 * chunks: each one coherent idea, aligned to the document structure, enriched
 * with a context header, and linked to its parent section for small-to-big
 * retrieval.
 *
 * Pipeline:
 *  1. STRUCTURE PARSE — hard boundaries: headings / page markers / the component
 *     sections of a composite document. A chunk NEVER crosses one. A timecode mark
 *     is a SOFT boundary: consecutive marks are regrouped until the piece reaches
 *     min_tokens (a transcriber writes one every ~15 s), and the merged piece spans
 *     the first mark's tcIn to the last one's tcOut.
 *  2. SEMANTIC SEGMENTATION — soft boundaries: embed consecutive sentences and
 *     break where adjacent cosine distance exceeds a percentile threshold.
 *     Degrades to structural-only when no embedder is injected.
 *  3. PACK + DOUBLE-MERGE — pack toward max_tokens with a min_tokens floor that
 *     absorbs orphan trailing segments.
 *  4. CONTEXTUAL ENRICHMENT — prepend "{title › heading}" to the EMBEDDED text
 *     only (raw source_text stays clean for citation).
 *  5. SMALL-TO-BIG — each chunk carries a parent_key (its structural section).
 *
 * The embedder is INJECTED so this is fully unit-testable without a live model.
 * source_hash = sha256(VERSION '|' embed_text) so a VERSION bump deliberately
 * re-embeds every chunk.
 */

/** Synchronous embedder signature for semantic segmentation. */
export type ChunkEmbedder = (texts: string[]) => number[][];

export type ChunkMode = 'auto' | 'short' | 'transcription' | 'long_document';
export type ChunkStrategy = 'structural' | 'structural_semantic';

export interface ChunkOpts {
	mode?: ChunkMode;
	strategy?: ChunkStrategy;
	maxTokens?: number;
	minTokens?: number;
	documentTitle?: string;
	mediaTipo?: string | null;
	/** Injected embedder for semantic boundaries. Omit for structural-only. */
	embedder?: ChunkEmbedder;
	/** Percentile 0..1 for the semantic breakpoint. Default 0.92. */
	breakpointThreshold?: number;
}

export interface ChunkMeta {
	heading?: string | null;
	page?: number | null;
	charStart?: number | null;
	tcIn?: string | null;
	tcOut?: string | null;
	mediaTipo?: string | null;
}

export interface Chunk {
	chunkIndex: number;
	text: string;
	embedText: string;
	sourceHash: string;
	tokenCount: number;
	sourceKind: string;
	parentKey: string | null;
	chunkMeta: ChunkMeta;
}

interface StructuralUnit {
	sourceKind: string;
	headingPath: string;
	parentKey: string | null;
	meta: ChunkMeta;
	text: string;
}

/**
 * Chunker algorithm version, mixed into source_hash. Bump when the
 * segmentation/enrichment logic changes so a re-index re-embeds every chunk.
 */
export const CHUNKER_VERSION = 'v3';
// v2: bounded chunks (RCX-031). v3: text before the first timecode, page tags in the
// engine's own form, short timecoded turns regrouped, text marks stripped (RDA-517/520/549/563).

/** The line that opens one component's text in a composite group document (embed_source.ts). */
export const COMPONENT_HEADER_PREFIX = '## ';

// Install-level chunking knobs (PHP rag catalog keys; per-component ontology
// properties.rag config still overrides via ChunkOpts).
const DEFAULT_MAX_TOKENS = readNumber('DEDALO_RAG_CHUNK_TOKENS');
const DEFAULT_MIN_TOKENS = readNumber('DEDALO_RAG_CHUNK_MIN_TOKENS');
const DEFAULT_BREAKPOINT = readNumber('DEDALO_RAG_SEMANTIC_BREAKPOINT_THRESHOLD');
const DEFAULT_STRATEGY: ChunkStrategy =
	readString('DEDALO_RAG_CHUNK_STRATEGY') === 'structural' ? 'structural' : 'structural_semantic';

const TC_DETECT = /\[TC_\d{1,2}:\d{1,2}:\d{1,2}(?:\.\d{1,3})?_TC\]/;
/** Every timecode mark (a document read in a mode that has no use for them). */
const TC_MARKS = new RegExp(TC_DETECT.source, 'g');

export function chunk(text: string, opts: ChunkOpts = {}): Chunk[] {
	const trimmed = text.trim();
	if (trimmed === '') return [];

	const strategy = opts.strategy ?? DEFAULT_STRATEGY;
	// A typed bound whatever the source (catalog key or ontology properties.rag):
	// every emitted chunk is at most this many tokens (RCX-031).
	const maxTokens = boundedChunkTokens(opts.maxTokens ?? DEFAULT_MAX_TOKENS);
	const minTokens = opts.minTokens ?? DEFAULT_MIN_TOKENS;
	const documentTitle = opts.documentTitle ?? '';
	const embedder = opts.embedder;
	const threshold = opts.breakpointThreshold ?? DEFAULT_BREAKPOINT;

	let mode: ChunkMode = opts.mode ?? 'auto';
	if (mode === 'auto') mode = detectMode(trimmed, maxTokens);

	const units =
		mode === 'transcription'
			? transcriptionDocumentUnits(trimmed, opts.mediaTipo ?? null, { maxTokens, minTokens })
			: parseDocumentUnits(trimmed.replace(TC_MARKS, ''));

	const chunks: Chunk[] = [];
	let index = 0;
	for (const unit of units) {
		const segments = segmentUnit(
			unit.text,
			strategy === 'structural_semantic' ? embedder : undefined,
			threshold,
		);
		const packed = packSegments(segments, maxTokens, minTokens);

		for (const pieceText of packed) {
			const raw = pieceText.trim();
			if (raw === '') continue;
			const embedText = buildEmbedText(documentTitle, unit.headingPath, raw);
			chunks.push({
				chunkIndex: index,
				text: raw,
				embedText,
				sourceHash: createHash('sha256').update(`${CHUNKER_VERSION}|${embedText}`).digest('hex'),
				tokenCount: estimateTokens(raw),
				sourceKind: unit.sourceKind,
				parentKey: unit.parentKey,
				chunkMeta: unit.meta,
			});
			index++;
		}
	}

	return chunks;
}

/** short | transcription | long_document */
export function detectMode(text: string, maxTokens: number): ChunkMode {
	if (TC_DETECT.test(text)) return 'transcription';
	if (estimateTokens(text) <= maxTokens) return 'short';
	return 'long_document';
}

/**
 * Split a document into structural units a chunk must not cross: heading
 * sections (carrying the heading path), with page markers recorded. Headings are
 * [h1]..[h6] line prefixes; paragraphs are blank-line-separated within a heading.
 */
export function parseDocumentUnits(text: string): StructuralUnit[] {
	const lines = text.split(/\r\n|\r|\n/u);
	const units: StructuralUnit[] = [];

	let currentHeadingPath: Array<string | undefined> = [];
	let currentPage: number | null = null;
	let buffer = '';
	let bufferCharStart = 0;
	let charCursor = 0;

	const flush = (): void => {
		const body = buffer.trim();
		if (body !== '') {
			const headingPath = currentHeadingPath.filter((s): s is string => !!s).join(' › ');
			units.push({
				sourceKind: 'text',
				headingPath,
				parentKey: headingPath !== '' ? md5(headingPath) : null,
				meta: {
					heading: currentHeadingPath[currentHeadingPath.length - 1] ?? null,
					page: currentPage,
					charStart: bufferCharStart,
				},
				text: body,
			});
		}
		buffer = '';
	};

	const appendLine = (line: string, lineLen: number, afterPageTag: boolean): void => {
		const hm = parseHeadingMarker(line);
		if (hm) {
			flush();
			const level = hm.level;
			currentHeadingPath = currentHeadingPath.slice(0, level - 1);
			currentHeadingPath[level - 1] = hm.heading.trim();
			bufferCharStart = charCursor + lineLen;
			return;
		}
		if (line.trim() === '') {
			if (!afterPageTag) buffer += '\n';
			return;
		}
		if (buffer.trim() === '') bufferCharStart = charCursor;
		buffer += `${line}\n`;
	};

	for (const line of lines) {
		const lineLen = [...line].length + 1; // + newline

		for (const piece of splitAtPageTags(line)) {
			// A page change ends the unit: text of page 3 is never cited as page 4.
			if (piece.page !== null) {
				flush();
				currentPage = piece.page;
			}
			appendLine(piece.text, lineLen, piece.page !== null);
		}
		charCursor += lineLen;
	}
	flush();

	if (units.length === 0) {
		units.push({
			sourceKind: 'text',
			headingPath: '',
			parentKey: null,
			meta: { heading: null, page: null, charStart: 0 },
			text: deleteMarks(text).trim(),
		});
	}

	return units.filter((unit) => unit.text !== '');
}

/**
 * One line cut at its page tags, in either stored form (`[page-n-7]`, or the PDF
 * extractor's `[page-n-7-7-data:[7]:data]`, core/media/pdf_page_tag.ts): the text
 * before the first tag (page null), then the text after each one with its page.
 */
function splitAtPageTags(line: string): Array<{ page: number | null; text: string }> {
	if (!line.includes('[page-')) return [{ page: null, text: line }];
	const pieces: Array<{ page: number | null; text: string }> = [];
	let page: number | null = null;
	let from = 0;
	for (const tag of scanMarks(line, PAGE_SHAPE)) {
		if (page !== null || tag.start > from) pieces.push({ page, text: line.slice(from, tag.start) });
		page = Number.parseInt(tag.id, 10);
		from = tag.end;
	}
	pieces.push({ page, text: line.slice(from) });
	return pieces;
}

/**
 * A timecoded document as units: the text BEFORE the first mark (a composite group's
 * title and summary, an untimed introduction) as document units, then each run of
 * timecoded turns regrouped, and the text of the components that FOLLOW the
 * transcription as document units again — it was not spoken at the last timecode.
 */
function transcriptionDocumentUnits(
	text: string,
	mediaTipo: string | null,
	bounds: { maxTokens: number; minTokens: number },
): StructuralUnit[] {
	const units: StructuralUnit[] = [];
	for (const part of splitAtComponentHeaders(text)) {
		const first = part.search(TC_DETECT);
		if (first === -1) {
			units.push(...documentUnitsOf(part));
			continue;
		}
		units.push(...documentUnitsOf(part.slice(0, first)));
		units.push(...regroupTurns(parseTranscriptionUnits(part.slice(first), mediaTipo), bounds));
	}
	return units;
}

/** parseDocumentUnits of a part that may be blank or a bare component header (no text). */
function documentUnitsOf(text: string): StructuralUnit[] {
	const body = text.trim();
	if (body === '' || (body.startsWith(COMPONENT_HEADER_PREFIX) && !body.includes('\n'))) return [];
	return parseDocumentUnits(body);
}

/** A composite document cut before each component header line, header kept with its text. */
function splitAtComponentHeaders(text: string): string[] {
	const separator = `\n\n${COMPONENT_HEADER_PREFIX}`;
	return text
		.split(separator)
		.map((part, index) => (index === 0 ? part : `${COMPONENT_HEADER_PREFIX}${part}`));
}

/**
 * Regroup consecutive timecoded turns until each piece reaches `minTokens`, never past
 * `maxTokens`; a short last piece joins the one before it when that fits. The merged unit
 * runs from the first turn's tcIn to the last one's tcOut. The floor, not the ceiling, ends
 * a piece: the shorter the piece, the more exact the moment a citation points at.
 */
function regroupTurns(
	turns: StructuralUnit[],
	{ maxTokens, minTokens }: { maxTokens: number; minTokens: number },
): StructuralUnit[] {
	const out: StructuralUnit[] = [];
	for (const turn of turns) {
		const last = out[out.length - 1];
		const merged =
			last !== undefined && estimateTokens(last.text) < minTokens
				? joinTurns(last, turn, maxTokens)
				: null;
		if (merged === null) out.push(turn);
		else out[out.length - 1] = merged;
	}
	const [previous, tail] = out.slice(-2);
	if (previous === undefined || tail === undefined || estimateTokens(tail.text) >= minTokens) {
		return out;
	}
	const merged = joinTurns(previous, tail, maxTokens);
	return merged === null ? out : [...out.slice(0, -2), merged];
}

/** Two consecutive turns as one unit, or null when the result would pass `maxTokens`. */
function joinTurns(
	first: StructuralUnit,
	second: StructuralUnit,
	maxTokens: number,
): StructuralUnit | null {
	const text = `${first.text}\n${second.text}`;
	if (estimateTokens(text) > maxTokens) return null;
	return { ...first, text, meta: { ...first.meta, tcOut: second.meta.tcOut ?? null } };
}

/**
 * Split a timecoded transcription into structural units, one per [TC_..._TC]
 * turn, carrying tc_in/tc_out provenance. `chunk()` regroups short consecutive
 * turns (regroupTurns); text before the first mark is the caller's.
 */
export function parseTranscriptionUnits(text: string, mediaTipo: string | null): StructuralUnit[] {
	const re = /\[TC_(\d{1,2}:\d{1,2}:\d{1,2}(?:\.\d{1,3})?)_TC\]/g;
	const matches: Array<{ tc: string; start: number; end: number }> = [];
	let m: RegExpExecArray | null;
	// biome-ignore lint/suspicious/noAssignInExpressions: standard regex-loop idiom.
	while ((m = re.exec(text)) !== null) {
		matches.push({ tc: m[1] as string, start: m.index, end: m.index + m[0].length });
	}

	if (matches.length === 0) {
		return [
			{
				sourceKind: 'av_transcript',
				headingPath: '',
				parentKey: null,
				meta: { tcIn: null, tcOut: null, mediaTipo },
				text: text.trim(),
			},
		];
	}

	const units: StructuralUnit[] = [];
	for (let i = 0; i < matches.length; i++) {
		const cur = matches[i] as { tc: string; start: number; end: number };
		const next = matches[i + 1];
		const bodyEnd = next ? next.start : text.length;
		const body = deleteMarks(text.substring(cur.end, bodyEnd)).trim();
		const tcOut = next ? next.tc : null;
		if (body === '') continue;
		units.push({
			sourceKind: 'av_transcript',
			headingPath: '',
			parentKey: mediaTipo ? `av:${mediaTipo}` : null,
			meta: { tcIn: cur.tc, tcOut, mediaTipo },
			text: body,
		});
	}
	return units;
}

/**
 * Split a unit's text into semantic segments. With an embedder, breaks at the
 * cosine-distance percentile over consecutive sentences; without one, returns
 * the whole unit (structural-only).
 */
export function segmentUnit(
	text: string,
	embedder: ChunkEmbedder | undefined,
	threshold: number,
): string[] {
	const sentences = splitSentences(text);
	if (sentences.length <= 1 || !embedder) return [text.trim()];

	const vectors = embedder(sentences);
	if (!Array.isArray(vectors) || vectors.length !== sentences.length) {
		return [text.trim()]; // embedder failed → structural-only
	}

	const distances: number[] = [];
	for (let i = 0; i < sentences.length - 1; i++) {
		distances.push(cosineDistance(vectors[i] as number[], vectors[i + 1] as number[]));
	}
	if (distances.length === 0) return [text.trim()];

	const cut = percentile(distances, threshold);

	const segments: string[] = [];
	let current: string[] = [sentences[0] as string];
	for (let i = 0; i < distances.length; i++) {
		if ((distances[i] as number) > cut) {
			segments.push(current.join(' ').trim());
			current = [];
		}
		current.push(sentences[i + 1] as string);
	}
	if (current.length > 0) segments.push(current.join(' ').trim());

	return segments.filter((s) => s !== '');
}

/**
 * Greedily pack segments toward max_tokens. A trailing chunk below min_tokens is
 * merged back into the previous (orphan absorption / double-merge). An oversize
 * single segment is hard-split on sentence boundaries.
 */
export function packSegments(segments: string[], maxTokens: number, minTokens: number): string[] {
	const chunks: string[] = [];
	let current = '';

	for (const seg of segments) {
		if (estimateTokens(seg) > maxTokens) {
			if (current !== '') {
				chunks.push(current);
				current = '';
			}
			for (const piece of hardSplit(seg, maxTokens)) chunks.push(piece);
			continue;
		}
		if (current === '') {
			current = seg;
			continue;
		}
		// Measure the JOINED candidate, never a sum of per-segment estimates: the
		// estimate is not additive (the joining newline is a char, and the char
		// term of many short no-space sentences outgrows their summed maxima).
		const joined = `${current}\n${seg}`;
		if (estimateTokens(joined) <= maxTokens) {
			current = joined;
		} else {
			chunks.push(current);
			current = seg;
		}
	}
	if (current !== '') chunks.push(current);
	absorbOrphan(chunks, maxTokens, minTokens);
	return chunks;
}

/**
 * Orphan absorption: a final chunk below the floor merges into its prev — only
 * when the merge stays within max_tokens (the bound wins over the floor).
 */
function absorbOrphan(chunks: string[], maxTokens: number, minTokens: number): void {
	const n = chunks.length;
	if (n < 2 || estimateTokens(chunks[n - 1] as string) >= minTokens) return;
	const merged = `${chunks[n - 2] as string}\n${chunks[n - 1] as string}`;
	if (estimateTokens(merged) > maxTokens) return;
	chunks[n - 2] = merged;
	chunks.pop();
}

/**
 * Last-resort split of an oversize segment: on sentence boundaries, and a
 * sentence that alone exceeds max_tokens (CJK prose, unpunctuated OCR/ASR) is
 * cut by `windowCut` — no piece is ever over max_tokens (RCX-031).
 */
function hardSplit(text: string, maxTokens: number): string[] {
	const pieces = splitSentences(text).flatMap((sentence) =>
		estimateTokens(sentence) > maxTokens ? windowCut(sentence, maxTokens) : [sentence],
	);
	return packPieces(pieces, maxTokens);
}

/** Greedy space-joined packing of pieces (each ≤ bound) into runs ≤ bound tokens. */
function packPieces(pieces: readonly string[], bound: number): string[] {
	const out: string[] = [];
	let cur = '';
	for (const piece of pieces) {
		const next = cur === '' ? piece : `${cur} ${piece}`;
		if (cur !== '' && estimateTokens(next) > bound) {
			out.push(cur);
			cur = piece;
		} else {
			cur = next;
		}
	}
	if (cur !== '') out.push(cur);
	return out;
}

/** `text` in runs of at most `size` code points. */
function codePointWindows(text: string, size: number): string[] {
	const points = [...text];
	const out: string[] = [];
	for (let start = 0; start < points.length; start += size) {
		out.push(points.slice(start, start + size).join(''));
	}
	return out;
}

/**
 * Cut `text` into pieces of at most `maxTokens` (estimateTokens): on whitespace
 * where there is any, and a run with none (a CJK paragraph, a pasted hash) every
 * `maxTokens × 2` code points — two code points per token keeps a single run
 * under both of estimateTokens' measures (chars/4, words × 1.3).
 */
export function windowCut(text: string, maxTokens: number): string[] {
	const bound = Math.max(MIN_CHUNK_TOKENS, Math.trunc(maxTokens));
	const pieces = text
		.split(/\s+/u)
		.filter((word) => word !== '')
		.flatMap((word) => codePointWindows(word, bound * 2));
	return packPieces(pieces, bound);
}

/** The first `maxTokens` of `text` (windowCut's first piece) — a budget fit. */
export function truncateToTokens(text: string, maxTokens: number): string {
	if (estimateTokens(text) <= maxTokens) return text;
	return windowCut(text, maxTokens)[0] ?? '';
}

/** The smallest chunk bound (below it a code-point window cannot satisfy estimateTokens). */
const MIN_CHUNK_TOKENS = 16;

/** Clamp a configured chunk size to [MIN_CHUNK_TOKENS, CHUNK_TOKENS_CEILING]. */
export function boundedChunkTokens(requested: number): number {
	const finite = Number.isFinite(requested) ? Math.trunc(requested) : MIN_CHUNK_TOKENS;
	return Math.min(Math.max(finite, MIN_CHUNK_TOKENS), CHUNK_TOKENS_CEILING);
}

/** Contextual-retrieval header + raw chunk: "{title › heading}\n{raw}". */
export function buildEmbedText(documentTitle: string, headingPath: string, raw: string): string {
	const headerParts = [documentTitle.trim(), headingPath.trim()].filter((s) => s !== '');
	if (headerParts.length === 0) return raw;
	return `${headerParts.join(' › ')}\n${raw}`;
}

/** The characters a regex `.` does not match (all of them are `\s` too). */
const LINE_TERMINATORS = '\n\r\u2028\u2029';

/** Index of the first non-`\s` character of `text` at or after `from`. */
function skipRegexWhitespace(text: string, from: number): number {
	let index = from;
	while (index < text.length && isRegexWhitespace(text.charAt(index))) index += 1;
	return index;
}

/**
 * The `(.+?)` of the retired heading pattern when the body is NOT blank: the
 * body minus its trailing whitespace — unless a line terminator sits inside
 * it, which `.` cannot cross (no match then).
 */
function headingBody(line: string, bodyStart: number): string | null {
	const body = trimEndRegexWhitespace(line.slice(bodyStart));
	for (const char of body) if (LINE_TERMINATORS.includes(char)) return null;
	return body;
}

/**
 * The `(.+?)` when the body IS blank: `\s*` gives back characters until `.+?`
 * can take ONE that is not a line terminator — the last such whitespace
 * character after the marker (`'[h1]  '` matches, `'[h1]'` and `'[h1]\n'` do not).
 */
function blankHeadingBody(line: string, from: number): string | null {
	for (let index = line.length - 1; index >= from; index -= 1) {
		if (!LINE_TERMINATORS.includes(line.charAt(index))) return line.charAt(index);
	}
	return null;
}

/**
 * A `[hN] title` structural marker line: the level and the raw heading (the
 * caller trims it) — the retired `/^\s*\[h([1-6])\]\s*(.+?)\s*$/u`, captures
 * included, in one pass (W3 ReDoS lint, G2 class: the `\s*(.+?)\s*$` overlap
 * was quadratic on a long whitespace run; a document's text is user data).
 */
export function parseHeadingMarker(line: string): { level: number; heading: string } | null {
	const open = skipRegexWhitespace(line, 0);
	const digit = line.charAt(open + 2);
	if (!line.startsWith('[h', open) || digit < '1' || digit > '6' || line.charAt(open + 3) !== ']') {
		return null;
	}
	const bodyStart = skipRegexWhitespace(line, open + 4);
	const heading =
		bodyStart < line.length ? headingBody(line, bodyStart) : blankHeadingBody(line, open + 4);
	return heading === null ? null : { level: Number(digit), heading };
}

/** Sentence terminators that need whitespace after them to end a sentence. */
const LATIN_TERMINATORS = '.!?';
/** CJK terminators: they end a sentence where they stand. */
const CJK_TERMINATORS = '\u3002\uff01\uff1f';

/**
 * End of the separator the retired `(?<=[.!?])\s+|(?<=[。！？])\s*` (u) matches
 * at `at`, or -1: a whitespace run after a Latin terminator (at least one
 * character), any run (possibly empty) after a CJK one.
 */
function sentenceSeparatorEnd(text: string, at: number): number {
	const before = text.charAt(at - 1);
	const isLatin = at > 0 && LATIN_TERMINATORS.includes(before);
	const isCjk = at > 0 && CJK_TERMINATORS.includes(before);
	if (!isLatin && !isCjk) return -1;
	const end = skipRegexWhitespace(text, at);
	return end > at || isCjk ? end : -1;
}

/**
 * `text.split` on the retired `(?<=[.!?])\s+|(?<=[。！？])\s*` (u) without the lookbehinds the
 * ReDoS checker cannot model (W3 lint): the spec's split loop, verbatim — an
 * empty separator right where the previous piece ended is skipped.
 */
export function splitAtSentenceEnds(text: string): string[] {
	const parts: string[] = [];
	let pieceStart = 0;
	let at = 0;
	while (at < text.length) {
		const end = sentenceSeparatorEnd(text, at);
		if (end === -1 || end === pieceStart) {
			at += 1;
			continue;
		}
		parts.push(text.slice(pieceStart, at));
		pieceStart = end;
		at = end;
	}
	parts.push(text.slice(pieceStart));
	return parts;
}

/**
 * Lightweight multilingual sentence splitter. Splits on . ! ? and the CJK
 * terminals 。！？ followed by whitespace/end. Good enough to feed semantic
 * segmentation; not a full NLP tokenizer.
 */
export function splitSentences(text: string): string[] {
	const normalised = text.replace(/\s+/gu, ' ').trim();
	if (normalised === '') return [];
	// Latin terminators need the following whitespace (decimals, abbreviations);
	// CJK ones end a sentence where they stand — CJK prose puts no space after them.
	const parts = splitAtSentenceEnds(normalised);
	const out = parts.map((p) => p.trim()).filter((p) => p !== '');
	return out.length === 0 ? [normalised] : out;
}

/**
 * Cheap, language-aware token estimate: max(word-based, char-based) so both
 * space-delimited and dense (CJK) scripts get a conservative estimate.
 */
export function estimateTokens(text: string): number {
	const chars = [...text].length;
	const words = (text.match(/\S+/gu) ?? []).length;
	const byWords = Math.ceil(words * 1.3);
	const byChars = Math.ceil(chars / 4);
	return Math.max(1, byWords, byChars);
}

/** 1 - cosine_similarity (0 = identical, up to 2 = opposite). */
export function cosineDistance(a: number[], b: number[]): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	const len = Math.min(a.length, b.length);
	for (let i = 0; i < len; i++) {
		const ai = a[i] as number;
		const bi = b[i] as number;
		dot += ai * bi;
		na += ai * ai;
		nb += bi * bi;
	}
	if (na <= 0 || nb <= 0) return 1;
	return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Linear-interpolation percentile of a value list. p in 0..1. */
export function percentile(values: number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((x, y) => x - y);
	const pp = Math.max(0, Math.min(1, p));
	const rank = pp * (sorted.length - 1);
	const low = Math.floor(rank);
	const high = Math.ceil(rank);
	if (low === high) return sorted[low] as number;
	const frac = rank - low;
	return (sorted[low] as number) + ((sorted[high] as number) - (sorted[low] as number)) * frac;
}

/** md5 hex — used only as a stable structural parent_key, never for security. */
function md5(text: string): string {
	return createHash('md5').update(text).digest('hex');
}

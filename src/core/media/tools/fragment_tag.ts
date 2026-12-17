/**
 * THE INDEX TAG BEHIND A FRAGMENT (RCZ-123 B / RCZ-033, owner ruling 2026-12-17) —
 * the seconds a `download_fragment` cuts come from the RECORD, never from the caller.
 *
 * The cut used to take `tc_in_secs` / `tc_out_secs` from the request and the tag id
 * only as a file name: a level-1 reader could ask for any span under any number,
 * so neither the clip nor the set of names was bounded by anything the archive
 * holds. Now the tag id is resolved against the index of the AV's transcription:
 *
 *  - the transcription is the record's component_text_area whose ontology
 *    `relations` name this component_av (PHP get_related_component_av_tipo — the
 *    pairing the indexation grid and tool_transcription use);
 *  - only a transcription the CALLER may read on this record is consulted (an
 *    unreadable one answers as one without the tag);
 *  - the text is the one the grid row shows for the request's data lang
 *    (indexation_grid.ts langDataFor: that lang, then DATA_LANG_DEFAULT, `lg-nolan`,
 *    the project langs) and must hold the index tag pair
 *    `[index-…-<tag_id>…]…[/index-…-<tag_id>…]` (fragmentFromTag);
 *  - the in/out seconds are the grid's own: the time code nearest before the open
 *    tag and after the close tag, with the grid's margins (0 in, 100 out —
 *    optimize_tc.ts), so the clip a button cuts is the span its row displays.
 *
 * A tag id that is not on the record is refused `media.invalid_timecode` — there is
 * no span to cut. The transcription text is read only to find the time codes;
 * nothing of it reaches the wire, and the clip it bounds is part of a recording the
 * caller may already stream (the door's level-1 read gate on the AV).
 */
import { type MatrixRecord, readMatrixRecord } from '../../db/matrix.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import {
	getMatrixTableFromTipo,
	getModelByTipo,
	getRecursiveChildrenTipos,
	getSectionRealTipo,
	relatedTipoByModel,
} from '../../ontology/resolver.ts';
import { readComponentItems } from '../../resolve/component_data.ts';
import { optimizeTcIn, optimizeTcOut, tcToSeconds } from '../../resolve/optimize_tc.ts';
import { fragmentFromTag, langDataFor } from '../../section/indexation_grid.ts';

/** The span an index tag covers on the record, in seconds. */
export interface IndexTagSpan {
	tcInSeconds: number;
	tcOutSeconds: number;
}

/** What the fragment door resolves a tag against. */
export interface IndexTagTarget {
	sectionTipo: string;
	sectionId: number;
	/** The component_av the fragment is cut from. */
	avTipo: string;
	tagId: string;
	/** The request's data lang — the grid's lang choice starts from it. */
	lang: string;
	/**
	 * May the caller read this transcription on this record? Only a readable one is
	 * consulted (review of 1fc61a2df7): an unreadable transcription answers exactly as
	 * one without the tag, so neither the verdict nor the clip says anything about
	 * text the caller cannot read.
	 */
	canRead: (textTipo: string) => Promise<boolean>;
}

/** The section's component_text_area tipos whose related component_av is `avTipo`. */
async function transcriptionTiposOf(sectionTipo: string, avTipo: string): Promise<string[]> {
	const realTipo = await getSectionRealTipo(sectionTipo);
	const owners = realTipo === sectionTipo ? [sectionTipo] : [sectionTipo, realTipo];
	const found: string[] = [];
	for (const owner of owners) {
		for (const tipo of await getRecursiveChildrenTipos(owner)) {
			if (!found.includes(tipo) && (await isTranscriptionOf(tipo, avTipo))) found.push(tipo);
		}
	}
	return found;
}

/** Whether `tipo` is a component_text_area whose related component_av is `avTipo`. */
async function isTranscriptionOf(tipo: string, avTipo: string): Promise<boolean> {
	if ((await getModelByTipo(tipo)) !== 'component_text_area') return false;
	return (await relatedTipoByModel(tipo, 'component_av')) === avTipo;
}

/**
 * The ONE text of a text_area the grid row shows for `lang` (indexation_grid.ts
 * langDataFor: the request lang, then DATA_LANG_DEFAULT, `lg-nolan`, the project
 * langs — the first non-empty slice), or null.
 */
async function gridText(items: unknown[], lang: string, textTipo: string): Promise<string | null> {
	const { data, fallback } = await langDataFor(
		lang,
		items as { lang?: string; value?: unknown }[],
		textTipo,
	);
	const value = data[0]?.value ?? fallback[0]?.value;
	return typeof value === 'string' && value !== '' ? value : null;
}

/** The grid's seconds for a tag found in `text`, or null when `text` does not hold it. */
function spanInText(text: string, tagId: string): IndexTagSpan | null {
	const found = fragmentFromTag(tagId, text);
	if (found === null || found.tag_in === null || found.tag_out === null) return null;
	const tcIn = optimizeTcIn(text, found.tag_in, null, 0);
	const tcOut = optimizeTcOut(text, found.tag_out, null, 100);
	return { tcInSeconds: tcToSeconds(tcIn), tcOutSeconds: tcToSeconds(tcOut) };
}

/** The span of `tagId` in every READABLE transcription of the record that holds it. */
async function indexTagSpans(target: IndexTagTarget): Promise<IndexTagSpan[]> {
	const { sectionTipo, sectionId, avTipo, tagId, lang, canRead } = target;
	const table = await getMatrixTableFromTipo(sectionTipo);
	const record = table !== null ? await readMatrixRecord(table, sectionTipo, sectionId) : null;
	if (record === null) return [];
	const spans: IndexTagSpan[] = [];
	for (const textTipo of await transcriptionTiposOf(sectionTipo, avTipo)) {
		if (!(await canRead(textTipo))) continue;
		const span = await spanInTranscription(record, textTipo, tagId, lang);
		if (span !== null) spans.push(span);
	}
	return spans;
}

/** The span of `tagId` in one transcription's grid text, or null when it does not hold it. */
async function spanInTranscription(
	record: MatrixRecord,
	textTipo: string,
	tagId: string,
	lang: string,
): Promise<IndexTagSpan | null> {
	const items = readComponentItems(record, textTipo, 'component_text_area');
	const text = await gridText(items ?? [], lang, textTipo);
	return text === null ? null : spanInText(text, tagId);
}

/**
 * Resolve `tagId` against the record's AV transcription index. Throws
 * `media.invalid_timecode` when no readable transcription holds the tag, or when
 * two of them hold it at different spans (no single row to follow).
 */
export async function resolveIndexTagSpan(target: IndexTagTarget): Promise<IndexTagSpan> {
	const { tagId } = target;
	const spans = await indexTagSpans(target);
	const [first] = spans;
	const ambiguous = spans.some(
		(span) => span.tcInSeconds !== first?.tcInSeconds || span.tcOutSeconds !== first?.tcOutSeconds,
	);
	if (first !== undefined && !ambiguous) return first;
	const reason = ambiguous
		? `download_fragment: tag ${tagId} marks different spans in two transcriptions of this recording`
		: `download_fragment: tag ${tagId} is not an index tag of this record's transcription`;
	throw new DedaloError('media.invalid_timecode', { message: reason, publicMessage: reason });
}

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
 *  - its stored text (the request's data lang first, then `lg-nolan`, then any
 *    other lang) must hold the index tag pair `[index-…-<tag_id>…]…[/index-…-<tag_id>…]`
 *    (indexation_grid.ts fragmentFromTag — the same span the grid row shows);
 *  - the in/out seconds are the grid's own: the time code nearest before the open
 *    tag and after the close tag, with the grid's margins (0 in, 100 out —
 *    optimize_tc.ts), so the clip a button cuts is the span its row displays.
 *
 * A tag id that is not on the record is refused `media.invalid_timecode` — there is
 * no span to cut. The transcription text is read only to find the time codes;
 * nothing of it reaches the wire, and the clip it bounds is part of a recording the
 * caller may already stream (the door's level-1 read gate on the AV).
 */
import { readMatrixRecord } from '../../db/matrix.ts';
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
import { fragmentFromTag } from '../../section/indexation_grid.ts';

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
	/** The request's data lang — tried first among the transcription's langs. */
	lang: string;
}

/** The section's component_text_area tipos whose related component_av is `avTipo`. */
async function transcriptionTiposOf(sectionTipo: string, avTipo: string): Promise<string[]> {
	const realTipo = await getSectionRealTipo(sectionTipo);
	const owners = realTipo === sectionTipo ? [sectionTipo] : [sectionTipo, realTipo];
	const found: string[] = [];
	for (const owner of owners) {
		for (const tipo of await getRecursiveChildrenTipos(owner)) {
			if (found.includes(tipo)) continue;
			if ((await getModelByTipo(tipo)) !== 'component_text_area') continue;
			if ((await relatedTipoByModel(tipo, 'component_av')) === avTipo) found.push(tipo);
		}
	}
	return found;
}

/** The stored texts of one text_area, the request lang first, then `lg-nolan`, then the rest. */
function textsInLangOrder(
	items: readonly { lang?: unknown; value?: unknown }[],
	lang: string,
): string[] {
	const rank = (itemLang: unknown): number =>
		itemLang === lang ? 0 : itemLang === 'lg-nolan' ? 1 : 2;
	return [...items]
		.sort((a, b) => rank(a.lang) - rank(b.lang))
		.map((item) => (typeof item.value === 'string' ? item.value : ''))
		.filter((text) => text !== '');
}

/** The grid's seconds for a tag found in `text`, or null when `text` does not hold it. */
function spanInText(text: string, tagId: string): IndexTagSpan | null {
	const found = fragmentFromTag(tagId, text);
	if (found === null || found.tag_in === null || found.tag_out === null) return null;
	const tcIn = optimizeTcIn(text, found.tag_in, null, 0);
	const tcOut = optimizeTcOut(text, found.tag_out, null, 100);
	return { tcInSeconds: tcToSeconds(tcIn), tcOutSeconds: tcToSeconds(tcOut) };
}

/**
 * Resolve `tagId` against the record's AV transcription index. Throws
 * `media.invalid_timecode` when the record holds no such tag.
 */
export async function resolveIndexTagSpan(target: IndexTagTarget): Promise<IndexTagSpan> {
	const { sectionTipo, sectionId, avTipo, tagId, lang } = target;
	const table = await getMatrixTableFromTipo(sectionTipo);
	const record = table !== null ? await readMatrixRecord(table, sectionTipo, sectionId) : null;
	if (record !== null) {
		for (const textTipo of await transcriptionTiposOf(sectionTipo, avTipo)) {
			const items = (readComponentItems(record, textTipo, 'component_text_area') ?? []) as {
				lang?: unknown;
				value?: unknown;
			}[];
			for (const text of textsInLangOrder(items, lang)) {
				const span = spanInText(text, tagId);
				if (span !== null) return span;
			}
		}
	}
	const reason = `download_fragment: tag ${tagId} is not an index tag of this record's transcription`;
	throw new DedaloError('media.invalid_timecode', { message: reason, publicMessage: reason });
}

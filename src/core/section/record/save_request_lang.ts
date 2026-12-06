/**
 * THE LANG A SAVE REQUEST SPEAKS (owner ruling 2026-11-27, B10 request-lang
 * law; WC-2026-09-27-bulk-revert-undo-log addenda 2026-11-27).
 *
 * The request's explicit `source.lang` when it names one. When it names none:
 *
 * - a TRANSLATABLE, lang-sliced main speaks the request's DATA lang
 *   (`currentDataLang()`, PHP dd_core_api::save `$source->lang ??
 *   DEDALO_DATA_LANG`) — the lane the history rule files the same doorless
 *   request in (relations/dataframe_slots.ts slicedRowLang), so the save, its
 *   TM row, its echo and its activity row agree;
 * - every other main speaks `lg-nolan`: a plain non-translatable, every
 *   relation (unsliced, whatever its ontology flag), and a transliterable /
 *   iri main, whose lang-less save keeps writing its `lg-nolan` BASE — the
 *   slice a lang-less READ shows (ontology/resolver.ts elementLang: only an
 *   EXPLICIT lang selects a version). The ruling covers translatable saves
 *   only (U10 review F1).
 *
 * Which slice the component then stores is still effectiveSaveLang's call.
 * Asked by every door that stamps a save request's lang: the dd_core_api save
 * (write, activity row, echo), its temporal branch, and the temporal scratch
 * address (./temporal_store.ts — both its write and read seams).
 */

import { isLangSlicedKey } from '../../components/registry.ts';
import { getModelByTipo, getTranslatableByTipo } from '../../ontology/resolver.ts';
import { currentDataLang } from '../../resolve/request_lang.ts';

export async function saveRequestLang(tipo: string, explicit: unknown): Promise<string> {
	if (typeof explicit === 'string' && explicit !== '') return explicit;
	const model = await getModelByTipo(tipo);
	if (model === null) return 'lg-nolan';
	// a translatable media key is sliced by its items' language too (isLangSlicedKey)
	const translatable = await getTranslatableByTipo(tipo);
	if (!isLangSlicedKey(model, translatable)) return 'lg-nolan';
	return translatable ? currentDataLang() : 'lg-nolan';
}

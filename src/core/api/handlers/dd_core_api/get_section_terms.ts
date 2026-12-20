/**
 * dd_core_api::get_section_terms — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { currentDataLang } from '../../../resolve/request_lang.ts';
import { getTermByLocator } from '../../../ts_object/term_resolver.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';
import { normalizeTermLocators, termIdentity } from '../section_terms.ts';
import { admitTermLocators } from '../section_terms_access.ts';

export const getSectionTermsAction: ActionHandler = async (rqo, context) => {
	// Batch-resolve the section_map display term for a set of records (PHP
	// dd_core_api::get_section_terms :3482) — the graph view labels ALL its
	// nodes with one request instead of one datum read per node. The
	// locators/scope/lang ride at the TOP level of the rqo (client
	// build_graph_data.js fetch_section_terms), not under source/options.
	const principal = requirePrincipal(context);

	const rawLocators = (rqo as { locators?: unknown }).locators;
	if (!Array.isArray(rawLocators) || rawLocators.length === 0) {
		throw new DedaloError('section.bad_locators');
	}
	// Validate + dedup + cap the batch (pure; handlers/section_terms.ts).
	const locatorEntries = normalizeTermLocators(rawLocators);

	// scope null => the section_map main → thesaurus → relation_list chain.
	const scopeRaw = (rqo as { scope?: unknown }).scope;
	const scope = typeof scopeRaw === 'string' ? scopeRaw : null;
	const langRaw = (rqo as { lang?: unknown }).lang;
	const lang = typeof langRaw === 'string' ? langRaw : currentDataLang();

	// SEC (WC-2026-11-10-section-terms-read-door): per locator the section
	// grant + the grant on every term component + the record scope of the
	// address the term read hits; refused locators are OMITTED (batch
	// semantics) and recorded (readDoorNotices). Sections with no
	// section_map term are skipped too — otherwise getTermByLocator returns
	// the "{tipo}_{id}" fallback string, which would clobber the client's
	// own provisional node label (handlers/section_terms_access.ts).
	const admitted = await admitTermLocators(principal, locatorEntries, scope);
	const terms: Record<string, string | null> = {};
	for (const { key, section_tipo: sectionTipo, section_id: sectionId } of admitted) {
		// The term's identity is the canonical address, never the raw spelling
		// (RCZ-034: the term cache is process-wide); the map keeps the client's key.
		terms[key] = await getTermByLocator(
			{ section_tipo: sectionTipo, section_id: termIdentity(sectionId) },
			lang,
			true, // from_cache
			scope,
		);
	}

	const { readDoorNotices } = await import('../../../security/read_door.ts');
	const notices = readDoorNotices();
	return {
		status: 200,
		body: ok(terms, {
			requestId: context.requestId,
			...(notices === undefined ? {} : { notices }),
		}),
	};
};

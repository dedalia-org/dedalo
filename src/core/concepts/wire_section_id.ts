/**
 * THE WIRE CLASSIFIER of a section_id — which of the four concepts of section_id.ts a
 * client-supplied value is. Apart from section_id.ts because it asks the ontology (through
 * the external facade) whether the section is external: section_id.ts is a pure leaf that
 * the ontology and matrix readers import themselves.
 */

import { SectionIdRefused } from '../errors/families.ts';
import {
	asSectionId,
	coerceSectionId,
	isConvertibleSectionIdString,
	type SectionId,
} from './section_id.ts';

export type WireSectionId =
	| { kind: 'record'; id: SectionId }
	| { kind: 'synthetic'; token: string }
	| { kind: 'external-ref'; remoteId: string }
	| { kind: 'absent' };

/**
 * Classify a wire-supplied section_id for a given section tipo.
 *
 *   absent       null / undefined / '' (the '' divergence — see header)
 *   record       safe int, or a strict-numeric string (counted coercion) —
 *                ON ANY TIPO. (!) An address-shaped value is an address:
 *                classifying it external because the tipo CARRIES an
 *                api_config was an S0 (adversarial round 2026-08-10) —
 *                sections like rsc205 hold legacy api_config residue AND
 *                thousands of real matrix records, and their saves silently
 *                landed in the never-write echo branch. TRUE external remote
 *                ids are never convertible (zenon zero-padded, wikidata
 *                opaque) — that invariant, not the tipo, is what protects
 *                them here; the external spec's derived-children rule keeps
 *                new services that way.
 *   external-ref a NON-convertible string on an EXTERNAL section, verbatim
 *                (leading zeros and opaque tokens are the remote id's own
 *                bytes). "External" is the ONE externality predicate,
 *                `isExternalReferenceSection` (the section binds a service
 *                AND owns a component_external) — never `api_config` alone:
 *                rsc205 carries api_config residue over only local rows, so
 *                a non-address there is junk (synthetic, or refused when
 *                numeric-shaped), not a remote id (2026-09-24,
 *                WC-2026-08-10-section-id-int-canonical addendum).
 *   synthetic    any other non-numeric string ('search_1', 'tmp_export_2',
 *                'self') — NaN-branch parity: these took the "not a number"
 *                branch before and must keep doing so.
 *   SectionIdRefused (`section_id.numeric_shaped` / `section_id.unusable_type`
 *                — catch sites say isErrorInDomain(e, 'section_id'))
 *                numeric-shaped strings that are NOT addresses on a
 *                NON-external tipo: leading zeros ('007'), out-of-safe-range
 *                digits — loud, never guessed (WC-noted divergence: the NaN
 *                era silently read Number('007') === 7).
 *
 * ASYNC because the external check consults the ontology; the external
 * subsystem is a PEER of core, reached by dynamic import per the CONVENTIONS
 * layering rules. A malformed api_config THROWS through — a configuration
 * error must not classify as anything. The external predicate is only
 * consulted for NON-convertible strings, so a broken api_config can never
 * block a real record address.
 */
export async function classifyWireSectionId(
	raw: unknown,
	sectionTipo: string,
	source: string,
): Promise<WireSectionId> {
	if (isAbsentWireId(raw)) return { kind: 'absent' };
	if (typeof raw === 'number') {
		return { kind: 'record', id: asSectionId(raw) };
	}
	if (typeof raw !== 'string') {
		throw new SectionIdRefused('section_id.unusable_type', {
			message: `section_id at door '${source}' has unusable type ${typeof raw}: ${JSON.stringify(raw)}`,
			coordinates: { source },
		});
	}
	if (isConvertibleSectionIdString(raw)) {
		return { kind: 'record', id: coerceSectionId(raw, source) };
	}
	return classifyNonConvertibleString(raw, sectionTipo, source);
}

/** No address at all: null/undefined/'' (the '' divergence — see the header). */
function isAbsentWireId(raw: unknown): boolean {
	return raw === null || raw === undefined || raw === '';
}

/** The non-convertible-string tail of the classifier (split for legibility). */
async function classifyNonConvertibleString(
	raw: string,
	sectionTipo: string,
	source: string,
): Promise<WireSectionId> {
	// lazy:boundary core reaches the external peer through its facade only (S3-02)
	const { isExternalReferenceSection } = await import('../../external/api/index.ts');
	if (await isExternalReferenceSection(sectionTipo)) {
		return { kind: 'external-ref', remoteId: raw };
	}
	// Numeric-SHAPED but not convertible = padded or out-of-range digits on a
	// matrix tipo: corruption or a mis-tipoed external ref. Loud.
	if (/^-?[0-9]+$/.test(raw)) {
		throw new SectionIdRefused('section_id.numeric_shaped', {
			message:
				`section_id at door '${source}' is numeric-shaped but not a record address ` +
				`('${raw}': leading zeros or beyond safe-integer range) on non-external tipo '${sectionTipo}'`,
			coordinates: { source, section_tipo: sectionTipo },
		});
	}
	return { kind: 'synthetic', token: raw };
}

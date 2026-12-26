/**
 * THE EXTERNAL SOURCE OF A MEDIA ITEM (PHP media_common::get_external_source): the media
 * node's `properties.external_source` names an IRI component whose stored value on the
 * SAME record overrides the media URL. One rule for the read emission
 * (media/component_emit.ts) and the indexation grid (section/indexation_grid.ts).
 */

import { getNode } from '../ontology/resolver.ts';

/**
 * The IRI component `mediaTipo` takes its URL from on the record being served, when
 * the reader may be given it; null when none is declared or the reader may not.
 *
 * WHO MAY (SEC7-091 + RDA-157). The URL is part of the media element being served, so it
 * is judged as that element is: a reader who holds the media column itself needs the IRI
 * column too; one who holds no grant on it reads the media only because an authorized
 * relation shows it (the subdatum raise, section/node_permissions.ts),
 * and is given the URL with it — else the client asks for a local file nobody stored.
 * `mayRead` is the reader's grant on a component of that section; null: an internal read.
 * CALL IT ONLY WHILE SERVING THAT MEDIA ELEMENT: it does not judge the media itself.
 */
export async function externalSourceTipo(
	mediaTipo: string,
	mayRead: ((tipo: string) => Promise<boolean>) | null,
): Promise<string | null> {
	const properties = (await getNode(mediaTipo))?.properties as {
		external_source?: unknown;
	} | null;
	const iriTipo = properties?.external_source;
	if (typeof iriTipo !== 'string') return null;
	if (mayRead === null) return iriTipo;
	if (await mayRead(iriTipo)) return iriTipo;
	return (await mayRead(mediaTipo)) ? null : iriTipo;
}

/** PHP `!empty()` over a stored frame value: a bare object counts, an empty array does not. */
function isFilled(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	return value !== undefined && value !== null && value !== false && value !== '';
}

/** The overriding URL of the IRI component's stored items: the first, with a frame AND an iri. */
export function externalSourceIri(items: readonly unknown[] | null | undefined): string | null {
	const first = items?.[0] as { dataframe?: unknown; iri?: unknown } | undefined;
	if (!isFilled(first?.dataframe)) return null;
	return typeof first?.iri === 'string' && first.iri !== '' ? first.iri : null;
}

/**
 * THE IMAGE_ID SIBLINGS of a section — which component a section's
 * component_image(s) name their FILES by (`properties.image_id`, PHP
 * component_image::get_id). An ontology fact: every component_image the section
 * declares (section/record/declared_components.ts — own ∪ real subtree) whose
 * `image_id` names the key. Cached per section until the ontology changes
 * (createOntologyCache), so the hot path of every other key write pays one Map
 * lookup. Any other model's `image_id` is inert (PHP: image-only).
 *
 * A leaf of the stem rules (stem_rules.ts) and of the media-address peer
 * registry (stem_address.ts): both read it, neither is read by it.
 */

import type { MatrixJsonbColumn } from '../db/matrix.ts';
import { createOntologyCache } from '../ontology/cache_factory.ts';
import { currentOntologyGeneration, memoizeAtGeneration } from '../ontology/cache_invalidation.ts';
import { getColumnNameByModel, getModelByTipo, getNode } from '../ontology/resolver.ts';
import {
	type DeclaredComponent,
	declaredSectionComponents,
} from '../section/record/declared_components.ts';

/** A sibling component a section's component_image(s) name their files by. */
export interface ImageIdSibling {
	/** The sibling's tipo (the `image_id` value). */
	tipo: string;
	/** The matrix column the sibling stores in (its model's). */
	column: MatrixJsonbColumn;
	/** Every component_image of the section declaring `image_id: <tipo>`. */
	imageTipos: string[];
}

/** section tipo → sibling tipo → the sibling (cleared on every ontology write). */
const SIBLINGS_BY_SECTION = createOntologyCache<string, Map<string, ImageIdSibling>>();

/** section tipo → bucket sibling tipo → the sibling (cleared on every ontology write). */
const BUCKETS_BY_SECTION = createOntologyCache<string, Map<string, ImageIdSibling>>();

/**
 * Every image_id sibling a section declares, keyed by the sibling's tipo. A
 * section with no component_image declaring the property has an empty map (the
 * common case — cached too, so the lookup stays one Map read).
 */
export async function imageIdSiblingsOf(sectionTipo: string): Promise<Map<string, ImageIdSibling>> {
	const cached = SIBLINGS_BY_SECTION.get(sectionTipo);
	if (cached !== undefined) return cached;
	const generation = currentOntologyGeneration();
	const siblings = new Map<string, ImageIdSibling>();
	for (const component of await declaredSectionComponents(sectionTipo)) {
		const siblingTipo = await declaredImageIdOf(component);
		if (siblingTipo !== null) await enrolSibling(siblings, siblingTipo, component.tipo);
	}
	memoizeAtGeneration(SIBLINGS_BY_SECTION, sectionTipo, siblings, generation);
	return siblings;
}

/**
 * Every BUCKET sibling of a section's image_id images (RCD-37 review): the
 * component an image_id component_image names its named folder by
 * (`properties.additional_path`). Part of the file's ADDRESS as surely as the
 * stem is, so a write of it is judged too (stem_rules.ts). Keyed by the bucket
 * sibling's tipo; `imageTipos` = the image_id images naming it. An image without
 * `image_id` names its files by the record's identifier (section in it), so its
 * bucket can never collide across sections and is not enrolled.
 */
export async function imageIdBucketSiblingsOf(
	sectionTipo: string,
): Promise<Map<string, ImageIdSibling>> {
	const cached = BUCKETS_BY_SECTION.get(sectionTipo);
	if (cached !== undefined) return cached;
	const generation = currentOntologyGeneration();
	const buckets = new Map<string, ImageIdSibling>();
	for (const component of await declaredSectionComponents(sectionTipo)) {
		if ((await declaredImageIdOf(component)) === null) continue;
		const bucketTipo = await declaredAdditionalPathOf(component.tipo);
		if (bucketTipo !== null) await enrolSibling(buckets, bucketTipo, component.tipo);
	}
	memoizeAtGeneration(BUCKETS_BY_SECTION, sectionTipo, buckets, generation);
	return buckets;
}

/** The `additional_path` sibling tipo a component declares (a non-empty tipo), or null. */
export async function declaredAdditionalPathOf(componentTipo: string): Promise<string | null> {
	const properties = ((await getNode(componentTipo))?.properties ?? {}) as {
		additional_path?: unknown;
	};
	const bucketTipo = properties.additional_path;
	return typeof bucketTipo === 'string' && bucketTipo !== '' ? bucketTipo : null;
}

/** The `image_id` a component_image declares (a non-empty tipo), or null for any other node. */
async function declaredImageIdOf(component: DeclaredComponent): Promise<string | null> {
	if (component.model !== 'component_image') return null;
	const properties = ((await getNode(component.tipo))?.properties ?? {}) as { image_id?: unknown };
	const siblingTipo = properties.image_id;
	return typeof siblingTipo === 'string' && siblingTipo !== '' ? siblingTipo : null;
}

/**
 * Record one image → sibling declaration. A sibling the ontology does not resolve
 * (no model, no column) stores nothing a rule can read — the resolver answers the
 * identifier for it (resolveFileIdOverride) — and is not enrolled.
 */
async function enrolSibling(
	siblings: Map<string, ImageIdSibling>,
	siblingTipo: string,
	imageTipo: string,
): Promise<void> {
	const known = siblings.get(siblingTipo);
	if (known !== undefined) {
		known.imageTipos.push(imageTipo);
		return;
	}
	const model = await getModelByTipo(siblingTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (column === null) return;
	siblings.set(siblingTipo, {
		tipo: siblingTipo,
		column: column as MatrixJsonbColumn,
		imageTipos: [imageTipo],
	});
}

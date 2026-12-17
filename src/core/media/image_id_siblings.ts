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

import { isMediaModel } from '../concepts/media.ts';
import type { MatrixJsonbColumn } from '../db/matrix.ts';
import { DedaloError } from '../errors/index.ts';
import { createOntologyCache } from '../ontology/cache_factory.ts';
import { currentOntologyGeneration, memoizeAtGeneration } from '../ontology/cache_invalidation.ts';
import {
	getColumnNameByModel,
	getModelByTipo,
	getNode,
	getNodesWithProperty,
	getTranslatableByTipo,
} from '../ontology/resolver.ts';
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
	await memoizeAtGeneration(SIBLINGS_BY_SECTION, sectionTipo, siblings, generation, sectionTipo);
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
	await memoizeAtGeneration(BUCKETS_BY_SECTION, sectionTipo, buckets, generation, sectionTipo);
	return buckets;
}

/** section tipo → every media component's `additional_path` sibling tipo (cleared on every ontology write). */
const MEDIA_BUCKETS_BY_SECTION = createOntologyCache<string, ReadonlySet<string>>();

/**
 * The `additional_path` sibling of EVERY media component a section declares (RCZ-124
 * residual) — av, 3d, pdf, svg and image alike: the value names a folder of the file's
 * path, and one the path law refuses made every read of the record fail. The save door
 * judges a write of any of them (stem_rules.ts assertMediaBucketValues); the image_id
 * images' buckets are ALSO address-ruled ({@link imageIdBucketSiblingsOf}).
 */
export async function mediaBucketSiblingsOf(sectionTipo: string): Promise<ReadonlySet<string>> {
	const cached = MEDIA_BUCKETS_BY_SECTION.get(sectionTipo);
	if (cached !== undefined) return cached;
	const generation = currentOntologyGeneration();
	const buckets = new Set<string>();
	for (const component of await declaredSectionComponents(sectionTipo)) {
		if (!isMediaModel(component.model)) continue;
		const bucketTipo = await declaredAdditionalPathOf(component.tipo);
		if (bucketTipo !== null) buckets.add(bucketTipo);
	}
	await memoizeAtGeneration(
		MEDIA_BUCKETS_BY_SECTION,
		sectionTipo,
		buckets,
		generation,
		sectionTipo,
	);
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

/**
 * A TRANSLATABLE component_image that declares `properties.image_id` is a CONFIGURATION ERROR
 * (owner ruling 2026-12-07): `image_id` names the record's files by ONE value, and a file name
 * is never per language — every language would share one `<stem>`, so an upload in a second
 * language replaces the first's master and cross-wires its derivatives and SVG envelope. There
 * is no per-language stem and no rename: the setting is refused. The sentence for one component,
 * or null when it is sound (not an image, no image_id, or not translatable). check_config shows
 * the same sentence to an administrator before any upload.
 */
export async function imageIdTranslatableProblem(componentTipo: string): Promise<string | null> {
	if ((await getModelByTipo(componentTipo)) !== 'component_image') return null;
	const properties = ((await getNode(componentTipo))?.properties ?? {}) as { image_id?: unknown };
	const imageId = properties.image_id;
	if (typeof imageId !== 'string' || imageId === '') return null;
	if (!(await getTranslatableByTipo(componentTipo))) return null;
	return (
		`component_image '${componentTipo}' is translatable AND declares properties.image_id ` +
		`('${imageId}'): an image's file name is one per record, never per language — make the ` +
		'component non-translatable or remove image_id'
	);
}

/**
 * THE ONE REFUSAL every door that resolves an image's file stem runs first (the media path
 * options, the stem resolver, the emit's envelope URL): `ontology.invalid_node`, never a
 * silent fallback to the identifier. Gate: media_image_id_translatable_native.
 */
export async function assertImageIdNotTranslatable(componentTipo: string): Promise<void> {
	const problem = await imageIdTranslatableProblem(componentTipo);
	if (problem === null) return;
	throw new DedaloError('ontology.invalid_node', {
		message: problem,
		coordinates: { component_tipo: componentTipo },
	});
}

/**
 * Every misconfigured image of the installation (one sentence each, sorted) — the maintenance
 * area's check_config shows them so an administrator sees the error before any upload.
 */
export async function imageIdTranslatableErrors(): Promise<string[]> {
	const errors: string[] = [];
	for (const node of await getNodesWithProperty('image_id')) {
		const problem = await imageIdTranslatableProblem(node.tipo);
		if (problem !== null) errors.push(problem);
	}
	return errors.sort();
}

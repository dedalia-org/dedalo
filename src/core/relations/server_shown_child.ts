/**
 * DOES THE SERVER SHOW THIS CHILD OF A LINK — or did only the client name it?
 * (owner ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped).
 *
 * A link shows the fields its configuration names for ANY record it links,
 * whatever project that record is in. A request may add a field of its own to
 * the map (a client `show`, stage 1): admitted on the caller's grant
 * (nested_admission.ts), it is right for a record the caller may read in full
 * and wrong for one only the link reaches. So relation_core emits a child the
 * client ALONE named only at a target inside the caller's whole record scope.
 *
 * "THE SERVER SHOWS IT" has two sources, and both are the server's own word:
 *  - the element's own configuration (ElementNode.serverChildren — which already
 *    holds what an ONTOLOGY caller injects);
 *  - on a SECTION read that carried a client map, what the section's own map
 *    would have injected: the section's list / edit definition names a link's
 *    columns, and the client echoes that map back on every list read. The
 *    element is resolved again under the section's server-derived map — its
 *    SERVER TWIN — once per emission, only when a client-only child is met.
 *
 * A component read with its own client map has no section map above it: its
 * own configuration is all the server shows (a verified caller chain resolves it
 * under an ontology caller, whose injection is in serverChildren already).
 */

import { reportDegraded } from '../errors/swallow.ts';
import type { EmissionContext } from '../resolve/component_data.ts';
import { sectionServerRoot } from './caller_chain.ts';
import { resolveElement } from './element_node.ts';
import { type ElementNode, ElementNodeRegistry } from './element_registry.ts';
import { serverDerivesAt } from './nested_admission.ts';

/** The emission scratch slot of the server twins (EmissionContext.scratch). */
const TWINS = Symbol('server_shown_child.twins');

/** One emission's server twins, by the client node's key, and the registry they live in. */
interface TwinBook {
	readonly byKey: Map<string, Promise<ElementNode | null>>;
	registry: ElementNodeRegistry | null;
}

function twinBook(emission: EmissionContext): TwinBook {
	const held = emission.scratch.get(TWINS) as TwinBook | undefined;
	if (held !== undefined) return held;
	const book: TwinBook = { byKey: new Map(), registry: null };
	emission.scratch.set(TWINS, book);
	return book;
}

/** The twins' own registry: an ONTOLOGY-rooted one, apart from the read's. */
function twinRegistry(book: TwinBook): ElementNodeRegistry {
	book.registry ??= new ElementNodeRegistry();
	return book.registry;
}

/** The section's own map in the root's mode, as an ontology root — null for a root that is no section's. */
function sectionTwinRoot(book: TwinBook, root: ElementNode): Promise<ElementNode | null> {
	if (root.tipo !== root.section_tipo) return Promise.resolve(null);
	// The ONTOLOGY map only — never a preset, never the request's (caller_chain.ts sectionMapNode).
	return sectionServerRoot(root.section_tipo, root.mode, twinRegistry(book));
}

/** The twin of a node's PARENT: the section's own map for a top-level element, the parent's twin below. */
function parentTwinOf(
	emission: EmissionContext,
	book: TwinBook,
	node: ElementNode,
): Promise<ElementNode | null> {
	const parent = node.parentKey === null ? undefined : emission.nodes.nodeByKey(node.parentKey);
	if (parent === undefined) return Promise.resolve(null);
	return parent.configSource === 'root'
		? sectionTwinRoot(book, parent)
		: serverTwinOf(emission, parent);
}

/** `node` resolved again under its parent's twin, with the server map's own line for it. */
async function resolveTwin(
	emission: EmissionContext,
	book: TwinBook,
	node: ElementNode,
): Promise<ElementNode | null> {
	const parentTwin = await parentTwinOf(emission, book, node);
	const line = parentTwin?.children.find((child) => child.tipo === node.tipo);
	if (!parentTwin || line === undefined) return null;
	return resolveElement({
		ddo: line,
		parentNode: parentTwin,
		ownerSectionTipo: node.section_tipo,
		mode: line.mode ?? node.mode,
		lang: node.lang,
		registry: twinRegistry(book),
	});
}

/** The server twin of a node whose children came from a client map (memoised per emission), or null. */
function serverTwinOf(emission: EmissionContext, node: ElementNode): Promise<ElementNode | null> {
	const book = twinBook(emission);
	let twin = book.byKey.get(node.key);
	if (twin === undefined) {
		twin = resolveTwin(emission, book, node).catch((error) => {
			// A twin that cannot be built shows nothing more — the element's own
			// config stands, so the failure can only WITHHOLD a field, never serve
			// one. Counted + logged once per node of an emission (the memo holds it).
			reportDegraded('relations', 'server_twin_unavailable', error, {
				tipo: node.tipo,
				section: node.section_tipo,
				mode: node.mode,
			});
			return null;
		});
		book.byKey.set(node.key, twin);
	}
	return twin;
}

/**
 * Does the server's own configuration show `tipo` under `parentNode` at
 * `section` (module header)? Always true under an ontology map.
 */
export async function serverShowsChild(
	emission: EmissionContext,
	parentNode: ElementNode,
	tipo: string,
	section: string,
): Promise<boolean> {
	if (parentNode.childOrigin !== 'client') return true;
	if (serverDerivesAt(parentNode, tipo, section)) return true;
	const twin = await serverTwinOf(emission, parentNode);
	return twin !== null && serverDerivesAt(twin, tipo, section);
}

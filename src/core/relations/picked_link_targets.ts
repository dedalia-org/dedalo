/**
 * THE SECTIONS A PICKED VALUE IS FREE OF THE PROJECTS RULE IN
 * (owner ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped).
 *
 * A user who holds a link may search and set any record of the link's targets,
 * whatever project it is in. Two doors receive such picks from the CLIENT before
 * they are stored — the search-panel chips (resolve_data) and an unsaved form
 * (the temporal scratch) — and both hand them to
 * security/record_scope.ts filterPickedLocators with the set this module answers.
 *
 * THE SET IS THE SERVER'S. It is read from the component's own configuration as
 * the server resolved it: the dedalo target sections of the element's node that
 * the SERVER derives (ElementNode.serverChildren.targets). Nothing of the request
 * can add a section to it.
 *
 * A CLIENT `show` DOES NOT WIDEN WHAT AN OUT-OF-PROJECT RECORD REVEALS. The link
 * shows the fields its configuration names, no others. A request may carry its
 * own show map (stage 1, request_config/from_rqo.ts), and a field of it the
 * server does not derive is admitted on the caller's own grant — right for a
 * record of the caller's projects, wrong for one the link alone reaches. So when
 * the client's map names any field outside the server's, NOTHING is lifted: the
 * set is empty and every pick keeps the full record rule.
 *
 * THE LINK MUST BE THE SECTION'S, AND THE CALLER'S TO READ. The request names
 * the component and the section it is asked at; a component of ANOTHER section
 * named there is no link of this section, whatever grant row exists for the
 * pair. Nothing is lifted unless the component belongs to the section
 * (tipoBelongsToSection, virtual-aware) and the caller reads it there.
 */

import { isObjectLike } from '../concepts/guards.ts';
import { tipoBelongsToSection } from '../ontology/resolver.ts';
import { getPermissions, type Principal } from '../security/permissions.ts';
import { dedaloTargetsOf } from '../security/writer_chain_scope.ts';
import { resolveElement } from './element_node.ts';
import { type ElementNode, ElementNodeRegistry } from './element_registry.ts';
import { serverDerivesAt } from './nested_admission.ts';

/** No section lifted: every pick keeps the full record rule. */
const NO_LINK_TARGETS: ReadonlySet<string> = new Set();

/** The plain sections a ddo declares, or null (undeclared, 'self', a non-string entry). */
function declaredSections(ddo: Record<string, unknown>): string[] | null {
	const declared = ddo.section_tipo;
	const entries: unknown[] = Array.isArray(declared) ? declared : [declared];
	const plain = entries.every((entry) => typeof entry === 'string' && entry !== 'self');
	return plain && entries.length > 0 ? (entries as string[]) : null;
}

/** Does the server's own configuration show this field, at every section the ddo names? */
function serverShows(node: ElementNode, ddo: unknown): boolean {
	if (!isObjectLike(ddo) || typeof ddo.tipo !== 'string') return false;
	const tipo = ddo.tipo;
	const sections = declaredSections(ddo) ?? node.serverChildren.targets;
	return sections.every((section) => serverDerivesAt(node, tipo, section));
}

/** The show and hide ddos of a configuration, every level (the maps are flat). */
function dataDdosOf(config: ElementNode['effectiveConfig']): unknown[] {
	return config.flatMap((item) => [
		...(Array.isArray(item.show?.ddo_map) ? item.show.ddo_map : []),
		...(Array.isArray(item.hide?.ddo_map) ? item.hide.ddo_map : []),
	]);
}

/** Is `tipo` a component OF `sectionTipo` that `principal` reads there (module header)? */
async function linkHeldAtSection(
	tipo: string,
	sectionTipo: string,
	principal: Principal | undefined,
): Promise<boolean> {
	if (!(await tipoBelongsToSection(tipo, sectionTipo))) return false;
	if (principal === undefined) return true;
	return (await getPermissions(principal, sectionTipo, tipo)) >= 1;
}

/** The dedalo target sections the SERVER configured for the node. */
async function serverDedaloTargets(node: ElementNode): Promise<ReadonlySet<string>> {
	const dedalo = new Set(await dedaloTargetsOf(node));
	return new Set(node.serverChildren.targets.filter((target) => dedalo.has(target)));
}

/**
 * The link targets of a RESOLVED node (resolve_data: the node the chips are
 * expanded under). Empty when the node's children came from a client map that
 * names a field the server does not derive (module header).
 */
export async function pickedLinkTargets(
	node: ElementNode,
	principal: Principal | undefined,
): Promise<ReadonlySet<string>> {
	if (!(await linkHeldAtSection(node.tipo, node.section_tipo, principal))) return NO_LINK_TARGETS;
	const clientMap = node.childOrigin === 'client';
	if (clientMap && !dataDdosOf(node.effectiveConfig).every((ddo) => serverShows(node, ddo))) {
		return NO_LINK_TARGETS;
	}
	return serverDedaloTargets(node);
}

/** A component read whose picks are judged before its node exists (the temporal scratch). */
export interface OwnLinkTargetsRequest {
	readonly tipo: string;
	readonly sectionTipo: string;
	readonly model: string;
	readonly mode: string;
	readonly lang: string;
	/** The request's `show.ddo_map`, as sent (undefined = none sent). */
	readonly clientShow: unknown;
	/** Whose picks they are (undefined = an internal read). */
	readonly principal: Principal | undefined;
}

/**
 * The link targets of a component judged by its OWN configuration alone: the
 * node is resolved here with no request and no caller, so every child of it is
 * the server's. Empty when the request's show map names a field outside it.
 */
export async function ownPickedLinkTargets(
	request: OwnLinkTargetsRequest,
): Promise<ReadonlySet<string>> {
	const { tipo, sectionTipo, principal } = request;
	if (!(await linkHeldAtSection(tipo, sectionTipo, principal))) return NO_LINK_TARGETS;
	const node = await resolveElement({
		ddo: {
			tipo: request.tipo,
			section_tipo: request.sectionTipo,
			parent: 'self',
			mode: request.mode,
		},
		parentNode: null,
		ownerSectionTipo: request.sectionTipo,
		mode: request.mode,
		lang: request.lang,
		registry: new ElementNodeRegistry(),
		model: request.model,
	});
	const clientDdos = Array.isArray(request.clientShow) ? request.clientShow : [];
	if (!clientDdos.every((ddo) => serverShows(node, ddo))) return NO_LINK_TARGETS;
	return serverDedaloTargets(node);
}

/**
 * tool_import_files — THE MEMBERSHIP LAW (RCD-50, the media-file door): every
 * component an import_files run writes must be a member of the section of the
 * record it lands in (src/core/tools/import_section_members.ts — the law the
 * CSV, mapped-record and RDF doors apply). The pairs come from the CLIENT's
 * `tool_config.ddo_map` and `options.tipo`; the write door cannot catch a
 * foreign one (a global admin holds level 3 on every tipo), so a foreign tipo
 * used to land as an invisible key in the record's JSONB.
 *
 * Two halves, like the authorization gate beside it:
 *  - STATIC (`assertImportFilesMembers`, before the first file): every pair the
 *    request names — the role writes (target_filename / target_date /
 *    input_component, and the component_option portal on the caller), and the
 *    media target wherever its section is known before a record exists (the
 *    caller's without a ddo_map or in section_resource, the target_component's
 *    own in the match modes, the component_option portal's target section in
 *    section mode). A foreign one refuses the WHOLE request before any record
 *    is created (a fresh host, a portal child) — nothing is written.
 *  - AT THE WRITE (index.ts): the pairs bound at run time (the default-mode
 *    portal's target, a file processor's portal, every setComponentsData role
 *    write, every ingest) are asked again right before their write.
 */

import { getNode } from '../../../src/core/ontology/resolver.ts';
import { buildRequestConfigForElement } from '../../../src/core/relations/request_config/build.ts';
import { extractSqoSectionTipos } from '../../../src/core/relations/request_config/explicit.ts';
import type { Principal } from '../../../src/core/security/permissions.ts';
import { assertSectionMembers } from '../../../src/core/tools/import_section_members.ts';

/** The door name every membership refusal of this tool carries. */
export const IMPORT_FILES_DOOR = 'tool_import_files.import_files';

/** The ddo_map entry fields this law reads. */
interface MemberDdo {
	role?: string;
	tipo?: string;
	section_tipo?: string;
	target_section_tipo?: string;
}

/** What the static half reads of an import_files request. */
export interface ImportFilesMemberRequest {
	sectionTipo: string;
	componentTipo: string;
	ddoMap: readonly MemberDdo[];
	importMode: string;
	nameMode: string;
}

/** One component written into a record of one section. */
interface WritePair {
	section: string;
	tipo: string;
}

/** The ddo_map roles written into a record named before the run (the media target aside). */
const ROLE_WRITES: ReadonlySet<string> = new Set([
	'target_filename',
	'target_date',
	'input_component',
	'component_option',
]);

/**
 * The portal's first target section tipo (PHP get_ar_target_section_tipo()[0],
 * :1214): resolved from the portal's request_config sqo targets.
 */
export async function portalTargetSectionTipo(
	portalTipo: string,
	portalSectionTipo: string,
): Promise<string | null> {
	const node = await getNode(portalTipo);
	const config = await buildRequestConfigForElement(node?.properties ?? null, {
		ownerTipo: portalTipo,
		ownerSectionTipo: portalSectionTipo,
		mode: 'list',
		ownerIsSection: false,
	});
	for (const item of config) {
		const first = extractSqoSectionTipos(item)[0];
		if (first !== undefined && first !== '') return first;
	}
	return null;
}

/** A ddo's section, `'self'` read as the caller's (the portal chain's substitution). */
function sectionOf(ddo: MemberDdo, callerSection: string): string {
	return ddo.section_tipo === 'self' ? callerSection : String(ddo.section_tipo ?? '');
}

function rolePairs(request: ImportFilesMemberRequest): WritePair[] {
	return request.ddoMap
		.filter((ddo) => ROLE_WRITES.has(String(ddo?.role ?? '')))
		.map((ddo) => ({ section: sectionOf(ddo, request.sectionTipo), tipo: String(ddo.tipo ?? '') }));
}

function isMatchMode(request: ImportFilesMemberRequest): boolean {
	const sectionMode = request.importMode === 'section' || request.importMode === 'section_resource';
	return sectionMode && (request.nameMode === 'match' || request.nameMode === 'match_freename');
}

/** The component_option portals on the caller section (the only ones the run writes). */
function callerPortals(request: ImportFilesMemberRequest): MemberDdo[] {
	return request.ddoMap.filter(
		(ddo) =>
			ddo?.role === 'component_option' &&
			sectionOf(ddo, request.sectionTipo) === request.sectionTipo,
	);
}

/** A portal's target section: pinned on the entry, else resolved from the ontology. */
async function portalTarget(ddo: MemberDdo, callerSection: string): Promise<string> {
	if (ddo.target_section_tipo !== undefined) return ddo.target_section_tipo;
	return (await portalTargetSectionTipo(String(ddo.tipo ?? ''), callerSection)) ?? '';
}

/** Section mode: each caller-section component_option portal's target section gets the media. */
async function portalMediaPairs(
	request: ImportFilesMemberRequest,
	mediaTipo: string,
): Promise<WritePair[]> {
	const pairs: WritePair[] = [];
	for (const ddo of callerPortals(request)) {
		pairs.push({ section: await portalTarget(ddo, request.sectionTipo), tipo: mediaTipo });
	}
	return pairs;
}

/** The media section in a ddo_map mode that writes the file into a record named before the run. */
function directMediaSection(request: ImportFilesMemberRequest, target: MemberDdo): string | null {
	if (isMatchMode(request)) return sectionOf(target, request.sectionTipo);
	return request.importMode === 'section_resource' ? request.sectionTipo : null;
}

/** The media component's pair(s) where its section is known before a record exists. */
async function mediaPairs(request: ImportFilesMemberRequest): Promise<WritePair[]> {
	if (request.ddoMap.length === 0) {
		return [{ section: request.sectionTipo, tipo: request.componentTipo }];
	}
	// importFiles refused a ddo_map without a target_component before this runs.
	const target = request.ddoMap.find((ddo) => ddo?.role === 'target_component') ?? {};
	const mediaTipo = String(target.tipo ?? '');
	const direct = directMediaSection(request, target);
	if (direct !== null) return [{ section: direct, tipo: mediaTipo }];
	// 'default' (and any other mode): the calling component is the portal — its
	// target is bound at the write (assertPortalTargetWritable); no record is
	// created before it.
	return request.importMode === 'section' ? portalMediaPairs(request, mediaTipo) : [];
}

/** section → the tipos written there (pairs naming no section or tipo are refused elsewhere). */
function bySection(pairs: readonly WritePair[]): Map<string, string[]> {
	const grouped = new Map<string, string[]>();
	for (const { section, tipo } of pairs) {
		if (section === '' || tipo === '') continue;
		grouped.set(section, [...(grouped.get(section) ?? []), tipo]);
	}
	return grouped;
}

/**
 * THE STATIC HALF: refuse the whole request (`request.invalid_data`, the
 * membership sentence) when any pair it names is foreign — before any file is
 * read and any record is created.
 */
export async function assertImportFilesMembers(
	request: ImportFilesMemberRequest,
	principal: Principal,
): Promise<void> {
	const pairs = [...rolePairs(request), ...(await mediaPairs(request))];
	for (const [section, tipos] of bySection(pairs)) {
		await assertSectionMembers(tipos, section, principal, IMPORT_FILES_DOOR);
	}
}

/** THE WRITE HALF: refuse one component about to be written into a record of `sectionTipo`. */
export async function assertImportedComponentMember(
	sectionTipo: string,
	componentTipo: string,
	principal: Principal,
	door: string = IMPORT_FILES_DOOR,
): Promise<void> {
	await assertSectionMembers([componentTipo], sectionTipo, principal, door);
}

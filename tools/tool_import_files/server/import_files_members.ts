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
 *    input_component, and in section mode — the only one that writes it — the
 *    component_option portal on the caller), the portals a selected file
 *    processor names (crop_50's custom_arguments, on the caller) and the media
 *    target wherever its section is known before a record exists (the
 *    caller's without a ddo_map or in section_resource, the target_component's
 *    own in the match modes, each portal's target section in section mode and
 *    for a processor's portal). A foreign one refuses the WHOLE request before
 *    any record is created (a fresh host, a portal child) — nothing is written.
 *  - AT THE WRITE (index.ts): the pairs bound at run time (the default-mode
 *    portal's target, every setComponentsData role write, every ingest) are
 *    asked again right before their write.
 *
 * One walk per pair per run: a proven pair is remembered in the run's
 * {@link MemberMemo} (seeded by the static half), so a batch of N files does not
 * re-read the section's definition N times. The memo is the RUN's own (one
 * principal, one ontology moment) — never module state.
 */

import { destinationPortalTipos } from '../../../src/core/media/tools/crop_coin_pair.ts';
import { getNode } from '../../../src/core/ontology/resolver.ts';
import { buildRequestConfigForElement } from '../../../src/core/relations/request_config/build.ts';
import { extractSqoSectionTipos } from '../../../src/core/relations/request_config/explicit.ts';
import type { Principal } from '../../../src/core/security/permissions.ts';
import { assertSectionMembers } from '../../../src/core/tools/import_section_members.ts';

/**
 * The pairs one run has already proven members (`${section}\0${tipo}`). Only a
 * PASSED check adds to it; a refused pair is asked again (and refused again).
 */
export type MemberMemo = Set<string>;

const memoKey = (section: string, tipo: string): string => `${section}\u0000${tipo}`;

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
	/** The portals the selected file processors name on the caller ({@link processorPortalTipos}). */
	processorPortals?: readonly string[];
}

/** What {@link processorPortalTipos} reads of one `files_data` entry. */
interface ProcessorFile {
	file_processor?: unknown;
}

/**
 * The portals on the CALLER the file processors this request selects will
 * write (importFiles → importIntoPortal): crop_50's `custom_arguments` values
 * (`tool_config.file_processor`, the processor's own reading —
 * destinationPortalTipos). A processor no file selects writes nothing, so its
 * descriptor is not judged.
 */
export function processorPortalTipos(
	filesData: readonly ProcessorFile[],
	processorProperties: unknown,
): string[] {
	const selected = new Set(filesData.map((file) => String(file?.file_processor ?? '')));
	return selected.has('crop_50') ? destinationPortalTipos(processorProperties) : [];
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

/** Is `role` written by this request's mode? component_option only routes section mode. */
function writesRole(role: string, request: ImportFilesMemberRequest): boolean {
	if (role === 'component_option') return request.importMode === 'section';
	return ROLE_WRITES.has(role);
}

function rolePairs(request: ImportFilesMemberRequest): WritePair[] {
	return request.ddoMap
		.filter((ddo) => writesRole(String(ddo?.role ?? ''), request))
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

/** The target_component ddo (importFiles refused a ddo_map without one before this runs). */
function targetDdo(request: ImportFilesMemberRequest): MemberDdo {
	return request.ddoMap.find((ddo) => ddo?.role === 'target_component') ?? {};
}

/** The media component: the target_component's tipo, `options.tipo` without a ddo_map. */
function mediaTipoOf(request: ImportFilesMemberRequest): string {
	if (request.ddoMap.length === 0) return request.componentTipo;
	return String(targetDdo(request).tipo ?? request.componentTipo);
}

/**
 * A processor's portals: each on the caller record, and the media in each
 * portal's target section (importIntoPortal) — both bound before the processor
 * runs, so asked before the host record is created.
 */
async function processorPairs(request: ImportFilesMemberRequest): Promise<WritePair[]> {
	const mediaTipo = mediaTipoOf(request);
	const pairs: WritePair[] = [];
	for (const portal of request.processorPortals ?? []) {
		pairs.push({ section: request.sectionTipo, tipo: portal });
		const target = (await portalTargetSectionTipo(portal, request.sectionTipo)) ?? '';
		pairs.push({ section: target, tipo: mediaTipo });
	}
	return pairs;
}

/** The media component's pair(s) where its section is known before a record exists. */
async function mediaPairs(request: ImportFilesMemberRequest): Promise<WritePair[]> {
	if (request.ddoMap.length === 0) {
		return [{ section: request.sectionTipo, tipo: request.componentTipo }];
	}
	const target = targetDdo(request);
	const mediaTipo = mediaTipoOf(request);
	const direct = directMediaSection(request, target);
	if (direct !== null) return [{ section: direct, tipo: mediaTipo }];
	// 'default' (and any other mode): the calling component is the portal — its
	// target is bound at the write (assertPortalTargetWritable); no record is
	// created before it.
	return request.importMode === 'section' ? portalMediaPairs(request, mediaTipo) : [];
}

/**
 * section → the DISTINCT tipos written there (pairs naming no section or tipo
 * are refused elsewhere). RCY-054 sibling (delta re-audit 2026-12): the list
 * was rebuilt by spread per pair (`[...list, tipo]`) — the whole array copied
 * per ddo_map entry, Θ(n²) in a client-sent ddo_map (100k entries ≈ 9 s). One
 * Set per section now: O(1) per pair, and the membership check reads each tipo
 * once (it deduplicated them anyway).
 */
function bySection(pairs: readonly WritePair[]): Map<string, Set<string>> {
	const grouped = new Map<string, Set<string>>();
	for (const { section, tipo } of pairs) {
		if (section === '' || tipo === '') continue;
		sectionTipos(grouped, section).add(tipo);
	}
	return grouped;
}

/** The section's tipo set in `grouped`, created empty on first use. */
function sectionTipos(grouped: Map<string, Set<string>>, section: string): Set<string> {
	let tipos = grouped.get(section);
	if (tipos === undefined) {
		tipos = new Set();
		grouped.set(section, tipos);
	}
	return tipos;
}

/**
 * THE STATIC HALF: refuse the whole request (`request.invalid_data`, the
 * membership sentence) when any pair it names is foreign — before any file is
 * read and any record is created.
 */
export async function assertImportFilesMembers(
	request: ImportFilesMemberRequest,
	principal: Principal,
	memo?: MemberMemo,
): Promise<void> {
	const pairs = [
		...rolePairs(request),
		...(await mediaPairs(request)),
		...(await processorPairs(request)),
	];
	for (const [section, tipos] of bySection(pairs)) {
		await assertSectionMembers(tipos, section, principal, IMPORT_FILES_DOOR);
		for (const tipo of tipos) memo?.add(memoKey(section, tipo));
	}
}

/**
 * THE WRITE HALF: refuse one component about to be written into a record of
 * `sectionTipo`. A pair already in the run's `memo` was proven this run and is
 * not walked again; a pair that passes joins it.
 */
export async function assertImportedComponentMember(
	sectionTipo: string,
	componentTipo: string,
	principal: Principal,
	door: string = IMPORT_FILES_DOOR,
	memo?: MemberMemo,
): Promise<void> {
	const key = memoKey(sectionTipo, componentTipo);
	if (memo?.has(key) === true) return;
	await assertSectionMembers([componentTipo], sectionTipo, principal, door);
	memo?.add(key);
}

/**
 * AN EXPORT CROSSES A LINK FOR THE FIELDS THAT LINK SHOWS (owner ruling
 * 2026-12-30, point 4). Wire: WC-2026-12-30-link-targets-not-project-scoped.
 *
 * THE RULE (src/diffusion/export/link_reach.ts, asked by resolver.ts
 * exportCrossingRefusal after the record key refused). A record reached through
 * a link the caller holds is exported whatever PROJECT it is in — but only for
 * the fields that link shows (its effective request_config, as the search path's
 * hop floor computes it). Before the ruling every such crossing threw
 * `perm.export_column_out_of_scope`, except what a one-step plain column
 * displays (WC-2026-11-09-export-relation-display).
 *
 * WHAT THIS FILE PINS (each LIFT case is red with the link rule switched off):
 *   LIFT     a declared path into the target, one hop and two, for a field the
 *            hop component shows: the scoped export is the admin's bytes;
 *   KEPT     a field the link does not show, a hop component the link does not
 *            show: the full record rule, refused by the column — and lawful
 *            again once the target sits in the caller's project (the control);
 *   dd478    a target the caller's own record list keeps back, reached through
 *            a link that shows what the export would read there, is exported
 *            as ONE opaque `restricted` marker (the label the list cell draws)
 *            at its own position — never a refusal, never a short cell, and
 *            nothing of the target: no value, id, frame, media address or
 *            grant. For a non-admin and a global admin alike, in the value
 *            format, the grid breakdowns and a declared path; a field the link
 *            does NOT show and the dedalo_raw walk keep the refusal;
 *   USERS    a link into the Users section keeps the users rule;
 *   PRESETS  the owner-bound preset sections and the Time Machine notes are
 *            never lifted (the rule's own seam: no preset is built here);
 *   SHOW     "the fields that link shows" is the link's SHOW slot and nothing
 *            else: a field named only by its hide / search / choose slot, by a
 *            declared fixed_filter path, by filter_by_list or by an order path
 *            is refused at an out-of-project target (security review
 *            2026-12-30: the search hop floor includes those, the export must
 *            not), and exported as ever at an in-project one;
 *   PARENTS  the parents chain is omitted — and the run flagged narrowed — for
 *            a target only a link admitted (the chain reads the target's parent
 *            relation, which no link shows); unchanged for a target in scope;
 *   STRICT   the dedalo_raw media walk keeps the full law — files leave the
 *            system — while the value export of the same column is lifted;
 *   GRANTS   the lift records no runtime grant the in-project run does not;
 *   COST     one config build and one grant read per link for the whole run,
 *            and no statement per record.
 * The plain-column side (nested targets, frames, the link's own config) is
 * pinned by the flipped cases of export_relation_display_native and
 * export_frontier_fanout_native; the publication surface by
 * diffusion_frontier_scope_native (untouched).
 *
 * THE SITUATION IS BUILT (`zzel`, dropped in afterAll, residue 0):
 *   zzel1  H (host)  zzel2 filter · zzel3 autocomplete REL → T [T_LABEL, T_REL, T_IMAGE, T_SEL]
 *                    zzel4 autocomplete REL_U → dd128 [dd132]
 *   zzel10 T         zzel11 filter · zzel12 T_LABEL · zzel13 T_HIDDEN (no config names it)
 *                    zzel14 portal T_REL → U [U_LABEL] · zzel15 image T_IMAGE
 *                    zzel16 portal T_OTHER → U [U_LABEL] (REL does not show it)
 *                    zzel17 select T_SEL → U [U_LABEL]
 *                    zzel18 relation_parent · zzel19 section_map (term T_LABEL)
 *   zzel5..zzel10x   the SHOW gates' links H → T: each shows [T_LABEL] and names
 *                    T_HIDDEN only OUTSIDE its show slot (NON_SHOW_LINKS)
 *   zzel20 U         zzel21 filter · zzel22 U_LABEL · zzel23 U_HIDDEN
 * h#1 sits in MY project and links t#1 then t#2 (each → its own u#N by T_REL and
 * T_SEL); every T and U record sits in the OTHER project unless a case moves it.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { TM_NOTES_SECTION_TIPO } from '../../src/core/concepts/section.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { getLabels } from '../../src/core/labels/catalog.ts';
import { currentApplicationLang } from '../../src/core/resolve/request_lang.ts';
import {
	type Principal,
	SEARCH_PRESET_SECTION,
	TEMP_PRESET_SECTION,
} from '../../src/core/security/permissions.ts';
import { isRecordInScope } from '../../src/core/security/record_scope.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import type { ToolActionContext, ToolResponse } from '../../src/core/tools/module.ts';
import { openExportGrid } from '../../src/diffusion/export/index.ts';
import {
	createExportLinkRun,
	exportLink,
	exportLinkAdmits,
} from '../../src/diffusion/export/link_reach.ts';
import { EXPORT_ROW_MEDIA } from '../../src/diffusion/export/row_media.ts';
import { toolExportGetExportGrid } from '../../tools/tool_export/server/tool_export.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import {
	clearFrontierIdentityCaches,
	exportFrontierIdentity,
	type FrontierGrant,
} from '../helpers/export_frontier_identity.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const H = 'zzel1';
const H_FILTER = 'zzel2';
const REL = 'zzel3';
const REL_U = 'zzel4';
const T = 'zzel10';
const T_FILTER = 'zzel11';
const T_LABEL = 'zzel12';
const T_HIDDEN = 'zzel13';
const T_REL = 'zzel14';
const T_IMAGE = 'zzel15';
const T_OTHER = 'zzel16';
const T_SEL = 'zzel17';
const T_PARENT = 'zzel18';
const T_MAP = 'zzel19';
const U = 'zzel20';
const U_FILTER = 'zzel21';
const U_LABEL = 'zzel22';
const U_HIDDEN = 'zzel23';

const USERS = 'dd128';
const USER_LOGIN = 'dd132';

const LANG = 'lg-eng';
const REFUSAL = 'perm.export_column_out_of_scope';

const VALUE = {
	t1: 'zzel target heron',
	t1hidden: 'zzel hidden osprey sentinel',
	t2: 'zzel target curlew',
	u1: 'zzel deep lapwing',
	u1hidden: 'zzel deep hidden sentinel',
	u2: 'zzel deep dunlin',
};

const identity = exportFrontierIdentity('export_link_reach', 934900);
/** A dd128 user in the OTHER project only: outside the scoped caller's users rule. */
const FOREIGN_USER_ID = 934903;
const FOREIGN_LOGIN = 'export_link_reach_foreign';

const term = (value: string) => ({ [LANG]: value });

const HIDDEN_STEP = { section_tipo: 'zzel10', component_tipo: 'zzel13' };
const hiddenDdo = { tipo: 'zzel13', parent: 'self', section_tipo: 'self' };
/**
 * Links H → T that SHOW [T_LABEL] and name T_HIDDEN only somewhere else in
 * their config. `config` receives the built request_config item to extend.
 */
const NON_SHOW_LINKS: {
	name: string;
	tipo: string;
	label: string;
	extend: (item: Record<string, unknown> & { sqo: Record<string, unknown> }) => void;
}[] = [
	{
		name: 'the HIDE slot',
		tipo: 'zzel5',
		label: 'zz el hide',
		extend: (item) => {
			item.hide = { ddo_map: [hiddenDdo] };
		},
	},
	{
		name: 'the SEARCH slot',
		tipo: 'zzel6',
		label: 'zz el search',
		extend: (item) => {
			item.search = { ddo_map: [hiddenDdo] };
		},
	},
	{
		name: 'the CHOOSE slot',
		tipo: 'zzel7',
		label: 'zz el choose',
		extend: (item) => {
			item.choose = { ddo_map: [hiddenDdo] };
		},
	},
	{
		name: 'a declared fixed_filter path',
		tipo: 'zzel8',
		label: 'zz el fixed',
		extend: (item) => {
			item.sqo.fixed_filter = [
				{ source: 'fixed_dato', operator: '$and', value: [{ q: 'zzel', path: [HIDDEN_STEP] }] },
			];
		},
	},
	{
		name: 'filter_by_list',
		tipo: 'zzel9',
		label: 'zz el listed',
		extend: (item) => {
			item.sqo.filter_by_list = [HIDDEN_STEP];
		},
	},
	{
		name: 'an ORDER path',
		tipo: 'zzel24',
		label: 'zz el ordered',
		extend: (item) => {
			item.sqo.order = [{ direction: 'ASC', path: [HIDDEN_STEP] }];
		},
	},
];
const text = (tipo: string, value: string) => ({ [tipo]: [{ id: 1, lang: LANG, value }] });

/** An explicit request_config: target section + 'self'-parented child ddos. */
const requestConfig = (targetSection: string, ddoTipos: string[]) => ({
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ value: [targetSection], source: 'section' }] },
				show: {
					ddo_map: ddoTipos.map((tipo) => ({ tipo, parent: 'self', section_tipo: 'self' })),
				},
			},
		],
	},
});

/** requestConfig(T, [T_LABEL]) with one non-show mention of T_HIDDEN added by `extend`. */
function nonShowConfig(extend: (typeof NON_SHOW_LINKS)[number]['extend']) {
	const properties = requestConfig('zzel10', ['zzel12']);
	extend(properties.source.request_config[0] as never);
	return properties;
}

const section = (tipo: string, label: string) => ({
	tipo,
	parent: 'test1',
	model: 'section',
	term: term(label),
	relations: [{ tipo: 'test24' }],
});
const filter = (tipo: string, parent: string) => ({
	tipo,
	parent,
	model: 'component_filter',
	term: term(`${tipo} projects`),
});
const input = (tipo: string, parent: string, label: string) => ({
	tipo,
	parent,
	model: 'component_input_text',
	term: term(label),
	is_translatable: true,
});
const link = (tipo: string, parent: string, model: string, label: string, properties: object) => ({
	tipo,
	parent,
	model,
	term: term(label),
	properties,
});

const S = situation({
	name: 'export link reach',
	tld: 'zzel',
	nodes: [
		section(H, 'zz el host'),
		filter(H_FILTER, H),
		link(
			REL,
			H,
			'component_autocomplete',
			'zz el link',
			requestConfig(T, [T_LABEL, T_REL, T_IMAGE, T_SEL]),
		),
		link(REL_U, H, 'component_autocomplete', 'zz el who', requestConfig(USERS, [USER_LOGIN])),
		...NON_SHOW_LINKS.map((entry) =>
			link(entry.tipo, H, 'component_portal', entry.label, nonShowConfig(entry.extend)),
		),
		section(T, 'zz el target'),
		filter(T_FILTER, T),
		input(T_LABEL, T, 'zz el label'),
		input(T_HIDDEN, T, 'zz el hidden'),
		link(T_REL, T, 'component_portal', 'zz el deep', requestConfig(U, [U_LABEL])),
		{ tipo: T_IMAGE, parent: T, model: 'component_image', term: term('zz el image') },
		link(T_OTHER, T, 'component_portal', 'zz el other', requestConfig(U, [U_LABEL])),
		link(T_SEL, T, 'component_select', 'zz el chosen', requestConfig(U, [U_LABEL])),
		{ tipo: T_PARENT, parent: T, model: 'component_relation_parent', term: term('zz el parent') },
		{
			tipo: T_MAP,
			parent: T,
			model: 'section_map',
			term: term('zz el map'),
			properties: { thesaurus: { term: T_LABEL, parent: T_PARENT } },
		},
		section(U, 'zz el deep target'),
		filter(U_FILTER, U),
		input(U_LABEL, U, 'zz el deep label'),
		input(U_HIDDEN, U, 'zz el deep hidden'),
	],
});

const relationLocator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: sectionId,
	from_component_tipo: from,
});

async function writeRecord(
	sectionTipo: string,
	sectionId: number,
	filterTipo: string,
	project: number,
	string: Record<string, unknown>,
	relation: Record<string, unknown> = {},
	media: Record<string, unknown> | null = null,
): Promise<void> {
	await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1 AND section_id = $2', [
		sectionTipo,
		sectionId,
	]);
	await sql.unsafe(
		`INSERT INTO matrix_test (section_tipo, section_id, relation, string, media, data)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb, $5::text::jsonb, $6::text::jsonb)`,
		[
			sectionTipo,
			sectionId,
			encodeForJsonb({ [filterTipo]: [identity.filterLocator(filterTipo, project)], ...relation }),
			encodeForJsonb(string),
			encodeForJsonb(media),
			encodeForJsonb({ section_tipo: sectionTipo, section_id: sectionId }),
		],
	);
}

/** Where the two target records sit, and whom the host's Users link names. */
interface Placement {
	t?: number;
	u?: number;
	who?: number;
}

const imageOf = (name: string) => ({
	[T_IMAGE]: [
		{ id: 1, files_info: [{ quality: 'original', file_path: `/image/1.5MB/0/${name}.jpg` }] },
	],
});

/** h#1 (mine) → t#1, t#2; t#N → u#N by T_REL and T_SEL. T and U in the OTHER project unless placed. */
async function writeRecords(placement: Placement = {}): Promise<void> {
	const targetProject = placement.t ?? identity.otherProject;
	const deepProject = placement.u ?? identity.otherProject;
	await writeRecord(
		H,
		1,
		H_FILTER,
		identity.myProject,
		{},
		{
			[REL]: [relationLocator(REL, T, 1), { ...relationLocator(REL, T, 2), id: 2 }],
			[REL_U]: [relationLocator(REL_U, USERS, placement.who ?? FOREIGN_USER_ID)],
			...Object.fromEntries(
				NON_SHOW_LINKS.map(({ tipo }) => [tipo, [relationLocator(tipo, T, 1)]]),
			),
		},
	);
	const target = (id: number, label: string, hidden: string) =>
		writeRecord(
			T,
			id,
			T_FILTER,
			targetProject,
			{ ...text(T_LABEL, label), ...text(T_HIDDEN, hidden) },
			{
				[T_REL]: [relationLocator(T_REL, U, id)],
				[T_OTHER]: [relationLocator(T_OTHER, U, id)],
				[T_SEL]: [relationLocator(T_SEL, U, id)],
			},
			imageOf(`zzel_target_${id}`),
		);
	await target(1, VALUE.t1, VALUE.t1hidden);
	await target(2, VALUE.t2, 'zzel hidden two');
	const deep = (id: number, label: string, hidden: string) =>
		writeRecord(U, id, U_FILTER, deepProject, {
			...text(U_LABEL, label),
			...text(U_HIDDEN, hidden),
		});
	await deep(1, VALUE.u1, VALUE.u1hidden);
	await deep(2, VALUE.u2, 'zzel deep hidden two');
}

/** The foreign user: a dd128 row whose only project is the OTHER one. */
async function writeForeignUser(): Promise<void> {
	await removeForeignUser();
	await sql.unsafe(
		`INSERT INTO matrix_users (section_tipo, section_id, relation, string)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			USERS,
			FOREIGN_USER_ID,
			encodeForJsonb({ dd170: [identity.filterLocator('dd170', identity.otherProject)] }),
			encodeForJsonb({ [USER_LOGIN]: [{ id: 1, lang: 'lg-nolan', value: FOREIGN_LOGIN }] }),
		],
	);
}

async function removeForeignUser(): Promise<number> {
	const removed = (await sql.unsafe(
		'DELETE FROM matrix_users WHERE section_tipo = $1 AND section_id = $2 RETURNING section_id',
		[USERS, FOREIGN_USER_ID],
	)) as unknown[];
	return removed.length;
}

/**
 * Run `fn` while `principal` carries a dd478 record list (component_filter_records
 * on their dd128 row), then take it away again.
 */
async function withRecordList(
	principal: Principal,
	entries: { id: number; tipo: string; value: number[] }[],
	fn: () => Promise<void>,
): Promise<void> {
	const write = async (list: unknown): Promise<void> => {
		const updated = (await sql.unsafe(
			`UPDATE matrix_users SET misc = $1::text::jsonb
			 WHERE section_tipo = 'dd128' AND section_id = $2 RETURNING section_id`,
			[encodeForJsonb(list), principal.userId],
		)) as unknown[];
		if (updated.length !== 1) throw new Error('withRecordList: the user row is missing');
		clearFrontierIdentityCaches();
	};
	await write({ dd478: entries });
	try {
		await fn();
	} finally {
		await write(null);
	}
}

/** The persona: the host and its two links; on T and U the FIELDS (Gate B), never the sections. */
const SCOPED_GRANTS: FrontierGrant[] = [
	{ sectionTipo: H, tipo: H, level: 2 },
	{ sectionTipo: H, tipo: REL, level: 2 },
	{ sectionTipo: H, tipo: REL_U, level: 2 },
	...NON_SHOW_LINKS.map(({ tipo }) => ({ sectionTipo: H, tipo, level: 2 })),
	{ sectionTipo: T, tipo: T_LABEL, level: 1 },
	{ sectionTipo: T, tipo: T_HIDDEN, level: 1 },
	{ sectionTipo: T, tipo: T_REL, level: 1 },
	{ sectionTipo: T, tipo: T_OTHER, level: 1 },
	{ sectionTipo: T, tipo: T_SEL, level: 1 },
	{ sectionTipo: U, tipo: U_LABEL, level: 1 },
	{ sectionTipo: U, tipo: U_HIDDEN, level: 1 },
	{ sectionTipo: USERS, tipo: USER_LOGIN, level: 1 },
];

const ADMIN_GRANTS: FrontierGrant[] = [
	...[H, T, U].map((tipo) => ({ sectionTipo: tipo, tipo, level: 3 })),
	...[H_FILTER, REL, REL_U, ...NON_SHOW_LINKS.map(({ tipo }) => tipo)].map((tipo) => ({
		sectionTipo: H,
		tipo,
		level: 3,
	})),
	...[T_FILTER, T_LABEL, T_HIDDEN, T_REL, T_IMAGE, T_OTHER, T_SEL, T_PARENT].map((tipo) => ({
		sectionTipo: T,
		tipo,
		level: 3,
	})),
	...[U_FILTER, U_LABEL, U_HIDDEN].map((tipo) => ({ sectionTipo: U, tipo, level: 3 })),
];

type Step = { section_tipo: string; component_tipo: string };
const INTO_LABEL: Step[] = [
	{ section_tipo: H, component_tipo: REL },
	{ section_tipo: T, component_tipo: T_LABEL },
];
const INTO_HIDDEN: Step[] = [
	{ section_tipo: H, component_tipo: REL },
	{ section_tipo: T, component_tipo: T_HIDDEN },
];
const TWO_HOPS = (leaf: string, through = T_REL): Step[] => [
	{ section_tipo: H, component_tipo: REL },
	{ section_tipo: T, component_tipo: through },
	{ section_tipo: U, component_tipo: leaf },
];
const PLAIN: Step[] = [{ section_tipo: H, component_tipo: REL }];
const INTO_USER: Step[] = [
	{ section_tipo: H, component_tipo: REL_U },
	{ section_tipo: USERS, component_tipo: USER_LOGIN },
];

const exportOptions = (
	path: Step[],
	dataFormat: string,
	breakdown = 'default',
	ddo: Record<string, unknown> = {},
): Record<string, unknown> => ({
	section_tipo: H,
	lang: LANG,
	data_format: dataFormat,
	breakdown,
	ar_ddo_to_export: [{ path, ...ddo }],
	sqo: {
		section_tipo: [H],
		filter_by_locators: [{ section_tipo: H, section_id: 1 }],
		limit: 10,
		offset: 0,
	},
});

const refusalOf = (error: unknown): string => {
	const code = (error as { code?: string }).code ?? 'unknown';
	const details = (error as { details?: unknown }).details;
	return `REFUSED:${code}:${JSON.stringify(details ?? null)}`;
};

/** One export of h#1 through the tool door; the serialized answer a caller observes. */
async function exportAnswer(
	principal: Principal,
	path: Step[],
	dataFormat: 'value' | 'grid_value' = 'value',
	breakdown = 'default',
): Promise<string> {
	clearFrontierIdentityCaches();
	const context = {
		principal,
		userId: principal.userId,
		options: exportOptions(path, dataFormat, breakdown),
		background: false,
	} as ToolActionContext;
	try {
		const response: ToolResponse = await toolExportGetExportGrid(context);
		return `OK:${JSON.stringify(response.data)}`;
	} catch (error) {
		return refusalOf(error);
	}
}

/** The same export as the job opens it (media captured): its media addresses and runtime grants. */
async function capturingRun(
	principal: Principal,
	path: Step[],
	dataFormat: string,
	ddo: Record<string, unknown> = {},
): Promise<string> {
	clearFrontierIdentityCaches();
	try {
		const options = exportOptions(path, dataFormat, 'default', ddo);
		const cells: string[] = [];
		const opened = await openExportGrid(
			{ principal, options: options as never, applicationLang: LANG },
			{ captureMedia: true },
		);
		const media: string[] = [];
		for await (const line of opened.lines) {
			for (const cell of Object.values((line as { c?: Record<string, unknown> }).c ?? {})) {
				cells.push(String(cell));
			}
			const rowMedia = (line as { [EXPORT_ROW_MEDIA]?: unknown[][] })[EXPORT_ROW_MEDIA];
			for (const [, sectionTipo, sectionId, componentTipo] of rowMedia ?? []) {
				media.push(`${String(sectionTipo)}#${String(sectionId)}#${String(componentTipo)}`);
			}
		}
		const grants = [...opened.frontierGrants.values()]
			.map((grant) => `${grant.section_tipo}/${grant.component_tipo}`)
			.sort();
		const narrowed = opened.frontierRefusals.length > 0;
		return `OK:${JSON.stringify({ media, grants, narrowed, cells })}`;
	} catch (error) {
		return refusalOf(error);
	}
}

interface Grid {
	columns?: { i: number; key: string }[];
	rows?: { rec: unknown; sub?: number; c?: Record<string, unknown> }[];
}

/** One export as `row → {column key → cell}`, rows in emitted order (`rec#sub`). */
async function cellsOf(
	principal: Principal,
	path: Step[],
	dataFormat: 'value' | 'grid_value',
	breakdown = 'default',
): Promise<Record<string, Record<string, string>>> {
	const answer = await exportAnswer(principal, path, dataFormat, breakdown);
	expect(answer.startsWith('OK:'), answer).toBe(true);
	const grid = JSON.parse(answer.slice('OK:'.length)) as Grid;
	const keyOf = new Map((grid.columns ?? []).map((column) => [String(column.i), column.key]));
	const out: Record<string, Record<string, string>> = {};
	for (const row of grid.rows ?? []) {
		const cells: Record<string, string> = {};
		for (const [ordinal, cell] of Object.entries(row.c ?? {})) {
			cells[keyOf.get(ordinal) ?? `?${ordinal}`] = String(cell);
		}
		out[`${String(row.rec)}#${String(row.sub ?? 0)}`] = cells;
	}
	// floor: the export walked the record (an empty answer would pass any absence)
	expect(Object.keys(out).length).toBeGreaterThan(0);
	return out;
}

const refusedBy = (column: string): string => `REFUSED:${REFUSAL}:${JSON.stringify({ column })}`;

describe.if(DB_READY)('an export crosses a link for the fields that link shows', () => {
	beforeAll(async () => {
		await ensureSituation(S);
		await identity.install(SCOPED_GRANTS, ADMIN_GRANTS);
		await writeForeignUser();
		await writeRecords();
	}, 120_000);

	afterAll(async () => {
		expect(await removeForeignUser()).toBe(1);
		await identity.remove(true);
		expect(await dropSituation(S)).toBe(0);
		const tipos = S.nodes.map((node) => node.tipo);
		for (const tipo of tipos) await sweepActivityRows(tipo);
		let residue = 0;
		for (const tipo of tipos) residue += await countActivityRows(tipo);
		expect(residue).toBe(0);
	});

	test('the fixture is non-degenerate: both targets are OUT of the caller’s record scope', async () => {
		await writeRecords();
		clearFrontierIdentityCaches();
		expect(await isRecordInScope(H, 1, identity.scoped)).toBe(true);
		expect(await isRecordInScope(T, 1, identity.scoped)).toBe(false);
		expect(await isRecordInScope(U, 1, identity.scoped)).toBe(false);
	});

	describe('LIFT — a declared path into the target, for a field the hop shows', () => {
		for (const format of ['value', 'grid_value'] as const) {
			test(`${format}: one hop (link > shown field) — the scoped export is the admin's`, async () => {
				await writeRecords();
				const admin = await exportAnswer(identity.admin, INTO_LABEL, format);
				expect(admin).toContain(VALUE.t1);
				expect(await exportAnswer(identity.scoped, INTO_LABEL, format)).toBe(admin);
			});

			test(`${format}: two hops (link > link > shown field) — the scoped export is the admin's`, async () => {
				await writeRecords();
				const admin = await exportAnswer(identity.admin, TWO_HOPS(U_LABEL), format);
				expect(admin).toContain(VALUE.u1);
				expect(await exportAnswer(identity.scoped, TWO_HOPS(U_LABEL), format)).toBe(admin);
			});
		}

		test('two hops with only the DEEP record outside the caller’s projects', async () => {
			await writeRecords({ t: identity.myProject });
			const admin = await exportAnswer(identity.admin, TWO_HOPS(U_LABEL));
			expect(admin).toContain(VALUE.u1);
			expect(await exportAnswer(identity.scoped, TWO_HOPS(U_LABEL))).toBe(admin);
		});
	});

	describe('KEPT — what the link does not show keeps the full record rule', () => {
		test('a field the link does not show: refused by the column; lawful once the target is in my project', async () => {
			await writeRecords();
			expect(await exportAnswer(identity.admin, INTO_HIDDEN)).toContain(VALUE.t1hidden);
			expect(await exportAnswer(identity.scoped, INTO_HIDDEN)).toBe(
				refusedBy('zz el link > zz el hidden'),
			);
			// the control: the refusal above is the PROJECTS rule, nothing else
			await writeRecords({ t: identity.myProject });
			expect(await exportAnswer(identity.scoped, INTO_HIDDEN)).toContain(VALUE.t1hidden);
		});

		test('two hops, a deep field the second link does not show: refused; lawful in my project', async () => {
			await writeRecords();
			expect(await exportAnswer(identity.admin, TWO_HOPS(U_HIDDEN))).toContain(VALUE.u1hidden);
			expect(await exportAnswer(identity.scoped, TWO_HOPS(U_HIDDEN))).toBe(
				refusedBy('zz el link > zz el deep > zz el deep hidden'),
			);
			await writeRecords({ t: identity.myProject, u: identity.myProject });
			expect(await exportAnswer(identity.scoped, TWO_HOPS(U_HIDDEN))).toContain(VALUE.u1hidden);
		});

		test('a hop component the first link does not show: refused at the first hop; lawful in my project', async () => {
			await writeRecords();
			const path = TWO_HOPS(U_LABEL, T_OTHER);
			expect(await exportAnswer(identity.admin, path)).toContain(VALUE.u1);
			expect(await exportAnswer(identity.scoped, path)).toBe(
				refusedBy('zz el link > zz el other > zz el deep label'),
			);
			// t#1 mine: T_OTHER is read on a record in scope, and IT shows U_LABEL at u#1
			await writeRecords({ t: identity.myProject });
			expect(await exportAnswer(identity.scoped, path)).toContain(VALUE.u1);
		});

		test('component grants are unchanged: a shown field the caller holds no grant on is refused at Gate B', async () => {
			await writeRecords();
			await identity.setScopedGrants(SCOPED_GRANTS.filter((grant) => grant.tipo !== T_LABEL));
			try {
				expect(await exportAnswer(identity.scoped, INTO_LABEL)).toStartWith('REFUSED:perm.denied:');
			} finally {
				await identity.setScopedGrants(SCOPED_GRANTS);
			}
		});
	});

	describe('dd478 — a target the caller’s own record list keeps back is ONE opaque marker', () => {
		const PERSONAS = [
			{ who: 'a non-admin', principal: () => identity.scoped },
			{ who: 'a GLOBAL ADMIN', principal: () => identity.admin },
		];
		/** The list that leaves t#1 out (t#2 stays), and the one that leaves u#1 out. */
		const WITHOUT_T1 = [{ id: 1, tipo: T, value: [2] }];
		const WITHOUT_U1 = [{ id: 1, tipo: U, value: [2] }];
		const TOP = `${H}_${REL}`;
		/** What must never leave with a withheld t#1 / u#1. */
		const T1_SECRETS = [VALUE.t1, VALUE.t1hidden, VALUE.u1, 'zzel_target_1'];

		let RESTRICTED = '';
		beforeAll(async () => {
			// the run's INTERFACE language (the door's ambient one), never the data lang
			RESTRICTED = (await getLabels(currentApplicationLang())).restricted ?? '';
			expect(RESTRICTED).not.toBe('');
		});

		const occurrences = (haystack: string, needle: string): number =>
			haystack.split(needle).length - 1;

		for (const { who, principal } of PERSONAS) {
			test(`${who}, value format, a MULTI-TARGET cell: the withheld target is the marker in its own slot`, async () => {
				await writeRecords();
				// non-vacuity: without the list the cell carries t#1's values
				const open = await cellsOf(principal(), PLAIN, 'value');
				expect(open['1#0']?.[TOP]).toContain(VALUE.t1);
				await withRecordList(principal(), WITHOUT_T1, async () => {
					const answer = await exportAnswer(principal(), PLAIN, 'value');
					for (const secret of T1_SECRETS) expect(answer).not.toContain(secret);
					const cell = (await cellsOf(principal(), PLAIN, 'value'))['1#0']?.[TOP] ?? '';
					// ONE marker, first (t#1 is the first locator), then t#2 complete
					expect(occurrences(cell, RESTRICTED)).toBe(1);
					expect(cell.startsWith(`${RESTRICTED} | ${VALUE.t2}`), cell).toBe(true);
					expect(cell).toContain(VALUE.u2);
				});
			});

			test(`${who}, grid_value: the marker keeps its ROW in 'default' and 'rows', its COLUMN position in 'columns'`, async () => {
				await writeRecords();
				await withRecordList(principal(), WITHOUT_T1, async () => {
					const marker = `${TOP}.${TOP}`;
					const label = `${TOP}.${T}_${T_LABEL}`;
					for (const breakdown of ['default', 'rows']) {
						const cells = await cellsOf(principal(), PLAIN, 'grid_value', breakdown);
						expect(Object.keys(cells), breakdown).toEqual(['1#0', '1#1']);
						// row 0 = t#1: the marker and NOTHING else of that target
						expect(cells['1#0'], breakdown).toEqual({ [marker]: RESTRICTED });
						// row 1 = t#2: complete, and no marker
						expect(cells['1#1']?.[label], breakdown).toBe(VALUE.t2);
						expect(cells['1#1']?.[marker], breakdown).toBeUndefined();
					}
					const columns = (await cellsOf(principal(), PLAIN, 'grid_value', 'columns'))['1#0'] ?? {};
					// item 0 (t#1) is the marker's unsuffixed column; t#2's fields are item 1 (`|1`)
					expect(columns[marker]).toBe(RESTRICTED);
					expect(columns[`${TOP}.${T}_${T_LABEL}|1`]).toBe(VALUE.t2);
					expect(columns[label]).toBeUndefined();
					expect(occurrences(JSON.stringify(columns), RESTRICTED)).toBe(1);
				});
			});

			test(`${who}, a DECLARED path into the target: the column's own cell shows the marker at that position`, async () => {
				await writeRecords();
				await withRecordList(principal(), WITHOUT_T1, async () => {
					const column = `${TOP}.${T}_${T_LABEL}`;
					expect((await cellsOf(principal(), INTO_LABEL, 'value'))['1#0']).toEqual({
						[column]: `${RESTRICTED} | ${VALUE.t2}`,
					});
					expect(await cellsOf(principal(), INTO_LABEL, 'grid_value')).toEqual({
						'1#0': { [column]: RESTRICTED },
						'1#1': { [column]: VALUE.t2 },
					});
					// the first hop stops there: the deep column shows ONE marker for t#1
					const deep = `${TOP}.${T}_${T_REL}.${U}_${U_LABEL}`;
					expect((await cellsOf(principal(), TWO_HOPS(U_LABEL), 'value'))['1#0']).toEqual({
						[deep]: `${RESTRICTED} | ${VALUE.u2}`,
					});
					const answer = await exportAnswer(principal(), TWO_HOPS(U_LABEL), 'grid_value');
					for (const secret of T1_SECRETS) expect(answer).not.toContain(secret);
				});
			});

			test(`${who}, a NESTED hop (portal > portal, portal > select): the deep target withheld, its owner complete`, async () => {
				await writeRecords();
				await withRecordList(principal(), WITHOUT_U1, async () => {
					// declared: the second hop's target
					const deep = `${TOP}.${T}_${T_REL}.${U}_${U_LABEL}`;
					expect((await cellsOf(principal(), TWO_HOPS(U_LABEL), 'value'))['1#0']).toEqual({
						[deep]: `${RESTRICTED} | ${VALUE.u2}`,
					});
					// fan-out: t#1 keeps its own label; its portal AND its select each
					// show one marker for u#1; t#2's are complete
					const cells = await cellsOf(principal(), PLAIN, 'grid_value');
					expect(cells['1#0']?.[`${TOP}.${T}_${T_LABEL}`]).toBe(VALUE.t1);
					expect(cells['1#0']?.[`${TOP}.${T}_${T_REL}.${T}_${T_REL}`]).toBe(RESTRICTED);
					expect(cells['1#0']?.[`${TOP}.${T}_${T_SEL}.${T}_${T_SEL}`]).toBe(RESTRICTED);
					expect(cells['1#1']?.[`${TOP}.${T}_${T_REL}.${U}_${U_LABEL}`]).toBe(VALUE.u2);
					expect(cells['1#1']?.[`${TOP}.${T}_${T_SEL}.${U}_${U_LABEL}`]).toBe(VALUE.u2);
					const answer = await exportAnswer(principal(), PLAIN, 'value');
					expect(answer).not.toContain(VALUE.u1);
					expect(occurrences(answer, RESTRICTED)).toBe(2);
				});
			});

			test(`${who}: the marker is no media address and no runtime grant; the run is flagged narrowed`, async () => {
				await writeRecords();
				const run = async () => {
					const answer = await capturingRun(principal(), PLAIN, 'value');
					expect(answer.startsWith('OK:'), answer).toBe(true);
					return JSON.parse(answer.slice('OK:'.length)) as {
						media: string[];
						grants: string[];
						narrowed: boolean;
					};
				};
				const open = await run();
				expect(open.media).toContain(`${T}#1#${T_IMAGE}`);
				await withRecordList(principal(), WITHOUT_T1, async () => {
					const withheld = await run();
					expect(withheld.media).toEqual([`${T}#2#${T_IMAGE}`]);
					// nothing new is recorded for the marker; what t#2 leaned on is unchanged
					expect(withheld.grants).toEqual(open.grants);
					expect(withheld.narrowed).toBe(true);
				});
			});

			test(`${who}: the dedalo_raw walk keeps its own law — refused by the column`, async () => {
				await writeRecords();
				await withRecordList(principal(), WITHOUT_T1, async () => {
					expect(await capturingRun(principal(), PLAIN, 'dedalo_raw')).toBe(
						refusedBy('zz el link'),
					);
				});
			});
		}

		test('a field the link does NOT show at a withheld target keeps the refusal (no marker)', async () => {
			await writeRecords();
			await withRecordList(identity.scoped, WITHOUT_T1, async () => {
				expect(await exportAnswer(identity.scoped, INTO_HIDDEN)).toBe(
					refusedBy('zz el link > zz el hidden'),
				);
				expect(await exportAnswer(identity.scoped, TWO_HOPS(U_LABEL, T_OTHER))).toBe(
					refusedBy('zz el link > zz el other > zz el deep label'),
				);
			});
			// …and in MY project too: the list alone withholds t#1, the field is still unshown
			await writeRecords({ t: identity.myProject, u: identity.myProject });
			await withRecordList(identity.scoped, WITHOUT_T1, async () => {
				expect(await exportAnswer(identity.scoped, INTO_HIDDEN)).toBe(
					refusedBy('zz el link > zz el hidden'),
				);
			});
		});

		test('a target in MY project that my list keeps back is the marker too', async () => {
			await writeRecords({ t: identity.myProject, u: identity.myProject });
			await withRecordList(identity.scoped, WITHOUT_T1, async () => {
				expect((await cellsOf(identity.scoped, INTO_LABEL, 'value'))['1#0']).toEqual({
					[`${TOP}.${T}_${T_LABEL}`]: `${RESTRICTED} | ${VALUE.t2}`,
				});
			});
		});

		test('a list that NAMES every target changes nothing: the export is the admin’s', async () => {
			await writeRecords();
			const admin = await exportAnswer(identity.admin, TWO_HOPS(U_LABEL));
			const lists = [
				{ id: 1, tipo: T, value: [1, 2] },
				{ id: 2, tipo: U, value: [1, 2] },
			];
			await withRecordList(identity.scoped, lists, async () => {
				const answer = await exportAnswer(identity.scoped, TWO_HOPS(U_LABEL));
				expect(answer).toBe(admin);
				expect(answer).not.toContain(RESTRICTED);
			});
		});
	});

	describe('SHOW — only the link’s SHOW slot lifts a field (security review 2026-12-30)', () => {
		for (const entry of NON_SHOW_LINKS) {
			const intoHidden: Step[] = [
				{ section_tipo: H, component_tipo: entry.tipo },
				{ section_tipo: T, component_tipo: T_HIDDEN },
			];
			const intoLabel: Step[] = [
				{ section_tipo: H, component_tipo: entry.tipo },
				{ section_tipo: T, component_tipo: T_LABEL },
			];
			test(`a field named only by ${entry.name}: refused at an out-of-project target, exported at an in-project one`, async () => {
				await writeRecords();
				// non-vacuity: the path reaches the hidden value, and the link DOES lift
				// the field it shows at this very record
				expect(await exportAnswer(identity.admin, intoHidden)).toContain(VALUE.t1hidden);
				const shown = await exportAnswer(identity.scoped, intoLabel);
				expect(shown).toContain(VALUE.t1);
				expect(shown).toBe(await exportAnswer(identity.admin, intoLabel));
				for (const format of ['value', 'grid_value'] as const) {
					const answer = await exportAnswer(identity.scoped, intoHidden, format);
					expect(answer).toBe(refusedBy(`${entry.label} > zz el hidden`));
				}
				// in MY project nothing changed: the record rule admits the target
				await writeRecords({ t: identity.myProject, u: identity.myProject });
				const mine = await exportAnswer(identity.scoped, intoHidden);
				expect(mine).toContain(VALUE.t1hidden);
				expect(mine).toBe(await exportAnswer(identity.admin, intoHidden));
			});
		}
	});

	describe('PARENTS — the chain of a target only a link admitted is omitted', () => {
		const ANCESTOR = 'zzel ancestor wren';
		const WITH_PARENTS = { value_with_parents: true };
		/** t#1's parent is t#3, a record in MY project the host does not link. */
		const withAncestor = async (targetProject: number): Promise<void> => {
			await writeRecords({ t: targetProject });
			await writeRecord(T, 3, T_FILTER, identity.myProject, text(T_LABEL, ANCESTOR));
			await sql.unsafe(
				`UPDATE matrix_test SET relation = relation || $1::text::jsonb
				 WHERE section_tipo = $2 AND section_id = 1`,
				[
					encodeForJsonb({
						[T_PARENT]: [{ ...relationLocator(T_PARENT, T, 3), type: 'dd47' }],
					}),
					T,
				],
			);
		};
		const run = async (principal: Principal) => {
			const answer = await capturingRun(principal, PLAIN, 'grid_value', WITH_PARENTS);
			expect(answer.startsWith('OK:'), answer).toBe(true);
			return JSON.parse(answer.slice('OK:'.length)) as { cells: string[]; narrowed: boolean };
		};

		afterAll(async () => {
			await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1 AND section_id = 3', [T]);
		});

		test('out of my projects: the target’s values export, its ancestor chain does not, the run is narrowed', async () => {
			await withAncestor(identity.otherProject);
			// non-vacuity: the chain exists and the admin's export carries it
			expect((await run(identity.admin)).cells).toContain(ANCESTOR);
			const scoped = await run(identity.scoped);
			expect(scoped.cells).toContain(VALUE.t1);
			expect(scoped.cells).not.toContain(ANCESTOR);
			expect(scoped.narrowed).toBe(true);
		});

		test('in my projects: the chain is exported as ever, nothing is narrowed', async () => {
			await withAncestor(identity.myProject);
			const scoped = await run(identity.scoped);
			expect(scoped.cells).toContain(VALUE.t1);
			expect(scoped.cells).toContain(ANCESTOR);
			expect(scoped.cells).toEqual((await run(identity.admin)).cells);
		});
	});

	describe('USERS — a link into the Users section keeps the users rule', () => {
		test('a user outside the caller’s projects is refused by the column; one sharing a project exports', async () => {
			await writeRecords();
			expect(await exportAnswer(identity.admin, INTO_USER)).toContain(FOREIGN_LOGIN);
			// the column is named in the interface language: its first label is ours
			expect(await exportAnswer(identity.scoped, INTO_USER)).toStartWith(
				`REFUSED:${REFUSAL}:{"column":"zz el who > `,
			);
			// the control: the same link, a user of MY project
			await writeRecords({ who: identity.admin.userId });
			expect(await exportAnswer(identity.scoped, INTO_USER)).toContain('export_link_reach_admin');
		});
	});

	describe('the rule’s own seam (link_reach.ts)', () => {
		const hostLink = exportLink(null, REL, H, true);
		const bare = (sectionTipo: string, sectionId: number) => ({
			link: hostLink,
			sectionTipo,
			sectionId,
			reads: [] as string[],
			hopOnly: false,
		});

		test('PRESETS / USERS / TM notes: never lifted, whatever link reaches them', async () => {
			await writeRecords();
			clearFrontierIdentityCaches();
			const run = createExportLinkRun(100);
			// the control: the same link DOES admit an ordinary target
			expect(await exportLinkAdmits(run, identity.scoped, bare(T, 1))).toEqual([hostLink]);
			for (const kept of [
				SEARCH_PRESET_SECTION,
				TEMP_PRESET_SECTION,
				USERS,
				TM_NOTES_SECTION_TIPO,
			]) {
				expect(await exportLinkAdmits(run, identity.scoped, bare(kept, 1)), kept).toBeNull();
			}
		});

		test('a link the caller holds on no profile grant raises nothing', async () => {
			await writeRecords();
			await identity.setScopedGrants(SCOPED_GRANTS.filter((grant) => grant.tipo !== REL));
			try {
				const run = createExportLinkRun(100);
				expect(await exportLinkAdmits(run, identity.scoped, bare(T, 1))).toBeNull();
			} finally {
				await identity.setScopedGrants(SCOPED_GRANTS);
			}
		});

		test('COST: one build per link for the run, and NO statement per record', async () => {
			await writeRecords();
			clearFrontierIdentityCaches();
			const run = createExportLinkRun(50);
			const ask = (sectionId: number) =>
				exportLinkAdmits(run, identity.scoped, {
					link: hostLink,
					sectionTipo: T,
					sectionId,
					reads: [T_LABEL, T_REL],
					hopOnly: true,
				});
			// the first ask builds the link's shown set and reads the grants
			expect(await ask(1)).toEqual([hostLink]);
			const RECORDS = 400;
			const { report } = await runWithQueryTap('export link reach', async () => {
				for (let sectionId = 2; sectionId < 2 + RECORDS; sectionId++) {
					expect(await ask(sectionId)).toEqual([hostLink]);
				}
			});
			expect(report.count).toBe(0);
			expect(run.shown.size).toBe(1);
			expect(run.held.size).toBe(1);
			expect(run.kept.size).toBe(1);
			// the per-record memo is bounded by the run's limit
			expect(run.visible.size).toBe(50);
		});
	});

	describe('STRICT — the dedalo_raw media walk keeps the full law', () => {
		test('value: the lifted column captures the target’s media address; dedalo_raw: refused by the column', async () => {
			await writeRecords();
			const captured = `${T}#1#${T_IMAGE}`;
			// non-vacuity: the admin's raw run does capture the file
			expect(await capturingRun(identity.admin, PLAIN, 'dedalo_raw')).toContain(captured);
			expect(await capturingRun(identity.scoped, PLAIN, 'dedalo_raw')).toBe(
				refusedBy('zz el link'),
			);
			// the value run is lifted; the address it records is re-authorized per
			// file by the media ZIP (writers/media_zip.ts), which this rule never touches
			expect(await capturingRun(identity.scoped, PLAIN, 'value')).toContain(captured);
			// in my project the raw walk is lawful (the refusal above is the record rule)
			await writeRecords({ t: identity.myProject, u: identity.myProject });
			expect(await capturingRun(identity.scoped, PLAIN, 'dedalo_raw')).toContain(captured);
		});
	});

	describe('GRANTS — what a finished export re-asks', () => {
		test('a lifted run records exactly the runtime grants of the same run in my project', async () => {
			const grantsOf = async (path: Step[]): Promise<string[]> => {
				const answer = await capturingRun(identity.scoped, path, 'value');
				expect(answer.startsWith('OK:'), answer).toBe(true);
				return (JSON.parse(answer.slice('OK:'.length)) as { grants: string[] }).grants;
			};
			for (const path of [TWO_HOPS(U_LABEL), PLAIN]) {
				await writeRecords({ t: identity.myProject, u: identity.myProject });
				const lawful = await grantsOf(path);
				await writeRecords();
				expect(await grantsOf(path)).toEqual(lawful);
			}
			// and the declared hops' pairs are among them (Gate B's twin at runtime)
			await writeRecords();
			expect(await grantsOf(TWO_HOPS(U_LABEL))).toEqual(
				[`${T}/${T_REL}`, `${U}/${U_LABEL}`].sort(),
			);
		});
	});
});

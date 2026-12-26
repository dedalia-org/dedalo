/**
 * register_tools PANEL (get_value) — the registry ⋈ tools-tree join, WC-057.
 *
 * The panel's Active checkbox is a WRITE control: what it shows is what the
 * import writes. So the invariant worth gating is not any particular row's
 * content (that is install data) but the JOIN itself — every tool the importer
 * would scan is offered, every offered row says whether the importer can reach
 * it, and no row appears twice.
 *
 * Lives in its OWN file on purpose: register_tools_widget.test.ts mock.modules
 * core/tools/register.ts, and mock.module is process-wide — this suite must see
 * the real scanner.
 *
 * GHOST ROW. The suite DB's registry happens to contain a row for every tool
 * directory, so `on_disk === false` — the half of the join that exists BECAUSE a
 * registry outlives a deleted tool tree — was only ever asserted inside an `if`
 * that never ran. A real install does hit it (the live dedalo7_mdcat registry
 * carries `tool_leaflet_special_tools`, a PHP-era tool with no directory in this
 * engine's `tools/`), so this suite seeds its own ghost: a reserved zz-prefixed
 * registry row with no directory, deleted in afterAll. Without it the flag, the
 * warning string the client keys its disabled checkbox off, and the "no
 * checkbox over a tool the import cannot reach" rule are all untested.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { widget } from '../../src/core/area_maintenance/widgets/register_tools.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { invalidateAllToolCaches } from '../../src/core/tools/cache.ts';
import { getToolConfigValue } from '../../src/core/tools/config.ts';
import {
	TIPO,
	TOOLS_CONFIG_SECTION_TIPO,
	TOOLS_REGISTER_SECTION_TIPO,
} from '../../src/core/tools/ontology_map.ts';
import { listToolDirectories } from '../../src/core/tools/register.ts';
import { buildToolElementContext, getSuperuserUserTools } from '../../src/core/tools/registry.ts';

const ADMIN: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as Principal;

/** Reserved scratch name — `^tool_[a-z0-9_]+$` yet never a real directory. */
const GHOST = 'tool_zz_ghost_registry';
const GHOST_VERSION = '9.9.9';
const GHOST_DEVELOPER = 'ghost row (test scratch)';

/**
 * RCX-294 class (the readers' half): a LEGACY TWIN — two dd1324 rows of one name.
 * The LOW row is inactive (the admin switched the tool off: the writer addresses
 * the lowest row), the HIGH twin still says active and is planted FIRST so heap
 * order disagrees with id order. Every reader must treat the lowest row as the
 * tool: the panel lists it once and names the twin, and no reader offers the
 * tool on the twin's Active flag.
 */
const TWIN = 'tool_zz_twin_registry';
const ACTIVE_YES = [{ section_tipo: 'dd64', section_id: '1', type: 'dd96' }];
const ACTIVE_NO = [{ section_tipo: 'dd64', section_id: '2', type: 'dd96' }];
/**
 * The ghost and twin ids: past every existing row of BOTH sections (never a fixed id —
 * review F14/R3-6), set in beforeAll. Rows are swept by NAME only, never by bare id.
 */
let GHOST_SECTION_ID = 0;
let TWIN_LOW_ID = 0;
let TWIN_HIGH_ID = 0;

/** Every scratch row this file owns, by name (the ghost + the twin, both sections). */
async function cleanGhost(): Promise<void> {
	await sql.unsafe(
		`DELETE FROM matrix_tools
		 WHERE section_tipo IN ($1, $2)
		   AND string->'${TIPO.NAME}'->0->>'value' IN ($3, $4)`,
		[TOOLS_REGISTER_SECTION_TIPO, TOOLS_CONFIG_SECTION_TIPO, GHOST, TWIN],
	);
}

/**
 * One twin row: dd1324 (register: active flags, properties, DEFAULT_CONFIG) or dd996
 * (per-install CONFIG). Each value names its row, so a reader's answer shows which it used.
 */
async function plantTwin(
	sectionTipo: string,
	sectionId: number,
	active: typeof ACTIVE_YES,
): Promise<void> {
	const register = sectionTipo === TOOLS_REGISTER_SECTION_TIPO;
	await sql.unsafe(
		`INSERT INTO matrix_tools (section_tipo, section_id, string, relation, misc)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb, $5::text::jsonb)`,
		[
			sectionTipo,
			sectionId,
			encodeForJsonb({ [TIPO.NAME]: [{ id: 1, value: TWIN }] }),
			encodeForJsonb(register ? { [TIPO.ACTIVE]: active, [TIPO.ALWAYS_ACTIVE]: ACTIVE_YES } : {}),
			encodeForJsonb(
				register
					? {
							[TIPO.PROPERTIES]: [{ id: 1, value: { zz_row: sectionId } }],
							[TIPO.DEFAULT_CONFIG]: [{ id: 1, value: { zz_default_row: sectionId } }],
						}
					: { [TIPO.CONFIG]: [{ id: 1, value: { zz_install_row: sectionId } }] },
			),
		],
	);
}

beforeAll(async () => {
	// FIRST, before any write of this file (review F8): a database without the marker is refused.
	await assertTestDatabase('register_tools_panel');
	await cleanGhost();
	const [top] = (await sql.unsafe(
		'SELECT COALESCE(MAX(section_id), 0)::int AS n FROM matrix_tools WHERE section_tipo IN ($1, $2)',
		[TOOLS_REGISTER_SECTION_TIPO, TOOLS_CONFIG_SECTION_TIPO],
	)) as { n: number }[];
	GHOST_SECTION_ID = Number(top?.n ?? 0) + 1000;
	TWIN_LOW_ID = GHOST_SECTION_ID + 1000;
	TWIN_HIGH_ID = TWIN_LOW_ID + 1000;
	// $3 needs the ::text::jsonb cast — a bare bind lands as a jsonb STRING
	// scalar, not an object (matrix_write.ts uses the same cast for this reason).
	await sql.unsafe(
		`INSERT INTO matrix_tools (section_tipo, section_id, string)
		 VALUES ($1, $2, $3::text::jsonb)`,
		[
			TOOLS_REGISTER_SECTION_TIPO,
			GHOST_SECTION_ID,
			encodeForJsonb({
				[TIPO.NAME]: [{ id: 1, value: GHOST }],
				[TIPO.VERSION]: [{ id: 1, value: GHOST_VERSION }],
				[TIPO.DEVELOPER]: [{ id: 1, value: GHOST_DEVELOPER }],
			}),
		],
	);
	// HIGH first: heap order disagrees with id order, so a reader without ORDER BY meets it first.
	for (const section of [TOOLS_REGISTER_SECTION_TIPO, TOOLS_CONFIG_SECTION_TIPO]) {
		await plantTwin(section, TWIN_HIGH_ID, ACTIVE_YES);
		await plantTwin(section, TWIN_LOW_ID, ACTIVE_NO);
	}
	invalidateAllToolCaches();
});

afterAll(async () => {
	await cleanGhost();
	invalidateAllToolCaches();
	const [left] = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_tools
		 WHERE section_tipo IN ($1, $2) AND string->'${TIPO.NAME}'->0->>'value' IN ($3, $4)`,
		[TOOLS_REGISTER_SECTION_TIPO, TOOLS_CONFIG_SECTION_TIPO, GHOST, TWIN],
	)) as { n: number }[];
	expect(left?.n).toBe(0);
});

interface ToolListItem {
	name: string;
	warning: string | null;
	version: string | null;
	developer: string | null;
	installed_version: string | null;
	active: boolean;
	on_disk: boolean;
	state: 'ok' | 'outdated' | 'unregistered' | 'missing';
}

interface RegistryStateSummary {
	total: number;
	outdated: string[];
	unregistered: string[];
	missing: string[];
}

async function panel(): Promise<{
	datalist: ToolListItem[];
	errors: string[] | null;
	registry_state: RegistryStateSummary;
}> {
	const response = await (widget.getValue as NonNullable<typeof widget.getValue>)({}, ADMIN);
	return response.data as {
		datalist: ToolListItem[];
		errors: string[] | null;
		registry_state: RegistryStateSummary;
	};
}

describe('register_tools get_value', () => {
	test('every on-disk tool is offered a row', async () => {
		const { datalist } = await panel();
		const listed = new Set(datalist.map((item) => item.name));
		const missing = listToolDirectories()
			.map((entry) => entry.name)
			.filter((name) => !listed.has(name));
		expect(missing).toEqual([]);
	});

	test('rows are unique and name-sorted', async () => {
		const { datalist } = await panel();
		const names = datalist.map((item) => item.name);
		expect(new Set(names).size).toBe(names.length);
		expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
	});

	test('every row carries the two checkbox fields as booleans', async () => {
		const { datalist } = await panel();
		expect(datalist.length).toBeGreaterThan(0);
		for (const item of datalist) {
			expect(typeof item.active).toBe('boolean');
			expect(typeof item.on_disk).toBe('boolean');
		}
	});

	test('on_disk agrees with the scanner, and a false one is warned about', async () => {
		const { datalist } = await panel();
		const onDisk = new Set(listToolDirectories().map((entry) => entry.name));
		for (const item of datalist) {
			expect(item.on_disk).toBe(onDisk.has(item.name));
			if (!item.on_disk) {
				// The warning names it (the client disables the checkbox off on_disk).
				expect(item.warning?.startsWith('Not found on disk')).toBe(true);
			}
		}
	});

	test('a registered tool with no directory is served on_disk:false + the warning', async () => {
		const { datalist } = await panel();
		expect(listToolDirectories().map((entry) => entry.name)).not.toContain(GHOST);

		const row = datalist.find((item) => item.name === GHOST);
		expect(row).toEqual({
			name: GHOST,
			warning: 'Not found on disk',
			// No directory ⇒ nothing DECLARES a version; only the registry side exists.
			version: null,
			developer: GHOST_DEVELOPER,
			installed_version: GHOST_VERSION,
			// dd1354 absent → radioYes says not active; the field is still served
			// so the panel's checkbox has a value it can disable.
			active: false,
			on_disk: false,
			// No directory ⇒ the importer cannot reach it; the button is not the fix.
			state: 'missing',
		});
	});

	test('RCX-294: a legacy twin is listed ONCE, as its lowest row (inactive), with the twin named', async () => {
		const { datalist } = await panel();
		const rows = datalist.filter((item) => item.name === TWIN);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.active).toBe(false);
		expect(rows[0]?.warning).toBe(
			`Not found on disk; Duplicate registry records ${TWIN_HIGH_ID} are ignored (the lowest record is the tool)`,
		);
	});

	test('RCX-294: no reader offers the tool on the higher twin’s Active flag (always_active included)', async () => {
		invalidateAllToolCaches();
		const names = (await getSuperuserUserTools()).map((tool) => tool.name);
		expect(names).not.toContain(TWIN);
		// the element context by name addresses the lowest row (never an arbitrary twin)
		const context = await buildToolElementContext(TWIN);
		expect(context?.properties).toEqual({ zz_row: TWIN_LOW_ID });
	}, 30_000); // the element context loads the AI-capabilities module cold

	test('RCX-294 (review F2/F6/F7): the config reader serves the LOWEST twin — dd1324 default AND dd996 install config', async () => {
		invalidateAllToolCaches();
		// review R3-3/R3-7: the twin is never silent — one warning per section, naming it
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(await getToolConfigValue<unknown>(TWIN, 'zz_default_row', null)).toBe(TWIN_LOW_ID);
			expect(await getToolConfigValue<unknown>(TWIN, 'zz_install_row', null)).toBe(TWIN_LOW_ID);
			const lines = warn.mock.calls
				.map((call) => String(call[0]))
				.filter((line) => line.includes(TWIN));
			for (const section of [TOOLS_REGISTER_SECTION_TIPO, TOOLS_CONFIG_SECTION_TIPO]) {
				expect(lines.filter((line) => line.includes(`] ${section} holds`))).toHaveLength(1);
			}
			expect(lines).toHaveLength(2);
		} finally {
			warn.mockRestore();
		}
	});

	/**
	 * The panel exists to show a STALE registry, so its two version columns must
	 * come from the two sides of the join: `version` from the directory's
	 * register.json, `installed_version` from dd1324. Serving the registry into
	 * both (the bug fixed 2026-08-02) makes them equal by construction and the
	 * client's mismatch alert can never fire.
	 */
	test('version is read from disk, installed_version from the registry', async () => {
		const { datalist } = await panel();
		const { readDeclaredVersion } = await import('../../src/core/tools/register.ts');
		const byName = new Map(datalist.map((item) => [item.name, item]));
		let checked = 0;
		for (const entry of listToolDirectories()) {
			const row = byName.get(entry.name);
			expect(row).toBeDefined();
			expect(row?.version).toBe(await readDeclaredVersion(entry.dir));
			checked++;
		}
		expect(checked).toBeGreaterThan(0);
	});

	/**
	 * `state` is the widget's ONE classification of a row, and `registry_state` is
	 * that same verdict summarised for a consumer that does not walk the rows (the
	 * maintenance map's Tools node). They must agree by construction: the map went
	 * green over a red panel precisely because each view classified the raw fields
	 * itself, and the map's copy forgot the version comparison.
	 */
	test('registry_state is exactly the per-row states, summarised', async () => {
		const { datalist, registry_state } = await panel();

		expect(registry_state.total).toBe(datalist.length);
		const namesIn = (state: string) =>
			datalist.filter((item) => item.state === state).map((item) => item.name);
		expect(registry_state.outdated).toEqual(namesIn('outdated'));
		expect(registry_state.unregistered).toEqual(namesIn('unregistered'));
		expect(registry_state.missing).toEqual(namesIn('missing'));

		// …and the classification itself follows from the two sides of the join.
		for (const item of datalist) {
			const expected =
				item.on_disk === false
					? 'missing'
					: item.installed_version === null
						? 'unregistered'
						: item.version !== null && item.version !== item.installed_version
							? 'outdated'
							: 'ok';
			expect(item.state).toBe(expected);
		}
	});

	/**
	 * The suite registry holds a current row for every directory, so neither state exists
	 * unless it is BUILT (RDA-1622): one tool's rows are renamed away (its directory stays),
	 * another's version is changed; both are put back byte for byte.
	 */
	test('an unregistered and an outdated on-disk tool are exactly those two, in rows and summary', async () => {
		const before = await panel();
		const current = before.datalist.filter((item) => item.state === 'ok');
		expect(current.length).toBeGreaterThan(1);
		const [away, stale] = current as [ToolListItem, ToolListItem];
		const names = [away.name, stale.name];
		const kept = (await sql.unsafe(
			`SELECT section_id, string::text AS string FROM matrix_tools
			 WHERE section_tipo = $1 AND string->'${TIPO.NAME}'->0->>'value' IN ($2, $3)`,
			[TOOLS_REGISTER_SECTION_TIPO, ...names],
		)) as { section_id: number; string: string }[];
		expect(kept.length).toBeGreaterThanOrEqual(2);
		const setValue = (component: string, value: string, name: string) =>
			sql.unsafe(
				`UPDATE matrix_tools SET string = jsonb_set(string, $1::text[], to_jsonb($2::text))
				 WHERE section_tipo = $3 AND string->'${TIPO.NAME}'->0->>'value' = $4`,
				[`{${component},0,value}`, value, TOOLS_REGISTER_SECTION_TIPO, name],
			);
		try {
			await setValue(TIPO.NAME, GHOST, away.name);
			await setValue(TIPO.VERSION, GHOST_VERSION, stale.name);
			const { datalist, registry_state } = await panel();
			const rowOf = (name: string) => datalist.filter((item) => item.name === name);
			expect(rowOf(away.name)).toEqual([
				{
					...away,
					warning: 'Not registered tool',
					developer: null,
					installed_version: null,
					active: true,
					on_disk: true,
					state: 'unregistered',
				},
			]);
			expect(rowOf(stale.name)).toEqual([
				{ ...stale, installed_version: GHOST_VERSION, state: 'outdated' },
			]);
			const added = (now: string[], then: string[]) => now.filter((name) => !then.includes(name));
			expect(added(registry_state.unregistered, before.registry_state.unregistered)).toEqual([
				away.name,
			]);
			expect(added(registry_state.outdated, before.registry_state.outdated)).toEqual([stale.name]);
		} finally {
			for (const row of kept) {
				await sql.unsafe(
					`UPDATE matrix_tools SET string = $1::text::jsonb WHERE section_tipo = $2 AND section_id = $3`,
					[row.string, TOOLS_REGISTER_SECTION_TIPO, row.section_id],
				);
			}
			invalidateAllToolCaches();
		}
		expect((await panel()).datalist).toEqual(before.datalist);
	}, 60_000);
});

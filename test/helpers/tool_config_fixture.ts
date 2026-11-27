/**
 * A SCRATCH Tools-configuration record (dd996, matrix_tools) for one tool — the
 * install-config layer `getToolConfig` reads per key over the register default
 * (src/core/tools/config.ts). It lets a gate drive a tool whose behaviour comes
 * from SERVER config (T1-6: tool_import_marc21's map) with a config it built,
 * instead of whatever the ambient database holds.
 *
 * The row is install-global state in the marked suite database, so it is
 * created ONLY there (`assertTestDatabase`), refused when any OTHER dd996
 * record already names the tool (`readConfigMap` is last-wins, so a second row
 * would make the effective config ambiguous), and always swept.
 *
 * Direct DML, on the precedent of tool_transcription.test.ts: dd996 is a
 * matrix_tools config row with no TM or counter meaning for these gates, and
 * the address is the scratch id this helper owns and deletes first.
 */

import { sql } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { invalidateAllToolCaches } from '../../src/core/tools/cache.ts';
import { resetConfigCache } from '../../src/core/tools/config.ts';

/** The dd996 record this helper owns (deleted before every install and after). */
export const SCRATCH_CONFIG_ID = 990071;

async function deleteScratchRow(): Promise<void> {
	await sql`DELETE FROM matrix_tools WHERE section_tipo = 'dd996' AND section_id = ${SCRATCH_CONFIG_ID}`;
}

/**
 * Install `config` as `toolName`'s Tools configuration. Answers the teardown
 * (row deleted, config cache reset). Replaces any scratch config this helper
 * installed before.
 */
export async function installScratchToolConfig(
	toolName: string,
	config: Record<string, unknown>,
): Promise<() => Promise<void>> {
	await assertTestDatabase('installScratchToolConfig');
	await deleteScratchRow();
	const others = (await sql`
		SELECT section_id FROM matrix_tools
		WHERE section_tipo = 'dd996' AND string->'dd1326' @> ${JSON.stringify([{ value: toolName }])}::text::jsonb
	`) as { section_id: number }[];
	if (others.length > 0) {
		throw new Error(
			`installScratchToolConfig: dd996 record(s) ${others.map((r) => r.section_id).join(', ')} already configure '${toolName}' in the suite database — the scratch config would be ambiguous. Nothing was written.`,
		);
	}
	await sql`
		INSERT INTO matrix_tools (section_id, section_tipo, string, misc)
		VALUES (
			${SCRATCH_CONFIG_ID},
			'dd996',
			${JSON.stringify({ dd1326: [{ id: 1, value: toolName }] })}::text::jsonb,
			${JSON.stringify({ dd999: [{ id: 1, value: config }] })}::text::jsonb
		)`;
	resetConfigCache();
	return async () => {
		await deleteScratchRow();
		resetConfigCache();
	};
}

/**
 * Rewrite the scratch Tools-configuration row installed by
 * installScratchToolConfig WITHOUT resetting the config cache — the cache-
 * generation gate's way to tell a cache that stored a stale read from one that
 * did not. Refused unless the scratch row exists and names `toolName`.
 */
export async function overwriteScratchToolConfigUncached(
	toolName: string,
	config: Record<string, unknown>,
): Promise<void> {
	await assertTestDatabase('overwriteScratchToolConfigUncached');
	const updated = (await sql`
		UPDATE matrix_tools SET misc = ${JSON.stringify({ dd999: [{ id: 1, value: config }] })}::text::jsonb
		WHERE section_tipo = 'dd996' AND section_id = ${SCRATCH_CONFIG_ID}
			AND string->'dd1326' @> ${JSON.stringify([{ value: toolName }])}::text::jsonb
		RETURNING section_id`) as { section_id: number }[];
	if (updated.length !== 1) {
		throw new Error(
			`overwriteScratchToolConfigUncached: no scratch dd996 row ${SCRATCH_CONFIG_ID} for '${toolName}' — install it first. Nothing was written.`,
		);
	}
}

/** Run `fn` with `config` installed as `toolName`'s Tools configuration, swept after. */
export async function withScratchToolConfig<T>(
	toolName: string,
	config: Record<string, unknown>,
	fn: () => Promise<T>,
): Promise<T> {
	const teardown = await installScratchToolConfig(toolName, config);
	try {
		return await fn();
	} finally {
		await teardown();
	}
}

/**
 * Install `config` as `toolName`'s REGISTER DEFAULT (dd1324 / dd1633 — the layer
 * below the Tools configuration). The registered row is the suite database's
 * own, so this OVERWRITES its dd1633 value and the teardown RESTORES exactly what
 * was there (the key removed when it was absent). Refused outside the marked
 * suite database and when the tool has no single registered row.
 */
export async function installScratchRegisterDefault(
	toolName: string,
	config: Record<string, unknown>,
): Promise<() => Promise<void>> {
	await assertTestDatabase('installScratchRegisterDefault');
	const rows = (await sql`
		SELECT section_id, misc->'dd1633' AS original FROM matrix_tools
		WHERE section_tipo = 'dd1324' AND string->'dd1326' @> ${JSON.stringify([{ value: toolName }])}::text::jsonb
	`) as { section_id: number; original: unknown }[];
	if (rows.length !== 1) {
		throw new Error(
			`installScratchRegisterDefault: expected ONE registered dd1324 row for '${toolName}', found ${rows.length}. Nothing was written.`,
		);
	}
	const [{ section_id: sectionId, original }] = rows as [{ section_id: number; original: unknown }];
	await sql`
		UPDATE matrix_tools
		SET misc = jsonb_set(COALESCE(misc, '{}'::jsonb), '{dd1633}', ${JSON.stringify([{ id: 1, value: config }])}::text::jsonb)
		WHERE section_tipo = 'dd1324' AND section_id = ${sectionId}`;
	resetConfigCache();
	return async () => {
		if (original === null || original === undefined) {
			await sql`UPDATE matrix_tools SET misc = misc - 'dd1633' WHERE section_tipo = 'dd1324' AND section_id = ${sectionId}`;
		} else {
			await sql`
				UPDATE matrix_tools SET misc = jsonb_set(misc, '{dd1633}', ${JSON.stringify(original)}::text::jsonb)
				WHERE section_tipo = 'dd1324' AND section_id = ${sectionId}`;
		}
		resetConfigCache();
	};
}

/**
 * Merge `patch` into `toolName`'s REGISTERED properties (dd1324 / dd1335 — e.g.
 * `{ mode: 'edit' }`, the stamp's mode rule). The registered row is the suite
 * database's own, so this OVERWRITES its dd1335 value and the teardown RESTORES
 * exactly what was there (the key removed when it was absent) and proves it by
 * re-reading the row. Refused outside the marked suite database and when the
 * tool has no single registered row. Every tools cache is invalidated both ways
 * (the registry caches dd1335).
 */
export async function installScratchRegisterProperties(
	toolName: string,
	patch: Record<string, unknown>,
): Promise<() => Promise<void>> {
	await assertTestDatabase('installScratchRegisterProperties');
	const rows = (await sql`
		SELECT section_id, misc->'dd1335' AS original FROM matrix_tools
		WHERE section_tipo = 'dd1324' AND string->'dd1326' @> ${JSON.stringify([{ value: toolName }])}::text::jsonb
	`) as { section_id: number; original: unknown }[];
	if (rows.length !== 1) {
		throw new Error(
			`installScratchRegisterProperties: expected ONE registered dd1324 row for '${toolName}', found ${rows.length}. Nothing was written.`,
		);
	}
	const [{ section_id: sectionId, original }] = rows as [{ section_id: number; original: unknown }];
	const originalValue =
		(Array.isArray(original) ? (original[0] as { value?: unknown } | undefined)?.value : null) ??
		{};
	const merged = { ...(originalValue as Record<string, unknown>), ...patch };
	await sql`
		UPDATE matrix_tools
		SET misc = jsonb_set(COALESCE(misc, '{}'::jsonb), '{dd1335}', ${JSON.stringify([{ id: 1, value: merged }])}::text::jsonb)
		WHERE section_tipo = 'dd1324' AND section_id = ${sectionId}`;
	invalidateAllToolCaches();
	return async () => {
		if (original === null || original === undefined) {
			await sql`UPDATE matrix_tools SET misc = misc - 'dd1335' WHERE section_tipo = 'dd1324' AND section_id = ${sectionId}`;
		} else {
			await sql`
				UPDATE matrix_tools SET misc = jsonb_set(misc, '{dd1335}', ${JSON.stringify(original)}::text::jsonb)
				WHERE section_tipo = 'dd1324' AND section_id = ${sectionId}`;
		}
		invalidateAllToolCaches();
		const [after] = (await sql`
			SELECT misc->'dd1335' AS restored FROM matrix_tools WHERE section_tipo = 'dd1324' AND section_id = ${sectionId}
		`) as { restored: unknown }[];
		if (JSON.stringify(after?.restored ?? null) !== JSON.stringify(original ?? null)) {
			throw new Error(
				`installScratchRegisterProperties: '${toolName}' dd1335 was NOT restored byte-exact.`,
			);
		}
	};
}

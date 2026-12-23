/**
 * Wave S3-8 (B10_diff_sitebuilder) regression tests: SEC7-062, SEC7-191..205
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { refuseDirectives } from '../../publication/host_agent/src/rules/directives.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { activityTable } from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { replayTargetLedgers } from '../../src/diffusion/runner.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const SCRATCH_SECTION = 'zzsecw8_sec';
const SCRATCH_ELEMENT = 'zzsecw8_el';

beforeAll(async () => {
	await ensureDiffusionScratchTables();
});

afterAll(async () => {
	await assertTestDatabase('sec7_s3_wave8_diff_sitebuilder_native cleanup');
	await sql.unsafe(
		`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
		   AND relation->'dd1763'->0->>'section_tipo' = $1`,
		[SCRATCH_SECTION],
	);
});

describe('SEC7-062: replayTargetLedgers isolates removal and publication ledgers', () => {
	test('a throwing stillPresent on publication ledger does not roll back removal fence unit', async () => {
		let fenceCalls = 0;
		const res = await replayTargetLedgers(
			[
				{
					kind: 'removal',
					elementTipo: SCRATCH_ELEMENT,
					sectionTipo: SCRATCH_SECTION,
					pending: [1],
					confirmed: [],
					source: 'runner',
				} as never,
				{
					kind: 'publication',
					elementTipo: SCRATCH_ELEMENT,
					sectionTipo: SCRATCH_SECTION,
					published: [2],
					source: 'runner',
				} as never,
			],
			async (work) => {
				fenceCalls++;
				await work();
				return { acquired: true };
			},
			async () => {
				throw new Error('stillPresent boom');
			},
		);
		expect(fenceCalls).toBe(2);
		expect(res.replayed).toBe(false);
	});
});

describe('SEC7-191..205: diffusion and site_builder source contract checks', () => {
	test('SEC7-191..195: MariaDB pool timeout, deletion timestamp guards, lang_sweep abort, cancel-all, element check', () => {
		expect(read('src/diffusion/targets/mariadb/db.ts')).toContain('connectionTimeout: 5');
		expect(read('src/diffusion/targets/mediastore/media_copy_apply.ts')).toContain(
			'!Number.isFinite(sinceMs) || sinceMs > decidedAt',
		);
		expect(read('src/diffusion/targets/mariadb/lang_sweep.ts')).toContain('withClientTimeout');
		expect(read('src/diffusion/jobs/queue.ts')).toContain('for (const row of matched)');
		expect(read('src/diffusion/api/actions.ts')).toContain('getModelByTipo(elementTipo)');
		expect(read('src/diffusion/runner.ts')).toContain('table === null');
	});

	test('SEC7-196: nginx if (-f ...) rejects arbitrary variables and accepts Rule B captures', () => {
		const mediaRoot = '/srv/media';
		const withArg = [
			'location ^~ /dedalo/media/ {',
			`\tif (!-f ${mediaRoot}/.publication/pub/$arg_p) { return 404; }`,
			'\treturn 404;',
			'}',
		].join('\n');
		expect(refuseDirectives('nginx', withArg, mediaRoot)).not.toBeNull();

		const withHttp = [
			'location ^~ /dedalo/media/ {',
			`\tlocation ~ "^/dedalo/media/(?<dd_path>image/[^/]+$)" {`,
			`\t\tif (!-f ${mediaRoot}/.publication/pub/$http_x) { return 404; }`,
			`\t\talias ${mediaRoot}/$dd_path;`,
			'\t}',
			'\treturn 404;',
			'}',
		].join('\n');
		expect(refuseDirectives('nginx', withHttp, mediaRoot)).not.toBeNull();

		const ruleB = [
			'location ^~ /dedalo/media/ {',
			'\tlocation ~ "^/dedalo/media/(?<dd_path>image/thumb/[^/]*_(?<dd_s>[a-z0-9]+)_(?<dd_i>[0-9]+)\\.jpg$)" {',
			`\t\tif (!-f ${mediaRoot}/.publication/pub/\${dd_s}_\${dd_i}) { return 404; }`,
			`\t\talias ${mediaRoot}/$dd_path;`,
			'\t}',
			'\treturn 404;',
			'}',
		].join('\n');
		expect(refuseDirectives('nginx', ruleB, mediaRoot)).toBeNull();
		// SEC7-196 / RDA-493: a capture that may hold `..` names any file of the machine.
		const dots = ruleB.replace('(?<dd_s>[a-z0-9]+)', '(?<dd_s>[a-z0-9./]+)');
		expect(dots).not.toBe(ruleB);
		expect(refuseDirectives('nginx', dots, mediaRoot)).not.toBeNull();
	});

	test('SEC7-197..205: host_map, site_builder confinement/shared_tree/agents_md/resumeToken', () => {
		expect(read('publication/host_agent/src/provision/layout.ts')).toContain('HOST_MAP_UNIT');
		expect(read('publication/host_agent/src/provision/siblings.ts')).toContain('audit-rotate unit');
		expect(read('publication/host_agent/src/provision/init/run.ts')).toContain('usageErr(');
		expect(read('publication/host_agent/src/provision/init/rerun_args.ts')).toContain(
			'\\u007f-\\u009f',
		);
		expect(read('publication/site_builder/src/drivers/claude_argv.ts')).toContain('--resume=');
		expect(read('publication/site_builder/src/drivers/opencode_argv.ts')).toContain('--session=');
		expect(read('publication/site_builder/src/drivers/claude_code.ts')).toContain(
			'/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/',
		);
		expect(read('publication/site_builder/src/drivers/opencode.ts')).toContain(
			'/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/',
		);
		expect(read('publication/site_builder/src/util/shared_tree.ts')).toContain(
			'PRIVATE_CHAIN_OWNED_FROM',
		);
		expect(read('publication/site_builder/src/drivers/confinement.ts')).toContain('rootsToWalk');
		expect(read('publication/site_builder/src/context/agents_md.ts')).toContain(
			"redirect: 'manual'",
		);
	});
});

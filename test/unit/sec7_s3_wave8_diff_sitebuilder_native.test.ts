/**
 * Wave S3-8 (B10_diff_sitebuilder) regression tests: SEC7-062, SEC7-191..205
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { STAGE_DIR_NAME } from '../../publication/host_agent/src/provision/init/constants.ts';
import { rerunAfterRefusal } from '../../publication/host_agent/src/provision/init/rerun_args.ts';
import { refuseDirectives } from '../../publication/host_agent/src/rules/directives.ts';
import { claudeTurnArgv } from '../../publication/site_builder/src/drivers/claude_argv.ts';
import { opencodeTurnArgv } from '../../publication/site_builder/src/drivers/opencode_argv.ts';
import { sessionEvent } from '../../publication/site_builder/src/drivers/types.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { activityTable } from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { replayTargetLedgers } from '../../src/diffusion/runner.ts';
import { getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';

/** Milliseconds, as the pool states its options. */
const POOL_CONNECT_CEILING = 10_000;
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

describe('SEC7-191..205: diffusion and site_builder', () => {
	test('SEC7-191: a target pool gives a stalled connection up after seconds, not the default half minute', () => {
		// SEC7-192 (a withdrawal renewed while its verdict is read) is held by outcome in
		// media_copy_apply_native, SEC7-062's refusal of a tableless section in
		// diffusion_int4_row_ids_native and diffusion_runner_native; SEC7-193..195 in
		// diffusion_lang_sweep_native, diffusion_server_control, diffusion_excluded_elements_native.
		const { options } = getTargetPool('zzsecw8_pool');
		expect(Number(options.connectionTimeout)).toBeGreaterThan(0);
		expect(Number(options.connectionTimeout)).toBeLessThanOrEqual(POOL_CONNECT_CEILING);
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

	// The rest of SEC7-197..205 is held by outcome where it lives: publication/host_agent/tests
	// (provision_layout, provision_siblings, init_run), publication/site_builder/tests (sites,
	// agent_confinement).
	test("SEC7-197: a CLI's session id goes back into an argv only as one plain word", () => {
		const claude = (resumeToken: string) =>
			claudeTurnArgv({ bin: '/zz', prompt: 'p', mcpConfigPath: '/zz.json', resumeToken });
		const opencode = (resumeToken: string) =>
			opencodeTurnArgv({ bin: '/zz', prompt: 'p', resumeToken });
		for (const token of [
			'--dangerously-skip-permissions',
			'-c',
			'a b',
			'a\nb',
			'a;b',
			`a${'b'.repeat(128)}`,
		]) {
			expect(() => claude(token), token).toThrow('invalid resumeToken');
			expect(() => opencode(token), token).toThrow('invalid resumeToken');
			expect(sessionEvent(token), token).toEqual([]);
		}
		expect(claude('ses_1:a.b-c')).toContain('--resume=ses_1:a.b-c');
		expect(opencode('ses_1:a.b-c')).toContain('--session=ses_1:a.b-c');
		expect(sessionEvent('ses_1')).toEqual([{ type: 'session', resumeToken: 'ses_1' }]);
	});

	test('SEC7-199: a re-run command holding a control character is never shown', () => {
		const shown = (word: string) =>
			rerunAfterRefusal(
				`/zz/${STAGE_DIR_NAME}`,
				() => ({ text: `cd /zz && sh install.sh zzrrun ${word} -- --yes\n` }),
				['zzrrun', '--yes'],
			).join('\n');
		expect(shown("'plain word'")).toContain(
			"then re-run: cd /zz && sh install.sh zzrrun 'plain word'",
		);
		for (const control of ['\u001b[2J', '\u007f', '\u0085', '\u009b2J']) {
			const said = shown(`'${control}'`);
			expect(said).toContain('is not one line without control characters');
			expect(said).not.toContain(control);
		}
	});
});

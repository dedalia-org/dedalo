/**
 * R2 gate: tool_upload. The ingest itself (add_file / regenerate) is covered by
 * media_upload*.test.ts; this file gates the TOOL surface — the two actions and
 * the OWNERSHIP rule on the job-status wire it mounts.
 *
 * The ownership test pins an audit finding: `get_job_status` reads
 * `mediaJobs.frame(job_id)`, and that registry is SHARED with the background
 * TOOL executor, whose frames carry the handler's full report as `data` (a CSV
 * import's per-record result). Job ids are derived — `kind_pid_counter`, so
 * guessable — and the action carries `permission: null`, so before the fix any
 * caller authorized for tool_upload could read another user's report.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mediaJobs } from '../../src/core/media/jobs.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolResponse } from '../../src/core/tools/module.ts';
import { mustGet } from '../helpers/assert.ts';
import { refusalOf } from '../helpers/refusal.ts';

const OWNER_ID = 987661;
const OTHER_ID = 987662;

/** A finished job carrying a report payload, stamped with `userId` (or unowned). */
async function seedJob(userId?: number): Promise<string> {
	const record = mediaJobs.submit(
		'test_report_job',
		async () => ({ secret_report: 'another users import report' }),
		// An unowned job lives on a lane that allows one (the AV transcodes'
		// media lane): the maintenance lane refuses it (RCX-140).
		userId === undefined
			? { lane: 'media' as const }
			: { lane: 'maintenance' as const, userId },
	);
	// The worker resolves on the next tick; poll until terminal so `data` is set.
	for (let i = 0; i < 50 && mediaJobs.status(record.id)?.status === 'queued'; i++) {
		await Bun.sleep(5);
	}
	for (let i = 0; i < 50 && mediaJobs.status(record.id)?.status === 'running'; i++) {
		await Bun.sleep(5);
	}
	return record.id;
}

const seededIds: string[] = [];
afterAll(() => {
	// The registry is process-wide; drop the pfile mirrors this test minted.
	for (const id of seededIds) mediaJobs.stop(id);
});

async function callJobStatus(
	jobId: string,
	principal: Principal,
	userId: number,
): Promise<ToolResponse> {
	const loaded = await getLoadedTool('tool_upload');
	return mustGet(loaded!.module.apiActions.get_job_status, 'get_job_status').handler({
		principal,
		userId,
		background: false,
		options: { job_id: jobId },
	});
}

describe('tool_upload module', () => {
	test('loads with process_uploaded_file (record_tipo/WRITE) + get_job_status', async () => {
		const loaded = await getLoadedTool('tool_upload');
		expect(loaded).not.toBeNull();
		const actions = loaded!.module.apiActions;
		expect(Object.keys(actions).sort()).toEqual(['get_job_status', 'process_uploaded_file']);
		const upload = mustGet(actions.process_uploaded_file, 'process_uploaded_file');
		// The handler writes ONE component (its file + files_info): the pair gate.
		expect(upload.permission).toBe('record_tipo');
		expect(upload.minLevel).toBe(2);
		// The poll wire has no section/record target in its payload for a
		// declarative gate to read — it authorizes on the job record instead.
		expect(mustGet(actions.get_job_status, 'get_job_status').permission).toBeNull();
		// Nothing here forks: the transcode job is started by the ingest itself.
		expect(loaded!.module.backgroundRunnable).toBeUndefined();
	});

	// THE SELF-SERVICE CARVE-OUT REACHES THE UPLOAD (closure Step 3 review r8): the
	// `record` kind names no component, so it refused dd128/-1 for every caller —
	// root uploading its OWN user image included. record_tipo sees the
	// self-service write (dd522 is a self-editable component of one's own account).
	test('process_uploaded_file: root uploads its OWN image (dd128, dd522, -1) through the real gate; without the component it is refused', async () => {
		const loaded = await getLoadedTool('tool_upload');
		const spec = mustGet(loaded!.module.apiActions.process_uploaded_file, 'process_uploaded_file');
		const root = await resolvePrincipal(-1);
		const { assertActionPermission } = await import('../../src/core/tools/security.ts');
		expect(
			await assertActionPermission(
				spec,
				{ section_tipo: 'dd128', tipo: 'dd522', section_id: -1 },
				root,
			),
		).toEqual({ ok: true });
		// TWIN: the same target naming no component is not a record_tipo target.
		expect(
			(await assertActionPermission(spec, { section_tipo: 'dd128', section_id: -1 }, root)).ok,
		).toBe(false);
	});

	test('process_uploaded_file fails cleanly (never throws) on an unusable payload', async () => {
		const loaded = await getLoadedTool('tool_upload');
		// An unusable payload is REFUSED, not half-run: the media-context resolve
		// still throws untyped (tool_support.ts is a different sweep), so it
		// reaches the chokepoint as internal.unexpected instead of a body the
		// handler dresses up as a result.
		expect(
			mustGet(loaded!.module.apiActions.process_uploaded_file, 'process_uploaded_file').handler({
				principal: await resolvePrincipal(-1),
				userId: -1,
				background: false,
				options: {},
			}),
		).rejects.toThrow();
	});

	/**
	 * THE WIRE. The client has always sent the target tier (tool_upload.js :224 —
	 * `caller.context.target_quality`, else `features.default_target_quality`) and
	 * the handler dropped it, so every upload landed in `original` however the
	 * operator set the selector. The engine honouring a `quality` it is HANDED
	 * proves nothing about that; only reading it off the payload does.
	 *
	 * Drive an out-of-ladder tier: the failure has to be the quality gate. Rename
	 * the option key and the request gets as far as the staging lookup instead —
	 * the two messages are the discriminator, and the second half pins it.
	 */
	test('the client-supplied quality reaches the engine (the inert-selector bug)', async () => {
		const loaded = await getLoadedTool('tool_upload');
		const upload = mustGet(
			loaded!.module.apiActions.process_uploaded_file,
			'process_uploaded_file',
		);
		const options = {
			tipo: 'test99', // component_image in the test3 playground
			section_tipo: 'test3',
			section_id: 1,
			file_data: { key_dir: 'kd_wire', tmp_name: 'wire.jpg', extension: 'jpg' },
		};
		const principal = await resolvePrincipal(-1);

		const refused = await upload
			.handler({
				principal,
				userId: -1,
				background: false,
				options: { ...options, quality: 'not_a_tier' },
			})
			.then(() => null)
			.catch((error: unknown) => error as Error);
		expect(String(refused?.message)).toContain("Unknown media quality 'not_a_tier'");

		// Same payload WITHOUT the quality: it must fail somewhere else entirely,
		// so the assertion above cannot pass for an unrelated reason.
		const noQuality = await upload
			.handler({ principal, userId: -1, background: false, options })
			.then(() => null)
			.catch((error: unknown) => error as Error);
		expect(noQuality).not.toBeNull();
		expect(String(noQuality?.message)).not.toContain('media quality');
	});
});

describe('get_job_status ownership (guessable ids are not the boundary)', () => {
	test('missing / unknown job ids answer without an existence oracle', async () => {
		const principal = await resolvePrincipal(-1);
		// A refusal is a THROW carrying the registered code (ERRORS_SPEC §4).
		const missing = await refusalOf(callJobStatus('', principal, OWNER_ID));
		expect(missing.code).toBe('request.invalid');

		const unknown = await refusalOf(callJobStatus('test_report_job_1_999999', principal, OWNER_ID));
		expect(unknown.code).toBe('tool.job_not_found');
	});

	test('the OWNER reads the frame; another user gets the not-found answer', async () => {
		const jobId = await seedJob(OWNER_ID);
		seededIds.push(jobId);
		const principal = await resolvePrincipal(-1);
		// resolvePrincipal(-1) is root (a global admin), so drive the two non-admin
		// identities explicitly — the rule is per job record, not per session.
		const owner: Principal = { ...principal, userId: OWNER_ID, isGlobalAdmin: false };
		const other: Principal = { ...principal, userId: OTHER_ID, isGlobalAdmin: false };

		const mine = await callJobStatus(jobId, owner, OWNER_ID);
		expect(mine.ok).toBe(true);
		expect(mine.data).toEqual({ secret_report: 'another users import report' });

		const theirs = await refusalOf(callJobStatus(jobId, other, OTHER_ID));
		// The refusal must be indistinguishable from a non-existent job (the SAME
		// code the unknown id got above) — and it must carry NO fragment of the
		// payload: a throw has no `data` at all, and the id it names is log-only
		// coordinates, never wired.
		expect(theirs.code).toBe('tool.job_not_found');
		expect(theirs.details).toBeUndefined();

		// A global admin may read any job (the documented carve-out).
		const admin = await callJobStatus(jobId, { ...principal, isGlobalAdmin: true }, OTHER_ID);
		expect(admin.ok).toBe(true);
	});

	test('an UNOWNED job (the AV transcodes) stays readable — the path this action exists for', async () => {
		const jobId = await seedJob();
		seededIds.push(jobId);
		const principal = await resolvePrincipal(-1);
		const res = await callJobStatus(
			jobId,
			{ ...principal, userId: OTHER_ID, isGlobalAdmin: false },
			OTHER_ID,
		);
		expect(res.ok).toBe(true);
		expect(res.is_running).toBe(false);
	});
});

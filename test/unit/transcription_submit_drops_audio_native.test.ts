/**
 * tool_transcription — the on-premise engine's throwaway WAV is dropped when the
 * SUBMIT settles, on every outcome, and never handed to the poll
 * (W4 cross-authz_read:r2, review-diff S3 ×2).
 *
 * The local engine is POSTed the WAV's BYTES in the submit itself, so nothing
 * reads the file once the submit has settled. The file used to ride the enqueued
 * completion poll (`cleanup_path`), deleted only when that poll's HANDLER ran: a
 * refused or failed submit (nothing enqueued), an unloaded tool, a job stopped
 * while queued or lost to a restart each left a copy of a heritage interview on
 * disk, unmanaged.
 *
 * OUTCOMES, driven through automatic_transcription itself (the handler the wire
 * reaches — pinned below) with its seams: the transcriber config, the provider
 * and the poll scheduler are injected; the RECORD GATE (gateRecord → the write
 * door, never a seam), the media context, the WAV's location under the suite
 * media root and the cleanup run for real. The caller is the real superuser
 * principal (resolvePrincipal), which the write door grants on this record.
 *   W0 the gate is REAL even with every seam injected: an unknown non-admin
 *      user is refused on the transcription target, and the superuser is
 *      refused on a non-record media address (section_id 0) — the provider is
 *      never reached and nothing is scheduled;
 *   W1 the provider REFUSES (ok:false): the action fails as before, the WAV is
 *      gone, nothing is scheduled;
 *   W2 the provider THROWS: the error propagates, the WAV is gone;
 *   W3 the provider ACCEPTS: the poll is scheduled AFTER the WAV is gone (it is
 *      absent when the scheduler is called) and its options carry no file path.
 * FLOOR in every case: the provider really received the WAV's path, and the file
 * existed at that moment.
 *
 * SITUATION: a runtime test3 record (generic `test` TLD; test94 component_av),
 * its WAV pre-placed at the real transcribable-audio location in the suite's
 * marked media root. Record swept after; no transcript is written.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { mediaJobs } from '../../src/core/media/jobs.ts';
import { resolveMediaToolContext } from '../../src/core/media/tool_support.ts';
import { transcribableAudioLocation } from '../../src/core/media/tools/transcription.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { backgroundJobStatusResponse } from '../../src/core/tools/job_status.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import type {
	TranscribeRequest,
	TranscribeResult,
} from '../../src/core/tools/transcription_asr.ts';
import { LOCAL_ASR_ENGINE } from '../../src/core/tools/transcription_asr.ts';
import {
	type AutomaticSubmitSeams,
	automaticTranscription,
	scheduleCompletionPoll,
	tool,
} from '../../tools/tool_transcription/server/index.ts';
import { sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { refusalOf } from '../helpers/refusal.ts';

const SECTION = 'test3';
const AV = 'test94';
const TRANSCRIPT = 'test17';
const USER_ID = -1;

let recordId = 0;
let table = '';
let wavPath = '';
let superuser: Principal;

const contextFor = (
	principal: Principal = superuser,
	mediaSectionId: number = recordId,
): ToolActionContext =>
	({
		principal,
		userId: principal.userId,
		background: false,
		options: {
			media_ddo: { component_tipo: AV, section_tipo: SECTION, section_id: mediaSectionId },
			transcription_ddo: {
				component_tipo: TRANSCRIPT,
				section_tipo: SECTION,
				section_id: recordId,
			},
			source_lang: 'lg-spa',
			transcriber_quality: 'medium',
			transcriber_engine: LOCAL_ASR_ENGINE,
		},
	}) as ToolActionContext;

function placeWav(): void {
	mkdirSync(dirname(wavPath), { recursive: true });
	writeFileSync(wavPath, 'RIFF....WAVEzz-interview');
}

/** The seams: every external half injected; what the provider and the scheduler saw, recorded. */
function seamsWith(provider: (req: TranscribeRequest) => Promise<TranscribeResult>) {
	const seen = {
		submittedPath: undefined as string | undefined,
		fileAtSubmit: false,
		scheduled: [] as { options: Record<string, unknown>; fileAtSchedule: boolean }[],
	};
	const seams: AutomaticSubmitSeams = {
		transcriberConfig: async () => ({ uri: 'http://zzasr.invalid/', key: 'zz-key' }),
		provider: async (req) => {
			seen.submittedPath = req.audioPath;
			seen.fileAtSubmit = req.audioPath !== undefined && existsSync(req.audioPath);
			return provider(req);
		},
		schedule: async (options) => {
			seen.scheduled.push({ options, fileAtSchedule: existsSync(wavPath) });
			return 'zz_job';
		},
	};
	return { seams, seen };
}

beforeAll(async () => {
	await assertTestDatabase('transcription_submit_drops_audio_native');
	superuser = await resolvePrincipal(USER_ID);
	table = mustGet(await getMatrixTableFromTipo(SECTION), 'test3 table');
	recordId = await createSectionRecord(SECTION, USER_ID);
	const { spec, identity, pathOpts } = await resolveMediaToolContext({
		component_tipo: AV,
		section_tipo: SECTION,
		section_id: recordId,
	});
	wavPath = transcribableAudioLocation(spec, identity, pathOpts).absolutePath;
}, 60_000);

afterAll(async () => {
	rmSync(wavPath, { force: true });
	await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`, [
		SECTION,
		recordId,
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		recordId,
	]);
	await sweepRecordActivityRows(SECTION, [recordId]);
});

describe('automatic_transcription drops the on-premise WAV when the submit settles', () => {
	test('pin: the handler the wire reaches IS the function driven here', () => {
		expect(tool.apiActions.automatic_transcription?.handler).toBe(automaticTranscription);
	});

	test('W0 the gate is REAL under the seams: an unauthorized caller is refused before the provider', async () => {
		placeWav();
		// A user id no dd128 record carries: a non-admin principal with no profile,
		// so no section floor — the transcription target's WRITE gate refuses.
		const usersTable = mustGet(await getMatrixTableFromTipo('dd128'), 'dd128 table');
		const [row] = await sql.unsafe(
			`SELECT COALESCE(MAX(section_id), 0) + 1 AS id FROM "${usersTable}" WHERE section_tipo = 'dd128'`,
		);
		const stranger = await resolvePrincipal(Number(row?.id));
		expect(stranger.isGlobalAdmin).toBe(false);
		const { seams, seen } = seamsWith(async () => ({ ok: true, pid: 'zz-job-0', msg: 'ok' }));
		const refused = await refusalOf(automaticTranscription(contextFor(stranger), seams));
		expect(refused.code).toBe('perm.denied');
		expect(refused.coordinates?.door).toBe(
			'tool_transcription.automatic_transcription.transcription_ddo',
		);
		expect(seen.submittedPath).toBeUndefined();
		expect(seen.scheduled).toEqual([]);

		// The superuser passes the write gate on the transcript, then the media
		// READ gate refuses a non-record address (0 is refused ahead of any
		// admin bypass) — the second gateRecord runs too.
		const { seams: seams2, seen: seen2 } = seamsWith(async () => ({
			ok: true,
			pid: 'zz-job-0',
			msg: 'ok',
		}));
		const refusedMedia = await refusalOf(automaticTranscription(contextFor(superuser, 0), seams2));
		expect(refusedMedia.code).toBe('perm.out_of_scope');
		expect(refusedMedia.coordinates?.door).toBe(
			'tool_transcription.automatic_transcription.media_ddo',
		);
		expect(seen2.submittedPath).toBeUndefined();
		expect(seen2.scheduled).toEqual([]);
		rmSync(wavPath, { force: true });
	});

	test('W1 a REFUSED submit: the action fails, the WAV is gone, nothing scheduled', async () => {
		placeWav();
		const { seams, seen } = seamsWith(async () => ({ ok: false, msg: 'zz sidecar refused' }));
		const outcome = await automaticTranscription(contextFor(), seams).then(
			() => 'resolved',
			(error: unknown) => (error as { code?: string }).code,
		);
		expect(outcome).toBe('tool.dependency_unavailable');
		expect(seen.submittedPath).toBe(wavPath);
		expect(seen.fileAtSubmit).toBe(true);
		expect(existsSync(wavPath)).toBe(false);
		expect(seen.scheduled).toEqual([]);
	});

	test('W2 a submit that THROWS: the error propagates, the WAV is gone', async () => {
		placeWav();
		const failure = new Error('zz sidecar socket closed');
		const { seams, seen } = seamsWith(async () => {
			throw failure;
		});
		const outcome = await automaticTranscription(contextFor(), seams).then(
			() => 'resolved',
			(error: unknown) => error,
		);
		expect(outcome).toBe(failure);
		expect(seen.fileAtSubmit).toBe(true);
		expect(existsSync(wavPath)).toBe(false);
	});

	test('W3 an ACCEPTED submit: the WAV is gone before the poll is scheduled, which carries no path', async () => {
		placeWav();
		const { seams, seen } = seamsWith(async () => ({ ok: true, pid: 'zz-job-1', msg: 'ok' }));
		const response = await automaticTranscription(contextFor(), seams);
		expect(typeof (response.data as { pid?: unknown }).pid).toBe('string');
		// the handle of the job that SAVES: only it knows whether the text was written (RCZ-230)
		expect(response.background_job_id).toBe('zz_job');
		expect(seen.fileAtSubmit).toBe(true);
		expect(seen.scheduled).toHaveLength(1);
		expect(seen.scheduled[0]?.fileAtSchedule).toBe(false);
		expect(Object.values(seen.scheduled[0]?.options ?? {})).not.toContain(wavPath);
		expect(existsSync(wavPath)).toBe(false);
	});

	test('RDA-1417: the box is told the language of the recording, or none — never another', async () => {
		const told: Record<string, string> = {};
		for (const lang of ['lg-spa', 'lg-hun', 'lg-aar']) {
			placeWav();
			const { seams } = seamsWith(async (req) => {
				told[lang] = req.langTld2;
				return { ok: true, pid: 'zz-job-2', msg: 'ok' };
			});
			const ctx = contextFor();
			ctx.options.source_lang = lang;
			await automaticTranscription(ctx, seams);
		}
		expect(told).toEqual({ 'lg-spa': 'es', 'lg-hun': 'hu', 'lg-aar': '' });
	});

	// G2-R6: the grammar refused `/`, so every model the tool ships was refused.
	test('every model name the shipped register declares is accepted; an unsafe or oversized one is not', async () => {
		const register = JSON.parse(
			readFileSync(
				join(import.meta.dir, '..', '..', 'tools', 'tool_transcription', 'register.json'),
				'utf8',
			),
		);
		const names: string[] = [];
		JSON.stringify(register, (key, value) => {
			if (key === 'transcriber_quality' && Array.isArray(value?.value)) {
				for (const entry of value.value) names.push(entry.name);
			}
			return value;
		});
		expect(names.length).toBeGreaterThan(3);
		expect(names.some((name) => name.includes('/'))).toBe(true);
		const submit = (quality: unknown) => {
			placeWav();
			const { seams, seen } = seamsWith(async () => ({ ok: true, pid: 'zz-job-1', msg: 'ok' }));
			const ctx = contextFor();
			(ctx.options as Record<string, unknown>).transcriber_quality = quality;
			return automaticTranscription(ctx, seams).then(
				() => ({ code: 'accepted', submitted: seen.submittedPath }),
				(error: unknown) => ({
					code: (error as { code?: string }).code,
					submitted: seen.submittedPath,
				}),
			);
		};
		for (const name of names) expect((await submit(name)).code, name).toBe('accepted');
		for (const bad of [
			'',
			'../x',
			'org/../x',
			'/etc/x',
			'org//x',
			'a b',
			'x\r\ny',
			'a'.repeat(129),
			7,
		]) {
			expect(await submit(bad), String(bad)).toEqual({
				code: 'request.invalid_options',
				submitted: undefined,
			});
		}
		rmSync(wavPath, { force: true });
	});

	// the production scheduler, not the seam: the id it answers is the one the client can ask
	test('W4 the id scheduleCompletionPoll answers is a job its owner, and no other user, can read', async () => {
		// not an admin: an admin reads any job, so ownership would prove nothing
		const owner: Principal = { userId: 990_017, isGlobalAdmin: false, isDeveloper: false };
		const stranger: Principal = { ...owner, userId: 990_018 };
		const jobId = mustGet(
			await scheduleCompletionPoll(
				{
					url: 'http://zzasr.invalid/',
					key: 'zz-key',
					pid: 'zz-job-2',
					lang: 'lg-spa',
					engine: LOCAL_ASR_ENGINE,
					user_id: USER_ID,
				},
				contextFor(owner),
			),
			'the job id',
		);
		try {
			const answer = backgroundJobStatusResponse('tool_transcription', owner, owner.userId, {
				background_job_id: jobId,
			});
			const refused = await refusalOf(
				(async () =>
					backgroundJobStatusResponse('tool_transcription', stranger, stranger.userId, {
						background_job_id: jobId,
					}))(),
			);
			expect(refused.code).toBe('tool.job_not_found');
			expect(answer.ok).toBe(true);
			expect((answer.data as { status?: string }).status).toBeString();
		} finally {
			// the poll is a REAL job of the process-wide manager: left alive, it keeps the lane
			// busy for every later file of the same process (a media move refuses to run then)
			mediaJobs.stop(jobId);
			const deadline = Date.now() + 10_000;
			while (mediaJobs.laneDepths().transcription.active > 0 && Date.now() < deadline)
				await Bun.sleep(10);
		}
		const { active, queued } = mediaJobs.laneDepths().transcription;
		expect(active + queued, 'the poll job outlived its test').toBe(0);
	});
});

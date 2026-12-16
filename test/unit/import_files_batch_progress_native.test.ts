/**
 * tool_import_files — one batch of many cheap-failing files (RCZ-009, RCZ-152).
 *
 * RCZ-009. Every settled file published a frame carrying the WHOLE growing
 * `errors[]` (each frame rewrites the job's pfile and reaches every subscriber),
 * and a file that fails before any I/O awaited nothing: a `files_data` of ~174 k
 * `{}` entries (the 512 KiB options bag) was O(files × errors) synchronous
 * serialization — ~10 minutes with the event loop frozen, Stop undeliverable.
 * Now: `files_data` is bounded at the request (SERVER_REQUEST_MAX_ARRAY, charged
 * to the request budget, in the gate's extractor — before the job forks), the
 * frames are throttled and carry a bounded tail + the count, and every file is
 * one event-loop turn.
 *
 * RCZ-152. The per-file catch put `(error as Error).message` on the wire — a
 * DedaloError's LOG-ONLY message (sanitizeSegment's names the raw client
 * segment) or a raw fs text naming absolute server paths. Now the converter's
 * wire sentence.
 *
 * Every leg is an OUTCOME: the serialized frame bytes (what the pfile writes),
 * the frame shape, the event-loop turns observed DURING the batch, the report's
 * sentences. Nothing is written: every file fails before its first write (an
 * unsafe staging segment), so no bulk-process run is minted (asserted).
 */

import { describe, expect, test } from 'bun:test';
import { requestStructureLimits } from '../../src/core/api/request_budget.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { getLoadedTool, loadToolModules } from '../../src/core/tools/loader.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import { importFilesTargets } from '../../tools/tool_import_files/server/index.ts';
import { mustGet } from '../helpers/assert.ts';

const SECTION = 'test3';
/** The test3 playground's component_image. */
const MEDIA = 'test99';
const USER = 987731;
const { maxArray } = requestStructureLimits();

/** `n` entries that each fail before any I/O: an unsafe staging segment. */
function cheapFailing(n: number): Record<string, unknown>[] {
	return Array.from({ length: n }, (_, i) => ({ name: `f${i}.jpg`, key_dir: '..' }));
}

interface BatchRun {
	frames: Record<string, unknown>[];
	serializedBytes: number;
	turns: number;
	report: { errors: string[]; imported: number; bulk_process_id: number | null };
}

async function runBatch(n: number): Promise<BatchRun> {
	await loadToolModules();
	const spec = mustGet(
		(await getLoadedTool('tool_import_files'))?.module.apiActions.import_files,
		'import_files',
	);
	const frames: Record<string, unknown>[] = [];
	let serializedBytes = 0;
	// what the job manager does per frame: serialize it into the pfile
	const publishProgress = (data: object): void => {
		serializedBytes += JSON.stringify(data).length;
		frames.push(data as Record<string, unknown>);
	};
	let turns = 0;
	let ticking = true;
	const tick = (): void => {
		if (!ticking) return;
		turns += 1;
		setImmediate(tick);
	};
	setImmediate(tick);
	try {
		const response = await spec.handler({
			principal: await resolvePrincipal(-1),
			userId: USER,
			background: true,
			publishProgress,
			options: { section_tipo: SECTION, tipo: MEDIA, files_data: cheapFailing(n) },
		} as unknown as ToolActionContext);
		return { frames, serializedBytes, turns, report: response.data as BatchRun['report'] };
	} finally {
		ticking = false;
	}
}

describe('import_files: a batch of cheap-failing files (RCZ-009)', () => {
	test('A files_data past SERVER_REQUEST_MAX_ARRAY is refused at the gate, before the job forks', () => {
		let code: string | undefined;
		try {
			importFilesTargets({
				section_tipo: SECTION,
				tipo: MEDIA,
				files_data: cheapFailing(maxArray + 1),
			});
		} catch (error) {
			code = isDedaloError(error) ? error.code : String(error);
		}
		expect(code).toBe('request.budget_exceeded');
		// at the bound it passes
		expect(() =>
			importFilesTargets({
				section_tipo: SECTION,
				tipo: MEDIA,
				files_data: cheapFailing(maxArray),
			}),
		).not.toThrow();
	});

	test('B the frames are throttled and bounded: serialized bytes linear in the batch, the loop turns per file', async () => {
		const n = maxArray;
		const started = performance.now();
		const run = await runBatch(n);
		const elapsed = performance.now() - started;

		// every file reported, none imported, no run minted (nothing was written)
		expect(run.report.imported).toBe(0);
		expect(run.report.bulk_process_id).toBeNull();
		expect(run.report.errors.length).toBe(n);

		// THROTTLED: at most one frame per 200 ms of run, plus the last file's
		expect(run.frames.length).toBeLessThanOrEqual(Math.ceil(elapsed / 200) + 2);
		const last = run.frames.at(-1) as Record<string, unknown>;
		expect(last.counter).toBe(n);
		expect(last.errors_total).toBe(n);
		// BOUNDED: a frame carries a tail, never the whole list
		for (const frame of run.frames) {
			expect((frame.errors as unknown[]).length).toBeLessThanOrEqual(20);
		}
		// the whole-list republish serialized ~n²/2 error lines (≈ 100 MB at n = 2000)
		expect(run.serializedBytes).toBeLessThan(n * 200);

		// ONE TURN PER FILE: other work ran during the batch
		expect(run.turns).toBeGreaterThanOrEqual(n);
	}, 60_000);

	test('C the per-file sentence is the converter wire sentence, never the log-only message (RCZ-152)', async () => {
		const run = await runBatch(3);
		expect(run.report.errors.length).toBe(3);
		for (const line of run.report.errors) {
			expect(line.startsWith('f')).toBe(true);
			// sanitizeSegment's log-only text names the raw client segment
			expect(line).not.toContain('Unsafe path segment');
			expect(line).not.toContain("'..'");
		}
	});
});

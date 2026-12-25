/**
 * tool_diffusion run-report MODEL gate (client-side, hermetic).
 *
 * The report the diffusion tool renders is a pure function of one SSE chunk.
 * This suite pins that function. It needs no DB, no server and no browser
 * because tools/tool_diffusion/js/report_model.js imports NOTHING — that
 * constraint exists precisely so this gate can exist.
 *
 * The persisted job RECORD the terminal chunk carries is `{ok, error?, msg?,
 * errors?, …}` (WC-2026-08-15-diffusion-job-result-record): a completed run that
 * collected per-record errors is `ok:true` WITH a non-empty `errors` list
 * ("partial"), and a refusal says `ok:false` and names itself by registry code.
 *
 * THE GUARANTEES under test:
 * - the verdict comes from the server's `state` when present, and falls back to
 *   the pinned message vocabulary only when it is absent — an unrecognised
 *   chunk classifies LOUDLY as 'unknown', never optimistically as success;
 * - LOSSLESSNESS BY CONSTRUCTION: for any chunk, including one carrying fields
 *   nobody has invented yet, every path of a deep walk is either consumed by a
 *   primary zone or present in the diagnostics readout. This is the mechanical
 *   form of the "no information lost" requirement — a hand-written field list
 *   would rot silently, an enumeration cannot;
 * - the two structural defects of the old renderer stay dead: a run whose
 *   `result.tables` is a truthy `[]` still surfaces its download URLs
 *   (the rdf/xml case), and a FAILED run with no `tables` key at all still
 *   produces a full model instead of rendering nothing;
 * - the table partition never loses a row, and the server's 50-error cap is
 *   reported as a cap rather than silently presented as the whole truth.
 *
 * The panel around the report is driven once, at the end: what it says when it stops
 * following a run (RDF-39).
 *
 * NOTE the report's DOM and CSS are NOT covered here and are verified by hand — the
 * tool's client suite (client/dedalo/test/client/js/test_tool_diffusion.js) is
 * listed in `tool_suites_deferred` and gates nothing, so adding cases there
 * would buy a false sense of coverage.
 */
// Migrated to the generic `test` TLD 2026-08-19: report_model.js is pure client
// code — the chunks are fabricated, so the tipos are generic test-TLD names.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { MAX_PERSISTED_ERRORS } from '../../src/diffusion/jobs/run_report.ts';
import {
	build_report_model,
	classify_outcome,
	MSG,
	OUTCOMES,
	SEVERITY,
	tsv_errors,
	tsv_tables,
} from '../../tools/tool_diffusion/js/report_model.js';
import { FakeNode, fakeElement, serveToolClient } from '../helpers/served_tool_client.ts';

/** A minimal well-formed chunk; each test overrides only what it exercises. */
function chunk(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		process_id: 'process_diffusion_-1_test3411_test6099',
		is_running: false,
		started_at: 1785318056757,
		data: { msg: 'OK. Request done', counter: 10, total: 10 },
		total_time: '262 ms',
		errors: [],
		...overrides,
	};
}

/** Deep-walk a chunk the same way the model does, for the losslessness proof. */
function walkPaths(value: unknown, prefix = '', out: string[] = []): string[] {
	const leaves = ['result.tables', 'result.errors', 'errors'];
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		if (prefix !== '') out.push(prefix);
		return out;
	}
	for (const key of Object.keys(value as Record<string, unknown>)) {
		const path = prefix === '' ? key : `${prefix}.${key}`;
		if (leaves.includes(path)) {
			out.push(path);
			continue;
		}
		walkPaths((value as Record<string, unknown>)[key], path, out);
	}
	return out;
}

describe('classify_outcome — server state wins', () => {
	test('each server state maps to its outcome', () => {
		const cases: [string, string][] = [
			['queued', 'queued'],
			['running', 'running'],
			['completed', 'completed'],
			['failed', 'failed'],
			['cancelled', 'cancelled'],
			['interrupted', 'interrupted'],
			['gone', 'gone'],
		];
		for (const [state, expected] of cases) {
			expect(classify_outcome(chunk({ state }))).toBe(expected);
		}
	});

	test("'completed' with collected errors is PARTIAL, not success", () => {
		const sse = chunk({
			state: 'completed',
			result: {
				ok: true,
				msg: 'Partial success: 50 error(s) — see errors',
				errors: ['test6099:1204 dd_lang: locator has no section_tipo'],
			},
		});
		expect(classify_outcome(sse)).toBe('partial');
		expect(SEVERITY[classify_outcome(sse) as keyof typeof SEVERITY]).toBe('warning');
	});

	test('every outcome has a severity', () => {
		for (const outcome of OUTCOMES) {
			expect(typeof SEVERITY[outcome as keyof typeof SEVERITY]).toBe('string');
		}
	});
});

describe('classify_outcome — message fallback (chunks without state)', () => {
	test('the pinned vocabulary still classifies', () => {
		const cases: [string, string][] = [
			[MSG.done, 'completed'],
			[MSG.done_legacy, 'completed'],
			[MSG.cancelled, 'cancelled'],
			[MSG.not_found, 'gone'],
			[`${MSG.partial_prefix}50 error(s) — see errors`, 'partial'],
			[`${MSG.failed_prefix}Duplicate column name 'publicacion'`, 'failed'],
			[MSG.starting, 'queued'],
		];
		for (const [msg, expected] of cases) {
			expect(classify_outcome(chunk({ data: { msg, counter: 0, total: 0 } }))).toBe(expected);
		}
	});

	test('is_running wins over any message', () => {
		expect(classify_outcome(chunk({ is_running: true, data: { msg: MSG.done } }))).toBe('running');
	});

	test('an unrecognised message is LOUD, never a silent success', () => {
		const outcome = classify_outcome(chunk({ data: { msg: 'something nobody pinned' } }));
		expect(outcome).toBe('unknown');
		expect(SEVERITY.unknown).toBe('danger');
	});
});

describe('losslessness by construction (the acceptance gate)', () => {
	test('every walked path is consumed by a zone or present in diagnostics', () => {
		// deliberately carries fields the model was never taught about
		const sse = chunk({
			state: 'completed',
			data: {
				msg: 'OK. Request done',
				counter: 10,
				total: 10,
				section_label: 'Imagen',
				current: { section_id: 319081, time: 228138 },
				total_ms: 228138,
				future_progress_field: 'invented tomorrow',
			},
			result: {
				ok: true,
				msg: 'OK. Request done',
				tables: [{ table_name: 'image', records_count: 5, records_affected: 5 }],
				errors: [],
				future_result_field: { nested: 'also invented' },
			},
		});

		const model = build_report_model(sse, {});
		const reachable = new Set<string>([
			...model.consumed,
			...model.diagnostics.map((row: { path: string }) => row.path),
		]);

		const missing = walkPaths(sse).filter((path) => !reachable.has(path));
		expect(missing).toEqual([]);
	});

	test('an unknown field is tagged as un-curated so it is visibly raw', () => {
		const sse = chunk({ data: { msg: 'OK. Request done', counter: 1, total: 1, brand_new: 42 } });
		const model = build_report_model(sse, {});
		const row = model.diagnostics.find((r: { path: string }) => r.path === 'data.brand_new');
		expect(row).toBeDefined();
		expect(row.kind).toBe('unknown');
		expect(row.value).toBe(42);
	});

	test('the complete chunk is always kept verbatim as raw JSON', () => {
		const sse = chunk({ data: { msg: 'OK. Request done', counter: 1, total: 1 } });
		const model = build_report_model(sse, {});
		expect(JSON.parse(model.raw_json)).toEqual(sse);
	});
});

describe('tables partition', () => {
	const sse = chunk({
		state: 'completed',
		result: {
			ok: true,
			msg: 'OK. Request done',
			tables: [
				{ table_name: 'documentales', records_count: 0, records_affected: 0 },
				{ table_name: 'image', records_count: 1224190, records_affected: 1224190 },
				{ table_name: 'creditos', records_count: 0, records_affected: 0 },
				{ table_name: 'project', records_count: 590, records_affected: 570 },
			],
		},
	});

	test('no row is lost and plan order survives', () => {
		const { tables } = build_report_model(sse, {});
		expect(tables.total_count).toBe(4);
		expect(tables.nonzero_count + tables.zero_count).toBe(tables.total_count);
		expect(tables.rows.map((r: { table_name: string }) => r.table_name)).toEqual([
			'documentales',
			'image',
			'creditos',
			'project',
		]);
	});

	test('totals are the column sums, and a delta is flagged', () => {
		const { tables } = build_report_model(sse, {});
		expect(tables.totals.records_count).toBe(1224780);
		expect(tables.totals.records_affected).toBe(1224760);
		expect(tables.any_delta).toBe(true);
		expect(tables.rows.find((r: { table_name: string }) => r.table_name === 'project').delta).toBe(
			true,
		);
	});

	test('TSV carries every row including the zeros', () => {
		const model = build_report_model(sse, {});
		expect(tsv_tables(model).split('\n')).toHaveLength(5); // header + 4
	});

	test('success that wrote nothing anywhere is an ANOMALY, not a green tick', () => {
		const model = build_report_model(
			chunk({
				state: 'completed',
				result: {
					result: true,
					msg: 'OK. Request done',
					tables: [{ table_name: 'image', records_count: 0, records_affected: 0 }],
				},
			}),
			{},
		);
		expect(model.tables.all_zero).toBe(true);
		expect(model.all_zero_anomaly).toBe(true);
		expect(model.severity).toBe('warning');
		expect(model.zone_open.tables_zeros).toBe(true);
	});
});

describe('errors', () => {
	test('the server cap is reported as a cap, and raw stays byte-verbatim', () => {
		const errors = Array.from(
			{ length: 50 },
			(_, i) => `test6099:${1000 + i} dd_lang: no section_tipo`,
		);
		const model = build_report_model(
			chunk({ state: 'completed', result: { ok: true, msg: 'Partial', errors } }),
			{},
		);
		expect(model.issues.capped).toBe(true);
		expect(model.issues.raw).toHaveLength(50);
		expect(model.issues.raw).toEqual(errors);
		expect(tsv_errors(model).split('\n')).toHaveLength(50);
	});

	test('repeated per-record errors group but keep their ids', () => {
		const model = build_report_model(
			chunk({
				state: 'completed',
				result: {
					ok: true,
					msg: 'Partial',
					errors: [
						'test6099:1204 dd_lang: locator has no section_tipo',
						'test6099:1207 dd_lang: locator has no section_tipo',
					],
				},
			}),
			{},
		);
		expect(model.issues.groups).toHaveLength(1);
		expect(model.issues.groups[0].count).toBe(2);
		expect(model.issues.groups[0].ids).toEqual(['test6099:1204', 'test6099:1207']);
	});

	test('caught failures arrive as the registered sentence + code and still group by column (P2-23)', () => {
		// src/diffusion/report_line.ts: the runner's `<tipo>:<id> <column>: <message>`
		// line carries the registry sentence + code, never the thrown text — so the
		// same failure on many records is ONE group (a raw driver message varied).
		const vetted =
			'An unexpected error occurred (internal.unexpected) — row SKIPPED (field could not be resolved; previous publication kept; retried by the next run)';
		const model = build_report_model(
			chunk({
				state: 'completed',
				result: {
					ok: true,
					msg: 'Partial',
					errors: [`test6099:1204 title: ${vetted}`, `test6099:1207 title: ${vetted}`],
				},
			}),
			{},
		);
		expect(model.issues.groups).toHaveLength(1);
		expect(model.issues.groups[0].text).toBe(`title: ${vetted}`);
		expect(model.issues.groups[0].count).toBe(2);
		expect(model.issues.groups[0].ids).toEqual(['test6099:1204', 'test6099:1207']);
	});

	test('job-level errors stay distinguishable from run errors', () => {
		const model = build_report_model(
			chunk({
				state: 'failed',
				errors: ['runner died'],
				result: {
					ok: false,
					error: { code: 'diffusion.run_failed', category: 'internal', message: 'x' },
					msg: 'x',
				},
			}),
			{},
		);
		const job = model.issues.groups.filter((g: { source: string }) => g.source === 'job');
		expect(job).toHaveLength(1);
		expect(job[0].text).toBe('runner died');
	});
});

describe('the two structural defects of the old renderer stay dead', () => {
	test('defect 10.1 — files survive a truthy empty tables array', () => {
		// the old gate was `if (engine_result?.tables)`; [] is truthy, so the SQL
		// branch always won and rdf/xml download buttons were unreachable
		const model = build_report_model(
			chunk({
				state: 'completed',
				result: {
					ok: true,
					msg: 'OK. Request done',
					diffusion_class: 'diffusion_rdf',
					tables: [],
					consolidated_files: {
						merged_url: '/media/rdf/merged.rdf',
						zip_url: '/media/rdf/all.zip',
					},
				},
			}),
			{},
		);
		expect(model.format).toBe('rdf');
		expect(model.files.entries).toHaveLength(2);
		expect(model.files.entries.map((e: { kind: string }) => e.kind)).toEqual(['merged', 'zip']);
		expect(model.files.entries[0].name).toBe('merged.rdf');
	});

	test('defect 10.2 — a failure with no tables still yields a full model', () => {
		const model = build_report_model(
			chunk({
				state: 'failed',
				data: {
					msg: "Error. Diffusion run failed: Duplicate column name 'publicacion'",
					counter: 0,
					total: 10,
				},
				result: {
					ok: false,
					error: {
						code: 'diffusion.run_failed',
						category: 'internal',
						message: "Duplicate column name 'publicacion'",
						label_key: 'error_diffusion_run_failed',
						retryable: false,
					},
					msg: "Error. Diffusion run failed: Duplicate column name 'publicacion'",
				},
			}),
			{},
		);
		expect(model.outcome).toBe('failed');
		expect(model.severity).toBe('danger');
		expect(model.tables.none_reported).toBe(true);
		expect(model.causes.list).toEqual(["Duplicate column name 'publicacion'"]);
		// a danger model never hides its evidence behind a click
		expect(model.zone_open.causes).toBe(true);
		expect(model.zone_open.diagnostics).toBe(true);
		expect(model.zone_open.raw).toBe(true);
	});

	test('a list of exactly the server cap is shown as cut short, one line fewer is complete', () => {
		const capped = (count: number) =>
			build_report_model(
				chunk({
					state: 'failed',
					data: { msg: 'zz failed' },
					result: {
						ok: false,
						error: { code: 'media.not_configured', message: 'zz failed' },
						errors: Array.from({ length: count }, (_, n) => `zz error ${n}`),
					},
				}),
				{},
			).issues.capped;
		expect(capped(MAX_PERSISTED_ERRORS)).toBe(true);
		expect(capped(MAX_PERSISTED_ERRORS - 1)).toBe(false);
	});

	test('"the errors were not kept" follows a MISSING key only: an empty list says there were none', () => {
		const dropped = (kept: { errors?: string[] }) =>
			build_report_model(
				chunk({
					state: 'failed',
					data: { msg: 'zz failed' },
					result: {
						ok: false,
						error: { code: 'media.not_configured', message: 'zz failed' },
						msg: 'zz failed',
						...kept,
					},
				}),
				{},
			).causes.dropped;
		expect(dropped({ errors: [] })).toBe(false);
		expect(dropped({})).toBe(true); // control: the runner was lost
	});

	test('a multi-cause compile failure becomes a list, keeping the original', () => {
		const raw =
			"Error. Diffusion run failed: diffusion plan compile failed for element 'test3411':\n" +
			"- missing or unknown properties->diffusion->type ''\n" +
			'- unable to resolve database name';
		const model = build_report_model(
			chunk({
				state: 'failed',
				result: {
					ok: false,
					error: { code: 'diffusion.plan_compile_failed', category: 'caller', message: raw },
					msg: raw,
				},
			}),
			{},
		);
		expect(model.causes.list).toHaveLength(3);
		expect(model.causes.list[1]).toBe("missing or unknown properties->diffusion->type ''");
		expect(model.causes.raw).toBe(raw); // splitting can never lose text
	});

	test('a format that writes unreported files says so instead of showing an empty box', () => {
		const model = build_report_model(
			chunk({
				state: 'completed',
				result: {
					ok: true,
					msg: 'OK. Request done',
					diffusion_class: 'diffusion_markdown',
					tables: [],
				},
			}),
			{},
		);
		expect(model.files.entries).toHaveLength(0);
		expect(model.files.unreported_format).toBe(true);
	});
});

describe('robustness — the panel must never be the thing that breaks', () => {
	test('a falsy chunk yields the unknown skeleton rather than throwing', () => {
		const model = build_report_model(null, {});
		expect(model.outcome).toBe('unknown');
		expect(model.tables.none_reported).toBe(true);
		expect(model.issues.raw).toEqual([]);
	});

	test('subject falls back to parsing process_id, and flags that it did', () => {
		const model = build_report_model(chunk({ state: 'completed' }), {});
		expect(model.subject.element_tipo).toBe('test3411');
		expect(model.subject.section_tipo).toBe('test6099');
		expect(model.subject.derived_from_process_id).toBe(true);
	});

	test('the client launch context wins over the parsed id', () => {
		const model = build_report_model(chunk({ state: 'completed' }), {
			item: { tipo: 'test3411', label: 'Publicación en web', type: 'sql' },
			section_tipo: 'test6099',
		});
		expect(model.subject.label).toBe('Publicación en web');
		expect(model.subject.derived_from_process_id).toBe(false);
		expect(model.format).toBe('sql');
	});
});

/**
 * THE PANEL OF A RUN IT NO LONGER FOLLOWS (RDF-39) — the tool's real panel and the real
 * render_common, over fake nodes; the stream is what the network would have done.
 */
describe('a publication whose connection drops is not shown as ended', () => {
	const RUN = 'zz_run';
	const MAY_RUN = 'MAY STILL RUN';
	const NOT_STARTED = 'The publication did not start.';
	const item = { tipo: 'test3', element_tipo: 'test3', type: 'sql', label: 'Coins' };
	type Read = (frame: Record<string, unknown>) => void;
	/** What request_stream does: rejects with it, or opens a stream that carries these frames. */
	let network: { rejects?: Record<string, unknown>; frames?: Record<string, unknown>[] } = {};
	const served = serveToolClient(
		['tool_diffusion'],
		{
			ui: { create_dom_element: fakeElement, collapse_toggle_track: () => {} },
			error_text: (error: { message: string }) => error.message,
			handle_api_error: async () => {},
			time_unit_auto: String,
			data_manager: {
				set_local_db_data: async () => true,
				delete_local_db_data: async () => true,
				request_stream: async () => {
					if (network.rejects) throw network.rejects;
					return {};
				},
				read_stream: (_stream: unknown, on_read: Read, on_done: (ok: boolean) => void) => {
					for (const frame of network.frames ?? []) on_read(frame);
					on_done(false);
				},
			},
		},
		['core/common/js/api_error.js', 'core/common/js/render_common.js'],
	);
	// biome-ignore lint/suspicious/noExplicitAny: the browser globals the modules read
	const page = globalThis as any;
	const replaced: Record<string, unknown> = {
		SHOW_DEBUG: false,
		page_globals: {},
		get_label: { process_may_be_running: MAY_RUN },
		confirm: () => true,
		document: { activeElement: { blur: () => {} }, createTextNode: () => new FakeNode() },
	};
	const before = Object.keys(replaced).map((name) => [name, page[name]] as const);
	beforeAll(() => {
		Object.assign(page, replaced);
	});
	afterAll(() => {
		for (const [name, value] of before) {
			if (value === undefined) Reflect.deleteProperty(page, name);
			else page[name] = value;
		}
		rmSync(served.root, { recursive: true, force: true });
	});

	/** The panel after the run was followed (one is running) or Publish was clicked. */
	const panelAfter = async (how: 'follow' | 'publish', answer: typeof network) => {
		network = answer;
		const { render_container_bottom } = await served.load(
			'tools/tool_diffusion/js/render_tool_diffusion.js',
		);
		const { tool_diffusion } = await served.load('tools/tool_diffusion/js/tool_diffusion.js');
		const self = Object.assign(new tool_diffusion(), {
			get_tool_label: () => null,
			caller: { mode: 'edit', section_tipo: 'test3', section_id: 1 },
			active_processes: how === 'follow' ? [{ process_id: RUN, started_at: 1 }] : [],
		});
		const panel: FakeNode = render_container_bottom(self, item, [], RUN);
		const button = panel.querySelector('.publication_button') as FakeNode;
		if (how === 'publish') await button.fire('click');
		await Bun.sleep(5);
		expect(button.classes.has('loading'), 'the form is given back').toBe(false);
		return panel;
	};
	const running = {
		process_id: RUN,
		is_running: true,
		data: { msg: 'step 1', counter: 1, total: 9 },
	};

	test.each(['follow', 'publish'] as const)('a stream cut mid-run (%s)', async (how) => {
		const cut = await panelAfter(how, { frames: [running] });
		expect(cut.textContent).toContain(MAY_RUN);
		expect(cut.querySelector('.button_stop_process')?.classes.has('hide')).toBe(false);
		const ended = await panelAfter(how, { frames: [running, { ...running, is_running: false }] });
		expect(ended.textContent).not.toContain(MAY_RUN);
	});

	test('a run whose stream does not open again: why, and that it may still be going', async () => {
		const panel = await panelAfter('follow', {
			rejects: { code: 'diffusion.too_many_streams', message: 'too many' },
		});
		expect(panel.textContent).toContain('too many');
		expect(panel.textContent).toContain(MAY_RUN);
	});

	test('Publish whose answer was lost does not say it did not start; a refused one does', async () => {
		const lost = await panelAfter('publish', { rejects: { code: 'client.network', message: 'x' } });
		expect(lost.textContent).toContain(MAY_RUN);
		expect(lost.textContent).not.toContain(NOT_STARTED);
		const refused = await panelAfter('publish', { rejects: { code: 'perm.denied', message: 'x' } });
		expect(refused.textContent).toContain(NOT_STARTED);
		expect(refused.textContent).not.toContain(MAY_RUN);
	});
});

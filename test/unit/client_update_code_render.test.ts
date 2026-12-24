/**
 * client_update_code_render — the update_code widget's client contract
 * (DEC-12 gate; model: client_update_ontology_tlds_input.test.ts).
 *
 * WHAT WENT WRONG WITHOUT THIS GATE (all real, measured 2026-08-23):
 *   - the info modal's header read `versions_info.info.entity_label`, a field
 *     the server never sends → every modal opened with a BLANK header;
 *   - a "Beta updates" checkbox filtered rows whose version === 'development',
 *     a value the TS manifest never emits → a dead control;
 *   - `alert()` / `confirm()` blocked the renderer (one blocking dialog freezes
 *     CDP and every headless run);
 *   - radios minted document-wide numeric ids (`id="1"`) and version strings
 *     were injected into class tokens (`file_container 6.4.1` → two classes,
 *     one of them `6.4.1` — an invalid selector token);
 *   - `use_worker: true` in the model layer was INERT: nothing in client/
 *     reads it, while its JSDoc claimed a web worker;
 *   - the IndexedDB resume path read a key nothing wrote — dead code that this
 *     rewrite makes LIVE (render_stream persists it) and therefore load-bearing.
 *
 * TWO LAYERS:
 *   1. source-shape assertions over the widget's js (no DOM);
 *   2. the pure phase reducer (update_code_phases.js — dependency-free by
 *      design, so it imports directly) driven through the real sequences:
 *      download → … → restart → interrupted must transition to health polling,
 *      a PRE-swap interrupt is INDETERMINATE ('interrupted', no polling) —
 *      only a frame reporting a failed phase may say failed.
 *
 * Honest limit: layer 1 proves wiring shape, not rendered behaviour — the
 * browser suite (client/dedalo/test/client/js/test_update_code.js) covers the
 * rendered panel and the cross-widget bleed end to end.
 *
 * DB-less, network-less → hermetic tier.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';

const WIDGET_DIR = join(
	import.meta.dir,
	'..',
	'..',
	'client/dedalo/core/area_maintenance/widgets/update_code',
);
const render_src = readFileSync(join(WIDGET_DIR, 'js/render_update_code.js'), 'utf8');
const model_src = readFileSync(join(WIDGET_DIR, 'js/update_code.js'), 'utf8');
const css_src = readFileSync(join(WIDGET_DIR, 'css/update_code.less'), 'utf8');
const status_src = readFileSync(join(WIDGET_DIR, 'js/render_update_status.js'), 'utf8');
const COMMON_DIR = join(import.meta.dir, '..', '..', 'client/dedalo/core/common/js');
const common_src = readFileSync(join(COMMON_DIR, 'common.js'), 'utf8');
const render_common_src = readFileSync(join(COMMON_DIR, 'render_common.js'), 'utf8');
const master_labels = JSON.parse(
	readFileSync(join(import.meta.dir, '../../src/core/labels/master.json'), 'utf8'),
) as Record<string, string>;

import {
	CODE_CHANNELS,
	channel_shortfall,
	channel_shortfall_note,
	channel_token,
	honoured_channels,
	item_release,
} from '../../client/dedalo/core/area_maintenance/widgets/update_code/js/update_code_channel.js';
import {
	apply_phase_frame,
	health_poll_step,
	health_tick_verdict,
	init_phase_state,
	initial_health_poll,
	RUN_STATE_DEADLINE_MS,
	read_health_body,
	resolve_final_frame,
	resolve_health_outcome,
	run_phase_since,
	run_progress,
	running_run_step,
	SCHEMA_ROLLBACK_WAIT_MS,
	SERVER_GONE_MS,
	UPDATE_PHASES,
} from '../../client/dedalo/core/area_maintenance/widgets/update_code/js/update_code_phases.js';
import { anonymousHealthView, buildHealthPayload } from '../../src/core/api/health_payload.ts';
import {
	IMAGE_REQUEST_REFUSALS,
	imageRequestRefusal,
	widget as update_code_widget,
} from '../../src/core/area_maintenance/widgets/update_code.ts';
import { toDedaloError, toErrorBody } from '../../src/core/errors/convert.ts';
import { getServerState, setServerState } from '../../src/core/resolve/server_state.ts';
import { SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import type { UpdateRunFacts } from '../../src/core/update/boot_state.ts';

describe('update_code source shape', () => {
	test('no blocking dialogs: every confirm is ui.confirm, no alert at all', () => {
		for (const [name, src] of [
			['render_update_code.js', render_src],
			['update_code.js', model_src],
		] as const) {
			expect(/\balert\s*\(/.test(src), `${name} must not call alert()`).toBe(false);
			// every `confirm(` occurrence must be `ui.confirm(`
			const confirm_calls = src.match(/[\w.]*confirm\s*\(/g) ?? [];
			for (const call of confirm_calls) {
				expect(call.startsWith('ui.confirm'), `${name}: '${call}' must be ui.confirm(`).toBe(true);
			}
		}
		expect(render_src).toContain('ui.confirm(');
	});

	test('the dead surfaces stay dead', () => {
		// beta/'development' branch, incremental mode, numeric radio ids, the
		// ignored staging path, the inert worker flag
		expect(render_src.includes("'development' &&")).toBe(false);
		expect(render_src.includes('beta_update')).toBe(false);
		expect(model_src.includes('beta_update')).toBe(false);
		expect(render_src.includes('update_mode')).toBe(false);
		expect(model_src.includes('update_mode')).toBe(false);
		expect(model_src.includes('use_worker')).toBe(false);
		expect(render_src.includes('dedalo_source_version_local_dir')).toBe(false);
		expect(/id\s*:\s*i\s*\+\s*1/.test(render_src), 'radios must not mint numeric ids').toBe(false);
		// class token stays clean; the version travels as data
		expect(render_src).toContain("class_name\t\t: 'file_container',");
		expect(render_src).toContain('file_container.dataset.version');
		// the css no longer styles retired markup
		expect(css_src.includes('.development')).toBe(false);
		expect(css_src.includes('.servers_grid')).toBe(false);
		expect(css_src.includes('update_mode_container')).toBe(false);
		expect(css_src.includes('beta_updates_container')).toBe(false);
	});

	test('the modal header renders what the server actually sends', () => {
		expect(render_src.includes('entity_label')).toBe(false);
		expect(render_src.includes('tool_names')).toBe(false);
		expect(render_src).toContain('[info.entity, info.host].filter(Boolean)');
	});

	test('arrow-on-prototype trap removed in the model layer', () => {
		expect(model_src).toContain(
			// `channel` joined the signature on 2026-08-24 (the dev channel)
			'update_code.prototype.get_code_update_info = async function ( server, channel ) {',
		);
		expect(model_src).toContain('update_code.prototype.update_code = async function ( options ) {');
		// the 1-hour timeouts are gone with the background-job contract
		expect(model_src.includes('3600')).toBe(false);
	});

	test('both the start and the resume path stream through update_process_status', () => {
		// ONE tracker serves both paths; the mandated call lives inside it…
		// PARAMETRIZED since the restore joined (2026-08-25): the resume key is
		// the tracker's last argument, so the two jobs cannot resume as each
		// other, and BOTH keys are pinned here.
		expect(render_src).toContain('update_process_status(local_db_id, pid, pfile,');
		expect(render_src).toContain("const LOCAL_DB_ID = 'process_update_code'");
		expect(render_src).toContain("const LOCAL_DB_ID_RESTORE = 'process_restore_code'");
		// …and both paths route into it
		const track_calls = render_src.match(/track_process\(/g) ?? [];
		expect(
			track_calls.length,
			'start + resume must both call track_process',
		).toBeGreaterThanOrEqual(
			2, // the two call sites — asserted precisely below
		);
		const resume_block = render_src.slice(
			render_src.indexOf('const check_process_data'),
			render_src.indexOf('check_process_data()'),
		);
		expect(resume_block).toContain('track_process(');
		expect(resume_block).toContain('local_data.value.pid');
		expect(resume_block).toContain('local_data.value.pfile');
		// the archive digest survives the resume too (same-version installs)
		expect(resume_block).toContain('local_data.value.digest');
		const modal_block = render_src.slice(render_src.indexOf('const render_info_modal'));
		expect(modal_block).toContain('track_process(');
		expect(modal_block).toContain('file_active.sha256');
	});

	test('stream-mirror coupling: the two common.js behaviours the reducer feed rides on', () => {
		// The widget's ONLY per-chunk feed is render_stream's `.display_json_box`
		// DOM mirror (common.js exposes no per-chunk hook). That works because of
		// two behaviours this widget does not own — pinned HERE so a change to
		// common.js goes red in this gate instead of silently classifying every
		// successful update as a failure (last_phase stays null → pre-swap death):
		//  1. update_process_status hardcodes display_json:true at its
		//     render_stream call site;
		const ups = common_src.slice(common_src.indexOf('export const update_process_status'));
		expect(ups.length, 'update_process_status must exist in common.js').toBeGreaterThan(0);
		const call_site = ups.slice(0, ups.indexOf('}//end update_process_status'));
		expect(/display_json\s*:\s*true/.test(call_site), 'display_json:true at the call site').toBe(
			true,
		);
		//  2. render_stream mirrors EVERY chunk into `.display_json_box` as the
		//     JSON of the whole sse_response;
		expect(/class_name\s*:\s*'display_json_box'/.test(render_common_src)).toBe(true);
		expect(render_common_src).toContain(
			'info_node.display_json_box.textContent = JSON.stringify(sse_response',
		);
		// …and the widget actually observes that mirror.
		expect(render_src).toContain("stream_node.querySelector('.display_json_box')");
		expect(render_src).toContain('new MutationObserver(');
		// the mirror is reducer feed, not operator surface: the widget css hides
		// it (locally — the shared render_common surface is untouched)
		expect(css_src).toContain('.update_stream .display_json_box');
		expect(/\.update_stream \.display_json_box\s*\{\s*display:\s*none;/.test(css_src)).toBe(true);
	});

	test('the generic render_stream line is hidden: the track and the ending note own the outcome', () => {
		// render_stream prints "Process <seconds>" on any failed run and appends
		// a ui.show_message banner with the same sentence — position:absolute, so
		// it floated OVER the phase rows. The widget hides that line locally
		// (same precedent as the JSON mirror) instead of touching render_common.
		expect(css_src).toContain('.update_stream .process_status_node');
		expect(/>\.info_node\s*\{\s*display:\s*none;/.test(css_src)).toBe(true);
		// the live cues survive, in flow, so the row collapses with the job
		expect(/>\.button_stop_process\s*\{\s*position:\s*static;/.test(css_src)).toBe(true);
		expect(css_src).toContain('position: static !important;'); // the spinner
	});

	test('stream death vs job death: interrupted keeps the resume key, refusal renders its sentence', () => {
		// FINDING 3: a pre-swap stream death is INDETERMINATE — the tracker must
		// restore the resume key (render_stream's teardown deletes it) and say
		// "connection lost", never "failed".
		expect(render_src).toContain('const finish_interrupted');
		const interrupted_block = render_src.slice(
			render_src.indexOf('const finish_interrupted'),
			render_src.indexOf('const poll_health'),
		);
		expect(interrupted_block).toContain('data_manager.set_local_db_data(');
		expect(interrupted_block).toContain(
			// the digest rides along so a RESUMED panel can still judge a
			// same-version install (2026-08-24); the key is the tracker's own
			// parameter since the restore joined (2026-08-25), so an interrupted
			// restore is restored under the RESTORE key, never the update's
			'{ id : local_db_id, value : { pid : pid, pfile : pfile, digest : expected_digest } }',
		);
		expect(interrupted_block).toContain('update_code_connection_lost');
		// FINDING 4 (client half): a job that ENDED (final frame, is_running:false)
		// with an error but no started phase renders the refusal sentence, not a
		// blank track + generic failure. The final frame is detected on the mirror
		// and its error normalized through the shared helper.
		expect(render_src).toContain('sse_response.is_running===false');
		expect(render_src).toContain('normalize_stream_error(sse_response)');
		expect(render_src).toContain('error_text(final_error)');
		expect(render_src).toContain('update_refusal');
		expect(css_src).toContain('update_refusal');
	});

	test('phase names AND status words are label keys, defined in the master catalog', () => {
		expect(render_src).toContain("get_label['update_code_phase_'+phase_id]");
		expect(render_src).toContain("get_label['update_code_status_'+status]");
		for (const phase of UPDATE_PHASES) {
			expect(typeof master_labels[`update_code_phase_${phase}`]).toBe('string');
		}
		for (const status of ['pending', 'running', 'done', 'failed', 'skipped']) {
			expect(typeof master_labels[`update_code_status_${status}`]).toBe('string');
		}
		expect(typeof master_labels.update_code_connection_lost).toBe('string');
	});

	test('the pre-selection comment states the REAL invariant (ascending, next rung)', () => {
		// FINDING 5: the server sorts ASCENDING (code_manifest.ts); index 0 is
		// the next legal rung, not "the newest". A comment claiming newest-first
		// would mislead a future fix into pre-selecting the LAST entry.
		expect(render_src.includes('newest-first')).toBe(false);
		expect(render_src).toContain('assertLinearUpgrade');
	});

	test('the picker keeps its pinned storage key and inline no-server error', () => {
		expect(render_src).toContain(
			"render_servers_list( value, 'CODE_SERVERS', 'dedalo.update_code.server' )",
		);
		expect(render_src).toContain("servers_list.classList.add('empty')");
		expect(render_src).toContain('update_code_no_server_selected');
	});

	test('the development refusal happens on the panel, before any picker', () => {
		const panel = render_src.slice(
			render_src.indexOf('const get_content_data_edit'),
			render_src.indexOf('}//end get_content_data_edit'),
		);
		expect(panel).toContain('update_code_dev_refused');
		expect(panel).toContain('button_submit.disabled = true');
		// the modal no longer carries the (post-confirm) refusal
		const modal = render_src.slice(render_src.indexOf('const render_info_modal'));
		expect(modal.includes('dedalo_entity')).toBe(false);
	});
});

describe('update_code phase reducer (pure)', () => {
	/** Frame helper: everything before `upto` done, `upto` running. */
	function frame_at(upto: string) {
		const idx = UPDATE_PHASES.indexOf(upto);
		return {
			phase: upto,
			phases: UPDATE_PHASES.map((id: string, i: number) => ({
				id,
				status: i < idx ? 'done' : i === idx ? 'running' : 'pending',
			})),
			version: '6.4.0',
			expected_version: '6.4.1',
		};
	}

	test('restart-then-interrupted transitions to health polling (resume key era over)', () => {
		// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
		let state: any = init_phase_state('6.4.1');
		for (const phase of ['download', 'verify', 'extract', 'deps', 'preflight', 'swap', 'restart']) {
			state = apply_phase_frame(state, frame_at(phase));
			expect(state.mode).toBe('streaming');
			expect(state.last_phase).toBe(phase);
		}
		const before = state;
		state = apply_phase_frame(state, { interrupted: true });
		expect(state.mode).toBe('polling');
		// pure: the previous state is untouched
		expect(before.mode).toBe('streaming');
	});

	test('a PRE-swap interrupt is INDETERMINATE: interrupted, not failed, no polling', () => {
		// The server-side job is not tied to the SSE stream: a dropped connection
		// during a long deps/preflight leaves the job running, and it may swap
		// minutes later. Only a frame reporting a failed phase may say failed.
		// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
		let state: any = init_phase_state('6.4.1');
		state = apply_phase_frame(state, frame_at('download'));
		state = apply_phase_frame(state, frame_at('extract'));
		state = apply_phase_frame(state, { interrupted: true });
		expect(state.mode).toBe('interrupted');

		// a stream that dies before ANY frame is equally indeterminate
		// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
		let blank: any = init_phase_state('6.4.1');
		blank = apply_phase_frame(blank, { interrupted: true });
		expect(blank.mode).toBe('interrupted');
		expect(blank.last_phase).toBeNull();
	});

	test('a failed phase and a rollback frame end the run without interruption', () => {
		// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
		let state: any = init_phase_state('6.4.1');
		state = apply_phase_frame(state, {
			phase: 'verify',
			phases: [
				{ id: 'download', status: 'done' },
				{ id: 'verify', status: 'failed' },
			],
			message: 'checksum mismatch',
		});
		expect(state.mode).toBe('failed');
		expect(state.message).toBe('checksum mismatch');

		// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
		let rolled: any = init_phase_state('6.4.1');
		rolled = apply_phase_frame(rolled, {
			phase: 'health',
			rollback: { performed: true, to: '6.4.0' },
			message: 'health check failed',
		});
		expect(rolled.mode).toBe('rolled_back');
	});

	test('health outcomes: match → updated, mismatch → rolled back, silence → gone', () => {
		// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
		let state: any = init_phase_state('6.4.1');
		state = apply_phase_frame(state, frame_at('restart'));
		state = apply_phase_frame(state, { interrupted: true, message: 'restarting' });

		expect(resolve_health_outcome(state, '6.4.1').outcome).toBe('updated');
		const rolled = resolve_health_outcome(state, '6.4.0');
		expect(rolled.outcome).toBe('rolled_back');
		expect(resolve_health_outcome(state, null).outcome).toBe('server_gone');
	});

	test('a failed boot migration is never an update, whatever the version says (U-01)', () => {
		// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
		let state: any = init_phase_state('6.4.1');
		state = apply_phase_frame(state, frame_at('restart'));
		state = apply_phase_frame(state, { interrupted: true, message: 'restarting' });

		// schema untouched: a rollback is still due — keep watching
		expect(resolve_health_outcome(state, '6.4.1', null, 'failed', false).outcome).toBe(
			'schema_failed',
		);
		// schema moved, or unknown (read as moved): needs a human restore, now
		expect(resolve_health_outcome(state, '6.4.1', null, 'failed', true).outcome).toBe(
			'needs_restore',
		);
		expect(resolve_health_outcome(state, '6.4.1', null, 'failed', null).outcome).toBe(
			'needs_restore',
		);
		expect(resolve_health_outcome(state, '6.4.1', null, 'ok').outcome).toBe('updated');
		// an older server publishes no boot_schema: the version compare stands
		expect(resolve_health_outcome(state, '6.4.1', null, null).outcome).toBe('updated');
	});
});

describe('read_health_body — which /health answers are a server that came back', () => {
	const body = (extra: Record<string, unknown>) => ({ version: '7.0.0-beta.7', ...extra });

	test('200 is back; a 503 is back only as a verdict (failed migration, database ahead)', () => {
		expect(read_health_body(200, body({})).version).toBe('7.0.0-beta.7');
		expect(read_health_body(503, body({ boot_schema: 'ok' })).version).toBeNull();
		expect(
			read_health_body(503, body({ boot_schema: 'failed', boot_schema_moved: false })),
		).toMatchObject({
			version: '7.0.0-beta.7',
			boot_schema: 'failed',
			boot_schema_moved: false,
			data_ahead: false,
		});
		// the deliberate restore of older code across a data version: done, not healthy
		const ahead = read_health_body(
			503,
			body({
				boot_schema: 'ok',
				data_version: { state: 'ahead', installed: '7.1.0', code: '7.0.0' },
			}),
		);
		expect(ahead).toMatchObject({ version: '7.0.0-beta.7', data_ahead: true });
		expect(ahead.data_unreachable).toBe(false);
		// a database of an earlier major (a v6 database): the server IS back and stays
		// red until it is migrated — a verdict, never "still restarting"
		// (WC-2026-11-19-data-version-unreachable)
		const unreachable = read_health_body(
			503,
			body({ boot_schema: 'ok', data_version: { state: 'unreachable' } }),
		);
		expect(unreachable).toMatchObject({
			version: '7.0.0-beta.7',
			data_unreachable: true,
			data_ahead: false,
		});
		// only as a 503 verdict: a 200 carrying the word is just a server that is back
		expect(read_health_body(200, body({ data_version: { state: 'unreachable' } }))).toMatchObject({
			version: '7.0.0-beta.7',
			data_unreachable: false,
		});
		expect(read_health_body(503, body({ data_version: { state: 'pending' } })).version).toBeNull();
		expect(read_health_body(503, null).version).toBeNull();
	});

	test('the update run rides along; the new tree answering is not the end while it runs', () => {
		const run = { run_id: 'r1', state: 'SCHEMA_APPLIED' };
		expect(read_health_body(200, body({ update_run: run })).run).toEqual(run);
		expect(read_health_body(200, body({})).run).toBeNull();
		expect(run_progress(null)).toBe('none');
		for (const state of [
			'CODE_SWAPPED',
			'ONTOLOGY_APPLIED',
			'SCHEMA_APPLIED',
			'DATA_APPLIED',
			'VERIFIED',
		]) {
			expect(run_progress({ state })).toBe('running');
		}
		expect(run_progress({ state: 'CONFIRMED' })).toBe('confirmed');
		expect(run_progress({ state: 'NEEDS_DB_RESTORE' })).toBe('needs_restore');
		expect(run_progress({ state: 'ROLLED_BACK_CODE' })).toBe('rolling_back');
		for (const state of ['MANUAL', 'ABANDONED', 'FAILED_PRE_SWAP', 'REFUSED']) {
			expect(run_progress({ state })).toBe('failed');
		}
	});

	test('the data-ahead and data-unreachable sentences ship in the label master', () => {
		expect(master_labels.update_code_data_ahead).toBeString();
		expect(master_labels.update_code_data_unreachable).toBeString();
	});
});

describe('update_code terminal frame (resolve_final_frame)', () => {
	// The 2026-08-24 museum-probe false FAILURE: a fast install lands
	// swap→restart→done inside ONE SSE poll beat, so the client sees a track
	// frozen at an early phase PLUS the terminal frame — whose `data` is the
	// job's RETURN ENVELOPE (mediaJobs overwrites the last payload), never a
	// phase snapshot. That envelope is wire truth and decides the ending.
	const terminal = (body: Record<string, unknown>, errors: string[] = []) => ({
		is_running: false,
		data: body,
		errors,
	});

	test('a done envelope naming the installed version is SUCCESS despite a frozen track', () => {
		// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
		let state: any = init_phase_state('7.0.1');
		state = apply_phase_frame(state, {
			phase: 'preflight',
			phases: [{ id: 'preflight', status: 'running' }],
		}); // …then the beats stop
		const ending = resolve_final_frame(state, {
			is_running: false,
			data: { msg: 'OK. Installed Dédalo 7.0.1 (clean).', ok: true, data: { version: '7.0.1' } },
			errors: [],
		});
		expect(ending).toEqual({ outcome: 'updated', version: '7.0.1' });
	});

	test('an error envelope / error list names the failure', () => {
		const refused = resolve_final_frame(
			// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer
			init_phase_state('7.0.1') as any,
			// envelope v2 failure body: the sentence is `error.message`. `msg` is a
			// handler extension key emitted on SUCCESS only, so a fixture carrying
			// it on ok:false would test a shape the server cannot send.
			terminal({
				ok: false,
				error: { code: 'update.failed', message: 'Error. Release checksum mismatch' },
			}),
		);
		expect(refused?.outcome).toBe('failed');
		expect(refused?.message).toContain('checksum');

		const errored = resolve_final_frame(
			// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer
			init_phase_state('7.0.1') as any,
			terminal({ ok: true }, ['Error. Code update failed']),
		);
		expect(errored?.outcome).toBe('failed');
		expect(errored?.message).toContain('Code update failed');
	});

	test('a frame that decides nothing stays null (caller keeps its heuristics)', () => {
		for (const frame of [
			null,
			{ is_running: true, data: null, errors: [] },
			{ is_running: false, data: null, errors: [] },
			{ is_running: false, data: { unexpected: 'shape' }, errors: [] },
		]) {
			// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer
			expect(resolve_final_frame(init_phase_state('7.0.1') as any, frame as any)).toBeNull();
		}
	});

	test('the renderer consults it before concluding failure (source shape)', () => {
		expect(render_src).toContain('resolve_final_frame(state, final_frame)');
		expect(render_src).toContain("ending.outcome==='updated'");
	});
});

// ---------------------------------------------------------------------------
// The terminal envelope is NOT a health confirmation.
//
// `on_done`'s stream_final branch used to force every phase — 'health'
// included — to 'done' and call finish_success() straight off an ok:true
// terminal frame. But that envelope is emitted BEFORE the restart
// (code_update.ts returns it, THEN the process dies), while the rollback
// sentinel still reads "pending". So the panel declared the update a success
// without ever asking /health whether the new tree boots, and reported exactly
// the same success when the engine came back rolled back onto the old version.
// The docs promise a health confirmation; this pins that the code performs one.
// ---------------------------------------------------------------------------
describe('a terminal ok frame hands off to health polling, never straight to success', () => {
	test('the success branch keeps the health phase open and polls', () => {
		// The branch must not mark 'health' done…
		const branch = render_src.slice(
			render_src.indexOf("if (ending && ending.outcome==='updated')"),
		);
		const body = branch.slice(0, branch.indexOf('return'));
		expect(body).toContain("p.id==='health' ? 'running' : 'done'");
		// …must enter polling mode with an expected_version…
		expect(body).toContain("mode				: 'polling'");
		expect(body).toContain('state.expected_version || ending.version');
		// …and must actually call the poller, not finish_success.
		expect(body).toContain('poll_health()');
		expect(body).not.toContain('finish_success');
	});

	test('resolve_health_outcome needs the expected_version this branch supplies', () => {
		// WHY the `state.expected_version || ending.version` fallback is
		// load-bearing: on the panel-RESUME path expected_version is null, and
		// a null one turns a perfectly good update into a 'rolled_back' report.
		const resumed = { ...init_phase_state(null), mode: 'polling' };
		expect(resolve_health_outcome(resumed, '7.0.1').outcome).toBe('rolled_back');

		const carried = { ...init_phase_state('7.0.1'), mode: 'polling' };
		expect(resolve_health_outcome(carried, '7.0.1').outcome).toBe('updated');
		// …and the old version still reads as a rollback, which is the point.
		expect(resolve_health_outcome(carried, '7.0.0').outcome).toBe('rolled_back');
	});

	test('a PRERELEASE install: the expectation is the IDENTITY, exactly — never its bare triple', () => {
		// The job names what it installs by the identity /health will answer
		// (code_update.ts: restart frame `expected_version`, envelope `release`).
		// Since the identity walk (design step 9c) the door walks WITHIN a triple,
		// so the rolled-back tree answers the same triple: a triple match would
		// read every such rollback as an update. Gate 15 runs the whole table.
		const exact = { ...init_phase_state('7.0.1-beta.2'), mode: 'polling' };
		expect(resolve_health_outcome(exact, '7.0.1-beta.2').outcome).toBe('updated');
		expect(resolve_health_outcome(exact, '7.0.1-beta.1').outcome).toBe('rolled_back');
		expect(resolve_health_outcome(exact, '7.0.1').outcome).toBe('rolled_back');
		// rc.1 → 7.0.1 rolled back: /health answers rc.1, which a triple match took for 7.0.1
		const release = { ...init_phase_state('7.0.1'), mode: 'polling' };
		for (const old of ['7.0.1-rc.1', '7.0.1-beta.6', '7.0.1.dev', '7.0.0']) {
			expect(resolve_health_outcome(release, old).outcome, old).toBe('rolled_back');
		}
		// the resume path reads the identity from the final envelope's `release`
		const ending = resolve_final_frame(init_phase_state(null), {
			is_running: false,
			data: { ok: true, data: { version: '7.0.1', release: '7.0.1-beta.2' } },
		});
		expect(ending).toEqual({ outcome: 'updated', version: '7.0.1-beta.2' });
	});
});

// ---------------------------------------------------------------------------
// THE SAME-VERSION VERDICT (2026-08-24, dev channel).
// The frame stream dies at the swap by design, so /health decides "updated" vs
// "rolled back". On a dev-channel install the version is IDENTICAL on both
// sides of that swap: comparing it reports success for a rollback just as
// eagerly as for a landed update. The installed archive digest is the token
// that moves, and the manifest item already carries it (file.sha256).
// ---------------------------------------------------------------------------
describe('resolve_health_outcome on a same-version (dev channel) install', () => {
	const NEW = 'a'.repeat(64);
	const OLD = 'b'.repeat(64);

	/** A panel mid-poll after a same-version install of the archive NEW. */
	// biome-ignore lint/suspicious/noExplicitAny: plain-JS reducer, untyped by design
	const polling = (): any => ({
		...init_phase_state('7.0.1', NEW),
		mode: 'polling',
	});

	test('the SAME version with the NEW digest is an update', () => {
		expect(resolve_health_outcome(polling(), '7.0.1', NEW).outcome).toBe('updated');
	});

	test('the SAME version with the OLD digest is a ROLLBACK — the case a version compare misses', () => {
		expect(resolve_health_outcome(polling(), '7.0.1', OLD).outcome).toBe('rolled_back');
	});

	test('silence is still server_gone, digest or not', () => {
		expect(resolve_health_outcome(polling(), null, null).outcome).toBe('server_gone');
	});

	test('a server that publishes NO digest falls back to the version verdict', () => {
		// An install running code older than this feature answers /health without
		// install_digest. Reporting every such update as a rollback would be worse
		// than the imprecision it replaces.
		expect(resolve_health_outcome(polling(), '7.0.1', null).outcome).toBe('updated');
	});

	test('a RELEASE install (no expected digest) keeps the version verdict exactly', () => {
		const release = { ...init_phase_state('7.0.1'), mode: 'polling' };
		expect(resolve_health_outcome(release, '7.0.1', OLD).outcome).toBe('updated');
		expect(resolve_health_outcome(release, '7.0.0', OLD).outcome).toBe('rolled_back');
	});
});

// ---------------------------------------------------------------------------
// THE WAIVE-BACKUP CONTROL (2026-08-25). A code update REFUSES without a recent
// DATABASE backup, and the refusal sentence names `waive_backup` as the way
// through — a flag ONLY the drills could send, so a stale backup was a dead end
// for every operator. Source-shape gates, same reason as the switch below: the
// wiring lives in a DOM factory this suite cannot boot.
// ---------------------------------------------------------------------------
describe('update_code waive-backup control', () => {
	test('the flag reaches the wire, strictly and only as a boolean', () => {
		// The server reads `options.waive_backup === true` (code_update.ts). If
		// the client never puts the key in the bag, the checkbox is decoration.
		expect(/options\s*:\s*\{[^}]*waive_backup/s.test(model_src)).toBe(true);
		// a truthy stray must never be what disarms a guard — on BOTH sides
		expect(model_src).toContain('options.waive_backup === true');
	});

	test('the control is offered only when the backup gate is actually in the way', () => {
		// The server's `backup_fresh` check is `ok` exactly when the pipeline will
		// not refuse on this account. Rendering the waiver unconditionally would
		// invite an operator to disarm a guard that is not blocking anything.
		// via the shared predicate (see the ONE-predicate test below), which is
		// where the `backup_fresh` / `state!=='ok'` decision actually lives
		expect(render_src).toContain('backup_waiver_check(self.value?.consumer)');
		expect(/if\s*\(backup_check\)\s*\{/.test(render_src)).toBe(true);
	});

	test('the checkbox is a wrapping label, and its note carries the caution', () => {
		// house pattern (dev_channel_row / move_lang): the <label> WRAPS the input,
		// so there is no id/for pair to keep in sync.
		// the row is SHARED with the ontology modal (render_update_status.js)
		const status_src = readFileSync(join(WIDGET_DIR, 'js/render_update_status.js'), 'utf8');
		expect(status_src).toContain('export const build_waive_backup_row');
		expect(status_src).toContain('label.prepend(input)');
		expect(status_src).toContain('dd_note waive_backup_note state_warning');
		expect(render_src).toContain("build_waive_backup_row(check, 'update_code_waive_backup')");
	});

	test('a waived backup is restated in the final confirm', () => {
		// The checkbox is one click; the consequence is that the database is not
		// restorable. The last gate must say so, and via ui.confirm (never a
		// native dialog — see the blocking-dialogs test above).
		expect(render_src).toContain('update_code_waive_backup_confirm');
		// that the box's STATE travels is driven in the browser: test_update_code.js,
		// 'Update sends the STATE of the box'
	});

	test('the modal reads a FRESH panel value, not the one build() seeded', () => {
		// self.value is read at build() time and backup freshness AGES: a panel
		// left open across the deadline would hide the only control that lets the
		// operator proceed.
		expect(render_src).toContain('self.value = fresh_value');
	});

	test('the backup is the MODAL’s concern: the panel never shows backup_fresh', () => {
		// 2026-11-06 simplification: the panel shows version, blocks, actions;
		// the backup freshness + waiver live in the version modal only, on ONE
		// exported predicate.
		const status_src = readFileSync(join(WIDGET_DIR, 'js/render_update_status.js'), 'utf8');
		expect(status_src).toContain('export const backup_waiver_check');
		expect(status_src).toContain("el.id==='backup_fresh'");
		// backup + maintenance mode are the modal's (waiver / switch), never the panel's
		expect(status_src).toContain("const MODAL_CHECKS = ['backup_fresh', 'maintenance_mode']");
		expect(render_src).toContain('panel_blocked(consumer)');
		expect(render_src).not.toContain('consumer.ready===false');
		expect(status_src).not.toContain('update_code_ready_with_waiver');
		expect(render_src).toContain('backup_waiver_check(self.value?.consumer)');
	});

	test('the panel is re-stated from the value the modal reads', () => {
		// otherwise the modal and the panel behind it can show one fact in two
		// states. The root is content_data: Details sits below the actions.
		expect(/refresh_readiness\(content_data/.test(render_src)).toBe(true);
		// …and when there is no readiness block to replace (the FALLBACK painting,
		// a payload without `consumer`), the whole half is rendered again rather
		// than left stranded on version+build. See the browser suite for the
		// behavioural gate on refresh_readiness itself.
		expect(render_src).toContain('render_consumer_half(fresh_value.consumer)');
		expect(readFileSync(join(WIDGET_DIR, 'js/render_update_status.js'), 'utf8')).toContain(
			'export const refresh_readiness',
		);
	});

	test('its labels are defined in the master catalog', () => {
		for (const key of [
			'update_code_waive_backup',
			'update_code_waive_backup_note',
			'update_code_waive_backup_confirm',
		]) {
			expect(typeof master_labels[key], `${key} missing from master.json`).toBe('string');
		}
	});

	test('the row is styled in the MODAL footer, never under .role_body', () => {
		// The panel's own switch lives under `.role_body >.dev_channel_row`; a
		// selector pointing there for a node that renders in the modal footer
		// matches NOTHING and the styles simply vanish (the same silent failure
		// the `>` test below gates for the nodes that moved into a role block).
		expect(css_src).not.toContain('.role_body >.waive_backup_row');
		expect(css_src).toContain('.waive_backup_row');
		expect(css_src).toContain('>.waive_backup_check');
		expect(css_src).toContain('>.dd_note.waive_backup_note');
	});
});

// ---------------------------------------------------------------------------
// THE RESTORE CONTROL (2026-08-25). The DECISION it makes — whether to demand
// the downgrade waiver — is exercised in the browser suite; what is pinned here
// is what that decision is computed FROM, because reading the wrong version
// string is invisible in the DOM until a dev-channel install meets it.
// ---------------------------------------------------------------------------
describe('update_code restore control', () => {
	test('the downgrade decision is the SERVER’s rule on the SERVER’s engine facts (U-07)', () => {
		// code_restore.ts restoreChangesCode: a change is another RELEASE IDENTITY,
		// or two KNOWN digests that differ. The modal used to compare the DATA
		// triple (engine.version), which every beta of one triple shares — beta.5
		// over beta.7 asked for no waiver while the server (now) refuses it.
		// Executed, not spelled: the decision is extracted and run on fixtures.
		expect(render_src).toContain(
			'export const render_restore_modal = function( self, point, body_response, engine )',
		);
		const decision =
			/const running\s+= engine \|\| \{\}[\s\S]*?const version_changes\s+= [^\n]*(?:\n\t+\|\|[^\n]*)*/.exec(
				render_src,
			)?.[0];
		expect(decision, 'the decision block moved — update this gate').toBeDefined();
		const changes = new Function(
			'engine',
			'point',
			`${decision as string}\nreturn version_changes`,
		) as (engine: object, point: object) => boolean;
		const A = 'a'.repeat(64);
		const B = 'b'.repeat(64);
		const beta7 = { engine_version: '7.0.0-beta.7', install_digest: A, version: '7.0.0' };
		// same data triple, another identity → change
		expect(changes(beta7, { version: '7.0.0-beta.5', data_version: '7.0.0', digest: B })).toBe(
			true,
		);
		// same identity, other KNOWN digest → change
		expect(changes(beta7, { version: '7.0.0-beta.7', digest: B })).toBe(true);
		// same identity, same digest → none
		expect(changes(beta7, { version: '7.0.0-beta.7', digest: A })).toBe(false);
		// an unknown digest on either side is no evidence: the identity decides
		expect(changes(beta7, { version: '7.0.0-beta.7', digest: null })).toBe(false);
		expect(
			changes({ ...beta7, install_digest: null }, { version: '7.0.0-beta.7', digest: B }),
		).toBe(false);
		// an unreadable point always asks
		expect(changes(beta7, { version: null, digest: A })).toBe(true);
		// …and the panel hands it the payload's engine, never the page global.
		expect(
			/render_restore_modal\(self, point, body_response, consumer\.engine \|\| \{\}\)/.test(
				render_src,
			),
		).toBe(true);
		expect(
			/render_restore_modal\([^)]*page_globals/.test(render_src),
			'the restore modal must never be handed a page global as the running version',
		).toBe(false);
	});

	test('a blocked point’s tooltip is its OWN reason, and every reason id has a label', () => {
		// The reason ids are code_restore.ts's RestoreBlockReason. A missing label
		// used to fall back to the not-bootable sentence, which contradicted the
		// green `bootable` pill the same row draws.
		const status_src = readFileSync(join(WIDGET_DIR, 'js/render_update_status.js'), 'utf8');
		expect(status_src).toContain(
			"get_label['update_code_restore_reason_' + point.restorable_reason]",
		);
		const restore_src = readFileSync(
			join(import.meta.dir, '../../src/core/update/code_restore.ts'),
			'utf8',
		);
		const reasons = /export type RestoreBlockReason =([^;]+);/.exec(restore_src)?.[1] ?? '';
		const ids = [...reasons.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
		expect(ids.length).toBeGreaterThan(0);
		for (const id of ids) {
			expect(
				typeof master_labels[`update_code_restore_reason_${id}`],
				`update_code_restore_reason_${id} missing from master.json`,
			).toBe('string');
		}
	});

	test('the waiver label carries the %s the client substitutes', () => {
		// Both halves of one bug: the confirm header printed a raw %s nobody
		// substituted, and the waiver label had no %s for the .replace() that
		// names the target version.
		expect(render_src).toContain(".replace('%s', to_version");
		expect(master_labels.update_code_restore_confirm_downgrade).toContain('%s');
		expect(master_labels.update_code_restore_confirm).not.toContain('%s');
	});
});

// ---------------------------------------------------------------------------
// THE DEVELOPER-BUILDS SWITCH (2026-08-24). Source-shape gates: the wiring
// these behaviours need is spread across a DOM factory this suite cannot boot,
// so the gate is that the load-bearing lines exist and stay honest.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// GATE 14, THE CONSUMER (RELEASE_IDENTITY_DESIGN §2.8 item 2). The panel's
// switch became a 3-way choice — published / prereleases / developer builds —
// sent as `options.channel`. The decisions live in the dependency-free leaf
// update_code_channel.js and are EXECUTED here; the wiring into the DOM factory
// (which this tier cannot boot) is pinned by source shape below.
//
// AN OLDER MASTER: every v7 master since 2026-08-24 parses the token as
// `channel === 'dev' ? 'dev' : 'master'` (before that it read no channel at
// all) — it never REFUSES `prerelease`, it answers it as a release ask, and its
// answer carries no `info.channels`. So there is nothing to retry; what must
// not happen is that answer passing for "there are no prereleases".
// ---------------------------------------------------------------------------
describe('update_code channel choice (gate 14, consumer half)', () => {
	/**
	 * The older master's channel parse, built FROM ITS SHIPPED BYTES: the line is
	 * vendored byte-exact (test/fixtures/release_identity/legacy_channel_parse.json)
	 * and checked against the tag's own blob below. Parsed, never re-typed: a
	 * line in any other shape throws here instead of passing for the old parse.
	 */
	const LEGACY = JSON.parse(
		readFileSync(
			join(import.meta.dir, '../fixtures/release_identity/legacy_channel_parse.json'),
			'utf8',
		),
	) as { tag: string; path: string; line: string };
	const legacyParse =
		/^\s*channel: options\.channel === '([a-z]+)' \? '([a-z]+)' : '([a-z]+)',$/.exec(LEGACY.line);
	if (legacyParse === null)
		throw new Error(`vendored legacy parse is not a channel ternary: ${LEGACY.line}`);
	const [, legacyMatch, legacyThen, legacyElse] = legacyParse;
	const legacyMasterChannel = (channel: unknown) =>
		channel === legacyMatch ? legacyThen : legacyElse;
	/** An older master's answer: the manifest of the channel it parsed, no `info.channels`. */
	const legacyAnswer = (asked: string, files: Record<string, unknown>[] = []) => ({
		info: { version: '7.0.0', date: 'd', entity_id: 1, entity: 'e', host: 'h' },
		files: legacyMasterChannel(asked) === 'dev' ? files : files.filter((f) => !f.channel),
	});
	const currentAnswer = (channels: string[], files: Record<string, unknown>[] = []) => ({
		info: { version: '7.0.0', date: 'd', entity_id: 1, entity: 'e', host: 'h', channels },
		files,
	});

	test('the ladder, in order, and the token for a choice: exact or the release channel', () => {
		expect([...CODE_CHANNELS]).toEqual(['master', 'prerelease', 'dev']);
		for (const token of CODE_CHANNELS) expect(channel_token(token)).toBe(token);
		for (const junk of ['Prerelease', 'beta', '', undefined, null, 1, {}]) {
			expect(channel_token(junk)).toBe('master');
		}
	});

	// The vendored line IS the shipped one. Needs the tag's objects: a shallow
	// CI checkout has none, and says so in the test name instead of passing.
	const tagBlob = Bun.spawnSync(['git', 'show', `${LEGACY.tag}:${LEGACY.path}`], {
		cwd: join(import.meta.dir, '../..'),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (tagBlob.exitCode === 0) {
		test(`the vendored legacy parse is byte-exact in ${LEGACY.tag}:${LEGACY.path}`, () => {
			expect(tagBlob.stdout.toString().split('\n')).toContain(LEGACY.line);
		});
	} else {
		test.skip(`the vendored legacy parse vs ${LEGACY.tag} (tag not in this clone — shallow checkout)`, () => {});
	}

	test('the shipped parse answers a prerelease ask as a release ask, never a refusal', () => {
		expect(legacyMasterChannel('prerelease')).toBe('master');
		expect(legacyMasterChannel('dev')).toBe('dev');
	});

	test('an OLDER master (no info.channels) answering a prerelease ask is read as "not offered"', () => {
		const answer = legacyAnswer('prerelease', [{ version: '7.0.1' }]);
		expect(honoured_channels('prerelease', answer)).toEqual(['master']);
		expect(channel_shortfall('prerelease', answer)).toEqual(['prerelease']);
		expect(channel_shortfall_note('prerelease', answer)).toBe(
			'update_code_channel_not_offered_prerelease',
		);
	});

	test('a CURRENT master says every rung it honoured; the shortfall follows the ladder', () => {
		expect(channel_shortfall('prerelease', currentAnswer(['master', 'prerelease']))).toBeNull();
		expect(channel_shortfall('prerelease', currentAnswer(['master']))).toEqual(['prerelease']);
		expect(channel_shortfall('dev', currentAnswer(['master', 'prerelease', 'dev']))).toBeNull();
		// dev asked, only the prerelease rung honoured: the developer builds are missing
		expect(channel_shortfall('dev', currentAnswer(['master', 'prerelease']))).toEqual(['dev']);
		expect(channel_shortfall('dev', currentAnswer(['master']))).toEqual(['prerelease', 'dev']);
		// dev asked, the dev rung honoured WITHOUT prereleases (separate master
		// switches): the prereleases are missing, and the note must say so
		expect(channel_shortfall('dev', currentAnswer(['master', 'dev']))).toEqual(['prerelease']);
		expect(channel_shortfall_note('dev', currentAnswer(['master', 'dev']))).toBe(
			'update_code_channel_not_offered_prerelease_with_dev',
		);
		expect(channel_shortfall_note('dev', currentAnswer(['master']))).toBe(
			'update_code_channel_not_offered_dev',
		);
		expect(channel_shortfall_note('dev', currentAnswer(['master', 'prerelease']))).toBe(
			'update_code_channel_not_offered_dev',
		);
		// remote data: unknown tokens widen nothing
		expect(honoured_channels('dev', currentAnswer(['dev ', 'Prerelease']))).toEqual(['master']);
		// a release ask never has a shortfall
		expect(channel_shortfall('master', currentAnswer(['master']))).toBeNull();
		expect(channel_shortfall_note('master', currentAnswer(['master']))).toBeNull();
		expect(channel_shortfall(undefined as unknown as string, currentAnswer(['master']))).toBeNull();
	});

	test('every note the leaf can decide is a master.json label the panel references', () => {
		for (const key of [
			'update_code_channel_not_offered_prerelease',
			'update_code_channel_not_offered_prerelease_with_dev',
			'update_code_channel_not_offered_dev',
		]) {
			expect(typeof master_labels[key], key).toBe('string');
			expect(render_src).toContain(`get_label.${key} ||`);
		}
	});

	test('an older master answering a DEV ask: dev honoured when dev items came back (never prereleases), otherwise unknown (no note)', () => {
		const devItem = { version: '7.0.0', channel: 'dev' };
		expect(honoured_channels('dev', legacyAnswer('dev', [devItem]))).toEqual(['master', 'dev']);
		// an older master has no prerelease rung at all: the developer builds came
		// back, the prereleases cannot have
		expect(channel_shortfall('dev', legacyAnswer('dev', [devItem]))).toEqual(['prerelease']);
		expect(channel_shortfall_note('dev', legacyAnswer('dev', [devItem]))).toBe(
			'update_code_channel_not_offered_prerelease_with_dev',
		);
		// an opted-in older master with no developer build on disk looks exactly
		// like one that never opted in: the panel claims nothing
		expect(honoured_channels('dev', legacyAnswer('dev'))).toBeNull();
		expect(channel_shortfall('dev', legacyAnswer('dev'))).toBeNull();
	});

	test('a prerelease row is named by its identity, never by the bare triple of its version', () => {
		expect(item_release({ version: '7.0.1', channel: 'prerelease', release: '7.0.1-beta.2' })).toBe(
			'7.0.1-beta.2',
		);
		expect(item_release({ version: '7.0.1' })).toBe('7.0.1');
		expect(item_release({ version: '7.0.0', channel: 'dev' })).toBe('7.0.0');
		// remote data: a prerelease item whose identity is not in the grammar is not offered
		for (const release of [
			undefined,
			'7.0.1',
			'7.0.1-pre.1',
			'7.0.1-beta.2 ',
			'<b>',
			'07.0.1-beta.1',
		]) {
			expect(item_release({ version: '7.0.1', channel: 'prerelease', release })).toBeNull();
		}
	});

	test('the panel sends the CHOSEN token and reads the shortfall back (wiring)', () => {
		// a radio group, not the old checkbox: three exact tokens
		expect(render_src).toContain("type			: 'radio'");
		expect(render_src).not.toContain("class_name		: 'dev_channel_check'");
		for (const token of ["token	: 'master'", "token	: 'prerelease'", "token	: 'dev'"]) {
			expect(render_src).toContain(token);
		}
		expect(/get_code_update_info\(\s*server,\s*asked_channel\s*\)/.test(render_src)).toBe(true);
		expect(render_src).toContain('render_info_modal( self, result, body_response, asked_channel )');
		expect(render_src).toContain('channel_shortfall_note(asked_channel, versions_info)');
		expect(render_src).toContain('item_release(current_version)');
		// the model never narrows the token back to master|dev
		expect(model_src).toContain('channel	: channel_token(channel)');
		expect(model_src).not.toContain("channel==='dev' ? 'dev' : 'master'");
		expect(status_src).toContain('return item_release(item)');
	});

	test('its labels are defined in the master catalog', () => {
		for (const key of [
			'update_code_channel_choice',
			'update_code_channel_published',
			'update_code_channel_published_note',
			'update_code_prerelease_channel',
			'update_code_prerelease_channel_note',
			'update_code_channel_not_offered_prerelease',
			'update_code_channel_not_offered_dev',
		]) {
			expect(typeof master_labels[key], `${key} missing from master.json`).toBe('string');
			expect(render_src).toContain(`get_label.${key}`);
		}
	});
});

describe('update_code developer-builds switch', () => {
	test('the manifest request carries the channel the operator asked for', () => {
		// The switch is the ARMING: a master only offers developer builds to a
		// consumer that explicitly asks, and only when it opted in itself.
		expect(model_src).toContain('channel');
		expect(/options\s*:\s*\{[^}]*channel/s.test(model_src)).toBe(true);
	});

	test('the panel offers the switch and re-lists through it', () => {
		expect(render_src).toContain('channel_row');
		expect(render_src).toContain('update_code_dev_channel');
	});

	test('the status readout names a DEVELOPER BUILD as such, not "development checkout"', () => {
		// posture 'dev' now covers two very different trees: a working checkout
		// and an installed branch build. Calling the second one a checkout would
		// send an operator looking for a git tree that is not there.
		const status_src = readFileSync(join(WIDGET_DIR, 'js/render_update_status.js'), 'utf8');
		expect(status_src).toContain('install_channel');
		expect(status_src).toContain('update_code_posture_dev_build');
	});

	test('the panel is the CONSUMER role only — the publish half is serve_code', () => {
		// Split 2026-09-28 (WC-2026-09-28-maintenance-serve-code-widget): no role
		// blocks, no build machinery, no second model on the wire from this panel.
		expect(render_src).not.toContain('role_block');
		expect(render_src).not.toContain('make_builder_mounter');
		expect(render_src).not.toContain('render_code_server_status');
		expect(render_src).not.toContain('build_version_from_git_master');
		expect(status_src).not.toContain('render_code_server_status');
		expect(render_src).toContain('const consumer_body = content_data');
	});

	test('the switch carries its icon', () => {
		expect(render_src).toContain('dev_channel_icon');
		expect(css_src).toContain(".fn_maintenance_icon('bug.svg')");
	});

	test('the panel nodes are direct children of content_data again, and styled as such', () => {
		// The role blocks re-parented these once (2026-08-24) and their selectors
		// followed; with the blocks gone a left-behind `.role_body >` matches
		// NOTHING and the styles silently vanish.
		expect(css_src).not.toContain('.role_body');
		for (const node of ['update_actions', 'dd_readout', 'dd_note']) {
			expect(new RegExp(`^\\t\\t>\\.${node}\\b`, 'm').test(css_src), `>.${node}`).toBe(true);
		}
		// the source + primary action live in ONE actions zone (kit .dd_actions),
		// so their selectors sit one level under it — and the DOM must agree
		for (const node of ['button_submit', 'channel_row']) {
			expect(
				new RegExp(`^\\t\\t\\t>\\.${node}\\b`, 'm').test(css_src),
				`>.update_actions >.${node}`,
			).toBe(true);
		}
		expect(render_src).toContain("class_name		: 'dd_actions update_actions'");
		expect(render_src).toContain('parent			: actions');
	});

	test('the health poll reads install_digest and hands it to the verdict', () => {
		// Without this the panel decides a same-version install by version alone —
		// which reports every rollback as a success.
		expect(render_src).toContain('install_digest');
		// OUTCOME: the tick's verdict (the poll's whole decision since review #11)
		// decides a same-version answer by the digest it is handed
		const NEW = 'a'.repeat(64);
		const OLD = 'b'.repeat(64);
		const tick = (digest: string) =>
			health_tick_verdict({
				version: '7.0.1',
				progress: run_progress(null),
				run: null,
				run_state: null,
				deadline: 0,
				now: 1,
				state: { ...init_phase_state('7.0.1', NEW), mode: 'polling' },
				digest,
				boot_schema: null,
				boot_schema_moved: null,
			}).action;
		expect(tick(NEW)).toBe('updated');
		expect(tick(OLD)).toBe('rolled_back');
		// and the poller's step hands it the digest /health answered (outcome:
		// health_poll_step threads `observed.digest` into the verdict) …
		const stepped = (digest: string) =>
			health_poll_step(
				initial_health_poll(0),
				{ version: '7.0.1', digest, boot_schema: null, boot_schema_moved: null, run: null },
				1,
				{ ...init_phase_state('7.0.1', NEW), mode: 'polling' },
			).verdict.action;
		expect(stepped(NEW)).toBe('updated');
		expect(stepped(OLD)).toBe('rolled_back');
		// … and the poller hands its step read_health_body's answer whole (the browser
		// legs of test_update_code.js drive it against /health bodies)
	});

	test('the installed archive digest is what the tracker expects (from the manifest item)', () => {
		expect(render_src).toContain('expected_digest');
		// and it SURVIVES the panel-resume path, like pid/pfile already do
		expect(/value\s*:\s*\{\s*pid\s*:\s*pid,\s*pfile\s*:\s*pfile,\s*digest/.test(render_src)).toBe(
			true,
		);
	});

	test('the client interruption marker IS the one core/media/jobs.ts writes', () => {
		// The client tells "the owning process died" apart from "the job failed"
		// by a PREFIX in errors[], because JobStatusFrame carries no `status` —
		// it collapses into is_running:false (jobs.ts frameOf). That makes a
		// server string a client contract, so it gets a gate: a reworded marker
		// on the server would otherwise silently turn every resumed, completed
		// restore back into "the update failed" (the 2026-08-26 defect).
		const phases_src = readFileSync(join(WIDGET_DIR, 'js/update_code_phases.js'), 'utf8');
		const declared = /JOB_INTERRUPTED_PREFIX\s*=\s*'([^']+)'/.exec(phases_src)?.[1];
		expect(declared).toBe('interrupted: ');

		const jobs_src = readFileSync(join(import.meta.dir, '../../src/core/media/jobs.ts'), 'utf8');
		// every errors.push of an interruption uses that exact prefix…
		const pushes = jobs_src.match(/errors\.push\(\s*[`'"]interrupted[^`'"]*/g) ?? [];
		expect(pushes.length).toBeGreaterThanOrEqual(3);
		for (const push of pushes) {
			expect(push).toContain(`interrupted: `);
		}
		// …and no OTHER errors.push starts with the word, which would read as an
		// interruption to the client while meaning something else.
		const strays = (jobs_src.match(/errors\.push\(\s*[`'"][^`'"]*/g) ?? []).filter(
			(push) => /interrupted/i.test(push) && !push.includes('interrupted: '),
		);
		expect(strays).toEqual([]);

		// and the frame the client reads still has no `status` to use instead
		expect(/function frameOf\([^)]*\): JobStatusFrame \{[^}]*status:/s.test(jobs_src)).toBe(false);
	});
});

/**
 * THE RUNNING SURFACE — the half a "does the error render at all?" gate misses.
 *
 * Measured on the docker museum in map view (2026-08-28, 640px viewport, root
 * font 26px): every ending sentence WAS produced and WAS in the DOM, and the
 * operator still saw nothing, because the run's own scroll parked the phase
 * track 184px too low and the track's height did the rest. Two independent
 * causes, so two independent assertions — either one regressing hides the
 * progress again:
 *
 *   1. the scroll must be issued AFTER the surface is complete and must not be
 *      animated (a smooth scroll animates toward an offset computed when it is
 *      issued, so issuing it mid-build chases a stale layout);
 *   2. a pinned track that can grow to the height of its scrollport pins
 *      nothing — the cap and the rows' own overflow are what leave room for the
 *      stream and the endings underneath.
 */
describe('update_code tracking surface', () => {
	// the tracker function only — assertions below must not match the panel's
	// other scrolls (the modal, the readiness half).
	const tracker = render_src.slice(
		render_src.indexOf('const track_process = function('),
		render_src.indexOf('}//end track_process'),
	);

	test('the tracker exists and is the region under test', () => {
		expect(tracker.length).toBeGreaterThan(500);
		expect(tracker).toContain('update_stream');
	});

	test("the run's scroll is issued AFTER the stream node, and is not animated", () => {
		const stream_at = tracker.indexOf("class_name\t\t: 'update_stream'");
		const scroll_at = tracker.indexOf('ui.reveal(body_response');
		expect(stream_at, 'the stream node is created in the tracker').toBeGreaterThan(-1);
		expect(scroll_at, 'the tracker scrolls its surface into view').toBeGreaterThan(-1);
		// ORDER is the fix: scrolling before the stream exists chased a layout
		// that was still growing and landed 184px short.
		expect(scroll_at).toBeGreaterThan(stream_at);
		// and no smooth animation on the START scroll — `behavior:'auto'` lands
		// deterministically. (reveal(), at the endings, is a separate call.)
		const start_scroll = tracker.slice(scroll_at, scroll_at + 200);
		expect(start_scroll).toContain("behavior:'auto'");
		expect(start_scroll).not.toContain("behavior:'smooth'");
	});

	test('every ending sentence is revealed, not merely appended', () => {
		// each ending appends its note as the LAST child of a surface taller than
		// the viewport; reveal() is what puts it where it can be read.
		const notes =
			tracker.match(/(reveal\()?ui\.create_dom_element\(\{[^}]*?class_name[^}]*?dd_note/gs) ?? [];
		expect(notes.length, 'the tracker still appends ending notes').toBeGreaterThanOrEqual(5);
		for (const note of notes) {
			expect(
				note.startsWith('reveal('),
				`an ending note is appended unrevealed: ${note.slice(0, 120)}`,
			).toBe(true);
		}
		// reveal is the shared ui.reveal (next frame, DOM-stub guarded — pinned
		// in client_ui_reveal.test.ts), not a local scrollIntoView copy
		expect(tracker).toContain("const reveal = (node) => ui.reveal(node, { block:'center' })");
		expect(tracker).not.toContain('scrollIntoView');
	});

	test('a pre-phase refusal drops the all-pending track and says the failure once', () => {
		// eight rows stuck on "Pending" over a refusal that never started a phase
		// read as "the update is hanging". The sentence is the whole story.
		const failed = tracker.slice(
			tracker.indexOf('const finish_failed'),
			tracker.indexOf('const finish_interrupted'),
		);
		expect(failed).toContain('if (is_refusal)');
		expect(failed).toContain('track.node.remove()');
		// and the bar note must not echo a terminal failure the ending note states
		expect(render_src).toContain("(state.mode==='failed' || state.mode==='rolled_back')");
	});

	test('the pinned phase track cannot own its scrollport', () => {
		const tracking = css_src.slice(css_src.indexOf('&.tracking {'));
		expect(tracking).toContain('position: sticky');
		// a cap, and rows that scroll INSIDE it — without both, the track grows
		// to the full height of the box and there is nothing left to pin above.
		expect(/max-height:\s*[^;]+;/.test(tracking)).toBe(true);
		expect(tracking).toContain('overflow-y: auto');
		// flex's default min-height:auto refuses to shrink below content, which
		// would push the overflow straight back onto the page.
		expect(tracking).toContain('min-height: 0');
	});
});

/**
 * THE BLOCKED-RESTORE REASON must name the versions it is about.
 *
 * "This copy pins a different Bun runtime than the one running" named NEITHER,
 * so an admin could not tell which Bun to install, nor which of eleven restore
 * points was the odd one — while both facts were already on the wire (the
 * point's own `bun_pin`, the engine's `bun`).
 */
describe('update_code restore-reason detail', () => {
	const KEY = 'update_code_restore_bun_versions';

	test('the label exists and takes the three versions the sentence needs', () => {
		const sentence = master_labels[KEY];
		expect(sentence, `${KEY} is defined in master.json`).toBeDefined();
		// pinned, running, pinned-again ("install X to restore it") — the client
		// substitutes positionally, so the count is the contract.
		expect(((sentence ?? '').match(/%s/g) ?? []).length).toBe(3);
	});

	test('the renderer fills it from the wire, not from a literal', () => {
		expect(status_src).toContain(KEY);
		expect(status_src).toContain('point.bun_pin');
		expect(status_src).toContain('engine.bun');
		// exactly the three the restore sentence takes — counted on the call that
		// fills THAT label, so an unrelated substitution elsewhere in the file
		// (the build readout's `was %s`) cannot satisfy this.
		const restore_fill = status_src.slice(status_src.indexOf(KEY));
		expect((restore_fill.match(/\.replace\('%s',/g) ?? []).length).toBe(3);
	});

	test('only the bun-pin refusal gets numbers, and only when both are known', () => {
		// the other two reasons have no versions to add; a point whose pin cannot
		// be read must degrade to the sentence alone, never print "undefined".
		expect(status_src).toContain(
			"point.restorable_reason==='bun_pin_mismatch' && point.bun_pin && engine.bun",
		);
		// the sentence itself is untouched — its translations stay valid
		expect(status_src).toContain(
			"get_label['update_code_restore_reason_' + point.restorable_reason]",
		);
	});

	test('the detail line has somewhere to render', () => {
		expect(status_src).toContain('restore_reason_detail');
		expect(css_src).toContain('.restore_reason_detail');
	});
});

/**
 * THE BUILD READOUT must say WHEN it is changing and WHAT it changed from.
 *
 * A build rewrites `<v>.zip` / `<v>-dev.zip` IN PLACE and takes tens of
 * seconds. Before this, the row beside the button said nothing while that ran,
 * and afterwards the whole half was replaced with a line that looks exactly
 * like the one it replaced (same name, near-same size, a timestamp nobody
 * memorised). Reported 2026-08-28: "is not clear if the information changes".
 *
 * Both halves are asserted, because either alone leaves the operator guessing:
 * an in-flight state with no before/after cannot confirm the write happened,
 * and a verdict with no in-flight state leaves the panel mute while it runs.
 */
/**
 * THE DELETE AFFORDANCE — the client half of restore-point retention.
 *
 * The server half is gated in restore_points_native.test.ts; this pins the two
 * things that make the panel honest about a destructive action it now offers:
 * the button is a MIRROR of the server's verdict (never a second opinion, the
 * shape `restorable` already established), and a development checkout gets no
 * more power to delete than it has to restore.
 */
describe('update_code restore-point delete', () => {
	test('the button mirrors the server verdict, it never re-decides', () => {
		expect(status_src).toContain('point.deletable!==true');
		expect(status_src).toContain(
			"get_label['update_code_delete_reason_' + point.deletable_reason]",
		);
		// a disabled control must say why, RENDERED and not only hovered — the
		// same correction the restore reason already carries.
		expect(status_src).toContain('button_delete.title');
		expect(
			/class_name\s*:\s*'restore_reason',\s*\n\s*text_content\s*:\s*delete_reason/.test(status_src),
		).toBe(true);
		// and no click handler is wired on a refused row
		expect(
			/if \(point\.deletable!==true\) \{[\s\S]{0,900}\} else \{[\s\S]{0,200}addEventListener\('click'/.test(
				status_src,
			),
		).toBe(true);
	});

	test('a development checkout gets neither Restore nor Delete', () => {
		// it refuses to overwrite its own tree; deleting its rollbacks would be
		// the same reach into a tree the panel does not own.
		expect(render_src).toContain(
			"(is_development || !may_run(self.value, 'delete_restore_point')) ? null : (point) => delete_restore_point(self, point, body_response)",
		);
	});

	test('the delete is synchronous and answers a VERDICT, not a job handle', () => {
		// its neighbours submit jobs because they end in a restart; this ends in
		// a directory being gone, and the server verifies that before answering.
		expect(model_src).toContain("action\t: 'delete_restore_point'");
		expect(model_src).not.toMatch(/delete_restore_point[\s\S]{0,900}pid/);
		// …and it does NOT reintroduce the hour-long pending request the
		// background-job contract removed (pinned above as `no 3600 in the
		// model`): bounded, because the DISK is the record of what happened, so
		// a client that gives up early loses nothing the next read cannot show.
		expect(
			/delete_restore_point = async function[\s\S]{0,1400}timeout : 600 \* 1000/.test(model_src),
		).toBe(true);
		// named, never pathed — the same contract as restore_code
		expect(
			/delete_restore_point = async function[\s\S]{0,900}name : options\.name/.test(model_src),
		).toBe(true);
	});

	test('the confirm NAMES the point, and the list is re-read after', () => {
		// several points differ only by timestamp: "are you sure?" about an
		// unnamed one is not a question.
		expect(render_src).toContain('update_code_delete_point_confirm');
		expect(/\.replace\('%s', String\(point\.name\)\)/.test(render_src)).toBe(true);
		expect(render_src).toContain('self.refresh_consumer');
		// a partial delete arrives as an ERROR envelope — the server refuses
		// rather than claiming a removal it could not verify
		expect(
			/delete_restore_point = async function[\s\S]{0,1600}request_failed\(api_response\)/.test(
				render_src,
			),
		).toBe(true);
	});

	test('every label the affordance renders is defined', () => {
		for (const key of [
			'update_code_delete_point',
			'update_code_delete_point_confirm',
			'update_code_delete_point_done',
			'update_code_delete_reason_live_rollback',
		]) {
			expect(master_labels[key], `${key} is defined in master.json`).toBeDefined();
		}
		expect(((master_labels.update_code_delete_point_confirm ?? '').match(/%s/g) ?? []).length).toBe(
			1,
		);
		expect(css_src).toContain('button_delete_point');
	});
});

// ---------------------------------------------------------------------------
// The IMAGE CHANNEL (installer unification D3, 2026-10-09;
// WC-2026-10-09-update-code-image-channel). The decisions (which block, which
// button, which command) are driven in the browser suite
// (client/dedalo/test/client/js/test_update_code.js, "image channel"); these
// are the source-shape laws a browser run cannot see.
// ---------------------------------------------------------------------------
describe('update_code image channel: source shape', () => {
	const widget_src = readFileSync(
		join(import.meta.dir, '../../src/core/area_maintenance/widgets/update_code.ts'),
		'utf8',
	);

	/** The body of `update_code.prototype.<name> = async function … }//end <name>`. */
	function model_function(name: string): string {
		const start = model_src.indexOf(`update_code.prototype.${name} = `);
		const end = model_src.indexOf(`}//end ${name}`, start);
		expect(start, `${name} exists`).toBeGreaterThan(-1);
		expect(end).toBeGreaterThan(start);
		return model_src.slice(start, end);
	}

	test('the two new requests exist, reach their widget actions, and send no prevent_lock', () => {
		for (const [name, action] of [
			['request_image_update', 'request_image_update'],
			['cancel_image_update_request', 'cancel_image_update_request'],
		] as const) {
			const body = model_function(name);
			expect(body).toContain(`action\t: '${action}'`);
			expect(body.includes('prevent_lock'), `${name} must not send prevent_lock`).toBe(false);
			// single-shot: a request is not idempotent (client_idempotency_tripwire)
			expect(body).toContain('retries : 1');
		}
		// the server side registers exactly these two names
		expect(widget_src).toContain('request_image_update: gated(');
		expect(widget_src).toContain('cancel_image_update_request: gated(');
	});

	test('no blocking dialogs in the status module either', () => {
		expect(/\balert\s*\(/.test(status_src)).toBe(false);
		expect(/(^|[^.\w])confirm\s*\(/m.test(status_src)).toBe(false);
	});

	test('the host command is composed from the server’s facts, never a client literal', () => {
		// the program and the flag come from consumer.image.update_command …
		expect(status_src).toContain('command.program');
		expect(status_src).toContain('command.version_flag');
		// … so no client file spells the program name itself
		for (const [name, src] of [
			['render_update_code.js', render_src],
			['render_update_status.js', status_src],
		] as const) {
			expect(src.includes("'deploy/dedalo-image-update.sh"), `${name} hard-codes the program`).toBe(
				false,
			);
		}
		// the tag is the STRICT X.Y.Z grammar (it is pasted into a root shell)
		expect(status_src).toContain('/^[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}$/.test(version)');
	});

	test('"Request this update" is offered only when the host updater is alive and nothing is pending', () => {
		expect(render_src).toContain(
			"const can_request = (image.host_updater || {}).state==='alive' && !image.request",
		);
	});

	test('every status the update sentinel can hold has its words on the panel (RDA-1415)', () => {
		const union = /\tstatus: ((?:'[a-z_]+'(?: \| )?)+);/.exec(
			readFileSync(join(import.meta.dir, '../../src/core/update/boot_confirm.ts'), 'utf8'),
		)?.[1];
		const statuses = [...(union ?? '').matchAll(/'([a-z_]+)'/g)].map((match) => match[1] as string);
		expect(statuses).toContain('needs_restore');
		for (const status of statuses) {
			expect(master_labels[`update_code_sentinel_${status}`], status).toBeString();
			expect(status_src).toContain(`get_label.update_code_sentinel_${status} `);
		}
	});

	// the follow-up of a request (panel → /health → the recorded outcome) is driven in the
	// browser: client/dedalo/test/client/js/test_update_code.js, RDA-1690

	test('every label the image block and the notes use is defined in the master catalog', () => {
		const static_keys = new Set<string>();
		for (const src of [render_src, status_src]) {
			for (const match of src.matchAll(/get_label\.(update_code_[a-z0-9_]+)/g)) {
				static_keys.add(match[1] as string);
			}
		}
		const image_keys = [...static_keys].filter(
			(key) =>
				key.startsWith('update_code_image_') ||
				key.startsWith('update_code_host_updater') ||
				key.startsWith('update_code_release_notes') ||
				key === 'update_code_action_needed' ||
				key === 'update_code_tree_swap_readiness',
		);
		// anti-vacuity: the block really reads labels
		expect(image_keys.length).toBeGreaterThanOrEqual(30);
		expect(image_keys.filter((key) => master_labels[key] === undefined)).toEqual([]);
		// the runtime-built families: change types, and every refusal id the
		// widget can put in coordinates.reason
		const types = ['security', 'removed', 'deprecated', 'changed', 'added', 'fixed'];
		expect(
			types.filter((type) => master_labels[`update_code_change_${type}`] === undefined),
		).toEqual([]);
		// every refusal id the widget can put in details.refusal: the CLOSED table
		// itself (imported, not parsed — W9 review3 S2-3)
		const reasons = Object.keys(IMAGE_REQUEST_REFUSALS);
		expect(reasons.length).toBe(17);
		for (const id of [
			'nightly_image',
			'data_version_pending',
			'data_version_ahead',
			'rollback_ordered',
		])
			expect(reasons).toContain(id);
		expect(
			reasons.filter(
				(reason) => master_labels[`update_code_image_refused_${reason}`] === undefined,
			),
		).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// W9 review3 S2-3/#13: the CLIENT half of the refusal wording. The server gate
// (image_update_request_native) proves the serialized body carries
// details.refusal; this proves the panel READS it: image_refusal_text, extracted
// from the client source and run on the converter's real body.
// ---------------------------------------------------------------------------
describe('image request refusal: the panel words the serialized id', () => {
	const fn =
		/const image_refusal_text = function\(error\) \{([\s\S]*?)\n\}\/\/end image_refusal_text/.exec(
			render_src,
		)?.[1];
	/** The client function, with the master catalog as get_label and a marked server-sentence fallback. */
	const image_refusal_text = new Function(
		'get_label',
		'error_text',
		'error',
		fn ?? 'throw new Error("image_refusal_text moved — update this gate")',
	).bind(null, master_labels, (error: { message?: string }) => `SERVER: ${error?.message}`) as (
		error: unknown,
	) => string;
	const bodyOf = (error: unknown) => toErrorBody(toDedaloError(error));

	test('every closed id, through the converter, is worded by ITS label — never the English fallback', () => {
		expect(fn, 'image_refusal_text moved — update this gate').toBeDefined();
		const ids = Object.keys(IMAGE_REQUEST_REFUSALS) as (keyof typeof IMAGE_REQUEST_REFUSALS)[];
		expect(ids.length).toBeGreaterThan(0);
		for (const id of ids) {
			expect({ id, text: image_refusal_text(bodyOf(imageRequestRefusal(id))) }).toEqual({
				id,
				text: master_labels[`update_code_image_refused_${id}`] as string,
			});
		}
		// a refusal that carried the door's own sentence is still worded by its id's label
		expect(
			image_refusal_text(
				bodyOf(
					imageRequestRefusal(
						'nightly_image',
						undefined,
						'Docker has no nightly images: 7.1.0-dev …',
					),
				),
			),
		).toBe(master_labels.update_code_image_refused_nightly_image as string);
		// control: an id with no label falls back to the server sentence (the function is live)
		expect(image_refusal_text(bodyOf(imageRequestRefusal('zz_unlabelled' as never)))).toStartWith(
			'SERVER: ',
		);
	});

	test('the REAL widget door (this checkout is no image install) reaches the panel as not_image_channel', async () => {
		// the door's own preconditions first (superuser, maintenance mode — as
		// image_update_request_native drives it), restored after
		const was = getServerState().maintenance_mode;
		setServerState({ maintenance_mode: true });
		let thrown: unknown = null;
		try {
			await update_code_widget.apiActions?.request_image_update?.({ version: '7.0.1' }, {
				userId: SUPERUSER_ID,
			} as never);
		} catch (error) {
			thrown = error;
		} finally {
			setServerState({ maintenance_mode: was });
		}
		expect(thrown).not.toBeNull();
		expect(image_refusal_text(bodyOf(thrown))).toBe(
			master_labels.update_code_image_refused_not_image_channel as string,
		);
	});
});

// RCX-040 — a non-terminal update run is never given a verdict by the poller.
describe('running update run: no verdict while the server says it is not terminal (RCX-040)', () => {
	// drive the poller's step over a long run, one answered tick every 2 s
	const drive = (run: Record<string, unknown>, seconds: number) => {
		let last_state: string | null = null;
		let deadline = 0 + 120000;
		const actions = new Set<string>();
		let first_stalled: number | null = null;
		for (let t = 0; t <= seconds * 1000; t += 2000) {
			const step = running_run_step({ run, last_state, deadline, now: t });
			last_state = step.last_state;
			deadline = step.deadline;
			actions.add(step.action);
			if (step.action === 'stalled' && first_stalled === null) first_stalled = t;
			if (step.action !== 'poll') break;
		}
		return { actions, first_stalled };
	};

	test('terminal:false past 600 s (and hours) keeps polling — never stalled, never settled', () => {
		const run = {
			state: 'SCHEMA_APPLIED',
			terminal: false,
			phase: { kind: 'schema', started: '2026-12-06T10:00:00Z' },
		};
		expect([...drive(run, 700).actions]).toEqual(['poll']);
		expect([...drive(run, 4 * 3600).actions]).toEqual(['poll']);
	});

	test('an older server (no terminal key) stops at the deadline as stalled — never a success path', () => {
		const { actions, first_stalled } = drive({ state: 'SCHEMA_APPLIED' }, 700);
		expect([...actions]).toEqual(['poll', 'stalled']);
		expect(first_stalled).toBe(RUN_STATE_DEADLINE_MS);
	});

	test('a new state moves the older server deadline', () => {
		const first = running_run_step({ run: { state: 'A' }, last_state: null, deadline: 0, now: 0 });
		const later = running_run_step({
			run: { state: 'B' },
			last_state: 'A',
			deadline: first.deadline,
			now: 590000,
		});
		expect(later.deadline).toBe(590000 + RUN_STATE_DEADLINE_MS);
	});

	test('terminal:true with a state the client does not know settles (the version verdict reads it)', () => {
		expect(
			running_run_step({
				run: { state: 'NEW_TERMINAL', terminal: true },
				last_state: null,
				deadline: 0,
				now: 0,
			}).action,
		).toBe('settle');
	});

	test('the phase sentence names the phase; none between phases', () => {
		expect(
			run_phase_since({ kind: 'data', started: '2026-12-06T10:00:00Z' }, 'applying %s since %s'),
		).toStartWith('applying data since ');
		expect(run_phase_since(null, 'x %s %s')).toBeNull();
		expect(master_labels.update_code_still_applying).toBeString();
		expect(master_labels.update_code_run_stalled).toBeString();
	});

	test('the stall label states the deadline it is reported at, in every catalog', () => {
		const minutes = String(RUN_STATE_DEADLINE_MS / 60000);
		expect(master_labels.update_code_run_stalled).toContain(`${minutes} minutes`);
		const catalog_dir = join(import.meta.dir, '../../src/core/labels/catalog');
		let checked = 0;
		for (const file of new Glob('lg-*.json').scanSync({ cwd: catalog_dir })) {
			const text = (
				JSON.parse(readFileSync(join(catalog_dir, file), 'utf8')) as Record<string, string>
			).update_code_run_stalled;
			if (text === undefined) continue; // an empty catalog falls back to master
			// native digit systems (Bengali ১০, Devanagari १०, Arabic-Indic ١٠) read as ASCII
			const ascii = text.replace(
				/[\u0660-\u0669\u06F0-\u06F9\u0966-\u096F\u09E6-\u09EF]/g,
				(digit) => {
					const code = digit.charCodeAt(0);
					const zero =
						[0x0660, 0x06f0, 0x0966, 0x09e6].find((base) => code >= base && code <= base + 9) ??
						code;
					return String(code - zero);
				},
			);
			expect(ascii, file).toContain(minutes);
			checked++;
		}
		expect(checked).toBeGreaterThan(10);
	});

	// RCY-300: 'schema_failed' waits for the watchdog's rollback, but the wait
	// ends — before the fix it re-armed the tick forever. The wait is the
	// watchdog's boot grace + cadence from the FIRST sighting, never the
	// server-gone deadline (which would call the rollback missing ~13 min early).
	test("health_tick_verdict: 'schema_failed' waits SCHEMA_ROLLBACK_WAIT_MS, then is 'deadline' (RCY-300)", () => {
		const state = { ...init_phase_state('7.0.1'), mode: 'polling' };
		const first = 5000;
		const tick = (now: number, schema_failed_since: number | null) =>
			health_tick_verdict({
				version: '7.0.0',
				progress: run_progress(null),
				run: null,
				run_state: null,
				deadline: 1000, // the server-gone deadline, long past: not the wait
				now,
				state,
				digest: null,
				boot_schema: 'failed',
				boot_schema_moved: false,
				schema_failed_since,
			});
		expect(tick(first, null).action).toBe('schema_failed'); // the first sighting
		expect(tick(first + SERVER_GONE_MS + 1, first).action).toBe('schema_failed');
		expect(tick(first + SCHEMA_ROLLBACK_WAIT_MS - 1, first).action).toBe('schema_failed');
		const late = tick(first + SCHEMA_ROLLBACK_WAIT_MS, first);
		expect(late.action).toBe('deadline');
		expect((late.ending as { outcome?: string } | null)?.outcome).toBe('schema_failed');
		// the poller words that deadline as the schema failure, not 'server gone'
		expect(render_src).toContain("verdict.ending?.outcome==='schema_failed'");
	});

	// THE POLLER, as a sequence (C8 → C11 RCY-300 gate): the pure legs above
	// call health_tick_verdict with a hand-fed schema_failed_since; the poller's
	// own threading of that first sighting was pinned by spelling only (drop it
	// from the call → the panel re-arms forever, all green). health_poll_step is
	// the poller's whole cross-tick state; driven tick by tick, every 2 s, the
	// sequence must END.
	describe('health_poll_step: the poller, tick by tick (RCY-300)', () => {
		const state = { ...init_phase_state('7.0.1'), mode: 'polling' };
		const failed = {
			version: '7.0.0',
			digest: null,
			boot_schema: 'failed',
			boot_schema_moved: false,
			run: null,
		};
		const silent = {
			version: null,
			digest: null,
			boot_schema: null,
			boot_schema_moved: null,
			run: null,
		};
		// ticks every 2 s from t0; `answer(t)` is what /health says at t
		const drive = (t0: number, answer: (t: number) => object, limitMs: number) => {
			let poll = initial_health_poll(t0);
			const seen: { t: number; action: string; outcome?: string }[] = [];
			for (let t = t0; t <= t0 + limitMs; t += 2000) {
				const step = health_poll_step(poll, answer(t), t, state);
				poll = step.poll;
				seen.push({
					t,
					action: step.verdict.action,
					outcome: (step.verdict.ending as { outcome?: string } | null)?.outcome,
				});
				if (step.verdict.action !== 'schema_failed' && step.verdict.action !== 'poll') break;
			}
			return { seen, poll };
		};

		test('schema_failed on every tick ENDS with a schema-worded deadline at the first sighting + SCHEMA_ROLLBACK_WAIT_MS', () => {
			const t0 = 1_000_000;
			const first = t0 + 4000; // the third tick is the first sighting
			const { seen, poll } = drive(
				t0,
				(t) => (t < first ? silent : failed),
				SCHEMA_ROLLBACK_WAIT_MS + 60_000,
			);
			const last = seen[seen.length - 1] as (typeof seen)[number];
			expect(last.action, 'the sequence ends — it never re-arms forever').toBe('deadline');
			expect(last.outcome).toBe('schema_failed');
			expect(last.t).toBe(first + SCHEMA_ROLLBACK_WAIT_MS);
			expect(seen[seen.length - 2]?.action).toBe('schema_failed');
			expect(
				poll.schema_failed_since,
				'the FIRST sighting is kept, never moved by later ones',
			).toBe(first);
		});

		test('an unreachable /health INSIDE the wait (the rollback restarting) polls on; the wait still ends', () => {
			const t0 = 2_000_000;
			const first = t0;
			// schema_failed once, then /health unreachable for the rest
			const { seen } = drive(
				t0,
				(t) => (t === first ? failed : silent),
				SCHEMA_ROLLBACK_WAIT_MS + 60_000,
			);
			expect(
				seen.some((s) => s.t > t0 + SERVER_GONE_MS && s.action === 'poll'),
				'past the server-gone deadline: still polling',
			).toBe(true);
			const last = seen[seen.length - 1] as (typeof seen)[number];
			expect(last.action).toBe('deadline');
			expect(last.t).toBe(first + SCHEMA_ROLLBACK_WAIT_MS);
		});

		test('a server that WAITS for its database is not gone: no deadline while it answers, one after it falls silent (RDA-1485)', () => {
			const t0 = 4_000_000;
			const waiting = read_health_body(503, { version: '7.0.1', boot_schema: 'waiting' });
			const until = t0 + SERVER_GONE_MS * 5;
			const { seen } = drive(t0, (t) => (t <= until ? waiting : silent), SERVER_GONE_MS * 7);
			expect(seen[seen.length - 1]).toEqual({
				t: until + SERVER_GONE_MS,
				action: 'deadline',
				outcome: undefined,
			});
		});

		test('CONTROL: no schema_failed, a silent server ends at the server-gone deadline', () => {
			const t0 = 3_000_000;
			const { seen, poll } = drive(t0, () => silent, SERVER_GONE_MS + 10_000);
			expect(seen[seen.length - 1]).toEqual({
				t: t0 + SERVER_GONE_MS,
				action: 'deadline',
				outcome: undefined,
			});
			expect(poll.schema_failed_since).toBeNull();
		});

		test('the poller holds no cross-tick state of its own: it threads health_poll_step', () => {
			const poller = render_src.slice(
				render_src.indexOf('const poll_health = () => {'),
				render_src.indexOf('const tick = async () => {'),
			);
			expect(poller).toMatch(/let poll = initial_health_poll\(/);
			expect(render_src).toMatch(/poll = step\.poll/);
			expect(render_src, 'the decision goes through the step, not around it').not.toMatch(
				/health_tick_verdict\(\{/,
			);
		});
	});

	// A RUN THAT ORDERED ITS CODE BACK (RCZ-243): the failed update's own path — a run
	// owns its boot, so boot_schema never says 'failed' there. The answers are the
	// SERVER's bodies (health_payload.ts), read through the poller's own reader.
	describe('health_poll_step: the run ordered the previous code back (RCZ-243)', () => {
		const state = { ...init_phase_state('7.0.1', 'b'.repeat(64)), mode: 'polling' };
		const health = (version: string, digest: string, run: Partial<UpdateRunFacts> | null) => {
			const payload = buildHealthPayload({
				dbOk: true,
				entity: 'x',
				version,
				installDigest: digest.repeat(64),
				requestId: 'r',
				bootSchema: 'skipped',
				updateRun: run && {
					run_id: 'r1',
					state: 'ROLLED_BACK_CODE',
					target: '7.0.1',
					owns_boot: true,
					on_target: true,
					terminal: true,
					phase: null,
					...run,
				},
			});
			return read_health_body(
				payload.result === 'ok' ? 200 : 503,
				JSON.parse(JSON.stringify(anonymousHealthView(payload))),
			);
		};
		const running = () => health('7.0.1', 'b', { state: 'SCHEMA_APPLIED', terminal: false });
		const ordered = () => health('7.0.1', 'b', {});
		const previous = () => health('7.0.0', 'a', { on_target: false });
		const drive = (answer: (t: number) => ReturnType<typeof health> | null, limitMs: number) => {
			let poll = initial_health_poll(0);
			for (let t = 0; t <= limitMs; t += 2000) {
				const step = health_poll_step(poll, answer(t), t, state);
				poll = step.poll;
				if (!['poll', 'rollback_ordered'].includes(step.verdict.action))
					return { t, verdict: step.verdict };
			}
			return { t: limitMs, verdict: null };
		};

		test('the red answer is an order, not a version verdict and not a silent server', () => {
			expect(ordered()).toMatchObject({ version: null, rollback_ordered: true });
			expect(running()).toMatchObject({ version: '7.0.1', rollback_ordered: false });
			expect(previous()).toMatchObject({ version: '7.0.0', rollback_ordered: false });
			const first = health_poll_step(initial_health_poll(0), ordered(), 0, state);
			expect(first.verdict.action).toBe('rollback_ordered');
		});

		test('the panel waits through the watchdog grace and its restart, then says rolled back', () => {
			const first = 10_000;
			const restart = first + 860_000; // the 900 s grace counts from the boot, before the order
			const back = restart + SERVER_GONE_MS + 10_000; // a restart longer than the server-gone bound
			const end = drive(
				(t) => (t < first ? running() : t < restart ? ordered() : t < back ? null : previous()),
				back + 60_000,
			);
			expect(end.verdict?.action).toBe('rolled_back');
			expect(end.t).toBe(back);
		});

		test('nobody carries it out: a deadline that says so, counted from the order', () => {
			const first = 10_000;
			const end = drive((t) => (t < first ? running() : ordered()), first + 3_600_000);
			expect(end).toMatchObject({
				t: first + SCHEMA_ROLLBACK_WAIT_MS,
				verdict: { action: 'deadline', ending: { outcome: 'rollback_ordered' } },
			});
			// a server that went silent inside the wait ends the same way
			const silent = drive((t) => (t === first ? ordered() : null), first + 3_600_000);
			expect(silent).toMatchObject({
				t: first + SCHEMA_ROLLBACK_WAIT_MS,
				verdict: { action: 'deadline', ending: { outcome: 'rollback_ordered' } },
			});
		});

		test('the sentence that announces the wait promises no less than the wait', () => {
			const minutes = Number(
				/(\d+) minutes/.exec(master_labels.update_code_rollback_ordered ?? '')?.[1],
			);
			expect(minutes * 60_000).toBeGreaterThanOrEqual(SCHEMA_ROLLBACK_WAIT_MS);
		});
	});

	// the rollback RESTARTS the service: /health is unreachable for a while
	// INSIDE the wait — that is no server-gone verdict (RCY-300 review)
	test("health_tick_verdict: an unreachable /health after 'schema_failed' polls through the rollback wait (RCY-300)", () => {
		const state = { ...init_phase_state('7.0.1'), mode: 'polling' };
		const first = 5000;
		const gone = (now: number, schema_failed_since: number | null) =>
			health_tick_verdict({
				version: null,
				progress: null,
				run: null,
				run_state: null,
				deadline: first + 1000, // the server-gone deadline, set before the sighting
				now,
				state,
				digest: null,
				schema_failed_since,
			});
		expect(gone(first + SERVER_GONE_MS + 1, first).action).toBe('poll');
		expect(gone(first + SCHEMA_ROLLBACK_WAIT_MS - 1, first).action).toBe('poll');
		expect(gone(first + SCHEMA_ROLLBACK_WAIT_MS, first).action).toBe('deadline');
		// CONTROL: no sighting, the server-gone deadline holds
		expect(gone(first + 1000, null).action).toBe('deadline');
	});

	// the wait is the WATCHDOG's: its grace and its probe period, read from the
	// shipped units — a longer grace or a slower timer must move the constant
	test('SCHEMA_ROLLBACK_WAIT_MS outlasts the shipped watchdog grace + two probe periods (RCY-300)', () => {
		const service = readFileSync(
			join(import.meta.dir, '..', '..', 'deploy/dedalo-ts-watchdog.service'),
			'utf8',
		);
		const timer = readFileSync(
			join(import.meta.dir, '..', '..', 'deploy/dedalo-ts-watchdog.timer'),
			'utf8',
		);
		const grace = Number(/--grace\s+(\d+)/.exec(service)?.[1]);
		const period = Number(/^OnUnitActiveSec=(\d+)\s*$/m.exec(timer)?.[1]);
		expect(grace).toBeGreaterThan(0);
		expect(period).toBeGreaterThan(0);
		expect(SCHEMA_ROLLBACK_WAIT_MS).toBeGreaterThanOrEqual((grace + 2 * period) * 1000);
		expect(SCHEMA_ROLLBACK_WAIT_MS).toBeGreaterThan(SERVER_GONE_MS);
	});

	// OUTCOME (review #11): the poll's whole decision is health_tick_verdict, in its
	// order. A non-terminal run never gets a verdict, however late — not success,
	// not failure, not the server-gone deadline.
	describe('health_tick_verdict: a running update run is never given a verdict', () => {
		const state = { ...init_phase_state('6.4.1'), mode: 'polling' };
		const base = {
			version: '6.4.1',
			run_state: null,
			state,
			digest: null,
			boot_schema: null,
			boot_schema_moved: null,
		};
		const running = (run: object, deadline: number, now: number) =>
			health_tick_verdict({ ...base, run, progress: run_progress(run), deadline, now });

		test('terminal:false polls past the server-gone and the run deadlines', () => {
			const run = { state: 'APPLYING', terminal: false };
			for (const now of [
				SERVER_GONE_MS + 1,
				RUN_STATE_DEADLINE_MS + 1,
				10 * RUN_STATE_DEADLINE_MS,
			]) {
				const verdict = running(run, 0, now);
				expect(verdict.action, `now ${now}`).toBe('poll');
				expect(verdict.deadline).toBe(now + SERVER_GONE_MS);
			}
		});

		test('an older server (no terminal flag) polls until its run stops moving, then stalls — never fails', () => {
			const run = { state: 'APPLYING' };
			const first = running(run, 0, 0);
			expect(first.action).toBe('poll');
			const still = health_tick_verdict({
				...base,
				run,
				progress: run_progress(run),
				run_state: 'APPLYING',
				deadline: first.deadline,
				now: first.deadline - 1,
			});
			expect(still.action).toBe('poll');
			const stalled = health_tick_verdict({
				...base,
				run,
				progress: run_progress(run),
				run_state: 'APPLYING',
				deadline: first.deadline,
				now: first.deadline + 1,
			});
			expect(stalled.action).toBe('stalled');
		});

		test('controls: the verdicts after the run (order kept)', () => {
			// no run, the expected version answers → updated
			expect(
				health_tick_verdict({
					...base,
					run: null,
					progress: run_progress(null),
					deadline: 0,
					now: 1,
				}).action,
			).toBe('updated');
			// the old version answers → rolled back
			expect(
				health_tick_verdict({
					...base,
					version: '6.4.0',
					run: null,
					progress: run_progress(null),
					deadline: 0,
					now: 1,
				}).action,
			).toBe('rolled_back');
			// no answer before the deadline → poll; after → deadline
			expect(
				health_tick_verdict({
					...base,
					version: null,
					run: null,
					progress: run_progress(null),
					deadline: 10,
					now: 1,
				}).action,
			).toBe('poll');
			expect(
				health_tick_verdict({
					...base,
					version: null,
					run: null,
					progress: run_progress(null),
					deadline: 10,
					now: 11,
				}).action,
			).toBe('deadline');
			// a resumed panel with nothing to compare → unconfirmed, never a rollback
			const bare = { ...base, state: { ...init_phase_state(), mode: 'polling' } };
			expect(
				health_tick_verdict({
					...bare,
					version: '6.4.0',
					run: null,
					progress: run_progress(null),
					deadline: 0,
					now: 1,
				}).action,
			).toBe('unconfirmed');
		});
	});

	// OUTCOME (final review #2): the run's own verdict wins over the version the
	// server answers — a failed / restore-needing run is never 'updated', a
	// rolling-back run never gets a version verdict, and a terminal state this
	// client does not know settles into the version verdict.
	describe('health_tick_verdict: the run verdicts, in order', () => {
		const state = { ...init_phase_state('6.4.1'), mode: 'polling' };
		const base = {
			run_state: null,
			state,
			digest: null,
			boot_schema: null,
			boot_schema_moved: null,
		};
		const tick = (run: object | null, version: string | null, deadline = 10, now = 1) =>
			health_tick_verdict({ ...base, version, run, progress: run_progress(run), deadline, now });

		test('a failed run → run_failed, although the expected version answers', () => {
			for (const run_state of ['MANUAL', 'ABANDONED', 'FAILED_PRE_SWAP', 'REFUSED']) {
				expect(tick({ state: run_state, terminal: true }, '6.4.1').action, run_state).toBe(
					'run_failed',
				);
			}
		});

		test('a run that needs a database restore → needs_restore, although the expected version answers', () => {
			expect(tick({ state: 'NEEDS_DB_RESTORE', terminal: true }, '6.4.1').action).toBe(
				'needs_restore',
			);
			expect(tick({ state: 'NEEDS_DB_RESTORE', terminal: true }, '6.4.0').action).toBe(
				'needs_restore',
			);
		});

		test('a GREEN answer of a run that ended rolled back is the previous tree; on the expected version, a confirm', () => {
			const run = { state: 'ROLLED_BACK_CODE', terminal: true };
			expect(tick(run, '6.4.0').action).toBe('rolled_back');
			expect(tick(run, '6.4.1').action).toBe('updated');
			// resumed with no tokens: the run itself says what happened
			expect(
				health_tick_verdict({
					...base,
					state: { ...init_phase_state(), mode: 'polling' },
					version: '6.4.0',
					run,
					progress: run_progress(run),
					deadline: 10,
					now: 1,
				}).action,
			).toBe('rolled_back');
		});

		test('settle: a terminal state this client does not know falls to the version verdict', () => {
			const run = { state: 'SOME_FUTURE_STATE', terminal: true };
			const updated = tick(run, '6.4.1');
			expect(updated.action).toBe('updated');
			expect((updated.step as { action?: string } | null)?.action).toBe('settle');
			expect(tick(run, '6.4.0').action).toBe('rolled_back');
		});
	});

	// DERIVED (final review #2, replaces the spelling census): every action the
	// verdict RETURNS on the corpus below is handled by the poller — a `case`
	// label of its `switch (verdict.action)`, or 'poll', the default (keep
	// watching). An action the poller does not handle would silently poll forever.
	test('every verdict action is a case label of the poller switch', () => {
		const state = { ...init_phase_state('6.4.1'), mode: 'polling' };
		const bare = { ...init_phase_state(), mode: 'polling' };
		const base = { run_state: null, digest: null, boot_schema: null, boot_schema_moved: null };
		const runs = [
			null,
			{ state: 'APPLYING', terminal: false },
			{ state: 'APPLYING' },
			{ state: 'CONFIRMED', terminal: true },
			{ state: 'NEEDS_DB_RESTORE', terminal: true },
			{ state: 'ROLLED_BACK_CODE', terminal: true },
			{ state: 'FAILED_PRE_SWAP', terminal: true },
			{ state: 'SOME_FUTURE_STATE', terminal: true },
		];
		const actions = new Set<string>();
		for (const run of runs)
			for (const version of [null, '6.4.1', '6.4.0'])
				for (const st of [state, bare])
					for (const [deadline, now, run_state] of [
						[10, 1, null],
						[10, 11, null],
						[10, 11, 'APPLYING'],
					] as const)
						for (const [boot_schema_moved, rollback_ordered] of [
							[null, false],
							[true, false],
							[false, false],
							[null, true],
						] as const)
							actions.add(
								health_tick_verdict({
									...base,
									state: st,
									version,
									run,
									progress: run_progress(run),
									deadline,
									now,
									run_state,
									boot_schema: boot_schema_moved === null ? null : 'failed',
									boot_schema_moved,
									rollback_ordered,
								}).action,
							);
		// the corpus reaches every documented action (a vacuous set proves nothing)
		expect([...actions].sort()).toEqual(
			[
				'deadline',
				'needs_restore',
				'poll',
				'rollback_ordered',
				'rolled_back',
				'run_failed',
				'schema_failed',
				'stalled',
				'unconfirmed',
				'updated',
			].sort(),
		);
		const at = render_src.indexOf('switch (verdict.action) {');
		expect(at).toBeGreaterThan(-1);
		expect(render_src.slice(0, at)).toContain('const verdict = step.verdict');
		// the switch block, by brace depth
		let depth = 0;
		let end = at;
		for (let i = render_src.indexOf('{', at); i < render_src.length; i++) {
			if (render_src[i] === '{') depth++;
			else if (render_src[i] === '}' && --depth === 0) {
				end = i;
				break;
			}
		}
		const block = render_src.slice(at, end);
		const labels = new Set([...block.matchAll(/^\s*case '([a-z_]+)'\s*:/gm)].map((m) => m[1]));
		for (const action of actions) {
			if (action === 'poll') continue;
			expect(labels.has(action), `poller switch has no case '${action}'`).toBe(true);
		}
		expect(/^\s*default\s*:/m.test(block)).toBe(true);
		expect(render_src.includes('running_run_step(')).toBe(false);
	});
});

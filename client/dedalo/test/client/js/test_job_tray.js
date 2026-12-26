// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_JOB_TRAY
 * Client-side coverage for the LONG-PROCESS MONITORING surface: the activity
 * tray, the shared job follower, and the floating dock they live in.
 *
 * WHY THESE ASSERTIONS AND NOT A RENDERED TRAY. `render_job_tray` calls
 * `get_activity` on mount and subscribes each live row to an SSE stream, so a
 * full render needs a logged-in backend with running jobs — not guaranteed in
 * the headless harness. What IS fixture-free, and is where the real bugs were,
 * splits in two:
 *
 *   1. `format_elapsed` is PURE, and it is the readout an operator stares at
 *      while waiting on an hour-long transcode. Its boundaries (unknown start,
 *      sub-minute, minute rollover, hour rollover) are exactly the places a
 *      "4m 12s" becomes "244s" or "NaN".
 *   2. `get_floating_dock` is the SHARED corner. It was private to
 *      error_report_launcher until the tray became its second tenant, and the
 *      one thing that must hold is that a second caller REUSES the dock instead
 *      of minting a rival one — two docks would stack two sets of global
 *      buttons in the same contested corner.
 *
 * Measured bug this file would have caught (2026-08-12): both new modules
 * referenced `data_manager`/`dd_console` as page globals when they are ES module
 * exports. The `dd_console` one threw INSIDE a promise chain where the module's
 * own `.catch` swallowed it — the tray mounted, reported no error, and silently
 * showed nothing. A module-load assertion is the cheapest guard against that
 * class, which is why the wiring checks below are not ceremony.
 */

import {create_job_follower_group, follow_job, format_elapsed} from '../../../core/common/js/job_follow.js'
import {ApiError} from '../../../core/common/js/api_error.js'
import {data_manager, release_stream_reader} from '../../../core/common/js/data_manager.js'
import {get_floating_dock} from '../../../core/common/js/floating_dock.js'
import {job_record_url, render_job_tray, stop_job} from '../../../core/page/js/job_tray.js'
import {render_job_progress} from '../../../core/common/js/job_progress.js'
import {ERROR_SIGNAL, reset_error_dispatch_state} from '../../../core/common/js/error_dispatch.js'



/**
* WITH_STUBBED_STREAM
* Run `body` with `data_manager.request_stream` replaced by a stream that opens
* and then says NOTHING — the shape of a transcode being followed. Restores the
* real method whatever happens, so one failing assertion cannot leave the rest of
* the suite talking to a stub.
*
* Stubbing the TRANSPORT and not `read_stream` is deliberate: the registry push
* and the reader lifecycle are the things under test, and they live in the real
* `read_stream`.
*
* @param {Function} body - async (stream_state) => void
* @returns {Promise<void>}
*/
const with_stubbed_stream = async function(body) {

	const original	= data_manager.request_stream
	const state		= {cancelled: 0, opened: 0}

	data_manager.request_stream = async function() {
		state.opened++
		return new ReadableStream({
			start : function() {
				// deliberately silent: a live job that has not published a frame yet
			},
			cancel : function() {
				state.cancelled++
			}
		})
	}

	try {
		await body(state)
	} finally {
		data_manager.request_stream = original
	}
}//end with_stubbed_stream



describe('JOB TRAY / LONG-PROCESS MONITORING CLIENT TEST', function() {

	this.timeout(10000)

	it('modules export the documented functions', function() {
		assert.equal(typeof render_job_tray, 'function', 'expected render_job_tray to be a function')
		assert.equal(typeof follow_job, 'function', 'expected follow_job to be a function')
		assert.equal(typeof format_elapsed, 'function', 'expected format_elapsed to be a function')
		assert.equal(typeof get_floating_dock, 'function', 'expected get_floating_dock to be a function')
	})

	it('format_elapsed says NOTHING when the start instant is unknown', function() {
		// A job whose pfile predates startedAtWall has no wall-clock start. The
		// readout must stay empty rather than render '56 years' from epoch 0.
		assert.equal(format_elapsed(null), '', 'expected empty string for null')
		assert.equal(format_elapsed(undefined), '', 'expected empty string for undefined')
		assert.equal(format_elapsed(0), '', 'expected empty string for 0 (epoch is not a start)')
	})

	it('format_elapsed renders seconds below a minute', function() {
		assert.equal(format_elapsed(Date.now() - 5000), '5s', 'expected 5s')
		assert.equal(format_elapsed(Date.now() - 59000), '59s', 'expected 59s')
	})

	it('format_elapsed rolls over to minutes, keeping the seconds', function() {
		// The rollover is the bit that silently breaks: a bare Math.floor of
		// minutes loses the seconds and the readout appears frozen for 60s at a
		// time — which on a long encode is exactly the "is it stuck?" question
		// this whole subsystem exists to answer.
		assert.equal(format_elapsed(Date.now() - 60000), '1m 0s', 'expected 1m 0s')
		assert.equal(format_elapsed(Date.now() - 252000), '4m 12s', 'expected 4m 12s')
	})

	it('format_elapsed rolls over to hours (an interview transcode is long)', function() {
		assert.equal(format_elapsed(Date.now() - 3600000), '1h 0m', 'expected 1h 0m')
		assert.equal(format_elapsed(Date.now() - 5400000), '1h 30m', 'expected 1h 30m')
	})

	it('format_elapsed never renders a negative age', function() {
		// Server and browser clocks disagree; a start "in the future" must clamp
		// to 0s rather than render '-3s'.
		assert.equal(format_elapsed(Date.now() + 5000), '0s', 'expected 0s for a future start')
	})

	it('get_floating_dock creates the dock once and REUSES it', function() {
		const first = get_floating_dock()
		assert.ok(first, 'expected a dock element')
		assert.equal(first.id, 'floating_dock', 'expected the shared dock id')

		const second = get_floating_dock()
		assert.equal(second, first, 'expected the SAME node — a second dock would stack rival global buttons in one corner')

		// And it must really be in the document, or its tenants render nowhere.
		assert.ok(document.getElementById('floating_dock'), 'expected the dock mounted in the document')
	})


	// ── NO USER, NO TRAY ──────────────────────────────────────────────────────
	// Measured bug (2026-08-13): render_page mounts the tray for the LOGIN
	// element too, and the tray's first act is get_activity — which the session
	// gate answers 401 error.code 'auth.not_logged' to an anonymous caller. page.js
	// turns that token into the re-login OVERLAY, so the boot login form got a
	// second login panel stacked on it and the operator typed the credentials
	// twice. The guard is in the tray, so no mount site can reintroduce it.

	it('render_job_tray mounts NOTHING and asks NOTHING when logged out', async function() {

		const was_logged	= page_globals.is_logged
		const was_tray		= page_globals.job_tray
		const original		= data_manager.request
		let requests		= 0

		data_manager.request = async function() {
			requests++
			return {ok: true, data: false}
		}

		// Counted, not asserted at zero: the harness page may legitimately carry a
		// tray of its own — what must not happen is a NEW one.
		const trays_before = document.querySelectorAll('.job_tray').length

		try {
			page_globals.is_logged	= false
			page_globals.job_tray	= null

			const tray = render_job_tray()

			// let any (wrongly) fired read reach the stub
			await new Promise(resolve => setTimeout(resolve, 50))

			assert.equal(tray, null, 'expected NO tray controller for an anonymous page')
			assert.equal(requests, 0, 'expected NO get_activity — its 401 is what raises the duplicate login panel')
			assert.equal(page_globals.job_tray ?? null, null, 'expected no tray published to page_globals')
			assert.equal(
				document.querySelectorAll('.job_tray').length,
				trays_before,
				'expected no tray node added to the document'
			)
		} finally {
			data_manager.request	= original
			page_globals.is_logged	= was_logged
			page_globals.job_tray	= was_tray
		}
	})


	// ── THE CONNECTION IS THE RESOURCE ────────────────────────────────────────
	// A followed job holds one HTTP connection for as long as it runs, and a
	// browser grants six per origin over HTTP/1.1. Measured bug (2026-08-13):
	// follow_job's cancel() only muted its callbacks, so closing and reopening
	// tool_media_versions over one long transcode left a live stream behind each
	// time; at the sixth, every request on the page queued forever — /health
	// first, the very probe data_manager uses to tell a busy server from a dead
	// one — and the panel froze on 'Loading…' with 6 s timeouts against a server
	// answering in milliseconds. Reproduced exactly at 6 held streams. These
	// assertions are what stands between that bug and its return.

	it('follow_job cancel RELEASES the reader, it does not merely mute it', async function() {

		await with_stubbed_stream(async function(state) {

			const registry	= page_globals.stream_readers
			const before	= registry.length

			let done_calls	= 0
			const cancel	= follow_job('test_job_1', {
				on_done : function() { done_calls++ }
			})

			// let request_stream resolve and read_stream register its reader
			await new Promise(resolve => setTimeout(resolve, 50))
			assert.equal(registry.length, before + 1, 'expected the reader registered while following')

			cancel()
			await new Promise(resolve => setTimeout(resolve, 50))

			assert.equal(state.cancelled, 1, 'expected the underlying stream CANCELLED — a muted callback still holds the connection')
			assert.equal(registry.length, before, 'expected the reader dropped from page_globals.stream_readers')
			assert.equal(done_calls, 0, 'expected no on_done on an explicit cancel (the caller is tearing down)')

			// Idempotent: teardown paths overlap (a destroy after a re-render).
			cancel()
			assert.equal(state.cancelled, 1, 'expected a second cancel to be a no-op')
		})
	})


	// THE HAND-OVER (WC-2026-12-22-job-events-reconnect-frame): the server ends a stream at
	// its lifetime on a frame still running with `reconnect: true`. Before, that close read
	// as the job's end: a running import unlocked its button, a transcode was 'lost'.
	const with_scripted_streams = async (scripts, body) => {
		const original	= data_manager.request_stream
		const asked		= []
		data_manager.request_stream = async (options) => {
			asked.push(options.body.options.job_id)
			const frames = scripts[asked.length - 1]
			if (!frames) {
				throw new Error('one stream too many')
			}
			return new ReadableStream({
				start : (controller) => {
					for (const frame of frames) {
						controller.enqueue(new TextEncoder().encode(`data:\n${JSON.stringify(frame)}\n\n`))
					}
					controller.close()
				}
			})
		}
		try {
			await body(asked)
		} finally {
			data_manager.request_stream = original
		}
	}
	const HANDED_OVER = {is_running: true, reconnect: true, data: {row: 2}}

	it('follow_job re-subscribes on a handed-over stream and ends ONCE, on the terminal frame', async function() {
		const terminal = {is_running: false, data: {report: 'done'}, errors: []}
		await with_scripted_streams([
			[{is_running: true, data: {row: 1}}, HANDED_OVER],
			[{is_running: true, data: {row: 3}}, HANDED_OVER],
			[terminal]
		], async (asked) => {
			const before	= page_globals.stream_readers.length
			const seen		= []
			const done		= []
			follow_job('test_job_long', {
				on_frame	: (frame) => seen.push(frame.data),
				on_done		: (frame) => done.push(frame)
			})
			await new Promise(resolve => setTimeout(resolve, 100))

			assert.deepEqual(asked, ['test_job_long', 'test_job_long', 'test_job_long'], 'expected the same job asked again')
			assert.deepEqual(done, [terminal], 'expected ONE on_done, with the terminal frame')
			// read_stream's greeting reaches the caller for the first stream only
			assert.equal(seen.filter(data => data.msg).length, 1, 'expected no "Preparing data..." over a live progress')
			assert.deepEqual(seen.filter(data => data.row).map(data => data.row), [1, 2, 3, 2])
			assert.equal(page_globals.stream_readers.length, before, 'expected every reader released')
		})
	})

	it('a stream that closes WITHOUT the hand-over still ends as unknown (null)', async function() {
		await with_scripted_streams([[HANDED_OVER], [{is_running: true, data: {row: 3}}]], async (asked) => {
			const done = []
			follow_job('test_job_dead', {on_done : (frame) => done.push(frame)})
			await new Promise(resolve => setTimeout(resolve, 100))
			assert.equal(asked.length, 2)
			assert.deepEqual(done, [null])
		})
	})

	it('a follower cancelled on the hand-over frame opens no further stream', async function() {
		await with_scripted_streams([[HANDED_OVER]], async (asked) => {
			const done = []
			const cancel = follow_job('test_job_left', {
				on_frame	: (frame) => { if (frame.reconnect) cancel() },
				on_done		: (frame) => done.push(frame)
			})
			await new Promise(resolve => setTimeout(resolve, 100))
			assert.equal(asked.length, 1)
			assert.deepEqual(done, [])
		})
	})


	it('release_stream_reader splices its OWN entry, by identity', async function() {

		// The registry is shared with make_backup, unit_test, the move_* widgets
		// and tool_diffusion — a `length = 0` here would orphan their readers.
		const registry	= page_globals.stream_readers
		const before	= registry.length

		let cancelled	= false
		const mine		= {cancel : function() { cancelled = true }}
		const other		= {cancel : function() { assert.fail('a foreign reader must never be cancelled') }}
		registry.push(other, mine)

		const released = release_stream_reader(mine, 'test')

		assert.equal(released, true, 'expected release_stream_reader to report the release')
		assert.equal(cancelled, true, 'expected reader.cancel() called — that is what closes the connection')
		assert.equal(registry.indexOf(mine), -1, 'expected MY entry gone')
		assert.ok(registry.indexOf(other) !== -1, 'expected the OTHER consumer\'s reader untouched')

		assert.equal(release_stream_reader(null), false, 'expected a null reader to be a safe no-op')

		// restore the registry to the state the rest of the suite found it in
		registry.splice(registry.indexOf(other), 1)
		assert.equal(registry.length, before, 'expected the registry restored')
	})


	it('a follower group releases EVERY stream it opened', async function() {

		// This is the lifetime tool_media_versions hangs its panel on: one
		// cancel_all() in destroy() (and at the head of each render pass) must give
		// back every connection the surface opened, however many tiers it followed.
		await with_stubbed_stream(async function(state) {

			const registry	= page_globals.stream_readers
			const before	= registry.length
			const group		= create_job_follower_group()

			group.follow('test_job_a', {})
			group.follow('test_job_b', {})
			group.follow('test_job_c', {})
			await new Promise(resolve => setTimeout(resolve, 50))

			assert.equal(group.size(), 3, 'expected 3 tracked followers')
			assert.equal(registry.length, before + 3, 'expected 3 readers registered')

			group.cancel_all()
			await new Promise(resolve => setTimeout(resolve, 50))

			assert.equal(state.cancelled, 3, 'expected all 3 streams cancelled')
			assert.equal(group.size(), 0, 'expected the group emptied')
			assert.equal(registry.length, before, 'expected every reader dropped from the shared registry')
		})
	})

	// ── A JOB'S FAILURE IS THE JOB'S, NOT THE PAGE'S ──────────────────────────
	// Measured defect (2026-09-24): job frames began carrying a typed `error`, and
	// follow_job sent every one through the PAGE policy. A background export
	// refused with 'perm.denied' (one locator into a record outside the user's
	// projects) ran 'no_access_page' → page_globals.page_error, and every render
	// on the page drew the no-access panel until a reload. An untyped worker
	// failure ('internal.unexpected') added a toast + the defect-report signal on
	// top of the row the caller already paints. Only the session class
	// ('relogin') may leave follow_job; the rest reaches the caller in the frame.
	const follow_terminal_frame = async (frame) => {
		const original = data_manager.request_stream
		data_manager.request_stream = async () => {
			return new ReadableStream({
				start : (controller) => {
					controller.enqueue(new TextEncoder().encode(`data:\n${JSON.stringify(frame)}\n\n`))
					controller.close()
				}
			})
		}
		try {
			return await new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('follow_job never finished')), 3000)
				follow_job('test_job_failed', {
					on_done : (done_frame) => {
						clearTimeout(timer)
						// let a (non-awaited) dispatch run before the caller asserts
						setTimeout(() => resolve(done_frame), 50)
					}
				})
			})
		} finally {
			data_manager.request_stream = original
		}
	}

	for (const code of ['perm.denied', 'perm.out_of_scope', 'internal.unexpected']) {
		it(`a terminal job frame with error '${code}' stays JOB-scoped (no page error, no signal)`, async () => {
			const had_page_error	= Object.hasOwn(page_globals, 'page_error')
			const saved_page_error	= page_globals.page_error
			page_globals.page_error = undefined
			reset_error_dispatch_state()
			let signals = 0
			const on_signal = () => { signals++ }
			window.addEventListener(ERROR_SIGNAL, on_signal)
			try {
				const frame = {
					id			: 'test_job_failed',
					is_running	: false,
					status		: 'error',
					errors		: ['refused'],
					error		: {code, message:'refused'}
				}
				const done_frame = await follow_terminal_frame(frame)
				assert.ok(done_frame?.error?.code===code, 'expected the caller handed the terminal frame with its error')
				assert.ok(!page_globals.page_error, `expected no page_globals.page_error from a job's '${code}' — it blanks every later render`)
				assert.equal(signals, 0, `expected no page-wide error signal from a job's '${code}'`)
			} finally {
				window.removeEventListener(ERROR_SIGNAL, on_signal)
				reset_error_dispatch_state()
				// restore the slot as found (an absent slot and an undefined one read the same)
				page_globals.page_error = had_page_error ? saved_page_error : undefined
			}
		})
	}
})

/**
* RENDER_JOB_PROGRESS (core/common/js/job_progress.js)
* The ONE running-build readout (tool_media_versions tier cells, component_av's
* empty player): determinate only when a percentage was reported, and another
* operator's name as TEXT — it is their self-editable display name.
*/
describe('RENDER_JOB_PROGRESS', function() {

	it('determinate with a percentage, indeterminate without one', function() {
		const parent	= document.createElement('div')
		const ui_bar	= render_job_progress({progress : null, started_at : Date.now()}, parent)
		const track		= parent.querySelector('.job_progress_track')
		assert.ok(track.classList.contains('indeterminate'), 'expected an indeterminate bar without a percentage')
		ui_bar.update(40)
		assert.ok(!track.classList.contains('indeterminate'), 'expected a determinate bar with one')
		assert.equal(parent.querySelector('.job_progress_fill').style.width, '40%')
		ui_bar.stop()
	})

	it('renders the owner name as text, never markup', function() {
		const parent	= document.createElement('div')
		const ui_bar	= render_job_progress({progress : 10, started_at : Date.now(), owner_name : '<img src=x>'}, parent)
		const owner		= parent.querySelector('.job_progress_owner')
		assert.equal(owner.textContent, '<img src=x>')
		assert.equal(owner.querySelector('img'), null, 'expected no element parsed from the name')
		ui_bar.stop()
	})
})



// RCX-165: the 'open record' link read a page_globals key the server never
// sends (`undefined/?tipo=…`) with v6's dead params. It is now this page's path
// plus the start handler's own deep-link params, and that URL opens the record.
describe('STOP_JOB', function() {

	it('names the job as the server reads it, and answers whether the stop was accepted', async function() {
		const original	= data_manager.request
		let sent		= null
		let answer		= {ok: true, data: true}
		data_manager.request = async (options) => {
			sent = options.body
			return answer
		}
		try {
			assert.strictEqual(await stop_job({job_id: 'test_job_1'}), true)
			assert.deepEqual(sent, {dd_api: 'dd_utils_api', action: 'stop_process', options: {pfile: 'test_job_1'}})
			answer = {ok: false, error: new ApiError({code: 'resource.not_found', status: 404, message: 'refused by the test'})}
			assert.strictEqual(await stop_job({job_id: 'test_job_1'}), false)
		} finally {
			data_manager.request = original
		}
	})
})



describe('JOB_RECORD_URL', function() {

	it('builds this page\'s deep link to the record in edit mode', function() {
		assert.strictEqual(
			job_record_url({section_tipo: 'test3', section_id: 1}, '/dedalo/core/page/'),
			'/dedalo/core/page/?tipo=test3&id=1&mode=edit'
		)
		assert.notInclude(job_record_url({section_tipo: 'a&b', section_id: '1 2'}, '/p/'), 'a&b', 'params are encoded')
	})

	it('the start handler answers that URL with the record in edit mode', async function() {
		const url = new URL(job_record_url({section_tipo: 'test3', section_id: 1}, '/dedalo/core/page/'), window.location.origin)
		const response = await data_manager.request({
			body: {
				action	: 'start',
				prevent_lock : true,
				options	: {search_obj: Object.fromEntries(url.searchParams.entries()), menu: false}
			}
		})
		const context = response?.data?.context ?? []
		const section = context.find(el => el.tipo === 'test3')
		assert.ok(section, 'the page element is the record\'s section')
		assert.strictEqual(section.mode, 'edit')
	})
})




// @license-end

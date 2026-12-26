// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals */
/*eslint no-undef: "error"*/
'use strict';

/**
* TEST_ERROR_STREAM
* The streaming half of the transport (data_manager.request_stream /
* request_fetch_stream / read_stream) and normalize_stream_error.
*
* WHY THESE ASSERTIONS. A stream that fails used to be indistinguishable from
* one that ended: a 401 body handed to read_stream found no SSE framing and
* closed cleanly, and a network failure left the promise pending forever. Both
* are asserted to REJECT — with an ApiError whose CODE is the server's
* (`auth.not_logged` mid-job is what finally triggers relogin), or `client.*`
* for a foreign status / network failure / caller abort. read_stream's
* synthetic frame for an unparseable message is asserted to carry a
* `client.bad_response` ApiError under `error` (source 'stream') and to reach
* `on_read`, so a consumer using normalize_stream_error sees it.
*
* NO BACKEND: `fetch` is stubbed on window and restored in `finally`; streams
* are built from ReadableStream + TextEncoder in-page.
*/

import {create_sse_frame_parser, data_manager, release_stream_reader} from '../../../core/common/js/data_manager.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {ApiError, CLIENT_ERROR, is_api_error, normalize_stream_error} from '../../../core/common/js/api_error.js'
import {create_live_controller} from '../../../core/area_maintenance/widgets/diffusion_server_control/js/live_diffusion_server_control.js'



// with_stubbed_fetch — replace window.fetch, run fn, always restore
	const with_stubbed_fetch = async (impl, fn) => {
		const original = window.fetch
		window.fetch = impl
		try {
			await fn()
		} finally {
			window.fetch = original
		}
	}

// sse_stream — a ReadableStream that emits the given SSE messages then closes
	const sse_stream = (messages) => new ReadableStream({
		start(controller) {
			const encoder = new TextEncoder()
			for (const message of messages) {
				controller.enqueue(encoder.encode('data:\n' + message + '\n\n'))
			}
			controller.close()
		}
	})

// read_all — drive read_stream to completion, collecting frames
	const read_all = (stream) => new Promise((resolve) => {
		const frames = []
		let reader = null
		reader = data_manager.read_stream(
			stream,
			(frame) => frames.push(frame),
			() => {
				release_stream_reader(reader)
				resolve(frames)
			}
		)
	})

// expect_rejection — await a promise that MUST reject; return the reason
	const expect_rejection = async (promise) => {
		try {
			await promise
		} catch (reason) {
			return reason
		}
		assert.fail('expected a rejection')
	}



describe('ERROR_STREAM — request_stream / request_fetch_stream failures reject with an ApiError', function() {

	it('a non-2xx envelope answer rejects with the SERVER code (auth.not_logged mid-job)', async function() {
		await with_stubbed_fetch(async () => new Response(JSON.stringify({ok: false, request_id: 'rq-s', error: {code: 'auth.not_logged', message: 'Authentication required'}}), {status: 401, headers: {'content-type': 'application/json'}}), async () => {
			const reason = await expect_rejection(data_manager.request_stream({body: {action: 'follow'}}))
			assert.isTrue(is_api_error(reason))
			assert.equal(reason.code, 'auth.not_logged')
			assert.equal(reason.status, 401)
			assert.equal(reason.request_id, 'rq-s')
			assert.instanceOf(reason, Error, 'legacy .message readers still work')
		})
	})

	it('a non-2xx that is not an envelope rejects with client.http_status', async function() {
		await with_stubbed_fetch(async () => new Response('<html>502</html>', {status: 502, statusText: 'Bad Gateway', headers: {'content-type': 'text/html'}}), async () => {
			const reason = await expect_rejection(data_manager.request_stream({body: {action: 'follow'}}))
			assert.equal(reason.code, CLIENT_ERROR.HTTP_STATUS)
			assert.equal(reason.details.status, 502)
		})
	})

	it('a network failure rejects with client.network; the caller\'s abort rejects with client.aborted', async function() {
		await with_stubbed_fetch(async () => { throw new TypeError('Failed to fetch') }, async () => {
			const reason = await expect_rejection(data_manager.request_stream({body: {action: 'follow'}}))
			assert.equal(reason.code, CLIENT_ERROR.NETWORK)
		})
		await with_stubbed_fetch((url, init) => new Promise((resolve, reject) => {
			init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
		}), async () => {
			const controller = new AbortController()
			const pending = data_manager.request_stream({body: {action: 'follow'}, signal: controller.signal})
			controller.abort()
			const reason = await expect_rejection(pending)
			assert.equal(reason.code, CLIENT_ERROR.ABORTED)
		})
	})

	it('a 2xx resolves the body stream (unchanged contract)', async function() {
		await with_stubbed_fetch(async () => new Response(sse_stream(['{"is_running":true}']), {status: 200, headers: {'content-type': 'text/event-stream'}}), async () => {
			const stream = await data_manager.request_stream({body: {action: 'follow'}})
			assert.instanceOf(stream, ReadableStream)
			await stream.cancel()
		})
	})

	it('request_fetch_stream: envelope code on non-2xx, client.http_status on a status page, client.network on failure', async function() {
		await with_stubbed_fetch(async () => new Response(JSON.stringify({ok: false, error: {code: 'perm.denied'}}), {status: 403, headers: {'content-type': 'application/json'}}), async () => {
			const reason = await expect_rejection(data_manager.request_fetch_stream({body: {action: 'export'}}))
			assert.equal(reason.code, 'perm.denied')
		})
		await with_stubbed_fetch(async () => new Response('nope', {status: 500}), async () => {
			const reason = await expect_rejection(data_manager.request_fetch_stream({body: {action: 'export'}}))
			assert.equal(reason.code, CLIENT_ERROR.HTTP_STATUS)
		})
		await with_stubbed_fetch(async () => { throw new TypeError('Failed to fetch') }, async () => {
			const reason = await expect_rejection(data_manager.request_fetch_stream({body: {action: 'export'}}))
			assert.equal(reason.code, CLIENT_ERROR.NETWORK)
		})
	})
})



describe('ERROR_STREAM — read_stream frames', function() {

	it('a valid frame reaches on_read as parsed; the preface frame comes first', async function() {
		const frames = await read_all(sse_stream(['{"is_running":true,"data":{"msg":"working"}}', '{"is_running":false,"data":{"msg":"done"}}']))
		assert.isAtLeast(frames.length, 3)
		assert.equal(frames[0].data.msg, 'Preparing data...')
		assert.deepEqual(frames[1], {is_running: true, data: {msg: 'working'}})
		assert.isNull(normalize_stream_error(frames[1]))
	})

	it('an unparseable frame becomes a synthetic frame with error = ApiError client.bad_response (source stream)', async function() {
		const frames = await read_all(sse_stream(['{not json at all']))
		const bad = frames.find((frame) => frame.error)
		assert.ok(bad, 'the synthetic frame reached on_read')
		assert.isTrue(is_api_error(bad.error))
		assert.equal(bad.error.code, CLIENT_ERROR.BAD_RESPONSE)
		assert.equal(bad.error.source, 'stream')
		assert.equal(bad.error.details.reason, 'invalid_json')
		assert.isTrue(bad.data_string.startsWith('{not json at all'), 'the raw payload is kept for diagnosis')
		assert.strictEqual(normalize_stream_error(bad), bad.error)
	})

	it('a server end-of-run error frame (v2) normalises to its code; a v1 data.errors frame is ignored', function() {
		const v2 = normalize_stream_error({is_running: false, request_id: 'rq-e', error: {code: 'diffusion.job_failed', message: 'x', label_key: 'error_diffusion_job_failed', retryable: false}})
		assert.equal(v2.code, 'diffusion.job_failed')
		assert.equal(v2.request_id, 'rq-e')
		assert.equal(v2.source, 'stream')
		assert.equal(v2.label_key, 'error_diffusion_job_failed')
		assert.isNull(
			normalize_stream_error({is_running: false, data: {msg: 'Process failed', errors: ['not_logged']}, total_time: '2 sec'}),
			'the v1 frame shape is no longer read (P4)'
		)
	})

	it('a BARE v2 error body (the agent SSE `event: error` data) normalises to its code', function() {
		// ERRORS_SPEC §5.3: the event NAME already says terminal, so the agent stream
		// sends the error BODY itself — no `is_running:false`, no nested `error`
		// (src/core/api/handlers/dd_mcp_api.ts agentErrorFrame).
		const bare = normalize_stream_error({
			code		: 'ai.provider_failed',
			category	: 'unavailable',
			message		: 'The model provider failed',
			label_key	: 'error_ai_provider_failed',
			retryable	: true,
			details		: {hint: 'Retry; the provider may be transient'}
		})
		assert.equal(bare.code, 'ai.provider_failed')
		assert.equal(bare.source, 'stream')
		assert.equal(bare.label_key, 'error_ai_provider_failed')
		assert.isTrue(bare.retryable)
		assert.equal(bare.details.hint, 'Retry; the provider may be transient')
		// the wrapper shapes still win, and a progress frame is still not an error
		assert.isNull(normalize_stream_error({is_running: true, data: {msg: 'working'}}))
		assert.isNull(normalize_stream_error({is_running: false}))
	})

	it('read_stream registers and release_stream_reader forgets the reader (connection is the resource)', async function() {
		const before = page_globals.stream_readers.length
		await read_all(sse_stream(['{"is_running":false}']))
		assert.equal(page_globals.stream_readers.length, before, 'released after on_done')
		const api_error = new ApiError({code: 'x.y'})
		assert.equal(api_error.name, 'ApiError')
	})
})


// RCX-166: the reassembly judged each network chunk alone. A chunk boundary
// inside the '\n\n' separator merged two frames into one invalid-JSON error
// frame, and a final '\n' arriving alone never closed the terminal frame — a
// FINISHED job was reported as a failure, its return value lost. Frames are
// the server's real framing (job_stream.ts encodeSseChunk: padded to 16 KiB).
describe('ERROR_STREAM — a job stream refused past the per-user limit asks for single frames', function() {

	const refusal = () => new Response(JSON.stringify({
		ok			: false,
		request_id	: 'r1',
		data		: null,
		error		: {code: 'request.too_many_streams', category: 'limit', message: 'x', label_key: 'error_request_too_many_streams', retryable: true, details: {limit: 4}}
	}), {status: 429, headers: {'Content-Type': 'application/json'}})

	const open = () => data_manager.request_stream({
		snapshot_rate_ms	: 5,
		body				: {dd_api: 'dd_utils_api', action: 'get_job_events', options: {job_id: 'j1'}}
	})

	it('the caller reads the same frames, to the end of the job, and no error is published', async function() {
		const sent		= []
		const frames	= [{is_running: true, data: 1}, {is_running: true, data: 2}, {is_running: false, data: 'report'}]
		let published	= 0
		const token		= event_manager.subscribe('api_error', () => { published++ })
		try {
			await with_stubbed_fetch(async (url, init) => {
				const body = JSON.parse(init.body)
				sent.push(body.options)
				return body.options.snapshot===true
					? new Response(sse_stream([JSON.stringify(frames[sent.length-2])]), {status: 200})
					: refusal()
			}, async () => {
				const read = await read_all(await open())
				// read_stream greets with its own 'Preparing data...' frame
				assert.deepEqual(read.slice(1), frames)
			})
		} finally {
			event_manager.unsubscribe(token)
		}
		assert.deepEqual(sent[0], {job_id: 'j1'})
		assert.deepEqual(sent.slice(1), frames.map(() => ({job_id: 'j1', snapshot: true})))
		assert.equal(published, 0)
	})

	it('a cancelled stand-in stops asking', async function() {
		let asked = 0
		await with_stubbed_fetch(async (url, init) => {
			if (JSON.parse(init.body).options.snapshot!==true) {
				return refusal()
			}
			asked++
			return new Response(sse_stream([JSON.stringify({is_running: true})]), {status: 200})
		}, async () => {
			const reader = (await open()).getReader()
			await reader.read()
			await reader.cancel()
			const at_cancel = asked
			assert.isAbove(at_cancel, 0)
			await new Promise(resolve => setTimeout(resolve, 60))
			assert.equal(asked, at_cancel)
		})
	})

	it('any other refusal still rejects', async function() {
		await with_stubbed_fetch(async () => new Response('', {status: 503}), async () => {
			const reason = await expect_rejection(open())
			assert.equal(reason.code, CLIENT_ERROR.HTTP_STATUS)
		})
	})
})



describe('ERROR_STREAM — read_stream reassembles frames across ANY chunk boundary', function() {

	const PAD = 16384
	const frame_bytes = (json) => {
		let payload = 'data:\n' + json
		if (payload.length < PAD) payload += ' '.repeat(PAD - payload.length)
		return new TextEncoder().encode(payload + '\n\n')
	}
	const concat = (...arrays) => {
		const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0))
		let at = 0
		for (const a of arrays) { out.set(a, at); at += a.length }
		return out
	}
	// a stream that delivers `bytes` cut at the given offsets
	const chunked_stream = (bytes, cuts) => new ReadableStream({
		start(controller) {
			let from = 0
			for (const cut of [...cuts, bytes.length]) {
				if (cut > from) controller.enqueue(bytes.slice(from, cut))
				from = cut
			}
			controller.close()
		}
	})
	const A = '{"is_running":true,"data":{"msg":"working ñ"}}'
	const B = '{"is_running":false,"result":{"file":"backup_2026.sql.gz"},"data":{"msg":"done — ✓"}}'
	const bytes = concat(frame_bytes(A), frame_bytes(B))
	const first_end = frame_bytes(A).length

	const frames_of = async (cuts) => (await read_all(chunked_stream(bytes, cuts))).slice(1) // [0] = preface

	it('a boundary at every byte around the separator and the frame head yields exactly A then B', async function() {
		for (let cut = first_end - 4; cut <= first_end + 7; cut++) {
			const frames = await frames_of([cut])
			assert.deepEqual(frames, [JSON.parse(A), JSON.parse(B)], `cut at ${cut - first_end} from the separator end`)
		}
	})

	it('the terminal frame\'s last \\n arriving alone still closes it', async function() {
		const frames = await frames_of([bytes.length - 1])
		assert.deepEqual(frames, [JSON.parse(A), JSON.parse(B)])
	})

	it('segment-sized reads (every 1460 bytes) and 1-byte reads near the end deliver both frames', async function() {
		const cuts = []
		for (let at = 1460; at < bytes.length; at += 1460) cuts.push(at)
		assert.deepEqual(await frames_of(cuts), [JSON.parse(A), JSON.parse(B)])
		const tail = []
		for (let at = bytes.length - 20; at < bytes.length; at++) tail.push(at)
		assert.deepEqual(await frames_of(tail), [JSON.parse(A), JSON.parse(B)])
	})

	it('several frames in one read are all delivered, in order', async function() {
		assert.deepEqual(await frames_of([]), [JSON.parse(A), JSON.parse(B)])
	})

	it('a multibyte character split across reads is decoded whole (no U+FFFD)', async function() {
		const at = new TextEncoder().encode('data:\n{"is_running":true,"data":{"msg":"working ').length + 1 // inside 'ñ'
		const frames = await frames_of([at])
		assert.strictEqual(frames[0].data.msg, 'working ñ')
	})

	it('read_stream delivers a terminal frame the server closed without its final separator', async function() {
		const unterminated = new TextEncoder().encode('data:\n' + B + '   ')
		const frames = (await read_all(chunked_stream(concat(frame_bytes(A), unterminated), [10]))).slice(1)
		assert.deepEqual(frames, [JSON.parse(A), JSON.parse(B)])
	})

	it('create_sse_frame_parser: a frame the server closed without its final separator is flushed', function() {
		const parser = create_sse_frame_parser()
		assert.deepEqual(parser.push('data:\n{"a":1}' + ' '.repeat(10) + '\n\ndata:\n{"b":2}   \n'), ['{"a":1}'])
		assert.deepEqual(parser.flush(), ['{"b":2}'])
		assert.deepEqual(parser.flush(), [], 'flushed once')
	})

	it('create_sse_frame_parser: a ":\\n" comment heartbeat between frames is not payload', function() {
		// the diffusion status stream (src/diffusion/jobs/sse.ts encodeSseCommentHeartbeat)
		const parser = create_sse_frame_parser()
		const pad = ' '.repeat(10)
		const out = [
			...parser.push('data:\n{"a":1}' + pad + '\n\n'),
			...parser.push(':\n'),
			...parser.push('data:\n{"a":2}' + pad + '\n\n'),
			...parser.push(':\n\n'),
			...parser.flush()
		]
		assert.deepEqual(out, ['{"a":1}', '{"a":2}'])
	})
})



describe('ERROR_STREAM — the live diffusion queue widget keeps the frame after a heartbeat (RCY-291)', function() {

	this.timeout(10000)

	// the server's queue stream: a ':\n' comment heartbeat (no separator of its
	// own) followed by a change frame, exactly as src/diffusion/jobs/sse.ts writes it
	const stream_of = (chunks) => new ReadableStream({
		start(controller) {
			const encoder = new TextEncoder()
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
			// stays open: a real follow_queue does not end after one frame
		}
	})

	const drive = async function(chunks) {
		const content_data = document.createElement('div')
		content_data.innerHTML = '<span class="dsc_live_chip"></span>'
		document.body.appendChild(content_data)
		let reloads = 0
		const self = {
			value			: {is_admin: true},
			ar_instances	: [],
			follow_queue	: async () => stream_of(chunks)
		}
		const controller = create_live_controller(self, content_data, {on_reload: () => { reloads++ }})
		try {
			controller.evaluate()
			const until = Date.now() + 3000
			while (reloads === 0 && Date.now() < until) await new Promise(r => setTimeout(r, 20))
			return reloads
		} finally {
			controller.destroy()
			content_data.remove()
		}
	}

	const frame = 'data:\n' + JSON.stringify({kind: 'diffusion_queue', refresh: true}) + '   \n\n'

	it('a change frame that follows the heartbeat is APPLIED, not dropped', async function() {
		assert.strictEqual(await drive([':\n' + frame]), 1)
	})

	it('the heartbeat in its own chunk, the frame in the next: still applied', async function() {
		assert.strictEqual(await drive([':\n', ':\n', frame]), 1)
	})

	it('control: a frame with no heartbeat is applied', async function() {
		assert.strictEqual(await drive([frame]), 1)
	})
})



// @license-end

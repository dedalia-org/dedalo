// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global page_globals */
/*eslint no-undef: "error"*/

import {
	following_lost,
	normalize_stream_error,
	request_failed,
	response_data,
} from '../../../core/common/js/api_error.js';
import { data_manager, release_stream_reader } from '../../../core/common/js/data_manager.js';
import { outcome_unknown } from '../../../core/common/js/error_dispatch.js';
import { error_text } from '../../../core/common/js/render_api_error.js';
import { render_stream } from '../../../core/common/js/render_common.js';
// imports
import { ui } from '../../../core/common/js/ui.js';
import { escape_html } from '../../../core/common/js/utils/render_escape.js';

/**
 * RENDER_TOOL_NUMISDATA_ACQUISITION
 * preview_url/commit_lots both run as background jobs (server/index.ts) and
 * stream progress via stream_background_job below: 1) Preview builds a
 * review list (checkbox per lot, nothing written yet), 2) Confirm import
 * runs commit_lots and shows the per-lot result.
 * @module render_tool_numisdata_acquisition
 */
// a constructor: the methods below hang from its prototype, which an arrow function has not
export function render_tool_numisdata_acquisition() {
	return true;
} //end render_tool_numisdata_acquisition

/**
 * STATUS_UPDATE_RATE_MS
 * How often get_process_status sends a job frame — one every update_rate,
 * changed or not, until the terminal one (src/core/api/process_status.ts).
 */
const STATUS_UPDATE_RATE_MS = 1000;

/**
 * How long a job's status stream may stay SILENT before it is declared lost
 * (the idle watchdog in stream_background_job): 15 missed frames. Long enough
 * for a busy event loop, short enough that a half-open connection does not
 * freeze the panel for good.
 */
let status_idle_limit_ms = 15 * STATUS_UPDATE_RATE_MS;

/**
 * SET_STATUS_IDLE_LIMIT_FOR_TEST
 * TEST SEAM (acquisition_harness.js describe_job_state_honesty): shortens the
 * idle limit so a half-open stream is declared lost within the test's budget.
 * @param {number} ms
 * @returns {Function} restore
 */
export const set_status_idle_limit_for_test = (ms) => {
	const previous = status_idle_limit_ms;
	status_idle_limit_ms = ms;
	return () => {
		status_idle_limit_ms = previous;
	};
}; //end set_status_idle_limit_for_test

/**
 * SET_BUSY
 * An action button's in-flight state. `disabled` is what stops a second
 * activation from EVERY input: the 'loading' class (the spinner) alone is
 * pointer-events:none, and Enter/Space on the focused button still clicked it —
 * a second job beside the first. The click handlers ALSO refuse while busy
 * (is_busy): a disabled attribute is page state that anything can clear.
 * @param {HTMLElement} button
 * @param {boolean} busy
 */
const set_busy = (button, busy) => {
	button.disabled = busy;
	button.classList.toggle('loading', busy);
}; //end set_busy

/** Whether an action button's job is in flight (set_busy). */
const is_busy = (button) => button.classList.contains('loading');

/**
 * JOB_ROW_OF_KIND
 * Whether one row of dd_utils_api::get_activity (src/core/api/activity.ts
 * ActivityRow) is a job of `job_kind` (`<tool>_<action>`, the kind
 * src/core/tools/background.ts submits). "Check my jobs" lists only these, and
 * an EMPTY list is what offers the operator a new attempt — so a rule that
 * stopped matching would offer a second commit beside a running first one.
 * ActivityRow carries no kind field today (job_id is documented opaque), so
 * this reads the job manager's id grammar `<kind>_u<owner>_<instance>_<counter>`
 * (media/jobs.ts nextId, since RCY-120 — the pid gave way to the instance); an id
 * of the earlier `<kind>_<pid>_<counter>` grammar (a previous server life) still
 * reads as its kind. Not a convention trusted on faith: the gate
 * test/unit/acquisition_job_activity_native.test.ts runs REAL background jobs
 * through scheduleBackground and feeds their rows to THIS function — a server
 * rename turns it red.
 * @param {Object} row - one get_activity row
 * @param {string} job_kind
 * @returns {boolean}
 */
export const job_row_of_kind = (row, job_kind) => {
	if (row?.source !== 'media' || typeof row.job_id !== 'string') {
		return false;
	}
	const pattern = new RegExp(
		'^' +
			String(job_kind).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
			'_(?:u(?:-?\\d+|x)_[A-Za-z0-9]+|\\d+)_\\d+$',
	);
	return pattern.test(row.job_id);
}; //end job_row_of_kind

/**
 * JOB_ROW_FOLLOW_HANDLE
 * The get_process_status handle of one get_activity job row: the pfile is
 * `<job id>.json` (background.ts); the pid is only a label on that wire
 * (process_status.ts reads the pfile). Gated with job_row_of_kind.
 * @param {Object} row - one get_activity row (job_row_of_kind true)
 * @returns {{pid: string, pfile: string}}
 */
export const job_row_follow_handle = (row) => ({ pid: row.job_id, pfile: row.job_id + '.json' }); //end job_row_follow_handle

/**
 * EDIT
 * @param {Object} options - options.render_level {string} 'full' | 'content'
 * @returns {Promise<HTMLElement>}
 */
render_tool_numisdata_acquisition.prototype.edit = async function (options) {
	const render_level = options.render_level || 'full';

	const content_data = get_content_data(this);
	if (render_level === 'content') {
		return content_data;
	}

	const wrapper = ui.tool.build_wrapper_edit(this, {
		content_data: content_data,
	});

	return wrapper;
}; //end edit

/**
 * BUILD_LOT_ROW
 * One review-list row: an include checkbox (checked by default) plus a short
 * label. Returns the row with `.checkbox`/`.lot` attached so the Confirm
 * handler can read back the kept lots directly.
 * @param {Object} self - tool instance (labels)
 * @param {Object} lot - one ExtractedLot
 * @returns {HTMLElement}
 */
const build_lot_row = (self, lot) => {
	const row = ui.create_dom_element({
		element_type: 'div',
		class_name: 'lot_row',
	});

	const checkbox = ui.create_dom_element({
		element_type: 'input',
		type: 'checkbox',
		parent: row,
	});
	checkbox.checked = true;

	const snippet = (lot.description || lot.title || '').slice(0, 90);
	const label_text =
		(self.get_tool_label('lot_row') || 'Lot {lot}').replace('{lot}', lot.lotNumber || '?') +
		(lot.weight ? ' — ' + lot.weight : '') +
		(lot.diameter ? ' / ' + lot.diameter : '') +
		(snippet ? ' — ' + snippet : '');

	ui.create_dom_element({
		element_type: 'label',
		text_content: label_text,
		parent: row,
	});

	row.checkbox = checkbox;
	row.lot = lot;

	return row;
}; //end build_lot_row

/**
 * DETECT_URL_FROM_HTML
 * Best-effort: a saved page's own URL, read from <link rel="canonical">,
 * <meta property="og:url">, or <base href> (in that order) — all things a
 * browser's "Save As… Webpage, HTML only" preserves — so preview_html's
 * manual-upload path doesn't need the operator to retype it. Null if none
 * are present.
 * @param {string} html
 * @returns {string|null}
 */
const detect_url_from_html = (html) => {
	let doc;
	try {
		doc = new DOMParser().parseFromString(html, 'text/html');
	} catch (error) {
		return null;
	}

	const canonical = doc.querySelector('link[rel="canonical"]');
	const canonical_href = canonical ? canonical.getAttribute('href') : null;
	if (canonical_href) return canonical_href;

	const og_url = doc.querySelector('meta[property="og:url"]');
	const og_url_content = og_url ? og_url.getAttribute('content') : null;
	if (og_url_content) return og_url_content;

	const base = doc.querySelector('base[href]');
	const base_href = base ? base.getAttribute('href') : null;
	if (base_href) return base_href;

	return null;
}; //end detect_url_from_html

/**
 * ENTITY_SECTION_TIPO / ENTITY_NAME_TIPO
 * The authority the company picker resolves an auction house against: the
 * Entity section (rsc106) and its name component (rsc116). Exported so the
 * client gate scripts its search answer on exactly what this tool asks for.
 */
export const ENTITY_SECTION_TIPO = 'rsc106';
export const ENTITY_NAME_TIPO = 'rsc116';

/**
 * SEARCH_COMPANIES
 * Searches real rsc106 (Entity) records by name through the engine's normal
 * read/search API — the same picker mechanism the ontology's own autocomplete
 * widgets use (dd_core_api / action:'read' / source.action:'search') — rather
 * than trusting the auction house name scraped off the page as free text.
 * Runs with the CALLING user's session, so it only sees Entities they can
 * read (server/index.ts's own dedup check runs the equivalent SQO with the
 * same principal).
 * A FAILED search answers `{error}`, never an empty list: "no candidates"
 * preselects "Create new Entity", and a refused search must not read as one.
 * @param {string} name - the name to search for (contains-match)
 * @returns {Promise<{candidates:Array<{section_id:number, name:string}>}|{error:Object}>}
 */
const search_companies = async (name) => {
	const rqo = {
		dd_api: 'dd_core_api',
		action: 'read',
		source: {
			action: 'search',
			model: 'section',
			tipo: ENTITY_SECTION_TIPO,
			section_tipo: ENTITY_SECTION_TIPO,
			mode: 'list',
			lang: page_globals.dedalo_data_lang,
		},
		// Explicit ddo_map: rsc106 has no ontology-configured search view of its
		// own, and without this the response would carry matched section_ids
		// with no name to show for them.
		show: {
			ddo_map: [{ tipo: ENTITY_NAME_TIPO, parent: 'self', section_tipo: 'self' }],
		},
		sqo: {
			section_tipo: [ENTITY_SECTION_TIPO],
			limit: 10,
			filter: {
				$and: [
					{
						q: name,
						path: [{ section_tipo: ENTITY_SECTION_TIPO, component_tipo: ENTITY_NAME_TIPO }],
					},
				],
			},
		},
	};

	const api_response = await data_manager.request({ body: rqo });
	if (request_failed(api_response)) {
		return { error: api_response.error };
	}

	// The read envelope is a FLAT array: one 'sections' entry naming every
	// matched section_id (in order), then one entry per (row, shown component)
	// pair — correlated back to its row via row_section_id (confirmed against
	// a real captured list-mode search response, test/parity/fixtures/
	// oracle_harvest/sqo_differential.json).
	const data = response_data(api_response);
	const rows = Array.isArray(data && data.data) ? data.data : [];

	const sections_entry = rows.find((item) => item && item.typo === 'sections');
	const row_ids =
		sections_entry && Array.isArray(sections_entry.entries)
			? sections_entry.entries.map((entry) => entry.section_id)
			: [];

	const name_by_row_id = new Map();
	rows.forEach((item) => {
		if (!item || item.tipo !== ENTITY_NAME_TIPO || item.row_section_id === undefined) return;
		const first = Array.isArray(item.entries) ? item.entries[0] : null;
		if (first && typeof first.value === 'string' && first.value !== '') {
			name_by_row_id.set(item.row_section_id, first.value);
		}
	});

	return {
		candidates: row_ids
			.map((section_id) => ({ section_id: section_id, name: name_by_row_id.get(section_id) || '' }))
			.filter((entry) => Number.isInteger(entry.section_id) && entry.name !== ''),
	};
}; //end search_companies

/**
 * GET_CONTENT_DATA
 * Builds the tool body: URL input + Preview, the HTML-upload fallback, and
 * the result container.
 * @param {Object} self - the tool_numisdata_acquisition instance
 * @returns {HTMLElement}
 */
const get_content_data = (self) => {
	const fragment = new DocumentFragment();

	const url_row = ui.create_dom_element({
		element_type: 'div',
		class_name: 'url_row',
		parent: fragment,
	});
	const url_input = ui.create_dom_element({
		element_type: 'input',
		type: 'text',
		class_name: 'url_input',
		placeholder:
			self.get_tool_label('url_placeholder') ||
			'Paste an auction URL (jesusvico.com, biddr.com, aureo.com, or numisbids.com)',
		parent: url_row,
	});
	const preview_button = ui.create_dom_element({
		element_type: 'button',
		class_name: 'primary',
		inner_html: escape_html(self.get_tool_label('preview') || 'Preview'),
		parent: url_row,
	});

	// A COMMIT whose outcome is not KNOWN yet — in flight, status lost, its
	// dispatch unanswered — is TOOL state, not the state of one Confirm node.
	// A new Preview rebuilds result_container, which holds the review, its
	// disabled Confirm and the commit's own unknown-outcome panel: before this
	// flag, re-running Preview while a commit was outstanding destroyed that
	// panel and rendered a NEW, ENABLED Confirm, whose click started a second
	// commit beside the first. Set when a commit dispatches; cleared only by
	// that commit's on_settle (a known outcome, or the operator's explicit
	// re-enable). While set, Preview is disabled and its handler refuses.
	let commit_outstanding = false;
	const set_commit_outstanding = (value) => {
		commit_outstanding = value;
		preview_button.disabled = value || is_busy(preview_button);
	};
	// Preview's own job settled: it re-arms, unless a commit is outstanding.
	const release_preview = () => {
		set_busy(preview_button, false);
		preview_button.disabled = commit_outstanding;
	};
	// Preview and a commit EXCLUDE each other, both ways. Preview refuses while
	// a commit is outstanding (above); a Confirm refuses while this is true —
	// a commit outstanding (from any review) OR a Preview in flight, whose
	// answer rebuilds result_container: a commit started inside that window
	// had its panel detached and a new, ENABLED Confirm drawn beside it.
	const action_in_flight = () => commit_outstanding || is_busy(preview_button);

	// Manual-fetch fallback for a source that blocks this tool's own automated
	// fetch (server/index.ts previewHtml — e.g. numisbids.com). The operator
	// saves the page themselves and picks the file here; read client-side via
	// FileReader, never written to disk anywhere in this pipeline.
	const html_upload_row = ui.create_dom_element({
		element_type: 'div',
		class_name: 'html_upload_row',
		parent: fragment,
	});
	const html_file_label = ui.create_dom_element({
		element_type: 'label',
		class_name: 'html_file_label',
		text_content:
			self.get_tool_label('html_file_label') ||
			'Or upload a saved HTML page (for sources that block automated fetching) — URL above still required:',
		parent: html_upload_row,
	});
	const html_file_input = ui.create_dom_element({
		element_type: 'input',
		type: 'file',
		accept: '.html,.htm,text/html',
		class_name: 'html_file_input',
		parent: html_upload_row,
	});
	let selected_html = null;
	// The URL this tool wrote into the field from a saved page, and whether that
	// page was already previewed (RDA-909: the first page's URL stayed in the
	// field and the second page was imported under it).
	let filled_url = '';
	let html_previewed = false;
	// Writes the page's own URL; '' when it gives none. A URL the operator typed
	// is left alone — the server refuses a page that is not the one it names.
	const fill_url = (detected_url) => {
		const typed = url_input.value.trim();
		if (typed !== '' && typed !== filled_url) return;
		filled_url = detected_url || '';
		url_input.value = filled_url;
	};
	const drop_html = () => {
		selected_html = null;
		html_previewed = false;
		html_file_input.value = '';
	};
	// A URL typed after the page was previewed is the next page to read: the old
	// file must not answer for it.
	url_input.addEventListener('input', () => {
		if (html_previewed) drop_html();
	});
	html_file_input.addEventListener('change', () => {
		const file = html_file_input.files && html_file_input.files[0];
		// never the PREVIOUS page while this one loads
		selected_html = null;
		html_previewed = false;
		if (!file) return;
		const reader = new FileReader();
		reader.onload = () => {
			// a later choice replaced this one while it was read
			if (html_file_input.files[0] !== file) return;
			selected_html = typeof reader.result === 'string' ? reader.result : null;
			if (selected_html) fill_url(detect_url_from_html(selected_html));
		};
		reader.onerror = () => {
			selected_html = null;
			console.error('[tool_numisdata_acquisition] could not read the selected file.');
		};
		reader.readAsText(file);
	});

	const result_container = ui.create_dom_element({
		element_type: 'div',
		class_name: 'result_container',
		parent: fragment,
	});

	// One readable sentence from an error (an ApiError or a wire body {code,
	// message, label_key, ...}): the translated label via error_text, plus the
	// server's own message when it says more. Always text_content, never markup.
	const error_body_text = (body) => {
		if (!body || typeof body !== 'object') {
			return String(body ?? '');
		}
		const label = error_text(body);
		return typeof body.message === 'string' && body.message.length && body.message !== label
			? label + ': ' + body.message
			: label;
	};

	// The failure of one item of a finished batch: the same sentence, then the id that
	// finds its cause in the server log (a report issue carries one).
	const item_error_text = (issue) =>
		error_body_text(issue) + (issue?.request_id ? ` (request ${issue.request_id})` : '');

	// One failure line, label-first; the tool's generic sentence only when there
	// is nothing coded to say.
	const render_error = (api_error) =>
		ui.create_dom_element({
			element_type: 'div',
			class_name: 'error_message',
			text_content:
				error_body_text(api_error) ||
				self.get_tool_label('request_failed') ||
				'The request failed.',
		});

	// Drives ONE background job (preview_url or commit_lots) from its initial
	// {pid, pfile} dispatch to its terminal frame, rendering live progress via
	// render_stream in between. on_success(data) gets the unwrapped terminal
	// payload and appends into `container` itself; on_settle() fires exactly
	// once, when the job's outcome is KNOWN (a dispatch the server REFUSED, or a
	// terminal frame read) or on the operator's EXPLICIT re-enable — never by
	// itself while the job may still run or may have run: not on a lost
	// status (render_status_lost), not on a dispatch whose own outcome is
	// unknown (render_dispatch_unknown). `job_kind` is the server's job kind
	// (`<tool>_<action>`, src/core/tools/background.ts) — how the operator's own
	// jobs of THIS action are told apart in get_activity.
	// `unknown_on_uncoded_end` (a job that WRITES): a terminal frame with no
	// coded `error`, no result envelope and an `errors[]` line — an interrupted
	// job (its server process died), a stopped one that had started, a pfile
	// the server no longer finds — ended WITHOUT saying what it did; it may
	// have done part of its work. That is not a known outcome: the frame is
	// stated and re-arming is the operator's EXPLICIT decision, never
	// automatic. (A job stopped before it started ends with no line: nothing
	// ran, it settles.) A read-only job (Preview) leaves it off: running it
	// again changes nothing.
	const stream_background_job = (options) => {
		const dispatch_promise = options.dispatch_promise;
		const container = options.container;
		const stream_id = options.stream_id;
		const job_kind = options.job_kind;
		const unknown_on_uncoded_end = options.unknown_on_uncoded_end === true;
		const on_success = options.on_success;
		const on_settle = options.on_settle;

		// The job ENDED but said nothing about what it did (see
		// unknown_on_uncoded_end): its own lines, a way to check, and an
		// explicit re-enable.
		const render_ended_unknown = (lines) => {
			ui.create_dom_element({
				element_type: 'div',
				class_name: 'error_message job_ended_unknown',
				text_content:
					self.get_tool_label('job_ended_unknown') ||
					'The job ended without saying what it did; it may have done part of its work. Check the records before starting it again.',
				parent: container,
			});
			for (const line of lines) {
				ui.create_dom_element({
					element_type: 'div',
					class_name: 'error_message job_end_line',
					text_content: line,
					parent: container,
				});
			}
			const enable_button = ui.create_dom_element({
				element_type: 'button',
				class_name: 'button_enable_again',
				text_content:
					self.get_tool_label('job_enable_after_unknown_end') ||
					'I have checked: allow a new attempt',
				parent: container,
			});
			enable_button.type = 'button';
			enable_button.addEventListener('click', (e) => {
				e.stopPropagation();
				enable_button.remove();
				if (on_settle) on_settle();
			});
		};

		// Follows ONE job — by the handle its dispatch answered, or one the
		// operator picked from their own jobs — to its terminal frame.
		const track_job = (pid, pfile) => {
			// The status stream ended BEFORE the job's terminal frame (it was
			// cut, could not be opened, or went silent past the idle limit): the
			// server job may still be running. The action button stays disabled —
			// on_settle is NOT called — because a second click would start a
			// SECOND job beside the first (a duplicate commit). "Check again"
			// reopens the SAME job's status; the server always ends a job's stream
			// with a terminal frame, including for a vanished or interrupted job
			// (src/core/api/process_status.ts), so the operator always has a way
			// out that does not guess.
			const render_status_lost = (error, idle) => {
				ui.create_dom_element({
					element_type: 'div',
					class_name: 'error_message job_status_lost',
					text_content: (
						self.get_tool_label('job_status_lost') ||
						'Lost the job status; the job may still be running (process {pid}).'
					).replace('{pid}', pid),
					parent: container,
				});
				if (idle) {
					ui.create_dom_element({
						element_type: 'div',
						class_name: 'error_message job_status_idle',
						text_content: (
							self.get_tool_label('job_status_idle') ||
							'The server sent no status for {seconds} seconds.'
						).replace('{seconds}', String(Math.round(status_idle_limit_ms / 1000))),
						parent: container,
					});
				}
				if (error) {
					container.appendChild(render_error(error));
				}
				const check_button = ui.create_dom_element({
					element_type: 'button',
					class_name: 'button_check_job',
					text_content: self.get_tool_label('job_check_again') || 'Check again',
					parent: container,
				});
				check_button.type = 'button';
				check_button.addEventListener('click', (e) => {
					e.stopPropagation();
					follow_job();
				});
			};

			// Opens the job's status stream and reads it to its terminal frame
			// (render_stream resets the container on every opening).
			const follow_job = () => {
				const render_response = render_stream({
					container: container,
					id: stream_id,
					pid: pid,
					pfile: pfile,
				});

				let final_rendered = false;
				// the last frame read: it says whether the job ended or only its
				// following did (a cut stream, one refused for the session)
				let last_frame = null;
				// the terminal frame's errors[] lines when it ended without saying
				// what it did (unknown_on_uncoded_end); null for a known end
				let ended_unknown = null;

				// THE IDLE WATCHDOG. get_process_status sends a frame every
				// update_rate, changed or not, until the terminal one — so silence
				// past status_idle_limit_ms is a dead connection, not a quiet job: a
				// HALF-OPEN socket (a proxy or a NAT that dropped the peer without a
				// FIN) never ends the read, and without this the panel waited
				// forever with no "status lost" and no way out. On expiry the fetch
				// is aborted (still connecting) or the reader released (mid-body);
				// either way the one terminal path below reports the loss.
				const stream_abort = new AbortController();
				let stream_reader = null;
				let idle_timer = null;
				let idle_expired = false;
				const stop_watchdog = () => {
					clearTimeout(idle_timer);
					idle_timer = null;
				};
				const arm_watchdog = () => {
					clearTimeout(idle_timer);
					idle_timer = setTimeout(() => {
						idle_expired = true;
						stream_abort.abort();
						if (stream_reader) {
							release_stream_reader(stream_reader, 'job status stream idle');
						}
					}, status_idle_limit_ms);
				};

				const on_read = (sse_response) => {
					arm_watchdog();
					last_frame = sse_response;
					render_response.update_info_node(sse_response, (info_node) => {
						const is_running = sse_response?.is_running ?? true;

						// refused for the caller's session: no end of the job, so no
						// result and no settle. render_stream opens the relogin overlay;
						// on_done states the loss and offers "Check again".
						if (is_running === false && following_lost(sse_response)) {
							return;
						}

						if (is_running === false && final_rendered === false) {
							final_rendered = true;

							if (!info_node.msg_node) {
								info_node.msg_node = ui.create_dom_element({
									element_type: 'div',
									class_name: 'msg_node done',
									parent: info_node,
								});
							}

							// A FAILED job ends with its coded error ON THE FRAME
							// ({is_running:false, error:{code,…}} — ERRORS_SPEC §5.3,
							// media/jobs.ts frameOf); its `data` is then the last progress
							// payload, never an envelope. Read the frame first.
							const frame_error = normalize_stream_error(sse_response);
							if (frame_error) {
								info_node.msg_node.textContent = '';
								container.appendChild(render_error(frame_error));
								return;
							}

							// A success ends with the handler's ok() envelope as `data`.
							// Anything else (a stopped job: no error, no result) has
							// nothing to render — and is not "Done.".
							const envelope = sse_response.data;
							const result = envelope && envelope.ok === true ? response_data(envelope) : null;
							if (!result || typeof result !== 'object') {
								info_node.msg_node.textContent =
									self.get_tool_label('job_no_result') || 'The job ended without a result.';
								const lines = Array.isArray(sse_response.errors)
									? sse_response.errors.filter((line) => typeof line === 'string' && line !== '')
									: [];
								if (unknown_on_uncoded_end && lines.length > 0) {
									ended_unknown = lines;
								}
								return;
							}

							info_node.msg_node.textContent = self.get_tool_label('job_done') || 'Done.';
							on_success(result);
							return;
						}

						const frame_msg = sse_response?.data?.msg;
						if (!info_node.msg_node) {
							info_node.msg_node = ui.create_dom_element({
								element_type: 'div',
								class_name: 'msg_node',
								parent: info_node,
							});
						}
						info_node.msg_node.textContent =
							typeof frame_msg === 'string' && frame_msg
								? frame_msg +
									(sse_response.data.total
										? (self.get_tool_label('progress_counter') || ' ({counter} of {total})')
												.replace('{counter}', sse_response.data.counter)
												.replace('{total}', sse_response.data.total)
										: '')
								: self.get_tool_label('job_working') || 'Working…';
					});
				};

				// The stream ended. With the job's terminal frame read, the job is over:
				// settle. WITHOUT it (following_lost: a dropped connection, a proxy
				// cut, an idle stream the watchdog released, a session refused) the
				// job may still be running — say so, not nothing.
				const on_done = () => {
					stop_watchdog();
					const lost = following_lost(last_frame);
					render_response.done({ lost });
					if (!lost) {
						if (ended_unknown !== null) {
							render_ended_unknown(ended_unknown);
							return;
						}
						if (on_settle) on_settle();
						return;
					}
					render_status_lost(normalize_stream_error(last_frame), idle_expired);
				};

				arm_watchdog();
				data_manager
					.request_stream({
						signal: stream_abort.signal,
						body: {
							dd_api: 'dd_utils_api',
							action: 'get_process_status',
							update_rate: STATUS_UPDATE_RATE_MS,
							options: {
								pid: pid,
								pfile: pfile,
							},
						},
					})
					.then((stream) => {
						stream_reader = data_manager.read_stream(stream, on_read, on_done);
					})
					.catch((error) => {
						stop_watchdog();
						render_response.done({ lost: true });
						// the watchdog's own abort is the idle loss, not a second error
						render_status_lost(idle_expired ? null : error, idle_expired);
					});
			};

			follow_job();
		}; //end track_job

		// The DISPATCH failed in a way that leaves its outcome UNKNOWN
		// (outcome_unknown: a transport failure — the request may have landed,
		// and the server runs an aborted request to completion — or the server's
		// own idempotency "do not know"). The job may have STARTED, so the action
		// button stays disabled: re-arming it here let the operator's second
		// click mint a NEW idempotency key and start a second job beside the
		// first. The way out reads the server's facts — the operator's own jobs
		// of this kind (find_started_jobs) — instead of guessing.
		const render_dispatch_unknown = (error, note) => {
			while (container.firstChild) {
				container.removeChild(container.firstChild);
			}
			ui.create_dom_element({
				element_type: 'div',
				class_name: 'error_message job_dispatch_unknown',
				text_content:
					self.get_tool_label('job_dispatch_unknown') ||
					'The server did not confirm whether the job started; it may be running. Check your jobs before starting it again.',
				parent: container,
			});
			if (error) {
				container.appendChild(render_error(error));
			}
			if (note) {
				ui.create_dom_element({
					element_type: 'div',
					class_name: 'error_message job_check_failed',
					text_content: note,
					parent: container,
				});
			}
			const check_button = ui.create_dom_element({
				element_type: 'button',
				class_name: 'button_check_jobs',
				text_content: self.get_tool_label('job_check_mine') || 'Check my jobs',
				parent: container,
			});
			check_button.type = 'button';
			check_button.addEventListener('click', (e) => {
				e.stopPropagation();
				find_started_jobs(error);
			});
		};

		// Reads the operator's own jobs (dd_utils_api::get_activity — live ones,
		// and those that ended in the last minutes) and lists the ones of THIS
		// action. Each can be followed to its end (that, and only that, settles).
		// While one of them is listed — live, or ended recently — nothing else is
		// offered: following it is the answer. With none listed, an EXPLICIT
		// re-enable — the operator's decision on the server's facts, never
		// automatic. A read that fails is not "none": it changes nothing.
		const find_started_jobs = (dispatch_error) => {
			data_manager
				.request({
					body: {
						dd_api: 'dd_utils_api',
						action: 'get_activity',
						options: {},
					},
				})
				.then((response) => {
					const jobs =
						!request_failed(response) && Array.isArray(response?.jobs) ? response.jobs : null;
					if (jobs === null) {
						render_dispatch_unknown(
							dispatch_error,
							(
								self.get_tool_label('job_check_failed') || 'Could not read your jobs: {reason}'
							).replace('{reason}', error_body_text(response?.error)),
						);
						return;
					}
					render_job_candidates(jobs.filter(is_job_of_this_kind));
				});
		};

		// A row of the operator's jobs is one of THIS action's (job_row_of_kind).
		const is_job_of_this_kind = (row) => job_row_of_kind(row, job_kind);

		const render_job_candidates = (rows) => {
			while (container.firstChild) {
				container.removeChild(container.firstChild);
			}
			ui.create_dom_element({
				element_type: 'div',
				class_name: 'job_candidates_note',
				text_content:
					rows.length > 0
						? self.get_tool_label('job_candidates') || 'Your jobs of this kind (newest first):'
						: self.get_tool_label('job_candidates_none') ||
							'None of your jobs of this kind is running, and none ended in the last minutes.',
				parent: container,
			});
			for (const row of rows) {
				const candidate = ui.create_dom_element({
					element_type: 'div',
					class_name: 'job_candidate',
					text_content:
						String(row.status) +
						' — ' +
						(Number.isFinite(row.started_at)
							? new Date(row.started_at).toLocaleTimeString()
							: '?') +
						' ',
					parent: container,
				});
				const follow_button = ui.create_dom_element({
					element_type: 'button',
					class_name: 'button_follow_job',
					text_content: self.get_tool_label('job_follow') || 'Show this job',
					parent: candidate,
				});
				follow_button.type = 'button';
				follow_button.addEventListener('click', (e) => {
					e.stopPropagation();
					const handle = job_row_follow_handle(row);
					track_job(handle.pid, handle.pfile);
				});
			}
			if (rows.some((row) => row.status === 'running' || row.status === 'queued')) {
				return;
			}
			// A job of this kind ENDED recently: it may be the very attempt whose
			// dispatch went unanswered, and it may have done its work. Following
			// it (above) is the way on — its end settles, or asks — never a
			// blind "it did not start".
			if (rows.length > 0) {
				ui.create_dom_element({
					element_type: 'div',
					class_name: 'job_candidates_ended',
					text_content:
						self.get_tool_label('job_candidates_ended') ||
						'A job of this kind ended recently. Show it to see what it did before starting another.',
					parent: container,
				});
				return;
			}
			// Nothing of this kind is live or ended inside get_activity's recency
			// window. That is all the server can say — not that it "did not
			// start" — so the sentence claims no more, and the decision is the
			// operator's.
			const enable_button = ui.create_dom_element({
				element_type: 'button',
				class_name: 'button_enable_again',
				text_content:
					self.get_tool_label('job_enable_none_recent') ||
					'No job of this kind is running or ended in the last minutes: allow a new attempt anyway',
				parent: container,
			});
			enable_button.type = 'button';
			enable_button.addEventListener('click', (e) => {
				e.stopPropagation();
				while (container.firstChild) {
					container.removeChild(container.firstChild);
				}
				if (on_settle) on_settle();
			});
		};

		dispatch_promise.then((response) => {
			// (an auth.* refusal here already reached the relogin overlay: the
			// transport publishes every failed request's ApiError page-wide)
			const dispatch_error = request_failed(response) ? response.error : null;
			if (dispatch_error && outcome_unknown(dispatch_error)) {
				render_dispatch_unknown(dispatch_error, null);
				return;
			}
			if (dispatch_error || typeof response?.pid === 'undefined') {
				while (container.firstChild) {
					container.removeChild(container.firstChild);
				}
				container.appendChild(render_error(dispatch_error));
				if (on_settle) on_settle();
				return;
			}

			track_job(response.pid, response.pfile);
		});
	}; //end stream_background_job

	// Builds the auction status line, lot checklist, and Confirm button from
	// one successful preview response.
	const build_review = (auction, auction_status, lots, truncated_by, pages_left_out) => {
		const review_container = ui.create_dom_element({
			element_type: 'div',
			class_name: 'review_container',
		});

		if (truncated_by) {
			ui.create_dom_element({
				element_type: 'div',
				class_name: 'error_message',
				text_content: (
					self.get_tool_label('lots_truncated') ||
					'Only the first {count} lots are shown ({more} more were found and left out).'
				)
					.replace('{count}', lots.length)
					.replace('{more}', truncated_by),
				parent: review_container,
			});
		}

		if (pages_left_out) {
			ui.create_dom_element({
				element_type: 'div',
				class_name: 'error_message',
				text_content: (
					self.get_tool_label('pages_left_out') ||
					'This listing is not complete: at least {more} more pages were not read, and their lots are not shown.'
				).replace('{more}', pages_left_out),
				parent: review_container,
			});
		}

		const auction_line_text = auction
			? (self.get_tool_label('auction_prefix') || 'Auction: ') +
				(auction.auctionHouse || '?') +
				' #' +
				(auction.auctionNumber || (auction_status && auction_status.number) || '?') +
				(auction_status && auction_status.exists
					? (
							self.get_tool_label('auction_existing') || ' (existing record #{id}, will link to it)'
						).replace('{id}', auction_status.section_id)
					: self.get_tool_label('auction_new') || ' (new — will be created)')
			: self.get_tool_label('auction_none') || 'No auction info found for this URL.';
		ui.create_dom_element({
			element_type: 'div',
			class_name: 'auction_status',
			text_content: auction_line_text,
			parent: review_container,
		});

		// Company resolution: numisdata228 is a REAL relation to rsc106
		// (Entity), not free text — a scraped house name is a guess, an
		// Entity is an authority, so the operator confirms it here rather
		// than the tool silently writing the scraped string (review item 9).
		// `current_company_selection` feeds commit_lots; left null when there
		// is no house name at all (server/index.ts skips Company entirely
		// in that case, same as before).
		let current_company_selection = null;
		if (auction && auction.auctionHouse) {
			const company_container = ui.create_dom_element({
				element_type: 'div',
				class_name: 'company_resolution',
				parent: review_container,
			});
			ui.create_dom_element({
				element_type: 'div',
				class_name: 'company_resolution_label',
				text_content:
					self.get_tool_label('company_label') || 'Company (links the auction to an Entity):',
				parent: company_container,
			});
			const company_name_input = ui.create_dom_element({
				element_type: 'input',
				type: 'text',
				class_name: 'company_name_input',
				parent: company_container,
			});
			company_name_input.value = auction.auctionHouse;
			const company_search_button = ui.create_dom_element({
				element_type: 'button',
				inner_html: escape_html(self.get_tool_label('company_search') || 'Search'),
				parent: company_container,
			});
			const company_results = ui.create_dom_element({
				element_type: 'div',
				class_name: 'company_results',
				parent: company_container,
			});

			// One radio option row: label + change listener + optional
			// preselection. Shared by both the candidate loop and the
			// "create new" row below, which otherwise built the identical
			// row/radio/label structure twice.
			const add_company_option = (radio_name, label_text, preselected, on_select) => {
				const option_row = ui.create_dom_element({
					element_type: 'div',
					class_name: 'company_option',
					parent: company_results,
				});
				const radio = ui.create_dom_element({
					element_type: 'input',
					type: 'radio',
					name: radio_name,
					parent: option_row,
				});
				ui.create_dom_element({
					element_type: 'label',
					text_content: label_text,
					parent: option_row,
				});
				radio.addEventListener('change', () => {
					if (radio.checked) on_select();
				});
				if (preselected) {
					radio.checked = true;
					on_select();
				}
			};

			// Renders one radio per candidate Entity plus an always-present
			// "create new" option — never auto-picks a candidate unless its
			// name matches exactly (case-insensitive here; the server's
			// '==' is accent-insensitive but case-sensitive). The pick is
			// sent as a section_id, so the write links exactly the
			// preselected Entity either way.
			const render_company_options = (name, candidates) => {
				while (company_results.firstChild) {
					company_results.removeChild(company_results.firstChild);
				}
				const radio_name = 'company_choice_' + Date.now();
				const normalized = name.trim().toLowerCase();
				const exact_match = candidates.find((c) => c.name.trim().toLowerCase() === normalized);

				candidates.forEach((candidate) => {
					add_company_option(
						radio_name,
						(self.get_tool_label('company_candidate') || '{name} (Entity #{id})')
							.replace('{name}', candidate.name)
							.replace('{id}', candidate.section_id),
						exact_match !== undefined && candidate.section_id === exact_match.section_id,
						() => {
							current_company_selection = { section_id: candidate.section_id };
						},
					);
				});

				add_company_option(
					radio_name,
					(self.get_tool_label('company_create') || 'Create new Entity') + ' "' + name + '"',
					exact_match === undefined,
					() => {
						current_company_selection = { create: true, name: name };
					},
				);
			};

			// Each search is stamped: only the LATEST may paint the options and
			// set the selection — a superseded search's late answer (the
			// automatic first one, typically) would otherwise overwrite the
			// operator's newer choice. While a search is in flight the selection
			// is unresolved (null): Confirm refuses rather than commit a pick
			// that is about to be replaced.
			let company_search_generation = 0;
			const run_company_search = () => {
				const name = company_name_input.value.trim();
				if (!name) return;
				const generation = ++company_search_generation;
				current_company_selection = null;
				company_search_button.classList.add('loading');
				search_companies(name)
					.then((answer) => {
						if (generation !== company_search_generation) {
							return;
						}
						if (answer.error) {
							while (company_results.firstChild) {
								company_results.removeChild(company_results.firstChild);
							}
							company_results.appendChild(render_error(answer.error));
							return;
						}
						render_company_options(name, answer.candidates);
					})
					.catch((error) => {
						if (generation !== company_search_generation) {
							return;
						}
						while (company_results.firstChild) {
							company_results.removeChild(company_results.firstChild);
						}
						company_results.appendChild(render_error(error));
					})
					.finally(() => {
						if (generation === company_search_generation) {
							company_search_button.classList.remove('loading');
						}
					});
			};

			company_search_button.addEventListener('click', (e) => {
				e.stopPropagation();
				run_company_search();
			});

			// Auto-run once with the scraped name, so the operator sees a
			// resolved state immediately instead of an empty picker.
			run_company_search();
		}

		// Bulk selection: select all/none, a keyword filter, and a lot-NUMBER
		// range [from, to) — the scraped lot number, not row position.
		const selection_toolbar = ui.create_dom_element({
			element_type: 'div',
			class_name: 'selection_toolbar',
			parent: review_container,
		});

		const bulk_group = ui.create_dom_element({
			element_type: 'div',
			class_name: 'toolbar_group bulk_group',
			parent: selection_toolbar,
		});
		const select_all_button = ui.create_dom_element({
			element_type: 'button',
			inner_html: escape_html(self.get_tool_label('select_all') || 'Select all'),
			parent: bulk_group,
		});
		const deselect_all_button = ui.create_dom_element({
			element_type: 'button',
			inner_html: escape_html(self.get_tool_label('deselect_all') || 'Deselect all'),
			parent: bulk_group,
		});

		const keyword_group = ui.create_dom_element({
			element_type: 'div',
			class_name: 'toolbar_group keyword_group',
			parent: selection_toolbar,
		});
		const keyword_input = ui.create_dom_element({
			element_type: 'input',
			type: 'text',
			placeholder: self.get_tool_label('keyword_placeholder') || 'Keyword…',
			parent: keyword_group,
		});
		const include_keyword_button = ui.create_dom_element({
			element_type: 'button',
			inner_html: escape_html(self.get_tool_label('include_matching') || 'Include matching'),
			parent: keyword_group,
		});
		const exclude_keyword_button = ui.create_dom_element({
			element_type: 'button',
			inner_html: escape_html(self.get_tool_label('exclude_matching') || 'Exclude matching'),
			parent: keyword_group,
		});

		const range_group = ui.create_dom_element({
			element_type: 'div',
			class_name: 'toolbar_group range_group',
			parent: selection_toolbar,
		});
		const range_from_input = ui.create_dom_element({
			element_type: 'input',
			type: 'number',
			placeholder: self.get_tool_label('lot_from') || 'Lot # from',
			parent: range_group,
		});
		const range_to_input = ui.create_dom_element({
			element_type: 'input',
			type: 'number',
			placeholder: self.get_tool_label('lot_to') || 'to (excluded)',
			parent: range_group,
		});
		const include_range_button = ui.create_dom_element({
			element_type: 'button',
			inner_html: escape_html(self.get_tool_label('include_range') || 'Include range'),
			parent: range_group,
		});
		const exclude_range_button = ui.create_dom_element({
			element_type: 'button',
			inner_html: escape_html(self.get_tool_label('exclude_range') || 'Exclude range'),
			parent: range_group,
		});

		const selection_count_node = ui.create_dom_element({
			element_type: 'div',
			class_name: 'selection_count',
			parent: selection_toolbar,
		});

		const lot_list = ui.create_dom_element({
			element_type: 'div',
			class_name: 'lot_list',
			parent: review_container,
		});
		if (lots.length === 0) {
			ui.create_dom_element({
				element_type: 'div',
				text_content: self.get_tool_label('no_lots_found') || 'No lots found at this URL.',
				parent: lot_list,
			});
		}
		const rows = lots.map((lot) => {
			const row = build_lot_row(self, lot);
			lot_list.appendChild(row);
			return row;
		});

		const update_selection_count = () => {
			const kept_count = rows.filter((row) => row.checkbox.checked).length;
			selection_count_node.textContent = (
				self.get_tool_label('selection_count') || '{kept} of {total} selected'
			)
				.replace('{kept}', kept_count)
				.replace('{total}', rows.length);
		};
		rows.forEach((row) => {
			row.checkbox.addEventListener('change', update_selection_count);
		});
		update_selection_count();

		select_all_button.addEventListener('click', (e) => {
			e.stopPropagation();
			rows.forEach((row) => {
				row.checkbox.checked = true;
			});
			update_selection_count();
		});
		deselect_all_button.addEventListener('click', (e) => {
			e.stopPropagation();
			rows.forEach((row) => {
				row.checkbox.checked = false;
			});
			update_selection_count();
		});

		const keyword_matches = (row, keyword) => {
			const haystack = ((row.lot.description || '') + ' ' + (row.lot.title || '')).toLowerCase();
			return haystack.includes(keyword);
		};
		include_keyword_button.addEventListener('click', (e) => {
			e.stopPropagation();
			const keyword = keyword_input.value.trim().toLowerCase();
			if (!keyword) return;
			rows.forEach((row) => {
				if (keyword_matches(row, keyword)) row.checkbox.checked = true;
			});
			update_selection_count();
		});
		exclude_keyword_button.addEventListener('click', (e) => {
			e.stopPropagation();
			const keyword = keyword_input.value.trim().toLowerCase();
			if (!keyword) return;
			rows.forEach((row) => {
				if (keyword_matches(row, keyword)) row.checkbox.checked = false;
			});
			update_selection_count();
		});

		const lot_number_of = (row) => {
			const n = Number(row.lot.lotNumber);
			return Number.isFinite(n) ? n : null;
		};
		const in_range = (row, from, to) => {
			const n = lot_number_of(row);
			return n !== null && n >= from && n < to;
		};
		include_range_button.addEventListener('click', (e) => {
			e.stopPropagation();
			const from = Number(range_from_input.value);
			const to = Number(range_to_input.value);
			if (!Number.isFinite(from) || !Number.isFinite(to)) return;
			rows.forEach((row) => {
				if (in_range(row, from, to)) row.checkbox.checked = true;
			});
			update_selection_count();
		});
		exclude_range_button.addEventListener('click', (e) => {
			e.stopPropagation();
			const from = Number(range_from_input.value);
			const to = Number(range_to_input.value);
			if (!Number.isFinite(from) || !Number.isFinite(to)) return;
			rows.forEach((row) => {
				if (in_range(row, from, to)) row.checkbox.checked = false;
			});
			update_selection_count();
		});

		const confirm_button = ui.create_dom_element({
			element_type: 'button',
			class_name: 'primary',
			inner_html: escape_html(self.get_tool_label('confirm_import') || 'Confirm import'),
			parent: review_container,
		});

		const commit_result_container = ui.create_dom_element({
			element_type: 'div',
			class_name: 'commit_result_container',
			parent: review_container,
		});

		// One summary line per lot result. Type only ever links to an EXISTING
		// numisdata3 record (server/index.ts findExistingType never creates
		// one) — a citation found but unmatched is still surfaced so the
		// operator can add it manually if it's worth it.
		const build_commit_summary = (data) => {
			const summary = ui.create_dom_element({
				element_type: 'div',
				class_name: 'success_message',
			});
			const results = Array.isArray(data.results) ? data.results : [];
			if (data.stopped) {
				ui.create_dom_element({
					element_type: 'div',
					class_name: 'error_message',
					text_content: (
						self.get_tool_label('commit_stopped') ||
						'Stopped after {done} of {total} lots — the rest were not imported.'
					)
						.replace('{done}', results.length)
						.replace('{total}', data.lots_total || results.length),
					parent: summary,
				});
			}
			results.forEach((result) => {
				// section_id is null only when the whole lot failed before anything
				// was created (its own transaction rolled back) - review item C1.
				// Each *_error is the error system's wire body ({code, message, ...} — see
				// server/index.ts's lotIssue, review item E2), never a
				// bare string, so every read below goes through item_error_text.
				if (result.section_id === null) {
					ui.create_dom_element({
						element_type: 'div',
						class_name: 'error_message',
						text_content: (
							self.get_tool_label('lot_not_imported') || 'Lot {lot} NOT imported: {reason}'
						)
							.replace('{lot}', result.lot_identifier || '?')
							.replace('{reason}', item_error_text(result.error)),
						parent: summary,
					});
					return;
				}
				const images_bit =
					(result.images_created
						? (self.get_tool_label('lot_images_created') || ' — images: {images}').replace(
								'{images}',
								result.images_created.join(', '),
							)
						: result.images_error
							? (
									self.get_tool_label('lot_images_not_imported') ||
									' — images NOT imported: {reason}'
								).replace('{reason}', item_error_text(result.images_error))
							: '') +
					// A failed pair is rolled back whole; only a record whose own cleanup
					// ALSO failed is listed here (server-logged) for manual removal.
					(Array.isArray(result.images_orphaned) && result.images_orphaned.length > 0
						? (
								self.get_tool_label('lot_images_orphaned') ||
								' — image record(s) #{ids} may remain without media; delete them by hand'
							).replace('{ids}', result.images_orphaned.join(', #'))
						: '');
				if (result.skipped) {
					ui.create_dom_element({
						element_type: 'div',
						// an earlier import left it without images: this one asked for them again
						text_content:
							(
								self.get_tool_label('lot_skipped') || 'Lot #{id} — already imported, skipped'
							).replace('{id}', result.section_id) + images_bit,
						parent: summary,
					});
					return;
				}
				const auction_bit = result.auction_section_id
					? (self.get_tool_label('lot_auction_linked') || ' — auction #{id} ({status})')
							.replace('{id}', result.auction_section_id)
							.replace(
								'{status}',
								result.auction_created
									? self.get_tool_label('created') || 'created'
									: self.get_tool_label('reused') || 'reused',
							)
					: result.auction_error
						? (
								self.get_tool_label('lot_auction_not_linked') || ' — auction NOT linked: {reason}'
							).replace('{reason}', item_error_text(result.auction_error))
						: '';
				const type_bit = result.type_section_id
					? (self.get_tool_label('lot_type_linked') || ' — type #{id} ({citation})')
							.replace('{id}', result.type_section_id)
							.replace('{citation}', result.type_citation)
					: result.type_citation
						? (
								self.get_tool_label('lot_type_not_found') ||
								' — type "{citation}" not found in catalog'
							).replace('{citation}', result.type_citation)
						: result.type_error
							? (
									self.get_tool_label('lot_type_not_linked') || ' — type NOT linked: {reason}'
								).replace('{reason}', item_error_text(result.type_error))
							: '';
				// a printed weight or diameter that can be read two ways ("1,234 g")
				const unread = result.fields_unread || [];
				const unread_bit =
					unread.length > 0
						? (
								self.get_tool_label('lot_fields_unread') ||
								' — not imported, cannot be read for certain: {fields}'
							).replace('{fields}', unread.join(', '))
						: '';
				const line =
					(self.get_tool_label('lot_imported') || 'Lot #{id} (fields: {fields})')
						.replace('{id}', result.section_id)
						.replace('{fields}', result.fields_written.join(', ')) +
					unread_bit +
					auction_bit +
					type_bit +
					images_bit;
				ui.create_dom_element({
					element_type: 'div',
					text_content: line,
					parent: summary,
				});
			});
			return summary;
		};

		confirm_button.addEventListener('click', (e) => {
			e.stopPropagation();
			// its job is in flight (or its outcome is unknown): never a second one.
			// And never while ANOTHER action is: a commit outstanding from an
			// earlier review, or a Preview in flight — its answer replaces this
			// review, the commit's panel with it, and draws a NEW, enabled Confirm
			// (see action_in_flight).
			if (is_busy(confirm_button) || action_in_flight()) {
				return;
			}

			// The auction names a house but no Entity is resolved (a search in
			// flight, or one that failed): committing now would silently drop the
			// Company link. Refuse, and say why.
			if (auction && auction.auctionHouse && current_company_selection === null) {
				while (commit_result_container.firstChild) {
					commit_result_container.removeChild(commit_result_container.firstChild);
				}
				ui.create_dom_element({
					element_type: 'div',
					class_name: 'error_message company_unresolved',
					text_content:
						self.get_tool_label('company_unresolved') ||
						'Choose the Entity for this auction first (the search has not answered, or it failed — search again).',
					parent: commit_result_container,
				});
				return;
			}

			const kept = rows.filter((row) => row.checkbox.checked).map((row) => row.lot);
			if (kept.length === 0) {
				while (commit_result_container.firstChild) {
					commit_result_container.removeChild(commit_result_container.firstChild);
				}
				commit_result_container.appendChild(
					document.createTextNode(
						self.get_tool_label('nothing_kept') || 'Every lot is excluded — nothing to import.',
					),
				);
				return;
			}

			set_busy(confirm_button, true);
			set_commit_outstanding(true);

			stream_background_job({
				dispatch_promise: self.commit_lots(kept, auction, current_company_selection),
				container: commit_result_container,
				stream_id: 'tool_numisdata_acquisition_commit',
				job_kind: self.model + '_commit_lots',
				// a commit WRITES: an end that does not say what it did is not a
				// known outcome (see stream_background_job)
				unknown_on_uncoded_end: true,
				on_success: (data) => {
					commit_result_container.appendChild(build_commit_summary(data));
				},
				on_settle: () => {
					set_busy(confirm_button, false);
					set_commit_outstanding(false);
				},
			});
		});

		return review_container;
	}; //end build_review

	preview_button.addEventListener('click', (e) => {
		e.stopPropagation();
		// its own job is in flight, or a commit's outcome is not known yet (a
		// new review would replace that commit's disabled Confirm)
		if (is_busy(preview_button) || commit_outstanding) {
			return;
		}

		const url = url_input.value.trim();
		if (!url) {
			while (result_container.firstChild) {
				result_container.removeChild(result_container.firstChild);
			}
			result_container.appendChild(
				document.createTextNode(
					selected_html
						? self.get_tool_label('url_not_detected') ||
								"Could not detect this page's URL from the saved file — paste it above manually."
						: self.get_tool_label('url_missing') || 'Paste a URL first.',
				),
			);
			return;
		}

		set_busy(preview_button, true);
		// The review on screen is SUPERSEDED from this click: it leaves now, not
		// when the answer arrives — no stale Confirm stays offered meanwhile
		// (its handler refuses anyway: action_in_flight).
		while (result_container.firstChild) {
			result_container.removeChild(result_container.firstChild);
		}

		// preview_html is a plain (non-backgrounded) request, so a selected
		// file skips stream_background_job and handles its response directly.
		if (selected_html) {
			self
				.preview_html(url, selected_html)
				.then((response) => {
					release_preview();
					while (result_container.firstChild) {
						result_container.removeChild(result_container.firstChild);
					}
					if (request_failed(response)) {
						result_container.appendChild(render_error(response.error));
						return;
					}
					html_previewed = true;
					const data = response_data(response);
					const lots = Array.isArray(data.lots) ? data.lots : [];
					result_container.appendChild(
						build_review(
							data.auction || null,
							data.auction_status || null,
							lots,
							data.lots_truncated_by || 0,
							data.pages_left_out || 0,
						),
					);
				})
				.catch((error) => {
					release_preview();
					console.error('[tool_numisdata_acquisition] preview_html failed:', error);
				});
			return;
		}

		stream_background_job({
			dispatch_promise: self.preview_url(url),
			container: result_container,
			stream_id: 'tool_numisdata_acquisition_preview',
			job_kind: self.model + '_preview_url',
			on_success: (data) => {
				const lots = Array.isArray(data.lots) ? data.lots : [];
				result_container.appendChild(
					build_review(
						data.auction || null,
						data.auction_status || null,
						lots,
						data.lots_truncated_by || 0,
						data.pages_left_out || 0,
					),
				);
			},
			on_settle: () => {
				release_preview();
			},
		});
	});

	const content_data = ui.tool.build_content_data(self);
	content_data.appendChild(fragment);

	return content_data;
}; //end get_content_data

// @license-end

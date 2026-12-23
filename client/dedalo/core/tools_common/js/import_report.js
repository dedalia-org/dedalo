// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/

/**
 * IMPORT_REPORT
 * What a file-import tool shows when its run ends: the ONE renderer of an
 * `import_files` answer (tool_import_marc21, tool_import_zotero).
 *
 * A run that refused files, records or fields still answers `ok`: the refusals are
 * PAYLOAD. A client that reads only the envelope tells the operator 'imported
 * successfully' for a run that wrote nothing (RDA-033), so no import tool reads the
 * envelope alone — it calls `show_import_answer`.
 */

import { request_failed } from '../../common/js/api_error.js';
import {
	api_error_from_notice,
	handle_api_error,
	outcome_unknown,
	reload_page,
} from '../../common/js/error_dispatch.js';
import { error_lines, error_text, report_issue_text } from '../../common/js/render_api_error.js';
// imports
import { ui } from '../../common/js/ui.js';

/**
 * HAS_IMPORT_ISSUES
 * Whether something of the source was not imported, or not as it was written.
 * `notices` alone (a conversion, an unmapped variable) are not issues.
 * @param {Object|null|undefined} data - The answer's payload (the report)
 * @param {Array|undefined} [notices] - The answer's envelope notices
 * @returns {boolean}
 */
export const has_import_issues = (data, notices) => {
	const lists = ['errors', 'failed', 'refused', 'attachments', 'warnings'].map(
		(key) => data?.[key],
	);

	return [...lists, notices].some((list) => Array.isArray(list) && list.length > 0);
}; //end has_import_issues

/**
 * IMPORT_HEADLINE
 * The one line above the report.
 * @param {Object} self - The tool instance (its labels)
 * @param {Object} response - The answer
 * @returns {string}
 */
const import_headline = (self, response) => {
	if (request_failed(response)) {
		return self.get_tool_label('upload_error') || 'Error: Files not imported!';
	}
	if (has_import_issues(response.data, response.notices)) {
		return (
			get_label.import_done_with_issues ||
			'The import finished, but not everything was imported as it was written. Read the report.'
		);
	}
	return self.get_tool_label('upload_done') || 'Files imported successfully';
}; //end import_headline

/**
 * SHOW_IMPORT_ANSWER
 * Shows the outcome of an import over the tool: headline, then the failure, or the
 * run's warnings and its report. The page is reloaded (the tool has no refresh path
 * after a batch) only from the message's own button, so the report can be read,
 * scrolled and copied.
 *
 * An answer that was LOST leaves the form usable (the next click asks again, see
 * request_once) and offers no reload: it would forget the question.
 *
 * @param {Object} self - The tool instance (`node`, `node.content_data`, `get_tool_label`)
 * @param {Object} response - The answer (envelope v2)
 * @returns {HTMLElement} The message node
 */
export const show_import_answer = (self, response) => {
	// the answer that had been lost replaces the failure shown for it
	self.node.querySelector(':scope > .msg_container')?.remove();

	const failed = request_failed(response);
	const settled = !failed || !outcome_unknown(response.error);

	// the wrapper is freed so the message can be read; the form stays blocked once settled
	self.node.classList.remove('loading');
	self.node.content_data.classList.toggle('loading', settled);

	// TEXT only: the node may end up next to server text (DS-1)
	const msg_container = ui.create_dom_element({
		element_type: 'div',
		class_name: 'msg_container import_outcome',
		parent: self.node,
	});
	ui.create_dom_element({
		element_type: 'div',
		class_name: 'import_headline',
		text_content: import_headline(self, response),
		parent: msg_container,
	});

	if (failed) {
		// the ONE error surface: shows the real cause under the generic label
		handle_api_error(response.error, { wrapper: msg_container });
	} else {
		// what the user must act on (envelope notices, labelled), then the run's report
		render_import_warnings(response.notices, msg_container);
		render_import_report(response.data, msg_container);
	}

	if (settled) {
		const button_reload = ui.create_dom_element({
			element_type: 'button',
			class_name: 'button_reload success',
			text_content: get_label.continue || 'Continue',
			parent: msg_container,
		});
		button_reload.addEventListener('click', () => reload_page());
	}

	return msg_container;
}; //end show_import_answer

/**
 * REPORT_ENTRY_TEXT
 * One entry of the report as plain text: a string as is, a REPORT ISSUE
 * (src/core/errors/report_issue.ts — a per-file error or an attachment the run
 * could not stage, P2-23) through report_issue_text — the label first, the
 * request id last — plus the issue's own public sentence when it says more than
 * the label. Never HTML.
 * @param {string|Object} entry
 * @returns {string}
 */
export const report_entry_text = (entry) => {
	const text = report_issue_text(entry);
	if (!entry || typeof entry !== 'object') {
		return text;
	}
	const more = error_lines(entry)[1];

	return more ? `${text} — ${more}` : text;
}; //end report_entry_text

/**
 * FAILED_LINE
 * One failed item of the run: where (record + component), its fixed `msg`, and —
 * a record whose transaction rolled back — its REPORT ISSUE (`error`, P2-23).
 * @param {Object} item
 * @returns {string}
 */
const failed_line = (item) => {
	const where =
		item && item.section_id ? item.section_id + ' ' + (item.component_tipo || '') + ': ' : '';
	const error =
		item && item.error && typeof item.error === 'object'
			? ' — ' + report_entry_text(item.error)
			: '';

	return where + ((item && item.msg) || '') + error;
}; //end failed_line

/**
 * RENDER_IMPORT_REPORT
 * Renders the import_files report under the outcome label, every line as TEXT
 * (DS-1: the lines quote values from the imported file). A run that refused a
 * field or an attachment answers ok, so without this the operator read a
 * partially failed run as a success.
 *
 * Report keys (WC-2026-11-12-zotero-csl-json-import, and MARC21's `{summary, errors,
 * created, updated, failed, warnings}`): summary, failed[{msg}], warnings[{msg}]
 * (written, but not exactly as the source said),
 * errors[], notices[], attachments[], and what the call-number addresses came
 * to, each in its own list: created_at_id[], updated_at_id[], taken_over_at_id[]
 * (record ids — taken over: the record had no Zotero key and holds the
 * reference's now; its heading is the label `zotero_taken_over_at_id`) and
 * refused[{item, code, message}]. (`data.notices` are the report's own text
 * lines; the ENVELOPE's `notices` are the run's coded warnings —
 * render_import_warnings.)
 *
 * @param {Object|null} data - The response data (the report)
 * @param {HTMLElement} parent - The node the report is appended to
 * @returns {HTMLElement|null} The report node, or null when there is no report
 */
export const render_import_report = (data, parent) => {
	if (!data || typeof data !== 'object' || typeof data.summary !== 'string') {
		return null;
	}

	const report_node = ui.create_dom_element({
		element_type: 'div',
		class_name: 'import_report',
		parent: parent,
	});
	ui.create_dom_element({
		element_type: 'div',
		class_name: 'import_summary',
		text_content: data.summary,
		parent: report_node,
	});

	const failed_lines = (Array.isArray(data.failed) ? data.failed : []).map(failed_line);
	const refused_lines = (Array.isArray(data.refused) ? data.refused : []).map((item) => {
		return ((item && item.item) || '') + ': ' + ((item && item.message) || '');
	});
	const groups = [
		[
			'import_created_at_id',
			id_list_lines('Created at their call-number id: ', data.created_at_id),
		],
		[
			'import_updated_at_id',
			id_list_lines('Updated at their call-number id: ', data.updated_at_id),
		],
		// its OWN heading (owner ruling 2026-11-18): a record that existed with no
		// Zotero key and holds the reference's now was TAKEN OVER, not just updated
		[
			'import_taken_over_at_id',
			id_list_lines(
				get_label.zotero_taken_over_at_id ||
					'Taken over at their call-number id — the record had no Zotero key: ',
				data.taken_over_at_id,
			),
		],
		['import_refused', refused_lines],
		['import_failed', failed_lines],
		['import_altered', (Array.isArray(data.warnings) ? data.warnings : []).map(failed_line)],
		['import_errors', (Array.isArray(data.errors) ? data.errors : []).map(report_entry_text)],
		[
			'import_attachments',
			(Array.isArray(data.attachments) ? data.attachments : []).map(report_entry_text),
		],
		['import_notices', Array.isArray(data.notices) ? data.notices : []],
	];
	for (const [class_name, lines] of groups) {
		if (lines.length === 0) {
			continue;
		}
		const list = ui.create_dom_element({
			element_type: 'ul',
			class_name: class_name,
			parent: report_node,
		});
		for (const line of lines) {
			ui.create_dom_element({
				element_type: 'li',
				text_content: String(line),
				parent: list,
			});
		}
	}

	return report_node;
}; //end render_import_report

/**
 * RENDER_IMPORT_WARNINGS
 * Renders the run's WARNINGS — the success envelope's `notices[]` — as a list
 * above the report: a call-number above the section_id limit
 * (`tool.zotero_call_number_above_limit`), a record the importer may not change
 * (`tool.zotero_record_not_writable`), a reference without a Zotero key whose
 * call-number names a record that already holds one
 * (`tool.zotero_item_without_key` — why it was refused and what to do). Each line is the notice's LABEL in the
 * user's language with its details filled in (`error_text`: label → message →
 * code), as TEXT (DS-1: the details quote values from the imported file).
 *
 * @param {Array<Object>|undefined} notices - The envelope's notices
 *   [{code, label_key, retryable, details?}]
 * @param {HTMLElement} parent - The node the list is appended to
 * @returns {HTMLElement|null} The list node, or null when there is no warning
 */
export const render_import_warnings = (notices, parent) => {
	const lines = (Array.isArray(notices) ? notices : [])
		.map((notice) => api_error_from_notice(notice))
		.filter((api_error) => api_error !== null)
		.map((api_error) => error_text(api_error));

	if (lines.length === 0) {
		return null;
	}

	const list = ui.create_dom_element({
		element_type: 'ul',
		class_name: 'import_warnings',
		parent: parent,
	});
	for (const line of lines) {
		ui.create_dom_element({
			element_type: 'li',
			text_content: String(line),
			parent: list,
		});
	}

	return list;
}; //end render_import_warnings

/**
 * ID_LIST_LINES
 * One report line for a list of record ids ('<label>12, 15'), none when the
 * list is empty or missing.
 *
 * @param {string} label - The line's lead text
 * @param {Array<number>|undefined} ids - The record ids
 * @returns {Array<string>} Zero or one line
 */
const id_list_lines = (label, ids) =>
	Array.isArray(ids) && ids.length > 0 ? [label + ids.join(', ')] : []; //end id_list_lines

// @license-end

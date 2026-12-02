// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label, SHOW_DEVELOPER */
/*eslint no-undef: "error"*/



// imports
	import {data_manager} from './data_manager.js'
	import {response_data} from './api_error.js'
	import {format_elapsed} from './job_follow.js'
	import {ui} from './ui.js'
	import {dd_console} from './utils/index.js'



/**
* JOB_PROGRESS
* What is running for a RECORD, and the one readout a running media build is
* shown with — shared by every surface that must not offer an action while a
* build holds the component (tool_media_versions' tier cells, component_av's
* empty player). Styles: core/page/css/layout/job_progress.less.
*/



/**
* GET_RECORD_JOBS
* "What is running for THIS record?" — dd_utils_api::get_record_jobs
* (src/core/api/handlers/dd_utils_api.ts).
*
* Authorized by RECORD permission, not by job ownership, and the payload is
* reduced to operational shape (tier, status, progress, who started it) — the
* job's own `data` stays owner-only behind get_job_events. So a second operator
* sees THAT the component is busy without seeing the first one's payload.
*
* @param {string} section_tipo
* @param {number|string} section_id
* @returns {Promise<Array<Object>>} activity rows for this record; [] on any
*   failure — a discovery that cannot answer must degrade to "nothing known",
*   never break the surface that renders the files themselves.
*/
export const get_record_jobs = async function(section_tipo, section_id) {

	const rqo = {
		dd_api	: 'dd_utils_api',
		action	: 'get_record_jobs',
		options	: {
			section_tipo	: section_tipo,
			section_id		: section_id
		}
	}

	return new Promise(function(resolve){
		data_manager.request({
			body : rqo
		})
		.then(function(response){
			if(SHOW_DEVELOPER===true) {
				dd_console("-> get_record_jobs API response:",'DEBUG',response);
			}
			// envelope v2: `data===true` with the owned top-level `jobs` extension key
			resolve((response && response_data(response)===true && Array.isArray(response.jobs))
				? response.jobs
				: [])
		})
		.catch(function(){
			resolve([])
		})
	})
}//end get_record_jobs



/**
* RENDER_JOB_PROGRESS
* The busy readout for one tier: a label, a bar, and the elapsed time.
*
* Determinate ONLY when the server reported a percentage. A tier whose source
* declares no duration yields progress null, and an indeterminate bar is the
* honest rendering — a made-up number is the frozen-70% lie in a new costume.
*
* @param {Object} job - activity row {label, progress, started_at, owner_name}
* @param {HTMLElement} parent
* @returns {Object} {node, update(frame_progress)}
*/
export const render_job_progress = function(job, parent) {

	const wrapper = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'job_progress',
		parent			: parent
	})

	const label = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'job_progress_label blink',
		text_content	: get_label.processing || 'Processing',
		parent			: wrapper
	})

	const bar_track = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'job_progress_track',
		parent			: wrapper
	})
	const bar_fill = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'job_progress_fill',
		parent			: bar_track
	})

	const elapsed_node = ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'job_progress_elapsed',
		parent			: wrapper
	})

	// WHOSE work this is, but only when it is not the reader's own. An operator
	// looking at a tier someone else is building needs to know that before they
	// go hunting for why their gear is disabled.
	if (job.owner_name) {
		const owner_node = ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'job_progress_owner',
			parent			: wrapper
		})
		// textContent: owner_name is ANOTHER USER'S self-editable display name
		// (dd132). Through innerHTML it is stored cross-user XSS.
		owner_node.textContent = String(job.owner_name)
	}

	const apply = function(progress) {
		if (typeof progress==='number' && isFinite(progress)) {
			bar_track.classList.remove('indeterminate')
			bar_fill.style.width = `${Math.max(0, Math.min(100, progress))}%`
			label.textContent = `${(get_label.processing || 'Processing')} ${Math.round(progress)}%`
		}else{
			// No percentage is knowable — say "working", not a number.
			bar_track.classList.add('indeterminate')
			bar_fill.style.width = '100%'
			label.textContent = get_label.processing || 'Processing'
		}
		elapsed_node.textContent = format_elapsed(job.started_at)
	}
	apply(job.progress)

	// The elapsed readout ticks on its own: SSE frames arrive on state CHANGES,
	// and a long encode legitimately reports nothing for a while. A frozen clock
	// during that silence reads as a dead job.
	const ticker = setInterval(() => {
		elapsed_node.textContent = format_elapsed(job.started_at)
	}, 1000)

	return {
		node	: wrapper,
		update	: apply,
		stop	: () => clearInterval(ticker)
	}
}//end render_job_progress



// @license-end

// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/



// import
	import { ApiError, CLIENT_ERROR, client_failure, request_failed, response_data } from '../../../core/common/js/api_error.js'
	import { data_manager } from '../../../core/common/js/data_manager.js'
	import { outcome_unknown } from '../../../core/common/js/error_dispatch.js'
	import { error_text } from '../../../core/common/js/render_api_error.js'
	import { is_replayable } from '../../../core/common/js/unknown_outcome.js'



/**
 * PLAN_OUTCOME
 * Applying a confirmed change plan: sending it, finding out what became of it, and saying
 * it, to the user (the report the chat draws and the conversation keeps) and to the model.
 *
 * @module plan_outcome
 */



/**
 * A plan runs up to 64 operations one after another inside one request, so it is not given
 * up after the few seconds of an ordinary call. Two attempts: the second one carries the
 * same key, so the server answers it from the first (never a second run).
 */
const APPLY_TIMEOUT_MS	= 120000
const APPLY_ATTEMPTS	= 2
/** When the outcome is unknown: how long to wait before each new question about it. */
const RECOVER_DELAYS_MS	= Object.freeze([2000, 5000, 15000, 30000, 60000])
/** How much of an operation's own summary the model is reminded of. */
const SUMMARY_MAX_CHARS	= 160



const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))



/**
 * SETTLED
 * data_manager RESOLVES on a failed call, so a rejection is a genuine client-side throw. It
 * still becomes an ApiError: one model, one shape.
 * @param {function(): Promise<Object>} send
 * @returns {Promise<Object>} the envelope
 */
const settled = async (send) => {
	try {
		return await send()
	} catch(e) {
		return client_failure(new ApiError({
			code	: CLIENT_ERROR.BAD_RESPONSE,
			message	: (e && e.message) ? e.message : String(e),
			raw		: e
		}))
	}
}//end settled



/**
 * RECOVER
 * Ask again, under the SAME key, for the answer that was lost: the server repeats it, or
 * says that the plan is still running. A refusal the server did not repeat from the first
 * call (the session ended meanwhile) says nothing about that call.
 * @param {Object} lost - the failed envelope, with its `replay` handle
 * @param {Array<number>} delays
 * @returns {Promise<Object>} {answer, unknown}
 */
const recover = async (lost, delays) => {
	const held	= { replay : lost.replay, error : lost.error }
	let answer	= lost
	for (const delay of delays) {
		if (!is_replayable(held)) break
		await pause(delay)
		answer = await settled(() => data_manager.replay(held.replay))
		if (!request_failed(answer)) return { answer, unknown : false }
		held.error = answer.error
		if (!outcome_unknown(answer.error)) {
			return { answer, unknown : answer.idempotent_replay!==true }
		}
	}

	return { answer, unknown : true }
}//end recover



/**
 * APPLY_PLAN
 * @param {Object} plan - the plan the user confirmed (carries plan_hash)
 * @param {Array<number>} [delays]
 * @returns {Promise<Object>} {answer: envelope, unknown: boolean}; `unknown` = the server may
 *   have applied it, and nobody can tell from here (RDA-1066)
 */
export const apply_plan = async (plan, delays=RECOVER_DELAYS_MS) => {
	const answer = await settled(() => data_manager.request({
		body : {
			action	: 'agent_apply',
			dd_api	: 'dd_mcp_api',
			options	: { plan: plan, plan_hash: plan.plan_hash }
		},
		timeout	: APPLY_TIMEOUT_MS,
		retries	: APPLY_ATTEMPTS
	}))
	if (!request_failed(answer) || !outcome_unknown(answer.error)) {
		return { answer, unknown : false }
	}

	return recover(answer, delays)
}//end apply_plan



/** The {code, message, hint} of a failure, for the card. */
const error_facts = (error) => ({
	code	: error.code,
	message	: error_text(error),
	...(error.details && error.details.hint ? { hint : error.details.hint } : {})
})

/** The failed operation, without the wrapper of its tool answer. */
const failed_facts = (failed) => {
	const error = (failed.error && failed.error.error) || failed.error || {}
	return {
		op_id	: failed.op_id,
		error	: { code : error.code, message : error.message, hint : error.hint }
	}
}



/**
 * PLAN_REPORT
 * What the chat draws and the conversation keeps: the ids and the reasons, never the
 * operations' whole answers (the conversation lives in the browser's small storage).
 * @param {Object} outcome - apply_plan's
 * @returns {Object} {unknown, error} | {error} | {applied, failed?, skipped, created, found}
 */
export const plan_report = (outcome) => {
	if (request_failed(outcome.answer)) {
		const error = error_facts(outcome.answer.error)
		return outcome.unknown ? { unknown : true, error } : { error }
	}
	// `data` is the MCP structured envelope `{ok:true, data:{applied, …}}`: a plan that RAN
	// and stopped on one operation is a REPORT, never a failure.
	const envelope	= response_data(outcome.answer)
	const report	= (envelope && envelope.data) || {}

	return {
		applied	: (report.applied || []).map((op) => ({ op_id : op.op_id })),
		skipped	: report.skipped || [],
		created	: report.created || {},
		found	: report.found || {},
		...(report.failed ? { failed : failed_facts(report.failed) } : {})
	}
}//end plan_report



/** The record of an operation, as `section_tipo/section_id`; '' when it names none. */
const op_record = (op, report) => {
	const args	= op.args || {}
	const ref	= args.section_id && args.section_id.ref
	const known	= Object.assign({}, report.found, report.created)
	const id	= known[op.op_id] ?? (ref ? known[ref] : args.section_id)

	return (args.section_tipo && id!==undefined && id!==null) ? `${args.section_tipo}/${id}` : ''
}//end op_record

/** What became of the record: the model must not create again what it created or found. */
const op_verb = (op_id, report) => {
	if (report.created[op_id]!==undefined) return 'created '
	if (report.found[op_id]!==undefined) return 'already there: '
	return ''
}



/**
 * OUTCOME_FOR_MODEL
 * The outcome as the plain text the next question's history carries. The history never
 * held the operations themselves, so each one is named with its tool and summary: the
 * model has to know which ran, on which record, and why one did not (RDA-1451).
 * @param {Object} plan
 * @param {Object} report - plan_report's
 * @returns {string}
 */
export const outcome_for_model = (plan, report) => {
	if (report.unknown) {
		return '[I confirmed the plan, but its result is unknown: it may have been applied, in whole or in part. '
			+ 'Read the records before you propose any of it again.]'
	}
	if (report.error) {
		return '[I confirmed the plan, but it was refused and nothing was applied: ' + error_line(report.error) + ']'
	}
	const ops	= new Map((plan.ops || []).map((op) => [op.op_id, op]))
	const name	= (op_id) => {
		const op = ops.get(op_id) || {}
		return `${op_id} ${op.tool || ''} "${String(op.summary || '').slice(0, SUMMARY_MAX_CHARS)}"`
	}
	const applied = (op_id) => {
		const record = op_record(ops.get(op_id) || { op_id }, report)
		return name(op_id) + (record ? ` (${op_verb(op_id, report)}${record})` : '')
	}
	const lines	= [
		`[I confirmed the plan; ${report.applied.length} operation(s) applied.`,
		...report.applied.map((op) => `Applied: ${applied(op.op_id)}`),
		...(report.failed ? [`Failed: ${name(report.failed.op_id)}: ${error_line(report.failed.error)}`] : []),
		...report.skipped.map((op_id) => `Not run: ${name(op_id)}`)
	]

	return lines.join('\n') + ']'
}//end outcome_for_model

/** `code message — hint`, of what is there. */
const error_line = (error) => [error.code, error.message].filter(Boolean).join(' ')
	+ (error.hint ? ' — ' + error.hint : '')

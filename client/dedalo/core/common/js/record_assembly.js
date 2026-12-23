// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global */
/*eslint no-undef: "error"*/

/**
 * RECORD_ASSEMBLY (P2-25, 2026-12-19 audit; Q8.1)
 * A record the client ASSEMBLES: one `create`, then one component save per
 * field. The print layouts (dd25), the export presets (dd1781) and the search
 * presets (dd623) are built this way — three copies that each awaited the
 * field saves and IGNORED their answers, so a refused save (a permission, a
 * value gate, a lost connection) still reported "saved" and the picker offered
 * a half-created preset: a record with a name and no config, or a config owned
 * by nobody.
 *
 * THE ONE DOOR. `assemble_record` saves every field, judges EVERY envelope
 * (request_failed — a skip is fine: nothing needed sending), and on any failure
 * ROLLS BACK: the created record is deleted (`delete_mode:'delete_record'`), so
 * no half-made preset is left for the picker. When the rollback itself fails
 * the outcome says so — `assembly_partial(outcome)` names the record that is
 * left behind — and the caller must tell the user, never report success.
 *
 * Answers ALWAYS an envelope (Q8.1): success `{ok:true, data:section_id}`, or
 * the FIRST field failure's own envelope (its ApiError: what the server said). A
 * field that THROWS (its instance could not be read: build rejects on a failure
 * envelope) is a failure like any other — it rolls back too.
 *
 * A rolled-back record takes its field edits with it: each field instance drops
 * what it still holds to send (drop_unsaved_edit), so no failed edit is resent by
 * the unsaved sweep to a record that no longer exists.
 *
 * Gate: test_client_local_doors (browser suite, 'record assembly' + the three
 * caller blocks: print layout, export preset, search preset).
 */

import { drop_unsaved_edit } from '../../component_common/js/component_common.js';
import {
	client_failure,
	client_refusal,
	client_success,
	is_api_error,
	normalize_transport_error,
	request_failed,
} from './api_error.js';
// imports
import { data_manager } from './data_manager.js';
import { get_instance } from './instances.js';

// the record left behind when the rollback failed (non-enumerable: never serialized)
const PARTIAL = Symbol.for('dedalo.assembly_partial');

/**
 * ASSEMBLE_RECORD
 * @param {Object} options
 * @param {string} options.section_tipo - the created record's section
 * @param {number} options.section_id - the created record's id (positive)
 * @param {Array<{tipo:string, model:string, changed_data:Array}>} options.fields
 *	the component saves that make the record; run in parallel
 * @param {string} [options.lang] - the component instances' lang (default: get_instance's)
 * @returns {Promise<Object>} envelope — success data = section_id
 */
export const assemble_record = async (options) => {
	const { section_tipo, section_id, fields } = options;
	const lang = options.lang;

	// every field, every answer (a throw is an answer too: save_field never rejects)
	const saved = await Promise.all(
		fields.map((field) => save_field(section_tipo, section_id, field, lang)),
	);
	const failure = saved.map((field) => field.outcome).find((outcome) => request_failed(outcome));
	if (!failure) {
		return client_success(section_id);
	}

	// the record is going: so is every edit its fields still hold to send
	for (const field of saved) {
		if (field.instance) drop_unsaved_edit(field.instance);
	}

	// rollback: the record must not stay half-made
	console.error(
		'[record_assembly] a field save failed; rolling back',
		section_tipo,
		section_id,
		failure.error,
	);
	return roll_back_created_record(section_tipo, section_id, failure);
}; //end assemble_record

/**
 * READ_STORED_ENTRIES (RDA-764)
 * What ONE component of an assembled record stores NOW. A page-wide instance is
 * built once and never read again, while these records are saved by their own
 * requests: a preset applied again came back as it was before its last save, and
 * the next save wrote that old copy over the new one. The instance made here is
 * private to the read and ends with it; the entries are the caller's own copy.
 * @param {Object} instance_options - get_instance's options, without an id_variant
 * @returns {Promise<Array|null>} the entries; null when the answer carried no data
 *	for the component. A refused or failed read REJECTS with its ApiError.
 */
let stored_reads = 0;
export const read_stored_entries = async (instance_options) => {
	stored_reads++;
	const component = await get_instance({
		...instance_options,
		id_variant: `stored_read_${stored_reads}`,
	});
	try {
		await component.build(true);
		return component.data_degraded === true ? null : structuredClone(component.data?.entries ?? []);
	} finally {
		await component.destroy(true, true, true);
	}
};

/**
 * ROLL_BACK_CREATED_RECORD
 * A record this gesture created must not outlive the write that gives it a
 * meaning (P2-25 field saves; P1-3 the dataframe pairing): delete it
 * (`delete_mode:'delete_record'`). When the delete fails too, the record that is
 * left behind is NAMED on the failure (assembly_partial) — never silent.
 * @param {string} section_tipo
 * @param {number} section_id
 * @param {Object} failure - the failure envelope that caused the rollback
 * @returns {Promise<Object>} that same failure envelope
 */
export const roll_back_created_record = async (section_tipo, section_id, failure) => {
	const rollback = await data_manager.request({
		body: {
			action: 'delete',
			source: {
				section_tipo: section_tipo,
				section_id: section_id,
				model: 'section',
				delete_mode: 'delete_record',
			},
		},
		retries: 1,
	});
	if (request_failed(rollback)) {
		console.error(
			'[record_assembly] ROLLBACK FAILED: a partial record is left',
			section_tipo,
			section_id,
			rollback.error,
		);
		Object.defineProperty(failure, PARTIAL, {
			value: Object.freeze({ section_tipo, section_id }),
			enumerable: false,
		});
	}

	return failure;
}; //end roll_back_created_record

/**
 * ASSEMBLY_PARTIAL
 * The record a failed assembly could not roll back, or null.
 * @param {Object} outcome - what assemble_record answered
 * @returns {Object|null} {section_tipo, section_id}
 */
export const assembly_partial = (outcome) =>
	(outcome && typeof outcome === 'object' && outcome[PARTIAL]) || null; //end assembly_partial

/**
 * SAVE_FIELD
 * One field: build its component instance, save its changed_data. A component
 * that cannot be built (its build answered false) is a refusal — nothing was
 * sent for it, and the record is not whole. NEVER rejects: a throw (the build's
 * read failed, the instance could not be made) is turned into its failure
 * envelope, so the assembly always reaches its judgement and its rollback.
 * @returns {Promise<{outcome:Object, instance:Object|null}>} the save's envelope
 *	and the instance that holds the edit (null when none was made)
 */
const save_field = async (section_tipo, section_id, field, lang) => {
	let instance = null;
	try {
		instance = await get_instance({
			tipo: field.tipo,
			model: field.model,
			section_tipo: section_tipo,
			section_id: section_id,
			mode: 'edit',
			...(lang ? { lang } : {}),
		});
		const built = await instance.build(true);
		if (built === false) {
			const why = `${field.model} ${field.tipo} could not be built`;
			return { outcome: client_refusal('field_not_built', why), instance };
		}
		return { outcome: await instance.save(field.changed_data), instance };
	} catch (error) {
		const api_error = is_api_error(error) ? error : normalize_transport_error(error);
		return { outcome: client_failure(api_error), instance };
	}
}; //end save_field

// @license-end

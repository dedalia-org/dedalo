// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global assert */
/*eslint no-undef: "error"*/

/**
 * SAVE OUTCOME
 * What a client test may conclude from a write (RDA-1649, RDA-1756).
 *
 * A write door (change_value, save, save_changes) ALWAYS answers an envelope, a refusal
 * too: "there is an answer" says nothing. Nor does `instance.data`: change_value writes
 * the edit into it BEFORE it calls save(). A write is proved by its outcome
 * (assert_saved) and by what the server holds (saved_entries, stored_entries).
 * Gate: test/unit/client_suite_registration_tripwire.test.ts forbids
 * `assert.isOk(answer)` / `assert.notEqual(answer, null)` on such an answer.
 */

import {
	request_failed,
	request_skipped,
	response_data,
} from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { get_instance } from '../../../core/common/js/instances.js';

/**
 * The write was stored: not refused, not failed, not skipped, and it carries data.
 * @param {Object} answer - what the write door resolved to
 * @param {string} what - the write, for the failure text
 * @returns {Object} the answer's payload
 */
export const assert_saved = (answer, what) => {
	assert.isObject(answer, `${what}: a write door always answers an envelope`);
	assert.isFalse(
		request_failed(answer),
		`${what}: refused (${answer.error?.code}: ${answer.error?.message})`,
	);
	assert.isFalse(request_skipped(answer), `${what}: skipped, nothing was sent`);
	const payload = response_data(answer);
	assert.isOk(payload, `${what}: the answer carries no data`);
	return payload;
};

/**
 * The entries of a component in the server's echo of the save.
 * @param {Object} answer
 * @param {string} tipo
 * @returns {Array<Object>}
 */
export const saved_entries = (answer, tipo) =>
	(response_data(answer)?.data ?? []).find((el) => el.tipo === tipo)?.entries ?? [];

/**
 * The component's stored value, unresolved (null when the record holds none).
 * @param {Object} instance
 * @returns {Promise<Array<Object>|null>}
 */
const raw_value = async (instance) => {
	const { section_tipo, section_id, tipo, model } = instance;
	const answer = await data_manager.request({
		body: {
			action: 'read_raw',
			options: { type: 'component', section_tipo, tipo, model },
			sqo: {
				select: [],
				section_tipo: [section_tipo],
				filter_by_locators: [{ section_tipo, section_id }],
			},
		},
	});
	const rows = response_data(answer);
	if (request_failed(answer) || !Array.isArray(rows) || rows.length !== 1) {
		throw new Error(`stored_entries: no raw read of ${model} ${tipo} in ${section_tipo}/${section_id}`);
	}
	return rows[0];
};

/**
 * The entries the server holds NOW, read by an instance of its own.
 * An answer without this component's data item is how an EMPTY relation is served, and
 * also what a broken read looks like (build() ends 'built' on both): then the raw stored
 * value decides, and anything but a stored emptiness throws.
 * @param {Object} instance - the component that wrote
 * @returns {Promise<Array<Object>>}
 */
export const stored_entries = async (instance) => {
	const reader = await get_instance({
		model: instance.model,
		tipo: instance.tipo,
		section_tipo: instance.section_tipo,
		section_id: instance.section_id,
		lang: instance.lang,
		mode: 'edit',
		id_variant: `stored_entries_${Math.random()}`,
	});
	try {
		await reader.build(true);
		const item = (reader.datum?.data ?? []).find(
			(el) =>
				el.tipo === reader.tipo &&
				el.section_tipo === reader.section_tipo &&
				String(el.section_id) === String(reader.section_id),
		);
		if (!item) {
			const raw = await raw_value(instance);
			if (raw !== null && !(Array.isArray(raw) && raw.length === 0)) {
				throw new Error(
					`stored_entries: ${reader.model} ${reader.tipo} is stored but the read did not serve it: ${JSON.stringify(raw)}`,
				);
			}
			return [];
		}

		return structuredClone(reader.data?.entries ?? []);
	} finally {
		await reader.destroy(true, true, true);
	}
};

// what the server writes into a media item by itself: its id, its language and the
// index of the files it finds on disk
const SERVER_OWNED = new Set(['id', 'lang', 'files_info']);

/**
 * `entries` hold exactly the items of `expected`, the server's own keys aside.
 * @param {Array<Object>} entries
 * @param {Array<Object>} expected - the value sent by set_data
 * @param {string} what
 * @returns {void}
 */
export const assert_same_items = (entries, expected, what) => {
	assert.strictEqual(entries.length, expected.length, `${what}: number of items`);
	expected.forEach((item, i) => {
		const compared = Object.keys(item).filter((key) => !SERVER_OWNED.has(key));
		assert.isAbove(compared.length, 0, `${what}: nothing to compare`);
		for (const key of compared) {
			assert.deepEqual(entries[i][key], item[key], `${what}: item ${i}, ${key}`);
		}
	});
};

// @license-end

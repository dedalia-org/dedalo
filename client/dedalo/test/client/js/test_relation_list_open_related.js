// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

import { data_manager } from '../../../core/common/js/data_manager.js';
import { build_related_records_filter } from '../../../core/relation_list/js/related_records_filter.js';
import { relation_list } from '../../../core/relation_list/js/relation_list.js';

/**
 * TEST_RELATION_LIST_OPEN_RELATED
 * The relation_list header's "open related records" window
 * (WC-2026-12-05-search-references-leaf).
 *
 * THE FLOW PINNED HERE. open_related_records(section_tipo, target_window) opens
 * ONE window on section_tipo whose filter is a single `references` leaf on the
 * HOST locator — the same locator the panel's own sqo.filter_by_locators sends.
 * It used to read every related id (all pages, get_relation_list) and pin the
 * window with one comma-separated section_id `q`, which passed the server's
 * 64 KiB search-value bound for a heavily cited record: the window could not
 * open. So: no get_relation_list read, no `q`, no `path`, no id anywhere in the
 * request but the host's own.
 *
 * No backend: data_manager.request is patched on the shared singleton to
 * capture the outgoing RQOs; window.open is patched to observe the window.
 */

// The host record the panel is open on (the cited record)
const HOST = { section_tipo: 'test3', section_id: 1 };

// with_stubs — patch the shared data_manager and window.open, run fn, always restore.
const with_stubs = async (open_answer, fn) => {
	const original_request = data_manager.request;
	const original_open = window.open;
	const captured = [];
	const opened = [];
	data_manager.request = async (options) => {
		captured.push(options?.body);
		return { ok: true, data: { context: [], data: [] } };
	};
	window.open = (url, target) => {
		opened.push({ url, target });
		return open_answer;
	};
	try {
		await fn(captured, opened);
	} finally {
		data_manager.request = original_request;
		window.open = original_open;
	}
};

// make_instance — a relation_list on the host (open_related_records needs only its identity)
const make_instance = () => {
	const instance = new relation_list();
	instance.model = 'relation_list';
	instance.tipo = 'test3_relation_list';
	instance.section_tipo = HOST.section_tipo;
	instance.section_id = HOST.section_id;
	instance.mode = 'edit';
	return instance;
};

const fake_window = () => ({ focus() {}, resizeTo() {}, moveTo() {} });

// filter_reads — the captured RQOs that carry a filter (the dummy section's build)
const filter_reads = (captured) => captured.filter((el) => el?.sqo?.filter);

describe(`RELATION_LIST OPEN RELATED RECORDS`, async () => {
	it(`pins the window with ONE references leaf on the host locator — no id list`, async () => {
		const instance = make_instance();
		let result = null;

		await with_stubs(fake_window(), async (captured, opened) => {
			result = await instance.open_related_records('test4', null);

			// no completeness read of the related ids
			const relation_reads = captured.filter((el) => el?.source?.action === 'get_relation_list');
			assert.strictEqual(relation_reads.length, 0, 'the related ids must not be fetched');

			// the window's pinned filter
			const reads = filter_reads(captured);
			assert.ok(reads.length > 0, 'the dummy section request carries the filter');
			const read = reads[0];
			assert.deepEqual(read.sqo.section_tipo, ['test4']);
			assert.deepEqual(read.sqo.filter, {
				$and: [{ references: { locators: [{ section_tipo: 'test3', section_id: 1 }] } }],
			});
			const text = JSON.stringify(read.sqo.filter);
			assert.strictEqual(
				/"q"|"path"|component_section_id/.test(text),
				false,
				'the window filter must not carry an id list',
			);

			// the window
			assert.strictEqual(opened.length, 1);
			assert.ok(opened[0].url.includes('tipo=test4'), 'the window opens the referencing section');
		});

		assert.strictEqual(result, true);
	});

	it(`the filter is the shared builder's, the same whatever the related set`, async () => {
		assert.deepEqual(build_related_records_filter(HOST), {
			$and: [{ references: { locators: [{ section_tipo: 'test3', section_id: 1 }] } }],
		});
		assert.strictEqual(
			typeof relation_list.prototype.get_related_records,
			'undefined',
			'the id-list fetch is retired',
		);
	});

	it(`ALT target window is passed through; a refused popup answers false`, async () => {
		const instance = make_instance();
		let result = null;

		await with_stubs(null, async (_captured, opened) => {
			result = await instance.open_related_records('test4', 'test4_12345');
			assert.strictEqual(opened.length, 1);
			assert.strictEqual(opened[0].target, 'test4_12345');
		});

		assert.strictEqual(result, false, 'a refused window must not report success');
	});
});

// @license-end

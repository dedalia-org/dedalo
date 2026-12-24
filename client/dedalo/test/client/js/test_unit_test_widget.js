// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_UNIT_TEST_WIDGET
 * The unit_test maintenance widget follows the server POSTURE it is handed
 * (unit_test.ts unitTestPosture), rendered — never read from its source
 * (W9 review3 #12; RCX-297):
 *  - the long-process probe (refused by the server outside dev mode) is drawn
 *    only for `dev_mode === true`, and once;
 *  - anything but a literal `true` (false, a string, a missing or null value)
 *    fails CLOSED: no probe, the dev-only notice instead;
 *  - the JS runner button needs `harness_available === true`.
 *
 * Backend-free: the widget's local-db lookup is patched (no stored process to
 * reconnect); nothing is clicked, so no request is sent.
 */

import { unit_test } from '../../../core/area_maintenance/widgets/unit_test/js/unit_test.js';
import { ApiError } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';

// DOM container
const container = document.getElementById('content');

const build_self = (value) => {
	const self = new unit_test();
	self.id = 'test_unit_test_widget';
	self.model = 'unit_test';
	self.value = value;
	self.caller = null;
	self.events_tokens = [];
	return self;
};

/** Render the widget's content with `value` as the server posture; the probe lookup patched. */
const render = async (value) => {
	const original_local = data_manager.get_local_db_data;
	const original_request = data_manager.request;
	data_manager.get_local_db_data = async () => undefined;
	data_manager.request = async () => {
		throw new Error('the unit_test widget sent a request while only rendering');
	};
	try {
		const content_data = await build_self(value).list({ render_level: 'content' });
		container.appendChild(content_data);
		await new Promise((resolve) => setTimeout(resolve, 20));
		return content_data;
	} finally {
		data_manager.get_local_db_data = original_local;
		data_manager.request = original_request;
	}
};

const probes_in = (content_data) => content_data.querySelectorAll('.long_process_container').length;

const notice_in = (content_data) =>
	Array.from(content_data.querySelectorAll('.info_text')).some((node) =>
		node.textContent.includes('only available on a development server'),
	);

const runner_in = (content_data) =>
	Array.from(content_data.querySelectorAll('button, .button')).some((node) =>
		node.textContent.includes('Open JS unit test'),
	);

describe('UNIT_TEST WIDGET: dev-only surfaces follow the server posture', function () {
	this.timeout(10000);

	it('dev_mode true: the long-process probe is drawn, once — no dev-only notice', async () => {
		const content_data = await render({ dev_mode: true, harness_available: false, harness_missing: ['mocha'] });
		try {
			assert.equal(probes_in(content_data), 1);
			assert.isFalse(notice_in(content_data));
		} finally {
			content_data.remove();
		}
	});

	for (const [label, value] of [
		['dev_mode false', { dev_mode: false, harness_available: true, harness_missing: [] }],
		['dev_mode a truthy non-boolean', { dev_mode: 'true', harness_available: false, harness_missing: [] }],
		['no posture (the eager value failed)', null],
	]) {
		it(`${label}: no long-process probe — the dev-only notice instead`, async () => {
			const content_data = await render(value);
			try {
				assert.equal(probes_in(content_data), 0);
				assert.isTrue(notice_in(content_data));
			} finally {
				content_data.remove();
			}
		});
	}

	it('a refused long process prints the server sentence and opens no stream (RDA-953)', async () => {
		const content_data = await render({ dev_mode: true, harness_available: false, harness_missing: [] });
		const native = { prompt: window.prompt, request: data_manager.request, stream: data_manager.request_stream };
		let streams = 0;
		window.prompt = () => '3';
		data_manager.request = async () => ({
			ok: false,
			error: new ApiError({ code: 'maintenance.action_failed', message: 'zz process refused', status: 409 }),
		});
		data_manager.request_stream = async () => {
			streams++;
			throw new Error('a refused run has no stream');
		};
		try {
			content_data.querySelector('.button_run_long_process').click();
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.include(content_data.querySelector('.long_process_response').textContent, 'zz process refused');
			assert.equal(streams, 0);
		} finally {
			window.prompt = native.prompt;
			data_manager.request = native.request;
			data_manager.request_stream = native.stream;
			content_data.remove();
		}
	});

	it('the JS runner follows harness_available, a literal true only', async () => {
		const with_harness = await render({ dev_mode: true, harness_available: true, harness_missing: [] });
		const without = await render({ dev_mode: true, harness_available: 1, harness_missing: [] });
		try {
			assert.isTrue(runner_in(with_harness));
			assert.isFalse(runner_in(without));
		} finally {
			with_harness.remove();
			without.remove();
		}
	});
});

// @license-end

// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_TOOL_STORES
 * The `tool_stores` maintenance widget (WC-2026-12-28-maintenance-tool-stores-widget).
 * Backend-free: `data_manager.request` is patched; the server's shapes are the ones
 * test/unit/tool_stores_widget_native.test.ts pins on the real door.
 */

import { tool_stores } from '../../../core/area_maintenance/widgets/tool_stores/js/tool_stores.js';
import { ApiError } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';

// DOM container
const container = document.getElementById('content');

const store_row = (extra) => ({
	tool: 'tool_export',
	state: 'other_install',
	path: '/srv/<b>private</b>/export_artifacts',
	owner: 'abc123',
	entries: 3,
	last_activity: '2026-12-01T10:00:00.000Z',
	in_use: false,
	set_aside: [],
	...extra,
});

const render = async (store, set_aside = true) => {
	const self = new tool_stores();
	self.value = store ? { stores: [store], capabilities: { set_aside: set_aside } } : null;
	const node = await self.list({ render_level: 'content' });
	container.appendChild(node);
	return node;
};

/** Click with confirm() answered `sure` and the request answered `answer`; the bodies sent. */
const click = async (node, sure, answer) => {
	const original = { request: data_manager.request, confirm: window.confirm };
	const sent = [];
	window.confirm = () => sure;
	data_manager.request = async (options) => {
		sent.push(options.body);
		return typeof answer === 'function' ? answer() : answer;
	};
	try {
		node.querySelector('button.tool_store_set_aside').click();
		await new Promise((resolve) => setTimeout(resolve, 50));
	} finally {
		data_manager.request = original.request;
		window.confirm = original.confirm;
	}
	return sent;
};

describe('TOOL_STORES WIDGET', () => {
	it('a faulty store marks the widget card, a healthy one clears it', async () => {
		const card = document.createElement('div');
		const body = card.appendChild(document.createElement('div'));
		container.appendChild(card);
		for (const [state, marked] of [
			['other_install', true],
			['ready', false],
			['unusable', true],
			['absent', false],
		]) {
			const self = new tool_stores();
			self.node = body.appendChild(document.createElement('div'));
			self.value = { stores: [store_row({ state })], capabilities: { set_aside: true } };
			await self.list({ render_level: 'content' });
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.strictEqual(card.classList.contains('danger'), marked, state);
		}
		card.remove();
	});

	it('the button is disabled while the request runs', async () => {
		const node = await render(store_row());
		const button = node.querySelector('button');
		let during = null;
		await click(node, true, () => {
			during = button.disabled;
			return { ok: true, data: { stores: [] } };
		});
		assert.isTrue(during);
		node.remove();
	});

	it('claims nothing before the value loads', async () => {
		const node = await render(null);
		assert.strictEqual(node.children.length, 0);
		node.remove();
	});

	it('a ready store offers no action; its path is text', async () => {
		const node = await render(store_row({ state: 'ready', owner: null }));
		assert.isNull(node.querySelector('button'));
		assert.isNull(node.querySelector('b'));
		assert.include(node.querySelector('.tool_store_state').className, 'state_ok');
		node.remove();
	});

	it('the action is offered only to who may run it, and never on a store in use', async () => {
		for (const [store, may] of [
			[store_row(), false],
			[store_row({ in_use: true }), true],
			[store_row({ state: 'not_owned', owner: null }), true],
			[store_row({ state: 'unusable', owner: null }), true],
		]) {
			const node = await render(store, may);
			assert.isNull(node.querySelector('button'), JSON.stringify([store.state, may]));
			node.remove();
		}
	});

	it('a declined confirmation sends nothing', async () => {
		const node = await render(store_row());
		assert.deepEqual(await click(node, false, null), []);
		node.remove();
	});

	it('confirmed: sends the tool and the owner shown, then draws the answered state', async () => {
		const node = await render(store_row());
		const after = store_row({ state: 'ready', owner: null, set_aside: ['/srv/x/.set_aside-1'] });
		const sent = await click(node, true, { ok: true, data: { stores: [after] } });
		assert.strictEqual(sent.length, 1);
		assert.strictEqual(sent[0].source.model, 'tool_stores');
		assert.strictEqual(sent[0].source.action, 'set_aside');
		assert.deepEqual(sent[0].options, { tool: 'tool_export', owner: 'abc123' });
		assert.isNull(node.querySelector('button'));
		assert.strictEqual(
			node.querySelector('.tool_store_kept li').textContent,
			'/srv/x/.set_aside-1',
		);
		node.remove();
	});

	it('a refusal is shown and the button comes back', async () => {
		const node = await render(store_row());
		await click(node, true, {
			ok: false,
			error: new ApiError({
				code: 'maintenance.action_refused',
				message: 'ZZ_REFUSED',
				status: 409,
			}),
		});
		assert.include(node.querySelector('.move_transform_refused').textContent, 'ZZ_REFUSED');
		assert.isFalse(node.querySelector('button').disabled);
		node.remove();
	});
});

// @license-end

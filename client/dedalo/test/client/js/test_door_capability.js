// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, assert, page_globals */
/*eslint no-undef: "error"*/

/**
 * TEST_DOOR_CAPABILITY
 * No maintenance panel offers an action its user is refused
 * (WC-2026-12-23-maintenance-panel-capabilities; core/area_maintenance/js/door_capability.js).
 *
 * The server stamps `capabilities` on every panel value: one boolean per action whose door
 * is the superuser's. Measured here as an OUTCOME, on the REAL panels and their REAL values:
 * every enabled control of the panel is used (inputs filled, boxes ticked, confirms
 * accepted) and the requests that leave are read.
 *
 *  - withheld (every capability false, as a non-root administrator is served): NO request
 *    names one of those actions — a move_* dry run excepted, which is any administrator's;
 *  - control (every capability true): the same walk does reach the action, so a panel that
 *    simply drew nothing cannot pass;
 *  - census: every superuser action the server announces, on every widget of the area, is
 *    walked here or named in ELSEWHERE with the suite that gates it.
 *
 * Nothing runs: data_manager.request answers a refusal while a panel is walked.
 */

import { build_form } from '../../../core/area_maintenance/js/render_area_maintenance.js';
import { ApiError } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { get_instance } from '../../../core/common/js/instances.js';
import { ui } from '../../../core/common/js/ui.js';

const container = document.getElementById('content');

/** A master / code server that answered ready (the pickers offer reachable ones only). */
const reachable_server = () => ({
	name: 'Zz master',
	url: 'https://zz-master.test/dedalo/core/api/v1/json/',
	response_code: 200,
	result: { ok: true, data: true },
});

const restore_point = {
	name: 'zz_restore_point',
	stamp: 1766000000,
	bootable: true,
	version: '7.0.0',
	data_version: '7.0.0',
	bun_pin: null,
	digest: null,
	restorable: true,
	restorable_reason: null,
	deletable: true,
	deletable_reason: null,
};

/** What the suite server's own value lacks for the control to be drawable at all. */
const PREPARE = {
	add_hierarchy: (value) => ({
		...value,
		installed_hierarchies: value.hierarchies.slice(0, 1).map((item) => ({ tld: item.tld })),
	}),
	update_code: (value) => ({
		...value,
		servers: [reachable_server()],
		consumer: { ...value.consumer, restore_points: [restore_point] },
	}),
	update_ontology: (value) => ({ ...value, servers: [reachable_server()] }),
	update_data_version: (value) => ({ ...value, update_version: [7, 0, 1], updates: {} }),
};

const MOVES = ['move_lang', 'move_locator', 'move_tld', 'move_to_portal', 'move_to_table'];

/** widget → the superuser actions the walk must reach when they are allowed. */
const REACHED = {
	add_hierarchy: ['reset_hierarchies'],
	build_database_version: ['build_recovery_version_file', 'restore_dd_ontology_recovery_from_file'],
	check_config: ['set_maintenance_mode', 'set_notification'],
	make_backup: ['make_psql_backup'],
	media_control: ['set_media_access_mode'],
	update_code: ['get_code_update_info', 'delete_restore_point'],
	update_data_version: ['update_data_version'],
	update_ontology: ['get_ontology_update_info'],
};

/** Actions a refused first step keeps out of the walk's reach: `<widget>.<action>` → gated in. */
const ELSEWHERE = {
	'build_database_version.build_install_version':
		'test_build_database_version (Build follows its preflight)',
	'legacy_passwords.migrate': 'test_legacy_passwords (can_migrate: false)',
	'tool_stores.set_aside': 'test_tool_stores (offered only on a store that names another install)',
	'update_code.restore_code': 'below: the Restore button',
	'update_code.update_code': 'only from the modal get_code_update_info opens',
	'update_code.request_image_update': 'only from the modal get_code_update_info opens',
	'update_code.cancel_image_update_request': 'image installations only, same condition as Delete',
	'update_ontology.update_ontology': 'only after get_ontology_update_info answers',
	'serve_code.build_version_from_git_master': 'test/unit/client_serve_code_render.test.ts',
	...Object.fromEntries(MOVES.map((id) => [`${id}.${id}`, 'below: the Execute button'])),
};
/** The whole widget is gated by its `is_root` flag: test_publication_hosts, test_publication_host_setup. */
const ELSEWHERE_WIDGETS = ['publication_hosts'];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The value as a user without (or with) the superuser's doors is served it. */
const served_as = (value, allowed) => {
	const flip = (key) => (key in value ? { [key]: allowed } : {});
	return {
		...value,
		capabilities: Object.fromEntries(
			Object.keys(value.capabilities).map((action) => [action, allowed]),
		),
		...flip('is_root'),
		...flip('can_migrate'),
	};
};

/** Mount the real panel and return its content node. */
const mount = async (id, value) => {
	const module = await import(`../../../core/area_maintenance/widgets/${id}/js/${id}.js`);
	const self = new module[id]();
	await self.init({
		id: id,
		section_tipo: 'dd88',
		section_id: null,
		lang: page_globals.dedalo_application_lang,
		mode: 'list',
		model: 'widget',
		name: id,
		value: value,
		caller: { init_form: build_form, caller: null },
	});
	self.get_value = async () => value;
	const node = await self.list({ render_level: 'content' });
	const card = document.createElement('div');
	card.className = 'widget_container';
	card.appendChild(node);
	container.appendChild(card);
	return card;
};

/** Use every enabled control of `root`: inputs first, then each button. */
const use_everything = async (root) => {
	for (const input of root.querySelectorAll('input:not(:disabled)')) {
		if (input.type === 'radio' || input.type === 'checkbox') {
			if (!input.checked) input.click();
		} else if (input.value === '' && input.type !== 'file' && input.type !== 'search') {
			input.value = 'zz';
			input.dispatchEvent(new Event('change'));
		}
	}
	await wait(20);
	for (const button of [...root.querySelectorAll('button:not(:disabled)')]) {
		button.click();
		await wait(20);
	}
	await wait(50);
};

describe('MAINTENANCE PANELS: NO CONTROL FOR A REFUSED ACTION', function () {
	this.timeout(120000);

	const native = {
		request: data_manager.request,
		get_local: data_manager.get_local_db_data,
		confirm: window.confirm,
		alert: window.alert,
		ui_confirm: ui.confirm,
	};
	const globals_before = {};
	/** widget id → the value the suite server serves root. */
	const values = new Map();

	before(async () => {
		const area = await get_instance({
			model: 'area_maintenance',
			tipo: 'dd88',
			section_tipo: 'dd88',
			mode: 'list',
			lang: 'lg-nolan',
		});
		await area.build(true);
		for (const { id } of area.widgets) {
			const response = await data_manager.request({
				body: {
					dd_api: 'dd_area_maintenance_api',
					action: 'get_widget_value',
					prevent_lock: true,
					source: { type: 'widget', model: id },
				},
			});
			if (response?.data?.capabilities) values.set(id, response.data);
		}
		// destroy(delete_self, delete_dependencies, remove_dom): leave the page as it was
		await area.destroy(true, true, true);
	});

	/** Walk one panel; answers the superuser actions its requests named. */
	const walk = async (id, allowed) => {
		const base = values.get(id);
		const value = served_as(PREPARE[id] ? PREPARE[id](base) : base, allowed);
		const doors = Object.keys(value.capabilities);
		const sent = [];
		for (const [key, wanted] of [
			['maintenance_mode', true],
			['dedalo_entity', 'zz'],
		]) {
			globals_before[key] = page_globals[key];
			page_globals[key] = wanted;
		}
		data_manager.get_local_db_data = async () => null;
		data_manager.request = async ({ body }) => {
			sent.push(body);
			return {
				ok: false,
				error: new ApiError({ code: 'update.refused', message: 'zz refused', status: 409 }),
			};
		};
		window.confirm = () => true;
		window.alert = () => {};
		ui.confirm = async ({ body }) => {
			if (body instanceof Element) {
				for (const box of body.querySelectorAll('input[type="checkbox"]')) box.checked = true;
			}
			return true;
		};
		const modals_before = new Set(document.querySelectorAll('dd-modal'));
		let card = null;
		try {
			card = await mount(id, value);
			const seen = {
				restore: card.querySelectorAll('.button_restore').length,
				execute: card.querySelectorAll('.button_execute_move').length,
				notes: card.querySelectorAll('.root_only').length,
			};
			await use_everything(card);
			const actions = sent
				.filter((body) => body.action === 'widget_request')
				// a move_* preview is any maintenance administrator's
				.filter((body) => !(MOVES.includes(id) && body.options?.dry_run === true))
				.map((body) => body.source.action)
				.filter((action) => doors.includes(action));
			return { ...seen, actions: [...new Set(actions)], total: sent.length };
		} finally {
			data_manager.request = native.request;
			data_manager.get_local_db_data = native.get_local;
			window.confirm = native.confirm;
			window.alert = native.alert;
			ui.confirm = native.ui_confirm;
			Object.assign(page_globals, globals_before);
			card?.remove();
			for (const modal of document.querySelectorAll('dd-modal')) {
				if (!modals_before.has(modal)) modal.remove();
			}
		}
	};

	after(() => {
		data_manager.request = native.request;
	});

	it('census: every superuser action the server announces is walked or named', () => {
		assert.isAbove(values.size, 10, 'the panels with a superuser action were read');
		const unknown = [];
		for (const [id, value] of values) {
			if (ELSEWHERE_WIDGETS.includes(id)) continue;
			for (const action of Object.keys(value.capabilities)) {
				if (action === 'build_release') continue; // serve_code's own older key
				if (!REACHED[id]?.includes(action) && !(`${id}.${action}` in ELSEWHERE)) {
					unknown.push(`${id}.${action}`);
				}
			}
		}
		assert.deepEqual(unknown, [], 'a new superuser action needs its control gated here');
	});

	it('withheld: using every control of every panel asks for none of them', async () => {
		const offered = {};
		for (const id of values.keys()) {
			const { actions } = await walk(id, false);
			if (actions.length > 0) offered[id] = actions;
		}
		assert.deepEqual(offered, {}, 'panels that offered an action their user is refused');
	});

	it('control: the same walk reaches each action when it is allowed', async () => {
		for (const [id, wanted] of Object.entries(REACHED)) {
			const { actions } = await walk(id, true);
			assert.includeMembers(actions, wanted, `${id}: the walk reaches its controls`);
		}
	});

	it('a withheld panel says who may use it, where the control would be', async () => {
		for (const id of [...Object.keys(REACHED), ...MOVES]) {
			if (id === 'media_control' || id === 'update_data_version') continue; // their own sentence
			assert.isAbove((await walk(id, false)).notes, 0, `${id}: the note is drawn`);
			assert.strictEqual((await walk(id, true)).notes, 0, `${id}: no note for root`);
		}
	});

	it('Restore and Execute are drawn for the superuser only; a move keeps its preview', async () => {
		assert.strictEqual((await walk('update_code', true)).restore, 1);
		assert.strictEqual((await walk('update_code', false)).restore, 0);
		for (const id of MOVES) {
			assert.strictEqual((await walk(id, true)).execute, 1, `${id}: Execute for root`);
			assert.strictEqual((await walk(id, false)).execute, 0, `${id}: no Execute otherwise`);
		}
	});
});

// @license-end

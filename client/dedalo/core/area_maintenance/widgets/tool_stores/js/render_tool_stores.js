// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/

// imports
import { request_failed, response_data } from '../../../../common/js/api_error.js';
import { format_label } from '../../../../common/js/common.js';
import { ui } from '../../../../common/js/ui.js';
import { render_run_failure } from '../../../js/move_transform.js';
import { set_widget_label_style } from '../../../js/render_area_maintenance.js';

/**
 * RENDER_TOOL_STORES
 * Client-side render module for the tool_stores maintenance widget.
 * Every text goes through textContent (never markup).
 */
// biome-ignore lint/complexity/useArrowFunction: `.prototype.list` is assigned below and an arrow has no prototype — the module would throw while evaluating (client_prototype_contract_tripwire)
export const render_tool_stores = function () {
	return true;
}; //end render_tool_stores

/**
 * LIST
 * Creates the nodes of the widget. Assigned as both `edit` and `list`.
 * @param {Object} options
 * @param {string} [options.render_level='full'] - 'content' returns the content_data alone
 * @returns {Promise<HTMLElement>} wrapper, or content_data
 */
render_tool_stores.prototype.list = async function (options) {
	const content_data = ui.create_dom_element({
		element_type: 'div',
		class_name: 'content_data tool_stores_content',
	});
	render_stores(this, content_data);
	if (options.render_level === 'content') {
		return content_data;
	}

	// wrapper
	const wrapper = ui.widget.build_wrapper_edit(this, {
		content_data: content_data,
	});
	wrapper.content_data = content_data;

	return wrapper;
}; //end list

/** One text node of the panel. */
const add_text = (parent, class_name, text, element_type = 'div') =>
	ui.create_dom_element({
		element_type: element_type,
		class_name: class_name,
		text_content: text,
		parent: parent,
	});

/**
 * STATE_TEXT
 * Pure: the sentence of one store state.
 * @param {string} state
 * @returns {string}
 */
export const state_text = (state) => {
	const texts = {
		ready: get_label.tool_stores_ready || 'Ready.',
		absent: get_label.tool_stores_absent || 'Not created yet. It is created on first use.',
		other_install:
			get_label.tool_stores_other_install ||
			'It belongs to another installation, so the tool does not work. This happens after renaming the database or copying the private directory, or when two installations share this directory.',
		not_owned:
			get_label.tool_stores_not_owned ||
			'It holds files that the tool did not create. Set an empty directory in the configuration.',
		misplaced:
			get_label.tool_stores_misplaced ||
			'It overlaps a directory that the web server publishes. Move it in the configuration.',
		unusable:
			get_label.tool_stores_unusable ||
			'The server cannot read or write this directory. Check its owner and permissions.',
	};
	return texts[state] || String(state);
}; //end state_text

const is_healthy = (store) => store.state === 'ready' || store.state === 'absent';

/**
 * RENDER_STORES
 * (Re)draws every store of `self.value` into the panel.
 * @param {Object} self - widget instance
 * @param {HTMLElement} content_data
 * @returns {void}
 */
const render_stores = (self, content_data) => {
	// not loaded yet: nothing is claimed about a store that was not read
	const stores = self.value?.stores || [];
	content_data.replaceChildren(...stores.map((store) => render_store(self, store, content_data)));
	// once read, the fault stays visible with the panel closed
	const mode = stores.some((store) => !is_healthy(store)) ? 'add' : 'remove';
	set_widget_label_style(self, 'danger', mode, content_data);
}; //end render_stores

/** One store: name, path, state, and what can be done about it. */
const render_store = (self, store, content_data) => {
	const node = ui.create_dom_element({
		element_type: 'div',
		class_name: 'tool_store',
	});
	add_text(node, 'tool_store_name', store.tool);
	add_text(node, 'tool_store_path', store.path);
	add_text(
		node,
		`tool_store_state ${is_healthy(store) ? 'state_ok' : 'state_danger'}`,
		state_text(store.state),
	);
	if (store.state === 'other_install') {
		render_other_install(self, store, node, content_data);
	}
	if (store.set_aside.length > 0) {
		add_text(
			node,
			'tool_store_kept_label',
			get_label.tool_stores_kept ||
				'Set aside earlier. Nothing deletes these directories: delete them on the server when nobody needs them.',
		);
		const list = ui.create_dom_element({
			element_type: 'ul',
			class_name: 'tool_store_kept',
			parent: node,
		});
		for (const path of store.set_aside) {
			add_text(list, '', path, 'li');
		}
	}

	return node;
}; //end render_store

/** A store that names another installation: its activity, and the superuser's action. */
const render_other_install = (self, store, node, content_data) => {
	add_text(
		node,
		'tool_store_activity',
		format_label(
			get_label.tool_stores_activity || 'It holds ${entries} items. Last written: ${date}.',
			{
				entries: store.entries,
				date: store.last_activity ? new Date(store.last_activity).toLocaleString() : '—',
			},
		),
	);
	if (store.in_use) {
		add_text(
			node,
			'tool_store_in_use state_danger',
			get_label.tool_stores_in_use ||
				'It was being written to in the last hour. Another installation may be using it: give each installation its own directory.',
		);
		return;
	}
	if (self.value.capabilities?.set_aside !== true) {
		add_text(
			node,
			'tool_store_root_only',
			get_label.tool_stores_root_only || 'Only the root user can set this content aside.',
		);
		return;
	}
	const button = ui.create_dom_element({
		element_type: 'button',
		class_name: 'light button_submit tool_store_set_aside',
		text_content: get_label.tool_stores_set_aside || 'Set aside and start a new store',
		parent: node,
	});
	const body_response = ui.create_dom_element({
		element_type: 'div',
		class_name: 'body_response',
		parent: node,
	});
	button.addEventListener('click', async (e) => {
		e.stopPropagation();
		const sure = confirm(
			get_label.tool_stores_confirm ||
				'Set the current content aside and start a new store for this installation?\n\nDo this only if no other installation uses this directory. Nothing is deleted, but the old files can no longer be downloaded from the tool.',
		);
		if (!sure) {
			return;
		}
		button.disabled = true;
		button.classList.add('button_spinner');
		body_response.replaceChildren();
		try {
			const api_response = await self.set_aside(store);
			if (request_failed(api_response)) {
				body_response.appendChild(render_run_failure(api_response.error));
				return;
			}
			self.value = { ...self.value, stores: response_data(api_response).stores };
			render_stores(self, content_data);
		} finally {
			button.disabled = false;
			button.classList.remove('button_spinner');
		}
	});
}; //end render_other_install

// @license-end

// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

// imports
import { area_maintenance } from '../../../../area_maintenance/js/area_maintenance.js';
import { data_manager } from '../../../../common/js/data_manager.js';
import { widget_common } from '../../../../widgets/widget_common/js/widget_common.js';
import { render_tool_stores } from './render_tool_stores.js';

/**
 * TOOL_STORES
 * Maintenance widget: the directories the tools keep files in (tool_export's export
 * files), which installation each belongs to, and the superuser's way out when one names
 * another installation (a renamed database, a copied private directory).
 *
 * `this.value` (server get_value):
 *   { stores: [{ tool, state, path, owner, entries, last_activity, in_use, set_aside }],
 *     capabilities: { set_aside } }
 *
 * Server peer: src/core/area_maintenance/widgets/tool_stores.ts
 */
export const tool_stores = function () {
	this.id;

	this.section_tipo;
	this.section_id;
	this.lang;
	this.mode;

	this.value;

	this.node;

	this.events_tokens = [];
	this.ar_instances = [];

	this.status;
}; //end tool_stores

/**
 * COMMON FUNCTIONS
 * extend functions from common
 */
// prototypes assign
// // lifecycle
tool_stores.prototype.init = widget_common.prototype.init;
tool_stores.prototype.build = widget_common.prototype.build;
tool_stores.prototype.render = widget_common.prototype.render;
tool_stores.prototype.refresh = widget_common.prototype.refresh;
tool_stores.prototype.destroy = widget_common.prototype.destroy;
tool_stores.prototype.get_value = area_maintenance.prototype.get_value;
// // render
tool_stores.prototype.edit = render_tool_stores.prototype.list;
tool_stores.prototype.list = render_tool_stores.prototype.list;

/**
 * SET_ASIDE
 * Set one store's old content aside and claim the store. `owner` is the one the panel
 * showed: the server refuses when the store names another by now.
 * @param {Object} store - one row of `value.stores`
 * @returns {Promise<Object>} api_response
 */
tool_stores.prototype.set_aside = async function (store) {
	return data_manager.request({
		body: {
			dd_api: 'dd_area_maintenance_api',
			action: 'widget_request',
			prevent_lock: true,
			source: {
				type: 'widget',
				model: 'tool_stores',
				action: 'set_aside',
			},
			options: { tool: store.tool, owner: store.owner },
		},
		retries: 1, // one try only
		timeout: 120 * 1000,
	});
}; //end set_aside

// @license-end

// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global SHOW_DEBUG */
/*eslint no-undef: "error"*/

/**
 * PUBLICATION_HOSTS (module)
 * Area-maintenance widget for the separate publication machines this
 * installation controls (engineering/PUBLICATION_HOST_SPEC.md, phase 3).
 *
 * Data flow
 * ---------
 *   init() → build() → get_value() [area_maintenance.prototype.get_value]
 *     → server: src/core/area_maintenance/widgets/publication_hosts.ts getValue
 *     → { registry:{state, reason}, registry_path, engine_qualities, is_root,
 *         hosts:[HostPanelRow…] | null }
 *   Actions → widget_request(action, options)
 *     → dd_area_maintenance_api::widget_request → publication_hosts apiActions
 *     (apply_rules | probe | rollback_api | set_host_fields | remove_host |
 *      push_apis — phase 4: the installed tree's Publication API releases to
 *      every paired host; get_value then carries api_lockstep + runtime_invalid),
 *     ALL root-only on the server; the server dials the agent through its one
 *     door (src/core/publication_host/transport.ts), never the browser.
 *
 * Hosts are ADDED by the pairing path: the command line
 * (scripts/publication_host_pair.ts), or — two machines — root's "New
 * publication host" section (render_new_host.js): a sealed package that must
 * complete a draft this panel created. No form takes an agent address (an
 * address typed into a web form is an SSRF and credential surface): the
 * address comes from inside the package and is proved live by the server.
 *
 * Prototype chain: publication_hosts ← widget_common (lifecycle)
 *                  ← area_maintenance (get_value) ← render_publication_hosts (view)
 */

import { area_maintenance } from '../../../../area_maintenance/js/area_maintenance.js';
// imports
import { data_manager } from '../../../../common/js/data_manager.js';
import { dd_request_idle_callback } from '../../../../common/js/events.js';
import { widget_common } from '../../../../widgets/widget_common/js/widget_common.js';
import { render_publication_hosts } from './render_publication_hosts.js';

/**
 * PUBLICATION_HOST_ACTIONS
 * The widget's closed action set: the server's apiActions, by name. A name
 * outside it is a programming error here, not a request.
 */
export const PUBLICATION_HOST_ACTIONS = Object.freeze([
	'apply_rules',
	'probe',
	'rollback_api',
	'set_host_fields',
	'remove_host',
	'push_apis',
	'reconcile_media_copy',
	'probe_public',
	'propose_probe',
	// "New publication host" (render_new_host.js; server: publication_host_setup.ts)
	'propose_draft',
	'save_draft',
	'remove_draft',
	'build_kit',
	'download_kit',
	'pair_package',
]);

/**
 * ACTION_TIMEOUT_MS
 * The client deadline for every action, apply_rules, push_apis and reconcile_media_copy
 * included. A first push of a
 * release can run far longer (v2 deps build, up to 15 min per agent install),
 * but the server never holds the request that long: Bun cuts a silent
 * connection at SERVER_IDLE_TIMEOUT_S (at most 255 s), so push_apis answers
 * within min(60 s, half that) — `running: true` when the round goes on
 * detached (widgets/publication_hosts.ts pushAnswerWithinMs; a first media copy
 * of large AV files answers the same way). A longer client
 * deadline here would buy nothing.
 */
const ACTION_TIMEOUT_MS = 120 * 1000;

/**
 * PUBLICATION_HOSTS
 * Constructor for the widget instance.
 */
export const publication_hosts = function () {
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

	// the last action outcome (text), repainted into the new body_response
	// after a reload — a refresh rebuilds content_data from scratch
	this.last_outcome = null;
	// the ApiError of the last failed value read (get_value), or null
	this.read_error = null;
}; //end publication_hosts

// prototypes assign
// lifecycle
publication_hosts.prototype.init = widget_common.prototype.init;
publication_hosts.prototype.build = widget_common.prototype.build;
publication_hosts.prototype.render = widget_common.prototype.render;
publication_hosts.prototype.refresh = widget_common.prototype.refresh;
publication_hosts.prototype.destroy = widget_common.prototype.destroy;
publication_hosts.prototype.get_value = area_maintenance.prototype.get_value;
// its view draws both itself (a held registry lock is "busy", not a failure)
publication_hosts.prototype.own_read_states = ['pending', 'failed'];
// render (one view for both modes)
publication_hosts.prototype.edit = render_publication_hosts.prototype.list;
publication_hosts.prototype.list = render_publication_hosts.prototype.list;

/**
 * WIDGET_REQUEST
 * Sends one widget action. ONE try: every action except probe changes the
 * publication host or the registry, so a blind resend is never safe.
 * @param {string} action - one of PUBLICATION_HOST_ACTIONS
 * @param {Object} options - action options ({name, …})
 * @returns {Promise<Object>} api_response (envelope v2)
 */
publication_hosts.prototype.widget_request = async function (action, options) {
	if (!PUBLICATION_HOST_ACTIONS.includes(action)) {
		throw new Error(`publication_hosts: unknown action '${action}'`);
	}

	const api_response = await data_manager.request({
		use_worker: true,
		body: {
			dd_api: 'dd_area_maintenance_api',
			action: 'widget_request',
			prevent_lock: true,
			source: {
				type: 'widget',
				model: 'publication_hosts',
				action: action,
			},
			options: options,
		},
		retries: 1, // one try only
		// the agent's own deadlines are shorter; covers a web-server reload (push_apis: above)
		timeout: ACTION_TIMEOUT_MS,
	});
	if (SHOW_DEBUG === true) {
		console.log(`publication_hosts ${action} api_response:`, api_response);
	}

	return api_response;
}; //end widget_request

/**
 * CONFIRM_ACTION
 * The operator's yes/no before an agent-changing action. A method (not an
 * inline confirm()) so the browser suite answers it without a native dialog.
 * @param {string} message
 * @returns {boolean}
 */
publication_hosts.prototype.confirm_action = function (message) {
	return window.confirm(message);
}; //end confirm_action

/**
 * SAVE_FILE
 * Hands a Blob to the browser as a download named `file_name` (the kit). A
 * method so the browser suite observes it without a real download.
 * @param {Blob} blob
 * @param {string} file_name
 * @returns {void}
 */
publication_hosts.prototype.save_file = function (blob, file_name) {
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = file_name;
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}; //end save_file

/**
 * RELOAD
 * Re-reads the widget value and repaints the body (after a successful action,
 * or the busy note's retry). A read that throws is kept as `read_error`, so the
 * view says so instead of repainting the previous value as if it were fresh.
 * @returns {Promise<void>}
 */
publication_hosts.prototype.reload = async function () {
	const self = this;

	try {
		self.value = await self.get_value();
	} catch (error) {
		console.error(error);
		self.read_error = error;
	}
	dd_request_idle_callback(() => {
		self.refresh({
			build_autoload: false, // value is already updated
			destroy: true,
		});
	});
}; //end reload

// @license-end

// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/

import {
	request_failed,
	response_data,
	response_extension,
} from '../../../../common/js/api_error.js';
import { handle_api_error } from '../../../../common/js/error_dispatch.js';
import { error_text } from '../../../../common/js/render_api_error.js';
import { ui } from '../../../../common/js/ui.js';
import { fact_row, section } from '../../update_code/js/render_update_status.js';
import { keep_form, release_form } from './form_keep.js';
import { serves_no_media } from './media_copy_view.js';
import { follow_push, follow_rules } from './push_wait.js';
import { release_kind_text, release_text } from './render_api_lockstep.js';

/**
 * RENDER_NEW_HOST
 * "New publication host" (root only): the drafts awaiting installation, their
 * kit, the sealed-package pairing, and the form that makes a draft
 * (engineering/PUBLICATION_HOST_SPEC.md §9.14; server:
 * src/core/area_maintenance/widgets/publication_host_setup.ts).
 *
 * Value (root's get_value only — another admin's payload has no `drafts` key):
 *   drafts_state : 'ok' | 'drafts_invalid'
 *   drafts       : Array<{name, created_at, draft, state:'awaiting'|'paired'|'unknown',
 *                  paired_as, kit:{name, instance, release, sha256, size,
 *                  built_at, file_name}|null,
 *                  install:{draft_file, steps:Array<{id, command}>|null, work_missing,
 *                  release:{version, dev, archive:{url, host, official}|null,
 *                  checked:Array<{host, outcome}>}}|null}> | null
 *
 * ONE MACHINE FIRST (spec §1.1): the form asks where the public website runs —
 * on THIS server (another vhost: the default, a socket listener, init pairs it
 * itself) or on another server (mTLS, the kit + the sealed package). An
 * awaiting one-machine draft shows the steps to run on this server (`install`,
 * built by the server: drafts.ts oneMachineInstall), each with its own Copy; its kit
 * stays available, folded. A PAIRED draft offers First use (docs step 10):
 * run_first_use chains the widget's own apply_rules → push_apis →
 * probe_public, each step's outcome shown as it lands.
 *
 * THE FORM SENDS A DRAFT, NEVER A CREDENTIAL, and the server judges it with the
 * publication agent's own rules; a refusal names its fields
 * (`error.details.fields`, comma-separated declaration paths) and each input
 * whose `data-field` is listed is marked. The pairing upload sends the package
 * (base64) and the passphrase in ONE request; the passphrase input is cleared
 * whatever the answer, and nothing is kept on the instance.
 * Every server string is set as TEXT.
 */

/** The draft form's inputs, by declaration path (the server's field names). */
export const DRAFT_FORM_FIELDS = Object.freeze([
	'name',
	'instance',
	'site.domain',
	'listen.kind',
	'listen.host',
	'listen.port',
	'web.server',
	'apis',
	'v1.user',
	'media.mode',
	'media.root',
	'layout',
	'site.home',
	'agent_user',
	'engine_group',
	'v2.user',
	'v2.unit',
	'databases.v2',
	'databases.v1',
]);

/**
 * READ_DRAFT_FORM
 * save_draft options from the form inputs (a map path → input): exactly the
 * draft keys the server reads — no engine_group on two machines, no listen
 * address on one, no v1 block on a v2-only draft, no media root for 'none',
 * and the database NAMES only when some are given (never an account or a
 * password: the form has no field for one).
 * @param {Object<string, HTMLInputElement|HTMLSelectElement>} inputs
 * @returns {{name: string, draft: Object}}
 */
export const read_draft_form = function (inputs) {
	const text = (path) => String(inputs[path]?.value ?? '').trim();
	const number = (path) => {
		const value = text(path);
		return /^\d{1,5}$/.test(value) ? Number(value) : value;
	};
	const two = text('listen.kind') === 'tls';
	const draft = {
		instance: text('instance'),
		layout: text('layout'),
		apis: text('apis'),
		listen: two
			? { kind: 'tls', host: text('listen.host'), port: number('listen.port') }
			: { kind: 'unix' },
		agent_user: text('agent_user'),
		web: { server: text('web.server') },
		site: { domain: text('site.domain') },
		media:
			text('media.mode') === 'none'
				? { mode: 'none' }
				: { mode: text('media.mode'), root: text('media.root') },
		// no port: v2 listens on its own unix socket (owner ruling 2026-12-16, RCZ-049)
		v2: { unit: text('v2.unit'), user: text('v2.user') },
	};
	// a custom site home exists only on the 'home' layout
	const home = text('site.home');
	if (home && draft.layout === 'home') draft.site.home = home;
	if (!two) draft.engine_group = text('engine_group');
	if (draft.apis === 'v1_and_v2') draft.v1 = { user: text('v1.user') };
	// the databases the public APIs read: names only, left out when none is given
	// (the guided install then asks for them)
	const databases = {};
	const v2_names = text('databases.v2')
		.split(',')
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	if (v2_names.length > 0) databases.v2 = v2_names;
	const v1_name = text('databases.v1');
	if (draft.apis === 'v1_and_v2' && v1_name) databases.v1 = v1_name;
	if (databases.v2 || databases.v1) draft.databases = databases;

	return { name: text('name'), draft: draft };
}; //end read_draft_form

/** The fields Propose sends (render_draft_form): its answer echoes them as the server read them. */
const PROPOSAL_INPUTS = Object.freeze(['site.domain', 'listen.kind', 'listen.host', 'apis']);

/**
 * FILL_DRAFT_FORM
 * The inputs from a proposal ({name, draft}) — the reverse of read_draft_form.
 * A proposal never overwrites the operator (C5 F2: a second Propose wiped every
 * typed value, Site home included): a field is filled only while it is EMPTY or
 * still holds what the panel itself put there (its value at creation, or the
 * previous proposal's — kept in `data-proposed`). A field the operator changed
 * is kept and named in the answer.
 * @returns {string[]} the paths kept because the operator typed them
 */
export const fill_draft_form = function (inputs, proposal) {
	const draft = proposal.draft || {};
	const kept = [];
	const set = (path, value) => {
		const input = inputs[path];
		if (!input) return;
		const next = value === undefined || value === null ? '' : String(value);
		const current = String(input.value ?? '');
		const panel_value = input.dataset.proposed ?? '';
		// the proposal's own inputs (domain, topology, address, APIs) come back as the
		// server read them: always shown so
		if (!PROPOSAL_INPUTS.includes(path) && current !== '' && current !== panel_value) {
			if (current !== next) kept.push(path);
			return;
		}
		input.value = next;
		// a select keeps its own value when the proposal names no option of it
		input.dataset.proposed = String(input.value ?? '');
	};
	set('name', proposal.name);
	set('instance', draft.instance);
	set('site.domain', draft.site?.domain);
	set('site.home', draft.site?.home);
	set('listen.kind', draft.listen?.kind);
	set('listen.host', draft.listen?.host);
	set('listen.port', draft.listen?.port);
	set('web.server', draft.web?.server);
	set('apis', draft.apis);
	set('v1.user', draft.v1?.user);
	set('media.mode', draft.media?.mode);
	set('media.root', draft.media?.root);
	set('layout', draft.layout);
	set('agent_user', draft.agent_user);
	set('engine_group', draft.engine_group);
	set('v2.user', draft.v2?.user);
	set('v2.unit', draft.v2?.unit);
	set('databases.v2', (draft.databases?.v2 || []).join(', '));
	set('databases.v1', draft.databases?.v1);

	return kept;
}; //end fill_draft_form

/**
 * MARK_FIELD_ERRORS
 * Marks every input the refusal names (details.fields), clears the others.
 * @returns {string[]} the fields marked
 */
export const mark_field_errors = function (inputs, api_error) {
	const named = String(api_error?.details?.fields || '')
		.split(',')
		.map((field) => field.trim())
		.filter((field) => field.length > 0);
	for (const [path, input] of Object.entries(inputs)) {
		const bad = named.includes(path);
		input.classList.toggle('field_error', bad);
		input.setAttribute('aria-invalid', bad ? 'true' : 'false');
	}
	return named;
}; //end mark_field_errors

/**
 * BYTES_TO_BASE64 / BASE64_TO_BYTES
 * Chunked, so a 1 MiB package never builds one giant argument list.
 */
export const bytes_to_base64 = function (bytes) {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
};
export const base64_to_bytes = function (text) {
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
};

/**
 * RENDER_NEW_HOST
 * The whole section: drafts (with their kit and pairing), then the form.
 * @param {Object} self - the widget instance
 * @param {Object} value - the widget value
 * @param {HTMLElement} body_response - the shared result console
 * @returns {HTMLElement}
 */
export const render_new_host = function (self, value, body_response) {
	const wrap = ui.create_dom_element({
		element_type: 'div',
		class_name: 'new_publication_host',
	});
	ui.create_dom_element({
		element_type: 'h3',
		class_name: 'new_host_title',
		text_content: get_label.publication_hosts_new_title || 'New publication host',
		parent: wrap,
	});
	// said BEFORE Propose and First use: which kind of Publication API release this work
	// system will push (a verified release, or an unreleased build of its own tree)
	const release_kind = value.api_lockstep ? value.api_lockstep.release_kind : null;
	if (release_kind) {
		ui.create_dom_element({
			element_type: 'div',
			class_name: `dd_note release_kind release_kind_${release_kind === 'unreleased' ? 'unreleased state_warning' : 'verified'}`,
			text_content: release_kind_text(release_kind),
			parent: wrap,
		});
	}

	if (value.drafts_state === 'drafts_invalid') {
		ui.create_dom_element({
			element_type: 'div',
			class_name: 'dd_note state_danger drafts_invalid',
			text_content:
				get_label.publication_hosts_drafts_invalid ||
				'The publication host drafts file is unreadable or invalid. Drafts are not shown until it is repaired or deleted.',
			parent: wrap,
		});
	} else {
		const drafts = Array.isArray(value.drafts) ? value.drafts : [];
		for (const row of drafts) {
			render_draft(self, row, wrap, body_response, release_kind);
		}
	}

	render_draft_form(self, wrap, body_response);

	return wrap;
}; //end render_new_host

/**
 * The draft's state line: paired (and as what), awaiting installation, or unknown — the host
 * registry could not be read, so whether it is paired is not known (P2-22).
 * @param {Object} row - one value.drafts[] entry
 * @returns {string}
 */
const draft_state_text = (row) => {
	if (row.state === 'paired') {
		return `${get_label.publication_hosts_draft_paired || 'Paired as'} ${row.paired_as}`;
	}
	if (row.state === 'unknown') {
		return (
			get_label.publication_hosts_draft_unknown ||
			'Unknown: the host registry could not be read, so whether this draft is paired is not known'
		);
	}
	return get_label.publication_hosts_draft_awaiting || 'Awaiting installation';
}; //end draft_state_text

/**
 * RENDER_DRAFT
 * One saved draft: what it declares, its state, its kit, and (awaiting) the
 * actions: build the kit, download it, pair from the sealed package (two
 * machines), remove.
 */
const render_draft = function (self, row, parent, body_response, release_kind = null) {
	const draft = row.draft || {};
	const card = ui.create_dom_element({
		element_type: 'div',
		class_name: 'publication_host_draft update_status',
		dataset: { name: row.name },
		parent: parent,
	});
	const facts = section(card, row.name);
	const listen = draft.listen || {};
	const two = listen.kind === 'tls';
	fact_row(
		facts,
		get_label.publication_hosts_draft_state || 'State',
		draft_state_text(row),
		false,
	);
	fact_row(facts, get_label.publication_hosts_draft_instance || 'Instance', draft.instance, true);
	fact_row(
		facts,
		get_label.publication_hosts_draft_domain || 'Site domain',
		draft.site?.domain,
		true,
	);
	if (draft.site?.home) {
		fact_row(
			facts,
			get_label.publication_hosts_draft_site_home_fact || 'Site home',
			draft.site.home,
			true,
		);
	}
	fact_row(
		facts,
		get_label.publication_hosts_draft_listen || 'Agent listens on',
		two
			? // an IPv6 host is bracketed so its port reads apart: [fd00:20::2]:8471
				`${String(listen.host).includes(':') ? `[${listen.host}]` : listen.host}:${listen.port}`
			: get_label.publication_hosts_draft_one_machine || 'a socket (this machine)',
		true,
	);
	fact_row(
		facts,
		get_label.publication_hosts_draft_apis || 'Publication APIs',
		draft.apis === 'v1_and_v2' ? 'v1 + v2' : 'v2',
		true,
	);
	const kit = row.kit;
	fact_row(
		facts,
		get_label.publication_hosts_kit_sha256 || 'Kit sha256',
		kit ? kit.sha256 : null,
		true,
	);
	if (kit) {
		fact_row(
			facts,
			get_label.publication_hosts_kit_release || 'Kit release',
			release_text(kit.release, kit.kind),
			true,
		);
	}

	// `unknown` (the host registry is unreadable) is NOT awaiting: no install advice, no kit
	// build — whether the draft is already paired cannot be known (P2-22)
	const awaiting = row.state === 'awaiting';
	// one machine, awaiting: the steps to run here are THE path; the kit folds under it
	const one_machine_install = !two && awaiting && row.install ? row.install : null;
	if (one_machine_install) {
		render_one_machine_install(one_machine_install, card);
	} else if (awaiting && row.install_unprepared) {
		install_warning(
			get_label.publication_hosts_install_unprepared ||
				'The install steps could not be prepared: the reason is in the server log. Reload the panel, or install from the kit.',
			card,
		);
	}

	const actions = ui.create_dom_element({
		element_type: 'div',
		class_name: 'host_actions',
		parent: card,
	});
	if (!awaiting && row.paired_as) {
		render_first_use_button(self, row.paired_as, actions, body_response, release_kind);
	}
	const kit_actions = one_machine_install ? kit_fold(card) : actions;

	const build_label = get_label.publication_hosts_build_kit || 'Build kit';
	const button_build = button(kit_actions, 'button_build_kit', build_label, !awaiting);
	button_build.addEventListener('click', async (e) => {
		e.stopPropagation();
		await run(self, {
			button: button_build,
			body_response: body_response,
			action: 'build_kit',
			options: { name: row.name },
			result_text: (api_response) => String(response_extension(api_response, 'msg') || ''),
			reload: true,
		});
	});

	const button_download = button(
		kit_actions,
		'button_download_kit',
		get_label.publication_hosts_download_kit || 'Download kit',
		!kit,
	);
	button_download.addEventListener('click', async (e) => {
		e.stopPropagation();
		await run(self, {
			button: button_download,
			body_response: body_response,
			action: 'download_kit',
			options: { name: row.name },
			result_text: (api_response) => save_kit(self, response_data(api_response)),
			reload: false,
		});
	});

	if (two && awaiting) {
		render_pair_form(self, row, card, body_response);
	}

	const remove_label = get_label.publication_hosts_remove_draft || 'Remove draft';
	const button_remove = button(actions, 'danger button_remove_draft', remove_label, false);
	button_remove.addEventListener('click', async (e) => {
		e.stopPropagation();
		await run(self, {
			button: button_remove,
			body_response: body_response,
			action: 'remove_draft',
			options: { name: row.name },
			result_text: (api_response) => {
				release_form(self, `pair:${row.name}`);
				return JSON.stringify(response_data(api_response) ?? null, null, 2);
			},
			confirm_text: `${get_label.sure || 'Are you sure?'}\n${remove_label}: ${row.name}`,
			reload: true,
		});
	});

	return card;
}; //end render_draft

/**
 * INSTALL_STEP_TEXT
 * What each step of the one-machine install says: its title and its note, by
 * the server's step id (one_machine_steps.ts OneMachineStepId).
 * @returns {Object<string, {title: string, note: string}>}
 */
const install_step_text = () => ({
	become_root: {
		title: get_label.publication_hosts_step_root || 'Become root',
		note:
			get_label.publication_hosts_step_root_note ||
			'Open a terminal on this server and run every step in it. If you are already root, skip this step.',
	},
	save_draft: {
		title: get_label.publication_hosts_step_draft || 'Save the configuration',
		note:
			get_label.publication_hosts_step_draft_note ||
			'It creates the configuration file of this publication host and prints nothing.',
	},
	download: {
		title: get_label.publication_hosts_step_download || 'Download Dédalo',
		note:
			get_label.publication_hosts_step_download_note ||
			'It downloads the same version this Dédalo runs, and its checksum. It can take several minutes.',
	},
	check: {
		title: get_label.publication_hosts_step_check || 'Check the download',
		note:
			get_label.publication_hosts_step_check_note ||
			'It must print the file name followed by OK. If it does not, stop and repeat the previous step. It also takes the installer out of the download.',
	},
	install: {
		title: get_label.publication_hosts_step_install || 'Install',
		note:
			get_label.publication_hosts_step_install_note ||
			'The installer asks some questions and shows its changes before it applies them. If it stops because something is missing, do what it says and run this step again. When it finishes, reload this panel: this draft shows as paired.',
	},
});

/**
 * RENDER_ONE_MACHINE_INSTALL
 * The steps an awaiting one-machine draft is installed with, on THIS server
 * (the server builds them: drafts.ts oneMachineInstall, one_machine_steps.ts).
 * Every command is complete — the version, its address and the paths are the
 * server's — shown as TEXT with its own Copy, which copies that command and
 * nothing else. No code server publishing the running version → no steps: the
 * card says so, with what each server answered. Pairing happens during the
 * install; the card then reads "Paired as".
 * @param {{release: Object, steps: Array<{id: string, command: string}>|null, work_missing: string|null}} install
 * @param {HTMLElement} card
 * @returns {HTMLElement}
 */
const render_one_machine_install = function (install, card) {
	const block = ui.create_dom_element({
		element_type: 'div',
		class_name: 'one_machine_install',
		parent: card,
	});
	ui.create_dom_element({
		element_type: 'h4',
		class_name: 'one_machine_install_title',
		text_content: get_label.publication_hosts_install_here || 'Install on this server',
		parent: block,
	});
	if (!install.steps) {
		render_release_missing(install.release, block);
		return block;
	}
	ui.create_dom_element({
		element_type: 'p',
		class_name: 'one_machine_install_note',
		text_content:
			get_label.publication_hosts_install_here_note ||
			'Run these steps in order. The host pairs itself during the install: no kit and no package are needed.',
		parent: block,
	});
	if (install.work_missing) {
		install_warning(
			`${
				get_label.publication_hosts_install_no_pairing ||
				'The host cannot pair itself: the installer prints the pairing command at the end.'
			} (${install.work_missing})`,
			block,
		);
	}
	const list = ui.create_dom_element({
		element_type: 'ol',
		class_name: 'install_steps',
		parent: block,
	});
	const texts = install_step_text();
	for (const step of install.steps) {
		render_install_step(step, texts[step.id], install.release, list);
	}

	return block;
}; //end render_one_machine_install

/**
 * RENDER_INSTALL_STEP
 * One step: title, note, the command and its Copy. The download names the
 * version, and says when its server is not an official one or its archive may
 * be newer than the running code (a developer build).
 * @param {{id: string, command: string}} step
 * @param {{title: string, note: string}|undefined} text
 * @param {Object} release
 * @param {HTMLElement} list
 */
const render_install_step = function (step, text, release, list) {
	const item = ui.create_dom_element({
		element_type: 'li',
		class_name: `install_step step_${step.id}`,
		parent: list,
	});
	// the number is text: the page resets list markers
	const title = `${list.children.length}. ${text ? text.title : step.id}`;
	ui.create_dom_element({
		element_type: 'h5',
		class_name: 'install_step_title',
		text_content: step.id === 'download' ? `${title} ${release.version}` : title,
		parent: item,
	});
	ui.create_dom_element({
		element_type: 'p',
		class_name: 'install_step_note dd_note',
		text_content: text ? text.note : '',
		parent: item,
	});
	if (step.id === 'download' && !release.archive.official) {
		install_warning(
			`${
				get_label.publication_hosts_step_other_server ||
				'This is not an official Dédalo server. Continue only if it belongs to your institution:'
			} ${release.archive.host}`,
			item,
		);
	}
	if (step.id === 'download' && release.dev) {
		install_warning(
			get_label.publication_hosts_step_dev_build ||
				'This Dédalo runs a developer build. The download can be newer than the installed code.',
			item,
		);
	}
	const pre = ui.create_dom_element({
		element_type: 'pre',
		class_name: 'install_step_command',
		text_content: step.command,
		parent: item,
	});
	const button_copy = button(item, 'button_copy_command', get_label.copy || 'Copy', false);
	button_copy.setAttribute('aria-label', `${get_label.copy || 'Copy'}: ${title}`);
	button_copy.addEventListener('click', async (e) => {
		e.stopPropagation();
		await copy_text(pre);
	});
}; //end render_install_step

/**
 * RENDER_RELEASE_MISSING
 * No configured code server publishes the running version: which version, and
 * what each server answered. Never a link that would fail.
 * @param {{version: string, checked: Array<{host: string, outcome: string}>}} release
 * @param {HTMLElement} parent
 */
const render_release_missing = function (release, parent) {
	const outcomes = {
		not_published: get_label.publication_hosts_server_not_published || 'does not publish it',
		refused: get_label.publication_hosts_server_refused || 'answered with an error',
		no_answer: get_label.publication_hosts_server_no_answer || 'did not answer',
		not_https: get_label.publication_hosts_server_not_https || 'is not reached over https',
	};
	const checked = release.checked
		.map((server) => `${server.host}: ${outcomes[server.outcome] || server.outcome}`)
		.join(' · ');
	install_warning(
		`${
			get_label.publication_hosts_release_missing ||
			'The steps cannot be shown: the version this Dédalo runs was not found on the configured code servers (CODE_SERVERS). Add a server that publishes it (beta7.dedalo.dev for a prerelease), or install from the kit below.'
		} ${release.version}${checked === '' ? '' : ` — ${checked}`}`,
		parent,
	);
}; //end render_release_missing

/** One warning line inside the install steps. */
const install_warning = function (text, parent) {
	return ui.create_dom_element({
		element_type: 'p',
		class_name: 'install_warning dd_note state_warning',
		text_content: text,
		parent: parent,
	});
}; //end install_warning

/**
 * COPY_TEXT
 * The node's text to the clipboard; where the browser refuses (no secure
 * context, no permission) the text is selected instead, for Ctrl+C.
 * @param {HTMLElement} node
 * @returns {Promise<boolean>} true when the clipboard took it
 */
export const copy_text = async function (node) {
	try {
		if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
			await navigator.clipboard.writeText(node.textContent);
			return true;
		}
	} catch (error) {
		console.warn('publication_hosts: clipboard refused, selecting the text instead', error);
	}
	const selection = window.getSelection();
	if (selection) {
		const range = document.createRange();
		range.selectNodeContents(node);
		selection.removeAllRanges();
		selection.addRange(range);
	}
	return false;
}; //end copy_text

/**
 * KIT_FOLD
 * One machine: the kit is the alternative, not the path — folded.
 * @param {HTMLElement} card
 * @returns {HTMLElement} the fold's action row
 */
const kit_fold = function (card) {
	const details = ui.create_dom_element({
		element_type: 'details',
		class_name: 'dd_fold kit_fold',
		parent: card,
	});
	ui.create_dom_element({
		element_type: 'summary',
		text_content: get_label.publication_hosts_kit_fold || 'Or install from a kit',
		parent: details,
	});
	return ui.create_dom_element({
		element_type: 'div',
		class_name: 'host_actions',
		parent: details,
	});
}; //end kit_fold

/**
 * FIRST_USE_STEPS
 * Docs step 10, in its order: the widget's OWN root-only actions, each its own
 * request. Chained here, not in one server action, because each is already
 * bounded below the server idle timeout (apply_rules and push_apis answer `running`
 * and go on detached — run_first_use then waits with the step's `follow`, push_wait.js):
 * three bounded requests cannot overrun it, one request holding all three could. `state` reads each answer (push_apis answers false when a
 * host×API failed; probe_public answers the probe's own verdict).
 * `not_applicable`: the step has nothing to do on this host, and is not asked for — a
 * host declared without media has no media rules, and the server would refuse.
 */
export const FIRST_USE_STEPS = Object.freeze([
	Object.freeze({
		action: 'apply_rules',
		label: () => get_label.publication_hosts_apply_rules || 'Apply media rules',
		not_applicable: (value, host_name) => (serves_no_media(value, host_name) ? no_media_text() : null),
		options: (host_name) => ({ name: host_name }),
		state: (api_response) =>
			response_extension(api_response, 'running') === true ? 'running' : 'ok',
		follow: follow_rules,
	}),
	Object.freeze({
		action: 'push_apis',
		label: () => get_label.publication_hosts_push_apis || 'Push API releases',
		options: (host_name) => ({ hosts: [host_name] }),
		state: (api_response) => {
			if (response_extension(api_response, 'running') === true) return 'running';
			return response_data(api_response) === true ? 'ok' : 'failed';
		},
		follow: follow_push,
	}),
	Object.freeze({
		action: 'probe_public',
		label: () => get_label.publication_hosts_probe_public || 'Probe public gate',
		options: (host_name) => ({ name: host_name }),
		state: (api_response) => {
			// no probe files chosen (every fresh host): the check is optional and its sentence
			// explains it — never a warning (the server says `set_up: false`)
			if (response_extension(api_response, 'set_up') === false) return 'not_set_up';
			const probe_state = response_data(api_response)?.state;
			return probe_state === 'ok' ? 'ok' : probe_state === 'failed' ? 'failed' : 'warning';
		},
	}),
]);

/** Why a host without media gets no media rules (the host card's button says the same). */
export const no_media_text = () =>
	get_label.publication_hosts_no_media_rules ||
	'This host serves no media: there are no media rules to apply.';

/** How a step's state reads in the console (the server's sentence follows it). */
const first_use_state_text = (state) =>
	({
		ok: get_label.publication_hosts_first_use_ok || 'OK',
		failed: get_label.publication_hosts_first_use_failed || 'Error',
		running: get_label.publication_hosts_first_use_running || 'Running',
		warning: get_label.publication_hosts_first_use_warning || 'Warning',
		not_set_up: get_label.publication_hosts_first_use_not_set_up || 'Not set up (optional)',
		not_run: get_label.publication_hosts_first_use_not_run || 'Not run',
		not_applicable: get_label.publication_hosts_first_use_not_applicable || 'Not applicable',
	})[state] || state;

/** The policy actions after which a later step cannot succeed (session gone, access refused). */
const FIRST_USE_STOPS = Object.freeze(['relogin', 'no_access_page']);

/**
 * RUN_FIRST_USE
 * One confirm, then FIRST_USE_STEPS in order, each outcome (its label, its
 * state, the server's sentence) shown as it lands. A failed step does not stop
 * the next — each proves something of its own, and the operator reads all
 * three — unless the session or the access is gone; the steps not run are
 * named. The panel reloads once at the end, so the host row shows each result.
 * @param {Object} self - the widget instance
 * @param {string} host_name - the paired host's registry name
 * @param {HTMLElement} body_response - the shared result console
 * @param {HTMLElement|null} button
 * @returns {Promise<Array<{action: string, state: string, text: string}>|null>} null when declined
 */
export const run_first_use = async function (
	self,
	host_name,
	body_response,
	button_node,
	release_kind = null,
) {
	const title = get_label.publication_hosts_first_use || 'First use';
	// the confirm names the kind of release First use pushes (never a silent unreleased build)
	const kind_line = release_kind ? `\n${release_kind_text(release_kind)}` : '';
	if (
		self.confirm_action(
			`${get_label.sure || 'Are you sure?'}\n${title}: ${host_name}${kind_line}`,
		) !== true
	) {
		return null;
	}
	const outcomes = [];
	const show = () => {
		const lines = outcomes.map(
			(o) =>
				`${first_use_state_text(o.state)} · ${o.label}${o.text ? `\n${o.text}` : ''}`,
		);
		self.last_outcome = `${host_name} · ${title}\n${lines.join('\n\n')}`;
		body_response.textContent = self.last_outcome;
	};
	if (button_node) button_node.classList.add('button_spinner');
	try {
		let stopped = false;
		for (const step of FIRST_USE_STEPS) {
			if (stopped) {
				outcomes.push({ action: step.action, label: step.label(), state: 'not_run', text: '' });
				continue;
			}
			const outcome = await first_use_step(self, step, host_name, body_response);
			outcomes.push(outcome);
			stopped = outcome.stop === true;
			show();
			// a step still running when its bounded answer came: wait for it HERE and show
			// its outcome in place (C8 S1 F2: "reload this panel" left the operator polling
			// by hand) — and the probe that follows then runs against the pushed release
			if (outcome.state === 'running') {
				const started = outcome.text;
				const ended = await step.follow(self, host_name, (text) => {
					outcome.text = `${started}\n${text}`;
					show();
				});
				outcome.state = ended.state;
				outcome.text = `${started}\n${ended.text}`;
				show();
			}
		}
		show();
	} finally {
		if (button_node) button_node.classList.remove('button_spinner');
	}
	await self.reload();

	return outcomes.map(({ action, state, text }) => ({ action, state, text }));
}; //end run_first_use

/**
 * FIRST_USE_STEP
 * One step: the request, its state, its text (a refusal: label AND sentence,
 * as `run` shows them). Never throws: a transport error is the step's outcome.
 * @returns {Promise<{action, label, state, text, stop?: boolean}>}
 */
const first_use_step = async function (self, step, host_name, body_response) {
	const label = step.label();
	const nothing_to_do = step.not_applicable?.(self.value, host_name) ?? null;
	if (nothing_to_do !== null) {
		return { action: step.action, label: label, state: 'not_applicable', text: nothing_to_do };
	}
	try {
		const api_response = await self.widget_request(step.action, step.options(host_name));
		if (request_failed(api_response)) {
			const api_error = api_response.error || {};
			const label_text = error_text(api_error);
			const sentence = typeof api_error.message === 'string' ? api_error.message : '';
			const handled = await handle_api_error(api_error, { wrapper: body_response });
			return {
				action: step.action,
				label: label,
				state: 'failed',
				text: sentence && sentence !== label_text ? `${label_text}\n${sentence}` : label_text,
				stop: FIRST_USE_STOPS.includes(handled?.action) && handled?.recovered !== true,
			};
		}
		return {
			action: step.action,
			label: label,
			state: step.state(api_response),
			text: String(response_extension(api_response, 'msg') || ''),
		};
	} catch (error) {
		console.error('publication_hosts first use step failed:', step.action, error);
		return { action: step.action, label: label, state: 'failed', text: error_text(error) };
	}
}; //end first_use_step

/**
 * RENDER_FIRST_USE_BUTTON
 * A paired draft (by pair_package, or by init on one machine): the one action
 * that runs docs step 10 against the host it is paired as.
 */
const render_first_use_button = function (self, host_name, parent, body_response, release_kind) {
	const node = button(
		parent,
		'button_apply button_first_use',
		get_label.publication_hosts_first_use || 'First use',
		false,
	);
	node.addEventListener('click', async (e) => {
		e.stopPropagation();
		await run_first_use(self, host_name, body_response, node, release_kind);
	});
	return node;
}; //end render_first_use_button

/**
 * SAVE_KIT
 * The downloaded kit becomes a file the browser saves, named as install.sh
 * expects; the console shows its sha256 (compare it on the publication host).
 * @returns {string} the console text
 */
const save_kit = function (self, data) {
	const bytes = base64_to_bytes(String(data?.kit_base64 || ''));
	const blob = new Blob([bytes], { type: 'application/gzip' });
	if (typeof self.save_file === 'function') {
		self.save_file(blob, data.file_name);
	}
	return `${data.file_name}\nsha256 ${data.sha256}\n\n${get_label.publication_hosts_kit_next || 'On the publication host, as root: sha256sum the kit (it must print the sha256 above), extract install.sh, then run sh install.sh <instance> --kit <file> --kit-sha256 <sha256>.'}`;
}; //end save_kit

/**
 * RENDER_PAIR_FORM
 * Two machines: the sealed package provision init wrote + its passphrase.
 * The server binds it to THIS draft (instance + address) and proves it live
 * before anything is stored; nothing here takes an address.
 */
const render_pair_form = function (self, row, card, body_response) {
	const details = ui.create_dom_element({
		element_type: 'details',
		class_name: 'dd_fold host_edit pair_package',
		parent: card,
	});
	ui.create_dom_element({
		element_type: 'summary',
		text_content: get_label.publication_hosts_pair_package || 'Pair from the sealed package',
		parent: details,
	});
	const fields = ui.create_dom_element({
		element_type: 'div',
		class_name: 'host_edit_fields',
		parent: details,
	});
	const file_label = ui.create_dom_element({
		element_type: 'label',
		class_name: 'host_field',
		parent: fields,
	});
	ui.create_dom_element({
		element_type: 'span',
		class_name: 'host_field_label',
		text_content: get_label.publication_hosts_pair_package_file || 'Pairing package (.pairing)',
		parent: file_label,
	});
	const file_input = ui.create_dom_element({
		element_type: 'input',
		type: 'file',
		name: 'pairing_package',
		parent: file_label,
	});
	file_input.accept = '.pairing';
	const pass_label = ui.create_dom_element({
		element_type: 'label',
		class_name: 'host_field',
		parent: fields,
	});
	ui.create_dom_element({
		element_type: 'span',
		class_name: 'host_field_label',
		text_content: get_label.publication_hosts_pair_passphrase || 'One-time passphrase',
		parent: pass_label,
	});
	const pass_input = ui.create_dom_element({
		element_type: 'input',
		type: 'password',
		name: 'pairing_passphrase',
		parent: pass_label,
	});
	pass_input.autocomplete = 'off';
	keep_form(self, `pair:${row.name}`, details, { package: file_input, passphrase: pass_input });

	const pair_label = get_label.publication_hosts_pair || 'Pair';
	const button_pair = button(fields, 'button_apply button_pair_package', pair_label, false);
	button_pair.addEventListener('click', async (e) => {
		e.stopPropagation();
		const file = file_input.files && file_input.files[0];
		const passphrase = pass_input.value;
		// the passphrase leaves the page in this one request and nowhere else (the debug
		// request line redacts it: data_manager.js debug_redacted (every options value))
		pass_input.value = '';
		if (!file || passphrase.trim() === '') {
			body_response.textContent =
				get_label.publication_hosts_pair_missing ||
				'Choose the package file and type its passphrase.';
			return;
		}
		const bytes = new Uint8Array(await file.arrayBuffer());
		await run(self, {
			button: button_pair,
			body_response: body_response,
			action: 'pair_package',
			options: { name: row.name, package_base64: bytes_to_base64(bytes), passphrase: passphrase },
			heading: `${row.name} · pair_package\n`,
			result_text: (api_response) => {
				release_form(self, `pair:${row.name}`);
				return String(response_extension(api_response, 'msg') || '');
			},
			confirm_text: `${get_label.sure || 'Are you sure?'}\n${pair_label}: ${row.name}`,
			reload: true,
		});
	});

	return details;
}; //end render_pair_form

/**
 * RENDER_DRAFT_FORM
 * Domain + machines + APIs → Propose (the server's proposals) → every field
 * editable → Save draft. Root only (the whole section is).
 */
const render_draft_form = function (self, parent, body_response) {
	const details = ui.create_dom_element({
		element_type: 'details',
		class_name: 'dd_fold host_edit new_host_form',
		parent: parent,
	});
	ui.create_dom_element({
		element_type: 'summary',
		text_content: get_label.publication_hosts_new_draft || 'Create a draft',
		parent: details,
	});
	const fields = ui.create_dom_element({
		element_type: 'div',
		class_name: 'host_edit_fields',
		parent: details,
	});

	const inputs = {};
	const text_field = (path, label_text, help_text) => {
		inputs[path] = labelled(fields, path, label_text, 'input', help_text);
	};
	const select_field = (path, label_text, options, help_text) => {
		const select = labelled(fields, path, label_text, 'select', help_text);
		for (const [option_value, option_text] of options) {
			const option = ui.create_dom_element({
				element_type: 'option',
				text_content: option_text,
				parent: select,
			});
			option.value = option_value;
		}
		inputs[path] = select;
	};

	text_field('site.domain', get_label.publication_hosts_draft_domain || 'Site domain');
	// asked by what the operator knows — where the website runs — not by topology jargon;
	// THIS server (another vhost) is the first option, so the default (spec §1.1)
	select_field(
		'listen.kind',
		get_label.publication_hosts_draft_machines || 'Where the public website runs',
		[
			['unix', get_label.publication_hosts_draft_machines_one || 'On this server (another vhost)'],
			[
				'tls',
				get_label.publication_hosts_draft_machines_two ||
					'On another server (mTLS over a private network)',
			],
		],
	);
	text_field(
		'listen.host',
		get_label.publication_hosts_draft_listen_host ||
			'Private IPv4/IPv6 address of the publication host',
	);
	select_field('apis', get_label.publication_hosts_draft_apis || 'Publication APIs', [
		['v2_only', get_label.publication_hosts_draft_apis_v2 || 'v2 only (recommended, no PHP)'],
		['v1_and_v2', get_label.publication_hosts_draft_apis_v1 || 'v1 and v2 (a v6-era website)'],
	]);

	const button_propose = button(
		fields,
		'button_propose_draft',
		get_label.publication_hosts_propose || 'Propose',
		false,
	);

	text_field('name', get_label.publication_hosts_draft_name || 'Host name (in this panel)');
	text_field('instance', get_label.publication_hosts_draft_instance || 'Instance');
	// what the choice MEANS, under it (C8 S3 F2: two bare paths said nothing of the consequence);
	// Propose sets it from how this server's own Dédalo is installed (drafts.ts proposedLayout)
	select_field(
		'layout',
		get_label.publication_hosts_draft_layout || 'Layout',
		[
			['home', get_label.publication_hosts_draft_layout_home || '/home/<domain> (the site home)'],
			['system', get_label.publication_hosts_draft_layout_system || '/opt and /srv'],
		],
		get_label.publication_hosts_draft_layout_help ||
			"Where the agent, its Bun and its data go on the publication server. Site home: inside the website's own directory (/home/<domain>, or where its virtual host serves from); the guided install then gives that directory to root, and asks before it does. /opt and /srv: in the system directories, beside a Dédalo set up by its installer; the website's directory is not touched. Propose picks /opt and /srv when this server's own Dédalo is installed that way.",
	);
	text_field(
		'site.home',
		get_label.publication_hosts_draft_site_home ||
			"Site home (empty = where the site's vhost serves it from, else /home/<domain>)",
	);
	inputs['site.home'].placeholder = '/home/<domain>';
	text_field('listen.port', get_label.publication_hosts_draft_listen_port || 'Agent port');
	select_field('web.server', get_label.publication_hosts_draft_web_server || 'Web server', [
		['apache', get_label.publication_hosts_draft_web_apache || 'Apache'],
		['nginx', get_label.publication_hosts_draft_web_nginx || 'nginx'],
	]);
	select_field('media.mode', get_label.publication_hosts_draft_media_mode || 'Media', [
		[
			'shared',
			get_label.publication_hosts_draft_media_shared ||
				"shared (a read-only mount of this server's media)",
		],
		[
			'copy',
			get_label.publication_hosts_draft_media_copy ||
				'copy (the published media, copied to the host)',
		],
		['none', get_label.publication_hosts_draft_media_none || 'none'],
	]);
	text_field(
		'media.root',
		get_label.publication_hosts_draft_media_root || 'Media directory on the publication host',
	);
	text_field('agent_user', get_label.publication_hosts_draft_agent_user || 'Agent account');
	// named for what it is FOR, with its help under the field: the proposed value is a group
	// of its own (<account>_pubagent), never the account's own group — that one is shared
	// with the web server, and the guided install refuses it
	text_field(
		'engine_group',
		get_label.publication_hosts_draft_engine_group ||
			"Group for the publication agent's socket (only the Dédalo account)",
		get_label.publication_hosts_draft_engine_group_help ||
			"Keep the proposed name: the guided install creates this group and puts only the account that runs Dédalo in it. Do not use that account's own group: the web server is in it.",
	);
	text_field('v1.user', get_label.publication_hosts_draft_v1_user || 'v1 pool account');
	text_field('v2.user', get_label.publication_hosts_draft_v2_user || 'v2 account');
	text_field('v2.unit', get_label.publication_hosts_draft_v2_unit || 'v2 service');
	// NAMES only, proposed from what this installation publishes to. No field asks for a
	// database account or password: the guided install CREATES a read-only one on the host
	// (owner decision 2026-11-30; it asks for one only where it cannot create it, and says why)
	text_field(
		'databases.v2',
		get_label.publication_hosts_draft_databases_v2 ||
			'Databases the public API v2 reads (names, separated by commas)',
		get_label.publication_hosts_draft_databases_help ||
			'Names only. Propose fills in the MariaDB databases this Dédalo publishes to: keep the ones this website serves. Leave it empty and the guided install asks for the names. No account or password goes here: the guided install creates, on the publication server, a read-only account of its own, never the one Dédalo uses.',
	);
	text_field(
		'databases.v1',
		get_label.publication_hosts_draft_databases_v1 || 'Database the public API v1 reads by default',
	);

	// what the panel itself put in each field (fill_draft_form): a select's first
	// option, an empty text field — anything else was typed by the operator
	for (const input of Object.values(inputs)) {
		input.dataset.proposed = String(input.value ?? '');
	}

	const sync_visibility = () => {
		const two = inputs['listen.kind'].value === 'tls';
		const v1 = inputs.apis.value === 'v1_and_v2';
		show(inputs['listen.host'], two);
		show(inputs['listen.port'], two);
		show(inputs.engine_group, !two);
		show(inputs['v1.user'], v1);
		show(inputs['databases.v1'], v1);
		show(inputs['media.root'], inputs['media.mode'].value !== 'none');
		// a custom home only on the 'home' layout
		const home_layout = inputs.layout.value === 'home';
		show(inputs['site.home'], home_layout);
		inputs['site.home'].disabled = !home_layout;
	};
	for (const path of ['listen.kind', 'apis', 'media.mode', 'layout']) {
		inputs[path].addEventListener('change', sync_visibility);
	}
	keep_form(self, 'draft', details, inputs);
	sync_visibility();

	button_propose.addEventListener('click', async (e) => {
		e.stopPropagation();
		await run(self, {
			button: button_propose,
			body_response: body_response,
			action: 'propose_draft',
			options: {
				domain: inputs['site.domain'].value.trim(),
				machines: inputs['listen.kind'].value === 'tls' ? 'two' : 'one',
				listen_host: inputs['listen.host'].value.trim(),
				apis: inputs.apis.value,
			},
			heading: 'propose_draft\n',
			on_error: (api_error) => mark_field_errors(inputs, api_error),
			result_text: (api_response) => {
				const proposal = response_data(api_response) || {};
				const kept = fill_draft_form(inputs, proposal);
				sync_visibility();
				const proposed =
					get_label.publication_hosts_proposed ||
					'Proposed. Review every field, then save the draft.';
				const lines = [proposed, target_databases_line(proposal)];
				if (kept.length > 0) {
					lines.push(
						`${get_label.publication_hosts_proposed_kept || 'Kept what you typed in'}: ${kept.join(', ')}`,
					);
				}
				return lines.join('\n');
			},
			reload: false,
		});
	});

	const button_save = button(
		fields,
		'button_apply button_save_draft',
		get_label.publication_hosts_save_draft || 'Save draft',
		false,
	);
	button_save.addEventListener('click', async (e) => {
		e.stopPropagation();
		const { name, draft } = read_draft_form(inputs);
		mark_field_errors(inputs, null);
		await run(self, {
			button: button_save,
			body_response: body_response,
			action: 'save_draft',
			options: { name: name, draft: draft },
			heading: `${name} · save_draft\n`,
			result_text: (api_response) => {
				release_form(self, 'draft');
				return String(response_extension(api_response, 'msg') || '');
			},
			on_error: (api_error) => mark_field_errors(inputs, api_error),
			reload: true,
		});
	});

	return details;
}; //end render_draft_form

/**
 * TARGET_DATABASES_LINE
 * What the proposal says about the databases: the MariaDB databases this
 * installation publishes to (so the operator can tell which apply to this
 * website); publishing nowhere yet, the NEW name proposed (new_database); or that
 * there is none and the guided install will ask.
 * @param {{target_databases?: string[], new_database?: string|null}} proposal
 * @returns {string}
 */
export const target_databases_line = function (proposal) {
	const known = Array.isArray(proposal?.target_databases) ? proposal.target_databases : [];
	// C11 S4: publishing nowhere yet, the draft proposes a NEW name, as the guided install does
	const fresh = typeof proposal?.new_database === 'string' && proposal.new_database !== '' ? proposal.new_database : null;
	if (known.length === 0 && fresh !== null) {
		return `${
			get_label.publication_hosts_proposed_databases_new ||
			'This Dédalo publishes to no MariaDB database yet. Proposed, as the guided install proposes it, a new database (the publication server creates it empty; Dédalo fills it once it publishes to a database of that name)'
		}: ${fresh}`;
	}
	if (known.length === 0) {
		return (
			get_label.publication_hosts_proposed_databases_none ||
			'This Dédalo publishes to no MariaDB database yet: the database fields stay empty, and the guided install asks for the names.'
		);
	}
	return `${get_label.publication_hosts_proposed_databases || 'This Dédalo publishes to these MariaDB databases'}: ${known.join(', ')}`;
}; //end target_databases_line

const show = (input, visible) => {
	const label = input.closest('label');
	if (label) label.hidden = !visible;
};

/**
 * LABELLED
 * A labelled input or select (the label wraps it: named by construction),
 * carrying its declaration path in data-field.
 */
const labelled = function (parent, path, label_text, element_type, help_text) {
	const label_node = ui.create_dom_element({
		element_type: 'label',
		class_name: 'host_field',
		parent: parent,
	});
	ui.create_dom_element({
		element_type: 'span',
		class_name: 'host_field_label',
		text_content: label_text,
		parent: label_node,
	});
	const input = ui.create_dom_element({
		element_type: element_type,
		name: path,
		dataset: { field: path },
		parent: label_node,
	});
	if (element_type === 'input') input.type = 'text';
	// what the field is for, under it (inside the label: hidden with the field)
	if (help_text) {
		ui.create_dom_element({
			element_type: 'span',
			class_name: 'host_field_label host_field_help',
			text_content: help_text,
			parent: label_node,
		});
	}

	return input;
}; //end labelled

const button = function (parent, class_name, text, disabled) {
	const node = ui.create_dom_element({
		element_type: 'button',
		class_name: 'light ' + class_name,
		text_content: text,
		parent: parent,
	});
	node.disabled = disabled === true;
	return node;
};

/**
 * RUN
 * The section's action path (the card actions' run_action, plus an on_error
 * hook for the field marks): confirm → spinner → request → outcome as TEXT →
 * reload on success. A refusal shows its label AND its sentence (the server's
 * deliberate, field-by-field text).
 * @returns {Promise<boolean>}
 */
const run = async function (self, spec) {
	if (spec.confirm_text && self.confirm_action(spec.confirm_text) !== true) {
		return false;
	}
	const heading = spec.heading || `${spec.options.name} · ${spec.action}\n`;
	const out = (text) => {
		self.last_outcome = heading + text;
		spec.body_response.textContent = self.last_outcome;
	};
	spec.button.classList.add('button_spinner');
	try {
		const api_response = await self.widget_request(spec.action, spec.options);
		if (request_failed(api_response)) {
			const api_error = api_response.error || {};
			const label_text = error_text(api_error);
			const sentence = typeof api_error.message === 'string' ? api_error.message : '';
			out(sentence && sentence !== label_text ? `${label_text}\n${sentence}` : label_text);
			if (typeof spec.on_error === 'function') spec.on_error(api_error);
			await handle_api_error(api_error, { wrapper: spec.body_response });
			return false;
		}
		out(
			typeof spec.result_text === 'function'
				? spec.result_text(api_response)
				: JSON.stringify(response_data(api_response) ?? null, null, 2),
		);
		if (spec.reload === true) {
			await self.reload();
		}
		return true;
	} catch (error) {
		console.error('publication_hosts action failed:', spec.action, error);
		out(error_text(error));
		return false;
	} finally {
		spec.button.classList.remove('button_spinner');
	}
}; //end run

// @license-end

// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, afterEach, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_PUBLICATION_HOST_SETUP
 * "New publication host" in the publication_hosts widget (render_new_host.js;
 * server: src/core/area_maintenance/widgets/publication_host_setup.ts).
 *
 * What it pins:
 *  - the section renders for ROOT only and only when the value carries
 *    drafts_state (the server sends drafts to root alone); a corrupt drafts
 *    file is a LOUD note, never an empty list;
 *  - each draft card shows its state (awaiting / paired as), its listener,
 *    its kit sha256; Build kit, Download kit (disabled until a kit exists),
 *    Remove draft (confirm-gated); the pairing upload exists only for an
 *    awaiting TWO-machine draft and takes no address;
 *  - Propose fills the form from the server's proposal; Save sends EXACTLY
 *    the draft keys (no engine group on two machines, no v1 block on v2-only,
 *    no address on one machine); a refusal marks the inputs its
 *    details.fields names and shows the label AND the sentence;
 *  - the pairing upload sends the package as base64 + the passphrase in one
 *    request and clears the passphrase input whatever the answer;
 *  - Download hands the decoded kit bytes to save_file under the kit's name
 *    and shows its sha256.
 *
 *  - ONE MACHINE FIRST (spec §1.1): the topology question is asked by where
 *    the public website runs, THIS server (another vhost) being the default;
 *    an awaiting one-machine draft shows the server's install steps as TEXT
 *    (copyable) with the kit folded under it; a two-machine draft keeps the
 *    kit + package path unfolded;
 *  - FIRST USE (docs step 10): a paired draft offers one action that chains
 *    apply_rules → push_apis (that one host) → probe_public, confirm-gated,
 *    each step's outcome shown, a failed step not stopping the next, one
 *    reload at the end.
 *
 * Backend-free: widget_request / confirm_action / reload / save_file are
 * replaced on the INSTANCE.
 */

import { publication_hosts } from '../../../core/area_maintenance/widgets/publication_hosts/js/publication_hosts.js';
import {
	base64_to_bytes,
	bytes_to_base64,
	FIRST_USE_STEPS,
	read_draft_form,
	run_first_use,
} from '../../../core/area_maintenance/widgets/publication_hosts/js/render_new_host.js';
import { ApiError } from '../../../core/common/js/api_error.js';
import { debug_redacted } from '../../../core/common/js/data_manager.js';

const container = document.getElementById('content');
const mounted = [];
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

const DRAFT = Object.freeze({
	instance: 'museum_org',
	layout: 'home',
	apis: 'v2_only',
	listen: { kind: 'tls', host: '10.20.0.2', port: 8471 },
	agent_user: 'museum_org_agent',
	web: { server: 'apache' },
	site: { domain: 'museum.org' },
	media: { mode: 'copy', root: '/srv/pub/museum_org' },
	v2: { unit: 'dedalo-publication-api-v2-museum_org', user: 'museum_org_v2' },
});

const draft_row = (overrides = {}) =>
	Object.assign(
		{
			name: 'museum_org',
			created_at: '2026-10-09T00:00:00.000Z',
			draft: DRAFT,
			state: 'awaiting',
			paired_as: null,
			kit: null,
			install: null,
			install_unprepared: false,
		},
		overrides,
	);

const ONE_MACHINE_DRAFT = Object.freeze(
	Object.assign({}, DRAFT, {
		listen: { kind: 'unix' },
		engine_group: 'dedalo',
		media: { mode: 'shared', root: '/srv/dedalo/media' },
	}),
);

/**
 * Run `fn` with `navigator.clipboard` replaced by `stub` (an own property shadowing the
 * prototype getter), restored afterwards whatever happens — so the copy button's two
 * branches each have an outcome the test can see.
 */
const with_clipboard = async function (stub, fn) {
	const own = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
	Object.defineProperty(navigator, 'clipboard', { configurable: true, value: stub });
	try {
		await fn();
	} finally {
		if (own) Object.defineProperty(navigator, 'clipboard', own);
		else Reflect.deleteProperty(navigator, 'clipboard');
	}
};

const INSTALL_STEPS = [
	{ id: 'become_root', command: 'sudo -i' },
	{
		id: 'save_draft',
		command:
			"(umask 077 && cat > /root/museum_org.draft.json) <<'DEDALO_PUBLICATION_HOST_DRAFT'\n{\"instance\": \"<script>x</script>\"}\nDEDALO_PUBLICATION_HOST_DRAFT\n",
	},
	{ id: 'download', command: 'cd /root && curl -fO https://beta7.dedalo.dev/x/7.0.0-rc.1.zip' },
	{ id: 'check', command: 'cd /root && sha256sum -c 7.0.0-rc.1.zip.sha256' },
	{ id: 'install', command: 'sh /root/dedalo-install.sh -- --publication-host museum_org' },
];
const release_of = (overrides = {}) =>
	Object.assign(
		{
			version: '7.0.0-rc.1',
			dev: false,
			archive: {
				url: 'https://beta7.dedalo.dev/x/7.0.0-rc.1.zip',
				host: 'beta7.dedalo.dev',
				official: true,
			},
			checked: [{ host: 'beta7.dedalo.dev', outcome: 'published' }],
		},
		overrides,
	);
const install_of = (overrides = {}) =>
	Object.assign(
		{
			draft_file: '/root/museum_org.draft.json',
			release: release_of(),
			steps: INSTALL_STEPS,
			work_missing: null,
		},
		overrides,
	);
const one_machine_row = (overrides = {}) =>
	draft_row(
		Object.assign(
			{
				draft: ONE_MACHINE_DRAFT,
				install: install_of(),
			},
			overrides,
		),
	);

const value = (drafts, extra = {}) =>
	Object.assign(
		{
			registry: { state: 'ok', reason: null },
			registry_path: '/srv/dedalo/private/publication_hosts.json',
			engine_qualities: [],
			is_root: true,
			hosts: [],
			drafts_state: 'ok',
			drafts: drafts,
		},
		extra,
	);

const build_widget = (widget_value) => {
	const self = new publication_hosts();
	self.id = 'publication_hosts';
	self.value = widget_value;
	self.caller = null;
	self.events_tokens = [];
	self.calls = [];
	self.reloads = 0;
	self.confirms = [];
	self.saved = [];
	self.next_response = { ok: true, data: null, msg: 'OK.' };
	self.confirm_action = (message) => {
		self.confirms.push(message);
		return true;
	};
	self.reload = async () => {
		self.reloads++;
	};
	self.save_file = (blob, name) => {
		self.saved.push({ blob, name });
	};
	self.widget_request = async (action, options) => {
		self.calls.push({ action: action, options: options });
		return typeof self.next_response === 'function'
			? self.next_response(action, options)
			: self.next_response;
	};
	return self;
};

const mount = async (self) => {
	const content_data = await self.list({ render_level: 'content' });
	container.appendChild(content_data);
	mounted.push(content_data);
	return content_data;
};

const inputs_of = (content) => {
	const inputs = {};
	for (const node of content.querySelectorAll('.new_host_form [data-field]')) {
		inputs[node.dataset.field] = node;
	}
	return inputs;
};

describe('PUBLICATION HOST SETUP (New publication host)', function () {
	this.timeout(10000);

	afterEach(() => {
		while (mounted.length) {
			mounted.pop().remove();
		}
	});

	it('renders for root only, and only when the server sent drafts', async () => {
		const root = await mount(build_widget(value([])));
		assert.ok(root.querySelector('.new_publication_host'), 'root sees the section');
		const admin = await mount(build_widget(value([], { is_root: false })));
		assert.isNull(admin.querySelector('.new_publication_host'), 'a non-root admin sees none');
		// an older server: the value carries no drafts_state key at all
		const { drafts_state: _absent, ...older_value } = value([]);
		const none = await mount(build_widget(older_value));
		assert.isNull(none.querySelector('.new_publication_host'), 'no drafts_state, no section');
	});

	it('a corrupt drafts file is a loud note, never an empty list', async () => {
		const content = await mount(build_widget(value(null, { drafts_state: 'drafts_invalid' })));
		const note = content.querySelector('.drafts_invalid');
		assert.ok(note, 'the note renders');
		assert.isTrue(note.classList.contains('state_danger'));
		assert.strictEqual(content.querySelectorAll('.publication_host_draft').length, 0);
	});

	it('a draft card: state, listener, kit sha; download disabled until a kit exists; pairing only for an awaiting two-machine draft', async () => {
		const content = await mount(build_widget(value([draft_row()])));
		const card = content.querySelector('.publication_host_draft');
		assert.ok(card);
		assert.include(card.textContent, '10.20.0.2:8471');
		assert.isTrue(card.querySelector('.button_download_kit').disabled, 'no kit, no download');
		assert.isFalse(card.querySelector('.button_build_kit').disabled);
		assert.ok(card.querySelector('.pair_package input[type="file"]'), 'the package input');
		assert.strictEqual(
			card.querySelector('.pair_package input[name="pairing_passphrase"]').type,
			'password',
		);
		assert.isNull(
			card.querySelector('.pair_package input[name*="address"], .pair_package input[name*="host"]'),
			'no address input',
		);

		const sha = 'c'.repeat(64);
		const built = await mount(
			build_widget(
				value([
					draft_row({
						kit: { sha256: sha, release: '7.0.1_abcdef0', file_name: 'k.tar.gz', size: 3 },
					}),
				]),
			),
		);
		assert.include(
			built.querySelector('.publication_host_draft').textContent,
			sha,
			'the kit sha256 is shown',
		);
		assert.isFalse(built.querySelector('.button_download_kit').disabled);

		const one = await mount(
			build_widget(
				value([
					draft_row({
						draft: Object.assign({}, DRAFT, { listen: { kind: 'unix' }, engine_group: 'dedalo' }),
					}),
				]),
			),
		);
		assert.isNull(
			one.querySelector('.pair_package'),
			'a one-machine draft pairs itself during init',
		);
		const paired = await mount(
			build_widget(value([draft_row({ state: 'paired', paired_as: 'museum_org' })])),
		);
		assert.isNull(paired.querySelector('.pair_package'), 'a paired draft has no upload');
		assert.isTrue(paired.querySelector('.button_build_kit').disabled);
	});

	it('steps that could not be prepared: the card says so and keeps the kit; any other draft says nothing', async () => {
		for (const unprepared of [true, false]) {
			const content = await mount(
				build_widget(value([one_machine_row({ install: null, install_unprepared: unprepared })])),
			);
			assert.strictEqual(
				content.querySelectorAll('.install_warning').length,
				unprepared ? 1 : 0,
			);
			assert.isNull(content.querySelector('.one_machine_install'));
			assert.isFalse(content.querySelector('.button_build_kit').disabled);
		}
	});

	// P2-22 (WC-2026-12-20-publication-host-unknown-states): an unreadable host registry makes
	// every draft UNKNOWN — the card says so and offers nothing that assumes it is awaiting
	it('an unknown draft (unreadable registry): no pairing, no kit build, no install advice; the state says unknown', async () => {
		// the floor: the same two-machine draft, awaiting, does offer them
		const awaiting = await mount(build_widget(value([draft_row()])));
		assert.ok(awaiting.querySelector('.pair_package'), 'awaiting: the pair form');
		assert.isFalse(awaiting.querySelector('.button_build_kit').disabled, 'awaiting: kit build');

		const unknown = await mount(
			build_widget(value([draft_row({ state: 'unknown', paired_as: null, install: null })])),
		);
		const card = unknown.querySelector('.publication_host_draft');
		assert.ok(card, 'the card renders');
		assert.include(
			card.textContent,
			(window.get_label || {}).publication_hosts_draft_unknown || 'Unknown',
			'the state says unknown',
		);
		assert.notInclude(
			card.textContent,
			(window.get_label || {}).publication_hosts_draft_awaiting || 'Awaiting installation',
			'never awaiting',
		);
		assert.isNull(card.querySelector('.pair_package'), 'no pair form');
		assert.isTrue(card.querySelector('.button_build_kit').disabled, 'no kit build');
		assert.isNull(card.querySelector('.one_machine'), 'no install block');
	});

	it('Propose fills the form; Save sends exactly the draft keys', async () => {
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		inputs['site.domain'].value = 'museum.org';
		inputs['listen.kind'].value = 'tls';
		inputs['listen.kind'].dispatchEvent(new Event('change'));
		inputs['listen.host'].value = '10.20.0.2';
		self.next_response = { ok: true, data: { name: 'museum_org', draft: DRAFT } };
		content.querySelector('.button_propose_draft').click();
		await settle();
		assert.deepEqual(self.calls[0], {
			action: 'propose_draft',
			options: { domain: 'museum.org', machines: 'two', listen_host: '10.20.0.2', apis: 'v2_only' },
		});
		assert.strictEqual(inputs.instance.value, 'museum_org');
		assert.isUndefined(inputs['v2.port'], 'no v2 port field: v2 listens on a unix socket (RCZ-049)');
		assert.strictEqual(inputs['media.root'].value, '/srv/pub/museum_org');

		self.next_response = { ok: true, data: { name: 'museum_org' }, msg: 'OK. Draft saved.' };
		content.querySelector('.button_save_draft').click();
		await settle();
		const save = self.calls[1];
		assert.strictEqual(save.action, 'save_draft');
		assert.deepEqual(
			save.options,
			{ name: 'museum_org', draft: DRAFT },
			'the draft round-trips: two machines carry no engine group, v2-only no v1',
		);
		assert.strictEqual(self.reloads, 1);
	});

	it('C5 F2: a second Propose keeps what the operator typed (Site home included) and names it; refreshes only its own proposals', async () => {
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		inputs['site.domain'].value = 'museum.org';
		self.next_response = { ok: true, data: { name: 'museum_org', draft: ONE_MACHINE_DRAFT } };
		content.querySelector('.button_propose_draft').click();
		await settle();
		assert.strictEqual(inputs.instance.value, 'museum_org');
		// the operator types
		inputs.name.value = 'museo_web';
		inputs['site.home'].value = '/home/www/vhosts/museum.org';
		inputs['web.server'].value = 'nginx';
		// Propose again, for another domain
		inputs['site.domain'].value = 'archive.org';
		const archive = Object.assign({}, ONE_MACHINE_DRAFT, {
			instance: 'archive_org',
			agent_user: 'archive_org_agent',
			site: { domain: 'archive.org' },
		});
		self.next_response = { ok: true, data: { name: 'archive_org', draft: archive } };
		content.querySelector('.button_propose_draft').click();
		await settle();
		assert.strictEqual(inputs.name.value, 'museo_web', 'typed: kept');
		assert.strictEqual(inputs['site.home'].value, '/home/www/vhosts/museum.org', 'typed: kept');
		assert.strictEqual(inputs['web.server'].value, 'nginx', 'chosen: kept');
		assert.strictEqual(inputs.instance.value, 'archive_org', "the panel's own proposal: refreshed");
		assert.strictEqual(inputs.agent_user.value, 'archive_org_agent');
		assert.strictEqual(inputs['site.domain'].value, 'archive.org');
		const console_text = content.querySelector('.body_response').textContent;
		assert.include(console_text, 'name');
		assert.include(console_text, 'site.home', 'the answer names what it kept');
	});

	it('C5 F2: a refused Propose marks the domain field and shows the reason', async () => {
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		inputs['site.domain'].value = 'not a domain';
		self.next_response = {
			ok: false,
			error: new ApiError({
				code: 'publication_host_setup.draft_invalid',
				status: 400,
				label_key: 'error_publication_host_setup_draft_invalid',
				message: "Error. The draft was refused:\nsite.domain: 'not a domain' is not a domain name",
				details: { fields: 'site.domain' },
				source: 'envelope',
			}),
		};
		content.querySelector('.button_propose_draft').click();
		await settle();
		assert.isTrue(inputs['site.domain'].classList.contains('field_error'));
		assert.include(content.querySelector('.body_response').textContent, 'is not a domain name');
		assert.strictEqual(inputs.instance.value, '', 'nothing proposed');
	});

	it('read_draft_form: one machine sends the group and no address; v1 + v2 sends the v1 user; none sends no root', () => {
		const field = (v) => ({ value: v });
		const inputs = {
			name: field('a_b'),
			instance: field('a_b'),
			'site.domain': field('a.b'),
			'listen.kind': field('unix'),
			'listen.host': field('10.0.0.1'),
			'listen.port': field('8471'),
			'web.server': field('nginx'),
			apis: field('v1_and_v2'),
			'v1.user': field('a_b_v1'),
			'media.mode': field('none'),
			'media.root': field('/x'),
			layout: field('system'),
			agent_user: field('a_b_agent'),
			engine_group: field('dedalo'),
			'v2.user': field('a_b_v2'),
			'v2.unit': field('u'),
		};
		const { draft } = read_draft_form(inputs);
		assert.deepEqual(draft.listen, { kind: 'unix' });
		assert.strictEqual(draft.engine_group, 'dedalo');
		assert.deepEqual(draft.v1, { user: 'a_b_v1' });
		assert.deepEqual(draft.media, { mode: 'none' });
		assert.deepEqual(draft.v2, { unit: 'u', user: 'a_b_v2' }, 'no port (RCZ-049)');
	});

	it('the databases: Propose fills NAMES (and says which exist); Save sends names only; the form has no field for an account or a password', async () => {
		// Owner decision 2026-11-28: the draft carries only the database names. The account and its
		// password are asked on the publication server, and are never the work system's.
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		inputs['site.domain'].value = 'museum.org';
		inputs.apis.value = 'v1_and_v2';
		inputs.apis.dispatchEvent(new Event('change'));
		assert.isFalse(inputs['databases.v1'].closest('label').hidden, 'v1 database shown with v1');
		const draft = {
			...DRAFT,
			apis: 'v1_and_v2',
			v1: { user: 'museum_org_v1' },
			databases: { v2: ['web_museum', 'web_shop'], v1: 'web_museum' },
		};
		self.next_response = {
			ok: true,
			data: { name: 'museum_org', draft: draft, target_databases: ['web_museum', 'web_shop'] },
		};
		content.querySelector('.button_propose_draft').click();
		await settle();
		assert.strictEqual(inputs['databases.v2'].value, 'web_museum, web_shop');
		assert.strictEqual(inputs['databases.v1'].value, 'web_museum');
		const lbl = window.get_label || {};
		assert.include(
			content.textContent,
			`${lbl.publication_hosts_proposed_databases || 'This Dédalo publishes to these MariaDB databases'}: web_museum, web_shop`,
			'the operator is told which databases exist, to pick the ones that apply',
		);
		const help = inputs['databases.v2'].closest('label').querySelector('.host_field_help');
		assert.strictEqual(
			help.textContent,
			lbl.publication_hosts_draft_databases_help ||
				'Names only. Propose fills in the MariaDB databases this Dédalo publishes to: keep the ones this website serves. Leave it empty and the guided install asks for the names. No account or password goes here: the guided install asks, on the publication server, for a read-only account of its own, never the one Dédalo uses.',
		);
		// no input of the form can hold a database credential
		const credential = Object.keys(inputs).filter((path) =>
			/pass|secret|token|db_user|account/i.test(path),
		);
		assert.deepEqual(credential, []);
		assert.strictEqual(content.querySelectorAll('.new_host_form input[type=password]').length, 0);

		// the operator keeps only the database this website serves
		inputs['databases.v2'].value = ' web_museum ,';
		self.next_response = { ok: true, data: { name: 'museum_org' }, msg: 'OK. Draft saved.' };
		content.querySelector('.button_save_draft').click();
		await settle();
		const save = self.calls[1];
		assert.deepEqual(save.options.draft.databases, { v2: ['web_museum'], v1: 'web_museum' });
		assert.deepEqual(Object.keys(save.options.draft.databases).sort(), ['v1', 'v2']);
	});

	it('the databases: none known → the fields stay empty, the answer says the guided install will ask, and Save sends no block', async () => {
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		inputs['site.domain'].value = 'museum.org';
		inputs['listen.kind'].value = 'tls';
		inputs['listen.kind'].dispatchEvent(new Event('change'));
		assert.isTrue(
			inputs['databases.v1'].closest('label').hidden,
			'no v1 database on a v2-only draft',
		);
		self.next_response = {
			ok: true,
			data: { name: 'museum_org', draft: DRAFT, target_databases: [] },
		};
		content.querySelector('.button_propose_draft').click();
		await settle();
		assert.strictEqual(inputs['databases.v2'].value, '');
		assert.include(
			content.textContent,
			(window.get_label || {}).publication_hosts_proposed_databases_none ||
				'This Dédalo publishes to no MariaDB database yet: the database fields stay empty, and the guided install asks for the names.',
		);
		self.next_response = { ok: true, data: { name: 'museum_org' }, msg: 'OK. Draft saved.' };
		content.querySelector('.button_save_draft').click();
		await settle();
		assert.notProperty(self.calls[1].options.draft, 'databases');
		// a v1 database typed on a v2-only form is never sent
		inputs['databases.v1'].value = 'web_museum';
		assert.notProperty(read_draft_form(inputs).draft, 'databases');
	});

	// C11 S4 (RHEL 10): init proposed web_museo while the panel's Propose left the field empty. A
	// work system publishing nowhere yet is proposed the NEW name, as the guided install proposes it,
	// and the form says it is new (never "publishes to" a database that does not exist).
	it('the databases: publishing nowhere yet → Propose fills the NEW name the guided install would propose, said as new, and Save sends it', async () => {
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		inputs['site.domain'].value = 'museum.org';
		self.next_response = {
			ok: true,
			data: { name: 'museum_org', draft: { ...DRAFT, databases: { v2: ['web_museo'] } }, target_databases: [], new_database: 'web_museo' },
		};
		content.querySelector('.button_propose_draft').click();
		await settle();
		assert.strictEqual(inputs['databases.v2'].value, 'web_museo');
		const said = (window.get_label || {}).publication_hosts_proposed_databases_new ||
			'This Dédalo publishes to no MariaDB database yet. Proposed, as the guided install proposes it, a new database (the publication server creates it empty; Dédalo fills it once it publishes to a database of that name)';
		assert.include(content.textContent, `${said}: web_museo`);
		assert.notInclude(content.textContent, 'the database fields stay empty');
		self.next_response = { ok: true, data: { name: 'museum_org' }, msg: 'OK. Draft saved.' };
		content.querySelector('.button_save_draft').click();
		await settle();
		assert.deepEqual(self.calls[1].options.draft.databases, { v2: ['web_museo'] });
	});

	it('a refused save marks the named fields and shows the label and the sentence', async () => {
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		self.next_response = {
			ok: false,
			error: new ApiError({
				code: 'publication_host_setup.draft_invalid',
				status: 400,
				label_key: 'error_publication_host_setup_draft_invalid',
				message: "Error. The draft was refused:\nv2.unit: v2.unit 'u' — also used by instance x",
				details: { fields: 'v2.unit,agent_user' },
				category: 'caller',
				retryable: false,
				source: 'envelope',
			}),
		};
		content.querySelector('.button_save_draft').click();
		await settle();
		assert.isTrue(inputs['v2.unit'].classList.contains('field_error'));
		assert.isTrue(inputs.agent_user.classList.contains('field_error'));
		assert.isFalse(inputs.instance.classList.contains('field_error'));
		assert.strictEqual(inputs['v2.unit'].getAttribute('aria-invalid'), 'true');
		const console_text = content.querySelector('.body_response').textContent;
		assert.include(console_text, 'also used by instance x', 'the sentence');
		assert.strictEqual(self.reloads, 0, 'no reload on a refusal');
	});

	it('the upload sends base64 + passphrase in one request and clears the passphrase whatever the answer', async () => {
		const self = build_widget(value([draft_row()]));
		const content = await mount(self);
		const card = content.querySelector('.publication_host_draft');
		const file_input = card.querySelector('.pair_package input[type="file"]');
		const bytes = new Uint8Array([0x44, 0x44, 0x50, 0x48, 0x50, 0x41, 0x49, 0x52, 1, 2, 3]);
		const transfer = new DataTransfer();
		transfer.items.add(new File([bytes], 'museum_org.pairing'));
		file_input.files = transfer.files;
		const pass = card.querySelector('input[name="pairing_passphrase"]');
		pass.value = 'ABCD-EFGH-JKMN-PQRS-TVWX-YZ01';
		self.next_response = {
			ok: false,
			error: new ApiError({
				code: 'publication_host_setup.pairing_refused',
				status: 400,
				label_key: 'error_publication_host_setup_pairing_refused',
				message: 'Error. The passphrase is wrong, or the package was altered.',
				details: { reason: 'package_auth' },
				category: 'caller',
				retryable: false,
				source: 'envelope',
			}),
		};
		card.querySelector('.button_pair_package').click();
		await settle();
		await settle();
		assert.strictEqual(self.calls.length, 1);
		assert.deepEqual(self.calls[0], {
			action: 'pair_package',
			options: {
				name: 'museum_org',
				package_base64: bytes_to_base64(bytes),
				passphrase: 'ABCD-EFGH-JKMN-PQRS-TVWX-YZ01',
			},
		});
		assert.strictEqual(pass.value, '', 'the passphrase input is cleared');
		assert.strictEqual(self.confirms.length, 1, 'confirm-gated');
		assert.strictEqual(self.reloads, 0);
		// no file: nothing sent
		file_input.files = new DataTransfer().files;
		pass.value = 'x';
		card.querySelector('.button_pair_package').click();
		await settle();
		assert.strictEqual(self.calls.length, 1);
		assert.strictEqual(pass.value, '');
	});

	it('the debug request line never carries the passphrase or the package — nor any options value (data_manager debug_redacted)', () => {
		const merged = {
			body: {
				action: 'widget_request',
				options: { name: 'a', passphrase: 'P', package_base64: 'QUJD' },
			},
		};
		const shown = debug_redacted(merged);
		assert.strictEqual(shown.body.options.passphrase, '[redacted]');
		assert.strictEqual(shown.body.options.package_base64, '[redacted]');
		assert.strictEqual(
			shown.body.options.name,
			'[redacted]',
			'every value: no list of secret names to rot',
		);
		assert.deepEqual(
			Object.keys(shown.body.options),
			['name', 'passphrase', 'package_base64'],
			'the key names stay',
		);
		assert.strictEqual(merged.body.options.passphrase, 'P', 'the request itself is unchanged');
	});

	it('the topology question asks where the public website runs; THIS server is the default and proposes one machine', async () => {
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		const select = inputs['listen.kind'];
		assert.strictEqual(select.value, 'unix', 'the default is one machine');
		assert.strictEqual(select.options[0].value, 'unix');
		const label_text = select.closest('label').textContent;
		// lang-neutral: the suite renders in its application lang (get_label), English is the fallback
		const lbl = window.get_label || {};
		assert.include(
			label_text,
			lbl.publication_hosts_draft_machines || 'Where the public website runs',
			'asked by what the operator knows',
		);
		assert.include(
			select.options[0].textContent,
			lbl.publication_hosts_draft_machines_one || 'On this server (another vhost)',
		);
		assert.include(
			select.options[1].textContent,
			lbl.publication_hosts_draft_machines_two || 'On another server (mTLS over a private network)',
		);
		inputs['site.domain'].value = 'museum.org';
		self.next_response = { ok: true, data: { name: 'museum_org', draft: ONE_MACHINE_DRAFT } };
		content.querySelector('.button_propose_draft').click();
		await settle();
		assert.strictEqual(self.calls[0].options.machines, 'one');
	});

	// The field holds a group of its own (<account>_pubagent). The old label, "Group of the account
	// that runs Dédalo", invited typing that account's own group back — the one the web server
	// is in, which the guided install refuses.
	it('the socket group field says what it is for and carries its help under it; the help hides with the field on two machines', async () => {
		const self = build_widget(value([]));
		const content = await mount(self);
		const inputs = inputs_of(content);
		const label = inputs.engine_group.closest('label');
		const lbl = window.get_label || {};
		assert.include(
			label.querySelector('.host_field_label').textContent,
			lbl.publication_hosts_draft_engine_group ||
				"Group for the publication agent's socket (only the Dédalo account)",
		);
		const help = label.querySelector('.host_field_help');
		assert.isNotNull(help, 'the field has a help text');
		assert.isAbove(help.textContent.trim().length, 20);
		assert.notStrictEqual(help.textContent, label.querySelector('.host_field_label').textContent);
		// one help per field that has one (the layout, the group, the databases), each inside its
		// own label: this one is inside the label that two machines hide
		assert.strictEqual(label.querySelectorAll('.host_field_help').length, 1);
		assert.strictEqual(content.querySelectorAll('.host_field_help').length, 3);
		assert.isFalse(label.hidden);
		inputs['listen.kind'].value = 'tls';
		inputs['listen.kind'].dispatchEvent(new Event('change'));
		assert.isTrue(label.hidden);
	});

	// C8 S3 F2: "Layout: /home/<domain> (the site home) | /opt and /srv" said nothing of what
	// either choice does to the server.
	it('the Layout choice says, under it, what each option does (which directory becomes root\'s) and what Propose picks', async () => {
		const content = await mount(build_widget(value([])));
		const label = inputs_of(content).layout.closest('label');
		const help = label.querySelector('.host_field_help');
		assert.isNotNull(help, 'the layout select has a help text');
		const text = help.textContent;
		assert.include(text, '/opt', 'the system option is explained');
		assert.include(text, '/home/<domain>', 'the home option is explained');
		assert.include(text, 'root', 'the consequence for the site home is said');
		assert.strictEqual(
			text,
			(window.get_label || {}).publication_hosts_draft_layout_help || text,
			'the catalog label when there is one',
		);
	});

	it('an awaiting one-machine draft shows the five steps as text, one Copy each, the kit folded; no package upload', async () => {
		const self = build_widget(value([one_machine_row()]));
		const content = await mount(self);
		const card = content.querySelector('.publication_host_draft');
		const steps = [...card.querySelectorAll('.one_machine_install ol.install_steps > li')];
		assert.deepEqual(
			steps.map((step) => step.querySelector('pre.install_step_command').textContent),
			INSTALL_STEPS.map((step) => step.command),
			'exactly the server commands, in order',
		);
		assert.deepEqual(
			steps.map((step) => step.querySelector('.install_step_title').textContent.slice(0, 3)),
			['1. ', '2. ', '3. ', '4. ', '5. '],
			'the steps are numbered',
		);
		for (const step of steps) {
			assert.isNull(step.querySelector('pre script'), 'set as TEXT, never markup');
			assert.isNotEmpty(step.querySelector('.install_step_title').textContent);
			assert.isNotEmpty(step.querySelector('.install_step_note').textContent);
			assert.strictEqual(step.querySelectorAll('.button_copy_command').length, 1);
		}
		assert.include(
			card.querySelector('.step_download .install_step_title').textContent,
			'7.0.0-rc.1',
			'the download names the version',
		);
		assert.isNull(card.querySelector('.install_warning'), 'an official release: no warning');
		const fold = card.querySelector('details.kit_fold');
		assert.ok(fold, 'the kit stays available, folded');
		assert.isFalse(fold.open);
		assert.ok(fold.querySelector('.button_build_kit'));
		assert.ok(fold.querySelector('.button_download_kit'));
		assert.isNull(card.querySelector('.pair_package'), 'init pairs itself: no upload');
		assert.ok(card.querySelector('.button_remove_draft'));
		// copy, BOTH branches pinned to an outcome that can fail (a no-op button, a
		// dropped listener or a throw before writeText would leave the selection empty
		// AND the clipboard untouched): the clipboard takes exactly that step's command ...
		const written = [];
		await with_clipboard(
			{
				writeText: async (text) => {
					written.push(text);
				},
			},
			async () => {
				window.getSelection().removeAllRanges();
				for (const step of steps) {
					step.querySelector('.button_copy_command').click();
					await settle();
				}
			},
		);
		assert.deepEqual(
			written,
			INSTALL_STEPS.map((step) => step.command),
			'each Copy took its own command and nothing else',
		);
		// ... and where the browser refuses it, the command is SELECTED for Ctrl+C.
		await with_clipboard(
			{
				writeText: async () => {
					throw new Error('NotAllowedError');
				},
			},
			async () => {
				window.getSelection().removeAllRanges();
				card.querySelector('.step_save_draft .button_copy_command').click();
				await settle();
			},
		);
		// Range.toString = the selected Text data verbatim; Selection.toString is the
		// layout-rendered text and drops the <pre>'s final newline
		const selection = window.getSelection();
		assert.strictEqual(selection.rangeCount, 1, 'refused clipboard: one range selected');
		assert.strictEqual(
			selection.getRangeAt(0).toString(),
			INSTALL_STEPS[1].command,
			'refused clipboard: exactly that command is selected',
		);
		window.getSelection().removeAllRanges();

		// two machines: the kit is the path, unfolded, with the package upload
		const two = await mount(build_widget(value([draft_row()])));
		const two_card = two.querySelector('.publication_host_draft');
		assert.isNull(two_card.querySelector('.one_machine_install'));
		assert.isNull(two_card.querySelector('details.kit_fold'));
		assert.ok(two_card.querySelector('.host_actions > .button_build_kit'));
		// paired: no block, no fold
		const paired = await mount(
			build_widget(
				value([one_machine_row({ state: 'paired', paired_as: 'museum_org', install: null })]),
			),
		);
		assert.isNull(paired.querySelector('.one_machine_install'));
		assert.isNull(paired.querySelector('details.kit_fold'));
	});

	it('the one-machine steps warn: another server is named, a developer build said, a missing pairing explained', async () => {
		const content = await mount(
			build_widget(
				value([
					one_machine_row({
						install: install_of({
							work_missing: 'no named account',
							release: release_of({
								dev: true,
								archive: { url: 'https://code.museum.test/x.zip', host: 'code.museum.test', official: false },
							}),
						}),
					}),
				]),
			),
		);
		const download = [...content.querySelectorAll('.step_download .install_warning')];
		assert.strictEqual(download.length, 2);
		assert.include(download[0].textContent, 'code.museum.test');
		assert.include(
			content.querySelector('.one_machine_install > .install_warning').textContent,
			'no named account',
		);
	});

	it('no code server publishes the running version: no steps, no Copy; the version and each answer are shown', async () => {
		const content = await mount(
			build_widget(
				value([
					one_machine_row({
						install: install_of({
							steps: null,
							release: release_of({
								archive: null,
								checked: [{ host: 'master7.dedalo.dev', outcome: 'not_published' }],
							}),
						}),
					}),
				]),
			),
		);
		const block = content.querySelector('.one_machine_install');
		assert.isNull(block.querySelector('.install_steps'));
		assert.isNull(block.querySelector('.button_copy_command'));
		const text = block.querySelector('.install_warning').textContent;
		assert.include(text, '7.0.0-rc.1');
		assert.include(text, 'master7.dedalo.dev');
		assert.ok(content.querySelector('details.kit_fold .button_build_kit'), 'the kit stays');
	});

	it('FIRST USE: only a paired draft offers it; it chains rules → push (that host) → probe, shows each outcome, reloads once', async () => {
		const awaiting = await mount(build_widget(value([one_machine_row()])));
		assert.isNull(awaiting.querySelector('.button_first_use'), 'not before the pairing');

		const self = build_widget(
			value([draft_row({ state: 'paired', paired_as: 'museum_www', install: null })]),
		);
		const content = await mount(self);
		const button_first = content.querySelector('.button_first_use');
		assert.ok(button_first, 'a paired draft offers First use');
		self.next_response = (action) => {
			if (action === 'apply_rules') {
				return {
					ok: false,
					error: new ApiError({
						code: 'maintenance.action_refused',
						status: 400,
						label_key: 'error_maintenance_action_refused',
						message: "Error. Host 'museum_www' refused the rules.",
						details: {},
						category: 'caller',
						retryable: false,
						source: 'envelope',
					}),
				};
			}
			if (action === 'push_apis') {
				return {
					ok: true,
					data: true,
					msg: 'OK. Release 7.0.1_abcdef0 is current on 1 publication host(s).',
					running: false,
				};
			}
			return {
				ok: true,
				data: { state: 'unknown', detail: 'the public URL is not set' },
				msg: "Warning. 'museum_www': the public URL is not set",
			};
		};
		button_first.click();
		await settle();
		await settle();
		assert.deepEqual(
			self.calls.map((call) => [call.action, call.options]),
			[
				['apply_rules', { name: 'museum_www' }],
				['push_apis', { hosts: ['museum_www'] }],
				['probe_public', { name: 'museum_www' }],
			],
			'the docs step 10 order, against the host the draft is paired as',
		);
		assert.strictEqual(self.confirms.length, 1, 'one confirm for the chain');
		assert.strictEqual(self.reloads, 1, 'one reload at the end');
		const text = content.querySelector('.body_response').textContent;
		assert.include(text, "Host 'museum_www' refused the rules", 'the failed step: its sentence');
		assert.include(text, 'Release 7.0.1_abcdef0', 'a failed step does not stop the next');
		assert.include(text, 'the public URL is not set', 'the probe verdict');
	});

	it('FIRST USE on a host without media: the rules step is not applicable, never an Error, and is not asked for (RDA-1453)', async () => {
		const no_media = Object.assign({}, DRAFT, { media: { mode: 'none' } });
		const paired = draft_row({ draft: no_media, state: 'paired', paired_as: 'museum_www' });
		const host = (media_mode) => ({
			name: 'museum_www',
			pairing_proved: true,
			checks: media_mode ? [{ id: 'media_mode', state: 'ok', detail: media_mode }] : [],
		});
		const run = async (hosts) => {
			const self = build_widget(value([paired], { hosts: hosts }));
			const content = await mount(self);
			content.querySelector('.button_first_use').click();
			await settle();
			await settle();
			return { self, content, actions: self.calls.map((call) => call.action) };
		};
		// the agent has not answered: the draft says it
		for (const hosts of [[], [host(null)], [host('none')]]) {
			const { content, actions } = await run(hosts);
			assert.deepEqual(actions, ['push_apis', 'probe_public'], 'no request the server must refuse');
			const text = content.querySelector('.body_response').textContent;
			const step_label = (window.get_label || {}).publication_hosts_apply_rules || 'Apply media rules';
			const not_applicable =
				get_label.publication_hosts_first_use_not_applicable || 'Not applicable';
			assert.include(text, `${not_applicable} · ${step_label}`);
			assert.notInclude(
				text.split('\n\n')[0],
				get_label.publication_hosts_first_use_failed || 'Error',
			);
		}
		const { content } = await run([host('none')]);
		assert.isTrue(content.querySelector('.button_apply_rules').disabled, "the card's own button");
		// the host itself reports media: the report wins over the draft it was made from
		const serving = await run([host('copy')]);
		assert.include(serving.actions, 'apply_rules');
		assert.isFalse(serving.content.querySelector('.button_apply_rules').disabled);
	});

	it('what is typed in a form survives the reload another action causes; what was saved does not (RDA-1182)', async () => {
		const host = { name: 'museum_www', pairing_proved: true, public_url: null, checks: [] };
		const self = build_widget(value([draft_row()], { hosts: [host] }));
		const first = await mount(self);
		first.querySelector('.new_host_form').open = true;
		inputs_of(first)['site.domain'].value = 'second.example.org';
		inputs_of(first)['listen.kind'].value = 'tls';
		first.querySelector('.publication_host input[name="qualities"]').value = 'image/1.5MB';
		first.querySelector('input[name="pairing_passphrase"]').value = 'one-time words';

		// a drawing without the forms (the registry is busy) loses nothing either
		self.read_error = new ApiError({ code: 'publication_host.busy' });
		await mount(self);
		self.read_error = null;

		const second = await mount(self);
		assert.isTrue(second.querySelector('.new_host_form').open, 'the form stays open');
		assert.strictEqual(inputs_of(second)['site.domain'].value, 'second.example.org');
		assert.strictEqual(inputs_of(second)['listen.kind'].value, 'tls');
		assert.isFalse(
			inputs_of(second)['listen.host'].closest('label').hidden,
			'and shows the fields of what it holds',
		);
		assert.strictEqual(
			second.querySelector('.publication_host input[name="qualities"]').value,
			'image/1.5MB',
		);
		assert.strictEqual(
			second.querySelector('input[name="pairing_passphrase"]').value,
			'one-time words',
		);

		second.querySelector('.button_save_draft').click();
		await settle();
		const third = await mount(self);
		assert.strictEqual(inputs_of(third)['site.domain'].value, '', 'a saved draft leaves the form');
		assert.strictEqual(
			third.querySelector('.publication_host input[name="qualities"]').value,
			'image/1.5MB',
			"the host's own form was not saved: it stays",
		);
	});

	it('a removed host or draft takes what was typed about it along (RDA-1182)', async () => {
		const host = { name: 'museum_www', pairing_proved: true, public_url: null, checks: [] };
		const self = build_widget(value([draft_row()], { hosts: [host] }));
		const qualities = (content) =>
			content.querySelector('.publication_host input[name="qualities"]').value;
		const passphrase = (content) =>
			content.querySelector('input[name="pairing_passphrase"]').value;
		const first = await mount(self);
		const fresh = qualities(first);
		first.querySelector('.publication_host input[name="qualities"]').value = 'image/zz';
		first.querySelector('input[name="pairing_passphrase"]').value = 'one-time words';
		first.querySelector('.button_remove_host').click();
		first.querySelector('.button_remove_draft').click();
		await settle();

		// the same names again: another host and another draft
		const second = await mount(self);
		assert.strictEqual(qualities(second), fresh);
		assert.strictEqual(passphrase(second), '');
		assert.isFalse(second.querySelector('.pair_package').open);
	});

	it('RELEASE KIND: the setup block says, before Propose and First use, which kind of release this work system pushes; the First use confirm repeats it', async () => {
		const unreleased = Object.assign(
			value([
				draft_row({
					state: 'paired',
					paired_as: 'museum_www',
					install: null,
					kit: {
						name: 'museum_org',
						instance: 'museum_org',
						release: '7.0.0_a1b2c3d-unreleased',
						kind: 'unreleased',
						sha256: 'a'.repeat(64),
						size: 10,
						built_at: '2026-11-29T00:00:00.000Z',
						file_name: 'dedalo_publication_host_kit_museum_org.tar.gz',
					},
				}),
			]),
			{ api_lockstep: { release_kind: 'unreleased', engine_release: null, rows: [] } },
		);
		const self = build_widget(unreleased);
		const content = await mount(self);
		assert.include(
			content.querySelector('.publication_host_draft').textContent,
			'unreleased build 7.0.0_a1b2c3d-unreleased',
			"the kit of an unreleased build is named as one on the draft's card",
		);
		const note = content.querySelector('.new_publication_host > .release_kind');
		assert.ok(note, 'the kind is said in the setup block');
		assert.isTrue(note.classList.contains('release_kind_unreleased'));
		assert.include(note.textContent, 'UNRELEASED BUILD');
		const form = content.querySelector('.new_publication_host .new_host_form');
		assert.ok(
			note.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING,
			'said before the Propose form',
		);
		self.confirm_action = (message) => {
			self.confirms.push(message);
			return false;
		};
		content.querySelector('.button_first_use').click();
		await settle();
		assert.include(self.confirms[0], 'UNRELEASED BUILD', 'the confirm names the kind');
		assert.strictEqual(self.calls.length, 0, 'declined: nothing sent');

		const verified = await mount(
			build_widget(
				Object.assign(value([]), {
					api_lockstep: { release_kind: 'verified', engine_release: null, rows: [] },
				}),
			),
		);
		const calm = verified.querySelector('.new_publication_host > .release_kind');
		assert.isTrue(calm.classList.contains('release_kind_verified'));
		assert.include(calm.textContent, 'VERIFIED RELEASE');
	});

	it('run_first_use: step states read each answer; declined = nothing sent', async () => {
		assert.deepEqual(
			FIRST_USE_STEPS.map((step) => step.action),
			['apply_rules', 'push_apis', 'probe_public'],
		);
		const self = build_widget(value([]));
		const console_node = document.createElement('div');
		self.next_response = (action) => {
			if (action === 'push_apis')
				return { ok: true, data: null, msg: 'Push started', running: true };
			if (action === 'probe_public') return { ok: true, data: { state: 'failed' }, msg: 'Error.' };
			return { ok: true, data: { host: 'h' }, msg: 'OK. Media rules applied.' };
		};
		// C8 S1 F2: the push outlives its bounded answer — First use WAITS for it (re-reading the
		// value until api_lockstep.running is false) and shows its outcome in place; the probe
		// runs only after it. Never "reload this panel".
		const lockstep = (running, rows) => ({ api_lockstep: { running, refused: null, rows } });
		const reads = [
			lockstep(true, []),
			lockstep(false, [
				{ host: 'pub_a', api: 'v2', state: 'ok', last_push: { state: 'ok', release: '7.0.0_abc1234' } },
				{ host: 'pub_a', api: 'v1', state: 'not_served', last_push: null },
				{ host: 'other', api: 'v2', state: 'failed', last_push: { state: 'failed', error: 'x' } },
			]),
		];
		const seen = [];
		self.push_poll_ms = 1;
		self.get_value = async () => {
			seen.push(self.calls.map((call) => call.action).join(','));
			seen.push(console_node.textContent);
			return reads.shift();
		};
		const outcomes = await run_first_use(self, 'pub_a', console_node, null);
		assert.deepEqual(
			outcomes.map((o) => [o.action, o.state]),
			[
				['apply_rules', 'ok'],
				['push_apis', 'ok'],
				['probe_public', 'failed'],
			],
		);
		assert.strictEqual(reads.length, 0, 'read until the push ended, no further');
		assert.strictEqual(seen[0], 'apply_rules,push_apis', 'the probe waits for the push');
		assert.include(seen[1], `${get_label.publication_hosts_first_use_running || 'Running'} · `, 'while it runs the step reads Running…');
		assert.include(seen[1], 'Still running: 0 s', '…with the time it has taken');
		assert.include(outcomes[1].text, 'pub_a · v2: ok 7.0.0_abc1234', "this host's outcome, in place");
		assert.notInclude(outcomes[1].text, 'other', "another host's rows are not this push's");
		assert.notInclude(outcomes[1].text, 'v1', 'an API the host does not serve is not a line');
		assert.include(
			console_node.textContent,
			`${get_label.publication_hosts_first_use_ok || 'OK'} · `,
		);

		// a push that FAILED after the answer: the step is an error, with the recorded reason
		const failing = build_widget(value([]));
		failing.next_response = self.next_response;
		failing.push_poll_ms = 1;
		failing.get_value = async () =>
			lockstep(false, [
				{
					host: 'pub_a',
					api: 'v2',
					state: 'failed',
					last_push: { state: 'failed', release: '7.0.0_abc1234', error: 'publication_host.rejected:x' },
					last_push_reason: 'The host refused the release.',
				},
			]);
		const failed = await run_first_use(failing, 'pub_a', console_node, null);
		assert.strictEqual(failed[1].state, 'failed');
		assert.include(failed[1].text, 'The host refused the release.');

		// a wait that gives up says the push goes on — it never claims an outcome
		const endless = build_widget(value([]));
		endless.next_response = self.next_response;
		endless.push_poll_ms = 1;
		endless.push_wait_max_ms = 3;
		endless.get_value = async () => lockstep(true, []);
		const waiting = await run_first_use(endless, 'pub_a', console_node, null);
		assert.strictEqual(waiting[1].state, 'running');
		assert.include(waiting[1].text, 'The push goes on');

		// an apply_rules that outlives its bounded answer: followed on the host's own row, before the push
		const slow = build_widget(value([]));
		slow.next_response = (action) =>
			action === 'apply_rules'
				? { ok: true, data: null, msg: 'Applying', running: true }
				: { ok: true, data: true, msg: 'OK.' };
		slow.push_poll_ms = 1;
		const rounds = [{ state: 'running' }, { state: 'failed', text: 'The web server refused the rules.' }];
		const sent_while = [];
		slow.get_value = async () => {
			sent_while.push(slow.calls.length);
			return { hosts: [{ name: 'pub_a', rules_apply: rounds.shift() }] };
		};
		const followed = await run_first_use(slow, 'pub_a', console_node, null);
		assert.strictEqual(followed[0].state, 'failed');
		assert.include(followed[0].text, 'The web server refused the rules.');
		assert.deepEqual(sent_while.slice(0, 2), [1, 1], 'the push waits for the apply');

		// C7/C8: a fresh host has no probe files — the check is optional, never a "Warning"
		const fresh = build_widget(value([]));
		fresh.next_response = (action) =>
			action === 'probe_public'
				? {
						ok: true,
						data: { state: 'unknown' },
						msg: "Not set up. 'pub_a': no probe files are chosen",
						set_up: false,
					}
				: { ok: true, data: true, msg: 'OK.' };
		const unset = await run_first_use(fresh, 'pub_a', console_node, null);
		assert.strictEqual(unset[2].state, 'not_set_up');
		const not_set_up =
			get_label.publication_hosts_first_use_not_set_up || 'Not set up (optional)';
		assert.include(console_node.textContent, `${not_set_up} · `);
		assert.notInclude(
			console_node.textContent,
			get_label.publication_hosts_first_use_warning || 'Warning',
		);
		// any other unknown stays a warning
		fresh.next_response = () => ({ ok: true, data: { state: 'unknown' }, msg: 'Warning.', set_up: true });
		assert.strictEqual((await run_first_use(fresh, 'pub_a', console_node, null))[2].state, 'warning');

		const declined = build_widget(value([]));
		declined.confirm_action = () => false;
		assert.isNull(await run_first_use(declined, 'pub_a', console_node, null));
		assert.strictEqual(declined.calls.length, 0);
		assert.strictEqual(declined.reloads, 0);
	});

	it('Download hands the decoded kit to save_file under its name and shows the sha256', async () => {
		const sha = 'd'.repeat(64);
		const self = build_widget(
			value([draft_row({ kit: { sha256: sha, release: 'r', file_name: 'kit.tar.gz', size: 3 } })]),
		);
		const content = await mount(self);
		const payload = new Uint8Array([1, 2, 250]);
		self.next_response = {
			ok: true,
			data: {
				sha256: sha,
				file_name: 'dedalo_publication_host_kit_museum_org.tar.gz',
				kit_base64: bytes_to_base64(payload),
			},
		};
		content.querySelector('.button_download_kit').click();
		await settle();
		assert.strictEqual(self.saved.length, 1);
		assert.strictEqual(self.saved[0].name, 'dedalo_publication_host_kit_museum_org.tar.gz');
		const got = new Uint8Array(await self.saved[0].blob.arrayBuffer());
		assert.deepEqual(Array.from(got), Array.from(payload));
		assert.include(content.querySelector('.body_response').textContent, sha);
		assert.deepEqual(Array.from(base64_to_bytes(bytes_to_base64(payload))), Array.from(payload));
	});
});

// @license-end

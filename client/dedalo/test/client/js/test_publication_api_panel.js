// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, afterEach, assert, Node */
/*eslint no-undef: "error"*/

/**
 * TEST_PUBLICATION_API_PANEL
 * Maintenance › Publication server API (C8 F6 / C9 F8): the panel says what the publication runs
 * with in words — a labelled line per fact — and never dumps the widget value as raw JSON under
 * the buttons (the dump also printed every API v1 access code). An unset value reads "not set";
 * an API v1 database is named, its code never shown; values render as text, never markup.
 *
 * Backend-free: the REAL widget instance renders a value of the server's shape.
 */

import { publication_api } from '../../../core/area_maintenance/widgets/publication_api/js/publication_api.js';
import { render_publication_api_docs } from '../../../core/area_maintenance/widgets/publication_api/js/render_publication_api.js';

const container = document.getElementById('content');
const mounted = [];

const CODE = 'k3y_9f2a_never_shown';

const make_value = (over = {}) =>
	Object.assign(
		{
			dedalo_diffusion_domain: 'museo',
			dedalo_diffusion_resolve_levels: 2,
			api_web_user_code_multiple: [{ db_name: 'web_museo', code: CODE, api_ui: null }],
			publication_api_docs: [],
			publication_api_docs_problem: null,
			publication_api_v2_url: null,
			dedalo_diffusion_langs: ['lg-spa', 'lg-eng'],
			diffusion_map: { sections: ['test3', 'test52', 'test71'], engine_reachable: null },
		},
		over,
	);

const render = async (value) => {
	const self = new publication_api();
	self.id = 'publication_api';
	self.value = value;
	self.caller = null;
	self.events_tokens = [];
	const node = await self.list({ render_level: 'content' });
	container.appendChild(node);
	mounted.push(node);
	return node;
};

const facts = (node) => Object.fromEntries(
	[...node.querySelectorAll('.publication_api_facts > .dd_row')].map((row) => [row.querySelector('.dd_k').textContent, row.querySelector('.dd_v').textContent]),
);

describe('PUBLICATION SERVER API PANEL — facts in words, never a JSON dump', function () {

	afterEach(function () {
		while (mounted.length) mounted.pop().remove();
	});

	it('one labelled line per fact', async function () {
		const node = await render(make_value());
		assert.deepEqual(facts(node), {
			'Diffusion domain': 'museo',
			'Publication languages': 'lg-spa, lg-eng',
			'Resolve levels': '2',
			'API v1 databases of this work system': 'web_museo',
			'Sections the ontology publishes': '3',
		});
	});

	it('no raw JSON of the value, and no access code anywhere in the panel', async function () {
		const node = await render(make_value());
		assert.equal(node.querySelector('pre'), null);
		assert.notInclude(node.textContent, '"dedalo_diffusion_domain"');
		assert.notInclude(node.textContent, '{');
		assert.notInclude(node.innerHTML, CODE);
		// the Swagger button for the database is still there (the code rides only its click)
		assert.include([...node.querySelectorAll('button')].map((b) => b.textContent), 'Open Swagger UI web_museo');
	});

	it('an unset value is said, never blank', async function () {
		const node = await render(make_value({
			dedalo_diffusion_domain: null,
			dedalo_diffusion_resolve_levels: null,
			api_web_user_code_multiple: [],
			dedalo_diffusion_langs: [],
			diffusion_map: { sections: [], engine_reachable: null },
		}));
		assert.deepEqual(facts(node), {
			'Diffusion domain': 'not set',
			'Publication languages': 'none',
			'Resolve levels': 'not set (the default applies)',
			'API v1 databases of this work system': 'none on this work system',
			'Sections the ontology publishes': '0',
		});
	});

	// C10 S1 F5: the facts are the work system's — said above them, never read as a paired host's
	it('the facts are labelled as this work system\'s, and point to where each host\'s are', async function () {
		const node = await render(make_value());
		const scope = node.querySelector('.publication_api_facts_scope');
		assert.isNotNull(scope);
		assert.include(scope.textContent, 'This work system');
		assert.include(scope.textContent, 'Publication hosts');
		// placed before the list it scopes
		assert.isTrue(Boolean(scope.compareDocumentPosition(node.querySelector('.publication_api_facts')) & Node.DOCUMENT_POSITION_FOLLOWING));
	});

	// C11 S4 F6 (RHEL 10): the facts rendered as unstyled, run-together small lines — the kit's
	// readout, as every other maintenance widget: measured on the REAL main.css (a two-column grid,
	// each label beside its value), never on a class name alone.
	it('the facts are laid out as the maintenance kit\'s labelled readout: label beside value, one row per fact', async function () {
		const node = await render(make_value());
		const list = node.querySelector('.publication_api_facts');
		assert.equal(getComputedStyle(list).display, 'grid');
		assert.equal(getComputedStyle(list).gridTemplateColumns.split(' ').length, 2);
		const rows = [...list.querySelectorAll(':scope > .dd_row')];
		assert.equal(rows.length, 5);
		for (const row of rows) {
			const key = row.querySelector('.dd_k').getBoundingClientRect();
			const value = row.querySelector('.dd_v').getBoundingClientRect();
			assert.isAbove(value.left, key.left, row.textContent); // side by side, never stacked
			assert.equal(Math.round(value.top), Math.round(key.top), row.textContent); // on one row
		}
		assert.notEqual(getComputedStyle(rows[0].querySelector('.dd_k')).textTransform, 'none'); // the kit's micro-label
	});

	it('a value is text, never markup', async function () {
		const node = await render(make_value({ dedalo_diffusion_domain: '<img src=x onerror=alert(1)>' }));
		assert.equal(node.querySelector('img'), null);
		assert.equal(facts(node)['Diffusion domain'], '<img src=x onerror=alert(1)>');
	});

	// P2-22 (WC-2026-12-20-publication-host-unknown-states): a docs button whose path is a
	// default only because the drafts could not be read says so, distinct from "no draft paired"
	it('a docs button on default paths says whether the drafts were unreadable', function () {
		const host = (name, paths_from) => ({
			name,
			public_url: `https://${name}.example.test`,
			v2_docs_url: `https://${name}.example.test/v2/docs`,
			v1_docs_url: null,
			paths_from,
		});
		const parent = document.createElement('div');
		const buttons = render_publication_api_docs(
			make_value({
				publication_api_docs: [
					host('drafted', 'draft'),
					host('defaulted', 'default'),
					host('unread', 'drafts_unreadable'),
				],
			}),
			parent,
		);
		const texts = buttons.map((button) => button.textContent);
		assert.lengthOf(texts, 3, 'one v2 button per host');
		assert.notInclude(texts[0], '(default path', 'a paired draft path is a fact');
		assert.include(texts[1], '(default path)');
		assert.include(texts[2], '(default path: drafts unreadable)');
	});
});

// @license-end

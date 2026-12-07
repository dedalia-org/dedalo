// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, beforeEach, afterEach, get_label */
/*eslint no-undef: "error"*/

import { ui } from '../../../core/common/js/ui.js';
// (!) ORDER MATTERS: inspector.js first (see test_inspector_loading.js).
import { save_states_config } from '../../../core/inspector/js/inspector.js';
import {
	fill_record_info_nodes,
	record_config_lines,
} from '../../../core/inspector/js/render_inspector.js';
import {
	render_set_records_result,
	summary_lines,
} from '../../../tools/tool_ontology/js/render_tool_ontology.js';
import {
	append_held_records,
	append_linked_lines,
	append_linked_text,
	held_record_address,
	parse_record_address,
	record_address_segments,
} from '../../../tools/tool_ontology_parser/js/record_links.js';
import {
	held_node_text,
	paint_status,
	render_held_note,
	render_machine_name_note,
	state_has_warning,
} from '../../../tools/tool_ontology_parser/js/render_tool_ontology_parser.js';

/**
 * TEST_ONTOLOGY_CONFIG_TOOLS
 * Staged machine-name configuration (plan P4.4 / P4.5), the inspector and tool
 * halves: the pure render helpers and the DOM they write, BUILT from literal
 * wire shapes (record_info.config_state, the inspect state's held /
 * machineNameDefects, the set_records summary) — backend-free, no ambient data.
 * Pins: the config row (incomplete n / kind sentences / held / not applied,
 * hidden when there is nothing to say, text only), the save answer that
 * re-reads it, the parser's warn state + held list with record links, and the
 * record-address linking of server lines (text stays text; only the address
 * becomes an element).
 */

const XSS = '<img src=x onerror="window.__xss_fired=1">';
const label = (key, fallback) => get_label[key] || fallback;
const no_tool_labels = { get_tool_label: () => null };

describe(`ONTOLOGY CONFIG — record links`, () => {
	it(`parses one address, nothing else`, () => {
		assert.deepEqual(parse_record_address('zzmp0/12'), { section_tipo: 'zzmp0', section_id: 12 });
		assert.deepEqual(parse_record_address('localontology0/3'), {
			section_tipo: 'localontology0',
			section_id: 3,
		});
		assert.isNull(parse_record_address('zzmp0/0'), 'id 0 is no record');
		assert.isNull(parse_record_address('zzmp/12'), 'a tipo has digits');
		assert.isNull(parse_record_address(' zzmp0/12'));
		assert.isNull(parse_record_address(null));
	});

	it(`segments a text and gives it back whole`, () => {
		const text = 'held: zzmp0/12: node, see /media/x1/2 and zzmp0/13.';
		const segments = record_address_segments(text);
		assert.equal(segments.map((s) => s.text).join(''), text);
		const linked = segments.filter((s) => s.address).map((s) => s.text);
		assert.deepEqual(linked, ['zzmp0/12', 'zzmp0/13'], 'a path fragment is not an address');
	});

	it(`held records: link from the item's own fields, detail as text`, () => {
		window.__xss_fired = undefined;
		const node = document.createElement('div');
		append_held_records(
			node,
			[
				{
					section_tipo: 'zzmp0',
					section_id: 3,
					node: 'zzmp3',
					detail: "node 'zzmp3' held — (required); kept",
				},
				{ section_tipo: 'zzmp0', section_id: 4, node: 'zzmp4', detail: XSS },
				{ section_tipo: 'bad tipo', section_id: 5, node: 'x', detail: 'not linked zzmp0/9' },
			],
			'Open',
		);
		const links = node.querySelectorAll('a.record_link');
		assert.equal(links.length, 2, 'only valid addresses link; detail prose is never scanned');
		assert.equal(links[0].textContent, 'zzmp0/3');
		assert.include(links[1].getAttribute('href'), 'id=4');
		assert.equal(node.querySelectorAll('br').length, 2);
		assert.include(node.textContent, "node 'zzmp3' held — (required); kept");
		assert.include(node.textContent, 'not linked zzmp0/9');
		assert.isNull(node.querySelector('img'), 'server text is never markup');
		assert.isUndefined(window.__xss_fired);
	});

	it(`held_record_address validates the fields`, () => {
		assert.deepEqual(held_record_address({ section_tipo: 'zzmp0', section_id: 3 }), {
			section_tipo: 'zzmp0',
			section_id: 3,
		});
		assert.isNull(held_record_address({ section_tipo: 'zzmp0', section_id: 0 }));
		assert.isNull(held_record_address({ section_tipo: '../x', section_id: 1 }));
		assert.isNull(held_record_address(null));
	});

	it(`links addresses, writes the rest as text`, () => {
		window.__xss_fired = undefined;
		const node = document.createElement('div');
		append_linked_text(node, XSS + ' zzmp0/7', 'Open');
		const links = node.querySelectorAll('a.record_link');
		assert.equal(links.length, 1);
		assert.equal(links[0].textContent, 'zzmp0/7');
		assert.equal(links[0].title, 'Open');
		assert.include(links[0].getAttribute('href'), 'tipo=zzmp0');
		assert.include(links[0].getAttribute('href'), 'id=7');
		assert.isNull(node.querySelector('img'), 'server text is never markup');
		assert.include(node.textContent, XSS);
		assert.isUndefined(window.__xss_fired);
	});

	it(`append_linked_lines: one <br> between lines`, () => {
		const node = document.createElement('div');
		append_linked_lines(node, ['a zzmp0/1', 'b']);
		assert.equal(node.querySelectorAll('br').length, 1);
		assert.equal(node.querySelectorAll('a.record_link').length, 1);
	});
});

describe(`ONTOLOGY CONFIG — inspector config row`, () => {
	let container = null;
	beforeEach(() => {
		container = ui.create_dom_element({
			element_type: 'div',
			parent: document.getElementById('content') || document.body,
		});
	});
	afterEach(() => container.remove());

	const make_nodes = () => {
		const node = () => ui.create_dom_element({ element_type: 'span', parent: container });
		const config = ui.create_dom_element({
			element_type: 'span',
			class_name: 'record_config hide',
			parent: container,
		});
		config.key_node = ui.create_dom_element({
			element_type: 'span',
			class_name: 'hide',
			parent: container,
		});
		return { created: node(), modified: node(), published: node(), config };
	};

	it(`no config_state / complete and applied → no lines`, () => {
		assert.deepEqual(record_config_lines(undefined), []);
		assert.deepEqual(record_config_lines({ defects: [], held: false, applied: true }), []);
		assert.deepEqual(record_config_lines({ defects: [], held: false, applied: null }), []);
	});

	it(`complete but not applied → the not-applied line`, () => {
		const lines = record_config_lines({ defects: [], held: false, applied: false });
		assert.deepEqual(
			lines.map((l) => l.state),
			['not_applied'],
		);
		assert.equal(
			lines[0].text,
			label(
				'ontology_config_not_applied',
				'Configuration complete but not yet applied to the ontology.',
			),
		);
	});

	it(`defects → incomplete (n), one sentence per kind, held last`, () => {
		const lines = record_config_lines({
			defects: [
				{ kind: 'flag_mismatch', components: ['ontology30'] },
				{ kind: 'required', components: ['ontology43'] },
			],
			held: true,
			applied: null,
		});
		assert.deepEqual(
			lines.map((l) => l.state),
			['incomplete', 'kind', 'kind', 'held'],
		);
		assert.include(lines[0].text, '(2)');
		assert.equal(lines[1].text, label('ontology_config_kind_flag_mismatch', 'flag_mismatch'));
		const unheld = record_config_lines({
			defects: [{ kind: 'required', components: [] }],
			held: false,
		});
		assert.notInclude(
			unheld.map((l) => l.state),
			'held',
		);
	});

	it(`fill shows + marks the row, hides it again when complete; text only`, () => {
		window.__xss_fired = undefined;
		const nodes = make_nodes();
		fill_record_info_nodes(nodes, {
			created: null,
			modified: null,
			publication: {},
			config_state: { defects: [{ kind: XSS, components: [] }], held: true, applied: null },
		});
		assert.isFalse(nodes.config.classList.contains('hide'));
		assert.isFalse(nodes.config.key_node.classList.contains('hide'));
		// its OWN class (the edit banner's config_invalid belongs to component wrappers)
		assert.isTrue(nodes.config.classList.contains('config_warn'));
		assert.isFalse(nodes.config.classList.contains('config_invalid'));
		assert.isFalse(nodes.config.classList.contains('config_pending'));
		assert.include(
			nodes.config.textContent,
			XSS,
			'an unknown kind falls back to its name, as text',
		);
		assert.isNull(nodes.config.querySelector('img'));
		assert.isUndefined(window.__xss_fired);

		// complete, not yet applied: shown as a next step (config_pending), not a fault
		fill_record_info_nodes(nodes, {
			publication: {},
			config_state: { defects: [], held: false, applied: false },
		});
		assert.isFalse(nodes.config.classList.contains('hide'));
		assert.isTrue(nodes.config.classList.contains('config_pending'));
		assert.isFalse(nodes.config.classList.contains('config_warn'));

		fill_record_info_nodes(nodes, {
			publication: {},
			config_state: { defects: [], held: false, applied: true },
		});
		assert.isTrue(nodes.config.classList.contains('hide'));
		assert.isTrue(nodes.config.key_node.classList.contains('hide'));
		assert.isFalse(nodes.config.classList.contains('config_warn'));
		assert.isFalse(nodes.config.classList.contains('config_pending'));

		fill_record_info_nodes(nodes, null);
		assert.isTrue(nodes.config.classList.contains('hide'), 'no record_info → hidden');
	});

	it(`a save answer stating config_state for the inspector's record re-reads it`, () => {
		const self = { caller: { section_tipo: 'zzmp0', section_id: 5 } };
		const instance = { section_tipo: 'zzmp0', section_id: '5' };
		const with_state = { ok: true, data: { config_state: { defects: [], held: false } } };
		assert.isTrue(save_states_config(self, { instance, api_response: with_state }));
		assert.isFalse(
			save_states_config(self, { instance, api_response: { ok: true, data: {} } }),
			'absent = unchanged',
		);
		assert.isFalse(save_states_config(self, { instance, api_response: null }), 'a refused save');
		assert.isFalse(
			save_states_config(self, {
				instance: { section_tipo: 'zzmp0', section_id: 6 },
				api_response: with_state,
			}),
			'another record',
		);
	});
});

describe(`ONTOLOGY CONFIG — tool_ontology_parser inspect`, () => {
	const held = [
		{ tipo: 'zzmp3', source: 'zzmp0/3', defects: [{ kind: 'required' }], hasRow: true },
		{
			tipo: 'zzmp4',
			source: 'zzmp0/4',
			defects: [{ kind: 'invalid' }, { kind: 'model_unresolved' }],
			hasRow: false,
		},
	];
	const defects = [
		{ source: 'zzmp0/8', tipo: 'zzmp8', kind: 'without_flag' },
		{ source: 'zzmp0/8', tipo: 'zzmp8', kind: 'required' },
	];

	it(`warning channels`, () => {
		assert.isFalse(state_has_warning({ inSync: true, held: [], machineNameDefects: [] }));
		assert.isTrue(state_has_warning({ held }));
		assert.isTrue(state_has_warning({ machineNameDefects: defects }));
		assert.isTrue(state_has_warning({ tldlessNodes: 1 }));
		assert.isTrue(state_has_warning({ modelRuleViolations: [{}] }));
	});

	it(`notes: held count, machine-name NODE count with named records`, () => {
		assert.equal(render_held_note(no_tool_labels, []), '');
		assert.isTrue(render_held_note(no_tool_labels, held).startsWith(' — 2 '));
		assert.equal(render_machine_name_note(no_tool_labels, []), '');
		const note = render_machine_name_note(no_tool_labels, defects);
		assert.isTrue(note.startsWith(' — 1 '), 'two findings on one node count one node');
		assert.include(
			note,
			'zzmp0/8 (without_flag, required)',
			'each record named once with its kinds',
		);
		assert.equal(
			held_node_text(no_tool_labels, held[1]),
			'zzmp4 (invalid, model_unresolved; no row)',
		);
		assert.equal(held_node_text(no_tool_labels, held[0]), 'zzmp3 (required)');
	});

	it(`paint_status: in sync + held → warn line, held list with record links`, async () => {
		const self = {
			selected_ontologies: ['zzmp'],
			get_tool_label: () => null,
			inspect_ontologies: async () => ({
				ok: true,
				data: {
					states: [
						{
							tld: 'zzmp',
							inSync: true,
							matrixNodes: 9,
							mainNodeOk: true,
							drift: [],
							held,
							machineNameDefects: defects,
						},
						{
							tld: 'zzok',
							inSync: true,
							matrixNodes: 1,
							mainNodeOk: true,
							drift: [],
							held: [],
							machineNameDefects: [],
						},
					],
				},
			}),
		};
		const container = document.createElement('div');
		document.body.appendChild(container);
		try {
			await paint_status(self, container);
			const checks = container.querySelectorAll('.status_checks > .check');
			assert.equal(checks.length, 2);
			assert.isTrue(
				checks[0].classList.contains('warn'),
				'held / findings are a warning, not drift',
			);
			assert.isTrue(checks[1].classList.contains('ok'));
			assert.include(checks[0].querySelector('.check_detail').textContent, ' — 2 ');
			assert.equal(
				checks[0].querySelectorAll('.check_detail a.record_link').length,
				1,
				'the named machine-name record is a link',
			);
			const lines = checks[0].querySelectorAll('.held_nodes > .held_node');
			assert.equal(lines.length, 2);
			const link = lines[0].querySelector('a.record_link');
			assert.equal(link.textContent, 'zzmp0/3');
			assert.include(link.getAttribute('href'), 'tipo=zzmp0');
			assert.include(lines[1].textContent, 'no row');
			assert.isNull(checks[1].querySelector('.held_nodes'), 'nothing held, no list');
		} finally {
			container.remove();
		}
	});
});

describe(`ONTOLOGY CONFIG — tool_ontology set_records`, () => {
	it(`render_set_records_result: summary, one linked line per held record, notes`, () => {
		window.__xss_fired = undefined;
		const container = document.createElement('div');
		render_set_records_result(
			container,
			{
				summary: 'OK. Request completed successfully for zzmp0 — 2 node(s) held (x)',
				errors: ['zzmp0/9: refused'],
				held: [
					{ section_tipo: 'zzmp0', section_id: 3, node: 'zzmp3', detail: "node 'zzmp3' held" },
					{ section_tipo: 'zzmp0', section_id: 4, node: 'zzmp4', detail: XSS },
				],
			},
			'Open',
		);
		const held = container.querySelector('.held_records');
		assert.isNotNull(held);
		const links = held.querySelectorAll('a.record_link');
		assert.deepEqual(
			[...links].map((link) => link.textContent),
			['zzmp0/3', 'zzmp0/4'],
		);
		assert.equal(
			container.querySelector('.msg').textContent,
			'OK. Request completed successfully for zzmp0 — 2 node(s) held (x)',
		);
		assert.equal(container.querySelector('.error a.record_link').textContent, 'zzmp0/9');
		assert.isNull(container.querySelector('img'), 'server text is never markup');
		assert.isUndefined(window.__xss_fired);
	});

	it(`render_set_records_result: no held list when held is empty`, () => {
		const container = document.createElement('div');
		render_set_records_result(container, { summary: 'OK', errors: [], held: [] }, 'Open');
		assert.isNull(container.querySelector('.held_records'));
		assert.isNull(container.querySelector('.error'));
		assert.equal(container.querySelector('.msg').textContent, 'OK');
	});

	it(`summary_lines`, () => {
		assert.deepEqual(summary_lines('a'), ['a']);
		assert.deepEqual(summary_lines(['a', 'b']), ['a', 'b']);
		assert.deepEqual(summary_lines(undefined), ['Unknown error']);
	});
});

// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, get_label */
/*eslint no-undef: "error"*/

/**
 * TEST_ONTOLOGY_CONFIG_BANNER
 * The edit form's machine-name configuration banner (staged machine-name config,
 * WC-2026-11-04-ontology-machine-names addenda 2026-12-07; client half of the
 * server gate test/unit/ontology_node_staged_config_native.test.ts G6).
 *
 * Wire consumed: the edit read stamps `config_state = {defects:[{kind,
 * components}], held}` on the record's sections entry; a save answers
 * `data.config_state` (ABSENT = unchanged, `defects: []` = complete).
 *
 * Legs: the pure state functions (normalize / merge / marked components /
 * banner model / kind labels), the DOM render (textContent only — neither a
 * hostile component label NOR a hostile served label, in any text slot: title,
 * kind line, note, held, complete line, component hint, ever becomes markup),
 * one link per component a defect names, the stale-mark sweep touching only the
 * marks this module placed (the inspector row inside the section wrapper keeps
 * its classes), the hint tied to its component's controls (aria-describedby),
 * the REAL section's 'save' subscription
 * (set, absent-unchanged, clear → complete line, other record / ok:false
 * ignored), component marks by instance lookup (class + hint, cleared on fix,
 * re-applied after a component re-render) and the REAL view_default_edit_section
 * render placing the banner before content_data, its paginator 'content'
 * re-render re-syncing the banner to the record now shown (both ways), and the
 * REAL section destroy releasing the marks observer (delete_self only).
 *
 * Backend-free situation: a synthetic section address `zzcfg0` / 1 and
 * synthetic component instances registered in the instance registry (removed
 * after each leg). The labels are the real served catalog (frame_runner loads
 * them): the kind sentences must be defined there.
 */

import { event_manager } from '../../../core/common/js/event_manager.js';
import { add_instance, delete_instance } from '../../../core/common/js/instances.js';
import {
	apply_component_marks,
	BANNER_CLASS,
	build_banner_model,
	CONFIG_INVALID_CLASS,
	config_hint_id,
	entry_config_state,
	HINT_CLASS,
	kind_label,
	marked_components,
	merge_config_state,
	normalize_config_state,
	on_record_save,
	paint_config_banner,
	release_config_banner,
	render_config_banner,
	sync_config_banner_from_data,
} from '../../../core/section/js/ontology_config_banner.js';
import { section } from '../../../core/section/js/section.js';
import { view_default_edit_section } from '../../../core/section/js/view_default_edit_section.js';

const SECTION_TIPO = 'zzcfg0';
const SECTION_ID = 1;
const NAME_TIPO = 'zzcfg43'; // stands in for the machine-name component
const FLAG_TIPO = 'zzcfg44'; // stands in for the use-machine-name flag
const HOSTILE = '<img src=x id=cfg_xss>';

const KINDS = [
	'without_flag',
	'required',
	'flag_mismatch',
	'invalid',
	'override_flag',
	'model_unresolved',
];

const DEFECTIVE = {
	defects: [{ kind: 'required', components: [FLAG_TIPO, NAME_TIPO] }],
	held: true,
};

const next_task = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Build a synthetic edit-section situation: a wrapper with content_data holding
 * one component wrapper per tipo, each registered as a component instance.
 */
const build_situation = (tipos, options = {}) => {
	const wrapper = document.createElement('section');
	wrapper.classList.add('wrapper_section', 'section', 'edit');
	const content_data = document.createElement('div');
	content_data.classList.add('content_data', 'edit');
	wrapper.appendChild(content_data);
	wrapper.content_data = content_data;
	document.body.appendChild(wrapper);

	const instances = tipos.map((tipo, i) => {
		const node = document.createElement('div');
		node.classList.add('wrapper_component', tipo);
		content_data.appendChild(node);
		const instance = {
			id: `cfg_banner_${tipo}_${i}_${Math.random().toString(36).slice(2)}`,
			type: 'component',
			model: 'component_input_text',
			tipo: tipo,
			section_tipo: options.section_tipo || SECTION_TIPO,
			section_id: options.section_id ?? SECTION_ID,
			mode: 'edit',
			label: options.label ?? `Label ${tipo}`,
			node: node,
		};
		add_instance(instance.id, instance);
		return instance;
	});

	const self = {
		mode: 'edit',
		section_tipo: SECTION_TIPO,
		section_id: SECTION_ID,
		node: wrapper,
		config_state: null,
		config_completed: false,
		config_banner_node: null,
		// the default edit view painted (an empty state) into this wrapper
		config_banner_wrapper: wrapper,
	};

	const teardown = () => {
		release_config_banner(self);
		for (const instance of instances) {
			delete_instance(instance.id);
		}
		wrapper.remove();
	};

	return { self, wrapper, content_data, instances, teardown };
}; //end build_situation

const save_event = (instance, api_response) => ({ instance, api_response });
const ok_answer = (config_state) => ({
	ok: true,
	data: config_state === undefined ? { data: [] } : { data: [], config_state },
});

describe('ONTOLOGY CONFIG BANNER: pure state', () => {
	it('normalize_config_state: absent / malformed is not a state; held only with defects', () => {
		assert.equal(normalize_config_state(undefined), null);
		assert.equal(normalize_config_state(null), null);
		assert.equal(normalize_config_state({}), null);
		assert.equal(normalize_config_state({ defects: 'x' }), null);
		assert.deepEqual(normalize_config_state({ defects: [], held: true }), {
			defects: [],
			held: false,
		});
		assert.deepEqual(
			normalize_config_state({
				defects: [{ kind: 'required', components: ['a', 7, ''] }, { kind: '' }, null],
				held: true,
			}),
			{ defects: [{ kind: 'required', components: ['a'] }], held: true },
		);
	});

	it('merge_config_state: absent = unchanged, set, set → clear marks completed, clear from nothing does not', () => {
		const set = normalize_config_state(DEFECTIVE);

		// absent keeps the previous state AND its completed flag
		assert.deepEqual(merge_config_state(set, false, undefined), {
			config_state: set,
			completed: false,
		});
		assert.deepEqual(merge_config_state(null, true, undefined), {
			config_state: null,
			completed: true,
		});

		// defects replace, completed resets
		assert.deepEqual(merge_config_state(null, true, DEFECTIVE), {
			config_state: set,
			completed: false,
		});

		// set → clear
		const cleared = merge_config_state(set, false, { defects: [], held: false });
		assert.deepEqual(cleared.config_state, { defects: [], held: false });
		assert.equal(cleared.completed, true);

		// clear on a record that never had defects: nothing to announce
		assert.equal(merge_config_state(null, false, { defects: [] }).completed, false);
	});

	it('entry_config_state reads the stamp of the addressed entry only', () => {
		const data = {
			entries: [
				{ section_tipo: 'other0', section_id: 1, config_state: DEFECTIVE },
				{ section_tipo: SECTION_TIPO, section_id: 1, config_state: DEFECTIVE },
			],
		};
		assert.deepEqual(
			entry_config_state(data, SECTION_TIPO, '1'),
			normalize_config_state(DEFECTIVE),
		);
		assert.equal(entry_config_state(data, SECTION_TIPO, 2), null);
		assert.equal(
			entry_config_state(
				{ entries: [{ section_tipo: SECTION_TIPO, section_id: 1 }] },
				SECTION_TIPO,
				1,
			),
			null,
		);
		assert.equal(entry_config_state(null, SECTION_TIPO, 1), null);
	});

	it('marked_components maps each tipo to its kinds, deduplicated', () => {
		const map = marked_components({
			defects: [
				{ kind: 'required', components: ['a', 'b'] },
				{ kind: 'without_flag', components: ['a'] },
				{ kind: 'required', components: ['a'] },
			],
		});
		assert.deepEqual(
			[...map.entries()],
			[
				['a', ['required', 'without_flag']],
				['b', ['required']],
			],
		);
		assert.equal(marked_components(null).size, 0);
	});

	it('kind_label: every kind has a served sentence; an unknown kind never shows its token', () => {
		for (const kind of KINDS) {
			const key = `ontology_config_kind_${kind}`;
			assert.isString(get_label[key], `label ${key} is served`);
			assert.isAbove(get_label[key].length, 0);
			assert.equal(kind_label(kind), get_label[key]);
		}
		assert.equal(kind_label('some_future_kind'), get_label.ontology_config_incomplete);
		assert.equal(kind_label('__proto__'), get_label.ontology_config_incomplete);
	});

	it('build_banner_model: none / incomplete (+held) / complete', () => {
		assert.equal(build_banner_model(null, false), null);
		assert.equal(build_banner_model({ defects: [], held: false }, false), null);

		const model = build_banner_model(normalize_config_state(DEFECTIVE), false);
		assert.equal(model.variant, 'incomplete');
		assert.equal(model.title, get_label.ontology_config_incomplete);
		assert.equal(model.note, get_label.ontology_config_incomplete_note);
		assert.equal(model.held, get_label.ontology_config_held);
		assert.deepEqual(model.lines, [
			{
				kind: 'required',
				text: get_label.ontology_config_kind_required,
				tipos: [FLAG_TIPO, NAME_TIPO],
			},
		]);

		const not_held = build_banner_model(
			{ defects: [{ kind: 'invalid', components: [] }], held: false },
			false,
		);
		assert.equal(not_held.held, null);
		assert.deepEqual(not_held.lines[0].tipos, []);

		assert.deepEqual(build_banner_model({ defects: [], held: false }, true), {
			variant: 'complete',
			text: get_label.ontology_config_complete_apply,
		});
	});
});

describe('ONTOLOGY CONFIG BANNER: DOM', () => {
	it('render_config_banner: text only, one line per defect, one link per component it names', () => {
		const focused = [];
		const banner = render_config_banner(
			build_banner_model(normalize_config_state(DEFECTIVE), false),
			{ component_label: () => HOSTILE, on_focus: (tipo) => focused.push(tipo) },
		);
		assert.isTrue(banner.classList.contains(BANNER_CLASS));
		assert.equal(banner.querySelector('#cfg_xss'), null, 'a component label never becomes markup');
		assert.equal(
			banner.querySelector('.ontology_config_title').textContent,
			get_label.ontology_config_incomplete,
		);
		const lines = banner.querySelectorAll('.ontology_config_defect');
		assert.equal(lines.length, 1);
		assert.equal(
			lines[0].querySelector('.ontology_config_kind').textContent,
			get_label.ontology_config_kind_required,
		);
		const links = lines[0].querySelectorAll('.ontology_config_link');
		assert.deepEqual(
			[...links].map((el) => el.dataset.tipo),
			[FLAG_TIPO, NAME_TIPO],
		);
		for (const link of links) {
			assert.equal(link.textContent, HOSTILE);
			link.click();
		}
		assert.deepEqual(focused, [FLAG_TIPO, NAME_TIPO]);
		assert.equal(
			banner.querySelector('.ontology_config_note').textContent,
			get_label.ontology_config_incomplete_note,
		);
		assert.equal(
			banner.querySelector('.ontology_config_held').textContent,
			get_label.ontology_config_held,
		);

		const not_held = render_config_banner(
			build_banner_model({ defects: [{ kind: 'invalid', components: [] }], held: false }, false),
		);
		assert.equal(
			not_held.querySelector('.ontology_config_held'),
			null,
			'no held line when not held',
		);
		assert.equal(
			not_held.querySelector('.ontology_config_link'),
			null,
			'no link without a component',
		);

		assert.equal(render_config_banner(null), null);
	});

	it('paint: banner before content_data; named components marked (class + hint), label from the instance', () => {
		const { self, wrapper, content_data, instances, teardown } = build_situation(
			[FLAG_TIPO, NAME_TIPO, 'zzcfg5'],
			{ label: HOSTILE },
		);
		try {
			self.config_state = normalize_config_state(DEFECTIVE);
			const banner = paint_config_banner(self, wrapper);
			assert.equal(banner.nextSibling, content_data, 'banner sits right before content_data');
			assert.equal(wrapper.querySelectorAll(`.${BANNER_CLASS}`).length, 1);
			assert.equal(banner.querySelector('.ontology_config_link').textContent, HOSTILE);
			assert.equal(wrapper.querySelector('#cfg_xss'), null);

			const [flag, name, other] = instances;
			for (const instance of [flag, name]) {
				assert.isTrue(
					instance.node.classList.contains(CONFIG_INVALID_CLASS),
					`${instance.tipo} marked`,
				);
				const hints = instance.node.querySelectorAll(`:scope>.${HINT_CLASS}`);
				assert.equal(hints.length, 1);
				// short: the full kind sentences live once, in the banner
				assert.equal(hints[0].textContent, get_label.ontology_config_incomplete);
				assert.equal(hints[0].id, config_hint_id(self, instance.tipo));
			}
			assert.isFalse(
				other.node.classList.contains(CONFIG_INVALID_CLASS),
				'an unnamed component is not marked',
			);

			// idempotent: a second paint keeps one banner and one hint per node
			paint_config_banner(self, wrapper);
			assert.equal(wrapper.querySelectorAll(`.${BANNER_CLASS}`).length, 1);
			assert.equal(flag.node.querySelectorAll(`.${HINT_CLASS}`).length, 1);
			assert.equal(apply_component_marks(self, wrapper), 2);
		} finally {
			teardown();
		}
	});

	it('hostile SERVED labels stay text in every slot (title, kind, note, held, complete, hint)', () => {
		const original = globalThis.get_label;
		const hostile = (slot) => `<img src=x id=cfg_lbl_${slot}>`;
		globalThis.get_label = Object.assign({}, original, {
			ontology_config_incomplete: hostile('title'),
			ontology_config_kind_required: hostile('kind'),
			ontology_config_incomplete_note: hostile('note'),
			ontology_config_held: hostile('held'),
			ontology_config_complete_apply: hostile('complete'),
		});
		const { self, wrapper, instances, teardown } = build_situation([FLAG_TIPO]);
		try {
			self.config_state = normalize_config_state(DEFECTIVE);
			const banner = paint_config_banner(self, wrapper);
			assert.equal(banner.querySelector('.ontology_config_title').textContent, hostile('title'));
			assert.equal(banner.querySelector('.ontology_config_kind').textContent, hostile('kind'));
			assert.equal(banner.querySelector('.ontology_config_note').textContent, hostile('note'));
			assert.equal(banner.querySelector('.ontology_config_held').textContent, hostile('held'));
			const hint = instances[0].node.querySelector(`:scope>.${HINT_CLASS}`);
			assert.equal(hint.textContent, hostile('title'));

			self.config_state = { defects: [], held: false };
			self.config_completed = true;
			const complete = paint_config_banner(self, wrapper);
			assert.equal(complete.textContent, hostile('complete'));

			assert.equal(
				document.querySelector('[id^="cfg_lbl_"]'),
				null,
				'no served label became an element',
			);
			assert.equal(wrapper.querySelector('img'), null);
		} finally {
			teardown();
			globalThis.get_label = original;
		}
	});

	it('the stale sweep clears only its own marks: the inspector row inside the wrapper keeps its classes', async () => {
		const { self, wrapper, instances, teardown } = build_situation([FLAG_TIPO]);
		// the inspector lives inside the section wrapper (view_default_edit_section)
		const inspector_row = document.createElement('span');
		inspector_row.classList.add('value', 'record_config', 'config_warn', CONFIG_INVALID_CLASS);
		wrapper.appendChild(inspector_row);
		try {
			self.config_state = normalize_config_state(DEFECTIVE);
			paint_config_banner(self, wrapper);
			assert.isTrue(instances[0].node.classList.contains(CONFIG_INVALID_CLASS));
			assert.isTrue(inspector_row.classList.contains(CONFIG_INVALID_CLASS), 'kept on paint');

			// the inspector fills its row after the paint (a childList mutation the marks observer sees)
			inspector_row.replaceChildren(document.createTextNode('row text'));
			await next_task();
			assert.isTrue(
				inspector_row.classList.contains(CONFIG_INVALID_CLASS),
				'kept on an observer pass',
			);
			assert.isTrue(inspector_row.classList.contains('config_warn'));

			// fixing the record clears the component mark, and still not the row
			self.config_state = { defects: [], held: false };
			paint_config_banner(self, wrapper);
			assert.isFalse(
				instances[0].node.classList.contains(CONFIG_INVALID_CLASS),
				'own mark cleared',
			);
			assert.isTrue(inspector_row.classList.contains(CONFIG_INVALID_CLASS), 'foreign mark kept');
		} finally {
			teardown();
		}
	});

	it('the hint describes the component controls (aria-describedby), other tokens kept, removed on fix', () => {
		const { self, wrapper, instances, teardown } = build_situation([FLAG_TIPO]);
		const input = document.createElement('input');
		input.setAttribute('aria-describedby', 'zz_other_hint');
		instances[0].node.appendChild(input);
		try {
			self.config_state = normalize_config_state(DEFECTIVE);
			paint_config_banner(self, wrapper);
			const id = config_hint_id(self, FLAG_TIPO);
			assert.isNotNull(document.getElementById(id));
			assert.deepEqual(input.getAttribute('aria-describedby').split(' '), ['zz_other_hint', id]);

			// idempotent: a second pass adds no duplicate token
			apply_component_marks(self, wrapper);
			assert.deepEqual(input.getAttribute('aria-describedby').split(' '), ['zz_other_hint', id]);

			self.config_state = { defects: [], held: false };
			paint_config_banner(self, wrapper);
			assert.equal(input.getAttribute('aria-describedby'), 'zz_other_hint');
			assert.isNull(document.getElementById(id));
		} finally {
			teardown();
		}
	});

	it('marks ignore components of another record', () => {
		const { self, wrapper, instances, teardown } = build_situation([FLAG_TIPO], { section_id: 2 });
		try {
			self.config_state = normalize_config_state(DEFECTIVE);
			paint_config_banner(self, wrapper);
			assert.isFalse(instances[0].node.classList.contains(CONFIG_INVALID_CLASS));
		} finally {
			teardown();
		}
	});

	it('a re-rendered component (new wrapper node) is marked again', async () => {
		const { self, wrapper, instances, teardown } = build_situation([FLAG_TIPO]);
		try {
			self.config_state = normalize_config_state(DEFECTIVE);
			paint_config_banner(self, wrapper);
			const instance = instances[0];
			assert.isTrue(instance.node.classList.contains(CONFIG_INVALID_CLASS));

			// full component re-render: a new wrapper replaces the old one
			const fresh = document.createElement('div');
			fresh.classList.add('wrapper_component', FLAG_TIPO);
			instance.node.replaceWith(fresh);
			instance.node = fresh;

			await next_task();
			assert.isTrue(
				fresh.classList.contains(CONFIG_INVALID_CLASS),
				'the new wrapper carries the mark',
			);
			assert.equal(fresh.querySelectorAll(`.${HINT_CLASS}`).length, 1);
		} finally {
			teardown();
		}
	});
});

describe('ONTOLOGY CONFIG BANNER: save answers', () => {
	it('on_record_save: set, absent unchanged, clear → complete line + marks removed', () => {
		const { self, wrapper, instances, teardown } = build_situation([FLAG_TIPO, NAME_TIPO]);
		try {
			const [flag] = instances;

			// set
			assert.isTrue(on_record_save(self, save_event(flag, ok_answer(DEFECTIVE))));
			const banner = wrapper.querySelector(`.${BANNER_CLASS}`);
			assert.isNotNull(banner);
			assert.isTrue(banner.classList.contains('incomplete'));
			assert.isNotNull(banner.querySelector('.ontology_config_held'));
			assert.isTrue(flag.node.classList.contains(CONFIG_INVALID_CLASS));

			// absent: unchanged (same node, same marks)
			assert.isFalse(on_record_save(self, save_event(flag, ok_answer(undefined))));
			assert.equal(
				wrapper.querySelector(`.${BANNER_CLASS}`),
				banner,
				'absent leaves the banner untouched',
			);
			assert.isTrue(flag.node.classList.contains(CONFIG_INVALID_CLASS));

			// clear
			assert.isTrue(
				on_record_save(self, save_event(flag, ok_answer({ defects: [], held: false }))),
			);
			const complete = wrapper.querySelectorAll(`.${BANNER_CLASS}`);
			assert.equal(complete.length, 1);
			assert.isTrue(complete[0].classList.contains('complete'));
			assert.equal(complete[0].textContent, get_label.ontology_config_complete_apply);
			assert.equal(wrapper.querySelectorAll(`.${CONFIG_INVALID_CLASS}`).length, 0, 'marks removed');
			assert.equal(wrapper.querySelectorAll(`.${HINT_CLASS}`).length, 0, 'hints removed');

			// absent after clear keeps the complete line
			on_record_save(self, save_event(flag, ok_answer(undefined)));
			assert.isTrue(wrapper.querySelector(`.${BANNER_CLASS}`).classList.contains('complete'));
		} finally {
			teardown();
		}
	});

	it('on_record_save ignores another record, a failed save, an unpainted and a non-edit section', () => {
		const { self, wrapper, teardown } = build_situation([]);
		try {
			const other_record = { section_tipo: SECTION_TIPO, section_id: 2 };
			const other_section = { section_tipo: 'zzcfg1', section_id: SECTION_ID };
			const this_record = { section_tipo: SECTION_TIPO, section_id: String(SECTION_ID) };
			assert.isFalse(on_record_save(self, save_event(other_record, ok_answer(DEFECTIVE))));
			assert.isFalse(on_record_save(self, save_event(other_section, ok_answer(DEFECTIVE))));
			assert.isFalse(
				on_record_save(
					self,
					save_event(this_record, { ok: false, data: { config_state: DEFECTIVE } }),
				),
			);
			assert.isFalse(on_record_save(self, save_event(this_record, null)));
			assert.equal(wrapper.querySelector(`.${BANNER_CLASS}`), null);

			const painted = self.config_banner_wrapper;
			self.config_banner_wrapper = null;
			assert.isFalse(
				on_record_save(self, save_event(this_record, ok_answer(DEFECTIVE))),
				'a section the default edit view never painted gets no banner',
			);
			self.config_banner_wrapper = painted;

			self.mode = 'list';
			assert.isFalse(on_record_save(self, save_event(this_record, ok_answer(DEFECTIVE))));
			self.mode = 'edit';
			assert.isTrue(
				on_record_save(self, save_event(this_record, ok_answer(DEFECTIVE))),
				'string section_id matches',
			);
		} finally {
			teardown();
		}
	});

	it('the REAL section subscribes the global save event in init', async () => {
		const { wrapper, instances, teardown } = build_situation([FLAG_TIPO]);
		const instance = new section();
		try {
			await instance.init({
				model: 'section',
				tipo: SECTION_TIPO,
				section_tipo: SECTION_TIPO,
				section_id: SECTION_ID,
				mode: 'edit',
				lang: 'lg-eng',
			});
			instance.node = wrapper;
			// what view_default_edit_section does on render: an unstamped read
			instance.data = { entries: [{ section_tipo: SECTION_TIPO, section_id: SECTION_ID }] };
			assert.equal(sync_config_banner_from_data(instance, wrapper), null, 'no stamp: no banner');

			event_manager.publish('save', save_event(instances[0], ok_answer(DEFECTIVE)));
			assert.isNotNull(
				wrapper.querySelector(`.${BANNER_CLASS}`),
				'the save answer painted the banner',
			);
			assert.isTrue(instances[0].node.classList.contains(CONFIG_INVALID_CLASS));

			event_manager.publish(
				'save',
				save_event(instances[0], ok_answer({ defects: [], held: false })),
			);
			assert.isTrue(wrapper.querySelector(`.${BANNER_CLASS}`).classList.contains('complete'));
		} finally {
			for (const token of instance.events_tokens || []) {
				event_manager.unsubscribe(token);
			}
			release_config_banner(instance);
			teardown();
		}
	});
});

describe('ONTOLOGY CONFIG BANNER: edit view render', () => {
	const fake_section = (data, record_node) => ({
		mode: 'edit',
		view: 'default',
		type: 'section',
		model: 'section',
		id: 'cfg_banner_section',
		tipo: SECTION_TIPO,
		section_tipo: SECTION_TIPO,
		section_id: SECTION_ID,
		inspector: false,
		filter: null,
		paginator: null,
		context: {},
		data: data,
		ar_instances: [{ render: async () => record_node }],
	});

	it('a stamped entry renders the banner before content_data and marks the component', async () => {
		const { instances, teardown } = build_situation([FLAG_TIPO]);
		const record_node = document.createElement('div');
		record_node.appendChild(instances[0].node);
		const self = fake_section(
			{
				entries: [{ section_tipo: SECTION_TIPO, section_id: SECTION_ID, config_state: DEFECTIVE }],
			},
			record_node,
		);
		try {
			const wrapper = await view_default_edit_section.render(self, {});
			const banner = wrapper.querySelector(`:scope>.${BANNER_CLASS}`);
			assert.isNotNull(banner, 'the banner is a direct child of the section wrapper');
			assert.equal(banner.nextSibling, wrapper.content_data);
			assert.equal(banner.querySelectorAll('.ontology_config_defect').length, 1);
			assert.isTrue(instances[0].node.classList.contains(CONFIG_INVALID_CLASS));
		} finally {
			release_config_banner(self);
			teardown();
		}
	});

	it('a paginator content re-render re-syncs the banner to the record now shown (both ways)', async () => {
		const { instances, teardown } = build_situation([FLAG_TIPO]);
		const record_node = document.createElement('div');
		record_node.appendChild(instances[0].node);
		const stamped = {
			entries: [{ section_tipo: SECTION_TIPO, section_id: SECTION_ID, config_state: DEFECTIVE }],
		};
		const self = fake_section(stamped, record_node);
		// the paginator's own swap (section.js / paginator): content replaces content_data
		const paginate = async (wrapper, section_id, data) => {
			self.section_id = section_id;
			self.data = data;
			const content = await view_default_edit_section.render(self, { render_level: 'content' });
			wrapper.content_data.replaceWith(content);
			wrapper.content_data = content;
			return content;
		};
		try {
			const wrapper = await view_default_edit_section.render(self, {});
			self.node = wrapper;
			assert.isNotNull(wrapper.querySelector(`:scope>.${BANNER_CLASS}`));

			// → an unstamped record: banner gone, state cleared, mark swept
			await paginate(wrapper, 2, { entries: [{ section_tipo: SECTION_TIPO, section_id: 2 }] });
			assert.isNull(
				wrapper.querySelector(`.${BANNER_CLASS}`),
				'the previous record banner never stays',
			);
			assert.equal(self.config_state, null);
			assert.isFalse(instances[0].node.classList.contains(CONFIG_INVALID_CLASS));

			// → back to the stamped record: banner before the NEW content_data, mark back
			await paginate(wrapper, SECTION_ID, stamped);
			const banner = wrapper.querySelector(`:scope>.${BANNER_CLASS}`);
			assert.isNotNull(banner);
			assert.equal(banner.nextSibling, wrapper.content_data);
			assert.equal(
				wrapper.querySelectorAll(`.${BANNER_CLASS}`).length,
				1,
				'one banner, never stacked',
			);
			assert.isTrue(instances[0].node.classList.contains(CONFIG_INVALID_CLASS));
		} finally {
			release_config_banner(self);
			teardown();
		}
	});

	it('section destroy (delete_self) releases the marks observer; a dependencies-only teardown keeps it', async () => {
		const make = () => {
			const instance = new section();
			instance.id = 'cfg_banner_destroy_' + Math.random().toString(36).slice(2);
			instance.events_tokens = [];
			instance.ar_instances = [];
			const observer = {
				disconnected: 0,
				disconnect() {
					this.disconnected++;
				},
			};
			instance.config_marks_observer = observer;
			return { instance, observer };
		};
		const kept = make();
		await kept.instance.destroy(false, true, false);
		assert.equal(kept.observer.disconnected, 0, 'the section lives on: its marks stay watched');
		assert.equal(kept.instance.config_marks_observer, kept.observer);

		const released = make();
		await released.instance.destroy(true, false, false);
		assert.equal(released.observer.disconnected, 1);
		assert.isNull(released.instance.config_marks_observer);
		release_config_banner(kept.instance);
	});

	it('an unstamped entry (any other record) renders no banner', async () => {
		const self = fake_section(
			{ entries: [{ section_tipo: SECTION_TIPO, section_id: SECTION_ID }] },
			document.createElement('div'),
		);
		const wrapper = await view_default_edit_section.render(self, {});
		assert.equal(wrapper.querySelector(`.${BANNER_CLASS}`), null);
		assert.equal(self.config_state, null);
	});
});

// @license-end

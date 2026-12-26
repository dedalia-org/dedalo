// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/

import { event_manager } from '../../common/js/event_manager.js';
import { instance_scope } from '../../common/js/lifecycle.js';

/**
 * ONTOLOGY_CONFIG_BANNER
 * The edit form's machine-name configuration banner (staged machine-name config,
 * WC-2026-11-04-ontology-machine-names addenda 2026-12-07).
 *
 * An ontology node record (`<tld>0`) or override record (`localontology0`) may be
 * saved with an INCOMPLETE machine-name configuration: the save commits, but the
 * node is not projected into dd_ontology until the configuration is complete. The
 * form must say so, persistently, for as long as it is true.
 *
 * Wire (the server owns the verdict, the client only paints it):
 *  - edit read: the `typo:'sections'` entry of the record carries
 *    `config_state = {defects:[{kind, components:[tipo…]}], held:boolean}` when the
 *    record is in machine-name scope and the rules are armed; absent otherwise.
 *  - save answer: `data.config_state`, same shape. ABSENT = unchanged (an out of
 *    scope save, or a fail-soft read), `defects: []` = complete.
 *
 * State on the section instance (never module-level: one per section):
 *  - self.config_state      normalized state | null
 *  - self.config_completed  true after a set → clear transition (shows the short
 *                           "update the ontology to apply it" line)
 *  - self.config_banner_wrapper  the section wrapper the default edit view
 *                           painted into (set by paint; a save repaints there —
 *                           a section the default edit view never rendered, e.g.
 *                           the graph view, gets no banner)
 *  - self.config_banner_node / self.config_marks_observer  DOM bookkeeping
 *  - self.config_marked_nodes  the component nodes THIS module marked (the stale
 *                           sweep clears only those — never a node another
 *                           feature styled, e.g. the inspector inside the wrapper)
 *
 * Text is ALWAYS textContent (labels and component labels are data).
 */

import { response_data } from '../../common/js/api_error.js';
import { get_all_instances } from '../../common/js/instances.js';
// imports
import { ui } from '../../common/js/ui.js';

/** Class set on every component wrapper a defect names. */
export const CONFIG_INVALID_CLASS = 'config_invalid';

/** Class of the banner element. */
export const BANNER_CLASS = 'ontology_config_banner';

/** Class of the inline hint appended to a marked component wrapper. */
export const HINT_CLASS = 'config_invalid_hint';

/**
 * KIND_LABELS
 * One operator sentence per defect kind. Static references (never
 * `get_label[variable]`) so labels_tripwire can verify every key exists; the
 * English literal is the offline fallback only.
 */
const KIND_LABELS = Object.freeze({
	without_flag: () =>
		get_label.ontology_config_kind_without_flag ||
		'A machine name is filled but "Use machine name" is No.',
	required: () =>
		get_label.ontology_config_kind_required ||
		'"Use machine name" is Yes but there is no machine name.',
	flag_mismatch: () =>
		get_label.ontology_config_kind_flag_mismatch ||
		'This model is named by a machine name: set "Use machine name" to Yes.',
	invalid: () => get_label.ontology_config_kind_invalid || 'The machine name is not valid.',
	override_flag: () =>
		get_label.ontology_config_kind_override_flag || 'An override cannot change "Use machine name".',
	model_unresolved: () =>
		get_label.ontology_config_kind_model_unresolved ||
		'The model does not resolve to an ontology node.',
});

const title_label = () =>
	get_label.ontology_config_incomplete || 'Machine-name configuration incomplete';
const note_label = () =>
	get_label.ontology_config_incomplete_note ||
	'Changes are saved but not applied to the ontology until the configuration is complete.';
const held_label = () =>
	get_label.ontology_config_held ||
	'Not applied: the ontology still holds the previous configuration.';
const complete_label = () =>
	get_label.ontology_config_complete_apply ||
	'Configuration complete — update the ontology to apply it.';

/**
 * KIND_LABEL
 * The translated operator sentence of a defect kind. An unknown kind (a newer
 * server) falls back to the banner title: never a raw engine token on screen.
 * @param {string} kind
 * @returns {string}
 */
export const kind_label = (kind) => {
	const resolver = Object.hasOwn(KIND_LABELS, kind) ? KIND_LABELS[kind] : null;

	return resolver ? resolver() : title_label();
}; //end kind_label

/**
 * NORMALIZE_CONFIG_STATE
 * Validate a wire `config_state` into the client shape. Anything that is not an
 * object with a `defects` array is NOT a state (returns null): the caller treats
 * it as absent. Malformed defect entries are dropped, component lists filtered
 * to strings.
 * @param {*} raw
 * @returns {{defects: Array<{kind: string, components: string[]}>, held: boolean}|null}
 */
export const normalize_config_state = (raw) => {
	if (!raw || typeof raw !== 'object' || !Array.isArray(raw.defects)) {
		return null;
	}

	const defects = raw.defects
		.filter(
			(el) => el && typeof el === 'object' && typeof el.kind === 'string' && el.kind.length > 0,
		)
		.map((el) => ({
			kind: el.kind,
			components: Array.isArray(el.components)
				? el.components.filter((tipo) => typeof tipo === 'string' && tipo.length > 0)
				: [],
		}));

	return {
		defects: defects,
		// held is meaningful only while something is wrong
		held: defects.length > 0 && raw.held === true,
	};
}; //end normalize_config_state

/**
 * MERGE_CONFIG_STATE
 * Pure transition of the banner state on a save answer.
 *  - incoming ABSENT (undefined / not a state): unchanged, `completed` kept.
 *  - incoming with defects: replaces the state, `completed` false.
 *  - incoming `defects: []`: state cleared; `completed` true when the previous
 *    state had defects (set → clear), otherwise kept as it was.
 * @param {Object|null} previous - normalized state (or null)
 * @param {boolean} previous_completed
 * @param {*} incoming - raw wire value (data.config_state)
 * @returns {{config_state: Object|null, completed: boolean}}
 */
export const merge_config_state = (previous, previous_completed, incoming) => {
	const next = normalize_config_state(incoming);
	if (next === null) {
		return { config_state: previous, completed: previous_completed === true };
	}

	if (next.defects.length > 0) {
		return { config_state: next, completed: false };
	}

	const had_defects = (previous?.defects?.length || 0) > 0;

	return {
		config_state: next,
		completed: had_defects || previous_completed === true,
	};
}; //end merge_config_state

/**
 * ENTRY_CONFIG_STATE
 * The edit read's stamp: `config_state` of the sections entry addressing
 * (section_tipo, section_id). Null when absent.
 * @param {Object|null} data - the section's `typo:'sections'` data item
 * @param {string} section_tipo
 * @param {string|number} section_id
 * @returns {Object|null} normalized state
 */
export const entry_config_state = (data, section_tipo, section_id) => {
	const entries = Array.isArray(data?.entries) ? data.entries : [];
	const entry = entries.find(
		(el) => el?.section_tipo === section_tipo && String(el?.section_id) === String(section_id),
	);

	return normalize_config_state(entry?.config_state);
}; //end entry_config_state

/**
 * MARKED_COMPONENTS
 * Map tipo → kinds naming it, in defect order (no duplicates).
 * @param {Object|null} config_state - normalized
 * @returns {Map<string, string[]>}
 */
export const marked_components = (config_state) => {
	const map = new Map();
	for (const defect of config_state?.defects || []) {
		for (const tipo of defect.components) {
			const kinds = map.get(tipo) || [];
			if (!kinds.includes(defect.kind)) {
				kinds.push(defect.kind);
			}
			map.set(tipo, kinds);
		}
	}

	return map;
}; //end marked_components

/**
 * BUILD_BANNER_MODEL
 * Pure view model of the banner. null = no banner.
 * @param {Object|null} config_state - normalized
 * @param {boolean} completed
 * @returns {Object|null}
 *   {variant:'incomplete', title, lines:[{kind, text, tipos:string[]}], note, held|null}
 *   | {variant:'complete', text}
 */
export const build_banner_model = (config_state, completed) => {
	const defects = config_state?.defects || [];
	if (defects.length > 0) {
		return {
			variant: 'incomplete',
			title: title_label(),
			lines: defects.map((defect) => ({
				kind: defect.kind,
				text: kind_label(defect.kind),
				// every component the defect names gets its link (in defect order)
				tipos: [...new Set(defect.components)],
			})),
			note: note_label(),
			held: config_state.held === true ? held_label() : null,
		};
	}

	if (completed === true) {
		return {
			variant: 'complete',
			text: complete_label(),
		};
	}

	return null;
}; //end build_banner_model

/**
 * RENDER_CONFIG_BANNER
 * Pure DOM render of a banner model (textContent only).
 * @param {Object|null} model - build_banner_model output
 * @param {Object} [options]
 * @param {Function} [options.component_label] - tipo → display text of the link
 * @param {Function} [options.on_focus] - tipo → focuses the component (link click)
 * @returns {HTMLElement|null}
 */
export const render_config_banner = (model, options = {}) => {
	if (!model) {
		return null;
	}

	const component_label = options.component_label || ((tipo) => tipo);
	const on_focus = options.on_focus || null;

	const banner = ui.create_dom_element({
		element_type: 'div',
		class_name: `${BANNER_CLASS} ${model.variant}`,
		role: 'status',
	});

	if (model.variant === 'complete') {
		ui.create_dom_element({
			element_type: 'div',
			class_name: 'ontology_config_complete',
			text_content: model.text,
			parent: banner,
		});
		return banner;
	}

	ui.create_dom_element({
		element_type: 'div',
		class_name: 'ontology_config_title',
		text_content: model.title,
		parent: banner,
	});

	const list = ui.create_dom_element({
		element_type: 'ul',
		class_name: 'ontology_config_defects',
		parent: banner,
	});
	for (const line of model.lines) {
		render_banner_line(line, list, component_label, on_focus);
	}

	ui.create_dom_element({
		element_type: 'div',
		class_name: 'ontology_config_note',
		text_content: model.note,
		parent: banner,
	});

	if (model.held) {
		ui.create_dom_element({
			element_type: 'div',
			class_name: 'ontology_config_held',
			text_content: model.held,
			parent: banner,
		});
	}

	return banner;
}; //end render_config_banner

/**
 * RENDER_BANNER_LINE
 * One defect line: the kind sentence + one link button per component it names.
 * @param {Object} line - {kind, text, tipos}
 * @param {HTMLElement} parent
 * @param {Function} component_label
 * @param {Function|null} on_focus
 * @returns {HTMLElement}
 */
const render_banner_line = (line, parent, component_label, on_focus) => {
	const item = ui.create_dom_element({
		element_type: 'li',
		class_name: 'ontology_config_defect',
		dataset: { kind: line.kind },
		parent: parent,
	});
	ui.create_dom_element({
		element_type: 'span',
		class_name: 'ontology_config_kind',
		text_content: line.text,
		parent: item,
	});

	for (const tipo of line.tipos || []) {
		const link = ui.create_dom_element({
			element_type: 'button',
			type: 'button',
			class_name: 'ontology_config_link',
			dataset: { tipo: tipo },
			text_content: component_label(tipo),
			parent: item,
		});
		if (on_focus) {
			link.addEventListener('click', (e) => {
				e.stopPropagation();
				on_focus(tipo);
			});
		}
	}

	return item;
}; //end render_banner_line

/**
 * FIND_COMPONENT_INSTANCES
 * The rendered edit component instances of `tipo` that belong to this section's
 * record AND live inside `wrapper` (looked up each time, so a re-rendered or
 * rebuilt component is found by its current node).
 * @param {Object} self - section instance
 * @param {HTMLElement|null} wrapper - the section wrapper to search in
 * @param {string} tipo
 * @returns {Array<Object>}
 */
export const find_component_instances = (self, wrapper, tipo) => {
	if (!wrapper) {
		return [];
	}

	return get_all_instances().filter(
		(el) =>
			el.type === 'component' &&
			el.tipo === tipo &&
			el.section_tipo === self.section_tipo &&
			String(el.section_id) === String(self.section_id) &&
			el.node &&
			wrapper.contains(el.node),
	);
}; //end find_component_instances

/**
 * APPLY_COMPONENT_MARKS
 * Idempotent: every wrapper named by a defect carries `config_invalid` and ONE
 * short hint (the full kind sentences are the banner's); every node an EARLIER
 * pass of this module marked and no longer named is cleared — only those
 * (self.config_marked_nodes): the section wrapper also holds nodes other features
 * style (the inspector), which this sweep must never touch. A no-op call mutates
 * nothing (the marks observer relies on it).
 * @param {Object} self - section instance
 * @param {HTMLElement|null} wrapper
 * @param {Function} [find] - (self, wrapper, tipo) → instances (test seam)
 * @returns {number} count of marked component nodes
 */
export const apply_component_marks = (self, wrapper, find = find_component_instances) => {
	if (!wrapper) {
		return 0;
	}

	const marks = marked_components(self.config_state);
	const keep = new Set();
	for (const tipo of marks.keys()) {
		const hint_id = config_hint_id(self, tipo);
		for (const instance of find(self, wrapper, tipo)) {
			mark_node(instance.node, hint_id);
			keep.add(instance.node);
		}
	}

	// clear stale marks of THIS module (a fixed defect, or a node no longer named)
	for (const node of self.config_marked_nodes || []) {
		if (!keep.has(node)) {
			unmark_node(node);
		}
	}
	self.config_marked_nodes = keep;

	return keep.size;
}; //end apply_component_marks

/**
 * CONFIG_HINT_ID
 * The DOM id of a component's hint (one per record + component).
 * @param {Object} self - section instance
 * @param {string} tipo
 * @returns {string}
 */
export const config_hint_id = (self, tipo) =>
	`config_hint_${self.section_tipo}_${self.section_id}_${tipo}`; //end config_hint_id

/** The controls of a component wrapper a hint describes (aria-describedby). */
const DESCRIBED_CONTROLS = 'input, select, textarea, [contenteditable="true"]';

/**
 * SET_DESCRIBED_BY
 * Add (or remove) `id` in the aria-describedby token list of every control of
 * `node`, keeping any other token.
 * @param {HTMLElement} node
 * @param {string} id
 * @param {boolean} on
 * @returns {void}
 */
const set_described_by = (node, id, on) => {
	for (const control of node.querySelectorAll(DESCRIBED_CONTROLS)) {
		const tokens = (control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
		const has = tokens.includes(id);
		if (on === has) {
			continue;
		}
		const next = on ? [...tokens, id] : tokens.filter((token) => token !== id);
		if (next.length > 0) {
			control.setAttribute('aria-describedby', next.join(' '));
		} else {
			control.removeAttribute('aria-describedby');
		}
	}
}; //end set_described_by

/**
 * MARK_NODE
 * Add the class + ONE short hint (replaced only when its text changes) and tie
 * the hint to the component's controls (aria-describedby). The hint is short on
 * purpose: the full kind sentences live once, in the banner.
 * @param {HTMLElement} node
 * @param {string} hint_id
 * @returns {void}
 */
const mark_node = (node, hint_id) => {
	if (!node.classList.contains(CONFIG_INVALID_CLASS)) {
		node.classList.add(CONFIG_INVALID_CLASS);
	}

	const text = title_label();
	const current = node.querySelector(`:scope>.${HINT_CLASS}`);
	if (!current || current.textContent !== text || current.id !== hint_id) {
		const hint = ui.create_dom_element({
			element_type: 'div',
			class_name: HINT_CLASS,
			id: hint_id,
			text_content: text,
		});
		if (current) {
			current.replaceWith(hint);
		} else {
			node.appendChild(hint);
		}
	}
	// (a re-rendered control has lost the token: re-tied on every pass)
	set_described_by(node, hint_id, true);
}; //end mark_node

/**
 * UNMARK_NODE
 * @param {HTMLElement} node
 * @returns {void}
 */
const unmark_node = (node) => {
	node.classList.remove(CONFIG_INVALID_CLASS);
	const hint = node.querySelector(`:scope>.${HINT_CLASS}`);
	if (hint) {
		if (hint.id) {
			set_described_by(node, hint.id, false);
		}
		hint.remove();
	}
}; //end unmark_node

/**
 * FOCUS_COMPONENT
 * Scroll to and activate the first rendered component of `tipo`.
 * @param {Object} self - section instance
 * @param {string} tipo
 * @returns {boolean} false when no rendered instance was found
 */
export const focus_component = (self, tipo) => {
	const instance = find_component_instances(self, self.node, tipo)[0];
	if (!instance) {
		return false;
	}
	instance.node.scrollIntoView({ block: 'center', behavior: 'smooth' });
	ui.component.activate(instance);

	return true;
}; //end focus_component

/**
 * COMPONENT_LABEL
 * Display text of a banner link: the rendered component's label, else its tipo.
 * @param {Object} self - section instance
 * @param {HTMLElement|null} wrapper
 * @param {string} tipo
 * @returns {string}
 */
const component_label = (self, wrapper, tipo) => {
	const instance = find_component_instances(self, wrapper, tipo)[0];
	const label = instance?.label || instance?.context?.label;

	return typeof label === 'string' && label.length > 0 ? label : tipo;
}; //end component_label

/**
 * PAINT_CONFIG_BANNER
 * Replace the section's banner from its current state and re-apply the marks.
 * The banner sits right before `wrapper.content_data`, so a 'content' render
 * (record page turn) that swaps content_data keeps it in place.
 * @param {Object} self - section instance
 * @param {HTMLElement|null} wrapper - the section wrapper (the NEW one on a full render)
 * @returns {HTMLElement|null} the banner node
 */
export const paint_config_banner = (self, wrapper) => {
	const model = build_banner_model(self.config_state, self.config_completed);
	const banner = render_config_banner(model, {
		component_label: (tipo) => component_label(self, wrapper, tipo),
		on_focus: (tipo) => focus_component(self, tipo),
	});

	if (self.config_banner_node) {
		self.config_banner_node.remove();
	}
	self.config_banner_node = banner;
	self.config_banner_wrapper = wrapper || null;
	if (banner && wrapper) {
		const anchor =
			wrapper.content_data && wrapper.content_data.parentNode === wrapper
				? wrapper.content_data
				: null;
		wrapper.insertBefore(banner, anchor);
	}

	apply_component_marks(self, wrapper);
	watch_component_marks(self, wrapper);

	return banner;
}; //end paint_config_banner

/**
 * WATCH_COMPONENT_MARKS
 * While a component is marked, re-apply the marks after any DOM change in the
 * section (a component re-render replaces its wrapper and loses the class).
 * Disconnected when nothing is marked.
 * @param {Object} self - section instance
 * @param {HTMLElement|null} wrapper
 * @returns {void}
 */
const watch_component_marks = (self, wrapper) => {
	const needed = wrapper && marked_components(self.config_state).size > 0;
	if (self.config_marks_observer && (!needed || self.config_marks_observer.wrapper !== wrapper)) {
		self.config_marks_observer.disconnect();
		self.config_marks_observer = null;
	}
	if (!needed || self.config_marks_observer) {
		return;
	}

	// (!) applied straight in the callback (one pass per mutation batch): the
	// pass is idempotent, so its own hint insertion triggers at most one more
	// batch that changes nothing — the observer settles by itself
	// (!) the INSTANCE scope: the wrapper outlives a content render, whose new
	// components are swapped in after this pass — only a live observer marks them
	const observer = instance_scope(self, event_manager).observer(
		new MutationObserver(() => {
			apply_component_marks(self, wrapper);
		}),
	);
	observer.observe(wrapper, { childList: true, subtree: true });
	observer.wrapper = wrapper;
	self.config_marks_observer = observer;
}; //end watch_component_marks

/**
 * SYNC_CONFIG_BANNER_FROM_DATA
 * Edit render: take the state from the read's sections entry (a fresh read of
 * the record — the completed line of an earlier record does not carry over).
 * Edit mode only; any other mode clears.
 * @param {Object} self - section instance
 * @param {HTMLElement|null} wrapper
 * @returns {HTMLElement|null} the banner node
 */
export const sync_config_banner_from_data = (self, wrapper) => {
	self.config_state =
		self.mode === 'edit' ? entry_config_state(self.data, self.section_tipo, self.section_id) : null;
	self.config_completed = false;

	return paint_config_banner(self, wrapper);
}; //end sync_config_banner_from_data

/**
 * ON_RECORD_SAVE
 * The section's global 'save' subscriber: a successful save of a component of
 * THIS record updates the banner from `data.config_state` (absent = unchanged).
 * @param {Object} self - section instance
 * @param {Object} options - the 'save' event payload {instance, api_response}
 * @returns {boolean} true when the state was taken from the answer
 */
export const on_record_save = (self, options) => {
	const instance = options?.instance;
	const api_response = options?.api_response;
	if (
		self.mode !== 'edit' ||
		!self.config_banner_wrapper ||
		!instance ||
		api_response?.ok !== true
	) {
		return false;
	}
	if (
		instance.section_tipo !== self.section_tipo ||
		String(instance.section_id) !== String(self.section_id)
	) {
		return false;
	}

	const incoming = response_data(api_response)?.config_state;
	if (normalize_config_state(incoming) === null) {
		return false; // absent: unchanged
	}

	const merged = merge_config_state(self.config_state, self.config_completed, incoming);
	self.config_state = merged.config_state;
	self.config_completed = merged.completed;
	paint_config_banner(self, self.config_banner_wrapper);

	return true;
}; //end on_record_save

/**
 * RELEASE_CONFIG_BANNER
 * Teardown: stop the marks observer.
 * @param {Object} self - section instance
 * @returns {void}
 */
export const release_config_banner = (self) => {
	if (self.config_marks_observer) {
		self.config_marks_observer.disconnect();
		self.config_marks_observer = null;
	}
}; //end release_config_banner

// @license-end

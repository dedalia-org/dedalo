// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_TOOL_LIFECYCLE_CYCLE
 * EVERY REGISTERED TOOL, one lifecycle cycle each (Q7.2):
 *   open → render → refresh ×3 → destroy, and the page must be left as the
 *   open found it (lifecycle_probe: global listeners, intervals, workers, live
 *   observers, event_manager subscriptions).
 *
 * THE TOOL LIST IS THE REGISTRY, not a hand list: `user_tools` (dd_tools_api)
 * answers every active tool of the tools register (dd1324) for the suite's
 * admin login. A tool added to the registry is in this cycle the day it is
 * registered.
 *
 * THE CALLER IS DERIVED TOO: each candidate caller on the test3 playground (the
 * section record and one component per model of elements.js, edit mode) is
 * built, and a tool is opened from the first one whose loaded tool list OFFERS
 * it — the same context the toolbar hands open_tool. A tool no test3 caller
 * offers is opened from the test3 section with the registry's context: its real
 * cycle, or its real failure when it needs a caller test3 does not have. The instance is created
 * the way view_modal creates it (same options, same id_variant scheme), so the
 * cycle is the tool's real lifecycle without the modal chrome.
 *
 * Kinds of a leak: the probe's growth kinds plus `late_error` (a step resumed
 * on the destroyed tool threw within SETTLE_MS — the stale-async class). A
 * late throw that lands OUTSIDE every tool's window is not lost: the capture
 * stays installed for the whole suite, and the last leg charges each stray
 * throw by its stack to the tool whose code threw.
 * A tool that leaks, or that cannot complete the cycle (no caller offers it, a
 * step throws, refuses or hangs — every failure names its step), is red unless
 * DISCLOSED in lifecycle_probe_reds.js, an open entry at THAT step with THAT
 * message; a partial cycle is still destroyed and still measured. Shrink-only:
 * a disclosed tool that is now clean, or completes again, is red until its
 * entry leaves, and a disclosed tool no run reaches is red as stale.
 *
 * HONEST LIMIT: the probe counts intervals, not timeouts. A self-rescheduling
 * `setTimeout` poll that outlives destroy and does not throw within the settle
 * window is not seen (lifecycle_probe.js header).
 *
 * Dialogs are stubbed (a real alert/confirm freezes the headless renderer) and
 * window.open refuses, for the whole suite only.
 */

import { response_data } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { get_instance } from '../../../core/common/js/instances.js';
import { elements, lang, section_id, section_tipo } from './elements.js';
import { lifecycle_probe } from './lifecycle_probe.js';
import {
	cycle_verdict,
	note_observed,
	PROBE_REDS,
	unexercised,
	unobserved_timing,
} from './lifecycle_probe_reds.js';

/** The registry floor: fewer active tools than this means the read went blind. */
const REGISTRY_FLOOR = 20;

/** One step of the cycle may not take longer than this (a hang is a failure). */
const STEP_TIMEOUT_MS = 20000;

/**
 * After destroy, how long the page is watched before it is measured: a step
 * that resumes on the destroyed tool (an await, a timer, an idle callback)
 * lands here, and a throw from it is `late_error` — the stale-async class.
 */
const SETTLE_MS = 300;

/** Refreshes per cycle: the accumulation class needs more than one. */
const REFRESHES = 3;

/**
 * LOAD_REGISTRY
 * Every active registered tool (dd_tools_api user_tools, admin login).
 * @returns {Promise<Array<Object>>} simple tool contexts
 */
const load_registry = async () => {
	const api_response = await data_manager.request({
		body: {
			action: 'user_tools',
			dd_api: 'dd_tools_api',
			options: {},
		},
	});
	const tools = response_data(api_response);
	if (!Array.isArray(tools)) {
		throw new Error(
			'user_tools did not answer a tool list: ' + JSON.stringify(api_response).slice(0, 300),
		);
	}
	return tools;
};

/**
 * WITH_TIMEOUT
 * @param {Promise} promise
 * @param {string} step
 * @returns {Promise}
 */
const with_timeout = (promise, step) => {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`timed out after ${STEP_TIMEOUT_MS} ms`)),
			STEP_TIMEOUT_MS,
		);
	});
	return Promise.race([promise, timeout])
		.catch((error) => {
			// every failure names its step: '<step>: <message>' (the open entries match on it)
			throw new Error(`${step}: ${(error && error.message) || String(error)}`);
		})
		.finally(() => clearTimeout(timer));
};

/**
 * OFFERED_TOOL_NAMES
 * @param {Object} caller - a built instance
 * @returns {Array<Object>} the tool contexts it offers
 */
const offered_tools = (caller) => {
	const tools = [
		...(Array.isArray(caller.tools) ? caller.tools : []),
		...(Array.isArray(caller.context?.tools) ? caller.context.tools : []),
	];
	return tools.filter((tool) => tool && typeof tool.name === 'string');
};

/**
 * RUN_CYCLE
 * open → render → refresh ×REFRESHES → destroy. Throws on the first failing
 * step, naming it.
 * @param {Object} caller
 * @param {Object} tool_context
 * @returns {Promise<void>}
 */
const run_cycle = async (caller, tool_context) => {
	const instance_options = Object.assign(
		{
			caller: caller,
			caller_options: null,
		},
		tool_context,
		{
			lang: caller.lang,
			type: 'tool',
			id_variant: caller.id_base + '_lifecycle_cycle',
		},
	);

	const container = document.createElement('div');
	container.className = 'lifecycle_cycle_container';
	document.body.appendChild(container);

	let instance = null;
	try {
		instance = await with_timeout(get_instance(instance_options), 'open');
		if (!instance) {
			throw new Error('open: get_instance returned nothing');
		}
		await with_timeout(instance.build(true), 'build');
		if (instance.status !== 'built') {
			throw new Error(`build: status is '${instance.status}', not 'built'`);
		}
		const node = await with_timeout(instance.render(), 'render');
		if (!node) {
			throw new Error('render: no node');
		}
		container.appendChild(node);
		for (let i = 1; i <= REFRESHES; i++) {
			const refreshed = await with_timeout(instance.refresh(), `refresh ${i}`);
			if (refreshed !== true) {
				throw new Error(
					`refresh ${i}: refused (${String(refreshed)}, status '${instance.status}')`,
				);
			}
		}
	} finally {
		if (instance && instance.status !== 'destroyed') {
			await with_timeout(instance.destroy(true, true, true), 'destroy');
		}
		container.remove();
	}
};

/**
 * TOOL_OF_STACK
 * The tool whose client code is on top of a stack (`/tools/<tool>/`), or null.
 * @param {string} stack
 * @returns {string|null}
 */
const tool_of_stack = (stack) => {
	const match = /\/tools\/(tool_[a-z0-9_]+)\//.exec(stack);
	return match ? match[1] : null;
};

const registry = await load_registry();

/**
 * The browser-local stores a tool may write while it runs (a list tool saves
 * its page size under `<tipo>_list`, a panel its open/closed status). The
 * cycle opens every tool on the SHARED test3 section, so it must leave these
 * stores exactly as it found them: measured, a tool left `test3_list` at limit
 * 1000 and a later suite (test_pinned_record_view) read it as its own page size.
 */
const RESTORED_LOCAL_STORES = ['pagination', 'status'];

/**
 * Every record of each store, keyed by store.
 * @returns {Promise<Map<string, Array<object>>|null>} null without IndexedDB
 */
const snapshot_local_stores = async () => {
	const db = await data_manager.get_local_db();
	if (!db) return null;
	const out = new Map();
	for (const store of RESTORED_LOCAL_STORES) {
		out.set(
			store,
			await new Promise((resolve, reject) => {
				const request = db.transaction([store], 'readonly').objectStore(store).getAll();
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			}),
		);
	}
	return out;
};

/**
 * Put each store back to its snapshot: clear, then write every saved record.
 * @param {Map<string, Array<object>>|null} snapshot
 * @returns {Promise<void>}
 */
const restore_local_stores = async (snapshot) => {
	if (!snapshot) return;
	const db = await data_manager.get_local_db();
	for (const [store, records] of snapshot) {
		await new Promise((resolve, reject) => {
			const transaction = db.transaction([store], 'readwrite');
			const object_store = transaction.objectStore(store);
			object_store.clear();
			for (const record of records) object_store.put(record);
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error);
		});
	}
};

describe('TOOL LIFECYCLE CYCLE — every registered tool (Q7.2)', function () {
	this.timeout(STEP_TIMEOUT_MS * (REFRESHES + 5));

	// the candidate callers, built once; tool name → first caller offering it
	const callers = [];
	let section_caller = null;
	const caller_of = new Map();
	const saved_dialogs = {};
	let saved_local_stores = null;

	// THE LATE-ERROR CAPTURE, installed for the whole suite: a throw inside a
	// tool's window (its cycle + SETTLE_MS) is charged to that tool; one that
	// lands outside every window is kept as STRAY and charged by its stack.
	let window_errors = null; // the open window's list, or null between windows
	let window_tool = null; // the tool whose window is open
	const stray_errors = [];
	let mocha_onerror = null;
	const capture = (text, stack) => {
		const trace = String(stack || '');
		const owner = tool_of_stack(trace);
		// a throw whose stack names ANOTHER tool is that tool's, wherever it lands
		if (window_errors !== null && (owner === null || owner === window_tool)) {
			window_errors.push(text);
		} else {
			stray_errors.push({ text, stack: trace });
		}
	};
	const on_error = (message, source, _line, _column, error) => {
		capture(String(message), (error && error.stack) || source);
		return true;
	};
	const on_rejection = (event) => {
		const reason = event.reason;
		capture(String((reason && reason.message) || reason), reason && reason.stack);
		event.preventDefault();
	};

	before(async function () {
		this.timeout(120000);

		saved_local_stores = await snapshot_local_stores();
		mocha_onerror = window.onerror;
		window.onerror = on_error;
		window.addEventListener('unhandledrejection', on_rejection);

		for (const name of ['alert', 'confirm', 'prompt', 'open']) {
			saved_dialogs[name] = window[name];
		}
		window.alert = () => {};
		window.confirm = () => false;
		window.prompt = () => null;
		window.open = () => null;

		await lifecycle_probe.warm();

		const candidates = [
			{
				model: 'section',
				tipo: section_tipo,
				section_tipo: section_tipo,
				section_id: section_id,
				mode: 'edit',
				lang: lang,
			},
			...elements.map((element) => ({
				model: element.model,
				tipo: element.tipo,
				section_tipo: element.section_tipo,
				section_id: element.section_id,
				mode: 'edit',
				lang: element.lang,
			})),
		];
		for (const candidate of candidates) {
			const caller = await get_instance(
				Object.assign({ id_variant: 'lifecycle_cycle_caller' }, candidate),
			);
			try {
				await caller.build(true);
			} catch (error) {
				console.warn('[tool lifecycle cycle] caller did not build:', candidate.model, error);
				continue;
			}
			callers.push(caller);
			if (candidate.model === 'section') {
				section_caller = caller;
			}
			for (const tool of offered_tools(caller)) {
				if (!caller_of.has(tool.name)) {
					caller_of.set(tool.name, { caller, tool_context: tool });
				}
			}
		}
	});

	after(async () => {
		for (const caller of callers) {
			await caller.destroy(true, true, true);
		}
		for (const [name, fn] of Object.entries(saved_dialogs)) {
			window[name] = fn;
		}
		window.removeEventListener('unhandledrejection', on_rejection);
		window.onerror = mocha_onerror;
		await restore_local_stores(saved_local_stores);
	});

	it(`the registry answers every active tool (floor ${REGISTRY_FLOOR})`, () => {
		assert.isAtLeast(
			registry.length,
			REGISTRY_FLOOR,
			'user_tools went blind: ' + registry.map((t) => t.name).join(', '),
		);
		const names = registry.map((tool) => tool.name);
		assert.equal(new Set(names).size, names.length, 'a tool is registered twice');
	});

	for (const registered of registry) {
		const key = `tool:${registered.name}`;

		it(`${registered.name}: open → render → refresh ×${REFRESHES} → destroy leaves nothing behind`, async () => {
			// the caller that offers it; else the test3 section with the registry's
			// own context (a tool whose natural caller is elsewhere still gets its
			// real cycle, and its real failure if it needs that caller)
			const offered =
				caller_of.get(registered.name) ||
				(section_caller ? { caller: section_caller, tool_context: registered } : null);
			if (!offered) {
				const verdict = cycle_verdict(key, 'open: no test3 caller built', []);
				assert.ok(verdict.ok, verdict.message);
				return;
			}

			const before_open = lifecycle_probe.snapshot();

			// this tool's window: its cycle and the settle after its destroy
			const late_errors = [];
			window_errors = late_errors;
			window_tool = registered.name;
			let failure = null;
			try {
				await run_cycle(offered.caller, offered.tool_context);
			} catch (error) {
				failure = (error && error.message) || String(error);
			}
			await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
			window_errors = null;
			window_tool = null;

			// measured whether or not the cycle completed: a partial cycle is destroyed too
			const delta = lifecycle_probe.delta(before_open);
			const kinds = lifecycle_probe.growth_kinds(delta);
			if (late_errors.length > 0) {
				kinds.push('late_error');
				kinds.sort();
			}
			const verdict = cycle_verdict(key, failure, kinds);
			assert.ok(
				verdict.ok,
				verdict.message +
					' ' +
					JSON.stringify(delta) +
					(late_errors.length ? ' late errors: ' + late_errors.join(' | ') : ''),
			);
		});
	}

	it('a late throw outside every window belongs to a tool disclosed with late_error', async () => {
		// the last tool's stale steps get the same settle as the others had
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
		const problems = [];
		for (const { text, stack } of stray_errors) {
			const owner = tool_of_stack(stack);
			if (owner === null) {
				problems.push(`unattributable late throw: ${text}`);
				continue;
			}
			note_observed(`tool:${owner}`, 'late_error');
			const listed = PROBE_REDS[`tool:${owner}`]?.kinds ?? [];
			if (!listed.includes('late_error')) {
				problems.push(
					`${owner} threw after its window, and its entry does not disclose late_error: ${text} @ ${stack.slice(0, 300)}`,
				);
			}
		}
		assert.deepEqual(problems, []);
	});

	it('every disclosed tool red was exercised by this run (a disclosure no run reaches is stale)', () => {
		assert.deepEqual(unexercised('tool:'), []);
	});

	it('every tool disclosed ONLY with timing kinds showed one in this run (else the entry is stale)', () => {
		assert.deepEqual(unobserved_timing('tool:'), []);
	});
});

// @license-end

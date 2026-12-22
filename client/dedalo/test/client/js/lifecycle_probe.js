// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global */
/*eslint no-undef: "error"*/

/**
 * LIFECYCLE_PROBE
 * Counts, in the page that runs a suite, the long-lived things an instance can
 * leave behind when it is destroyed (Q7.2). A suite takes `snapshot()` before
 * it creates an instance and asks `delta(before)` after it destroyed it: an
 * empty delta is the outcome "destroy undid everything".
 *
 * WHAT IS COUNTED (a key per kind, so a delta names what leaked):
 *   listener:<target>:<type>  listeners on the GLOBAL targets — window,
 *                             document, document.documentElement, document.body.
 *                             A listener on an element dies with the element and
 *                             is not counted. A listener ended by its signal or
 *                             by `once` leaves the count when the browser drops it.
 *   interval                  setInterval ids not cleared.
 *   worker                    Workers constructed and not terminated.
 *   observer:<kind>           Mutation/Resize/IntersectionObservers not
 *                             disconnected that still observe a node IN THE
 *                             DOCUMENT. An observer whose every target left the
 *                             document is unreachable with them and is not a
 *                             leak (the browser collects both).
 *   event:<name>              event_manager subscriptions.
 *
 * Page singletons a page installs lazily (the one tooltip, the a11y control
 * observer) are installed by `warm()` before a suite's first baseline; they
 * are page_lifetime, not a leak of whichever instance triggered them first.
 *
 * HONEST LIMITS:
 *   - It sees what is registered AFTER `install()`. A suite imports this
 *     module, which installs on evaluation; the baseline is taken per test, so
 *     a module-level registration made before the install is outside every
 *     delta (and is page-lifetime by construction).
 *   - A worker that ends itself (`self.close()` inside the worker) is still
 *     counted: only `terminate()` is visible from the page.
 *   - Listener aliases are by identity: the same (type, fn, capture) added
 *     twice is one listener, exactly as the browser does.
 *   - TIMEOUTS AND ANIMATION FRAMES ARE NOT COUNTED. A self-rescheduling
 *     `setTimeout` poll (or a requestAnimationFrame loop) that outlives destroy
 *     is invisible unless it throws inside a settle window (`late_error`). A
 *     pending-timeout count would charge every in-flight debounce; the owned
 *     form is `scope.timeout` / `scope.interval`, and the static census
 *     (client_lifecycle_census_tripwire) does not see timeouts either.
 *
 * Patches the realm's own prototypes once (idempotent: a second import reuses
 * the installed probe). Test-only: nothing under core/ imports it.
 */

import { event_manager } from '../../../core/common/js/event_manager.js';

/**
 * GLOBAL_TARGET_LABEL
 * @param {Object} target
 * @returns {string|null} the label of a global target, null for any other
 */
const global_target_label = (target) => {
	if (target === window) return 'window';
	if (target === document) return 'document';
	if (target === document.documentElement) return 'html';
	if (target === document.body) return 'body';
	return null;
};

/**
 * CAPTURE_OF
 * @param {boolean|Object|undefined} opts
 * @returns {boolean}
 */
const capture_of = (opts) => (typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture));

/**
 * INSTALL
 * Patch the realm once and return the probe.
 * @returns {Object} {snapshot, delta, format}
 */
const install = () => {
	if (window.__dedalo_lifecycle_probe) {
		return window.__dedalo_lifecycle_probe;
	}

	// listeners: label → `${type}|${capture}` → Set(fn)
	const listeners = new Map();
	const native_add = EventTarget.prototype.addEventListener;
	const native_remove = EventTarget.prototype.removeEventListener;

	const untrack = (label, type, fn, capture) => {
		const by_key = listeners.get(label);
		const set = by_key && by_key.get(type + '|' + capture);
		if (set) {
			set.delete(fn);
		}
	};

	EventTarget.prototype.addEventListener = function (type, fn, opts) {
		native_add.call(this, type, fn, opts);
		const label = fn ? global_target_label(this) : null;
		if (!label) {
			return;
		}
		const signal = opts && typeof opts === 'object' ? opts.signal : null;
		if (signal && signal.aborted) {
			return; // the browser did not add it
		}
		const capture = capture_of(opts);
		const key = type + '|' + capture;
		if (!listeners.has(label)) {
			listeners.set(label, new Map());
		}
		const by_key = listeners.get(label);
		if (!by_key.has(key)) {
			by_key.set(key, new Set());
		}
		by_key.get(key).add(fn);
		if (signal) {
			native_add.call(signal, 'abort', () => untrack(label, type, fn, capture), { once: true });
		}
		if (opts && typeof opts === 'object' && opts.once === true) {
			// fires right after the original: the browser has dropped it
			native_add.call(this, type, () => untrack(label, type, fn, capture), { once: true, capture });
		}
	};

	EventTarget.prototype.removeEventListener = function (type, fn, opts) {
		native_remove.call(this, type, fn, opts);
		const label = fn ? global_target_label(this) : null;
		if (label) {
			untrack(label, type, fn, capture_of(opts));
		}
	};

	// intervals
	const intervals = new Set();
	const native_set_interval = window.setInterval;
	const native_clear_interval = window.clearInterval;
	window.setInterval = (...args) => {
		const id = native_set_interval.apply(window, args);
		intervals.add(id);
		return id;
	};
	window.clearInterval = (id) => {
		intervals.delete(id);
		return native_clear_interval.call(window, id);
	};

	// workers
	const workers = new Set();
	const NativeWorker = window.Worker;
	if (typeof NativeWorker === 'function') {
		const TrackedWorker = class extends NativeWorker {
			constructor(...args) {
				super(...args);
				workers.add(this);
			}
			terminate() {
				workers.delete(this);
				return super.terminate();
			}
		};
		window.Worker = TrackedWorker;
	}

	// observers: observer → Set(target)
	const observers = new Map();
	const observer_kinds = ['MutationObserver', 'ResizeObserver', 'IntersectionObserver'];
	for (const kind of observer_kinds) {
		const Ctor = window[kind];
		if (typeof Ctor !== 'function') {
			continue;
		}
		const proto = Ctor.prototype;
		const native_observe = proto.observe;
		const native_disconnect = proto.disconnect;
		const native_unobserve = proto.unobserve;
		proto.observe = function (target, ...rest) {
			const result = native_observe.call(this, target, ...rest);
			if (!observers.has(this)) {
				observers.set(this, { kind, targets: new Set() });
			}
			observers.get(this).targets.add(target);
			return result;
		};
		proto.disconnect = function () {
			observers.delete(this);
			return native_disconnect.call(this);
		};
		if (typeof native_unobserve === 'function') {
			proto.unobserve = function (target) {
				const entry = observers.get(this);
				if (entry) {
					entry.targets.delete(target);
					if (entry.targets.size === 0) {
						observers.delete(this);
					}
				}
				return native_unobserve.call(this, target);
			};
		}
	}

	/**
	 * SNAPSHOT
	 * @returns {Object} key → count (only non-zero keys)
	 */
	const snapshot = () => {
		const counts = {};
		const bump = (key, n = 1) => {
			counts[key] = (counts[key] || 0) + n;
		};
		for (const [label, by_key] of listeners) {
			for (const [key, set] of by_key) {
				if (set.size > 0) {
					bump('listener:' + label + ':' + key.split('|')[0], set.size);
				}
			}
		}
		if (intervals.size > 0) {
			bump('interval', intervals.size);
		}
		if (workers.size > 0) {
			bump('worker', workers.size);
		}
		for (const { kind, targets } of observers.values()) {
			let live = false;
			for (const target of targets) {
				if (target && target.isConnected) {
					live = true;
					break;
				}
			}
			if (live) {
				bump('observer:' + kind);
			}
		}
		const events = event_manager.get_events();
		for (let i = 0; i < events.length; i++) {
			bump('event:' + events[i].event_name);
		}
		return counts;
	};

	/**
	 * DELTA
	 * What grew (or shrank) since `before`.
	 * @param {Object} before - a snapshot
	 * @param {Object} [after] - defaults to a fresh snapshot
	 * @returns {Object} key → signed difference (only non-zero keys)
	 */
	const delta = (before, after = snapshot()) => {
		const out = {};
		const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
		for (const key of keys) {
			const diff = (after[key] || 0) - (before[key] || 0);
			if (diff !== 0) {
				out[key] = diff;
			}
		}
		return out;
	};

	/**
	 * GROWTH_KINDS
	 * The kinds of a delta that GREW — the leak verdict. Every event_manager
	 * name folds into ONE kind, `event_manager` (event names carry instance
	 * ids, so a disclosed red must not name one run's id); the full delta still
	 * says which names. A count that FELL is not a leak (something older was
	 * cleaned meanwhile) and is not a kind.
	 * @param {Object} d - a delta
	 * @returns {Array<string>} sorted, unique
	 */
	const growth_kinds = (d) => {
		const kinds = new Set();
		for (const [key, diff] of Object.entries(d)) {
			if (diff > 0) {
				kinds.add(key.startsWith('event:') ? 'event_manager' : key);
			}
		}
		return [...kinds].sort();
	};

	/**
	 * WARM
	 * Install the page's lazy SINGLETONS before a baseline is taken, so their
	 * once-per-page install is not charged to the first instance that happens
	 * to trigger it. Today: the a11y control observer (a11y.js
	 * ensure_control_observer, created by the first label_group — before this,
	 * the first tool or component with a labelled field was charged a
	 * MutationObserver: tool_lang, component_3d) and the one page tooltip
	 * (ui.activate_tooltips creates ui.tooltip on the first edit render, with its
	 * document safety net and its observer) — listed in WARMED
	 * (lifecycle_probe_reds.js), which the census tripwire holds to its reasoned
	 * page_lifetime set (scripts/lib/client_lifecycle_census.ts PAGE_LIFETIME):
	 * a new install here is a WARMED entry. Idempotent.
	 * @returns {Promise<void>}
	 */
	const warm = async () => {
		const { label_group } = await import('../../../core/common/js/a11y.js');
		const group = document.createElement('div');
		label_group(group, group.appendChild(document.createElement('span')));
		const { ui } = await import('../../../core/common/js/ui.js');
		if (ui.tooltip) {
			return;
		}
		const host = document.createElement('div');
		const button = document.createElement('span');
		button.className = 'button';
		button.title = 'lifecycle probe warm-up';
		host.appendChild(button);
		document.body.appendChild(host);
		try {
			// the tooltip library loads asynchronously: activate until it landed
			for (let i = 0; i < 100 && !ui.tooltip; i++) {
				ui.activate_tooltips(host);
				if (!ui.tooltip) {
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
			}
		} finally {
			host.remove();
		}
	};

	const probe = Object.freeze({ snapshot, delta, growth_kinds, warm });
	window.__dedalo_lifecycle_probe = probe;

	return probe;
}; //end install

export const lifecycle_probe = install();

// @license-end

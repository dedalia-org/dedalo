// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global */
/*eslint no-undef: "error"*/

/**
 * LIFECYCLE
 * Ownership of the long-lived things a client instance starts: listeners on
 * global targets (document, window, body), timers, workers, observers,
 * event_manager subscriptions and in-flight async work.
 *
 * WHY. A listener added to an element dies with the element. A listener added
 * to `document`, an interval, a Worker or an observer does not: it lives until
 * something removes it. When nothing owns it, a destroyed tool keeps running,
 * and every refresh adds another copy. A SCOPE is that owner: everything
 * registered through it is undone by one `dispose()`.
 *
 * TWO LIFETIMES on every common instance (common.js):
 *   self.scope         init → destroy. For what the instance owns for its
 *                      whole life (a shortcut, a worker, a poll).
 *   self.render_scope  one render pass. Renewed by EVERY render pass (full or
 *                      content) and by a destroying refresh, so what a render
 *                      registers is undone before the next render registers
 *                      it again. A wrapper-level registration that must
 *                      outlive a content render belongs in self.scope.
 *                      A render or refresh that resumes after destroy gets a
 *                      scope born disposed.
 * destroy (do_delete_self) disposes render_scope, then scope, before anything
 * else is torn down. Use `instance_scope(self)` / `render_scope_of(self)` to
 * reach them: both work on an instance whose own init never ran common.init.
 *
 * THE CONTRACT OF dispose():
 *   - idempotent: the second call does nothing;
 *   - LIFO: the last registration is undone first;
 *   - isolated: a disposer that throws is logged and the rest still run;
 *   - final: a registration made after dispose is undone AT ONCE (a late
 *     async step that registers on a destroyed instance leaks nothing).
 *
 * STALE ASYNC. `is_current()` is false once the scope is disposed. Keep the
 * scope you started with and ask it after the await:
 *   const scope = render_scope_of(self)
 *   const data  = await load()
 *   if (!scope.is_current()) return // a newer render or a destroy happened
 *
 * Gates: the primitive's browser suite test/client/js/test_lifecycle_scope.js;
 * test/unit/client_lifecycle_census_tripwire.test.ts (common.js really
 * disposes; every long-lived registration in the client is owned or reasoned).
 *
 * No DOM at module level and no imports: the event_manager is handed to
 * `subscribe` by the scope's creator when it needs one (common.js does).
 */

/**
 * NOOP
 * The release a registration returns when there is nothing left to release.
 * @returns {void}
 */
const noop = () => {};

/**
 * RUN_ISOLATED
 * Run one disposer, never letting it stop the others.
 * @param {Function} fn
 * @param {Array<Error>} errors - receives the failure, if any
 * @returns {void}
 */
const run_isolated = (fn, errors) => {
	try {
		fn();
	} catch (error) {
		errors.push(error);
		console.error('[lifecycle] a disposer failed:', error);
	}
};

/**
 * LISTENER_OPTIONS
 * The caller's listener options with the scope's signal added. A caller signal
 * is kept too: either one ending removes the listener.
 * @param {boolean|Object|undefined} opts
 * @param {AbortSignal} signal
 * @returns {Object}
 */
const listener_options = (opts, signal) => {
	const options = typeof opts === 'boolean' ? { capture: opts } : Object.assign({}, opts || {});
	options.signal =
		options.signal && typeof AbortSignal.any === 'function'
			? AbortSignal.any([signal, options.signal])
			: signal;
	return options;
};

/**
 * CREATE_SCOPE
 * A new, live scope.
 *
 * Every registration method returns a release: calling it undoes that one
 * registration now (idempotent) and removes it from the scope.
 *
 * @param {Object} [options]
 * @param {Object} [options.event_manager] - the bus `subscribe` uses
 * @param {string} [options.label] - shown in disposer error logs
 * @returns {Object} scope
 *   signal {AbortSignal} aborted on dispose — hand it to fetch / listeners
 *   add(disposer) → release
 *   listen(target, type, fn, opts) → release
 *   timeout(fn, ms) → release
 *   interval(fn, ms) → release
 *   worker(worker) → the worker (terminated on dispose)
 *   observer(observer) → the observer (disconnected on dispose)
 *   subscribe(event_name, fn) → event_manager token, or null after dispose
 *   is_current() → boolean
 *   dispose() → Array<Error> (the disposers that threw; empty normally)
 */
export const create_scope = (options = {}) => {
	const bus = options.event_manager || null;
	const controller = new AbortController();
	// insertion-ordered; a release deletes its own entry, so a long-lived scope
	// that starts and clears many timeouts does not grow
	const disposers = new Set();
	let disposed = false;

	/**
	 * ADD
	 * Register a disposer. After dispose it runs at once.
	 * @param {Function} disposer
	 * @returns {Function} release
	 */
	const add = (disposer) => {
		if (typeof disposer !== 'function') {
			throw new TypeError('[lifecycle] add: the disposer must be a function');
		}
		if (disposed) {
			run_isolated(disposer, []);
			return noop;
		}
		let released = false;
		const entry = () => {
			if (released) {
				return;
			}
			released = true;
			disposers.delete(entry);
			disposer();
		};
		disposers.add(entry);
		return entry;
	};

	/**
	 * LISTEN
	 * addEventListener, removed on dispose (explicitly AND through the signal,
	 * so a target that outlives a thrown disposer is still cleaned).
	 * @param {EventTarget} target
	 * @param {string} type
	 * @param {Function|Object} fn
	 * @param {boolean|Object} [opts]
	 * @returns {Function} release
	 */
	const listen = (target, type, fn, opts) => {
		if (disposed) {
			return noop;
		}
		const options = listener_options(opts, controller.signal);
		target.addEventListener(type, fn, options);
		return add(() => {
			target.removeEventListener(type, fn, { capture: options.capture === true });
		});
	};

	/**
	 * TIMEOUT
	 * setTimeout, cleared on dispose; the entry leaves the scope when it fires.
	 * @param {Function} fn
	 * @param {number} ms
	 * @returns {Function} release
	 */
	const timeout = (fn, ms) => {
		if (disposed) {
			return noop;
		}
		let release = noop;
		const id = setTimeout(() => {
			disposers.delete(release);
			fn();
		}, ms);
		release = add(() => clearTimeout(id));
		return release;
	};

	/**
	 * INTERVAL
	 * setInterval, cleared on dispose.
	 * @param {Function} fn
	 * @param {number} ms
	 * @returns {Function} release
	 */
	const interval = (fn, ms) => {
		if (disposed) {
			return noop;
		}
		const id = setInterval(fn, ms);
		return add(() => clearInterval(id));
	};

	/**
	 * WORKER
	 * Own a Worker: terminated on dispose (at once after dispose).
	 * @param {Worker} worker
	 * @returns {Worker}
	 */
	const worker = (worker) => {
		add(() => worker.terminate());
		return worker;
	};

	/**
	 * OBSERVER
	 * Own a Mutation/Resize/IntersectionObserver: disconnected on dispose.
	 * @param {Object} observer
	 * @returns {Object} the observer
	 */
	const observer = (observer) => {
		add(() => observer.disconnect());
		return observer;
	};

	/**
	 * SUBSCRIBE
	 * event_manager.subscribe, unsubscribed on dispose.
	 * @param {string} event_name
	 * @param {Function} fn
	 * @returns {string|null} token, null when the scope is already disposed
	 */
	const subscribe = (event_name, fn) => {
		if (!bus) {
			throw new Error('[lifecycle] subscribe: this scope was created without an event_manager');
		}
		if (disposed) {
			return null;
		}
		const token = bus.subscribe(event_name, fn);
		add(() => bus.unsubscribe(token));
		return token;
	};

	/**
	 * IS_CURRENT
	 * @returns {boolean} false once disposed
	 */
	const is_current = () => !disposed;

	/**
	 * DISPOSE
	 * Undo every registration, last first. Idempotent.
	 * @returns {Array<Error>} the disposers that threw
	 */
	const dispose = () => {
		const errors = [];
		if (disposed) {
			return errors;
		}
		disposed = true;
		const ordered = Array.from(disposers).reverse();
		disposers.clear();
		for (let i = 0; i < ordered.length; i++) {
			run_isolated(ordered[i], errors);
		}
		// last: anything bound only to the signal (fetches, listeners a disposer
		// failed to remove) ends here
		run_isolated(() => controller.abort(), errors);
		if (errors.length > 0 && options.label) {
			console.error(`[lifecycle] ${options.label}: ${errors.length} disposer(s) failed`);
		}
		return errors;
	};

	return Object.freeze({
		get signal() {
			return controller.signal;
		},
		get disposed() {
			return disposed;
		},
		get size() {
			return disposers.size;
		},
		add,
		listen,
		timeout,
		interval,
		worker,
		observer,
		subscribe,
		is_current,
		dispose,
	});
}; //end create_scope

/**
 * CREATE_DISPOSED_SCOPE
 * A scope that is already disposed: everything registered on it is undone at
 * once. What a destroyed instance hands out.
 * @param {Object} [options] - as create_scope
 * @returns {Object} scope
 */
export const create_disposed_scope = (options = {}) => {
	const scope = create_scope(options);
	scope.dispose();
	return scope;
}; //end create_disposed_scope

/**
 * INSTANCE_SCOPE
 * The init → destroy scope of a common instance. Created on first use for an
 * instance whose init does not run common.init; a destroyed instance gets a
 * disposed one (so a late registration leaks nothing).
 * @param {Object} instance
 * @param {Object} [event_manager] - bus for scope.subscribe
 * @returns {Object} scope
 */
export const instance_scope = (instance, event_manager) => {
	if (!instance.scope) {
		instance.scope =
			instance.status === 'destroyed'
				? create_disposed_scope({ event_manager, label: instance.id })
				: create_scope({ event_manager, label: instance.id });
	}
	return instance.scope;
}; //end instance_scope

/**
 * RENDER_SCOPE_OF
 * The current render-pass scope of a common instance (see the module header).
 * @param {Object} instance
 * @param {Object} [event_manager]
 * @returns {Object} scope
 */
export const render_scope_of = (instance, event_manager) => {
	if (!instance.render_scope) {
		instance.render_scope = has_ended(instance)
			? create_disposed_scope({ event_manager, label: instance.id })
			: create_scope({ event_manager, label: instance.id });
	}
	return instance.render_scope;
}; //end render_scope_of

/**
 * HAS_ENDED
 * Is the instance's life over? Destroyed, or past the first step of its
 * destroy (its own scope disposed, the status not yet written). A render or a
 * refresh that resumes after that point must not start a live scope.
 * @param {Object} instance
 * @returns {boolean}
 */
export const has_ended = (instance) =>
	instance.status === 'destroyed' || instance.scope?.disposed === true; //end has_ended

/**
 * RENEW_RENDER_SCOPE
 * End the current render pass's scope and start a new one. Called by every
 * common.render pass and by a destroying common.refresh. On an instance whose life is over
 * (a render or refresh that resumed after destroy) the new scope is born
 * DISPOSED: what that stale pass registers is undone at once.
 * @param {Object} instance
 * @param {Object} [event_manager]
 * @returns {Object} the new scope
 */
export const renew_render_scope = (instance, event_manager) => {
	if (instance.render_scope) {
		instance.render_scope.dispose();
	}
	instance.render_scope = has_ended(instance)
		? create_disposed_scope({ event_manager, label: instance.id })
		: create_scope({ event_manager, label: instance.id });
	return instance.render_scope;
}; //end renew_render_scope

/**
 * DISPOSE_INSTANCE_SCOPES
 * The first step of an instance's destroy: the render pass's scope, then the
 * instance's own. Both stay on the instance, disposed, so a registration that
 * arrives later is undone at once.
 * @param {Object} instance
 * @param {Object} [event_manager]
 * @returns {Array<Error>} every disposer that threw
 */
export const dispose_instance_scopes = (instance, event_manager) => {
	const errors = [];
	errors.push(...render_scope_of(instance, event_manager).dispose());
	errors.push(...instance_scope(instance, event_manager).dispose());
	return errors;
}; //end dispose_instance_scopes

/**
 * CREATE_SHARED_RESOURCE
 * A refcounted singleton (a translation model, a shared worker): created on
 * the first acquire, released when the last holder lets go. Each holder
 * registers its release in ITS OWN scope, so a destroyed holder can never pin
 * the resource and a living holder can never lose it to another's destroy.
 *
 *   const model = create_shared_resource({
 *     create  : () => new Worker(url),
 *     release : (worker) => worker.terminate()
 *   })
 *   const {value} = model.acquire(instance_scope(self))
 *
 * `create` may return a promise; `release` receives exactly what `create`
 * returned.
 *
 * @param {Object} options
 * @param {Function} options.create - () → resource
 * @param {Function} options.release - (resource) → void
 * @returns {Object} {acquire(scope?) → {value, release}, refcount}
 */
export const create_shared_resource = ({ create, release }) => {
	if (typeof create !== 'function' || typeof release !== 'function') {
		throw new TypeError('[lifecycle] create_shared_resource: create and release must be functions');
	}

	let value = null;
	let refcount = 0;

	/**
	 * ACQUIRE
	 * @param {Object} [scope] - the holder's scope; its dispose releases
	 * @returns {Object} {value, release}
	 */
	const acquire = (scope) => {
		if (scope && scope.disposed) {
			// a disposed holder is refused before the resource is touched
			return { value: null, release: noop };
		}
		if (refcount === 0) {
			value = create();
		}
		refcount++;
		const held = value;
		let released = false;
		const release_one = () => {
			if (released) {
				return;
			}
			released = true;
			refcount--;
			if (refcount === 0) {
				const last = value;
				value = null;
				release(last);
			}
		};
		const unregister = scope ? scope.add(release_one) : null;
		return {
			value: held,
			release: unregister || release_one,
		};
	};

	return Object.freeze({
		acquire,
		get refcount() {
			return refcount;
		},
	});
}; //end create_shared_resource

// @license-end

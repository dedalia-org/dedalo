/**
 * EDIT-SAFETY PRIMITIVES — client/dedalo/core/component_common/js/component_common.js
 * + client/dedalo/core/common/js/events.js
 *
 * WHY THIS FILE EXISTS. The row window (contract:
 * engineering/wire_contract/WC-2026-10-30-section-record-row-box.md, addendum
 * "edit-safety primitives") must be able to RELEASE a row, RETIRE a superseded page and DESTROY an owner without
 * ever dropping a pending edit. Before these primitives nothing in the client
 * could answer "is this component done writing?":
 *   - `save()` refused a concurrent call with a plain `false` and kept no promise,
 *     so a caller could not wait for the save that was already on the wire;
 *   - `change_value()` (the path most views commit through) mutated
 *     `self.data.entries` and awaited `save()` WITHOUT touching `changed_data`,
 *     and a failed save re-added the orange 'modified' marker but never
 *     registered the instance — so a failed edit was invisible to the
 *     unsaved-data guard and to `save_unsaved_components` (whose filter is
 *     `changed_data.length>0`);
 *   - any destroy deregistered the instance, so tearing a dirty row down
 *     silently dropped the edit.
 *
 * WHAT IS PINNED (contract, not implementation):
 *  S. `settle()` — the one "finish writing" door:
 *     S1. a `deactivate` racing `settle` (either order) sends exactly ONE save;
 *     S2. it awaits an in-flight save AND the queued change_value pool;
 *     S3. it retries a failed edit with ONE save: false while that retry fails
 *         (still registered), true once it lands (S3b);
 *     S4. it never auto-saves a component that does not save on deactivate
 *         (component_json: only its own Save commits), nor a destroyed one;
 *     S5. a component that never becomes quiet answers false within the bound
 *         (kept alive, never destroyed);
 *     S6. a rejecting pending write or save() never makes it throw.
 *  P. `saving_promise` — present iff a save is pending:
 *     P1. every resolving post-guard exit (invalid changed_data, unresolved
 *         remove, no-change short-circuit, transport success, transport throw,
 *         server failure) resolves it and leaves it null;
 *     P2. the identity-revoked exit and the concurrency-guard exit (both BEFORE
 *         the guard) never replace an in-flight save's promise;
 *     P3. the recovered re-login retry CHAINS: the outer promise stays the
 *         instance's `saving_promise` across the nested call and resolves with
 *         the nested answer.
 *  F. FAILURE REGISTERS: a failed `change_value` save leaves the instance in the
 *     unsaved registry with the failed `changed_data` (so the window's pin 4 and
 *     `settle()` see it, and the sweep retries it); the identity-revoked exit
 *     does the same. A component_password is registered but its value is never
 *     kept in changed_data (only its own Save commits a password).
 *     F4. a later SUCCESSFUL change_value carries the earlier failed items in
 *         the same request (never retires them unsent);
 *     F5. a refresh emptying data.changed_data does not lose the failed edit
 *         (failed_changed_data survives; the sweep retries it);
 *     F6. a newer save of the same field by another live instance supersedes a
 *         sibling's failed edit (no stale retry over it);
 *     F7. SUPERSESSION IS PER ITEM: a newer save of ANOTHER item of the field
 *         never retires a failed edit (only overlapping targets);
 *     F8. SUPERSESSION IS BY HAND-OVER ORDER: a retry of an older failed edit
 *         never supersedes a newer failed one, whatever order the sweep takes;
 *     F9. reverting ANOTHER item keeps a failed edit registered;
 *     F10. reverting the failed item itself retires it (no stale retry).
 *     F11. a successful save retires only what it SENT: an edit the identity
 *          exit refused while that save was on the wire stays failed,
 *          registered and retried.
 *  N. the no-change short-circuit cancels only an all-'update' batch: a batch
 *     that also carries another action is sent.
 *  C. `commit_seq` advances synchronously at the entry of `change_value` and of
 *     `set_changed_data` — and on nothing else (save, update_data_value, settle).
 *  O. ORPHANS — the one way a dirty instance outlives its row:
 *     O1. `orphan_unsaved_instance` takes it out of `caller.ar_instances`, out of
 *         the instance cache (a rebuilt row gets a fresh instance), into
 *         `orphaned_unsaved`, still registered with its `changed_data`;
 *     O2. a fresh instance cached under the orphan's old key is NOT evicted when
 *         the orphan is later destroyed (the orphan no longer owns that key);
 *     O3. `save_unsaved_components` retries orphans (they are not in the cache);
 *     O4. `reset_unsaved_data` (the user's discard) sweeps and destroys them;
 *     O5. a later successful save of the orphan sweeps it;
 *     O6. SUPERSESSION: a live instance of the same field saving a newer value
 *         retires the orphan — the sweep never resends the stale value over it;
 *     O7. an orphan never writes over a live instance's pending edit of the
 *         same field (it is retired, nothing is sent);
 *     O8. the orphan is off the event bus (a sibling's sync_data_ cannot
 *         refresh it and empty its changed_data);
 *     O9. the sweep retires an orphan with nothing left to send (it would pin
 *         the guard forever) — but never a component_password orphan;
 *     O10. orphaning never evicts ANOTHER instance that owns the cache key;
 *     O11. an orphan arms the unsaved guard on its own, even deregistered;
 *     O12–O15. per item: a newer edit of another item (O12), an insert of
 *         another locator (O13) or a live pending edit of another item (O14)
 *         never retires the orphan's item; a whole-field set_data does (O15).
 *  D. DATALIST: the save request never carries the server-built `datalist`
 *     (~6.5 MB for dd774 — it timed slow uplinks out after the server had
 *     committed); an echo without one keeps the SAME array (identity-keyed
 *     memos), an echo with its own replaces it.
 *  E. events.js snapshots are COPIES: `get_unsaved_instances()` and
 *     `uncommitted_nodes_snapshot()` cannot mutate the registry; the nodes
 *     snapshot drops nodes that left the document (E2).
 *  W. orphaned_unsaved WRITERS are confined: the exported view has no mutators;
 *     the writers leave events.js only as a ONCE-only capability that
 *     component_common.js claims at load (W4: any later claim throws — the
 *     outcome, whatever spelling reaches it). The SOURCE half — no browser
 *     module other than the two owners names a writer in any spelling — is the
 *     indexed tripwire orphaned_unsaved_writers_tripwire.test.ts.
 *  G. component_geolocation over a stand-in map: the typed coordinate (G1), an edit made
 *     before the map exists (G2, G3), the drawn layers (G4–G7) and the Save button's
 *     outcome (G8, G9).
 *  T. the "Reuse tag" list of the reference and draw dialogs reads both wire slices.
 *  V. the marks of a text: one locator by mark in both dialogs, the note record before its
 *     mark, one language mark whatever inserts it.
 *  Y. the activity tray: a dismissed job stays out; a dropped stream is no outcome.
 *  X. the indexation panel ticks the sections its query asks.
 *  P. a page mark of a PDF with no saved offset cites the page that was typed.
 *  Q. the number and record id search boxes send the condition as typed or pasted.
 *  A. the permission matrix sends back the stored grants its tree does not list.
 *  L. component_filter_records stores one entry per section, however fast a row is edited.
 *  B. the autocomplete's filter boxes come up ticked unless the user unticked them.
 *  N2. the "+" of a drop-down list: one save, and drawn at the level the server sent.
 *  J. component_json reads the stored value inside its {id, value} entry: Save on an untouched
 *     field sends nothing, and false, 0 and "" are values.
 *  K. the edit lock's heartbeat answer is read: a lost lock takes its holder off the field.
 *
 * NOT GATED HERE (uncovered until the row-window views stage lands its browser
 * suite — see the WC entry above): edit safety on REAL components
 * (typed-not-blurred input_text committed by the window flush, the per-editor
 * synthetic-'change' commit_seq census). This file pins the primitives only, on
 * bare prototype instances.
 *
 * HARNESS. component_common.js, events.js, instances.js, error_dispatch.js and
 * common.js are imported REAL. Only `ui.js` is module-masked (it imports a vendor
 * bundle not resolvable here) — the same harness as client_data_model_guard. The
 * transport is monkey-patched IN PLACE on the real data_manager and restored in
 * afterAll. Instances are bare objects whose prototype is component_common's,
 * exactly as client_data_model_guard builds them. No DB, no server.
 *  THE UNSAVED-FIELD RULE (last F block): a field is in the unsaved guard exactly while
 *     it shows a text no instance holds. Real listeners, real ui.component.error, a small
 *     DOM: refusal is a fact of one field, and code that writes over a field releases it.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { isIsolatedGateChild, mirrorIsolatedGate } from '../helpers/isolated_gate.ts';

// ISOLATED GATE (test/helpers/isolated_gate.ts): this file substitutes a client
// module (ui.js), which is process-global — in the tier's process it only
// MIRRORS a child run of itself; its body below registers in that child alone.
if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
	const CLIENT_ROOT = join(import.meta.dir, '..', '..', 'client', 'dedalo');
	const COMMON_JS = join(CLIENT_ROOT, 'core', 'common', 'js');
	const COMPONENT_COMMON_PATH = join(
		CLIENT_ROOT,
		'core',
		'component_common',
		'js',
		'component_common.js',
	);
	const UI_PATH = join(COMMON_JS, 'ui.js');

	const globals = globalThis as unknown as Record<string, unknown>;
	const saved: Record<string, unknown> = {};

	/** what one test needs to watch of the masked ui.js (by member name, at any depth) */
	const ui_overrides: Record<string, unknown> = {};

	/** a permissive stand-in for anything the masked ui.js is asked for */
	// biome-ignore lint/suspicious/noExplicitAny: the client module is untyped vanilla JS
	const ui_stub: any = new Proxy((() => {}) as unknown as Record<string, unknown>, {
		get: (_target, prop) => {
			if (prop === 'then') return undefined;
			return Object.hasOwn(ui_overrides, prop) ? ui_overrides[prop as string] : ui_stub;
		},
		apply: () => ui_stub,
	});

	// biome-ignore lint/suspicious/noExplicitAny: untyped client modules
	type Any = any;

	let cc: Any; // component_common.js module
	let events: Any; // events.js module
	let instances: Any; // instances.js module
	let dispatch: Any; // error_dispatch.js module
	let common: Any; // common.js module
	let event_manager: Any; // event_manager.js singleton
	let api_error: Any; // api_error.js module
	let ApiError: Any;
	let data_manager: { request: (options: unknown) => Promise<unknown> };
	let real_request: (options: unknown) => Promise<unknown>;

	/**
	 * THE TRANSPORT. Every request is recorded; its answer is taken from the
	 * `responders` queue (a function, so a test can hold a request open with a
	 * deferred) or, when the queue is empty, a success echoing the record.
	 */
	let requests: Any[] = [];
	let responders: Array<(body: Any) => Promise<unknown> | unknown> = [];

	const success_for = (body: Any) => ({
		ok: true,
		data: {
			data: [
				{
					tipo: body.data.tipo,
					section_tipo: body.data.section_tipo,
					section_id: body.data.section_id,
					entries: body.data.entries,
				},
			],
			context: [],
		},
	});
	const failure = (code: string) => ({ ok: false, error: new ApiError({ code }) });

	// THE LOCAL OUTCOMES (WC-2026-12-20-client-request-door-outcomes): a door that
	// sends nothing answers an envelope, never `false` — a REFUSAL (`client.refused`
	// + details.reason: something is wrong, never readable as "saved") or a SKIP
	// (nothing needed sending). Judged through api_error.js's own readers.
	const expect_refused = (answer: Any, reason: string) => {
		expect(answer?.ok).toBe(false);
		expect(api_error.request_failed(answer)).toBe(true);
		expect(api_error.request_skipped(answer)).toBe(false);
		expect(answer.error.code).toBe('client.refused');
		expect(answer.error.details).toEqual({ reason });
	};
	const expect_skipped = (answer: Any, reason: string) => {
		expect(api_error.request_failed(answer)).toBe(false);
		expect(api_error.skip_reason(answer)).toBe(reason);
		expect(answer.data).toBe(null);
	};

	const deferred = () => {
		let resolve!: (value: unknown) => void;
		const promise = new Promise((r) => {
			resolve = r;
		});
		return { promise, resolve };
	};

	/** let every pending microtask/timer chain run */
	const tick = () => new Promise((r) => setTimeout(r, 0));

	let errors: unknown[][] = [];
	let real_console_error: typeof console.error;
	let real_console_warn: typeof console.warn;
	let real_console_log: typeof console.log;

	beforeAll(async () => {
		for (const key of [
			'window',
			'SHOW_DEBUG',
			'SHOW_DEVELOPER',
			'DEDALO_CORE_URL',
			'page_globals',
			'get_label',
			'alert',
		]) {
			saved[key] = globals[key];
		}
		globals.window = globals;
		globals.SHOW_DEBUG = false;
		globals.SHOW_DEVELOPER = false;
		globals.DEDALO_CORE_URL = '';
		globals.get_label = {};
		globals.alert = () => {};
		globals.page_globals = { is_logged: true, user_id: 1 };

		mock.module(UI_PATH, () => ({ ui: ui_stub, default: ui_stub }));

		const transport = (await import(join(COMMON_JS, 'data_manager.js'))) as Any;
		data_manager = transport.data_manager;
		real_request = data_manager.request;
		data_manager.request = async (options: Any) => {
			const body = options.body;
			requests.push(structuredClone(body));
			const responder = responders.shift();
			return responder ? responder(body) : success_for(body);
		};

		cc = await import(COMPONENT_COMMON_PATH);
		events = await import(join(COMMON_JS, 'events.js'));
		instances = await import(join(COMMON_JS, 'instances.js'));
		dispatch = await import(join(COMMON_JS, 'error_dispatch.js'));
		common = await import(join(COMMON_JS, 'common.js'));
		event_manager = (await import(join(COMMON_JS, 'event_manager.js'))).event_manager;
		api_error = await import(join(COMMON_JS, 'api_error.js'));
		ApiError = api_error.ApiError;
	});

	afterAll(() => {
		if (data_manager && real_request) data_manager.request = real_request;
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete globals[key];
			else globals[key] = value;
		}
		mock.restore();
	});

	beforeEach(() => {
		requests = [];
		responders = [];
		errors = [];
		real_console_error = console.error;
		real_console_warn = console.warn;
		real_console_log = console.log;
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		console.warn = () => {};
		console.log = () => {};
		dispatch.reset_error_dispatch_state();
		events.reset_unsaved_data();
	});

	afterEach(() => {
		console.error = real_console_error;
		console.warn = real_console_warn;
		console.log = real_console_log;
		dispatch.reset_error_dispatch_state();
	});

	/** a classList-only node: set_changed_data and save() toggle classes on it */
	const fake_node = () => {
		const classes = new Set<string>();
		return {
			classList: {
				add: (...names: string[]) => {
					for (const n of names) classes.add(n);
				},
				remove: (...names: string[]) => {
					for (const n of names) classes.delete(n);
				},
				contains: (name: string) => classes.has(name),
			},
		};
	};

	let serial = 0;
	/** a bare component instance carrying what save/change_value/settle read */
	const make_instance = (overrides: Record<string, unknown> = {}): Any => {
		serial++;
		const instance: Any = {
			__proto__: cc.component_common.prototype,
			id: `component_input_text_test1_test2_${serial}_edit_lg-nolan`,
			id_base: `test2_${serial}_test1`,
			type: 'component',
			model: 'component_input_text',
			tipo: 'test1',
			section_tipo: 'test2',
			section_id: String(serial),
			mode: 'edit',
			lang: 'lg-nolan',
			status: 'rendered',
			standalone: true,
			node: fake_node(),
			saving: false,
			changing: false,
			change_value_pool: [],
			commit_seq: 0,
			permissions: 2,
			caller: null,
			data: {
				tipo: 'test1',
				section_tipo: 'test2',
				section_id: String(serial),
				entries: ['stored'],
				changed_data: [],
			},
			db_data: {
				tipo: 'test1',
				section_tipo: 'test2',
				section_id: String(serial),
				entries: ['stored'],
			},
			// the real teardown, as every concrete component copies it
			destroy: common.common.prototype.destroy,
			...overrides,
		};
		return instance;
	};

	const EDIT = (value: string) => [{ action: 'update', key: 0, value }];

	/** a multi-value field: two stored values, each named by its id */
	const MULTI = () => ({
		entries: [
			{ id: 1, value: 'a' },
			{ id: 2, value: 'b' },
		],
	});
	const ITEM = (id: number, value: string) => ({
		action: 'update',
		id,
		key: id - 1,
		value: { id, value },
	});
	const make_multi = (overrides: Record<string, unknown> = {}): Any => {
		const instance = make_instance(overrides);
		instance.data = { ...instance.data, ...MULTI(), changed_data: [] };
		instance.db_data = { ...instance.db_data, ...MULTI() };
		return instance;
	};
	/** sweep with the given live instances in the cache, in this order */
	const sweep_with = async (...live: Any[]) => {
		for (const instance of live) instances.add_instance(instance.id, instance);
		try {
			await cc.save_unsaved_components();
		} finally {
			for (const instance of live) instances.delete_instance(instance.id);
		}
	};

	/** another live instance of the SAME stored field (a rebuilt row's fresh one) */
	const make_sibling = (of: Any, overrides: Record<string, unknown> = {}): Any =>
		make_instance({
			id_base: of.id_base,
			section_id: of.section_id,
			lang: of.lang,
			data: { ...structuredClone(of.db_data), changed_data: [] },
			db_data: structuredClone(of.db_data),
			...overrides,
		});

	// ──────────────────────────────────────────────────────────────────────────
	describe('S. settle()', () => {
		test('S1a. deactivate then settle: exactly one save reaches the wire', async () => {
			const self = make_instance();
			self.set_changed_data({ action: 'update', key: 0, value: 'typed' });
			// ui.component.deactivate's commit: change_value, NOT awaited (ui.js)
			self.change_value({ changed_data: self.data.changed_data, refresh: false });
			const settled = await self.settle();

			expect(requests.length).toBe(1);
			expect(settled).toBe(true);
			expect(events.get_unsaved_instances()).not.toContain(self);
		});

		test('S1b. settle then deactivate: still exactly one save', async () => {
			const self = make_instance();
			self.set_changed_data({ action: 'update', key: 0, value: 'typed' });
			const settling = self.settle();
			self.change_value({ changed_data: self.data.changed_data, refresh: false });
			const settled = await settling;
			await tick();

			expect(requests.length).toBe(1);
			expect(settled).toBe(true);
		});

		test('S2. settle awaits an in-flight save and the queued change_value pool', async () => {
			const self = make_instance();
			const first = deferred();
			responders.push(async (body) => {
				await first.promise;
				return success_for(body);
			});

			self.change_value({ changed_data: EDIT('one'), refresh: false });
			// overlapping commit: queued into change_value_pool
			self.change_value({ changed_data: EDIT('two'), refresh: false });
			expect(self.change_value_pool.length).toBe(1);

			let done = false;
			const settling = self.settle().then((value: boolean) => {
				done = true;
				return value;
			});
			await tick();
			expect(done, 'settle resolved while a save was still on the wire').toBe(false);

			first.resolve(undefined);
			const settled = await settling;

			expect(requests.length, 'the queued change was not drained before settle resolved').toBe(2);
			expect(requests[1].data.changed_data[0].value).toBe('two');
			expect(self.change_value_pool.length).toBe(0);
			expect(self.saving_promise ?? null).toBe(null);
			expect(self.change_value_promise ?? null).toBe(null);
			expect(settled).toBe(true);
		});

		test('S3. settle answers false while the instance is still registered (failed save)', async () => {
			const self = make_instance();
			responders.push(() => failure('client.aborted'));
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: EDIT('lost?'), refresh: false });

			const settled = await self.settle();

			// the second responder is settle's ONE retry of the failed edit
			expect(requests.length, 'settle did not retry the failed edit').toBe(2);
			expect(requests[1].data.changed_data).toEqual(EDIT('lost?'));
			expect(settled).toBe(false);
			expect(events.get_unsaved_instances()).toContain(self);
		});

		test('S3b. settle retries a failed edit and, when the retry lands, answers true', async () => {
			const self = make_instance();
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: EDIT('retried'), refresh: false });
			expect(events.get_unsaved_instances()).toContain(self);

			// next responder: the default success
			const settled = await self.settle();

			expect(requests.length, 'settle did not retry the failed edit').toBe(2);
			expect(requests[1].data.changed_data).toEqual(EDIT('retried'));
			expect(settled).toBe(true);
			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(self.failed_changed_data ?? null).toBe(null);
		});

		test('S4. settle never auto-saves a component that does not save on deactivate', async () => {
			// component_json: only its own Save button commits
			const self = make_instance({ save_on_deactivate: false });
			self.set_changed_data({ action: 'update', key: 0, value: 'half-typed' });

			const settled = await self.settle();

			expect(requests.length, 'settle saved an uncommitted edit').toBe(0);
			expect(settled).toBe(false);
			expect(events.get_unsaved_instances()).toContain(self);
		});

		test('S4b. nor a destroyed one', async () => {
			const self = make_instance();
			self.set_changed_data({ action: 'update', key: 0, value: 'typed' });
			self.status = 'destroyed';

			await self.settle();

			expect(requests.length).toBe(0);
		});

		test('S5. a component that never becomes quiet: settle answers false within its bound', async () => {
			const self = make_instance();
			self.set_changed_data({ action: 'update', key: 0, value: 'typed' });
			// a change_value forever "between two promises": never drains
			self.changing = true;

			const settled = await self.settle();

			expect(settled, 'a never-quiet instance was reported settled').toBe(false);
			expect(requests.length, 'settle flushed while the instance was still changing').toBe(0);
			expect(events.get_unsaved_instances()).toContain(self);
			expect(
				errors.some((args) => String(args[0]).includes('never became quiet')),
				'the never-quiet exit was not reported',
			).toBe(true);
		});

		test('S6a. a rejecting pending write never makes settle throw; it answers from the registry', async () => {
			const self = make_instance();
			self.saving_promise = (async () => {
				await tick();
				self.saving_promise = null;
				throw new Error('boom');
			})();

			const settled = await self.settle();

			expect(settled).toBe(true);
			expect(requests.length).toBe(0);
			expect(errors.some((args) => String(args[0]).includes('a pending write rejected'))).toBe(
				true,
			);
		});

		test('S6b. a rejecting save() never makes settle throw; the edit stays registered', async () => {
			const self = make_instance({
				save: async () => {
					throw new Error('boom');
				},
			});
			self.set_changed_data({ action: 'update', key: 0, value: 'typed' });

			const settled = await self.settle();

			expect(settled).toBe(false);
			expect(events.get_unsaved_instances()).toContain(self);
			expect(errors.some((args) => String(args[0]).includes('settle: save rejected'))).toBe(true);
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	describe('P. saving_promise', () => {
		/** call save, capture the promise synchronously, await it, check it cleared */
		const run_exit = async (self: Any, changed?: unknown) => {
			const answer = self.save(changed);
			const captured = self.saving_promise;
			expect(captured, 'a post-guard save did not expose saving_promise').toBeInstanceOf(Promise);
			const value = await answer;
			const settled_value = await captured;
			await tick();
			expect(self.saving_promise ?? null, 'saving_promise was not cleared on this exit').toBe(null);
			expect(self.saving).toBe(false);
			return { value, settled_value };
		};

		test('P1a. invalid changed_data exit resolves it', async () => {
			const self = make_instance();
			const { value } = await run_exit(self, []);
			expect_skipped(value, 'nothing_to_save');
			expect(requests.length).toBe(0);
		});

		test('P1b. unresolved remove exit resolves it', async () => {
			const self = make_instance();
			const { value } = await run_exit(self, [{ action: 'remove', id: null, value: null }]);
			expect_refused(value, 'unnamed_remove');
			expect(requests.length).toBe(0);
		});

		test('P1c. no-change short-circuit resolves it', async () => {
			const self = make_instance();
			const { value } = await run_exit(self, EDIT('stored'));
			expect_skipped(value, 'unchanged');
			expect(requests.length).toBe(0);
		});

		test('P1d. transport success (send_data return → final return) resolves it', async () => {
			const self = make_instance();
			const { value, settled_value } = await run_exit(self, EDIT('new'));
			expect((value as Any).ok).toBe(true);
			expect(settled_value).toBe(value);
			expect(requests.length).toBe(1);
		});

		test('P1e. transport throw (send_data catch) resolves it', async () => {
			const self = make_instance();
			responders.push(() => {
				const error = new Error('aborted');
				error.name = 'AbortError';
				throw error;
			});
			const { value } = await run_exit(self, EDIT('new'));
			expect((value as Any).ok).toBe(false);
		});

		test('P1f. server failure (error branch → final return) resolves it', async () => {
			const self = make_instance();
			responders.push(() => failure('client.aborted'));
			const { value } = await run_exit(self, EDIT('new'));
			expect((value as Any).ok).toBe(false);
		});

		test('P2a. the concurrency-guard exit never replaces an in-flight promise', async () => {
			const self = make_instance();
			const hold = deferred();
			responders.push(async (body) => {
				await hold.promise;
				return success_for(body);
			});
			const first = self.save(EDIT('a'));
			const in_flight = self.saving_promise;
			expect(in_flight).toBeInstanceOf(Promise);

			const second = await self.save(EDIT('b'));
			expect_refused(second, 'busy');
			expect(self.saving_promise, 'the guard exit replaced the in-flight promise').toBe(in_flight);

			hold.resolve(undefined);
			await first;
			await tick();
			expect(self.saving_promise ?? null).toBe(null);
			expect(requests.length).toBe(1);
		});

		test('P2b. the identity-revoked exit never replaces an in-flight promise', async () => {
			const self = make_instance();
			const hold = deferred();
			responders.push(async (body) => {
				await hold.promise;
				return success_for(body);
			});
			const first = self.save(EDIT('a'));
			const in_flight = self.saving_promise;

			dispatch.revoke_page_identity('differs');
			const second = await self.save(EDIT('b'));
			expect_refused(second, 'identity_revoked');
			expect(self.saving_promise, 'the identity exit replaced the in-flight promise').toBe(
				in_flight,
			);

			dispatch.clear_page_identity_revoked();
			hold.resolve(undefined);
			await first;
			await tick();
			expect(self.saving_promise ?? null).toBe(null);
		});

		test('P2c. the identity-revoked exit with nothing in flight sets no promise', async () => {
			const self = make_instance();
			dispatch.revoke_page_identity('differs');
			const answer = await self.save(EDIT('b'));
			expect_refused(answer, 'identity_revoked');
			expect(self.saving_promise ?? null).toBe(null);
			expect(requests.length).toBe(0);
		});

		test('P3. the recovered re-login retry chains the outer promise', async () => {
			const self = make_instance();
			const hold = deferred();
			responders.push(() => failure('auth.not_logged'));
			responders.push(async (body) => {
				await hold.promise;
				return success_for(body);
			});
			// the overlay "opens" and the page's OWN user logs back in
			const restore = dispatch.set_relogin_renderer_for_test(() => {
				setTimeout(() => dispatch.settle_relogin_attempt({ ok: true, data: true, user_id: 1 }), 0);
			});
			try {
				const answer = self.save(EDIT('retried'));
				const outer = self.saving_promise;
				expect(outer).toBeInstanceOf(Promise);

				// wait until the nested save is on the wire
				for (let i = 0; i < 50 && requests.length < 2; i++) await tick();
				expect(requests.length).toBe(2);
				expect(self.saving, 'the nested save is not in flight').toBe(true);
				expect(self.saving_promise, 'the nested call replaced the outer promise').toBe(outer);

				hold.resolve(undefined);
				const value: Any = await answer;
				expect(value.ok).toBe(true);
				expect(await outer).toBe(value);
				await tick();
				expect(self.saving_promise ?? null).toBe(null);
			} finally {
				restore();
			}
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	describe('F. a failed save registers the instance', () => {
		test('F1. failed change_value save: registered, changed_data kept, swept later', async () => {
			const self = make_instance();
			responders.push(() => failure('client.aborted'));

			const answer: Any = await self.change_value({ changed_data: EDIT('kept'), refresh: false });

			expect(answer.ok).toBe(false);
			expect(
				events.get_unsaved_instances(),
				'a failed change_value save is invisible to the guard',
			).toContain(self);
			expect((globalThis as Any).window.unsaved_data).toBe(true);
			expect(self.data.changed_data).toEqual(EDIT('kept'));

			// the sweep's filter (changed_data.length>0) now sees it, and retries it
			instances.add_instance(self.id, self);
			try {
				await cc.save_unsaved_components();
			} finally {
				instances.delete_instance(self.id);
			}
			expect(requests.length).toBe(2);
			expect(requests[1].data.changed_data).toEqual(EDIT('kept'));
			expect(events.get_unsaved_instances()).not.toContain(self);
		});

		test('F2. the identity-revoked exit registers the edit it refused to send', async () => {
			const self = make_instance();
			dispatch.revoke_page_identity('differs');
			await self.change_value({ changed_data: EDIT('blocked'), refresh: false });

			expect(requests.length).toBe(0);
			expect(events.get_unsaved_instances()).toContain(self);
			expect(self.data.changed_data).toEqual(EDIT('blocked'));
		});

		test('F3. a failed component_password save registers but never keeps the value for the sweep', async () => {
			// a password is committed only by its own Save, never by the auto-save
			// sweep — a clear-text value left in changed_data would be resent by it
			const self = make_instance({ model: 'component_password' });
			responders.push(() => failure('validation.password_policy'));
			await self.change_value({ changed_data: EDIT('weak'), refresh: false });

			expect(events.get_unsaved_instances()).toContain(self);
			// BOTH stores the sweep reads (has_pending_edit / with_failed_changed_data)
			expect(self.data.changed_data).toEqual([]);
			expect(self.failed_changed_data ?? null).toBe(null);
			expect(requests.length).toBe(1);

			// the outcome: the sweep never resends the clear-text value, and the
			// failure stays registered (only the password's own Save commits it)
			instances.add_instance(self.id, self);
			try {
				await cc.save_unsaved_components();
			} finally {
				instances.delete_instance(self.id);
			}
			expect(requests.length, 'the sweep resent a clear-text password').toBe(1);
			expect(events.get_unsaved_instances()).toContain(self);
		});

		test('F3b. the draft of a component_password is unsaved while its inputs show it, and no longer (RDF-40)', async () => {
			const PASSWORD_JS = join(CLIENT_ROOT, 'core', 'component_password', 'js');
			const { component_password } = await import(join(PASSWORD_JS, 'component_password.js'));
			const { view_default_edit_password } = await import(
				join(PASSWORD_JS, 'view_default_edit_password.js')
			);
			let inputs: Any[] = [];
			ui_overrides.create_dom_element = (options: Any) => {
				const listeners: Record<string, () => void> = {};
				const node = {
					...fake_node(),
					dataset: {},
					value: '',
					setAttribute: () => {},
					addEventListener: (type: string, listener: () => void) => {
						listeners[type] = listener;
					},
					type_in: (text: string) => {
						node.value = text;
						listeners.input?.();
					},
				};
				Object.assign(node.classList, { toggle: () => {} });
				if (options.element_type === 'input') inputs.push(node);
				return node;
			};
			const self = make_instance({ model: 'component_password', permissions: 2 });
			Reflect.deleteProperty(self, 'destroy');
			Object.setPrototypeOf(self, component_password.prototype);
			const draw = async () => {
				inputs = [];
				await view_default_edit_password.render(self, { render_level: 'content' });
			};
			try {
				await draw();
				inputs[0].type_in('draft');
				expect(events.get_unsaved_instances()).toContain(self);
				// the refresh whose read fails draws nothing: the draft is still on the page
				self.status = 'rendered';
				responders.push(() => failure('client.network'));
				await expect(self.refresh()).rejects.toMatchObject({ code: 'client.network' });
				expect(inputs[0].value).toBe('draft');
				expect(events.get_unsaved_instances()).toContain(self);
				// drawn again, the inputs are empty: nothing is unsaved
				await draw();
				expect(inputs[0].value).toBe('');
				expect(events.get_unsaved_instances()).not.toContain(self);
				expect(self.node.classList.contains('modified')).toBe(false);
				expect(globals.unsaved_data).toBe(false);
			} finally {
				Reflect.deleteProperty(ui_overrides, 'create_dom_element');
			}
		});

		test('F4. a later successful change_value carries the earlier failed items', async () => {
			const self = make_instance();
			const failed_item = { action: 'update', key: 1, value: 'A' };
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: [failed_item], refresh: false });
			expect(events.get_unsaved_instances()).toContain(self);

			const answer: Any = await self.change_value({ changed_data: EDIT('B'), refresh: false });

			expect(answer.ok).toBe(true);
			expect(requests.length).toBe(2);
			expect(
				requests[1].data.changed_data,
				'the successful save retired a failed edit it never sent',
			).toEqual([failed_item, ...EDIT('B')]);
			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(self.failed_changed_data ?? null).toBe(null);
		});

		test('F5. a refresh emptying data.changed_data does not lose the failed edit', async () => {
			const self = make_instance();
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: EDIT('kept'), refresh: false });
			// what do_build does on any refresh
			self.data.changed_data = [];

			instances.add_instance(self.id, self);
			try {
				await cc.save_unsaved_components();
			} finally {
				instances.delete_instance(self.id);
			}
			expect(requests.length, 'the failed edit was dropped by the refresh').toBe(2);
			expect(requests[1].data.changed_data).toEqual(EDIT('kept'));
			expect(events.get_unsaved_instances()).not.toContain(self);
		});

		test("F6. a newer save of the same field supersedes a sibling's failed edit", async () => {
			const self = make_instance();
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: EDIT('older'), refresh: false });
			expect(events.get_unsaved_instances()).toContain(self);

			const sibling = make_sibling(self);
			await sibling.change_value({ changed_data: EDIT('newer'), refresh: false });

			expect(
				events.get_unsaved_instances(),
				'the superseded edit is still registered',
			).not.toContain(self);
			expect(self.failed_changed_data ?? null).toBe(null);
			instances.add_instance(self.id, self);
			try {
				await cc.save_unsaved_components();
			} finally {
				instances.delete_instance(self.id);
			}
			expect(requests.length, 'the stale edit was resent over the newer one').toBe(2);
			expect(requests[1].data.changed_data).toEqual(EDIT('newer'));
		});

		test("F7. a newer save of ANOTHER item of the field never retires a sibling's failed edit", async () => {
			const self = make_multi();
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: [ITEM(1, 'A1')], refresh: false });

			const sibling = make_sibling(self);
			sibling.data = { ...sibling.data, ...MULTI(), changed_data: [] };
			sibling.db_data = { ...sibling.db_data, ...MULTI() };
			await sibling.change_value({ changed_data: [ITEM(2, 'B2')], refresh: false });

			expect(events.get_unsaved_instances(), 'an edit of another item was retired').toContain(self);
			await sweep_with(self);
			expect(requests.length).toBe(3);
			expect(requests[2].data.changed_data).toEqual([ITEM(1, 'A1')]);
			expect(events.get_unsaved_instances()).not.toContain(self);
		});

		test('F8. a retry never supersedes a NEWER failed edit, whatever order the sweep takes', async () => {
			// two live instances of one field; both saves overlap on the wire and
			// both fail: older's edit was handed over first
			const older = make_instance();
			const newer = make_sibling(older);
			const hold = deferred();
			responders.push(async () => {
				await hold.promise;
				return failure('client.aborted');
			});
			responders.push(async () => {
				await hold.promise;
				return failure('client.aborted');
			});
			const first = older.change_value({ changed_data: EDIT('old'), refresh: false });
			await tick();
			const second = newer.change_value({ changed_data: EDIT('new'), refresh: false });
			await tick();
			hold.resolve(undefined);
			await Promise.all([first, second]);
			expect(events.get_unsaved_instances()).toContain(older);
			expect(events.get_unsaved_instances()).toContain(newer);

			// older FIRST in the cache order
			await sweep_with(older, newer);

			expect(requests.length).toBe(3);
			expect(
				requests[2].data.changed_data,
				'the older retry was sent (and won) over the newer edit',
			).toEqual(EDIT('new'));
			expect(events.get_unsaved_instances()).not.toContain(older);
			expect(events.get_unsaved_instances()).not.toContain(newer);
		});

		test('F9. reverting ANOTHER item keeps the failed edit registered', async () => {
			const self = make_multi();
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: [ITEM(1, 'A1')], refresh: false });
			expect(events.get_unsaved_instances()).toContain(self);

			// type into value 2, then delete back to the stored value
			expect(self.set_changed_data(ITEM(2, 'x'))).toBe(true);
			expect(self.set_changed_data(ITEM(2, 'b'))).toBe(false);

			expect(
				events.get_unsaved_instances(),
				'the revert of another item deregistered a pending failed edit',
			).toContain(self);
			expect(self.failed_changed_data).toEqual([ITEM(1, 'A1')]);
			await sweep_with(self);
			expect(requests.length).toBe(2);
			expect(requests[1].data.changed_data).toEqual([ITEM(1, 'A1')]);
			expect(events.get_unsaved_instances()).not.toContain(self);
		});

		test('F10. reverting the failed item itself retires it (never retried over the stored value)', async () => {
			const self = make_multi();
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: [ITEM(1, 'A1')], refresh: false });

			expect(self.set_changed_data(ITEM(1, 'a'))).toBe(false);

			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(self.failed_changed_data ?? null).toBe(null);
			await sweep_with(self);
			expect(requests.length, 'the reverted failed value was resent').toBe(1);
		});

		test('F11. a successful save retires only what it sent, never an edit refused while it was on the wire', async () => {
			const self = make_multi();
			const hold = deferred();
			responders.push(async (body) => {
				await hold.promise;
				return success_for(body);
			});
			// save A (item 1) goes to the wire and is held there
			const first = self.change_value({ changed_data: [ITEM(1, 'A1')], refresh: false });
			await tick();
			expect(requests.length).toBe(1);

			// the identity flips mid-flight: a direct save of item 2 is refused
			dispatch.revoke_page_identity('differs');
			expect_refused(await self.save([ITEM(2, 'B2')]), 'identity_revoked');
			expect(events.get_unsaved_instances()).toContain(self);

			// save A left with the old cookie and succeeds
			hold.resolve(undefined);
			await first;
			await tick();

			expect(
				events.get_unsaved_instances(),
				'save A deregistered an edit it never carried',
			).toContain(self);
			expect(self.failed_changed_data).toEqual([ITEM(2, 'B2')]);
			expect(self.data.changed_data).toEqual([ITEM(2, 'B2')]);

			// a same-user re-login lifts the latch: settle retries the kept edit
			dispatch.clear_page_identity_revoked();
			const settled = await self.settle();
			expect(requests.length, 'the refused edit was never retried').toBe(2);
			expect(requests[1].data.changed_data).toEqual([ITEM(2, 'B2')]);
			expect(settled).toBe(true);
		});

		// RDA-873: the edit handed over (set_changed_data) while a save is on the wire
		/** hold the next request; `echo` = the entries its answer stores */
		const hold_save = (echo?: Any[]) => {
			const hold = deferred();
			responders.push(async (body) => {
				await hold.promise;
				const answer = success_for(body);
				if (echo) (answer.data.data[0] as Any).entries = echo;
				return answer;
			});
			return hold;
		};

		test('H1. an edit typed during a save that SUCCEEDS stays pending, registered and is sent next', async () => {
			const self = make_multi();
			const hold = hold_save([{ id: 1, value: 'A' }, MULTI().entries[1]]);
			self.set_changed_data(ITEM(1, 'A'));
			// the live array, as ui.component.deactivate passes it
			const first = self.change_value({ changed_data: self.data.changed_data, refresh: false });
			await tick();
			self.set_changed_data(ITEM(1, 'AB'));
			hold.resolve(undefined);
			await first;

			expect(self.data.changed_data).toEqual([ITEM(1, 'AB')]);
			expect(events.get_unsaved_instances()).toContain(self);
			expect(self.node.classList.contains('modified')).toBe(true);
			expect(await self.settle()).toBe(true);
			expect(requests.map((el: Any) => el.data.changed_data)).toEqual([
				[ITEM(1, 'A')],
				[ITEM(1, 'AB')],
			]);
			expect(self.data.changed_data).toBeUndefined();
		});

		test('H2. what the save itself covers is not kept: an older item of the same value, or the stored value again', async () => {
			const self = make_multi();
			const hold = hold_save([{ id: 1, value: 'A' }, MULTI().entries[1]]);
			self.set_changed_data(ITEM(1, 'half typed'));
			const first = self.change_value({ changed_data: [ITEM(1, 'A')], refresh: false });
			await tick();
			self.set_changed_data(ITEM(1, 'A')); // the debounce of the text just saved
			hold.resolve(undefined);
			await first;

			expect(self.data.changed_data).toEqual([]);
			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(await self.settle()).toBe(true);
			expect(requests.length).toBe(1);
		});

		test('H3. a pending edit of ANOTHER item is not dropped by a save that does not carry it', async () => {
			const self = make_multi();
			self.set_changed_data(ITEM(2, 'typed in the second'));
			await self.change_value({ changed_data: [ITEM(1, 'A')], refresh: false });

			expect(self.data.changed_data).toEqual([ITEM(2, 'typed in the second')]);
			expect(events.get_unsaved_instances()).toContain(self);
		});

		test('H4. the FIRST save of an empty field: what waited for it updates the item it created', async () => {
			const FIRST = (value: string) => ({ action: 'update', id: null, key: 0, value: { value } });
			const self = make_instance();
			self.data.entries = [];
			self.db_data.entries = [];
			const hold = hold_save([{ id: 7, value: 'A' }]);
			const first = self.change_value({ changed_data: [FIRST('A')], refresh: false });
			await tick();
			// one queued behind it, one only handed over
			const queued = self.change_value({ changed_data: [FIRST('B')], refresh: false });
			self.set_changed_data(FIRST('C'));
			hold.resolve(undefined);
			await first;
			await queued;
			await self.settle();

			const sent = requests.slice(1).flatMap((el: Any) => el.data.changed_data);
			expect(sent.map((el: Any) => [el.id, el.value.value])).toEqual([
				[7, 'B'],
				[7, 'C'],
			]);
		});

		test('H7. a save nobody ran through change_value reaches the shared datum: a view rebuilt from it shows the stored value', async () => {
			const datum = { data: [], context: [] };
			const self = make_instance({ standalone: false, datum });
			self.data = { entries: [], changed_data: [] }; // an empty field has no item in the datum
			self.db_data = { entries: [] };
			const { tipo, section_tipo, section_id, mode } = self;
			responders.push(() => ({
				ok: true,
				data: {
					data: [{ tipo, section_tipo, section_id, mode, entries: [{ id: 1, value: 'A' }] }],
					context: [],
				},
			}));
			self.set_changed_data({ action: 'update', id: null, key: 0, value: { value: 'A' } });
			expect(await self.settle()).toBe(true);
			expect(datum.data.map((el: Any) => el.entries)).toEqual([[{ id: 1, value: 'A' }]]);
		});

		test('H8. a refused edit of an EMPTY slot is not resent in front of the newer one: the server would store both', async () => {
			const FIRST = (key: number, value: string) => ({
				action: 'update',
				id: null,
				key,
				value: { value },
			});
			const self = make_instance();
			self.data.entries = [];
			self.db_data.entries = [];
			responders.push(() => failure('server.unspecified'));
			await self.change_value({ changed_data: [FIRST(0, 'A'), FIRST(1, 'other')], refresh: false });
			await self.change_value({ changed_data: [FIRST(0, 'AB')], refresh: false });
			// the other slot's refused edit is still sent
			expect(requests[1].data.changed_data).toEqual([FIRST(1, 'other'), FIRST(0, 'AB')]);
			expect(self.failed_changed_data).toBe(null);
			expect(self.data.changed_data).toEqual([]);
			expect(events.get_unsaved_instances()).not.toContain(self);
		});

		// biome-ignore lint/suspicious/noExplicitAny: untyped client module
		const make_editor = async (caller: Any, text: { value: string }): Promise<any> => {
			const { service_ckeditor } = await import(
				join(CLIENT_ROOT, 'core', 'services', 'service_ckeditor', 'js', 'service_ckeditor.js')
			);
			const editor = new service_ckeditor();
			editor.key = 0;
			editor.is_dirty = false;
			editor.editor = { getData: () => text.value };
			editor.caller = caller;
			return editor;
		};

		test('H5. the text editor: text committed during its save leaves the editor dirty, and Save sends it', async () => {
			const text = { value: 'A' };
			const saved_texts: string[] = [];
			const hold = deferred();
			const caller = {
				update_changed_data: async () => {},
				save_value: async (_key: number, value: string) => {
					saved_texts.push(value);
					await hold.promise;
					return { ok: true, data: {} };
				},
			};
			const editor = await make_editor(caller, text);
			// Save right after the first keystroke: the debounce has not fired yet
			editor.change_timer = setTimeout(() => {}, 1000);
			const saving = editor.save();
			await tick();
			expect(saved_texts).toEqual(['A']);
			text.value = 'AB';
			editor.change_timer = setTimeout(() => {}, 1000);
			await editor.commit_typing();
			hold.resolve(undefined);
			expect(await saving).toBe(true);
			expect(await editor.save()).toBe(true);
			expect(saved_texts).toEqual(['A', 'AB']);
			expect(await editor.save(), 'nothing left to save').toBe(false);
		});

		test('H6. a refused save leaves the text editor dirty', async () => {
			const caller = { save_value: async () => failure('record.save_failed') };
			const editor = await make_editor(caller, { value: 'A' });
			editor.is_dirty = true;
			expect(await editor.save()).toBe(false);
			expect(editor.is_dirty).toBe(true);
		});

		test('N1. a mixed batch is never cancelled by an unchanged update item', async () => {
			const self = make_instance();
			const answer: Any = await self.save([
				{ action: 'set_data', key: null, value: ['x'] },
				...EDIT('stored'),
			]);
			expect(requests.length, 'the no-change short-circuit dropped a set_data').toBe(1);
			expect(answer.ok).toBe(true);
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	describe('C. commit_seq', () => {
		test('C1. advances synchronously at the entry of change_value and set_changed_data', async () => {
			const self = make_instance();
			const pending = self.change_value({ changed_data: EDIT('x'), refresh: false });
			expect(self.commit_seq, 'change_value did not advance commit_seq synchronously').toBe(1);
			await pending;

			self.set_changed_data({ action: 'update', key: 0, value: 'y' });
			expect(self.commit_seq, 'set_changed_data did not advance commit_seq').toBe(2);
		});

		test('C2. a queued change_value still advances it at entry', () => {
			const self = make_instance();
			self.changing = true; // a change_value is in flight
			self.change_value({ changed_data: EDIT('q'), refresh: false });
			expect(self.commit_seq).toBe(1);
			self.change_value_pool.length = 0;
			self.changing = false;
		});

		test('C3. and on nothing else: save, update_data_value, settle', async () => {
			const self = make_instance();
			await self.save(EDIT('direct'));
			self.update_data_value({ action: 'update', key: 0, value: 'model only' });
			await self.settle();
			expect(self.commit_seq).toBe(0);
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	describe('O. orphaned unsaved instances', () => {
		/** a failed-save instance living in a row (cached, in its caller's ar_instances) */
		const make_failed_row_instance = async () => {
			const row = { id: 'section_record_row', ar_instances: [] as Any[] };
			const self = make_instance({ caller: row });
			row.ar_instances.push(self);
			instances.add_instance(self.id, self);
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: EDIT('dirty'), refresh: false });
			expect(events.get_unsaved_instances()).toContain(self);
			return { row, self, key: self.id as string };
		};

		test('O1. orphan_unsaved_instance: out of ar_instances and the cache, in orphaned_unsaved, still registered', async () => {
			const { row, self, key } = await make_failed_row_instance();

			cc.orphan_unsaved_instance(self);

			expect(row.ar_instances).not.toContain(self);
			expect(instances.get_instance_by_id(key), 'a rebuilt row would re-adopt the orphan').toBe(
				null,
			);
			expect(instances.get_all_instances()).not.toContain(self);
			expect(events.orphaned_unsaved.has(self)).toBe(true);
			expect(events.get_unsaved_instances()).toContain(self);
			expect(self.data.changed_data).toEqual(EDIT('dirty'));
			expect(self.status).not.toBe('destroyed');
			expect((globalThis as Any).window.unsaved_data).toBe(true);
		});

		test("O2. destroying the orphan later never evicts the rebuilt row's fresh instance", async () => {
			const { row, self, key } = await make_failed_row_instance();
			cc.orphan_unsaved_instance(self);

			// the rebuilt row builds a fresh instance under the same key
			const fresh = make_instance({ id: key, caller: row });
			row.ar_instances.push(fresh);
			instances.add_instance(key, fresh);
			try {
				events.reset_unsaved_data();
				await tick();
				expect(self.status).toBe('destroyed');
				expect(
					instances.get_instance_by_id(key),
					'the orphan destroy evicted the fresh instance',
				).toBe(fresh);
				expect(row.ar_instances).toContain(fresh);
			} finally {
				instances.delete_instance(key);
			}
		});

		test('O3. save_unsaved_components retries orphans (they are outside the cache)', async () => {
			const { self } = await make_failed_row_instance();
			cc.orphan_unsaved_instance(self);
			const before = requests.length;

			await cc.save_unsaved_components();
			await tick();

			expect(requests.length, 'the sweep never reached the orphan').toBe(before + 1);
			expect(events.orphaned_unsaved.has(self)).toBe(false);
			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(self.status).toBe('destroyed');
			expect((globalThis as Any).window.unsaved_data).toBe(false);
		});

		test('O4. reset_unsaved_data (the user discarded) sweeps and destroys orphans', async () => {
			const { self } = await make_failed_row_instance();
			cc.orphan_unsaved_instance(self);

			events.reset_unsaved_data();
			await tick();

			expect(events.orphaned_unsaved.size).toBe(0);
			expect(self.status).toBe('destroyed');
			expect((globalThis as Any).window.unsaved_data).toBe(false);
		});

		test('O5. a later successful save of the orphan sweeps it', async () => {
			const { self } = await make_failed_row_instance();
			cc.orphan_unsaved_instance(self);

			const answer: Any = await self.save();
			await tick();

			expect(answer.ok).toBe(true);
			expect(events.orphaned_unsaved.has(self)).toBe(false);
			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(self.status).toBe('destroyed');
		});

		test('O6. a newer save of the same field by the rebuilt row supersedes the orphan', async () => {
			const { row, self, key } = await make_failed_row_instance();
			cc.orphan_unsaved_instance(self);

			// the rebuilt row: a fresh instance under the same key, server value
			const fresh = make_sibling(self, { id: key, caller: row });
			row.ar_instances.push(fresh);
			instances.add_instance(key, fresh);
			try {
				const answer: Any = await fresh.change_value({ changed_data: EDIT('V2'), refresh: false });
				expect(answer.ok).toBe(true);
				await tick();

				expect(events.orphaned_unsaved.has(self), 'the stale orphan survived a newer save').toBe(
					false,
				);
				expect(events.get_unsaved_instances()).not.toContain(self);
				expect(self.status).toBe('destroyed');

				const before = requests.length;
				await cc.save_unsaved_components();
				expect(requests.length, 'the sweep resent the stale orphan value').toBe(before);
				expect(requests[requests.length - 1].data.changed_data).toEqual(EDIT('V2'));
				expect(instances.get_instance_by_id(key)).toBe(fresh);
				expect((globalThis as Any).window.unsaved_data).toBe(false);
			} finally {
				instances.delete_instance(key);
			}
		});

		test("O7. an orphan never writes over a live instance's pending edit of the same field", async () => {
			const { self, key } = await make_failed_row_instance();
			cc.orphan_unsaved_instance(self);

			const fresh = make_sibling(self, { id: key });
			fresh.set_changed_data({ action: 'update', key: 0, value: 'typed later' });
			expect(events.get_unsaved_instances()).toContain(fresh);
			const before = requests.length;

			const answer = await self.save();
			await tick();

			expect_skipped(answer, 'superseded');
			expect(requests.length, 'the older orphan edit reached the wire').toBe(before);
			expect(events.orphaned_unsaved.has(self)).toBe(false);
			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(events.get_unsaved_instances()).toContain(fresh);
			expect(self.status).toBe('destroyed');
		});

		test('O8. the orphan is off the event bus', async () => {
			const { self } = await make_failed_row_instance();
			const channel = `sync_data_${self.id_base}_${self.lang}`;
			let calls = 0;
			self.events_tokens = [event_manager.subscribe(channel, () => calls++)];

			cc.orphan_unsaved_instance(self);
			event_manager.publish(channel, { caller: { id: 'another' } });

			expect(calls, 'a sync_data_ still reaches the orphan').toBe(0);
			expect(self.events_tokens).toEqual([]);
			expect(self.data.changed_data).toEqual(EDIT('dirty'));
		});

		test('O9a. the sweep retires an orphan with nothing left to send', async () => {
			const { self } = await make_failed_row_instance();
			cc.orphan_unsaved_instance(self);
			self.data.changed_data = [];
			self.failed_changed_data = null;
			const before = requests.length;

			await cc.save_unsaved_components();
			await tick();

			expect(requests.length).toBe(before);
			expect(events.orphaned_unsaved.has(self), 'an empty orphan pins the guard forever').toBe(
				false,
			);
			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(self.status).toBe('destroyed');
			expect((globalThis as Any).window.unsaved_data).toBe(false);
		});

		test('O9b. but never a component_password orphan (registered without changed_data)', async () => {
			const row = { id: 'section_record_row', ar_instances: [] as Any[] };
			const self = make_instance({ caller: row, model: 'component_password' });
			row.ar_instances.push(self);
			responders.push(() => failure('validation.password_policy'));
			await self.change_value({ changed_data: EDIT('weak'), refresh: false });
			cc.orphan_unsaved_instance(self);

			await cc.save_unsaved_components();
			await tick();

			expect(events.orphaned_unsaved.has(self)).toBe(true);
			expect(self.status).not.toBe('destroyed');
			expect((globalThis as Any).window.unsaved_data).toBe(true);
		});

		test('O10. orphaning never evicts another instance that owns the cache key', async () => {
			const { self, key } = await make_failed_row_instance();
			const fresh = make_sibling(self, { id: key });
			// the cache entry under the key is ALREADY the fresh instance
			instances.add_instance(key, fresh);
			try {
				cc.orphan_unsaved_instance(self);
				expect(instances.get_instance_by_id(key), 'the orphan evicted a fresh instance').toBe(
					fresh,
				);
			} finally {
				instances.delete_instance(key);
			}
		});

		test('O11. an orphan arms the unsaved guard on its own, even deregistered', async () => {
			const { self } = await make_failed_row_instance();
			cc.orphan_unsaved_instance(self);

			events.deregister_unsaved_instance(self);

			expect(events.get_unsaved_instances()).not.toContain(self);
			expect(
				(globalThis as Any).window.unsaved_data,
				'the guard depends on the orphan also being registered',
			).toBe(true);
		});

		/** a failed multi-value instance orphaned from its row */
		const make_multi_orphan = async (changed: Any[]) => {
			const row = { id: 'section_record_row', ar_instances: [] as Any[] };
			const self = make_multi({ caller: row });
			row.ar_instances.push(self);
			responders.push(() => failure('client.aborted'));
			await self.change_value({ changed_data: changed, refresh: false });
			cc.orphan_unsaved_instance(self);
			const fresh = make_sibling(self, { id: self.orphaned_id });
			fresh.data = { ...fresh.data, ...MULTI(), changed_data: [] };
			fresh.db_data = { ...fresh.db_data, ...MULTI() };
			return { self, fresh };
		};

		test('O12. a newer save of ANOTHER item keeps the orphan and its edit', async () => {
			const { self, fresh } = await make_multi_orphan([ITEM(1, 'A1')]);

			await fresh.change_value({ changed_data: [ITEM(2, 'B2')], refresh: false });
			await tick();

			expect(events.orphaned_unsaved.has(self), 'an edit of another item retired the orphan').toBe(
				true,
			);
			const before = requests.length;
			await cc.save_unsaved_components();
			await tick();
			expect(requests.length, 'the orphan edit of item 1 was never sent').toBe(before + 1);
			expect(requests[requests.length - 1].data.changed_data).toEqual([ITEM(1, 'A1')]);
			expect(events.orphaned_unsaved.has(self)).toBe(false);
		});

		test('O13. two inserts of DIFFERENT locators are independent; the same locator supersedes', async () => {
			const LOCATOR = (section_id: string) => ({
				action: 'insert',
				key: null,
				value: { type: 'dd151', section_tipo: 'test3', section_id },
			});
			const x = LOCATOR('7');
			const { self, fresh } = await make_multi_orphan([x]);

			await fresh.save([LOCATOR('8')]);
			await tick();
			expect(events.orphaned_unsaved.has(self), 'an insert of Y retired the insert of X').toBe(
				true,
			);

			await fresh.save([LOCATOR('7')]);
			await tick();
			expect(events.orphaned_unsaved.has(self), 'a newer insert of X left the older one').toBe(
				false,
			);
			const before = requests.length;
			await cc.save_unsaved_components();
			expect(requests.length).toBe(before);
		});

		test("O14. an orphan still sends its item when a live instance's pending edit is on ANOTHER item", async () => {
			const { self, fresh } = await make_multi_orphan([ITEM(1, 'A1')]);
			fresh.set_changed_data(ITEM(2, 'typed later'));
			const before = requests.length;

			const answer: Any = await self.save();
			await tick();

			expect(answer.ok, 'the orphan was retired by an unrelated pending edit').toBe(true);
			expect(requests.length).toBe(before + 1);
			expect(requests[requests.length - 1].data.changed_data).toEqual([ITEM(1, 'A1')]);
			expect(events.get_unsaved_instances()).toContain(fresh);
		});

		test('O15. a whole-field save (set_data) supersedes every item of the orphan', async () => {
			const { self, fresh } = await make_multi_orphan([ITEM(1, 'A1')]);

			await fresh.save([{ action: 'set_data', key: null, value: [{ id: 1, value: 'z' }] }]);
			await tick();

			expect(events.orphaned_unsaved.has(self)).toBe(false);
			expect(self.status).toBe('destroyed');
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	describe('E. events.js snapshots are copies', () => {
		test('E1. get_unsaved_instances and uncommitted_nodes_snapshot cannot mutate the registry', () => {
			const instance = {};
			const node = {};
			events.register_unsaved_instance(instance);
			events.register_uncommitted_input(node);

			const listed = events.get_unsaved_instances();
			const nodes = events.uncommitted_nodes_snapshot();
			expect(listed).toEqual([instance]);
			expect(nodes).toEqual([node]);

			listed.length = 0;
			nodes.length = 0;
			expect(events.get_unsaved_instances()).toEqual([instance]);
			expect(events.uncommitted_nodes_snapshot()).toEqual([node]);
		});

		test('E2. uncommitted_nodes_snapshot drops a node that left the document', () => {
			const had_document = 'document' in globals;
			const saved_document = globals.document;
			let in_document = true;
			globals.document = { contains: () => in_document };
			try {
				const node = { nodeType: 1 };
				events.register_uncommitted_input(node);
				expect(events.uncommitted_nodes_snapshot()).toEqual([node]);

				in_document = false; // a refresh re-rendered the field
				expect(events.uncommitted_nodes_snapshot(), 'a detached node was listed').toEqual([]);
			} finally {
				if (had_document) globals.document = saved_document;
				else Reflect.deleteProperty(globals, 'document');
			}
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	describe('F. the unsaved-field rule: a field is unsaved while only it holds its text', () => {
		// The real listeners of events.js, the real ui.component.error and the real views, over
		// a small DOM (classes, attributes, a tree and the three event phases).
		type Handler = (e: unknown) => unknown;
		type Listener = { type: string; capture: boolean; handler: Handler };
		const listeners: Listener[] = [];
		const kept: Record<string, unknown> = {};

		/** one compound selector: tag, .class, [attr], [attr="value"] */
		const matches_one = (node: Dom, query: string): boolean =>
			(query.match(/^[a-z]+|\.[\w-]+|\[[^\]]+\]/g) ?? []).every((part) => {
				if (part.startsWith('.')) return node.classes.has(part.slice(1));
				if (!part.startsWith('[')) return node.tagName === part.toUpperCase();
				const [name = '', value] = part.slice(1, -1).split('=');
				const held = node.getAttribute(name);
				return held !== null && (value === undefined || held === value.replace(/['"]/g, ''));
			});
		class Dom {
			[key: string]: Any;
			nodeType = 1;
			parentNode: Dom | null = null;
			children: Dom[] = [];
			classes = new Set<string>();
			attributes = new Map<string, string>();
			handlers: { type: string; handler: Handler }[] = [];
			textContent = '';
			value: Any = '';
			dataset: Record<string, string> = {};
			tagName: string;
			classList = {
				add: (...names: string[]) => void names.forEach((name) => void this.classes.add(name)),
				remove: (...names: string[]) =>
					void names.forEach((name) => void this.classes.delete(name)),
				contains: (name: string) => this.classes.has(name),
				toggle: (name: string, on: boolean) =>
					void (on ? this.classes.add(name) : this.classes.delete(name)),
			};
			constructor(options: Any = {}) {
				this.tagName = String(options.element_type ?? 'div').toUpperCase();
				if (options.type) this.type = options.type;
				for (const name of (options.class_name ?? '').split(' ')) if (name) this.classes.add(name);
				this.value = options.value ?? '';
				this.dataset = { ...options.dataset };
				this.textContent = String(options.text_content ?? options.inner_html ?? '');
				options.parent?.append(this);
			}
			append(...nodes: Dom[]) {
				for (const node of nodes) {
					node.remove();
					node.parentNode = this;
					this.children.push(node);
				}
			}
			appendChild(node: Dom) {
				this.append(node);
				return node;
			}
			remove() {
				if (this.parentNode) {
					this.parentNode.children = this.parentNode.children.filter((el) => el !== this);
				}
				this.parentNode = null;
			}
			replaceWith(node: Dom) {
				this.parentNode?.append(node);
				this.remove();
			}
			setAttribute(name: string, value: string) {
				this.attributes.set(name, String(value));
			}
			getAttribute(name: string): string | null {
				return this.attributes.get(name) ?? this.dataset[name.replace(/^data-/, '')] ?? null;
			}
			removeAttribute(name: string) {
				this.attributes.delete(name);
			}
			hasAttribute(name: string) {
				return this.getAttribute(name) !== null;
			}
			matches(query: string) {
				return query.split(',').some((one) => matches_one(this, one.trim()));
			}
			closest(query: string): Dom | null {
				return this.matches(query) ? this : (this.parentNode?.closest(query) ?? null);
			}
			contains(node: Dom | null): boolean {
				return node !== null && (node === this || this.contains(node.parentNode));
			}
			querySelectorAll(query: string): Dom[] {
				if (query.startsWith(':scope>')) {
					return this.children.filter((el) => el.matches(query.slice(7)));
				}
				return this.children.flatMap((el) => [
					...(el.matches(query) ? [el] : []),
					...el.querySelectorAll(query),
				]);
			}
			querySelector(query: string): Dom | null {
				return this.querySelectorAll(query)[0] ?? null;
			}
			focus() {}
			addEventListener(type: string, handler: Handler) {
				this.handlers.push({ type, handler });
			}
			/** the browser's order: the document's capture phase, the view's own handler, bubble */
			fire(type: string, event: Any = {}) {
				const e = { target: this, stopPropagation() {}, preventDefault() {}, ...event };
				const on_document = (capture: boolean) => {
					for (const el of listeners) if (el.type === type && el.capture === capture) el.handler(e);
				};
				on_document(true);
				for (const el of this.handlers) if (el.type === type) el.handler.call(this, e);
				on_document(false);
			}
			/** what the user does: types the text and leaves the field */
			enter(text: string) {
				this.type_in(text);
				this.fire('change');
				this.fire('focusout');
			}
			type_in(text: string) {
				this.value = text;
				this.fire('input');
			}
			/** goes into the field and out again, by keyboard */
			visit() {
				this.fire('keyup', { key: 'Tab' });
				this.fire('focusout');
			}
		}
		const page = new Dom({ element_type: 'body' });

		beforeAll(async () => {
			for (const key of ['document', 'DocumentFragment', 'HTMLElement', 'IntersectionObserver']) {
				kept[key] = globals[key];
			}
			globals.document = {
				contains: (node: Dom) => page.contains(node),
				addEventListener: (type: string, handler: Handler, options?: Any) =>
					listeners.push({ type, handler, capture: options?.capture === true }),
			};
			globals.DocumentFragment = Dom;
			globals.IntersectionObserver = class {
				observe() {}
				disconnect() {}
			};
			events.events_init();
			// the masked ui.js, by another name: its own component.error
			const real_ui = (await import(`${UI_PATH}?unsaved_field_rule`)).ui;
			globals.HTMLElement = Dom; // after ui.js, whose dialog element would register itself
			ui_overrides.error = real_ui.component.error;
			ui_overrides.create_dom_element = (options: Any) => new Dom(options);
			ui_overrides.build_content_data = () => new Dom({ class_name: 'content_data' });
			ui_overrides.build_wrapper_edit = (_self: Any, { content_data }: Any) => {
				const wrapper = new Dom({ class_name: 'wrapper_component edit' });
				wrapper.append(content_data);
				return wrapper;
			};
		});
		afterAll(() => {
			for (const name of Object.keys(ui_overrides)) Reflect.deleteProperty(ui_overrides, name);
			for (const [key, value] of Object.entries(kept)) {
				if (value === undefined) Reflect.deleteProperty(globals, key);
				else globals[key] = value;
			}
		});
		beforeEach(() => {
			for (const node of [...page.children]) node.remove();
		});

		const unsaved = () => globals.unsaved_data;
		const settle = (self: Any) => cc.component_common.prototype.settle.call(self);
		/** an edit-mode component on the page, with `fields` inputs */
		const make_fields = (fields: number) => {
			const self = make_instance();
			const wrapper = new Dom({ class_name: 'wrapper_component edit', parent: page });
			self.node = wrapper;
			const inputs = Array.from(
				{ length: fields },
				() => new Dom({ element_type: 'input', parent: wrapper }),
			);
			return { self, wrapper, inputs, field: inputs[0] as Dom };
		};
		const store = (self: Any, value: string) =>
			self.change_value({ changed_data: EDIT(value), refresh: false });
		const failed_field = async () => {
			const made = make_fields(1);
			responders.push(() => failure('client.aborted'));
			await store(made.self, 'typed');
			expect(made.wrapper.classList.contains('error')).toBe(true);
			return made;
		};
		/** a field whose view takes only digits, as component_number's */
		const only_digits = (self: Any, input: Dom) =>
			input.addEventListener('change', () => {
				const valid = /^\d*$/.test(input.value);
				ui_stub.component.error(!valid, input);
				if (valid) return store(self, input.value);
			});

		test('F1. typed into and undone after a failed save: the retry that succeeds leaves nothing unsaved', async () => {
			const { self, field } = await failed_field();
			for (const type of ['input', 'input', 'focusout']) field.fire(type);
			expect(unsaved(), 'the failed edit itself is unsaved').toBe(true);
			await self.save();
			expect(unsaved(), 'everything is stored').toBe(false);
		});

		test('F2. and so does another value typed over the failed one', async () => {
			const { self, field } = await failed_field();
			field.addEventListener('change', () => store(self, 'again'));
			field.enter('again');
			await settle(self);
			expect(requests.at(-1).data.changed_data[0].value).toBe('again');
			expect(unsaved()).toBe(false);
		});

		test('F3. a refused text stays guarded, also when another value of the component fails to save', async () => {
			const { self, field } = make_fields(1);
			only_digits(self, field);
			field.enter('abc');
			expect(unsaved()).toBe(true);
			responders.push(() => failure('client.aborted'));
			await store(self, 'other');
			field.visit();
			await self.save();
			field.visit();
			expect(unsaved(), 'only the field holds the refused text').toBe(true);
			field.enter('5');
			await settle(self);
			expect(unsaved()).toBe(false);
		});

		test('F4. each field answers for itself: one accepted never releases, nor marks, another (RDF-54)', async () => {
			const { self, wrapper, inputs } = make_fields(2);
			const [first, second] = inputs as [Dom, Dom];
			for (const input of inputs) only_digits(self, input);
			first.enter('abc');
			second.enter('7');
			await settle(self);
			first.visit();
			second.visit();
			expect(unsaved(), 'the first text is nowhere else').toBe(true);
			expect(first.getAttribute('aria-invalid')).toBe('true');
			expect(second.hasAttribute('aria-invalid')).toBe(false);
			expect(wrapper.classList.contains('error'), 'a save does not hide the refused one').toBe(
				true,
			);
			// a component drawn inside this one marks itself, not this one
			const inner = new Dom({ class_name: 'wrapper_component edit', parent: wrapper });
			ui_stub.component.error(true, new Dom({ element_type: 'input', parent: inner }));
			first.enter('12');
			await settle(self);
			expect(wrapper.classList.contains('error')).toBe(false);
			inner.remove();
			events.drop_replaced_fields();
			expect(unsaved(), 'both are stored').toBe(false);
			expect(wrapper.classList.contains('error')).toBe(false);
		});

		test('F11. a lookup box, the panel of the 3D viewer and a list filter hold nothing of the record', () => {
			const { wrapper, field } = make_fields(1);
			for (const class_name of [
				'wrapper_service_autocomplete',
				'gui-wrapper',
				'wrapper_component search',
			]) {
				const box = new Dom({ class_name, parent: wrapper });
				new Dom({ element_type: 'input', parent: box }).type_in('query');
				expect(unsaved(), class_name).toBe(false);
			}
			field.type_in('typed');
			expect(unsaved(), 'control: a field of the record').toBe(true);
		});

		test('F5. the records filter: its filter box and a Tab through its rows are nothing to save (RDF-54)', async () => {
			const js = join(CLIENT_ROOT, 'core', 'component_filter_records', 'js');
			const { component_filter_records } = await import(join(js, 'component_filter_records.js'));
			const { view_default_edit_filter_records } = await import(
				join(js, 'view_default_edit_filter_records.js')
			);
			const self = make_instance({
				model: 'component_filter_records',
				context: {},
				show_interface: {},
			});
			Object.setPrototypeOf(self, component_filter_records.prototype);
			self.data.entries = [];
			self.db_data.entries = [];
			self.data.datalist = ['zzflt1', 'zzflt2'].map((tipo) => ({ tipo, label: tipo }));
			self.node = await view_default_edit_filter_records.render(self, {});
			page.append(self.node);
			const [row, other] = self.node.querySelectorAll('.input_value');
			const filter_box = self.node.querySelector('.filter_input');

			row.enter('abc');
			expect(unsaved()).toBe(true);
			filter_box.enter('query');
			other.visit();
			row.enter('5');
			await settle(self);
			expect(self.data.entries).toMatchObject([{ tipo: 'zzflt1', value: [5] }]);
			expect(unsaved(), 'the only edit is stored').toBe(false);
			other.visit();
			expect(unsaved(), 'nothing was typed').toBe(false);
			filter_box.type_in('query');
			expect(unsaved(), 'a filter being typed').toBe(false);

			// typed again while the save is on the wire: the save writes its list over nothing
			const wire = deferred();
			responders.push(async (body: Any) => {
				await wire.promise;
				return success_for(body);
			});
			row.enter('5,5,7');
			row.type_in('5,7,9');
			wire.resolve(true);
			await settle(self);
			await tick();
			expect(row.value, 'the text typed meanwhile stays').toBe('5,7,9');
			expect(unsaved()).toBe(true);
		});

		test('F6. the map: a refused coordinate that Reload or a pan replaced is not unsaved (RDF-55)', async () => {
			const js = join(CLIENT_ROOT, 'core', 'component_geolocation', 'js');
			const { component_geolocation } = await import(join(js, 'component_geolocation.js'));
			const { get_content_value } = await import(join(js, 'view_default_edit_geolocation.js'));
			for (const stored of [{ id: 1, lat: 10, lon: 20, zoom: 5, alt: 3 }, null]) {
				const { self, wrapper } = make_fields(0);
				Object.setPrototypeOf(self, component_geolocation.prototype);
				const entries = stored ? [stored] : [];
				Object.assign(self, {
					model: 'component_geolocation',
					events_tokens: [],
					current_value: [],
					FeatureGroup: {},
					default_view: { lat: 0, lon: 0, zoom: 1 },
				});
				self.data.entries = structuredClone(entries);
				self.db_data.entries = structuredClone(entries);
				const content_value = get_content_value(0, stored, self);
				wrapper.append(content_value);
				const input = (name: string) => content_value.querySelector(`input[data-name="${name}"]`);

				input('lat').enter('abc');
				input('alt').enter('high');
				expect(unsaved()).toBe(true);
				content_value.querySelector('.map_reload').fire('click');
				expect(input('lat').value).toBe(stored?.lat ?? '');
				expect(input('alt').value).toBe(stored?.alt ?? '');
				expect(unsaved(), 'the stored values are shown again').toBe(false);
				expect(wrapper.classList.contains('error')).toBe(false);

				input('lat').enter('abc');
				input('alt').enter('high');
				const pan = () =>
					self.update_input_values(0, { lat: 0, lon: 2, zoom: 3 }, content_value.map_container);
				pan();
				expect(input('lat').value).toBe(0);
				expect(input('lat').hasAttribute('aria-invalid')).toBe(false);
				expect(unsaved(), 'the altitude is no part of the view: its text is still there').toBe(
					true,
				);
				expect(wrapper.classList.contains('error')).toBe(true);
				input('alt').enter('12');
				expect(unsaved()).toBe(false);
				wrapper.classList.add('error', 'save_failed');
				pan();
				expect(wrapper.classList.contains('error'), 'the mark of a failed save').toBe(true);
			}
		});

		test('F7. a refused date part stands for its whole group, and so does its correction', async () => {
			const { change_handler } = await import(
				join(CLIENT_ROOT, 'core', 'component_date', 'js', 'render_edit_component_date.js')
			);
			const { self, wrapper } = make_fields(0);
			self.data.entries = [];
			self.parse_string_period = ({ year }: { year: string }) =>
				year === 'x' ? { error: new ApiError({ code: 'validation.value' }) } : { data: { year } };
			const input_wrap = new Dom({ class_name: 'input-group', parent: wrapper });
			const parts = ['year', 'day'].map(
				() => new Dom({ element_type: 'input', parent: input_wrap }),
			);
			const [year, day] = parts as [Dom, Dom];
			for (const part of parts) {
				part.addEventListener('change', () =>
					change_handler({
						self,
						input_value: { year: year.value, day: day.value },
						key: 0,
						input_wrap,
						type: 'period',
					}),
				);
			}
			year.enter('x');
			day.enter('3');
			expect(unsaved(), 'neither part is stored').toBe(true);
			year.enter('2');
			await self.settle();
			expect(unsaved()).toBe(false);
			expect(input_wrap.classList.contains('error')).toBe(false);
		});

		test('F8. a new render takes its refused fields with it', async () => {
			const { self, field, wrapper } = make_fields(1);
			only_digits(self, field);
			field.enter('abc');
			expect(unsaved()).toBe(true);
			const content_data = new Dom({ class_name: 'content_data', parent: wrapper });
			content_data.append(field);
			Object.assign(wrapper, { content_data });
			self.context = {};
			self.status = 'built';
			self.edit = async () => new Dom({ class_name: 'content_data' });
			await common.common.prototype.render.call(self, { render_level: 'content' });
			expect(page.contains(field)).toBe(false);
			expect(unsaved(), 'the text is gone with the field').toBe(false);
		});

		test('F9. an address the IRI field refused is guarded until it is corrected', async () => {
			const { view_default_edit_iri } = await import(
				join(CLIENT_ROOT, 'core', 'component_iri', 'js', 'view_default_edit_iri.js')
			);
			const { component_iri } = await import(
				join(CLIENT_ROOT, 'core', 'component_iri', 'js', 'component_iri.js')
			);
			const self = make_instance({
				model: 'component_iri',
				context: { properties: { use_title: false } },
				show_interface: {},
				ar_instances: [],
			});
			Object.setPrototypeOf(self, component_iri.prototype);
			self.data.entries = [{ id: 1, iri: 'https://test.example' }];
			self.db_data.entries = structuredClone(self.data.entries);
			self.node = await view_default_edit_iri.render(self, {});
			page.append(self.node);
			await tick();
			const address = self.node.querySelector('.url');
			address.enter('test.example');
			address.visit();
			expect(address.classList.contains('error')).toBe(true);
			expect(unsaved()).toBe(true);
			address.enter('https://test.example/2');
			await self.save();
			expect(unsaved()).toBe(false);
		});

		test('F10. a password draft emptied by Escape is not unsaved, with the field still in focus', async () => {
			const { view_default_edit_password } = await import(
				join(CLIENT_ROOT, 'core', 'component_password', 'js', 'view_default_edit_password.js')
			);
			const { self, wrapper } = make_fields(0);
			self.model = 'component_password';
			wrapper.append(await view_default_edit_password.render(self, { render_level: 'content' }));
			for (const input of wrapper.querySelectorAll('input')) input.type_in('draft');
			expect(unsaved()).toBe(true);
			wrapper.querySelector('input')?.fire('keydown', { key: 'Escape' });
			expect(wrapper.querySelectorAll('input').map((el) => el.value)).toEqual(['', '']);
			expect(unsaved()).toBe(false);
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	describe('W. orphaned_unsaved writers are confined', () => {
		// (the source census over the browser trees lives in
		// orphaned_unsaved_writers_tripwire.test.ts — an indexed tripwire on the
		// shared browser lister; these legs pin the OUTCOME)
		test('W3. the exported view has no mutators and is frozen; the writers are not exported', () => {
			const view = events.orphaned_unsaved;
			expect(Object.isFrozen(view)).toBe(true);
			expect(view.add).toBeUndefined();
			expect(view.delete).toBeUndefined();
			expect(view.clear).toBeUndefined();
			expect(typeof view.has).toBe('function');
			expect(typeof view.size).toBe('number');
			expect(events.add_orphaned_unsaved, 'a writer is exported').toBeUndefined();
			expect(events.delete_orphaned_unsaved, 'a writer is exported').toBeUndefined();
		});

		test('W4. OUTCOME: the writer capability is already claimed — any other module is refused', () => {
			// component_common.js (imported above) claimed it at load: whatever
			// spelling a later module uses to reach the claim, it throws
			expect(typeof events.claim_orphaned_unsaved_writers).toBe('function');
			expect(() => events.claim_orphaned_unsaved_writers()).toThrow(/already claimed/);
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	describe('D. datalist is never uploaded and survives the save echo', () => {
		const with_datalist = () => {
			const datalist = [{ tipo: 'dd1', section_tipo: 'dd1', parent: null }];
			const self = make_instance();
			self.data.datalist = datalist;
			return { self, datalist };
		};

		test('D1. the request body has no datalist and keeps the save keys', async () => {
			const { self } = with_datalist();
			await self.save(EDIT('new'));
			expect(requests.length).toBe(1);
			const data = requests[0].data;
			expect('datalist' in data, 'the datalist was uploaded').toBe(false);
			expect(data.changed_data).toEqual(EDIT('new'));
			expect(data.entries).toEqual(['stored']);
			expect(data.tipo).toBe('test1');
			expect(data.section_tipo).toBe('test2');
			expect(data.section_id).toBe(self.section_id);
		});

		test('D2. an echo without a datalist keeps the SAME array', async () => {
			const { self, datalist } = with_datalist();
			const answer: Any = await self.save(EDIT('new'));
			expect(answer.ok).toBe(true);
			expect(self.data.datalist).toBe(datalist);
		});

		test('D3. an echo with its own datalist replaces it', async () => {
			const { self, datalist } = with_datalist();
			const fresh = [{ tipo: 'dd2' }];
			responders.push((body: Any) => {
				const answer: Any = success_for(body);
				answer.data.data[0].datalist = fresh;
				return answer;
			});
			await self.save(EDIT('new'));
			expect(self.data.datalist).not.toBe(datalist);
			expect(self.data.datalist).toEqual(fresh);
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	// G. component_geolocation: the typed coordinate, the early edit, the drawn
	//    layers and the Save button (RDA-882, 912, 908, 1018). The real component
	//    over a stand-in map: no Leaflet, no DOM.
	// ──────────────────────────────────────────────────────────────────────────

	describe('G. component_geolocation', () => {
		const GEO_JS = join(CLIENT_ROOT, 'core', 'component_geolocation', 'js');
		const STORED = {
			id: 1,
			lat: 10,
			lon: 20,
			zoom: 5,
			lib_data: [{ layer_id: 1, layer_data: [] }],
		};
		let geo: Any;
		let field: Any;
		const kept: Record<string, unknown> = {};

		/** Leaflet's FeatureGroup, as far as the component reads it */
		class FakeGroup {
			shapes: Any[] = [];
			options: Any = {};
			constructor(public dedalo_layer_id?: number) {}
			hasLayer(shape: Any) {
				return this.shapes.includes(shape);
			}
			addLayer(shape: Any) {
				if (!this.hasLayer(shape)) this.shapes.push(shape);
				return this;
			}
			removeLayer(shape: Any) {
				this.shapes = this.shapes.filter((el) => el !== shape);
				return this;
			}
			eachLayer(fn: Any) {
				for (const el of [...this.shapes]) fn(el);
			}
			toGeoJSON() {
				return { type: 'FeatureCollection', features: [] };
			}
		}
		/** a drawn shape: `remove()` takes it off the MAP only, as Leaflet's does */
		const shape = (name: string): Any => ({
			name,
			options: {},
			on_map: true,
			handlers: {} as Any,
			on(event: string, fn: Any) {
				this.handlers[event] = fn;
			},
			pm: { enable: () => {}, disable: () => {} },
			remove() {
				this.on_map = false;
			},
			removeFrom(group: Any) {
				group.removeLayer?.(this);
				return this;
			},
			addTo(group: Any) {
				group.addLayer(this);
				return this;
			},
			bindPopup: () => {},
			toGeoJSON: () => ({ type: 'Feature', properties: { name }, geometry: null }),
		});
		class FakeMap {
			handlers: Any = {};
			view: Any;
			layer_group: Any = null;
			scrollWheelZoom = { disable: () => {} };
			pm = {
				addControls: () => {},
				setGlobalOptions: (options: Any) => {
					if (options.layerGroup) this.layer_group = options.layerGroup;
				},
			};
			constructor(_container?: Any, options: Any = {}) {
				this.view = { lat: options.center?.lat, lon: options.center?.lon, zoom: options.zoom };
			}
			on(event: string, fn: Any) {
				this.handlers[event] = fn;
			}
			whenReady() {}
			getContainer = () => ({ isConnected: true, dataset: { key: '0' } });
			getZoom = () => this.view.zoom;
			setView([lat, lon]: number[], zoom: number) {
				this.view = { lat, lon, zoom };
			}
		}

		beforeAll(async () => {
			for (const key of ['L', 'document', 'MutationObserver']) kept[key] = globals[key];
			globals.L = {
				Map: FakeMap,
				LatLng: class {
					constructor(
						public lat: number,
						public lon: number,
					) {}
				},
				Circle: class {},
				Marker: class {},
			};
			globals.document = { documentElement: {} };
			globals.MutationObserver = class {
				observe() {}
				disconnect() {}
			};
			geo = await import(join(GEO_JS, 'component_geolocation.js'));
			field = await import(join(GEO_JS, 'coordinate_field.js'));
		});
		afterAll(() => {
			for (const [key, value] of Object.entries(kept)) {
				if (value === undefined) delete globals[key];
				else globals[key] = value;
			}
		});

		const make_geo = (overrides: Record<string, unknown> = {}): Any => {
			const instance = make_instance({ model: 'component_geolocation' });
			Object.setPrototypeOf(instance, geo.component_geolocation.prototype);
			instance.node.classList.toggle = (name: string, on: boolean) =>
				on ? instance.node.classList.add(name) : instance.node.classList.remove(name);
			instance.data = { ...instance.data, entries: [structuredClone(STORED)] };
			instance.db_data = { ...instance.db_data, entries: [structuredClone(STORED)] };
			return Object.assign(instance, {
				current_value: [],
				FeatureGroup: {},
				active_layer_id: 1,
				default_view: { lat: 0, lon: 0, zoom: 1 },
				is_data_changed: false,
				map: null,
				get_popup_content: () => null,
				build_source_layers: () => {},
				get_osm_layer: () => ({ addTo: () => ({}) }),
				...overrides,
			});
		};

		/** two drawn layers; layer 1 holds `a`, layer 2 holds `b`; layer 1 is active */
		const make_drawn = (): Any => {
			const a = shape('a');
			const b = shape('b');
			const self = make_geo({
				map: new FakeMap(),
				ar_layer_loaded: [
					{ layer_id: 1, layer_data: [] },
					{ layer_id: 2, layer_data: [] },
				],
				FeatureGroup: { 1: new FakeGroup(1).addLayer(a), 2: new FakeGroup(2).addLayer(b) },
			});
			self.set_active_layer(1);
			self.init_draw_editor();
			const stored_shapes = (layer_id: number) =>
				self.current_value[0].lib_data
					.find((el: Any) => el.layer_id === layer_id)
					.layer_data.features.map((el: Any) => el.properties.name);
			return { self, a, b, stored_shapes };
		};

		test('G1. a typed coordinate is one whole number: the comma is a decimal point, a rest is refused', () => {
			const { parse_coordinate } = field;
			expect(parse_coordinate('lat', '41,3874')).toEqual({ valid: true, value: 41.3874 });
			expect(parse_coordinate('lat', ' -0.5 ')).toEqual({ valid: true, value: -0.5 });
			expect(parse_coordinate('lon', '0')).toEqual({ valid: true, value: 0 });
			expect(parse_coordinate('alt', '')).toEqual({ valid: true, value: null });
			expect(parse_coordinate('alt', '-430,5')).toEqual({ valid: true, value: -430.5 });
			for (const [name, text] of [
				['lat', '41.38 N'],
				['lat', '41º23'],
				['lat', '1,234.5'],
				['lat', '41,38,74'],
				['lat', '-'],
				['lat', '0x10'],
				['lat', 'Infinity'],
				['lat', '413874'],
				['lat', '-90.1'],
				['lon', '180.5'],
				['zoom', '-1'],
			]) {
				expect(parse_coordinate(name, text), `${name} ${text}`).toEqual({
					valid: false,
					value: null,
				});
			}
		});

		test('G2. a coordinate typed while the map libraries load is what the map opens on and Save sends', async () => {
			const libs = deferred();
			const self = make_geo({ load_libs: () => libs.promise });
			const opening = self.get_map({ isConnected: true, dataset: { key: '0' } }, 0);
			self.handle_coord_change(0, 'lat', 41.5);
			libs.resolve(true);
			await opening;

			expect(self.map.view).toEqual({ lat: 41.5, lon: 20, zoom: 5 });
			expect(self.ar_layer_loaded).toEqual(STORED.lib_data);
			await self.save_entry(0);
			expect(requests).toHaveLength(1);
			expect(requests[0].data.changed_data[0].value).toEqual({ ...STORED, lat: 41.5 });
		});

		test('G3. an untouched record opens on its stored entry, a buffer of an earlier render included', async () => {
			const self = make_geo({ load_libs: async () => true });
			self.current_value[0] = { ...STORED, lat: 77 };
			await self.get_map({ isConnected: true, dataset: { key: '0' } }, 0);
			expect(self.current_value[0]).toEqual(STORED);
			expect(self.map.view).toEqual({ lat: 10, lon: 20, zoom: 5 });
			await self.save_entry(0);
			expect(requests).toHaveLength(0);
		});

		test('G4. a marker removed by its own right click leaves the record too', () => {
			const { self, a, stored_shapes } = make_drawn();
			// geoman's _removeMarker: off the map, then the event
			a.remove();
			self.map.handlers['pm:remove']({ layer: a });
			expect(stored_shapes(1)).toEqual([]);
			expect(self.data.changed_data.at(-1).value.lib_data[0].layer_data.features).toEqual([]);
		});

		test('G5. a shape of a layer that is NOT active, removed with the removal tool, leaves its own layer', () => {
			const { self, b, stored_shapes } = make_drawn();
			b.removeFrom(self.map.layer_group);
			b.remove();
			self.map.handlers['pm:remove']({ layer: b });
			expect(stored_shapes(2)).toEqual([]);
			expect(stored_shapes(1)).toEqual(['a']);
		});

		test('G6. a cut shape stays in the layer it was cut from, once', () => {
			const { self, b, stored_shapes } = make_drawn();
			const cut = shape('b_cut');
			// geoman adds the result to the active group and takes the original from that one only
			self.map.layer_group.addLayer(cut);
			b.removeFrom(self.map.layer_group);
			b.remove();
			self.map.handlers['pm:cut']({ layer: cut, originalLayer: b });
			expect(stored_shapes(2)).toEqual(['b_cut']);
			expect(stored_shapes(1)).toEqual(['a']);
		});

		test('G7. a new shape goes to ONE layer: geoman draws into the one the component calls active', () => {
			const { self, stored_shapes } = make_drawn();
			self.set_active_layer(2);
			const drawn = shape('new');
			self.map.layer_group.addLayer(drawn);
			self.map.handlers['pm:create']({ layer: drawn });
			expect(stored_shapes(2)).toEqual(['b', 'new']);
			expect(self.FeatureGroup[1].shapes.map((el: Any) => el.name)).toEqual(['a']);
			// the click on a shape goes through the same door
			drawn.handlers.click();
			expect(self.map.layer_group).toBe(self.FeatureGroup[2]);
			self.set_active_layer(1);
			drawn.handlers.click();
			expect(self.map.layer_group).toBe(self.FeatureGroup[2]);
		});

		test('G8. a refused Save leaves the button armed: the next click sends the value again', async () => {
			const self = make_geo();
			self.handle_coord_change(0, 'lat', 41.5);
			responders.push(() => failure('perm.denied'));
			expect(api_error.request_failed(await self.save_entry(0))).toBe(true);
			expect(self.is_data_changed).toBe(true);
			await self.save_entry(0);
			expect(requests).toHaveLength(2);
			expect(requests[1].data.changed_data[0].value.lat).toBe(41.5);
			expect(self.is_data_changed).toBe(false);
			expect(await self.save_entry(0)).toBe(null);
			expect(requests).toHaveLength(2);
		});

		test('G9. an edit made while the save is on the wire is not called saved, and the next click sends it', async () => {
			const self = make_geo();
			self.handle_coord_change(0, 'lat', 41.5);
			const wire = deferred();
			responders.push(async (body: Any) => {
				const answer = structuredClone(success_for(body));
				await wire.promise;
				return answer;
			});
			const first = self.save_entry(0);
			await tick();
			self.handle_coord_change(0, 'lon', 2.25);
			wire.resolve(true);
			await first;
			expect(requests[0].data.changed_data[0].value.lon).toBe(20);
			expect(self.is_data_changed).toBe(true);
			await self.save_entry(0);
			expect(requests[1].data.changed_data[0].value).toMatchObject({ lat: 41.5, lon: 2.25 });
			expect(self.is_data_changed).toBe(false);
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	// K. the edit lock's heartbeat: its answer is read (RDA-879)
	// ──────────────────────────────────────────────────────────────────────────

	describe('K. the lock heartbeat', () => {
		let page: Any;
		let blurs = 0;
		let saved_document: unknown;
		beforeAll(async () => {
			saved_document = globals.document;
			globals.document = { activeElement: { blur: () => blurs++ } };
			page = await import(join(CLIENT_ROOT, 'core', 'page', 'js', 'page.js'));
		});
		afterAll(() => {
			if (saved_document === undefined) Reflect.deleteProperty(globals, 'document');
			else globals.document = saved_document;
			(globals.page_globals as Any).component_active = null;
		});

		const beat = async (in_use: boolean, leave = false) => {
			blurs = 0;
			const self: Any = {};
			const held = make_instance();
			(globals.page_globals as Any).component_active = held;
			const activation = page.begin_lock_activation(self);
			responders.push(() => {
				if (leave) (globals.page_globals as Any).component_active = null;
				return { ok: true, data: null, in_use };
			});
			// the holder's own clean-up, when there is one
			responders.push(() => ({ ok: true, data: null }));
			await page.send_lock_heartbeat(self);
			const sent = requests.map((body: Any) => [body.action, body.options.action]);
			activation.dispose();
			responders = [];
			return sent;
		};
		const FOCUS = ['update_lock_components_state', 'focus'];

		test('K1. a holder whose lock went to someone else is taken off the field', async () => {
			expect(await beat(true)).toEqual([
				FOCUS,
				['update_lock_components_state', 'delete_user_section_locks'],
			]);
			expect(blurs).toBe(1);
		});

		test('K2. a refreshed lock, and a late answer for a field already left, change nothing', async () => {
			expect(await beat(false)).toEqual([FOCUS]);
			requests = [];
			expect(await beat(true, true)).toEqual([FOCUS]);
			expect(blurs).toBe(0);
		});
	});

	// ──────────────────────────────────────────────────────────────────────────
	// T. what the reference and draw dialogs offer under "Reuse tag" (RDA-885)
	// ──────────────────────────────────────────────────────────────────────────

	test('T1. a stored tag locator shows its text from either slice of the wire, newest first', async () => {
		const { get_reuse_values } = await import(
			join(CLIENT_ROOT, 'core', 'component_text_area', 'js', 'tag_reuse_values.js')
		);
		const TAGS = { from_component_tipo: 'test1', section_tipo: 'test65' };
		const stored = [1, 2, 3, 4].map((n) => ({ ...TAGS, section_id: String(n), tag_id: String(n) }));
		const tags_component = {
			datum: {
				data: [
					// in the reader's language the server sends NO fallback_value key
					{ ...TAGS, section_id: 1, entries: [{ id: 1, lang: 'lg-spa', value: 'moneda' }] },
					{ ...TAGS, section_id: 2, entries: [], fallback_value: [{ id: 1, value: 'coin' }] },
					{ ...TAGS, section_id: 3, entries: null },
				],
			},
		};
		const values = get_reuse_values(tags_component, stored);
		expect(values.map((el: Any) => [el.section_id, el.display_value])).toEqual([
			['3', ''],
			['2', 'coin'],
			['1', 'moneda'],
		]);
		expect(stored[0]).toEqual({ ...TAGS, section_id: '1', tag_id: '1' });
	});

	// ──────────────────────────────────────────────────────────────────────────
	// A. the permission matrix keeps the grants it cannot show (RDA-896)
	// ──────────────────────────────────────────────────────────────────────────

	test('A1. saving a profile sends back a stored grant its tree does not list', async () => {
		const { component_security_access } = await import(
			join(CLIENT_ROOT, 'core', 'component_security_access', 'js', 'component_security_access.js')
		);
		const hidden = { tipo: 'zzacc9', section_tipo: 'zzacc9', value: 3 };
		const shown = { tipo: 'zzacc1', section_tipo: 'zzacc1', value: 2 };
		const self = make_instance({ model: 'component_security_access' });
		Object.setPrototypeOf(self, component_security_access.prototype);
		self.context = { tipo: 'test1', section_tipo: 'test2' };
		self.data = {
			...self.data,
			entries: [shown, hidden],
			datalist: [
				{ tipo: 'zzacc1', section_tipo: 'zzacc1' },
				{ tipo: 'zzacc2', section_tipo: 'zzacc1' },
			],
		};
		await self.build(false);
		expect(self.has_unsaved_changes()).toBe(false);
		self.filled_value[1].value = 1; // an unrelated radio
		await self.save_changes();
		expect(requests.at(-1).data.changed_data[0].value).toEqual([
			{ ...shown },
			{ tipo: 'zzacc2', section_tipo: 'zzacc1', value: 1 },
			{ ...hidden },
		]);
	});

	// ──────────────────────────────────────────────────────────────────────────
	// L. one allow-list entry per section, however fast the row is edited (RDA-901)
	// ──────────────────────────────────────────────────────────────────────────

	test('L1. two changes of a new row before the first answer name one stored entry; other rows keep theirs', async () => {
		const { component_filter_records } = await import(
			join(CLIENT_ROOT, 'core', 'component_filter_records', 'js', 'component_filter_records.js')
		);
		const self = make_instance({ model: 'component_filter_records' });
		Object.setPrototypeOf(self, component_filter_records.prototype);
		self.data.entries = [];
		self.db_data.entries = [];
		// the server: an id-less update is appended, an id is replaced (applyUpdate)
		const stored: Any[] = [];
		const serve = (body: Any) => {
			for (const { id, value } of body.data.changed_data) {
				const at = stored.findIndex((el) => el.id === id);
				if (at === -1) stored.push({ ...value, id: stored.length + 1 });
				else stored[at] = { ...value, id };
			}
			body.data.entries = structuredClone(stored);
			return success_for(body);
		};
		responders = [serve, serve, serve, serve];
		await Promise.all([
			self.change_handler({ value: '12,15,40', tipo: 'zzflt1', row: 5 }),
			self.change_handler({ value: '7', tipo: 'zzflt2', row: 0 }),
			self.change_handler({ value: '8', tipo: 'zzflt3', row: 1 }),
			self.change_handler({ value: '12', tipo: 'zzflt1', row: 5 }),
		]);
		expect(stored.map(({ tipo, value }) => [tipo, value])).toEqual([
			['zzflt1', [12]],
			['zzflt2', [7]],
			['zzflt3', [8]],
		]);
		expect(self.data.changed_data ?? []).toEqual([]);
	});

	test('L3. RDF-23: a row emptied with nothing stored asks and says nothing; one still being stored is removed', async () => {
		const { component_filter_records } = await import(
			join(CLIENT_ROOT, 'core', 'component_filter_records', 'js', 'component_filter_records.js')
		);
		const alerts: string[] = [];
		const saved_alert = globals.alert;
		globals.alert = (text: string) => alerts.push(text);
		try {
			const self = make_instance({ model: 'component_filter_records' });
			Object.setPrototypeOf(self, component_filter_records.prototype);
			self.data.entries = [];
			self.db_data.entries = [];
			const type = (value: string) => self.change_handler({ value, tipo: 'zzflt1', row: 0 });

			expect(await type('abc')).toBe(false);
			expect(await type('')).toBe(true);
			expect(alerts).toEqual([]);
			expect(requests).toEqual([]);
			expect(globals.unsaved_data, 'nothing is left to save').toBe(false);

			// emptied before the answer that stores its entry
			responders.push((body) => {
				body.data.entries = [{ ...body.data.changed_data[0].value, id: 7 }];
				return success_for(body);
			});
			await Promise.all([type('12'), type('')]);
			expect(alerts).toEqual([]);
			expect(requests.map(({ data }) => data.changed_data[0])).toMatchObject([
				{ action: 'update', id: null },
				{ action: 'remove', id: 7 },
			]);
			expect(self.data.entries).toEqual([]);

			// the save that would have stored it failed, and so does its retry: nothing is stored
			const fail = () => failure('data.invalid_value');
			requests.length = 0;
			responders.push(fail, fail);
			await type('12');
			expect(globals.unsaved_data).toBe(true);
			expect(await type('')).toBe(true);
			expect(alerts).toEqual([]);
			expect(requests.map(({ data }) => data.changed_data[0].action)).toEqual(['update', 'update']);
			expect(self.data.entries).toEqual([]);
			expect(self.node.classList.contains('error')).toBe(false);
			expect(globals.unsaved_data).toBe(false);

			// no answer comes back, to the save, its replay or the probe: the row shows the ids
			// again, still not saved
			const lost = (body: Any) => ({
				ok: false,
				error: new ApiError({ code: 'client.timeout', transport: true }),
				replay: {
					body: JSON.stringify(body),
					options: {},
					idempotency_key: 'k',
					generation: 'g',
					created: Date.now(),
				},
			});
			responders.push(lost, lost, lost);
			await type('12');
			const input_node = { value: '', hasAttribute: () => false };
			const emptied = { value: '', tipo: 'zzflt1', row: 0, input_node };
			expect(await self.change_handler(emptied)).toBe(true);
			expect(responders).toEqual([]);
			expect(input_node.value).toBe('12');
			expect(self.node.classList.contains('error')).toBe(true);
			expect(globals.unsaved_data).toBe(true);
			expect(alerts).toEqual([]);
		} finally {
			globals.alert = saved_alert;
		}
	});

	test('L2. RDA-1335: a stored restriction outside the reviewer’s own profile is shown, read only', async () => {
		const { view_default_edit_filter_records } = await import(
			join(
				CLIENT_ROOT,
				...['core', 'component_filter_records', 'js', 'view_default_edit_filter_records.js'],
			)
		);
		const rows: Any[] = [];
		const make_node = (options: Any = {}) => {
			const node: Any = {
				...fake_node(),
				class_name: options.class_name ?? '',
				textContent: String(options.inner_html ?? options.text_content ?? ''),
				value: options.value ?? '',
				dataset: {},
				children: [],
				setAttribute: () => {},
				getAttribute: () => null,
				hasAttribute: () => false,
				addEventListener: () => {},
				append: () => {},
				appendChild: (child: Any) => node.children.push(child),
				querySelector: (query: string) =>
					node.children.find((child: Any) => child.class_name.includes(query.slice(1))) ?? null,
				querySelectorAll: () => [],
			};
			options.parent?.children.push(node);
			return node;
		};
		ui_overrides.create_dom_element = make_node;
		ui_overrides.build_content_data = () =>
			Object.assign(make_node(), {
				appendChild: (row: Any) => rows.push(row),
				querySelectorAll: () => rows,
			});
		const drawn = async (permissions: number) => {
			rows.length = 0;
			const self = make_instance({ model: 'component_filter_records', permissions, context: {} });
			self.data.datalist = [{ tipo: 'zzflt1', label: 'Mine', permissions: 2 }];
			self.data.entries = [
				{ id: 1, tipo: 'zzflt1', value: [4] },
				{ id: 2, tipo: 'zzflt2', value: [1, 2, 3] },
			];
			await view_default_edit_filter_records.render(self, { render_level: 'content' });
			return rows.map((row) => [
				...row.children.slice(0, 2).map((cell: Any) => cell.textContent),
				row.children[2].value || row.children[2].textContent,
				row.class_name.includes('read_only'),
			]);
		};
		const hidden = ['zzflt2', 'Your profile cannot edit this section: read only', '1,2,3', true];
		try {
			expect(await drawn(2)).toEqual([['zzflt1', 'Mine', '4', false], hidden]);
			expect(await drawn(1)).toEqual([['zzflt1', 'Mine', '4', true], hidden]);
		} finally {
			Reflect.deleteProperty(ui_overrides, 'create_dom_element');
			Reflect.deleteProperty(ui_overrides, 'build_content_data');
		}
	});

	// ──────────────────────────────────────────────────────────────────────────
	// B. the picker's filter boxes: what the user unticked, nothing else (RDA-904)
	// ──────────────────────────────────────────────────────────────────────────

	test('B1. a filter value or section nobody unticked comes up ticked, an old list of ticked ids included', async () => {
		const { is_ticked, remember_tick } = await import(
			join(CLIENT_ROOT, 'core', 'services', 'service_autocomplete', 'js', 'filter_ticks.js')
		);
		const picker = { id_base: 'zzpick1_zzpick2' };
		const store = new Map([['service_autocomplete_zzpick1_zzpick2', '["old"]']]);
		const saved_storage = globals.localStorage;
		globals.localStorage = {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, value),
		};
		try {
			expect(is_ticked(picker, 'new')).toBe(true);
			remember_tick(picker, 'a', false);
			remember_tick(picker, 'b', false);
			remember_tick(picker, 'b', true);
			expect(['a', 'b', 'new'].map((id) => is_ticked(picker, id))).toEqual([false, true, true]);
			expect(is_ticked({ id_base: 'zzpick1_zzpick3' }, 'a')).toBe(true);
			for (const key of [...store.keys()]) store.set(key, '{broken');
			expect(is_ticked(picker, 'a')).toBe(true);
		} finally {
			globals.localStorage = saved_storage;
		}
	});

	// ──────────────────────────────────────────────────────────────────────────
	// N2. the "+" of a drop-down list (RDA-891)
	// ──────────────────────────────────────────────────────────────────────────

	describe('N2. a new record from a select', () => {
		const HELD = { id: 1, section_tipo: 'zzsel1', section_id: '3' };
		const make_select = async (): Promise<Any> => {
			const { component_select } = await import(
				join(CLIENT_ROOT, 'core', 'component_select', 'js', 'component_select.js')
			);
			const self = make_instance({ model: 'component_select', refresh: async () => true });
			Object.setPrototypeOf(self, component_select.prototype);
			self.data.entries = [structuredClone(HELD)];
			self.db_data.entries = [structuredClone(HELD)];
			return self;
		};

		test('N2a. the creation is the ONLY save: a refused one leaves the stored value alone', async () => {
			const self = await make_select();
			responders = [() => failure('perm.denied')];
			expect(await self.add_new_element('zzsel1')).toBe(false);
			expect(requests.map((body) => body.data.changed_data)).toEqual([
				[{ action: 'add_new_element', id: null, value: 'zzsel1' }],
			]);
			expect(self.data.entries).toEqual([HELD]);
			expect(await self.add_new_element('zzsel1')).toBe(true);
		});

		test('N2b. the "+" is drawn at the level the server sent for the target, nowhere else', async () => {
			const { view_default_edit_select } = await import(
				join(CLIENT_ROOT, 'core', 'component_select', 'js', 'view_default_edit_select.js')
			);
			const drawn: string[] = [];
			const saved_fragment = globals.DocumentFragment;
			globals.DocumentFragment = class {
				appendChild() {}
			};
			ui_overrides.create_dom_element = (options: Any) => {
				drawn.push(options.class_name);
				return {
					addEventListener: () => {},
					appendChild: () => {},
					classList: fake_node().classList,
				};
			};
			const offers_new = async (permissions_new: number | undefined) => {
				drawn.length = 0;
				const self = await make_select();
				self.context = { target_sections: [{ tipo: 'zzsel1', label: 'x', permissions_new }] };
				self.show_interface = { button_add: true };
				self.data.entries = [];
				await view_default_edit_select.render(self, {});
				return drawn.includes('button add');
			};
			try {
				expect(await offers_new(2)).toBe(true);
				expect(await offers_new(1)).toBe(false);
				expect(await offers_new(undefined)).toBe(false);
			} finally {
				Reflect.deleteProperty(ui_overrides, 'create_dom_element');
				globals.DocumentFragment = saved_fragment;
			}
		});
	});

	// ─────────────────────────────────────────────────────────────────────────
	// J. COMPONENT_JSON READS THE VALUE, NOT ITS ENTRY
	// ─────────────────────────────────────────────────────────────────────────
	describe('J. component_json', () => {
		const JSON_JS = join(CLIENT_ROOT, 'core', 'component_json', 'js');
		const make_json = async (entries: unknown[]): Promise<Any> => {
			const { component_json } = await import(join(JSON_JS, 'component_json.js'));
			const self = make_instance({
				model: 'component_json',
				change_timers: {},
				held_changes: {},
				editors: [],
			});
			Object.setPrototypeOf(self, component_json.prototype);
			self.data.entries = structuredClone(entries);
			self.db_data.entries = structuredClone(entries);
			return self;
		};
		/** an editor in text mode showing `text` */
		const showing = (text: string) => ({ validate: () => undefined, get: () => ({ text }) });

		test('J1. Save on an untouched field sends nothing, whatever JSON it stores', async () => {
			for (const value of [{ a: 1 }, [1, 2], false, 0, '', null]) {
				const self = await make_json([{ id: 1, value }]);
				const text = value === null ? '' : JSON.stringify(value);
				expect(await self.save_sequence(showing(text))).toBe(false);
				expect(await self.set_value(value)).toBe(false);
			}
			const empty = await make_json([]);
			expect(await empty.save_sequence(showing(''))).toBe(false);
			expect(requests).toEqual([]);
		});

		test('J5. RDA-1125: JSON typed just before a guard asks is handed over first; one that stopped being valid is not', async () => {
			const { handle_json_change } = await import(join(JSON_JS, 'component_json.js'));
			const { check_unsaved_data } = await import(
				join(CLIENT_ROOT, 'core', 'component_common', 'js', 'component_common.js')
			);
			const self = await make_json([{ id: 1, value: { a: 1 } }]);
			const type = (text: string) =>
				self.hold_change(0, () => handle_json_change(self, { text }, 0), 60_000);
			instances.add_instance(self.id, self);
			try {
				type('{"a":2}');
				expect(await check_unsaved_data({ flush_only: true })).toBe(true);
				expect(requests.map((body) => body.data.changed_data.at(-1).value.value)).toEqual([
					{ a: 2 },
				]);
				type('{"a":3}');
				self.hold_change(0, null, 60_000);
				await self.commit_typing();
				expect(self.data.changed_data ?? []).toEqual([]);
			} finally {
				self.cancel_pending_changes();
				instances.delete_instance(self.id);
			}
		});

		test('J6. a key in the JSON editor is unsaved work at once, before its debounce and while the text does not parse', async () => {
			const { view_default_edit_json } = await import(join(JSON_JS, 'view_default_edit_json.js'));
			type Change = (now: Any, before: Any, status: Any) => void;
			let on_change: Change = () => {
				throw new Error('no editor was created');
			};
			// the library is served, not on disk (src/core/client_libs): a stand-in for its URL
			Bun.plugin({
				name: 'stand-in-json-editor',
				setup(build) {
					build.onResolve({ filter: /jsoneditor\/standalone\.js$/ }, () => ({
						path: 'jsoneditor',
						namespace: 'served-lib',
					}));
					build.onLoad({ filter: /^jsoneditor$/, namespace: 'served-lib' }, () => ({
						loader: 'object',
						exports: {
							createJSONEditor: ({ props }: Any) => {
								if (props.onChange) on_change = props.onChange;
								return { destroy() {}, validate: () => undefined };
							},
						},
					}));
				},
			});
			const replaced = {
				HTMLElement: class {},
				DocumentFragment: class {},
				IntersectionObserver: class {
					constructor(private seen: (entries: Any[], observer: Any) => void) {}
					observe() {
						this.seen([{ isIntersecting: true }], this);
					}
					disconnect() {}
				},
				requestAnimationFrame: (step: () => void) => setTimeout(step, 0),
				requestIdleCallback: () => 0,
				document: { createElement: () => ({}) },
			};
			const saved_globals = Object.fromEntries(
				Object.keys(replaced).map((name) => [name, globals[name]]),
			);
			Object.assign(globals, replaced);
			let content: Any;
			ui_overrides.create_dom_element = () => {
				content = Object.assign(new replaced.HTMLElement(), {
					...fake_node(),
					dataset: {},
					isConnected: true,
					style: {},
					addEventListener: () => {},
				});
				return content;
			};
			const self = await make_json([{ id: 1, value: { a: 1 } }]);
			self.show_interface = {};
			const type = (text: string, contentErrors?: unknown) =>
				on_change({ text }, {}, { contentErrors });
			const unsaved = () => globals.unsaved_data;
			try {
				await view_default_edit_json.render(self, { render_level: 'content' });
				for (let turn = 0; turn < 50 && !content.dataset.editor_loaded; turn++) await tick();
				expect(content.dataset.editor_loaded, JSON.stringify(errors)).toBe('true');
				expect(unsaved()).toBe(false);
				type('{"a":2}');
				expect(unsaved()).toBe(true);
				expect(self.data.changed_data).toEqual([]);
				await self.commit_typing();
				expect(self.data.changed_data.at(-1).value).toEqual({ id: 1, value: { a: 2 } });
				// typed back to what is stored: nothing left to lose
				type('{"a":1}');
				await self.commit_typing();
				expect(unsaved()).toBe(false);
				// a half-typed value lives only in the editor: unsaved, and never handed over
				type('{"a":', { parseError: 'x' });
				expect(unsaved()).toBe(true);
				await self.commit_typing();
				expect(self.data.changed_data).toEqual([]);
				expect(unsaved()).toBe(true);
				// RDF-8: an earlier valid edit that is saved does not take the mark of the text
				// still in the editor, whoever saves it
				const settle = () => cc.component_common.prototype.settle.call(self);
				const settle_during_save = async () => {
					self.save();
					expect(await settle()).toBe(false);
				};
				for (const save of [() => self.save(), settle, settle_during_save]) {
					type('{"a":3}');
					await self.commit_typing();
					type('{"a":3', { parseError: 'x' });
					requests = [];
					await save();
					expect(requests.length).toBe(1);
					expect(unsaved()).toBe(true);
					type('{"a":1}');
					await self.commit_typing();
					await self.save();
					expect(unsaved()).toBe(false);
				}
				type('{"a":', { parseError: 'x' });
				// Save refuses it, and it stays unsaved work
				expect(await self.save_sequence({ validate: () => ({ parseError: 'x' }) })).toBe(false);
				type('{"a":2}');
				await self.commit_typing();
				type('{"a":2', { parseError: 'x' });
				await self.save();
				expect(unsaved()).toBe(true);
				// a refresh keeps the instance and drops the editor, its text and its mark …
				Reflect.deleteProperty(self, 'destroy'); // the component's own, not make_instance's
				await self.destroy(false, true, false);
				expect(unsaved()).toBe(false);
				// … but not the mark of an edit that is still to be sent
				await self.set_value({ a: 4 });
				expect(unsaved()).toBe(true);
				await self.destroy(false, true, false);
				expect(unsaved()).toBe(true);
				// … which the build drops: the editor drawn then shows the stored value
				self.data.changed_data = [];
				await view_default_edit_json.render(self, { render_level: 'content' });
				expect(unsaved()).toBe(false);
				expect(self.node.classList.contains('modified')).toBe(false);
				for (let turn = 0; turn < 50 && !content.dataset.editor_loaded; turn++) await tick();
				// an emptied editor is a parse error that means "no value"
				type(' ', { parseError: 'x' });
				await self.commit_typing();
				expect(self.data.changed_data.at(-1).value).toEqual({ id: 1, value: null });
			} finally {
				self.cancel_pending_changes();
				Reflect.deleteProperty(ui_overrides, 'create_dom_element');
				Object.assign(globals, saved_globals);
			}
		});

		test('J2. an edit is sent; typed back, its waiting edit goes too; a refused one is sent again', async () => {
			const self = await make_json([{ id: 1, value: false }]);
			await self.set_value(true);
			expect(await self.save_sequence(showing('false'))).toBe(false);
			expect(self.data.changed_data).toEqual([]);
			responders = [() => failure('client.aborted')];
			await self.save_sequence(showing('0'));
			await self.save_sequence(showing('0'));
			expect(requests.map((body) => body.data.changed_data.at(-1))).toEqual(
				Array(2).fill({ action: 'update', id: 1, key: 0, value: { id: 1, value: 0 } }),
			);
			expect(self.data.changed_data ?? []).toEqual([]);
		});

		test('J3. the read-only view and the download show the bare value; false is not an empty field', async () => {
			const { view_default_edit_json } = await import(join(JSON_JS, 'view_default_edit_json.js'));
			const texts: string[] = [];
			const clicks: Record<string, (e: unknown) => void> = {};
			const saved_globals = {
				DocumentFragment: globals.DocumentFragment,
				document: globals.document,
			};
			const real_url = URL.createObjectURL;
			const files: Blob[] = [];
			globals.DocumentFragment = class {};
			globals.document = {
				createElement: () => ({ setAttribute() {}, click() {}, remove() {} }),
				body: { appendChild() {} },
			};
			URL.createObjectURL = (file: Blob) => {
				files.push(file);
				return 'blob:zz';
			};
			ui_overrides.create_dom_element = (options: Any) => {
				if (options.class_name === 'value') texts.push(options.text_content);
				return {
					addEventListener: (_type: string, handler: (e: unknown) => void) => {
						clicks[options.class_name] = handler;
					},
					appendChild: () => {},
				};
			};
			try {
				for (const value of [false, { a: 1 }]) {
					const self = await make_json([{ id: 1, value }]);
					self.show_interface = {};
					self.permissions = 1;
					await view_default_edit_json.render(self, { render_level: 'content' });
					expect(JSON.parse(String(texts.pop()))).toEqual(value);
					Object.defineProperty(self, 'permissions', {
						// the content is drawn read-only, the buttons as an editor's
						get: () => (texts.length > 0 ? 2 : 1),
					});
					await view_default_edit_json.render(self, {});
					clicks['button download']?.({ stopPropagation() {} });
					expect(JSON.parse(String(await files.pop()?.text()))).toEqual(value);
					texts.length = 0;
				}
			} finally {
				Reflect.deleteProperty(ui_overrides, 'create_dom_element');
				Object.assign(globals, saved_globals);
				URL.createObjectURL = real_url;
			}
		});

		test('J4. the sample asks first when the editor shows something, and is loaded as JSON', async () => {
			const { load_sample_data } = await import(join(JSON_JS, 'view_default_edit_json.js'));
			const saved_confirm = globals.confirm;
			let asked = 0;
			globals.confirm = () => {
				asked += 1;
				return false;
			};
			const loaded: unknown[] = [];
			const editor = (content: unknown) => ({
				get: () => content,
				set: (sample: unknown) => loaded.push(sample),
			});
			try {
				expect(load_sample_data(editor({ text: ' ' }), [1])).toBe(true);
				expect(loaded).toEqual([{ json: [1] }]);
				expect(asked).toBe(0);
				for (const content of [{ text: '{"half' }, { json: false }]) {
					expect(load_sample_data(editor(content), [1])).toBe(false);
				}
				expect(asked).toBe(2);
				expect(loaded.length).toBe(1);
				expect(load_sample_data(undefined, [1])).toBe(false);
			} finally {
				globals.confirm = saved_confirm;
			}
		});
	});

	// ─────────────────────────────────────────────────────────────────────────
	// V. THE MARKS OF A TEXT
	// ─────────────────────────────────────────────────────────────────────────
	describe('V. text marks', () => {
		const TEXT_JS = join(CLIENT_ROOT, 'core', 'component_text_area', 'js');
		const actions = (): Promise<Any> => import(join(TEXT_JS, 'tag_actions.js'));
		const mark = (tag_type: string, section_id: string | number, tag_id = '7') => ({
			section_tipo: 'zzmark1',
			section_id,
			tag_id,
			tag_type,
		});

		/** the portal that stores the locators, recording what it is asked */
		const make_store = (entries: Any[], answer: Any = true) => {
			const asked: Any[] = [];
			return {
				asked,
				tipo: 'zzmark2',
				section_tipo: 'test2',
				section_id: '1',
				data: { entries },
				datum: { data: [] },
				unlink_record: async (locators: Any) => {
					asked.push(['unlink', locators]);
					return answer;
				},
				link_records: async (added: Any, options: Any) => {
					asked.push(['link', added, options]);
					return answer === true
						? { linked: added, refused: [] }
						: { linked: [], refused: [{ reason: answer }] };
				},
			};
		};

		test('V1. RDA-1174: the draw dialog replaces the concept of the mark, and its Delete unlinks all of them', async () => {
			const { render_draw } = await import(join(TEXT_JS, 'render_draw.js'));
			const A = { id: 1, ...mark('draw', '1') };
			const B = { id: 2, ...mark('draw', '2') };
			const other = { id: 3, ...mark('draw', '1', '8') };
			const picked = { section_tipo: 'zzmark1', section_id: '3' };
			/** the dialog open on mark 7 with `entries` shown by its picker; what its two buttons ask */
			const press = async (button: 'success apply check' | 'danger remove', entries: Any[]) => {
				const store = make_store([A, B, other]);
				const nodes: Any[] = [];
				const picker: Any = {
					permissions: 2,
					show_interface: {},
					data: { entries },
					build: async () => true,
					render: async () => ({}),
					change_value: async () => ({ ok: true }),
					refresh: async () => true,
				};
				const picker_options = {
					model: 'component_portal',
					tipo: 'zzmark3',
					section_tipo: 'zzmark4',
					section_id: 1,
					mode: 'edit',
					lang: 'lg-nolan',
				};
				const picker_key = instances.key_instances_builder({
					...picker_options,
					is_temporal: true,
				});
				const store_options = { ...picker_options, tipo: 'zzmark2', section_tipo: 'test2' };
				const store_key = instances.key_instances_builder({ ...store_options, section_id: '1' });
				instances.add_instance(picker_key, picker);
				instances.add_instance(store_key, Object.assign(store, { mode: 'edit', lang: 'lg-nolan' }));
				const saved_globals = { ...(globals.page_globals as Any) };
				globals.page_globals = { ...saved_globals, dedalo_data_nolan: 'lg-nolan' };
				const saved_confirm = globals.confirm;
				globals.confirm = () => true;
				const saved_fragment = globals.DocumentFragment;
				globals.DocumentFragment = class {
					appendChild() {}
				};
				ui_overrides.create_dom_element = (options: Any) => {
					const node: Any = {
						...options,
						appendChild: () => {},
						setAttribute: () => {},
						hasAttribute: () => true,
						getAttribute: () => null,
						classList: fake_node().classList,
						addEventListener: (type: string, handler: (e: unknown) => unknown) => {
							if (type === 'click') node.press = handler;
						},
					};
					nodes.push(node);
					return node;
				};
				try {
					await render_draw({
						self: {
							properties: { tags_draw: { tipo: 'zzmark2' } },
							node: {},
							section_tipo: 'test2',
							section_id: '1',
							context: {
								features: {
									references_section_tipo: 'zzmark4',
									references_component_tipo: 'zzmark3',
									references_component_model: 'component_portal',
								},
							},
						},
						text_editor: {},
						i: 0,
						tag: { tag_id: '7', label: '7:1', state: 'n', layers: [] },
					});
					await nodes
						.find((node) => node.class_name === button)
						?.press({
							stopPropagation() {},
							preventDefault() {},
						});
				} finally {
					Reflect.deleteProperty(ui_overrides, 'create_dom_element');
					globals.page_globals = saved_globals;
					globals.confirm = saved_confirm;
					globals.DocumentFragment = saved_fragment;
					instances.delete_instance(picker_key);
					instances.delete_instance(store_key);
				}
				return store.asked;
			};
			expect(await press('success apply check', [picked])).toEqual([
				['link', [mark('draw', '3')], { replace_entries: [A, B] }],
			]);
			expect(await press('danger remove', [picked])).toEqual([['unlink', [A, B]]]);
		});

		test('V2. a locator the mark has already: only the others go; a refusal is not a success', async () => {
			const { set_tag_locator } = await actions();
			const A = mark('draw', '1');
			const B = mark('draw', '2');
			const set = async (previous: Any[], next: Any, answer: Any = true) => {
				const store = make_store([], answer);
				return [await set_tag_locator(store, previous, next), store.asked.map(([verb]) => verb)];
			};
			expect(await set([A], mark('draw', 1))).toEqual([true, []]);
			expect(await set([A, B], mark('draw', 1))).toEqual([true, ['unlink']]);
			expect(await set([A, B], mark('draw', 1), false)).toEqual([false, ['unlink']]);
			expect(await set([A], B, 'duplicate')).toEqual([true, ['link']]);
			expect(await set([A], B, 'data_limit')).toEqual([false, ['link']]);
		});

		test('V3. RDA-1128: a note the server did not delete keeps its mark in the text', async () => {
			const { delete_note } = await actions();
			for (const deleted of [true, false]) {
				const asked: Any[] = [];
				const outcome = await delete_note({
					note_section: {
						section_tipo: 'zzmark1',
						section_id: '4',
						delete_section: async ({ sqo, delete_mode }: Any) => {
							asked.push([delete_mode, sqo.filter_by_locators]);
							return deleted;
						},
					},
					text_editor: {
						delete_tag: async (tag: Any) => asked.push(['mark', tag.tag_id]),
						set_dirty: () => asked.push(['dirty']),
					},
					view_tag: { tag_id: '9', type: 'note' },
				});
				expect(outcome).toBe(deleted);
				expect(asked).toEqual([
					['delete_record', [{ section_tipo: 'zzmark1', section_id: '4' }]],
					...(deleted ? [['mark', '9'], ['dirty']] : []),
				]);
			}
		});

		test('V4. RDA-1127: the language mark holds its language, and an older one without it is still named', async () => {
			const { build_lang_tag, lang_of_tag } = await actions();
			const { component_text_area } = await import(join(TEXT_JS, 'component_text_area.js'));
			const langs = [
				{ value: 'lg-eng', label: 'English' },
				{ value: 'lg-spa', label: 'Castellano' },
			];
			const self = Object.assign(Object.create(component_text_area.prototype), {
				get_last_tag_id: () => 2,
			});
			const tag = build_lang_tag(self, {}, langs[1]);
			expect([tag.type, tag.tag_id, tag.label, tag.data]).toEqual([
				'lang',
				'3',
				'spa',
				"['lg-spa']",
			]);
			expect(lang_of_tag(tag, langs)).toBe('Castellano');
			for (const data of ['', null, 'null'])
				expect(lang_of_tag({ ...tag, data }, langs)).toBe('Castellano');
			expect(lang_of_tag({ label: 'fra', data: "['lg-fra']" }, langs)).toBe('lg-fra');
		});
	});

	// ─────────────────────────────────────────────────────────────────────────
	// Y. THE ACTIVITY TRAY
	// ─────────────────────────────────────────────────────────────────────────
	describe('Y. activity tray', () => {
		/**
		 * The real tray on a real follower: `answer` is what get_activity states (null = the
		 * read fails), `streams` the open streams of the followed jobs, `pass(n)` n seconds.
		 */
		const with_tray = async (body: (tray: Any) => Promise<void>) => {
			const { render_job_tray } = await import(
				join(CLIENT_ROOT, 'core', 'page', 'js', 'job_tray.js')
			);
			const timers: { fn: () => void; every: number }[] = [];
			const later: (() => void)[] = [];
			const saved_globals = {
				page_globals: globals.page_globals,
				document: globals.document,
				setInterval: globals.setInterval,
				setTimeout: globals.setTimeout,
			};
			const transport = data_manager as Any;
			const real_stream = transport.request_stream;
			const real_tray_request = data_manager.request;
			const shown = new Map<string, Any>();
			ui_overrides.create_dom_element = (options: Any) => {
				const node: Any = {
					...options,
					classList: Object.assign(fake_node().classList, { toggle() {} }),
					style: {},
					setAttribute() {},
					remove: () => {
						for (const [label, row] of shown) if (row.node === node) shown.delete(label);
					},
					querySelector: () => ({}),
					addEventListener: (_type: string, handler: () => void) => {
						node.press = handler;
					},
				};
				if (options.class_name === 'job_tray_label') {
					// the row is found by the text of its label
					Object.defineProperty(node, 'textContent', {
						set: (label: string) => shown.set(label, { node: options.parent }),
					});
				}
				if (options.class_name === 'job_tray_action') options.parent.action = node;
				return node;
			};
			const tray: Any = {
				answer: [],
				streams: [],
				shown: () =>
					[...shown].map(([label, { node }]) => [
						label,
						['running', 'done', 'error', 'interrupted', 'cancelled'].find((status) =>
							node.classList.contains(`state_${status}`),
						),
					]),
				press: (label: string) => shown.get(label)?.node.action.press(),
				control: (label: string) => shown.get(label)?.node.action,
				pass: async (seconds: number) => {
					for (let n = 0; n < seconds; n++) {
						for (const timer of timers) timer.fn();
						await flush();
					}
				},
				fade: () => {
					for (const fn of later.splice(0)) fn();
				},
				reads: 0,
			};
			const real_timeout = globals.setTimeout as typeof setTimeout;
			const flush = () => new Promise((done) => real_timeout(done, 0));
			globals.page_globals = { is_logged: true, user_id: 1, stream_readers: [] };
			globals.document = {
				getElementById: () => ({ appendChild() {} }),
				body: { appendChild() {} },
			};
			globals.setInterval = (fn: () => void, every: number) => timers.push({ fn, every });
			// the 8 s fade is run by hand; every other timer is the transport's own
			globals.setTimeout = (fn: () => void, ms: number) =>
				ms === 8000 ? later.push(fn) : real_timeout(fn, ms);
			data_manager.request = async () => {
				tray.reads += 1;
				return tray.answer === null
					? failure('client.offline')
					: { ok: true, data: true, jobs: structuredClone(tray.answer) };
			};
			transport.request_stream = async () =>
				new ReadableStream({
					start: (controller) => {
						tray.streams.push(controller);
					},
				});
			try {
				tray.controller = render_job_tray();
				await flush();
				tray.flush = flush;
				await body(tray);
			} finally {
				for (const stream of tray.streams) {
					try {
						stream.close();
					} catch {
						// swallow:cleanup the body closed this stream itself
					}
				}
				data_manager.request = real_tray_request;
				transport.request_stream = real_stream;
				Reflect.deleteProperty(ui_overrides, 'create_dom_element');
				Object.assign(globals, saved_globals);
			}
		};
		const job = (label: string, status: string, source = 'media') => ({
			job_id: `zz_${label}`,
			label,
			status,
			source,
			stream: source === 'media' ? 'job_events' : 'diffusion',
			progress: null,
			errors: [],
		});

		test('Y1. RDA-1216: a dismissed failure and a faded success stay out while the server still states them', async () => {
			await with_tray(async (tray) => {
				tray.answer = [
					job('failed', 'error'),
					job('finished', 'done'),
					job('publication', 'running', 'diffusion'),
				];
				await tray.controller.refresh();
				expect(tray.shown().length).toBe(3);
				tray.press('failed');
				tray.fade();
				await tray.pass(20);
				expect(tray.shown()).toEqual([['publication', 'running']]);
				// a job of that name that runs again is new work
				tray.answer = [job('failed', 'running')];
				await tray.controller.refresh();
				expect(tray.shown()).toContainEqual(['failed', 'running']);
			});
		});

		test('Y2. RDA-1217: a dropped stream paints no outcome; the server says it, and a running job is followed again', async () => {
			await with_tray(async (tray) => {
				tray.answer = [job('video', 'running')];
				await tray.controller.refresh();
				await tray.flush();
				expect(tray.streams.length).toBe(1);
				tray.streams[0].close();
				await tray.flush();
				expect(tray.shown()).toEqual([['video', 'running']]);
				await tray.pass(10);
				expect(tray.shown()).toEqual([['video', 'running']]);
				expect(tray.streams.length).toBe(2);
				// a server that does not answer is asked again, less and less often
				tray.streams[1].close();
				await tray.flush();
				tray.answer = null;
				tray.reads = 0;
				await tray.pass(160);
				expect(tray.shown()).toEqual([['video', 'running']]);
				expect(tray.reads).toBeLessThan(7);
				expect(tray.reads).toBeGreaterThan(2);
				// it is back, and states the end of the job
				tray.answer = [job('video', 'done')];
				await tray.pass(160);
				expect(tray.shown()).toEqual([['video', 'done']]);
				expect(tray.streams.length).toBe(2);
			});
		});

		test('Y4. RDA-947: a job that ended without an error frame shows the outcome the server states', async () => {
			for (const [status, errors, stays] of [
				['cancelled', [], false],
				['cancelled', ['deadline: exceeded 5 ms'], true],
				['interrupted', ['interrupted: shutdown'], true],
				['done', [], false],
			] as const) {
				await with_tray(async (tray) => {
					tray.answer = [job('import', 'running')];
					await tray.controller.refresh();
					await tray.flush();
					// the Stop was accepted: the control stays off until the job ends
					tray.press('import');
					tray.answer = [{ ...job('import', status), errors }];
					const frame = { is_running: false, data: null, errors };
					tray.streams[0].enqueue(new TextEncoder().encode(`data:\n${JSON.stringify(frame)}\n\n`));
					for (let n = 0; n < 5; n++) await tray.flush();
					expect(tray.shown()).toEqual([['import', status]]);
					expect(tray.control('import').disabled).toBe(false);
					tray.fade();
					expect(tray.shown().length).toBe(stays ? 1 : 0);
				});
			}
		});

		test('Y5. a last frame that states the outcome is shown as it is, and get_activity is not asked', async () => {
			for (const [status, errors, stays] of [
				['cancelled', [], false],
				['cancelled', ['deadline: exceeded 5 ms'], true],
				['interrupted', ['interrupted: shutdown'], true],
				['done', [], false],
			] as const) {
				await with_tray(async (tray) => {
					tray.answer = [job('import', 'running')];
					await tray.controller.refresh();
					await tray.flush();
					tray.reads = 0;
					const frame = { is_running: false, data: null, errors, status };
					tray.streams[0].enqueue(new TextEncoder().encode(`data:\n${JSON.stringify(frame)}\n\n`));
					for (let n = 0; n < 5; n++) await tray.flush();
					expect(tray.shown()).toEqual([['import', status]]);
					expect(tray.reads).toBe(0);
					tray.fade();
					expect(tray.shown().length).toBe(stays ? 1 : 0);
				});
			}
		});

		test('Y6. RDF-7: a stream refused for the session paints no failure, and the job is followed again', async () => {
			for (const code of ['auth.maintenance', 'auth.not_logged']) {
				const put_back = dispatch.set_relogin_renderer_for_test(async () => {});
				try {
					await with_tray(async (tray) => {
						tray.answer = [job('video', 'running')];
						await tray.controller.refresh();
						await tray.flush();
						const refusal = {
							is_running: false,
							data: null,
							errors: ['refused'],
							error: { code, message: 'refused' },
						};
						tray.streams[0].enqueue(
							new TextEncoder().encode(`data:\n${JSON.stringify(refusal)}\n\n`),
						);
						for (let n = 0; n < 5; n++) await tray.flush();
						expect(tray.shown()).toEqual([['video', 'running']]);
						await tray.pass(10);
						expect(tray.streams.length).toBe(2);
						expect(tray.shown()).toEqual([['video', 'running']]);
					});
				} finally {
					put_back();
					dispatch.reset_error_dispatch_state();
				}
			}
		});

		test('Y3. a lost job the server does not know any more was interrupted', async () => {
			await with_tray(async (tray) => {
				tray.answer = [job('video', 'running')];
				await tray.controller.refresh();
				await tray.flush();
				tray.streams[0].close();
				await tray.flush();
				tray.answer = [];
				await tray.pass(10);
				expect(tray.shown()).toEqual([['video', 'interrupted']]);
			});
		});
	});

	// ─────────────────────────────────────────────────────────────────────────
	// X. THE SECTIONS FILTER OF THE INDEXATION PANEL
	// ─────────────────────────────────────────────────────────────────────────
	test('X1. RDA-1265: a panel opened again shows unticked the section its query leaves out', async () => {
		const { view_indexation_dd_grid } = await import(
			join(CLIENT_ROOT, 'core', 'dd_grid', 'js', 'view_indexation_dd_grid.js')
		);
		const saved_globals = {
			DocumentFragment: globals.DocumentFragment,
			ResizeObserver: globals.ResizeObserver,
			MutationObserver: globals.MutationObserver,
		};
		const observer = class {
			observe() {}
			disconnect() {}
		};
		Object.assign(globals, {
			DocumentFragment: class {
				appendChild() {}
			},
			ResizeObserver: observer,
			MutationObserver: observer,
		});
		let boxes: Any[] = [];
		ui_overrides.create_dom_element = (options: Any) => {
			const classes = new Set<string>();
			const node: Any = {
				...options,
				classes,
				classList: {
					add: (name: string) => classes.add(name),
					remove: (name: string) => classes.delete(name),
					toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
				},
				appendChild: () => {},
				prepend: (box: Any) => boxes.push([box, node]),
				addEventListener: (_type: string, handler: () => void) => {
					node.change = handler;
				},
			};
			return node;
		};
		const self: Any = {
			tipo: 'zzgrid1',
			data: [],
			rqo: { sqo: { section_tipo: ['zzgrid2', 'zzgrid3'] } },
			totals_group: [
				{ key: 'zzgrid2', label: 'A', value: 3 },
				{ key: 'zzgrid3', label: 'B', value: 5 },
			],
			events_tokens: [],
			paginator: { id: 'zz_paginator', render: async () => ({}), invalidate_total() {} },
			refresh: async () => true,
		};
		const open = async () => {
			boxes = [];
			self.node = await view_indexation_dd_grid.render(self, { render_level: 'full' });
			await tick();
			return boxes.map(([box, label]) => [box.key, box.checked, label.classes.has('unchecked')]);
		};
		try {
			expect(await open()).toEqual([
				['zzgrid2', true, false],
				['zzgrid3', true, false],
			]);
			const box = boxes[1][0];
			box.checked = false;
			box.change();
			expect(await open()).toEqual([
				['zzgrid2', true, false],
				['zzgrid3', false, true],
			]);
		} finally {
			for (const token of self.events_tokens) event_manager.unsubscribe(token);
			Reflect.deleteProperty(ui_overrides, 'create_dom_element');
			Object.assign(globals, saved_globals);
		}
	});

	// ─────────────────────────────────────────────────────────────────────────
	// P. THE PAGE MARKS OF A PDF
	// ─────────────────────────────────────────────────────────────────────────
	test('P1. RDA-1173: with no saved offset page 5 is page 5, the last page is accepted, and no text is a page', async () => {
		const { component_pdf } = await import(
			join(CLIENT_ROOT, 'core', 'component_pdf', 'js', 'component_pdf.js')
		);
		const { render_page_selector } = await import(
			join(CLIENT_ROOT, 'core/component_text_area/js/render_edit_component_text_area.js')
		);
		/** what typing `text` in the dialog of a ten-page PDF puts in the text */
		const mark = (lib_data: unknown, text: string): Any => {
			const data_tag = component_pdf.prototype.get_data_tag.call({
				data: { entries: lib_data === null ? [] : [{ id: 1, lib_data }] },
				pdf_viewer: { pagesCount: 10 },
			});
			const nodes: Any[] = [];
			ui_overrides.create_dom_element = (options: Any) => {
				const node: Any = {
					...options,
					addEventListener: (_type: string, handler: (e: unknown) => void) => {
						node.click = () => handler({ preventDefault() {}, stopPropagation() {} });
					},
				};
				nodes.push(node);
				return node;
			};
			let inserted: Any = null;
			try {
				render_page_selector({ build_view_tag_obj: (tag: Any) => ({ ...tag }) }, data_tag, '1', {
					save() {},
					set_content: (tag: Any) => {
						inserted = tag;
					},
				});
			} finally {
				Reflect.deleteProperty(ui_overrides, 'create_dom_element');
			}
			nodes.find((node) => node.element_type === 'input').value = text;
			nodes
				.filter((node) => node.element_type === 'button')
				.at(-1)
				.click();
			return inserted && { label: inserted.label, data: inserted.data };
		};
		for (const unset of [undefined, null, {}, { offset: null }, { offset: 'x' }]) {
			expect(mark(unset, '5')).toEqual({ label: '5', data: [5] });
			expect(mark(unset, '10')).toEqual({ label: '10', data: [10] });
			for (const refused of ['0', '11', 'abc', '', '2.5']) expect(mark(unset, refused)).toBe(null);
		}
		expect(mark({ offset: 101 }, '105')).toEqual({ label: '105', data: [5] });
		expect(mark({ offset: '101' }, '110')).toEqual({ label: '110', data: [10] });
	});

	// ─────────────────────────────────────────────────────────────────────────
	// Q. THE SEARCH BOXES SEND WHAT WAS TYPED OR PASTED
	// ─────────────────────────────────────────────────────────────────────────
	describe('Q. search boxes', () => {
		/** the box of `model` in the search panel, `put(text)` typing or pasting in it */
		const make_box = async (model: string) => {
			const module = (await import(
				join(CLIENT_ROOT, 'core', model, 'js', `render_search_${model}.js`)
			)) as Any;
			const handlers: Record<string, (e: unknown) => void> = {};
			const input: Any = {
				value: '',
				selectionStart: 0,
				selectionEnd: 0,
				addEventListener: (type: string, handler: (e: unknown) => void) => {
					handlers[type] = handler;
				},
				removeEventListener: () => {},
				setRangeText: (text: string, start: number, end: number) => {
					input.value = input.value.slice(0, start) + text + input.value.slice(end);
				},
			};
			const self = make_instance({ model, mode: 'search' });
			self.data.entries = [];
			ui_overrides.create_dom_element = (options: Any) =>
				options.element_type === 'input' ? input : { appendChild: () => {} };
			try {
				await module[`render_search_${model}`].prototype.search.call(self, {
					render_level: 'content',
				});
			} finally {
				Reflect.deleteProperty(ui_overrides, 'create_dom_element');
			}
			const sent = () => self.data.entries[0]?.value ?? null;
			return {
				type: (text: string) => {
					input.value = text;
					handlers.input?.({ target: input });
					handlers.change?.({ target: input });
					return sent();
				},
				paste: (text: string, over = '') => {
					self.data.entries = [];
					input.value = over;
					input.selectionStart = input.selectionEnd = over.length;
					handlers.paste?.({ preventDefault() {}, clipboardData: { getData: () => text } });
					return sent();
				},
			};
		};

		test('Q1. RDA-1709: a number condition keeps its signs; what asks nothing is not sent', async () => {
			const box = await make_box('component_number');
			for (const text of ['-10...-5', '...-5', '-1.5...', '!=5', '>=-5', '*', '!*', '5-3']) {
				expect(await box.type(text)).toBe(text);
			}
			expect(await box.type('m 12,5')).toBe('12.5');
			for (const text of ['...', '-', '>=', 'roma']) expect(await box.type(text)).toBe(null);
		});

		test('Q2. RDA-1313: a pasted cell or column keeps its lists, ranges and comparisons', async () => {
			const box = await make_box('component_section_id');
			for (const text of ['1,5,8', '100...200', '>=50', '!=7']) {
				for (const end of ['', '\n', '\r\n', '\n\n']) expect(box.paste(text + end)).toBe(text);
			}
			expect(box.paste('1,5\r\n8,9\r\n')).toBe('1,5,8,9');
			expect(box.paste('1\n\nx\n-3\n4,\n')).toBe('1,4');
			expect(box.paste('1\t2 \n')).toBe('1,2');
			expect(box.paste('5\n6', '4')).toBe('4,5,6');
			// a spreadsheet cell is a whole id, never the end of the one before it (RDF-24)
			expect(box.paste('5\n', '1,2')).toBe('1,2,5');
			expect(box.paste('5\r\n', '4')).toBe('4,5');
			expect(box.paste('5', '4')).toBe('45');
			// after an operator or a range the id is its limit, not one more id
			expect(box.paste('5\n', '>=')).toBe('>=5');
			expect(box.paste('5\n', '1...')).toBe('1...5');
			expect(box.paste('x\n', '4')).toBe(null);
		});
	});
}

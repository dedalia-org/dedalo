// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals */
/*eslint no-undef: "error"*/

/**
 * TEST_LIFECYCLE_SCOPE
 * The lifecycle primitive (core/common/js/lifecycle.js), driven for real in the
 * browser: real listeners on document/window, real timers, a real Worker, real
 * observers, the real event_manager. Every leg observes the OUTCOME (a handler
 * that does or does not run, a worker that does or does not answer), never the
 * scope's own bookkeeping alone.
 *
 * Plus the two lifetimes common.js wires (Q7.1): init creates self.scope; a full
 * render and a refresh renew self.render_scope; destroy disposes both FIRST.
 */

import { data_manager } from '../../../core/common/js/data_manager.js';
import { event_manager } from '../../../core/common/js/event_manager.js';
import { get_all_instances, get_instance } from '../../../core/common/js/instances.js';
import {
	create_scope,
	create_shared_resource,
	dispose_instance_scopes,
	instance_scope,
	render_scope_of,
	renew_render_scope,
} from '../../../core/common/js/lifecycle.js';
import { get_dataframe } from '../../../core/component_common/js/dataframe.js';
import { lifecycle_probe } from './lifecycle_probe.js';

/** Wait n ms (real timers). */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Dispatch a fresh event of `type` on `target`. */
const fire = (target, type) => target.dispatchEvent(new Event(type));

/** A Worker that answers every message with 'pong' (blob URL: no server file). */
const make_echo_worker = () => {
	const source = 'self.onmessage = () => self.postMessage("pong")';
	const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
	const worker = new Worker(url);
	URL.revokeObjectURL(url);
	return worker;
};

/** true when the worker answers within ms, false when it stays silent. */
const worker_answers = (worker, ms = 400) =>
	new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		worker.onmessage = () => {
			clearTimeout(timer);
			resolve(true);
		};
		worker.postMessage('ping');
	});

describe('LIFECYCLE SCOPE (lifecycle.js)', function () {
	this.timeout(10000);

	describe('listen', () => {
		it('a global listener runs until dispose, then never again', () => {
			const scope = create_scope();
			let calls = 0;
			scope.listen(document, 'dd_lifecycle_test', () => {
				calls++;
			});
			fire(document, 'dd_lifecycle_test');
			assert.equal(calls, 1, 'the listener must run while the scope lives');
			scope.dispose();
			fire(document, 'dd_lifecycle_test');
			assert.equal(calls, 1, 'the listener must be gone after dispose');
		});

		it('the release removes one listener now and leaves the rest', () => {
			const scope = create_scope();
			let a = 0,
				b = 0;
			const release_a = scope.listen(window, 'dd_lifecycle_test', () => {
				a++;
			});
			scope.listen(window, 'dd_lifecycle_test', () => {
				b++;
			});
			release_a();
			release_a(); // idempotent
			fire(window, 'dd_lifecycle_test');
			assert.deepEqual([a, b], [0, 1]);
			assert.equal(scope.size, 1, 'the released entry leaves the scope');
			scope.dispose();
		});

		it('a capture listener given as boolean is removed with its capture flag', () => {
			const scope = create_scope();
			let calls = 0;
			scope.listen(
				document.body,
				'dd_lifecycle_test',
				() => {
					calls++;
				},
				true,
			);
			scope.dispose();
			fire(document.body, 'dd_lifecycle_test');
			assert.equal(calls, 0);
		});

		it('a caller signal is kept: aborting it removes the listener too', () => {
			const scope = create_scope();
			const caller = new AbortController();
			let calls = 0;
			scope.listen(
				document,
				'dd_lifecycle_test',
				() => {
					calls++;
				},
				{ signal: caller.signal },
			);
			caller.abort();
			fire(document, 'dd_lifecycle_test');
			assert.equal(calls, 0, 'the caller signal must still end the listener');
			scope.dispose();
		});

		it('the signal aborts on dispose (fetch / listeners bound only to it end)', () => {
			const scope = create_scope();
			let calls = 0;
			document.addEventListener(
				'dd_lifecycle_test',
				() => {
					calls++;
				},
				{ signal: scope.signal },
			);
			assert.equal(scope.signal.aborted, false);
			scope.dispose();
			assert.equal(scope.signal.aborted, true);
			fire(document, 'dd_lifecycle_test');
			assert.equal(calls, 0);
		});
	});

	describe('timers', () => {
		it('an interval stops on dispose', async () => {
			const scope = create_scope();
			let ticks = 0;
			scope.interval(() => {
				ticks++;
			}, 10);
			await sleep(60);
			assert.isAbove(ticks, 0, 'the interval must tick while the scope lives');
			scope.dispose();
			const at_dispose = ticks;
			await sleep(60);
			assert.equal(ticks, at_dispose, 'no tick after dispose');
		});

		it('a timeout cleared by dispose never fires', async () => {
			const scope = create_scope();
			let fired = false;
			scope.timeout(() => {
				fired = true;
			}, 20);
			scope.dispose();
			await sleep(60);
			assert.equal(fired, false);
		});

		it('a timeout that fired leaves the scope (a long-lived scope does not grow)', async () => {
			const scope = create_scope();
			let fired = false;
			scope.timeout(() => {
				fired = true;
			}, 5);
			assert.equal(scope.size, 1);
			await sleep(40);
			assert.equal(fired, true);
			assert.equal(scope.size, 0, 'the fired timeout must have left the scope');
			scope.dispose();
		});
	});

	describe('worker and observers', () => {
		it('a worker is terminated on dispose: it stops answering', async () => {
			const scope = create_scope();
			const worker = scope.worker(make_echo_worker());
			// the positive leg waits as long as the suite allows: a slow host must not turn it red
			assert.equal(await worker_answers(worker, 8000), true, 'a live worker answers');
			scope.dispose();
			assert.equal(await worker_answers(worker), false, 'a terminated worker is silent');
		});

		it('a MutationObserver is disconnected on dispose: no record after it', async () => {
			const scope = create_scope();
			const target = document.createElement('div');
			document.body.appendChild(target);
			let records = 0;
			const observer = scope.observer(
				new MutationObserver(() => {
					records++;
				}),
			);
			observer.observe(target, { childList: true });
			target.appendChild(document.createElement('span'));
			await sleep(0);
			assert.equal(records, 1, 'a connected observer reports');
			scope.dispose();
			target.appendChild(document.createElement('span'));
			await sleep(0);
			assert.equal(records, 1, 'a disconnected observer is silent');
			target.remove();
		});
	});

	describe('subscribe', () => {
		it('an event_manager subscription ends on dispose', () => {
			const scope = create_scope({ event_manager });
			let calls = 0;
			const token = scope.subscribe('dd_lifecycle_test_event', () => {
				calls++;
			});
			assert.isString(token);
			event_manager.publish('dd_lifecycle_test_event');
			scope.dispose();
			event_manager.publish('dd_lifecycle_test_event');
			assert.equal(calls, 1);
			assert.equal(event_manager.get_event_count('dd_lifecycle_test_event'), 0);
		});

		it('a scope without a bus refuses subscribe loudly', () => {
			const scope = create_scope();
			assert.throws(() => scope.subscribe('x', () => {}), /without an event_manager/);
		});
	});

	describe('dispose contract', () => {
		it('is LIFO', () => {
			const scope = create_scope();
			const order = [];
			scope.add(() => order.push(1));
			scope.add(() => order.push(2));
			scope.add(() => order.push(3));
			scope.dispose();
			assert.deepEqual(order, [3, 2, 1]);
		});

		it('is idempotent', () => {
			const scope = create_scope();
			let calls = 0;
			scope.add(() => {
				calls++;
			});
			scope.dispose();
			scope.dispose();
			assert.equal(calls, 1);
			assert.equal(scope.disposed, true);
		});

		it('isolates a throwing disposer: the others still run, the failure is returned', () => {
			const scope = create_scope();
			const order = [];
			const original_error = console.error;
			console.error = () => {};
			try {
				scope.add(() => order.push('a'));
				scope.add(() => {
					throw new Error('boom');
				});
				scope.add(() => order.push('c'));
				const errors = scope.dispose();
				assert.deepEqual(order, ['c', 'a']);
				assert.equal(errors.length, 1);
				assert.equal(errors[0].message, 'boom');
			} finally {
				console.error = original_error;
			}
		});

		it('a registration after dispose is undone at once', async () => {
			const scope = create_scope({ event_manager });
			scope.dispose();

			let disposed_now = false;
			scope.add(() => {
				disposed_now = true;
			});
			assert.equal(disposed_now, true, 'add after dispose runs the disposer at once');

			let calls = 0;
			scope.listen(document, 'dd_lifecycle_test', () => {
				calls++;
			});
			fire(document, 'dd_lifecycle_test');
			assert.equal(calls, 0, 'listen after dispose attaches nothing');

			let ticks = 0;
			scope.interval(() => {
				ticks++;
			}, 5);
			scope.timeout(() => {
				ticks++;
			}, 5);
			await sleep(40);
			assert.equal(ticks, 0, 'timers after dispose never run');

			const worker = scope.worker(make_echo_worker());
			assert.equal(
				await worker_answers(worker),
				false,
				'a worker handed to a disposed scope is terminated',
			);

			assert.equal(
				scope.subscribe('dd_lifecycle_test_event', () => {
					calls++;
				}),
				null,
			);
			event_manager.publish('dd_lifecycle_test_event');
			assert.equal(calls, 0);
		});

		it('is_current is the stale-async ticket', async () => {
			const scope = create_scope();
			const pending = sleep(10).then(() => scope.is_current());
			assert.equal(scope.is_current(), true);
			scope.dispose();
			assert.equal(await pending, false, 'an async step resumed after dispose sees it is stale');
		});

		it('add refuses a non-function', () => {
			assert.throws(() => create_scope().add('x'), TypeError);
		});
	});

	describe('create_shared_resource (refcounted singleton)', () => {
		it('is created once, released when the LAST holder lets go', () => {
			let created = 0,
				released = 0;
			const shared = create_shared_resource({
				create: () => ({ n: ++created }),
				release: () => {
					released++;
				},
			});
			const scope_a = create_scope();
			const scope_b = create_scope();
			const a = shared.acquire(scope_a);
			const b = shared.acquire(scope_b);
			assert.equal(created, 1);
			assert.strictEqual(a.value, b.value);
			assert.equal(shared.refcount, 2);
			scope_a.dispose();
			assert.equal(released, 0, 'a living holder keeps the resource');
			scope_b.dispose();
			assert.equal(released, 1, 'the last holder releases it');
			assert.equal(shared.refcount, 0);
			// a new acquire creates a fresh one
			const c = shared.acquire();
			assert.equal(created, 2);
			c.release();
			c.release(); // idempotent
			assert.equal(released, 2);
		});

		it('a disposed holder is refused without touching the resource', () => {
			let created = 0;
			const shared = create_shared_resource({ create: () => ++created, release: () => {} });
			const scope = create_scope();
			scope.dispose();
			const held = shared.acquire(scope);
			assert.equal(held.value, null);
			assert.equal(created, 0);
			assert.equal(shared.refcount, 0);
		});
	});

	describe('an instance destroyed while its read is on the way', () => {
		const original_request = data_manager.request;

		/** Hold every read back until `release`; `asked` resolves when the first one is held. */
		const hold_reads = () => {
			let release;
			let on_asked;
			const released = new Promise((resolve) => (release = resolve));
			const asked = new Promise((resolve) => (on_asked = resolve));
			data_manager.request = async function (options) {
				const api_response = await original_request.call(data_manager, options);
				on_asked();
				await released;
				return api_response;
			};
			return { asked, release };
		};

		// the three loaders: component_common, component_portal, section
		for (const { model, tipo, section_id, mode } of [
			{ model: 'component_input_text', tipo: 'test52', section_id: 1, mode: 'edit' },
			{ model: 'component_portal', tipo: 'test80', section_id: 1, mode: 'edit' },
			{ model: 'section', tipo: 'test3', section_id: null, mode: 'list' },
		]) {
			it(`${model}: the late answer is dropped; the instance stays destroyed`, async () => {
				const instance = await get_instance({
					model,
					tipo,
					section_tipo: 'test3',
					section_id,
					mode,
					lang: 'lg-eng',
					id_variant: 'lifecycle_scope_' + Math.random(),
				});
				let held;
				try {
					// a first build gives every loader its context: the held read is the refresh's
					await instance.build(true);
					instance.status = 'rendered';
					held = hold_reads();
					const refreshed = instance.refresh({ destroy: false });
					await held.asked;
					await instance.destroy(true, true, true);
					held.release();
					assert.strictEqual(await refreshed, false, 'the refresh says it did nothing');
				} finally {
					held?.release();
					data_manager.request = original_request;
				}
				assert.strictEqual(instance.status, 'destroyed', 'nothing brings it back');
				assert.isNull(instance.context, 'nothing is written into it');
				assert.isNull(instance.datum, 'nothing is written into it');
			});
		}
	});

	// RDA-1705: the check inside the read is not enough. Each step the area loaders wait
	// for AFTER the answer is held in turn, the area is destroyed there, and it must stay
	// destroyed: a late 'built' brought it back to be rendered. The answer is a stand-in.
	describe('an area destroyed in a build step after its read', () => {
		const original_request = data_manager.request;
		const original_read = data_manager.get_local_db_data;

		const answer = (tipo) => ({
			ok: true,
			data: {
				context: [
					{
						tipo,
						section_tipo: tipo,
						model: 'area',
						label: 'zz area',
						request_config: [
							{ api_engine: 'dedalo', type: 'main', sqo: {}, show: { ddo_map: [] } },
						],
					},
				],
				data: [{ tipo, section_tipo: tipo, value: [], typologies: [] }],
			},
		});

		/** Replace `holder[name]` by a version that waits; `reached` resolves at the first call. */
		const hold = (holder, name) => {
			const original = holder[name];
			let release;
			let on_reached;
			const released = new Promise((resolve) => (release = resolve));
			const reached = new Promise((resolve) => (on_reached = resolve));
			holder[name] = async function (...args) {
				on_reached();
				await released;
				return original.apply(this, args);
			};
			return { reached, release, restore: () => (holder[name] = original) };
		};

		const make_area = (model) =>
			get_instance({
				model,
				tipo: 'test3',
				section_tipo: 'test3',
				mode: 'list',
				lang: 'lg-eng',
				id_variant: 'lifecycle_scope_' + Math.random(),
				caller: { model: 'page', set_document_title: () => {} },
			});

		for (const model of ['area', 'area_graph', 'area_thesaurus', 'section', 'component_portal']) {
			it(`${model}: destroyed during its dependency teardown`, async () => {
				data_manager.request = async () => answer('test3');
				const instance = await make_area(model);
				const destroy = instance.destroy;
				let held;
				try {
					assert.strictEqual(await instance.build(true), true, 'control: the stand-in builds');
					// only the teardown waits: the destroy of the test runs at once
					held = hold(instance, 'destroy');
					const rebuilt = instance.build(true);
					await held.reached;
					await destroy.call(instance, true, true, true);
					held.release();
					assert.strictEqual(await rebuilt, false);
				} finally {
					held?.release();
					data_manager.request = original_request;
				}
				assert.strictEqual(instance.status, 'destroyed', 'nothing brings it back');
				assert.isNull(instance.datum, 'nothing is written into it');
			});
		}

		for (const model of ['area', 'area_maintenance']) {
			it(`${model}: destroyed while its last request object is built`, async () => {
				data_manager.request = async () => answer('test3');
				const instance = await make_area(model);
				let held;
				try {
					assert.strictEqual(await instance.build(true), true, 'control: the stand-in builds');
					// a rebuild keeps its rqo, so the one call left is the one after the read
					held = hold(instance, 'build_rqo_show');
					const rebuilt = instance.build(true);
					await held.reached;
					await instance.destroy(true, true, true);
					held.release();
					assert.strictEqual(await rebuilt, false);
				} finally {
					held?.release();
					data_manager.request = original_request;
				}
				assert.strictEqual(instance.status, 'destroyed', 'nothing brings it back');
			});
		}

		it('area_thesaurus: destroyed during the last local read; its navigation ends quietly', async () => {
			data_manager.request = async () => answer('test3');
			const instance = await make_area('area_thesaurus');
			let held;
			try {
				await instance.build(true);
				instance.status = 'rendered';
				instance.node = document.createElement('div');
				instance.node.content_data = document.createElement('div');
				held = hold(data_manager, 'get_local_db_data');
				const navigated = instance.navigate({});
				await held.reached;
				await instance.destroy(true, true, true);
				held.release();
				await navigated; // red before: a TypeError on the node destroy() had cleared
				assert.strictEqual(await instance.navigate({}), false, 'a queued navigation does nothing');
			} finally {
				held?.release();
				data_manager.request = original_request;
				data_manager.get_local_db_data = original_read;
			}
			assert.strictEqual(instance.status, 'destroyed');
		});
	});

	describe('the two lifetimes on a common instance (common.js)', () => {
		const options = () => ({
			model: 'component_input_text',
			tipo: 'test52',
			section_tipo: 'test3',
			section_id: 1,
			mode: 'edit',
			lang: 'lg-eng',
			id_variant: 'lifecycle_scope_' + Math.random(),
		});

		it('init creates self.scope; every render and refresh renew self.render_scope; destroy disposes both', async () => {
			const instance = await get_instance(options());
			assert.isObject(instance.scope, 'common.init must create self.scope');
			assert.equal(instance.scope.is_current(), true);
			assert.strictEqual(instance_scope(instance), instance.scope);

			await instance.build(true);
			await instance.render();
			const first_render = instance.render_scope;
			assert.isObject(first_render, 'a full render must create self.render_scope');

			// a render registration ends at the next refresh: the outcome, not the flag
			let render_calls = 0;
			render_scope_of(instance).listen(document, 'dd_lifecycle_test', () => {
				render_calls++;
			});
			let life_calls = 0;
			instance_scope(instance).listen(document, 'dd_lifecycle_test', () => {
				life_calls++;
			});

			await instance.refresh();
			assert.equal(first_render.is_current(), false, 'refresh must end the previous render scope');
			assert.notStrictEqual(instance.render_scope, first_render);
			fire(document, 'dd_lifecycle_test');
			assert.deepEqual(
				[render_calls, life_calls],
				[0, 1],
				'only the instance-lifetime listener survives a refresh',
			);

			const second_render = instance.render_scope;
			const life = instance.scope;
			await instance.destroy(true, true, true);
			assert.equal(second_render.is_current(), false, 'destroy disposes the render scope');
			assert.equal(life.is_current(), false, 'destroy disposes the instance scope');
			fire(document, 'dd_lifecycle_test');
			assert.equal(life_calls, 1, 'no listener survives destroy');

			// a late registration on the destroyed instance is undone at once
			let late = 0;
			instance_scope(instance).listen(document, 'dd_lifecycle_test', () => {
				late++;
			});
			fire(document, 'dd_lifecycle_test');
			assert.equal(late, 0);
		});

		it('a content render ends the previous render pass too (no pile-up)', async () => {
			const instance = await get_instance(options());
			await instance.build(true);
			await instance.render();
			let calls = 0;
			render_scope_of(instance).listen(document, 'dd_lifecycle_test', () => {
				calls++;
			});
			await instance.render({ render_level: 'content' });
			render_scope_of(instance).listen(document, 'dd_lifecycle_test', () => {
				calls++;
			});
			fire(document, 'dd_lifecycle_test');
			assert.equal(calls, 1, 'only the current pass listens: the content render ended the first');
			await instance.destroy(true, true, true);
		});

		it('a render or refresh that resumes after destroy never starts a live scope', async () => {
			const instance = await get_instance(options());
			await instance.build(true);
			await instance.render();
			await instance.destroy(true, true, true);

			// the stale pass: what common.render / refresh_locked run on resume
			const stale = renew_render_scope(instance, event_manager);
			assert.equal(
				stale.is_current(),
				false,
				'a renewed scope on a destroyed instance is born disposed',
			);
			let calls = 0;
			render_scope_of(instance).listen(document, 'dd_lifecycle_test', () => {
				calls++;
			});
			fire(document, 'dd_lifecycle_test');
			assert.equal(calls, 0, 'a registration of the stale pass is undone at once');

			// mid-destroy: the scopes are disposed, the status not yet written
			const second = await get_instance(options());
			await second.build(true);
			dispose_instance_scopes(second, event_manager);
			assert.equal(renew_render_scope(second, event_manager).is_current(), false);
			await second.destroy(true, true, true);
		});

		it('a refresh that keeps its dependencies leaves the pass alone when the rebuild fails', async () => {
			const instance = await get_instance(options());
			await instance.build(true);
			await instance.render();
			const pass = instance.render_scope;
			instance.build = async () => false; // the rebuild fails (no context, network)
			await instance.refresh({ destroy: false });
			assert.equal(pass.is_current(), true, 'the content on screen keeps what its pass owns');
			Reflect.deleteProperty(instance, 'build');
			await instance.destroy(true, true, true);
			assert.equal(pass.is_current(), false);
		});

		it('the probe sees the instance leave nothing behind', async () => {
			await lifecycle_probe.warm();
			const before = lifecycle_probe.snapshot();
			const instance = await get_instance(options());
			await instance.build(true);
			await instance.render();
			instance_scope(instance).interval(() => {}, 1000);
			render_scope_of(instance).listen(window, 'resize', () => {});
			await instance.refresh();
			await instance.destroy(true, true, true);
			const delta = lifecycle_probe.delta(before);
			assert.deepEqual(
				lifecycle_probe.growth_kinds(delta),
				[],
				'zero growth after destroy: ' + JSON.stringify(delta),
			);
		});
	});

	// get_dataframe (component_common/js/dataframe.js): a frame belongs to the
	// caller render pass that asked for it. Built on the suite's own
	// dataframe-bearing caller, component_iri test140 on test3/12.
	describe('dataframe frames are owned by the render pass that asked for them', () => {
		const caller_options = () => ({
			model: 'component_iri',
			tipo: 'test140',
			section_tipo: 'test3',
			section_id: 12,
			mode: 'edit',
			view: 'default',
			lang: page_globals?.dedalo_data_nolan ?? 'lg-nolan',
			id_variant: `lifecycle_dataframe_${Math.random()}`,
		});
		const frame_of = (caller) =>
			get_dataframe({
				self: caller,
				section_id: caller.section_id,
				id_key: 1,
				main_component_tipo: caller.tipo,
				view: 'line',
				mode: 'edit',
			});
		const live_frames = () =>
			get_all_instances().filter(
				(instance) => instance.model === 'component_dataframe' && instance.status !== 'destroyed',
			).length;
		const built_caller = async () => {
			const caller = await get_instance(caller_options());
			await caller.build(true);
			return caller;
		};

		it('the next render pass destroys the frame of the previous one', async () => {
			const caller = await built_caller();
			const frame = await frame_of(caller);
			assert.isObject(frame, 'the test140 caller has a dataframe slot');
			assert.notEqual(frame.status, 'destroyed');
			renew_render_scope(caller, event_manager); // what the next render pass does
			await sleep(50);
			assert.equal(frame.status, 'destroyed', 'the previous pass frame ends with its pass');
			const next = await frame_of(caller);
			assert.notStrictEqual(next, frame);
			assert.notEqual(next.status, 'destroyed', 'the new pass frame is live');
			await caller.destroy(true, true, true);
			await sleep(50);
			assert.equal(next.status, 'destroyed', 'the caller destroy ends the live frame');
		});

		it('a pass that ends while the frame builds gets nothing back, and no frame is left', async () => {
			const caller = await built_caller();
			const before = live_frames();
			const pending = frame_of(caller);
			renew_render_scope(caller, event_manager); // a newer pass starts meanwhile
			assert.isNull(await pending, 'the stale pass is handed no frame');
			await sleep(50);
			assert.equal(live_frames(), before, 'the frame built for the stale pass is destroyed');
			await caller.destroy(true, true, true);
		});

		it('a caller whose destroy began while the frame builds gets nothing back, and no frame is left', async () => {
			const caller = await built_caller();
			const before = live_frames();
			const pending = frame_of(caller);
			const destroying = caller.destroy(true, true, true); // begins now, finishes later
			assert.isNull(await pending);
			await destroying;
			await sleep(50);
			assert.equal(live_frames(), before);
		});

		it('an ended caller is refused before any frame is created', async () => {
			const caller = await built_caller();
			dispose_instance_scopes(caller, event_manager);
			const before = get_all_instances().length;
			assert.isNull(await frame_of(caller));
			assert.equal(get_all_instances().length, before, 'no instance created for an ended caller');
			await caller.destroy(true, true, true);
		});
	});
});

// @license-end

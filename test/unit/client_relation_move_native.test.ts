/**
 * THE RELATION MOVE CONTRACT — P0-11 (audit CLI-02 + CLI-03).
 *
 * WHY THIS FILE EXISTS. Two client flows moved or replaced a curated relation by
 * DESTROYING the value they held BEFORE the step that could fail, and neither one
 * read the answer of the step that could fail:
 *
 *   FLOW 1 — cross-portal move, drag_and_drop.js `on_drop`. It called
 *   `self.link_record(locator)` WITHOUT awaiting it, discarded the answer, and then
 *   called `source_instance.unlink_record(locator)` unconditionally.
 *   `link_records` never throws — it ANSWERS `{linked, refused, total}` and names
 *   every locator that did not land (data_limit, duplicate, api_error, not_stored,
 *   refused_by_server). On any refusal the relation was gone from the SOURCE portal
 *   and had never been created in the TARGET one, and the operator saw nothing.
 *
 *   FLOW 2 — `data_limit:1` picker replace, component_portal.js `link_terms_handler`.
 *   It looped `await self.delete_locator(locator)` over every stored locator, never
 *   inspected a single answer, and only then called `link_records`. A refused pick
 *   (non-selectable term, target outside the caller's declared sections, unreadable
 *   target, expired session) therefore left the single-valued field EMPTY, and the
 *   alert named only the pick refusal, never the destruction. On the HAPPY path the
 *   same code computed `landed = total_after - total_before` = 0 for a 1-out/1-in
 *   replace, reported a stored change as `duplicate`, and returned before the refresh.
 *
 * These records are irreplaceable cultural-heritage curation. A silent destruction is
 * the worst defect class this system has, because nobody is told to look.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS GATE PROVES, and it runs the REAL client modules — not re-implementations:
 *
 *  A. FLOW 1, SERVER ACCEPTANCE: the real `on_drop` drives the real
 *     `component_portal.prototype.link_records` on the target and the real
 *     `component_portal.prototype.unlink_record` on a source instance registered in
 *     the REAL instance registry (`instances.js` add_instance). The move lands in the
 *     target and the source is unlinked by a remove that NAMES the item id.
 *  B. FLOW 1, SERVER REFUSAL: the target's save refuses the insert. THE SOURCE
 *     RELATION STILL EXISTS — the source's save door is never called at all — and the
 *     operator is alerted.
 *  C. FLOW 1, the P0-8 reachable path: a dragged locator with no usable id never
 *     reaches the wire as `{action:'remove', id:null}`.
 *  D. FLOW 2, SERVER ACCEPTANCE: one save, `changed_data` = removes THEN inserts, the
 *     new value is stored, `linked.length===1`, nothing refused, and the component IS
 *     refreshed (the mis-report regression).
 *  E. FLOW 2, ORDERING IS LOAD-BEARING: the same batch emitted inserts-first against
 *     the same selection cap destroys the value. This is why D asserts an order.
 *  F. FLOW 2, SERVER REFUSAL: the insert is refused. The refusal is reported as
 *     `replace_failed — …` (never as `duplicate`), and THE PREVIOUS VALUE IS BACK in
 *     the store via the compensating re-link. A second case pins the honest failure
 *     of that compensation.
 *  G. FLOW 2, the P0-8 reachable path: a `replace_entries` entry without a usable id
 *     is refused with `replace_entry_without_id` and ZERO saves are issued.
 *  H. THE CENSUS (total, derived): no call site of `link_record` / `link_records`
 *     anywhere under `client/` or `tools/ ** /js` discards the return value, except a
 *     SHRINK-ONLY list with a reason per entry.
 *  I. THE DELEGATED DRAG CORE (engineering/wire_contract/WC-2026-10-30-section-record-row-box.md,
 *     stage-3 addendum):
 *     the pure `decide_drop` (page-2 keys ABSOLUTE, `source_id` not `tipo` decides
 *     REORDER, declared order / view_order → null, foreign → null, a superseded window
 *     generation → stale), the one-function gates, the `on_drop` adapter (absolute keys
 *     with `index`; a kind-less pre-window payload is foreign and `options.paginated_key`
 *     names no target since stage 5; a foreign drop returns false without preventDefault; a reorder whose
 *     sort_data throws is reported UNCONFIRMED, never "not saved"), every drag notice
 *     asserted in the text the page RENDERS — the served label table loaded, English
 *     and Spanish, so a borrowed code whose derived label overrides the sentence is
 *     red — and the binders on a
 *     counting fake DOM: one listener set on content_data (none on rows) removed by
 *     the window signal, a window retired mid-drag releasing tmp + its hold (and only
 *     its own), the portal payload under its MIME type, foreign dragover/drop
 *     bubbling to an ancestor, a stale DROP consumed + one `resource.conflict` notice +
 *     nothing sent, the move-to-position hold/release, the wrapper MOVE drop executed
 *     (link, then unlink by id) and an own-reorder / foreign drop on the wrapper not
 *     consumed, touch_pick `peek()` deciding before anything is consumed, the tool
 *     payload text/plain only, the declared_order single reader, and the LEGACY
 *     symbol set: every top-level binding classified (total), the legacy set equal
 *     to the WC entry's list (growth is a contract edit).
 *
 * THE SERVER DOOR IS THE REAL ONE WHERE IT MATTERS. Every `changed_data` this gate's
 * fake save receives is first passed through the ACTUAL server-side refusal predicate
 * `unnamedRemoveRefusal` (src/core/section/record/save_component.ts), so C and G are
 * not checked against a hand-written idea of the contract — they are checked against
 * the function the API door calls. The gate additionally pins, by reading the source,
 * that `save_component.ts` still refuses an id-less remove: if that ever relaxes back
 * into "clear ALL entries in all languages", the premise of the client's id guards is
 * gone and this gate says so.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS GATE DOES **NOT** PROVE — stated plainly, because a gate that overclaims
 * is worse than a missing one:
 *
 *  - NOT the real HTTP save. `change_value` is replaced by an in-memory store that
 *    applies `changed_data` the way `save_component.ts` does (in order, over one
 *    mutating array, a refused relation insert DROPPED rather than failing the save)
 *    and enforces a resulting-count selection cap the way `relations/save.ts` does.
 *    That is a MODEL of two server rules. It is anchored to the real
 *    `unnamedRemoveRefusal` and to source assertions, but it is not the server.
 *  - NOT rendering. `refresh()` here re-reads the store; it draws no DOM. Whether the
 *    new value is VISIBLE after an accepted move is not decided here.
 *  - NOT the real browser gesture: the binders run on a fake DOM with synthetic events
 *    (no real DragEvent/DataTransfer, no layout, no row window lifecycle), and no view
 *    calls them yet. Stage 5 of WC-2026-10-30-section-record-row-box wires them and
 *    adds the browser suite `test_portal_row_drag` then; it does NOT exist yet. Nor
 *    that `alert()` or the stale/failed-reorder toast reaches a human (the notices
 *    are observed on the `notification` event they publish, not on screen).
 *  - NOT the dataframe cascade: `save_component.ts` removeDataframeDataById destroys
 *    paired frames on a remove and no compensating re-link brings them back. The
 *    client comment says so; nothing here exercises it.
 *
 * CLOSING THAT GAP is a `bun run test:client` spec (Mocha in headless Chrome, real
 * server, real DOM). It is writable: the generic `test` TLD already ships a compatible
 * portal pair — `src/core/test_data/test_tld_ontology.json` carries
 * `properties.draggable_to` on test1611 ↔ test1613 (73 nodes have the property). It is
 * NOT in this change: this agent was instructed not to run the client suite, and an
 * unexecuted browser spec asserting a destruction path is exactly the gate that proves
 * nothing. The behavioural defect itself was pure control flow inside these two
 * functions, which is why it is decidable — and mutation-proved — at this seam.
 */

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { plugin } from 'bun';
import { CLIENT_LIB_URL_PREFIX, resolveClientLibPath } from '../../src/core/client_libs/serving.ts';
import { introducedDuplicateIds } from '../../src/core/section/record/item_id_law.ts';
import { unnamedRemoveRefusal } from '../../src/core/section/record/save_component.ts';
import { resolveClientModuleOverride } from '../helpers/client_module_overrides.ts';
import { isIsolatedGateChild, mirrorIsolatedGate } from '../helpers/isolated_gate.ts';

// ISOLATED GATE (test/helpers/isolated_gate.ts): this file substitutes client
// modules, which are process-global — in the tier's process it only MIRRORS a
// child run of itself; its body below registers in that child alone.
if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
	const REPO_ROOT = resolve(import.meta.dir, '..', '..');
	const CLIENT_ROOT = join(REPO_ROOT, 'client');
	const TOOLS_ROOT = join(REPO_ROOT, 'tools');

	/**
	 * THE SERVING ALIAS, reproduced for the module loader ONLY.
	 *
	 * The client's import specifiers are browser URLs, not filesystem paths: `/dedalo/lib/*`
	 * is served out of node_modules (src/core/client_libs/registry.ts — there is no
	 * `client/dedalo/lib/` on disk) and `/dedalo/tools/*` out of the repo's top-level
	 * `tools/` (src/core/tools/serving.ts), which then imports back into
	 * `client/dedalo/core/`. Without this, importing component_portal.js under Bun dies on
	 * `Cannot find module '../../../lib/codex-tooltip/dist/tooltip.js'`.
	 *
	 * SAFETY: the hook fires only for importers inside client/ or tools/, and only AFTER
	 * plain relative resolution has been tried and the file does not exist — so it can
	 * never shadow normal resolution for the rest of the suite. It rewrites nothing else.
	 */
	const SERVE_ALIAS: ReadonlyArray<readonly [RegExp, string]> = [
		[/(?:^|\/)core\/(.+)$/, `${join(CLIENT_ROOT, 'dedalo', 'core')}/`],
		[/(?:^|\/)lib\/(.+)$/, `${join(REPO_ROOT, 'node_modules')}/`],
		[/(?:^|\/)tools\/(.+)$/, `${TOOLS_ROOT}/`],
	];
	plugin({
		name: 'dedalo-client-serve-alias',
		setup(build) {
			// A ROOT-RELATIVE lib URL (`/dedalo/lib/<id>/<subpath>` — the spelling the
			// client uses since WC-2026-09-04 moved lz-string out of the client tree)
			// resolves through the SERVER'S OWN resolver, so the module the test loads
			// is the file the engine would serve, allowlist and confinement included.
			build.onResolve({ filter: /^\/dedalo\/lib\// }, (args) => {
				// A deliberate substitution another gate registered wins over this
				// plugin's own resolution: Bun plugins are global and first-match-wins,
				// so without this the answer would depend on which file ran first.
				const overridden = resolveClientModuleOverride(args.path);
				if (overridden !== null) return { path: overridden };
				const importer = args.importer ?? '';
				if (!importer.startsWith(CLIENT_ROOT) && !importer.startsWith(TOOLS_ROOT)) return undefined;
				const rest = args.path.slice(CLIENT_LIB_URL_PREFIX.length);
				const slash = rest.indexOf('/');
				if (slash < 0) return undefined;
				const path = resolveClientLibPath(rest.slice(0, slash), rest.slice(slash + 1));
				return path === null ? undefined : { path };
			});
			build.onResolve({ filter: /^\.\.?\// }, (args) => {
				// See the sibling hook: the shared registry answers first.
				const overridden = resolveClientModuleOverride(args.path);
				if (overridden !== null) return { path: overridden };
				const importer = args.importer ?? '';
				if (!importer.startsWith(CLIENT_ROOT) && !importer.startsWith(TOOLS_ROOT)) return undefined;
				const direct = resolve(dirname(importer), args.path);
				if (existsSync(direct)) return { path: direct };
				for (const [pattern, base] of SERVE_ALIAS) {
					const matched = args.path.match(pattern);
					if (matched && existsSync(base + matched[1])) return { path: base + matched[1] };
				}
				// a lib whose served id is not its npm name (iro, svgedit)
				const lib = args.path.match(/(?:^|\/)lib\/([^/]+)\/(.+)$/);
				const served = lib && resolveClientLibPath(String(lib[1]), String(lib[2]));
				if (served) return { path: served };
				return undefined;
			});
		},
	});

	// ── the page globals the two modules read at RUNTIME (never at import time) ──────────
	const globals = globalThis as unknown as Record<string, unknown>;
	const saved_globals: Record<string, unknown> = {};
	let alerts: string[] = [];

	// ── the modules under test, imported for real ───────────────────────────────────────
	type Locator = {
		id?: number | string | null;
		section_tipo: string;
		section_id: string;
		from_component_tipo?: string;
		paginated_key?: number;
		tag_id?: string;
		tag_type?: string;
		type?: string;
	};
	type LinkOutcome = {
		linked: Locator[];
		refused: Array<{ locator: Locator | null; reason: string }>;
		total: number | null;
	};
	type PortalInstance = {
		id: string;
		tipo: string;
		model: string;
		mode: string;
		total: number;
		data: { entries: Locator[]; pagination?: unknown };
		context: { properties: Record<string, unknown> };
		node: { classList: { add(c: string): void; remove(c: string): void } };
		change_value: (options: { changed_data: ChangedData }) => Promise<unknown>;
		refresh: (options?: unknown) => Promise<unknown>;
		link_records: (values: Locator[], options?: Record<string, unknown>) => Promise<LinkOutcome>;
		unlink_record: (locator: Locator) => Promise<boolean>;
	};
	type ChangedData = ReadonlyArray<{ action: string; id: number | string | null; value: unknown }>;

	let component_portal: { prototype: PortalInstance };
	let on_drop: (
		node: unknown,
		event: unknown,
		options: { caller: PortalInstance; paginated_key?: number },
	) => Promise<boolean>;
	let add_instance: (key: string, instance: unknown) => void;
	let delete_instance: (key: string) => unknown;
	// the delegated drag core (WC-2026-10-30-section-record-row-box, stage-3 addendum)
	type Decision =
		| { kind: 'reorder'; value: Locator; source_key: number; target_key: number }
		| { kind: 'move'; locator: Locator }
		| { kind: 'stale' }
		| null;
	let dnd: {
		PORTAL_ROW_MIME: string;
		PORTAL_ROW_KIND: string;
		TOOL_ROW_SOURCES: ReadonlyMap<string, string>;
		decide_drop: (self: unknown, payload: unknown, target_index?: number) => Decision;
		is_portal_payload: (payload: unknown) => boolean;
		can_reorder: (self: unknown) => boolean;
		can_drag_out: (self: unknown) => boolean;
		can_view_sort: (self: unknown, column: unknown) => boolean;
		can_save_view_order: (self: unknown) => boolean;
		can_tool_source: (self: unknown) => boolean;
		get_row_transfer_data: (options: {
			caller: unknown;
			index: number;
			caller_name?: string;
		}) => Record<string, unknown> | null;
		move_to_position_decision: (
			self: unknown,
			entry: unknown,
			position: number | string,
		) => { value: unknown; source_key: number; target_key: number } | null;
		bind_row_drag: (
			self: unknown,
			content_data: unknown,
			options?: Record<string, unknown>,
		) => boolean;
		bind_tool_row_drag: (
			self: unknown,
			content_data: unknown,
			options?: { caller_name?: string },
		) => boolean;
		bind_portal_drop: (self: unknown, wrapper: unknown) => boolean;
		release_drag_source: (self?: unknown) => boolean;
	};
	// the toast channel handle_api_error publishes on (render_api_error.js
	// render_error_toast → event_manager 'notification'): the notices are observed
	// here, never on screen
	let event_manager: {
		subscribe: (name: string, fn: (data: Record<string, unknown>) => void) => unknown;
		unsubscribe: (token: unknown) => unknown;
	};
	let touch_pick: {
		pick: (data: string, label: string) => void;
		peek: () => string | null;
		active: () => boolean;
		cancel: () => void;
		as_drop_event: () => unknown;
	};

	beforeAll(async () => {
		for (const key of [
			'window',
			'SHOW_DEBUG',
			'SHOW_DEVELOPER',
			'DEDALO_CORE_URL',
			'get_label',
			'alert',
		])
			saved_globals[key] = globals[key];
		globals.window = globalThis;
		globals.SHOW_DEBUG = false;
		globals.SHOW_DEVELOPER = false;
		globals.DEDALO_CORE_URL = '/dedalo/core';
		// THE SERVED LABELS, not `{}`: render_api_error `error_text` renders
		// get_label[label_key] BEFORE the English message, so an empty table would test
		// a fallback the logged-in page never takes (the label → message precedence is
		// part of what a notice assertion proves).
		globals.get_label = served_labels('eng');
		globals.alert = (message: string) => {
			alerts.push(String(message));
		};

		const portal_module = await import(
			join(CLIENT_ROOT, 'dedalo/core/component_portal/js/component_portal.js')
		);
		component_portal = portal_module.component_portal;
		const dnd_module = await import(
			join(CLIENT_ROOT, 'dedalo/core/component_portal/js/drag_and_drop.js')
		);
		on_drop = dnd_module.on_drop;
		dnd = dnd_module as unknown as typeof dnd;
		touch_pick = (await import(
			join(CLIENT_ROOT, 'dedalo/core/common/js/touch_pick.js')
		)) as unknown as typeof touch_pick;
		event_manager = (await import(join(CLIENT_ROOT, 'dedalo/core/common/js/event_manager.js')))
			.event_manager;
		const instances_module = await import(join(CLIENT_ROOT, 'dedalo/core/common/js/instances.js'));
		add_instance = instances_module.add_instance;
		delete_instance = instances_module.delete_instance;
	});

	afterAll(() => {
		for (const key of Object.keys(saved_globals)) {
			if (saved_globals[key] === undefined) delete globals[key];
			else globals[key] = saved_globals[key];
		}
	});

	// ────────────────────────────────────────────────────────────────────────────────────
	// THE FAKE SAVE DOOR.
	//
	// A model of the two server rules this contract turns on, and of nothing else:
	//
	//   1. `save_component.ts` applies `changed_data` IN ORDER over one mutating `items`
	//      array (remove at :1265, insert below it), and it DROPS a refused relation insert
	//      (`if (validated === null) continue;`) instead of failing the save. That drop is
	//      exactly what makes "destroy, then fail to create" reachable in one transaction.
	//   2. `relations/save.ts` refuseByPickerConstraint judges the count the set would
	//      RESULT in against the selection limit — which is why removes-first passes a
	//      `data_limit:1` replace and inserts-first does not.
	//
	//   3. the item-id law (item_id_law.ts, the REAL `introducedDuplicateIds`): an insert
	//      keeps the id its value names, and a batch that leaves one id on two items is
	//      refused whole (RDA-939: this door used to mint its own id and hide it).
	//
	// Everything it receives is first run through the REAL `unnamedRemoveRefusal`, the
	// predicate the API door itself calls, so an id-less remove is refused here by the
	// production function and not by a local guess.
	// ────────────────────────────────────────────────────────────────────────────────────
	class FakeSaveDoor {
		items: Array<{ id: number; locator: Locator }> = [];
		next_id = 100;
		/** Every `changed_data` batch this door received, in order. */
		batches: ChangedData[] = [];
		/** Model of a server-side pick refusal (non-selectable term, unreadable target…). */
		refuse_insert: (locator: Locator) => boolean = () => false;
		/** Model of relations/save.ts gate 4; null = uncapped. */
		selection_limit: number | null = null;
		/** Set when the REAL unnamedRemoveRefusal rejected a batch. */
		door_refusals: string[] = [];

		constructor(public tipo: string) {}

		seed(locator: Locator, id: number): Locator {
			this.items.push({ id, locator: { ...locator, id } });
			if (id >= this.next_id) this.next_id = id + 1;
			return { ...locator, id };
		}

		entries(): Locator[] {
			return this.items.map((item) => ({ ...item.locator, id: item.id }));
		}

		/** Applies one batch. Returns the data_manager envelope shape the client reads. */
		apply(changed_data: ChangedData): unknown {
			this.batches.push(changed_data);

			// THE REAL SERVER DOOR, called first, exactly as the API handler calls it.
			const refusal = unnamedRemoveRefusal(
				changed_data as unknown as Parameters<typeof unnamedRemoveRefusal>[0],
			);
			if (refusal !== null) {
				this.door_refusals.push(refusal);
				return { ok: false, data: null };
			}

			const before = this.entries();
			for (const change of changed_data) {
				if (change.action === 'remove') {
					const index = this.items.findIndex((item) => item.id === Number(change.id));
					// save_component.ts:1293 — PHP fails the save when the id does not exist.
					if (index === -1) return { ok: false, data: null };
					this.items.splice(index, 1);
					continue;
				}
				if (change.action === 'insert') {
					const locator = change.value as Locator;
					// relations/save.ts gate 4: the RESULTING count is what is judged.
					if (this.selection_limit !== null && this.items.length + 1 > this.selection_limit)
						continue;
					if (this.refuse_insert(locator)) continue;
					const id = locator.id ? Number(locator.id) : this.next_id++;
					this.items.push({ id, locator: { ...locator, id } });
				}
			}
			const doubled = introducedDuplicateIds(before, this.entries());
			if (doubled.length > 0) {
				this.items = before.map((locator) => ({ id: Number(locator.id), locator }));
				this.door_refusals.push(`two items would hold one id (${doubled.join(', ')})`);
				return { ok: false, data: null };
			}
			return {
				ok: true,
				data: { data: [{ tipo: this.tipo, pagination: { total: this.items.length } }] },
			};
		}
	}

	/**
	 * A portal instance carrying the REAL prototype. Only the two seams a unit gate cannot
	 * own are replaced: `change_value` (the network) and `refresh` (the render layer, here
	 * a re-read of the store so the compensating re-link sees post-save truth, which is
	 * what the production refresh gives it).
	 */
	function make_portal(options: {
		id: string;
		tipo: string;
		door: FakeSaveDoor;
		properties?: Record<string, unknown>;
	}): PortalInstance {
		const instance = Object.create(component_portal.prototype) as PortalInstance;
		instance.id = options.id;
		instance.tipo = options.tipo;
		instance.model = 'component_portal';
		instance.mode = 'edit';
		// a writable MOVE target (decide_drop: `self.permissions>=2`)
		(instance as unknown as { permissions: number }).permissions = 2;
		instance.context = { properties: options.properties ?? {} };
		instance.node = { classList: { add: () => undefined, remove: () => undefined } };
		instance.data = { entries: options.door.entries() };
		instance.total = options.door.items.length;
		instance.change_value = async ({ changed_data }) => options.door.apply(changed_data);
		instance.refresh = async () => {
			instance.data.entries = options.door.entries();
			instance.total = options.door.items.length;
			return true;
		};
		return instance;
	}

	/**
	 * The label table the page receives for `lang`: master.json under the lang's
	 * catalog overrides (src/core/labels/catalog.ts serving order, WC-033).
	 */
	function served_labels(lang: string): Record<string, string> {
		const labels_root = join(REPO_ROOT, 'src/core/labels');
		const master = JSON.parse(readFileSync(join(labels_root, 'master.json'), 'utf8'));
		const catalog_path = join(labels_root, 'catalog', `lg-${lang}.json`);
		const catalog = existsSync(catalog_path) ? JSON.parse(readFileSync(catalog_path, 'utf8')) : {};
		return { ...master, ...catalog };
	}

	/** Runs `fn` with the page's label table switched to `lang`, restored after. */
	async function with_labels<T>(lang: string, fn: () => Promise<T>): Promise<T> {
		const previous = globals.get_label;
		globals.get_label = served_labels(lang);
		try {
			return await fn();
		} finally {
			globals.get_label = previous;
		}
	}

	function drag_event(payload: unknown) {
		return {
			preventDefault: () => undefined,
			stopPropagation: () => undefined,
			dataTransfer: { getData: () => JSON.stringify(payload) },
		};
	}
	const drop_node = { classList: { remove: () => undefined, add: () => undefined } };

	const registered_keys: string[] = [];
	function register(key: string, instance: unknown): void {
		add_instance(key, instance);
		registered_keys.push(key);
	}
	afterEach(() => {
		while (registered_keys.length > 0) delete_instance(registered_keys.pop() as string);
		alerts = [];
	});

	// ────────────────────────────────────────────────────────────────────────────────────
	describe('P0-11 flow 1 — cross-portal move (drag_and_drop.on_drop)', () => {
		function build() {
			const source_door = new FakeSaveDoor('zzrelmv_source');
			const target_door = new FakeSaveDoor('zzrelmv_target');
			const stored = source_door.seed({ section_tipo: 'zzrelmv10', section_id: '5' }, 7);
			const source = make_portal({
				id: 'source_instance',
				tipo: 'zzrelmv_source',
				door: source_door,
			});
			const target = make_portal({
				id: 'target_instance',
				tipo: 'zzrelmv_target',
				door: target_door,
			});
			register('zz_client_relation_move_source', source);
			return { source_door, target_door, source, target, stored };
		}
		function drop_payload(locator: Locator) {
			return {
				kind: dnd.PORTAL_ROW_KIND,
				source_tipo: 'zzrelmv_source',
				source_id: 'source_instance',
				draggable_to: ['zzrelmv_target'],
				locator: locator,
				paginated_key: 0,
			};
		}

		test('ACCEPTANCE: the record lands in the target and the source is unlinked by ID', async () => {
			const { source_door, target_door, target, stored } = build();

			const result = await on_drop(drop_node, drag_event(drop_payload({ ...stored })), {
				caller: target,
			});

			expect(result).toBe(true);
			// the new value is stored in the target…
			expect(target_door.items).toHaveLength(1);
			expect(target_door.items[0]?.locator.section_id).toBe('5');
			expect(target_door.items[0]?.locator.from_component_tipo).toBe('zzrelmv_target');
			// …and the source no longer holds it, removed by a change that NAMES the id.
			expect(source_door.items).toHaveLength(0);
			expect(source_door.batches).toHaveLength(1);
			expect(source_door.batches[0]).toEqual([{ action: 'remove', id: 7, value: null }]);
			// the real server door accepted every batch — no id-less remove was ever sent.
			expect(source_door.door_refusals).toEqual([]);
			expect(alerts).toEqual([]);
		});

		test('a NON-EMPTY target already using the dragged item id: the link lands under its own id and type', async () => {
			const { source_door, target_door, target, stored } = build();
			target_door.seed({ section_tipo: 'zzrelmv10', section_id: '1' }, 7);
			await target.refresh();

			const result = await on_drop(
				drop_node,
				drag_event(drop_payload({ ...stored, type: 'zztype_source', paginated_key: 0 })),
				{ caller: target },
			);

			expect(target_door.door_refusals).toEqual([]);
			expect(result).toBe(true);
			expect(target_door.items.map((item) => item.locator.section_id)).toEqual(['1', '5']);
			const [insert] = target_door.batches[0] as ChangedData;
			// only the link travels: item id, position and relation type belong to the source
			expect(insert?.value).toEqual({
				section_tipo: 'zzrelmv10',
				section_id: '5',
				from_component_tipo: 'zzrelmv_target',
			});
			expect(source_door.items).toHaveLength(0);
		});

		test('REFUSAL: THE SOURCE RELATION STILL EXISTS and the operator is told', async () => {
			const { source_door, target_door, target, stored } = build();
			// the target's save refuses the insert (non-selectable target, cap, …)
			target_door.refuse_insert = () => true;

			const result = await on_drop(drop_node, drag_event(drop_payload({ ...stored })), {
				caller: target,
			});

			expect(result).toBe(false);
			// THE ASSERTION THIS WHOLE FILE EXISTS FOR.
			expect(source_door.items).toHaveLength(1);
			expect(source_door.items[0]?.id).toBe(7);
			expect(source_door.items[0]?.locator.section_id).toBe('5');
			// the destructive door was never even opened
			expect(source_door.batches).toHaveLength(0);
			// nothing was created in the target either
			expect(target_door.items).toHaveLength(0);
			// and the gesture is not left looking successful
			expect(alerts).toHaveLength(1);
		});

		test('a dragged locator with NO id never reaches the wire as an id-less remove', async () => {
			const { source_door, target_door, target, stored } = build();
			const id_less = { ...stored };
			id_less.id = null;

			const result = await on_drop(drop_node, drag_event(drop_payload(id_less)), {
				caller: target,
			});

			expect(result).toBe(false);
			// the link DID land — this is the belt-and-braces half: the target holds it…
			expect(target_door.items).toHaveLength(1);
			// …and the source was never asked to remove anything at all.
			expect(source_door.batches).toHaveLength(0);
			expect(source_door.items).toHaveLength(1);
			expect(source_door.door_refusals).toEqual([]);
		});

		/** A type-AWARE transfer: each drag type answers its own channel, '' when absent. */
		function typed_drag_event(channels: Record<string, string>) {
			return {
				preventDefault: () => undefined,
				stopPropagation: () => undefined,
				dataTransfer: {
					types: Object.keys(channels),
					getData: (type: string) => channels[type] ?? '',
				},
			};
		}
		function delegated_payload(locator: Locator) {
			return {
				...drop_payload(locator),
				kind: dnd.PORTAL_ROW_KIND,
				index: 0,
				window_generation: 1,
			};
		}

		test('ACCEPTANCE with the delegated portal payload (kind) on the portal MIME channel', async () => {
			const { source_door, target_door, target, stored } = build();
			// the MIME channel carries the payload; text/plain carries foreign text
			const result = await on_drop(
				drop_node,
				typed_drag_event({
					[dnd.PORTAL_ROW_MIME]: JSON.stringify(delegated_payload({ ...stored })),
					'text/plain': 'not json',
				}),
				{ caller: target },
			);

			expect(result).toBe(true);
			expect(target_door.items).toHaveLength(1);
			expect(source_door.batches[0]).toEqual([{ action: 'remove', id: 7, value: null }]);
		});

		test('the portal MIME channel WINS over a different text/plain payload', async () => {
			const { source_door, target_door, target, stored } = build();
			const decoy = delegated_payload({ ...stored, section_id: '99', id: 99 } as Locator);
			const result = await on_drop(
				drop_node,
				typed_drag_event({
					[dnd.PORTAL_ROW_MIME]: JSON.stringify(delegated_payload({ ...stored })),
					'text/plain': JSON.stringify(decoy),
				}),
				{ caller: target },
			);

			expect(result).toBe(true);
			expect(target_door.items).toHaveLength(1);
			expect(target_door.items[0]?.locator.section_id).toBe('5');
			expect(source_door.batches[0]).toEqual([{ action: 'remove', id: 7, value: null }]);
		});

		test('MIME channel absent: the text/plain twin is the fallback', async () => {
			const { source_door, target_door, target, stored } = build();
			const result = await on_drop(
				drop_node,
				typed_drag_event({ 'text/plain': JSON.stringify(delegated_payload({ ...stored })) }),
				{ caller: target },
			);

			expect(result).toBe(true);
			expect(target_door.items).toHaveLength(1);
			expect(target_door.items[0]?.locator.section_id).toBe('5');
			expect(source_door.batches[0]).toEqual([{ action: 'remove', id: 7, value: null }]);
		});
	});

	// ────────────────────────────────────────────────────────────────────────────────────
	describe('P0-11 flow 2 — data_limit:1 picker replace (component_portal.link_records)', () => {
		function build() {
			const door = new FakeSaveDoor('zzrelmv_portal');
			door.selection_limit = 1;
			const stored = door.seed({ section_tipo: 'zzrelmv10', section_id: '5' }, 11);
			const portal = make_portal({
				id: 'portal_instance',
				tipo: 'zzrelmv_portal',
				door,
				properties: { data_limit: 1 },
			});
			let refreshes = 0;
			const real_refresh = portal.refresh;
			portal.refresh = async (opts?: unknown) => {
				refreshes++;
				return real_refresh(opts);
			};
			const picked: Locator = { section_tipo: 'zzrelmv10', section_id: '9' };
			return { door, portal, stored, picked, refreshed: () => refreshes };
		}

		test('ACCEPTANCE: one save, removes THEN inserts, new value stored, nothing refused', async () => {
			const { door, portal, stored, picked, refreshed } = build();

			const outcome = await portal.link_records([picked], {
				enforce_client_data_limit: false,
				replace_entries: [stored],
			});

			expect(outcome.refused).toEqual([]);
			expect(outcome.linked).toHaveLength(1);
			// ONE save carried the whole replace, removes first.
			expect(door.batches).toHaveLength(1);
			expect((door.batches[0] as ChangedData).map((c) => c.action)).toEqual(['remove', 'insert']);
			expect((door.batches[0] as ChangedData)[0]?.id).toBe(11);
			// the new value is what the component now holds
			expect(door.items).toHaveLength(1);
			expect(door.items[0]?.locator.section_id).toBe('9');
			// and the view was refreshed — the mis-report regression returned before this.
			expect(refreshed()).toBeGreaterThan(0);
		});

		test('the removes-first ORDER is load-bearing: inserts-first destroys the value', async () => {
			// Not a test of the client — a test of the reason the client emits that order.
			// The same batch, reordered, against the same resulting-count selection cap.
			const door = new FakeSaveDoor('zzrelmv_portal');
			door.selection_limit = 1;
			door.seed({ section_tipo: 'zzrelmv10', section_id: '5' }, 11);

			door.apply([
				{ action: 'insert', id: null, value: { section_tipo: 'zzrelmv10', section_id: '9' } },
				{ action: 'remove', id: 11, value: null },
			]);

			// the insert was refused as over-cap (resulting count 2 > 1), the remove stood.
			expect(door.items).toHaveLength(0);
		});

		test('REFUSAL: reported as replace_failed, and THE PREVIOUS VALUE IS BACK', async () => {
			const { door, portal, stored, picked } = build();
			// the server refuses the picked term only
			door.refuse_insert = (locator) => locator.section_id === '9';

			const outcome = await portal.link_records([picked], {
				enforce_client_data_limit: false,
				replace_entries: [stored],
			});

			expect(outcome.linked).toEqual([]);
			expect(outcome.refused).toHaveLength(1);
			// never 'duplicate': what happened is a deletion, and it must be named as one.
			expect(outcome.refused[0]?.reason.startsWith('replace_failed')).toBe(true);
			expect(outcome.refused[0]?.reason).toContain('the previous value was restored');
			// THE CURATED RELATION IS STILL THERE (re-linked; a NEW item id, by design —
			// the client strips `id` so the server mints one it owns).
			expect(door.items).toHaveLength(1);
			expect(door.items[0]?.locator.section_id).toBe('5');
		});

		test('REFUSAL whose compensation also fails is reported as unrestorable, not silent', async () => {
			const { door, portal, stored, picked } = build();
			// nothing can be inserted any more — the old target became unreadable too.
			door.refuse_insert = () => true;

			const outcome = await portal.link_records([picked], {
				enforce_client_data_limit: false,
				replace_entries: [stored],
			});

			expect(outcome.linked).toEqual([]);
			expect(outcome.refused[0]?.reason).toContain('COULD NOT BE RESTORED');
			expect(door.items).toHaveLength(0);
		});

		test('a replace_entry without a usable id is refused BEFORE anything is written', async () => {
			for (const bad_id of [null, undefined, 0, '', 'x']) {
				const { door, portal, stored, picked } = build();
				const bad_entry = { ...stored, id: bad_id as number | string | null };

				const outcome = await portal.link_records([picked], {
					enforce_client_data_limit: false,
					replace_entries: [bad_entry],
				});

				expect(outcome.linked).toEqual([]);
				expect(outcome.refused.map((r) => r.reason)).toEqual(['replace_entry_without_id']);
				// ZERO saves: the guard fires before the wire, not after.
				expect(door.batches).toHaveLength(0);
				expect(door.items).toHaveLength(1);
			}
		});
	});

	describe('list and block headers (the real ui.js on a small DOM)', () => {
		/** a node with classes, children and a click */
		const make_node = () => {
			const classes = new Set<string>();
			const listeners: Record<string, (e: unknown) => unknown> = {};
			return {
				classes,
				title: '',
				setAttribute() {},
				appendChild() {},
				addEventListener: (type: string, fn: (e: unknown) => unknown) => {
					listeners[type] = fn;
				},
				click: () => listeners.click?.({ stopPropagation() {} }),
				set className(names: string) {
					for (const name of names.split(' ')) classes.add(name);
				},
				classList: {
					add: (...names: string[]) => {
						for (const name of names) classes.add(name);
					},
					remove: (...names: string[]) => {
						for (const name of names) classes.delete(name);
					},
					contains: (name: string) => classes.has(name),
				},
			};
		};
		type Node = ReturnType<typeof make_node>;
		let ui: {
			add_column_order_set: (self: unknown, column: unknown, header: unknown) => Node;
			collapse_toggle_track: (options: Record<string, unknown>) => boolean;
		};
		let data_manager: { get_local_db_data: (id: string, table: string) => Promise<unknown> };
		const saved_document = globals.document;
		beforeAll(async () => {
			const js = join(CLIENT_ROOT, 'dedalo/core/common/js');
			({ ui } = await import(join(js, 'ui.js')));
			({ data_manager } = await import(join(js, 'data_manager.js')));
			globals.document = { createElement: make_node };
		});
		afterAll(() => {
			globals.document = saved_document;
		});

		test('RDA-1408: the sort arrow shows the order the rows were read in, also when the sort is cancelled or refused', async () => {
			const path = (...tipos: string[]) =>
				tipos.map((component_tipo) => ({ section_tipo: 'zzrelmv1', component_tipo }));
			const columns = [
				{ tipo: 'zzrelmv21', sortable: true, path: path('zzrelmv21') },
				// a relation column is ordered by its target's component
				{ tipo: 'zzrelmv22', sortable: true, path: path('zzrelmv22', 'zzname') },
			];
			let accepts = true;
			const asked: string[] = [];
			const sqo = { order: [{ direction: 'ASC', path: path('zzrelmv21') }] };
			const self = {
				model: 'section',
				rqo: { sqo },
				request_config_object: { sqo: {} as Record<string, unknown> },
				navigate: async ({ callback }: { callback: () => Promise<void> }) => {
					const before = sqo.order;
					await callback();
					asked.push(sqo.order[0]?.direction ?? '');
					if (!accepts) sqo.order = before;
					return accepts;
				},
			};
			const header: { sort_nodes: Node[] } = { sort_nodes: [] };
			const nodes = columns.map((column) => ui.add_column_order_set(self, column, header));
			header.sort_nodes = nodes;
			const [a, b] = nodes as [Node, Node];
			const arrows = () =>
				nodes.map((el) => ['asc', 'desc'].filter((name) => el.classes.has(name)).join());
			expect(arrows()).toEqual(['asc', '']);

			await b.click();
			expect(arrows()).toEqual(['', 'desc']);
			await b.click();
			expect(arrows()).toEqual(['', 'asc']);

			accepts = false;
			await a.click();
			await b.click();
			await b.click();
			expect(arrows()).toEqual(['', 'asc']);
			// every refused click asked for the reverse of what the rows show
			expect(asked.slice(-2)).toEqual(['DESC', 'DESC']);
			expect(a.classes.has('loading')).toBe(false);
		});

		test('RDA-1408: a column ordered through a relation does not light the column of its last step', async () => {
			const step = (component_tipo: string) => ({ section_tipo: 'zzrelmv1', component_tipo });
			// a thesaurus list: its term, and its parent ordered by the parent's term
			const term = { tipo: 'zzrelmv21', sortable: true, path: [step('zzrelmv21')] };
			const parent = {
				tipo: 'zzrelmv22',
				sortable: true,
				path: [step('zzrelmv22'), step('zzrelmv21')],
			};
			const sqo = { order: [{ direction: 'ASC', path: parent.path }] };
			const self = {
				model: 'section',
				rqo: { sqo },
				request_config_object: { sqo: {} },
				navigate: async ({ callback }: { callback: () => Promise<void> }) => {
					await callback();
					return true;
				},
			};
			const header: { sort_nodes: Node[] } = { sort_nodes: [] };
			const nodes = [term, parent].map((el) => ui.add_column_order_set(self, el, header));
			header.sort_nodes = nodes;
			const arrows = () =>
				nodes.map((el) => ['asc', 'desc'].filter((name) => el.classes.has(name)).join());
			expect(arrows()).toEqual(['', 'asc']);
			await nodes[1]?.click();
			expect(arrows()).toEqual(['', 'desc']);
			// the term was not ordered: its first click is the default, not a reversal
			await nodes[0]?.click();
			expect(arrows()).toEqual(['desc', '']);
		});

		test('RDA-1359: a block opens in its default state when there is no local database, or its read fails', async () => {
			const real = data_manager.get_local_db_data;
			const real_error = console.error;
			console.error = () => {};
			const starts_hidden = async (stored: () => Promise<unknown>, default_state?: string) => {
				data_manager.get_local_db_data = stored;
				const container = make_node();
				if (default_state === 'closed') container.classes.add('hide');
				ui.collapse_toggle_track({
					toggler: make_node(),
					container,
					collapsed_id: 'zz_block',
					default_state,
				});
				await Bun.sleep(0);
				return container.classes.has('hide');
			};
			try {
				const unavailable = async () => false;
				const stalled = async () => {
					throw new Error('stalled');
				};
				expect(await starts_hidden(unavailable)).toBe(false);
				expect(await starts_hidden(stalled)).toBe(false);
				expect(await starts_hidden(unavailable, 'closed')).toBe(true);
				// controls: what the user stored still rules
				expect(await starts_hidden(async () => ({ id: 'zz_block', value: true }))).toBe(true);
				expect(await starts_hidden(async () => ({ id: 'zz_block', value: false }), 'closed')).toBe(
					false,
				);
			} finally {
				data_manager.get_local_db_data = real;
				console.error = real_error;
			}
		});
	});

	describe('media fields (the real components on a small DOM)', () => {
		type Av = {
			time_to_tc: (time: number) => string;
			tc_to_seconds: (tc: string) => number;
			set_playback_rate: (rate: string) => number | boolean;
		};
		let av: Av;
		beforeAll(async () => {
			av = (await import(join(CLIENT_ROOT, 'dedalo/core/component_av/js/component_av.js')))
				.component_av.prototype;
		});

		test('RDA-1316: a time code is the position, whatever day and time zone it is written in', () => {
			const zone = process.env.TZ;
			const cases: [number, string][] = [
				[0, '00:00:00.000'],
				[5.05, '00:00:05.050'],
				[59.9996, '00:01:00.000'],
				[739.878, '00:12:19.878'],
				[7500, '02:05:00.000'],
				[10_799, '02:59:59.000'],
				[46_800, '13:00:00.000'],
			];
			const days = [
				['Europe/Madrid', '2026-03-29T10:00:00Z'],
				['America/Santiago', '2026-09-06T10:00:00Z'],
			] as const;
			try {
				for (const [tz, now] of days) {
					process.env.TZ = tz;
					setSystemTime(new Date(now));
					for (const [seconds, tc] of cases) expect(av.time_to_tc(seconds)).toBe(tc);
				}
			} finally {
				setSystemTime();
				if (zone === undefined) process.env.TZ = '';
				else process.env.TZ = zone;
			}
			expect(av.tc_to_seconds(av.time_to_tc(739.878))).toBe(739.878);
		});

		test('RDA-1214: every step of the speed slider plays at the speed its label shows', () => {
			const video = { playbackRate: 1 };
			for (let step = 1; step <= 20; step++) {
				const shown = String(step / 10); // the range input's value
				expect(av.set_playback_rate.call({ ...av, video }, shown)).toBe(Number(shown));
				expect(video.playbackRate).toBe(Number(shown));
			}
		});

		test('RDA-1411: a reader sees the 3D viewer and no developer text; only a writer gets the upload click; print has the still', async () => {
			type El = Record<string, unknown> & { children: El[]; listeners: string[] };
			const viewport: (() => void)[] = [];
			const make = (tag: string): El => {
				const el: El = {
					tag,
					children: [],
					listeners: [],
					dataset: {},
					classList: { add() {}, remove() {}, contains: () => false },
					setAttribute() {},
					removeEventListener() {},
					addEventListener: (type: string) => void el.listeners.push(type),
					appendChild: (child: El) => void el.children.push(child),
					append: (...nodes: El[]) => void el.children.push(...nodes),
				};
				return Object.setPrototypeOf(el, FakeElement.prototype);
			};
			class FakeElement {}
			const saved = Object.fromEntries(
				[
					'document',
					'HTMLElement',
					'IntersectionObserver',
					'requestAnimationFrame',
					'page_globals',
				].map((name) => [name, globals[name]]),
			);
			Object.assign(globals, {
				HTMLElement: FakeElement,
				document: { createElement: make },
				requestAnimationFrame: (run: () => void) => run(),
				page_globals: { fallback_image: '/fallback.svg' },
				IntersectionObserver: class {
					constructor(run: (entries: unknown[], observer: unknown) => void) {
						viewport.push(() => run([{ isIntersecting: true }], this));
					}
					observe() {}
					disconnect() {}
				},
			});
			try {
				const { view_default_edit_3d } = await import(
					join(CLIENT_ROOT, 'dedalo/core/component_3d/js/view_default_edit_3d.js')
				);
				const cell = async (view: string, permissions: number, stored: boolean) => {
					viewport.length = 0;
					const files_info = [{ quality: 'web', file_exist: true, file_path: '/3d/web/a.glb' }];
					const self = {
						view,
						permissions,
						mode: 'edit',
						context: { features: { quality: 'web' } },
						// epoch 1 after render: the lazy build stops before three.js
						viewer_epoch: 0,
						events_tokens: [],
						tools: [],
						data: { entries: stored ? [{ files_info }] : [], posterframe_url: '/still.jpg' },
					};
					const content = await view_default_edit_3d.render(self, { render_level: 'content' });
					const viewer = viewport.length > 0;
					if (stored) self.viewer_epoch = 1;
					for (const enter of viewport) enter();
					const node: El = content[0];
					return {
						viewer,
						text: String(node.innerHTML ?? '') + String(node.textContent ?? ''),
						images: node.children.map((el) => el.src),
						upload: node.listeners.includes('mousedown'),
					};
				};
				const still = ['/still.jpg'];
				expect(await cell('default', 1, true)).toEqual({
					viewer: true,
					text: '',
					images: still,
					upload: false,
				});
				expect(await cell('line', 1, true)).toEqual({
					viewer: true,
					text: '',
					images: still,
					upload: false,
				});
				expect(await cell('print', 1, true)).toEqual({
					viewer: false,
					text: '',
					images: still,
					upload: false,
				});
				const fallback = ['/fallback.svg'];
				expect(await cell('default', 1, false)).toEqual({
					viewer: true,
					text: '',
					images: fallback,
					upload: false,
				});
				expect(await cell('default', 2, false)).toEqual({
					viewer: true,
					text: '',
					images: fallback,
					upload: true,
				});
				expect(await cell('print', 1, false)).toEqual({
					viewer: false,
					text: '',
					images: [],
					upload: false,
				});
			} finally {
				Object.assign(globals, saved);
			}
		});
	});

	describe('image vector editor (the real editor on a fake canvas)', () => {
		type Layer = { layer_id: number; name: string; visible: boolean; layer_data: unknown[] };
		type Any = Record<string, unknown>;
		const CORE = join(CLIENT_ROOT, 'dedalo/core');
		afterEach(async () => {
			const { reset_unsaved_data } = await import(join(CORE, 'common/js/events.js'));
			reset_unsaved_data();
		});
		/** the canvas library probes the browser while it loads; nothing here draws with it */
		const load_editor = async () => {
			const saved = { document: globals.document, SVGPathElement: globals.SVGPathElement };
			const createElement = () => ({ style: {} });
			globals.SVGPathElement = class {};
			globals.document = { createElement, createElementNS: createElement, documentElement: {} };
			try {
				return await import(join(CORE, 'component_image/js/vector_editor.js'));
			} finally {
				Object.assign(globals, saved);
			}
		};
		const make = async (layers: Pick<Layer, 'layer_id' | 'visible'>[]) => {
			const { vector_editor } = await load_editor();
			const stored = layers.map((el) => ({ ...el, name: `layer_${el.layer_id}`, layer_data: [] }));
			// the canvas: its layers by position, and the group opacity of each
			const groups: { name: string; opacity: number }[] = [{ name: 'Layer 1', opacity: 1 }];
			const group = (name: string) => groups.find((el) => el.name === name);
			const drawing = {
				current: '',
				all_layers: [],
				createLayer(name: string) {
					groups.push({ name, opacity: 1 });
					drawing.current = name;
					return {};
				},
				getCurrentLayer: () => ({}),
				getNumLayers: () => groups.length,
				getLayerName: (i: number) => groups[i]?.name ?? '',
				getLayerOpacity: (name: string) => group(name)?.opacity ?? 0,
				setLayerOpacity(name: string, opacity: number) {
					const found = group(name);
					if (found) found.opacity = opacity;
				},
				setCurrentLayer: (name: string) => {
					drawing.current = name;
				},
			};
			const undoMgr = {
				undoStack: [] as unknown[],
				undoStackPointer: 0,
				getUndoStackSize: () => undoMgr.undoStackPointer,
				undo: () => undoMgr.undoStackPointer--,
			};
			let selected: unknown[] = [];
			const stage = {
				undoMgr,
				getCurrentDrawing: () => drawing,
				renameCurrentLayer: (name: string) => {
					(groups[0] as { name: string }).name = name;
				},
				setCurrentLayer: drawing.setCurrentLayer,
				getSelectedElements: () => selected,
				getSvgString: () => groups.map((el) => `${el.name}:${el.opacity}`).join(' '),
				setColor() {},
				// (!) the library records it and reports nothing ('changed' comes from setColor only)
				setOpacity: (alpha: number) => record('opacity', alpha),
			};
			/** a user action on the canvas, as the library reports it */
			const record = (...command: unknown[]) => {
				undoMgr.undoStack.splice(undoMgr.undoStackPointer);
				undoMgr.undoStackPointer = undoMgr.undoStack.push(command);
			};
			const run = (...command: unknown[]) => {
				record(...command);
				editor.changed_handler();
			};
			const answers: Any[] = [];
			const component: Any = {
				id: 'zz_vector',
				ar_layers: [],
				data: { entries: [{ id: 1, lib_data: stored }] },
				get_lib_data: () => stored,
				vector_editor_tools: { classList: { contains: () => false } },
				change_value: async (sent: Any) => {
					saves.push(sent);
					return answers.shift() ?? { ok: true };
				},
			};
			const saves: Any[] = [];
			const editor = Object.assign(new vector_editor(), {
				stage,
				image_definition: {},
				component,
				sync_layer_descriptors() {},
			});
			editor.load_data(component);
			editor._saved_mark = editor.canvas_mark();
			const shown = () => groups.map((el) => el.opacity);
			const saved_svg = () => {
				const [item] = (saves.at(-1) as { changed_data: { value: Any }[] }).changed_data;
				return item?.value.svg_file_data;
			};
			return {
				editor,
				component,
				stored,
				groups,
				drawing,
				shown,
				run,
				saved_svg,
				answers,
				select: (...nodes: unknown[]) => {
					selected = nodes;
				},
			};
		};

		test('RDA-1072: the eye hides its own layer when the ids are not the positions', async () => {
			const seen = [];
			for (const last of [[2, 3], [2]]) {
				const ids = [0, ...last].map((layer_id) => ({ layer_id, visible: true }));
				const { editor, component, stored, shown } = await make(ids);
				editor.toggle_layer(component, stored[1]);
				seen.push(shown());
				editor.toggle_layer(component, stored[1]);
				expect(shown().every((opacity) => opacity === 1)).toBe(true);
			}
			expect(seen).toEqual([
				[1, 0, 1],
				[1, 0],
			]);
		});

		test('RDA-1410: a layer stored hidden opens hidden, is not the drawing target, and stays out of the next save', async () => {
			const vector = await make([
				{ layer_id: 0, visible: true },
				{ layer_id: 1, visible: true },
				{ layer_id: 2, visible: false },
			]);
			expect(vector.shown()).toEqual([1, 1, 0]);
			expect(vector.drawing.current).toBe('layer_1');
			await vector.editor.save_data(vector.component);
			expect(vector.saved_svg()).toBe('layer_0:1 layer_1:1 layer_2:0');
			// the first click shows it
			vector.editor.toggle_layer(vector.component, vector.stored[2]);
			expect(vector.shown()).toEqual([1, 1, 1]);
			// a hidden raster is dimmed
			expect((await make([{ layer_id: 0, visible: false }])).shown()).toEqual([0.5]);
		});

		test('RDA-1448: a draw mark shows one layer on screen; the save writes every visible one', async () => {
			const vector = await make([0, 1, 2].map((layer_id) => ({ layer_id, visible: true })));
			vector.editor.activate_layer(1, vector.component);
			expect(vector.shown()).toEqual([1, 1, 0]);
			await vector.editor.save_data(vector.component);
			expect(vector.saved_svg()).toBe('layer_0:1 layer_1:1 layer_2:1');
			expect(vector.shown()).toEqual([1, 1, 0]);
			// one click on the eye of the layer put aside brings it back
			vector.editor.toggle_layer(vector.component, vector.stored[2]);
			expect(vector.shown()).toEqual([1, 1, 1]);
		});

		test('RDA-1448: what is drawn on a layer stored hidden that a draw mark shows is saved visible; a look changes nothing', async () => {
			const vector = await make([
				{ layer_id: 0, visible: true },
				{ layer_id: 1, visible: false },
				{ layer_id: 2, visible: true },
			]);
			vector.editor.activate_layer(1, vector.component);
			expect(vector.shown()).toEqual([1, 1, 0]);
			await vector.editor.save_data(vector.component);
			expect(vector.saved_svg()).toBe('layer_0:1 layer_1:0 layer_2:1');
			vector.run('insert', 'rect');
			await vector.editor.save_data(vector.component);
			expect(vector.saved_svg()).toBe('layer_0:1 layer_1:1 layer_2:1');
			// hidden again by its eye: a drawing on another layer leaves it so
			vector.editor.toggle_layer(vector.component, vector.stored[1]);
			vector.run('insert', 'rect');
			await vector.editor.save_data(vector.component);
			expect(vector.saved_svg()).toBe('layer_0:1 layer_1:0 layer_2:1');
		});

		test('RDA-1447: clicking a shape is not a step of the undo history; a colour the user picks is', async () => {
			const { editor, component } = await make([{ layer_id: 0, visible: true }]);
			const { get_unsaved_instances } = await import(join(CORE, 'common/js/events.js'));
			const iro = await import(join(REPO_ROOT, 'node_modules/@jaames/iro/dist/iro.min.js'));
			const color = new iro.default.Color('#ff0000', (picked: unknown) =>
				editor.color_selected(picked),
			);
			editor.button_color_picker = { style: {} };
			editor.color_picker = { color };
			const shape = { nodeName: 'rect', fill: '#00ff00', opacity: '0.3' } as Record<string, string>;
			editor.selected_changed(null, [
				Object.assign(shape, { getAttribute: (name: string) => shape[name] }),
			]);
			expect(editor.stage.undoMgr.undoStack).toEqual([]);
			expect(get_unsaved_instances()).not.toContain(component);
			expect(editor.button_color_picker.style).toEqual({
				backgroundColor: '#00ff00',
				opacity: 0.3,
			});
			color.alpha = 0.8;
			expect(editor.stage.undoMgr.undoStack).toEqual([['opacity', 0.8]]);
			expect(get_unsaved_instances()).toContain(component);
		});

		test('RDA-1405: a copy is the canvas’ only when a shape is selected on it, its tools are open and no text is selected', async () => {
			const { editor, component, select } = await make([{ layer_id: 0, visible: true }]);
			const real_selection = globals.getSelection;
			let text = '';
			globals.getSelection = () => ({ toString: () => text });
			const copy = (target: unknown) => {
				const taken: string[] = [];
				editor.copy_handler({
					target,
					clipboardData: { setData: (_type: string, value: string) => taken.push(value) },
					preventDefault: () => taken.push('prevented'),
				});
				return taken;
			};
			const body = { nodeName: 'BODY' };
			try {
				expect(copy(body)).toEqual([]);
				select({});
				expect(copy(body)).toEqual(['layer_0:1', 'prevented']);
				expect(copy({ nodeName: 'INPUT' })).toEqual([]);
				expect(copy({ nodeName: 'DIV', isContentEditable: true })).toEqual([]);
				text = 'a title';
				expect(copy(body)).toEqual([]);
				text = '';
				component.vector_editor_tools = { classList: { contains: () => true } };
				expect(copy(body)).toEqual([]);
			} finally {
				globals.getSelection = real_selection;
			}
		});

		test('RDA-1407: a drawing is unsaved until its own save is answered, and what is drawn meanwhile still is', async () => {
			const { get_unsaved_instances } = await import(join(CORE, 'common/js/events.js'));
			const vector = await make([0, 1].map((layer_id) => ({ layer_id, visible: true })));
			const { editor, component, run, answers } = vector;
			const unsaved = () => get_unsaved_instances().includes(component);
			const save = () => editor.save_data(component);
			expect(unsaved()).toBe(false);
			editor.activate_layer(1, component);
			expect(unsaved()).toBe(false);
			run('draw');
			expect(unsaved()).toBe(true);
			editor.undo();
			expect(unsaved()).toBe(false);
			run('draw');
			answers.push({ ok: false, error: {} });
			await save();
			expect(unsaved()).toBe(true);
			const saving = save();
			run('draw again');
			await saving;
			expect(unsaved()).toBe(true);
			await save();
			expect(unsaved()).toBe(false);
			// what the canvas history does not hold: names, colours, visibility
			editor.toggle_layer(component, vector.stored[1]);
			expect(unsaved()).toBe(true);
			// a refused save that the unsaved-data sweep sends again: its answer comes as an event
			const { event_manager } = await import(join(CORE, 'common/js/event_manager.js'));
			const { create_scope } = await import(join(CORE, 'common/js/lifecycle.js'));
			editor.scope = create_scope({ label: 'vector_editor', event_manager });
			component.id_base = 'zz_vector_base';
			editor.watch_saves(component);
			answers.push({ ok: false, error: {} });
			await save();
			expect(unsaved()).toBe(true);
			const answered = { api_response: { ok: true } };
			event_manager.publish('save_zz_vector_base', { ...answered, instance: {} });
			expect(unsaved()).toBe(true);
			event_manager.publish('save_zz_vector_base', { ...answered, instance: component });
			expect(unsaved()).toBe(false);
			// the editor is gone, and its drawing with it
			run('draw');
			expect(unsaved()).toBe(true);
			editor.destroy();
			expect(unsaved()).toBe(false);
		});
	});

	describe('geolocation and its neighbours (the real components, no map drawn)', () => {
		type Place = { section_tipo: string; section_id: number | string };
		type Change = Record<string, unknown>;
		const CORE = join(CLIENT_ROOT, 'dedalo/core');

		test('RDA-1554: only an event that puts a place in is a pick, on the first event and on every later one', async () => {
			const { component_geolocation } = await import(
				join(CORE, 'component_geolocation/js/component_geolocation.js')
			);
			const { ui } = await import(join(CORE, 'common/js/ui.js'));
			const place = (id: number | string): Place => ({ section_tipo: 'zzrelmv24', section_id: id });
			const real_confirm = ui.confirm;
			let asked = 0;
			ui.confirm = async () => {
				asked += 1;
				return false; // Keep
			};
			const instance = () => ({
				...component_geolocation.prototype,
				data: { entries: [{ id: 1, lat: 41, lon: 2, zoom: 7 }] },
				current_value: [{ id: 1, lat: 41, lon: 2, zoom: 7 }],
			});
			const tell = async (self: unknown, page: Place[], changed_data?: Change[]) => {
				const before = asked;
				await component_geolocation.prototype.map_update_coordinates.call(self, {
					changed_data,
					caller: {
						request_config_object: {},
						data: { entries: page },
						datum: {
							data: page.map((el) => ({
								tipo: 'hierarchy31',
								...el,
								entries: [{ id: 1, lat: Number(el.section_id), lon: 1, zoom: 5 }],
							})),
						},
					},
				});
				return asked - before;
			};
			const insert = (el: Place) => [{ action: 'insert', id: null, value: { ...el } }];
			const page_1 = [place(1), place(2)];
			const page_2 = [place(3), place(4)];
			try {
				const self = instance();
				expect(await tell(self, page_1)).toBe(0);
				// page 2 is shown, then a refresh, a removal and a reorder there
				expect(await tell(self, page_2)).toBe(0);
				expect(await tell(self, page_1)).toBe(0);
				expect(await tell(self, page_2, [{ action: 'remove', id: 9, value: null }])).toBe(0);
				expect(await tell(self, page_2, [{ action: 'sort_data' }])).toBe(0);
				// controls: a pick, whatever its position and the form of its id
				expect(await tell(self, [...page_2, place(5)], insert(place('5')))).toBe(1);
				expect(await tell(self, [place(6), place(4)], insert(place(6)))).toBe(1);
				// a select says 'update' with the new value
				expect(await tell(self, [place(7)], [{ action: 'update', id: 1, value: place(7) }])).toBe(
					1,
				);
				// a pick that is not on the shown page: nobody picked the page's last place
				expect(await tell(self, page_1, insert(place(8)))).toBe(0);
				// a record created by the caller; asked once about the same place
				const created = [{ action: 'add_new_element', id: null, value: 'zzrelmv24' }];
				expect(await tell(self, [place(9)], created)).toBe(1);
				expect(await tell(self, [place(9)], created)).toBe(0);
				// taken out and picked again: a new pick
				expect(await tell(self, page_1, [{ action: 'remove', id: 9, value: null }])).toBe(0);
				expect(await tell(self, [place(9)], insert(place(9)))).toBe(1);
				// … also when it was the only one: the caller was left empty
				expect(await tell(self, [], [{ action: 'remove', id: 9, value: null }])).toBe(0);
				expect(await tell(self, [place(9)], insert(place(9)))).toBe(1);
			} finally {
				ui.confirm = real_confirm;
			}
		});

		test('RDA-1124: Reload drops what was drawn from the save queue and from the map', async () => {
			const { component_geolocation } = await import(
				join(CORE, 'component_geolocation/js/component_geolocation.js')
			);
			const { get_unsaved_instances, register_unsaved_instance } = await import(
				join(CORE, 'common/js/events.js')
			);
			type Layer = { layer_id: number; layer_data: string };
			for (const stored of [
				{ id: 1, lat: 41, lib_data: [{ layer_id: 1, layer_data: 'stored shapes' }] },
				null,
			]) {
				const controls = new Set<unknown>();
				const loaded: string[] = [];
				const drawn = {
					id: 1,
					lib_data: [{ layer_id: 1, layer_data: 'stored shapes and a new one' }],
				};
				const queued = { action: 'update', id: 1, value: drawn };
				/** geoman ends the edition of a shape taken off the map, and reports it as an edit */
				const group = (layer_id: number) => {
					const made = {
						toGeoJSON: () => ({}),
						eachLayer() {},
						remove: () => map.update_draw_data(layer_id),
					};
					controls.add(made);
					return made;
				};
				const map = {
					...component_geolocation.prototype,
					data: { entries: stored ? [stored] : [], changed_data: [queued] },
					current_value: [drawn],
					is_data_changed: true,
					active_layer_id: 1,
					ar_layer_loaded: drawn.lib_data,
					FeatureGroup: { 1: group(1), 2: group(2) } as Record<number, unknown>,
					map: { getContainer: () => ({ dataset: { key: '0' } }) },
					node: { classList: { contains: () => true, remove() {}, toggle() {} } },
					db_data: { entries: stored ? [structuredClone(stored)] : [] },
					layer_control: { removeLayer: (el: unknown) => controls.delete(el) },
					load_layer(layer: Layer) {
						map.FeatureGroup[layer.layer_id] = group(layer.layer_id);
						loaded.push(String(layer.layer_data));
					},
				};
				register_unsaved_instance(map);
				map.discard_edit(0);
				expect(map.data.changed_data).toEqual([]);
				expect(get_unsaved_instances()).not.toContain(map);
				expect(map.is_data_changed).toBe(false);
				expect(map.current_value[0]).toEqual(stored ?? undefined);
				// one layer, the stored one or an empty one to draw in, and no other left to draw in
				expect(loaded).toEqual([stored ? 'stored shapes' : '']);
				expect(Object.keys(map.FeatureGroup)).toEqual(['1']);
				expect(controls.size).toBe(1);
				// what is drawn next does not reach the stored entry
				expect(map.ar_layer_loaded).not.toBe(stored?.lib_data);
			}
		});

		test('RDA-1406: a new geo tag never gets the shapes of a tag removed before it; an undo still does', async () => {
			const { component_geolocation } = await import(
				join(CORE, 'component_geolocation/js/component_geolocation.js')
			);
			const { component_text_area } = await import(
				join(CORE, 'component_text_area/js/component_text_area.js')
			);
			type Layer = { layer_id: number; layer_data: unknown };
			const layer = (layer_id: number): Layer => ({
				layer_id,
				layer_data: `shapes of ${layer_id}`,
			});
			const group = () => ({ remove() {}, clearLayers() {} });
			const map = {
				...component_geolocation.prototype,
				ar_layer_loaded: [layer(1), layer(2), layer(3)],
				ar_data_buffer: [],
				FeatureGroup: { 1: group(), 2: group(), 3: group() } as Record<number, unknown>,
				load_layer(added: Layer) {
					map.FeatureGroup[added.layer_id] = group();
				},
				get_entry_buffer: () => ({}),
				build_changed_data_item: () => ({}),
				change_value: async () => true,
			};
			// the editor: its text is the list of its geo tags
			let tags = [1, 2, 3];
			const text = {
				...component_text_area.prototype,
				id_base: 'zz_geo_text',
			};
			const editor_says = (action: string, tag_id: number) =>
				text.change_data_handler([{ action, tag_id: String(tag_id), type: 'geo' }]);
			const editor = {
				get_last_tag_id: () => Math.max(0, ...tags),
				set_content(tag: { tag_id: string | number }) {
					tags.push(Number(tag.tag_id));
					editor_says('insert', Number(tag.tag_id));
					return true;
				},
			};
			const remove = (tag_id: number) => {
				tags = tags.filter((id) => id !== tag_id);
				editor_says('remove', tag_id);
			};
			const token = event_manager.subscribe(
				'editor_tag_geo_change_zz_geo_text',
				(change: unknown) => map.layer_data_change(change),
			);
			const shapes = () => map.ar_layer_loaded.map((el: Layer) => el.layer_data);
			try {
				remove(3);
				text.create_geo_tag({ text_editor: editor });
				expect(shapes()).toEqual(['shapes of 1', 'shapes of 2', []]);
				// undo of the removal: the tag comes back with its shapes
				tags.push(3);
				editor_says('insert', 3);
				expect(shapes()).toEqual(['shapes of 1', 'shapes of 2', [], 'shapes of 3']);
				expect(new Set(tags).size).toBe(tags.length);
			} finally {
				event_manager.unsubscribe(token);
			}
		});

		test('RDA-1379: a text that is not a list of record ids is never saved as an allow-list', async () => {
			const { component_filter_records } = await import(
				join(CORE, 'component_filter_records/js/component_filter_records.js')
			);
			const saved: unknown[] = [];
			const self = {
				...component_filter_records.prototype,
				mode: 'edit',
				data: { entries: [{ id: 1, tipo: 'zzrelmv23', value: [12, 15] }] },
				change_value: async ({ changed_data }: { changed_data: Change[] }) => {
					const [{ action, value }] = changed_data as [Change];
					saved.push(action === 'remove' ? 'remove' : (value as Change).value);
				},
			};
			const type = async (value: string) => {
				saved.length = 0;
				const attributes = new Set<string>();
				const input_node = {
					value,
					classList: { add() {}, remove() {}, contains: () => false },
					matches: () => true,
					closest: () => null,
					querySelector: () => null,
					focus() {},
					setAttribute: (name: string) => attributes.add(name),
					hasAttribute: (name: string) => attributes.has(name),
					removeAttribute: (name: string) => attributes.delete(name),
				};
				await self.change_handler({ value, tipo: 'zzrelmv23', row: 0, input_node });
				return {
					saved: [...saved],
					text: input_node.value,
					refused: attributes.has('aria-invalid'),
				};
			};
			for (const text of [
				'#12,#15',
				'test12, test15',
				'n12',
				' ',
				',',
				'12,#15',
				'1-5',
				'0',
				'-3',
				'1.5',
			]) {
				expect(await type(text)).toEqual({ saved: [], text, refused: true });
			}
			expect(await type('12, 40,12,')).toEqual({
				saved: [[12, 40]],
				text: '12,40',
				refused: false,
			});
			// emptying the row is how a restriction is lifted
			expect(await type('')).toEqual({ saved: ['remove'], text: '', refused: false });
		});

		test('RDA-1319: every way of leaving a field releases its lock; moving on within the record does not', async () => {
			const { page } = await import(join(CORE, 'page/js/page.js'));
			const { data_manager } = await import(join(CORE, 'common/js/data_manager.js'));
			const { ui } = await import(join(CORE, 'common/js/ui.js'));
			const { deactivate_components, run_escape_ladder } = await import(
				join(CORE, 'component_common/js/component_common.js')
			);
			const names = ['document', 'page_globals', 'DEDALO_LOCK_COMPONENTS', 'requestIdleCallback'];
			const saved = Object.fromEntries(names.map((name) => [name, globals[name]]));
			const real_request = data_manager.request;
			const real_delete = data_manager.delete_local_db_data;
			const released: unknown[] = [];
			data_manager.delete_local_db_data = async () => true;
			data_manager.request = async ({ body }: { body: { action: string; options: Change } }) => {
				const { action, component_tipo, section_id } = body.options;
				released.push([body.action, action, component_tipo, section_id]);
				return { ok: true, data: null };
			};
			const page_globals: Record<string, unknown> = {};
			Object.assign(globals, {
				page_globals,
				DEDALO_LOCK_COMPONENTS: true,
				document: {
					activeElement: null,
					querySelector: () => null,
					getElementById: () => ({}),
				},
				requestIdleCallback: (run: () => void) => setTimeout(run, 0),
			});
			// the subscription under test is the page's OWN: its real init makes it
			const booted = new page();
			booted.add_events = () => {};
			await booted.init({ context: [], menu_data: null });
			const field = (extra: Change = {}) => ({
				id: 'zz_lock_a',
				tipo: 'zzrelmv21',
				section_tipo: 'zzrelmv1',
				section_id: 12,
				mode: 'edit',
				model: 'component_input_text',
				permissions: 2,
				active: true,
				...extra,
			});
			const leave = async (left: Change, how: () => unknown, next?: Change) => {
				released.length = 0;
				page_globals.component_active = left;
				await how();
				if (next) page_globals.component_active = next;
				await Bun.sleep(5);
				return [...released];
			};
			const click = () =>
				deactivate_components({ stopPropagation() {}, target: { parentElement: {} } });
			const release = [['update_lock_components_state', 'blur', 'zzrelmv21', 12]];
			try {
				expect(await leave(field(), () => run_escape_ladder())).toEqual(release);
				expect(await leave(field(), click)).toEqual(release);
				const tabbed = field();
				expect(await leave(tabbed, () => ui.component.deactivate(tabbed))).toEqual(release);
				// the next field of the record takes the lock over; one of another record does not
				const next = field({ id: 'zz_lock_b', tipo: 'zzrelmv22', section_id: '12' });
				expect(await leave(field(), click, next)).toEqual([]);
				expect(await leave(field(), click, { ...next, section_id: 13 })).toEqual(release);
				// a read-only next field asks for no lock
				expect(await leave(field(), click, { ...next, permissions: 1 })).toEqual(release);
				// a field that never took one releases none
				expect(await leave(field({ permissions: 1 }), click)).toEqual([]);
			} finally {
				for (const token of booted.events_tokens) event_manager.unsubscribe(token);
				Reflect.deleteProperty(globals, 'dd_page');
				data_manager.request = real_request;
				data_manager.delete_local_db_data = real_delete;
				Object.assign(globals, saved);
			}
		});
	});

	// THE PAGE AND ITS OWN SECTION: keys, browser history, and which record a position opens.
	describe('page navigation', () => {
		// biome-ignore lint/suspicious/noExplicitAny: untyped client modules
		type Any = any;
		const core = join(CLIENT_ROOT, 'dedalo/core');
		const HERE = 'https://zz.test/dedalo/core/page/';
		const TIPO = 'zzrelmv1';
		let page_module: Any;
		let section_module: Any;
		let data_manager: Any;
		let saved: Record<string, unknown> = {};
		let real: Record<string, unknown> = {};
		let store: Map<string, Any>;
		let browser: Any;
		let answer: (body: Any) => unknown;
		const DOORS = ['request', 'get_local_db_data', 'set_local_db_data', 'delete_local_db_data'];
		const NAMES = [
			'document',
			'page_globals',
			'history',
			'location',
			'addEventListener',
			'fetch',
			'confirm',
			'unsaved_data',
			'setInterval',
			'requestIdleCallback',
			'DEDALO_ENVIRONMENT',
			'DEDALO_LOCK_COMPONENTS',
			'dd_page',
		];

		/** the browser's own rules: Back moves the address first, then tells the page */
		const make_browser = (search: string) => {
			const entries: Any[] = [{ state: null, url: `${HERE}${search}` }];
			let at = 0;
			const listeners: Record<string, (event: Any) => void> = {};
			const resolve_url = (url: string) => new URL(url, entries[at].url).href;
			return {
				entries,
				listeners,
				history: {
					get state() {
						return entries[at].state;
					},
					pushState(state: unknown, _title: string, url: string) {
						const entry = { state: structuredClone(state), url: resolve_url(url) };
						entries.splice(at + 1, entries.length, entry);
						at += 1;
					},
					replaceState(state: unknown, _title: string, url: string) {
						entries[at] = { state: structuredClone(state), url: resolve_url(url) };
					},
				},
				location: {
					get href() {
						return entries[at].url;
					},
					get search() {
						return new URL(entries[at].url).search;
					},
				},
				back() {
					at -= 1;
					listeners.popstate?.({ state: entries[at].state });
				},
			};
		};

		beforeEach(async () => {
			page_module = await import(join(core, 'page/js/page.js'));
			section_module = await import(join(core, 'section/js/section.js'));
			({ data_manager } = await import(join(core, 'common/js/data_manager.js')));
			saved = Object.fromEntries(NAMES.map((name) => [name, globals[name]]));
			real = Object.fromEntries(DOORS.map((name) => [name, data_manager[name]]));
			browser = make_browser(`?tipo=${TIPO}&mode=list`);
			store = new Map();
			const node = () => ({
				classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
				style: { setProperty() {} },
				dataset: {},
				setAttribute() {},
				appendChild() {},
				append() {},
				addEventListener() {},
				querySelector: () => null,
			});
			Object.assign(globals, {
				document: {
					title: '',
					body: node(),
					head: node(),
					documentElement: node(),
					activeElement: null,
					createElement: node,
					querySelector: () => null,
					getElementById: () => node(),
					addEventListener: (type: string, fn: (event: Any) => void) => {
						browser.listeners[type] = fn;
					},
				},
				addEventListener: (type: string, fn: (event: Any) => void) => {
					browser.listeners[type] = fn;
				},
				page_globals: { is_logged: true, user_id: 1, stream_readers: [] },
				history: browser.history,
				fetch: async () => new Response('{}'),
				unsaved_data: false,
				setInterval: () => 0,
				requestIdleCallback: (run: () => void) => setTimeout(run, 0),
				DEDALO_ENVIRONMENT: true,
				DEDALO_LOCK_COMPONENTS: false,
			});
			Object.defineProperty(globals, 'location', { value: browser.location, configurable: true });
			data_manager.request = async ({ body }: Any) => answer(structuredClone(body));
			data_manager.get_local_db_data = async (id: string) => store.get(id);
			data_manager.set_local_db_data = async (row: Any) => {
				store.set(row.id, structuredClone(row));
			};
		});
		afterEach(() => {
			Object.assign(data_manager, real);
			Object.defineProperty(globals, 'location', {
				value: saved.location,
				configurable: true,
				writable: true,
			});
			for (const name of NAMES.filter((el) => el !== 'location')) {
				if (saved[name] === undefined) Reflect.deleteProperty(globals, name);
				else globals[name] = saved[name];
			}
		});

		test('RDA-1109, 1186, 1413, 1450: a key pressed in a control is not a page shortcut', async () => {
			const turned: string[] = [];
			const toggled: unknown[] = [];
			const panel = {
				model: 'section',
				id: 'zz_list',
				mode: 'list',
				paginator: {
					navigate_to_next_page: () => turned.push('next'),
					navigate_to_previous_page: () => turned.push('previous'),
				},
				filter: { node: { contains: (el: Any) => el.in_panel === true } },
			};
			page_module.page.prototype.add_events.call({ ar_instances: [panel] });
			const token = event_manager.subscribe('toggle_search_panel_zz_list', (el) =>
				toggled.push(el),
			);
			/** `nodeName` pressed: the page listens at the document, a shadow tree included */
			const press = (key: string, target: Any = {}, event: Any = {}) => {
				turned.length = toggled.length = 0;
				const el = { closest: () => null, ...target };
				browser.listeners.keydown({
					key,
					target: { nodeName: 'DIV' },
					composedPath: () => [el],
					...event,
				});
				return [...turned, ...toggled.map(() => 'panel')];
			};
			const shift = { shiftKey: true };
			const editable = [
				{ nodeName: 'INPUT' },
				{ nodeName: 'TEXTAREA' },
				{ nodeName: 'SELECT' },
				{ nodeName: 'DIV', isContentEditable: true },
			];
			const button = { nodeName: 'SPAN', closest: (query: string) => /button/.test(query) };
			try {
				expect(press('ArrowRight', { nodeName: 'BODY' }, shift)).toEqual(['next']);
				expect(press('ArrowLeft', { nodeName: 'BODY' }, shift)).toEqual(['previous']);
				expect(press('ArrowRight', { nodeName: 'BODY' })).toEqual([]);
				expect(press('Enter', { nodeName: 'BODY' })).toEqual(['panel']);
				expect(press('Enter', { nodeName: 'INPUT', in_panel: true })).toEqual(['panel']);
				for (const target of editable) {
					expect(press('ArrowRight', target, shift)).toEqual([]);
					expect(press('ArrowLeft', target, shift)).toEqual([]);
				}
				for (const target of [button, { nodeName: 'INPUT' }, editable[3]]) {
					expect(press('Enter', target)).toEqual([]);
				}
				expect(press('Enter', { nodeName: 'BODY' }, { defaultPrevented: true })).toEqual([]);
			} finally {
				event_manager.unsubscribe(token);
			}
		});

		test('RDA-1266: Back to the first page opens it; a refused Back leaves the address on the view shown', async () => {
			const first = { model: 'section', tipo: TIPO, mode: 'list', section_tipo: TIPO };
			answer = ({ action }) => ({
				ok: true,
				data:
					action === 'start' ? { context: [{ model: 'menu', tipo: 'zzrelmv23' }, first] } : null,
				environment: { result: { page_globals: {} } },
			});
			const booted = new page_module.page();
			await booted.init({ context: null, menu_data: null });
			const opened: Any[] = [];
			const token = event_manager.subscribe('user_navigation', (el) => opened.push(el));
			try {
				await booted.build(true);
				const { push_browser_history } = await import(join(core, 'common/js/common.js'));
				push_browser_history({ source: { ...first, mode: 'edit' }, sqo: null, url: '?id=7' });
				const shown = browser.location.href;
				// another navigation is running: the page stays where it is
				booted.navigation_in_progress = true;
				browser.back();
				await Bun.sleep(5);
				expect(opened.map((el) => el.source)).toEqual([first]);
				expect(browser.location.href).toBe(shown);
				expect(browser.history.state.user_navigation_options.source.mode).toBe('edit');
				browser.back();
				expect(browser.location.search).toBe(`?tipo=${TIPO}&mode=list`);
			} finally {
				event_manager.unsubscribe(token);
				for (const el of booted.events_tokens) event_manager.unsubscribe(el);
			}
		});

		/** a found set of `ids` behind the read, count and start doors */
		const serve = (ids: () => number[], asked: Any[] = []) => {
			answer = (body) => {
				asked.push(body);
				if (body.action === 'count') return { ok: true, data: { total: ids().length } };
				if (body.action === 'start') {
					const id = Number(body.options.search_obj.id);
					const offset = ids().indexOf(id);
					const placed = {
						section_id_selected: id,
						request_config: [{ api_engine: 'dedalo', type: 'main', sqo: { limit: 1, offset } }],
					};
					return {
						ok: true,
						data: {
							context: [
								{ model: 'section', tipo: TIPO, ...(offset < 0 ? { section_id: id } : placed) },
							],
						},
					};
				}
				const { offset, limit, filter_by_locators: pins } = body.sqo;
				const rows = pins?.length
					? ids().filter((id) => id === Number(pins[0].section_id))
					: ids().slice(offset ?? 0, (offset ?? 0) + (limit ?? 10));
				return {
					ok: true,
					data: {
						context: [
							{ model: 'section', tipo: TIPO, mode: body.source.mode, sqo_session: body.sqo },
						],
						data: [
							{
								tipo: TIPO,
								typo: 'sections',
								entries: rows.map((section_id) => ({ section_tipo: TIPO, section_id })),
							},
						],
					},
				};
			};
			return asked;
		};
		const open_section = async (mode: string, sqo: Any, extra: Any = {}) => {
			const self = new section_module.section();
			await self.init({
				model: 'section',
				tipo: TIPO,
				section_tipo: TIPO,
				mode,
				lang: 'lg-eng',
				filter: false,
				inspector: false,
				paginator: false,
				caller: { model: 'page', id: 'zz_page' },
				request_config: [
					{ api_engine: 'dedalo', type: 'main', sqo: { section_tipo: [TIPO], ...sqo } },
				],
				...extra,
			});
			await self.build(true);
			for (const token of self.events_tokens) event_manager.unsubscribe(token);
			return self;
		};

		test('RDA-1317: a record opened by its position is the record that was clicked', async () => {
			let ids = [5, 99, 100, 101];
			const asked = serve(() => ids);
			const click = { limit: 1, offset: 2, filter: { $and: [{ q: 'x', path: [] }] } };
			const open = () => open_section('edit', click, { asked_section_id: 100 });
			expect((await open()).section_id).toBe(100);
			expect(asked.map((body) => body.action)).toEqual(['read']);
			// a colleague deletes a lower record: found again at its new position, still paging
			ids = [99, 100, 101];
			const moved = await open();
			expect([moved.section_id, moved.rqo.sqo.offset]).toEqual([100, 1]);
			expect(moved.rqo.sqo.filter_by_locators).toEqual([]);
			moved.rqo.sqo.offset = 2;
			await moved.build(true);
			expect(moved.section_id).toBe(101);
			// it left the set: alone, never a neighbour, and no filter beside the pin
			ids = [99, 101];
			const gone = await open();
			expect(gone.section_id).toBe(null);
			expect(gone.rqo.sqo.filter_by_locators).toEqual([{ section_tipo: TIPO, section_id: 100 }]);
			expect(gone.rqo.sqo.filter).toBeUndefined();
			// the page hands the clicked id over
			const element = await page_module.instantiate_page_element(
				{ id: 'zz_page', model: 'page' },
				{ model: 'section', tipo: TIPO, mode: 'edit', lang: 'lg-eng', section_id_selected: 100 },
			);
			expect(element.asked_section_id).toBe(100);
			await element.destroy(true, true, false);
		});

		test('RDA-1318: a position past the end opens the last page there is, and stores that one', async () => {
			let ids = Array.from({ length: 21 }, (_, at) => at + 1);
			serve(() => ids);
			const list = await open_section('list', { limit: 10, offset: 20 });
			expect(list.data.entries.length).toBe(1);
			ids = ids.slice(0, 20);
			list.total = 21;
			await list.build(true);
			expect(list.data.entries.length).toBe(10);
			expect(list.rqo.sqo.offset).toBe(10);
			expect(store.get(`${TIPO}_list`).value).toEqual({ limit: 10, offset: 10 });
			store.set(`${TIPO}_list`, { value: { limit: 10, offset: 500 } });
			expect((await open_section('list', {})).data.entries.length).toBe(10);
			ids = [];
			const empty = await open_section('list', { limit: 10, offset: 20 });
			expect(empty.rqo.sqo.offset).toBe(0);
		});

		test('RDA-1266: the entry on show carries the search and the record it shows', async () => {
			serve(() => [7, 8, 9]);
			const state = { source: { tipo: TIPO, mode: 'edit', section_id_selected: 7 }, sqo: null };
			browser.history.replaceState({ user_navigation_options: state }, '', '');
			const self = await open_section('edit', { limit: 1, offset: 1 });
			const entry = () => browser.history.state.user_navigation_options;
			expect(entry().sqo.offset).toBe(1);
			expect(entry().source.section_id_selected).toBe(8);
			// an entry is about to be pushed: this one is still the view being left
			self.pushes_entry = true;
			self.rqo.sqo.offset = 2;
			await self.build(true);
			expect(entry().sqo.offset).toBe(1);
		});

		test('RDA-1268: a record created from the edit view keeps the page size of the list', async () => {
			const self = {
				model: 'section',
				tipo: TIPO,
				section_tipo: TIPO,
				mode: 'edit',
				session_save: true,
				rqo: { sqo: { section_tipo: [TIPO], limit: 1, offset: 4 } },
			};
			const create = () => section_module.section.prototype.navigate_to_new_section.call(self, 9);
			await create();
			expect(store.has(`${TIPO}_list`)).toBe(false);
			store.set(`${TIPO}_list`, { value: { limit: 100, offset: 300 } });
			await create();
			expect(store.get(`${TIPO}_list`).value).toEqual({ limit: 100, offset: 0 });
		});

		test('RDA-1213: a page turn the user refuses unlocks the paginator', async () => {
			const { paginator } = await import(join(core, 'paginator/js/paginator.js'));
			const { register_unsaved_instance, reset_unsaved_data } = await import(
				join(core, 'common/js/events.js')
			);
			const classes = new Set<string>();
			const owner: Any = { model: 'section', id: 'zz_owner', status: 'rendered' };
			const strip = Object.assign(new paginator(), {
				id: 'zz_strip',
				caller: owner,
				status: 'rendered',
				events_tokens: [],
				node: {
					classList: {
						add: (name: string) => classes.add(name),
						remove: (name: string) => classes.delete(name),
					},
				},
			});
			owner.paginator = strip;
			globals.confirm = () => false;
			const pending = {
				id: 'zz_pending',
				status: 'rendered',
				data: { changed_data: [{ action: 'update', id: 1, value: 'typed' }] },
				save: async () => false,
			};
			register_unsaved_instance(pending);
			try {
				await strip.paginate(10);
				expect(classes.has('loading')).toBe(true);
				expect(await section_module.section.prototype.navigate.call(owner, {})).toBe(false);
				expect(classes.has('loading')).toBe(false);
				// the portal's strip too, when no render comes to unlock it
				const { component_portal } = await import(
					join(core, 'component_portal/js/component_portal.js')
				);
				await strip.paginate(10);
				const portal = Object.assign(new component_portal(), owner, { node: {} });
				expect(await portal.navigate({})).toBe(false);
				expect(classes.has('loading')).toBe(false);
				// and when the user keeps what is typed in its rows (the row lock is refused)
				await strip.paginate(10);
				let asked_rows = 0;
				const held = Object.assign(new component_portal(), owner, {
					node: {},
					record_windows: {
						list: { commit_uncommitted: () => ({ pending: [{}] }), freeze: () => {} },
					},
				});
				let turned = false;
				globals.confirm = () => {
					asked_rows += 1;
					return false;
				};
				const refused = await held.navigate({
					callback: async () => {
						turned = true;
					},
				});
				expect([refused, turned, asked_rows]).toEqual([false, false, 1]);
				expect(classes.has('loading')).toBe(false);
				// a turn that renders unlocks it once, and leaves no listener behind
				await strip.paginate(20);
				const events = event_manager as Any;
				events.publish('render_zz_owner', {});
				expect(classes.has('loading')).toBe(false);
				expect(events.event_name_exists('render_zz_strip')).toBeFalsy();
			} finally {
				reset_unsaved_data();
			}
		});

		test('RDA-1015: the marks of a second incomplete record are still watched after a content render', async () => {
			const banner = await import(join(core, 'section/js/ontology_config_banner.js'));
			const { renew_render_scope } = await import(join(core, 'common/js/lifecycle.js'));
			const live = new Set<unknown>();
			const real_observer = globals.MutationObserver;
			globals.MutationObserver = class {
				observe() {
					live.add(this);
				}
				disconnect() {
					live.delete(this);
				}
			};
			const real_create = (globals.document as Any).createElement;
			const make = (): Any => ({ ...real_create(), insertBefore() {}, remove() {} });
			(globals.document as Any).createElement = make;
			const wrapper = make();
			const config_state = {
				defects: [{ kind: 'required', components: ['zzrelmv23'] }],
				held: true,
			};
			const self: Any = { id: 'zz_marks', mode: 'edit', section_tipo: TIPO };
			const turn_to = (section_id: number) => {
				Object.assign(self, {
					section_id,
					data: { entries: [{ section_tipo: TIPO, section_id, config_state }] },
				});
				renew_render_scope(self, event_manager);
				banner.sync_config_banner_from_data(self, wrapper);
			};
			try {
				turn_to(1);
				expect(live.size).toBe(1);
				turn_to(2);
				expect(live.size).toBe(1);
				banner.release_config_banner(self);
				expect(live.size).toBe(0);
			} finally {
				globals.MutationObserver = real_observer;
			}
		});

		test('RDA-1125: text typed in the last half second is unsaved work at once, and leaving the field or a guard saves it', async () => {
			const { component_text_area } = await import(
				join(core, 'component_text_area/js/component_text_area.js')
			);
			const { service_ckeditor } = await import(
				join(core, 'services/service_ckeditor/js/service_ckeditor.js')
			);
			const { check_unsaved_data } = await import(
				join(core, 'component_common/js/component_common.js')
			);
			const { ui } = await import(join(core, 'common/js/ui.js'));
			const { reset_unsaved_data } = await import(join(core, 'common/js/events.js'));
			data_manager.delete_local_db_data = async () => true;
			const sent: string[] = [];
			const confirms: string[] = [];
			globals.confirm = (text: string) => {
				confirms.push(text);
				return false;
			};
			let serial = 0;
			const make_field = (stored = 'A') => {
				serial++;
				const field: Any = new component_text_area();
				const entry = { id: 1, lang: 'lg-eng', value: stored };
				Object.assign(field, {
					id: `zz_text_${serial}`,
					type: 'component',
					model: 'component_text_area',
					tipo: 'zzrelmv23',
					section_tipo: TIPO,
					section_id: serial,
					mode: 'edit',
					lang: 'lg-eng',
					status: 'rendered',
					active: true,
					permissions: 2,
					node: (globals.document as Any).createElement(),
					data: { entries: [entry], changed_data: [] },
					db_data: { entries: [structuredClone(entry)] },
					preprocess_text_to_save: async (text: string) => text,
				});
				const store_pending = async () => {
					for (const item of field.data.changed_data) sent.push(item.value.value);
					field.data.changed_data = [];
					field.typing_ended();
					return { ok: true, data: {} };
				};
				field.save = store_pending;
				field.change_value = store_pending;
				let changed = () => {};
				let text = stored;
				const editor: Any = new service_ckeditor();
				Object.assign(editor, {
					key: 0,
					caller: field,
					is_dirty: false,
					editor: {
						getData: () => text,
						destroy: async () => {},
						model: { document: { on: (_name: string, fn: () => void) => (changed = fn) } },
					},
				});
				editor.init_status_changes();
				field.text_editor = [editor];
				add_instance(field.id, field);
				return {
					field,
					editor,
					type: (value: string) => {
						text = value;
						changed();
					},
				};
			};
			const made = [make_field(), make_field(), make_field(), make_field()];
			const [left, guarded, reverted, replaced] = made as [Any, Any, Any, Any];
			try {
				left.type('left');
				expect(globals.unsaved_data).toBe(true);
				await ui.component.deactivate(left.field);
				expect(sent).toEqual(['left']);
				expect(globals.unsaved_data).toBe(false);

				guarded.type('guarded');
				expect(await check_unsaved_data()).toBe(true);
				expect(sent).toEqual(['left', 'guarded']);
				expect(confirms).toEqual([]);

				// typed and taken back: nothing to save, nothing to ask
				reverted.type('Ax');
				reverted.type('A');
				expect(await check_unsaved_data()).toBe(true);
				expect(sent).toHaveLength(2);

				// the render that held it is replaced: no unsaved mark is left behind
				replaced.type('gone');
				await replaced.editor.destroy();
				expect(globals.unsaved_data).toBe(false);
			} finally {
				for (const { field, editor } of made) {
					clearTimeout(editor.change_timer);
					delete_instance(field.id);
				}
				reset_unsaved_data();
			}
		});

		test('RDA-1362, 1482: an applied preset becomes the current search, and its row stays marked', async () => {
			const { select_preset, view_search_user_presets } = await import(
				join(core, 'section/js/view_search_user_presets.js')
			);
			const stored = { $and: [{ q: ['preset'], path: [] }] };
			const writes: Any[] = [];
			answer = (body) => {
				if (body.action === 'save') writes.push(body);
				const { tipo, section_tipo, section_id, mode } = body.source;
				const item = { tipo, section_tipo, section_id, mode, entries: [{ id: 1, value: stored }] };
				return {
					ok: true,
					data: {
						context: [{ tipo, section_tipo, mode, model: body.source.model, permissions: 2 }],
						data: [item],
					},
				};
			};
			const search: Any = {
				id: 'zz_search',
				semantic: {},
				node: null,
				leaf_builds: [],
				component_json_data: {
					section_tipo: 'dd655',
					section_id: 4,
					entries: [{ id: 1, value: { $and: [{ q: ['older'], path: [] }] } }],
				},
				search_group_container: { hasChildNodes: () => false, append() {}, appendChild() {} },
				render_search_buttons() {},
				// its rows are drawn when their components answer
				build_dom_group(preset: Any) {
					search.leaf_builds.push(
						Bun.sleep(5).then(() => {
							search.filter_model = preset;
						}),
					);
				},
				parse_dom_to_json_filter: ({ filter_model }: Any) => ({ filter: filter_model }),
			};
			await select_preset({ self: search, section_id: 31 });
			expect(search.user_preset_section_id).toBe(31);
			expect(writes.map((body) => [body.source.section_tipo, body.source.section_id])).toEqual([
				['dd655', 4],
			]);
			expect(writes[0].data.changed_data[0].value[0].value).toEqual(stored);
			// the list drawn again (a page turn, a preset saved) marks the applied row
			const rows = [30, 31].map((section_id) => {
				const classes = new Set<string>();
				const node = { classList: { add: (name: string) => classes.add(name) } };
				return { section_id: String(section_id), classes, render: async () => node };
			});
			globals.DocumentFragment = class {
				appendChild() {}
			};
			try {
				await view_search_user_presets.render(
					{ caller: search, ar_instances: rows, columns_map: [], mode: 'list', type: 'section' },
					{ render_level: 'content' },
				);
			} finally {
				Reflect.deleteProperty(globals, 'DocumentFragment');
			}
			expect(rows.map((row) => row.classes.has('selected'))).toEqual([false, true]);
		});

		test('RDA-1014: the graph button of a row opens the section its field names', async () => {
			(globals.document as Any).createElement = () => ({
				set innerHTML(html: string) {
					this.content = { textContent: html };
				},
				content: { textContent: '' },
			});
			const { graph_target_tipo } = await import(
				join(core, 'section/js/view_graph_list_section.js')
			);
			const item = (section_id: number, entries: unknown) => ({
				tipo: 'zzrelmv23',
				section_tipo: TIPO,
				section_id,
				entries,
			});
			const data = [item(1, [{ id: 1, value: 'zzrelmv2', lang: 'lg-nolan' }]), item(2, null)];
			const target = (section_id: number) =>
				graph_target_tipo(data, { tipo: 'zzrelmv23', section_tipo: TIPO, section_id });
			expect([target(1), target(2), target(3)]).toEqual(['zzrelmv2', '', '']);
		});
	});

	// RDA-887: a dialog option no server code reads is a promise nobody keeps.
	test('a section delete sends no option its door does not read', async () => {
		const js = join(CLIENT_ROOT, 'dedalo/core');
		const { data_manager } = await import(join(js, 'common/js/data_manager.js'));
		const { section } = await import(join(js, 'section/js/section.js'));
		const real_request = data_manager.request;
		let body: Record<string, Record<string, unknown> | undefined> = {};
		data_manager.request = async (options: { body: typeof body }) => {
			body = options.body;
			return { ok: true, data: null };
		};
		try {
			await section.prototype.delete_section.call(
				{ model: 'section', tipo: 'zzrelmv1', section_tipo: 'zzrelmv1', section_id: '1' },
				{ sqo: { limit: 1 }, delete_mode: 'delete_record', delete_diffusion_records: false },
			);
		} finally {
			data_manager.request = real_request;
		}
		expect(body.source?.delete_mode).toBe('delete_record');
		const door = readFileSync(
			join(import.meta.dir, '../../src/core/api/handlers/dd_core_api/delete.ts'),
			'utf8',
		);
		expect(Object.keys(body.options ?? {}).filter((key) => !door.includes(key))).toEqual([]);
	});

	test('deleting a record, or only its data, takes the edits still pending on it: the refresh that follows writes none back', async () => {
		const js = join(CLIENT_ROOT, 'dedalo/core');
		const { data_manager } = await import(join(js, 'common/js/data_manager.js'));
		const { section } = await import(join(js, 'section/js/section.js'));
		const events = await import(join(js, 'common/js/events.js'));
		const saved = { request: data_manager.request, page_globals: globals.page_globals };
		const edit = { action: 'update', id: 1, value: { id: 1, value: 'typed' } };
		const make_field = (section_tipo: string, section_id: string) => {
			const field = {
				section_tipo,
				section_id,
				data: { changed_data: [] as unknown[] },
				// the editor's half second: handed over once
				typing: true,
				commit_typing: async () => {
					if (field.typing) {
						field.typing = false;
						field.data.changed_data = [edit];
						events.register_unsaved_instance(field);
					}
				},
			};
			return field;
		};
		const deleted = make_field('zzrelmv1', '1');
		const other_record = make_field('zzrelmv1', '2');
		const other_section = make_field('zzrelmv10', '1');
		await other_record.commit_typing();
		await other_section.commit_typing();
		globals.page_globals = { component_active: deleted };
		data_manager.request = async () => ({ ok: true, data: [1] });
		try {
			await section.prototype.delete_section.call(
				{ model: 'section', tipo: 'zzrelmv1', section_tipo: 'zzrelmv1', section_id: '1' },
				{ sqo: { limit: 1 }, delete_mode: 'delete_data' },
			);
			await deleted.commit_typing(); // as before_teardown does
			expect(deleted.data.changed_data).toEqual([]);
			expect(events.get_unsaved_instances()).toEqual([other_record, other_section]);
			expect(other_record.data.changed_data).toEqual([edit]);
		} finally {
			events.reset_unsaved_data();
			data_manager.request = saved.request;
			globals.page_globals = saved.page_globals;
		}
	});

	test('a new record opened from a filtered list is selected by its pin alone; back in the list the stored search rules', async () => {
		const js = join(CLIENT_ROOT, 'dedalo/core');
		const { section } = await import(join(js, 'section/js/section.js'));
		const { event_manager } = await import(join(js, 'common/js/event_manager.js'));
		type Navigation = {
			source: Record<string, unknown>;
			sqo: Record<string, unknown>;
		};
		const seen: Navigation[] = [];
		const token = event_manager.subscribe('user_navigation', (el: Navigation) => seen.push(el));
		const self = {
			model: 'section',
			tipo: 'zzrelmv1',
			section_tipo: 'zzrelmv1',
			section_id: 7,
			mode: 'list',
			session_save: false,
			total: 3,
			rqo: {
				sqo: {
					section_tipo: ['zzrelmv1'],
					limit: 10,
					offset: 20,
					filter: { $and: [{ q: 'x', path: [] }] },
					children_recursive: true,
				},
			},
		};
		const list_sqo = structuredClone(self.rqo.sqo);
		try {
			await section.prototype.navigate_to_new_section.call(self, 9);
			const pin = [{ section_tipo: 'zzrelmv1', section_id: 9 }];
			await section.prototype.goto_list.call({
				...self,
				mode: 'edit',
				section_id: 9,
				rqo: { sqo: { ...seen[0]?.sqo, filter_by_locators: pin } },
			});
		} finally {
			event_manager.unsubscribe(token);
		}
		const [form, list] = seen;
		expect(form?.source.section_id).toBe(9);
		expect(form?.sqo.filter ?? null).toBeNull();
		expect(form?.sqo.children_recursive ?? false).toBe(false);
		expect(form?.sqo.offset).toBe(0);
		// an own key, even null, would keep the server from filling in the stored search
		expect(Object.keys(list?.sqo ?? {})).not.toContain('filter');
		expect(Object.keys(list?.sqo ?? {})).not.toContain('filter_by_locators');
		expect(self.rqo.sqo).toEqual(list_sqo);
	});

	test('the form gives way to the graph only when nothing is lost: saved, or given up by the user', async () => {
		const js = join(CLIENT_ROOT, 'dedalo/core');
		const { section } = await import(join(js, 'section/js/section.js'));
		const events = await import(join(js, 'common/js/events.js'));
		const saved = { page_globals: globals.page_globals, confirm: globals.confirm };
		const steps: string[] = [];
		const text = (value: string) => [{ id: 1, value }];
		const identity = { tipo: 'test1', section_tipo: 'zzrelmv1', section_id: '1', mode: 'edit' };
		// after a first save the component's data is another object than the datum's item
		const datum = { data: [{ ...identity, entries: text('typed') }], context: [] };
		const { component_common } = await import(join(js, 'component_common/js/component_common.js'));
		// typed, still in the editor's half second; this save never reaches the database
		const component = {
			model: 'component_text_area',
			save_on_deactivate: true,
			data: { entries: text('typed'), changed_data: [] as unknown[] },
			db_data: { ...identity, entries: text('stored') },
			datum,
			update_datum: component_common.prototype.update_datum,
			commit_typing: async () => {
				steps.push('typing');
				component.data.changed_data = [{ action: 'update', id: 1, value: text('typed')[0] }];
				events.register_unsaved_instance(component);
			},
			save: async () => {
				steps.push('save');
			},
		};
		const make_form = (mode: string) =>
			Object.assign(Object.create(section.prototype), {
				model: 'section',
				mode,
				view: null,
				context: { view: 'default' },
				status: 'rendered',
				destroy: async () => steps.push('destroy'),
				build: async function (this: { status: string }) {
					this.status = 'built';
				},
				render: async function (this: { status: string }) {
					this.status = 'rendered';
				},
			});
		globals.page_globals = { component_active: component };
		try {
			const form = make_form('edit');
			globals.confirm = () => false;
			expect(await form.switch_view('graph')).toBe(false);
			expect([form.view, form.context.view]).toEqual([null, 'default']);
			expect(steps.slice(0, 2)).toEqual(['typing', 'save']);
			expect(steps).not.toContain('destroy');
			expect(component.data.entries).toEqual(text('typed'));
			// any other refresh that destroys the form asks the same
			expect(await form.refresh()).toBe(false);

			globals.confirm = () => true;
			expect(await form.switch_view('graph')).toBe(true);
			expect([form.view, form.context.view]).toEqual(['graph', 'graph']);
			expect(steps.at(-1)).toBe('destroy');
			// the form is rebuilt from this data without a read
			expect(component.data.entries).toEqual(text('stored'));
			expect(datum.data.map((el) => el.entries)).toEqual([text('stored')]);

			// a list holds no such edits: its row lock already asked
			globals.confirm = () => false;
			events.register_unsaved_instance(component);
			expect(await make_form('list').refresh()).toBe(true);
		} finally {
			events.reset_unsaved_data();
			globals.page_globals = saved.page_globals;
			globals.confirm = saved.confirm;
		}
	});

	// ────────────────────────────────────────────────────────────────────────────────────
	// RDA-1775: a pick the server refuses FOR GOOD is not an unsent edit. Here the REAL
	// change_value / save run; only the transport is replaced.
	test('RDA-1456: a tool that writes through its own action tells the window that opened it; a dry run does not', async () => {
		const tool = async (name: string) =>
			(await import(join(TOOLS_ROOT, name, 'js', `${name}.js`)))[name].prototype;
		const { data_manager } = await import(
			join(CLIENT_ROOT, 'dedalo/core/common/js/data_manager.js')
		);
		const { tool_common } = await import(
			join(CLIENT_ROOT, 'dedalo/core/tools_common/js/tool_common.js')
		);
		const real_request = data_manager.request;
		const window_keys = ['opener', 'location', 'addEventListener', 'document'];
		const before = window_keys.map((key) => [key, globals[key]] as const);
		const log: string[] = [];
		globals.opener = { postMessage: (message: { type: string }) => log.push(message.type) };
		globals.location = { origin: 'https://zz.test' };
		globals.addEventListener = () => {};
		globals.document = { createElement: () => ({ style: {} }) }; // read when split.js loads
		const { ui } = await import(join(CLIENT_ROOT, 'dedalo/core/common/js/ui.js'));
		const real_message = ui.show_message;
		ui.show_message = () => {};
		data_manager.request = async () => {
			log.push('request');
			return { ok: false, error: { code: 'client.timeout' } };
		};
		const record = { section_tipo: 'test3', section_id: 1, tipo: 'test52' };
		const self = {
			model: 'tool_upload',
			main_element: record,
			caller: record,
			context: { config: {} },
			ar_instances: [],
			get_tool_label: () => null,
		};
		const told = async (run: () => Promise<unknown>) => {
			log.length = 0;
			await run();
			return log.join(' ');
		};
		try {
			const machine = await tool('tool_time_machine');
			const lang = await tool('tool_lang');
			const { process_uploaded_file } = await import(
				join(TOOLS_ROOT, 'tool_upload', 'js', 'tool_upload.js')
			);
			const REPORTED = 'saving request saved';
			expect(await told(() => machine.apply_value.call(self, { dry_run: true }))).toBe('request');
			expect(await told(() => machine.apply_value.call(self, {}))).toBe(REPORTED);
			expect(await told(() => machine.bulk_revert_process.call(self, {}))).toBe(REPORTED);
			expect(await told(() => process_uploaded_file({ ...record, caller: self }))).toBe(REPORTED);
			const translate = () =>
				lang.automatic_translation_server.call(self, 'zzengine', 'lg-spa', 'lg-eng', null);
			expect(await told(translate)).toBe(REPORTED);
			const lang_multi = await tool('tool_lang_multi');
			const translate_multi = () =>
				lang_multi.automatic_translation.call(self, 'zzengine', 'lg-spa', 'lg-eng', null);
			expect(await told(translate_multi)).toBe(REPORTED);
			// the indexation window deletes a tag of the text and its link by their own actions
			const { component_text_area } = await import(
				join(CLIENT_ROOT, 'dedalo/core/component_text_area/js/component_text_area.js')
			);
			const { component_portal } = await import(
				join(CLIENT_ROOT, 'dedalo/core/component_portal/js/component_portal.js')
			);
			const text = { ...record, text_editor: [{ delete_tag: async () => {} }] };
			const drop_tag = () => component_text_area.prototype.delete_tag.call(text, '2', 'index');
			expect(await told(drop_tag)).toBe(REPORTED);
			const link = { tag_id: '2', type: 'dd96' };
			const portal = component_portal.prototype;
			expect(await told(() => portal.delete_locator.call(record, link, ['tag_id']))).toBe(REPORTED);
			const act = (writes_record?: boolean) =>
				tool_common.prototype.tool_request.call(self, { action: 'zz_action', writes_record });
			expect(await told(() => act(true))).toBe(REPORTED);
			expect(await told(() => act())).toBe('request');
		} finally {
			data_manager.request = real_request;
			ui.show_message = real_message;
			for (const [key, value] of before) {
				if (value === undefined) delete globals[key];
				else globals[key] = value;
			}
		}
	});

	test('RDA-1312: a thesaurus picker whose build failed says why, and the next open asks the server again', async () => {
		const CORE = join(CLIENT_ROOT, 'dedalo/core');
		const { component_portal } = await import(
			join(CORE, 'component_portal/js/component_portal.js')
		);
		const { add_instance, delete_instance } = await import(join(CORE, 'common/js/instances.js'));
		const { ApiError } = await import(join(CORE, 'common/js/api_error.js'));
		type Node = { textContent: string };
		const saved = {
			document: globals.document,
			addEventListener: globals.addEventListener,
			removeEventListener: globals.removeEventListener,
			get_label: globals.get_label,
			console_error: console.error,
		};
		const listeners = { addEventListener() {}, removeEventListener() {} };
		Object.assign(globals, listeners);
		globals.document = {
			...listeners,
			createElement: () => ({ textContent: '', classList: { add() {} } }),
		};
		globals.get_label = {
			picker_no_hierarchy: 'no hierarchy',
			picker_not_authorized: 'not authorized',
			error: 'Error',
		};
		console.error = () => {};
		const children: Node[] = [];
		const classes = new Set(['hide']);
		const pane = {
			classList: {
				contains: (name: string) => classes.has(name),
				add: (name: string) => classes.add(name),
				remove: (name: string) => classes.delete(name),
			},
			get firstChild() {
				return children[0] ?? null;
			},
			replaceChildren: (...nodes: Node[]) => children.splice(0, children.length, ...nodes),
			appendChild: (node: Node) => children.push(node),
		};
		const self = Object.assign(Object.create(component_portal.prototype), {
			id: 'zz_picker_portal',
			tipo: 'test111',
			section_tipo: 'test3',
			section_id: 1,
			lang: 'lg-nolan',
			node: null,
			thesaurus_pane: pane,
			picker: null,
		});
		const key = `area_thesaurus_dd100_picker_${self.id}`;
		/** the area get_instance answers with: `outcome` is what its read did */
		const destroyed: unknown[] = [];
		const offer = (outcome: unknown) => {
			const area = {
				context: {},
				build_error: outcome instanceof ApiError ? outcome : null,
				build: async () => {
					if (outcome instanceof ApiError) return false;
					if (outcome instanceof Error) throw outcome;
					return true;
				},
				render: async () => ({ textContent: 'the tree' }),
				destroy: async () => {
					destroyed.push(area);
					delete_instance(key);
				},
			};
			add_instance(key, area);
			return area;
		};
		const open = async () => {
			if (!classes.has('hide')) await self.toggle_thesaurus_pane();
			const answer = await self.toggle_thesaurus_pane();
			return [answer, children.map((node) => node.textContent)];
		};
		try {
			for (const [outcome, text] of [
				[new ApiError({ code: 'resource.conflict', status: 409 }), 'no hierarchy'],
				[new ApiError({ code: 'perm.denied', status: 403 }), 'not authorized'],
				[new ApiError({ code: 'client.offline', message: 'no connection' }), 'no connection'],
				[new Error('zz broken'), 'Error'],
			] as const) {
				const area = offer(outcome);
				expect(await open()).toEqual([false, [text]]);
				expect(destroyed.pop()).toBe(area);
				expect(self.thesaurus_area).toBe(null);
			}
			const area = offer(null);
			expect(await open()).toEqual([true, ['the tree']]);
			expect(self.thesaurus_area).toBe(area);
			// a live tree is kept: opening it again builds nothing
			offer(new Error('zz never built'));
			expect(await open()).toEqual([true, ['the tree']]);
			await self.toggle_thesaurus_pane();
		} finally {
			delete_instance(key);
			const { console_error, ...rest } = saved;
			console.error = console_error;
			Object.assign(globals, rest);
		}
	});

	describe('a refused pick leaves nothing behind (real change_value and save)', () => {
		type Sent = { action: string; id: unknown; value: Locator | null };
		type Answer = { code: string; category: string; retryable?: boolean } | null;
		let sent: Sent[][] = [];
		let answers: Answer[] = [];
		let data_manager: { request: (options: unknown) => Promise<unknown> };
		let real_request: typeof data_manager.request;
		let ApiError: new (fields: Record<string, unknown>) => Error;
		let unsaved: () => unknown[];

		beforeAll(async () => {
			const common_js = join(CLIENT_ROOT, 'dedalo/core/common/js');
			data_manager = (await import(join(common_js, 'data_manager.js'))).data_manager;
			ApiError = (await import(join(common_js, 'api_error.js'))).ApiError;
			unsaved = (await import(join(common_js, 'events.js'))).get_unsaved_instances;
			real_request = data_manager.request;
			// change_value asks before a remove: the operator says yes
			saved_globals.confirm = globals.confirm;
			globals.confirm = () => true;
			data_manager.request = async (options) => {
				const { data } = (options as { body: { data: Record<string, unknown> } }).body;
				sent.push(structuredClone(data.changed_data) as Sent[]);
				const refusal = answers.shift() ?? null;
				if (refusal !== null) return { ok: false, error: new ApiError(refusal) };
				const entries = (data.entries as Locator[]).map((entry, i) => ({ id: i + 1, ...entry }));
				const { tipo, section_tipo, section_id } = data;
				const pagination = { total: entries.length };
				return {
					ok: true,
					data: {
						data: [{ tipo, section_tipo, section_id, entries, pagination }],
						context: [],
					},
				};
			};
		});
		afterAll(() => {
			data_manager.request = real_request;
		});

		const REFUSED: Answer = { code: 'relation.insert_refused', category: 'caller' };
		const LOST: Answer = { code: 'server.unspecified', category: 'unavailable' };
		const pick = (section_id: string): Locator => ({ section_tipo: 'zzrelmv10', section_id });

		function real_portal(entries: Locator[], data_limit?: number): PortalInstance {
			sent = [];
			answers = [];
			const door = new FakeSaveDoor('zzrelmv_portal');
			const portal = make_portal({
				id: 'real_portal',
				tipo: 'zzrelmv_portal',
				door,
				properties: { data_limit },
			});
			const own = portal as unknown as Record<string, unknown>;
			Reflect.deleteProperty(own, 'change_value');
			const model = {
				tipo: 'zzrelmv_portal',
				section_tipo: 'zzrelmv1',
				section_id: '1',
			};
			Object.assign(own, model, {
				id_base: `zzrelmv1_1_zzrelmv_portal_${entries.length}_${data_limit}`,
				status: 'rendered',
				standalone: true,
				change_value_pool: [],
				node: null,
				total: entries.length,
				data: { ...model, entries: structuredClone(entries), changed_data: [] },
				db_data: { ...model, entries: structuredClone(entries) },
				refresh: async () => true,
			});
			return portal;
		}
		const remove = (portal: PortalInstance, id: number) =>
			portal.change_value({
				changed_data: [{ action: 'remove', id, value: null }],
				remove_dialog: false,
			} as never);

		test('single-value portal: after the refusal it is empty, not pending, and takes the next pick', async () => {
			const portal = real_portal([], 1);
			answers = [REFUSED];
			const refused = await portal.link_records([pick('1')]);
			expect(refused.refused.map((el) => el.reason)).toEqual(['api_error']);
			expect(portal.data.entries).toEqual([]);
			expect(unsaved()).not.toContain(portal);

			const next = await portal.link_records([pick('2')]);
			expect(alerts, 'the refused pick was counted against the limit').toEqual([]);
			expect(next.linked).toHaveLength(1);
			expect(sent[1]?.map((el) => el.value?.section_id)).toEqual(['2']);
		});

		test('the unlink after a refused pick travels alone', async () => {
			const portal = real_portal([{ ...pick('1'), id: 1 }]);
			answers = [REFUSED];
			await portal.link_records([pick('2')]);
			await remove(portal, 1);
			expect(sent[1]).toEqual([{ action: 'remove', id: 1, value: null }]);
		});

		test('a pick whose answer was lost is KEPT, and dropped once the server refuses it', async () => {
			const portal = real_portal([{ ...pick('1'), id: 1 }]);
			answers = [LOST, REFUSED];
			await portal.link_records([pick('2')]);
			expect(unsaved()).toContain(portal);
			await remove(portal, 1); // carries the kept pick first: refused because of it
			expect(sent[1]?.map((el) => el.action)).toEqual(['insert', 'remove']);
			await remove(portal, 1);
			expect(sent[2]?.map((el) => el.action)).not.toContain('insert');
			expect(unsaved()).not.toContain(portal);
		});

		test('a refused REPLACE takes its remove back too: the stored value stays', async () => {
			const stored = { ...pick('1'), id: 1 };
			const portal = real_portal([stored], 1);
			answers = [REFUSED];
			await portal.link_records([pick('2')], {
				enforce_client_data_limit: false,
				replace_entries: [stored],
			});
			expect(sent[0]?.map((el) => el.action)).toEqual(['remove', 'insert']);
			expect(portal.data.entries).toEqual([stored]);
			expect(unsaved()).not.toContain(portal);
		});
	});

	// ────────────────────────────────────────────────────────────────────────────────────
	// TEXT AREA TAGS. A tags portal (tags_reference / tags_draw) stores one locator per
	// text tag, and one record may be linked by several tags. The server dedup key
	// includes tag_id (relations/save.ts normalizeRelationInsert); the client level-1
	// check compared section_tipo + section_id only, so the second tag got 'duplicate'
	// and render_reference stamped a reference over a link the database never held.
	describe('tag_id is part of the value identity (text area tags portal)', () => {
		function build() {
			const door = new FakeSaveDoor('zzrelmv_tags');
			door.seed(
				{ section_tipo: 'zzrelmv10', section_id: '1', tag_id: '3', tag_type: 'reference' },
				21,
			);
			door.seed({ section_tipo: 'zzrelmv10', section_id: '2' }, 22);
			const portal = make_portal({ id: 'tags_instance', tipo: 'zzrelmv_tags', door });
			return { door, portal };
		}

		test('the same record linked by ANOTHER tag is a new value, not a duplicate', async () => {
			const { door, portal } = build();

			const outcome = await portal.link_records([
				{ section_tipo: 'zzrelmv10', section_id: '1', tag_id: '4', tag_type: 'reference' },
			]);

			expect(outcome.refused).toEqual([]);
			expect(outcome.linked).toHaveLength(1);
			expect(door.items.map((item) => item.locator.tag_id)).toEqual(['3', undefined, '4']);
		});

		test('the same record by the SAME tag is still a duplicate, refused before the wire', async () => {
			const { door, portal } = build();

			const outcome = await portal.link_records([
				{ section_tipo: 'zzrelmv10', section_id: '1', tag_id: '3', tag_type: 'reference' },
			]);

			expect(outcome.linked).toEqual([]);
			expect(outcome.refused.map((r) => r.reason)).toEqual(['duplicate']);
			expect(door.batches).toHaveLength(0);
		});

		test('a plain locator (no tag_id) keeps the section_tipo + section_id identity', async () => {
			const { door, portal } = build();

			const outcome = await portal.link_records([{ section_tipo: 'zzrelmv10', section_id: '2' }]);

			expect(outcome.refused.map((r) => r.reason)).toEqual(['duplicate']);
			expect(door.batches).toHaveLength(0);
		});
	});

	// ────────────────────────────────────────────────────────────────────────────────────
	// THE DELEGATED DRAG CORE (WC-2026-10-30-section-record-row-box, stage-3 addendum).
	//
	// The bugs these legs pin, each RED on the pre-stage-3 drag_and_drop.js:
	//   - REORDER target_key = paginated_key + paginator.offset: paginated_key is
	//     already ABSOLUTE (relation_core.ts stamps index + offset), so page 2+ counted
	//     the offset twice and wrote to the wrong position (or out of range);
	//   - REORDER was decided by `tipo`, so a second INSTANCE of the same portal tipo
	//     (another record's portal, a tool's copy) was treated as "this list";
	//   - every drop called preventDefault/stopPropagation and JSON.parse'd blindly:
	//     a foreign drop (file, thesaurus node, text) threw and never reached its
	//     owner (ts_object term, outer portal);
	//   - there was no window generation, so a drag that outlived its page wrote
	//     keys addressed to rows that had been replaced.
	// ────────────────────────────────────────────────────────────────────────────────────

	const PAGE2_ENTRIES: Locator[] = [
		{ id: 10, section_tipo: 'zzrelmv10', section_id: '110', paginated_key: 9 },
		{ id: 11, section_tipo: 'zzrelmv10', section_id: '111', paginated_key: 10 },
		{ id: 12, section_tipo: 'zzrelmv10', section_id: '112', paginated_key: 11 },
	];

	type FakeWindow = {
		size: number;
		generation: number;
		signal: AbortSignal;
		controller: AbortController;
		entry_of: (i: number) => Locator | undefined;
		is_built: (i: number) => boolean;
		hold: (i: number, reason: string) => void;
		unhold: (i: number, reason: string) => void;
		holds: string[];
	};
	function fake_window(entries: Locator[], generation: number): FakeWindow {
		const controller = new AbortController();
		const holds: string[] = [];
		const rows = Object.freeze(entries.map((e) => Object.freeze({ ...e })));
		return {
			size: rows.length,
			generation,
			signal: controller.signal,
			controller,
			entry_of: (i) => rows[i] as Locator | undefined,
			is_built: (i) => i >= 0 && i < rows.length,
			hold: (i, reason) => holds.push(`hold:${i}:${reason}`),
			unhold: (i, reason) => holds.push(`unhold:${i}:${reason}`),
			holds,
		};
	}

	/** An edit portal on PAGE 2 (offset 9) with a live row window. */
	function page2_portal(overrides: Record<string, unknown> = {}) {
		const sort_calls: Array<Record<string, unknown>> = [];
		const record_window = fake_window(PAGE2_ENTRIES, 5);
		const self: Record<string, unknown> = {
			id: 'portal_p2',
			tipo: 'zzrelmv_portal',
			model: 'component_portal',
			mode: 'edit',
			permissions: 2,
			total: 12,
			paginator: { offset: 9 },
			properties: { draggable_to: ['zzrelmv_other'] },
			context: { properties: {} },
			data: { entries: PAGE2_ENTRIES.map((e) => ({ ...e })) },
			node: { classList: { add: () => undefined, remove: () => undefined } },
			record_windows: { rows: record_window },
			sort_data: async (options: Record<string, unknown>) => {
				sort_calls.push(options);
				return { ok: true, data: {} };
			},
			...overrides,
		};
		return { self, sort_calls, record_window };
	}

	function row_payload(self: Record<string, unknown>, index: number, generation: number) {
		const entry = PAGE2_ENTRIES[index] as Locator;
		return {
			kind: dnd.PORTAL_ROW_KIND,
			locator: { ...entry },
			paginated_key: entry.paginated_key,
			index,
			source_id: self.id,
			source_tipo: self.tipo,
			draggable_to: ['zzrelmv_other'],
			window_generation: generation,
		};
	}

	/** A DragEvent-shaped spy: records preventDefault/stopPropagation. */
	function spy_event(payload_text: string, types: string[] = []) {
		const seen = { prevented: false, stopped: false };
		return {
			seen,
			event: {
				preventDefault: () => {
					seen.prevented = true;
				},
				stopPropagation: () => {
					seen.stopped = true;
				},
				dataTransfer: { types, getData: () => payload_text },
			},
		};
	}

	/**
	 * Collects the notices handle_api_error publishes (toast action →
	 * render_error_toast → event_manager 'notification'). `stop()` unsubscribes.
	 */
	function collect_notices() {
		const notices: Array<{ code: unknown; msg: unknown }> = [];
		const token = event_manager.subscribe('notification', (data) => {
			const api_error = data.api_error as { code?: unknown } | null;
			notices.push({ code: api_error?.code ?? null, msg: data.msg });
		});
		return { notices, stop: () => event_manager.unsubscribe(token) };
	}

	/** Lets the un-awaited async chains a listener started (perform_drop, link_records…) finish. */
	async function settle(rounds = 5): Promise<void> {
		for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
	}

	describe('decide_drop — the ONE pure decision', () => {
		test('page-2 REORDER keys are ABSOLUTE (paginated_key, the offset is never added)', () => {
			const { self } = page2_portal();
			// drag row 1 (key 10) onto row 0 (key 9) on page 2 (offset 9)
			const decision = dnd.decide_drop(self, row_payload(self, 1, 5), 0);
			expect(decision).toEqual({
				kind: 'reorder',
				value: { ...(PAGE2_ENTRIES[1] as Locator) },
				source_key: 10,
				target_key: 9, // NOT 9 + offset 9 = 18
			});
		});

		test('source_id, never tipo, decides REORDER', () => {
			const { self } = page2_portal();
			// same tipo, ANOTHER instance, no draggable_to naming it → not ours
			const twin = { ...row_payload(self, 1, 5), source_id: 'another_instance', draggable_to: [] };
			expect(dnd.decide_drop(self, twin, 0)).toBeNull();
			// the same twin naming this tipo in draggable_to is a MOVE, never a REORDER
			const moving = { ...twin, draggable_to: ['zzrelmv_portal'] };
			expect(dnd.decide_drop(self, moving, 0)?.kind).toBe('move');
		});

		test('same position / missing target row / unwritable → null', () => {
			const { self } = page2_portal();
			expect(dnd.decide_drop(self, row_payload(self, 1, 5), 1)).toBeNull();
			expect(dnd.decide_drop(self, row_payload(self, 1, 5), 3)).toBeNull();
			expect(dnd.decide_drop(self, row_payload(self, 1, 5), undefined)).toBeNull();
			const { self: readonly } = page2_portal({ permissions: 1 });
			expect(dnd.decide_drop(readonly, row_payload(readonly, 1, 5), 0)).toBeNull();
			const { self: children } = page2_portal({ reorderable: false });
			expect(dnd.decide_drop(children, row_payload(children, 1, 5), 0)).toBeNull();
		});

		test('declared order (server context.declared_order) and view_order → null', () => {
			const { self: declared } = page2_portal({
				context: { properties: {}, declared_order: [{ tipo: 'zzrelmv_date', direction: 'ASC' }] },
			});
			expect(dnd.decide_drop(declared, row_payload(declared, 1, 5), 0)).toBeNull();
			const { self: viewing } = page2_portal({
				view_order: { tipo: 'zzrelmv_date', direction: 'DESC' },
			});
			expect(dnd.decide_drop(viewing, row_payload(viewing, 1, 5), 0)).toBeNull();
		});

		test('a foreign payload → null (and the tool-mosaic payload is foreign)', () => {
			const { self } = page2_portal();
			for (const foreign of [
				null,
				'text',
				42,
				[],
				{},
				{ id: 'ts_object_node', parent: 'x' },
				{ kind: 'something_else', locator: { section_tipo: 'a', section_id: '1' } },
				{ ...row_payload(self, 1, 5), kind: undefined },
				{ ...row_payload(self, 1, 5), locator: null },
				{ ...row_payload(self, 1, 5), draggable_to: 'zzrelmv_portal' },
				{ ...row_payload(self, 1, 5), paginated_key: '10' },
			]) {
				expect(dnd.decide_drop(self, foreign, 0)).toBeNull();
			}
			const tool_payload = dnd.get_row_transfer_data({ caller: self, index: 1 });
			expect(tool_payload).not.toBeNull();
			expect('kind' in (tool_payload as object)).toBe(false);
			expect(dnd.is_portal_payload(tool_payload)).toBe(false);
			expect(dnd.decide_drop(self, tool_payload, 0)).toBeNull();
		});

		test('a generation mismatch → {kind:"stale"}, incl. a payload of a SUPERSEDED window', () => {
			const { self, record_window } = page2_portal();
			// the live window is generation 5
			expect(dnd.decide_drop(self, row_payload(self, 1, 4), 0)).toEqual({ kind: 'stale' });
			expect(
				dnd.decide_drop(self, { ...row_payload(self, 1, 5), window_generation: undefined }, 0),
			).toEqual({
				kind: 'stale',
			});
			// the owner-monotonic counter moved on twice (page turn, refresh destroy:true):
			// the payload addressed generation 5's rows → stale, never sent
			record_window.generation = 7;
			expect(dnd.decide_drop(self, row_payload(self, 1, 5), 0)).toEqual({ kind: 'stale' });
			// a payload from the live generation is a reorder (control)
			expect(dnd.decide_drop(self, row_payload(self, 1, 7), 0)?.kind).toBe('reorder');
		});

		test('MOVE needs a writable target named in draggable_to; no target row needed', () => {
			const { self } = page2_portal();
			const foreign_source = {
				...row_payload(self, 1, 99),
				source_id: 'other_portal_instance',
				source_tipo: 'zzrelmv_other',
				draggable_to: ['zzrelmv_portal'],
			};
			expect(dnd.decide_drop(self, foreign_source, undefined)).toEqual({
				kind: 'move',
				locator: foreign_source.locator,
			});
			// a declared-order portal is still a MOVE target (link appends, the chokepoint sorts)
			const { self: declared } = page2_portal({
				context: { properties: {}, declared_order: [{ tipo: 'x', direction: 'ASC' }] },
			});
			expect(dnd.decide_drop(declared, foreign_source, undefined)?.kind).toBe('move');
			const { self: readonly } = page2_portal({ permissions: 1 });
			expect(dnd.decide_drop(readonly, foreign_source, undefined)).toBeNull();
			expect(dnd.decide_drop(self, { ...foreign_source, draggable_to: [] }, undefined)).toBeNull();
		});
	});

	describe('the gates (one function each)', () => {
		test('can_reorder / can_drag_out carry !declared_order && !view_order', () => {
			const { self } = page2_portal();
			expect(dnd.can_reorder(self)).toBe(true);
			expect(dnd.can_drag_out(self)).toBe(true);
			for (const off of [
				{ mode: 'list' },
				{ permissions: 1 },
				{ reorderable: false },
				{ view_order: { tipo: 'x', direction: 'ASC' } },
				{ context: { properties: {}, declared_order: [{ tipo: 'x', direction: 'ASC' }] } },
			]) {
				const { self: gated } = page2_portal(off);
				expect(dnd.can_reorder(gated)).toBe(false);
				expect(dnd.can_drag_out(gated)).toBe(false);
			}
			expect(dnd.can_reorder(page2_portal({ paginator: null }).self)).toBe(false);
			expect(dnd.can_drag_out(page2_portal({ properties: {} }).self)).toBe(false);
		});

		test('can_view_sort / can_save_view_order / can_tool_source', () => {
			const { self } = page2_portal();
			expect(dnd.can_view_sort(self, { sort_by_column: true })).toBe(true);
			expect(dnd.can_view_sort(self, { sort_by_column: 'yes' })).toBe(false);
			expect(dnd.can_save_view_order(self)).toBe(false);
			expect(dnd.can_save_view_order(page2_portal({ view_order: { tipo: 'x' } }).self)).toBe(true);
			expect(
				dnd.can_save_view_order(
					page2_portal({
						view_order: { tipo: 'x' },
						context: { properties: {}, declared_order: [{ tipo: 'x', direction: 'ASC' }] },
					}).self,
				),
			).toBe(false);
			expect([...dnd.TOOL_ROW_SOURCES.keys()].sort()).toEqual([
				'coins_mosaic',
				'tool_cataloging_mosaic',
			]);
			for (const reason of dnd.TOOL_ROW_SOURCES.values()) expect(reason.length).toBeGreaterThan(20);
			expect(dnd.can_tool_source({ view: 'tool_cataloging_mosaic' })).toBe(true);
			expect(dnd.can_tool_source({ view: 'mosaic' })).toBe(false);
		});

		test('move-to-position: clamped to [0, total-1], absolute keys', () => {
			const { self } = page2_portal();
			const entry = PAGE2_ENTRIES[1] as Locator; // key 10
			expect(dnd.move_to_position_decision(self, entry, 1)).toEqual({
				value: entry,
				source_key: 10,
				target_key: 0,
			});
			expect(dnd.move_to_position_decision(self, entry, 999)?.target_key).toBe(11);
			expect(dnd.move_to_position_decision(self, entry, -4)?.target_key).toBe(0);
			expect(dnd.move_to_position_decision(self, entry, 11)).toBeNull(); // = its own position
			expect(dnd.move_to_position_decision(self, entry, 'x')).toBeNull();
		});
	});

	describe('on_drop — the adapter', () => {
		test('REORDER with index on a page-2 portal sends ABSOLUTE keys (not +offset)', async () => {
			const { self, sort_calls } = page2_portal();
			const result = await on_drop(drop_node, drag_event(row_payload(self, 2, 5)), {
				caller: self as unknown as PortalInstance,
				index: 0,
			} as never);
			expect(result).toBe(true);
			expect(sort_calls).toEqual([
				{ value: { ...(PAGE2_ENTRIES[2] as Locator) }, source_key: 11, target_key: 9 },
			]);
		});

		test('a kind-less pre-window payload is FOREIGN (no upgrade): false, left wholly alone', async () => {
			// the stage-5 removal: the per-node listeners emitted {locator, paginated_key,
			// source_tipo, source_id, draggable_to} without `kind`, upgraded here until no
			// view emitted it. It is now a payload this module does not own.
			const { self, sort_calls } = page2_portal();
			const legacy = {
				locator: { ...(PAGE2_ENTRIES[1] as Locator) },
				paginated_key: 10,
				source_tipo: self.tipo,
				source_id: self.id,
				draggable_to: [],
			};
			const { seen, event } = spy_event(JSON.stringify(legacy));
			const result = await on_drop(drop_node, event, {
				caller: self as unknown as PortalInstance,
				index: 0,
			} as never);
			expect(result).toBe(false);
			expect(seen).toEqual({ prevented: false, stopped: false });
			expect(sort_calls).toEqual([]);
		});

		test('options.paginated_key no longer names a target (only options.index does)', async () => {
			const { self, sort_calls } = page2_portal();
			const { seen, event } = spy_event(JSON.stringify(row_payload(self, 2, 5)));
			const result = await on_drop(drop_node, event, {
				caller: self as unknown as PortalInstance,
				paginated_key: 9,
			} as never);
			expect(result).toBe(false);
			// own payload, no target row: the default text drop is blocked, NOT stopped
			expect(seen).toEqual({ prevented: true, stopped: false });
			expect(sort_calls).toEqual([]);
		});

		/**
		 * Drops `row_payload(self, 2, 5)` on page row 0 of a portal whose sort_data is
		 * `sort_data`, under the `lang` label table; returns the notices published.
		 */
		async function reorder_notices(
			lang: string,
			sort_data: (options: Record<string, unknown>) => Promise<unknown>,
		) {
			const { self } = page2_portal({ sort_data });
			const { notices, stop } = collect_notices();
			const errors: unknown[] = [];
			const original = console.error;
			console.error = (...args: unknown[]) => errors.push(args);
			let result: boolean | undefined;
			try {
				result = await with_labels(lang, async () => {
					const answer = await on_drop(drop_node, drag_event(row_payload(self, 2, 5)), {
						caller: self as unknown as PortalInstance,
						index: 0,
					} as never);
					await settle();
					return answer;
				});
			} finally {
				console.error = original;
				stop();
			}
			return { result, notices, errors };
		}

		test('a reorder whose sort_data THROWS after the save is UNCONFIRMED, never "not saved" — in the label the page renders', async () => {
			// sort_data = change_value (the save, committed) THEN an uncaught refresh: a
			// rebuild failing after a committed save throws out of sort_data. "Not saved"
			// would be false and invite a repeat of a move the database already holds.
			// The label table is LOADED: a `client.*` code would derive a transport label
			// ("unreadable response") that error_text renders over the message.
			for (const lang of ['eng', 'spa']) {
				const saved: Array<Record<string, unknown>> = [];
				const { result, notices, errors } = await reorder_notices(lang, async (options) => {
					saved.push(options); // the save committed…
					throw new Error('build() failed mid-rebuild'); // …the refresh did not
				});
				const labels = served_labels(lang);
				expect(result).toBe(false);
				expect(saved).toHaveLength(1);
				expect(notices).toHaveLength(1);
				expect(notices[0]?.code).toBe('idempotency.outcome_unknown');
				expect(notices[0]?.msg).toBe(labels.drag_order_unconfirmed);
				expect(String(notices[0]?.msg)).not.toBe(labels.error_client_bad_response);
				expect(errors).toHaveLength(1);
			}
			// the English sentence says what is true in both outcomes, and asks for a reload
			const eng = served_labels('eng').drag_order_unconfirmed as string;
			expect(eng).toMatch(/could not be confirmed/i);
			expect(eng).toMatch(/reload/i);
			expect(eng).not.toMatch(/not saved/i);
			// a TRANSLATED label, not the English one copied (labels_tripwire owns coverage)
			expect(served_labels('spa').drag_order_unconfirmed).not.toBe(eng);
		});

		test('a reorder the save path answers WITHOUT an envelope error is said "not saved" — in the label the page renders', async () => {
			for (const lang of ['eng', 'spa']) {
				// the save guard's `false` (nothing reached the server; nothing shown yet)
				const { result, notices } = await reorder_notices(lang, async () => false);
				expect(result).toBe(false);
				expect(notices).toHaveLength(1);
				expect(notices[0]?.code).toBe('record.save_failed');
				expect(notices[0]?.msg).toBe(served_labels(lang).drag_order_not_saved);
			}
			// an envelope failure was already shown by the save path: never twice. The
			// empty notice list is only meaningful when the save door WAS reached (once)
			// and the refusal was taken as a refusal — not a success, not a no-op.
			const envelope_calls: Array<Record<string, unknown>> = [];
			const { result, notices } = await reorder_notices('eng', async (options) => {
				envelope_calls.push(options);
				return {
					ok: false,
					error: { is_api_error: true, code: 'perm.denied', message: 'denied' },
				};
			});
			expect(envelope_calls).toHaveLength(1);
			expect(result).toBe(false);
			expect(notices).toEqual([]);
		});

		test('a foreign payload returns false WITHOUT throwing and is NOT consumed', async () => {
			const { self, sort_calls } = page2_portal();
			for (const text of ['', 'not json', '{"id":"ts_object_node"}', 'null', '[1,2]']) {
				const { seen, event } = spy_event(text);
				const result = await on_drop(drop_node, event, {
					caller: self as unknown as PortalInstance,
					index: 0,
				} as never);
				expect(result).toBe(false);
				expect(seen).toEqual({ prevented: false, stopped: false });
			}
			expect(sort_calls).toEqual([]);
		});

		test('the same tipo from ANOTHER instance is not a REORDER', async () => {
			const { self, sort_calls } = page2_portal();
			const { seen, event } = spy_event(
				JSON.stringify({
					...row_payload(self, 1, 5),
					source_id: 'another_instance',
					draggable_to: [],
				}),
			);
			const result = await on_drop(drop_node, event, {
				caller: self as unknown as PortalInstance,
				index: 0,
			} as never);
			expect(result).toBe(false);
			expect(sort_calls).toEqual([]);
			// own payload, refused: default text drop blocked, NOT stopped
			expect(seen).toEqual({ prevented: true, stopped: false });
		});

		test('an OWN payload refused over an editable control: default text drop blocked, nothing sent', async () => {
			// engineering/wire_contract/WC-2026-10-30-section-record-row-box.md (stage-3
			// addendum, FOREIGN GUARD split): a same-row drop, a declared-order portal and
			// a view_order portal all decide null for the portal's OWN payload. Unless the
			// drop is preventDefault'ed the browser inserts the payload JSON into the
			// <input> under the pointer, and the component saves it.
			const cases: Array<{
				name: string;
				arrange: (self: Record<string, unknown>) => void;
				index: number;
			}> = [
				{ name: 'same row', arrange: () => undefined, index: 2 },
				{
					name: 'declared order',
					arrange: (self) => {
						(self.context as Record<string, unknown>).declared_order = [
							{ tipo: 'zzrelmv_date', direction: 'ASC' },
						];
					},
					index: 0,
				},
				{
					name: 'view_order',
					arrange: (self) => {
						self.view_order = { tipo: 'zzrelmv_date', direction: 'ASC' };
					},
					index: 0,
				},
			];
			for (const { name, arrange, index } of cases) {
				const { self, sort_calls } = page2_portal();
				const payload = JSON.stringify(row_payload(self, 2, 5));
				arrange(self as unknown as Record<string, unknown>);
				// on_drop (legacy per-node listener), MIME present and MIME absent
				for (const types of [[dnd.PORTAL_ROW_MIME, 'text/plain'], ['text/plain']]) {
					const { seen, event } = spy_event(payload, types);
					const result = await on_drop(drop_node, event, {
						caller: self as unknown as PortalInstance,
						index,
					} as never);
					expect([name, result]).toEqual([name, false]);
					expect([name, seen]).toEqual([name, { prevented: true, stopped: false }]);
				}
				// the delegated row listener: the drop lands on the row's <input>
				const { content_data, inputs, ancestor_seen } = fake_list(
					self as unknown as Record<string, unknown>,
				);
				dnd.bind_row_drag(self, content_data, { source: 'handle' });
				const dt = new FakeDataTransfer([dnd.PORTAL_ROW_MIME, 'text/plain'], {
					[dnd.PORTAL_ROW_MIME]: payload,
					'text/plain': payload,
				});
				const drop = dispatch(new FakeEvent('drop', inputs[index] as FakeEl, dt));
				expect([name, drop.prevented, drop.stopped]).toEqual([name, true, false]);
				expect([name, ancestor_seen]).toEqual([name, ['drop']]);
				await settle();
				expect([name, sort_calls]).toEqual([name, []]);
			}
		});
	});

	// ── a minimal counting DOM: enough for row_of, delegated listeners and bubbling ──────
	class FakeClassList {
		private set = new Set<string>();
		add(...names: string[]) {
			for (const n of names) this.set.add(n);
		}
		remove(...names: string[]) {
			for (const n of names) this.set.delete(n);
		}
		contains(name: string) {
			return this.set.has(name);
		}
	}
	type Listener = (event: FakeEvent) => void;
	class FakeEl {
		nodeType = 1;
		classList = new FakeClassList();
		dataset: Record<string, string> = {};
		attributes: Record<string, string> = {};
		children: FakeEl[] = [];
		parentElement: FakeEl | null = null;
		listeners = new Map<string, Listener[]>();
		textContent = '';
		className = '';
		constructor(
			public tag = 'div',
			classes: string[] = [],
		) {
			for (const c of classes) this.classList.add(c);
		}
		appendChild(child: FakeEl) {
			child.parentElement = this;
			this.children.push(child);
			return child;
		}
		remove() {
			if (this.parentElement) {
				this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
				this.parentElement = null;
			}
		}
		setAttribute(name: string, value: string) {
			this.attributes[name] = value;
		}
		contains(other: FakeEl | null): boolean {
			for (let n = other; n; n = n.parentElement) if (n === this) return true;
			return false;
		}
		private matches(selector: string): boolean {
			return selector
				.split(',')
				.map((s) => s.trim())
				.some((s) => {
					if (s.startsWith('.')) return this.classList.contains(s.slice(1));
					if (s.startsWith('[')) {
						const m = /^\[([\w-]+)="([^"]*)"\]$/.exec(s);
						return m !== null && this.attributes[m[1] as string] === m[2];
					}
					return this.tag === s;
				});
		}
		closest(selector: string): FakeEl | null {
			for (let n: FakeEl | null = this; n; n = n.parentElement) if (n.matches(selector)) return n;
			return null;
		}
		/** Only the `:scope > .a, :scope > .b` form the module uses. */
		querySelectorAll(selector: string): FakeEl[] {
			const classes = selector.split(',').map((s) => s.replace(':scope >', '').trim().slice(1));
			return this.children.filter((c) => classes.some((cls) => c.classList.contains(cls)));
		}
		/** A capture listener is kept under `<type>:capture` (dispatch runs those root → target first). */
		addEventListener(
			type: string,
			fn: Listener,
			options?: { signal?: AbortSignal; capture?: boolean },
		) {
			if (options?.signal?.aborted) return;
			const key = options?.capture === true ? `${type}:capture` : type;
			const list = this.listeners.get(key) ?? [];
			list.push(fn);
			this.listeners.set(key, list);
			options?.signal?.addEventListener('abort', () => {
				this.listeners.set(
					key,
					(this.listeners.get(key) ?? []).filter((l) => l !== fn),
				);
			});
		}
		listener_count(): number {
			let n = 0;
			for (const list of this.listeners.values()) n += list.length;
			return n;
		}
		/** Live listeners per event type (types with none omitted). */
		listener_types(): Record<string, number> {
			const out: Record<string, number> = {};
			for (const [type, list] of this.listeners) if (list.length > 0) out[type] = list.length;
			return out;
		}
	}
	class FakeEvent {
		prevented = false;
		stopped = false;
		relatedTarget: FakeEl | null = null;
		key?: string;
		constructor(
			public type: string,
			public target: FakeEl,
			public dataTransfer: FakeDataTransfer | null = null,
		) {}
		preventDefault() {
			this.prevented = true;
		}
		stopPropagation() {
			this.stopped = true;
		}
	}
	class FakeDataTransfer {
		data = new Map<string, string>();
		effectAllowed = '';
		dropEffect = '';
		constructor(types: string[] = [], seed: Record<string, string> = {}) {
			for (const t of types) this.data.set(t, seed[t] ?? '');
		}
		get types() {
			return [...this.data.keys()];
		}
		setData(type: string, value: string) {
			this.data.set(type, value);
		}
		getData(type: string) {
			return this.data.get(type) ?? '';
		}
	}
	/** Captures root → target, then bubbles target → root, as the browser does. */
	function dispatch(event: FakeEvent): FakeEvent {
		const path: FakeEl[] = [];
		for (let n: FakeEl | null = event.target; n; n = n.parentElement) path.push(n);
		for (const n of path.reverse()) {
			if (event.stopped) return event;
			for (const fn of [...(n.listeners.get(`${event.type}:capture`) ?? [])]) fn(event);
		}
		for (let n: FakeEl | null = event.target; n && !event.stopped; n = n.parentElement) {
			for (const fn of [...(n.listeners.get(event.type) ?? [])]) fn(event);
		}
		return event;
	}

	/** wrapper > content_data > 3 rows, each `.section_record[data-index] > .column_id > .drag`. */
	function fake_list(self: Record<string, unknown>) {
		const ancestor = new FakeEl('div', ['ts_object_term']);
		const wrapper = ancestor.appendChild(new FakeEl('div', ['wrapper_component']));
		const content_data = wrapper.appendChild(new FakeEl('div', ['content_data']));
		const rows: FakeEl[] = [];
		const handles: FakeEl[] = [];
		const inputs: FakeEl[] = [];
		for (let i = 0; i < 3; i++) {
			const row = content_data.appendChild(new FakeEl('div', ['section_record']));
			row.dataset.index = String(i);
			const column = row.appendChild(new FakeEl('div', ['column', 'column_section_id']));
			handles.push(column.appendChild(new FakeEl('span', ['drag', 'icon'])));
			inputs.push(row.appendChild(new FakeEl('input')));
			rows.push(row);
		}
		const ancestor_seen: string[] = [];
		for (const type of ['dragover', 'drop', 'click']) {
			ancestor.addEventListener(type, (e) => ancestor_seen.push(e.type));
		}
		self.node = wrapper;
		return { ancestor, wrapper, content_data, rows, handles, inputs, ancestor_seen };
	}

	/** The ONE listener set bind_row_drag registers: exactly one per type. */
	const ROW_DRAG_TYPES = {
		dragstart: 1,
		dragover: 1,
		dragleave: 1,
		drop: 1,
		dragend: 1,
		dblclick: 1,
		keydown: 1,
		click: 1, // touch PICK (bubble: after the row's own controls)
		'click:capture': 1, // touch PLACE (capture: a cell that swallows its click cannot hide the row)
	};

	/**
	 * Nests a second list inside outer row 0, as a row rendering an edit-mode portal
	 * does: row > content_data > section_record[0] > column > .drag. The inner list
	 * is left UNBOUND (a legacy view, or one whose source is switched off): its
	 * gestures bubble to the outer content_data unstopped.
	 */
	function nest_list(outer_row: FakeEl) {
		const inner_content = outer_row.appendChild(new FakeEl('div', ['content_data']));
		const inner_row = inner_content.appendChild(new FakeEl('div', ['section_record']));
		inner_row.dataset.index = '0';
		const column = inner_row.appendChild(new FakeEl('div', ['column', 'column_section_id']));
		const inner_handle = column.appendChild(new FakeEl('span', ['drag', 'icon']));
		return { inner_content, inner_row, inner_handle };
	}

	describe('bind_row_drag — delegated, one listener set, on the window signal', () => {
		afterEach(() => {
			dnd.release_drag_source();
		});

		test('dragstart from the handle writes the portal payload (MIME + text/plain) and holds the row', () => {
			const { self, record_window } = page2_portal();
			const { content_data, rows, handles } = fake_list(self);
			expect(dnd.bind_row_drag(self, content_data, { source: 'handle' })).toBe(true);
			// ONE listener set on content_data (exactly one per type), NONE on any row
			expect(content_data.listener_types()).toEqual(ROW_DRAG_TYPES);
			for (const row of rows) expect(row.listener_count()).toBe(0);

			const dt = new FakeDataTransfer();
			const event = dispatch(new FakeEvent('dragstart', handles[1] as FakeEl, dt));
			expect(event.prevented).toBe(false);
			const payload = JSON.parse(dt.getData(dnd.PORTAL_ROW_MIME));
			expect(dt.getData('text/plain')).toBe(dt.getData(dnd.PORTAL_ROW_MIME));
			expect(payload).toEqual({
				kind: dnd.PORTAL_ROW_KIND,
				locator: { ...(PAGE2_ENTRIES[1] as Locator) },
				paginated_key: 10,
				index: 1,
				source_id: 'portal_p2',
				source_tipo: 'zzrelmv_portal',
				draggable_to: ['zzrelmv_other'],
				window_generation: 5,
			});
			expect(record_window.holds).toEqual(['hold:1:drag']);
			expect(rows[1]?.classList.contains('dragging')).toBe(true);

			// dragend: marks gone, row unheld
			dispatch(new FakeEvent('dragend', handles[1] as FakeEl, dt));
			expect(rows[1]?.classList.contains('dragging')).toBe(false);
			expect(record_window.holds).toEqual(['hold:1:drag', 'unhold:1:drag']);
		});

		test('a second bind on the same content_data under the same window is refused, loudly: one drop saves once', async () => {
			const { self, sort_calls, record_window } = page2_portal();
			const { content_data, rows, handles } = fake_list(self);
			const open_position = () => undefined;
			expect(dnd.bind_row_drag(self, content_data, { source: 'handle', open_position })).toBe(true);
			expect(content_data.listener_types()).toEqual(ROW_DRAG_TYPES);
			const errors: unknown[] = [];
			const original = console.error;
			console.error = (...args: unknown[]) => errors.push(args);
			try {
				expect(dnd.bind_row_drag(self, content_data, { source: 'handle', open_position })).toBe(
					false,
				);
				// the tool binder shares the claim: never a second delegated set either
				expect(dnd.bind_tool_row_drag(self, content_data)).toBe(false);
			} finally {
				console.error = original;
			}
			expect(errors).toHaveLength(2);
			expect(content_data.listener_types()).toEqual(ROW_DRAG_TYPES);

			// one own-row drop → exactly one save
			const dt = new FakeDataTransfer();
			dispatch(new FakeEvent('dragstart', handles[2] as FakeEl, dt));
			dispatch(new FakeEvent('drop', rows[0] as FakeEl, dt));
			await settle();
			expect(sort_calls).toHaveLength(1);
			dnd.release_drag_source();

			// a replaced window (re-render) aborted the old set: its re-bind is allowed
			record_window.controller.abort();
			const successor = fake_window(PAGE2_ENTRIES, 6);
			self.record_windows = { rows: successor };
			expect(dnd.bind_row_drag(self, content_data, { source: 'handle' })).toBe(true);
			expect(content_data.listener_types()).toEqual(ROW_DRAG_TYPES);
		});

		test('handle mode: a dragstart that is not on a handle is left alone (text selection)', () => {
			const { self } = page2_portal();
			const { content_data, inputs } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			const dt = new FakeDataTransfer();
			const event = dispatch(new FakeEvent('dragstart', inputs[0] as FakeEl, dt));
			expect(event.prevented).toBe(false);
			expect(dt.types).toEqual([]);
		});

		test('the source gate is re-checked AT the event (view_order set after render)', () => {
			const { self } = page2_portal();
			const { content_data, handles } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			self.view_order = { tipo: 'zzrelmv_date', direction: 'ASC' };
			const dt = new FakeDataTransfer();
			const event = dispatch(new FakeEvent('dragstart', handles[0] as FakeEl, dt));
			expect(event.prevented).toBe(true);
			expect(dt.types).toEqual([]);
		});

		test('foreign dragover/drop (no portal MIME type) are not consumed and reach the ancestor', () => {
			const { self, sort_calls } = page2_portal();
			const { content_data, rows, ancestor_seen } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			for (const type of ['dragover', 'drop']) {
				const dt = new FakeDataTransfer(['Files', 'text/plain'], { 'text/plain': 'x' });
				const event = dispatch(new FakeEvent(type, rows[0] as FakeEl, dt));
				expect(event.prevented).toBe(false);
				expect(event.stopped).toBe(false);
			}
			expect(ancestor_seen).toEqual(['dragover', 'drop']);
			expect(sort_calls).toEqual([]);
		});

		test('own row: dragover marks the target row, drop sends ABSOLUTE keys and is consumed', async () => {
			const { self, sort_calls } = page2_portal();
			const { content_data, rows, handles, ancestor_seen } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			const dt = new FakeDataTransfer();
			dispatch(new FakeEvent('dragstart', handles[2] as FakeEl, dt));

			const over = dispatch(new FakeEvent('dragover', rows[0] as FakeEl, dt));
			expect(over.prevented).toBe(true);
			expect(rows[0]?.classList.contains('dragover')).toBe(true);

			const drop = dispatch(new FakeEvent('drop', rows[0] as FakeEl, dt));
			expect(drop.prevented).toBe(true);
			expect(drop.stopped).toBe(true);
			await Promise.resolve();
			expect(sort_calls).toEqual([
				{ value: { ...(PAGE2_ENTRIES[2] as Locator) }, source_key: 11, target_key: 9 },
			]);
			expect(rows[0]?.classList.contains('dragover')).toBe(false);
			expect(ancestor_seen).toEqual([]);
		});

		test('every target the drop refuses is refused at dragover too (never highlighted)', async () => {
			// twin of the retired legacy on_dragover leg, over the delegated binder: the
			// same refusal list, judged by the ONE decide_drop at dragover AND at drop
			type Built = {
				self: Record<string, unknown>;
				content_data: FakeEl;
				target: FakeEl;
				dt: FakeDataTransfer;
			};
			const own_drag = (index: number) => {
				const page = page2_portal();
				const list = fake_list(page.self);
				dnd.bind_row_drag(page.self, list.content_data, { source: 'handle' });
				const dt = new FakeDataTransfer();
				dispatch(new FakeEvent('dragstart', list.handles[index] as FakeEl, dt));
				expect(dt.types.length, 'the drag started').toBeGreaterThan(0);
				return { ...page, ...list, dt };
			};
			const foreign_drag = (source_overrides: Record<string, unknown>) => {
				const { self: source } = page2_portal(source_overrides);
				const source_list = fake_list(source);
				dnd.bind_row_drag(source, source_list.content_data, { source: 'handle' });
				const page = page2_portal();
				const list = fake_list(page.self);
				dnd.bind_row_drag(page.self, list.content_data, { source: 'handle' });
				const dt = new FakeDataTransfer();
				dispatch(new FakeEvent('dragstart', source_list.handles[0] as FakeEl, dt));
				expect(dt.types.length, 'the drag started').toBeGreaterThan(0);
				return { ...page, ...list, dt };
			};
			const refused: Array<[string, () => Built & { sort_calls: unknown[] }]> = [
				[
					'declared order',
					() => {
						const built = own_drag(2);
						(built.self.context as Record<string, unknown>).declared_order = [
							{ tipo: 'zzrelmv_date', direction: 'ASC' },
						];
						return { ...built, target: built.rows[0] as FakeEl };
					},
				],
				[
					'active view_order',
					() => {
						const built = own_drag(2);
						built.self.view_order = { tipo: 'zzrelmv_date', direction: 'ASC' };
						return { ...built, target: built.rows[0] as FakeEl };
					},
				],
				[
					'own row onto itself',
					() => {
						const built = own_drag(2);
						return { ...built, target: built.rows[2] as FakeEl };
					},
				],
				[
					'own reorder over the list (no target row)',
					() => {
						const built = own_drag(2);
						return { ...built, target: built.content_data };
					},
				],
				[
					'another instance of the SAME tipo not naming it',
					() => {
						const built = foreign_drag({ id: 'portal_p2_twin' });
						return { ...built, target: built.rows[0] as FakeEl };
					},
				],
				[
					'another portal whose draggable_to does not name this tipo',
					() => {
						const built = foreign_drag({
							id: 'other_instance',
							tipo: 'zzrelmv_other',
							properties: { draggable_to: ['zzrelmv_elsewhere'] },
						});
						return { ...built, target: built.rows[0] as FakeEl };
					},
				],
			];
			for (const [label, build] of refused) {
				const { content_data, target, dt, sort_calls } = build();
				const over = dispatch(new FakeEvent('dragover', target, dt));
				const highlighted = content_data.children.some((n) => n.classList.contains('dragover'));
				expect([label, over.prevented, over.stopped, highlighted]).toEqual([
					label,
					false,
					false,
					false,
				]);
				// …and the drop it would have invited is refused by the same decision
				const drop = dispatch(new FakeEvent('drop', target, dt));
				await Promise.resolve();
				expect([label, drop.stopped, sort_calls]).toEqual([label, false, []]);
				dnd.release_drag_source();
			}
		});

		test('a stale drop (window superseded mid-drag) is consumed, never sent, and said once', async () => {
			const { self, sort_calls, record_window } = page2_portal();
			const { content_data, rows, handles, ancestor_seen } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			const dt = new FakeDataTransfer();
			dispatch(new FakeEvent('dragstart', handles[2] as FakeEl, dt));
			record_window.generation = 6; // the list was replaced under the drag
			const { notices, stop } = collect_notices();
			try {
				// dragover: accepted (does not bubble to an ancestor), no notice per tick
				const over = dispatch(new FakeEvent('dragover', rows[0] as FakeEl, dt));
				expect(over.prevented).toBe(true);
				await settle();
				expect(notices).toEqual([]);
				// drop: consumed, nothing sent, ONE resource.conflict notice
				const drop = dispatch(new FakeEvent('drop', rows[0] as FakeEl, dt));
				expect(drop.prevented).toBe(true);
				expect(drop.stopped).toBe(true);
				await settle();
			} finally {
				stop();
			}
			expect(ancestor_seen).toEqual([]);
			expect(sort_calls).toEqual([]);
			expect(notices.map((n) => n.code)).toEqual(['resource.conflict']);
			// its OWN label, rendered — never the generic conflict sentence
			expect(notices[0]?.msg).toBe(served_labels('eng').drag_list_changed);
		});

		test("the stale notice renders in the user's language (label_key passed, not English)", async () => {
			const { self, record_window } = page2_portal();
			const { content_data, rows, handles } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			const dt = new FakeDataTransfer();
			dispatch(new FakeEvent('dragstart', handles[2] as FakeEl, dt));
			record_window.generation = 6;
			const { notices, stop } = collect_notices();
			try {
				await with_labels('spa', async () => {
					dispatch(new FakeEvent('drop', rows[0] as FakeEl, dt));
					await settle();
				});
			} finally {
				stop();
			}
			const spa = served_labels('spa').drag_list_changed;
			expect(spa).not.toBe(served_labels('eng').drag_list_changed);
			expect(notices.map((n) => n.msg)).toEqual([spa]);
		});

		test('move-to-position: dblclick / Enter on the handle HOLD the row until release', () => {
			const { self, record_window } = page2_portal();
			const { content_data, rows, handles } = fake_list(self);
			const opened: Array<{ index: number; entry: unknown; total: unknown; release: () => void }> =
				[];
			dnd.bind_row_drag(self, content_data, {
				source: 'handle',
				open_position: (
					index: number,
					ctx: { entry: unknown; total: unknown; release: () => void },
				) => opened.push({ index, ...ctx }),
			});

			// not on a handle → nothing opened, nothing held
			dispatch(new FakeEvent('dblclick', rows[0] as FakeEl));
			expect(opened).toHaveLength(0);
			expect(record_window.holds).toEqual([]);

			const dbl = dispatch(new FakeEvent('dblclick', handles[1] as FakeEl));
			expect(dbl.prevented).toBe(true);
			expect(dbl.stopped).toBe(true);
			expect(opened).toHaveLength(1);
			expect(opened[0]?.index).toBe(1);
			expect(opened[0]?.entry).toEqual({ ...(PAGE2_ENTRIES[1] as Locator) });
			expect(opened[0]?.total).toBe(12);
			expect(record_window.holds).toEqual(['hold:1:position']);
			opened[0]?.release();
			opened[0]?.release(); // idempotent: one unhold only
			expect(record_window.holds).toEqual(['hold:1:position', 'unhold:1:position']);

			// Enter on a handle reached by Tab: the same path
			const enter = new FakeEvent('keydown', handles[2] as FakeEl);
			enter.key = 'Enter';
			dispatch(enter);
			const other = new FakeEvent('keydown', handles[2] as FakeEl);
			other.key = 'a';
			dispatch(other);
			expect(opened).toHaveLength(2);
			expect(opened[1]?.index).toBe(2);
			opened[1]?.release();
			expect(record_window.holds.slice(2)).toEqual(['hold:2:position', 'unhold:2:position']);

			// a declared/view order switches reorder off: nothing opens, nothing is held
			self.view_order = { tipo: 'zzrelmv_date', direction: 'ASC' };
			dispatch(new FakeEvent('dblclick', handles[0] as FakeEl));
			expect(opened).toHaveLength(2);
			expect(record_window.holds).toHaveLength(4);
		});

		test("move-to-position: a dblclick / Enter on a NESTED list's handle never opens the outer row", () => {
			const { self, record_window } = page2_portal();
			const { content_data, rows, ancestor_seen } = fake_list(self);
			const { inner_handle } = nest_list(rows[0] as FakeEl);
			const opened: number[] = [];
			dnd.bind_row_drag(self, content_data, {
				source: 'handle',
				open_position: (index: number) => opened.push(index),
			});
			const dbl = dispatch(new FakeEvent('dblclick', inner_handle));
			const enter = new FakeEvent('keydown', inner_handle);
			enter.key = 'Enter';
			dispatch(enter);
			expect(dbl.stopped).toBe(false);
			expect(dbl.prevented).toBe(false);
			expect(opened).toEqual([]);
			expect(record_window.holds).toEqual([]);
			// the nested list's own drag start is not the outer row's either
			const dt = new FakeDataTransfer();
			const start = dispatch(new FakeEvent('dragstart', inner_handle, dt));
			expect(start.stopped).toBe(false);
			expect(dt.types).toEqual([]);
			expect(ancestor_seen).toEqual([]); // dblclick/keydown/dragstart: not listened to there
		});

		test('the window signal removes every listener (retire/destroy)', () => {
			const { self, record_window } = page2_portal();
			const { content_data } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'row' });
			expect(content_data.listener_count()).toBeGreaterThan(0);
			record_window.controller.abort();
			expect(content_data.listener_count()).toBe(0);
		});

		test('no row window → nothing bound, loudly', () => {
			const { self } = page2_portal({ record_windows: null });
			const { content_data } = fake_list(self);
			const errors: unknown[] = [];
			const original = console.error;
			console.error = (...args: unknown[]) => errors.push(args);
			try {
				expect(dnd.bind_row_drag(self, content_data, {})).toBe(false);
			} finally {
				console.error = original;
			}
			expect(content_data.listener_count()).toBe(0);
			expect(errors).toHaveLength(1);
		});
	});

	// ── a window retired MID-DRAG releases the drag (tmp + hold) ───────────────────────
	// Retire aborts record_window.signal, which removes the dragend listener: the abort
	// itself must release, or tmp outlives the window (payload, owner, a dead window).
	describe('retire mid-drag releases the drag source', () => {
		afterEach(() => {
			dnd.release_drag_source();
		});

		test('bind_row_drag: abort → tmp cleared, hold released; a successor window keeps its own drag', () => {
			const { self, record_window } = page2_portal();
			const { content_data, handles } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			dispatch(new FakeEvent('dragstart', handles[1] as FakeEl, new FakeDataTransfer()));
			expect(record_window.holds).toEqual(['hold:1:drag']);
			record_window.controller.abort();
			expect(record_window.holds).toEqual(['hold:1:drag', 'unhold:1:drag']);
			expect(dnd.release_drag_source()).toBe(false); // nothing left held (tmp cleared with it)

			// the successor window of the SAME owner: the old window's abort is spent,
			// and retiring ANOTHER window never releases this one's drag
			const successor = fake_window(PAGE2_ENTRIES, 6);
			self.record_windows = { rows: successor };
			const { content_data: next_content, handles: next_handles } = fake_list(self);
			dnd.bind_row_drag(self, next_content, { source: 'handle' });
			dispatch(new FakeEvent('dragstart', next_handles[0] as FakeEl, new FakeDataTransfer()));
			const unrelated = page2_portal();
			dnd.bind_row_drag(unrelated.self, fake_list(unrelated.self).content_data, {
				source: 'handle',
			});
			unrelated.record_window.controller.abort();
			expect(successor.holds).toEqual(['hold:0:drag']);
			expect(dnd.release_drag_source(self)).toBe(true);
		});

		test('bind_tool_row_drag: abort → hold released, tmp cleared', () => {
			const { self, record_window } = page2_portal({ view: 'tool_cataloging_mosaic' });
			const { content_data, rows } = fake_list(self);
			dnd.bind_tool_row_drag(self, content_data);
			dispatch(new FakeEvent('dragstart', rows[2] as FakeEl, new FakeDataTransfer()));
			expect(record_window.holds).toEqual(['hold:2:drag']);
			record_window.controller.abort();
			expect(record_window.holds).toEqual(['hold:2:drag', 'unhold:2:drag']);
			expect(dnd.release_drag_source()).toBe(false);
		});
	});

	describe('touch_pick tap-tap: peek decides, a foreign pick survives', () => {
		const touch_globals: Record<string, unknown> = {};
		beforeAll(() => {
			for (const key of ['matchMedia', 'document']) touch_globals[key] = globals[key];
			globals.matchMedia = () => ({ matches: true });
			const body = new FakeEl('body');
			globals.document = {
				body,
				createElement: (tag: string) => new FakeEl(tag),
			};
		});
		// every case starts with no pick held, whichever case failed before it
		afterEach(() => {
			touch_pick.cancel();
		});
		afterAll(() => {
			touch_pick.cancel();
			for (const key of Object.keys(touch_globals)) {
				if (touch_globals[key] === undefined) delete globals[key];
				else globals[key] = touch_globals[key];
			}
		});

		test('peek() reads the pick without consuming it; as_drop_event() consumes', () => {
			touch_pick.pick('{"a":1}', 'x');
			expect(touch_pick.peek()).toBe('{"a":1}');
			expect(touch_pick.peek()).toBe('{"a":1}');
			expect(touch_pick.active()).toBe(true);
			touch_pick.as_drop_event();
			expect(touch_pick.active()).toBe(false);
			expect(touch_pick.peek()).toBeNull();
		});

		test('a FOREIGN pick tapped on a portal row is not consumed and reaches the ancestor', () => {
			const { self, sort_calls } = page2_portal();
			const { content_data, rows, ancestor_seen } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			// a cataloging card (tool payload: no kind) is held
			const card = JSON.stringify(dnd.get_row_transfer_data({ caller: self, index: 0 }));
			touch_pick.pick(card, '110');
			const event = dispatch(new FakeEvent('click', rows[1] as FakeEl));
			expect(event.stopped).toBe(false);
			expect(touch_pick.active()).toBe(true);
			expect(touch_pick.peek()).toBe(card);
			expect(ancestor_seen).toEqual(['click']);
			expect(sort_calls).toEqual([]);
		});

		test('own pick: tap the handle picks, tap a row places with ABSOLUTE keys', async () => {
			const { self, sort_calls } = page2_portal();
			const { content_data, rows, handles } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			dispatch(new FakeEvent('click', handles[1] as FakeEl));
			expect(touch_pick.active()).toBe(true);
			expect(JSON.parse(touch_pick.peek() as string).kind).toBe(dnd.PORTAL_ROW_KIND);

			const place = dispatch(new FakeEvent('click', rows[2] as FakeEl));
			expect(place.stopped).toBe(true);
			expect(touch_pick.active()).toBe(false);
			await Promise.resolve();
			await Promise.resolve();
			expect(sort_calls).toEqual([
				{ value: { ...(PAGE2_ENTRIES[1] as Locator) }, source_key: 10, target_key: 11 },
			]);
		});

		test('PLACE on a cell that swallows its own click still places (capture phase)', async () => {
			const { self, sort_calls } = page2_portal();
			const { content_data, rows, handles } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			// a list-mode component cell: its own click stops propagation (activate_edit_in_list)
			const cell = (rows[2] as FakeEl).appendChild(new FakeEl('div', ['wrapper_component']));
			const cell_clicks: string[] = [];
			cell.addEventListener('click', (e) => {
				cell_clicks.push(e.type);
				e.stopPropagation();
			});
			dispatch(new FakeEvent('click', handles[1] as FakeEl));
			expect(touch_pick.active()).toBe(true);
			const place = dispatch(new FakeEvent('click', cell));
			expect(place.stopped).toBe(true);
			expect(cell_clicks, 'the placing tap also activated the cell').toEqual([]);
			expect(touch_pick.active()).toBe(false);
			await Promise.resolve();
			await Promise.resolve();
			expect(sort_calls).toEqual([
				{ value: { ...(PAGE2_ENTRIES[1] as Locator) }, source_key: 10, target_key: 11 },
			]);
			// control: without a pick the cell keeps its own click
			dispatch(new FakeEvent('click', cell));
			expect(cell_clicks).toEqual(['click']);
		});

		test('PLACE inside a nested BOUND list is left to that list (capture runs outer-first)', async () => {
			const outer = page2_portal();
			const inner = page2_portal({ id: 'portal_inner' });
			const { content_data, rows, handles } = fake_list(outer.self);
			const { inner_content, inner_row } = nest_list(rows[0] as FakeEl);
			dnd.bind_row_drag(outer.self, content_data, { source: 'handle' });
			dnd.bind_row_drag(inner.self, inner_content, { source: 'handle' });
			// an OUTER pick tapped on the inner row: the inner list refuses a foreign
			// portal row it is not a MOVE target of, the outer must not take it either
			dispatch(new FakeEvent('click', handles[1] as FakeEl));
			expect(touch_pick.active()).toBe(true);
			const tap = dispatch(new FakeEvent('click', inner_row));
			expect(tap.stopped).toBe(false);
			expect(touch_pick.active()).toBe(true);
			await Promise.resolve();
			expect(outer.sort_calls).toEqual([]);
			expect(inner.sort_calls).toEqual([]);
			// control: the same pick placed on an outer row of its own
			dispatch(new FakeEvent('click', rows[2] as FakeEl));
			expect(touch_pick.active()).toBe(false);
			await Promise.resolve();
			await Promise.resolve();
			expect(outer.sort_calls.length).toBe(1);
		});

		test("a tap on a NESTED list's handle never picks the outer row (it bubbles on)", () => {
			const { self, sort_calls } = page2_portal();
			const { content_data, rows, handles, ancestor_seen } = fake_list(self);
			const { inner_handle } = nest_list(rows[0] as FakeEl);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			const tap = dispatch(new FakeEvent('click', inner_handle));
			expect(tap.stopped).toBe(false);
			expect(touch_pick.active()).toBe(false);
			expect(ancestor_seen).toEqual(['click']);
			// the outer row's OWN handle still picks (the refusal is ownership, not a dead binder)
			dispatch(new FakeEvent('click', handles[0] as FakeEl));
			expect(touch_pick.active()).toBe(true);
			expect(JSON.parse(touch_pick.peek() as string).index).toBe(0);
			expect(sort_calls).toEqual([]);
		});

		test('row source: a tap on a control inside the row never picks', () => {
			const { self } = page2_portal();
			const { content_data, inputs } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'row' });
			dispatch(new FakeEvent('click', inputs[0] as FakeEl));
			expect(touch_pick.active()).toBe(false);
		});
	});

	describe('bind_tool_row_drag / bind_portal_drop', () => {
		afterEach(() => {
			dnd.release_drag_source();
		});

		test('tool mosaic: text/plain ONLY (never the portal MIME), gate re-checked at the event', () => {
			const { self, record_window } = page2_portal({ view: 'tool_cataloging_mosaic' });
			const { content_data, rows } = fake_list(self);
			expect(dnd.bind_tool_row_drag(self, content_data)).toBe(true);
			const dt = new FakeDataTransfer();
			const event = dispatch(new FakeEvent('dragstart', rows[1] as FakeEl, dt));
			expect(event.prevented).toBe(false);
			expect(dt.types).toEqual(['text/plain']);
			const payload = JSON.parse(dt.getData('text/plain'));
			expect(dnd.is_portal_payload(payload)).toBe(false);
			expect(payload.locator).toEqual({ ...(PAGE2_ENTRIES[1] as Locator) });
			expect(record_window.holds).toEqual(['hold:1:drag']);
			dispatch(new FakeEvent('dragend', rows[1] as FakeEl, dt));
			expect(record_window.holds).toEqual(['hold:1:drag', 'unhold:1:drag']);
			// no caller_name: the payload names no caller (ts_object publishes nothing)
			expect('caller' in payload).toBe(false);

			self.view = 'mosaic'; // not a tool source any more
			const refused = dispatch(
				new FakeEvent('dragstart', rows[1] as FakeEl, new FakeDataTransfer()),
			);
			expect(refused.prevented).toBe(true);
		});

		test('tool mosaic caller_name: the payload names its caller (ts_add_child_<caller> links the record)', () => {
			const { self } = page2_portal({ view: 'tool_cataloging_mosaic' });
			const { content_data, rows } = fake_list(self);
			expect(dnd.bind_tool_row_drag(self, content_data, { caller_name: 'tool_cataloging' })).toBe(
				true,
			);
			const dt = new FakeDataTransfer();
			dispatch(new FakeEvent('dragstart', rows[1] as FakeEl, dt));
			const payload = JSON.parse(dt.getData('text/plain'));
			expect(payload.caller).toBe('tool_cataloging');
			expect(dnd.is_portal_payload(payload)).toBe(false);
			expect(
				dnd.get_row_transfer_data({ caller: self, index: 0, caller_name: 'tool_cataloging' })
					?.caller,
			).toBe('tool_cataloging');
			expect('caller' in (dnd.get_row_transfer_data({ caller: self, index: 0 }) ?? {})).toBe(false);
		});

		test('wrapper zone: MOVE only; a reorder or a foreign drag bubbles on', () => {
			const { self } = page2_portal();
			const { wrapper, ancestor_seen } = fake_list(self);
			expect(dnd.bind_portal_drop(self, wrapper)).toBe(true);
			expect(dnd.bind_portal_drop(self, wrapper)).toBe(false); // idempotent

			// a MOVE from another portal naming this tipo
			const { self: source } = page2_portal({
				id: 'other_instance',
				tipo: 'zzrelmv_other',
				properties: { draggable_to: ['zzrelmv_portal'] },
			});
			const { content_data: source_content, handles } = fake_list(source);
			dnd.bind_row_drag(source, source_content, { source: 'handle' });
			const dt = new FakeDataTransfer();
			dispatch(new FakeEvent('dragstart', handles[0] as FakeEl, dt));
			const over = dispatch(new FakeEvent('dragover', wrapper, dt));
			expect(over.prevented).toBe(true);
			expect(wrapper.classList.contains('drop_target')).toBe(true);
			dnd.release_drag_source();

			// own reorder payload over the wrapper (no row): not the wrapper's business
			const { content_data, handles: own_handles } = fake_list(self);
			dnd.bind_row_drag(self, content_data, { source: 'handle' });
			const own = new FakeDataTransfer();
			dispatch(new FakeEvent('dragstart', own_handles[0] as FakeEl, own));
			ancestor_seen.length = 0;
			wrapper.classList.remove('drop_target');
			const own_over = dispatch(new FakeEvent('dragover', wrapper, own));
			expect(own_over.prevented).toBe(false);
			expect(wrapper.classList.contains('drop_target')).toBe(false);
			// a foreign file drag
			const file_over = dispatch(
				new FakeEvent('dragover', wrapper, new FakeDataTransfer(['Files'])),
			);
			expect(file_over.prevented).toBe(false);
			expect(ancestor_seen).toEqual(['dragover', 'dragover']);
		});
	});

	describe('bind_portal_drop — the wrapper DROP executes the MOVE', () => {
		afterEach(() => {
			dnd.release_drag_source();
		});

		/** A real-prototype target bound on a wrapper, and a registered real-prototype source. */
		function wrapper_move() {
			const source_door = new FakeSaveDoor('zzrelmv_source');
			const target_door = new FakeSaveDoor('zzrelmv_target');
			const stored = source_door.seed({ section_tipo: 'zzrelmv10', section_id: '5' }, 7);
			const source = make_portal({
				id: 'source_instance',
				tipo: 'zzrelmv_source',
				door: source_door,
			});
			const target = make_portal({
				id: 'target_instance',
				tipo: 'zzrelmv_target',
				door: target_door,
			});
			register('zz_client_relation_move_wrapper_source', source);
			const ancestor = new FakeEl('div', ['ts_object_term']);
			const wrapper = ancestor.appendChild(new FakeEl('div', ['wrapper_component']));
			const ancestor_seen: string[] = [];
			for (const type of ['dragover', 'drop']) {
				ancestor.addEventListener(type, (e) => ancestor_seen.push(e.type));
			}
			expect(dnd.bind_portal_drop(target, wrapper)).toBe(true);
			const payload = {
				kind: dnd.PORTAL_ROW_KIND,
				locator: { ...stored },
				paginated_key: 0,
				index: 0,
				source_id: 'source_instance',
				source_tipo: 'zzrelmv_source',
				draggable_to: ['zzrelmv_target'],
				window_generation: 1,
			};
			return { source_door, target_door, stored, wrapper, ancestor_seen, payload };
		}
		function portal_transfer(payload: unknown) {
			const json = JSON.stringify(payload);
			return new FakeDataTransfer([dnd.PORTAL_ROW_MIME, 'text/plain'], {
				[dnd.PORTAL_ROW_MIME]: json,
				'text/plain': json,
			});
		}

		test('a MOVE dropped on the wrapper links into the target, then unlinks the source BY ID', async () => {
			const { source_door, target_door, wrapper, ancestor_seen, payload } = wrapper_move();
			wrapper.classList.add('drop_target');
			const drop = dispatch(new FakeEvent('drop', wrapper, portal_transfer(payload)));
			expect(drop.prevented).toBe(true);
			expect(drop.stopped).toBe(true);
			expect(wrapper.classList.contains('drop_target')).toBe(false);
			await settle();
			expect(target_door.items).toHaveLength(1);
			expect(target_door.items[0]?.locator.section_id).toBe('5');
			expect(target_door.items[0]?.locator.from_component_tipo).toBe('zzrelmv_target');
			expect(source_door.batches).toEqual([[{ action: 'remove', id: 7, value: null }]]);
			expect(source_door.items).toHaveLength(0);
			expect(source_door.door_refusals).toEqual([]);
			expect(ancestor_seen).toEqual([]);
			expect(alerts).toEqual([]);
		});

		test('a refused MOVE on the wrapper leaves the source untouched', async () => {
			const { source_door, target_door, wrapper, payload } = wrapper_move();
			target_door.refuse_insert = () => true;
			const drop = dispatch(new FakeEvent('drop', wrapper, portal_transfer(payload)));
			expect(drop.prevented).toBe(true);
			await settle();
			expect(target_door.items).toHaveLength(0);
			expect(source_door.batches).toHaveLength(0);
			expect(source_door.items).toHaveLength(1);
			expect(alerts).toHaveLength(1);
		});

		test('an own-reorder, a foreign-portal or a non-portal drop on the wrapper is NOT stopped', async () => {
			const { source_door, target_door, wrapper, ancestor_seen, payload } = wrapper_move();
			const drops = [
				// the target's OWN row (a reorder needs a row: not the wrapper's business)
				portal_transfer({
					...payload,
					source_id: 'target_instance',
					source_tipo: 'zzrelmv_target',
				}),
				// another portal that does not name this tipo
				portal_transfer({ ...payload, draggable_to: ['zzrelmv_elsewhere'] }),
				// the same JSON WITHOUT the portal MIME type (a file / text drag)
				new FakeDataTransfer(['text/plain'], { 'text/plain': JSON.stringify(payload) }),
			];
			// the two portal-MIME drops are OURS: the default text drop is blocked
			// (prevented) but never stopped; the MIME-less one is foreign: untouched
			const expected_prevented: boolean[] = [true, true, false];
			drops.forEach((dt, i) => {
				const drop = dispatch(new FakeEvent('drop', wrapper, dt));
				expect([i, drop.prevented, drop.stopped]).toEqual([
					i,
					expected_prevented[i] === true,
					false,
				]);
			});
			await settle();
			expect(ancestor_seen).toEqual(['drop', 'drop', 'drop']);
			expect(target_door.batches).toHaveLength(0);
			expect(source_door.batches).toHaveLength(0);
		});
	});

	// ── LEGACY drag symbols: SHRINK-ONLY (empty since stage 5 of the row-box WC) ──
	// (engineering/wire_contract/WC-2026-10-30-section-record-row-box.md, stage-3
	// addendum). The kind-less payload upgrade accepts a weaker shape than the
	// delegated core; if stage 5 slips, this list is where it shows.
	//  - THE BANK IS THE CONTRACT, not this file: the legacy set must EQUAL the WC
	//    entry's "Legacy, removed at stage 5" list, so growing it is a wire-contract
	//    edit (engineering/WIRE_CONTRACT.md), never a one-line test change. A removed
	//    symbol leaves both in the same change.
	//  - THE CLASSIFICATION IS TOTAL, not a name prefix: every top-level binding of
	//    drag_and_drop.js — any declaration form (`function`, `const`/`let`/`var` of a
	//    function, an arrow or a value, `class`) and any name — is classified exactly
	//    once as DELEGATED_CORE_EXPORTS, CORE_INTERNALS or LEGACY_DRAG_SYMBOLS. An
	//    unclassified binding is red, so a new legacy helper cannot hide under an
	//    off-convention name or shape.
	// Empty since stage 5: every legacy symbol left with its last caller. Shrink-only —
	// a new entry is a WC edit first.
	const LEGACY_DRAG_SYMBOLS: ReadonlyMap<string, string> = new Map([]);
	/**
	 * The delegated (stage-3) export surface of drag_and_drop.js — NOT legacy. A new
	 * export must be added here (core) or to LEGACY_DRAG_SYMBOLS (legacy): the census
	 * below compares the REAL module namespace against the union, both ways.
	 */
	const DELEGATED_CORE_EXPORTS: ReadonlySet<string> = new Set([
		'PORTAL_ROW_MIME',
		'PORTAL_ROW_KIND',
		'TOOL_ROW_SOURCES',
		'can_reorder',
		'can_view_sort',
		'can_save_view_order',
		'declared_order_of', // the ONE reader of context.declared_order (gates + O2 order indicator)
		'can_drag_out',
		'can_tool_source',
		'is_portal_payload',
		'decide_drop',
		'get_row_transfer_data',
		'release_drag_source',
		'bind_row_drag',
		'bind_tool_row_drag',
		'bind_portal_drop',
		'move_to_position_decision',
		'on_drop', // the ONE drop adapter (touch_pick)
	]);
	/** The non-exported core helpers of drag_and_drop.js (the rest of the total classification). */
	const CORE_INTERNALS: ReadonlySet<string> = new Set([
		'tmp',
		'has_declared_order',
		'draggable_to_of',
		'parse_payload',
		'has_portal_type',
		'row_window_of',
		'target_entry',
		'build_row_payload',
		'event_element',
		'clear_marks',
		'set_drag_source',
		'release_window_drag',
		'notify_stale',
		'perform_drop',
		'is_tap_on_control',
		'resolve_source_row',
		'own_handle',
		'bound_row_windows',
		'innermost_row_binding',
		'claim_row_binding',
		'bound_drop_wrappers',
		'drop_decision_of',
	]);

	/**
	 * Every TOP-LEVEL binding a module declares, by any declaration form. Comments,
	 * strings and template literals are blanked, nested scopes dropped (brace/paren/
	 * bracket depth, `${…}` aware); a top-level destructuring is reported in
	 * `unparsed`, and so is a multi-binding `const a = 1, b = 2` (the gate refuses
	 * both rather than missing their names).
	 */
	function top_level_bindings(src: string): { names: string[]; unparsed: string[] } {
		let out = '';
		let depth = 0;
		let mode: 'code' | 'tpl' = 'code';
		const tpl_return: number[] = [];
		for (let i = 0; i < src.length; i++) {
			const c = src[i] as string;
			const next = src[i + 1];
			if (mode === 'tpl') {
				if (c === '\\') {
					i++;
				} else if (c === '`') {
					mode = 'code';
					out += ' ';
				} else if (c === '$' && next === '{') {
					tpl_return.push(depth);
					depth++;
					i++;
					mode = 'code';
				} else {
					out += c === '\n' ? '\n' : ' ';
				}
				continue;
			}
			if (c === '/' && next === '/') {
				const end = src.indexOf('\n', i);
				i = end === -1 ? src.length : end - 1;
			} else if (c === '/' && next === '*') {
				const end = src.indexOf('*/', i + 2);
				const stop = end === -1 ? src.length : end + 2;
				out += src.slice(i, stop).replace(/[^\n]/g, ' ');
				i = stop - 1;
			} else if (c === "'" || c === '"') {
				let j = i + 1;
				while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
				out += ' ';
				i = j;
			} else if (c === '`') {
				mode = 'tpl';
				out += ' ';
			} else if (c === '{' || c === '(' || c === '[') {
				out += depth === 0 ? c : ' ';
				depth++;
			} else if (c === '}' || c === ')' || c === ']') {
				depth--;
				if (c === '}' && tpl_return.length > 0 && depth === tpl_return[tpl_return.length - 1]) {
					tpl_return.pop();
					mode = 'tpl';
				}
				out += depth === 0 && mode === 'code' ? c : ' ';
			} else {
				out += depth === 0 || c === '\n' ? c : ' ';
			}
		}
		const names: string[] = [];
		const unparsed: string[] = [];
		for (const m of out.matchAll(
			/(?<=^|[;\s])(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*(\w+)\s*\(|class\s+(\w+))/g,
		))
			names.push((m[1] ?? m[2]) as string);
		for (const m of out.matchAll(
			/(?<=^|[;\s])(?:export\s+)?(?:const|let|var)\s+([^=;\n]*?)(?=\s*(?:=|;|$))/gm,
		)) {
			const bound = (m[1] as string).trim();
			if (/^\w+$/.test(bound)) names.push(bound);
			else unparsed.push(bound || '(destructuring)');
		}
		// a top-level comma is a multi-binding declaration (`const a = 1, b = 2`): its
		// later names would be missed, so it is refused as well
		for (const line of out.split('\n')) if (line.includes(',')) unparsed.push(line.trim());
		return { names, unparsed };
	}

	/** The WC entry's "Legacy, removed at stage 5" list (the bank of the legacy set). */
	function wc_legacy_list(): string[] {
		const wc = readFileSync(
			join(REPO_ROOT, 'engineering/wire_contract/WC-2026-10-30-section-record-row-box.md'),
			'utf8',
		);
		const start = wc.indexOf('**Legacy, removed at stage 5:**');
		const end = wc.indexOf('— pinned shrink-only', start);
		expect(start).toBeGreaterThan(-1);
		expect(end).toBeGreaterThan(start);
		return [...wc.slice(start, end).matchAll(/`(\w+)`/g)].map((m) => m[1] as string);
	}

	describe('LEGACY drag symbols are pinned shrink-only', () => {
		const drag_source = () =>
			readFileSync(join(CLIENT_ROOT, 'dedalo/core/component_portal/js/drag_and_drop.js'), 'utf8');

		test('the binding scanner sees every declaration form (positive control)', () => {
			const probe = [
				'\timport {x} from "./x.js"',
				'const a = 1',
				'function named(p) { const inner = {k: [1, 2]}; return inner }',
				'export const arrow = (p) => { let nested = `t ${ {o: 1}.o } }` }',
				'let plain',
				'var v = "a // not a comment { "',
				'/* const in_comment = 1 */ class K {}',
				'export async function af() {}',
				'// const commented = 2',
				'const x2 = function() {}, y2 = 3',
				'let {d1, d2} = obj',
			].join('\n');
			const { names, unparsed } = top_level_bindings(probe);
			expect(names.sort()).toEqual(['K', 'a', 'af', 'arrow', 'named', 'plain', 'v', 'x2'].sort());
			// the multi-binding line and the destructuring are refused, not missed
			expect(unparsed).toHaveLength(2);
		});

		test('every top-level binding of drag_and_drop.js is classified exactly once (total)', () => {
			const { names, unparsed } = top_level_bindings(drag_source());
			expect(unparsed).toEqual([]);
			// the scanner is not blind: every real export is among what it found
			for (const name of Object.keys(dnd))
				expect([name, names.includes(name)]).toEqual([name, true]);
			const classes = (name: string) =>
				[
					DELEGATED_CORE_EXPORTS.has(name),
					CORE_INTERNALS.has(name),
					LEGACY_DRAG_SYMBOLS.has(name),
				].filter(Boolean).length;
			for (const name of names) expect([name, classes(name)]).toEqual([name, 1]);
			// …and no list names a binding that no longer exists (a removal shrinks it)
			const declared = new Set(names);
			for (const name of [
				...DELEGATED_CORE_EXPORTS,
				...CORE_INTERNALS,
				...LEGACY_DRAG_SYMBOLS.keys(),
			])
				expect([name, declared.has(name)]).toEqual([name, true]);
			expect(new Set(names).size).toBe(names.length); // no double declaration
		});

		test('the legacy set EQUALS the wire-contract bank (growth is a WC edit)', () => {
			expect([...LEGACY_DRAG_SYMBOLS.keys()].sort()).toEqual(wc_legacy_list().sort());
			for (const reason of LEGACY_DRAG_SYMBOLS.values()) expect(reason.length).toBeGreaterThan(20);
		});

		test('the module export set equals DELEGATED_CORE_EXPORTS ∪ exported legacy symbols (growth is red)', () => {
			const exported = Object.keys(dnd).sort();
			const source = drag_source();
			const exported_legacy = [...LEGACY_DRAG_SYMBOLS.keys()].filter((name) =>
				new RegExp(`^export const ${name} = `, 'm').test(source),
			);
			const expected = [...DELEGATED_CORE_EXPORTS, ...exported_legacy].sort();
			expect(exported).toEqual(expected);
			// the two lists are disjoint: a symbol is core OR legacy, never both
			for (const name of LEGACY_DRAG_SYMBOLS.keys())
				expect([name, DELEGATED_CORE_EXPORTS.has(name)]).toEqual([name, false]);
		});
	});

	// ── declared order: the server's `context.declared_order` is read in ONE place ──────
	// drag_and_drop.js `declared_order_of` (and `has_declared_order` over it) is the client's
	// one authority for "this portal's order is the ontology's" (engineering/wire_contract/WC-2026-10-31-portal-order-model.md).
	// Any other read of `declared_order` under client/ or tools/ ** /js is a second,
	// driftable copy of that predicate: red. Comments are prose, not reads.
	describe('declared_order is read only by declared_order_of', () => {
		/** Code lines (comment lines dropped) that mention `declared_order`. */
		function declared_order_reads(text: string): string[] {
			return text.split('\n').filter((line) => {
				const trimmed = line.trim();
				if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*'))
					return false;
				return /\bdeclared_order\b/.test(line.replace(/\/\/.*$/, ''));
			});
		}

		/**
		 * The ONE named writer outside the module: the browser suite BUILDS the declared-order
		 * situation by injecting the server field on a live instance's context (no ontology node
		 * may be created for it — engineering/wire_contract/WC-2026-10-30-section-record-row-box.md,
		 * stage 5). It never reads the field: declared_order_of still decides. Shrink-only; a
		 * listed file that no longer mentions the field is red.
		 */
		const DECLARED_ORDER_SITUATION_WRITERS = new Map([
			[
				'client/dedalo/test/client/js/test_portal_row_drag.js',
				'injects context.declared_order to build the no-source-under-declared-order situation',
			],
			[
				'client/dedalo/test/client/js/test_portal_order.js',
				'injects context.declared_order to build the declared-order indicator / no-save / no-source situation (stage O2)',
			],
		]);

		test('no client/tools file outside drag_and_drop.js reads declared_order', () => {
			const dnd_path = join(CLIENT_ROOT, 'dedalo/core/component_portal/js/drag_and_drop.js');
			const offenders: string[] = [];
			const writers_seen = new Set<string>();
			for (const file of census_files()) {
				if (file === dnd_path) continue;
				const reads = declared_order_reads(readFileSync(file, 'utf8'));
				const repo_path = relative(REPO_ROOT, file);
				if (DECLARED_ORDER_SITUATION_WRITERS.has(repo_path)) {
					if (reads.length > 0) writers_seen.add(repo_path);
					// a writer may only ASSIGN the field, never read it: the line is an
					// assignment AND nothing right of its `=` mentions the field
					const non_assignments = reads.filter((line) => {
						const match = /\.declared_order\s*=(?!=)/.exec(line);
						if (!match) return true;
						const rhs = line.slice(match.index + match[0].length);
						return declared_order_reads(rhs).length > 0;
					});
					if (non_assignments.length > 0)
						offenders.push(`${repo_path}: ${non_assignments[0]?.trim()}`);
					continue;
				}
				if (reads.length > 0) offenders.push(`${repo_path}: ${reads[0]?.trim()}`);
			}
			expect(offenders).toEqual([]);
			expect([...writers_seen].sort()).toEqual([...DECLARED_ORDER_SITUATION_WRITERS.keys()].sort());
		});

		test('the situation-writer list is shrink-only and every entry is reasoned', () => {
			expect(DECLARED_ORDER_SITUATION_WRITERS.size, 'shrink-only').toBeLessThanOrEqual(2);
			for (const reason of DECLARED_ORDER_SITUATION_WRITERS.values())
				expect(reason.length).toBeGreaterThan(20);
		});

		test('inside drag_and_drop.js, only the declared_order_of body reads it', () => {
			const source = readFileSync(
				join(CLIENT_ROOT, 'dedalo/core/component_portal/js/drag_and_drop.js'),
				'utf8',
			);
			const start = source.indexOf('export const declared_order_of = function');
			const end = source.indexOf('}//end declared_order_of');
			expect(start).toBeGreaterThan(-1);
			expect(end).toBeGreaterThan(start);
			// the predicate really reads it…
			expect(declared_order_reads(source.slice(start, end)).length).toBeGreaterThan(0);
			// …and nothing else in the module does
			const outside = source.slice(0, start) + source.slice(end);
			expect(declared_order_reads(outside)).toEqual([]);
		});
	});

	// ────────────────────────────────────────────────────────────────────────────────────
	describe('the server premise the client id-guards rest on', () => {
		// If this relaxes, the client guards above stop being belt-and-braces and become
		// the only thing between a curator and an emptied component. A comment that states
		// a false premise is a defect here, so the premise is pinned mechanically.
		test("save_component.ts still refuses an id-less 'remove'", () => {
			expect(unnamedRemoveRefusal([{ action: 'remove', id: null, value: null }])).toContain(
				'must name the item id',
			);
			expect(
				unnamedRemoveRefusal([{ action: 'remove', id: undefined, value: null }]),
			).not.toBeNull();
			expect(unnamedRemoveRefusal([{ action: 'remove', id: '', value: null }])).not.toBeNull();
			expect(unnamedRemoveRefusal([{ action: 'remove', id: 7, value: null }])).toBeNull();
		});
	});

	// ────────────────────────────────────────────────────────────────────────────────────
	// THE CENSUS — TOTAL over client/ and tools/ ** /js, derived from the tree, never a list.
	//
	// A `link_record` / `link_records` call whose answer is thrown away is the P0-11 shape
	// in miniature: both functions REPORT refusals instead of throwing, so a discarded
	// return value is a refusal nobody will ever see. The rule is mechanical: the call
	// expression may not START a statement.
	// ────────────────────────────────────────────────────────────────────────────────────

	/**
	 * SHRINK-ONLY. Every entry is a live discarded-answer call site that this change did
	 * not own. A file whose count DROPS is red too — fix it and delete its row.
	 */
	const DISCARDED_ANSWER_EXEMPTIONS: ReadonlyArray<{
		path: string;
		count: number;
		reason: string;
	}> = [];

	/** Every .js file under client/, plus tools/ ** /js/. Derived by walking the tree. */
	function census_files(): string[] {
		const found: string[] = [];
		const walk = (dir: string, keep: (file: string) => boolean): void => {
			for (const entry of readdirSync(dir)) {
				const full = join(dir, entry);
				if (statSync(full).isDirectory()) {
					walk(full, keep);
					continue;
				}
				if (entry.endsWith('.js') && keep(full)) found.push(full);
			}
		};
		walk(CLIENT_ROOT, () => true);
		walk(TOOLS_ROOT, (file) => file.includes(`${'/'}js${'/'}`));
		return found.sort();
	}

	/**
	 * Does this line DISCARD the answer? Yes when the call expression starts the statement:
	 * the trimmed line, with a leading `await ` removed, begins with the callee chain.
	 * A line that opens with `const`, `let`, `return`, `if (`, `=`, … consumes it.
	 */
	const CALL_RE = /\.link_records?\s*\(/;
	const DISCARDS_RE = /^[\w$.?()[\]'"]*\.link_records?\s*\(/;
	function discards(line: string): boolean {
		const trimmed = line.trim();
		// comments and docblocks are prose, not call sites
		if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*'))
			return false;
		if (!CALL_RE.test(trimmed)) return false;
		const statement = trimmed.startsWith('await ') ? trimmed.slice(6).trim() : trimmed;
		return DISCARDS_RE.test(statement);
	}

	describe('census: no link_record/link_records call site discards its answer', () => {
		test('the census is total and the exemption list is exactly the live discards', () => {
			const counts = new Map<string, number>();
			for (const file of census_files()) {
				const lines = readFileSync(file, 'utf8').split('\n');
				let n = 0;
				for (const line of lines) if (discards(line)) n++;
				if (n > 0) counts.set(relative(REPO_ROOT, file), n);
			}

			const declared = new Map(DISCARDED_ANSWER_EXEMPTIONS.map((e) => [e.path, e.count]));
			const unexpected = [...counts].filter(([path, n]) => (declared.get(path) ?? 0) !== n);
			const stale = [...declared].filter(([path, n]) => (counts.get(path) ?? 0) !== n);

			expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] });
		});

		test('the census actually scans the files that hold the fixed call sites', () => {
			// A census that silently matched nothing would be green and worthless.
			const files = census_files().map((f) => relative(REPO_ROOT, f));
			expect(files).toContain('client/dedalo/core/component_portal/js/drag_and_drop.js');
			expect(files).toContain('client/dedalo/core/component_portal/js/component_portal.js');
			expect(files.some((f) => f.startsWith('tools/'))).toBe(true);
			// and that its discard rule can actually fire
			expect(discards('\t\t\tself.caller?.link_record(value)')).toBe(true);
			expect(discards('\t\t\tawait component_tags_reference.link_record(new_locator);')).toBe(true);
			expect(discards('\t\t\tconst outcome = await self.link_records([data_parse.locator])')).toBe(
				false,
			);
			expect(
				discards('*  - Default (no custom event): calls self.caller.link_record(locator)'),
			).toBe(false);
		});
	});
}

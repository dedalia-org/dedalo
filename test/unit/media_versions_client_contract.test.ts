/**
 * The media-versions PANEL's three client-side contracts with the engine.
 *
 * All were invisible from the server side — the
 * build really did succeed, the API really did answer 'ok', and the panel still
 * sat blinking "Processing" forever. What failed was the completion step.
 *
 * 1. NO 'force_save'. PHP's panel finished a build by asking the component to
 *    save, so the new files_info would reach the record. The TS engine persists
 *    it on the build path itself, and `saveComponentData` REFUSES unknown save
 *    actions loudly — so that call could only ever 500. Asserted from both ends:
 *    the engine still refuses it (the refusal is the contract, not an accident),
 *    and no client sends it.
 *
 * 2. The refresh after a mutation must NOT destroy dependencies. The default
 *    `refresh()` destroys them, which nulls `main_element.context` — and the
 *    grid's re-render reads `main_element.context.features.default_quality` on
 *    its first line, so it threw before repainting a single cell. Every
 *    mutating path in the panel (build, delete_version, delete_quality,
 *    sync_files) therefore passes `destroy: false`.
 *
 * 3. BOTH SIDES OF THE UNSYNC COMPARISON COME FROM ONE ANSWER. The panel warns
 *    "files info data is unsync" when the record's stored files_info and the
 *    disk scan disagree. It took the disk side live and the DB side from the
 *    COMPONENT'S CACHED DATA — a snapshot from when the tool opened that no
 *    refresh re-reads — so every delete raised a warning about a record that was
 *    perfectly in sync, and a page reload made it vanish. `get_files_info` now
 *    returns `files_info_db` beside the scan, and the client reads the DB side
 *    only from there. Gated on the SERVER side (the field is emitted, and it is
 *    the stored value, not the scan) because that is the half a refactor would
 *    quietly drop.
 *
 * The first contracts are static source assertions — exactly the lines a future edit
 * would silently reintroduce. The mutating actions are RUN, at the end of the file.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { getFilesInfo } from '../../tools/tool_media_versions/server/media_versions.ts';
import {
	FakeNode,
	fakeElement,
	type ServedToolClient,
	serveToolClient,
} from '../helpers/served_tool_client.ts';

const REPO_ROOT = join(import.meta.dir, '../..');
const RENDER_JS = join(REPO_ROOT, 'tools/tool_media_versions/js/render_tool_media_versions.js');
const TOOL_JS = join(REPO_ROOT, 'tools/tool_media_versions/js/tool_media_versions.js');

describe('media-versions panel ↔ engine contract', () => {
	test("the engine refuses 'force_save' — the reason the client must not send it", async () => {
		// The seeded test3/1 (a save never creates a record — a nonexistent one would
		// be refused resource.not_found before the action check, WC-2026-11-10-save-never-creates).
		// The refusal rolls the save's transaction back, so nothing is written. If this
		// ever starts succeeding, 'force_save' became a real action and the client rule
		// below can be revisited.
		await expect(
			saveComponentData({
				componentTipo: 'test94',
				sectionTipo: 'test3',
				sectionId: 1,
				lang: 'lg-nolan',
				changedData: [{ action: 'force_save' } as never],
				userId: -1,
			} as never),
		).rejects.toThrow(/force_save/);
	});

	test('no client file sends a force_save', () => {
		for (const file of [RENDER_JS, TOOL_JS]) {
			const source = readFileSync(file, 'utf8');
			// The comment explaining WHY it is gone is allowed; a save call is not.
			const calls = source.match(/action\s*:\s*'force_save'/g) ?? [];
			expect(calls).toEqual([]);
		}
	});

	test('every refresh in the panel keeps its dependencies alive', () => {
		const source = readFileSync(RENDER_JS, 'utf8');
		// A BARE self.refresh() takes the destroying default — the exact defect.
		// It must not exist here; options are always explicit.
		expect(source.match(/self\.refresh\(\s*\)/g) ?? []).toEqual([]);
		// And every options block must say destroy:false.
		const blocks = source.match(/self\.refresh\(\{[^}]*\}\)/g) ?? [];
		expect(blocks.length).toBeGreaterThan(0);
		const destroying = blocks.filter((block) => !/destroy\s*:\s*false/.test(block));
		expect(destroying).toEqual([]);
	});

	test('get_files_info carries the STORED files_info beside the disk scan', async () => {
		// test94 on the canonical test3 playground: no media on disk, and the
		// record stores none either. Both sides must still be present and be
		// ARRAYS — the panel compares their lengths, so an absent field would read
		// as "0 entries" and silently un-warn a component that needs Regenerate.
		const response = (await getFilesInfo({
			options: { tipo: 'test94', section_tipo: 'test3', section_id: 1 },
			userId: -1,
		} as never)) as unknown as { data: { files_info: unknown; files_info_db: unknown } };
		expect(Array.isArray(response.data.files_info)).toBe(true);
		expect(Array.isArray(response.data.files_info_db)).toBe(true);
	});

	/**
	 * THE DELETE WIRING (2026-08-07). Deleting a master must re-source the derived
	 * tiers before the re-scan — the operator's decision 3. The ordering and the
	 * only-when-the-master-changed guard are gated on the core
	 * (media_two_masters.test.ts, driving `deleteAndResyncCore`), but the WIRING
	 * had no gate at all: stubbing both tool call sites left the whole media suite
	 * green. Source assertions, because driving the handler needs a stored media
	 * record; they pin exactly the regression — a handler that deletes without
	 * re-sourcing, or that swallows the rebuild failure.
	 */
	test('both delete actions go through deleteAndResyncCore, never a bare delete', () => {
		const source = readFileSync(
			join(REPO_ROOT, 'tools/tool_media_versions/server/media_versions.ts'),
			'utf8',
		);
		// Two handlers, two calls.
		expect((source.match(/deleteAndResyncCore\(/g) ?? []).length).toBe(2);
		// The bare cores bypass the rebuild — they must not be reachable from here.
		expect(source).not.toContain('deleteQualityCore(');
		expect(source).not.toContain('deleteVersionCore(');
	});

	test('a failed rebuild reaches the operator through msg, not only errors[]', () => {
		const source = readFileSync(
			join(REPO_ROOT, 'tools/tool_media_versions/server/media_versions.ts'),
			'utf8',
		);
		// render_tool_media_versions.js prints `msg` only when result===false, and
		// tool_media_versions.js delete_quality resolves `response.result` alone —
		// so `errors` on a successful delete is unreachable by the operator.
		expect((source.match(/withRebuildFailure\(/g) ?? []).length).toBe(3); // 2 uses + the definition
		// …and so is the fact that MORE FILES LEFT THE TIER than the operator named:
		// deleting a tier's own file takes its alternate-extension twins with it
		// (a twin is a companion, not an independent version — processing.ts
		// retireOrphanTwins), and one click removing a file nobody mentioned must be
		// said out loud in the SAME field, for the same reason.
		expect((source.match(/withRetiredTwins\(/g) ?? []).length).toBe(3);
		expect(source).toContain('retired: outcome.retired');
	});

	/**
	 * BUILD_VERSION'S TWO EXTENSION ARGUMENTS (2026-08-07, decision D8/Q4).
	 *
	 * The handler used to read `extension` and thread it in as the SOURCE selector
	 * (which master file to build FROM). It reads like a target, so an API caller
	 * sending `extension:'avif'` got a jpg built from whichever master that
	 * extension happened to resolve — a silent wrong answer, not an error. It is
	 * HARD-REMOVED with no alias: the client never sent it
	 * (tool_media_versions.js posts tipo/section/quality/async only), so nothing in
	 * the repo loses a capability, and a caller that did send it now gets the
	 * documented `target_extension` instead of a lie.
	 *
	 * Source assertions, scoped to the buildVersion FUNCTION BODY: `extension` is a
	 * legitimate argument of delete_version and conform_headers, where it really
	 * does name a file on disk, so a file-wide grep would be both a false positive
	 * here and a false negative there.
	 */
	describe('build_version: target_extension in, extension out', () => {
		/** The buildVersion handler's body — brace-matched, so the scan cannot drift. */
		function buildVersionBody(): string {
			const source = readFileSync(
				join(REPO_ROOT, 'tools/tool_media_versions/server/media_versions.ts'),
				'utf8',
			)
				// Comments first: the header above this handler EXPLAINS the removed
				// argument by name, and prose must never satisfy or trip a source gate.
				.replace(/\/\*[\s\S]*?\*\//g, '')
				.replace(/(^|[^:])\/\/.*$/gm, '$1');
			const start = source.indexOf('export async function buildVersion(');
			expect(start).toBeGreaterThan(-1);
			const open = source.indexOf('{', start);
			let depth = 0;
			for (let i = open; i < source.length; i++) {
				if (source[i] === '{') depth++;
				else if (source[i] === '}') {
					depth--;
					if (depth === 0) return source.slice(open, i + 1);
				}
			}
			throw new Error('buildVersion: unbalanced body');
		}

		test('the handler reads target_extension and threads it to the core', () => {
			const body = buildVersionBody();
			expect(body).toContain('ctx.options.target_extension');
			expect(body).toMatch(/buildVersionCore\(/);
		});

		test('the handler no longer reads `extension` — hard removal, no alias', () => {
			const body = buildVersionBody();
			// `options.extension` in THIS handler could only ever be the source
			// selector again; the source selector is not the caller's to choose (it is
			// resolved from the disk by resolveMaster).
			expect(body).not.toMatch(/options\.extension\b/);
			expect(body).not.toMatch(/options\[['"]extension['"]\]/);
		});

		test('the other handlers keep their own `extension` (positive control)', () => {
			// Without this, the removal above would also pass on a file that lost the
			// argument everywhere — delete_version's extension names the FILE to move
			// and is not the same question at all.
			const source = readFileSync(
				join(REPO_ROOT, 'tools/tool_media_versions/server/media_versions.ts'),
				'utf8',
			);
			expect(source).toMatch(/options\.extension\b/);
		});

		test('a twin the host cannot write reaches the operator: errors + summary', () => {
			const body = buildVersionBody();
			// The tier BUILT, so the envelope stays ok:true — a THROW here would tell
			// the operator nothing was produced when the tier and its jpg were. The
			// refusal therefore travels in the PAYLOAD the panel renders.
			expect(body).toMatch(/errors:\s*built\.errors/);
			expect(body).toMatch(/built\.errors\.length/);
			expect(body).toMatch(/return ok\(/);
			expect(body).not.toMatch(/result:\s*false/);
		});
	});

	/**
	 * THE 3D THUMB IS CAPTURED, NOT BUILT (2026-08-08).
	 *
	 * For component_3d the thumb tier is a resize of the record's POSTERFRAME
	 * (DEDALO_QUALITY_THUMB: "3d | Will render the posterframe"), and a posterframe
	 * of a mesh can only come from something that can RENDER a mesh. Nothing on the
	 * server can: the panel's gear therefore has to drive the browser's viewer
	 * (component_3d.create_posterframe → service_upload → move_file_to_dir) and let
	 * the engine derive the thumb from the file it binds.
	 *
	 * Sending that click to `build_version` instead is not a missing feature but a
	 * MEASURED failure: the generic image branch handed `3d/web/0/<id>.glb` to
	 * ImageMagick and the operator got `identify: no decode delegate for this image
	 * format` in an alert. The server half now refuses that (tool_posterframe.test.ts
	 * — build_version thumb), so this is the half that keeps the panel from asking.
	 */
	test('a component_3d thumb click captures the posterframe from the viewer', () => {
		const source = readFileSync(RENDER_JS, 'utf8');
		// The routing decision, and that it is the one the click reads.
		expect(source).toMatch(
			/is_3d_posterframe\s*=\s*self\.main_element\.model===['"]component_3d['"]\s*&&\s*quality===THUMB_QUALITY/,
		);
		expect(source).toMatch(/is_3d_posterframe\s*\n?\s*\?\s*await create_3d_posterframe\(self\)/);
		// The capture goes through the COMPONENT's own method — the same one the edit
		// form fires after an upload — never a re-implementation of the upload dance.
		expect(source).toContain('await main_element.create_posterframe(viewer)');
		// The viewer-less fallback stays: rebuilding a thumb from a posterframe that
		// IS on disk must not depend on WebGL drawing the scene again.
		expect(source).toMatch(/await self\.build_version\(THUMB_QUALITY\)/);
	});

	/**
	 * REGENERATE REALLY REGENERATES (2026-08-08). The control is labelled
	 * "Regenerate files", its tooltip promises "re-create alternatives and thumb",
	 * and it ships a "Delete normalized files" checkbox the client sends as
	 * `regenerate_options` — while the handler re-scanned the disk and built
	 * nothing, then reported success. A control that reports success for work it
	 * did not do is worse than a missing control.
	 */
	test('sync_files rebuilds derivatives and honours the checkbox', () => {
		const source = readFileSync(
			join(REPO_ROOT, 'tools/tool_media_versions/server/media_versions.ts'),
			'utf8',
		);
		const body = source.slice(source.indexOf('export async function syncFiles('));
		expect(body).toContain('regenerateMissingDerivatives(');
		// The operator's checkbox reaches the pass that acts on it…
		expect(body).toMatch(/delete_normalized_files/);
		expect(body).toMatch(/deleteNormalized:\s*options\.delete_normalized_files === true/);
		// …and a derivative that could not be rebuilt is reported, not swallowed.
		expect(body).toMatch(/errors:\s*rebuildErrors/);
	});

	/**
	 * ONE VIEWER WAIT, ON THE COMPONENT (2026-08-08). Capturing a 3D scene needs the
	 * lazily-mounted viewer; the media-versions gear waited for it and
	 * tool_posterframe did not, so the same action failed from one tool and worked
	 * from the other. The wait belongs to component_3d, and both callers use it.
	 */
	test('both posterframe entry points wait for the 3D viewer', () => {
		const component = readFileSync(
			join(REPO_ROOT, 'client/dedalo/core/component_3d/js/component_3d.js'),
			'utf8',
		);
		expect(component).toContain('component_3d.prototype.ensure_viewer');
		// create_posterframe itself waits, which is what fixes tool_posterframe.
		expect(component).toMatch(/viewer\s*=\s*viewer \|\| await self\.ensure_viewer\(\)/);
		// …and the panel does not keep a private copy of the wait.
		const panel = readFileSync(RENDER_JS, 'utf8');
		expect(panel).toContain('main_element.ensure_viewer()');
		expect(panel).not.toContain('const wait_for_viewer');
	});

	test('the client reads the DB side of the comparison from the server only', () => {
		const source = readFileSync(TOOL_JS, 'utf8');
		// The assignment that made the warning lie: files_info_db taken from the
		// component's cached entries. One occurrence survives ON PURPOSE as the
		// pre-request fallback, immediately overwritten by the server's answer —
		// so pin the count AND pin that the server assignment exists.
		const fromCache = source.match(/files_info_db\s*=\s*entries\[0\]/g) ?? [];
		expect(fromCache.length).toBe(1);
		// Envelope v2: the server's answer is a PAYLOAD field, read through the one
		// accessor — it used to sit on the body's top level, where nothing lives now.
		expect(source).toContain('const api_data = response_data(response)');
		expect(source).toContain('api_data?.files_info_db');
	});
});

/**
 * THE PANEL'S MUTATING ACTIONS, RUN. The tool's real modules over a stand-in page: the
 * panel is painted, its controls are clicked, and what is asserted is what the operator
 * sees after the repaint and what the server is asked.
 */
describe('the mutating actions of the panel, from the click to the settled panel', () => {
	type Envelope = Record<string, unknown>;
	interface Sent {
		body: { source: { action: string }; options: Record<string, unknown> };
		retries?: number;
		timeout?: number;
	}
	const globals = globalThis as unknown as Record<string, unknown>;
	const page = { confirms: true, questions: [] as string[] };
	const PAGE = {
		get_label: { sure: 'Sure?' },
		SHOW_DEBUG: false,
		SHOW_DEVELOPER: false,
		DEDALO_MEDIA_URL: '/media',
		DocumentFragment: FakeNode,
		confirm: (question: string) => {
			page.questions.push(question);
			return page.confirms;
		},
	};
	const before = Object.fromEntries(Object.keys(PAGE).map((key) => [key, globals[key]]));
	let served: ServedToolClient;
	let requests: Sent[] = [];
	let answer: Envelope = { ok: true, data: {} };
	interface Followed {
		on_done: (frame: unknown) => unknown;
	}
	const followed: Followed[] = [];

	/** A banner, in the node it is written to: a repaint that drops the node drops it. */
	const say = (wrapper: FakeNode, text: string) => {
		const banner = fakeElement({ class_name: 'component_message', text_content: text });
		wrapper.appendChild(banner);
	};

	beforeAll(() => {
		Object.assign(globals, PAGE);
		served = serveToolClient(
			['tool_media_versions'],
			{
				ui: {
					create_dom_element: fakeElement,
					activate_tooltips() {},
					show_message: say,
					tool: { build_content_data: () => new FakeNode() },
				},
				data_manager: {
					request: async (request: Sent) => {
						requests.push(structuredClone(request)); // as sent, not as later changed
						return answer;
					},
				},
				create_source: (_self: unknown, action: string) => ({ action }),
				create_job_follower_group: () => ({
					cancel_all() {},
					follow: (_job_id: string, handlers: Followed) => followed.push(handlers),
				}),
				render_job_progress: (_job: unknown, cell: FakeNode) => ({
					node: fakeElement({ parent: cell }),
					stop() {},
					update() {},
				}),
				render_may_be_running: (cell: FakeNode, class_name: string) =>
					fakeElement({ class_name, text_content: 'MAY BE RUNNING', parent: cell }),
				error_text: (error: { code: string }) => `ERROR ${error.code}`,
				common: function common() {},
				tool_common: function tool_common() {},
				handle_api_error: async (error: { code: string }, at: { wrapper: FakeNode }) =>
					say(at.wrapper, `ERROR ${error.code}`),
			},
			['core/common/js/api_error.js'],
		);
	});
	afterAll(() => {
		Object.assign(globals, before);
		rmSync(served.root, { recursive: true, force: true });
	});

	const file = (quality: string) => ({
		quality,
		extension: 'jpg',
		file_exist: true,
		file_name: `${quality}.jpg`,
		file_path: `/${quality}.jpg`,
		file_url: `/${quality}.jpg`,
		file_size: 1,
	});

	/** The painted panel. `refresh` swaps content_data, as common.refresh does. */
	const paint = async () => {
		const { tool_media_versions } = await served.load(
			'tools/tool_media_versions/js/tool_media_versions.js',
		);
		const files = [file('original'), file('modified')];
		const node = Object.assign(new FakeNode(), { content_data: new FakeNode() });
		const painted = { grids: 0, previews: 0 };
		const context = { features: { default_quality: 'modified' }, tools: [], properties: {} };
		const self = Object.assign(new tool_media_versions(), {
			node,
			ar_quality: ['original', 'modified'],
			files_info_db: files,
			files_info_disk: files,
			files_info_safe: files,
			files_info_original: [files[0]],
			files_info_alternative: [],
			caller: { context },
			context: { properties: { specific_actions: { rotate: ['component_image'] } } },
			main_element: {
				tipo: 'test99',
				section_tipo: 'test3',
				section_id: '1',
				model: 'component_image',
				context,
				show_interface: {},
				render: async () => new FakeNode(),
				refresh: async () => {
					painted.previews++;
				},
			},
			get_tool_label: () => null,
			get_record_jobs: async () => [],
			refresh: async () => {
				await Bun.sleep(1);
				painted.grids++;
				node.content_data = await self.edit({ render_level: 'content' });
			},
		});
		await self.refresh();
		painted.grids = 0;
		requests = [];
		page.questions = [];
		page.confirms = true;
		return { self, node, painted };
	};
	type Panel = Awaited<ReturnType<typeof paint>>;

	const control = (panel: Panel, className: string, within?: string): FakeNode => {
		const queue: FakeNode[] = [panel.node.content_data];
		const found: FakeNode[] = [];
		for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
			if (within === undefined || at.classes.has(within)) {
				found.push(...at.children.filter((child) => child.classes.has(className)));
			}
			queue.push(...at.children);
		}
		const last = found.at(-1); // the last column: 'modified'
		if (last === undefined) throw new Error(`the panel has no .${className}`);
		return last;
	};
	const shown = (panel: Panel) => panel.node.content_data.querySelector('.component_message')?.text;
	/** Click, and let the settled panel come back. */
	const click = async (panel: Panel, target: FakeNode) => {
		await target.fire('click');
		await Bun.sleep(10);
		expect(panel.node.classes.has('loading')).toBe(false);
	};

	const ACTIONS: { action: string; className: string; within?: string; repaints: string }[] = [
		{ action: 'sync_files', className: 'button_sync_data', repaints: 'grids' },
		{ action: 'delete_version', className: 'delete', within: 'cell_node', repaints: 'grids' },
		{
			action: 'delete_quality',
			className: 'delete',
			within: 'render_file_delete',
			repaints: 'grids',
		},
		{
			action: 'build_version',
			className: 'gear',
			within: 'render_build_version',
			repaints: 'grids',
		},
		{ action: 'rotate', className: 'rotate', within: 'rotate', repaints: 'previews' },
	];

	test.each(ACTIONS)(
		'$action: the account of a success is on screen AFTER the repaint (RDA-1105)',
		async ({ action, className, within, repaints }) => {
			const panel = await paint();
			answer = {
				ok: true,
				data: { summary: 'the twins went with it', errors: [], retired: ['a'] },
			};
			await click(panel, control(panel, className, within));
			expect(requests.map((request) => request.body.source.action)).toEqual([action]);
			expect(panel.painted).toEqual({ grids: 0, previews: 0, [repaints]: 1 });
			expect(shown(panel)).toBe('the twins went with it');
		},
	);

	test.each(ACTIONS)(
		'$action: Cancel asks, says and repaints nothing (RDA-1106)',
		async ({ className, within }) => {
			const panel = await paint();
			page.confirms = false;
			await click(panel, control(panel, className, within));
			expect(page.questions.length).toBe(1); // CONTROL: the question was put
			expect(requests).toEqual([]);
			expect(panel.painted).toEqual({ grids: 0, previews: 0 });
			expect(shown(panel)).toBeUndefined();
		},
	);

	test.each(ACTIONS)(
		'$action: one try with the long wait; a lost answer re-reads the files (RDA-1222)',
		async ({ className, within, repaints }) => {
			const { ApiError } = await served.load('core/common/js/api_error.js');
			const panel = await paint();
			answer = { ok: false, error: new ApiError({ code: 'client.timeout', transport: true }) };
			await click(panel, control(panel, className, within));
			expect(requests.map(({ retries, timeout }) => ({ retries, timeout }))).toEqual([
				{ retries: 1, timeout: 3_600_000 },
			]);
			expect(panel.painted).toEqual({ grids: 0, previews: 0, [repaints]: 1 });
			expect(shown(panel)).toBe('ERROR client.timeout');
		},
	);

	test('RDF-7: a build whose following was refused or cut is not shown as failed, and is not offered again', async () => {
		const refusal = (code: string) => ({
			is_running: false,
			errors: ['refused'],
			error: { code, message: 'refused' },
		});
		const { render_build_version } = await served.load(
			'tools/tool_media_versions/js/render_tool_media_versions.js',
		);
		const job = {
			job_id: 'zz_job',
			label: '404',
			status: 'running',
			scope: 'component',
			record: { component_tipo: 'test99' },
		};
		for (const started_here of [true, false]) {
			for (const [frame, says] of [
				[refusal('auth.maintenance'), 'ERROR auth.maintenance MAY BE RUNNING'],
				[refusal('auth.not_logged'), 'ERROR auth.not_logged MAY BE RUNNING'],
				[null, 'MAY BE RUNNING'],
				// CONTROL: a build that failed says so
				[{ is_running: false, status: 'error', errors: ['no space'] }, 'Error: '],
			] as const) {
				const { self, painted } = await paint();
				let released = 0;
				Object.assign(self, {
					record_jobs: started_here ? [] : [job],
					build_version: async () => ({ ok: true, data: {}, job_id: 'zz_job' }),
					get_files_info: async () => [],
				});
				self.main_element.model = 'component_av';
				self.node.querySelectorAll = (selector: string) => {
					if (selector.endsWith('.component_busy')) released++;
					return [];
				};
				followed.length = 0;
				const cell: FakeNode = render_build_version('404', self);
				const gear = cell.querySelector('.gear');
				expect(gear === null).toBe(!started_here);
				if (gear !== null) {
					gear.remove = () => {
						cell.children = cell.children.filter((child) => child !== gear);
					};
					await gear.fire('click');
				}
				expect(followed.length).toBe(1);
				painted.grids = 0;
				await followed[0]?.on_done(frame);
				await Bun.sleep(5);
				const failed = says === 'Error: ';
				expect(cell.querySelector('.build_error')?.text).toStartWith(says);
				expect(cell.querySelector('.gear') !== null).toBe(failed && started_here);
				expect(released).toBe(failed ? 1 : 0);
				expect(painted.grids).toBe(0);
			}
		}
	});

	test('a refused delete says why and leaves the grid alone', async () => {
		const { ApiError } = await served.load('core/common/js/api_error.js');
		const panel = await paint();
		answer = { ok: false, error: new ApiError({ code: 'media.not_found', status: 404 }) };
		await click(panel, control(panel, 'delete', 'render_file_delete'));
		expect(panel.painted.grids).toBe(0);
		expect(shown(panel)).toBe('ERROR media.not_found');
	});

	test('"Delete normalized files" is sent exactly when the box shows it ticked (RDA-1372)', async () => {
		const panel = await paint();
		const box = () =>
			panel.node.content_data.querySelector('.delete_normalized_files_label')
				?.children[0] as FakeNode & { checked?: boolean };
		const regenerate = async () => {
			await click(panel, control(panel, 'button_sync_data'));
			return requests.at(-1)?.body.options.regenerate_options;
		};
		expect(box().checked).toBe(false);
		box().checked = true;
		await box().fire('change');
		// another action's repaint draws a new box: it shows what is still armed
		answer = { ok: true, data: {} };
		await click(panel, control(panel, 'delete', 'render_file_delete'));
		expect(box().checked).toBe(true);
		page.questions = [];
		expect(await regenerate()).toEqual({ delete_normalized_files: true });
		expect(page.questions).toEqual(['Sure?\n\nDelete normalized files']);
		// done once: the box is off again, and so is the option
		expect(box().checked).toBe(false);
		expect(await regenerate()).toEqual({ delete_normalized_files: false });
	});
});

/**
 * THE SAME JOB STREAM IN tool_export (RDF-33): a stream that is cut, or refused for the
 * caller's session, ends the FOLLOWING. The export and its files go on in the server, so
 * the tool paints no failure and asks again.
 */
describe('tool_export: a job stream that is lost is not a failed job', () => {
	const globals = globalThis as unknown as Record<string, unknown>;
	const PAGE = {
		get_label: { process_may_be_running: 'MAY BE RUNNING' },
		page_globals: {},
		SHOW_DEBUG: false,
		SHOW_DEVELOPER: false,
		DocumentFragment: FakeNode,
	};
	const before = Object.fromEntries(Object.keys(PAGE).map((key) => [key, globals[key]]));
	const REFUSED = { is_running: false, error: { code: 'auth.not_logged' } };
	const CUT = { is_running: true, data: null };
	const FAILED = { is_running: false, data: null, error: { code: 'internal.unexpected' } };
	const job = (status: string, job_id = 'zz_job') => ({
		job_id,
		status,
		background_job_id: 'lane',
	});
	type Answer = Record<string, unknown>;
	const listed = (data: Answer): Answer => ({ ok: true, data });
	let served: ServedToolClient;
	let REFUSED_LIST: Answer;
	let render_tool_export: { prototype: { edit: (options: unknown) => Promise<unknown> } };

	beforeAll(async () => {
		Object.assign(globals, PAGE);
		const element = (options: Record<string, unknown>) =>
			Object.assign(fakeElement(options), {
				hasChildNodes: () => true,
			});
		served = serveToolClient(
			['tool_export'],
			{
				ui: {
					create_dom_element: element,
					build_select_lang: element,
					tool: { build_content_data: () => new FakeNode() },
				},
				render_components_list: () => [],
				error_text: (error: { code: string }) => `ERROR ${error.code}`,
				error_debug_suffix: () => '',
				ROW_WINDOW_MAX_ROWS: 200,
				data_manager: { get_local_db_data: async () => null, request: async () => listed({}) },
			},
			['core/common/js/api_error.js'],
		);
		const { ApiError } = await served.load('core/common/js/api_error.js');
		REFUSED_LIST = { ok: false, error: new ApiError({ code: 'auth.not_logged', status: 401 }) };
		({ render_tool_export } = await served.load('tools/tool_export/js/render_tool_export.js'));
	});
	afterAll(() => {
		Object.assign(globals, before);
		rmSync(served.root, { recursive: true, force: true });
	});

	/** The open tool. `lists` answers list_export_jobs in order, the last one from then on. */
	const open = async (...lists: Answer[]) => {
		const followed: { on_done: (frame: unknown) => unknown }[] = [];
		const asked = { lists: 0 };
		const accepted = async () => ({ ok: true, data: true, job_id: 'lane', pfile: 'lane.json' });
		const self = {
			caller: { section_tipo: 'zzmvx1', get_total: async () => 1 },
			export_abort: new AbortController(),
			export_timers: new Set<Timer>(),
			export_pending: new Set(),
			export_state: null as null | { status: string; error_code: unknown },
			export_ui: null as unknown as {
				button_export: FakeNode;
				response_container: FakeNode;
				download_status: FakeNode;
				download_buttons: Map<string, FakeNode>;
			},
			job_followers: {
				follow(_id: string, handlers: { on_done: (frame: unknown) => unknown }) {
					followed.push(handlers);
					return () => {};
				},
				cancel_all() {},
			},
			ar_ddo_to_export: [{}],
			get_tool_label: () => null,
			get_section_id: () => null,
			update_lang_state() {},
			update_parents_checks_state() {},
			reset_export_runtime() {},
			list_export_jobs: async () => lists[Math.min(asked.lists++, lists.length - 1)],
			get_export_preview: async () => ({ ok: true, data: null }),
			start_export_job: accepted,
			start_export_file: accepted,
		};
		await render_tool_export.prototype.edit.call(self, { render_level: 'content' });
		await Bun.sleep(1);
		return { self, followed, asked };
	};
	const close = ({ self }: Awaited<ReturnType<typeof open>>) => {
		for (const timer of self.export_timers) clearTimeout(timer);
	};

	for (const [name, frame, says] of [
		['refused for the session', REFUSED, 'ERROR auth.not_logged MAY BE RUNNING'],
		['cut', CUT, 'MAY BE RUNNING'],
		['closed with no frame', null, 'MAY BE RUNNING'],
	] as const) {
		test(`a file whose stream is ${name} is not said to have failed`, async () => {
			const tool = await open(listed({ jobs: [job('ended')] }));
			const csv = tool.self.export_ui.download_buttons.get('csv') as FakeNode;
			await csv.fire('click');
			await Bun.sleep(1);
			tool.followed.at(-1)?.on_done(frame);
			await Bun.sleep(1);
			const status = tool.self.export_ui.download_status;
			expect(status.text).toBe(says);
			expect(status.classes.has('error')).toBe(false);
			expect(csv.disabled).toBe(false);
			close(tool);
		});

		test(`an export whose stream is ${name} before it named its artifact is asked for again`, async () => {
			const none = listed({ jobs: [], pending: [] });
			const tool = await open(none, frame === REFUSED ? REFUSED_LIST : none);
			await tool.self.export_ui.button_export.fire('click');
			await Bun.sleep(1);
			tool.followed.at(-1)?.on_done(frame);
			await Bun.sleep(5);
			expect(tool.self.export_state?.status).toBe('running');
			expect(tool.self.export_timers.size, 'nothing will ask again').toBe(1);
			close(tool);
		});
	}

	test('the list refused for the session at the end of a known export paints no outcome', async () => {
		const tool = await open(listed({ jobs: [] }), REFUSED_LIST);
		await tool.self.export_ui.button_export.fire('click');
		await Bun.sleep(1);
		tool.followed.at(-1)?.on_done({ is_running: false, data: { ok: true, data: { job_id: 'a' } } });
		await Bun.sleep(5);
		expect(tool.self.export_state?.status).toBe('running');
		expect(tool.self.export_timers.size).toBe(1);
		close(tool);
	});

	test('a job that did fail is still said to have failed', async () => {
		const file = await open(listed({ jobs: [job('ended')] }));
		await file.self.export_ui.download_buttons.get('csv')?.fire('click');
		await Bun.sleep(1);
		file.followed.at(-1)?.on_done(FAILED);
		expect(file.self.export_ui.download_status.classes.has('error')).toBe(true);
		close(file);

		const run = await open(listed({ jobs: [], pending: [] }));
		await run.self.export_ui.button_export.fire('click');
		await Bun.sleep(1);
		run.followed.at(-1)?.on_done(FAILED);
		await Bun.sleep(5);
		expect(run.self.export_state?.status).toBe('failed');
		close(run);
	});
});

/**
 * TOOL PHONE RATCHET — which tools are proven usable on a phone, and how each
 * is opened to prove it.
 *
 * Read by two gates:
 *  - test/unit/tool_phone_tripwire.test.ts (static, hermetic): every directory
 *    under tools/ is in EXACTLY one of PHONE_CASES / NOT_YET_PHONE /
 *    HIDDEN_BY_CAPABILITY, and no name is stale; every PHONE_CASES tool is
 *    OFFERED under the run's pinned capabilities (PHONE_RUN_ENV), every
 *    HIDDEN_BY_CAPABILITY tool is NOT.
 *  - scripts/tool_viewport_check.ts (`bun run test:tools:phone`, browser, suite
 *    DB): opens each case at @min_target_viewport and judges it. A PHONE_CASES
 *    tool that fails is red; a NOT_YET_PHONE tool that has a probe here and
 *    PASSES is red too (shrink-only — move it across); a HIDDEN_BY_CAPABILITY
 *    tool that RENDERS is red (its capability was lifted — move it back).
 *
 * The contract judged (tools_common/css/tool_responsive.less): no page-level
 * horizontal scroll, every visible control inside the viewport and at least
 * 44px on its shortest side, no console error.
 */

import { TOOL_OPEN_AS_VALUES, type ToolOpenAs } from '../../src/core/tools/types.ts';

/** The phone floor — equal to `@min_target_viewport` in vars.less (pinned by the tripwire). */
export const PHONE_VIEWPORT = { width: 360, height: 740 } as const;

/** Minimum hit target (WCAG 2.5.5) — equal to `@phone_hit_target` in tool_responsive.less. */
export const PHONE_HIT_TARGET_PX = 44;

/**
 * How the harness opens a tool — always the path a user's click takes, on the
 * SUITE database. Six kinds:
 *
 *  - `context` (default): the caller's page, then `open_tool` on the LIVE
 *    caller instance whose `context.tools` (or `tools`) offers the tool, with
 *    that instance's own tool_context (its open_as, its tool_config).
 *  - `button`: a list section's button_trigger — `open_tool` with the button's
 *    `tools[0]`, caller the section (view_default_list_section.js).
 *  - `section_tool`: an area's section_tool node listed, a record selected,
 *    `open_tool` with its `config.tool_context` (render_list_section.js).
 *  - `click`: a page URL and the selectors a user clicks, in order (menu
 *    buttons, the error-report tab). `root` names the node to judge when the
 *    tool is not a `.wrapper_tool` (the assistant is a panel).
 *  - `method`: a live instance's own open handler (menu.open_tool_user_admin_handler)
 *    — for a door opened from page chrome (the header username link) rather than
 *    a per-tool button the probe could click.
 *  - `module`: a launcher's own exported open function (the site-builder
 *    maintenance widget's `open_site_builder`), called as its button does —
 *    minus the gate that enables the button (a reachable daemon).
 *
 * `build` (context/button/section_tool): create ONE scratch record in that
 * section through createSectionRecord before opening, sweep it after
 * (run_created_records) — the tests-build-their-situation law. `'target'` on a
 * section_tool means the section_tool's own target_section_tipo, read from the
 * ontology at run time.
 */
/** @see the `context` variant's `after_open`. */
export type AfterOpen = {
	clicks: string[];
	wait: string;
	settle?: string;
	export_job?: boolean;
};

export type ToolPhoneProbe =
	| {
			kind?: 'context';
			caller: {
				tipo: string;
				section_tipo: string;
				/** `'built'` = the id of the record `build` created. */
				section_id: number | string | null;
				mode: 'edit' | 'list';
				model: string;
				lang: string;
			};
			build?: string;
			/**
			 * Queue one scratch file into the live `service_upload` queue before
			 * judging, so the per-file ROW is part of what is measured. Without it
			 * a queue tool opens EMPTY: its `.file-row` layout, selects and row
			 * buttons are never rendered, and a break in them passes unseen.
			 */
			queue_file?: boolean;
			/**
			 * The clicks a user makes on the OPENED tool before it is judged, then the
			 * selector that must become visible: a pane that is hidden until the user
			 * acts (tool_export's pager shows only once a preview page is loaded) is
			 * otherwise never measured. `settle`: after each click but the last, the
			 * count of this selector must hold still (an async click — tool_export's
			 * 'Activate all columns' — finishes before the next one reads its state).
			 * `export_job`: the clicks start a REAL tool_export export; the probe
			 * deletes it with the same session and proves no artifact file is left.
			 */
			after_open?: AfterOpen;
	  }
	| {
			kind: 'button';
			section: string;
			button: string;
			build?: string;
			/** @see the `context` variant's `queue_file`. */
			queue_file?: boolean;
	  }
	| { kind: 'section_tool'; section_tool: string; build?: 'target' }
	| { kind: 'click'; url: string; clicks: string[]; root?: string }
	/** a live instance's own handler, where the UI door is closed to the suite's root login */
	| {
			kind: 'method';
			url: string;
			model: string;
			method: string;
			/**
			 * run as a NON-ADMIN fixture user instead of the suite root login
			 * (test/helpers/read_door_identity_fixture.ts, installed and swept
			 * around the probe) — for tools that are a non-root user's own
			 */
			as?: 'door_reader';
	  }
	/** a launcher's own exported open function, called as its button does */
	| { kind: 'module'; url: string; module: string; fn: string; root?: string };

/**
 * The AI capability the run PINS instead of borrowing it from the machine
 * (src/ai/capabilities.ts: tool_assistant is offered only with
 * DEDALO_AGENT_HTTP_ENABLED=true AND a non-empty model catalog). A developer's
 * ../private/.env with a local model offered the assistant and the CI image's
 * did not, so the same probe was green on one and red on the other.
 *
 * The stub model is NEVER called: opening the panel only lists the catalog
 * (`agent_models`, server-side); a chat would be. Its endpoint is the discard
 * port on loopback, so a regression that did call it fails closed, locally.
 * Merged over the suite server's environment (process env wins over .env).
 */
export const PHONE_RUN_ENV: Readonly<Record<string, string>> = {
	DEDALO_AGENT_HTTP_ENABLED: 'true',
	DEDALO_AGENT_MODELS: JSON.stringify([
		{
			id: 'phone_probe_stub',
			label: 'Phone probe stub (never called)',
			provider: 'openai_compatible',
			model: 'phone-probe-stub',
			endpoint: 'http://127.0.0.1:9/v1/chat/completions',
			egress: 'local',
		},
	]),
};

/** The default (`context`) probe kind. */
type ContextProbe = Extract<ToolPhoneProbe, { caller: unknown }>;

/** A caller on the canonical test3/1 record (the suite database's playground). */
const test3 = (tipo: string, model: string, lang = 'lg-nolan'): ContextProbe => ({
	caller: { tipo, section_tipo: 'test3', section_id: 1, mode: 'edit', model, lang },
});
const test3Section = (): ContextProbe => test3('test3', 'section', 'lg-spa');

/** Tools PROVEN on a phone: probe must pass. Grows only by moving a tool out of NOT_YET_PHONE. */
export const PHONE_CASES: Record<string, ToolPhoneProbe> = {
	// 2026-09-28: the shared phone tier (tool_responsive.less) + local fixes, screenshots reviewed
	tool_assistant: {
		kind: 'click',
		url: 'tipo=test3&mode=list',
		clicks: ['.ai_assistant_button'],
		root: '.assistant_container',
	},
	tool_cataloging: { kind: 'button', section: 'test6099', button: 'test6415', build: 'test6099' },
	tool_dd_label: {
		caller: {
			tipo: 'dd1372',
			section_tipo: 'dd1324',
			section_id: 1,
			mode: 'edit',
			model: 'component_json',
			lang: 'lg-nolan',
		},
	},
	tool_dev_template: test3('test100', 'component_geolocation'),
	tool_diffusion: {
		caller: {
			tipo: 'test7289',
			section_tipo: 'test7289',
			section_id: 'built',
			mode: 'edit',
			model: 'section',
			lang: 'lg-spa',
		},
		build: 'test7289',
	},
	tool_error_report: {
		kind: 'click',
		url: 'tipo=test3&mode=list&menu=false',
		clicks: ['.error_report_edge_tab'],
	},
	// run an export so its preview page loads: the pager (« ‹ › », a tap target each) is
	// hidden until then (RCD-04 review of fb44472be6, #1)
	tool_export: {
		...test3Section(),
		after_open: {
			clicks: ['.activate_all_columns', '.button_export'],
			settle: '.user_selection_list > .export_component',
			wait: '.export_pager:not(.hide) .pager_button',
			export_job: true,
		},
	},
	tool_hierarchy: {
		// hierarchy1/244 = `lg`, the CORE hierarchy every install seed ships (its registry
		// record is in install/db/seed/matrix_hierarchy_main.copy.gz; install_seed_drift
		// _tripwire keeps that registry = CORE exactly). Was /1 (`ts`), which the compiled
		// seed no longer ships: it has no installable data file (2026-10-09).
		caller: {
			tipo: 'hierarchy1',
			section_tipo: 'hierarchy1',
			section_id: 244,
			mode: 'edit',
			model: 'section',
			lang: 'lg-spa',
		},
	},
	tool_image_rotation: test3('test99', 'component_image'),
	tool_import_dedalo_csv: test3Section(),
	tool_import_files: {
		caller: {
			tipo: 'test1090',
			section_tipo: 'test1030',
			section_id: 'built',
			mode: 'edit',
			model: 'component_portal',
			lang: 'lg-nolan',
		},
		build: 'test1030',
		// the tool's break was IN a queued row (the grid never stacked and its
		// controls ran off the 360px edge); an empty queue would not show it.
		queue_file: true,
	},
	tool_import_marc21: {
		kind: 'button',
		section: 'rsc205',
		button: 'rsc363',
		build: 'rsc205',
		queue_file: true,
	},
	tool_import_zotero: {
		kind: 'button',
		section: 'rsc205',
		button: 'rsc227',
		build: 'rsc205',
		queue_file: true,
	},
	tool_indexation: { kind: 'section_tool', section_tool: 'test6879', build: 'target' },
	tool_lang: test3('test52', 'component_input_text', 'lg-spa'),
	tool_lang_multi: test3('test52', 'component_input_text', 'lg-spa'),
	tool_media_versions: test3('test26', 'component_3d'),
	tool_numisdata_epigraphy: { kind: 'section_tool', section_tool: 'test6269', build: 'target' },
	tool_numisdata_order_coins: { kind: 'section_tool', section_tool: 'test6413', build: 'target' },
	tool_ontology: {
		caller: {
			tipo: 'test0',
			section_tipo: 'test0',
			section_id: 1,
			mode: 'edit',
			model: 'section',
			lang: 'lg-spa',
		},
	},
	tool_ontology_parser: {
		caller: {
			tipo: 'dd5',
			section_tipo: 'dd5',
			section_id: null,
			mode: 'list',
			model: 'area',
			lang: 'lg-spa',
		},
	},
	tool_pdf_extractor: test3('test85', 'component_pdf'),
	tool_posterframe: test3('test26', 'component_3d'),
	tool_print: test3Section(),
	tool_propagate_component_data: test3('test88', 'component_check_box'),
	tool_qr: { kind: 'button', section: 'test7007', button: 'test7151', build: 'test7007' },
	// the probe reaches the 'not configured' state (no site-builder daemon on the
	// suite); the 3-pane workspace stacks to one column below @width_break_point_0
	// (tool_sitebuilder.less) — judged when a daemon is available
	tool_sitebuilder: {
		kind: 'module',
		url: 'tipo=test3&mode=list&menu=false',
		module:
			'/dedalo/core/area_maintenance/widgets/site_builder_status/js/render_site_builder_status.js',
		fn: 'open_site_builder',
		root: 'div.tool_sitebuilder',
	},
	tool_tc: {
		caller: {
			tipo: 'rsc36',
			section_tipo: 'rsc167',
			section_id: 'built',
			mode: 'edit',
			model: 'component_text_area',
			lang: 'lg-spa',
		},
		build: 'rsc167',
	},
	tool_time_machine: test3('test52', 'component_input_text', 'lg-spa'),
	tool_tr_print: {
		caller: {
			tipo: 'rsc36',
			section_tipo: 'rsc167',
			section_id: 'built',
			mode: 'edit',
			model: 'component_text_area',
			lang: 'lg-spa',
		},
		build: 'rsc167',
	},
	tool_transcription: { kind: 'section_tool', section_tool: 'test6877', build: 'target' },
	tool_update_cache: test3Section(),
	// open_as 'attach': the tool lives on the map, with no .wrapper_tool. A click
	// probe, not the attach branch, because the judged surface is its largest panel,
	// which must be OPEN (the last tap needs it visible). Not its bar: on a phone it
	// keeps the 30px squares of the map's other controls (Leaflet's zoom, Geoman,
	// both core), as one set of map chrome, and scrolls in its own box instead
	tool_uca_maps: {
		kind: 'click',
		url: 'tipo=test3&section_id=1&mode=edit',
		clicks: [
			'.wrapper_component.test100 > .label',
			'.wrapper_component.test100 .button.tool[data-tool="tool_uca_maps"]',
			'.wrapper_component.test100 .uca-maps-upload-control',
			'.wrapper_component.test100 .uca-maps-upload-panel:not([hidden]) .uca-maps-panel-title',
		],
		root: '.wrapper_component.test100 .uca-maps-upload-panel',
	},
	tool_upload: test3('test26', 'component_3d'),
};

/**
 * Tools NOT YET proven, shrink-only. `probe` (optional) lets the harness try
 * one anyway: a listed tool that passes is red, so the list cannot go stale.
 * `phase` refers to the responsive-tools plan.
 */
export const NOT_YET_PHONE: Record<
	string,
	{ phase: 1 | 2 | 3 | 4; reason: string; probe?: ToolPhoneProbe }
> = {
	// phase 1 — shared foundation should suffice, small fixes
	tool_user_admin: {
		phase: 1,
		reason:
			"NEEDS A NON-ADMIN FIXTURE WITH A PROFILE, not layout: the read-door fixture user is refused (perm.denied) — its profile grants neither tool_user_admin nor its own dd128 fields (root opens it since 2026-11-02, but root proves nothing about a profiled user's phone view)",
		probe: {
			kind: 'method',
			url: 'tipo=test3&mode=list',
			model: 'menu',
			method: 'open_tool_user_admin_handler',
			as: 'door_reader',
		},
	},
	// phase 2 — modal-hosted tools become sheets
	tool_bibliography_acquisition: {
		phase: 2,
		reason:
			'NEW TOOL (this PR, open_as: modal) — not yet run against a phone viewport. No probe is listed because no test-TLD section is currently wired to offer this tool (register.json is show_in_component only, against the real rsc205/rsc3 tipos); writing one without a suite DB to verify it against would risk a false claim.',
	},
	tool_numisdata_acquisition: {
		phase: 2,
		reason:
			'NEW TOOL (this PR, open_as: modal) — not yet run against a phone viewport. No probe is listed because no test-TLD section is currently wired to offer this tool (register.json is show_in_component only, against the real numisdata4 tipo); writing one without a suite DB to verify it against would risk a false claim.',
	},
	// phase 3 — CSS relayout
	tool_import_rdf: {
		phase: 3,
		reason:
			'UNREACHABLE ON THE TEST TLD: its register limits it to numisdata310 (dd1350); the test TLD twin test6324 is not in that list, so no generic element offers it',
		probe: {
			caller: {
				tipo: 'test6324',
				section_tipo: 'test6099',
				section_id: 'built',
				mode: 'edit',
				model: 'component_iri',
				lang: 'lg-nolan',
			},
			build: 'test6099',
		},
	},
	// phase 4 — layout + JS (pane switch / up-down reorder / touch)
	tool_subtitles: {
		phase: 4,
		reason:
			'BLOCKED BY A TOOL BUG, not layout: its subtitles_component ddo_map role does not resolve on rsc167, render reads .context of undefined (the value[0] crash before it is fixed 2026-09-28)',
		probe: {
			caller: {
				tipo: 'rsc36',
				section_tipo: 'rsc167',
				section_id: 'built',
				mode: 'edit',
				model: 'component_text_area',
				lang: 'lg-spa',
			},
			build: 'rsc167',
		},
	},
};

/**
 * Tools the deployment HIDES by an AI capability flag that no configuration
 * can raise (src/ai/capabilities.ts aiCapabilities — a hard-coded false), so
 * no door offers them on the suite or anywhere else. Not a phone verdict: the
 * tool is not reachable. `probe` is the case it had when it was offered; the
 * harness runs it and the expected outcome is a POSITIVE observation: the live
 * caller's loaded tool list lacks the tool (any other probe failure is red, a
 * broken probe). A probe that RENDERS means the flag was lifted, and is red until the entry moves back to
 * PHONE_CASES (where it must pass again).
 */
export const HIDDEN_BY_CAPABILITY: Record<
	string,
	{
		capability: 'assistant' | 'semantic' | 'identify';
		reason: string;
		/** `context` only: the one kind whose caller's tool list can be OBSERVED to lack the tool */
		probe: ContextProbe;
	}
> = {
	tool_identify: {
		capability: 'identify',
		reason:
			'hidden until it is redesigned (ebdf510307: aiCapabilities().identify is false whatever the config) — getUserTools offers it to no caller; proven on a phone 2026-09-28 while it was offered',
		probe: test3Section(),
	},
};

// ---- tool open modes (shared by test:tools:phone and test:crawl) ----------

/**
 * Every `open_as` a tool may declare — the registry's own closed set
 * (src/core/tools/types.ts TOOL_OPEN_AS_VALUES, enforced by validateOpenAs at
 * import), re-exported so a harness can never accept a value registration
 * refuses. `attach`
 * opens NO modal and NO window: the tool decorates its caller component — the
 * caller's root node carries `data-tools-attached` (space-separated tool
 * names) and the tool's button(s) `aria-pressed="true"`; a second mousedown on
 * the button detaches it. A harness branches on this list and nothing else.
 */
export const TOOL_OPEN_MODES = TOOL_OPEN_AS_VALUES;
export type ToolOpenMode = ToolOpenAs;

/** A tool context's `open_as` (absent = 'modal', the client default). An unknown value THROWS — never a silent modal. */
export function toolOpenMode(raw: unknown): ToolOpenMode {
	const value = raw === undefined || raw === null || raw === '' ? 'modal' : String(raw);
	if (!(TOOL_OPEN_MODES as readonly string[]).includes(value))
		throw new Error(`unknown open_as '${value}' (known: ${TOOL_OPEN_MODES.join(', ')})`);
	return value as ToolOpenMode;
}

/** The caller node while `tool` is attached to it. */
export const attachMarkerSelector = (tool: string): string => `[data-tools-attached~="${tool}"]`;

/** The tool's own button(s) inside the caller node (ui.js build_component_tool_button). */
export const attachButtonSelector = (tool: string): string => `[data-tool="${tool}"].button.tool`;

/** What one attach toggle observed in the page (attachToggleInPage). */
export interface AttachObservation {
	/** set when the toggle could not even be attempted (no button) */
	error?: string;
	/** a <dd-modal> existed or appeared between the mousedown and the settled state */
	modalSeen: boolean;
	/** the caller node matched attachMarkerSelector */
	marker: boolean;
	/** every tool button's aria-pressed, in DOM order */
	pressed: (string | null)[];
	/** a tool button still aria-busy="true" */
	busy: boolean;
}

/**
 * PAGE-SIDE (passed to page.evaluate — self-contained, no outer references):
 * mousedown the tool's button inside `caller`, watch the DOM for a <dd-modal>
 * from before the click until the expected state settles (or `timeoutMs`),
 * then report what is true.
 */
export async function attachToggleInPage(
	caller: Element,
	tool: string,
	expect: 'on' | 'off',
	timeoutMs: number,
): Promise<AttachObservation> {
	const buttonSel = `[data-tool="${tool}"].button.tool`;
	const markerSel = `[data-tools-attached~="${tool}"]`;
	const buttons = () => [...caller.querySelectorAll(buttonSel)];
	const first = buttons()[0];
	if (!first)
		return {
			error: `no ${buttonSel} inside the caller node`,
			modalSeen: false,
			marker: false,
			pressed: [],
			busy: false,
		};
	let modalSeen = document.querySelector('dd-modal') !== null;
	const observer = new MutationObserver((records) => {
		for (const r of records)
			for (const n of r.addedNodes)
				if (
					n instanceof Element &&
					(n.localName === 'dd-modal' || n.querySelector('dd-modal') !== null)
				)
					modalSeen = true;
	});
	observer.observe(document.documentElement, { childList: true, subtree: true });
	const state = () => {
		const pressed = buttons().map((b) => b.getAttribute('aria-pressed'));
		return {
			marker: caller.matches(markerSel),
			pressed,
			busy: buttons().some((b) => b.getAttribute('aria-busy') === 'true'),
		};
	};
	const settled = (s: ReturnType<typeof state>) =>
		expect === 'on'
			? s.marker && !s.busy && s.pressed.length > 0 && s.pressed.every((p) => p === 'true')
			: !s.marker && s.pressed.every((p) => p === 'false');
	first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
	const deadline = Date.now() + timeoutMs;
	while (!settled(state()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
	// a late modal still counts: give the open one more beat before judging
	await new Promise((r) => setTimeout(r, 300));
	observer.disconnect();
	if (document.querySelector('dd-modal') !== null) modalSeen = true;
	return { modalSeen, ...state() };
}

/** Problems with one attach toggle (empty = the contract held). Pure. */
export function judgeAttach(tool: string, expect: 'on' | 'off', o: AttachObservation): string[] {
	if (o.error) return [`attach ${expect}: ${o.error}`];
	const modal = o.modalSeen
		? [`attach ${expect}: a <dd-modal> appeared (open_as attach opens none)`]
		: [];
	return [...modal, ...(expect === 'on' ? judgeAttachOn(tool, o) : judgeAttachOff(tool, o))];
}

/** Toggled on: marker present, every button pressed, none busy. */
function judgeAttachOn(tool: string, o: AttachObservation): string[] {
	const out: string[] = [];
	if (!o.marker) out.push(`attach on: caller lacks ${attachMarkerSelector(tool)}`);
	if (o.pressed.length === 0 || o.pressed.some((p) => p !== 'true'))
		out.push(`attach on: button aria-pressed ${JSON.stringify(o.pressed)}, want all "true"`);
	if (o.busy) out.push('attach on: button still aria-busy="true"');
	return out;
}

/** Toggled off: marker gone, every button unpressed. */
function judgeAttachOff(tool: string, o: AttachObservation): string[] {
	const out: string[] = [];
	if (o.marker) out.push(`attach off: caller still carries ${attachMarkerSelector(tool)}`);
	if (o.pressed.some((p) => p !== 'false'))
		out.push(`attach off: button aria-pressed ${JSON.stringify(o.pressed)}, want all "false"`);
	return out;
}

// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global */
/*eslint no-undef: "error"*/

/**
 * LIFECYCLE_PROBE_REDS
 * THE DISCLOSED, SHRINK-ONLY LIST of lifecycle-probe reds (Q7.2): the
 * instances whose destroy does NOT yet undo everything they started, and the
 * registered tools the per-tool cycle cannot complete in the harness.
 *
 * The verdict is `cycle_verdict` and nothing else (both probe suites call it;
 * `probe_verdict` is its no-failure form):
 *   - a key NOT listed must complete and show zero growth
 *     (lifecycle_probe.growth_kinds);
 *   - a LISTED leak entry must still leak EVERY kind it lists, and only those.
 *     A listed kind that no longer shows is red (the entry cannot outlive any
 *     of its bugs: a fix narrows the entry in the same commit); an unlisted
 *     kind is red (an entry is never widened).
 *   - `late_error` is a TIMING kind (a throw that lands after destroy may
 *     land after the settle window): listing it allows it per cycle, and the
 *     RUN must show it for that entry somewhere (`unobserved_timing`), or the
 *     entry is stale. A late throw outside every window is charged by its
 *     stack to the tool whose code threw (test_tool_lifecycle_cycle's closing
 *     legs).
 *   - `racy: [kinds]` discloses a RACE — a listed, non-timing kind measured to
 *     show on some cycles only: it is allowed, not required. The weakest
 *     disclosure, used only for a measured flake (the reason says how often);
 *     an entry keeps at least one kind that is NOT racy, so it still earns its
 *     place every run. A racy kind's own fix is the honest limit: it is seen
 *     only by the reviewer who narrows the entry.
 *   - an `open` entry (a tool the cycle cannot complete) must still fail AT
 *     ITS STEP with ITS message (`step`, `match`): any other failure is red,
 *     and a tool that completes again is red until its entry leaves. What the
 *     partial cycle leaked (it is destroyed all the same) is judged like a
 *     leak entry against the entry's own `kinds` (none listed: zero growth).
 * Every entry must be EXERCISED by a run of its suite (`unexercised`): an entry
 * whose key no run reaches is stale, never permanent.
 * Growth of this list is a reviewed edit: test/unit/client_lifecycle_census_tripwire
 * freezes each entry's identity ({kinds, racy, open step, match}) in
 * engineering/client_lifecycle_baseline.json (probe_reds), shrink-only.
 *
 * Keys: `component:<model>:<mode>/<view>` (test_components_lifecycle.js),
 * `tool:<tool name>` (test_tool_lifecycle_cycle.js).
 * Entry: {kinds: [growth kinds], reason, racy?: [subset of kinds], p_row?}
 *     or {open: '<reason>', step: '<cycle step>', match: '<failure substring>', kinds?, p_row?}.
 * A `p_row` names the CODE_HEALTH report row that owns the fix (P2-24 sites
 * belong to the P-row lane, not to the lifecycle work).
 */

export const PROBE_REDS = Object.freeze({
	'tool:tool_export': {
		kinds: ['event_manager'],
		reason:
			"subscribes to its caller's render_<caller id> event and never unsubscribes: the subscription outlives the tool.",
	},
	'tool:tool_import_dedalo_csv': {
		kinds: ['event_manager', 'late_error'],
		racy: ['event_manager'],
		reason:
			'a step resumed after destroy reads .model of the nulled context (stale async, every run); its service_upload render_* subscription survives destroy on some cycles only (measured 2 of 6 runs, 2026-12-20).',
	},
	'tool:tool_import_marc21': {
		kinds: ['event_manager', 'listener:document:dragover', 'listener:document:drop'],
		reason:
			'the upload drop zone (service_upload) adds document dragover/drop listeners and an upload_file_status_* subscription that destroy never removes.',
	},
	'tool:tool_import_zotero': {
		kinds: ['event_manager', 'listener:document:dragover', 'listener:document:drop'],
		reason:
			'same service_upload drop zone as tool_import_marc21: document dragover/drop + upload_file_status_* survive destroy.',
	},
	'tool:tool_posterframe': {
		kinds: ['late_error'],
		reason:
			'render_tool_posterframe.js resumes after destroy and sets .view on a nulled instance (stale async: a render step without an is_current check).',
	},
	'tool:tool_print': {
		kinds: ['event_manager', 'listener:document:keydown'],
		reason:
			'the canvas flow key handler (canvas_tool_print.js, stashed as self._flow_key_handler) stays on document after destroy, and the caller render_* subscription is never unsubscribed.',
	},
	'tool:tool_propagate_component_data': {
		kinds: ['event_manager', 'late_error'],
		reason:
			'each refresh leaves a sync_data_* subscription of its preview component, and a step resumed after destroy prepends into a nulled node.',
	},
	'tool:tool_sitebuilder': {
		kinds: ['late_error'],
		reason: 'a step resumed after destroy appends into a nulled node (stale async).',
	},
	'tool:tool_user_admin': {
		kinds: ['event_manager'],
		reason:
			'the user record it renders (dd128) leaves sync_data_*, image_quality_change_* and full_screen_* subscriptions of its components after destroy (full_screen_* grows with every refresh).',
	},
	'tool:tool_cataloging': {
		open: 'refresh 1 is refused: after render the tool stays at status built, so common.refresh (which requires rendered) returns false.',
		step: 'refresh 1',
		match: "refused (false, status 'built')",
	},
	'tool:tool_dd_label': {
		open: 'refresh 1 is refused: the tool stays at status built after render.',
		step: 'refresh 1',
		match: "refused (false, status 'built')",
	},
	'tool:tool_import_files': {
		open: 'refresh 1 is refused: the tool stays at status built after render.',
		step: 'refresh 1',
		match: "refused (false, status 'built')",
	},
	'tool:tool_import_rdf': {
		open: 'render throws reading .data of undefined without the caller it is configured for (not offered by any test3 caller).',
		step: 'render',
		match: "reading 'data'",
	},
	'tool:tool_indexation': {
		open: 'refresh 1 is refused: the tool stays at status built after render.',
		step: 'refresh 1',
		match: "refused (false, status 'built')",
	},
	'tool:tool_numisdata_order_coins': {
		open: 'render throws reading .render_views of undefined: it needs its numisdata caller (not offered on test3).',
		step: 'render',
		match: "reading 'render_views'",
	},
	'tool:tool_rag': {
		open: 'grant-only tool (TOOLS-4): a registry row granted, never opened; it ships no client, so get_instance has nothing to load. Stays until the cycle can tell a grant-only row from the registry answer.',
		step: 'open',
		match: 'get_instance returned nothing',
	},
	'tool:tool_subtitles': {
		open: 'render throws setting .mode of undefined: it needs an AV caller (not offered on test3).',
		step: 'render',
		match: "setting 'mode'",
	},
	'tool:tool_tc': {
		open: 'render throws reading .show_interface of undefined: it needs an AV caller (not offered on test3).',
		step: 'render',
		match: "reading 'show_interface'",
	},
	'tool:tool_tr_print': {
		open: 'refresh 1 is refused: the tool stays at status built after render.',
		step: 'refresh 1',
		match: "refused (false, status 'built')",
	},
	'tool:tool_transcription': {
		open: 'refresh 1 is refused: its build fails on the test3 caller (load_relation_list reads .model of a null media caller — it needs an AV record), so the tool renders its error panel and stays built. Its worker and model-job poll (P2-24) only start on a user action the cycle never takes; they are gated by test_tool_transcription.js (P2-24 legs).',
		step: 'refresh 1',
		match: "refused (false, status 'built')",
	},
});

/**
 * WARMED
 * What lifecycle_probe.js `warm()` installs before a baseline — and so never
 * charges to any suite. Each entry MUST be a reasoned page-lifetime registration
 * of the census (scripts/lib/client_lifecycle_census.ts PAGE_LIFETIME, same
 * file/kind/detail): client_lifecycle_census_tripwire holds the two together, so
 * warm() can never hide a per-instance leak. A new install in warm() is listed here.
 */
export const WARMED = Object.freeze([
	// a11y.js ensure_control_observer: created by the first label_group
	{ file: 'client/dedalo/core/common/js/a11y.js', kind: 'observer', detail: 'control_observer' },
	// ui.activate_tooltips: the ONE page tooltip's safety net
	{
		file: 'client/dedalo/core/common/js/ui.js',
		kind: 'global_listener',
		detail: 'document:pointerdown',
	},
	{
		file: 'client/dedalo/core/common/js/ui.js',
		kind: 'global_listener',
		detail: 'document:mouseover',
	},
]);

/** Kinds that depend on WHEN a stale step lands: allowed by an entry, never required. */
export const TIMING_KINDS = Object.freeze(['late_error']);

/** Every key a verdict was asked about in this page (the `unexercised` check). */
const exercised = new Set();

/** key → every growth kind it showed in this page (the `unobserved_timing` check). */
const observed = new Map();

/**
 * NOTE_OBSERVED
 * Record a kind a key showed outside its own verdict (a late throw charged by
 * its stack after the tool's window closed).
 * @param {string} key
 * @param {string} kind
 * @returns {void}
 */
export const note_observed = (key, kind) => {
	if (!observed.has(key)) observed.set(key, new Set());
	observed.get(key).add(kind);
};

const ok = { ok: true, message: '' };
const red = (message) => ({ ok: false, message });

/**
 * KINDS_VERDICT
 * Judge measured growth kinds against an entry's disclosed kinds.
 * @param {string} key
 * @param {Object|undefined} entry
 * @param {Array<string>} kinds - measured growth kinds, sorted
 * @returns {{ok: boolean, message: string}}
 */
const kinds_verdict = (key, entry, kinds) => {
	const listed = [...(entry?.kinds ?? [])].sort();
	const unlisted = kinds.filter((kind) => !listed.includes(kind));
	if (unlisted.length > 0) {
		return listed.length === 0
			? red(
					`${key} leaks after destroy: ${kinds.join(', ')} — own it (lifecycle.js scope) or disclose it in lifecycle_probe_reds.js`,
				)
			: red(
					`${key} is listed with [${listed.join(', ')}] but now also leaks [${unlisted.join(', ')}] — own it, never widen the entry`,
				);
	}
	// what MUST still show, every cycle: each listed kind that is neither a timing
	// kind (required per run, unobserved_timing) nor a disclosed race
	const racy = entry?.racy ?? [];
	const missing = listed.filter(
		(kind) => !TIMING_KINDS.includes(kind) && !racy.includes(kind) && !kinds.includes(kind),
	);
	if (missing.length > 0) {
		return red(
			kinds.length === 0
				? `${key} is listed with [${listed.join(', ')}] but is now CLEAN — delete its entry (or those kinds)`
				: `${key} is listed with [${listed.join(', ')}] but [${missing.join(', ')}] no longer shows — narrow the entry`,
		);
	}
	return ok;
};

/**
 * CYCLE_VERDICT
 * The ONE verdict of a probed cycle.
 * @param {string} key
 * @param {string|null} failure - the failing step's message ('<step>: …'), or null when the cycle completed
 * @param {Array<string>} kinds - measured growth kinds, sorted
 * @returns {{ok: boolean, message: string}}
 */
export const cycle_verdict = (key, failure, kinds) => {
	exercised.add(key);
	for (const kind of kinds) note_observed(key, kind);
	const entry = PROBE_REDS[key];
	const is_open = typeof entry?.open === 'string';
	if (failure === null && is_open) {
		return red(
			`${key} is listed as an open failure at '${entry.step}' but it completed: remove its entry`,
		);
	}
	if (failure !== null) {
		if (!is_open) {
			return red(
				`${key} cannot complete the cycle: ${failure} — fix it, or disclose it in lifecycle_probe_reds.js`,
			);
		}
		if (!failure.startsWith(`${entry.step}:`) || !failure.includes(entry.match)) {
			return red(
				`${key} is listed as failing at '${entry.step}' with '${entry.match}', but it failed differently: ${failure}`,
			);
		}
	}
	if (entry && !is_open && !Array.isArray(entry.kinds)) {
		return red(`${key}: a leak entry must list its kinds`);
	}
	return kinds_verdict(key, entry, kinds);
};

/**
 * PROBE_VERDICT
 * A completed cycle (no failure) — the component suite's form.
 * @param {string} key
 * @param {Array<string>} kinds
 * @returns {{ok: boolean, message: string}}
 */
export const probe_verdict = (key, kinds) => cycle_verdict(key, null, kinds);

/**
 * UNEXERCISED
 * The listed keys of a suite (by prefix) that no verdict was asked about in
 * this page: a disclosure no run reaches can never go red, so it is stale.
 * @param {string} prefix - 'tool:' | 'component:'
 * @returns {Array<string>}
 */
export const unexercised = (prefix) =>
	Object.keys(PROBE_REDS).filter((key) => key.startsWith(prefix) && !exercised.has(key));

/**
 * UNOBSERVED_TIMING
 * The listed keys of a suite with a disclosed TIMING kind that this whole run
 * (windows and stray throws) never showed for them. A timing kind is never
 * required per cycle, so the run is where it must still earn its place: an
 * entry whose late throw never fires is stale (narrow it, or delete it).
 * @param {string} prefix
 * @returns {Array<string>}
 */
export const unobserved_timing = (prefix) =>
	Object.keys(PROBE_REDS).filter((key) => {
		const kinds = PROBE_REDS[key].kinds ?? [];
		return (
			key.startsWith(prefix) &&
			kinds.some((kind) => TIMING_KINDS.includes(kind) && !observed.get(key)?.has(kind))
		);
	});

// @license-end

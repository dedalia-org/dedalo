// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0

/**
 * TEST_REGISTRY
 * Single source of truth for client test suites and groups.
 *
 * Each suite maps to one iframe run (one Mocha file via frame_runner).
 * - area: JS module name under test/client/js/ (without .js)
 * - model: optional query param for parameterized suites (e.g. test_component_full)
 *
 * ── TS-rewrite migration tiering (see scripts/client_test_runner.ts (KNOWN_FAILING)) ─────────────────
 * These suites were ported verbatim from the PHP client. Against the TS server
 * they are enabled in WAVES as the corresponding server models/tools land
 * (Phase 6). Only migrated groups are pushed into `test_groups` below, so the
 * `run all` gate stays meaningful. The full inventory of every suite — migrated
 * AND deferred (with the reason) — lives in the coverage ledger scripts/client_test_runner.ts (KNOWN_FAILING);
 * nothing is silently dropped. To enable a wave, add its group to `test_groups`.
 *   Wave 1 (ACTIVE): generic infra + pure-unit suites
 *   Wave 2 (deferred): per-component life-cycle suites  → as models port
 *   Wave 3 (deferred): per-tool suites                  → as tools port
 */

import {elements} from './elements.js'

/**
 * Generic integration / infrastructure suites that pass against the TS server
 * today — the Wave 1 gate. (Split from the breadth-sweeping generic suites below,
 * which depend on Phase 6 component/model breadth; see scripts/client_test_runner.ts (KNOWN_FAILING).)
 */
export const generic_suites_green = [
	'test_key_instances',
	'test_get_instance',
	'test_delete_instance',
	'test_instances_lifecycle',
	'test_event_manager',
	'test_unsaved_guard',             // THE data-loss guard, per model: typing into an edit-mode field must arm window.unsaved_data BEFORE any commit/blur. Driven off elements.js so a new component model inherits the gate. Regression for the blur-committed views (component_input_text, component_date, select, …) that reached no registry until blur, so a reload dropped the typing with no prompt — component_text_area was immune only because it debounces on keystrokes.
	'test_css',                       // ontology-css engine (page/js/css.js): .wrapper compound vs '>' child scoping, every comma branch scoped, two elements sharing one @media both keep it (native nesting, owner-keyed), ':hover'/'&' nested, numbers accepted, legacy v5 style/mixin skipped, identical re-set no-op / changed body replaces, replace survives browser selector re-serialization (':before'), prune evicts the cache, dark counterpart. Backend-free.
	'test_events',                    // when_in_dom shared-observer gate: sync fast path + return forwarding, exactly-once deferred fire, multi-callback per node, drain→re-arm lifecycle, throw isolation, re-entrant registration (events.js JSDoc invariants)
	'test_tr_mark_scan',              // tr.get_mark_pattern's -data:(.*?):data marks run the LINEAR scanner (tr_mark_scan.js): the retired regexes verbatim are the oracle — same matches/captures via matchAll/replace/match/search/test/split/sticky on seeded texts, byte-identical add_tag_img_on_the_fly render — and a line of unterminated openers stays under a time bound in every family (was O(n²): a stored hostile text_area froze the tab). Backend-free.
	'test_components_activate',      // green after component fixes (was flaky, now stable 3/3)
	'test_components_data_changes', // green after save-response DataItem-shape fix (dispatch.ts)
	'test_no_logged_error',
	'test_unknown_error',
	'test_api_error',                 // THE client error model + transport (envelope v2 / transport class → ApiError code; the v1 mirror is never read; fetch_api retry keyed on retryable + Retry-After; data_manager.request failure contract). Backend-free: window.fetch stubbed and restored.
	'test_error_policy',              // the pure code → action table (exact → domain.* → *), bare v1 tokens are no longer aliases, additive registration that refuses core overrides; handle_api_error surfaces without a backend (relogin asserted NOT to open when not logged in).
	'test_render_api_error',          // the one renderer: label → ${param}/%s → message → code; XSS — every surface renders '<img onerror>' as TEXT; the panel always carries request_id; debug suffix only under SHOW_DEBUG.
	'test_login_reset_refusal',       // a REFUSED recovery-code request (auth.maintenance, ok:false) shows its error and stays on the request view — never 'code sent' with no reset_id; control: an accepted answer advances to the confirm view. Real login panel, request_password_reset stubbed on the instance.
	'test_client_xss_escapes',        // CodeQL alert 7930/alert 7940/alert 7941/alert 8032/alert 8033/alert 8105: a record/user value is TEXT at the vector_editor delete dialog, the search row label, the graph field text, the tool_transcription speaker dialog (people records) and every ui.confirm header (payload '<img onerror>' → no <img>, exact textContent); a __proto__ URL key / typed query never re-parents an object. Backend-free.
	'test_client_render_residuals',   // P3-2 + P3-10 (2026-12-19 audit): the markdown renderer (tool_assistant + tool_sitebuilder) never restores a sentinel into an href, never lets bold/italic write into one, refuses a source NUL as a forged sentinel; the graph list groups by the TEXT of the DataItem entries (not the absent `value`: one "undefined" group) and renders the label as text. Backend-free.
	'test_client_local_doors',        // Q8.1 (P1-3, P2-25, P2-27): save / change_value / create_new_section / autocomplete_search ALWAYS answer an envelope — failure, client.refused, skip (request_skipped) or success; a new dataframe frame is ONE save (add_new_element + caller_dataframe, no client create/delete): a refusal opens no editor and is not resent, a double click shares it; preset field saves are each judged and roll back; nothing a server did not answer is cached. Writes are stubbed: no DB write.
	'test_embedded_error_scope',      // page_globals.page_error is the PAGE's failure only: an embedded instance's refused build (an inspector dd15 block) never sets it — nor does the page's every-request api_error listener — while a page-root refusal does (control); with the slot set an embedded sibling (relation_list) still renders its own node, a page-root render gets the panel (control); SPA navigation clears the slot and the next element renders. Blocks 1-2 backend-free (data_manager.request patched); block 3 drives the real page on the suite server.
	'test_portal_target_access',      // a portal row opens its record only when the row's target section is readable (the per-target grant stamped in request_config sqo.section_tipo, string-coerced): pencil hidden + edit_record_handler refuses on permissions 0; the default row's context menu keeps opening a section absent from the sqo and its window refreshes with destroy:false (backend-free stubs). An EMBEDDED rendered test80 portal whose refresh read is refused perm.denied keeps its rows, stays 'building' during the dispatch then 'rendered', never appends the page panel nor sets page_error, toasts the refusal; a page root keeps the page-scope failure (control); a refused portal page turn / embedded test3 list search restores the sqo it changed (build_autoload live_refresh, snapshot_read_state).
	'test_request_activity',          // the slow-server cue is ONE page state: N parallel slow data_manager.request calls publish 'slow' once and 'idle' when the last settles, with no notification bubble; background actions / busy_notice:false never feed it; the indicator paints idle/slow/very_slow (one sentence, role=status, idempotent mount); prepend_bubble merges identical bubbles into one ×N. Backend-free: window.fetch stubbed and restored.
	'test_relogin_identity',          // A QUEUED ACTION NEVER RESUMES AS ANOTHER USER (LEAD-2 + CLIENT-5): a real component save and a real build_autoload hit auth.not_logged, the real overlay is dispatched through login.action_dispatch as another user / without a user_id / on a page without one — zero re-sends, one reload (through error_dispatch's reload seam), the page identity latched so the next save sends nothing until the page's own user logs in; the same user resumes exactly once (positive controls). data_manager.request patched on the shared singleton for the case's saves and probe read only — the overlay's own context is real; nothing is written.
	'test_current_password',          // A REFUSED CREDENTIAL SAVE ASKS AND RESENDS ONCE (RCY-160): a real component save answered auth.current_password_required opens the current-password dialog; the typed password rides the ONE resend as the top-level RQO field current_password (the same edit), is not kept on the instance, and a later save carries none; cancel sends nothing more (edit stays unsaved); a refused proof says so in the next dialog; the policy keeps the page silent beside the dialog. data_manager.request patched for the case's saves only; nothing is written.
	'test_error_stream',              // streams reject with an ApiError (server code on a non-2xx envelope, client.* otherwise); read_stream's unparseable frame carries client.bad_response under `error`; normalize_stream_error on v2 frames (the v1 frame shape is not read). Backend-free.
	'test_process_status_open_failure', // update_process_status settles its caller when the status stream cannot be OPENED (fetch rejects / 403 envelope / 500 / 2xx without body): callback exactly once with a terminal frame carrying the coded failure, stated panel-local in the container (never page_error, never the page panel), no dangling reader; a clean stream is the control. Backend-free: window.fetch stubbed and restored.
	'test_page',
	'test_ts_object',
	'test_ts_object_extended',
	'test_component_lang_switch',     // ONE LANGUAGE'S TEXT NEVER OVER ANOTHER'S (RCZ-063): the tools' language selectors over a real text editor and the real server, a record of its own. A second pick while the first loads, a read that fails, a text typed just before, an edit the server refuses: the stored text per language is what is asserted.
	'test_ts_sibling_order',          // THE ORDER THE TREE SAVES (RCZ-060 / RCZ-258): a level against a stored list that answers pages and takes save_order like the server (whole list or refused). A search-cut level completed by "Show more" saves every untouched term where it was; a typed number is the rank among descriptors with a non-descriptor in the way; a child with no stored order stays last; a deleted child never makes the next page skip one; a level past the row window keeps the saved order and its open rows on screen. Backend-free. Same stored level: what a mutation, a failed read or a refresh leaves on screen (a child added past the page, "Show more" after a failure, the arrow, the ND panel, a move into a node that cannot be read, a deleted root, a failed indexation read: RDA-1120/1121/1218/1219/1220/1270/1271/1273). The recursive indexation badge asks for its branch by the root term, on every page and total (WC-2026-12-26-indexation-grid-branch).
	'test_ts_object_config_marker',   // staged machine-name config, tree half: a node whose get_node_data carries config_state gets a marker on its term line; an inline term save refreshes the node so the marker follows the save. Backend-free (mocked data_manager.request).
	'test_ontology_config_tools',     // staged machine-name config, tools half: inspector config row + tool_ontology_parser held list / record links + tool_ontology linked lines. Backend-free.
	'test_ontology_config_banner',   // staged machine-name config (WC-2026-11-04-ontology-machine-names addenda 2026-12-07), edit-form half: entry.config_state / save data.config_state → banner (one line per defect kind, link to its first component, note, held line), config_invalid marks by instance lookup (re-applied after a component re-render), save subscription set / absent-unchanged / clear → complete line, textContent only. Backend-free synthetic zzcfg0 address; real served labels.
	'test_widget_calculation',        // T1-18: a calculation value / label_before renders as TEXT on the first render and on every update_widget_value event (was inner_html / innerHTML). Backend-free.
	'test_menu_change_lang',          // re-review item 2 (WC-2026-11-22-change-lang-declared-data-lang): the menu's DATA-language selector offers exactly page_globals.dedalo_data_langs (the set change_lang accepts, never lg-nolan; floor: differs from the interface langs on the suite), and change_lang does NOT reload on ok:false (the published refusal stays visible; loading cleared) while a stored change reloads. Real suite server; nothing stored.
	'test_lang_fallback_entries',     // T1-34 review: a CLEARED translation ({id, value:''} / '<p></p>') beside the server's fallback_value renders the marked fallback in the merge helpers (render_fallback_value, get_fallback_value) and the real input_text list/mini/text + text_area list views — the item's truthiness no longer hides it; controls: filled entry wins, '0' is a value, no fallback sent → blank, fallback escaped. Backend-free.
	'test_section_group_add_label',  // T1-28: the section_group edit render honours the server's add_label — false (section_group_div) → no header, no_margin, content visible even over a stale collapsed IndexedDB 'status' row (no toggle left to reopen it); true → the labelled icon_arrow header, collapse state honoured. Backend-free; seeded rows deleted after.
	'test_render_budget',             // THE BROWSER MUST NOT BUILD WITHOUT BOUND (audit P2-31 / CLI-29 / CLI-30; bun half: test/unit/client_render_budget_native.test.ts): a 5,000-entry list page keeps ONE section_record per entry in content_data (the record window, engineering/wire_contract/WC-2026-10-30-section-record-row-box.md) and builds ≤ ROW_WINDOW_MAX_ROWS of them (placeholders are leaves), ar_instances holds exactly the built rows, reveal(n) builds children[n] in place and a far scroll releases rows (their records leave ar_instances), destroy nulls record_windows; every portal edit view and both tool mosaics do the same, and the tool mosaics stay drag sources (draggable tile, text/plain row payload without the portal MIME type, touch tap pick, a cataloging card dropped on a ts_object term reaches its drop handler); a thesaurus node with 5,000 children materializes ≤ that many (its own row_window); plus sqo_limit — the client ceiling is the SERVER's page_globals value and bound_sqo_limit never yields 0. List block on the real test3 section (suite DB) with synthetic entries; tree block mocks data_manager.request like test_ts_object.
	'test_row_invariant',             // THE ROW INVARIANT on every adopted view (section default/base/thesaurus, TM tool/mini/history, portal edit default/content/line/tree/indexation/mosaic, portal list default/line, both tool mosaics) at N = 0, 3, 201 and the page ceiling, through the lock + content-render door: one section_record per entry, built = min(N, bound), aria-hidden leaf placeholders only above the bound, roles per layout (table/rowgroup/row, list/listitem, a header-less zero-row table drops role=table), `.list_after` the one non-row sibling (no_records, print notice), ar_instances === built after every transition, generation only grows; plus real-data legs on test3 — pagination, a pending row node refusing navigate/refresh on Cancel (nothing changes) and discarded on OK, the generation surviving refresh({destroy:true}). WC-2026-10-30-section-record-row-box.
	'test_portal_row_drag',           // the portal row drag with REAL DragEvent/DataTransfer on the generic pair test1611 ↔ test1613 (records created at runtime, swept after; limit 2; default view by explicit override): sort_data gets absolute keys on page 1 and 2, one real reorder on page 2 persisted and read back, mosaic/line row sources, MOVE into the empty partner through its wrapper, a foreign drag bubbles un-prevented, no source under declared order (non-empty draggable_to, with/without view_order) nor under a view_order, the handle has no hide class, a stale generation is refused unsent, touch tap-pick/tap-place and a foreign pick not consumed. WC-2026-10-30-section-record-row-box.
	'test_portal_order',              // the portal order model, client half (stage O2, WC-2026-10-31-portal-order-model) on the generic self-portal test80 → test3 (records created at runtime, swept after; limit 2): a header click is a TEMPORARY view_order (the read carries sqo.view_order, nothing written, no drag source), the indicator "<Order>: <column> ↓/↑" with reset + save <button>s, pagination and a destroying refresh keep it, reset clears it (drag source back), save current order = ONE sort_by_column then cleared; declared order (injected client side): permanent indicator without buttons, header view-sort still works with reset but never save, no drag source either way. The column opt-in is injected client side and the API observed through a data_manager.request spy (no suite portal declares sort_by_column; the server half is test/unit/portal_order_native.test.ts).
	'test_component_common_changed_data',
	'test_component_common_update_datum',  // the response merge into the shared datum keeps the server's EMISSION ORDER for unseen data + context items (the backwards loop pushed them REVERSED: a rating frame child [edit+datalist, solved] became [solved, edit] after a tool_time_machine apply and the chip threw) and still updates matched items IN PLACE. Backend-free: the shipped function on a plain object.
	'test_section_record',           // the row engine between the section's shared datum and its children: the two child-build error paths (edit must not HANG on a rejected child; the list waiter must reset so a retry can rebuild) plus the whole backend-free surface — init defaults/double-init guard, get_component_data (identity tuple, stubs, section_group, component_dataframe id_key pairing ladder), get_component_info, the edit context filter (dataframe in/out by caller model) and the list column build (order, dedup, search ddo_map fallback, missing-context skip, one shared build pass, fixed_mode). Children are FAKE instances pre-registered under the exact key build_instance will ask for, so a built child PROVES the key contract — including the dataframe's `_<id_key>_<main_component_tipo>` id_variant, which is what makes the exclusion cases prove an absence rather than a cache miss.
	'test_section_list_header',      // THE LIST HEADER SURVIVES PAGINATION in both list shapes: the LEGACY one-grid shape (`.header_wrapper_list`, `.content_data` and every `.section_record.list` display:contents, the header cells row 1) and the ROW-BOX TABLE (`.list_body.layout_table`, engineering/wire_contract/WC-2026-10-30-section-record-row-box.md): the list_body owns the column tracks and the header, content_data, every row and a REAL record-window placeholder are full-span column subgrids, columns stay 1px-aligned and the header height stable across a content_data swap. Pins the overflow law that keeps WebKit honest — `.head_column` (and its `.with_sub_header` re-declaration) must NOT clip the VERTICAL axis (`overflow-x: clip; overflow-y: visible`); with `overflow: hidden` WebKit keeps a wrong intrinsic row height and the header collapses to a sliver (measured 48.1px → 22.1/35.1px on oh1) while Chrome/Gecko are fine. Backend-free synthetic grid on the real main.css in a 1200px fixture iframe (the suite frame is under the responsive breakpoint, where the header is hidden) plus a 360px phone-card iframe; the WebKit-only failure was reproduced and the fix verified in a WebKit probe.
	'test_section_color_stripe',     // WC-2026-11-25-section-context-color, client half: apply_section_color (the helper view_default_list_section.render calls) marks the list body with .has_section_color + --section_color, and the real main.css paints a 4px stripe on the Id header + built Id cells (desktop/print, not placeholders) or down the whole phone card edge; no colour → nothing. Backend-free, 1200px + 360px fixture iframes. Server half: test/unit/section_context_color_native.test.ts.
	'test_caller_chain',              // a NESTED component's own reads (page 2 via build_rqo_show, the in-cell autocomplete via build_rqo_search) name their caller chain in rqo.source.callers — outermost component first with its mode (edit), or the section as root for a list column — so the server (relations/caller_chain.ts) resolves the cell under its caller: injected children keep their inherited read and the search floor admits them; top-level / dataframe / tm / cyclic chains send none; a component whose SECTION map injects its children (top-level, or the outermost of an edit chain) is rooted at the section. Backend-free.
	'test_nested_portal',             // nested-ddo_map plan W5: (b) PER OCCURRENCE — two contexts / data items of one key stamped with different `caller_chain`s: each row (list columns AND the edit child set) builds its OWN occurrence (the stamped chain is a suffix of the row's component path, longest wins), and update_datum keeps the occurrences apart while a suffix-related chain updates in place (backend-free); (a) CONSISTENT PAGING on the suite server — a NESTED test80 under the REAL nesting portal zzcnp2 (runner-installed situation, src/core/test_data/nested_portal_fixture.ts) with an injected show [test211, test52] (its own map is [test52]) sends that show + source.callers on page 1, page 2 (real navigate) and refresh: columns and order hold, records[1] without a value keeps an empty test211 cell, and page 2's test211 value proves the server resolved the sent map; E11 — a fixed_filter refresh (grafted onto the real answer) merges ONLY the sqo, the injected show stays, and the REAL answer to a refresh re-sending a stale fixed_filter carries the server's own sqo, never the echo; select_by_caller_chain never hands a cell another parent's entry (absorbed chains); a section-injected top-level portal sends its show. The chain is VERIFIED server side: a read with the chain alone (no show) still brings test211 on page 2, a forged chain (test80 above test80) does not. Records created at runtime, swept after (count-proved).
	'test_open_related_data',         // the "open relationships" dialog's SQO scoping — the edit-mode found-set offset used to skip the single pinned row, so read_raw returned nothing and no window opened; backend-free (data_manager.request patched on the shared singleton)
	'test_relation_list_open_related', // WC-2026-12-05-search-references-leaf: relation_list's "open related records" pins its window with ONE `references` leaf on the host locator — no get_relation_list id fetch, no csv section_id `q` (it passed the 64 KiB search-value bound for a heavily cited record); ALT target passed through, a refused popup answers false. Backend-free (data_manager.request + window.open patched). Server half: test/unit/search_references_leaf_native.test.ts.
	'test_create_source_declared_properties', // WC-2026-12-05-client-config-door: create_source sends source.properties ONLY when the instance was created with DECLARED properties — never the served context echo (common / area_common / widget_common / component_common init via declared_properties_of; a page element's context properties are flagged properties_from_context); the echo itself is refused by the real server (request.config_override_refused), a page element's get_data is served.
	'test_ui_render_edit_modal',      // the per-cell edit modal's caller chain — the surface that makes component tools reachable from a section LIST (WC-059 sibling work); backend-free (fake instance pre-registered in the shared registry)
	'test_inspector_loading',         // THE inspector block-loading contract (load_block): the server-loaded blocks (relations, latest changes, component history) install the shared placeholder + spinner BEFORE the round trip resolves — they used to empty/dim an empty body and wait, which read as a hang on a busy server — and they do not load twice: an unchanged `key` reuses the DOM (or joins the in-flight load) while `reload:true` (save / section re-render / page turn) reloads, a failure is never remembered as loaded, and all three blocks show the SAME placeholder type size. Backend-free: the task is the caller's own promise.
	'test_inspector_record_info',     // the inspector's Created / Modified / Published rows load from their OWN request (dd_utils_api::get_record_info), never the section read: request shape, text-only fill (a user name is data), state line, per-record cache, a response for a record the inspector left is dropped. Backend-free (data_manager.request patched).
	'test_inspector_tm_access',       // the inspector history blocks follow the server's per-principal grant (context.config.time_machine_list, WC-2026-10-22-tm-scope-whole-request): null → no Latest changes / Component history block and no dd15 request; a refused build renders ONE quiet panel-local line (request_id in the tooltip) and never render()s the failed instance — never the page-level no-access panel. Backend-free (data_manager.request patched).
	'test_tm_note_create',            // the TM note view creates its note through ONE dd_component_text_area_api::create_tm_note request carrying only matrix_id (T0-4): no generic create, no client save of the Code, no section named; a non-author sends nothing (UX guard — the server enforces authorship + TM access); the author is the served tm_user_id, never created_by_user_id (the note creator, F5). Backend-free (data_manager.request patched).
	'test_inspector_relation_list_access', // the inspector Relations block follows the server's per-principal grant (context.config.relation_list_tipo, WC-2026-10-27-relation-list-grant-stamp) AND needs a record: null tipo or null section_id → no block; relation_list.build() / fetch_inverse_relations with no record send no null pin (WC-2026-10-27-start-deep-link-record-scope); a refused read → build false, total 0, build_error, ONE quiet .inspector_block_failure line. Backend-free (data_manager.request patched).
	'test_relation_list_paginator',   // the inspector Relations panel renders the SAME compact mini strip as Latest changes ('« ‹ › » 1-10 of 405') — a real paginator instance, not the bespoke Total/Page line — and a click on its next arrow turns paginator_goto_<id> into the offset the panel rebuilds from and republishes relation_list_paginator_<section_tipo> (a missed subscription = dead arrows). Backend-free: built with autoload=false + an explicit total.
	'test_paginator_page_turn',       // a page turn's height FLIP measures the rows container (.list_body) when it has a box, and the caller's own node when it is display:contents (the inspector's Component history — it used to skip the animation while Latest changes and Relations animated, which made the three panels page differently). Backend-free: synthetic caller node + real paginate(), Element.animate recorded.
	'test_section_lock_cleanup',      // a read-only Time Machine list sends NO lock-state request on navigation (WC-2026-10-23-own-lock-cleanup-ungated): paginating the embedded tm-mode dd15 list (inspector Latest changes) and a tm-mode list on a non-dd15 section (the row source decides, not the tipo) send no update_lock_components_state — the dd15 one was a 403 for every non-admin — while a normal section still sends its one delete_user_section_locks (control). Drives the shipped section.prototype.navigate (refresh stubbed); backend-free (data_manager.request patched).
	'test_section_total',             // section.get_total shares a pending count only for the SAME query: a search that resets total while the old filter's count is still in flight gets its own count, and the late old one cannot overwrite the new total; a REFUSED count releases its promise so the next call counts again (RCY-299). Backend-free (data_manager.request patched, counts resolved by hand).
	'test_a11y_keyboard',             // THE KEYBOARD IS A REAL USER (audit P1-18 / CLI-10, CLI-11, CLI-22): real KeyboardEvents at the surfaces a cataloguer uses — the component label association (including a control appended after the wrapper was built), icon-only button names, Enter/Space on the thesaurus row's arrow and term, and the dialog's role/name/focus-in/inert/restore. Every other suite drives the client programmatically, which is why a keyboard-dead widget was indistinguishable from a working one.
	'test_escape_ladder',             // T1-P07: THE ESC LADDER (run_escape_ladder) under the REAL page keydown handler and real KeyboardEvents — an unbound component_text_area no longer swallows ESC as its AV play/pause key (owns_escape is LIVE: event_manager subscriber count), and component_json's editor (which stops every keydown) reaches the ladder after its own dispatch (macrotask; an ESC CodeMirror consumed wins). Controls: input_text, bound text_area keeps play/pause, reconfigured key, modal precedence, once per event. Read-only on test3/1.
	'test_open_tool_window_features', // a tool's windowFeatures on the OPEN path (open_tool → view_window / view_modal): the grammar module is loaded on the first tool that declares features, not with the page (page_load_budget_native), so its reaching both doors is gated here — the legacy relative form arrives at window.open as a number, a value outside the grammar opens nothing and names its key (never run), no features = a new tab, a modal key outside the size allowlist builds no modal, and a refusal releases the synchronous opening guard; declared modal sizes land on the box; and the URL the window door built is handed to tool_common.init (the OPENED window's code), which must rebuild the caller, caller_options and tool_config from it (window.open replaced; the init case builds test52 of test3 on the server).
	'test_tool_open_as_attach',       // a tool's open_as:'attach' (open_tool → view_attach): no modal/window, the tool's own attach() onto its live caller (test52 of test3, built on the suite server), render() never; the button is a toggle (aria-pressed, data-tools-attached on the caller node, is_tool_attached) and a second open detaches + destroys; an open while loading is refused (aria-busy + .loading meanwhile); a caller render/refresh re-attaches onto the new node (detach then attach, one UI) and a real caller destroy tears it down; a missing detach / throwing / falsy attach resolves false, cleans every marker and dispatches ONE client.render_failed {reason:'tool_attach'}. A caller's surface_ready() is awaited before every attach (no timeout; a render/destroy/toggle-off cancels the wait; a rejection is an attach failure); a throwing detach still tears down and a throwing destroy evicts the instance (a reopen builds a fresh one). The tool is a scratch fixture (test/client/fixtures/tool_test_attach, never under tools/) reached through the DEDALO_TOOLS_URLS additional-root door, mapped only for the suite.
	'test_command_palette',           // the app-wide ⌘K palette: the current section's tools (tool_identify gated, never the menu's), menu sections with <mark> flag, recents from user_navigation (swap_tipo, stale dropped, cap 8), accent-insensitive filter, Enter/arrows/Esc/focus return, providers, no open over a modal. Backend-free (fake page).
	'test_service_autocomplete',
	'test_components_lifecycle',     // green after component_iri label-dataframe port (dd560 request_config + context) + external search fix. Q7.2: its DESTROY leg is the lifecycle probe (before init == after destroy: global listeners, intervals, workers, live observers, event_manager subscriptions), reds disclosed shrink-only in lifecycle_probe_reds.js.
	'test_lifecycle_scope',          // Q7.1 THE LIFECYCLE PRIMITIVE (core/common/js/lifecycle.js), real listeners/timers/Worker/observers/event_manager: dispose ends each (outcome, not bookkeeping), LIFO, idempotent, isolated disposers, registration-after-dispose undone at once, is_current as the stale-async ticket, the refcounted shared resource; and common.js's two lifetimes on a real test3 component — init creates self.scope, refresh ends self.render_scope, destroy ends both.
	'test_tool_lifecycle_cycle',     // Q7.2 EVERY REGISTERED TOOL (dd_tools_api user_tools, never a hand list), opened from the first test3 caller that offers it: open → render → refresh ×3 → destroy must leave zero growth on the lifecycle probe. A leak or an open failure is red unless disclosed in lifecycle_probe_reds.js (shrink-only, P-row sites named).
	'test_components_render',        // same — component_iri list/text + component_external search now render
	'test_others_lifecycle',         // green after list_uploaded_files port (dispatch.ts)
	'test_job_tray',                  // the LONG-PROCESS monitoring surface: format_elapsed's boundaries (the readout an operator watches during an hour-long transcode), the shared #floating_dock reuse law, and THE CONNECTION-RELEASE law (a cancelled follower must close its stream — six abandoned ones starve the origin's six HTTP/1.1 slots and freeze the whole page). Backend-free: pure/DOM + a stubbed request_stream — a rendered tray needs a logged-in backend with live jobs.
	'test_area_thesaurus_navigate',   // the search / Show all door of the thesaurus + ontology area: one failed navigation must not kill the next (refresh refuses a non-'rendered' area), and an overlapping one is queued, not dropped. Backend-free.
	'test_thesaurus_pane',            // the picker SURFACE: the thesaurus mounted inline in the caller's own wrapper. Separate from test_thesaurus_picker because it DOES import component_portal (that file's not importing it is one of its assertions). Pins the liveness rule — reuse is decided by asking the area instance, never by a "built" flag, because the refresh() every pick triggers destroys it through ar_instances.
	'test_thesaurus_picker',          // the relation view:'tree' term picker — the shared picker module (selection set, capacity, per-node selectability) and the in-page host's teardown. Backend-free: pure/DOM against a synthetic caller, no component_portal in scope (that isolation is itself an assertion — it is what lets edit-in-list add a host rather than a second picker).
	'test_component_dataframe_delete',  // the dataframe DELETE door, backend-free: delete_dataframe selects the stored frame entries by their PAIRING (id_key + main_component_tipo, entries WITH an id) and hands them to unlink_record — it used to pass a locator with no id, which the save path's remove cannot match, so the button removed nothing; refuses (false, no unlink) when nothing paired carries an id (WC-2026-09-06-dataframe-delete-policy-on-slot; the modal's second confirm left with the hard policy, WC-2026-09-29-dataframe-hard-delete-retired).
	'test_component_dataframe_rating',  // a list slot's rating chip reads ITS OWN ROW's frame child: the list datum is shared by every row and the TM history list emits the same frame target once per row, each AS OF that row (row_section_id) — get_rating ignored the row, so every row showed the first-emitted (live) copy (WC-2026-09-29-tm-preview-frame-children-as-of). Backend-free: a plain slot object + get_rating.
	'test_component_dataframe_tm_read_only',  // a dataframe inside a Time Machine surface is HISTORY: the list chip is inert where the slot is not the live editable record (permissions < 2, a dd15 history cell, a tool preview) — its door opened the LIVE target in an editable modal whose Delete unlinked at (host, dd15 row id); and every descendant of a TM surface (whole caller chain, is_time_machine_view) skips the live sync_data subscription — a preview frame child (rating) followed live saves (WC-2026-09-29-tm-preview-frame-children-as-of). Backend-free: plain objects.
	'test_diffusion',                // needs the RUN'S PINNED diffusion domain (scripts/client_test_server.ts SUITE_DIFFUSION_DOMAIN='test'): matched by term, the installation's domain name resolves to a truncated clone on the suite database and the section map comes back empty, so the inspector draws no opener. Green after the selector fix: the inspector's diffusion opener is a SPAN (`.button.diffusion`), never a `button.diffusion` — nothing else was wrong. Its Publish cases now assert the button renders and is confirm-gated, and ANSWER THE CONFIRM WITH NO: a confirmed click fires a real publish to the configured target and returns before the stream ends, so the old click asserted nothing while writing to a live target every run.
	'test_update_code',              // FIRST area_maintenance widget suite: the update_code panel render (dd_readout + shared server picker, dead surfaces gone) and the server-picker cross-widget contract — selecting a CODE server must NOT publish ontology_server_select_change nor reset a co-mounted update_ontology reference row (the picker publishes nothing itself; only update_ontology's own on_change callback does). Backend-free: fake server descriptors, test-only storage keys.
	'test_legacy_passwords',         // the legacy_passwords maintenance widget (WC-2026-11-19-maintenance-legacy-passwords-widget): the census (no count and no form before the value loads; nothing to convert → no keys asked), CHECK = a dry run that walks the server's batches (next_after) to ONE summed report, CONVERT asks first, sends execute:true and re-states the count from the server recount, unconverted accounts listed by name as TEXT, the typed v6 key values never pre-filled / kept on the instance / written to browser storage, a refused batch keeps what was done before it. Backend-free (data_manager.request patched).
	'test_tool_stores',              // the tool_stores maintenance widget (WC-2026-12-28-maintenance-tool-stores-widget): nothing claimed before the value loads, set-aside offered only to who may run it and never on a store in use, a declined confirmation sends nothing, the request carries the owner shown, a refusal is shown. Backend-free.
	'test_build_database_version',   // the install-database panel of build_database_version (WC-2026-11-26-build-database-version-panel): the pure seed-state badge + release line; before the value loads only the intro (no pickers, NO preflight request); loaded = source + output pickers (an unavailable output disabled) and a preflight for the default choice, a new pick re-runs it; Build enabled only on an ok report, a failed check shows its exact fix. Backend-free (data_manager.request + the job-handle lookup patched).
	'test_update_data_version',      // the Update-data panel never says "updated" about a database it cannot update (T2 D08-b, WC-2026-11-19-data-version-unreachable): a value carrying `notice` (a v6 database — no rung matches, update_version null) renders the server sentence as error_text, marks the widget card danger and prints NO "Data format is updated"; the sentence is WORDED FROM THE LABEL CATALOG (update_data_notice_unreachable, the server's notice_data facts in its ${placeholders} — a swapped catalog entry is what prints), the server sentence verbatim only when the dictionary lacks the key; controls: no notice / an empty one keep the up-to-date sentence, no danger. Backend-free: the server's value shape on the instance, a built widget card. Plus EVERY MAINTENANCE PANEL through widget_common: a value never read or refused draws no control and no state, only its error and Retry; a refused run prints the server's sentence; check_config prints its findings; the backup poll ends with its widget (RDA-936/953/1119/1123/1181/1269).
	'test_unit_test_widget',         // the unit_test maintenance widget RENDERED with each server posture (W9 review3 #12, RCX-297): the long-process probe (server-refused outside dev mode) drawn once only for dev_mode === true; false / a truthy non-boolean / no posture fail closed (no probe, the dev-only notice); the JS runner button only for harness_available === true. Backend-free (local-db lookup patched, request refused).
	'test_add_hierarchy',             // the Maintenance › add_hierarchy widget + its import block (render_hierarchies_import.js, extracted from the retired browser wizard — WC-2026-10-12-install-surface-removed): typology-grouped rows with the installed chip, the live filter count + no-match note, declared thesauri pre-ticked (never locked), the import body is the widget's own widget_request (never dd_utils_api), reset sends only installed TLDs, the block refuses to render without its endpoints, and the spinner is VISIBLY animated by the widget stylesheet while a request is pending. Backend-free: data_manager.request / confirm / alert replaced and restored.
	'test_publication_hosts',         // the publication_hosts maintenance widget (PUBLICATION_HOST_SPEC phase 3): an unusable registry (registry_invalid / hosts null) is a LOUD state, its registry.check row through check_row (never an empty list), operator strings render as text, check rows labelled through check_row's `publication_hosts` prefix (default prefix unchanged), controls only for root, agent commands disabled until the pairing is proved, confirm-gated actions with spinner/outcome/reload-on-success, edit form prefilled from the row, blank settings sent as null; plus media_control's one line that asks the dashboard to open it (OPEN_WIDGET_EVENT, maintenance_events.js). Backend-free: request/confirm/reload replaced on the instance.
	'test_publication_host_setup',    // "New publication host" (render_new_host.js): root-only section (drafts_state present), a corrupt drafts file is LOUD, draft cards (state, listener, kit sha; download disabled until built; the package upload only for an awaiting two-machine draft, no address input), Propose fills / Save sends exactly the draft keys, a refusal marks details.fields and shows label + sentence, the upload sends base64 + passphrase once and clears the passphrase, Download hands the decoded kit to save_file. Backend-free: request/confirm/reload/save_file replaced on the instance.
	'test_publication_api_panel',     // Maintenance › Publication server API (C8 F6 / C9 F8): the configuration facts as labelled lines (domain, languages, resolve levels, API v1 databases by NAME, published section count), unset said as 'not set'/'none', NO raw JSON dump of the value and no API v1 access code in the panel, values as text never markup. Backend-free: the real widget renders a server-shaped value.
	'test_publication_api_lockstep',  // publication_hosts API lockstep block (pubhost phase 4): engine release vs each host's v2/v1, last push, ok/amber/red chip, refusal named as text (never markup), "not verified yet" keeps push enabled, no push button for non-root, runtime_invalid flag in the panel, confirm-gated single push_apis call that shows the server sentence and reloads. Backend-free: pure view + a real instance with request/confirm/reload replaced.
	'test_door_capability',           // no maintenance panel offers an action its user is refused (WC-2026-12-23-maintenance-panel-capabilities): every enabled control of every panel whose value carries `capabilities` is USED on the real suite-server value, and the requests that leave are read — all capabilities false = no superuser action asked for (a move_* dry run excepted), all true = the same walk reaches them; a census of every announced action, the root-only note, Restore / Execute drawn for root only. The value reads need the server; while a panel is walked data_manager.request answers a refusal, nothing runs.
	'test_move_transform',            // the move_* widgets' run flow (core/area_maintenance/js/move_transform.js): dry_run sent EXPLICITLY (the panel used to send none, so it could only ever preview — no control reached the execute), a preview job first, Execute revealed only by a preview that ended CLEAN (no coded error, ok, a dry run), refused when the selection changed since the preview, confirm-gated, running the previewed snapshot with dry_run:false once. Backend-free: injected exec/track/confirm/alert, a fake caller.init_form.
	'test_client_action_outcome',     // P2-2 (CLI-16/17/18): a client action READS its own outcome — a throwing loader leaves the engine's error panel in the container (never an empty node); the big modal's scroll restore fires on ITS close, not a nested confirm's; the autocomplete's default pick surfaces link_records refusals as a notification. Backend-free: synthetic loader, stubbed window.scrollTo, fake caller.
	'test_search_teardown',           // P2-2 (CLI-19): remove_model_node is THE filter-model teardown door — a removed group (nested too) returns the instance registry and the event table to baseline; reset() rejects on a throwing refresh instead of hanging. Builds the situation: real component_input_text instances on the test3 playground, each holding a live subscription.
	'test_additional_text_area',     // green after (1) dispatch catches handler throws → graceful result:false (was raw 500), (2) the test480 "map of grapes" demo ontology (src/core/test_data/map_of_grapes_fixture.ts, auto-provisioned by scripts/client_test_runner.ts pre-run) with test506's key_up_f2 observe, (3) the text_area edit-mode features.av_player port (structure_context.ts) that binds F2→build_tag. Matches the PHP oracle client 16/16.
	'test_pinned_record_view',       // ONE SELECTOR PER READ (the id/offset conflict of the edit view): a read that names its record (filter_by_locators = ONE locator) is a RECORD VIEW — limit 1, offset 0, total 1 — and must never receive the stored `${tipo}_edit` pagination offset, because a single pin plus offset > 0 skips the only row and the edit form comes up EMPTY (measured: `?tipo=test3&id=<record>&mode=edit` answered zero rows with "No se han encontrado registros"). Real reads on the suite DB: (1) the list names a record, the stored position is seeded, the pinned build must resolve it; (2) the unpinned control must still restore the seeded offset, so the gate cannot pass vacuously; (3) a caller's RESULT SET (3 pins, the shape a semantic search writes) must survive the rebuild AND the session-sqo adoption — the adoption keeps the SAME object (pagination mutates it in place) and must never scrub the live pins; (4) goto_list drops the pin that names the open record (a one-row list otherwise). (5) a Time Machine read (sqo.mode 'tm', one locator = the record/component whose HISTORY is listed) is a page view: a re-read keeps limit 10 (taken as a pin it forced limit 1, and closing an inspector TM note left one history row).
	'test_ort_smoke'                 // 2026-10-05: the vendored transformers.js runtime creates + runs ONE real onnxruntime WASM session (a 179-byte one-node Add model built in memory by ./ort_smoke_model.js, served through transformers.js's custom-cache hook) — the only gate that loads the bundle + onnxruntime-web glue in a browser; a create that never settles is bounded at 20 s. The version PAIRING is onnxruntime_alignment_tripwire's.
]

/**
 * Generic-group suites DEFERRED against TS. EMPTY since 2026-08-20: the last row
 * (test_diffusion) was never a port gap — it asserted a selector that matched no
 * element. Anything added here needs a reason that names the TS gap, and it must
 * be a gap, not a stale assertion.
 */
export const generic_suites_deferred = []

/** Full generic inventory (green + deferred) — back-compat export. */
export const generic_suites = [...generic_suites_green, ...generic_suites_deferred]

/**
 * Per-component life-cycle suites (one Mocha file per component type) that pass
 * against the TS server today — Wave 2 gate. Each drives the full mode/view
 * matrix + data ops for a single model. (Stable set: passed in two independent
 * runs; see scripts/client_test_runner.ts (KNOWN_FAILING).)
 */
export const lifecycle_suites_green = [
	'test_component_3d',
	'test_component_av',
	'test_component_email',            // green after save-response DataItem-shape fix (dispatch.ts)
	'test_component_external',
	'test_component_geolocation',      // green after save-response DataItem-shape fix (dispatch.ts)
	'test_component_image',
	'test_component_info',
	'test_component_input_text',       // green after save-response DataItem-shape fix (dispatch.ts)
	'test_component_input_text_lang_versions', // 2026-10-31 with_lang_versions (test166, own scratch record): base instance in lg-nolan with tool_lang, model-less get_instance stays on the base, the tool_lang target builds + saves the version beside the base, transliterate_value both ways, edit line + list " (…)" suffix
	'test_component_check_box',        // green after select_family search-datalist + entries→[] fix
	'test_component_filter',           // needs the run's projects fixture (src/core/test_data/projects_fixture.ts): the install seed ships ONE dd153 project and the record selects it, so check/uncheck have nothing to work with. Green after filterResolver search-datalist + entries→[] fix
	'test_component_inverse',          // green after inverse empty-value → [] fix (read.ts)
	'test_component_radio_button',     // green after save-response datalist fix (dispatch.ts)
	'test_component_select',            // green after select_family fixes (stable)
	'test_component_password',          // green after literal empty→[] fix (read.ts)
	'test_component_text_area',         // green after literal empty→[] fix (read.ts)
	'test_component_iri',              // green after save-response DataItem-shape fix (dispatch.ts)
	'test_component_json',             // green after save-response DataItem-shape fix (dispatch.ts)
	'test_component_number',           // green after save-response DataItem-shape fix (dispatch.ts)
	'test_component_pdf',
	'test_component_portal_pagination',
	'test_component_publication',
	'test_component_relation_model',
	'test_component_relation_parent',  // green after save context+pagination + resolve_data context fix
	'test_component_relation_index',   // green after resolve_data search-context fix (dispatch.ts)
	'test_component_relation_related',  // green after show_interface.button_add override (structure_context.ts)
	'test_component_section_id',
	'test_component_security_access',
	'test_component_select_lang',
	'test_component_svg',
	'test_component_relation_children',  // write-through to each child's parent link (relations/children_write.ts)
	'test_component_portal',            // green after save auto-creates the missing host record (PHP set_dato upsert parity)
	'test_component_filter_records',    // green after get_datalist port (authorized sections datalist, dispatch.ts)
	'test_component_date',              // green after the period tipo fix: the suite named test218, which exists in NO ontology; the test3 period-date component is test173 (test3 → test115 → test34). It was never a provisioning gap.
	'test_fields_target_chooser',       // 2026-11-11 the fields picker drills a MULTI-TARGET relation (tch199 → toponymies + tchi1) into every target, not [0] (render_common.js get_target_choices / render_section_chooser). Backend-free.
	'test_touch_phone',                 // 2026-09-28 responsive tools: the shared phone gestures (touch_pick tap-to-place, pane_switch, phone_reorder) plus the search pane's tap-to-add field button (search_phone.js). Backend-free.
	'test_section_map'                  // REGISTERED 2026-08-31 (P2-28 / DEAD-10). 104 lines of real assertions over the client's section_map scope/term resolution — in no manifest, imported by nothing, and therefore NEVER RUN, while the suite reported 131/131 green. Backend-free: pure functions against synthetic maps mirroring the PHP section_map_Test fixtures.
]

/**
 * Life-cycle suites DEFERRED against TS — a model whose broader mode/view matrix
 * (esp. SEARCH-mode render) or save round-trip is not complete. EMPTY since
 * 2026-08-20: the last row (test_component_date) was ledgered as an ontology
 * PROVISIONING gap ("add test218 period-date to test3"), but test218 exists in no
 * ontology on any instance — the test3 period component is test173 and always
 * was. A deferral reason that names a missing thing is worth re-checking before
 * it is believed.
 */
export const lifecycle_suites_deferred = []

/** Full life-cycle inventory (green + deferred) — back-compat export. */
export const lifecycle_suites = [...lifecycle_suites_green, ...lifecycle_suites_deferred]

/**
 * Per-tool suites (one Mocha file per tool under tools/) that pass against TS —
 * Wave 3 gate. These are synchronous structural checks (module exports /
 * prototype wiring); they run now that the harness no longer forces async-only
 * (test_bootstrap.js). The tool client modules are served from the TS-owned
 * repo `tools/` tree at /dedalo/tools/*.
 */
export const tool_suites_green = [
	'test_tool_sitebuilder', // the stream door's client half: render_event('error') renders error_text(body.error) (the relayed frame carries no message) and agent_output as its own line.
	'test_tool_qr',          // two layers: the locked tool template, plus THE RECORD-LIST CONTRACT on the real test3 section — load_section's fetched/total/truncated and one .qr_wrapper per record. The tool read the retired `data.value` key instead of the server's `entries`, so every sheet was empty with "Limit = 0 / N".
	'test_tool_assistant',
	'test_tool_cataloging',
	'test_tool_dd_label',
	'test_tool_dev_template',
	'test_tool_export',
	'test_tool_hierarchy',
	'test_tool_image_rotation',
	'test_tool_import_dedalo_csv',
	'test_tool_import_files',
	'test_tool_import_marc21',
	'test_tool_import_rdf',
	'test_tool_import_zotero',
	'test_tool_lang',
	'test_tool_lang_browser_translation', // A1-02: a Dédalo mark the model lost / inverted is repaired + reported (saved with warnings); a duplicated, unplaceable, invented or out-of-text one, a lost block, a loop, token-shaped source text REFUSE the run (nothing saved); model text is escaped; tags are shielded; a cancel never saves; tool_lang_multi names warned langs. Real orchestrator + tr.js + markdown_utils + block_runner; the model is a stand-in.
	'test_tool_lang_multi',
	'test_tool_media_versions',
	'test_tool_numisdata_acquisition',    // the auction acquisition client driven for real (real constructor + renderer, real transport, scripted server at window.fetch — acquisition_harness.js): preview_url/commit_lots wire bodies, and a FAILED background job (coded `error` on the terminal FRAME, ERRORS_SPEC §5.3) renders that error — it used to print "Done." and crash in on_success(undefined); auth.* → relogin; a stopped job is not "Done."; error bodies label-first; scraped text stays text.
	'test_tool_bibliography_acquisition', // the OAI-PMH journal acquisition client, same harness and the same contract: preview_url/commit_publications wire bodies, a failed job's frame error rendered (the public sentence reaches the operator), never "Done." + on_success(undefined).
	'test_acquisition_commit_honesty',    // both acquisition tools: a COMMIT re-arms only on a known outcome or an explicit decision — an outstanding commit disables Preview (a re-preview drew a new ENABLED Confirm → second commit); an uncoded terminal end (interrupted / stopped mid-run / vanished pfile) is stated, not settled; no blind "did not start" beside an ended job of this kind.
	'test_acquisition_preview_commit_exclusion', // both acquisition tools: Preview and a commit exclude each other both ways — a Confirm clicked while a re-preview is in flight dispatches NO commit and the superseded review leaves at the Preview click; the new review's Confirm starts exactly one commit.
	'test_tool_identify_clusters',
	'test_tool_numisdata_epigraphy',
	'test_tool_numisdata_order_coins',
	'test_tool_ontology',
	'test_tool_ontology_parser',
	'test_tool_pdf_extractor',
	'test_tool_posterframe',
	'test_tool_print',
	'test_tool_propagate_component_data',
	'test_tool_subtitles',
	'test_tool_tc',
	'test_tool_time_machine',
	'test_tool_tr_print',
	'test_tool_transcription',
	'test_tool_update_cache',
	'test_tool_upload',
	'test_tool_user_admin',
	'test_tool_diffusion',   // green after the assertion fix: it required a prototype `get_diffusion_status`, the PHP-era API ACTION name. WC-076 moved the engine in-process and the client method is get_engine_advisory; no client method ever carried the old name.
	'test_tool_indexation'   // two layers: the locked tool template (module export + constructor seed + prototype wiring — green after the assertion fix: it required `new_tag_note` on the prototype, but that is a module-private helper inside tag_note.js, so it asserted the opposite of the contract), plus the BEHAVIOUR block — the tag-info pub/sub (active_value dedup, one-to-many fan-out), _ensure_lazy_instance (already-built short-circuit, unconfigured-role throw, per-role wiring, the ddo.lang > nolan > data_lang ladder), load_related_sections_list's RQO shape, delete_tag's two-confirm destructive path (composite locator key dd96, data/datum observed null FROM INSIDE refresh, step 2 survives a thrown step 1) and render_indexation_note's single-quoted dataset locator. Fixture-free: fake children pre-registered under the exact get_instance key, data_manager patched on the shared singleton, confirm/alert stubbed (a real dialog FREEZES the headless renderer).
]

/**
 * Tool suites still failing (module load/structural gaps). EMPTY since
 * 2026-08-20: both rows were ledgered as "structural/module gaps" and neither
 * was — each asserted ONE prototype name that does not exist by design.
 */
export const tool_suites_deferred = []

/** Full tool inventory — back-compat export. */
export const tool_suites = [...tool_suites_green, ...tool_suites_deferred]

// Group definitions (built once, activated per wave below).
// Each group renders BOTH its gated (green) suites and its deferred suites so the
// whole inventory is visible in the sidebar. Deferred suites carry `deferred:true`;
// the list marks them and the `run all` gate + stats skip them (they are not green
// yet — see scripts/client_test_runner.ts (KNOWN_FAILING)), so the gate stays meaningful while nothing is
// hidden from view.
const withDeferred = (green, deferred) => [
	...green.map(name => ({ id: name, area: name })),
	...deferred.map(name => ({ id: name, area: name, deferred: true }))
]
const generic_group = {
	id		: 'generic',
	title	: 'generic',
	type	: 'generic',
	suites	: withDeferred(generic_suites_green, generic_suites_deferred)
}
const lifecycle_group = {
	id		: 'lifecycle',
	title	: 'life-cycle',
	type	: 'generic',
	suites	: withDeferred(lifecycle_suites_green, lifecycle_suites_deferred)
}
const tools_group = {
	id		: 'tools',
	title	: 'tools',
	type	: 'generic',
	suites	: withDeferred(tool_suites_green, tool_suites_deferred)
}
const component_group = {
	id		: 'component',
	title	: 'components',
	type	: 'component',
	suites	: elements.map(el => ({
		id		: el.model,
		area	: 'test_component_full',
		model	: el.model,
		tipo	: el.tipo,
		element	: el
	}))
}

/**
 * Test groups rendered in the sidebar AND run by the `run all` gate.
 *
 * TS-rewrite tiering: only the currently-migrated wave(s) are listed here. The
 * deferred groups below are kept defined (and exported) for the ledger and for
 * one-line re-activation as Phase 6 breadth lands — move a group into this array
 * to enable its wave. See scripts/client_test_runner.ts (KNOWN_FAILING) for per-suite status + reasons.
 */
export const test_groups = [
	generic_group,   // Wave 1 — generic infra
	lifecycle_group, // Wave 2 — per-component life-cycle, green subset
	component_group, // parameterized component matrix, all 33 models green
	tools_group      // Wave 3 — per-tool structural suites (34 green)
]

/**
 * No whole groups are deferred, and since 2026-08-20 no SUITES are either:
 * generic_suites_deferred, lifecycle_suites_deferred and tool_suites_deferred
 * are all empty, so the gate runs the whole inventory.
 */
export const deferred_groups = []

// @license-end

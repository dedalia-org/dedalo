/**
 * Tool element-context parity (Phase 6): the open_tool string branch. When the
 * client calls get_element_context with source:{model:'tool_x'} (no tipo), PHP
 * returns the full tool context (tipo/lang/labels/description/developer beyond
 * the toolbar simple context). This asserts the TS buildToolElementContext
 * matches PHP byte-for-byte for representative tools.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { buildToolElementContext } from '../../src/core/tools/registry.ts';
import { hasPhpCredentials, PhpApiClient } from './php_client.ts';

const TOOLS = ['tool_export', 'tool_time_machine', 'tool_lang'];

describe.if(hasPhpCredentials())(
	'tool element context differential (open_tool string branch)',
	() => {
		let client: PhpApiClient;
		let ready = false;

		beforeAll(async () => {
			client = new PhpApiClient();
			ready = await client.login(
				config.phpReference.username as string,
				config.phpReference.password as string,
			);
		});

		for (const toolName of TOOLS) {
			test(`${toolName}: TS tool context matches PHP get_element_context`, async () => {
				if (!ready) {
					console.warn('skipped: no PHP credentials/login');
					return;
				}
				const phpResponse = await client.call({
					dd_api: 'dd_core_api',
					action: 'get_element_context',
					prevent_lock: true,
					source: { model: toolName },
				});
				const phpContext = structuredClone((phpResponse.body?.result as unknown[])?.[0]) as Record<
					string,
					unknown
				>;
				const tsContext = structuredClone(
					(await buildToolElementContext(toolName)) as unknown,
				) as Record<string, unknown>;
				if (toolName === 'tool_export') {
					// WC-2026-08-23-tool-export-register-labels: the TS register grew
					// six label rows with the breakdown/columns export UI; the frozen
					// side predates them. Additive only — filter EXACTLY that name set
					// out of the TS labels, assert the frozen side has none of them,
					// and require EVERY exempted name to be a TS label (never quietly
					// stale). The labels come from the REGISTERED tool (matrix_tools):
					// a DB registered before the addendum is red here until its tools
					// are registered again (bun run test:db:setup).
					// Addendum 2026-09-24 (same entry, and
					// WC-2026-09-24-tool-export-server-built-artifacts): 22 more names,
					// the server-built export UI (status line, pager, downloads, Stop,
					// Delete). Addendum (b), same day: six more (external sources).
					// Addendum 2026-09-26: two more (parents_not_in_raw[_short]).
					const ADDED = new Set([
						'activate_all_columns',
						'disable_all_columns',
						'active_elements',
						'breakdown',
						'tool_export',
						'value_with_parents',
						// 2026-09-24 addendum
						'delete_export',
						'delete_export_confirm',
						'download_media',
						'download_ndjson',
						'export_deleted',
						'export_ended',
						'export_failed',
						'export_interrupted',
						'export_running',
						'export_starting',
						'file_failed',
						'first_page',
						'last_page',
						'media',
						'no_columns_selected',
						'preparing_file',
						'print_current_page_note',
						'quality_for',
						'records',
						'records_per_page',
						'stop',
						'waiting_file',
						// 2026-09-24 addendum (b): external sources — the incomplete
						// export's status line, downloads note and Run again
						'export_rerun',
						'export_file_incomplete',
						'export_external_incomplete',
						'export_external_rerun_advice',
						'export_external_admin_advice',
						'export_external_stale',
						// 2026-09-24 addendum (c): a truncated-only export is not "unread"
						'export_external_truncated',
						// 2026-09-26 addendum (WC-049 addendum 2026-09-25): the
						// dedalo_raw "parents not exported" note on the checkbox
						'parents_not_in_raw',
						'parents_not_in_raw_short',
						// 2026-10-29 addendum (WC-2026-08-23 addendum 2026-10-29): the
						// data-lang selector's label, added with the export data-lang fix
						'data_lang',
						// 2026-11-11 (T0-9 D4, the calculated-relations `#references`
						// column — its WC entry): the per-column references checkbox
						'value_with_references',
						'references_not_in_raw',
						// 2026-12-23 addendum: a derived-value option the field no longer
						// offers, marked on the export's column
						'derived_not_applicable',
						'derived_not_applicable_short',
					]);
					type LabelRow = { name?: unknown };
					const tsLabels = tsContext.labels as LabelRow[];
					const phpLabels = phpContext.labels as LabelRow[];
					expect(Array.isArray(tsLabels)).toBe(true);
					expect(Array.isArray(phpLabels)).toBe(true);
					const kept = tsLabels.filter((row) => !ADDED.has(String(row.name)));
					// EXACT, never "matched at least one": every exempted name must still
					// be a TS label, so a label dropped or renamed without editing this
					// set (and its WC entry) turns the gate red instead of staying exempt.
					const tsNames = new Set(tsLabels.map((row) => String(row.name)));
					expect([...ADDED].filter((name) => !tsNames.has(name))).toEqual([]);
					for (const row of phpLabels) expect(ADDED.has(String(row.name))).toBe(false);
					tsContext.labels = kept;
				}
				if (toolName === 'tool_time_machine') {
					// Labels the register grew after the final harvest. Additive only,
					// EXACT set, same law as tool_export above: each name is ledgered —
					//   apply_value_confirm_msg, apply_frames_confirm_msg:
					//     WC-2026-08-29-tm-apply-value-confirm-label
					//   bulk_revert_summary, bulk_revert_not_exact,
					//   bulk_revert_skipped_heading, bulk_revert_inexact_heading:
					//     WC-2026-09-27-bulk-revert-undo-log (§ Client summary)
					// A DB whose tools were registered before a name landed is red here
					// until they are registered again (bun run test:db:setup).
					const ADDED = new Set([
						'apply_value_confirm_msg',
						'apply_frames_confirm_msg',
						'bulk_revert_summary',
						'bulk_revert_not_exact',
						'bulk_revert_skipped_heading',
						'bulk_revert_inexact_heading',
					]);
					type LabelRow = { name?: unknown };
					const tsLabels = tsContext.labels as LabelRow[];
					const phpLabels = phpContext.labels as LabelRow[];
					expect(Array.isArray(tsLabels)).toBe(true);
					expect(Array.isArray(phpLabels)).toBe(true);
					const tsNames = new Set(tsLabels.map((row) => String(row.name)));
					expect([...ADDED].filter((name) => !tsNames.has(name))).toEqual([]);
					for (const row of phpLabels) expect(ADDED.has(String(row.name))).toBe(false);
					tsContext.labels = tsLabels.filter((row) => !ADDED.has(String(row.name)));
				}
				if (toolName === 'tool_lang') {
					// WC-2026-08-19-tool-lang-translator-engine-type-and-browser-transformer:
					// the frozen list predates the contract. Assert the frozen side IS
					// the pre-change shape and the TS side IS the WC shape (engine
					// name/type order pinned; `models` is per-install config, absent
					// from the register default), then compare the rest. google_translation
					// left the default list on 2026-12-24 (owner ruling, the entry's
					// addendum): the engine always refused it.
					type Engine = { name?: unknown; type?: unknown; label?: unknown; models?: unknown };
					const slot = (ctx: Record<string, unknown>): { value: Engine[] } =>
						(ctx.config as { translator_engine: { value: Engine[] } }).translator_engine;
					const phpEngines = slot(phpContext).value;
					const tsEngines = slot(tsContext).value;
					expect(phpEngines).toEqual([
						{ name: 'babel', label: 'Babel' },
						{ name: 'google_translation', label: 'Google translator' },
					] as Engine[]);
					expect(tsEngines.map((e) => [e.name, e.type])).toEqual([
						['babel', 'server'],
						['browser_transformer', 'browser'],
					]);
					// Babel keeps the frozen label; every browser model says which languages
					// it covers (RDA-1228: 'all' offered pairs the model cannot do).
					expect(tsEngines[0]?.label).toBe(phpEngines[0]?.label);
					const models = (tsEngines[1]?.models ?? []) as { langs?: unknown }[];
					expect(models.filter((m) => !Array.isArray(m.langs)).map((m) => m.langs)).toEqual([
						'pairs',
					]);
					for (const engine of tsEngines) {
						expect(typeof engine.label).toBe('string');
						expect(String(engine.label).length).toBeGreaterThan(0);
					}
					slot(phpContext).value = [];
					slot(tsContext).value = [];
					// WC-2026-11-23-tool-lang-browser-translation-labels: the in-browser
					// translation's labels, added after the final harvest. Additive only,
					// EXACT set, same law as tool_export / tool_time_machine above.
					const ADDED = new Set([
						'block_added_markup',
						'block_added_mark',
						'block_added_emphasis',
						'block_lost_text',
						'block_repetition',
						'block_truncated',
						'sentences_short',
						'emphasis_moved',
						'emphasis_lost',
						'translation_review_needed',
						'translation_saved_with_warnings',
						'translation_degenerate',
						'source_empty',
						'marks_unplaced',
						'marks_invented',
						'marks_repositioned',
						'marks_reordered',
						'marks_removed_invalid',
						'marks_outside_text',
						'tags_out_of_order',
						'tags_crossed',
						'nothing_saved',
						'translation_retry',
						'translation_incomplete',
						'translation_save_failed',
						'translation_empty_result',
						'translation_token_collision',
						'translation_no_model',
						'translation_lang_unmapped',
						'gpu_unavailable',
						'configuration',
						'engine_qwen',
						'engine_translategemma',
						'engine_nllb',
						'engine_madlad',
						'engine_opus',
						'translation_model',
						'model_quality',
						'model_quality_q4',
						'model_quality_q8',
						'requires_webgpu_hint',
						// 2026-12-23 addendum: the target language changed during the run
						'translation_target_changed',
					]);
					type LabelRow = { name?: unknown };
					const tsLabels = tsContext.labels as LabelRow[];
					const phpLabels = phpContext.labels as LabelRow[];
					expect(Array.isArray(tsLabels)).toBe(true);
					expect(Array.isArray(phpLabels)).toBe(true);
					const tsNames = new Set(tsLabels.map((row) => String(row.name)));
					expect([...ADDED].filter((name) => !tsNames.has(name))).toEqual([]);
					for (const row of phpLabels) expect(ADDED.has(String(row.name))).toBe(false);
					tsContext.labels = tsLabels.filter((row) => !ADDED.has(String(row.name)));
				}
				expect(tsContext).toEqual(phpContext);
			});
		}
	},
);

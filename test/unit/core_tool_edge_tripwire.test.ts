/**
 * CORE → TOOL EDGE CENSUS (DEC-12, 2026-09-24) — src/ never names a specific
 * tool, except through ledgered, shrink-only edges.
 *
 * A tool is a plug-in: it lives under `tools/tool_<name>/`, may be absent from
 * an installation's roots, and reaches the engine through ONE contract — the
 * `ToolServerModule` the loader discovers (src/core/tools/loader.ts). Actions,
 * lanes, availability, HTTP routes (`httpRoutes`) and boot timers (`onBoot`)
 * are all registered through it. An import from src/ into a tool's files
 * bypasses that: the engine then depends on one tool by path, loads it whether
 * or not it is installed, and the next tool that wants a route or a boot hook
 * copies the pattern. That is the S3-02 erosion `boundary_seam_tripwire`
 * prevents for diffusion; this gate does the same for tools.
 *
 * TWO ROUTES, TWO CENSUSES — both DERIVED over every non-test `.ts` under src/
 * (comments stripped):
 *
 * 1. IMPORT EDGES — static imports, `export … from`, and dynamic `import()`
 *    specifiers; each is RESOLVED against the importing file, and one that
 *    lands under `tools/tool_*` is an edge. Every edge must be in
 *    `LEDGERED_EDGES` with a reason.
 * 2. NAMES IN CODE — an import census alone lets `if (tool === 'tool_export')`
 *    through: no edge, same coupling (a tool-specific branch in the engine).
 *    So every occurrence of a tool NAME (a `tools/tool_<name>/` directory of
 *    this checkout, matched as a whole identifier-word) in code or in a string
 *    / template literal is counted per (file, tool). The count must EQUAL
 *    `LEDGERED_NAMES` — a new file, a new tool, or one more occurrence is red
 *    (register the behaviour through the ToolServerModule contract instead);
 *    fewer is red too, so the ledger is lowered in the same change (shrink-only
 *    by construction: a lowered number never has a reason to rise again).
 *    Scope, stated: only the names of tools PRESENT under `tools/` are known;
 *    a name built at runtime (`'tool_' + x`) is not a name and is not counted.
 *
 * A stale entry in either ledger is red.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { engineSourceFiles } from '../helpers/engine_source_corpus.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { TOOLS_DIR, toolDirectoryNames } from '../helpers/tool_directory_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** file (repo-relative) → the tool files it imports (repo-relative). Shrink-only. */
const LEDGERED_EDGES: Record<string, { targets: readonly string[]; reason: string }> = {
	'src/core/tools/transcription_asr.ts': {
		targets: ['tools/tool_transcription/transcribers/lib/paragraphs.js'],
		reason:
			'The shared ASR engine renders segments with the SAME paragraph builder the browser transcriber uses (one implementation of the text_area HTML both paths write). Clears when that pure helper moves under src/ and the tool imports it from there.',
	},
};

/**
 * (file → tool name → exact occurrence count) of tool names in src/ CODE and
 * string literals (comments stripped). Shrink-only: lower a count in the same
 * change that removes an occurrence; never raise one — route the behaviour
 * through the ToolServerModule contract instead.
 */
const LEDGERED_NAMES: Record<string, { names: Readonly<Record<string, number>>; reason: string }> =
	{
		'src/config/element_tipo_list.ts': {
			names: { tool_diffusion: 1 },
			reason:
				'EXCLUDED_ELEMENTS_LOCATION (owner ruling 2026-11-22, R3): the excluded-diffusion-elements list is read by the DIFFUSION engine (the `diffuse` door, the admin requeue, the stale-job sweeper, the harness — doors that exist whether or not the tool is installed) but STORED where v6 stored it, the tool_diffusion Tools-configuration record, so a v6 install keeps it with no data change. A data-location key, not a branch: the reader, its refusal messages and the v6 migration move all take it from this one constant. Clears if the list moves to a diffusion-owned config home (owner decision — it would be a data migration).',
		},
		'src/core/model_store/model_catalog.ts': {
			names: { tool_transcription: 1 },
			reason:
				'The AI model catalog keys the ASR model list by the owning tool name (`const TOOL`) — a registry key, not a branch. Clears when the tool contributes its models through its ToolServerModule.',
		},
		'src/ai/api/capabilities.ts': {
			names: { tool_assistant: 1, tool_identify: 1 },
			reason:
				'The AI capability map names the two AI tools whose visibility the deployment flags gate (CAPABILITY_GATED_TOOLS): a tool-name key into a hide rule, applied once by getUserTools. A real name-keyed coupling, ADDED 2026-10-29 with owner-visible reason (WC-2026-10-29-ai-capabilities-page-globals). Clears when the ToolServerModule contract can declare its own capability gate and the tools stop being named here.',
		},
		'src/core/api/handlers/dd_mcp_api.ts': {
			names: { tool_assistant: 1 },
			reason:
				'The agent HTTP door (closure Step 3, SEC-3) asks the caller’s profile for THE tool this API class serves: dd_mcp_api IS tool_assistant’s server half (the tool has no ToolServerModule of its own), so its grant is named where its door is. A real name-keyed coupling, ADDED 2026-09-30 with owner-visible reason (WC-2026-09-30-agent-tool-grant). Clears when tool_assistant gets a ToolServerModule whose actions are these and the dispatch asks the grant by construction.',
		},
		'src/core/api/handlers/dd_identify_api.ts': {
			names: { tool_identify: 1 },
			reason:
				'The vision spend (closure Step 3, TOOLS-4 grant half) asks the caller’s profile for THE tool this API class serves: dd_identify_api IS tool_identify’s server half (the tool has no ToolServerModule of its own), so its grant is named where its door is (`VISION_SPEND_TOOL`). A real name-keyed coupling, ADDED 2026-10-01 with owner-visible reason (WC-2026-10-01-identify-vision-grant). Clears when tool_identify gets a ToolServerModule whose actions are these and the dispatch asks the grant by construction.',
		},
		'src/core/resolve/environment.ts': {
			names: { tool_error_report: 1 },
			reason:
				'page_globals.tool_error_report_granted asks the ONE grant door (isToolGranted) for THE tool behind the client error-report launcher tab, which page shell code renders before any tool loads. A real name-keyed coupling, ADDED 2026-10-21 with owner-visible reason (WC-2026-10-21-error-report-granted). Clears when the ToolServerModule contract can contribute page_globals keys and the tool publishes its own grant flag.',
		},
		'src/ai/rag/api.ts': {
			names: { tool_rag: 1 },
			reason:
				'The generative RAG spend (closure Step 3, TOOLS-4 budget half) asks the caller’s profile for THE tool that opens the generative answer (`GENERATIVE_RAG_TOOL`): dd_rag_api is the server half of tool_rag (which has no ToolServerModule of its own; retrieval stays ungranted core search), so its grant is named where its door is. A real name-keyed coupling, ADDED 2026-10-01 with owner-visible reason (WC-2026-10-01-ai-spend-budget). Clears when tool_rag gets a ToolServerModule whose actions are these and the dispatch asks the grant by construction.',
		},
		'src/core/security/write_door.ts': {
			names: { tool_time_machine: 2 },
			reason:
				'MEMBERSHIP_BY_CALLER_DOORS — the CLOSED list of door ids whose caller asks step 4b (section membership) by its own finer law: the Time Machine key restores (apply_value, bulk_revert_process), whose law serves a removal / shrink of a foreign key and resolves aliases the TM way. A door id names its tool by construction; the list is the security boundary (any other door delegating is internal.invariant), so it must be data here, not a registration a tool could widen. ADDED 2026-12-01 with owner-visible reason (WC-2026-11-30-write-door-membership addendum 2026-12-01). Clears if the ToolServerModule contract gains a reviewed membership-delegation declaration.',
		},
		'src/core/ontology/hierarchy_state.ts': {
			names: { tool_hierarchy: 1 },
			reason:
				'The write-door id (`tool_hierarchy.name_root`) under which ensure names a root term it does not own (RCX-111, WC-2026-11-30-hierarchy-root-name-write-grant): the door id names the tool whose Generate action reaches this core path, for the grant log line and the census. A door label, no branch keys on it. Clears if the naming moves into tool_hierarchy’s server module.',
		},
		'src/core/db/matrix_index_policy.ts': {
			names: { tool_time_machine: 1 },
			reason:
				'Prose in an index-policy `reason` string naming the reader (bulk_revert) that justifies the index; no behaviour keys on it.',
		},
		'src/core/install/media_tree.ts': {
			names: { tool_export: 2, tool_transcription: 4 },
			reason:
				'Prose in media-folder `reason`/`consumer` strings and one warning: they name the tool that writes into the folder the installer provisions. Descriptive only; no branch.',
		},
		'src/core/install/runtime_paths.ts': {
			names: { tool_export: 1 },
			reason:
				'The writable-roots census (RCX-186) entry for DEDALO_EXPORT_ARTIFACTS_DIR names its consumer (`consumer` string, required by runtime_paths_census_tripwire): the tool that writes there. Descriptive only; no branch. Clears when a ToolServerModule can contribute its own writable root to the census.',
		},
		'src/core/media/ontology_path.ts': {
			names: { tool_export: 1 },
			reason:
				'A migration-ledger `file` path naming a remaining caller (tools/tool_export/server/writers/media_zip.ts); data in a ledger, no behaviour keys on it.',
		},
		'src/core/ontology/property_census.ts': {
			names: { tool_numisdata_order_coins: 1 },
			reason:
				'Prose in a property-census `reason` string naming the v6 flag owner; no behaviour keys on it.',
		},
		'src/core/section/indexation_grid.ts': {
			names: { tool_indexation: 1, tool_transcription: 1 },
			reason:
				'The indexation grid asks for the element tool contexts of the two tools its buttons open (elementToolContext by name). A real name-keyed coupling. Clears when the grid reads its button tools from the ontology/tool registry instead of naming them.',
		},
		'src/core/tools/picker_wiring.ts': {
			names: { tool_indexation: 1, tool_cataloging: 1 },
			reason:
				'The picker-wiring table keys two tools’ source/linker roles by name. A real name-keyed coupling. Clears when a ToolServerModule declares its own picker wiring.',
		},
		'src/core/tools/registry.ts': {
			names: { tool_diffusion: 1, tool_export: 1 },
			reason:
				'tool_export (T2-O11-4, 2026-11-22): an element living in the Time Machine section (dd15) is offered tool_export only — PHP common::get_tools keyed the same rule by name; a real name branch in toolFitsElement. Clears when a ToolServerModule declares that it is offered inside dd15. Availability special case: tool_diffusion is offered only when a diffusion domain resolves (`if (name === …)`). A real name branch. Clears when availability moves to the tool module’s `isAvailable`.',
		},
		'src/core/tools/rich_text_roles.ts': {
			names: { tool_subtitles: 1 },
			reason:
				'SUBTITLES (owner ruling 2026-11-27, WC-2026-11-27-subtitles-store-sanitized): the RICH_TEXT_TOOL_ROLES row names the tool whose ddo_map role is a rich-text store the write engine sanitizes. Data in a declaration table keyed by tool name (the role is only meaningful inside that tool’s ddo_map). Clears when a ToolServerModule declares its own rich-text-store roles.',
		},
		'src/core/tools/transcription_asr.ts': {
			names: { tool_transcription: 3 },
			reason:
				'The shared ASR engine: one import path (the ledgered edge above) and two log prefixes naming the tool the job belongs to. Clears with the edge.',
		},
		'src/core/tools/transcription_local_asr.ts': {
			names: { tool_transcription: 1 },
			reason:
				'Structured log subsystem label (`subsystem: tool_transcription`) asserted by test/unit/transcription_local_asr.test.ts; descriptive log tag, no branch.',
		},
		'src/core/security/record_scope_doors.ts': {
			names: { tool_import_rdf: 2 },
			reason:
				'The security record-scope door census enumerates two RDF import helper types by repo path to classify them as exempt from section enumeration; no branch or import.',
		},
		'src/diffusion/export/compile_columns.ts': {
			names: { tool_export: 2 },
			reason:
				'The export column compiler stamps its synthetic diffusion element as the tool_export files service (elementTipo prefix, serviceName). Engine export IS the tool’s backend; clears when the caller passes its own service identity in.',
		},
		'src/diffusion/export/grid.ts': {
			names: { tool_export: 10 },
			reason:
				'Gate coordinates (`door`, `coordinates.tool`) and message prefixes on the export grid’s read-grant refusals. Clears when the calling door is passed in by the tool instead of hard-coded here.',
		},
	};

/** Tool names of this checkout: the registered tools-directory lister. */
function toolNames(): string[] {
	return toolDirectoryNames();
}

/** tool name → occurrences in a source text's code and literals (comments stripped). */
function namesIn(source: string, known: ReadonlySet<string>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const match of stripComments(source).matchAll(
		/(?<![A-Za-z0-9_$])tool_[a-z0-9_]+(?![A-Za-z0-9_$])/g,
	)) {
		const name = match[0];
		if (known.has(name)) out[name] = (out[name] ?? 0) + 1;
	}
	return out;
}

/** file (repo-relative) → tool name → count, derived. */
function nameCensus(
	files: readonly string[],
	known: ReadonlySet<string>,
): Map<string, Record<string, number>> {
	const census = new Map<string, Record<string, number>>();
	for (const file of files) {
		const found = namesIn(readFileSync(file, 'utf8'), known);
		if (Object.keys(found).length > 0) census.set(relative(REPO_ROOT, file), found);
	}
	return census;
}

/** Every non-test .ts under src/ — the registered engine-source lister, absolute. */
function srcFiles(): string[] {
	return engineSourceFiles().filter((file) => !file.endsWith('.test.ts'));
}

/** Every module specifier in a source text: static, re-export, and dynamic. */
function specifiersOf(source: string): string[] {
	const code = stripComments(source);
	const out: string[] = [];
	for (const pattern of [
		/\bimport\s+(?:type\s+)?(?:[\w*{}\s,]+?\s+from\s+)?['"]([^'"]+)['"]/g,
		/\bexport\s+(?:type\s+)?[\w*{}\s,]+?\s+from\s+['"]([^'"]+)['"]/g,
		/\bimport\s*\(\s*['"`]([^'"`]+)['"`]/g,
	]) {
		for (const match of code.matchAll(pattern)) out.push(match[1] as string);
	}
	return out;
}

/** The src/→tools/tool_* edges, derived. */
function toolEdges(files: readonly string[]): Map<string, string[]> {
	const edges = new Map<string, string[]>();
	for (const file of files) {
		for (const specifier of specifiersOf(readFileSync(file, 'utf8'))) {
			if (!specifier.startsWith('.')) continue;
			const target = resolve(dirname(file), specifier);
			if (!target.startsWith(TOOLS_DIR + sep)) continue;
			const rel = relative(REPO_ROOT, target);
			if (!/^tools\/tool_[a-z0-9_]+\//.test(rel)) continue;
			const from = relative(REPO_ROOT, file);
			edges.set(from, [...(edges.get(from) ?? []), rel].sort());
		}
	}
	return edges;
}

describe('core → tool edges are ledgered and shrink-only', () => {
	const scanned = srcFiles();
	const edges = toolEdges(scanned);

	test('the walk covers src/ (non-vacuity floor)', () => {
		expect(scanned.length).toBeGreaterThan(600);
	});

	test('the specifier scan sees all three import shapes (positive control)', () => {
		const planted = [
			"import { a } from '../../tools/tool_x/server/a.ts';",
			"export { b } from '../../tools/tool_x/server/b.ts';",
			"const c = await import('../../tools/tool_x/server/c.ts');",
			"import type { D } from '../../tools/tool_x/server/d.ts';",
		].join('\n');
		expect(specifiersOf(planted)).toEqual([
			'../../tools/tool_x/server/a.ts',
			'../../tools/tool_x/server/d.ts',
			'../../tools/tool_x/server/b.ts',
			'../../tools/tool_x/server/c.ts',
		]);
		// a comment naming a tool is prose, not an edge
		expect(specifiersOf("// import('../../tools/tool_x/server/e.ts')")).toEqual([]);
	});

	test('the scan finds the ledgered edge (anti-vacuity)', () => {
		expect(edges.get('src/core/tools/transcription_asr.ts')).toEqual([
			'tools/tool_transcription/transcribers/lib/paragraphs.js',
		]);
	});

	test('every edge is ledgered', () => {
		const unledgered: string[] = [];
		for (const [from, targets] of edges) {
			const allowed = LEDGERED_EDGES[from]?.targets ?? [];
			for (const target of targets) {
				if (!allowed.includes(target)) unledgered.push(`${from} → ${target}`);
			}
		}
		expect(
			unledgered,
			'src/ imports a specific tool. Register it through the ToolServerModule contract instead (apiActions, httpRoutes, onBoot — src/core/tools/module.ts); the engine must not name a tool by path',
		).toEqual([]);
	});

	test('no ledger entry is stale (shrink-only)', () => {
		const stale: string[] = [];
		for (const [from, entry] of Object.entries(LEDGERED_EDGES)) {
			for (const target of entry.targets) {
				if (!(edges.get(from) ?? []).includes(target)) stale.push(`${from} → ${target}`);
			}
			expect(entry.reason.length, `${from}: the reason says why`).toBeGreaterThan(40);
		}
		expect(stale, 'Delete the entry — a dead ledger line widens the law silently').toEqual([]);
	});
});

describe('tool names in src/ code are ledgered and shrink-only', () => {
	const known = new Set(toolNames());
	const census = nameCensus(srcFiles(), known);

	test('the tool-name set is derived from tools/ (non-vacuity floor)', () => {
		expect(known.size).toBeGreaterThan(25);
		expect(known.has('tool_export')).toBe(true);
	});

	test('the name scan counts code and literals, not comments or longer identifiers (positive control)', () => {
		const planted = [
			"if (tool === 'tool_x') run();",
			'const t = `tool_x:${a}`;',
			'const tool_x_helper = 1; // tool_x in prose',
			'/* tool_x */ const other = tool_xy;',
			'const route = { tool_x: 1 };',
		].join('\n');
		expect(namesIn(planted, new Set(['tool_x', 'tool_xy']))).toEqual({ tool_x: 3, tool_xy: 1 });
	});

	test('the scan finds a ledgered name branch (anti-vacuity)', () => {
		// tool_lang_multi left this census with C54's lift (2026-11-22).
		expect(census.get('src/core/tools/registry.ts')).toEqual({
			tool_diffusion: 1,
			tool_export: 1,
		});
	});

	test('every tool name in src/ code matches the ledger exactly', () => {
		const drift: string[] = [];
		const files = new Set([...census.keys(), ...Object.keys(LEDGERED_NAMES)]);
		for (const file of [...files].sort()) {
			const found = census.get(file) ?? {};
			const allowed = LEDGERED_NAMES[file]?.names ?? {};
			for (const name of new Set([...Object.keys(found), ...Object.keys(allowed)])) {
				const have = found[name] ?? 0;
				const ledgered = allowed[name] ?? 0;
				if (have > ledgered)
					drift.push(`${file}: ${name} ×${have} > ledgered ${ledgered} (NEW coupling)`);
				else if (have < ledgered)
					drift.push(`${file}: ${name} ×${have} < ledgered ${ledgered} (lower the ledger)`);
			}
		}
		expect(
			drift,
			'src/ names a specific tool. A tool-specific branch, route or key belongs in the tool, registered through the ToolServerModule contract (src/core/tools/module.ts); shrink the ledger when an occurrence goes',
		).toEqual([]);
	});

	test('every name-ledger entry says why', () => {
		for (const [file, entry] of Object.entries(LEDGERED_NAMES)) {
			expect(entry.reason.length, `${file}: the reason says why`).toBeGreaterThan(40);
		}
	});
});

/**
 * THE ONE LEDGERED NAME HAS ALIASES. `src/config/element_tipo_list.ts` names
 * tool_diffusion once (EXCLUDED_ELEMENTS_LOCATION), and the name census above
 * cannot see a consumer that branches on `EXCLUDED_ELEMENTS_LOCATION.tool` or on
 * its re-export `EXCLUSION_TOOL` (diffusion/api/excluded_elements.ts) — the same
 * coupling with the literal moved one hop away. So every reference to either
 * alias in src/ CODE (comments stripped) is counted per (file, alias) and must
 * EQUAL this ledger: a new consumer, or one more use in an existing one, is red
 * (shrink-only, as LEDGERED_NAMES).
 */
const LOCATION_ALIASES = ['EXCLUDED_ELEMENTS_LOCATION', 'EXCLUSION_TOOL'] as const;

const LEDGERED_LOCATION_CONSUMERS: Record<
	string,
	{ uses: Readonly<Record<string, number>>; reason: string }
> = {
	'src/config/element_tipo_list.ts': {
		uses: { EXCLUDED_ELEMENTS_LOCATION: 1 },
		reason: 'the definition itself — the one place the tool name is written (ledgered above).',
	},
	'src/config/migration_map.ts': {
		uses: { EXCLUDED_ELEMENTS_LOCATION: 3 },
		reason:
			'the import + the v6 migration’s TOOL_CONFIG move target ({tool, key}): the define is moved to WHERE THE READER READS, so it must name the same location.',
	},
	'src/diffusion/api/excluded_elements.ts': {
		uses: { EXCLUDED_ELEMENTS_LOCATION: 3, EXCLUSION_TOOL: 4 },
		reason:
			'the reader: the import, the EXCLUSION_TOOL/EXCLUSION_KEY re-exports, the getToolConfigValue read, and the tool.config_invalid refusal that names where the value lives.',
	},
	'src/diffusion/jobs/queue.ts': {
		uses: { EXCLUSION_TOOL: 3 },
		reason:
			'the import + the stale-job sweeper’s two refusal messages, which name where the list lives (text, not a branch).',
	},
	'src/diffusion/runner.ts': {
		uses: { EXCLUSION_TOOL: 3 },
		reason:
			'the import + the run-time publication guard’s two "Not run" refusal msgs (DIFF-Q6: excluded element / malformed list), which name where the list lives — text parallel to the sweeper’s, not a branch on .tool.',
	},
};

/** file (repo-relative) → alias → count, in code (comments stripped). */
function locationAliasCensus(files: readonly string[]): Map<string, Record<string, number>> {
	const pattern = new RegExp(`\\b(${LOCATION_ALIASES.join('|')})\\b`, 'g');
	const census = new Map<string, Record<string, number>>();
	for (const file of files) {
		const found: Record<string, number> = {};
		for (const match of stripComments(readFileSync(file, 'utf8')).matchAll(pattern)) {
			const alias = match[1] as string;
			found[alias] = (found[alias] ?? 0) + 1;
		}
		if (Object.keys(found).length > 0) census.set(relative(REPO_ROOT, file), found);
	}
	return census;
}

describe('the excluded-elements location aliases are ledgered and shrink-only', () => {
	const census = locationAliasCensus(srcFiles());

	test('the scan finds the definition and the reader (anti-vacuity)', () => {
		expect(census.get('src/config/element_tipo_list.ts')).toEqual({
			EXCLUDED_ELEMENTS_LOCATION: 1,
		});
		expect(census.get('src/diffusion/api/excluded_elements.ts')?.EXCLUSION_TOOL).toBeGreaterThan(0);
	});

	test('every consumer of the location matches the ledger exactly', () => {
		const drift: string[] = [];
		const files = new Set([...census.keys(), ...Object.keys(LEDGERED_LOCATION_CONSUMERS)]);
		for (const file of [...files].sort()) {
			const found = census.get(file) ?? {};
			const allowed = LEDGERED_LOCATION_CONSUMERS[file]?.uses ?? {};
			for (const alias of LOCATION_ALIASES) {
				const have = found[alias] ?? 0;
				const ledgered = allowed[alias] ?? 0;
				if (have > ledgered)
					drift.push(
						`${file}: ${alias} ×${have} > ledgered ${ledgered} (NEW consumer of the tool name)`,
					);
				else if (have < ledgered)
					drift.push(`${file}: ${alias} ×${have} < ledgered ${ledgered} (lower the ledger)`);
			}
		}
		expect(
			drift,
			'src/ reaches tool_diffusion through its location constant. A new branch on `.tool` is the coupling the name census forbids, one hop away — register the behaviour through the ToolServerModule contract, or ledger it here with a reason',
		).toEqual([]);
	});

	test('every location-consumer entry says why', () => {
		for (const [file, entry] of Object.entries(LEDGERED_LOCATION_CONSUMERS)) {
			expect(entry.reason.length, `${file}: the reason says why`).toBeGreaterThan(40);
		}
	});
});

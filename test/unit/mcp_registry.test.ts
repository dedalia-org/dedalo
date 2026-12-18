/**
 * Gate: the shared MCP tool registry — the one catalog every surface (stdio
 * server, HTTP bridge, agent loop) consumes. Asserts the catalog's mechanical
 * invariants so a new tool cannot land half-declared:
 *
 *   - every spec carries a complete annotation set, a tier, and a dedalo_* name;
 *   - write specs are hidden unless a surface opts in (fail-closed);
 *   - runTool refuses a write tool on a read-only surface and off-allowlist
 *     sections with CODED envelopes (the model-facing contract);
 *   - invalid input never reaches a handler (envelope, not a throw);
 *   - the agent-tool projection produces a JSON-schema object per tool.
 */
// Migrated to the generic `test` TLD 2026-08-19: the registry envelopes are asserted on
// opaque tipos, so they now name generic `test` nodes.

import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
	getToolSpec,
	registeredTools,
	runTool,
	TOOL_REGISTRY,
	toAgentToolDefinition,
} from '../../src/ai/mcp/registry.ts';
import { ERROR_REGISTRY } from '../../src/core/errors/registry.ts';

/** Every `lang` a tool takes; `~` marks one reached through a recursive schema. */
const LANG_INPUTS = [
	'dedalo_count_records.filter~.lang',
	'dedalo_describe_section.lang',
	'dedalo_find_or_create.match.lang',
	'dedalo_find_or_create.set.lang',
	'dedalo_list_sections.lang',
	'dedalo_read_record.lang',
	'dedalo_save_component.lang',
	'dedalo_search_records.filter~.lang',
	'dedalo_search_section.filter.lang',
	'dedalo_set_field.lang',
	'dedalo_upload_media.lang',
];

/** Write tools that only ever ADD (a record, a link). */
const ADDITIVE_WRITE_TOOLS = [
	'dedalo_create_record',
	'dedalo_duplicate_record',
	'dedalo_find_or_create',
	'dedalo_portal_link',
];

const SCOPED_USER = { userId: 16, isGlobalAdmin: false, isDeveloper: false };

describe('MCP tool registry (shared-catalog gate)', () => {
	test('every spec is fully declared', () => {
		expect(TOOL_REGISTRY.length).toBeGreaterThan(0);
		const names = new Set<string>();
		for (const spec of TOOL_REGISTRY) {
			expect(spec.name).toMatch(/^dedalo_[a-z0-9_]+$/);
			expect(names.has(spec.name)).toBe(false);
			names.add(spec.name);
			expect(spec.title.length).toBeGreaterThan(0);
			expect(spec.description.length).toBeGreaterThan(0);
			expect(['primitive', 'agent']).toContain(spec.tier);
			expect(typeof spec.write).toBe('boolean');
			for (const key of [
				'readOnlyHint',
				'destructiveHint',
				'idempotentHint',
				'openWorldHint',
			] as const) {
				expect(typeof spec.annotations[key]).toBe('boolean');
			}
			// A write tool must never claim to be read-only (and vice versa).
			expect(spec.annotations.readOnlyHint).toBe(!spec.write);
			expect(Object.keys(spec.inputShape).length).toBeGreaterThan(0);
		}
	});

	// RCZ-070: a `lang` reaches cache keys, SQL slices and the save's language lane; every
	// tool takes it through the one bounded grammar (tool_spec.ts toolLang).
	test('every `lang` a tool input names refuses oversize and off-grammar text', () => {
		const accepts = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;
		const langs: string[] = [];
		const walk = (schema: unknown, path: string): void => {
			const def = (schema as { _zod?: { def?: Record<string, unknown> } })?._zod?.def;
			if (def?.type === 'object') {
				for (const [key, child] of Object.entries(def.shape as Record<string, z.ZodType>)) {
					const at = `${path}.${key}`;
					if (key === 'lang' || key.endsWith('_lang')) {
						langs.push(at);
						expect([at, accepts(child, 'lg-eng')]).toEqual([at, true]);
						expect([at, accepts(child, `lg-${'x'.repeat(5000)}`)]).toEqual([at, false]);
						expect([at, accepts(child, "lg-eng' OR 1=1")]).toEqual([at, false]);
					} else walk(child, at);
				}
			} else if (def !== undefined) {
				for (const inner of [def.innerType, def.element, def.valueType]) walk(inner, path);
				for (const option of (def.options as unknown[] | undefined) ?? []) walk(option, path);
			}
			if (def?.type === 'lazy' && !path.includes('~')) {
				walk((def.getter as () => unknown)(), `${path}~`);
			}
		};
		for (const spec of TOOL_REGISTRY) walk(z.object(spec.inputShape), spec.name);
		// Exact, so a schema kind the walk stops descending into is loud; `~` = a recursive filter.
		expect(langs.sort()).toEqual(LANG_INPUTS);
	});

	// RCZ-177 / DATA-06: the hint is what a host reads before asking a human to confirm.
	test('a write tool that can overwrite or remove stored data says so (destructiveHint)', () => {
		const additive = TOOL_REGISTRY.filter(
			(spec) => spec.write && !spec.annotations.destructiveHint,
		).map((spec) => spec.name);
		// REVIEWED: none of these replaces or removes a stored value.
		expect(additive.sort()).toEqual(ADDITIVE_WRITE_TOOLS);
		for (const spec of TOOL_REGISTRY) {
			const { mode, action } = spec.inputShape as Record<string, z.ZodType | undefined>;
			const replaces =
				mode?.safeParse('replace').success === true ||
				['remove', 'update', 'clear'].some((name) => action?.safeParse(name).success === true);
			if (spec.write && replaces) {
				expect([spec.name, spec.annotations.destructiveHint]).toEqual([spec.name, true]);
			}
		}
		expect(getToolSpec('dedalo_set_field')?.annotations.destructiveHint).toBe(true);
	});

	test('write specs are hidden unless the surface opts in (fail-closed)', () => {
		const readOnly = registeredTools();
		expect(readOnly.some((spec) => spec.write)).toBe(false);
		const writable = registeredTools({ allowWrite: true });
		expect(writable.some((spec) => spec.write)).toBe(true);
		// Read tools present on both surfaces.
		expect(readOnly.some((spec) => spec.name === 'dedalo_search_section')).toBe(true);
		expect(writable.length).toBe(TOOL_REGISTRY.length);
	});

	test('runTool refuses a write tool on a read-only surface (coded envelope)', async () => {
		const spec = getToolSpec('dedalo_create_record');
		expect(spec).toBeDefined();
		if (spec === undefined) return;
		const result = await runTool(spec, SCOPED_USER, { section_tipo: 'test2' });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe('mcp.write_disabled');
			expect(result.error.hint).toBe(ERROR_REGISTRY['mcp.write_disabled'].hint);
		}
	});

	test('runTool refuses an off-allowlist section (coded envelope)', async () => {
		const spec = getToolSpec('dedalo_create_record');
		if (spec === undefined) throw new Error('spec missing');
		const result = await runTool(
			spec,
			SCOPED_USER,
			{ section_tipo: 'test2' },
			{
				allowWrite: true,
				writableSections: new Set(['test3']),
			},
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe('perm.section_not_writable');
		}
	});

	// THE FAIL-CLOSED RULE. An allowlist that is PRESENT but EMPTY narrows to NOTHING.
	// Before the list keys moved to a typed reader, `=[]` yielded the nonsense token
	// '[]' and narrowed to nothing by ACCIDENT; when the reader started parsing it
	// correctly, an empty set briefly meant "no narrowing" — i.e. every section became
	// writable, over irreplaceable records. Pinned so it can never flip back silently.
	test('an EMPTY writableSections narrows to NOTHING, never to everything', async () => {
		const spec = getToolSpec('dedalo_create_record');
		if (spec === undefined) throw new Error('spec missing');
		const result = await runTool(
			spec,
			SCOPED_USER,
			{ section_tipo: 'test3' },
			{ allowWrite: true, writableSections: new Set<string>() },
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe('perm.section_not_writable');
		}
	});

	// The other half of the same contract: UNSET (undefined) still means no narrowing,
	// which is how an operator expresses "every section this user may already edit".
	test('an UNSET writableSections still means no narrowing', async () => {
		const spec = getToolSpec('dedalo_create_record');
		if (spec === undefined) throw new Error('spec missing');
		const result = await runTool(
			spec,
			SCOPED_USER,
			{ section_tipo: 'test3' },
			{ allowWrite: true },
		);
		// It gets PAST the allowlist gate: any failure here is not the section check.
		if (!result.ok) {
			expect(result.error.code).not.toBe('perm.section_not_writable');
		}
	});

	test('invalid input never reaches a handler (invalid_request envelope)', async () => {
		const spec = getToolSpec('dedalo_read_record');
		if (spec === undefined) throw new Error('spec missing');
		// section_id must be a number; a malformed call gets a coded envelope.
		const result = await runTool(spec, SCOPED_USER, { section_tipo: 'test3' });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe('request.invalid');
		}
	});

	test('a thrown identifier-gate error becomes an invalid_tipo envelope', async () => {
		const spec = getToolSpec('dedalo_describe_node');
		if (spec === undefined) throw new Error('spec missing');
		const result = await runTool(spec, SCOPED_USER, { tipo: "test3'; DROP TABLE matrix; --" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe('request.invalid_tipo');
			expect(result.error.hint).toContain('never guess a tipo');
		}
	});

	test('the agent projection yields a JSON-schema object per read tool', () => {
		for (const spec of registeredTools()) {
			const definition = toAgentToolDefinition(spec);
			expect(definition.name).toBe(spec.name);
			expect(definition.input_schema.type).toBe('object');
			expect(definition.input_schema.properties).toBeDefined();
		}
	});
});

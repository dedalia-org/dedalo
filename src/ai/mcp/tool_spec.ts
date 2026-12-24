/**
 * ToolSpec — the one declaration a Dédalo MCP tool consists of. Every surface
 * (stdio server, in-process HTTP bridge, agent loop, change-plan apply)
 * consumes the SAME specs from registry.ts, so the catalog cannot drift
 * between surfaces (review doc §1).
 *
 * This module holds only the type + the `defineTool` helper so the tool
 * modules (tools/*.ts) and the registry can both import it without forming a
 * static-import cycle (import_scc_tripwire).
 *
 * Annotations are HINTS for MCP clients (what to confirm, what to cache) —
 * authorization is decided by the engine gates inside the handler, never by
 * the annotation (reference caveat, adopted verbatim).
 */

import { z } from 'zod';
import { isValidLang } from '../../core/concepts/ontology.ts';
import { LANG_CODE_GRAMMAR } from '../../core/concepts/rqo.ts';
import { boundedLang } from '../../core/concepts/scalar_bounds.ts';
import { DedaloError } from '../../core/errors/dedalo_error.ts';
import type { Principal } from '../../core/security/permissions.ts';

export interface ToolAnnotations {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	/** Always false here: tools act on the closed Dédalo domain, not the web. */
	openWorldHint: boolean;
}

export interface ToolSpec {
	/** Tool name, always `dedalo_*` (coexists with other MCP servers). */
	name: string;
	title: string;
	description: string;
	/** primitive = engine-shaped; agent = LLM-friendly verb built on primitives. */
	tier: 'primitive' | 'agent';
	/** Write tools register only under the fail-closed opt-in gates. */
	write: boolean;
	annotations: ToolAnnotations;
	inputShape: z.ZodRawShape;
	/**
	 * The pure ACL-gated handler: throws DedaloErrors (toStructuredErr turns
	 * them into coded envelopes at the surface — see registry.runTool).
	 */
	handler: (principal: Principal, input: Record<string, unknown>) => Promise<unknown>;
	/**
	 * The Activity row this WRITE tool's successful call appends (registry.runTool →
	 * activity.ts logToolActivity). Absent only on a write tool whose engine already
	 * audits itself (create/duplicate → NEW, delete → DELETE): the census in
	 * test/unit/mcp_activity_native.test.ts names those.
	 */
	activity?: ToolActivity;
}

/** One write tool's Activity declaration. */
export interface ToolActivity {
	what: 'SAVE' | 'UPLOAD COMPLETE';
	/** Did this result write anything? Default: yes. (A no-op answer writes no row.) */
	wrote?: (result: unknown) => boolean;
}

/**
 * A `lang` argument: the RQO door's own grammar (core/concepts/rqo.ts `lang`),
 * because a tool argument never meets that door — over HTTP it rides inside the
 * `options` bag, over stdio there is no RQO. Free text here reached cache keys,
 * reads and stored items (RCZ-070). Census: test/unit/mcp_registry.test.ts — every
 * `lang` of every tool input refuses oversize and off-grammar text.
 */
export const toolLang = () => boundedLang().regex(LANG_CODE_GRAMMAR);

/** A search clause's `lang`: the same, or the search's own `all` sentinel. */
export const toolSearchLang = () =>
	boundedLang().refine(isValidLang, { message: "a language code (lg-…) or 'all'" });

/**
 * The id a READ tool names, as given: an INTEGER, never floored (RDA-1587) — 7.9 was answered
 * with record 7 while the write doors refused it (write_door.ts asks them the same).
 */
export function exactRecordId(sectionId: number): number {
	if (Number.isInteger(sectionId)) return sectionId;
	throw new DedaloError('request.invalid', {
		publicMessage: `section_id must be an integer, got ${sectionId}.`,
	});
}

/**
 * A tool's arguments as its schema reads them. A key the schema does not declare is REFUSED,
 * at any depth (RDA-671, RDA-485): zod drops it in silence, so the tool answered a question
 * the caller did not ask — or a plan's card showed what apply would not do.
 */
export function parseToolInput(spec: ToolSpec, input: unknown): Record<string, unknown> {
	const parsed = z.object(spec.inputShape).safeParse(input);
	const undeclared = parsed.success
		? undeclaredKey(input, parsed.data, 'args')
		: unrecognizedKey(parsed.error);
	if (undeclared !== null) {
		throw new DedaloError('request.invalid', {
			publicMessage: `${spec.name} takes no '${undeclared}'.`,
		});
	}
	if (!parsed.success) {
		throw new DedaloError('request.invalid', {
			publicMessage: `Invalid input for ${spec.name}: ${parsed.error.message}`,
		});
	}
	return parsed.data;
}

/** The first key a strict nested shape refused, as a path; null when that was not the fault. */
function unrecognizedKey(error: z.ZodError): string | null {
	const issue = error.issues.find((entry) => entry.code === 'unrecognized_keys');
	return issue === undefined ? null : ['args', ...issue.path, issue.keys[0]].join('.');
}

/** The first key of `given` its schema dropped, as a path; null when it kept them all. */
function undeclaredKey(given: unknown, kept: unknown, path: string): string | null {
	if (given === null || typeof given !== 'object') return null;
	const held = Object(kept) as Record<string, unknown>;
	for (const [key, value] of Object.entries(given)) {
		const at = `${path}.${key}`;
		const dropped = Object.hasOwn(held, key) ? undeclaredKey(value, held[key], at) : at;
		if (dropped !== null) return dropped;
	}
	return null;
}

/**
 * Declare a tool with a typed handler: the handler's input type is inferred
 * from the zod shape, and the spec is stored with the erased signature the
 * registry runs (runTool parses input through the same shape first, so the
 * cast is sound).
 */
export function defineTool<Shape extends z.ZodRawShape>(spec: {
	name: string;
	title: string;
	description: string;
	tier: 'primitive' | 'agent';
	write: boolean;
	annotations: ToolAnnotations;
	inputShape: Shape;
	handler: (principal: Principal, input: z.infer<z.ZodObject<Shape>>) => Promise<unknown>;
	activity?: ToolActivity;
}): ToolSpec {
	return spec as unknown as ToolSpec;
}

/**
 * The generic structured-output shape declared as every tool's outputSchema
 * (the envelope is the contract; per-tool payload typing lives in the
 * handlers' TS return types, not in the wire schema — reference approach).
 */
export const STRUCTURED_OUTPUT_SHAPE = {
	ok: z.boolean(),
	data: z.unknown().optional(),
	pagination: z
		.object({
			total: z.number().nullable(),
			offset: z.number(),
			count: z.number(),
			has_more: z.boolean(),
			next_offset: z.number().nullable(),
		})
		.optional(),
	error: z
		.object({ code: z.string(), message: z.string(), hint: z.string().optional() })
		.optional(),
} satisfies z.ZodRawShape;

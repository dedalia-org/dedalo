/**
 * The Dédalo MCP tool registry — the ONE catalog every surface consumes:
 *
 *   - stdio MCP server (server.ts) registers these specs;
 *   - the in-process HTTP bridge (dd_mcp_api, Phase 5) lists/calls them;
 *   - the agent loop (src/ai/agent/loop.ts) derives its tool definitions;
 *   - change-plan apply (Phase 4) executes ops THROUGH runTool, never engines.
 *
 * One catalog means the surfaces cannot drift, and the write-scope tripwire
 * can enumerate `TOOL_REGISTRY.filter(t => t.write)` mechanically.
 *
 * `runTool` is the single execution chokepoint: input re-validation (the SDK
 * validates on the stdio path, but the HTTP bridge and the apply path enter
 * here directly), the maintenance gate, the write gates (opt-in, section allowlist), and the error→envelope
 * translation all live HERE — a tool module only ever contains pure handlers.
 */

import { z } from 'zod';
import { assertRequestStructure } from '../../core/api/request_budget.ts';
import { toStructuredErr } from '../../core/errors/convert.ts';
import { DedaloError } from '../../core/errors/dedalo_error.ts';
import { refusedUnderMaintenance } from '../../core/security/maintenance_gate.ts';
import { runWithWritableSections } from '../../core/security/write_section_scope.ts';
import type { AgentToolDefinition } from '../agent/llm_provider.ts';
import { logToolActivity } from './activity.ts';
import { ok, Page, type Structured } from './envelope.ts';
import type { ToolSpec } from './tool_spec.ts';
import { DISCOVERY_SPECS } from './tools/discovery.ts';
import { FIELDS_WRITE_SPECS } from './tools/fields_write.ts';
import { MEDIA_SPECS } from './tools/media.ts';
import { RECORDS_READ_SPECS } from './tools/records_read.ts';
import { RECORDS_WRITE_SPECS } from './tools/records_write.ts';
import { SEARCH_SPECS } from './tools/search.ts';

/** Principal shape the registry needs (matches core/security Principal). */
export interface RegistryPrincipal {
	userId: number;
	isGlobalAdmin: boolean;
	isDeveloper: boolean;
}

/** Every tool, read and write. Registration gates decide what is EXPOSED. */
export const TOOL_REGISTRY: ToolSpec[] = [
	...DISCOVERY_SPECS,
	...RECORDS_READ_SPECS,
	...SEARCH_SPECS,
	...MEDIA_SPECS,
	...RECORDS_WRITE_SPECS,
	...FIELDS_WRITE_SPECS,
];

/** Options that scope a surface's view of the registry. */
export interface RegistryGates {
	/** Expose write tools (fail-closed: default false). */
	allowWrite?: boolean;
	/**
	 * When set, write tools may only touch these section tipos (empty = none):
	 * the named section here, every discovered record through the write-section
	 * scope (core/security/write_section_scope.ts).
	 */
	writableSections?: Set<string>;
}

/**
 * THE write-section allowlist predicate — runTool and the change-plan validator
 * (agent/change_plan.ts) both ask it, so the two walls cannot disagree
 * (RCX-156). Unset = no narrowing; present-but-EMPTY = nothing is writable.
 */
export function sectionOutsideAllowlist(gates: RegistryGates, sectionTipo: string): boolean {
	return gates.writableSections !== undefined && !gates.writableSections.has(sectionTipo);
}

/** The specs a surface may expose under its gates (read-only by default). */
export function registeredTools(gates: RegistryGates = {}): ToolSpec[] {
	return gates.allowWrite === true ? TOOL_REGISTRY : TOOL_REGISTRY.filter((spec) => !spec.write);
}

export function getToolSpec(name: string): ToolSpec | undefined {
	return TOOL_REGISTRY.find((spec) => spec.name === name);
}

/**
 * Execute one tool under a principal: parse input against the spec's shape,
 * enforce the write-section allowlist, run the pure handler, and translate
 * the outcome (value or thrown engine error) into the structured envelope.
 */
export async function runTool(
	spec: ToolSpec,
	principal: RegistryPrincipal,
	input: unknown,
	gates: RegistryGates = {},
): Promise<Structured> {
	// Every refusal below is a THROW inside the one try: the converter is the
	// single place a failure becomes the structured error (registry code + hint).
	try {
		assertOpenToCaller(principal);
		// THE STRUCTURAL WALK at the tool door both transports share (RCZ-024, K3:
		// stdio and the HTTP bridge): a tool's arguments arrive inside the RQO's
		// `options` bag — which the parse door's walk checks for depth only — or
		// over stdio with no parse door at all. Walked here, under the SAME
		// SERVER_REQUEST_* limits, BEFORE zod and any handler: the arguments are the
		// tool's request structure (wrapped, so no top-level key reads as a bag).
		assertRequestStructure({ arguments: input ?? {} });
		const parsed = z.object(spec.inputShape).safeParse(input ?? {});
		if (!parsed.success) {
			throw new DedaloError('request.invalid', {
				publicMessage: `Invalid input for ${spec.name}: ${parsed.error.message}`,
			});
		}
		if (spec.write) assertWriteAdmitted(spec, gates, parsed.data);
		// Handlers return raw payloads and THROW on refusal; the envelope is
		// applied here, once (a save outcome's own ok/message stays inside data).
		// A Page result carries its pagination up to the envelope top level.
		const result = await runHandlerInScope(spec, principal, parsed.data, gates);
		if (spec.write && spec.activity !== undefined) {
			await logToolActivity(spec.name, spec.activity, principal.userId, parsed.data, result);
		}
		return result instanceof Page ? ok(result.data, result.pagination) : ok(result);
	} catch (error) {
		return toStructuredErr(error);
	}
}

/**
 * GATE 2b AT THE TOOL DOOR (RCZ-072; owner ruling 2026-12-18 for reads): while
 * maintenance is on, only root runs a tool, READ or write — the HTTP rule. The
 * dispatcher refuses an HTTP session at the request's first step; the stdio server
 * has no dispatcher, so its service account kept working through a data-version
 * update or a move_locator run — a concurrent writer those doors demand maintenance
 * to exclude, and a reader of half-migrated records. Asked HERE, first, of the
 * acting principal, uncached, per call: it also stops the rest of a change plan (and
 * any other run that outlives its request's own gate) the moment root closes the server.
 * The agent loop asks it too, for the tools it runs itself (its searches, a plan proposal).
 */
export function assertOpenToCaller(principal: RegistryPrincipal): void {
	if (refusedUnderMaintenance(principal.userId)) throw new DedaloError('auth.maintenance');
}

/**
 * What every WRITE tool call must also pass before its handler, whichever transport
 * brought it: the surface's write opt-in and the section allowlist.
 *
 * The ONE allowlist predicate (sectionOutsideAllowlist) has NO `size > 0`. An
 * allowlist that is PRESENT but EMPTY means "narrow to nothing", not "narrow to
 * nothing in particular" — `=[]` reads as "allow none" in every allowlist idiom,
 * and "no narrowing" is already expressible by leaving the key UNSET (undefined),
 * so treating empty as open buys nothing and fails in the dangerous direction over
 * irreplaceable records. (Before the list keys moved to a typed reader, `=[]`
 * produced the nonsense token '[]' and narrowed to nothing BY ACCIDENT; this makes
 * that deliberate.)
 */
function assertWriteAdmitted(
	spec: ToolSpec,
	gates: RegistryGates,
	data: Record<string, unknown>,
): void {
	if (gates.allowWrite !== true) {
		throw new DedaloError('mcp.write_disabled', { coordinates: { tool: spec.name } });
	}
	const sectionTipo = data.section_tipo;
	if (typeof sectionTipo === 'string' && sectionOutsideAllowlist(gates, sectionTipo)) {
		throw new DedaloError('perm.section_not_writable', {
			coordinates: { section_tipo: sectionTipo },
		});
	}
}

/**
 * The handler, run inside the write-section scope when the allowlist is set
 * (audit RCD-30): the check above sees only the NAMED section, the scope reaches
 * every record the write discovers on the way (a children save's child records,
 * relations/children_write.ts). A read tool, or no allowlist, runs bare.
 */
function runHandlerInScope(
	spec: ToolSpec,
	principal: RegistryPrincipal,
	data: unknown,
	gates: RegistryGates,
): Promise<unknown> {
	const run = () => spec.handler(principal, data as Record<string, unknown>);
	if (!spec.write || gates.writableSections === undefined) return run();
	return runWithWritableSections(gates.writableSections, run);
}

/**
 * Project a spec into the provider-neutral tool definition the agent loop
 * offers the model (JSON-schema input, Messages-API shape).
 */
export function toAgentToolDefinition(spec: ToolSpec): AgentToolDefinition {
	return {
		name: spec.name,
		description: spec.description,
		// zod 4 emits JSON Schema natively — `zod-to-json-schema` was a zod-3-only
		// package and was dropped in the 2026-08-03 dependency sweep. `io: 'input'`
		// keeps the PRE-transform shape (the model is told what to SEND, not what the
		// parse produces); `cycles: 'ref'` never fires on a flat tool shape, but a
		// $ref the Messages API would reject beats a silent throw if one ever does.
		input_schema: z.toJSONSchema(z.object(spec.inputShape), {
			io: 'input',
			cycles: 'ref',
		}) as Record<string, unknown>,
	};
}

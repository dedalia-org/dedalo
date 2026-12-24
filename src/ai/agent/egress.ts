/**
 * The agent EGRESS gate — record content must never reach an EXTERNAL model
 * provider when the deployment restricts it ("Memory projects": some Dédalo
 * installations hold private data that may not leave the institution).
 *
 * WHERE it lives: the agent LOOP, not runTool/RegistryGates. The loop is
 * exactly the boundary where tool results enter a model context; the stdio
 * MCP server and the mcp_proxy bridge are unaffected by construction (their
 * callers receive data they are already ACL-cleared for — no model is
 * involved), and the loop also owns the registry-external
 * dedalo_semantic_search, which a registry-level gate would miss.
 *
 * Policy (reuses the RAG machinery — ONE data classification, two surfaces):
 *  - the forbidden-sections list is SHARED with RAG
 *    (DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS) — a section restricted
 *    for RAG egress is restricted for the agent too;
 *  - the allow-default is the agent's OWN opt-in
 *    (DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT, default FALSE): until a
 *    deployer opts in, an external-model conversation may use the ontology
 *    STRUCTURE tools (discovery) but gets NO record content at all;
 *  - local-model conversations are never gated;
 *  - classification failures are fail-closed (restricted), per
 *    rag/ask_config.buildEgressPolicy.
 *
 * The user's own question/images are NOT gated: user-provided input egresses
 * by the user's own act of picking an external model for the conversation.
 * The gate protects REPOSITORY content, not the user's words. Everything
 * ELSE that rides into a provider request — the client-built UI context
 * summary, the resent history — is judged at the provider door
 * (egress_door.ts, RCX-027): this module judges tool traffic, the door judges
 * the whole request.
 *
 * Both ends of a gated read tool are classified, because a section can be
 * named without being the addressed one (egress_sections.ts answers which):
 *  - IN  (`gateAgentToolCall` → `callSections`): a `filter.path` step or
 *    a `raw_sqo` tree may traverse a restricted section — the rows come from
 *    the public one, but the filter is an inference oracle over the
 *    restricted values;
 *  - OUT (`gateAgentToolResult`): `readSectionRecord` resolves portal/relation
 *    components to the LABELS of linked records in other sections, and a computed
 *    widget prints their text.
 * Both also cover what is NOT named: every target a search hop can join, the records a
 * relation index asks about, the source of a label or widget that arrives as bare text.
 * Both refuse the whole call fail-closed. Over-refusal is the correct privacy
 * semantic here — the hint steers the user to the (never-gated) local model.
 */

import { readEnv } from '../../config/env.ts';
import { readList } from '../../config/readers.ts';
import { toStructuredErr } from '../../core/errors/convert.ts';
import { DedaloError } from '../../core/errors/dedalo_error.ts';
import type { StructuredErr } from '../mcp/envelope.ts';
import type { RecordEgressClass } from '../rag/ask.ts';
import { askRuntimeConfigFromEnv, buildEgressPolicy } from '../rag/ask_config.ts';

/** The egress posture of one agent conversation. */
export interface AgentEgressOptions {
	/** True when the conversation's model has catalog egress 'external'. */
	external: boolean;
	/** Live per-record classifier (fail-closed, RAG shape). */
	policy: RecordEgressClass;
}

/**
 * Read tools whose results carry RECORD CONTENT — gated by the addressed
 * section when the conversation egresses externally. Every non-write registry
 * tool MUST appear in exactly one of these two sets (agent_egress_tripwire).
 */
export const EGRESS_GATED_READ_TOOLS: ReadonlySet<string> = new Set([
	'dedalo_search_section',
	'dedalo_read_record',
	'dedalo_search_records',
	'dedalo_count_records', // counts are content-derived — fail-closed
	'dedalo_get_media_info',
]);

/**
 * Read tools exempt from the gate, each with the REASON it is safe: they
 * return ontology STRUCTURE (labels of sections/fields, portal targets, path
 * validation), never record data.
 */
export const EGRESS_STRUCTURE_EXEMPT: Readonly<Record<string, string>> = {
	dedalo_list_sections: 'section tipos + labels — ontology structure, no record data',
	dedalo_describe_section: 'field map of a section — ontology structure, no record data',
	dedalo_resolve: 'name→tipo resolution (its section_tipo scopes FIELD names) — structure',
	dedalo_resolve_path: 'relational path validation over portal targets — structure',
	dedalo_describe_node: 'tipo→runtime model primitive — structure',
};

/**
 * Assemble the agent egress policy from env. The publishable hook is accepted
 * but unwired in v1 (mirrors rag/api.ts — section-level classification only).
 */
export function buildAgentEgressPolicy(
	env?: Record<string, string | undefined>,
	publishable?: (sectionTipo: string, sectionId: number) => Promise<boolean> | boolean,
): RecordEgressClass {
	const resolved = env ?? defaultAgentEgressEnv();
	const cfg = askRuntimeConfigFromEnv({
		DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS:
			resolved.DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS,
		// The agent's OWN opt-in feeds the shared policy builder's allow-default.
		DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT:
			resolved.DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT,
	});
	return buildEgressPolicy(cfg, publishable);
}

/** The env slice the agent egress policy reads (readEnv/readList only). */
export function defaultAgentEgressEnv(): Record<string, string | undefined> {
	return {
		// readList, NOT a bare readEnv: the key is declared `string_list`, whose
		// grammar is a JSON array OR a comma list, and the v6->v7 migration
		// JSON-encodes v6 PHP arrays. A raw split would shred `["oh1","rsc45"]`
		// into tokens matching no section tipo — and because this is a DENY
		// list, an empty result fails OPEN: records from the never-egress
		// sections would be handed to an external model provider. Normalized
		// here, at the readEnv boundary, so the policy builders downstream stay
		// pure functions of an injected env slice.
		DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS: readList(
			'DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS',
		).join(','),
		DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT: readEnv(
			'DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT',
		),
	};
}

/**
 * The coded refusal envelope (`mcp.egress_restricted`, registry hint attached):
 * the sentence names the tool and the section for the model — public
 * disclosure, the section tipo is what the model itself addressed.
 */
export function egressRefusal(publicMessage: string): StructuredErr {
	return toStructuredErr(new DedaloError('mcp.egress_restricted', { publicMessage }));
}

/**
 * Pre-execution gate for a registry tool call. Returns null (allowed) or the
 * coded refusal envelope that becomes the tool's is_error result — the
 * handler NEVER runs on a refusal. Fail-closed: a gated tool that names NO
 * section, or names or reaches ANY restricted section (at any depth — see
 * callSections), is refused.
 */
export async function gateAgentToolCall(
	egress: AgentEgressOptions,
	toolName: string,
	input: Record<string, unknown>,
): Promise<StructuredErr | null> {
	if (!egress.external) return null;
	if (!EGRESS_GATED_READ_TOOLS.has(toolName)) return null;

	// lazy:cold the assistant's tools and discovery; the boot's identify facade needs only the policy
	const { callSections } = await import('./egress_sections.ts');
	const sectionTipos = await callSections(input);
	if (sectionTipos === null) {
		return egressRefusal(`${toolName}: cannot classify the addressed section for external egress`);
	}
	const sectionId = Number(input.section_id ?? 0);
	const addressedId = Number.isFinite(sectionId) ? sectionId : 0;
	for (const sectionTipo of sectionTipos) {
		// Only the addressed section carries a concrete id; a section named in a
		// filter path is classified at the section level (id 0).
		const id = sectionTipo === input.section_tipo ? addressedId : 0;
		const klass = await egress.policy(sectionTipo, id);
		if (klass === 'restricted') {
			return egressRefusal(
				`${toolName}: section ${sectionTipo} is restricted from external model providers`,
			);
		}
	}
	return null;
}

/**
 * POST-execution scrub of a gated read tool's envelope. The pre-execution gate
 * classifies the sections the CALL names; a result can still surface content
 * from another section — `readSectionRecord` resolves portal/relation
 * components to the LABELS of linked records (e.g. a protected informant's
 * name reached through a public record). Classifying only the addressed
 * section would route around the forbidden-sections list.
 *
 * So: take every section the result carries content of (resultSections) and refuse the
 * WHOLE envelope (fail-closed) if any is restricted. Over-refusal is the
 * correct privacy semantic — the hint tells the user to switch to the local
 * model, which is never gated.
 */
export async function gateAgentToolResult(
	egress: AgentEgressOptions,
	toolName: string,
	envelope: unknown,
): Promise<StructuredErr | null> {
	if (!egress.external) return null;
	if (!EGRESS_GATED_READ_TOOLS.has(toolName)) return null;

	// lazy:cold as in gateAgentToolCall
	const { resultSections } = await import('./egress_sections.ts');
	const sectionTipos = await resultSections(envelope);
	if (sectionTipos === null) {
		return egressRefusal(`${toolName}: cannot classify the result for external egress`);
	}
	for (const sectionTipo of sectionTipos) {
		const klass = await egress.policy(sectionTipo, 0);
		if (klass === 'restricted') {
			return egressRefusal(
				`${toolName}: the result references section ${sectionTipo}, which is restricted from external model providers`,
			);
		}
	}
	return null;
}

/**
 * One hit's full egress decision: the HOST record must be public AND — for
 * `rag:` group chunks, whose snippet is a composed document carrying
 * DEEP-RESOLVED text from OTHER sections — every CONTRIBUTOR section must be
 * public too (sec review 4a, 2026-07-22: the host-only check leaked a
 * forbidden section's text through a public host record). Contributors are
 * classified with a 0 record-id (section-level, mirroring
 * gateAgentToolResult's id-0 classification). A `rag:` chunk with NO
 * contributor metadata is dropped fail-closed (malformed/pre-fix meta —
 * legitimate group chunks always carry at least the host's contributors).
 */
export async function hitIsPublic(
	egress: AgentEgressOptions,
	hit: {
		section_tipo: string;
		section_id: number;
		component_tipo?: string;
		contributors?: string[];
	},
): Promise<boolean> {
	if ((await egress.policy(hit.section_tipo, hit.section_id)) !== 'public') return false;
	const isGroupChunk =
		typeof hit.component_tipo === 'string' && hit.component_tipo.startsWith('rag:');
	const contributors = hit.contributors ?? [];
	if (isGroupChunk && contributors.length === 0) return false; // fail-closed
	for (const contributor of contributors) {
		if (contributor === hit.section_tipo) continue; // host already classified
		if ((await egress.policy(contributor, 0)) !== 'public') return false;
	}
	return true;
}

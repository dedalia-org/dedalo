/**
 * THE EGRESS DECISION — may this content reach this endpoint? (2026-12-20, plan Q5.4)
 *
 * Every outbound AI path asks HERE before content leaves the process: text
 * embedding at index AND at query time (rag/embedding_provider.ts, indexer.ts,
 * retrieval.ts), generation (`ask`, rag/api.ts + ask_config.ts), the image layer
 * (multimodal_config.ts, multimodal_embedding_provider.ts, identify_by_image), the
 * vision model and the assistant's model catalog (agent/model_catalog.ts). Two
 * halves, both owned here so no surface keeps a private copy:
 *
 *  1. LOCALITY — `endpointEgress(endpoint, declaredExternal)`: off premises when the
 *     endpoint ADDRESS says so (core/security/endpoint_class.ts, the one judge on the
 *     SSRF guard's address classes). A provider's declared label can only TIGHTEN it
 *     (an 'external' label on a loopback URL stays external); it can never make an
 *     off-premises address local. That inversion — a label deciding — was audit rows
 *     P2-7 (`llmIsExternal: Boolean(endpoint)`: localhost judged external) and P2-8
 *     (`provider: 'local'` by default: a vendor URL judged local).
 *
 *  2. CONTENT — `egressDecision`: an on-premises endpoint may receive anything; the
 *     user's own words or picture may go wherever the operator pointed the feature;
 *     REPOSITORY content of a section may go off premises only when no section it
 *     came from is on the never-egress list and the surface's own opt-in is on. The
 *     classification is `sectionsEgressClass` — the same rule `ask`'s per-record
 *     policy and the agent gate use (ask_config.buildEgressPolicy delegates here).
 *     Fail closed: no opt-in ⇒ restricted.
 *
 * Text embeddings had no content half at all before this (audit row P1-1): a
 * forbidden section's text was POSTed to whatever DEDALO_RAG_EMBEDDING_ENDPOINT
 * named. The indexer now withholds such a document BEFORE the embed call.
 *
 * Gate: test/unit/ai_egress_judge_tripwire.test.ts — the shared truth table and the
 * import-graph census (every module that constructs an outbound AI provider imports
 * this module).
 */

import { readEnv } from '../config/env.ts';
import { readList } from '../config/readers.ts';
import {
	classifyEndpoint,
	describeEndpointClass,
	type EndpointClass,
	staysOnPremises,
} from '../core/security/endpoint_class.ts';

type Env = Record<string, string | undefined>;

/** Where one configured endpoint sends what it is given. */
export interface EndpointEgress {
	/** True when content handed to this endpoint leaves the institution. */
	readonly offPremises: boolean;
	readonly endpoint: EndpointClass;
	/** The provider declared itself external (a tighten-only label). */
	readonly declaredExternal: boolean;
	/** Operator-facing words for the verdict. */
	readonly reason: string;
}

/**
 * The locality of an endpoint. `declaredExternal` is the provider's own label
 * (`DEDALO_RAG_MULTIMODAL_PROVIDER` other than 'local', a catalog `egress:'external'`,
 * the Anthropic API): it can only make the answer MORE external.
 */
export function endpointEgress(endpoint: string, declaredExternal = false): EndpointEgress {
	const endpointClass = classifyEndpoint(endpoint);
	const addressOff = !staysOnPremises(endpointClass);
	const offPremises = addressOff || declaredExternal;
	const reason =
		declaredExternal && !addressOff
			? `the provider is declared external (${describeEndpointClass(endpointClass)})`
			: describeEndpointClass(endpointClass);
	return Object.freeze({ offPremises, endpoint: endpointClass, declaredExternal, reason });
}

/** The institution's statement about one surface's content leaving the premises. */
export interface EgressPolicy {
	/** Sections whose content must never reach an off-premises model. */
	readonly forbiddenSections: ReadonlySet<string>;
	/** The surface's opt-in: may non-forbidden repository content go off premises? */
	readonly allowExternalDefault: boolean;
}

/** The closed statement: nothing on the list, no opt-in (a missing policy means this). */
export const CLOSED_EGRESS_POLICY: EgressPolicy = Object.freeze({
	forbiddenSections: Object.freeze(new Set<string>()) as ReadonlySet<string>,
	allowExternalDefault: false,
});

/** What is about to be sent. */
export type EgressContent =
	/** Repository content, tagged with EVERY section it was read from (host + contributors). */
	| { readonly kind: 'records'; readonly sections: Iterable<string> }
	/** The user's own words or picture: it leaves by the user's own act. */
	| { readonly kind: 'user_input' };

/**
 * THE content classification (one rule, every surface): a forbidden section ⇒
 * 'restricted'; the surface's opt-in off ⇒ 'restricted'; else 'public'.
 */
export function sectionsEgressClass(
	policy: EgressPolicy,
	sections: Iterable<string>,
): 'public' | 'restricted' {
	for (const section of sections) {
		if (policy.forbiddenSections.has(section)) return 'restricted';
	}
	return policy.allowExternalDefault ? 'public' : 'restricted';
}

export interface EgressVerdict {
	readonly allowed: boolean;
	readonly offPremises: boolean;
	/** Why it was refused, or null when allowed. */
	readonly refusal: 'forbidden_section' | 'external_not_permitted' | null;
	/** Operator-facing words for the verdict (log text; never a section's content). */
	readonly reason: string;
}

function firstForbidden(policy: EgressPolicy, sections: Iterable<string>): string | null {
	for (const section of sections) if (policy.forbiddenSections.has(section)) return section;
	return null;
}

/** The decision for one send. */
export function egressDecision(input: {
	readonly egress: EndpointEgress;
	readonly content: EgressContent;
	readonly policy: EgressPolicy;
}): EgressVerdict {
	const { egress, content, policy } = input;
	if (!egress.offPremises) {
		return { allowed: true, offPremises: false, refusal: null, reason: egress.reason };
	}
	if (content.kind === 'user_input') {
		return { allowed: true, offPremises: true, refusal: null, reason: egress.reason };
	}
	const sections = [...content.sections];
	const forbidden = firstForbidden(policy, sections);
	if (forbidden !== null) {
		return {
			allowed: false,
			offPremises: true,
			refusal: 'forbidden_section',
			reason: `section '${forbidden}' is on the never-egress list and ${egress.reason}`,
		};
	}
	if (!policy.allowExternalDefault) {
		return {
			allowed: false,
			offPremises: true,
			refusal: 'external_not_permitted',
			reason: `repository content may not leave this institution (the surface's external opt-in is off) and ${egress.reason}`,
		};
	}
	return { allowed: true, offPremises: true, refusal: null, reason: egress.reason };
}

/**
 * Parse the never-egress section list out of an env VALUE — the DENY list, so its
 * mis-parse must fail CLOSED, not empty the list: a raw JSON array that reached a
 * pure caller un-normalized (`["oh1","rsc45"]`) is still read for the tipos it names
 * (split on commas, strip the JSON punctuation a section tipo cannot contain).
 * `defaultRagEgressEnv` normalizes through the catalog reader first.
 */
export function parseForbiddenSections(value: string | undefined): string[] {
	return (value ?? '')
		.split(',')
		.map((entry) => entry.replace(/[[\]"']/g, '').trim())
		.filter((entry) => entry !== '');
}

/** 'true' / '1' — the RAG env slice's boolean grammar (ask_config's own). */
export function parseEgressBool(value: string | undefined): boolean {
	return value === 'true' || value === '1';
}

/** The RAG text surfaces' policy (index, query, ask) from an env slice. */
export function ragEgressPolicy(env: Env): EgressPolicy {
	return Object.freeze({
		forbiddenSections: new Set(
			parseForbiddenSections(env.DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS),
		),
		allowExternalDefault: parseEgressBool(env.DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT),
	});
}

/**
 * The image layer's policy: the same never-egress list (a forbidden section's
 * photographs are its content too), and DEDALO_RAG_IMAGE_EGRESS_POLICY as the opt-in.
 */
export function imageEgressPolicy(
	forbiddenSections: ReadonlySet<string>,
	imagePolicy: 'local_only' | 'allow_external',
): EgressPolicy {
	return Object.freeze({
		forbiddenSections,
		allowExternalDefault: imagePolicy === 'allow_external',
	});
}

/**
 * The RAG egress env slice, read through the catalog (process env > ../private/.env).
 * The list key goes through `readList` (JSON array OR comma list) and is handed on
 * as a canonical comma list; a section tipo never contains a comma.
 */
export function defaultRagEgressEnv(): Env {
	return {
		DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS: readList(
			'DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS',
		).join(','),
		DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT: readEnv(
			'DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT',
		),
	};
}

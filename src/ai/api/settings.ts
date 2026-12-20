/**
 * THE AI SETTINGS LEAF — the AI peer's switches and runtime settings, read from
 * configuration and nothing else (plan Q2.2: "capability flags in a
 * dependency-free leaf").
 *
 * Core reaches the AI peer only LAZILY, through `src/ai/api/` (CONVENTIONS §2
 * rationale 2: RAG off ⇒ the RAG handlers and hooks never load). A switch, though, must be read
 * BEFORE that import — a disabled peer is never evaluated, and its actions refuse
 * with their typed code before any of it loads. So the switches live here, in the
 * one AI module core may import statically: it imports only `src/config/`, and
 * `peer_boot_closure_tripwire` proves its static closure holds no other AI file.
 * Anything that needs a provider, a pool or a model belongs behind the lazy
 * facades, never here.
 *
 * Every key is DECLARED in `src/config/catalog/ai.ts` and read through a call with
 * the key as a LITERAL first argument (`readString`, `readEnv`, `envKey`) so the
 * config census gates see it. Pure functions of the env — no module state.
 */

import { envSnapshot, readEnv } from '../../config/env.ts';
import { readString } from '../../config/readers.ts';

/** True only when DEDALO_RAG_ENABLED is 'true' or '1' — the RAG global kill-switch. */
export function isRagEnabled(): boolean {
	const value = String(readString('DEDALO_RAG_ENABLED') ?? '')
		.trim()
		.toLowerCase();
	return value === 'true' || value === '1';
}

/** True only when DEDALO_AGENT_HTTP_ENABLED is the literal 'true' — the operator's assistant switch. */
export function isAgentHttpEnabled(): boolean {
	return readEnv('DEDALO_AGENT_HTTP_ENABLED') === 'true';
}

/** Default LOCAL joint image+text model id (the image layer's vector partition when no model is set). */
export const DEFAULT_MULTIMODAL_MODEL = 'clip-ViT-B-32';

type Env = Record<string, string | undefined>;

/**
 * The institution's decision about whether object images may be embedded by a
 * service outside its own server.
 *   'local_only'     — never (the default);
 *   'allow_external' — permitted, deliberately.
 */
export type ImageEgressPolicy = 'local_only' | 'allow_external';

/** The MULTIMODAL IMAGE layer's runtime settings, resolved from the DEDALO_RAG_* env. */
export interface MultimodalRuntimeConfig {
	mediaEnabled: boolean;
	provider: string;
	model: string;
	endpoint: string;
	apiKey: string | undefined;
	imageMaxPx: number;
	imageHybrid: boolean;
	nearDuplicateSimilarity: number;
	characterizeTopK: number;
	imageEgressPolicy: ImageEgressPolicy;
}

/**
 * Read ONE key out of the injected env map, with the key name as a LITERAL first
 * argument.
 *
 * WHY A HELPER FOR WHAT IS A PROPERTY ACCESS. `config_census_tripwire` and
 * `config_docs_tripwire` discover the keys the engine reads by scanning src/ for a
 * call whose first argument is an uppercase-snake literal. `env.DEDALO_RAG_IMAGE_MAX_PX`
 * is not one, so every key of this module was invisible to both gates: absent from
 * the catalog, from install/sample.env and from the settings reference, while the
 * gates stayed green because they had never heard of the keys at all. Reading through
 * this helper puts each key back in call position, so adding one without a catalog
 * entry now FAILS.
 *
 * The env MAP stays injected (tests pass their own snapshot); the production default
 * is `envSnapshot()`, which applies the documented precedence — real process
 * environment over ../private/.env. A bare `process.env` here would drop that second
 * half (audit S2-21) and is banned outside src/config/ anyway.
 */
function envKey(key: string, env: Env): string | undefined {
	return env[key];
}

function envBool(v: string | undefined): boolean {
	return v === 'true' || v === '1';
}

function envInt(v: string | undefined, def: number): number {
	if (v === undefined || v === '') return def;
	const n = Number.parseInt(v, 10);
	return Number.isInteger(n) ? n : def;
}

function envFloat(v: string | undefined, def: number): number {
	if (v === undefined || v === '') return def;
	const n = Number.parseFloat(v);
	return Number.isFinite(n) ? n : def;
}

/**
 * The egress policy, defaulting to the closed one. An unrecognized value is a typo
 * ('local', 'external'), and coercing a typo to the permissive side would ship images
 * off the host on a misspelling — so it logs loudly and stays closed.
 */
function readImageEgressPolicy(env: Env): ImageEgressPolicy {
	const configured = (envKey('DEDALO_RAG_IMAGE_EGRESS_POLICY', env) ?? '').trim();
	if (configured === '') return 'local_only';
	if (configured === 'local_only' || configured === 'allow_external') return configured;
	console.error(
		`[config] DEDALO_RAG_IMAGE_EGRESS_POLICY='${configured}' is not a valid policy ('local_only' | 'allow_external') — keeping 'local_only' (images stay on this host). Fix the value or unset it.`,
	);
	return 'local_only';
}

/**
 * True when DEDALO_RAG_MEDIA_ENABLED is explicitly on (the master image switch).
 * Default env map is envSnapshot(), NOT bare process.env: the bare default
 * silently ignored values set in ../private/.env — the documented config home
 * (audit S2-21).
 */
export function isMediaEnabled(env: Env = envSnapshot()): boolean {
	return envBool(envKey('DEDALO_RAG_MEDIA_ENABLED', env));
}

/** The multimodal image layer's settings, from one env map (default: the documented precedence). */
export function multimodalConfigFromEnv(env: Env = envSnapshot()): MultimodalRuntimeConfig {
	const hybrid = envKey('DEDALO_RAG_IMAGE_HYBRID', env);
	return {
		mediaEnabled: isMediaEnabled(env),
		provider: envKey('DEDALO_RAG_MULTIMODAL_PROVIDER', env) || 'local',
		model: envKey('DEDALO_RAG_MULTIMODAL_MODEL', env) || DEFAULT_MULTIMODAL_MODEL,
		endpoint: envKey('DEDALO_RAG_MULTIMODAL_ENDPOINT', env) || '',
		apiKey: envKey('DEDALO_RAG_MULTIMODAL_API_KEY', env) || undefined,
		imageMaxPx: envInt(envKey('DEDALO_RAG_IMAGE_MAX_PX', env), 512),
		imageHybrid: hybrid === undefined ? true : envBool(hybrid),
		nearDuplicateSimilarity: envFloat(envKey('DEDALO_RAG_NEAR_DUPLICATE_SIMILARITY', env), 0.93),
		characterizeTopK: envInt(envKey('DEDALO_RAG_CHARACTERIZE_TOP_K', env), 20),
		imageEgressPolicy: readImageEgressPolicy(env),
	};
}

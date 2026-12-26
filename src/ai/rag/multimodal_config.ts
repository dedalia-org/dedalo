import { DedaloError } from '../../core/errors/index.ts';
import {
	DEFAULT_MULTIMODAL_MODEL,
	isMediaEnabled,
	type MultimodalRuntimeConfig,
	multimodalConfigFromEnv,
} from '../api/settings.ts';
import { endpointEgress } from '../egress_decision.ts';
import {
	DeterministicMultimodalProvider,
	type MultimodalEmbeddingProvider,
	SidecarMultimodalProvider,
} from './multimodal_embedding_provider.ts';

/**
 * Builders for the MULTIMODAL IMAGE layer: the egress decision and the provider
 * that would transmit an image.
 *
 * The SETTINGS (the DEDALO_RAG_* env read, `isMediaEnabled`,
 * `multimodalConfigFromEnv`) live in the AI settings leaf `src/ai/api/settings.ts`
 * — the one AI module core may import statically, so a switch is read before the
 * peer loads (plan Q2.2). They are re-exported here for the peer's own modules.
 *
 * Pure functions of their input — no module-global state.
 */

export {
	type ImageEgressPolicy,
	isMediaEnabled,
	type MultimodalRuntimeConfig,
	multimodalConfigFromEnv,
} from '../api/settings.ts';

/**
 * The egress decision, enforced at the ONE place an image can leave the host:
 * constructing the provider that would transmit it.
 *
 * The ADDRESS decides, through the one judge (egress_decision.endpointEgress, plan
 * Q5.4); the declared provider label can only tighten it — the label alone is not
 * enough: it is optional, defaults to 'local', and looks decorative next to the
 * endpoint that does the real work, so `DEDALO_RAG_MULTIMODAL_ENDPOINT=https://api.vendor.com/v1`
 * alone would otherwise POST every object photograph to that vendor under
 * `local_only`. A DNS name or an unparseable endpoint is off premises: fail closed.
 * Refusing LOUDLY rather than falling back to the deterministic provider is
 * deliberate: the fallback would keep indexing happily and write meaningless vectors
 * under a real model's name, which is a worse failure than a stopped feature and a
 * legible error.
 */
function assertEgressAllowed(cfg: MultimodalRuntimeConfig): void {
	if (cfg.imageEgressPolicy === 'allow_external') return;
	const egress = endpointEgress(cfg.endpoint, cfg.provider !== 'local');
	if (!egress.offPremises) return;
	const reason = egress.declaredExternal
		? `provider '${cfg.provider}' is declared external`
		: `endpoint '${cfg.endpoint}' is not on this host or its private network: ${egress.reason}`;
	throw new DedaloError('rag.media_disabled', {
		message: `Multimodal image embedding would send object images off this host (${reason}), but DEDALO_RAG_IMAGE_EGRESS_POLICY is 'local_only'. Set it to allow_external to permit it, or point the image layer at a provider you run yourself.`,
		coordinates: { reason },
	});
}

/** The model name of the network-free provider an install with no endpoint uses. */
const DETERMINISTIC_MULTIMODAL_MODEL = 'deterministic-multimodal';

/**
 * The model whose partition holds TODAY's image rows (buildMultimodalProvider's own
 * choice), or null when the image layer is off. Rows of any other model are retired:
 * nothing rewrites them, so nothing may search them (RDA-464).
 */
export function activeMultimodalModel(): string | null {
	if (!isMediaEnabled()) return null;
	const cfg = multimodalConfigFromEnv();
	return cfg.endpoint === '' ? DETERMINISTIC_MULTIMODAL_MODEL : cfg.model;
}

/**
 * Build the multimodal provider: the sidecar when an endpoint is configured, else
 * the network-free DeterministicMultimodalProvider (so the image layer works in dev
 * with NO CLIP sidecar — mirrors the text embedder fallback). The deterministic
 * provider stays 'local' so egress is never gated open.
 */
export function buildMultimodalProvider(cfg: MultimodalRuntimeConfig): MultimodalEmbeddingProvider {
	if (cfg.endpoint !== '') {
		assertEgressAllowed(cfg);
		return new SidecarMultimodalProvider({
			endpoint: cfg.endpoint,
			provider: cfg.provider,
			model: cfg.model,
			...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}),
		});
	}
	// The fixed model name here is NOT an oversight, and DEDALO_RAG_MULTIMODAL_MODEL
	// is deliberately not honoured: the model name is the vector partition key, so
	// naming these synthetic vectors after a real model would file them in the same
	// partition as genuine ones. Configuring a sidecar later would then search a
	// partition half-full of meaningless vectors, with nothing to distinguish them.
	// Say so out loud rather than ignoring the operator's setting in silence.
	if (cfg.model !== DEFAULT_MULTIMODAL_MODEL) {
		console.warn(
			`[rag] DEDALO_RAG_MULTIMODAL_MODEL='${cfg.model}' is ignored: no DEDALO_RAG_MULTIMODAL_ENDPOINT is configured, so images are embedded by the local deterministic provider and stored under its own model name. Set an endpoint to use that model.`,
		);
	}
	return new DeterministicMultimodalProvider({ model: DETERMINISTIC_MULTIMODAL_MODEL });
}

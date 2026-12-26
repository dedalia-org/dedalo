/**
 * AI FACADE — what core's `dd_identify_api` action class
 * (core/api/handlers/dd_identify_api.ts) and tool_identify's server reach of the AI
 * peer: the neighbour vote and vision proposers, the clustering run and its pool
 * bound, the image encoder, the image partition of the vector store, the RAG ACL
 * chokepoint and the fusion helpers. Reached only LAZILY (CONVENTIONS §2
 * rationale 2; gate: peer_boot_closure_tripwire, whose roots include every tool
 * server entry the loader evaluates at boot). The types ride the same door.
 */

export { CLUSTER_POOL_CAP_MAX } from '../bounds.ts';
export {
	type CandidateRecord,
	type ClusterProgress,
	type ClusterReport,
	clusterRecords,
} from '../identify/cluster.ts';
export {
	type ElementProposal,
	type ProposeInput,
	type ProposeReport,
	proposeElements,
} from '../identify/propose.ts';
export {
	proposeFromVision,
	type VisionElementProposal,
	type VisionProposeInput,
	type VisionProposeReport,
} from '../identify/vision.ts';
export { collapseToRecords, tagScore } from '../rag/fusion.ts';
export { gatedWindow } from '../rag/gated_window.ts';
export { storedThumbUrl } from '../rag/image_source.ts';
export { buildMultimodalProvider } from '../rag/multimodal_config.ts';
export type { MultimodalEmbeddingProvider } from '../rag/multimodal_embedding_provider.ts';
export { aclFilterCandidates } from '../rag/retrieval.ts';
export type { Candidate } from '../rag/types.ts';
export { queryDense } from '../rag/vector_store.ts';

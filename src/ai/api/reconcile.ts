/**
 * AI FACADE — the RAG index reconcile as a registry definition
 * (core/reconcile/registry.ts). Loaded lazily by the reconcile catalog
 * (core/reconcile/catalog.ts loadAllReconciles), beside the diffusion ones —
 * never on the boot path.
 */

export { RAG_INDEX_RECONCILE } from '../rag/reconcile.ts';

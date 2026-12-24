/**
 * AI FACADE — RAG retrieval and the write-side index hooks. One of the legal
 * core→ai import targets (boundary_seam_tripwire: facade-only), and reached only
 * LAZILY: core's `dd_rag_api` action table (core/api/handlers/dd_rag_api.ts)
 * refuses with `rag.disabled` before importing this, and the write-process boot
 * imports it only when RAG is on — so an install with RAG off never evaluates the
 * RAG handlers or write hooks (CONVENTIONS §2 rationale 2; gate:
 * peer_boot_closure_tripwire). The vector store module itself is evaluated at
 * boot through the always-warmed identify facade; it builds its SQL client on first use.
 */

export { ragApiActions } from '../rag/api.ts';
export { initRagHooks } from '../rag/bootstrap.ts';

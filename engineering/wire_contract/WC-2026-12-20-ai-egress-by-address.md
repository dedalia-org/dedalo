# WC-2026-12-20-ai-egress-by-address — whether an AI request leaves the institution is decided by the endpoint ADDRESS

- **Date:** 2026-12-20 (code-quality program, plan Q5.4; audit P1-1 / P2-7 / P2-8).
- Amends: WC-2026-10-01-identify-vision-grant (addendum there: the grant trigger is the address, not `provider.isExternal()`).
- Code: the judge `src/core/security/endpoint_class.ts` (`classifyEndpoint`) on the SSRF guard's address classes; the decision `src/ai/egress_decision.ts` (`endpointEgress`, `egressDecision`). Doors: `src/core/api/handlers/dd_identify_api.ts` (`identify_by_image`), `src/ai/agent/model_catalog.ts` (`agentModelCatalog`, `publicModelList`), `src/ai/identify/vision.ts` (`visionEgressRefusal`), `src/ai/rag/api.ts` (`ask`), `src/ai/rag/indexer.ts` (text + image indexing).

## The rule

On premises = loopback (127/8, 0.0.0.0, `::1`, `::`, an IPv4-mapped loopback, the name `localhost` itself) or a private-network ADDRESS LITERAL (RFC 1918, 169.254/16, fc00::/7, fe80::/10, IPv4-mapped or through an operator-declared NAT64 prefix). Never on premises: `x.localhost` and other names, the NAT64 well-known prefix `64:ff9b::/96` (RFC 6052 §3.1), tunnels. Everything else — a public or shared/special address, ANY DNS name, an unparseable URL, a non-http(s) scheme — is off premises. A label (`egress:"local"`, `DEDALO_RAG_MULTIMODAL_PROVIDER=local`) can only TIGHTEN; the operator declarations `DEDALO_RAG_LLM_EGRESS=external` / `DEDALO_RAG_EMBEDDING_EGRESS=external` mark a forwarding gateway. Provider calls refuse redirects (`redirect:'manual'`, a 3xx is a failure).

## Shape before → after

| Door | Before | After |
|---|---|---|
| `identify_by_image` grant + vision meter | asked when the provider id ≠ `local` | asked when the encoder is off premises by address (a vendor URL / DNS name under the default `local` id now needs `tool_identify` and is metered) |
| `publicModelList[].egress` | the declared class | the EFFECTIVE class: an entry declared `local` on an off-premises address lists `external` |
| agent conversation with such a model | record content sent (declared local) | the external rules apply (seal/withhold under `DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT`) |
| vision source of `get_proposals` under `local_only` | a `local`-declared model on a vendor URL accepted | declined; the detail names the address reason (e.g. the DNS-name remedy) |
| `ask` with `DEDALO_RAG_LLM_ENDPOINT` on loopback / a private literal | every section `restricted` → no context → `grounded:false` | the model is local: it receives every permitted passage |
| `ask` with an off-premises LLM | restricted passages withheld | unchanged |
| text indexing to an off-premises embedder | every record's text sent | withheld (counted `rag_index_egress_withheld`, a build-time warning) unless `DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT=true`; never for a section on the never-egress list (host, contributors, nested ddos); a withheld CHANGED document's stored group is pruned |
| image indexing | withheld only by provider id vs `DEDALO_RAG_IMAGE_EGRESS_POLICY` | also by the never-egress list; a withheld changed image's vector is pruned |

## Gates

`test/unit/ai_egress_judge_tripwire.test.ts` (one truth table through every surface; import-graph + send-site census; redirect refusal on every transmitting provider), `test/unit/rag_text_egress_native.test.ts` (P1-1, red on the pre-fix indexer), `test/unit/agent_model_catalog.test.ts` (address-decided egress), `test/unit/rag_ask.test.ts` (loopback LLM reached — P2-7), `test/unit/identify_vision_grant_native.test.ts`.

**Fixture interaction (DEC-14b):** no frozen ORACLE fixture records an AI provider call or a model list; no re-harvest.

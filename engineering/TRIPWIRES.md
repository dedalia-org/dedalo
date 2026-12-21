# TRIPWIRE INDEX (GENERATED)

<!-- GENERATED — engineering/tripwires.json · regenerate: bun run tripwires:gen -->
Do not edit by hand. Source of truth: `engineering/tripwires.json` (validated by `ci_workflow_tripwire`). Detailed essays live in each gate file's header docblock.

| Tripwire | Kind | Tier | Invariant |
|---|---|---|---|
| test/unit/sql_confinement_tripwire.test.ts | structural | db | TOTAL — Tiered SQL confinement (T1–T5, |
| test/unit/postgres_facade_tripwire.test.ts | structural | hermetic | `src/core/db/postgres.ts` IS A FACADE (2026-12-20, plan Q3.8). |
| test/unit/core_api_action_modules_tripwire.test.ts | structural | hermetic | ONE MODULE PER dd_core_api ACTION (2026-12-20, plan Q3.7; the WS-C home rule one level down). |
| test/unit/config_env_tripwire.test.ts | outcome | hermetic | No `process.env.`/`Bun.env`/`import.meta.env` outside src/config/ (2026-07-07 audit: Bun.env + import.meta.env added) |
| test/unit/config_census_tripwire.test.ts | outcome | hermetic | The config census agrees three ways (2026-07-11): {env keys READ in src/} == {keys `src/config/migration_map.ts` classifies — non-DROPPED… |
| test/unit/config_declaration_tripwire.test.ts | outcome | hermetic | The catalog `type` is LOAD-BEARING (2026-08-23): a key's printed `typeLabel` may not contradict its declared `type`, every doc block's… |
| test/unit/config_catalog_purity_tripwire.test.ts | structural | hermetic | THE CONFIG CATALOG WRITES NO FILE (2026-12-20, plan Q3.10). |
| test/unit/install_seed_manifest_tripwire.test.ts | outcome | hermetic | The committed install seed is the one the COMPILER wrote, from the sources in this checkout (2026-10-09). |
| test/unit/install_seed_drift_tripwire.test.ts | structural | hermetic | The install seed stays coherent and the dead client hierarchy copies stay dead (2026-08-22). |
| test/unit/ip_address.test.ts | outcome | hermetic | The address arithmetic of `src/core/security/ip_address.ts` through the live parser the SSRF guard uses (`packAddress` / `packCidr` /… |
| test/unit/proxy_trust_tripwire.test.ts | structural | hermetic | A HEADER IS ONLY AS TRUSTWORTHY AS ITS TRANSPORT (P2-4, 2026-08-24). |
| test/unit/proxy_trust_peer_native.test.ts | outcome | hermetic | WHO MAY SPEAK X-Forwarded-For (P2-1, 2026-12-20). |
| test/unit/edge_routes_native.test.ts | outcome | db | EVERY HTTP DOOR LEAVES THROUGH ONE EXIT (Q4.1; register P2-2, P3-4; 2026-12-20). |
| test/unit/password_cost_tripwire.test.ts | structural | hermetic | Password cost has ONE definition, and stored hashes CATCH UP to it (P2-7, 2026-08-24). |
| test/unit/config_docs_tripwire.test.ts | docs | hermetic | TOTAL — The config catalog (`src/config/catalog/`) is the SINGLE source of truth for the operator-facing key census |
| test/unit/production_doc_defaults_tripwire.test.ts | docs | hermetic | `engineering/PRODUCTION.md` STATES THE CATALOG'S DEFAULTS (RCD-48, 2026-11-28). |
| test/unit/module_state_tripwire.test.ts | structural | hermetic | No cross-request module state — `let`/`var`, `new (Weak)?Map/Set`, AND self-mutated `const` object/array literals (2026-07-07 audit… |
| test/unit/diffusion_boundaries.test.ts | structural | hermetic | diffusion→core direction; MariaDB confined to targets/mariadb/ |
| test/unit/diffusion_dispatch_gate.test.ts | outcome | hermetic | Job CLAIMING is gated in ONE place (schedulerTick), so `DEDALO_DIFFUSION_SCHEDULER_ENABLED=false` really means "this process does not… |
| test/unit/boundary_seam_tripwire.test.ts | structural | hermetic | core→diffusion seam grows facade-only (S3-02) — scans non-diffusion src/ AND tools/ (a tool's server module is a peer of core); tools… |
| test/unit/coex_tag_tripwire.test.ts | structural | hermetic | POST-CUTOVER form (2026-07-11): the live COEX inventory stays EMPTY forever — no `COEX` tag in src/ or tools/, because the PHP engine is… |
| test/unit/descriptor_completeness_tripwire.test.ts | outcome | hermetic | Component descriptors declare required facets (S2-26) |
| test/unit/import_scc_tripwire.test.ts | outcome | hermetic | No static value-import SCC of size >1 (S2-20; allowlist empty) |
| test/unit/ws_a_tripwires.test.ts | structural | hermetic | TOTAL — json_codec at jsonb binds — COLUMN-shaped (GATE-18, P1-15): every placeholder ($n or `${…}`) that feeds a MATRIX_JSONB_COLUMNS… |
| test/unit/client_serving.test.ts | outcome | hermetic | client/ serving contract SINCE THE CUTOVER: SELF-CONSISTENCY — assets serve byte-identical to the TS-owned `client/` tree on disk at the… |
| test/unit/client_libs_tripwire.test.ts | structural | hermetic | Third-party client libs (2026-07-12): every `lib/…` URL the client/tools source references resolves 200 with real bytes, and every… |
| test/unit/dependency_integrity_tripwire.test.ts | structural | hermetic | Every third-party byte this engine installs or serves is pinned by a digest, and there is no third way in (P2-5, 2026-08-24). |
| test/unit/media_protection_tripwire.test.ts | outcome | hermetic | Media access control (2026-07-12) keeps its THREE enforcement surfaces in lockstep: the generated Apache rules, the generated nginx rules… |
| test/unit/media_writer_discipline_tripwire.test.ts | structural | hermetic | A media derivative is produced by ONE shape (2026-08-04, the layered-TIFF import; invariant 7 added 2026-08-09 for the audit-2026-08 B2… |
| test/unit/media_job_target_tripwire.test.ts | structural | hermetic | EVERY BACKGROUND JOB SAYS WHAT IT IS WORKING ON (2026-08-12, the media-job-visibility change): every `mediaJobs.submit(` call site under… |
| test/unit/ingest_door_tripwire.test.ts | structural | hermetic | ONE INGEST DOOR (2026-11-22, A1-01 review): no production file (src/, tools/, scripts/, publication/) but… |
| test/unit/media_alternate_versions_tripwire.test.ts | structural | hermetic | TOTAL — `DEDALO_*_ALTERNATIVE_EXTENSIONS` is BUILT or VISIBLY NOT OFFERED — never read-and-ignored |
| test/unit/media_thumb_census_tripwire.test.ts | spelling | db | TOTAL — THE THUMB/POSTERFRAME CENSUS keeps the five media models CONSISTENT |
| test/unit/mcp_write_scope_tripwire.test.ts | outcome | hermetic | Every record-addressing MCP write tool asserts `principalCanAccessRecord` before any engine runs (AI-01; iterates… |
| test/unit/agent_egress_tripwire.test.ts | outcome | hermetic | Every READ tool the agent loop can execute is egress-classified — gated by addressed section (record content) or exempt WITH a reason… |
| test/unit/ai_egress_judge_tripwire.test.ts | outcome | hermetic | ONE JUDGE DECIDES WHERE AN AI REQUEST GOES, AND EVERY OUTBOUND AI PROVIDER BUILDER CONSULTS IT (2026-12-20, plan Q5.4; audit P1-1 / P2-7 /… |
| test/unit/matrix_copy_columns_tripwire.test.ts | outcome | hermetic | `MATRIX_COPY_COLUMNS` (ontology data-IO psql `\copy` export) = `['section_id','section_tipo', ...MATRIX_JSONB_COLUMNS]` — a new jsonb… |
| test/unit/matrix_counter_monotonic_tripwire.test.ts | spelling | hermetic | TOTAL — No writer in `src/`, `tools/` or `scripts/` LOWERS or DESTROYS a `matrix_counter`/`matrix_counter_dd` row |
| test/unit/tm_epoch_tripwire.test.ts | structural | hermetic | Every reader of `matrix_time_machine` is narrowed to the record's GENERATION (P0-14 second half): the address alone is not identity, so an… |
| test/unit/tm_history_visibility_tripwire.test.ts | structural | hermetic | Every reader of `matrix_time_machine` that serves HISTORY is narrowed to the VISIBLE rows (`tm_role IS NULL`… |
| test/unit/relogin_identity_tripwire.test.ts | structural | hermetic | Provenance survives a re-login (P1-19/CLI-09, LEAD-2). |
| test/unit/pdf_extract_symmetry_tripwire.test.ts | structural | hermetic | A PDF extraction reaches the curator as the PDF held it (P1-20/CLI-13, CLIENT-2, WC-2026-10-11-pdf-extractor-render-class): the server… |
| test/unit/ssrf_one_guard_tripwire.test.ts | structural | hermetic | ONE outbound guard, no NEW door beside it, and WHO HOLDS WHICH DOOR (P1-26/CARRY-10/CARRY-14; the four doors… |
| test/unit/numisdata_acquisition_seam_scope_native.test.ts | structural | hermetic | THE HARVEST TRANSPORT OVERRIDE'S SOURCE — DEFENCE IN DEPTH (2026-12-06, `engineering/OUTBOUND_SPEC.md` §3; review folds ab146cd5f8… |
| test/unit/harvest_transport_arming_native.test.ts | structural | hermetic | THE HARVEST TRANSPORT OVERRIDE IS A TEST'S, AT RUN TIME (2026-12-06, `engineering/OUTBOUND_SPEC.md` §3… |
| test/unit/history_lane_law_census_tripwire.test.ts | structural | hermetic | EVERY HISTORY DOOR CUTS A KEY'S LANES BY THE ONE LIVE LAW (2026-12-06, WC-2026-12-06-translatable-media-lanes; review folds 1d60f9897b S2… |
| test/unit/lint_scope_tripwire.test.ts | structural | hermetic | Biome's FILE SCOPE is a written-down decision AND a MEASURED fact (P1-17/GATE-44). |
| test/unit/lint_scope_local_only_untracked_tripwire.test.ts | structural | hermetic | Biome's LOCAL-ONLY exclusion group is licensed by a MEASURED fact, not a comment (audit 2026-09-26 W4 cross-ops:r4). |
| test/unit/compose_invocation_tripwire.test.ts | structural | hermetic | A TLS install cannot LOSE its TLS (P1-6/OPS-02/OPS-04). |
| test/unit/gate_vacuity_tripwire.test.ts | structural | hermetic | A gate that can pass while asserting NOTHING is not a gate (P2-19/GATE-25..29,32). |
| test/unit/batch_scope_tripwire.test.ts | structural | hermetic | TOTAL — A batch action takes its scope from the REQUEST, or refuses (P2-21; TOOLS_SPEC's heaviest heritage-integrity |
| test/unit/agent_alias_tripwire.test.ts | outcome | hermetic | The agent-tooling aliases are SYMLINKS, not copies (P3-2/GATE-48). |
| test/unit/agent_skills_tripwire.test.ts | structural | hermetic | The project skills (`.agents/skills/*/SKILL.md`, the playbooks every coding agent loads before touching the engine) point at things that… |
| test/unit/agent_workflows_parse_tripwire.test.ts | structural | hermetic | Every committed workflow script (`.agents/workflows/*.js`, the multi-agent workflows such as `review-diff`) PARSES as a workflow script… |
| test/unit/css_source_tripwire.test.ts | structural | hermetic | TOTAL — Every committed, browser-served stylesheet has a SOURCE |
| test/unit/maintenance_widget_kit_tripwire.test.ts | structural | hermetic | Maintenance widgets speak the ONE widget_kit vocabulary (2026-10-28). |
| test/unit/engineering_currency_tripwire.test.ts | docs | hermetic | `engineering/` describes the system as it IS (P3-2/GATE-47). |
| test/unit/comment_doc_path_tripwire.test.ts | docs | hermetic | TOTAL — A path named in a COMMENT must resolve |
| test/unit/client_suite_registration_tripwire.test.ts | outcome | hermetic | TOTAL — Every client test file is REGISTERED, or it never runs |
| test/unit/config_dead_field_tripwire.test.ts | structural | hermetic | No DEAD typed config field (P2-27/DEAD-09). |
| test/unit/update_waiver_trace_native.test.ts | spelling | hermetic | A WAIVED backup leaves a durable trace (P2-16/LIFE-06). |
| test/unit/diffusion_publication_gate_native.test.ts | outcome | hermetic | A publication decision is NEVER silent (P2-13/PUB-07). |
| test/unit/alternate_preflight_native.test.ts | outcome | hermetic | The pre-flight that makes degradation VISIBLE is itself executed (P2-23/GATE-42). |
| test/unit/concurrency_interleave.test.ts | outcome | db | Request isolation across the persistent runtime — six layers, and since 2026-08-31 the ISO-02 regression the 2026-07 remediation… |
| test/unit/seed_definitions_equality_tripwire.test.ts | structural | hermetic | The SHIPPED SEED equals the DECLARED definitions, both directions (P2-34/UPD-01+UPD-02). |
| test/unit/wire_field_agreement_tripwire.test.ts | structural | hermetic | TOTAL — A field the CLIENT consumes is a field the SERVER emits |
| test/unit/ratchet_integrity_tripwire.test.ts | exemption-census | hermetic | Every ratchet refuses its own LAUNDERING (P2-18/GATE-07,19,20,21,22,23). |
| test/unit/client_store_principal_key_tripwire.test.ts | spelling | hermetic | A browser-local store holding CONTENT or a PERMISSION-FILTERED answer is keyed by the PRINCIPAL and purged at logout (P2-3/CLI-08+CLI-15). |
| test/unit/client_section_total_census.test.ts | structural | hermetic | A SECTION'S TOTAL IS FORGOTTEN THROUGH ONE DOOR (RCZ-242, 2026-12-18). |
| test/unit/client_component_lang_census.test.ts | structural | hermetic | ANOTHER COMPONENT'S LANGUAGE IS CHANGED THROUGH ONE DOOR (RCZ-243/255, 2026-12-18). |
| test/unit/component_teardown_tripwire.test.ts | outcome | hermetic | TOTAL — A rendered view STOPS when it is destroyed |
| test/unit/outbound_fetch_tripwire.test.ts | structural | hermetic | TOTAL — Every byte the engine fetches is BOUNDED |
| test/unit/guarded_text_pin_native.test.ts | outcome | hermetic | The single-call door is PINNED (SURF-2, 2026-09-30; `engineering/OUTBOUND_SPEC.md` §1/§6… |
| test/unit/strip_comments_tripwire.test.ts | spelling | hermetic | THE SHARED SCANNER'S OWN CONTRACT. |
| test/unit/private_state_mode_tripwire.test.ts | outcome | hermetic | The installer and the container do not create WORLD-WRITABLE private state, and do not race /tmp (P2-15/OPS-05,06,14). |
| test/unit/wire_disclosure_tripwire.test.ts | spelling | hermetic | No RAW EXCEPTION TEXT on the wire, no RECORD COORDINATES the caller may not see, no SILENT debug switch (P2-8 / SEC-16..19). |
| test/unit/archive_precheck_native.test.ts | outcome | hermetic | An archive is REFUSED BEFORE it is unpacked, not after (P2-7/DOS-07). |
| test/unit/export_download_safety_tripwire.test.ts | structural | hermetic | An export download does not TRUNCATE silently and does not EXECUTE (P2-4/CLI-25+CLI-31) — MEASURED ON THE BYTES EVERY WRITER LEAVES ON… |
| test/unit/url_sink_allowlist_tripwire.test.ts | exemption-census | hermetic | ONE scheme allowlist for every record-authored URL (P2-6/CARRY-02, XSS-04). |
| test/unit/client_page_globals_census.test.ts | structural | db | EVERY `page_globals.<key>` THE BROWSER CLIENT READS IS EMITTED OR ASSIGNED (RC deep audit RCX-165, 2026-12-06). |
| test/unit/client_action_outcome_tripwire.test.ts | structural | hermetic | A client action reads its OWN OUTCOME before committing (P2-2/CLI-04). |
| test/unit/component_build_wedge_tripwire.test.ts | spelling | hermetic | A component build never WEDGES FOREVER (P2-1/CLI-05). |
| test/unit/stack_ops_policy_tripwire.test.ts | structural | hermetic | TOTAL — The shipped stacks carry the operational policy the ENGINE assumes |
| test/unit/remove_sentinel_native.test.ts | structural | db | A `remove` names the item it removes (P0-8, WC-2026-08-30-remove-requires-item-id): an id-less `remove` is refused with… |
| test/unit/client_relation_move_native.test.ts | structural | hermetic | A relation editor does not destroy the source before the destination lands (P0-11, CLI-02 + CLI-03): the cross-portal move and the… |
| test/unit/tool_lossless_writeback_tripwire.test.ts | structural | hermetic | A tool action that writes back over a stored component value is LOSSLESS or CONFIRMED (P0-12, CLI-14 + CLI-24): a transform that drops… |
| test/unit/tool_lossless_writeback_tethers_native.test.ts | outcome | db | The BEHAVIOUR tethers of tool_lossless_writeback_tripwire's SERVER cells, EXECUTED on the suite database (TOOLS-6, audit 2026-09-26): a… |
| test/unit/consultation_only_sections_tripwire.test.ts | outcome | db | `CONSULTATION_ONLY_SECTIONS` (Activity dd542, Time Machine dd15, +future) are read-only for EVERY door: `getSectionPermissions` caps at 1… |
| test/unit/tm_mode_retired_tripwire.test.ts | structural | db | The ddo/display mode `'tm'` stays RETIRED (2026-08-14, `WC-2026-08-14-tm-ddo-mode-retired`). |
| test/unit/log_section_policy_tripwire.test.ts | structural | hermetic | An append-only LOG SECTION's policy is declared ONCE (2026-08-14). |
| test/unit/root_user_hidden_tripwire.test.ts | structural | db | The root user record (dd128, section_id -1) is hidden from every search door — `buildSearchSql` ANDs `section_id > 0` when the main… |
| test/unit/test3_canonical_fixture.test.ts | outcome | db | The canonical test3 fixture (src/core/test_data/) is the single verified source of playground test data: complete vs the test3 ontology… |
| test/unit/update_ownership_tripwire.test.ts | structural | hermetic | Standalone-ownership classification is TOTAL over the maintenance-widget EXECUTE surface (UPDATE_PROCESS Phase 0): every `apiActions`… |
| test/unit/release_archive_tripwire.test.ts | structural | hermetic | A release archive of this repo is INSTALLABLE: every symlink git tracks (mode 120000) carries an `export-ignore` rule, and `git archive… |
| test/unit/release_root_entries_tripwire.test.ts | structural | hermetic | The release ROOT is a decision: the top-level entries a release archive ships (git-tracked roots minus `export-ignore`, read from the… |
| test/unit/info_widget_registry_tripwire.test.ts | structural | db | component_info widget framework (`widgets/registry.ts` is the ONE dispatch home): every descriptor `path` binds to the client module… |
| test/unit/maintenance_widget_get_value_tripwire.test.ts | structural | hermetic | area_maintenance widget VALUE PATH pairs in BOTH directions: a client widget assigning `<id>.prototype.get_value` has a server module… |
| test/unit/install_restart_supervisor_tripwire.test.ts | structural | hermetic | A planned restart has a SUPERVISOR, and a refused boot has NONE (DEC-19, 2026-07-12; requesters since 2026-10-12: code update and restore… |
| test/unit/ci_workflow_tripwire.test.ts | structural | hermetic | CI wiring invariants (engineering/CI.md): ONE CI image on every host: every job running a tier root (GitHub `container:`, GitLab `image:`… |
| test/unit/local_db_stores_tripwire.test.ts | outcome | hermetic | The client keeps NO state the SERVER owns, and never names an IndexedDB object store the DB does not create (2026-07-13). |
| test/unit/docs_current_engine_tripwire.test.ts | docs | hermetic | The PRODUCT MANUAL (`docs/`) documents the CURRENT engine, and nothing else (2026-07-12 purge). |
| test/unit/api_action_docs_tripwire.test.ts | docs | hermetic | The API ACTION INDEX of `docs/api/dedalo_api_v1.md` IS the action registry (2026-12-20, P3-26). |
| test/unit/docs_versioning_tripwire.test.ts | docs | hermetic | The manual is published PER MAJOR at a permanent prefix (`dedalo.dev/docs/v7/`, `/docs/v6/`, `/docs/` → latest), and SEVEN separate pieces… |
| test/unit/docs_manual_install_tripwire.test.ts | docs | hermetic | The HAND INSTALL and the INSTALLER cannot disagree (2026-10-12). |
| test/unit/docs_locator_shape_tripwire.test.ts | docs | hermetic | The product manual's SHAPES are the ones the engine actually speaks (2026-08-24). |
| test/unit/docs_account_sql_tripwire.test.ts | docs | hermetic | No page of the manual teaches an ACCOUNT change by SQL (RCX-071, 2026-12-11). |
| test/unit/doc_example_tipo_tripwire.test.ts | docs | hermetic | Every tipo a fenced example of the manual names is a REAL node of the vendored ontology release, with the model and the section the… |
| test/unit/css_build_tripwire.test.ts | structural | hermetic | The committed CSS still matches the LESS it claims to come from (2026-07-13, when the GUI-app build was replaced by `scripts/build_css.ts`). |
| test/unit/css_token_duplication_tripwire.test.ts | outcome | hermetic | The `vars_tokens.less` palette is DECLARED ONCE, by the one stylesheet that lands in the document (2026-08-02, the `layout/vars.less` →… |
| test/unit/css_corpus_tripwire.test.ts | structural | hermetic | The set of served `.css` is DERIVED, not claimed (CSS coherence audit 2026-09, DESIGN §2.0; findings C13/C14). |
| test/unit/colour_literal_ratchet_tripwire.test.ts | exemption-census | hermetic | Colour-literal DRIFT ratchet (CSS coherence audit 2026-09 clause 2.d; C9/C18/S1/S3/S10). |
| test/unit/breakpoint_record_tripwire.test.ts | outcome | hermetic | THE BREAKPOINT RECORD IS THE ONLY SOURCE OF A WIDTH THRESHOLD, AND EVERY TIER IN IT IS ALIVE (CSS coherence audit 2026-09, clause 2.e… |
| test/unit/wire_contract_tripwire.test.ts | structural | hermetic | The wire-divergence ledger (`engineering/wire_contract/`, ONE FILE PER ENTRY; `engineering/WIRE_CONTRACT.md` is its rules) stays citable… |
| test/unit/change_log_tripwire.test.ts | structural | hermetic | The CHANGE LOG (`docs/change_log.md`) is GENERATED from `changes/` (one fragment per reader-visible change + one frozen `release.json` per… |
| test/unit/verify_selector_selftest.test.ts | structural | hermetic | The NEIGHBOUR SELECTOR of `scripts/verify.ts` selects. |
| test/unit/delete_inverse_lost_update_native.test.ts | structural | db | A record DELETE must not silently destroy a locator another curator committed on the record it rewrites (DATA-02). |
| test/unit/duplicate_record_dataframe_native.test.ts | outcome | db | TOTAL — A duplicate OWNS its dataframe frame targets, or it is REFUSED — it may never SHARE the original's (2026-08-27, |
| test/unit/dataframe_delete_policy_native.test.ts | outcome | db | The dataframe DELETE POLICY is the SLOT node's, fires on every door a frame locator can leave its slot by, and NEVER removes a frame… |
| test/unit/tm_lang_slice_restore_native.test.ts | structural | db | **A TIME-MACHINE RESTORE NEVER DELETES A LANGUAGE THE SNAPSHOT DOES NOT CARRY, and the audit row it appends is ONE LANGUAGE — the RESTORED… |
| test/unit/csv_parser_conformance_native.test.ts | outcome | db | CSV INGEST READS, IDENTIFIES AND REFUSES AS THE FROZEN ORACLE DID (DATA-04 S1, DATA-21, DATA-22; WC-2026-08-27-csv-ingest-refusals). |
| test/unit/ingest_encoding_tripwire.test.ts | structural | db | AN UPLOAD IS CONVERTED OR REFUSED, NEVER SUBSTITUTED — AND A DELIMITED DOWNLOAD CARRIES A BOM (DATA-09; WC-2026-08-27-csv-ingest-refusals). |
| test/unit/write_lang_provenance_native.test.ts | structural | db | TOTAL — The write LANGUAGE is the REQUEST's, and a language the installation does not declare is REFUSED (2026-08-27, |
| test/unit/bulk_process_id_tripwire.test.ts | structural | db | A bulk run is REVERTABLE AS ONE OPERATION or it does not run (2026-08-27, P0-7, audit DATA-20, `WC-2026-08-27-write-language-provenance`). |
| test/unit/export_gate_b_native.test.ts | outcome | db | The export authorization gate FAILS CLOSED, behaviourally (SEC-01 + GATE-24, 2026-08-26 audit… |
| test/unit/search_path_acl_native.test.ts | outcome | db | TOTAL — A multi-hop search path carries the caller's RECORD ACL at EVERY hop, not the first (SEC-02, |
| test/unit/frontier_class_native.test.ts | outcome | db | THE FRONTIER CLASS (2026-08-28): one behavioural probe over all three frontier surfaces. |
| test/unit/build_context_secret_tripwire.test.ts | structural | hermetic | TOTAL — SECRET MATERIAL NEVER TRAVELS WITH THE CODE, BY ANY LANE (2026-08-26 audit, OPS-01 \u00b7 |
| test/unit/vendor_advisory_tripwire.test.ts | structural | hermetic | TOTAL — A vendored third-party tree may not sit inside a published advisory, and may not go unreviewed past its own window (CLI-26, S1,… |
| test/unit/client_idempotency_tripwire.test.ts | structural | db | TOTAL — A request the transport may RESEND executes ONCE (CLI-01, |
| test/unit/palette_axis_parity_tripwire.test.ts | structural | hermetic | EVERY COLOUR TOKEN ON A GLOBAL ROOT HAS A VALUE CHOSEN FOR EVERY PALETTE COMBINATION THE CLIENT CAN SET (CSS coherence audit 2026-09-05… |
| test/unit/hierarchy_single_writer_tripwire.test.ts | structural | hermetic | Hierarchy consistency has exactly ONE writer (2026-07-14). |
| test/unit/ontology_single_writer_tripwire.test.ts | structural | hermetic | A TLD's dd_ontology (a projection of matrix_ontology) equals the parse of `matrix_ontology(<tld>0)` while the tld is active — EXCEPT HELD… |
| test/unit/rag_index_scope_tripwire.test.ts | spelling | hermetic | RAG index-time resolution runs under the SYSTEM scope (2026-07-22 embed-groups): `embed_source.ts` defines the frozen explicit-superuser… |
| test/unit/labels_tripwire.test.ts | structural | hermetic | UI labels are repo files (WC-033, 2026-07-16), TWO ROLES: `src/core/labels/master.json` is the SOURCE OF DEFINITIONS (the complete key set… |
| test/unit/matrix_index_asset_policy_agreement.test.ts | outcome | db | The two independent sources of truth about a policy-governed log's indexes AGREE (WC-056, 2026-07-27): `db_pg_definitions.json` `ar_index`… |
| test/unit/temporal_instance_tripwire.test.ts | structural | db | TOTALITY — A TEMPORAL instance addresses NO record (WC-059, |
| test/unit/client_caller_chain_tripwire.test.ts | structural | hermetic | A client ancestor is found by MODEL, never by DEPTH (2026-07-28). |
| test/unit/tools_cache_invalidation.test.ts | structural | db | TOTALITY — The tools subsystem's caches have ONE drop point, and it is actually REACHED (2026-07-28 tools |
| test/unit/no_remote_code_tripwire.test.ts | outcome | hermetic | The client and tools load EXECUTABLE CODE only from this install (2026-07-28). |
| test/unit/no_install_surface_tripwire.test.ts | spelling | hermetic | There is NO install surface on the wire, and a box that is not installed REFUSES TO START (2026-10-12… |
| test/unit/xss_csp_tripwire.test.ts | structural | hermetic | The app Content-Security-Policy stays XSS-safe and boot-consistent (XSS-02, 2026-07-28 audit). |
| test/unit/error_report_xss_tripwire.test.ts | structural | hermetic | The files that render UNTRUSTED remote/server text (the `error_reports` maintenance widget, the `tool_error_report` client, and the client… |
| test/unit/orphaned_unsaved_writers_tripwire.test.ts | structural | hermetic | The writers of the client's orphaned-unsaved registry (`events.js` — a failed save whose owner left the instance cache… |
| test/unit/security_audit_2026_07_23_tripwire.test.ts | structural | hermetic | The 2026-07-23 audit findings whose behavioural proof needs a bespoke partial-grant profile or a cross-project relation fixture, pinned as… |
| test/unit/human_write_scope_tripwire.test.ts | spelling | hermetic | Human-tool write handlers scope-check EVERY record they write (TOOLS-01, 2026-07-28 audit) — the human-registry counterpart of… |
| test/unit/tool_permission_census_tripwire.test.ts | structural | hermetic | Two rules over tool action authorization. |
| test/unit/tool_read_only_action_tripwire.test.ts | structural | hermetic | A tool action that DECLARES `readOnly: true` (`ToolActionSpec.readOnly`, src/core/tools/module.ts) cannot reach one of the ENUMERATED… |
| test/unit/diffusion_scope_tripwire.test.ts | outcome | hermetic | Diffusion publish/delete LOCKSTEP + server-authoritative publication scope. |
| test/unit/diffusion_queue_stream_tripwire.test.ts | spelling | hermetic | The live publication-progress feature keeps its cost, teardown and honesty invariants (WC-067). |
| test/unit/dataframe_scan_coverage_tripwire.test.ts | outcome | hermetic | The dd490 dataframe integrity scan may never claim a completeness it did not earn (WC-072). |
| test/unit/tool_header_contract_tripwire.test.ts | structural | hermetic | TOTAL — The unified tool header stays unified (2026-07-31; rebuilt |
| test/unit/tool_phone_tripwire.test.ts | structural | hermetic | TOTALITY — Tools are phone-usable by contract, not by accident |
| test/unit/feature_crawl_tripwire.test.ts | structural | db | TOTALITY — Every feature is exercised as every persona, by contract |
| test/unit/tool_color_contrast_tripwire.test.ts | structural | hermetic | A tool's colour never reaches text unpaired (2026-09-27). |
| test/unit/external_registry_totality_tripwire.test.ts | outcome | hermetic | The external-record registry is TOTAL over the installation's ontology (2026-08-05, `src/external/`). |
| test/unit/external_outbound_tripwire.test.ts | structural | hermetic | `src/external/**` has exactly ONE outbound door and that door still performs every step of its order (2026-08-05). |
| test/unit/external_secret_confinement_tripwire.test.ts | structural | hermetic | A credential never comes from, and never returns to, the ontology (2026-08-05). |
| test/unit/external_isolation_tripwire.test.ts | structural | db | Request isolation inside `src/external` (2026-08-05). |
| test/unit/external_egress_tripwire.test.ts | outcome | db | Every external adapter CLASSIFIES what leaves the institution, and the class is true of the request it builds (2026-08-05; the… |
| test/unit/external_degradation_tripwire.test.ts | structural | db | TOTALITY — A `component_external` NEVER emits a silent blank |
| test/unit/external_config_narrowing_census.test.ts | outcome | hermetic | **TRANSITIONAL RATCHET** — every site that narrows a multi-item `request_config` to ONE item is censused, and none narrows silently… |
| test/unit/structure_context_own_census.test.ts | structural | hermetic | A context is serialised from the element NODE its data was emitted from, or the door SAYS why not (nested-ddo_map W3, 2026-11-03). |
| test/unit/external_write_refusal_tripwire.test.ts | outcome | db | Dédalo NEVER writes to an external service, and never writes a remote value into a matrix record or into `dd_ontology` — the only curated… |
| test/unit/external_client_render_tripwire.test.ts | spelling | hermetic | The CLIENT half of the external contract: an entry is never parsed as HTML, a degraded source is always visible, and `ui_base_url` has… |
| test/unit/external_search_target_tripwire.test.ts | outcome | db | The external SEARCH TARGET is DERIVED correctly, or refused by name (2026-08-06, `WC-2026-08-06-external-search-request`). |
| test/unit/date_flat_value_single_source_tripwire.test.ts | structural | hermetic | The engine has exactly ONE implementation of the flat/human date value (2026-08-09, audits/2026-08_oh1_beta §5.6): `dateItemToValue` in… |
| test/unit/crap_complexity_ratchet.test.ts | exemption-census | hermetic | CYCLOMATIC COMPLEXITY AND FUNCTION LENGTH may only SHRINK, over all of `src/` and every `tools/<tool>/server/` (2026-08-09; widened from… |
| test/unit/section_id_int_tripwire.test.ts | structural | hermetic | A matrix record address is an INT (2026-08-10, `WC-2026-08-10-section-id-int-canonical`) — two shrink-only ratchets: (a) WRITER SITES… |
| test/unit/thesaurus_picker_tripwire.test.ts | structural | hermetic | The thesaurus TERM PICKER has one publisher, one mode writer and one toolbar writer (2026-08-14, the relation `view:"tree"` picker… |
| test/unit/tool_picker_wiring_tripwire.test.ts | structural | hermetic | The server's tool PICKER-LINK table (`src/core/tools/picker_wiring.ts`) stays married to the tool JS it mirrors (2026-08-17, the… |
| test/unit/error_throw_ratchet.test.ts | exemption-census | hermetic | Untyped `throw new Error(` in `src/` + `tools/` may only SHRINK (2026-08-15, error-taxonomy plan decision 4 "middle": every NON-internal… |
| test/unit/catch_disposition_census.test.ts | structural | hermetic | Every SWALLOWED failure states its disposition, and the swallows that predate the rule may only shrink (2026-12-20, plan… |
| test/unit/console_ratchet.test.ts | exemption-census | hermetic | `console` use in the engine may only SHRINK, per file (2026-12-20, plan Q1.5; the one structured logger, `src/core/log/`, is P3-3). |
| test/unit/lazy_scc_tripwire.test.ts | structural | hermetic | The module cycles `await import()` hides are FROZEN, and every dynamic import states its rationale (2026-12-20, plan Q3.2… |
| test/unit/json_parse_cast_census.test.ts | structural | hermetic | A parsed document is decoded at the boundary, never ASSERTED to a type; the assertions that predate the rule may only shrink (2026-12-20… |
| test/unit/double_cast_census.test.ts | structural | hermetic | A value is never re-typed with the type system switched off; the type-erasing assertions that predate the rule may only shrink, and the… |
| test/unit/path_confinement_census.test.ts | structural | hermetic | "Is this path inside that directory?" has ONE judge, `resolveInside(root, target, { realpath, allowRoot })` in… |
| test/unit/path_confinement_native.test.ts | outcome | hermetic | THE CONFINEMENT JUDGE'S TRUTH TABLE, on a real tree with real symlinks (2026-12-20, plan Q5.3; register P2-3). |
| test/unit/public_tier_run_line_tripwire.test.ts | outcome | hermetic | Only the public-tier RUN LINE drives the scan (2026-12-20, P2-14; plan `audits/2026-12-19_inherited_audit/CODE_QUALITY_PLAN.md` Q1.1)… |
| test/unit/authoritative_reader_registry.test.ts | outcome | hermetic | An AUTHORITATIVE reader is listed with the fault-injection test that proves it (2026-12-20, plan… |
| test/unit/peer_boot_closure_tripwire.test.ts | spelling | hermetic | The PEERS (`src/ai/`, `src/diffusion/`, `src/external/`) cost nothing at boot: core reaches each only lazily, through its `<peer>/api/`… |
| test/unit/pg_quote_tripwire.test.ts | spelling | hermetic | POSTGRES SQL TEXT IS QUOTED IN ONE PLACE (2026-12-20, plan Q5.6, audit P3-27). |
| test/unit/dead_module_tripwire.test.ts | structural | hermetic | EVERY MODULE OF `src/`, `tools/`, `scripts/` IS REACHABLE FROM SOMETHING THAT RUNS IT (2026-12-20, plan Q6.1/Q6.2, audit P3-25/P3-27). |
| test/unit/knip_unused_export_census.test.ts | structural | hermetic | EVERY PRODUCTION EXPORT IS REACHED BY PRODUCTION CODE (2026-12-20, plan Q6.3, audit P3-25). |
| test/unit/error_taxonomy_tripwire.test.ts | structural | db | TOTALITY — The closed error vocabulary and the ONE-PRODUCER LAW hold across the whole tree (2026-08-15, P1 exit of the error-taxonomy |
| test/unit/client_error_contract_tripwire.test.ts | structural | hermetic | TOTAL — Client half of envelope v2 (ERRORS_SPEC §3-4; scripts/client_compat_census.ts): one transport and outcome checks. |
| test/unit/sw_tombstone_tripwire.test.ts | structural | hermetic | The retired service-worker URL stays a TOMBSTONE (2026-10-02). |
| test/unit/migration_shared_row_tripwire.test.ts | structural | hermetic | The TS migration lane touches SHARED rows only as a TAGGED, `@>`-PINNED seed-defect correction (2026-08-16). |
| test/unit/generic_tld_tripwire.test.ts | structural | hermetic | Tests use the GENERIC `test` TLD and build their situation (AGENTS.md hard rules 2026-08-19): the SET of GATE files binding a… |
| test/unit/parity_baseline_tripwire.test.ts | exemption-census | hermetic | The parity tier's permanent reds are a SHRINK-ONLY baseline keyed per FILE **and per TEST NAME** (2026-08-24), frozen in… |
| test/unit/twin_map_tripwire.test.ts | structural | hermetic | The DEC-14b twin map is MACHINE-READ and total. |
| test/unit/mock_isolation_tripwire.test.ts | structural | hermetic | Mock isolation (`bun test` shares ONE process): the SET of unit files that NARROW a module with `mock.module` (rebuilt 2026-08-22 — the… |
| test/unit/install_table_write_tripwire.test.ts | structural | hermetic | No test writes into the INSTALLATION's table: the SET of unit files issuing a raw `INSERT/UPDATE/DELETE ... |
| test/unit/engine_install_tld_tripwire.test.ts | structural | hermetic | No INSTALLATION's tipo is an ENGINE constant — and TLD-OWNED code names only its OWN TLD (2026-08-22; six legs since 2026-11-13, T1-1… |
| test/unit/test_tld_ontology_gate.test.ts | structural | db | The generic `test` TLD has ONE SOURCE OF RECORD (2026-08-19): `src/core/test_data/test_tld_ontology.json`, materialized through the… |
| test/unit/test_db_marker_tripwire.test.ts | structural | db | The suite CANNOT write to a production database, MECHANICALLY (2026-08-19; AGENTS.md hard rules). |
| test/unit/test_media_root_tripwire.test.ts | structural | db | The suite CANNOT write into the INSTALLATION's media tree, MECHANICALLY (2026-08-19; the surface `test_db_marker_tripwire` closed the… |
| test/unit/predictable_tmp_tripwire.test.ts | structural | hermetic | No gate, script or probe builds a NAMED path under the shared OS temp dir (2026-10-25, CodeQL js/insecure-temporary-file +… |
| test/unit/html_text_tripwire.test.ts | structural | hermetic | Regex-shaped tag matching and `&amp;` decoding live in ONE file, `src/core/resolve/html_text.ts` (2026-10-25, CodeQL #7958… |
| test/unit/core_tool_edge_tripwire.test.ts | structural | hermetic | src/ never names a specific tool (2026-09-24). |
| test/unit/test_rag_db_tripwire.test.ts | structural | db | The suite CANNOT write into the INSTALLATION's VECTOR database, MECHANICALLY (2026-08-30; audit 2026-08-26 REMEDIATION P1-16) — the third… |
| test/unit/test_timeout_tripwire.test.ts | structural | hermetic | The per-test timeout has ONE value and every `bun test` invocation CARRIES it (DEC-12, 2026-08-25). |
| test/unit/test_baseline_tripwire.test.ts | exemption-census | hermetic | The suite-baseline artifacts in `engineering/test_baseline/` are TRUSTWORTHY WHEN PRESENT (2026-08-25). |
| test/unit/scratch_tld_uniqueness_tripwire.test.ts | structural | hermetic | Every `zz*` scratch TLD has exactly ONE owner, and the set that violates that may only SHRINK (2026-08-25). |
| test/unit/corpus_scope_ownership_tripwire.test.ts | structural | hermetic | Every `ensureTestCorpus`/`dropTestCorpus` SCOPE has one owning test file, and the violating set may only SHRINK (2026-08-25). |
| test/unit/runtime_paths_census_tripwire.test.ts | structural | hermetic | TOTALITY — Every filesystem path the engine WRITES at runtime is declared in `src/core/install/runtime_paths.ts RUNTIME_PATH_CENSUS`… |
| test/unit/shard_partition_tripwire.test.ts | structural | hermetic | The Phase 3 shard runner's PLAN is held to its contracts BEFORE a single clone exists (2026-08-25). |
| test/unit/dbread_role_tripwire.test.ts | outcome | db | The SELECT-only suite role `dedalo_test_ro` can LOG IN, can READ, and a write attempted AS THAT ROLE is refused by Postgres itself… |
| test/unit/account_revocation_native.test.ts | structural | db | ENDING AN ACCOUNT'S ACCESS ACTUALLY ENDS IT (SEC-07/08/09/14/15). |
| test/unit/dd128_write_census_tripwire.test.ts | structural | db | EVERY RECORD-WRITE DOOR IS CLASSIFIED, AND EVERY DELETE DOOR REACHES THE REVOCATION SEAM (SEC-03/08, 2026-08-28). |
| test/unit/tier_execution_tripwire.test.ts | structural | hermetic | A TIER SCRIPT MUST ACTUALLY RUN THE ARRAY IT DECLARES (P0-1, 2026-08-29). |
| test/unit/tier_file_order_tripwire.test.ts | structural | hermetic | EVERY TIER RUNS ONE SORTED, COMPLETE, `./`-PREFIXED FILE LIST (2026-10-02). |
| test/unit/tier_assignment_tripwire.test.ts | structural | hermetic | EVERY TEST FILE HAS AN EXECUTING HOME (P0-1, 2026-08-29) — the gate that makes "685 of 803 test files run on no CI tier" impossible to… |
| test/unit/site_builder_pairing_tripwire.test.ts | outcome | hermetic | THE ENGINE AND ITS SITE-BUILDER DAEMON PROVE THEY ARE PAIRED BEFORE ANYTHING IS SENT (2026-08-29). |
| test/unit/site_builder_single_source_tripwire.test.ts | structural | hermetic | ONE FACT IS DERIVED IN ONE PLACE (2026-08-30). |
| test/unit/operator_commands_tripwire.test.ts | structural | hermetic | AN OPERATOR PROCEDURE IN THIS REPO IS EXECUTABLE (2026-08-30). |
| test/unit/backup_restorability_native.test.ts | structural | hermetic | TOTAL — A BACKUP COUNTS ONLY WHEN IT HAS BEEN PROVEN RESTORABLE (P0-13, |
| test/unit/deploy_env_contract_tripwire.test.ts | structural | hermetic | TOTAL — EVERY VARIABLE A SHIPPED UNIT REFERENCES IS A KEY THE INSTALLER WRITES (P0-13, 2026-08-30) — NO GATE COVERED `deploy/` AT ALL… |
| test/unit/catalog_behaviour_tripwire.test.ts | structural | hermetic | A CATALOG KEY THAT CLAIMS AN ENGINE BEHAVIOUR MUST NAME THE FUNCTION THAT PERFORMS IT, AND THAT FUNCTION MUST HAVE A PRODUCTION CALLER… |
| test/unit/marc_identity_native.test.ts | structural | db | AN EXTERNAL IDENTIFIER IS NOT A RECORD ADDRESS (P0-9, closes DATA-08, 2026-08-30). |
| test/parity/oracle_canary.test.ts | structural | hermetic | Oracle absence is LOUD, never a silent green |
| test/unit/tier_wiring_tripwire.test.ts | structural | hermetic | TOTAL — EVERY GATE IS REACHED BY A WORKFLOW THAT EXECUTES, FIRES ON THE EVENTS WORK LANDS THROUGH, AND CANNOT TOLERATE ITS OWN VERDICT… |
| test/unit/update_drill_config_tripwire.test.ts | structural | hermetic | THE UPDATE DRILL RUNS WHERE A HOSTED RUNNER PUTS IT: OPERATOR CONFIG FROM CATALOG KEYS, A RELEASE CLONE FROM A DETACHED HEAD (P0-1… |
| test/unit/production_entrypoint_coverage_tripwire.test.ts | structural | hermetic | Every PRODUCTION ENTRYPOINT is executed by something in the test tree, and every src/ entrypoint is importable (P2-23 residue, GATE-41). |
| test/unit/rag_drain_cli_native.test.ts | outcome | hermetic | `src/ai/rag/cli/rag_drain.ts` is importable and its two database-free exits are pinned (P2-23 residue). |
| test/unit/suite_assertion_floor_tripwire.test.ts | structural | hermetic | TOTAL — A TEST TIER MAY NOT SILENTLY ASSERT LESS THAN IT DID (P0-2/GATE-09, |
| test/unit/client_gate_inventory_tripwire.test.ts | structural | hermetic | TOTAL — THE BROWSER TIER'S VERDICT CANNOT BE GREEN OVER NOTHING |
| test/unit/authz_substring_gate_tripwire.test.ts | structural | hermetic | TOTAL — An authorization decision may not be gated by a source substring (S-2 clause 4 / P0-15, the SEC-01 lesson): a `test/unit/**` file… |
| test/unit/census_derivation_tripwire.test.ts | structural | hermetic | TOTALITY — A gate that censuses the tree DERIVES its corpus, FLOORS its own walk with a floor that EXECUTES, and takes its ROOTS from a… |
| test/unit/shellcheck_tripwire.test.ts | structural | hermetic | EVERY TRACKED SHELL SCRIPT IS LINTED, AND ITS FINDINGS ONLY SHRINK (Q9.1, CODE_QUALITY_PLAN 2026-12-19, 2026-12-20). |
| test/unit/shell_discipline_tripwire.test.ts | structural | hermetic | A SCRIPT THAT REPLACES LIVE STATE HAS A DRILL; EVERY SCRIPT DECLARES ITS ERROR MODE (Q9.3 + Q9.4, 2026-12-20). |
| test/unit/shell_drill_native.test.ts | outcome | hermetic | THE SHELL DRILL HARNESS DOES WHAT IT CLAIMS (Q9.2, 2026-12-20). |
| test/unit/read_door_acl_tripwire.test.ts | outcome | hermetic | EVERY record-addressing READ door is classified against the per-component read grant (P1-3 / SEC-04,06,10,11,12,13… |
| test/unit/action_scope_binding_tripwire.test.ts | structural | hermetic | TOTAL — every tool action's declared authorization names the target the action WRITES: a handler that reads a scope off `options.sqo`… |
| test/unit/write_obligations_tripwire.test.ts | structural | hermetic | TOTAL — Every downstream obligation of a record write fires from the chokepoint, never from a call a door remembered (P1-8, audit… |
| test/unit/value_law_agreement_tripwire.test.ts | structural | hermetic | ONE home per value law, tree-wide (P2-17, audit 2026-08-26 DATA-14/26/27/32/33; `WC-2026-09-03-monovalue-insert-replaces`). |
| test/unit/int4_row_id_bind_tripwire.test.ts | structural | hermetic | EVERY ID BOUND AS `::int` / `::int[]` WENT THROUGH THE INT4 ROW-ID LAW (2026-12-18; `concepts/section_id.ts` `int4RowIds`… |
| test/unit/reconcile_registry_tripwire.test.ts | structural | hermetic | Every module that COMPARES TWO STORES is a registered `ReconcileDefinition` (`src/core/reconcile/registry.ts`, assembly `catalog.ts`) with… |
| test/unit/write_obligations_native.test.ts | outcome | db | Behavioural twin of write_obligations_tripwire on the suite DB: builds a `zzwob` scratch TLD (section on matrix_test via test24, text +… |
| test/unit/value_law_agreement_native.test.ts | outcome | db | The behavioural half on the suite DB, on a `zzvl` situation it builds and sweeps (residue asserted 0): a scratch matrix_table node with… |
| test/unit/reconcile_registry_native.test.ts | outcome | db | Each registered `ReconcileDefinition` actually MEASURES its two stores through the registry door (audit 2026-08-26 S-10): `PLANTERS` keys… |
| test/unit/restore_door_native.test.ts | structural | db | A RESTORE IS A PROCEDURE THE ENGINE OWNS (S-7, the P0-13 residual): the prose recipe (`pg_restore --clean`, no full read, no stop, no… |
| test/unit/unpublish_debt_native.test.ts | outcome | db | A record unpublished/deleted in the matrix is either removed from the public tier or the debt is REPORTED, never silent (audit 2026-08-26… |
| test/unit/diffusion_service_name_native.test.ts | outcome | db | An element's `properties.diffusion.service_name` is judged ONCE and is never turned into a path unjudged (2026-12-20, P2-15; plan… |
| test/unit/suite_mariadb_target_native.test.ts | structural | db | Every `bun test` process reaches a MariaDB server the SUITE started and MARKED for this lane, and nothing else (PUB-05, audit 2026-09-26… |
| test/unit/shard_mariadb_sweep_native.test.ts | structural | db | The shard runner owns its suite MariaDB lanes (PUB-05, audit 2026-09-26): `bun run test:shard` gives each bin `<template>__shard<N>`, and… |
| test/unit/diffusion_frontier_scope_native.test.ts | outcome | db | The public tier's frontier matches the matrix's publication flag for EVERY record a publication run reaches, and the frontier obeys the… |
| test/unit/diffusion_seed_compiles_native.test.ts | outcome | db | Every SHIPPED diffusion element of every dd1190 domain on the suite database compiles through the real compiler (`validateElementPlan`… |
| test/unit/diffusion_seed_vocabulary_tripwire.test.ts | outcome | hermetic | The three shipped copies of the diffusion ontology speak `properties.diffusion.type` ∈ KNOWN_FORMATS and never the retired `class_name`… |
| test/unit/raw_roundtrip_native.test.ts | outcome | db | The archive door (`src/core/archive/` extract → restore, `scripts/archive.ts`, format `engineering/ARCHIVE_FORMAT.md`) is a LOSSLESS… |
| test/unit/conform_locator_existence_native.test.ts | outcome | db | Every address an archived record stores is accounted for, and the archive restore refuses to re-point heritage links at nothing (audit… |
| test/unit/archive_docs_claim_tripwire.test.ts | docs | hermetic | The manual may not promise a round trip the CSV door cannot deliver, and must point the operator at the door that can (audit 2026-08-26… |
| test/unit/production_import_tripwire.test.ts | structural | hermetic | TOTAL — Every module a production entrypoint imports resolves to a `dependencies` entry of its own package (a devDependency or undeclared… |
| test/unit/render_escape_tripwire.test.ts | structural | hermetic | TOTAL — ONE escaper at the render boundary (P2-6 / CARRY-01, XSS-03, |
| test/unit/render_class_native.test.ts | outcome | db | The per-model RENDER CLASS is one fact with two consequences (P2-6 / CARRY-01). |
| test/unit/site_builder_csp_tripwire.test.ts | structural | hermetic | Every GENERATED site is served under a Content Security Policy that lets no script run from a record value (P2-6 / CARRY-01 site-builder… |
| test/unit/client_limit_zero_tripwire.test.ts | structural | hermetic | TOTAL — The client never asks for an unbounded limit (P2-31 / CLI-29 / |
| test/unit/client_render_budget_native.test.ts | structural | hermetic | TOTAL — The browser must not build without bound (P2-31 / CLI-29, |
| test/unit/client_row_dom_tripwire.test.ts | structural | hermetic | The section/portal ROW DOM keeps the row invariant and none of the removed row spellings comes back (WC-2026-10-30-section-record-row-box). |
| test/unit/client_prototype_contract_tripwire.test.ts | structural | hermetic | TOTAL — A browser symbol that carries PROTOTYPE MEMBERS is declared as a `function`, never an |
| test/unit/client_dead_reference_tripwire.test.ts | structural | hermetic | client_dead_reference_tripwire — every identifier referenced in client/ + tools/**/js resolves to a binding, an import, or a declared… |
| test/unit/client_control_naming_tripwire.test.ts | structural | hermetic | TOTAL — A FIELD IS NAMED BY ITS OWN COMPONENT, AND A PLACEHOLDER IS NOT A NAME (P1-18 / |
| test/unit/client_a11y_budget_tripwire.test.ts | structural | hermetic | THE AXE VERDICT IS PART OF THE CLIENT GATE'S EXIT, AND ITS BUDGET IS SHRINK-ONLY (P1-18 / CLI-10, CLI-11, CLI-22, CLI-23). |
| test/unit/client_keyboard_activation_tripwire.test.ts | structural | hermetic | TOTAL — EVERY POINTER-ACTIVATED ELEMENT IS KEYBOARD-ACTIVABLE, OR ENUMERATED (P1-18 / CLI-10, CLI-11, |
| test/unit/client_map_node_icon_tripwire.test.ts | outcome | hermetic | THE SYSTEM MAP'S NODE LIST IS STATED TWICE AND BOTH COPIES MUST AGREE. |
| test/unit/contrast_ratio_tripwire.test.ts | outcome | hermetic | EVERY TEXT/BACKGROUND PAIR ANY SERVED STYLESHEET DECLARES MEETS WCAG AA UNDER EVERY ROOT PALETTE IT CAN PAINT IN (P1-18 / CLI-23; widened… |
| test/unit/publication_bounds_tripwire.test.ts | structural | hermetic | TOTAL — Publication API v2 bound- and identity-declaration invariant: no entry layer may declare its own copy of a bounded parameter, and… |
| test/unit/sitebuilder_path_confinement_tripwire.test.ts | structural | hermetic | TOTAL — Site-builder path + frame discipline (PUB-10, |
| test/unit/agent_confinement_tripwire.test.ts | structural | hermetic | An agent run is a DIFFERENT PRINCIPAL from the daemon — and, since LEAD-1b, from every other SITE: one identity per declared site… |
| test/unit/rqo_scalar_bound_tripwire.test.ts | structural | hermetic | TOTAL — Every string an unauthenticated or cheap-to-call door can put into the engine declares a maximum, no door's bound is tighter than… |
| test/unit/store_retention_tripwire.test.ts | structural | hermetic | TOTAL — Every append-only store the engine INSERTs into has a stated retention rule wired to a |
| test/unit/magick_policy_tripwire.test.ts | structural | hermetic | TOTAL — The media converters run under a resource bound, ImageMagick may not fork a second program to escape it, only so MANY conversions… |
| test/unit/job_lane_census_tripwire.test.ts | structural | hermetic | Every piece of background work DECLARES the lane it spends, TOTAL over the tree (PERF-11). |
| test/unit/sync_io_on_request_path_tripwire.test.ts | structural | hermetic | TOTAL — No module reachable from the dispatch table (`src/core/api/dispatch.ts`) or the route table (`src/server.ts`) makes an… |
| test/unit/queue_fence_tripwire.test.ts | structural | hermetic | TOTAL — EVERY WRITE TO A DIFFUSION JOB ROW CARRIES THE EPOCH, AND THE EPOCH ONLY MOVES FORWARD |
| test/unit/slow_query_scope_native.test.ts | outcome | db | The slow-query log measures the WHOLE engine, not half of it (OPS-13). |
| test/unit/query_tap_tripwire.test.ts | structural | hermetic | The tap cannot be bypassed or silently defeated (OPS-13 durability). |
| test/unit/zzscale_corpus_native.test.ts | structural | db | The museum-scale zz corpus — asserts that zzscale_corpus.ts actually carries every shape the budget gates depend on, measured through the… |
| test/unit/read_path_record_reuse_tripwire.test.ts | structural | hermetic | TOTAL — THE READ PATH READS A ROW ONCE |
| test/unit/search_pattern_escape_tripwire.test.ts | structural | hermetic | TOTAL — A curator's search term is TEXT, never a program — and the escape runs in SQL, on the far side of |
| test/unit/search_statement_chokepoint_tripwire.test.ts | structural | hermetic | ONE EXECUTOR FOR EVERY SEARCH STATEMENT (2026-10-30, WC-2026-10-30-search-referenced-by-leaf). |
| test/unit/closure_openquestions_tripwire.test.ts | outcome | hermetic | The 2026-08-26 audit's fourteen open questions stay answered or stay named. |
| test/unit/client_dashboard_sink_tripwire.test.ts | spelling | hermetic | The area dashboard renders record data as TEXT, never as markup. |
| test/unit/client_event_manager_dispatch_tripwire.test.ts | outcome | hermetic | One throwing subscriber does not disarm the rest of the page. |
| test/unit/client_instances_inflight_tripwire.test.ts | outcome | hermetic | `get_instance` builds one instance per key, and always settles. |
| test/unit/client_local_db_singleton_tripwire.test.ts | outcome | hermetic | One page, one IndexedDB connection. |
| test/unit/client_read_stream_release_tripwire.test.ts | outcome | hermetic | A finished stream releases its reader and tells its caller — once. |
| test/unit/client_request_coalescing_tripwire.test.ts | outcome | hermetic | Identical concurrent READS share one round trip; nothing else is ever collapsed. |
| test/unit/dataframe_contract_tripwire.test.ts | outcome | db | The persisted-frame contract is guarded at its SOURCE — the normalizer and the identity predicate in `concepts/subdatum.ts` — plus the… |
| test/unit/ontology_property_census_tripwire.test.ts | structural | hermetic | TOTAL — A `properties` key the engine does not read is ENUMERATED with a reason, or the gate is |
| test/unit/zip_encoder_census_tripwire.test.ts | structural | hermetic | ONE in-process ZIP encoder: `src/core/files/zip.ts` (the kernel diffusion's `createZip` and tool_export's XLSX/ODS/media ZIP both drive). |
| test/unit/diffusion_scratch_tables_tripwire.test.ts | structural | hermetic | A gate that names a diffusion scratch table BUILDS it: every `test/**` file importing `activityTable` / `DIFFUSION_JOBS_TABLE` /… |
| test/unit/baseline_registry_tripwire.test.ts | exemption-census | hermetic | The bank's REGISTRY (`scripts/baselines_bank.ts`) is TOTAL over the committed ratchet artifacts, measured not listed (2026-09-26). |
| test/unit/baselines_bank_native.test.ts | exemption-census | hermetic | `baselines:bank` banks IMPROVEMENTS and nothing else, by OUTCOME (2026-09-26). |
| test/unit/ci_local_native.test.ts | structural | hermetic | `ci:local --docker` tests THE TREE ON DISK and its `--summary` names the stages the tier scripts actually ran (2026-09-26). |
| test/unit/pre_push_gate_native.test.ts | outcome | hermetic | The pre-push gate (`scripts/hooks/pre-push`) and the gated multi-remote push (`scripts/push.ts`) do what their headers say, by OUTCOME… |
| test/unit/update_channel_native.test.ts | outcome | hermetic | The code updater's DEPLOYMENT CHANNEL is decided by whether THIS TREE is baked into the product image, never by "am I in a container"… |
| test/unit/audit_trigger_closure_native.test.ts | outcome | hermetic | The push gate's dependency-audit trigger set is DERIVED, not listed (S3, 2026-09-26). |
| test/unit/update_engine_atomic_native.test.ts | outcome | db | A data update is ONE atomic, single-flight, unbounded unit (OPS-6, 2026-09-30; mirrors `install/db/migrate.ts`). |
| test/unit/update_descriptor_tripwire.test.ts | outcome | db | A data-update descriptor the atomic engine cannot honour is REFUSED at definition time AND before a run's first statement, never… |
| test/unit/update_catalog_json_tripwire.test.ts | outcome | hermetic | The update definition is a FILE, `install/update/catalog.json` + per-release SQL files `install/update/<v>/<name>.sql` (update audit… |
| test/unit/migration_content_hash_tripwire.test.ts | structural | hermetic | Every `install/db/migrations` file is FROZEN in `install/db/migrations.lock.json` (update audit 2026-10-29, U-23): its exact sha256, its… |
| test/unit/statement_ceiling_scope_native.test.ts | outcome | db | The statement ceiling is TYPED when it fires, and lifted only by a scope that never mutates a pooled connection (PERF-11, 2026-09-30… |
| test/unit/maintenance_door_unbounded_native.test.ts | outcome | db | Maintenance runs unbounded; request traffic stays bounded (PERF-11 door wrap, 2026-09-30). |
| test/unit/optimize_concurrent_leftover_native.test.ts | outcome | db | An interrupted concurrent REINDEX leaves nothing behind (2026-09-30). |
| test/unit/db_asset_rebuild_atomic_native.test.ts | outcome | db | A DROP never commits without its ADD (OPS-6/PERF-11 review, 2026-09-30). |
| test/unit/site_builder_public_address_differential.test.ts | outcome | hermetic | TWO CLASSIFIERS, ONE ANSWER (LEAD-1 / SURF-2, registered 2026-09-30). |
| test/unit/alias_target_grammar_native.test.ts | outcome | db | AN ALIAS TARGET IS AN IDENTIFIER (SURF-1 read G1, 2026-09-30; WC-2026-09-30-ontology-identifier-grammar). |
| test/unit/search_alias_sink_native.test.ts | outcome | db | NO VALUE AN ALIAS SWAPS IN REACHES SEARCH SQL (SURF-1 read G2, 2026-09-30). |
| test/unit/dd_ontology_identifier_grammar_native.test.ts | structural | db | dd_ontology's IDENTIFIER COLUMNS OBEY ONE GRAMMAR AT EVERY DOOR, AND THE DATABASE AGREES (SURF-1 write G3, 2026-09-30). |
| test/unit/dd_ontology_grammar_migration_native.test.ts | structural | db | AN INSTALL THAT HOLDS A NON-GRAMMAR IDENTIFIER IS REPORTED AND REPAIRED, NEVER BRICKED (SURF-1 write G4, 2026-09-30; owner decision: NOT… |
| test/unit/ontology_state_identifier_grammar_native.test.ts | outcome | db | THE PARSER NEVER MINTS A NON-GRAMMAR REFERENCE, AND ONE BAD SOURCE RECORD NEVER FAILS ITS TLD (SURF-1 write G5, 2026-09-30). |
| test/unit/diffusion_target_fence_native.test.ts | outcome | db | THE PUBLICATION TARGET IS WRITTEN BY ONE FENCED UNIT AT A TIME, AND A REVOKED RUNNER WRITES NOTHING (DIFF-2, audit 2026-09-26… |
| test/unit/diffusion_resume_ledger_native.test.ts | outcome | db | A RESUMED PUBLICATION RUN PUBLISHES WHAT AN UNINTERRUPTED ONE DOES (DIFF-1, audit 2026-09-26; WC-2026-09-30-diffusion-run-ledger). |
| test/unit/diffusion_frontier_replay.test.ts | outcome | db | THE RUN LEDGER REPLAYS TO THE SAME RUN STATE (DIFF-1). |
| test/unit/diffusion_attach_scope_native.test.ts | outcome | db | ATTACH AND FOLLOW ARE SCOPED TO THE RUN'S OWNER AND ITS SPEC (DIFF-3, audit 2026-09-26; WC-2026-09-30-diffusion-attach-scope). |
| test/unit/diffusion_artifact_rss_native.test.ts | outcome | hermetic | CONSOLIDATED ARTIFACTS ARE BUILT IN BOUNDED MEMORY (PERF-2/DIFF-4, audit 2026-09-26; WC-2026-09-30-diffusion-zip-streamed). |
| test/unit/media_index_reconcile_fence_native.test.ts | outcome | db | THE MEDIA-INDEX DOORS NEVER UNLINK A MARKER A LIVE BATCH IS WRITING (DIFF-2). |
| test/unit/reconcile_scheduler_native.test.ts | outcome | db | A SCHEDULED RECONCILE WHOSE APPLY WAS DEFERRED IS RE-ARMED UNTIL ONE COMPLETES (D5, owner decision 2026-10-21… |
| test/unit/reconcile_status_client.test.ts | outcome | hermetic | WHAT AN OPERATOR READS ON A RECONCILE ROW (D5, `WC-2026-10-22-reconcile-deferred-rearm`). |
| test/unit/write_door_native.test.ts | outcome | db | THE WRITE DOOR HAS ONE ORDER (closure Step 3, WRITE-DOOR; `engineering/wire_contract/WC-2026-09-30-write-door.md`). |
| test/unit/authz_door_matrix_native.test.ts | outcome | db | ONE BEHAVIOURAL MATRIX OVER EVERY AUTHORIZATION DOOR CLOSURE STEP 3 OWNS, the door list DERIVED from the registries (READ_DOOR_POSTURE… |
| test/unit/agent_access_native.test.ts | outcome | db | THE AGENT DOOR NEEDS THE SWITCH AND THE TOOL GRANT (SEC-3, closure Step 3; `engineering/wire_contract/WC-2026-09-30-agent-tool-grant.md`). |
| test/unit/tool_transcription_gate_native.test.ts | outcome | db | TOOL_TRANSCRIPTION'S RECORD DOORS GO THROUGH THE WRITE DOOR, FIRST AND UNCONDITIONALLY (TOOLS-3, closure Step 3… |
| test/unit/identify_vision_grant_native.test.ts | outcome | db | A VISION-MODEL SPEND NEEDS THE TOOL GRANT (TOOLS-4 grant half, closure Step 3… |
| test/unit/mcp_record_door_native.test.ts | outcome | db | THE MCP RECORD-LIFECYCLE DOORS REQUIRE THEIR RECORD, AND find_or_create IS AUTHORIZED BEFORE ITS EFFECT AND ATOMIC AFTER IT (closure Step… |
| test/unit/obligation_ledger_native.test.ts | outcome | db | THE OBLIGATION LEDGER BY OUTCOME on the suite DB (CLOSURE_PLAN Step 2: CORE-1 + CORE-2 residual… |
| test/unit/durable_observer_obligation_native.test.ts | outcome | db | DURABLE OBSERVER OBLIGATIONS on the suite DB (RCD-24, `WC-2026-11-28-durable-observer-obligations`): every ledger entry that owes… |
| test/unit/media_files_info_lost_update_native.test.ts | outcome | db | ONE LOCKED MEDIA-KEY WRITER — a files_info refresh never overwrites a concurrent write (CLOSURE_PLAN Step 2: TOOLS-5 + widening… |
| test/unit/duplicate_record_media_verdict_native.test.ts | outcome | db | A DUPLICATE NEVER INDEXES THE SOURCE'S FILES, AND AN INCOMPLETE MEDIA COPY IS OBSERVABLE (CLOSURE_PLAN Step 2: CORE-5… |
| test/unit/portal_locator_door_native.test.ts | outcome | db | THE PORTAL UNLINK GOES THROUGH THE WRITE DOOR (SEC-2-delete_locator, closure Step 3… |
| test/unit/ai_spend_budget_native.test.ts | outcome | db | AI SPEND IS GRANTED AND METERED, PER USER, PER UTC DAY, IN A DB-BACKED STANDARD-SCHEMA LEDGER ON MASTER-DEFINED TIPOS, AGAINST LIMITS THAT… |
| test/unit/install_tld_provenance_native.test.ts | outcome | db | EVERY ONTOLOGY TLD AN INSTALLATION HOLDS CAME FROM THE RELEASE'S FILES — THE ENGINE OWNS AND SHIPS NO DEFINITION (2026-10-12… |
| test/unit/ontology_registry_row_native.test.ts | outcome | db | THE REGISTRY-ROW LAW (2026-10-10, `engineering/wire_contract/WC-2026-10-10-ontology-dependencies-hierarchy60.md`): one behaviour on every… |
| test/unit/ontology_dependencies_native.test.ts | outcome | db | DECLARED DEPENDENCIES TRAVEL AS DECLARED, AND AN UPDATE ONLY REPORTS (2026-10-10… |
| test/unit/install_hierarchy_dependencies_native.test.ts | outcome | db | A DECLARED THESAURUS NEVER BLOCKS, NEVER IS FORCED — the install_hierarchies STEP of the ONE step table (`STEP_RUNS.install_hierarchies`… |
| test/unit/machine_name_kernel.test.ts | outcome | hermetic | ONTOLOGY MACHINE NAMES — ONE DERIVATION (2026-11-04, `engineering/wire_contract/WC-2026-11-04-ontology-machine-names.md`)… |
| test/unit/machine_name_save_rules.test.ts | outcome | hermetic | ONTOLOGY MACHINE NAMES — THE SAVE RULES AND THE RESTORE KERNEL (2026-11-04… |
| test/unit/machine_name_outcome_native.test.ts | outcome | db | ONTOLOGY MACHINE NAMES — EVERY NAMING CONSUMER READS THE COLUMN (2026-11-04, plan gate G1… |
| test/unit/machine_name_native.test.ts | outcome | db | ONTOLOGY MACHINE NAMES — THE PARSER DERIVES THE COLUMNS FROM SOURCE RECORDS (2026-11-04, plan gate G2… |
| test/unit/machine_name_classification_native.test.ts | outcome | db | ONTOLOGY MACHINE NAMES — THE CLASSIFICATION HOLDS ON THE INSTALLED ONTOLOGY (2026-11-04, plan gate G5… |
| test/unit/machine_name_rung_ratchet_native.test.ts | exemption-census | db | ONTOLOGY MACHINE NAMES — THE LEGACY RUNGS MAY ONLY SHRINK (2026-11-04, plan gate G6… |
| test/unit/machine_name_convert.test.ts | outcome | hermetic | ONTOLOGY MACHINE NAMES — THE CONVERSION KERNEL (2026-11-04, P3, `engineering/wire_contract/WC-2026-11-04-ontology-machine-names.md`)… |
| test/unit/machine_name_reconcile_native.test.ts | outcome | db | ONTOLOGY MACHINE NAMES — THE CONVERTER'S DOORS (2026-11-04, P3, `engineering/wire_contract/WC-2026-11-04-ontology-machine-names.md`): on a… |
| test/unit/ontology_node_staged_config_native.test.ts | outcome | db | ONTOLOGY MACHINE NAMES — SAVE ALWAYS, PROJECT ONLY WHEN VALID (2026-12-07, owner decisions D1–D7… |
| test/unit/change_plan_write_door_native.test.ts | outcome | db | THE AGENT'S CHANGE-PLAN VALIDATOR ASKS THE WRITE DOOR (closure Step 3 req 7… |
| test/unit/import_create_door_native.test.ts | outcome | db | THE IMPORTERS' CREATE DOOR AND LEGACY FRAME SLOTS GO THROUGH THE WRITE DOOR (closure Step 3 req 10, refuter-surviving S2, 2026-10-01). |
| test/unit/client_lib_versions_doc_tripwire.test.ts | docs | hermetic | THE CLIENT-LIB VERSION TABLE IS GENERATED, NOT WRITTEN (2026-10-02). |
| test/unit/publication_host_pairing_tripwire.test.ts | structural | hermetic | THE WORK ENGINE AND ITS PUBLICATION AGENT PROVE THEY ARE PAIRED, AND THAT PROOF IS NEVER A SITE-BUILDER PROOF (2026-10-03… |
| test/unit/publication_host_rules_allowlist_tripwire.test.ts | exemption-census | hermetic | THE MEDIA INCLUDE ROOT PARSES IS CLOSED, AND THE AGENT'S CLOSED LIST NEVER DRIFTS FROM THE ENGINE'S RENDERERS (2026-10-03, publication… |
| test/unit/publication_host_door_tripwire.test.ts | structural | hermetic | THE PAIRED PRIVATE AGENT CHANNEL HAS ONE DOOR, AND IT STAYS SHUT (2026-10-03, `engineering/OUTBOUND_SPEC.md` §2.1… |
| test/unit/publication_host_bundle_twin_tripwire.test.ts | structural | hermetic | ONE BUNDLE FORMAT, TWO DEPLOYABLES, HELD EQUAL BY RUNNING BOTH (2026-10-03, publication host phase 4 L4… |
| test/unit/publication_host_spec_refs_tripwire.test.ts | outcome | hermetic | THE PUBLICATION-HOST SPEC NAMES ONLY THINGS THAT EXIST (2026-10-03). |
| test/unit/onnxruntime_alignment_tripwire.test.ts | outcome | hermetic | THE VENDORED TRANSFORMERS.JS CORE AND THE SERVED ONNXRUNTIME GLUE ARE ONE BUILD (2026-10-04). |
| test/unit/install_plan_parity_tripwire.test.ts | outcome | hermetic | flags ≡ record ≡ answers file (installer unification A1/A3, 2026-10-08; the browser wizard leg removed 2026-10-12… |
| test/unit/supervision_declaration_tripwire.test.ts | structural | hermetic | SUPERVISION IS DECLARED, NEVER GUESSED (installer unification C, 2026-10-08). |
| test/unit/vendored_ontology_closure_tripwire.test.ts | outcome | hermetic | THE VENDORED DOMAIN ONTOLOGY IS INSTALLABLE ALONE (installer unification A6, 2026-10-09). |
| test/unit/install_ontology_door_native.test.ts | outcome | db | THE INSTALLER'S ONTOLOGY DOOR, DRIVEN FOR REAL (installer unification A4/A5/A6, 2026-10-09… |
| test/unit/ontology_references_native.test.ts | outcome | hermetic | ONE MEASUREMENT OF ONTOLOGY REFERENCES (installer unification A5/A6, 2026-10-09). |
| test/unit/ontology_manifest_native.test.ts | outcome | hermetic | THE INSTALLER READS AN ONTOLOGY SOURCE'S CATALOG THROUGH ONE CLIENT, HELD TO CONFIGURED MASTERS (installer unification A4/A5, 2026-10-09… |
| test/unit/install_ontology_choice.test.ts | outcome | hermetic | DEPENDENCIES ARE DECLARED, NEVER COMPUTED — THE CLOSURE THE INSTALLER INSTALLS (installer unification A4/A5/A6, 2026-10-09). |
| test/unit/install_ontology_archive.test.ts | outcome | hermetic | THE OFFLINE ARCHIVE OF A REAL EXPORT RESOLVES (installer unification A6, 2026-10-09… |
| test/unit/image_registries_tripwire.test.ts | outcome | hermetic | THE ONE OFFICIAL IMAGE REGISTRY LIST IS VALID AND EVERY COPY IS DERIVED (installer unification D1, 2026-10-09). |
| test/unit/product_image_tripwire.test.ts | outcome | hermetic | THE PRODUCT DOCKERFILE KEEPS WHAT A SIGNED, PUBLISHED IMAGE DEPENDS ON (installer unification D1, 2026-10-09). |
| test/unit/image_release_native.test.ts | outcome | hermetic | THE RELEASE PUBLISHER, EXECUTED WITH STUB docker/curl/cosign (installer unification D1, 2026-10-09). |
| test/unit/image_source_tripwire.test.ts | structural | hermetic | THE STACKS RUN A PINNED IMAGE; BUILDING IS AN OVERRIDE; THE ENGINE PUBLISHES ITS CLIENT (installer unification D2, 2026-10-09). |
| test/unit/client_publish_native.test.ts | outcome | hermetic | THE ENGINE PUBLISHES ITS OWN CLIENT, ATOMICALLY (installer unification D2, 2026-10-09). |
| test/unit/install_sh_image_source.test.ts | outcome | hermetic | WHERE THE IMAGE COMES FROM — install.sh AND THE SHARED HOST LIBRARY, EXECUTED (installer unification D2, 2026-10-09). |
| test/unit/image_update_script_native.test.ts | outcome | hermetic | THE CONTAINER CODE UPDATE, EXECUTED WITH STUBS (installer unification D2, 2026-10-09). |
| test/unit/image_update_channel_native.test.ts | outcome | hermetic | THE IMAGE-UPDATE CHANNEL CLI, EXECUTED (installer unification D3/D4, 2026-10-09). |
| test/unit/image_updater_host_native.test.ts | outcome | hermetic | THE OPT-IN HOST IMAGE UPDATER, EXECUTED (installer unification D4, 2026-10-09). |
| test/unit/image_registries_docs_tripwire.test.ts | docs | hermetic | THE MANUAL'S REGISTRY TABLE AND SIGNATURE CHECK ARE THE LIST'S (installer unification D1, 2026-10-09). |
| test/unit/install_validation_upfront_tripwire.test.ts | outcome | hermetic | THE INSTALL PLAN REFUSES EVERY BAD ANSWER BEFORE ANYTHING IS WRITTEN (terminal installer phase 1, 2026-10-11… |
| test/unit/install_run_files_secret_tripwire.test.ts | outcome | hermetic | THE INSTALLER'S RUN FILES AND OUTPUT CARRY NO SECRET (terminal installer phase 1, 2026-10-11; `src/core/install/run_files.ts`… |
| test/unit/client_page_doors_native.test.ts | outcome | db | EVERY DOOR THAT HANDS A CLIENT PAGE TO THE RELATION SINK BOUNDS IT (READ-4, 2026-10-11; `WC-2026-10-11-relation-reads-client-page`). |
| test/unit/wire_sqo_page_bound_native.test.ts | outcome | hermetic | THE WIRE ITSELF BOUNDS EVERY CLIENT PAGE (READ-4 leg W, 2026-10-11). |
| test/unit/search_related_page_window_native.test.ts | outcome | db | THE RELATION SINK RENDERS ONLY A WINDOW IT CAN NAME (READ-4 sink half, 2026-10-11). |
| test/unit/related_scope_equivalence_native.test.ts | outcome | db | THE RELATED SEARCH ANSWERS ONE SCOPED QUESTION, AND EVERY READER MAY ASK IT (D1 + D3, owner decisions 2026-10-21… |
| test/unit/filter_projects_membership_native.test.ts | outcome | db | THE PROJECTS PICKER FOLLOWS THE CALLER'S CURRENT MEMBERSHIP (READ-1, 2026-10-11). |
| test/unit/filter_projects_scope_native.test.ts | outcome | db | THE PROJECTS DATALIST AND THE COMPONENT get_data FACADE ARE NARROWED PER CALLER, BEHAVIOURALLY (AUTHZ-06, 2026-07-23 audit; registered… |
| test/unit/install_screen_model_tripwire.test.ts | structural | hermetic | THE TERMINAL INSTALLER'S SCREEN MODEL ASKS EVERY ANSWER WITH THE PLAN'S DEFAULTS AND RULES (terminal installer phase 2, 2026-10-12… |
| test/unit/install_plain_parity_tripwire.test.ts | outcome | hermetic | THE PLAIN INTERACTIVE INSTALLER DECIDES WHAT THE FLAGS AND THE ANSWERS FILE DECIDE (terminal installer phase 2, 2026-10-12; the ONE walker… |
| test/unit/install_plain_secrets_tripwire.test.ts | outcome | hermetic | THE PLAIN INTERACTIVE INSTALLER NEVER SHOWS, FILES OR PASSES ON A SECRET, AND NEVER RUNS WITHOUT A TERMINAL (terminal installer phase 2… |
| test/unit/install_tui_parity_tripwire.test.ts | outcome | hermetic | THE FULL-SCREEN INSTALLER DECIDES WHAT THE PLAIN MODE, THE FLAGS AND THE ANSWERS FILE DECIDE, ANSWERED BY KEYS (terminal installer phase… |
| test/unit/install_tui_secrets_tripwire.test.ts | outcome | hermetic | THE FULL-SCREEN INSTALLER NEVER DRAWS, KEEPS OR FILES A SECRET, AND MINTS NO SALT (RCY-184; terminal installer phase 3, 2026-10-12… |
| test/unit/install_tui_restore_tripwire.test.ts | outcome | hermetic | EVERY WAY THE FULL-SCREEN INSTALLER ENDS GIVES THE TERMINAL BACK (terminal installer phase 3, 2026-10-12… |
| test/unit/opentui_confinement_tripwire.test.ts | structural | hermetic | THE TERMINAL UI LIBRARY BELONGS TO THE INSTALLER'S FULL-SCREEN FRONT END ONLY (terminal installer phase 3, 2026-10-12; `@opentui/core`… |
| test/unit/install_host_steps_native.test.ts | structural | hermetic | (2026-11-14, C32/C33 review gap — THE SIBLING LAW: a shipped template is upgraded only once every OTHER registered instance runs this… |
| test/unit/install_host_resume_drill.test.ts | structural | hermetic | THE HOST STEPS SURVIVE A KILL BETWEEN ANY TWO OF THEM (terminal installer phase 4, 2026-10-12; `host_executor.ts`, the step loop's fault… |
| test/unit/install_host_render_tripwire.test.ts | structural | hermetic | (2026-11-13, owner rulings C32/C33 — (i) THE WRITABLE ROOTS UNDER `ProtectSystem=strict`: the EFFECTIVE `dedalo-ts@.service` (every OS… |
| test/unit/install_host_privilege_tripwire.test.ts | structural | hermetic | THE PRODUCTION ROOT PROCESS NEVER LOADS THE ENGINE, NEVER HOLDS A SECRET IN THE OPEN, AND THE ENGINE STEPS RUN AS THE INSTANCE (terminal… |
| test/unit/operator_sudo_commands_tripwire.test.ts | structural | hermetic | NO OPERATOR `sudo` COMMAND RUNS A FILE OF THE INSTANCE DIR AS ROOT (RCD-04, owner ruling 2026-11-28 option 1). |
| test/unit/refresh_units_verb_native.test.ts | outcome | hermetic | THE `--refresh-units` VERB RUNS ONLY FROM A VERIFIED, ROOT-OWNED STAGE (RCD-04; `host/production/refresh_units_verb.ts`). |
| test/unit/install_host_selinux_native.test.ts | structural | hermetic | SELINUX ON THE RHEL FAMILY: THE CONTEXTS, THE ENGINE'S OWN DOMAIN, WHOSE MODULE (terminal installer phase 4, 2026-10-12… |
| test/unit/install_host_identity_native.test.ts | structural | hermetic | THE INSTALL FOLDER, THE SERVICE USER AND THE SERVICE GROUP OF A PRODUCTION INSTALL (owner decisions 2026-10-12… |
| test/unit/install_stack_steps_native.test.ts | outcome | hermetic | THE DOCKER AND TRIAL HOST STEPS RUN END TO END ON A SCRATCH MACHINE (terminal installer phase 4, 2026-10-12… |
| test/unit/install_stack_nginx_native.test.ts | outcome | hermetic | THE DOCKER / TRIAL STACK'S OWN FILES SAY WHAT THE CONTAINERS NEED (install campaign 3, 2026-10-13; `host/stack/`, `host/web/nginx.ts`… |
| test/unit/install_flow_campaign3c_native.test.ts | outcome | hermetic | THE INSTALL FLOW NEVER LOSES ANSWERS AND SAYS THINGS ONCE (install campaign 3c, 2026-10-14). |
| test/unit/install_production_docs_native.test.ts | docs | hermetic | THE PRODUCTION PAGES SAY WHAT THE INSTALLER DOES (install campaign 3c, 2026-10-14 — production-manual package). |
| test/unit/test_tooling_socket_native.test.ts | structural | hermetic | THE DEVELOPER ROUTE'S TOOLING CONNECTS AS `.env` SAYS AND NEVER WAITS ON A HUMAN (install campaign 3, 2026-10-13… |
| test/unit/install_bootstrap_sh.test.ts | outcome | hermetic | install.sh IS THE BOOTSTRAP, AND ONLY THAT (terminal installer phase 4, 2026-10-12). |
| test/unit/term_by_tipo_label_guard.test.ts | structural | db | A MODEL='label' NODE NEVER RESOLVES THROUGH THE ONTOLOGY (owner decision 2026-10-12; `src/core/ontology/label_node_guard.ts`). |
| test/unit/release_identity_separation_tripwire.test.ts | outcome | hermetic | THE TWO VERSIONS STAY APART (release identity design gate 9, 2026-10-15… |
| test/unit/data_version_tripwire.test.ts | structural | hermetic | THE DATA VERSION IS DERIVED FROM THE CATALOG (VERSIONING_SPEC §4 D2/D4 b, 2026-10-28). |
| test/unit/nightly_no_data_tripwire.test.ts | outcome | hermetic | NIGHTLIES NEVER CARRY DATA (VERSIONING_SPEC §4 D2). |
| test/unit/section_toolbar_phone_tripwire.test.ts | outcome | hermetic | The section-list toolbar stays SANE on a phone (2026-10-17). |
| test/unit/install_launcher_native.test.ts | outcome | hermetic | A CHECKOUT WITHOUT DEPENDENCIES IS REFUSED IN WORDS, NEVER INSTALLED (2026-10-20). |
| test/unit/daemon_typecheck_scope_tripwire.test.ts | structural | hermetic | EVERY TYPESCRIPT FILE A DAEMON PACKAGE SHIPS IS IN ITS OWN TSC PROGRAM (audit 2026-09-26 G9, 2026-10-21). |
| test/unit/target_lock_census_tripwire.test.ts | structural | hermetic | TOTAL — EVERY DOOR THAT WRITES A PUBLICATION TARGET TAKES THE TARGET LOCK, OR IS A REASONED EXEMPTION (DIFF-2 census, audit 2026-09-26 |
| test/unit/psql_matrix_write_obligations_tripwire.test.ts | structural | hermetic | EVERY PSQL DOOR THAT WRITES A MATRIX TABLE DECLARES WHICH RECORD-WRITE OBLIGATIONS IT RUNS AND WHICH IT SKIPS, AND WHY (cross-ops:r2 S2… |
| test/unit/advisory_lock_class_tripwire.test.ts | structural | hermetic | EVERY TWO-INT ADVISORY LOCK NAMES A DECLARED, UNIQUE CLASS (cross-write:r3 S3, 2026-10-22). |
| test/unit/psql_argv_sql_tripwire.test.ts | structural | hermetic | SQL REACHES A PSQL CHILD ON ITS STDIN, NEVER IN ITS ARGV (2026-10-23). |
| test/unit/hermetic_parallel_safety_tripwire.test.ts | outcome | hermetic | A TRIPWIRE IN A PARALLEL HERMETIC WORKER DOES NOT WRITE INTO THE CHECKOUT (2026-10-21). |
| test/unit/release_manifest_completeness_tripwire.test.ts | outcome | hermetic | A release makes every install REGENERATE what it derived, and the update run RECONCILES every derived surface (update audit 2026-10-29… |
| test/unit/update_door_precondition_class_tripwire.test.ts | outcome | hermetic | EVERY MAINTENANCE DOOR DECLARES ITS PRECONDITION CLASS, AND THE DESTRUCTIVE ONES REFUSE BEFORE THEY ACT (update audit 2026-10-29, design… |
| test/unit/update_docs_claims_tripwire.test.ts | docs | hermetic | The update manual's checkable claims equal the code (update audit 2026-10-29, U-45, Phase 3.2), OUTCOME-measured over… |
| test/unit/media_url_version_tripwire.test.ts | structural | hermetic | EVERY MEDIA COMPONENT CACHES THE SAME WAY (2026-10-29, `WC-2026-10-29-posterframe-url-version`). |
| test/unit/external_law_registry_tripwire.test.ts | structural | hermetic | EVERY EXTERNAL MIRROR MAPS TO ONE LAW, EVERY SERVER OBSERVE SHAPE TO ONE RESOLVER (2026-10-30, the external-value law registry… |
| test/unit/calculation_fn_registry_tripwire.test.ts | structural | hermetic | EVERY DECLARED CALCULATION WIDGET IS JUDGED THROUGH THE ENGINE'S FULL DISPATCH (T1-1, 2026-11-12; dispatch legs 2026-11-13). |
| test/unit/tool_reason_keys_tripwire.test.ts | structural | hermetic | A TOOL'S REFUSAL REASONS ARE A CLOSED, LABELLED, LOUDLY VALIDATED MAP, AND THE SENTENCE BELONGS TO THE DECLARATION (2026-11-06… |
| test/unit/create_door_census_tripwire.test.ts | structural | hermetic | TOTAL — EVERY CALLER OF A RECORD-CREATE PRIMITIVE IS CLASSIFIED BY THE CREATE RULE IT ASKS, AND BOTH RULES ARE CHECKED BY OUTCOME |
| test/unit/host_agent_requested_mode_tripwire.test.ts | structural | hermetic | THE PUBLICATION-HOST AGENT'S MEDIA TREE NEVER REQUESTS A MODE (2026-11-10, T0-6 D5). |
| test/unit/iri_label_unscoped_lookup_tripwire.test.ts | structural | hermetic | THE UNSCOPED LOOKUPS HAVE NAMED CALLERS ONLY (2026-11-11, T0-12 D6b; 2026-11-18 the whole-section code lookup). |
| test/unit/ontology_model_rules_native.test.ts | outcome | db | A NODE THAT BREAKS A RULE ITS MODEL FIXES IS NAMED BY THE HEALTH CHECK, NEVER OVERRIDDEN (2026-11-11, owner decision: `component_iri` is… |
| test/unit/ontology_model_rules_shipped_tripwire.test.ts | outcome | db | THE SHIPPED ONTOLOGY RELEASE BREAKS NO MODEL RULE (2026-11-11, the pre-release half of the row above). |
| test/unit/datalist_projects_scope_native.test.ts | outcome | db | THE SELECT-FAMILY OPTION LIST IS THE CALLER'S SEARCH (2026-11-12, T1-13 / S01, PHP COMP-01… |
| test/unit/datalist_record_filter_native.test.ts | outcome | db | THE OPTION LIST IS BUILT FOR A RECORD (2026-11-12, T1-9 + T1-37, PHP get_list_of_values :2860-2877). |
| test/unit/component_value_gate_census_tripwire.test.ts | outcome | hermetic | TOTAL — EVERY WRITER OF THE RECORD CHOKEPOINT IS CLASSIFIED BY THE VALUE GATE (2026-11-12, T1-14 / |
| test/unit/operator_image_pin_tripwire.test.ts | structural | hermetic | EVERY THIRD-PARTY IMAGE IS PINNED, UPDATED, AND THE ONE THE INSTALLER RUNS (T1-17 / S11, 2026-11-12). |
| test/unit/install_ontology_digest_native.test.ts | outcome | hermetic | THE INSTALLER VERIFIES EVERY ONTOLOGY FILE AGAINST ITS SOURCE'S DIGEST (2026-11-12, T1-26 / S15; the U-41 law of… |
| test/unit/boot_marker_native.test.ts | outcome | db | THE ENGINE WRITES THE BOOT MARKER ITS WATCHDOG READS (2026-11-12, T1-26 / S15; finding F3, campaign 2 L7). |
| test/unit/session_read_confinement_tripwire.test.ts | structural | hermetic | THE SESSION STORE IS ASKED BY THE GATE, NEVER BY A ROUTE (T2 S09-a, 2026-11-19). |
| test/unit/client_no_dynamic_code_tripwire.test.ts | structural | hermetic | THE CLIENT BUILDS NO CODE FROM STRINGS (T2 S10-a, 2026-11-19). |
| test/unit/ordered_child_lookup_tripwire.test.ts | structural | hermetic | "THE FIRST X OF MODEL M" IS ANSWERED IN SIBLING ORDER (T2-SC-4, 2026-11-22). |
| test/unit/request_lang_law_tripwire.test.ts | structural | hermetic | REQUEST IDENTITY IS READ FROM THE REQUEST SCOPE; A LANGUAGE IS CONFIGURATION, NEVER A LITERAL (T2 B10 — OX7-1, SL-2, O15-3, THES-06… |
| test/unit/mcp_stdio_surface_tripwire.test.ts | structural | hermetic | ONE DOOR SETS `surface: 'mcp_stdio'` (RCX-032 review, 2026-11-30): the stand-alone MCP stdio server (`src/ai/mcp/server.ts`), the surface… |
| test/unit/security_cache_generation_native.test.ts | structural | db | EVERY AUTHORIZATION CACHE IS A SecurityCache (RCX-046/047/048; W4 reviews 2026-11-30). |
| test/unit/secret_value_never_raw_native.test.ts | outcome | db | A SECRET VALUE IS NEVER SERVED RAW (owner ruling D3; RCX-134/136; W4 reviews 2026-11-30; `WC-2026-09-30-password-hash-never-served`). |
| test/unit/record_door_classifier_census_native.test.ts | structural | hermetic | THE WRITE DOOR'S REFUSAL CLASSIFIER IS ONE (W5 reviews 3 #2/#9/#10, 4 #3/#4, 5 #1/#3/#4, 6 #1/#2; WC-2026-11-30-write-door-membership). |
| test/unit/no_login_actions_doc_tripwire.test.ts | docs | hermetic | THE DOCUMENTED NO-SESSION ACTIONS ARE THE DISPATCHER'S SET (RCX-219, 2026-11-30): the bullet list after "`NO_LOGIN_ACTIONS` in… |
| test/unit/retired_keys_doc_tripwire.test.ts | docs | hermetic | THE UPGRADE GUIDE'S RETIRED-KEY TABLE IS `RETIRED_ENV_KEYS` (RCX-215, 2026-11-30): the `\\| Retired key \\| Replacement \\|` table in… |
| test/unit/redos_lint_tripwire.test.ts | outcome | hermetic | NO REGEX IN THE SERVER TREE BACKTRACKS SUPER-LINEARLY UNPROVEN (RC deep audit W3, the G2 class, 2026-12-05). |
| test/unit/data_cache_generation_native.test.ts | structural | db | A RECORD-DERIVED CACHE NEVER MEMOIZES A READ THAT OVERLAPPED A RECORD WRITE (RC deep audit W1, the RCX-271 class, 2026-12-06… |
| test/unit/record_scope_doors_tripwire.test.ts | structural | hermetic | EVERY HTTP DOOR'S RECORD SCOPE IS CLASSIFIED AND MEASURED (RC deep audit W2, G1b, 2026-12-06… |
| test/unit/scope_records_native.test.ts | outcome | db | THE ONE RECORD-SCOPE RULE, ENFORCED AT RUNTIME AND MEASURED PER DOOR (RC deep audit W2, G1b, 2026-12-06). |
| test/unit/explicit_id_headroom_census_tripwire.test.ts | structural | hermetic | EVERY EXPLICIT-ID CREATE SITE IS CLASSIFIED, AND A USER'S ID ASKS THE COUNTER HEADROOM (RCX-079, `WC-2026-11-30-explicit-id-ceiling`… |
| test/unit/media_rules_copy_native.test.ts | outcome | hermetic | THE WEB SERVER INCLUDES ONLY ROOT'S OWN COPY OF THE MEDIA RULES (RCX-245, owner ruling 2026-12-10; RCY-058/205/209). |
| test/unit/nginx_site_policy_tripwire.test.ts | structural | hermetic | EVERY NGINX SITE THE PROJECT SHIPS OR RENDERS KEEPS ONE POLICY (RCY-057/187/188/197/427, 2026-12-11). |
| test/unit/reference_apache_site_tripwire.test.ts | outcome | hermetic | `deploy/apache.conf` IS THE INSTALLER'S RENDER (RCY-193, 2026-12-11). |
| test/unit/reference_docker_site_tripwire.test.ts | structural | hermetic | THE DOCKER STACK'S DEFAULT SITE IS THE INSTALLER'S RENDER AND READS ONLY WHAT THE STACK MOUNTS (P3-19, 2026-12-20). |
| test/unit/install_child_env_tripwire.test.ts | structural | hermetic | EVERY INSTALLER CHILD IS SPAWNED WITH AN EXPLICIT ENV (RCY-183, 2026-12-11). |
| test/unit/tool_reference_permission_claims_tripwire.test.ts | structural | hermetic | A TOOL REFERENCE PAGE STATES THE GATE THE TOOL DECLARES (RCZ-220, 2026-12-16). |
| test/unit/hierarchy_tld_reader_census_tripwire.test.ts | structural | hermetic | ONE hierarchy6 NORMALISER, EVERY READER CLASSIFIED (RCZ-157 review, 2026-12-17). |
| test/unit/maintenance_lane_cap_tripwire.test.ts | structural | hermetic | ROOT'S OPERATIONS NEVER QUEUE BEHIND TOOL WORK, AND NO USER QUEUES A MAINTENANCE BACKLOG THROUGH A TOOL REQUEST (RCZ-142, owner ruling… |
| test/unit/client_lifecycle_census_tripwire.test.ts | structural | hermetic | CLIENT LIFECYCLE OWNERSHIP (Q7.1 + Q7.3, CODE_QUALITY_PLAN 2026-12-19). |

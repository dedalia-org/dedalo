/**
 * THE RECORD-SCOPE POSTURE of every HTTP door (RC deep audit W2, G1b) — the
 * RECORD-key twin of `read_door.ts` READ_DOOR_POSTURE (which judges the
 * COMPONENT key). One question per door: which records does it emit, and
 * through what is each of them scoped to the caller?
 *
 * TOTAL over the dispatch registry (`api/dispatch.ts` listRegisteredActions),
 * derived, not hand-listed: `test/unit/record_scope_doors_tripwire.test.ts`
 * fails on a registered action this map does not classify and on a stale key.
 *
 * POSTURES:
 *   scoped      Emits records (addresses, content, existence, counts). Every
 *               one passes the ONE predicate — `record_scope.ts scopeRecords`
 *               (or its single/set forms), or the assembler built WITH the
 *               principal (`buildSearchSql(…, { principal })`), which is the
 *               same predicate. ENFORCED AT RUNTIME (security/scope_ledger.ts):
 *               in a test process / dev server the dispatch door refuses an
 *               `ok` answer to a scoped principal when the predicate never
 *               ran, and the door's emitters refuse a record it never admitted.
 *   own         Only the caller's own rows (keyed by its user id / session).
 *   admin_only  Refuses every principal that is not a global admin — ENFORCED
 *               AT RUNTIME the same way: an `ok` to anyone else is refused.
 *   none        Emits no record at all: ontology, configuration, system state.
 *   delegates   A polymorphic door; the delegate's own gates apply (`to`).
 *   write       A write door — its scope is the write door's
 *               (human_write_scope_tripwire), out of this map's question.
 */

import type { ScopeCheckedEmitter } from './scope_ledger.ts';

export type RecordScopePosture =
	| { records: 'scoped'; via: string }
	| { records: 'own'; via: string }
	| { records: 'admin_only'; via: string }
	| { records: 'none'; reason: string }
	| { records: 'delegates'; to: string }
	| { records: 'write'; reason: string };

const ASSEMBLER = 'the assembler with the principal (buildSearchSql { principal })';
const RECORD_GATE = 'authorizeRecordAccess → principalCanAccessRecord (write_door.ts assertScope)';
const RAG = 'ai/rag/retrieval.ts aclGate → the assembler probe per record';
const IDENTIFY = 'scopeRecordHits over the seed and every candidate';
const ADMIN = 'refuses any principal that is not a global admin';
const OWN_JOB = 'mayStreamJob — the caller’s own jobs (unowned system jobs carry no record)';

const write = (reason: string): RecordScopePosture => ({ records: 'write', reason });
const none = (reason: string): RecordScopePosture => ({ records: 'none', reason });
const scoped = (via: string): RecordScopePosture => ({ records: 'scoped', via });

/** Classified record-scope posture of every registered `<dd_api>:<action>`. */
export const RECORD_SCOPE_POSTURE: ReadonlyMap<string, RecordScopePosture> = new Map<
	string,
	RecordScopePosture
>([
	// ── dd_core_api ──────────────────────────────────────────────────────────
	[
		'dd_core_api:read',
		scoped(
			`${ASSEMBLER} (section/search reads); principalCanAccessRecord (get_data); rowScopeFor (related); filterLocatorsInScope (resolve_data); scopeRecords (tree nodes); the §7.4 Time Machine grant (sqo.mode tm — owner decision, read_tm.ts)`,
		),
	],
	['dd_core_api:start', scoped('deepLinkRecordInScope → principalCanAccessRecord')],
	['dd_core_api:read_raw', scoped(ASSEMBLER)],
	['dd_core_api:relation_targets', scoped(`${ASSEMBLER} per target row set`)],
	['dd_core_api:count', scoped(`${ASSEMBLER}; rowScopeFor (related); the §7.4 TM grant (tm)`)],
	['dd_core_api:get_section_terms', scoped('scopeInverseReferenceHits (section_terms_access.ts)')],
	[
		'dd_core_api:get_indexation_grid',
		scoped('principalCanAccessRecord (host) + scopeInverseReferenceHits / scopedRows (rows)'),
	],
	['dd_core_api:get_section_elements_context', none('structure contexts only, no data')],
	['dd_core_api:get_element_context', none('the structure context of one tipo, no record')],
	[
		'dd_core_api:get_activity_metric',
		none(
			'aggregate counts over the child sections the caller READS (getPermissions ≥ 1); per-user names only to an Activity (dd542) reader — RCX-108',
		),
	],
	['dd_core_api:get_ip_country', none('offline GeoIP lookup')],
	[
		'dd_core_api:get_environment',
		{ records: 'own', via: 'the caller’s own session and principal' },
	],
	['dd_core_api:save', write('the component save door')],
	['dd_core_api:create', write('record lifecycle')],
	['dd_core_api:duplicate', write('record lifecycle')],
	['dd_core_api:delete', write('record lifecycle')],
	// ── dd_tools_api ─────────────────────────────────────────────────────────
	['dd_tools_api:user_tools', { records: 'own', via: 'getUserTools(session.userId)' }],
	['dd_tools_api:tool_request', { records: 'delegates', to: 'tools/*/server per-tool gates' }],
	// ── dd_area_maintenance_api ──────────────────────────────────────────────
	[
		'dd_area_maintenance_api:widget_request',
		{ records: 'delegates', to: 'area_maintenance widgets' },
	],
	[
		'dd_area_maintenance_api:get_widget_value',
		{ records: 'delegates', to: 'area_maintenance widgets' },
	],
	['dd_area_maintenance_api:lock_components_actions', write('lock-state maintenance')],
	[
		'dd_area_maintenance_api:parse_simple_schema_changes_files',
		none('ontology change files (maintenance access: admin or developer)'),
	],
	// ── dd_diffusion_api ─────────────────────────────────────────────────────
	['dd_diffusion_api:diffuse', write('enqueues a publication run')],
	['dd_diffusion_api:cancel_process', write('cancels a run')],
	['dd_diffusion_api:retry_pending_deletions', write('replays deletions')],
	['dd_diffusion_api:sweep_published_langs', write('sweeps a target')],
	['dd_diffusion_api:rebuild_media_index', write('rebuilds an index')],
	['dd_diffusion_api:get_process_status', { records: 'own', via: 'diffusion ownerScope' }],
	['dd_diffusion_api:list_processes', { records: 'own', via: 'listJobsForCaller(ownerScope)' }],
	['dd_diffusion_api:get_diffusion_info', none('the diffusion configuration of a section')],
	['dd_diffusion_api:get_engine_advisory', none('static engine advisory')],
	['dd_diffusion_api:follow_queue', { records: 'admin_only', via: ADMIN }],
	['dd_diffusion_api:count_pending_deletions', { records: 'admin_only', via: ADMIN }],
	['dd_diffusion_api:validate', { records: 'admin_only', via: ADMIN }],
	// ── component APIs ───────────────────────────────────────────────────────
	['dd_component_portal_api:delete_locator', write('removes a locator')],
	[
		'dd_component_input_text_api:check_hidden_duplicate',
		scoped(
			`${ASSEMBLER} for the readable half; the unscoped half answers one boolean, never a record (owner ruling 2026-12-25)`,
		),
	],
	['dd_component_text_area_api:get_tags_info', scoped(RECORD_GATE)],
	['dd_component_text_area_api:delete_tag', write('removes a tag')],
	['dd_component_text_area_api:create_tm_note', write('creates a TM note')],
	['dd_component_av_api:get_media_streams', scoped(RECORD_GATE)],
	['dd_component_av_api:download_fragment', scoped(RECORD_GATE)],
	['dd_component_av_api:create_posterframe', write('writes a frame')],
	['dd_component_av_api:delete_posterframe', write('removes a frame')],
	[
		'dd_component_info:get_widget_data',
		scoped(`${RECORD_GATE}; the component must be a child of the host section (RCX-004)`),
	],
	['dd_component_3d_api:move_file_to_dir', write('moves a 3D file')],
	['dd_component_3d_api:delete_posterframe', write('removes a frame')],
	// ── dd_ts_api ────────────────────────────────────────────────────────────
	['dd_ts_api:get_node_data', scoped('parseChildData → scopeRecords (RCX-012)')],
	['dd_ts_api:get_children_data', scoped('parseChildData → scopeRecords (RCX-012)')],
	['dd_ts_api:add_child', write('mints a term')],
	['dd_ts_api:update_parent_data', write('moves a term')],
	['dd_ts_api:save_order', write('reorders terms')],
	// ── dd_utils_api ─────────────────────────────────────────────────────────
	['dd_utils_api:get_record_info', scoped('principalCanAccessRecord')],
	['dd_utils_api:get_record_jobs', scoped('principalCanAccessRecord (RCX-034)')],
	[
		'dd_utils_api:get_lock_status',
		scoped('principalCanAccessRecord + the component read grant (RCX-161)'),
	],
	[
		'dd_utils_api:update_lock_components_state',
		write('lock state (focus: write level + record scope, RCX-161)'),
	],
	['dd_utils_api:get_dedalo_files', none('the service-worker pre-cache manifest')],
	['dd_utils_api:get_job_events', { records: 'own', via: OWN_JOB }],
	['dd_utils_api:get_process_status', { records: 'own', via: OWN_JOB }],
	['dd_utils_api:get_activity', { records: 'own', via: 'collectActivity(principal.userId)' }],
	['dd_utils_api:stop_process', write('stops a job')],
	['dd_utils_api:get_system_info', none('upload limits')],
	['dd_utils_api:join_chunked_files_uploaded', write('assembles an upload')],
	['dd_utils_api:change_lang', write('session state')],
	['dd_utils_api:get_login_context', none('the login form')],
	[
		'dd_utils_api:list_uploaded_files',
		{ records: 'own', via: 'listStagedFilesAsync(principal.userId)' },
	],
	['dd_utils_api:delete_uploaded_file', write('removes a staged file')],
	['dd_utils_api:login', write('session creation')],
	['dd_utils_api:request_password_reset', write('reset flow')],
	['dd_utils_api:confirm_password_reset', write('reset flow')],
	['dd_utils_api:quit', write('session end')],
	['dd_utils_api:convert_search_object_to_sql_query', { records: 'admin_only', via: ADMIN }],
	['dd_utils_api:get_server_ready_status', none('readiness')],
	['dd_utils_api:get_ontology_update_info', none('ontology update state')],
	['dd_utils_api:get_code_update_info', none('code update state')],
	// ── dd_rag_api ───────────────────────────────────────────────────────────
	['dd_rag_api:semantic_search', scoped(RAG)],
	['dd_rag_api:retrieve', scoped(RAG)],
	['dd_rag_api:get_agent_context', scoped(RAG)],
	['dd_rag_api:similar_to', scoped(RAG)],
	['dd_rag_api:ask', scoped(RAG)],
	['dd_rag_api:similar_objects', scoped(RAG)],
	['dd_rag_api:search_by_text_image', scoped(RAG)],
	['dd_rag_api:characterize_object', scoped(RAG)],
	['dd_rag_api:embed_groups', none('the section’s declared embed groups (ontology)')],
	// ── dd_identify_api ──────────────────────────────────────────────────────
	['dd_identify_api:get_proposals', scoped(IDENTIFY)],
	['dd_identify_api:resolve_type_link', scoped(IDENTIFY)],
	['dd_identify_api:find_matches', scoped(IDENTIFY)],
	['dd_identify_api:identify_by_image', scoped(IDENTIFY)],
	// ── dd_external_api / dd_mcp_api ─────────────────────────────────────────
	['dd_external_api:search', none('third-party remote ids only, no local record')],
	['dd_mcp_api:agent_models', none('model catalogue')],
	['dd_mcp_api:mcp_proxy', { records: 'delegates', to: 'mcp:<tool> (assertRecordInScope)' }],
	['dd_mcp_api:agent_chat', { records: 'delegates', to: 'mcp:<tool> via ai/agent/loop.ts' }],
	['dd_mcp_api:agent_chat_stream', { records: 'delegates', to: 'mcp:<tool> via ai/agent/loop.ts' }],
	['dd_mcp_api:agent_apply', write('applies a change plan through the write tools')],
]);

// ─────────────────────────────────────────────────────────────────────────────
// OPTION EMITTERS (Q5.9, P2-4)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How one RECORD-OPTION shape is scoped. A record-option shape is a type that
 * carries a DISPLAY member (`label`, `term`, `title`, `name`, `full_name`)
 * beside a record ADDRESS — a member typed as one (`{ section_tipo, section_id }`
 * inline, any `*Locator` type, a declared type with both keys, arrays/unions of
 * them) or the two keys as direct siblings — an option a picker offers, a label a
 * list value shows. The class leaked once: the projects picker enumerated dd153
 * raw and offered labels/ids the caller's dd478 list excluded (P2-4) while every
 * door refused the record. The set is DERIVED from the source
 * (record_scope_doors_tripwire: an AST census over src/ + tools/), so a new
 * option shape is red until it is classified here. HONEST LIMIT: the census
 * reads declared TYPES — an option built as an untyped object literal, or whose
 * display key is none of the five, is not seen.
 *
 *   checked    Built outside the assembler, so it calls the emitter check
 *              (scope_ledger.ts assertEmissionScoped) as `emitter` — a member
 *              of SCOPE_CHECKED_EMITTERS whose call lives in the shape's file.
 *   assembler  Every option is a row of the assembler built WITH the principal
 *              (projects + dd478 + record ACL in one statement) — `via`.
 *   exempt     Not an enumeration of a scoped section — `reason`.
 *   open       AN UNJUDGED ENUMERATION, KNOWN: it enumerates a section outside
 *              the assembler and calls no emitter check — `reason` names the
 *              gap. The tripwire pins the open set shrink-only: a new shape
 *              cannot be parked here.
 */
export type OptionEmitterPosture =
	| { kind: 'checked'; emitter: ScopeCheckedEmitter }
	| { kind: 'assembler'; via: string }
	| { kind: 'exempt'; reason: string }
	| { kind: 'open'; reason: string };

/** Every record-option shape (`<file>#<type>`) → its posture. */
export const OPTION_EMITTER_POSTURE: ReadonlyMap<string, OptionEmitterPosture> = new Map<
	string,
	OptionEmitterPosture
>([
	[
		'src/ai/identify/cluster.ts#ClusterConsensus',
		{
			kind: 'exempt',
			reason:
				"the label is the criterion's own name; the links are those stored by group members the caller may read (criterionReadableOn), as addresses with no name of the linked record",
		},
	],
	[
		'src/core/relations/filter_projects.ts#AuthorizedProject',
		{ kind: 'checked', emitter: 'filter_projects.authorized_projects' },
	],
	[
		'src/core/relations/filter_projects.ts#FilterDatalistItem',
		{ kind: 'checked', emitter: 'filter_projects.authorized_projects' },
	],
	[
		'src/core/relations/datalist.ts#DatalistItem',
		{
			kind: 'assembler',
			via: 'buildTargetStatements → buildSearchSql { principal } (PHP COMP-01); the cache key is the statement fingerprint, so dd478 is in it',
		},
	],
	[
		'src/core/relations/select_lang.ts#SelectLangDatalistItem',
		{
			kind: 'exempt',
			reason:
				'the configured project languages (DEDALO_PROJECTS_DEFAULT_LANGS) resolved to lg1 records — a system vocabulary named by configuration, not an enumeration of a scoped section',
		},
	],
	[
		'src/core/components/component_text_area/tags_persons.ts#PersonTagElement',
		{
			kind: 'exempt',
			reason:
				'persons are PORTAL TARGETS stored on owners the caller reads: the host (scoped by its door) and the related records, whose feed is the assembler with the principal (scopedRelatedSections / relatedRecordsFeed, WC-2026-11-28-text-area-emit-persons-scoped); an ordinary portal target is not record-scoped (scope_ledger.ts header)',
		},
	],
	[
		'src/core/components/component_text_area/tags_info.ts#TagTermElement',
		{
			kind: 'exempt',
			reason:
				"the host's OWN stored tag locators (the host record scoped by its door), each labelled through the shared relation-list term resolver (getTermByLocator) — relation targets the host holds, not an enumeration; an ordinary relation target is not record-scoped (scope_ledger.ts header)",
		},
	],
	[
		'src/core/relations/related.ts#CalculatedReference',
		{ kind: 'checked', emitter: 'related.labelOfReference' },
	],
	[
		'src/core/api/activity.ts#ActivityRow',
		{
			kind: 'exempt',
			reason:
				"the caller's OWN jobs (dd_utils_api get_activity: collectActivity(principal.userId), posture `own`) or the jobs of ONE record its door judged first (section grant + principalCanAccessRecord, RCX-034) — not an enumeration of a section",
		},
	],
	[
		'src/core/media/jobs.ts#JobTarget',
		{
			kind: 'exempt',
			reason:
				'an in-process job spec (the media job registry), never served as an option: its record reaches a client only as an ActivityRow, classified above',
		},
	],
	[
		'src/core/archive/skipped_references.ts#DroppedReferenceTarget',
		{
			kind: 'exempt',
			reason:
				"the archive restore's report to its operator (the maintenance archive door): it names the ARCHIVE's records, never a record of this installation",
		},
	],
	[
		'tools/tool_import_rdf/server/rdf_import_execute.ts#RdfCreatedEntry',
		{
			kind: 'exempt',
			reason:
				'the import report of the records THIS run created for the caller, labelled by the identifier it was created for — not an enumeration of a section',
		},
	],
	[
		'tools/tool_import_rdf/server/rdf_import_execute.ts#LazyBulk',
		{
			kind: 'exempt',
			reason:
				"the import run's in-process bulk state (its caller locator + run label), never serialized to a client",
		},
	],
	[
		'src/core/test_data/situations/situation.ts#Situation',
		{
			kind: 'exempt',
			reason:
				'a suite fixture definition (src/core/test_data — refused outside the marked suite database), never served',
		},
	],
	[
		'src/core/test_data/situations/situation.ts#SituationDescriptor',
		{
			kind: 'exempt',
			reason:
				'a suite fixture definition (src/core/test_data — refused outside the marked suite database), never served',
		},
	],
	[
		'src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts#HierarchyEntry',
		{
			kind: 'exempt',
			reason:
				'a component_info widget shows its whole set to whoever may read the component_info (owner ruling E-1, WC-2026-12-24-info-widgets-show-everything); a publication is bounded in the widget (publishedAs)',
		},
	],
]);

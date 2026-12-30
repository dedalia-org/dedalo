/**
 * THE FRONTIER — one shape for every ACL check at a section boundary
 * (SEC-01 / SEC-02 / DIFF-C, class closed 2026-08-28).
 *
 * A FRONTIER CROSSING is any read of another section's records reached from a
 * record the caller already holds: a search path hop (`LEFT JOIN LATERAL` over
 * a stored locator), an export ddo path hop (resolveRecordAtoms walking the
 * stored `relation` slice), a diffusion frontier drain (the queued related
 * records processBatch reads and PUBLISHES). Four such doors were found in one
 * audit round, two were fixed with two different shapes, and a class review
 * showed a fourth nobody had named. This module exists so a FIFTH door cannot
 * invent a sixth shape.
 *
 * ── THE FOUR PROPERTIES, decided ONCE ───────────────────────────────────────
 *
 *  1. WHERE THE CHECK LIVES — here. A crossing site never re-decides the rule;
 *     it builds a {@link FrontierScope} once per request/run and asks this
 *     module per step. The site owns only what it does with the answer.
 *
 *  2. WHAT IT IS KEYED ON — two independent keys, both required:
 *       • the RECORD key: may the caller read THIS record? (projects
 *         containment + the dd478 allow-list). In SQL that is the assembler's
 *         own predicate emitted into the hop's ON clause; out of SQL it is
 *         {@link frontierRecordAllowed}, which runs the same assembler through
 *         security/record_scope.ts. ONE rule, never a second copy. An
 *         EXTERNAL REFERENCE (a remote id on a section that binds an
 *         external service and owns a component_external — zenon1
 *         '000012281') has no local record and so no record key: it
 *         passes it, and is governed by the component key alone (2026-09-24,
 *         engineering/EXTERNAL_SPEC.md §3 addendum).
 *       • the COMPONENT key: may the caller read THIS component of THAT
 *         section? — {@link frontierComponentAllowed}, whose one predicate is
 *         `ddoIsAuthorized`, under the exemptions declared below.
 *
 *  3. WHAT IT DOES ON REFUSAL — THE REFUSAL LAW, one line per surface. Written
 *     down here because the next implementer will look here first:
 *
 *       SEARCH    answers so that HIT and MISS are identical — the leaf becomes
 *                 `1=0`, the order entry is dropped to the section_id default.
 *                 The oracle stays closed: a refusal that is distinguishable
 *                 from a miss is itself the leak (begins-with / ends-with /
 *                 contains / `==` walk a hidden value out character by
 *                 character).
 *       EXPORT    THROWS. An export is a deliverable; a silently short cell is
 *                 a corrupted one, and a heritage archive cannot carry a column
 *                 that is complete for one operator and quietly truncated for
 *                 another. A walk-time refusal surfaces as
 *                 `perm.export_column_out_of_scope` naming the COLUMN whose
 *                 walk crossed (never the hidden record), so the operator can
 *                 drop that column (owner decision D2, 2026-11-09). EVERY
 *                 crossing of the walk is under this law, at every depth: the
 *                 declared hops, a relation leaf's targets, its fan-out into
 *                 config children, the nested targets of the value / compact
 *                 cells, dataframe frame targets, parents-chain ancestors and
 *                 the media walk (T0-1 / S02).
 *                 ONE CARVE-OUT (owner decision D1, 2026-11-09): the CHILD SET
 *                 of an IMPLICIT relation config (no request_config — the
 *                 ontology `relations` name the labels) is the relation's
 *                 DISPLAY as this caller is shown it, not a crossing into
 *                 hidden data. An ungranted child is DROPPED from the cell,
 *                 loudly (noted), exactly as the edit form drops it — the one
 *                 predicate is {@link frontierAllowedComponents}. A child of an
 *                 EXPLICIT (curator-configured) map is read at the subdatum
 *                 floor and asks no component key (owner decision D3) — the
 *                 edit form shows it to anyone who may read the relation.
 *                 THE LINK (owner ruling 2026-12-30,
 *                 WC-2026-12-30-link-targets-not-project-scoped;
 *                 diffusion/export/link_reach.ts), asked after the record key
 *                 refused and BEFORE the display: a record reached through a
 *                 link the caller holds — a declared path hop, a relation
 *                 leaf, a fan-out level — is exported whatever PROJECT it is
 *                 in, for the fields that link shows (the `show` slot of its
 *                 own config, never hide/search/filter paths). What a link
 *                 never lifts: the caller's own dd478 record list, the Users
 *                 section, the owner-bound presets, the Time Machine notes, an
 *                 inverse relation (as the link or as the field read), the
 *                 parents chain, the calculated `#references`, a nested cell
 *                 read, the media walk, dedalo_raw — and a field the link does
 *                 not show keeps the full law, THROW. A target that ONLY the
 *                 dd478 list keeps back (the link shows everything read there)
 *                 is neither crossed nor refused: nothing is read and ONE
 *                 opaque `restricted` marker is exported in its place, as the
 *                 list cell draws it — no id, section, field, frame or media
 *                 address, no grant recorded; the refusal is still noted (the
 *                 export is flagged narrowed).
 *                 AND THE DISPLAY CARVE-OUT (owner decision D4, 2026-11-09,
 *                 WC-2026-11-09-export-relation-display): a PLAIN relation
 *                 column (one-step declared path) exports EXACTLY what the host
 *                 record's section read shows for it. A record the read
 *                 DISPLAYS under the column is not a crossing for the RECORD
 *                 key, provided every component the walk reads there is one the
 *                 read displayed AT THAT RECORD (or stores nothing there), and
 *                 every frame entry it reads there was emitted there. The
 *                 display is the read's own answer
 *                 (security/host_component_read.ts hostColumnDisplay — never
 *                 a second notion of it), asked only after the record key
 *                 refused and the link did not admit it. Beyond both the full
 *                 law stands, THROW: a record the read does not expand, a
 *                 component neither shows, the parents chain, the media walk,
 *                 dedalo_raw (a declared path into the target is beyond the
 *                 display: only the link rule can cross it). A media-capturing run keeps the carve-out: the
 *                 media ZIP re-authorizes every file per record (media_zip.ts).
 *                 SEARCH and DIFFUSION are untouched.
 *       DIFFUSION DROPS the row and leaves a ledger line. The published target
 *                 is public; a record the enqueuing principal may not read must
 *                 not be pushed there by them, and the run must still finish.
 *       DOOR      (P1-3, 2026-09-03) a record-addressing READ DOOR other than
 *                 the human read — read_raw, the MCP media tool, the identify
 *                 surfaces, the criterion path reader. The law is owned by
 *                 `security/read_door.ts`: a door that answers ONE typed
 *                 (record, component) THROWS `perm.denied`; a door that
 *                 assembles MANY narrows per key and says so in `notices[]`.
 *
 *     And in EVERY case the refusal is LOUD: {@link noteFrontierRefusal} writes
 *     a named operator log line and records a request-scoped notice. AGENTS.md
 *     forbids a silent narrowing even when the narrowing is correct — this
 *     programme has already shipped one (a search that answered `ok:true` with
 *     an empty set and a shrunken full_count, and a sort that silently became
 *     section_id).
 *
 *  4. WHAT IT RETURNS — a boolean, never a thrown error and never a narrowed
 *     value. The predicate answers the question; the SURFACE applies its law.
 *     Mixing the two is how one site ended up throwing where another dropped.
 *
 * ── THE EXEMPTIONS, and why refusing them was the OVER-REFUSAL ──────────────
 *
 * The component key over-refused on first landing (measured 2026-08-28, suite
 * database, a real non-admin principal built by the gate): the ORDER path of
 * EVERY `component_filter` column is engine-minted as
 * `[self, dd156@dd153]` (search/order_path.ts, PHP
 * component_filter::get_order_path) and `component_select_lang`'s as
 * `[self, hierarchy25@lg1]`. No profile in any install grants `dd153_dd156`
 * or `lg1_hierarchy25` — those sections are ENGINE INFRASTRUCTURE, not
 * curator-configured — so the grant resolved false and the sort silently
 * degraded to `section_id ASC` for every non-admin.
 *
 * The engine already declares those sections globally visible, and says so in
 * the RECORD half: `buildProjectsFilter` returns '' for
 * `config.features.filterSectionTipo` (dd153) "because projects are globally
 * visible", and {@link FRONTIER_VISIBLE_TABLES} exempts the shared
 * vocabulary/infrastructure tables outright. A component gate that refuses the
 * very targets the record gate exempts is not caution, it is a contradiction.
 * So the component key skips exactly the sections the record key already
 * declares ungated — no more.
 *
 * TWO SECTIONS ARE DELIBERATELY *NOT* EXEMPT, though `buildProjectsFilter`
 * names them:
 *   • dd234 (PROFILES). Its record exemption exists so a user can read the
 *     profile that grants them anything — a read of their OWN rights. It is not
 *     a licence to FILTER on dd774, the grant matrix itself, which would make
 *     "who holds what" searchable by anyone.
 *   • dd128 (USERS). `buildUsersProjectsFilter` is a RESTRICTION, not an
 *     exemption — it returns a predicate, never ''.
 *
 * ── WHAT THIS MODULE IS NOT ─────────────────────────────────────────────────
 *
 * One neighbour answers a DIFFERENT question and answers it MORE STRICTLY. It
 * is fail-closed, so not a hole — and it is ledgered rather than silently
 * widened from here (`relations/request_config/implicit.ts`
 * filterAuthorizedRelated USED to be the second one; since T0-1 it asks
 * {@link frontierAllowedComponents}, so a non-admin's component_filter widget
 * shows the project name — WC-2026-11-09-implicit-children-frontier-predicate):
 *
 *   - tool_export's GATE B (`diffusion/export/grid.ts`) decides whether the
 *     caller may ASK for a declared column, before any crossing happens. It
 *     keeps the bare `getPermissions >= 1`: the exemptions here exist for hops
 *     the ENGINE mints — a component_filter's sort path into the projects
 *     section, which no profile grants and which the caller never typed — not
 *     for a column a user declared. Reconciling the two would WIDEN the export,
 *     which is a decision, not a cleanup.
 *
 * It is listed in the shrink-only census in
 * `test/unit/frontier_class_native.test.ts`.
 */

import { config } from '../../config/config.ts';
import { TM_NOTES_SECTION_TIPO } from '../concepts/section.ts';
import {
	canonicalizeStoredSectionId,
	isSectionId,
	type SectionId,
} from '../concepts/section_id.ts';
import { ddoIsAuthorized, getPermissions, type Principal } from './permissions.ts';
import { currentRequestContext } from './request_context.ts';

/** The four surfaces the refusal law is written for (property 3). */
export type FrontierSurface = 'search' | 'export' | 'diffusion' | 'door';

/**
 * The per-request/per-run authorization scope a crossing site builds ONCE and
 * threads through. An ABSENT principal means an INTERNAL resolution (unit
 * harnesses, background warmups, the order-path/datalist self-builds) — the
 * posture `buildSearchSql`, `ddoIsAuthorized` and `buildUserRecordsFilter`
 * already take for a caller-less read: nothing to gate.
 */
export interface FrontierScope {
	/** The requesting principal; undefined = internal, nothing to gate. */
	readonly principal?: Principal;
	/** Which refusal law applies (property 3). */
	readonly surface: FrontierSurface;
	/** The concrete door, for the log line: 'search.filter', 'tool_export', … */
	readonly door: string;
	/**
	 * The per-(section, component) LEVEL the component key reads — injectable
	 * so a gate can prove the RULE ("declared ≠ landed → refused", "asked once
	 * per section") without a dd774 fixture standing between the assertion and
	 * the rule, exactly as `identify/component_access.ts` ComponentGrant is
	 * injected. Production omits it and gets `ddoIsAuthorized`'s own predicate
	 * (`getPermissions >= 1`) — with ONE production user: a global admin's export
	 * walk (diffusion/export/grid.ts adminExportComponentLevel), whose frontier is
	 * record-only because the export's Gate B admits every component to an admin. An
	 * injected grant replaces ONLY the level read, never the exemptions above it.
	 */
	readonly componentGrant?: (
		principal: Principal,
		sectionTipo: string,
		componentTipo: string,
	) => Promise<number>;
}

/** ONE step of a crossing: the (section, component) pair about to be read. */
export interface FrontierStep {
	/** The step's DECLARED section — authoritative, as it already is for the
	 * table, the component model and the data column. */
	readonly sectionTipo: string;
	/** The component read THROUGH this step; absent = no component read here. */
	readonly componentTipo?: string;
	/** The step's matrix table when the caller already resolved it (search,
	 * diffusion). Absent is fine — the exemption then falls back to the
	 * section-tipo arm only. */
	readonly table?: string;
	/** The crossed record, when the site addresses one (export, diffusion). */
	readonly sectionId?: number | string;
}

/**
 * THE SEARCH SURFACE'S scope: a {@link FrontierScope} plus the RECORD key
 * expressed in SQL. The assembler builds the predicate (projects containment +
 * the dd478 allow-list, under its own exemptions) and the conform stage emits
 * it into each hop's ON clause — never into the WHERE.
 *
 * ON, NOT WHERE, and this is load-bearing: in the ON clause an unreadable
 * target simply does not join, so the alias is NULL and the leaf reads exactly
 * as it does for a record that holds no such relation at all; the main row
 * keeps its LEFT JOIN semantics and a negating leaf ($not/$nand/$nor) stays
 * sound. In the WHERE the same predicate would turn the LEFT JOIN into an inner
 * one and DROP main rows — a behaviour change AND an oracle in the opposite
 * direction.
 *
 * Returns '' when the hop's section is not gated for this caller; the hop then
 * joins byte-identically to the pre-ACL shape.
 */
export interface SqlFrontierScope extends FrontierScope {
	recordPredicate(step: {
		sectionTipo: string;
		table: string;
		alias: string;
		/** The component read through a hop; absent = no single field (an aggregate). */
		component?: string | undefined;
		/** The hop is a link that SHOWS `component` ({@link LinkReadFloor}'s law, per hop). */
		linkShown?: boolean;
	}): Promise<string>;
	/**
	 * Does the caller's PROJECTS rule bind a hop into this section? Asked before
	 * working out whether the link shows the component, which costs a config build.
	 */
	projectsBind?(step: { sectionTipo: string; table: string }): Promise<boolean>;
	/**
	 * THE ROOT STEP'S SECTIONS (closure Step 3, SEC-1): the sections a MAIN row
	 * may land in — the SQO's `section_tipo` list, which the main WHERE binds
	 * every row to. The root key and the single-step relation leaf's
	 * from_component_tipo key (conform.ts) are asked of THESE, never of the
	 * client-declared `path[0].section_tipo`: a declaration is not a row.
	 * REQUIRED: a scope that cannot say which sections its rows are bound to
	 * cannot key a root step. Also where a path's FIRST hop starts
	 * (search/hop_scope.ts firstHopSources, SEC-02): a hop's reachable sections
	 * are its component's configured targets resolved from EVERY section the
	 * previous step can hold; empty → the first step's declared section.
	 */
	readonly mainSectionTipos: readonly string[];
	/**
	 * THE SUBDATUM READ FLOOR — `${section}_${component}` pairs the caller may
	 * FILTER on although the profile holds 0 on them: the components a
	 * Gate-A-verified source component's request_config `ddo_map` names (a
	 * portal / autocomplete searching its target section — PHP get_subdatum's
	 * floor, `inheritSubdatumPermission`). Computed SERVER-SIDE by the
	 * assembler's caller from the verified source; never read from the client,
	 * never from ALS.
	 */
	readonly readFloor?: ReadonlySet<string>;
}

/**
 * THE GLOBALLY-VISIBLE FRONTIER TABLES — the shared vocabulary/infrastructure
 * tables that carry NO project locators, so no caller's project scope can say
 * anything about their rows (PHP search::$ar_tables_skip_projects,
 * class.search.php:115 — set_up() auto-sets skip_projects_filter for them).
 * Gating them would blank the whole surface for every non-admin: the rule was
 * LATENT in TS until getComponentFilterTipo gained the virtual→real fallback
 * (2026-07-19), when hierarchy sections resolved a component_filter through
 * their real section and non-admin thesaurus searches returned EMPTY (caught
 * 2026-07-20 while chasing an autocomplete regression).
 *
 * IT LIVES HERE, not in the assembler, because the frontier's COMPONENT key
 * must read the SAME declaration the RECORD key does — a component gate that
 * refuses the very targets the record gate exempts is the over-refusal that
 * killed every non-admin's component_filter sort. `sql_assembler.ts` builds its
 * `PROJECTS_FILTER_EXEMPT_TABLES` FROM this set; there is no second list.
 *
 * ONE TABLE OF THE PHP SET IS NOT NAMED HERE: the per-user activity-stats
 * table. It is a subsystem-owned family (sql_confinement_tripwire T4, owner
 * `src/core/area_maintenance/user_stats.ts`) and naming it outside its owner is
 * itself a violation; it is also unreachable as a frontier — no stored locator
 * points into it — so the frontier has nothing to exempt. The assembler adds it
 * to ITS set, at the one call site that needs it, and the class gate asserts
 * the two sets differ by exactly one entry so neither can drift unnoticed.
 */
export const FRONTIER_VISIBLE_TABLES: ReadonlySet<string> = new Set([
	'matrix_list',
	'matrix_dd',
	'matrix_hierarchy',
	'matrix_hierarchy_main',
	'matrix_langs',
	'matrix_tools',
	'matrix_notes',
]);

/**
 * Path steps that address the ROW, not a component's data: the `section_id`
 * pseudo-tipo PHP's ontology_utils::check_active_tld allowlists for SQO paths,
 * and the structural columns an ORDER path may name directly. They carry no
 * ACL grant (there is no `<section>_section_id` row in any profile matrix), and
 * what they expose — record identity — is exactly what the RECORD key governs.
 * Gating them on a component grant would refuse every legitimate
 * `filter_by_list` / hierarchy-terms path instead of protecting anything.
 */
export const IDENTITY_PATH_TIPOS: ReadonlySet<string> = new Set([
	'section_id',
	'section_tipo',
	'id',
]);

/**
 * THE ONE READING OF A DECLARED (section, component) FIELD — the normalizer
 * every frontier site must use before it authorizes or resolves anything.
 *
 * It exists because a declared tipo arrives in more shapes than a string: the
 * export's ddo path segments, a client ddo's `section_tipo`, an SQO path step.
 * `ddoIsAuthorized` and `section/read.ts`'s record guard both read a ONE-ELEMENT
 * array as that element; a gate that read the raw field instead SKIPPED every
 * non-string shape while its consumers resolved them anyway, which is how
 * SEC-01 re-opened TOOLS-02 (`['test3']` satisfied the record guard and defeated
 * the gate). So there is now one reading, and it lives here rather than as a
 * private helper at each door.
 *
 * NULL = UNRESOLVABLE, and the caller must REFUSE rather than skip:
 *   - absent, null, a non-string, an empty string, an empty array;
 *   - a MULTI-ELEMENT array. `['a','b']` names no ONE pair, and the consumers
 *     disagree about which half wins — the record guard takes `[0]`, and
 *     nothing stops a future reader taking `.at(-1)`. Authorizing `a` while the
 *     walk resolves `b` is the S1 itself, so the AMBIGUITY is refused, not
 *     resolved. It refuses no lawful traffic: every producer in the tree (the
 *     client's calculate_component_path, export presets, the frozen tool_export
 *     parity fixtures) emits a plain non-empty string.
 */
/** A tipo is a non-empty string; anything else declares nothing. */
function nonEmptyTipo(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null;
}

export function resolveDeclaredTipo(value: unknown): string | null {
	// A LIST declares one tipo only when it holds exactly one: a multi-element
	// array names several sections, and picking any single element of it (the
	// first, the last) is the shape that re-opened SEC-01.
	if (Array.isArray(value)) return value.length === 1 ? nonEmptyTipo(value[0]) : null;
	return nonEmptyTipo(value);
}

/**
 * True when the engine itself declares this section globally visible — i.e.
 * the RECORD key emits no predicate for it BY DECLARATION (not because the
 * caller happens to be an admin). See the exemption note in the module header
 * for why dd234 and dd128 are excluded.
 */
export function frontierSectionIsGloballyVisible(sectionTipo: string, table?: string): boolean {
	if (table !== undefined && FRONTIER_VISIBLE_TABLES.has(table)) return true;
	// PHP `case DEDALO_FILTER_SECTION_TIPO_DEFAULT` — projects are globally visible.
	return sectionTipo === config.features.filterSectionTipo;
}

/**
 * A SCOPED READ FLOOR (owner decision (h) / (i), security/read_floor.ts
 * withScopedPairs): an ordinary floor Set that additionally names the sections
 * whose filter / order paths it decides EXCLUSIVELY — the sections a writer
 * component's scope opened although the principal holds no grant on them. It
 * rides the same `readFloor` member every door already threads (a Set with one
 * more member, never a second channel that a door could forget to pass).
 */
export interface ScopedReadFloor extends ReadonlySet<string> {
	readonly exclusiveSections: ReadonlySet<string>;
}

/**
 * The verdict a SCOPED floor gives a (section, component) path step, or null
 * when the floor does not own the section (the ordinary keys then decide).
 * On an owned section the answer is the floor's pairs ALONE — no standing
 * search-surface grant (the metadata tipos, the thesaurus template), no
 * per-tipo profile grant, no globally-visible-table exemption: a scope opens
 * exactly the writer component's filter pairs on a section the user holds
 * nothing on, so anything else there would be a predicate oracle. The
 * record-identity steps (IDENTITY_PATH_TIPOS, a step with no component) stay
 * admitted: they read no component data and the RECORD key governs them.
 */
export function exclusiveFloorVerdict(
	floor: unknown,
	sectionTipo: string,
	componentTipo: string | undefined,
): boolean | null {
	const exclusive = exclusiveSectionsOf(floor);
	if (exclusive === null || !exclusive.has(sectionTipo)) return null;
	if (readsNoComponentData(componentTipo)) return true;
	return (floor as ReadonlySet<string>).has(`${sectionTipo}_${componentTipo}`);
}

/**
 * A LINK FLOOR (owner ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped):
 * the floor of a search made THROUGH a link the caller holds, for exactly what that link
 * shows — a portal's autocomplete, an option list. Its rows and its hops are not limited
 * by the caller's PROJECTS: whoever reaches the link sees and picks any target. What
 * still binds: the caller's own dd478 record list, the Users section's rule and the
 * owner of a private preset (search/sql_assembler.ts linkSearchGates).
 *
 * It rides the `readFloor` member every search door already threads, like
 * {@link ScopedReadFloor}: never a second channel a door could forget. Minted on the
 * server only ({@link asLinkFloor}); no client value reaches it.
 */
export interface LinkReadFloor extends ReadonlySet<string> {
	readonly linkTargets: true;
}

/** `floor` as a LINK floor; a scoped floor keeps the sections it owns. */
export function asLinkFloor(floor: ReadonlySet<string> | undefined): LinkReadFloor {
	const owned = exclusiveSectionsOf(floor);
	return Object.assign(new Set(floor ?? []), {
		linkTargets: true as const,
		...(owned === null ? {} : { exclusiveSections: owned }),
	});
}

/** Whether a search runs through a link ({@link LinkReadFloor}). */
export function isLinkFloor(floor: unknown): boolean {
	return floor instanceof Set && (floor as Partial<LinkReadFloor>).linkTargets === true;
}

/** The sections a SCOPED floor owns, or null for an ordinary floor (or none). */
function exclusiveSectionsOf(floor: unknown): ReadonlySet<string> | null {
	if (!(floor instanceof Set)) return null;
	return (floor as Partial<ScopedReadFloor>).exclusiveSections ?? null;
}

/** A step that reads no component data: no component, or a record-identity tipo. */
function readsNoComponentData(componentTipo: string | undefined): boolean {
	return (
		componentTipo === undefined || componentTipo === '' || IDENTITY_PATH_TIPOS.has(componentTipo)
	);
}

/**
 * THE ONE COMPONENT PREDICATE at every frontier (property 2). `ddoIsAuthorized`
 * is its only decision — the same predicate `section/read.ts`
 * buildStructureContextEntries and `filterAuthorizedRelated` run when they
 * decide whether the caller could legitimately BUILD this path at all.
 *
 * Never throws: the surface applies the law (property 4).
 */
export async function frontierComponentAllowed(
	scope: FrontierScope,
	step: FrontierStep,
): Promise<boolean> {
	if (scope.principal === undefined) return true; // internal resolution
	// A SCOPED floor only NARROWS a join step on a section it owns: the
	// component must be one of the scope's pairs, AND pass the ordinary key.
	if (
		exclusiveFloorVerdict(
			(scope as { readFloor?: unknown }).readFloor,
			step.sectionTipo,
			step.componentTipo,
		) === false
	) {
		return false;
	}
	const componentTipo = grantedComponentOf(step);
	if (componentTipo === null) return true;
	if (scope.componentGrant !== undefined) {
		// The injected level read, under ddoIsAuthorized's own fail-closed rule
		// for an unresolvable section (SEC-01).
		if (step.sectionTipo === '') return false;
		return (await scope.componentGrant(scope.principal, step.sectionTipo, componentTipo)) >= 1;
	}
	return ddoIsAuthorized(scope.principal, step.sectionTipo, componentTipo);
}

/**
 * THE ONE CHILD-SET PREDICATE (T0-1 / S03, 2026-11-09): which of an IMPLICIT
 * relation config's child components may this caller read at `sectionTipo`?
 * {@link frontierComponentAllowed} per child — the same key, the same
 * exemptions — so the widget that RENDERS the map (relations/request_config/
 * implicit.ts, PHP filter_authorized_related) and the export that WALKS it
 * (diffusion/export) can never answer the same question two ways. The
 * related_list children (T1-15) are its next consumer.
 *
 * Order-preserving; never throws (property 4). The caller applies its law —
 * the widget narrows its map, the export narrows the cell and notes the
 * refusal (frontier law §3, the EXPORT carve-out for implicit child sets).
 */
export async function frontierAllowedComponents(
	scope: FrontierScope,
	sectionTipo: string,
	componentTipos: readonly string[],
	table?: string,
): Promise<Set<string>> {
	const allowed = new Set<string>();
	for (const componentTipo of componentTipos) {
		const step: FrontierStep =
			table === undefined ? { sectionTipo, componentTipo } : { sectionTipo, componentTipo, table };
		if (await frontierComponentAllowed(scope, step)) allowed.add(componentTipo);
	}
	return allowed;
}

/**
 * The component whose grant a step consults, or null when it consults NONE: no
 * component at all (no data read here), an identity path tipo, or a globally
 * visible section.
 */
function grantedComponentOf(step: FrontierStep): string | null {
	const componentTipo = step.componentTipo;
	if (componentTipo === undefined || componentTipo === '') return null;
	if (IDENTITY_PATH_TIPOS.has(componentTipo)) return null;
	return frontierSectionIsGloballyVisible(step.sectionTipo, step.table) ? null : componentTipo;
}

/**
 * THE ONE RECORD PREDICATE for crossings that address a record OUTSIDE SQL
 * (export atoms, the diffusion frontier drain). It runs
 * `security/record_scope.ts principalCanAccessRecord`, which runs the REAL
 * assembler with the principal attached — so the per-record answer can never
 * drift from what the list shows (that drift is
 * WC-2026-08-09-users-section-record-scope's whole subject).
 *
 * The search surface does NOT call this: it emits the assembler's predicate
 * into the hop's ON clause instead, which is the same rule expressed in SQL and
 * costs no extra query.
 *
 * Dynamic import: record_scope → sql_assembler → conform → this module would be
 * a static cycle (import_scc_tripwire).
 */
/** SEC7-030 / WC-2026-11-10: rsc832 frontier crossings require an explicit section grant. */
async function tmNotesDenied(principal: Principal, sectionTipo: string): Promise<boolean> {
	if (sectionTipo !== TM_NOTES_SECTION_TIPO) return false;
	return (await getPermissions(principal, TM_NOTES_SECTION_TIPO, TM_NOTES_SECTION_TIPO)) < 1;
}

export async function frontierRecordAllowed(
	scope: FrontierScope,
	sectionTipo: string,
	sectionId: number | string,
): Promise<boolean> {
	if (scope.principal === undefined) return true; // internal resolution
	// an UNRESTRICTED global admin has no record key to apply. A RESTRICTED one (their
	// own dd478 list, RCY-163) takes the SAME path as everyone below — the carve-outs
	// first, then the list through principalCanAccessRecord (RCZ-115: an admin arm
	// ahead of them refused root's dd128/-1 author label and Number()-ed an external id).
	const { globalAdminAllowList } = await import('./filter_records.ts');
	if ((await globalAdminAllowList(scope.principal))?.unrestricted === true) return true;
	if (await tmNotesDenied(scope.principal, sectionTipo)) return false;
	const reference = await frontierRecordReference(sectionTipo, sectionId);
	// THE EXTERNAL-REFERENCE RULE (2026-09-24): a remote record has no LOCAL
	// record, so the record key has nothing to evaluate — projects containment
	// and the dd478 allow-list are properties of matrix rows. The crossing is
	// governed by the COMPONENT key alone (the grant on the component read
	// through it — frontierComponentAllowed, asked by the same surface), exactly
	// as the component_external value itself is. Never Number()-ed: '000012281'
	// would have been scoped as LOCAL record 12281 — an unrelated row's answer.
	if (reference === 'external') return true;
	if (reference === null) return false; // no addressable record — fail closed
	const numeric: number = reference;
	// THROUGH filterLocatorsInScope, not principalCanAccessRecord directly: a
	// crossing arrives as a stored LOCATOR, and that door already carries the two
	// carve-outs a locator needs and a bare record probe does not —
	//   - a locator with no (section_tipo, section_id) identity scopes nothing;
	//   - the ROOT USER locator (dd128/-1) resolves to a LABEL only, and PHP
	//     resolves it for any caller with section permission, so an activity /
	//     "who" chip renders. Record access to it stays blocked by the
	//     assembler's own `section_id > 0`.
	// A frontier that re-derived those would refuse lawful traffic — an export
	// of any authored column would die for every non-admin — which is the defect
	// this class has already produced once in the opposite direction.
	const { filterLocatorsInScope } = await import('./record_scope.ts');
	const kept = await filterLocatorsInScope(
		[{ section_tipo: sectionTipo, section_id: numeric }],
		scope.principal,
		config.usersSectionTipo,
	);
	return kept.length > 0;
}

/**
 * What a crossing's id addresses, for the RECORD key:
 *   a SectionId  a matrix record address (int, or its canonical string form);
 *   'external'   an EXTERNAL REFERENCE — a non-address string on a section that
 *                binds an external service AND owns a component_external
 *                (zenon1 '000012281'): the remote record's own id, verbatim,
 *                with no local row behind it. The read path's law (record
 *                absence + a derived model — relation_core.ts), asked through
 *                the facade's isExternalReferenceSection; NEVER `api_config`
 *                alone, which rsc205 carries as residue over only local rows
 *                (2026-09-24: that shortcut passed 'abc' / '010' there);
 *   null         nothing addressable (padded digits on a local section, a
 *                synthetic token, junk) — the caller fails closed.
 *
 * 'external' says only "no LOCAL record answers here"; a consumer after the
 * frontier must still never Number() the id into one (diffusion's processBatch
 * drops a non-address before any matrix read — resolver.ts).
 */
export async function frontierRecordReference(
	sectionTipo: string,
	sectionId: unknown,
): Promise<SectionId | 'external' | null> {
	const address = canonicalizeStoredSectionId(sectionId);
	if (isSectionId(address)) return address;
	if (typeof address !== 'string' || address === '') return null;
	// facade import (S3-02 boundary-seam rule: core→external goes through external/api/)
	const { isExternalReferenceSection } = await import('../../external/api/index.ts');
	try {
		return (await isExternalReferenceSection(sectionTipo)) ? 'external' : null;
	} catch {
		// swallow:probe unparseable external binding classifies as null and fails closed
		return null;
	}
}

/** One recorded refusal — the operator-facing fact behind a narrowed answer. */
export interface FrontierRefusal {
	readonly surface: FrontierSurface;
	readonly door: string;
	readonly sectionTipo: string;
	readonly componentTipo?: string;
	readonly sectionId?: number | string;
	/** 'component' = no read grant; 'record' = outside the caller's scope. */
	readonly key: 'component' | 'record';
}

/**
 * MAKE THE REFUSAL LOUD (AGENTS.md: never silently narrow scope).
 *
 * Two channels, because they serve two readers:
 *   • a NAMED operator log line (`[frontier] REFUSED …`), which carries the
 *     coordinates — grep-able, and the only place the detail may appear
 *     (`perm.out_of_scope` declares no `details_keys`, so naming a hidden
 *     record's section/id on the wire is not available to it, and inventing
 *     one would be an undeclared wire change);
 *   • a REQUEST-SCOPED record, accumulated on the request context so the
 *     envelope layer can emit `notices:[{code:'perm.out_of_scope'…}]` beside
 *     `ok:true`. The accumulator lives on the ALS-scoped RequestContext object
 *     — one object per request, so it is bleed-safe by construction and needs
 *     no module state.
 *
 * Outside a request scope (a unit harness, timer work) only the log line fires,
 * exactly as `currentRequestId()` degrades to ''. A job-manager job records onto
 * its OWN job context (media/jobs.ts JobRunScope), never onto the request that
 * submitted it — that request's envelope was answered long ago.
 */
export function noteFrontierRefusal(scope: FrontierScope, refusal: FrontierRefusal): void {
	const who = scope.principal === undefined ? 'internal' : `user ${scope.principal.userId}`;
	const context = currentRequestContext();
	if (context !== undefined && !recordRefusalOnce(context, refusal, who)) return;
	console.warn(
		`[frontier] REFUSED ${refusal.surface}/${refusal.door}: ${who} has no ${refusal.key} access to ${refusalWhere(refusal)} — the answer is narrowed, not complete`,
	);
}

/** The refused coordinates for the log line: `section[.component][#id]`. */
function refusalWhere(refusal: FrontierRefusal): string {
	const component = refusal.componentTipo === undefined ? '' : `.${refusal.componentTipo}`;
	const id = refusal.sectionId === undefined ? '' : `#${refusal.sectionId}`;
	return `${refusal.sectionTipo}${component}${id}`;
}

/**
 * Count the refusal on the request and record it ONCE PER REQUEST per distinct
 * refusal (RCZ-091): N filter leaves on one hidden component — or one hidden
 * step component on T hop targets, per leaf — wrote N (N×T) identical log lines
 * and grew the request's array without bound. The fact is the same each time;
 * the first occurrence carries it. True when this occurrence is the first.
 */
function recordRefusalOnce(
	context: NonNullable<ReturnType<typeof currentRequestContext>>,
	refusal: FrontierRefusal,
	who: string,
): boolean {
	if (context.frontierRefusals === undefined) context.frontierRefusals = [];
	const log = refusalLog(context.frontierRefusals);
	log.noted += 1;
	const key = JSON.stringify([
		who,
		refusal.surface,
		refusal.door,
		refusal.sectionTipo,
		refusal.componentTipo ?? null,
		refusal.sectionId ?? null,
		refusal.key,
	]);
	if (log.keys.has(key)) return false;
	log.keys.add(key);
	context.frontierRefusals.push(refusal);
	return true;
}

/**
 * The dedupe state of ONE request's refusal array, carried ON the array (a
 * symbol-keyed, non-enumerable slot): the array is what every derived context
 * already forwards (read_floor asCaller, the staged-config scope, a job's own
 * context), so the state travels with it by construction — no module state, no
 * second field to forward.
 */
const REFUSAL_LOG = Symbol('frontier.refusal_log');
type RefusalLog = { keys: Set<string>; noted: number };
function refusalLog(refusals: FrontierRefusal[]): RefusalLog {
	const holder = refusals as FrontierRefusal[] & { [REFUSAL_LOG]?: RefusalLog };
	let log = holder[REFUSAL_LOG];
	if (log === undefined) {
		log = { keys: new Set(), noted: 0 };
		Object.defineProperty(holder, REFUSAL_LOG, { value: log, enumerable: false });
	}
	return log;
}

/**
 * How many refusals were NOTED in this request, repeats included — the
 * "did this step refuse anything?" probe (before/after), which the deduped
 * array's length can no longer answer.
 */
export function frontierRefusalsNoted(): number {
	const refusals = currentRequestContext()?.frontierRefusals;
	return refusals === undefined ? 0 : refusalLog(refusals).noted;
}

/**
 * The request's recorded refusals, for the envelope layer. Empty when nothing
 * was narrowed — a caller may then omit `notices` entirely.
 */
export function currentFrontierRefusals(): readonly FrontierRefusal[] {
	return currentRequestContext()?.frontierRefusals ?? [];
}

/**
 * The `notices[]` entry a narrowed answer must carry. ONE notice per request
 * however many crossings were refused: the count is itself an existence oracle
 * over records the caller may not see (the same reason
 * `scopeInverseReferenceHits` refuses to report "n hidden").
 *
 * `perm.out_of_scope` — "The record is out of the user scope" — is the registry
 * code that already states this fact; it declares no `details_keys`, so the
 * notice carries none (the log line carries the coordinates).
 */
export function frontierRefusalNotice():
	| { code: 'perm.out_of_scope'; label_key: string; retryable: false }
	| undefined {
	if (currentFrontierRefusals().length === 0) return undefined;
	return {
		code: 'perm.out_of_scope',
		label_key: 'error_perm_out_of_scope',
		retryable: false,
	};
}

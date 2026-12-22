/**
 * Regression gates for the 2026-07-23 security audit
 * (audits/2026-07-23_security/) — the findings whose behavioural proof needs a
 * live profile/relation fixture are pinned HERE as a mix of pure-behaviour
 * assertions and source-invariant scans, so the fix cannot be silently reverted.
 *
 * Behavioural gates that DO have a home in an existing suite live there instead:
 *   - AUTH-05 (per-request maintenance) + API-01 (inherited-key action) →
 *     security_fail_closed.test.ts
 *   - MEDIA-05 (bare/ancestor public quality) → media_protection_tripwire.test.ts
 *   - RAG-01 record-level DoD (denied user gets nothing) → rag_pipeline.test.ts
 *
 * What is scanned here (the per-component / per-record narrowing whose full
 * behavioural proof would need a bespoke partial-grant profile or a cross-project
 * relation fixture): the invariant must be PRESENT in the source. A source scan
 * is a weaker gate than a live exploit, but it is deterministic and credless, and
 * it catches the one regression that matters — the security line being deleted.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rule). Install tipos
// were replaced by their twins from src/core/test_data/test_tld_tipo_map.json; the
// seed-shipped ones (rsc/dd/hierarchy/ontology/lg) have no twin and stay, because they
// ship with every installation.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contributorComponentTipos } from '../../src/ai/rag/retrieval.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { scopeInverseReferenceHits } from '../../src/core/security/record_scope.ts';
import { listSecurityCaches } from '../../src/core/security/security_cache.ts';
import { registeredTests } from '../helpers/regex_census.ts';
import { WRITE_PATH_CORPUS_FLOOR, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

/** Seed-shipped tipo, spelled so the census sees a reference, not a binding. */
const seed = <T extends string, N extends number>(tld: T, id: N): `${T}${N}` => `${tld}${id}`;

// Generic-TLD migration 2026-08-20 (AGENTS.md hard rule). The `rsc`/`oh` tipos this
// gate names are SEED-SHIPPED ontology — they exist on every installation, so they are
// generic already and stay. They are spelled through `seed()` so the census can tell an
// install BINDING from a seed reference, and so the intent is explicit at each site.

/** A global admin no user record carries: the dd478 cache key the hermetic leg primes. */
const UNRESTRICTED_ADMIN_ID = 9_302_301;

const ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

describe('RAG-01: rag:<group> chunks gate at COMPONENT level', () => {
	test('contributorComponentTipos extracts the host-section component tipos from chunk_meta', () => {
		const meta = {
			contributors: [
				{ componentTipo: 'test52', sectionTipos: ['test3'] },
				{ componentTipo: 'test17', sectionTipos: ['test3'] },
			],
		};
		expect(contributorComponentTipos(meta)).toEqual(['test52', 'test17']);
		// Robust to the pre-group / malformed shapes.
		expect(contributorComponentTipos(null)).toEqual([]);
		expect(contributorComponentTipos({})).toEqual([]);
		expect(contributorComponentTipos({ contributors: 'nope' })).toEqual([]);
		expect(contributorComponentTipos({ contributors: [{ sectionTipos: ['x1'] }] })).toEqual([]);
	});

	test('aclGate requires EVERY contributing component and fails closed on empty (source invariant)', () => {
		const src = read('src/ai/rag/retrieval.ts');
		// A group chunk gates via the contributor components, not the bare section.
		expect(src).toContain('contributorComponentTipos(candidate.chunkMeta)');
		// Empty contributor set on a group chunk is anomalous → dropped. RCD-08 moved the
		// rule into chunkGateTipos (null = fail closed; candidateAdmitted returns false on it). The
		// OUTCOME is gated in rag_image_context_acl_native ("RAG-01: a group chunk with no
		// contributors fails closed…" — superuser dropped on {} and contributors: []); this
		// pin only names where the line lives.
		expect(src).toMatch(
			/startsWith\(RAG_GROUP_PREFIX\)\)\s*\{\s*return contributors\.length > 0 \? contributors : null;/,
		);
		expect(src).toMatch(/if \(gateTipos === null\) return false;/);
		// Section read grant is still required beside the components.
		expect(src).toContain('[candidate.sectionTipo, ...gateTipos]');
	});
});

describe('AUTHZ-05: inverse-reference scan is principal-scoped at the user-facing doors', () => {
	test('scopeInverseReferenceHits leaves a global admin unscoped (no accidental over-filter)', async () => {
		// HERMETIC (this file runs with no database): the admin arm asks the admin's
		// own dd478 allow-list (RCY-163, filter_records globalAdminAllowList), a
		// database read. The list is INJECTED through the cache's public door — an
		// EMPTY list (unrestricted, what an admin without a dd478 datum holds) primed
		// under a user id no record carries, dropped in `finally`: no module mock,
		// nothing left for another file. The restricted-admin outcome (a list binds
		// every door) is admin_allow_list_doors_native.
		const admin: Principal = {
			userId: UNRESTRICTED_ADMIN_ID,
			isGlobalAdmin: true,
			isDeveloper: true,
		};
		const filterRecords = listSecurityCaches().find((cache) => cache.name === 'filter_records');
		expect(
			filterRecords,
			'the dd478 allow-list cache must still be a registered security cache',
		).toBeDefined();
		clearUserFilterRecordsCache(UNRESTRICTED_ADMIN_ID);
		try {
			await filterRecords?.read(UNRESTRICTED_ADMIN_ID, async () => new Map());
			expect(
				filterRecords?.peek(UNRESTRICTED_ADMIN_ID),
				'the injected list must be the one read',
			).toEqual(new Map());
			const hits = [
				{ section_tipo: 'test6813', section_id: 5 },
				{ section_tipo: seed('rsc', 170), section_id: 9 },
			];
			expect(await scopeInverseReferenceHits(hits, admin)).toEqual(hits);
		} finally {
			clearUserFilterRecordsCache(UNRESTRICTED_ADMIN_ID);
		}
	});

	test('the relation-list panel + its paginator count thread the caller principal (source invariant)', () => {
		// The scan primitive stays principal-free (shared by system paths); the
		// USER-FACING doors scope its output.
		const recordScope = read('src/core/security/record_scope.ts');
		expect(recordScope).toContain('export async function scopeInverseReferenceHits');
		// The non-admin branch checks BOTH the section read grant and the projects filter.
		expect(recordScope).toContain('getPermissions(principal, hit.section_tipo, hit.section_tipo)');
		// The projects half — pinned as the SHARED PREDICATE, not as a call
		// spelling. The old pin was the literal `isRecordInScope(hit.section_tipo,
		// hit.section_id, principal)`, which said nothing about the rule and broke
		// the day the door stopped asking per hit (PERF-01: one statement per
		// section-chunk instead of one per candidate). What must hold is the
		// invariant the module's own docblock states — the boundary is decided in
		// ONE place — so that is what is measured: exactly one buildSearchSql call
		// site in this file, inside one helper, and BOTH doors (the single-record
		// one and the hit-list one) route through that helper.
		const predicateSites = recordScope.match(/buildSearchSql\(/g) ?? [];
		expect(
			predicateSites,
			'record_scope.ts must state the scope predicate exactly once: 0 = the projects leg left the module, >1 = a second ACL free to drift from the list path',
		).toHaveLength(1);
		const beforePredicate = recordScope.slice(0, recordScope.indexOf('buildSearchSql('));
		const enclosing = [...beforePredicate.matchAll(/function (\w+)\(/g)].pop();
		const predicateName = enclosing?.[1];
		expect(predicateName, 'the buildSearchSql call must sit inside a named function').toBeDefined();
		/** A top-level function body: from its declaration to the next column-0 `}`. */
		const bodyOf = (name: string): string => {
			// No trailing `(`: a generic door declares its type parameter first.
			const start = recordScope.indexOf(`function ${name}`);
			expect(start, `record_scope.ts must still declare ${name}`).toBeGreaterThan(-1);
			const end = recordScope.indexOf('\n}', start);
			return recordScope.slice(start, end === -1 ? undefined : end);
		};
		expect(
			bodyOf('isRecordInScope'),
			'the single-record door must ask the one predicate',
		).toContain(`${predicateName}(`);
		expect(
			bodyOf('scopeInverseReferenceHits'),
			'the hit-list door must ask the SAME predicate — a private copy of the projects rule is the drift this module refuses',
		).toContain(`${predicateName}(`);

		// The panel data path passes the principal into buildRelationList.
		const readFacade = read('src/core/section/read_facade.ts');
		expect(readFacade).toMatch(/buildRelationList\([\s\S]*?principal,[\s\S]*?\)/);

		// The mode='related' count is the related search's own SCOPED question
		// (D1): countInverseReferences with the caller's rowScopeFor, for every
		// principal (the predicate leaves a global admin unscoped). The outcome —
		// count == paged walk == probe, bounded — is related_scope_equivalence_native.
		const coreApi = read('src/core/api/handlers/dd_core_api/count.ts');
		expect(coreApi).toMatch(
			/countInverseReferences\(locators[\s\S]{0,160}scope: rowScopeFor\(principal\)/,
		);
		expect(coreApi).not.toContain('findInverseReferences(');
	});

	/**
	 * THE DOOR REGISTRY — and why it is DISCOVERED, not listed.
	 *
	 * The two assertions above name two doors by hand, and a hand-list of security
	 * doors rots silently. It already did, twice: `tool_posterframe` was wired in by
	 * the 2026-07-28 TOOLS-08 pass calling itself "the THIRD door", and the thesaurus
	 * indexation grid was found in the 2026-08 test6813 beta audit (§5.4) re-implementing
	 * the rule privately with the PROJECTS half alone. Neither ever appeared here.
	 * A registry that a new door does not have to join is not a registry.
	 *
	 * So this test ENUMERATES the callers instead: every hand-written module under
	 * src/ and tools/ that reaches for the unscoped inverse scan
	 * (`findInverseReferences` / `findInverseReferenceLocators`, and — D1,
	 * 2026-10-21 — its count and past-the-page probe, `countInverseReferences` /
	 * `anyInverseReferencePast`, which answer existence too) must be classified
	 * below, and a caller that is not classified FAILS — loudly, with the path, so
	 * the author has to answer "is this a user-facing door?" before it lands.
	 *
	 * The three kinds, and what each one CLAIMS:
	 *   'door'   — reached with a REQUEST principal and emits the hits (their
	 *              existence, labels, counts or content) back to that caller.
	 *              ⇒ the source MUST call scopeInverseReferenceHits / scopeRecordHits,
	 *              or a SET-SHAPED twin that asks the question in SQL —
	 *              anyRowInScope, or rowScopeFor handed to the sink's `scope`
	 *              (D1: the related count, page and probe); their record-by-record
	 *              equality with the hit-list door is an outcome leg of
	 *              client_page_doors_native, and count == walk == probe is
	 *              related_scope_equivalence_native.
	 *              A door whose hits are not a list but a FILTER LEAF ANDed into the
	 *              principal's own scoped search (the outer assembler's read gate +
	 *              buildRowsInScopeSql decide every row) has no scope call to spell:
	 *              it names `scopedBy` instead — an outcome gate and the titles of its
	 *              per-principal legs (window == panel per persona), each of which must
	 *              be a REGISTERED test there (by AST, regex_census registeredTests)
	 *              that calls `expect` and hands a named principal to a call
	 *              (scopedByProblems).
	 *   'system' — no request principal in the path, or the walk must see EVERY
	 *              reference to be correct (integrity rewrites, propagation).
	 *              ⇒ the source MUST NOT scope; the reason is recorded.
	 *   'open'   — an emission path that has NOT been reviewed as a door by the
	 *              AUTHZ-05 passes. This is an honest "unknown", NOT a safety
	 *              claim, and it must name where it is being tracked (`raised`).
	 *              Zero is the target; the gate keeps the count visible instead of
	 *              letting an unreviewed path pass as if it had been cleared.
	 */
	const SCOPE_CALL =
		/scope(InverseReferenceHits|RecordHits)\s*\(|anyRowInScope\s*\(|rowScopeFor\s*\(/;
	/** The sink's question names: the scan, its count, its past-the-page probe. */
	const INVERSE_SCAN_NAME = /(find|count|any)InverseReference/;

	type DoorKind = 'door' | 'system' | 'open';
	/**
	 * A door scoped by the OUTER search: its outcome gate, the per-principal legs
	 * there, and the principal bindings a leg must hand to a call (`panelAs(editor)`,
	 * `{ principal: editor }`) — a leg that names no principal or asserts nothing
	 * proves no scoping.
	 */
	interface ScopedBy {
		gate: string;
		legs: readonly string[];
		principals: readonly string[];
	}
	interface DoorEntry {
		kind: DoorKind;
		why: string;
		/** A 'door' scoped by the OUTER search, proven by these registered outcome legs. */
		scopedBy?: ScopedBy;
		/** Required for 'open': where the unreviewed path is tracked. */
		raised?: string;
	}

	const INVERSE_SCAN_CALLERS: Record<string, DoorEntry> = {
		// ── the scan itself + the one implementation of the rule ────────────────
		'src/core/search/search_related.ts': {
			kind: 'system',
			why: 'the primitive: unscoped by design, principal-free, shared by every path below',
		},
		'src/core/security/record_scope.ts': {
			kind: 'system',
			why: 'the boundary itself (scopeInverseReferenceHits, scopedRows / rowScopeFor); names the scan in prose only',
		},

		// ── user-facing doors: must scope ───────────────────────────────────────
		'src/core/resolve/relation_list.ts': {
			kind: 'door',
			why: 'the relation-list panel: emits the owning records of a host record',
		},
		'src/core/resolve/related_sections.ts': {
			kind: 'door',
			why: 'the related-sections tab: emits which sections reference the host record',
		},
		'src/core/api/handlers/dd_core_api/count.ts': {
			kind: 'door',
			why: "mode='related' paginator (the count action): the total is an existence count — countInverseReferences scoped by rowScopeFor (D1)",
		},
		'src/core/components/component_inverse/emit.ts': {
			kind: 'door',
			why: "component_inverse's emitted backlinks (tool_cataloging's 'used' marker, the component's list/edit views): the owners of a host record go back to the requester, so they are scoped by scopeInverseReferenceHits",
		},
		'src/core/section/indexation_grid.ts': {
			kind: 'door',
			why: 'the thesaurus indexation grid (2026-08 test6813 beta §5.4); the read-grant half of its scoping diverges from PHP — WC-2026-08-09-indexation-grid-read-grant-scope',
		},
		'src/core/section/read_facade.ts': {
			kind: 'door',
			why: "the 'defaulted' search.page_clamped probe of get_relation_list / related_search (READ-4): whether ANY record past the page is the caller's decides a notice the caller sees, so the probe (anyInverseReferencePast) is asked of the caller's SCOPED set through rowScopeFor (D1) — an unscoped probe is an existence/count oracle",
		},
		'src/core/search/builders/builder_references.ts': {
			kind: 'door',
			why: "the `references` filter leaf (relation_list's open-related-records window, WC-2026-12-05-search-references-leaf): the owner question embedded as a T filter; owners reach the caller as T rows, so they are scoped by T's own search (read gate + buildRowsInScopeSql) and the target sections by the panel's host gate (perm.denied)",
			scopedBy: {
				gate: 'test/unit/search_references_leaf_native.test.ts',
				legs: [
					'editor: window == panel — the out-of-project owner in neither, the hidden-component owner in both',
					'admin: window == panel (every owner)',
					'editor: no read on the target section → perm.denied (the panel host gate)',
				],
				principals: ['editor', 'admin'],
			},
		},
		'tools/tool_posterframe/server/index.ts': {
			kind: 'door',
			why: 'get_ar_identifying_image: descriptors of the records referencing the target (TOOLS-08, 2026-07-28 audit)',
		},

		// NOT LISTED, and deliberately: src/core/search/builders/builder_relation_index.ts
		// was a 'system' row here while it materialised the dd96 inverse scan in
		// JS. It no longer calls the scan at all — it emits ONE uncorrelated
		// semi-join over matrix_relation_index (audit PERF-05) — so a row for it
		// would be exactly the stale entry the census below refuses. The predicate
		// is still unscoped by design; that reasoning now lives in the builder's
		// own header, where the code is.
		// ── system paths: must NOT scope ────────────────────────────────────────
		'src/core/section/record/delete_record.ts': {
			kind: 'system',
			why: 'integrity rewrite: EVERY referencing record must be cleaned, or the delete leaves dangling locators behind for the references the actor could not see',
		},
		'src/core/section/record/external_laws/inverse_search.ts': {
			kind: 'system',
			why: 'the inverse-reference law (moved out of observers.ts 2026-10-30; propagation runs under the system identity): a mirror computed for one actor would be truncated to that actor’s grants and stored for everyone',
		},
		'src/core/section/record/external_laws/resolvers.ts': {
			kind: 'system',
			why: 'observer TARGET resolution (inverse resolver through the law pointer): which records hold the mirror is an integrity question, never scoped to the saving actor',
		},
		'src/diffusion/resolve/resolver.ts': {
			kind: 'system',
			why: 'diffusion publishes with no request principal; its own gate is the publication config, not the operator’s grants',
		},
		'src/core/relations/children.ts': {
			kind: 'system',
			why: 'same-section descendants of an already-resolved host record; also driven by principal-free paths (tree build, diffusion), and dropping an intermediate would orphan its subtree rather than hide it',
		},
		'tools/tool_time_machine/server/bulk_revert_records.ts': {
			kind: 'system',
			why: 'the bulk revert’s D2 safety check (isReferenced, inside the delete’s transaction): a born record is deleted only when NOTHING links to it — a link the reverting operator cannot see still makes the delete unsafe, so the check must see every one; the hits never leave the check (only the yes/no decides keep-or-delete)',
		},
		'src/core/relations/descendant_walk.ts': {
			kind: 'system',
			why: 'the PERF-6 subtree edge fetch: the children engine’s inverse walk in ONE recursive statement over matrix_relation_index (it names the scan it replaces); principal-free for the same reason as children.ts — dropping an intermediate would orphan its subtree rather than hide it',
		},
		'src/core/relations/related.ts': {
			kind: 'system',
			why: 'component_relation_related’s same-section back-reference graph (PHP get_references): principal-free by signature, and the traversal is a closure whose result changes shape if nodes are removed mid-walk',
		},

		// ── not yet reviewed as a door ──────────────────────────────────────────
		'src/core/ts_object/ts_object.ts': {
			kind: 'open',
			why: 'the thesaurus node’s indexation count (getCountDataGroupBy → countInverseReferences, groupBy section_tipo): a per-section TOTAL of the records pointing at the term, emitted to whoever browses the tree, with no principal in the path. The sink now takes a scope (D1) — whether this count is a door that must pass rowScopeFor has not been reviewed.',
			raised: 'W5 lane 1 (D1 census widening, 2026-10-22) — integrator request',
		},
		'src/core/relations/models/relation_index.ts': {
			kind: 'open',
			why: 'emits the records POINTING AT the host, across config.targetSections, plus their related_list child components — the same shape as the indexation grid, with no principal anywhere in the path. Whether the upstream component gate (read_facade ddoIsAuthorized) is sufficient here has not been established by either AUTHZ-05 pass.',
			raised: 'WS-G1 handoff, 2026-08-09 remediation wave (audits/2026-08_oh1_beta)',
		},
		'src/core/relations/locator_source.ts': {
			// DOOR-SHAPED WITH A NAMED OWNER EXEMPTION — the registry has no such
			// class, so the row is 'open' and the exemption + gaps are spelled out.
			kind: 'open',
			why: "THE locator source (T0-9): the COMPUTED component_relation_index set (the inverse scan, FULL set). Door-shaped: request principals reach it (the edit form through models/relation_index.ts, the interactive flat reader — relation_list.ts panel, related_sections.ts, related.ts labels — and the export walk) and its hits go back to them. Yet the SET is deliberately NOT scoped — OWNER EXEMPTION WC-2026-11-11-relation-index-related-list-context (T0-9 D6 re-decided 2026-11-11): every reader gets every pointing locator, exactly the edit form's entries/total, because 'nobody points at it' is a delete decision and a hidden pointer would make it wrong. Content is withheld per pointing SECTION (pointingSectionReadable, this file: address only, columns blank — config_children.ts) and each implicit column per call (STEP 5: implicit.ts filterAuthorizedRelated / the export frontier); the export's T0-1 frontier crosses each pointer on top. REMAINING GAPS (why 'open', not cleared): (1) the ADDRESS (section name + section_id) of EVERY pointer — also outside the requester's projects — is disclosed by the exemption; (2) the content predicate is the SECTION grant, not the RECORD scope: a pointer in a readable section but another project shows its columns (the edit form's rule, kept identical); (3) no SCOPE_CALL can prove the exemption — its outcome legs are tool_export_value_relation_native D6 and relation_list_panel_scope_native A1.",
			raised:
				'T0-9 fix round A (2026-11-11): owner exemption WC-2026-11-11-relation-index-related-list-context; the per-record gap (2) is tracked with the models/relation_index.ts open row (WS-G1 handoff, audits/2026-08_oh1_beta)',
		},
	};

	test('every caller of the unscoped inverse scan is classified (door registry)', () => {
		// The corpus is the shared write-path lister (src/ + tools/ + scripts/) —
		// the roots are registered in census_derivation_tripwire, not chosen here.
		const corpus = writePathSourceFiles();
		expect(corpus.length).toBeGreaterThan(WRITE_PATH_CORPUS_FLOOR);
		const found = new Set<string>();
		for (const path of corpus) {
			if (INVERSE_SCAN_NAME.test(read(path))) found.add(path);
		}
		// The registry is the walk's own result, floored: an emptied corpus finds
		// no caller and would otherwise pass with every entry 'stale'.
		expect(found.size).toBeGreaterThan(10);

		const unclassified = [...found].filter((p) => INVERSE_SCAN_CALLERS[p] === undefined).sort();
		expect(
			unclassified,
			`NEW caller(s) of the unscoped inverse scan. Classify each in INVERSE_SCAN_CALLERS: 'door' (a request principal reaches it and the hits go back to that caller ⇒ scope through scopeInverseReferenceHits) or 'system' (principal-free / integrity walk ⇒ say why it must see everything).`,
		).toEqual([]);

		const stale = Object.keys(INVERSE_SCAN_CALLERS)
			.filter((p) => !found.has(p))
			.sort();
		expect(stale, 'registry entries for files that no longer use the inverse scan').toEqual([]);
	});

	test('an outcome leg counts only when REGISTERED on a live path (DB_READY is the one admitted guard)', () => {
		const planted = [
			"import { DB_READY } from '../helpers/db_ready.ts';",
			"describe.if(DB_READY)('d', () => { test('db leg', () => {}); });",
			"describe.if(OTHER)('d', () => { test('other guard', () => {}); });",
			"describe.skip('d', () => { test('skipped', () => {}); });",
			"test.if(DB_READY)('db test', () => {});",
			"// test('commented', () => {});",
		].join('\n');
		expect(registeredTests(planted, { dbReady: true }).map((t) => t.title)).toEqual([
			'db leg',
			'db test',
		]);
		expect(registeredTests(planted).map((t) => t.title)).toEqual([]);
	});

	/**
	 * What is wrong with a `scopedBy` proof against the gate's text: fewer than two
	 * legs; a leg not REGISTERED on a live path (DB_READY, imported from
	 * test/helpers/db_ready.ts and never re-bound, is the one admitted guard); a leg
	 * whose body calls no `expect` or hands none of `principals` to any call.
	 * HONEST LIMIT: it proves the leg asks as a principal and asserts — not WHAT it
	 * asserts; that is the outcome gate's own review.
	 */
	function scopedByProblems(scopedBy: ScopedBy, gateText: string): string[] {
		if (scopedBy.legs.length < 2 || scopedBy.principals.length === 0)
			return ['names fewer than 2 legs or no principal'];
		const legs = new Map(registeredTests(gateText, { dbReady: true }).map((t) => [t.title, t]));
		return scopedBy.legs.flatMap((title) => {
			const leg = legs.get(title);
			if (leg === undefined) return [`'${title}': not a registered test`];
			if (!leg.callees.includes('expect')) return [`'${title}': asserts nothing`];
			if (!scopedBy.principals.some((name) => leg.argumentNames.includes(name)))
				return [`'${title}': hands no principal (${scopedBy.principals.join('/')}) to a call`];
			return [];
		});
	}

	test('a scopedBy proof is red for a gutted, principal-free, unregistered or shadowed-guard leg', () => {
		const head = "import { DB_READY } from '../helpers/db_ready.ts';\n";
		const legs = (body: string) =>
			`${head}describe.if(DB_READY)('p', () => {\n` +
			`test('a', async () => { ${body} });\n` +
			"test('b', async () => { expect(await panelAs(admin)).toEqual([]); });\n});";
		const scopedBy = { gate: 'planted', legs: ['a', 'b'], principals: ['editor', 'admin'] };
		const honest = 'expect(await windowRows(T, f, { principal: editor })).toEqual([]);';
		expect(scopedByProblems(scopedBy, legs(honest))).toEqual([]);
		expect(scopedByProblems(scopedBy, legs(''))).toEqual(["'a': asserts nothing"]);
		expect(scopedByProblems(scopedBy, legs('expect(await windowRows(T, f)).toEqual([]);'))).toEqual(
			["'a': hands no principal (editor/admin) to a call"],
		);
		const shadowed = legs(honest).replace(head, `${head}const DB_READY = false;\n`);
		expect(scopedByProblems(scopedBy, shadowed)).toEqual([
			"'a': not a registered test",
			"'b': not a registered test",
		]);
		// a shadow in ANY scope, through ANY binding pattern, unbinds the guard
		for (const shadow of [
			'const { DB_READY } = flags;',
			'const [DB_READY] = flags;',
			'const { ready: DB_READY = false } = flags;',
			'const [...DB_READY] = flags;',
			'const { ...DB_READY } = flags;',
			'function f(DB_READY = false) { return DB_READY; }',
			'function g(...DB_READY) { return DB_READY; }',
			'const h = ({ DB_READY }) => DB_READY;',
			'try { x(); } catch (DB_READY) { y(); }',
			'try { x(); } catch ({ DB_READY }) { y(); }',
			'const C = class DB_READY {};',
			'class K { constructor(private DB_READY: boolean) {} }',
		])
			expect(
				scopedByProblems(scopedBy, legs(honest).replace(head, `${head}{ ${shadow} }\n`)),
				shadow,
			).toHaveLength(2);
		const unimported = legs(honest).replace(head, '');
		expect(scopedByProblems(scopedBy, unimported)).toHaveLength(2);
		expect(scopedByProblems({ ...scopedBy, legs: ['a'] }, legs(honest))).toHaveLength(1);
	});

	test('every registered DOOR scopes, and every SYSTEM path is unscoped on purpose', () => {
		for (const [path, entry] of Object.entries(INVERSE_SCAN_CALLERS)) {
			const src = read(path);
			if (entry.kind === 'door' && entry.scopedBy !== undefined) {
				// scoped by the outer search: every named per-principal leg must be a
				// REGISTERED test of the outcome gate that asserts as a principal
				expect(
					scopedByProblems(entry.scopedBy, read(entry.scopedBy.gate)),
					`${path}: scopedBy proof in ${entry.scopedBy.gate}`,
				).toEqual([]);
			} else if (entry.kind === 'door') {
				expect(SCOPE_CALL.test(src), `${path} is a registered AUTHZ-05 door and must scope`).toBe(
					true,
				);
			}
			// A reason is mandatory in every direction: the registry is only worth
			// as much as the sentence that says why the row is what it is.
			expect(entry.why.length, `${path} needs a reason`).toBeGreaterThan(30);
			if (entry.kind === 'open') {
				expect(entry.raised ?? '', `${path} is 'open' and must name where it is tracked`).not.toBe(
					'',
				);
			}
		}
		// record_scope.ts is the only 'system' entry allowed to contain the call —
		// it IS the call. A system path that started scoping is a door in disguise.
		for (const [path, entry] of Object.entries(INVERSE_SCAN_CALLERS)) {
			if (entry.kind !== 'system' || path === 'src/core/security/record_scope.ts') continue;
			expect(SCOPE_CALL.test(read(path)), `${path} is registered 'system' but scopes`).toBe(false);
		}
	});
});

describe('AUTHZ-04: single-session policy is wired into login (opt-in)', () => {
	test('login evicts other sessions when DEDALO_SINGLE_SESSION is on (source invariant)', () => {
		const auth = read('src/core/security/auth.ts');
		// The flag gates the eviction, and it keeps the token just minted.
		//
		// endUserSessions, not destroyUserSessions, since 2026-08-24: an evicted session
		// must lose its MEDIA marker too. Evicting the token while leaving the stolen
		// media cookie working is precisely the window this policy exists to close, and
		// the media credential used to be install-global and unrevokable — so the
		// distinction is the fix, not a rename.
		expect(auth).toMatch(/config\.features\.singleSession[\s\S]{0,400}endUserSessions/);
		expect(auth).toContain('endUserSessions(user.section_id, sessionToken)');
		// And the bare destroy must not come back: it would silently drop the media half.
		expect(auth).not.toMatch(/^\s*destroyUserSessions\(/m);
		// The config key is read into config.features.
		const cfg = read('src/config/config.ts');
		expect(cfg).toContain("singleSession: readString('DEDALO_SINGLE_SESSION') === 'true'");
	});
});

describe('AUTHZ-06: component_filter project datalist is narrowed per user', () => {
	// The per-user NARROWING itself is held by two outcome gates on the suite DB,
	// not here: filter_projects_scope_native (non-admin = exactly its dd170 set,
	// admin = the catalog, the datalist door, unanchored = []) and
	// filter_projects_membership_native (a membership change is followed). Both
	// are held by their registration: rows in engineering/TRIPWIRES.md and
	// scripts/verify.ts TRIPWIRES (ci_workflow_tripwire keeps the two equal and
	// every listed file on disk). A pointer that greps their test titles here
	// would be a spelling pin, red on a rename, green on a gutted leg.

	test('the component get_data facade self-gates at the component level (defense-in-depth)', () => {
		// Belt-and-braces with the handler's Gate A: the get_data facade must not
		// emit a component's data/datalist for a caller who holds level 0 on it,
		// independent of any upstream gate (esp. the synthetic search_<n> path).
		const readFacade = read('src/core/section/read_facade.ts');
		// Record-scoped since 2026-10-24 (tool_user_admin's dd128 own-record rules):
		// the same component grant, judged with the addressed record in hand.
		// Since T0-4 (2026-11-10) the facade asks write_door's sourceComponentLevel,
		// which binds a FIXED dataframe slot (dd560) by its main and answers every
		// other source with the same record-scoped component grant — DRIVEN by
		// subdatum_own_level_{iri,ported}_native (real principals, real door).
		// Since 2026-12-07 (WC-2026-12-07-search-element-grant) it asks
		// directReadSourceLevel — the SAME function Gate A asks — which answers
		// sourceComponentLevel FIRST and only raises a recordless search field
		// build to the search panel's family grant (never lower than strict).
		// DRIVEN by search_element_grant_native.
		expect(readFacade).toMatch(
			/directReadSourceLevel\(\s*principal,\s*source as [^,]+,\s*'read\.get_data',?\s*\)/,
		);
		expect(read('src/core/security/search_element_grant.ts')).toMatch(
			/const strict = await sourceComponentLevel\(principal, source, door\);\s*if \(strict >= 1 \|\|/,
		);
		expect(readFacade).toMatch(/if \(level < 1\) \{\s*return emptyShell\(\);/);
	});
});

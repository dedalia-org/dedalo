/**
 * E1 — A RULE GRANT ADMITS ONLY THE GRANTING SECTION'S OWN ELEMENTS
 * (owner ruling 2026-12-11; RCY-011 / RCX-003 / RCX-004 / RCX-228;
 * security/permissions.ts containedRule).
 *
 * THE CLASS: every RULE grant is a grant ON A SECTION — dd1324 the tools
 * register (read), dd655 the editing preset (edit), a public-list section's
 * values (read), rsc832 the TM notes (admin read) — and each answered for ANY
 * tipo paired with that section: getPermissions(anyUser, 'dd655', T) = 2 for
 * every T. A door judging a client's (section, tipo) PAIR at that level — the
 * search-family grant, a datalist, get_element_context — served T's data.
 *
 * THE MATRIX IS DERIVED, NOT LISTED: the rule-granted sections are found by
 * OUTCOME (every ontology section whose own grant, for a persona holding NO
 * profile grant, answers level ≥ 1 with basis 'rule'), so a rule added later
 * is judged here the day it lands. Each one × {itself, an own component, a
 * section-info component, a component of ANOTHER rule-granted section, a
 * component of a non-rule section} → the expected level.
 *
 * THE FAMILY LEG (RCY-011 proper): the search-family grant counts a member's
 * grant only when the PROFILE answered it — dd1324 (virtual of dd73, rule
 * read) never makes dd73's components searchable, and a rule section paired
 * with a foreign tipo is refused at the dispatch door.
 *
 * THE MENU LEG: read with source.model 'menu' builds its context at the
 * menu's fixed level 2 — only for a node whose model IS 'menu'.
 *
 * THE REVIEW LEGS (C2 review): what a section-keyed derivation cannot see —
 * an ALIAS (scratch zzrga nodes) is contained on both sides whichever path
 * judged the rule (dd655 before the hop, a public-list section after it), and
 * the dd1596 inverse-relations wildcard holds only on a SECTION.
 *
 * Mutants (each must go red): containedRule returns the grant unconditionally;
 * search_element_grant grantedLevel ignores the basis; readMenu drops the
 * model check; the alias hop returns the target's rule uncontained; an alias's
 * target is not contained; the wildcard returns RULE_READ; section-info
 * admitted on a non-section parent.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	getModelByTipo,
	getSectionRealTipo,
	listSectionNodes,
} from '../../src/core/ontology/resolver.ts';
import {
	getPermissionGrant,
	isSectionInfoElement,
	type Principal,
	SECTION_INFO_GROUP_TIPO,
} from '../../src/core/security/permissions.ts';
import {
	directReadSourceLevel,
	searchElementGrant,
} from '../../src/core/security/search_element_grant.ts';
import { createSession, getSession, type Session } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	clearFrontierIdentityCaches,
	exportFrontierIdentity,
} from '../helpers/export_frontier_identity.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

/** The two rules the matrix MUST find — a derivation missing them is vacuous. */
const TOOLS_REGISTER = 'dd1324';
const EDITING_PRESET = 'dd655';
/** A component of a section no rule grants (users: dd132 the login). */
const NON_RULE_FOREIGN = 'dd132';
/** dd1324's real section — not rule-granted, so the family leg can see a rule member leak. */
const TOOLS_SECTION = 'dd73';

/**
 * NAMED EXEMPTIONS — rules that are NOT a grant on a section but a per-TIPO
 * judgement, so E1's containment does not describe them. Each must still be
 * DERIVED (a stale exemption is red), and each answers by its own law.
 */
const TIPO_JUDGED_RULES: Readonly<Record<string, string>> = {
	// The Time Machine floor (permissions.ts timeMachineReadFloor) judges the
	// TIPO against the caller section of the whole request (§7.4 pair); the
	// tipo IS the column replayed, so "own elements" has no meaning for dd15.
	// OPEN (owner question, C2 report): a global admin's floor answers 1 for ANY
	// tipo — a dd15 read outside sqo.mode 'tm' opens no scope and still replays
	// the subject's columns, so it cannot be contained to the scoped section
	// without breaking admin TM views; the search family refuses a rule basis.
	dd15: 'timeMachineReadFloor: a per-tipo judgement, not a section grant',
};

const identity = exportFrontierIdentity('rule_grant_matrix', 938800);
const sessions = new Map<number, Session>();

interface RuleSection {
	sectionTipo: string;
	level: number;
	/** An own component (ontology descendant of the REAL section), or null. */
	ownComponent: string | null;
}

/** The first component under `sectionTipo`'s REAL section, not crossing a nested section. */
async function ownComponentOf(sectionTipo: string): Promise<string | null> {
	const real = await getSectionRealTipo(sectionTipo);
	const rows = (await sql`
		WITH RECURSIVE walk AS (
			SELECT tipo, model FROM dd_ontology WHERE parent = ${real}
			UNION ALL
			SELECT d.tipo, d.model FROM dd_ontology d
			JOIN walk w ON d.parent = w.tipo
			WHERE w.model IS DISTINCT FROM 'section'
		)
		SELECT tipo FROM walk WHERE model LIKE 'component_%' ORDER BY tipo LIMIT 1
	`) as { tipo: string }[];
	return rows[0]?.tipo ?? null;
}

/** Every section the persona holds by RULE alone — derived from the decision itself. */
async function deriveRuleSections(principal: Principal): Promise<RuleSection[]> {
	const found: RuleSection[] = [];
	for (const { tipo } of await listSectionNodes()) {
		const grant = await getPermissionGrant(principal, tipo, tipo);
		if (grant.basis !== 'rule' || grant.level < 1) continue;
		if (tipo in TIPO_JUDGED_RULES) {
			exemptionsReached.add(tipo);
			continue;
		}
		found.push({ sectionTipo: tipo, level: grant.level, ownComponent: await ownComponentOf(tipo) });
	}
	return found;
}

/** One section-info component (a dd196 child) — every section's info element. */
async function sectionInfoComponent(): Promise<string> {
	const rows = (await sql`
		SELECT tipo FROM dd_ontology
		WHERE parent = ${SECTION_INFO_GROUP_TIPO} AND model LIKE 'component_%'
		ORDER BY tipo LIMIT 1
	`) as { tipo: string }[];
	const tipo = rows[0]?.tipo;
	if (tipo === undefined) throw new Error('no dd196 component — the section-info leg is vacuous');
	return tipo;
}

function contextFor(principal: Principal): ApiRequestContext {
	const session = sessions.get(principal.userId) as Session;
	return {
		requestId: crypto.randomUUID(),
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session.csrfToken,
		principal,
	} as ApiRequestContext;
}

/** The search panel's build of one field (search.js get_component_instance). */
function searchFieldRqo(sectionTipo: string, tipo: string): Rqo {
	return {
		action: 'read',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: {
			typo: 'source',
			type: 'component',
			action: 'get_data',
			model: 'component_input_text',
			tipo,
			section_tipo: sectionTipo,
			section_id: 'search_1',
			mode: 'search',
			lang: 'lg-eng',
		},
	} as unknown as Rqo;
}

async function dispatchCode(rqo: Rqo, principal: Principal): Promise<string | null> {
	const result = await dispatchRqo(rqo, contextFor(principal));
	return (result.body as { error?: { code?: string } }).error?.code ?? null;
}

let infoComponent = '';
const exemptionsReached = new Set<string>();
const derived = new Map<number, RuleSection[]>();

beforeAll(async () => {
	await assertTestDatabase('rule_grant_matrix_native');
	// No profile grant at all: every level ≥ 1 the persona holds is a RULE.
	await identity.install([], []);
	for (const [principal, name] of [
		[identity.scoped, 'rule_grant_matrix_scoped'],
		[identity.admin, 'rule_grant_matrix_admin'],
	] as const) {
		const token = createSession(principal.userId, name, principal.isGlobalAdmin);
		sessions.set(principal.userId, getSession(token) as Session);
	}
	clearFrontierIdentityCaches();
	infoComponent = await sectionInfoComponent();
	for (const principal of [identity.scoped, identity.admin]) {
		derived.set(principal.userId, await deriveRuleSections(principal));
	}
});

afterAll(async () => {
	await identity.remove(true);
});

const personas = () =>
	[
		['non-admin', identity.scoped],
		['non-root global admin', identity.admin],
	] as const;

describe('the derivation is not vacuous', () => {
	test('every named exemption is still derived (a stale exemption is red)', () => {
		expect([...exemptionsReached].sort()).toEqual(Object.keys(TIPO_JUDGED_RULES).sort());
	});

	test('both personas hold the tools register, the editing preset and ≥ 1 public-list section by rule', () => {
		for (const [, principal] of personas()) {
			const sections = derived.get(principal.userId) ?? [];
			const tipos = sections.map((entry) => entry.sectionTipo);
			expect(tipos).toContain(TOOLS_REGISTER);
			expect(tipos).toContain(EDITING_PRESET);
			// dd1324 + dd655 + at least one public-list value section.
			expect(sections.length).toBeGreaterThanOrEqual(3);
			// The non-rule foreign component's section is never rule-granted.
			expect(tipos).not.toContain('dd128');
			// Enough own-component legs to judge the class, not one instance.
			expect(sections.filter((entry) => entry.ownComponent !== null).length).toBeGreaterThanOrEqual(
				3,
			);
		}
	});
});

describe('every rule-granted section × element → level', () => {
	for (const [label, pick] of [
		['non-admin', () => identity.scoped],
		['non-root global admin', () => identity.admin],
	] as const) {
		test(`${label}: itself and its own component at the rule level`, async () => {
			const principal = pick();
			let judged = 0;
			for (const entry of derived.get(principal.userId) ?? []) {
				const self = await getPermissionGrant(principal, entry.sectionTipo, entry.sectionTipo);
				expect([entry.sectionTipo, self.level]).toEqual([entry.sectionTipo, entry.level]);
				if (entry.ownComponent === null) continue;
				const own = await getPermissionGrant(principal, entry.sectionTipo, entry.ownComponent);
				expect([entry.sectionTipo, entry.ownComponent, own.level, own.basis]).toEqual([
					entry.sectionTipo,
					entry.ownComponent,
					entry.level,
					'rule',
				]);
				judged++;
			}
			expect(judged).toBeGreaterThanOrEqual(3);
		});

		test(`${label}: a section-info component at the rule level (unless the section suppresses it)`, async () => {
			const principal = pick();
			let judged = 0;
			for (const entry of derived.get(principal.userId) ?? []) {
				const info = await getPermissionGrant(principal, entry.sectionTipo, infoComponent);
				const expected = (await isSectionInfoElement(entry.sectionTipo, infoComponent))
					? entry.level
					: 0;
				expect([entry.sectionTipo, info.level]).toEqual([entry.sectionTipo, expected]);
				if (expected > 0) judged++;
			}
			expect(judged).toBeGreaterThanOrEqual(3);
		});

		test(`${label}: a FOREIGN component is DENIED, basis rule — never the section's level`, async () => {
			const principal = pick();
			const sections = derived.get(principal.userId) ?? [];
			const owned = sections.filter((entry) => entry.ownComponent !== null);
			let judged = 0;
			for (const entry of sections) {
				const real = await getSectionRealTipo(entry.sectionTipo);
				// (a) a component of a section no rule grants.
				const nonRule = await getPermissionGrant(principal, entry.sectionTipo, NON_RULE_FOREIGN);
				expect([entry.sectionTipo, NON_RULE_FOREIGN, nonRule.level, nonRule.basis]).toEqual([
					entry.sectionTipo,
					NON_RULE_FOREIGN,
					0,
					'rule',
				]);
				// (b) an own component of ANOTHER rule-granted section (another real).
				const other = owned.find(
					(candidate) =>
						candidate.sectionTipo !== entry.sectionTipo && candidate.ownComponent !== null,
				);
				if (other === undefined || other.ownComponent === null) continue;
				if ((await getSectionRealTipo(other.sectionTipo)) === real) continue;
				const crossed = await getPermissionGrant(principal, entry.sectionTipo, other.ownComponent);
				expect([entry.sectionTipo, other.ownComponent, crossed.level]).toEqual([
					entry.sectionTipo,
					other.ownComponent,
					0,
				]);
				judged++;
			}
			expect(judged).toBeGreaterThanOrEqual(3);
		});
	}
});

describe('the search family counts a PROFILE grant only (RCY-011)', () => {
	test("dd1324's rule read never makes its real section dd73's components searchable", async () => {
		const toolsComponent = await ownComponentOf(TOOLS_SECTION);
		expect(toolsComponent).not.toBeNull();
		const component = toolsComponent as string;
		// The situation: dd1324 is a virtual of dd73, held by RULE; dd73 is not.
		expect(await getSectionRealTipo(TOOLS_REGISTER)).toBe(TOOLS_SECTION);
		for (const [, principal] of personas()) {
			const viaVirtual = await getPermissionGrant(principal, TOOLS_REGISTER, component);
			expect([viaVirtual.level, viaVirtual.basis]).toEqual([1, 'rule']);
			expect((await getPermissionGrant(principal, TOOLS_SECTION, component)).level).toBe(0);
			expect(await searchElementGrant(principal, TOOLS_SECTION, component)).toBe(0);
			const level = await directReadSourceLevel(
				principal,
				{
					section_tipo: TOOLS_SECTION,
					tipo: component,
					mode: 'search',
					section_id: 'search_1',
					action: 'get_data',
				},
				'test',
			);
			expect(level).toBe(0);
		}
	});

	test('a rule section paired with a foreign tipo is refused at the dispatch door', async () => {
		for (const [, principal] of personas()) {
			for (const sectionTipo of [EDITING_PRESET, TOOLS_REGISTER]) {
				expect([
					sectionTipo,
					await dispatchCode(searchFieldRqo(sectionTipo, NON_RULE_FOREIGN), principal),
				]).toEqual([sectionTipo, 'perm.denied']);
			}
		}
	});
});

describe('the menu read describes only a menu node', () => {
	const menuRqo = (tipo: string): Rqo =>
		({
			action: 'read',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source: { typo: 'source', model: 'menu', tipo, section_tipo: tipo, lang: 'lg-eng' },
		}) as unknown as Rqo;

	test('a non-menu tipo under model menu is refused; the menu itself is served', async () => {
		expect(await getModelByTipo(NON_RULE_FOREIGN)).not.toBe('menu');
		expect(await dispatchCode(menuRqo(NON_RULE_FOREIGN), identity.scoped)).toBe(
			'request.invalid_source',
		);
		expect(await dispatchCode(menuRqo('dd128'), identity.scoped)).toBe('request.invalid_source');
		expect(await getModelByTipo('dd85')).toBe('menu');
		expect(await dispatchCode(menuRqo('dd85'), identity.scoped)).toBeNull();
	});
});

describe('C2 review: the rules a section-keyed derivation cannot see are contained too', () => {
	/** Scratch alias nodes (zz TLD, torn down after) parked under rule / foreign sections. */
	const ALIAS_TLD = 'zzrga';
	/** A section whose components are NOT any rule section's (test3, the suite playground). */
	const FOREIGN_SECTION = 'test3';
	let publicList: RuleSection | undefined;
	let foreignComponent = '';
	const alias = (n: number) => `${ALIAS_TLD}${n}`;

	async function parkAlias(n: number, parent: string, aliasOf: string): Promise<void> {
		await upsertDdOntologyNode({
			tipo: alias(n),
			parent,
			model: 'component_alias',
			tld: ALIAS_TLD,
			term: { 'lg-spa': `scratch rule-grant alias ${n}` },
			is_model: false,
			is_translatable: false,
			is_main: false,
			properties: { alias_of: aliasOf },
		});
	}

	beforeAll(async () => {
		publicList = (derived.get(identity.scoped.userId) ?? []).find(
			(entry) =>
				entry.sectionTipo !== TOOLS_REGISTER &&
				entry.sectionTipo !== EDITING_PRESET &&
				entry.ownComponent !== null,
		);
		foreignComponent = (await ownComponentOf(FOREIGN_SECTION)) ?? '';
		const presetOwn = (await ownComponentOf(EDITING_PRESET)) as string;
		await deleteTldNodes(ALIAS_TLD);
		// 1: inside dd655 (rule judged BEFORE the alias hop), target FOREIGN
		await parkAlias(1, EDITING_PRESET, foreignComponent);
		// 2: inside dd655, target its OWN component — the control that stays granted
		await parkAlias(2, EDITING_PRESET, presetOwn);
		// 3: inside a FOREIGN section, target a public-list section's own component
		//    (rule judged AFTER the hop, on the target only)
		await parkAlias(3, FOREIGN_SECTION, publicList?.ownComponent as string);
		await clearOntologyDerivedCaches();
	});

	afterAll(async () => {
		await deleteTldNodes(ALIAS_TLD);
		await clearOntologyDerivedCaches();
	});

	test('the situation is real (a public-list rule, a foreign component)', () => {
		expect(publicList, 'no public-list rule section derived').toBeDefined();
		expect(foreignComponent).not.toBe('');
	});

	test('an alias is contained on BOTH sides, whichever path judged the rule', async () => {
		const p = identity.scoped;
		const level = async (section: string, tipo: string) =>
			(await getPermissionGrant(p, section, tipo)).level;
		expect(await level(EDITING_PRESET, alias(1)), 'dd655 alias → foreign target').toBe(0);
		expect(await level(EDITING_PRESET, alias(2)), 'dd655 alias → own target').toBe(2);
		const list = (publicList as RuleSection).sectionTipo;
		expect(await level(list, alias(3)), 'foreign alias → public-list target').toBe(0);
		expect(await level(list, (publicList as RuleSection).ownComponent as string)).toBe(1);
	});

	test('the inverse-relations wildcard holds on a SECTION, never on a component tipo', async () => {
		for (const [, principal] of personas()) {
			expect((await getPermissionGrant(principal, FOREIGN_SECTION, 'dd1596')).level).toBe(1);
			expect((await getPermissionGrant(principal, NON_RULE_FOREIGN, 'dd1596')).level).toBe(0);
		}
	});
});

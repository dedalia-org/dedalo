/**
 * API ACTION DOCS — the action index of `docs/api/dedalo_api_v1.md` IS the registry (P3-26).
 *
 * WHY: the page's hand-kept "Registered actions" lists had drifted from
 * `src/core/api/dispatch.ts` — registered actions were missing (`get_record_info`,
 * `delete_uploaded_file`, `count_pending_deletions`…), a registered class was described
 * as not existing (`dd_component_text_area_api`), and two classes were absent. A reader
 * cannot call what the page omits, and should not trust what it invents.
 *
 * THE LAW: the index is RENDERED (`scripts/lib/api_action_docs.ts`, written by
 * `bun run docs:api-actions`) from the live registry — `listRegisteredActions()`, the
 * dispatcher's own `NO_LOGIN_ACTIONS` and `CSRF_EXEMPT_ACTIONS`. This gate:
 *   1. the page's generated region is byte-equal to what the live registry renders;
 *   2. BOTH WAYS by pair: every registered `(dd_api, action)` is documented, and every
 *      documented pair is registered (named in the failure, not only a byte diff);
 *   3. no prose outside the region claims to be the registry (the phrase "registered
 *      action(s)" the drifted lists used, matched on the words alone, so no
 *      markdown or HTML between them — nor a line break — hides it);
 *   4. controls: the renderer's session/CSRF cells for all four set combinations, and the
 *      both-ways reader on a planted page with one row missing and one invented;
 *   5. `docs/core/system/api.md` (the same defect, a second page): its handler-class table
 *      names exactly the registered classes, both ways, and its concern cells name no
 *      action-shaped word (a code-span name, or a bare `snake_case` word — the actions live in
 *      the generated index it links to); its `dd_core_api` section documents exactly the
 *      registered `dd_core_api` actions, both ways, once each, and states no session/CSRF rule
 *      (that is the index's); a table row neither reader can read is red, never skipped;
 *   6. the CLASS PAGES (`docs/api/classes/<dd_api>.md`, RDA-998/RDA-1025: they had lost
 *      `count_pending_deletions`, `create_tm_note` and `get_record_info`): every registered
 *      class has its page; the page's `## <action>` sections are exactly the class's
 *      registered actions, both ways, once each; and its "Registered actions" line, where it
 *      has one, lists exactly them too (a line the reader cannot read throws). What a section
 *      SAYS is not judged.
 *
 * THE CELLS READ THE DISPATCHER: the session cell is `NO_LOGIN_ACTIONS` (gate 2's set); the
 * CSRF cell is `runsWithoutCsrfToken` asked for both kinds of caller — the predicate gate 0
 * calls and gate 3 calls for a logged-in caller (one rule since P3-26), not a copy of it — so
 * a changed rule changes the page (planted control). HONEST LIMITS: the ANONYMOUS half of the
 * cell is the auth gate's early return (no session ⇒ no token check), which the predicate
 * mirrors rather than drives, and this gate proves the page equals the rule, not that
 * dispatch obeys it — that is `csrf_exempt_json_only_native` (DB): every pre-auth or exempt
 * action, logged in without a token, is refused exactly where the predicate checks, and every
 * one of them, anonymous with a form body, is refused at gate 0.
 *
 * HERMETIC: imports the dispatcher module (no request, no DB query) and reads the two pages
 * and the class pages.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	API_ACTION_DOCS_PAGE,
	API_ACTIONS_BEGIN,
	API_ACTIONS_END,
	API_CLASS_PAGES_DIR,
	actionShapedSpans,
	classPageSections,
	documentedPairs,
	generatedRegion,
	keyedRows,
	listedClassActions,
	pairsMissingFrom,
	proseOutsideRegion,
	registryClaimLines,
	renderApiActionTable,
	SYSTEM_API_PAGE,
	sectionBody,
	statesGateRule,
	unreadTableRows,
} from '../../scripts/lib/api_action_docs.ts';
import {
	CSRF_EXEMPT_ACTIONS,
	listRegisteredActions,
	NO_LOGIN_ACTIONS,
	runsWithoutCsrfToken,
} from '../../src/core/api/dispatch.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const PAGE = readFileSync(join(REPO_ROOT, API_ACTION_DOCS_PAGE), 'utf8');
const REGISTERED = listRegisteredActions();
const FIX = 'Regenerate: bun run docs:api-actions (never edit the region by hand).';

describe('the API action index is the registry', () => {
	test('the registry is not empty (the comparisons below cannot pass on nothing)', () => {
		expect(REGISTERED.length).toBeGreaterThan(60);
		expect(new Set(REGISTERED.map((pair) => pair.apiClass)).size).toBeGreaterThan(10);
	});

	test('the generated region is exactly what the live registry renders', () => {
		const expected = renderApiActionTable(REGISTERED, {
			noLogin: NO_LOGIN_ACTIONS,
			tokenFree: runsWithoutCsrfToken,
		});
		expect(generatedRegion(PAGE), FIX).toBe(expected);
	});

	test('both ways: every registered pair is documented, every documented pair is registered', () => {
		const documented = documentedPairs(PAGE);
		expect(pairsMissingFrom(REGISTERED, documented), `registered, not documented. ${FIX}`).toEqual(
			[],
		);
		expect(pairsMissingFrom(documented, REGISTERED), `documented, not registered. ${FIX}`).toEqual(
			[],
		);
		expect(documented.length).toBe(REGISTERED.length);
	});

	test('no hand-kept action list outside the generated region', () => {
		const prose = proseOutsideRegion(PAGE);
		expect(prose.split('\n').length).toBeGreaterThan(100); // the page's prose, not an empty read
		expect(registryClaimLines(prose)).toEqual([]);
		expect(prose.includes(API_ACTIONS_BEGIN) || prose.includes(API_ACTIONS_END)).toBe(false);
	});

	test('the exemptions the dispatcher declares are what its predicate answers (the cells read the predicate)', () => {
		// The cells come from runsWithoutCsrfToken, the predicate gate 0 and gate 3 both call;
		// this pins that its logged-in answer is still the declared exemption set.
		const keys = REGISTERED.map((pair) => `${pair.apiClass}:${pair.action}`);
		const tokenFreeLoggedIn = keys.filter((key) => runsWithoutCsrfToken(key, false));
		expect(tokenFreeLoggedIn.length).toBeGreaterThan(0);
		expect(tokenFreeLoggedIn.sort()).toEqual(
			keys.filter((key) => CSRF_EXEMPT_ACTIONS.has(key)).sort(),
		);
	});
});

const SYSTEM_PAGE = readFileSync(join(REPO_ROOT, SYSTEM_API_PAGE), 'utf8');
const CLASS_HEADING = '### The registered handler classes';
const CORE_HEADING = '## `dd_core_api` — the core data lifecycle';

/** A `dd_core_api` action row: every keyed row of the section's tables (its subsections included). */
function coreActionsDocumented(page: string): string[] {
	return keyedRows(sectionBody(page, CORE_HEADING)).map((row) => row.key);
}

describe(`${SYSTEM_API_PAGE} names the registry, never a copy of its action lists`, () => {
	const registeredClasses = [...new Set(REGISTERED.map((pair) => pair.apiClass))];

	test('the class table names exactly the registered classes, both ways', () => {
		const rows = keyedRows(sectionBody(SYSTEM_PAGE, CLASS_HEADING));
		expect(rows.length).toBeGreaterThan(10);
		const documented = rows.map((row) => row.key);
		expect({ missing: registeredClasses.filter((c) => !documented.includes(c)), fix: FIX }).toEqual(
			{
				missing: [],
				fix: FIX,
			},
		);
		expect(documented.filter((c) => !registeredClasses.includes(c))).toEqual([]);
		expect(documented.length).toBe(registeredClasses.length);
	});

	test('the class table lists no actions (its concerns are prose; the index is linked)', () => {
		const rows = keyedRows(sectionBody(SYSTEM_PAGE, CLASS_HEADING));
		expect(rows.length).toBeGreaterThan(10);
		expect(unreadTableRows(sectionBody(SYSTEM_PAGE, CLASS_HEADING))).toEqual([]);
		const offenders = rows.flatMap((row) =>
			actionShapedSpans(row.text).map((span) => `${row.key}: ${span}`),
		);
		expect(offenders).toEqual([]);
		expect(sectionBody(SYSTEM_PAGE, CLASS_HEADING)).toContain(
			'../../api/dedalo_api_v1.md#api-classes-and-actions-from-the-action-registry',
		);
	});

	test('the dd_core_api section documents exactly the registered dd_core_api actions, both ways, once each', () => {
		const registered = REGISTERED.filter((pair) => pair.apiClass === 'dd_core_api').map(
			(pair) => pair.action,
		);
		const section = sectionBody(SYSTEM_PAGE, CORE_HEADING);
		expect(unreadTableRows(section)).toEqual([]);
		const documented = coreActionsDocumented(SYSTEM_PAGE);
		expect(documented.length).toBeGreaterThan(10);
		expect({ undocumented: registered.filter((a) => !documented.includes(a)) }).toEqual({
			undocumented: [],
		});
		expect({ unregistered: documented.filter((a) => !registered.includes(a)) }).toEqual({
			unregistered: [],
		});
		expect({ twice: documented.filter((a, i) => documented.indexOf(a) !== i) }).toEqual({
			twice: [],
		});
		expect(documented.length).toBe(registered.length);
	});

	test('no dd_core_api row states a session or CSRF rule (the generated index owns it)', () => {
		const rows = keyedRows(sectionBody(SYSTEM_PAGE, CORE_HEADING));
		expect(rows.length).toBeGreaterThan(10);
		expect(rows.filter((row) => statesGateRule(row.text)).map((row) => row.key)).toEqual([]);
	});
});

describe(`${API_CLASS_PAGES_DIR}: each class page documents its class's registered actions`, () => {
	const registeredClasses = [...new Set(REGISTERED.map((pair) => pair.apiClass))];
	const pagePath = (apiClass: string) => join(REPO_ROOT, API_CLASS_PAGES_DIR, `${apiClass}.md`);
	const registeredOf = (apiClass: string) =>
		REGISTERED.filter((pair) => pair.apiClass === apiClass)
			.map((pair) => pair.action)
			.sort();

	test('every registered class has its page', () => {
		expect(registeredClasses.length).toBeGreaterThan(10);
		expect(registeredClasses.filter((apiClass) => !existsSync(pagePath(apiClass)))).toEqual([]);
	});

	for (const apiClass of registeredClasses) {
		test(`${apiClass}: its sections and its list are the registry, both ways, once each`, () => {
			const page = readFileSync(pagePath(apiClass), 'utf8');
			const registered = registeredOf(apiClass);
			expect(classPageSections(page).sort()).toEqual(registered);
			const listed = listedClassActions(page);
			// dd_core_api keeps no list (its sections are the list); every other page has one.
			expect(listed === null).toBe(apiClass === 'dd_core_api');
			expect([...(listed ?? registered)].sort()).toEqual(registered);
		});
	}
});

describe('controls (the renderer and the reader are not blind)', () => {
	const exempt = new Set(['c:open_exempt', 'c:exempt_only']);
	const noLogin = new Set(['c:open', 'c:open_exempt']);
	// The dispatcher's rule, as a stub predicate over the planted sets.
	const sets = {
		noLogin,
		tokenFree: (key: string, anonymous: boolean) =>
			exempt.has(key) || (anonymous && noLogin.has(key)),
	};
	const planted = [
		{ apiClass: 'c', action: 'plain' },
		{ apiClass: 'c', action: 'open' },
		{ apiClass: 'c', action: 'open_exempt' },
		{ apiClass: 'c', action: 'exempt_only' },
		{ apiClass: 'b', action: 'x' },
	];

	test('the session and CSRF cells for the four set combinations', () => {
		const region = renderApiActionTable(planted, sets);
		expect(region).toContain('| `c` | `plain` | required | checked |');
		expect(region).toContain(
			'| `c` | `open` | optional | checked with a session; none without one |',
		);
		expect(region).toContain('| `c` | `open_exempt` | optional | never checked (exempt) |');
		expect(region).toContain('| `c` | `exempt_only` | required | never checked (exempt) |');
		// Registry class order, actions sorted within a class.
		expect(documentedPairs(`x\n${region}\ny`).map((pair) => pair.action)).toEqual([
			'exempt_only',
			'open',
			'open_exempt',
			'plain',
			'x',
		]);
	});

	test('a changed dispatcher rule changes the cell (the column is not a copy of the rule)', () => {
		// Were the predicate widened so a no-login action skipped the token for a logged-in
		// caller too, the cell must say so — the renderer reads the predicate, not a rule of its own.
		const widened = { noLogin, tokenFree: (key: string) => exempt.has(key) || noLogin.has(key) };
		expect(renderApiActionTable(planted, widened)).toContain(
			'| `c` | `open` | optional | never checked (exempt) |',
		);
		const inverted = {
			noLogin,
			tokenFree: (key: string, anonymous: boolean) => !anonymous && noLogin.has(key),
		};
		expect(renderApiActionTable(planted, inverted)).toContain(
			'| `c` | `open` | optional | checked without a session; none with one |',
		);
	});

	test('the registry-claim reader sees the phrase in every layout', () => {
		const prose = [
			'Registered actions: `login`, `quit`.',
			'- `dd_component_portal_api` — portal component. Registered action: `delete_locator`.',
			'### Registered actions',
			'Registered actions',
			'------------------',
			'The class has these registered  actions:',
			'The page lists the registered',
			'actions: `login`, `quit`.',
			'> A note: these are the registered',
			'> actions of the class.',
			'- the registered',
			'- actions: `quit`',
			'Its **registered** _actions_ follow.',
			'Its `registered` actions: `login`.',
			'<b>registered</b>&nbsp;actions',
			'the registered\\',
			'- > actions: `quit`',
			'For `login`, the client sends a username.',
			'Unregistered actions are not a claim (the leading boundary).',
			'Nor are registered actionsets (the trailing boundary).',
			'- `quit`',
		].join('\n');
		expect(registryClaimLines(prose)).toEqual([
			'Registered actions: `login`, `quit`.',
			'- `dd_component_portal_api` — portal component. Registered action: `delete_locator`.',
			'### Registered actions',
			'Registered actions',
			'The class has these registered  actions:',
			'The page lists the registered',
			'actions: `login`, `quit`.',
			'> A note: these are the registered',
			'> actions of the class.',
			'- the registered',
			'- actions: `quit`',
			'Its **registered** _actions_ follow.',
			'Its `registered` actions: `login`.',
			'<b>registered</b>&nbsp;actions',
			'the registered\\',
			'- > actions: `quit`',
		]);
	});

	test('the system-page readers: a section stops at its own level, rows and action spans are seen', () => {
		const page = [
			'## A',
			'### The registered handler classes',
			'| `dd_x_api` | Reads: `read`, `get_x`, and `src/core/x.ts` / `properties.x`, [see](#a_b-c). |',
			'| `dd_z_api` | Plain list: tool_request and user_tools. |',
			'| dd_w_api | an unquoted key |',
			'| `dd_v_api` | a trailing space | ',
			'| `dd_y_api` | Prose only. |',
			'## `dd_core_api` — the core data lifecycle',
			'| `start` | boot |',
			'### Sub',
			'| `read` | read |',
			'## Next',
			'| `ghost` | outside the section |',
		].join('\n');
		const classes = keyedRows(sectionBody(page, CLASS_HEADING));
		expect(classes.map((row) => row.key)).toEqual(['dd_x_api', 'dd_z_api', 'dd_y_api']);
		expect(classes.flatMap((row) => actionShapedSpans(row.text))).toEqual([
			'read',
			'get_x',
			'tool_request',
			'user_tools',
		]);
		expect(unreadTableRows(sectionBody(page, CLASS_HEADING))).toEqual([
			'| dd_w_api | an unquoted key |',
			'| `dd_v_api` | a trailing space | ',
		]);
		expect(statesGateRule('No-login and CSRF-exempt.')).toBe(true);
		expect(statesGateRule('Not logged in → the login element context')).toBe(false);
		expect(coreActionsDocumented(page)).toEqual(['start', 'read']);
		expect(sectionBody(page, '## Missing')).toBe('');
	});

	test('the class-page readers: the list, its absence, an unreadable one, and the sections', () => {
		const page = [
			'# dd_x_api',
			'Registered actions (`src/x.ts`): `read`, `get_3d`. They delegate to `src/core/y.ts`.',
			'## How to call',
			'## read',
			'### ghost',
			'## upload — handled elsewhere',
			'## get_3d',
		].join('\n');
		expect(listedClassActions(page)).toEqual(['read', 'get_3d']);
		expect(listedClassActions('Registered action (`src/x.ts`): `search`.')).toEqual(['search']);
		expect(listedClassActions('# no list')).toBeNull();
		expect(() => listedClassActions('Registered actions: read and get_3d.')).toThrow(
			'unreadable action list',
		);
		expect(classPageSections(page)).toEqual(['read', 'get_3d']);
	});

	test('the both-ways reader names a missing row and an invented one', () => {
		const region = renderApiActionTable(planted, sets)
			.replace('| `c` | `open` | optional | checked with a session; none without one |\n', '')
			.replace(API_ACTIONS_END, `| \`c\` | \`ghost\` | required | checked |\n${API_ACTIONS_END}`);
		const documented = documentedPairs(region);
		expect(pairsMissingFrom(planted, documented)).toEqual(['c:open']);
		expect(pairsMissingFrom(documented, planted)).toEqual(['c:ghost']);
	});
});

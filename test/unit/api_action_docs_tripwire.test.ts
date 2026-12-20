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
 *      both-ways reader on a planted page with one row missing and one invented.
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
 * HERMETIC: imports the dispatcher module (no request, no DB query) and reads one page.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	API_ACTION_DOCS_PAGE,
	API_ACTIONS_BEGIN,
	API_ACTIONS_END,
	documentedPairs,
	generatedRegion,
	pairsMissingFrom,
	proseOutsideRegion,
	registryClaimLines,
	renderApiActionTable,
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

	test('the both-ways reader names a missing row and an invented one', () => {
		const region = renderApiActionTable(planted, sets)
			.replace('| `c` | `open` | optional | checked with a session; none without one |\n', '')
			.replace(API_ACTIONS_END, `| \`c\` | \`ghost\` | required | checked |\n${API_ACTIONS_END}`);
		const documented = documentedPairs(region);
		expect(pairsMissingFrom(planted, documented)).toEqual(['c:open']);
		expect(pairsMissingFrom(documented, planted)).toEqual(['c:ghost']);
	});
});

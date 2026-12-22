/**
 * gen_api_action_docs.ts — render the action index of docs/api/dedalo_api_v1.md from the
 * action registry (P3-26).
 *
 *   bun run docs:api-actions            rewrite the page's generated region
 *   bun run docs:api-actions --check    render, compare with disk, exit 1 on drift
 *
 * The registry (`src/core/api/dispatch.ts`: ACTION_REGISTRY via listRegisteredActions,
 * NO_LOGIN_ACTIONS, the runsWithoutCsrfToken predicate) is the single source of truth; the region is
 * OUTPUT. `test/unit/api_action_docs_tripwire.test.ts` re-renders it and demands byte
 * identity, so the only way to change it is to change the registry and re-run this.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	listRegisteredActions,
	NO_LOGIN_ACTIONS,
	runsWithoutCsrfToken,
} from '../src/core/api/dispatch.ts';
import {
	API_ACTION_DOCS_PAGE,
	renderApiActionTable,
	spliceApiActions,
} from './lib/api_action_docs.ts';

const path = join(import.meta.dir, '..', API_ACTION_DOCS_PAGE);
const current = readFileSync(path, 'utf8');
const next = spliceApiActions(
	current,
	renderApiActionTable(listRegisteredActions(), {
		noLogin: NO_LOGIN_ACTIONS,
		tokenFree: runsWithoutCsrfToken,
	}),
);

if (process.argv.includes('--check')) {
	if (next !== current) {
		console.error(
			`${API_ACTION_DOCS_PAGE}: the action index is stale — run: bun run docs:api-actions`,
		);
		process.exit(1);
	}
	console.log(`${API_ACTION_DOCS_PAGE}: the action index matches the registry`);
} else if (next === current) {
	console.log(`${API_ACTION_DOCS_PAGE}: already current`);
} else {
	writeFileSync(path, next);
	console.log(`${API_ACTION_DOCS_PAGE}: action index rewritten`);
}
process.exit(0);

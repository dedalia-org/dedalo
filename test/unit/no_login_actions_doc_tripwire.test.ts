/**
 * RCX-219 — the administrator's list of actions that run WITHOUT a session is
 * the dispatcher's set, exactly. The page once said `change_lang` needs a
 * session (it is in the set) and omitted both password-recovery actions.
 *
 * The documented list is the bullet block that follows "`NO_LOGIN_ACTIONS` in
 * `src/core/api/dispatch.ts`:" in users_and_permissions.md; every backticked
 * snake_case word in it is an action name. Equal as sets, both ways.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NO_LOGIN_ACTIONS } from '../../src/core/api/dispatch.ts';

const PAGE = join(import.meta.dir, '..', '..', 'docs/administration/users_and_permissions.md');
const ANCHOR = '`NO_LOGIN_ACTIONS` in `src/core/api/dispatch.ts`:';

function documentedActions(text: string): string[] {
	const at = text.indexOf(ANCHOR);
	if (at < 0)
		throw new Error(`users_and_permissions.md no longer introduces the list with ${ANCHOR}`);
	const block =
		text
			.slice(at + ANCHOR.length)
			.replace(/^\n+/, '')
			.split('\n\n')[0] ?? '';
	if (!block.startsWith('- '))
		throw new Error('no bullet list follows the NO_LOGIN_ACTIONS anchor');
	return [...block.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+|login|start)`/g)].map(
		(m) => m[1] as string,
	);
}

describe('the documented no-login actions are the dispatcher set (RCX-219)', () => {
	test('equal as sets', () => {
		const documented = new Set(documentedActions(readFileSync(PAGE, 'utf8')));
		const actual = new Set([...NO_LOGIN_ACTIONS].map((key) => key.split(':')[1] as string));
		expect(actual.size).toBeGreaterThanOrEqual(8); // anti-vacuity
		expect([...documented].sort()).toEqual([...actual].sort());
	});
});

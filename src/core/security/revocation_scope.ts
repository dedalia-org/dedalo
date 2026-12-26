/**
 * THE REVOCATION SUPPRESSION SCOPE: the one write of dd133 that ends no session
 * (revocation.ts holds the reaction it suppresses). A leaf: the password hasher and root's
 * password guard ask which scope they run in without loading the revocation itself.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Suppression scope for a write that is NOT an account transition.
 *
 * ONE caller exists and one must ever exist: the login-time password COST UPGRADE
 * (auth.ts rehashStoredPassword). It rewrites dd133 with the SAME plaintext the user
 * just proved they know, moments before — and on the login path, so without this scope
 * the upgrade would race `createSession` and destroy the session the login is in the
 * middle of issuing. That is a login that intermittently fails after a correct password.
 *
 * ALS, not a module flag: a flag would leak across concurrent requests in this
 * long-lived process (engineering/REQUEST_ISOLATION.md). The scope is read at SCHEDULE
 * time — inside the awaited save, where it is unambiguously in effect — and not only
 * when the queued action runs, so a commit-lane action draining at the edge of the scope
 * cannot escape it.
 */
const revocationSuppression = new AsyncLocalStorage<string>();

/**
 * The reason the ONE sanctioned caller runs under (auth.ts rehashStoredPassword). Named,
 * because root_password_guard.ts admits root's dd133 write under THIS scope only — a
 * second suppression scope, whatever its purpose, does not open root's password.
 */
export const LOGIN_COST_UPGRADE_SCOPE = 'login password cost upgrade';

/** Run `fn` with the revocation seam suppressed; `reason` is logged if it fires. */
export function runWithoutAccountRevocation<T>(reason: string, fn: () => T): T {
	return revocationSuppression.run(reason, fn);
}

/** The reason the current scope suppresses revocation, or undefined. */
export function accountRevocationSuppressedBy(): string | undefined {
	return revocationSuppression.getStore();
}

/**
 * Suite-only write-refusal fault seam (Q8.3).
 *
 * Allows end-to-end journeys and unit gates to verify that the client surfaces
 * a visible error and retains its unsaved-changes state when a write is refused.
 *
 * Fail-closed outside a test/suite process: even when both
 * DEDALO_TEST_FAULT_WRITE_REFUSAL and the request header are set, this module
 * is a strict no-op unless the process is a `bun test` process (`isTestProcess`)
 * or pinned to a suite database (`DEDALO_TEST_DATABASE` matching
 * `isSuiteDatabaseName`).
 */

import { readEnv } from '../../config/env.ts';
import { currentSuiteDatabaseEnv, isTestProcess } from '../../config/suite_database.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { isSuiteDatabaseName } from '../test_data/test_database_marker_constants.ts';

/** Request header arming a single write refusal when the seam is in `header` mode. */
export const WRITE_REFUSAL_FAULT_HEADER = 'x-dedalo-test-fault-write-refusal';

const WRITE_ACTIONS: ReadonlySet<string> = new Set([
	'save',
	'create',
	'delete',
	'duplicate',
	'delete_locator',
	'delete_tag',
	'create_tm_note',
	'add_child',
	'save_order',
	'update_parent_data',
	'tool_request',
	'widget_request',
]);

/** Guard inputs (injectable for hermetic unit verification). */
export interface WriteRefusalSeamEnv {
	readonly testProcess: boolean;
	readonly armedDatabase: string | undefined;
	readonly seamMode: string;
}

function defaultSeamEnv(): WriteRefusalSeamEnv {
	return {
		testProcess: isTestProcess(),
		armedDatabase: currentSuiteDatabaseEnv().armedDatabase,
		seamMode: (readEnv('DEDALO_TEST_FAULT_WRITE_REFUSAL') ?? '').trim(),
	};
}

function isSuiteContext(env: WriteRefusalSeamEnv): boolean {
	if (env.testProcess) return true;
	return Boolean(env.armedDatabase) && isSuiteDatabaseName(env.armedDatabase as string);
}

function tokenMatches(token: string, actionKey: string, allowOne: boolean): boolean {
	return token === 'all' || token === actionKey || (allowOne && token === '1');
}

function faultArmed(seamMode: string, actionKey: string, headerValue?: string | null): boolean {
	if (seamMode === '') return false;
	if (seamMode === 'header') {
		return tokenMatches((headerValue ?? '').trim(), actionKey, true);
	}
	return tokenMatches(seamMode, actionKey, false);
}

/**
 * Throw a typed `internal.unexpected` refusal when the suite-only fault seam is
 * armed for this mutating action. Strict no-op outside a test/suite process and
 * on non-mutating actions.
 */
export function maybeInjectWriteRefusalFault(
	className: string,
	action: string,
	headerValue?: string | null,
	isMutating?: boolean,
	env: WriteRefusalSeamEnv = defaultSeamEnv(),
): void {
	if (!isSuiteContext(env)) return;
	if (!(isMutating ?? WRITE_ACTIONS.has(action))) return;
	if (!faultArmed(env.seamMode, `${className}:${action}`, headerValue)) return;
	throw new DedaloError('internal.unexpected', {
		message: 'Injected test write-refusal fault (Q8.3)',
		coordinates: { class: className, action },
	});
}

/**
 * GATE — NO MAINTENANCE WIDGET PAYLOAD CARRIES THE INSTALLER'S SECRET STATE (RCZ-150).
 *
 * ts_state.json holds, beside the runtime switches, the installer's `information` /
 * `info_key`: the v6 password-encryption material an operator types while moving a
 * v6 install. With any copy of the v6 password values they decrypt every user's
 * password. check_config used to ship the WHOLE state to every maintenance admin
 * (developers included); it now serves an allowlisted projection
 * (check_config.ts SERVED_STATE_KEYS).
 *
 * OUTCOME, the class not the instance: with both keys planted (unique canaries) in the
 * suite's scratch state file, the maintenance catalog (every widget's eager value —
 * what an admin's area read carries) and every widget's get_value hold neither canary,
 * nor the keys' names. Control: the same canary planted in an ALLOWED key
 * (`notification`) IS seen — the walk reads the payloads it claims to.
 *
 * The ACTIONS that answer the state (set_maintenance_mode, set_notification) are driven
 * too, with the same canaries planted: that is the door SEC7-226 came through.
 *
 * Mutants: `state` served whole again, by the panel or by either action → red.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	SERVED_STATE_KEYS,
	servedStateOf,
} from '../../src/core/area_maintenance/widgets/check_config.ts';
import {
	ALL_WIDGET_MODULES,
	dispatchGetWidgetValue,
	dispatchWidgetRequest,
	getMaintenanceWidgets,
} from '../../src/core/area_maintenance/widgets/registry.ts';
import {
	getServerState,
	type ServerState,
	setServerState,
	statePath,
} from '../../src/core/resolve/server_state.ts';
import { type Principal, SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import { requireSuiteMariadb, SUITE_MARIADB_DATABASES } from '../helpers/suite_mariadb.ts';

const ROOT: Principal = { userId: SUPERUSER_ID, isGlobalAdmin: true, isDeveloper: true };
const INFO = 'zz_rcz150_information_canary_7f3a';
const KEY = 'zz_rcz150_info_key_canary_91bd';

let before: ServerState;

// The walk reads EVERY widget: check_config's panel audits the published languages,
// opening a pool per diffusion target the ontology declares — acquire the lane's suite
// MariaDB first (PUB-05) so those pools are proved to land there. (The contact shows only
// where DEDALO_DIFFUSION_DOMAIN names a domain the suite ontology holds, as CI's `test`.)
beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, SUITE_MARIADB_DATABASES());
}, 120_000); // a cold suite MariaDB lane installs and starts a server

beforeAll(() => {
	// the preload seams the state file into the suite's scratch dir — never the install's
	expect(statePath()).not.toContain('/private/ts_state.json');
	before = getServerState();
	setServerState({ information: INFO, info_key: KEY });
});

afterAll(() => {
	// setServerState MERGES over the stored state: the canaries go only when their keys are
	// set back explicitly (an absent key is undefined here, dropped by the JSON write)
	setServerState({ ...before, information: before.information, info_key: before.info_key });
	// zero residue: the state file holds what it held before, never a canary
	const after = getServerState();
	expect(after.information).toBe(before.information);
	expect(after.info_key).toBe(before.info_key);
	expect(JSON.stringify(after)).not.toContain('rcz150');
});

/** Every widget's get_value, serialized (a widget that refuses or fails here is its own gate's). */
async function everyGetValue(): Promise<{ text: string; read: number }> {
	const parts: string[] = [];
	for (const module of ALL_WIDGET_MODULES) {
		if (module.getValue === undefined) continue;
		try {
			parts.push(JSON.stringify(await dispatchGetWidgetValue(ROOT, { model: module.spec.id })));
		} catch {
			// unavailable on this install (serve_code, error_reports…): nothing served
		}
	}
	return { text: parts.join('\n'), read: parts.length };
}

describe('RCZ-150 — the installer secret never reaches a maintenance payload', () => {
	test('the projection is an allowlist that names neither secret key', () => {
		expect(SERVED_STATE_KEYS as readonly string[]).not.toContain('information');
		expect(SERVED_STATE_KEYS as readonly string[]).not.toContain('info_key');
		const served = servedStateOf(getServerState()) as Record<string, unknown>;
		expect(served.information).toBeUndefined();
		expect(served.info_key).toBeUndefined();
		expect(
			Object.keys(served).every((key) => (SERVED_STATE_KEYS as readonly string[]).includes(key)),
		).toBe(true);
	});

	test('the catalog (every eager value) and every get_value hold neither canary nor key name', async () => {
		expect(getServerState().information).toBe(INFO); // planted
		const catalog = JSON.stringify(await getMaintenanceWidgets(ROOT, ALL_WIDGET_MODULES));
		const { text, read } = await everyGetValue();
		expect(read).toBeGreaterThan(10);
		for (const payload of [catalog, text]) {
			expect(payload).not.toContain(INFO);
			expect(payload).not.toContain(KEY);
			expect(payload).not.toContain('"info_key"');
			expect(payload).not.toContain('"information"');
		}
	}, 180_000);

	test('SEC7-226: the actions that answer the state withhold both keys', async () => {
		expect(getServerState().info_key).toBe(KEY); // planted
		const { maintenance_mode, notification } = getServerState();
		const SAID = 'zz said by the operator';
		try {
			for (const [action, value, said] of [
				['set_maintenance_mode', maintenance_mode === true, '"maintenance_mode"'],
				['set_notification', SAID, SAID],
			] as const) {
				const answer = JSON.stringify(
					await dispatchWidgetRequest(ROOT, { model: 'check_config', action }, { value }),
				);
				// the control: the answer does carry the state it is judged on
				expect(answer, action).toContain(said);
				for (const secret of [INFO, KEY, '"info_key"', '"information"']) {
					expect(answer.includes(secret), `${action} answers ${secret}`).toBe(false);
				}
			}
		} finally {
			setServerState({ notification });
		}
	}, 60_000);

	test('control: a canary in an ALLOWED key is seen (the walk reads what it claims)', async () => {
		const notification = getServerState().notification;
		setServerState({ notification: INFO });
		try {
			const body = await dispatchGetWidgetValue(ROOT, { model: 'check_config' });
			expect(JSON.stringify(body)).toContain(INFO);
		} finally {
			setServerState({ notification });
		}
	}, 60_000);
});

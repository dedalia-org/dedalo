/**
 * RCX-087 — THE MEDIA GATE NGINX SERVES IS MEASURED, NOT ASSUMED.
 *
 * On a native nginx instance the site includes root-owned COPIES of the engine's
 * rules (/etc/nginx/dedalo/<i>/). An update rewrites only the engine's own files,
 * so every check that read those called a stale served gate current. These legs:
 *
 *  (a) the engine reads the copies where the installer puts them (one path, two
 *      spellings held equal: the server's import closure stays off install/host/);
 *  (b) a copy carrying the current config-hash is current; an older hash, or a copy
 *      the config expects but nginx has not got, is STALE; no copy at all, or no
 *      installer instance, is nothing to judge;
 *  (c) the instance comes from the writable-roots manifest the drop-in names, and a
 *      manifest that names no instance names none.
 *
 * The update run's offer (host_units `media_rules_stale`) is gated in
 * update_run_state_machine_native; the verb that copies again in
 * refresh_units_verb_native.
 */
import { describe, expect, test } from 'bun:test';
import { nginxRuleCopies } from '../../src/core/install/host/web/nginx.ts';
import {
	manifestInstance,
	SERVED_RULE_COPIES_DIR,
	servedRuleCopyPaths,
	servedRulesState,
} from '../../src/core/media/served_rule_copies.ts';

const EXPECTED = { server: 'aaa111', map: 'bbb222' };
const PATHS = servedRuleCopyPaths('zzsrv');
const copy = (hash: string) =>
	`# Dédalo media rules\n# config-hash: ${hash}\nlocation ^~ /x { deny all; return 404; }\n`;
const reader = (files: Record<string, string>) => (path: string) => files[path] ?? null;

describe('the media rules nginx serves are judged by their config-hash (RCX-087)', () => {
	test('(a) the engine reads the copies where the installer writes them', () => {
		expect(PATHS).toEqual(nginxRuleCopies('zzsrv'));
		expect(PATHS.server.startsWith(`${SERVED_RULE_COPIES_DIR}/zzsrv/`)).toBe(true);
	});

	test('(b) current, stale (old hash), stale (missing copy), nothing to judge', () => {
		const current = servedRulesState(
			'zzsrv',
			reader({ [PATHS.server]: copy(EXPECTED.server), [PATHS.map]: copy(EXPECTED.map) }),
			EXPECTED,
		);
		expect(current).toMatchObject({ kind: 'checked', stale: false });

		const oldServer = servedRulesState(
			'zzsrv',
			reader({ [PATHS.server]: copy('old000'), [PATHS.map]: copy(EXPECTED.map) }),
			EXPECTED,
		);
		expect(oldServer).toMatchObject({
			kind: 'checked',
			stale: true,
			server: { path: PATHS.server, exists: true, up_to_date: false },
		});

		const oldMap = servedRulesState(
			'zzsrv',
			reader({ [PATHS.server]: copy(EXPECTED.server), [PATHS.map]: copy('old000') }),
			EXPECTED,
		);
		expect(oldMap).toMatchObject({ stale: true, map: { up_to_date: false } });

		const noMap = servedRulesState(
			'zzsrv',
			reader({ [PATHS.server]: copy(EXPECTED.server) }),
			EXPECTED,
		);
		expect(noMap).toMatchObject({ stale: true, map: { exists: false } });

		// the server copy the gate needs, absent while the map is there: stale
		const noServer = servedRulesState(
			'zzsrv',
			reader({ [PATHS.map]: copy(EXPECTED.map) }),
			EXPECTED,
		);
		expect(noServer).toMatchObject({ stale: true, server: { exists: false } });
		// …but with the gate off nothing expects it
		expect(
			servedRulesState('zzsrv', reader({ [PATHS.map]: copy(EXPECTED.map) }), {
				server: null,
				map: EXPECTED.map,
			}),
		).toMatchObject({ stale: false });

		// the gate off: the server copy has no expected content; only the map is judged
		const off = servedRulesState(
			'zzsrv',
			reader({ [PATHS.server]: copy('anything'), [PATHS.map]: copy(EXPECTED.map) }),
			{ server: null, map: EXPECTED.map },
		);
		expect(off).toMatchObject({ stale: false, server: { up_to_date: null } });

		expect(servedRulesState('zzsrv', reader({}), EXPECTED)).toEqual({ kind: 'none' });
		expect(servedRulesState(null, reader({ [PATHS.server]: copy('old') }), EXPECTED)).toEqual({
			kind: 'none',
		});
	});

	test('(c) the instance is the manifest’s, or none', () => {
		const manifest = '/etc/dedalo/zz/writable_roots.json';
		const text = JSON.stringify({
			format: 1,
			instance: 'zzsrv',
			stamp: '# dedalo-install zzsrv x',
			read_write_paths: ['/srv/x'],
			refresh: 'x',
		});
		expect(manifestInstance(reader({ [manifest]: text }), manifest)).toBe('zzsrv');
		expect(manifestInstance(reader({}), manifest)).toBeNull();
		expect(manifestInstance(reader({ [manifest]: text }), '')).toBeNull();
		expect(manifestInstance(reader({ [manifest]: text }), undefined)).toBeNull();
		const bad = JSON.stringify({ ...JSON.parse(text), instance: 'Foo_1' });
		expect(manifestInstance(reader({ [manifest]: bad }), manifest)).toBeNull();
	});
});

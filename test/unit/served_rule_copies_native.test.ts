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
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OS_ROWS } from '../../src/core/install/host/os_support.ts';
import { nginxRuleCopies } from '../../src/core/install/host/web/nginx.ts';
import {
	overrideMediaProtectionPathsForTests,
	ruleFilePaths,
	writeRuleFiles,
} from '../../src/core/media/protection.ts';
import {
	manifestInstance,
	SERVED_APACHE_RULE_COPIES_DIRS,
	SERVED_RULE_COPIES_DIR,
	servedApacheRuleCopyPaths,
	servedApacheRulesState,
	servedRuleCopyPaths,
	servedRulesState,
} from '../../src/core/media/served_rule_copies.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';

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

/**
 * W8 review1 #5 (RCX-087) — THE ROUND TRIP with the REAL expected hashes. The legs
 * above judge made-up hashes; here the generator (writeRuleFiles) writes the nginx
 * rules on a MARKED scratch media root, the two files are copied VERBATIM to where
 * the installer puts them (servedRuleCopyPaths), and servedRulesState judges them
 * with its DEFAULT expected hashes (protection.ts expectedNginxRuleHashes). A copy
 * of what the current config generates is current; after a config change (the
 * access mode) the same copy is stale. An expected-hash function that drifts from
 * the generator reads a current copy stale (or a stale one current): red.
 */
describe('generate → copy → judge with the default expected hashes (RCX-087)', () => {
	const scratch = mkdtempSync(join(tmpdir(), 'dedalo_served_copies_'));
	const mediaRoot = markMediaRoot(join(scratch, 'media'));
	const COPIES = servedRuleCopyPaths('zzsrv');

	beforeEach(() => {
		overrideMediaProtectionPathsForTests({
			mediaRoot,
			authStorePath: join(scratch, 'private', 'media_auth.json'),
		});
	});
	afterEach(() => {
		setServerState({ media_access_mode: null });
		overrideMediaProtectionPathsForTests(null);
	});
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	// The EL flavor's path: the Debian one (first) is absent, so the judge must look further.
	const APACHE_COPY = servedApacheRuleCopyPaths('zzsrv')[1] as string;

	/** Generate under `mode`, then copy the generated files verbatim (as the installer does). */
	function generateAndCopy(
		mode: 'private' | 'publication' | false,
	): (path: string) => string | null {
		setServerState({ media_access_mode: mode });
		expect(writeRuleFiles(mode === false ? 'off' : mode)).toBe(true);
		const generated = ruleFilePaths();
		if (generated === null) throw new Error('the scratch media root resolved no rule paths');
		const files: Record<string, string> = {
			[COPIES.server]: readFileSync(generated.nginx, 'utf8'),
			[COPIES.map]: readFileSync(generated.nginxMap, 'utf8'),
			[APACHE_COPY]: readFileSync(generated.htaccess, 'utf8'),
		};
		return (path) => files[path] ?? null;
	}

	for (const [mode, other] of [
		['private', 'publication'],
		['publication', 'private'],
	] as const) {
		test(`${mode}: a verbatim copy of what the generator wrote is current; after the mode moves to ${other} it is stale`, () => {
			const copied = generateAndCopy(mode);
			expect(servedRulesState('zzsrv', copied)).toMatchObject({
				kind: 'checked',
				stale: false,
				server: { exists: true, up_to_date: true },
				map: { exists: true, up_to_date: true },
			});
			// the config changes; the copies nginx serves do not
			setServerState({ media_access_mode: other });
			expect(servedRulesState('zzsrv', copied)).toMatchObject({
				kind: 'checked',
				stale: true,
				server: { up_to_date: false },
			});
		});
	}

	test('off: the hardening-only template is EXPECTED — a gated copy left behind is stale (RCX-245)', () => {
		// the engine writes the 'off' template in every mode, and the web server serves a copy
		// in every mode (the hardening is not the access gate): turning protection off is a
		// change the root refresh must carry, like any other
		const gated = generateAndCopy('private');
		setServerState({ media_access_mode: false });
		expect(servedRulesState('zzsrv', gated)).toMatchObject({
			kind: 'checked',
			stale: true,
			server: { up_to_date: false },
		});
		expect(servedApacheRulesState('zzsrv', gated)).toMatchObject({ stale: true });
		const off = generateAndCopy(false);
		expect(servedRulesState('zzsrv', off)).toMatchObject({ stale: false });
		expect(servedApacheRulesState('zzsrv', off)).toMatchObject({
			kind: 'checked',
			stale: false,
			conf: { path: APACHE_COPY, exists: true, up_to_date: true },
		});
	});

	for (const [mode, other] of [
		['private', 'publication'],
		['publication', false],
	] as const) {
		test(`Apache (RCX-245) ${mode}: a verbatim copy is current; after the mode moves to ${other} it is stale`, () => {
			const copied = generateAndCopy(mode);
			expect(servedApacheRulesState('zzsrv', copied)).toMatchObject({
				kind: 'checked',
				stale: false,
				conf: { up_to_date: true },
			});
			setServerState({ media_access_mode: other });
			expect(servedApacheRulesState('zzsrv', copied)).toMatchObject({
				stale: true,
				conf: { up_to_date: false },
			});
		});
	}

	test("Apache: the copy directories ARE the installer rows' rulesDir (one per OS flavor)", () => {
		const installerDirs = new Set(
			OS_ROWS.map((row) => row.web.apache.rulesDir.replace(/\/<i>$/, '')),
		);
		expect(new Set(SERVED_APACHE_RULE_COPIES_DIRS)).toEqual(installerDirs);
	});

	test('Apache: no copy, or no installer instance, is nothing to judge', () => {
		expect(APACHE_COPY).toBe('/etc/httpd/dedalo/zzsrv/media_protection.conf');
		expect(servedApacheRulesState('zzsrv', () => null)).toEqual({ kind: 'none' });
		expect(servedApacheRulesState(null, generateAndCopy('private'))).toEqual({ kind: 'none' });
	});
});

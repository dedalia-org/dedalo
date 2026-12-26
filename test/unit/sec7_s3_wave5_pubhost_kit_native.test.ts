/**
 * Wave S3-5 (B08_pubhost_kit) regression tests:
 *   SEC7-188: case-insensitive + swap/lock/AppleDouble prefix stripping in secret_policy.ts
 *   SEC7-189: secrets.ts removeHostSecrets secretsRootPresent()
 *   SEC7-190: media_copy_apply.ts hostTakesCopy() network-only fallback (probe.ts takesCopy() and
 *             its 24 h limit: publication_host_probe_native)
 *   SEC7-174: a home whose parent others can write is not given to root
 * The other ids of that wave are held in publication/host_agent/tests: SEC7-063 provision_lock and
 * provision_host_io, SEC7-170 provision_layout and provision_render_units, SEC7-172 init_act,
 * SEC7-174 composed with what is observed, init_observe.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homeCannotBeRoot } from '../../publication/host_agent/src/provision/init/draft.ts';
import {
	debianHost,
	declaredFresh,
} from '../../publication/host_agent/tests/fixtures/init_drafts.ts';
import {
	isSecretPath,
	isShippedSecretName,
} from '../../src/core/publication_host/secret_policy.ts';
import { hostTakesCopy } from '../../src/diffusion/targets/mediastore/media_copy_apply.ts';

describe('SEC7-188: secret_policy.ts case-insensitive and swap/lock/AppleDouble detection', () => {
	test('catches uppercase, swap, lock, AppleDouble, id_dsa, service_token, and credentials variants', () => {
		const mustCatch = [
			'.ENV',
			'.ENV.bak',
			'..env.swp',
			'.#.env',
			'._SERVICE_TOKEN',
			'SERVICE_TOKEN',
			'service_token',
			'SERVICE_TOKEN.bak',
			'CREDENTIALS',
			'credentials.json',
			'credentials.bak',
			'id_dsa',
			'id_dsa.pub',
			'ID_RSA',
			'SERVER_CONFIG_API.PHP.bak',
			'.server_config_api.php.swp',
			'#server_config_api.php#',
			'.#server_config_api.php',
			'._server_config_api.php',
		];
		for (const name of mustCatch) {
			expect(isShippedSecretName(`sub/${name}`), `expected secret match for ${name}`).toBe(true);
		}
		expect(isSecretPath('sub/id_dsa')).toBe(true);
		expect(isSecretPath('sub/SERVICE_TOKEN.bak')).toBe(true);
		expect(isSecretPath('sub/credentials.json')).toBe(true);
	});

	// RDA-447 / RDA-471: every secret name × every way an editor or a hand copies a file
	test('no copy of a credential, key or keystore passes, whatever its suffix', () => {
		const names = [
			...['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'jceks', 'ppk', 'kdbx'].map(
				(extension) => `site.${extension}`,
			),
			'SERVICE_TOKEN',
			'credentials',
			'id_rsa',
			'.env',
			'server_config_api.php',
			'_netrc',
			'.netrc',
			'.npmrc',
			'.pgpass',
			'pgpass.conf',
			'secring.gpg',
		];
		const copies: ((name: string) => string)[] = [
			(name) => name,
			(name) => name.toUpperCase(),
			(name) => `${name}~`,
			(name) => `${name}.bak`,
			(name) => `${name}.old`,
			(name) => `${name}.orig`,
			(name) => `${name}-2026`,
			(name) => `${name} copy`,
			(name) => `.${name}.swp`,
			(name) => `#${name}#`,
		];
		const paths = names.flatMap((name) => copies.map((copy) => `v2/${copy(name)}`));
		expect(paths.length).toBeGreaterThan(100);
		const passed = paths.filter((path) => !isShippedSecretName(path));
		expect(passed).toEqual([]);
	});

	test('code and public files that only resemble one still ship', () => {
		for (const name of ['keys.ts', 'monkey.ts', 'site.crt', 'credentialstore.ts', 'keystore.ts']) {
			expect(isShippedSecretName(`v2/${name}`), name).toBe(false);
		}
	});

	test('preserves exact .env.example exemption only', () => {
		expect(isSecretPath('.env.example')).toBe(false);
		expect(isShippedSecretName('publication/server_api/v2/.env.example')).toBe(false);
		expect(isShippedSecretName('..env.example.swp')).toBe(true);
		expect(isShippedSecretName('.ENV.EXAMPLE')).toBe(true);
	});
});

// the order of the write and its flag: by outcome in publication_host_pair_cli_native (commit)
describe('SEC7-189: secrets.ts secretsRootPresent()', () => {
	test('secrets.ts removeHostSecrets guards with secretsRootPresent()', () => {
		const src = readFileSync(
			join(import.meta.dir, '../../src/core/publication_host/secrets.ts'),
			'utf8',
		);
		const fnIdx = src.indexOf('export function removeHostSecrets(');
		expect(fnIdx).toBeGreaterThan(0);
		const body = src.slice(fnIdx, fnIdx + 240);
		expect(body).toContain('if (!secretsRootPresent()) return;');
	});
});

describe('SEC7-190: hostTakesCopy() fails closed on non-network errors', () => {
	test('returns true (fail-closed) on pairing_mismatch/auth/unconfigured even if lastState is n/a', async () => {
		for (const code of [
			'publication_host.pairing_mismatch',
			'publication_host.auth',
			'publication_host.unconfigured',
			'publication_host.registry_invalid',
		]) {
			const res = await hostTakesCopy('h1', {
				status: async () => {
					throw Object.assign(new Error(code), { code });
				},
				lastState: async () => 'n/a',
				markNotCopy: async () => {},
			});
			expect(res, `expected fail-closed true for ${code}`).toBe(true);
		}
	});

	test('falls back to lastState === n/a only on network unreachable / timeout errors', async () => {
		for (const code of [
			'publication_host.unreachable',
			'publication_host.timeout',
			'ECONNREFUSED',
		]) {
			const res = await hostTakesCopy('h1', {
				status: async () => {
					throw Object.assign(new Error(code), { code });
				},
				lastState: async () => 'n/a',
				markNotCopy: async () => {},
			});
			expect(res, `expected false for unreachable ${code}`).toBe(false);
		}
	});
});

describe('SEC7-174: the publication host never gives root a home another account can swap', () => {
	test('a parent of the site home that others can write is a reason', () => {
		const host = debianHost();
		const declared = {
			...declaredFresh(),
			ancestorProblems: new Map([['/home/example.org', [{ dir: '/home', text: 'zz writable' }]]]),
		};
		expect(homeCannotBeRoot('/home/example.org', host, null, declared)).toEqual([
			'/home (an ancestor of /home/example.org): zz writable',
		]);
	});
});

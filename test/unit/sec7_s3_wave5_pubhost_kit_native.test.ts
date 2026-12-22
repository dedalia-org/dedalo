/**
 * Wave S3-5 (B08_pubhost_kit) regression tests:
 *   SEC7-188: case-insensitive + swap/lock/AppleDouble prefix stripping in secret_policy.ts
 *   SEC7-189: pair_flow.ts wroteSecrets ordering + secrets.ts removeHostSecrets secretsRootPresent()
 *   SEC7-190: probe.ts takesCopy() & media_copy_apply.ts hostTakesCopy() network-only fallback + TTL
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSecretPath, isShippedSecretName } from '../../src/core/publication_host/secret_policy.ts';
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

	test('preserves exact .env.example exemption only', () => {
		expect(isSecretPath('.env.example')).toBe(false);
		expect(isShippedSecretName('publication/server_api/v2/.env.example')).toBe(false);
		expect(isShippedSecretName('..env.example.swp')).toBe(true);
		expect(isShippedSecretName('.ENV.EXAMPLE')).toBe(true);
	});
});

describe('SEC7-189: pair_flow.ts wroteSecrets ordering and secrets.ts secretsRootPresent()', () => {
	test('pair_flow.ts sets wroteSecrets only after writeHostSecrets succeeds', () => {
		const src = readFileSync(
			join(import.meta.dir, '../../src/core/publication_host/pair_flow.ts'),
			'utf8',
		);
		const callIdx = src.indexOf('writeHostSecrets(proved.name, token, bundlePem);');
		const flagIdx = src.indexOf('wroteSecrets = true;');
		expect(callIdx).toBeGreaterThan(0);
		expect(flagIdx).toBeGreaterThan(callIdx);
	});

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
		for (const code of ['publication_host.unreachable', 'publication_host.timeout', 'ECONNREFUSED']) {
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

describe('SEC7-063/169/170/171/172/173/174: publication host kit hardening checks', () => {
	test('probe.ts checks publication_host.unreachable/timeout and freshness TTL', () => {
		const src = readFileSync(
			join(import.meta.dir, '../../src/core/publication_host/probe.ts'),
			'utf8',
		);
		expect(src).toContain("code === 'publication_host.unreachable'");
		expect(src).toContain("code === 'publication_host.timeout'");
		expect(src).toContain('COPY_STATE_STALE_MS');
	});
	test('temp dir smoke (unused import guard)', () => {
		const dir = mkdtempSync(join(tmpdir(), 'sec7-w5-'));
		try {
			mkdirSync(join(dir, 'a'));
			writeFileSync(join(dir, 'a', 'f'), 'x');
			symlinkSync(join(dir, 'a'), join(dir, 'b'));
			expect(readFileSync(join(dir, 'b', 'f'), 'utf8')).toBe('x');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

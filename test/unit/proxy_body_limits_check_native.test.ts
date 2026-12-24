/**
 * Gate: THE WEB SERVER'S BODY LIMITS ARE RECORDED FOR THE ENGINE, AND CHECKED
 * (owner ruling 2026-12-06 — the post-install half of RCX-001 / D2).
 *
 * The proxy's limits are rendered from the engine's caps
 * (install/host/web/body_limits.ts). A cap raised after the site was written
 * changes the engine, not the proxy: bodies the engine would take die at the
 * proxy with a bare 413. So whoever renders the limits RECORDS them
 * (`DEDALO_PROXY_BODY_LIMITS`) and check_config compares the record with the
 * caps the engine runs with.
 *
 * Legs:
 *  (a) the record's form: exact round-trip, anything else refused (never guessed);
 *  (b) the comparison: unset → no check; equal → silent; a cap raised past the
 *      record → the error names the limit to set; lowered → reported; malformed
 *      → reported;
 *  (c) the record IS the render: the production drop-in's record equals the
 *      limits its own site carries (a raised fact, and a state frozen before it);
 *      each container stack records the limits its nginx render carries;
 *  (d) the live card: check_config get_value reports a mismatch between this
 *      process's record and its caps, and is silent when they agree.
 */

import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { readNumber, readOptionalString } from '../../src/config/readers.ts';
import { proxyBodyLimitErrors } from '../../src/core/area_maintenance/widgets/proxy_body_limits_check.ts';
import {
	ALL_WIDGET_MODULES,
	dispatchGetWidgetValue,
} from '../../src/core/area_maintenance/widgets/registry.ts';
import { dropinWrites } from '../../src/core/install/host/production/units.ts';
import { siteText } from '../../src/core/install/host/production/web.ts';
import { renderStackNginx } from '../../src/core/install/host/stack/files.ts';
import {
	DEFAULT_BODY_CAPS,
	DEFAULT_PROXY_LIMITS,
	type EngineBodyCaps,
	formatProxyBodyLimits,
	MIB,
	nginxSize,
	PROXY_LIMITS_KEY,
	type ProxyBodyLimits,
	parseProxyBodyLimits,
	proxyBodyLimits,
} from '../../src/core/install/host/web/body_limits.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { REPO_ROOT } from '../helpers/deploy_stack_corpus.ts';
import { HOST_VARIANTS, productionPlanCtx, stackPlanCtx } from '../helpers/install_host_scratch.ts';
import { PINNED_IDENTITY, pinInstallerIdentity } from '../helpers/installer_identity.ts';
import { requireSuiteMariadb, SUITE_MARIADB_DATABASES } from '../helpers/suite_mariadb.ts';

// The stack plan's image decisions follow the installer's release kind: pin a stable one.
pinInstallerIdentity(PINNED_IDENTITY.stable);

const RAISED: EngineBodyCaps = { jsonAuthBytes: 16 * MIB, uploadBytes: 512 * MIB };

// check_config's panel read probes the diffusion lang coherence (and the widget registry
// the diffusion server control), opening a pool per diffusion target: acquire the lane's
// suite MariaDB first (PUB-05) so those pools are proved to land there.
beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, SUITE_MARIADB_DATABASES());
}, 120_000); // a cold suite MariaDB lane installs and starts a server

describe('(a) the record form', () => {
	test('round-trips exactly; anything else is refused', () => {
		const text = formatProxyBodyLimits(DEFAULT_PROXY_LIMITS);
		expect(text).toBe('api=9437184,upload=301989888');
		expect(parseProxyBodyLimits(text)).toEqual(DEFAULT_PROXY_LIMITS);
		for (const bad of [
			'',
			'api=9437184',
			'upload=301989888,api=9437184',
			'api=9m,upload=288m',
			'api=0,upload=1',
			'api=-1,upload=1',
			'api=1.5,upload=1',
			'api=12345678901234567,upload=1',
			'api=1, upload=1',
		])
			expect(parseProxyBodyLimits(bad), bad).toBeNull();
	});
});

describe('(b) the comparison', () => {
	const recordOf = (limits: ProxyBodyLimits) => formatProxyBodyLimits(limits);

	test('unset: no check; equal: silent', () => {
		expect(proxyBodyLimitErrors(undefined, RAISED)).toEqual([]);
		expect(proxyBodyLimitErrors(recordOf(DEFAULT_PROXY_LIMITS), DEFAULT_BODY_CAPS)).toEqual([]);
		expect(proxyBodyLimitErrors(recordOf(proxyBodyLimits(RAISED)), RAISED)).toEqual([]);
	});

	test('a cap raised past the record names the limit to set', () => {
		const errors = proxyBodyLimitErrors(recordOf(DEFAULT_PROXY_LIMITS), RAISED);
		expect(errors).toHaveLength(2);
		const needed = proxyBodyLimits(RAISED);
		expect(errors[0]).toContain('SERVER_MAX_JSON_BODY_AUTH_BYTES');
		expect(errors[0]).toContain(
			`${needed.apiBytes} bytes (${nginxSize(needed.apiBytes)} on nginx)`,
		);
		expect(errors[0]).toContain('413');
		expect(errors[1]).toContain('SERVER_MAX_BODY_BYTES');
		expect(errors[1]).toContain(`${needed.uploadBytes} bytes`);
		// one cap only: one error
		expect(
			proxyBodyLimitErrors(recordOf(DEFAULT_PROXY_LIMITS), {
				...DEFAULT_BODY_CAPS,
				jsonAuthBytes: 16 * MIB,
			}),
		).toHaveLength(1);
	});

	test('a cap lowered below the record is reported; a malformed record is reported', () => {
		const lowered = proxyBodyLimitErrors(recordOf(proxyBodyLimits(RAISED)), DEFAULT_BODY_CAPS);
		expect(lowered).toHaveLength(2);
		expect(lowered[0]).toContain('admits');
		const malformed = proxyBodyLimitErrors('9m', DEFAULT_BODY_CAPS);
		expect(malformed).toHaveLength(1);
		expect(malformed[0]).toContain(PROXY_LIMITS_KEY);
		expect(malformed[0]).toContain(formatProxyBodyLimits(DEFAULT_PROXY_LIMITS));
	});
});

/** The record a set of drop-ins carries (the one Environment line naming the key). */
function recordIn(contents: readonly string[]): ProxyBodyLimits | null {
	const lines = contents.flatMap((text) =>
		text.split('\n').filter((line) => line.includes(`${PROXY_LIMITS_KEY}=`)),
	);
	expect(lines, 'exactly one record across the drop-ins').toHaveLength(1);
	const value = /^Environment="DEDALO_PROXY_BODY_LIMITS=(.*)"$/.exec(lines[0] ?? '');
	return parseProxyBodyLimits(value?.[1] ?? '');
}

/** The two limits an nginx text states (its client_max_body_size values, distinct, sorted). */
function nginxLimitsIn(text: string): string[] {
	return [
		...new Set([...text.matchAll(/client_max_body_size (\S+);/g)].map((m) => m[1] as string)),
	].sort();
}

describe('(c) the record IS the render', () => {
	test('production: the drop-in records what the site was rendered with', () => {
		const variants = HOST_VARIANTS.filter(
			(variant) => variant.web === 'nginx' || variant.web === 'apache',
		);
		expect(variants.length).toBeGreaterThan(1);
		const cert = { fullchain: '/zz/fullchain.pem', key: '/zz/privkey.pem' };
		for (const variant of variants) {
			const base = productionPlanCtx(variant);
			for (const facts of [
				{ ...base.facts, bodyCaps: RAISED },
				{ ...base.facts, bodyCaps: undefined },
			]) {
				const ctx = { ...base, facts };
				const caps = facts.bodyCaps ?? DEFAULT_BODY_CAPS;
				const record = recordIn(dropinWrites(ctx).map((write) => String(write.content)));
				expect(record, variant.web).toEqual(proxyBodyLimits(caps));
				const site = siteText(ctx, cert);
				const limits = record as ProxyBodyLimits;
				if (variant.web === 'nginx')
					expect(nginxLimitsIn(site)).toEqual(
						[nginxSize(limits.apiBytes), nginxSize(limits.uploadBytes)].sort(),
					);
				else {
					expect(site).toContain(`-gt ${limits.apiBytes} `);
					expect(site).toContain(`-gt ${limits.uploadBytes}"`);
				}
			}
		}
	});

	test('each container stack records the limits its nginx carries', () => {
		const record = formatProxyBodyLimits(DEFAULT_PROXY_LIMITS);
		for (const file of ['docker-compose.yml', 'docker-compose.simple.yml']) {
			const lines = readFileSync(join(REPO_ROOT, file), 'utf8')
				.split('\n')
				.filter((line) => line.includes(`${PROXY_LIMITS_KEY}:`));
			expect(lines, file).toEqual([
				`      ${PROXY_LIMITS_KEY}: \${${PROXY_LIMITS_KEY}:-${record}}`,
			]);
		}
		const site = renderStackNginx(
			stackPlanCtx({
				route: 'docker',
				entity: 'zzblchk',
				server_name: 'dedalo.example.org',
				tls_mode: 'local_ca',
			}),
		);
		expect(nginxLimitsIn(site)).toEqual(
			[
				nginxSize(DEFAULT_PROXY_LIMITS.apiBytes),
				nginxSize(DEFAULT_PROXY_LIMITS.uploadBytes),
			].sort(),
		);
	});
});

describe('(d) the live check_config card', () => {
	const ADMIN = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as Principal;
	const saved = process.env[PROXY_LIMITS_KEY];
	afterEach(() => {
		if (saved === undefined) delete process.env[PROXY_LIMITS_KEY];
		else process.env[PROXY_LIMITS_KEY] = saved;
	});

	async function cardErrors(): Promise<string[]> {
		const answer = (await dispatchGetWidgetValue(ADMIN, { model: 'check_config' })) as {
			data: { findings?: string[] };
			errors?: string[];
		};
		// The lines also travel in the payload: the folded card reads nothing else (RDA-936).
		const eager = ALL_WIDGET_MODULES.find(
			(widget) => widget.spec.id === 'check_config',
		)?.eagerValue;
		if (eager === undefined) throw new Error('check_config has no folded-card value');
		const folded = (await eager()) as { findings?: string[] } | null;
		expect(answer.data.findings).toEqual(answer.errors ?? []);
		expect(folded?.findings).toEqual(answer.errors ?? []);
		return (answer.errors ?? []).filter((line) => /web server|DEDALO_PROXY_BODY_LIMITS/.test(line));
	}

	const live: EngineBodyCaps = {
		jsonAuthBytes: config.ops.apiJsonBodyAuthBytes,
		uploadBytes: readNumber('SERVER_MAX_BODY_BYTES'),
	};

	test('a record matching the live caps: silent; unset: silent', async () => {
		process.env[PROXY_LIMITS_KEY] = formatProxyBodyLimits(proxyBodyLimits(live));
		expect(await cardErrors()).toEqual([]);
		// UNSET, whatever ../private/.env says: readEnv falls back to the file when the
		// process has no value, so a bare delete could leave a record in force. An empty
		// value shadows the file, and the catalog reads it as unset (emptyIsUnset).
		process.env[PROXY_LIMITS_KEY] = '';
		expect(readOptionalString(PROXY_LIMITS_KEY)).toBeUndefined();
		expect(await cardErrors()).toEqual([]);
	}, 30_000);

	test('a record below the live caps (raised after install): the card names the limit', async () => {
		const below: ProxyBodyLimits = {
			apiBytes: proxyBodyLimits(live).apiBytes - MIB,
			uploadBytes: proxyBodyLimits(live).uploadBytes,
		};
		process.env[PROXY_LIMITS_KEY] = formatProxyBodyLimits(below);
		const errors = await cardErrors();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain(`${proxyBodyLimits(live).apiBytes} bytes`);
	}, 30_000);
});

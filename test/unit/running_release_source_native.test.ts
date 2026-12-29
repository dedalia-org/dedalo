/**
 * WHERE THE RUNNING RELEASE CAN BE DOWNLOADED (src/core/update/running_release_source.ts):
 * the configured code servers decide, in their order, and only one that PUBLISHES the running
 * version is offered. Hermetic: the transport is a stand-in keyed by URL.
 */

import { describe, expect, test } from 'bun:test';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	type RunningReleaseDeps,
	type RunningReleaseSource,
	rememberedReleaseSource,
	runningReleaseSource,
} from '../../src/core/update/running_release_source.ts';

const api = (origin: string) => ({ url: `${origin}/dedalo/core/api/v1/json/` });
const MASTER = 'https://master7.dedalo.dev';
const BETA = 'https://beta7.dedalo.dev';
const OWN = 'https://code.museum.test';
const SIDECAR = `${'c0'.repeat(32)}  archive.zip\n`;

/** Servers that publish exactly `published`; `silent` origins never answer. */
function world(
	version: string,
	origins: string[],
	published: string[],
	silent: string[] = [],
): { deps: RunningReleaseDeps; asked: string[] } {
	const asked: string[] = [];
	const deps: RunningReleaseDeps = {
		version,
		servers: origins.map(api),
		fetchText: async (target) => {
			const url = String(target);
			asked.push(url);
			if (silent.some((origin) => url.startsWith(origin))) {
				throw new DedaloError('security.outbound_failed', { message: 'timed out' });
			}
			if (published.includes(url)) return SIDECAR;
			throw new DedaloError('security.outbound_failed', {
				message: 'HTTP 404',
				coordinates: { status: 404 },
			});
		},
	};
	return { deps, asked };
}

describe('the running release on the configured code servers', () => {
	test('a release candidate only beta7 publishes: beta7’s link, though master7 is configured first', async () => {
		const url = `${BETA}/dedalo/install/code/7.0.0/7.0.0-rc.1.zip`;
		const { deps, asked } = world('7.0.0-rc.1', [MASTER, BETA], [`${url}.sha256`]);
		expect(await runningReleaseSource(deps)).toEqual({
			version: '7.0.0-rc.1',
			dev: false,
			archive: { url, host: 'beta7.dedalo.dev', official: true },
			checked: [
				{ host: 'master7.dedalo.dev', outcome: 'not_published' },
				{ host: 'beta7.dedalo.dev', outcome: 'published' },
			],
		});
		expect(asked).toHaveLength(2);
	});

	test('the stable release both publish: the FIRST configured server, whichever it is', async () => {
		const path = '/dedalo/install/code/7.0.0/7.0.0.zip';
		const published = [`${MASTER}${path}.sha256`, `${BETA}${path}.sha256`];
		for (const [origins, first] of [
			[[MASTER, BETA], MASTER],
			[[BETA, MASTER], BETA],
		] as const) {
			const { deps } = world('7.0.0', [...origins], published);
			expect((await runningReleaseSource(deps)).archive?.url).toBe(`${first}${path}`);
		}
	});

	test('a server that is not an official one is offered, and said not to be', async () => {
		const url = `${OWN}/dedalo/install/code/7.0.1/7.0.1.zip`;
		const { deps } = world('7.0.1', [OWN], [`${url}.sha256`]);
		expect((await runningReleaseSource(deps)).archive).toEqual({
			url,
			host: 'code.museum.test',
			official: false,
		});
	});

	test('nowhere published: no link, and each server’s own reason', async () => {
		const { deps, asked } = world(
			'7.0.0-rc.2',
			[MASTER, BETA, 'http://localhost:3500'],
			[],
			[BETA],
		);
		expect(await runningReleaseSource(deps)).toEqual({
			version: '7.0.0-rc.2',
			dev: false,
			archive: null,
			checked: [
				{ host: 'master7.dedalo.dev', outcome: 'not_published' },
				{ host: 'beta7.dedalo.dev', outcome: 'no_answer' },
				{ host: 'localhost:3500', outcome: 'not_https' },
			],
		});
		expect(asked.some((url) => url.startsWith('http:'))).toBe(false);
		expect((await runningReleaseSource(world('7.0.0', [], []).deps)).archive).toBeNull();
	});

	test('an answer that is no digest publishes nothing', async () => {
		const { deps } = world('7.0.0', [MASTER], []);
		const page = { ...deps, fetchText: async () => '<html>sign in</html>' };
		expect((await runningReleaseSource(page)).checked[0]?.outcome).toBe('not_published');
	});

	test('a server that answers an error is not said to be silent', async () => {
		const { deps } = world('7.0.0', [MASTER], []);
		const failing = {
			...deps,
			fetchText: async () => {
				throw new DedaloError('security.outbound_failed', { coordinates: { status: 503 } });
			},
		};
		expect((await runningReleaseSource(failing)).checked[0]?.outcome).toBe('refused');
	});

	test('a later server that never answers is not waited for', async () => {
		const url = `${BETA}/dedalo/install/code/7.0.0/7.0.0.zip`;
		const { deps } = world('7.0.0', [BETA, OWN], [`${url}.sha256`]);
		const fetchText: RunningReleaseDeps['fetchText'] = (target, options) =>
			String(target).startsWith(OWN) ? new Promise(() => {}) : deps.fetchText(target, options);
		const source = await runningReleaseSource({ ...deps, fetchText });
		expect(source.archive?.url).toBe(url);
		expect(source.checked).toEqual([{ host: 'beta7.dedalo.dev', outcome: 'published' }]);
	});

	test('the panel asks once: loads share a lookup and its answer, for as long as it stands', async () => {
		let clock = Date.now() + 10 ** 9; // after anything another test left remembered
		let asked = 0;
		const answers = (archive: RunningReleaseSource['archive']) => async () => {
			asked += 1;
			return { version: '7.0.0', dev: false, archive, checked: [] };
		};
		const load = (ask: () => Promise<RunningReleaseSource>) =>
			rememberedReleaseSource(ask, () => clock);
		const nowhere = answers(null);
		await Promise.all([load(nowhere), load(nowhere)]);
		clock += 59_000;
		await load(nowhere);
		expect(asked).toBe(1);
		clock += 2_000; // over a minute: a server may have published it since
		const found = answers({ url: `${BETA}/x.zip`, host: 'beta7.dedalo.dev', official: true });
		expect((await load(found)).archive).not.toBeNull();
		clock += 9 * 60_000;
		await load(found);
		expect(asked).toBe(2);
		clock += 2 * 60_000;
		await expect(load(() => Promise.reject(new Error('lookup broke')))).rejects.toThrow('broke');
		await load(found); // a failure is not remembered
		expect(asked).toBe(3);
	});

	test('a developer build is said to be one', async () => {
		const url = `${BETA}/dedalo/install/code/7.0.0/7.0.0-dev.zip`;
		const { deps } = world('7.0.0-dev', [BETA], [`${url}.sha256`]);
		expect(await runningReleaseSource(deps)).toMatchObject({ dev: true, archive: { url } });
	});
});

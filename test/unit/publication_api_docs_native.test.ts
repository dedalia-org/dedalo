/**
 * The Publication server API widget's docs launchers come from the PAIRING
 * (WC-2026-11-28-publication-api-docs-from-pairing). Measured 2026-11-28: the one
 * "Open API v2 docs" button opened `<DEDALO_PUBLICATION_API_V2_URL>/docs`, and a
 * root-relative value (`/dedalo/publication/server_api/v2`) sent the browser to the WORK
 * host — a 404 — while the paired publication host was elsewhere.
 *
 * Legs:
 *  1. pure builder: two paired hosts, a CUSTOM and a DEFAULT v2 path → exact URLs;
 *  2. path source: a host paired from a panel draft (v1_and_v2) derives its paths from that
 *     draft (v1 button present, paths_from 'draft'); a host with no draft gets the agent's
 *     defaults and NO v1 (unknown), paths_from 'default'; a host without public_url gets none;
 *  3. the loader over the real stores (scratch publication-hosts base): same result, and an
 *     unreadable registry is NAMED, never an empty "nothing paired";
 *  4. DEDALO_PUBLICATION_API_V2_URL stays as an absolute override; a root-relative value is
 *     refused loudly with the reason (it could only name the work host).
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_API_PATHS } from '../../publication/host_agent/src/provision/layout.ts';
import { readPublicationApiV2Url } from '../../src/config/readers.ts';
import {
	hostApiPaths,
	loadPublicationApiDocs,
	publicationApiDocs,
} from '../../src/core/area_maintenance/widgets/publication_api.ts';
import { loadDefaultDeps } from '../../src/core/area_maintenance/widgets/publication_hosts.ts';
import * as draftsStore from '../../src/core/publication_host/drafts.ts';
import {
	proposeDraft,
	type StoredDraft,
	updateDrafts,
} from '../../src/core/publication_host/drafts.ts';
import { publicUrlFromDrafts } from '../../src/core/publication_host/pair_flow.ts';
import * as registryStore from '../../src/core/publication_host/registry.ts';
import {
	loadRegistry,
	type PublicationHostRecord,
	type RegistryFile,
	registryPath,
	saveRegistry,
} from '../../src/core/publication_host/registry.ts';
import { useScratchPublicationHostsBase } from '../helpers/publication_host_fixtures.ts';

function host(overrides: Partial<PublicationHostRecord> = {}): PublicationHostRecord {
	return {
		name: 'pub_main',
		instance: 'museum',
		fingerprint: 'a'.repeat(64),
		address: { kind: 'tls', host: '10.0.0.5', port: 8471 },
		public_url: 'https://www.museum.example',
		qualities: null,
		probe: { published: null, unpublished: null },
		paired_at: '2026-11-28T10:00:00.000Z',
		...overrides,
	};
}

/** A panel draft (two machines, copy media) and the registry record its pairing wrote. */
function pairedDraftSituation(apis: 'v1_and_v2' | 'v2_only' = 'v1_and_v2'): {
	stored: StoredDraft;
	record: PublicationHostRecord;
} {
	const { name, draft } = proposeDraft(
		{
			domain: 'archive.example.org',
			machines: 'two',
			listenHost: '10.0.0.7',
			apis,
			engineAccount: null,
			mediaRoot: null,
		},
		{ drafts: [], registry: { version: 1, hosts: [] } },
	);
	if (draft.listen.kind !== 'tls') throw new Error('expected a TLS draft');
	// A two-machine proposal leaves the host's media dir for the operator to fill.
	draft.media = { mode: 'copy', root: '/srv/dedalo_media' };
	const stored: StoredDraft = {
		name,
		created_at: '2026-11-28T09:00:00.000Z',
		created_by: -1,
		draft,
	};
	const record = host({
		name,
		instance: draft.instance,
		address: { kind: 'tls', host: draft.listen.host, port: draft.listen.port },
		public_url: 'https://archive.example.org',
	});
	return { stored, record };
}

describe('pairing records the public address the panel draft already knows', () => {
	test("first pairing: https://<the draft's site domain>; no matching draft, or another listener: null", () => {
		const { stored, record } = pairedDraftSituation();
		expect(publicUrlFromDrafts(record.instance, record.address, [stored])).toBe(
			'https://archive.example.org',
		);
		expect(publicUrlFromDrafts(record.instance, record.address, [])).toBeNull();
		expect(publicUrlFromDrafts('other_instance', record.address, [stored])).toBeNull();
		expect(
			publicUrlFromDrafts(record.instance, { kind: 'tls', host: '10.9.9.9', port: 8471 }, [stored]),
		).toBeNull();
	});
});

/** The entries without their whole address list (held by its own assertions). */
const withoutUrls = (docs: readonly { urls: unknown }[]) =>
	docs.map(({ urls: _urls, ...rest }) => rest);

describe('publicationApiDocs (pure)', () => {
	test('two paired hosts, custom and default v2 path → exact URLs', () => {
		const registry: RegistryFile = {
			version: 1,
			hosts: [
				host({ name: 'pub_custom', public_url: 'https://mujerymemoria.org' }),
				host({ name: 'pub_default', instance: 'other', public_url: 'https://pub.example.org' }),
			],
		};
		const docs = publicationApiDocs(registry, [], (record) =>
			record.name === 'pub_custom'
				? { v1: '/api/v1', v2: '/api/v2', from: 'draft' }
				: { v1: null, v2: DEFAULT_API_PATHS.v2, from: 'default' },
		);
		// Every entry also carries init's whole list (10 v2 addresses, +1 when v1 is served).
		expect(docs.map((entry) => entry.urls.length)).toEqual([12, 10]);
		expect(docs[0]?.urls[0]).toEqual({
			id: 'v2.health',
			api: 'v2',
			url: 'https://mujerymemoria.org/api/v2/health',
			kind: 'json',
			loaded_by: null,
		});
		expect(withoutUrls(docs)).toEqual([
			{
				name: 'pub_custom',
				public_url: 'https://mujerymemoria.org',
				v2_docs_url: 'https://mujerymemoria.org/api/v2/docs',
				v1_docs_url: 'https://mujerymemoria.org/api/v1/docu/ui/',
				paths_from: 'draft',
			},
			{
				name: 'pub_default',
				public_url: 'https://pub.example.org',
				v2_docs_url: 'https://pub.example.org/dedalo/publication/server_api/v2/docs',
				v1_docs_url: null,
				paths_from: 'default',
			},
		]);
	});

	test('paths: paired draft → its derivation (v1 served); no draft → defaults, no v1; no public_url → no button', () => {
		const { stored, record } = pairedDraftSituation();
		const bare = host({
			name: 'pub_bare',
			instance: 'bare',
			public_url: 'https://bare.example.org',
		});
		const noUrl = host({ name: 'pub_nourl', instance: 'nourl', public_url: null });
		const registry: RegistryFile = { version: 1, hosts: [record, bare, noUrl] };

		expect(hostApiPaths(record, registry, [stored])).toEqual({
			v1: DEFAULT_API_PATHS.v1,
			v2: DEFAULT_API_PATHS.v2,
			from: 'draft',
		});
		expect(withoutUrls(publicationApiDocs(registry, [stored]))).toEqual([
			{
				name: record.name,
				public_url: 'https://archive.example.org',
				v2_docs_url: 'https://archive.example.org/dedalo/publication/server_api/v2/docs',
				v1_docs_url: 'https://archive.example.org/dedalo/publication/server_api/v1/docu/ui/',
				paths_from: 'draft',
			},
			{
				name: 'pub_bare',
				public_url: 'https://bare.example.org',
				v2_docs_url: 'https://bare.example.org/dedalo/publication/server_api/v2/docs',
				v1_docs_url: null,
				paths_from: 'default',
			},
			{
				name: 'pub_nourl',
				public_url: null,
				v2_docs_url: null,
				v1_docs_url: null,
				paths_from: 'default',
			},
		]);
	});

	test('a v2-only paired draft offers no v1 button', () => {
		const { stored: v2Only, record } = pairedDraftSituation('v2_only');
		const registry: RegistryFile = { version: 1, hosts: [record] };
		expect(publicationApiDocs(registry, [v2Only])[0]).toMatchObject({
			v1_docs_url: null,
			paths_from: 'draft',
		});
	});
});

describe('loadPublicationApiDocs (the stores)', () => {
	let scratch: { base: string; dispose: () => void };
	beforeEach(() => {
		scratch = useScratchPublicationHostsBase();
	});
	afterEach(() => scratch.dispose());

	test('nothing paired → no buttons, no problem', async () => {
		expect(await loadPublicationApiDocs()).toEqual({ docs: [], problem: null });
	});

	test('registry + drafts on disk → the paired hosts’ launchers', async () => {
		const { stored, record } = pairedDraftSituation();
		const bare = host({
			name: 'pub_bare',
			instance: 'bare',
			public_url: 'https://bare.example.org',
		});
		saveRegistry({ version: 1, hosts: [record, bare] });
		updateDrafts(() => ({ version: 1, drafts: [stored] }));
		const { docs, problem } = await loadPublicationApiDocs();
		expect(problem).toBeNull();
		expect(docs.map((entry) => [entry.v2_docs_url, entry.v1_docs_url, entry.paths_from])).toEqual([
			[
				'https://archive.example.org/dedalo/publication/server_api/v2/docs',
				'https://archive.example.org/dedalo/publication/server_api/v1/docu/ui/',
				'draft',
			],
			['https://bare.example.org/dedalo/publication/server_api/v2/docs', null, 'default'],
		]);
	});

	test('an unreadable registry is named, never "nothing paired"', async () => {
		writeFileSync(registryPath(), 'not json', { mode: 0o600 });
		expect(await loadPublicationApiDocs()).toEqual({
			docs: [],
			problem: { store: 'registry', reason: 'invalid_json' },
		});
	});

	// P2-23: a store failure that is not the store's own typed refusal is named by a fixed
	// word — never by a field of the unknown thrown value (here a driver-ish sentence).
	const UNTYPED = () => {
		throw Object.assign(new TypeError('password=zz at /srv/zz_private'), { reason: 'zz_raw' });
	};

	test('an UNTYPED registry failure is "unexpected", never a field of the thrown value', async () => {
		const spy = spyOn(registryStore, 'loadRegistry').mockImplementation(UNTYPED);
		try {
			expect(await loadPublicationApiDocs()).toEqual({
				docs: [],
				problem: { store: 'registry', reason: 'unexpected' },
			});
		} finally {
			spy.mockRestore();
		}
	});

	test('an UNTYPED drafts failure is "unexpected" (default-path buttons kept)', async () => {
		const { record } = pairedDraftSituation();
		saveRegistry({ version: 1, hosts: [record] });
		const spy = spyOn(draftsStore, 'loadDrafts').mockImplementation(UNTYPED);
		try {
			const { docs, problem } = await loadPublicationApiDocs();
			expect(problem).toEqual({ store: 'drafts', reason: 'unexpected' });
			expect(docs).toHaveLength(1);
		} finally {
			spy.mockRestore();
		}
	});

	test('unreadable drafts → default-path buttons + the drafts problem, said as drafts_unreadable (P2-22)', async () => {
		const { record } = pairedDraftSituation();
		saveRegistry({ version: 1, hosts: [record] });
		writeFileSync(join(scratch.base, 'publication_host_drafts.json'), '{', { mode: 0o600 });
		const { docs, problem } = await loadPublicationApiDocs();
		expect(problem).toEqual({ store: 'drafts', reason: 'invalid' });
		expect(docs).toHaveLength(1);
		expect(docs[0]).toMatchObject({
			v2_docs_url: 'https://archive.example.org/dedalo/publication/server_api/v2/docs',
			v1_docs_url: null,
			paths_from: 'drafts_unreadable',
		});
	});

	test('P2-22 the panel rows door: unreadable drafts are drafts_unreadable, never "no draft paired"', async () => {
		const { record } = pairedDraftSituation();
		saveRegistry({ version: 1, hosts: [record] });
		writeFileSync(join(scratch.base, 'publication_host_drafts.json'), '{', { mode: 0o600 });
		const deps = await loadDefaultDeps();
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const docs = deps.publicApiDocs(loadRegistry());
			expect(docs.map((entry) => [entry.name, entry.paths_from, entry.v1_docs_url])).toEqual([
				[record.name, 'drafts_unreadable', null],
			]);
		} finally {
			warn.mockRestore();
		}
	});
});

describe('DEDALO_PUBLICATION_API_V2_URL (the override)', () => {
	const V2 = 'DEDALO_PUBLICATION_API_V2_URL';
	const saved = process.env[V2];
	afterEach(() => {
		if (saved === undefined) delete process.env[V2];
		else process.env[V2] = saved;
	});
	const readV2 = (value: string) => {
		process.env[V2] = value;
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const url = readPublicationApiV2Url(V2);
			return { url, logged: errors.mock.calls.map((call) => String(call[0])) };
		} finally {
			errors.mockRestore();
		}
	};

	test('an absolute http(s) address stays the override (trailing slash dropped)', () => {
		expect(readV2('https://mujerymemoria.org/dedalo/publication/server_api/v2/')).toEqual({
			url: 'https://mujerymemoria.org/dedalo/publication/server_api/v2',
			logged: [],
		});
	});

	test('a root-relative value is refused with its reason (the measured install value)', () => {
		const { url, logged } = readV2('/dedalo/publication/server_api/v2');
		expect(url).toBeNull();
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain('root-relative');
		expect(logged[0]).toContain('work');
	});
});

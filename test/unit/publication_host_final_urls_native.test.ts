/**
 * THE END IS PROVED FROM OUTSIDE — the engine's half (clarity plan P4, 2026-11-29).
 *
 *  1. PANEL ⇄ INIT: the two documentation addresses the panel's buttons open for a paired host
 *     are entries of the list `provision init` fetches through the web server on its last
 *     screen, and the host's card (publication_hosts widget `public_api`) shows that whole list —
 *     one derivation (the agent's provision/public_urls.ts), built here for the SAME panel draft
 *     on both sides: init from the layout that draft derives to and the vhost it judged, the
 *     panel from the registry record the pairing wrote (pair_flow.ts recordedPublicUrl: init's
 *     `--public-url`, its siteOrigin). FULL origins are compared — scheme and port too: a vhost
 *     on 8443, or without TLS, is not `https://<domain>` (review 2026-11-29).
 *  2. THE ENTITY: the draft FILE the panel writes (the one-machine block, the kit's
 *     draft.json) carries this work system's entity name, the agent's own parser accepts it,
 *     and a name outside init's grammar is left out instead of making init refuse the draft.
 *  3. THE REFERENCE DRAFTS of the agent's question ratchet (tests/fixtures/init_drafts.ts
 *     PANEL_ONE_MACHINE_DRAFT, v2 only, and PANEL_ONE_MACHINE_DRAFT_V1_V2) have exactly the keys
 *     the panel writes for one machine.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDraft } from '../../publication/host_agent/src/provision/init/draft_schema.ts';
import {
	buildFinalScreen,
	finalScreenLines,
	siteOrigin,
} from '../../publication/host_agent/src/provision/init/final_screen.ts';
import type { Vhost } from '../../publication/host_agent/src/provision/init/types.ts';
import {
	DOCS_PAGE_ID,
	publicUrlOf,
	V1_PUBLIC_ENTRIES,
	V2_PUBLIC_ENTRIES,
} from '../../publication/host_agent/src/provision/public_urls.ts';
import { envelopePcre } from '../../publication/host_agent/src/rules/directives.ts';
import {
	PANEL_ONE_MACHINE_DRAFT,
	PANEL_ONE_MACHINE_DRAFT_V1_V2,
} from '../../publication/host_agent/tests/fixtures/init_drafts.ts';
import { publicationApiDocs } from '../../src/core/area_maintenance/widgets/publication_api.ts';
import { publicApiPanelOf } from '../../src/core/area_maintenance/widgets/publication_hosts.ts';
import { buildNginxMap } from '../../src/core/media/protection.ts';
import {
	deriveDraft,
	draftEntity,
	draftFileJson,
	draftJson,
	type InstallSource,
	oneMachineDraftJson,
	type PanelDraft,
	proposeDraft,
	type StoredDraft,
} from '../../src/core/publication_host/drafts.ts';
import {
	publicUrlFromDrafts,
	recordedPublicUrl,
} from '../../src/core/publication_host/pair_flow.ts';
import type {
	PublicationHostRecord,
	RegistryFile,
} from '../../src/core/publication_host/registry.ts';
import { engineMediaFolders } from '../../src/core/publication_host/rules.ts';

const EMPTY: RegistryFile = { version: 1, hosts: [] };
const SOURCE: InstallSource = {
	root: '/home/dedalo/v7/master_dedalo',
	bun: '/home/dedalo/.bun/bin/bun',
	user: 'ded_museo',
	privateDir: '/home/dedalo/v7/private',
	entity: 'museo',
};

/** One machine, as the panel proposes it. */
function oneMachine(apis: 'v1_and_v2' | 'v2_only'): { name: string; draft: PanelDraft } {
	return proposeDraft(
		{
			domain: 'example.org',
			machines: 'one',
			listenHost: '',
			apis,
			engineAccount: 'ded_museo',
			mediaRoot: '/srv/dedalo_media',
			databases: ['web_museum'],
		},
		{ drafts: [], registry: EMPTY },
	);
}

/** The vhost init judged for the site: what its scheme and port make of the origin. */
function vhostOn(port: number, ssl: boolean): Vhost {
	return {
		file: '/etc/apache2/sites-enabled/example.org.conf',
		realpath: '/etc/apache2/sites-enabled/example.org.conf',
		line: 1,
		endLine: 20,
		addresses: ['*'],
		port,
		ssl,
		redirectOnly: false,
		serverName: 'example.org',
		matchedBy: 'servername',
		documentRoot: '/var/www/html',
		errorLog: null,
		accessLogs: [],
		fpmHandler: null,
		ourReference: true,
		manualLines: [],
		fileSha: 'x',
		fileTrust: [],
	};
}

/** The vhosts init accepts for a site (draft.ts never refuses a port or a vhost without TLS). */
const VHOSTS: readonly {
	readonly label: string;
	readonly vhost: Vhost | null;
	readonly origin: string;
}[] = [
	{ label: 'no vhost found (the default)', vhost: null, origin: 'https://example.org' },
	{ label: 'TLS on 443', vhost: vhostOn(443, true), origin: 'https://example.org' },
	{ label: 'TLS on 8443', vhost: vhostOn(8443, true), origin: 'https://example.org:8443' },
	{ label: 'no TLS, on 80', vhost: vhostOn(80, false), origin: 'http://example.org' },
	{ label: 'no TLS, on 8080', vhost: vhostOn(8080, false), origin: 'http://example.org:8080' },
];

/**
 * The draft stored, and the registry record its pairing writes — public_url exactly as pair_flow
 * records it from init's `--public-url` (init: siteOrigin of the vhost it judged; pair.ts passes
 * it on every pairing command) over the draft's guess.
 */
function paired(
	apis: 'v1_and_v2' | 'v2_only',
	initOrigin: string | null,
): {
	stored: StoredDraft;
	registry: RegistryFile;
} {
	const { name, draft } = oneMachine(apis);
	const stored: StoredDraft = {
		name,
		created_at: '2026-11-29T09:00:00.000Z',
		created_by: -1,
		draft,
	};
	const address = { kind: 'unix' as const, path: '/run/dedalo_publication_host/x/agent.sock' };
	const record = {
		name,
		instance: draft.instance,
		fingerprint: 'a'.repeat(64),
		address,
		public_url: recordedPublicUrl(null, initOrigin, () =>
			publicUrlFromDrafts(draft.instance, address as never, [stored]),
		),
		qualities: null,
		probe: { published: null, unpublished: null },
		paired_at: '2026-11-29T10:00:00.000Z',
	} as unknown as PublicationHostRecord;
	return { stored, registry: { version: 1, hosts: [record] } };
}

describe("PANEL ⇄ INIT: the panel's documentation buttons open addresses init fetched", () => {
	for (const apis of ['v1_and_v2', 'v2_only'] as const) {
		for (const { label, vhost, origin } of VHOSTS) {
			test(`${apis}, ${label}: the same draft, both sides — every panel address is init's, FULL origin included`, () => {
				const { stored } = paired(apis, null);
				// init's side: the layout that draft derives to, the screen run.ts builds from it.
				const derived = deriveDraft(stored.draft);
				if (!('layout' in derived)) throw new Error(derived.issue.message);
				const initOrigin = siteOrigin(derived.layout, vhost);
				expect(initOrigin).toBe(origin);
				const { registry } = paired(apis, initOrigin);
				const [entry] = publicationApiDocs(registry, [stored]);
				if (entry === undefined) throw new Error('the paired host has no docs entry');
				expect(entry.paths_from).toBe('draft');
				expect(entry.public_url).toBe(origin);
				const fetched: string[] = [];
				const screen = buildFinalScreen(
					{
						layout: derived.layout,
						vhost,
						accounts: [],
						pairing: 'paired',
						pairName: stored.name,
						rerun: 'sh install.sh x',
					},
					{
						probe: (request) => {
							// The address the request stands for, as a visitor types it: scheme, name, port, path.
							const standard = request.port === (request.scheme === 'https' ? 443 : 80);
							fetched.push(
								`${request.scheme}://${request.domain}${standard ? '' : `:${request.port}`}${request.path}`,
							);
							return { code: 0, stdout: '200\ttext/html\t', stderr: '' };
						},
						grants: () => ({ code: 1, stdout: '', stderr: '' }),
						databases: () => ({ code: 1, stdout: '', stderr: '' }),
						exists: () => true,
					},
				);
				// EQUALITY: the panel's v2 (and v1) address IS init's entry, and init really fetched it.
				expect(entry.v2_docs_url).toBe(publicUrlOf(screen.urls, DOCS_PAGE_ID.v2));
				expect(entry.v1_docs_url).toBe(publicUrlOf(screen.urls, DOCS_PAGE_ID.v1));
				expect(entry.v2_docs_url?.startsWith(`${origin}/`)).toBe(true);
				expect(fetched).toContain(entry.v2_docs_url as string);
				expect(entry.v1_docs_url === null).toBe(apis === 'v2_only');
				if (entry.v1_docs_url !== null) expect(fetched).toContain(entry.v1_docs_url);
				// …and the last screen prints that very address.
				expect(finalScreenLines(screen).join('\n')).toContain(`${entry.v2_docs_url}  (`);
				expect(fetched).toHaveLength(apis === 'v2_only' ? 10 : 12);
				// THE HOST CARD (publication_hosts widget): the paired host's row shows init's WHOLE
				// list — the same addresses, in the order init fetched them, with init's ids.
				const card = publicApiPanelOf(publicationApiDocs(registry, [stored]), stored.name);
				if (card === null) throw new Error('the paired host card has no public addresses');
				expect(card.paths_from).toBe('draft');
				expect(card.urls.map((row) => row.url)).toEqual(fetched);
				expect(card.urls.map((row) => [row.id, row.url, row.kind])).toEqual(
					screen.urls.map((url) => [url.id, url.url, url.kind]),
				);
			});
		}
	}

	test("MUTATION GUARD: without init's origin the draft's guess (https://<domain>) is NOT what init fetched through a vhost on 8443", () => {
		const { stored, registry } = paired('v2_only', null);
		const [entry] = publicationApiDocs(registry, [stored]);
		expect(entry?.public_url).toBe('https://example.org');
		const derived = deriveDraft(stored.draft);
		if (!('layout' in derived)) throw new Error(derived.issue.message);
		expect(siteOrigin(derived.layout, vhostOn(8443, true))).not.toBe(entry?.public_url);
		// A re-pair keeps what the registry holds (the operator may have set it, behind a proxy).
		expect(
			recordedPublicUrl('https://www.example.org', 'https://example.org:8443', () => null),
		).toBe('https://www.example.org');
	});
});

describe('THE HOST CARD LABELS every address by its id', () => {
	test('every id of the list has its label in the master catalog (the client builds the key at render time)', () => {
		const master = JSON.parse(
			readFileSync(join(import.meta.dir, '../../src/core/labels/master.json'), 'utf8'),
		) as Record<string, string>;
		// The key public_api_view.js public_api_label_key builds: dots (any run of non-alphanumerics)
		// as '_'. The browser suite (test_publication_hosts.js) proves the rendered row reads that key.
		const entries = [...V2_PUBLIC_ENTRIES, ...V1_PUBLIC_ENTRIES];
		// corpus floor: an empty list would make "no label missing" vacuous (v2 alone lists 10)
		expect(entries.length).toBeGreaterThan(10);
		const missing = entries
			.map((entry) => `publication_hosts_api_url_${entry.id.replace(/[^a-z0-9]+/gi, '_')}`)
			.filter((key) => typeof master[key] !== 'string');
		expect(missing).toEqual([]);
	});
});

describe("THE ENTITY: the work system's own name rides in the draft file, never asked", () => {
	test('the one-machine block and the kit draft carry it; the stored draft does not; the agent accepts both', () => {
		const { draft } = oneMachine('v1_and_v2');
		const block = JSON.parse(oneMachineDraftJson(draft, SOURCE));
		const kit = JSON.parse(draftFileJson(draft, 'museo'));
		expect(block.entity).toBe('museo');
		expect(kit.entity).toBe('museo');
		expect(kit.work).toBeUndefined();
		expect(JSON.parse(draftJson(draft)).entity).toBeUndefined();
		// the agent's own parser (what `provision init` runs on the file)
		expect(parseDraft(block, 'block').entity).toBe('museo');
		expect(parseDraft(kit, 'kit').entity).toBe('museo');
	});

	test("a name outside init's grammar, or none, is LEFT OUT (init then names v1 after the instance) — never a refused draft", () => {
		const { draft } = oneMachine('v1_and_v2');
		for (const entity of ["museo d'art", 'museo arte', '', 'a'.repeat(81), null]) {
			expect(draftEntity(entity)).toEqual({});
			const text = oneMachineDraftJson(draft, { ...SOURCE, entity });
			expect(JSON.parse(text).entity, String(entity)).toBeUndefined();
			expect(() => parseDraft(JSON.parse(text), 'block')).not.toThrow();
			expect(draftFileJson(draft, entity)).toBe(draftJson(draft));
		}
		// the agent refuses it in a hand-written draft, by key
		expect(() =>
			parseDraft({ ...JSON.parse(draftJson(draft)), entity: 'museo arte' }, 'd'),
		).toThrow(/entity/);
	});

	test('without a named account the block still carries the entity (no work block)', () => {
		const { draft } = oneMachine('v2_only');
		const block = JSON.parse(oneMachineDraftJson(draft, { ...SOURCE, user: null }));
		expect(block.work).toBeUndefined();
		expect(block.entity).toBe('museo');
	});
});

describe('THE MEDIA FOLDERS: the draft file declares the ones this system serves (owner decision 17)', () => {
	const moved = { mediaDir: 'media_mib', imageFolder: 'fotos' };

	test('a non-default folder is declared in both draft files, and the agent derives it; the defaults add no key', () => {
		const { draft } = oneMachine('v1_and_v2');
		const block = JSON.parse(oneMachineDraftJson(draft, { ...SOURCE, mediaFolders: moved }));
		const nameless = { ...SOURCE, user: null, mediaFolders: moved };
		for (const file of [
			block,
			JSON.parse(draftFileJson(draft, 'museo', moved)),
			JSON.parse(oneMachineDraftJson(draft, nameless)),
		]) {
			expect(file.media).toEqual({ ...draft.media, url_dir: 'media_mib', image_folder: 'fotos' });
			expect(parseDraft(file, 'draft').media).toEqual(file.media);
		}
		const defaults = { mediaDir: 'media', imageFolder: 'image' };
		expect(JSON.parse(draftFileJson(draft, null, defaults)).media).toEqual(draft.media);
		expect(draftFileJson(draft, null, null)).toBe(draftJson(draft));
	});

	test("the engine's folders are the ones its own pushed map names", () => {
		const folders = engineMediaFolders();
		if (folders === null) throw new Error('the engine names no folder a host accepts');
		expect(buildNginxMap()).toContain(envelopePcre(folders.mediaDir, folders.imageFolder));
	});
});

describe("the agent's reference draft is the panel's one-machine draft", () => {
	const shape = (value: Record<string, unknown>): Record<string, string[] | null> =>
		Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => {
					const inner = value[key];
					return [
						key,
						typeof inner === 'object' && inner !== null && !Array.isArray(inner)
							? Object.keys(inner).sort()
							: null,
					];
				}),
		);
	for (const [apis, reference] of [
		['v2_only', PANEL_ONE_MACHINE_DRAFT],
		['v1_and_v2', PANEL_ONE_MACHINE_DRAFT_V1_V2],
	] as const) {
		test(`${apis}: the reference draft has exactly the keys (and nested keys) the panel writes`, () => {
			const { draft } = oneMachine(apis);
			const written = JSON.parse(oneMachineDraftJson(draft, SOURCE)) as Record<string, unknown>;
			expect(shape(reference as unknown as Record<string, unknown>)).toEqual(shape(written));
			// the same choices where the ratchet depends on them
			expect<unknown>(reference.apis).toBe(written.apis);
			expect<unknown>(reference.engine_group).toBe(written.engine_group);
			expect(reference.media).toEqual(written.media as never);
			expect(Object.keys(reference.databases).sort()).toEqual(
				Object.keys(written.databases as object).sort(),
			);
		});
	}
});

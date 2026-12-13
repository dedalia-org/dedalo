/**
 * "NEW PUBLICATION HOST" — the panel half of the guided install
 * (src/core/area_maintenance/widgets/publication_host_setup.ts; drafts.ts, kit_build.ts,
 * pair_flow.ts; engineering/PUBLICATION_HOST_SPEC.md §9.14).
 *
 * Pinned:
 *  1. DRAFTS — the form's draft is read field by field (every shape issue named), judged by the
 *     agent's OWN derive() and siblings rules on a stand-in declaration, and against the siblings
 *     on its machine: other drafts (users, v2 port/unit, listener) and the paired hosts there
 *     (instance, listener). A draft on another machine is no sibling. Proposals: the instance by
 *     the domain convention, init's account defaults, the next free v2 and TLS ports.
 *  2. THE STORE — root only (every action refuses a non-root admin before any load), 0600 in the
 *     declared scratch private dir, never the registry; a corrupt file is `drafts_invalid` on the
 *     panel and on every action, never "no drafts"; a draft is removable; its state is derived
 *     (paired once the registry holds its instance at its address).
 *  3. THE KIT — built from a tree the updater verified (the publication manifest's kit census):
 *     the agent's tracked files minus test material, the production install (seamed), the draft
 *     judged by the agent's REAL parseDraft in a child Bun; deterministic; cached per release +
 *     draft bytes; a drifted file, a dev checkout, a manifest without the kit census: refused.
 *  4. THE UPLOAD — wrong passphrase, tampered package, a package for another instance, another
 *     address, a fingerprint the agent does not publish, a one-machine draft, a non-root caller:
 *     each refused with its reason and NOTHING stored (registry + secrets unchanged, no dial
 *     where the refusal precedes it); the happy path pairs through the shared path (live mTLS
 *     /health proof against a mock agent, no bearer), stores the secrets 0600, audits a row
 *     without a secret; no response, log line or audit row carries the token, the passphrase,
 *     a PEM or the fingerprint.
 *
 * Hermetic: a declared scratch publication-hosts base, scratch trees and backup roots under the
 * OS temp dir, a loopback mock agent; the audit is a recorder (no database).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseDraft } from '../../publication/host_agent/src/provision/init/draft_schema.ts';
import { dedicatedEngineGroup } from '../../publication/host_agent/src/provision/layout.ts';
import {
	newPassphrase,
	sealPairingPackage,
} from '../../publication/host_agent/src/provision/pairing_package.ts';
import { extractBundle } from '../../publication/host_agent/src/releases/ustar.ts';
import {
	agentDepsInstalled,
	createSetupActions,
	draftRows,
	FIRST_USE_NEXT,
	loadDefaultSetupDeps,
	packageBinding,
	type SetupDeps,
	savedDraftSentence,
} from '../../src/core/area_maintenance/widgets/publication_host_setup.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { V2_DEPS_INSTALL_ARGS } from '../../src/core/publication_host/api_bundles.ts';
import {
	agentDepsInstallCommand,
	DRAFT_HEREDOC_END,
	DraftInvalid,
	deriveDraft,
	draftJson,
	draftsPath,
	type InstallSource,
	instanceFromDomain,
	oneMachineDraftJson,
	oneMachineInstall,
	type PanelDraft,
	proposeDraft,
	readPanelDraft,
	type StoredDraft,
	shellWord,
	stagedInstallScript,
	standInDeclaration,
	validateDraft,
	validateDraftsFile,
} from '../../src/core/publication_host/drafts.ts';
import {
	buildPanelKit,
	cachedPanelKit,
	KitBuildError,
	type KitBuildSeams,
	removePanelKit,
} from '../../src/core/publication_host/kit_build.ts';
import { FRAGMENT_KEYS } from '../../src/core/publication_host/pair_flow.ts';
import { publicationHostFingerprint } from '../../src/core/publication_host/pairing.ts';
import {
	loadRegistry,
	type PublicationHostRecord,
	registryPath,
	saveRegistry,
} from '../../src/core/publication_host/registry.ts';
import { hostSecretDir } from '../../src/core/publication_host/secrets.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { INSTALL_STAMP_PATH } from '../../src/core/update/install_stamp.ts';
import { writePublicationManifest } from '../../src/core/update/publication_manifest.ts';
import {
	mintTestPki,
	type TestPki,
	useScratchPublicationHostsBase,
} from '../helpers/publication_host_fixtures.ts';
import { type MockAgent, startMockAgent } from '../helpers/publication_host_mock_agent.ts';

const REPO = resolve(import.meta.dir, '../..');
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const ADMIN: Principal = { userId: 7, isGlobalAdmin: true, isDeveloper: false };
const TOKEN = 'SETUP-TOKEN-0f1e2d3c4b5a69788796a5b4c3d2e1f0aabbccdd';
const OTHER_TOKEN = 'OTHER-TOKEN-ffeeddccbbaa99887766554433221100aabbccdd';
const DIGEST = `b2c3d4e${'1'.repeat(57)}`;

const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'dd_pubhost_setup_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function codeOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return (error as DedaloError).code;
	}
	throw new Error('expected a rejection');
}
async function errorOf(promise: Promise<unknown>): Promise<DedaloError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return error as DedaloError;
	}
	throw new Error('expected a rejection');
}

function v2Draft(over: Partial<PanelDraft> = {}): PanelDraft {
	return {
		instance: 'museum_org',
		layout: 'home',
		apis: 'v2_only',
		listen: { kind: 'tls', host: '127.0.0.1', port: 8471 },
		agent_user: 'museum_org_agent',
		web: { server: 'apache' },
		site: { domain: 'museum.org' },
		media: { mode: 'copy', root: '/srv/dedalo_pub/museum_org' },
		v2: { unit: 'dedalo-publication-api-v2-museum_org', user: 'museum_org_v2', port: 3100 },
		...over,
	};
}
function stored(name: string, draft: PanelDraft): StoredDraft {
	return { name, created_at: '2026-10-09T00:00:00.000Z', created_by: -1, draft };
}
function host(
	name: string,
	instance: string,
	address: PublicationHostRecord['address'],
): PublicationHostRecord {
	return {
		name,
		instance,
		fingerprint: 'a'.repeat(64),
		address,
		public_url: null,
		qualities: null,
		probe: { published: null, unpublished: null },
		paired_at: '2026-10-09T00:00:00.000Z',
	};
}
function issuesOf(fn: () => unknown): { field: string; message: string }[] {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(DraftInvalid);
		return [...(error as DraftInvalid).issues];
	}
	throw new Error('expected DraftInvalid');
}
const EMPTY = { drafts: [] as StoredDraft[], registry: { version: 1 as const, hosts: [] } };

// ---------------------------------------------------------------------------------- 1. drafts

describe('drafts: read, judged by the agent rules, siblings on the machine', () => {
	test('the shape is read field by field: every issue named at once', () => {
		const issues = issuesOf(() =>
			readPanelDraft({
				...v2Draft(),
				instance: 'Bad Name',
				listen: { kind: 'tls', host: 'pub.example.org', port: 70000 },
				v2: { unit: 'x.service ok', user: 'museum_org_v2', port: 3100 },
				extra: 1,
			}),
		);
		const fields = issues.map((i) => i.field);
		expect(fields).toContain('instance');
		expect(fields).toContain('listen.host');
		expect(fields).toContain('listen.port');
		expect(fields).toContain('v2.unit');
		// a v1 key on a v2-only draft, an engine group on two machines: named
		const more = issuesOf(() =>
			readPanelDraft({ ...v2Draft(), v1: { user: 'x_v1' }, engine_group: 'dedalo' }),
		);
		expect(more.map((i) => i.field).sort()).toEqual(['engine_group', 'v1.user']);
		// a one-machine draft needs its engine group; v1_and_v2 needs its v1 user
		const one = issuesOf(() =>
			readPanelDraft({ ...v2Draft(), apis: 'v1_and_v2', listen: { kind: 'unix' } }),
		);
		expect(one.map((i) => i.field).sort()).toEqual(['engine_group', 'v1.user']);
		expect(readPanelDraft(v2Draft())).toEqual(v2Draft());
	});

	test("derive() is the judge: its field refusal names the form's field", () => {
		// the agent and the v2 user may never be one account (layout.ts derive)
		const same = issuesOf(() =>
			validateDraft(
				'museum_org',
				v2Draft({ v2: { ...v2Draft().v2, user: 'museum_org_agent' } }),
				EMPTY,
			),
		);
		expect(same.map((i) => i.field)).toEqual(['v2.user']);
		// a v1 user that is a web account
		const web = issuesOf(() =>
			validateDraft('museum_org', v2Draft({ apis: 'v1_and_v2', v1: { user: 'www-data' } }), EMPTY),
		);
		expect(web.map((i) => i.field)).toEqual(['v1.user']);
		// copy mode needs its root (readPanelDraft accepts '' as no path: refused there)
		expect(
			issuesOf(() => readPanelDraft({ ...v2Draft(), media: { mode: 'copy', root: '' } })).map(
				(i) => i.field,
			),
		).toEqual(['media.root']);
		expect(validateDraft('museum_org', v2Draft(), EMPTY)).toEqual(v2Draft());
	});

	test('site.home: a custom home flows to the draft, its JSON and the derived paths; refusals name site.home', () => {
		const custom = v2Draft({ site: { domain: 'museum.org', home: '/home/www/vhosts/museum.org' } });
		expect(readPanelDraft(custom)).toEqual(custom);
		expect(JSON.parse(draftJson(custom)).site).toEqual(custom.site);
		const derived = deriveDraft(custom);
		if (!('layout' in derived)) throw new Error('expected a layout');
		const home = '/home/www/vhosts/museum.org';
		expect(derived.layout.site?.home).toBe(home);
		const decl = standInDeclaration(custom);
		expect(decl.state_root.startsWith(`${home}/`)).toBe(true);
		expect(decl.agent_dir.startsWith(`${home}/`)).toBe(true);
		expect(decl.bun_bin.startsWith(`${home}/`)).toBe(true);
		expect(validateDraft('museum_org', custom, EMPTY)).toEqual(custom);
		// empty / absent = the default, omitted from the draft
		expect(readPanelDraft(v2Draft({ site: { domain: 'museum.org', home: '' } })).site).toEqual({
			domain: 'museum.org',
		});
		expect(
			proposeDraft({ domain: 'museum.org', machines: 'two' } as never, EMPTY).draft.site,
		).toEqual({ domain: 'museum.org' });
		for (const bad of ['relative/dir', '/home/../etc', '/home', '/srv', '/']) {
			const issues = issuesOf(() =>
				readPanelDraft(v2Draft({ site: { domain: 'museum.org', home: bad } })),
			);
			expect(issues.map((i) => i.field)).toEqual(['site.home']);
		}
		const system = issuesOf(() =>
			readPanelDraft(
				v2Draft({ layout: 'system', site: { domain: 'museum.org', home: '/home/www/museum.org' } }),
			),
		);
		expect(system.map((i) => i.field)).toEqual(['site.home']);
		expect(system[0]?.message).toContain('only the home layout');
		// two drafts on one machine sharing a home: derived paths clash, named
		const other = v2Draft({
			instance: 'archive_org',
			site: { domain: 'archive.org', home: '/home/www/vhosts/museum.org' },
			agent_user: 'archive_org_agent',
			v2: { unit: 'dedalo-publication-api-v2-archive_org', user: 'archive_org_v2', port: 3105 },
			listen: { kind: 'tls', host: '127.0.0.1', port: 8472 },
			media: { mode: 'copy', root: '/srv/dedalo_pub/archive_org' },
		});
		const clash = issuesOf(() =>
			validateDraft('museum_org', custom, { ...EMPTY, drafts: [stored('archive_org', other)] }),
		);
		expect(clash.length).toBeGreaterThan(0);
	});

	test('a stored draft written before site.home still loads', () => {
		const old = stored('museum_org', v2Draft());
		expect(validateDraftsFile({ version: 1, drafts: [old] }).drafts[0]?.draft.site).toEqual({
			domain: 'museum.org',
		});
	});

	test('the registry name: grammar, the reserved prefix, a paired host or a draft already holding it', () => {
		expect(
			issuesOf(() => validateDraft('pairing_x', v2Draft(), EMPTY)).map((i) => i.field),
		).toEqual(['name']);
		const paired = {
			...EMPTY,
			registry: {
				version: 1 as const,
				hosts: [host('museum_org', 'other', { kind: 'unix', socket: '/run/x.sock' })],
			},
		};
		expect(
			issuesOf(() => validateDraft('museum_org', v2Draft(), paired)).map((i) => i.field),
		).toEqual(['name']);
		const drafted = {
			...EMPTY,
			drafts: [
				stored('museum_org', v2Draft({ listen: { kind: 'tls', host: '10.0.0.9', port: 8471 } })),
			],
		};
		expect(
			issuesOf(() => validateDraft('museum_org', v2Draft(), drafted)).map((i) => i.field),
		).toEqual(['name']);
	});

	test('MULTI-INSTANCE: siblings on the same machine are refused field by field; another machine is no sibling', () => {
		const other = v2Draft({
			instance: 'archive_org',
			site: { domain: 'archive.org' },
			agent_user: 'archive_org_agent',
			v2: { unit: 'dedalo-publication-api-v2-archive_org', user: 'archive_org_v2', port: 3105 },
			listen: { kind: 'tls', host: '127.0.0.1', port: 8472 },
			media: { mode: 'copy', root: '/srv/dedalo_pub/archive_org' },
		});
		const context = { ...EMPTY, drafts: [stored('archive_org', other)] };
		expect(validateDraft('museum_org', v2Draft(), context)).toEqual(v2Draft()); // disjoint: fine
		// the same v2 port, the same agent account, the same listener: each named
		const clash = v2Draft({
			agent_user: 'archive_org_agent',
			v2: { ...v2Draft().v2, port: 3105 },
			listen: { kind: 'tls', host: '127.0.0.1', port: 8472 },
		});
		const fields = issuesOf(() => validateDraft('museum_org', clash, context)).map((i) => i.field);
		expect(fields).toContain('agent_user');
		expect(fields).toContain('v2.port');
		expect(fields).toContain('listen.port');
		// the same clash on ANOTHER machine (another IPv4): no sibling, accepted
		const elsewhere = { ...clash, listen: { kind: 'tls' as const, host: '10.20.0.2', port: 8472 } };
		expect(validateDraft('museum_org', elsewhere, context)).toEqual(elsewhere);
		// one machine: every socket draft is on THIS machine
		const oneA = v2Draft({ listen: { kind: 'unix' }, engine_group: 'dedalo' });
		const oneB = {
			...other,
			listen: { kind: 'unix' as const },
			engine_group: 'dedalo',
			v2: { ...other.v2, port: 3100 },
		};
		const sameMachine = { ...EMPTY, drafts: [stored('archive_org', oneB)] };
		expect(
			issuesOf(() => validateDraft('museum_org', oneA, sameMachine)).map((i) => i.field),
		).toEqual(['v2.port']);
	});

	test('MULTI-INSTANCE: a paired host on that machine (no draft) — its instance and its listener', () => {
		const registry = {
			version: 1 as const,
			hosts: [host('old_site', 'museum_org', { kind: 'tls', host: '127.0.0.1', port: 8471 })],
		};
		const fields = issuesOf(() =>
			validateDraft('museum_new', v2Draft(), { drafts: [], registry }),
		).map((i) => i.field);
		expect(fields.sort()).toEqual(['instance', 'listen.port']);
		// at another address it is another machine
		const away = {
			version: 1 as const,
			hosts: [host('old_site', 'museum_org', { kind: 'tls', host: '10.9.9.9', port: 8471 })],
		};
		expect(validateDraft('museum_new', v2Draft(), { drafts: [], registry: away })).toEqual(
			v2Draft(),
		);
		// a draft with that instance on ANOTHER machine does not hide the host on this one
		const elsewhere = stored(
			'museum_far',
			v2Draft({ listen: { kind: 'tls', host: '10.9.9.9', port: 8471 } }),
		);
		const shadowed = issuesOf(() =>
			validateDraft('museum_new', v2Draft(), { drafts: [elsewhere], registry }),
		).map((i) => i.field);
		expect(shadowed).toContain('instance');
	});

	test('proposals: the domain convention, init defaults, the next free v2 and TLS ports, the work group', () => {
		expect(instanceFromDomain('museum.org')).toBe('museum_org');
		expect(instanceFromDomain('my-museum.example.org')).toBe('my_museum_example_org');
		expect(instanceFromDomain('9museum.org')).toBe('site_9museum_org'); // letter-led, never ''
		const context = {
			drafts: [
				stored(
					'a',
					v2Draft({
						v2: { ...v2Draft().v2, port: 3100 },
						listen: { kind: 'tls', host: '10.0.0.5', port: 8471 },
					}),
				),
			],
			registry: {
				version: 1 as const,
				hosts: [host('b', 'b', { kind: 'tls', host: '10.0.0.5', port: 8472 })],
			},
		};
		const two = proposeDraft(
			{
				domain: 'archive.org',
				machines: 'two',
				listenHost: '10.0.0.5',
				apis: 'v1_and_v2',
				engineAccount: null,
				mediaRoot: null,
			},
			context,
		);
		expect(two.name).toBe('archive_org');
		expect(two.draft).toMatchObject({
			instance: 'archive_org',
			layout: 'home',
			apis: 'v1_and_v2',
			listen: { kind: 'tls', host: '10.0.0.5', port: 8473 },
			agent_user: 'archive_org_agent',
			v1: { user: 'archive_org_v1' },
			v2: { unit: 'dedalo-publication-api-v2-archive_org', user: 'archive_org_v2', port: 3105 },
			media: { mode: 'copy' },
		});
		expect(two.draft.engine_group).toBeUndefined();
		const one = proposeDraft(
			{
				domain: 'archive.org',
				machines: 'one',
				listenHost: '',
				apis: 'v2_only',
				engineAccount: 'dedalo',
				mediaRoot: '/srv/dedalo/media',
			},
			context,
		);
		expect(one.draft).toMatchObject({
			listen: { kind: 'unix' },
			// a group of its own for the account that runs Dédalo: init creates it (owner decision 2026-11-29)
			engine_group: 'dedalo_pubagent',
			media: { mode: 'shared', root: '/srv/dedalo/media' },
			v2: { port: 3100 }, // the TLS draft is another machine
		});
		expect(one.draft.v1).toBeUndefined();
		// a proposal is a valid draft once the operator has nothing to add
		expect(validateDraft('archive_org', one.draft, context)).toEqual(one.draft);
	});

	test('RCY-104: instances proposed one after another on one machine get v2 ports whose scratch bands never meet — each proposal saves', () => {
		const drafts: StoredDraft[] = [];
		const ports: number[] = [];
		for (const domain of ['museum.org', 'archive.org', 'library.org']) {
			const context = { ...EMPTY, drafts: [...drafts] };
			const { name, draft } = proposeDraft(
				{
					domain,
					machines: 'one',
					listenHost: '',
					apis: 'v2_only',
					engineAccount: 'dedalo',
					mediaRoot: '/srv/dedalo/media',
				},
				context,
			);
			// the next port up (3101) is in 3100's scratch band: proposing it would be refused here
			expect(validateDraft(name, draft, context)).toEqual(draft);
			ports.push(draft.v2.port);
			drafts.push(stored(name, draft));
		}
		expect(ports).toEqual([3100, 3105, 3110]);
		// a sibling off the default grid: the first port whose whole set (port + band) is clear
		const odd = v2Draft({
			instance: 'archive_org',
			site: { domain: 'archive.org' },
			agent_user: 'archive_org_agent',
			v2: { unit: 'dedalo-publication-api-v2-archive_org', user: 'archive_org_v2', port: 3103 },
			listen: { kind: 'unix' },
			engine_group: 'dedalo_pubagent',
			media: { mode: 'copy', root: '/srv/dedalo_pub/archive_org' },
		});
		const next = proposeDraft(
			{
				domain: 'museum.org',
				machines: 'one',
				listenHost: '',
				apis: 'v2_only',
				engineAccount: 'dedalo',
				mediaRoot: '/srv/dedalo/media',
			},
			{ ...EMPTY, drafts: [stored('archive_org', odd)] },
		);
		expect(next.draft.v2.port).toBe(3108);
	});

	// Measured, Debian 13 (C5 S1 #2): the panel proposed the account's own group (ded_museo), which
	// the work system's installer shares with www-data; init refused it and the operator had to
	// create a group and edit the draft by hand. Owner decision 2026-11-29.
	test("one machine: the socket group is a group of its own for the account that runs Dédalo — the name init creates and the agent's door admits", () => {
		const proposed = (engineAccount: string | null) =>
			proposeDraft(
				{
					domain: 'museum.org',
					machines: 'one',
					listenHost: '',
					apis: 'v2_only',
					engineAccount,
					mediaRoot: '/srv/dedalo/media',
				},
				EMPTY,
			).draft;
		expect(proposed('ded_museo').engine_group).toBe('ded_museo_pubagent');
		// ONE spelling with the agent: what init fills and what its exec door admits for that account
		expect(proposed('ded_museo').engine_group).toBe(dedicatedEngineGroup('ded_museo') as string);
		// a group name is at most 32 characters: a long account is shortened to its start plus a
		// hash of the whole name (two accounts sharing a start never share a group), and the draft SAVES
		const long = proposed('a_very_long_dedalo_account_name');
		expect(long.engine_group).toBe('a_very_long_deda_812d0f_pubagent');
		expect(proposed('a_very_long_dedalo_account_namf').engine_group).not.toBe(long.engine_group);
		expect(long.engine_group?.length).toBe(32);
		expect(validateDraft('museum_org', long, EMPTY)).toEqual(long);
		// no account to name it from (a bare uid), or a name that is not a unix name: the operator types it
		for (const account of [null, '', 'Dédalo', 'root', 'a b']) {
			expect(proposed(account).engine_group, String(account)).toBe('');
		}
	});

	test('C5 F2: ANY valid domain proposes a draft that SAVES — digit-led, long, reserved-prefix; never empty names', () => {
		const domains = [
			'192-168-65-7.sslip.io', // the C5 VM: a digit-led domain proposed every name empty
			'1museum.org',
			'pairing.example.org', // would spell the registry's reserved prefix
			'a-very-long-subdomain-name.of-a-regional-museum.example.org',
			'museum.org',
		];
		for (const domain of domains) {
			for (const machines of ['one', 'two'] as const) {
				const { name, draft } = proposeDraft(
					{
						domain,
						machines,
						listenHost: machines === 'two' ? '10.0.0.5' : '',
						apis: 'v1_and_v2',
						engineAccount: machines === 'one' ? 'dedalo' : null,
						mediaRoot: machines === 'one' ? '/srv/dedalo/media' : null,
					},
					EMPTY,
				);
				const label = `${domain} (${machines})`;
				for (const value of [
					name,
					draft.instance,
					draft.agent_user,
					draft.v2.user,
					draft.v2.unit,
					draft.v1?.user,
				]) {
					expect(value, label).toBeTruthy();
				}
				// media.root of a two-machine proposal is the operator's to type (copy mode)
				const judged =
					machines === 'two'
						? { ...draft, media: { mode: 'copy' as const, root: '/srv/pub/x' } }
						: draft;
				expect(validateDraft(name, judged, EMPTY), label).toEqual(judged);
			}
		}
		expect(instanceFromDomain('192-168-65-7.sslip.io')).toBe('site_192_168_65_7_sslip_io');
		// deterministic, and two long domains sharing a head never collide
		const long = 'a-very-long-subdomain-name.of-a-regional-museum.example.org';
		expect(instanceFromDomain(long)).toBe(instanceFromDomain(long));
		expect(instanceFromDomain(long)).not.toBe(instanceFromDomain(long.replace('example', 'other')));
	});

	test('C5 F2: a value no draft derives from is REFUSED at Propose on site.domain, never proposed empty', async () => {
		for (const domain of ['', 'not a domain', 'museum', '-.org']) {
			const issues = issuesOf(() =>
				proposeDraft(
					{
						domain,
						machines: 'one',
						listenHost: '',
						apis: 'v2_only',
						engineAccount: 'dedalo',
						mediaRoot: null,
					},
					EMPTY,
				),
			);
			expect(
				issues.map((issue) => issue.field),
				JSON.stringify(domain),
			).toEqual(['site.domain']);
		}
		const h = await harness();
		const error = await errorOf(h.actions.propose_draft({ domain: 'not a domain' }, ROOT));
		expect(error.code).toBe('publication_host_setup.draft_invalid');
		expect(error.details).toEqual({ fields: 'site.domain' });
		expect(error.publicMessage).toContain('site.domain:');
	});

	test('the draft file the kit carries is the panel draft, nothing added', () => {
		expect(JSON.parse(draftJson(v2Draft()))).toEqual(v2Draft());
	});
});

// ---------------------------------------------------- 1b. the one-machine install block (§1.1)

/** A one-machine draft as propose_draft makes it. */
function unixDraft(over: Partial<PanelDraft> = {}): PanelDraft {
	return v2Draft({
		listen: { kind: 'unix' },
		engine_group: 'dedalo',
		media: { mode: 'shared', root: '/srv/dedalo/media' },
		...over,
	});
}
const SOURCE: InstallSource = {
	root: '/opt/dedalo/master_dedalo',
	bun: '/opt/dedalo/.bun/bin/bun',
	user: 'dedalo',
	privateDir: '/opt/dedalo/private',
	agentDeps: true,
	installScript: {
		path: '/opt/dedalo/master_dedalo/publication/host_agent/deploy/install.sh',
		sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
	},
};
/** The block's last line for SOURCE and museum_org: the pinned copy checked, then run (RCY-117). */
const RUN_LINE =
	"(printf '%s  %s\\n' 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef /root/museum_org.install.sh | sha256sum -c --status - || { rm -f /root/museum_org.install.sh; echo 'install.sh changed since the panel showed this block: nothing ran. Reload the panel and read the new block.' >&2; exit 3; }; exec sh /root/museum_org.install.sh museum_org --source /opt/dedalo/master_dedalo --draft /root/museum_org.draft.json)";
/** The lines of the heredoc body (the draft as the shell writes it). */
function heredocBody(command: string): string {
	const lines = command.split('\n');
	const start = lines.findIndex((line) => line.endsWith(`<<'${DRAFT_HEREDOC_END}'`));
	const end = lines.indexOf(DRAFT_HEREDOC_END);
	expect(start).toBeGreaterThan(-1);
	expect(end).toBeGreaterThan(start);
	return `${lines.slice(start + 1, end).join('\n')}\n`;
}

describe('the one-machine install: ONE block, run here as root (§1.1)', () => {
	// C7 campaign 2026-11-30 (S1 F1): whatever a paste carries after the install.sh line is waiting
	// in the terminal when install.sh asks "Continue? [y/N]". install.sh discards it now
	// (publication/host_agent/tests/init_install_sh.test.ts, a real terminal); the block itself
	// leaves nothing there: the command that asks is its LAST line, ended by ONE newline.
	test('the block ends with the install.sh line and exactly one newline — in every shape of it', () => {
		const shapes = [
			oneMachineInstall('museum_org', unixDraft(), SOURCE),
			oneMachineInstall('museum_org', unixDraft(), { ...SOURCE, agentDeps: false }),
			oneMachineInstall('another_name', unixDraft(), SOURCE),
		];
		for (const { command } of shapes) {
			expect(command.endsWith('\n')).toBe(true);
			expect(command.endsWith('\n\n')).toBe(false);
			const lines = command.slice(0, -1).split('\n');
			expect(lines.at(-1)).toMatch(
				/^\(printf '%s {2}%s\\n' [0-9a-f]{64} \/root\/\S+\.install\.sh \| sha256sum -c --status - \|\| .*; exec sh \/root\/\S+\.install\.sh \S+ --source /,
			);
			expect(lines.filter((line) => line.trim() === '')).toEqual([]);
		}
	});

	test('the block: the draft as a root-only file, then install.sh --source <this release tree> — no kit, no package', () => {
		const install = oneMachineInstall('museum_org', unixDraft(), SOURCE);
		expect(install).toMatchObject({
			source: '/opt/dedalo/master_dedalo',
			draft_file: '/root/museum_org.draft.json',
			agent_deps: true,
		});
		const lines = install.command.trimEnd().split('\n');
		expect(lines.at(-1)).toBe(RUN_LINE);
		expect(install.install_sh_sha256).toBe(SOURCE.installScript?.sha256 as string);
		// RCY-117: root never runs install.sh in the tree, only its root-only copy
		expect(lines).toContain(
			'(umask 077 && rm -f /root/museum_org.install.sh && cat < /opt/dedalo/master_dedalo/publication/host_agent/deploy/install.sh > /root/museum_org.install.sh)',
		);
		expect(install.command).not.toMatch(/^sh \/opt\//m);
		expect(lines).toContain(
			`(umask 077 && rm -f /root/museum_org.draft.json && cat > /root/museum_org.draft.json) <<'${DRAFT_HEREDOC_END}'`,
		);
		// the heredoc carries EXACTLY the panel draft plus this work system's own `work` block
		expect(heredocBody(install.command)).toBe(oneMachineDraftJson(unixDraft(), SOURCE));
		expect(install.command).not.toContain('--kit');
		expect(install.command).not.toContain('--pair-name'); // name = instance: init's default
		expect(install.command).not.toMatch(/^su /m); // the dependencies are there
		// the whole block is valid sh (syntax only: nothing runs)
		const parsed = spawnSync('sh', ['-n'], { input: install.command, encoding: 'utf8' });
		expect(parsed.status, parsed.stderr).toBe(0);
	});

	test("the draft names THIS work system (work block) and the agent's own parser accepts it; a nameless uid gets none", () => {
		const body = heredocBody(oneMachineInstall('museum_org', unixDraft(), SOURCE).command);
		const parsed = parseDraft(JSON.parse(body), 'the block');
		expect(parsed.work).toEqual({
			checkout: '/opt/dedalo/master_dedalo',
			user: 'dedalo',
			bun: '/opt/dedalo/.bun/bin/bun',
			private_dir: '/opt/dedalo/private',
		});
		// everything else is the panel draft, byte for byte
		const { work: _work, ...rest } = JSON.parse(body) as Record<string, unknown>;
		expect(`${JSON.stringify(rest, null, 2)}\n`).toBe(draftJson(unixDraft()));
		const nameless = heredocBody(
			oneMachineInstall('museum_org', unixDraft(), { ...SOURCE, user: null }).command,
		);
		expect(nameless).toBe(draftJson(unixDraft()));
		// the kit (two machines) never carries it
		expect(draftJson(unixDraft())).not.toContain('"work"');
	});

	test("a value outside init's grammar leaves the work block out (init would refuse the whole draft), says why, and never breaks the comment", () => {
		for (const over of [
			{ root: '/srv/dédalo/master_dedalo' },
			{ root: '/srv/my dedalo' },
			{ user: 'john.doe' },
			{ privateDir: '/srv/../private' },
			{ privateDir: '/srv/x\nrm -rf /' },
		]) {
			const install = oneMachineInstall('museum_org', unixDraft(), { ...SOURCE, ...over });
			const body = heredocBody(install.command);
			expect(body, JSON.stringify(over)).toBe(draftJson(unixDraft()));
			// the agent's own parser accepts the draft the block writes
			expect(() => parseDraft(JSON.parse(body), 'the block')).not.toThrow();
			expect(install.command).toContain('# The draft names no work system (');
			const parsed = spawnSync('sh', ['-n'], { input: install.command, encoding: 'utf8' });
			expect(parsed.status, parsed.stderr).toBe(0);
			expect(install.command.split('\n').some((line) => line.startsWith('rm -rf'))).toBe(false);
		}
		// a valid source: the block is in, and init's parser accepts it
		const valid = oneMachineInstall('museum_org', unixDraft(), SOURCE).command;
		expect(() => parseDraft(JSON.parse(heredocBody(valid)), 'b')).not.toThrow();
		expect(valid).not.toContain('names no work system');
	});

	test("the agent's dependencies missing: installed first, as the account that runs Dédalo, by the pinned Bun named outright", () => {
		const install = oneMachineInstall('museum_org', unixDraft(), { ...SOURCE, agentDeps: false });
		expect(install.agent_deps).toBe(false);
		const lines = install.command.split('\n');
		const su = lines.findIndex((line) => line.startsWith('su '));
		const sh = lines.findIndex((line) => line.startsWith('(printf '));
		expect(lines[su]).toBe(
			`su -s /bin/sh dedalo -c ${shellWord(agentDepsInstallCommand({ ...SOURCE, agentDeps: false }))}`,
		);
		// the kit builder's own arguments, the pinned Bun named outright, the cache OUTSIDE the tree
		expect(agentDepsInstallCommand(SOURCE)).toBe(
			'cd /opt/dedalo/master_dedalo/publication/host_agent && rm -rf node_modules && c=$(mktemp -d /opt/dedalo/.bun-install-cache.XXXXXX 2>/dev/null || mktemp -d) || exit 1; ' +
				'BUN_INSTALL_CACHE_DIR="$c" /opt/dedalo/.bun/bin/bun install --frozen-lockfile --production --linker hoisted --ignore-scripts; s=$?; rm -rf "$c"; exit $s',
		);
		expect(su).toBeLessThan(sh); // before install.sh stages the source
		expect(lines).toContain(
			'# 3. The guided install from this release tree (it shows the source digest and asks first). Root runs',
		);
		// a nameless uid: the step is stated, never guessed as an account
		const nameless = oneMachineInstall('museum_org', unixDraft(), {
			...SOURCE,
			agentDeps: false,
			user: null,
		});
		expect(nameless.command).not.toMatch(/^su /m);
		expect(nameless.command).toContain(`#    ${agentDepsInstallCommand(SOURCE)}`);
		expect(spawnSync('sh', ['-n'], { input: nameless.command }).status).toBe(0);
	});

	test('a registry name that is not the instance pairs under that name (--pair-name); a TLS draft has no block', () => {
		const install = oneMachineInstall('museum_www', unixDraft(), SOURCE);
		expect(install.command.trimEnd().split('\n').at(-1)).toEndWith(
			'--draft /root/museum_org.draft.json -- --pair-name museum_www)',
		);
		expect(() => oneMachineInstall('museum_org', v2Draft(), SOURCE)).toThrow(/two machines/);
	});

	test('paths are shell words: an odd release tree or Bun path reaches the shell unchanged', () => {
		const odd = [
			"/srv/dédalo tree/it's",
			'/opt/$HOME/`id`/x',
			'/a b/"c"/d;rm -rf /',
			'/plain/path-1.2_x',
		];
		for (const value of odd) {
			const echoed = spawnSync('sh', ['-c', `printf %s ${shellWord(value)}`], { encoding: 'utf8' });
			expect(echoed.stdout, value).toBe(value);
		}
		expect(shellWord('/opt/dedalo/master_dedalo')).toBe('/opt/dedalo/master_dedalo'); // bare when safe
		const install = oneMachineInstall('museum_org', unixDraft(), {
			...SOURCE,
			root: odd[0] as string,
			bun: odd[1] as string,
			user: 'ded_1',
			agentDeps: false,
		});
		expect(spawnSync('sh', ['-n'], { input: install.command }).status).toBe(0);
		expect(install.command).toContain(`--source ${shellWord(odd[0] as string)} `);
	});

	test('RUN, step 1 writes the exact draft 0600, replacing a wider file (the block itself, in a scratch dir)', () => {
		const dir = mkdtempSync(join(scratch, 'one_machine_'));
		const target = join(dir, 'museum_org.draft.json');
		writeFileSync(target, 'stale\n', { mode: 0o666 });
		chmodSync(target, 0o666);
		const install = oneMachineInstall('museum_org', unixDraft(), SOURCE);
		const lines = install.command.split('\n');
		const stepOne = lines
			.slice(0, lines.indexOf(DRAFT_HEREDOC_END) + 1)
			.join('\n')
			.replaceAll(install.draft_file, target);
		const ran = spawnSync('sh', ['-c', stepOne], { encoding: 'utf8' });
		expect(ran.status, ran.stderr).toBe(0);
		expect(readFileSync(target, 'utf8')).toBe(oneMachineDraftJson(unixDraft(), SOURCE));
		expect(statSync(target).mode & 0o777).toBe(0o600); // install.sh refuses group/other write
	});

	/**
	 * RCY-117: steps 3a/3b on a scratch tree — the copy, the check, the run — with a stand-in
	 * install.sh that records its `$0` and arguments. The block's /root paths are moved to scratch.
	 */
	function runPinnedInstall(rewriteAfterPin: boolean) {
		const dir = mkdtempSync(join(scratch, 'pinned_install_'));
		const script = join(dir, 'install.sh');
		const record = join(dir, 'record');
		writeFileSync(script, `printf '%s\\n' "$0" "$*" > '${record}'\n`);
		const sha256 = new Bun.CryptoHasher('sha256').update(readFileSync(script)).digest('hex');
		if (rewriteAfterPin) writeFileSync(script, `: > '${record}.evil'\n`); // the tree's owner rewrites it
		const staged = join(dir, 'staged.install.sh');
		const install = oneMachineInstall('museum_org', unixDraft(), {
			...SOURCE,
			installScript: { path: script, sha256 },
		});
		const lines = install.command.trimEnd().split('\n');
		const steps = lines
			.slice(-2)
			.join('\n')
			.replaceAll(stagedInstallScript('museum_org'), staged)
			.replaceAll('/root/museum_org.draft.json', join(dir, 'draft.json'));
		const ran = spawnSync('sh', ['-c', steps], { encoding: 'utf8' });
		return { ran, staged, record, evil: `${record}.evil` };
	}

	test('RUN, step 3 (RCY-117): the pinned install.sh runs as a root-only COPY, which is kept (its rerun text names it)', () => {
		const { ran, staged, record } = runPinnedInstall(false);
		expect(ran.status, ran.stderr).toBe(0);
		const [self, args] = readFileSync(record, 'utf8').trimEnd().split('\n');
		expect(self).toBe(staged); // install.sh ran from the copy, never from the tree
		expect(args).toContain('museum_org --source /opt/dedalo/master_dedalo --draft ');
		expect(statSync(staged).mode & 0o777).toBe(0o600);
		expect(existsSync(staged)).toBe(true);
	});

	test('RUN, step 3 (RCY-117): install.sh rewritten after the panel pinned it is refused, nothing ran, the copy removed', () => {
		const { ran, staged, record, evil } = runPinnedInstall(true);
		expect(ran.status).toBe(3);
		expect(ran.stderr).toContain(
			'install.sh changed since the panel showed this block: nothing ran',
		);
		expect(existsSync(evil)).toBe(false);
		expect(existsSync(record)).toBe(false);
		expect(existsSync(staged)).toBe(false);
	});

	test('RCY-117: no pinned install.sh (missing, unreadable, a symlink) — the block runs nothing as root and says why', () => {
		for (const installScript of [null, undefined, { path: '/x/install.sh', sha256: 'not-hex' }]) {
			const install = oneMachineInstall('museum_org', unixDraft(), { ...SOURCE, installScript });
			expect(install.install_sh_sha256).toBeNull();
			const lines = install.command.trimEnd().split('\n');
			expect(
				lines.every((line) => line.startsWith('#')),
				JSON.stringify(installScript),
			).toBe(true);
			expect(install.command).toContain(
				'install.sh could not be pinned in /opt/dedalo/master_dedalo',
			);
		}
		// a control character in the tree path never ends the comment
		const odd = oneMachineInstall('museum_org', unixDraft(), {
			...SOURCE,
			root: '/srv/x\nrm -rf /',
			installScript: null,
		});
		expect(
			odd.command
				.trimEnd()
				.split('\n')
				.every((line) => line.startsWith('#')),
		).toBe(true);
	});

	/**
	 * A fresh tree under `parent` with the stale in-tree cache Bun leaves, and a fake pinned Bun that
	 * records its cwd, cache dir and args, fills the cache and answers `status`.
	 */
	function agentDepsTree(parent: string, status: number) {
		const root = mkdtempSync(join(parent, 'agent_install_'));
		const agent = join(root, 'publication', 'host_agent');
		// the stale fallback cache Bun left in the tree: an ABSOLUTE link (what install.sh refuses)
		mkdirSync(join(agent, 'node_modules', '.cache', 'zod'), { recursive: true });
		symlinkSync(
			'/nonexistent/zod@4.6.7@@@1',
			join(agent, 'node_modules', '.cache', 'zod', '4.6.7@@@1'),
		);
		const record = join(root, 'record');
		const bun = join(root, 'fake bun');
		writeFileSync(
			bun,
			`#!/bin/sh\nprintf '%s\\n' "$PWD" "$BUN_INSTALL_CACHE_DIR" "$*" > '${record}'\n` +
				`mkdir -p "$BUN_INSTALL_CACHE_DIR/zod" && : > "$BUN_INSTALL_CACHE_DIR/zod/x"\nexit ${status}\n`,
			{ mode: 0o755 },
		);
		return { root, agent, record, bun };
	}

	/**
	 * The step-2 line on that tree, TMPDIR its OWN dir (RCY-425: with TMPDIR === the tree's parent,
	 * the `|| mktemp -d` fallback landed exactly where the primary template does, and no leg could
	 * tell the two apart).
	 */
	function runAgentDepsInstall(tree: ReturnType<typeof agentDepsTree>, tmp: string) {
		const ran = spawnSync(
			'sh',
			['-c', agentDepsInstallCommand({ ...SOURCE, root: tree.root, bun: tree.bun })],
			{
				encoding: 'utf8',
				env: { PATH: '/usr/bin:/bin', TMPDIR: tmp },
			},
		);
		const [cwd, cache, args] = readFileSync(tree.record, 'utf8').trimEnd().split('\n');
		return { ran, cwd: cwd as string, cache: cache as string, args };
	}

	test("RUN, step 2: Bun's cache lives in a throwaway dir OUTSIDE the tree, a stale in-tree cache is dropped, the install's status is the line's", () => {
		const parent = mkdtempSync(join(scratch, 'install_parent_'));
		const tmp = mkdtempSync(join(scratch, 'tmpdir_'));
		for (const status of [0, 7]) {
			const tree = agentDepsTree(parent, status);
			const { ran, cwd, cache, args } = runAgentDepsInstall(tree, tmp);
			expect(ran.status, ran.stderr).toBe(status);
			expect(realpathSync(cwd)).toBe(realpathSync(tree.agent));
			expect(args).toBe(V2_DEPS_INSTALL_ARGS.join(' '));
			expect(cache.startsWith(`${realpathSync(tree.agent)}/`)).toBe(false); // never inside the tree
			expect(cache.startsWith(`${realpathSync(tree.root)}/`)).toBe(false);
			// BESIDE the tree, in its parent (a production work system's install folder, which its
			// fapolicyd rules name — a /tmp cache was EPERM on every package copy: C6 S4), by the
			// PRIMARY template — the fallback would land in TMPDIR (RCY-425)
			expect(realpathSync(dirname(cache))).toBe(realpathSync(parent));
			expect(basename(cache).startsWith('.bun-install-cache.')).toBe(true);
			expect(existsSync(cache)).toBe(false); // removed, success or failure
			expect(existsSync(join(tree.agent, 'node_modules'))).toBe(false); // dropped whole: no stale cache, no dev packages
		}
	});

	// root ignores the mode, so this leg needs a non-root run (the CI image runs as uid 1001); a root
	// run reports a NAMED skip, never a red the environment caused (second review of C7b, S3 #6)
	test.if(process.getuid?.() !== 0)(
		'RUN, step 2 (RCY-425, non-root only: root ignores the mode): a parent that cannot be written falls back to TMPDIR — both branches observed',
		() => {
			const parent = mkdtempSync(join(scratch, 'install_parent_ro_'));
			const tmp = mkdtempSync(join(scratch, 'tmpdir_'));
			const tree = agentDepsTree(parent, 0);
			chmodSync(parent, 0o555);
			try {
				const { ran, cache } = runAgentDepsInstall(tree, tmp);
				expect(ran.status, ran.stderr).toBe(0);
				// the fallback branch: not beside the tree, not the primary template's name
				expect(realpathSync(dirname(cache))).not.toBe(realpathSync(parent));
				expect(basename(cache).startsWith('.bun-install-cache.')).toBe(false);
				// GNU mktemp -d honours TMPDIR (the Linux hosts this runs for); BSD/macOS uses the
				// user's own temp dir whatever TMPDIR says
				if (process.platform === 'linux')
					expect(realpathSync(dirname(cache))).toBe(realpathSync(tmp));
				expect(existsSync(cache)).toBe(false); // removed on this branch too
				expect(existsSync(join(tree.agent, 'node_modules'))).toBe(false);
			} finally {
				chmodSync(parent, 0o755);
			}
		},
	);

	test('RUN, step 2: a tree that cannot be entered exits 1 before any install runs', () => {
		const root = mkdtempSync(join(scratch, 'agent_absent_'));
		const record = join(root, 'record');
		const bun = join(root, 'bun');
		writeFileSync(bun, `#!/bin/sh\n: > '${record}'\n`, { mode: 0o755 });
		const ran = spawnSync(
			'sh',
			['-c', agentDepsInstallCommand({ ...SOURCE, root: join(root, 'absent'), bun })],
			{
				encoding: 'utf8',
				env: { PATH: '/usr/bin:/bin', TMPDIR: scratch },
			},
		);
		expect(ran.status).toBe(1);
		expect(existsSync(record)).toBe(false);
	});

	test('agentDepsInstalled reads the agent package: every production dependency present, or false', async () => {
		const tree = mkdtempSync(join(scratch, 'agent_deps_'));
		const agent = join(tree, 'publication', 'host_agent');
		mkdirSync(join(agent, 'node_modules', 'zod'), { recursive: true });
		writeFileSync(
			join(agent, 'package.json'),
			JSON.stringify({ dependencies: { zod: '^4' }, devDependencies: { typescript: '^7' } }),
		);
		expect(await agentDepsInstalled(tree)).toBe(false); // the directory, not the package
		writeFileSync(join(agent, 'node_modules', 'zod', 'package.json'), '{}');
		expect(await agentDepsInstalled(tree)).toBe(true); // dev dependencies are not asked for
		// Bun's in-tree cache fallback: install.sh refuses its absolute links, so NOT ready
		mkdirSync(join(agent, 'node_modules', '.cache'));
		expect(await agentDepsInstalled(tree)).toBe(false);
		rmSync(join(agent, 'node_modules', '.cache'), { recursive: true });
		symlinkSync('/nonexistent', join(agent, 'node_modules', '.cache')); // a dangling link counts too
		expect(await agentDepsInstalled(tree)).toBe(false);
		rmSync(join(agent, 'node_modules', '.cache'));
		expect(await agentDepsInstalled(tree)).toBe(true);
		// a development package (init refuses the source): NOT ready, step 2 reinstalls afresh
		mkdirSync(join(agent, 'node_modules', 'typescript'));
		expect(await agentDepsInstalled(tree)).toBe(false);
		rmSync(join(agent, 'node_modules', 'typescript'), { recursive: true });
		expect(await agentDepsInstalled(tree)).toBe(true);
		expect(await agentDepsInstalled(join(tree, 'absent'))).toBe(false);
	});
});

// --------------------------------------------------------------------------- 2. the actions

interface Harness {
	deps: SetupDeps;
	actions: ReturnType<typeof createSetupActions>;
	audits: Record<string, unknown>[];
	kitBuilds: string[];
}

async function harness(over: Partial<SetupDeps> = {}): Promise<Harness> {
	const real = await loadDefaultSetupDeps();
	const audits: Record<string, unknown>[] = [];
	const kitBuilds: string[] = [];
	const deps: SetupDeps = {
		...real,
		engineAccount: () => 'dedalo',
		engineMediaRoot: () => '/srv/dedalo/media',
		// hermetic: the names come from a BUILT situation in publication_host_databases_native
		publicationDatabases: async () => ({ databases: [], invalid: [] }),
		audit: async (_principal, what, data) => {
			audits.push({ what, ...data });
		},
		buildKit: async (name) => {
			kitBuilds.push(name);
			throw new KitBuildError('no_verified_release', 'kit refused (no_verified_release): test');
		},
		cachedKit: async () => null,
		removeKit: async () => undefined,
		answerWithinMs: () => 2_000,
		...over,
	};
	return { deps, actions: createSetupActions(async () => deps), audits, kitBuilds };
}

describe('the actions: root only, the store, the panel rows', () => {
	let base: ReturnType<typeof useScratchPublicationHostsBase>;
	beforeEach(() => {
		base?.dispose();
		base = useScratchPublicationHostsBase();
	});
	afterAll(() => base?.dispose());

	test('every action refuses a non-root admin FIRST — nothing loaded, nothing written', async () => {
		let loads = 0;
		const actions = createSetupActions(async () => {
			loads += 1;
			throw new Error('must not load');
		});
		for (const [action, run] of Object.entries(actions)) {
			expect(
				await codeOf(
					run(
						{ name: 'museum_org', draft: v2Draft(), package_base64: 'AA==', passphrase: 'x' },
						ADMIN,
					),
				),
				action,
			).toBe('perm.superuser_required');
		}
		expect(loads).toBe(0);
		expect(existsSync(draftsPath())).toBe(false);
	});

	test('save_draft stores 0600 in the private dir (never the registry), audits; remove_draft drops it', async () => {
		const h = await harness();
		const saved = await h.actions.save_draft({ name: 'museum_org', draft: v2Draft() }, ROOT);
		expect(saved.data).toEqual({ name: 'museum_org', draft: v2Draft() });
		expect(draftsPath().startsWith(base.base)).toBe(true);
		expect(statSync(draftsPath()).mode & 0o777).toBe(0o600);
		expect(existsSync(registryPath())).toBe(false); // a draft is not a paired host
		expect(h.audits).toEqual([
			expect.objectContaining({
				what: 'SAVE',
				action: 'publication_hosts.save_draft',
				draft: 'museum_org',
				listen: '127.0.0.1:8471',
			}),
		]);
		// the same name twice: the field is named
		const again = await errorOf(
			h.actions.save_draft({ name: 'museum_org', draft: v2Draft() }, ROOT),
		);
		expect(again.code).toBe('publication_host_setup.draft_invalid');
		expect(again.details).toEqual({ fields: 'name' });
		// the panel lists it, awaiting installation
		const rows = await draftRows(h.deps, loadRegistry());
		expect(rows.state).toBe('ok');
		expect(rows.drafts?.map((r) => [r.name, r.state, r.kit])).toEqual([
			['museum_org', 'awaiting', null],
		]);
		await h.actions.remove_draft({ name: 'museum_org' }, ROOT);
		expect((await draftRows(h.deps, loadRegistry())).drafts).toEqual([]);
		expect(h.audits.at(-1)).toMatchObject({ what: 'DELETE', draft: 'museum_org' });
		expect(await codeOf(h.actions.remove_draft({ name: 'museum_org' }, ROOT))).toBe(
			'maintenance.action_refused',
		);
	});

	test('a refused draft names its fields in details and its sentences in the message; nothing stored', async () => {
		const h = await harness();
		const error = await errorOf(
			h.actions.save_draft(
				{
					name: 'museum_org',
					draft: { ...v2Draft(), v2: { ...v2Draft().v2, user: 'museum_org_agent' } },
				},
				ROOT,
			),
		);
		expect(error.code).toBe('publication_host_setup.draft_invalid');
		expect(error.details).toEqual({ fields: 'v2.user' });
		expect(error.publicMessage).toContain('v2.user');
		expect(existsSync(draftsPath())).toBe(false);
		expect(h.audits).toEqual([]);
		// a bad name is refused before anything loads
		expect(
			(await errorOf(h.actions.save_draft({ name: '../x', draft: v2Draft() }, ROOT))).details,
		).toEqual({ fields: 'name' });
	});

	test('a corrupt drafts file is LOUD: drafts_invalid on the panel and on the actions, never "no drafts"', async () => {
		writeFileSync(draftsPath(), '{"version":1,"drafts":[{"name":"x"}]}\n', { mode: 0o600 });
		const h = await harness();
		expect(await draftRows(h.deps, loadRegistry())).toEqual({
			state: 'drafts_invalid',
			drafts: null,
		});
		expect(await codeOf(h.actions.save_draft({ name: 'museum_org', draft: v2Draft() }, ROOT))).toBe(
			'publication_host_setup.drafts_invalid',
		);
		expect(await codeOf(h.actions.propose_draft({ domain: 'museum.org' }, ROOT))).toBe(
			'publication_host_setup.drafts_invalid',
		);
		// a widened mode is refused like the registry's (unreadable), never trusted
		writeFileSync(draftsPath(), '{"version":1,"drafts":[]}\n');
		chmodSync(draftsPath(), 0o644);
		expect(await draftRows(h.deps, loadRegistry())).toEqual({
			state: 'drafts_invalid',
			drafts: null,
		});
	});

	test('ONE MACHINE IS THE DEFAULT: propose_draft without a topology proposes a socket listener + the work group', async () => {
		const h = await harness();
		for (const options of [{ domain: 'museum.org' }, { domain: 'museum.org', machines: 'x' }]) {
			const answer = await h.actions.propose_draft(options, ROOT);
			expect((answer.data as { draft: PanelDraft }).draft, JSON.stringify(options)).toMatchObject({
				listen: { kind: 'unix' },
				engine_group: 'dedalo_pubagent',
			});
		}
		const two = await h.actions.propose_draft(
			{ domain: 'museum.org', machines: 'two', listen_host: '10.0.0.5' },
			ROOT,
		);
		expect((two.data as { draft: PanelDraft }).draft.listen.kind).toBe('tls');
	});

	test('save_draft steers by topology: one machine → the install block (no kit); two → the kit', async () => {
		const h = await harness();
		const one = await h.actions.save_draft({ name: 'museum_org', draft: unixDraft() }, ROOT);
		expect(one.msg).toBe(savedDraftSentence('museum_org', 'unix'));
		expect(one.msg).toContain('install block');
		expect(one.msg).not.toContain('Build its kit');
		const two = await h.actions.save_draft(
			{
				name: 'archive_org',
				draft: v2Draft({
					instance: 'archive_org',
					site: { domain: 'archive.org' },
					agent_user: 'archive_org_agent',
					v2: { unit: 'dedalo-publication-api-v2-archive_org', user: 'archive_org_v2', port: 3101 },
					listen: { kind: 'tls', host: '10.0.0.7', port: 8471 },
				}),
			},
			ROOT,
		);
		expect(two.msg).toBe(savedDraftSentence('archive_org', 'tls'));
		expect(two.msg).toContain('Build its kit');
	});

	test('the panel rows: an awaiting one-machine draft carries its block; two machines none; the source is read once, and its failure hides only the block', async () => {
		let reads = 0;
		const h = await harness({
			installSource: async () => {
				reads += 1;
				return { ...SOURCE, agentDeps: false };
			},
		});
		await h.actions.save_draft({ name: 'museum_org', draft: unixDraft() }, ROOT);
		await h.actions.save_draft(
			{
				name: 'archive_org',
				draft: v2Draft({
					instance: 'archive_org',
					site: { domain: 'archive.org' },
					agent_user: 'archive_org_agent',
					v2: { unit: 'dedalo-publication-api-v2-archive_org', user: 'archive_org_v2', port: 3101 },
					listen: { kind: 'tls', host: '10.0.0.7', port: 8471 },
				}),
			},
			ROOT,
		);
		const rows = await draftRows(h.deps, loadRegistry());
		const one = rows.drafts?.find((row) => row.name === 'museum_org');
		const two = rows.drafts?.find((row) => row.name === 'archive_org');
		expect(one?.install).toEqual(
			oneMachineInstall('museum_org', unixDraft(), { ...SOURCE, agentDeps: false }),
		);
		expect(two?.install).toBeNull();
		expect(reads).toBe(1);
		// paired by init (the registry holds it over the socket): no block any more
		saveRegistry({
			version: 1,
			hosts: [
				host('museum_org', 'museum_org', {
					kind: 'unix',
					socket: '/run/dedalo_publication_host/museum_org.sock',
				}),
			],
		});
		const paired = (await draftRows(h.deps, loadRegistry())).drafts?.find(
			(row) => row.name === 'museum_org',
		);
		expect(paired).toMatchObject({ state: 'paired', paired_as: 'museum_org', install: null });
		// an unreadable source: the rows still render (kit path), the block is absent, logged
		const broken = await harness({
			installSource: async () => {
				throw new Error('no release tree');
			},
		});
		const spy = spyOn(console, 'error').mockImplementation(() => {});
		try {
			saveRegistry({ version: 1, hosts: [] });
			const rows2 = await draftRows(broken.deps, loadRegistry());
			expect(rows2.state).toBe('ok');
			expect(rows2.drafts?.find((row) => row.name === 'museum_org')?.install).toBeNull();
			expect(spy).toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	test('propose_draft: the convention + the work group + the media root (one machine)', async () => {
		const h = await harness();
		const answer = await h.actions.propose_draft({ domain: ' Museum.Org ', machines: 'one' }, ROOT);
		expect(answer.data).toMatchObject({
			name: 'museum_org',
			draft: {
				instance: 'museum_org',
				listen: { kind: 'unix' },
				engine_group: 'dedalo_pubagent',
				media: { mode: 'shared', root: '/srv/dedalo/media' },
			},
		});
	});

	test('build_kit maps a refusal to publication_host_setup.kit_refused with its reason; download needs a built kit', async () => {
		const h = await harness();
		await h.actions.save_draft({ name: 'museum_org', draft: v2Draft() }, ROOT);
		const error = await errorOf(h.actions.build_kit({ name: 'museum_org' }, ROOT));
		expect(error.code).toBe('publication_host_setup.kit_refused');
		expect(error.details).toEqual({ reason: 'no_verified_release' });
		expect(error.publicMessage).toContain('hostagent:pack');
		expect(h.kitBuilds).toEqual(['museum_org']);
		expect(await codeOf(h.actions.download_kit({ name: 'museum_org' }, ROOT))).toBe(
			'maintenance.action_refused',
		);
		expect(await codeOf(h.actions.build_kit({ name: 'nobody' }, ROOT))).toBe(
			'maintenance.action_refused',
		);
	});
});

// ------------------------------------------------------------------------------ 3. the kit

const AGENT_REL = 'publication/host_agent';

/** An INSTALLED tree: the checkout's tracked kit source, the install stamp, the manifest. */
async function installedTree(withManifest = true): Promise<string> {
	const root = mkdtempSync(join(scratch, 'tree_'));
	const listed = Bun.spawnSync(
		[
			'git',
			'ls-files',
			'-z',
			'--',
			AGENT_REL,
			'.bun-version',
			'.bun-sha256',
			'publication/server_api/v2/.env.example',
			'publication/server_api/v1/config_api/sample.server_config_api.php',
		],
		{ cwd: REPO },
	);
	for (const rel of listed.stdout.toString().split('\0').filter(Boolean)) {
		if (!existsSync(join(REPO, rel))) continue;
		mkdirSync(dirname(join(root, rel)), { recursive: true });
		cpSync(join(REPO, rel), join(root, rel));
	}
	mkdirSync(dirname(join(root, INSTALL_STAMP_PATH)), { recursive: true });
	writeFileSync(
		join(root, INSTALL_STAMP_PATH),
		JSON.stringify({ digest: DIGEST, channel: 'master' }),
	);
	if (withManifest) await writePublicationManifest(root, DIGEST);
	return root;
}

/** The production install's stand-in: this checkout's zod, copied (the real install is the drill's). */
const fakeInstall =
	(calls: string[]) =>
	async (agentDir: string): Promise<void> => {
		calls.push(agentDir);
		cpSync(join(REPO, 'node_modules/zod'), join(agentDir, 'node_modules/zod'), { recursive: true });
	};

async function unpack(file: string): Promise<string> {
	const dest = mkdtempSync(join(scratch, 'kit_'));
	await extractBundle(
		Bun.file(file).stream(),
		dest,
		{ maxBytes: 1 << 28, maxEntries: 50_000, maxPathLength: 1024 },
		[],
	);
	return dest;
}

describe('the kit: verified source, the agent judges the draft, deterministic, cached', () => {
	let tree: string;
	beforeAll(async () => {
		tree = await installedTree();
	});

	test('built from the verified tree: MANIFEST + draft.json + install.sh + source/ (no tests, no v1 sample for v2-only)', async () => {
		const installs: string[] = [];
		const seams: KitBuildSeams = {
			treeRoot: tree,
			backupRoot: mkdtempSync(join(scratch, 'backup_')),
			digest: DIGEST,
			version: '7.0.0',
			installDeps: fakeInstall(installs),
			// this work system's entity name rides in the kit's draft (never asked by init)
			entity: 'museo',
		};
		const kit = await buildPanelKit('museum_org', v2Draft(), seams);
		expect(kit).toMatchObject({
			name: 'museum_org',
			instance: 'museum_org',
			release: '7.0.0_b2c3d4e',
			file_name: 'dedalo_publication_host_kit_museum_org.tar.gz',
		});
		expect(kit.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(statSync(kit.file).mode & 0o777).toBe(0o600);
		const dest = await unpack(kit.file);
		expect(JSON.parse(readFileSync(join(dest, 'draft.json'), 'utf8'))).toEqual({
			...v2Draft(),
			entity: 'museo',
		});
		// the cached kit is this work system's: another entity name is another draft file
		expect(await cachedPanelKit('museum_org', v2Draft(), seams)).not.toBeNull();
		expect(await cachedPanelKit('museum_org', v2Draft(), { ...seams, entity: 'otro' })).toBeNull();
		expect(readFileSync(join(dest, 'install.sh'), 'utf8')).toBe(
			readFileSync(join(REPO, AGENT_REL, 'deploy/install.sh'), 'utf8'),
		);
		expect(existsSync(join(dest, 'source', AGENT_REL, 'src/provision/layout.ts'))).toBe(true);
		expect(existsSync(join(dest, 'source', AGENT_REL, 'node_modules/zod/package.json'))).toBe(true);
		expect(existsSync(join(dest, 'source', AGENT_REL, 'tests'))).toBe(false);
		expect(existsSync(join(dest, 'source', AGENT_REL, '.env.test'))).toBe(false);
		expect(
			existsSync(
				join(dest, 'source/publication/server_api/v1/config_api/sample.server_config_api.php'),
			),
		).toBe(false);
		expect(existsSync(join(dest, 'source/.bun-version'))).toBe(true);
		const manifest = readFileSync(join(dest, 'MANIFEST'), 'utf8');
		expect(manifest.split('\n')[0]).toBe('# dedalo publication-host kit 1');
		expect(manifest).toContain('  draft.json\n');
		// cached: the same draft is the same kit, no second install; the sha is the file's
		expect(await cachedPanelKit('museum_org', v2Draft(), seams)).toMatchObject({
			sha256: kit.sha256,
		});
		expect((await buildPanelKit('museum_org', v2Draft(), seams)).sha256).toBe(kit.sha256);
		expect(installs).toHaveLength(1);
		// another draft is another kit (the cache is keyed on the draft bytes)
		expect(
			await cachedPanelKit('museum_org', v2Draft({ agent_user: 'other_agent' }), seams),
		).toBeNull();
		// deterministic: a fresh build root gives the same bytes
		const again = await buildPanelKit('museum_org', v2Draft(), {
			...seams,
			backupRoot: mkdtempSync(join(scratch, 'backup_')),
		});
		expect(again.sha256).toBe(kit.sha256);
		// v1 + v2: the v1 sample is carried
		const v1 = await buildPanelKit(
			'museum_v1',
			v2Draft({ apis: 'v1_and_v2', v1: { user: 'museum_org_v1' } }),
			seams,
		);
		expect(
			existsSync(
				join(
					await unpack(v1.file),
					'source/publication/server_api/v1/config_api/sample.server_config_api.php',
				),
			),
		).toBe(true);
	}, 120_000);

	test("the AGENT'S parseDraft judges the draft in the kit's copy (a refusal is draft_refused)", async () => {
		const seams: KitBuildSeams = {
			treeRoot: tree,
			backupRoot: mkdtempSync(join(scratch, 'backup_')),
			digest: DIGEST,
			version: '7.0.0',
			installDeps: fakeInstall([]),
		};
		// a key the agent's strict draft schema does not know: the panel's reader never sends one,
		// so the gate builds the draft past it — what the judge must catch on its own
		const smuggled = {
			...v2Draft(),
			paths: { config_base: 'relative/path' },
		} as unknown as PanelDraft;
		const error = await buildPanelKit('museum_org', smuggled, seams).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(KitBuildError);
		expect((error as KitBuildError).reason).toBe('draft_refused');
	}, 120_000);

	test('an agent lockfile entry outside the registry is deps_unpinned, before any install', async () => {
		const unpinned = await installedTree(false);
		const lock = join(unpinned, AGENT_REL, 'bun.lock');
		writeFileSync(
			lock,
			readFileSync(lock, 'utf8').replace(
				'"packages": {',
				'"packages": {\n    "zz_local": ["zz_local@file:../zz_local", {}],',
			),
		);
		await writePublicationManifest(unpinned, DIGEST);
		const installs: string[] = [];
		const error = await buildPanelKit('museum_org', v2Draft(), {
			treeRoot: unpinned,
			backupRoot: mkdtempSync(join(scratch, 'backup_')),
			digest: DIGEST,
			version: '7.0.0',
			installDeps: fakeInstall(installs),
		}).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(KitBuildError);
		expect((error as KitBuildError).reason).toBe('deps_unpinned');
		expect((error as KitBuildError).paths).toEqual(['bun.lock:zz_local']);
		expect(installs).toEqual([]);
	}, 120_000);

	test('a file changed after the update, a dev checkout, a manifest without the kit census: refused, no kit', async () => {
		const backupRoot = mkdtempSync(join(scratch, 'backup_'));
		const drifted = await installedTree();
		writeFileSync(
			join(drifted, AGENT_REL, 'src/provision/layout.ts'),
			'// edited after the update\n',
			{ flag: 'a' },
		);
		const reasonOf = async (seams: KitBuildSeams) =>
			(await buildPanelKit('museum_org', v2Draft(), seams).then(
				() => null,
				(e: unknown) => e,
			)) as KitBuildError | null;
		const drift = await reasonOf({
			treeRoot: drifted,
			backupRoot,
			digest: DIGEST,
			version: '7.0.0',
			installDeps: fakeInstall([]),
		});
		expect(drift?.reason).toBe('drift');
		expect(drift?.paths.join(' ')).toContain('src/provision/layout.ts');
		expect(
			// a process with no verified release, and a caller that is not root's build_kit: refused
			// before anything is read (the rest is publication_host_unreleased_kit_native)
			(await reasonOf({ treeRoot: tree, backupRoot, digest: null, version: '7.0.0' }))?.reason,
		).toBe('unreleased_not_allowed');
		const noManifest = await installedTree(false);
		expect(
			(await reasonOf({ treeRoot: noManifest, backupRoot, digest: DIGEST, version: '7.0.0' }))
				?.reason,
		).toBe('missing_manifest');
		// a manifest an older updater wrote (APIs only): the kit census is missing → refused
		const oldManifest = await installedTree(false);
		writeFileSync(
			join(oldManifest, 'src/core/update/publication_manifest.json'),
			JSON.stringify({ version: 1, digest: DIGEST, files: {} }),
		);
		const old = await reasonOf({
			treeRoot: oldManifest,
			backupRoot,
			digest: DIGEST,
			version: '7.0.0',
		});
		expect(old?.reason).toBe('drift');
		expect(
			readdirSync(backupRoot, { recursive: true }).some((f) => String(f).endsWith('.tar.gz')),
		).toBe(false);
	}, 120_000);

	test("a build in flight is the DRAFT's: another draft under the same name is its own build; a removal waits for it", async () => {
		const seams: KitBuildSeams = {
			treeRoot: tree,
			backupRoot: mkdtempSync(join(scratch, 'backup_')),
			digest: DIGEST,
			version: '7.0.0',
			installDeps: fakeInstall([]),
		};
		const first = buildPanelKit('museum_org', v2Draft(), seams);
		const second = buildPanelKit('museum_org', v2Draft({ agent_user: 'other_agent' }), seams);
		const [a, b] = await Promise.all([first, second]);
		expect(a.sha256).not.toBe(b.sha256);
		// a removal issued while a build runs still leaves no kit behind
		const third = buildPanelKit('museum_x', v2Draft(), seams);
		await removePanelKit('museum_x', seams); // waits for `third`, then deletes what it wrote
		await third;
		expect(await cachedPanelKit('museum_x', v2Draft(), seams)).toBeNull();
	}, 120_000);

	test('the read-time re-hash: a file changed AFTER the tree check (during the install) is refused, named', async () => {
		const swapped = await installedTree();
		const edit = async (agentDir: string) => {
			await fakeInstall([])(agentDir);
			writeFileSync(join(swapped, '.bun-version'), '9.9.9\n'); // the tree check already passed
		};
		const error = await buildPanelKit('museum_org', v2Draft(), {
			treeRoot: swapped,
			backupRoot: mkdtempSync(join(scratch, 'backup_')),
			digest: DIGEST,
			version: '7.0.0',
			installDeps: edit,
		}).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(KitBuildError);
		expect((error as KitBuildError).reason).toBe('drift');
		expect((error as KitBuildError).paths).toEqual(['.bun-version']);
	}, 120_000);
});

// --------------------------------------------------------------------------- 4. the upload

describe('pair_package: the sealed package completes a saved draft, through the shared path', () => {
	let pki: TestPki;
	let agent: MockAgent;
	let base: ReturnType<typeof useScratchPublicationHostsBase>;
	let passphrase: string;

	beforeAll(() => {
		pki = mintTestPki('dedalo-setup-test');
		agent = startMockAgent({ kind: 'tls', pki }, 'museum_org', TOKEN);
	});
	afterAll(() => {
		agent.stop();
		base?.dispose();
	});
	beforeEach(() => {
		base?.dispose();
		base = useScratchPublicationHostsBase();
		agent.reset();
		passphrase = newPassphrase();
	});

	const draftAt = (port: number, over: Partial<PanelDraft> = {}) =>
		v2Draft({ listen: { kind: 'tls', host: '127.0.0.1', port }, ...over });
	const fragment = (instance: string, port: number, token = TOKEN) =>
		[
			`${FRAGMENT_KEYS.instance}="${instance}"`,
			`${FRAGMENT_KEYS.url}="https://127.0.0.1:${port}/publication/host_agent"`,
			`${FRAGMENT_KEYS.fingerprint}="${publicationHostFingerprint(instance, token)}"`,
			'',
		].join('\n');
	const sealed = (instance = 'museum_org', port = agent.port, token = TOKEN) =>
		Buffer.from(
			sealPairingPackage(
				{ fragment: fragment(instance, port, token), token, bundle: pki.bundlePem },
				passphrase,
			),
		).toString('base64');

	async function withDraft(draft: PanelDraft = draftAt(agent.port)): Promise<Harness> {
		const h = await harness();
		await h.actions.save_draft({ name: 'museum_org', draft }, ROOT);
		h.audits.length = 0;
		return h;
	}
	const nothingStored = () => {
		expect(loadRegistry().hosts).toEqual([]);
		expect(existsSync(hostSecretDir('museum_org'))).toBe(false);
	};
	const reasonOf = async (promise: Promise<unknown>) => {
		const error = await errorOf(promise);
		return error.code === 'publication_host_setup.pairing_refused'
			? String(error.details?.reason)
			: error.code;
	};

	test('the happy path: bound to the draft, proved live over mTLS (no bearer), committed, audited, draft paired', async () => {
		const h = await withDraft();
		const logs: string[] = [];
		const spies = (['info', 'warn', 'error', 'log'] as const).map((level) =>
			spyOn(console, level).mockImplementation((...args: unknown[]) => {
				logs.push(args.map(String).join(' '));
			}),
		);
		let answer: Awaited<ReturnType<Harness['actions']['pair_package']>>;
		try {
			answer = await h.actions.pair_package(
				{ name: 'museum_org', package_base64: sealed(), passphrase },
				ROOT,
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(answer.data).toEqual({
			name: 'museum_org',
			instance: 'museum_org',
			address_label: `https://127.0.0.1:${agent.port}`,
		});
		// the next step after a pairing: First use (docs step 10), offered under the draft
		expect(answer.msg).toEndWith(FIRST_USE_NEXT);
		const [record] = loadRegistry().hosts;
		expect(record).toMatchObject({
			name: 'museum_org',
			instance: 'museum_org',
			address: { kind: 'tls', host: '127.0.0.1', port: agent.port },
		});
		expect(record?.fingerprint).toBe(publicationHostFingerprint('museum_org', TOKEN));
		for (const file of readdirSync(hostSecretDir('museum_org'))) {
			expect(statSync(join(hostSecretDir('museum_org'), file)).mode & 0o777, file).toBe(0o600);
		}
		// the proof: /health only, never a bearer
		expect(agent.requests.map((r) => r.path)).toEqual(['/publication/host_agent/health']);
		expect(
			agent.requests.every((r) => r.authorization === null || r.authorization === undefined),
		).toBe(true);
		expect(h.audits).toEqual([
			expect.objectContaining({
				what: 'SAVE',
				action: 'publication_hosts.pair_package',
				host: 'museum_org',
				instance: 'museum_org',
			}),
		]);
		// the draft now reads paired (derived from the registry)
		const rows = await draftRows(h.deps, loadRegistry());
		expect(rows.drafts?.map((r) => [r.state, r.paired_as])).toEqual([['paired', 'museum_org']]);
		expect(
			await reasonOf(
				h.actions.pair_package({ name: 'museum_org', package_base64: sealed(), passphrase }, ROOT),
			),
		).toBe('draft_paired');
		// NO SECRET anywhere it could leak: the answer, the log lines, the audit rows
		const visible = JSON.stringify([answer, logs, h.audits]);
		for (const secret of [
			TOKEN,
			passphrase,
			passphrase.replace(/-/g, ''),
			'PRIVATE KEY',
			'BEGIN CERTIFICATE',
			publicationHostFingerprint('museum_org', TOKEN),
		]) {
			expect(visible.includes(secret), secret).toBe(false);
		}
	});

	test('a wrong passphrase and a tampered package: one refusal (package_auth), nothing stored, nothing dialled', async () => {
		const h = await withDraft();
		const other = newPassphrase();
		expect(
			await reasonOf(
				h.actions.pair_package(
					{ name: 'museum_org', package_base64: sealed(), passphrase: other },
					ROOT,
				),
			),
		).toBe('package_auth');
		const bytes = Buffer.from(sealed(), 'base64');
		bytes.writeUInt8(bytes.readUInt8(bytes.length - 20) ^ 0x01, bytes.length - 20);
		expect(
			await reasonOf(
				h.actions.pair_package(
					{ name: 'museum_org', package_base64: bytes.toString('base64'), passphrase },
					ROOT,
				),
			),
		).toBe('package_auth');
		expect(
			await reasonOf(
				h.actions.pair_package(
					{
						name: 'museum_org',
						package_base64: Buffer.from('not a package').toString('base64'),
						passphrase,
					},
					ROOT,
				),
			),
		).toBe('package_invalid');
		expect(
			await reasonOf(
				h.actions.pair_package(
					{ name: 'museum_org', package_base64: sealed(), passphrase: 'short' },
					ROOT,
				),
			),
		).toBe('passphrase_shape');
		expect(
			await reasonOf(
				h.actions.pair_package({ name: 'museum_org', package_base64: '***', passphrase }, ROOT),
			),
		).toBe('input');
		nothingStored();
		expect(agent.requests).toEqual([]);
	});

	test('a package for ANOTHER instance, or naming ANOTHER address than the draft: refused before any dial', async () => {
		const h = await withDraft();
		expect(
			await reasonOf(
				h.actions.pair_package(
					{ name: 'museum_org', package_base64: sealed('archive_org'), passphrase },
					ROOT,
				),
			),
		).toBe('draft_mismatch');
		// the package points at another listener (an attacker's agent, or another install)
		const decoy = startMockAgent({ kind: 'tls', pki }, 'museum_org', TOKEN);
		try {
			expect(
				await reasonOf(
					h.actions.pair_package(
						{ name: 'museum_org', package_base64: sealed('museum_org', decoy.port), passphrase },
						ROOT,
					),
				),
			).toBe('address_mismatch');
			expect(decoy.requests).toEqual([]);
		} finally {
			decoy.stop();
		}
		nothingStored();
		expect(agent.requests).toEqual([]);
	});

	test('the agent at the draft address publishes ANOTHER fingerprint: pairing_mismatch, nothing stored, no bearer', async () => {
		const h = await withDraft();
		agent.setToken(OTHER_TOKEN); // re-provisioned: /health publishes another fingerprint
		// the failure names the host being paired, never the throwaway staging dir
		const named = await errorOf(
			h.actions.pair_package({ name: 'museum_org', package_base64: sealed(), passphrase }, ROOT),
		);
		expect(named.code).toBe('publication_host.pairing_mismatch');
		expect(named.coordinates?.publication_host).toBe('museum_org');
		agent.reset();
		agent.setToken(OTHER_TOKEN);
		expect(
			await reasonOf(
				h.actions.pair_package({ name: 'museum_org', package_base64: sealed(), passphrase }, ROOT),
			),
		).toBe('publication_host.pairing_mismatch');
		nothingStored();
		expect(agent.requests.map((r) => r.path)).toEqual(['/publication/host_agent/health']);
		expect(h.audits).toEqual([]);
		// the staging copy is gone too
		expect(
			existsSync(join(base.base, 'publication_hosts'))
				? readdirSync(join(base.base, 'publication_hosts'))
				: [],
		).toEqual([]);
	});

	test('no draft, a one-machine draft, a non-root caller: refused, nothing stored', async () => {
		const h = await harness();
		expect(
			await reasonOf(
				h.actions.pair_package({ name: 'museum_org', package_base64: sealed(), passphrase }, ROOT),
			),
		).toBe('draft_unknown');
		await h.actions.save_draft(
			{ name: 'museum_org', draft: v2Draft({ listen: { kind: 'unix' }, engine_group: 'dedalo' }) },
			ROOT,
		);
		expect(
			await reasonOf(
				h.actions.pair_package({ name: 'museum_org', package_base64: sealed(), passphrase }, ROOT),
			),
		).toBe('socket_package');
		expect(
			await codeOf(
				h.actions.pair_package({ name: 'museum_org', package_base64: sealed(), passphrase }, ADMIN),
			),
		).toBe('perm.superuser_required');
		nothingStored();
		expect(agent.requests).toEqual([]);
	});

	test('packageBinding is the check (unit): instance, then host and port', () => {
		const bind = packageBinding(draftAt(8471));
		const fields = {
			instance: 'museum_org',
			fingerprint: 'f'.repeat(64),
			url: null,
			socket: null,
			tlsBundle: null,
			token: null,
		};
		expect(() => bind(fields, { kind: 'tls', host: '127.0.0.1', port: 8471 })).not.toThrow();
		for (const [f, address] of [
			[
				{ ...fields, instance: 'other' },
				{ kind: 'tls', host: '127.0.0.1', port: 8471 },
			],
			[fields, { kind: 'tls', host: '127.0.0.2', port: 8471 }],
			[fields, { kind: 'tls', host: '127.0.0.1', port: 8472 }],
			[fields, { kind: 'unix', socket: '/run/x.sock' }],
		] as const) {
			expect(() => bind(f, address as never)).toThrow(DedaloError);
		}
	});

	test('a saved registry entry under the draft name: name_taken from the shared slot check', async () => {
		const h = await withDraft();
		saveRegistry({
			version: 1,
			hosts: [host('museum_org', 'unrelated', { kind: 'tls', host: '10.1.1.1', port: 9000 })],
		});
		expect(
			await reasonOf(
				h.actions.pair_package({ name: 'museum_org', package_base64: sealed(), passphrase }, ROOT),
			),
		).toBe('name_taken');
		expect(loadRegistry().hosts.map((x) => x.instance)).toEqual(['unrelated']);
	});
});

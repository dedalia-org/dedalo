/**
 * PUBLICATION HOST DRAFT — THE DATABASE NAMES (clarity plan P1, "never ask what a machine
 * knows"; OWNER DECISION 2026-11-28: "only databases names. User and PW will be different of the
 * work system, they must be a read only user").
 *
 * WHAT IS HELD, as outcomes:
 *   1. THE SOURCE: the names come from the work system's OWN diffusion configuration — every
 *      `database` / `database_alias` node of a diffusion domain, through the publish path's
 *      identifier chokepoint (diffusion/api/info.ts publicationTargetDatabases). Asserted on a
 *      BUILT situation (the generic `zzdif` domain, provisioned through the engine's write path
 *      and torn down with residue asserted 0) — never on whatever the ambient ontology holds.
 *   2. THE DRAFT a proposal makes from that situation carries exactly those names, and NOTHING
 *      ELSE about the database: no account, no password, no host — in the panel draft, in the
 *      one-machine block root pastes, and in the draft a kit carries.
 *   3. The agent's own parser (`provision init`'s parseDraft) accepts what the panel writes, on
 *      one machine and on two.
 *   4. A draft that tries to carry a credential beside the names is refused by the panel reader
 *      AND by the agent's parser, each naming the field.
 *   5. No target: the draft has no `databases` block at all (init then asks), and the proposal
 *      says there is none.
 *
 * MUTATIONS (each made, each red, each restored — see the commit):
 *   - proposeDraft dropping `databases` → (2) red;
 *   - readDatabases admitting a `user` key → (4) red;
 *   - publicationTargetDatabases reading the configured domain instead of the named one → (1) red.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { proposedDatabase } from '../../publication/host_agent/src/provision/init/draft.ts';
import { parseDraft } from '../../publication/host_agent/src/provision/init/draft_schema.ts';
import {
	createSetupActions,
	engineFacts,
	loadDefaultSetupDeps,
	newDatabaseRequest,
	proposedNewDatabase,
	type SetupDeps,
} from '../../src/core/area_maintenance/widgets/publication_host_setup.ts';
import {
	DraftInvalid,
	draftJson,
	type InstallSource,
	oneMachineDraftJson,
	type PanelDraft,
	proposeDraft,
	proposedDatabases,
	readPanelDraft,
} from '../../src/core/publication_host/drafts.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { publicationTargetDatabases } from '../../src/diffusion/api/info.ts';
import {
	dropZzdifDomain,
	ensureZzdifDomain,
	ZZDIF_DOMAIN_NAME,
	ZZDIF_GLOBAL_ALIAS_DATABASE,
	ZZDIF_GLOBAL_DATABASE,
} from '../helpers/zzdif_diffusion_domain.ts';

const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const EMPTY = { drafts: [], registry: { version: 1 as const, hosts: [] } };
const SOURCE: InstallSource = {
	root: '/opt/dedalo/master_dedalo',
	bun: '/opt/dedalo/.bun/bin/bun',
	user: 'dedalo',
	privateDir: '/opt/dedalo/private',
};

/** The databases the zzdif situation declares (test/helpers/zzdif_diffusion_domain.ts header). */
const ZZDIF_DATABASES = [
	'zzdif_publication_db',
	'zzdif_alias_source_db',
	'zzdif_broken_db',
	ZZDIF_GLOBAL_DATABASE,
	ZZDIF_GLOBAL_ALIAS_DATABASE,
];

/** Any key, at any depth, that could name a credential or a connection. */
const CREDENTIAL_KEY = /user|pass|pw|account|secret|token|host|socket|port|credential/i;
function keysOf(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(keysOf);
	if (typeof value !== 'object' || value === null) return [];
	return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
}

/** The panel's actions over a work system whose diffusion domain is the built one. */
async function actionsOver(
	databases: SetupDeps['publicationDatabases'],
	entity: string | null = null,
): Promise<ReturnType<typeof createSetupActions>> {
	const real = await loadDefaultSetupDeps();
	const deps: SetupDeps = {
		...real,
		loadRegistry: () => ({ version: 1, hosts: [] }),
		loadDrafts: () => ({ version: 1, drafts: [] }),
		engineAccount: () => 'dedalo',
		engineMediaRoot: () => '/srv/dedalo/media',
		publicationDatabases: databases,
		engineEntity: () => entity,
	};
	return createSetupActions(async () => deps);
}

interface Proposal {
	name: string;
	draft: PanelDraft;
	target_databases: string[];
	invalid_target_databases: string[];
	new_database: string | null;
}

describe('the names come from a BUILT diffusion situation (generic zzdif domain)', () => {
	let targets: { databases: string[]; invalid: string[] };

	beforeAll(async () => {
		await ensureZzdifDomain();
		targets = await publicationTargetDatabases(ZZDIF_DOMAIN_NAME);
	});

	afterAll(async () => {
		// Hermeticity is ASSERTED, not trusted: dropSituation returns the residue.
		expect(await dropZzdifDomain()).toBe(0);
	});

	test('1. every database node of the domain, as the publish path names it — and only those', () => {
		expect([...targets.databases].sort()).toEqual([...ZZDIF_DATABASES].sort());
		expect(targets.invalid).toEqual([]);
		// anti-vacuity: the fixture really declares several targets
		expect(targets.databases.length).toBeGreaterThanOrEqual(5);
	});

	test('1b. the domain is a NAME: another one yields nothing (the names are not ambient)', async () => {
		expect(await publicationTargetDatabases('zz_no_such_diffusion_domain')).toEqual({
			databases: [],
			invalid: [],
		});
	});

	test('2. propose_draft: the draft carries EXACTLY those names for v2, the first for v1 — and no credential anywhere', async () => {
		const actions = await actionsOver(async () => publicationTargetDatabases(ZZDIF_DOMAIN_NAME));
		const answer = await actions.propose_draft(
			{ domain: 'museum.org', machines: 'one', apis: 'v1_and_v2' },
			ROOT,
		);
		const proposal = answer.data as Proposal;
		expect(proposal.draft.databases).toEqual({
			v2: targets.databases,
			v1: targets.databases[0] as string,
		});
		// which exist, so the form can say which apply
		expect(proposal.target_databases).toEqual(targets.databases);
		expect(proposal.invalid_target_databases).toEqual([]);
		// NAMES ONLY: the block has two keys, both names; nothing of an account, a password, a host
		expect(Object.keys(proposal.draft.databases ?? {}).sort()).toEqual(['v1', 'v2']);
		expect(keysOf(proposal.draft.databases)).toEqual(['v2', 'v1']);
		const allowed = ['agent_user', 'user', 'host', 'port']; // the OS accounts and the agent's own listener
		expect(keysOf(proposal.draft).filter((key) => CREDENTIAL_KEY.test(key))).toEqual(
			keysOf(proposal.draft).filter((key) => allowed.includes(key)),
		);
		expect(JSON.stringify(proposal.draft)).not.toMatch(/passw|secret|token/i);
		// the reader accepts what the proposal made (it is what Save sends back)
		expect(readPanelDraft(proposal.draft)).toEqual(proposal.draft);
	});

	test('2b. a v2-only draft names no v1 database', async () => {
		const actions = await actionsOver(async () => publicationTargetDatabases(ZZDIF_DOMAIN_NAME));
		const answer = await actions.propose_draft({ domain: 'museum.org', machines: 'two' }, ROOT);
		expect((answer.data as Proposal).draft.databases).toEqual({ v2: targets.databases });
	});

	test('3. what the panel writes is what `provision init` reads: the one-machine block and the kit draft both parse, names intact', () => {
		const one = proposeDraft(
			{
				domain: 'museum.org',
				machines: 'one',
				listenHost: '',
				apis: 'v1_and_v2',
				engineAccount: 'dedalo',
				mediaRoot: '/srv/dedalo/media',
				databases: targets.databases,
			},
			EMPTY,
		).draft;
		const block = JSON.parse(oneMachineDraftJson(one, SOURCE));
		expect(block.databases).toEqual({ v2: targets.databases, v1: targets.databases[0] });
		expect(parseDraft(block, 'the block').databases).toEqual(block.databases);
		expect(block.work.user).toBe('dedalo'); // the work block rides beside it, unchanged
		const two = proposeDraft(
			{
				domain: 'museum.org',
				machines: 'two',
				listenHost: '10.0.0.2',
				apis: 'v2_only',
				engineAccount: null,
				mediaRoot: null,
				databases: targets.databases,
			},
			EMPTY,
		).draft;
		// (the operator types the publication host's media directory: the proposal leaves it open)
		const kitDraft = JSON.parse(draftJson({ ...two, media: { mode: 'copy', root: '/srv/media' } }));
		expect(kitDraft.listen.kind).toBe('tls');
		expect(parseDraft(kitDraft, 'draft.json').databases).toEqual({ v2: targets.databases });
	});
});

describe('names only: a credential beside them is refused, by the panel and by the agent', () => {
	const base: PanelDraft = {
		instance: 'museum_org',
		layout: 'home',
		apis: 'v1_and_v2',
		listen: { kind: 'unix' },
		agent_user: 'museum_org_agent',
		engine_group: 'dedalo_pubagent',
		web: { server: 'apache' },
		site: { domain: 'museum.org' },
		v1: { user: 'museum_org_v1' },
		media: { mode: 'shared', root: '/srv/dedalo/media' },
		v2: { unit: 'dedalo-publication-api-v2-museum_org', user: 'museum_org_v2' },
	};
	const fieldsOf = (databases: unknown): string[] => {
		try {
			readPanelDraft({ ...base, databases });
			return [];
		} catch (error) {
			if (!(error instanceof DraftInvalid)) throw error;
			return error.issues.map((issue) => issue.field);
		}
	};
	const agentRefuses = (databases: unknown): boolean => {
		try {
			parseDraft({ ...base, databases }, 'd');
			return false;
		} catch {
			return true;
		}
	};

	test('4. accepted: names; refused: an account, a password, a host, a malformed or repeated name', () => {
		expect(fieldsOf({ v2: ['web_museum', 'web_shop'], v1: 'web_museum' })).toEqual([]);
		expect(fieldsOf({ v2: ['web_museum'] })).toEqual([]);
		for (const key of ['user', 'password', 'account', 'host']) {
			const block = { v2: ['web_museum'], [key]: 'dedalo_work' };
			expect(fieldsOf(block), key).toEqual(['databases.v2']);
			expect(agentRefuses(block), key).toBe(true);
		}
		for (const block of [
			{ v2: [] },
			{ v2: ['web museum'] },
			{ v2: ["web';DROP"] },
			{ v2: ['a', 'a'] },
			{ v2: 'web_museum' },
			{},
		]) {
			expect(fieldsOf(block), JSON.stringify(block)).toEqual(['databases.v2']);
			expect(agentRefuses(block), JSON.stringify(block)).toBe(true);
		}
		expect(fieldsOf({ v2: ['a'], v1: 'b`c' })).toEqual(['databases.v1']);
		expect(fieldsOf({ v2: ['a'], v1: 7 })).toEqual(['databases.v1']);
		// v1's database on a draft that serves no v1: refused by both
		const v2Only = { ...base, apis: 'v2_only' as const, v1: undefined };
		expect(() =>
			readPanelDraft({
				...JSON.parse(JSON.stringify(v2Only)),
				databases: { v2: ['a'], v1: 'a' },
			}),
		).toThrow('databases.v1');
		expect(() =>
			parseDraft({ ...JSON.parse(JSON.stringify(v2Only)), databases: { v2: ['a'], v1: 'a' } }, 'd'),
		).toThrow('databases.v1');
	});

	test('RCZ-049: a draft that still carries v2.port (saved before the ruling) is refused, saying what to do', () => {
		const stale = { ...JSON.parse(JSON.stringify(base)), v2: { ...base.v2, port: 3100 } };
		expect(() => readPanelDraft(stale)).toThrow("Remove 'v2.port'");
	});

	test('a draft without the block is as valid as before (init then asks for the names)', () => {
		expect(readPanelDraft(base).databases).toBeUndefined();
		expect(parseDraft(base, 'd').databases).toBeUndefined();
	});
});

describe("no target, or names init would refuse: the draft omits them — or, publishing nowhere, proposes init's new name", () => {
	// C11 S4 (RHEL 10): init proposed web_museo, the panel's Propose left the field empty. The
	// panel proposes the SAME name init would (api_ask.ts proposedDatabase on the draft's entity).
	test('5. propose_draft publishing into NO database: the new name init proposes (web_<entity>), said as new; v1 reads it too', async () => {
		const actions = await actionsOver(async () => ({ databases: [], invalid: [] }), 'museo');
		const answer = await actions.propose_draft(
			{ domain: 'museum.org', machines: 'one', apis: 'v1_and_v2' },
			ROOT,
		);
		const proposal = answer.data as Proposal;
		expect(proposal.draft.databases).toEqual({
			v2: [proposedDatabase('museo') as string],
			v1: 'web_museo',
		});
		expect(proposal.new_database).toBe('web_museo');
		expect(proposal.target_databases).toEqual([]);
	});

	test('5b. the entity as init reads it: an inadmissible entity → the instance (web_museum_org); a target named → no new name', async () => {
		const bad = await actionsOver(async () => ({ databases: [], invalid: [] }), 'not an entity!');
		const fromInstance = (
			await bad.propose_draft({ domain: 'museum.org', machines: 'one', apis: 'v2_only' }, ROOT)
		).data as Proposal;
		expect(fromInstance.draft.databases).toEqual({
			v2: [proposedDatabase('museum_org') as string],
		});
		expect(fromInstance.new_database).toBe('web_museum_org');
		// a target with a name init refuses: the work system publishes somewhere — no invented name
		const refusedOnly = await actionsOver(
			async () => ({ databases: [], invalid: ['some label'] }),
			'museo',
		);
		const none = (
			await refusedOnly.propose_draft(
				{ domain: 'museum.org', machines: 'one', apis: 'v2_only' },
				ROOT,
			)
		).data as Proposal;
		expect('databases' in none.draft).toBe(false);
		expect(none.new_database).toBeNull();
		const published = await actionsOver(
			async () => ({ databases: ['web_real'], invalid: [] }),
			'museo',
		);
		const targets = (
			await published.propose_draft(
				{ domain: 'museum.org', machines: 'one', apis: 'v2_only' },
				ROOT,
			)
		).data as Proposal;
		expect(targets.draft.databases).toEqual({ v2: ['web_real'] });
		expect(targets.new_database).toBeNull();
	});

	test('proposedDatabases: repeats collapse; a name outside the grammar is left out, never the whole draft refused', () => {
		expect(proposedDatabases({ apis: 'v2_only', databases: ['a', 'a', 'b'] })).toEqual({
			v2: ['a', 'b'],
		});
		expect(proposedDatabases({ apis: 'v1_and_v2', databases: ['x'.repeat(81), 'web_ok'] })).toEqual(
			{ v2: ['web_ok'], v1: 'web_ok' },
		);
		expect(proposedDatabases({ apis: 'v1_and_v2', databases: [] })).toBeNull();
		expect(proposedDatabases({ apis: 'v2_only' })).toBeNull();
		expect(proposedDatabases({ apis: 'v2_only', databases: ['x'.repeat(81)] })).toBeNull();
	});
});

// propose_draft's parts, each on its own (the CRAP cap split them out of the action): what the
// host tells a one-machine proposal, when a NEW database name is asked for, and the name answered.
describe("propose_draft's parts", () => {
	test('engineFacts: one machine reads the host; two machines read nothing (never asked)', async () => {
		const asked: string[] = [];
		const deps = {
			engineAccount: () => {
				asked.push('account');
				return 'dedalo';
			},
			engineMediaRoot: () => {
				asked.push('media');
				return '/srv/dedalo/media';
			},
			engineWebServer: async () => {
				asked.push('web');
				return 'nginx' as const;
			},
			engineInstallInstance: async () => {
				asked.push('install');
				return 'museo';
			},
		};
		expect(await engineFacts(deps, 'one')).toEqual({
			engineAccount: 'dedalo',
			mediaRoot: '/srv/dedalo/media',
			webServer: 'nginx',
			systemInstall: true,
		});
		expect(
			await engineFacts({ ...deps, engineInstallInstance: async () => null }, 'one'),
		).toMatchObject({ systemInstall: false });
		asked.length = 0;
		expect(await engineFacts(deps, 'two')).toEqual({
			engineAccount: null,
			mediaRoot: null,
			webServer: null,
			systemInstall: false,
		});
		expect(asked).toEqual([]);
	});

	test('newDatabaseRequest: only a work system publishing into NO database asks (the entity read then, not before)', () => {
		let reads = 0;
		const entity = () => {
			reads++;
			return 'museo';
		};
		expect(newDatabaseRequest({ databases: [], invalid: [] }, entity)).toEqual({
			newDatabase: { entity: 'museo' },
		});
		expect(newDatabaseRequest({ databases: ['web_real'], invalid: [] }, entity)).toEqual({});
		expect(newDatabaseRequest({ databases: [], invalid: ['a label'] }, entity)).toEqual({});
		expect(reads).toBe(1);
	});

	test("proposedNewDatabase: the draft's first name when a new one was asked for; else null", () => {
		const draft = { databases: { v2: ['web_museo'] } };
		expect(proposedNewDatabase({ newDatabase: { entity: 'museo' } }, draft)).toBe('web_museo');
		expect(proposedNewDatabase({}, draft)).toBeNull(); // targets: their names are not new
		expect(proposedNewDatabase({ newDatabase: { entity: null } }, {})).toBeNull(); // asked, none admissible
	});
});

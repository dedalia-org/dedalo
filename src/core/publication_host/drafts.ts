/**
 * PUBLICATION-HOST DRAFTS — what the maintenance panel's "New publication host" form makes
 * (engineering/PUBLICATION_HOST_SPEC.md §9.14): a `provision init` DRAFT for one instance, kept
 * on the work system until the publication host is installed from its kit and paired.
 *
 * WHAT A DRAFT IS. Exactly the agent's draft format (publication/host_agent/src/provision/init/
 * draft.ts DraftDeclaration) restricted to the fields the panel asks — instance, layout, apis,
 * listen, the accounts, the v2 unit and port, web.server, site.domain, media — and nothing else:
 * whatever discovery fills on the publication host (the web unit, the PHP-FPM install, the vhost,
 * the OS family, nginx's map mode) is left to `provision init`, which shows each value with its
 * source before it changes anything. The draft carries NO secret, ever (owner decision D6: the
 * database passwords are typed on the publication host; the token is minted there).
 *
 * ONE RULE SET (owner decision D1). A draft is judged by the agent's OWN zero-dependency modules,
 * imported in-process: layout.ts derive() (every field rule of a declaration) and siblings.ts
 * siblingRefusals() (what two instances on one machine may never share), on a STAND-IN
 * declaration — the draft plus the defaults init proposes (draft.ts DEFAULTS, layout.ts
 * layoutPaths) and neutral values for the discovered fields derive() needs (a stand-in PHP-FPM
 * install at the v1 floor, a Debian-family web unit). The stand-ins are never written into the
 * draft; their honest limit is that a discovered value is judged on the publication host, by
 * init, not here. The kit builder then judges the draft file once more with the agent's zod
 * parseDraft, inside the kit's own copy (kit_build.ts).
 *
 * MULTI-INSTANCE. Two drafts are on the same machine when both listen on a socket (one machine:
 * the work system's) or both on TLS at the same address — an IPv4, or a private IPv6 compared in
 * its RFC 5952 form (layout.ts sameListenHost), so `FD00:0::1` and `fd00::1` are one machine.
 * Siblings are the other drafts on
 * that machine — awaiting installation, or paired and still in the registry — and the registry's
 * hosts at that address (their instance and listener: the registry knows no more of them).
 *
 * THE STORE. `<private>/publication_host_drafts.json` (publicationHostsBase(): the test seam
 * redirects it with the registry), mode 0600, through the atomic JSON kernel the registry uses
 * (core/files/atomic_json.ts: bounded fd reads, temp → fsync → rename, flock). NOT the
 * registry: a draft dials nothing and holds no credential. A corrupt store is LOUD (never "no
 * drafts"). Root only: every action that reads or writes it is root's (the widget checks first).
 *
 * A DRAFT'S STATE is derived, never stored: `paired` while the registry holds a host whose
 * instance is the draft's (and, on TLS, at the draft's address), `awaiting` otherwise.
 *
 * ONE MACHINE IS THE DEFAULT (spec §1.1): the public website as another vhost of this server.
 * propose_draft proposes it unless told otherwise, and a one-machine draft is installed with
 * ONE block run here as root (oneMachineInstall: the draft file, the agent's dependencies when
 * missing, install.sh --source <this release tree>) — init pairs it itself; the kit and the
 * sealed package are the two-machine path.
 */

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
	DEFAULTS,
	type DraftDeclaration,
	type DraftWork,
	draftDatabasesProblem,
	draftEntityProblem,
	draftServesV1,
	draftWorkProblem,
	proposedDatabase,
} from '../../../publication/host_agent/src/provision/init/draft.ts';
import {
	type AgentLayout,
	cleanAbsolute,
	comparableHost,
	DOMAIN_PATTERN,
	dedicatedEngineGroup,
	derive,
	FORBIDDEN_HOMES,
	type HostDeclaration,
	INSTANCE_PATTERN,
	LayoutError,
	layoutPaths,
	listenHostProblem,
	sameListenHost,
	V1_PHP_FLOOR,
} from '../../../publication/host_agent/src/provision/layout.ts';
import {
	heldLoopbackPorts,
	type Sibling,
	siblingRefusals,
	v2PortSet,
} from '../../../publication/host_agent/src/provision/siblings.ts';
import { trimChars, trimEndChars } from '../concepts/linear_text.ts';
import {
	JsonFileError,
	readPrivateJsonTextSync,
	withJsonFileLock,
	writeJsonFileAtomic,
} from '../files/atomic_json.ts';
import { V2_DEPS_INSTALL_ARGS } from './api_bundles.ts';
import {
	HOST_NAME,
	type PublicationHostRecord,
	publicationHostsBase,
	RESERVED_HOST_PREFIX,
	type RegistryFile,
} from './registry.ts';

export const DRAFTS_FILE = 'publication_host_drafts.json';
export const DRAFTS_VERSION = 1;
/** A few hundred bytes a draft; a thousand of them fit. */
export const DRAFTS_MAX_BYTES = 1024 * 1024;
/** The proposed TLS port of an agent (the guide's example); the next free one on that address. */
export const DEFAULT_TLS_PORT = 8471;

/** The form's fields — declaration paths, so a refusal names the input it is about. */
export const DRAFT_FIELDS = Object.freeze([
	'name',
	'instance',
	'site.domain',
	'site.home',
	'listen.kind',
	'listen.host',
	'listen.port',
	'web.server',
	'apis',
	'v1.user',
	'media.mode',
	'media.root',
	'layout',
	'agent_user',
	'engine_group',
	'v2.user',
	'v2.unit',
	'v2.port',
	'databases.v2',
	'databases.v1',
] as const);
export type DraftField = (typeof DRAFT_FIELDS)[number];

export interface DraftIssue {
	field: DraftField;
	message: string;
}

/** Every reason a draft was refused, field by field (the widget: publication_host.draft_invalid). */
export class DraftInvalid extends Error {
	readonly issues: readonly DraftIssue[];
	constructor(issues: readonly DraftIssue[]) {
		super(
			`publication-host draft refused: ${issues.map((i) => `${i.field}: ${i.message}`).join('; ')}`,
		);
		this.name = 'DraftInvalid';
		this.issues = Object.freeze([...issues]);
	}
}

export type DraftsErrorReason = 'unreadable' | 'invalid' | 'locked';

/** The store could not be read or written. Never "no drafts". */
export class DraftsStoreError extends Error {
	readonly reason: DraftsErrorReason;
	constructor(reason: DraftsErrorReason, detail: string) {
		super(`publication-host drafts (${reason}): ${detail}`);
		this.name = 'DraftsStoreError';
		this.reason = reason;
	}
}

/** The panel's draft: the agent draft format, restricted (see the header). */
export interface PanelDraft {
	instance: string;
	layout: 'home' | 'system';
	apis: 'v2_only' | 'v1_and_v2';
	listen: { kind: 'unix' } | { kind: 'tls'; host: string; port: number };
	agent_user: string;
	engine_group?: string;
	web: { server: 'apache' | 'nginx' };
	/** `home`: the site's own directory (home layout only); absent = init's `/home/<domain>`. */
	site: { domain: string; home?: string };
	v1?: { user: string };
	media: { mode: 'shared' | 'copy' | 'none'; root?: string };
	v2: { unit: string; user: string; port: number };
	/**
	 * The NAMES of the MariaDB databases the public APIs read (the agent's draft-only
	 * `databases` block): `v2` the list API v2 serves, `v1` the one database API v1 reads by
	 * default. Names only — never an account, never a password (owner decision 2026-11-28):
	 * the APIs connect as a read-only account of their own, typed on the publication host.
	 * Absent: the guided install asks for the names.
	 */
	databases?: { v2?: string[]; v1?: string };
}

export interface StoredDraft {
	/** The registry name the host will be paired as (HOST_NAME). Unique across drafts. */
	name: string;
	created_at: string;
	/** The dd128 user id that saved it (root). */
	created_by: number;
	draft: PanelDraft;
}

export interface DraftsFile {
	version: 1;
	drafts: StoredDraft[];
}

// ------------------------------------------------------------------------- input parsing

const DRAFT_KEYS = [
	'instance',
	'layout',
	'apis',
	'listen',
	'agent_user',
	'engine_group',
	'web',
	'site',
	'v1',
	'media',
	'v2',
	'databases',
];

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Collects issues while reading one untrusted object, field by field. */
class Reader {
	readonly issues: DraftIssue[] = [];
	refuse(field: DraftField, message: string): void {
		if (!this.issues.some((issue) => issue.field === field)) this.issues.push({ field, message });
	}
	text(field: DraftField, value: unknown, pattern: RegExp, what: string): string {
		if (typeof value === 'string' && pattern.test(value)) return value;
		this.refuse(field, `must be ${what}`);
		return '';
	}
	choice<T extends string>(field: DraftField, value: unknown, options: readonly T[]): T {
		if (typeof value === 'string' && (options as readonly string[]).includes(value))
			return value as T;
		this.refuse(field, `must be one of ${options.join(', ')}`);
		return options[0] as T;
	}
	port(field: DraftField, value: unknown): number {
		if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535)
			return value;
		this.refuse(field, 'must be an integer port 1-65535');
		return 0;
	}
	object(field: DraftField, value: unknown, keys: readonly string[]): Record<string, unknown> {
		if (!isObject(value)) {
			this.refuse(field, 'is missing');
			return {};
		}
		const extra = Object.keys(value).filter((key) => !keys.includes(key));
		if (extra.length > 0) this.refuse(field, `takes no ${extra.join(', ')}`);
		return value;
	}
}

const UNIX_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ABSOLUTE = /^\/[A-Za-z0-9._/-]{0,1023}$/;

function readListen(r: Reader, value: unknown): PanelDraft['listen'] {
	const listen = r.object('listen.kind', value, ['kind', 'host', 'port']);
	const kind = r.choice('listen.kind', listen.kind, ['unix', 'tls'] as const);
	if (kind === 'unix') {
		if (listen.host !== undefined)
			r.refuse('listen.host', 'one machine listens on a socket: no address');
		if (listen.port !== undefined)
			r.refuse('listen.port', 'one machine listens on a socket: no port');
		return { kind: 'unix' };
	}
	return {
		kind: 'tls',
		host: readListenHost(r, listen.host),
		port: r.port('listen.port', listen.port),
	};
}

/**
 * `listen.host`: the private address the agent binds — the agent's ONE grammar (layout.ts
 * listenHostProblem: a canonical IPv4, or a unique local / loopback IPv6). What an operator
 * TYPES is canonicalized first (`FD00:0::1` → `fd00::1`, RFC 5952): the draft file then carries
 * the one spelling the agent's own schema demands and every comparison downstream reads. A
 * refusal says why (a link-local needs a zone id the channel cannot carry, a global address is
 * not private, a hostname is never one).
 */
function readListenHost(r: Reader, value: unknown): string {
	const host = typeof value === 'string' ? comparableHost(value.trim()) : value;
	const problem = listenHostProblem(host);
	if (problem === null) return host as string;
	r.refuse(
		'listen.host',
		`must be the private address the agent binds — an IPv4 (e.g. 10.20.0.2) or a unique local IPv6 (e.g. fd00:20::2): ${problem}`,
	);
	return '';
}

/** `site.home`: empty/absent = the default; else a clean absolute path no site-sharing directory. */
function readSiteHome(r: Reader, value: unknown, layout: PanelDraft['layout']): string | undefined {
	if (value === undefined || value === '') return undefined;
	if (layout === 'system') {
		r.refuse('site.home', 'only the home layout has a site home');
		return undefined;
	}
	return checkedSiteHome(r, value);
}

/** A non-empty `site.home` on a home layout: a clean absolute path that is not a shared directory. */
function checkedSiteHome(r: Reader, value: unknown): string | undefined {
	try {
		const home = cleanAbsolute('site.home', value);
		if (!FORBIDDEN_HOMES.includes(home)) return home;
		r.refuse('site.home', `'${home}' holds other sites; a site home is its own directory`);
		return undefined;
	} catch (error) {
		if (!(error instanceof LayoutError)) throw error;
		r.refuse('site.home', error.reason);
		return undefined;
	}
}

function readMedia(r: Reader, value: unknown): PanelDraft['media'] {
	const media = r.object('media.mode', value, ['mode', 'root']);
	const mode = r.choice('media.mode', media.mode, ['shared', 'copy', 'none'] as const);
	if (mode === 'none') {
		if (media.root !== undefined)
			r.refuse('media.root', "takes no root when the media mode is 'none'");
		return { mode };
	}
	return { mode, root: r.text('media.root', media.root, ABSOLUTE, 'an absolute directory path') };
}

/**
 * The panel's draft from an untrusted options object: exactly the keys the form sends, each of
 * the right type, collected field by field (every shape issue at once). Grammar only — derive()
 * and the siblings judge the meaning (validateDraft).
 */
export function readPanelDraft(value: unknown): PanelDraft {
	const r = new Reader();
	const raw = r.object('instance', value, DRAFT_KEYS);
	const apis = r.choice('apis', raw.apis, ['v2_only', 'v1_and_v2'] as const);
	const web = r.object('web.server', raw.web, ['server']);
	const site = r.object('site.domain', raw.site, ['domain', 'home']);
	const v2 = r.object('v2.unit', raw.v2, ['unit', 'user', 'port']);
	const draft: PanelDraft = {
		instance: r.text(
			'instance',
			raw.instance,
			INSTANCE_PATTERN,
			`a name matching ${INSTANCE_PATTERN.source}`,
		),
		layout: r.choice('layout', raw.layout, ['home', 'system'] as const),
		apis,
		listen: readListen(r, raw.listen),
		agent_user: r.text('agent_user', raw.agent_user, UNIX_NAME, 'a system account name'),
		web: { server: r.choice('web.server', web.server, ['apache', 'nginx'] as const) },
		site: {
			domain: r.text(
				'site.domain',
				site.domain,
				DOMAIN_PATTERN,
				'a lower-case DNS name (museum.org)',
			),
		},
		media: readMedia(r, raw.media),
		v2: {
			unit: r.text('v2.unit', v2.unit, UNIT_NAME, 'a systemd unit name (without .service)'),
			user: r.text('v2.user', v2.user, UNIX_NAME, 'a system account name'),
			port: r.port('v2.port', v2.port),
		},
	};
	const home = readSiteHome(r, site.home, draft.layout);
	if (home !== undefined) draft.site.home = home;
	const engineGroup = readEngineGroup(r, raw.engine_group, draft.listen.kind);
	if (engineGroup !== undefined) draft.engine_group = engineGroup;
	const v1 = readV1(r, raw.v1, apis);
	if (v1 !== undefined) draft.v1 = v1;
	const databases = readDatabases(r, raw.databases, apis);
	if (databases !== undefined) draft.databases = databases;
	if (r.issues.length > 0) throw new DraftInvalid(r.issues);
	return draft;
}

/**
 * `databases`: optional — NAMES only. `v2` a list of database names, `v1` one name and only on
 * a draft that serves the Publication API v1. Any other key (an account, a password) is refused:
 * a draft never carries a credential. The names are judged by the agent's own rule
 * (draftDatabasesProblem), so what the panel saves is what `provision init` accepts.
 */
function readDatabases(
	r: Reader,
	value: unknown,
	apis: PanelDraft['apis'],
): PanelDraft['databases'] {
	if (value === undefined) return undefined;
	const before = r.issues.length;
	const raw = r.object('databases.v2', value, ['v2', 'v1']);
	const names: { v2?: string[]; v1?: string } = {};
	if (raw.v2 !== undefined) names.v2 = databaseList(r, raw.v2);
	const v1 = v1Database(r, raw.v1, apis);
	if (v1 !== undefined) names.v1 = v1;
	if (r.issues.length === before) refuseDatabaseNames(r, names);
	return names;
}

/** `databases.v1`: one name, and only on a draft that serves the Publication API v1. */
function v1Database(r: Reader, value: unknown, apis: PanelDraft['apis']): string | undefined {
	if (value === undefined) return undefined;
	if (apis !== 'v1_and_v2') {
		r.refuse('databases.v1', 'is a Publication API v1 field, and the draft serves v2 only');
		return undefined;
	}
	if (typeof value === 'string') return value;
	r.refuse('databases.v1', 'must be one database name');
	return undefined;
}

/** The agent's own judgement of the names, on the field it is about. */
function refuseDatabaseNames(r: Reader, names: { v2?: string[]; v1?: string }): void {
	const problem = draftDatabasesProblem(names);
	if (problem === null) return;
	r.refuse(problem.startsWith('databases.v1') ? 'databases.v1' : 'databases.v2', problem);
}

/** `databases.v2` as the form sends it: a list of names (judged by the agent's rule afterwards). */
function databaseList(r: Reader, value: unknown): string[] {
	if (Array.isArray(value) && value.every((name) => typeof name === 'string')) return [...value];
	r.refuse('databases.v2', 'must be a list of database names');
	return [];
}

/** `engine_group`: required on one machine (unix listen), refused over mTLS. */
function readEngineGroup(
	r: Reader,
	value: unknown,
	listenKind: PanelDraft['listen']['kind'],
): string | undefined {
	if (listenKind === 'unix') {
		return r.text(
			'engine_group',
			value,
			UNIX_NAME,
			'the group that may reach the agent: the account that runs Dédalo, alone (one machine)',
		);
	}
	if (value !== undefined) {
		r.refuse(
			'engine_group',
			'only one machine has an engine group; over mTLS the work system is its client certificate',
		);
	}
	return undefined;
}

/** `v1`: required when the draft serves Publication API v1, refused when it serves v2 only. */
function readV1(r: Reader, value: unknown, apis: PanelDraft['apis']): PanelDraft['v1'] {
	if (apis === 'v1_and_v2') {
		const v1 = r.object('v1.user', value, ['user']);
		return {
			user: r.text('v1.user', v1.user, UNIX_NAME, 'a system account name (the v1 pool user)'),
		};
	}
	if (value !== undefined) {
		r.refuse('v1.user', 'is a Publication API v1 field, and the draft serves v2 only');
	}
	return undefined;
}

// ------------------------------------------------------------------- the agent's rule set

/** The site's home a `home` layout uses: the draft's, else init's default `/home/<domain>`. */
function siteHome(draft: PanelDraft): string {
	return draft.site.home ?? join('/home', draft.site.domain);
}

/**
 * The stand-in declaration derive() judges (see the header): the draft, init's proposals for
 * what the panel leaves out, and neutral values for what only discovery can know.
 */
export function standInDeclaration(draft: PanelDraft): HostDeclaration {
	const servesV1 = draftServesV1(draft as DraftDeclaration);
	const paths = layoutPaths(
		draft.layout,
		draft.instance,
		draft.layout === 'home' ? siteHome(draft) : null,
	);
	return {
		instance: draft.instance,
		listen: draft.listen,
		agent_user: draft.agent_user,
		...(draft.engine_group === undefined ? {} : { engine_group: draft.engine_group }),
		agent_dir: paths.agent_dir,
		web: standInWeb(draft),
		...standInApis(draft, servesV1),
		state_root: paths.state_root,
		media: draft.media,
		bun_bin: paths.bun_bin,
		v2: {
			unit: draft.v2.unit,
			user: draft.v2.user,
			group: draft.v2.user,
			port: draft.v2.port,
			health_url: `http://127.0.0.1:${draft.v2.port}/health`,
		},
	};
}

/** The stand-in's web server: the draft's choice with init's default unit for it. */
function standInWeb(draft: PanelDraft): HostDeclaration['web'] {
	return {
		server: draft.web.server,
		unit: draft.web.server === 'apache' ? DEFAULTS.webUnit.apache.debian : DEFAULTS.webUnit.nginx,
	};
}

/** The stand-in's `site` (+ `v1` and `php_bin` when the draft serves v1). */
function standInApis(
	draft: PanelDraft,
	servesV1: boolean,
): Pick<HostDeclaration, 'site' | 'v1' | 'php_bin'> {
	const base = {
		domain: draft.site.domain,
		...(draft.site.home === undefined ? {} : { home: draft.site.home }),
	};
	if (!servesV1) return { site: { ...base, os_family: 'debian' } };
	return {
		site: { ...base, fpm: { flavor: 'debian', version: V1_PHP_FLOOR } },
		v1: { user: draft.v1?.user ?? '' },
		php_bin: DEFAULTS.phpBin,
	};
}

/**
 * derive()/siblings field prefixes → the form field they are about, FIRST MATCH WINS (the
 * order is load-bearing: `site.fpm` is `apis` before `site.` is `site.domain`).
 */
const FORM_FIELD_RULES: readonly (readonly [RegExp, DraftField])[] = [
	[/^site\.home/, 'site.home'],
	[/^(state_root|agent_dir|bun_bin)/, 'layout'],
	[/^v2\.group/, 'v2.user'],
	[/^v2\.health_url/, 'v2.port'],
	[/^web\./, 'web.server'],
	[/^media\./, 'media.root'],
	[/^listen/, 'listen.port'],
	[/^(site\.fpm|php_bin|site\.os_family|site\.api_paths)/, 'apis'],
	[/^site\./, 'site.domain'],
];

/** A derive() / siblings field → the form field it is about (layout paths → `layout`). */
export function formFieldOf(field: string): DraftField {
	if ((DRAFT_FIELDS as readonly string[]).includes(field)) return field as DraftField;
	return FORM_FIELD_RULES.find(([pattern]) => pattern.test(field))?.[1] ?? 'instance';
}

/** The leading field of a siblings.ts refusal sentence (they all start with it). */
function siblingField(refusal: string): DraftField {
	if (/ declares instance '/.test(refusal)) return 'instance';
	if (refusal.startsWith('the v1 pool')) return 'v1.user';
	if (refusal.startsWith('listen ')) return 'listen.port';
	return formFieldOf(/^([a-z0-9_.]+)/.exec(refusal)?.[1] ?? 'instance');
}

/**
 * Are two listeners on the same machine (both sockets: the work system's; both TLS: one address,
 * compared canonically — an IPv6 has many spellings and one RFC 5952 form)?
 */
export function sameMachine(
	a: PanelDraft['listen'],
	b: PublicationHostRecord['address'] | PanelDraft['listen'],
): boolean {
	if (a.kind === 'unix') return b.kind === 'unix';
	return b.kind === 'tls' && sameListenHost(b.host, a.host);
}

/** derive() of a draft's stand-in, or the field it refuses. */
export function deriveDraft(draft: PanelDraft): { layout: AgentLayout } | { issue: DraftIssue } {
	try {
		return { layout: derive(standInDeclaration(draft)) };
	} catch (error) {
		if (error instanceof LayoutError) {
			return {
				issue: { field: formFieldOf(error.field), message: `${error.field}: ${error.reason}` },
			};
		}
		throw error;
	}
}

/** Is this stored draft paired, i.e. does the registry hold its host? */
export function pairedRecord(
	stored: StoredDraft,
	registry: RegistryFile,
): PublicationHostRecord | null {
	const listen = stored.draft.listen;
	return (
		registry.hosts.find(
			(host) =>
				host.instance === stored.draft.instance &&
				(listen.kind === 'unix'
					? host.address.kind === 'unix'
					: host.address.kind === 'tls' &&
						sameListenHost(host.address.host, listen.host) &&
						host.address.port === listen.port),
		) ?? null
	);
}

/** What the new draft is judged against: the stored drafts and the registry (see the header). */
export interface DraftContext {
	drafts: readonly StoredDraft[];
	registry: RegistryFile;
}

/**
 * THE JUDGEMENT of a draft about to be saved as `name`: the registry name, derive() on the
 * stand-in, then the siblings on its machine. Throws DraftInvalid naming every field it can.
 */
export function validateDraft(
	name: unknown,
	draft: PanelDraft,
	context: DraftContext,
): StoredDraft['draft'] {
	const issues: DraftIssue[] = nameIssues(name, context);
	const own = deriveDraft(draft);
	if ('issue' in own) throw new DraftInvalid([...issues, own.issue]);
	for (const refusal of siblingRefusals(own.layout, draftSiblings(name, draft, context))) {
		addOnce(issues, siblingField(refusal), refusal);
	}
	for (const host of undraftedHostsOnMachine(name, draft, context)) {
		registryHostIssues(issues, draft, host);
	}
	if (issues.length > 0) throw new DraftInvalid(issues);
	return draft;
}

/** Add an issue unless its field already has one. */
function addOnce(issues: DraftIssue[], field: DraftField, message: string): void {
	if (!issues.some((issue) => issue.field === field)) issues.push({ field, message });
}

/** The registry name: its shape, then neither a paired host's nor another draft's. */
function nameIssues(name: unknown, context: DraftContext): DraftIssue[] {
	if (typeof name !== 'string' || !HOST_NAME.test(name) || name.startsWith(RESERVED_HOST_PREFIX)) {
		return [
			{
				field: 'name',
				message: `must match ${HOST_NAME.source} and not start with '${RESERVED_HOST_PREFIX}'`,
			},
		];
	}
	if (context.registry.hosts.some((host) => host.name === name)) {
		return [{ field: 'name', message: `a publication host named '${name}' is already paired` }];
	}
	if (context.drafts.some((stored) => stored.name === name)) {
		return [{ field: 'name', message: `a draft named '${name}' already exists: remove it first` }];
	}
	return [];
}

/** The OTHER stored drafts on the draft's machine. */
function otherDraftsOnMachine(
	name: unknown,
	draft: PanelDraft,
	context: DraftContext,
): StoredDraft[] {
	return context.drafts.filter(
		(stored) => stored.name !== name && sameMachine(draft.listen, stored.draft.listen),
	);
}

/** The other drafts on the machine that derive, as siblings.ts reads them. */
function draftSiblings(name: unknown, draft: PanelDraft, context: DraftContext): Sibling[] {
	return otherDraftsOnMachine(name, draft, context).flatMap((stored) => {
		const derived = deriveDraft(stored.draft);
		return 'layout' in derived
			? [{ source: `draft '${stored.name}'`, layout: derived.layout }]
			: [];
	});
}

/**
 * The paired hosts on the machine that no sibling draft stands for: a paired host whose OWN
 * draft is a sibling was judged in full there; every other host on the machine is judged on
 * what the registry knows of it.
 */
function undraftedHostsOnMachine(
	name: unknown,
	draft: PanelDraft,
	context: DraftContext,
): PublicationHostRecord[] {
	const drafted = new Set(
		otherDraftsOnMachine(name, draft, context).flatMap((stored) => {
			const paired = pairedRecord(stored, context.registry);
			return paired === null ? [] : [paired.name];
		}),
	);
	return context.registry.hosts.filter(
		(host) => sameMachine(draft.listen, host.address) && !drafted.has(host.name),
	);
}

/** A paired host on the machine: its instance, and its TLS port, are taken. */
function registryHostIssues(
	issues: DraftIssue[],
	draft: PanelDraft,
	host: PublicationHostRecord,
): void {
	if (host.instance === draft.instance) {
		addOnce(
			issues,
			'instance',
			`instance '${draft.instance}' is already paired on that machine as '${host.name}'`,
		);
	}
	if (sharesTlsPort(draft.listen, host.address)) {
		const listen = draft.listen as { host: string; port: number };
		addOnce(
			issues,
			'listen.port',
			`listen ${listen.host}:${listen.port} is the paired host '${host.name}'s`,
		);
	}
}

/** Both TLS, on the same port. */
function sharesTlsPort(
	listen: PanelDraft['listen'],
	address: PublicationHostRecord['address'],
): boolean {
	return listen.kind === 'tls' && address.kind === 'tls' && address.port === listen.port;
}

// ------------------------------------------------------------------------------ proposals

/**
 * The longest proposed instance: every name init derives from it must stay a system account
 * name (UNIX_NAME_PATTERN, 32 characters) — `<instance>_agent` is the longest of them.
 */
const PROPOSED_INSTANCE_MAX = 32 - DEFAULTS.agentUser('').length;
/** The letter-led prefix a domain that does not start with a letter (or starts with a reserved prefix) gets. */
const PROPOSED_INSTANCE_PREFIX = 'site_';

/**
 * The convention: the domain with every run of other characters as '_' (museum.org →
 * museum_org). Deterministic for ANY valid domain (C5 F2: a digit-led domain used to propose
 * '' and leave every derived name empty): a domain that does not start with a letter, or
 * that would spell the registry's reserved pairing prefix, is prefixed `site_`
 * (192-168-65-7.sslip.io → site_192_168_65_7_sslip_io); one too long for the derived account
 * names keeps its head plus a 6-hex digest of the whole domain (two long domains sharing a
 * head never propose the same instance). '' only for a value that is no domain at all —
 * proposeDraft refuses that, it never proposes empty names.
 */
export function instanceFromDomain(domain: string): string {
	const underscored = domain.toLowerCase().replace(/[^a-z0-9]+/g, '_');
	// Edge `_` runs trimmed linearly (W3 ReDoS lint: `_+$` was quadratic on a long interior run).
	const spelled = trimChars(underscored, '_');
	if (spelled === '') return '';
	const instance = shortenedInstance(letterLed(spelled), domain);
	return INSTANCE_PATTERN.test(instance) && HOST_NAME.test(instance) ? instance : '';
}

/** A letter-led name outside the reserved prefix: as spelled, else behind PROPOSED_INSTANCE_PREFIX. */
function letterLed(spelled: string): string {
	return /^[a-z]/.test(spelled) && !spelled.startsWith(RESERVED_HOST_PREFIX)
		? spelled
		: `${PROPOSED_INSTANCE_PREFIX}${spelled}`;
}

/** Within PROPOSED_INSTANCE_MAX: its start plus a 6-character hash of the whole domain. */
function shortenedInstance(instance: string, domain: string): string {
	if (instance.length <= PROPOSED_INSTANCE_MAX) return instance;
	const digest = createHash('sha256').update(domain.toLowerCase()).digest('hex').slice(0, 6);
	const head = trimEndChars(instance.slice(0, PROPOSED_INSTANCE_MAX - digest.length - 1), '_');
	return `${head}_${digest}`;
}

/** Why Propose has nothing to derive from `domain`, or null when it has. */
export function proposalDomainProblem(domain: string): string | null {
	if (domain === '') return 'type the site domain first (for example museum.org)';
	if (!DOMAIN_PATTERN.test(domain)) {
		return `'${domain}' is not a domain name (lowercase labels separated by dots, ending in a letter-only top-level label, for example museum.org)`;
	}
	return instanceFromDomain(domain) === '' ? `'${domain}' gives no instance name` : null;
}

/** Every loopback port the drafts hold: derived (v2.port, its band, a loopback listener) or, underivable, the declared v2.port. */
function loopbackPortsHeld(drafts: readonly StoredDraft[]): ReadonlySet<number> {
	const layouts = drafts.flatMap((stored) => {
		const derived = deriveDraft(stored.draft);
		return 'layout' in derived ? [derived.layout] : [];
	});
	return new Set([...heldLoopbackPorts(layouts), ...drafts.map((stored) => stored.draft.v2.port)]);
}

/** The first port from `from` whose v2PortSet meets nothing taken; `from` when none does (save_draft names it). */
function firstClearV2Port(from: number, taken: ReadonlySet<number>): number {
	for (let port = from; port <= 65535; port += 1) {
		if (v2PortSet(port).every((held) => !taken.has(held))) return port;
	}
	return from;
}

function nextFree(from: number, taken: ReadonlySet<number>): number {
	let port = from;
	while (taken.has(port) && port < 65535) port += 1;
	return port;
}

export interface ProposalInput {
	domain: string;
	machines: 'one' | 'two';
	/** two machines: the private address (IPv4 or unique local IPv6) the agent will bind (may be ''). */
	listenHost: string;
	apis: 'v2_only' | 'v1_and_v2';
	/** one machine: the account this work system runs as (null when it cannot be named). */
	engineAccount: string | null;
	/** one machine, shared mode: the work system's own media root. */
	mediaRoot: string | null;
	/**
	 * The MariaDB databases THIS work system publishes into (its diffusion domain's `database`
	 * nodes: diffusion/api/info.ts publicationTargetDatabases) — names only. Empty: none known.
	 */
	databases?: readonly string[];
	/**
	 * one machine: the web server THIS work system runs behind (work_web_server.ts — the site
	 * file its installer wrote), the publication site being another site of it. null or absent:
	 * the host does not tell (a developer checkout, two machines), and the proposal is Apache.
	 */
	webServer?: 'apache' | 'nginx' | null;
	/**
	 * one machine: this work system was set up by Dédalo's installer, in the system directories
	 * (work_web_server.ts workInstallInstance names its instance). false or absent: the host does
	 * not tell (a checkout run from a home, two machines).
	 */
	systemInstall?: boolean;
	/**
	 * Present only when this work system publishes into NO database at all (no target, not even
	 * one whose name init would refuse): the draft then proposes a NEW name exactly as the guided
	 * install does when its draft names none (api_ask.ts proposedDatabase: `web_<entity>`, the
	 * entity being the draft file's own — this work system's DEDALO_ENTITY when admissible, else
	 * the instance). C11 S4: the panel left the field empty while init proposed web_museo.
	 */
	newDatabase?: { readonly entity: string | null };
}

/**
 * The draft the form starts from: init's own proposals (draft.ts DEFAULTS) for this instance,
 * the next free v2 port among the drafts on that machine, the next free TLS port on that
 * address, and the layout this server's own Dédalo suggests (proposedLayout). Never stored: the operator edits, then saves.
 * A domain it cannot derive from is refused (DraftInvalid on `site.domain`, proposalDomainProblem),
 * never answered with empty names.
 */
export function proposeDraft(
	input: ProposalInput,
	context: DraftContext,
): { name: string; draft: PanelDraft } {
	const problem = proposalDomainProblem(input.domain);
	if (problem !== null) throw new DraftInvalid([{ field: 'site.domain', message: problem }]);
	const instance = instanceFromDomain(input.domain);
	const { listen, v2Port } = proposedListen(input, context);
	const draft: PanelDraft = {
		instance,
		layout: proposedLayout(input),
		apis: input.apis,
		listen,
		agent_user: DEFAULTS.agentUser(instance),
		web: { server: proposedWebServer(input) },
		site: { domain: input.domain },
		media: proposedMedia(input),
		v2: {
			unit: DEFAULTS.v2Unit(instance),
			user: DEFAULTS.v2User(instance),
			port: v2Port,
		},
	};
	if (listen.kind === 'unix') draft.engine_group = proposedEngineGroup(input.engineAccount);
	if (input.apis === 'v1_and_v2') draft.v1 = { user: DEFAULTS.v1User(instance) };
	const databases = proposedDatabases(input, instance);
	if (databases !== null) draft.databases = databases;
	return { name: instance, draft };
}

/**
 * WHERE THE PUBLICATION HOST'S OWN FILES GO (C8 S3 F2: the form offered "home" on a server whose
 * Dédalo lives in /opt and /srv, and said nothing of what the choice means).
 *
 * `system` on ONE machine whose work system Dédalo's installer set up: that server already
 * keeps Dédalo in the system directories (/opt/dedalo, /srv/dedalo/<instance>, root's, with a
 * service account), so the agent, its Bun and its state go beside them (/opt and /srv
 * …/dedalo_publication_host) — and the guided install never has to make the WEBSITE's home
 * directory root's, which the home layout needs (root runs the Bun and the agent from beneath
 * it) and asks for with a typed confirmation.
 * `home` otherwise — a work system run from a home directory (a checkout, a hand-made service:
 * the server is laid out by homes, and the guided install finds the site's from its virtual
 * host), and two machines (the other server is not this one's to know; `home` is init's own
 * default there).
 */
function proposedLayout(
	input: Pick<ProposalInput, 'machines' | 'systemInstall'>,
): PanelDraft['layout'] {
	return input.machines === 'one' && input.systemInstall === true ? 'system' : 'home';
}

/**
 * One machine: the work system's own web server when the host tells which (the publication site
 * is one more site of it). Otherwise Apache: on two machines the other server is not this one's
 * to know, and the guided install reads it there and says so when the draft differs.
 */
function proposedWebServer(
	input: Pick<ProposalInput, 'machines' | 'webServer'>,
): 'apache' | 'nginx' {
	return input.machines === 'one' && input.webServer === 'nginx' ? 'nginx' : 'apache';
}

/**
 * The databases a new draft names: EVERY database this work system publishes into for API v2
 * (the operator removes the ones this website does not serve — the panel says which exist), and
 * the first of them as API v1's default. Names the agent's own rule refuses are left out (they
 * would make init refuse the whole draft); none known, or none admissible: no block at all, and
 * the guided install asks for the names. Never an account, never a password.
 */
export function proposedDatabases(
	input: Pick<ProposalInput, 'apis' | 'databases' | 'newDatabase'>,
	instance?: string,
): { v2: string[]; v1?: string } | null {
	const targets = [...new Set(input.databases ?? [])].filter(
		(name) => draftDatabasesProblem({ v2: [name] }) === null,
	);
	const names = targets.length === 0 ? newDatabaseNames(input, instance) : targets;
	const first = names[0];
	if (first === undefined) return null;
	return input.apis === 'v1_and_v2' ? { v2: names, v1: first } : { v2: names };
}

/**
 * The new name a work system that publishes nowhere yet is proposed — the guided install's own
 * (proposedDatabase), on the entity its draft file carries (draftEntity: the work system's, when
 * admissible) or else the instance, as init reads it (`completion.entity ?? instance`). None when
 * the work system publishes somewhere, or the name falls outside the grammar.
 */
function newDatabaseNames(
	input: Pick<ProposalInput, 'newDatabase'>,
	instance: string | undefined,
): string[] {
	if (input.newDatabase === undefined || instance === undefined) return [];
	const entity = draftEntity(input.newDatabase.entity).entity ?? instance;
	const name = proposedDatabase(entity);
	return name !== null && draftDatabasesProblem({ v2: [name] }) === null ? [name] : [];
}

/**
 * One machine: the group that may open the agent's socket — a group of its own for the account
 * that runs Dédalo (`<account>_pubagent`, the agent's dedicatedEngineGroup: `provision init`
 * creates it with that account alone in it). Never the account's own group: the work system's
 * installer puts the web server's account there, and every member could reach the agent.
 * '' when the account cannot be named: the operator types the group.
 */
function proposedEngineGroup(account: string | null): string {
	return (account === null ? null : dedicatedEngineGroup(account)) ?? '';
}

/**
 * The listener (unix on one machine, TLS on the next free port otherwise) and the first v2 port
 * whose WHOLE set (itself and its scratch band, siblings.ts v2PortSet) no draft on the machine
 * holds — never the next port up alone: that one is in the scratch band of the draft below it, and
 * save_draft would refuse the proposal (RCY-104).
 */
function proposedListen(
	input: ProposalInput,
	context: DraftContext,
): { listen: PanelDraft['listen']; v2Port: number } {
	const listen: PanelDraft['listen'] =
		input.machines === 'one'
			? { kind: 'unix' }
			: { kind: 'tls', host: proposedListenHost(input.listenHost), port: DEFAULT_TLS_PORT };
	const onMachine = context.drafts.filter((stored) => sameMachine(listen, stored.draft.listen));
	const v2Port = firstClearV2Port(DEFAULTS.v2Port, loopbackPortsHeld(onMachine));
	if (listen.kind === 'tls') listen.port = proposedTlsPort(listen.host, onMachine, context, v2Port);
	return { listen, v2Port };
}

/**
 * The address the form was given, in the one spelling the draft keeps (an IPv6 in its RFC 5952
 * form); '' when none was. Not judged here: a proposal is never stored, save_draft judges it.
 */
function proposedListenHost(host: unknown): string {
	return typeof host === 'string' ? comparableHost(host.trim()) : '';
}

/** The next free TLS port on `host`: past the drafts on that machine, its paired hosts, and v2's port set. */
function proposedTlsPort(
	host: string,
	onMachine: readonly StoredDraft[],
	context: DraftContext,
	v2Port: number,
): number {
	const taken = new Set<number>([
		...onMachine.flatMap((stored) =>
			stored.draft.listen.kind === 'tls' ? [stored.draft.listen.port] : [],
		),
		...context.registry.hosts.flatMap((paired) =>
			paired.address.kind === 'tls' && sameListenHost(paired.address.host, host)
				? [paired.address.port]
				: [],
		),
		...v2PortSet(v2Port),
	]);
	return nextFree(DEFAULT_TLS_PORT, taken);
}

/** One machine shares the work system's media tree (its root when known); two copy. */
function proposedMedia(input: ProposalInput): PanelDraft['media'] {
	if (input.machines === 'one' && input.mediaRoot !== null) {
		return { mode: 'shared', root: input.mediaRoot };
	}
	return { mode: input.machines === 'one' ? 'shared' : 'copy', root: '' };
}

/**
 * The `work` block the one-machine draft carries, or why it carries none: no named account (a
 * bare uid), or a value outside init's grammar (draft.ts draftWorkProblem — a non-ASCII checkout
 * path, a dotted account name), which would make init refuse the WHOLE draft. Without it init
 * prints the pairing command for the operator to complete; the install itself is unchanged.
 */
export function oneMachineWork(source: InstallSource): { work: DraftWork } | { missing: string } {
	if (source.user === null) return { missing: 'this server runs Dédalo under a uid with no name' };
	const work: DraftWork = {
		checkout: source.root,
		user: source.user,
		bun: source.bun,
		private_dir: source.privateDir,
	};
	const problem = draftWorkProblem(work);
	return problem === null ? { work } : { missing: problem };
}

/**
 * The draft the one-machine block writes: the panel draft plus the draft-only `work` block —
 * THIS work system as it knows itself (checkout, account, pinned Bun, private directory), so
 * provision init pairs with it even where no `dedalo-ts` unit runs (by hand, a dev checkout,
 * another supervisor). Without a valid block (oneMachineWork) it is the panel draft alone.
 * Never in a kit: a kit is for two machines.
 */
export function oneMachineDraftJson(draft: PanelDraft, source: InstallSource): string {
	const named = oneMachineWork(source);
	const entity = draftEntity(source.entity ?? null);
	if (!('work' in named)) return draftFileJson(draft, source.entity ?? null);
	return `${JSON.stringify({ ...draft, ...entity, work: named.work }, null, 2)}\n`;
}

/** The panel draft alone, as JSON (what the store and the form hold: nothing added). */
export function draftJson(draft: PanelDraft): string {
	return `${JSON.stringify(draft, null, 2)}\n`;
}

/**
 * The draft-only `entity` key a draft FILE carries: THIS work system's own entity name (its
 * DEDALO_ENTITY), which `provision init` writes as the Publication API v1's API_ENTITY — the
 * work system knows it, so init never asks. Not a form field and not stored with the draft: a
 * fact of this installation, added when the file is written (as `work` is). A name outside
 * init's grammar (draftEntityProblem) is left out — it would make init refuse the WHOLE
 * draft — and init then writes the instance name, as before.
 */
export function draftEntity(entity: string | null): { entity?: string } {
	return entity !== null && draftEntityProblem(entity) === null ? { entity } : {};
}

/**
 * The draft file the kit carries (`draft.json`): the panel draft plus this work system's
 * entity name (draftEntity). Valid on two machines: the name belongs to the publication.
 */
export function draftFileJson(draft: PanelDraft, entity: string | null): string {
	return `${JSON.stringify({ ...draft, ...draftEntity(entity) }, null, 2)}\n`;
}

// ------------------------------------------------------------- the one-machine install (§1.1)

/**
 * What the one-machine install block is built from: facts of THIS work system, read by the
 * panel (publication_host_setup.ts SetupDeps.installSource), never typed by anyone.
 */
export interface InstallSource {
	/** The installed release tree the engine runs from: install.sh's `--source`. */
	root: string;
	/** The pinned Bun running this engine (its own executable). */
	bun: string;
	/** The account that runs Dédalo, or null when it has no name (a bare uid). */
	user: string | null;
	/** This work system's private directory (config/env.ts privateDir): the pairing reads it. */
	privateDir: string;
	/** The agent's production dependencies are present in the tree (`hostagent:install` ran). */
	agentDeps: boolean;
	/** This work system's entity name (config.entity, DEDALO_ENTITY): the draft file's `entity`. */
	entity?: string | null;
	/**
	 * RCY-117: install.sh pinned BY CONTENT when the panel rendered (publication_host_setup.ts
	 * installScriptPin), or null/absent (missing, unreadable, not a regular file). Root runs only a
	 * root-only copy that matches it; without a pin the block has nothing it may run.
	 */
	installScript?: { path: string; sha256: string } | null;
}

/** The wire shape of a one-machine draft's install (root only, the draft row's `install`). */
export interface OneMachineInstall {
	/** The release tree given as `--source`. */
	source: string;
	/** Where the block writes the draft: root-only, as install.sh requires of `--draft`. */
	draft_file: string;
	/** The agent's dependencies were found in the tree (false: the block installs them first). */
	agent_deps: boolean;
	/** The block to paste into a root shell on THIS server. */
	command: string;
	/** The sha256 of install.sh the block checks its root-only copy against; null: no block to run. */
	install_sh_sha256: string | null;
}

/**
 * The heredoc terminator of the draft in the block. A draft line can never equal it: every
 * line of draftJson() is JSON (indentation, a brace, or a quoted key), and the terminator is
 * a bare upper-case word — asserted anyway (oneMachineInstall), since a match would end the
 * file early and run the rest of the draft as shell.
 */
export const DRAFT_HEREDOC_END = 'DEDALO_PUBLICATION_HOST_DRAFT';

/** The directory the block writes the draft into (root's own: install.sh wants a root-owned file). */
export const ONE_MACHINE_DRAFT_DIR = '/root';

/**
 * Where the block puts its root-only copy of install.sh (RCY-117), beside the draft. It is KEPT
 * after the run, like the draft: install.sh writes its own `$0` into the rerun text a resume prints.
 */
export function stagedInstallScript(instance: string): string {
	return `${ONE_MACHINE_DRAFT_DIR}/${instance}.install.sh`;
}

/** A word the shell reads back unchanged: bare when it is plainly safe, else single-quoted. */
export function shellWord(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * THE ONE BLOCK a one-machine draft is installed with (spec §1.1, §9.14): on this server, as
 * root, three steps the operator page's guided install describes, with this installation's own
 * paths filled in —
 *   1. the draft written as a root-only file (install.sh refuses a `--draft` another account
 *      can write: root never runs config a non-root account can change);
 *   2. ONLY when the tree is not ready (agentDepsInstalled: init's own source rules), the
 *      agent's production dependencies, installed afresh in the release tree as the account that runs Dédalo, by the
 *      pinned Bun named outright (no PATH decides which Bun runs), with the kit builder's own
 *      arguments (V2_DEPS_INSTALL_ARGS: the same tree either way) and Bun's install cache in
 *      a throwaway directory OUTSIDE the tree (agentDepsInstallCommand) — `node_modules` is
 *      tolerated by the publication manifest, so this never drifts the release the kit
 *      builder verifies;
 *   3. install.sh from the release tree with `--source` = that tree. It shows the source digest
 *      and asks before any of it runs as root. On one machine provision init then pairs the
 *      host itself (it runs this work system's pairing command): no kit, no package. A draft
 *      whose registry name is not its instance passes `--pair-name`, so the pairing lands
 *      under the name this panel shows. The draft carries this work system's own `work`
 *      block (oneMachineDraftJson), so init pairs with it whether or not a `dedalo-ts` unit
 *      runs it.
 * Pure: every value is shell-quoted where it is not plainly safe, and the draft goes through a
 * quoted heredoc (no expansion inside).
 */
export function oneMachineInstall(
	name: string,
	draft: PanelDraft,
	source: InstallSource,
): OneMachineInstall {
	if (draft.listen.kind !== 'unix') {
		throw new Error(`draft '${name}' listens on TLS: two machines install from the kit`);
	}
	const json = oneMachineDraftJson(draft, source);
	if (json.split('\n').includes(DRAFT_HEREDOC_END)) {
		throw new Error(`draft '${name}' holds the heredoc terminator line`);
	}
	const draftFile = `${ONE_MACHINE_DRAFT_DIR}/${draft.instance}.draft.json`;
	const file = shellWord(draftFile);
	const pin = pinnedInstallScript(source);
	if (pin === null) {
		return {
			source: source.root,
			draft_file: draftFile,
			agent_deps: source.agentDeps,
			command: `${unpinnedLines(source).join('\n')}\n`,
			install_sh_sha256: null,
		};
	}
	const staged = shellWord(stagedInstallScript(draft.instance));
	const pairName = name === draft.instance ? '' : ` -- --pair-name ${shellWord(name)}`;
	const lines = [
		'# On THIS server, as root. One machine: provision init pairs the host itself.',
		'# 1. The draft, as a file only root can write (install.sh refuses any other).',
		`(umask 077 && rm -f ${file} && cat > ${file}) <<'${DRAFT_HEREDOC_END}'`,
		...json.replace(/\n$/, '').split('\n'),
		DRAFT_HEREDOC_END,
		...agentDepsLines(source),
		...workMissingLines(source),
		`# ${source.agentDeps ? 2 : 3}. The guided install from this release tree (it shows the source digest and asks first). Root runs`,
		'#    a root-only COPY of install.sh, checked against the sha256 this panel read: never a file another account can write.',
		`(umask 077 && rm -f ${staged} && cat < ${shellWord(pin.path)} > ${staged})`,
		// ONE line, the last: the check and the run in a subshell (an `exit` never ends the operator's
		// root shell), and nothing pasted after it waits in the terminal when install.sh asks.
		`(printf '%s  %s\\n' ${pin.sha256} ${staged} | sha256sum -c --status - || { rm -f ${staged}; echo ${INSTALL_SH_CHANGED} >&2; exit 3; }; exec sh ${staged} ${shellWord(draft.instance)} --source ${shellWord(source.root)} --draft ${file}${pairName})`,
	];
	return {
		source: source.root,
		draft_file: draftFile,
		agent_deps: source.agentDeps,
		command: `${lines.join('\n')}\n`,
		install_sh_sha256: pin.sha256,
	};
}

/** The content pin of install.sh when it is a usable one (a full sha256), else null. */
function pinnedInstallScript(source: InstallSource): { path: string; sha256: string } | null {
	const pin = source.installScript ?? null;
	return pin !== null && /^[0-9a-f]{64}$/.test(pin.sha256) ? pin : null;
}

/** The refusal the block prints when the tree's install.sh is not the one this panel pinned. */
const INSTALL_SH_CHANGED = shellWord(
	'install.sh changed since the panel showed this block: nothing ran. Reload the panel and read the new block.',
);

/** The block without a pinned install.sh: nothing it may run as root, and why (comments only). */
function unpinnedLines(source: InstallSource): string[] {
	return [
		'# On THIS server, as root. One machine: provision init pairs the host itself.',
		`# install.sh could not be pinned in ${shellComment(source.root)} (missing, unreadable, or not a regular file),`,
		'#    so this block has nothing it may run as root. Restore the release tree and reload this panel.',
	];
}

/** A value inside a `#` comment: a control character could end the comment and run the rest. */
function shellComment(value: string): string {
	return [...value]
		.map((char) => (char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f ? '?' : char))
		.join('');
}

/**
 * Bun's in-tree cache fallback: with no usable global cache (the account that runs Dédalo is
 * created `--no-create-home`, so `~/.bun/install/cache` cannot be made), `bun install` keeps
 * its cache in `node_modules/.cache/` — ABSOLUTE symlinks (`zod/4.6.7@@@1 → /…/zod@4.6.7@@@1`)
 * that install.sh's staging refuses, rightly: root never runs a tree with a link out of it.
 */
export const AGENT_IN_TREE_CACHE = 'node_modules/.cache';

/**
 * Step 2's shell line (run by `sh -c` as the account that runs Dédalo): drop `node_modules`
 * WHOLE (a stale in-tree cache, and development packages a `--production` install over a
 * development one does not remove — init refuses both), install with the cache in a fresh
 * `mktemp -d` directory (BUN_INSTALL_CACHE_DIR) BESIDE the release tree, in its parent — on a
 * production work system the install folder, which its fapolicyd rules name: a /tmp cache was
 * EPERM on every package copy under fapolicyd (C6 campaign, S4) — else (a parent the account
 * cannot write) a /tmp one; never inside the tree (an interrupted install would leave Bun's
 * absolute cache links in it). Then remove that directory whatever the install answered, and
 * exit with the install's status.
 */
export function agentDepsInstallCommand(source: InstallSource): string {
	const agentDir = `${source.root}/publication/host_agent`;
	const args = V2_DEPS_INSTALL_ARGS.map(shellWord).join(' ');
	return (
		`cd ${shellWord(agentDir)} && rm -rf node_modules && c=$(mktemp -d ${shellWord(`${dirname(source.root)}/.bun-install-cache.XXXXXX`)} 2>/dev/null || mktemp -d) || exit 1; ` +
		`BUN_INSTALL_CACHE_DIR="$c" ${shellWord(source.bun)} ${args}; s=$?; rm -rf "$c"; exit $s`
	);
}

/** A comment when the draft names no work system (oneMachineWork): init then prints the pairing. */
function workMissingLines(source: InstallSource): string[] {
	const named = oneMachineWork(source);
	if ('work' in named) return [];
	// The reason quotes the refused value: a control character (a newline in a path) must never end
	// the comment and run the rest as root shell.
	const reason = [...named.missing]
		.map((char) => (char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f ? '?' : char))
		.join('');
	return [
		`# The draft names no work system (${reason}): provision init cannot pair by itself`,
		'#    and prints the pairing command at the end, with the account, checkout and Bun to fill in.',
	];
}

/** Step 2 of the block: nothing when the dependencies are there, else their install. */
function agentDepsLines(source: InstallSource): string[] {
	if (source.agentDeps) return [];
	const install = agentDepsInstallCommand(source);
	if (source.user === null) {
		return [
			"# 2. The agent's dependencies in the release tree are not ready (missing, a development tree, or Bun's in-tree cache). Install them",
			'#    as the account that runs Dédalo (this server runs it under a uid with no name):',
			`#    ${install}`,
		];
	}
	return [
		"# 2. The agent's production dependencies, installed in the release tree as the account that runs Dédalo.",
		`su -s /bin/sh ${shellWord(source.user)} -c ${shellWord(install)}`,
	];
}

// --------------------------------------------------------------------------------- the store

export function draftsPath(): string {
	return join(publicationHostsBase(), DRAFTS_FILE);
}

function validateStored(value: unknown, index: number): StoredDraft {
	const where = `drafts[${index}]`;
	if (!isObject(value)) throw new DraftsStoreError('invalid', `${where} must be an object`);
	const keys = Object.keys(value).sort().join(',');
	if (keys !== 'created_at,created_by,draft,name')
		throw new DraftsStoreError('invalid', `${where} has keys [${keys}]`);
	const name = storedField(value.name, isHostName, `${where}.name`);
	const createdAt = storedField(value.created_at, isTimestamp, `${where}.created_at`);
	const createdBy = storedField(value.created_by, isInteger, `${where}.created_by`);
	return { name, created_at: createdAt, created_by: createdBy, draft: storedDraft(value, where) };
}

/** One stored field that must pass `valid`, or the store is invalid at `where`. */
function storedField<T>(value: unknown, valid: (value: unknown) => value is T, where: string): T {
	if (!valid(value)) throw new DraftsStoreError('invalid', where);
	return value;
}

function isInteger(value: unknown): value is number {
	return Number.isInteger(value);
}

function isHostName(value: unknown): value is string {
	return typeof value === 'string' && HOST_NAME.test(value);
}

function isTimestamp(value: unknown): value is string {
	return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/** The stored entry's draft, re-read as the panel reads one (a refusal = an invalid store). */
function storedDraft(value: Record<string, unknown>, where: string): PanelDraft {
	try {
		return readPanelDraft(value.draft);
	} catch (error) {
		if (error instanceof DraftInvalid)
			throw new DraftsStoreError('invalid', `${where}.draft: ${error.message}`);
		throw error;
	}
}

export function validateDraftsFile(value: unknown): DraftsFile {
	if (
		!isObject(value) ||
		value.version !== DRAFTS_VERSION ||
		!Array.isArray(value.drafts) ||
		Object.keys(value).length !== 2
	) {
		throw new DraftsStoreError('invalid', `must be {"version":${DRAFTS_VERSION},"drafts":[…]}`);
	}
	const drafts = value.drafts.map((entry: unknown, index: number) => validateStored(entry, index));
	if (new Set(drafts.map((d) => d.name)).size !== drafts.length)
		throw new DraftsStoreError('invalid', 'a draft name is repeated');
	return { version: DRAFTS_VERSION, drafts };
}

function asStoreError(error: unknown): unknown {
	if (!(error instanceof JsonFileError)) return error;
	return new DraftsStoreError(error.reason === 'locked' ? 'locked' : 'unreadable', error.message);
}

/** Absent file → no drafts; anything else invalid → DraftsStoreError (never an empty list). */
export function loadDrafts(): DraftsFile {
	let text: string | null;
	try {
		text = readPrivateJsonTextSync(draftsPath(), { maxBytes: DRAFTS_MAX_BYTES });
	} catch (error) {
		throw asStoreError(error);
	}
	if (text === null) return { version: DRAFTS_VERSION, drafts: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new DraftsStoreError('invalid', `${draftsPath()} is not valid JSON`);
	}
	return validateDraftsFile(parsed);
}

/** Load + fn + save under one lock hold. A throw from `fn` writes nothing. */
export function updateDrafts(fn: (current: DraftsFile) => DraftsFile): DraftsFile {
	try {
		return withJsonFileLock(draftsPath(), () => {
			const next = validateDraftsFile(JSON.parse(JSON.stringify(fn(loadDrafts()))));
			writeJsonFileAtomic(draftsPath(), next, { maxBytes: DRAFTS_MAX_BYTES });
			return next;
		});
	} catch (error) {
		throw asStoreError(error);
	}
}

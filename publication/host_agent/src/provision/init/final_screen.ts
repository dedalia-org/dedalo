/**
 * INIT'S LAST SCREEN — THE END IS PROVED FROM OUTSIDE (clarity plan §3.6, P4). A run that
 * converged used to end with "instance … converged": the operator still had to guess the
 * addresses and find out in a browser whether they answered (measured, 2026-11-28: the v2
 * documentation page answered 200 and opened blank, its script a 404). Now the last thing init
 * prints is:
 *
 *   1. every public address of the site's APIs (public_urls.ts — the list the work system's panel
 *      builds its documentation buttons from) and what each answered when fetched THROUGH THE
 *      WEB SERVER of this host (exec door publicProbe: the site's own name resolved to this
 *      machine, no redirect followed, short timeouts): ok, or what is wrong and what to do;
 *   2. an API that is NOT INSTALLED YET (a first install: the work system pushed no release) is
 *      said to be exactly that — its addresses are listed, not fetched, and no line is "wrong";
 *   3. whether the APIs' MariaDB account is really read-only, and whether every database it
 *      must read exists (grants.ts);
 *   4. the pairing state, and the next TRUE step, read from the host: the panel's First use while
 *      no release was pushed; nothing on this host once every API is installed and answers.
 *
 * The screen never changes the run's exit code: the install converged; what it says is what the
 * operator does next.
 *
 * PURE but for the injected doors (the probe, lstat): run.ts passes the world's.
 */
import type { ExecResult, GrantsRequest, PublicProbeRequest } from '../exec_contract';
import { PUBLIC_PROBE_ADDRESS_PATTERN } from '../exec_contract';
import type { AgentLayout } from '../layout';
import type { PublicUrl } from '../public_urls';
import { publicApiUrls } from '../public_urls';
import { accountHostPart } from './api_config';
import type { DatabasesVerdict, GrantsVerdict } from './grants';
import { databasesLines, grantsLines, judgeDatabases, judgeGrants } from './grants';
import { THIS_MACHINE_HOSTS } from './mariadb_prerequisite';
import type { ProbeAnswer, ProbeContext, ProbeVerdict } from './public_probe';
import { certificateRefused, connectionRefused, judgeProbe, readProbe } from './public_probe';
import type { Vhost } from './types';
import { scanBoundWords } from './types';

/* ── where the request is sent ───────────────────────────────────────────────────── */

/** Where the site's vhost answers on this host: the scheme and port of the vhost init judged, an IPv4 of this host. */
export interface ProbeTarget {
	readonly scheme: 'https' | 'http';
	readonly domain: string;
	readonly port: number;
	readonly address: string;
	/** `<scheme>://<domain>[:port]`: what a visitor types. */
	readonly origin: string;
}

const LOOPBACK = '127.0.0.1';

/** The vhost's first literal IPv4, else loopback (a wildcard or IPv6-only block answers there or says so). */
function vhostAddress(vhost: Vhost | null): string {
	return (
		vhost?.addresses.find(
			(address) => PUBLIC_PROBE_ADDRESS_PATTERN.test(address) && address !== '0.0.0.0',
		) ?? LOOPBACK
	);
}

/** The target of a site, from the vhost init chose for it (none found: https on 443, the default). */
export function probeTarget(domain: string, vhost: Vhost | null): ProbeTarget {
	const scheme = vhost === null || vhost.ssl ? 'https' : 'http';
	const port = vhost?.port ?? 443;
	const standard = port === (scheme === 'https' ? 443 : 80);
	return {
		scheme,
		domain,
		port,
		address: vhostAddress(vhost),
		origin: `${scheme}://${domain}${standard ? '' : `:${port}`}`,
	};
}

/**
 * The site's public origin as init judges it from the vhost (null: the instance declares no
 * site). The SAME origin the last screen prints and the pairing records (`--public-url`), so the
 * work system's panel opens the addresses init fetched (review 2026-11-29).
 */
export function siteOrigin(layout: AgentLayout, vhost: Vhost | null): string | null {
	return layout.site === null ? null : probeTarget(layout.site.domain, vhost).origin;
}

/* ── fetching ────────────────────────────────────────────────────────────────────── */

export interface ProbeRow {
	readonly entry: PublicUrl;
	readonly verdict: ProbeVerdict;
}

export interface ProbeOutcome {
	readonly rows: readonly ProbeRow[];
	/** The certificate the web server presents for the site is not trusted (the routes were judged anyway). */
	readonly certificateUntrusted: boolean;
}

/**
 * Every entry fetched, in order. A certificate that is not trusted is said ONCE and the routes are
 * still judged (the same request, without that check). A request that never reached a web server
 * (refused, no route, no curl) ends the fetching: every later entry would end the same way, so it
 * takes that answer. A TIMEOUT does not: each address has its own (one slow script, a health
 * answer waiting on MariaDB, says nothing about the next address).
 */
export function probeAll(
	urls: readonly PublicUrl[],
	target: ProbeTarget,
	probe: (request: PublicProbeRequest) => ExecResult,
	ctx: ProbeContext,
): ProbeOutcome {
	let insecure = false;
	let silent: ProbeAnswer | null = null;
	const ok = new Map<string, boolean>();
	const ask = (entry: PublicUrl): ProbeAnswer => {
		const request = {
			scheme: target.scheme,
			domain: target.domain,
			port: target.port,
			address: target.address,
			path: entry.path,
		};
		let answer = readProbe(probe({ ...request, insecure }));
		if (!insecure && certificateRefused(answer)) {
			insecure = true;
			answer = readProbe(probe({ ...request, insecure }));
		}
		return answer;
	};
	const rows = urls.map((entry) => {
		const answer = silent ?? ask(entry);
		if (connectionRefused(answer)) silent = answer;
		const verdict = judgeProbe(
			entry,
			answer,
			ctx,
			entry.loadedBy !== undefined && ok.get(entry.loadedBy) === true,
		);
		ok.set(entry.id, verdict.ok);
		return { entry, verdict };
	});
	return { rows, certificateUntrusted: insecure };
}

/* ── the lines ───────────────────────────────────────────────────────────────────── */

/**
 * How this host stands with a work system at the end of the run. `unreadAudit`: the run wrote a
 * sealed package and the agent's audit trail (the only record of a work host using it) exists but
 * could not be read — never said as "not paired yet", which a refused read cannot know.
 */
export type PairingState =
	| 'paired'
	/** Paired by an EARLIER run (the journal says so); this run did not verify it — `at` is that run's record. */
	| { readonly recordedAt: string }
	| 'package'
	| 'not_paired'
	| { readonly unreadAudit: string }
	| { readonly beyondAudit: string; readonly budgetBytes: number }
	/** The live trail began after the package was written (audit_chain.ts rotation): the rest is sealed. */
	| { readonly rotatedAudit: string };

/** The panel's name for its one-button first deployment (src/core/labels/master.json publication_hosts_first_use). */
export const FIRST_USE = 'First use';
/** Where that button is, as the operator finds it. */
export const PANEL_PLACE = 'Maintenance, Publication hosts';

function rowLines(row: ProbeRow): string[] {
	const { entry, verdict } = row;
	if (verdict.ok) return [`  [ok]      ${entry.url}  (${entry.what}: ${verdict.status})`];
	return [
		`  [NOT OK]  ${entry.url}  (${entry.what}: ${verdict.status})`,
		`            what is wrong: ${verdict.problem}`,
		`            what to do: ${verdict.fix}`,
	];
}

/** One API whose release is not on the host yet: its addresses, listed and not fetched. */
function notInstalledLines(api: 'v2' | 'v1', urls: readonly PublicUrl[]): string[] {
	return [
		`  API ${api} is not installed on this host yet: the work system has pushed no release of it. That is how a first install ends, and nothing is wrong.`,
		`  ${FIRST_USE}, in the work system's panel, pushes it. These addresses answer after that (run init again then to see them fetched):`,
		...urls.map((entry) => `      ${entry.url}  (${entry.what})`),
	];
}

const CERTIFICATE_LINES: readonly string[] = Object.freeze([
	'  NOTE: the certificate the web server presents for this site is not trusted (self-signed, expired, or for another name). Browsers will warn every visitor.',
	'        Install a certificate for the site (for example with certbot) in the vhost. The addresses below were fetched without that check, so their answers still stand.',
]);

/**
 * Where the site's APIs stand on this host, READ at the end of the run (their `current` links,
 * the fetches): what the next step depends on. `unknown`: no site, or the screen could not be built.
 *   - `not_pushed`: no API this site serves has a release here (a first install's end);
 *   - `partly_pushed`: one has, another has not;
 *   - `answering`: every one is installed and every fetched address answers as it should;
 *   - `not_answering`: every one is installed, an address does not answer.
 */
export type ApisState = 'unknown' | 'not_pushed' | 'partly_pushed' | 'answering' | 'not_answering';

export function apisState(screen: Pick<FinalScreen, 'target' | 'installed' | 'probed'>): {
	readonly state: ApisState;
	readonly missing: readonly ('v2' | 'v1')[];
} {
	if (screen.target === null) return { state: 'unknown', missing: [] };
	const served = (['v2', 'v1'] as const).filter((api) => screen.installed[api] !== null);
	const missing = served.filter((api) => screen.installed[api] !== true);
	if (missing.length === served.length) return { state: 'not_pushed', missing };
	if (missing.length > 0) return { state: 'partly_pushed', missing };
	return {
		state: screen.probed.rows.every((row) => row.verdict.ok) ? 'answering' : 'not_answering',
		missing,
	};
}

const NO_APIS: ReturnType<typeof apisState> = Object.freeze({ state: 'unknown', missing: [] });

/**
 * The next TRUE step of a paired host (C6, every OS: a run after First use, all addresses [ok],
 * still ended "press First use"): read from what is on the host, never assumed.
 */
function pairedNextStep(
	pairName: string,
	apis: ReturnType<typeof apisState>,
	rerun: string,
	open: readonly string[],
): string {
	const panel = `in the work system, open ${PANEL_PLACE}, find '${pairName}'`;
	switch (apis.state) {
		case 'answering':
			if (open.length > 0)
				return `Next step: ${settleWords(open)}, then run init again to see it settled: ${rerun}`;
			return `Next step: none on this host. The work system has pushed the API releases (${FIRST_USE} is done) and every address above answers. Publish from the work system; its panel (${PANEL_PLACE}, '${pairName}') shows the state of this host from now on.`;
		case 'not_answering':
			return `Next step: fix what is marked NOT OK above (each line says what to do), then run init again to see it fetched: ${rerun}`;
		case 'partly_pushed':
			return `Next step: ${panel} and press Push API releases: ${apis.missing.map((api) => `API ${api}`).join(' and ')} has no release on this host yet.`;
		default:
			return `Next step: ${panel} and press ${FIRST_USE}. It pushes the API releases and the media rules to this host and checks it.`;
	}
}

/** What the screen warned about, or could not check, in the words the next step names it with. */
function settleWords(open: readonly string[]): string {
	return `settle what this screen says above about ${[...new Set(open)].join(', ')}`;
}

/**
 * The pairing and the next step, the screen's last lines. `open`: what the screen said above that
 * still wants something of the operator — while there is any, the last line never says that nothing
 * is left on this host (RDA-1687), and another step names it as what comes first.
 */
function closingLines(
	state: PairingState,
	pairName: string,
	apis: ReturnType<typeof apisState>,
	rerun: string,
	open: readonly string[],
): string[] {
	const lines = pairingLines(state, pairName, apis, rerun, open);
	const paired = state === 'paired' || (typeof state === 'object' && 'recordedAt' in state);
	if (open.length === 0 || (paired && apis.state === 'answering')) return lines;
	return [...lines.slice(0, -1), `${lines.at(-1)} Before that, ${settleWords(open)}.`];
}

function pairingLines(
	state: PairingState,
	pairName: string,
	apis: ReturnType<typeof apisState>,
	rerun: string,
	open: readonly string[],
): string[] {
	if (typeof state === 'object' && 'recordedAt' in state) {
		return [
			`Pairing: a run of ${state.recordedAt} paired this host with the work system as '${pairName}'; this run did not verify it, and the work system can remove a host without telling this one.`,
			`${pairedNextStep(pairName, apis, rerun, open)} If it does not hold '${pairName}', pair again (re-adding this agent): ${rerun} --decide pair.engine=replace`,
		];
	}
	if (typeof state === 'object' && 'rotatedAudit' in state) {
		return [
			`Pairing: not known — the agent's audit trail (${state.rotatedAudit}) was rotated, and its live part records no work-host command; init does not read the sealed segments.`,
			`Next step: if a work host was paired with the sealed package, in the work system open ${PANEL_PLACE}, find '${pairName}' and press ${FIRST_USE}; otherwise pair it with the package (its steps are above).`,
		];
	}
	if (typeof state === 'object' && 'beyondAudit' in state) {
		return [
			`Pairing: not known — ${scanBoundWords(state.budgetBytes)} of the agent's audit trail (${state.beyondAudit}) record no work-host command; init does not read further back.`,
			`Next step: if a work host was paired with the sealed package, in the work system open ${PANEL_PLACE}, find '${pairName}' and press ${FIRST_USE}; otherwise pair it with the package (its steps are above).`,
		];
	}
	if (typeof state === 'object') {
		return [
			`Pairing: not known — init could not read the agent's audit trail (${state.unreadAudit}), the record of a work host using the sealed package this run wrote.`,
			`Next step: look at that file as root (ls -l ${state.unreadAudit}); once it reads, run init again to see the pairing: ${rerun}`,
		];
	}
	if (state === 'paired') {
		return [
			`Pairing: this host is paired with the work system as '${pairName}'.`,
			pairedNextStep(pairName, apis, rerun, open),
		];
	}
	const how =
		state === 'package'
			? 'the work host pairs with the sealed package this run wrote (its steps are above)'
			: 'the pairing command is above';
	return [
		`Pairing: this host is not paired with a work system yet: ${how}.`,
		`Next step: pair it, then in the work system open ${PANEL_PLACE}, find '${pairName}' and press ${FIRST_USE}.`,
	];
}

/** What MariaDB said about one account the run wrote: what it may do, and whether its databases are there. */
export interface AccountVerdicts {
	readonly user: string;
	readonly verdict: GrantsVerdict;
	readonly databases: DatabasesVerdict;
	/** The host part the account connects from (api_config.ts accountHostPart): what a printed GRANT names. */
	readonly hostPart: string;
}

/** What one account leaves open, in a few words each: too many rights, a database not there or not readable, no answer. */
function accountOpen(account: AccountVerdicts): string[] {
	const rights =
		account.verdict.kind === 'excess'
			? [`the rights of the MariaDB account ${account.user}`]
			: account.verdict.kind === 'note'
				? [`the MariaDB account ${account.user}, which was not checked`]
				: [];
	const missing = account.databases.kind === 'missing' ? account.databases.missing : [];
	return [...rights, ...missing.map((row) => `the MariaDB database ${row.name}`)];
}

const CERTIFICATE_OPEN = "the site's certificate";

/** The lines of one account: its grants, then any named database it cannot see. */
function accountLines(account: AccountVerdicts): string[] {
	return [
		...grantsLines(account.user, account.verdict),
		...databasesLines(account.user, [account.hostPart], account.databases),
	];
}

export interface FinalScreen {
	/** The site's target, or null when the instance declares no site (nothing public to fetch). */
	readonly target: ProbeTarget | null;
	readonly urls: readonly PublicUrl[];
	/** Is each API's release on the host (its `current` link exists)? v1 null = not served. */
	readonly installed: { readonly v2: boolean; readonly v1: boolean | null };
	/** The fetched entries (only those of an installed API). */
	readonly probed: ProbeOutcome;
	readonly grants: readonly AccountVerdicts[];
	readonly pairing: PairingState;
	readonly pairName: string;
	/** The command that runs init again (named when an address does not answer). */
	readonly rerun: string;
}

function apiLines(api: 'v2' | 'v1', screen: FinalScreen): string[] {
	const urls = screen.urls.filter((entry) => entry.api === api);
	if (urls.length === 0) return [];
	if (screen.installed[api] !== true) return notInstalledLines(api, urls);
	return screen.probed.rows.filter((row) => row.entry.api === api).flatMap(rowLines);
}

/** The public addresses: each fetched one with its answer, an API not installed yet listed. */
function addressLines(screen: FinalScreen): string[] {
	if (screen.target === null) return [];
	const lines = [
		`The public addresses of ${screen.target.domain}, fetched through the web server of this host as a visitor's browser would (the site's name answered by ${screen.target.address}, port ${screen.target.port}; nothing left this machine):`,
	];
	if (screen.probed.certificateUntrusted) lines.push(...CERTIFICATE_LINES);
	lines.push(...apiLines('v2', screen), ...apiLines('v1', screen));
	const wrong = screen.probed.rows.filter((row) => !row.verdict.ok).length;
	if (screen.probed.rows.length > 0) {
		lines.push(
			wrong === 0
				? `  All ${screen.probed.rows.length} fetched addresses answer as they should.`
				: `  ${wrong} of ${screen.probed.rows.length} fetched addresses do not answer as they should: each says above what to do.`,
		);
	}
	return lines;
}

/** The whole last screen. */
export function finalScreenLines(screen: FinalScreen): string[] {
	return [
		...addressLines(screen),
		...screen.grants.flatMap(accountLines),
		...closingLines(screen.pairing, screen.pairName, apisState(screen), screen.rerun, [
			...(screen.probed.certificateUntrusted ? [CERTIFICATE_OPEN] : []),
			...screen.grants.flatMap(accountOpen),
		]),
	];
}

/* ── building it from a run ──────────────────────────────────────────────────────── */

/** One account the run wrote, and the databases its APIs read (anything wider is a warning). */
export interface GrantsAccount {
	readonly request: GrantsRequest;
	readonly databases: readonly string[];
}

/** The doors the screen reads the host through. */
export interface FinalScreenPorts {
	readonly probe: (request: PublicProbeRequest) => ExecResult;
	readonly grants: (request: GrantsRequest) => ExecResult;
	/** `SHOW DATABASES` as that same account: asked only once its grants answered. */
	readonly databases: (request: GrantsRequest) => ExecResult;
	/** lstat, never followed: is a path there? */
	readonly exists: (path: string) => boolean;
	/** The MariaDB unit of this server (act.ts mariadbUnitOn), asked only when an account's MariaDB here was not reached. */
	readonly mariadbUnit?: () => string;
}

/** An API configuration file whose account the last screen could not check, and why. */
export interface UncheckedAccount {
	readonly path: string;
	readonly why: string;
}

/** The one line for it: what could not be checked, from which file, and why. */
export function uncheckedAccountLine(unchecked: UncheckedAccount): string {
	return `the MariaDB account in ${unchecked.path} was not checked (whether it can only read is not known): ${unchecked.why}`;
}

export interface FinalScreenInput {
	readonly layout: AgentLayout;
	readonly vhost: Vhost | null;
	/** The accounts whose configuration THIS run wrote (their passwords are in memory only now). */
	readonly accounts: readonly GrantsAccount[];
	/** An API configuration file on this server whose account could not be checked: said, never silent (C10 S2/S3 F1). */
	readonly unchecked?: readonly UncheckedAccount[];
	readonly pairing: PairingState;
	readonly pairName: string;
	readonly rerun: string;
	/** A restart of Dédalo an EARLIER run left to the operator and no run could observe (run.ts owedGroupRestart): said again, before the next step. */
	readonly restartOwed?: readonly string[];
}

/**
 * One account, asked twice AS ITSELF: what it may do, then which databases it sees. The second
 * question is put only when the first was answered (an account MariaDB refuses gets ONE note,
 * not two), and a named database it cannot see is said as that — never as a grant problem.
 */
function accountVerdicts(account: GrantsAccount, ports: FinalScreenPorts): AccountVerdicts {
	const answered = ports.grants(account.request);
	const verdict = judgeGrants(answered, account.databases);
	return {
		user: account.request.user,
		// Not reached: whether the start command is this server's (the account's socket file or localhost).
		verdict:
			verdict.kind === 'note' && verdict.notReached === true
				? notReachedAt(verdict, account.request, ports)
				: verdict,
		databases:
			answered.code === 0
				? judgeDatabases(ports.databases(account.request), answered, account.databases)
				: { kind: 'unknown' },
		hostPart: accountHostPart(account.request),
	};
}

/** The account connects to this machine: a socket file, or one of its addresses (THIS_MACHINE_HOSTS). */
function connectsHere(request: GrantsRequest): boolean {
	return request.socket !== null || THIS_MACHINE_HOSTS.has(request.host);
}

/** A MariaDB not reached: here (with the unit to start) or elsewhere. */
function notReachedAt(
	verdict: GrantsVerdict & { kind: 'note' },
	request: GrantsRequest,
	ports: FinalScreenPorts,
): GrantsVerdict {
	if (!connectsHere(request)) return { ...verdict, here: false };
	return {
		...verdict,
		here: true,
		...(ports.mariadbUnit === undefined ? {} : { unit: ports.mariadbUnit() }),
	};
}

/** The screen of a converged run: what is installed, the fetches, the grants. */
export function buildFinalScreen(input: FinalScreenInput, ports: FinalScreenPorts): FinalScreen {
	const { layout, pairing, pairName } = input;
	const grants = input.accounts.map((account) => accountVerdicts(account, ports));
	const site = layout.site;
	if (site === null) {
		return {
			target: null,
			urls: [],
			installed: { v2: false, v1: null },
			probed: { rows: [], certificateUntrusted: false },
			grants,
			pairing,
			pairName,
			rerun: input.rerun,
		};
	}
	const target = probeTarget(site.domain, input.vhost);
	const urls = publicApiUrls(target.origin, { v2: site.v2ApiPath, v1: site.v1?.apiPath ?? null });
	const installed = {
		v2: ports.exists(layout.state.apis.v2.current),
		v1: layout.v1 === null ? null : ports.exists(layout.v1.dirs.current),
	};
	const ctx: ProbeContext = {
		webUnit: layout.web.unit,
		v2Unit: layout.v2.unit,
		v1Unit: site.v1?.fpm.unit ?? null,
		sentTo: `${target.address}:${target.port}`,
		rerun: input.rerun,
	};
	const fetched = urls.filter((entry) => installed[entry.api] === true);
	return {
		target,
		urls,
		installed,
		probed: probeAll(fetched, target, ports.probe, ctx),
		grants,
		pairing,
		pairName,
		rerun: input.rerun,
	};
}

/** A door's error in one line (never a stack). */
const messageOf = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error)).split('\n', 1)[0] ?? '';

/** One part of the screen: built, or the one line that says why it is missing. */
function part(build: () => string[], missing: (message: string) => string[]): string[] {
	try {
		return build();
	} catch (error) {
		return missing(messageOf(error));
	}
}

/**
 * The last screen of a run, IN PARTS built on their own (review 2026-11-29): the addresses, each
 * account's grants, the pairing and the next step. A door that throws (a value outside its
 * grammar) loses its own part only, said in one line — never the grants WARNING or the next step.
 * run.ts prints each part on its own too.
 */
export function finalScreenParts(input: FinalScreenInput, ports: FinalScreenPorts): string[][] {
	// What the next step depends on is read with the addresses; when they cannot be built it is unknown.
	let apis = NO_APIS;
	const open: string[] = [];
	const addresses = part(
		() => {
			const screen = buildFinalScreen({ ...input, accounts: [] }, ports);
			apis = apisState(screen);
			if (screen.probed.certificateUntrusted) open.push(CERTIFICATE_OPEN);
			return addressLines(screen);
		},
		(message) => [`the public addresses were not fetched: ${message}`],
	);
	const grants = input.accounts.map((account) =>
		part(
			() => {
				const verdicts = accountVerdicts(account, ports);
				open.push(...accountOpen(verdicts));
				return accountLines(verdicts);
			},
			(message) => {
				open.push(`the MariaDB account ${account.request.user}, which was not checked`);
				return grantsLines(account.request.user, {
					kind: 'note',
					reason: `init could not ask MariaDB (${message})`,
				});
			},
		),
	);
	const unchecked = (input.unchecked ?? []).map((row) => [uncheckedAccountLine(row)]);
	for (const row of input.unchecked ?? [])
		open.push(`the MariaDB account in ${row.path}, which was not checked`);
	const restart =
		input.restartOwed === undefined || input.restartOwed.length === 0
			? []
			: [[...input.restartOwed]];
	if (restart.length > 0) open.push('the restart of Dédalo');
	return [
		addresses,
		...grants,
		...unchecked,
		...restart,
		closingLines(input.pairing, input.pairName, apis, input.rerun, open),
	];
}

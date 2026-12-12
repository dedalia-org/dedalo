/**
 * THE ONE-MACHINE PUBLICATION-HOST VERB (RCX-078; owner ruling 2026-12-10: "the one-machine
 * publication-host block in drafts.ts reuses the RCD-04 root-owned stage-and-verify door; root
 * never runs bytes from the engine tree" — the root stage comes from a RELEASE ARCHIVE checked
 * against a PUBLISHED sha256).
 *
 *   sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --publication-host <i> --draft <file> [--pair-name <n>]
 *
 * WHY. On one machine the publication host's agent installs from a Dédalo tree. The work system's
 * own tree belongs to the account that runs Dédalo, so root running `<tree>/…/install.sh` (or
 * staging `--source <tree>`) ran bytes that account chose: a code execution as the engine
 * account became root at the operator's next paste. The interim (833ed16ef5) pinned install.sh
 * by a sha256 the PANEL computed — the engine vouching for its own tree, which is no anchor. Now
 * the publication host's code comes from the RELEASE ARCHIVE install.sh verified against
 * `--release-sha256` — a value the operator takes from the release's publication (the official
 * code server's `<archive>.sha256`, compared with the release listing: UNITS_REFRESH_RECIPE),
 * never from the archive, the engine or the request that shows the block — and staged root-owned
 * at /var/lib/dedalo-install/release/<sha256>/tree/. A mismatch or a missing sha is refused by
 * install.sh before anything is extracted (exit 3: install_bootstrap_sh.test.ts); this verb runs
 * ONLY from that stage:
 *
 *   1. THE STAGE IS MEASURED first (refresh_units_verb.ts assertVerifiedStage, the same judge
 *      as --refresh-units, refusing under THIS verb's name — install.state_conflict): this
 *      process's own tree, reached without a link, every directory from the stage root down
 *      root-owned and writable by nobody else. A checkout (no `--release`, or an empty one) is
 *      refused before anything runs;
 *   2. THE AGENT'S DEPENDENCIES are installed INTO THE STAGE, as root, by the verified Bun this
 *      process runs on (never PATH), with the kit builder's own arguments (AGENT_DEPS_INSTALL_ARGS,
 *      held equal to api_bundles.ts V2_DEPS_INSTALL_ARGS by its gate) — `--frozen-lockfile`
 *      (the release's bun.lock integrity hashes decide every package) and `--ignore-scripts` (no
 *      package code runs). A stale `node_modules` is dropped first. Bun's package cache is
 *      install.sh's own, BESIDE the stage root (agentDepsCacheDir), never in the tree: an
 *      in-tree cache is absolute links the agent's install.sh refuses. Through the installer's
 *      bounded runner (a new session, a timeout, the whole process group killed); its
 *      environment is the fixed one, the cache, plus a NAMED allow-list read from the live
 *      environment (proxies, TLS trust, the registry: never a secret);
 *   3. THE STAGED agent's install.sh runs, interactive (its digest question and init's questions
 *      read the terminal), with `--source <the stage>`: it stages that verified tree again into
 *      its own root-owned directory, as it does for any source, and init pairs the host with this
 *      work system through the draft's `work` block. Its exit status is the verb's.
 *
 * LEAF-SIDE: root loads no engine module (install_host_privilege_tripwire walks this closure).
 * Gate: test/unit/publication_host_verb_native.test.ts.
 */

import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { liveProcessEnv } from '../../../../config/env.ts';
import {
	bootstrapMention,
	PUBLICATION_HOST_FLAG,
	UNITS_REFRESH_RECIPE,
} from '../../../../config/units_refresh_command.ts';
import { BUILD_INFO_PATH, parseBuildInfo } from '../../../update/release_identity.ts';
import { hostRefuse } from '../refuse.ts';
import { type CommandRunner, FIXED_CHILD_ENV, systemRunner } from '../runner.ts';
import { readHostRootSeam } from '../scratch.ts';
import { sourceTreeRoot } from '../source.ts';
import { assertVerifiedStage, VERIFIED_STAGE_ROOT } from './refresh_units_verb.ts';

/** The agent's place in a release tree. */
export const AGENT_REL = 'publication/host_agent';

/** The agent's installer inside it (the one script this verb runs, from the stage). */
export const AGENT_INSTALL_SH_REL = `${AGENT_REL}/deploy/install.sh`;

/** After the verified Bun: the kit builder's own arguments (api_bundles.ts V2_DEPS_INSTALL_ARGS, gate-held equal). */
export const AGENT_DEPS_INSTALL_ARGS: readonly string[] = Object.freeze([
	'install',
	'--frozen-lockfile',
	'--production',
	'--linker',
	'hoisted',
	'--ignore-scripts',
]);

/** The bound of the dependency install (api_bundles.ts V2_DEPS_INSTALL_TIMEOUT_MS, gate-held equal). */
export const AGENT_DEPS_INSTALL_TIMEOUT_MS = 600_000;

/** The agent's instance and registry-name grammar (its INSTANCE_PATTERN; registry.ts HOST_NAME). */
const NAME = /^[a-z][a-z0-9_]{1,31}$/;

/**
 * The live-environment keys a child of this verb may carry beyond FIXED_CHILD_ENV: how this host
 * reaches the package registry and the network (proxies, TLS trust, Bun's registry) and, for the
 * interactive install, the terminal type. Never a secret the installer reads, and never Bun's
 * cache: that one is decided here (agentDepsCacheDir), not by whatever the environment says.
 */
export const VERB_ENV_KEYS: readonly string[] = Object.freeze([
	'http_proxy',
	'https_proxy',
	'no_proxy',
	'all_proxy',
	'HTTP_PROXY',
	'HTTPS_PROXY',
	'NO_PROXY',
	'ALL_PROXY',
	'SSL_CERT_FILE',
	'SSL_CERT_DIR',
	'NODE_EXTRA_CA_CERTS',
	'BUN_CONFIG_REGISTRY',
	'NPM_CONFIG_REGISTRY',
	'TERM',
]);

/** The named keys of the live environment that are set. */
export function verbEnv(
	live: Readonly<Record<string, string>> = liveProcessEnv(),
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of VERB_ENV_KEYS) {
		const value = live[key];
		if (value !== undefined && value !== '') env[key] = value;
	}
	return env;
}

/** What the operator asked for (the verb's flags). */
export interface PublicationHostRequest {
	readonly instance: string;
	/** install.sh's `--draft`: a root-only file (install.sh refuses any other). */
	readonly draft: string;
	/** init's `--pair-name`, when the registry name is not the instance. */
	readonly pairName: string | null;
}

export interface PublicationHostVerbDeps {
	/** The tree this process runs from (sourceTreeRoot()) — the one judged. */
	readonly source: string;
	readonly stageRoot: string;
	/** The uid that must own the stage (0; the test process's under the scratch seam). */
	readonly stageUid: number;
	/** The verified Bun this process runs on (process.execPath). */
	readonly bun: string;
	/** The bounded runner (systemRunner): the dependency install. */
	readonly runner: CommandRunner;
	/** The environment entries a child carries beyond the fixed one (verbEnv). */
	readonly env: Readonly<Record<string, string>>;
	/** Run the staged install.sh on the operator's terminal; answers its exit status. */
	readonly interactive: (argv: readonly string[]) => Promise<number>;
	/** A line for the operator (the release the stage holds). */
	readonly note: (line: string) => void;
}

/**
 * Bun's package cache for the dependency install: install.sh's own (root_bun_env:
 * `<cache root>/bun-install-cache`), the stage root's sibling — root's, outside every tree.
 */
export function agentDepsCacheDir(stageRoot: string): string {
	return join(dirname(stageRoot), 'bun-install-cache');
}

function refuse(why: string): never {
	return hostRefuse('install.invalid_input', `${PUBLICATION_HOST_FLAG}: ${why} — nothing was run`);
}

/** The request's own shape, judged before the stage (every value reaches argv, never a shell). */
export function assertPublicationHostRequest(request: PublicationHostRequest): void {
	if (!NAME.test(request.instance)) {
		refuse(
			`instance '${request.instance}' must match ${NAME.source} (the publication host's instance names)`,
		);
	}
	if (request.pairName !== null && !NAME.test(request.pairName)) {
		refuse(`--pair-name '${request.pairName}' must match ${NAME.source}`);
	}
	if (!isAbsolute(request.draft) || /[\0\n]/.test(request.draft)) {
		refuse(
			`--draft needs the absolute path of the draft file (the block writes /root/<instance>.draft.json)`,
		);
	}
}

/** The staged agent's installer: a regular file in the verified stage, or the release has none. */
function stagedInstallSh(stage: string): string {
	const script = join(stage, AGENT_INSTALL_SH_REL);
	let regular = false;
	try {
		regular = lstatSync(script).isFile();
	} catch {
		regular = false;
	}
	if (!regular) refuse(`the verified release carries no publication host agent (${script})`);
	return script;
}

/** Step 2: the agent's production dependencies, into the stage, bounded. */
async function installAgentDeps(stage: string, deps: PublicationHostVerbDeps): Promise<void> {
	const agentDir = join(stage, AGENT_REL);
	rmSync(join(agentDir, 'node_modules'), { recursive: true, force: true });
	const run = await deps.runner.run({
		argv: [deps.bun, ...AGENT_DEPS_INSTALL_ARGS],
		cwd: agentDir,
		env: {
			...deps.env,
			BUN_INSTALL_CACHE_DIR: agentDepsCacheDir(deps.stageRoot),
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
		},
		timeoutMs: AGENT_DEPS_INSTALL_TIMEOUT_MS,
	});
	if (run.timedOut || run.exitCode !== 0) {
		const tail = `${run.stdout}${run.stderr}`.trim().split('\n').slice(-8).join('\n');
		hostRefuse(
			'install.step_failed',
			`${PUBLICATION_HOST_FLAG}: the agent's dependencies did not install in ${agentDir} (${
				run.timedOut
					? `killed after ${AGENT_DEPS_INSTALL_TIMEOUT_MS / 1000} s`
					: `exit ${run.exitCode}`
			}; this host needs to reach the npm registry once)${tail === '' ? '' : `:\n${tail}`}`,
		);
	}
}

/** The staged install.sh's argv (pure: the gate pins it). */
export function stagedInstallArgv(stage: string, request: PublicationHostRequest): string[] {
	return [
		'/bin/sh',
		join(stage, AGENT_INSTALL_SH_REL),
		request.instance,
		'--source',
		stage,
		'--draft',
		request.draft,
		...(request.pairName === null ? [] : ['--', '--pair-name', request.pairName]),
	];
}

/** The release the stage holds, as the operator reads it (its build stamp: data, never run). */
function stagedRelease(stage: string): string {
	let text = '';
	try {
		text = readFileSync(join(stage, BUILD_INFO_PATH), 'utf8');
	} catch {
		text = '';
	}
	const info = parseBuildInfo(text);
	return info.sha === null
		? 'no build stamp'
		: `${info.describe ?? 'untagged'} at ${info.sha.slice(0, 12)}`;
}

/** The verb: judge, stage, dependencies, then the staged install.sh. Answers its exit status. */
export async function publicationHostVerb(
	request: PublicationHostRequest,
	deps: PublicationHostVerbDeps,
): Promise<number> {
	assertPublicationHostRequest(request);
	const stage = assertVerifiedStage(
		deps.source,
		deps.stageRoot,
		deps.stageUid,
		PUBLICATION_HOST_FLAG,
	);
	stagedInstallSh(stage);
	if (!existsSync(join(stage, AGENT_REL, 'package.json'))) {
		refuse(`the verified release's agent has no package.json (${join(stage, AGENT_REL)})`);
	}
	deps.note(`from the verified release ${stage} (${stagedRelease(stage)})`);
	await installAgentDeps(stage, deps);
	return deps.interactive(stagedInstallArgv(stage, request));
}

// ── the process side ─────────────────────────────────────────────────────────

/** The verb's refusal without root (its bootstrap line: units_refresh_command.ts, the one door). */
export const PUBLICATION_HOST_NOT_ROOT_SENTENCE = `${PUBLICATION_HOST_FLAG} runs as root, with the same arguments: ${bootstrapMention('…')}`;

/**
 * The staged install.sh on the operator's terminal: the SAME session (its questions read
 * /dev/tty), stdio inherited, the fixed environment plus the verb's named keys, from the
 * operator's working directory (install.sh writes it into the command it prints for a rerun).
 */
async function onTerminal(
	argv: readonly string[],
	env: Readonly<Record<string, string>>,
): Promise<number> {
	const child = Bun.spawn([...argv], {
		cwd: process.cwd(),
		env: { ...FIXED_CHILD_ENV, ...env },
		stdin: 'inherit',
		stdout: 'inherit',
		stderr: 'inherit',
	});
	return await child.exited;
}

/** The real seams: root's stage (or the scratch seam's), the installer's bounded runner. */
export function realPublicationHostDeps(
	seam: ReturnType<typeof readHostRootSeam>,
): PublicationHostVerbDeps {
	const env = verbEnv();
	return {
		source: sourceTreeRoot(),
		stageRoot: seam === null ? VERIFIED_STAGE_ROOT : join(seam.root, VERIFIED_STAGE_ROOT),
		stageUid: seam === null ? 0 : (process.getuid?.() ?? 0),
		bun: process.execPath,
		runner: systemRunner({ children: new Set(), redactions: () => [] }),
		env,
		interactive: (argv) => onTerminal(argv, env),
		note: (line) => console.log(line),
	};
}

/** Run the verb; answers the exit code (install.sh's, 1 refused or failed, 77 not root). */
export async function runPublicationHostCli(
	request: PublicationHostRequest,
	buildDeps: typeof realPublicationHostDeps = realPublicationHostDeps,
): Promise<number> {
	const seam = readHostRootSeam();
	if (seam === null && process.getuid?.() !== 0) {
		console.error(`✖ ${PUBLICATION_HOST_NOT_ROOT_SENTENCE}`);
		return 77;
	}
	try {
		return await publicationHostVerb(request, buildDeps(seam));
	} catch (error) {
		console.error(`✖ ${(error as Error).message}`);
		console.error(`  (${UNITS_REFRESH_RECIPE})`);
		return 1;
	}
}

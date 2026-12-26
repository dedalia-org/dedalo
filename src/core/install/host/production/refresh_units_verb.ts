/**
 * THE INSTALLER'S UNITS-REFRESH VERB (RCD-04, owner ruling 2026-11-28 option 1)
 * — the ONE root command that maintains an installed production instance:
 *
 *   sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance <i> --refresh-units
 *
 * It re-stages the root-run scripts (`/opt/dedalo/instances/<i>/bin/`, runtime.ts
 * scriptWrites) and re-renders the instance's systemd units from its frozen plan
 * (units_refresh.ts refreshInstanceUnits: templates by the shipped ledger and the
 * sibling law, the drop-ins and the writable-roots manifest, one daemon-reload,
 * no restart), then stops. This AMENDS "the installer installs, does not
 * maintain" by exactly this verb (docs/install/installer_reference.md).
 *
 * WHY A VERB OF THE INSTALLER. Root must never execute a file the instance's
 * service user can replace (layout.ts F2/Q4). The instance dir — the tree
 * included — is that user's: the retired `sudo <bun> run
 * <tree>/scripts/ops/host_units_refresh.ts` let a code execution as `ded_<i>`
 * edit the script (or a template it read) and wait for the operator to run it
 * as root. The verb's code and every file it renders come from the RELEASE
 * install.sh verified against `--release-sha256` before anything ran, staged
 * root-owned at /var/lib/dedalo-install/release/<sha256>/tree/ — and from
 * nowhere else:
 *
 *   - THE STAGE IS MEASURED, before any read of the host (`assertVerifiedStage`):
 *     this process's own tree (source.ts sourceTreeRoot — its file location,
 *     never the cwd) must be `<stage root>/<64 hex>/tree[/<one dir>]`, reached
 *     without a symbolic link, and every directory from `<stage root>` down to
 *     it owned by root and writable by nobody else. A checkout, the instance's
 *     own tree (its service user's: it can never pass that chain), or anything
 *     a user could have placed there is refused;
 *   - THE RELEASE IS THE INSTANCE'S: the staged build stamp (build_info.txt) must
 *     equal the instance tree's (units.ts siblingTreeVerdict — read as DATA,
 *     never executed): units of another release would not be the drop-ins the
 *     instance's engine expects. A different stamp is refused naming both.
 *     That stamp is the service user's, so it is only a HINT: the floor is
 *     root's own record of the release last staged into bin/ (RCX-246,
 *     release_provenance.ts) — a stage ordering before it is refused unless
 *     the operator passes `--allow-downgrade`.
 *
 * The scratch seam (DEDALO_INSTALL_HOST_ROOT) is the gates' only door: the
 * stage root and the expected owner are then the scratch root's and the test
 * process's — the checks themselves are the same.
 */

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { bootstrapMention, REFRESH_UNITS_FLAG } from '../../../../config/units_refresh_command.ts';
import { BUILD_INFO_PATH, parseBuildInfo } from '../../../update/release_identity.ts';
import { INSTANCE_PATTERN, instanceNameSentence } from '../../instance_name.ts';
import type { HostCommand, HostPlanCtx } from '../contract.ts';
import { hostRefuse } from '../refuse.ts';
import { otherEntries } from '../registry.ts';
import { pathUnderRoot } from '../systemd/render.ts';
import { mapEnvelopePrefix, nginxRuleCopies } from '../web/nginx.ts';
import { recordedPlanContext } from './instance_record.ts';
import { assertNotDowngrade } from './release_provenance.ts';
import { scriptWrites, stagedProvenance } from './runtime.ts';
import { instanceBuildInfo, siblingTreeVerdict } from './units.ts';
import {
	refreshInstanceUnits,
	type UnitsRefreshDeps,
	type UnitsRefreshReport,
} from './units_refresh.ts';
import { ruleCopyDir, ruleRefreshArgv } from './web.ts';

/** Where install.sh stages a verified release, as root (install.sh ROOT_CACHE/release). */
export const VERIFIED_STAGE_ROOT = '/var/lib/dedalo-install/release';

const SHA256_DIR = /^[0-9a-f]{64}$/;

export interface RefreshUnitsVerbDeps extends UnitsRefreshDeps {
	/** The tree this process runs from (sourceTreeRoot()) — the one being judged. */
	readonly source: string;
	/** Where verified releases are staged (default VERIFIED_STAGE_ROOT; the scratch root's under the seam). */
	readonly stageRoot?: string;
	/** The uid that must own the stage (default 0, root; the test process's under the seam). */
	readonly stageUid?: number;
	/**
	 * Take the instance's installer run lock (the one every --resume / --abort takes)
	 * or refuse when another run holds it; answers its release. Taken after the
	 * stage is judged, before the record is read: no other run of this instance
	 * rewrites (or removes) its units, record or bin/ while the verb renders them.
	 */
	readonly lockRun: (instance: string) => () => void;
	/** `--allow-downgrade`: stage a release older than root's bin/ record (RCX-246). */
	readonly allowDowngrade?: boolean;
}

/** Where the media-rule copies were rendered, and who serves them (RCZ-120: by web server). */
export interface MediaRulesRefresh {
	/** Root's copy dir (os row rulesDir) — what the site (nginx) or the backend (Apache) includes. */
	readonly dir: string;
	/** nginx: the host's nginx, reloaded by the script; Apache: the instance's own backend. */
	readonly servedBy: 'nginx' | `dedalo-web@${string}`;
}

export interface RefreshUnitsVerbReport extends UnitsRefreshReport {
	/** The root-run scripts re-staged into the instance's bin dir. */
	readonly scripts: string[];
	/**
	 * The media-rule copies the web server serves (RCX-087): rendered again by root
	 * from the engine's current rules, whatever the mode (RCY-058) — nginx reloaded by
	 * the script; on Apache the instance's own backend includes them and the backend
	 * door tests and reloads it when they moved (backend_refresh.ts). An update
	 * rewrites only the engine's files; this is root's half.
	 */
	readonly mediaRules: MediaRulesRefresh;
	/** The verified stage the run came from. */
	readonly stage: string;
}

/** The stage judge's refusal; `verb`: the root verb that asked (its own flag names it). */
function refuseStage(source: string, why: string, verb: string): never {
	return hostRefuse(
		'install.state_conflict',
		`${verb} runs only from a release install.sh verified and staged as root: ${source} ${why} — nothing was read or written. Run it as ${bootstrapMention('--release <archive> --release-sha256 <sha256> -- …')}`,
	);
}

/** The directories from `<stageRoot>/<sha>` down to `real`, each checked root-owned and writable by its owner alone. */
function stageChain(stageRoot: string, real: string): string[] {
	const parts = relative(stageRoot, real).split(sep);
	const chain: string[] = [stageRoot];
	for (let at = 1; at <= parts.length; at += 1) chain.push(join(stageRoot, ...parts.slice(0, at)));
	return chain;
}

/** One directory of the stage: a real directory (no link), owned by `uid`, no group/other write. */
function stageDirFault(path: string, uid: number): string | null {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(path);
	} catch {
		return `cannot read ${path}`;
	}
	if (!stat.isDirectory()) return `${path} is not a directory`;
	if (stat.uid !== uid) return `${path} is owned by uid ${stat.uid}, not ${uid}`;
	if ((stat.mode & 0o022) !== 0)
		return `${path} is writable by others (mode ${(stat.mode & 0o777).toString(8)})`;
	return null;
}

function realPathOf(source: string, verb: string): string {
	try {
		return realpathSync(source);
	} catch {
		return refuseStage(source, 'cannot be read', verb);
	}
}

/** `real` is `<stageRoot>/<64 hex>/tree[/<one dir>]`. */
function isStageShape(real: string, stageRoot: string): boolean {
	const parts = relative(stageRoot, real).split(sep);
	return (
		pathUnderRoot(real, stageRoot) &&
		SHA256_DIR.test(parts[0] ?? '') &&
		parts[1] === 'tree' &&
		parts.length <= 3
	);
}

/**
 * The tree must be a verified stage (see the header); answers its real path.
 * `verb`: the root verb asking (another verb that runs from the stage — C7b's
 * --publication-host — names itself in every refusal).
 */
export function assertVerifiedStage(
	source: string,
	stageRoot: string = VERIFIED_STAGE_ROOT,
	uid = 0,
	verb: string = REFRESH_UNITS_FLAG,
): string {
	const real = realPathOf(source, verb);
	if (real !== resolve(source))
		refuseStage(source, `is reached through a symbolic link (${real})`, verb);
	if (!isStageShape(real, stageRoot)) {
		refuseStage(source, `is not a verified stage (${stageRoot}/<sha256>/tree/)`, verb);
	}
	const fault = stageChain(stageRoot, real)
		.map((dir) => stageDirFault(dir, uid))
		.find((found) => found !== null);
	if (fault) refuseStage(source, `is not a root-owned stage: ${fault}`, verb);
	return real;
}

function readTextOrEmpty(path: string): string {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return '';
	}
}

/** The staged release must be the one the instance runs (both build stamps read and equal). */
function assertSameRelease(deps: RefreshUnitsVerbDeps, tree: string, source: string): void {
	const verdict = siblingTreeVerdict(deps.fs, tree, source);
	if (verdict === 'same_release') return;
	// the stage is a real path (this process's tree); the instance's tree is the host's (the fs)
	const ours = parseBuildInfo(readTextOrEmpty(join(source, BUILD_INFO_PATH)));
	const theirs = instanceBuildInfo(deps.fs, tree);
	// the tag alone cannot tell two builds of one release apart: the commit says which
	const named = (info: typeof ours) =>
		info.sha === null
			? 'no build stamp'
			: `${info.describe ?? 'untagged'} at ${info.sha.slice(0, 12)}`;
	hostRefuse(
		'install.state_conflict',
		`the staged release (${named(ours)}) is not the release the instance runs (${tree}: ${named(theirs)}) — download the archive of the release the instance runs (or update the instance first); nothing was written`,
	);
}

/** Re-stage the root-run scripts from the verified release, root:root 0755. */
function restageScripts(
	deps: RefreshUnitsVerbDeps,
	writes: readonly HostCommand[],
	binDir: string,
): string[] {
	deps.fs.mkdir(binDir, 0o755, 'root', 'root');
	const written: string[] = [];
	for (const write of writes) {
		if (write.kind !== 'write') continue;
		deps.fs.write(write.path, write.content, write.mode, write.owner, write.group);
		written.push(write.path);
	}
	return written;
}

/** The verb's failure sentence for a root command (its last two lines, never more). */
function refuseFailedRun(
	what: string,
	argv: readonly string[],
	run: { exitCode: number; output: string },
): never {
	return hostRefuse(
		'install.step_failed',
		`${what} FAILED (${argv.join(' ')} exited ${run.exitCode}: ${run.output.trim().split('\n').slice(-2).join(' ')}) — the web server keeps the previous copies and nothing else was re-rendered; fix the cause and run --refresh-units again`,
	);
}

/**
 * THE HOST-WIDE MAP SERVES ONE PREFIX (RCY-194): nginx includes ONE instance's
 * map copy for every instance, and its SVG envelope prefix decides which URLs
 * of EVERY instance are served inline. So this instance's new map copy — rendered
 * first into a root-owned staging dir — must carry the prefix every sibling's
 * root-owned map copy carries; a compromised instance cannot re-scope its
 * neighbours' SVG headers through the refresh. Apache has no host-wide map.
 */
function assertMapPrefix(deps: RefreshUnitsVerbDeps, ctx: HostPlanCtx, argv: string[]): void {
	if (ctx.facts.web.kind !== 'nginx') return;
	const dest = argv.indexOf('--dest');
	const stage = `${dirname(ruleCopyDir(ctx))}/.stage-${ctx.paths.instance}`;
	deps.fs.mkdir(stage, 0o700, 'root', 'root');
	const staged = [
		...argv.slice(0, dest + 1),
		stage,
		...argv.slice(dest + 2, argv.indexOf('--reload')),
	];
	try {
		const run = deps.runRoot(staged);
		if (run.exitCode !== 0) refuseFailedRun('rendering the media rules', staged, run);
		const ours = mapEnvelopePrefix(deps.fs.readText(`${stage}/media_protection_map.conf`));
		for (const entry of otherEntries(deps.fs, ctx.paths))
			assertSamePrefix(deps, ours, entry.instance);
	} finally {
		for (const name of deps.fs.list(stage)) deps.fs.remove(`${stage}/${name}`);
		deps.fs.rmdirIfEmpty(stage);
	}
}

/** A map whose SVG prefix cannot be read is never "another prefix", nor the same one (RDA-596). */
function refuseUnreadablePrefix(what: string): never {
	return hostRefuse(
		'install.state_conflict',
		`the SVG prefix of ${what} cannot be read — nginx includes ONE map for every instance on this host, so it must be known that they serve one media URL; nothing was re-rendered`,
	);
}

/**
 * Refuses when sibling `other`'s root map copy serves another SVG prefix than `ours`, or
 * when either one cannot be read. No copy at all: `other` has none to disagree with.
 */
function assertSamePrefix(deps: RefreshUnitsVerbDeps, ours: string | null, other: string): void {
	const copy = nginxRuleCopies(other).map;
	const text = deps.fs.readText(copy);
	if (text === null) return;
	const theirs = mapEnvelopePrefix(text);
	if (theirs === null) refuseUnreadablePrefix(`instance ${other}'s media map (${copy})`);
	if (ours === null) refuseUnreadablePrefix("the media map this instance's engine generates");
	if (theirs === ours) return;
	hostRefuse(
		'install.state_conflict',
		`the media map this instance's engine generates serves the SVG prefix /dedalo/${ours}/, instance ${other}'s /dedalo/${theirs}/ — nginx includes ONE map for every instance on this host, so they must serve one media URL (DEDALO_MEDIA_DIR, DEDALO_IMAGE_FOLDER); nothing was re-rendered`,
	);
}

/**
 * The refresh argv run from the VERIFIED STAGE's own script (`/bin/sh <stage>/deploy/…`,
 * never a mode bit an archive may not carry): the bin/ copy is restaged only once
 * every media-rule refusal is past (review C7a #20) — byte-equal to this one.
 */
function stagedRuleArgv(ctx: HostPlanCtx, stage: string): string[] {
	const [, ...args] = ruleRefreshArgv(ctx);
	// Apache: the copies only — the instance's own backend includes them, and the
	// refresh's backend door (backend_refresh.ts) tests and restarts it right after
	// (an instance converted by this refresh has no backend to reload yet).
	const copy = ctx.facts.web.kind === 'apache' ? args.slice(0, args.indexOf('--reload')) : args;
	return ['/bin/sh', join(stage, 'deploy', 'dedalo-media-rules.sh'), ...copy];
}

/**
 * Render the media rules the web server serves again, from the verified stage's
 * script, and reload it (RCX-087). The script renders root's own copy (byte-equal
 * to this release's rules), tests the configuration and puts the previous copies
 * back on a failed test. Runs BEFORE the site re-render (the site includes them)
 * and before bin/ is restaged: a refusal here leaves the instance's scripts, its
 * bin/.release and its units as they were.
 */
function refreshMediaRules(deps: RefreshUnitsVerbDeps, ctx: HostPlanCtx, stage: string): void {
	const argv = stagedRuleArgv(ctx, stage);
	assertMapPrefix(deps, ctx, argv);
	deps.fs.mkdir(dirname(ruleCopyDir(ctx)), 0o755, 'root', 'root');
	const run = deps.runRoot(argv);
	if (run.exitCode !== 0)
		refuseFailedRun('rendering the media rules the web server serves', argv, run);
}

/** Where the verb renders the copies and who serves them, by web server (RCZ-120). */
function mediaRulesOf(ctx: HostPlanCtx): MediaRulesRefresh {
	return {
		dir: ruleCopyDir(ctx),
		servedBy: ctx.facts.web.kind === 'apache' ? `dedalo-web@${ctx.paths.instance}` : 'nginx',
	};
}

/** Run the verb (see the header). Every refusal comes before the first write. */
export function refreshUnitsVerb(
	instance: string,
	deps: RefreshUnitsVerbDeps,
): RefreshUnitsVerbReport {
	if (!INSTANCE_PATTERN.test(instance)) {
		hostRefuse(
			'install.state_conflict',
			`'${instance}' is not an instance name: ${instanceNameSentence(instance)}`,
		);
	}
	const stage = assertVerifiedStage(deps.source, deps.stageRoot, deps.stageUid);
	const release = deps.lockRun(instance);
	try {
		const ctx = recordedPlanContext(instance, { ...deps, source: stage });
		assertSameRelease(deps, ctx.paths.tree, stage);
		assertNotDowngrade(
			deps.fs,
			ctx.paths.binDir,
			stagedProvenance(stage),
			deps.allowDowngrade === true,
		);
		const writes = scriptWrites(ctx);
		// After every refusal, before the site: the copies the re-rendered site includes
		// (RCY-058/060), from the stage. The scripts (bin/.release last) only once the
		// media rules and the site are in place (review C7a #20).
		let scripts: string[] = [];
		const report = refreshInstanceUnits(
			instance,
			{ ...deps, source: stage },
			{
				beforeSite: (live) => refreshMediaRules(deps, live, stage),
				afterSite: () => {
					scripts = restageScripts(deps, writes, ctx.paths.binDir);
				},
			},
		);
		return { ...report, scripts, stage, mediaRules: mediaRulesOf(ctx) };
	} finally {
		release();
	}
}

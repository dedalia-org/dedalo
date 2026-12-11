/**
 * AN INSTANCE'S FROZEN PLAN, READ BACK FROM ITS INSTALL RECORD — the ONE
 * derivation of a recorded instance's plan context (`/var/lib/dedalo-install/<i>/`:
 * the plan's answers, the preflight's measured facts; the runtime pin its server
 * drop-in runs), shared by the root re-render command (units_refresh.ts) and by the
 * template-upgrade decision of host_units (units.ts siblingUnitsBlockers): the
 * installer renders the units of ANOTHER instance on this host exactly as that
 * instance's own refresh would, so the two can never disagree on what "its
 * render" is.
 *
 * THE RUNNING PIN (RCY-119). The runtime an instance RUNS is the one its
 * server drop-in's `ExecStart=` names — the file bun_runtime.md tells the
 * operator to repoint by hand, and the very file a re-render rewrites. So the
 * render takes the pin FROM THAT LINE (serverDropinPin), never from the host
 * registry's `bun_pin`, which a hand move leaves behind: re-rendering from the
 * registry put ExecStart back on the old runtime — or on one the same page had
 * just told the operator to delete (203/EXEC at the next restart). The
 * registry / the tree's `.bun-version` are WITNESSES only: a re-render
 * (recordedPlanContext) refuses a drop-in pin that is neither (a runtime move
 * not finished: the code update that pins it comes first) and a drop-in line
 * it cannot read; and (assertRuntimeInstalled) a pin whose binary is absent —
 * it never writes an ExecStart that cannot execute. After the re-render the
 * registry takes the running pin (recordRunningPin: it is the shared-runtime
 * refcount an --abort counts). The sibling law reads the same pin, leniently
 * (recordedSiblingContext): judging another instance's drop-ins is not the
 * place to refuse its runtime.
 *
 * PURE but for its seams: `fs` (a HostFs — the scratch root in a gate) and
 * `readRecord` (the record files; `readRecordVia(fs)` reads them through the
 * same fs, host_executor.ts readHostRecord through the scratch seam).
 */

import { normalizeInstallAnswers } from '../../install_plan.ts';
import { type PlanFile, readPlanFile, readStateFile } from '../../run_files_core.ts';
import type { HostPlanCtx } from '../contract.ts';
import type { HostFs } from '../fs.ts';
import { bunPinOfPaths, INSTALL_STATE_ROOT, type InstancePaths, pathsFor } from '../layout.ts';
import { OS_ROWS, type OsRowId, osRowById } from '../os_support.ts';
import { hostRefuse } from '../refuse.ts';
import { ownEntry, updateEntry } from '../registry.ts';
import { bunPinOf, sourceTreeRoot } from '../source.ts';
import { dropinPath } from '../systemd/render.ts';

/** The recorded plan and the part of the state the plan context needs. */
export type RecordReader = (instance: string) => {
	plan: PlanFile;
	state: { preflight: { host?: { facts: HostPlanCtx['facts'] } } } | null;
} | null;

/** What rendering a recorded instance needs of the host. */
export interface RecordedInstanceDeps {
	readonly fs: HostFs;
	readonly readRecord: RecordReader;
	/** The tree whose templates are rendered (default: the running one). */
	readonly source?: string;
}

/**
 * A record reader over `fs`: the instance's run dir under INSTALL_STATE_ROOT,
 * mapped by the fs (a scratch root's real path in a gate). An absent plan is
 * null; a plan or state file of another schema is null too — unreadable is
 * "no record", never a throw out of a sibling check.
 */
export function readRecordVia(fs: HostFs): RecordReader {
	return (instance) => {
		const dir = fs.real(`${INSTALL_STATE_ROOT}/${instance}`);
		try {
			const plan = readPlanFile(dir);
			return plan === null ? null : { plan, state: readStateFile(dir) };
		} catch {
			return null;
		}
	};
}

/** The recorded plan and its measured host facts, or the refusal that names what is missing. */
function recordedPlanAndFacts(
	instance: string,
	readRecord: RecordReader,
): { plan: PlanFile; facts: HostPlanCtx['facts']; os: OsRowId } {
	const record = readRecord(instance);
	if (record === null) {
		hostRefuse(
			'install.state_conflict',
			`no production install record for instance '${instance}' (/var/lib/dedalo-install/${instance}/) — the units can be rendered only from the plan the installer wrote`,
		);
	}
	const facts = record.state?.preflight.host?.facts;
	if (facts === undefined || facts.os === null) {
		hostRefuse(
			'install.state_conflict',
			`the install record of '${instance}' holds no measured host facts (the System check never ran to completion) — finish or abort the install first`,
		);
	}
	return { plan: record.plan, facts, os: facts.os };
}

/** What the installer's server drop-in says the instance runs (serverDropinPin). */
export type ServerDropinPin =
	/** No drop-in at that path (never rendered, or removed). */
	| { readonly kind: 'absent' }
	/** Exactly one command, `/opt/dedalo/bun/<x.y.z>/bun …`: the pin it runs. */
	| { readonly kind: 'pin'; readonly pin: string }
	/** A drop-in whose command is not that one line (none, several, another binary). */
	| { readonly kind: 'unreadable' };

/**
 * The runtime command the installer writes (systemd/render.ts serverDropin,
 * layout.ts `bun`), read STRICTLY: the binary path exactly, then a space or
 * the end. A prefix (`-`, `+`, `@`…), another directory, a pin that is not one
 * x.y.z — none is read as a pin.
 */
const RUNTIME_COMMAND = /^ExecStart=\/opt\/dedalo\/bun\/(\d+\.\d+\.\d+)\/bun(?: |$)/;

/**
 * The pin an instance RUNS, from its server drop-in (root-owned, under
 * /etc/systemd/system: a plain read). The empty `ExecStart=` reset is not a
 * command; every other `ExecStart=` line is, and there must be exactly one.
 */
export function serverDropinPin(fs: HostFs, instance: string): ServerDropinPin {
	const text = fs.readText(dropinPath('dedalo-ts@.service', instance));
	if (text === null) return { kind: 'absent' };
	const commands = text
		.split('\n')
		.filter((line) => line.startsWith('ExecStart=') && line !== 'ExecStart=');
	const match = commands.length === 1 ? RUNTIME_COMMAND.exec(commands[0] as string) : null;
	return match === null ? { kind: 'unreadable' } : { kind: 'pin', pin: match[1] as string };
}

/** The pin a render writes and the witnesses it was judged against (runningPin). */
export interface RunningPin {
	/** The pin the render writes: the drop-in's; without a drop-in, the registry's, else the tree's. */
	readonly pin: string;
	readonly dropin: ServerDropinPin;
	/** The host registry's `bun_pin` (null: no entry, or none recorded). */
	readonly registry: string | null;
	/** The `.bun-version` of the tree being rendered from. */
	readonly tree: string;
}

/** ONE derivation of the pin a render writes (see the header). */
export function runningPin(
	dropin: ServerDropinPin,
	registry: string | null,
	tree: string,
): RunningPin {
	const pin = dropin.kind === 'pin' ? dropin.pin : (registry ?? tree);
	return { pin, dropin, registry, tree };
}

/**
 * Why a RE-RENDER must not write this pin, or null: a drop-in line it cannot
 * read; a drop-in pin that is neither the registry's nor the tree's (the
 * runtime moved by hand and the code that pins it not installed yet — or an
 * archive of another release staged).
 */
export function runningPinProblem(running: RunningPin, paths: InstancePaths): string | null {
	const file = dropinPath('dedalo-ts@.service', paths.instance);
	if (running.dropin.kind === 'unreadable') {
		return `${file} names no runtime the installer can read (exactly one ExecStart=/opt/dedalo/bun/<x.y.z>/bun run src/server.ts line, after the empty ExecStart= reset) — put that line back with the runtime the instance runs (bun_runtime.md › Point the unit at it), then run this again; nothing was written`;
	}
	if (running.pin === running.registry || running.pin === running.tree) return null;
	return `${file} runs Bun ${running.pin}, which is neither the pin the host registry records (${running.registry ?? 'none'}, ${paths.registry}) nor the pin of the release rendered here (${running.tree}, its .bun-version) — a runtime move not finished (bun_runtime.md): apply the code update whose release pins ${running.pin}, then re-render from THAT release's archive; or point the drop-in back at ${running.tree}. Nothing was written`;
}

/**
 * A re-render never writes an ExecStart that cannot execute (RCY-119): the
 * binary of the pin it renders must be there — a drop-in naming a runtime the
 * operator removed, or a registry/tree pin never installed on this host, is
 * refused before anything is written (a 203/EXEC restart loop otherwise).
 */
export function assertRuntimeInstalled(ctx: HostPlanCtx, fs: HostFs): void {
	if (fs.exists(ctx.paths.bun)) return;
	hostRefuse(
		'install.state_conflict',
		`the runtime the re-rendered ExecStart names is not installed (${ctx.paths.bun}) — install Bun ${bunPinOfPaths(ctx.paths)} there (bun_runtime.md › Install it beside the old one) or point ${dropinPath('dedalo-ts@.service', ctx.paths.instance)} at an installed pin, then run this again; nothing was written`,
	);
}

/** A recorded instance's plan context and the running pin it was rendered with. */
function recordedContextAndPin(
	instance: string,
	deps: RecordedInstanceDeps,
): { ctx: HostPlanCtx; running: RunningPin } {
	const source = deps.source ?? sourceTreeRoot();
	const { plan, facts, os } = recordedPlanAndFacts(instance, deps.readRecord);
	const answers = normalizeInstallAnswers(plan.answers as Record<string, unknown>).answers;
	const tree = bunPinOf(source);
	const registry = ownEntry(deps.fs, pathsFor(answers, tree, facts))?.bun_pin ?? null;
	const running = runningPin(serverDropinPin(deps.fs, answers.instance), registry, tree);
	const ctx: HostPlanCtx = {
		plan,
		answers,
		facts,
		row: osRowById(os) ?? (OS_ROWS[0] as (typeof OS_ROWS)[number]),
		paths: pathsFor(answers, running.pin, facts),
		source,
	};
	return { ctx, running };
}

/**
 * The plan context of a recorded instance FOR ITS RE-RENDER — the executor's own
 * derivation (host_executor.ts planContext) with the pin the instance RUNS. Refuses,
 * before anything is written, a pin the re-render must not write (runningPinProblem);
 * the re-render also asserts that pin's binary is installed (assertRuntimeInstalled).
 */
export function recordedPlanContext(instance: string, deps: RecordedInstanceDeps): HostPlanCtx {
	const { ctx, running } = recordedContextAndPin(instance, deps);
	const problem = runningPinProblem(running, ctx.paths);
	if (problem !== null) hostRefuse('install.state_conflict', problem);
	return ctx;
}

/**
 * The same plan context for JUDGING another instance (units.ts, the sibling law):
 * the same running pin, never refused — a sibling's runtime is its own re-render's
 * question, and a sibling check must never throw out of this instance's refresh.
 */
export function recordedSiblingContext(instance: string, deps: RecordedInstanceDeps): HostPlanCtx {
	return recordedContextAndPin(instance, deps).ctx;
}

/**
 * After a re-render: the host registry records the pin the instance runs (the
 * shared-runtime refcount an --abort of another instance counts before removing
 * `/opt/dedalo/bun/<pin>/`). Called by the re-render once its files are written.
 * No entry, nothing written: an entry is the install's to create (a fresh one
 * here would claim no template and hide the instance from the sibling law).
 */
export function recordRunningPin(fs: HostFs, paths: InstancePaths): void {
	if (ownEntry(fs, paths) === null) return;
	updateEntry(fs, paths, { bun_pin: bunPinOfPaths(paths) });
}

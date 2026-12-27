/**
 * THE SHARED LIMIT OF ONE MUSEUM'S AGENT RUNS — two nested systemd slices, their names, what
 * they allow, and the check that PID 1 loaded them.
 *
 * WHY. Every agent unit carries its own caps (`AGENT_RUN_CAPS`), and nothing capped their SUM: a
 * museum with several sites could run several builds and turns at once and take the whole server,
 * the database and the engine with it (RDA-860). A slice is the kernel's own answer: every run of
 * the museum is inside it, whatever door it came through, and the limits hold for all together.
 * The DAEMON stays outside: it must be able to stop a run while the runs are at their limit.
 *
 * WHICH RUNS. All three doors. A turn and a build are what fill the machine, and a git command
 * runs agent-written filters at the same per-run caps, so a git door left outside would be the way
 * round the limit.
 *
 * TWO SLICES, because the limit is "room for so many runs, AND never more than a share of this
 * machine", and one unit can state only one MemoryMax=. The kernel applies the smaller of the two:
 *
 *   `<museum>.slice`       MemoryMax=50%, MemorySwapMax=0, CPUWeight=50 — the share of the MACHINE
 *   `<museum>-runs.slice`  MemoryMax=6G, CPUQuota=600%   — the ROOM: 2 builds and 1 turn at their caps
 *
 *   - MEMORY 50%. It decides below 12 GB of memory; above, the room does. A percentage, because
 *     PID 1 works it out from the machine it runs on: no file has to be rendered again when memory
 *     is added.
 *   - SWAP 0. MemoryMax= does not count swap: runs at their limit would go on into the server's
 *     swap and fill it. On the outer slice, so it holds for everything inside.
 *   - CPU. CPUQuota= counts cores, not a share of them, so it says nothing on a machine with six
 *     cores or fewer. CPUWeight=50 does: when the server is busy, `system.slice` (100, where the
 *     database and the engine are) gets twice what this museum's runs get; idle, they may use it.
 *
 * PER MUSEUM, NOT PER HOST (owner's decision: no slice above these). The share is each museum's own:
 * on a host with ONE museum the other half stays for the database, the engine and the web server;
 * two busy museums may together hold all the memory, and weigh as much as `system.slice`. The
 * operator sizes such a host (docs/administration/site_builder.md).
 *
 * THE NAMES. A dash in a slice name is a LEVEL: `a-b.slice` is inside `a.slice`. An instance name
 * may hold dashes, so spelled raw, museum `ab-runs` would be inside museum `ab`. Every dash
 * becomes `_`, which the instance grammar excludes: two museums never share a name and never nest,
 * and the one dash left is ours — it is what puts `-runs` inside its museum's slice.
 *
 * BUILTINS ONLY: the renderer (zero-dep) and the daemon import it.
 */

import { agentIdentityName } from './agent_identity';

/** Builds of one museum running at once; a further one waits (`build/build_queue.ts`). */
export const MAX_RUNNING_BUILDS = 2;

/** The room the runs share: every running build, and one agent turn, each at its own caps. */
const ROOM_RUNS = MAX_RUNNING_BUILDS + 1;

/** The most of the machine's memory one museum's runs may hold. See the header. */
const MACHINE_MEMORY = '50%';

/** The swap one museum's runs may use: none. See the header. */
const MACHINE_SWAP = '0';

/** The runs' CPU weight beside `system.slice` (systemd's default is 100). See the header. */
const MACHINE_CPU_WEIGHT = 50;

const SLICE_STEM = 'dedalo_site_agents_';

export interface AgentSliceNames {
	/** The museum's share of the machine. */
	readonly machine: string;
	/** Inside it: the room for its runs. The `Slice=` of every agent unit. */
	readonly runs: string;
}

export function agentSliceNames(instance: string): AgentSliceNames {
	agentIdentityName(instance, 1); // the one instance grammar: it throws on anything else
	const stem = `${SLICE_STEM}${instance.replaceAll('-', '_')}`;
	return Object.freeze({ machine: `${stem}.slice`, runs: `${stem}-runs.slice` });
}

/** The per-run caps the room is computed from. */
export interface RunCaps {
	readonly memoryMax: string;
	readonly cpuQuota: string;
}

/** `ROOM_RUNS` times a cap (`2G` → `6G`, `200%` → `600%`): one number, one unit. */
function roomFor(cap: string): string {
	const match = /^(\d+)([KMGT%]?)$/.exec(cap);
	if (!match)
		throw new Error(
			`agent_slice: '${cap}' is not a per-run cap this can add up. Nothing was rendered.`,
		);
	return `${Number(match[1]) * ROOM_RUNS}${match[2]}`;
}

/** One slice that has runs in it (or had, and still stands): what PID 1 loaded, what the kernel holds. */
export interface LiveSlice {
	readonly name: string;
	/** `systemctl show -p MemoryMax`: bytes, or `infinity`. */
	readonly loaded: string;
	/** The cgroup's `memory.max`: bytes, or `max`. */
	readonly kernel: string;
}

/** The largest page size there is: the kernel rounds a limit down to whole pages. */
const LARGEST_PAGE = 65_536;

/**
 * Does the kernel hold the memory limit PID 1 has loaded? After a `daemon-reload` it may not: PID 1
 * writes a changed limit into a STANDING slice only when it next starts something in it (RC1, F8).
 */
export function kernelHolds(slice: LiveSlice): boolean {
	if (slice.loaded === 'infinity') return slice.kernel === 'max';
	const missing = Number(slice.loaded) - Number(slice.kernel);
	return missing >= 0 && missing < LARGEST_PAGE;
}

/** The `[Slice]` directives of both units, for these per-run caps. */
export function agentSliceDirectives(caps: RunCaps): {
	readonly machine: readonly string[];
	readonly runs: readonly string[];
} {
	return {
		machine: [
			`MemoryMax=${MACHINE_MEMORY}`,
			`MemorySwapMax=${MACHINE_SWAP}`,
			`CPUWeight=${MACHINE_CPU_WEIGHT}`,
		],
		runs: [`MemoryMax=${roomFor(caps.memoryMax)}`, `CPUQuota=${roomFor(caps.cpuQuota)}`],
	};
}

/** What `systemctl show` must answer, already in the comparator's units. */
export interface LoadedSlices {
	readonly machine: {
		readonly memoryMax: string | undefined;
		readonly memorySwapMax: string | undefined;
		readonly cpuWeight: string | undefined;
	};
	readonly runs: { readonly memoryBytes: string | undefined; readonly cpuMicros: number | null };
}

/** A cap that adds up, in bytes / in CPU microseconds per second. */
export interface ExpectedRoom {
	readonly memoryBytes: number;
	readonly cpuMicros: number;
}

export function expectedRoom(perRunBytes: number, perRunCpuMicros: number): ExpectedRoom {
	return { memoryBytes: perRunBytes * ROOM_RUNS, cpuMicros: perRunCpuMicros * ROOM_RUNS };
}

/**
 * Is the shared limit in force as rendered? The property that is not, and why, or null.
 *
 * PID 1 answers for a slice it has NO FILE for, with no limit in it (`infinity`): that is how a
 * host whose `provision apply` predates the slices reads, and it is refused, never run unlimited.
 * The machine's share is held to "a limit", not to a number: PID 1 works the percentage out from
 * its own reading of the machine, and a container's may differ from this process's.
 */
export function agentSliceMismatch(
	names: AgentSliceNames,
	loaded: LoadedSlices,
	room: ExpectedRoom,
): { property: string; detail: string } | null {
	const checks: readonly (readonly [boolean, string, string])[] = [
		[
			/^\d+$/.test(loaded.machine.memoryMax ?? ''),
			`${names.machine} MemoryMax`,
			`loaded '${loaded.machine.memoryMax ?? '(absent)'}', expected ${MACHINE_MEMORY} of the machine's memory`,
		],
		[
			loaded.machine.memorySwapMax === MACHINE_SWAP,
			`${names.machine} MemorySwapMax`,
			`loaded '${loaded.machine.memorySwapMax ?? '(absent)'}', expected ${MACHINE_SWAP}`,
		],
		[
			loaded.machine.cpuWeight === String(MACHINE_CPU_WEIGHT),
			`${names.machine} CPUWeight`,
			`loaded '${loaded.machine.cpuWeight ?? '(absent)'}', expected ${MACHINE_CPU_WEIGHT}`,
		],
		[
			loaded.runs.memoryBytes === String(room.memoryBytes),
			`${names.runs} MemoryMax`,
			`loaded '${loaded.runs.memoryBytes ?? '(absent)'}', expected ${room.memoryBytes} bytes`,
		],
		[
			loaded.runs.cpuMicros === room.cpuMicros,
			`${names.runs} CPUQuota`,
			`loaded ${loaded.runs.cpuMicros ?? 'none'} µs per second, expected ${room.cpuMicros}`,
		],
	];
	const failed = checks.find(([holds]) => !holds);
	return failed ? { property: failed[1], detail: failed[2] } : null;
}

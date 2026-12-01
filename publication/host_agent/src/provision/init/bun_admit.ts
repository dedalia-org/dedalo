/**
 * THE BUN BEING INSTALLED, ADMITTED BEFORE IT RUNS (C8 campaign 2026-11-30, S4 F1: RHEL 10.2,
 * fapolicyd running with its defaults). `bun.install` runs two programs nothing else has admitted
 * yet: the Bun it extracts (`<INIT_BASE>/<i>/bun_extract/bun --version`) and the same bytes once
 * written at bun_bin (`<dirname(bun_bin)>/bun --version`). fapolicyd's 90-deny-execute denied both
 * (exit 127, which init then blamed on glibc): install.sh's rule names only the staged Bun's
 * directory, and the instance's own rule file — the one that admits dirname(bun_bin) for good — is
 * written by `provision apply`, LATER in the same run.
 *
 * So, while fapolicyd runs, the guided install's own rule file (40-dedalo-pubhost-init-<i>.rules,
 * fapolicyd_instance.ts installRunFapolicydRules) is rewritten BEFORE the first of those runs, and
 * fapolicyd made to READ it before the program starts — by the RELOAD (C11 S4 F1, beta9 ruling:
 * the restart stopped the daemon for up to 0.8 s, the host unenforced, on every install run):
 * `fagenrules --load` signals the same daemon, which rereads LATER, so the outcome is probed — the
 * extracted Bun's `--version` runs — every ADMIT_PROBE_MS, ADMIT_PROBES times. Only a load that
 * fails or does not finish, or an outcome that never shows, falls back to `systemctl try-restart
 * fapolicyd` (synchronous: Type=notify), said in a line with why — install.sh's fapolicyd_load,
 * the same door, and bounded as it is (beta9 review of 8baab869cf #1/#6): the load and every probe
 * stop at FAPOLICYD_PROBE_TIMEOUT_MS (install.sh's PROBE_S); a probe stopped by it ends the
 * probing — NOT confirmed, BunInstallFailed, and NO restart (a wedged daemon is never restarted
 * by a guess: install.sh's status 3). A probe is read by fapolicyd's denial signature (exit
 * 126/127, bun_install.ts fapolicydDenial): any other exit means the program RAN — fapolicyd let
 * it — and what failed is the Bun's, said by the version check that follows, never a reason to
 * restart. A Bun root may not run (root_program.ts) is refused before anything is written.
 * The rule file and the probe set:
 *   - the CLOSED directories (judgeClosedRuntimeDir: root's alone all the way up, 0700): the staged
 *     Bun's when it is there (this process may be that Bun: its line is kept), and the extract
 *     directory — run, and open every file, as install.sh's line already gives the stage;
 *   - dirname(bun_bin), RUN ONLY (judgeRuntimeDir, levels init creates itself allowed; and holding
 *     nothing but the Bun, fapolicyd_instance.ts runtimeStrangers — the same two laws the
 *     instance's rule file holds that directory to, so a directory refused here would be refused
 *     there too).
 * Nothing is written when fapolicyd is not running. The file goes when the run ends (run.ts
 * withdrawInstallerRules, every way out), and the instance's file admits bun_bin from then on.
 *
 * I/O only through the injected ports. No spawn, no fs in this file.
 */
import { dirname } from 'node:path';
import { type ExecResult, FAPOLICYD_PROBE_TIMEOUT_MS, TIMED_OUT_CODE } from '../exec_contract';
import { installRunFapolicydRules, runtimeStrangers } from '../fapolicyd_instance';
import type { FapolicydRules, RootOnlyRuntime, RuntimeLstat } from '../fapolicyd_rules';
import {
	fapolicydRulesPath,
	isOurFapolicydRules,
	judgeClosedRuntimeDir,
	judgeRuntimeDir,
	renderFapolicydRules,
} from '../fapolicyd_rules';
import { rootProgramProblem } from '../root_program';
import { BunInstallFailed, BunInstallRefused } from './bun_install';
import { STAGE_DIR_NAME } from './constants';
import type { InitIo } from './types';

export interface BunAdmitPorts {
	readonly instance: string;
	/** `<INIT_BASE>/<instance>`: the stage lies under it. */
	readonly initDir: string;
	readonly lstat: RuntimeLstat;
	/** The names in one directory; null when it could not be listed. */
	readonly list: (dir: string) => readonly string[] | null;
	readonly io: Pick<InitIo, 'readOperatorFile' | 'writeBytesAtomic'>;
	/** `fagenrules --load` bounded (exec_contract.ts FapolicydExec.fapolicydRulesLoadBounded): the reload, tried first. */
	readonly load: () => ExecResult;
	/** The outcome probe: `<bin> --version`, bounded (InitExec.bunVersionProbe; 124 = it did not answer in time). */
	readonly probe: (bin: string) => ExecResult;
	/** Sleeps `ms` between probes (the daemon answers the reload's signal asynchronously). */
	readonly wait: (ms: number) => void;
	/** `systemctl try-restart fapolicyd.service` (exec_contract.ts FapolicydExec.fapolicydRestart): the fallback only. */
	readonly restart: () => ExecResult;
	/** What is told to the operator. */
	readonly say: (line: string) => void;
}

const RULES_MODE = 0o644;
/** The reload's outcome probe: every ADMIT_PROBE_MS, at most ADMIT_PROBES times (5 s, as install.sh's fapolicyd_load). */
export const ADMIT_PROBES = 20;
export const ADMIT_PROBE_MS = 250;
/** A program fapolicyd denied could not be started: these exits (bun_install.ts fapolicydDenial, exec.ts's spawn error). */
const DENIED_CODES: readonly number[] = [126, 127];
const PROBE_S = FAPOLICYD_PROBE_TIMEOUT_MS / 1000;

/** The closed directory, or the refusal naming why no rule may let its programs open every file. */
function closed(dir: string, lstat: RuntimeLstat): RootOnlyRuntime {
	const verdict = judgeClosedRuntimeDir(dir, lstat);
	if (!verdict.ok)
		throw new BunInstallRefused(
			`bun: fapolicyd is running and no rule may let the Bun under ${dir} run: ${verdict.reason}; bun_bin unchanged`,
		);
	return verdict.runtime;
}

/** dirname(bun_bin) as an execute-only runtime, or the refusal (the instance's rule file would refuse it too). */
function installedDir(target: string, ports: BunAdmitPorts): RootOnlyRuntime {
	const dir = dirname(target);
	const verdict = judgeRuntimeDir(dir, ports.lstat, { absent: 'root_creates' });
	const refuse = (why: string): never => {
		throw new BunInstallRefused(
			`bun: fapolicyd is running and no rule may let '${target}' run: ${why}. A rule lets every account run any program under the directory it names; nothing was changed`,
		);
	};
	if (!verdict.ok) return refuse(verdict.reason);
	const names = ports.lstat(dir) === null ? [] : ports.list(dir);
	if (names === null) return refuse(`${dir} could not be listed (what else it holds is unknown)`);
	const strangers = runtimeStrangers(target, names);
	if (strangers.length > 0)
		return refuse(
			`${dir} also holds ${strangers
				.slice(0, 5)
				.map((name) => JSON.stringify(name).slice(1, -1))
				.join(', ')}`,
		);
	return verdict.runtime;
}

/**
 * admitBunInstall(extract, target, ports): the rule file rewritten (when its bytes differ) and
 * read by fapolicyd — reloaded, the restart only as the fallback. Throws BunInstallRefused (a
 * directory no rule may name; a file of that name that is not Dédalo's) or BunInstallFailed
 * (neither the reload nor the restart made fapolicyd read it). Returns the file's path.
 */
export function admitBunInstall(extract: string, target: string, ports: BunAdmitPorts): string {
	const bin = `${extract}/bun`;
	const unsafe = rootProgramProblem(bin, ports.lstat);
	if (unsafe !== null)
		throw new BunInstallRefused(
			`bun: '${bin}' was not run (root runs only a program that is root's alone): ${unsafe}; bun_bin unchanged`,
		);
	const stage = `${ports.initDir}/${STAGE_DIR_NAME}/bun`;
	const runtimes = [
		...(ports.lstat(stage) === null ? [] : [closed(stage, ports.lstat)]),
		closed(extract, ports.lstat),
	];
	const rules = installRunFapolicydRules(ports.instance, runtimes, [installedDir(target, ports)]);
	const path = writeOurs(rules, ports);
	const how = `the Bun being installed may run from ${extract} and ${dirname(target)}, by directory: no trust entry`;
	const why = reloaded(bin, path, ports);
	if (why === null) {
		ports.say(
			`fapolicyd is running: wrote ${path} (${how}) and had fapolicyd read it without a restart (fagenrules --load); it goes when this run ends — the instance's own rule file admits ${target} from then on`,
		);
		return path;
	}
	ports.say(
		`bun: ${why}: RESTARTING fapolicyd instead to read ${path} (it stops and starts: while it is down, nothing on this host is checked)`,
	);
	const restarted = ports.restart();
	if (restarted.code === TIMED_OUT_CODE) {
		throw new BunInstallFailed(
			`bun: fapolicyd's restart to read ${path} did not finish (whether it read the file is NOT confirmed): the Bun being installed is not run on a guess — read why: systemctl status fapolicyd; journalctl -u fapolicyd; bun_bin unchanged`,
		);
	}
	if (restarted.code !== 0) {
		throw new BunInstallFailed(
			`bun: fapolicyd did not restart to read ${path} (exit ${restarted.code}): the Bun being installed cannot run until it does — read why: systemctl status fapolicyd; fagenrules --check; bun_bin unchanged`,
		);
	}
	ports.say(
		`fapolicyd is running: wrote ${path} (${how}) and RESTARTED fapolicyd to read it (fagenrules --load did not make it); it goes when this run ends — the instance's own rule file admits ${target} from then on`,
	);
	return path;
}

/**
 * The reload, probed until `bin` is no longer denied: null when it ran; else why the reload did not
 * show (the fallback's line). A probe that does not answer in time throws: NOT confirmed, no restart.
 */
function reloaded(bin: string, path: string, ports: BunAdmitPorts): string | null {
	const loaded = ports.load();
	if (loaded.code === TIMED_OUT_CODE) return `fagenrules --load did not finish within ${PROBE_S} s`;
	if (loaded.code !== 0) return `fagenrules --load failed (exit ${loaded.code})`;
	for (let probe = 0; probe < ADMIT_PROBES; probe++) {
		ports.wait(ADMIT_PROBE_MS);
		const ran = ports.probe(bin);
		if (ran.code === TIMED_OUT_CODE) {
			throw new BunInstallFailed(
				`bun: wrote ${path} and told fapolicyd to read it (fagenrules --load), but whether it lets ${bin} run is NOT confirmed: its --version did not answer within ${PROBE_S} s — fapolicyd was NOT restarted (a daemon that does not answer is not restarted on a guess); read why: systemctl status fapolicyd; ausearch -m fanotify -ts recent; bun_bin unchanged`,
			);
		}
		// it ran (any exit but the denial's): fapolicyd let it — a failure of its own is the version check's to say
		if (!DENIED_CODES.includes(ran.code)) return null;
	}
	return `fapolicyd did not show it read ${path} within ${(ADMIT_PROBES * ADMIT_PROBE_MS) / 1000} s of fagenrules --load (${bin} is still denied)`;
}

/** The rule file written when its bytes differ — never over a file of that name that is not Dédalo's. Returns its path. */
function writeOurs(rules: FapolicydRules, ports: BunAdmitPorts): string {
	const path = fapolicydRulesPath(rules.name);
	const text = renderFapolicydRules(rules);
	if (ourPresentText(path, rules.name, ports) !== text)
		ports.io.writeBytesAtomic(path, new TextEncoder().encode(text), RULES_MODE, 0, 0);
	return path;
}

/**
 * The text of Dédalo's rule file at `path`, null when absent; BunInstallRefused for anything else
 * there. The type first: a link or a directory is never read (the read door would throw a bare
 * error, not this refusal).
 */
function ourPresentText(path: string, name: string, ports: BunAdmitPorts): string | null {
	const present = ports.lstat(path);
	if (present === null) return null;
	const before =
		present.type === 'file'
			? new TextDecoder().decode(ports.io.readOperatorFile(path).bytes)
			: null;
	if (before !== null && isOurFapolicydRules(before, name)) return before;
	throw new BunInstallRefused(
		`bun: ${path} is not Dédalo's (${before === null ? `it is not a regular file: ${present.type}` : `its first line is not '# dedalo-fapolicyd-rules: ${name}'`}): left as it is, and the Bun cannot be let run — rename yours, then run init again; bun_bin unchanged`,
	);
}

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
 * fapolicyd restarted so it has READ it when the program starts (a `fagenrules --load` only
 * signals the daemon):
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
import type { ExecResult } from '../exec_contract';
import { installRunFapolicydRules, runtimeStrangers } from '../fapolicyd_instance';
import type { FapolicydRules, RootOnlyRuntime, RuntimeLstat } from '../fapolicyd_rules';
import {
	fapolicydRulesPath,
	isOurFapolicydRules,
	judgeClosedRuntimeDir,
	judgeRuntimeDir,
	renderFapolicydRules,
} from '../fapolicyd_rules';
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
	/** `systemctl try-restart fapolicyd.service` (exec_contract.ts FapolicydExec.fapolicydRestart). */
	readonly restart: () => ExecResult;
	/** What is told to the operator. */
	readonly say: (line: string) => void;
}

const RULES_MODE = 0o644;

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
 * read by fapolicyd. Throws BunInstallRefused (a directory no rule may name; a file of that name
 * that is not Dédalo's) or BunInstallFailed (fapolicyd did not restart). Returns the file's path.
 */
export function admitBunInstall(extract: string, target: string, ports: BunAdmitPorts): string {
	const stage = `${ports.initDir}/${STAGE_DIR_NAME}/bun`;
	const runtimes = [
		...(ports.lstat(stage) === null ? [] : [closed(stage, ports.lstat)]),
		closed(extract, ports.lstat),
	];
	const rules = installRunFapolicydRules(ports.instance, runtimes, [installedDir(target, ports)]);
	const path = writeOurs(rules, ports);
	const restarted = ports.restart();
	if (restarted.code !== 0) {
		throw new BunInstallFailed(
			`bun: fapolicyd did not restart to read ${path} (exit ${restarted.code}): the Bun being installed cannot run until it does — read why: systemctl status fapolicyd; fagenrules --check; bun_bin unchanged`,
		);
	}
	ports.say(
		`fapolicyd is running: wrote ${path} (the Bun being installed may run from ${extract} and ${dirname(target)}, by directory: no trust entry) and restarted fapolicyd to read it; it goes when this run ends — the instance's own rule file admits ${target} from then on`,
	);
	return path;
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

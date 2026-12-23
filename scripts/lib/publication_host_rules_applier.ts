/**
 * THE RULES APPLIER, AS THE DRILL SCENE RUNS IT — what `provision apply` lays out for
 * `dedalo-pubhost-rules-<instance>.service` (SEC7-008/042/044), under the scene's host base:
 * the closure copy (RULES_APPLIER_FILES, so a file missing from the closure fails here too), an
 * empty bunfig, config.json in plan.ts's shape, and the unit's own ExecStart.
 *
 * The oneshot is REAL: runRulesApply reads the agent's staged candidate and nonce, re-validates,
 * locks, swaps, configtests, reloads, polls and writes result.json. It cannot run as root (the
 * CI job is a bare uid 1001), so ONE file differs from production — the entry, renderDriver —
 * and only in what needs uid 0 or the host's own web server, each named there.
 *
 * Config-free: no engine module is imported.
 */

import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
	type AgentLayout,
	RULES_UNIT_PREFIX,
} from '../../publication/host_agent/src/provision/layout.ts';
import { rulesApplyUnitBody } from '../../publication/host_agent/src/provision/render/rules_apply_unit.ts';
import {
	RULES_APPLIER_BUN,
	RULES_APPLIER_BUNFIG,
	RULES_APPLIER_CONFIG_FILE,
	RULES_APPLIER_ENTRY,
	RULES_APPLIER_FILES,
} from '../../publication/host_agent/src/provision/rules_applier.ts';

export interface RulesApplierInput {
	/** publication/host_agent: the closure is copied from here. */
	readonly agentDir: string;
	readonly instance: string;
	readonly server: 'apache' | 'nginx';
	readonly webUnit: string;
	readonly configtestBin: string;
	readonly mediaRoot: string;
	readonly stateRules: string;
	readonly stateRulesStaging: string;
	/** `<HOST_BASE>/rules_applier` and `<HOST_BASE>/locks`. */
	readonly applierBase: string;
	readonly locksDir: string;
	/** Absolute binary the applier names → the stand-in run in its place. */
	readonly standIns: Readonly<Record<string, string>>;
}

/** What `systemctl start <unit>` runs: the unit's WorkingDirectory and ExecStart argv. */
export interface RulesApplierUnit {
	readonly unit: string;
	readonly cwd: string;
	readonly argv: readonly string[];
}

/**
 * config.json as plan.ts planRulesApplier writes it for a host without a media backend; the kit's
 * gate holds its keys and values to a real plan and to the applier's isValidConfig.
 */
export function rulesApplierConfig(input: RulesApplierInput): Readonly<Record<string, unknown>> {
	return {
		v: 1,
		instance: input.instance,
		server: input.server,
		webUnit: input.webUnit,
		configtestBin: input.configtestBin,
		mediaRoot: input.mediaRoot,
		agentUid: process.getuid?.() ?? 0,
		liveDir: input.stateRules,
		resultDir: input.stateRules,
		stagingDir: input.stateRulesStaging,
		locksDir: input.locksDir,
		backendConfig: null,
		backendUid: null,
		backendGid: null,
		backendGroupGid: null,
		fileMode: 0o644,
	};
}

/**
 * The entry: rules_apply_main.ts's own main block, with three drill seams —
 *   - config.json, web.lock and the live include belong to the drill's uid, not to root (main demands uid 0);
 *   - the closed executor (rulesApplierExec, unmodified: its argv is what is under test) spawns
 *     the mapped stand-in where the host's binary would act on the host's own web server;
 *   - nothing else: a refusal, a failed configtest and the exit code are the applier's.
 */
function renderDriver(dir: string, standIns: Readonly<Record<string, string>>): string {
	const src = (...path: string[]) => JSON.stringify(join(dir, 'src', ...path));
	return `// DRILL ENTRY for the root oneshot — rendered by scripts/lib/publication_host_rules_applier.ts.
import { readFileSync } from 'node:fs';
import { rulesApplierExec } from ${src('exec.ts')};
import { flockIo } from ${src('provision', 'flock.ts')};
import { exitCodeOf, isValidConfig, runRulesApply } from ${src('rules', 'rules_apply_main.ts')};
const cfg = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--config') + 1], 'utf8'));
if (!isValidConfig(cfg)) {
	console.error('[rules-apply] invalid config: schema check failed');
	process.exit(2);
}
const uid = process.getuid?.() ?? 0;
const real = flockIo();
const lockIo = { ...real, openLockFile: (path, spec) => real.openLockFile(path, { ...spec, uid }) };
const standIns = ${JSON.stringify(standIns)};
const spawner = {
	run: async ([bin, ...args], { env, timeoutMs }) => {
		const p = Bun.spawnSync([standIns[bin] ?? bin, ...args], { env, timeout: timeoutMs, stdout: 'pipe', stderr: 'pipe' });
		return { code: p.exitCode ?? -1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
	},
};
const exec = rulesApplierExec({ ...cfg, webUnit: \`\${cfg.webUnit}.service\` }, spawner);
const result = await runRulesApply({
	config: cfg,
	lockIo,
	exec,
	rootUid: uid,
	now: () => new Date(),
	log: (line) => console.error(line),
});
process.exit(exitCodeOf(result));
`;
}

/** The rendered unit's ExecStart, its entry replaced by the drill's. */
function execStartArgv(layout: Partial<AgentLayout>, entry: string, driver: string): string[] {
	const body = rulesApplyUnitBody(layout as AgentLayout);
	const line = /^ExecStart=(.+)$/m.exec(body)?.[1];
	const argv = line?.split(' ') ?? [];
	if (!argv.includes(entry)) throw new Error(`the rules unit does not start ${entry}: ${line}`);
	return argv.map((arg) => (arg === entry ? driver : arg));
}

/** Lay the applier out under `<applierBase>/<instance>` and return what its unit starts. */
export function plantRulesApplier(input: RulesApplierInput): RulesApplierUnit {
	const root = join(input.applierBase, input.instance);
	const dir = join(root, 'current');
	for (const file of RULES_APPLIER_FILES) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		copyFileSync(join(input.agentDir, file), join(dir, file));
	}
	symlinkSync(process.execPath, join(dir, RULES_APPLIER_BUN));
	writeFileSync(join(dir, RULES_APPLIER_BUNFIG), '');
	const driver = join(dir, 'drill_entry.ts');
	writeFileSync(driver, renderDriver(dir, input.standIns));
	writeFileSync(
		join(root, RULES_APPLIER_CONFIG_FILE),
		`${JSON.stringify(rulesApplierConfig(input), null, 2)}\n`,
		{ mode: 0o644 },
	);
	const unit = `${RULES_UNIT_PREFIX}${input.instance}`;
	const layout: Partial<AgentLayout> = {
		instance: input.instance,
		rulesApplierRoot: root,
		rulesApplierDir: dir,
		rulesUnitName: unit,
		agentWeb: { unit: input.webUnit } as AgentLayout['agentWeb'],
	};
	return {
		unit: `${unit}.service`,
		cwd: dir,
		argv: execStartArgv(layout, join(dir, RULES_APPLIER_ENTRY), driver),
	};
}

/**
 * `bun --preload` of the agent — what a NODE_ENV=test agent in the CI image lacks, and no more:
 *   - rules.apply on its PRODUCTION path (stage + startRulesApply), where apply.ts would
 *     otherwise apply in process: its own test door;
 *   - the v2 unit's account. exec.ts resolves the unit's User= (a NAME: layout.ts
 *     UNIX_NAME_PATTERN) with /usr/bin/id, and the job's bare uid 1001 has no passwd entry to
 *     name: `id -u <v2Account>` runs as `id -u`, the drill's own uid, which the stand-in starts
 *     v2 as. The proof itself (that uid against the real socket and its directories) is untouched.
 * A NODE_ENV=production boot (the refusal row) is left exactly as it is.
 */
export function renderAgentPreload(agentDir: string, v2Account: string): string {
	const src = (...path: string[]) => JSON.stringify(join(agentDir, 'src', ...path));
	return `// DRILL PRELOAD — rendered by scripts/lib/publication_host_rules_applier.ts.
import { config } from ${src('config.ts')};
import { ID_BIN } from ${src('exec.ts')};
import { rulesDeps, setRulesDepsForTests } from ${src('rules', 'apply.ts')};
if (config.NODE_ENV === 'test') {
	setRulesDepsForTests({ ...rulesDeps(), useOneshot: true });
	const lookup = [ID_BIN, '-u', ${JSON.stringify(v2Account)}].join(' ');
	const spawn = Bun.spawn;
	Bun.spawn = (argv, ...rest) =>
		spawn(Array.isArray(argv) && argv.join(' ') === lookup ? [ID_BIN, '-u'] : argv, ...rest);
}
`;
}

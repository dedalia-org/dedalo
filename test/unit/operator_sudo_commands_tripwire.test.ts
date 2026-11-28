/**
 * OPERATOR `sudo` COMMANDS NEVER RUN THE INSTANCE'S OWN FILES AS ROOT (RCD-04,
 * owner ruling 2026-11-28 option 1).
 *
 * The instance dir (`<install_dir>`, the tree inside it) is the SERVICE USER's
 * to write. Every `sudo …` the engine or the installer tells an operator to run
 * as root must resolve OUTSIDE it — or a code execution as `ded_<i>` (an engine
 * RCE, a compromised tool) edits the named file and waits for the operator to
 * run it (the old `sudo <bun> run <tree>/scripts/ops/host_units_refresh.ts`).
 * The units re-render is the installer's verb, run from a sha-verified,
 * root-owned staged release (src/config/units_refresh_command.ts).
 *
 * MEASURED, NOT SPELLED: the commands are COLLECTED from the real emitters —
 *   (a) a whole production install on a scratch host (transcript, told,
 *       show-once lines, every file it wrote: the writable-roots manifest);
 *   (b) the root units refresh with a stale sibling (its `next`, the blockers'
 *       command and remedy — the sibling law);
 *   (c) the update run's host_units post-verify for every state that names the
 *       re-render, over a REAL tree inside a scratch install folder, the manifest
 *       carrying an OLD in-tree `refresh` (what hosts rendered before RCD-04 hold);
 *   (d) the engine's boot refusal for every manifest failure that names it, and
 *       the verb's own refusal;
 *   (e) the operator docs (docs/, engineering/PRODUCTION.md, engineering/TRIPWIRES.md)
 *       and (g) every shipped deploy/ file + install.sh.
 * Each `sudo` command is cut out of the text (`\` continuations joined); an
 * absolute operand must lie outside every instance dir of the scene, and a
 * RELATIVE one is an offence whatever `cd` precedes it (rule A: no directory is
 * tracked, so none can be mis-tracked); a command run as another user (`sudo -u
 * <user>`) is not root's. Every emitter that offers a
 * re-render names THE VERB, and an offered command IS the verb.
 * (f) Completeness: the files whose text holds a `sudo ` are exactly the
 * enrolled emitters above plus named exemptions (each with why it cannot name
 * an instance file) — a new emitter fails here until enrolled.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, normalize, relative } from 'node:path';
import { notFinishedSentence, notInstalledSentence } from '../../src/config/install_state.ts';
import { BOOTSTRAP_RULE, unitsRefreshCommand } from '../../src/config/units_refresh_command.ts';
import {
	type ConfiguredWritablePath,
	pathUnderRoot,
	writableRootsRefusal,
} from '../../src/config/writable_roots.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { PRODUCTION_NOT_ROOT_SENTENCE } from '../../src/core/install/host/host_executor.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { recordedPlanContext } from '../../src/core/install/host/production/instance_record.ts';
import { ROOT_REQUIRED_SENTENCE } from '../../src/core/install/host/production/preflight.ts';
import { REFRESH_UNITS_NOT_ROOT_SENTENCE } from '../../src/core/install/host/production/refresh_units_cli.ts';
import {
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from '../../src/core/install/host/production/refresh_units_verb.ts';
import { refreshInstanceUnits } from '../../src/core/install/host/production/units_refresh.ts';
import { writableRoots } from '../../src/core/install/host/systemd/render.ts';
import {
	productionIdentityDefaults,
	REFRESH_UNITS_ALONE_SENTENCE,
} from '../../src/core/install/install_plan.ts';
import { PRODUCTION_PRIVILEGE_DETAIL } from '../../src/core/install/probes.ts';
import { DONE_TEXT, NOTICE_TEXT } from '../../src/core/install/screen_text.ts';
import type { HostUnitsState } from '../../src/core/update/run/host_units.ts';
import { readHostUnitsState } from '../../src/core/update/run/host_units.ts';
import type { RunJournal } from '../../src/core/update/run/journal.ts';
import { RUN_VERIFY_PREDICATES, type VerifyReads } from '../../src/core/update/run/verify.ts';
import {
	BUN_PIN,
	freshRequest,
	INSTANCE,
	productionPlan,
	REPO_ROOT,
	runHost,
	SCRATCH_DIR,
	scratchFilePaths,
	systemdTemplateNames,
} from '../helpers/install_host_scratch.ts';
import { isText, operatorTexts, sudoEmitterFiles } from '../helpers/operator_text_corpus.ts';
import {
	plantEarlierShipped,
	plantStaleSibling,
	readRecordOver,
	SCENE_VARIANT,
	sceneHost,
} from '../helpers/refresh_units_scene.ts';

const VARIANT = SCENE_VARIANT;
const SIBLING = 'zzother';
const base = mkdtempSync(join(tmpdir(), 'dedalo_operator_sudo_'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** THE VERB, as an offered command must be exactly (any instance name, or the `<i>` placeholder). */
/**
 * THE VERB is judged by its ONE exact spelling (src/config/units_refresh_command.ts),
 * never operand by operand: its `$URL` / `$SHA` are the bootstrap's values, which
 * it verifies (the archive's sha256) before anything runs.
 */
function isTheVerb({ tokens }: { tokens: readonly string[] }): boolean {
	return VERB.test(tokens.join(' '));
}

const VERB =
	/^sudo sh install\.sh --release "\$URL" --release-sha256 "\$SHA" -- --route production --instance (?:[a-z][a-z0-9_]*|<i>) --refresh-units$/;

// ── cutting the commands out of the text ─────────────────────────────────────

/** The tokens of the `sudo …` command `line` starts with (to the end of its clause). */
function cutCommand(line: string): string[] {
	const tokens: string[] = [];
	// a placeholder with a space (`<install folder>`) is one token
	const joined = line.replace(/<[a-z][^<>\n]*>/g, (placeholder) =>
		placeholder.replace(/ /g, '\u00a0'),
	);
	for (const raw of joined.split(/[ \t]+/)) {
		if (
			raw === '—' ||
			raw === '…' ||
			raw === 'then' ||
			raw === '#' ||
			raw.startsWith('(') ||
			CONTROL_OPERATORS.has(raw)
		) {
			break;
		}
		const token = raw.replace(/[`),.;:]+$/, '');
		if (token !== '') tokens.push(token);
		if (token !== raw) break;
	}
	return tokens;
}

/** A shell control operator (a markdown table's `\\|` too): the command ends there, the next one is another command. */
const CONTROL_OPERATORS: ReadonlySet<string> = new Set([
	'|',
	'||',
	'&&',
	'&',
	';',
	'|&',
	';;',
	'\\|',
]);

/** A `sudo` command: its tokens, to the end of the clause it sits in. */
interface SudoCommand {
	tokens: string[];
	/** The line pipes into it (`curl … | sudo sh`): its stdin is another program's output. */
	piped?: boolean;
}

const SUDO_AT = /(?:^|[\s`'"(])sudo\s/g;

/**
 * Every `sudo …` command in `text`. Shell `\` continuations are joined first (a
 * path on the next line is still the command's). NO working directory is tracked
 * (rule A): a relative operand is judged as written, never resolved.
 */
function sudoCommandsIn(text: string): SudoCommand[] {
	const commands: SudoCommand[] = [];
	for (const line of text.replace(/\\\n\s*/g, ' ').split('\n')) {
		for (const m of line.matchAll(SUDO_AT)) {
			const at = (m.index ?? 0) + m[0].indexOf('sudo');
			const before = line.slice(0, at).replace(/[\s`'"(]+$/, '');
			commands.push({
				tokens: cutCommand(line.slice(at)),
				piped: before.endsWith('|') && !before.endsWith('||'),
			});
		}
	}
	return commands;
}

/**
 * A flag, an output redirection (`>/dev/null`, `2>…`), a heredoc or here-string
 * (`<<EOF`, `<<<x`: no file), a URL, a number or mode (`0755`, `80,443/tcp`). An input
 * redirection from a file (`<x`) IS a path root reads, and is judged.
 */
const NOT_A_PATH = /^(?:-|\d*>|<<|[a-z]+:\/\/|\d)/;

/**
 * sudo's own options that take a value (`-u <user>`): the value is no operand. EXACT,
 * each one some corpus command uses (stale = red); an unlisted one FAILS CLOSED — its
 * value is taken for the program and judged as a path.
 */
const SUDO_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-u']);

/** A shell assignment before the program (`sudo BUN_INSTALL=/opt/dedalo bash …`). */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Where the program `sudo` runs sits in `tokens` (after sudo's own options and assignments). */
function programIndex(tokens: readonly string[], used: Set<string> = new Set()): number {
	let at = 1;
	while ((tokens[at] ?? '').startsWith('-') || ASSIGNMENT.test(tokens[at] ?? '')) {
		const option = tokens[at] ?? '';
		if (SUDO_VALUE_OPTIONS.has(option)) used.add(`sudo ${option}`);
		at += SUDO_VALUE_OPTIONS.has(option) ? 2 : 1;
	}
	return at;
}

/** A token as the shell hands it over: quotes and placeholder joins undone. */
function shellWord(token: string): string {
	return token
		.replace(/\u00a0/g, ' ')
		.replace(/\)+$/, '')
		.replace(/["']/g, '');
}

/**
 * What a program's OWN grammar makes a name, never a file (#2, seventh review).
 * - `names`: every bare operand (no `/`) is a name — a unit, a package, an account,
 *   a module; an operand holding a `/` is still a path and judged.
 * - `words`: exactly these bare words are names (a subcommand, a make target, a
 *   script's own argument); any other operand is a path.
 * - `nameOptions`: the value after one of these options is a name (`install -o root`).
 * - `first`: the first non-flag operand is not a path (`grep`/`sed`'s script,
 *   `chown`'s owner).
 * - `cwdOption`: the program resolves its file in the working directory unless this
 *   option names one: a command without it names `.` — relative, so red (rule A).
 */
interface ProgramGrammar {
	names?: true;
	words?: readonly string[];
	nameOptions?: readonly string[];
	first?: true;
	/** The option naming the directory the program resolves its file in (`make -C`, `bun --cwd`): required. */
	cwdOption?: string;
	reason: string;
}

/** Package managers: their bare operands are package names (a local package is named `./x`). */
const PACKAGES = 'package names and subcommands (a local package file is named with a `/`)';
/** Account tools: their bare operands are user and group names. */
const ACCOUNTS = 'user and group names (the account database, not a file)';

/**
 * THE PROGRAM GRAMMARS — EVERY operand of a root command is a path that must pass
 * rule A, except what one of these programs' own grammar makes a name. Each program
 * EXACT, with why; a program or word no root command of the corpus uses is red (stale).
 */
const PROGRAM_GRAMMARS: Readonly<Record<string, ProgramGrammar>> = {
	systemctl: {
		names: true,
		reason: 'subcommands, unit names and properties (a unit FILE is named with a `/`)',
	},
	journalctl: { names: true, reason: 'unit names (`-u`) and output modes (`-o`)' },
	apt: { names: true, reason: PACKAGES },
	'apt-get': { names: true, reason: PACKAGES },
	dnf: { names: true, reason: PACKAGES },
	usermod: { names: true, reason: ACCOUNTS },
	groupadd: { names: true, reason: ACCOUNTS },
	groupdel: { names: true, reason: ACCOUNTS },
	userdel: { names: true, reason: ACCOUNTS },
	gpasswd: { names: true, reason: ACCOUNTS },
	a2enmod: {
		names: true,
		reason: "Apache module names, resolved under Apache's own root-owned /etc tree",
	},
	a2enconf: {
		names: true,
		reason: "Apache config names, resolved under Apache's own root-owned /etc tree",
	},
	certbot: {
		names: true,
		reason:
			'subcommands, domain names, certificate names, e-mail addresses (a webroot is named with a `/`)',
	},
	'firewall-cmd': { names: true, reason: 'firewalld service names' },
	ufw: { names: true, reason: 'ufw rule words' },
	semanage: { names: true, reason: 'subcommands (a file context is named with a `/`)' },
	nginx: { names: true, reason: '`-s` signal names' },
	install: { nameOptions: ['-o', '-g'], reason: "`-o` / `-g` take the owner's and group's names" },
	chown: { first: true, reason: 'the first operand is the OWNER[:GROUP] spec' },
	curl: {
		nameOptions: ['--proto'],
		reason: '`--proto` takes a protocol list (`=https`); the `-o` file is judged',
	},
	grep: { first: true, reason: 'the first operand is the PATTERN' },
	sed: { first: true, reason: 'the first operand is the SCRIPT' },
	bun: {
		words: [
			'run',
			'install',
			'provision',
			'start',
			'check',
			'apply',
			'render',
			'list',
			'adopt',
			'remove',
			'<verb>',
			'[options]',
		],
		nameOptions: ['--instance'],
		cwdOption: '--cwd',
		reason:
			'bun subcommands and package.json script names, resolved in the `--cwd` it names (a root-owned copy), and the provisioner verbs; `--instance` takes an instance name',
	},
	make: {
		words: ['install'],
		cwdOption: '-C',
		reason: 'a make target, resolved in the `-C` directory it names',
	},
	bash: {
		words: ['bun-v<the new pin>'],
		reason:
			"the Bun installer's own argument (the release tag, `bash <root-owned install.sh> <tag>`), not a file",
	},
	'/usr/pgsql-18/bin/postgresql-18-setup': {
		words: ['initdb'],
		reason: "the setup script's subcommand",
	},
	'/opt/dedalo/instances/<i>/bin/dedalo-media-rules.sh': {
		words: ['nginx'],
		reason: "`--reload <binary> <service>`: the web server's unit name",
	},
};

/**
 * The paths a root command names, quotes stripped: an assignment's value and the
 * program when they hold a `/` (a bare program is root's PATH lookup), and EVERY
 * operand after the program that is not a flag, a redirection, a URL, a number, or
 * a name by its program's grammar (`--flag=value` judges its value). Absolute ones
 * normalized; any other as written — rule A judges it, a relative one is never resolved.
 */
function namedPaths({ tokens }: SudoCommand, used: Set<string> = new Set()): string[] {
	const at = programIndex(tokens);
	const program = shellWord(tokens[at] ?? '');
	const grammar = PROGRAM_GRAMMARS[program];
	if (grammar !== undefined) used.add(program);
	const assigned = tokens
		.slice(1, at)
		.filter((token) => ASSIGNMENT.test(token))
		.map((token) => shellWord(token).replace(ASSIGNMENT, ''));
	const paths = [
		...assigned.filter((value) => value.includes('/')),
		...(program.includes('/') ? [program] : []),
	];
	let first = grammar?.first === true;
	let nameNext = false;
	for (const word of tokens.slice(at + 1).map(shellWord)) {
		const value = word.replace(/^[^=/]*=/, '');
		const named = nameNext;
		nameNext = grammar?.nameOptions?.includes(word) === true;
		if (nameNext) used.add(`${program} ${word}`);
		if (named && !value.includes('/')) continue;
		if (value === '' || NOT_A_PATH.test(value)) continue;
		if (first) {
			first = false;
			continue;
		}
		const isName =
			!value.includes('/') && (grammar?.names === true || grammar?.words?.includes(value) === true);
		if (isName) {
			used.add(`${program} ${value}`);
			continue;
		}
		paths.push(value);
	}
	const cwd = grammar?.cwdOption;
	const own = tokens.slice(at + 1);
	if (cwd !== undefined && !own.some((token) => token === cwd || token.startsWith(`${cwd}=`))) {
		paths.push('.');
	}
	return paths.map((path) => (path.startsWith('/') ? normalize(path) : path));
}

/**
 * RULE C (eighth review #1/#5) — ROOT NEVER RUNS AN INLINE SCRIPT, whatever it says.
 * Fail closed by construction: the cutter does not model quoting, so a script handed
 * over inline (`sh -c '… && …'`, `bun -e`, a heredoc, a pipe into a shell) is never
 * read — it is red. A root command is an offence when its program (through `env` /
 * `xargs` / `nohup` / `exec` / `command`, their options and assignments skipped) is
 * `eval`, a shell given `-c`/`-s` or no script operand (it reads its script from
 * stdin), or an interpreter given an inline-code option or, with no operand, a pipe
 * or a redirection for its stdin. sudo's own `-s` / `-i` given a command or a piped
 * script run root's shell on it: red too.
 * A command run as another user (`sudo -u <user> sh -c …`) is no root command.
 */
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
const INLINE_CODE: Readonly<Record<string, readonly string[]>> = {
	bun: ['-e', '--eval', '-p', '--print'],
	node: ['-e', '--eval', '-p', '--print'],
	deno: ['eval'],
	python: ['-c'],
	python3: ['-c'],
	perl: ['-e', '-E'],
	ruby: ['-e'],
	php: ['-r'],
};
const WRAPPERS: ReadonlySet<string> = new Set(['env', 'xargs', 'nohup', 'exec', 'command']);

/** The operand index of `args` (a word that is no option and no redirection), -1 when none. */
function firstOperand(args: readonly string[]): number {
	return args.findIndex((arg) => !arg.startsWith('-') && !/^\d*[<>]/.test(arg));
}

function inlineScriptOffence({ tokens, piped }: SudoCommand): string | null {
	const words = tokens.map(shellWord);
	let at = programIndex(tokens);
	// sudo's own `-s` / `-i` with a command or a script on stdin: root's shell runs it inline
	// (an interactive `sudo -i` alone is the operator typing, judged nowhere else either)
	if (
		words.slice(1, at).some((word) => word === '-s' || word === '-i') &&
		(at < words.length || piped === true)
	) {
		return 'sudo -s/-i: root runs a shell (rule C)';
	}
	while (WRAPPERS.has(basename(words[at] ?? ''))) {
		at += 1;
		while ((words[at] ?? '').startsWith('-') || ASSIGNMENT.test(words[at] ?? '')) at += 1;
	}
	const program = basename(words[at] ?? '');
	const args = words.slice(at + 1);
	const operand = firstOperand(args);
	const options = operand === -1 ? args : args.slice(0, operand);
	const stdin = piped === true || args.some((arg) => /^\d*</.test(arg));
	if (program === 'eval') return 'eval: an inline script as root (rule C)';
	if (SHELLS.has(program)) {
		if (operand === -1 || options.some((option) => /^-[A-Za-z]*[cs][A-Za-z]*$/.test(option))) {
			return `${program}: an inline script as root (rule C)`;
		}
		return null;
	}
	const inline = INLINE_CODE[program];
	if (inline === undefined) return null;
	if (
		options.some((option) =>
			inline.some((flag) => option === flag || option.startsWith(`${flag}=`)),
		) ||
		(program === 'deno' && args[operand] === 'eval') ||
		(operand === -1 && stdin)
	) {
		return `${program}: an inline script as root (rule C)`;
	}
	return null;
}

/** Every `sudo …` command in `text`, as its tokens (to the end of the clause it sits in). */
function sudoCommands(text: string): string[][] {
	return sudoCommandsIn(text).map(({ tokens }) => tokens);
}

/**
 * Does it act as root on what it names? `sudo -u <user>` / `--user=<user>` and
 * `sudo runuser -u <user> --` run as that user (root only when named root); an
 * INSPECTION program (`ls`, `stat`) names a path without opening its content or
 * running it — a link there shows as a link, never followed into root's reach.
 */
function runsAsRoot(tokens: readonly string[]): boolean {
	const asUser = (at: number) =>
		tokens[at] === '-u' ? tokens[at + 1] : /^--user=(.+)$/.exec(tokens[at] ?? '')?.[1];
	const user = tokens[1] === 'runuser' ? asUser(2) : asUser(1);
	if (user !== undefined) return user === 'root' || user === '0';
	return !INSPECTION_ONLY.has(tokens[1] ?? '');
}

/** Programs that report on a path without reading its content or executing it. */
const INSPECTION_ONLY: ReadonlySet<string> = new Set(['ls', 'stat']);

interface Emitted {
	emitter: string;
	text: string;
}

/** A JSON text's string values, one per line (a state file carries a command JSON-escaped); any other text as is. */
function jsonStringsOr(text: string): string {
	const strings = (value: unknown): string[] =>
		typeof value === 'string'
			? [value]
			: typeof value === 'object' && value !== null
				? Object.values(value).flatMap(strings)
				: [];
	try {
		return strings(JSON.parse(text)).join('\n');
	} catch {
		return text;
	}
}

/** The root-run commands of the emitted texts that name a path inside one of `instanceDirs`. */
/** The emitters whose text held `BOOTSTRAP_REFUSAL` (leg d2 asserts the verb refusal is one). */
const bootstrapRefusalSeen = new Set<string>();

function offending(
	emitted: readonly Emitted[],
	instanceDirs: readonly string[],
): { emitter: string; command: string; path: string }[] {
	const found: { emitter: string; command: string; path: string }[] = [];
	for (const { emitter, text } of emitted) {
		// an emitted text trusts a safe root only when it IS a censused corpus text, byte for
		// byte (an installed copy of a shipped deploy/ script); any other emitted line trusts none
		const trusted = CENSUSED.has(text);
		for (const command of sudoCommandsIn(jsonStringsOr(text))) {
			if (!runsAsRoot(command.tokens)) continue;
			const inline = inlineScriptOffence(command);
			if (inline !== null) {
				found.push({ emitter, command: command.tokens.join(' '), path: inline });
				continue;
			}
			if (isTheVerb(command)) continue;
			if (command.tokens.join(' ') === BOOTSTRAP_REFUSAL) {
				bootstrapRefusalSeen.add(emitter);
				continue;
			}
			for (const path of namedPaths(command)) {
				if (
					rootedOffence(path, trusted) !== null ||
					instanceDirs.some((dir) => pathUnderRoot(path, dir))
				) {
					found.push({ emitter, command: command.tokens.join(' '), path });
				}
			}
		}
	}
	return found;
}

// ── (c) the update run's host_units over a real tree in a scratch install folder

const INSTALL_FOLDER = join(base, 'home', 'ded_zzupd');
const TREE = join(INSTALL_FOLDER, 'dedalo');
const OLD_REFRESH = `sudo /opt/dedalo/bun/${BUN_PIN}/bun run ${TREE}/scripts/ops/host_units_refresh.ts --instance zzupd`;

function plantTree(): string[] {
	mkdirSync(join(TREE, 'deploy/systemd'), { recursive: true });
	const names = systemdTemplateNames();
	for (const name of names) {
		writeFileSync(
			join(TREE, 'deploy/systemd', name),
			readFileSync(join(REPO_ROOT, 'deploy/systemd', name), 'utf8'),
		);
	}
	return names;
}

function manifest(over: Record<string, unknown> = {}): string {
	return JSON.stringify({
		format: 1,
		instance: 'zzupd',
		stamp: 'abcdef0123456789',
		read_write_paths: [INSTALL_FOLDER, '/srv/dedalo/zzupd', '/run/dedalo-zzupd', '/tmp'],
		refresh: OLD_REFRESH,
		planned: {
			MEDIA_PATH: '/srv/dedalo/zzupd/dedalo/media',
			DEDALO_BACKUP_DIR: `${INSTALL_FOLDER}/backups`,
			SERVER_UNIX_SOCKET: '/run/dedalo-zzupd/dedalo_ts.sock',
		},
		...over,
	});
}

/** The host_units verdict (detail + offer) of one real host read. */
async function hostUnitsEmitted(
	state: HostUnitsState,
): Promise<{ detail: string; offer?: string }> {
	const predicate = RUN_VERIFY_PREDICATES.find((p) => p.id === 'host_units');
	if (predicate === undefined) throw new Error('no host_units predicate');
	const verdict = await predicate.check(
		{} as RunJournal,
		{
			hostUnits: async () => state,
		} as unknown as VerifyReads,
	);
	return verdict as { detail: string; offer?: string };
}

// ── (f) the census ───────────────────────────────────────────────────────────

/** The files whose text names a sudo command, enrolled above (each leg collects them). */
const ENROLLED: readonly string[] = [
	'src/config/install_state.ts',
	'src/config/units_refresh_command.ts',
	'src/core/install/host/host_executor.ts',
	'src/core/install/host/production/engine_delegate.ts',
	'src/core/install/host/production/preflight.ts',
	'src/core/install/host/production/refresh_units_cli.ts',
	'src/core/install/host/production/refresh_units_verb.ts',
	'src/core/install/host/production/units_refresh.ts',
	'src/core/install/install_plan.ts',
	'src/core/install/probes.ts',
	'src/core/install/screen_text.ts',
	'scripts/install_main.ts',
];

/** Files that name `sudo` for something else — none can name an instance file. */
const EXEMPT: Readonly<Record<string, string>> = {
	'src/core/publication_host/pair_flow.ts':
		'the publication machine (another host): `sudo cat <credential>` of its own agent',
	'src/core/publication_host/agent_client.ts':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'src/core/area_maintenance/widgets/publication_hosts.ts':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'client/dedalo/core/area_maintenance/widgets/publication_hosts/js/render_publication_hosts.js':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'client/dedalo/core/area_maintenance/widgets/update_code/js/render_update_status.js':
		"the docker route: `./deploy/dedalo-image-updater.sh` in the OPERATOR's checkout (no service user owns it)",
	'src/core/install/dev_trust.ts': 'developer route: the system CA tools (no instance dir exists)',
	'src/core/install/dev_certificate.ts':
		'developer route: the system CA tools (no instance dir exists)',
	'src/core/install/dev_serve.ts': 'developer route: `sudo … --resume` of the installer',
	'src/core/install/screen_model.ts': '`sudo sh install.sh` — the installer the operator started',
	'src/core/install/install_probe_client.ts': 'a comment on a sudo-run installer (no command)',
	'src/core/install/host/production/tls.ts':
		'the system CA tools (update-ca-certificates / update-ca-trust)',
	'src/core/install/host/tls_trust.ts':
		'the system CA tools (update-ca-certificates / update-ca-trust)',
	'src/core/install/host/stack/preflight.ts': 'docker route: systemctl / usermod of docker',
	'src/core/install/host/stack/up.ts': 'docker route: `sudo ss -tlnp`',
	'src/core/install/host/stack/health.ts': 'docker route: the system CA tools',
	'scripts/ci/instance_tier.sh': 'a comment on the drill runner (no sudo reaches a host)',
	'scripts/publication_host_init_drill.ts': 'a drill on a scratch publication machine',
	'scripts/publication_host_pair.ts': 'the publication machine pairing (`sudo -u`)',
	'scripts/site_builder_pair.ts': 'the site-builder pairing (`sudo -u`)',
	'scripts/publication_host_agent_drill.ts': 'a drill on a scratch publication machine',
	'scripts/publication_host_engine_drill.ts': 'a drill on a scratch publication machine',
	'scripts/lib/publication_host_agent_scene.ts': 'a drill on a scratch publication machine',
	'scripts/lib/publication_host_agent_drill_kit.ts': 'a drill on a scratch publication machine',
};

function censusFiles(): string[] {
	return sudoEmitterFiles().map((path) => relative(REPO_ROOT, path));
}

// ── the gate ─────────────────────────────────────────────────────────────────

/**
 * EVERY PLACE THE SERVICE ACCOUNT CAN WRITE, DERIVED, never spelled — a root
 * command may name none of them (it would run, read or write what the account
 * can replace):
 *   - the installer's own render (render.ts writableRoots over a production plan:
 *     the install folder, the backup dir, the web/media root, the client publish
 *     dir, the socket dir…), each with the plan's instance name as a wildcard, plus
 *     the default install folder's prefix (productionIdentityDefaults);
 *   - the manual's own layout tables (manual_install.md): the install folder, an
 *     account-owned parent ("(the account's)"), the release tree, MEDIA_PATH, and
 *     the single-unit set's instance directory, code and MEDIA_PATH.
 * The shared temp dirs (`/tmp`, `/var/tmp`) and the PostgreSQL socket dir are in
 * the render too: every account can write them, so they are judged the same way.
 */
const PROBE = 'zzprobe';
const DEFAULT_FOLDER_PREFIX = productionIdentityDefaults(PROBE).install_dir.slice(0, -PROBE.length);

/** The render's writable roots, the instance name a wildcard: `^<root>(/|$)`. */
function renderedWritable(): RegExp[] {
	const { plan } = productionPlan(VARIANT);
	const instance = plan.answers.instance;
	return writableRoots(instancePaths(plan.answers, BUN_PIN), plan.answers).map((root) => {
		const parts = root.split(instance).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
		return new RegExp(`^${parts.join('[a-z][a-z0-9_]*')}(?:/|$)`);
	});
}

/** The manual's layout-table rows that name a place the account owns (labels as the tables write them). */
const ACCOUNT_ROWS = [
	'install folder `DIR`',
	'its parent',
	'the release tree',
	'`MEDIA_PATH`',
	"instance directory (service user's)",
	'the code',
];

/**
 * The account-owned places of the manual's layout tables. FAILS CLOSED: a label of
 * ACCOUNT_ROWS the page no longer spells is a throw, never a narrower judged set;
 * so is a parent row with no account-owned cell, or a row naming no path.
 */
function manualWritableOf(page: string): string[] {
	const folders: string[] = [];
	const seen = new Set<string>();
	for (const line of page.split('\n')) {
		const cells = line
			.trim()
			.split('|')
			.map((cell) => cell.trim());
		const label = cells[1] ?? '';
		if (!ACCOUNT_ROWS.includes(label)) continue;
		const before = folders.length;
		for (const cell of cells.slice(2)) {
			// a parent counts only where the table says the account owns it
			if (label === 'its parent' && !cell.includes("(the account's)")) continue;
			for (const m of cell.matchAll(/`(\/[^`]+)`/g))
				folders.push((m[1] as string).replace(/\/+$/, ''));
		}
		if (folders.length === before)
			throw new Error(`manual_install.md: the row '${label}' names no account-owned path`);
		seen.add(label);
	}
	const missing = ACCOUNT_ROWS.filter((label) => !seen.has(label));
	if (missing.length > 0) {
		throw new Error(
			`manual_install.md no longer spells the layout row(s) ${missing.join(', ')}: rename ACCOUNT_ROWS with it`,
		);
	}
	return [...new Set(folders)];
}

function manualWritable(): string[] {
	return manualWritableOf(readFileSync(join(REPO_ROOT, 'docs/install/manual_install.md'), 'utf8'));
}

interface AccountWritable {
	patterns: RegExp[];
	folders: string[];
}

let derived: AccountWritable | null = null;

/** Derived once per run (the plan build is not free). */
function accountWritable(): AccountWritable {
	derived ??= { patterns: renderedWritable(), folders: manualWritable() };
	return derived;
}

function underAccountWritable(path: string, judged: AccountWritable): boolean {
	return (
		path.startsWith(DEFAULT_FOLDER_PREFIX) ||
		judged.patterns.some((pattern) => pattern.test(path)) ||
		judged.folders.some((dir) => pathUnderRoot(path, dir))
	);
}

/**
 * RULE A — the ONLY non-absolute starts a root operand may have: literally
 * `$SRC/`, `${SRC}/`, `$ROOT_BIN_DIR/` or `${ROOT_BIN_DIR}/`, with no `..` segment
 * and no further expansion after it. Anything else that is not absolute — a
 * relative path, `~`, a placeholder, another variable — is an offence, whatever
 * `cd` precedes it.
 */
const SAFE_ROOTS: Readonly<Record<string, string>> = {
	$SRC: 'the release copy verified against its sha256, root-owned (manual_install.md host_runtime)',
	$ROOT_BIN_DIR:
		"the root bin directory (root's, outside the instance directory — the single-unit set)",
};

/** A non-absolute operand's offence under rule A, or null (an absolute one: null — judged elsewhere); `trusted` only for a text of the census corpus. */
function rootedOffence(path: string, trusted = true): string | null {
	if (path.startsWith('/')) return null;
	// outside the census corpus no binding is judged, so no safe root is trusted
	if (!trusted) return `${path} (a text outside the census corpus trusts no safe root)`;
	const start = /^(\$([A-Z_]+)|\$\{([A-Z_]+)\})(?:\/|$)/.exec(path);
	const root = start === null ? null : `$${start[2] ?? start[3]}`;
	if (start === null || root === null || !(root in SAFE_ROOTS))
		return `${path} (relative or unlisted root: name $SRC/… or an absolute path)`;
	const after = path.slice((start[0] as string).length);
	if (after.split('/').includes('..')) return `${path} (climbs out of ${root})`;
	if (/[$`]/.test(after)) return `${path} (an expansion after ${root})`;
	return null;
}

/** One operand's offence, or null: inside an account-writable place, or rule A. */
function operandOffence(path: string, judged: AccountWritable, trusted = true): string | null {
	if (path.startsWith('/')) return underAccountWritable(path, judged) ? path : null;
	return rootedOffence(path, trusted);
}

/**
 * RULE B — a token census, no shell model: in the judged corpus EVERY occurrence
 * of the word `SRC`, `REL` or `ROOT_BIN_DIR` is a plain read (`$KEY` or exactly
 * `${KEY}`) or lies inside one of these exact binding spellings (whitespace runs
 * folded; preceded by a line start, a blank or a backtick, followed by a blank, a
 * backtick or the line end). Anything else — `read`, `for`, `mapfile`, `${KEY:=…}`,
 * `export KEY`, prose naming the word — is red. A listed spelling no page uses is
 * red (stale). The unit placeholder is `@ROOT_BIN_DIR@`, a different token.
 */
const BOUND_KEYS = ['SRC', 'REL', 'ROOT_BIN_DIR'] as const;
const BINDING_SPELLINGS: readonly { spelling: string; reason: string }[] = [
	{
		spelling: 'REL=/var/lib/dedalo-install/release-by-hand',
		reason:
			"the root-owned hand-over directory, under the installer's state root (manual_install.md host_runtime)",
	},
	{
		spelling:
			'SRC=$(dirname "$(dirname "$(ls "$REL"/tree/scripts/install.ts "$REL"/tree/*/scripts/install.ts 2>/dev/null)")")',
		reason:
			'the release tree unpacked in $REL after its sha256 check: the directory holding scripts/install.ts',
	},
	{
		spelling: 'ROOT_BIN_DIR=/opt/dedalo/bin',
		reason:
			"root's bin directory, outside every instance directory (the single-unit set; PRODUCTION.md)",
	},
];
const KEY_WORD = /(?<![A-Za-z0-9_@])(SRC|REL|ROOT_BIN_DIR)(?![A-Za-z0-9_@])/g;

/** The listed spellings no census used (each one is a stale entry). */
function staleSpellings(used: readonly string[]): string[] {
	return BINDING_SPELLINGS.map(({ spelling }) => spelling).filter(
		(spelling) => !used.includes(spelling),
	);
}

/** The census of one text: every occurrence that is neither a plain read nor inside a listed spelling, and the spellings used. */
function keyCensus(text: string): { offences: string[]; used: Set<string> } {
	const offences: string[] = [];
	const used = new Set<string>();
	for (const [index, raw] of text.split('\n').entries()) {
		const line = raw.replace(/\s+/g, ' ');
		const spans: [number, number][] = [];
		for (const { spelling } of BINDING_SPELLINGS) {
			for (let at = line.indexOf(spelling); at >= 0; at = line.indexOf(spelling, at + 1)) {
				const before = at === 0 ? ' ' : (line[at - 1] as string);
				const after = line[at + spelling.length] ?? ' ';
				if (/[ `]/.test(before) && /[ `]/.test(after)) {
					spans.push([at, at + spelling.length]);
					used.add(spelling);
				}
			}
		}
		for (const m of line.matchAll(KEY_WORD)) {
			const at = m.index ?? 0;
			const end = at + (m[1] as string).length;
			if (spans.some(([from, to]) => at >= from && end <= to)) continue;
			if (line[at - 1] === '$') continue;
			if (line.slice(at - 2, at) === '${' && line[end] === '}') continue;
			offences.push(`${index + 1}: ${line.slice(Math.max(0, at - 20), end + 20).trim()}`);
		}
	}
	return { offences, used };
}

/**
 * THE BOOTSTRAP SPELLINGS — `sudo sh install.sh …` names the bootstrap RELATIVELY, as
 * approved (owner 2026-11-28, "keep as-is, exempt"): each spelling EXACT, byte for byte
 * (a new or altered one is red, a listed one no text holds is red). The residual risk —
 * an operator running the instance tree's own install.sh — is owner-accepted and carried
 * by PROSE: every text holding one of these must also hold `BOOTSTRAP_RULE`.
 */
const BOOTSTRAP_REASON =
	"owner 2026-11-28: bootstrap stays relative; prose rule = the downloaded copy, never the instance tree's";
const BOOTSTRAP_SPELLINGS: readonly string[] = [
	'sudo sh install.sh',
	'sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production',
	'sudo sh install.sh --release https://master7.dedalo.dev/dedalo/install/code/<version>/<version>.zip --release-sha256 <sha256>',
	'sudo sh install.sh --release "$URL" --release-sha256 "$SHA"',
	'sudo sh install.sh for production',
	'sudo sh install.sh …',
	'sudo sh install.sh --route production --instance <i> --resume',
	'sudo sh install.sh --release \\"$URL\\" --release-sha256 \\"$SHA\\" -- --route production --instance @@INSTANCE@@ --refresh-units"',
	'sudo --preserve-env=DEDALO_INSTALL_ROOT_PASSWORD sh install.sh -- --route production --instance archive --entity archive --server-name archive.example.org --letsencrypt-email it@example.org --execute',
	'sudo --preserve-env=DEDALO_INSTALL_ROOT_PASSWORD sh install.sh -- --route production --instance prado --entity prado --server-name dedalo.example.org --letsencrypt-email it@example.org --execute',
	'sudo sh install.sh --route production --instance <i> --abort --confirm-database dedalo_<i>',
	'sudo --preserve-env=DEDALO_INSTALL_ROOT_PASSWORD sh install.sh -- --route production --instance vmtest --entity vmtest --server-name dedalo-vm.test --tls local_ca --execute',
];
/**
 * THE ENGINE'S OWN BOOTSTRAP LINES (eighth review #2) — the real runtime strings, each
 * judged like a page: its spellings exact (`BOOTSTRAP_EMITTED`), the rule beside them.
 */
const EMITTED_BOOTSTRAP: readonly { page: string; text: string }[] = [
	{
		page: 'src/config/install_state.ts not installed',
		text: notInstalledSentence('ENTITY', '/x/.env'),
	},
	{
		page: 'src/config/install_state.ts not finished',
		text: notFinishedSentence('terminal_installing'),
	},
	{ page: 'host/production/preflight.ts ROOT_REQUIRED_SENTENCE', text: ROOT_REQUIRED_SENTENCE },
	{
		page: 'host/host_executor.ts PRODUCTION_NOT_ROOT_SENTENCE',
		text: PRODUCTION_NOT_ROOT_SENTENCE,
	},
	{ page: 'install_plan.ts REFRESH_UNITS_ALONE_SENTENCE', text: REFRESH_UNITS_ALONE_SENTENCE },
	{ page: 'host/production/refresh_units_cli.ts', text: REFRESH_UNITS_NOT_ROOT_SENTENCE },
	{ page: 'probes.ts PRODUCTION_PRIVILEGE_DETAIL', text: PRODUCTION_PRIVILEGE_DETAIL },
	{ page: 'screen_text.ts reviewRoot', text: NOTICE_TEXT.reviewRoot },
	{
		page: 'screen_text.ts productionQuitRoot (install_main)',
		text: NOTICE_TEXT.productionQuitRoot,
	},
	{ page: 'screen_text.ts writtenNext', text: DONE_TEXT.writtenNext('production') },
	{
		page: 'screen_text.ts keptAnswers',
		text: DONE_TEXT.keptAnswers('/root/answers.json', 'production').join('\n'),
	},
];
/** Their spellings, EXACT (a new or altered one is red; a listed one no line holds is red). */
const BOOTSTRAP_EMITTED: readonly string[] = [
	'sudo sh install.sh',
	'sudo sh install.sh for production',
	'sudo sh install.sh --route production --instance <i> --resume',
	'sudo sh install.sh --release <archive> --release-sha256 <sha256> -- --route production --instance <i> --refresh-units',
	'sudo sh install.sh --answers <file>',
	'sudo sh install.sh --answers /root/answers.json',
];

/** The verb refusal's own bootstrap spelling (leg d2: an emitted text, not a page). */
const BOOTSTRAP_REFUSAL = 'sudo sh install.sh --release <archive> --release-sha256 <sha256> -- …';

/** Does `text` state the bootstrap rule (whitespace and shell-comment markers folded)? */
function holdsBootstrapRule(text: string): boolean {
	return text
		.replace(/^[ \t]*#[ \t]?/gm, '')
		.replace(/\s+/g, ' ')
		.includes(BOOTSTRAP_RULE);
}

/**
 * Docs commands that name such a path as root but no PRODUCTION instance folder —
 * each EXACT command (an operand added to one is judged again) with why. A listed
 * command no page holds is red too (stale exemption).
 */
const DOCS_EXEMPT: readonly { commands: readonly string[]; reason: string }[] = [
	{
		commands: [
			'sudo ./deploy/dedalo-image-updater.sh install-units',
			'sudo ./deploy/dedalo-image-updater.sh uninstall-units',
			'sudo ./deploy/dedalo-image-updater.sh',
		],
		reason:
			'the docker route: run from the stack checkout, the operator account that owns it (its units run User=<that owner>); no instance service account exists on that route',
	},
	{
		commands: [
			'sudo deploy/dedalo-image-updater.sh install-units [--stack-dir DIR] [--user NAME]',
			'sudo deploy/dedalo-image-updater.sh uninstall-units',
		],
		reason: "the same docker-route command, in the script's own usage header (leg g)",
	},
	{
		commands: [
			'sudo cp apache/dedalo_api.conf /etc/apache2/conf-available/',
			'sudo cp nginx/dedalo_api.conf /etc/nginx/conf.d/',
		],
		reason:
			'the publication API v2 checkout (publication/server_api/v2/), a web-server config copied from its own deployment — no Dédalo instance folder',
	},
	{
		commands: ['sudo chown -R _dedalo_user:_dedalo_user /srv/dedalo/media'],
		reason:
			'the v6 migration hands the media root TO the service account (chown -R does not follow links: -P is its default) — nothing in it is opened or run',
	},
	{
		commands: ['sudo find / /tmp /var/tmp -xdev -user <user> -print -quit'],
		reason:
			'inspection before removing an account: lists the first file it still owns (no -exec, no -delete) — nothing is opened or run',
	},
	{
		commands: [
			'sudo install -d -o dedalo -g dedalo -m 0750 /opt/dedalo/app',
			'sudo mv /opt/dedalo/master_dedalo /opt/dedalo/private /opt/dedalo/backups /opt/dedalo/app/',
		],
		reason:
			'the one-time move INTO the hand layout: root creates the empty instance folder and renames the old root-owned tree into it, before the service user owns anything in it — nothing in it is opened or run',
	},
];

/** A page's root `sudo` commands that name an instance folder, a path it cannot place, or the retired script. */
function docsOffences(
	page: string,
	text: string,
	used: Set<string> = new Set(),
	trusted = true,
	bootstrapSpellings: readonly string[] = BOOTSTRAP_SPELLINGS,
): string[] {
	const found = text.includes('host_units_refresh') ? [`${page}: host_units_refresh`] : [];
	const judged = accountWritable();
	let bootstrap = false;
	for (const command of sudoCommandsIn(text)) {
		if (!runsAsRoot(command.tokens)) continue;
		const joined = command.tokens.join(' ').replace(/\u00a0/g, ' ');
		const inline = inlineScriptOffence(command);
		if (inline !== null) {
			found.push(`${page}: ${joined} [${inline}]`);
			continue;
		}
		if (isTheVerb(command)) continue;
		if (bootstrapSpellings.includes(joined)) {
			used.add(joined);
			bootstrap = true;
			continue;
		}
		if (DOCS_EXEMPT.some(({ commands }) => commands.includes(joined))) {
			used.add(joined);
			continue;
		}
		const bad = namedPaths(command)
			.map((path) => operandOffence(path, judged, trusted))
			.filter((offence) => offence !== null);
		if (bad.length > 0) found.push(`${page}: ${joined} [${bad.join(', ')}]`);
	}
	if (bootstrap && !holdsBootstrapRule(text))
		found.push(`${page}: a bootstrap spelling without the rule: ${BOOTSTRAP_RULE}`);
	return found;
}

/** THE corpus both rules read (rule A's trusted texts = rule B's censused texts). */
const OPERATOR_TEXTS = operatorTexts();
/** The censused texts, by content: an emitted copy of one is that text. */
const CENSUSED = new Set(OPERATOR_TEXTS.map(({ text }) => text));

describe('RCD-04: no operator sudo command runs a file of the instance dir as root', () => {
	test('the cutter: a clause, a quoted command, `sudo -u`, an absolute path inside the dir', () => {
		expect(
			sudoCommands('re-render: sudo /x/bun run /home/ded_a/dedalo/s.ts --instance a (then)'),
		).toEqual([['sudo', '/x/bun', 'run', '/home/ded_a/dedalo/s.ts', '--instance', 'a']]);
		expect(sudoCommands(unitsRefreshCommand('a'))[0]?.join(' ')).toMatch(VERB);
		// RULE C: root never runs an inline script, whatever it says (the cutter reads no quotes)
		for (const inline of [
			"sudo sh -c '/usr/bin/true && sh /home/ded_x/x.sh'",
			'sudo bash -c "cd /opt && /home/ded_x/x.sh"',
			'sudo bash -ec "x"',
			'curl -fsSL https://x.example/i | sudo sh',
			'curl -fsSL https://x.example/i | sudo BUN_INSTALL=/usr/local/lib/bun bash -s v1',
			"sudo bun -e 'x'",
			'sudo node --eval=x',
			"sudo python3 -c 'x'",
			'sudo sh <<EOF',
			"sudo python3 <<'EOF'",
			'sudo perl </usr/local/src/x.pl',
			'sudo env A=1 bash -c x',
			'sudo /usr/bin/env bash -c x',
			'sudo xargs -0 sh -c x',
			'sudo eval /usr/bin/true',
			'curl -fsSL https://x.example/i | sudo python3',
			'curl -fsSL https://x.example/i | sudo /usr/local/bin/bun',
			"sudo -s 'x'",
			'echo x | sudo -i',
		]) {
			expect([inline, docsOffences('p', inline).length]).toEqual([inline, 1]);
			expect([inline, offending([{ emitter: 'x', text: inline }], []).length]).toEqual([inline, 1]);
		}
		for (const fine of [
			"sudo -u ded_x sh -c '/usr/bin/true && sh /home/ded_x/x.sh'",
			'sudo sh /usr/local/sbin/x.sh',
			'sudo BUN_INSTALL=/usr/local/lib/bun bash /usr/local/src/i.sh bun-v<the new pin>',
			'sudo -i',
			"sudo tee /etc/dedalo.conf <<'EOF'",
		]) {
			expect([fine, docsOffences('p', fine)]).toEqual([fine, []]);
		}
		// a cwd option is the PROGRAM's: sudo's own options never stand in for it (#6)
		expect(docsOffences('p', 'sudo -C 3 make install')).toHaveLength(1);
		expect(docsOffences('p', 'sudo --cwd=/usr/local/src bun run start')).toHaveLength(1);
		expect(docsOffences('p', 'sudo bun run --cwd /usr/local/src start')).toEqual([]);
		// pre-program assignments are judged; sudo's value options are skipped (#8)
		expect(
			docsOffences('p', 'sudo BUN_INSTALL=/home/ded_a/x bash /usr/local/sbin/i.sh'),
		).toHaveLength(1);
		expect(
			docsOffences('p', 'sudo BUN_INSTALL=/usr/local/lib/bun bash /usr/local/sbin/i.sh'),
		).toEqual([]);
		expect(namedPaths({ tokens: ['sudo', '-u', 'root', 'grep', 'k', '/etc/x'] })).toEqual([
			'/etc/x',
		]);
		// an emitted JSON text is judged by its decoded strings (#8): an escaped quote is no path
		const json = (next: string) => [{ emitter: 'x', text: JSON.stringify({ next }) }];
		expect(offending(json('sudo grep k "/etc/x"'), ['/home/ded_a'])).toEqual([]);
		expect(offending(json('sudo grep k "/home/ded_a/private/.env"'), ['/home/ded_a'])).toHaveLength(
			1,
		);
		expect(runsAsRoot(['sudo', '-u', 'ded_a', 'grep'])).toBe(false);
		expect(runsAsRoot(['sudo', 'grep'])).toBe(true);
		expect(runsAsRoot(['sudo', 'runuser', '-u', 'ded_a', '--', 'sh'])).toBe(false);
		expect(runsAsRoot(['sudo', 'runuser', '-u', 'root', '--', 'sh'])).toBe(true);
		expect(runsAsRoot(['sudo', 'ls', '-Zd', '/home/ded_a/dedalo'])).toBe(false);
		expect(
			offending([{ emitter: 'x', text: 'sudo grep k /home/ded_a/private/.env' }], ['/home/ded_a']),
		).toHaveLength(1);
		expect(
			offending([{ emitter: 'x', text: 'sudo grep k /home/ded_a2/private/.env' }], ['/home/ded_a']),
		).toHaveLength(0);
		// RULE A: a RELATIVE operand is an offence whatever cd precedes it — into the tree,
		// into a root-owned copy, into $SRC, in a subshell, chained with &&
		const relative_ = 'sudo install -m 0755 deploy/x.sh /opt/bin/';
		for (const before of [
			'',
			'cd /home/ded_a/dedalo\n',
			'cd /var/lib/rel/tree && ',
			'cd "$SRC"\n',
			'cd "$SRC" && ',
			'(cd "$SRC"); ',
			'X=$(cd "$SRC" && pwd)\n',
			'pushd "$SRC"\n',
		]) {
			expect(
				offending([{ emitter: 'x', text: before + relative_ }], ['/home/ded_a']),
				before,
			).toHaveLength(1);
			expect(docsOffences('p', before + relative_), before).toHaveLength(1);
		}
		expect(docsOffences('p', '(cd "$SRC"); sudo sh deploy/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'cd "$SRC" && sudo sh deploy/x.sh')).toHaveLength(1);
		// named from the safe root instead: sound
		expect(docsOffences('p', 'sudo install -m 0755 "$SRC"/deploy/x.sh /opt/bin/')).toEqual([]);
		// an EMITTED line is outside the census corpus: it trusts no safe root
		expect(
			offending(
				[{ emitter: 'x', text: 'SRC=/home/ded_x\nsudo install "$SRC"/deploy/x.sh /opt/bin/' }],
				[],
			),
		).toHaveLength(1);
		// an ALLOWLIST: a `~` form, an unlisted variable, a placeholder root, the old bare placeholder
		expect(docsOffences('p', 'sudo install ~ded_a/dedalo/deploy/x.sh /b/')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install "$DEDALO_DIR"/deploy/x.sh /b/')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install "$HOME"/dedalo/deploy/x.sh /b/')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cat <dir>/private/.env')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install x.sh ROOT_BIN_DIR/')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install x.sh @ROOT_BIN_DIR@/')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install /opt/x.sh "$ROOT_BIN_DIR"/')).toEqual([]);
		// #2: EVERY operand is judged — a relative one with no `/` too
		expect(docsOffences('p', 'sudo install x.sh "$ROOT_BIN_DIR"/')).toHaveLength(1);
		expect(docsOffences('p', 'cd /home/ded_a/deploy && sudo sh x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cp ca.crt /etc/pki/ca-trust/source/anchors/')).toHaveLength(1);
		// a name by its program's grammar is no path; a `/` in it makes it one again
		expect(docsOffences('p', 'sudo systemctl restart dedalo-ts@a')).toEqual([]);
		expect(docsOffences('p', 'sudo systemctl link ./dedalo-ts.service')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install -d -o root -g root -m 0755 /opt/x')).toEqual([]);
		expect(docsOffences('p', 'sudo install -o root x.sh /opt/x')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install -o x/y /opt/z')).toHaveLength(1);
		expect(docsOffences('p', 'sudo chown -R a:b /srv/x')).toEqual([]);
		// a listed word belongs to ITS program only
		expect(docsOffences('p', 'sudo sh install /opt/x')).toHaveLength(1);
		// a program that resolves its file in the working directory must name it
		expect(docsOffences('p', 'sudo make install')).toHaveLength(1);
		expect(docsOffences('p', 'sudo make -C /usr/local/src/x install')).toEqual([]);
		expect(docsOffences('p', 'sudo bun run provision check')).toHaveLength(1);
		expect(docsOffences('p', 'sudo bun run --cwd /opt/x provision check')).toEqual([]);
		// the cutter ends a command at a control operator: the next one is not its operand
		expect(sudoCommands('sudo systemctl daemon-reload && rm x')).toEqual([
			['sudo', 'systemctl', 'daemon-reload'],
		]);
		expect(sudoCommands('sudo ss -xlp \\| grep d')).toEqual([['sudo', 'ss', '-xlp']]);
		// only THE VERB's exact spelling skips the operand judge: another install.sh line is judged
		expect(docsOffences('p', unitsRefreshCommand('a'))).toEqual([]);
		expect(docsOffences('p', 'sudo sh install.sh --release /home/ded_x/a.zip')).toHaveLength(1);
		expect(
			offending([{ emitter: 'x', text: 'sudo sh install.sh --release ~ded_x/a.zip' }], []).map(
				({ path }) => path,
			),
		).toContain('~ded_x/a.zip');
		// the instance folders are derived: the installer's default, the hand layout's table
		expect(DEFAULT_FOLDER_PREFIX).toBe('/home/ded_');
		expect(docsOffences('p', 'sudo grep k /home/ded_x/private/.env')).toHaveLength(1);
		expect(docsOffences('p', 'sudo grep k /opt/dedalo/app/private/.env')).toHaveLength(1);
		expect(docsOffences('p', 'sudo grep k /etc/x.conf')).toHaveLength(0);
		// every place the account can write: the account-owned parent of a hosting account,
		// the media root, the socket dir — not only the instance tree (the 32c90b3d79 regression)
		expect(manualWritable()).toContain('/home/my_domain.org');
		expect(manualWritable()).not.toContain('/home');
		// fail closed: a renamed label, or a parent no longer marked the account's, throws
		const page = readFileSync(join(REPO_ROOT, 'docs/install/manual_install.md'), 'utf8');
		expect(() => manualWritableOf(page.replace('| its parent |', '| the parent |'))).toThrow(
			'its parent',
		);
		expect(() =>
			manualWritableOf(page.replace('| install folder `DIR` |', '| install dir |')),
		).toThrow('install folder');
		expect(() => manualWritableOf(page.replaceAll("(the account's)", '(owned)'))).toThrow(
			'names no',
		);
		expect(docsOffences('p', 'sudo sh /home/my_domain.org/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh /srv/dedalo/zzx/dedalo/media/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh /run/dedalo-zzx/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh /tmp/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh /home/other/x.sh')).toHaveLength(0);
		// an exemption is the EXACT command: an operand added to one is judged again
		expect(
			docsOffences('p', 'sudo cp apache/dedalo_api.conf /etc/apache2/conf-available/'),
		).toEqual([]);
		expect(
			docsOffences('p', 'sudo cp apache/dedalo_api.conf /home/ded_x/dedalo/deploy/'),
		).toHaveLength(1);
		expect(
			docsOffences(
				'p',
				'sudo install -d -o dedalo -g dedalo -m 0750 /opt/dedalo/app /opt/dedalo/app/master_dedalo/deploy/x',
			),
		).toHaveLength(1);
	});

	test('(a)+(b) the installer: a production install and the root units refresh', async () => {
		const host = sceneHost(base);
		const { outcome, transcript } = await runHost(
			host,
			freshRequest(productionPlan(VARIANT).planFile),
		);
		expect(outcome.result).toBe('complete');
		const emitted: Emitted[] = [
			...[...transcript.lines, ...transcript.told].map((text) => ({
				emitter: 'install run',
				text,
			})),
			...transcript.shown.map((text) => ({ emitter: 'install show-once', text })),
		];
		const written = scratchFilePaths(host.root).filter(
			(path) => !path.includes(`/${SCRATCH_DIR}/`) && statSync(path).size < 1_000_000,
		);
		for (const path of written) {
			emitted.push({ emitter: relative(host.root, path), text: readFileSync(path, 'utf8') });
		}
		// the manifest names the verb (the boot refusal and the update read it from there)
		const manifestFile = written.find((path) => path.endsWith('dedalo-writable-roots.json'));
		expect(manifestFile).toBeDefined();
		const refresh = (
			JSON.parse(readFileSync(manifestFile as string, 'utf8')) as { refresh: string }
		).refresh;
		expect(refresh).toMatch(VERB);

		// (b) a stale sibling + an earlier shipped template: the refresh keeps it and names remedies
		plantStaleSibling(host, SIBLING);
		plantEarlierShipped(host);
		const deps = {
			fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
			readRecord: readRecordOver(host),
			systemctl: () => undefined,
			source: host.source,
		};
		const report = refreshInstanceUnits(INSTANCE, deps);
		expect(report.blockers.map((b) => b.instance)).toEqual([SIBLING]);
		emitted.push({ emitter: 'refresh next', text: report.next });
		for (const blocker of report.blockers) {
			expect(blocker.refresh).toMatch(VERB);
			emitted.push({ emitter: 'sibling refresh', text: blocker.refresh ?? '' });
			emitted.push({ emitter: 'sibling remedy', text: blocker.remedy ?? '' });
		}
		expect(report.next).toContain('--refresh-units');
		const dirs = [INSTANCE, SIBLING].map(
			(name) => recordedPlanContext(name, deps).paths.instanceDir,
		);
		expect(dirs).toEqual([`/home/ded_${INSTANCE}`, `/home/ded_${SIBLING}`]);
		const commands = emitted.flatMap((e) => sudoCommands(e.text));
		expect(commands.length).toBeGreaterThan(3);
		expect(offending(emitted, dirs)).toEqual([]);
	});

	test("(c) the update run: every host_units state that offers the re-render offers THE VERB, never the manifest's old in-tree command", async () => {
		const names = plantTree();
		const manifestPath = join(base, 'zzupd-manifest.json');
		const templateOnHost = (stale: boolean) => async (path: string) => {
			if (path === manifestPath) return readFileSync(manifestPath, 'utf8');
			if (path === '/proc/self/cgroup') return '0::/system.slice/dedalo-ts@zzupd.service\n';
			const name = path.startsWith('/etc/systemd/system/') ? path.slice(20) : '';
			if (!names.includes(name)) return null;
			return stale
				? '# an earlier render\n'
				: readFileSync(join(TREE, 'deploy/systemd', name), 'utf8').replaceAll(
						'@@PG_SERVICE@@',
						'postgresql.service',
					);
		};
		const states: HostUnitsState[] = [];
		writeFileSync(manifestPath, manifest());
		states.push(
			await readHostUnitsState({ manifestPath, readText: templateOnHost(true), source: TREE }),
		);
		writeFileSync(manifestPath, manifest({ planned: undefined }));
		states.push(
			await readHostUnitsState({ manifestPath, readText: templateOnHost(false), source: TREE }),
		);
		states.push(
			await readHostUnitsState({ manifestPath: '', readText: templateOnHost(true), source: TREE }),
		);
		states.push(
			await readHostUnitsState({
				manifestPath: join(base, 'absent.json'),
				readText: async (path) =>
					path.endsWith('absent.json') ? null : templateOnHost(true)(path),
				source: TREE,
			}),
		);
		expect(states.map((s) => s.kind)).toEqual([
			'differs',
			'manifest_predates_plan',
			'legacy',
			'manifest_unreadable',
		]);
		const emitted: Emitted[] = [];
		for (const state of states) {
			const verdict = await hostUnitsEmitted(state);
			expect(verdict.detail, state.kind).toContain('--refresh-units');
			emitted.push({ emitter: `host_units ${state.kind}`, text: verdict.detail });
			if (state.kind !== 'manifest_unreadable') {
				expect(verdict.offer, state.kind).toMatch(VERB);
				expect(verdict.offer).toContain('--instance zzupd');
				emitted.push({ emitter: `host_units ${state.kind} offer`, text: verdict.offer ?? '' });
			}
		}
		expect(offending(emitted, [INSTALL_FOLDER])).toEqual([]);
	});

	test('(d) the boot refusal: every manifest failure that names the re-render names THE VERB', () => {
		const file = (name: string, text: string) => {
			const path = join(base, name);
			writeFileSync(path, text);
			return path;
		};
		const media = (value: string): ConfiguredWritablePath => ({
			label: 'MEDIA_PATH',
			path: value,
			key: 'MEDIA_PATH',
			value,
		});
		const refusals = [
			writableRootsRefusal(join(base, 'no_such.json'), []),
			writableRootsRefusal(file('bad.json', '{ not json'), []),
			// planned place the units predate (unrendered)
			writableRootsRefusal(
				file('unrendered.json', manifest({ read_write_paths: [INSTALL_FOLDER] })),
				[media('/srv/dedalo/zzupd/dedalo/media')],
			),
			// a manifest older than `planned`: the re-render writes the places in
			writableRootsRefusal(file('predates.json', manifest({ planned: undefined })), [
				media('/data/elsewhere/media'),
			]),
		];
		const emitted = refusals.map((text, at) => ({
			emitter: `boot refusal ${at}`,
			text: text ?? '',
		}));
		for (const { emitter, text } of emitted) expect(text, emitter).toContain('--refresh-units');
		expect(offending(emitted, [INSTALL_FOLDER])).toEqual([]);
	});

	test('(d2) the verb itself: its refusal names the bootstrap form, never a file of the instance', () => {
		const host = sceneHost(base);
		let refusal = '';
		try {
			refreshUnitsVerb(INSTANCE, {
				fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
				readRecord: readRecordOver(host),
				systemctl: () => undefined,
				source: host.source,
				stageRoot: join(host.root, VERIFIED_STAGE_ROOT),
				stageUid: process.getuid?.() ?? 0,
				lockRun: () => () => undefined,
			});
		} catch (error) {
			refusal = (error as Error).message;
		}
		expect(refusal).toContain('sudo sh install.sh --release');
		// the owner-approved relative spelling, exact, and the rule next to it
		expect(holdsBootstrapRule(refusal)).toBe(true);
		expect(
			offending(
				[{ emitter: 'verb refusal', text: refusal }],
				[`/home/ded_${INSTANCE}`, host.source],
			),
		).toEqual([]);
		expect(bootstrapRefusalSeen.has('verb refusal')).toBe(true);
	});

	test("(d3) the engine's bootstrap lines: each spelling exact, the rule beside it", () => {
		const used = new Set<string>();
		const found = EMITTED_BOOTSTRAP.flatMap(({ page, text }) =>
			docsOffences(page, text, used, false, BOOTSTRAP_EMITTED),
		);
		expect(found).toEqual([]);
		// every line names the bootstrap (none is vacuous), and every listed spelling is live
		for (const { page, text } of EMITTED_BOOTSTRAP) {
			expect([page, sudoCommandsIn(text).length > 0]).toEqual([page, true]);
		}
		expect(BOOTSTRAP_EMITTED.filter((spelling) => !used.has(spelling))).toEqual([]);
		for (const { text } of EMITTED_BOOTSTRAP) expect(holdsBootstrapRule(text)).toBe(true);
		// an altered spelling, a dropped rule: red
		expect(
			docsOffences(
				'x',
				`sudo sh ./install.sh. ${BOOTSTRAP_RULE}`,
				new Set(),
				false,
				BOOTSTRAP_EMITTED,
			),
		).toHaveLength(1);
		expect(
			docsOffences(
				'x',
				'sudo sh install.sh (the same arguments)',
				new Set(),
				false,
				BOOTSTRAP_EMITTED,
			),
		).toEqual([`x: a bootstrap spelling without the rule: ${BOOTSTRAP_RULE}`]);
	});

	test('(e) the docs: no sudo command runs a file of an instance folder, and none names the retired in-tree script', () => {
		const docs = OPERATOR_TEXTS.filter(({ page }) => !page.startsWith('deploy/'));
		const used = new Set<string>();
		const found = docs.flatMap(({ page, text }) => docsOffences(page, text, used));
		expect(docs.length).toBeGreaterThan(50);
		expect(found).toEqual([]);
		expect(
			DOCS_EXEMPT.flatMap(({ commands }) => commands).filter((command) => !used.has(command)),
		).toEqual([
			'sudo deploy/dedalo-image-updater.sh install-units [--stack-dir DIR] [--user NAME]',
			'sudo deploy/dedalo-image-updater.sh uninstall-units',
		]);
		for (const { reason } of DOCS_EXEMPT) expect(reason.length).toBeGreaterThan(10);
		// the bootstrap exemption: exact spellings, and the rule beside them
		expect(docsOffences('x', `sudo sh install.sh\n${BOOTSTRAP_RULE}`)).toEqual([]);
		expect(
			docsOffences('x', `# sudo sh install.sh\n# ${BOOTSTRAP_RULE.replace(' never', '\n# never')}`),
		).toEqual([]);
		expect(docsOffences('x', 'sudo sh install.sh')).toEqual([
			`x: a bootstrap spelling without the rule: ${BOOTSTRAP_RULE}`,
		]);
		expect(docsOffences('x', `sudo sh install.sh --route docker\n${BOOTSTRAP_RULE}`)).toHaveLength(
			1,
		);
		expect(docsOffences('x', `sudo sh ./install.sh\n${BOOTSTRAP_RULE}`)).toHaveLength(1);
		expect(BOOTSTRAP_SPELLINGS.filter((spelling) => !used.has(spelling))).toEqual([]);
	});

	test('(g) the shipped deploy/ files and install.sh: every operator sudo line in them, judged like the docs', () => {
		const texts = OPERATOR_TEXTS.filter(({ page }) => page.startsWith('deploy/'));
		expect(texts.length).toBeGreaterThan(10);
		// the anti-vacuity: the headers that tell an operator to copy a script in are read
		const commands = texts
			.flatMap(({ text }) => sudoCommandsIn(text))
			.filter((c) => runsAsRoot(c.tokens));
		expect(commands.filter((c) => c.tokens[1] === 'install').length).toBeGreaterThan(5);
		const used = new Set<string>();
		expect(texts.flatMap(({ page, text }) => docsOffences(page, text, used))).toEqual([]);
		// install.sh is OUTSIDE the census corpus (its own SRC is the script's variable):
		// it trusts no safe root — judged untrusted, and a safe-rooted operand in it is red
		expect(
			docsOffences('install.sh', readFileSync(join(REPO_ROOT, 'install.sh'), 'utf8'), used, false),
		).toEqual([]);
		expect(docsOffences('x', 'sudo sh "$SRC"/deploy/x.sh', new Set(), false)).toHaveLength(1);
		expect(docsOffences('x', 'sudo sh "$SRC"/deploy/x.sh')).toEqual([]);
		expect([...used].sort()).toEqual([
			'sudo deploy/dedalo-image-updater.sh install-units [--stack-dir DIR] [--user NAME]',
			'sudo deploy/dedalo-image-updater.sh uninstall-units',
			'sudo sh install.sh …',
		]);
	});

	test('(e+g) the allowlist is live: every safe root is one some root operand of the docs or deploy/ starts from', () => {
		expect(OPERATOR_TEXTS.length).toBeGreaterThan(100);
		const roots = new Set(
			OPERATOR_TEXTS.flatMap(({ text }) => sudoCommandsIn(text))
				.filter((command) => runsAsRoot(command.tokens))
				.flatMap((command) => namedPaths(command))
				.filter((path) => !path.startsWith('/') && rootedOffence(path) === null)
				.map((path) => `$${/^\$\{?([A-Z_]+)/.exec(path)?.[1]}`),
		);
		expect(Object.keys(SAFE_ROOTS).filter((root) => !roots.has(root))).toEqual([]);
		for (const reason of Object.values(SAFE_ROOTS)) expect(reason.length).toBeGreaterThan(10);
	});

	test('(e+g) the program grammars are live: every listed program and word is one some root command of the corpus holds', () => {
		const used = new Set<string>();
		const commands = OPERATOR_TEXTS.flatMap(({ text }) => sudoCommandsIn(text)).filter((command) =>
			runsAsRoot(command.tokens),
		);
		expect(commands.length).toBeGreaterThan(100);
		for (const command of commands) namedPaths(command, used);
		// sudo's value options over EVERY command (`sudo -u <user>` is no root command)
		for (const { text } of OPERATOR_TEXTS) {
			for (const { tokens } of sudoCommandsIn(text)) programIndex(tokens, used);
		}
		const listed = [
			...Object.entries(PROGRAM_GRAMMARS).flatMap(([program, { words, nameOptions }]) => [
				program,
				...(words ?? []).map((word) => `${program} ${word}`),
				...(nameOptions ?? []).map((option) => `${program} ${option}`),
			]),
			...[...SUDO_VALUE_OPTIONS].map((option) => `sudo ${option}`),
		];
		expect(listed.filter((entry) => !used.has(entry))).toEqual([]);
		for (const { reason } of Object.values(PROGRAM_GRAMMARS))
			expect(reason.length).toBeGreaterThan(10);
	});

	test('(e+g) the safe roots are judged by their bindings: each bound somewhere, every binding root-owned', () => {
		// THE SAME corpus rule A trusts (operator_text_corpus.ts): every text whose `$SRC/…` is
		// trusted has its bindings censused; install.sh and the emitted lines trust none (leg g, offending)
		expect(OPERATOR_TEXTS.some(({ page }) => page === 'engineering/TRIPWIRES.md')).toBe(true);
		const census = OPERATOR_TEXTS.map(({ page, text }) => ({ page, ...keyCensus(text) }));
		expect(census.length).toBeGreaterThan(100);
		// binary files are dropped ONCE, in the corpus: a NUL-holding buffer is not text
		expect(isText(new Uint8Array([0x89, 0x53, 0x52, 0x43, 0x00]))).toBe(false);
		expect(isText(new TextEncoder().encode('SRC=/x'))).toBe(true);
		expect(OPERATOR_TEXTS.some(({ page }) => page.endsWith('.png'))).toBe(false);
		expect(
			census.flatMap(({ page, offences }) => offences.map((line) => `${page}:${line}`)),
		).toEqual([]);
		// every key bound by a listed spelling, every listed spelling used somewhere (stale: red)
		expect(staleSpellings(census.flatMap(({ used }) => [...used]))).toEqual([]);
		// a corpus that no longer uses two of them: both stale
		expect(staleSpellings([...keyCensus('ROOT_BIN_DIR=/opt/dedalo/bin').used])).toHaveLength(2);
		for (const key of BOUND_KEYS)
			expect(
				BINDING_SPELLINGS.some(({ spelling }) => spelling.startsWith(`${key}=`)),
				key,
			).toBe(true);
		for (const { reason } of BINDING_SPELLINGS) expect(reason.length).toBeGreaterThan(10);
		// every `$`-root of SAFE_ROOTS is one of the bound keys
		for (const root of Object.keys(SAFE_ROOTS))
			expect(BOUND_KEYS as readonly string[]).toContain(root.replace(/^\$/, ''));
		const red = (text: string) => keyCensus(text).offences;
		// planted GREEN: the manual's real forms, plain reads, the placeholder token
		for (const { spelling } of BINDING_SPELLINGS) expect(red(spelling), spelling).toEqual([]);
		expect(
			red('    DEDALO_USER=dedalo INSTANCE_DIR=/opt/dedalo/app ROOT_BIN_DIR=/opt/dedalo/bin'),
		).toEqual([]);
		expect(red('`ROOT_BIN_DIR=/opt/dedalo/bin`), FROM')).toEqual([]);
		expect(red('PIN=$(cat "$SRC/.bun-version") ; ls "${REL}"/tree $ROOT_BIN_DIR/x')).toEqual([]);
		expect(red('ExecStart=@ROOT_BIN_DIR@/bun run src/server.ts')).toEqual([]);
		expect(keyCensus('ROOT_BIN_DIR=/opt/dedalo/bin').used.size).toBe(1);
		// planted RED — every spelling of reviews 5 and 6, and an unlisted but sound one
		for (const text of [
			'SRC="$REL"/../../home/x',
			'SRC=$(cd "$REL"; cd ~ded_x; pwd)',
			'SRC=$(cd "$REL"; cd; pwd)',
			'SRC=${REL:-/home/x}/tree',
			'SRC=/home/x/dedalo # from $REL',
			'SRC=/opt/a; ls "$REL"',
			'SRC+=/x',
			'SRC="$REL"/tree',
			'ROOT_BIN_DIR=/usr/local/sbin',
			'ROOT_BIN_DIR=/opt/dedalo/bin/../../../home/ded_x',
			'ROOT_BIN_DIR=/opt/dedalo/bin;/home/ded_x/run',
			'export "ROOT_BIN_DIR=/opt/dedalo/bin /home/ded_x"',
			'REL=/var/lib/dedalo-install/release-by-hand/../../home/x',
			'while read -r SRC; do',
			'    read -r SRC',
			'read -p "dir: " SRC',
			'  for SRC in /home/ded_x; do',
			'then for SRC in /x; do',
			'select SRC in a b',
			': "${ROOT_BIN_DIR:=/home/ded_x/bin}"',
			'echo ${SRC=/home/x}',
			'${SRC#/x}',
			'${#SRC}',
			'mapfile -t SRC < f',
			'readarray SRC',
			'getopts ab SRC',
			'declare -n SRC=HOME',
			'export SRC',
			'local REL',
			'printf -v SRC %s /home/x',
			'the SRC copy',
			'`ROOT_BIN_DIR`',
			'REL["relations/save.ts"]',
		])
			expect(red(text).length, text).toBeGreaterThan(0);
		// a second, unlisted binding beside a listed one is still red
		expect(red('ROOT_BIN_DIR=/opt/dedalo/bin ROOT_BIN_DIR=/home/ded_x')).toHaveLength(1);
		// words that only CONTAIN a key are not it
		expect(red('DEDALO_SRC=/x MY_REL=/y RELEASE SRCS @ROOT_BIN_DIR@')).toEqual([]);
	});

	test('(e) a safe-rooted operand may not climb out of its root or expand further', () => {
		expect(docsOffences('p', 'sudo sh "$SRC"/deploy/x.sh')).toEqual([]);
		expect(docsOffences('p', 'sudo sh "${SRC}"/deploy/x.sh')).toEqual([]);
		for (const operand of [
			'$SRC/../x',
			'$SRC/deploy/../../x',
			'${SRC:-/home/ded_x}/x.sh',
			'${SRC#/x}/x.sh',
			'$SRC/$(echo y)/x.sh',
			'$SRC/$HOME/x.sh',
			'$SRCX/x.sh',
			'$ROOT_BIN_DIR/../x',
		])
			expect(docsOffences('p', `sudo sh ${operand} /b/`), operand).toHaveLength(1);
	});

	test('(f) census: every file naming a sudo command is enrolled or exempt with a reason', () => {
		const expected = [...ENROLLED, ...Object.keys(EXEMPT)].sort();
		expect(censusFiles()).toEqual(expected);
		for (const reason of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(10);
	});
});

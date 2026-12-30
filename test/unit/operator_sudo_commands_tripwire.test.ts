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
 * RELATIVE one is an offence whatever `cd` precedes it (a `provision <verb>` a page
 * writes without `sudo` is judged as root's too, RDA-884; rule A: no directory is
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
import { dirname, join, normalize, relative } from 'node:path';
import { parse } from '@babel/parser';
import { notFinishedSentence, notInstalledSentence } from '../../src/config/install_state.ts';
import { BOOTSTRAP_RULE, unitsRefreshCommand } from '../../src/config/units_refresh_command.ts';
import { accessModeNotes } from '../../src/core/area_maintenance/widgets/media_control.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { PRODUCTION_NOT_ROOT_SENTENCE } from '../../src/core/install/host/host_executor.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { recordedPlanContext } from '../../src/core/install/host/production/instance_record.ts';
import { ROOT_REQUIRED_SENTENCE } from '../../src/core/install/host/production/preflight.ts';
import { PUBLICATION_HOST_NOT_ROOT_SENTENCE } from '../../src/core/install/host/production/publication_host_verb.ts';
import { REFRESH_UNITS_NOT_ROOT_SENTENCE } from '../../src/core/install/host/production/refresh_units_cli.ts';
import {
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from '../../src/core/install/host/production/refresh_units_verb.ts';
import { TEMPLATE_PROVENANCE_PATH } from '../../src/core/install/host/production/release_provenance.ts';
import { refreshInstanceUnits } from '../../src/core/install/host/production/units_refresh.ts';
import type { CommandRunner, RecordedResponse } from '../../src/core/install/host/runner.ts';
import { writableRoots } from '../../src/core/install/host/systemd/render.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import {
	PUBLICATION_HOST_ALONE_SENTENCE,
	productionIdentityDefaults,
	REFRESH_UNITS_ALONE_SENTENCE,
} from '../../src/core/install/install_plan.ts';
import { PRODUCTION_PRIVILEGE_DETAIL } from '../../src/core/install/probes.ts';
import { sameAsCommand } from '../../src/core/install/screen_model.ts';
import { DONE_TEXT, NOTICE_TEXT } from '../../src/core/install/screen_text.ts';
import {
	type ConfiguredWritablePath,
	pathUnderRoot,
	writableRootsRefusal,
} from '../../src/core/install/writable_roots.ts';
import { oneMachineInstall, type PanelDraft } from '../../src/core/publication_host/drafts.ts';
import type { HostUnitsState } from '../../src/core/update/run/host_units.ts';
import { readHostUnitsState } from '../../src/core/update/run/host_units.ts';
import type { RunJournal } from '../../src/core/update/run/journal.ts';
import { RUN_VERIFY_PREDICATES, type VerifyReads } from '../../src/core/update/run/verify.ts';
import { type AstNode, NOT_CODE_KEYS } from '../helpers/ast_walk.ts';
import {
	BUN_PIN,
	freshRequest,
	hostResponses,
	INSTANCE,
	productionPlan,
	REPO_ROOT,
	runHost,
	SCRATCH_DIR,
	scratchFilePaths,
	systemdTemplateNames,
	UNIT_RAN,
} from '../helpers/install_host_scratch.ts';
import {
	emitterSourceFiles,
	installerShellText,
	isText,
	labelCatalogFiles,
	operatorTexts,
	sudoEmitterFiles,
} from '../helpers/operator_text_corpus.ts';
import {
	plantEarlierShipped,
	plantRuntime,
	plantStaleSibling,
	readRecordOver,
	SCENE_VARIANT,
	sceneHost,
} from '../helpers/refresh_units_scene.ts';

const VARIANT = SCENE_VARIANT;
const SIBLING = 'zzsudosib';
const base = mkdtempSync(join(tmpdir(), 'dedalo_operator_sudo_'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** THE VERB, as an offered command must be exactly (any instance name, or the `<i>` placeholder). */
const VERB =
	/^sudo sh install\.sh --release "\$URL" --release-sha256 "\$SHA" -- --route production --instance (?:[a-z][a-z0-9_]*|<i>) --refresh-units$/;

/** THE VERB as a printed LINE: the command, then the rule as its trailing comment (tenth review #1). */
const VERB_LINE = new RegExp(
	`${VERB.source.slice(0, -1)}  # ${BOOTSTRAP_RULE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
);

/**
 * THE VERB is judged by its ONE exact spelling (src/config/units_refresh_command.ts),
 * never operand by operand: its `$URL` / `$SHA` are the bootstrap's values, which
 * it verifies (the archive's sha256) before anything runs. It IS a bootstrap line:
 * the text that holds it holds the rule too.
 */
function isTheVerb({ tokens }: { tokens: readonly string[] }): boolean {
	return VERB.test(tokens.join(' '));
}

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
		// `.` / `..` are operands (`--cwd .`), not a sentence's punctuation
		const token = /^\.\.?$/.test(raw) ? raw : raw.replace(/[`),.;:]+$/, '');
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

const SUDO_AT = /(?:^|[\s`'"(|;&])sudo\s/g;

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
			// `a|sudo sh` and `a | sudo sh` alike; in a markdown table row a bare `|` is a cell
			// border and a pipe is written `\|`
			const tableRow = line.trimStart().startsWith('|');
			commands.push({
				tokens: cutCommand(line.slice(at)),
				piped: tableRow ? before.endsWith('\\|') : before.endsWith('|') && !before.endsWith('||'),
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
	/**
	 * A shell (rule C): it runs ONE script operand, which must be a judged in-tree file
	 * (`$SRC/…`, the verified release copy) — no option at all (`-c`, `-s`, `-o x -c`…),
	 * no stdin (a pipe, a heredoc), no other script (a downloaded one included).
	 */
	script?: true;
	/** An interpreter whose short options could carry inline code (`-e`, `-pe`): every short option red, and no code on stdin. */
	noShortOptions?: true;
	/** Options that make it run another command or inline code (`find -exec`, `bun --eval`): red. */
	refuses?: readonly string[];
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
	chmod: { first: true, reason: 'the first operand is the MODE' },
	cp: { reason: 'copies: every operand is a judged path' },
	curl: {
		nameOptions: ['--proto', '--proto-redir'],
		reason:
			'fetches: a URL is no path; the `-o` file and the `--unix-socket` path are judged; `--proto` / `--proto-redir` take a protocol list',
	},
	rm: { reason: 'removes: every operand is a judged path' },
	tee: { reason: 'writes stdin into its operands: every operand is a judged path' },
	cat: { reason: 'reads its operands: every operand is a judged path' },
	head: { reason: 'reads its operands: every operand is a judged path' },
	test: { reason: 'tests its operands (`-s`): every operand is a judged path' },
	sha256sum: { reason: 'digests its operands as data: every operand is a judged path' },
	cmp: { reason: 'compares its operands as data: every operand is a judged path' },
	unzip: { reason: 'extracts the archive operand into the `-d` folder: both judged paths' },
	readlink: { reason: 'resolves its operands: every operand is a judged path' },
	restorecon: { reason: 'relabels its operands: every operand is a judged path' },
	'update-ca-certificates': { reason: "rebuilds the system trust store from root's own /etc tree" },
	'update-ca-trust': { reason: "rebuilds the system trust store from root's own /etc tree" },
	ss: { names: true, reason: 'socket statistics: its operands are filter words' },
	apachectl: {
		names: true,
		reason: "Apache's control: its operands are its own subcommands (`-t`)",
	},
	semodule: { names: true, reason: 'SELinux module names (a module FILE is named with a `/`)' },
	sh: {
		script: true,
		reason: 'a shell: rule C lets it run only a `$SRC/…` script, with no option and no stdin',
	},
	find: {
		refuses: ['-exec', '-execdir', '-ok', '-okdir', '-delete'],
		reason: 'lists paths; never runs or deletes',
	},
	'/usr/local/src/mod_h264_streaming-3.0.0/configure': {
		reason:
			"the H.264 module's configure script, in the root-owned build directory the page creates",
	},
	'/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh': {
		reason:
			"the PGDG repository script the distribution's postgresql-common package installs (root's own /usr tree)",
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
		noShortOptions: true,
		refuses: ['--eval', '--print'],
		cwdOption: '--cwd',
		reason:
			'bun subcommands and package.json script names, resolved in the `--cwd` it names (a root-owned copy), and the provisioner verbs; `--instance` takes an instance name',
	},
	make: {
		words: ['install'],
		cwdOption: '-C',
		reason: 'a make target, resolved in the `-C` directory it names',
	},
	'/usr/pgsql-18/bin/postgresql-18-setup': {
		words: ['initdb'],
		reason: "the setup script's subcommand",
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

/** sudo's options that carry their value in the same word (`--preserve-env=<names>`): EXACT, each live (stale = red). */
const SUDO_PREFIX_OPTIONS: readonly string[] = ['--preserve-env='];

/** A doc placeholder word (`<instance>`, `<install folder>`): text to fill in, never a redirection. */
const PLACEHOLDER = /^<[a-z][^<>]*>`?$/;

/** The operands that name stdin (`-`, its device paths): code piped in, to an interpreter or a shell. */
const STDIN_OPERANDS: ReadonlySet<string> = new Set([
	'-',
	'/dev/stdin',
	'/dev/fd/0',
	'/proc/self/fd/0',
]);

/** The in-tree script a root shell may run: the verified release copy, `$SRC/…`. */
const SCRIPT_ROOT = /^\$(?:SRC|\{SRC\})\//;

/**
 * RULE C (ninth review: an ALLOWLIST, fail closed by construction) — ROOT RUNS ONLY A
 * LISTED PROGRAM, AND NEVER AN INLINE SCRIPT. After sudo's own options (a CLOSED set:
 * `SUDO_VALUE_OPTIONS`, `SUDO_PREFIX_OPTIONS`; any other — `-i`, `-s`, `--shell`, `-Es` —
 * is red) and its assignments, the program must be a key of `PROGRAM_GRAMMARS`, exactly
 * (an absolute path or a listed name); any other is red — so a program that runs another
 * command (`timeout`, `nice`, `env`, `su`, `xargs`, `chroot`, `runuser -u root`…) is red
 * by being absent. A listed program may still refuse options (`find -exec`), and a shell
 * runs only a `$SRC/…` script with no option and no stdin. The cutter models no quoting,
 * so nothing a script hides inside quotes can reach root unjudged.
 * A command run as another user (`sudo -u <user> sh -c …`) is no root command.
 */
function ruleCOffence(
	{ tokens, piped }: SudoCommand,
	used: Set<string> = new Set(),
): string | null {
	const at = programIndex(tokens);
	for (let index = 1; index < at; index += 1) {
		const option = tokens[index] ?? '';
		if (ASSIGNMENT.test(option)) continue;
		if (SUDO_VALUE_OPTIONS.has(option)) {
			index += 1;
			continue;
		}
		const prefix = SUDO_PREFIX_OPTIONS.find((allowed) => option.startsWith(allowed));
		if (prefix !== undefined) {
			used.add(`sudo ${prefix}`);
			continue;
		}
		return `sudo ${option}: not an allowed sudo option (rule C)`;
	}
	const words = tokens.map(shellWord);
	const program = words[at] ?? '';
	const grammar = PROGRAM_GRAMMARS[program];
	if (grammar === undefined) return `${program || '(none)'}: not a listed root program (rule C)`;
	const args = words.slice(at + 1);
	// a redirection from a file or a heredoc; a doc placeholder (`<instance>`) is none
	const stdin = piped === true || args.some((arg) => /^\d*</.test(arg) && !PLACEHOLDER.test(arg));
	const refused = args.find((arg) =>
		grammar.refuses?.some((option) => arg === option || arg.startsWith(`${option}=`)),
	);
	if (refused !== undefined)
		return `${program} ${refused}: runs another command or inline code (rule C)`;
	if (grammar.noShortOptions === true || grammar.script === true) {
		// stdin is code to an interpreter or a shell, whatever else it is given (tenth review #5)
		if (stdin) return `${program}: code on stdin (rule C)`;
		const device = args.find((arg) => STDIN_OPERANDS.has(arg));
		if (device !== undefined) return `${program} ${device}: code on stdin (rule C)`;
	}
	if (grammar.noShortOptions === true) {
		const short = args.find((arg) => /^-[^-]/.test(arg));
		if (short !== undefined)
			return `${program} ${short}: a short option could carry inline code (rule C)`;
	}
	if (grammar.script === true) {
		const option = args.find((arg) => arg.startsWith('-'));
		if (option !== undefined) return `${program} ${option}: a root shell takes no option (rule C)`;
		if (stdin) return `${program}: a script on stdin (rule C)`;
		if (!SCRIPT_ROOT.test(args[0] ?? '')) {
			return `${program} ${args[0] ?? '(stdin)'}: a root shell runs only a $SRC/… script (rule C)`;
		}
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
		const decoded = jsonStringsOr(text);
		for (const command of sudoCommandsIn(decoded)) {
			if (!runsAsRoot(command.tokens)) continue;
			// the EXACT spellings first (an exemption is a whole command, byte for byte);
			// the verb IS a bootstrap line: its text carries the rule (tenth review #1)
			if (isTheVerb(command)) {
				if (!holdsBootstrapRule(decoded)) {
					found.push({
						emitter,
						command: command.tokens.join(' '),
						path: 'the verb without the rule',
					});
				}
				continue;
			}
			if (command.tokens.join(' ') === BOOTSTRAP_REFUSAL) {
				bootstrapRefusalSeen.add(emitter);
				continue;
			}
			const inline = ruleCOffence(command);
			if (inline !== null) {
				found.push({ emitter, command: command.tokens.join(' '), path: inline });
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
	'src/config/units_refresh_command.ts',
	'src/core/install/host/host_executor.ts',
	'src/core/install/host/production/publication_host_verb.ts',
	'src/core/install/host/production/refresh_units_verb.ts',
	'src/core/install/host/production/units_refresh.ts',
	'src/core/install/probes.ts',
	'scripts/install_main.ts',
];

/** Files that name `sudo` for something else — none can name an instance file. */
const EXEMPT: Readonly<Record<string, string>> = {
	'src/core/publication_host/pair_flow.ts':
		'the publication machine (another host): `sudo cat <credential>` of its own agent',
	'src/core/publication_host/one_machine_steps.ts':
		'names one sudo: `sudo -i`, the interactive root shell the panel’s other steps are typed in — judged with them by (d5) judgePublicationHostBlock',
	'src/core/publication_host/pair_command.ts':
		'`sudo -u <the account that runs Dédalo>` — the pair command, filled in: runs as that account, never root (the panel note, the unknown-host refusal and the re-pair log lines all print this one)',
	'client/dedalo/core/area_maintenance/widgets/update_code/js/render_update_status.js':
		"the docker route: `./deploy/dedalo-image-updater.sh` in the OPERATOR's checkout (no service user owns it)",
	'src/core/install/dev_trust.ts': 'developer route: the system CA tools (no instance dir exists)',
	'src/core/install/dev_certificate.ts':
		'developer route: the system CA tools (no instance dir exists)',
	'src/core/install/dev_serve.ts': 'developer route: `sudo … --resume` of the installer',
	'src/core/install/install_probe_client.ts': 'a comment on a sudo-run installer (no command)',
	'src/core/install/host/production/identity_rules.ts':
		'production: groupadd / usermod of the service account (no file of the instance is named)',
	'src/core/install/host/production/database.ts':
		'`sudo -u postgres dropdb|dropuser` of what a kept database left: PostgreSQL’s account, never root',
	'src/core/install/project_media.ts':
		'chown -R / chmod -R of the project’s media: neither follows a link inside the tree, and neither runs a file',
	'src/core/install/host/production/tls.ts':
		'the system CA tools (update-ca-certificates / update-ca-trust)',
	'src/core/install/host/tls_trust.ts':
		'the system CA tools (update-ca-certificates / update-ca-trust)',
	'src/core/install/host/stack/preflight.ts': 'docker route: systemctl / usermod of docker',
	'src/core/install/host/stack/up.ts': 'docker route: `sudo ss -tlnp`',
	'src/core/install/host/stack/health.ts': 'docker route: the system CA tools',
	// the publication packages (RDA-1571)
	'publication/host_agent/deploy/install.sh':
		'the publication machine: runs the package’s own `sh deploy/install.sh`, from the folder root unpacked',
	'publication/host_agent/src/exec.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/agent_runtime.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/apply.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/layout.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/plan.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/init/observe.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/init/types.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/init/parse/sudoers.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/render/sudoers.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/render/unit_agent.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/rules/txn.ts':
		'comments on sudo or on the agent’s own grant: no command for an operator',
	'publication/host_agent/src/provision/init/compare.ts':
		'the work checkout’s dependencies, reinstalled as the checkout’s owner, never root',
	'publication/host_agent/src/provision/init/pair.ts':
		'the publication machine: `sudo cat` of the agent’s own token, piped to the pair command run as the engine’s user',
	'publication/host_agent/src/provision/render/engine_fragment.ts':
		'`sudo cat` of the agent’s own token; its rendered copy under deploy/examples is judged by (e)',
	'publication/site_builder/deploy/probes/lead1b_pid1_probe.sh':
		'a developer’s probe, copied by hand to a scratch host',
	'publication/site_builder/deploy/probes/provisioned_site_probe.sh':
		'a probe a maintainer runs as root from root’s own copy of the package',
	'publication/site_builder/src/provision/link_owner.ts':
		'the system package to update when its chown follows links (apt-get): no program of an instance is run',
	'publication/site_builder/src/provision/selinux.ts':
		'the copy of a root-owned Bun and the labels (install, semanage, restorecon): no program of an instance is run',
	'publication/site_builder/src/provision/render/engine_fragment.ts':
		'the pairing fragment: its rendered copy under deploy/examples is judged by (e) (RDA-1571)',
	'scripts/ci/instance_tier.sh': 'a comment on the drill runner (no sudo reaches a host)',
	'scripts/publication_host_init_drill.ts': 'a drill on a scratch publication machine',
	'scripts/publication_host_pair.ts': 'the publication machine pairing (`sudo -u`)',
	'scripts/site_builder_pair.ts':
		'the site-builder pairing: `sudo cat` of the credential, piped into `sudo -u <engine user>`',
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
const PROBE = 'zzsudoprobe';
const DEFAULT_FOLDER_PREFIX = productionIdentityDefaults(PROBE).install_dir.slice(0, -PROBE.length);

/**
 * What may stand where the instance name stands in an operand: a name, or — on a page
 * that writes the name as a variable or a placeholder — `$I`, `${I}`, `<i>`,
 * `<instance>`. A literal `$I` in an absolute operand (`/srv/dedalo/$I`) is the
 * instance's own place, judged like `/srv/dedalo/prado` (D6: the gap a literal-name
 * wildcard left open).
 */
const INSTANCE_SLOT = '(?:[a-z][a-z0-9_]*|\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?|<[a-z][^<>/]*>)';

/** The render's writable roots, the instance name a wildcard: `^<root>(/|$)`. */
function renderedWritable(): RegExp[] {
	const { plan } = productionPlan(VARIANT);
	const instance = plan.answers.instance;
	return writableRoots(instancePaths(plan.answers, BUN_PIN), plan.answers).map((root) => {
		const parts = root.split(instance).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
		return new RegExp(`^${parts.join(INSTANCE_SLOT)}(?:/|$)`);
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
	$SRC: "the release copy root owns and placed (manual_install.md host_runtime): the archive verified against its sha256, or the operator's own checkout, which the page says is NOT verified (unsigned tags) — the gate certifies ownership and placement, not provenance",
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

/**
 * RULE A, AN UNBOUND EXPANSION (D6 review #4): an absolute operand that still holds an
 * expansion after the page's declared variables were resolved (the instance slot `$I`
 * aside) names a place the gate cannot know — `/home/$U/…` is wherever `$U` points.
 * Red, UNLESS the literal text before the first expansion lies under one of these
 * root-owned trees, whose every child is root's (a `..` in the operand is red there
 * too). Residual, named: the VALUE of the expansion itself could hold `../` — the
 * pages compute these from the verified release or the kernel. A listed prefix no
 * operand uses is red (stale).
 */
const EXPANSION_SAFE_PREFIXES: Readonly<Record<string, string>> = {
	'/var/lib/dedalo-install/':
		"the installer's root-only state root (0700): the staged runtimes and release hand-over",
	'/opt/dedalo/bun/': "root's pinned Bun runtimes, one directory per version (bun_runtime.md)",
	'/etc/systemd/system/':
		"systemd's root-owned unit directory: the unit file name is the expansion",
	'/proc/': "the kernel's process table: a pid's exe link, read only",
};

/** The unbound-expansion offence of an absolute operand, or null. */
function unboundExpansion(path: string): string | null {
	const normalized = instanceNormalized(path);
	const at = normalized.search(/[$`]/);
	if (at < 0) return null;
	const prefix = Object.keys(EXPANSION_SAFE_PREFIXES).find((root) =>
		normalized.slice(0, at).startsWith(root),
	);
	if (prefix === undefined) return `${path} (an unbound expansion outside a root-owned tree)`;
	if (normalized.split('/').includes('..')) return `${path} (climbs out of ${prefix})`;
	usedExpansionPrefixes.add(prefix);
	return null;
}

/** The expansion-safe prefixes some judged operand used (the liveness leg reads it). */
const usedExpansionPrefixes = new Set<string>();

/** One operand's offence, or null: inside an account-writable place, or rule A. */
function operandOffence(path: string, judged: AccountWritable, trusted = true): string | null {
	if (path.startsWith('/')) {
		if (underAccountWritable(path, judged)) return path;
		return unboundExpansion(path);
	}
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
			"the root-owned release tree under $REL (the archive unpacked after its sha256 check, or root's copy of the operator's unverified checkout): the directory holding scripts/install.ts",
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
	// RCX-078: the one-machine publication-host verb, from the release archive by "$URL"/"$SHA"
	'sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --publication-host <instance> --draft /root/<instance>.draft.json',
	'sudo sh install.sh for production',
	'sudo sh install.sh …',
	'sudo sh install.sh --route production --instance <i> --resume',
	'sudo sh install.sh --release \\"$URL\\" --release-sha256 \\"$SHA\\" -- --route production --instance @@INSTANCE@@ --refresh-units',
	'sudo --preserve-env=DEDALO_INSTALL_ROOT_PASSWORD sh install.sh -- --route production --instance archive --entity archive --server-name archive.example.org --letsencrypt-email it@example.org --execute',
	'sudo --preserve-env=DEDALO_INSTALL_ROOT_PASSWORD sh install.sh -- --route production --instance prado --entity prado --server-name dedalo.example.org --letsencrypt-email it@example.org --execute',
	// An existing project (installer_reference.md, migrating_from_v6.md).
	'sudo --preserve-env=DEDALO_INSTALL_ROOT_PASSWORD sh install.sh -- --route production --instance prado --server-name dedalo.example.org --letsencrypt-email ops@example.org --project existing --project-backup /srv/transfer/dedalo_prado.custom.backup --project-config v7_env --project-config-path /srv/transfer/.env --media-path /data/media --execute',
	'sudo --preserve-env=DEDALO_INSTALL_ROOT_PASSWORD sh install.sh -- --route production --instance prado --server-name dedalo.example.org --letsencrypt-email ops@example.org --project existing --project-backup /srv/transfer/dedalo_v6_migrated.custom.backup --project-config v6_config --project-config-path /srv/transfer/dedalo_v6/config --media-path /data/media --execute',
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
	{
		page: 'host/production/preflight.ts ROOT_REQUIRED_SENTENCE',
		text: ROOT_REQUIRED_SENTENCE,
	},
	{
		page: 'host/host_executor.ts PRODUCTION_NOT_ROOT_SENTENCE',
		text: PRODUCTION_NOT_ROOT_SENTENCE,
	},
	{
		page: 'install_plan.ts REFRESH_UNITS_ALONE_SENTENCE',
		text: REFRESH_UNITS_ALONE_SENTENCE,
	},
	{
		page: 'host/production/refresh_units_cli.ts',
		text: REFRESH_UNITS_NOT_ROOT_SENTENCE,
	},
	{
		page: 'install_plan.ts PUBLICATION_HOST_ALONE_SENTENCE',
		text: PUBLICATION_HOST_ALONE_SENTENCE,
	},
	{
		page: 'host/production/publication_host_verb.ts PUBLICATION_HOST_NOT_ROOT_SENTENCE',
		text: PUBLICATION_HOST_NOT_ROOT_SENTENCE,
	},
	{
		page: 'probes.ts PRODUCTION_PRIVILEGE_DETAIL',
		text: PRODUCTION_PRIVILEGE_DETAIL,
	},
	{
		page: 'screen_text.ts reviewRoot',
		text: NOTICE_TEXT.reviewRoot,
	},
	{
		page: 'screen_text.ts productionQuitRoot (install_main)',
		text: NOTICE_TEXT.productionQuitRoot,
	},
	{
		page: 'screen_text.ts writtenNext',
		text: DONE_TEXT.writtenNext('production'),
	},
	{
		page: 'screen_text.ts keptAnswers',
		text: DONE_TEXT.keptAnswers('/root/answers.json', 'production').join('\n'),
	},
];
/** Their spellings, EXACT (a new or altered one is red; a listed one no line holds is red). */
const BOOTSTRAP_EMITTED: readonly string[] = [
	'sudo sh install.sh',
	'sudo sh install.sh --route production --instance <i> --resume',
	'sudo sh install.sh --release <archive> --release-sha256 <sha256> -- --route production --instance <i> --refresh-units',
	'sudo sh install.sh --release <archive> --release-sha256 <sha256> -- --publication-host <instance> --draft <file>',
	'sudo sh install.sh --answers <file>',
	'sudo sh install.sh --answers /root/answers.json',
];

/** The spellings a failed production run's hint (unserved and served) and the kept-answers command print (leg d4, outcome). */
const BOOTSTRAP_OUTCOME: readonly string[] = [
	'sudo sh install.sh --route production --instance demo --resume',
	'sudo sh install.sh --route production --instance demo --abort --confirm-database dedalo_demo',
	// the served branch's partial undo (eleventh review #1: driven, so judged)
	'sudo sh install.sh --route production --instance demo --abort',
	'sudo sh install.sh --route=production --instance=demo --entity=demo --langs=lg-eng --app-lang=lg-eng --data-lang=lg-eng --web-server=nginx --server-name=demo.example.org --letsencrypt-email=ops@example.org',
];

/** The verb refusal's own bootstrap spelling (leg d2: an emitted text, not a page). */
const BOOTSTRAP_REFUSAL = 'sudo sh install.sh --release <archive> --release-sha256 <sha256> --';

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
		commands: ['sudo <your user>'],
		reason: 'the `sudo` GROUP in `usermod -aG sudo <your user>` (Debian without sudo): no command',
	},
	{
		commands: ['sudo grant and runs with NoNewPrivileges=yes'],
		reason: 'a comment of the publication host agent’s rendered unit (it holds no sudo grant)',
	},
	{
		commands: ['sudo -v'],
		reason:
			"refreshes sudo's own credential cache before the one-machine commands: runs no program",
	},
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
			'sudo cp nginx/dedalo_api.conf /etc/nginx/dedalo_api.conf',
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
	{
		commands: [
			'sudo install -d -o "$U" -g "$G" -m 0750 "$DIR"',
			'sudo install -d -o "$U" -g "$G" -m 0750 "/srv/dedalo/$I"',
		],
		reason:
			"the hand install CREATES the account's two roots (the install folder, the instance's web root), each in a root-owned parent, after the preflight proved neither exists — the account owns nothing in them yet, so there is nothing of its own to replace",
	},
	{
		commands: ['sudo restorecon -RF "/srv/dedalo/$I"'],
		reason:
			"relabels the instance's web root (SELinux): restorecon walks with lstat and never follows a link, opens no file's content and runs nothing — the installer's own host_selinux does the same",
	},
	{
		commands: [
			'sudo semanage fcontext -a -t var_lib_t "$E"',
			'sudo semanage fcontext -a -t var_lib_t "$E/dedalo(/.*)?"',
			'sudo semanage fcontext -a -t var_lib_t "$E/private(/.*)?"',
			'sudo semanage fcontext -a -t var_lib_t "$E/backups(/.*)?"',
			'sudo semanage fcontext -a -t httpd_sys_content_t "$ME(/.*)?"',
		],
		reason:
			"adds a file-context RULE (a regular expression of the install folder or of the media root, `$E` and `$ME` from the page's variables block): the policy store is root's, no file is opened, labelled or run until the account relabels its own folder",
	},
];

/**
 * RULE C, EXACT ARGV SHAPES (owner ruling 2026-12-06, D6): programs the grammar table
 * does not list, allowed ONLY as these whole commands — every word after `sudo`, quotes
 * undone, the instance written `<i>` (a page's `$I` / `${I}` is normalised to it), any
 * other variable as the page spells it (each one declared in the page's variables
 * block — rule A). Any other argument list of these programs is red; a shape no page
 * uses is red (stale).
 */
const ROOT_ARGV_SHAPES: readonly { argv: string; reason: string }[] = [
	{
		argv: 'useradd --system --user-group --home-dir $DIR --no-create-home --shell /usr/sbin/nologin $U',
		reason:
			'creates the system account and its own group: names only (the home is recorded, --no-create-home touches no file)',
	},
	{
		argv: 'useradd --system --gid $G --no-user-group --home-dir $DIR --no-create-home --shell /usr/sbin/nologin $U',
		reason:
			'creates the system account in an existing group: names only (--no-create-home touches no file)',
	},
	{
		argv: 'useradd --system --gid $G --no-user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin dw_<i>',
		reason:
			"creates the account of an Apache instance's own web backend (owner ruling E4): its only group the service group, no home, no login — names only",
	},
	{ argv: 'crb enable', reason: "RHEL's CodeReady Builder repository switch: no operand" },
	{
		argv: 'a2ensite dedalo-<i>',
		reason:
			"enables the instance's site by its fixed name, under Apache's own root-owned /etc tree",
	},
	{
		argv: 'a2dissite dedalo-<i>',
		reason: "disables the instance's site by its fixed name (the hand removal, RDA-890)",
	},
	{
		argv: 'a2dissite dedalo-00-default',
		reason: 'disables the host-wide catch-all site by its fixed name (the hand removal, RDA-895)',
	},
	{
		argv: 'httpd -S',
		reason: "prints Apache's parsed virtual hosts (RHEL family): reads root's /etc",
	},
	{
		argv: '/opt/dedalo/instances/<i>/bin/dedalo-tls-rotate.sh --mode local-ca --host $NAME --dir /opt/dedalo/instances/<i>/tls --no-reload --quiet',
		reason:
			"the release's certificate script from the instance's ROOT-OWNED bin dir, writing the root-owned tls dir",
	},
	{
		argv: '/opt/dedalo/instances/<i>/bin/dedalo-media-rules.sh --source $MEDIA --dest /etc/nginx/dedalo/<i> --media-dir media',
		reason:
			"the release's rule-copy script from the instance's ROOT-OWNED bin dir: it reads the engine's rule files AS THE OWNER of the media root (never as root, a symbolic link refused), accepts them only as this release's template with its holes filled, and writes root's own render (the installer's own host_web_site argv; the media URL dir a root fact — RCX-245/RCY-194)",
	},
	{
		argv: '/opt/dedalo/instances/<i>/bin/dedalo-media-rules.sh --source <install folder>/media --dest /etc/nginx/dedalo/<i> --media-dir media --require-source --reload /usr/sbin/nginx nginx',
		reason:
			"the same render as the installer's root refresh runs it (web.ts ruleRefreshArgv): root's copy (an absent generated file REFUSED, the previous copy kept: --require-source), then nginx reloaded by its unit name",
	},
	{
		argv: '/opt/dedalo/instances/<i>/bin/dedalo-media-rules.sh --source <dir>/media --dest /etc/nginx/dedalo/<i> --media-dir media --require-source --reload /usr/sbin/nginx nginx',
		reason:
			'the same nginx refresh, the install folder spelled as production.md spells it (`<dir>`)',
	},
	{
		argv: '/opt/dedalo/instances/<i>/bin/dedalo-media-rules.sh --source <dir>/media --dest /etc/apache2/dedalo/<i> --media-dir media --apache --require-source --reload /usr/sbin/apache2 dedalo-web@<i>.service --config /etc/apache2/dedalo/<i>/backend.conf',
		reason:
			"the same refresh on Apache (RCX-245): root's render of the .htaccess under the closed addon grammar, then the instance's OWN backend (owner ruling E4) tested on its configuration (--config) and reloaded by its unit name",
	},
	{
		argv: '/usr/local/sbin/dedalo-media-rules.sh --source /srv/dedalo/media --dest /etc/nginx/dedalo/dedalo --media-dir media',
		reason:
			"a site written by hand (reverse_proxy.md): the same script installed root-owned under /usr/local/sbin, rendering root's copy for the single-instance layout",
	},
	{
		argv: '/usr/local/sbin/dedalo-media-rules.sh --source /srv/dedalo/media --dest /etc/nginx/dedalo/dedalo --media-dir media --require-source --reload /usr/sbin/nginx nginx',
		reason:
			'the same host after an update (upgrading.md, RDA-1029): the new release script renders the copy again, then nginx is tested and reloaded',
	},
];

/** The instance variable written as the placeholder the allowlists spell (`$I`, `${I}` → `<i>`). */
function instanceNormalized(word: string): string {
	return word.replace(/\$\{I\}|\$I(?![A-Za-z0-9_])/g, '<i>');
}

/** A command's words after `sudo`, as ROOT_ARGV_SHAPES spells them. */
function argvShape(tokens: readonly string[]): string {
	return tokens.slice(1).map(shellWord).map(instanceNormalized).join(' ');
}

/** The sentence that opens a page's ONE declared variables block (the fenced block after it). */
const VARIABLES_LEAD = 'Then set the variables every later command uses';
/** The sentence that opens a page's ONE per-system CHOICE block (each line one system's values). */
const CHOICES_LEAD = 'Then the values of your system and web server';

/** One declared variable: every value a block gives it (a choice block: one per system). */
type Declared = Map<string, string[]>;

/** The fenced block right after `lead` on `text` (its span and body), null when no lead; a second lead throws. */
function leadBlock(text: string, lead: string): { from: number; to: number; body: string } | null {
	const at = text.indexOf(lead);
	if (at < 0) return null;
	if (text.indexOf(lead, at + 1) >= 0)
		throw new Error(`a page declares its variables block twice ('${lead}')`);
	const block = /```shell\n([\s\S]*?)\n```/.exec(text.slice(at));
	if (block === null) throw new Error(`no fenced block follows '${lead}'`);
	const from = at + block.index;
	return { from, to: from + block[0].length, body: block[1] as string };
}

/** Every `NAME=value` of one block line (a choice line holds several); a computed value binds nothing. */
function lineBindings(line: string, all: boolean): [string, string][] {
	const pattern = all ? /(?:^|\s)([A-Z_][A-Z0-9_]*)=(\S+)/g : /^([A-Z_][A-Z0-9_]*)=(\S+)/g;
	return [...line.matchAll(pattern)]
		.filter((m) => !/[`"'(]/.test(m[2] as string))
		.map((m) => [m[1] as string, m[2] as string]);
}

/**
 * RULE A, VARIABLES (owner ruling 2026-12-06, D6): a page may declare ONE block of
 * variables — the fenced block right after VARIABLES_LEAD — and ONE per-system choice
 * block after CHOICES_LEAD (each line one system's values: a variable it names holds
 * EVERY value the block gives it, and a root operand is judged under each). A root
 * operand that STARTS with a declared variable is judged as its value(s) (earlier
 * variables expanded), a variable inside an absolute operand too; an expansion left
 * after that in an absolute operand (an undeclared variable mid-path) is red, the
 * instance slot `$I` aside. A value the gate cannot read as text (a command
 * substitution, a quoted command line) is no binding. A second lead on one page throws;
 * a declared name ASSIGNED anywhere else on the page is red (reassignments()).
 */
function declaredVariables(text: string): Declared {
	const vars: Declared = new Map();
	for (const [lead, all] of [
		[VARIABLES_LEAD, false],
		[CHOICES_LEAD, true],
	] as const) {
		const block = leadBlock(text, lead);
		if (block === null) continue;
		for (const line of block.body.split('\n')) {
			for (const [name, raw] of lineBindings(line, all)) {
				const values = vars.get(name) ?? [];
				for (const value of resolvedWord(raw, vars))
					if (!values.includes(value)) values.push(value);
				vars.set(name, values);
			}
		}
	}
	return vars;
}

/** The spellings that ASSIGN `name` in shell (outside its declaring block they rebind it). */
function assignmentPatterns(name: string): RegExp[] {
	return [
		new RegExp(
			`(?:^|[\\s;&|(\`])(?:export\\s+|local\\s+|readonly\\s+|declare\\s+(?:-\\w+\\s+)*)?${name}=`,
		),
		new RegExp(`\\bfor\\s+${name}\\s+in\\b`),
		new RegExp(`\\b(?:read|mapfile|readarray)\\b[^\\n;|&]*\\s${name}(?:\\s|$)`),
	];
}

/**
 * RULE A's premise, CENSUSED (D6 review #1): a declared variable a ROOT command of the
 * page reads keeps its block value for that command only if nothing else on the page
 * assigns it — `NAME=…`, `export NAME=…`, `for NAME in`, `read … NAME` — outside the
 * two declaring blocks. (A declared flag no root command reads, e.g. MAP_OWNER, may be
 * set later: it reaches no root operand.)
 */
function reassignments(page: string, text: string, names: ReadonlySet<string>): string[] {
	const spans = [leadBlock(text, VARIABLES_LEAD), leadBlock(text, CHOICES_LEAD)].filter(
		(span) => span !== null,
	);
	const outside = spans
		.sort((a, b) => b.from - a.from)
		.reduce((rest, span) => rest.slice(0, span.from) + rest.slice(span.to), text);
	const found: string[] = [];
	for (const name of names) {
		for (const line of outside.split('\n')) {
			if (assignmentPatterns(name).some((pattern) => pattern.test(line)))
				found.push(`${page}: ${line.trim()} [reassigns the declared variable ${name}]`);
		}
	}
	return found;
}

/** `word` under every value the declared variables give it (`$X`, `${X}`; undeclared ones left as spelled). */
function resolvedWord(word: string, vars: ReadonlyMap<string, readonly string[]>): string[] {
	const m = /\$\{([A-Z_][A-Z0-9_]*)\}|\$([A-Z_][A-Z0-9_]*)/.exec(word);
	if (m === null) return [word];
	const values = vars.get((m[1] ?? m[2]) as string);
	const head = word.slice(0, m.index);
	const tail = word.slice(m.index + m[0].length);
	return (values ?? [m[0]]).flatMap((value) =>
		resolvedWord(tail, vars).map((rest) => `${head}${value}${rest}`),
	);
}

/** A command under every combination of its tokens' values (a choice variable: one per system). */
function resolvedCommands(command: SudoCommand, vars: Declared): SudoCommand[] {
	return command.tokens.reduce<SudoCommand[]>(
		(variants, token) =>
			variants.flatMap((variant) =>
				resolvedWord(token, vars).map((value) => ({
					...variant,
					tokens: [...variant.tokens, value],
				})),
			),
		[{ ...command, tokens: [] }],
	);
}

/** The variable names a command's words read (`$X`, `${X…}`). */
function readNames(tokens: readonly string[]): string[] {
	return tokens.flatMap((token) =>
		[...token.matchAll(/\$\{?([A-Z_][A-Z0-9_]*)/g)].map((m) => m[1] as string),
	);
}

/** An exact shape's variables none of the page's blocks declares (`<i>` is the instance slot). */
function undeclaredInShape(shape: string, vars: Declared): string[] {
	return [...shape.matchAll(/\$\{?([A-Z_][A-Z0-9_]*)\}?/g)]
		.map((m) => m[1] as string)
		.filter((name) => !vars.has(name));
}

/** The operand offences of a command under every value its variables take (deduped). */
function resolvedOffences(
	command: SudoCommand,
	vars: Declared,
	judged: AccountWritable,
	trusted: boolean,
): string[] {
	const bad = new Set<string>();
	for (const variant of resolvedCommands(command, vars)) {
		// normalisation would fold `$X/..` away: an expansion with a `..` after it climbs out
		// of wherever it points (judged on the word as written)
		for (const word of variant.tokens.map(shellWord)) {
			if (/[$`].*(?:^|\/)\.\.(?:\/|$)/.test(instanceNormalized(word)))
				bad.add(`${word} (a \`..\` after an expansion)`);
		}
		for (const path of namedPaths(variant)) {
			const offence = operandOffence(path, judged, trusted);
			if (offence !== null) bad.add(offence);
		}
	}
	return [...bad];
}

/** The verbs of a root provisioner (`publication/<package>/src/provision/cli.ts`), and the slot a page writes for one. */
const PROVISION_VERBS: ReadonlySet<string> = new Set([
	'check',
	'apply',
	'render',
	'list',
	'adopt',
	'remove',
	'<verb>',
]);
/** The package.json script (a package's own, or the repo root's `hostagent:provision`), or its file. */
const PROVISION_SCRIPT = /^(?:[a-z]+:)?provision$|provision\/cli\.ts$/;
/** A `bun ` (any path to it) at a command position. */
const BUN_AT = /(?:^|[\s`'"(|;&])(?:[^\s`'"(|;&]*\/)?bun\s/g;
/** `sudo` earlier in the same clause: that command is already judged as written. */
const AFTER_SUDO = /(?:^|[\s`'"(|;&])sudo\s[^`|;&]*$/;

/**
 * THE PROVISIONER IS A ROOT COMMAND HOWEVER THE PAGE SAYS SO (RDA-884): a page that
 * writes `bun run provision apply …` and states the privilege in prose ("as root")
 * tells root to run it all the same. Every such command without a `sudo` is judged as
 * the root command it is, so it must name the root-owned `--cwd`.
 */
function impliedRootCommands(text: string): SudoCommand[] {
	const commands: SudoCommand[] = [];
	for (const line of text.replace(/\\\n\s*/g, ' ').split('\n')) {
		for (const m of line.matchAll(BUN_AT)) {
			const at = (m.index ?? 0) + (/^[\s`'"(|;&]/.test(m[0]) ? 1 : 0);
			if (AFTER_SUDO.test(line.slice(0, at))) continue;
			const tokens = cutCommand(line.slice(at));
			const script = tokens.findIndex((token) => PROVISION_SCRIPT.test(shellWord(token)));
			if (script === -1) continue;
			if (tokens.slice(script + 1).some((token) => PROVISION_VERBS.has(shellWord(token))))
				commands.push({ tokens: ['sudo', ...tokens] });
		}
	}
	return commands;
}

/**
 * Provisioner commands a page writes that root is NOT told to run there — each EXACT
 * per page, with why. One no page holds is red (stale).
 */
const PROVISION_NOT_ROOT: readonly { page: string; commands: readonly string[]; reason: string }[] =
	[
		{
			page: 'docs/install/publication_host_troubleshooting.md',
			commands: ['bun run provision apply'],
			reason: 'the prohibition itself ("never … from the agent\'s code directory")',
		},
		{
			page: 'docs/install/publication_host_operations.md',
			commands: ['bun run provision check'],
			reason: "says that running it from the site's copy skips the root-ownership check",
		},
		{
			page: 'docs/install/publication_host_manual.md',
			commands: [
				'bun run provision check',
				'bun run provision apply',
				'bun run provision render museum_org',
				'/home/museum.org/.bun/bin/bun run provision render museum_org',
			],
			reason:
				'check / apply are named as development only; render needs no root and writes nothing',
		},
		{
			page: 'docs/development/site_builder_internals.md',
			commands: ['bun run provision <verb>'],
			reason: 'the module table: what cli.ts is, no instruction to run it',
		},
		{
			page: 'publication/host_agent/README.md',
			commands: [
				'bun run provision render <instance>',
				'bun run provision check <instance>',
				'bun run provision apply <instance>',
				'bun run hostagent:provision <verb> <instance>',
			],
			reason:
				"the package's own verb table; the page says a bare run is development use only and that root runs its kept install.sh",
		},
	];

/** Is `joined` (a judged command, `sudo` first) one `page` writes for someone who is not root? */
function isNotRootProvision(page: string, joined: string, used: Set<string>): boolean {
	const command = joined.replace(/^sudo /, '');
	const exempt = PROVISION_NOT_ROOT.some(
		(entry) => entry.page === page && entry.commands.includes(command),
	);
	if (exempt) used.add(`${page}: ${command}`);
	return exempt;
}

/** The provisioner commands of `page` root would run from a directory that is not root's. */
function provisionOffences(page: string, text: string, used: Set<string>): string[] {
	const judged = accountWritable();
	const vars = declaredVariables(text);
	return impliedRootCommands(text).flatMap((command) => {
		const joined = command.tokens.join(' ').replace(/\u00a0/g, ' ');
		if (isNotRootProvision(page, joined, used)) return [];
		const inline = ruleCOffence(command);
		const bad = inline === null ? resolvedOffences(command, vars, judged, false) : [inline];
		return bad.length === 0
			? []
			: [`${page}: ${joined.slice(5)} [run by root, no \`sudo\` written: ${bad.join(', ')}]`];
	});
}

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
	const vars = declaredVariables(text);
	const read = new Set<string>();
	let bootstrap = false;
	for (const command of sudoCommandsIn(text)) {
		if (!runsAsRoot(command.tokens)) continue;
		const joined = command.tokens.join(' ').replace(/\u00a0/g, ' ');
		for (const name of readNames(command.tokens)) if (vars.has(name)) read.add(name);
		// the EXACT spellings first (an exemption is a whole command, byte for byte);
		// the verb IS a bootstrap spelling: its text carries the rule (tenth review #1)
		if (isTheVerb(command)) {
			bootstrap = true;
			continue;
		}
		if (bootstrapSpellings.includes(joined)) {
			used.add(joined);
			bootstrap = true;
			continue;
		}
		if (DOCS_EXEMPT.some(({ commands }) => commands.includes(joined))) {
			used.add(joined);
			continue;
		}
		const shape = argvShape(command.tokens);
		if (ROOT_ARGV_SHAPES.some(({ argv }) => argv === shape)) {
			used.add(shape);
			// the shape's variables must be the page's declared ones (D6 review #3)
			const undeclared = undeclaredInShape(shape, vars);
			if (undeclared.length > 0)
				found.push(`${page}: ${joined} [undeclared ${undeclared.map((n) => `$${n}`).join(', ')}]`);
			continue;
		}
		// the program as the allowlists spell it (`$I` → `<i>`); the operands as the page's
		// variables block gives them (rule A)
		const named = { ...command, tokens: command.tokens.map(instanceNormalized) };
		const inline = ruleCOffence(named);
		if (inline !== null) {
			found.push(`${page}: ${joined} [${inline}]`);
			continue;
		}
		const bad = resolvedOffences(command, vars, judged, trusted);
		if (bad.length > 0) found.push(`${page}: ${joined} [${bad.join(', ')}]`);
	}
	found.push(...provisionOffences(page, text, used));
	found.push(...reassignments(page, text, read));
	if (bootstrap && !holdsBootstrapRule(text))
		found.push(`${page}: a bootstrap spelling without the rule: ${BOOTSTRAP_RULE}`);
	return found;
}

/** THE corpus both rules read (rule A's trusted texts = rule B's censused texts). */
const OPERATOR_TEXTS = operatorTexts();
/** The censused texts, by content: an emitted copy of one is that text. */
const CENSUSED = new Set(OPERATOR_TEXTS.map(({ text }) => text));

// ── root A: the installer's spelling has ONE door (ninth review) ─────────────

/** The installer's command spelled in a literal (`sh install.sh`, any run of spaces). */
const INSTALLER_SPELLING = /\bsh\s+install\.sh\b/;

/** The door: the one file, and the one literal value it may hold. */
const INSTALLER_DOOR = { file: 'src/config/units_refresh_command.ts', literal: 'sh install.sh' };

/**
 * Literals that spell ANOTHER program's `install.sh` — the publication-agent kit's own
 * installer (engineering/PUBLICATION_HOST_SPEC.md), never the engine's bootstrap. EXACT
 * per file (the count of DISTINCT strings: raw literals and folded expressions); a new
 * one, a changed count or a stale entry is red.
 */
const INSTALLER_LITERAL_EXEMPT: Readonly<Record<string, { count: number; reason: string }>> = {
	'scripts/publication_host_pack.ts': {
		count: 2, // the template's literal part and the template folded whole
		reason:
			"the publication-agent KIT's own install.sh (the kit's next step), not the engine bootstrap",
	},
	'scripts/publication_host_init_drill.ts': {
		count: 1,
		reason: "the drill's case text naming the publication-agent KIT's own install.sh",
	},
	'client/dedalo/core/area_maintenance/widgets/publication_hosts/js/render_new_host.js': {
		count: 1,
		reason:
			"the publication-agent KIT's own install.sh (the panel's next step; the client cannot import the door)",
	},
};

/** install.sh's own non-comment lines that spell itself, EXACT (its die texts). */
const INSTALLER_SHELL_SPELLINGS: readonly string[] = [
	"die '--wizard is retired: the installer asks every question in the terminal (sh install.sh).'",
];

/** A parsed source (TS / JS / `.d.ts`), its program node; parsed ONCE per file for every census. */
const PROGRAMS = new Map<string, AstNode>();
function programOf(source: string, page: string): AstNode {
	const key = `${page}\u0000${Bun.hash(source)}`;
	const cached = PROGRAMS.get(key);
	if (cached !== undefined) return cached;
	const ast = parse(source, {
		sourceType: 'module',
		plugins: page.endsWith('.d.ts')
			? [['typescript', { dts: true }], 'decorators-legacy']
			: page.endsWith('.ts')
				? ['typescript', 'decorators-legacy']
				: ['decorators-legacy'],
		errorRecovery: false,
	});
	const program = ast.program as unknown as AstNode;
	PROGRAMS.set(key, program);
	return program;
}

/** Every node under `root`, pre-order (comments and locations skipped). */
function nodesOf(root: unknown): AstNode[] {
	const out: AstNode[] = [];
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		if (Array.isArray(node)) {
			stack.push(...node);
			continue;
		}
		if (node === null || typeof node !== 'object') continue;
		const typed = node as AstNode;
		if (typeof typed.type !== 'string') continue;
		out.push(typed);
		for (const [key, child] of Object.entries(typed)) {
			if (!NOT_CODE_KEYS.has(key) && typeof child === 'object') stack.push(child);
		}
	}
	return out;
}

/** An unknown part of a folded string (an expression the fold cannot read). */
const UNKNOWN = '\u0000';

/** The file's top-level `const X = <expression>` bindings (what the fold may inline). */
function constBindings(program: AstNode): Map<string, AstNode> {
	const consts = new Map<string, AstNode>();
	for (const statement of program.body as AstNode[]) {
		const declaration =
			statement.type === 'ExportNamedDeclaration'
				? (statement.declaration as AstNode | null)
				: statement;
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const declarator of declaration.declarations as AstNode[]) {
			const id = declarator.id as AstNode;
			if (id.type === 'Identifier' && declarator.init)
				consts.set(String(id.name), declarator.init as AstNode);
		}
	}
	return consts;
}

/**
 * The string an expression BUILDS, as far as the source tells (tenth review #3/#7):
 * string literals, template quasis with their literal expressions, `+` chains, the
 * file's own `const` strings, `[…].join(sep)`; any other part is UNKNOWN.
 */
function foldString(node: AstNode | undefined, consts: Map<string, AstNode>, depth = 0): string {
	if (node === undefined || depth > 8) return UNKNOWN;
	switch (node.type) {
		case 'StringLiteral':
			return String(node.value);
		case 'TemplateLiteral': {
			const quasis = node.quasis as AstNode[];
			const expressions = node.expressions as AstNode[];
			return quasis
				.map((quasi, at) => {
					const value = quasi.value as { cooked?: string | null; raw: string };
					const part = value.cooked ?? value.raw;
					return at < expressions.length
						? part + foldString(expressions[at], consts, depth + 1)
						: part;
				})
				.join('');
		}
		case 'BinaryExpression':
			return node.operator === '+'
				? foldString(node.left as AstNode, consts, depth + 1) +
						foldString(node.right as AstNode, consts, depth + 1)
				: UNKNOWN;
		case 'Identifier': {
			const bound = consts.get(String(node.name));
			return bound === undefined ? UNKNOWN : foldString(bound, consts, depth + 1);
		}
		case 'TSAsExpression':
		case 'ParenthesizedExpression':
			return foldString(node.expression as AstNode, consts, depth + 1);
		case 'CallExpression': {
			const callee = node.callee as AstNode;
			const property = callee.property as AstNode | undefined;
			const array = callee.object as AstNode | undefined;
			if (
				callee.type !== 'MemberExpression' ||
				property?.name !== 'join' ||
				array?.type !== 'ArrayExpression'
			) {
				return UNKNOWN;
			}
			const args = node.arguments as AstNode[];
			const separator = args.length === 0 ? ',' : foldString(args[0], consts, depth + 1);
			return (array.elements as AstNode[])
				.map((element) => foldString(element, consts, depth + 1))
				.join(separator);
		}
		default:
			return UNKNOWN;
	}
}

/** The string expressions a fold reads (each one folded whole). */
const FOLDABLE = new Set([
	'StringLiteral',
	'TemplateLiteral',
	'BinaryExpression',
	'CallExpression',
]);

/**
 * The strings a parsed source holds: `raw` = its string literals and cooked template
 * parts, `folded` = every string expression folded (a split spelling joined).
 */
function stringValues(source: string, page: string): { raw: string[]; folded: string[] } {
	const program = programOf(source, page);
	const consts = constBindings(program);
	const raw: string[] = [];
	const folded = new Set<string>();
	for (const node of nodesOf(program)) {
		if (node.type === 'StringLiteral') raw.push(String(node.value));
		if (node.type === 'TemplateElement') {
			const value = node.value as { cooked?: string | null; raw: string };
			raw.push(value.cooked ?? value.raw);
		}
		if (FOLDABLE.has(node.type)) {
			const value = foldString(node, consts);
			if (value !== UNKNOWN) folded.add(value);
		}
	}
	return { raw, folded: [...folded] };
}

/** Every string value a parsed source holds: string literals and cooked template parts. */
function literalValues(source: string, page: string): string[] {
	return stringValues(source, page).raw;
}

/** The `sudo` commands a source's strings run AS ROOT, `sudo cat <file>` (root only reads) apart. */
function rootCommandsOf(source: string, page: string): string[] {
	return stringValues(source, page)
		.folded.flatMap((text) => sudoCommandsIn(text))
		.filter(({ tokens }) => tokens[1] !== '-u' && tokens[1] !== 'cat')
		.map(({ tokens }) => tokens.join(' '));
}

/** Every string value of a JSON text, with the key it sits under (label catalogs, register.json). */
function jsonValues(text: string): { key: string; value: string }[] {
	const out: { key: string; value: string }[] = [];
	const walk = (value: unknown, key: string): void => {
		if (typeof value === 'string') out.push({ key, value });
		else if (Array.isArray(value)) for (const item of value) walk(item, key);
		else if (typeof value === 'object' && value !== null) {
			for (const [name, child] of Object.entries(value)) walk(child, name);
		}
	};
	walk(JSON.parse(text), '');
	return out;
}

/**
 * Label keys that spell ANOTHER program's install.sh (the publication-agent kit's), in
 * the label catalogs: exact per key, in every catalog that holds it; stale = red.
 */
const LABEL_INSTALLER_EXEMPT: Readonly<Record<string, string>> = {
	publication_hosts_kit_next:
		"the publication-agent KIT's own install.sh (the publication-hosts panel's next step), not the engine bootstrap",
};

/**
 * The installer spellings of `files`, per repo-relative file: in a source, its literals
 * and its folded string expressions (a split spelling joined); in a JSON label catalog,
 * its string values (`key: value`). The door is judged by its raw literals only (it is
 * the one place that builds the spelling).
 */
function installerLiterals(files: readonly string[]): Map<string, string[]> {
	const found = new Map<string, string[]>();
	for (const path of files) {
		const page = relative(REPO_ROOT, path);
		const text = readFileSync(path, 'utf8');
		let hits: string[];
		if (page.endsWith('.json')) {
			hits = jsonValues(text)
				.filter(({ value }) => INSTALLER_SPELLING.test(value))
				.map(({ key, value }) => `${key}: ${value}`);
		} else {
			const { raw, folded } = stringValues(text, page);
			const values = page === INSTALLER_DOOR.file ? raw : [...new Set([...raw, ...folded])];
			hits = values.filter((value) => INSTALLER_SPELLING.test(value));
		}
		if (hits.length > 0) found.set(page, hits);
	}
	return found;
}

/** Is `page` a label catalog (its hits keyed `key: value`)? */
function isLabelCatalog(page: string): boolean {
	return page.endsWith('.json');
}

/** The offences of a literal census: anything but the door's one literal and the exact exemptions. */
function installerLiteralOffences(found: ReadonlyMap<string, readonly string[]>): string[] {
	const offences: string[] = [];
	const labelKeysUsed = new Set<string>();
	for (const [page, hits] of found) {
		if (page === INSTALLER_DOOR.file) {
			if (hits.length !== 1 || hits[0] !== INSTALLER_DOOR.literal) {
				offences.push(
					`${page}: the door holds ${JSON.stringify(hits)}, not exactly its one literal`,
				);
			}
			continue;
		}
		if (isLabelCatalog(page)) {
			for (const hit of hits) {
				const key = hit.slice(0, hit.indexOf(': '));
				if (LABEL_INSTALLER_EXEMPT[key] === undefined) {
					offences.push(`${page}: label ${key} spells the installer outside its door`);
				} else labelKeysUsed.add(key);
			}
			continue;
		}
		const exempt = INSTALLER_LITERAL_EXEMPT[page];
		if (exempt === undefined) {
			offences.push(`${page}: spells the installer outside its door: ${JSON.stringify(hits)}`);
		} else if (exempt.count !== hits.length) {
			offences.push(`${page}: ${hits.length} installer strings, exempt for ${exempt.count}`);
		}
	}
	if (!found.has(INSTALLER_DOOR.file))
		offences.push(`${INSTALLER_DOOR.file}: the door literal is gone`);
	for (const page of Object.keys(INSTALLER_LITERAL_EXEMPT)) {
		if (!found.has(page)) offences.push(`${page}: stale exemption (no installer literal)`);
	}
	for (const key of Object.keys(LABEL_INSTALLER_EXEMPT)) {
		if (!labelKeysUsed.has(key))
			offences.push(`label ${key}: stale exemption (no catalog holds it)`);
	}
	return offences;
}

// ── the door's ROOT NAMES, derived from the door (tenth review #2) ──

/** The identifier references of `root` (a property name, an object key, an import/export name is none). */
function references(root: unknown): AstNode[] {
	const out: AstNode[] = [];
	const visit = (node: unknown, parent: AstNode | null, key: string): void => {
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent, key);
			return;
		}
		if (node === null || typeof node !== 'object') return;
		const typed = node as AstNode;
		if (typeof typed.type !== 'string') return;
		if (typed.type === 'Identifier') {
			const named =
				parent !== null &&
				((key === 'property' && parent.type === 'MemberExpression' && parent.computed !== true) ||
					(key === 'property' &&
						parent.type === 'OptionalMemberExpression' &&
						parent.computed !== true) ||
					(key === 'key' && parent.computed !== true && parent.shorthand !== true) ||
					parent.type === 'ImportSpecifier' ||
					parent.type === 'ImportDefaultSpecifier' ||
					parent.type === 'ExportSpecifier');
			if (!named) out.push(typed);
		}
		for (const [childKey, child] of Object.entries(typed)) {
			if (!NOT_CODE_KEYS.has(childKey) && typeof child === 'object') visit(child, typed, childKey);
		}
	};
	visit(root, null, '');
	return out;
}

/** A program's top-level declarations: name → node, and which are exported. */
function topLevel(program: AstNode): { decls: Map<string, AstNode>; exported: Set<string> } {
	const decls = new Map<string, AstNode>();
	const exported = new Set<string>();
	for (const statement of program.body as AstNode[]) {
		const isExport = statement.type === 'ExportNamedDeclaration';
		const declaration = isExport ? (statement.declaration as AstNode | null) : statement;
		if (declaration === null) continue;
		const names: string[] = [];
		if (declaration.type === 'FunctionDeclaration' && declaration.id)
			names.push(String((declaration.id as AstNode).name));
		if (declaration.type === 'VariableDeclaration') {
			for (const declarator of declaration.declarations as AstNode[]) {
				if ((declarator.id as AstNode).type === 'Identifier')
					names.push(String((declarator.id as AstNode).name));
			}
		}
		for (const name of names) {
			decls.set(name, declaration);
			if (isExport) exported.add(name);
		}
	}
	return { decls, exported };
}

/**
 * THE DOOR'S ROOT NAMES, derived from the door itself: its exported declarations whose
 * body reaches a `sudo ` literal (directly or through another of its declarations).
 */
function rootDoorNames(): Set<string> {
	const source = readFileSync(join(REPO_ROOT, INSTALLER_DOOR.file), 'utf8');
	const { decls, exported } = topLevel(programOf(source, INSTALLER_DOOR.file));
	const reaching = new Set<string>();
	for (const [name, node] of decls) {
		const literal = nodesOf(node).some(
			(child) =>
				(child.type === 'StringLiteral' && String(child.value).includes('sudo ')) ||
				(child.type === 'TemplateElement' &&
					String((child.value as { raw: string }).raw).includes('sudo ')),
		);
		if (literal) reaching.add(name);
	}
	for (let grew = true; grew; ) {
		grew = false;
		for (const [name, node] of decls) {
			if (reaching.has(name)) continue;
			if (references(node).some((id) => reaching.has(String(id.name)))) {
				reaching.add(name);
				grew = true;
			}
		}
	}
	return new Set([...reaching].filter((name) => exported.has(name)));
}

// ── leg (i): the door's CALL SITES are derived, and each site's printed text is judged ──
//
// Eleventh review: the census is per CALL SITE, not per file (#1); a namespace import,
// a dynamic import or a re-export of the door is refused outright, a member access
// (`x.name`, `x['name']`) and a destructured rename count, and wrappers and bindings
// are followed to a fixpoint (#2/#3); leg (i) runs the judging legs ITSELF (#4).
// Why no runtime spy recording each call's file:line: JSC drops a frame from
// `Error().stack` at a proper tail call (`return routeInstallerCommand(…)` — the
// door's callers are mostly that shape), so a stack-recorded site is not the site.
// The site's own SOURCE is: its template text must appear in a text a leg judged.

/** The repo-relative file an import / export source of `page` names; null = a package. */
function resolvedSource(page: string, source: string): string | null {
	if (!source.startsWith('.')) return null;
	const path = normalize(join(dirname(page), source));
	return /\.(ts|js)$/.test(path) ? path : `${path}.ts`;
}

/** Every node of `root` with its ancestors (outermost first) and the key it sits under. */
function walkWithAncestors(
	root: AstNode,
	visit: (node: AstNode, ancestors: readonly AstNode[], key: string) => void,
): void {
	const ancestors: AstNode[] = [];
	const go = (node: unknown, key: string): void => {
		if (Array.isArray(node)) {
			for (const child of node) go(child, key);
			return;
		}
		if (node === null || typeof node !== 'object') return;
		const typed = node as AstNode;
		if (typeof typed.type !== 'string') return;
		visit(typed, ancestors, key);
		ancestors.push(typed);
		for (const [childKey, child] of Object.entries(typed)) {
			if (!NOT_CODE_KEYS.has(childKey) && typeof child === 'object') go(child, childKey);
		}
		ancestors.pop();
	};
	go(root, '');
}

/** Parents under which an identifier is a declaration, a binding or a type, never a read. */
const NOT_A_READ = new Set([
	'ImportSpecifier',
	'ImportDefaultSpecifier',
	'ImportNamespaceSpecifier',
	'ExportSpecifier',
	'ArrayPattern',
	'RestElement',
	'LabeledStatement',
	'BreakStatement',
	'ContinueStatement',
]);

/** The name `node` READS: an identifier, or a member's property (`x.name`, `x['name']`); null = none. */
function readName(node: AstNode, ancestors: readonly AstNode[], key: string): string | null {
	const parent = ancestors.at(-1);
	if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
		const property = node.property as AstNode;
		if (node.computed !== true && property.type === 'Identifier') return String(property.name);
		if (node.computed === true && property.type === 'StringLiteral') return String(property.value);
		return null;
	}
	if (node.type !== 'Identifier' || parent === undefined) return null;
	if (key === 'id' || key === 'params' || key === 'label') return null;
	if (
		NOT_A_READ.has(parent.type) ||
		(parent.type.startsWith('TS') && !TS_EXPRESSIONS.has(parent.type))
	)
		return null;
	if (
		(parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
		key === 'property'
	)
		return null;
	if (key === 'key' && parent.computed !== true) return null;
	if (parent.type === 'AssignmentPattern' && key === 'left') return null;
	// `{ name: local }` in a destructuring: a binding (its rename is followed, below)
	if (
		key === 'value' &&
		parent.type === 'ObjectProperty' &&
		ancestors.at(-2)?.type === 'ObjectPattern'
	)
		return null;
	return String(node.name);
}

/** TS nodes that hold an expression (a read inside one IS a read). */
const TS_EXPRESSIONS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression']);

/** What a site's value passes through on its way to the printed text (folded where foldable). */
const CARRIERS = new Set([
	'CallExpression',
	'OptionalCallExpression',
	'TemplateLiteral',
	'BinaryExpression',
	'ArrayExpression',
	'SpreadElement',
	'ConditionalExpression',
	'LogicalExpression',
	'AwaitExpression',
	'ParenthesizedExpression',
	...TS_EXPRESSIONS,
]);

/** A site's fingerprint needs this many letters of its own template text (fewer: no fingerprint). */
const FINGERPRINT_LETTERS = 12;

/** A tracked name: the door's (anywhere), a wrapper's (its file, or an importer of it), a binding's (its scope). */
interface Tracked {
	name: string;
	page: string | null;
	exported?: boolean;
	scope?: AstNode;
}

/**
 * One door call site, by `page › top-level declaration › name#k`: `text` = its value
 * reaches a template whose own text (`pattern`, unknown parts `UNKNOWN`) is the site's
 * fingerprint; `wrapper` / `binding` = it is returned by a named function / bound to a
 * name, whose own sites are followed; `bare` = none of these (listed with a needle).
 */
interface DoorSite {
	key: string;
	line: number;
	kind: 'text' | 'wrapper' | 'binding' | 'bare';
	pattern?: string;
	/** The tracked name the site reads; the one it hands its value to (wrapper / binding). */
	via: string;
	hands?: string;
}

/** A scope's identity, stable for a cached parse. */
const SCOPE_IDS = new WeakMap<AstNode, number>();
let scopeCount = 0;

/** A tracked name's identity: its file, its name, its scope. */
function trackedId(tracked: Tracked): string {
	let scope = 0;
	if (tracked.scope !== undefined) {
		if (!SCOPE_IDS.has(tracked.scope)) {
			scopeCount += 1;
			SCOPE_IDS.set(tracked.scope, scopeCount);
		}
		scope = SCOPE_IDS.get(tracked.scope) ?? 0;
	}
	return `${tracked.page ?? '(door)'} ${tracked.name} ${scope}`;
}

const FUNCTIONS = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
]);

/** The innermost function among `ancestors` (outermost first); undefined = module level. */
function innermostFunction(ancestors: readonly AstNode[]): AstNode | undefined {
	for (let at = ancestors.length - 1; at >= 0; at -= 1) {
		if (FUNCTIONS.has((ancestors[at] as AstNode).type)) return ancestors[at];
	}
	return undefined;
}

/** The named function a `return` / an arrow body hands the site to, as a tracked name; null = unnamed. */
function wrapperOf(fn: AstNode, ancestors: readonly AstNode[], page: string): Tracked | null {
	const at = ancestors.indexOf(fn);
	const parent = ancestors[at - 1];
	if (fn.type === 'FunctionDeclaration' && fn.id) {
		return {
			name: String((fn.id as AstNode).name),
			page,
			exported: parent?.type === 'ExportNamedDeclaration',
		};
	}
	const declarator = parent;
	if (
		declarator?.type === 'VariableDeclarator' &&
		(declarator.id as AstNode).type === 'Identifier'
	) {
		return {
			name: String((declarator.id as AstNode).name),
			page,
			exported: ancestors[at - 3]?.type === 'ExportNamedDeclaration',
		};
	}
	return null;
}

/** Where a site's value goes: a fingerprinted template, a wrapper's return, a binding, or nowhere known. */
function classify(
	site: AstNode,
	ancestors: readonly AstNode[],
	page: string,
	consts: Map<string, AstNode>,
): { kind: DoorSite['kind']; pattern?: string; tracked?: Tracked } {
	let node = site;
	for (let at = ancestors.length - 1; at >= 0; at -= 1) {
		const up = ancestors[at] as AstNode;
		if (CARRIERS.has(up.type)) {
			node = up;
			if (!FOLDABLE.has(up.type)) continue;
			const folded = foldString(up, consts);
			if (
				folded
					.split(UNKNOWN)
					.join('')
					.replace(/[^A-Za-z]/g, '').length >= FINGERPRINT_LETTERS
			)
				return { kind: 'text', pattern: folded };
			continue;
		}
		const inner = ancestors.slice(0, at + 1);
		if (
			up.type === 'ReturnStatement' ||
			(up.type === 'ArrowFunctionExpression' && up.body === node)
		) {
			const fn = up.type === 'ReturnStatement' ? innermostFunction(inner) : up;
			const tracked = fn === undefined ? null : wrapperOf(fn, inner, page);
			return tracked === null ? { kind: 'bare' } : { kind: 'wrapper', tracked };
		}
		if (
			up.type === 'VariableDeclarator' &&
			up.init === node &&
			(up.id as AstNode).type === 'Identifier'
		) {
			const name = String((up.id as AstNode).name);
			const scope = innermostFunction(inner);
			// a module-level binding is a page-level name: an exported one is followed into its importers
			const tracked: Tracked =
				scope === undefined
					? { name, page, exported: ancestors[at - 2]?.type === 'ExportNamedDeclaration' }
					: { name, page, scope };
			return { kind: 'binding', tracked };
		}
		return { kind: 'bare' };
	}
	return { kind: 'bare' };
}

/** The top-level declaration a node sits in, by name ('module' = none). */
function declarationName(ancestors: readonly AstNode[]): string {
	let statement = ancestors[1];
	if (
		statement?.type === 'ExportNamedDeclaration' ||
		statement?.type === 'ExportDefaultDeclaration'
	)
		statement = (statement.declaration as AstNode | null) ?? undefined;
	if (statement?.type === 'FunctionDeclaration' && statement.id)
		return String((statement.id as AstNode).name);
	if (statement?.type === 'VariableDeclaration') {
		const id = ((statement.declarations as AstNode[])[0] as AstNode).id as AstNode;
		if (id.type === 'Identifier') return String(id.name);
	}
	return 'module';
}

/** A dynamic import / require of `node`: the folded source it names; null = not one. */
function dynamicSource(node: AstNode): string | null {
	if (node.type === 'ImportExpression') return foldString(node.source as AstNode, new Map());
	if (node.type !== 'CallExpression') return null;
	const callee = node.callee as AstNode;
	if (callee.type !== 'Import' && !(callee.type === 'Identifier' && callee.name === 'require'))
		return null;
	return foldString((node.arguments as AstNode[])[0], new Map());
}

/** One pass over `files` with the names tracked so far: the sites, what they hand on, the refusals. */
function sitesPass(
	files: readonly { page: string; text: string }[],
	tracked: readonly Tracked[],
): { sites: DoorSite[]; found: Tracked[]; refusals: string[] } {
	const sites: DoorSite[] = [];
	const found: Tracked[] = [];
	const refusals: string[] = [];
	const door = INSTALLER_DOOR.file;
	const seed = new Set(tracked.filter((t) => t.page === null).map((t) => t.name));
	const exported = tracked.filter((t) => t.exported === true);
	const wrapperPages = new Set(exported.map((t) => t.page));
	const doorStem = door.replace(/^.*\//, '').replace(/\.ts$/, '');
	for (const { page, text } of files) {
		if (page === door) continue;
		if (!tracked.some((t) => text.includes(t.name)) && !text.includes(doorStem)) continue;
		const program = programOf(text, page);
		const consts = constBindings(program);
		const alias = new Map<string, Tracked>();
		const seedOf = (name: string) => tracked.find((t) => t.page === null && t.name === name);
		for (const statement of program.body as AstNode[]) {
			const source = statement.source as AstNode | null | undefined;
			const from = source ? resolvedSource(page, String(source.value)) : null;
			if (statement.type === 'ExportAllDeclaration' && (from === door || wrapperPages.has(from)))
				refusals.push(`${page}: \`export *\` from ${from} (re-exports the door's names unseen)`);
			if (statement.type === 'ExportNamedDeclaration' && from === door)
				refusals.push(`${page}: re-exports the door (${door})`);
			for (const spec of (statement.specifiers as AstNode[] | undefined) ?? []) {
				const local = spec.local as AstNode | undefined;
				if (statement.type === 'ImportDeclaration') {
					if (from === door && spec.type !== 'ImportSpecifier')
						refusals.push(
							`${page}: imports the door as a ${spec.type === 'ImportNamespaceSpecifier' ? 'namespace' : 'default'}`,
						);
					if (spec.type !== 'ImportSpecifier') continue;
					const imported = spec.imported as AstNode;
					const name = String(imported.name ?? imported.value);
					const target = seedOf(name) ?? exported.find((t) => t.name === name && t.page === from);
					if (target !== undefined) alias.set(String(local?.name), target);
				}
				if (statement.type === 'ExportNamedDeclaration' && spec.type === 'ExportSpecifier') {
					const name = String(local?.name);
					// from a source: the door's or that file's wrapper; without: this page's name, an import, the door's
					const reaches = from
						? from === door || exported.some((t) => t.name === name && t.page === from)
						: alias.has(name) ||
							seed.has(name) ||
							tracked.some((t) => t.page === page && t.name === name);
					if (reaches)
						refusals.push(
							`${page}: re-exports ${name}${from ? ` from ${from}` : ''} (a new name the census cannot follow)`,
						);
				}
			}
		}
		const ordinal = new Map<string, number>();
		walkWithAncestors(program, (node, ancestors, key) => {
			const source = dynamicSource(node);
			if (source?.includes(doorStem))
				refusals.push(
					`${page}:${(node.loc as { start: { line: number } }).start.line}: imports the door dynamically`,
				);
			// `const { name: local } = …` / `{ name }`: a rename of a tracked member name
			if (node.type === 'ObjectProperty' && ancestors.at(-1)?.type === 'ObjectPattern') {
				const k = node.key as AstNode;
				const v = node.value as AstNode;
				const name = String(k.name ?? k.value);
				const target = seedOf(name) ?? exported.find((t) => t.name === name);
				if (target !== undefined && v.type === 'Identifier') alias.set(String(v.name), target);
			}
			const name = readName(node, ancestors, key);
			if (name === null) return;
			const resolved =
				node.type === 'Identifier'
					? // a name of this page (it shadows an import of the same name), an import, the door's
						(tracked.find(
							(t) =>
								t.page === page &&
								t.name === name &&
								(t.scope === undefined || ancestors.includes(t.scope)),
						) ??
						alias.get(name) ??
						seedOf(name))
					: (seedOf(name) ?? exported.find((t) => t.name === name));
			if (resolved === undefined) return;
			const where = `${page} › ${declarationName(ancestors)} › ${resolved.name}`;
			const k = (ordinal.get(where) ?? 0) + 1;
			ordinal.set(where, k);
			const verdict = classify(node, ancestors, page, consts);
			if (verdict.tracked) found.push(verdict.tracked);
			sites.push({
				key: `${where}#${k}`,
				line: (node.loc as { start: { line: number } }).start.line,
				kind: verdict.kind,
				via: trackedId(resolved),
				...(verdict.tracked === undefined ? {} : { hands: trackedId(verdict.tracked) }),
				...(verdict.pattern === undefined ? {} : { pattern: verdict.pattern }),
			});
		});
	}
	return { sites, found, refusals };
}

/**
 * THE DOOR'S CALL SITES, derived to a fixpoint: every read of a door root name (an
 * import alias, a member access, a destructured rename followed), and of every named
 * function that returns one and every name bound to one, in turn — until no site
 * hands its value to a name not yet followed.
 */
function doorSites(
	files: readonly { page: string; text: string }[],
	seed: ReadonlySet<string> = rootDoorNames(),
): { sites: DoorSite[]; refusals: string[] } {
	let tracked: Tracked[] = [...seed].map((name) => ({ name, page: null }));
	const id = trackedId;
	for (;;) {
		const pass = sitesPass(files, tracked);
		const known = new Set(tracked.map(id));
		const grown = pass.found.filter((t) => !known.has(id(t)));
		if (grown.length === 0) {
			const sites = pass.sites.sort((a, b) => a.key.localeCompare(b.key));
			return { sites, refusals: [...new Set(pass.refusals)] };
		}
		tracked = [
			...tracked,
			...grown.filter((t, at) => grown.findIndex((u) => id(u) === id(t)) === at),
		];
	}
}

/**
 * Does `text` hold the fingerprint — its own text parts exact, in order, each unknown
 * part any text between? (Leftmost-first is exact for this shape; no regex backtracking.)
 */
function holdsFingerprint(pattern: string, text: string): boolean {
	let from = 0;
	for (const part of pattern.split(UNKNOWN)) {
		const at = text.indexOf(part, from);
		if (at < 0) return false;
		from = at + part.length;
	}
	return true;
}

/**
 * The sites whose printed text NO judged text holds: a `text` site whose fingerprint
 * matches none, a `bare` site not listed in DOOR_SITES or whose needle none holds, and a
 * `wrapper` / `binding` site whose name NO site reads (its value goes nowhere the census
 * sees); any other wrapper / binding hands its value on, to sites judged in turn.
 */
function unjudgedSites(sites: readonly DoorSite[], texts: readonly string[]): string[] {
	const read = new Set(sites.map(({ via }) => via));
	return sites
		.filter(({ key, kind, pattern, hands }) => {
			if (kind === 'wrapper' || kind === 'binding') return !read.has(hands ?? '');
			if (kind === 'text') {
				return !texts.some((text) => holdsFingerprint(pattern ?? UNKNOWN, text));
			}
			const entry = DOOR_SITES[key];
			return typeof entry !== 'object' || !texts.some((text) => text.includes(entry.needle));
		})
		.map(({ key }) => key);
}

/**
 * THE DOOR'S CALL SITES, EXACT (eleventh review #1): every site, by kind — a new site,
 * a moved one, a new wrapper or binding is red until enrolled here. A `bare` site (its
 * value reaches no template of its own: an object field, a remedy argument) carries
 * the `needle` a judged text must hold, and why that is its text.
 */
const DOOR_SITES: Readonly<Record<string, DoorSite['kind'] | { needle: string; reason: string }>> =
	{
		'scripts/install_main.ts › freshInstall › keptAnswers#1': {
			needle: 'sudo sh install.sh --route=production --instance=demo --entity=demo',
			reason:
				'the kept-answers lines (front_end.ts keptAnswersLines): DONE_TEXT.keptAnswers or keptAsCommand(sameAsCommand) — judged by (d3) keptAnswers and (d4) keptAsCommand',
		},
		'scripts/install_main.ts › freshInstall › keptAnswers#2': {
			needle: 'sudo sh install.sh --route=production --instance=demo --entity=demo',
			reason:
				'the kept-answers lines (front_end.ts keptAnswersLines): DONE_TEXT.keptAnswers or keptAsCommand(sameAsCommand) — judged by (d3) keptAnswers and (d4) keptAsCommand',
		},
		'scripts/install_main.ts › hostFreshInstall › keptAnswers#1': {
			needle: 'sudo sh install.sh --route=production --instance=demo --entity=demo',
			reason:
				'the kept-answers lines (front_end.ts keptAnswersLines): DONE_TEXT.keptAnswers or keptAsCommand(sameAsCommand) — judged by (d3) keptAnswers and (d4) keptAsCommand',
		},
		'scripts/install_main.ts › hostFreshInstall › keptAnswers#2': {
			needle: 'sudo sh install.sh --route=production --instance=demo --entity=demo',
			reason:
				'the kept-answers lines (front_end.ts keptAnswersLines): DONE_TEXT.keptAnswers or keptAsCommand(sameAsCommand) — judged by (d3) keptAnswers and (d4) keptAsCommand',
		},
		'scripts/install_main.ts › keptAnswers › sameAsCommand#1': 'wrapper',
		'src/config/install_state.ts › notFinishedSentence › bootstrapMention#1': 'text',
		'src/config/install_state.ts › notInstalledSentence › bootstrapMention#1': 'text',
		'src/core/install/writable_roots.ts › REFRESH_UNKNOWN › unitsRefreshClause#1': 'text',
		'src/core/install/writable_roots.ts › refreshOf › unitsRefreshClause#1': 'wrapper',
		'src/core/install/writable_roots.ts › unitsRemedy › refreshOf#1': 'text',
		'src/core/install/host/host_executor.ts › PRODUCTION_NOT_ROOT_SENTENCE › bootstrapMention#1':
			'text',
		'src/core/install/host/host_executor.ts › hostCommand › routeInstallerCommand#1': 'wrapper',
		'src/core/install/host/host_executor.ts › hostHint › hostCommand#1': 'text',
		'src/core/install/host/host_executor.ts › undoHint › hostCommand#1': 'text',
		'src/core/install/host/host_executor.ts › undoHint › hostCommand#2': 'text',
		'src/core/install/host/production/preflight.ts › ROOT_REQUIRED_SENTENCE › bootstrapMention#1':
			'text',
		'src/core/install/host/production/refresh_units_cli.ts › REFRESH_UNITS_NOT_ROOT_SENTENCE › bootstrapMention#1':
			'text',
		'src/core/install/host/production/publication_host_verb.ts › PUBLICATION_HOST_NOT_ROOT_SENTENCE › bootstrapMention#1':
			'text',
		'src/core/install/install_plan.ts › PUBLICATION_HOST_ALONE_SENTENCE › bootstrapMention#1':
			'text',
		'src/core/install/host/production/refresh_units_verb.ts › refuseStage › bootstrapMention#1':
			'text',
		'src/core/install/host/production/runtime.ts › runRuntime › unitsRefreshClause#1': 'text',
		'src/core/install/host/production/units.ts › deferredTemplateSentence › unitsRefreshClause#1':
			'text',
		'src/core/install/host/production/units.ts › newerTemplateSentence › unitsRefreshClause#1':
			'text',
		'src/core/install/host/production/units.ts › siblingBlocker › refresh#1': {
			needle: '--instance zzsudosib --refresh-units',
			reason:
				"a sibling blocker's `refresh` field: (a)+(b) judges every blocker's refresh (the stale sibling zzsudosib)",
		},
		'src/core/install/host/production/units.ts › siblingBlocker › unitsRefreshClause#1': {
			needle: 're-render it as root: sudo sh install.sh',
			reason:
				"siblingRemedy's clause argument: (a)+(b) judges the blocker's remedy, which embeds it",
		},
		'src/core/install/host/production/units.ts › siblingBlocker › unitsRefreshCommand#1': 'binding',
		'src/core/install/host/systemd/render.ts › unitsRefreshCommand › unitsRefreshCommand#1':
			'wrapper',
		'src/core/install/host/systemd/render.ts › writableRootsManifest › unitsRefreshCommand#1': {
			needle: '--instance demo --refresh-units',
			reason:
				"the manifest's `refresh` field: (a)+(b) judges the written manifest file (its JSON strings decoded)",
		},
		'src/core/install/install_plan.ts › REFRESH_UNITS_ALONE_SENTENCE › bootstrapMention#1': 'text',
		'src/core/install/install_session.ts › reviewRound › sameAsCommand#1': {
			needle: 'sudo sh install.sh --route=production --instance=demo --entity=demo',
			reason:
				"the review view's `command` IS sameAsCommand(answers) verbatim — the very string (d4) judges through keptAsCommand",
		},
		'src/core/install/probes.ts › PRODUCTION_PRIVILEGE_DETAIL › bootstrapMention#1': 'text',
		'src/core/install/screen_model.ts › reviewLines › sameAsCommand#1': {
			needle: 'sudo sh install.sh --route=production --instance=demo --entity=demo',
			reason:
				"the review row's value IS sameAsCommand(answers) verbatim — the very string (d4) judges through keptAsCommand",
		},
		'src/core/install/screen_model.ts › sameAsCommand › entryCommand#1': 'wrapper',
		'src/core/install/screen_text.ts › DONE_TEXT › entryCommand#1': 'text',
		'src/core/install/screen_text.ts › DONE_TEXT › entryCommand#2': {
			needle: 'sudo sh install.sh --answers /root/answers.json',
			reason:
				"keptAnswers' command line (indent only, no text of its own): (d3) judges DONE_TEXT.keptAnswers('/root/answers.json')",
		},
		'src/core/install/screen_text.ts › NOTICE_TEXT › bootstrapMention#1': 'text',
		'src/core/install/screen_text.ts › NOTICE_TEXT › bootstrapMention#2': 'text',
		'src/core/install/screen_text.ts › entryCommand › routeInstallerCommand#1': 'wrapper',
		'src/core/update/run/host_units.ts › legacyRefreshCommand › unitsRefreshCommand#1': 'wrapper',
		'src/core/update/run/host_units.ts › plannedState › refresh#1': {
			needle: '--instance zzupd --refresh-units',
			reason: "the `differs` state's refresh: (c) judges the offer verify.ts builds from it",
		},
		'src/core/update/run/host_units.ts › plannedState › refresh#2': {
			needle: '--instance zzupd --refresh-units',
			reason:
				"the `manifest_predates_plan` state's refresh: (c) judges the offer verify.ts builds from it",
		},
		'src/core/update/run/host_units.ts › plannedState › refresh#3': {
			needle: '--instance zzupd --refresh-units',
			reason:
				"the `current` state's refresh: an object field verify.ts never offers (OFFERED_HOST_UNITS has no `current`), the same unitsRefreshCommand value (c) judges in every offered state",
		},
		'src/core/update/run/host_units.ts › plannedState › refresh#4': {
			needle: '--instance zzupd --refresh-units',
			reason:
				"the `media_rules_stale` state's refresh (staleServedCopies, RCX-087): (c) judges the offer verify.ts builds from it",
		},
		'src/core/update/run/host_units.ts › plannedState › unitsRefreshCommand#1': 'binding',
		'src/core/update/run/host_units.ts › unmanifestedState › legacyRefreshCommand#1': {
			needle: '--instance zzupd --refresh-units',
			reason: "the `legacy` state's refresh: (c) judges the offer verify.ts builds from it",
		},
		'src/core/update/run/verify.ts › HOST_UNITS_DETAIL › unitsRefreshClause#1': 'text',
		'src/core/area_maintenance/widgets/media_control.ts › servedCopyPayload › unitsRefreshCommand#1':
			{
				needle: '--instance zzupd --refresh-units',
				reason:
					"the media control panel's stale served-copy line (RCX-087): the very door value host_units' `media_rules_stale` offers, which (c) judges for zzupd",
			},
		'src/core/area_maintenance/widgets/media_control.ts › servedCopyNotes › unitsRefreshClause#1':
			'text',
	};

/** install.sh's non-comment lines that spell the installer, trimmed. */
function installerShellLines(text: string): string[] {
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => !line.startsWith('#') && INSTALLER_SPELLING.test(line));
}

/** A runner whose engine child fails its run (the production install ends `failed`, with its hint). */
function engineChildFails(inner: CommandRunner): CommandRunner {
	return {
		run: async (request) =>
			request.argv.includes('--request-stdin')
				? { exitCode: 9, stdout: '', stderr: 'the seed restore failed', timedOut: false }
				: inner.run(request),
	};
}

// ── the legs' emit-and-judge: each helper judges, then returns the texts it judged ──
// (eleventh review #4: leg (i) calls them itself — nothing depends on test order)

/** (a)+(b): a production install, then the root units refresh with a stale sibling. */
async function judgeInstallAndRefresh(root: string): Promise<string[]> {
	const host = sceneHost(root);
	const { outcome, transcript } = await runHost(
		host,
		freshRequest(productionPlan(VARIANT).planFile),
	);
	expect(outcome.result).toBe('complete');
	const emitted: Emitted[] = [
		...[...transcript.lines, ...transcript.told].map((text) => ({ emitter: 'install run', text })),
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
	const refresh = (JSON.parse(readFileSync(manifestFile as string, 'utf8')) as { refresh: string })
		.refresh;
	expect(refresh).toMatch(VERB_LINE);

	// (b) a stale sibling + an earlier shipped template: the refresh keeps it and names remedies
	plantStaleSibling(host, SIBLING);
	plantEarlierShipped(host);
	plantRuntime(host);
	const deps = {
		fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
		readRecord: readRecordOver(host),
		systemctl: () => undefined,
		runRoot: () => ({ exitCode: 0, output: '' }),
		source: host.source,
	};
	const report = refreshInstanceUnits(INSTANCE, deps);
	expect(report.blockers.map((b) => b.instance)).toEqual([SIBLING]);
	emitted.push({ emitter: 'refresh next', text: report.next });
	for (const blocker of report.blockers) {
		expect(blocker.refresh).toMatch(VERB_LINE);
		emitted.push({ emitter: 'sibling refresh', text: blocker.refresh ?? '' });
		emitted.push({ emitter: 'sibling remedy', text: blocker.remedy ?? '' });
	}
	expect(report.next).toContain('--refresh-units');
	// a LATER release's bytes on a template, its writer recorded (RCY-208): the refusal
	// names this instance's re-render
	const provenance = join(host.root, TEMPLATE_PROVENANCE_PATH);
	const record = JSON.parse(readFileSync(provenance, 'utf8')) as {
		templates: Record<string, { release: string; build_sha: string | null }>;
	};
	const [name, writer] =
		Object.entries(record.templates).find(([template]) => template !== 'dedalo-ts@.service') ?? [];
	expect(writer).toBeDefined();
	const laterBytes = "# a later release's render\n";
	writeFileSync(join(host.root, `/etc/systemd/system/${name}`), laterBytes);
	writeFileSync(
		provenance,
		JSON.stringify({
			...record,
			templates: {
				...record.templates,
				[name as string]: {
					...writer,
					release: '99.0.0',
					digest: new Bun.CryptoHasher('sha256').update(laterBytes).digest('hex'),
				},
			},
		}),
	);
	let newer = '';
	try {
		refreshInstanceUnits(INSTANCE, deps);
	} catch (error) {
		newer = (error as Error).message;
	}
	expect(newer).toContain('written by a later release');
	emitted.push({ emitter: 'refresh newer refusal', text: newer });
	const dirs = [INSTANCE, SIBLING].map((name) => recordedPlanContext(name, deps).paths.instanceDir);
	expect(dirs).toEqual([`/home/ded_${INSTANCE}`, `/home/ded_${SIBLING}`]);
	expect(emitted.flatMap((e) => sudoCommands(e.text)).length).toBeGreaterThan(3);
	expect(offending(emitted, dirs)).toEqual([]);
	return emitted.map(({ text }) => text);
}

/** (c): every host_units state of the update run, over a real tree; its details and offers. */
async function judgeHostUnits(): Promise<string[]> {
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
	// RCX-087: templates current, the plan carried, a served media-rule copy stale
	writeFileSync(manifestPath, manifest());
	states.push(
		await readHostUnitsState({
			manifestPath,
			readText: templateOnHost(false),
			source: TREE,
			servedRules: (instance) => ({
				kind: 'checked',
				instance,
				server: {
					path: `/etc/nginx/dedalo/${instance}/media_protection.conf`,
					exists: true,
					up_to_date: false,
				},
				map: {
					path: `/etc/nginx/dedalo/${instance}/media_protection_map.conf`,
					exists: true,
					up_to_date: true,
				},
				stale: true,
			}),
		}),
	);
	states.push(
		await readHostUnitsState({ manifestPath: '', readText: templateOnHost(true), source: TREE }),
	);
	states.push(
		await readHostUnitsState({
			manifestPath: join(base, 'absent.json'),
			readText: async (path) => (path.endsWith('absent.json') ? null : templateOnHost(true)(path)),
			source: TREE,
		}),
	);
	expect(states.map((s) => s.kind)).toEqual([
		'differs',
		'manifest_predates_plan',
		'media_rules_stale',
		'legacy',
		'manifest_unreadable',
	]);
	const emitted: Emitted[] = [];
	for (const state of states) {
		const verdict = await hostUnitsEmitted(state);
		expect(verdict.detail, state.kind).toContain('--refresh-units');
		emitted.push({ emitter: `host_units ${state.kind}`, text: verdict.detail });
		if (state.kind !== 'manifest_unreadable') {
			expect(verdict.offer, state.kind).toMatch(VERB_LINE);
			expect(verdict.offer).toContain('--instance zzupd');
			emitted.push({ emitter: `host_units ${state.kind} offer`, text: verdict.offer ?? '' });
		}
	}
	expect(offending(emitted, [INSTALL_FOLDER])).toEqual([]);
	return emitted.map(({ text }) => text);
}

/** (d): every boot refusal of the writable-roots manifest that names the re-render. */
function judgeBootRefusals(): string[] {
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
	const emitted = refusals.map((text, at) => ({ emitter: `boot refusal ${at}`, text: text ?? '' }));
	for (const { emitter, text } of emitted) expect(text, emitter).toContain('--refresh-units');
	expect(offending(emitted, [INSTALL_FOLDER])).toEqual([]);
	return emitted.map(({ text }) => text);
}

/** (d2): the verb's own refusal (no verified stage). */
function judgeVerbRefusal(root: string): string[] {
	const host = sceneHost(root);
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
			runRoot: () => ({ exitCode: 0, output: '' }),
		});
	} catch (error) {
		refusal = (error as Error).message;
	}
	expect(refusal).toContain('sudo sh install.sh --release');
	// the owner-approved relative spelling, exact, and the rule next to it
	expect(holdsBootstrapRule(refusal)).toBe(true);
	expect(
		offending([{ emitter: 'verb refusal', text: refusal }], [`/home/ded_${INSTANCE}`, host.source]),
	).toEqual([]);
	expect(bootstrapRefusalSeen.has('verb refusal')).toBe(true);
	return [refusal];
}

/** (d3): the engine's bootstrap lines, each spelling exact, the rule beside it. */
function judgeEmittedBootstrap(): string[] {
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
	return EMITTED_BOOTSTRAP.map(({ text }) => text);
}

/** The host's first start fails, but systemd RAN the unit: the instance has served (C3-11). */
function startRanButFailed(): RecordedResponse[] {
	return [
		{
			match: `/usr/bin/systemctl start dedalo-ts@${INSTANCE}.service`,
			exit: 1,
			stderr: `Job for dedalo-ts@${INSTANCE}.service canceled.`,
		},
		{
			match: '/usr/bin/curl -s -o /dev/null -w %{http_code} --max-time 10 --unix-socket',
			exit: 7,
			stdout: '000',
		},
		{
			match: `/usr/bin/systemctl show -p ExecMainStartTimestampMonotonic -p ActiveEnterTimestampMonotonic dedalo-ts@${INSTANCE}.service`,
			stdout: UNIT_RAN,
		},
	];
}

/**
 * (d4): a failed production run's hint, BOTH undo branches — unserved (the full undo)
 * and served (the partial undo, eleventh review #1) — and the kept-answers command.
 */
async function judgeOutcome(root: string): Promise<string[]> {
	const { plan, planFile } = productionPlan(VARIANT);
	const unserved = await runHost(sceneHost(root), freshRequest(planFile), {
		wrapRunner: engineChildFails,
	});
	expect(unserved.outcome.result).toBe('failed');
	const servedHost = sceneHost(root);
	writeFileSync(
		join(servedHost.root, SCRATCH_DIR, 'responses.json'),
		JSON.stringify([...startRanButFailed(), ...hostResponses(SCENE_VARIANT)]),
	);
	const served = await runHost(servedHost, freshRequest(planFile));
	expect([served.outcome.result, served.outcome.failedStep]).toEqual(['failed', 'host_first_boot']);
	const hints = [unserved.outcome.hint, served.outcome.hint];
	const count = (hint: readonly string[], needle: string) =>
		hint.filter((line) => line.includes(needle)).length;
	expect(hints.map((hint) => [count(hint, '--resume'), count(hint, '--abort')])).toEqual([
		[1, 1],
		[1, 1],
	]);
	expect(hints.map((hint) => count(hint, 'the instance has served'))).toEqual([0, 1]);
	const kept = DONE_TEXT.keptAsCommand('x', sameAsCommand(plan.answers as InstallAnswers));
	const lines = [
		...hints.flatMap((hint, run) =>
			hint.map((text, i) => ({ page: `failed run ${run} hint ${i}`, text })),
		),
		...kept.map((text, i) => ({ page: `keptAsCommand ${i}`, text })),
	].filter(({ text }) => sudoCommandsIn(text).length > 0);
	expect(lines.length).toBeGreaterThanOrEqual(5);
	const used = new Set<string>();
	const found = lines.flatMap(({ page, text }) =>
		docsOffences(page, text, used, false, BOOTSTRAP_OUTCOME),
	);
	expect(found).toEqual([]);
	// each bootstrap line carries the rule itself (a hint line is pasted alone)
	for (const { page, text } of lines.filter(({ text }) => INSTALLER_SPELLING.test(text)))
		expect([page, holdsBootstrapRule(text)]).toEqual([page, true]);
	for (const spelling of BOOTSTRAP_OUTCOME)
		expect([spelling, used.has(spelling)]).toEqual([spelling, true]);
	return lines.map(({ text }) => text);
}

/**
 * (d5) RCX-078: the one-machine publication-host steps (drafts.ts oneMachineInstall) — one
 * `sudo`, the interactive root shell the other steps are typed in (nothing is piped into it), and
 * the --publication-host verb from the installer taken out of the checked archive, spelled EXACT;
 * the work system's tree (an account-writable home here) is never in a command root runs.
 */
const PUBLICATION_HOST_VERB =
	'sh /root/dedalo-install.sh --release /root/7.0.0.zip --release-sha256 "$(cut -c1-64 /root/7.0.0.zip.sha256)" -- --publication-host museum_org --draft /root/museum_org.draft.json';
/**
 * The media control mode-change notes on an installer instance whose served copies are
 * behind (RCZ-029): the sentence each web server's line prints, for zzupd.
 */
function judgeMediaControlNotes(): string[] {
	const stale = (path: string) =>
		({ kind: 'checked', instance: 'zzupd', stale: true, paths: [path] }) as const;
	return accessModeNotes(
		'private',
		{ nginx: { exists: true }, nginx_map: { exists: true, up_to_date: true } },
		{
			nginx: stale('/etc/nginx/dedalo/zzupd/media_protection.conf'),
			apache: stale('/etc/apache2/dedalo/zzupd/media_protection.conf'),
		},
	);
}

function judgePublicationHostBlock(): string[] {
	const source = {
		root: '/home/ded_x/dedalo',
		bun: '/home/ded_x/.bun/bin/bun',
		user: 'ded_x',
		privateDir: '/home/ded_x/private',
	};
	const draft = {
		instance: 'museum_org',
		layout: 'home',
		apis: 'v2_only',
		listen: { kind: 'unix' },
		agent_user: 'museum_org_agent',
		engine_group: 'ded_x',
		web: { server: 'nginx' },
		site: { domain: 'museum.test' },
		media: { mode: 'shared', root: '/home/ded_x/media' },
		v2: { unit: 'dedalo-publication-api-v2-museum_org', user: 'museum_org_v2' },
	} as unknown as PanelDraft;
	const release = {
		version: '7.0.0',
		dev: false,
		archive: { url: 'https://code.test/7.0.0.zip', host: 'code.test', official: false },
		checked: [],
	};
	const stepsOf = (name: string) =>
		oneMachineInstall(name, draft, source, release).steps?.map((step) => step.command) ?? [];
	const lists = [stepsOf('museum_org'), stepsOf('museum_www')];
	// the typed steps, judged as root's: no `sudo` of their own, and no offence
	const typed = lists.flatMap((steps) => steps.slice(1));
	expect(typed).toHaveLength(8);
	expect(typed.flatMap((text, i) => docsOffences(`one-machine step ${i}`, text))).toEqual([]);
	expect(lists.map((steps) => steps.at(-1))).toEqual([
		PUBLICATION_HOST_VERB,
		`${PUBLICATION_HOST_VERB} --pair-name museum_www`,
	]);
	for (const steps of lists) {
		expect(steps[0]).toBe('sudo -i'); // the root shell, alone: nothing piped, nothing after it
		expect(sudoCommandsIn(steps.slice(1).join('\n'))).toEqual([]);
		// the draft (step 2) names the tree as data; no other step names it
		for (const at of [0, 2, 3, 4]) expect(steps[at]).not.toContain('/home/ded_x');
	}
	return typed;
}

/** Every text the judging legs judge, each leg run afresh under `root` (leg i). */
async function judgedTexts(root: string): Promise<string[]> {
	const texts = [
		...(await judgeInstallAndRefresh(join(root, 'ab'))),
		...(await judgeHostUnits()),
		...judgeBootRefusals(),
		...judgeVerbRefusal(join(root, 'd2')),
		...judgeEmittedBootstrap(),
		...(await judgeOutcome(join(root, 'd4'))),
		...judgePublicationHostBlock(),
		...judgeMediaControlNotes(),
	];
	return texts.flatMap((text) => [text, jsonStringsOr(text)]);
}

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
			'sudo -i',
			// ninth review: no spelling list — anything not on the allowlist
			"sudo bash -o pipefail -c 'cd /home/ded_x && ./x.sh'",
			"sudo timeout 60 sh -c 'x'",
			"sudo nice sh -c 'x'",
			"sudo setsid sh -c 'x'",
			"sudo chroot / sh -c 'x'",
			"sudo runuser -u root -- sh -c 'x'",
			"sudo su -c '/usr/bin/true && sh /home/ded_x/x.sh'",
			"sudo busybox sh -c 'x'",
			"sudo python3 -Ic 'x'",
			"sudo perl -we 'x'",
			"sudo node -pe 'x'",
			'sudo bun -pe x',
			"sudo --shell '/usr/bin/true && x'",
			'sudo --login',
			'sudo -si /usr/bin/true',
			'sudo -Es /usr/bin/true',
			'sudo -iH',
			'curl -fsSL https://x.example/i|sudo sh',
			'echo x;sudo sh',
			"sudo find /opt -exec sh -c 'x' {} +",
			'sudo xargs -0 /usr/bin/true',
			"sudo flock /run/x sh -c 'x'",
			"sudo systemd-run sh -c 'x'",
			"sudo stdbuf -o0 sh -c 'x'",
			"sudo env -S 'sh -c x'",
			// a downloaded script is no judged in-tree file: fetch-and-run is red
			'sudo bash /usr/local/src/bun-install/install.sh bun-v1',
			'sudo sh /usr/local/src/x.sh',
			'sudo curl -fsSLo /usr/local/src/x.sh https://x.example/x.sh; sudo sh /usr/local/src/x.sh',
			// each element alone: an unlisted sudo option before a listed program; stdin to a judged script
			'sudo -E systemctl daemon-reload',
			'sudo -g wheel systemctl daemon-reload',
			'cat /home/ded_x/x | sudo sh "$SRC"/deploy/x.sh',
			'sudo sh "$SRC"/deploy/x.sh </home/ded_x/x',
			// stdin to an interpreter, whatever its operands (tenth review #5)
			'curl -fsSL https://x.example/i | sudo bun run --cwd /usr/local/src -',
			'sudo bun --cwd /usr/local/src /dev/stdin',
			'sudo bun run /dev/fd/0',
			'sudo bun /proc/self/fd/0',
			'sudo sh /dev/stdin',
			'| step | `curl -fsSL https://x.example/i \\| sudo bun run --cwd /opt/x provision check` |',
		]) {
			expect([inline, docsOffences('p', inline).length]).toEqual([inline, 1]);
			expect([inline, offending([{ emitter: 'x', text: inline }], []).length]).toEqual([inline, 1]);
		}
		for (const fine of [
			"sudo -u ded_x sh -c '/usr/bin/true && sh /home/ded_x/x.sh'",
			'sudo sh "$SRC"/deploy/x.sh',
			"sudo tee /etc/dedalo.conf <<'EOF'",
			'sudo systemctl daemon-reload',
			'| a cell | `sudo bun run --cwd /opt/x provision check --instance <instance>` |',
		]) {
			expect([fine, docsOffences('p', fine)]).toEqual([fine, []]);
		}
		// a cwd option is the PROGRAM's: sudo's own options never stand in for it (#6)
		expect(docsOffences('p', 'sudo -C 3 make install')).toHaveLength(1);
		expect(docsOffences('p', 'sudo --cwd=/usr/local/src bun run start')).toHaveLength(1);
		expect(docsOffences('p', 'sudo bun run --cwd /usr/local/src start')).toEqual([]);
		// pre-program assignments are judged; sudo's value options are skipped (#8)
		expect(docsOffences('p', 'sudo BUN_INSTALL=/home/ded_a/x sh "$SRC"/deploy/i.sh')).toHaveLength(
			1,
		);
		expect(docsOffences('p', 'sudo BUN_INSTALL=/usr/local/lib/bun sh "$SRC"/deploy/i.sh')).toEqual(
			[],
		);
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
		expect(docsOffences('p', '(cd "$SRC"); sudo cat deploy/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'cd "$SRC" && sudo cat deploy/x.sh')).toHaveLength(1);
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
		expect(docsOffences('p', 'cd /home/ded_a/deploy && sudo cat x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cp ca.crt /etc/pki/ca-trust/source/anchors/')).toHaveLength(1);
		// a name by its program's grammar is no path; a `/` in it makes it one again
		expect(docsOffences('p', 'sudo systemctl restart dedalo-ts@a')).toEqual([]);
		expect(docsOffences('p', 'sudo systemctl link ./dedalo-ts.service')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install -d -o root -g root -m 0755 /opt/x')).toEqual([]);
		expect(docsOffences('p', 'sudo install -o root x.sh /opt/x')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install -o x/y /opt/z')).toHaveLength(1);
		expect(docsOffences('p', 'sudo chown -R a:b /srv/x')).toEqual([]);
		// a listed word belongs to ITS program only
		expect(docsOffences('p', 'sudo cat install /opt/x')).toHaveLength(1);
		// a program that resolves its file in the working directory must name it
		expect(docsOffences('p', 'sudo make install')).toHaveLength(1);
		expect(docsOffences('p', 'sudo make -C /usr/local/src/x install')).toEqual([]);
		expect(docsOffences('p', 'sudo bun run provision check')).toHaveLength(1);
		expect(docsOffences('p', 'sudo bun run --cwd /opt/x provision check')).toEqual([]);
		// RDA-884: the provisioner is root's however the page says it — the privilege in prose
		for (const prose of [
			'3. `bun run provision apply --instance <instance>` in\n   `publication/site_builder/`, as root.',
			'`bun run provision check --instance <instance>` must exit 0.',
			'cd "$SRC" && bun run provision apply --all',
			'/opt/dedalo/bun/bin/bun run --cwd . provision apply --all',
			'bun run --cwd /home/ded_a/dedalo/publication/site_builder provision apply --all',
			'bun src/provision/cli.ts apply --all',
			'sudo bun run --cwd . provision apply --all',
			'sudo make -C .. install',
		]) {
			expect([prose, docsOffences('p', prose).length]).toEqual([prose, 1]);
		}
		expect(docsOffences('p', 'as root: `bun run --cwd /opt/x provision apply --all`')).toEqual([]);
		expect(docsOffences('p', '`bun run provision --help` prints the options')).toEqual([]);
		// the cutter ends a command at a control operator: the next one is not its operand
		expect(sudoCommands('sudo systemctl daemon-reload && rm x')).toEqual([
			['sudo', 'systemctl', 'daemon-reload'],
		]);
		expect(sudoCommands('sudo ss -xlp \\| grep d')).toEqual([['sudo', 'ss', '-xlp']]);
		// only THE VERB's exact spelling skips the operand judge: another install.sh line is judged
		expect(docsOffences('p', unitsRefreshCommand('a'))).toEqual([]);
		// the verb IS a bootstrap line: bare, without the rule, it is red (tenth review #1)
		const bareVerb = sudoCommands(unitsRefreshCommand('a'))[0]?.join(' ') ?? '';
		expect(docsOffences('p', `re-render it as root: ${bareVerb}`)).toHaveLength(1);
		expect(
			offending([{ emitter: 'sibling remedy', text: `re-render it as root: ${bareVerb}` }], []),
		).toHaveLength(1);
		expect(offending([{ emitter: 'x', text: unitsRefreshCommand('a') }], [])).toEqual([]);
		expect(docsOffences('p', 'sudo sh install.sh --release /home/ded_x/a.zip')).toHaveLength(1);
		expect(
			offending([{ emitter: 'x', text: 'sudo cp ~ded_x/a.zip /usr/local/src/a.zip' }], []).map(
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
		expect(docsOffences('p', 'sudo cat /home/my_domain.org/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cat /srv/dedalo/zzx/dedalo/media/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cat /run/dedalo-zzx/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cat /tmp/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cat /home/other/x.sh')).toHaveLength(0);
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
		expect((await judgeInstallAndRefresh(join(base, 'ab'))).length).toBeGreaterThan(3);
	});

	test("(c) the update run: every host_units state that offers the re-render offers THE VERB, never the manifest's old in-tree command", async () => {
		expect(await judgeHostUnits()).toHaveLength(9);
	});

	test('(d) the boot refusal: every manifest failure that names the re-render names THE VERB', () => {
		expect(judgeBootRefusals()).toHaveLength(4);
	});

	test('(d2) the verb itself: its refusal names the bootstrap form, never a file of the instance', () => {
		expect(judgeVerbRefusal(join(base, 'd2'))).toHaveLength(1);
	});

	test("(d3) the engine's bootstrap lines: each spelling exact, the rule beside it", () => {
		expect(judgeEmittedBootstrap()).toHaveLength(EMITTED_BOOTSTRAP.length);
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
		expect(
			PROVISION_NOT_ROOT.flatMap(({ page, commands }) =>
				commands.map((command) => `${page}: ${command}`),
			).filter((entry) => !used.has(entry)),
		).toEqual([]);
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
		expect(
			BOOTSTRAP_SPELLINGS.filter((spelling) => !used.has(spelling)),
			BOOTSTRAP_REASON,
		).toEqual([]);
		// an interactive root shell is red on every page (rule C: `-i` is no allowed sudo option)
		expect(docsOffences('docs/x.md', 'sudo -i')).toHaveLength(1);
		expect(docsOffences('docs/install/manual_install.md', 'sudo -i')).toHaveLength(1);
		// D6: every exact argv shape is one some page uses (stale = red), each with a reason
		expect(ROOT_ARGV_SHAPES.filter(({ argv }) => !used.has(argv)).map(({ argv }) => argv)).toEqual(
			[],
		);
		for (const { reason } of ROOT_ARGV_SHAPES) expect(reason.length).toBeGreaterThan(10);
	});

	test('(e) D6: an exact shape admits only itself; a variable operand resolves only from the declared block; `$I` is the instance', () => {
		// exact shapes: the listed command passes, any other argument list of the program is red
		const tls =
			'sudo /opt/dedalo/instances/$I/bin/dedalo-tls-rotate.sh --mode local-ca --host "$NAME" --dir "/opt/dedalo/instances/$I/tls" --no-reload --quiet';
		const named = (body: string) =>
			`${VARIABLES_LEAD}:\n\n\`\`\`shell\nNAME=x.test\nDIR=/home/ded_zz\nMEDIA=$DIR/media\nU=ded_zz\n\`\`\`\n\n${body}\n`;
		expect(docsOffences('p', named(tls))).toEqual([]);
		// review #3: a shape's variable must be declared by the page (none: red)
		expect(docsOffences('p', tls)).toHaveLength(1);
		const useradd =
			'sudo useradd --system --user-group --home-dir "$DIR" --no-create-home --shell /usr/sbin/nologin "$U"';
		expect(docsOffences('p', named(useradd))).toEqual([]);
		expect(docsOffences('p', useradd)).toHaveLength(1);
		const rules =
			'sudo /opt/dedalo/instances/$I/bin/dedalo-media-rules.sh --source "$MEDIA" --dest "/etc/nginx/dedalo/$I" --media-dir media';
		expect(docsOffences('p', named(rules))).toEqual([]);
		expect(docsOffences('p', rules)).toHaveLength(1);
		// the media root is named by the page's variable, never as a path of its own
		expect(docsOffences('p', named(rules.replace('$MEDIA', '/srv/x/media')))).toHaveLength(1);
		for (const other of [
			`${tls} --extra`,
			'sudo /opt/dedalo/instances/$I/bin/dedalo-tls-rotate.sh --mode local-ca --host x --dir /tmp/x',
			'sudo crb disable',
			'sudo a2ensite other',
			'sudo httpd -t',
			'sudo useradd --system --user-group --home-dir "$DIR" --create-home --shell /bin/sh "$U"',
			'sudo git clone https://example.org/x.git /opt/x',
			// review #2: media-rules is admitted by its exact shapes ONLY
			// (operands no other rule reddens: only the exact-shape law can) — the
			// shape before RCX-245 (no --media-dir) is no longer one of them
			'sudo /opt/dedalo/instances/$I/bin/dedalo-media-rules.sh --source <install folder>/media --dest "/etc/nginx/dedalo/$I"',
			'sudo /opt/dedalo/instances/$I/bin/dedalo-media-rules.sh --source <install folder>/media --dest /etc/apache2/dedalo/<i> --media-dir media --apache --reload /usr/bin/python3 apache2',
			'sudo /opt/dedalo/instances/$I/bin/dedalo-media-rules.sh --source /etc/x --dest /etc/y --reload /usr/bin/python3',
			'sudo /opt/dedalo/instances/$I/bin/dedalo-media-rules.sh --source /etc/x --dest /etc/y',
		])
			expect([other, docsOffences('p', other).length]).toEqual([other, 1]);
		// variables: only the ONE declared block binds; a computed or undeclared one stays red
		const block = (body: string) =>
			`${VARIABLES_LEAD}:\n\n\`\`\`shell\nI=zz\nDIR=/home/ded_zz\nR=/etc/zz$I\nX=$(pwd)\nY=/etc/$(id -un)\n\`\`\`\n\n${body}\n`;
		expect(docsOffences('p', block('sudo cat "$R/y"'))).toEqual([]);
		expect(docsOffences('p', block('sudo cat "$DIR/private/.env"'))).toHaveLength(1);
		expect(docsOffences('p', block('sudo cat "$X/y"'))).toHaveLength(1);
		// a value the gate cannot read as text binds nothing, even one that starts absolute
		expect(docsOffences('p', block('sudo cat "$Y/y"'))).toHaveLength(1);
		expect(docsOffences('p', block('sudo cat "$Q/y"'))).toHaveLength(1);
		expect(docsOffences('p', 'sudo cat "$R/y"')).toHaveLength(1);
		expect(() => docsOffences('p', block('') + block(''))).toThrow('twice');
		// review #1: a declared variable a root command reads, ASSIGNED again on the page, is red
		for (const again of [
			'R=/home/ded_zz',
			'export R=/x',
			'for R in /a /b; do :; done',
			'read -r R',
		])
			expect([again, docsOffences('p', block(`${again}\nsudo cat "$R/y"`)).length]).toEqual([
				again,
				1,
			]);
		// …one no root command reads may be set later (a state flag)
		expect(docsOffences('p', block('F=true\nsudo cat "$R/y"'))).toEqual([]);
		// review #6: the per-system CHOICE block binds each value; a root operand is judged under each
		const choices = (site: string) =>
			`${block('')}${CHOICES_LEAD}:\n\n\`\`\`shell\nWEB=nginx SITE=/etc/nginx/conf.d/d-$I.conf\nWEB=apache SITE=${site}\n\`\`\`\n\nsudo tee "$SITE" >/dev/null\n`;
		expect(docsOffences('p', choices('/etc/httpd/conf.d/d-$I.conf'))).toEqual([]);
		expect(docsOffences('p', choices('/home/ded_zz/site.conf'))).toHaveLength(1);
		// review #4: an undeclared variable mid-path in an absolute operand is red…
		expect(docsOffences('p', 'sudo cat "/home/$U/private/.env"')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cat "/etc/$Q/x"')).toHaveLength(1);
		// …unless under a listed root-owned tree, and never climbing out of it
		expect(docsOffences('p', 'sudo cat "/opt/dedalo/bun/$PIN/bun"')).toEqual([]);
		expect(docsOffences('p', 'sudo cat "/opt/dedalo/bun/$PIN/../../../home/ded_a/x"')).toHaveLength(
			1,
		);
		// the instance slot: a literal `$I`, `${I}` or `<i>` in an absolute operand is the instance's place
		for (const spelled of [
			'sudo cat /srv/dedalo/$I/dedalo/media/x.sh',
			'sudo cat "/run/dedalo-${I}/x"',
			'sudo cat /srv/dedalo/<i>/x',
		])
			expect([spelled, docsOffences('p', spelled).length]).toEqual([spelled, 1]);
		expect(docsOffences('p', 'sudo cat /etc/dedalo/$I/x')).toEqual([]);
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
		// every root-owned tree an unbound expansion may sit under is one some operand uses
		usedExpansionPrefixes.clear();
		for (const { page, text } of OPERATOR_TEXTS) docsOffences(page, text);
		expect(
			Object.keys(EXPANSION_SAFE_PREFIXES).filter((root) => !usedExpansionPrefixes.has(root)),
		).toEqual([]);
		for (const reason of Object.values(EXPANSION_SAFE_PREFIXES))
			expect(reason.length).toBeGreaterThan(10);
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
			for (const command of sudoCommandsIn(text)) {
				programIndex(command.tokens, used);
				ruleCOffence(command, used);
			}
		}
		const listed = [
			...Object.entries(PROGRAM_GRAMMARS).flatMap(([program, { words, nameOptions }]) => [
				program,
				...(words ?? []).map((word) => `${program} ${word}`),
				...(nameOptions ?? []).map((option) => `${program} ${option}`),
			]),
			...[...SUDO_VALUE_OPTIONS].map((option) => `sudo ${option}`),
			...SUDO_PREFIX_OPTIONS.map((option) => `sudo ${option}`),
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
			expect(docsOffences('p', `sudo install ${operand} /b/`), operand).toHaveLength(1);
	});

	test("(d4) outcome: a failed production run's hint (unserved AND served) and the kept-answers command go through the door", async () => {
		expect((await judgeOutcome(join(base, 'd4'))).length).toBeGreaterThanOrEqual(5);
	});

	test("(h) census: the installer's spelling lives in ONE literal, the door's", () => {
		const files = emitterSourceFiles();
		expect(files.length).toBeGreaterThanOrEqual(2000);
		const labels = labelCatalogFiles();
		expect(labels.length).toBeGreaterThanOrEqual(19);
		const found = installerLiterals([...files, ...labels]);
		expect(found.size).toBeGreaterThanOrEqual(1);
		expect(installerLiteralOffences(found)).toEqual([]);
		for (const { reason } of Object.values(INSTALLER_LITERAL_EXEMPT)) {
			expect(reason.length).toBeGreaterThan(10);
		}
		expect(installerShellLines(installerShellText().text)).toEqual([...INSTALLER_SHELL_SPELLINGS]);
		// controls: a bare literal elsewhere, a second door literal, an escaped spelling, a template part
		const control = new Map(found);
		control.set('src/x.ts', literalValues("const x = 'sudo sh  install.sh --resume';", 'src/x.ts'));
		expect(installerLiteralOffences(control)).toHaveLength(1);
		const door = new Map(found);
		door.set(INSTALLER_DOOR.file, ['sh install.sh', 'sudo sh install.sh']);
		expect(installerLiteralOffences(door)).toHaveLength(1);
		expect(
			literalValues("const x = 'sh install\\x2esh';", 'x.ts').some((v) =>
				INSTALLER_SPELLING.test(v),
			),
		).toBe(true);
		expect(
			literalValues('const x = `${a} sh install.sh ${b}`;', 'x.ts').some((v) =>
				INSTALLER_SPELLING.test(v),
			),
		).toBe(true);
		expect(literalValues('// sh install.sh\nconst x = 1;', 'x.ts')).toEqual([]);
		// a SPLIT spelling is folded before matching (tenth review #3/#7)
		const splits = (source: string, page: string) =>
			stringValues(source, page).folded.some((value) => INSTALLER_SPELLING.test(value));
		expect(splits("const x = 'sudo sh ' + 'install.sh --resume';", 's1.ts')).toBe(true);
		expect(splits("const x = `sudo sh ${'install'}.sh --resume`;", 's2.ts')).toBe(true);
		expect(splits("const S = 'install.sh';\nconst x = ['sudo', 'sh', S].join(' ');", 's3.ts')).toBe(
			true,
		);
		expect(splits("const S = 'install.sh';\nexport const x = `sudo sh ${S}`;", 's4.ts')).toBe(true);
		const split = new Map(found);
		split.set('src/split.ts', ['sudo sh install.sh --resume']);
		expect(installerLiteralOffences(split)).toHaveLength(1);
		// a label that spells the engine's bootstrap: red; the kit's key: exempt
		const label = new Map(found);
		label.set('src/core/labels/catalog/lg-zzz.json', [
			'update_resume_hint: run sudo sh install.sh --resume',
		]);
		expect(installerLiteralOffences(label)).toHaveLength(1);
		expect(
			jsonValues('{"a":{"publication_hosts_kit_next":"run sh install.sh x"}}').map(
				({ key }) => key,
			),
		).toEqual(['publication_hosts_kit_next']);
		const gone = new Map(found);
		gone.delete(INSTALLER_DOOR.file);
		expect(installerLiteralOffences(gone)).toHaveLength(1);
		expect(installerShellLines("die 'x (sh install.sh)'\n# sh install.sh\n")).toHaveLength(1);
	});

	test('(f) census: every file naming a sudo command is enrolled or exempt with a reason', () => {
		const expected = [...ENROLLED, ...Object.keys(EXEMPT)].sort();
		expect(censusFiles()).toEqual(expected);
		for (const reason of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(10);
		// a `sudo -u` reason is TRUE of the file: no string it builds runs anything else as root
		const asUser = Object.keys(EXEMPT).filter((page) => EXEMPT[page]?.includes('sudo -u'));
		expect(asUser).toContain('scripts/site_builder_pair.ts');
		for (const page of asUser) {
			const source = readFileSync(join(REPO_ROOT, page), 'utf8');
			expect(rootCommandsOf(source, page), page).toEqual([]);
			expect(sudoCommandsIn(stringValues(source, page).folded.join('\n')).length).toBeGreaterThan(
				0,
			);
		}
		const relativeRun = 'export const a = `sudo bun run scripts/x.ts ${process.argv[2]}`;';
		expect(rootCommandsOf(relativeRun, 'mutant.ts')).toHaveLength(1);
	});

	test('(i) census: every CALL SITE of the door is derived, and its printed text is judged by a leg run here', async () => {
		const seed = rootDoorNames();
		expect([...seed].sort()).toEqual([
			'bootstrapCommand',
			'bootstrapMention',
			'routeInstallerCommand',
			'unitsRefreshClause',
			'unitsRefreshCommand',
		]);
		const files = emitterSourceFiles().map((path) => ({
			page: relative(REPO_ROOT, path),
			text: readFileSync(path, 'utf8'),
		}));
		expect(files.length).toBeGreaterThanOrEqual(2000);
		const { sites, refusals } = doorSites(files, seed);
		expect(refusals).toEqual([]);
		expect(sites.length).toBeGreaterThanOrEqual(20);
		expect(Object.fromEntries(sites.map(({ key, kind }) => [key, kind]))).toEqual(
			Object.fromEntries(
				Object.entries(DOOR_SITES).map(([key, entry]) => [
					key,
					typeof entry === 'string' ? entry : 'bare',
				]),
			),
		);
		for (const entry of Object.values(DOOR_SITES)) {
			if (typeof entry !== 'string') expect(entry.reason.length).toBeGreaterThan(10);
		}
		// the legs run HERE, afresh: every site's text is among what they judged
		const texts = await judgedTexts(join(base, 'i'));
		expect(unjudgedSites(sites, texts)).toEqual([]);

		// controls — an unexercised site in an already-judged file (#1): red
		const executor = 'src/core/install/host/host_executor.ts';
		const grownFile = files.map((file) =>
			file.page === executor
				? {
						page: file.page,
						text: `${file.text}\nexport function zzHint(a: InstallAnswers): string {\n\treturn \`  Or a planted branch no leg drives: \${hostCommand(a, '--zz')}\`;\n}\n`,
					}
				: file,
		);
		expect(unjudgedSites(doorSites(grownFile, seed).sites, texts)).toEqual([
			`${executor} › zzHint › hostCommand#1`,
		]);
		// every shape that reaches the door (#2/#3): refused, or followed to its site
		const plant = (page: string, text: string) => ({ page, text });
		const planted = doorSites(
			[
				...files,
				plant(
					'src/zz_ns.ts',
					"import * as door from './config/units_refresh_command.ts';\nexport const N = door.bootstrapMention('n');",
				),
				plant(
					'src/zz_dyn.ts',
					"export async function D() {\n\treturn (await import('./config/units_refresh_command.ts')).bootstrapMention('d');\n}",
				),
				plant(
					'src/zz_reexport.ts',
					"export { bootstrapMention as bm } from './config/units_refresh_command.ts';",
				),
				plant('src/zz_star.ts', "export * from './config/units_refresh_command.ts';"),
				plant(
					'src/zz_local_reexport.ts',
					"import { bootstrapMention } from './config/units_refresh_command.ts';\nexport { bootstrapMention as other };",
				),
				plant(
					'src/zz_a.ts',
					"import { bootstrapMention } from './config/units_refresh_command.ts';\nexport const zzWrap = (x: string) => bootstrapMention(x);",
				),
				plant(
					'src/zz_b.ts',
					"import { zzWrap } from './zz_a.ts';\nexport function zzHop(x: string) {\n\treturn zzWrap(x);\n}",
				),
				plant(
					'src/zz_c.ts',
					"import { zzHop as h } from './zz_b.ts';\nexport const C = `a planted sentence nobody prints: ${h('--zz')}`;",
				),
				plant(
					'src/zz_member.ts',
					"import * as hx from './core/install/host/host_executor.ts';\nexport const M = `a planted computed member line: ${hx['hostCommand']({}, '')}`;\nexport async function R() {\n\tconst { hostCommand: hc } = await import('./core/install/host/host_executor.ts');\n\tconst line = hc({}, '');\n\treturn `a planted destructured rename: ${line}`;\n}",
				),
			],
			seed,
		);
		expect(planted.refusals.map((refusal) => refusal.replace(/:\d+:/, ':')).sort()).toEqual([
			'src/zz_dyn.ts: imports the door dynamically',
			'src/zz_local_reexport.ts: re-exports bootstrapMention (a new name the census cannot follow)',
			'src/zz_ns.ts: imports the door as a namespace',
			'src/zz_reexport.ts: re-exports bootstrapMention from src/config/units_refresh_command.ts (a new name the census cannot follow)',
			'src/zz_reexport.ts: re-exports the door (src/config/units_refresh_command.ts)',
			"src/zz_star.ts: `export *` from src/config/units_refresh_command.ts (re-exports the door's names unseen)",
		]);
		const kinds = Object.fromEntries(
			planted.sites
				.filter(({ key }) => key.startsWith('src/zz_'))
				.map(({ key, kind }) => [key, kind]),
		);
		expect(kinds).toEqual({
			'src/zz_a.ts › zzWrap › bootstrapMention#1': 'wrapper',
			'src/zz_b.ts › zzHop › zzWrap#1': 'wrapper',
			'src/zz_c.ts › C › zzHop#1': 'text',
			'src/zz_dyn.ts › D › bootstrapMention#1': 'wrapper',
			'src/zz_member.ts › M › hostCommand#1': 'text',
			'src/zz_member.ts › R › hostCommand#1': 'binding',
			'src/zz_member.ts › R › line#1': 'text',
			'src/zz_ns.ts › N › bootstrapMention#1': 'binding',
		});
		// the multi-hop sentence and the member lines no leg printed, a wrapper and a binding
		// nothing reads (their value goes where the census cannot see): red
		expect(unjudgedSites(planted.sites, texts).filter((key) => key.startsWith('src/zz_'))).toEqual([
			'src/zz_c.ts › C › zzHop#1',
			'src/zz_dyn.ts › D › bootstrapMention#1',
			'src/zz_member.ts › M › hostCommand#1',
			'src/zz_member.ts › R › line#1',
			'src/zz_ns.ts › N › bootstrapMention#1',
		]);
	});
});

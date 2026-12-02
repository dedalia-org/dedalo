/**
 * THE DÉDALO FAPOLICYD RULE FILE (C6 campaign 2026-11-30, S4: RHEL 10.2 with fapolicyd running) —
 * ONE renderer for every writer: the work system's bootstrap (install.sh, its shell twin
 * `fapolicyd_rules_text`, held byte-equal by test/unit/install_bootstrap_fapolicyd.test.ts), the
 * work system's production installer (src/core/install/host/production/runtime.ts: the instance's
 * rule), and the commands `provision init` prints for a one-machine host
 * (init/compare.ts `host.fapolicyd_work`).
 *
 * WHY RULES, NOT TRUST ENTRIES. fapolicyd's default rules deny an untrusted program every file it
 * types as a language (`.js`, `.ts`: 70-trusted-lang `deny_audit perm=any all : ftype=%languages`)
 * and an unprivileged account every untrusted program (90-deny-execute). Bun is an interpreter: it
 * reads its own TypeScript, every dependency, and the package cache it copies from. Trusting files
 * one by one in the trust database (what the C6 operator did by hand) needed the whole work tree,
 * 35 318 files, and overflowed fapolicyd's database (`MDB_MAP_FULL`, silently: the CLI still said
 * "notified") — and every update, every `bun install`, every published client file would need
 * the same again. A rule file names DIRECTORIES:
 *
 *   allow perm=execute all : dir=<runtime dir>/
 *       any account may run a program under the runtime directory — so it is a directory only
 *       root can put a program in (/opt/dedalo/bun/, the bootstrap's /var/lib/dedalo-install/bun/),
 *       and the renderer takes it only as a RootOnlyRuntime: judged, never assumed (below);
 *   allow perm=open dir=<runtime dir>/ : dir=<tree>/
 *       a program under the runtime directory may open every file of the tree (the Dédalo code,
 *       its node_modules, its package cache, the published client).
 *
 * Nothing else in a rule set of runtimes and trees (a set may add the three kinds of line
 * FapolicydRules documents — one file for the runtimes, a tree or a file for every program — and
 * says there what each gives): no subject other than those runtimes gains anything, no file outside the named
 * trees is opened by them through this file (anything else they open is judged by the host's
 * own rules, exactly as before). The subject is matched by its DIRECTORY, so the rule outlives a
 * Bun pin change (`/opt/dedalo/bun/<pin>/bun`). The trade, stated: a language file written into
 * a named tree runs under those runtimes without a trust check — the tree is the instance's own,
 * as it is for every interpreter fapolicyd does not police.
 *
 * WHERE. `/etc/fapolicyd/rules.d/40-dedalo-<name>.rules`. fagenrules concatenates rules.d in
 * version-sort order and the FIRST matching rule decides, so the name is the precedence:
 * `40-dedalo-…` sorts after 40-bad-elf (a malformed ELF stays denied for everyone) and BEFORE
 *   41-shared-obj   `deny_audit perm=open all : ftype=application/x-sharedlib` (untrusted)
 *   42-trusted-elf, 43-known-elf (the restrictive set's execute deny)
 *   70-trusted-lang `deny_audit perm=any all : ftype=%languages` (untrusted)
 *   90-deny-execute
 * — every rule that would deny. Measured on RHEL 10.2, fapolicyd 2.0.1, its sample rules.
 *
 * WHY BEFORE 41 (C7 campaign 2026-11-30, S4). The files were first named `42-dedalo-…`, after
 * 41-shared-obj, to keep untrusted shared objects denied. Measured: the bootstrap's
 * `bun install` then died on the ONE package that ships a native library
 * (`@opentui/core-linux-<cpu>/libopentui.so`: "EPERM: failed copying files from cache") — 41's
 * deny is for every subject and is read first, so no `allow … dir=` in a later file can admit
 * the open, and the installer's own TUI could never load it either. A shared object of a named
 * tree is code of that tree exactly as its `.js` is: the runtime already runs whatever the tree
 * holds (the trade stated above), and a library adds nothing to what that code may do. So the
 * open rule covers it, for the SAME subject (the root-only runtime directory) and the SAME
 * trees — no trust entry (the cache copy and the node_modules copy are two paths, and every
 * `bun install` would need them again), and no second file. Other programs gain nothing: an
 * untrusted library of these trees stays denied to everything that is not that runtime.
 *
 * THE INSTALLER'S OWN RUNTIME (C7 campaign 2026-11-30, S4 F6). deploy/install.sh runs the guided
 * install with the Bun it staged and verified, as root. That run reads the host it configures:
 * the staged code, the tree it installs (and re-hashes), the web server's configuration and
 * polkit's rules, whatever libmagic types them — files nobody can list ahead. It was let through
 * by one hand-run trust entry for that Bun (`dedalo_init_<instance>`: the last hand step of a
 * RHEL install). It is a rule now, `everyFile`:
 *
 *   allow perm=execute all : dir=<stage>/bun/
 *   allow perm=open dir=<stage>/bun/ : all
 *
 * "every file" is what the trust entry gave that Bun, so the directory must be more than root's
 * alone: CLOSED — mode 0700, so no other account can even reach a program in it (the execute
 * line is for `all`, but only root gets there). The renderer takes `everyFile` only with
 * runtimes judgeClosedRuntimeDir issued. install.sh writes the file (its shell twin
 * `init_rules_text`, held byte-equal by tests/init_install_sh.test.ts); init removes it with the
 * stage once the install converged (init/act.ts cleanupAfterSuccess).
 *
 * A FILE IS OURS when its first line is `# dedalo-fapolicyd-rules: <name>`: a writer never
 * replaces a file without it (the operator's own file under our name stays theirs).
 *
 * After a change fapolicyd must read it: `systemctl try-restart fapolicyd` (its ExecStartPre runs
 * fagenrules; Type=notify, so the restart returns once the rules are loaded; a stopped daemon
 * reads the file when it starts) — or `fagenrules --load` (compiles, then HUPs a running daemon).
 *
 * PURE, ZERO-DEPENDENCY.
 */

/** fapolicyd's rule fragments directory (fagenrules' SourceRulesDir). */
export const FAPOLICYD_RULES_DIR = '/etc/fapolicyd/rules.d';
/** The sort position: after 40-bad-elf, before 41-shared-obj and every later denial (see the header). */
export const FAPOLICYD_RULES_PREFIX = '40-dedalo-';
/** The first line of every file this renderer writes, before its name. */
export const FAPOLICYD_RULES_MARKER = '# dedalo-fapolicyd-rules:';
/** A rule set's name: the file's stem after the prefix. */
export const FAPOLICYD_RULES_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
/**
 * A directory a rule line can carry unquoted: absolute, no whitespace, no quote, nothing the rule
 * parser or a shell heredoc would read differently, no `.`/`..` segment, no trailing slash (the
 * renderer adds the one `dir=` wants).
 */
export const FAPOLICYD_RULE_DIR = /^(\/[A-Za-z0-9._@+,=:~-]+)+$/;

/**
 * Where a runtime belongs when its own directory cannot be named in an execute rule: the layout
 * the work system's installer uses (src/core/install/host/layout.ts: `/opt/dedalo/bun/<pin>/bun`,
 * root-owned 0755 all the way up).
 */
export const RECOMMENDED_RUNTIME_ROOT = '/opt/dedalo/bun';

/** What lstat says of one path — never following a link (the provisioner's PathFacts, narrowed). */
export interface RuntimePathFact {
	/** 'dir', 'symlink', or anything else lstat can name. */
	readonly type: string;
	readonly uid: number;
	/** Permission bits. */
	readonly mode: number;
}
/** lstat of one path; null when nothing is there. */
export type RuntimeLstat = (path: string) => RuntimePathFact | null;

/**
 * A RUNTIME DIRECTORY AN EXECUTE RULE MAY NAME (review 2c8d3d9bb9 F2). `allow perm=execute all :
 * dir=<d>/` lets EVERY account run ANY program found under <d>: whoever can write into <d>, or
 * rename a directory above it, runs what they like past fapolicyd. So the renderer takes no bare
 * path: only a value judgeRuntimeDir issued — <d> and every directory above it up to `/` is a
 * real directory (no symbolic link: fapolicyd matches the resolved path), owned by root, not
 * writable by group or others. The value cannot be built any other way (the renderer checks the
 * issue list, so a cast is refused too).
 */
export interface RootOnlyRuntime {
	readonly dir: string;
}
const ISSUED = new WeakSet<RootOnlyRuntime>();

export type RuntimeVerdict =
	| { readonly ok: true; readonly runtime: RootOnlyRuntime }
	| { readonly ok: false; readonly reason: string };

export interface RuntimeJudgeOptions {
	/**
	 * A level that does not exist. 'refused' (the default): a runtime that runs is there to be
	 * read. 'root_creates': the writer is root and creates the missing levels itself, root 0755,
	 * before anything runs from them (the installer's plan) — every level that EXISTS is still
	 * judged.
	 */
	readonly absent?: 'refused' | 'root_creates';
}

function levelProblem(at: string, fact: RuntimePathFact): string | null {
	if (fact.type === 'symlink') return `${at} is a symbolic link`;
	if (fact.type !== 'dir') return `${at} is not a directory`;
	if (fact.uid !== 0) return `${at} is not root's (uid ${fact.uid})`;
	if ((fact.mode & 0o022) !== 0)
		return `${at} is writable by group or others (0${(fact.mode & 0o7777).toString(8).padStart(3, '0')})`;
	return null;
}

/** May an execute rule name `dir`? Judged on `dir` and every directory above it (see RootOnlyRuntime). */
export function judgeRuntimeDir(
	dir: string,
	lstat: RuntimeLstat,
	options: RuntimeJudgeOptions = {},
): RuntimeVerdict {
	if (!FAPOLICYD_RULE_DIR.test(dir) || dir.split('/').some((part) => part === '.' || part === '..'))
		return {
			ok: false,
			reason: `${JSON.stringify(dir).slice(1, -1)} cannot be named in a fapolicyd rule (a space or a sign fapolicyd reads apart)`,
		};
	const levels = dir
		.split('/')
		.slice(1)
		.map((_, index, parts) => `/${parts.slice(0, index + 1).join('/')}`);
	for (const at of ['/', ...levels]) {
		const fact = lstat(at);
		if (fact === null) {
			if (options.absent === 'root_creates') continue;
			return { ok: false, reason: `${at} could not be read (its owner and mode are unknown)` };
		}
		const problem = levelProblem(at, fact);
		if (problem !== null) return { ok: false, reason: problem };
	}
	const runtime: RootOnlyRuntime = Object.freeze({ dir });
	ISSUED.add(runtime);
	return { ok: true, runtime };
}

const CLOSED = new WeakSet<RootOnlyRuntime>();

/**
 * May an `everyFile` rule name `dir`? As judgeRuntimeDir, and `dir` itself is CLOSED: no
 * permission bit for group or others (0700), so root is the only account that can reach a
 * program in it (see the header: the installer's own runtime).
 */
export function judgeClosedRuntimeDir(dir: string, lstat: RuntimeLstat): RuntimeVerdict {
	const verdict = judgeRuntimeDir(dir, lstat);
	if (!verdict.ok) return verdict;
	const mode = (lstat(dir) as RuntimePathFact).mode & 0o7777;
	if ((mode & 0o077) !== 0)
		return {
			ok: false,
			reason: `${dir} can be entered or read by group or others (0${mode.toString(8).padStart(3, '0')}): a rule that lets its programs open every file is only written for a directory closed to every account but root (0700)`,
		};
	CLOSED.add(verdict.runtime);
	return verdict;
}

/** What an operator is told when a runtime's directory is refused: where Bun belongs instead. */
export function runtimeRefusedAdvice(bun: string, reason: string): string {
	return `no rule is printed for the Bun at ${bun}: ${reason}, and a fapolicyd execute rule lets every account run any program under the directory it names — so it is only ever written for a directory that is root's alone, all the way up. Install Bun under ${RECOMMENDED_RUNTIME_ROOT}/<version>/ (root-owned, mode 0755: the layout the Dédalo installer uses), point the work system's service at it, then run init again`;
}

export interface FapolicydRules {
	/** The file is `40-dedalo-<name>.rules`. */
	readonly name: string;
	/** Who renders it (the header names it). */
	readonly writer: string;
	/** The directories holding the Bun runtimes the rules let run — each judged root's alone (judgeRuntimeDir). */
	readonly runtimes: readonly RootOnlyRuntime[];
	/** The trees those runtimes may open. */
	readonly trees: readonly string[];
	/**
	 * Single files those runtimes may open (`allow perm=open dir=<runtime>/ : path=<file>`) — a
	 * file of the instance's own that lies in a directory the rule must not name whole (its
	 * declaration, beside every other instance's).
	 */
	readonly runtimeFiles?: readonly string[];
	/**
	 * Trees EVERY program may open (`allow perm=open all : dir=<tree>/`) — for code no Bun runs: a
	 * PHP release, read by php-fpm, by `php -l` and by the web server. WHAT THAT GIVES, exactly
	 * (review febefad040 F6 — this said "no program gains the right to RUN from the tree", which
	 * is false): the file is read at `40-`, before 41-shared-obj and 70-trusted-lang, so the line
	 * decides for every program before either denial is reached. An interpreter that opens a
	 * script of the tree runs it (PHP is served exactly so; `python <tree>/x.py` would run too),
	 * and a loader may map a shared object found there. What no line gives is `perm=execute`: a
	 * program FILE of the tree is still refused to `execve` by the host's own rules
	 * (90-deny-execute). The trade, stated: on this host fapolicyd no longer stands between any
	 * interpreter and a file of that tree. The tree is written by the agent's account alone (a
	 * release it verified) and by root.
	 *
	 * WHY NOT NARROWED TO THE PROGRAMS THAT NEED IT. fapolicyd can name a subject by its executable
	 * (`exe=<path>`), and three programs open a v1 release: PHP-FPM, the `php` the agent lints
	 * with, and the web server (a release carries static `.js`). `exe=` is compared with the
	 * RESOLVED path of the running program. The layout holds php-fpm's and php's paths as the
	 * declaration spells them (either may be a link: Debian's alternatives) and does not hold the
	 * web server's daemon at all (`apache2`, `httpd`, `nginx`: its configtest program is a
	 * wrapper script on Debian and EL). A line with a path that is not the resolved one denies
	 * silently: the API answers 500 with nothing in our logs. No fapolicyd host was at hand to
	 * measure the three subjects on, so the line stays `all`; narrowing it is an owner decision
	 * to take with a measurement (three `exe=` lines per tree, the paths realpath'ed by the plan).
	 */
	readonly openTrees?: readonly string[];
	/**
	 * Single files every program may open (`allow perm=open all : path=<file>`) — a file another
	 * daemon reads as a language file (the instance's polkit rule: polkitd, application/javascript).
	 */
	readonly openFiles?: readonly string[];
	/**
	 * Runtime directories whose programs may RUN and nothing more (`allow perm=execute all :
	 * dir=<d>/`, no open line): the guided install's `bun.install` (C8 campaign, S4 F1) — the Bun it
	 * extracts and the one it installs answer `--version` before the instance's own rule file
	 * exists. Each judged root's alone (judgeRuntimeDir) like every runtime; never CLOSED, so never
	 * given every file. Rendered after the runtimes' execute lines.
	 */
	readonly executeOnly?: readonly RootOnlyRuntime[];
	/**
	 * The runtimes may open EVERY file (`allow perm=open dir=<runtime>/ : all`) — the installer's
	 * own runtime only (see the header): every runtime must be CLOSED (judgeClosedRuntimeDir), and
	 * no tree is named (`trees` is empty: "every file" holds them all).
	 */
	readonly everyFile?: boolean;
}

export function fapolicydRulesPath(name: string): string {
	if (!FAPOLICYD_RULES_NAME.test(name))
		throw new Error(
			`fapolicyd rules: the name '${name}' does not match ${FAPOLICYD_RULES_NAME.source}`,
		);
	return `${FAPOLICYD_RULES_DIR}/${FAPOLICYD_RULES_PREFIX}${name}.rules`;
}

function checkedDir(what: string, dir: string): string {
	if (
		!FAPOLICYD_RULE_DIR.test(dir) ||
		dir.split('/').some((part) => part === '.' || part === '..')
	) {
		throw new Error(
			`fapolicyd rules: the ${what} '${JSON.stringify(dir).slice(1, -1)}' is not a directory a rule can name (${FAPOLICYD_RULE_DIR.source})`,
		);
	}
	return dir;
}

/** A list of paths a rule set may carry, each checked as a path a rule line can name. */
function checkedList(what: string, paths: readonly string[] | undefined): string[] {
	return (paths ?? []).map((path) => checkedDir(what, path));
}

/** How many trees and files a rule set names, of every kind. */
function namedCount(rules: FapolicydRules): number {
	return [rules.trees, rules.runtimeFiles, rules.openTrees, rules.openFiles].reduce(
		(count, list) => count + (list?.length ?? 0),
		0,
	);
}

/** A runtime list, each value one judgeRuntimeDir issued and a directory a rule line can carry. */
function issuedDirs(list: readonly RootOnlyRuntime[]): string[] {
	return list.map((runtime) => {
		if (!ISSUED.has(runtime))
			throw new Error(
				`fapolicyd rules: the runtime directory '${JSON.stringify(String((runtime as { dir?: unknown } | null)?.dir ?? runtime)).slice(1, -1)}' was not judged root's alone (judgeRuntimeDir): no execute rule is rendered for it`,
			);
		return checkedDir('runtime directory', runtime.dir);
	});
}

/** The installer's rule lines: each CLOSED runtime may run, and open every file; an execute-only runtime may run. Nothing else fits beside them. */
function everyFileLines(
	rules: FapolicydRules,
	runtimes: readonly string[],
	executeOnly: readonly string[],
): string[] {
	const open = rules.runtimes.find((runtime) => !CLOSED.has(runtime));
	if (open !== undefined)
		throw new Error(
			`fapolicyd rules: the runtime directory '${open.dir}' was not judged closed to every account but root (judgeClosedRuntimeDir): no rule lets its programs open every file`,
		);
	if (runtimes.length === 0 || namedCount(rules) > 0)
		throw new Error(
			'fapolicyd rules: an every-file rule set names at least one runtime directory, and no tree or file (every file holds them all)',
		);
	return [
		...[...runtimes, ...executeOnly].map((runtime) => `allow perm=execute all : dir=${runtime}/`),
		...runtimes.map((runtime) => `allow perm=open dir=${runtime}/ : all`),
	];
}

/** The rule lines alone (what fapolicyd reads), in the file's order. */
export function fapolicydRuleLines(rules: FapolicydRules): string[] {
	const runtimes = issuedDirs(rules.runtimes);
	const executeOnly = issuedDirs(rules.executeOnly ?? []);
	const trees = rules.trees.map((dir) => checkedDir('tree', dir));
	if (rules.everyFile === true) return everyFileLines(rules, runtimes, executeOnly);
	if (runtimes.length === 0 || trees.length === 0)
		throw new Error(
			'fapolicyd rules: a rule set names at least one runtime directory and one tree',
		);
	const runtimeFiles = checkedList('file the runtimes may open', rules.runtimeFiles);
	const openTrees = checkedList('tree every program may open', rules.openTrees);
	const openFiles = checkedList('file every program may open', rules.openFiles);
	return [
		...[...runtimes, ...executeOnly].map((runtime) => `allow perm=execute all : dir=${runtime}/`),
		...runtimes.flatMap((runtime) =>
			trees.map((tree) => `allow perm=open dir=${runtime}/ : dir=${tree}/`),
		),
		...runtimes.flatMap((runtime) =>
			runtimeFiles.map((file) => `allow perm=open dir=${runtime}/ : path=${file}`),
		),
		...openTrees.map((tree) => `allow perm=open all : dir=${tree}/`),
		...openFiles.map((file) => `allow perm=open all : path=${file}`),
	];
}

/** What an every-file rule set says of itself (and of its execute-only directories, when it names any). */
function everyFileHeader(rules: FapolicydRules): string[] {
	const executeOnly =
		(rules.executeOnly ?? []).length === 0
			? []
			: [
					'# The Bun this install puts in place may RUN from the other directories named (its version is checked',
					'# there); it opens nothing by this file. The file goes when the install ends.',
				];
	return [
		'# untrusted program. These rules let the Bun under the named directory run, and open every file: it is the',
		'# guided install, run by root, which reads the host it configures. The directory is closed to every account',
		'# but root (0700), so nobody else reaches that Bun. No file is added to the trust database.',
		...executeOnly,
	];
}

/** The whole file. ASCII only: the shell twin prints the same bytes with printf. */
export function renderFapolicydRules(rules: FapolicydRules): string {
	const path = fapolicydRulesPath(rules.name);
	return [
		`${FAPOLICYD_RULES_MARKER} ${rules.name}`,
		`# GENERATED by ${rules.writer} - do not edit: it is rewritten. To withdraw it: rm ${path} && fagenrules --load`,
		'# fapolicyd denies an untrusted program every language file (.js, .ts) and an unprivileged account every',
		...(rules.everyFile === true
			? everyFileHeader(rules)
			: [
					'# untrusted program. These rules let the Bun runtimes under the named directories run, and open the named',
					'# Dedalo trees; nothing else is allowed by this file, and no file is added to the trust database.',
				]),
		...((rules.openTrees ?? []).length + (rules.openFiles ?? []).length > 0
			? [
					'# The lines with "all" let every program OPEN what they name (code no Bun runs reads it): an interpreter',
					'# that opens a script there runs it; no line lets a program file there be executed.',
				]
			: []),
		...fapolicydRuleLines(rules),
		'',
	].join('\n');
}

/** Is `text` a file this renderer wrote for `name` (its first line)? */
export function isOurFapolicydRules(text: string, name: string): boolean {
	return text.split('\n', 1)[0] === `${FAPOLICYD_RULES_MARKER} ${name}`;
}

const EXECUTE_LINE = /^allow perm=execute all : dir=(\/\S*\/)$/;
/** An open line: the subject (`all`, or a runtime directory), then the object (`all`, a tree, or one file). */
const OPEN_LINE = /^allow perm=open (all|dir=(\/\S*\/)) : (all|dir=(\/\S*\/)|path=(\/\S+))$/;

/** Does an open line's object hold `path`? */
function objectHolds(open: RegExpExecArray, path: string): boolean {
	if (open[3] === 'all') return true;
	if (open[4] !== undefined) return `${path}/`.startsWith(open[4]);
	return open[5] === path;
}

/**
 * Do our rule files (their texts; files without our marker are ignored) let `bun` run and open
 * `path`? Both through ONE runtime directory holding `bun`: an execute line for it, and an open
 * line that holds `path` — from that directory (to a tree, to that one file, or to every file),
 * or for every program.
 */
export function fapolicydRulesCover(texts: readonly string[], bun: string, path: string): boolean {
	const lines = texts
		.filter((text) => text.startsWith(`${FAPOLICYD_RULES_MARKER} `))
		.flatMap((text) => text.split('\n'));
	const runtimes = lines
		.flatMap((line) => EXECUTE_LINE.exec(line)?.[1] ?? [])
		.filter((dir) => bun.startsWith(dir));
	if (runtimes.length === 0) return false;
	return lines.some((line) => {
		const open = OPEN_LINE.exec(line);
		if (open === null || !objectHolds(open, path)) return false;
		return open[1] === 'all' || runtimes.includes(open[2] as string);
	});
}

/** The quoted heredoc's end word (a line no rendered file can hold: rule lines never start with it). */
const HEREDOC_END = 'DEDALO_FAPOLICYD_RULES';

/**
 * The commands an operator runs as root to write the file and have fapolicyd read it — what init
 * prints. Refuses (prints a refusal instead of writing) when a file of that name is not ours.
 */
export function fapolicydRulesCommands(rules: FapolicydRules): string[] {
	const path = fapolicydRulesPath(rules.name);
	return [
		`[ ! -e ${path} ] || head -n 1 ${path} | grep -qxF '${FAPOLICYD_RULES_MARKER} ${rules.name}' || { echo '${path} is not Dedalo'"'"'s: left as it is'; false; } && (umask 022 && cat > ${path} <<'${HEREDOC_END}'\n${renderFapolicydRules(rules)}${HEREDOC_END}\n)`,
		'fagenrules --load',
	];
}

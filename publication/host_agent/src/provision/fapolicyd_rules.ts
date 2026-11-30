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
 *       any account may run a program under the runtime directory (a root-owned directory only
 *       root can put a program in: /opt/dedalo/bun/, the bootstrap's /var/lib/dedalo-install/bun/);
 *   allow perm=open dir=<runtime dir>/ : dir=<tree>/
 *       a program under the runtime directory may open every file of the tree (the Dédalo code,
 *       its node_modules, its package cache, the published client).
 *
 * Nothing else: no subject other than those runtimes gains anything, no file outside the named
 * trees is opened by them through this file (anything else they open is judged by the host's
 * own rules, exactly as before). The subject is matched by its DIRECTORY, so the rule outlives a
 * Bun pin change (`/opt/dedalo/bun/<pin>/bun`). The trade, stated: a language file written into
 * a named tree runs under those runtimes without a trust check — the tree is the instance's own,
 * as it is for every interpreter fapolicyd does not police.
 *
 * WHERE. `/etc/fapolicyd/rules.d/42-dedalo-<name>.rules`. fagenrules concatenates rules.d in
 * natural sort order and the first matching rule decides: `42-dedalo-…` sorts after
 * 40-bad-elf / 41-shared-obj (a bad ELF and an untrusted shared library stay denied) and before
 * 42-trusted-elf, 43-known-elf (the restrictive set's execute deny), 70-trusted-lang and
 * 90-deny-execute — the ones that would deny. Measured on RHEL 10.2, fapolicyd 2.0.1, its sample
 * rules (rules.d groups: "40 ELF rules … 70 language rules … 90 general open access").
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
/** The sort position: after 41-shared-obj, before 42-trusted-elf (see the header). */
export const FAPOLICYD_RULES_PREFIX = '42-dedalo-';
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

export interface FapolicydRules {
	/** The file is `42-dedalo-<name>.rules`. */
	readonly name: string;
	/** Who renders it (the header names it). */
	readonly writer: string;
	/** Root-owned directories holding the Bun runtimes the rules let run. */
	readonly runtimes: readonly string[];
	/** The trees those runtimes may open. */
	readonly trees: readonly string[];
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

/** The rule lines alone (what fapolicyd reads), in the file's order. */
export function fapolicydRuleLines(rules: FapolicydRules): string[] {
	const runtimes = rules.runtimes.map((dir) => checkedDir('runtime directory', dir));
	const trees = rules.trees.map((dir) => checkedDir('tree', dir));
	if (runtimes.length === 0 || trees.length === 0)
		throw new Error(
			'fapolicyd rules: a rule set names at least one runtime directory and one tree',
		);
	return [
		...runtimes.map((runtime) => `allow perm=execute all : dir=${runtime}/`),
		...runtimes.flatMap((runtime) =>
			trees.map((tree) => `allow perm=open dir=${runtime}/ : dir=${tree}/`),
		),
	];
}

/** The whole file. ASCII only: the shell twin prints the same bytes with printf. */
export function renderFapolicydRules(rules: FapolicydRules): string {
	const path = fapolicydRulesPath(rules.name);
	return [
		`${FAPOLICYD_RULES_MARKER} ${rules.name}`,
		`# GENERATED by ${rules.writer} - do not edit: it is rewritten. To withdraw it: rm ${path} && fagenrules --load`,
		'# fapolicyd denies an untrusted program every language file (.js, .ts) and an unprivileged account every',
		'# untrusted program. These rules let the Bun runtimes under the named directories run, and open the named',
		'# Dedalo trees; nothing else is allowed by this file, and no file is added to the trust database.',
		...fapolicydRuleLines(rules),
		'',
	].join('\n');
}

/** Is `text` a file this renderer wrote for `name` (its first line)? */
export function isOurFapolicydRules(text: string, name: string): boolean {
	return text.split('\n', 1)[0] === `${FAPOLICYD_RULES_MARKER} ${name}`;
}

const EXECUTE_LINE = /^allow perm=execute all : dir=(\/\S*\/)$/;
const OPEN_LINE = /^allow perm=open dir=(\/\S*\/) : dir=(\/\S*\/)$/;

/**
 * Do our rule files (their texts; files without our marker are ignored) let `bun` run and open
 * `path`? Both through ONE runtime directory holding `bun`: an execute line for it, and an open
 * line from it to a tree holding `path`.
 */
export function fapolicydRulesCover(texts: readonly string[], bun: string, path: string): boolean {
	const lines = texts
		.filter((text) => text.startsWith(`${FAPOLICYD_RULES_MARKER} `))
		.flatMap((text) => text.split('\n'));
	const runtimes = lines
		.flatMap((line) => EXECUTE_LINE.exec(line)?.[1] ?? [])
		.filter((dir) => bun.startsWith(dir));
	return lines.some((line) => {
		const open = OPEN_LINE.exec(line);
		return (
			open !== null &&
			runtimes.includes(open[1] as string) &&
			`${path}/`.startsWith(open[2] as string)
		);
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

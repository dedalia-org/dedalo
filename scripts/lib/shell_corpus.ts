/**
 * THE SHELL CORPUS — every tracked shell script, and the structure the ops-script gates
 * read from it (code-quality plan Q9, 2026-12-20).
 *
 * WHY ONE LIBRARY. Three gates judge the repository's shell scripts — shellcheck
 * (`scripts/shellcheck_baseline.ts`), the live-state drill census and the error-mode
 * census (`test/unit/shell_discipline_tripwire.test.ts`). A corpus each of them listed by
 * hand is the defect the plan exists to remove: shellcheck ran on 1 of 30 scripts because
 * its list was one path long. So the corpus is DERIVED here, once:
 *
 *   a git-tracked regular file is a shell script when its name ends in `.sh`, OR its
 *   first line is a shebang naming sh/bash/dash/ksh/zsh (`scripts/hooks/pre-push`), OR a
 *   leading comment carries a `# shellcheck shell=<dialect>` directive (a library that is
 *   only ever sourced has no shebang to read).
 *
 * The gates prove the derivation is a superset of `git ls-files '*.sh'` (a floor), so a
 * script cannot fall out of it by being named differently than the glob expects.
 *
 * THE LEXER. The censuses need COMMANDS, not text: `mv` in a comment, a string or a
 * heredoc body is not a rename, and `set -u` inside an echo is not an error mode. The
 * lexer below is a small, honest subset of the shell grammar — enough to find simple
 * commands at command position:
 *   - comments (a `#` that starts a word) are dropped;
 *   - single and double quotes are kept as one word (quotes removed; a `$(…)` inside
 *     double quotes is NOT descended into — an honest limit, named in `shortcut`);
 *   - heredoc bodies (`<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"`) are skipped;
 *   - commands split at newline, `;`, `&`, `|` (and `&&`/`||`), `(`, `)`, `{`, `}`, and
 *     a top-level `$(`;
 *   - leading reserved words (`if then elif else do while until ! time`), leading
 *     assignments (`VAR=x cmd`) and the transparent prefixes `command`, `exec`,
 *     `builtin`, `nohup` are stripped, so `if ! mv a b; then` is the command `mv a b`.
 * What it does not model (eval, aliases, a command name built from a variable) cannot be
 * judged by any static census; those are named in each gate's header.
 */

import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

export type ShellDialect = 'sh' | 'bash' | 'dash' | 'ksh' | 'zsh';

export interface ShellScript {
	/** Repo-relative path, as `git ls-files` prints it. */
	path: string;
	/** From the shebang, else the `# shellcheck shell=` directive; null when neither says. */
	dialect: ShellDialect | null;
	/** The first line starts with `#!`. */
	hasShebang: boolean;
	/** How the corpus recognised it (several may hold). */
	recognisedBy: ('extension' | 'shebang' | 'directive')[];
}

const SHEBANG = /^#!\s*(?:\S*\/)?(?:env\s+(?:-\S+\s+)*)?(sh|bash|dash|ksh|zsh)\b/;
const DIRECTIVE = /^#\s*shellcheck\s+(?:\S+\s+)*?shell=(sh|bash|dash|ksh|zsh)\b/;

/** The first `bytes` of a file as text (the classifier reads the head only). */
function head(path: string, bytes = 1024): string {
	const fd = openSync(path, 'r');
	try {
		const buffer = Buffer.alloc(bytes);
		const read = readSync(fd, buffer, 0, bytes, 0);
		return buffer.subarray(0, read).toString('utf8');
	} finally {
		closeSync(fd);
	}
}

/**
 * Classify one file's head. Exported so a gate can prove the classifier on planted
 * heads (a shebang through env with flags, a directive below a GENERATED banner, a
 * Python shebang that must NOT count).
 */
export function classifyHead(
	path: string,
	text: string,
): Omit<ShellScript, 'path'> & { isShell: boolean } {
	const lines = text.split('\n');
	const first = lines[0] ?? '';
	const recognisedBy: ShellScript['recognisedBy'] = [];
	let dialect: ShellDialect | null = null;
	if (path.endsWith('.sh')) recognisedBy.push('extension');
	const bang = SHEBANG.exec(first);
	if (bang !== null) {
		recognisedBy.push('shebang');
		dialect = bang[1] as ShellDialect;
	}
	// A directive counts only in the LEADING comment block (shellcheck reads it there).
	for (const line of lines) {
		if (!line.startsWith('#')) break;
		const directive = DIRECTIVE.exec(line);
		if (directive !== null) {
			recognisedBy.push('directive');
			dialect ??= directive[1] as ShellDialect;
			break;
		}
	}
	return {
		isShell: recognisedBy.length > 0,
		dialect,
		hasShebang: first.startsWith('#!'),
		recognisedBy,
	};
}

/** Every git-tracked path (the corpus's universe). Throws when git cannot list. */
export function trackedPaths(root: string): string[] {
	const run = spawnSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 28 });
	if (run.status !== 0) {
		throw new Error(`git ls-files failed in ${root}: ${run.stderr?.toString() ?? ''}`);
	}
	return run.stdout
		.toString('utf8')
		.split('\0')
		.filter((path) => path !== '');
}

/** The derived corpus, sorted by path. Symlinks and missing (deleted, unstaged) paths are skipped. */
export function trackedShellScripts(root: string): ShellScript[] {
	const out: ShellScript[] = [];
	for (const path of trackedPaths(root)) {
		const absolute = join(root, path);
		let regular = false;
		try {
			regular = lstatSync(absolute).isFile();
		} catch {
			continue; // tracked but deleted in the working tree: not a script on disk
		}
		if (!regular) continue;
		const { isShell, ...rest } = classifyHead(path, head(absolute));
		if (isShell) out.push({ path, ...rest });
	}
	return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// ── The lexer ─────────────────────────────────────────────────────────────────

export interface ShellCommand {
	/** 1-based line of the command's first word. */
	line: number;
	/** Words, quotes removed, prefixes (reserved words, assignments, `command`…) stripped. */
	words: string[];
	/** The trailing `#` comment on the command's LAST line, if any (without the `#`). */
	trailingComment: string | null;
	/**
	 * How deeply the command is nested: 0 = the script's top level, run when the script
	 * runs; > 0 = inside a `{ }` group (a function body), a `( )` / `$( )` subshell, or an
	 * if / while / until / for / select / case block.
	 */
	depth: number;
}

const OPENERS = new Set(['if', 'while', 'until', 'for', 'select', 'case']);
const CLOSERS: Readonly<Record<string, readonly string[]>> = {
	fi: ['if'],
	done: ['while', 'until', 'for', 'select'],
	esac: ['case'],
};

const RESERVED = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'time']);
const TRANSPARENT = new Set(['command', 'exec', 'builtin', 'nohup']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/**
 * The simple commands of a script, in source order. Deliberately tolerant: a construct it
 * does not model yields a harmless pseudo-command (a `case` pattern, a function name),
 * never a missed one at command position.
 */
export function shellCommands(source: string): ShellCommand[] {
	const commands: ShellCommand[] = [];
	let words: string[] = [];
	let word = '';
	let inWord = false;
	let wordLine = 1;
	let commandLine = 1;
	let line = 1;
	let pendingHeredocs: { delimiter: string; stripTabs: boolean }[] = [];
	let lastComment: string | null = null;
	let lastCommentLine = -1;
	// The open frames: `{`, `(` and the block keywords. A `)` with no `(` on top is a case
	// pattern's and closes nothing.
	const frames: string[] = [];
	const closeFrame = (accepts: readonly string[]): void => {
		let at = frames.length - 1;
		while (at >= 0 && !accepts.includes(frames[at] as string)) at -= 1;
		if (at !== -1) frames.length = at;
	};

	const endWord = (): void => {
		if (!inWord) return;
		if (words.length === 0) commandLine = wordLine;
		words.push(word);
		word = '';
		inWord = false;
	};
	const startWord = (): void => {
		if (!inWord) {
			inWord = true;
			wordLine = line;
		}
	};
	const endCommand = (): void => {
		endWord();
		let start = 0;
		while (start < words.length) {
			const current = words[start] as string;
			if (RESERVED.has(current) || TRANSPARENT.has(current) || ASSIGNMENT.test(current)) {
				start += 1;
				continue;
			}
			break;
		}
		// The block keywords: an opener prefix (`if`, `while`…) opens before its command is
		// recorded (the condition runs inside the block's nesting); `for`/`case`/`select` lead
		// their own words; `fi`/`done`/`esac` close.
		for (const prefix of words.slice(0, start)) if (OPENERS.has(prefix)) frames.push(prefix);
		const kept = words.slice(start);
		const head = kept[0];
		const closes = head !== undefined && kept.length === 1 ? CLOSERS[head] : undefined;
		if (closes !== undefined) closeFrame(closes);
		else if (kept.length > 0) {
			commands.push({
				line: commandLine,
				words: kept,
				trailingComment: lastCommentLine === line ? lastComment : null,
				depth: frames.length,
			});
			if (head !== undefined && (head === 'for' || head === 'case' || head === 'select')) {
				frames.push(head);
			}
		}
		words = [];
	};

	const n = source.length;
	let i = 0;
	while (i < n) {
		const c = source[i] as string;
		// Comment: a `#` that starts a word runs to end of line.
		if (c === '#' && !inWord) {
			const end = source.indexOf('\n', i);
			const stop = end === -1 ? n : end;
			lastComment = source.slice(i + 1, stop).trim();
			lastCommentLine = line;
			i = stop;
			continue;
		}
		if (c === '\\' && i + 1 < n) {
			if (source[i + 1] === '\n') {
				// line continuation
				line += 1;
				i += 2;
				continue;
			}
			startWord();
			word += source[i + 1];
			i += 2;
			continue;
		}
		if (c === "'") {
			startWord();
			const end = source.indexOf("'", i + 1);
			const stop = end === -1 ? n : end;
			const body = source.slice(i + 1, stop);
			word += body;
			line += body.split('\n').length - 1;
			i = stop + 1;
			continue;
		}
		if (c === '"') {
			startWord();
			let j = i + 1;
			while (j < n && source[j] !== '"') {
				if (source[j] === '\\' && j + 1 < n) {
					word += source[j + 1];
					if (source[j + 1] === '\n') line += 1;
					j += 2;
					continue;
				}
				if (source[j] === '\n') line += 1;
				word += source[j];
				j += 1;
			}
			i = j + 1;
			continue;
		}
		if (c === '$' && source[i + 1] === '(' && source[i + 2] !== '(') {
			// A command substitution: its body holds commands of its own.
			endCommand();
			frames.push('(');
			i += 2;
			continue;
		}
		if (c === '$' && (source[i + 1] === '{' || (source[i + 1] === '(' && source[i + 2] === '('))) {
			// ${…} or $((…)): part of the current word, balanced.
			startWord();
			const open = source[i + 1] as string;
			const close = open === '{' ? '}' : ')';
			let depth = 0;
			let j = i + 1;
			for (; j < n; j++) {
				const d = source[j];
				if (d === '\n') line += 1;
				if (d === open) depth += 1;
				else if (d === close) {
					depth -= 1;
					if (depth === 0) break;
				}
			}
			word += source.slice(i, j + 1);
			i = j + 1;
			continue;
		}
		if (c === '<' && source[i + 1] === '<' && source[i + 2] !== '<') {
			// A heredoc operator: read its delimiter word; the body starts at the next newline.
			endWord();
			let j = i + 2;
			let stripTabs = false;
			if (source[j] === '-') {
				stripTabs = true;
				j += 1;
			}
			while (source[j] === ' ' || source[j] === '\t') j += 1;
			let delimiter = '';
			while (j < n && !/[\s;&|<>()]/.test(source[j] as string)) {
				const d = source[j] as string;
				if (d !== "'" && d !== '"' && d !== '\\') delimiter += d;
				j += 1;
			}
			if (delimiter !== '') pendingHeredocs.push({ delimiter, stripTabs });
			i = j;
			continue;
		}
		if (c === '\n') {
			endCommand();
			line += 1;
			i += 1;
			// Skip the bodies of every heredoc opened on the line just ended.
			for (const doc of pendingHeredocs) {
				while (i < n) {
					const end = source.indexOf('\n', i);
					const stop = end === -1 ? n : end;
					const body = source.slice(i, stop);
					i = stop + 1;
					line += 1;
					if ((doc.stripTabs ? body.replace(/^\t+/, '') : body) === doc.delimiter) break;
				}
			}
			pendingHeredocs = [];
			continue;
		}
		if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '`') {
			endCommand();
			if (c === '(') frames.push('(');
			else if (c === ')' && frames.at(-1) === '(') frames.pop();
			i += 1;
			continue;
		}
		if ((c === '{' || c === '}') && !inWord) {
			// `{`/`}` are reserved words only standing alone.
			const next = source[i + 1] ?? ' ';
			if (/\s|;/.test(next) || c === '}') {
				endCommand();
				if (c === '{') frames.push('{');
				else closeFrame(['{']);
				i += 1;
				continue;
			}
		}
		if (c === ' ' || c === '\t' || c === '\r') {
			endWord();
			i += 1;
			continue;
		}
		if ((c === '>' || c === '<') && !inWord) {
			// A redirection: the operator and its target word are not arguments.
			let j = i + 1;
			while (source[j] === '>' || source[j] === '&' || source[j] === '|') j += 1;
			while (source[j] === ' ' || source[j] === '\t') j += 1;
			// consume the target word (quotes included)
			let quote: string | null = null;
			while (j < n) {
				const d = source[j] as string;
				if (quote !== null) {
					if (d === quote) quote = null;
				} else if (d === "'" || d === '"') quote = d;
				else if (/[\s;&|()]/.test(d)) break;
				j += 1;
			}
			i = j;
			continue;
		}
		if (/[0-9]/.test(c) && !inWord && (source[i + 1] === '>' || source[i + 1] === '<')) {
			// `2>…`: the fd number belongs to the redirection.
			i += 1;
			continue;
		}
		startWord();
		word += c;
		i += 1;
	}
	endCommand();
	return commands;
}

// ── Sourcing: which scripts are libraries ─────────────────────────────────────

export interface SourceResolution {
	/** The corpus paths some corpus script sources. */
	sourced: Set<string>;
	/** Every source command whose target could not be named EXACTLY: `path:line: why`. */
	unresolved: string[];
}

/**
 * Which corpus file each `source` / `.` command loads — resolved to ONE repo path, never
 * matched by basename (review 2 of Q9.4, 2026-12-20: three tracked `install.sh` files meant
 * one sourced `install.sh` would have made all three libraries). In order:
 *   1. a `# shellcheck source=<repo path>` directive in the comment block right above the
 *      command — the same name shellcheck `-x` follows, so the lint and this agree;
 *   2. a literal relative target: the corpus file it names beside the sourcing script, or
 *      from the repository root (the scripts `cd` there first) — exactly one must exist;
 *   3. an absolute literal (`/etc/os-release`) is outside the corpus and names no library.
 * Anything else (a variable or `$(…)` with no directive, a literal naming no corpus file or
 * two) is UNRESOLVED, and the census gate reds on it rather than guess.
 */
export function resolveSources(
	path: string,
	source: string,
	corpus: ReadonlySet<string>,
): { sourced: string[]; unresolved: string[] } {
	const lines = source.split('\n');
	const sourced: string[] = [];
	const unresolved: string[] = [];
	for (const command of shellCommands(source)) {
		const [name, target] = command.words;
		if ((name !== 'source' && name !== '.') || target === undefined) continue;
		const directive = sourceDirectiveAbove(lines, command.line);
		if (directive !== null) {
			if (corpus.has(directive)) sourced.push(directive);
			else
				unresolved.push(
					`${path}:${command.line}: \`# shellcheck source=${directive}\` names no tracked shell script`,
				);
			continue;
		}
		if (target.startsWith('/')) continue;
		if (target.includes('$') || target.includes('`')) {
			unresolved.push(
				`${path}:${command.line}: a computed target (${target}) — name it with a \`# shellcheck source=<repo path>\` line above`,
			);
			continue;
		}
		const candidates = new Set(
			[normalize(join(dirname(path), target)), normalize(target)].filter((candidate) =>
				corpus.has(candidate),
			),
		);
		if (candidates.size === 1) sourced.push([...candidates][0] as string);
		else
			unresolved.push(
				`${path}:${command.line}: ${target} names ${candidates.size === 0 ? 'no tracked shell script' : `two (${[...candidates].join(', ')})`} — name it with a \`# shellcheck source=<repo path>\` line above`,
			);
	}
	return { sourced, unresolved };
}

/** The `source=` of a `# shellcheck` directive in the comment block ending right above `line`. */
function sourceDirectiveAbove(lines: readonly string[], line: number): string | null {
	for (let index = line - 2; index >= 0; index -= 1) {
		const text = (lines[index] as string).trim();
		if (!text.startsWith('#')) return null;
		const found = /^#\s*shellcheck\s+[^#]*\bsource=(\S+)/.exec(text);
		if (found !== null) return normalize((found[1] as string).replace(/^SCRIPTDIR\//, ''));
	}
	return null;
}

/** Every corpus script's sources, resolved (see {@link resolveSources}). */
export function sourceResolution(root: string, scripts: readonly ShellScript[]): SourceResolution {
	const corpus = new Set(scripts.map((script) => script.path));
	const sourced = new Set<string>();
	const unresolved: string[] = [];
	for (const script of scripts) {
		const found = resolveSources(
			script.path,
			readFileSync(join(root, script.path), 'utf8'),
			corpus,
		);
		for (const path of found.sourced) sourced.add(path);
		unresolved.push(...found.unresolved);
	}
	return { sourced, unresolved };
}

/**
 * A LIBRARY is a script that runs inside its caller's shell: it has no shebang, or another
 * corpus script sources IT (that path, resolved). It inherits the caller's error mode and
 * must not set one (a `set -e` in a library silently changes the script that sources it).
 */
export function libraryPaths(
	scripts: readonly ShellScript[],
	resolution: SourceResolution,
): Set<string> {
	return new Set(
		scripts
			.filter((script) => !script.hasShebang || resolution.sourced.has(script.path))
			.map((script) => script.path),
	);
}

// ── Q9.3: commands that replace live state ────────────────────────────────────

export interface LiveStateReplacement {
	line: number;
	command: string;
}

/**
 * The commands that REPLACE a path in place: every `mv` and `rename` (a rename onto an
 * existing name replaces it — that is what rename(2) is for), and `ln` with a force flag
 * (`-f`, `-sf`, `-sfn`, `--force`: it unlinks the old name first). A plain `ln -s` only
 * creates and fails over an existing name, so it is not counted.
 */
export function liveStateReplacements(source: string): LiveStateReplacement[] {
	const found: LiveStateReplacement[] = [];
	for (const command of shellCommands(source)) {
		const [name, ...args] = command.words;
		const forcedLink =
			name === 'ln' && args.some((arg) => arg === '--force' || /^-[A-Za-z]*f[A-Za-z]*$/.test(arg));
		if (name === 'mv' || name === 'rename' || forcedLink) {
			found.push({ line: command.line, command: command.words.join(' ') });
		}
	}
	return found;
}

// ── Q9.4: the declared error mode ─────────────────────────────────────────────

export interface ErrorMode {
	line: number;
	errexit: boolean;
	nounset: boolean;
	pipefail: boolean;
	/** The same-line trailing comment: the place a weaker mode states its reason. */
	reason: string | null;
}

const OPTION_NAMES: Record<string, keyof Omit<ErrorMode, 'line' | 'reason'>> = {
	errexit: 'errexit',
	nounset: 'nounset',
	pipefail: 'pipefail',
};

/**
 * The FIRST `set` command that touches the ERROR MODE — errexit, nounset or pipefail
 * (`set -euo pipefail`, `set -u`, `set +e`, `set -o errexit` …). `set --` / `set -- args`
 * reset the positional parameters, and `set -C`/`-x`/`-f` set other options: neither is
 * a mode. Null when the script never declares one. `+x` turns a
 * flag off; the declaration is read as written (an explicit `set +e` declares "no
 * errexit", which still needs its reason).
 */
export function declaredErrorMode(source: string): ErrorMode | null {
	for (const command of shellCommands(source)) {
		const [name, ...args] = command.words;
		// Only a TOP-LEVEL `set` declares: one inside a function body, a subshell or a block
		// may never run, and the script's own code would run undeclared.
		if (name !== 'set' || args.length === 0 || command.depth !== 0) continue;
		const firstArg = args[0] as string;
		if (firstArg === '--' || firstArg === '-' || !/^[-+]/.test(firstArg)) continue;
		let touched = false;
		const mode: ErrorMode = {
			line: command.line,
			errexit: false,
			nounset: false,
			pipefail: false,
			reason: command.trailingComment,
		};
		for (let k = 0; k < args.length; k++) {
			const arg = args[k] as string;
			if (arg === '--') break;
			const on = arg.startsWith('-');
			const flags = arg.slice(1);
			if (flags === 'o') {
				const option = OPTION_NAMES[args[k + 1] ?? ''];
				if (option !== undefined) {
					mode[option] = on;
					touched = true;
				}
				k += 1;
				continue;
			}
			for (const flag of flags) {
				if (flag === 'e' || flag === 'u') {
					mode[flag === 'e' ? 'errexit' : 'nounset'] = on;
					touched = true;
				} else if (flag === 'o') {
					// `-euo pipefail`: the option name is the next word.
					const option = OPTION_NAMES[args[k + 1] ?? ''];
					if (option !== undefined) {
						mode[option] = on;
						touched = true;
					}
					k += 1;
				}
			}
		}
		// `set -C`, `set -x`, `set -f` set options, but not the error mode.
		if (touched) return mode;
	}
	return null;
}

/**
 * The FULL mode for a dialect. POSIX sh (and dash, what /bin/sh is on Debian) has no
 * pipefail on the shells this project targets, so `set -eu` is full there; every other
 * dialect needs `-e`, `-u` and `pipefail`.
 */
export function isFullErrorMode(mode: ErrorMode, dialect: ShellDialect | null): boolean {
	const shWithoutPipefail = dialect === 'sh' || dialect === 'dash';
	return mode.errexit && mode.nounset && (mode.pipefail || shWithoutPipefail);
}

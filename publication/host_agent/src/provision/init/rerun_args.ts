/**
 * THE RE-RUN LINE AFTER A REFUSED COMMAND (C11 S4b F5, beta9 ruling, option A: ONE source).
 *
 * When init ends at USAGE (status 2: a malformed `--decide` pair, an unknown item, an option the
 * item does not offer, a bad flag, a first run with no draft…), it prints the command to run again
 * itself — on BOTH of install.sh's paths: where install.sh EXECs init (no fapolicyd), and where it
 * runs init as a CHILD (fapolicyd running; install.sh's own status-2 line and its sh copy of this
 * grammar, rerun_undecided_text, are gone). The command is install.sh's RERUN_TEXT, which install.sh
 * writes fresh into the stage of every run (constants.ts RERUN_ARGS_NAME), minus every `--decide`
 * after `--` — the flag and its value (the next word unless it is a flag) and any `--decide=…`
 * word — because the refused part may be one, and repeated as is the line fails again; without
 * them the run asks those questions. Every other word is kept BYTE-EXACT (its quoting as written).
 *
 * The file is DATA (beta9 conditions):
 *   (a) THIS run's: read through InitIo.readStageFile (no link followed, a regular file with one
 *       link, owned by root — or by the uid running init — and 0600, in a stage that is a real
 *       directory of the same owner, 0700), and BOUND to this process: its instance word must be
 *       init's own instance and the words after its `--` must be the END of init's own argv
 *       (install.sh only PREPENDS to them: --source, --draft, …). A stale (another run's), foreign
 *       or missing file → no re-run line, and one line saying why — never a wrong command;
 *   (b) parsed, never sourced or evaluated: one line, bounded (RERUN_ARGS_MAX, by the read door), no control
 *       character, in sh_quote's grammar only (`cd <w> && sh <w>…`, a word = bare
 *       `[A-Za-z0-9._/=:@+,-]` runs, '…' runs, `\'`) — anything else is refused, said;
 *   (c) printed to the operator's terminal and nowhere else (no journal, no report).
 * Outside an install stage (init run by hand), there is no install.sh command to repeat: nothing
 * is said.
 */
import { basename } from 'node:path';
import { QUESTIONS_STAGE_PREFIX, RERUN_ARGS_NAME, STAGE_DIR_NAME } from './constants';
import type { StageRead } from './types';

/** The most bytes of a re-run line read — the door's cap (install.sh's command with its paths fits many times over). */
export const RERUN_ARGS_MAX = 8192;

/** One shell word as install.sh's sh_quote wrote it: its bytes, and the word it stands for. */
export interface ShWord {
	readonly raw: string;
	readonly value: string;
}

const BARE = /[A-Za-z0-9._/=:@+,-]/;

/** One word of sh_quote's grammar from `at`, or null (anything else is not install.sh's). */
function readWord(
	line: string,
	at: number,
): { readonly word: ShWord; readonly end: number } | null {
	let value = '';
	let i = at;
	while (i < line.length && line[i] !== ' ') {
		const char = line[i] as string;
		if (char === "'") {
			const close = line.indexOf("'", i + 1);
			if (close < 0) return null;
			value += line.slice(i + 1, close);
			i = close + 1;
		} else if (char === '\\' && line[i + 1] === "'") {
			value += "'";
			i += 2;
		} else if (BARE.test(char)) {
			value += char;
			i += 1;
		} else return null;
	}
	return i === at ? null : { word: { raw: line.slice(at, i), value }, end: i };
}

/** A parsed re-run line: `cd <w> && sh` (its bytes) and the words after `sh`. */
export interface RerunLine {
	readonly head: string;
	readonly words: readonly ShWord[];
}

/** `cd <w> && sh <w>…` in sh_quote's grammar, or null. */
export function parseRerunLine(line: string): RerunLine | null {
	if (!line.startsWith('cd ')) return null;
	const cwd = readWord(line, 3);
	if (cwd === null || !line.startsWith(' && sh', cwd.end)) return null;
	const words: ShWord[] = [];
	let at = cwd.end + ' && sh'.length;
	while (at < line.length) {
		if (line[at] !== ' ') return null;
		const next = readWord(line, at + 1);
		if (next === null) return null;
		words.push(next.word);
		at = next.end;
	}
	return { head: line.slice(0, cwd.end + ' && sh'.length), words };
}

/**
 * The line without any `--decide` after `--`, every other byte as written — rerun_undecided_text's
 * rule word for word: a `--decide` drops itself and the next word unless that one is a flag;
 * `--decide=…` drops itself; nothing before `--` is dropped.
 */
export function withoutDecide({ head, words }: RerunLine): {
	readonly line: string;
	readonly dropped: boolean;
} {
	const kept: string[] = [];
	let after = false;
	let drop = false;
	for (const word of words) {
		if (drop) {
			drop = false;
			if (!word.value.startsWith('--')) continue;
		}
		if (after && word.value === '--decide') {
			drop = true;
			continue;
		}
		if (after && word.value.startsWith('--decide=')) continue;
		if (word.value === '--') after = true;
		kept.push(word.raw);
	}
	return { line: [head, ...kept].join(' '), dropped: kept.length !== words.length };
}

/** Is `dir` a stage install.sh starts init in (its own, or a --questions run's)? */
export function isInstallStage(dir: string): boolean {
	const name = basename(dir);
	return (
		name === STAGE_DIR_NAME ||
		new RegExp(`^${QUESTIONS_STAGE_PREFIX.replace('.', '\\.')}[1-9][0-9]*$`).test(name)
	);
}

/** Is `line` THIS run's command: its instance init's own, its words after `--` the end of init's argv? */
function boundTo(words: readonly ShWord[], argv: readonly string[]): string | null {
	const instance = words[1]?.value;
	if (instance !== argv[0])
		return `it names the instance '${instance ?? ''}', not '${argv[0] ?? ''}'`;
	const dashes = words.findIndex((word) => word.value === '--');
	const given = dashes < 0 ? [] : words.slice(dashes + 1).map((word) => word.value);
	const tail = given.length === 0 ? [] : argv.slice(-given.length);
	const same = given.length <= argv.length - 1 && given.every((word, at) => word === tail[at]);
	return same ? null : "the words after its -- are not the ones this init was given: another run's";
}

/** What the operator is told after a refused command: the re-run lines, or why there is none (`read`: only in an install stage). */
export function rerunAfterRefusal(
	stage: string,
	read: () => StageRead,
	argv: readonly string[],
): readonly string[] {
	if (!isInstallStage(stage)) return [];
	const path = `${stage}/${RERUN_ARGS_NAME}`;
	const none = (why: string) => [
		`provision init: no command to run again is shown: ${path} ${why}`,
	];
	const file = read();
	if ('absent' in file) return none('is not there (install.sh writes it for the run it starts)');
	if ('why' in file) return none(`could not be read as this run's: ${file.why}`);
	const text = file.text;
	const line = text.endsWith('\n') ? text.slice(0, -1) : text;
	// SEC7-199: reject C0, DEL, and C1 control characters (U+0080–U+009F).
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
	if (!text.endsWith('\n') || /[\u0000-\u001f\u007f-\u009f]/.test(line))
		return none('is not one line without control characters');
	const parsed = parseRerunLine(line);
	if (parsed === null || parsed.words.length < 2)
		return none('is not a command as install.sh writes it');
	const unbound = boundTo(parsed.words, argv);
	if (unbound !== null) return none(unbound);
	const rerun = withoutDecide(parsed);
	const refused =
		'provision init: this command was refused (what it named is above): correct it after --, then run it again';
	return [
		rerun.dropped
			? `${refused} — the command below is this one without --decide: the run asks those questions instead`
			: refused,
		`then re-run: ${rerun.line}`,
	];
}

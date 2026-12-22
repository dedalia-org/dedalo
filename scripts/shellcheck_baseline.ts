#!/usr/bin/env bun
/**
 * SHELLCHECK OVER EVERY TRACKED SHELL SCRIPT — a per-file, per-code, shrink-only
 * baseline (code-quality plan Q9.1, 2026-12-20).
 *
 * WHY THIS EXISTS. The ops scripts stay shell (install.sh runs before Bun exists; the
 * rollback must work with no tree; the media rules run as root), so their quality is a
 * lint + drills discipline, not a rewrite. Measured at 5b21869377: shellcheck ran on ONE of
 * the 31 tracked shell scripts (publication/host_agent/deploy/install.sh, inside its own
 * gate), and the other 30 carried 126 findings nobody saw.
 *
 * THE CORPUS is derived (scripts/lib/shell_corpus.ts: `.sh`, a shell shebang, or a
 * `# shellcheck shell=` directive), never listed — a new script is linted from its first
 * commit, and starts at ZERO: a file with no entry may have no finding.
 *
 * THE RECORD is `engineering/shellcheck_baseline.json`: `files[<path>][<code>] = count`.
 * Keyed by CODE and COUNT, not line, so moving code does not churn it; a count may only
 * fall. Three kinds of entry are counted:
 *   - every shellcheck comment at every severity (`-S style`), with `--norc` so neither a
 *     committed nor a personal `.shellcheckrc` can switch a check off for everyone;
 *   - `DISABLE-NO-REASON` — a `# shellcheck disable=…` directive whose `# <reason>` after it
 *     fails the shared reason validator (scripts/lib/reason_validator.ts, 6 words). A
 *     disable is a decision; one without its reason is a silenced finding;
 *   - `suppressed:SC<n>` — the findings the directives HIDE, measured, not the directives
 *     counted: a second run over a scratch copy with every `disable=` token neutralised, minus
 *     the real run, per code the file's directives name. A suppression is a finding the tree
 *     chose to keep, so it is frozen like one — and by what it hides, so a line-level disable
 *     moved to the file head (where it covers the whole file) is growth, not an improvement
 *     (review 2 of Q9.1, 2026-12-20: counting directive LINES let that launder findings).
 *
 * THE LEDGER is the record's history and its proof. Every write appends a line carrying the
 * whole per-file map (`files`) and the shellcheck version; `files` at the top must EQUAL the
 * last line, the first line is pinned in code (LEDGER_BIRTH: date, version, total, digest),
 * and a line whose map grew over the line before it (or whose version changed) must carry a
 * reason the shared validator accepts (12 words). So a hand-edited record that raises a
 * count is red in the gate even when the tree matches it (ledgerProblems). What the hermetic
 * predicate cannot see is a rewritten PAST line — that shows in the diff.
 *
 * THE VERSION IS PART OF THE MEASUREMENT. Two shellcheck releases disagree (new checks,
 * changed heuristics), so the record names the shellcheck it was measured with — the one
 * the locked CI image (ci/image.json) ships. A run measures with the shellcheck on PATH
 * when it IS that version (the CI image itself); otherwise inside the locked image through
 * docker (a desk: Homebrew ships a newer one). With neither, the run cannot measure and
 * says so — it never compares a different version's numbers. An image bump that changes
 * the version is a regression line until it is re-recorded with a reason.
 *
 *   bun run scripts/shellcheck_baseline.ts --check          # red on ANY drift
 *   bun run scripts/shellcheck_baseline.ts --check --json   # the bank's verdict
 *   bun run scripts/shellcheck_baseline.ts                  # write IMPROVEMENTS only
 *   bun run scripts/shellcheck_baseline.ts --allow-regression --reason "<why>"
 *   bun run scripts/shellcheck_baseline.ts --print [path…]  # the findings, gcc style
 *   … --baseline <file>   # read/write that record instead (the gate's scratch probes)
 *
 * The writer REFUSES growth (a new finding, a new file with findings, a version change)
 * without `--allow-regression --reason`; the reason is appended to the record's `ledger`.
 * Gate: test/unit/shellcheck_tripwire.test.ts.
 */

import { spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { lockedImageRef, readCiImageLock } from './lib/ci_image.ts';
import { emitRatchetCheck, type RatchetCheck, wantsCheckJson } from './lib/ratchet_check.ts';
import { readFlagValue, readReasonArg, thinReasonProblem } from './lib/reason_validator.ts';
import { trackedShellScripts } from './lib/shell_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..');
export const BASELINE_REL = 'engineering/shellcheck_baseline.json';
export const RATCHET_ID = 'shellcheck_baseline';

/** The budgets of one measurement (spawnSync blocks: these are the only limits). */
const LOCAL_TIMEOUT_MS = 120_000;
const IMAGE_TIMEOUT_MS = 300_000;

/** The one invocation (before the file list). `-x -P SCRIPTDIR`: follow `source`s. */
export const SHELLCHECK_ARGS = ['--norc', '-S', 'style', '-f', 'json1', '-x', '-P', 'SCRIPTDIR'];

/** The pseudo-code a reasonless disable directive is counted under. */
export const DISABLE_NO_REASON = 'DISABLE-NO-REASON';

/** Words a disable directive's reason needs (the shared validator, at the error-mode floor). */
export const DISABLE_REASON_MIN_WORDS = 6;

/** The pseudo-code prefix a suppressed finding is banked under (`suppressed:SC2086`). */
export const SUPPRESSED_PREFIX = 'suppressed:';

/** Words a growth reason needs (the shared validator's floor for a decision about shipped code). */
const GROWTH_REASON_MIN_WORDS = 12;

export const BASELINE_NOTE =
	'SHRINK-ONLY shellcheck findings per tracked shell script, keyed by code (line moves do not churn it). ' +
	'Corpus DERIVED (scripts/lib/shell_corpus.ts); a file with no entry must have none. Measured with the ' +
	'shellcheck the locked CI image ships (`shellcheck` below). DISABLE-NO-REASON counts a `# shellcheck ' +
	'disable=` without a valid `# <reason>`; `suppressed:SC<n>` counts the findings the directives hide (measured with them neutralised). ' +
	'`files` equals the last `ledger` line; the first line is pinned in code (LEDGER_BIRTH); a line that grew needs ' +
	'its reason. Lower it: bun run scripts/shellcheck_baseline.ts (refuses growth).';

export type FileCounts = Record<string, Record<string, number>>;

export interface LedgerLine {
	date: string;
	shellcheck: string;
	files: FileCounts;
	/** Required (12 words, the shared validator) when this line grew over the one before. */
	reason?: string;
	/** What the reason accepted (the growth lines), when it grew. */
	accepted?: string[];
}

export interface Baseline {
	_: string;
	shellcheck: string;
	files: FileCounts;
	ledger: LedgerLine[];
}

export interface Measurement {
	version: string;
	/** How it was measured: the PATH binary, or the locked image. */
	via: 'path' | 'image';
	files: FileCounts;
	/** Every corpus path measured (a file with zero findings is measured too). */
	corpus: string[];
	/** gcc-style lines, for --print and failure messages. */
	findings: string[];
}

interface Json1Comment {
	file: string;
	line: number;
	column: number;
	level: string;
	code: number;
	message: string;
}

/** `shellcheck --version` → "0.10.0", or null when the binary is absent / unreadable. */
export function shellcheckVersion(binary: string): string | null {
	const run = spawnSync(binary, ['--version'], { encoding: 'utf8' });
	if (run.status !== 0) return null;
	return /^version:\s*(\S+)/m.exec(run.stdout)?.[1] ?? null;
}

/**
 * Every reasonless disable directive of one script, as findings. A directive is a
 * comment line `# shellcheck … disable=…`; its reason is a second `#` on the same line.
 */
export function reasonlessDisables(path: string, source: string): string[] {
	const out: string[] = [];
	for (const directive of disableDirectives(source)) {
		const problem = thinReasonProblem(directive.reason, DISABLE_REASON_MIN_WORDS);
		if (problem === null) continue;
		out.push(
			`${path}:${directive.line}:1: error: shellcheck disable directive without a valid reason — ${problem} (append "# <why>") [${DISABLE_NO_REASON}]`,
		);
	}
	return out;
}

/** Every `# shellcheck … disable=…` directive: its line, the codes it disables, its reason. */
export function disableDirectives(
	source: string,
): { line: number; codes: string[]; reason: string }[] {
	const out: { line: number; codes: string[]; reason: string }[] = [];
	source.split('\n').forEach((text, index) => {
		const directive = /^\s*#\s*shellcheck\s+([^#]*)(?:#(.*))?$/.exec(text);
		const disable = directive === null ? null : /\bdisable=(\S+)/.exec(directive[1] as string);
		if (directive === null || disable === null) return;
		const codes = (disable[1] as string)
			.split(',')
			.map((code) => code.trim().toUpperCase())
			.filter(Boolean);
		out.push({ line: index + 1, codes, reason: (directive[2] ?? '').trim() });
	});
	return out;
}

/**
 * The script with every `disable=` token taken out of its directives, LINE FOR LINE (so the
 * findings keep their lines). A directive left with no other key becomes a plain comment;
 * one that also says `shell=` / `source=` keeps those.
 */
export function neutralise(source: string): string {
	return source
		.split('\n')
		.map((text) => {
			const directive = /^(\s*)#\s*shellcheck\s+([^#]*)/.exec(text);
			if (directive === null || !/\bdisable=/.test(directive[2] as string)) return text;
			const rest = (directive[2] as string).replace(/\bdisable=\S+/g, '').trim();
			return rest === '' ? `${directive[1]}#` : `${directive[1]}# shellcheck ${rest}`;
		})
		.join('\n');
}

/**
 * What a script's directives hide, per code they name: the neutralised run's count minus the
 * real run's (`suppressed:SC2086` → n). A directive that hides nothing banks nothing — and a
 * finding it later starts hiding is growth.
 */
export function suppressedCounts(
	source: string,
	real: Record<string, number>,
	neutralised: Record<string, number>,
): Record<string, number> {
	const out: Record<string, number> = {};
	const named = new Set(disableDirectives(source).flatMap((directive) => directive.codes));
	for (const code of [...named].sort()) {
		const hidden = (neutralised[code] ?? 0) - (real[code] ?? 0);
		if (hidden > 0) out[`${SUPPRESSED_PREFIX}${code}`] = hidden;
	}
	return out;
}

/** Parse shellcheck json1 into counts + lines. Throws on output that is not json1. */
export function parseJson1(
	stdout: string,
	corpus: readonly string[],
): { files: FileCounts; findings: string[] } {
	const parsed = JSON.parse(stdout) as { comments?: Json1Comment[] };
	if (!Array.isArray(parsed.comments)) {
		throw new Error(
			'shellcheck json1 output has no `comments` array — refusing to read it as clean',
		);
	}
	const inCorpus = new Set(corpus);
	const files: FileCounts = {};
	const findings: string[] = [];
	for (const comment of parsed.comments) {
		// A finding in a file outside the corpus (a sourced path) is that file's own run's.
		if (!inCorpus.has(comment.file)) continue;
		const code = `SC${comment.code}`;
		const perFile = files[comment.file] ?? {};
		files[comment.file] = perFile;
		perFile[code] = (perFile[code] ?? 0) + 1;
		findings.push(
			`${comment.file}:${comment.line}:${comment.column}: ${comment.level}: ${comment.message} [${code}]`,
		);
	}
	return { files, findings };
}

/**
 * Run shellcheck over `corpus` (paths relative to `root`) with the pinned version, on PATH
 * or in the locked image named by `lockRoot`'s ci/image.json (a gate measuring a planted
 * scratch tree passes the repository as `lockRoot`).
 */
export function measure(
	root: string,
	pinned: string,
	corpus: readonly string[],
	lockRoot: string = root,
): Measurement {
	const real = runShellcheck(root, pinned, corpus, lockRoot);
	// The second pass: the same corpus, every `disable=` neutralised, in a scratch copy (the
	// tree is never written). Its excess over the real run is what the directives hide.
	const sources = new Map(corpus.map((path) => [path, readFileSync(join(root, path), 'utf8')]));
	const scratch = mkdtempSync(join(tmpdir(), 'dedalo-shellcheck-neutral-'));
	let neutral: ReturnType<typeof parseJson1>;
	try {
		for (const [path, text] of sources) {
			mkdirSync(dirname(join(scratch, path)), { recursive: true });
			writeFileSync(join(scratch, path), neutralise(text));
		}
		neutral = runShellcheck(realpathSync(scratch), real.version, corpus, lockRoot).parsed;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	const { files, findings } = real.parsed;
	for (const [path, text] of sources) {
		const disables = reasonlessDisables(path, text);
		const hidden = suppressedCounts(text, files[path] ?? {}, neutral.files[path] ?? {});
		if (disables.length === 0 && Object.keys(hidden).length === 0) continue;
		const perFile = files[path] ?? {};
		files[path] = perFile;
		if (disables.length > 0) {
			perFile[DISABLE_NO_REASON] = (perFile[DISABLE_NO_REASON] ?? 0) + disables.length;
			findings.push(...disables);
		}
		Object.assign(perFile, hidden);
	}
	return { version: real.version, via: real.via, files, corpus: [...corpus], findings };
}

/** One shellcheck run over `corpus` under `root`, parsed (the pinned version, PATH or image). */
function runShellcheck(
	root: string,
	pinned: string,
	corpus: readonly string[],
	lockRoot: string,
): { version: string; via: Measurement['via']; parsed: ReturnType<typeof parseJson1> } {
	const local = Bun.which('shellcheck');
	const localVersion = local === null ? null : shellcheckVersion(local);
	let run: ReturnType<typeof spawnSync>;
	let via: Measurement['via'];
	let version: string;
	if (local !== null && localVersion === pinned) {
		via = 'path';
		version = localVersion;
		run = spawnSync(local, [...SHELLCHECK_ARGS, ...corpus], {
			cwd: root,
			encoding: 'utf8',
			maxBuffer: 1 << 26,
			timeout: LOCAL_TIMEOUT_MS,
		});
	} else {
		const docker = Bun.which('docker');
		const image = lockedImageRef(readCiImageLock(lockRoot));
		const reach =
			docker === null ? null : spawnSync(docker, ['info'], { encoding: 'utf8', timeout: 20_000 });
		// The image must be on this machine: a pull inside a gate is a network fetch with no
		// useful bound, so a missing image is a clear refusal (`docker pull <ref>`), never a wait.
		const present =
			docker === null || reach === null || reach.status !== 0
				? null
				: spawnSync(docker, ['image', 'inspect', image], { encoding: 'utf8', timeout: 20_000 });
		if (present !== null && present.status !== 0) {
			throw new Error(
				`cannot measure: the locked CI image ${image} is not on this machine (docker pull ${image}), and the shellcheck on PATH is ${local === null ? 'absent' : (localVersion ?? 'unreadable')}, not ${pinned}.`,
			);
		}
		if (docker === null || reach === null || reach.status !== 0) {
			throw new Error(
				`cannot measure: the record was measured with shellcheck ${pinned}; the shellcheck on PATH is ` +
					`${local === null ? 'absent' : (localVersion ?? 'unreadable')} and docker is not reachable to run ` +
					`the locked CI image (${image}). Start docker, or run inside the image (bun run ci:local --docker --hermetic).`,
			);
		}
		const inImage = (args: string[]) =>
			spawnSync(
				docker,
				[
					'run',
					'--rm',
					'--pull',
					'never',
					'--network',
					'none',
					'-v',
					`${root}:/w:ro`,
					'-w',
					'/w',
					'--entrypoint',
					'shellcheck',
					image,
					...args,
				],
				{ encoding: 'utf8', maxBuffer: 1 << 26, timeout: IMAGE_TIMEOUT_MS },
			);
		const probe = inImage(['--version']);
		version = /^version:\s*(\S+)/m.exec(String(probe.stdout))?.[1] ?? '';
		if (probe.status !== 0 || version === '') {
			throw new Error(
				`cannot measure: shellcheck in ${image} did not answer --version: ${probe.stderr}`,
			);
		}
		via = 'image';
		run = inImage([...SHELLCHECK_ARGS, ...corpus]);
	}
	// 0 = clean, 1 = findings; anything else (a missing file, a crash, the budget) is not a measurement.
	if (run.error !== undefined) {
		throw new Error(`shellcheck did not finish (${via}): ${run.error.message}`);
	}
	if (run.status !== 0 && run.status !== 1) {
		throw new Error(
			`shellcheck exited ${run.status} (${via}): ${String(run.stderr).split('\n').slice(0, 10).join('\n')}`,
		);
	}
	return { version, via, parsed: parseJson1(String(run.stdout), corpus) };
}

export type ReadBaseline =
	| { kind: 'ok'; baseline: Baseline }
	| { kind: 'absent' }
	| { kind: 'unparseable'; error: string };

/** Read the record. A conflict-marked or truncated file is UNPARSEABLE, never "no baseline". */
export function readBaseline(path: string): ReadBaseline {
	if (!existsSync(path)) return { kind: 'absent' };
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8')) as Baseline;
		if (
			typeof parsed.shellcheck !== 'string' ||
			parsed.files === null ||
			typeof parsed.files !== 'object' ||
			!Array.isArray(parsed.ledger) ||
			!parsed.ledger.every(
				(line) =>
					line !== null &&
					typeof line === 'object' &&
					typeof line.files === 'object' &&
					line.files !== null,
			)
		) {
			return {
				kind: 'unparseable',
				error: 'missing shellcheck / files / ledger (each line with its files)',
			};
		}
		return { kind: 'ok', baseline: parsed };
	} catch (error) {
		return { kind: 'unparseable', error: (error as Error).message };
	}
}

/**
 * The drift between a record and a measurement, split by direction. Pure: the writer's
 * refusal and the bank's verdict are both this function's output.
 */
export function computeDrift(
	frozen: Pick<Baseline, 'shellcheck' | 'files'>,
	measured: Pick<Measurement, 'version' | 'files' | 'corpus'>,
): { improvements: string[]; regressions: string[] } {
	const improvements: string[] = [];
	const regressions: string[] = [];
	if (frozen.shellcheck !== measured.version) {
		regressions.push(
			`shellcheck version ${frozen.shellcheck} → ${measured.version}: every count is a different tool's — re-record with --allow-regression --reason`,
		);
	}
	const corpus = new Set(measured.corpus);
	const paths = new Set([...Object.keys(frozen.files), ...Object.keys(measured.files)]);
	for (const path of [...paths].sort()) {
		const before = frozen.files[path] ?? {};
		const after = measured.files[path] ?? {};
		if (!corpus.has(path)) {
			improvements.push(`${path}: no longer a tracked shell script — its entry is stale`);
			continue;
		}
		for (const code of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
			const was = before[code] ?? 0;
			const now = after[code] ?? 0;
			if (now > was) regressions.push(`${path} ${code}: ${was} → ${now}`);
			else if (now < was) improvements.push(`${path} ${code}: ${was} → ${now}`);
		}
	}
	return { improvements, regressions };
}

// ── The ledger: the record's history, and the proof that it only shrank ──────

/** The canonical text of a per-file map (sorted paths and codes; empty files dropped). */
export function canonicalFiles(files: FileCounts): string {
	const sorted: FileCounts = {};
	for (const path of Object.keys(files).sort()) {
		const codes = files[path] ?? {};
		if (Object.keys(codes).length === 0) continue;
		sorted[path] = Object.fromEntries(Object.entries(codes).sort(([a], [b]) => (a < b ? -1 : 1)));
	}
	return JSON.stringify(sorted);
}

/** sha256 of {@link canonicalFiles}. */
export function filesDigest(files: FileCounts): string {
	return new Bun.CryptoHasher('sha256').update(canonicalFiles(files)).digest('hex');
}

/** Every count in a map, summed. */
export function totalCount(files: FileCounts): number {
	return Object.values(files).reduce(
		(sum, codes) => sum + Object.values(codes).reduce((a, b) => a + b, 0),
		0,
	);
}

/** Where `after` exceeds `before`: `<path> <code>: was → now`. */
export function growthOf(before: FileCounts, after: FileCounts): string[] {
	const grew: string[] = [];
	for (const path of Object.keys(after).sort()) {
		for (const [code, now] of Object.entries(after[path] ?? {})) {
			const was = before[path]?.[code] ?? 0;
			if (now > was) grew.push(`${path} ${code}: ${was} → ${now}`);
		}
	}
	return grew;
}

/**
 * The FIRST line of the ledger, pinned here: a truncated or rewritten opening line would
 * restart the history at a number nobody reasoned for. Changes only with a re-birth (a
 * decision, in this file's diff).
 */
export const LEDGER_BIRTH = Object.freeze({
	date: '2026-12-20',
	shellcheck: '0.10.0',
	total: 123,
	digest: '9d381d9553c5993b3e2389d1bbbb39d16679200fcb6d4f2a929c7bfbc896809f',
});

/**
 * Why a record's ledger does not prove it (empty when it does): the first line is the birth;
 * `files`/`shellcheck` equal the last line; every line that grew over the one before it (or
 * changed the version) carries a reason the shared validator accepts.
 */
export function ledgerProblems(baseline: Baseline): string[] {
	const problems: string[] = [];
	const ledger = baseline.ledger;
	const first = ledger[0];
	if (first === undefined) return ['ledger is empty: the record has no history to prove it'];
	if (
		first.date !== LEDGER_BIRTH.date ||
		first.shellcheck !== LEDGER_BIRTH.shellcheck ||
		totalCount(first.files ?? {}) !== LEDGER_BIRTH.total ||
		filesDigest(first.files ?? {}) !== LEDGER_BIRTH.digest
	) {
		problems.push(
			`ledger[0] is not the record's birth (${LEDGER_BIRTH.date}, shellcheck ${LEDGER_BIRTH.shellcheck}, ${LEDGER_BIRTH.total} entries, digest ${LEDGER_BIRTH.digest.slice(0, 12)}…) — restore the committed ledger`,
		);
	}
	const last = ledger.at(-1) as LedgerLine;
	if (
		canonicalFiles(baseline.files) !== canonicalFiles(last.files ?? {}) ||
		baseline.shellcheck !== last.shellcheck
	) {
		problems.push(
			'`files` / `shellcheck` differ from the last ledger line — the record was edited by hand; write it with bun run scripts/shellcheck_baseline.ts',
		);
	}
	for (let k = 1; k < ledger.length; k++) {
		const before = ledger[k - 1] as LedgerLine;
		const line = ledger[k] as LedgerLine;
		const grew = growthOf(before.files ?? {}, line.files ?? {});
		if (before.shellcheck !== line.shellcheck)
			grew.push(`shellcheck ${before.shellcheck} → ${line.shellcheck}`);
		if (grew.length === 0) continue;
		const problem = thinReasonProblem(line.reason, GROWTH_REASON_MIN_WORDS);
		if (problem !== null) {
			problems.push(
				`ledger[${k}] (${line.date}) grew with no valid reason (${problem}): ${grew.join('; ')}`,
			);
		}
	}
	return problems;
}

/** The writer's decision: what it may write, or why it refuses. Pure, so the gate can drive it. */
export function updateDecision(
	read: ReadBaseline,
	drift: { regressions: string[] } | null,
	allowRegression: boolean,
	reason: string | null,
): { write: true } | { write: false; why: string } {
	if (read.kind === 'unparseable') {
		return {
			write: false,
			why: `REFUSED: ${BASELINE_REL} is unparseable (${read.error}) — resolve it by hand; a regeneration over it would launder every finding`,
		};
	}
	const growth =
		read.kind === 'absent' ? ['no record yet: every finding is new'] : (drift?.regressions ?? []);
	if (growth.length === 0) return { write: true };
	if (!allowRegression) {
		return {
			write: false,
			why: `REFUSED: the record only shrinks — fix these, or --allow-regression --reason "<why>":\n  ${growth.join('\n  ')}`,
		};
	}
	const problem = thinReasonProblem(reason, GROWTH_REASON_MIN_WORDS);
	if (problem !== null)
		return { write: false, why: `REFUSED: --allow-regression needs a reason: ${problem}` };
	return { write: true };
}

function render(baseline: Baseline): string {
	const files = JSON.parse(canonicalFiles(baseline.files)) as FileCounts;
	return `${JSON.stringify({ ...baseline, files }, null, '\t')}\n`;
}

/**
 * The version the FIRST record is measured with — what ci/Dockerfile's distro (Debian
 * trixie) ships. Read only while no record exists; afterwards the record names it, and an
 * image that ships another version is a regression line (computeDrift), not a silent swap.
 */
export const FIRST_RECORD_VERSION = '0.10.0';

/** The pinned version: the record's, or (no record yet) FIRST_RECORD_VERSION. */
function pinnedVersion(read: ReadBaseline): string {
	return read.kind === 'ok' ? read.baseline.shellcheck : FIRST_RECORD_VERSION;
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	// `--baseline <file>`: a scratch record (the gates drive the writer's refusal on one).
	const baselinePath = readFlagValue(argv, '--baseline') ?? join(REPO_ROOT, BASELINE_REL);
	const read = readBaseline(baselinePath);
	const corpus = trackedShellScripts(REPO_ROOT).map((script) => script.path);

	if (argv.includes('--print')) {
		const only = argv.filter((arg) => !arg.startsWith('--'));
		const measured = measure(REPO_ROOT, pinnedVersion(read), corpus);
		for (const line of measured.findings) {
			if (only.length === 0 || only.some((path) => line.startsWith(`${path}:`))) console.log(line);
		}
		process.exit(0);
	}

	if (argv.includes('--check')) {
		const verdict: RatchetCheck = {
			ratchet: RATCHET_ID,
			baselines: [BASELINE_REL],
			improvements: [],
			regressions: [],
		};
		if (read.kind !== 'ok') {
			verdict.regressions.push(
				read.kind === 'absent'
					? `${BASELINE_REL} is missing`
					: `${BASELINE_REL} is unparseable: ${read.error}`,
			);
		} else {
			verdict.regressions.push(...ledgerProblems(read.baseline));
			const measured = measure(REPO_ROOT, read.baseline.shellcheck, corpus);
			const drift = computeDrift(read.baseline, measured);
			verdict.improvements.push(...drift.improvements);
			verdict.regressions.push(...drift.regressions);
		}
		if (wantsCheckJson(argv)) process.exit(emitRatchetCheck(verdict));
		if (verdict.regressions.length > 0) {
			console.error(
				`SHELLCHECK BASELINE — new findings (fix them; the record only shrinks):\n  ${verdict.regressions.join('\n  ')}`,
			);
			console.error('  See them: bun run scripts/shellcheck_baseline.ts --print <path>');
		}
		if (verdict.improvements.length > 0) {
			console.error(
				`SHELLCHECK BASELINE — fewer findings than recorded (bank them: bun run scripts/shellcheck_baseline.ts):\n  ${verdict.improvements.join('\n  ')}`,
			);
		}
		const drifted = verdict.regressions.length + verdict.improvements.length > 0;
		if (!drifted) console.log(`shellcheck baseline: no drift over ${corpus.length} scripts`);
		process.exit(drifted ? 1 : 0);
	}

	// The WRITER (flagless): improvements only, unless --allow-regression --reason.
	const allowRegression = argv.includes('--allow-regression');
	const reason = readReasonArg(argv);
	// Refuse an unparseable record BEFORE measuring anything.
	const early = updateDecision(
		read,
		read.kind === 'ok' ? { regressions: [] } : null,
		allowRegression,
		reason,
	);
	if (!early.write && read.kind === 'unparseable') {
		console.error(early.why);
		process.exit(1);
	}
	const measured = measure(REPO_ROOT, pinnedVersion(read), corpus);
	const frozen = read.kind === 'ok' ? read.baseline : { shellcheck: measured.version, files: {} };
	const drift = computeDrift(frozen, measured);
	const decision = updateDecision(read, drift, allowRegression, reason);
	if (!decision.write) {
		console.error(decision.why);
		process.exit(1);
	}
	if (read.kind === 'ok') {
		// A record that does not prove itself is not written over: that would launder the edit.
		const problems = ledgerProblems(read.baseline);
		if (problems.length > 0) {
			console.error(
				`REFUSED: ${BASELINE_REL} does not prove itself — restore it:\n  ${problems.join('\n  ')}`,
			);
			process.exit(1);
		}
		if (drift.improvements.length === 0 && drift.regressions.length === 0) {
			console.log(`${BASELINE_REL}: no drift, nothing to write`);
			process.exit(0);
		}
	}
	const ledger = read.kind === 'ok' ? [...read.baseline.ledger] : [];
	const growth = read.kind === 'absent' ? ['first record'] : drift.regressions;
	const sortedFiles = JSON.parse(canonicalFiles(measured.files)) as FileCounts;
	ledger.push({
		date: new Date().toISOString().slice(0, 10),
		shellcheck: measured.version,
		files: sortedFiles,
		...(growth.length > 0 ? { reason: reason as string, accepted: growth } : {}),
	});
	const next: Baseline = {
		_: BASELINE_NOTE,
		shellcheck: measured.version,
		files: measured.files,
		ledger,
	};
	writeFileSync(baselinePath, render(next));
	const total = Object.values(measured.files).reduce(
		(sum, codes) => sum + Object.values(codes).reduce((a, b) => a + b, 0),
		0,
	);
	console.log(
		`wrote ${BASELINE_REL}: ${total} findings in ${Object.keys(measured.files).length} of ${corpus.length} scripts (shellcheck ${measured.version}, ${measured.via})`,
	);
}

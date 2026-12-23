/**
 * THE CLIENT LIFECYCLE BASELINE (Q7.3) — generator and drift checker for
 * test/unit/client_lifecycle_census_tripwire.test.ts.
 *
 *   bun run scripts/client_lifecycle_baseline.ts           # rewrite the artifact
 *   bun run scripts/client_lifecycle_baseline.ts --check   # print drift, exit 1
 *   bun run scripts/client_lifecycle_baseline.ts --check --json   # the bank's verdict
 *   … --allow-regression --reason "<why, one sentence>"    # bank a disclosed growth
 *   … --baseline <path>                                    # another artifact (the gate's scratch legs)
 *
 * ── WHAT IT FREEZES ─────────────────────────────────────────────────────────
 * engineering/client_lifecycle_baseline.json, three shrink-only maps keyed by
 * IDENTITY, never by a bare count (a count lets one removal pay for a new one):
 *   unowned         file → `<kind> <detail>` → long-lived registrations with no
 *                   owner (scripts/lib/client_lifecycle_census.ts classifies).
 *   zero_tolerance  file → `<rule> <detail>` → LEGACY zero-tolerance occurrences
 *                   (an anonymous global handler without a signal, a discarded
 *                   setInterval / Worker, an unbound observer).
 *   probe_reds      key → {kinds, racy, open, match} of every disclosed red of
 *                   the browser probe (client/dedalo/test/client/js/
 *                   lifecycle_probe_reds.js) — the ENTRY, not just its key: a
 *                   widened `kinds`, a kind turned racy, a leak entry
 *                   turned into an `open` one, a changed step or a WIDER
 *                   match (one no longer containing the frozen text) is growth.
 * plus the class totals (context, recomputed), the scanned-file count, and
 * `growth_log`: one line per banked growth with its validated reason.
 *
 * ── THE ANTI-LAUNDERING GUARD (`updateDecision`, a pure function the gate proves) ──
 * Growth of `unowned` or `probe_reds` is refused without
 * `--allow-regression --reason "<why>"`; the reason passes the ONE shared
 * validator (scripts/lib/reason_validator.ts) and is written INTO the
 * artifact's growth_log, where the gate re-validates every line. Growth of
 * `zero_tolerance` is refused ALWAYS: there is no flag — own the registration
 * (lifecycle.js scope) or reason it in PAGE_LIFETIME. A stale PAGE_LIFETIME
 * entry is a regression no regeneration cures.
 * THE LEDGER: the artifact carries its `birth` (digest pinned in this file,
 * BIRTH_SHA256) and growth_log lines that each record what a bank RAISED or
 * LOWERED. The gate folds them into the state the artifact must EQUAL: a hand
 * edit or a merge resolution that raises `unowned` / `probe_reds` without a
 * reasoned line — back to a debt already paid included (RDA-222) — is red
 * (LEDGER), and the writer refuses to copy it forward.
 * An UNPARSEABLE artifact (a merge conflict) is refused outright: resolve the
 * conflict in the file, never by running the writer. An ABSENT artifact is
 * compared against an EMPTY baseline, so everything it would mint is growth
 * (the flag and a reason, recorded as the birth's reason) — and the minted
 * birth stays red until BIRTH_SHA256 pins it. The zero-tolerance half is ALSO
 * judged against LEGACY_ZERO_TOLERANCE, pinned in this file: no artifact can
 * admit a new occurrence. Editing the JSON by hand gets nothing: the gate
 * recomputes the measure, and folds the ledger.
 *
 * ONE IMPLEMENTATION: the measure is scripts/lib/client_lifecycle_census.ts.
 * HERMETIC: tracked-source reads only. No DB, no network.
 */

import { Buffer } from 'node:buffer';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
	type CensusSummary,
	classify,
	corpusSources,
	PAGE_LIFETIME,
	REPO_ROOT,
	type Registration,
	stalePageLifetime,
	summarize,
} from './lib/client_lifecycle_census.ts';
import { emitRatchetCheck, type RatchetCheck, wantsCheckJson } from './lib/ratchet_check.ts';
import { readFlagValue, readReasonArg, thinReasonProblem } from './lib/reason_validator.ts';

export const BASELINE_PATH = 'engineering/client_lifecycle_baseline.json';

/** The browser probe's disclosed reds — read, never copied. */
export const PROBE_REDS_PATH = 'client/dedalo/test/client/js/lifecycle_probe_reds.js';

/** Below this many scanned files the census went blind (client/ alone is ~700). */
export const SCANNED_FILE_FLOOR = 500;

/**
 * THE LEGACY ZERO-TOLERANCE SET, pinned in CODE (file → `<rule> <detail>` →
 * count): the occurrences that existed the day the census was born. The
 * zero-tolerance half is judged against THIS, not only against the artifact,
 * so no artifact — absent, hand-edited, regenerated — can admit a new one; a
 * fixed occurrence must also leave this constant (a STALE line until it does),
 * which is a reviewed code change. EMPTY since P2-24: the last occurrence
 * (chat_render.js's document click) is owned by its render scope — the client
 * holds no zero-tolerance occurrence at all, and none can enter.
 */
export const LEGACY_ZERO_TOLERANCE: Readonly<Record<string, Readonly<Record<string, number>>>> = {};

/** A growth reason is a decision about shipped code: a sentence, not a word. */
export const REASON_MIN_WORDS = 12;

/**
 * THE BIRTH, pinned in CODE (sha-256 of the canonical JSON of the artifact's
 * `birth` maps). The ledger is birth + every growth_log delta, in order; the
 * artifact's `unowned` / `probe_reds` must equal it. So a
 * hand edit or a merge resolution that raises a map without a reasoned
 * growth_log line is red, and the birth itself cannot be re-written: a new
 * birth is a reviewed change of this constant (as the crap ledger's
 * LEDGER_BIRTH). Re-pin only when the census is deliberately re-born — the
 * writer prints the digest of a birth it mints.
 */
export const BIRTH_SHA256 = '0e472806d8c13a15cffb1d50593cb0e2d9ac0b68432eac4c97d0fa60f6e81544';

/** Canonical JSON: object keys sorted at every depth (one spelling per value). */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (value !== null && typeof value === 'object') {
		const entries = Object.keys(value as Record<string, unknown>)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`);
		return `{${entries.join(',')}}`;
	}
	return JSON.stringify(value);
}

/** The digest the code pins: the birth's MAPS (its reason is prose, not frozen state). */
export function birthDigest(birth: LedgerMaps): string {
	return new Bun.CryptoHasher('sha256')
		.update(canonical({ unowned: birth.unowned, probe_reds: birth.probe_reds }))
		.digest('hex');
}

/** What the baseline freezes of one disclosed probe red. */
export interface ProbeRedIdentity {
	kinds: string[];
	/** The listed kinds disclosed as a race (allowed, not required, per cycle). */
	racy: string[];
	/** The failing step of an `open` entry, or null for a leak entry. */
	open: string | null;
	/** The failure text an `open` entry accepts at that step, or null. */
	match: string | null;
}

/** The two growable maps, as the ledger records them. */
export interface LedgerMaps {
	unowned: Record<string, Record<string, number>>;
	probe_reds: Record<string, ProbeRedIdentity>;
}

/** What a bank lowered: the count left (0 = gone), the identity left (null = gone). */
export interface LedgerFalls {
	unowned: Record<string, Record<string, number>>;
	probe_reds: Record<string, ProbeRedIdentity | null>;
}

/** One bank: why and what it RAISED (a reason is required), and what it LOWERED. */
export interface GrowthLogLine {
	reason?: string;
	growth: string[];
	raised: LedgerMaps;
	lowered?: LedgerFalls;
}

/**
 * The falls banked before growth_log recorded them, pinned in CODE: every `unowned` entry of
 * the birth (P2-24; {@link ledgerState} starts that map empty) and these disclosed reds. No
 * later fall is written here: the writer logs it in the artifact.
 */
const PAID_BEFORE_LOG: LedgerFalls = {
	unowned: {},
	probe_reds: {
		'component:component_3d:edit/default': null,
		'tool:tool_assistant': null,
		'tool:tool_lang': null,
		'tool:tool_print': { kinds: ['event_manager'], racy: [], open: null, match: null },
	},
};

/** The census's first freeze: its reason and its maps. Its digest is pinned in CODE. */
export interface Birth extends LedgerMaps {
	reason: string;
}

export interface Baseline extends CensusSummary {
	readonly generated_by: string;
	readonly rule: string;
	readonly probe_reds: Record<string, ProbeRedIdentity>;
	readonly birth: Birth;
	readonly growth_log: GrowthLogLine[];
}

export interface Measure {
	summary: CensusSummary;
	registrations: Registration[];
	probeReds: Record<string, ProbeRedIdentity>;
}

/** The identity of one PROBE_REDS entry (the module is plain data + pure functions). */
export function probeRedIdentity(entry: {
	kinds?: string[];
	racy?: string[];
	open?: string;
	step?: string;
	match?: string;
}): ProbeRedIdentity {
	const open = typeof entry.open === 'string';
	return {
		kinds: [...(entry.kinds ?? [])].sort(),
		racy: [...(entry.racy ?? [])].sort(),
		open: open ? (entry.step ?? '') : null,
		match: open ? (entry.match ?? '') : null,
	};
}

/** The disclosed probe reds, by key → identity. */
export async function probeRedIdentities(): Promise<Record<string, ProbeRedIdentity>> {
	// a LITERAL specifier (= PROBE_REDS_PATH): the tool write-back census follows it, and a
	// computed one is a module it cannot see (tool_lossless_writeback_tripwire, LEG 4)
	const module = (await import('../client/dedalo/test/client/js/lifecycle_probe_reds.js')) as {
		PROBE_REDS: Record<string, Parameters<typeof probeRedIdentity>[0]>;
	};
	return Object.fromEntries(
		Object.keys(module.PROBE_REDS)
			.sort()
			.map((key) => [key, probeRedIdentity(module.PROBE_REDS[key] ?? {})]),
	);
}

export async function measure(): Promise<Measure> {
	const sources = corpusSources();
	const registrations = classify(sources);
	return {
		summary: summarize(registrations, sources.size),
		registrations,
		probeReds: await probeRedIdentities(),
	};
}

const RULE =
	'SHRINK-ONLY, by identity. `unowned` (file → `<kind> <detail>` → count) and `probe_reds` (key → {kinds, racy, open, match}) may only fall: growth needs --allow-regression --reason "<why>", recorded in `growth_log` with the delta it RAISED; a fall is recorded there too; the artifact equals `birth` (its digest pinned in scripts/client_lifecycle_baseline.ts) + the growth_log deltas. `zero_tolerance` (file → `<rule> <detail>`: legacy anonymous global handlers, discarded setInterval/Worker results, unbound observers) may only fall and has NO growth path. An unparseable artifact is refused, an absent one is compared against nothing. `totals` is context. Measured by scripts/lib/client_lifecycle_census.ts; gate: test/unit/client_lifecycle_census_tripwire.test.ts.';

export function build(measured: Measure, birth: Birth, growthLog: GrowthLogLine[]): Baseline {
	return {
		generated_by: 'bun run scripts/client_lifecycle_baseline.ts',
		rule: RULE,
		...measured.summary,
		probe_reds: measured.probeReds,
		birth,
		growth_log: growthLog,
	};
}

/** What reading the artifact found. Unparseable is NOT absent: a conflict must never compare against nothing. */
export type BaselineRead =
	| { kind: 'ok'; baseline: Baseline }
	| { kind: 'absent' }
	| { kind: 'unparseable'; error: string };

export function readBaselineAt(path: string): BaselineRead {
	let text: string;
	try {
		text = readFileSync(path, 'utf8');
	} catch {
		return { kind: 'absent' };
	}
	try {
		const parsed = JSON.parse(text) as Baseline;
		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			typeof parsed.unowned !== 'object' ||
			typeof parsed.zero_tolerance !== 'object' ||
			typeof parsed.probe_reds !== 'object' ||
			Array.isArray(parsed.probe_reds) ||
			typeof parsed.birth !== 'object' ||
			parsed.birth === null ||
			typeof parsed.birth.unowned !== 'object' ||
			typeof parsed.birth.probe_reds !== 'object' ||
			!Array.isArray(parsed.growth_log)
		) {
			return { kind: 'unparseable', error: 'not the client lifecycle baseline shape' };
		}
		return { kind: 'ok', baseline: parsed };
	} catch (error) {
		return { kind: 'unparseable', error: (error as Error).message };
	}
}

/** The committed artifact, or null when it cannot be read as one (the gate reds on null). */
export function readBaseline(): Baseline | null {
	const read = readBaselineAt(join(REPO_ROOT, BASELINE_PATH));
	return read.kind === 'ok' ? read.baseline : null;
}

/**
 * The baseline an ABSENT artifact is compared against: nothing frozen, so every
 * unowned registration and probe red is new — except the pinned legacy
 * zero-tolerance set, which is code, not artifact.
 */
export const EMPTY_BASELINE: Baseline = {
	generated_by: '',
	rule: '',
	scanned_files: 0,
	totals: {} as CensusSummary['totals'],
	unowned: {},
	zero_tolerance: LEGACY_ZERO_TOLERANCE as Record<string, Record<string, number>>,
	probe_reds: {},
	birth: { reason: '', unowned: {}, probe_reds: {} },
	growth_log: [],
};

/** file → key → count drift of one identity map. */
function mapDrift(
	label: string,
	frozen: Record<string, Record<string, number>>,
	now: Record<string, Record<string, number>>,
	growthPrefix: 'GROWTH ' | 'ZERO   ',
): string[] {
	const lines: string[] = [];
	const files = new Set([...Object.keys(frozen), ...Object.keys(now)]);
	for (const file of [...files].sort()) {
		const keys = new Set([...Object.keys(frozen[file] ?? {}), ...Object.keys(now[file] ?? {})]);
		for (const key of [...keys].sort()) {
			const was = frozen[file]?.[key] ?? 0;
			const is = now[file]?.[key] ?? 0;
			if (is > was) lines.push(`${growthPrefix} ${label} ${key} ${file}: ${was} → ${is}`);
			if (is < was) lines.push(`STALE   ${label} ${key} ${file}: ${was} → ${is}`);
		}
	}
	return lines;
}

/** Entry-level drift of the probe reds: what widened is growth, what narrowed is stale. */
function probeRedDrift(
	frozen: Record<string, ProbeRedIdentity>,
	now: Record<string, ProbeRedIdentity>,
): string[] {
	const lines: string[] = [];
	for (const key of Object.keys(now).sort()) {
		const was = frozen[key];
		const is = now[key] as ProbeRedIdentity;
		if (!was) {
			lines.push(`GROWTH  probe_reds: ${key} is newly disclosed`);
			continue;
		}
		const added = is.kinds.filter((k) => !was.kinds.includes(k));
		const removed = was.kinds.filter((k) => !is.kinds.includes(k));
		if (added.length > 0) lines.push(`GROWTH  probe_reds: ${key} widened by [${added.join(', ')}]`);
		if (removed.length > 0)
			lines.push(`STALE   probe_reds: ${key} narrowed by [${removed.join(', ')}]`);
		const nowRacy = is.racy.filter((k) => !(was.racy ?? []).includes(k));
		const noLongerRacy = (was.racy ?? []).filter((k) => !is.racy.includes(k));
		if (nowRacy.length > 0)
			lines.push(
				`GROWTH  probe_reds: ${key} made [${nowRacy.join(', ')}] racy (no longer required per cycle)`,
			);
		if (noLongerRacy.length > 0)
			lines.push(`STALE   probe_reds: ${key} no longer racy: [${noLongerRacy.join(', ')}]`);
		if (is.open !== was.open) {
			lines.push(
				is.open === null
					? `STALE   probe_reds: ${key} opens again (step ${was.open} → leak entry)`
					: `GROWTH  probe_reds: ${key} open step ${String(was.open)} → ${is.open}`,
			);
		} else if (is.open !== null && is.match !== was.match) {
			// only a NARROWER match (it still contains the frozen text) is an improvement
			lines.push(
				typeof was.match === 'string' && (is.match ?? '').includes(was.match)
					? `STALE   probe_reds: ${key} match narrowed ${JSON.stringify(was.match)} → ${JSON.stringify(is.match)}`
					: `GROWTH  probe_reds: ${key} match widened ${JSON.stringify(was.match)} → ${JSON.stringify(is.match)}`,
			);
		}
	}
	for (const key of Object.keys(frozen).sort()) {
		if (!now[key]) lines.push(`STALE   probe_reds: ${key} left the list`);
	}
	return lines;
}

/** Bring `maps` down to `falls`: a zero count or a null identity leaves the map. */
function applyFalls(maps: LedgerMaps, falls: LedgerFalls): void {
	for (const [file, keys] of Object.entries(falls.unowned)) {
		const left = Object.entries({ ...(maps.unowned[file] ?? {}), ...keys });
		maps.unowned[file] = Object.fromEntries(left.filter(([, count]) => count > 0));
		if (Object.keys(maps.unowned[file]).length === 0) delete maps.unowned[file];
	}
	for (const [key, identity] of Object.entries(falls.probe_reds)) {
		if (identity === null) delete maps.probe_reds[key];
		else maps.probe_reds[key] = identity;
	}
}

/**
 * What the ledger says the artifact holds: the birth, less what was paid before falls were
 * logged ({@link PAID_BEFORE_LOG}, the pinned birth only), then every growth_log line in
 * order — what it raised, then what it lowered.
 */
export function ledgerState(baseline: Pick<Baseline, 'birth' | 'growth_log'>): LedgerMaps {
	const maps: LedgerMaps = { unowned: {}, probe_reds: { ...baseline.birth.probe_reds } };
	if (birthDigest(baseline.birth) === BIRTH_SHA256) applyFalls(maps, PAID_BEFORE_LOG);
	else maps.unowned = { ...baseline.birth.unowned };
	for (const line of baseline.growth_log) {
		for (const [file, keys] of Object.entries(line.raised?.unowned ?? {})) {
			maps.unowned[file] = { ...(maps.unowned[file] ?? {}), ...keys };
		}
		Object.assign(maps.probe_reds, line.raised?.probe_reds ?? {});
		if (line.lowered) applyFalls(maps, line.lowered);
	}
	return maps;
}

/** Does one half of a growth_log line (what it raised, or lowered) name anything? */
function namesSomething(delta: LedgerMaps | LedgerFalls | undefined): boolean {
	return (
		Object.keys(delta?.unowned ?? {}).length > 0 || Object.keys(delta?.probe_reds ?? {}).length > 0
	);
}

/** The faults of one growth_log line: a raise needs its reason, and a line records something. */
function ledgerLineFaults(line: GrowthLogLine, index: number): string[] {
	const raised = namesSomething(line.raised);
	if (!raised && namesSomething(line.lowered)) return []; // a fall needs no reason
	const problem = thinReasonProblem(line.reason ?? null, REASON_MIN_WORDS);
	return [
		...(problem === null ? [] : [`REASON  growth_log[${index}]: ${problem}`]),
		...(raised ? [] : [`LEDGER  growth_log[${index}] records no raise and no fall`]),
	];
}

/**
 * The artifact against its OWN ledger: the birth is the pinned one, every
 * growth_log line raised something for a reason the validator accepts (or records
 * a fall), and the maps EQUAL the ledger's state. Equal, not "no more than": judged
 * against a ceiling that never came down, restoring the whole birth debt was green
 * (RDA-222). LEDGER lines are cured by restoring the artifact
 * from git, never by the writer (it would copy the raise forward).
 */
export function ledgerDrift(frozen: Baseline, pinned: string = BIRTH_SHA256): string[] {
	const lines: string[] = [];
	const digest = birthDigest(frozen.birth);
	if (digest !== pinned) {
		lines.push(
			`LEDGER  birth digest ${digest} is not the pinned BIRTH_SHA256 ${pinned} — restore the artifact from git (a re-birth is a reviewed change of the constant)`,
		);
	}
	lines.push(...frozen.growth_log.flatMap(ledgerLineFaults));
	const state = ledgerState(frozen);
	const differences = [
		...mapDrift('unowned', state.unowned, frozen.unowned, 'GROWTH '),
		...probeRedDrift(state.probe_reds, frozen.probe_reds),
	];
	for (const line of differences) {
		lines.push(
			line.startsWith('GROWTH')
				? `LEDGER  artifact above its ledger (no growth_log line raised it): ${line.slice(8)}`
				: `LEDGER  artifact below its ledger (no growth_log line lowered it): ${line.slice(8)}`,
		);
	}
	return lines;
}

/**
 * Drift lines — empty when the frozen artifact and the measure agree.
 * Prefixes: GROWTH (refused without the flag + reason), ZERO (refused always),
 * STALE (an improvement to bank), SCOPE (advisory), EXEMPTION (a stale
 * page_lifetime reason: not curable by regeneration), REASON (a growth_log
 * line whose reason the validator refuses), LEDGER (the artifact against its
 * own ledger: birth digest, deltas, ceiling), MISSING.
 */
export function drift(frozen: Baseline | null, measured: Measure): string[] {
	if (frozen === null) return [`MISSING ${BASELINE_PATH} — restore it from git`];
	const now = measured.summary;
	const lines: string[] = [
		...mapDrift('unowned', frozen.unowned, now.unowned, 'GROWTH '),
		...mapDrift('zero', frozen.zero_tolerance, now.zero_tolerance, 'ZERO   '),
		// …and against the legacy set pinned in code, whatever the artifact says
		...mapDrift(
			'legacy',
			LEGACY_ZERO_TOLERANCE as Record<string, Record<string, number>>,
			now.zero_tolerance,
			'ZERO   ',
		),
		...probeRedDrift(frozen.probe_reds, measured.probeReds),
	];
	for (const entry of stalePageLifetime(measured.registrations)) {
		lines.push(`EXEMPTION page_lifetime entry matches nothing: ${entry}`);
	}
	// an exemption is the only route past zero tolerance: its reason passes the
	// SAME validator a growth reason does (review of the Q7 lane, finding 6)
	for (const entry of PAGE_LIFETIME) {
		const problem = thinReasonProblem(entry.reason, REASON_MIN_WORDS);
		if (problem !== null) {
			lines.push(`EXEMPTION page_lifetime ${entry.file} ${entry.detail}: ${problem}`);
		}
	}
	if (frozen !== EMPTY_BASELINE) lines.push(...ledgerDrift(frozen));
	if (frozen.scanned_files !== now.scanned_files) {
		lines.push(
			`SCOPE   the census scans ${now.scanned_files} files, the baseline froze ${frozen.scanned_files}`,
		);
	}
	if (JSON.stringify(frozen.totals) !== JSON.stringify(now.totals)) {
		lines.push('SCOPE   the class totals moved (context; the writer records them)');
	}
	return lines;
}

/** THE BANK'S VERDICT (`--check --json`, scripts/lib/ratchet_check.ts). */
export function checkVerdict(frozen: Baseline | null, measured: Measure): RatchetCheck {
	const verdict: RatchetCheck = {
		ratchet: 'client_lifecycle_baseline',
		baselines: [BASELINE_PATH],
		improvements: [],
		regressions: [],
	};
	if (measured.summary.scanned_files < SCANNED_FILE_FLOOR) {
		verdict.regressions.push(
			`vacuity: the census scans ${measured.summary.scanned_files} files (floor ${SCANNED_FILE_FLOOR}) — fix the scan, never the baseline`,
		);
	}
	for (const line of drift(frozen, measured)) {
		if (line.startsWith('STALE') || line.startsWith('SCOPE')) verdict.improvements.push(line);
		else verdict.regressions.push(line);
	}
	return verdict;
}

/** What a banked growth RAISES: the measured value of every identity that grew. */
function raisedBy(frozen: Baseline, measured: Measure): LedgerMaps {
	const unowned: LedgerMaps['unowned'] = {};
	for (const [file, keys] of Object.entries(measured.summary.unowned)) {
		for (const [key, count] of Object.entries(keys)) {
			if (count > (frozen.unowned[file]?.[key] ?? 0)) {
				unowned[file] = { ...(unowned[file] ?? {}), [key]: count };
			}
		}
	}
	const probeReds: LedgerMaps['probe_reds'] = {};
	for (const [key, identity] of Object.entries(measured.probeReds)) {
		const was = frozen.probe_reds[key];
		const grew = probeRedDrift(was ? { [key]: was } : {}, { [key]: identity }).some((line) =>
			line.startsWith('GROWTH'),
		);
		if (grew) probeReds[key] = identity;
	}
	return { unowned, probe_reds: probeReds };
}

/** What a bank LOWERS: the measured value of every identity that fell. */
function loweredBy(frozen: Baseline, measured: Measure, raised: LedgerMaps): LedgerFalls {
	const unowned: LedgerFalls['unowned'] = {};
	for (const [file, keys] of Object.entries(frozen.unowned)) {
		for (const [key, was] of Object.entries(keys)) {
			const count = measured.summary.unowned[file]?.[key] ?? 0;
			if (count < was) unowned[file] = { ...(unowned[file] ?? {}), [key]: count };
		}
	}
	const probeReds: LedgerFalls['probe_reds'] = {};
	for (const [key, was] of Object.entries(frozen.probe_reds)) {
		if (raised.probe_reds[key] !== undefined) continue; // recorded whole by the raise
		const now = measured.probeReds[key];
		if (now === undefined) probeReds[key] = null;
		else if (canonical(now) !== canonical(was)) probeReds[key] = now;
	}
	return { unowned, probe_reds: probeReds };
}

export type UpdateDecision =
	| { kind: 'write'; baseline: Baseline }
	| { kind: 'refuse'; message: string };

/** The log with this bank's falls: on the line the same bank just added, else on one of their own. */
function withFalls(log: GrowthLogLine[], frozen: Baseline, measured: Measure): GrowthLogLine[] {
	const added = log.length > frozen.growth_log.length ? log.at(-1) : undefined;
	const raised = added?.raised ?? { unowned: {}, probe_reds: {} };
	const lowered = loweredBy(frozen, measured, raised);
	if (!namesSomething(lowered)) return log;
	return [...frozen.growth_log, { ...(added ?? { growth: [], raised }), lowered }];
}

/**
 * THE WRITER'S DECISION — pure, so the gate proves it on its OUTCOMES
 * (constructed reads and measures), never on the spelling of the block that
 * makes it.
 */
export function updateDecision(
	read: BaselineRead,
	measured: Measure,
	flags: { allowRegression: boolean; reason: string | null },
): UpdateDecision {
	if (read.kind === 'unparseable') {
		return {
			kind: 'refuse',
			message: `REFUSING: ${BASELINE_PATH} cannot be read (${read.error}). Resolve the conflict in the file (or restore it from git); running the writer on an unreadable baseline would compare against nothing and bank everything.`,
		};
	}
	if (measured.summary.scanned_files < SCANNED_FILE_FLOOR) {
		return {
			kind: 'refuse',
			message: `REFUSING: the census scanned ${measured.summary.scanned_files} files (floor ${SCANNED_FILE_FLOOR}).`,
		};
	}
	const frozen = read.kind === 'ok' ? read.baseline : EMPTY_BASELINE;
	const lines = drift(frozen, measured);
	const zero = lines.filter(
		(line) =>
			line.startsWith('ZERO') ||
			line.startsWith('EXEMPTION') ||
			line.startsWith('REASON') ||
			line.startsWith('LEDGER'),
	);
	if (zero.length > 0) {
		return {
			kind: 'refuse',
			message:
				`REFUSING — no flag absorbs these:\n${zero.join('\n')}\n\n` +
				'A LEDGER / REASON line: restore the artifact from git (the writer would copy the raise forward). ' +
				'Own the registration through a lifecycle scope (client/dedalo/core/common/js/lifecycle.js), ' +
				'or, if it truly lives as long as the page, reason it in PAGE_LIFETIME ' +
				'(scripts/lib/client_lifecycle_census.ts). A stale PAGE_LIFETIME entry is deleted, not banked.' +
				'',
		};
	}
	const growth = lines.filter((line) => line.startsWith('GROWTH'));
	let growthLog = frozen.growth_log;
	let birth = frozen.birth;
	if (growth.length > 0) {
		if (!flags.allowRegression) {
			return {
				kind: 'refuse',
				message: `REFUSING to absorb growth:\n${growth.join('\n')}\n\nOwn the new registration through a lifecycle scope, or re-run with --allow-regression --reason "<why, one sentence>".`,
			};
		}
		const problem = thinReasonProblem(flags.reason, REASON_MIN_WORDS);
		if (problem !== null) {
			return {
				kind: 'refuse',
				message: `REFUSING: --allow-regression needs --reason "<why>" the shared validator accepts: ${problem}.`,
			};
		}
		const reason = (flags.reason as string).trim();
		if (read.kind === 'absent') {
			// the census is (re-)born: its maps are the birth, the ledger starts empty.
			// The gate reds until BIRTH_SHA256 pins this digest (a reviewed change).
			birth = { reason, unowned: measured.summary.unowned, probe_reds: measured.probeReds };
		} else {
			growthLog = [...growthLog, { reason, growth, raised: raisedBy(frozen, measured) }];
		}
	}
	if (read.kind === 'ok') growthLog = withFalls(growthLog, frozen, measured);
	return { kind: 'write', baseline: build(measured, birth, growthLog) };
}

/** The bytes Biome prints for this JSON (one spelling of the artifact, whoever wrote it last). */
function formatJson(text: string): string {
	const result = Bun.spawnSync(['bunx', 'biome', 'format', '--stdin-file-path=baseline.json'], {
		cwd: REPO_ROOT,
		stdin: Buffer.from(text, 'utf8'),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (result.exitCode !== 0) {
		throw new Error(
			`client_lifecycle_baseline: biome could not format the artifact (${result.stderr.toString().trim()}). Nothing was written.`,
		);
	}
	return result.stdout.toString();
}

if (import.meta.main) {
	const argv = Bun.argv.slice(2);
	const args = new Set(argv);
	const target = readFlagValue(argv, '--baseline');
	const path =
		target === null
			? join(REPO_ROOT, BASELINE_PATH)
			: isAbsolute(target)
				? target
				: join(REPO_ROOT, target);
	const measured = await measure();
	const read = readBaselineAt(path);
	const frozen = read.kind === 'ok' ? read.baseline : null;
	if (wantsCheckJson(Bun.argv)) process.exit(emitRatchetCheck(checkVerdict(frozen, measured)));
	if (args.has('--check')) {
		const lines =
			read.kind === 'unparseable'
				? [`UNPARSEABLE ${path}: ${read.error}`]
				: drift(frozen, measured);
		if (lines.length === 0) {
			console.log('client lifecycle census: no drift.');
			process.exit(0);
		}
		for (const line of lines) console.log(line);
		process.exit(1);
	}
	const decision = updateDecision(read, measured, {
		allowRegression: args.has('--allow-regression'),
		reason: readReasonArg(argv),
	});
	if (decision.kind === 'refuse') {
		console.error(decision.message);
		process.exit(1);
	}
	writeFileSync(path, formatJson(`${JSON.stringify(decision.baseline, null, '\t')}\n`), 'utf8');
	console.log(`wrote ${target ?? BASELINE_PATH}`);
	const digest = birthDigest(decision.baseline.birth);
	if (digest !== BIRTH_SHA256) {
		console.log(
			`the artifact's birth digest is ${digest}; BIRTH_SHA256 pins ${BIRTH_SHA256} — a deliberate re-birth pins the new digest in this file`,
		);
	}
}

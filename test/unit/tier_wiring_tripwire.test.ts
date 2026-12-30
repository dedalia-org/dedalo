/**
 * TIER WIRING — every gate the repo owns is REACHED by a workflow that EXECUTES.
 *
 * P0-1 residual of the 2026-08-26 deep audit (GATE-02, GATE-03, GATE-14, GATE-15). The
 * three earlier P0-1 gates answer "does the tier script run its array"
 * (tier_execution), "does every test file have a tier" (tier_assignment) and "is every
 * tripwire assigned" (ci_workflow rule 3c). None of them asked the question underneath:
 * is the tier script itself RUN BY ANYTHING? Measured at HEAD before this gate:
 * scripts/ci/client_gate.sh (133 browser suites), `bun run test:update` and
 * `bun run test:update:dev` were invoked ONLY from .github/workflows-selfhosted/ — a
 * directory GitHub does not read on a public repo (ci_workflow rule 5) — and
 * scripts/verify.ts likewise. Wired, green, and never executed on any CI.
 *
 * WHAT IS HELD, each leg DERIVED from the tree with a floor, never a hand list:
 *
 *   A. TOTAL census of scripts/ci/*.sh: each is reached from an EXECUTING chain
 *      (.github/workflows/*.yml or .gitlab-ci.yml → `bash scripts/ci/x.sh`, transitively
 *      through `bash`/`source` lines of the scripts themselves) or sits in the
 *      shrink-only SELF_HOSTED_ONLY map with a reason. A stale row is red.
 *   B. Every `run:` payload of .github/workflows-selfhosted/*.yml — the parked tier — is
 *      DELIVERED by a hosted chain (its tier script reached; its `bun test` paths
 *      claimed by an executing TierSpec; verify.ts's stages twinned) or the workflow
 *      is exempt with a reason. The mirror's steps may not be the only home of anything.
 *   C. scripts/verify.ts's stage names, DERIVED from its `results.push({ name })` and
 *      `runTestFiles('…')` calls, each have a hosted twin that is actually executed.
 *   D. Every package.json `test:*` / `ci:*` script that names a `scripts/*.ts` module is
 *      invoked BY NAME from a reached script or executing workflow, or carries a reason
 *      in the shrink-only LOCAL_ONLY_SCRIPTS map.
 *   E. Every tier root (a script a workflow runs directly) keeps the independent-stage
 *      accumulator, and every job that BUILDS the suite database declares its own
 *      service container.
 *   F. Every job that runs a tier root carries NO step-level `if:` (EXCEPT `if: always()`
 *      on a SHA-pinned artifact upload AFTER the tier step — postTierReportSteps), NO
 *      `continue-on-error:`, and no job-level `if:` EXCEPT the one sanctioned dedupe
 *      condition — a conditioned job is silent on the events it excludes, a tolerated
 *      step is green whatever the tier said; `needs:` no job that is itself
 *      conditioned (a skipped upstream skips the tier, transitively); the step's WHOLE
 *      payload is exactly `bash <root>` — `|| true`, `; true`, a `run: |` block around
 *      it and a `| tee` (no pipefail in the default shell) all swallow the verdict; and
 *      no tier root exits before its accumulator decides. Measured: `if: false` on the
 *      instance job, `continue-on-error: true` and `|| true` on its run step, and a
 *      `needs:` on an `if:`-gated job each left the other legs green.
 *      THE DEDUPE CARVE-OUT (2026-09-26): one sha landing on both LANDING_BRANCHES ran
 *      every tier twice, so a job-level `if:` reading `needs.<job>.outputs.<key>` /
 *      `needs.<job>.result` of an UNCONDITIONED upstream job is allowed — but it is not
 *      trusted by spelling. It is EVALUATED (skipConditionFaults) over every event ×
 *      upstream result × output: true on every non-push event (a PR, a dispatch, a
 *      schedule can never be skipped), true on a push whose upstream said nothing or
 *      `false` (fail-open), and true on a push whose upstream FAILED or was cancelled —
 *      the implicit success() is MODELLED, so a condition without the `!cancelled()`
 *      guard is red: a failed dedupe would skip the tier, and a skipped job passes a
 *      required check. Its grammar is closed — an optional `!cancelled() && ( … )`
 *      around `||`-joined `==`/`!=` comparisons against a quoted literal — so
 *      `always()`, `success()`, a bare `&&`, a negation or a function call is red, not
 *      guessed at. What the upstream probe decides is ci_workflow_tripwire rule 19's
 *      business: it is executed there against stubbed run listings.
 *   G. Every executing workflow that runs a tier root FIRES on the events work lands
 *      through: `pull_request` bare (no paths/branches/types narrowing) and `push` to
 *      exactly LANDING_BRANCHES (`master`, `v7`, `nightly`; held equal both ways so neither the
 *      constant nor the files can drift alone). The GitLab mirror's tier job carries no
 *      `allow_failure`, no `when: manual|never`, rules for merge requests AND the
 *      default branch, and the run line as its whole script item. Measured: every
 *      workflow back to `branches: [master]` — the audit's exact GATE-03(c) — left
 *      legs A–F green; so did `on: workflow_dispatch` alone.
 *   H. Every STAGE line (`bun …`, `bunx …`, `bash scripts/ci/…`) of every reached
 *      script carries its exit status to the verdict: bare under `set -e`, or
 *      `|| x_rc=$?` + a LATER `[ "$x_rc" -eq 0 ] || … tier_status=1`, or a `|| {` block that
 *      raises, or under `set +e` a `V=$?` capture that reaches `exit "$V"`. `|| true`,
 *      `; true`, `|| echo`, a pipe, an `_rc` nobody checks, a `&` nobody waits for, a bare
 *      line in a function called in a condition: red, in any command position (`timeout`,
 *      `env`, `if`). No exemption exists:
 *      the ADVISORY_STAGES row that excused the unit tier was deleted with its raise
 *      restored (2026-10-02). Measured: `bun run test:update || true` in
 *      instance_tier.sh left legs A–F green (leg D credits the invocation, leg E only
 *      asks that tier_status is raised SOMEWHERE).
 *   I. Every `scripts/ci/*.ts` — the directory holds programs; a library belongs in
 *      scripts/lib/ (derived from the directory, never from an `import.meta.main` spelling) — is
 *      invoked BY NAME from a reached script or executing workflow, or carries a reason
 *      in the shrink-only LOCAL_ONLY_CI_MODULES map (ceiling 0, reason > 60 characters,
 *      both asserted); leg H then holds that the line
 *      carries its verdict. Measured 2026-09-30 (PUB-05): deleting db_tier.sh's whole
 *      MariaDB-tier stage (`bun run scripts/ci/mariadb_tier.ts`) left legs A–H,
 *      ci_workflow, tier_execution, tier_assignment and test_timeout all green — a
 *      stage module is not a package.json script, so leg D never saw it.
 *   J. Every tier root that STARTS the suite MariaDB (an explicit start, the MariaDB
 *      stage, or a `bun test` / TierSpec module over a file that acquires it — derived
 *      from mariadb_tier's own set) STOPS it on exit. EXECUTED, not read: the real root
 *      runs with `bun`/`bunx`/`git`/`apt-get`/`mkdir` stubbed to record-and-do-nothing;
 *      its run must end with `suite_mariadb.ts stop`, and a second run SIGTERMed at its
 *      first start must still reach the stop. Measured (C6/C7): deleting the EXIT-trap
 *      stop left every other gate green; a later `trap … EXIT` replaces it silently.
 *      The same runs must leave nothing in the temp directory they were given.
 *   K. In every tier root that runs the MariaDB stage (`bun run scripts/ci/mariadb_tier.ts`)
 *      the stage runs LAST: in the same executed, stubbed run as leg J, the only command
 *      recorded after it is the EXIT trap's `suite_mariadb.ts stop`. Its re-runs (8 set
 *      files, a ~170-file armed no-contact batch) write to the suite Postgres, so a stage
 *      ahead of the unit or parity baseline check moves the database those baselines were
 *      recorded on — the parity verdict could move with no code change. Measured (H1,
 *      round 4): the stage block moved before the DB-backed tripwires left tier_wiring,
 *      tier_execution, tier_assignment, ci_workflow and test_timeout all green.
 *   L. Every red-baseline CHECK a tier root runs (`bun run scripts/<unit|parity>_baseline.ts
 *      --check`) FAILS that root: in the same executed, stubbed run as legs J/K, the check
 *      made to exit 1 turns the root's exit non-zero — and every other recorded command
 *      still runs (the independent-stage accumulator, not an abort). Leg H reads the raise
 *      line; this leg measures the OUTCOME, so a raise spelled into a variable nobody
 *      reads, or an `exit 0` after it, is red too. Mutation (2026-10-02): commenting out
 *      db_tier.sh's unit raise reds this leg.
 *
 *   M. EVERY stage a tier root runs — in each directory it runs it — made to exit 1 turns
 *      the root's exit non-zero (the same executed, stubbed run). Leg H reads the lines and
 *      covers what one run does not execute; this leg measures the outcome, the daemon
 *      packages' background jobs included (RDA-1621, 1763). VERDICTLESS_COMMANDS names the
 *      commands that judge nothing.
 *   N. The parts db.yml splits the DB tier into are the WHOLE tier: its matrix is 1/N … N/N
 *      and `mariadb`, the real script run (stubbed) once per part records every check of the
 *      tier exactly once, a value that is no part is refused, `db` fails unless every part
 *      succeeded, and ci_parts_total.sh reds a file that no part, or two parts, reported.
 *   O. The same for the INSTANCE tier's parts (crawl, phone, rest): the real script, stubbed,
 *      runs in its parts exactly the commands of the whole tier, each once; every stage that
 *      has a verdict also names itself in a `took` line, which is what the parts are added
 *      up against; `instance` fails unless every part succeeded.
 *
 * WHAT IS NOT GATED, and said so rather than pretended: GitHub branch protection is
 * owner-only and unobservable from the repo. The required checks (`ci / hermetic`,
 * `db / db`, `db / instance`) and the periodic `gh api …/branches/<b>/protection`
 * verification are a runbook step in engineering/CI.md, not an assertion here. Nor is
 * GitLab's default branch observable (its rules are held textually), nor a `shell:`
 * override on a step (a single command's status is the step's under any shell).
 *
 * DB-free by construction: file scans plus the import of the two TierSpec modules
 * (the same import tier_assignment_tripwire makes on the hermetic tier).
 */

import { describe, expect, test } from 'bun:test';
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mariadbTierSet, realListing } from '../../scripts/ci/mariadb_tier.ts';
import { ciImageFingerprint } from '../../scripts/lib/ci_image.ts';
import { daemonPackages } from '../../scripts/lib/daemon_stage.ts';
import type { FileCounts } from '../../scripts/lib/parity_census.ts';
import {
	baselineCiImageStamp,
	loadBaseline,
	type RedBaseline,
	stampBaseline,
	type TierSpec,
} from '../../scripts/lib/red_baseline.ts';
import { TEST_TIMEOUT_FLAG } from '../../scripts/lib/test_flags.ts';
import { tierFiles } from '../../scripts/lib/test_order.ts';
import { workflowEvents, type YamlMap } from '../helpers/workflow_yaml.ts';

const ROOT = resolve(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const yaml = (f: string) => f.endsWith('.yml') || f.endsWith('.yaml');

// ─────────────────────────────────────────────────────────────────────────────
// The corpus, as a PURE structure — the real one is read once; the controls below
// mutate copies of it, which is how every leg proves it can see the offender.
// ─────────────────────────────────────────────────────────────────────────────

interface Corpus {
	/** EXECUTING workflow definitions: .github/workflows/*.yml + .gitlab-ci.yml. */
	workflows: Map<string, string>;
	/** TOTAL: every scripts/ci/*.sh, whether or not anything runs it. */
	scripts: Map<string, string>;
}

function realCorpus(): Corpus {
	const workflows = new Map<string, string>();
	for (const f of readdirSync(join(ROOT, '.github', 'workflows'))
		.filter(yaml)
		.sort()) {
		workflows.set(`.github/workflows/${f}`, read(`.github/workflows/${f}`));
	}
	workflows.set('.gitlab-ci.yml', read('.gitlab-ci.yml'));
	const scripts = new Map<string, string>();
	for (const f of readdirSync(join(ROOT, 'scripts', 'ci')).sort()) {
		if (!f.endsWith('.sh')) continue;
		scripts.set(`scripts/ci/${f}`, read(`scripts/ci/${f}`));
	}
	return { workflows, scripts };
}

/** Lines that are CODE: a shell or YAML comment cannot invoke anything. */
function codeLines(text: string): string[] {
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'));
}

const SCRIPT_REF =
	/(?:^|[\s;&|(])(?:bash|source|\.)\s+"?(?:\$REPO_ROOT\/)?(scripts\/ci\/[a-z0-9_]+\.sh)"?/g;

/** The scripts/ci/*.sh a text invokes or sources, on its code lines. */
function scriptRefs(text: string): string[] {
	const found: string[] = [];
	for (const line of codeLines(text)) {
		for (const m of line.matchAll(SCRIPT_REF)) found.push(m[1] as string);
	}
	return found;
}

/**
 * The scripts reached from the executing workflows, transitively. `roots` are the ones a
 * workflow runs DIRECTLY — the tier scripts, held to the accumulator law below.
 */
function reachedScripts(corpus: Corpus): { reached: Set<string>; roots: Set<string> } {
	const roots = new Set<string>();
	for (const text of corpus.workflows.values()) for (const ref of scriptRefs(text)) roots.add(ref);
	const reached = new Set<string>();
	const queue = [...roots];
	while (queue.length > 0) {
		const rel = queue.shift() as string;
		if (reached.has(rel)) continue;
		reached.add(rel);
		const text = corpus.scripts.get(rel);
		if (text === undefined) continue;
		for (const ref of scriptRefs(text)) if (!reached.has(ref)) queue.push(ref);
	}
	return { reached, roots };
}

/** Every code line of every REACHED script plus every executing workflow — the hosted chain's text. */
function hostedChainLines(corpus: Corpus): string[] {
	const { reached } = reachedScripts(corpus);
	const lines: string[] = [];
	for (const text of corpus.workflows.values()) lines.push(...codeLines(text));
	for (const rel of reached) {
		const text = corpus.scripts.get(rel);
		if (text !== undefined) lines.push(...codeLines(text));
	}
	return lines;
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg A — scripts/ci/*.sh, TOTAL, each with an executing home or a reason.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * SHRINK-ONLY. A script here runs only on the private mirror's self-hosted runner, and
 * the reason says why a hosted runner CANNOT run it — not why nobody has wired it yet.
 */
const SELF_HOSTED_ONLY: ReadonlyMap<string, string> = new Map([
	[
		'scripts/ci/link_siblings.sh',
		'Its whole job is materializing the SIBLING trees of the data host (../private → the real private dir, the PHP tree) as symlinks inside the runner checkout. A hosted runner has no sibling to link: the hosted tiers compose their configuration in-process (scripts/ci/hosted_env.sh) precisely so that no such file exists, and ci_workflow_tripwire rule 13 FORBIDS any hosted tier from invoking this script.',
	],
]);

// ─────────────────────────────────────────────────────────────────────────────
// Leg B — the parked tier's run: payloads, each delivered by a hosted chain.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * SHRINK-ONLY. A parked workflow whose steps are not GATES and so have no hosted twin
 * to demand.
 */
// The parked deploy.yml (deploy/deploy.sh over SSH) was its only row; retired
// 2026-10-30 with that channel (update audit 2026-10-29 U-34).
const EXEMPT_SELFHOSTED_WORKFLOWS: ReadonlyMap<string, string> = new Map([]);

/** The `run:` payloads of a workflow: single-line `run: cmd` and `run: |` blocks. */
function runPayloads(text: string): string[] {
	const payloads: string[] = [];
	const lines = text.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		const single = line.match(/^\s*(?:-\s+)?run:\s+(?!\|)(\S.*)$/);
		if (single) {
			payloads.push((single[1] as string).trim());
			continue;
		}
		if (/^\s*(?:-\s+)?run:\s*\|\s*$/.test(line)) {
			const indent = (line.match(/^\s*/) as RegExpMatchArray)[0].length;
			for (let j = i + 1; j < lines.length; j++) {
				const body = lines[j] as string;
				if (body.trim() === '') continue;
				const bodyIndent = (body.match(/^\s*/) as RegExpMatchArray)[0].length;
				if (bodyIndent <= indent) break;
				payloads.push(body.trim());
			}
		}
	}
	return payloads.filter((p) => !p.startsWith('#'));
}

/** The command a payload line runs: its first pipe segment, redirections stripped. */
function commandOf(payload: string): string {
	return (payload.split('|')[0] as string)
		.replace(/\d?>&\d/g, '')
		.replace(/\s+\d?>\S+/g, '')
		.trim();
}

/** Top-level test/ directories that hold at least one test file — what a bare `bun test` runs. */
function testDirectories(): string[] {
	const hasTest = (dir: string): boolean =>
		readdirSync(dir).some((entry) => {
			const path = join(dir, entry);
			return statSync(path).isDirectory() ? hasTest(path) : entry.endsWith('.test.ts');
		});
	return readdirSync(join(ROOT, 'test'))
		.filter((entry) => statSync(join(ROOT, 'test', entry)).isDirectory())
		.filter((entry) => hasTest(join(ROOT, 'test', entry)))
		.map((entry) => `test/${entry}`)
		.sort();
}

/**
 * The directories an EXECUTING TierSpec claims: the `bun run scripts/X.ts` modules the
 * reached scripts invoke, imported for their real `paths` when their source declares a
 * spec — the same binding tier_assignment_tripwire uses.
 */
async function claimedByExecutingSpecs(corpus: Corpus): Promise<Set<string>> {
	return new Set((await specsClaiming(corpus)).keys());
}

/** Each claimed path → the executing TierSpec(s) that claim it (their baselines hold its floors). */
async function specsClaiming(corpus: Corpus): Promise<Map<string, TierSpec[]>> {
	const claimed = new Map<string, TierSpec[]>();
	const modules = new Set<string>();
	for (const line of hostedChainLines(corpus)) {
		for (const m of line.matchAll(/\bbun run (scripts\/[A-Za-z0-9_./-]+\.ts)/g))
			modules.add(m[1] as string);
	}
	for (const module of modules) {
		const source = read(module);
		const names = [...source.matchAll(/^export const ([A-Za-z0-9_]+): TierSpec\b/gm)].map(
			(m) => m[1] as string,
		);
		if (names.length === 0) continue;
		const loaded = (await import(join(ROOT, module))) as Record<string, unknown>;
		for (const name of names) {
			const spec = loaded[name] as TierSpec | undefined;
			if (spec === undefined) continue;
			for (const path of spec.paths) claimed.set(path, [...(claimed.get(path) ?? []), spec]);
		}
	}
	return claimed;
}

// ── Leg B, the VACUITY law (PUB-05, audit 2026-09-26) ────────────────────────────
//
// A path "claimed by an executing TierSpec" was, until this law, DELIVERED by name alone.
// A file under it whose every case SKIPS runs nothing wherever it is delivered, and the
// claim hid that: the MariaDB integration gates skipped green on every runner without
// the installation's socket while the leg reported the parked `bun test` payload as
// delivered. So a claimed file is delivered only when its FROZEN per-file floor (the
// claiming spec's baseline `per_file`, bun's own JUnit counts) shows it ran something.
//
// NO TWIN EXCUSES A VACUOUS FILE (review 2026-09-30). The first form let an
// engineering/twin_map.json twin that ran something ADMIT its all-skipped target. But the
// map DERIVES a twin's status from the target: `retired` (the target is gone — it is in no
// claimed path), `frozen-record` (the target survives WITH frozen reds — so it runs), and
// `supplement` (the target survives with no red — which an all-skipped target always
// does). So the only twin that could ever admit was a `supplement`, whose own rule says it
// ADDS coverage and does not replace the target: one `@twin-of` header on any running test
// excused a new all-skipped file with no reason and no ceiling. The admission was a
// spelling excusing vacuity, and it is gone: an idle claimed file is excused ONLY by a
// reasoned, shrink-only VACUOUS_DELIVERY_EXEMPT row.

/** All cases skipped — including 0/0, a file that reports no case at all. */
function allSkipped(counts: FileCounts): boolean {
	return counts.tests === counts.skipped;
}

interface VacuityInput {
	/** On-disk *.test.ts under the claimed paths. */
	files: readonly string[];
	/** The frozen per-file floor of a file, from the baseline of the spec claiming it. */
	floorOf: (file: string) => FileCounts | undefined;
	exempt: ReadonlyMap<string, string>;
}

interface VacuityVerdict {
	/** file → why it is delivered by name but runs nothing. */
	faults: Map<string, string>;
	/** Exempt rows that no longer describe the tree — red both ways. */
	stale: string[];
	checked: number;
}

/** PURE. Every claimed file ran something on its floor of record, or holds an exempt row. */
function vacuousFloors(input: VacuityInput): VacuityVerdict {
	const faults = new Map<string, string>();
	for (const file of input.files) {
		const floor = input.floorOf(file);
		if (floor === undefined) {
			faults.set(
				file,
				`${file}: no per_file floor — nothing proves it runs (record it: the tier's --record-new — for the unit tier IN THE IMAGE, bun run ci:local --docker --record-unit-baseline --new <file>)`,
			);
			continue;
		}
		if (!allSkipped(floor)) continue;
		if (input.exempt.has(file)) continue;
		faults.set(
			file,
			`${file}: every recorded case SKIPS (${floor.tests}/${floor.skipped}) — delivered by name, runs nothing, and no VACUOUS_DELIVERY_EXEMPT row says why`,
		);
	}
	const stale: string[] = [];
	for (const [file, reason] of input.exempt) {
		const floor = input.floorOf(file);
		if (!input.files.includes(file))
			stale.push(`VACUOUS_DELIVERY_EXEMPT names ${file}, which no longer exists — delete the row`);
		else if (floor !== undefined && !allSkipped(floor))
			stale.push(
				`VACUOUS_DELIVERY_EXEMPT names ${file}, which now RUNS (${floor.tests}/${floor.skipped}) — delete the row`,
			);
		if (reason.length < 80)
			stale.push(`VACUOUS_DELIVERY_EXEMPT row ${file}: the reason must say why (>= 80 characters)`);
	}
	return { faults, stale, checked: input.files.length };
}

/**
 * SHRINK-ONLY (ceiling VACUOUS_DELIVERY_CEILING). A claimed file that is all-skipped on
 * the floor of record, and a reason (>= 80 characters) why it may stay delivered-but-idle.
 * A row whose file is gone or now runs is red.
 */
const VACUOUS_DELIVERY_EXEMPT: ReadonlyMap<string, string> = new Map([
	[
		'test/integration/diffusion_publish_e2e.test.ts',
		"Unreachable under suite arming BY CONSTRUCTION: it publishes an INSTALLATION's real diffusion element into that element's own database, which the suite MariaDB does not and must not hold. Its portable halves live in diffusion_publish_native. Owner: retire (closure plan integrator request 10).",
	],
]);

/**
 * The exempt rows' ceiling: the four of day one plus get_widget_data (excused by a twin
 * admission until that admission was removed) made five; the three idle live-PHP
 * differentials retired 2026-11-27 (req-10 / Dec-21: TS-native twins written, files
 * deleted), and one more earlier, leave diffusion_publish_e2e alone. Lower it with every
 * retired row.
 */
const VACUOUS_DELIVERY_CEILING = 1;

/**
 * SHRINK-ONLY — held, not declared: the baselines whose per-file floors leg B still
 * reads WITHOUT a `ci_image.fingerprint` stamp, each with why (> 60 characters). The
 * provenance check (a stamp from another image is red) cannot fail on an unstamped
 * baseline, so each one is named here rather than printed: a NEW unstamped baseline,
 * or one that LOSES its stamp, is red; a row whose baseline is stamped now is stale.
 * Step 1C (the GATE-1 in-image re-record) stamps both and deletes the rows — the
 * ceiling then drops to 0 (review 2026-09-30, S3). unit_baseline.json: stamped and
 * retired 2026-10-23 (first stamped full record, CI image 93116f58…); ceiling 2 → 1.
 */
const UNSTAMPED_BASELINES: ReadonlyMap<string, string> = new Map([
	[
		'engineering/parity_baseline.json',
		'recorded before the CI-image provenance stamp existed; Step 1C re-records it in the image and stamps it',
	],
]);
/** The ceiling on UNSTAMPED_BASELINES: lower it with every retired row, never raise it. */
const UNSTAMPED_CEILING = 1;

/** PURE. Unstamped baselines no row names, rows whose baseline is stamped, short reasons. */
function unstampedFaults(
	unstamped: readonly string[],
	allowed: ReadonlyMap<string, string>,
): string[] {
	const faults: string[] = [];
	for (const path of unstamped)
		if (!allowed.has(path))
			faults.push(
				`${path}: floors read with no ci_image.fingerprint stamp and no UNSTAMPED_BASELINES row — re-record it in the CI image`,
			);
	for (const [path, reason] of allowed) {
		if (!unstamped.includes(path))
			faults.push(
				`UNSTAMPED_BASELINES names ${path}, which is stamped now (or no longer read) — delete the row and lower the ceiling`,
			);
		if (reason.trim().length <= 60)
			faults.push(
				`UNSTAMPED_BASELINES row ${path}: the reason must say why its provenance is unproven (> 60 characters)`,
			);
	}
	return faults;
}

/** Recursive on-disk *.test.ts under a repo-relative directory. */
function testFilesUnder(rel: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(join(ROOT, dir)).sort()) {
			const path = `${dir}/${entry}`;
			if (statSync(join(ROOT, path)).isDirectory()) walk(path);
			else if (entry.endsWith('.test.ts')) out.push(path);
		}
	};
	walk(rel);
	return out;
}

/**
 * PURE. One baseline's provenance, read through THE reader of the stamp the writer writes
 * (red_baseline.ts `baselineCiImageStamp` ↔ `stampBaseline`) — never a key spelled here: this
 * gate once read `image_fingerprint`, a key no writer wrote, so every baseline counted as
 * unstamped and the foreign-image fault below could never fire. `unstamped` when there is
 * no stamp; otherwise a fault unless the stamp is THIS checkout's CI image (floors recorded
 * in another image describe another runner; a malformed stamp is never this image).
 */
function baselineProvenance(
	path: string,
	baseline: RedBaseline,
	fingerprint: string,
): { unstamped: boolean; fault: string | null } {
	const stamp = baselineCiImageStamp(baseline);
	if (stamp === undefined) return { unstamped: true, fault: null };
	if (stamp === fingerprint) return { unstamped: false, fault: null };
	return {
		unstamped: false,
		fault: `${path}: its floors were recorded in CI image ${String(stamp).slice(0, 12)}, not this checkout's ${fingerprint.slice(0, 12)} — re-record in the image`,
	};
}

/**
 * The real vacuity verdict over every claimed path, plus the provenance faults of the
 * baselines it read ({@link baselineProvenance}).
 */
async function realVacuity(corpus: Corpus): Promise<{
	verdict: VacuityVerdict;
	provenance: string[];
	unstamped: string[];
	floorOf: (file: string) => FileCounts | undefined;
}> {
	const specs = await specsClaiming(corpus);
	const baselines = new Map<string, RedBaseline>();
	const provenance: string[] = [];
	const unstamped: string[] = [];
	const fingerprint = ciImageFingerprint(ROOT);
	for (const list of specs.values()) {
		for (const spec of list) {
			if (baselines.has(spec.baselinePath)) continue;
			const baseline = loadBaseline(spec);
			baselines.set(spec.baselinePath, baseline);
			const read = baselineProvenance(spec.baselinePath, baseline, fingerprint);
			if (read.unstamped) unstamped.push(spec.baselinePath);
			if (read.fault !== null) provenance.push(read.fault);
		}
	}
	const floorOf = (file: string): FileCounts | undefined => {
		for (const [path, list] of specs) {
			if (file !== path && !file.startsWith(`${path}/`)) continue;
			for (const spec of list) {
				const floor = baselines.get(spec.baselinePath)?.per_file[file];
				if (floor !== undefined) return floor;
			}
		}
		return undefined;
	};
	// ONE literal root (`test`), sifted per file by the claimed paths: the walk's feed stays
	// readable by census_derivation_tripwire instead of being a runtime list of roots.
	const claimedPaths = [...specs.keys()];
	const files = testFilesUnder('test').filter((file) =>
		claimedPaths.some((path) => file === path || file.startsWith(`${path}/`)),
	);
	return {
		verdict: vacuousFloors({ files, floorOf, exempt: VACUOUS_DELIVERY_EXEMPT }),
		provenance,
		unstamped,
		floorOf,
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg C — verify.ts's stages, derived, each with an executed hosted twin.
// ─────────────────────────────────────────────────────────────────────────────

function verifyStages(): string[] {
	const src = read('scripts/verify.ts');
	const names = new Set<string>();
	for (const m of src.matchAll(/results\.push\(\{\s*name:\s*'([A-Za-z0-9_:]+)'/g))
		names.add(m[1] as string);
	for (const m of src.matchAll(/runTestFiles\('([A-Za-z0-9_:]+)'/g)) names.add(m[1] as string);
	// One stage per daemon package the change touches, named by its directory.
	if (/for \(const pkg of daemonPackages\(\)/.test(src))
		for (const pkg of daemonPackages()) names.add(pkg);
	return [...names].sort();
}

function verifyTripwires(): string[] {
	const block = read('scripts/verify.ts').match(/const TRIPWIRES = \[([\s\S]*?)\];/)?.[1];
	if (!block) throw new Error('scripts/verify.ts: TRIPWIRES array not found');
	return [...block.matchAll(/'(test\/[^']+\.test\.ts)'/g)].map((m) => m[1] as string);
}

/** The union of every `*_TRIPWIRES=(` array declared by a REACHED script. */
function hostedTripwires(corpus: Corpus): Set<string> {
	const union = new Set<string>();
	const { reached } = reachedScripts(corpus);
	for (const rel of reached) {
		const text = corpus.scripts.get(rel);
		if (text === undefined) continue;
		for (const m of text.matchAll(/^[A-Z0-9_]*TRIPWIRES=\(\n([\s\S]*?)\n\)/gm)) {
			for (const line of codeLines(m[1] as string)) {
				if (/^test\/\S+\.test\.ts$/.test(line)) union.add(line);
			}
		}
	}
	return union;
}

interface TwinContext {
	lines: string[];
	claimed: Set<string>;
	corpus: Corpus;
}

const daemonTwin =
	(pkg: string) =>
	({ lines }: TwinContext): string | null => {
		const inline = lines.some((l) => l.includes(pkg) && /\bbun test\b/.test(l));
		const viaFunction =
			lines.some((l) => l.split(/\s+/).slice(0, 2).join(' ') === `daemon_gate ${pkg}`) &&
			lines.some((l) => /\(cd "\$dir" && .*\bbun test\b/.test(l));
		return inline || viaFunction ? null : `no reached script runs \`bun test\` in ${pkg}`;
	};

/** Each verify stage → what a hosted chain must EXECUTE to stand in for it; null = delivered. */
const VERIFY_STAGE_TWINS: Record<string, (ctx: TwinContext) => string | null> = {
	typecheck: ({ lines }) =>
		lines.some(
			(l) => /^bun run --parallel\b.*\btypecheck\b/.test(l) || /^bunx tsc --noEmit/.test(l),
		)
			? null
			: 'no reached script runs `typecheck` (bun run --parallel … typecheck, or bunx tsc --noEmit)',
	lint: ({ lines }) =>
		lines.some(
			(l) => /^bun run --parallel\b.*\blint\b(?!:)/.test(l) || /^bun run lint\b(?!:)/.test(l),
		)
			? null
			: 'no reached script runs `lint`',
	'lint:browser': ({ lines }) =>
		lines.some((l) => /^bun run\b.*\blint:browser\b/.test(l))
			? null
			: 'no reached script runs `lint:browser` — the browser-tree error budget (P1-17) executes nowhere',
	tripwires: ({ corpus }) => {
		const hosted = hostedTripwires(corpus);
		const missing = verifyTripwires().filter((t) => !hosted.has(t));
		return missing.length === 0
			? null
			: `verify.ts TRIPWIRES not in any reached tier's array: ${missing.join(', ')}`;
	},
	neighbours: ({ claimed }) => {
		// verify's neighbour selector picks files under test/; a hosted twin exists iff
		// every test directory is claimed by a TierSpec some reached script RUNS.
		const unclaimed = testDirectories().filter((dir) => !claimed.has(dir));
		return unclaimed.length === 0
			? null
			: `test directories no executing TierSpec claims (verify's neighbours could select files there that run on no CI): ${unclaimed.join(', ')}`;
	},
	'crap:ledger': ({ lines }) =>
		// verify.ts compares the ledger against the merge-base; hermetic.sh fetches
		// the reference itself (base tip on a PR, the push's `before` otherwise) and runs
		// the same `--check --reference` — an empty reference is refused by the script.
		lines.some((l) => /^bun run scripts\/crap_baseline\.ts --check --reference\b/.test(l))
			? null
			: "no reached script runs `scripts/crap_baseline.ts --check --reference` — the ledger's append-only proof against history (P2-18/GATE-22) executes nowhere",
	// verify.ts's daemon stages are the DERIVED packages: hermetic.sh runs each through its
	// daemon_gate() function, whose invocation names the package and whose body carries the
	// `bun test`.
	...Object.fromEntries(daemonPackages().map((pkg) => [pkg, daemonTwin(pkg)])),
};

// ─────────────────────────────────────────────────────────────────────────────
// Leg D — package.json test:*/ci:* scripts naming a scripts/*.ts module.
// ─────────────────────────────────────────────────────────────────────────────

/** SHRINK-ONLY. Developer-desk commands, each with the reason it is NOT a CI gate. */
const LOCAL_ONLY_SCRIPTS: ReadonlyMap<string, string> = new Map([
	[
		'test:baseline',
		'Generates/refreshes the test-baseline artifacts (a campaign tool), it asserts nothing.',
	],
	['test:timings', 'The same generator in timings mode; a measurement, not a gate.'],
	[
		'test:baseline:compare',
		'Compares a candidate run (a shard --junit-dir) to the recorded campaign — an equivalence PROOF a developer runs when changing the runner, at the campaign commit only; its comparator is gated by test_baseline_tripwire.',
	],
	[
		'test:shard',
		'Plans a shard partition for a developer running the suite in parallel; the plan itself is gated by test_shard_partition_tripwire on the hermetic tier.',
	],
	[
		'test:shard:sweep',
		'The shard planner in sweep mode — a developer tool over the same gated planner.',
	],
	[
		'test:client:server',
		'Keeps the client suite server alive for BROWSING a page by hand (scripts/client_test_serve.ts); the suite that asserts is test:client, which the instance tier runs.',
	],
	[
		'ci:local',
		'Runs the hosted tiers on a developer machine, in the CI image, for the pre-push hook; the workflows run the same tier scripts directly, and ci_local_native holds what it does with them.',
	],
	[
		'test:pubhost:init',
		'The Debian provision-init drill creates accounts, runs systemd as PID 1, polkit and a real web/FPM reload, and kill -9s a root process, so it needs a PRIVILEGED container with a writable cgroup2. Every hosted tier job already runs INSIDE the CI image as a `container:` with no Docker daemon and no privilege, and handing a pull request one would give it root on the runner (engineering/CI.md, Local-only drills of the guided install).',
	],
	[
		'test:pubhost:init:el',
		'The EL provision-init drill measures SELinux enforcement (labels, booleans, AVCs, the <If> handler under php.conf) on a Rocky/Alma VM it refuses to run without /etc/dedalo_init_drill_host; no hosted runner has an SELinux kernel and a container cannot enforce SELinux. Its record ratchet (the EL drill record under engineering/) turns every EL-relevant change red until it runs again.',
	],
]);

/**
 * SHRINK-ONLY. Test files whose Docker-only cases run in NO CI job, each with the reason. Every
 * tier runs inside the CI image, which has no Docker: there such a case skips, green (RDA-1580).
 * One that is not here runs in ci.yml's docker_stack job, where a skip is red.
 */
const DOCKER_CASES_LOCAL_ONLY: ReadonlyMap<string, string> = new Map([
	[
		'test/unit/install_host_ip_claims_native.test.ts',
		'Its real nginx and Apache run in the CI image itself (dedalo-ci:local, built by ci:local --docker); the bare runner of docker_stack has no such image, and the rules it measures are also held textually on every tier.',
	],
	[
		'test/unit/install_host_render_tripwire.test.ts',
		'Its Apache case pulls httpd:2.4-alpine by TAG: a CI job runs no image without a digest (ci_workflow_tripwire rule 12), and no stack of ours ships an httpd image to take one from.',
	],
]);

/** Test files with a case that runs only where Docker answers: a `docker` spawn and a `skipIf`. */
function dockerCaseFiles(): string[] {
	return readdirSync(join(ROOT, 'test', 'unit'))
		.filter((name) => name.endsWith('.test.ts'))
		.map((name) => `test/unit/${name}`)
		.filter((rel) => {
			const text = readFileSync(join(ROOT, rel), 'utf8');
			return /\bskipIf\(/.test(text) && /[sS]pawn(?:Sync)?\(\s*\[?\s*'docker'/.test(text);
		})
		.sort();
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg I — executable scripts/ci/*.ts stage modules.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * SHRINK-ONLY — held, not declared: its size may never exceed LOCAL_ONLY_CI_CEILING
 * (lower the ceiling with the row, never raise it), and every row's reason must say why
 * (> 60 characters, the sibling maps' rule). An executable scripts/ci/*.ts no hosted
 * chain runs, with the reason. One row plus a deleted invocation would otherwise
 * re-open exactly the hole this leg closes (review 2026-09-30, mutation I1).
 */
const LOCAL_ONLY_CI_MODULES: ReadonlyMap<string, string> = new Map();
/** The day-one ceiling on LOCAL_ONLY_CI_MODULES: no row. */
const LOCAL_ONLY_CI_CEILING = 0;

/**
 * Every scripts/ci/*.ts — the DIRECTORY is the entry set, never a spelling inside the
 * file. It used to keep only files containing the text `import.meta.main`, so a module
 * run as a program without that guard (a top-level `process.exit(await main())`) was
 * never checked (review 2026-09-30, S3). scripts/ci/ holds programs; a library shared
 * by them belongs in scripts/lib/, where this leg does not look.
 */
function ciEntryModules(dir = join(ROOT, 'scripts', 'ci')): string[] {
	return readdirSync(dir)
		.filter((entry) => entry.endsWith('.ts'))
		.sort()
		.map((entry) => `scripts/ci/${entry}`);
}

/** PURE. Every executable CI module no chain line runs (and no row excuses), plus stale rows. */
function ciModuleOrphans(
	modules: readonly string[],
	lines: string[],
	localOnly: ReadonlyMap<string, string>,
): string[] {
	const orphans: string[] = [];
	for (const rel of modules) {
		const run = invokedByName(rel, lines);
		if (run && localOnly.has(rel))
			orphans.push(`${rel}: listed LOCAL_ONLY but a hosted chain runs it — delete the row`);
		if (!run && !localOnly.has(rel))
			orphans.push(
				`${rel}: an executable CI module no hosted chain runs, and no reason given (a library belongs in scripts/lib/)`,
			);
	}
	for (const [rel, reason] of localOnly) {
		if (!modules.includes(rel))
			orphans.push(
				`LOCAL_ONLY_CI_MODULES names ${rel}, which is no longer an executable scripts/ci module — delete the row`,
			);
		if (reason.trim().length <= 60)
			orphans.push(
				`LOCAL_ONLY_CI_MODULES row ${rel}: the reason must say why no hosted chain runs it (> 60 characters)`,
			);
	}
	return orphans;
}

function packageTestScripts(): Map<string, string> {
	const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
	const found = new Map<string, string>();
	for (const [name, command] of Object.entries(pkg.scripts)) {
		if (!/^(?:test|ci):/.test(name)) continue;
		if (!/\bscripts\/[A-Za-z0-9_./-]+\.ts\b/.test(command)) continue;
		found.set(name, command);
	}
	return found;
}

/**
 * An INVOCATION, never a mention: the command must open the line (after optional
 * `KEY=value` prefixes). Unanchored, the tier's own `echo "… (bun run test:update)"`
 * label credited the script after its run line was deleted — measured while
 * mutation-verifying this leg, which is why the anchor is not optional.
 */
function invokedByName(name: string, lines: string[]): boolean {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`^(?:[A-Z0-9_]+=\\S*\\s+)*bun run ${escaped}(?=[\\s"'|&;)]|$)`);
	return lines.some((line) => re.test(line));
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg J — the suite MariaDB a tier starts is STOPPED when the tier exits.
// ─────────────────────────────────────────────────────────────────────────────
//
// A MariaDB gate's first acquisition cold-installs and starts a DETACHED mariadbd (the
// helper's `ensureSuiteMariadb`): nothing but the tier script stops it, through ONE EXIT
// trap. A later `trap … EXIT` REPLACES that trap in bash, silently, and a trap set after
// the first start leaves the window before it unguarded. Measured (mutations C6, C7):
// deleting either EXIT-trap stop left every gate green. So the leg EXECUTES each tier
// root — the real script, with `bun`, `bunx`, `git`, `apt-get` and `mkdir` replaced by a
// stub on PATH that records its argv and cwd and does nothing — and judges the OUTCOME:
//   1. the stubbed run completes (exit 0), so every stage line was walked;
//   2. a root whose run STARTS the suite server (an invocation that starts it, or runs a
//      test file that acquires it — derived from mariadb_tier's own set) must END with
//      `bun run scripts/ci/suite_mariadb.ts stop`: an EXIT trap that a later one replaced
//      ends with something else;
//   3. the same root, SIGTERMed at its FIRST starting invocation, must still run the stop
//      (bash runs the EXIT trap on SIGTERM): a trap set after that line never fires.
// NOT CLOSED HERE, said so: a module that spawns `bun test` over acquirers WITHOUT
// declaring a TierSpec (or naming mariadb_tier / suite_mariadb start) is not classified
// as a starter; SIGKILL runs no trap at all (nothing in bash can).

interface DrillInvocation {
	/** The stubbed command's name (`bun`, `bunx`, `git`, …). */
	command: string;
	cwd: string;
	argv: string[];
}

interface DrillRun {
	code: number;
	invocations: DrillInvocation[];
	/** The run's last output lines (stdout then stderr): a red drill must say WHY it exited. */
	tail: string;
	/** Did the script leave anything in its TMPDIR (which held nothing else)? */
	left: boolean;
}

/** ` — last output: …` for a fault line, so a red drill names its cause instead of only its code. */
const drillTail = (run: DrillRun): string =>
	run.tail === '' ? '' : ` — last output:\n      ${run.tail}`;

const STUBBED_COMMANDS = ['bun', 'bunx', 'git', 'apt-get', 'mkdir'] as const;

/**
 * The stub every STUBBED_COMMANDS name resolves to: record, answer the two reads, do nothing.
 * ONE RECORD = ONE write(2). The instance tier's lanes run concurrently, so three stubs append
 * at once; a record written field by field (one printf per field) interleaved with another
 * lane's and the drill could not find its own kill point — leg J red "(exit -1)" on CI runners,
 * on every Bun. Measured 2026-11-02: 3 writers × 300 records, 95 corrupted field-by-field,
 * 0 composed in a private file and appended by one `cat` (an O_APPEND write is atomic).
 */
const DRILL_STUB = `#!/bin/sh
rec="$DRILL_LOG.rec.$$"
{ printf '%s\\037' "$(basename "$0")" "$PWD"; for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\036'; } > "$rec"
/bin/cat "$rec" >> "$DRILL_LOG"
/bin/rm -f "$rec"
case "$(basename "$0")" in
	bun) [ "$1" = "--version" ] && cat "$DRILL_PIN" ;;
	git) case "$1" in rev-parse|merge-base) echo 0000000000000000000000000000000000000000 ;; esac ;;
esac
if [ -n "\${DRILL_KILL_ON:-}" ] && [ "$*" = "$DRILL_KILL_ON" ] && [ ! -e "$DRILL_LOG.killed" ]; then
	: > "$DRILL_LOG.killed"
	kill -TERM "$DRILL_TARGET_PID"
fi
[ -n "\${DRILL_FAIL_ON:-}" ] && [ "$*" = "$DRILL_FAIL_ON" ] && [ "$PWD" = "\${DRILL_FAIL_IN:-$PWD}" ] && exit 1
exit 0
`;

/**
 * Run one script with every STUBBED_COMMANDS name recording instead of acting. `killOn`
 * (the space-joined argv of one invocation) SIGTERMs the script's own shell at that
 * invocation, once; `failOn` (likewise) makes every such invocation exit 1 (leg L). The
 * script runs from the repo root, as CI runs it.
 */
function drillScript(
	script: string,
	killOn?: string,
	failOn?: string,
	extraEnv: Readonly<Record<string, string>> = {},
): DrillRun {
	const dir = mkdtempSync(join(tmpdir(), 'tier_wiring_trap_'));
	try {
		const bin = join(dir, 'bin');
		const log = join(dir, 'drill.log');
		const tmp = join(dir, 'tmp');
		Bun.spawnSync(['/bin/mkdir', bin, tmp]);
		for (const name of STUBBED_COMMANDS) {
			writeFileSync(join(bin, name), DRILL_STUB);
			chmodSync(join(bin, name), 0o755);
		}
		writeFileSync(log, '');
		const result = Bun.spawnSync(
			// `exec` keeps the PID: the stub's SIGTERM reaches the script's own shell.
			['bash', '-c', 'export DRILL_TARGET_PID=$$; exec bash "$0"', script],
			{
				cwd: ROOT,
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
					TMPDIR: tmp,
					DRILL_LOG: log,
					DRILL_PIN: join(ROOT, '.bun-version'),
					// The drill measures the tier AS THE RUNNER RUNS IT: an exported record-mode
					// key (ci:local --record-unit/parity-baseline) would turn a stage into the
					// WRITER, a shape no runner runs.
					DEDALO_CI_UNIT_RECORD_OUT: '',
					DEDALO_CI_UNIT_RECORD_ALLOW: '0',
					DEDALO_CI_UNIT_RECORD_NEW: '',
					DEDALO_CI_PARITY_RECORD_OUT: '',
					DEDALO_CI_PARITY_RECORD_ALLOW: '0',
					// …and as GitHub's db.yml runs it (bins and lanes unset = serial): inside
					// ci:local's image the keys are exported (4, 3), which must not move this gate's
					// expectation. Leg J asks for the lanes itself.
					DEDALO_CI_UNIT_BINS: undefined,
					DEDALO_CI_INSTANCE_LANES: undefined,
					// …and whole: GitHub's db.yml takes it in parts, which leg N drills itself.
					DEDALO_CI_DB_PART: undefined,
					DEDALO_CI_DB_RAN_OUT: undefined,
					// (the instance tier's parts: leg O)
					DEDALO_CI_INSTANCE_PART: undefined,
					DEDALO_CI_INSTANCE_RAN_OUT: undefined,
					// …and never into the run's log mount: under ci:local --docker the tiers run AT
					// ONCE and share /ci-out/logs, so a drilled root writing there (instance lanes,
					// hermetic's daemon logs) truncated the REAL tier's live logs — measured
					// 2026-10-31: a 112 KB lane log left sparse, the lane-name file emptied.
					DEDALO_CI_LOG_DIR: undefined,
					...(killOn === undefined ? {} : { DRILL_KILL_ON: killOn }),
					...(failOn === undefined ? {} : { DRILL_FAIL_ON: failOn }),
					...extraEnv,
				},
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		const lastLines = (bytes: Uint8Array | undefined, n: number) =>
			new TextDecoder()
				.decode(bytes ?? new Uint8Array())
				.trimEnd()
				.split('\n')
				.slice(-n);
		const tail = [...lastLines(result.stdout, 6), ...lastLines(result.stderr, 6)]
			.filter((line) => line !== '')
			.join('\n      ');
		const invocations = readFileSync(log, 'utf8')
			.split('\x1e')
			.filter((record) => record !== '')
			.map((record) => {
				const [command, cwd, ...argv] = record.split('\x1f').slice(0, -1);
				return { command: command as string, cwd: cwd as string, argv };
			});
		let left = false;
		try {
			rmdirSync(tmp); // removes only an EMPTY directory
		} catch {
			// swallow:probe ENOTEMPTY is the answer
			left = true;
		}
		return { code: result.exitCode ?? -1, invocations, tail, left };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

interface SplitJob {
	needs?: string[];
	if?: string;
	'continue-on-error'?: unknown;
	env?: Record<string, string>;
	strategy?: { 'fail-fast'?: boolean; matrix?: Record<string, string[]> };
	steps: Array<{
		run?: string;
		env?: Record<string, string>;
		uses?: string;
		if?: string;
		'continue-on-error'?: unknown;
	}>;
}

/**
 * How a verdict job could end green, or not run, over a part that is not green. Leg F judges
 * the jobs that run a tier root; a verdict job runs none. Its condition is a tier's, under
 * `always()`: after a red part (`success()`) or a run cancelled by hand (`!cancelled()`) it
 * would be SKIPPED, which passes a required check.
 */
function verdictJobFaults(job: SplitJob): string[] {
	const condition = job.if ?? '';
	const faults = /^\$\{\{ always\(\) && \(/.test(condition)
		? skipConditionFaults(condition.replace('always()', '!cancelled()'), job.needs ?? [])
		: [`its condition is not \`always() && ( … )\`: ${condition}`];
	for (const holder of [job, ...job.steps])
		if (holder['continue-on-error'] !== undefined) faults.push('continue-on-error');
	for (const step of job.steps)
		if (step.if !== undefined) faults.push(`a step under if: ${step.if}`);
	return faults;
}

/**
 * db.yml's job `<tier>_part` and its parts, once what both split tiers owe is judged:
 * nothing drops a part (`exclude`, a second axis), a red one stops no other, and job
 * `<tier>` is their verdict. It runs after a red part too, so its first step must ask.
 */
function splitTier(tier: 'db' | 'instance'): { split: SplitJob; parts: string[] } {
	const { jobs } = Bun.YAML.parse(read('.github/workflows/db.yml')) as {
		jobs: Record<string, SplitJob>;
	};
	const split = jobs[`${tier}_part`] as SplitJob;
	expect(Object.keys(split.strategy?.matrix ?? {})).toEqual(['part']);
	expect(split.strategy?.['fail-fast']).toBe(false);

	const verdict = jobs[tier] as SplitJob;
	expect(verdict.needs).toEqual(['dedupe', `${tier}_part`]);
	expect(verdictJobFaults(verdict)).toEqual([]);
	// Controls: each way to make it skip, or to pass over a red, is one fault.
	const condition = verdict.if as string;
	const firstStep = (extra: object) => ({
		...verdict,
		steps: verdict.steps.map((step, i) => (i === 0 ? { ...step, ...extra } : step)),
	});
	for (const weakened of [
		{ ...verdict, if: undefined },
		{ ...verdict, if: condition.replace('always() && ', '') },
		{ ...verdict, if: condition.replace('always()', '!cancelled()') },
		{ ...verdict, if: condition.replace("github.event_name != 'push' || ", '') },
		{ ...verdict, 'continue-on-error': true },
		firstStep({ 'continue-on-error': true }),
		firstStep({ if: 'false' }),
	])
		expect(verdictJobFaults(weakened).length, JSON.stringify(weakened)).toBeGreaterThan(0);
	const ask = verdict.steps[0] as SplitJob['steps'][number];
	expect(ask.env).toEqual({ PARTS: `\${{ needs.${tier}_part.result }}` });
	const answer = (result: string) =>
		Bun.spawnSync(['bash', '-e', '-c', ask.run as string], {
			env: { PATH: process.env.PATH ?? '/usr/bin:/bin', PARTS: result },
			stdout: 'ignore',
		}).exitCode;
	expect(answer('success')).toBe(0);
	for (const red of ['failure', 'cancelled', 'skipped', '']) expect(answer(red)).toBe(1);
	expect(verdict.steps.at(-1)?.run).toMatch(
		new RegExp(`^bash scripts/ci_parts_total\\.sh ${tier} \\S+$`),
	);
	return { split, parts: split.strategy?.matrix?.part ?? [] };
}

interface StarterContext {
	/** Test files that acquire the suite MariaDB target (mariadb_tier's derived set). */
	acquirers: readonly string[];
	/** The TierSpec paths a `bun run scripts/X.ts` module declares (null: none). */
	specPaths: (module: string) => readonly string[] | null;
	/** package.json scripts. */
	packageScripts: Readonly<Record<string, string>>;
}

/** Does this `bun` argv START the suite server? PURE given the context. */
function argvStartsSuiteServer(argv: readonly string[], ctx: StarterContext, depth = 0): boolean {
	if (depth > 4) return false;
	const [verb, ...rest] = argv;
	const operands = rest.filter((arg) => !arg.startsWith('-'));
	const covers = (paths: readonly string[]) =>
		ctx.acquirers.some((file) =>
			paths.some((path) => {
				const dir = path.replace(/\/+$/, '');
				return dir === '' || file === dir || file.startsWith(`${dir}/`);
			}),
		);
	if (verb === 'test') return covers(operands.length === 0 ? [''] : operands);
	if (verb !== 'run') return false;
	const [first, second] = operands;
	if (first === undefined) return false;
	if (first.endsWith('.ts')) {
		if (first === 'scripts/ci/suite_mariadb.ts') return second === 'start';
		if (first === 'scripts/ci/mariadb_tier.ts') return true;
		const paths = ctx.specPaths(first);
		return paths !== null && covers(paths);
	}
	// Package script name(s) — `--parallel` may list several.
	return operands.some((name) => {
		const command = ctx.packageScripts[name];
		if (command === undefined) return false;
		return command.split(/&&|\|\||;/).some((part) => {
			const bun = part.trim().match(/^bun\s+(.+)$/);
			return bun !== null && argvStartsSuiteServer((bun[1] as string).split(/\s+/), ctx, depth + 1);
		});
	});
}

const isSuiteStop = (inv: DrillInvocation): boolean =>
	inv.command === 'bun' &&
	inv.argv[0] === 'run' &&
	inv.argv[1] === 'scripts/ci/suite_mariadb.ts' &&
	inv.argv[2] === 'stop';

const leftFault = (rel: string, run: string): string =>
	`${rel}: ${run} leaves something in the temp directory — the EXIT trap must remove what the script made (hosted_env.sh: drop_ci_run_tmp)`;

/** The drill's verdict on one script (both runs). `starters` is empty for a non-starting root. */
function exitTrapFaults(
	rel: string,
	script: string,
	ctx: StarterContext,
	extraEnv: Readonly<Record<string, string>> = {},
): { starters: string[]; faults: string[] } {
	const root = realpathSync(ROOT);
	const starts = (inv: DrillInvocation) =>
		inv.command === 'bun' &&
		(() => {
			try {
				return realpathSync(inv.cwd) === root;
			} catch {
				return false;
			}
		})() &&
		argvStartsSuiteServer(inv.argv, ctx);
	const faults: string[] = [];
	const normal = drillScript(script, undefined, undefined, extraEnv);
	if (normal.code !== 0)
		faults.push(
			`${rel}: the stubbed run exited ${normal.code} — the drill could not walk its stages, so nothing it starts is proven stopped${drillTail(normal)}`,
		);
	if (normal.left) faults.push(leftFault(rel, 'its run'));
	const starters = normal.invocations.filter(starts).map((inv) => inv.argv.join(' '));
	if (starters.length === 0) return { starters, faults };
	const shown = (argv: string) => (argv.length > 100 ? `${argv.slice(0, 100)}…` : argv);
	const last = normal.invocations.at(-1);
	if (last === undefined || !isSuiteStop(last))
		faults.push(
			`${rel}: starts the suite MariaDB (\`bun ${shown(starters[0] as string)}\`) but its run does not END with \`bun run scripts/ci/suite_mariadb.ts stop\` (the last call is \`${last?.command} ${shown(last?.argv.join(' ') ?? '')}\`) — no EXIT trap stops the server, or a later \`trap … EXIT\` REPLACED that stop; chain it instead`,
		);
	const killOn = starters[0] as string;
	const killed = drillScript(script, killOn, undefined, extraEnv);
	const at = killed.invocations.findIndex(
		(inv) => inv.command === 'bun' && inv.argv.join(' ') === killOn,
	);
	if (at === -1 || killed.code === 0)
		faults.push(
			`${rel}: the drill could not terminate the script at \`bun ${shown(killOn)}\` (exit ${killed.code}) — the SIGTERM leg is unproven`,
		);
	else if (!killed.invocations.slice(at + 1).some(isSuiteStop))
		faults.push(
			`${rel}: terminated at its FIRST server start (\`bun ${shown(killOn)}\`), nothing ran \`suite_mariadb.ts stop\` — the EXIT trap is set after that line, or not at all`,
		);
	if (killed.left) faults.push(leftFault(rel, 'a terminated run'));
	return { starters, faults };
}

/** The real context: mariadb_tier's own derived set, the TierSpec modules, package.json. */
async function realStarterContext(): Promise<StarterContext> {
	const { set } = mariadbTierSet(realListing());
	const packageScripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> })
		.scripts;
	const specs = new Map<string, readonly string[] | null>();
	const modules = new Set<string>();
	for (const line of [...CHAIN_LINES, ...Object.values(packageScripts)])
		for (const m of line.matchAll(/\bbun run (scripts\/[A-Za-z0-9_./-]+\.ts)/g))
			modules.add(m[1] as string);
	for (const module of modules) {
		const names = [...read(module).matchAll(/^export const ([A-Za-z0-9_]+): TierSpec\b/gm)].map(
			(m) => m[1] as string,
		);
		if (names.length === 0) {
			specs.set(module, null);
			continue;
		}
		const loaded = (await import(join(ROOT, module))) as Record<string, TierSpec | undefined>;
		specs.set(
			module,
			names.flatMap((name) => loaded[name]?.paths ?? []),
		);
	}
	return {
		acquirers: [...new Set([...set.files, ...set.mustAcquire])],
		specPaths: (module) => specs.get(module) ?? null,
		packageScripts,
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg K — the MariaDB stage runs LAST (nothing measured on the suite Postgres follows it).
// ─────────────────────────────────────────────────────────────────────────────

const isMariadbStage = (inv: DrillInvocation): boolean =>
	inv.command === 'bun' && inv.argv[0] === 'run' && inv.argv[1] === 'scripts/ci/mariadb_tier.ts';

/**
 * PURE over one drilled run. `runs`: the root runs the MariaDB stage. Each command recorded
 * AFTER its first invocation, other than the EXIT trap's suite stop, is one fault.
 */
function stageOrderFaults(
	rel: string,
	invocations: readonly DrillInvocation[],
): { runs: boolean; faults: string[] } {
	const at = invocations.findIndex(isMariadbStage);
	if (at === -1) return { runs: false, faults: [] };
	const faults = invocations
		.slice(at + 1)
		.filter((inv) => !isSuiteStop(inv))
		.map(
			(inv) =>
				`${rel}: \`${inv.command} ${inv.argv.join(' ')}\` runs AFTER the MariaDB stage — its re-runs write to the suite Postgres, so every unit / parity measurement must come first; move the stage to the end`,
		);
	return { runs: true, faults };
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg L — a red-baseline check that fails, fails its tier root (executed, stubbed).
// ─────────────────────────────────────────────────────────────────────────────

const BASELINE_CHECK_MODULES = ['scripts/unit_baseline.ts', 'scripts/parity_baseline.ts'] as const;

const isBaselineCheck = (inv: DrillInvocation): boolean =>
	inv.command === 'bun' &&
	inv.argv[0] === 'run' &&
	(BASELINE_CHECK_MODULES as readonly string[]).includes(inv.argv[1] as string) &&
	inv.argv.includes('--check');

/**
 * Drill `script` once as is, then once per baseline check it runs, with that check exiting
 * 1. `checks`: the space-joined argv of each check found. A fault: the root exits 0 with
 * the check red, or the failed run skipped a command the clean run made (an abort where
 * the accumulator was owed — every later stage silently unmeasured).
 */
function baselineCheckFaults(rel: string, script: string): { checks: string[]; faults: string[] } {
	const clean = drillScript(script);
	const faults: string[] = [];
	if (clean.code !== 0)
		return {
			checks: [],
			faults: [
				`${rel}: the clean stubbed run exited ${clean.code} — leg L cannot measure it${drillTail(clean)}`,
			],
		};
	const shape = (run: DrillRun) =>
		run.invocations.map((inv) => `${inv.command} ${inv.argv.join(' ')}`);
	const checks = [
		...new Set(clean.invocations.filter(isBaselineCheck).map((inv) => inv.argv.join(' '))),
	];
	for (const check of checks) {
		const red = drillScript(script, undefined, check);
		if (red.code === 0)
			faults.push(
				`${rel}: \`bun ${check}\` exited 1 and the root still exited 0 — that check cannot fail its tier (raise the accumulator from its _rc)`,
			);
		else if (JSON.stringify(shape(red)) !== JSON.stringify(shape(clean)))
			faults.push(
				`${rel}: \`bun ${check}\` exited 1 and the root stopped running later stages — a red check must raise the accumulator, not abort the tier`,
			);
	}
	return { checks, faults };
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg M — every stage a tier root runs, made to fail, fails the root (executed, stubbed).
// ─────────────────────────────────────────────────────────────────────────────

/** The commands a root runs that judge nothing, each with the reason its failure may be green. */
const VERDICTLESS_COMMANDS: ReadonlyMap<string, string> = new Map([
	['run scripts/ci/suite_mariadb.ts stop', "the EXIT trap's cleanup, after the verdict (leg J)"],
	['-e', "env_guard.sh's service report: what answers is printed, the gates that need it are red"],
]);
const judgesNothing = (argv: readonly string[]): boolean =>
	argv[0] === '--version' ||
	[...VERDICTLESS_COMMANDS.keys()].some((k) => k === argv[0] || k === argv.join(' '));

/**
 * Drill `script` once as is, then once per command it ran — per directory: the daemon packages
 * run the same `bun test` in their own — with that ONE command exiting 1. A fault: the root
 * still exits 0. `stages`: the commands judged, `<directory under the repo>: <argv>`.
 */
function swallowedStages(rel: string, script: string): { stages: string[]; faults: string[] } {
	const clean = drillScript(script);
	if (clean.code !== 0)
		return {
			stages: [],
			faults: [`${rel}: the clean stubbed run exited ${clean.code}${drillTail(clean)}`],
		};
	const stages = new Map<string, DrillInvocation>();
	for (const inv of clean.invocations) {
		if (!['bun', 'bunx'].includes(inv.command) || judgesNothing(inv.argv)) continue;
		const where = inv.cwd.replace(ROOT, '.');
		stages.set(`${where}: ${inv.command} ${inv.argv.join(' ')}`, inv);
	}
	const faults: string[] = [];
	for (const [stage, { argv, cwd }] of stages)
		if (drillScript(script, undefined, argv.join(' '), { DRILL_FAIL_IN: cwd }).code === 0)
			faults.push(`${rel}: \`${stage}\` exited 1 and the root still exited 0`);
	return { stages: [...stages.keys()], faults };
}

// ─────────────────────────────────────────────────────────────────────────────
// The gate
// ─────────────────────────────────────────────────────────────────────────────

const CORPUS = realCorpus();
const REAL = reachedScripts(CORPUS);
const CHAIN_LINES = hostedChainLines(CORPUS);

describe('tier wiring — every gate is reached by a workflow that executes', () => {
	test('controls: the reachability walk follows bash and source, and ignores comments', () => {
		const corpus: Corpus = {
			workflows: new Map([
				['x.yml', 'jobs:\n  j:\n    steps:\n      - run: bash scripts/ci/a.sh\n'],
			]),
			scripts: new Map([
				['scripts/ci/a.sh', 'source scripts/ci/b.sh\n# bash scripts/ci/e.sh\n'],
				['scripts/ci/b.sh', 'bash scripts/ci/c.sh || rc=$?\n'],
				['scripts/ci/c.sh', 'echo c\n'],
				['scripts/ci/d.sh', 'echo unreferenced\n'],
				['scripts/ci/e.sh', 'echo only in a comment\n'],
			]),
		};
		const { reached, roots } = reachedScripts(corpus);
		expect([...roots]).toEqual(['scripts/ci/a.sh']);
		expect([...reached].sort()).toEqual(['scripts/ci/a.sh', 'scripts/ci/b.sh', 'scripts/ci/c.sh']);
		// The gitlab list-item spelling is a root too.
		const gitlab: Corpus = {
			workflows: new Map([
				['.gitlab-ci.yml', 'hermetic:\n  script:\n    - bash scripts/ci/a.sh\n'],
			]),
			scripts: new Map([['scripts/ci/a.sh', '']]),
		};
		expect([...reachedScripts(gitlab).roots]).toEqual(['scripts/ci/a.sh']);
	});

	test('control: dropping the instance job from db.yml orphans instance_tier.sh AND client_gate.sh', () => {
		const withoutInstance = new Map(CORPUS.workflows);
		withoutInstance.set(
			'.github/workflows/db.yml',
			(withoutInstance.get('.github/workflows/db.yml') as string).replace(
				/^\s*run: bash scripts\/ci\/instance_tier\.sh\s*$/m,
				'',
			),
		);
		const { reached } = reachedScripts({ workflows: withoutInstance, scripts: CORPUS.scripts });
		expect(reached.has('scripts/ci/instance_tier.sh')).toBe(false);
		expect(reached.has('scripts/ci/client_gate.sh')).toBe(false);
		// …and the real corpus reaches both, or the control above proved the wrong thing.
		expect(REAL.reached.has('scripts/ci/instance_tier.sh')).toBe(true);
		expect(REAL.reached.has('scripts/ci/client_gate.sh')).toBe(true);
	});

	// Leg A
	test('A. every scripts/ci/*.sh is reached from an executing workflow or carries a self-hosted-only reason', () => {
		expect(
			CORPUS.scripts.size,
			'the scripts/ci census is smaller than the tree — the walk broke',
		).toBeGreaterThanOrEqual(5);
		expect(
			REAL.roots.size,
			'no executing workflow runs any scripts/ci script',
		).toBeGreaterThanOrEqual(3);
		const orphans = [...CORPUS.scripts.keys()].filter(
			(rel) => !REAL.reached.has(rel) && !SELF_HOSTED_ONLY.has(rel),
		);
		expect(
			orphans,
			'scripts/ci scripts reached from NO executing workflow chain (.github/workflows/*.yml, .gitlab-ci.yml, transitively through bash/source lines). A script only the parked self-hosted tier names runs nowhere: give it an executing home, or — only if a hosted runner CANNOT run it — a reasoned SELF_HOSTED_ONLY row:',
		).toEqual([]);
		for (const [rel, reason] of SELF_HOSTED_ONLY) {
			expect(
				CORPUS.scripts.has(rel),
				`SELF_HOSTED_ONLY names ${rel}, which no longer exists — delete the row`,
			).toBe(true);
			expect(
				REAL.reached.has(rel),
				`SELF_HOSTED_ONLY names ${rel}, but a hosted chain now reaches it — delete the row`,
			).toBe(false);
			expect(reason.length).toBeGreaterThan(40);
		}
	});

	// Leg B
	test('B. every run: payload of the parked self-hosted tier is delivered by a hosted chain (or the workflow is exempt with a reason)', async () => {
		const dir = join(ROOT, '.github', 'workflows-selfhosted');
		const files = readdirSync(dir)
			.filter(yaml)
			.map((f) => `.github/workflows-selfhosted/${f}`);
		expect(
			files.length,
			'the parked tier is empty — ci_workflow_tripwire guards its presence',
		).toBeGreaterThan(0);
		for (const [rel] of EXEMPT_SELFHOSTED_WORKFLOWS) {
			expect(
				files,
				`EXEMPT_SELFHOSTED_WORKFLOWS names ${rel}, which no longer exists — delete the row`,
			).toContain(rel);
		}

		// Control: the payload parser sees both spellings, and strips the tee.
		const parsed = runPayloads(
			'steps:\n  - run: bash scripts/ci/x.sh 2>&1 | tee x.log\n  - name: n\n    run: |\n      echo a\n      bun test --timeout=300000 test/unit\n  - uses: z\n',
		);
		expect(parsed).toEqual([
			'bash scripts/ci/x.sh 2>&1 | tee x.log',
			'echo a',
			'bun test --timeout=300000 test/unit',
		]);
		expect(commandOf(parsed[0] as string)).toBe('bash scripts/ci/x.sh');

		const claimed = await claimedByExecutingSpecs(CORPUS);
		const allTestDirs = testDirectories();
		expect(allTestDirs.length).toBeGreaterThanOrEqual(3);
		const vacuity = await realVacuity(CORPUS);
		const undelivered: string[] = [];
		let payloadsSeen = 0;
		for (const rel of files) {
			if (EXEMPT_SELFHOSTED_WORKFLOWS.has(rel)) continue;
			for (const payload of runPayloads(read(rel))) {
				payloadsSeen++;
				const command = commandOf(payload);
				const script = command.match(/^bash (scripts\/ci\/[a-z0-9_]+\.sh)/)?.[1];
				if (script !== undefined) {
					if (REAL.reached.has(script) || SELF_HOSTED_ONLY.has(script)) continue;
					undelivered.push(`${rel}: ${command} — ${script} is reached by no hosted chain`);
					continue;
				}
				if (/^bun install --frozen-lockfile$/.test(command)) {
					if (CHAIN_LINES.some((l) => l.includes('bun install --frozen-lockfile'))) continue;
					undelivered.push(`${rel}: ${command} — no hosted chain installs`);
					continue;
				}
				if (/^bun run scripts\/verify\.ts\b/.test(command)) {
					const ctx: TwinContext = { lines: CHAIN_LINES, claimed, corpus: CORPUS };
					const broken = verifyStages()
						.map((stage) => {
							const twin = VERIFY_STAGE_TWINS[stage];
							return twin === undefined ? `stage '${stage}' has no twin` : twin(ctx);
						})
						.filter((r): r is string => r !== null);
					if (broken.length === 0) continue;
					undelivered.push(`${rel}: ${command} — ${broken.join('; ')}`);
					continue;
				}
				const bunTest = command.match(/^bun test\b(.*)$/);
				if (bunTest) {
					const paths = (bunTest[1] as string)
						.split(/\s+/)
						.filter((t) => t !== '' && !t.startsWith('-'));
					const wanted = paths.length === 0 ? allTestDirs : paths;
					const unclaimed = wanted.filter((p) => !claimed.has(p));
					if (unclaimed.length > 0)
						undelivered.push(
							`${rel}: ${command} — no executing TierSpec claims ${unclaimed.join(', ')}`,
						);
					// Claimed is not delivered when the file runs nothing (the vacuity law).
					for (const [file, why] of vacuity.verdict.faults) {
						if (wanted.some((p) => file === p || file.startsWith(`${p}/`)))
							undelivered.push(`${rel}: ${command} — ${why}`);
					}
					continue;
				}
				undelivered.push(
					`${rel}: ${command} — unrecognised payload; a parked step this gate cannot classify has no proven twin`,
				);
			}
		}
		expect(
			payloadsSeen,
			'the parked tier has no run: payloads — the parser or the tier changed shape',
		).toBeGreaterThanOrEqual(6);
		expect(
			undelivered,
			'Steps of the parked self-hosted tier that NO executing hosted chain delivers. The private mirror is not wired, so anything only these steps run, runs nowhere:\n  ' +
				undelivered.join('\n  '),
		).toEqual([]);

		// The vacuity law's own honesty on the real tree.
		expect(
			vacuity.verdict.checked,
			'the vacuity law checked too few files — the claimed-path walk changed shape',
		).toBeGreaterThanOrEqual(900);
		expect(vacuity.verdict.stale, vacuity.verdict.stale.join('\n')).toEqual([]);
		// THE LAW BY ITSELF, over every claimed file — not only the paths some parked
		// payload happens to want. The per-payload attribution above is the better
		// message; this is the guarantee: were the parked nightly's bare `bun test` narrowed
		// to explicit paths, or its workflow exempted or removed, a claimed file that runs
		// nothing would otherwise be computed here and dropped silently.
		const vacuousClaimed = [...vacuity.verdict.faults].map(([file, why]) => `${file}: ${why}`);
		expect(
			vacuousClaimed,
			`claimed test files that run nothing (all cases skipped, or none):\n  ${vacuousClaimed.join('\n  ')}`,
		).toEqual([]);
		expect(vacuity.provenance, vacuity.provenance.join('\n')).toEqual([]);
		// Provenance of the floors themselves: an unstamped baseline is NAMED, shrink-only —
		// never a console line (review 2026-09-30, S3: no baseline carried a stamp, so the
		// check above could not fail and nothing said so).
		const unstamped = unstampedFaults(vacuity.unstamped, UNSTAMPED_BASELINES);
		expect(unstamped, unstamped.join('\n')).toEqual([]);
		expect(UNSTAMPED_BASELINES.size).toBe(UNSTAMPED_CEILING);
		// SHRINK-ONLY ceiling.
		expect(VACUOUS_DELIVERY_EXEMPT.size).toBe(VACUOUS_DELIVERY_CEILING);
	});

	test("B. provenance reads the stamp THE WRITER writes: stampBaseline's output in this image is stamped and clean, in another image a fault, unstamped only without one", () => {
		const fingerprint = ciImageFingerprint(ROOT);
		const other = fingerprint.replace(/^./, (c) => (c === '0' ? '1' : '0'));
		const bare: RedBaseline = {
			generated_by: 'g',
			rule: 'r',
			measured: {
				tier_files: 0,
				tier_tests: 0,
				tier_pass: 0,
				tier_skip: 0,
				failing_files: 0,
				failing_tests: 0,
			},
			files: {},
			per_file: {},
		};
		// Through the writer's own bytes, not a hand-built object: a reader on any other key
		// sees the written stamp as absent.
		const written = (fp: string) =>
			JSON.parse(JSON.stringify(stampBaseline(bare, fp))) as RedBaseline;
		expect(baselineProvenance('a.json', written(fingerprint), fingerprint)).toEqual({
			unstamped: false,
			fault: null,
		});
		const foreign = baselineProvenance('a.json', written(other), fingerprint);
		expect(foreign.unstamped).toBe(false);
		expect(foreign.fault).toMatch(
			new RegExp(`^a\\.json: its floors were recorded in CI image ${other.slice(0, 12)}`),
		);
		expect(baselineProvenance('a.json', bare, fingerprint)).toEqual({
			unstamped: true,
			fault: null,
		});
		const malformed = { ...bare, ci_image: 'x' } as unknown as RedBaseline;
		expect(baselineProvenance('a.json', malformed, fingerprint).fault).not.toBeNull();
	});

	test('B. provenance controls: an unstamped baseline without a row is red, a row for a stamped one is stale, a short reason is red', () => {
		const why = 'recorded before the image stamp existed; the in-image re-record stamps it';
		expect(unstampedFaults(['a.json'], new Map())).toEqual([
			expect.stringMatching(/^a\.json: floors read with no ci_image\.fingerprint stamp/),
		]);
		expect(unstampedFaults(['a.json'], new Map([['a.json', why]]))).toEqual([]);
		expect(unstampedFaults([], new Map([['a.json', why]]))).toEqual([
			expect.stringMatching(/^UNSTAMPED_BASELINES names a\.json, which is stamped/),
		]);
		expect(unstampedFaults(['a.json'], new Map([['a.json', 'x']]))).toEqual([
			expect.stringMatching(/^UNSTAMPED_BASELINES row a\.json: the reason/),
		]);
	});

	test('B. vacuity controls: all-skipped (incl. 0/0) is caught, a partial skip is not, only a reasoned row excuses — never a running twin — stale rows are red', () => {
		const floors: Record<string, FileCounts> = {
			'a.test.ts': { tests: 5, skipped: 5, assertions: 0 },
			'b.test.ts': { tests: 5, skipped: 4, assertions: 3 },
			'c.test.ts': { tests: 0, skipped: 0, assertions: 0 },
			'd.test.ts': { tests: 3, skipped: 1, assertions: 2 },
			'f.test.ts': { tests: 2, skipped: 2, assertions: 0 },
		};
		const reason = 'r'.repeat(80);
		const verdict = vacuousFloors({
			files: [...Object.keys(floors), 'unrecorded.test.ts'],
			floorOf: (file) => floors[file],
			exempt: new Map([
				['d.test.ts', reason],
				['f.test.ts', reason],
				['gone.test.ts', reason],
			]),
		});
		expect([...verdict.faults.keys()].sort()).toEqual([
			'a.test.ts',
			'c.test.ts',
			'unrecorded.test.ts',
		]);
		expect(verdict.stale).toEqual([
			expect.stringMatching(/d\.test\.ts, which now RUNS/),
			expect.stringMatching(/gone\.test\.ts, which no longer exists/),
		]);
		// An exempt ALL-skipped file is silent; a short reason is red.
		const exempted = vacuousFloors({
			files: ['a.test.ts'],
			floorOf: (file) => floors[file],
			exempt: new Map([['a.test.ts', 'too short']]),
		});
		expect(exempted.faults.size).toBe(0);
		expect(exempted.stale).toEqual([expect.stringMatching(/a\.test\.ts: the reason must say why/)]);

		// NO TWIN EXCUSES A VACUOUS FILE — held HERE, independent of the real-tree legs above
		// (review 2026-09-30: placed after the real-floor expectations, this control never
		// executed while those were red, and a re-added twin admission went unseen).
		// Real corpus: get_widget_data has twin_map twins (retired 2026-11-27 — the map keeps
		// the target path), and its twins RUN (planted floors, so the verdict does not wait on
		// recorded ones); planted all-skipped with no exempt row, its floor is a fault all the
		// same. The input also carries the twins, so
		// an admission re-added through either channel (reading the map, or an input field)
		// turns this red.
		const twins = (
			JSON.parse(read('engineering/twin_map.json')) as { twins: { file: string; target: string }[] }
		).twins;
		const widget = 'test/parity/get_widget_data_differential.test.ts';
		const widgetTwins = twins.filter((twin) => twin.target === widget).map((twin) => twin.file);
		expect(
			widgetTwins.length,
			'the control needs the target to have twins — the twin map changed shape',
		).toBeGreaterThan(0);
		const running: FileCounts = { tests: 4, skipped: 0, assertions: 9 };
		const idle: FileCounts = { tests: 5, skipped: 5, assertions: 0 };
		const withTwins: VacuityInput & { twins: typeof twins } = {
			files: [widget, ...widgetTwins],
			floorOf: (file) => (file === widget ? idle : running),
			exempt: new Map(),
			twins,
		};
		expect([...vacuousFloors(withTwins).faults.keys()]).toEqual([widget]);
		// Planted: a target whose one twin runs is still a fault.
		expect([
			...vacuousFloors({
				files: ['target.test.ts', 'twin.test.ts'],
				floorOf: (file) => (file === 'target.test.ts' ? idle : running),
				exempt: new Map(),
				twins: [{ file: 'twin.test.ts', target: 'target.test.ts' }],
			} as VacuityInput).faults.keys(),
		]).toEqual(['target.test.ts']);
	});

	// Leg C
	test('C. every scripts/verify.ts stage (derived) has a hosted twin that a reached script executes', async () => {
		const stages = verifyStages();
		expect(
			stages.length,
			'verify.ts stage derivation found too few stages — its results.push grammar changed',
		).toBeGreaterThanOrEqual(5);
		const ctx: TwinContext = {
			lines: CHAIN_LINES,
			claimed: await claimedByExecutingSpecs(CORPUS),
			corpus: CORPUS,
		};
		const problems: string[] = [];
		for (const stage of stages) {
			const twin = VERIFY_STAGE_TWINS[stage];
			if (twin === undefined) {
				problems.push(
					`${stage}: a verify stage with NO hosted twin declared — decide what executes it on CI and add it to VERIFY_STAGE_TWINS`,
				);
				continue;
			}
			const failure = twin(ctx);
			if (failure !== null) problems.push(`${stage}: ${failure}`);
		}
		for (const declared of Object.keys(VERIFY_STAGE_TWINS)) {
			if (!stages.includes(declared))
				problems.push(
					`VERIFY_STAGE_TWINS names '${declared}', which verify.ts no longer reports — delete the row`,
				);
		}
		expect(
			problems,
			'scripts/verify.ts runs on no CI (it is invoked only by the parked tier); every one of its stages must therefore be executed by a hosted twin:\n  ' +
				problems.join('\n  '),
		).toEqual([]);

		// Control: a hermetic.sh without lint:browser is an undelivered stage.
		const neutered = CHAIN_LINES.map((l) => l.replace(/\blint:browser\b/g, ''));
		expect(VERIFY_STAGE_TWINS['lint:browser']?.({ ...ctx, lines: neutered })).not.toBeNull();
		// Control: a tier array missing a verify tripwire is an undelivered stage.
		const scripts = new Map(CORPUS.scripts);
		const first = verifyTripwires()[0] as string;
		for (const [rel, text] of scripts) scripts.set(rel, text.replace(`\t${first}\n`, ''));
		expect(
			VERIFY_STAGE_TWINS.tripwires?.({ ...ctx, corpus: { workflows: CORPUS.workflows, scripts } }),
		).toContain(first);
	});

	// Leg D
	test('D. every package.json test:*/ci:* script naming a scripts/*.ts module is run BY NAME on a hosted chain, or is local-only with a reason', () => {
		const scripts = packageTestScripts();
		expect(
			scripts.size,
			'package.json has no test:*/ci:* scripts naming scripts/*.ts — the derivation is blind',
		).toBeGreaterThanOrEqual(8);
		const delivered: string[] = [];
		const orphans: string[] = [];
		for (const name of scripts.keys()) {
			if (invokedByName(name, CHAIN_LINES)) {
				delivered.push(name);
				if (LOCAL_ONLY_SCRIPTS.has(name))
					orphans.push(`${name}: listed LOCAL_ONLY but a hosted chain runs it — delete the row`);
				continue;
			}
			if (!LOCAL_ONLY_SCRIPTS.has(name))
				orphans.push(`${name} (${scripts.get(name)}): run by no hosted chain and no reason given`);
		}
		for (const name of LOCAL_ONLY_SCRIPTS.keys()) {
			if (!scripts.has(name))
				orphans.push(
					`LOCAL_ONLY_SCRIPTS names '${name}', which package.json no longer defines — delete the row`,
				);
		}
		expect(
			orphans,
			`package.json gates with no executing home:\n  ${orphans.join('\n  ')}`,
		).toEqual([]);
		// The three the audit measured as unrun, now delivered — the floor that makes
		// this leg mean something.
		for (const must of ['test:client', 'test:update', 'test:update:dev', 'test:db:setup']) {
			expect(delivered, `${must} is not run by name on any hosted chain`).toContain(must);
		}
		// Controls: the name match is exact — `test:update` is not credited by
		// `test:update:dev` — and a MENTION (an echo label, a string) is not a run.
		expect(invokedByName('test:update', ['bun run test:update:dev'])).toBe(false);
		expect(invokedByName('test:update', ['bun run test:update || rc=$?'])).toBe(true);
		expect(invokedByName('test:update', ['TMPDIR=/tmp/dd bun run test:update'])).toBe(true);
		expect(invokedByName('test:update', ['echo "== drill (bun run test:update)"'])).toBe(false);
	});

	// Leg I
	test('I. every executable scripts/ci/*.ts is run BY NAME on a hosted chain, or is local-only with a reason', () => {
		const modules = ciEntryModules();
		expect(
			modules.length,
			'no executable scripts/ci/*.ts found — the derivation is blind',
		).toBeGreaterThanOrEqual(3);
		// SHRINK-ONLY, held: the map may not grow past its ceiling.
		expect(
			LOCAL_ONLY_CI_MODULES.size,
			'LOCAL_ONLY_CI_MODULES grew — a stage module must be run by a hosted chain, not excused',
		).toBe(LOCAL_ONLY_CI_CEILING);
		const orphans = ciModuleOrphans(modules, CHAIN_LINES, LOCAL_ONLY_CI_MODULES);
		expect(orphans, `CI stage modules with no executing home:\n  ${orphans.join('\n  ')}`).toEqual(
			[],
		);
		// The PUB-05 stage and its server control are among them (the floor that makes
		// this leg mean something for the finding it was written for).
		expect(modules).toContain('scripts/ci/mariadb_tier.ts');
		expect(modules).toContain('scripts/ci/suite_mariadb.ts');
		// Controls: an invocation, never a mention — a comment or an echo label is not a
		// run, and a trap body (a stop at EXIT) does not credit the module either.
		expect(invokedByName('scripts/ci/x.ts', ['bun run scripts/ci/x.ts || x_rc=$?'])).toBe(true);
		expect(invokedByName('scripts/ci/x.ts', ['echo "bun run scripts/ci/x.ts"'])).toBe(false);
		expect(invokedByName('scripts/ci/x.ts', ["trap 'bun run scripts/ci/x.ts stop' EXIT"])).toBe(
			false,
		);
		expect(invokedByName('scripts/ci/x.ts', ['bun run scripts/ci/x.tsx'])).toBe(false);
		// Control: the entry set is the DIRECTORY, not a spelling. A module that runs as a
		// program without an `import.meta.main` guard (a top-level
		// `process.exit(await main())`) is an entry all the same — found by the text
		// search, it was never checked (review 2026-09-30, S3).
		const entriesDir = mkdtempSync(join(tmpdir(), 'dedalo_ci_entries_'));
		try {
			writeFileSync(join(entriesDir, 'guarded.ts'), 'if (import.meta.main) process.exit(0);\n');
			writeFileSync(join(entriesDir, 'unguarded.ts'), 'process.exit(await main());\n');
			writeFileSync(join(entriesDir, 'notes.md'), 'not a module\n');
			expect(ciEntryModules(entriesDir)).toEqual([
				'scripts/ci/guarded.ts',
				'scripts/ci/unguarded.ts',
			]);
		} finally {
			rmSync(entriesDir, { recursive: true, force: true });
		}
		// Planted: an unrun module is an orphan; a reasoned row for a run module, or for
		// a module that is gone, is stale; a row whose reason does not say why is red
		// even when it excuses a real orphan.
		const planted = ['scripts/ci/a.ts', 'scripts/ci/b.ts'];
		const lines = ['bun run scripts/ci/a.ts || a_rc=$?'];
		const why = 'a reason long enough to say why no hosted chain can run this module';
		expect(ciModuleOrphans(planted, lines, new Map())).toEqual([
			expect.stringMatching(/^scripts\/ci\/b\.ts: an executable CI module no hosted chain runs/),
		]);
		expect(ciModuleOrphans(planted, lines, new Map([['scripts/ci/b.ts', why]]))).toEqual([]);
		expect(
			ciModuleOrphans(
				planted,
				lines,
				new Map([
					['scripts/ci/a.ts', why],
					['scripts/ci/b.ts', why],
					['scripts/ci/gone.ts', why],
				]),
			),
		).toEqual([
			expect.stringMatching(/^scripts\/ci\/a\.ts: listed LOCAL_ONLY but a hosted chain runs it/),
			expect.stringMatching(/names scripts\/ci\/gone\.ts, which is no longer an executable/),
		]);
		expect(ciModuleOrphans(planted, lines, new Map([['scripts/ci/b.ts', 'x']]))).toEqual([
			expect.stringMatching(
				/^LOCAL_ONLY_CI_MODULES row scripts\/ci\/b\.ts: the reason must say why/,
			),
		]);
	});

	// Leg D, the Docker cases
	test('D. every test file with a Docker-only case runs in the docker_stack job, or is local-only with a reason', () => {
		const files = dockerCaseFiles();
		const gate = readFileSync(join(ROOT, 'scripts/docker_stack_gate.sh'), 'utf8');
		const ran = /^TESTS=\(([^)]+)\)$/m.exec(gate)?.[1]?.split(' ') ?? [];
		expect(ran.length).toBeGreaterThanOrEqual(2);
		const declared = [...ran, ...DOCKER_CASES_LOCAL_ONLY.keys()].sort();
		expect(declared, 'a Docker case nobody runs, a row run by the gate, or a stale row').toEqual(
			files,
		);
		for (const [rel, reason] of DOCKER_CASES_LOCAL_ONLY)
			expect(reason.length, rel).toBeGreaterThan(60);
	});

	// Leg J
	test('J. a tier root that starts the suite MariaDB stops it on exit — run to the end, and SIGTERMed at the first start (executed, stubbed)', async () => {
		const ctx = await realStarterContext();
		expect(
			ctx.acquirers.length,
			"mariadb_tier's derived set is too small — the starter classification would be blind",
		).toBeGreaterThanOrEqual(5);
		// Classification controls: an acquirer run, a directory holding one, a bare run, a
		// tier module whose TierSpec claims one and the stage module start; not a stop, not
		// a pure gate. The parity tier IS one since 2026-10-01: widgets_differential
		// acquires (check_config's eager language audit opens pools), so a root that runs
		// it must stop the server on exit like any other.
		const acquirer = ctx.acquirers[0] as string;
		const starts = (argv: string[]) => argvStartsSuiteServer(argv, ctx);
		expect(starts(['test', '--timeout=300000', acquirer])).toBe(true);
		expect(starts(['test', acquirer.split('/').slice(0, 2).join('/')])).toBe(true);
		expect(starts(['test'])).toBe(true);
		expect(starts(['run', 'scripts/unit_baseline.ts', '--check'])).toBe(true);
		expect(starts(['run', 'scripts/ci/mariadb_tier.ts'])).toBe(true);
		expect(starts(['run', 'scripts/ci/suite_mariadb.ts', 'start'])).toBe(true);
		expect(starts(['run', 'scripts/ci/suite_mariadb.ts', 'stop'])).toBe(false);
		expect(starts(['test', 'test/unit/config_env_tripwire.test.ts'])).toBe(false);
		expect(starts(['run', 'scripts/parity_baseline.ts', '--check'])).toBe(true);

		// Planted scripts, drilled for real: each defect is red, the chained form is green.
		const dir = mkdtempSync(join(tmpdir(), 'tier_wiring_trap_plant_'));
		try {
			const stop = "trap 'bun run scripts/ci/suite_mariadb.ts stop >/dev/null 2>&1 || :' EXIT\n";
			const start = 'bun run scripts/ci/suite_mariadb.ts start\n';
			// A pure gate: a NON-starter (the parity tier stopped being one, 2026-10-01).
			const after = 'bun test test/unit/config_env_tripwire.test.ts\n';
			const plant = (name: string, body: string) => {
				const path = join(dir, `${name}.sh`);
				writeFileSync(path, `set -euo pipefail\n${body}`);
				return exitTrapFaults(`plant/${name}.sh`, path, ctx);
			};
			const good = plant('good', stop + start + after);
			expect(good.faults).toEqual([]);
			expect(good.starters).toEqual(['run scripts/ci/suite_mariadb.ts start']);
			expect(
				plant(
					'chained',
					`${stop + start}trap 'echo other; bun run scripts/ci/suite_mariadb.ts stop' EXIT\n${after}`,
				).faults,
			).toEqual([]);
			expect(plant('idle', after)).toEqual({ starters: [], faults: [] });
			expect(plant('no_trap', start + after).faults).toEqual([
				expect.stringMatching(/^plant\/no_trap\.sh: starts the suite MariaDB .* does not END with/),
				expect.stringMatching(/^plant\/no_trap\.sh: terminated at its FIRST server start/),
			]);
			expect(plant('replaced', `${stop + start}trap 'echo other' EXIT\n${after}`).faults).toEqual([
				expect.stringMatching(/^plant\/replaced\.sh: .*a later `trap … EXIT` REPLACED that stop/),
			]);
			expect(plant('late', start + stop + after).faults).toEqual([
				expect.stringMatching(/^plant\/late\.sh: terminated at its FIRST server start/),
			]);
			// Whatever a script makes in the temp directory goes at its exit, terminated or not.
			const make = 'made="$(mktemp -d "$TMPDIR/zz_made_XXXXXX")"\n';
			expect(plant('leaves', make + stop + start + after).faults).toEqual([
				expect.stringMatching(/^plant\/leaves\.sh: its run leaves something/),
				expect.stringMatching(/^plant\/leaves\.sh: a terminated run leaves something/),
			]);
			const sweeps = stop.replace("'bun", `'rm -rf "$made"; bun`);
			expect(plant('sweeps', make + sweeps + start + after).faults).toEqual([]);
			// A starter through an acquiring test file, not only the explicit start.
			expect(plant('by_gate', `bun test ${acquirer}\n`).faults).toHaveLength(2);
			expect(plant('broken', `${stop + start}false\n`).faults).toEqual([
				expect.stringMatching(/^plant\/broken\.sh: the stubbed run exited 1/),
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		// THE REAL ROOTS.
		const starting: string[] = [];
		const faults: string[] = [];
		for (const rel of [...REAL.roots].sort()) {
			const verdict = exitTrapFaults(rel, join(ROOT, rel), ctx);
			faults.push(...verdict.faults);
			if (verdict.starters.length > 0) starting.push(rel);
		}
		expect(
			faults,
			`Tier roots that can leave the suite MariaDB running after they exit:\n  ${faults.join('\n  ')}`,
		).toEqual([]);
		// The floor: the DB tier starts it (its MariaDB stage and unit tier run acquirers).
		expect(starting).toContain('scripts/ci/db_tier.sh');

		// THE INSTANCE TIER'S CONCURRENT LANES (DEDALO_CI_INSTANCE_LANES=3, ci:local
		// --docker): the publication-host lane starts the server in a BACKGROUND subshell
		// while the tier's own shell waits — the SIGTERM reaches that waiting shell, whose
		// EXIT trap must still kill the lanes and end on the stop.
		const lanes = exitTrapFaults(
			'scripts/ci/instance_tier.sh (3 lanes)',
			join(ROOT, 'scripts/ci/instance_tier.sh'),
			ctx,
			{ DEDALO_CI_INSTANCE_LANES: '3' },
		);
		expect(lanes.faults).toEqual([]);
		expect(lanes.starters).toContain('run scripts/ci/suite_mariadb.ts start');
	}, 60_000);

	test('K. the MariaDB stage runs LAST in every root that runs it — after the unit and parity baseline checks (executed, stubbed)', () => {
		const trap = "trap 'bun run scripts/ci/suite_mariadb.ts stop >/dev/null 2>&1 || :' EXIT\n";
		const unit = 'bun run scripts/unit_baseline.ts --check\n';
		const parity = 'bun run scripts/parity_baseline.ts --check\n';
		const stage = 'bun run scripts/ci/mariadb_tier.ts\n';
		const dir = mkdtempSync(join(tmpdir(), 'tier_wiring_order_plant_'));
		try {
			const plant = (name: string, body: string) => {
				const path = join(dir, `${name}.sh`);
				writeFileSync(path, `set -euo pipefail\n${trap}${body}`);
				const run = drillScript(path);
				expect(run.code, `plant/${name}.sh must run to its end`).toBe(0);
				return stageOrderFaults(`plant/${name}.sh`, run.invocations);
			};
			// Last, with the trap's stop after it: green.
			expect(plant('last', unit + parity + stage)).toEqual({ runs: true, faults: [] });
			// Ahead of parity: red, naming the parity check.
			expect(plant('before_parity', unit + stage + parity).faults).toEqual([
				expect.stringMatching(
					/^plant\/before_parity\.sh: `bun run scripts\/parity_baseline\.ts --check` runs AFTER the MariaDB stage/,
				),
			]);
			// Mutation H1's shape — ahead of the unit tier too: one fault per later check.
			expect(plant('h1', stage + unit + parity).faults).toEqual([
				expect.stringMatching(
					/^plant\/h1\.sh: `bun run scripts\/unit_baseline\.ts --check` runs AFTER/,
				),
				expect.stringMatching(
					/^plant\/h1\.sh: `bun run scripts\/parity_baseline\.ts --check` runs AFTER/,
				),
			]);
			// Any later suite measurement, not only the two baselines.
			expect(
				plant('late_test', `${unit + parity + stage}bun test test/unit\n`).faults,
			).toHaveLength(1);
			// A root without the stage is not judged.
			expect(plant('none', unit + parity)).toEqual({ runs: false, faults: [] });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		// THE REAL ROOTS.
		const running: string[] = [];
		const faults: string[] = [];
		for (const rel of [...REAL.roots].sort()) {
			const run = drillScript(join(ROOT, rel));
			const verdict = stageOrderFaults(rel, run.invocations);
			faults.push(...verdict.faults);
			if (!verdict.runs) continue;
			running.push(rel);
			// The finding's two named predecessors, explicitly: both ran, both before it.
			const stageAt = run.invocations.findIndex(isMariadbStage);
			for (const module of ['scripts/unit_baseline.ts', 'scripts/parity_baseline.ts']) {
				const at = run.invocations.findIndex(
					(inv) =>
						inv.command === 'bun' &&
						inv.argv[0] === 'run' &&
						inv.argv[1] === module &&
						inv.argv.includes('--check'),
				);
				expect(at, `${rel}: \`bun run ${module} --check\` is not recorded`).toBeGreaterThanOrEqual(
					0,
				);
				expect(
					at,
					`${rel}: \`bun run ${module} --check\` must precede the MariaDB stage`,
				).toBeLessThan(stageAt);
			}
		}
		expect(
			faults,
			`Tier roots that measure the suite Postgres AFTER the MariaDB stage:\n  ${faults.join('\n  ')}`,
		).toEqual([]);
		// The floor: the DB tier runs the stage (leg I holds that it is run by name).
		expect(running).toContain('scripts/ci/db_tier.sh');
	}, 60_000);

	// Leg L
	test('L. a red-baseline check that exits 1 fails its tier root, and every later stage still runs (executed, stubbed)', () => {
		const trap = "trap 'bun run scripts/ci/suite_mariadb.ts stop >/dev/null 2>&1 || :' EXIT\n";
		const check = 'bun run scripts/unit_baseline.ts --check';
		const later =
			'bun run scripts/parity_baseline.ts --check || parity_rc=$?\n[ "$parity_rc" -eq 0 ] || tier_status=1\n';
		const verdict = '[ "$tier_status" -eq 0 ] || exit 1\n';
		const dir = mkdtempSync(join(tmpdir(), 'tier_wiring_red_plant_'));
		try {
			const plant = (name: string, body: string) => {
				const path = join(dir, `${name}.sh`);
				writeFileSync(
					path,
					`set -euo pipefail\ntier_status=0\nparity_rc=0\nunit_rc=0\n${trap}${body}`,
				);
				return baselineCheckFaults(`plant/${name}.sh`, path);
			};
			// Blocking: green, both checks found.
			const blocking = plant(
				'blocking',
				`${check} || unit_rc=$?\n[ "$unit_rc" -eq 0 ] || tier_status=1\n${later}${verdict}`,
			);
			expect(blocking).toEqual({
				checks: ['run scripts/unit_baseline.ts --check', 'run scripts/parity_baseline.ts --check'],
				faults: [],
			});
			// The retired ADVISORY shape — captured, printed, never raised: red.
			expect(
				plant(
					'advisory',
					`${check} || unit_rc=$?\n[ "$unit_rc" -eq 0 ] || echo "drift — ADVISORY"\n${later}${verdict}`,
				).faults,
			).toEqual([
				expect.stringMatching(
					/^plant\/advisory\.sh: `bun run scripts\/unit_baseline\.ts --check` exited 1 and the root still exited 0/,
				),
			]);
			// Raised into the accumulator, then thrown away by a later `exit 0`: red (leg H
			// reads the raise line and is satisfied; only the outcome catches this).
			expect(
				plant(
					'laundered',
					`${check} || unit_rc=$?\n[ "$unit_rc" -eq 0 ] || tier_status=1\n${later}exit 0\n`,
				).faults,
			).toHaveLength(2);
			// Bare under set -e: the tier fails, but the parity check never runs — an abort.
			expect(plant('abort', `${check}\n${later}${verdict}`).faults).toEqual([
				expect.stringMatching(/^plant\/abort\.sh: .*stopped running later stages/),
			]);
			// A root with no check is not judged.
			expect(plant('none', verdict)).toEqual({ checks: [], faults: [] });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		// THE REAL ROOTS.
		const checked = new Map<string, string[]>();
		const faults: string[] = [];
		for (const rel of [...REAL.roots].sort()) {
			const verdict = baselineCheckFaults(rel, join(ROOT, rel));
			faults.push(...verdict.faults);
			if (verdict.checks.length > 0) checked.set(rel, verdict.checks);
		}
		expect(
			faults,
			`Tier roots whose red-baseline check cannot fail them:\n  ${faults.join('\n  ')}`,
		).toEqual([]);
		// The floor: the DB tier runs BOTH checks (the unit one blocking since 2026-10-02).
		// (unset DEDALO_CI_UNIT_BINS = serial, `--bins=1`; ci:local and GitHub's db.yml shard.)
		expect(checked.get('scripts/ci/db_tier.sh')).toEqual([
			'run scripts/unit_baseline.ts --check --part=1/1 --bins=1',
			'run scripts/parity_baseline.ts --check',
		]);
	}, 120_000);

	// Leg N
	test("N. db.yml's parts are the whole DB tier, each check once, and `db` is their verdict", () => {
		const { split, parts } = splitTier('db');
		const count = parts.length - 1;
		expect(count).toBeGreaterThanOrEqual(1);
		expect(parts).toEqual([
			...Array.from({ length: count }, (_, i) => `${i + 1}/${count}`),
			'mariadb',
		]);
		expect(split.env?.DEDALO_CI_DB_PART).toBe('${{ matrix.part }}');

		// THE REAL SCRIPT, once per part.
		const script = join(ROOT, 'scripts/ci/db_tier.sh');
		const judged = (part: string | undefined) => {
			const run = drillScript(
				script,
				undefined,
				undefined,
				part === undefined ? {} : { DEDALO_CI_DB_PART: part },
			);
			expect(run.code, `part ${part}${drillTail(run)}`).toBe(0);
			const lines = run.invocations.map((inv) => inv.argv.join(' '));
			// The plan is checked in every part, against that part's own count.
			const plan = lines.filter((line) => line.startsWith('run scripts/ci/db_tier_plan_check.ts '));
			expect(plan).toHaveLength(1);
			expect(plan[0]?.split(' ')[2]).toBe(part?.includes('/') ? String(count) : '1');
			return lines.filter((line) =>
				/^run scripts\/(?:unit_baseline|parity_baseline|ci\/mariadb_tier)\.ts/.test(line),
			);
		};
		const rest = ['run scripts/parity_baseline.ts --check', 'run scripts/ci/mariadb_tier.ts'];
		expect(judged(undefined)).toEqual([
			'run scripts/unit_baseline.ts --check --part=1/1 --bins=1',
			...rest,
		]);
		expect(parts.flatMap((part) => judged(part))).toEqual([
			...parts
				.slice(0, -1)
				.map((part) => `run scripts/unit_baseline.ts --check --part=${part} --bins=1`),
			...rest,
		]);
		const typo = drillScript(script, undefined, undefined, { DEDALO_CI_DB_PART: 'mariabd' });
		expect(typo.code).toBe(2);
	}, 120_000);

	// Leg O
	test("O. db.yml's parts are the whole instance tier, each stage once, and `instance` is their verdict", () => {
		const { split, parts } = splitTier('instance');
		expect(split.env?.DEDALO_CI_INSTANCE_PART).toBe('${{ matrix.part }}');
		const rel = 'scripts/ci/instance_tier.sh';
		const script = join(ROOT, rel);
		const dir = mkdtempSync(join(tmpdir(), 'tier_wiring_instance_parts_'));
		try {
			const judged = (part?: string) => {
				const out = join(dir, `ran-${part ?? 'whole'}.txt`);
				const run = drillScript(script, undefined, undefined, {
					DEDALO_CI_INSTANCE_RAN_OUT: out,
					...(part === undefined ? {} : { DEDALO_CI_INSTANCE_PART: part }),
				});
				expect(run.code, `part ${part}${drillTail(run)}`).toBe(0);
				const lines = run.invocations
					.filter((inv) => inv.command === 'bun')
					.map((inv) => inv.argv.join(' '));
				// What comes before the first stage and after the last is every part's own.
				const from = lines.indexOf('run test:db:setup') + 1;
				const to = lines.lastIndexOf('run scripts/ci/suite_mariadb.ts stop');
				expect(from).toBeGreaterThan(0);
				expect(to).toBeGreaterThan(from);
				return {
					commands: lines.slice(from, to),
					stages: readFileSync(out, 'utf8').trimEnd().split('\n'),
				};
			};
			const whole = judged();
			const split3 = parts.map((part) => judged(part));
			expect(split3.flatMap((part) => part.commands).sort()).toEqual([...whole.commands].sort());
			expect(split3.flatMap((part) => part.stages).sort()).toEqual([...whole.stages].sort());
			// Every verdict in the script belongs to a stage that names itself, and all of them
			// ran: a stage added without its `took` would be missing from every list.
			const text = read(rel);
			const lanes = text.slice(
				text.indexOf('lane_browser() {'),
				text.indexOf('# ── RUN THE LANES'),
			);
			const verdicts = [...lanes.matchAll(/\|\| (\w+)_rc=\$\?/g)].map((m) => m[1] as string);
			expect(verdicts.length).toBeGreaterThanOrEqual(14);
			expect(whole.stages).toEqual(verdicts);

			// The real total over the lists the real script left, and one part's list lost.
			rmSync(join(dir, 'ran-whole.txt'));
			const total = () =>
				Bun.spawnSync(['bash', join(ROOT, 'scripts/ci_parts_total.sh'), 'instance', dir], {
					stdout: 'pipe',
					stderr: 'pipe',
				});
			expect(total().exitCode).toBe(0);
			rmSync(join(dir, `ran-${parts[0]}.txt`));
			const lost = total();
			expect(lost.exitCode).toBe(1);
			for (const stage of split3[0]?.stages ?? [])
				expect(lost.stdout.toString()).toContain(`< ${stage}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		// A red stage reds its part; a value that is no part is refused.
		const red = drillScript(script, undefined, 'run test:crawl --port 4400', {
			DEDALO_CI_INSTANCE_PART: 'crawl',
		});
		expect(red.code).toBe(1);
		expect(
			drillScript(script, undefined, undefined, { DEDALO_CI_INSTANCE_PART: 'craw' }).code,
		).toBe(2);
	}, 120_000);

	test('N. ci_parts_total.sh reds a file no part reported, or two did', () => {
		const files = tierFiles(['test/unit', 'test/integration'], ROOT);
		const dir = mkdtempSync(join(tmpdir(), 'tier_wiring_parts_'));
		try {
			const total = (...lists: string[][]) => {
				for (const [i, list] of lists.entries())
					writeFileSync(join(dir, `ran-${i}.txt`), list.map((file) => `${file}\n`).join(''));
				const run = Bun.spawnSync(['bash', join(ROOT, 'scripts/ci_parts_total.sh'), 'db', dir], {
					stdout: 'pipe',
					stderr: 'pipe',
				});
				return { code: run.exitCode, out: run.stdout.toString() };
			};
			const half = Math.floor(files.length / 2);
			const [first, second] = [files.slice(0, half), files.slice(half)];
			expect(total(first, second).code).toBe(0);
			const lost = total(first.slice(1), second);
			expect(lost.code).toBe(1);
			expect(lost.out).toContain(`< ${first[0]}`);
			const twice = total(first, [first[0] as string, ...second]);
			expect(twice.code).toBe(1);
			expect(twice.out).toContain(`> ${first[0]}`);
			expect(total([], []).code).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// Leg M
	test('M. controls: a verdict lost anywhere on its way is reported, per directory', () => {
		const dir = mkdtempSync(join(tmpdir(), 'tier_wiring_lost_plant_'));
		try {
			const faultsOf = (body: string) => {
				const path = join(dir, 'plant.sh');
				writeFileSync(
					path,
					`set -euo pipefail\ntier_status=0\n${body}[ "$tier_status" -eq 0 ] || exit 1\n`,
				);
				return swallowedStages('plant.sh', path).faults;
			};
			const gate = 'gate() { (cd "$1" && bun test); }\n';
			const both = (second: string) =>
				`${gate}gate src & a=$!\ngate test & b=$!\nwait "$a" || tier_status=1\nwait "$b" || ${second}\n`;
			expect(faultsOf(both('tier_status=1'))).toEqual([]);
			expect(faultsOf(both('echo RED'))).toEqual([
				'plant.sh: `./test: bun test` exited 1 and the root still exited 0',
			]);
			const lane = 'lane() {\n\tbun run x\n\treturn "$tier_status"\n}\n';
			expect(faultsOf(`${lane}lane\n`)).toEqual([]);
			expect(faultsOf(`${lane}lane || tier_status=1\n`)).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
	for (const rel of [...REAL.roots].sort())
		test(`M. ${rel}: every stage made to fail fails the root (executed, stubbed)`, () => {
			const { stages, faults } = swallowedStages(rel, join(ROOT, rel));
			expect(faults).toEqual([]);
			expect(stages.length, stages.join('\n')).toBeGreaterThanOrEqual(7);
			const daemons = stages.filter(
				(stage) =>
					stage.startsWith('./publication/') && stage.endsWith(`: bun test ${TEST_TIMEOUT_FLAG}`),
			);
			if (rel === 'scripts/ci/hermetic.sh') expect(daemons.length).toBe(daemonPackages().length);
		}, 120_000);

	// Leg E
	test('E. every tier root keeps the independent-stage accumulator, and every suite-building job has its own service', () => {
		expect(REAL.roots.size).toBeGreaterThanOrEqual(3);
		for (const rel of REAL.roots) {
			const text = CORPUS.scripts.get(rel) as string;
			expect(
				text.includes('tier_status=0'),
				`${rel}: no tier_status accumulator — under set -e the first red stage hides every later one`,
			).toBe(true);
			expect(
				/tier_status=1|tier_status=\$\?/.test(text),
				`${rel}: tier_status is never raised`,
			).toBe(true);
			expect(
				/\[ "\$tier_status" -eq 0 \]|exit "?\$tier_status"?/.test(text),
				`${rel}: tier_status never decides the exit`,
			).toBe(true);
		}
		// A job that builds the suite database on a hosted runner needs a Postgres of
		// its own; without a services: block its gates die at connect and the run is
		// noise. Jobs are the `  <id>:` blocks under `jobs:`.
		const suiteBuilders = new Set(
			[...REAL.reached].filter((rel) =>
				/^\s*bun run test:db:setup\b/m.test(CORPUS.scripts.get(rel) ?? ''),
			),
		);
		expect(suiteBuilders).toContain('scripts/ci/instance_tier.sh');
		let jobsChecked = 0;
		for (const [rel, text] of CORPUS.workflows) {
			const jobsAt = text.indexOf('\njobs:');
			if (jobsAt === -1) continue;
			const jobBlocks = text
				.slice(jobsAt)
				.split(/\n(?= {2}[A-Za-z0-9_-]+:\s*$)/m)
				.slice(1);
			for (const block of jobBlocks) {
				const runs = [...block.matchAll(/^\s*run: bash (scripts\/ci\/[a-z0-9_]+\.sh)/gm)].map(
					(m) => m[1] as string,
				);
				if (!runs.some((r) => suiteBuilders.has(r))) continue;
				jobsChecked++;
				expect(
					/^\s*services:/m.test(block),
					`${rel}: the job running ${runs.join(', ')} builds the suite database but declares no services: block`,
				).toBe(true);
			}
		}
		expect(
			jobsChecked,
			'no workflow job runs a suite-building tier — the job splitter is blind',
		).toBeGreaterThanOrEqual(2);
	});

	// Leg F
	test('F. a job that runs a tier root has no if:, no continue-on-error:, needs no conditioned job, and runs EXACTLY `bash <root>` — wired means EXECUTED and BLOCKING', () => {
		// Controls: a job under `if: false` never runs, a step under `continue-on-error`
		// never blocks — both measured GREEN against legs A–E by a reviewer, the GATE-03
		// class (wired, never executed) this gate exists for. And a tier script that
		// exits before its stages runs nothing.
		const conditioned =
			'jobs:\n  db:\n    if: false\n    runs-on: x\n    steps:\n      - run: bash scripts/ci/db_tier.sh\n';
		expect(tierJobFaults('x.yml', conditioned, new Set(['scripts/ci/db_tier.sh']))).toHaveLength(1);
		const tolerated =
			'jobs:\n  db:\n    runs-on: x\n    steps:\n      - run: bash scripts/ci/db_tier.sh\n        continue-on-error: true\n';
		expect(tierJobFaults('x.yml', tolerated, new Set(['scripts/ci/db_tier.sh']))).toHaveLength(1);
		const stepIf =
			"jobs:\n  db:\n    runs-on: x\n    steps:\n      - run: bash scripts/ci/db_tier.sh\n        if: github.event_name == 'schedule'\n";
		expect(tierJobFaults('x.yml', stepIf, new Set(['scripts/ci/db_tier.sh']))).toHaveLength(1);
		// The post-tier report carve-out: `if: always()` on an artifact upload AFTER the tier
		// step passes; before it, with another condition, on a run step, or tolerated, red.
		const upload = (cond: string, extra = '') =>
			`      - name: keep\n        if: ${cond}\n        uses: actions/upload-artifact@${'a'.repeat(40)} # v7\n        with:\n          path: ci-logs\n${extra}`;
		const tierStep = '      - run: bash scripts/ci/db_tier.sh\n';
		const job = (steps: string) => `jobs:\n  db:\n    runs-on: x\n    steps:\n${steps}`;
		const dbRoot = new Set(['scripts/ci/db_tier.sh']);
		expect([...tierJobFaults('x.yml', job(tierStep + upload('always()')), dbRoot)]).toEqual([]);
		for (const steps of [
			upload('always()') + tierStep, // before the tier: it runs first, whatever
			tierStep + upload('success()'),
			tierStep + upload("github.event_name == 'push'"),
			tierStep + upload('always()', '        continue-on-error: true\n'),
			`${tierStep}      - if: always()\n        run: echo not an upload\n`,
			`${tierStep}      - name: keep\n        if: always()\n        uses: actions/upload-artifact@v7\n`, // unpinned
		])
			expect(tierJobFaults('x.yml', job(steps), dbRoot).length, steps).toBeGreaterThan(0);
		const clean =
			'jobs:\n  other:\n    if: false\n    steps:\n      - run: echo not a tier\n  db:\n    runs-on: x\n    steps:\n      - run: bash scripts/ci/db_tier.sh\n';
		expect([...tierJobFaults('x.yml', clean, new Set(['scripts/ci/db_tier.sh']))]).toEqual([]);
		// The dedupe carve-out: the sanctioned condition passes in both spellings, and
		// every way to make it skip more than a verified push is red.
		const dedupe = (condition: string, needs = 'dedupe', upstream = '') =>
			`jobs:\n  dedupe:\n    runs-on: x${upstream}\n    outputs:\n      skip: x\n    steps:\n      - run: echo probe\n  db:\n    needs: ${needs}\n    ${condition}\n    runs-on: x\n    steps:\n      - run: bash scripts/ci/db_tier.sh\n`;
		const tierRoot = new Set(['scripts/ci/db_tier.sh']);
		const sanctioned =
			"if: ${{ !cancelled() && (github.event_name != 'push' || needs.dedupe.result != 'success' || needs.dedupe.outputs.skip != 'true') }}";
		expect([...tierJobFaults('x.yml', dedupe(sanctioned), tierRoot)]).toEqual([]);
		expect([
			...tierJobFaults(
				'x.yml',
				dedupe(
					"if: \"!cancelled() && (github.event_name != 'push' || needs.dedupe.result != 'success' || needs.dedupe.outputs.skip != 'true')\"",
					'[dedupe]',
				),
				tierRoot,
			),
		]).toEqual([]);
		for (const [condition, needs, upstream] of [
			// The implicit success(): a FAILED dedupe skips the tier, and a skip passes a
			// required check — the verifier's S2 shape, the previously sanctioned spelling.
			["if: github.event_name != 'push' || needs.dedupe.outputs.skip != 'true'", 'dedupe', ''],
			// Guarded, but a failed dedupe whose output still says 'true' skips.
			[
				"if: ${{ !cancelled() && (github.event_name != 'push' || needs.dedupe.outputs.skip != 'true') }}",
				'dedupe',
				'',
			],
			[
				"if: ${{ !cancelled() && (needs.dedupe.result != 'success' || needs.dedupe.outputs.skip != 'true') }}",
				'dedupe',
				'',
			], // skips a PR
			[
				"if: ${{ !cancelled() && (github.event_name != 'push' || needs.dedupe.result != 'success' || needs.dedupe.outputs.skip == 'false') }}",
				'dedupe',
				'',
			], // fails closed on an empty output
			["if: needs.dedupe.outputs.skip != 'true'", 'dedupe', ''], // skips a PR
			["if: needs.dedupe.outputs.skip == 'false'", 'dedupe', ''], // fails closed
			["if: github.event_name != 'push' && needs.dedupe.outputs.skip != 'true'", 'dedupe', ''],
			[
				"if: always() && (github.event_name != 'push' || needs.dedupe.outputs.skip != 'true')",
				'dedupe',
				'',
			],
			[
				"if: ${{ success() && (github.event_name != 'push' || needs.dedupe.result != 'success' || needs.dedupe.outputs.skip != 'true') }}",
				'dedupe',
				'',
			],
			["if: github.event_name != 'push' || !needs.dedupe.outputs.skip", 'dedupe', ''],
			["if: github.event_name != 'push' || needs.other.outputs.skip != 'true'", 'dedupe', ''],
			["if: github.event_name != 'push' || needs.other.result != 'success'", 'dedupe', ''],
			["if: github.event_name == 'pull_request'", 'dedupe', ''], // dark on push
			[sanctioned, 'dedupe', '\n    if: false'], // the upstream itself conditioned
		] as const) {
			expect(
				[...tierJobFaults('x.yml', dedupe(condition, needs, upstream), tierRoot)].length,
				`${condition} (upstream${upstream})`,
			).toBeGreaterThan(0);
		}
		// The sanctioned condition is JOB-level only: on the run step it is red.
		expect(
			tierJobFaults(
				'x.yml',
				clean.replace(
					'      - run: bash scripts/ci/db_tier.sh\n',
					`      - run: bash scripts/ci/db_tier.sh\n        ${sanctioned}\n`,
				),
				tierRoot,
			),
		).toHaveLength(1);
		// The run payload is the WHOLE step: `|| true`, `; true`, a tee, a block.
		for (const payload of [
			'bash scripts/ci/db_tier.sh || true',
			'bash scripts/ci/db_tier.sh; true',
			'bash scripts/ci/db_tier.sh 2>&1 | tee db.log',
			'|\n          bash scripts/ci/db_tier.sh\n          true',
			'|\n          echo before\n          bash scripts/ci/db_tier.sh',
		]) {
			const swallowed = clean.replace('bash scripts/ci/db_tier.sh', payload);
			expect(
				[...tierJobFaults('x.yml', swallowed, new Set(['scripts/ci/db_tier.sh']))],
				payload,
			).toHaveLength(1);
		}
		expect(prematureExits('tier_status=0\nexit 0\nbash x || tier_status=1\n')).toHaveLength(1);
		expect(
			prematureExits(
				'tier_status=0\nbash x || { echo RED; tier_status=1; }\n[ "$tier_status" -eq 0 ] || exit 1\n',
			),
		).toEqual([]);

		const faults: string[] = [];
		let tierJobs = 0;
		for (const [rel, text] of CORPUS.workflows) {
			const found = tierJobFaults(rel, text, REAL.roots);
			tierJobs += found.jobsSeen;
			faults.push(...found);
		}
		expect(
			tierJobs,
			'no executing workflow job runs a tier root — the splitter is blind',
		).toBeGreaterThanOrEqual(3);
		expect(
			faults,
			'Tier jobs whose execution is CONDITIONED or whose verdict is TOLERATED. A `jobs.<id>.if` or a step `if:` decides whether the tier runs at all — on the events it excludes the tier is "wired" and silent; a `needs:` on such a job skips the tier with it; `continue-on-error`, a `|| true`, a `; true`, a `| tee` or a `run: |` block around the run line turn a red tier green. None belongs on a gate — the ONE exception is the job-level dedupe condition, and only while it evaluates true on every non-push event and on an unverified push (skipConditionFaults):\n  ' +
				faults.join('\n  '),
		).toEqual([]);
		for (const rel of REAL.roots) {
			expect(
				prematureExits(CORPUS.scripts.get(rel) as string),
				`${rel}: an unconditional exit before the accumulator decides — stages after it run nowhere`,
			).toEqual([]);
		}
	});

	// Leg G
	test('G. every executing workflow that runs a tier root fires on every pull_request and on a push to every landing branch; the GitLab mirror cannot tolerate or skip its tier', () => {
		// Controls — the reviewer's three measured shapes, each red here and green
		// against legs A–F: (T1) push.branches back to [master] alone (the audit's
		// GATE-03(c): "the development branch is dark"); (T2) pull_request narrowed
		// with paths-ignore; (T3) a conditioned upstream job the tier `needs`.
		const good =
			'name: x\non:\n  pull_request:\n  push:\n    branches: [master, v7, nightly]\n  workflow_dispatch:\n\njobs:\n';
		expect(triggerFaults('x.yml', good)).toEqual([]);
		expect(
			triggerFaults('x.yml', good.replace('[master, v7, nightly]', '[master, nightly]')),
		).toHaveLength(1);
		expect(triggerFaults('x.yml', good.replace('nightly]', 'nightly, main]'))).toHaveLength(1);
		expect(
			triggerFaults(
				'x.yml',
				good.replace('pull_request:\n', "pull_request:\n    paths-ignore: ['**']\n"),
			),
		).toHaveLength(1);
		expect(triggerFaults('x.yml', 'name: x\non:\n  workflow_dispatch:\njobs:\n')).toHaveLength(2);
		expect(triggerFaults('x.yml', 'name: x\njobs:\n')).toHaveLength(1);
		// Block-list branches parse the same as the flow list.
		expect(
			triggerFaults(
				'x.yml',
				'on:\n  pull_request:\n  push:\n    branches:\n      - master\n      - v7\n      - nightly\njobs:\n',
			),
		).toEqual([]);
		const gated =
			"jobs:\n  gate:\n    if: github.event_name == 'schedule'\n    runs-on: x\n    steps:\n      - run: echo gate\n  db:\n    needs: gate\n    runs-on: x\n    steps:\n      - run: bash scripts/ci/db_tier.sh\n";
		expect(tierJobFaults('x.yml', gated, new Set(['scripts/ci/db_tier.sh']))).toHaveLength(1);
		const gatedTwice =
			'jobs:\n  gate:\n    if: false\n    steps:\n      - run: echo gate\n  mid:\n    needs: [gate]\n    steps:\n      - run: echo mid\n  db:\n    needs:\n      - mid\n    steps:\n      - run: bash scripts/ci/db_tier.sh\n';
		expect(tierJobFaults('x.yml', gatedTwice, new Set(['scripts/ci/db_tier.sh']))).toHaveLength(1);
		const gitlabGood =
			'hermetic:\n  image: oven/bun:1.4.0\n  rules:\n    - if: $CI_PIPELINE_SOURCE == "merge_request_event"\n    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH\n  script:\n    - bash scripts/ci/hermetic.sh\n';
		const roots = new Set(['scripts/ci/hermetic.sh']);
		expect(gitlabFaults(gitlabGood, roots)).toEqual([]);
		expect(
			gitlabFaults(gitlabGood.replace('  script:', '  allow_failure: true\n  script:'), roots),
		).toHaveLength(1);
		expect(
			gitlabFaults(gitlabGood.replace('  script:', '  when: manual\n  script:'), roots),
		).toHaveLength(1);
		expect(
			gitlabFaults(
				gitlabGood.replace('bash scripts/ci/hermetic.sh', 'bash scripts/ci/hermetic.sh || true'),
				roots,
			),
		).toHaveLength(1);
		expect(
			gitlabFaults(gitlabGood.replace(/ {4}- if: \$CI_COMMIT_BRANCH.*\n/, ''), roots),
		).toHaveLength(1);

		const faults: string[] = [];
		let tierWorkflows = 0;
		for (const [rel, text] of CORPUS.workflows) {
			if (!scriptRefs(text).some((r) => REAL.roots.has(r))) continue;
			tierWorkflows++;
			if (rel === '.gitlab-ci.yml') faults.push(...gitlabFaults(text, REAL.roots));
			else faults.push(...triggerFaults(rel, text));
		}
		expect(tierWorkflows, 'no executing workflow runs a tier root').toBeGreaterThanOrEqual(3);
		expect(
			faults,
			'A tier that does not fire on the event work lands through reports NOTHING (GATE-03). Every workflow running a tier root fires on every `pull_request` (bare) and on `push` to exactly LANDING_BRANCHES; the GitLab mirror runs its tier on merge requests and the default branch, unconditioned and untolerated:\n  ' +
				faults.join('\n  '),
		).toEqual([]);
	});

	// Leg H
	test('H. every stage of every reached script carries its verdict to the tier — a `|| true` is a swallowed gate', () => {
		// Controls: each accepted shape, then each swallowing shape.
		const base = 'set -euo pipefail\ntier_status=0\n';
		const verdict = '[ "$tier_status" -eq 0 ] || exit 1\n';
		const ok = (body: string) => [...stageVerdictFaults('x.sh', base + body + verdict)];
		expect(ok('bun run test:db:setup\n')).toEqual([]);
		expect(
			ok('bun test a || tw_rc=$?\n[ "$tw_rc" -eq 0 ] || { echo RED; tier_status=1; }\n'),
		).toEqual([]);
		expect(ok('bun run x || {\n\ttier_status=$?\n\techo RED\n}\n')).toEqual([]);
		expect(ok('bun run x || tier_status=1\n')).toEqual([]);
		expect(
			ok(
				'bun test a || sb_rc=$?\n[ "$sb_rc" -eq 0 ] || daemon_status=1\n[ "$daemon_status" -eq 0 ] || exit 1\n',
			),
		).toEqual([]);
		expect([
			...stageVerdictFaults(
				'x.sh',
				'set -e\nset +e\nbun run test:client\nRESULT=$?\nset -e\nexit "$RESULT"\n',
			),
		]).toEqual([]);
		expect(ok('bun run test:update || true\n')).toHaveLength(1);
		expect(ok('bun run test:update; true\n')).toHaveLength(1);
		expect(ok('bun run test:update || echo tolerated\n')).toHaveLength(1);
		expect(ok('bun run test:update 2>&1 | tee log\n')).toHaveLength(1);
		expect(ok('bun run test:update || update_rc=$?\n')).toHaveLength(1);
		expect(
			ok('bun run test:update || update_rc=$?\n[ "$update_rc" -eq 0 ] || echo RED\n'),
		).toHaveLength(1);
		expect(ok('bun run x || {\n\techo RED\n}\n')).toHaveLength(1);
		expect(
			stageVerdictFaults('x.sh', 'set -e\nset +e\nbun run test:client\necho done\n'),
		).toHaveLength(1);
		expect(ok('bash scripts/ci/client_gate.sh || true\n')).toHaveLength(1);
		expect(
			ok(
				'bash scripts/ci/client_gate.sh || client_rc=$?\n[ "$client_rc" -eq 0 ] || tier_status=1\n',
			),
		).toEqual([]);
		// RDA-1763: any command position, the background, and a check that judges another value.
		for (const swallowed of [
			'timeout 60 bun run test:update || true\n',
			'env A=1 bun run test:update || true\n',
			'MSG="a b" bun run test:update || true\n',
			'if bun run test:update; then echo ok; fi\n',
			'bun run test:update &\n',
			'bun run test:update &\nx_pid=$!\nx_rc=0; wait "$x_pid" || x_rc=$?\n',
			'bun run x || x_rc=$?\nx_rc=0\n[ "$x_rc" -eq 0 ] || tier_status=1\n',
			'[ "$x_rc" -eq 0 ] || tier_status=1\nbun run x || x_rc=$?\n',
			// RDA-1621: errexit is off in a function called on the left of `||`.
			'lane_a() {\n\tbun run x\n\treturn "$tier_status"\n}\nlane_a || tier_status=1\n',
		])
			expect(ok(swallowed), swallowed).toHaveLength(1);
		for (const carried of [
			'timeout 60 bun run test:update || tier_status=1\n',
			'bun run x &\nx_pid=$!\nx_rc=0; wait "$x_pid" || x_rc=$?\n[ "$x_rc" -eq 0 ] || tier_status=1\n',
			'lane_a() {\n\tbun run x\n\techo done\n}\nlane_a\n',
			'gate() {\n\tif (cd "$1" && bun test) | tee log; then\n\t\treturn 0\n\tfi\n\treturn 1\n}\n',
			'echo "(bun run x)"\n',
		])
			expect(ok(carried), carried).toEqual([]);
		// No exemption: db_tier.sh's unit check without its raise (the old ADVISORY shape)
		// is red like any other swallowed stage; with the raise, green.
		const unitCheck = 'bun run scripts/unit_baseline.ts --check || unit_rc=$?\n';
		expect([
			...stageVerdictFaults('scripts/ci/db_tier.sh', base + unitCheck + verdict),
		]).toHaveLength(1);
		expect([
			...stageVerdictFaults(
				'scripts/ci/db_tier.sh',
				`${base}${unitCheck}[ "$unit_rc" -eq 0 ] || tier_status=1\n${verdict}`,
			),
		]).toEqual([]);

		const faults: string[] = [];
		let stages = 0;
		for (const rel of REAL.reached) {
			const text = CORPUS.scripts.get(rel);
			if (text === undefined) continue;
			const found = stageVerdictFaults(rel, text);
			stages += found.stagesSeen;
			faults.push(...found);
		}
		expect(
			stages,
			'the stage derivation found too few stage lines — its grammar changed',
		).toBeGreaterThanOrEqual(10);
		expect(
			faults,
			'Stages whose exit status never reaches the tier verdict. A stage aborts the script (bare, under set -e) or raises the accumulator; anything else is a gate that runs and cannot fail (GATE-15):\n  ' +
				faults.join('\n  '),
		).toEqual([]);
	});
});

/**
 * The faults of every job block in `text` that runs one of `roots` (any code line of
 * the job naming it): any `if:` (job- or step-level — a step `if:` on the run line
 * conditions the tier just as well), any `continue-on-error:`, a `needs:` on a job
 * that is itself conditioned (its skip skips the tier, green — transitively), and a
 * run payload that is anything but EXACTLY `bash <root>`: `|| true`, `; true`, a
 * `run: |` block around it, a `2>&1 | tee` (GitHub's default shell has no pipefail,
 * so the tee's status IS the step's) all swallow the verdict. `jobsSeen` counts the
 * tier jobs inspected, the leg's floor.
 */
function tierJobFaults(
	rel: string,
	text: string,
	roots: ReadonlySet<string>,
): string[] & { jobsSeen: number } {
	const faults = Object.assign([] as string[], { jobsSeen: 0 });
	const jobsAt = text.search(/^jobs:/m);
	if (jobsAt === -1) return faults;
	const blocks = new Map<string, string>();
	for (const block of text
		.slice(jobsAt)
		.split(/\n(?= {2}[A-Za-z0-9_-]+:\s*$)/m)
		.slice(1)) {
		blocks.set((block.match(/^\s*([A-Za-z0-9_-]+):/) as RegExpMatchArray)[1] as string, block);
	}
	const conditioned = (id: string, seen: Set<string>): string | null => {
		const block = blocks.get(id);
		if (block === undefined) return `needs '${id}', a job this workflow does not define`;
		if (seen.has(id)) return null;
		seen.add(id);
		for (const line of codeLines(block)) {
			if (/^(?:-\s+)?if:/.test(line)) return `needs '${id}', which is conditioned by \`${line}\``;
		}
		for (const up of needsOf(block)) {
			const why = conditioned(up, seen);
			if (why !== null) return why;
		}
		return null;
	};
	for (const [id, block] of blocks) {
		const refs = scriptRefs(block).filter((r) => roots.has(r));
		if (refs.length === 0) continue;
		faults.jobsSeen++;
		const reporting = postTierReportSteps(block, roots);
		let at = 0;
		for (const raw of block.split('\n')) {
			const lineAt = at;
			at += raw.length + 1;
			const line = raw.trim();
			if (line === '' || line.startsWith('#')) continue;
			if (/^(?:-\s+)?if:/.test(line)) {
				// Job-level (4-space key): the dedupe carve-out, EVALUATED. The post-tier
				// report carve-out (postTierReportSteps): `if: always()` on an artifact
				// upload AFTER the tier step. Anywhere else: red.
				if (
					/^(?:-\s+)?if:\s*always\(\)$/.test(line) &&
					reporting.some(([a, b]) => lineAt >= a && lineAt < b)
				)
					continue;
				const why = /^ {4}if:/.test(raw)
					? skipConditionFaults(line.replace(/^if:\s*/, ''), needsOf(block))
					: ['a step-level `if:` conditions the tier'];
				for (const w of why) faults.push(`${rel} job '${id}': conditioned by \`${line}\` — ${w}`);
			}
			if (/^(?:-\s+)?continue-on-error:/.test(line))
				faults.push(`${rel} job '${id}': tolerated by \`${line}\``);
		}
		for (const up of needsOf(block)) {
			const why = conditioned(up, new Set([id]));
			if (why !== null) faults.push(`${rel} job '${id}': ${why}`);
		}
		for (const payload of runPayloadsWhole(block)) {
			const named = [...payload.matchAll(SCRIPT_REF)]
				.map((m) => m[1] as string)
				.filter((r) => roots.has(r));
			if (named.length === 0) continue;
			const root = named[0] as string;
			if (payload !== `bash ${root}`)
				faults.push(
					`${rel} job '${id}': the step running ${root} has payload \`${payload.replace(/\n/g, '⏎')}\` — it must be EXACTLY \`bash ${root}\`, nothing before, after or around it`,
				);
		}
	}
	return faults;
}

/**
 * THE POST-TIER REPORT CARVE-OUT (2026-10-25): the [start, end) offsets, in a job block, of
 * every step that comes AFTER the step running a tier root and is an artifact upload
 * (`uses: actions/upload-artifact@…`) and nothing else — no `run:`, no
 * `continue-on-error:`. Such a step runs after the verdict is decided, so `if: always()`
 * on it cannot condition or tolerate the tier; without it a red tier would lose exactly
 * the logs it kept (hermetic.sh HERMETIC_LOG_DIR). A step BEFORE the tier step, any other
 * condition, or any other kind of step is not carved out.
 */
function postTierReportSteps(block: string, roots: ReadonlySet<string>): [number, number][] {
	const starts = [...block.matchAll(/^ {6}- /gm)].map((m) => m.index as number);
	const steps = starts.map((a, i) => [a, starts[i + 1] ?? block.length] as [number, number]);
	const tierAt = steps.findIndex(([a, b]) =>
		scriptRefs(block.slice(a, b)).some((r) => roots.has(r)),
	);
	if (tierAt === -1) return [];
	return steps.slice(tierAt + 1).filter(([a, b]) => {
		const step = block.slice(a, b);
		return (
			/^ {6}(?:- | {2})uses: actions\/upload-artifact@[0-9a-f]{40}\b/m.test(step) &&
			!/^ {6}(?:- | {2})(?:run|continue-on-error):/m.test(step)
		);
	});
}

/**
 * The dedupe carve-out's judge: the faults of a tier job's job-level `if:` expression,
 * found by EVALUATING it, never by comparing its spelling. The grammar is closed — an
 * optional `!cancelled() && ( … )` status guard around `||`-joined comparisons
 * `<operand> ==|!= '<literal>'`, the operand `github.event_name`,
 * `needs.<a job this one needs>.outputs.<key>` or `needs.<a job this one needs>.result`
 * — and anything outside it is a fault (`always()`, `success()`, a bare `&&`, `!x`, a
 * function call), because a condition this gate cannot evaluate is one it cannot vouch
 * for. String comparison is case-insensitive, as GitHub's is.
 *
 * The status guard is MODELLED, not assumed: without it GitHub applies the implicit
 * `success()`, so a FAILED (or timed-out) upstream SKIPS the tier — and a skipped job
 * reports as passing to a required check, so a runner fault in the dedupe would pass
 * branch protection with no tier executed. That is a fault here. `!cancelled()` lets
 * the tier run whatever the upstream's result; only a cancelled WORKFLOW stops it.
 *
 * Required outcomes, over every upstream result (success, failure, cancelled) and
 * output ('true', 'false', ''): TRUE on every non-push event — a pull request, a
 * dispatch or a schedule can never be skipped; TRUE on a push whose upstream did not
 * conclude success (the probe proved nothing); TRUE on a push whose output is empty or
 * `false` (the probe failed open or found nothing). The ONE admissible skip is a push
 * whose upstream concluded success and said 'true'.
 */
function skipConditionFaults(expression: string, needs: readonly string[]): string[] {
	let body = expression.replace(/\s+#.*$/, '').trim();
	body = body.replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
	body = body.replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim();
	const guard = body.match(/^!\s*cancelled\(\)\s*&&\s*\(([\s\S]*)\)$/);
	const statusGuarded = guard !== null;
	if (guard !== null) body = (guard[1] as string).trim();
	if (/&&|[()]|!(?!=)/.test(body))
		return [
			`\`${body}\` is outside the evaluable grammar (&&, !, parentheses, a function call — the one admitted status guard is \`!cancelled() && ( … )\`)`,
		];
	type Operand = 'event' | 'output' | 'result';
	const terms: Array<{ operand: Operand; op: string; literal: string }> = [];
	for (const term of body.split('||').map((t) => t.trim())) {
		const m = term.match(
			/^(?:github\.event_name|needs\.([A-Za-z0-9_-]+)\.(outputs\.[A-Za-z0-9_-]+|result))\s*(==|!=)\s*'([^']*)'$/,
		);
		if (m === null) return [`the term \`${term}\` is outside the evaluable grammar`];
		if (m[1] !== undefined && !needs.includes(m[1]))
			return [`it reads needs.${m[1]}, a job this one does not need`];
		const operand: Operand = m[1] === undefined ? 'event' : m[2] === 'result' ? 'result' : 'output';
		terms.push({ operand, op: m[3] as string, literal: m[4] as string });
	}
	const evaluate = (event: string, result: string, output: string) => {
		// The implicit success(): an unguarded condition is never reached on a non-success upstream.
		if (!statusGuarded && result !== 'success') return false;
		const value = { event, result, output };
		return terms.some((t) => {
			const equal = value[t.operand].toLowerCase() === t.literal.toLowerCase();
			return t.op === '==' ? equal : !equal;
		});
	};
	const faults: string[] = [];
	const RESULTS = ['success', 'failure', 'cancelled'];
	const OUTPUTS = ['true', 'false', ''];
	for (const event of ['pull_request', 'workflow_dispatch', 'schedule', 'merge_group'])
		for (const result of RESULTS)
			for (const output of OUTPUTS)
				if (!evaluate(event, result, output))
					faults.push(
						`it skips the tier on a ${event} event (upstream ${result}, output '${output}') — only a verified PUSH may be deduplicated`,
					);
	for (const result of RESULTS)
		for (const output of OUTPUTS) {
			if (result === 'success' && output === 'true') continue; // the one admissible skip
			if (!evaluate('push', result, output))
				faults.push(
					result === 'success'
						? `it skips a push whose upstream output is '${output}' — the dedupe must fail OPEN`
						: `it skips a push whose upstream ${result === 'failure' ? 'FAILED' : 'was cancelled'} (output '${output}') — a skipped job reports as passing to a required check, so a broken dedupe must RUN the tiers (guard with \`!cancelled() && ( … )\`, and test the upstream's result)`,
				);
		}
	return faults;
}

/** The job ids a block `needs:` — scalar, flow list or block list. */
function needsOf(block: string): string[] {
	const lines = block.split('\n');
	const at = lines.findIndex((l) => /^\s{4}needs:/.test(l));
	if (at === -1) return [];
	const inline = (lines[at] as string)
		.replace(/^\s*needs:\s*/, '')
		.replace(/\s+#.*$/, '')
		.trim();
	if (inline !== '') return listItems(inline, [inline]);
	const items: string[] = [];
	for (let i = at + 1; i < lines.length; i++) {
		const l = (lines[i] as string).trim();
		if (!l.startsWith('-')) break;
		items.push(...listItems('', [l]));
	}
	return items;
}

/** Every `run:` payload of a block, WHOLE: a single line as-is, a `run: |` block joined by newlines. */
function runPayloadsWhole(block: string): string[] {
	const payloads: string[] = [];
	const lines = block.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		const single = line.match(/^\s*(?:-\s+)?run:\s+(?!\||>)(\S.*)$/);
		if (single) {
			payloads.push((single[1] as string).trim());
			continue;
		}
		if (/^\s*(?:-\s+)?run:\s*[|>][-+]?\s*$/.test(line)) {
			const indent = (line.match(/^\s*/) as RegExpMatchArray)[0].length;
			const body: string[] = [];
			for (let j = i + 1; j < lines.length; j++) {
				const next = lines[j] as string;
				if (next.trim() === '') continue;
				if ((next.match(/^\s*/) as RegExpMatchArray)[0].length <= indent) break;
				body.push(next.trim());
			}
			payloads.push(body.join('\n'));
		}
	}
	return payloads;
}

/**
 * Code lines of a tier script that `exit` UNCONDITIONALLY (the whole line is the exit)
 * before the accumulator's own verdict line — a script that leaves before its stages.
 * A conditional `… || exit 1` is the verdict, not a fault.
 */
function prematureExits(text: string): string[] {
	return codeLines(text).filter((line) => /^exit\b/.test(line) && !/\$tier_status/.test(line));
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg G — the trigger law: a tier fires on every event work lands through.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The branches work LANDS ON. Not derived from git — a checkout on a runner holds one
 * ref — so it is a reasoned constant held EQUAL, both ways, to what the executing tier
 * workflows name: a branch listed here and missing from a tier's `push.branches` is
 * red (the audit's GATE-03(c): "the development branch is dark"), and a branch a tier
 * names that is not here is red too, so the constant cannot drift from the files.
 * `master` is the default branch (merges); `v7` is where development commits land
 * directly (engineering/CI.md, branch protection on BOTH); `nightly` is where a day's
 * internal work is run in full before master receives it (`bun run push:nightly`).
 */
const LANDING_BRANCHES: readonly string[] = ['master', 'v7', 'nightly'];

interface Trigger {
	/** Sub-keys of the event (`branches`, `paths-ignore`, `types`…) → their scalar/list text. */
	keys: Map<string, string[]>;
}

/** `[a, b]` or a `- a` block after `key:` → the items, trimmed of quotes. */
function listItems(inline: string, block: string[]): string[] {
	const flow = inline.match(/^\[(.*)\]$/);
	const raw = flow ? (flow[1] as string).split(',') : block.map((l) => l.replace(/^-\s*/, ''));
	return raw.map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter((s) => s !== '');
}

/** The `on:` block as event → sub-keys, from the PARSED workflow; null when it is absent or unreadable — a fault. */
function parseTriggers(text: string): Map<string, Trigger> | null {
	let events: Map<string, YamlMap>;
	try {
		events = workflowEvents(text);
	} catch {
		return null;
	}
	const items = (value: unknown): string[] =>
		(Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string');
	return new Map(
		[...events].map(([name, config]) => [
			name,
			{ keys: new Map(Object.entries(config).map(([key, value]) => [key, items(value)])) },
		]),
	);
}

/**
 * The faults of a GitHub workflow's `on:` block, for a workflow that runs a tier root:
 * `pull_request` present and BARE (any sub-key — branches, paths-ignore, types… —
 * narrows the events it fires on), `push` present with `branches` EQUAL to
 * LANDING_BRANCHES, and no `paths`/`paths-ignore` on push either.
 */
function triggerFaults(rel: string, text: string): string[] {
	const faults: string[] = [];
	const events = parseTriggers(text);
	if (events === null) return [`${rel}: no \`on:\` block — the workflow fires on nothing`];
	const pr = events.get('pull_request');
	if (pr === undefined) faults.push(`${rel}: no \`pull_request\` trigger`);
	else if (pr.keys.size > 0)
		faults.push(
			`${rel}: \`pull_request\` is narrowed by ${[...pr.keys.keys()].join(', ')} — a tier fires on every PR or it is not a gate`,
		);
	const push = events.get('push');
	if (push === undefined) faults.push(`${rel}: no \`push\` trigger`);
	else {
		const branches = push.keys.get('branches') ?? [];
		for (const b of LANDING_BRANCHES)
			if (!branches.includes(b))
				faults.push(`${rel}: \`push.branches\` does not name ${b} — a push there runs no tier`);
		for (const b of branches)
			if (!LANDING_BRANCHES.includes(b))
				faults.push(
					`${rel}: \`push.branches\` names ${b}, which LANDING_BRANCHES does not — add it there with its reason or drop it here`,
				);
		for (const narrowing of ['paths', 'paths-ignore', 'branches-ignore', 'tags', 'tags-ignore'])
			if (push.keys.has(narrowing)) faults.push(`${rel}: \`push\` is narrowed by ${narrowing}`);
	}
	return faults;
}

/**
 * The faults of the GitLab hermetic mirror: the job that runs a tier root must carry
 * no `allow_failure`, no manual/never `when:`, `rules:` naming both the merge-request
 * source and the default-branch push, and the run line as its whole script item.
 * (GitLab's default branch is not observable from the repo: the rule is held textually.)
 */
function gitlabFaults(text: string, roots: ReadonlySet<string>): string[] {
	const faults: string[] = [];
	const blocks = text.split(/\n(?=[A-Za-z0-9_.-]+:\s*$)/m);
	let seen = 0;
	for (const block of blocks) {
		const refs = scriptRefs(block).filter((r) => roots.has(r));
		if (refs.length === 0) continue;
		seen++;
		const id = (block.match(/^\s*([A-Za-z0-9_.-]+):/) as RegExpMatchArray)[1];
		const lines = codeLines(block);
		if (lines.some((l) => /^allow_failure:/.test(l)))
			faults.push(
				`.gitlab-ci.yml job '${id}': allow_failure — a red tier does not fail the pipeline`,
			);
		if (lines.some((l) => /^when:\s*(manual|never)\b/.test(l)))
			faults.push(
				`.gitlab-ci.yml job '${id}': when: manual|never — the tier runs only by hand, or not at all`,
			);
		if (!lines.some((l) => /merge_request_event/.test(l)))
			faults.push(`.gitlab-ci.yml job '${id}': no rule for merge_request_event`);
		if (!lines.some((l) => /CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH/.test(l)))
			faults.push(`.gitlab-ci.yml job '${id}': no rule for the default-branch push`);
		for (const root of refs) {
			if (!lines.includes(`- bash ${root}`))
				faults.push(
					`.gitlab-ci.yml job '${id}': ${root} is not a whole script item (\`- bash ${root}\`) — anything around it can swallow the verdict`,
				);
		}
	}
	if (seen === 0) faults.push('.gitlab-ci.yml: no job runs a tier root');
	return faults;
}

// ─────────────────────────────────────────────────────────────────────────────
// Leg H — every stage a reached script runs reaches the verdict.
// ─────────────────────────────────────────────────────────────────────────────

/** What starts a STAGE: a bun / bunx / scripts/ci invocation. */
const STAGE_COMMAND = /^(?:bun|bunx|bash scripts\/ci\/)\b/;
/** One word (or assignment) that runs the command after it, status and all. */
const COMMAND_PREFIX =
	/^(?:if|while|until|!|env|exec|command|time|nohup|[A-Za-z0-9_]+=\S*|timeout (?:-\S+ ){0,4}\S+) +/;

/** Does a line run a stage in ANY command position (RDA-1763)? Quoted text is no command. */
function runsStage(line: string): boolean {
	return line
		.replace(/"[^"]*"|'[^']*'/g, 'Q')
		.split(/&&|[|;({]/)
		.some((segment) => {
			let command = segment.trim();
			while (COMMAND_PREFIX.test(command)) command = command.replace(COMMAND_PREFIX, '');
			return STAGE_COMMAND.test(command);
		});
}

/**
 * The code lines (codeLines indexes) of every function the script CALLS IN A CONDITION
 * (`lane || tier_status=1`, `if lane; then`): bash ignores `set -e` in there, so a bare stage
 * that fails is walked past (RDA-1621).
 */
function errexitIgnored(text: string): Set<number> {
	const lines = codeLines(text);
	const ignored = new Set<number>();
	for (const [, name, body] of text.matchAll(/^([a-z_]+)\(\) \{\n([\s\S]*?)^\}/gm)) {
		const conditional = new RegExp(
			`^(?:(?:if|while|until|!) .*)?${name}\\b(?:.*(?:\\|\\||&&)|; then)`,
		);
		if (!lines.some((line) => conditional.test(line))) continue;
		const inside = codeLines(body as string);
		const start = lines.findIndex((_, at) => inside.every((line, i) => lines[at + i] === line));
		for (let i = 0; i < inside.length; i++) ignored.add(start + i);
	}
	return ignored;
}

/** The `x_rc` a backgrounded stage's own `wait` captures: `cmd &` · `x_pid=$!` · `wait "$x_pid" || x_rc=$?`. */
function waitedInto(lines: readonly string[], at: number): string | undefined {
	const pid = lines[at + 1]?.match(/^([a-z_]+)=\$!$/)?.[1];
	if (pid === undefined) return undefined;
	const wait = new RegExp(`\\bwait "\\$${pid}" \\|\\| ([a-z_]+_rc)=\\$\\?$`);
	return lines.map((line) => line.match(wait)?.[1]).find((rc) => rc !== undefined);
}

/** Is the stage an `if`'s condition in a function that ends `return 1` when the branch is not taken? */
function returnsRed(text: string, line: string): boolean {
	const bodies = [...text.matchAll(/^[a-z_]+\(\) \{\n([\s\S]*?)^\}/gm)].map((m) =>
		codeLines(m[1] as string),
	);
	return bodies.some((body) => body.includes(line) && body.at(-1) === 'return 1');
}

/**
 * The faults of a reached script's stage lines: each stage's exit status must reach
 * the tier's verdict. Accepted shapes, in order:
 *   - bare invocation under `set -e` (the script aborts red — blocking, if not
 *     independent);
 *   - `cmd || <v>_rc=$?` followed by `[ "$<v>_rc" -eq 0 ] || … <acc>=1` where <acc> is
 *     `tier_status` or a variable whose own `[ "$acc" -eq 0 ] || … exit` line exists;
 *   - `cmd || {` … `tier_status=…` … `}` (the multi-line block);
 *   - `cmd || … tier_status=1 …` inline;
 *   - under `set +e`, a bare `cmd` whose NEXT code line is `V=$?` and whose `exit "$V"`
 *     (or `[ "$V" … ] || exit`) follows;
 *   - `cmd &` whose pid is waited into a checked `<v>_rc`;
 *   - an `if` condition in a function that ends `return 1`.
 * "Under `set -e`" is false inside a function called in a condition (errexitIgnored), and a
 * check counts only AFTER its stage, with no reassignment between.
 * Anything else — `|| true`, `; true`, `|| echo`, a captured `_rc` nobody checks — is
 * a swallowed verdict. `stagesSeen` is the leg's floor.
 */
function stageVerdictFaults(rel: string, text: string): string[] & { stagesSeen: number } {
	const faults = Object.assign([] as string[], { stagesSeen: 0 });
	const lines = codeLines(text);
	const accumulators = new Set<string>(['tier_status']);
	for (const line of lines) {
		const m = line.match(/^\[ "\$([a-z_]+)" -eq 0 \] \|\| .*\bexit\b/);
		if (m) accumulators.add(m[1] as string);
	}
	const raises = (rhs: string): boolean =>
		[...accumulators].some((acc) => new RegExp(`\\b${acc}=(?:1|\\$\\?)`).test(rhs));
	const rcChecked = (v: string, stage: number): boolean => {
		const check = new RegExp(`^\\[ "\\$${v}" -eq 0 \\] \\|\\| (.*)$`);
		const later = lines.slice(stage + 1);
		const at = later.findIndex((l) => {
			const m = l.match(check);
			return m !== null && raises(m[1] as string);
		});
		return at !== -1 && !later.slice(0, at).some((l) => l.startsWith(`${v}=`));
	};
	const ignored = errexitIgnored(text);
	let errexit = /^set -[a-z]*e/m.test(text);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		if (/^set \+e\b/.test(line)) errexit = false;
		if (/^set -[a-z]*e\b/.test(line)) errexit = true;
		if (!runsStage(line)) continue;
		faults.stagesSeen++;
		const key = `${rel}: ${line}`;
		if (/^if /.test(line)) {
			if (!returnsRed(text, line))
				faults.push(`${key} — the \`if\` decides on its status and nothing returns or raises it`);
			continue;
		}
		if (/[^&]&$/.test(line)) {
			const rc = waitedInto(lines, i);
			const from = lines.findIndex((l) => l.endsWith(`|| ${rc}=$?`));
			if (rc === undefined || !rcChecked(rc, from))
				faults.push(`${key} — in the background, and no wait carries its status to the verdict`);
			continue;
		}
		const tolerated = /(\|\||&&|;|\|)/.test(line);
		if (!tolerated) {
			if (errexit && ignored.has(i)) {
				faults.push(`${key} — bare in a function called in a condition: bash ignores set -e there`);
				continue;
			}
			if (errexit) continue;
			const next = lines[i + 1] ?? '';
			const v = next.match(/^([A-Z_a-z]+)=\$\?$/)?.[1];
			if (
				v !== undefined &&
				lines.some(
					(l) => l === `exit "$${v}"` || new RegExp(`^\\[ "\\$${v}" .*\\] .*\\bexit\\b`).test(l),
				)
			)
				continue;
			faults.push(`${key} — runs under set +e and its status is never carried to an exit`);
			continue;
		}
		const captured = line.match(/ \|\| ([a-z_]+_rc)=\$\?$/)?.[1];
		if (captured !== undefined) {
			if (rcChecked(captured, i)) continue;
			faults.push(`${key} — captures $${captured} but no line raises an accumulator from it`);
			continue;
		}
		if (/ \|\| \{$/.test(line)) {
			const body: string[] = [];
			for (let j = i + 1; j < lines.length && !/^\}/.test(lines[j] as string); j++)
				body.push(lines[j] as string);
			if (body.some(raises)) continue;
			faults.push(`${key} — its \`|| {\` block raises no accumulator`);
			continue;
		}
		const rhs = line.match(/ \|\| (.*)$/)?.[1];
		if (rhs !== undefined && raises(rhs)) continue;
		faults.push(
			`${key} — the verdict is swallowed (\`|| true\`, \`; true\`, a pipe, an echo…); a stage raises tier_status or aborts`,
		);
	}
	return faults;
}
